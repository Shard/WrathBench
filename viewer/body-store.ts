/**
 * Run bodies as objects (spike): the trajectory, the session record's
 * segments and the per-run files, addressed by key under a prefix, behind one
 * small interface with two backends.
 *
 * - `dirBodyStore`: a directory. The default, and today's `data/runs` layout
 *   is already it: a key is `<run-id>/<path in the run directory>`, and a run
 *   under `archive/` is found by the same key, so archiving moves no key.
 * - `s3BodyStore`: an S3-protocol bucket through Bun's built-in client (AWS,
 *   R2, MinIO, anything that speaks the protocol). For ended runs, which are
 *   immutable: a live run's files stay local until it ends (`pushRun`).
 *
 * Every read is ranged or streamed. Nothing here returns a whole object as one
 * buffer unless the caller asked for a range that is the whole object.
 *
 * `countingBodyStore` wraps either and counts requests the way a bucket bills
 * them: a `size` is a HEAD, a `range` or `stream` a GET, a `list` one LIST
 * per thousand keys, a `put` a PUT.
 */

import { S3Client } from "bun";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export interface BodyStore {
  /** The object's size in bytes, or null when there is none. */
  size(key: string): Promise<number | null>;
  /** Bytes [start, end) of the object; fewer at its end. */
  range(key: string, start: number, end: number): Promise<Uint8Array>;
  /** The whole object as a stream, never buffered here. */
  stream(key: string): ReadableStream<Uint8Array>;
  /** Every key under a prefix (`<run-id>/` for a run). */
  list(prefix: string): Promise<string[]>;
  put(key: string, body: Uint8Array | string | Blob): Promise<void>;
}

/** The archive subdirectory of a runs tree (runner/src/archive-dir.ts). */
const ARCHIVE = "archive";

export function dirBodyStore(root: string): BodyStore {
  const pathOf = (key: string): string => {
    const top = join(root, key);
    if (existsSync(top)) return top;
    const archived = join(root, ARCHIVE, key);
    return existsSync(archived) ? archived : top;
  };
  const walk = (dir: string, out: string[], base: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(dir, n);
      if (statSync(p).isDirectory()) walk(p, out, base);
      else out.push(relative(base, p));
    }
  };
  return {
    async size(key) {
      const f = Bun.file(pathOf(key));
      return (await f.exists()) ? f.size : null;
    },
    async range(key, start, end) {
      return new Uint8Array(await Bun.file(pathOf(key)).slice(start, end).arrayBuffer());
    },
    stream: (key) => Bun.file(pathOf(key)).stream(),
    async list(prefix) {
      const runId = prefix.split("/")[0] ?? "";
      const dir = pathOf(runId);
      const out: string[] = [];
      walk(dir, out, dir);
      return out.map((p) => `${runId}/${p}`).filter((k) => k.startsWith(prefix));
    },
    async put(key, body) {
      await Bun.write(join(root, key), body);
    },
  };
}

export interface S3Options {
  bucket: string;
  /** Under this prefix in the bucket, e.g. `runs/`. */
  prefix?: string;
  endpoint?: string;
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
}

export function s3BodyStore(o: S3Options): BodyStore {
  const client = new S3Client({
    bucket: o.bucket,
    ...(o.endpoint !== undefined ? { endpoint: o.endpoint } : {}),
    ...(o.region !== undefined ? { region: o.region } : {}),
    ...(o.accessKeyId !== undefined ? { accessKeyId: o.accessKeyId } : {}),
    ...(o.secretAccessKey !== undefined ? { secretAccessKey: o.secretAccessKey } : {}),
  });
  const pre = o.prefix ?? "";
  return {
    async size(key) {
      try {
        return (await client.file(pre + key).stat()).size;
      } catch {
        return null;
      }
    },
    async range(key, start, end) {
      return new Uint8Array(await client.file(pre + key).slice(start, end).arrayBuffer());
    },
    stream: (key) => client.file(pre + key).stream(),
    async list(prefix) {
      const out: string[] = [];
      let token: string | undefined;
      do {
        const page = await client.list({ prefix: pre + prefix, maxKeys: 1000, ...(token !== undefined ? { continuationToken: token } : {}) });
        for (const c of page.contents ?? []) out.push(c.key.slice(pre.length));
        token = page.isTruncated === true ? page.nextContinuationToken : undefined;
      } while (token !== undefined);
      return out;
    },
    async put(key, body) {
      await client.write(pre + key, body);
    },
  };
}

export interface RequestCounts {
  head: number;
  get: number;
  list: number;
  put: number;
  bytes: number;
}

export function countingBodyStore(inner: BodyStore): BodyStore & { counts: RequestCounts; reset(): void } {
  const counts: RequestCounts = { head: 0, get: 0, list: 0, put: 0, bytes: 0 };
  return {
    counts,
    reset() {
      Object.assign(counts, { head: 0, get: 0, list: 0, put: 0, bytes: 0 });
    },
    size(key) {
      counts.head++;
      return inner.size(key);
    },
    async range(key, start, end) {
      counts.get++;
      const b = await inner.range(key, start, end);
      counts.bytes += b.length;
      return b;
    },
    stream(key) {
      counts.get++;
      return inner.stream(key).pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, c) {
            counts.bytes += chunk.length;
            c.enqueue(chunk);
          },
        }),
      );
    },
    async list(prefix) {
      const keys = await inner.list(prefix);
      counts.list += Math.max(1, Math.ceil(keys.length / 1000));
      return keys;
    },
    put(key, body) {
      counts.put++;
      return inner.put(key, body);
    },
  };
}

/**
 * An ended run's files into a body store, one PUT per file, streamed from
 * disk. Called once a run has a termination; a live run's tail stays local.
 */
export async function pushRun(runDir: string, runId: string, to: BodyStore): Promise<number> {
  const from = dirBodyStore(join(runDir, ".."));
  let n = 0;
  for (const key of await from.list(`${runId}/`)) {
    await to.put(key, Bun.file(join(runDir, key.slice(runId.length + 1))));
    n++;
  }
  return n;
}

/**
 * The last `n` lines of a JSONL object, read backward in ranged GETs of
 * `chunk` bytes: what a run page's tail or `inspect trajectory --last` needs,
 * never the whole file. Returns the lines oldest first and the GETs it took.
 */
export async function tailLines(store: BodyStore, key: string, n: number, chunk = 256 * 1024): Promise<string[]> {
  const size = await store.size(key);
  if (size === null || size === 0) return [];
  const parts: Uint8Array[] = [];
  let end = size;
  let newlines = 0;
  while (end > 0 && newlines <= n) {
    const start = Math.max(0, end - chunk);
    const b = await store.range(key, start, end);
    for (const byte of b) if (byte === 0x0a) newlines++;
    parts.unshift(b);
    end = start;
  }
  const text = new TextDecoder().decode(Buffer.concat(parts));
  const lines = text.split("\n").filter((l) => l.length > 0);
  return lines.slice(-n);
}
