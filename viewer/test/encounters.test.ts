/**
 * The boss encounters the run view derives (`viewer/encounters.ts`): a pull,
 * a wipe, a kill, a wipe and the pull after it, a run with no boss, and a run
 * whose characters never targeted the boss (a kill, a wipe), each
 * from invented trace and event rows, and the marks a timeline draws them as.
 */

import { describe, expect, test } from "bun:test";
import {
  FIGHT_COMBAT,
  FIGHT_DOWN,
  QUIET_MS,
  attemptStartAt,
  bossLessWipes,
  bossPlaceAt,
  bossHealthAt,
  encounterAt,
  encountersOf,
  fightOf,
  healthRead,
  lastEndedAt,
  partyFallsOf,
  partyWipesOf,
  pullFallWipes,
  resetsOf,
  setCreditsOf,
  wipesOfEncounters,
  type FightEventRow,
  type FightTrack,
  type FightTraceRow,
} from "../encounters";
import { projectFight, projectTrack } from "../public-projection";
import { runMarks, withEncounters } from "../timeline-marks";
import { BOSS_ENTRIES } from "../../runner/src/dungeons";

const BOSS = 644;
const OTHER = 643;
const BOSSES: ReadonlySet<number> = new Set([BOSS, OTHER]);
const S = 1000;
const T0 = Date.UTC(2030, 0, 2, 12, 0, 0);
const at = (s: number): number => T0 + s * S;

/** A member's track from a few words: `c` in combat, `d` down, `u` up and out of combat, `[s, hp]` a boss reading, `k` a kill line. */
function member(o: { flags?: [number, "c" | "d" | "u"][]; sights?: [number, number, number?][]; kills?: [number, number?][] }): FightTrack {
  const bits = { c: FIGHT_COMBAT, d: FIGHT_DOWN, u: 0 } as const;
  return {
    flags: (o.flags ?? []).map(([s, f]) => [at(s), bits[f]]),
    sights: (o.sights ?? []).map(([s, hp, entry]) => [at(s), entry ?? BOSS, hp]),
    kills: (o.kills ?? []).map(([s, entry]) => [at(s), entry ?? BOSS]),
  };
}

/** A boss's health falling a point a second from `from`, as one member's target reads it. */
const falling = (from: number, to: number, hp0 = 99): [number, number][] => Array.from({ length: to - from }, (_, i) => [from + i, hp0 - i] as [number, number]);

describe("fightOf", () => {
  const key = (ts: number, data: Record<string, unknown>): FightTraceRow => ({ ts, kind: "key", data: { dead: false, ghost: false, combat: false, target: null, ...data } });
  const state = (ts: number, data: Record<string, unknown>): FightTraceRow => ({ ts, kind: "state", data });
  const boss = (hpPct: number, entry = BOSS): { target: { kind: string; entry: number; hpPct: number } } => ({ target: { kind: "creature", entry, hpPct } });

  test("a run that met no boss and entered no instance carries nothing", () => {
    const trace = [key(at(0), {}), state(at(5), { combat: true, target: { kind: "creature", entry: 90001, hpPct: 80 } }), state(at(9), { combat: false })];
    expect(fightOf(trace, [{ ts: at(9), kind: "kill", entry: 90001 }], BOSSES)).toBeNull();
  });

  test("a boss's health while targeted, the flags at each change, and its kill line", () => {
    const trace = [
      key(at(0), {}),
      state(at(10), { combat: true, ...boss(100) }),
      state(at(11), boss(97)),
      state(at(12), { hp: 150 }),
      state(at(13), boss(97)),
      state(at(14), { target: { kind: "player" } }),
      state(at(20), { dead: true, combat: false, hp: 0 }),
      state(at(40), { ghost: true }),
      state(at(90), { dead: false, ghost: false }),
    ];
    const events: FightEventRow[] = [{ ts: at(300), kind: "kill", entry: BOSS }, { ts: at(200), kind: "kill", entry: 90001 }, { ts: at(1), kind: "death" }];
    expect(fightOf(trace, events, BOSSES)).toEqual({
      sights: [[at(10), BOSS, 100], [at(11), BOSS, 97]],
      flags: [[at(0), 0], [at(10), FIGHT_COMBAT], [at(20), FIGHT_DOWN], [at(90), 0]],
      kills: [[at(300), BOSS]],
    });
  });

  test("a segment's head restating a target is no reading: only a change is", () => {
    const trace = [key(at(0), {}), state(at(10), boss(60)), key(at(300), { dead: true, ...boss(60) }), key(at(600), boss(60))];
    expect(fightOf(trace, [], BOSSES)?.sights).toEqual([[at(10), BOSS, 60]]);
  });

  test("a member inside an instance who never targets the boss still says when it was down", () => {
    const trace = [key(at(0), {}), state(at(30), { dead: true })];
    const entered: FightEventRow = { ts: at(1), kind: "instance", event: "entered", instanceType: 1 };
    expect(fightOf(trace, [entered], BOSSES)).toEqual({ sights: [], flags: [[at(0), 0], [at(30), FIGHT_DOWN]], kills: [] });
    expect(fightOf(trace, [{ ts: at(1), kind: "key", state: { instanceType: 2 } }], BOSSES)).not.toBeNull();
    expect(fightOf(trace, [{ ts: at(1), kind: "instance", event: "left", instanceType: 0 }], BOSSES)).toBeNull();
  });
});

describe("encountersOf", () => {
  test("no boss: no encounter, from no tracks, null tracks and tracks with only flags", () => {
    expect(encountersOf([])).toEqual([]);
    expect(encountersOf([null, undefined])).toEqual([]);
    expect(encountersOf([member({ flags: [[0, "c"], [50, "d"]] })])).toEqual([]);
  });

  test("a pull is the first reading below full health while someone is alive and in combat", () => {
    const tank = member({ flags: [[10, "c"]], sights: [[10, 100], [12, 99], [14, 97]] });
    const [e] = encountersOf([tank]);
    expect(e).toMatchObject({ entry: BOSS, attempt: 1, pull: at(12), end: null, outcome: null, low: 97 });
    expect(e!.hp).toEqual([[at(12), 99], [at(14), 97]]);
    // Nobody in combat: a boss regenerating in front of the dead pulls nothing.
    expect(encountersOf([member({ flags: [[0, "d"]], sights: [[12, 40], [14, 45]] })])).toEqual([]);
  });

  test("a kill: the boss's kill line ends the pull, told to several members once", () => {
    const tank = member({ flags: [[10, "c"], [42, "u"]], sights: falling(11, 40), kills: [[40]] });
    const healer = member({ flags: [[10, "c"], [42, "u"]], kills: [[41]] });
    const list = encountersOf([tank, healer]);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ pull: at(11), end: at(40), outcome: "kill", low: 0, attempt: 1 });
    expect(list[0]!.hp.at(-1)).toEqual([at(40), 0]);
  });

  test("a wipe: every member down, the attempt ending when the last one fell", () => {
    const tank = member({ flags: [[10, "c"], [60, "d"]], sights: falling(11, 50) });
    const mage = member({ flags: [[10, "c"], [40, "d"]], sights: [[20, 91], [30, 80]] });
    const healer = member({ flags: [[10, "c"], [50, "d"], [200, "u"]] });
    const [e, ...rest] = encountersOf([tank, mage, healer]);
    expect(rest).toEqual([]);
    expect(e).toMatchObject({ pull: at(11), end: at(60), outcome: "wipe", low: 61, down: 3, members: 3 });
  });

  test("an attempt still open at the end of the data stays open until it has been quiet long enough", () => {
    const fighting = member({ flags: [[10, "c"]], sights: falling(11, 30) });
    expect(encountersOf([fighting])[0]).toMatchObject({ end: null, outcome: null });
    const justDied = member({ flags: [[10, "c"], [31, "d"]], sights: falling(11, 30) });
    expect(encountersOf([justDied])[0]).toMatchObject({ end: null });
    const longDead = member({ flags: [[10, "c"], [31, "d"], [31 + QUIET_MS / S, "d"]], sights: falling(11, 30) });
    // The same flags twice are one change in a real track; a later row of any kind settles it.
    const later = { ...longDead, flags: [...longDead.flags.slice(0, 2), [at(31 + QUIET_MS / S + 5), 0] as [number, number]] };
    expect(encountersOf([later])[0]).toMatchObject({ end: at(31), outcome: "wipe" });
  });

  test("a wipe and the pull after it: two attempts, numbered, the second a kill", () => {
    const tank = member({
      flags: [[10, "c"], [60, "d"], [200, "u"], [300, "c"], [342, "u"]],
      sights: [...falling(11, 50), ...falling(301, 340, 99)],
      kills: [[340]],
    });
    const healer = member({ flags: [[10, "c"], [55, "d"], [200, "u"], [300, "c"], [342, "u"]], kills: [[340]] });
    const list = encountersOf([tank, healer]);
    expect(list.map((e) => [e.attempt, e.outcome, e.pull, e.end])).toEqual([
      [1, "wipe", at(11), at(60)],
      [2, "kill", at(301), at(340)],
    ]);
    // The route is drawn from the wipe on, and a kill does not cut it.
    expect(attemptStartAt(list, at(30))).toBeNull();
    expect(attemptStartAt(list, at(100))).toBe(at(60));
    expect(attemptStartAt(list, at(400))).toBe(at(60));
    // The encounter under way, its health, and the one that last ended.
    expect(encounterAt(list, at(5))).toBeNull();
    expect(encounterAt(list, at(30))?.attempt).toBe(1);
    expect(bossHealthAt(list[0]!, at(30))).toBe(80);
    expect(encounterAt(list, at(100))).toBeNull();
    expect(lastEndedAt(list, at(100))?.attempt).toBe(1);
    expect(encounterAt(list, at(320))?.attempt).toBe(2);
    expect(lastEndedAt(list, at(5))).toBeNull();
  });

  test("a reset: the party walked away, most of it alive", () => {
    const tank = member({ flags: [[10, "c"], [30, "u"], [60, "u"]], sights: [[12, 99], [20, 95], [45, 100]] });
    const mage = member({ flags: [[10, "c"], [30, "u"]] });
    const healer = member({ flags: [[10, "c"], [25, "d"]] });
    const [e] = encountersOf([tank, mage, healer]);
    expect(e).toMatchObject({ outcome: "reset", end: at(30), low: 95, down: 1, members: 3 });
  });

  test("a wipe one member outlived or ran out of is still a wipe, then or a little later", () => {
    // Four of five down when the fight went quiet.
    const down = (s: number): FightTrack => member({ flags: [[10, "c"], [s, "d"]] });
    const tank = member({ flags: [[10, "c"], [50, "d"]], sights: falling(11, 45) });
    const runner = member({ flags: [[10, "c"], [52, "u"], [90, "u"]] });
    expect(encountersOf([tank, down(30), down(35), down(40), runner])[0]).toMatchObject({ outcome: "wipe", down: 4, members: 5 });
    // One down when it went quiet, the rest falling over the next minute.
    const late = (s: number): FightTrack => member({ flags: [[10, "c"], [52, "u"], [s, "d"]] });
    const first = member({ flags: [[10, "c"], [52, "d"]], sights: falling(11, 45) });
    expect(encountersOf([first, late(70), late(80), late(90)])[0]).toMatchObject({ outcome: "wipe", down: 4, members: 4 });
  });

  test("a full-health reading a moment behind the pull does not end it; one long after does", () => {
    const tank = member({ flags: [[10, "c"]], sights: [[12, 99], [14, 97], [20, 90]] });
    const lagging = member({ flags: [[10, "c"]], sights: [[13, 100]] });
    expect(encountersOf([tank, lagging])[0]).toMatchObject({ end: null, low: 90 });
    // Long after, with the party still fighting: held open for the quiet, then ended where it read full.
    const evaded = member({ flags: [[10, "c"], [40 + QUIET_MS / S, "c"]], sights: [[40, 100]] });
    expect(encountersOf([tank, evaded])[0]).toMatchObject({ end: at(40), outcome: "reset" });
    expect(encountersOf([tank, member({ flags: [[10, "c"]], sights: [[40, 100]] })])[0]).toMatchObject({ end: null });
  });

  test("a kill line just after the last member fell makes the attempt a kill; a kill with no reading stands alone", () => {
    const tank = member({ flags: [[10, "c"], [40, "d"], [60, "d"]], sights: falling(11, 39), kills: [[55]] });
    const late = { ...tank, flags: [...tank.flags.slice(0, 2), [at(52), FIGHT_DOWN | 0] as [number, number]] };
    const [e] = encountersOf([{ ...late, flags: [[at(10), FIGHT_COMBAT], [at(40), FIGHT_DOWN], [at(52), 0]] }]);
    expect(e).toMatchObject({ outcome: "kill", end: at(55), low: 0 });
    const lone = encountersOf([member({ kills: [[500, OTHER]] }), member({ kills: [[501, OTHER]] })]);
    expect(lone).toHaveLength(1);
    expect(lone[0]).toMatchObject({ entry: OTHER, pull: at(500), end: at(500), outcome: "kill" });
    // A kill alone is no stretch of a fight: nothing is under way at its instant.
    expect(encounterAt(lone, at(500))).toBeNull();
  });

  test("target rows present: the pull is the first reading below full, not the combat before it", () => {
    // Trash from 0, the boss read from 11 in the same unbroken combat.
    const tank = member({ flags: [[0, "c"], [42, "u"]], sights: falling(11, 40), kills: [[40]] });
    const [e] = encountersOf([tank, member({ flags: [[0, "c"], [42, "u"]], kills: [[40]] })]);
    expect(e).toMatchObject({ pull: at(11), end: at(40), outcome: "kill", low: 0 });
    expect(healthRead(e!)).toBe(true);
    expect(bossHealthAt(e!, at(20))).toBe(90);
  });

  test("no target rows, a kill: pulled where the party's combat began, with no health but the kill's", () => {
    // A program that casts by guid: in combat from 10, the kill line at 65, told to both.
    const a = member({ flags: [[0, "u"], [10, "c"], [66, "u"]], kills: [[65]] });
    const b = member({ flags: [[0, "u"], [12, "c"], [30, "u"], [35, "c"], [66, "u"]], kills: [[65]] });
    const list = encountersOf([a, b]);
    expect(list).toHaveLength(1);
    const [e] = list;
    expect(e).toMatchObject({ entry: BOSS, attempt: 1, pull: at(10), end: at(65), outcome: "kill", low: 0, hp: [[at(65), 0]] });
    expect(healthRead(e!)).toBe(false);
    // Under way between pull and kill, with no reading until the kill.
    expect(encounterAt(list, at(30))?.entry).toBe(BOSS);
    expect(bossHealthAt(e!, at(30))).toBeNull();
    expect(bossHealthAt(e!, at(65))).toBe(0);
    // A kill line landing a moment after the last member left combat is the same fight.
    expect(encountersOf([member({ flags: [[10, "c"], [60, "u"]], kills: [[70]] })])[0]).toMatchObject({ pull: at(10), end: at(70) });
  });

  test("no target rows: a drop out of combat shorter than the quiet is one fight; a longer one starts another", () => {
    const flicker = member({ flags: [[10, "c"], [30, "u"], [30 + QUIET_MS / S - 1, "c"], [80, "u"]], kills: [[79]] });
    expect(encountersOf([flicker])[0]).toMatchObject({ pull: at(10), end: at(79) });
    const twoFights = member({ flags: [[10, "c"], [30, "u"], [30 + QUIET_MS / S, "c"], [80, "u"]], kills: [[79]] });
    expect(encountersOf([twoFights])[0]).toMatchObject({ pull: at(30 + QUIET_MS / S), end: at(79) });
    // Two bosses killed in one combat: the second pulled no earlier than the first's kill.
    const both = member({ flags: [[10, "c"], [90, "u"]], kills: [[50, OTHER], [89]] });
    expect(encountersOf([both]).map((e) => [e.entry, e.pull, e.end])).toEqual([
      [OTHER, at(10), at(50)],
      [BOSS, at(50), at(89)],
    ]);
  });

  test("no target rows, a wipe: no encounter, since nothing says which boss; a party wipe all the same", () => {
    const tracks = [member({ flags: [[0, "u"], [10, "c"], [40, "d"]] }), member({ flags: [[0, "u"], [10, "c"], [45, "d"]] }), member({ flags: [[0, "u"], [11, "c"], [52, "d"]] })];
    const list = encountersOf(tracks);
    expect(list).toEqual([]);
    const wipes = partyWipesOf(tracks);
    expect(wipes).toEqual([at(52)]);
    expect(bossLessWipes(list, wipes)).toEqual([at(52)]);
    expect(withEncounters([], list, wipes, () => null).marks.map((m) => [m.kind, m.ts, m.label])).toEqual([["wipe", at(52), "party wipe"]]);
  });

  test("two bosses are two encounters, each counted by its own pulls", () => {
    const tank = member({
      flags: [[10, "c"], [42, "u"], [100, "c"], [142, "u"]],
      sights: [...falling(11, 40), ...falling(101, 140).map(([s, hp]) => [s, hp, OTHER] as [number, number, number])],
      kills: [[40], [140, OTHER]],
    });
    expect(encountersOf([tank]).map((e) => [e.entry, e.attempt, e.outcome])).toEqual([[BOSS, 1, "kill"], [OTHER, 1, "kill"]]);
  });
});

describe("the health in view (the events' `health` readings)", () => {
  const key = (ts: number, data: Record<string, unknown> = {}): FightTraceRow => ({ ts, kind: "key", data: { dead: false, ghost: false, combat: false, target: null, ...data } });
  const state = (ts: number, data: Record<string, unknown>): FightTraceRow => ({ ts, kind: "state", data });
  const hp = (s: number, hpPct: number, entry = BOSS): FightEventRow => ({ ts: at(s), kind: "health", entry, hpPct });
  /** A raider who fights from 10, falls at `downAt` and is back at 120, never selecting anything. */
  const untargeted = (downAt: number): FightTraceRow[] => [key(at(0)), state(at(10), { combat: true }), state(at(downAt), { dead: true, combat: false }), state(at(120), { dead: false })];

  test("fightOf: a registered boss's readings are sights, in time order with the target's; another creature's, or a malformed row, are not", () => {
    const trace = [key(at(0)), state(at(10), { combat: true, target: { kind: "creature", entry: BOSS, hpPct: 97 } }), state(at(30), { target: { kind: "creature", entry: BOSS, hpPct: 80 } })];
    const events: FightEventRow[] = [hp(20, 90), hp(12, 95), hp(40, 70, 90001), { ts: at(41), kind: "health", entry: BOSS }, hp(50, 60)];
    expect(fightOf(trace, events, BOSSES)?.sights).toEqual([
      [at(10), BOSS, 97],
      [at(12), BOSS, 95],
      [at(20), BOSS, 90],
      [at(30), BOSS, 80],
      [at(50), BOSS, 60],
    ]);
    // Readings alone, outside any instance, still make a track.
    expect(fightOf([key(at(0))], [hp(5, 90)], BOSSES)).toEqual({ sights: [[at(5), BOSS, 90]], flags: [[at(0), 0]], kills: [] });
  });

  test("untargeted: the raid's readings in view make the pull, its lowest health and its wipe", () => {
    // Three raiders, nobody selecting the boss; each client has her in view.
    const inside: FightEventRow = { ts: at(1), kind: "instance", event: "entered", instanceType: 2 };
    const readings = [inside, hp(11, 99), hp(20, 80), hp(40, 52), hp(55, 38)];
    const tracks = [fightOf(untargeted(56), readings, BOSSES), fightOf(untargeted(57), readings, BOSSES), fightOf(untargeted(58), readings.slice(0, 4), BOSSES)];
    const list = encountersOf(tracks);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ entry: BOSS, attempt: 1, pull: at(11), end: at(58), outcome: "wipe", low: 38, down: 3, members: 3 });
    expect(healthRead(list[0]!)).toBe(true);
    // The party wipe is this encounter's, no longer one with no boss read.
    expect(bossLessWipes(list, partyWipesOf(tracks))).toEqual([]);
    // Without the readings, as a record from before them: no encounter, only the party wipe.
    const before = [fightOf(untargeted(56), [inside], BOSSES), fightOf(untargeted(57), [inside], BOSSES), fightOf(untargeted(58), [inside], BOSSES)];
    expect(encountersOf(before)).toEqual([]);
    expect(bossLessWipes([], partyWipesOf(before))).toEqual([at(58)]);
  });

  test("targeted, with no readings: the track and its encounters are what they were", () => {
    const trace = [
      key(at(0)),
      state(at(10), { combat: true, target: { kind: "creature", entry: BOSS, hpPct: 99 } }),
      state(at(30), { target: { kind: "creature", entry: BOSS, hpPct: 61 } }),
      state(at(40), { dead: true, combat: false }),
      state(at(120), { dead: false }),
    ];
    const kill: FightEventRow = { ts: at(39), kind: "kill", entry: OTHER };
    const t = fightOf(trace, [kill], BOSSES);
    expect(t).toEqual({ sights: [[at(10), BOSS, 99], [at(30), BOSS, 61]], flags: [[at(0), 0], [at(10), FIGHT_COMBAT], [at(40), FIGHT_DOWN], [at(120), 0]], kills: [[at(39), OTHER]] });
    expect(encountersOf([t]).find((e) => e.entry === BOSS)).toMatchObject({ pull: at(10), low: 61, outcome: "wipe" });
  });

  test("mixed: a tank's target and a healer's view read one fight, lowest of either", () => {
    // The tank selects the boss and falls at 61%; the healer never selects her and sees her to 44%.
    const tank = fightOf(
      [
        key(at(0)),
        state(at(10), { combat: true, target: { kind: "creature", entry: BOSS, hpPct: 98 } }),
        state(at(30), { target: { kind: "creature", entry: BOSS, hpPct: 61 } }),
        state(at(31), { dead: true, combat: false }),
        state(at(120), { dead: false }),
      ],
      [],
      BOSSES,
    );
    const healer = fightOf(untargeted(50), [hp(12, 97), hp(30, 61), hp(45, 44)], BOSSES);
    const [e] = encountersOf([tank, healer]);
    expect(e).toMatchObject({ pull: at(10), end: at(50), outcome: "wipe", low: 44 });
    expect(e!.hp.map(([, v]) => v)).toEqual([98, 97, 61, 44]);
  });
});

describe("a raid released alive at once (Naxxramas's graveyard)", () => {
  /** A raider in combat from 10 who falls at `downAt` and is released alive two seconds later; `again` falls once more after fighting again. The record runs to 200. */
  const raider = (downAt: number, again?: number): FightTrack =>
    member({ flags: [[10, "c"], [downAt, "d"], [downAt + 2, "u"], ...(again === undefined ? [] : ([[downAt + 4, "c"], [again, "d"], [again + 2, "u"]] as [number, "c" | "d" | "u"][])), [200, "u"]] });

  test("a pull that killed them all is a wipe, each counted once however often it died, though few were down at its end", () => {
    const tank = { ...raider(40), sights: falling(11, 40).map(([s, hp]) => [at(s), BOSS, hp] as [number, number, number]) };
    const tracks = [tank, raider(20, 36), raider(38), raider(41)];
    const [e, ...rest] = encountersOf(tracks);
    expect(rest).toEqual([]);
    // Nobody alive and fighting from 41: the attempt ends there, with one raider down at that moment.
    expect(e).toMatchObject({ pull: at(11), end: at(41), outcome: "wipe", down: 4, members: 4, low: 71 });
    // Never all down at once: no party wipe as `partyWipesOf` reads it; every one fallen in the stretch as `partyFallsOf` does.
    expect(partyWipesOf(tracks)).toEqual([]);
    expect(partyFallsOf(tracks)).toEqual([at(41)]);
  });

  test("six fall to trash and are released, the boss pulled in the same fight kills the other four: the pull reads a reset, the whole party fell, and that is the boss's wipe", () => {
    const trash = [0, 1, 2, 3, 4, 5].map((i) => member({ flags: [[10, "c"], [20 + i, "d"], [22 + i, "u"], [200, "u"]] }));
    const four = [0, 1, 2, 3].map((i) => member({ flags: [[10, "c"], [50 + i, "d"], [52 + i, "u"], [200, "u"]], sights: i === 0 ? [[36, 99], [40, 80]] : [] }));
    const tracks = [...trash, ...four];
    const list = encountersOf(tracks);
    expect(list.map((e) => [e.pull, e.end, e.outcome, e.down, e.members])).toEqual([[at(36), at(53), "reset", 4, 10]]);
    const falls = partyFallsOf(tracks);
    expect(falls).toEqual([at(53)]);
    // A reset takes no fall: before, the pull ending near it dropped the wipe and the attempt read none.
    expect(bossLessWipes(list, falls)).toEqual([]);
    expect(pullFallWipes(list, falls).map((w) => [w.ts, w.encounter.entry])).toEqual([[at(53), BOSS]]);
    expect(wipesOfEncounters(list, partyWipesOf(tracks), falls, new Map())).toEqual([at(53)]);
    const marks = withEncounters([], list, partyWipesOf(tracks), (e) => (e === BOSS ? "Boss" : null), new Map(), falls).marks.filter((m) => m.kind === "wipe");
    // The pull's own lost mark, and the party wipe at it named for the boss.
    expect(marks.map((m) => m.ts)).toEqual([at(53), at(53)]);
    expect(marks.map((m) => m.label)).toContain("Boss · party wipe");
  });

  test("the party falls inside a pull the record ended in: the open pull's wipe, named for its boss, counted once", () => {
    const tracks = [0, 1, 2].map((i) => member({ flags: [[10, "c"], [50 + i, "d"]], sights: i === 0 ? [[36, 99], [40, 70]] : [] }));
    const list = encountersOf(tracks);
    expect(list.map((e) => [e.pull, e.end, e.outcome])).toEqual([[at(36), null, null]]);
    const falls = partyFallsOf(tracks);
    expect(bossLessWipes(list, falls)).toEqual([]);
    expect(pullFallWipes(list, falls).map((w) => [w.ts, w.encounter.attempt])).toEqual([[at(52), 1]]);
    expect(wipesOfEncounters(list, partyWipesOf(tracks), falls, new Map())).toEqual([at(52)]);
    const marks = withEncounters([], list, partyWipesOf(tracks), (e) => (e === BOSS ? "Boss" : null), new Map(), falls).marks;
    expect(marks.filter((m) => m.kind === "wipe").map((m) => [m.ts, m.label])).toEqual([[at(52), "Boss · party wipe"]]);
  });

  test("a wipe at adds, nobody's client reading a boss, is a party wipe on the timeline from the falls; the resets still read all down at once", () => {
    const tracks = [raider(20), raider(25, 36), raider(38), raider(41)];
    expect(encountersOf(tracks)).toEqual([]);
    const marks = (falls?: number[]) => withEncounters([], [], partyWipesOf(tracks), () => null, new Map(), falls).marks.map((m) => [m.kind, m.ts, m.label]);
    // Before the falls were passed: nothing, since the raid was never all down at once.
    expect(marks()).toEqual([]);
    expect(marks(partyFallsOf(tracks))).toEqual([["wipe", at(41), "party wipe"]]);
  });

  test("a death soon after the end still counts, once: the last one standing who ran out", () => {
    const tank = { ...raider(30), sights: falling(11, 30).map(([s, hp]) => [at(s), BOSS, hp] as [number, number, number]) };
    const runner = member({ flags: [[10, "c"], [31, "u"], [90, "d"], [92, "u"]] });
    const [e] = encountersOf([tank, raider(28), runner, raider(29)]);
    expect(e).toMatchObject({ end: at(31), outcome: "wipe", down: 4, members: 4 });
    // Two of four is half: a wipe as it always was; one of four walked away from is a reset.
    expect(encountersOf([tank, raider(28), member({ flags: [[10, "c"], [31, "u"]] }), member({ flags: [[10, "c"], [31, "u"]] })])[0]).toMatchObject({ outcome: "wipe", down: 2 });
    expect(encountersOf([tank, member({ flags: [[10, "c"], [31, "u"]] }), member({ flags: [[10, "c"], [31, "u"]] }), member({ flags: [[10, "c"], [31, "u"]] })])[0]).toMatchObject({ outcome: "reset", down: 1 });
  });
});

describe("a boss reading full while the party fights on", () => {
  test("99, 100, 99 within a few seconds is one pull, not a three-second one and another", () => {
    // The tank reads 99 at 12; another member's client 100 at 16; the tank 99 again at 17, then the fight.
    const tank = member({ flags: [[10, "c"], [80, "u"]], sights: [[12, 99], [17, 99], ...falling(30, 60, 98)], kills: [[60]] });
    const other = member({ flags: [[10, "c"], [80, "u"]], sights: [[16, 100]] });
    expect(encountersOf([tank, other]).map((e) => [e.attempt, e.pull, e.end, e.outcome])).toEqual([[1, at(12), at(60), "kill"]]);
  });

  test("held open while the party fights on, ended where it read full once the party stops", () => {
    const tank = member({ flags: [[10, "c"], [45, "u"]], sights: [[12, 99], [14, 80], [40, 100]] });
    expect(encountersOf([tank])[0]).toMatchObject({ pull: at(12), end: at(40), outcome: "reset", low: 80 });
    // A kill inside the hold is a kill of the same pull.
    expect(encountersOf([member({ flags: [[10, "c"], [60, "u"]], sights: [[12, 99], [14, 80], [40, 100]], kills: [[45]] })]).map((e) => [e.attempt, e.end, e.outcome])).toEqual([[1, at(45), "kill"]]);
  });
});

describe("partyFallsOf", () => {
  test("every member fallen within one stretch of combat, once per stretch; never for one character", () => {
    const a = member({ flags: [[10, "c"], [30, "d"], [32, "u"], [100, "c"], [130, "d"], [132, "u"]] });
    const b = member({ flags: [[10, "c"], [40, "d"], [42, "u"], [100, "c"], [120, "u"]] });
    // The first stretch: both fell, never together. The second: b walked away.
    expect(partyFallsOf([a, b])).toEqual([at(40)]);
    expect(partyFallsOf([a])).toEqual([]);
    expect(partyFallsOf([a, null])).toEqual([]);
  });

  test("falls in stretches a quiet apart are not one wipe; a member down when the stretch began has fallen in it", () => {
    const a = member({ flags: [[10, "c"], [30, "d"], [32, "u"]] });
    const b = member({ flags: [[10, "c"], [31, "u"], [100, "c"], [120, "d"], [122, "u"]] });
    expect(partyFallsOf([a, b])).toEqual([]);
    const ghost = member({ flags: [[10, "c"], [30, "d"]] });
    expect(partyFallsOf([ghost, member({ flags: [[10, "c"], [31, "u"], [100, "c"], [120, "d"]] })])).toEqual([at(120)]);
  });

  test("every party wipe `partyWipesOf` gives is one, or in a stretch that gave one: all down at once with nobody fighting included", () => {
    const a = member({ flags: [[0, "u"], [50, "d"], [100, "u"], [300, "d"], [400, "u"]] });
    const b = member({ flags: [[0, "u"], [60, "d"], [110, "u"], [290, "d"], [410, "u"]] });
    expect(partyFallsOf([a, b])).toEqual(partyWipesOf([a, b]));
    // Within one stretch: c falls and is released, d falls (both fallen), c falls again, d again (both down at once).
    const c = member({ flags: [[10, "c"], [30, "d"], [33, "u"], [34, "c"], [38, "d"], [60, "u"]] });
    const d = member({ flags: [[10, "c"], [35, "d"], [36, "u"], [37, "c"], [40, "d"], [60, "u"]] });
    expect(partyWipesOf([c, d])).toEqual([at(40)]);
    expect(partyFallsOf([c, d])).toEqual([at(35)]);
  });
});

describe("partyWipesOf", () => {
  test("every member down at once, each time; never for one character", () => {
    const a = member({ flags: [[0, "u"], [50, "d"], [100, "u"], [300, "d"], [400, "u"]] });
    const b = member({ flags: [[0, "u"], [60, "d"], [110, "u"], [290, "d"], [410, "u"]] });
    expect(partyWipesOf([a, b])).toEqual([at(60), at(300)]);
    expect(partyWipesOf([a])).toEqual([]);
    expect(partyWipesOf([a, null])).toEqual([]);
    // One still standing: no wipe.
    expect(partyWipesOf([a, member({ flags: [[0, "u"]] })])).toEqual([]);
  });
});

describe("withEncounters", () => {
  const name = (entry: number): string | null => (entry === BOSS ? "Invented Foreman" : null);
  const tank = member({
    flags: [[10, "c"], [60, "d"], [200, "u"], [300, "c"], [342, "u"]],
    sights: [...falling(11, 50), ...falling(301, 340, 99)],
    kills: [[340]],
  });
  const list = encountersOf([tank, member({ flags: [[10, "c"], [55, "d"], [200, "u"], [300, "c"], [342, "u"]] })]);

  test("no encounter: the run's marks as they were", () => {
    const own = runMarks({ bosses: [{ ts: at(5), entry: BOSS, name: null }], deaths: { sites: [{ ts: at(9) }] } });
    expect(withEncounters(own, [], [], name)).toEqual({ marks: own, attempts: [] });
  });

  test("a pull, a wipe and a kill each a mark, each attempt a band, and the detail's own kill mark not doubled", () => {
    const own = runMarks({ bosses: [{ ts: at(341), entry: BOSS, name: null }], deaths: { sites: [{ ts: at(60) }] } });
    const { marks, attempts } = withEncounters(own, list, [at(60), at(900)], name);
    expect(marks.map((m) => [m.kind, m.ts, m.label])).toEqual([
      ["pull", at(11), "Invented Foreman · pull 1"],
      ["death", at(60), "died"],
      ["wipe", at(60), "Invented Foreman · pull 1 · wipe at 61% · 2 of 2 down"],
      ["pull", at(301), "Invented Foreman · pull 2"],
      ["boss", at(340), "Invented Foreman killed · pull 2"],
      ["wipe", at(900), "party wipe"],
    ]);
    expect(marks.filter((m) => m.role === "chapter").map((m) => m.kind)).toEqual(["boss"]);
    expect(attempts).toEqual([
      { from: at(11), to: at(60), outcome: "wipe" },
      { from: at(301), to: at(340), outcome: "kill" },
    ]);
  });

  test("a boss killed on its first pull carries no pull number, and one with no registry name its entry", () => {
    const once = encountersOf([member({ flags: [[10, "c"], [42, "u"]], sights: falling(11, 40).map(([s, hp]) => [s, hp, OTHER] as [number, number, number]), kills: [[40, OTHER]] })]);
    expect(withEncounters([], once, [], name).marks.map((m) => m.label)).toEqual([`boss ${OTHER}`, `boss ${OTHER} killed`]);
  });

  test("an encounter of several creatures is one boss chapter, where the last of them died; its members' pulls and wipes are marked as any boss's", () => {
    const [A, B] = [90011, 90012];
    const sets = new Map([[A, { name: "Invented Pair", members: [A, B] }]]);
    const names = (entry: number): string | null => ({ [A]: "Left", [B]: "Right" })[entry] ?? null;
    // Pull 1: Left read to 40%, Right killed, the party wipes. Pull 2: both killed.
    const one = member({ flags: [[10, "c"], [60, "d"], [200, "u"], [300, "c"], [342, "u"]], sights: [[11, 90, A], [30, 40, A], [301, 90, A]], kills: [[50, B], [330, A], [340, B]] });
    const list = encountersOf([one]);
    const { marks } = withEncounters([], list, [], names, sets);
    expect(marks.filter((m) => m.kind === "boss").map((m) => [m.ts, m.label, m.role])).toEqual([[at(340), "Invented Pair killed", "chapter"]]);
    expect(marks.filter((m) => m.kind === "wipe").map((m) => m.label)).toEqual(["Left · pull 1 · wipe at 40% · 1 of 1 down"]);
    // Without the registry's sets, each creature's kill is its own chapter, as before.
    expect(withEncounters([], list, [], names).marks.filter((m) => m.kind === "boss").map((m) => m.label)).toEqual(["Right killed · pull 1", "Left killed · pull 2", "Right killed · pull 2"]);
  });
});

describe("setCreditsOf", () => {
  const [A, B, C] = [90011, 90012, 90013];
  const sets = new Map([[A, { members: [A, B, C] }]]);
  const k = (s: number, entry: number) => ({ ts: at(s), entry });

  test("a creature alone is done at its first kill; an encounter of several at the death that leaves all of them dead", () => {
    expect(setCreditsOf([k(5, BOSS), k(9, BOSS)], [], sets)).toEqual(new Map([[BOSS, at(5)]]));
    expect(setCreditsOf([k(10, A), k(20, C), k(20, C), k(30, B)], [], sets)).toEqual(new Map([[A, at(30)]]));
    expect(setCreditsOf([k(10, A), k(20, C)], [], sets)).toEqual(new Map());
  });

  test("a reset between the deaths brings the dead back: a party wipe resets every encounter, a lost pull its own", () => {
    const split = [k(10, A), k(20, C), k(50, B)];
    expect(setCreditsOf(split, [{ ts: at(30) }], sets)).toEqual(new Map());
    expect(setCreditsOf(split, [{ ts: at(30), entry: B }], sets)).toEqual(new Map());
    // Another boss's lost pull is no reset of this one.
    expect(setCreditsOf(split, [{ ts: at(30), entry: OTHER }], sets)).toEqual(new Map([[A, at(50)]]));
    // A kill and a reset at one instant: the kill first.
    expect(setCreditsOf(split, [{ ts: at(50) }], sets)).toEqual(new Map([[A, at(50)]]));
    // After the reset, B's death at 50 counts with A's and C's again: done at the last of them.
    expect(setCreditsOf([...split, k(60, A), k(61, C)], [{ ts: at(30) }], sets)).toEqual(new Map([[A, at(61)]]));
  });

  test("resetsOf: each party wipe, and the end of each pull lost", () => {
    const list = encountersOf([member({ flags: [[10, "c"], [60, "d"], [200, "u"], [300, "c"], [342, "u"]], sights: [...falling(11, 50), ...falling(301, 340, 99)], kills: [[340]] })]);
    expect(resetsOf(list, [at(900)])).toEqual([{ ts: at(900) }, { ts: at(60), entry: BOSS }]);
  });
});

describe("the public projection of a fight track", () => {
  const entry = [...BOSS_ENTRIES][0]!;
  const fight: FightTrack = {
    sights: [[at(1), entry, 99], [at(2), 90001, 50], [at(3), entry, 140]],
    flags: [[at(0), FIGHT_COMBAT], [at(9), FIGHT_DOWN | 64]],
    kills: [[at(9), entry], [at(10), 90001]],
  };

  test("a registered boss's readings and kills pass as numbers; any other creature's are dropped", () => {
    const pub = projectFight(fight);
    expect(pub).toEqual({ sights: [[at(1), entry, 99], [at(3), entry, 100]], flags: [[at(0), FIGHT_COMBAT], [at(9), FIGHT_DOWN]], kills: [[at(9), entry]] });
    // The publisher projects what a public handle already projected.
    expect(projectFight(pub)).toEqual(pub);
    expect(projectFight({ sights: "x", flags: [["a", {}], 7], kills: null } as unknown as FightTrack)).toEqual({ sights: [], flags: [[0, 0]], kills: [] });
  });

  test("a published track carries its fight as projected (operator, 2026-12-11); one with none stays without the key", () => {
    const base = { runId: "r", characterName: "Fixture", model: "m", harnessVersion: "h", points: [] };
    expect("fight" in projectTrack(base)).toBe(false);
    expect(projectTrack({ ...base, fight }).fight).toEqual(projectFight(fight));
    expect(projectTrack({ ...base, fight })).toEqual({ ...projectTrack(base), fight: projectFight(fight) });
  });
});

describe("where the boss was (the trace's target.at)", () => {
  const state = (s: number, data: Record<string, unknown>): FightTraceRow => ({ ts: at(s), kind: "state", data });
  const boss = (hpPct: number, where?: [number, number]): Record<string, unknown> => ({ target: { kind: "creature", entry: BOSS, hpPct, ...(where === undefined ? {} : { at: where }) } });
  const trace: FightTraceRow[] = [
    { ts: at(0), kind: "key", map: 36, data: { dead: false, ghost: false, combat: false, target: null } },
    state(10, { combat: true, ...boss(99, [-190, -440]) }),
    state(11, boss(98, [-190, -440])),
    // The boss moves with no change of health: a reading all the same.
    state(12, boss(98, [-184, -440])),
    { ts: at(13), kind: "pos", map: 36 },
    state(14, boss(97, [-183, -440])),
    state(20, boss(90, [-170, -430])),
  ];

  test("a sight carries the character's map and the target's place where the record has one", () => {
    expect(fightOf(trace, [], BOSSES)?.sights).toEqual([
      [at(10), BOSS, 99, 36, -190, -440],
      [at(11), BOSS, 98, 36, -190, -440],
      [at(12), BOSS, 98, 36, -184, -440],
      [at(14), BOSS, 97, 36, -183, -440],
      [at(20), BOSS, 90, 36, -170, -430],
    ]);
    // A record from before it: the reading as it always was.
    expect(fightOf([trace[0]!, state(10, { combat: true, ...boss(99) })], [], BOSSES)?.sights).toEqual([[at(10), BOSS, 99]]);
    // No map known yet: no place either.
    expect(fightOf([state(10, boss(99, [1, 2]))], [], BOSSES)?.sights).toEqual([[at(10), BOSS, 99]]);
  });

  test("an encounter keeps the boss's moves of a few yards, and answers where it was", () => {
    const [e] = encountersOf([fightOf(trace, [], BOSSES)]);
    expect(e!.where).toEqual([
      [at(10), 36, -190, -440],
      [at(12), 36, -184, -440],
      [at(20), 36, -170, -430],
    ]);
    expect(bossPlaceAt(e!, at(5))).toEqual({ map: 36, x: -190, y: -440 });
    expect(bossPlaceAt(e!, at(15))).toEqual({ map: 36, x: -184, y: -440 });
    expect(bossPlaceAt(e!, at(900))).toEqual({ map: 36, x: -170, y: -430 });
    // An old record: an encounter all the same, with no place.
    const [old] = encountersOf([fightOf([trace[0]!, state(10, { combat: true, ...boss(99) })], [], BOSSES)]);
    expect(old!.where).toBeUndefined();
    expect(bossPlaceAt(old!, at(15))).toBeNull();
  });

  test("the public projection passes a registered boss's place as whole numbers", () => {
    const entry = [...BOSS_ENTRIES][0]!;
    const pub = projectFight({ sights: [[at(1), entry, 99, 36, -190.4, -440], [at(2), 90001, 50, 36, 1, 2], [at(3), entry, 98]], flags: [], kills: [] });
    expect(pub.sights).toEqual([[at(1), entry, 99, 36, -190, -440], [at(3), entry, 98]]);
    expect(projectFight(pub)).toEqual(pub);
  });
});
