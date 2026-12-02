/**
 * The hostile-spawn check (`hostiles.ts`): the core's faction reaction and
 * aggro range, on synthetic faction records and spawns.
 */

import { describe, expect, test } from "bun:test";
import { aggroRange, aggressive, clearanceOf, describeThreat, hostileSpawns, hostileTo, threatsAt, type Faction, type FactionData, type FactionTemplate, type Spawn } from "./hostiles";

// Human (race 1) on template 1, faction 1, our mask 3 (player | Alliance).
const templates: FactionTemplate[] = [
  { id: 1, faction: 1, ourMask: 3, hostileMask: 12, enemies: [], friends: [] },
  { id: 14, faction: 14, ourMask: 8, hostileMask: 1, enemies: [], friends: [] }, // monsters: hostile to players
  { id: 35, faction: 35, ourMask: 0, hostileMask: 0, enemies: [], friends: [] }, // friendly to all
  { id: 50, faction: 50, ourMask: 0, hostileMask: 0, enemies: [1], friends: [] }, // an enemy of the Human faction by name
  { id: 60, faction: 60, ourMask: 0, hostileMask: 1, enemies: [], friends: [1] }, // a friend of it, though its mask says hostile
  { id: 70, faction: 70, ourMask: 0, hostileMask: 0, enemies: [], friends: [] }, // a reputation faction, Hostile to Humans
  { id: 71, faction: 71, ourMask: 0, hostileMask: 1, enemies: [], friends: [] }, // a reputation faction, Unfriendly to Humans
];
const factions: Faction[] = [
  { id: 70, repIndex: 3, raceMasks: [1, 0, 0, 0], classMasks: [0, 0, 0, 0], values: [-6500, 0, 0, 0] },
  { id: 71, repIndex: 4, raceMasks: [1, 0, 0, 0], classMasks: [0, 0, 0, 0], values: [-2500, 0, 0, 0] },
];
const DATA: FactionData = {
  template: (id) => templates.find((t) => t.id === id),
  faction: (id) => factions.find((f) => f.id === id),
  raceTemplate: (race) => (race === 1 ? 1 : undefined),
};

const spawn = (over: Partial<Spawn> = {}): Spawn => ({
  guid: 1,
  entry: 100,
  name: "Test Brute",
  map: 0,
  at: { x: 0, y: 0, z: 0 },
  path: [],
  wander: 0,
  level: 30,
  detection: 20,
  faction: 14,
  unitFlags: 0,
  flagsExtra: 0,
  ...over,
});

describe("hostility, as the core reacts", () => {
  test("by the template's mask, its enemies and friends, and a reputation faction's base standing for the race", () => {
    expect(hostileTo(DATA, 14, 1)).toBe(true);
    expect(hostileTo(DATA, 35, 1)).toBe(false);
    expect(hostileTo(DATA, 50, 1)).toBe(true);
    expect(hostileTo(DATA, 60, 1)).toBe(false);
    expect(hostileTo(DATA, 70, 1)).toBe(true);
    expect(hostileTo(DATA, 71, 1)).toBe(false);
    expect(hostileTo(DATA, 999, 1)).toBe(false);
    expect(hostileTo(DATA, 14, 2)).toBe(false); // a race with no template here
  });

  test("a civilian, one immune to players, one unselectable or one that detects nothing starts no fight", () => {
    expect(aggressive(spawn())).toBe(true);
    expect(aggressive(spawn({ flagsExtra: 0x2 }))).toBe(false);
    expect(aggressive(spawn({ unitFlags: 0x100 }))).toBe(false);
    expect(aggressive(spawn({ unitFlags: 0x2000000 }))).toBe(false);
    expect(aggressive(spawn({ detection: 0 }))).toBe(false);
    expect(hostileSpawns([spawn(), spawn({ faction: 35 }), spawn({ flagsExtra: 0x2 })], DATA, [1])).toHaveLength(1);
  });
});

describe("the reach of a hostile creature", () => {
  test("the core's aggro range: the detection range, a yard per level of difference, between 5 and 45", () => {
    expect(aggroRange(20, 30, 30)).toBe(20);
    expect(aggroRange(20, 33, 30)).toBe(23);
    expect(aggroRange(20, 20, 30)).toBe(10);
    expect(aggroRange(20, 1, 80)).toBe(5);
    expect(aggroRange(20, 80, 1)).toBe(45);
    expect(clearanceOf(spawn({ level: 33, wander: 4 }), 30)).toBe(23 + 4 + 5);
  });

  test("a spot inside the clearance of a spawn or of any point on its patrol is threatened; one past it is clear", () => {
    const still = spawn();
    expect(threatsAt([still], { x: 24, y: 0, z: 0 }, 30)).toHaveLength(1);
    expect(threatsAt([still], { x: 25, y: 0, z: 0 }, 30)).toEqual([]);
    const patrol = spawn({ at: { x: 100, y: 0, z: 0 }, path: [{ x: 100, y: 0, z: 0 }, { x: 10, y: 0, z: 0 }] });
    const t = threatsAt([patrol], { x: 30, y: 0, z: 0 }, 30);
    expect(t.map((x) => x.distance)).toEqual([20]);
    expect(describeThreat(t[0]!)).toBe("Test Brute (100, level 30, patrolling) 20y off, inside its 25y");
  });
});
