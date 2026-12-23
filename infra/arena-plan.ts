/**
 * Which matches of the arena ladder may launch now, off the operator's pool
 * (`runner/src/arena-pool.ts`) and the rows and runs on disk. Pure: the tick
 * places what this names (`run-fleet-plan.ts`).
 *
 * A pair is owed until it has its matches, and a pool played out names
 * nothing. A match that did not count is played again, but not for ever: after
 * `REPLAY_WAIT_MS`, and at most `MAX_UNCOUNTED` times for each match a pair is
 * to have. Every attempt counts toward that, a launch that never got as far as
 * a row included, so a match that cannot be staged does not come back every
 * tick. What ended before the pool's `countFrom`, or was of another format, is no
 * attempt.
 */

import { ARENA_SIDES, type ArenaMatch, type ArenaMatchSide } from "../runner/src/arena-match";
import { arenaPairs, type ArenaPool } from "../runner/src/arena-pool";
import { ARENA_EPISODE_ID, isArenaEpisode } from "../runner/src/episodes";
import type { RunFact } from "../runner/src/run-fact";

/** Attempts of one owed match that may fail to count before the pair is held for the operator. */
export const MAX_UNCOUNTED = 3;
/** Between a match that did not count and the next try: a provider's bad quarter of an hour is not three of them. */
export const REPLAY_WAIT_MS = 30 * 60_000;

/** The tick's reading of the matches: the rows, and the files among them that do not read. */
export interface ArenaRecord {
  matches: readonly ArenaMatch[];
  refused: readonly { file: string; reason: string }[];
}

/** A pair's next match (`ArenaPair.next`), with its job's name. */
export interface ArenaPick {
  a: string;
  b: string;
  first: ArenaMatchSide;
  name: string;
  why: string;
}

/** A match's job name; its id and its runs' hang off it. */
export const arenaJobName = (a: string, b: string): string => `arena-${a}-vs-${b}`;
export const arenaRunId = (matchId: string, side: ArenaMatchSide): string => `${matchId}-side-${side}`;

const RUN_ID = /^fleet-(.+)-\d{8}(?:-a\d+)?-side-[ab]$/;
/** The job name and match id of an arena run's id, or null for any other. */
export function arenaRunOf(runId: string): { job: string; matchId: string } | null {
  const job = RUN_ID.exec(runId)?.[1];
  return job === undefined || !job.startsWith("arena-") ? null : { job, matchId: runId.slice(0, -"-side-a".length) };
}

export function planArena(o: {
  pool: ArenaPool;
  record: ArenaRecord;
  facts: readonly Pick<RunFact, "runId" | "episode" | "terminationReason" | "endedAt" | "startedAt">[];
  /** The jobs with a live process or handed out. */
  playing: ReadonlySet<string>;
  now: number;
}): { picks: ArenaPick[]; held: ArenaPick[] } {
  const picks: ArenaPick[] = [];
  const held: ArenaPick[] = [];
  const attempts = new Map<string, Map<string, { over: boolean; endedAt: number; former: boolean }>>();
  for (const f of o.facts) {
    const run = arenaRunOf(f.runId);
    if (run === null) continue;
    const of = attempts.get(run.job) ?? new Map<string, { over: boolean; endedAt: number; former: boolean }>();
    const m = of.get(run.matchId) ?? { over: true, endedAt: 0, former: false };
    of.set(run.matchId, { over: m.over && f.terminationReason !== null, endedAt: Math.max(m.endedAt, f.endedAt ?? f.startedAt ?? 0), former: m.former || (isArenaEpisode(f.episode) && f.episode !== ARENA_EPISODE_ID) });
    attempts.set(run.job, of);
  }
  for (const p of arenaPairs(o.pool, o.record.matches)) {
    if (p.owed === 0) continue;
    // Either way round is this pair's.
    const names = [arenaJobName(p.a, p.b), arenaJobName(p.b, p.a)];
    const pick = { ...p.next, name: arenaJobName(p.next.a, p.next.b) };
    if (names.some((n) => o.playing.has(n))) continue;
    // A row that does not read may be this pair's: what is owed is not known, so nothing is played over it.
    if (o.record.refused.length > 0) {
      held.push({ ...pick, why: `${o.record.refused.length} match file(s) do not read (${o.record.refused[0]!.file}: ${o.record.refused[0]!.reason}), so what the pair owes is not known` });
      continue;
    }
    const tried = new Map(names.flatMap((n) => [...(attempts.get(n) ?? [])]));
    if ([...tried.values()].some((t) => !t.over)) {
      held.push({ ...pick, why: "a run of its last match has not ended" });
      continue;
    }
    const uncounted = new Map([...tried].filter(([id, t]) => !p.played.includes(id) && !t.former && t.endedAt >= (o.pool.countFrom ?? 0)).map(([id, t]) => [id, t.endedAt]));
    for (const v of p.voids) uncounted.set(v.id, Math.max(v.endedAt, uncounted.get(v.id) ?? 0));
    const allowed = MAX_UNCOUNTED * o.pool.matchesPerPair;
    if (uncounted.size >= allowed) {
      held.push({ ...pick, why: `${uncounted.size} matches of theirs did not count, the most a pair is replayed for ${o.pool.matchesPerPair === 1 ? "one match" : `${o.pool.matchesPerPair} matches`}: look at why, and raise arena.matchesPerPair to have it tried again` });
      continue;
    }
    const again = Math.max(0, ...uncounted.values()) + REPLAY_WAIT_MS;
    if (uncounted.size > 0 && o.now < again) {
      held.push({ ...pick, why: `its last match did not count: played again after ${new Date(again).toISOString().slice(11, 16)}Z` });
      continue;
    }
    picks.push({ ...pick, why: `owed ${p.owed} of ${o.pool.matchesPerPair}${uncounted.size > 0 ? `, ${uncounted.size} did not count` : ""}` });
  }
  return { picks, held };
}

/** Both sides' run ids of a match, in seat order. */
export const arenaRunIds = (matchId: string): string[] => ARENA_SIDES.map((s) => arenaRunId(matchId, s));
