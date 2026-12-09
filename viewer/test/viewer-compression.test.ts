/**
 * The viewer compresses its JSON bodies, and nothing else.
 *
 * Negotiated off `Accept-Encoding` (brotli first, gzip otherwise, `q=0`
 * honoured), past a size floor, always with `Vary: Accept-Encoding`; and never
 * the SSE tail, whose body must stream rather than be read whole.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { createApi } from "../api";
import { COMPRESS_MIN_BYTES, compressResponse, negotiateEncoding } from "../compress";
import { tempDirs } from "../../runner/test/fixtures/temp-dirs";

const tempDir = tempDirs();
const RUN = "big-run";

/** A run whose feed window is well past the compression floor. */
function fixture(): string {
  const runs = tempDir("viewer-compress-");
  const dir = join(runs, RUN);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ runId: RUN, startedAt: 1000, config: { model: "m" } }));
  const lines: object[] = [{ ts: 1000, t: "meta", runId: RUN }];
  for (let i = 0; i < 300; i++) lines.push({ ts: 1001 + i, t: "snippet", turn: i, code: `await sdk.moveTo(${i}, ${i * 2}, ${i * 3});` });
  writeFileSync(join(dir, "trajectory.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return runs;
}

function api(runs: string): (r: Request) => Promise<Response> {
  return createApi({ runsDir: runs, tilesDir: join(runs, "..", "minimap"), moduleUrl: "http://127.0.0.1:1" });
}

const ENTRIES = `http://x/api/run/${RUN}/entries?from=0&limit=500`;

describe("negotiateEncoding", () => {
  test("prefers brotli, honours weights and refusals, and takes no header as none", () => {
    expect(negotiateEncoding(null)).toBeNull();
    expect(negotiateEncoding("")).toBeNull();
    expect(negotiateEncoding("identity")).toBeNull();
    expect(negotiateEncoding("gzip, deflate, br, zstd")).toBe("br");
    expect(negotiateEncoding("gzip")).toBe("gzip");
    expect(negotiateEncoding("br;q=0, gzip")).toBe("gzip");
    expect(negotiateEncoding("br;q=0.5, gzip;q=0.8")).toBe("gzip");
    expect(negotiateEncoding("gzip;q=0, br;q=0")).toBeNull();
    expect(negotiateEncoding("*")).toBe("br");
    expect(negotiateEncoding("br;q=0, *")).toBe("gzip");
  });
});

describe("compressed JSON", () => {
  test("a large body is brotli for a client that takes it, and decodes to the plain body", async () => {
    const handle = api(fixture());
    const plain = await handle(new Request(ENTRIES));
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(plain.headers.get("vary")).toContain("Accept-Encoding");
    const text = await plain.text();
    expect(text.length).toBeGreaterThan(COMPRESS_MIN_BYTES);

    const br = await handle(new Request(ENTRIES, { headers: { "accept-encoding": "gzip, deflate, br" } }));
    expect(br.headers.get("content-encoding")).toBe("br");
    expect(br.headers.get("vary")).toContain("Accept-Encoding");
    expect(br.headers.get("cache-control")).toBe("no-store");
    const bytes = new Uint8Array(await br.arrayBuffer());
    expect(bytes.length).toBeLessThan(text.length / 4);
    expect(brotliDecompressSync(bytes).toString("utf8")).toBe(text);
  });

  test("the SSE tail is never encoded or buffered", async () => {
    const handle = api(fixture());
    const res = await handle(new Request(`http://x/api/run/${RUN}/stream`, { headers: { "accept-encoding": "br, gzip" } }));
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(res.headers.get("vary")).toBeNull();
    // The hello arrives at once: the body streams, it is not read whole first.
    const reader = res.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value!);
    await reader.cancel();
    // The hello carries the stream's cursor as its SSE id, then its data.
    expect(first.startsWith("id: 301\ndata: ")).toBe(true);
    expect(JSON.parse(first.slice(first.indexOf("data: ") + 6).trim())).toMatchObject({ hello: RUN, total: 301 });
  });
});

describe("Server-Timing", () => {
  const timingOf = (res: Response): Record<string, { dur: number; desc?: string }> => {
    const out: Record<string, { dur: number; desc?: string }> = {};
    for (const metric of (res.headers.get("server-timing") ?? "").split(",")) {
      const [name, ...params] = metric.trim().split(";");
      const dur = params.find((p) => p.startsWith("dur="));
      const desc = params.find((p) => p.startsWith("desc="));
      out[name!] = { dur: Number(dur?.slice(4)), ...(desc === undefined ? {} : { desc: desc.slice(6, -1) }) };
    }
    return out;
  };

  test("an API answer says its total, its store reads and its encoding, encoded or not; nothing else carries it", async () => {
    const runs = fixture();
    const handle = api(runs);
    for (const headers of [{}, { "accept-encoding": "br" }] as Record<string, string>[]) {
      const res = await handle(new Request(`http://x/api/run/${RUN}`, { headers }));
      const t = timingOf(res);
      expect(Object.keys(t)).toEqual(["total", "store", "encode"]);
      for (const m of Object.values(t)) expect(m.dur).toBeGreaterThanOrEqual(0);
      // The run's row is a store read.
      expect(t["store"]!.desc).toMatch(/^[1-9]\d* reads$/);
    }
    expect((await handle(new Request("http://x/no-such-page"))).headers.get("server-timing")).toBeNull();
  });
});

describe("compressResponse", () => {
  const big = JSON.stringify({ xs: Array.from({ length: 2000 }, (_, i) => i) });
  const req = new Request("http://x/", { headers: { "accept-encoding": "br" } });

  test("a body with a strong ETag is left as it is: the tag names those exact bytes", async () => {
    const res = await compressResponse(req, new Response(big, { headers: { "content-type": "application/json", etag: '"abc"' } }));
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(await res.text()).toBe(big);
  });
});
