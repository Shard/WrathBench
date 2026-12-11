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
 * write). With it is kept each stream's fold over its leading closed
 * segments (`SegmentInfo.closed`, rows that never change), so a live
 * character's next read folds only the segments after them (`FoldPrefix`):
 * a multi-day freeplay trace is read whole once, then a window or two a pass.
 */

import type { SegmentInfo, SessionHandle } from "@wrathbench/inspector";
import { BOSS_ENTRIES, LARGEST_PARTY } from "../runner/src/dungeons";
import { fightEventsFold, fightFrom, fightTraceFold, type FightEventRow, type FightEventsFold, type FightTrack, type FightTraceFold, type FightTraceRow } from "./encounters";

/** How many sessions' fights are kept: four of the largest party the registry stages. */
const FIGHT_MEMO = 4 * LARGEST_PARTY;

/** One stream's fold over its leading closed segments, by their refs in order: rows that will never change. */
interface FoldPrefix<F> {
  refs: string[];
  fold: F;
}

interface Kept {
  stamp: string;
  fight: FightTrack | null;
  trace: FoldPrefix<FightTraceFold> | null;
  events: FoldPrefix<FightEventsFold> | null;
}

/** Each session's fight, what it was read under (`settled`, or the two streams' stamps), and each stream's closed prefix. */
const kept = new Map<string, Kept>();

/** Segments per read: an hour of five-minute windows. */
export const FIGHT_READ_SEGMENTS = 12;

/** How many of a stream's reads folded rows: a test's window on the prefix. */
export const fightReadStats = { segmentsRead: 0 };

/**
 * One stream into a fold, a chunk at a time, oldest first: from `prefix`
 * (a copy of it) where its segments still lead the stream's, else from a
 * fresh fold. Returns the fold over every segment, and the prefix over the
 * leading closed ones for the next read. A read that fails part-way leaves
 * the stream with nothing, as a whole read that failed did: the fold is made
 * again empty, and `ok` says so, so the empty answer is served but never kept.
 */
async function foldOf<R, F extends { add(rows: Iterable<R>): void; clone(): F }>(
  handle: SessionHandle,
  stream: "trace" | "events",
  kinds: readonly string[],
  make: () => F,
  prefix: FoldPrefix<F> | null,
): Promise<{ fold: F; prefix: FoldPrefix<F> | null; ok: boolean }> {
  try {
    const segments = await handle.segments(stream);
    const reuse = prefix !== null && prefix.refs.length <= segments.length && prefix.refs.every((r, i) => segments[i]!.ref === r);
    const refs = reuse ? [...prefix.refs] : [];
    // Never the kept fold itself: a read that fails part-way must leave it as it was.
    const fold = reuse ? prefix.fold.clone() : make();
    const addAll = async (list: readonly SegmentInfo[]): Promise<void> => {
      for (let i = 0; i < list.length; i += FIGHT_READ_SEGMENTS) {
        const chunk = list.slice(i, i + FIGHT_READ_SEGMENTS);
        const batches = await handle.read(stream, chunk, { kinds });
        for (const rows of batches as unknown as R[][]) fold.add(rows);
        fightReadStats.segmentsRead += chunk.length;
      }
    };
    let closed = refs.length;
    while (closed < segments.length && segments[closed]!.closed) closed++;
    const fresh = segments.slice(refs.length, closed);
    await addAll(fresh);
    refs.push(...fresh.map((s) => s.ref));
    const rest = segments.slice(closed);
    if (rest.length === 0) return { fold, prefix: { refs, fold }, ok: true };
    const next = { refs, fold: fold.clone() };
    await addAll(rest);
    return { fold, prefix: next, ok: true };
  } catch {
    return { fold: make(), prefix: null, ok: false };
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
  return (await fightTrackRead(key, handle, settled)).fight;
}

/** `fightTrackOf`, and whether both streams read whole: a caller that keeps what it derives keeps nothing made from a failed read. */
export async function fightTrackRead(key: string, handle: SessionHandle, settled: boolean): Promise<{ fight: FightTrack | null; ok: boolean }> {
  const stamp = settled ? "settled" : await streamsStamp(handle);
  const held = kept.get(key);
  if (held !== undefined && held.stamp === stamp) {
    kept.delete(key);
    kept.set(key, held);
    return { fight: held.fight, ok: true };
  }
  const [trace, events] = await Promise.all([
    foldOf<FightTraceRow, FightTraceFold>(handle, "trace", ["key", "state", "pos"], () => fightTraceFold(BOSS_ENTRIES), held?.trace ?? null),
    foldOf<FightEventRow, FightEventsFold>(handle, "events", ["kill", "instance", "key", "health"], () => fightEventsFold(BOSS_ENTRIES), held?.events ?? null),
  ]);
  const fight = fightFrom(trace.fold, events.fold);
  const ok = trace.ok && events.ok;
  if (stamp !== null && ok) {
    kept.delete(key);
    // A settled session is never read again while kept, so its prefixes would only hold memory.
    kept.set(key, { stamp, fight, trace: settled ? null : trace.prefix, events: settled ? null : events.prefix });
    while (kept.size > FIGHT_MEMO) kept.delete(kept.keys().next().value!);
  }
  return { fight, ok };
}
