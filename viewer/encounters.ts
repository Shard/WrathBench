/**
 * Boss encounters, derived: each pull of a registered boss, and how it ended
 * (a kill, a wipe, or the boss let go), from what a character's session
 * record already holds. Nothing here is recorded for it, so a run from before
 * this existed has its encounters too.
 *
 * What one character contributes is its `FightTrack` (`fightOf`, off its
 * trace and its events): the health of a registered boss while the character
 * had it targeted, and wherever its client had the boss in view (the events
 * stream's `health` readings, recorded from the stack's 2026-12 release on),
 * when the character was down or in combat, and the boss kills its client
 * was told of. `encountersOf` merges every member's on one
 * clock: one character's for a solo run, a party's five runs, a fan-out
 * run's characters.
 *
 * The rules, in the order they are applied:
 *
 * - A **pull** is the first reading of a boss below full health while some
 *   member is alive and in combat. A reading is a change the record wrote:
 *   a target's health as the trace wrote it on a change (the restatement at a
 *   segment's head is never one, so a target held since the last attempt
 *   pulls nothing), or an events `health` row, which is written only on a
 *   change or for a creature first seen hurt. A record from before the
 *   `health` rows has the target's alone, and reads as it always did.
 * - A **kill** is the boss's kill line, which every member in range is told.
 * - A kill with no pull before it (nobody's client read the boss below full:
 *   on a record with no `health` rows, a program that casts by guid sets no
 *   target) began where the party's
 *   **combat** that the kill ended began: the first member alive and in
 *   combat after a quiet of `QUIET_MS`, or the last encounter's end where
 *   that is later. It has no health reading but the kill's. A kill outside
 *   any combat the record saw stands alone, at its own time.
 * - Otherwise the attempt is over once no member is both alive and in combat
 *   for `QUIET_MS`, or when the boss reads full health again: at once with
 *   nobody fighting, and with the party fighting on only once `QUIET_MS`
 *   passes with nothing lower read (a boss that reads 99, 100, 99 in a few
 *   seconds is one pull), ending where it read full. A **wipe** when at least
 *   half the members whose state is known went down since the pull, by its
 *   end or within `LAST_DOWN_MS` after (the last ones standing often outlive
 *   the fight by a few seconds, and one who ran out does not undo it), each
 *   counted once however often it died: where a released character is alive
 *   again at once (Naxxramas's graveyard), few are down at the end of a pull
 *   that killed them all. A **reset** when the party walked away.
 * - A **party wipe** (`partyWipesOf`) is every member down at once, boss or no
 *   boss: a pack of trash ends an attempt as surely. A lost attempt at a boss
 *   no client read is only this: the record says the party fell, not to
 *   whom, so no encounter is made of it. `partyFallsOf` reads the same
 *   cumulatively, every member fallen within one stretch of combat, which is
 *   what a party released alive at once leaves.
 *
 * No phases: a boss's phases are thresholds this repository would have to
 * state from game knowledge. The lowest health an attempt reached says how
 * far it got, and is what the record observed.
 *
 * Pure, with no imports: the viewer, the inspect view and the browser bundle
 * all load it.
 */

/** A character is down: dead, or a ghost. */
export const FIGHT_DOWN = 1;
/** A character is in combat. */
export const FIGHT_COMBAT = 2;

/** How long nobody may be alive and in combat before an attempt is over. */
export const QUIET_MS = 10_000;
/** A reset becomes a wipe when enough members are down within this of its end. */
const LAST_DOWN_MS = 120_000;
/** With nobody fighting, a full-health reading within this of the latest lower one is a client behind the others, not the boss letting go. */
const STALE_FULL_MS = 3_000;
/** A kill line this long after an attempt closed still makes it a kill: the last blow can land as the last member falls. */
const LATE_KILL_MS = 20_000;
/** A second kill line for a boss within this of the first is the same kill, told to another member. */
const SAME_KILL_MS = 120_000;

/**
 * One character's part in the fights, as a track carries it
 * (`TrackResponse.fight`). Numbers only, oldest first in each list.
 */
export interface FightTrack {
  /**
   * `[ts, entry, health %]`: a registered boss's health as this character's
   * target, at each change; and `map, x, y` after them where the record says
   * where the boss was (the trace's `target.at`, whole yards; a record from
   * before it carries none, and its replay draws no boss).
   */
  sights: Sight[];
  /** `[ts, bits]`: `FIGHT_DOWN`, `FIGHT_COMBAT`, at each change. */
  flags: [number, number][];
  /** `[ts, entry]`: the boss kills this character's client was told of. */
  kills: [number, number][];
}

/** One reading of a boss: its health, and where it was when the record says. */
export type Sight = [ts: number, entry: number, hp: number] | [ts: number, entry: number, hp: number, map: number, x: number, y: number];

/** A boss moved this far, in yards, is drawn somewhere new: the members' own readings of one spot differ by less. */
export const BOSS_STEP = 4;

export type EncounterOutcome = "kill" | "wipe" | "reset";

/** One pull of one boss. */
export interface Encounter {
  entry: number;
  /** Which pull of this boss it is, from 1. */
  attempt: number;
  pull: number;
  /** When it ended; null while it is still being fought. */
  end: number | null;
  outcome: EncounterOutcome | null;
  /** The lowest health the boss was read at, in percent; 0 on a kill. */
  low: number;
  /** `[ts, health %]`, at each change, from the pull; only the kill's 0 where nobody's target read the boss. */
  hp: [number, number][];
  /** How many members went down in it (since its pull, or within `LAST_DOWN_MS` of its end), each once, of how many whose state was known when it ended. */
  down: number;
  members: number;
  /** `[ts, map, x, y]`: where the boss was, at each move of `BOSS_STEP` yards; absent where no reading said. */
  where?: [number, number, number, number][];
}

/** A lost attempt is a wipe when at least half the party was down: the few who ran out or outlived it do not make it a reset. */
function wiped(t: { down: number; known: number }): boolean {
  return t.known > 0 && t.down * 2 >= t.known;
}

/** A trace row as `fightOf` reads it: a `key` or a `state` row's `ts`, `kind` and `data`. */
export interface FightTraceRow {
  ts: number;
  kind: string;
  /** The character's map, on the rows that carry a position (`key`, `pos`). */
  map?: unknown;
  data?: Record<string, unknown> | null;
}

/** An events row as `fightOf` reads it: a `kill`, an `instance` transfer, or the stream's `key`. */
export interface FightEventRow {
  ts: number;
  kind: string;
  entry?: unknown;
  /** A `health` row's whole percent. */
  hpPct?: unknown;
  event?: unknown;
  instanceType?: unknown;
  state?: { instanceType?: unknown } | null;
}

/**
 * One character's `FightTrack` off its trace rows (`key`, `state`, and `pos`
 * for the map the character is on, in file order) and its `kill`, `instance`,
 * `health` and `key` events; null when it never read a boss, was told of no
 * boss kill and was never inside an instance, so a run in the open world
 * carries nothing. A member who never targets the boss (a healer) still says
 * when it was down, which is what a wipe is counted by, and on a record with
 * `health` rows reads the boss wherever it had it in view. Those readings
 * carry no place (a replay places the boss by a target's `at`), and join the
 * target's in time order.
 */
export function fightOf(trace: Iterable<FightTraceRow>, events: Iterable<FightEventRow>, bosses: ReadonlySet<number>): FightTrack | null {
  const t = fightTraceFold(bosses);
  t.add(trace);
  const e = fightEventsFold(bosses);
  e.add(events);
  return fightFrom(t, e);
}

/**
 * `fightOf`'s trace half as a fold: rows are added in file order, any number
 * at a time, and only what the track keeps is held between them. What lets a
 * reader walk a long record a few segments at a time rather than holding every
 * row of it at once (`fight-read.ts`); `fightOf` is the same fold over one
 * iterable, so the two cannot come to different answers.
 */
export interface FightTraceFold {
  add(rows: Iterable<FightTraceRow>): void;
  readonly sights: FightTrack["sights"];
  readonly flags: FightTrack["flags"];
  /** A fold in the same state that rows added to leave this one as it is: what lets a reader keep the fold of a record's closed segments and add only the rest. */
  clone(): FightTraceFold;
}

/** `fightOf`'s events half as a fold, like `FightTraceFold`. */
export interface FightEventsFold {
  add(rows: Iterable<FightEventRow>): void;
  readonly kills: FightTrack["kills"];
  readonly seen: FightTrack["sights"];
  readonly instanced: boolean;
  clone(): FightEventsFold;
}

interface TraceFoldState {
  sights: FightTrack["sights"];
  flags: FightTrack["flags"];
  dead: boolean;
  ghost: boolean;
  combat: boolean;
  bits: number;
  map: number | null;
}

export function fightTraceFold(bosses: ReadonlySet<number>, from?: TraceFoldState): FightTraceFold {
  const sights: FightTrack["sights"] = from === undefined ? [] : [...from.sights];
  const flags: FightTrack["flags"] = from === undefined ? [] : [...from.flags];
  let dead = from?.dead ?? false;
  let ghost = from?.ghost ?? false;
  let combat = from?.combat ?? false;
  let bits = from?.bits ?? -1;
  let map: number | null = from?.map ?? null;
  const add = (trace: Iterable<FightTraceRow>): void => {
    for (const row of trace) {
      if (typeof row.map === "number") map = row.map;
      if (row.kind !== "key" && row.kind !== "state") continue;
      const d = row.data;
      if (d === null || d === undefined) continue;
      if (typeof d["dead"] === "boolean") dead = d["dead"];
      if (typeof d["ghost"] === "boolean") ghost = d["ghost"];
      if (typeof d["combat"] === "boolean") combat = d["combat"];
      const now = (dead || ghost ? FIGHT_DOWN : 0) | (combat ? FIGHT_COMBAT : 0);
      if (now !== bits && ("dead" in d || "ghost" in d || "combat" in d)) {
        bits = now;
        flags.push([row.ts, now]);
      }
      // A change only: a segment's head restates a target nobody has looked at since.
      if (row.kind !== "state") continue;
      const t = d["target"] as { kind?: unknown; entry?: unknown; hpPct?: unknown; at?: unknown } | null | undefined;
      if (t === null || t === undefined || t.kind !== "creature") continue;
      if (typeof t.entry !== "number" || !bosses.has(t.entry) || typeof t.hpPct !== "number") continue;
      const at = Array.isArray(t.at) && typeof t.at[0] === "number" && typeof t.at[1] === "number" && map !== null ? ([map, t.at[0], t.at[1]] as const) : null;
      const last = sights[sights.length - 1];
      if (last !== undefined && last[1] === t.entry && last[2] === t.hpPct && last[3] === at?.[0] && last[4] === at?.[1] && last[5] === at?.[2]) continue;
      sights.push(at === null ? [row.ts, t.entry, t.hpPct] : [row.ts, t.entry, t.hpPct, ...at]);
    }
  };
  return { add, sights, flags, clone: () => fightTraceFold(bosses, { sights, flags, dead, ghost, combat, bits, map }) };
}

export function fightEventsFold(bosses: ReadonlySet<number>, from?: Pick<FightEventsFold, "kills" | "seen" | "instanced">): FightEventsFold {
  const kills: FightTrack["kills"] = from === undefined ? [] : [...from.kills];
  const seen: FightTrack["sights"] = from === undefined ? [] : [...from.seen];
  const fold: FightEventsFold & { instanced: boolean } = {
    kills,
    seen,
    instanced: from?.instanced ?? false,
    clone: () => fightEventsFold(bosses, fold),
    add(events: Iterable<FightEventRow>): void {
      for (const e of events) {
        if (e.kind === "health" && typeof e.entry === "number" && bosses.has(e.entry) && typeof e.hpPct === "number") seen.push([e.ts, e.entry, e.hpPct]);
        else if (e.kind === "kill" && typeof e.entry === "number" && bosses.has(e.entry)) kills.push([e.ts, e.entry]);
        else if (e.kind === "instance" && e.event === "entered" && typeof e.instanceType === "number" && e.instanceType > 0) fold.instanced = true;
        else if (e.kind === "key" && typeof e.state?.instanceType === "number" && e.state.instanceType > 0) fold.instanced = true;
      }
    },
  };
  return fold;
}

/** The track the two folds make, every row of each added: `fightOf`'s result. Leaves both folds as they were, so more rows can still be added to them. */
export function fightFrom(trace: FightTraceFold, events: FightEventsFold): FightTrack | null {
  const kills = [...events.kills].sort((a, b) => a[0] - b[0]);
  // The readings in view join the target's in time order; a record with none keeps the trace's as it was.
  const sights = events.seen.length === 0 ? [...trace.sights] : [...trace.sights, ...events.seen].sort((a, b) => a[0] - b[0]);
  if (sights.length === 0 && kills.length === 0 && !events.instanced) return null;
  return { sights, flags: [...trace.flags], kills };
}

type Merged =
  | { ts: number; order: 0; member: number; bits: number }
  | { ts: number; order: 1; member: number; entry: number; hp: number; at: [number, number, number] | null }
  | { ts: number; order: 2; entry: number };

/**
 * The encounters of the members' tracks together, oldest first. A member with
 * no track (a run from before the trace, a track that failed) is passed as
 * null or left out; it is then no part of "every member".
 */
export function encountersOf(tracks: readonly (FightTrack | null | undefined)[]): Encounter[] {
  const merged: Merged[] = [];
  tracks.forEach((t, member) => {
    if (t === null || t === undefined) return;
    for (const [ts, bits] of t.flags) merged.push({ ts, order: 0, member, bits });
    for (const [ts, entry, hp, map, x, y] of t.sights) merged.push({ ts, order: 1, member, entry, hp, at: map === undefined || x === undefined || y === undefined ? null : [map, x, y] });
    for (const [ts, entry] of t.kills) merged.push({ ts, order: 2, entry });
  });
  merged.sort((a, b) => a.ts - b.ts || a.order - b.order);

  const out: Encounter[] = [];
  const open = new Map<number, Encounter>();
  const attempts = new Map<number, number>();
  /** Each member's flags; absent until its first reading. */
  const bits = new Map<number, number>();
  /** Since when nobody was alive and in combat. */
  let quiet: number | null = null;
  /** The party's latest stretch of combat. */
  let spell: Stretch | null = null;
  /**
   * What an attempt carries while it is read and for `LAST_DOWN_MS` after:
   * the members who went down since its pull, its latest reading below full,
   * and the full-health reading it is held open over while the party fights on.
   */
  const held = new Map<Encounter, { fell: Set<number>; below: number; full: number | null }>();

  const isDown = (b: number | undefined): boolean => b !== undefined && (b & FIGHT_DOWN) !== 0;
  const engaged = (): boolean => {
    for (const b of bits.values()) if ((b & FIGHT_COMBAT) !== 0 && (b & FIGHT_DOWN) === 0) return true;
    return false;
  };
  /** The attempts just lost: a death soon after still counts among those down, and can make a reset a wipe. */
  let soft: Encounter[] = [];
  const close = (e: Encounter, end: number, outcome: "kill" | null): void => {
    const h = held.get(e)!;
    // Down is everyone who fell since the pull, and anyone down at its end: a character
    // released alive at once (Naxxramas's graveyard) still died in it.
    for (const [member, b] of bits) if (isDown(b)) h.fell.add(member);
    h.full = null;
    e.end = Math.max(end, e.pull);
    e.down = h.fell.size;
    e.members = bits.size;
    e.outcome = outcome ?? (wiped({ down: e.down, known: e.members }) ? "wipe" : "reset");
    open.delete(e.entry);
    if (e.outcome !== "kill") soft.push(e);
    else held.delete(e);
  };
  const begin = (entry: number, ts: number, hp: number | null): Encounter => {
    const attempt = (attempts.get(entry) ?? 0) + 1;
    attempts.set(entry, attempt);
    const e: Encounter = { entry, attempt, pull: ts, end: null, outcome: null, low: hp ?? 100, hp: hp === null ? [] : [[ts, hp]], down: 0, members: 0 };
    for (const s of soft) held.delete(s);
    soft = [];
    out.push(e);
    open.set(entry, e);
    held.set(e, { fell: new Set(), below: ts, full: null });
    return e;
  };
  /** Close what a quiet spell has ended, and what has read full for `QUIET_MS` while the party fought on, as of `ts`. */
  const settle = (ts: number): void => {
    for (const e of [...open.values()]) {
      const full = held.get(e)!.full;
      if (full !== null && ts - full >= QUIET_MS) close(e, full, null);
    }
    if (quiet === null || open.size === 0 || ts - quiet < QUIET_MS) return;
    for (const e of [...open.values()]) close(e, quiet, null);
  };

  for (const m of merged) {
    settle(m.ts);
    if (m.order === 0) {
      const fell = isDown(m.bits) && !isDown(bits.get(m.member));
      bits.set(m.member, m.bits);
      if (fell) {
        for (const e of open.values()) held.get(e)!.fell.add(m.member);
        for (const e of soft) {
          if (m.ts - e.end! > LAST_DOWN_MS) continue;
          const h = held.get(e)!;
          h.fell.add(m.member);
          e.down = h.fell.size;
          if (wiped({ down: e.down, known: e.members })) e.outcome = "wipe";
        }
      }
      soft = soft.filter((e) => {
        if (m.ts - e.end! <= LAST_DOWN_MS) return true;
        held.delete(e);
        return false;
      });
      spell = stretchAt(spell, m.ts, engaged()).spell;
      if (engaged()) quiet = null;
      else {
        quiet ??= m.ts;
        // The party stopped fighting while the boss read full: it let go when it read so.
        for (const e of [...open.values()]) {
          const full = held.get(e)!.full;
          if (full !== null) close(e, full, null);
        }
      }
      continue;
    }
    if (m.order === 1) {
      const e = open.get(m.entry) ?? (m.hp < 100 && m.hp > 0 && engaged() ? begin(m.entry, m.ts, m.hp) : undefined);
      if (e === undefined) continue;
      const h = held.get(e)!;
      if (m.at !== null) {
        const last = e.where?.[e.where.length - 1];
        if (last === undefined || last[1] !== m.at[0] || Math.hypot(last[2] - m.at[1], last[3] - m.at[2]) >= BOSS_STEP) (e.where ??= []).push([m.ts, ...m.at]);
      }
      if (m.hp >= 100) {
        // Full health again: the boss let go, whatever anyone's combat flag still says, but
        // not yet while the party fights on: a boss that reads 99, 100, 99 in a few seconds
        // is one pull, so the attempt is held open over the full reading until the party
        // stops fighting or `QUIET_MS` passes with nothing lower read, and ends where it read
        // full. With nobody fighting, not within a few seconds of the latest lower reading:
        // that is another member's client a moment behind, or one targeting it late.
        if (engaged()) h.full ??= m.ts;
        else if (m.ts - h.below > STALE_FULL_MS) close(e, quiet ?? m.ts, null);
        continue;
      }
      h.below = m.ts;
      h.full = null;
      if (e.hp[e.hp.length - 1]?.[1] !== m.hp) e.hp.push([m.ts, m.hp]);
      if (m.hp < e.low) e.low = m.hp;
      continue;
    }
    const e = open.get(m.entry);
    if (e !== undefined) {
      if (e.hp[e.hp.length - 1]?.[1] !== 0) e.hp.push([m.ts, 0]);
      e.low = 0;
      close(e, m.ts, "kill");
      continue;
    }
    const last = [...out].reverse().find((x) => x.entry === m.entry);
    if (last !== undefined && last.end !== null) {
      if (last.outcome === "kill" && m.ts - last.end <= SAME_KILL_MS) continue;
      if (last.outcome !== "kill" && m.ts - last.end <= LATE_KILL_MS) {
        last.hp.push([m.ts, 0]);
        last.low = 0;
        last.end = m.ts;
        last.outcome = "kill";
        // A kill stays one: a death after it no longer makes it a wipe.
        soft = soft.filter((x) => x !== last);
        held.delete(last);
        continue;
      }
    }
    // A kill nobody's target ever read below full: pulled where the combat it ended began,
    // and never before the last encounter ended; with no such combat, the kill alone.
    const fought = spell !== null && (spell.to === null || m.ts - spell.to <= LATE_KILL_MS) ? spell.from : m.ts;
    const after = out.reduce((t, x) => (x.end !== null && x.end <= m.ts ? Math.max(t, x.end) : t), fought);
    const lone = begin(m.entry, after, null);
    lone.hp.push([m.ts, 0]);
    lone.low = 0;
    close(lone, m.ts, "kill");
  }
  const end = merged[merged.length - 1]?.ts;
  if (end !== undefined) settle(end);
  return out.sort((a, b) => a.pull - b.pull);
}

/** The encounter being fought at `ts`: the one pulled last among those open then. */
export function encounterAt(encounters: readonly Encounter[], ts: number): Encounter | null {
  let best: Encounter | null = null;
  for (const e of encounters) {
    if (e.pull > ts) break;
    if (e.pull === e.end) continue;
    if (e.end === null || ts <= e.end) best = e;
  }
  return best;
}

/** The newest encounter that had ended by `ts`, however long ago. */
export function lastEndedAt(encounters: readonly Encounter[], ts: number): Encounter | null {
  let best: Encounter | null = null;
  for (const e of encounters) if (e.end !== null && e.end <= ts && (best === null || e.end > best.end!)) best = e;
  return best;
}

/**
 * The boss's health at `ts` within an encounter: its last reading by then, in
 * percent; null before any, which is the whole fight where nobody's target
 * read the boss (a pulled encounter's first reading is its pull).
 */
export function bossHealthAt(e: Encounter, ts: number): number | null {
  let hp: number | null = null;
  for (const [t, v] of e.hp) {
    if (t > ts) break;
    hp = v;
  }
  return hp;
}

/** Whether the boss's health was read before an encounter ended: false for a kill nobody's target saw. */
export function healthRead(e: Encounter): boolean {
  return e.hp.some(([t]) => e.end === null || t < e.end);
}

/**
 * Where the attempt under way at `ts` began: the end of the last attempt lost
 * before it (a wipe or a reset), or null where none was. What a replay draws
 * its route from, so the walks of the attempts before are not drawn over each
 * other; a kill does not cut the route, since the way on from it is new ground.
 */
export function attemptStartAt(encounters: readonly Encounter[], ts: number): number | null {
  let at: number | null = null;
  for (const e of encounters) {
    if (e.end === null || e.end > ts || e.outcome === "kill") continue;
    if (at === null || e.end > at) at = e.end;
  }
  return at;
}

/**
 * When the whole party was down at once, oldest first: each instant the last
 * member known to be up went down, for a party of two or more. A boss's wipe
 * is one of these too; a caller that draws both drops the ones an encounter
 * already ends on.
 */
export function partyWipesOf(tracks: readonly (FightTrack | null | undefined)[]): number[] {
  const flags: { ts: number; member: number; bits: number }[] = [];
  tracks.forEach((t, member) => {
    for (const [ts, bits] of t?.flags ?? []) flags.push({ ts, member, bits });
  });
  flags.sort((a, b) => a.ts - b.ts);
  const members = new Set(flags.map((f) => f.member)).size;
  if (members < 2) return [];
  const down = new Map<number, boolean>();
  const out: number[] = [];
  let all = false;
  for (const f of flags) {
    down.set(f.member, (f.bits & FIGHT_DOWN) !== 0);
    const now = down.size === members && [...down.values()].every(Boolean);
    if (now && !all) out.push(f.ts);
    all = now;
  }
  return out;
}

/**
 * When the whole party had fallen within one stretch of combat (`stretchAt`),
 * oldest first: the instant the last member still standing in it went down,
 * once per stretch, for a party of two or more. A member down when the
 * stretch began counts as fallen in it. Where a released character is alive
 * again at once (Naxxramas's graveyard), the party is never down at once,
 * and `partyWipesOf` misses the wipe; this does not. Every instant
 * `partyWipesOf` gives is one of these, or falls in a stretch that already
 * gave one. What `bun wb inspect encounters` lists, the replay's timeline
 * marks and the dungeon board counts as the wipes no boss is named for
 * (`wipesOfEncounters`); the set credit (`resetsOf`) keeps reading
 * `partyWipesOf`.
 */
export function partyFallsOf(tracks: readonly (FightTrack | null | undefined)[]): number[] {
  const flags: { ts: number; member: number; bits: number }[] = [];
  tracks.forEach((t, member) => {
    for (const [ts, bits] of t?.flags ?? []) flags.push({ ts, member, bits });
  });
  flags.sort((a, b) => a.ts - b.ts);
  const members = new Set(flags.map((f) => f.member)).size;
  if (members < 2) return [];
  const down = (b: number | undefined): boolean => b !== undefined && (b & FIGHT_DOWN) !== 0;
  const bits = new Map<number, number>();
  const out: number[] = [];
  let spell: Stretch | null = null;
  let fell = new Set<number>();
  let told = false;
  let all = false;
  for (const f of flags) {
    const was = down(bits.get(f.member));
    bits.set(f.member, f.bits);
    const step = stretchAt(spell, f.ts, [...bits.values()].some((b) => (b & FIGHT_COMBAT) !== 0 && !down(b)));
    spell = step.spell;
    if (step.fresh) {
      fell = new Set([...bits].filter(([, b]) => down(b)).map(([m]) => m));
      told = false;
    }
    const within = spell !== null && (spell.to === null || f.ts - spell.to < QUIET_MS);
    if (within && down(f.bits) && !was) fell.add(f.member);
    const now = bits.size === members && [...bits.values()].every(down);
    // Within a stretch, the last of the party to fall; outside one, every member down at once, as `partyWipesOf` reads it.
    if (within ? !told && fell.size === members : now && !all) {
      out.push(f.ts);
      if (within) told = true;
    }
    all = now;
  }
  return out;
}

/** The party's stretch of combat: from when some member was alive and in combat after a quiet of `QUIET_MS`, to when it went quiet (null while it lasts). */
interface Stretch {
  from: number;
  to: number | null;
}

/**
 * The stretch after a change of the members' flags at `ts`, `engaged` when
 * some member is alive and in combat after it; `fresh` when the change began
 * a new one. A flag dropped for less than the quiet that ends an attempt is
 * the same fight.
 */
function stretchAt(spell: Stretch | null, ts: number, engaged: boolean): { spell: Stretch | null; fresh: boolean } {
  if (engaged) {
    if (spell === null || (spell.to !== null && ts - spell.to >= QUIET_MS)) return { spell: { from: ts, to: null }, fresh: true };
    return { spell: { from: spell.from, to: null }, fresh: false };
  }
  if (spell !== null && spell.to === null) return { spell: { from: spell.from, to: ts }, fresh: false };
  return { spell, fresh: false };
}

/** Where the boss of an encounter was at `ts`: its last reading by then, or its first where `ts` is before it; null where the record never said. */
export function bossPlaceAt(e: Encounter, ts: number): { map: number; x: number; y: number } | null {
  let at = e.where?.[0];
  if (at === undefined) return null;
  for (const w of e.where!) {
    if (w[0] > ts) break;
    at = w;
  }
  return { map: at[1], x: at[2], y: at[3] };
}

/**
 * A moment a fight was lost, which brings an encounter of several back whole:
 * a party wipe (no `entry`: every encounter's), or a pull of one creature
 * that ended without its kill (a wipe or a reset at it: its encounter's).
 */
export interface FightReset {
  ts: number;
  entry?: number;
}

/** The resets `setCreditsOf` reads: each party wipe, and the end of each lost pull. */
export function resetsOf(encounters: readonly Encounter[], partyWipes: readonly number[]): FightReset[] {
  return [...partyWipes.map((ts) => ({ ts })), ...encounters.filter((e) => e.end !== null && e.outcome !== null && e.outcome !== "kill").map((e) => ({ ts: e.end!, entry: e.entry }))];
}

/**
 * When each boss encounter was done, by its key entry, oldest kill first: a
 * creature alone at its first kill, an encounter of several (`sets`, by its
 * key: Naxxramas's Four Horsemen) at the kill that leaves every member dead,
 * counting only the deaths since the last reset (`FightReset`) of a fight at
 * it, since a reset brings the dead ones back (the core credits such an
 * encounter only once all of them are dead together). A kill and a reset at
 * one instant are the kill first: the last blow lands as the last member
 * falls. Every member's client is told each kill, so the same kill twice is
 * harmless. Pure: the registry's sets are the caller's to pass.
 */
export function setCreditsOf(
  kills: readonly { ts: number; entry: number }[],
  resets: readonly FightReset[],
  sets: ReadonlyMap<number, { members: readonly number[] }>,
): Map<number, number> {
  const keyOf = new Map<number, number>();
  for (const [key, s] of sets) for (const m of s.members) keyOf.set(m, key);
  const steps = [...kills.map((k) => ({ ts: k.ts, kill: true as const, entry: k.entry })), ...resets.map((r) => ({ ts: r.ts, kill: false as const, entry: r.entry }))];
  steps.sort((a, b) => a.ts - b.ts || Number(b.kill) - Number(a.kill));
  const out = new Map<number, number>();
  const dead = new Map<number, Set<number>>();
  for (const s of steps) {
    const key = s.entry === undefined ? undefined : (keyOf.get(s.entry) ?? s.entry);
    if (!s.kill) {
      if (key === undefined) dead.clear();
      else dead.delete(key);
      continue;
    }
    if (key === undefined || out.has(key)) continue;
    const set = sets.get(key);
    if (set === undefined) {
      out.set(key, s.ts);
      continue;
    }
    const down = dead.get(key) ?? new Set<number>();
    down.add(s.entry!);
    dead.set(key, down);
    if (set.members.every((m) => down.has(m))) out.set(key, s.ts);
  }
  return out;
}

/** One attempt at an encounter of several creatures (`setAttemptsOf`). */
export interface SetAttempt {
  key: number;
  attempt: number;
  pull: number;
  end: number | null;
  outcome: EncounterOutcome | null;
  down: number;
  members: number;
  /** Each member creature's lowest health in it, in the set's order; null where it was not pulled. */
  lows: (number | null)[];
}

/**
 * The attempts at each encounter of several (`sets`, by its key: the
 * registry's `ENCOUNTER_SETS`), oldest first: its members' pulls that overlap,
 * as one. A kill when the encounter was done in it (`setCreditsOf`: every
 * member dead with no reset between, the party's resets read off
 * `partyWipes`, `partyWipesOf`), so a member killed in an attempt the party
 * lost is no kill of the encounter; else a wipe when any of its pulls was
 * one, and a reset when none was.
 */
export function setAttemptsOf(encounters: readonly Encounter[], partyWipes: readonly number[], sets: ReadonlyMap<number, { members: readonly number[] }>): SetAttempt[] {
  const keyOf = new Map([...sets].flatMap(([key, s]) => s.members.map((m) => [m, key] as const)));
  const credits = setCreditsOf(
    encounters.filter((e) => e.outcome === "kill").map((e) => ({ ts: e.end!, entry: e.entry })),
    resetsOf(encounters, partyWipes),
    sets,
  );
  const out: SetAttempt[] = [];
  for (const [key, set] of sets) {
    const pulls = encounters.filter((e) => keyOf.get(e.entry) === key).sort((a, b) => a.pull - b.pull);
    const groups: Encounter[][] = [];
    // A pull before the attempt's pulls so far have all ended is the same attempt.
    let until = Number.NEGATIVE_INFINITY;
    for (const e of pulls) {
      if (e.pull > until) {
        groups.push([]);
        until = Number.NEGATIVE_INFINITY;
      }
      groups[groups.length - 1]!.push(e);
      until = Math.max(until, e.end ?? Number.POSITIVE_INFINITY);
    }
    const credit = credits.get(key);
    groups.forEach((g, i) => {
      const open = g.some((e) => e.end === null);
      const pull = Math.min(...g.map((e) => e.pull));
      const end = open ? null : Math.max(...g.map((e) => e.end!));
      const done = credit !== undefined && credit >= pull && (end === null || credit <= end);
      out.push({
        key,
        attempt: i + 1,
        pull,
        end,
        outcome: done ? "kill" : open ? null : g.some((e) => e.outcome === "wipe") ? "wipe" : "reset",
        down: Math.max(...g.map((e) => e.down)),
        members: Math.max(...g.map((e) => e.members)),
        lows: set.members.map((m) => {
          const mine = g.filter((e) => e.entry === m);
          return mine.length === 0 ? null : Math.min(...mine.map((e) => e.low));
        }),
      });
    });
  }
  return out.sort((a, b) => a.pull - b.pull);
}

/** A fall this close to the end of a pull lost as a wipe is that pull's wipe, not another. */
const SAME_WIPE_MS = 120_000;

/**
 * The pull a fall of the whole party at `ts` belongs to, when no pull lost
 * as a wipe already counts it: one the record ended inside (no end, so it
 * never closed to say how it went), else one that ended a reset (under half
 * the party down at it) within `SAME_WIPE_MS`, the latest such. Null where
 * it belongs to none, and `"wipe"` where a wiped pull already counts it.
 */
function pullOfFall(encounters: readonly Encounter[], ts: number): Encounter | "wipe" | null {
  if (encounters.some((e) => e.end !== null && e.outcome === "wipe" && Math.abs(e.end - ts) <= SAME_WIPE_MS)) return "wipe";
  let at: Encounter | null = null;
  for (const e of encounters) if (e.end === null && e.pull <= ts && (at === null || e.pull > at.pull)) at = e;
  if (at !== null) return at;
  for (const e of encounters) if (e.end !== null && e.outcome === "reset" && Math.abs(e.end - ts) <= SAME_WIPE_MS && (at === null || e.end > at.end!)) at = e;
  return at;
}

/**
 * The times the party fell (`falls`: `partyWipesOf`'s or `partyFallsOf`'s)
 * that belong to no pull (`pullOfFall`): trash, an encounter's adds, or a
 * boss nobody's client read, which the record cannot name. Each a wipe.
 */
export function bossLessWipes(encounters: readonly Encounter[], falls: readonly number[]): number[] {
  return falls.filter((ts) => pullOfFall(encounters, ts) === null);
}

/**
 * The times the party fell that belong to a pull no wipe counts
 * (`pullOfFall`), each a wipe at that pull's boss: one the record ended
 * inside, or one that read as a reset because most of the party had already
 * fallen to trash or adds before it, and then the boss finished the rest.
 * Only a pull lost as a wipe takes a fall as its own.
 */
export function pullFallWipes(encounters: readonly Encounter[], falls: readonly number[]): { ts: number; encounter: Encounter }[] {
  return falls.flatMap((ts) => {
    const e = pullOfFall(encounters, ts);
    return e === null || e === "wipe" ? [] : [{ ts, encounter: e }];
  });
}

/**
 * Every wipe the record shows, oldest first, as `bun wb inspect encounters`
 * lists them: each pull of a boss that ended a wipe (at least half the party
 * down), an encounter of several once an attempt (`setAttemptsOf`, its resets
 * off `partyWipes`); and each of `falls` no pull lost as a wipe ends on, which
 * for a party is each time every member fell within one stretch of combat
 * (`partyFallsOf`): at adds, trash, or a boss nobody's client read
 * (`bossLessWipes`), or at a pull the record ended inside or that read as a
 * reset (`pullFallWipes`).
 * A reset, the party walking away, is no wipe. The dungeon board's wipes
 * (`wipesOf` in `dungeons.ts`).
 */
export function wipesOfEncounters(
  encounters: readonly Encounter[],
  partyWipes: readonly number[],
  falls: readonly number[],
  sets: ReadonlyMap<number, { members: readonly number[] }>,
): number[] {
  const member = new Set([...sets.values()].flatMap((s) => s.members));
  const atBoss = encounters.filter((e) => !member.has(e.entry) && e.outcome === "wipe" && e.end !== null).map((e) => e.end!);
  const atSet = setAttemptsOf(encounters, partyWipes, sets).flatMap((a) => (a.outcome === "wipe" && a.end !== null ? [a.end] : []));
  return [...atBoss, ...atSet, ...bossLessWipes(encounters, falls), ...pullFallWipes(encounters, falls).map((w) => w.ts)].sort((a, b) => a - b);
}
