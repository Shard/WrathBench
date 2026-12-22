/**
 * What a run's timeline marks, and as what: the one rule the dashboard's
 * timeline, the replay video's chapter list and the camera that cuts the
 * video all read (operator, 2026-11-16).
 *
 * - A **chapter** is a level reached or a boss killed, and nothing else. A
 *   turn-in was one until a real run's bar was a solid band of them, and a
 *   zone crossed likewise: neither says where in a run a reader is.
 * - A death is an **event**: a red tick, never a chapter.
 * - A boss **pull** and a **wipe** are events too (operator, 2026-12-02), on
 *   the timeline only: derived from the session record (`encounters.ts`),
 *   never recorded as marks, so the camera and the chapter list do not know
 *   them (`TimelineKind` is wider than `MarkKind` for exactly these).
 * - Everything else the camera once marked (`quest`, `zone`) is nothing. A
 *   `clips.json` cut before this rule still lists them and still plays; a
 *   reader drops them here rather than drawing them.
 *
 * Pure, with no imports beyond types, the import-free kinds
 * (`runner/src/mark-kinds.ts`) and the import-free encounter rules
 * (`encounters.ts`): the camera in `infra/`, the viewer and the browser
 * bundle all load it.
 */

import type { LevelUpFacts } from "./api-types";
import { bossLessWipes, pullFallWipes, resetsOf, setCreditsOf, type Encounter } from "./encounters";

import { isChapter, MARK_KINDS, type MarkKind, type MarkRole } from "../runner/src/mark-kinds";

/** Creature rank 3 is a boss (`creature_template.rank`). */
const BOSS_RANK = 3;

/**
 * Whether a recorded kill is a boss kill: the creature's rank says so, or its
 * entry is one a caller names (a five-man dungeon's bosses are elites, rank 1,
 * and are known only by entry).
 */
export function isBossKill(kill: { entry?: number | null | undefined; rank?: number | null | undefined }, named: ReadonlySet<number> = new Set()): boolean {
  return kill.rank === BOSS_RANK || (typeof kill.entry === "number" && named.has(kill.entry));
}

/**
 * A run's boss kills off the kills the server reported to it: each boss once
 * (a party's kill is told to every member in range, and a recorder that
 * restarted can be told again), oldest first, named where `names` knows the
 * entry.
 */
export function bossKillsOf(
  kills: readonly { ts: number; victimGuid: string; entry: number | null; rank?: number | undefined }[],
  named: ReadonlySet<number>,
  names: ReadonlyMap<number, string> = new Map(),
): BossKill[] {
  const seen = new Set<string>();
  const out: BossKill[] = [];
  for (const k of [...kills].sort((a, b) => a.ts - b.ts)) {
    if (!isBossKill(k, named) || seen.has(k.victimGuid)) continue;
    seen.add(k.victimGuid);
    out.push({ ts: k.ts, entry: k.entry, name: k.entry === null ? null : (names.get(k.entry) ?? null) });
  }
  return out;
}

/** What a timeline draws: the recorded marks' kinds, the two only an encounter has, and an arena match's rounds. */
export type TimelineKind = MarkKind | "pull" | "wipe" | "round";

/** The order marks at one instant are drawn in: the recorded kinds', then a pull, then a wipe. */
const KIND_ORDER: readonly TimelineKind[] = [...MARK_KINDS, "pull", "wipe", "round"];

/** One mark on a run's timeline, at a run time. */
export interface TimelineMark {
  /** Run time, epoch ms. */
  ts: number;
  kind: TimelineKind;
  role: MarkRole;
  /** Our own short text: numbers and ids, never game prose. */
  label: string;
  /** A level mark's level. */
  level?: number;
}

/** A boss kill as a run's detail states it. */
export interface BossKill {
  ts: number;
  entry: number | null;
  name: string | null;
}

/**
 * The levels gained across a run's state samples: one per climb between two
 * consecutive readings, at the later one. What a detail that carries no level
 * marks (a public snapshot, a run from before the marks) is read by; the
 * samples are a minute apart, so it is a minute coarser than a mark.
 */
function levelUpsOf(states: readonly { ts: number; level: number | null }[]): { ts: number; from: number; to: number }[] {
  const out: { ts: number; from: number; to: number }[] = [];
  let level: number | null = null;
  for (const s of states) {
    if (s.level === null) continue;
    if (level !== null && s.level > level) out.push({ ts: s.ts, from: level, to: s.level });
    level = s.level;
  }
  return out;
}

/**
 * A run's marks, oldest first, from what its detail records: each level
 * gained (a recorder's first reading states a baseline and is not one), each
 * boss kill, each death that carries a time. The levels come from the level
 * marks where the detail has them and from its state samples where it does
 * not.
 */
export function runMarks(facts: {
  leveling?: Pick<LevelUpFacts, "marks"> | null | undefined;
  states?: readonly { ts: number; level: number | null }[] | undefined;
  deaths?: { sites: readonly { ts?: number | undefined }[] } | null | undefined;
  bosses?: readonly BossKill[] | null | undefined;
}): TimelineMark[] {
  const out: TimelineMark[] = [];
  const levels = facts.leveling?.marks ?? levelUpsOf(facts.states ?? []);
  for (const m of levels) {
    if (m.from === null || m.to <= m.from) continue;
    out.push({ ts: m.ts, kind: "level", role: "chapter", label: `level ${m.to}`, level: m.to });
  }
  for (const b of facts.bosses ?? []) {
    out.push({ ts: b.ts, kind: "boss", role: "chapter", label: b.name ?? (b.entry === null ? "boss killed" : `boss ${b.entry}`) });
  }
  for (const d of facts.deaths?.sites ?? []) {
    if (typeof d.ts === "number") out.push({ ts: d.ts, kind: "death", role: "event", label: "died" });
  }
  return sortMarks(out);
}

function sortMarks(marks: TimelineMark[]): TimelineMark[] {
  return marks.sort((a, b) => a.ts - b.ts || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
}

/** A lost attempt in a few words: how it ended, how low the boss got, and who was down. */
export function lostLabel(e: Pick<Encounter, "outcome" | "low" | "down" | "members">): string {
  return `${e.outcome === "reset" ? "reset" : "wipe"} at ${e.low}%${e.members > 0 ? ` · ${e.down} of ${e.members} down` : ""}`;
}

/** A stretch of the timeline one attempt at a boss took, or one arena round, by the side that won it. */
export interface AttemptBand {
  from: number;
  /** Null while it is still being fought: the band runs to the bar's end. */
  to: number | null;
  outcome: Encounter["outcome"] | "a" | "b" | "draw" | "none";
}

/**
 * A run's or a party's marks with its encounters laid in (`encountersOf`):
 * a pull where each attempt began, a wipe where one was lost (a reset reads
 * as one: the attempt failed either way, and its label says which), and a
 * boss mark at each kill, in place of the detail's own for the same boss so
 * one kill is one mark. `name` is the registry's short name for one creature
 * (`creatureName`).
 *
 * An encounter of several creatures (`sets`, the registry's `ENCOUNTER_SETS`)
 * is one boss mark, where it was done (`setCreditsOf`, its resets off
 * `wipes`, the times the whole party was down at once: `partyWipesOf`), named
 * for the encounter: a member's own kill is no chapter, while its pulls and
 * wipes are marked as any boss's.
 *
 * `falls` are the times the party fell, each a "party wipe" mark where no
 * lost encounter ends on it (`bossLessWipes`): `partyFallsOf`, every member
 * fallen within one stretch of combat, which a raid released alive at once
 * also leaves, so the wipes at adds and trash are marked as `bun wb inspect
 * encounters` lists them. `wipes` where it is not given.
 */
export function withEncounters(
  marks: readonly TimelineMark[],
  encounters: readonly Encounter[],
  wipes: readonly number[],
  name: (entry: number) => string | null,
  sets: ReadonlyMap<number, { name: string; members: readonly number[] }> = new Map(),
  falls: readonly number[] = wipes,
): { marks: TimelineMark[]; attempts: AttemptBand[] } {
  if (encounters.length === 0 && wipes.length === 0 && falls.length === 0) return { marks: [...marks], attempts: [] };
  const who = (e: Encounter): string => name(e.entry) ?? `boss ${e.entry}`;
  const pullLabel = (e: Encounter): string => (e.attempt > 1 || encounters.some((x) => x.entry === e.entry && x.attempt > 1) ? ` · pull ${e.attempt}` : "");
  const member = new Set([...sets.values()].flatMap((s) => s.members));
  const killed = encounters.filter((e) => e.outcome === "kill");
  // The detail's boss mark for a kill an encounter states: the same kill, told twice.
  const dup = (m: TimelineMark): boolean => m.kind === "boss" && killed.some((e) => Math.abs(e.end! - m.ts) <= 120_000 && (m.label === who(e) || m.label === `boss ${e.entry}`));
  const out: TimelineMark[] = marks.filter((m) => !dup(m));
  const attempts: AttemptBand[] = [];
  for (const e of encounters) {
    const n = pullLabel(e);
    if (e.end === null || e.end > e.pull) {
      out.push({ ts: e.pull, kind: "pull", role: "event", label: `${who(e)}${n}` });
      attempts.push({ from: e.pull, to: e.end, outcome: e.outcome });
    }
    if (e.end === null) continue;
    if (e.outcome === "kill") {
      if (!member.has(e.entry)) out.push({ ts: e.end, kind: "boss", role: "chapter", label: `${who(e)} killed${n}` });
    } else out.push({ ts: e.end, kind: "wipe", role: "event", label: `${who(e)}${n} · ${lostLabel(e)}` });
  }
  if (sets.size > 0) {
    const credits = setCreditsOf(
      killed.map((e) => ({ ts: e.end!, entry: e.entry })),
      resetsOf(encounters, wipes),
      sets,
    );
    for (const [key, ts] of credits) {
      const set = sets.get(key);
      if (set !== undefined) out.push({ ts, kind: "boss", role: "chapter", label: `${set.name} killed` });
    }
  }
  for (const ts of bossLessWipes(encounters, falls)) out.push({ ts, kind: "wipe", role: "event", label: "party wipe" });
  // A fall at a pull the record ended inside, or one that read as a reset, is a wipe at that pull's boss.
  for (const { ts, encounter: e } of pullFallWipes(encounters, falls)) out.push({ ts, kind: "wipe", role: "event", label: `${who(e)}${pullLabel(e)} · party wipe` });
  return { marks: sortMarks(out), attempts };
}

/** The level a run began on: its level marks' word, else its first state sample's. */
export function startLevelOf(facts: { leveling?: Pick<LevelUpFacts, "startLevel"> | null | undefined; states?: readonly { level: number | null }[] | undefined }): number | null {
  return facts.leveling?.startLevel ?? facts.states?.find((s) => s.level !== null)?.level ?? null;
}

/** The marks that are chapters. */
export function chaptersOf<T extends { type: string }>(marks: readonly T[]): T[] {
  return marks.filter((m) => isChapter(m.type));
}

/**
 * The level a run is on at each stretch of `span`, for the timeline's bands:
 * one band per level, from the mark that reached it to the next. The first
 * band, before any level mark, carries `start` (the level the run began on)
 * or null where that is unknown.
 */
export function levelBands(marks: readonly TimelineMark[], span: { from: number; to: number }, start: number | null = null): { from: number; to: number; level: number | null }[] {
  const out: { from: number; to: number; level: number | null }[] = [];
  let at = span.from;
  let level = start;
  for (const m of marks) {
    if (m.kind !== "level" || m.level === undefined) continue;
    const ts = Math.min(span.to, Math.max(span.from, m.ts));
    if (ts > at) out.push({ from: at, to: ts, level });
    at = ts;
    level = m.level;
  }
  if (span.to > at || out.length === 0) out.push({ from: at, to: span.to, level });
  return out;
}
