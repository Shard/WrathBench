/**
 * What the map reads at a moment inside an instance (`src/lib/encounters.ts`):
 * a pip's health ring, the boss bar in a replay and live, and which unit in
 * view is a boss.
 */

import { describe, expect, test } from "bun:test";
import { BOSS_ENTRIES, DUNGEONS, bossName } from "@runner/dungeons";
import type { Encounter } from "@viewer/encounters";
import { RESULT_MS, bossBarAt, creatureEntryOfGuid, fightClock, healthRing, isBossGuid, isInstanceMap, liveBossBar, ringKey, sameBossBar, type LiveFighter } from "../src/lib/encounters";

const BOSS = DUNGEONS[0]!.bosses[0]!.entry;
const NAME = bossName(BOSS)!;
const T0 = Date.UTC(2030, 0, 2, 12, 0, 0);
const at = (s: number): number => T0 + s * 1000;

describe("isInstanceMap", () => {
  test("a registered dungeon's map, a wing's shared map included; never a continent", () => {
    for (const d of DUNGEONS) expect(isInstanceMap(d.map)).toBe(true);
    expect(isInstanceMap(0)).toBe(false);
    expect(isInstanceMap(1)).toBe(false);
    expect(isInstanceMap(571)).toBe(false);
  });
});

describe("healthRing", () => {
  test("the share of health left, unobserved where a half is missing", () => {
    expect(healthRing({ health: 50, maxHealth: 200 })).toEqual({ f: 0.25, down: false });
    expect(healthRing({ health: 300, maxHealth: 200 })).toEqual({ f: 1, down: false });
    expect(healthRing({ health: 50 })).toEqual({ f: null, down: false });
    expect(healthRing({ health: null, maxHealth: null })).toEqual({ f: null, down: false });
  });

  test("down when the trace says dead (a ghost at one health included) or health reads zero", () => {
    expect(healthRing({ health: 1, maxHealth: 200, dead: true }).down).toBe(true);
    expect(healthRing({ health: 0, maxHealth: 200 }).down).toBe(true);
    expect(healthRing({ health: 1, maxHealth: 200 }).down).toBe(false);
  });

  test("a ring's key moves with what is drawn: a death, a step of health", () => {
    expect(ringKey({ f: 0.5, down: false })).toBe(ringKey({ f: 0.504, down: false }));
    expect(ringKey({ f: 0.5, down: false })).not.toBe(ringKey({ f: 0.55, down: false }));
    expect(ringKey({ f: 0, down: true })).not.toBe(ringKey({ f: 0, down: false }));
    expect(ringKey({ f: null, down: false })).toBe("-");
  });
});

describe("bossBarAt", () => {
  const wipe: Encounter = { entry: BOSS, attempt: 1, pull: at(10), end: at(60), outcome: "wipe", low: 58, hp: [[at(10), 99], [at(30), 80], [at(55), 58]], down: 5, members: 5 };
  const kill: Encounter = { entry: BOSS, attempt: 2, pull: at(300), end: at(340), outcome: "kill", low: 0, hp: [[at(300), 99], [at(320), 40], [at(340), 0]], down: 0, members: 5 };
  const open: Encounter = { entry: BOSS, attempt: 3, pull: at(900), end: null, outcome: null, low: 70, hp: [[at(900), 98], [at(920), 70]], down: 0, members: 0 };
  const list = [wipe, kill, open];

  test("nothing before the first pull or between fights", () => {
    expect(bossBarAt([], at(30))).toBeNull();
    expect(bossBarAt(list, at(5))).toBeNull();
    expect(bossBarAt(list, at(60) + RESULT_MS + 1)).toBeNull();
    expect(bossBarAt(list, at(600))).toBeNull();
  });

  test("the boss being fought: its registry name, its health at the cursor, the fight's clock", () => {
    expect(bossBarAt(list, at(40))).toEqual({ entry: BOSS, name: NAME, hp: 80, pull: null, elapsedMs: 30_000, result: null });
    expect(bossBarAt(list, at(320))).toMatchObject({ hp: 40, pull: "pull 2", result: null });
    expect(bossBarAt(list, at(5000))).toMatchObject({ hp: 70, pull: "pull 3", result: null });
  });

  test("how it ended stays up for a few seconds, at the health it ended on", () => {
    expect(bossBarAt(list, at(65))).toEqual({ entry: BOSS, name: NAME, hp: 58, pull: null, elapsedMs: 50_000, result: { kind: "lost", text: "wipe at 58% · 5 of 5 down" } });
    expect(bossBarAt(list, at(345))).toMatchObject({ hp: 0, pull: "pull 2", elapsedMs: 40_000, result: { kind: "kill", text: "killed" } });
  });

  test("a kill with no fight read is no bar", () => {
    const lone: Encounter = { entry: BOSS, attempt: 1, pull: at(10), end: at(10), outcome: "kill", low: 0, hp: [[at(10), 0]], down: 0, members: 5 };
    expect(bossBarAt([lone], at(12))).toBeNull();
  });
});

describe("liveBossBar", () => {
  const fighter = (o: Partial<LiveFighter> & { hp?: number; entry?: number }): LiveFighter => ({
    dead: false,
    ghost: false,
    combat: true,
    target: o.hp === undefined ? null : { kind: "creature", entry: o.entry ?? BOSS, hpPct: o.hp },
    ...o,
  });

  test("the registered boss a living character in combat has targeted, at its lowest reading", () => {
    expect(liveBossBar([fighter({ hp: 64 }), fighter({ hp: 62 }), fighter({}), null])).toEqual({ entry: BOSS, name: NAME, hp: 62, pull: null, elapsedMs: 0, result: null });
  });

  test("none for a target that is no boss, one at full health, or a reader who is down or out of combat", () => {
    expect(liveBossBar([])).toBeNull();
    expect(liveBossBar([fighter({ hp: 50, entry: 90001 })])).toBeNull();
    expect(liveBossBar([fighter({ hp: 100 })])).toBeNull();
    expect(liveBossBar([fighter({ hp: 40, dead: true }), fighter({ hp: 40, ghost: true }), fighter({ hp: 40, combat: false })])).toBeNull();
    expect(liveBossBar([{ dead: false, ghost: false, combat: true, target: { kind: "player" } }])).toBeNull();
  });
});

describe("the bar's small parts", () => {
  test("two bars that draw the same are the same: the clock by the second", () => {
    const a = { entry: BOSS, name: NAME, hp: 60, pull: null, elapsedMs: 30_100, result: null };
    expect(sameBossBar(a, { ...a, elapsedMs: 30_900 })).toBe(true);
    expect(sameBossBar(a, { ...a, elapsedMs: 31_000 })).toBe(false);
    expect(sameBossBar(a, { ...a, hp: 59 })).toBe(false);
    expect(sameBossBar(a, null)).toBe(false);
    expect(sameBossBar(null, null)).toBe(true);
  });

  test("the fight's clock", () => {
    expect(fightClock(0)).toBe("0:00");
    expect(fightClock(141_000)).toBe("2:21");
    expect(fightClock(-5)).toBe("0:00");
  });
});

describe("a boss among the units in view", () => {
  const guid = (entry: number, low: number, high = 0xf130): string => ((BigInt(high) << 48n) | (BigInt(entry) << 24n) | BigInt(low)).toString(10);

  test("a creature's or a vehicle's guid names its entry; a pet's, a player's and a broken one name none", () => {
    expect(creatureEntryOfGuid(guid(BOSS, 77))).toBe(BOSS);
    expect(creatureEntryOfGuid(guid(36538, 5, 0xf150))).toBe(36538);
    expect(creatureEntryOfGuid(guid(BOSS, 77, 0xf140))).toBeNull();
    expect(creatureEntryOfGuid("7")).toBeNull();
    expect(creatureEntryOfGuid("player")).toBeNull();
  });

  test("a boss is a registered entry", () => {
    for (const entry of [...BOSS_ENTRIES].slice(0, 20)) expect(isBossGuid(guid(entry, 1))).toBe(true);
    expect(isBossGuid(guid(90001, 1))).toBe(false);
    expect(isBossGuid("player")).toBe(false);
  });
});
