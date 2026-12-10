/**
 * `bun wb inspect campaign`: each column of a row, the baseline differences,
 * a campaign still in flight, an empty one, a party, a version the store row
 * moved on from, and then the whole command over runs the runner's own
 * `Trajectory` and the stack's own `SessionWriter` wrote, read off the files
 * and off the derived store alike.
 */

import { describe, expect, test } from "bun:test";
import { utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { emptyTraceSheet, emptyTraceState, SessionWriter, type EventRow, type TraceRow } from "@wrathbench/mcp/record";
import { loadRunConfig, type RunConfig } from "../runner/src/config";
import { campaignRef, type CampaignDefinition } from "../runner/src/campaign-def";
import { parseCampaignBlocks, type Campaign, type ProbeRun, type PublishedCampaign } from "../runner/src/campaigns";
import { Trajectory } from "../runner/src/trajectory";
import { factRecord } from "../runner/src/wake";
import { defsBlock, definition, ONE_AGENT_IMAGE, partyDefinition } from "../runner/test/fixtures/campaigns";
import {
  aggregate,
  fractionalLevel,
  formatAggregate,
  main,
  meanDiff,
  medianOf,
  otherStartOf,
  rateDiff,
  seedFigures,
  spreadOf,
  type RunEntry,
  type RunFigures,
} from "./inspect-campaign";
import { costFigures, costLine, main as inspectRunMain, newCost, type ProgramScan, type ProgramVersion } from "./inspect-run";
import { memoryStore } from "./inspect-memory-store";
import { tempDirs } from "./temp-dirs";

const tmp = tempDirs();
const MIN = 60_000;
const NOW = Date.UTC(2030, 0, 2, 12, 0, 0);
const TOKEN = "ab12".repeat(16);

/** Two arms, control and a treatment, on one cell, to level 5: the shape a baseline difference is read on. */
const DEF: CampaignDefinition = definition({
  id: "probe",
  cells: [
    { id: "a", race: 1, class: 1 },
    { id: "b", race: 3, class: 2 },
  ],
  arms: [
    { id: "control", image: ONE_AGENT_IMAGE },
    { id: "treat", image: ONE_AGENT_IMAGE },
  ],
  stopAtLevel: 5,
  resume: false,
});

function blocks(defs: CampaignDefinition[], rows: Record<string, unknown>): { pub: PublishedCampaign[]; rows: Campaign[] } {
  const b = parseCampaignBlocks(defsBlock(...defs), rows);
  return { pub: b.definitions, rows: b.campaigns };
}

const B = blocks([DEF, { ...DEF, version: 2 }], { probe: { version: 1, assignments: [{ model: "m-a", runsPerCell: 3 }] } });
const PUB = B.pub.find((p) => p.ref === "probe@1")!;
const ROW = B.rows[0]!;

function figures(over: Partial<RunFigures> = {}): RunFigures {
  return {
    characters: [{ character: "Testwick", level: 4, fraction: 4.5 }],
    minutesToEnd: null,
    cost: { usd: 0.1, basis: "provider", input: 1000, output: 100 },
    snippets: { errors: 1, results: 10 },
    tools: { errors: 0, results: 5 },
    seed: null,
    source: "the files: --files",
    ...over,
  };
}

let seq = 0;
/** A run of the version: ended and counted unless said otherwise. */
function run(o: { cell?: string; ref?: string; arm?: string; verdict?: string; counted?: boolean; live?: boolean; reached?: boolean; party?: { id: string; size: number }; figures?: RunFigures | null; model?: string }): RunEntry {
  seq++;
  const verdict = o.verdict ?? (o.live === true ? "live" : "episode-limit");
  const live = o.live ?? (verdict === "live" || verdict === "paused");
  const counted = o.counted ?? !live;
  const probe: ProbeRun = {
    campaign: "probe",
    version: 1,
    cell: o.cell ?? "a",
    ref: o.ref ?? "m-a",
    arm: o.arm ?? "control",
    counted,
    live,
    terminationReason: live ? null : verdict,
    reached: o.reached ?? false,
    ...(o.party !== undefined ? { party: o.party } : {}),
  };
  return {
    runId: `run-${String(seq).padStart(3, "0")}`,
    cell: probe.cell,
    ref: probe.ref,
    arm: probe.arm,
    model: o.model ?? "test/model",
    startedAt: seq,
    archived: false,
    probe,
    verdict,
    figures: o.figures === undefined ? (counted ? figures() : null) : o.figures,
  };
}

const rowFor = (rows: ReturnType<typeof aggregate>["rows"], cell: string, arm: string, ref = "m-a") => rows.find((r) => r.cell === cell && r.arm === arm && r.ref === ref)!;

describe("the figures", () => {
  test("a spread, a median that is a value some attempt had, and a level with its fraction", () => {
    expect(spreadOf([])).toEqual({ n: 0, mean: null, sd: null, min: null, max: null });
    expect(spreadOf([4])).toEqual({ n: 1, mean: 4, sd: null, min: 4, max: 4 });
    const s = spreadOf([5, 6, 7]);
    expect(s.mean).toBe(6);
    expect(s.sd).toBeCloseTo(1, 10);
    expect(medianOf([30, 10, 20, 40])).toBe(20);
    expect(medianOf([])).toBeNull();
    expect(fractionalLevel(7, 600, 1200)).toBe(7.5);
    expect(fractionalLevel(7, null, 1200)).toBe(7);
    expect(fractionalLevel(7, 1300, 1200)).toBeCloseTo(7.999, 6);
    expect(fractionalLevel(null, 10, 100)).toBeNull();
  });

  test("Welch's standard error, a rate's, and none below two a side", () => {
    const d = meanDiff(spreadOf([6, 8]), spreadOf([5, 6, 7]));
    expect(d.delta).toBe(1);
    // √(2/2 + 1/3)
    expect(d.se).toBeCloseTo(Math.sqrt(1 + 1 / 3), 10);
    expect(d).toMatchObject({ n: 2, baselineN: 3 });
    expect(meanDiff(spreadOf([6]), spreadOf([5, 7])).se).toBeNull();
    expect(meanDiff(spreadOf([]), spreadOf([5, 7])).delta).toBeNull();
    const r = rateDiff({ k: 2, n: 2 }, { k: 1, n: 3 });
    expect(r.delta).toBeCloseTo(2 / 3, 10);
    expect(r.se).toBeCloseTo(Math.sqrt((1 / 3) * (2 / 3) / 3), 10);
    expect(rateDiff({ k: 1, n: 1 }, { k: 1, n: 3 }).se).toBeNull();
    expect(rateDiff({ k: 0, n: 0 }, { k: 1, n: 3 }).delta).toBeNull();
  });

  test("a run's cost is the figure `inspect run`'s cost line leads with, on every shape", () => {
    // claude-code: the CLI's total_cost_usd, and every message's tokens.
    const claude = newCost();
    claude.cli.set("s1", 0.25);
    claude.cli.set("s2", 0.5);
    claude.claude.results = 2;
    claude.claude.covering = 2;
    claude.claude.done = { input: 40_000, output: 2_000, cacheRead: null, cacheWrite: null };
    claude.claude.open = { input: 1_000, output: 3, cacheRead: null, cacheWrite: null, messages: 1, turns: 1, unresulted: 1, final: 0 };
    expect(costFigures(claude, { claude: true })).toEqual({ usd: 0.75, basis: "cli", input: 41_000, output: 2_003 });
    expect(costLine(claude, { claude: true })).toContain("$0.7500 the CLI's total_cost_usd over 2 session(s)");
    // A subscription endpoint: its tokens at list, never its usage.cost.
    const go = newCost();
    go.usage = { responses: 4, reported: 4, input: 2_000_000, output: 100_000, cacheRead: 1_000_000, cacheWrite: null, usd: 0, costed: 4 };
    const row = { id: "vendor/model", input: 1, output: 4, cacheRead: 0.1, cacheWrite: 0, basis: "test" };
    // 1M fresh at $1, 1M cached at $0.10, 0.1M out at $4.
    expect(costFigures(go, { subscription: row })).toEqual({ usd: 1.5, basis: "list", input: 2_000_000, output: 100_000 });
    expect(costLine(go, { subscription: row })).toContain("$1.50 at list (vendor/model), as-if-metered");
    expect(costFigures(go, { subscription: { none: "no row" } })).toEqual({ usd: null, basis: null, input: 2_000_000, output: 100_000 });
    // Any other: the provider's charge, or none.
    const or = newCost();
    or.usage = { responses: 3, reported: 3, input: 900, output: 90, cacheRead: null, cacheWrite: null, usd: 0.012, costed: 3 };
    expect(costFigures(or)).toEqual({ usd: 0.012, basis: "provider", input: 900, output: 90 });
    expect(costLine(or)).toContain("$0.0120 reported by the provider on 3 of 3 responses");
    or.usage = { ...or.usage, usd: null, costed: 0 };
    expect(costFigures(or)).toEqual({ usd: null, basis: null, input: 900, output: 90 });
    expect(costFigures(newCost())).toEqual({ usd: null, basis: null, input: null, output: null });
  });

  test("a seed's figures off the program record: a start on its own version in time, its load, the saves to its files", () => {
    const version = (n: number, over: Partial<ProgramVersion> = {}): ProgramVersion => ({
      n,
      written: null,
      how: null,
      loads: new Map(),
      routines: null,
      failed: null,
      starts: new Map(),
      firstStart: null,
      restarted: new Map(),
      refused: [],
      ended: new Map(),
      lastError: null,
      errors: 0,
      refusals: 0,
      ...over,
    });
    const scan = (versions: ProgramVersion[], carried: number | null): ProgramScan => ({ versions: new Map(versions.map((v) => [v.n, v])), made: versions.length, mismatch: false, carried, failedAt: [], sandboxRestarts: 0, blamed: 0, refusedUnloaded: [] });
    const t0 = 1_000_000;
    const ok = scan([version(1, { how: "carried", firstStart: t0 + 12 * MIN }), version(2, { how: "edit_file main.ts" }), version(3, { how: "write_file lib/new.ts" }), version(4, { how: "edit_file ./lib/step.ts" })], 1);
    // Twelve minutes in, five of them paused: seven active, inside ten.
    expect(seedFigures(ok, ["main.ts", "lib/step.ts"], t0, [{ from: t0 + MIN, to: t0 + 6 * MIN }], 10 * MIN)).toEqual({ startedWithin: true, loadFailed: false, edits: 2 });
    expect(seedFigures(ok, ["main.ts"], t0, [], 10 * MIN)).toEqual({ startedWithin: false, loadFailed: false, edits: 1 });
    // A start on a later version is not a start on the seed.
    const later = scan([version(1, { how: "carried" }), version(2, { how: "edit_file main.ts", firstStart: t0 + MIN })], 1);
    expect(seedFigures(later, ["main.ts"], t0, [], 10 * MIN).startedWithin).toBe(false);
    const failed = scan([version(1, { how: "carried", failed: "SyntaxError" })], 1);
    expect(seedFigures(failed, ["main.ts"], t0, [], 10 * MIN).loadFailed).toBe(true);
    expect(seedFigures(scan([], null), ["main.ts"], t0, [], 10 * MIN)).toEqual({ startedWithin: false, loadFailed: null, edits: 0 });
  });
});

describe("a row", () => {
  test("runs counted, launched, owed and in flight as the tally has them, and verdicts by kind", () => {
    const runs = [run({ verdict: "level-target", reached: true }), run({ verdict: "episode-limit" }), run({ verdict: "launch-failed", counted: false }), run({ live: true }), run({ verdict: "paused" }), run({ verdict: "ownerless", counted: false })];
    const agg = aggregate(PUB, ROW, runs, { baseline: "control" });
    const r = rowFor(agg.rows, "a", "control");
    expect(r).toMatchObject({ assigned: true, want: 3, counted: 2, launched: 6, live: 2, owed: 1, settled: null });
    expect(r.verdicts).toEqual({ "level-target": 1, "episode-limit": 1, "launch-failed": 1, live: 1, paused: 1, ownerless: 1 });
    expect(r.liveRunIds).toEqual([runs[3]!.runId, `${runs[4]!.runId} (paused)`]);
    // Every square of the assignment is a row, in the definition's order, run or not.
    expect(agg.rows.map((x) => `${x.cell}/${x.arm}`)).toEqual(["a/control", "a/treat", "b/control", "b/treat"]);
    expect(rowFor(agg.rows, "b", "treat")).toMatchObject({ counted: 0, launched: 0, owed: 3, pass: { of: 0 } });
    expect(agg.progress).toMatchObject({ want: 12, done: 2, live: 2 });
  });

  test("end level per character over counted attempts: a fan-out run's characters each, an uncounted run's none", () => {
    const fanout = figures({
      characters: [
        { character: "Alfa", level: 6, fraction: 6.25 },
        { character: "Bravo", level: 5, fraction: 5.75 },
      ],
    });
    const runs = [run({ figures: figures({ characters: [{ character: "C", level: 4, fraction: 4 }] }) }), run({ figures: fanout }), run({ verdict: "adapter-error", counted: false, figures: figures({ characters: [{ character: "X", level: 60, fraction: 60 }] }) })];
    const r = rowFor(aggregate(PUB, ROW, runs, { baseline: null }).rows, "a", "control");
    expect(r.level.n).toBe(3);
    expect(r.level.mean).toBeCloseTo(16 / 3, 10);
    expect(r.level.min).toBe(4);
    expect(r.level.max).toBe(6.25);
  });

  test("the pass rate to the end and the median minutes to it, over the reached", () => {
    const runs = [run({ verdict: "level-target", reached: true, figures: figures({ minutesToEnd: 40 }) }), run({ verdict: "level-target", reached: true, figures: figures({ minutesToEnd: 20 }) }), run({ verdict: "episode-limit" }), run({ verdict: "idle", reached: false })];
    const r = rowFor(aggregate(PUB, ROW, runs, { baseline: null }).rows, "a", "control");
    expect(r.pass).toEqual({ reached: 2, of: 4, rate: 0.5 });
    expect(r.minutesToEnd).toEqual({ median: 20, n: 2 });
  });

  test("cost and tokens per run, a run with no figure left out of the mean, and whose figure each is", () => {
    const runs = [
      run({ figures: figures({ cost: { usd: 0.2, basis: "provider", input: 2000, output: 200 } }) }),
      run({ figures: figures({ cost: { usd: 0.4, basis: "cli", input: 4000, output: 400 } }) }),
      run({ figures: figures({ cost: { usd: null, basis: null, input: 6000, output: 600 } }) }),
    ];
    const r = rowFor(aggregate(PUB, ROW, runs, { baseline: null }).rows, "a", "control");
    expect(r.usd.n).toBe(2);
    expect(r.usd.mean).toBeCloseTo(0.3, 10);
    expect(r.usd.bases).toEqual({ provider: 1, cli: 1 });
    expect(r.tokensIn).toMatchObject({ n: 3, mean: 4000 });
    expect(r.tokensOut).toMatchObject({ n: 3, mean: 400 });
  });

  test("snippet and tool error rates pooled over the counted runs", () => {
    const runs = [run({ figures: figures({ snippets: { errors: 3, results: 10 }, tools: { errors: 1, results: 20 } }) }), run({ figures: figures({ snippets: { errors: 1, results: 30 }, tools: { errors: 0, results: 0 } }) })];
    const r = rowFor(aggregate(PUB, ROW, runs, { baseline: null }).rows, "a", "control");
    expect(r.snippets).toEqual({ errors: 4, results: 40, rate: 0.1 });
    expect(r.tools).toEqual({ errors: 1, results: 20, rate: 0.05 });
  });

  test("seeded runs: starts on the seed in time, its load failures, the saves to its files", () => {
    const runs = [
      run({ figures: figures({ seed: { startedWithin: true, loadFailed: false, edits: 0 } }) }),
      run({ figures: figures({ seed: { startedWithin: false, loadFailed: true, edits: 3 } }) }),
      run({ figures: figures({ seed: { startedWithin: true, loadFailed: null, edits: 1 } }) }),
      run({ figures: figures() }),
    ];
    const r = rowFor(aggregate(PUB, ROW, runs, { baseline: null }).rows, "a", "control");
    expect(r.seed).toEqual({ runs: 3, startedWithin: 2, loadFailed: 1, loadUnknown: 1, edited: 2, edits: 4 });
    expect(rowFor(aggregate(PUB, ROW, [run({})], { baseline: null }).rows, "a", "control").seed).toBeNull();
  });

  test("each arm against the baseline in its own cell and assignment, with n and the standard error", () => {
    const lv = (fraction: number, reached: boolean, usd: number, arm: string): RunEntry =>
      run({ arm, verdict: reached ? "level-target" : "episode-limit", reached, figures: figures({ characters: [{ character: "C", level: Math.floor(fraction), fraction }], cost: { usd, basis: "provider", input: 1, output: 1 } }) });
    const runs = [lv(5, true, 1, "control"), lv(6, false, 2, "control"), lv(7, false, 3, "control"), lv(6, true, 2, "treat"), lv(8, true, 2, "treat"), run({ cell: "b", arm: "treat" })];
    const agg = aggregate(PUB, ROW, runs, { baseline: "control" });
    const t = rowFor(agg.rows, "a", "treat");
    expect(t.vsBaseline!.arm).toBe("control");
    expect(t.vsBaseline!.level.delta).toBeCloseTo(1, 10);
    expect(t.vsBaseline!.level.se).toBeCloseTo(Math.sqrt(1 + 1 / 3), 10);
    expect(t.vsBaseline!.pass.delta).toBeCloseTo(2 / 3, 10);
    expect(t.vsBaseline!.pass.se).toBeCloseTo(Math.sqrt((1 / 3) * (2 / 3) / 3), 10);
    expect(t.vsBaseline!.usd).toMatchObject({ delta: 0, n: 2, baselineN: 3 });
    expect(rowFor(agg.rows, "a", "control").vsBaseline).toBeNull();
    // Cell b's control has no run: a difference of nothing is no number.
    expect(rowFor(agg.rows, "b", "treat").vsBaseline!.level).toMatchObject({ delta: null, se: null, n: 1, baselineN: 0 });
    // Without a baseline, no row is compared.
    expect(aggregate(PUB, ROW, runs, { baseline: null }).rows.every((r) => r.vsBaseline === null)).toBe(true);
    const lines: string[] = [];
    formatAggregate(DEF, agg, { runs: false, withinMinutes: 10 }, (l) => lines.push(l));
    expect(lines).toContain("  vs control level +1.00 ± 1.15 SE (n 2 vs 3) · pass +66.7 pts ± 27.2 pts SE (n 2 vs 3) · cost +$0.00 ± $0.5774 SE (n 2 vs 3)");
  });

  test("an arm no model drives, on its own assignment, against the cell's one baseline row, named; a filtered row keeps its comparison", () => {
    const alone = blocks([DEF], { probe: { version: 1, assignments: [{ model: "m-a", runsPerCell: 2 }, { model: "module-alone", runsPerCell: 2, arms: ["treat"] }] } });
    const lv = (ref: string, arm: string, fraction: number): RunEntry => run({ ref, arm, figures: figures({ characters: [{ character: "C", level: Math.floor(fraction), fraction }] }) });
    const runs = [lv("m-a", "control", 4), lv("m-a", "control", 6), lv("module-alone", "treat", 3), lv("module-alone", "treat", 3)];
    const agg = aggregate(alone.pub[0]!, alone.rows[0]!, runs, { baseline: "control", filters: { cell: "a", arm: "treat" } });
    expect(agg.rows.map((r) => r.ref)).toEqual(["m-a", "module-alone"]);
    const m = agg.rows.find((r) => r.ref === "module-alone")!;
    expect(m.vsBaseline).toMatchObject({ arm: "control", ref: "m-a", level: { delta: -2, n: 2, baselineN: 2 } });
    const lines: string[] = [];
    formatAggregate(DEF, agg, { runs: false, withinMinutes: 10 }, (l) => lines.push(l));
    expect(lines.find((l) => l.startsWith("  vs control (m-a's)"))).toMatch(/^  vs control \(m-a's\) level -2\.00 ± 1\.00 SE \(n 2 vs 2\)/);
  });

  test("rows run cell, then assignment in the row's order, then arm; runs' own refs after", () => {
    const two = blocks([DEF], { probe: { version: 1, assignments: [{ model: "m-b", runsPerCell: 1 }, { model: "m-a", runsPerCell: 1 }] } });
    const agg = aggregate(two.pub[0]!, two.rows[0]!, [run({ ref: "m-z", cell: "b" })], { baseline: null });
    expect(agg.rows.map((r) => `${r.cell}/${r.ref}/${r.arm}`)).toEqual(["a/m-b/control", "a/m-b/treat", "a/m-a/control", "a/m-a/treat", "b/m-b/control", "b/m-b/treat", "b/m-a/control", "b/m-a/treat", "b/m-z/control"]);
  });

  test("an assignment whose roster entry is gone owes nothing, as the scheduler and the page read it", () => {
    const two = blocks([DEF], { probe: { version: 1, assignments: [{ model: "m-a", runsPerCell: 2 }, { model: "retired", runsPerCell: 2 }] } });
    const agg = aggregate(two.pub[0]!, two.rows[0]!, [run({ ref: "retired" })], { baseline: null, catalog: ["m-a"] });
    expect(agg.rows.filter((r) => r.ref === "retired").map((r) => `${r.cell}/${r.arm}/${r.assigned}/${r.owed}/${r.counted}`)).toEqual(["a/control/false/null/1"]);
    expect(agg.progress).toMatchObject({ want: 8, done: 0 });
    // Without a catalog (no config store's roster), the row's assignments stand.
    expect(aggregate(two.pub[0]!, two.rows[0]!, [], { baseline: null }).progress.want).toBe(16);
  });

  test("in flight: live and paused runs are listed and in no figure", () => {
    const runs = [run({ verdict: "level-target", reached: true, figures: figures({ minutesToEnd: 30 }) }), run({ live: true, figures: null }), run({ verdict: "paused", figures: null })];
    const agg = aggregate(PUB, ROW, runs, { baseline: null });
    const r = rowFor(agg.rows, "a", "control");
    expect(r).toMatchObject({ counted: 1, live: 2, pass: { reached: 1, of: 1 }, level: { n: 1 } });
    const lines: string[] = [];
    formatAggregate(DEF, agg, { runs: true, withinMinutes: 10 }, (l) => lines.push(l));
    expect(lines.find((l) => l.startsWith("  in flight"))).toBe(`  in flight ${runs[1]!.runId} ${runs[2]!.runId} (paused) (left out of every figure)`);
    expect(lines.find((l) => l.startsWith("  run ids"))).toBe(`  run ids   ${runs.map((x) => x.runId).join(" ")}`);
  });

  test("an empty campaign: its assigned squares with nothing in them, or no row at all", () => {
    const agg = aggregate(PUB, ROW, [], { baseline: "control" });
    expect(agg.rows).toHaveLength(4);
    expect(agg.rows.every((r) => r.counted === 0 && r.launched === 0 && r.owed === 3 && r.level.n === 0 && r.pass.rate === null)).toBe(true);
    const lines: string[] = [];
    formatAggregate(DEF, agg, { runs: false, withinMinutes: 10 }, (l) => lines.push(l));
    expect(lines.filter((l) => l === "  figures   none: no counted run yet")).toHaveLength(4);
    const none = aggregate(PUB, undefined, [], { baseline: null });
    expect(none.rows).toEqual([]);
    const empty: string[] = [];
    formatAggregate(DEF, none, { runs: false, withinMinutes: 10 }, (l) => empty.push(l));
    expect(empty[0]).toMatch(/^no row: no assignment names this version/);
  });

  test("a version the store row moved on from, and runs with no row at all: counted from the runs, nothing owed", () => {
    const pub2 = B.pub.find((p) => p.ref === "probe@2")!;
    const r2 = { ...run({ verdict: "level-target", reached: true }), probe: { ...run({}).probe, version: 2 } };
    const agg = aggregate(pub2, ROW, [r2], { baseline: null });
    expect(agg.rows).toHaveLength(1);
    expect(agg.rows[0]).toMatchObject({ assigned: false, want: null, owed: null, counted: 1, launched: 1 });
    const loose = aggregate(PUB, undefined, [run({ ref: "m-b" })], { baseline: null });
    expect(loose.rows.map((r) => `${r.ref}/${r.cell}/${r.arm}`)).toEqual(["m-b/a/control"]);
    expect(loose.rows[0]).toMatchObject({ counted: 1, owed: null });
  });

  test("a run with no square stamp is in no row, and named", () => {
    const stray = { ...run({}), arm: null, probe: { ...run({}).probe, arm: null } };
    const agg = aggregate(PUB, ROW, [stray], { baseline: null });
    expect(agg.unplaced).toEqual([stray.runId]);
    expect(agg.rows.every((r) => r.launched === 0)).toBe(true);
  });

  test("filters keep the rows of one cell, arm or model", () => {
    const runs = [run({ model: "vendor/x" }), run({ cell: "b", arm: "treat" })];
    expect(aggregate(PUB, ROW, runs, { baseline: null, filters: { cell: "b" } }).rows.map((r) => r.arm)).toEqual(["control", "treat"]);
    expect(aggregate(PUB, ROW, runs, { baseline: null, filters: { arm: "treat", cell: "a" } }).rows).toHaveLength(1);
    expect(aggregate(PUB, ROW, runs, { baseline: null, filters: { model: "vendor/x" } }).rows.map((r) => `${r.cell}/${r.arm}`)).toEqual(["a/control"]);
    expect(aggregate(PUB, ROW, runs, { baseline: null, filters: { model: "m-a" } }).rows).toHaveLength(4);
    expect(aggregate(PUB, ROW, runs, { baseline: null, filters: { model: "nobody" } }).rows).toEqual([]);
  });

  test("a party: an attempt is its members, counted as the tally counts it, its cost summed, its level per member", () => {
    const pdef = partyDefinition({ id: "probe", version: 1 });
    const pb = blocks([pdef], { probe: { version: 1, accounts: ["P1", "P2", "P3", "P4", "P5"], assignments: [{ model: "m-a", runsPerCell: 2 }] } });
    const member = (party: string, verdict: string, reached: boolean, fraction: number): RunEntry =>
      run({ cell: "party", arm: "base", verdict, reached, counted: verdict !== "launch-failed", party: { id: party, size: 5 }, figures: figures({ characters: [{ character: "M", level: Math.floor(fraction), fraction }], cost: { usd: 0.1, basis: "provider", input: 10, output: 1 }, minutesToEnd: reached ? 50 : null }) });
    const runs = [
      ...[20.5, 20.25, 21, 20, 20.75].map((f, i) => member("p1", i === 0 ? "kill-target" : "party-ended", true, f)),
      ...[0, 1, 2, 3].map(() => member("p2", "episode-limit", false, 20)),
      member("p2", "launch-failed", false, 20),
    ];
    const agg = aggregate(pb.pub[0]!, pb.rows[0]!, runs, { baseline: null });
    const r = agg.rows[0]!;
    expect(r).toMatchObject({ counted: 1, launched: 2, owed: 1 });
    expect(r.pass).toEqual({ reached: 1, of: 1, rate: 1 });
    expect(r.usd).toMatchObject({ n: 1 });
    expect(r.usd.mean).toBeCloseTo(0.5, 10);
    expect(r.level.n).toBe(5);
    expect(r.minutesToEnd).toEqual({ median: 50, n: 1 });
    const lines: string[] = [];
    formatAggregate(pdef, agg, { runs: false, withinMinutes: 10 }, (l) => lines.push(l));
    expect(lines.find((l) => l.startsWith("  pass"))).toMatch(/^  pass      1\/1 attempt\(s\) reached the end/);
  });

  test("another start: a counted run's, named by what it ran as; an uncounted run's on the --runs line alone", () => {
    const found = (cell: string, launched: { race: number | null; class: number | null }, observed: { race: number | null; class: number | null } | null, member: string | null = null) => ({
      entry: { cell },
      start: { launched, observed, member },
    }) as Parameters<typeof otherStartOf>[1];
    // The record answers: a match is nothing, another start is what it played; with no record, the launch.
    expect(otherStartOf(DEF, found("a", { race: 1, class: 1 }, { race: 1, class: 1 }))).toBeUndefined();
    expect(otherStartOf(DEF, found("a", { race: 1, class: 1 }, { race: 1, class: 4 }))).toEqual({ start: { race: 1, class: 4 }, seen: "record", pinned: { race: 1, class: 1 } });
    expect(otherStartOf(DEF, found("a", { race: 2, class: 1 }, null))).toEqual({ start: { race: 2, class: 1 }, seen: "launch", pinned: { race: 1, class: 1 } });
    // A party member is held to its own start, not the cell's (the leader's).
    const pdef = partyDefinition({ id: "probe", version: 1 });
    expect(otherStartOf(pdef, found("party", { race: 3, class: 2 }, { race: 3, class: 2 }, "paladin"))).toBeUndefined();
    expect(otherStartOf(pdef, found("party", { race: 3, class: 2 }, { race: 3, class: 1 }, "paladin"))).toMatchObject({ pinned: { race: 3, class: 2 } });

    const off = { start: { race: 1, class: 4 }, seen: "record" as const, pinned: { race: 1, class: 1 } };
    const runs = [run({}), { ...run({}), otherStart: off }, { ...run({ verdict: "launch-failed", counted: false }), otherStart: { ...off, start: { race: 2, class: 1 }, seen: "launch" as const } }];
    const agg = aggregate(PUB, ROW, runs, { baseline: null });
    expect(rowFor(agg.rows, "a", "control").otherStart).toEqual({ runs: 1, of: 2, ran: [{ runId: runs[1]!.runId, ...off }] });
    const lines: string[] = [];
    formatAggregate(DEF, agg, { runs: true, withinMinutes: 10, otherStarts: runs.filter((r) => r.otherStart !== undefined).map((r) => ({ runId: r.runId, ...r.otherStart! })) }, (l) => lines.push(l));
    expect(lines.find((l) => l.startsWith("  start"))).toBe(`  start     1/2 counted run(s) not the pinned start: ${runs[1]!.runId} played race 1 class 4 (pinned race 1 class 1)`);
    expect(lines.find((l) => l.startsWith("  run ids"))).toBe(`  run ids   ${runs[0]!.runId} ${runs[1]!.runId} (played race 1 class 4) ${runs[2]!.runId} (launched as race 2 class 1)`);
  });
});

// ------------------------------------------------------------------ the command over real records

/** A key row of a v1 trace, with the xp to the next level. */
function key(ts: number, level: number, xp: number, xpMax: number): TraceRow {
  return { ts, kind: "key", map: 0, x: -9000, y: 400, z: 52, o: 0, data: { ...emptyTraceState(), ...emptyTraceSheet(), level, xp, xpMax, zone: 12 } } as TraceRow;
}

interface Shape {
  arm: string;
  /** Where its character ends, and when it got to level 5 (minutes from the start), if it did. */
  end: { level: number; xp: number };
  dingAt?: number;
  termination: string | null;
  /** Minutes of a pause and its resume. */
  pause?: [number, number];
  snippetErrors: number;
  usd: number;
  seed?: boolean;
  live?: boolean;
  /** The character its record shows, as the server reported it: the cell's start unless said; null is none in the world. */
  character?: { race: number; class: number } | null;
}

/** One v1 probe run, written as the runner and the stack write one. */
async function makeRun(runsDir: string, runId: string, s: Shape): Promise<void> {
  const dir = join(runsDir, runId);
  const t0 = NOW - 60 * MIN;
  let clock = t0;
  const traj = new Trajectory(dir, { now: () => clock });
  const seed = s.seed === true ? { id: "starter", hash: "c0ffee".repeat(10) + "abcd", files: ["main.ts"] } : undefined;
  const config = { ...loadRunConfig({ driver: "stub" }), runId, token: TOKEN, runsDir, character: "Testwick", model: "test/model", account: "TESTACCT", driver: "openai", campaign: "probe", campaignVersion: 1, cell: "a", race: 1, class: 1, ref: "m-a", arm: s.arm, ...(seed !== undefined ? { seed } : {}) } as RunConfig;
  await traj.writeMeta({ runId, harnessVersion: "harness-test", startedAt: t0, config, comparability: { episode: "probing" } as never });
  traj.setCharacter(runId, "Testwick");
  const writer = new SessionWriter({ dir: join(dir, "session"), id: "5e5510aa0c0ffee2", stack: { version: "test" }, now: () => clock, log: () => {} });
  writer.open();
  // What the model created: the fixed loop only tells it the pin, so the record may show another start.
  const character = s.character === null ? null : { guid: "7", name: "Testwick", ...(s.character ?? { race: 1, class: 1 }) };
  const drain = (rows: TraceRow[], events: EventRow[] = []) => ({ trace: { rows, dropped: 0 }, events: { rows: events, dropped: 0 }, nearby: { rows: [], dropped: 0, through: 0 }, moves: [], character, stream: { connected: true, events: 1, seq: 1 } });
  writer.ingest(drain([key(t0, 4, 100, 1000)]));
  if (seed !== undefined) {
    clock = t0 + 30_000;
    traj.append(factRecord({ kind: "loaded", ts: clock, deploy: 1, routines: ["play"], restarted: [], dropped: [], by: "carried" }));
    clock = t0 + 3 * MIN;
    traj.append({ t: "tool_call", turn: 1, name: "start_routine", args: { name: "play" } });
    traj.append({ t: "tool_result", turn: 1, name: "start_routine", isError: false, text: "started play on deploy 1" });
    clock = t0 + 15 * MIN;
    traj.append({ t: "tool_call", turn: 2, name: "edit_file", args: { path: "main.ts" } });
    traj.append(factRecord({ kind: "loaded", ts: clock, deploy: 2, routines: ["play"], restarted: [], dropped: [], by: "save" }));
    traj.append({ t: "tool_result", turn: 2, name: "edit_file", isError: false, text: "edited main.ts (1 replacement)\nloaded: deploy 2 · routines: play" });
  }
  for (let i = 0; i < 10; i++) {
    clock = t0 + (4 + i) * MIN;
    traj.append({ t: "snippet", turn: 10 + i, code: "return 1;" });
    traj.append({ t: "snippet_result", turn: 10 + i, name: "run_snippet", isError: i < s.snippetErrors, text: i < s.snippetErrors ? "error (5ms)\nError: moveTo target_off_mesh" : "ok (5ms)" });
    traj.append({ t: "tool_call", turn: 10 + i, name: "state_summary", args: {} });
    traj.append({ t: "tool_result", turn: 10 + i, name: "state_summary", isError: i === 0, text: "ok" });
    traj.append({ t: "response", turn: 10 + i, message: { role: "assistant", content: "Going on." }, usage: { prompt_tokens: 1000, completion_tokens: 100, cost: s.usd / 10 } });
  }
  if (s.pause !== undefined) {
    clock = t0 + s.pause[0] * MIN;
    traj.append({ t: "pause", reason: "rate-limited" });
    clock = t0 + s.pause[1] * MIN;
    traj.append({ t: "resume" });
  }
  if (s.dingAt !== undefined) {
    clock = t0 + s.dingAt * MIN;
    writer.ingest(drain([{ ts: clock, kind: "state", data: { level: 5, xp: 0 } } as TraceRow], [{ ts: clock, kind: "level", from: 4, to: 5 }]));
  }
  clock = t0 + 50 * MIN;
  writer.ingest(drain([{ ts: clock, kind: "state", data: { level: s.end.level, xp: s.end.xp } } as TraceRow]));
  if (s.termination !== null) await traj.setTermination(runId, s.termination as never);
  traj.close();
  if (s.live === true) {
    clock = NOW - 2_000;
    writer.ingest(null);
    const hb = join(dir, "heartbeat");
    writeFileSync(hb, "a-host 1\n");
    utimesSync(hb, (NOW - 5_000) / 1000, (NOW - 5_000) / 1000);
    utimesSync(join(dir, "trajectory.jsonl"), (NOW - 5_000) / 1000, (NOW - 5_000) / 1000);
  } else await writer.close();
}

/**
 * One fan-out probe run, one agent driving two characters each with its own
 * record: Alfa gets to level 5 twenty minutes in, Bravo ends at 4 and a
 * quarter.
 */
async function makeFanoutRun(runsDir: string, runId: string): Promise<void> {
  const dir = join(runsDir, runId);
  const t0 = NOW - 60 * MIN;
  let clock = t0;
  const traj = new Trajectory(dir, { now: () => clock });
  const config = { ...loadRunConfig({ driver: "stub" }), runId, token: TOKEN, runsDir, character: "Alfa", model: "test/model", account: "FANA", driver: "openai", campaign: "probe", campaignVersion: 1, cell: "b", race: 3, class: 2, ref: "m-a", arm: "control", fanout: { characters: 2, accounts: ["FANA", "FANB"] } } as RunConfig;
  await traj.writeMeta({ runId, harnessVersion: "harness-test", startedAt: t0, config, comparability: { episode: "probing" } as never });
  const writers = ["Alfa", "Bravo"].map((name, i) => {
    const w = new SessionWriter({ dir: join(dir, "sessions", name), id: `fa0f0f0f0f0f0f0${i}`, stack: { version: "test" }, now: () => clock, log: () => {} });
    w.open();
    return { w, character: { guid: String(900 + i), name, race: 1, class: 1 } };
  });
  const drain = (character: { guid: string; name: string; race: number; class: number }, rows: TraceRow[], events: EventRow[] = []) => ({ trace: { rows, dropped: 0 }, events: { rows: events, dropped: 0 }, nearby: { rows: [], dropped: 0, through: 0 }, moves: [], character, stream: { connected: true, events: 1, seq: 1 } });
  for (const x of writers) x.w.ingest(drain(x.character, [key(t0, 4, 100, 1000)]));
  for (let i = 0; i < 4; i++) {
    clock = t0 + (2 + i) * MIN;
    traj.append({ t: "tool_call", turn: i + 1, name: "state_summary", args: {} });
    traj.append({ t: "tool_result", turn: i + 1, name: "state_summary", isError: false, text: "ok" });
    traj.append({ t: "response", turn: i + 1, message: { role: "assistant", content: "Both on." }, usage: { prompt_tokens: 500, completion_tokens: 50, cost: 0.005 } });
  }
  clock = t0 + 20 * MIN;
  writers[0]!.w.ingest(drain(writers[0]!.character, [{ ts: clock, kind: "state", data: { level: 5, xp: 0 } } as TraceRow], [{ ts: clock, kind: "level", from: 4, to: 5 }]));
  clock = t0 + 21 * MIN;
  writers[1]!.w.ingest(drain(writers[1]!.character, [{ ts: clock, kind: "state", data: { level: 4, xp: 250 } } as TraceRow]));
  await traj.setTermination(runId, "level-target" as never);
  traj.close();
  for (const x of writers) await x.w.close();
}

const RUNS = tmp("inspect-campaign-");
await makeRun(RUNS, "probe-c1", { arm: "control", end: { level: 5, xp: 0 }, dingAt: 30, termination: "level-target", snippetErrors: 2, usd: 0.03 });
// Launched as the cell's Warrior and created a Rogue: its launch config is the pin, its record is not.
await makeRun(RUNS, "probe-c2", { arm: "control", end: { level: 4, xp: 500 }, termination: "episode-limit", snippetErrors: 0, usd: 0.01, character: { race: 1, class: 4 } });
// No character in its record: no observation, and its launch is the pin.
await makeRun(RUNS, "probe-t1", { arm: "treat", end: { level: 5, xp: 0 }, dingAt: 25, pause: [5, 10], termination: "level-target", snippetErrors: 1, usd: 0.04, seed: true, character: null });
await makeRun(RUNS, "probe-t2", { arm: "treat", end: { level: 4, xp: 900 }, termination: null, snippetErrors: 0, usd: 0.05, live: true });
await makeFanoutRun(RUNS, "probe-f1");
const STORE = await memoryStore(RUNS);
const CONFIG = { roster: { "m-a": { model: "test/model" } }, campaigns: { probe: { version: 1, assignments: [{ model: "m-a", runsPerCell: 2, arms: ["control", "treat"] }] } }, "campaign-defs": defsBlock(DEF) };

async function inspect(argv: string[], deps: Parameters<typeof main>[5] = { config: CONFIG }): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main([...argv, "--runs-dir", RUNS], {}, (l) => out.push(l), (l) => err.push(l), NOW, deps);
  return { code, out, err };
}

const line = (out: string[], from: number, label: string): string => out.slice(from).find((l) => l.startsWith(`  ${label}`)) ?? "";

describe("bun wb inspect campaign", () => {
  test("a row per square off the files, live runs listed and left out, the treatment against control", async () => {
    const r = await inspect(["probe@1", "--cell", "a"]);
    expect(r.err).toEqual([]);
    expect(r.code).toBe(0);
    expect(r.out[0]).toBe("campaign  probe@1: q");
    expect(r.out[1]).toMatch(/^source    definition: the config store \(published 2025-10-09, 0123456789ab\); the store row names it, enabled, 1 assignment\(s\)$/);
    expect(r.out[2]).toBe("          runs: 5 on disk (0 archived); figures of 3 counted run(s) read from the files (3) (no store (CLICKHOUSE_URL and WRATHBENCH_STORE_DB unset))");
    expect(r.out).toContain("end       level 5");
    expect(r.out).toContain("baseline  arm control (the default); each other arm against it in its cell and assignment, else the cell's one baseline row, named");
    const c = r.out.indexOf("a · m-a (test/model) · arm control");
    expect(c).toBeGreaterThan(0);
    expect(line(r.out, c, "runs")).toBe("  runs      counted 2 of 2 wanted, launched 2, owed 0, live 0 · episode-limit 1, level-target 1");
    // L5 and L4 with 500 of 1000: a mean of 4.75.
    expect(line(r.out, c, "level")).toBe("  level     mean 4.75 sd 0.35 · 4.50–5.00 · n 2 character(s)");
    expect(line(r.out, c, "pass")).toBe("  pass      1/2 run(s) reached the end (50%) · median 30m active to it (n 1)");
    expect(line(r.out, c, "cost")).toBe("  cost      mean $0.0200 sd $0.0141 · $0.0100–$0.0300 · n 2 run(s) · provider 2 · tokens in 10.0k out 1.0k mean (n 2)");
    expect(line(r.out, c, "errors")).toBe("  errors    snippets 2/20 (10%) · tools 2/20 (10%) (errors over results, all its counted runs)");
    const t = r.out.indexOf("a · m-a (test/model) · arm treat");
    expect(line(r.out, t, "runs")).toBe("  runs      counted 1 of 2 wanted, launched 2, owed 1, live 1 · level-target 1, live 1");
    expect(line(r.out, t, "in flight")).toBe("  in flight probe-t2 (left out of every figure)");
    // Twenty-five minutes to the ding, five of them paused.
    expect(line(r.out, t, "pass")).toBe("  pass      1/1 run(s) reached the end (100%) · median 20m active to it (n 1)");
    expect(line(r.out, t, "seed")).toBe("  seed      1 seeded run(s): 1/1 started a routine on the seed within 10m · the seed's load failed on 0/1 · 1/1 saved a seed file, 1 save(s) in all");
    // A matching run is not named, and only the square with another start has the line.
    expect(line(r.out, c, "start")).toBe("  start     1/2 counted run(s) not the pinned start: probe-c2 played race 1 class 4 (pinned race 1 class 1)");
    expect(r.out.slice(t).some((l) => l.startsWith("  start"))).toBe(false);
    expect(line(r.out, t, "vs control")).toBe("  vs control level +0.25, SE undefined (n 1 vs 2) · pass +50.0 pts, SE undefined (n 1 vs 2) · cost +$0.0200, SE undefined (n 1 vs 2)");
  });

  test("the store and the files give the same aggregates, and the cost is the one `inspect run` states", async () => {
    const files = await inspect(["probe@1", "--json", "--runs"]);
    const stored = await inspect(["probe@1", "--json", "--runs"], { config: CONFIG, store: STORE });
    expect(files.code).toBe(0);
    const a = JSON.parse(files.out[0]!);
    const b = JSON.parse(stored.out[0]!);
    expect(b.rows).toEqual(a.rows);
    expect(a.rows.find((x: { cell: string; arm: string }) => x.cell === "a" && x.arm === "control").runIds).toEqual(["probe-c1", "probe-c2"]);
    expect(a.progress).toMatchObject({ want: 8, done: 4, live: 1 });
    // The fan-out run: each character's end, and the first to the level.
    const f = a.rows.find((x: { cell: string; arm: string }) => x.cell === "b" && x.arm === "control");
    expect(f.level).toMatchObject({ n: 2, min: 4.25, max: 5 });
    expect(f.pass).toEqual({ reached: 1, of: 1, rate: 1 });
    expect(f.minutesToEnd).toEqual({ median: 20, n: 1 });
    expect(f.usd.mean).toBeCloseTo(0.02, 10);
    expect(f.runIds).toEqual(["probe-f1"]);
    // Another start off the record, by ids; a run with no character and a fan-out run have no observation and match their launch.
    expect(a.rows.find((x: { cell: string; arm: string }) => x.cell === "a" && x.arm === "control").otherStart).toEqual({
      runs: 1,
      of: 2,
      ran: [{ runId: "probe-c2", start: { race: 1, class: 4 }, seen: "record", pinned: { race: 1, class: 1 } }],
    });
    expect(a.rows.find((x: { cell: string; arm: string }) => x.cell === "a" && x.arm === "treat").otherStart).toEqual({ runs: 0, of: 1, ran: [] });
    expect(f.otherStart).toEqual({ runs: 0, of: 1, ran: [] });
    const out: string[] = [];
    await inspectRunMain(["run", "probe-c1", "--runs-dir", RUNS, "--files"], {}, (l) => out.push(l), () => {}, NOW);
    expect(out.find((l) => l.startsWith("cost"))).toContain("$0.0300 reported by the provider on 10 of 10 responses");
    expect(out.find((l) => l.startsWith("cost"))).toContain("tokens in 10.0k, out 1.0k");
  });

  test("--runs, --arm and --model narrow; an unknown arm, cell, baseline or ref is refused", async () => {
    const r = await inspect(["probe@1", "--arm", "treat", "--cell", "a", "--runs"]);
    expect(r.out.filter((l) => l.startsWith("a · "))).toEqual(["a · m-a (test/model) · arm treat"]);
    expect(r.out).toContain("  run ids   probe-t1 probe-t2");
    const c = await inspect(["probe@1", "--arm", "control", "--cell", "a", "--runs"]);
    expect(c.out).toContain("  run ids   probe-c1 probe-c2 (played race 1 class 4)");
    expect(r.out).toContain("filters   --cell a --arm treat");
    expect((await inspect(["probe@1", "--model", "nobody"])).out).toContain("no row: no assignment names this version and no run of it is on disk (or the filters leave none)");
    expect((await inspect(["probe@1", "--arm", "nope"])).code).toBe(2);
    expect((await inspect(["probe@1", "--cell", "nope"])).code).toBe(2);
    const b = await inspect(["probe@1", "--baseline", "nope"]);
    expect(b.code).toBe(2);
    expect(b.err[0]).toBe("--baseline nope: probe@1 has no such arm; its arms are control, treat");
    expect((await inspect(["probe"])).code).toBe(2);
    expect((await inspect(["probe@1", "--within", "0"])).code).toBe(2);
    expect((await inspect(["probe@1", "--bogus"])).code).toBe(2);
    const none = await inspect(["nothing@3"]);
    expect(none.code).toBe(1);
    expect(none.err[0]).toMatch(/^nothing@3 is not published in the config store, and there is no runner\/campaigns\/nothing@3\.json$/);
  });

  test("with no config store, the checkout's definition: its runs, and nothing known to be owed", async () => {
    const dir = tmp("inspect-campaign-defs-");
    writeFileSync(join(dir, `${campaignRef(DEF)}.json`), JSON.stringify(DEF));
    const r = await inspect(["probe@1", "--json"], { config: null, definitionsDir: dir });
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out[0]!);
    expect(j.definition).toMatch(/^the checkout's .*probe@1\.json \(no config store: \), so nothing is known to be owed$/);
    expect(j.rows.map((x: { cell: string; arm: string; owed: number | null }) => `${x.cell}/${x.arm}/${x.owed}`)).toEqual(["a/control/null", "a/treat/null", "b/control/null"]);
  });

  test("an empty campaign version: its squares, owed and with nothing in them", async () => {
    const def2 = { ...DEF, version: 2 };
    const config = { ...CONFIG, campaigns: { probe: { version: 2, assignments: [{ model: "m-a", runsPerCell: 1 }] } }, "campaign-defs": defsBlock(DEF, def2) };
    const r = await inspect(["probe@2"], { config });
    expect(r.code).toBe(0);
    expect(r.out).toContain("          runs: 0 on disk (0 archived); figures of 0 counted run(s) read from nothing (no store (CLICKHOUSE_URL and WRATHBENCH_STORE_DB unset))");
    expect(r.out.filter((l) => l === "  runs      counted 0 of 1 wanted, launched 0, owed 1, live 0 · no run yet")).toHaveLength(4);
    // And v1 under a row that moved on: its runs, nothing owed.
    const v1 = await inspect(["probe@1", "--json"], { config });
    expect(JSON.parse(v1.out[0]!).definition).toContain("the store row names v2, so nothing of v1 is owed");
    expect(JSON.parse(v1.out[0]!).rows.every((x: { owed: number | null }) => x.owed === null)).toBe(true);
  });
});
