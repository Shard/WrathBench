/**
 * `bun wb inspect modules` over runs the runner's own `Trajectory` and the
 * stack's own `SessionWriter` wrote: each run's arm by what it carries, its
 * score, each scenario's means, lift and standard error, the refusal across
 * two images, the runs left out and why, and the same figures off the files
 * and off the derived store.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { emptyTraceSheet, emptyTraceState, SessionWriter, type EventRow, type TraceRow } from "@wrathbench/mcp/record";
import { loadRunConfig, type RunConfig } from "../runner/src/config";
import { defsBlock, definition } from "../runner/test/fixtures/campaigns";
import { Trajectory } from "../runner/src/trajectory";
import { armOf, imageOf, main } from "./inspect-modules";
import { memoryStore } from "./inspect-memory-store";
import { tempDirs } from "./temp-dirs";

const tmp = tempDirs();
const MIN = 60_000;
const NOW = Date.UTC(2030, 0, 2, 12, 0, 0);
const TOKEN = "cd34".repeat(16);
const IMAGE = "registry.example/wb/runner:v1-t1";
const DIGEST = "sha256:" + "a1".repeat(32);
const OTHER = "sha256:" + "b2".repeat(32);
const SEED = { id: "starter", hash: "c0ffee".repeat(10) + "abcd", files: ["main.ts"] };
const MODULE = "starter@c0ffeec0ffee";

/** Three cells, a level-3 end on a thirty-minute clock, the three arms. */
const DEF = definition({
  id: "climbs",
  cells: [
    { id: "a", race: 1, class: 2 },
    { id: "b", race: 3, class: 3 },
    { id: "c", race: 2, class: 9 },
    { id: "d", race: 5, class: 5 },
    { id: "e", race: 4, class: 11 },
  ],
  arms: [
    { id: "control", image: IMAGE },
    { id: "seeded", image: IMAGE },
    { id: "alone", image: IMAGE },
  ],
  stopAtLevel: 3,
  budget: { episodeMs: 30 * MIN, idleMs: 20 * MIN, noXpMs: null, maxToolCalls: 1000 },
  resume: false,
});

const SUITE = {
  id: "fx",
  version: 1,
  note: "A fixture suite.",
  scenarios: [
    { id: "sa", definition: "climbs@1", cell: "a", split: "climb", family: "climb", score: { limitMs: 30 * MIN, progress: { kind: "level", from: 1, to: 3 } }, bounds: { map: 0, areas: [12] }, needs: ["combat"] },
    { id: "sb", definition: "climbs@1", cell: "b", split: "heldout", family: "climb", score: { limitMs: 30 * MIN, progress: { kind: "level", from: 1, to: 3 } }, bounds: { map: 0, areas: [1] }, needs: ["combat"] },
    { id: "sc", definition: "climbs@1", cell: "c", split: "climb", family: "climb", score: { limitMs: 30 * MIN, progress: { kind: "level", from: 1, to: 3 } }, bounds: { map: 1, areas: [14] }, needs: ["combat"] },
    { id: "sx", definition: "climbs@1", cell: "e", split: "climb", family: "directed", score: { limitMs: 30 * MIN, progress: { kind: "checkpoints", checkpoints: [{ event: "area", id: 141, progress: 0.5 }] } }, bounds: { map: 1, areas: [141] }, needs: ["movement"] },
  ],
};

function key(ts: number, level: number, xp: number, xpMax: number): TraceRow {
  return { ts, kind: "key", map: 0, x: -9000, y: 400, z: 52, o: 0, data: { ...emptyTraceState(), ...emptyTraceSheet(), level, xp, xpMax, zone: 12 } } as TraceRow;
}

interface Shape {
  cell: string;
  arm: "control" | "seeded" | "alone";
  subject?: string;
  /** Minutes from the start to level 3, when it got there. */
  dingAt?: number;
  /** An area its record enters, minutes from the start. */
  area?: { id: number; at: number };
  /** No image.json beside it: its launch reference names the image. */
  launchedImage?: string;
  /** Where it ends when it did not: level and xp of 1000. */
  end?: { level: number; xp: number };
  termination: string | null;
  digest?: string;
  live?: boolean;
  /** The character its record shows, when not the cell's start. */
  character?: { race: number; class: number };
}

const RACE_CLASS: Record<string, { race: number; class: number }> = { a: { race: 1, class: 2 }, b: { race: 3, class: 3 }, c: { race: 2, class: 9 }, d: { race: 5, class: 5 }, e: { race: 4, class: 11 } };

async function makeRun(runsDir: string, runId: string, s: Shape): Promise<void> {
  const dir = join(runsDir, runId);
  const t0 = NOW - 60 * MIN;
  let clock = t0;
  const traj = new Trajectory(dir, { now: () => clock });
  const seeded = s.arm !== "control";
  const driver = s.arm === "alone" ? "module" : "openai";
  const ref = s.arm === "alone" ? "ml-alone" : (s.subject ?? "ml-q");
  const config = {
    ...loadRunConfig({ driver: "stub" }),
    runId,
    token: TOKEN,
    runsDir,
    character: "Testwick",
    model: s.arm === "alone" ? "module" : "test/model",
    account: "TESTACCT",
    driver,
    campaign: "climbs",
    campaignVersion: 1,
    cell: s.cell,
    ...RACE_CLASS[s.cell]!,
    ref,
    arm: s.arm,
    image: s.launchedImage ?? IMAGE,
    ...(seeded ? { seed: SEED } : {}),
  } as RunConfig;
  await traj.writeMeta({ runId, harnessVersion: "harness-test", startedAt: t0, config, comparability: { episode: "probing" } as never });
  traj.setCharacter(runId, "Testwick");
  mkdirSync(dir, { recursive: true });
  if (s.launchedImage === undefined) writeFileSync(join(dir, "image.json"), JSON.stringify({ ref: IMAGE, digest: s.digest ?? DIGEST, pod: "p", node: "n", startedAt: t0 }));
  const writer = new SessionWriter({ dir: join(dir, "session"), id: "5e5510aa0c0ffee3", stack: { version: "test" }, now: () => clock, log: () => {} });
  writer.open();
  const character = { guid: "7", name: "Testwick", ...(s.character ?? RACE_CLASS[s.cell]!) };
  const drain = (rows: TraceRow[], events: EventRow[] = []) => ({ trace: { rows, dropped: 0 }, events: { rows: events, dropped: 0 }, nearby: { rows: [], dropped: 0, through: 0 }, moves: [], character, stream: { connected: true, events: 1, seq: 1 } });
  writer.ingest(drain([key(t0, 1, 0, 1000)]));
  for (let i = 0; i < 3; i++) {
    clock = t0 + (1 + i) * MIN;
    traj.append({ t: "tool_call", turn: i + 1, name: "state_summary", args: {} });
    traj.append({ t: "tool_result", turn: i + 1, name: "state_summary", isError: false, text: "ok" });
    // The module driver's scripted turns are responses too, billed nothing.
    traj.append({ t: "response", turn: i + 1, message: { role: "assistant", content: "On." }, usage: s.arm === "alone" ? { prompt_tokens: 0, completion_tokens: 0, cost: 0 } : { prompt_tokens: 100, completion_tokens: 10, cost: 0.001 } });
  }
  if (s.area !== undefined) {
    clock = t0 + s.area.at * MIN;
    writer.ingest(drain([], [{ ts: clock, kind: "area", from: 1, to: s.area.id }]));
  }
  if (s.dingAt !== undefined) {
    clock = t0 + s.dingAt * MIN;
    writer.ingest(drain([{ ts: clock, kind: "state", data: { level: 3, xp: 0 } } as TraceRow], [{ ts: clock, kind: "level", from: 2, to: 3 }]));
  } else if (s.end !== undefined) {
    clock = t0 + 29 * MIN;
    writer.ingest(drain([{ ts: clock, kind: "state", data: { level: s.end.level, xp: s.end.xp } } as TraceRow]));
  }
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

const RUNS = tmp("inspect-modules-");
// sa: control 0.375 (L2 and half) and 0 (L1, and a character not the pinned start); module 0.75 (L3 at 15m) and 0.9 (at 6m); alone 0.8 (at 12m).
await makeRun(RUNS, "sa-c1", { cell: "a", arm: "control", end: { level: 2, xp: 500 }, termination: "episode-limit" });
await makeRun(RUNS, "sa-c2", { cell: "a", arm: "control", end: { level: 1, xp: 0 }, termination: "episode-limit", character: { race: 1, class: 4 } });
await makeRun(RUNS, "sa-m1", { cell: "a", arm: "seeded", dingAt: 15, termination: "level-target" });
await makeRun(RUNS, "sa-m2", { cell: "a", arm: "seeded", dingAt: 6, termination: "level-target" });
await makeRun(RUNS, "sa-a1", { cell: "a", arm: "alone", dingAt: 12, termination: "level-target" });
// Left out: a failed launch, and one still in flight.
await makeRun(RUNS, "sa-m3", { cell: "a", arm: "seeded", termination: "launch-failed" });
await makeRun(RUNS, "sa-m4", { cell: "a", arm: "seeded", end: { level: 2, xp: 0 }, termination: null, live: true });
// sb, held out: control 0.25 twice (L2); module 0.6 (at 24m) and 0.7 (at 18m).
await makeRun(RUNS, "sb-c1", { cell: "b", arm: "control", end: { level: 2, xp: 0 }, termination: "episode-limit" });
await makeRun(RUNS, "sb-c2", { cell: "b", arm: "control", end: { level: 2, xp: 0 }, termination: "episode-limit" });
await makeRun(RUNS, "sb-m1", { cell: "b", arm: "seeded", dingAt: 24, termination: "level-target" });
await makeRun(RUNS, "sb-m2", { cell: "b", arm: "seeded", dingAt: 18, termination: "level-target" });
// sc: its control ran on another image, so no lift.
await makeRun(RUNS, "sc-c1", { cell: "c", arm: "control", end: { level: 2, xp: 0 }, termination: "episode-limit", digest: OTHER });
await makeRun(RUNS, "sc-m1", { cell: "c", arm: "seeded", dingAt: 10, termination: "level-target" });
// sx, checkpoints: control 0 (no area) and 0.25 (the area, half the progress); seeded 0.25 (the area,
// launched by a reference that pins the image and with no image.json: the same image) and 0.75 (L3 at 15m).
await makeRun(RUNS, "sx-c1", { cell: "e", arm: "control", end: { level: 2, xp: 0 }, termination: "episode-limit" });
await makeRun(RUNS, "sx-c2", { cell: "e", arm: "control", end: { level: 2, xp: 0 }, area: { id: 141, at: 9 }, termination: "episode-limit" });
await makeRun(RUNS, "sx-m1", { cell: "e", arm: "seeded", end: { level: 2, xp: 0 }, area: { id: 141, at: 5 }, termination: "episode-limit", launchedImage: `${IMAGE}@${DIGEST}` });
await makeRun(RUNS, "sx-m2", { cell: "e", arm: "seeded", dingAt: 15, termination: "level-target" });
// A cell the suite does not list.
await makeRun(RUNS, "sd-c1", { cell: "d", arm: "control", end: { level: 2, xp: 0 }, termination: "episode-limit" });

const SUITES = tmp("inspect-modules-suites-");
writeFileSync(join(SUITES, "fx@1.json"), JSON.stringify(SUITE));
const CONFIG = { roster: {}, campaigns: {}, "campaign-defs": defsBlock(DEF) };
const STORE = await memoryStore(RUNS);

async function inspect(argv: string[], deps: Parameters<typeof main>[5] = {}): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main([...argv, "--runs-dir", RUNS], {}, (l) => out.push(l), (l) => err.push(l), NOW, { config: CONFIG, suitesDir: SUITES, ...deps });
  return { code, out, err };
}

const line = (out: string[], from: number, label: string): string => out.slice(from).find((l) => l.startsWith(`  ${label}`)) ?? "";

describe("bun wb inspect modules", () => {
  test("a run's arm is what it carries", () => {
    expect(armOf("openai", null)).toEqual({ arm: "control", module: null });
    expect(armOf("module", null)).toEqual({ arm: "control", module: null });
    expect(armOf("openai", SEED)).toEqual({ arm: "seeded", module: MODULE });
    expect(armOf("module", SEED)).toEqual({ arm: "alone", module: MODULE });
  });

  test("a run's image: the recorded digest, else the one its reference pins, else the reference", () => {
    expect(imageOf(DIGEST, `${IMAGE}@${OTHER}`)).toBe(DIGEST);
    expect(imageOf(null, `${IMAGE}@${DIGEST}`)).toBe(DIGEST);
    expect(imageOf(null, IMAGE)).toBe(IMAGE);
    expect(imageOf(null, null)).toBe("unknown");
  });

  test("per scenario: each arm's mean, the lift and Welch's SE; the refusal across images; what was left out", async () => {
    const r = await inspect([]);
    expect(r.err).toEqual([]);
    expect(r.code).toBe(0);
    expect(r.out[0]).toBe("suite     fx@1: 4 scenario(s), 3 climb, 1 held-out · score v1 · bootstrap 2000 replicates, seed 0x5eed0001");
    expect(r.out[1]).toMatch(/^source    definitions: climbs@1 from the config store \(published /);
    expect(r.out[2]).toBe("          runs: 18 of its definitions on disk; 15 counted and scored, read from the files (15) (no store (CLICKHOUSE_URL and WRATHBENCH_STORE_DB unset)) · 1 in flight · not counted: launch-failed 1 · 1 in a cell the suite does not list");
    expect(r.out).toContain("subjects  ml-q");
    const a = r.out.indexOf("sa (climbs@1 a) · climb · climb");
    expect(a).toBeGreaterThan(0);
    expect(line(r.out, a, "control")).toBe("  control   ml-q 0.188 sd 0.265 · 0/2 passed · 1 not the pinned start");
    // √(0.15²/2/2 + 0.375²/2/2) = 0.202
    expect(line(r.out, a, MODULE)).toBe(`  ${MODULE} ml-q 0.825 sd 0.106 · 2/2 passed · Δ +0.637 ± 0.202 SE (n 2 vs 2)`);
    expect(line(r.out, a, `alone:${MODULE}`)).toBe(`  alone:${MODULE} 0.800 · 1/1 passed`);
    expect(line(r.out, a, "image")).toBe("  image     sha256:a1a1a1a1a1a1");
    const b = r.out.indexOf("sb (climbs@1 b) · heldout · climb");
    expect(line(r.out, b, MODULE)).toBe(`  ${MODULE} ml-q 0.650 sd 0.071 · 2/2 passed · Δ +0.400 ± 0.050 SE (n 2 vs 2)`);
    const c = r.out.indexOf("sc (climbs@1 c) · climb · climb");
    expect(line(r.out, c, MODULE)).toBe(`  ${MODULE} ml-q 0.833 · 1/1 passed · vs control refused: its runs are on 2 images (sha256:a1a1a1a1a1a1, sha256:b2b2b2b2b2b2); a comparison reads one image's runs`);
    // Checkpoints off the record; the seeded run with no image.json is on the same image as the rest.
    const x = r.out.indexOf("sx (climbs@1 e) · climb · directed");
    expect(line(r.out, x, "control")).toBe("  control   ml-q 0.125 sd 0.177 · 0/2 passed");
    // √(0.354²/2 + 0.177²/2) = √(0.0625 + 0.015625)
    expect(line(r.out, x, MODULE)).toBe(`  ${MODULE} ml-q 0.500 sd 0.354 · 1/2 passed · Δ +0.375 ± 0.280 SE (n 2 vs 2)`);
    expect(line(r.out, x, "image")).toBe("  image     sha256:a1a1a1a1a1a1");
    // The module's rows: L on the held-out sb alone, climb lift on sa and sx (sc refused), alone over sa.
    const m = r.out.indexOf(`module ${MODULE}`);
    expect(line(r.out, m, "ladder")).toMatch(/^  ladder    L \+0\.400 ± 0\.0\d\d SE over 1 scenario\(s\)$/);
    expect(line(r.out, m, "climb")).toMatch(/^  climb     ml-q \+0\.506 ± 0\.1\d\d SE over 2 scenario\(s\) · 1 scenario\(s\) refused \(two images or staging hashes\)$/);
    expect(line(r.out, m, "alone")).toBe("  alone     mean 0.800, SE undefined over 1 scenario(s), n 1");
    expect(line(r.out, m, "share")).toBe("  share     ml-q – (no directed scenario with both a module and an alone run)");
    expect(line(r.out, m, "runs")).toBe("  runs      ml-q 7 · alone 1 (counted)");
    expect(r.out[r.out.length - 1]).toStartWith("promotion not read here");
  });

  test("the store and the files give the same figures; --json carries the lifts and the scores", async () => {
    const files = await inspect(["--json", "--runs"]);
    const stored = await inspect(["--json", "--runs"], { store: STORE });
    expect(files.code).toBe(0);
    const j = JSON.parse(files.out[0]!);
    expect(JSON.parse(stored.out[0]!).scenarios).toEqual(j.scenarios);
    expect(j.scoreVersion).toBe(1);
    const sa = j.scenarios.find((s: { id: string }) => s.id === "sa");
    expect(sa.control["ml-q"].scores).toEqual([0.375, 0]);
    expect(sa.control["ml-q"].runIds).toEqual(["sa-c1", "sa-c2"]);
    expect(sa.modules[MODULE]["ml-q"].scores.map((x: number) => Math.round(x * 1e9) / 1e9)).toEqual([0.75, 0.9]);
    expect(sa.modules[MODULE]["ml-q"].vsControl.delta).toBeCloseTo(0.6375, 9);
    expect(sa.modules[MODULE]["ml-q"].vsControl.se).toBeCloseTo(Math.sqrt(0.0225 / 4 + 0.140625 / 4), 9);
    expect(sa.alone[MODULE].scores.map((x: number) => Math.round(x * 1e9) / 1e9)).toEqual([0.8]);
    const sb = j.scenarios.find((s: { id: string }) => s.id === "sb");
    expect(sb.modules[MODULE]["ml-q"].vsControl).toMatchObject({ delta: expect.closeTo(0.4, 9), se: expect.closeTo(0.05, 9), n: 2, baselineN: 2, refused: null });
    expect(j.ladder[0].ladder.estimate).toBeCloseTo(0.4, 9);
    expect(j.scenarios.find((s: { id: string }) => s.id === "sx").control["ml-q"].scores).toEqual([0, 0.25]);
    expect(j.unscored).toEqual({ inFlight: 1, uncounted: { "launch-failed": 1 }, otherCells: 1 });
  });

  test("--module narrows; an unknown module, suite or flag is refused; a suite its definitions contradict is refused", async () => {
    const r = await inspect(["--module", MODULE]);
    expect(r.code).toBe(0);
    expect((await inspect(["--module", "other@0123456789ab"])).err[0]).toBe(`--module other@0123456789ab: no counted run of fx@1 carried it; the modules are ${MODULE}`);
    expect((await inspect(["--module", "nope"])).code).toBe(2);
    expect((await inspect(["--suite", "fx@2"])).code).toBe(1);
    expect((await inspect(["--bogus"])).code).toBe(2);
    expect((await inspect(["fx@1"])).code).toBe(2);
    const bad = tmp("inspect-modules-bad-");
    writeFileSync(join(bad, "fx@1.json"), JSON.stringify({ ...SUITE, scenarios: [{ ...SUITE.scenarios[0], score: { limitMs: 60 * MIN, progress: { kind: "none" } } }] }));
    const d = await inspect([], { suitesDir: bad });
    expect(d.code).toBe(1);
    expect(d.err[0]).toBe("fx@1 disagrees with its definitions: sa: limit 3600000 ms is not climbs@1's clock of 1800000 ms");
  });
});
