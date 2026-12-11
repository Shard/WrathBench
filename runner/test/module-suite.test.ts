/**
 * Module suites as data: every checked-in suite parses, is named for what it
 * holds and agrees with the definitions it names; and the schema refuses what
 * a suite may not say.
 */

import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { MODULE_SUITES_DIR, parseModuleSuite, readModuleSuite, suiteIssues, suiteRef, type ModuleSuite } from "../src/module-suite";
import { checkedIn, definition } from "./fixtures/campaigns";

const SCENARIO = {
  id: "climb-a",
  definition: "probe@1",
  cell: "a",
  split: "climb",
  family: "climb",
  score: { limitMs: 1_800_000, progress: { kind: "level", from: 1, to: 3 } },
  bounds: { map: 0, areas: [12] },
  needs: ["combat"],
};
const SUITE = { id: "t", version: 1, note: "n", scenarios: [SCENARIO] };

function refused(over: Record<string, unknown>, scenario: Record<string, unknown> = {}): string {
  const r = parseModuleSuite({ ...SUITE, ...over, scenarios: (over["scenarios"] as unknown[]) ?? [{ ...SCENARIO, ...scenario }] });
  expect("error" in r).toBe(true);
  return (r as { error: string }).error;
}

describe("the checked-in suites", () => {
  const files = readdirSync(MODULE_SUITES_DIR).filter((f) => f.endsWith(".json"));

  test("there are some, each named for what it holds and agreeing with its definitions", () => {
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const r = readModuleSuite(f.replace(/\.json$/, ""));
      if ("error" in r) throw new Error(`${f}: ${r.error}`);
      expect(`${suiteRef(r.suite)}.json`).toBe(f);
      expect(suiteIssues(r.suite, (ref) => checkedIn(ref))).toEqual([]);
    }
  });

  test("ml@1 is scenario-climb@1's four cells, all on the climb split", () => {
    const r = readModuleSuite("ml@1") as { suite: ModuleSuite };
    expect(r.suite.scenarios.map((s) => `${s.definition}/${s.cell}/${s.split}`)).toEqual([
      "scenario-climb@1/human-paladin/climb",
      "scenario-climb@1/dwarf-hunter/climb",
      "scenario-climb@1/orc-warlock/climb",
      "scenario-climb@1/undead-priest/climb",
    ]);
  });
});

describe("the schema", () => {
  test("takes every shape a scenario may have: the progress kinds and both splits", () => {
    const scenarios = [
      SCENARIO,
      { ...SCENARIO, id: "walk", cell: "b", split: "heldout", family: "directed", score: { limitMs: 1_200_000, progress: { kind: "checkpoints", checkpoints: [{ event: "area", id: 131, progress: 1 / 3 }, { event: "taxi", progress: 0.5 }] } }, needs: ["movement"] },
      { ...SCENARIO, id: "elite", cell: "c", family: "elite", score: { limitMs: 1_200_000, progress: { kind: "none" } } },
      { ...SCENARIO, id: "grind", cell: "d", family: "grind", score: { limitMs: 1_500_000, progress: { kind: "level", from: 20, to: 21 } } },
    ];
    const r = parseModuleSuite({ ...SUITE, scenarios });
    expect("suite" in r).toBe(true);
  });

  test("refuses a duplicate id or (definition, cell), a bad ref, an unknown key, a backward level, checkpoints over 1", () => {
    expect(refused({ scenarios: [SCENARIO, SCENARIO] })).toContain("scenario climb-a is listed twice");
    expect(refused({ scenarios: [SCENARIO, { ...SCENARIO, id: "other" }] })).toContain("probe@1 cell a is already a scenario");
    expect(refused({}, { definition: "probe" })).toContain("not <id>@<version>");
    expect(refused({}, { extra: 1 })).toContain("Unrecognized key");
    expect(refused({}, { split: "test" })).toContain("split");
    expect(refused({}, { score: { limitMs: 1, progress: { kind: "level", from: 3, to: 3 } } })).toContain("to must be above from");
    expect(refused({}, { score: { limitMs: 1, progress: { kind: "checkpoints", checkpoints: [{ event: "quest", progress: 0.6 }, { event: "spell", progress: 0.6 }] } } })).toContain("sums to more than 1");
    expect(refused({}, { needs: ["Combat"] })).toContain("needs");
    expect(refused({}, { bounds: { map: 0, areas: [] } })).toContain("bounds");
  });

  test("suiteIssues: a missing definition or cell, and a limit that is not the clock", () => {
    const suite = (parseModuleSuite(SUITE) as { suite: ModuleSuite }).suite;
    const def = definition({ id: "probe", cells: [{ id: "a", race: 1, class: 1 }] });
    expect(suiteIssues(suite, () => undefined)).toEqual(["climb-a: no definition probe@1"]);
    expect(suiteIssues(suite, () => ({ ...def, budget: { ...def.budget, episodeMs: 1_800_000 } }))).toEqual([]);
    expect(suiteIssues(suite, () => ({ ...def, cells: [{ id: "z", race: 1, class: 1 }], budget: { ...def.budget, episodeMs: 60_000 } }))).toEqual([
      "climb-a: probe@1 has no cell a",
      "climb-a: limit 1800000 ms is not probe@1's clock of 60000 ms",
    ]);
  });
});
