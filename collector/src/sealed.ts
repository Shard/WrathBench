/**
 * Sealed series: a finished series' heavy rows as objects, out of the sqlite
 * file (`sqlite-store.ts`).
 *
 * A series (a run, or a fan-out character) whose run has ended or paused, and
 * which has been quiet for `SEAL_QUIET_MS` (its run's heartbeat and its own
 * newest row both), is sealed by the collector after a pass: its inventory
 * history and its moves, each as the rows the per-run reads return
 * (`SERIES_READS`), through a `BodyStore` (`body-store.ts`; a directory beside
 * the file unless a bucket is named). Those two are most of the file and only
 * one run's replay reads them. Its `states` rows stay, and no object
 * duplicates them: every listing reads them across the corpus.
 *
 * An object is a sequence of frames, each a page of `SEAL_PAGE_ROWS` rows as
 * newline-separated JSON, zstd-compressed, behind its 4-byte big-endian
 * length. Sealing reads a page, writes a frame, and moves on; reading decodes
 * a frame at a time, a line at a time, and assumes nothing of rows per frame.
 * Neither side ever holds a whole series as text or bytes, only its rows as
 * the table read would have them.
 *
 * Each object is written, then streamed back and checked (size and sha256)
 * before the series' row records it (`series.objects`) and, in the same
 * transaction, its `state_items` and `moves` rows are deleted. Keys are under
 * the store file's own id (`store.store_id`), so two files never share an
 * object, whatever location they are given.
 *
 * Readers of one series (the track, the character page) read the objects in
 * place of the tables (`viewer/sqlite-store.ts`), and get the same rows, so
 * the same bytes. An object that is missing, short or not the one sealed is
 * `SealedSeriesUnreadable`, never an empty series; an objects store that does
 * not answer is `ObjectStoreUnavailable`. Either fails that series' pages
 * and nothing else.
 *
 * A write to a sealed series (a paused run resumed, a fold revision that
 * re-adds every sample, a replay) restores its rows from the objects first and
 * clears the seal; the next quiet pass seals it again. That is the rule for a
 * run that never ends: a paused freeplay character is sealed while it is
 * paused and restored when it resumes. If its objects cannot be read, the
 * series is dropped from the file and read again from its run's files, which
 * are the record (`SeriesRebuilding`). The series stamp (`seriesStamp`)
 * counts rows added, which neither a seal nor a restore changes.
 */

import type { Database } from "bun:sqlite";
import type { BodyStore } from "./body-store";

/** How long a series and its run must have been quiet before it is sealed. */
export const SEAL_QUIET_MS = 10 * 60_000;
/** How long after a pass whose objects store failed sealing is tried again. */
export const SEAL_RETRY_MS = 5 * 60_000;
/** A series whose seal failed is tried again after this, doubling with each failure up to `SEAL_BACKOFF_MAX_MS`. */
export const SEAL_BACKOFF_MS = 15 * 60_000;
export const SEAL_BACKOFF_MAX_MS = 24 * 60 * 60_000;
/** At most this many seals a pass, and none begun past `SEAL_BUDGET_MS`: sealing never holds ingestion for long. */
export const SEALS_PER_PASS = 8;
export const SEAL_BUDGET_MS = 2_000;
/** Rows a frame holds: what sealing and reading hold of a series beyond its rows. */
export const SEAL_PAGE_ROWS = 2_000;
/** Decoded bytes a read takes between turns of the event loop (`readSealed`). */
const YIELD_EVERY_BYTES = 2 * 1024 * 1024;

/** The kinds a series is sealed as; its `states` rows stay in the file. */
export const SEALED_KINDS = ["items", "moves"] as const;
export type SealedKind = (typeof SEALED_KINDS)[number];

/** One sealed kind's object, as `series.objects` records it. */
export interface SealedObject {
  key: string;
  /** The object's size: a short read is caught. */
  bytes: number;
  /** Rows it decodes to. */
  rows: number;
  /** sha256 of its bytes, hex. */
  sha256: string;
}
export type SealedObjects = Partial<Record<SealedKind, SealedObject>>;

/** A sealed series whose object is missing, short or not the one sealed: the read fails, and says which. */
export class SealedSeriesUnreadable extends Error {
  constructor(
    readonly runId: string,
    kind: SealedKind,
    why: string,
  ) {
    super(`the sealed ${kind} of ${runId} cannot be read (${why})`);
    this.name = "SealedSeriesUnreadable";
  }
}

/**
 * A write met a sealed series whose objects cannot be read: the series has
 * been dropped from the file, and its offsets must go too, so the next pass
 * reads it again from its files (`Collector.pass`).
 */
export class SeriesRebuilding extends Error {
  constructor(
    readonly series: readonly string[],
    why: string,
  ) {
    super(`collector: ${series.join(", ")}: ${why}; dropped from the store and read again from the run's files`);
    this.name = "SeriesRebuilding";
  }
}

/** Where a series' kind is kept: under the store file's id and the layout version, the series id encoded. */
export function sealedKey(storeId: string, version: number, runId: string, kind: SealedKind): string {
  return `sealed/${storeId}/v${version}/${encodeURIComponent(runId)}/${kind}.zst`;
}

/** Pages of rows as frames: each page newline-separated JSON, zstd, behind its length. */
export async function* framesOf(pages: AsyncIterable<readonly unknown[]> | Iterable<readonly unknown[]>, count: { rows: number }): AsyncGenerator<Uint8Array> {
  for await (const page of pages) {
    if (page.length === 0) continue;
    let text = "";
    for (const r of page) text += `${JSON.stringify(r)}\n`;
    const z = Bun.zstdCompressSync(Buffer.from(text));
    const frame = new Uint8Array(4 + z.length);
    new DataView(frame.buffer).setUint32(0, z.length);
    frame.set(z, 4);
    count.rows += page.length;
    yield frame;
  }
}

/** Whether a store error is the object's (missing, short, foreign) rather than the store's. */
export const isUnreadable = (e: unknown): e is SealedSeriesUnreadable => e instanceof SealedSeriesUnreadable;

/**
 * A sealed kind's rows, streamed and decoded a frame at a time, checked
 * against what its seal recorded (size, sha256, rows). `SealedSeriesUnreadable`
 * when the object is missing or not the one sealed; the store's own failures
 * (`ObjectStoreUnavailable`) pass through as they are.
 */
export async function readSealed<T>(objects: BodyStore | null, runId: string, kind: SealedKind, o: SealedObject): Promise<T[]> {
  if (objects === null) throw new SealedSeriesUnreadable(runId, kind, "no objects store is configured");
  const stream = await objects.open(o.key);
  if (stream === null) throw new SealedSeriesUnreadable(runId, kind, `${o.key} is not in ${objects.label}`);
  /*
   * What a read holds beyond its rows is bounded by the decode, never by a
   * forced collection (one stalls the viewer's one event loop for most of a
   * second on a large heap). A frame's decompressed bytes are parsed a line
   * at a time, each line's string dead as soon as its row is built; no
   * frame-sized or object-sized string is ever made. And every
   * `YIELD_EVERY_BYTES` of decoded text the read waits a timer's turn: the
   * engine schedules its own collections and sweeping on the event loop's
   * timers, and a read that never gives them one leaves all its garbage
   * behind until the heap has grown by as much again as the rows it holds.
   * Measured on a 200,000-sample inventory and on a light series, the two
   * together keep the peak under the table read's; either alone does not
   * (smaller frames bought nothing more and compress worse). The turn also
   * lets the viewer answer other requests during a long read.
   */
  const rows: T[] = [];
  const hash = new Bun.CryptoHasher("sha256");
  const unreadable = (): SealedSeriesUnreadable => new SealedSeriesUnreadable(runId, kind, `${o.key} does not decode`);
  let bytes = 0;
  /** Chunks read and not yet decoded, as they came: a frame is joined once, when it is whole. */
  let held: Uint8Array[] = [];
  let heldBytes = 0;
  /** The next frame's length, its header included, once its header is held. */
  const ahead = (): number => {
    if (heldBytes < 4) return Infinity;
    let n = 0;
    let k = 0;
    for (const c of held) {
      for (let i = 0; i < c.length && k < 4; i++, k++) n = n * 256 + c[i]!;
      if (k === 4) break;
    }
    return 4 + n;
  };
  /** One frame's rows onto `rows`; its decoded size. */
  const decode = (z: Uint8Array): number => {
    let text: Buffer;
    try {
      text = Bun.zstdDecompressSync(z);
    } catch {
      throw unreadable();
    }
    for (let at = 0; at < text.length; ) {
      let end = text.indexOf(10, at);
      if (end < 0) end = text.length;
      if (end > at) {
        try {
          rows.push(JSON.parse(text.toString("utf8", at, end)) as T);
        } catch {
          throw unreadable();
        }
      }
      at = end + 1;
    }
    return text.length;
  };
  let sinceTurn = 0;
  for await (const chunk of stream) {
    hash.update(chunk);
    bytes += chunk.length;
    if (bytes > o.bytes) throw new SealedSeriesUnreadable(runId, kind, `${o.key} is longer than the ${o.bytes} bytes sealed`);
    held.push(chunk);
    heldBytes += chunk.length;
    for (let n = ahead(); heldBytes >= n; n = ahead()) {
      const all = held.length === 1 ? held[0]! : Buffer.concat(held, heldBytes);
      sinceTurn += decode(all.subarray(4, n));
      held = heldBytes > n ? [all.subarray(n)] : [];
      heldBytes -= n;
      if (sinceTurn >= YIELD_EVERY_BYTES) {
        sinceTurn = 0;
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
  }
  if (bytes !== o.bytes) throw new SealedSeriesUnreadable(runId, kind, `${o.key} is ${bytes} bytes, sealed as ${o.bytes}`);
  if (hash.digest("hex") !== o.sha256) throw new SealedSeriesUnreadable(runId, kind, `${o.key} is not the object sealed`);
  if (heldBytes > 0 || rows.length !== o.rows) throw new SealedSeriesUnreadable(runId, kind, `${o.key} holds other than ${o.rows} rows`);
  return rows;
}

/** An object's size and sha256, streamed: what a seal checks its write against before it commits. */
export async function digestOf(objects: BodyStore, key: string): Promise<{ bytes: number; sha256: string } | null> {
  const stream = await objects.open(key);
  if (stream === null) return null;
  const hash = new Bun.CryptoHasher("sha256");
  let bytes = 0;
  for await (const chunk of stream) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, sha256: hash.digest("hex") };
}

/** A series' seal as its row records it, or null when it is not sealed. */
export function sealOf(db: Database, runId: string): SealedObjects | null {
  const r = db.query("SELECT sealed_at, objects FROM series WHERE run_id = ?").get(runId) as { sealed_at: number | null; objects: string | null } | null;
  return r === null || r.sealed_at === null || r.objects === null ? null : (JSON.parse(r.objects) as SealedObjects);
}

/**
 * The series a pass may seal, at most `limit`: not sealed; of a run that has
 * ended or paused, whose heartbeat (`trajectory_mtime`) has been quiet for
 * `SEAL_QUIET_MS`; whose own newest row is as old (a fan-out character still
 * written after its run's last heartbeat waits); and not backing off after a
 * failed seal (`seal_retry_at`). A fan-out character's run is the part of its
 * id before `~`.
 */
export function sealCandidates(db: Database, now: number, limit = SEALS_PER_PASS): { sid: number; runId: string }[] {
  const quiet = now - SEAL_QUIET_MS;
  return db
    .query(
      `SELECT s.sid AS sid, s.run_id AS runId FROM series s
       JOIN runs r ON r.run_id = (CASE WHEN instr(s.run_id, '~') > 0 THEN substr(s.run_id, 1, instr(s.run_id, '~') - 1) ELSE s.run_id END)
       WHERE s.sealed_at IS NULL AND (r.termination_reason <> '' OR r.pause_reason <> '') AND r.trajectory_mtime <= ?1
         AND s.states_at <= ?1 AND s.moves_at <= ?1 AND (s.seal_retry_at IS NULL OR s.seal_retry_at <= ?2)
       ORDER BY s.sid LIMIT ?3`,
    )
    .all(quiet, now, limit) as { sid: number; runId: string }[];
}

/** The wait after a series' `attempts`-th failed seal. */
export function sealBackoff(attempts: number): number {
  return Math.min(SEAL_BACKOFF_MAX_MS, SEAL_BACKOFF_MS * 2 ** Math.max(0, attempts - 1));
}
