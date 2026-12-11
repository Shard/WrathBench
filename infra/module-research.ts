#!/usr/bin/env bun
/**
 * The module ladder's research loop on the fleet: one pass reads everything
 * it decides on (`gatherResearch`), plans with no I/O
 * (`planModuleResearch`, `module-research-plan.ts`), and makes the plan's
 * writes (`applyResearch`): a proposal's verdict collected into the store, a
 * candidate's status on its suite row, a new proposal's brief, output
 * directory and pod.
 *
 * The supervisor runs a pass every few minutes while the store's policy has
 * a `moduleResearch` block (`run-fleet.ts`); `bun wb modules propose` runs
 * one by hand, and proposes though `enabled` is off; `--dry-run` prints the
 * plan and writes nothing.
 *
 * What it keeps on the data volume, beside the runs and never under them, so
 * nothing the public site reads can reach it:
 *
 *   data/module-ladder/briefs/<n>/        the brief, written once
 *   data/module-ladder/proposals/<n>/     the pod's output, and the fleet's
 *       launch.json                       what was started, and on which credential
 *       collected.json                    what became of it, and what it cost
 *
 * A proposal started and not collected holds its credential's slot on the
 * tick's book (`proposerSessionsIn`), so a run is never placed onto a lane
 * the proposer already holds; a new one starts only on a slot the tick left
 * free with no launch held waiting on that credential.
 *
 *   bun infra/module-research.ts propose [--dry-run]
 *   bun infra/module-research.ts status
 */

import { accessSync, constants as fsConstants, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ConfigStore } from "../runner/src/config-store";
import { configDbPath } from "../runner/src/config-read";
import { DEFAULT_CLAUDE_TOKEN_ENV, entryOf, isRosterDriver, type RosterDriver } from "../runner/src/drivers";
import { briefDir, buildBrief, readProposerPrompt, writeBrief } from "../runner/src/module-brief";
import type { ScenarioWords, TitleIndex } from "../runner/src/module-checks";
import { bundleTitles, collectProposal, lastKnownCost, RESULT_FILE, suiteWords } from "../runner/src/module-propose";
import { storeModuleRegistry, writeSuiteStatuses } from "../runner/src/module-registry";
import { MODULE_DEFS_PREFIX, MODULE_SUITES_PREFIX, moduleSuiteRowSchema } from "../runner/src/module-store";
import { suiteRef } from "../runner/src/module-suite";
import { utcDay, type RunFact } from "../runner/src/run-fact";
import { liveWindows } from "../runner/src/subscription-usage";
import { launchSecret } from "../runner/src/store-secrets";
import type { ModuleTable } from "../viewer/module-ladder";
import type { K8sClient, Pod } from "./k8s-client";
import { briefMaterialOf, runDirIn } from "./module-brief-input";
import {
  COLLECTED_FILE,
  MODULE_LADDER_DIR,
  SPEND_FILE,
  type ResearchSpend,
  inFlightProposals,
  LAUNCH_FILE,
  nextProposalNumber,
  readProposals,
  recordDir,
  researchStatusLines,
  planModuleResearch,
  type ModuleFacts,
  type ProposalCollected,
  type ProposalLaunch,
  type ProposalState,
  type ProposerPlace,
  type ResearchPlan,
  type ResearchSnapshot,
} from "./module-research-plan";
import { PROPOSAL_ANNOTATION, PROPOSER_POD_COMPONENT, proposalDirs, stageProposal, startProposerPod } from "./proposer-pod";
import { credentialKey, type CredentialGate, type SlotBook } from "./run-fleet-credentials";
import { credentialCandidates } from "../runner/src/credential-slots";
import { probeRunsOf, type FleetConfig } from "./run-fleet-config";
import { DEFAULT_MODULE_RESEARCH } from "../runner/src/models";

/** How long a proposer pod is given to stop once told to. */
const PROPOSER_GRACE_MS = 90_000;

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}

// ------------------------------------------------------------------ gather

/** The fleet's ledger after a tick's own placements: the book, the gate and what it held. */
export interface ResearchLedger {
  book: SlotBook;
  gate: CredentialGate;
  holds: readonly { why: string }[];
}

/** What a pass reads and does outside its plan; the supervisor and the CLI hand it the real ones, a test its fakes. */
export interface ResearchIO {
  dataDir: string;
  runsDir: string;
  now: number;
  config: FleetConfig;
  facts: readonly RunFact[];
  /** The store, writable; the pass closes it. */
  openStore: () => ConfigStore;
  /** The store, read-only, for what a pass reads (a dry run writes nothing); absent: `openStore`. */
  openReadStore?: () => ConfigStore;
  /**
   * The tick's ledger as it stands now; undefined when there is none to read
   * (the proposer is then held). Asked again just before a proposal's brief
   * and its pod, since the tick goes on placing runs while a pass reads.
   */
  ledger: () => ResearchLedger | undefined;
  /** The in-cluster client and the run-pod template; null off the cluster. */
  cluster: { client: Pick<K8sClient, "createPod" | "listPods" | "deletePod">; template: Pod; owner: { name: string; uid: string } | undefined } | null;
  /**
   * The runs' cost at list, as-if-metered (`runFigures`, what `inspect run`
   * prints): the hosted subject's spend cap reads it, since a subscription
   * endpoint reports no charge of its own. Absent: no figure, the cap reads 0.
   */
  costAtList?: (runs: readonly RunFact[]) => Promise<number>;
  /** Why there is no cluster here, when `cluster` is null. */
  clusterWhy?: string;
  readTable: (suite: string) => Promise<{ table: ModuleTable } | { error: string }>;
  prompt: () => { ok: true; text: string } | { ok: false; reason: string };
  titles: () => { titles: TitleIndex } | { error: string };
  scenarios: (suite: string) => ScenarioWords[] | { error: string };
  /** The SDK reference a model reads. */
  reference: () => string;
  /** A stored lane token, sealed, for the pod (`launchSecret`). */
  secret: (name: string) => ReturnType<typeof launchSecret>;
  /** For the module checks the collect runs: a test narrows the load. */
  check?: { tickMs?: number };
}

/** Whether a hold's sentence names credential `id` itself, not one whose id merely starts with it (`claude-1`, `claude-10`). */
export function namesCredential(why: string, id: string): boolean {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`credential ${escaped}(?![A-Za-z0-9._-])`).test(why);
}

/** Where the proposer may start now, on the tick's book and gate, or why not. */
export function proposerPlace(
  config: FleetConfig,
  ledger: ResearchLedger | undefined,
  name: string | null,
  /** How many proposals have already started on a credential, by id. */
  o: { priorOn?: (credential: string) => number } = {},
): ProposerPlace & { driver?: RosterDriver; env?: string } {
  if (name === null) return { ok: false, why: "no roster entry named" };
  const entry = config.roster[name];
  if (entry === undefined) return { ok: false, why: "not in the roster" };
  const driver = entry.driver ?? "openrouter";
  if (!isRosterDriver(driver) || entryOf(driver).credential?.defaultEnv !== DEFAULT_CLAUDE_TOKEN_ENV) {
    return { ok: false, why: `driver ${driver}: a proposer runs the Claude Code CLI on a Claude subscription lane (driver claude-code)` };
  }
  if (ledger === undefined) return { ok: false, why: "the fleet's slot ledger is not read yet (the next tick has it)" };
  const fit = credentialCandidates(config.credentials, entry, entry.credential !== undefined ? { pin: entry.credential } : {});
  if (fit.candidates.length === 0) return { ok: false, why: fit.why ?? "no Claude credential serves it" };
  // Its own pod holds the credential's slot and nothing else: not a host
  // session, not a run pod, not a world (`planTick` counts it so). Under both
  // usage thresholds, the scored and the freeplay one.
  const whys: string[] = [];
  for (const c of fit.candidates) {
    const held = ledger.gate.holdOf(c.id, "e90", entry.model) ?? ledger.gate.holdOf(c.id, "freeplay", entry.model);
    if (held !== undefined) {
      whys.push(held);
      continue;
    }
    // The gate can only hold what it has read. A lane never read gets one
    // proposal, whose own CLI frames then read it; a reading every window of
    // which has since reset says nothing of now, and holds the lane.
    const reading = ledger.gate.usage.get(c.id);
    if (reading === undefined && (o.priorOn?.(c.id) ?? 0) > 0) {
      whys.push(`credential ${c.id}: no usage reading, though a proposal already ran on it; the next waits for a reading the gate can hold by`);
      continue;
    }
    if (reading !== undefined && reading.windows.length > 0 && liveWindows(reading, ledger.gate.now).length === 0) {
      whys.push(`credential ${c.id}: its last usage reading is past every window's reset; the next waits for a fresh one`);
      continue;
    }
    const full = ledger.book.fullKey([credentialKey(c.id)]);
    if (full !== undefined) {
      whys.push(`cap: ${ledger.book.describe(full)}`);
      continue;
    }
    const waiting = ledger.holds.find((h) => namesCredential(h.why, c.id));
    if (waiting !== undefined) {
      whys.push(`a launch this tick held waits on credential ${c.id} (${waiting.why}); the proposer never takes its slot`);
      continue;
    }
    return { ok: true, credential: c.id, driver, env: c.secretEnv };
  }
  return { ok: false, why: whys.length === 1 ? whys[0]! : `no credential has room (${whys.join("; ")})` };
}

/** A stored module's facts the rules read: the checks' verdict, the size caps, its parent. */
export function factsOf(def: unknown): ModuleFacts {
  const d = (def ?? {}) as { id?: unknown; parent?: unknown; provenance?: { kind?: unknown }; checks?: { passed?: unknown; report?: { rules?: { rule?: unknown; ok?: unknown }[] } } };
  const passed = typeof d.checks?.passed === "boolean" ? d.checks.passed : null;
  const files = d.checks?.report?.rules?.find((r) => r.rule === "files");
  return {
    checksPassed: passed,
    withinCaps: typeof files?.ok === "boolean" ? files.ok : null,
    parent: typeof d.parent === "string" && typeof d.id === "string" ? `${d.id}@${d.parent.slice(0, 12)}` : null,
    // Made by the loop from a proposal (`moduleDefOfProposal`): only such a module is the loop's to decide.
    proposed: d.provenance?.kind === "proposed",
  };
}

/** One pass's snapshot, or null when the store's policy has no `moduleResearch` block (nothing to do). */
export async function gatherResearch(io: ResearchIO, o: { manual?: boolean } = {}): Promise<{ snap: ResearchSnapshot; proposer: ReturnType<typeof proposerPlace> } | null> {
  const proposals = readProposals(io.dataDir);
  const block = io.config.policy.moduleResearch;
  // The block deleted with a proposal in flight: the proposal is still collected (as one waiting for the operator), its slot still held.
  if (block === undefined && inFlightProposals(proposals).length === 0) return null;
  const policy = block ?? { ...DEFAULT_MODULE_RESEARCH, approve: "operator" as const };
  let suite: ResearchSnapshot["suite"] = { why: "policy.moduleResearch.suite names no suite" };
  const modules = new Map<string, ModuleFacts>();
  if (policy.suite !== null) {
    const store = (io.openReadStore ?? io.openStore)();
    try {
      const raw = store.get(`${MODULE_SUITES_PREFIX}${policy.suite}`);
      const row = raw === undefined ? null : moduleSuiteRowSchema.safeParse(raw);
      if (row === null) suite = { why: `there is no ${MODULE_SUITES_PREFIX}${policy.suite} row` };
      else if (!row.success) suite = { why: `${MODULE_SUITES_PREFIX}${policy.suite} does not read` };
      else {
        suite = { ref: suiteRef({ id: policy.suite, version: row.data.version }), row: row.data };
        for (const m of row.data.modules) {
          const def = store.get(`${MODULE_DEFS_PREFIX}${m.ref}`);
          if (def !== undefined) modules.set(m.ref, factsOf(def));
        }
      }
    } finally {
      store.close();
    }
  }
  const ref = "ref" in suite ? suite.ref : null;
  const campaigns = ref === null ? [] : io.config.campaigns.filter((c) => c.suite === ref);
  const candidates = "row" in suite ? suite.row.modules.some((m) => m.status === "screening" || m.status === "validating") : false;
  let table: ModuleTable | null = null;
  let tableWhy: string | undefined = "not read: nothing to decide and no proposal to brief";
  if (ref !== null && "row" in suite && (candidates || ((policy.enabled || o.manual === true) && suite.row.champion !== null))) {
    const t = await io.readTable(ref);
    if ("table" in t) {
      table = t.table;
      tableWhy = undefined;
    } else tableWhy = t.error;
  }
  let pods: Map<number, { state: "live" | "ended"; name: string }> | undefined;
  if (io.cluster !== null) {
    try {
      const listed = await io.cluster.client.listPods(`app.kubernetes.io/component=${PROPOSER_POD_COMPONENT}`);
      pods = new Map();
      for (const p of listed) {
        const n = Number(p.metadata.annotations?.[PROPOSAL_ANNOTATION]);
        const name = p.metadata.name;
        if (!Number.isInteger(n) || name === undefined) continue;
        // A pod already being deleted is gone as far as the loop is concerned.
        if (p.metadata.deletionTimestamp !== undefined) continue;
        const live = p.status?.phase === "Pending" || p.status?.phase === "Running" || p.status?.phase === undefined;
        if (live || !pods.has(n)) pods.set(n, { state: live ? "live" : "ended", name });
      }
    } catch {
      pods = undefined;
    }
  }
  const priorOn = (id: string): number => proposals.filter((p) => p.launch?.credential === id).length;
  const proposer = proposerPlace(io.config, io.ledger(), policy.proposer, { priorOn });
  let launchWhy: string | null = null;
  if (io.cluster === null) launchWhy = `a proposer runs as a pod on the cluster, and there is none here${io.clusterWhy !== undefined ? ` (${io.clusterWhy})` : ""}`;
  else {
    const prompt = io.prompt();
    if (!prompt.ok) launchWhy = prompt.reason;
  }
  return {
    snap: {
      now: io.now,
      policy,
      ...(o.manual === true ? { manual: true } : {}),
      suite,
      campaigns,
      catalog: Object.keys(io.config.roster),
      probeRuns: probeRunsOf([...io.facts]),
      table,
      ...(tableWhy !== undefined ? { tableWhy } : {}),
      modules,
      proposals,
      ...(pods !== undefined ? { pods } : {}),
      ...(block === undefined ? { blockAbsent: true } : {}),
      proposer: proposer.ok ? { ok: true, credential: proposer.credential } : proposer,
      launchWhy,
      nextN: nextProposalNumber(io.dataDir),
    },
    proposer,
  };
}

// ------------------------------------------------------------------ apply

/** Delete proposal `n`'s pod; a pod already gone is no error. */
async function deleteProposerPod(io: ResearchIO, n: number, pod: string): Promise<string> {
  if (io.cluster === null) return `proposal ${n}: its pod ${pod} is left (no cluster here)`;
  try {
    await io.cluster.client.deletePod(pod, 0);
    return `proposal ${n}: deleted its pod ${pod}`;
  } catch (e) {
    return `proposal ${n}: its pod ${pod} could not be deleted — ${e instanceof Error ? e.message : String(e)}`;
  }
}

/** Make one pass's writes, in its order; each line says what was done, or why not. */
export async function applyResearch(plan: ResearchPlan, snap: ResearchSnapshot, proposer: ReturnType<typeof proposerPlace>, io: ResearchIO): Promise<string[]> {
  const lines: string[] = [];
  const policy = snap.policy;
  for (const step of plan.steps) {
    switch (step.kind) {
      case "collect": {
        const dirs = proposalDirs(io.dataDir, step.n);
        const scenarios = io.scenarios(step.suite);
        const titles = io.titles();
        if ("error" in scenarios || "error" in titles) {
          lines.push(`proposal ${step.n}: not collected yet — ${"error" in scenarios ? scenarios.error : (titles as { error: string }).error}`);
          break;
        }
        const store = io.openStore();
        let outcome: Awaited<ReturnType<typeof collectProposal>>;
        try {
          // What the suite row lists now, read at the collect: a proposal of a module it already holds records nothing.
          const listed = (ref: string): string | undefined => {
            const id = step.suite.slice(0, step.suite.lastIndexOf("@"));
            const row = moduleSuiteRowSchema.safeParse(store.get(`${MODULE_SUITES_PREFIX}${id}`));
            if (!row.success) return undefined;
            if (row.data.champion === ref) return "the champion";
            return row.data.modules.find((m) => m.ref === ref)?.status;
          };
          // The load ran in the pod's sandbox; the fleet never executes a proposed module (`load: "pod"`).
          outcome = await collectProposal({
            outDir: dirs.out,
            suite: step.suite,
            registry: storeModuleRegistry(store, { now: () => io.now }),
            scenarios,
            titles: titles.titles,
            approve: policy.approve,
            listed,
            load: "pod",
            ...(io.check !== undefined ? { check: io.check } : {}),
          });
        } finally {
          store.close();
        }
        const ref = outcome.status === "failed" ? null : outcome.ref;
        const reason = outcome.status === "check-failed" || outcome.status === "failed" ? outcome.reason : null;
        writeJson(join(recordDir(io.dataDir, step.n), COLLECTED_FILE), { status: outcome.status, ref, reason, costUsd: outcome.usage?.costUsd ?? lastKnownCost(dirs.out), at: io.now } satisfies ProposalCollected);
        lines.push(`proposal ${step.n}: ${outcome.status}${ref !== null ? ` ${ref}` : ""}${reason !== null ? ` — ${reason}` : ""}`);
        break;
      }
      case "lost": {
        const out = proposalDirs(io.dataDir, step.n).out;
        // The verdict may have landed since the pass read the directory: then it is collected, not lost.
        if (existsSync(join(out, RESULT_FILE))) {
          lines.push(`proposal ${step.n}: its verdict arrived during the pass; the next pass collects it`);
          break;
        }
        writeJson(join(recordDir(io.dataDir, step.n), COLLECTED_FILE), { status: "failed", ref: null, reason: step.why, costUsd: lastKnownCost(out), at: io.now } satisfies ProposalCollected);
        lines.push(`proposal ${step.n}: failed — ${step.why}`);
        if (step.pod !== undefined) lines.push(await deleteProposerPod(io, step.n, step.pod));
        break;
      }
      case "reap":
        lines.push(await deleteProposerPod(io, step.n, step.pod));
        break;
      case "status": {
        const store = io.openStore();
        try {
          const r = writeSuiteStatuses(store, step.suite, step.changes, { ...(step.champion !== undefined ? { champion: step.champion } : {}), now: io.now });
          if (!r.ok) {
            lines.push(`module research: the statuses on ${step.suite} were not written — ${r.reason}`);
            break;
          }
        } finally {
          store.close();
        }
        for (const c of step.changes) lines.push(`${c.ref}: ${c.status} — ${c.reason}`);
        if (step.champion !== undefined) lines.push(`${step.suite}: champion ${step.champion}`);
        break;
      }
      case "propose":
        lines.push(await startProposal(step, snap, proposer, io));
        break;
    }
  }
  return lines;
}

async function startProposal(step: Extract<ResearchPlan["steps"][number], { kind: "propose" }>, snap: ResearchSnapshot, proposer: ReturnType<typeof proposerPlace>, io: ResearchIO): Promise<string> {
  const n = step.n;
  const name = snap.policy.proposer!;
  const entry = io.config.roster[name]!;
  // The tick goes on placing runs while a pass reads: the lane is asked
  // again now, before anything is written, and once more before the pod.
  const placeNow = (): { ok: true; credential: string; driver: RosterDriver; env: string } | { ok: false; why: string } => {
    const p = proposerPlace(io.config, io.ledger(), name, { priorOn: (id) => readProposals(io.dataDir).filter((x) => x.launch?.credential === id).length });
    if (!p.ok) return p;
    if (p.credential === null || p.driver === undefined || p.env === undefined) return { ok: false, why: "no Claude credential serves it" };
    return { ok: true, credential: p.credential, driver: p.driver, env: p.env };
  };
  if (!proposer.ok || io.cluster === null || snap.table === null) return `proposal ${n}: not started — the proposer has no place`;
  const first = placeNow();
  if (!first.ok) return `proposal ${n}: not started — the proposer ${name}: ${first.why}`;
  const store = io.openStore();
  let champion: Record<string, unknown> | undefined;
  try {
    champion = store.get(`${MODULE_DEFS_PREFIX}${step.champion}`) as Record<string, unknown> | undefined;
  } finally {
    store.close();
  }
  if (champion === undefined) return `proposal ${n}: not started — the champion ${step.champion} is not in the store`;
  const scenarios = io.scenarios(step.suite);
  if ("error" in scenarios) return `proposal ${n}: not started — ${scenarios.error}`;
  const prompt = io.prompt();
  if (!prompt.ok) return `proposal ${n}: not started — ${prompt.reason}`;
  const { files, publishedAt: _p, ...manifest } = champion as { files: { path: string; content: string }[]; publishedAt?: unknown } & Record<string, unknown>;
  const routines = Array.isArray(manifest["routines"]) ? (manifest["routines"] as string[]) : undefined;
  const material = briefMaterialOf(snap.table, step.champion, runDirIn(io.runsDir), routines !== undefined ? { routines } : {});
  try {
    const brief = buildBrief({ champion: { ref: step.champion, manifest, files }, suite: { ref: step.suite, scenarios }, ...material, heldOutGate: step.heldOutGate, reference: io.reference(), prompt: prompt.text });
    writeBrief(briefDir(io.dataDir, n), brief);
  } catch (e) {
    return `proposal ${n}: not started — the brief: ${e instanceof Error ? e.message : String(e)}`;
  }
  // The brief stays (it is written once, and the next proposal takes the next number); nothing else is started.
  const placed = placeNow();
  if (!placed.ok) return `proposal ${n}: not started — the proposer ${name}: ${placed.why}`;
  const staged = stageProposal(io.dataDir, n);
  if ("refused" in staged) return `proposal ${n}: not started — ${staged.refused}`;
  const launchPath = join(recordDir(io.dataDir, n), LAUNCH_FILE);
  const launch: ProposalLaunch = { n, suite: step.suite, author: name, champion: step.champion, credential: placed.credential, startedAt: io.now, pod: null };
  writeJson(launchPath, launch);
  const fail = (why: string): string => {
    writeJson(join(recordDir(io.dataDir, n), COLLECTED_FILE), { status: "failed", ref: null, reason: why, costUsd: null, at: io.now } satisfies ProposalCollected);
    return `proposal ${n}: failed — ${why}`;
  };
  const stored = io.secret(placed.env);
  if (stored.source === "refused") return fail(stored.why);
  const started = await startProposerPod(io.cluster.client, io.cluster.template, {
    n,
    suite: step.suite,
    author: name,
    model: entry.model,
    effort: entry.effort,
    driver: placed.driver,
    credentialEnv: placed.env,
    credential: placed.credential,
    ...(stored.source === "store" ? { sealed: { name: placed.env, sealed: stored.sealed } } : {}),
    owner: io.cluster.owner,
    graceMs: PROPOSER_GRACE_MS,
  });
  if ("refused" in started) return fail(started.refused);
  writeJson(launchPath, { ...launch, pod: started.name });
  return `proposal ${n}: started ${started.name} on credential ${placed.credential} for ${step.suite}, varying ${step.champion}`;
}

/** One pass: gather, plan, apply. Null when the policy has no block; the plan's lines otherwise. */
export async function researchPass(io: ResearchIO, o: { manual?: boolean; dryRun?: boolean } = {}): Promise<{ plan: ResearchPlan; lines: string[] } | null> {
  if (io.config.policy.moduleResearch === undefined && inFlightProposals(readProposals(io.dataDir)).length === 0) return null;
  // Refused whole, loudly, when the loop's directory is not the volume's: a brief or a verdict written to the container would vanish with it.
  const problem = ladderDirProblem(io.dataDir, io.runsDir);
  if (problem !== null) return { plan: { steps: [], idle: problem, waiting: [] }, lines: [`refused: ${problem}`] };
  const got = await gatherResearch(io, o);
  if (got === null) return null;
  const plan = planModuleResearch(got.snap);
  if (o.dryRun === true) return { plan, lines: plan.steps.map(stepText) };
  const spend = await writeResearchSpend(io, got.snap);
  const lines = await applyResearch(plan, got.snap, got.proposer, io);
  return { plan, lines: spend !== null ? [spend, ...lines] : lines };
}

/**
 * Why the loop's directory (`<data>/module-ladder`) cannot hold its records,
 * or null when it can: it must be there, writable, and on the same volume
 * as the runs directory (the fleet pod mounts both as subPaths of the data
 * volume; a directory made in the container's own filesystem is not).
 */
export function ladderDirProblem(dataDir: string, runsDir: string): string | null {
  const dir = join(dataDir, MODULE_LADDER_DIR);
  if (!existsSync(dir)) return `${dir} is not there: the fleet pod mounts it from the data volume (subPath ${MODULE_LADDER_DIR}); a chart older than the loop has no such mount`;
  try {
    accessSync(dir, fsConstants.W_OK);
  } catch {
    return `${dir} is not writable by this process`;
  }
  try {
    if (statSync(dir).dev !== statSync(runsDir).dev) return `${dir} is not on the runs directory's volume: a brief or a verdict there would not outlive the pod`;
  } catch (e) {
    return `${dir} or ${runsDir} could not be read (${e instanceof Error ? e.message : String(e)})`;
  }
  return null;
}

/**
 * The hosted subject's spend on the suite today, at list, written beside the
 * proposals for the tick's cap to read (`researchSpendIn`); a line when it
 * wrote one. Runs started today count whole.
 */
async function writeResearchSpend(io: ResearchIO, snap: ResearchSnapshot): Promise<string | null> {
  const hosted = snap.campaigns[0]?.roles?.hosted ?? null;
  if (hosted === null || io.costAtList === undefined) return null;
  const names = new Set(snap.campaigns.map((c) => c.name));
  const day = utcDay(io.now);
  const runs = io.facts.filter((f) => f.campaign !== null && names.has(f.campaign) && f.ref === hosted && utcDay(f.startedAt) === day);
  let usd: number;
  try {
    usd = await io.costAtList(runs);
  } catch (e) {
    return `module research: the hosted subject's spend could not be read — ${e instanceof Error ? e.message : String(e)}`;
  }
  writeJson(join(io.dataDir, MODULE_LADDER_DIR, SPEND_FILE), { day, model: hosted, usd } satisfies ResearchSpend);
  return null;
}

/** A planned step in words, for a dry run. */
export function stepText(s: ResearchPlan["steps"][number]): string {
  switch (s.kind) {
    case "collect":
      return `would collect proposal ${s.n} into ${s.suite}`;
    case "lost":
      return `would record proposal ${s.n} as failed — ${s.why}${s.pod !== undefined ? `, and delete its pod ${s.pod}` : ""}`;
    case "reap":
      return `would delete proposal ${s.n}'s pod ${s.pod}, collected`;
    case "status":
      return s.changes.map((c) => `would set ${c.ref} ${c.status} — ${c.reason}`).join("\n") + (s.champion !== undefined ? `\nwould make ${s.champion} the champion` : "");
    case "propose":
      return `would start proposal ${s.n} for ${s.suite}, varying ${s.champion}`;
  }
}

// ------------------------------------------------------------------ the CLI

/**
 * The research pass's IO in this process over `config`, `facts` and a
 * ledger: the store, the runs directory, and the cluster with the run-pod
 * template the chart mounts, the proposer pods owned by this pod.
 */
export async function researchIOHere(o: { config: FleetConfig; facts: readonly RunFact[]; runsDir: string; now: number; ledger: () => ResearchLedger | undefined; env?: Record<string, string | undefined> }): Promise<ResearchIO> {
  const env = o.env ?? process.env;
  const { K8sClient } = await import("./k8s-client");
  const { costAtListOf, readSuiteTable } = await import("./inspect-modules");
  const client = K8sClient.inCluster(undefined, env);
  const templatePath = env["WRATHBENCH_RUN_POD_TEMPLATE"] ?? "/etc/wrathbench/run-pod/pod.json";
  let cluster: ResearchIO["cluster"] = null;
  let clusterWhy: string | undefined = client === null ? "no Kubernetes ServiceAccount token is mounted" : undefined;
  if (client !== null) {
    try {
      const template = JSON.parse(readFileSync(templatePath, "utf8")) as Pod;
      const name = env["POD_NAME"];
      const uid = env["POD_UID"];
      cluster = { client, template, owner: name !== undefined && name !== "" && uid !== undefined && uid !== "" ? { name, uid } : undefined };
    } catch (e) {
      clusterWhy = `the run pod template ${templatePath} could not be read (${e instanceof Error ? e.message : String(e)})`;
    }
  }
  // The derived store a table's figures come from, opened once per process:
  // the sqlite one holds its file open, and a pass runs every few minutes.
  const { storeOf } = await import("./inspect-campaign");
  const read: typeof readSuiteTable = (ref, x) => {
    derivedStore ??= storeOf(false, x.env, {});
    if ("error" in derivedStore) {
      const why = derivedStore.error;
      derivedStore = undefined;
      return Promise.resolve({ error: why });
    }
    return readSuiteTable(ref, { ...x, deps: { store: derivedStore.store } });
  };
  const costAtList = async (runs: readonly RunFact[]): Promise<number> => {
    derivedStore ??= storeOf(false, env, {});
    const store = "error" in derivedStore ? null : derivedStore.store;
    return costAtListOf(runs, { runsDir: o.runsDir, env, now: o.now, deps: { store } });
  };
  return researchIO({ ...o, cluster, ...(clusterWhy !== undefined ? { clusterWhy } : {}), readSuiteTable: read, costAtList });
}

/** The derived store this process's passes read a suite's figures from (`researchIOHere`). */
let derivedStore: ReturnType<typeof import("./inspect-campaign").storeOf> | undefined;

/** The research pass's IO for a hand step: the store, the runs, and the tick's ledger as `--dry-run` plans it. */
export async function hereIO(now: number): Promise<{ io: ResearchIO } | { error: string }> {
  const { loadConfigForRead, readReportRuns, RUNS_DIR } = await import("./run-fleet-state");
  const { nextTickPlanHere } = await import("./run-fleet-status");
  const loaded = loadConfigForRead();
  if (loaded.config === undefined) return { error: `the config store does not load: ${loaded.error}` };
  const config = loaded.config;
  // Planned afresh at each ask: the supervisor ticks on while this step reads.
  const ledger = (): ResearchLedger | undefined => {
    const plan = nextTickPlanHere(config, Date.now());
    return plan !== undefined ? { book: plan.credentials.book, gate: plan.credentials.gate, holds: plan.holds } : undefined;
  };
  return { io: await researchIOHere({ config, facts: readReportRuns(now).facts, runsDir: RUNS_DIR, now, ledger }) };
}

/** The real IO over this deployment's data directory and store. */
export function researchIO(o: {
  config: FleetConfig;
  facts: readonly RunFact[];
  runsDir: string;
  now: number;
  ledger: () => ResearchLedger | undefined;
  cluster: ResearchIO["cluster"];
  clusterWhy?: string;
  readSuiteTable: (ref: string, x: { runsDir: string; env: Readonly<Record<string, string | undefined>>; now: number }) => Promise<{ table: ModuleTable } | { error: string }>;
  costAtList?: (runs: readonly RunFact[]) => Promise<number>;
}): ResearchIO {
  const dataDir = dirname(o.runsDir);
  return {
    dataDir,
    runsDir: o.runsDir,
    now: o.now,
    config: o.config,
    facts: o.facts,
    openStore: () => new ConfigStore(configDbPath()),
    openReadStore: () => new ConfigStore(configDbPath(), { readonly: true }),
    ledger: o.ledger,
    cluster: o.cluster,
    ...(o.clusterWhy !== undefined ? { clusterWhy: o.clusterWhy } : {}),
    readTable: (ref) => o.readSuiteTable(ref, { runsDir: o.runsDir, env: process.env, now: o.now }),
    ...(o.costAtList !== undefined ? { costAtList: o.costAtList } : {}),
    prompt: () => readProposerPrompt(),
    titles: () => bundleTitles(join(dataDir, "wiki", "bundle.sqlite")),
    scenarios: (ref) => suiteWords(ref),
    reference: () => readFileSync(join(import.meta.dir, "..", "wrath-mcp", "sdk", "API.md"), "utf8"),
    secret: (name) => launchSecret(name),
  };
}

const USAGE = `usage: bun infra/module-research.ts <command>

  propose [--dry-run]   one pass of the research loop by hand: collect what the
                        proposer pods left, decide each candidate's stage, and
                        start a proposal if the caps, the lane and the suite
                        allow one, though policy.moduleResearch.enabled is off
  status                the loop's switch, its proposals and what each candidate waits for
`;

export async function main(argv: readonly string[], out: (s: string) => void = (s) => console.log(s), err: (s: string) => void = (s) => console.error(s)): Promise<number> {
  const [cmd, ...rest] = argv;
  const dryRun = rest.includes("--dry-run");
  if ((cmd !== "propose" && cmd !== "status") || rest.some((a) => a !== "--dry-run") || (cmd === "status" && dryRun)) {
    err(USAGE);
    return 2;
  }
  const now = Date.now();
  const here = await hereIO(now);
  if ("error" in here) {
    err(`module research: ${here.error}`);
    return 1;
  }
  const policy = here.io.config.policy.moduleResearch;
  if (cmd === "status") {
    const got = await gatherResearch(here.io, { manual: false });
    const plan = got !== null ? planModuleResearch(got.snap) : undefined;
    for (const line of researchStatusLines(policy, readProposals(here.io.dataDir), plan)) out(line);
    return 0;
  }
  const r = await researchPass(here.io, { manual: true, dryRun });
  if (r === null) {
    err("module research: the store's policy has no moduleResearch block — set one first (docs/RUNBOOK.md, \"Module research\")");
    return 2;
  }
  for (const line of r.lines) out(line);
  if (r.plan.idle !== null) out(`no proposal: ${r.plan.idle}`);
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
