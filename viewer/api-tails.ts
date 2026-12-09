/**
 * The viewer's per-run tails (`TrajectoryTail`): one per run, shared by every
 * reader of that run, scans serialised, least-recently-used and bounded, and
 * pinned while a stream reads one; beside them the replays' served bodies
 * (`heldTrack`), bounded in count and bytes, which go when their run's tail
 * does. One cache per `createApi` handle, which hands the run routes
 * (`api-run.ts`) what they read and the publisher `release` and `cachedRuns`.
 */

import { join } from "node:path";
import { LARGEST_PARTY } from "../runner/src/dungeons";
import type { TrackResponse } from "./api-types";
import { TrajectoryTail } from "./tail";

/**
 * How long a run's entry index (`TrajectoryTail`) outlives its last reader.
 * Ten minutes covers an operator flipping between a handful of run pages; past
 * it the next visit re-reads the file, which is what the first visit cost.
 */
export const TAIL_IDLE_MS = 10 * 60_000;

/**
 * How many trajectory bytes the tails nobody is streaming may index between
 * them. A tail holds its newest `ENTRY_RETAIN` entries whole and a skeleton
 * of each older line (`tail.ts`): measured on a 544 MB freeplay trajectory,
 * about 55 MB of entries where every summary whole was some 375 MB, so this
 * budget is now well inside a 3 GiB pod beside whatever the open streams pin.
 */
export const TAIL_CACHE_BYTES = 1024 ** 3;

export type TrackCore = Pick<TrackResponse, "points" | "inv" | "moves">;

/**
 * How many replay bodies are kept. A fan-out run's replay asks for one per
 * character, so the memo holds two of the largest party the dungeon registry
 * stages (`LARGEST_PARTY`): at six, a ten-character raid evicted its own
 * members on every open.
 */
export const TRACK_MEMO_RUNS = Math.max(6, 2 * LARGEST_PARTY);

/**
 * How many bytes of replay bodies are kept between them. The longest freeplay
 * character's is about 29 MB, so this holds eight of those, or every track of
 * two raids many times over. It is what is left of the viewer pod's 3 GiB
 * beside the tails' `TAIL_CACHE_BYTES` and the 1.5 GB a long track's build
 * holds while it runs; in the publisher, whose pass `release`s each run once
 * published, it is an upper bound it never nears. A body larger than the
 * whole budget is served and not kept.
 */
export const TRACK_MEMO_BYTES = 256 * 1024 ** 2;

/**
 * One replay body as it was served: the bytes, the weak ETag over them, and
 * the key they were built under (`api-run.ts`, `trackKey`), which names every
 * input the body was built from. A request whose key is the same gets these
 * bytes back; any other key is a rebuild.
 */
export interface HeldTrack {
  key: string;
  body: Uint8Array;
  etag: string;
}

/** What an entry costs against `TRACK_MEMO_BYTES`: its body and its key (two bytes a character, as a string may be held). */
const heldBytes = (h: HeldTrack): number => h.body.byteLength + 2 * h.key.length;

/** A handle's tail cache; see the module comment. `bounds` are the replay bodies', the defaults but in a test. */
export function createTailCache(bounds: { runs: number; bytes: number } = { runs: TRACK_MEMO_RUNS, bytes: TRACK_MEMO_BYTES }) {
  /**
   * One tail per run, shared by every reader; scans are serialised per run.
   *
   * Held least-recently-used first (a `Map` keeps insertion order, and an
   * access re-inserts), and bounded: a tail is the whole entry index of a
   * trajectory, ~200 MB of live objects for a big freeplay run, so a viewer
   * that kept every run it was ever asked about would OOM its pod after a
   * dozen. See `evictTails` for what is dropped and when.
   */
  const tails = new Map<string, TrajectoryTail>();
  const scans = new Map<string, Promise<void>>();
  const tailUsedAt = new Map<string, number>();
  /** Replay bodies, least-recently-used first, within `TRACK_MEMO_RUNS` and `TRACK_MEMO_BYTES` (`heldTrack`). */
  const tracks = new Map<string, HeldTrack>();
  let trackBytes = 0;
  /** Open SSE streams per run: a pinned tail is never evicted. */
  const tailPins = new Map<string, number>();

  function tailFor(runId: string, dir: string): TrajectoryTail {
    let t = tails.get(runId);
    if (t === undefined) t = new TrajectoryTail(join(dir, "trajectory.jsonl"));
    else tails.delete(runId);
    tails.set(runId, t);
    tailUsedAt.set(runId, Date.now());
    evictTails(runId);
    return t;
  }

  function pin(runId: string, tail: TrajectoryTail): void {
    // Re-seat the tail this stream reads, in case it was dropped between the
    // route's `tailFor` and here; a stream must read the tail the map holds.
    if (tails.get(runId) !== tail) tails.set(runId, tail);
    tailPins.set(runId, (tailPins.get(runId) ?? 0) + 1);
  }

  function unpin(runId: string): void {
    const n = (tailPins.get(runId) ?? 0) - 1;
    if (n > 0) tailPins.set(runId, n);
    else tailPins.delete(runId);
    tailUsedAt.set(runId, Date.now());
  }

  /** Forget one run's tail and everything keyed to it. */
  function dropTail(runId: string): void {
    tails.delete(runId);
    scans.delete(runId);
    tailUsedAt.delete(runId);
    dropTrack(runId);
  }

  function dropTrack(id: string): void {
    const held = tracks.get(id);
    if (held === undefined) return;
    tracks.delete(id);
    trackBytes -= heldBytes(held);
  }

  /**
   * The replay body held for `id` under exactly this `key`, or undefined. A
   * hit is the newest use; an entry under another key is dropped on the
   * spot, since what it was built from is gone.
   */
  function heldTrack(id: string, key: string): HeldTrack | undefined {
    const held = tracks.get(id);
    if (held === undefined) return undefined;
    dropTrack(id);
    if (held.key !== key) return undefined;
    tracks.set(id, held);
    trackBytes += heldBytes(held);
    return held;
  }

  /** Keep a replay body, the least recently used going first until both bounds hold. */
  function keepTrack(id: string, held: HeldTrack): void {
    dropTrack(id);
    if (heldBytes(held) > bounds.bytes) return;
    tracks.set(id, held);
    trackBytes += heldBytes(held);
    while (tracks.size > bounds.runs || trackBytes > bounds.bytes) dropTrack(tracks.keys().next().value!);
  }

  /**
   * Drop the tails nobody is reading. A tail with an open stream is kept
   * whatever its age or size — that is a live run being watched, and dropping
   * it would cost the next tick a whole-file re-read. Of the rest, newest use
   * first, a tail goes when it has sat unasked for `TAIL_IDLE_MS`, or once the
   * trajectories the kept ones index pass `TAIL_CACHE_BYTES` between them.
   * The one just asked for (`keep`) always stays, even alone over budget.
   *
   * Run on every request rather than on a timer: a viewer with any tab open is
   * polled every few seconds, and one with none is not paying for anything
   * but the memory it already holds. What eviction costs is the next visit's
   * re-read of that file, which is what the first visit paid.
   */
  function evictTails(keep: string | null = null): void {
    const now = Date.now();
    let bytes = 0;
    for (const id of [...tails.keys()].reverse()) {
      if ((tailPins.get(id) ?? 0) > 0) continue;
      bytes += tails.get(id)!.size;
      if (id === keep) continue;
      if (now - (tailUsedAt.get(id) ?? 0) >= TAIL_IDLE_MS || bytes > TAIL_CACHE_BYTES) dropTail(id);
    }
  }

  /** Serialise scans: two concurrent readers must not both consume the same bytes. */
  function scan(runId: string, tail: TrajectoryTail): Promise<void> {
    const prev = scans.get(runId) ?? Promise.resolve();
    // `advance`, not `scan`: nothing here reads what a scan added (every reader
    // goes to `entries`), and holding it would keep a first scan's every summary.
    const next = prev.then(
      () => tail.advance(),
      () => tail.advance(),
    );
    scans.set(runId, next);
    return next;
  }

  /**
   * See `ApiHandle.release`. The entry index, its scan lock and the run's
   * held replay body (a fan-out run's characters' too), and nothing else — because the entry index is both the
   * heavy memo and the only one a pass is genuinely finished with when it has
   * published a run.
   *
   * A `TrajectoryTail` keeps an entry per record for the whole file, its
   * newest `ENTRY_RETAIN` whole and the rest as skeletons; held whole, on the
   * 1,016-run tree that was ~570 MB of live objects at the end of a pass,
   * against ~8 MB for the run rows and rather less for the totals. It is
   * also per-run in the strict sense — only `/api/run/<id>` and its feed touch
   * one — so dropping it costs nothing else this pass.
   *
   * It is the heaviest per-run memo this handle holds, beside the replay
   * bodies (`heldTrack`), which are bounded in bytes. The run rows, the state series and the per-run totals used to be
   * memoised here because each one cost a file open or a whole-file scan; they
   * are rows in the derived store now, shared only over a few seconds
   * (`sharedStore`). The one other, the trace window
   * list (`closedWindowsMemo`), is a few numbers per run and is kept on purpose:
   * it is what spares a pass a `run.sqlite` open per run.
   */
  const release = (runId: string): void => {
    tailPins.delete(runId);
    dropTail(runId);
    // A fan-out run's characters' bodies, each under its session id (`<run-id>~<Character>`).
    for (const key of [...tracks.keys()]) if (key.startsWith(`${runId}~`)) dropTrack(key);
  };

  const cachedRuns = (): { entries: number; tracks: number; trackBytes: number } => ({
    entries: tails.size,
    tracks: tracks.size,
    trackBytes,
  });

  return { tailFor, pin, unpin, evictTails, scan, heldTrack, keepTrack, release, cachedRuns };
}

export type TailCache = ReturnType<typeof createTailCache>;
