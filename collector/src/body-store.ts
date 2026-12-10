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
 * And two for whatever cleans up after it: `list` names the keys under a
 * prefix, `delete` removes one.
 *
 * Anything else that goes wrong (a timeout, a refused connection, a bucket
 * that does not exist, a server error) is `ObjectStoreUnavailable`, never
 * "missing": a reader must tell a bucket that is down from an object that is
 * gone. Every bucket call carries a timeout, since Bun's client takes no
 * signal and a blackholed endpoint would otherwise hang its caller.
 */

import { S3Client } from "bun";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, writeSync } from "node:fs";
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
  /**
   * Every key that starts with `prefix` (a string prefix, as S3 has it: `a/b`
   * names `a/b/c` and `a/bc`), page by page; `""` lists the whole store. A
   * write still in flight is not listed.
   */
  list(prefix: string): AsyncIterable<string>;
  /** Remove the object; one that is not there is not an error. */
  delete(key: string): Promise<void>;
}

/** The objects store could not be reached or answered with an error: not "missing", and not the object's fault. */
export class ObjectStoreUnavailable extends Error {
  constructor(label: string, what: string, cause: unknown) {
    super(`the objects store ${label} failed ${what}: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "ObjectStoreUnavailable";
  }
}

/** A key must stay inside its root: no absolute paths, no `..` segments. */
/** A segment no key or prefix may hold: one that leaves its scope (`.`, `..`) or that is empty (`a//b`, which `a/` would not scope). */
const badSegment = (s: string): boolean => s === "" || s === "." || s === "..";

function checkKey(key: string): void {
  if (key.split("/").some(badSegment)) throw new Error(`body store: not a key: ${JSON.stringify(key)}`);
}

/**
 * A list prefix: a key's start, so empty is fine, and its last segment may be
 * empty (`sealed/<id>/`); every other segment is a real one, so a prefix can
 * never widen to its parent (`sealed//` is refused, never `sealed/`).
 */
function checkPrefix(prefix: string): void {
  if (prefix === "") return;
  const segs = prefix.split("/");
  const last = segs.pop()!;
  if (segs.some(badSegment) || last === "." || last === "..") throw new Error(`body store: not a prefix: ${JSON.stringify(prefix)}`);
}

/** The temporary file a directory write goes through, until it is renamed into place. */
const TEMP_FILE = /\.tmp-\d+-[0-9a-z]+$/;

/**
 * A directory. A key is a path under `root`. A write goes to a temporary file
 * beside the object, is fsynced, renamed into place, and the directory is
 * fsynced: after a crash the object is the old one or the new one, and a seal
 * that commits after `write` returns never names an object the disk lost. A
 * write that fails removes its temporary file; one a crash left is never
 * listed.
 */
export function dirBodyStore(root: string, identity = `dir:${resolve(root)}`): BodyStore {
  const label = root;
  const code = (e: unknown): unknown => (e as { code?: unknown } | null)?.code;
  /** The keys under `dirKey` (`""` or ending in `/`) that start with `prefix`, files only, temporary files left out. */
  function* walk(dirKey: string, prefix: string): Generator<string> {
    let entries;
    try {
      entries = readdirSync(join(root, dirKey), { withFileTypes: true });
    } catch (e) {
      if (code(e) === "ENOENT" || code(e) === "ENOTDIR") return;
      throw new ObjectStoreUnavailable(label, `listing ${prefix}`, e);
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of entries) {
      const k = dirKey + d.name;
      if (d.isDirectory()) {
        if ((k + "/").startsWith(prefix) || prefix.startsWith(k + "/")) yield* walk(k + "/", prefix);
      } else if (d.isFile() && k.startsWith(prefix) && !TEMP_FILE.test(d.name)) {
        yield k;
      }
    }
  }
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
      let open = true;
      try {
        for await (const chunk of chunks) {
          let at = 0;
          while (at < chunk.length) at += writeSync(fd, chunk, at, chunk.length - at);
          hash.update(chunk);
          bytes += chunk.length;
        }
        fsyncSync(fd);
        open = false;
        closeSync(fd);
        renameSync(tmp, path);
      } catch (e) {
        // Whatever failed (the source, a write, the fsync, the close, the rename), the temporary file goes.
        if (open) {
          try {
            closeSync(fd);
          } catch {}
        }
        rmSync(tmp, { force: true });
        throw e;
      }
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
    async *list(prefix) {
      checkPrefix(prefix);
      // Walk from the deepest directory the prefix names; the rest of it filters names.
      yield* walk(prefix.slice(0, prefix.lastIndexOf("/") + 1), prefix);
    },
    async delete(key) {
      checkKey(key);
      try {
        rmSync(join(root, key));
      } catch (e) {
        if (code(e) === "ENOENT") return;
        throw new ObjectStoreUnavailable(label, `deleting ${key}`, e);
      }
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
  /** Multipart part size, `S3_PART_BYTES` unless a test wants smaller: a bucket refuses parts under 5 MiB but the last. */
  partBytes?: number;
}

/** How long one bucket call may take: a part of a write, one page of a list, one chunk of a read, a whole small call. */
export const S3_TIMEOUT_MS = 30_000;
/** Multipart part size: what a write holds in memory at most, per object, besides the chunk it was given. */
export const S3_PART_BYTES = 8 * 1024 * 1024;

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

/** RFC 3986 as SigV4 has it: everything but `A-Z a-z 0-9 - . _ ~` percent-encoded. */
const enc = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const sha256Hex = (b: string | Uint8Array): string => new Bun.CryptoHasher("sha256").update(b).digest("hex");
const hmac = (key: string | Uint8Array, data: string): Uint8Array => new Bun.CryptoHasher("sha256", key).update(data).digest();
const EMPTY_SHA256 = sha256Hex("");
const SIGNED_HEADERS = "host;x-amz-content-sha256;x-amz-date";

/** The text of the first `<name>` element in an S3 answer, entities decoded; null when there is none. */
function xmlText(xml: string, name: string): string | null {
  const m = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml);
  if (m === null) return null;
  return m[1]!.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[0-9a-fA-F]+);/g, (_, e: string) =>
    e === "lt" ? "<" : e === "gt" ? ">" : e === "quot" ? '"' : e === "apos" ? "'" : e === "amp" ? "&" : String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1))),
  );
}
const xmlEscape = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

interface S3Answer {
  status: number;
  headers: Headers;
  text: string;
}

/**
 * A bucket: path-style by default, virtual-hosted on request, every call
 * within `timeoutMs`. Reads and lists go through Bun's S3 client; writes and
 * deletes are signed here (SigV4) and sent with `fetch`, because Bun's writer
 * (`S3File.writer()`, Bun 1.4.4) cannot be trusted to leave nothing behind:
 * it exposes no upload id and takes no signal, so a part that hangs leaves
 * its multipart upload open in the bucket for good; `end(error)` completes the
 * upload rather than aborting it; and `write()` never pushes back, so a
 * producer faster than the network has the whole object buffered.
 *
 * A write here streams: an object that fits in one part is a single PUT;
 * anything larger is a multipart upload whose parts go one at a time, each
 * awaited before the source is read further, so at most one part (and the
 * chunk in hand) is held. Every request (start, each part, complete, abort)
 * has its own timeout and is torn down when it passes, and any failure once
 * the upload exists (a part, the completion, the source itself) aborts the
 * upload, awaited, before the write rejects. What no client can clean up: a
 * start that timed out after the bucket created the upload (its id never
 * arrived), or an abort the bucket never received; the bucket's own
 * lifecycle rule for incomplete uploads is the backstop for those.
 */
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
  const partBytes = o.partBytes ?? S3_PART_BYTES;
  const endpoint = redactEndpoint(o.endpoint);
  const label = `s3://${o.bucket}/${pre} @ ${endpoint}`;
  const at = (key: string): string => {
    checkKey(key);
    return pre + key;
  };
  const failed = (what: string) => (e: unknown): never => {
    throw e instanceof ObjectStoreUnavailable ? e : new ObjectStoreUnavailable(label, what, e);
  };

  // Addressed as Bun's client addresses it, so what is written here is what `open` reads: path-style
  // `<endpoint>/<bucket>/<key>`, or virtual-hosted with the endpoint the bucket's own host and the key the whole path.
  // The origin drops any user and password the endpoint carries.
  const base = new URL(o.endpoint);
  const basePath = base.pathname.replace(/\/+$/, "") + (o.virtualHostedStyle === true ? "" : `/${enc(o.bucket)}`);
  const pathOf = (fullKey: string): string => `${basePath}/${fullKey.split("/").map(enc).join("/")}`;
  let signingKey: { day: string; key: Uint8Array } | undefined;

  /** One signed request, within `ms`: the timer aborts the request itself, not only the wait for it. */
  async function call(method: string, path: string, query: Record<string, string>, body: Uint8Array | string | undefined, what: string): Promise<S3Answer> {
    const amzDate = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
    const day = amzDate.slice(0, 8);
    const qs = Object.keys(query)
      .sort()
      .map((k) => `${enc(k)}=${enc(query[k]!)}`)
      .join("&");
    const payload = body === undefined ? EMPTY_SHA256 : sha256Hex(body);
    const canonical = [method, path, qs, `host:${base.host}\nx-amz-content-sha256:${payload}\nx-amz-date:${amzDate}\n`, SIGNED_HEADERS, payload].join("\n");
    const scope = `${day}/${o.region}/s3/aws4_request`;
    if (signingKey?.day !== day) signingKey = { day, key: hmac(hmac(hmac(hmac(`AWS4${o.secretAccessKey}`, day), o.region), "s3"), "aws4_request") };
    const signature = new Bun.CryptoHasher("sha256", signingKey.key).update(["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonical)].join("\n")).digest("hex");
    const headers: Record<string, string> = {
      "x-amz-content-sha256": payload,
      "x-amz-date": amzDate,
      authorization: `AWS4-HMAC-SHA256 Credential=${o.accessKeyId}/${scope}, SignedHeaders=${SIGNED_HEADERS}, Signature=${signature}`,
    };
    if (typeof body === "string") headers["content-type"] = "application/xml";
    const ctl = new AbortController();
    const late = new ObjectStoreUnavailable(label, what, new Error(`no answer in ${ms} ms`));
    const timer = setTimeout(() => ctl.abort(late), ms);
    try {
      const res = await fetch(`${base.origin}${path}${qs.length > 0 ? `?${qs}` : ""}`, { method, headers, body, signal: ctl.signal, redirect: "manual" });
      return { status: res.status, headers: res.headers, text: await res.text() };
    } catch (e) {
      throw ctl.signal.aborted ? late : new ObjectStoreUnavailable(label, what, e);
    } finally {
      clearTimeout(timer);
    }
  }
  /** The bucket's own error, as far as it said one. */
  const refused = (a: S3Answer, what: string): ObjectStoreUnavailable => {
    const code = xmlText(a.text, "Code");
    const message = xmlText(a.text, "Message");
    return new ObjectStoreUnavailable(label, what, new Error(`${a.status}${code !== null ? ` ${code}` : ""}${message !== null && message !== code ? `: ${message}` : ""}`));
  };
  const ok = (a: S3Answer, what: string): S3Answer => {
    if (a.status < 200 || a.status > 299) throw refused(a, what);
    return a;
  };

  return {
    label,
    identity: `s3:${endpoint}/${o.bucket}/${pre}`,
    async write(key, chunks) {
      const path = pathOf(at(key));
      const hash = new Bun.CryptoHasher("sha256");
      let bytes = 0;
      let part = new Uint8Array(partBytes);
      let fill = 0;
      let uploadId: string | null = null;
      const etags: string[] = [];
      /** One part, the upload started first if this is the first; awaited, so only one is ever in flight. */
      const send = async (data: Uint8Array): Promise<void> => {
        if (uploadId === null) {
          const started = ok(await call("POST", path, { uploads: "" }, undefined, `starting ${key}`), `starting ${key}`);
          uploadId = xmlText(started.text, "UploadId");
          if (uploadId === null) throw new ObjectStoreUnavailable(label, `starting ${key}`, new Error("the answer named no upload"));
        }
        const n = etags.length + 1;
        const what = `writing ${key} (part ${n})`;
        const sent = ok(await call("PUT", path, { partNumber: String(n), uploadId }, data, what), what);
        const etag = sent.headers.get("etag");
        if (etag === null) throw new ObjectStoreUnavailable(label, what, new Error("the answer carried no ETag"));
        etags.push(etag);
      };
      try {
        for await (const chunk of chunks) {
          hash.update(chunk);
          bytes += chunk.length;
          let from = 0;
          while (from < chunk.length) {
            // A full part goes only once more bytes arrive: an object of exactly one part stays a single PUT, and no part is ever empty.
            if (fill === partBytes) {
              await send(part);
              part = new Uint8Array(partBytes);
              fill = 0;
            }
            const take = Math.min(chunk.length - from, partBytes - fill);
            part.set(chunk.subarray(from, from + take), fill);
            fill += take;
            from += take;
          }
        }
        if (uploadId === null) {
          ok(await call("PUT", path, {}, part.subarray(0, fill), `writing ${key}`), `writing ${key}`);
        } else {
          await send(part.subarray(0, fill));
          const list = etags.map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${xmlEscape(e)}</ETag></Part>`).join("");
          const done = ok(await call("POST", path, { uploadId }, `<CompleteMultipartUpload>${list}</CompleteMultipartUpload>`, `completing ${key}`), `completing ${key}`);
          // S3 may answer 200 and still have failed: the error is in the body.
          if (xmlText(done.text, "Code") !== null || !done.text.includes("CompleteMultipartUploadResult")) throw refused(done, `completing ${key}`);
        }
      } catch (e) {
        const err = e instanceof ObjectStoreUnavailable ? e : new ObjectStoreUnavailable(label, `writing ${key}`, e);
        if (uploadId !== null) {
          try {
            ok(await call("DELETE", path, { uploadId }, undefined, `aborting the upload of ${key}`), `aborting the upload of ${key}`);
          } catch (a) {
            err.message += `; and the upload was not aborted (${a instanceof Error ? a.message : String(a)})`;
          }
        }
        throw err;
      }
      return { bytes, sha256: hash.digest("hex") };
    },
    async *list(prefix) {
      checkPrefix(prefix);
      let token: string | undefined;
      for (;;) {
        const what = `listing ${prefix}`;
        const page = await within(client.list({ prefix: pre + prefix, ...(token !== undefined ? { continuationToken: token } : {}) }), ms, label, what).catch(failed(what));
        for (const c of page.contents ?? []) if (c.key.startsWith(pre)) yield c.key.slice(pre.length);
        token = page.isTruncated === true ? page.nextContinuationToken : undefined;
        if (token === undefined || token.length === 0) return;
      }
    },
    async delete(key) {
      const what = `deleting ${key}`;
      const a = await call("DELETE", pathOf(at(key)), {}, undefined, what);
      // S3 answers 204 for a key that is not there; a server that says NoSuchKey means the same. A missing bucket is not that.
      if (a.status === 404 && xmlText(a.text, "Code") !== "NoSuchBucket") return;
      ok(a, what);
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
export const BESIDE_THE_FILE = "dir:objects beside the store file, named after it";

/** The default objects directory: `<file>.objects` beside the store file, so no two files in one directory share one. */
export function besideTheFile(storePath: string): string {
  return `${storePath}.objects`;
}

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
  if (named.length === 0) return dirBodyStore(besideTheFile(storePath), BESIDE_THE_FILE);
  const runs = resolve(runsDirOf(env));
  const inside = relative(runs, resolve(named));
  if (inside === "" || (!inside.startsWith("..") && !isAbsolute(inside))) {
    throw new Error(`WRATHBENCH_STORE_OBJECTS is inside the runs tree (${runs}), the record nothing here writes into; name a directory of its own`);
  }
  return dirBodyStore(named);
}
