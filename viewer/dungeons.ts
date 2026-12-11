/**
 * The dungeon board's derivation (operator, 2026-11-14; docs/METHODOLOGY.md,
 * "The Deadmines evals, and rung 6"): a Deadmines episode read as attempts,
 * one table per id, a row per model condition. The one-agent evals have a
 * table (`BOARD_EPISODE_IDS`: `deadmines-solo` and the raids `onyxia-solo` and
 * `naxxramas-solo`, read by the same rules over their own routes); the
 * five-agent id derives the same way and waits, dormant, until it is an eval. The bosses, the route and the end are
 * the id's dungeon's (`boardDungeon`: its definition's staged scenario in the
 * registry, `runner/src/dungeons.ts`), so nothing below names a Deadmines
 * entry.
 *
 * Versioned (`DUNGEON_BOARD_VERSION`) and recomputable over every recorded
 * run, like every number here: nothing below is recorded, it is read off the
 * runs' own stamps and their session records' events.
 *
 * - **An attempt** is a launch: one run on `deadmines-solo`, the party's five
 *   member runs on `deadmines`, grouped by party id. It counts as the
 *   scheduler counts it (`partyAttempt`, the campaigns' own rule), so the
 *   board's n is the scheduler's.
 * - **Cleared** is a counted attempt that killed all seven bosses on the
 *   route (`routeOf`) and ended on the kill of Edwin VanCleef
 *   (`kill-target`), operator 2026-11-20: the ending and the definition's
 *   end done, both, since a kill-target ending alone names no creature. A
 *   boss is an encounter: one creature's kill, or every member's of an
 *   encounter of several (`all`, `progressOf`). One that killed VanCleef having
 *   skipped a route boss is counted and not cleared, and ranks with the rest
 *   by bosses and the time to its last; so is one that ended on the clock, or
 *   because a member went idle or reached its call ceiling.
 * - **Time to clear** runs from launch (the earliest member's start) to the
 *   VanCleef kill as the server reported it, so a run's teardown is not in it.
 * - **Bosses** are the seven on the route to Edwin VanCleef, counted alike
 *   (`routeOf`), as the union over the party's characters by
 *   victim (operator, 2026-11-20). Cookie, the eighth Deadmines boss, is off
 *   the route and the objective names only VanCleef, so an attempt at seven
 *   never chose to skip anything: Cookie is an optional extra, shown on the
 *   attempt (`cookie`, which reads any boss the registry marks optional) and
 *   never counted among its bosses or in the order.
 * - **Cost** is what the attempt's member runs cost, each read as the
 *   ladder reads a run's cost (`runCostReading`: the provider's charge, else
 *   the price table over the run's own tokens), summed. An attempt with any
 *   member unpriced has none: a partial sum would put it where no attempt
 *   was. It is shown and never orders anything.
 * - **Deaths and wipes** are shown and never order anything. A wipe is read
 *   off the encounters, as `bun wb inspect encounters` lists them (version
 *   7, `wipeMomentsOf`): a pull of a boss lost with at least half the party
 *   down (an encounter of several once an attempt), or every member fallen
 *   within one stretch of combat with no pull lost as a wipe ending there
 *   (adds, trash, a boss nobody's client read, or a pull the record ended
 *   inside or that read as a reset because most had already fallen before
 *   it). Before version 7 it was every character
 *   dead at once, which a raid whose dead are sent to the graveyard alive
 *   one by one almost never is: a raid's lost pulls read 0.
 * - **A row** is a model condition on one id: its best attempt under the
 *   board's order, how many of its counted attempts cleared ("k of n"), and
 *   n, shown from 1.
 * - **The order**: cleared rows first, by time to clear; then the rest by
 *   distinct bosses killed, more first, then by time to the last boss.
 * - **Stopped on** is shown and never orders anything (version 5): for an
 *   attempt not cleared, the route encounter it last pulled and never did,
 *   with the lowest health its clients read that boss at across its pulls
 *   (`stoppedOnOf`, off the members' fight tracks). It orders nothing on
 *   the Deadmines board; on Onyxia's, a one-boss raid, the lowest health
 *   ranks the attempts that did not kill her (`RANKS_BY_LOWEST_HEALTH`).
 *   From version 6 a client reads the boss wherever it has it in view (the
 *   session record's `health` events), not only as its selected target, so
 *   the reading and a lost pull no longer turn on what a character selected;
 *   a run recorded before those events reads exactly as it did.
 */

import { partyAttempt } from "../runner/src/campaigns";
import { conditionKey } from "./condition";
import { canonicalModelId } from "../infra/model-catalogue";
import { type CostedRun, runCostReading } from "./run-cost";
import { BOARD_EPISODE_IDS, type TaskEpisodeId } from "../runner/src/episodes";
import { taskDefinition } from "../runner/src/task-episodes";
import { creaturesOf, dungeonByStaged, ENCOUNTER_SETS, optionalOf, routeOf, type Dungeon } from "../runner/src/dungeons";
import { encountersOf, healthRead, partyFallsOf, partyWipesOf, resetsOf, setCreditsOf, wipesOfEncounters, type Encounter, type FightTrack } from "./encounters";
import type { ResultRun } from "./api-types";
import type { DungeonAttemptView, DungeonBoardView, DungeonBossView, DungeonRowView } from "./api-types-evals";

/** The derivation's version: bumped when what a row says or how rows order changes. */
export const DUNGEON_BOARD_VERSION = 7;

/**
 * A task episode's dungeon: the registry's entry for the scenario its pinned
 * definition is staged on. Both ids are staged on `moonbrook-mine`, the
 * Deadmines' (the registry's test pins it).
 */
export function boardDungeon(episode: TaskEpisodeId): Dungeon {
  const start = taskDefinition(episode).start;
  const d = start === undefined || start === "fresh" ? null : dungeonByStaged(start.staged);
  if (d === null) throw new Error(`${episode}: its staged start is no dungeon in runner/dungeons/`);
  return d;
}

/** The board's bosses as served: the dungeon's, in route order, the optional ones flagged. */
export function bossesOf(d: Dungeon): DungeonBossView[] {
  return d.bosses.map((b) => ({ entry: b.entry, name: b.name, ...(b.optional === true ? { optional: true as const } : {}) }));
}

/** One character's milestones, as its session record's `events` stream holds them, and its part in the boss fights. */
export interface CharacterMarks {
  character: string;
  kills: { ts: number; victimGuid: string; entry: number | null }[];
  deaths: number[];
  resurrects: number[];
  /** When the character first entered the instance, or null. */
  entered: number | null;
  /**
   * Its fight track (`encounters.ts`, off its trace and events): the boss
   * pulls the attempt's lowest boss health and its wipes are read from.
   * Absent or null where none was read; the bosses, the clear and the order
   * never read it.
   */
  fight?: FightTrack | null;
}

/** A task episode's run, with its characters' milestones (one on `deadmines`, five on `deadmines-solo`). */
export interface DungeonRun {
  run: ResultRun;
  characters: CharacterMarks[];
}

/** Whether a result row counts as the scheduler counts it: scored, not overridden, no extra. */
export function countedRow(r: ResultRun): boolean {
  return r.unscored === null && !r.episodeOverride && !r.extra;
}

/**
 * What a row is keyed on: the model, whichever provider served it
 * (`canonicalModelId`, operator 2026-11-16), and the ladder's condition
 * (`condition.ts`: series, harness, effort, wiki, window, loop and `yield`)
 * with the episode left out, so a row of either id names its
 * condition as the level ladders name theirs.
 */
export function boardKey(r: Pick<ResultRun, "model" | "harnessSeries" | "harness" | "effort" | "compactWindow" | "wiki" | "condition">): string {
  const id = r.condition?.id;
  let condition: string;
  if (id !== undefined && id.startsWith("{")) {
    const { episode: _episode, ...rest } = JSON.parse(id) as Record<string, unknown>;
    condition = JSON.stringify(rest);
  } else {
    condition = conditionKey({ series: r.harnessSeries, episode: null, harness: r.harness, tuple: { effort: r.effort, compactWindow: r.compactWindow ?? null, ...(r.wiki === false ? { wiki: false } : {}) } });
  }
  return `${r.model === null ? "" : canonicalModelId(r.model)}\n${condition}`;
}

/** A run's attempts on its id: runs grouped by party id, a run with none its own attempt. */
export function attemptsOf(runs: readonly DungeonRun[]): DungeonRun[][] {
  const by = new Map<string, DungeonRun[]>();
  for (const r of runs) {
    const key = r.run.party?.id ?? `run:${r.run.runId}`;
    const list = by.get(key);
    if (list === undefined) by.set(key, [r]);
    else list.push(r);
  }
  return [...by.values()];
}

/** When the characters' deaths and resurrections make a wipe, for a party of `size`: the death that left every one down, oldest first. */
export function wipeTimesOf(characters: readonly CharacterMarks[], size: number): number[] {
  const events = characters.flatMap((c) => [...c.deaths.map((ts) => ({ ts, c: c.character, dead: true })), ...c.resurrects.map((ts) => ({ ts, c: c.character, dead: false }))]);
  events.sort((a, b) => a.ts - b.ts || Number(a.dead) - Number(b.dead));
  const dead = new Set<string>();
  const wipes: number[] = [];
  let wiped = false;
  for (const e of events) {
    if (e.dead) dead.add(e.c);
    else dead.delete(e.c);
    if (!wiped && dead.size >= size) {
      wipes.push(e.ts);
      wiped = true;
    }
    if (wiped && dead.size < size) wiped = false;
  }
  return wipes;
}

/**
 * An attempt's wipes (board version 7), oldest first, as `bun wb inspect
 * encounters` lists them off the characters' fight tracks
 * (`wipesOfEncounters`): each lost pull at a boss with at least half the
 * party down (an encounter of several once an attempt), and each time every
 * member fell within one stretch of combat (`partyFallsOf`) with no pull lost
 * as a wipe ending on it: at adds, trash, a boss nobody's client read, or a
 * pull the record ended inside or that read as a reset. A reset alone is no
 * wipe. A party of one character falls at each of its deaths (`wipeTimesOf`,
 * size 1), so its count is its deaths, a lost pull's taken once. A record
 * with no fight track for any character reads as before version 7: every
 * character dead at once (`wipeTimesOf`), what the encounter sets' resets
 * still read.
 */
export function wipeMomentsOf(characters: readonly CharacterMarks[], size: number): number[] {
  const tracks = characters.map((c) => c.fight ?? null);
  if (!tracks.some((t) => t !== null)) return wipeTimesOf(characters, size);
  const falls = characters.length === 1 ? wipeTimesOf(characters, 1) : partyFallsOf(tracks);
  return wipesOfEncounters(encountersOf(tracks), partyWipesOf(tracks), falls, ENCOUNTER_SETS);
}

/** How many wipes an attempt's characters' record shows, for a party of `size` (`wipeMomentsOf`). */
export function wipesOf(characters: readonly CharacterMarks[], size: number): number {
  return wipeMomentsOf(characters, size).length;
}

/** Where an attempt got in its dungeon, from its characters' marks: what `attemptOf` and `bun wb inspect encounters` both read. */
export interface DungeonProgress {
  /** Each route encounter done, by its key entry, at when it was done. */
  credited: Map<number, number>;
  /** The route's encounters done, in the route's order. */
  bosses: number[];
  /** When the end was done, or null. */
  endTs: number | null;
  /** When the last route encounter was done, or null. */
  lastBossTs: number | null;
  /** The encounter the attempt stopped on (`DungeonAttemptView.stoppedOn`). */
  stoppedOn: DungeonStop | null;
}

/** The route encounter an attempt last pulled and never did, and the lowest health any member's client read its boss at, over all its pulls. */
export interface DungeonStop {
  entry: number;
  /** Percent; null for an encounter of several creatures, or where no pull read the boss's health. */
  lowestPct: number | null;
}

/**
 * An attempt's progress in `dungeon`, off its characters' marks. A route
 * encounter of one creature is done at its first kill, as it always was; one
 * of several (`all`) once every member died with no reset between
 * (`setCreditsOf`: a party wipe, or a lost pull at one of them). The kills
 * are the union over the characters, each victim once at its earliest.
 */
export function progressOf(dungeon: Dungeon, characters: readonly CharacterMarks[], size: number): DungeonProgress {
  const route = routeOf(dungeon);
  const sets = new Map(dungeon.bosses.flatMap((b) => (b.all === undefined ? [] : [[b.entry, { members: creaturesOf(b) }] as const])));
  const members = new Set([...sets.values()].flatMap((s) => s.members));
  const victims = new Map<string, { entry: number; ts: number }>();
  // A member of an encounter of several can die more than once (a reset brings it back under the same guid), so each of its kills is kept.
  const memberKills: { entry: number; ts: number }[] = [];
  for (const k of characters.flatMap((c) => c.kills)) {
    if (k.entry === null) continue;
    if (members.has(k.entry)) {
      memberKills.push({ entry: k.entry, ts: k.ts });
      continue;
    }
    if (!route.includes(k.entry)) continue;
    const prev = victims.get(k.victimGuid);
    if (prev === undefined || k.ts < prev.ts) victims.set(k.victimGuid, { entry: k.entry, ts: k.ts });
  }
  const tracks = characters.map((c) => c.fight ?? null);
  const encounters = tracks.some((t) => t !== null) ? encountersOf(tracks) : [];
  const resets = sets.size === 0 ? [] : resetsOf(encounters, wipeTimesOf(characters, size));
  const done = setCreditsOf([...victims.values(), ...memberKills], resets, sets);
  const credited = new Map(route.filter((e) => done.has(e)).map((e) => [e, done.get(e)!] as const));
  const bosses = route.filter((e) => credited.has(e));
  // The last boss as it always was read: each victim on the route at its own kill; an encounter of several where it was done.
  const times = [...[...victims.values()].map((v) => v.ts), ...[...sets.keys()].flatMap((k) => (credited.has(k) ? [credited.get(k)!] : []))];
  return {
    credited,
    bosses,
    endTs: credited.get(dungeon.end) ?? null,
    lastBossTs: times.length === 0 ? null : Math.max(...times),
    stoppedOn: stoppedOnOf(dungeon, encounters, credited),
  };
}

/**
 * The route encounter an attempt stopped on: of the route's encounters not
 * done, the one pulled last (a pull of any member, for one of several), with
 * the lowest health the party's clients read its boss at across all its
 * pulls. A pull nobody's target read (`healthRead` false) says nothing of
 * health. Null when every route encounter it pulled was done.
 */
export function stoppedOnOf(dungeon: Dungeon, encounters: readonly Encounter[], credited: ReadonlyMap<number, number>): DungeonStop | null {
  const keyOf = new Map<number, number>();
  for (const b of dungeon.bosses) if (b.optional !== true) for (const e of creaturesOf(b)) keyOf.set(e, b.entry);
  let last: { key: number; pull: number } | null = null;
  for (const e of encounters) {
    const key = keyOf.get(e.entry);
    if (key === undefined || credited.has(key)) continue;
    if (last === null || e.pull >= last.pull) last = { key, pull: e.pull };
  }
  if (last === null) return null;
  const key = last.key;
  if (dungeon.bosses.find((b) => b.entry === key)?.all !== undefined) return { entry: key, lowestPct: null };
  const read = encounters.filter((e) => e.entry === key && healthRead(e)).map((e) => e.low);
  return { entry: key, lowestPct: read.length === 0 ? null : Math.min(...read) };
}

/** An attempt's cost: its member runs' readings summed, or null when any member has none. */
export function costOf(runs: readonly CostedRun[]): number | null {
  let usd = 0;
  for (const r of runs) {
    const c = runCostReading(r);
    if (c === null) return null;
    usd += c.usd;
  }
  return runs.length === 0 ? null : usd;
}

/** One attempt in `dungeon`, derived. */
export function attemptOf(dungeon: Dungeon, members: readonly DungeonRun[]): DungeonAttemptView {
  const route = routeOf(dungeon);
  const optional = optionalOf(dungeon);
  const runs = members.map((m) => m.run);
  const verdict = partyAttempt(
    runs.map((r) => ({
      campaign: null,
      version: null,
      cell: null,
      ref: null,
      arm: null,
      counted: countedRow(r),
      live: r.live === true || r.pauseReason !== null,
      party: r.party === undefined ? null : { id: r.party.id, size: r.party.size },
      terminationReason: r.terminationReason,
    })),
  );
  const launchedAt = Math.min(...runs.map((r) => r.startedAt ?? Number.POSITIVE_INFINITY));
  const characters = members.flatMap((m) => m.characters);
  const kills = characters.flatMap((c) => c.kills);
  const size = runs[0]?.party?.size ?? Math.max(characters.length, 1);
  const progress = progressOf(dungeon, characters, size);
  const cookie = kills.some((k) => k.entry !== null && optional.includes(k.entry));
  const at = (ts: number | null): number | null => (ts === null || !Number.isFinite(launchedAt) ? null : Math.max(0, ts - launchedAt));
  const ended = runs.some((r) => r.terminationReason === "kill-target");
  // A clear is a kill-target ending with the definition's end done and every route encounter with it: a
  // kill-target ending by itself says only that some kill end was met, never which creature's.
  const cleared = verdict.counted && ended && progress.endTs !== null && progress.bosses.length === route.length;
  const entered = characters.map((c) => c.entered).filter((t): t is number => t !== null);
  const own = runs.find((r) => r.terminationReason !== null && r.terminationReason !== "party-ended") ?? runs[0];
  return {
    runIds: runs.map((r) => r.runId).sort(),
    party: runs[0]?.party?.id ?? null,
    launchedAt: Number.isFinite(launchedAt) ? launchedAt : null,
    counted: verdict.counted,
    live: verdict.live,
    cleared,
    reason: own?.terminationReason ?? null,
    // The end's kill as the server reported it, never the member run's own end.
    timeToClearMs: cleared ? at(progress.endTs) : null,
    bosses: progress.bosses,
    cookie,
    lastBossMs: at(progress.lastBossTs),
    stoppedOn: cleared ? null : progress.stoppedOn,
    enteredMs: at(entered.length === 0 ? null : Math.min(...entered)),
    deaths: characters.reduce((n, c) => n + c.deaths.length, 0),
    wipes: wipesOf(characters, size),
    costUsd: costOf(runs),
  };
}

/**
 * The board's order over attempts: cleared first, by time to clear; then by
 * distinct bosses, more first, then by time to the last boss. Negative when
 * `a` ranks above `b`; ties are left at 0 for the caller to break.
 */
export function compareAttempts(a: DungeonAttemptView, b: DungeonAttemptView): number {
  if (a.cleared !== b.cleared) return a.cleared ? -1 : 1;
  const inf = Number.POSITIVE_INFINITY;
  if (a.cleared) return (a.timeToClearMs ?? inf) - (b.timeToClearMs ?? inf);
  return b.bosses.length - a.bosses.length || (a.lastBossMs ?? inf) - (b.lastBossMs ?? inf);
}

/**
 * The boards whose attempts that did not clear rank, after `compareAttempts`,
 * by the lowest health their boss was brought to (`stoppedOn.lowestPct`,
 * lower first; an attempt with no reading after every one with one). Onyxia's
 * Lair alone: one boss, so an attempt that did not kill her has no bosses and
 * no last boss to rank by. Every other board orders as `compareAttempts` does
 * and never reads `stoppedOn`.
 */
export const RANKS_BY_LOWEST_HEALTH: readonly TaskEpisodeId[] = ["onyxia-solo"];

/** The board's order over attempts for `episode`: `compareAttempts`, then the lowest boss health where the board ranks by it. */
export function attemptOrder(episode: TaskEpisodeId): (a: DungeonAttemptView, b: DungeonAttemptView) => number {
  if (!RANKS_BY_LOWEST_HEALTH.includes(episode)) return compareAttempts;
  return (a, b) => compareAttempts(a, b) || (a.cleared ? 0 : (a.stoppedOn?.lowestPct ?? 101) - (b.stoppedOn?.lowestPct ?? 101));
}

/** One id's table: a row per condition, ordered. Only counted attempts are a row's evidence. */
export function boardOf(episode: TaskEpisodeId, runs: readonly DungeonRun[]): DungeonBoardView {
  const dungeon = boardDungeon(episode);
  const order = attemptOrder(episode);
  const mine = runs.filter((r) => r.run.episode === episode && r.run.episodeSource === "stamped");
  const byCondition = new Map<string, DungeonRun[]>();
  for (const r of mine) {
    const k = boardKey(r.run);
    const list = byCondition.get(k);
    if (list === undefined) byCondition.set(k, [r]);
    else list.push(r);
  }
  const rows: DungeonRowView[] = [];
  for (const list of byCondition.values()) {
    const attempts = attemptsOf(list).map((members) => attemptOf(dungeon, members)).filter((a) => a.counted);
    if (attempts.length === 0) continue;
    const ranked = [...attempts].sort((a, b) => order(a, b) || (a.launchedAt ?? 0) - (b.launchedAt ?? 0));
    const r = list[0]!.run;
    rows.push({
      // One model whichever provider served it (operator, 2026-11-16).
      model: r.model === null ? null : canonicalModelId(r.model),
      effort: r.effort,
      harness: r.harness,
      ...(r.compactWindow != null ? { compactWindow: r.compactWindow } : {}),
      series: r.harnessSeries,
      condition: {
        loop: r.condition?.loop ?? "snippet",
        yield: r.condition?.yield ?? false,
        pinned: r.condition?.pinned ?? true,
        wiki: r.condition?.wiki ?? r.wiki !== false,
      },
      n: attempts.length,
      cleared: attempts.filter((a) => a.cleared).length,
      best: ranked[0]!,
    });
  }
  rows.sort((a, b) => order(a.best, b.best) || b.cleared - a.cleared || (a.model ?? "").localeCompare(b.model ?? "") || (a.effort ?? "").localeCompare(b.effort ?? ""));
  return { episode, bosses: bossesOf(dungeon), rows };
}

/** Every table, one per id with one. */
export function boardsOf(runs: readonly DungeonRun[]): DungeonBoardView[] {
  return BOARD_EPISODE_IDS.map((ep) => boardOf(ep, runs));
}
