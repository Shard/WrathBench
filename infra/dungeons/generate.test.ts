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
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { campaignDefinitionSchema } from "../../runner/src/campaign-def";
import { dungeonById, routeOf } from "../../runner/src/dungeons";
import { checkedIn } from "../../runner/test/fixtures/campaigns";
import { SCENARIOS, type Scenario } from "../fixtures/scenarios";
import { DeriveError, derive } from "./derive";
import { registryIndex, scenarioIndex } from "./generate";
import { insideTrigger } from "./geometry";
import { HOMEBIND, OVERRIDES, type DungeonOverride } from "./overrides";
import type { Sources } from "./sources";
import { parseDump } from "./sql";
import { PARTY80_MEMBERS, RAID10_MEMBERS, renderText } from "./template";
import { applyStatement, statementsOf, whereOf } from "./updates";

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
    creatureName: (e) => ({ 501: "Gatekeeper", 502: "The Vault Lord" })[e] ?? null,
    creatureRank: () => 1,
    areaAt: () => 4000,
    zoneOf: () => 65,
    meshAt: (_map, x, y) => (Math.hypot(x - 20, y) <= 20 ? [100] : []),
    ...over,
  };
}
const OVERRIDE: DungeonOverride = { id: "test-vault", map: 900, staged: "test-vault-door", place: "in the test fields", from: "the test fields" };

describe("the derivation", () => {
  test("an instance in full: the door, the way out, the encounters in signed order by their credited creatures, five spots on the floor round the landing", () => {
    const d = derive(OVERRIDE, sources(), HOMEBIND);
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
    const d = derive({ ...OVERRIDE, credit: [{ encounter: 3, entry: 503, why: "it dies" }], optional: [{ entry: 501, why: "off the route" }], extra: [{ entry: 504, before: 502, why: "a side boss" }] }, sources({ creatureName: (e) => ({ 501: "Gatekeeper", 502: "The Vault Lord", 503: "Herald", 504: "Pet" })[e] ?? null }), HOMEBIND);
    expect(d.dungeon.bosses).toEqual([{ entry: 501, name: "Gatekeeper", optional: true }, { entry: 503, name: "Herald" }, { entry: 504, name: "Pet", optional: true }, { entry: 502, name: "The Vault Lord" }]);
    expect(routeOf(d.dungeon)).toEqual([503, 502]);
    expect(d.flags).toEqual([]);
  });

  const refuses = (why: RegExp, o: DungeonOverride, s: Sources) => expect(() => derive(o, s, HOMEBIND)).toThrow(why);

  test("refuses to pick among several doors, and a door the overrides name that is none", () => {
    const two = sources();
    const s = { ...two, triggers: [...two.triggers, { id: 12, map: 571, x: 50, y: 50, z: 100, radius: 5, length: 0, width: 0, height: 0, orientation: 0 }], teleports: [...two.teleports, { id: 12, map: 900, x: 0, y: 0, z: 0, o: 0 }] };
    refuses(/2 triggers lead in \(10 on map 571, 12 on map 571\): name one in the overrides/, OVERRIDE, s);
    expect(derive({ ...OVERRIDE, entrance: { trigger: 10, why: "lower" } }, s, HOMEBIND).dungeon.entrance.trigger).toBe(10);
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
    const d = derive(OVERRIDE, sources({ meshAt: (_m, x, y) => (Math.hypot(x, y) <= 30 ? [100] : []) }), HOMEBIND);
    for (const p of d.scenario.partySpots!) expect(Math.hypot(p.x, p.y, p.z - 101)).toBeGreaterThan(7);
  });

  test("a DeriveError names the instance", () => {
    const run = () => derive(OVERRIDE, sources({ accessReqs: [{ access: 5, type: 0, id: 1, faction: 2, leaderOnly: 0 }] }), HOMEBIND);
    expect(run).toThrow(DeriveError);
    expect(run).toThrow(/^test-vault \(map 900\): dungeon_access_requirements gates its normal mode \(achievement 1\)/);
  });
});

describe("the committed output is the generator's", () => {
  test("the two indexes list every override, in its order", () => {
    expect(readFileSync(join(ROOT, "runner", "dungeons", "generated.ts"), "utf8")).toBe(registryIndex(OVERRIDES.map((o) => o.id)));
    expect(readFileSync(join(ROOT, "infra", "fixtures", "dungeon-scenarios.ts"), "utf8")).toBe(scenarioIndex(OVERRIDES.map((o) => o.staged)));
  });

  for (const o of OVERRIDES) {
    test(`${o.id}: registered on its map and scenario, its campaign the template's on the registry's facts`, () => {
      const d = dungeonById(o.id)!;
      expect({ map: d.map, staged: d.staged, level: d.level }).toEqual({ map: o.map, staged: o.staged, level: 80 });
      const scenario = SCENARIOS[o.staged as keyof typeof SCENARIOS] as Scenario;
      expect(scenario.partySpots).toHaveLength(d.kind === "raid" ? 10 : 5);
      const def = checkedIn(`${o.id}@1`);
      expect(campaignDefinitionSchema.safeParse(def).success).toBe(true);
      const group = d.kind === "raid" ? "raid" : "party";
      const text = renderText(group, group === "raid" ? RAID10_MEMBERS : PARTY80_MEMBERS, {
        dungeon: d.name,
        boss: d.bosses.find((b) => b.entry === d.end)!.name,
        portal: d.entrance,
        place: o.place,
        from: o.from,
        level: d.level,
      });
      expect({ question: def.question, objective: def.objective, members: def.party!.members.map((m) => m.objective) }).toEqual({ question: text.question, objective: text.objective, members: text.members });
      expect({ end: def.end, start: def.start, attempts: def.maxAttemptsPerCell, budget: def.budget, arms: def.arms.map((a) => [a.id, a.agents]) }).toEqual({
        end: [{ kill: { entry: d.end } }],
        start: { staged: o.staged, level: 80 },
        attempts: 1,
        budget: { episodeMs: 14_400_000, idleMs: 1_200_000, noXpMs: null, maxToolCalls: group === "raid" ? 16_000 : 8000 },
        arms: [["one-agent", 1]],
      });
    });
  }
});
