/**
 * One session's `FightTrack` (`encounters.ts`), read off its record: the
 * trace's `key`, `state` and `pos` rows and the `kill`, `instance`, `health` and `key` events,
 * against the dungeon registry's boss entries. A session that recorded
 * neither stream, or never met a boss or entered an instance, has none.
 *
 * Read `FIGHT_READ_SEGMENTS` segments at a time into the track's folds, so
 * what is held at once is a chunk's rows and the track, whatever the record's
 * length: a long 0.5 freeplay run's trace is millions of rows, and reading it
 * whole is what ran the publisher out of memory.
 *
 * Read-only like the rest of the viewer. What is read is kept (a raid's ten
 * characters are asked for together, so the memo is wider than the track's):
 * a settled run's once, and one that can still change under the stamps of
 * the two streams it was read from (`StreamStat.stamp`, which moves on every
 * write), so a paused character's whole trace is read again only when it
 * has grown.
 */

import type { SessionHandle } from "@wrathbench/inspector";
import { BOSS_ENTRIES, LARGEST_PARTY } from "../runner/src/dungeons";
import { fightEventsFold, fightFrom, fightTraceFold, type FightEventRow, type FightEventsFold, type FightTrack, type FightTraceFold, type FightTraceRow } from "./encounters";

/** How many sessions' fights are kept: four of the largest party the registry stages. */
const FIGHT_MEMO = 4 * LARGEST_PARTY;
/** Each session's fight and what it was read under: `settled`, or the two streams' stamps. */
const kept = new Map<string, { stamp: string; fight: FightTrack | null }>();

/** Segments per read: an hour of five-minute windows. */
export const FIGHT_READ_SEGMENTS = 12;

/**
 * Every segment of one stream into a fresh fold, a chunk at a time, oldest
 * first. A read that fails part-way leaves the stream with nothing, as a
 * whole read that failed did: the fold is made again empty, and `ok` says so,
 * so the empty answer is served but never kept.
 */
async function foldOf<R, F extends { add(rows: Iterable<R>): void }>(
  handle: SessionHandle,
  stream: "trace" | "events",
  kinds: readonly string[],
  make: () => F,
): Promise<{ fold: F; ok: boolean }> {
  const fold = make();
  try {
    const segments = await handle.segments(stream);
    for (let i = 0; i < segments.length; i += FIGHT_READ_SEGMENTS) {
      const batches = await handle.read(stream, segments.slice(i, i + FIGHT_READ_SEGMENTS), { kinds });
      for (const rows of batches as unknown as R[][]) fold.add(rows);
    }
    return { fold, ok: true };
  } catch {
    return { fold: make(), ok: false };
  }
}

/**
 * What a session's two streams are as of now, or null when it cannot be
 * told: then the fight is read and not kept. Taken before the read, so a
 * write that lands during it leaves the kept fight newer than its stamp,
 * and the next ask reads again.
 */
async function streamsStamp(handle: SessionHandle): Promise<string | null> {
  try {
    const [trace, events] = await Promise.all([handle.stat("trace"), handle.stat("events")]);
    return JSON.stringify([trace?.stamp ?? null, events?.stamp ?? null]);
  } catch {
    return null;
  }
}

/** The session's fight track, or null; `key` names it in the memo, and `settled` says it can no longer change. */
export async function fightTrackOf(key: string, handle: SessionHandle, settled: boolean): Promise<FightTrack | null> {
  const stamp = settled ? "settled" : await streamsStamp(handle);
  const held = kept.get(key);
  if (held !== undefined && held.stamp === stamp) {
    kept.delete(key);
    kept.set(key, held);
    return held.fight;
  }
  const [trace, events] = await Promise.all([
    foldOf<FightTraceRow, FightTraceFold>(handle, "trace", ["key", "state", "pos"], () => fightTraceFold(BOSS_ENTRIES)),
    foldOf<FightEventRow, FightEventsFold>(handle, "events", ["kill", "instance", "key", "health"], () => fightEventsFold(BOSS_ENTRIES)),
  ]);
  const fight = fightFrom(trace.fold, events.fold);
  if (stamp !== null && trace.ok && events.ok) {
    kept.delete(key);
    kept.set(key, { stamp, fight });
    while (kept.size > FIGHT_MEMO) kept.delete(kept.keys().next().value!);
  }
  return fight;
}
