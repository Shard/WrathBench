/**
 * A stand-in S3 server for tests (no dependency, no network): the calls the
 * body store makes through Bun's client (`collector/src/body-store.ts`) over a
 * map. PUT, GET (ranged or whole), HEAD, the three multipart calls; a missing
 * key answers `NoSuchKey`, another bucket `NoSuchBucket`. Signatures are not
 * checked, but every request's headers are kept, so a test can see exactly
 * what was sent. `fail` names keys that answer 500, `hang` keys never answered,
 * `state.blackhole` answers nothing at all.
 */

export function fakeS3(bucket: string, o: { virtual?: boolean } = {}) {
  const objects = new Map<string, Uint8Array>();
  const uploads = new Map<string, Map<number, Uint8Array>>();
  const fail = new Set<string>();
  const hang = new Set<string>();
  /** `blackhole`: no request is ever answered, as an endpoint behind a dropped route. */
  const state = { blackhole: false };
  const seen: { method: string; path: string; host: string; auth: string; headers: Record<string, string> }[] = [];
  const xml = (code: string, status: number): Response => new Response(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`, { status, headers: { "content-type": "application/xml" } });
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const host = req.headers.get("host") ?? "";
      seen.push({ method: req.method, path: url.pathname + url.search, host, auth: req.headers.get("authorization") ?? "", headers: Object.fromEntries(req.headers.entries()) });
      // Virtual-hosted: this server is the bucket's host, and the path is the key.
      const parts = o.virtual === true ? [bucket, ...url.pathname.split("/").slice(1)] : url.pathname.split("/").slice(1);
      if (state.blackhole) return await new Promise<Response>(() => {});
      if (parts[0] !== bucket) return xml("NoSuchBucket", 404);
      const key = decodeURIComponent(parts.slice(1).join("/"));
      if (state.blackhole || hang.has(key)) return await new Promise<Response>(() => {});
      if (fail.has(key)) return xml("InternalError", 500);
      if (req.method === "POST" && url.searchParams.has("uploads")) {
        const id = `u${uploads.size + 1}`;
        uploads.set(id, new Map());
        return new Response(`<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`, { headers: { "content-type": "application/xml" } });
      }
      const uploadId = url.searchParams.get("uploadId");
      if (req.method === "PUT" && uploadId !== null) {
        uploads.get(uploadId)?.set(Number(url.searchParams.get("partNumber")), new Uint8Array(await req.arrayBuffer()));
        return new Response("", { headers: { etag: `"p${url.searchParams.get("partNumber")}"` } });
      }
      if (req.method === "POST" && uploadId !== null) {
        await req.text();
        const parts = uploads.get(uploadId) ?? new Map<number, Uint8Array>();
        const all = [...parts.entries()].sort(([a], [b]) => a - b).map(([, v]) => v);
        const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
        let at = 0;
        for (const p of all) {
          out.set(p, at);
          at += p.length;
        }
        objects.set(key, out);
        uploads.delete(uploadId);
        return new Response(`<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><Key>${key}</Key><ETag>"x"</ETag></CompleteMultipartUploadResult>`, { headers: { "content-type": "application/xml" } });
      }
      if (req.method === "DELETE" && uploadId !== null) {
        uploads.delete(uploadId);
        return new Response(null, { status: 204 });
      }
      if (req.method === "PUT") {
        objects.set(key, new Uint8Array(await req.arrayBuffer()));
        return new Response("", { headers: { etag: '"x"' } });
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
  return { url: `http://127.0.0.1:${server.port}`, objects, fail, hang, state, seen, stop: () => server.stop(true) };
}
