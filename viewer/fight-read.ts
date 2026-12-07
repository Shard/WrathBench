/**
 * One session's `FightTrack` (`encounters.ts`), read off its record: the
 * trace's `key`, `state` and `pos` rows and the `kill`, `instance`, `health` and `key` events,
 * against the dungeon registry's boss entries. A session that recorded
 * neither stream, or never met a boss or entered an instance, has none.
 *
 * Read-only like the rest of the viewer. A settled run's is kept once read (a
 * raid's ten characters are asked for together, so the memo is wider than the
 * track's); a live one is read again each time.
 */

import type { SessionHandle } from "@wrathbench/inspector";
import { BOSS_ENTRIES, LARGEST_PARTY } from "../runner/src/dungeons";
import { fightOf, type FightEventRow, type FightTrack, type FightTraceRow } from "./encounters";

/** How many settled sessions' fights are kept: four of the largest party the registry stages. */
const FIGHT_MEMO = 4 * LARGEST_PARTY;
const kept = new Map<string, FightTrack | null>();

async function rowsOf<R>(handle: SessionHandle, stream: "trace" | "events", kinds: readonly string[]): Promise<R[]> {
  try {
    const segments = await handle.segments(stream);
    const batches = await handle.read(stream, segments, { kinds });
    return (batches as unknown as R[][]).flat();
  } catch {
    return [];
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
    rowsOf<FightTraceRow>(handle, "trace", ["key", "state", "pos"]),
    rowsOf<FightEventRow>(handle, "events", ["kill", "instance", "key", "health"]),
  ]);
  const fight = fightOf(trace, events, BOSS_ENTRIES);
  if (settled) {
    kept.set(key, fight);
    while (kept.size > FIGHT_MEMO) kept.delete(kept.keys().next().value!);
  }
  return fight;
}
