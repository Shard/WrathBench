/**
 * Objects by key behind one small interface, with two backends: a directory
 * (the default, and what every deployment without a bucket runs) and an
 * S3-compatible bucket through Bun's built-in client (AWS, R2, MinIO, anything
 * that speaks the protocol; no dependency).
 *
 * What lives here: the sqlite store's sealed series (`sealed.ts`), written by
 * the collector once a run has ended or paused and read by its track and
 * character page in place of the store's tables. Two calls, both streaming,
 * because a sealed series can be hundreds of megabytes of JSON and neither
 * side may hold it whole:
 *
 * - `write` takes the object as chunks and makes it whole or not at all (a
 *   temporary file fsynced and renamed, with the directory fsynced after; a
 *   multipart upload that completes or is never visible).
 * - `open` streams it back, or answers `null` when there is no such object.
 *
 * Anything else that goes wrong (a timeout, a refused connection, a bucket
 * that does not exist, a server error) is `ObjectStoreUnavailable`, never
 * "missing": a reader must tell a bucket that is down from an object that is
 * gone. Every bucket call carries a timeout, since Bun's client takes no
 * signal and a blackholed endpoint would otherwise hang its caller.
 */

import { S3Client } from "bun";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export interface BodyStore {
  /** Where it is, for a log line: a path, or `s3://bucket/prefix @ endpoint`. Never a credential. */
  readonly label: string;
  /**
   * Which store this is, as the sqlite file records it (`sealed.ts`): the
   * backend and its location, so a file whose objects are elsewhere is
   * refused rather than read as missing. Never a credential.
   */
  readonly identity: string;
  /** Write the object whole from `chunks`; its size and sha256. A reader never sees part of it. */
  write(key: string, chunks: AsyncIterable<Uint8Array>): Promise<{ bytes: number; sha256: string }>;
  /** The object's bytes, streamed; null when there is no such object. */
  open(key: string): Promise<AsyncIterable<Uint8Array> | null>;
}

/** The objects store could not be reached or answered with an error: not "missing", and not the object's fault. */
export class ObjectStoreUnavailable extends Error {
  constructor(label: string, what: string, cause: unknown) {
    super(`the objects store ${label} failed ${what}: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "ObjectStoreUnavailable";
  }
}

/** A key must stay inside its root: no absolute paths, no `..` segments. */
function checkKey(key: string): void {
  if (key.length === 0 || key.startsWith("/") || key.split("/").some((s) => s === ".." || s === ".")) throw new Error(`body store: not a key: ${JSON.stringify(key)}`);
}

/**
 * A directory. A key is a path under `root`. A write goes to a temporary file
 * beside the object, is fsynced, renamed into place, and the directory is
 * fsynced: after a crash the object is the old one or the new one, and a seal
 * that commits after `write` returns never names an object the disk lost.
 */
export function dirBodyStore(root: string, identity = `dir:${resolve(root)}`): BodyStore {
  const label = root;
  return {
    label,
    identity,
    async write(key, chunks) {
      checkKey(key);
      const path = join(root, key);
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
      const hash = new Bun.CryptoHasher("sha256");
      let bytes = 0;
      const fd = openSync(tmp, "w");
      try {
        for await (const chunk of chunks) {
          let at = 0;
          while (at < chunk.length) at += writeSync(fd, chunk, at, chunk.length - at);
          hash.update(chunk);
          bytes += chunk.length;
        }
        fsyncSync(fd);
      } catch (e) {
        closeSync(fd);
        rmSync(tmp, { force: true });
        throw e;
      }
      closeSync(fd);
      renameSync(tmp, path);
      const dir = openSync(dirname(path), "r");
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
      return { bytes, sha256: hash.digest("hex") };
    },
    async open(key) {
      checkKey(key);
      const path = join(root, key);
      if (!existsSync(path)) return null;
      return Bun.file(path).stream();
    },
  };
}

export interface S3Options {
  bucket: string;
  /** Every key under this prefix in the bucket, e.g. `wrathbench/`. */
  prefix?: string;
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** The endpoint is the bucket's own host, and the key the whole path (as Bun's client takes it). */
  virtualHostedStyle?: boolean;
  /** Each call's limit; a call that takes longer is `ObjectStoreUnavailable`. */
  timeoutMs?: number;
}

/** How long one bucket call may take: a part of a write, one chunk of a read, a whole small call. */
export const S3_TIMEOUT_MS = 30_000;
/** Multipart part size: what a write holds in memory at most, per object. */
const PART_BYTES = 8 * 1024 * 1024;

/** An endpoint as it may be shown: no user or password in it. */
export function redactEndpoint(endpoint: string): string {
  try {
    const u = new URL(endpoint);
    u.username = "";
    u.password = "";
    return u.toString().replace(/\/$/, "");
  } catch {
    return "(an endpoint that is not a URL)";
  }
}

/** `p`, or `ObjectStoreUnavailable` once `ms` have passed; the timer is cleared either way. */
function within<T>(p: Promise<T>, ms: number, label: string, what: string, onTimeout?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Rejected before the clean-up runs: a cancelled read resolves `done`, which must never win the race as an object that ended.
      reject(new ObjectStoreUnavailable(label, what, new Error(`no answer in ${ms} ms`)));
      onTimeout?.();
    }, ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** A bucket, through Bun's S3 client: path-style by default, virtual-hosted on request, every call within `timeoutMs`. */
export function s3BodyStore(o: S3Options): BodyStore {
  const client = new S3Client({
    bucket: o.bucket,
    endpoint: o.endpoint,
    region: o.region,
    accessKeyId: o.accessKeyId,
    secretAccessKey: o.secretAccessKey,
    ...(o.virtualHostedStyle === true ? { virtualHostedStyle: true } : {}),
  });
  const pre = o.prefix ?? "";
  const ms = o.timeoutMs ?? S3_TIMEOUT_MS;
  const endpoint = redactEndpoint(o.endpoint);
  const label = `s3://${o.bucket}/${pre} @ ${endpoint}`;
  const at = (key: string): string => {
    checkKey(key);
    return pre + key;
  };
  const failed = (what: string) => (e: unknown): never => {
    throw e instanceof ObjectStoreUnavailable ? e : new ObjectStoreUnavailable(label, what, e);
  };
  return {
    label,
    identity: `s3:${endpoint}/${o.bucket}/${pre}`,
    async write(key, chunks) {
      const file = client.file(at(key));
      const w = file.writer({ partSize: PART_BYTES, retry: 1 });
      const hash = new Bun.CryptoHasher("sha256");
      let bytes = 0;
      try {
        for await (const chunk of chunks) {
          hash.update(chunk);
          bytes += chunk.length;
          await within(Promise.resolve(w.write(chunk)), ms, label, `writing ${key}`);
        }
        await within(Promise.resolve(w.end()), ms, label, `completing ${key}`);
      } catch (e) {
        failed(`writing ${key}`)(e);
      }
      return { bytes, sha256: hash.digest("hex") };
    },
    async open(key) {
      const reader = client.file(at(key)).stream().getReader();
      const cancel = (): void => void reader.cancel().catch(() => {});
      let first: Awaited<ReturnType<typeof reader.read>>;
      try {
        first = await within(reader.read(), ms, label, `reading ${key}`, cancel);
      } catch (e) {
        // A missing object is missing; a missing bucket, or anything else, is not.
        if ((e as { code?: unknown }).code === "NoSuchKey") return null;
        return failed(`reading ${key}`)(e);
      }
      return (async function* () {
        try {
          if (first.done) return;
          yield first.value;
          for (;;) {
            const next = await within(reader.read(), ms, label, `reading ${key}`, cancel).catch(failed(`reading ${key}`));
            if (next.done) return;
            yield next.value;
          }
        } finally {
          reader.releaseLock();
        }
      })();
    },
  };
}

/** The runs tree the deployment names, as the collector reads it (`config.ts`). */
function runsDirOf(env: Readonly<Record<string, string | undefined>>): string {
  const runs = env["WRATHBENCH_RUNS_DIR"] ?? "";
  if (runs.length > 0) return runs;
  const data = env["WRATHBENCH_DATA"] ?? "";
  return join(data.length > 0 ? data : "data", "runs");
}

/** Variables Bun's client takes from the environment whatever it is given, and sends to the endpoint. */
export const AMBIENT_S3_TOKENS = ["S3_SESSION_TOKEN", "AWS_SESSION_TOKEN"] as const;

/** The identity of the default directory: beside the store's file, whatever path the file is mounted at. */
export const BESIDE_THE_FILE = "dir:objects beside the store file";

/**
 * The objects store a sqlite store keeps its sealed series in, by the one rule
 * the collector, the viewer and inspect share:
 *
 * - `WRATHBENCH_STORE_OBJECTS` unset: the directory `objects/` beside the
 *   store's file, on the same volume and mount every reader already has;
 * - `s3://<bucket>/<prefix>`: that bucket, at `WRATHBENCH_OBJECTS_S3_ENDPOINT`
 *   with `WRATHBENCH_OBJECTS_S3_REGION` (default `us-east-1`),
 *   `WRATHBENCH_OBJECTS_S3_ACCESS_KEY_ID` and
 *   `WRATHBENCH_OBJECTS_S3_SECRET_ACCESS_KEY`, path-style unless
 *   `WRATHBENCH_OBJECTS_S3_VIRTUAL_HOST=1` (when the endpoint is the bucket's
 *   own host);
 * - anything else: that directory, which may not lie inside the runs tree
 *   (the record, which nothing here writes into).
 *
 * The bucket's settings have names of their own and every one is passed to
 * the client. Bun's client would otherwise fall back to `S3_*` and `AWS_*`,
 * which on the publisher's pod are the public site's bucket, and it sends a
 * session token from `S3_SESSION_TOKEN` or `AWS_SESSION_TOKEN` to whatever
 * endpoint it is given even when told none: so with a bucket named, either of
 * those in the environment is refused, as is any missing setting.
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
    const ambient = AMBIENT_S3_TOKENS.filter((n) => (env[n] ?? "").length > 0);
    if (ambient.length > 0) {
      throw new Error(`WRATHBENCH_STORE_OBJECTS names a bucket, and ${ambient.join(" and ")} is set: Bun's client would send that token to the objects endpoint; unset it in this process`);
    }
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
  if (named.length === 0) return dirBodyStore(join(dirname(storePath), "objects"), BESIDE_THE_FILE);
  const runs = resolve(runsDirOf(env));
  const inside = relative(runs, resolve(named));
  if (inside === "" || (!inside.startsWith("..") && !isAbsolute(inside))) {
    throw new Error(`WRATHBENCH_STORE_OBJECTS is inside the runs tree (${runs}), the record nothing here writes into; name a directory of its own`);
  }
  return dirBodyStore(named);
}
