/**
 * Sealed series: a finished series' heavy rows as objects, out of the sqlite
 * file (`sqlite-store.ts`).
 *
 * A series (a run, or a fan-out character) whose run has ended or paused, and
 * whose files have been quiet for `SEAL_QUIET_MS`, is sealed by the collector
 * after a pass: its inventory history and its moves, each as the rows the
 * per-run reads return (`SERIES_READS`), JSON, zstd, one object per kind
 * through a `BodyStore` (`body-store.ts`; a directory beside the file unless
 * a bucket is named). Each object is read back and checked before the
 * series' row records it (`series.objects`: key, bytes, rows and hash per
 * kind) and, in the same transaction, its `state_items` and `moves` rows are
 * deleted. Those two are most of the file and only one run's replay reads
 * them. Its `states` rows stay, and no object duplicates them: every listing
 * reads them across the corpus (`stateRowsByRun`), which no object can serve,
 * and a copy read from an object measured slower than the table it copies.
 *
 * Readers of one series (the track, the character page) read the objects in
 * place of the tables (`viewer/sqlite-store.ts`), and get the same rows, so
 * the same bytes. An object that is missing, short or does not
 * decode to the rows recorded is an error (`SealedSeriesUnreadable`), never an
 * empty series: an empty series would send the viewer to the files and serve
 * a body other than the one the store holds.
 *
 * A write to a sealed series (a paused run resumed, a fold revision that
 * re-adds every sample, a replay) restores its rows from the objects first,
 * in the same file, and clears the seal; the next quiet pass seals it again.
 * That is the rule for a run that never ends: a paused freeplay character is
 * sealed while it is paused and restored when it resumes, so the largest
 * series spend their pauses as objects, and a live run's never leave the
 * tables. The series stamp (`seriesStamp`) counts rows added, which neither a
 * seal nor a restore changes, so no reader's memo moves for either.
 */

import type { Database } from "bun:sqlite";
import type { BodyStore } from "./body-store";

/** How long a series' run must have been quiet before it is sealed. */
export const SEAL_QUIET_MS = 10 * 60_000;

/** How long after a pass whose seals failed the next is tried. */
export const SEAL_RETRY_MS = 5 * 60_000;

/** The kinds a series is sealed as; its `states` rows stay in the file. */
export const SEALED_KINDS = ["items", "moves"] as const;
export type SealedKind = (typeof SEALED_KINDS)[number];

/** One sealed kind's object, as `series.objects` records it. */
export interface SealedObject {
  key: string;
  /** The object's size: a short read is caught before it is decoded. */
  bytes: number;
  /** Rows it decodes to. */
  rows: number;
  /** `Bun.hash` of its bytes, base 36. */
  hash: string;
}
export type SealedObjects = Partial<Record<SealedKind, SealedObject>>;

/** A sealed series whose object is missing, short or corrupt: the read fails, and says which. */
export class SealedSeriesUnreadable extends Error {
  constructor(runId: string, kind: SealedKind, why: string) {
    super(`the sealed ${kind} of ${runId} cannot be read (${why}); rebuild the sqlite store to bring them back from the runs`);
    this.name = "SealedSeriesUnreadable";
  }
}

/** Where a series' kind is kept: under the layout version, the series id encoded. */
export function sealedKey(version: number, runId: string, kind: SealedKind): string {
  return `sealed/v${version}/${encodeURIComponent(runId)}/${kind}.json.zst`;
}

export function encodeSealed(rows: readonly unknown[]): Uint8Array {
  return Bun.zstdCompressSync(Buffer.from(JSON.stringify(rows)));
}

export const hashOf = (b: Uint8Array): string => Bun.hash(b).toString(36);

/** A sealed kind's rows, checked against what its seal recorded; throws `SealedSeriesUnreadable` when they do not match. */
export async function readSealed<T>(objects: BodyStore | null, runId: string, kind: SealedKind, o: SealedObject): Promise<T[]> {
  if (objects === null) throw new SealedSeriesUnreadable(runId, kind, "no objects store is configured");
  let bytes: Uint8Array | null;
  try {
    bytes = await objects.read(o.key);
  } catch (e) {
    throw new SealedSeriesUnreadable(runId, kind, `reading ${o.key} from ${objects.label} failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (bytes === null) throw new SealedSeriesUnreadable(runId, kind, `${o.key} is not in ${objects.label}`);
  if (bytes.length !== o.bytes) throw new SealedSeriesUnreadable(runId, kind, `${o.key} is ${bytes.length} bytes, sealed as ${o.bytes}`);
  if (hashOf(bytes) !== o.hash) throw new SealedSeriesUnreadable(runId, kind, `${o.key} is not the object sealed`);
  let rows: unknown;
  try {
    rows = JSON.parse(Bun.zstdDecompressSync(bytes).toString());
  } catch {
    throw new SealedSeriesUnreadable(runId, kind, `${o.key} does not decode`);
  }
  if (!Array.isArray(rows) || rows.length !== o.rows) throw new SealedSeriesUnreadable(runId, kind, `${o.key} holds other than ${o.rows} rows`);
  return rows as T[];
}

/** A series' seal as its row records it, or null when it is not sealed. */
export function sealOf(db: Database, runId: string): SealedObjects | null {
  const r = db.query("SELECT sealed_at, objects FROM series WHERE run_id = ?").get(runId) as { sealed_at: number | null; objects: string | null } | null;
  return r === null || r.sealed_at === null || r.objects === null ? null : (JSON.parse(r.objects) as SealedObjects);
}

/**
 * The series a pass may seal: not sealed, of a run that has ended or paused,
 * whose files (its heartbeat, `trajectory_mtime`) have been quiet for
 * `SEAL_QUIET_MS`. A fan-out character's run is the part of its id before `~`.
 */
export function sealCandidates(db: Database, now: number): { sid: number; runId: string }[] {
  return db
    .query(
      `SELECT s.sid AS sid, s.run_id AS runId FROM series s
       JOIN runs r ON r.run_id = (CASE WHEN instr(s.run_id, '~') > 0 THEN substr(s.run_id, 1, instr(s.run_id, '~') - 1) ELSE s.run_id END)
       WHERE s.sealed_at IS NULL AND (r.termination_reason <> '' OR r.pause_reason <> '') AND r.trajectory_mtime <= ?
       ORDER BY s.sid`,
    )
    .all(now - SEAL_QUIET_MS) as { sid: number; runId: string }[];
}
