/**
 * The dungeon board's derivation (`viewer/dungeons.ts`; operator,
 * 2026-11-14): attempts, what clears one and when, the bosses and wipes, the
 * order, a row's best attempt and its "k of n", and that the board's n is the
 * scheduler's count on the same runs.
 */

import { describe, expect, test } from "bun:test";
import { DEFAULT_POLICY, projectModel } from "../../runner/src/models";
import type { RunFact } from "../../runner/src/run-fact";
import { attemptOf, attemptOrder, boardDungeon, boardOf, compareAttempts, costOf, DUNGEON_BOARD_VERSION, RANKS_BY_LOWEST_HEALTH, wipeMomentsOf, wipesOf, wipeTimesOf, type CharacterMarks, type DungeonRun } from "../dungeons";
import { BOSS_ENTRIES, dungeonById, routeOf, type Dungeon } from "../../runner/src/dungeons";
import { projectDungeons } from "../public-projection";
import type { CostFigure, ResultRun } from "../api-types";
import { encountersOf, FIGHT_COMBAT, FIGHT_DOWN, fightOf, type FightEventRow, type FightTrack, type FightTraceRow } from "../encounters";

const DM: Dungeon = dungeonById("deadmines")!;
const T0 = Date.UTC(2026, 10, 14, 8);
const MIN = 60_000;
const PARTY = ["Tankpartyb", "Healpartyc", "Magepartyd", "Roguepartye", "Palapartyf"];
const MEMBERS = ["tank", "healer", "mage", "rogue", "paladin"];

function resultRun(over: Partial<ResultRun> = {}): ResultRun {
  return {
    runId: "r", model: "sonnet", platform: null, harnessVersion: "harness-1.0-1", harnessSeries: "1.0", extra: false, effort: "max",
    race: 1, raceName: "Human", class: 1, className: "Warrior", characterLabel: "Human Warrior",
    campaign: null, cell: null,
    harness: "claude-code", promptHash: null, serverBuild: null, wikiCoords: false,
    toolCalls: null, snippets: null, modelResponses: 50,
    episode: "deadmines-solo", episodeSource: "stamped", episodeOverride: false, unscored: null,
    startedAt: T0, endedAt: T0 + 240 * MIN, live: false, terminationReason: "episode-limit", levels: [], maxLevel: 20,
    questsCompleted: null, maps: [], xp: null, money: null,
    character: null, playtimeMs: null, tokens: null, actualCost: null, pauseReason: null,
    continuedFrom: null, stillborn: false,
    ...over,
  } as ResultRun;
}

function marks(character: string, over: Partial<CharacterMarks> = {}): CharacterMarks {
  return { character, kills: [], deaths: [], resurrects: [], entered: null, ...over };
}

const kill = (entry: number, atMin: number, guid = `g${entry}`) => ({ ts: T0 + atMin * MIN, victimGuid: guid, entry });

/** The route's six before VanCleef, a minute apart from `from`. */
const route = (from = 10): CharacterMarks["kills"] => [644, 643, 642, 1763, 646, 647].map((e, i) => kill(e, from + i));

/** A one-agent run: five characters' marks on one run. */
function solo(id: string, reason: string, characters: CharacterMarks[], over: Partial<ResultRun> = {}): DungeonRun {
  return { run: resultRun({ runId: id, terminationReason: reason, ...over }), characters };
}

/** A five-agent attempt: one run per member, `first` ending on its own verdict, the rest party-ended. */
function party(id: string, first: string, kills: CharacterMarks["kills"] = [], over: Partial<ResultRun> = {}): DungeonRun[] {
  return MEMBERS.map((m, i) => ({
    run: resultRun({ runId: `${id}-${m}`, episode: "deadmines", party: { id, member: m, size: 5 }, terminationReason: i === 0 ? first : "party-ended", ...over }),
    characters: [marks(PARTY[i]!, i === 0 ? { kills } : {})],
  }));
}

describe("an attempt", () => {
  test("clears on the VanCleef kill, timed from launch to the kill the server reported", () => {
    const a = attemptOf(DM, [
      solo("a", "kill-target", [
        marks("Tankpartyb", { entered: T0 + 4 * MIN, kills: [...route(20), kill(639, 101)] }),
        marks("Healpartyc", { kills: [kill(644, 20), kill(645, 60)] }),
      ], { endedAt: T0 + 103 * MIN }),
    ]);
    expect(a).toMatchObject({ counted: true, cleared: true, timeToClearMs: 101 * MIN, enteredMs: 4 * MIN, bosses: [644, 643, 642, 1763, 646, 647, 639], cookie: true, lastBossMs: 101 * MIN, reason: "kill-target", party: null });
  });

  test("a clear is all seven route bosses: VanCleef killed past a skipped Greenskin is counted, not cleared, and ranks by bosses then the last one (operator, 2026-11-20)", () => {
    const skipped = [kill(644, 10), kill(643, 11), kill(642, 12), kill(1763, 13), kill(646, 14), kill(639, 60)];
    const a = attemptOf(DM, [solo("skip", "kill-target", [marks("x", { kills: skipped })])]);
    expect(a).toMatchObject({ counted: true, cleared: false, timeToClearMs: null, bosses: [644, 643, 642, 1763, 646, 639], lastBossMs: 60 * MIN, reason: "kill-target" });
    // A slower full clear ranks above it; among the uncleared it is six bosses, above a slower six and any five.
    const full = attemptOf(DM, [solo("full", "kill-target", [marks("x", { kills: [...route(), kill(639, 200)] })])]);
    const five = attemptOf(DM, [solo("five", "episode-limit", [marks("x", { kills: [kill(644, 1), kill(643, 2), kill(642, 3), kill(1763, 4), kill(646, 5)] })])]);
    const sixSlower = attemptOf(DM, [solo("six", "episode-limit", [marks("x", { kills: route(100) })])]);
    expect([five, sixSlower, a, full].sort(compareAttempts).map((x) => x.runIds[0])).toEqual(["full", "skip", "six", "five"]);
    // The row's k of n counts only the full clear.
    const board = boardOf("deadmines-solo", [solo("skip", "kill-target", [marks("x", { kills: skipped })]), solo("full", "kill-target", [marks("x", { kills: [...route(), kill(639, 200)] })])]);
    expect([board.rows[0]!.cleared, board.rows[0]!.n, board.rows[0]!.best.runIds[0]]).toEqual([1, 2, "full"]);
  });

  test("ending on the clock, or a member's idle or call ceiling, is counted and not cleared", () => {
    for (const reason of ["episode-limit", "idle", "tool-call-limit"]) {
      expect(attemptOf(DM, [solo("a", reason, [marks("x", { kills: [kill(644, 20)] })])])).toMatchObject({ counted: true, cleared: false, timeToClearMs: null, bosses: [644] });
    }
    expect(attemptOf(DM, party("p", "idle"))).toMatchObject({ counted: true, cleared: false, party: "p" });
  });

  test("a five-agent attempt is its party: cleared when a member ended on the kill", () => {
    const a = attemptOf(DM, party("p", "kill-target", [...route(), kill(639, 90)]));
    expect(a).toMatchObject({ counted: true, cleared: true, timeToClearMs: 90 * MIN });
    expect(a.runIds).toHaveLength(5);
  });

  test("bosses are the route's seven, counted alike, as the union over characters by victim (operator, 2026-11-20)", () => {
    const a = attemptOf(DM, [solo("a", "episode-limit", [marks("x", { kills: [kill(643, 30, "s"), kill(642, 31, "sh"), kill(100, 5)] }), marks("y", { kills: [kill(643, 30, "s")] })])]);
    expect(a.bosses).toEqual([643, 642]);
    expect(a.cookie).toBe(false);
  });

  test("Cookie is an extra: shown, never a boss counted, never the last boss's time, never the order", () => {
    const route = [kill(644, 10), kill(643, 20), kill(642, 21)];
    const withCookie = attemptOf(DM, [solo("c", "episode-limit", [marks("x", { kills: [...route, kill(645, 80)] })])]);
    expect(withCookie).toMatchObject({ bosses: [644, 643, 642], cookie: true, lastBossMs: 21 * MIN });
    const quicker = attemptOf(DM, [solo("q", "episode-limit", [marks("x", { kills: [kill(644, 5), kill(643, 15), kill(642, 18)] })])]);
    expect([withCookie, quicker].sort(compareAttempts).map((x) => x.runIds[0])).toEqual(["q", "c"]);
    // A clear at seven is the whole route, with or without Cookie.
    const all7 = routeOf(DM).map((e, i) => kill(e, 10 + i));
    expect(attemptOf(DM, [solo("s", "kill-target", [marks("x", { kills: all7 })])]).bosses).toHaveLength(7);
  });

  test("the route, the end and the extra are the dungeon's: an attempt in Shadowfang Keep clears on Arugal", () => {
    const sfk = dungeonById("shadowfang-keep")!;
    const all = routeOf(sfk).map((e, i) => kill(e, 10 + i));
    const a = attemptOf(sfk, [solo("k", "kill-target", [marks("x", { kills: [...all, kill(639, 5)] })])]);
    expect(a).toMatchObject({ cleared: true, bosses: routeOf(sfk), cookie: false, timeToClearMs: (10 + all.length - 1) * MIN });
    expect(routeOf(sfk).at(-1)).toBe(4275);
    // A Deadmines boss is no boss of the keep's, and the Deadmines attempt counts none of the keep's.
    expect(attemptOf(DM, [solo("d", "episode-limit", [marks("x", { kills: [kill(4275, 5)] })])]).bosses).toEqual([]);
  });

  test("both task episodes' boards are the Deadmines', by their staged start", () => {
    expect(boardDungeon("deadmines-solo").id).toBe("deadmines");
    expect(boardDungeon("deadmines").id).toBe("deadmines");
    expect(boardOf("deadmines-solo", []).bosses).toEqual([
      { entry: 644, name: "Rhahk'Zor" },
      { entry: 643, name: "Sneed" },
      { entry: 642, name: "Sneed's Shredder" },
      { entry: 1763, name: "Gilnid" },
      { entry: 646, name: "Mr. Smite" },
      { entry: 647, name: "Captain Greenskin" },
      { entry: 639, name: "Edwin VanCleef" },
      { entry: 645, name: "Cookie", optional: true },
    ]);
  });

  test("with no fight track for any character, a wipe is every character dead at once, until the first resurrection, as before version 7", () => {
    const at = (m: number): number => T0 + m * MIN;
    const five = PARTY.map((c, i) => marks(c, { deaths: [at(10 + i), at(40 + i)], resurrects: [at(20)] }));
    expect(wipesOf(five, 5)).toBe(2);
    const four = PARTY.slice(0, 4).map((c) => marks(c, { deaths: [at(10)] }));
    expect(wipesOf(four, 5)).toBe(0);
  });
});

describe("a raid's encounters", () => {
  const NAXX = dungeonById("naxxramas")!;
  const HORSEMEN = [30549, 16063, 16064, 16065];
  const RAID = Array.from({ length: 10 }, (_, i) => `Raider${i}`);
  /** Ten characters, each told every kill in `kills` (a raid's kill is told to every member in range); `downAt` every one dead at once, `upAt` alive again. */
  const raid = (kills: CharacterMarks["kills"], downAt: number[] = [], upAt: number[] = []): CharacterMarks[] =>
    RAID.map((c) => marks(c, { kills, deaths: downAt.map((m) => T0 + m * MIN), resurrects: upAt.map((m) => T0 + m * MIN) }));
  const naxx = (reason: string, characters: CharacterMarks[]) => attemptOf(NAXX, [solo("n", reason, characters, { episode: "probing" })]);

  test("Naxxramas has fifteen route encounters, the Four Horsemen one of them, counted once all four are dead", () => {
    expect(routeOf(NAXX)).toHaveLength(15);
    const before = [15956, 15953, 15952, 16061, 16060].map((e, i) => kill(e, 10 + i));
    const three = naxx("episode-limit", raid([...before, ...HORSEMEN.slice(0, 3).map((e, i) => kill(e, 30 + i))]));
    expect(three.bosses).toHaveLength(5);
    const four = naxx("episode-limit", raid([...before, ...HORSEMEN.map((e, i) => kill(e, 30 + i))]));
    expect(four.bosses).toEqual([15956, 15953, 15952, 16061, 16060, 30549]);
    // Done at the last of the four deaths, which is the attempt's last boss.
    expect(four.lastBossMs).toBe(33 * MIN);
  });

  test("a wipe between the deaths brings the dead back: the four count only when they die with no reset between", () => {
    // Two die, the raid wipes, the other two die on the next pull: never all four dead at once.
    const split = naxx("episode-limit", raid([kill(16064, 30), kill(16065, 31), kill(16063, 50), kill(30549, 51)], [35], [40]));
    expect(split.bosses).toEqual([]);
    // All four on the pull after: done there (the respawned creature dies again under its own guid).
    const again = naxx("episode-limit", raid([kill(16064, 30), kill(16065, 31), ...HORSEMEN.map((e, i) => kill(e, 50 + i))], [35], [40]));
    expect(again).toMatchObject({ bosses: [30549], lastBossMs: 53 * MIN });
  });

  test("a lost pull read only in view still resets the four: two killed, a third's pull lost with most of the raid alive, then two more killed is no credit", () => {
    const m = (min: number): number => T0 + min * MIN;
    const kills = [kill(16064, 30), kill(16065, 31), kill(16063, 50, "g16063b"), kill(30549, 51)];
    // Ten raiders, none selecting anything: in combat from 29; six fall at 33 and the four standing walk away, all back by 40 and fighting again from 49.
    const raiderFight = (i: number, readings: boolean): FightTrack => ({
      flags: [[m(29), FIGHT_COMBAT], [m(33), i < 6 ? FIGHT_DOWN : 0], [m(40), 0], [m(49), FIGHT_COMBAT], [m(52), 0]],
      // The third Horseman's health as every client had it in view: hurt on the first pull, never killed on it.
      sights: readings ? [[m(30.5), 16063, 70], [m(32), 16063, 50]] : [],
      kills: kills.map((k) => [k.ts, k.entry] as [number, number]),
    });
    const raidOf = (readings: boolean): CharacterMarks[] => RAID.map((c, i) => marks(c, { kills, deaths: i < 6 ? [m(33)] : [], resurrects: i < 6 ? [m(40)] : [], fight: raiderFight(i, readings) }));
    expect(naxx("episode-limit", raidOf(true)).bosses).toEqual([]);
    // The same raid with no readings, as a record from before them: nothing says the pull was lost, and the four are credited as they always were.
    expect(naxx("episode-limit", raidOf(false)).bosses).toEqual([30549]);
  });

  test("the encounter read counting a raid released alive at once as wiped, and a boss read full mid-pull as one pull, moves no board figure but the wipes", () => {
    const m = (min: number): number => T0 + min * MIN;
    const s = 1000;
    const GLUTH = 15932;
    // Each pull: the boss read 99, a client's 100 four seconds on, 99 again, then falling; the raid falls one by one, each sent to the graveyard alive two seconds later.
    const pull = (entry: number, from: number, low: number): [number, number, number][] => [[m(from) + s, entry, 99], [m(from) + 5 * s, entry, 100], [m(from) + 6 * s, entry, 99], [m(from + 2), entry, low]];
    const fall = (i: number, from: number): number => m(from + 3) + i * 5 * s;
    const kills: CharacterMarks["kills"] = [kill(16064, 30), ...HORSEMEN.map((e, i) => kill(e, 50 + [3, 2, 0, 1][i]!))];
    const raiderFight = (i: number): FightTrack => ({
      // Trash at 80, after the last pull: what the record holds after it.
      flags: [...[29, 49, 69].flatMap((from, n) => (n === 1 ? [[m(from), FIGHT_COMBAT], [m(54), 0]] : [[m(from), FIGHT_COMBAT], [fall(i, from), FIGHT_DOWN], [fall(i, from) + 2 * s, 0]])), [m(80), FIGHT_COMBAT], [m(81), 0]] as [number, number][],
      sights: [...pull(16063, 29, 50), ...pull(16063, 49, 40), ...pull(GLUTH, 69, 45)],
      kills: kills.map((k) => [k.ts, k.entry] as [number, number]),
    });
    const raid10 = RAID.map((c, i) => marks(c, { kills, deaths: [fall(i, 29), fall(i, 69)], resurrects: [fall(i, 29) + 2 * s, fall(i, 69) + 2 * s], fight: raiderFight(i) }));
    // The board as it read before the correction: the four done at the last of their kills, Gluth where it stopped. The wipes are the
    // encounters' from version 7: the Four Horsemen's first attempt and Gluth's pull, where every character dead at once read none.
    expect(naxx("episode-limit", raid10)).toMatchObject({ bosses: [30549], lastBossMs: 53 * MIN, wipes: 2, deaths: 20, stoppedOn: { entry: GLUTH, lowestPct: 45 } });
    expect(wipeTimesOf(raid10, 10)).toEqual([]);
    // What the correction changes is the private read: one pull at each, each lost pull a wipe with all ten down.
    const list = encountersOf(raid10.map((c) => c.fight ?? null));
    expect(list.map((e) => [e.entry, e.attempt, e.outcome, e.down, e.members])).toEqual([
      [16064, 1, "kill", 0, 10],
      [16063, 1, "wipe", 10, 10],
      [16064, 2, "kill", 0, 10],
      [16063, 2, "kill", 0, 10],
      [16065, 1, "kill", 0, 10],
      [30549, 1, "kill", 0, 10],
      [GLUTH, 1, "wipe", 10, 10],
    ]);
  });

  test("a clear is the definition's end killed: a kill-target ending without it is counted and not cleared, and the clear is timed to the end's kill", () => {
    const ony = dungeonById("onyxias-lair")!;
    // A kill end met by some other creature's kill: no Onyxia kill, no clear, whatever the verdict says.
    const other = attemptOf(ony, [solo("o", "kill-target", [marks("x", { kills: [kill(12129, 20)] })], { episode: "probing", endedAt: T0 + 30 * MIN })]);
    expect(other).toMatchObject({ counted: true, cleared: false, timeToClearMs: null, bosses: [], lastBossMs: null });
    // Every Naxxramas boss but Kel'Thuzad, on a kill-target ending: not cleared.
    const allButEnd = routeOf(NAXX).filter((e) => e !== 15990 && e !== 30549).map((e, i) => kill(e, 10 + i));
    const noEnd = naxx("kill-target", raid([...allButEnd, ...HORSEMEN.map((e) => kill(e, 40))]));
    expect(noEnd).toMatchObject({ cleared: false, timeToClearMs: null });
    expect(noEnd.bosses).toHaveLength(14);
    const full = naxx("kill-target", raid([...allButEnd, ...HORSEMEN.map((e) => kill(e, 40)), kill(15990, 90)]));
    expect(full).toMatchObject({ cleared: true, timeToClearMs: 90 * MIN, stoppedOn: null });
  });
});

describe("the boss an attempt stopped on", () => {
  const ONY = dungeonById("onyxias-lair")!;
  const at = (m: number): number => T0 + m * MIN;
  /**
   * One raider's fight track over pulls of Onyxia: each pull in combat from
   * its minute, her health read down to `low`, the raider down two minutes in,
   * up again five minutes later.
   */
  const pulls = (lows: (number | null)[], killAt: number | null = null): FightTrack => {
    const t: FightTrack = { sights: [], flags: [], kills: [] };
    lows.forEach((low, i) => {
      const m = 10 + 10 * i;
      t.flags.push([at(m), FIGHT_COMBAT]);
      if (low !== null) t.sights.push([at(m) + 1000, 10184, 99], [at(m) + 60_000, 10184, low]);
      if (killAt === null || i < lows.length - 1) t.flags.push([at(m + 2), FIGHT_DOWN], [at(m + 7), 0]);
    });
    if (killAt !== null) t.kills.push([at(killAt), 10184]);
    return t;
  };
  const onyxia = (reason: string, fight: FightTrack, kills: CharacterMarks["kills"] = []) =>
    attemptOf(ONY, [solo("o", reason, [marks("x", { fight, kills })], { episode: "probing" })]);

  test("is the route boss pulled last and never killed, read at the lowest health any pull reached", () => {
    const a = onyxia("episode-limit", pulls([84, 56, 61, 38, 60]));
    expect(a).toMatchObject({ cleared: false, bosses: [], stoppedOn: { entry: 10184, lowestPct: 38 } });
  });

  test("is null once the boss died, and where the record read no pull", () => {
    const killed = onyxia("kill-target", pulls([84, 40, 20], 33), [kill(10184, 33)]);
    expect(killed).toMatchObject({ cleared: true, stoppedOn: null });
    // Combat with no boss read is no pull of hers.
    expect(onyxia("episode-limit", pulls([null, null])).stoppedOn).toBeNull();
    expect(attemptOf(ONY, [solo("o", "episode-limit", [marks("x")], { episode: "probing" })]).stoppedOn).toBeNull();
  });

  test("a raid that never selects her is read by the health its clients had in view (the events' health rows)", () => {
    const key = (ts: number): FightTraceRow => ({ ts, kind: "key", data: { dead: false, ghost: false, combat: false, target: null } });
    const state = (ts: number, data: Record<string, unknown>): FightTraceRow => ({ ts, kind: "state", data });
    const trace = (downAt: number): FightTraceRow[] => [key(at(0)), state(at(10), { combat: true }), state(at(downAt) + 1000, { dead: true, combat: false }), state(at(20), { dead: false })];
    const hp = (ts: number, hpPct: number): FightEventRow => ({ ts, kind: "health", entry: 10184, hpPct });
    const events: FightEventRow[] = [{ ts: at(1), kind: "instance", event: "entered", instanceType: 2 }, hp(at(10) + 2000, 99), hp(at(12), 62), hp(at(14), 38)];
    const raiders = ["a", "b", "c"].map((c, i) => marks(c, { fight: fightOf(trace(14 + i), events, BOSS_ENTRIES) }));
    const a = attemptOf(ONY, [solo("o", "episode-limit", raiders, { episode: "probing" })]);
    expect(a.stoppedOn).toEqual({ entry: 10184, lowestPct: 38 });
    // From before the readings, the same raid read nothing of her.
    const blind = ["a", "b", "c"].map((c, i) => marks(c, { fight: fightOf(trace(14 + i), events.slice(0, 1), BOSS_ENTRIES) }));
    expect(attemptOf(ONY, [solo("o", "episode-limit", blind, { episode: "probing" })]).stoppedOn).toBeNull();
  });

  test("an encounter of several creatures is named, its reading null: one creature's health is not the encounter's", () => {
    const NAXX = dungeonById("naxxramas")!;
    const fight: FightTrack = { sights: [[at(10) + 1000, 16064, 99], [at(11), 16064, 30]], flags: [[at(10), FIGHT_COMBAT], [at(12), FIGHT_DOWN], [at(20), 0]], kills: [] };
    expect(attemptOf(NAXX, [solo("n", "episode-limit", [marks("x", { fight })], { episode: "probing" })]).stoppedOn).toEqual({ entry: 30549, lowestPct: null });
  });

  test("orders nothing: two Deadmines attempts alike but for their reading still tie", () => {
    // Rhahk'Zor killed, then Sneed pulled and lost, to 10% in one and 90% in the other.
    const sneed = (low: number): FightTrack => ({ sights: [[at(10) + 1000, 643, 99], [at(11), 643, low]], flags: [[at(10), FIGHT_COMBAT], [at(12), FIGHT_DOWN], [at(20), 0]], kills: [] });
    const dm = (low: number) => attemptOf(DM, [solo(`s${low}`, "episode-limit", [marks("x", { fight: sneed(low), kills: [kill(644, 5)] })])]);
    const [low, high] = [dm(10), dm(90)];
    expect([low.stoppedOn, high.stoppedOn]).toEqual([{ entry: 643, lowestPct: 10 }, { entry: 643, lowestPct: 90 }]);
    expect([low.bosses, low.lastBossMs]).toEqual([high.bosses, high.lastBossMs]);
    expect(compareAttempts(low, high)).toBe(0);
    expect(compareAttempts(high, low)).toBe(0);
    // Nor on the Deadmines board's own order, nor on Naxxramas's: only Onyxia's reads it.
    expect(attemptOrder("deadmines-solo")).toBe(compareAttempts);
    expect(attemptOrder("naxxramas-solo")).toBe(compareAttempts);
    expect(RANKS_BY_LOWEST_HEALTH).toEqual(["onyxia-solo"]);
  });

  test("ranks Onyxia's board: the kills by time to kill, then the rest by the lowest health she was brought to", () => {
    const raid = (id: string, model: string, reason: string, fight: FightTrack, kills: CharacterMarks["kills"] = []) =>
      solo(id, reason, [marks("x", { fight, kills })], { episode: "onyxia-solo", model, endedAt: T0 + 180 * MIN });
    const runs = [
      raid("unread", "m-unread", "episode-limit", pulls([null])),
      raid("high", "m-high", "episode-limit", pulls([84, 61])),
      raid("low", "m-low", "episode-limit", pulls([84, 23, 60])),
      raid("slow", "m-slow", "kill-target", pulls([70, 0], 45), [kill(10184, 45)]),
      raid("fast", "m-fast", "kill-target", pulls([0], 12), [kill(10184, 12)]),
    ];
    const board = boardOf("onyxia-solo", runs);
    expect(board.bosses).toEqual([{ entry: 10184, name: "Onyxia" }]);
    expect(board.rows.map((r) => [r.best.runIds[0], r.best.cleared, r.best.stoppedOn?.lowestPct ?? null])).toEqual([
      ["fast", true, null],
      ["slow", true, null],
      ["low", false, 23],
      ["high", false, 61],
      ["unread", false, null],
    ]);
    // Within one condition the best attempt is the lowest too.
    const one = boardOf("onyxia-solo", runs.slice(0, 3).map((r) => ({ ...r, run: { ...r.run, model: "m" } })));
    expect(one.rows.map((r) => [r.n, r.best.runIds[0]])).toEqual([[3, "low"]]);
  });
});

describe("an attempt's wipes, read off the encounters (board version 7)", () => {
  const ONY = dungeonById("onyxias-lair")!;
  const ONYXIA = 10184;
  const S = 1000;
  const at = (m: number): number => T0 + m * MIN;
  const RAID = Array.from({ length: 10 }, (_, i) => `Raider${i}`);
  type Fight = { from: number; low: number | null; lost: boolean };
  /**
   * Ten raiders over `fights`: each in combat from its minute, Onyxia read
   * from 99 down to `low` (no reading where null: adds, trash); a lost fight
   * fells them one by one from two minutes in, each released alive two
   * seconds later (the graveyard), so never all dead at once; a won one is
   * her kill three minutes in, nobody down.
   */
  const raid = (fights: Fight[]): CharacterMarks[] =>
    RAID.map((c, i) => {
      const fight: FightTrack = { sights: [], flags: [], kills: [] };
      const deaths: number[] = [];
      const resurrects: number[] = [];
      const kills: CharacterMarks["kills"] = [];
      for (const f of fights) {
        fight.flags.push([at(f.from), FIGHT_COMBAT]);
        if (f.low !== null) fight.sights.push([at(f.from) + S, ONYXIA, 99], [at(f.from + 1), ONYXIA, f.low]);
        if (f.lost) {
          const down = at(f.from + 2) + i * 5 * S;
          fight.flags.push([down, FIGHT_DOWN], [down + 2 * S, 0]);
          deaths.push(down);
          resurrects.push(down + 2 * S);
        } else {
          fight.kills.push([at(f.from + 3), ONYXIA]);
          kills.push(kill(ONYXIA, f.from + 3, "gony"));
          fight.flags.push([at(f.from + 3) + S, 0]);
        }
      }
      return marks(c, { fight, deaths, resurrects, kills });
    });
  const onyxia = (characters: CharacterMarks[]) => attemptOf(ONY, [solo("o", "episode-limit", characters, { episode: "probing" })]);

  test("the version moved with the definition", () => {
    expect(DUNGEON_BOARD_VERSION).toBe(7);
  });

  test("a raid's lost pulls are its wipes, though its dead were sent to the graveyard alive and never all down at once", () => {
    const r = raid([{ from: 10, low: 46, lost: true }, { from: 30, low: 27, lost: true }, { from: 50, low: 35, lost: true }]);
    expect(onyxia(r)).toMatchObject({ wipes: 3, deaths: 30, stoppedOn: { entry: ONYXIA, lowestPct: 27 } });
    // What the board read before version 7: every character dead at once, never.
    expect(wipeTimesOf(r, 10)).toEqual([]);
  });

  test("a party wipe with no boss read (adds, trash) is one, beside the boss's", () => {
    const r = raid([{ from: 10, low: null, lost: true }, { from: 30, low: 51, lost: true }]);
    expect(onyxia(r).wipes).toBe(2);
    // Each once: the fall that ends a lost pull is that pull's.
    expect(wipeMomentsOf(r, 10)).toHaveLength(2);
  });

  test("a clean kill is none; a pull lost with under half the raid down is a reset, no wipe", () => {
    expect(onyxia(raid([{ from: 10, low: 0, lost: false }]))).toMatchObject({ wipes: 0, deaths: 0, cleared: false, bosses: [ONYXIA] });
    const few = raid([{ from: 10, low: 60, lost: true }]).map((c, i) => (i < 4 ? c : { ...c, deaths: [], resurrects: [], fight: { ...c.fight!, flags: [[at(10), FIGHT_COMBAT], [at(12), 0]] as [number, number][] } }));
    expect(onyxia(few)).toMatchObject({ wipes: 0, deaths: 4 });
    // Two pulls lost and then the kill: two.
    expect(onyxia(raid([{ from: 10, low: 50, lost: true }, { from: 30, low: 20, lost: true }, { from: 50, low: 0, lost: false }])).wipes).toBe(2);
  });

  test("six fall to trash and are released, then Onyxia kills the other four in the same fight: her pull reads a reset and the attempt one wipe", () => {
    const s = (min: number, sec = 0): number => at(min) + sec * S;
    const r = RAID.map((c, i) => {
      const down = i < 6 ? s(10, 10 + i) : s(10, 50 + i);
      const fight: FightTrack = {
        flags: [[s(10), FIGHT_COMBAT], [down, FIGHT_DOWN], [down + 2 * S, 0], [s(15), 0]],
        sights: i === 6 ? [[s(10, 36), ONYXIA, 99], [s(10, 40), ONYXIA, 80]] : [],
        kills: [],
      };
      return marks(c, { fight, deaths: [down], resurrects: [down + 2 * S] });
    });
    expect(onyxia(r)).toMatchObject({ wipes: 1, deaths: 10 });
    expect(wipeTimesOf(r, 10)).toEqual([]);
  });

  test("a single character's wipes are its deaths, as before version 7: one at a boss and one to trash", () => {
    const fight: FightTrack = {
      sights: [[at(30) + S, ONYXIA, 99], [at(31), ONYXIA, 70]],
      flags: [[at(10), FIGHT_COMBAT], [at(12), FIGHT_DOWN], [at(14), 0], [at(30), FIGHT_COMBAT], [at(32), FIGHT_DOWN], [at(35), 0]],
      kills: [],
    };
    const one = [marks("Solo", { fight, deaths: [at(12), at(32)], resurrects: [at(14), at(35)] })];
    const a = attemptOf(ONY, [solo("s", "episode-limit", one, { episode: "probing" })]);
    expect(a).toMatchObject({ wipes: 2, deaths: 2 });
    expect(a.wipes).toBe(wipeTimesOf(one, 1).length);
    // The same character with no fight track reads the same.
    expect(wipesOf([{ ...one[0]!, fight: null }], 1)).toBe(2);
  });
});

describe("the Naxxramas board", () => {
  const NAXX_ROUTE = [15956, 15953, 15952, 15954, 15936, 16011, 16061, 16060, 30549, 16028, 15931, 15932, 15928, 15989, 15990];
  /** Kills in route order a minute apart, the Four Horsemen as their four. */
  const naxx = (n: number): CharacterMarks["kills"] =>
    [15956, 15953, 15952, 15954, 15936, 16011, 16061, 16060, 30549, 16063, 16064, 16065, 16028, 15931, 15932, 15928, 15989, 15990].slice(0, n).map((e, i) => kill(e, 10 + i));
  const run = (id: string, model: string, reason: string, n: number) => solo(id, reason, [marks("x", { kills: naxx(n) })], { episode: "naxxramas-solo", model, endedAt: T0 + 360 * MIN });

  test("counts fifteen bosses, the Horsemen once all four died, and orders by bosses then the time to the last", () => {
    const board = boardOf("naxxramas-solo", [run("eight", "a", "episode-limit", 8), run("horsemen", "b", "episode-limit", 12), run("three-of-four", "c", "episode-limit", 11), run("clear", "d", "kill-target", 18)]);
    expect(board.bosses!.filter((b) => b.optional !== true).map((b) => b.entry)).toEqual(NAXX_ROUTE);
    expect(board.rows.map((r) => [r.best.runIds[0], r.best.cleared, r.best.bosses.length])).toEqual([
      ["clear", true, 15],
      ["horsemen", false, 9],
      ["eight", false, 8],
      ["three-of-four", false, 8],
    ]);
  });
});

const fig = (usd: number | null, basis: CostFigure["basis"]): CostFigure => ({ usd, basis, asIfMetered: false, priceId: null, asOf: null, note: "" });

describe("an attempt's cost", () => {
  test("is each member run's cost as the ladder reads it: the provider's figure, else the list price", () => {
    expect(attemptOf(DM, [solo("a", "kill-target", [], { actualCost: fig(2.5, "reported"), expectedCost: fig(9, "list-price") })]).costUsd).toBe(2.5);
    expect(attemptOf(DM, [solo("a", "kill-target", [], { actualCost: fig(null, "none"), expectedCost: fig(1.25, "list-price") })]).costUsd).toBe(1.25);
    // A reported $0 is a reading, not a blank.
    expect(attemptOf(DM, [solo("a", "kill-target", [], { actualCost: fig(0, "reported") })]).costUsd).toBe(0);
  });

  test("an unpriced run has none, and so does a party with any member unpriced; a priced party is its members' sum", () => {
    expect(attemptOf(DM, [solo("a", "kill-target", [])]).costUsd).toBeNull();
    const priced = party("p", "kill-target", [...route(), kill(639, 90)], { actualCost: fig(0.5, "reported") });
    expect(attemptOf(DM, priced).costUsd).toBe(2.5);
    const gap = priced.map((m, i) => (i === 2 ? { ...m, run: { ...m.run, actualCost: null } } : m));
    expect(attemptOf(DM, gap).costUsd).toBeNull();
    expect(costOf([])).toBeNull();
  });

  test("a row carries its best attempt's cost, and the cost orders nothing", () => {
    const runs = [
      solo("dear", "kill-target", [marks("x", { kills: [...route(), kill(639, 90)] })], { actualCost: fig(8, "reported") }),
      solo("cheap", "kill-target", [marks("x", { kills: [...route(), kill(639, 120)] })], { actualCost: fig(1, "reported") }),
    ];
    const [row] = boardOf("deadmines-solo", runs).rows;
    expect([row!.best.runIds[0], row!.best.costUsd]).toEqual(["dear", 8]);
  });
});

describe("the order", () => {
  test("cleared first by time to clear; the rest by bosses, then time to the last boss", () => {
    const A = attemptOf(DM, [solo("a", "kill-target", [marks("x", { kills: [...route(), kill(639, 120)] })])]);
    const B = attemptOf(DM, [solo("b", "kill-target", [marks("x", { kills: [...route(), kill(639, 90)] })])]);
    const C = attemptOf(DM, [solo("c", "episode-limit", [marks("x", { kills: [kill(644, 10), kill(643, 50), kill(647, 70)] })])]);
    const D = attemptOf(DM, [solo("d", "episode-limit", [marks("x", { kills: [kill(644, 10), kill(643, 40), kill(647, 60)] })])]);
    const E = attemptOf(DM, [solo("e", "episode-limit", [marks("x", { kills: [kill(644, 10)], deaths: [T0] })])]);
    expect([A, B, C, D, E].sort(compareAttempts).map((x) => x.runIds[0])).toEqual(["b", "a", "d", "c", "e"]);
  });

  test("a row is a condition's best attempt with k of n; deaths never order", () => {
    const runs = [
      solo("s1", "episode-limit", [marks("x", { kills: [kill(644, 10)] })]),
      solo("s2", "kill-target", [marks("x", { kills: [...route(), kill(639, 150)], deaths: [T0, T0, T0] })]),
      solo("s3", "attempt-failed", [], { unscored: "unscored (attempt-failed)" }),
      solo("o1", "kill-target", [marks("x", { kills: [...route(), kill(639, 200)] })], { model: "opus" }),
      solo("g1", "episode-limit", [marks("x", { kills: [kill(644, 10), kill(643, 20)] })], { model: "glm" }),
    ];
    const board = boardOf("deadmines-solo", runs);
    expect(board.rows.map((r) => [r.model, r.cleared, r.n, r.best.runIds[0]])).toEqual([
      ["sonnet", 1, 2, "s2"],
      ["opus", 1, 1, "o1"],
      ["glm", 0, 1, "g1"],
    ]);
    expect(boardOf("deadmines", runs).rows).toEqual([]);
  });

  test("the published board carries the same numbers", () => {
    const board = boardOf("deadmines-solo", [solo("s2", "kill-target", [marks("x", { kills: [...route(), kill(639, 150)] })], { actualCost: fig(3.5, "reported") })]);
    expect(board.rows[0]!.best.costUsd).toBe(3.5);
    const body = { version: 3, boards: [board], now: 1 };
    expect(projectDungeons(body)).toEqual(body);
  });

  test("the published bosses are the registry's names for the registry's entries, whatever the body says", () => {
    const board = { episode: "deadmines-solo" as const, bosses: [{ entry: 644, name: "Invented Foreman" }, { entry: 99999, name: "Nobody" }, { entry: 645, name: "x", optional: true as const }], rows: [] };
    expect(projectDungeons({ version: 4, boards: [board], now: 1 }).boards[0]!.bosses).toEqual([
      { entry: 644, name: "Rhahk'Zor" },
      { entry: 645, name: "Cookie", optional: true },
    ]);
    // A body from before the registry has none, and the projection adds none.
    expect("bosses" in projectDungeons({ version: 4, boards: [{ episode: "deadmines-solo", rows: [] }], now: 1 }).boards[0]!).toBe(false);
  });
});

describe("the board's n is the scheduler's count", () => {
  test("on five-agent attempts that cleared, ran out, lapsed or failed to stage", () => {
    const attempts = [party("p1", "kill-target", [...route(), kill(639, 90)]), party("p2", "episode-limit"), party("p3", "launch-failed", [], { unscored: "unscored (launch-failed)", terminationReason: "launch-failed" })];
    const board = boardOf("deadmines", attempts.flat());
    const facts: RunFact[] = attempts.flat().map((d) => ({
      runId: `fleet-${d.run.runId}`, model: "sonnet", effort: "max", episode: "deadmines", episodeOverride: false, harnessVersion: "harness-1.0-1", harnessSeries: "1.0",
      loop: "program", yield: true, extra: false, startedAt: T0, endedAt: T0 + MIN, terminationReason: d.run.terminationReason, modelResponses: d.run.terminationReason === "launch-failed" ? null : 50,
      bestLevel: 20, live: false, pause: null, account: null, character: null, episodeMs: 14_400_000, campaign: null, cell: null, credential: null, driver: "claude-code",
      party: { id: d.run.party!.id, member: d.run.party!.member, size: 5 },
    }) as RunFact);
    const stats = projectModel({ name: "son", model: "sonnet", effort: "max", driver: "claude-code", tier: "t2", deadmines: true }, facts, { ...DEFAULT_POLICY, series: "1.0" }, { now: T0 + 300 * MIN }).perEpisode.deadmines!;
    expect(board.rows[0]!.n).toBe(stats.counted);
    expect(board.rows[0]!.n).toBe(2);
  });
});
