/**
 * A stand-in S3 server for tests (no dependency, no network): the calls the
 * body store makes (`collector/src/body-store.ts`), over a map.
 */

/**
 * The few S3 calls the backend makes, path-style (`/<bucket>/<key>`), over a
 * map. Signatures are not checked; the request's headers are kept so a test
 * can see what was sent. `fail` names keys that answer 500.
 */
export function fakeS3(bucket: string, o: { virtual?: boolean } = {}) {
  const objects = new Map<string, Uint8Array>();
  const fail = new Set<string>();
  const seen: { method: string; path: string; host: string; auth: string }[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const host = req.headers.get("host") ?? "";
      seen.push({ method: req.method, path: url.pathname + url.search, host, auth: req.headers.get("authorization") ?? "" });
      // Virtual-hosted: this server is the bucket's host, and the path is the key.
      const parts = o.virtual === true ? [bucket, ...url.pathname.split("/").slice(1)] : url.pathname.split("/").slice(1);
      if (parts[0] !== bucket) return new Response("<Error><Code>NoSuchBucket</Code></Error>", { status: 404 });
      const key = decodeURIComponent(parts.slice(1).join("/"));
      if (key === "" && req.method === "GET" && url.searchParams.get("list-type") === "2") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
        const body = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${bucket}</Name><Prefix>${prefix}</Prefix><KeyCount>${keys.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${keys
          .map((k) => `<Contents><Key>${k}</Key><Size>${objects.get(k)!.length}</Size></Contents>`)
          .join("")}</ListBucketResult>`;
        return new Response(body, { headers: { "content-type": "application/xml" } });
      }
      if (fail.has(key)) return new Response("<Error><Code>InternalError</Code></Error>", { status: 500 });
      if (req.method === "PUT") {
        objects.set(key, new Uint8Array(await req.arrayBuffer()));
        return new Response("", { headers: { etag: '"x"' } });
      }
      const obj = objects.get(key);
      if (obj === undefined) return new Response(req.method === "HEAD" ? null : "<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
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
  return { url: `http://127.0.0.1:${server.port}`, objects, fail, seen, stop: () => server.stop(true) };
}
