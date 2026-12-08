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
 * Read-only like the rest of the viewer. A settled run's is kept once read (a
 * raid's ten characters are asked for together, so the memo is wider than the
 * track's); a live one is read again each time.
 */

import type { SessionHandle } from "@wrathbench/inspector";
import { BOSS_ENTRIES, LARGEST_PARTY } from "../runner/src/dungeons";
import { fightEventsFold, fightFrom, fightTraceFold, type FightEventRow, type FightEventsFold, type FightTrack, type FightTraceFold, type FightTraceRow } from "./encounters";

/** How many settled sessions' fights are kept: four of the largest party the registry stages. */
const FIGHT_MEMO = 4 * LARGEST_PARTY;
const kept = new Map<string, FightTrack | null>();

/** Segments per read: an hour of five-minute windows. */
export const FIGHT_READ_SEGMENTS = 12;

/**
 * Every segment of one stream into a fresh fold, a chunk at a time, oldest
 * first. A read that fails part-way leaves the stream with nothing, as a
 * whole read that failed did: the fold is made again empty.
 */
async function foldOf<R, F extends { add(rows: Iterable<R>): void }>(
  handle: SessionHandle,
  stream: "trace" | "events",
  kinds: readonly string[],
  make: () => F,
): Promise<F> {
  const fold = make();
  try {
    const segments = await handle.segments(stream);
    for (let i = 0; i < segments.length; i += FIGHT_READ_SEGMENTS) {
      const batches = await handle.read(stream, segments.slice(i, i + FIGHT_READ_SEGMENTS), { kinds });
      for (const rows of batches as unknown as R[][]) fold.add(rows);
    }
    return fold;
  } catch {
    return make();
  }
}

/** The session's fight track, or null; `key` names it in the memo, and `settled` says it can no longer change. */
export async function fightTrackOf(key: string, handle: SessionHandle, settled: boolean): Promise<FightTrack | null> {
  if (settled && kept.has(key)) {
    const held = kept.get(key)!;
    kept.delete(key);
    kept.set(key, held);
    return held;
  }
  const [trace, events] = await Promise.all([
    foldOf<FightTraceRow, FightTraceFold>(handle, "trace", ["key", "state", "pos"], () => fightTraceFold(BOSS_ENTRIES)),
    foldOf<FightEventRow, FightEventsFold>(handle, "events", ["kill", "instance", "key", "health"], () => fightEventsFold(BOSS_ENTRIES)),
  ]);
  const fight = fightFrom(trace, events);
  if (settled) {
    kept.set(key, fight);
    while (kept.size > FIGHT_MEMO) kept.delete(kept.keys().next().value!);
  }
  return fight;
}
