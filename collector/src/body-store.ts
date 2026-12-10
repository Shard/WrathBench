/**
 * Objects by key behind one small interface, with two backends: a directory
 * (the default, and what every deployment without a bucket runs) and an
 * S3-protocol bucket through Bun's built-in client (AWS, R2, MinIO, anything
 * that speaks the protocol; no dependency).
 *
 * What lives here today: the sqlite store's sealed series (`sqlite-store.ts`,
 * "Sealed series"), one zstd object per series and kind, written by the
 * collector once a run has ended or paused and read by the run page and the
 * track instead of the store's tables. A directory backend over the runs tree
 * itself (`dirBodyStore(runsDir)`) addresses a run's files as `<run-id>/<path>`
 * with nothing copied, an archived run by the same key.
 *
 * Every read is sized, ranged or streamed; `read` is a whole object, for the
 * small ones. A missing object is `null` from `size` and `read`; anything else
 * that goes wrong is thrown, never answered as missing, so a reader can tell a
 * bucket that is down from an object that is not there.
 */

import { S3Client } from "bun";
import { existsSync, mkdirSync, readdirSync, renameSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";

export interface BodyStore {
  /** Where it is, for a log line: a path, or `s3://bucket/prefix @ endpoint`. Never a credential. */
  readonly label: string;
  /** The object's size in bytes, or null when there is none. */
  size(key: string): Promise<number | null>;
  /** Bytes [start, end) of the object; fewer at its end. */
  range(key: string, start: number, end: number): Promise<Uint8Array>;
  /** The whole object, or null when there is none. */
  read(key: string): Promise<Uint8Array | null>;
  /** The whole object as a stream, never buffered here. */
  stream(key: string): ReadableStream<Uint8Array>;
  /** Every key under a prefix. */
  list(prefix: string): Promise<string[]>;
  /** Write the whole object; a reader sees the old one or the new one, never a part. */
  put(key: string, body: Uint8Array | string): Promise<void>;
}

/** The archive subdirectory of a runs tree (runner/src/archive-dir.ts). */
const ARCHIVE = "archive";

/** A key must stay inside its root: no absolute paths, no `..` segments. */
function checkKey(key: string): void {
  if (key.length === 0 || key.startsWith("/") || key.split("/").some((s) => s === ".." || s === ".")) throw new Error(`body store: not a key: ${JSON.stringify(key)}`);
}

/**
 * A directory. A key is a path under `root`; a key whose first segment is
 * not at the top is looked for under `archive/`, which is how a runs tree
 * keeps an archived run's files under the same key. `put` writes a temporary
 * file beside the object and renames it into place.
 */
export function dirBodyStore(root: string): BodyStore {
  const pathOf = (key: string): string => {
    checkKey(key);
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
    label: root,
    async size(key) {
      const st = statSync(pathOf(key), { throwIfNoEntry: false });
      return st === undefined || !st.isFile() ? null : st.size;
    },
    async range(key, start, end) {
      return new Uint8Array(await Bun.file(pathOf(key)).slice(start, end).arrayBuffer());
    },
    async read(key) {
      const f = Bun.file(pathOf(key));
      if (!(await f.exists())) return null;
      return new Uint8Array(await f.arrayBuffer());
    },
    stream: (key) => Bun.file(pathOf(key)).stream(),
    async list(prefix) {
      const top = prefix.split("/")[0] ?? "";
      const out: string[] = [];
      if (top === "") walk(root, out, root);
      else {
        const dir = pathOf(top);
        const inner: string[] = [];
        walk(dir, inner, dir);
        for (const p of inner) out.push(`${top}/${p}`);
      }
      return out.filter((k) => k.startsWith(prefix)).sort();
    },
    async put(key, body) {
      checkKey(key);
      const path = join(root, key);
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
      await Bun.write(tmp, body);
      renameSync(tmp, path);
    },
  };
}

export interface S3Options {
  bucket: string;
  /** Every key under this prefix in the bucket, e.g. `wrathbench/`. */
  prefix?: string;
  endpoint?: string;
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  /** `https://<bucket>.<endpoint host>/<key>` rather than `https://<endpoint host>/<bucket>/<key>`. */
  virtualHostedStyle?: boolean;
}

/** Whether a client error is the object not being there (404, `NoSuchKey`), as against anything else. */
function isMissing(e: unknown): boolean {
  const err = e as { code?: unknown; status?: unknown; name?: unknown; message?: unknown };
  if (err?.code === "NoSuchKey" || err?.code === "NotFound" || err?.status === 404) return true;
  return typeof err?.message === "string" && /\b404\b|NoSuchKey|Not ?Found/i.test(err.message);
}

/** A bucket, through Bun's S3 client: path-style by default, virtual-hosted on request. */
export function s3BodyStore(o: S3Options): BodyStore {
  const client = new S3Client({
    bucket: o.bucket,
    ...(o.endpoint !== undefined ? { endpoint: o.endpoint } : {}),
    ...(o.region !== undefined ? { region: o.region } : {}),
    ...(o.accessKeyId !== undefined ? { accessKeyId: o.accessKeyId } : {}),
    ...(o.secretAccessKey !== undefined ? { secretAccessKey: o.secretAccessKey } : {}),
    ...(o.virtualHostedStyle === true ? { virtualHostedStyle: true } : {}),
  });
  const pre = o.prefix ?? "";
  const at = (key: string): string => {
    checkKey(key);
    return pre + key;
  };
  return {
    label: `s3://${o.bucket}/${pre}${o.endpoint !== undefined ? ` @ ${o.endpoint}` : ""}`,
    async size(key) {
      try {
        return (await client.file(at(key)).stat()).size;
      } catch (e) {
        if (isMissing(e)) return null;
        throw e;
      }
    },
    async range(key, start, end) {
      if (end <= start) return new Uint8Array(0);
      return new Uint8Array(await client.file(at(key)).slice(start, end).arrayBuffer());
    },
    async read(key) {
      try {
        return new Uint8Array(await client.file(at(key)).arrayBuffer());
      } catch (e) {
        if (isMissing(e)) return null;
        throw e;
      }
    },
    stream: (key) => client.file(at(key)).stream(),
    async list(prefix) {
      const out: string[] = [];
      let token: string | undefined;
      do {
        const page = await client.list({ prefix: pre + prefix, maxKeys: 1000, ...(token !== undefined ? { continuationToken: token } : {}) });
        for (const c of page.contents ?? []) out.push(c.key.slice(pre.length));
        token = page.isTruncated === true ? page.nextContinuationToken : undefined;
      } while (token !== undefined);
      return out.sort();
    },
    async put(key, body) {
      await client.write(at(key), body);
    },
  };
}

/**
 * The objects store a sqlite store keeps its sealed series in, by the one rule
 * the collector and every reader share:
 *
 * - `WRATHBENCH_STORE_OBJECTS` unset: the directory `objects/` beside the
 *   store's file, on the same volume and mount every reader already has;
 * - `s3://<bucket>/<prefix>`: that bucket, at `WRATHBENCH_OBJECTS_S3_ENDPOINT`
 *   with `WRATHBENCH_OBJECTS_S3_REGION` (default `us-east-1`),
 *   `WRATHBENCH_OBJECTS_S3_ACCESS_KEY_ID` and
 *   `WRATHBENCH_OBJECTS_S3_SECRET_ACCESS_KEY`, path-style unless
 *   `WRATHBENCH_OBJECTS_S3_VIRTUAL_HOST=1` (when the endpoint is the bucket's
 *   own host);
 * - anything else: that directory.
 *
 * Names of their own, every one passed to the client: Bun's client otherwise
 * falls back to `S3_*` and `AWS_*`, which on the publisher's pod are the
 * public site's bucket (`infra/publish-dashboard.ts`), so a missing setting
 * would quietly write to the wrong bucket with the wrong key. A missing one
 * is refused instead.
 */
export function objectsStoreFor(storePath: string, env: Readonly<Record<string, string | undefined>> = process.env): BodyStore {
  const named = env["WRATHBENCH_STORE_OBJECTS"] ?? "";
  if (named.startsWith("s3://")) {
    const rest = named.slice("s3://".length);
    const slash = rest.indexOf("/");
    const bucket = slash < 0 ? rest : rest.slice(0, slash);
    let prefix = slash < 0 ? "" : rest.slice(slash + 1);
    if (prefix.length > 0 && !prefix.endsWith("/")) prefix += "/";
    if (bucket.length === 0) throw new Error("WRATHBENCH_STORE_OBJECTS names no bucket: s3://<bucket>/<prefix>");
    const need = (name: string): string => {
      const v = env[name] ?? "";
      if (v.length === 0) throw new Error(`WRATHBENCH_STORE_OBJECTS names a bucket, and ${name} is not set`);
      return v;
    };
    return s3BodyStore({
      bucket,
      prefix,
      endpoint: need("WRATHBENCH_OBJECTS_S3_ENDPOINT"),
      region: env["WRATHBENCH_OBJECTS_S3_REGION"] || "us-east-1",
      accessKeyId: need("WRATHBENCH_OBJECTS_S3_ACCESS_KEY_ID"),
      secretAccessKey: need("WRATHBENCH_OBJECTS_S3_SECRET_ACCESS_KEY"),
      virtualHostedStyle: env["WRATHBENCH_OBJECTS_S3_VIRTUAL_HOST"] === "1",
    });
  }
  return dirBodyStore(named.length > 0 ? named : join(dirname(storePath), "objects"));
}
