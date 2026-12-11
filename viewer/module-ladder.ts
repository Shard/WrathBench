/**
 * The module ladder's derivation: a run's score on a suite scenario, the mean
 * per (module, subject, scenario), the lift against the unseeded control and
 * against a parent module, their standard errors, and the promotion
 * predicates. Versioned as `MODULE_SCORE_VERSION`: a change to any formula
 * here is a new version, and figures of two versions are never compared.
 *
 * Pure over the run facts it is handed (`ModuleRun`): no files, no store. The
 * reader that finds runs and reads their records is `infra/inspect-modules.ts`.
 *
 * A run is one of three arms by what it carries, never by its arm's name:
 *
 * - `control`: no seed. Its workspace started empty;
 * - `seeded`: a seed, driven by a model (its `subject`, the roster name it ran
 *   as);
 * - `alone`: a seed driven by the module driver, with no model behind it. It
 *   has no subject: one mean per (module, scenario) serves every subject.
 *
 * The per-run score `s` in [0, 1]:
 *
 * - passed (the definition's end met): `s = 1 − 0.5 · t_end / limit`, in [0.5, 1],
 *   with `t_end` the active time to the end, clamped to the limit;
 * - not passed: `s = 0.5 · progress`, in [0, 0.5), the scenario's
 *   `progress` spec read off the record (`module-suite.ts`).
 *
 * Only counted runs are scored: a run whose attempt failed (a launch failure,
 * an adapter error, a pause that ended it) is the tally's to re-run.
 *
 * A lift `Δ = S̄(a) − S̄(b)` is paired by scenario and is refused, with the
 * reason, when its two sides' runs are on more than one image or more than one
 * staging hash: the parent and the control are re-measured on the candidate's
 * image, never borrowed from another. A scenario's lift carries Welch's
 * standard error; a figure over several scenarios (a split's mean lift, the
 * ladder number, the model share) carries a bootstrap one, resampling the
 * scenarios and then the runs within each arm, with a fixed seed so a reading
 * is repeatable.
 */

import type { ModuleSuite, ScenarioScore, SuiteScenario, SuiteSplit } from "../runner/src/module-suite";

/** The derivation's version: printed beside every figure, and bumped by any change to a formula here. */
export const MODULE_SCORE_VERSION = 1;
/** Bootstrap replicates per figure, and the generator's seed: fixed, so a reading repeats exactly. */
export const BOOTSTRAP_REPLICATES = 2000;
export const BOOTSTRAP_SEED = 0x5eed_0001;
/** Rule 1's one-sided bootstrap p must be below this. */
export const PROMOTION_P = 0.1;

export type ArmKind = "control" | "seeded" | "alone";

/** One counted run as the derivation takes it. */
export interface ModuleRun {
  runId: string;
  /** The suite scenario's id. */
  scenario: string;
  arm: ArmKind;
  /** `<id>@<hash12>` of its seed; null on a control run. */
  module: string | null;
  /** The roster name it ran as: the subject a model run measures. Read on `control` and `module` runs. */
  subject: string;
  /** The image it ran on: the resolved digest where the launcher recorded one, else the reference; `unknown` when neither. */
  image: string;
  /** The staging hash its start was staged with; null on a start nothing staged. */
  staging: string | null;
  /** Whether it met the definition's end. */
  passed: boolean;
  /** Active milliseconds from the start to the end met; null when it did not, or the record cannot place it. */
  endMs: number | null;
  /** Its character's level at the end with the fraction of the way to the next; null with no character. */
  fraction: number | null;
  /** Its record's events a checkpoint may name, read only for a scenario that has checkpoints. */
  events?: readonly EventRef[];
  /** True when its character was not the start its cell pins: annotated, never excluded. */
  otherStart?: boolean;
}

/** An `events` row as a checkpoint reads it. */
export interface EventRef {
  kind: string;
  id?: number;
  to?: number;
}

// ------------------------------------------------------------------ the score

/** The share of a scenario's progress a run's record shows, in [0, 1]. */
export function progressOf(score: ScenarioScore, run: Pick<ModuleRun, "fraction" | "events">): number {
  const p = score.progress;
  if (p.kind === "none") return 0;
  if (p.kind === "level") {
    if (run.fraction === null) return 0;
    return clamp01((run.fraction - p.from) / (p.to - p.from));
  }
  const events = run.events ?? [];
  let met = 0;
  for (const c of p.checkpoints) {
    const hit = events.some((e) => e.kind === c.event && (c.id === undefined || (e.id ?? e.to) === c.id));
    if (hit) met += c.progress;
  }
  return clamp01(met);
}

/** A run's score on its scenario, in [0, 1]: any pass outranks any miss, and both carry a gradient. */
export function scoreRun(score: ScenarioScore, run: Pick<ModuleRun, "passed" | "endMs" | "fraction" | "events">): number {
  if (run.passed) {
    // A pass the record cannot time is scored as at the limit: the least a pass is worth.
    const t = run.endMs === null ? score.limitMs : Math.min(Math.max(run.endMs, 0), score.limitMs);
    return 1 - (0.5 * t) / score.limitMs;
  }
  return 0.5 * progressOf(score, run);
}

function clamp01(x: number): number {
  return Math.min(Math.max(x, 0), 1);
}

// ------------------------------------------------------------------ the means

/** One arm's runs on one scenario (and one subject, but for `alone`): their scores and what they ran on. */
export interface ArmCell {
  n: number;
  mean: number | null;
  /** The sample standard deviation; null below two runs. */
  sd: number | null;
  scores: number[];
  passed: number;
  runIds: string[];
  images: string[];
  stagings: (string | null)[];
  /** Runs whose character was not the pinned start. */
  otherStart: number;
}

function cellOf(spec: ScenarioScore, runs: readonly ModuleRun[]): ArmCell {
  const scores = runs.map((r) => scoreRun(spec, r));
  const n = scores.length;
  const mean = n === 0 ? null : scores.reduce((a, b) => a + b, 0) / n;
  const sd = n < 2 || mean === null ? null : Math.sqrt(scores.reduce((a, x) => a + (x - mean) ** 2, 0) / (n - 1));
  return {
    n,
    mean,
    sd,
    scores,
    passed: runs.filter((r) => r.passed).length,
    runIds: runs.map((r) => r.runId),
    images: [...new Set(runs.map((r) => r.image))].sort(),
    stagings: [...new Set(runs.map((r) => r.staging))].sort((a, b) => String(a).localeCompare(String(b))),
    otherStart: runs.filter((r) => r.otherStart === true).length,
  };
}

/** One suite scenario's cells: control and each module per subject, and each module alone. */
export interface ScenarioTable {
  scenario: SuiteScenario;
  control: Record<string, ArmCell>;
  modules: Record<string, Record<string, ArmCell>>;
  alone: Record<string, ArmCell>;
}

export interface ModuleTable {
  version: typeof MODULE_SCORE_VERSION;
  suite: { id: string; version: number };
  scenarios: ScenarioTable[];
  /** Every subject a control or module run measured, sorted. */
  subjects: string[];
  /** Every module a run carried, sorted. */
  modules: string[];
  /** Runs naming a scenario the suite does not list: in no cell. */
  unplaced: string[];
}

/** The suite's cells over its counted runs. */
export function moduleTable(suite: ModuleSuite, runs: readonly ModuleRun[]): ModuleTable {
  const byId = new Map(suite.scenarios.map((s) => [s.id, s]));
  const subjects = new Set<string>();
  const modules = new Set<string>();
  for (const r of runs) {
    if (!byId.has(r.scenario)) continue;
    if (r.arm !== "alone") subjects.add(r.subject);
    if (r.module !== null) modules.add(r.module);
  }
  const scenarios = suite.scenarios.map((s): ScenarioTable => {
    const mine = runs.filter((r) => r.scenario === s.id);
    const control: Record<string, ArmCell> = {};
    const mods: Record<string, Record<string, ArmCell>> = {};
    const alone: Record<string, ArmCell> = {};
    for (const subject of [...subjects].sort()) {
      const c = mine.filter((r) => r.arm === "control" && r.subject === subject);
      if (c.length > 0) control[subject] = cellOf(s.score, c);
    }
    for (const m of [...modules].sort()) {
      for (const subject of [...subjects].sort()) {
        const x = mine.filter((r) => r.arm === "seeded" && r.module === m && r.subject === subject);
        if (x.length > 0) (mods[m] ??= {})[subject] = cellOf(s.score, x);
      }
      const a = mine.filter((r) => r.arm === "alone" && r.module === m);
      if (a.length > 0) alone[m] = cellOf(s.score, a);
    }
    return { scenario: s, control, modules: mods, alone };
  });
  return {
    version: MODULE_SCORE_VERSION,
    suite: { id: suite.id, version: suite.version },
    scenarios,
    subjects: [...subjects].sort(),
    modules: [...modules].sort(),
    unplaced: runs.filter((r) => !byId.has(r.scenario)).map((r) => r.runId),
  };
}

/** An arm by what it is: the control, a module driven by the subject, or a module alone. */
export type ArmRef = { kind: "control" } | { kind: "seeded"; module: string } | { kind: "alone"; module: string };

/** The cell an arm has on a scenario for a subject; undefined when it has no run there. */
export function cellAt(t: ScenarioTable, arm: ArmRef, subject: string): ArmCell | undefined {
  if (arm.kind === "control") return t.control[subject];
  if (arm.kind === "alone") return t.alone[arm.module];
  return t.modules[arm.module]?.[subject];
}

export function armText(arm: ArmRef): string {
  return arm.kind === "control" ? "control" : arm.kind === "alone" ? `alone:${arm.module}` : arm.module;
}

// ------------------------------------------------------------------ one scenario's lift

/** `S̄(a) − S̄(b)` on one scenario, Welch's standard error, each side's n; or why it is not compared. */
export interface Lift {
  delta: number | null;
  /** √(s₁²/n₁ + s₂²/n₂); null below two runs a side. */
  se: number | null;
  n: number;
  baselineN: number;
  /** Why the two sides are not compared (two images, two staging hashes); null when they are. */
  refused: string | null;
}

/** Why two cells' runs cannot be one comparison, or null: more than one image or staging hash among them. */
export function comparabilityRefusal(cells: readonly (ArmCell | undefined)[]): string | null {
  const present = cells.filter((c): c is ArmCell => c !== undefined && c.n > 0);
  const images = [...new Set(present.flatMap((c) => c.images))].sort();
  if (images.length > 1) return `its runs are on ${images.length} images (${images.map(shortImage).join(", ")}); a comparison reads one image's runs`;
  const stagings = [...new Set(present.flatMap((c) => c.stagings))];
  if (stagings.length > 1) return `its runs were staged by ${stagings.length} staging hashes (${stagings.map((s) => (s === null ? "none" : s.slice(0, 12))).join(", ")}); a comparison reads one staging's runs`;
  return null;
}

/** An image as a person reads it: a digest's head, or the reference's last part. */
export function shortImage(image: string): string {
  const d = /sha256:([0-9a-f]{12})/.exec(image);
  if (d !== null) return `sha256:${d[1]}`;
  return image.slice(image.lastIndexOf("/") + 1);
}

export function liftOf(a: ArmCell | undefined, b: ArmCell | undefined): Lift {
  const n = a?.n ?? 0;
  const baselineN = b?.n ?? 0;
  const refused = comparabilityRefusal([a, b]);
  if (refused !== null || a?.mean == null || b?.mean == null) return { delta: null, se: null, n, baselineN, refused };
  const se = a.sd !== null && b.sd !== null ? Math.sqrt(a.sd ** 2 / a.n + b.sd ** 2 / b.n) : null;
  return { delta: a.mean - b.mean, se, n, baselineN, refused: null };
}

// ------------------------------------------------------------------ figures over scenarios

/**
 * A figure over several scenarios: the mean over subjects of each subject's
 * mean over scenarios of a per-scenario statistic of some arms' means, with
 * its bootstrap standard error and the share of replicates at or below 0
 * (the one-sided p of "above 0").
 */
export interface Pooled {
  estimate: number | null;
  se: number | null;
  /** Share of bootstrap replicates at or below 0. */
  p: number | null;
  /** Scenarios that entered it, per subject. */
  scenarios: Record<string, string[]>;
  /** Scenarios left out, each with why: a side with no run, or a refused comparison. */
  excluded: { scenario: string; subject: string; why: string; refused: boolean }[];
}

/** One scenario × subject's input to a pooled figure: each arm's scores, and the statistic of their means. */
interface Unit {
  samples: number[][];
  stat: (means: number[]) => number;
}

/** mulberry32: small, seeded, repeatable. */
function generator(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const mean = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

function pooledEstimate(units: readonly (Unit | null)[][], draw: readonly number[], resample: ((xs: number[]) => number) | null): number | null {
  // units[scenario][subject]
  const subjects = units[0]?.length ?? 0;
  const perSubject: number[] = [];
  for (let s = 0; s < subjects; s++) {
    const vals: number[] = [];
    for (const k of draw) {
      const u = units[k]![s];
      if (u == null) continue;
      vals.push(u.stat(u.samples.map((xs) => (resample === null ? mean(xs) : resample(xs)))));
    }
    if (vals.length > 0) perSubject.push(mean(vals));
  }
  return perSubject.length === 0 ? null : mean(perSubject);
}

/**
 * The point estimate and its two-stage bootstrap: scenarios with replacement,
 * then each arm's runs with replacement. The error and p are undefined when
 * any arm of any scenario in it has fewer than two runs: one run resamples to
 * itself, which would read as no spread at all, as Welch's error is undefined
 * below two a side.
 */
export function bootstrap(units: readonly (Unit | null)[][], replicates = BOOTSTRAP_REPLICATES, seed = BOOTSTRAP_SEED): { estimate: number | null; se: number | null; p: number | null } {
  const K = units.length;
  const all = Array.from({ length: K }, (_, i) => i);
  const estimate = K === 0 ? null : pooledEstimate(units, all, null);
  if (estimate === null) return { estimate: null, se: null, p: null };
  if (units.some((row) => row.some((u) => u != null && u.samples.some((xs) => xs.length < 2)))) return { estimate, se: null, p: null };
  const rand = generator(seed);
  const pick = (n: number): number => Math.min(Math.floor(rand() * n), n - 1);
  const resample = (xs: number[]): number => {
    let sum = 0;
    for (let i = 0; i < xs.length; i++) sum += xs[pick(xs.length)]!;
    return sum / xs.length;
  };
  const reps: number[] = [];
  for (let b = 0; b < replicates; b++) {
    const draw = all.map(() => pick(K));
    const v = pooledEstimate(units, draw, resample);
    if (v !== null) reps.push(v);
  }
  if (reps.length < 2) return { estimate, se: null, p: null };
  const m = mean(reps);
  const se = Math.sqrt(reps.reduce((a, x) => a + (x - m) ** 2, 0) / (reps.length - 1));
  return { estimate, se, p: reps.filter((x) => x <= 0).length / reps.length };
}

/**
 * A pooled difference over the scenarios `keep` admits, for `subjects`: per
 * scenario, the statistic of the arms' means (`arms`, in order); a scenario
 * where an arm has no run, or whose arms' runs are not one comparison, is
 * left out and said.
 */
export function pooled(
  table: ModuleTable,
  o: {
    subjects: readonly string[];
    keep: (s: SuiteScenario) => boolean;
    arms: readonly ArmRef[];
    stat: (means: number[]) => number;
    replicates?: number;
    seed?: number;
  },
): Pooled {
  const rows = table.scenarios.filter((t) => o.keep(t.scenario));
  const scenarios: Record<string, string[]> = {};
  const excluded: Pooled["excluded"] = [];
  const units = rows.map((t) =>
    o.subjects.map((subject): Unit | null => {
      const cells = o.arms.map((a) => cellAt(t, a, subject));
      const missing = o.arms.filter((_, i) => cells[i] === undefined || cells[i]!.n === 0);
      if (missing.length > 0) {
        excluded.push({ scenario: t.scenario.id, subject, why: `no run of ${missing.map(armText).join(", ")}`, refused: false });
        return null;
      }
      const refused = comparabilityRefusal(cells);
      if (refused !== null) {
        excluded.push({ scenario: t.scenario.id, subject, why: refused, refused: true });
        return null;
      }
      (scenarios[subject] ??= []).push(t.scenario.id);
      return { samples: cells.map((c) => c!.scores), stat: o.stat };
    }),
  );
  return { ...bootstrap(units, o.replicates, o.seed), scenarios, excluded };
}

const DIFF = (m: number[]): number => m[0]! - m[1]!;
const DOUBLE_DIFF = (m: number[]): number => m[0]! - m[1]! - (m[2]! - m[3]!);
const SAME = (m: number[]): number => m[0]!;

const inSplit = (split: SuiteSplit) => (s: SuiteScenario) => s.split === split;

/** δ̄ or Δ̄ on a split: `a` against `b`, pooled over the split's scenarios for the subjects. */
export function splitLift(table: ModuleTable, a: ArmRef, b: ArmRef, split: SuiteSplit, subjects: readonly string[]): Pooled {
  return pooled(table, { subjects, keep: inSplit(split), arms: [a, b], stat: DIFF });
}

/** The ladder number `L(m)`: the held-out lift against control, each subject weighted equally. */
export function ladderNumber(table: ModuleTable, module: string, subjects: readonly string[] = table.subjects): Pooled {
  return splitLift(table, { kind: "seeded", module }, { kind: "control" }, "heldout", subjects);
}

/** The model share for one subject: mean over the directed scenarios of `S̄(m) − S̄(alone:m)`. */
export function modelShare(table: ModuleTable, module: string, subject: string): Pooled {
  return pooled(table, { subjects: [subject], keep: (s) => s.family === "directed", arms: [{ kind: "seeded", module }, { kind: "alone", module }], stat: DIFF });
}

/** The module alone's mean score over every scenario it ran. */
export function aloneScore(table: ModuleTable, module: string): Pooled {
  // Alone has no subject; one placeholder subject reads its one cell per scenario.
  return pooled(table, { subjects: [""], keep: () => true, arms: [{ kind: "alone", module }], stat: SAME });
}

// ------------------------------------------------------------------ the ladder

export interface LadderRow {
  module: string;
  /** `L(m)`: held-out lift against control over every subject. */
  ladder: Pooled;
  /** Climb lift against control, per subject: the search signal, never the order. */
  climb: Record<string, Pooled>;
  alone: Pooled;
  /** Per subject, over the directed scenarios. */
  share: Record<string, Pooled>;
  /** Counted runs per subject, and alone. */
  n: Record<string, number>;
  aloneN: number;
}

/** Every module a run carried, ordered by `L(m)` (an undefined one last, then by name). */
export function ladderRows(table: ModuleTable): LadderRow[] {
  const rows = table.modules.map((module): LadderRow => {
    const n: Record<string, number> = {};
    for (const s of table.subjects) n[s] = table.scenarios.reduce((a, t) => a + (t.modules[module]?.[s]?.n ?? 0), 0);
    return {
      module,
      ladder: ladderNumber(table, module),
      climb: Object.fromEntries(table.subjects.map((s) => [s, splitLift(table, { kind: "seeded", module }, { kind: "control" }, "climb", [s])])),
      alone: aloneScore(table, module),
      share: Object.fromEntries(table.subjects.map((s) => [s, modelShare(table, module, s)])),
      n,
      aloneN: table.scenarios.reduce((a, t) => a + (t.alone[module]?.n ?? 0), 0),
    };
  });
  return rows.sort((a, b) => {
    const x = a.ladder.estimate;
    const y = b.ladder.estimate;
    if (x !== null && y !== null && x !== y) return y - x;
    if ((x === null) !== (y === null)) return x === null ? 1 : -1;
    return a.module.localeCompare(b.module);
  });
}

// ------------------------------------------------------------------ promotion

export type Verdict = "pass" | "fail" | "unknown";

export interface RuleReading {
  rule: 1 | 2 | 3 | 4 | 5 | 6;
  name: string;
  verdict: Verdict;
  /** The figure the rule reads, where it reads one. */
  figure?: Pooled;
  /** The figures per subject, for the rule that reads both. */
  figures?: Record<string, Pooled>;
  why: string;
}

export interface PromotionInput {
  candidate: string;
  parent: string;
  /** The primary subject (the climb target) and the hosted check. */
  primary: string;
  hosted: string;
  /** The static checks' verdict off the candidate's manifest; null when not known. */
  checksPassed: boolean | null;
  /** Whether its files are within the size caps; null when not known. */
  withinCaps: boolean | null;
}

export interface Promotion {
  /** `promote` when all six pass; `hold` when 1–3 pass and 4 fails ("plays by itself"); `reject` on any other failure; `undecided` while a rule cannot be read. */
  outcome: "promote" | "hold" | "reject" | "undecided";
  rules: RuleReading[];
}

/** "At least −1 SE": the figure is read, and is not below minus its own standard error. */
function notBelowOneSe(f: Pooled): Verdict {
  if (f.estimate === null || f.se === null) return "unknown";
  return f.estimate >= -f.se ? "pass" : "fail";
}

function figureText(f: Pooled): string {
  if (f.estimate === null) return "no scenario to read it on";
  return `${f.estimate >= 0 ? "+" : ""}${f.estimate.toFixed(3)}${f.se === null ? ", SE undefined" : ` ± ${f.se.toFixed(3)} SE`}`;
}

/**
 * The six rules a candidate must meet to replace the champion (its parent):
 *
 * 1. on the climb split, the primary subject's `δ̄` is above 0 with a one-sided bootstrap p below 0.1;
 * 2. on the held-out split, `δ̄` is at least −1 SE for both subjects;
 * 3. on the climb split, the hosted subject's `δ̄` is at least −1 SE;
 * 4. the model share does not shrink: on the directed scenarios,
 *    `(S̄(c) − S̄(alone:c)) − (S̄(p) − S̄(alone:p))` is at least −1 SE, over both subjects weighted equally;
 * 5. the static checks pass;
 * 6. the files are within the size caps.
 */
export function promotion(table: ModuleTable, input: PromotionInput): Promotion {
  const c: ArmRef = { kind: "seeded", module: input.candidate };
  const p: ArmRef = { kind: "seeded", module: input.parent };
  const rules: RuleReading[] = [];

  const r1 = splitLift(table, c, p, "climb", [input.primary]);
  rules.push({
    rule: 1,
    name: "climb improvement, primary subject",
    figure: r1,
    verdict: r1.estimate === null || r1.p === null ? "unknown" : r1.estimate > 0 && r1.p < PROMOTION_P ? "pass" : "fail",
    why: `δ̄ ${figureText(r1)}${r1.p === null ? "" : `, p ${r1.p.toFixed(3)}`} (above 0 with p below ${PROMOTION_P})`,
  });

  const r2 = Object.fromEntries([input.primary, input.hosted].map((s) => [s, splitLift(table, c, p, "heldout", [s])]));
  const v2 = Object.values(r2).map(notBelowOneSe);
  rules.push({
    rule: 2,
    name: "held-out, both subjects",
    figures: r2,
    verdict: v2.includes("fail") ? "fail" : v2.includes("unknown") ? "unknown" : "pass",
    why: Object.entries(r2)
      .map(([s, f]) => `${s} δ̄ ${figureText(f)}`)
      .join("; ")
      .concat(" (each at least −1 SE)"),
  });

  const r3 = splitLift(table, c, p, "climb", [input.hosted]);
  rules.push({ rule: 3, name: "climb, hosted subject", figure: r3, verdict: notBelowOneSe(r3), why: `δ̄ ${figureText(r3)} (at least −1 SE)` });

  const r4 = pooled(table, { subjects: [input.primary, input.hosted], keep: (s) => s.family === "directed", arms: [c, { kind: "alone", module: input.candidate }, p, { kind: "alone", module: input.parent }], stat: DOUBLE_DIFF });
  rules.push({ rule: 4, name: "model share does not shrink", figure: r4, verdict: notBelowOneSe(r4), why: `share(c) − share(p) ${figureText(r4)} on the directed scenarios (at least −1 SE)` });

  const known = (b: boolean | null): Verdict => (b === null ? "unknown" : b ? "pass" : "fail");
  rules.push({ rule: 5, name: "the checks pass", verdict: known(input.checksPassed), why: input.checksPassed === null ? "not known: the candidate's manifest was not read" : input.checksPassed ? "passed" : "failed" });
  rules.push({ rule: 6, name: "size within the caps", verdict: known(input.withinCaps), why: input.withinCaps === null ? "not known: the candidate's manifest was not read" : input.withinCaps ? "within" : "over" });

  // Rule 4 alone holds rather than rejects; every other rule must pass.
  const gate = rules.filter((r) => r.rule !== 4).map((r) => r.verdict);
  const share = rules[3]!.verdict;
  let outcome: Promotion["outcome"];
  if (gate.includes("fail")) outcome = "reject";
  else if (gate.includes("unknown") || share === "unknown") outcome = "undecided";
  else outcome = share === "pass" ? "promote" : "hold";
  return { outcome, rules };
}
