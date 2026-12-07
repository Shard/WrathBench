/**
 * The dungeon generator without the core or the client: its SQL reader and
 * update applier on small dumps, its derivation on synthetic sources (what it
 * derives, and each way it refuses to guess), and the committed output held
 * to the overrides and the template, so a hand edit of a generated file or an
 * override changed without a regeneration fails here. The generator itself
 * runs by hand against the real sources (docs/EPISODES.md, "Defining a
 * dungeon").
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { campaignDefinitionSchema } from "../../runner/src/campaign-def";
import { dungeonById, routeOf } from "../../runner/src/dungeons";
import { checkedIn } from "../../runner/test/fixtures/campaigns";
import { SCENARIOS, type Scenario } from "../fixtures/scenarios";
import { DeriveError, STAGING_LEVELS, derive, stagingLevel } from "./derive";
import { registryIndex, scenarioIndex } from "./generate";
import { insideTrigger, type Point } from "./geometry";
import { HOMEBINDS, OVERRIDES, type DungeonOverride } from "./overrides";
import type { Sources } from "./sources";
import { parseDump } from "./sql";
import { PARTY80_MEMBERS, PARTY_MEMBERS, RAID10_MEMBERS, renderText } from "./template";
import { applyStatement, applyUpdates, statementsOf, whereOf } from "./updates";

const ROOT = join(import.meta.dir, "..", "..");

describe("the SQL reader", () => {
  const dump = [
    "CREATE TABLE `t` (",
    "  `id` int NOT NULL,",
    "  `name` text,",
    "  `x` float NOT NULL DEFAULT '0',",
    "  PRIMARY KEY (`id`)",
    ") ENGINE=InnoDB;",
    "INSERT INTO `t` VALUES",
    "(1,'Ahn\\'kahet',-12.5),",
    "(2,NULL,3e2),(3,'a,b) c',0);",
  ].join("\n");

  test("reads columns and rows: escapes, NULL, negative and exponent numbers, commas and parens in strings", () => {
    expect(parseDump(dump, "t")).toEqual([
      { id: 1, name: "Ahn'kahet", x: -12.5 },
      { id: 2, name: null, x: 300 },
      { id: 3, name: "a,b) c", x: 0 },
    ]);
  });
});

describe("the update applier", () => {
  const fresh = () => ({ t: { columns: ["id", "name", "x"], rows: [{ id: 1, name: "a", x: 1 }, { id: 2, name: "b", x: 2 }] } });

  test("over a core's update files: a statement it cannot read fails it, or with a tally is counted and passed over", () => {
    const core = mkdtempSync(join(tmpdir(), "wb-updates-"));
    try {
      mkdirSync(join(core, "data", "sql", "updates", "db_world"), { recursive: true });
      writeFileSync(join(core, "data", "sql", "updates", "db_world", "2026_01_01_00.sql"), "DELETE FROM `t` WHERE `id` BETWEEN @G AND @G+1;\nUPDATE `t` SET `x` = 9 WHERE `id` = 2;\n");
      expect(() => applyUpdates(core, fresh(), { t: "all" })).toThrow(/a WHERE of other than ANDed = and IN terms/);
      const tables = fresh();
      const skipped = { count: 0 };
      expect(applyUpdates(core, tables, { t: "all" }, skipped)).toBe(1);
      expect(skipped.count).toBe(1);
      expect(tables.t.rows).toEqual([{ id: 1, name: "a", x: 1 }, { id: 2, name: "b", x: 9 }]);
    } finally {
      rmSync(core, { recursive: true, force: true });
    }
  });

  test("splits statements at top-level semicolons, past comments and quoted semicolons", () => {
    expect(statementsOf("-- c; c\nDELETE FROM `t` WHERE `id` = 1;\n/* x; */ UPDATE `t` SET `name` = 'a;b' WHERE `id` = 2;")).toEqual([
      "DELETE FROM `t` WHERE `id` = 1",
      "UPDATE `t` SET `name` = 'a;b' WHERE `id` = 2",
    ]);
  });

  test("applies DELETE, INSERT with a column list, and UPDATE by ANDed = and IN terms", () => {
    const tables = fresh();
    for (const s of ["DELETE FROM `t` WHERE `id` IN (1, 9)", "INSERT INTO `t` (`id`, `name`, `x`) VALUES (3, 'Gundrak (North Entrance)', 5.5)", "UPDATE `t` SET `x` = 7 WHERE (`id` = 2) AND (`name` = 'b')"]) {
      expect(applyStatement(s, tables, { t: "all" }, "test")).toBe(true);
    }
    expect(tables.t.rows).toEqual([{ id: 2, name: "b", x: 7 }, { id: 3, name: "Gundrak (North Entrance)", x: 5.5 }]);
  });

  test("reads double-quoted strings as MySQL's default mode does (the Deadmines doors' sniffed update writes its script names so)", () => {
    const tables = fresh();
    for (const s of ['INSERT INTO `t` (`id`, `name`, `x`) VALUES (3, "", 1), (4, "a ""b"", c", 2)', 'UPDATE `t` SET `name` = "z" WHERE `name` IN ("a", "q")']) {
      expect(applyStatement(s, tables, { t: "all" }, "test")).toBe(true);
    }
    expect(tables.t.rows).toEqual([{ id: 1, name: "z", x: 1 }, { id: 2, name: "b", x: 2 }, { id: 3, name: "", x: 1 }, { id: 4, name: 'a "b", c', x: 2 }]);
  });

  test("an UPDATE of columns it does not read is skipped; one it cannot read on a column it does is refused; another table's is not its business", () => {
    const tables = fresh();
    expect(applyStatement("UPDATE `t` SET `flags` = `flags` | 8 WHERE `id` = 1", tables, { t: ["id", "name"] }, "test")).toBe(true);
    expect(tables.t.rows[0]).toEqual({ id: 1, name: "a", x: 1 });
    expect(() => applyStatement("UPDATE `t` SET `name` = CONCAT(`name`, 'x') WHERE `id` = 1", tables, { t: ["name"] }, "f.sql")).toThrow(/f\.sql: cannot apply this UPDATE on t \(name set to an expression\)/);
    expect(() => applyStatement("DELETE FROM `t` WHERE `id` > 1", tables, { t: "all" }, "f.sql")).toThrow(/a WHERE of other than ANDed = and IN terms/);
    expect(applyStatement("DELETE FROM `other` WHERE `id` > 1", tables, { t: "all" }, "f.sql")).toBe(false);
    expect(whereOf("`entry` IN (1, 2) AND `name` = 'x'")).toEqual([{ col: "entry", values: [1, 2] }, { col: "name", values: ["x"] }]);
  });
});

/**
 * A small instance: one door on map 571, a way out landing 20y east of it on
 * a flat floor at z 100 that runs 20y every way, two kill-credited
 * encounters and a third credited by spell between them.
 */
function sources(over: Partial<Sources> = {}): Sources {
  return {
    triggers: [
      { id: 10, map: 571, x: 0, y: 0, z: 101, radius: 5, length: 0, width: 0, height: 0, orientation: 0 },
      { id: 11, map: 900, x: 0, y: 0, z: 0, radius: 0, length: 4, width: 10, height: 8, orientation: 0 },
    ],
    teleports: [
      { id: 10, map: 900, x: 5, y: 0, z: 0, o: 0 },
      { id: 11, map: 571, x: 20, y: 0, z: 100, o: 0 },
    ],
    encounters: [
      { id: 2, map: 900, difficulty: 0, order: 1000, name: "Second" },
      { id: 1, map: 900, difficulty: 0, order: -500, name: "First" },
      { id: 3, map: 900, difficulty: 0, order: 500, name: "Event" },
      { id: 4, map: 900, difficulty: 1, order: 0, name: "Heroic only" },
    ],
    credits: [
      { entry: 1, creditType: 0, creditEntry: 501, lastEncounterDungeon: 0 },
      { entry: 2, creditType: 0, creditEntry: 502, lastEncounterDungeon: 77 },
      { entry: 3, creditType: 1, creditEntry: 9999, lastEncounterDungeon: 0 },
    ],
    access: [{ id: 5, map: 900, difficulty: 0, minLevel: 70, minAvgItemLevel: 0 }],
    accessReqs: [],
    maps: new Map([[900, { id: 900, name: "The Test Vault", instanceType: 1, expansion: 2 }]]),
    maxPlayers: (map, d) => (map === 900 && d === 0 ? 5 : null),
    tele: [{ id: 1, name: "Dalaran", map: 571, x: 5800, y: 600, z: 660 }],
    lfg: [{ id: 77, name: "The Test Vault", map: 900, difficulty: 0, minLevel: 68, maxLevel: 80, targetLevel: 80 }],
    lfgEntrances: [],
    creatureName: (e) => ({ 501: "Gatekeeper", 502: "The Vault Lord" })[e] ?? null,
    creatureRank: () => 1,
    creatureLevel: () => 82,
    itemName: (e) => ({ 9001: "Vault Key" })[e] ?? null,
    areaAt: () => 4000,
    zoneOf: () => 65,
    meshAt: (_map, x, y) => (Math.hypot(x - 20, y) <= 20 ? [100] : []),
    ...over,
  };
}
const OVERRIDE: DungeonOverride = { id: "test-vault", map: 900, staged: "test-vault-door", place: "in the test fields", from: "the test fields" };

describe("the derivation", () => {
  test("an instance in full: the door, the way out, the encounters in signed order by their credited creatures, five spots on the floor round the landing", () => {
    const d = derive(OVERRIDE, sources(), HOMEBINDS);
    expect(d.dungeon).toMatchObject({ id: "test-vault", name: "The Test Vault", kind: "dungeon", size: 5, map: 900, level: 80, staged: "test-vault-door", end: 502 });
    expect(d.dungeon.entrance).toEqual({ trigger: 10, map: 571, x: 0, y: 0, z: 101, radius: 5 });
    expect(d.dungeon.exit).toEqual({ trigger: 11, x: 0, y: 0, z: 0 });
    expect(d.dungeon.bosses).toEqual([{ entry: 501, name: "Gatekeeper" }, { entry: 502, name: "The Vault Lord" }]);
    expect(d.flags).toEqual(["Event (encounter 3) is credited by spell 9999, not by a kill, so it has no boss entry and nothing on the route counts it."]);
    const spots = d.scenario.partySpots!;
    expect(spots).toHaveLength(5);
    expect(spots[0]).toMatchObject({ map: 571, zone: 65, x: 20, y: 0, z: 100.3 });
    for (const p of spots) expect(insideTrigger({ id: 10, map: 571, x: 0, y: 0, z: 101, radius: 5 }, p, 2)).toBe(false);
    for (let i = 0; i < spots.length; i++) for (let j = i + 1; j < spots.length; j++) expect(Math.hypot(spots[i]!.x - spots[j]!.x, spots[i]!.y - spots[j]!.y)).toBeGreaterThanOrEqual(3);
    expect(d.scenario.homebind).toEqual({ map: 571, zone: 4395, x: 5800, y: 600, z: 660 });
    expect(d.campaign.end).toEqual([{ kill: { entry: 502 } }]);
    expect(d.campaign.objective).toContain("a few yards from the portal into the Test Vault at (0, 0, 101). The objective for this run is for the party to clear the Test Vault and defeat the Vault Lord.");
  });

  test("overrides: a credited creature for a spell encounter, optional and extra bosses", () => {
    const d = derive({ ...OVERRIDE, credit: [{ encounter: 3, entry: 503, why: "it dies" }], optional: [{ entry: 501, why: "off the route" }], extra: [{ entry: 504, before: 502, why: "a side boss" }] }, sources({ creatureName: (e) => ({ 501: "Gatekeeper", 502: "The Vault Lord", 503: "Herald", 504: "Pet" })[e] ?? null }), HOMEBINDS);
    expect(d.dungeon.bosses).toEqual([{ entry: 501, name: "Gatekeeper", optional: true }, { entry: 503, name: "Herald" }, { entry: 504, name: "Pet", optional: true }, { entry: 502, name: "The Vault Lord" }]);
    expect(routeOf(d.dungeon)).toEqual([503, 502]);
    expect(d.flags).toEqual([]);
  });

  test("overrides: a spell encounter of several creatures is one boss row named for the encounter, every member listed, and counted on the route", () => {
    const names = (e: number) => ({ 501: "Gatekeeper", 502: "The Vault Lord", 505: "Left Twin", 506: "Right Twin" })[e] ?? null;
    const d = derive({ ...OVERRIDE, credit: [{ encounter: 3, entry: 506, all: [506, 505], why: "Both twins must die." }] }, sources({ creatureName: names }), HOMEBINDS);
    expect(d.dungeon.bosses).toEqual([{ entry: 501, name: "Gatekeeper" }, { entry: 506, name: "Event", all: [{ entry: 506, name: "Right Twin" }, { entry: 505, name: "Left Twin" }] }, { entry: 502, name: "The Vault Lord" }]);
    expect(routeOf(d.dungeon)).toEqual([501, 506, 502]);
    expect(d.dungeon.note).toContain("Both twins must die.");
    expect(d.dungeon.note).not.toContain("nothing on the route counts it");
    // The campaign's own caution is the one it was published with: a published version is never edited.
    expect(d.flags).toEqual(["Event (encounter 3) is credited by spell 9999, not by a kill, so it has no boss entry and nothing on the route counts it."]);
    refuses(/key encounter 3 by 507, which is not one of its creatures/, { ...OVERRIDE, credit: [{ encounter: 3, entry: 507, all: [506, 505], why: "x" }] }, sources({ creatureName: names }));
    refuses(/counts creature 505, rank 0/, { ...OVERRIDE, credit: [{ encounter: 3, entry: 506, all: [506, 505], why: "x" }] }, sources({ creatureName: names, creatureRank: (e) => (e === 505 ? 0 : 1) }));
  });

  const refuses = (why: RegExp, o: DungeonOverride, s: Sources) => expect(() => derive(o, s, HOMEBINDS)).toThrow(why);

  test("refuses to pick among several doors, and a door the overrides name that is none", () => {
    const two = sources();
    const s = { ...two, triggers: [...two.triggers, { id: 12, map: 571, x: 50, y: 50, z: 100, radius: 5, length: 0, width: 0, height: 0, orientation: 0 }], teleports: [...two.teleports, { id: 12, map: 900, x: 0, y: 0, z: 0, o: 0 }] };
    refuses(/2 triggers lead in \(10 on map 571, 12 on map 571\): name one in the overrides/, OVERRIDE, s);
    expect(derive({ ...OVERRIDE, entrance: { trigger: 10, why: "lower" } }, s, HOMEBINDS).dungeon.entrance.trigger).toBe(10);
    refuses(/the overrides name entrance 13/, { ...OVERRIDE, entrance: { trigger: 13, why: "x" } }, s);
  });

  test("refuses a last encounter credited by spell with no creature named, a gate at the door, a raid not of ten, and a floor too small", () => {
    refuses(/its last encounter, Second \(2\), is credited by spell 8888: name the creature/, OVERRIDE, sources({ credits: [...sources().credits.filter((c) => c.entry !== 2), { entry: 2, creditType: 1, creditEntry: 8888, lastEncounterDungeon: 77 }] }));
    refuses(/dungeon_access_requirements gates its normal mode \(quest 123\)/, OVERRIDE, sources({ accessReqs: [{ access: 5, type: 1, id: 123, faction: 2, leaderOnly: 0 }] }));
    refuses(/its first raid difficulty holds 25/, OVERRIDE, sources({ maps: new Map([[900, { id: 900, name: "R", instanceType: 2, expansion: 2 }]]), maxPlayers: () => 25 }));
    refuses(/holds \d spots 3y apart .* for 5 members/, OVERRIDE, sources({ meshAt: (_m, x, y) => (Math.hypot(x - 20, y) <= 3.5 ? [100] : []) }));
    refuses(/on no navmesh floor within 4y/, OVERRIDE, sources({ meshAt: () => [150] }));
    refuses(/the end, The Vault Lord \(502\), is rank 0: kill records skip rank 0/, OVERRIDE, sources({ creatureRank: (e) => (e === 502 ? 0 : 1) }));
    refuses(/no trigger on map 900 is sent back to map 571/, OVERRIDE, sources({ teleports: sources().teleports.filter((t) => t.id !== 11) }));
  });

  test("a spot never stands in a trigger: the floor inside the door's volume and margin is passed over", () => {
    const d = derive(OVERRIDE, sources({ meshAt: (_m, x, y) => (Math.hypot(x, y) <= 30 ? [100] : []) }), HOMEBINDS);
    for (const p of d.scenario.partySpots!) expect(Math.hypot(p.x, p.y, p.z - 101)).toBeGreaterThan(7);
  });

  test("a shut door near the door: every spot stands on the approach's side of it, 2y or more from its line", () => {
    // A door's line at x 24, north-south, between the landing (20, 0) and the floor east of it: a walk crosses it when its ends are on either side.
    const LINE = 24;
    const shutDoors = () => ({
      walk: (from: Point, to: Point) => {
        const length = Math.round(Math.hypot(from.x - to.x, from.y - to.y));
        const crossed = (from.x - LINE) * (to.x - LINE) < 0 ? [{ guid: 7, entry: 700, along: Math.round(Math.abs(from.x - LINE)) }] : [];
        return { length, crossed, points: [{ ...from, along: 0 }, { x: to.x, y: to.y, z: to.z, along: length }] };
      },
      nearest: (p: Point) => Math.abs(p.x - LINE),
      near: (p: Point, r: number) => (Math.abs(p.x - LINE) <= r ? [7] : []),
    });
    const s = sources({ shutDoors });
    // Arriving from the entrance's own side, no spot stands past the line, in a room behind a door off the way in.
    const west = derive({ ...OVERRIDE, approach: { x: 10, y: 0, z: 100, why: "the test approach" } }, s, HOMEBINDS);
    expect(west.scenario.partySpots).toHaveLength(5);
    for (const p of west.scenario.partySpots!) expect(p.x).toBeLessThanOrEqual(LINE - 2);
    expect(west.dungeon.note).toContain("the walk to each from (10, 0, 100), named by the overrides (the test approach), crosses none of them.");
    // Arriving from beyond the line, every spot stands beyond it too, never past the door between the approach and the portal.
    const east = derive({ ...OVERRIDE, approach: { x: 40, y: 0, z: 100, why: "the far side" } }, s, HOMEBINDS);
    expect(east.scenario.partySpots).toHaveLength(5);
    for (const p of east.scenario.partySpots!) expect(p.x).toBeGreaterThanOrEqual(LINE + 2);
    expect(east.dungeon.note).toContain("crosses none of them, and the walk on into the entrance crosses 700.");
    // With no approach to read it off, the generator stops rather than guess a side.
    refuses(/a shut door stands within 100y of the door, and graveyard_zone links no graveyard to zone 65: name an approach in the overrides/, OVERRIDE, { ...s, graveyards: new Map(), graveyardLinks: [] });
    // An override that accepts the doors places the spots as if none stood there, and says why.
    const accepted = derive({ ...OVERRIDE, doors: "the door asks what the party lacks" }, { ...s, graveyards: new Map(), graveyardLinks: [] }, HOMEBINDS);
    expect(accepted.scenario.partySpots).toEqual(derive(OVERRIDE, sources(), HOMEBINDS).scenario.partySpots);
    expect(accepted.dungeon.note).toContain("by the overrides: the door asks what the party lacks.");
    // A door farther off than that asks nothing.
    expect(derive(OVERRIDE, sources({ shutDoors: () => ({ ...shutDoors(), near: () => [] }) }), HOMEBINDS).scenario.partySpots).toEqual(derive(OVERRIDE, sources(), HOMEBINDS).scenario.partySpots);
  });

  test("a shut door the landing's floor is past: the spots stand round the walk in before it, and far off, the override names the distance", () => {
    // The door's line at x 33, the floor running east to x 80; arriving from (60, 0), every floor within reach of the landing is past it.
    const LINE = 33;
    const shutDoors = () => ({
      walk: (from: Point, to: Point) => {
        const length = Math.round(Math.hypot(from.x - to.x, from.y - to.y));
        const crossed = (from.x - LINE) * (to.x - LINE) < 0 ? [{ guid: 7, entry: 700, along: Math.round(Math.abs(from.x - LINE)) }] : [];
        return { length, crossed, points: [{ ...from, along: 0 }, { x: to.x, y: to.y, z: to.z, along: length }] };
      },
      nearest: (p: Point) => Math.abs(p.x - LINE),
      near: (p: Point, r: number) => (Math.abs(p.x - LINE) <= r ? [7] : []),
    });
    const s = sources({ shutDoors, meshAt: (_m, x, y) => (Math.hypot(x - 20, y) <= 20 || (x >= 20 && x <= 80 && Math.abs(y) <= 15) ? [100] : []) });
    const near: DungeonOverride = { ...OVERRIDE, approach: { x: 60, y: 0, z: 100, why: "the far side" }, distance: "about 60 yards" };
    refuses(/up to \d+y from the entrance across the floor, past 60y: name a farther limit in the overrides/, near, s);
    const o: DungeonOverride = { ...OVERRIDE, approach: { x: 60, y: 0, z: 100, why: "the far side" }, anchorMax: { yards: 80, why: "the door is far" } };
    refuses(/the spots stand round the approach's gate \(60, 0, 100\), up to \d+y from the entrance trigger's centre, past the 40y the objective calls a few yards.*: name the distance/, o, s);
    const d = derive({ ...o, distance: "about 60 yards" }, s, HOMEBINDS);
    for (const p of d.scenario.partySpots!) expect(p.x).toBeGreaterThanOrEqual(LINE + 2);
    expect(d.dungeon.note).toContain("the staging spots stand instead round (60, 0, 100), on the walk in 10y or more before shut door 700, 60y from the entrance");
    expect(d.campaign.objective).toContain(", about 60 yards from the portal into the Test Vault");
  });

  test("another portal on a member's walk in: no spot stands where its walk into the door passes within 2y of one", () => {
    // Another wing's portal between the landing (20, 0) and the door (0, 0): with no navmesh the walk is the straight
    // line, and the nearest spots' lines pass through it.
    const OTHER = { id: 13, map: 571, x: 10, y: 3, z: 100.5, radius: 2, length: 0, width: 0, height: 0, orientation: 0 };
    const base = sources();
    const s = sources({ triggers: [...base.triggers, OTHER], teleports: [...base.teleports, { id: 13, map: 901, x: 0, y: 0, z: 0, o: 0 }] });
    const before = derive(OVERRIDE, sources(), HOMEBINDS).scenario.partySpots!;
    const d = derive(OVERRIDE, s, HOMEBINDS);
    const spots = d.scenario.partySpots!;
    expect(spots).toHaveLength(5);
    expect(spots).not.toEqual(before);
    // Every spot's straight walk to the door's centre keeps 2y off the other portal's sphere.
    for (const p of spots) {
      const t = Math.max(0, Math.min(1, ((OTHER.x - p.x) * -p.x + (OTHER.y - p.y) * -p.y) / (p.x * p.x + p.y * p.y)));
      expect(Math.hypot(p.x + (0 - p.x) * t - OTHER.x, p.y + (0 - p.y) * t - OTHER.y, p.z - OTHER.z)).toBeGreaterThan(OTHER.radius + 2);
    }
    // The spots kept are the ones that already stood clear, nearest the landing first; the rest are the next candidates.
    for (const p of before) {
      const t = Math.max(0, Math.min(1, ((OTHER.x - p.x) * -p.x + (OTHER.y - p.y) * -p.y) / (p.x * p.x + p.y * p.y)));
      const clear = Math.hypot(p.x * (1 - t) - OTHER.x, p.y * (1 - t) - OTHER.y, p.z - OTHER.z) > OTHER.radius + 2;
      expect(spots.some((q) => q.x === p.x && q.y === p.y)).toBe(clear);
    }
    expect(d.dungeon.note).toContain("passes within 2y of no other portal before it enters (infra/dungeons/portals.ts): the walk in from floor nearer the landing passes trigger 13, which leads elsewhere.");
    // A second trigger into the door's own landing is the same way in: it moves no spot.
    const same = sources({ triggers: [...base.triggers, OTHER], teleports: [...base.teleports, { id: 13, map: 900, x: 6, y: 1, z: 0, o: 0 }] });
    expect(derive({ ...OVERRIDE, entrance: { trigger: 10, why: "the test's door" } }, same, HOMEBINDS).scenario.partySpots).toEqual(before);
    // The overrides can accept the door as it is, and the note says why.
    const accepted = derive({ ...OVERRIDE, portals: "the test accepts it" }, s, HOMEBINDS);
    expect(accepted.scenario.partySpots).toEqual(before);
    expect(accepted.dungeon.note).toContain("clear of the other portals near it, by the overrides: the test accepts it.");
  });

  test("a DeriveError names the instance", () => {
    const run = () => derive(OVERRIDE, sources({ accessReqs: [{ access: 5, type: 0, id: 1, faction: 2, leaderOnly: 0 }] }), HOMEBINDS);
    expect(run).toThrow(DeriveError);
    expect(run).toThrow(/^test-vault \(map 900\): dungeon_access_requirements gates its normal mode \(achievement 1\)/);
  });
});

describe("below 80", () => {
  /** The test vault as a Burning Crusade instance: its end at 72, the finder's range 67-75. */
  const tbc = (over: Partial<Sources> = {}) => {
    const base = sources();
    return sources({
      maps: new Map([[900, { id: 900, name: "The Test Vault", instanceType: 1, expansion: 1 }]]),
      creatureLevel: (e) => (e === 502 ? 72 : 70),
      lfg: [{ id: 77, name: "The Test Vault", map: 900, difficulty: 0, minLevel: 67, maxLevel: 75, targetLevel: 70 }],
      access: base.access.map((a) => ({ ...a, minLevel: 55 })),
      ...over,
    });
  };

  test("the level is the highest staging level at most two above the end's, inside the finder's range", () => {
    expect([stagingLevel(20), stagingLevel(22), stagingLevel(27), stagingLevel(28), stagingLevel(56), stagingLevel(72), stagingLevel(83)]).toEqual([20, 24, 24, 30, 55, 70, 80]);
    expect(stagingLevel(10)).toBeNull();
    const d = derive(OVERRIDE, tbc(), HOMEBINDS);
    expect(d.dungeon.level).toBe(70);
    expect(d.campaign.start).toEqual({ staged: "test-vault-door", level: 70 });
    expect(d.campaign.party!.members.every((m) => m.spec === undefined)).toBe(true);
    expect(d.scenario.level).toBe(70);
    expect(d.dungeon.note).toContain("Staged at 70: the highest staging level");
    refuses(/the rule stages it at 70, outside LFGDungeons 77's 60-65/, OVERRIDE, tbc({ lfg: [{ id: 77, name: "V", map: 900, difficulty: 0, minLevel: 60, maxLevel: 65, targetLevel: 62 }] }));
    expect(derive({ ...OVERRIDE, level: { level: 65, why: "by hand" } }, tbc({ lfg: [{ id: 77, name: "V", map: 900, difficulty: 0, minLevel: 60, maxLevel: 65, targetLevel: 62 }] }), HOMEBINDS).dungeon.level).toBe(65);
    refuses(/its minimum level is 75, above the staged 70/, OVERRIDE, tbc({ access: [{ id: 5, map: 900, difficulty: 0, minLevel: 75, minAvgItemLevel: 0 }] }));
  });

  test("a wing: its encounters after the previous wing's last, its door the one landing where the finder puts its group", () => {
    const base = tbc();
    const s = tbc({
      triggers: [...base.triggers, { id: 12, map: 571, x: 0, y: 40, z: 101, radius: 5, length: 0, width: 0, height: 0, orientation: 0 }, { id: 13, map: 900, x: 200, y: 0, z: 0, radius: 5, length: 0, width: 0, height: 0, orientation: 0 }],
      teleports: [...base.teleports, { id: 12, map: 900, x: 200, y: 0, z: 0, o: 0 }, { id: 13, map: 571, x: 20, y: 10, z: 100, o: 0 }],
      credits: base.credits.map((c) => (c.entry === 1 ? { ...c, lastEncounterDungeon: 76 } : c)),
      lfg: [...base.lfg, { id: 76, name: "The Test Vault - Gate", map: 900, difficulty: 0, minLevel: 60, maxLevel: 75, targetLevel: 70 }],
      lfgEntrances: [{ id: 77, x: 5, y: 0, z: 0 }, { id: 76, x: 200, y: 0, z: 0 }],
    });
    const wing = derive({ ...OVERRIDE, lfg: 77, name: "The Test Vault Hall" }, s, HOMEBINDS);
    expect(wing.dungeon.entrance.trigger).toBe(10);
    expect(wing.dungeon.name).toBe("The Test Vault Hall");
    expect(wing.dungeon.bosses.map((b) => b.entry)).toEqual([502]);
    expect(wing.campaign.objective).toContain("clear the Test Vault Hall and defeat the Vault Lord");
    const gate = derive({ ...OVERRIDE, id: "test-gate", staged: "test-gate-door", lfg: 76 }, s, HOMEBINDS);
    expect([gate.dungeon.entrance.trigger, gate.dungeon.exit.trigger, gate.dungeon.end]).toEqual([12, 13, 501]);
    refuses(/2 triggers lead in \(10 on map 571, 12 on map 571\): name one in the overrides \(lfg_dungeon_template has no landing for LFGDungeons 77\)/, OVERRIDE, { ...s, credits: base.credits, lfgEntrances: [] });
    refuses(/name one in the overrides \(none lands where the finder puts LFGDungeons 77's group\)/, OVERRIDE, { ...s, credits: base.credits, lfgEntrances: [{ id: 77, x: 90, y: 90, z: 0 }] });
  });

  test("an anchor where no way out lands near the door, a clock longer than four hours, and the keys the leader carries", () => {
    const base = tbc();
    const far = tbc({ teleports: base.teleports.map((t) => (t.id === 10 ? { ...t, x: 500 } : t)) });
    refuses(/the nearest way out \(trigger 11\) is \d+y from where the door lands a party/, OVERRIDE, far);
    const o: DungeonOverride = { ...OVERRIDE, anchor: { x: 20, y: 0, z: 100, exit: 11, why: "the way out is the far door's" }, keys: [{ item: 9001, why: "the vault door asks it" }], hours: { hours: 6, why: "it is long" } };
    const d = derive(o, far, HOMEBINDS);
    expect(d.dungeon.exit.trigger).toBe(11);
    expect(d.scenario.partySpots![0]).toMatchObject({ x: 20, y: 0 });
    expect(d.scenario.keys).toEqual([9001]);
    expect(d.campaign.budget.episodeMs).toBe(21_600_000);
    expect(d.campaign.note).toContain("the leader carrying the Vault Key");
    expect(d.campaign.note).toContain("The clock is six hours where stockade@1's is four: it is long.");
    refuses(/key 9002 is not in item_template/, { ...o, keys: [{ item: 9002, why: "x" }] }, far);
  });

  test("a later version where the override names one, its why a sentence of the note", () => {
    expect(derive(OVERRIDE, tbc(), HOMEBINDS).campaign.version).toBe(1);
    const d = derive({ ...OVERRIDE, version: { version: 2, why: "test-vault@1's one attempt is spent" } }, tbc(), HOMEBINDS);
    expect(d.campaign.version).toBe(2);
    expect(d.campaign.note).toContain(" Version 2: test-vault@1's one attempt is spent. Not published:");
  });

  test("the distance to the portal where the override names one, a few yards where it does not", () => {
    const near = derive(OVERRIDE, tbc(), HOMEBINDS).campaign;
    expect(near.objective).toContain(", a few yards from the portal into the Test Vault at (0, 0, 101).");
    expect(near.note).toContain("the place, the portal's coordinates");
    const far = derive({ ...OVERRIDE, distance: "about 85 yards" }, tbc(), HOMEBINDS).campaign;
    for (const text of [far.objective, ...far.party!.members.map((m) => m.objective)]) expect(text).toContain(", about 85 yards from the portal into the Test Vault at (0, 0, 101).");
    expect(far.note).toContain("the place, the distance to the portal, the portal's coordinates");
  });

  const refuses = (why: RegExp, o: DungeonOverride, s: Sources) => expect(() => derive(o, s, HOMEBINDS)).toThrow(why);
});

describe("the committed output is the generator's", () => {
  test("the two indexes list every override, in its order", () => {
    expect(readFileSync(join(ROOT, "runner", "dungeons", "generated.ts"), "utf8")).toBe(registryIndex(OVERRIDES.map((o) => o.id)));
    expect(readFileSync(join(ROOT, "infra", "fixtures", "dungeon-scenarios.ts"), "utf8")).toBe(scenarioIndex(OVERRIDES.map((o) => o.staged)));
  });

  for (const o of OVERRIDES) {
    test(`${o.id}: registered on its map and scenario, its campaign the template's on the registry's facts`, () => {
      const d = dungeonById(o.id)!;
      expect({ map: d.map, staged: d.staged, staged_level: STAGING_LEVELS.includes(d.level) }).toEqual({ map: o.map, staged: o.staged, staged_level: true });
      const scenario = SCENARIOS[o.staged as keyof typeof SCENARIOS] as Scenario;
      expect(scenario.partySpots).toHaveLength(d.kind === "raid" ? 10 : 5);
      // The version the override names is the one the generator writes; an earlier one stays as it was written.
      const def = checkedIn(`${o.id}@${o.version?.version ?? 1}`);
      expect(campaignDefinitionSchema.safeParse(def).success).toBe(true);
      const group = d.kind === "raid" ? "raid" : "party";
      const text = renderText(group, group === "raid" ? RAID10_MEMBERS : d.level === 80 ? PARTY80_MEMBERS : PARTY_MEMBERS, {
        dungeon: d.name,
        boss: d.bosses.find((b) => b.entry === d.end)!.name,
        portal: d.entrance,
        place: o.place,
        from: o.from,
        ...(o.distance ? { distance: o.distance } : {}),
        level: d.level,
      });
      expect({ question: def.question, objective: def.objective, members: def.party!.members.map((m) => m.objective) }).toEqual({ question: text.question, objective: text.objective, members: text.members });
      // The keys the overrides name are the scenario's, the leader's to carry in.
      expect({ id: o.id, keys: scenario.keys ?? [] }).toEqual({ id: o.id, keys: (o.keys ?? []).map((k) => k.item) });
      expect({ end: def.end, start: def.start, attempts: def.maxAttemptsPerCell, budget: def.budget, arms: def.arms.map((a) => [a.id, a.agents]) }).toEqual({
        end: [{ kill: { entry: d.end } }],
        start: { staged: o.staged, level: d.level },
        attempts: 1,
        budget: { episodeMs: (o.hours?.hours ?? 4) * 3_600_000, idleMs: 1_200_000, noXpMs: null, maxToolCalls: group === "raid" ? 16_000 : 8000 },
        arms: [["one-agent", 1]],
      });
    });
  }
});
