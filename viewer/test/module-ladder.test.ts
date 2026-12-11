/**
 * The module ladder's derivation: the per-run score, a scenario's mean and
 * lift with Welch's error, the refusal across images and staging hashes, the
 * pooled bootstrap figures, the ladder rows and the promotion rule.
 */

import { describe, expect, test } from "bun:test";
import type { ModuleSuite, ScenarioScore, SuiteScenario } from "../../runner/src/module-suite";
import { bootstrap, ladderRows, liftOf, MODULE_SCORE_VERSION, moduleTable, progressOf, promotion, scoreRun, splitLift, type ModuleRun } from "../module-ladder";

const MIN = 60_000;
const CLIMB: ScenarioScore = { limitMs: 30 * MIN, progress: { kind: "level", from: 1, to: 3 } };

function scenario(id: string, over: Partial<SuiteScenario> = {}): SuiteScenario {
  return { id, definition: "probe@1", cell: id, split: "climb", family: "climb", score: CLIMB, bounds: { map: 0, areas: [1] }, needs: ["combat"], ...over };
}

function suite(scenarios: SuiteScenario[]): ModuleSuite {
  return { id: "t", version: 1, note: "n", scenarios };
}

let seq = 0;
/** A run scored exactly `s` on a climb: a pass at the time that gives it, or a miss at the level that gives it. */
function run(scenarioId: string, arm: ModuleRun["arm"], s: number, over: Partial<ModuleRun> = {}): ModuleRun {
  seq++;
  const passed = s >= 0.5;
  return {
    runId: `r${seq}`,
    scenario: scenarioId,
    arm,
    module: arm === "control" ? null : "m@aaaaaaaaaaaa",
    subject: "q",
    image: "sha256:" + "1".repeat(64),
    staging: null,
    passed,
    endMs: passed ? ((1 - s) / 0.5) * 30 * MIN : null,
    fraction: passed ? 3 : 1 + (s / 0.5) * 2,
    ...over,
  };
}

describe("the per-run score", () => {
  test("a pass falls from 1 to 0.5 over the limit; a miss is half its progress", () => {
    expect(MODULE_SCORE_VERSION).toBe(1);
    expect(scoreRun(CLIMB, { passed: true, endMs: 15 * MIN, fraction: 3 })).toBeCloseTo(0.75, 12);
    expect(scoreRun(CLIMB, { passed: true, endMs: 6 * MIN, fraction: 3 })).toBeCloseTo(0.9, 12);
    // Past the limit, or untimed: the least a pass is worth.
    expect(scoreRun(CLIMB, { passed: true, endMs: 40 * MIN, fraction: 3 })).toBe(0.5);
    expect(scoreRun(CLIMB, { passed: true, endMs: null, fraction: 3 })).toBe(0.5);
    // Level 2 and half the way to 3: 0.75 of the gain.
    expect(scoreRun(CLIMB, { passed: false, endMs: null, fraction: 2.5 })).toBeCloseTo(0.375, 12);
    expect(scoreRun(CLIMB, { passed: false, endMs: null, fraction: 1 })).toBe(0);
    expect(scoreRun(CLIMB, { passed: false, endMs: null, fraction: null })).toBe(0);
    // A miss never reaches a pass: capped below 0.5.
    expect(scoreRun(CLIMB, { passed: false, endMs: null, fraction: 3.4 })).toBe(0.5);
    expect(scoreRun({ limitMs: MIN, progress: { kind: "none" } }, { passed: false, endMs: null, fraction: 9 })).toBe(0);
  });

  test("checkpoints: by kind, by id or `to`, summed", () => {
    const spec: ScenarioScore = {
      limitMs: MIN,
      progress: { kind: "checkpoints", checkpoints: [{ event: "taxi", progress: 0.5 }, { event: "area", id: 7, progress: 0.25 }, { event: "quest", id: 99, progress: 0.25 }] },
    };
    expect(progressOf(spec, { fraction: null, events: [] })).toBe(0);
    expect(progressOf(spec, { fraction: null, events: [{ kind: "taxi" }, { kind: "area", to: 7 }] })).toBe(0.75);
    expect(progressOf(spec, { fraction: null, events: [{ kind: "area", to: 8 }, { kind: "quest", id: 99 }] })).toBe(0.25);
    expect(scoreRun(spec, { passed: false, endMs: null, fraction: null, events: [{ kind: "taxi" }] })).toBe(0.25);
  });
});

describe("one scenario", () => {
  test("means per arm and subject, the lift with Welch's error, alone with no subject", () => {
    const runs = [run("a", "seeded", 0.9), run("a", "seeded", 0.75), run("a", "control", 0.375), run("a", "control", 0), run("a", "alone", 0.8, { subject: "alone-entry" }), run("a", "seeded", 0.5, { subject: "h" })];
    const t = moduleTable(suite([scenario("a")]), runs);
    expect(t.subjects).toEqual(["h", "q"]);
    expect(t.modules).toEqual(["m@aaaaaaaaaaaa"]);
    const row = t.scenarios[0]!;
    expect(row.modules["m@aaaaaaaaaaaa"]!["q"]!.mean).toBeCloseTo(0.825, 12);
    expect(row.control["q"]!.mean).toBeCloseTo(0.1875, 12);
    expect(row.control["h"]).toBeUndefined();
    expect(row.alone["m@aaaaaaaaaaaa"]!.mean).toBeCloseTo(0.8, 12);
    const l = liftOf(row.modules["m@aaaaaaaaaaaa"]!["q"], row.control["q"]);
    expect(l.delta).toBeCloseTo(0.6375, 12);
    // √(0.15²/2/2 + 0.375²/2/2)
    expect(l.se).toBeCloseTo(Math.sqrt(0.0225 / 4 + 0.140625 / 4), 12);
    expect(l).toMatchObject({ n: 2, baselineN: 2, refused: null });
    // The hosted subject has no control: nothing to compare.
    expect(liftOf(row.modules["m@aaaaaaaaaaaa"]!["h"], row.control["h"])).toMatchObject({ delta: null, se: null, n: 1, baselineN: 0, refused: null });
  });

  test("two images or two staging hashes are refused, with the reason", () => {
    const other = "sha256:" + "2".repeat(64);
    const t = moduleTable(suite([scenario("a")]), [run("a", "seeded", 0.9), run("a", "control", 0.2, { image: other })]);
    const l = liftOf(t.scenarios[0]!.modules["m@aaaaaaaaaaaa"]!["q"], t.scenarios[0]!.control["q"]);
    expect(l.delta).toBeNull();
    expect(l.refused).toBe("its runs are on 2 images (sha256:111111111111, sha256:222222222222); a comparison reads one image's runs");
    const s = moduleTable(suite([scenario("a")]), [run("a", "seeded", 0.9, { staging: "ab".repeat(32) }), run("a", "control", 0.2)]);
    expect(liftOf(s.scenarios[0]!.modules["m@aaaaaaaaaaaa"]!["q"], s.scenarios[0]!.control["q"]).refused).toBe("its runs were staged by 2 staging hashes (abababababab, none); a comparison reads one staging's runs");
    // The pooled figure leaves the scenario out and says why.
    const p = splitLift(t, { kind: "seeded", module: "m@aaaaaaaaaaaa" }, { kind: "control" }, "climb", ["q"]);
    expect(p.estimate).toBeNull();
    expect(p.excluded).toEqual([{ scenario: "a", subject: "q", why: l.refused!, refused: true }]);
  });
});

describe("figures over scenarios", () => {
  test("the bootstrap: no spread is no error, a clear lift has a small p, and a reading repeats", () => {
    const flat = [[{ samples: [[0.8, 0.8], [0.2, 0.2]], stat: (m: number[]) => m[0]! - m[1]! }], [{ samples: [[0.8, 0.8], [0.2, 0.2]], stat: (m: number[]) => m[0]! - m[1]! }]];
    const f = bootstrap(flat);
    expect(f.estimate).toBeCloseTo(0.6, 12);
    expect(f.se).toBeCloseTo(0, 12);
    expect(f.p).toBe(0);
    const noisy = [0, 1, 2, 3].map((k) => [{ samples: [[0.6 + k * 0.05, 0.9, 0.7], [0.3, 0.1 + k * 0.05, 0.4]], stat: (m: number[]) => m[0]! - m[1]! }]);
    const a = bootstrap(noisy);
    expect(a).toEqual(bootstrap(noisy));
    expect(a.estimate).toBeGreaterThan(0.3);
    expect(a.p).toBeLessThan(0.1);
    expect(a.se).toBeGreaterThan(0);
    // Pinned: a change to the generator, the replicates or the resampling moves this.
    expect(a.se!).toBeCloseTo(0.0401, 4);
    expect(bootstrap([])).toEqual({ estimate: null, se: null, p: null });
  });

  test("the ladder: L(m) on the held-out split only, climb lift per subject, alone and the model share; undefined in words, never NaN", () => {
    const s = suite([scenario("c1"), scenario("c2"), scenario("h1", { split: "heldout" }), scenario("d1", { split: "heldout", family: "directed" })]);
    const runs = [
      ...["c1", "c2", "h1", "d1"].flatMap((k) => [run(k, "seeded", 0.8), run(k, "seeded", 0.6), run(k, "control", 0.3), run(k, "control", 0.1), run(k, "alone", 0.5, { subject: "alone-entry" })]),
    ];
    const t = moduleTable(s, runs);
    const [row] = ladderRows(t);
    expect(row!.module).toBe("m@aaaaaaaaaaaa");
    expect(row!.ladder.estimate).toBeCloseTo(0.5, 12);
    expect(row!.ladder.scenarios).toEqual({ q: ["h1", "d1"] });
    expect(row!.climb["q"]!.estimate).toBeCloseTo(0.5, 12);
    expect(row!.climb["q"]!.scenarios).toEqual({ q: ["c1", "c2"] });
    expect(row!.alone.estimate).toBeCloseTo(0.5, 12);
    // One alone run a scenario: no error to give.
    expect(row!.alone.se).toBeNull();
    expect(row!.share["q"]!.estimate).toBeCloseTo(0.2, 12);
    expect(row!.n).toEqual({ q: 8 });
    expect(row!.aloneN).toBe(4);
    // A suite with no held-out scenario: no ladder number.
    const climbOnly = ladderRows(moduleTable(suite([scenario("c1")]), runs.filter((r) => r.scenario === "c1")))[0]!;
    expect(climbOnly.ladder).toMatchObject({ estimate: null, se: null, p: null });
    expect(climbOnly.share["q"]!.estimate).toBeNull();
  });
});

describe("promotion", () => {
  const S = suite([scenario("c1"), scenario("c2"), scenario("c3"), scenario("h1", { split: "heldout", family: "directed" }), scenario("h2", { split: "heldout", family: "directed" })]);
  const P = "p@bbbbbbbbbbbb";
  const C = "m@aaaaaaaaaaaa";
  const input = { candidate: C, parent: P, primary: "q", hosted: "h", checksPassed: true, withinCaps: true };

  /** Candidate and parent on every scenario for both subjects, and alone; `c` and `p` the scores of each, `ca` and `pa` alone's. */
  function table(o: { c: number[]; p: number[]; ca: number; pa: number }) {
    const runs: ModuleRun[] = [];
    for (const t of S.scenarios)
      for (const subject of ["q", "h"]) {
        for (const x of o.c) runs.push(run(t.id, "seeded", x, { subject, module: C }));
        for (const x of o.p) runs.push(run(t.id, "seeded", x, { subject, module: P }));
      }
    for (const t of S.scenarios) {
      runs.push(run(t.id, "alone", o.ca, { module: C, subject: "alone-entry" }), run(t.id, "alone", o.ca, { module: C, subject: "alone-entry" }));
      runs.push(run(t.id, "alone", o.pa, { module: P, subject: "alone-entry" }), run(t.id, "alone", o.pa, { module: P, subject: "alone-entry" }));
    }
    return moduleTable(S, runs);
  }

  test("a clear improvement that the model drives is promoted", () => {
    const r = promotion(table({ c: [0.8, 0.85, 0.9], p: [0.4, 0.45, 0.5], ca: 0.3, pa: 0.3 }), input);
    expect(r.rules.map((x) => x.verdict)).toEqual(["pass", "pass", "pass", "pass", "pass", "pass"]);
    expect(r.outcome).toBe("promote");
  });

  test("an improvement the module makes by itself is held, not rejected", () => {
    const r = promotion(table({ c: [0.8, 0.85, 0.9], p: [0.4, 0.45, 0.5], ca: 0.85, pa: 0.1 }), input);
    expect(r.rules[3]!.verdict).toBe("fail");
    expect(r.outcome).toBe("hold");
  });

  test("a regression is rejected; an unread manifest leaves it undecided", () => {
    expect(promotion(table({ c: [0.4, 0.45, 0.5], p: [0.8, 0.85, 0.9], ca: 0.3, pa: 0.3 }), input).outcome).toBe("reject");
    const u = promotion(table({ c: [0.8, 0.85, 0.9], p: [0.4, 0.45, 0.5], ca: 0.3, pa: 0.3 }), { ...input, checksPassed: null });
    expect(u.rules[4]).toMatchObject({ verdict: "unknown", why: "not known: the candidate's manifest was not read" });
    expect(u.outcome).toBe("undecided");
    // No run of the parent: nothing to read, undecided rather than a guess.
    expect(promotion(table({ c: [0.8], p: [], ca: 0.3, pa: 0.3 }), input).outcome).toBe("undecided");
  });

  test("one run a side has no error: the candidate ahead on a single pair is undecided, never promoted", () => {
    const r = promotion(table({ c: [0.9], p: [0.2], ca: 0.3, pa: 0.3 }), input);
    expect(r.rules[0]!.figure).toMatchObject({ estimate: expect.closeTo(0.7, 12), se: null, p: null });
    expect(r.rules[0]!.verdict).toBe("unknown");
    expect(r.outcome).toBe("undecided");
  });
});
