/**
 * A stand-in S3 server for tests (no dependency, no network): the calls the
 * body store makes (`collector/src/body-store.ts`) over a map. PUT, GET
 * (ranged or whole), HEAD, DELETE, the four multipart calls (start, part,
 * complete, abort), ListObjectsV2 and the in-progress uploads listing
 * (`?uploads`); a missing key answers `NoSuchKey`, another bucket
 * `NoSuchBucket`. Signatures are not checked, but every request's headers are
 * kept, so a test can see exactly what was sent.
 *
 * Failure injection: `fail` names keys that answer 500, `hang` keys never
 * answered, `state.blackhole` answers nothing at all, and `state.inject` picks
 * single requests (`"fail"` or `"hang"`) by method, key and query, e.g. only
 * part 2 of an upload. `state.pageKeys` caps a list page below what was asked
 * for, as a real bucket may; `state.partDelayMs` holds each part's answer, a
 * slow network; `state.receivedPartBytes` counts the part bytes taken in.
 */

export interface FakeRequest {
  method: string;
  key: string;
  params: URLSearchParams;
}

export function fakeS3(bucket: string, o: { virtual?: boolean } = {}) {
  const objects = new Map<string, Uint8Array>();
  /** Multipart uploads in progress, by upload id. */
  const uploads = new Map<string, { key: string; parts: Map<number, Uint8Array> }>();
  let nextUpload = 0;
  const fail = new Set<string>();
  const hang = new Set<string>();
  const state: {
    /** No request is ever answered, as an endpoint behind a dropped route. */
    blackhole: boolean;
    inject: ((r: FakeRequest) => "fail" | "hang" | undefined) | undefined;
    pageKeys: number;
    partDelayMs: number;
    receivedPartBytes: number;
  } = { blackhole: false, inject: undefined, pageKeys: 1000, partDelayMs: 0, receivedPartBytes: 0 };
  const seen: { method: string; path: string; host: string; auth: string; headers: Record<string, string> }[] = [];
  const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const xml = (code: string, status: number): Response => new Response(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`, { status, headers: { "content-type": "application/xml" } });
  const ok = (body: string): Response => new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, { headers: { "content-type": "application/xml" } });
  const never = (): Promise<Response> => new Promise<Response>(() => {});
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const host = req.headers.get("host") ?? "";
      seen.push({ method: req.method, path: url.pathname + url.search, host, auth: req.headers.get("authorization") ?? "", headers: Object.fromEntries(req.headers.entries()) });
      // Virtual-hosted: this server is the bucket's host, and the path is the key.
      const parts = o.virtual === true ? [bucket, ...url.pathname.split("/").slice(1)] : url.pathname.split("/").slice(1);
      if (state.blackhole) return await never();
      if (parts[0] !== bucket) return xml("NoSuchBucket", 404);
      const key = decodeURIComponent(parts.slice(1).join("/"));
      const params = url.searchParams;
      if (hang.has(key)) return await never();
      if (fail.has(key)) return xml("InternalError", 500);
      const injected = state.inject?.({ method: req.method, key, params });
      if (injected === "hang") return await never();
      if (injected === "fail") return xml("InternalError", 500);

      // The bucket itself: ListObjectsV2, and the multipart uploads in progress.
      if (key === "" && req.method === "GET" && params.has("uploads")) {
        const list = [...uploads.entries()].map(([id, u]) => `<Upload><Key>${esc(u.key)}</Key><UploadId>${id}</UploadId></Upload>`).join("");
        return ok(`<ListMultipartUploadsResult><Bucket>${bucket}</Bucket><IsTruncated>false</IsTruncated>${list}</ListMultipartUploadsResult>`);
      }
      if (key === "" && req.method === "GET" && params.get("list-type") === "2") {
        const prefix = params.get("prefix") ?? "";
        const after = params.get("continuation-token") ?? params.get("start-after") ?? "";
        const max = Math.min(Number(params.get("max-keys") ?? 1000), state.pageKeys);
        const all = [...objects.keys()].filter((k) => k.startsWith(prefix) && k > after).sort();
        const page = all.slice(0, max);
        const truncated = all.length > page.length;
        const contents = page.map((k) => `<Contents><Key>${esc(k)}</Key><Size>${objects.get(k)!.length}</Size></Contents>`).join("");
        return ok(
          `<ListBucketResult><Name>${bucket}</Name><Prefix>${esc(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${max}</MaxKeys><IsTruncated>${truncated}</IsTruncated>` +
            (truncated ? `<NextContinuationToken>${esc(page[page.length - 1]!)}</NextContinuationToken>` : "") +
            `${contents}</ListBucketResult>`,
        );
      }

      if (req.method === "POST" && params.has("uploads")) {
        const id = `u${++nextUpload}`;
        uploads.set(id, { key, parts: new Map() });
        return ok(`<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${esc(key)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
      }
      const uploadId = params.get("uploadId");
      if (uploadId !== null) {
        const upload = uploads.get(uploadId);
        if (upload === undefined) return xml("NoSuchUpload", 404);
        if (req.method === "PUT") {
          const n = Number(params.get("partNumber"));
          const body = new Uint8Array(await req.arrayBuffer());
          state.receivedPartBytes += body.length;
          if (state.partDelayMs > 0) await Bun.sleep(state.partDelayMs);
          upload.parts.set(n, body);
          return new Response("", { headers: { etag: `"p${n}"` } });
        }
        if (req.method === "POST") {
          await req.text();
          const all = [...upload.parts.entries()].sort(([a], [b]) => a - b).map(([, v]) => v);
          const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
          let at = 0;
          for (const p of all) {
            out.set(p, at);
            at += p.length;
          }
          objects.set(key, out);
          uploads.delete(uploadId);
          return ok(`<CompleteMultipartUploadResult><Key>${esc(key)}</Key><ETag>"x"</ETag></CompleteMultipartUploadResult>`);
        }
        if (req.method === "DELETE") {
          uploads.delete(uploadId);
          return new Response(null, { status: 204 });
        }
      }
      if (req.method === "PUT") {
        objects.set(key, new Uint8Array(await req.arrayBuffer()));
        return new Response("", { headers: { etag: '"x"' } });
      }
      if (req.method === "DELETE") {
        objects.delete(key);
        return new Response(null, { status: 204 });
      }
      const obj = objects.get(key);
      if (obj === undefined) return req.method === "HEAD" ? new Response(null, { status: 404 }) : xml("NoSuchKey", 404);
      const headers = { "content-length": String(obj.length), etag: '"x"', "last-modified": new Date(0).toUTCString() };
      if (req.method === "HEAD") return new Response(null, { headers });
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get("range") ?? "");
      if (range !== null) {
        const start = Number(range[1]);
        const end = range[2] === "" ? obj.length - 1 : Math.min(Number(range[2]), obj.length - 1);
        return new Response(obj.slice(start, end + 1), { status: 206, headers: { "content-range": `bytes ${start}-${end}/${obj.length}` } });
      }
      return new Response(obj, { headers });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, objects, uploads, fail, hang, state, seen, stop: () => server.stop(true) };
}
