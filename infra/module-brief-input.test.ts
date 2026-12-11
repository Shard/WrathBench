/**
 * A brief's results and evidence off the module ladder's table
 * (`module-brief-input.ts`): synthetic runs, invented names.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModuleSuite } from "../runner/src/module-suite";
import { moduleTable, type ModuleRun } from "../viewer/module-ladder";
import { briefMaterialOf, runDirIn } from "./module-brief-input";
import { tempDirs } from "./temp-dirs";

const tempDir = tempDirs();
const CHAMP = "champ@0123456789ab";

const scenario = (id: string, split: "climb" | "heldout"): ModuleSuite["scenarios"][number] => ({
  id,
  definition: "probe@1",
  cell: id,
  split,
  family: "climb",
  score: { limitMs: 1_800_000, progress: { kind: "level", from: 1, to: 3 } },
  bounds: { map: 0, areas: [1] },
  needs: ["combat"],
});

const SUITE: ModuleSuite = { id: "tsuite", version: 1, note: "test", scenarios: [scenario("climb-a", "climb"), scenario("held-b", "heldout")] };

const run = (runId: string, scen: string, arm: ModuleRun["arm"], subject: string, fraction: number): ModuleRun => ({
  runId,
  scenario: scen,
  arm,
  module: arm === "control" ? null : CHAMP,
  subject,
  image: "img",
  staging: null,
  passed: false,
  endMs: null,
  fraction,
});

describe("a brief's material", () => {
  test("every cell of both splits, and the champion's worst runs on each scenario read off their directories", () => {
    const runs = [
      run("r1", "climb-a", "seeded", "subj", 1.2),
      run("r2", "climb-a", "seeded", "subj", 2.0),
      run("r3", "climb-a", "seeded", "subj", 1.0),
      run("r4", "climb-a", "control", "subj", 1.5),
      run("r5", "climb-a", "alone", "module-alone", 1.1),
      run("r6", "held-b", "seeded", "subj", 1.4),
    ];
    const table = moduleTable(SUITE, runs);
    const runsDir = tempDir("wrathbench-brief-input-");
    for (const id of ["r1", "r3", "r6"]) {
      mkdirSync(join(runsDir, id), { recursive: true });
      writeFileSync(join(runsDir, id, "meta.json"), JSON.stringify({ config: { runId: id }, termination: { reason: "clock" } }));
    }
    // r2 is archived; it is not among the worst two anyway.
    const m = briefMaterialOf(table, CHAMP, runDirIn(runsDir), { worst: 2 });
    expect(m.results.map((r) => [r.scenario, r.arm, r.n])).toEqual([
      ["climb-a", "champion", 3],
      ["climb-a", "control", 1],
      ["climb-a", "alone", 1],
      ["held-b", "champion", 1],
    ]);
    expect(m.evidence.map((e) => [e.scenario, e.runId, e.termination])).toEqual([
      ["climb-a", "r3", "clock"],
      ["climb-a", "r1", "clock"],
      ["held-b", "r6", "clock"],
    ]);
    expect(m.evidence[0]!.score).toBe(0);
  });
});
