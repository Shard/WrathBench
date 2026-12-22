/**
 * The module research loop (`module-research-plan.ts`, `module-research.ts`):
 * each transition a candidate takes, each budget cap, the switch turned off
 * with a candidate in flight, the proposer's lane, and a pass's writes into a
 * store and a data directory of the test's own. Synthetic suite, modules and
 * runs throughout; nothing here reads a real run or reaches a cluster.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { parseFleet, type FleetConfig } from "./run-fleet-config";
import { credentialGate, SlotBook, credentialKey, driverKey } from "./run-fleet-credentials";
import { applyResearch, namesCredential, proposerPlace, researchPass, type ResearchIO } from "./module-research";
import {
  COLLECTED_FILE,
  LAUNCH_FILE,
  moduleResearchCaps,
  planModuleResearch,
  minComparable,
  PROPOSAL_LOST_GRACE_MS,
  PROPOSAL_MAX_AGE_MS,
  PROPOSER_ACTIVE_DEADLINE_MS,
  readProposals,
  recordDir,
  researchTickRead,
  type ModuleFacts,
  type ProposalState,
  type ResearchSnapshot,
} from "./module-research-plan";
import { planTick } from "./run-fleet-plan";
import type { Pod } from "./k8s-client";
import { tempDirs } from "./temp-dirs";
import { ConfigStore } from "../runner/src/config-store";
import { titleIndexOf } from "../runner/src/module-checks";
import { seedHash } from "../runner/src/seed";
import { usageOfLine, writeUsage } from "../runner/src/module-propose";
import { campaignWork, type ProbeRun } from "../runner/src/campaigns";
import { DEFAULT_MODULE_RESEARCH, type ModuleResearchPolicy } from "../runner/src/models";
import { moduleSuiteRowSchema, withModuleStatuses, type ModuleDef, type ModuleSuiteRow, type SuiteReader } from "../runner/src/module-store";
import type { ModuleSuite } from "../runner/src/module-suite";
import type { RunFact } from "../runner/src/run-fact";
import { moduleTable, type ModuleRun } from "../viewer/module-ladder";
import { defsBlock, definition } from "../runner/test/fixtures/campaigns";
import { moduleDoc } from "../runner/test/fixtures/module-store";
import { PLAY_MAIN, WAIT_LIB } from "../runner/test/fixtures/seed-modules";
import { planOf, snapshotOf } from "./fixtures/tick";
import { countedFact } from "../runner/test/fixtures/counted-fact";

const tempDir = tempDirs();

const NOW = Date.UTC(2030, 2, 14, 12);
const FILES = { "main.ts": PLAY_MAIN, "lib/wait.ts": WAIT_LIB };
const P = moduleDoc("starter", FILES, { entry: { routine: "play" } });
const C = moduleDoc("starter", { ...FILES, "main.ts": PLAY_MAIN.replace("1000", "1500") }, { entry: { routine: "play" }, parent: P.hash });
const refOf = (m: { id: string; hash: string }): string => `${m.id}@${m.hash.slice(0, 12)}`;
const PR = refOf(P);
const CR = refOf(C);

const IMAGE = "registry.example/wb/runner:v1-t1";
const CELLS = ["a", "b", "c", "d"] as const;
const CLIMB = definition({
  id: "climb",
  cells: CELLS.map((id, i) => ({ id, race: 1 + i, class: 1 })),
  arms: [
    { id: "control", image: IMAGE },
    { id: "seeded", image: IMAGE, seed: "assigned" },
    { id: "alone", image: IMAGE, seed: "assigned" },
  ],
  resume: false,
  maxAttemptsPerCell: 6,
});

/** a, b climb; c, d held out; b and c directed (the model share's scenarios). */
const SUITE: ModuleSuite = {
  id: "ml",
  version: 1,
  note: "a fixture suite",
  scenarios: CELLS.map((cell) => ({
    id: `s-${cell}`,
    definition: "climb@1",
    cell,
    split: cell === "a" || cell === "b" ? ("climb" as const) : ("heldout" as const),
    family: cell === "b" || cell === "c" ? ("directed" as const) : ("climb" as const),
    score: { limitMs: CLIMB.budget.episodeMs!, progress: { kind: "level" as const, from: 1, to: 3 } },
    bounds: { map: 0, areas: [12] },
    needs: ["combat"],
  })),
};
const readSuite: SuiteReader = (r) => (r === "ml@1" ? { suite: SUITE } : { error: `no suite ${r}` });

const ROSTER = {
  qwen: { tier: "t1", model: "z-ai/glm-5.2:free", campaignOnly: true },
  flash: { tier: "t1", model: "z-ai/glm-5.1:free", campaignOnly: true },
  alone: { model: "module-alone", driver: "module", tier: "t1" },
};

function rowWith(status: string, over: Partial<ModuleSuiteRow> = {}): ModuleSuiteRow {
  return moduleSuiteRowSchema.parse({
    version: 1,
    enabled: true,
    subjects: [
      { model: "qwen", runsPerCell: 2, arms: ["control", "seeded"] },
      { model: "flash", runsPerCell: 2, arms: ["control", "seeded"] },
    ],
    alone: { model: "alone", runsPerCell: 2, arms: ["alone"] },
    modules: [
      { ref: PR, status: "promoted", addedAt: 1 },
      ...(status === "none" ? [] : [{ ref: CR, status, addedAt: 2 }]),
    ],
    champion: PR,
    ...over,
  });
}

function fleetOf(row: ModuleSuiteRow, policy: Record<string, unknown> = {}, extra: readonly ModuleDef[] = []): FleetConfig {
  const f = parseFleet(
    {
      accounts: { pool: ["RUNNER1", "RUNNER2", "RUNNER3"] },
      credentials: { "or-free": { provider: "openrouter", secretEnv: "OPENROUTER_KEY", slots: 8, billing: "free", enabled: true } },
      roster: ROSTER,
      queue: [],
      policy: { runPods: "probes", ...policy },
      "campaign-defs": defsBlock(CLIMB),
      "module-defs": Object.fromEntries([P, C, ...extra].map((m) => [refOf(m), m])),
      "module-suites": { ml: row },
    },
    { env: {}, readSuite },
  );
  expect(f.campaignRefusals).toEqual([]);
  return f;
}

/** Runs: what the table scores and what the square tally counts, one list. */
class Played {
  runs: ModuleRun[] = [];
  probes: ProbeRun[] = [];
  private n = 0;
  /** `fractions`: each run's end level, 1 to 3; its score is a quarter of the levels gained. */
  play(arm: "control" | "seeded" | "alone", module: string | null, subject: string, cells: readonly string[], fractions: readonly number[]): this {
    for (const cell of cells) {
      for (const f of fractions) {
        const runId = `run-${++this.n}`;
        this.runs.push({ runId, scenario: `s-${cell}`, arm, module, subject, image: "img", staging: null, passed: false, endMs: null, fraction: f });
        this.probes.push({ campaign: "climb", version: 1, cell, ref: subject, arm, counted: true, live: false, ...(module !== null ? { seed: module } : {}) });
      }
    }
    return this;
  }
}

/** The champion measured whole, the control too: what a suite has before any candidate. */
function baseline(): Played {
  return new Played()
    .play("control", null, "qwen", CELLS, [1.2, 1.4])
    .play("control", null, "flash", CELLS, [1.2, 1.4])
    .play("seeded", PR, "qwen", CELLS, [1.6, 1.8])
    .play("seeded", PR, "flash", CELLS, [1.6, 1.8])
    .play("alone", PR, "alone", CELLS, [1.2, 1.3]);
}

function snapOf(o: { row: ModuleSuiteRow; played: Played; policy?: Partial<ModuleResearchPolicy>; proposals?: ProposalState[]; pods?: Map<number, { state: "live" | "ended"; name: string }>; manual?: boolean; proposer?: ResearchSnapshot["proposer"]; launchWhy?: string | null; extra?: readonly ModuleDef[] }): ResearchSnapshot {
  const fleet = fleetOf(o.row, {}, o.extra ?? []);
  return {
    now: NOW,
    policy: { ...DEFAULT_MODULE_RESEARCH, enabled: true, suite: "ml", proposer: "fable", ...o.policy },
    ...(o.manual === true ? { manual: true } : {}),
    suite: { ref: "ml@1", row: o.row },
    campaigns: fleet.campaigns.filter((c) => c.suite === "ml@1"),
    catalog: Object.keys(ROSTER),
    probeRuns: o.played.probes,
    table: moduleTable(SUITE, o.played.runs),
    modules: new Map([
      [PR, { checksPassed: true, withinCaps: true, parent: null, proposed: false }],
      [CR, { checksPassed: true, withinCaps: true, parent: PR, proposed: true }],
    ]),
    proposals: o.proposals ?? [],
    ...(o.pods !== undefined ? { pods: o.pods } : {}),
    proposer: o.proposer ?? { ok: true, credential: "claude-1" },
    launchWhy: o.launchWhy ?? null,
    nextN: 7,
  };
}

const statusOf = (plan: ReturnType<typeof planModuleResearch>) => plan.steps.find((s) => s.kind === "status");

describe("screening: the primary subject on the climb split, two runs a square", () => {
  test("waits while a square it reads still owes a run or has one live", () => {
    const owed = snapOf({ row: rowWith("screening"), played: baseline().play("seeded", CR, "qwen", ["a", "b"], [1.9]) });
    const plan = planModuleResearch(owed);
    expect(statusOf(plan)).toBeUndefined();
    expect(plan.waiting[0]).toMatchObject({ ref: CR, status: "screening", why: expect.stringContaining(`/${CR} for qwen (1/2)`) });
    const played = baseline().play("seeded", CR, "qwen", ["a", "b"], [1.9, 1.9]);
    played.probes.push({ campaign: "climb", version: 1, cell: "a", ref: "qwen", arm: "seeded", seed: CR, counted: false, live: true });
    expect(statusOf(planModuleResearch(snapOf({ row: rowWith("screening"), played })))).toBeUndefined();
  });

  test("at or above its parent on the climb split goes on to validation; below is rejected; each with the figure", () => {
    const up = planModuleResearch(snapOf({ row: rowWith("screening"), played: baseline().play("seeded", CR, "qwen", ["a", "b"], [1.9, 2.1]) }));
    expect(statusOf(up)).toMatchObject({ kind: "status", suite: "ml@1", changes: [{ ref: CR, status: "validating", reason: expect.stringMatching(/^screening: δ̄ \+0\.\d+.* against the champion starter@\w+ on the climb split, qwen, at or above 0$/) }] });
    const down = planModuleResearch(snapOf({ row: rowWith("screening"), played: baseline().play("seeded", CR, "qwen", ["a", "b"], [1.1, 1.2]) }));
    expect(statusOf(down)).toMatchObject({ changes: [{ ref: CR, status: "rejected", reason: expect.stringContaining("below 0") }] });
  });

  test("a screen that cannot be read with every square settled is held, never left waiting", () => {
    // Its squares out of launches with nothing counted: settled, and nothing to read.
    const played = baseline();
    for (const cell of ["a", "b"]) for (let i = 0; i < 6; i++) played.probes.push({ campaign: "climb", version: 1, cell, ref: "qwen", arm: "seeded", seed: CR, counted: false, live: false });
    const plan = planModuleResearch(snapOf({ row: rowWith("screening"), played }));
    expect(statusOf(plan)).toMatchObject({ changes: [{ ref: CR, status: "held", reason: expect.stringContaining("with every square settled") }] });
  });
});

describe("validation: every square, then the six rules", () => {
  /** The candidate measured whole: `qwen` and `flash` seeded at `seeded`, alone at `alone`. */
  const validated = (seeded: number[], alone: number[], hosted = seeded): Played =>
    baseline().play("seeded", CR, "qwen", CELLS, seeded).play("seeded", CR, "flash", CELLS, hosted).play("alone", CR, "alone", CELLS, alone);

  test("waits while any of its or its parent's squares is open", () => {
    const plan = planModuleResearch(snapOf({ row: rowWith("validating"), played: baseline().play("seeded", CR, "qwen", CELLS, [2.4, 2.6]) }));
    expect(statusOf(plan)).toBeUndefined();
    expect(plan.waiting[0]?.why).toContain("for flash");
  });

  test("all six rules: promoted, the champion moved, the old one retired", () => {
    const plan = planModuleResearch(snapOf({ row: rowWith("validating"), played: validated([2.4, 2.6], [1.2, 1.3]) }));
    const s = statusOf(plan);
    expect(s).toMatchObject({ champion: CR, changes: [{ ref: CR, status: "promoted" }, { ref: PR, status: "retired", reason: `replaced as champion by ${CR}` }] });
    if (s?.kind === "status") expect(s.changes[0]!.reason).toStartWith("validation: promote: 1 pass, 2 pass, 3 pass, 4 pass, 5 pass, 6 pass");
  });

  test("rules 1–3 hold and the model share shrinks: held, it plays by itself", () => {
    const plan = planModuleResearch(snapOf({ row: rowWith("validating"), played: validated([2.4, 2.6], [2.4, 2.6]) }));
    expect(statusOf(plan)).toMatchObject({ changes: [{ ref: CR, status: "held", reason: expect.stringContaining("plays by itself") }] });
    expect(statusOf(plan)).not.toHaveProperty("champion");
  });

  test("worse than its parent: rejected, with the rules that failed", () => {
    const plan = planModuleResearch(snapOf({ row: rowWith("validating"), played: validated([1.2, 1.3], [1.2, 1.3]) }));
    expect(statusOf(plan)).toMatchObject({ changes: [{ ref: CR, status: "rejected", reason: expect.stringContaining("rule 1 (climb improvement, primary subject)") }] });
  });

  test("a rule its manifest cannot answer is held as undecided once nothing more is coming", () => {
    const s = snapOf({ row: rowWith("validating"), played: validated([2.4, 2.6], [1.2, 1.3]) });
    const plan = planModuleResearch({ ...s, modules: new Map([...s.modules, [CR, { checksPassed: null, withinCaps: true, parent: PR, proposed: true }]]) });
    expect(statusOf(plan)).toMatchObject({ changes: [{ ref: CR, status: "held", reason: expect.stringContaining("undecided with every square settled") }] });
  });

  /**
   * `passes` passes over the same runs, each pass's statuses written onto the
   * row as the registry writes them: the row after each pass, and how many
   * times each module's square scope changed (screening's, or every square).
   */
  function passes(row0: ModuleSuiteRow, played: Played, extra: readonly ModuleDef[], facts: Map<string, ModuleFacts>, n: number, policy: Partial<ModuleResearchPolicy> = {}) {
    let row = row0;
    const rows: ModuleSuiteRow[] = [];
    const scopeChanges = new Map<string, number>();
    const scope = (r: ModuleSuiteRow, ref: string): string => ((s) => (s === "screening" ? "screen" : s === "validating" || s === "promoted" || r.champion === ref ? "full" : "none"))(r.modules.find((m) => m.ref === ref)?.status);
    for (let i = 0; i < n; i++) {
      const plan = planModuleResearch({ ...snapOf({ row, played, extra, policy }), modules: facts });
      const st = plan.steps.find((x) => x.kind === "status");
      if (st?.kind === "status") {
        const next = withModuleStatuses(row, st.changes, { ...(st.champion !== undefined ? { champion: st.champion } : {}), now: 10 + i });
        if (!next.ok) throw new Error(next.reason);
        const after = moduleSuiteRowSchema.parse(next.row);
        for (const m of after.modules) {
          const a = scope(row, m.ref);
          const b = scope(after, m.ref);
          if (a !== "none" && b !== "none" && a !== b) scopeChanges.set(m.ref, (scopeChanges.get(m.ref) ?? 0) + 1);
        }
        row = after;
      }
      rows.push(row);
    }
    return { row, rows, scopeChanges };
  }
  const facts = (...more: [string, ModuleFacts][]): Map<string, ModuleFacts> =>
    new Map([[PR, { checksPassed: true, withinCaps: true, parent: null, proposed: false }], [CR, { checksPassed: true, withinCaps: true, parent: PR, proposed: true }], ...more]);

  test("a candidate made from a champion since replaced is screened again, once, in place, then decided: it never bounces between stages", () => {
    // The champion moved to D after C was made from P.
    const D = moduleDoc("starter", { ...FILES, "main.ts": PLAY_MAIN.replace("1000", "1700") }, { entry: { routine: "play" }, parent: P.hash });
    const DR = refOf(D);
    const row = rowWith("validating", { champion: DR, modules: [{ ref: PR, status: "retired", addedAt: 1 }, { ref: DR, status: "promoted", addedAt: 3 }, { ref: CR, status: "validating", addedAt: 2 }] } as Partial<ModuleSuiteRow>);
    const played = validated([2.4, 2.6], [1.2, 1.3]).play("seeded", DR, "qwen", CELLS, [1.6, 1.8]).play("seeded", DR, "flash", CELLS, [1.6, 1.8]).play("alone", DR, "alone", CELLS, [1.2, 1.3]);
    const r = passes(row, played, [D], facts([DR, { checksPassed: true, withinCaps: true, parent: PR, proposed: false }]), 5);
    // Pass 1: screened in place against D, recorded; pass 2: validated against D and promoted over it; then nothing moves.
    expect(r.rows[0]!.modules.find((m) => m.ref === CR)).toMatchObject({ status: "validating", against: DR, reason: expect.stringContaining(`re-screened (its screen was against ${PR})`) });
    expect(r.row.champion).toBe(CR);
    expect(r.row.modules.map((m) => [m.ref, m.status])).toEqual([
      [PR, "retired"],
      [DR, "retired"],
      [CR, "promoted"],
    ]);
    expect(r.rows.slice(2)).toEqual([r.row, r.row, r.row]);
    expect(r.scopeChanges.get(CR) ?? 0).toBe(0);
  });

  test("two promoted in one pass: the first is champion; the second is screened against it next pass and decided, never bouncing", () => {
    const E = moduleDoc("starter", { ...FILES, "main.ts": PLAY_MAIN.replace("1000", "1800") }, { entry: { routine: "play" }, parent: P.hash });
    const ER = refOf(E);
    const row = rowWith("validating", { modules: [{ ref: PR, status: "promoted", addedAt: 1 }, { ref: CR, status: "validating", addedAt: 2 }, { ref: ER, status: "validating", addedAt: 3 }] } as Partial<ModuleSuiteRow>);
    const played = validated([2.4, 2.6], [1.2, 1.3]).play("seeded", ER, "qwen", CELLS, [2.4, 2.6]).play("seeded", ER, "flash", CELLS, [2.4, 2.6]).play("alone", ER, "alone", CELLS, [1.2, 1.3]);
    const r = passes(row, played, [E], facts([ER, { checksPassed: true, withinCaps: true, parent: PR, proposed: true }]), 6);
    expect(r.rows[0]!.champion).toBe(CR);
    expect(r.rows[0]!.modules.find((m) => m.ref === ER)?.status).toBe("validating");
    // No better than C on the climb: rejected against C, its scope never moved.
    expect(r.row.modules.find((m) => m.ref === ER)).toMatchObject({ status: "rejected", against: CR });
    expect(r.rows.at(-1)).toEqual(r.rows.at(-2));
    expect(r.scopeChanges.get(ER) ?? 0).toBe(0);
  });

  test("a module the loop did not make is the operator's: measured as its status says, never decided, the champion untouched", () => {
    const r = passes(rowWith("validating"), validated([2.4, 2.6], [1.2, 1.3]), [], facts([CR, { checksPassed: true, withinCaps: true, parent: PR, proposed: false }]), 3);
    expect(r.row).toEqual(rowWith("validating"));
  });

  test("with approve operator, promotion waits for the operator: the verdict and how to act on it, no champion moved", () => {
    const r = passes(rowWith("validating"), validated([2.4, 2.6], [1.2, 1.3]), [], facts(), 3, { approve: "operator" });
    expect(r.row.champion).toBe(PR);
    expect(r.row.modules.find((m) => m.ref === PR)?.status).toBe("promoted");
    expect(r.row.modules.find((m) => m.ref === CR)).toMatchObject({ status: "held", reason: expect.stringMatching(/^validation: promote: .*waits for the operator to make it the champion: bun wb modules assign ml starter@\w+ --champion --yes$/) });
  });

  test("the model share is read on its minimum of directed scenarios too", () => {
    // No alone run of the candidate on c: one of two directed scenarios is comparable for rule 4.
    const played = baseline().play("seeded", CR, "qwen", CELLS, [2.4, 2.6]).play("seeded", CR, "flash", CELLS, [2.4, 2.6]).play("alone", CR, "alone", ["a", "b", "d"], [1.2, 1.3]);
    for (let i = 0; i < 6; i++) played.probes.push({ campaign: "climb", version: 1, cell: "c", ref: "alone", arm: "alone", seed: CR, counted: false, live: false });
    const plan = planModuleResearch(snapOf({ row: rowWith("validating"), played }));
    expect(statusOf(plan)).toMatchObject({ changes: [{ ref: CR, status: "held", reason: expect.stringContaining("comparable directed scenario(s)") }] });
  });

  test("too few comparable scenarios with every square settled: held with the count, never promoted on them", () => {
    // Held-out d has no candidate run for either subject (its squares ran out of launches): one of two held-out scenarios is comparable.
    const played = baseline()
      .play("seeded", CR, "qwen", ["a", "b", "c"], [2.4, 2.6])
      .play("seeded", CR, "flash", ["a", "b", "c"], [2.4, 2.6])
      .play("alone", CR, "alone", CELLS, [1.2, 1.3]);
    for (const ref of ["qwen", "flash"]) for (let i = 0; i < 6; i++) played.probes.push({ campaign: "climb", version: 1, cell: "d", ref, arm: "seeded", seed: CR, counted: false, live: false });
    const plan = planModuleResearch(snapOf({ row: rowWith("validating"), played }));
    expect(statusOf(plan)).toMatchObject({ changes: [{ ref: CR, status: "held", reason: expect.stringContaining("1 comparable heldout scenario(s) for qwen, under the minimum of 2 of 2") }] });
    expect(minComparable(14)).toBe(7);
    expect(minComparable(6)).toBe(3);
    expect(minComparable(1)).toBe(1);
  });

  test("a suite with one subject holds a validating candidate rather than reading a rule it cannot", () => {
    const row = rowWith("validating", { subjects: [{ model: "qwen", runsPerCell: 2, arms: ["control", "seeded"] }] } as Partial<ModuleSuiteRow>);
    expect(statusOf(planModuleResearch(snapOf({ row, played: validated([2.4, 2.6], [1.2, 1.3]) })))).toMatchObject({ changes: [{ ref: CR, status: "held", reason: expect.stringContaining("two subjects") }] });
  });
});

describe("proposals: collected, lost, and the next one", () => {
  const launch = (n: number, at = NOW - 60 * 60_000) => ({ n, suite: "ml@1", author: "fable", champion: PR, credential: "claude-1", startedAt: at, pod: `wb-proposer-${n}` });

  test("a verdict is collected; a pod that ended with none is lost after the grace, never while live or unknown", () => {
    const proposals: ProposalState[] = [
      { n: 1, launch: launch(1), hasResult: true, collected: null },
      { n: 2, launch: launch(2), hasResult: false, collected: null },
      { n: 3, launch: launch(3), hasResult: false, collected: null },
      { n: 4, launch: launch(4, NOW - PROPOSAL_LOST_GRACE_MS + 1000), hasResult: false, collected: null },
      { n: 5, launch: launch(5), hasResult: true, collected: { status: "screening", ref: CR, reason: null, costUsd: 3, at: NOW - 1000 } },
    ];
    const pods = new Map<number, { state: "live" | "ended"; name: string }>([
      [2, { state: "ended", name: "wb-proposer-2" }],
      [3, { state: "live", name: "wb-proposer-3" }],
      [5, { state: "ended", name: "wb-proposer-5" }],
    ]);
    const plan = planModuleResearch(snapOf({ row: rowWith("none"), played: baseline(), proposals, pods }));
    expect(plan.steps.filter((s) => s.kind !== "propose")).toEqual([
      { kind: "collect", n: 1, suite: "ml@1" },
      { kind: "lost", n: 2, why: "its pod wb-proposer-2 ended with no verdict", pod: "wb-proposer-2" },
      // A collected proposal's pod is deleted.
      { kind: "reap", n: 5, pod: "wb-proposer-5" },
    ]);
    // Pods not known here: nothing is called lost.
    expect(planModuleResearch(snapOf({ row: rowWith("none"), played: baseline(), proposals })).steps.some((s) => s.kind === "lost")).toBe(false);
  });

  test("a proposal past its age is lost and its pod deleted, live or Pending or not known: it never holds its slot for ever", () => {
    const old = { n: 1, launch: { ...launch(1, NOW - PROPOSAL_MAX_AGE_MS - 1000), pod: "name-a-file-claims" }, hasResult: false, collected: null };
    const listed = planModuleResearch(snapOf({ row: rowWith("none"), played: baseline(), proposals: [old], pods: new Map([[1, { state: "live" as const, name: "wb-proposer-1" }]]) }));
    expect(listed.steps[0]).toEqual({ kind: "lost", n: 1, pod: "wb-proposer-1", why: expect.stringContaining("past the") });
    // Pods not known here: lost all the same, and no pod is deleted by a name a file holds.
    const unknown = planModuleResearch(snapOf({ row: rowWith("none"), played: baseline(), proposals: [old] }));
    expect(unknown.steps[0]).toEqual({ kind: "lost", n: 1, why: expect.stringContaining("past the") });
    // Nor a lost one whose pod the list no longer names.
    const gone = planModuleResearch(snapOf({ row: rowWith("none"), played: baseline(), proposals: [{ ...old, launch: { ...old.launch, startedAt: NOW - 60 * 60_000 } }], pods: new Map() }));
    expect(gone.steps[0]).toEqual({ kind: "lost", n: 1, why: "its pod ended with no verdict" });
    // The pod's own deadline is under the fleet's age limit.
    expect(PROPOSER_ACTIVE_DEADLINE_MS).toBeLessThan(PROPOSAL_MAX_AGE_MS);
  });

  test("with the policy block deleted, a proposal in flight is still collected; nothing else is done", () => {
    const proposals: ProposalState[] = [{ n: 1, launch: launch(1), hasResult: true, collected: null }];
    const plan = planModuleResearch({ ...snapOf({ row: rowWith("screening"), played: baseline().play("seeded", CR, "qwen", ["a", "b"], [1.9, 2.1]), proposals }), blockAbsent: true });
    expect(plan.steps).toEqual([{ kind: "collect", n: 1, suite: "ml@1" }]);
    expect(plan.idle).toContain("no moduleResearch block");
  });

  test("with nothing in flight and the caps open, the next proposal varies the champion", () => {
    const plan = planModuleResearch(snapOf({ row: rowWith("none"), played: baseline() }));
    expect(plan.idle).toBeNull();
    expect(plan.steps).toEqual([{ kind: "propose", n: 7, suite: "ml@1", champion: PR, heldOutGate: null }]);
  });

  test("a promotion on this pass frees the slot it held, and the next proposal varies the new champion", () => {
    const played = baseline().play("seeded", CR, "qwen", CELLS, [2.4, 2.6]).play("seeded", CR, "flash", CELLS, [2.4, 2.6]).play("alone", CR, "alone", CELLS, [1.2, 1.3]);
    const plan = planModuleResearch(snapOf({ row: rowWith("validating"), played }));
    expect(plan.steps.at(-1)).toMatchObject({ kind: "propose", champion: CR });
  });

  test("each cap and condition holds the next proposal, with the first thing to fix", () => {
    const base = { row: rowWith("none"), played: baseline() };
    const idle = (o: Parameters<typeof snapOf>[0]): string | null => planModuleResearch(snapOf(o)).idle;
    expect(idle({ ...base, policy: { enabled: false } })).toBe("policy.moduleResearch.enabled is off");
    expect(idle({ ...base, policy: { proposer: null } })).toContain("names no roster entry");
    expect(idle({ ...base, row: rowWith("none", { enabled: false }) })).toContain("is disabled");
    const noChampion = snapOf(base);
    expect(planModuleResearch({ ...noChampion, suite: { ref: "ml@1", row: rowWith("none", { champion: null, modules: [] }) } }).idle).toContain("no champion");
    // In flight: an uncollected proposal, a screening candidate, one waiting for the operator.
    expect(idle({ ...base, proposals: [{ n: 1, launch: launch(1), hasResult: false, collected: null }] })).toContain("1 in flight (1 proposal(s)");
    expect(idle({ ...base, row: rowWith("screening"), played: baseline().play("seeded", CR, "qwen", ["a"], [1.9]) })).toContain("1 candidate(s) screening or validating");
    expect(idle({ ...base, row: rowWith("proposed") })).toContain("1 waiting for the operator");
    expect(idle({ ...base, row: rowWith("screening"), played: baseline().play("seeded", CR, "qwen", ["a"], [1.9]), policy: { inFlight: 2 } })).toBeNull();
    // The day's count, and the day's spend; yesterday's do not count.
    const done = (n: number, at: number, cost: number | null): ProposalState => ({ n, launch: launch(n, at), hasResult: true, collected: { status: "check-failed", ref: null, reason: "x", costUsd: cost, at } });
    const today = NOW - 60 * 60_000;
    const yesterday = NOW - 24 * 60 * 60_000;
    expect(idle({ ...base, proposals: [done(1, today, 1), done(2, today, 1), done(3, today, 1)] })).toContain("3 proposal(s) started today, at policy.moduleResearch.proposalsPerDay 3");
    expect(idle({ ...base, proposals: [done(1, yesterday, 1), done(2, yesterday, 1), done(3, yesterday, 1)] })).toBeNull();
    expect(idle({ ...base, proposals: [done(1, today, 12), done(2, today, 9)] })).toContain("$21.00 of proposals today, at policy.moduleResearch.proposerUsdPerDay $20");
    // A cost the CLI did not report counts nothing; the day's count still bounds it.
    expect(idle({ ...base, proposals: [done(1, today, null), done(2, today, null)] })).toBeNull();
    expect(idle({ ...base, policy: { proposalsPerDay: 0 } })).toContain("proposalsPerDay 0");
    // The lane, and where it would run.
    expect(idle({ ...base, proposer: { ok: false, why: "credential claude-1: at or over its scored usage threshold" } })).toBe("the proposer fable: credential claude-1: at or over its scored usage threshold");
    expect(idle({ ...base, launchWhy: "a proposer runs as a pod on the cluster, and there is none here" })).toContain("pod on the cluster");
    // A champion with no counted climb run has no brief to give.
    expect(idle({ ...base, played: new Played().play("control", null, "qwen", CELLS, [1.2]) })).toContain("no counted climb run");
  });

  test("by hand, a step proposes though the switch is off", () => {
    expect(planModuleResearch(snapOf({ row: rowWith("none"), played: baseline(), policy: { enabled: false }, manual: true })).steps.at(-1)).toMatchObject({ kind: "propose" });
  });
});

describe("the switch turned off mid-candidate", () => {
  test("no new proposal; a proposal in flight is still collected and a candidate's stage still decided", () => {
    const proposals: ProposalState[] = [{ n: 3, launch: { n: 3, suite: "ml@1", author: "fable", champion: PR, credential: "claude-1", startedAt: NOW - 3_600_000, pod: "p" }, hasResult: true, collected: null }];
    const plan = planModuleResearch(snapOf({ row: rowWith("screening"), played: baseline().play("seeded", CR, "qwen", ["a", "b"], [1.9, 2.1]), policy: { enabled: false }, proposals }));
    expect(plan.steps.map((s) => s.kind)).toEqual(["collect", "status"]);
    expect(plan.idle).toBe("policy.moduleResearch.enabled is off");
  });

  test("its squares are still owed and scheduled, and nothing drains: the switch is not the suite's", () => {
    const off = fleetOf(rowWith("screening"), { moduleResearch: { enabled: false, suite: "ml", proposer: "fable" } });
    const work = campaignWork(off.campaigns, Object.keys(ROSTER), []);
    expect(work.filter((w) => w.module === CR).map((w) => `${w.model}/${w.cell.id}/${w.want}`).sort()).toEqual(["qwen/a/2", "qwen/b/2"]);
    // A candidate's run in flight keeps playing: the tick drains nothing for it.
    const running = [{ name: `qwen-climb-a-seeded-starter-${C.hash.slice(0, 12)}`, account: "RUNNER1", refs: ["qwen"], episode: "probing" as const, probe: { campaign: "climb", version: 1, cell: "a", arm: "seeded", module: CR } }];
    const plan = planOf(off, { running, now: NOW, runPods: { probes: true } as never });
    expect([...plan.drainReasons.keys()]).toEqual([]);
    expect(plan.spawns.find((s) => s.name === running[0]!.name)?.enabled).toBe(true);
  });
});

describe("the caps the tick holds a suite's subjects by", () => {
  const policy = { ...DEFAULT_MODULE_RESEARCH, suite: "ml", localRunsPerDay: 3, hostedUsdPerDay: 2 };
  const fact = (ref: string, startedAt: number, o: Partial<RunFact> = {}): Pick<RunFact, "campaign" | "ref" | "startedAt" | "spendByDay" | "resumesByDay"> => ({ campaign: "climb", ref, startedAt, ...o });
  const today = "2030-03-14";

  test("the primary subject at its runs for the day, resumed segments counted; yesterday's and other campaigns' not", () => {
    const fleet = fleetOf(rowWith("validating"));
    const under = moduleResearchCaps(fleet.campaigns, policy, [fact("qwen", NOW - 1000), fact("qwen", NOW - 86_400_000), fact("qwen", NOW - 1000, { campaign: "other" })], NOW);
    expect(under.holds).toEqual([]);
    const at = moduleResearchCaps(fleet.campaigns, policy, [fact("qwen", NOW - 1000), fact("qwen", NOW - 86_400_000, { resumesByDay: { [today]: 2 } })], NOW);
    expect(at.holds).toEqual([{ model: "qwen", why: expect.stringContaining("3 run(s) of qwen on the suite today, at policy.moduleResearch.localRunsPerDay 3") }]);
    expect(at.campaigns[0]!.assignments.map((a) => a.model)).toEqual(["flash", "alone"]);
    // The fleet's own config is never changed.
    expect(fleet.campaigns[0]!.assignments.map((a) => a.model)).toEqual(["qwen", "flash", "alone"]);
  });

  test("the hosted subject at its spend for the day", () => {
    const fleet = fleetOf(rowWith("validating"));
    const r = moduleResearchCaps(fleet.campaigns, policy, [fact("flash", NOW - 1000, { spendByDay: { [today]: 1.5 } }), fact("flash", NOW - 86_400_000, { spendByDay: { [today]: 0.6, "2030-03-13": 5 } })], NOW);
    expect(r.holds.map((h) => h.model)).toEqual(["flash"]);
    expect(r.holds[0]!.why).toContain("$2.10 spent by flash");
    expect(r.campaigns[0]!.assignments.map((a) => a.model)).toEqual(["qwen", "alone"]);
  });

  test("no block, no suite named, or no cap set holds nothing", () => {
    const fleet = fleetOf(rowWith("validating"));
    const many = Array.from({ length: 99 }, () => fact("qwen", NOW - 1000));
    expect(moduleResearchCaps(fleet.campaigns, undefined, many, NOW).holds).toEqual([]);
    expect(moduleResearchCaps(fleet.campaigns, { ...policy, suite: null }, many, NOW).holds).toEqual([]);
    // A block with no cap set: a live suite's subjects are never held by its appearing.
    const spent = [fact("flash", NOW - 1000, { spendByDay: { [today]: 99 } })];
    expect(moduleResearchCaps(fleet.campaigns, { ...DEFAULT_MODULE_RESEARCH, suite: "ml" }, [...many, ...spent], NOW, { day: today, model: "flash", usd: 99 }).holds).toEqual([]);
  });

  test("the tick says the hold and launches the subject nothing new; under the cap it would", () => {
    const runs: RunFact[] = [{ ...countedFact({ model: ROSTER.qwen.model }, "probing", 2, { now: NOW }), runId: "r1", campaign: "climb", campaignVersion: 1, cell: "a", arm: "control", ref: "qwen", startedAt: NOW - 1000, endedAt: NOW - 500 }];
    const pickedRefs = (cap: number, pool?: string[]) => {
      const cfg = fleetOf(rowWith("validating"), { moduleResearch: { suite: "ml", localRunsPerDay: cap } });
      const plan = planOf(pool === undefined ? cfg : { ...cfg, accounts: { ...cfg.accounts, pool, max: pool.length } }, { runs, now: NOW, runPods: { probes: true } as never });
      return { plan, refs: plan.picks.flatMap((p) => p.job.refs) };
    };
    const capped = pickedRefs(1);
    expect(capped.plan.holds.find((h) => h.refs.includes("qwen"))?.why).toContain("localRunsPerDay 1");
    expect(capped.plan.steps.some((s) => s.kind === "say" && s.line.startsWith("hold qwen: module research"))).toBe(true);
    expect(capped.refs).not.toContain("qwen");
    expect(pickedRefs(60).refs).toContain("qwen");
    // One run left of the day's: one launch, however many squares and accounts are open.
    const wide = Array.from({ length: 9 }, (_, i) => `RUNNER${i + 1}`);
    expect(pickedRefs(2, wide).refs.filter((r) => r === "qwen")).toHaveLength(1);
    expect(pickedRefs(60, wide).refs.filter((r) => r === "qwen").length).toBeGreaterThan(1);
    // And none on the next tick, while that launch has written no run yet.
    const cfg = fleetOf(rowWith("validating"), { moduleResearch: { suite: "ml", localRunsPerDay: 2 } });
    const base = { ...cfg, accounts: { ...cfg.accounts, pool: wide, max: wide.length } };
    const pick = pickedRefs(2, wide).plan.picks.find((p) => p.job.ref === "qwen")!;
    const next = planOf(base, { runs, now: NOW, runPods: { probes: true } as never, running: [{ name: pick.job.name, account: pick.account, refs: ["qwen"], job: pick.job, runIds: ["fleet-qwen-spawned"] }] });
    expect(next.picks.filter((p) => p.job.ref === "qwen")).toEqual([]);
  });
});

describe("the proposer's lane", () => {
  const config = (): FleetConfig =>
    parseFleet(
      {
        accounts: { pool: ["RUNNER1"] },
        credentials: { "claude-1": { provider: "claude", secretEnv: "CLAUDE_CODE_OAUTH_TOKEN", slots: 1, budget: { kind: "usage", scoredMaxPct: 80, freeplayMaxPct: 80 }, billing: "paid", enabled: true } },
        roster: { fable: { tier: "t0", model: "claude-fable-5-2", driver: "claude-code", effort: "high", campaignOnly: true }, qwen: ROSTER.qwen },
        queue: [],
      },
      { env: {} },
    );
  const ledger = (usedPercent: number | null, holds: { why: string }[] = []) => {
    const c = config();
    const usage = usedPercent === null ? [] : [{ credential: "claude-1", observedAt: NOW - 1000, windows: [{ usedPercent, windowMinutes: 300, resetsAt: NOW + 3_600_000 }] }];
    return { book: new SlotBook(c.credentials, {}), gate: credentialGate(c.credentials, usage, [], NOW), holds };
  };

  test("a free slot under the usage gate places it on the claude credential", () => {
    expect(proposerPlace(config(), ledger(40), "fable")).toMatchObject({ ok: true, credential: "claude-1", driver: "claude-code", env: "CLAUDE_CODE_OAUTH_TOKEN" });
  });

  test("at 85% of a window the 80% gate holds it, as it holds a scored start", () => {
    const r = proposerPlace(config(), ledger(85), "fable");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.why).toContain("usage threshold");
  });

  test("never on a slot the tick filled, nor while a held launch waits on the lane", () => {
    const l = ledger(10);
    l.book.add([credentialKey("claude-1")]);
    expect(proposerPlace(config(), l, "fable")).toMatchObject({ ok: false, why: expect.stringContaining("claude-1 1/1 in flight") });
    expect(proposerPlace(config(), ledger(10, [{ why: "cap: credential claude-1 1/1 in flight" }]), "fable")).toMatchObject({ ok: false, why: expect.stringContaining("never takes its slot") });
  });

  test("its pod holds the credential's slot alone: a full host session cap does not hold it", () => {
    const c = config();
    const book = new SlotBook(c.credentials, { "claude-code": 1 });
    book.add([driverKey("claude-code")]);
    expect(proposerPlace(c, { book, gate: ledger(10).gate, holds: [] }, "fable")).toMatchObject({ ok: true, credential: "claude-1" });
  });

  test("a lane never read gets one proposal, whose own frames read it; a reading past every window's reset holds it", () => {
    // Never read, nothing proposed on it yet: one proposal may start.
    expect(proposerPlace(config(), ledger(null), "fable")).toMatchObject({ ok: true, credential: "claude-1" });
    // Never read, one already proposed on it: the next waits for a reading.
    expect(proposerPlace(config(), ledger(null), "fable", { priorOn: (id) => (id === "claude-1" ? 1 : 0) })).toMatchObject({ ok: false, why: expect.stringContaining("no usage reading, though a proposal already ran on it") });
    const c = config();
    const gate = (resetsAt: number) => credentialGate(c.credentials, [{ credential: "claude-1", observedAt: NOW - 7 * 3_600_000, windows: [{ usedPercent: 10, windowMinutes: 10_080, resetsAt }] }], [], NOW);
    // Old, but its week-long window has not reset: it still says something, and the lane is open.
    expect(proposerPlace(c, { book: new SlotBook(c.credentials, {}), gate: gate(NOW + 3_600_000), holds: [] }, "fable")).toMatchObject({ ok: true });
    // Every window reset since: it says nothing of now, and the lane waits.
    expect(proposerPlace(c, { book: new SlotBook(c.credentials, {}), gate: gate(NOW - 3_600_000), holds: [] }, "fable")).toMatchObject({ ok: false, why: expect.stringContaining("past every window's reset") });
  });

  test("a held launch names its credential exactly: claude-1's lane is not claude-10's", () => {
    expect(namesCredential("cap: credential claude-10 1/1 in flight", "claude-1")).toBe(false);
    expect(namesCredential("cap: credential claude-1 1/1 in flight", "claude-1")).toBe(true);
    expect(namesCredential("credential claude-1: at or over its scored usage threshold", "claude-1")).toBe(true);
    expect(proposerPlace(config(), ledger(10, [{ why: "cap: credential claude-10 1/1 in flight" }]), "fable")).toMatchObject({ ok: true });
  });

  test("the lane's usage the proposer pod read reaches the tick's gate: at 85% the next proposal is held", () => {
    const data = tempDir("wb-research-usage-");
    const out = join(data, "module-ladder", "proposals", "1");
    mkdirSync(out, { recursive: true });
    const line = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", unifiedWindows: { five_hour: { utilization: 0.85, resetsAt: Math.floor((NOW + 3_600_000) / 1000) } } } });
    const reading = usageOfLine(line, "claude-1", NOW - 1000)!;
    expect(reading.windows[0]!.usedPercent).toBe(85);
    expect(usageOfLine('{"type":"assistant"}', "claude-1", NOW)).toBeUndefined();
    writeUsage(out, reading);
    // No launch the fleet recorded: the pod's file is no reading.
    expect(researchTickRead(data, NOW).usage).toEqual([]);
    // A launch on another credential than the reading names: none either.
    mkdirSync(recordDir(data, 1), { recursive: true });
    writeFileSync(join(recordDir(data, 1), LAUNCH_FILE), JSON.stringify({ n: 1, suite: "ml@1", author: "fable", champion: PR, credential: "claude-2", startedAt: NOW - 60_000, pod: null }));
    expect(researchTickRead(data, NOW).usage).toEqual([]);
    writeFileSync(join(recordDir(data, 1), LAUNCH_FILE), JSON.stringify({ n: 1, suite: "ml@1", author: "fable", champion: PR, credential: "claude-1", startedAt: NOW - 60_000, pod: null }));
    const read = researchTickRead(data, NOW);
    expect(read.usage).toEqual([reading]);
    const c = config();
    const plan = planTick({ ...snapshotOf(c, { now: NOW }), usage: read.usage });
    expect(proposerPlace(c, { book: plan.credentials.book, gate: plan.credentials.gate, holds: plan.holds }, "fable")).toMatchObject({ ok: false, why: expect.stringContaining("usage threshold") });
  });

  test("only a claude-code entry; and not before the tick's ledger is read", () => {
    expect(proposerPlace(config(), ledger(10), "qwen")).toMatchObject({ ok: false, why: expect.stringContaining("driver claude-code") });
    expect(proposerPlace(config(), undefined, "fable")).toMatchObject({ ok: false, why: expect.stringContaining("ledger") });
    expect(proposerPlace(config(), ledger(10), "nobody")).toMatchObject({ ok: false, why: "not in the roster" });
  });

  test("a proposal in flight holds its slot on the tick's book: a run is never placed on top of it", () => {
    const c = config();
    const free = planOf(c, { now: NOW });
    expect(free.credentials.book.inUse(credentialKey("claude-1"))).toBe(0);
    const held = planTickWith(c, [{ credential: "claude-1" }]);
    expect(held.credentials.book.inUse(credentialKey("claude-1"))).toBe(1);
  });
});

function planTickWith(c: FleetConfig, proposerSessions: { credential: string }[]) {
  return planTick({ ...snapshotOf(c, { now: NOW }), proposerSessions });
}

// ------------------------------------------------------------------ the writes

/** The run-pod template in miniature: the runs mount the data volume is found by, the bundle, a lane token by reference. */
const TEMPLATE: Pod = {
  metadata: { generateName: "wrathbench-run-", labels: { "app.kubernetes.io/component": "run" } },
  spec: {
    containers: [
      {
        name: "run",
        image: "registry.example/wb/runner:v1",
        command: ["/usr/bin/tini", "--"],
        env: [{ name: "CLAUDE_CODE_OAUTH_TOKEN", valueFrom: { secretKeyRef: { name: "wrathbench-env", key: "CLAUDE_CODE_OAUTH_TOKEN", optional: true } } }],
        volumeMounts: [
          { name: "data", mountPath: "/wrathbench/data/runs", subPath: "runs" },
          { name: "data", mountPath: "/wrathbench/data/wiki", subPath: "wiki", readOnly: true },
        ],
      },
    ],
    volumes: [{ name: "data", persistentVolumeClaim: { claimName: "wrathbench-data" } }],
  },
};

const PLACED = { ok: true as const, credential: "claude-1", driver: "claude-code" as const, env: "CLAUDE_CODE_OAUTH_TOKEN" };

/** The fleet's record of the proposal whose output is `out` (`…/proposals/<n>`): beside it, outside what its pod mounts. */
function recordOf(out: string, file: string): string {
  const dir = recordDir(dirname(dirname(dirname(out))), Number(basename(out)));
  mkdirSync(dir, { recursive: true });
  return join(dir, file);
}

function applyFixture() {
  const dataDir = join(tempDir("wb-research-apply-"), "data");
  const runsDir = join(dataDir, "runs");
  mkdirSync(runsDir, { recursive: true });
  const path = join(dataDir, "config.sqlite");
  const store = new ConfigStore(path, { env: {} });
  store.seed({ accounts: { pool: ["RUNNER1"] }, roster: ROSTER, queue: [] }, { actor: "fixture" });
  store.publishModule(P);
  store.put("module-suites/ml", rowWith("none"));
  store.close();
  const created: Pod[] = [];
  const deleted: string[] = [];
  const fleet = fleetOf(rowWith("none"));
  const credentials = [...fleet.credentials, { id: "claude-1", provider: "claude", secretEnv: "CLAUDE_CODE_OAUTH_TOKEN", slots: 1, budget: null, billing: "paid" as const, enabled: true }];
  /** The tick's ledger, which a test may fill between the gather and the pod. */
  const book = new SlotBook(credentials, {});
  const io: ResearchIO = {
    dataDir,
    runsDir,
    now: NOW,
    config: { ...fleet, credentials, roster: { ...fleet.roster, fable: { ...fleet.roster["qwen"]!, model: "claude-fable-5-2", driver: "claude-code", effort: "high" } } },
    facts: [],
    openStore: () => new ConfigStore(path, { env: {} }),
    ledger: () => ({ book, gate: credentialGate(credentials, [{ credential: "claude-1", observedAt: NOW - 60_000, windows: [{ usedPercent: 10, windowMinutes: 300, resetsAt: NOW + 3_600_000 }] }], [], NOW), holds: [] }),
    cluster: {
      client: {
        createPod: async (p: Pod) => {
          created.push(p);
          return { ...p, metadata: { ...p.metadata, name: "wrathbench-proposer-x1" } };
        },
        listPods: async () => [],
        deletePod: async (name: string) => {
          deleted.push(name);
        },
      },
      template: TEMPLATE,
      owner: { name: "fleet", uid: "u1" },
    },
    readTable: async () => ({ error: "unused" }),
    prompt: () => ({ ok: true, text: "PLACEHOLDER INSTRUCTIONS (test)." }),
    titles: () => ({ titles: titleIndexOf([]) }),
    scenarios: () => [
      { id: "s-a", split: "climb", objective: "Gain as many levels as you can." },
      { id: "s-c", split: "heldout", fixture: "lantern-cove", objective: "Carry the lantern to Vexmoor." },
    ],
    reference: () => "# SDK reference (test)\n",
    secret: () => ({ source: "env" }),
    check: { tickMs: 200 },
  };
  return { io, path, dataDir, runsDir, created, deleted, book };
}

describe("a pass's writes", () => {
  test("a proposal is started: its brief and launch record beside the runs, never under them; one pod on the lane's credential", async () => {
    const { io, dataDir, runsDir, created } = applyFixture();
    const snap = snapOf({ row: rowWith("none"), played: baseline() });
    const lines = await applyResearch(planModuleResearch(snap), snap, PLACED, io);
    expect(lines).toEqual([`proposal 7: started wrathbench-proposer-x1 on credential claude-1 for ml@1, varying ${PR}`]);
    const brief = join(dataDir, "module-ladder", "briefs", "7");
    expect(existsSync(join(brief, "README.md"))).toBe(true);
    expect(relative(runsDir, brief).startsWith("..")).toBe(true);
    // The held-out scenario's words never reach the brief.
    const text = readFileSync(join(brief, "RESULTS.md"), "utf8") + readFileSync(join(brief, "README.md"), "utf8");
    expect(text).not.toContain("lantern");
    expect(text).not.toContain("s-c");
    expect(readProposals(dataDir)).toEqual([{ n: 7, launch: { n: 7, suite: "ml@1", author: "fable", champion: PR, credential: "claude-1", startedAt: NOW, pod: "wrathbench-proposer-x1" }, hasResult: false, collected: null }]);
    expect(created).toHaveLength(1);
    // The fleet's own record is outside the directory the pod mounts read-write.
    expect(existsSync(join(dataDir, "module-ladder", "records", "7", LAUNCH_FILE))).toBe(true);
    expect(existsSync(join(dataDir, "module-ladder", "proposals", "7", LAUNCH_FILE))).toBe(false);
    expect(created[0]!.spec.containers[0]!.volumeMounts!.some((m) => m.subPath?.includes("records") === true)).toBe(false);
    expect(created[0]!.spec.containers[0]!.args).toEqual(expect.arrayContaining(["--suite", "ml@1", "--author", "fable", "--model", "claude-fable-5-2", "--effort", "high"]));
  });

  test("a slot the tick filled after the pass read its ledger: no launch record, no pod", async () => {
    const { io, dataDir, created, book } = applyFixture();
    const snap = snapOf({ row: rowWith("none"), played: baseline() });
    const plan = planModuleResearch(snap);
    book.add([credentialKey("claude-1")]);
    const lines = await applyResearch(plan, snap, PLACED, io);
    expect(lines).toEqual([expect.stringMatching(/^proposal 7: not started — the proposer fable: cap: credential claude-1 1\/1 in flight$/)]);
    expect(created).toEqual([]);
    expect(readProposals(dataDir)).toEqual([]);
  });

  test("a pod that cannot be created is recorded as failed, its slot freed", async () => {
    const { io, dataDir } = applyFixture();
    const failing: ResearchIO = { ...io, cluster: { ...io.cluster!, client: { createPod: async () => Promise.reject(new Error("forbidden")), listPods: async () => [], deletePod: async () => undefined } } };
    const snap = snapOf({ row: rowWith("none"), played: baseline() });
    const lines = await applyResearch(planModuleResearch(snap), snap, PLACED, failing);
    expect(lines[0]).toContain("proposal 7: failed — proposer pod create refused: forbidden");
    expect(readProposals(dataDir)[0]!.collected).toMatchObject({ status: "failed" });
  });

  test("a refused proposal is collected onto the suite row with its reason, never stored, and its cost kept", async () => {
    const { io, path, dataDir } = applyFixture();
    const out = join(dataDir, "module-ladder", "proposals", "3");
    mkdirSync(out, { recursive: true });
    const files = [{ path: "main.ts", content: "export async function play() {}\n" }];
    writeFileSync(recordOf(out, LAUNCH_FILE), JSON.stringify({ n: 3, suite: "ml@1", author: "fable", champion: PR, credential: "claude-1", startedAt: NOW - 3_600_000, pod: "p" }));
    writeFileSync(join(out, "result.json"), JSON.stringify({ status: "check-failed", reason: "refused twice: usage", files, hash: seedHash(files), family: "starter", usage: { turns: 2, costUsd: 4.5 } }));
    const snap = snapOf({ row: rowWith("none"), played: baseline(), policy: { enabled: false }, proposals: readProposals(dataDir) });
    const plan = planModuleResearch(snap);
    expect(plan.steps.map((s) => s.kind)).toEqual(["collect"]);
    const lines = await applyResearch(plan, snap, { ok: false, why: "unused" }, io);
    const ref = `starter@${seedHash(files).slice(0, 12)}`;
    expect(lines).toEqual([`proposal 3: check-failed ${ref} — refused twice: usage`]);
    expect(JSON.parse(readFileSync(recordOf(out, COLLECTED_FILE), "utf8"))).toEqual({ status: "check-failed", ref, reason: "refused twice: usage", costUsd: 4.5, at: NOW });
    const s = new ConfigStore(path, { env: {}, readonly: true });
    expect((s.get("module-suites/ml") as ModuleSuiteRow).modules.at(-1)).toEqual({ ref, status: "check-failed", reason: "refused twice: usage", addedAt: NOW });
    expect(s.get(`module-defs/${ref}`)).toBeUndefined();
    s.close();
  });

  test("a lost proposal keeps its last known cost and its pod is deleted; a verdict that landed during the pass is collected next pass, not lost", async () => {
    const { io, dataDir, deleted } = applyFixture();
    const out = join(dataDir, "module-ladder", "proposals", "4");
    mkdirSync(out, { recursive: true });
    writeFileSync(recordOf(out, LAUNCH_FILE), JSON.stringify({ n: 4, suite: "ml@1", author: "fable", champion: PR, credential: "claude-1", startedAt: NOW - PROPOSAL_MAX_AGE_MS - 1, pod: "wb-proposer-4" }));
    // The CLI's running total, per turn: the last is the cost, never their sum.
    writeFileSync(join(out, "transcript.jsonl"), [{ t: "turn_end", turn: 1, ok: true, costUsd: 1.5 }, { t: "turn_end", turn: 2, ok: true, costUsd: 2.25 }].map((r) => JSON.stringify(r)).join("\n") + "\n");
    const snap = snapOf({ row: rowWith("none"), played: baseline(), policy: { enabled: false }, proposals: readProposals(dataDir), pods: new Map([[4, { state: "live" as const, name: "wb-proposer-4" }]]) });
    const plan = planModuleResearch(snap);
    expect(plan.steps).toEqual([{ kind: "lost", n: 4, why: expect.stringContaining("past the"), pod: "wb-proposer-4" }]);
    // The verdict lands between the read and the write: nothing is recorded.
    writeFileSync(join(out, "result.json"), JSON.stringify({ status: "failed", reason: "x" }));
    expect(await applyResearch(plan, snap, { ok: false, why: "unused" }, io)).toEqual(["proposal 4: its verdict arrived during the pass; the next pass collects it"]);
    expect(readProposals(dataDir)[0]!.collected).toBeNull();
    // Without it: lost, its cost kept, its pod deleted.
    rmSync(join(out, "result.json"));
    const lines = await applyResearch(plan, snap, { ok: false, why: "unused" }, io);
    expect(lines).toEqual([expect.stringContaining("proposal 4: failed"), "proposal 4: deleted its pod wb-proposer-4"]);
    expect(readProposals(dataDir)[0]!.collected).toMatchObject({ status: "failed", costUsd: 2.25 });
    expect(deleted).toEqual(["wb-proposer-4"]);
  });

  test("a proposal of a module the suite row already lists records nothing and touches no status", async () => {
    const { io, path, dataDir } = applyFixture();
    const s0 = new ConfigStore(path, { env: {} });
    s0.put("module-suites/ml", rowWith("rejected"));
    s0.close();
    const out = join(dataDir, "module-ladder", "proposals", "5");
    mkdirSync(out, { recursive: true });
    writeFileSync(recordOf(out, LAUNCH_FILE), JSON.stringify({ n: 5, suite: "ml@1", author: "fable", champion: PR, credential: "claude-1", startedAt: NOW - 60_000, pod: "p" }));
    // The rejected module's own files, refused again by the checks: its status is not overwritten.
    writeFileSync(join(out, "result.json"), JSON.stringify({ status: "check-failed", reason: "refused twice: usage", files: C.files, hash: C.hash, family: "starter" }));
    const snap = snapOf({ row: rowWith("rejected"), played: baseline(), policy: { enabled: false }, proposals: readProposals(dataDir) });
    const lines = await applyResearch(planModuleResearch(snap), snap, { ok: false, why: "unused" }, io);
    expect(lines).toEqual([`proposal 5: failed — ${CR} is already rejected on ml@1: the same files, nothing recorded`]);
    const s = new ConfigStore(path, { env: {}, readonly: true });
    expect((s.get("module-suites/ml") as ModuleSuiteRow).modules.find((m) => m.ref === CR)).toEqual({ ref: CR, status: "rejected", addedAt: 2 });
    s.close();
  });

  test("a pass refuses whole when the loop's directory is not there, and writes today's hosted spend at list for the tick's cap", async () => {
    const { io, dataDir } = applyFixture();
    const pass = (x: ResearchIO) => researchPass({ ...x, config: { ...x.config, policy: { ...x.config.policy, moduleResearch: { ...DEFAULT_MODULE_RESEARCH, suite: "ml", proposer: "fable" } } } });
    const refused = await pass(io);
    expect(refused?.lines).toEqual([expect.stringMatching(/^refused: .*module-ladder is not there/)]);
    mkdirSync(join(dataDir, "module-ladder"), { recursive: true });
    const flash = [{ ...countedFact({ model: ROSTER.flash.model }, "probing", 2, { now: NOW }), runId: "f1", campaign: "climb", ref: "flash", startedAt: NOW - 1000 }];
    const r = await pass({ ...io, facts: flash, costAtList: async (runs) => runs.length * 2.5, readTable: async () => ({ error: "not read in this test" }) });
    expect(r?.lines.some((l) => l.startsWith("refused"))).toBe(false);
    expect(researchTickRead(dataDir, NOW).spend).toEqual({ day: "2030-03-14", model: "flash", usd: 2.5 });
    // The tick's cap reads it where the provider reported nothing.
    const caps = moduleResearchCaps(fleetOf(rowWith("validating")).campaigns, { ...DEFAULT_MODULE_RESEARCH, suite: "ml", hostedUsdPerDay: 2 }, flash, NOW, researchTickRead(dataDir, NOW).spend);
    expect(caps.holds.map((h) => [h.model, h.why.includes("$2.50")])).toEqual([["flash", true]]);
  });

  test("the block deleted with a proposal in flight: the pass still runs and collects it, waiting for the operator", async () => {
    const { io, path, dataDir } = applyFixture();
    mkdirSync(join(dataDir, "module-ladder"), { recursive: true });
    const out = join(dataDir, "module-ladder", "proposals", "6");
    mkdirSync(out, { recursive: true });
    writeFileSync(recordOf(out, LAUNCH_FILE), JSON.stringify({ n: 6, suite: "ml@1", author: "fable", champion: PR, credential: "claude-1", startedAt: NOW - 60_000, pod: "p" }));
    const files = [{ path: "main.ts", content: "export async function play() { return 6; }\n" }];
    writeFileSync(join(out, "result.json"), JSON.stringify({ status: "check-failed", reason: "refused twice: usage", files, hash: seedHash(files), family: "starter" }));
    expect(io.config.policy.moduleResearch).toBeUndefined();
    const r = await researchPass(io);
    expect(r?.lines).toEqual([expect.stringMatching(/^proposal 6: check-failed starter@/)]);
    expect(r?.plan.idle).toContain("no moduleResearch block");
    const s = new ConfigStore(path, { env: {}, readonly: true });
    expect((s.get("module-suites/ml") as ModuleSuiteRow).modules.at(-1)?.status).toBe("check-failed");
    s.close();
    // Collected: nothing in flight, and a pass with no block does nothing.
    expect(await researchPass(io)).toBeNull();
  });

  test("statuses and a new champion land in one write", async () => {
    const { io, path } = applyFixture();
    const s0 = new ConfigStore(path, { env: {} });
    s0.publishModule(C);
    s0.put("module-suites/ml", rowWith("validating"));
    s0.close();
    const played = baseline().play("seeded", CR, "qwen", CELLS, [2.4, 2.6]).play("seeded", CR, "flash", CELLS, [2.4, 2.6]).play("alone", CR, "alone", CELLS, [1.2, 1.3]);
    const snap = snapOf({ row: rowWith("validating"), played, policy: { enabled: false } });
    const lines = await applyResearch(planModuleResearch(snap), snap, { ok: false, why: "unused" }, io);
    expect(lines.at(-1)).toBe(`ml@1: champion ${CR}`);
    const s = new ConfigStore(path, { env: {}, readonly: true });
    const row = s.get("module-suites/ml") as ModuleSuiteRow;
    expect(row.champion).toBe(CR);
    expect(row.modules.map((m) => [m.ref, m.status])).toEqual([
      [PR, "retired"],
      [CR, "promoted"],
    ]);
    expect(s.audit(1)[0]).toMatchObject({ key: "module-suites/ml", actor: "module-research" });
    s.close();
  });
});
