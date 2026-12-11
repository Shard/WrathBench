/**
 * A module ladder as a deployment running one would hold it, invented whole:
 * the checked-in suite's definitions published, a lineage of synthetic
 * modules in every lifecycle status on a suite row, the module alone and two
 * subjects on the roster, the research policy, the fleet's proposal records
 * beside the runs, and runs of every measured module, the control and the
 * module alone on the suite's scenarios with invented scores, written through
 * the runner's own `Trajectory` and the stack's own `SessionWriter` so the
 * viewer and `bun wb inspect modules` read them as they read real ones.
 *
 * For the viewer's module routes' tests and the screenshot rig's `/modules`
 * (`dashboard-shots.ts`). Nothing here is a real module, run or result.
 */

import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { emptyTraceSheet, emptyTraceState, SessionWriter, type EventRow, type TraceRow } from "@wrathbench/mcp/record";
import { campaignHash, type CampaignDefinition } from "../../runner/src/campaign-def";
import { loadRunConfig, type RunConfig } from "../../runner/src/config";
import { ConfigStore } from "../../runner/src/config-store";
import { endConditionsOf, levelTargetOf } from "../../runner/src/end-conditions";
import { moduleRefOf, seedFileOf, type ModuleDef, type ModuleStatus } from "../../runner/src/module-store";
import { writeSeedFile } from "../../runner/src/seed";
import { readModuleSuite, type SuiteScenario } from "../../runner/src/module-suite";
import { Trajectory } from "../../runner/src/trajectory";
import { checkedIn, publication } from "../../runner/test/fixtures/campaigns";
import { moduleDoc } from "../../runner/test/fixtures/module-store";
import { PLAY_MAIN } from "../../runner/test/fixtures/seed-modules";
import { MODULE_LADDER_DIR, recordDir } from "../module-research-plan";

const MIN = 60_000;
const TOKEN = "f1c7".repeat(16);
const IMAGE = "registry.example/wb/runner:v1-fx";
const DIGEST = `sha256:${"f1".repeat(32)}`;

/** The checked-in suite the row names. */
export const FX_SUITE = "ml";
export const FX_SUITE_VERSION = 2;
/** The subjects (the primary first), the module alone and the proposer: campaign-only roster entries. */
export const FX_PRIMARY = "fx-local";
export const FX_HOSTED = "fx-hosted";
export const FX_ALONE = "fx-alone";
export const FX_PROPOSER = "fx-proposer";
/** A proposal the checks refused: listed on the row, never stored. */
export const FX_BROKEN = "fx-broken@0123456789ab";

type Key = "old" | "base" | "route" | "loot" | "wide" | "steady" | "next";

/** One module of the lineage: its files, its parent, its status on the row and why. */
interface Spec {
  key: Key;
  id: string;
  parent: Key | null;
  status: ModuleStatus;
  reason?: string;
  proposed: boolean;
  /** How much it lifts a run's chance of meeting the end, against the control. */
  lift: number;
  /** Which squares it has runs on: every one, or the primary subject's on the climb split (a screen). */
  scope: "all" | "screen" | "none";
}

const SPECS: Spec[] = [
  { key: "old", id: "fx-old", parent: null, status: "retired", reason: "promotion: fx-base replaced it", proposed: false, lift: 0, scope: "none" },
  { key: "base", id: "fx-base", parent: "old", status: "promoted", reason: "promotion: all six rules pass", proposed: false, lift: 0.12, scope: "all" },
  { key: "route", id: "fx-route", parent: "base", status: "validating", reason: "screening: δ̄ +0.062 ± 0.031 SE against the champion on the climb split, at or above 0", proposed: true, lift: 0.2, scope: "all" },
  {
    key: "steady",
    id: "fx-steady",
    parent: "base",
    status: "held",
    reason: "validation: promote: rules 1-6 pass; waits for the operator to make it the champion: bun wb modules assign ml <ref> --champion --yes",
    proposed: true,
    lift: 0.16,
    scope: "all",
  },
  { key: "loot", id: "fx-loot", parent: "base", status: "screening", proposed: true, lift: 0.1, scope: "screen" },
  { key: "wide", id: "fx-wide", parent: "base", status: "rejected", reason: "screening: δ̄ −0.041 ± 0.020 SE against the champion on the climb split, below 0", proposed: true, lift: 0.02, scope: "screen" },
  { key: "next", id: "fx-route-b", parent: "route", status: "proposed", reason: "checked; waiting for the operator (approve: operator)", proposed: true, lift: 0, scope: "none" },
];

/** mulberry32: the fixture's scores repeat run to run. */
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

export interface ModuleFixture {
  suite: string;
  suiteRef: string;
  /** Each module's ref by its part in the lineage. */
  refs: Record<Key, string>;
  /** Every module's id and hash12, the broken one's among them: what a sweep searches for. */
  sentinels: string[];
  runIds: string[];
  live: string[];
}

export interface ModuleFixtureOptions {
  now: number;
  /** The first this many of the suite's scenarios; every one by default. */
  scenarios?: number;
  /** Counted runs of a model square; the module alone's are half, at least one. */
  runsPerSquare?: number;
}

interface RunShape {
  scenario: SuiteScenario;
  def: CampaignDefinition;
  arm: "control" | "seeded" | "alone";
  ref: string;
  module: ModuleDef | null;
  /** Chance of meeting the end. */
  pass: number;
  live: boolean;
}

function key(ts: number, level: number, xp: number, xpMax: number, map: number): TraceRow {
  return { ts, kind: "key", map, x: 0, y: 0, z: 0, o: 0, data: { ...emptyTraceState(), ...emptyTraceSheet(), level, xp, xpMax, zone: 1 } } as TraceRow;
}

async function writeRun(runsDir: string, runId: string, s: RunShape, now: number, rand: () => number): Promise<void> {
  const dir = join(runsDir, runId);
  const limit = s.scenario.score.limitMs;
  // Started today (UTC) where the day is long enough, so a daily cap reads them as the fleet would.
  const sinceMidnight = now - Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
  const spread = Math.max(0, Math.min(600, Math.floor((sinceMidnight - limit - 60 * MIN) / MIN)));
  const t0 = now - limit - 30 * MIN - Math.floor(rand() * spread) * MIN;
  let clock = t0;
  const traj = new Trajectory(dir, { now: () => clock });
  const cell = s.def.cells.find((c) => c.id === s.scenario.cell)!;
  const config = {
    ...loadRunConfig({ driver: "stub" }),
    runId,
    token: TOKEN,
    runsDir,
    character: "Fixturan",
    model: s.arm === "alone" ? "module-alone" : "test/model",
    account: "FXACCT",
    driver: s.arm === "alone" ? "module" : "openai",
    episode: "probing",
    campaign: s.def.id,
    campaignVersion: s.def.version,
    cell: cell.id,
    race: cell.race,
    class: cell.class,
    ref: s.ref,
    arm: s.arm,
    image: IMAGE,
    ...(s.module !== null ? { seed: { id: s.module.id, hash: s.module.hash, files: s.module.files.map((f) => f.path) } } : {}),
  } as RunConfig;
  await traj.writeMeta({ runId, harnessVersion: "harness-fixture", startedAt: t0, config, comparability: { episode: "probing" } as never });
  traj.setCharacter(runId, "Fixturan");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "image.json"), JSON.stringify({ ref: IMAGE, digest: DIGEST, pod: "fx", node: "fx", startedAt: t0 }));
  // What the launcher writes beside every campaign run, and the module beside a seeded one: what keeps them all off the public site.
  writeFileSync(join(dir, "campaign.json"), JSON.stringify({ campaign: s.def.id, version: s.def.version, hash: campaignHash(s.def), cell, arm: s.def.arms.find((a) => a.id === s.arm), definition: s.def }));
  if (s.module !== null) writeSeedFile(dir, seedFileOf(s.module));
  const writer = new SessionWriter({ dir: join(dir, "session"), id: `fx${runId.replace(/[^0-9a-f]/g, "").slice(-12).padStart(14, "0")}`, stack: { version: "fixture" }, now: () => clock, log: () => {} });
  writer.open();
  const character = { guid: "7", name: "Fixturan", race: cell.race, class: cell.class };
  const drain = (rows: TraceRow[], events: EventRow[] = []) => ({ trace: { rows, dropped: 0 }, events: { rows: events, dropped: 0 }, nearby: { rows: [], dropped: 0, through: 0 }, moves: [], character, stream: { connected: true, events: 1, seq: 1 } });
  const progress = s.scenario.score.progress;
  const from = progress.kind === "level" ? progress.from : 1;
  writer.ingest(drain([key(t0, from, 0, 1000, s.scenario.bounds.map)]));
  for (let i = 0; i < 3; i++) {
    clock = t0 + (1 + i) * MIN;
    traj.append({ t: "tool_call", turn: i + 1, name: "state_summary", args: {} });
    traj.append({ t: "tool_result", turn: i + 1, name: "state_summary", isError: false, text: "ok" });
    traj.append({ t: "response", turn: i + 1, message: { role: "assistant", content: "On." }, usage: s.arm === "alone" ? { prompt_tokens: 0, completion_tokens: 0, cost: 0 } : { prompt_tokens: 100, completion_tokens: 10, cost: 0.001 } });
  }
  if (s.live) {
    clock = now - 2_000;
    traj.close();
    writer.ingest(null);
    const hb = join(dir, "heartbeat");
    writeFileSync(hb, "fx-host 1\n");
    utimesSync(hb, (now - 5_000) / 1000, (now - 5_000) / 1000);
    utimesSync(join(dir, "trajectory.jsonl"), (now - 5_000) / 1000, (now - 5_000) / 1000);
    return;
  }
  const passed = rand() < s.pass;
  const levelTarget = levelTargetOf(endConditionsOf(s.def));
  const ends = endConditionsOf(s.def);
  if (passed) {
    // Faster the better the arm: a pass at between a fifth and the whole of the limit.
    clock = t0 + Math.round(limit * (0.2 + 0.8 * rand() * (1 - s.pass / 2)));
    if (levelTarget !== null) {
      writer.ingest(drain([{ ts: clock, kind: "state", data: { level: levelTarget, xp: 0 } } as TraceRow], [{ ts: clock, kind: "level", from: levelTarget - 1, to: levelTarget }]));
      await traj.setTermination(runId, "level-target" as never);
    } else {
      const kind = Object.keys(ends.find((e) => !("level" in e)) ?? { quest: 0 })[0]!;
      await traj.setTermination(runId, `${kind}-target` as never);
    }
  } else {
    clock = t0 + limit - MIN;
    if (progress.kind === "level") {
      const got = rand() * (progress.to - progress.from) * (0.4 + s.pass);
      const level = Math.min(progress.to - 1, progress.from + Math.floor(got));
      writer.ingest(drain([{ ts: clock, kind: "state", data: { level, xp: Math.round((got % 1) * 1000) } } as TraceRow]));
    } else if (progress.kind === "checkpoints" && rand() < s.pass + 0.2) {
      const c = progress.checkpoints[0]!;
      writer.ingest(drain([], [{ ts: clock - 5 * MIN, kind: c.event, ...(c.id !== undefined ? { to: c.id, id: c.id } : {}) } as unknown as EventRow]));
    }
    await traj.setTermination(runId, "episode-limit" as never);
  }
  traj.close();
  await writer.close();
}

/**
 * The fixture into `runsDir` and the config store at `configDbPath`: an empty
 * store is seeded with it, one that holds a config gains its rows beside it.
 */
export async function writeModuleFixture(runsDir: string, configDbPath: string, o: ModuleFixtureOptions): Promise<ModuleFixture> {
  const read = readModuleSuite(`${FX_SUITE}@${FX_SUITE_VERSION}`);
  if ("error" in read) throw new Error(read.error);
  const scenarios = read.suite.scenarios.slice(0, o.scenarios ?? read.suite.scenarios.length);
  // Every definition the suite names is published, so its row expands, whichever scenarios get runs.
  const defs = new Map(read.suite.scenarios.map((s) => [s.definition, checkedIn(s.definition)]));
  const per = o.runsPerSquare ?? 2;

  // The lineage, parents first, each with files of its own.
  const docs = new Map<Key, ModuleDef>();
  for (const s of SPECS) {
    const parent = s.parent === null ? null : docs.get(s.parent)!.hash;
    const files: Record<string, string> = { "main.ts": `${PLAY_MAIN}// ${s.id}\n` };
    if (s.key !== "old") files["route.ts"] = `export const stops: number[] = [${s.id.length}];\n`;
    if (s.key === "route" || s.key === "next") files["lib/loot.ts"] = `export const keep = (q: number): boolean => q > 1; // ${s.id}\n`;
    const doc = moduleDoc(s.id, files, { entry: { routine: "play" }, parent, provenance: s.proposed ? { kind: "proposed", author: FX_PROPOSER } : { kind: "hand", author: "operator" } });
    docs.set(s.key, { ...doc, routines: ["play"], checks: { passed: true } });
  }
  const refs = Object.fromEntries([...docs].map(([k, d]) => [k, moduleRefOf(d)])) as Record<Key, string>;

  const store = new ConfigStore(configDbPath, { env: {} });
  try {
    const roster = {
      [FX_PRIMARY]: { tier: "t1", model: "test/model", campaignOnly: true },
      [FX_HOSTED]: { tier: "t1", model: "test/model-b", campaignOnly: true },
      [FX_ALONE]: { model: "module-alone", driver: "module", tier: "t1" },
      [FX_PROPOSER]: { tier: "t0", model: "claude-fixture", driver: "claude-code", effort: "high", campaignOnly: true },
    };
    if (store.isEmpty()) store.seed({ accounts: { pool: ["FXACCT"] }, roster, queue: [] }, { actor: "fixture" });
    else for (const [name, entry] of Object.entries(roster)) store.put(`roster/${name}`, entry, { actor: "fixture" });
    for (const def of defs.values()) store.publishDefinition(publication(def));
    for (const d of docs.values()) store.publishModule(d);
    store.put(
      `module-suites/${FX_SUITE}`,
      {
        version: FX_SUITE_VERSION,
        enabled: true,
        subjects: [
          { model: FX_PRIMARY, runsPerCell: per, arms: ["control", "seeded"] },
          { model: FX_HOSTED, runsPerCell: per, arms: ["control", "seeded"] },
        ],
        alone: { model: FX_ALONE, runsPerCell: Math.max(1, Math.floor(per / 2)), arms: ["alone"] },
        modules: [
          ...SPECS.map((s, i) => ({ ref: refs[s.key], status: s.status, ...(s.reason !== undefined ? { reason: s.reason.replace("<ref>", refs[s.key]) } : {}), addedAt: o.now - (SPECS.length - i) * 86_400_000, ...(s.key === "loot" || s.key === "wide" ? { against: refs.base } : {}) })),
          { ref: FX_BROKEN, status: "check-failed", reason: "the checks failed twice: main.ts does not export play", addedAt: o.now - 3_600_000 },
        ],
        champion: refs.base,
      },
      { actor: "fixture" },
    );
    const policy = { moduleResearch: { enabled: true, suite: FX_SUITE, proposer: FX_PROPOSER, approve: "operator", proposalsPerDay: 2, inFlight: 2, localRunsPerDay: 40 } };
    if (store.get("policy") === undefined) store.put("policy", policy, { actor: "fixture" });
    else store.patch("policy", policy, { actor: "fixture" });
  } finally {
    store.close();
  }

  // The fleet's proposal records, beside the runs: one in flight, the rest collected.
  const dataDir = dirname(runsDir);
  const collected: [Key | null, string, string | null][] = [
    ["route", "screening", null],
    ["wide", "screening", null],
    [null, "check-failed", "the checks failed twice: main.ts does not export play"],
    ["loot", "screening", null],
    ["steady", "screening", null],
    ["next", "proposed", null],
  ];
  collected.forEach(([k, status, reason], i) => {
    const dir = recordDir(dataDir, i + 1);
    mkdirSync(dir, { recursive: true });
    const at = o.now - (collected.length - i) * 7_200_000;
    writeFileSync(join(dir, "launch.json"), JSON.stringify({ n: i + 1, suite: `${FX_SUITE}@${FX_SUITE_VERSION}`, author: FX_PROPOSER, champion: refs.base, credential: "fx-lane", startedAt: at - 1_800_000, pod: `fx-proposer-${i + 1}` }));
    writeFileSync(join(dir, "collected.json"), JSON.stringify({ status, ref: k === null ? FX_BROKEN : refs[k], reason, costUsd: 1.2 + i * 0.35, at }));
  });
  const inflight = recordDir(dataDir, collected.length + 1);
  mkdirSync(inflight, { recursive: true });
  writeFileSync(join(inflight, "launch.json"), JSON.stringify({ n: collected.length + 1, suite: `${FX_SUITE}@${FX_SUITE_VERSION}`, author: FX_PROPOSER, champion: refs.base, credential: "fx-lane", startedAt: o.now - 600_000, pod: `fx-proposer-${collected.length + 1}` }));
  mkdirSync(join(dataDir, MODULE_LADDER_DIR), { recursive: true });

  // The runs: the control, each measured module and each module alone, on every scenario its scope reaches.
  const rand = generator(0xf1c5);
  const runIds: string[] = [];
  const live: string[] = [];
  const control = 0.35;
  for (const [si, scenario] of scenarios.entries()) {
    const def = defs.get(scenario.definition)!;
    // A scenario's own difficulty, so the grid is not one shade.
    const ease = (rand() - 0.5) * 0.4;
    const squares: { arm: RunShape["arm"]; ref: string; module: ModuleDef | null; pass: number; runs: number }[] = [];
    for (const subject of [FX_PRIMARY, FX_HOSTED]) {
      const skill = subject === FX_PRIMARY ? 0 : 0.1;
      squares.push({ arm: "control", ref: subject, module: null, pass: control + ease + skill, runs: per });
      for (const s of SPECS) {
        if (s.scope === "none" || (s.scope === "screen" && (subject !== FX_PRIMARY || scenario.split !== "climb"))) continue;
        squares.push({ arm: "seeded", ref: subject, module: docs.get(s.key)!, pass: control + ease + skill + s.lift, runs: per });
      }
    }
    for (const s of SPECS) if (s.scope === "all") squares.push({ arm: "alone", ref: FX_ALONE, module: docs.get(s.key)!, pass: 0.1 + ease / 2 + s.lift / 2, runs: Math.max(1, Math.floor(per / 2)) });
    for (const sq of squares) {
      for (let k = 0; k < sq.runs; k++) {
        const runId = `fx-ml-${String(si).padStart(2, "0")}-${sq.arm}-${(sq.module?.id ?? "control").replace(/^fx-/, "")}-${sq.ref === FX_HOSTED ? "h" : "p"}${k}-a1`;
        // A few squares have a run in flight: the first scenario's validating candidate.
        const isLive = si === 0 && sq.module?.id === "fx-route" && sq.arm === "seeded" && k === sq.runs - 1;
        await writeRun(runsDir, runId, { scenario, def, arm: sq.arm, ref: sq.ref, module: sq.module, pass: Math.min(0.95, Math.max(0.02, sq.pass)), live: isLive }, o.now, rand);
        (isLive ? live : runIds).push(runId);
      }
    }
  }
  const sentinels = [...[...docs.values()].flatMap((d) => [d.id, d.hash.slice(0, 12)]), FX_BROKEN, "fx-broken"];
  return { suite: FX_SUITE, suiteRef: `${FX_SUITE}@${FX_SUITE_VERSION}`, refs, sentinels, runIds, live };
}
