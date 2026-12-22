/**
 * The module ladder's research loop, as decisions with no I/O: what the
 * gatherer read (`ResearchSnapshot`, `module-research.ts`) in, the writes and
 * the proposal to make out (`planModuleResearch`), and the daily caps the
 * fleet's tick holds the suite's runs by (`moduleResearchCaps`).
 *
 * A candidate module moves through its suite row's statuses, each written
 * with its reason:
 *
 *  1. `proposed` (waiting for the operator, when `approve` is `operator`) or
 *     `check-failed` (never stored), as a proposal is collected;
 *  2. `screening`: its squares are the primary subject's on the climb split
 *     only, two runs each (`expandModuleSuites`). Once those and its
 *     parent's squares there are settled with nothing live, its climb lift
 *     on the primary subject against its parent decides: below 0 is
 *     `rejected`, else `validating`; a lift that cannot be read is `held`;
 *  3. `validating`: every square, every subject and alone. Once its and its
 *     parent's are settled, the six promotion rules (`promotion`,
 *     `viewer/module-ladder.ts`) decide: `promoted` (the new champion, the
 *     old one `retired`), `held` (rule 4 alone fails: it plays by itself; or
 *     a rule still cannot be read with nothing left to run), or `rejected`.
 *
 * A stage is never decided while a square it reads still owes a run or has
 * one live, and never left waiting once nothing more is coming.
 *
 * `policy.moduleResearch.enabled` starts and stops new proposals only: with
 * it off, a proposal in flight is still collected and a candidate's stages
 * are still decided, so nothing is orphaned and its runs still count. The
 * suite row's `enabled` starts and stops the runs.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { campaignSquares, type Campaign, type CampaignSquare, type ProbeRun } from "../runner/src/campaigns";
import type { ModuleResearchPolicy } from "../runner/src/models";
import type { ModuleStatus, ModuleSuiteRow } from "../runner/src/module-store";
import type { SuiteSplit } from "../runner/src/module-suite";
import { parseSubscriptionUsage, type SubscriptionUsage } from "../runner/src/subscription-usage";
import { utcDay, type RunFact } from "../runner/src/run-fact";
import { promotion, splitLift, type ModuleTable, type Pooled, type Promotion } from "../viewer/module-ladder";

// ------------------------------------------------------------------ the caps

/** A suite's subject held for the day by a research cap. */
export interface ResearchCapHold {
  model: string;
  why: string;
}

type CapRun = Pick<RunFact, "campaign" | "ref" | "startedAt"> & Partial<Pick<RunFact, "spendByDay" | "resumesByDay">>;

/**
 * The research suite's campaigns with a subject taken off them for the rest
 * of the UTC day when its cap is reached: the primary subject at
 * `localRunsPerDay` runs on the suite (fresh starts and resumed segments),
 * the hosted subject at `hostedUsdPerDay` of spend on it: its runs' cost at
 * list, as-if-metered, as the last research pass read it (`hostedSpend`,
 * `spend.json`), or the provider's own charge where that is more. Nothing
 * live is touched; the held subject's squares launch nothing new until 00:00
 * UTC. Every other campaign is returned as it was. With no `moduleResearch`
 * block, or no suite named, nothing is held.
 */
export function moduleResearchCaps(
  campaigns: readonly Campaign[],
  policy: ModuleResearchPolicy | undefined,
  runs: readonly CapRun[],
  now: number,
  hostedSpend?: ResearchSpend,
): { campaigns: Campaign[]; holds: ResearchCapHold[]; left?: { model: string; campaigns: ReadonlySet<string>; runs: number } } {
  if (policy === undefined || policy.suite === null) return { campaigns: [...campaigns], holds: [] };
  const mine = campaigns.filter((c) => c.suite !== undefined && c.suite.startsWith(`${policy.suite}@`));
  if (mine.length === 0) return { campaigns: [...campaigns], holds: [] };
  const names = new Set(mine.map((c) => c.name));
  const roles = mine[0]!.roles ?? { primary: null, hosted: null };
  const today = utcDay(now);
  const onSuite = runs.filter((f) => f.campaign !== null && names.has(f.campaign));
  const holds: ResearchCapHold[] = [];
  /** What the primary's cap leaves: a tick that starts several squares counts its own down (`planTick`). */
  let left: { model: string; campaigns: ReadonlySet<string>; runs: number } | undefined;
  // A cap holds only once the operator sets it: a block appearing never starts holding a live suite's subjects.
  if (roles.primary !== null && policy.localRunsPerDay !== null) {
    const cap = policy.localRunsPerDay;
    const n = onSuite.filter((f) => f.ref === roles.primary).reduce((a, f) => a + (utcDay(f.startedAt) === today ? 1 : 0) + (f.resumesByDay?.[today] ?? 0), 0);
    left = { model: roles.primary, campaigns: names, runs: Math.max(0, cap - n) };
    if (n >= cap) holds.push({ model: roles.primary, why: `module research: ${n} run(s) of ${roles.primary} on the suite today, at policy.moduleResearch.localRunsPerDay ${cap} — held until 00:00 UTC` });
  }
  if (roles.hosted !== null && policy.hostedUsdPerDay !== null) {
    const cap = policy.hostedUsdPerDay;
    const charged = onSuite.filter((f) => f.ref === roles.hosted).reduce((a, f) => a + (f.spendByDay?.[today] ?? 0), 0);
    const atList = hostedSpend !== undefined && hostedSpend.day === today && hostedSpend.model === roles.hosted ? hostedSpend.usd : 0;
    const usd = Math.max(charged, atList);
    if (usd >= cap) holds.push({ model: roles.hosted, why: `module research: $${usd.toFixed(2)} spent by ${roles.hosted} on the suite today, at list, at policy.moduleResearch.hostedUsdPerDay $${cap} — held until 00:00 UTC` });
  }
  const rest = left !== undefined ? { left } : {};
  if (holds.length === 0) return { campaigns: [...campaigns], holds, ...rest };
  const held = new Set(holds.map((h) => h.model));
  return { campaigns: campaigns.map((c) => (names.has(c.name) ? { ...c, assignments: c.assignments.filter((a) => !held.has(a.model)) } : c)), holds, ...rest };
}

// ------------------------------------------------------------------ proposals on disk

/** What the fleet wrote when it started a proposal (`launch.json` beside its output). */
export interface ProposalLaunch {
  n: number;
  /** The suite's ref, `<id>@<version>`, it proposes for. */
  suite: string;
  /** The proposer's roster name. */
  author: string;
  /** The champion it varies. */
  champion: string;
  /** The credential its CLI bills, counted on the slot book until it is collected. */
  credential: string | null;
  startedAt: number;
  /** The pod's name, once created. */
  pod: string | null;
}

/** What the fleet wrote when it collected a proposal (`collected.json`). */
export interface ProposalCollected {
  status: "screening" | "proposed" | "check-failed" | "failed";
  ref: string | null;
  reason: string | null;
  /** The proposal's reported cost, as-if-metered; null when its CLI reported none. */
  costUsd: number | null;
  at: number;
}

/** One proposal's directory as read. */
export interface ProposalState {
  n: number;
  launch: ProposalLaunch | null;
  /** The pod left its verdict (`result.json`). */
  hasResult: boolean;
  collected: ProposalCollected | null;
}

/** A proposal started and not yet collected: in flight, and on its credential's slots. */
export function inFlightProposals(proposals: readonly ProposalState[]): ProposalState[] {
  return proposals.filter((p) => p.launch !== null && p.collected === null);
}

/** Beside a proposal's output (`data/module-ladder/proposals/<n>/`): what the fleet started, and what became of it. */
export const LAUNCH_FILE = "launch.json";
export const COLLECTED_FILE = "collected.json";
/** The pod's newest usage reading of its lane (`module-propose.ts` `USAGE_FILE`). */
export const PROPOSAL_USAGE_FILE = "usage.json";
/**
 * Where the module ladder keeps its briefs and proposals under the data
 * directory: the fleet pod's mount of the data volume's subPath of the same
 * name, which a proposer pod's mounts are subPaths of (`proposer-pod.ts`'s
 * `MODULE_LADDER_SUBPATH`; the chart's fleet.yaml; a test holds all three).
 */
export const MODULE_LADDER_DIR = "module-ladder";
const LADDER_DIR = MODULE_LADDER_DIR;

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

function numbered(dir: string): number[] {
  try {
    return readdirSync(dir)
      .filter((n) => /^[1-9][0-9]*$/.test(n))
      .map(Number)
      .sort((a, b) => a - b);
  } catch {
    return [];
  }
}

/**
 * Where the fleet keeps what it knows of proposal `n`: its launch and what
 * became of it. Beside the proposal, never in the directory its pod mounts
 * read-write: nothing a proposer can write is what the fleet decides by.
 */
export function recordDir(dataDir: string, n: number): string {
  return join(dataDir, LADDER_DIR, RECORDS_DIR, String(n));
}
const RECORDS_DIR = "records";

/** Every proposal under the data directory, by number: the fleet's records, and whether its pod left a verdict. */
export function readProposals(dataDir: string): ProposalState[] {
  const ns = [...new Set([...numbered(join(dataDir, LADDER_DIR, RECORDS_DIR)), ...numbered(join(dataDir, LADDER_DIR, "proposals"))])].sort((a, b) => a - b);
  return ns.map((n) => {
    const record = recordDir(dataDir, n);
    return {
      n,
      launch: readJson<ProposalLaunch>(join(record, LAUNCH_FILE)),
      hasResult: existsSync(join(dataDir, LADDER_DIR, "proposals", String(n), "result.json")),
      collected: readJson<ProposalCollected>(join(record, COLLECTED_FILE)),
    };
  });
}

/** The number the next proposal takes: one past every brief, proposal and record there is. */
export function nextProposalNumber(dataDir: string): number {
  const all = [...numbered(join(dataDir, LADDER_DIR, "briefs")), ...numbered(join(dataDir, LADDER_DIR, "proposals")), ...numbered(join(dataDir, LADDER_DIR, RECORDS_DIR))];
  return all.length === 0 ? 1 : Math.max(...all) + 1;
}

/** The proposals in flight on a credential: each holds a slot on the tick's book until it is collected. */
export function proposerSessionsIn(dataDir: string): { credential: string }[] {
  return inFlightProposals(readProposals(dataDir)).flatMap((p) => (p.launch?.credential != null ? [{ credential: p.launch.credential }] : []));
}

/** How many of the newest proposals' usage readings the gate reads: the newest per credential wins (`newestByCredential`). */
const USAGE_PROPOSALS = 20;

/**
 * The lanes' usage as the proposer pods read it (`usage.json`, written as
 * the CLI reports its windows): the tick's credential gate takes these with
 * the runs' own, so a proposal's use of a subscription holds it as a run's
 * does. A file that does not read is no reading.
 */
export function proposerUsageIn(dataDir: string): SubscriptionUsage[] {
  // The pod's word: a reading counts only under the credential the fleet launched it on.
  return readProposals(dataDir)
    .slice(-USAGE_PROPOSALS)
    .flatMap((p) => {
      const u = parseSubscriptionUsage(readJson(join(dataDir, LADDER_DIR, "proposals", String(p.n), PROPOSAL_USAGE_FILE)));
      return u !== undefined && p.launch?.credential != null && u.credential === p.launch.credential ? [u] : [];
    });
}

/** The hosted subject's spend on the suite today, at list, as the last pass read it (`spend.json`). */
export interface ResearchSpend {
  day: string;
  model: string;
  usd: number;
}
export const SPEND_FILE = "spend.json";

/**
 * What the fleet's tick reads of the loop, every tick, whether or not the
 * policy has a `moduleResearch` block (a block deleted with a proposal in
 * flight still holds its slot): the proposals in flight on a credential,
 * the lanes' usage the proposer pods read, and today's hosted spend.
 */
export interface ResearchTickRead {
  sessions: { credential: string }[];
  usage: SubscriptionUsage[];
  spend?: ResearchSpend;
}

export function researchTickRead(dataDir: string, now: number): ResearchTickRead {
  const spend = researchSpendIn(dataDir, now);
  return { sessions: proposerSessionsIn(dataDir), usage: proposerUsageIn(dataDir), ...(spend !== undefined ? { spend } : {}) };
}

/** Today's hosted spend as the last pass wrote it; undefined when it is not today's or there is none. */
export function researchSpendIn(dataDir: string, now: number): ResearchSpend | undefined {
  const s = readJson<ResearchSpend>(join(dataDir, LADDER_DIR, SPEND_FILE));
  return s !== null && s.day === utcDay(now) && typeof s.usd === "number" && typeof s.model === "string" ? s : undefined;
}

/** How often the supervisor runs a pass of the loop. */
export const MODULE_RESEARCH_EVERY_MS = 10 * 60_000;

/** How long a started proposal may show no pod before it is taken as lost: the pod list lags a create. */
export const PROPOSAL_LOST_GRACE_MS = 5 * 60_000;

/**
 * How long a proposer pod may run at all (its `activeDeadlineSeconds`): two
 * turns at their 45-minute ceiling, the checks and the CLI's start.
 */
export const PROPOSER_ACTIVE_DEADLINE_MS = 2 * 60 * 60_000 + 15 * 60_000;
/**
 * A proposal not collected this long after it started is lost whatever its
 * pod says (Pending on an unschedulable node, hung past its deadline): the
 * pass records it and deletes the pod, so it never holds its slot forever.
 */
export const PROPOSAL_MAX_AGE_MS = PROPOSER_ACTIVE_DEADLINE_MS + 15 * 60_000;

/**
 * The fewest comparable scenarios a figure is read on, per subject and
 * split: half the split's scenarios, rounded up, and never under two (or
 * the whole split, when it is smaller). A scenario with no run on a side, one
 * refused for two images or stagings, or one whose square ran out of
 * launches short of its runs, counts as missing.
 */
export function minComparable(splitSize: number): number {
  return Math.min(splitSize, Math.max(2, Math.ceil(splitSize / 2)));
}

// ------------------------------------------------------------------ the snapshot

/** What a candidate's manifest says that the promotion rule reads. */
export interface ModuleFacts {
  /** The checks' verdict as published (`checks.passed`); null when not recorded. */
  checksPassed: boolean | null;
  /** Whether the files rule (the size caps) passed; null when not recorded. */
  withinCaps: boolean | null;
  /** The module it was made from, as a ref; null for a first. */
  parent: string | null;
  /** Whether the loop made it from a proposal (`provenance.kind` "proposed"): only such a module is the loop's to decide. */
  proposed: boolean;
}

/** Where the proposer may start now, or why not, as the gatherer read the fleet's ledger. */
export type ProposerPlace = { ok: true; credential: string | null } | { ok: false; why: string };

export interface ResearchSnapshot {
  now: number;
  policy: ModuleResearchPolicy;
  /** A step the operator asked for by hand (`bun wb modules propose`): a proposal is made though `enabled` is off. */
  manual?: boolean;
  /** The research suite's row, read; or why there is none. */
  suite: { ref: string; row: ModuleSuiteRow } | { why: string };
  /** The suite's campaigns as the config expanded them. */
  campaigns: readonly Campaign[];
  catalog: readonly string[];
  probeRuns: readonly ProbeRun[];
  /** The suite's derivation over its counted runs; null when it was not read (`tableWhy`). */
  table: ModuleTable | null;
  tableWhy?: string;
  modules: ReadonlyMap<string, ModuleFacts>;
  proposals: readonly ProposalState[];
  /** Each proposal's pod by its number, while one exists: up (Pending or Running) or ended. Undefined: pods are not known here. */
  pods?: ReadonlyMap<number, { state: "live" | "ended"; name: string }>;
  /**
   * The store's policy has no `moduleResearch` block (deleted with a
   * proposal in flight): the proposals still in flight are collected, as
   * `proposed`, and nothing else is done.
   */
  blockAbsent?: boolean;
  proposer: ProposerPlace;
  /** Why a proposal cannot be started from here (off the cluster, no template, no instructions); null when it can. */
  launchWhy: string | null;
  /** The number the next proposal takes. */
  nextN: number;
}

/** A status change on the suite row. */
export interface StatusChange {
  ref: string;
  status: ModuleStatus;
  reason: string;
  /** The champion its screen was taken against, recorded with a screen's verdict (`SuiteModule.against`). */
  against?: string;
}

export type ResearchStep =
  /** Collect proposal `n`'s verdict into the store (`collectProposal`). */
  | { kind: "collect"; n: number; suite: string }
  /** Proposal `n` ended with no verdict, or ran past its age: record it as failed, and delete its pod when it has one. */
  | { kind: "lost"; n: number; why: string; pod?: string }
  /** Proposal `n` is collected and its pod still exists: delete it. */
  | { kind: "reap"; n: number; pod: string }
  /** Write these statuses (and the champion) on the suite row, in one write. */
  | { kind: "status"; suite: string; changes: StatusChange[]; champion?: string }
  /** Build proposal `n`'s brief and start its pod. */
  | { kind: "propose"; n: number; suite: string; champion: string; heldOutGate: "passed" | "failed" | null };

export interface ResearchPlan {
  steps: ResearchStep[];
  /** Why no proposal is started on this pass; null when one is. */
  idle: string | null;
  /** What each candidate waits for, for the status lines. */
  waiting: { ref: string; status: ModuleStatus; why: string }[];
}

// ------------------------------------------------------------------ the decisions

/** The climb split's cells per campaign name, read off the table. */
function climbCellsOf(table: ModuleTable): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const t of table.scenarios) {
    if (t.scenario.split !== "climb") continue;
    const id = t.scenario.definition.slice(0, t.scenario.definition.lastIndexOf("@"));
    const set = out.get(id) ?? new Set<string>();
    set.add(t.scenario.cell);
    out.set(id, set);
  }
  return out;
}

function figure(f: Pooled): string {
  if (f.estimate === null) return "unreadable";
  return `${f.estimate >= 0 ? "+" : ""}${f.estimate.toFixed(3)}${f.se === null ? "" : ` ± ${f.se.toFixed(3)} SE`}`;
}

/** Whether every square is settled with nothing live, or the first that is not. */
function unsettled(squares: readonly CampaignSquare[]): CampaignSquare | undefined {
  return squares.find((s) => s.settled === null || s.live > 0);
}

function squareText(s: CampaignSquare): string {
  return `${s.campaign} ${s.cell.id}/${s.arm.id}${s.module !== null ? `/${s.module}` : ""} for ${s.ref} (${s.done}/${s.want}${s.live > 0 ? `, ${s.live} live` : ""})`;
}

/** The six rules' verdicts in one line, and why each that did not pass did not. */
export function promotionText(p: Promotion): string {
  const verdicts = p.rules.map((r) => `${r.rule} ${r.verdict}`).join(", ");
  const why = p.rules.filter((r) => r.verdict !== "pass").map((r) => `rule ${r.rule} (${r.name}): ${r.why}`);
  return `${verdicts}${why.length > 0 ? `; ${why.join("; ")}` : ""}`;
}

/** The validation reason's prefix: what marks a candidate that reached the held-out split. */
export const VALIDATION_PREFIX = "validation:";

/**
 * Every write and the next proposal, from one snapshot: collect what the
 * pods left, decide each candidate's stage, then start a proposal when
 * everything allows it.
 */
export function planModuleResearch(s: ResearchSnapshot): ResearchPlan {
  const steps: ResearchStep[] = [];
  const waiting: ResearchPlan["waiting"] = [];
  const suiteRef = "ref" in s.suite ? s.suite.ref : null;

  // 1. Proposals: a verdict is collected; a pod gone with none, or a
  // proposal past its age whatever its pod says, is lost; a pod is deleted
  // only as the label-selected list names it, never by a name a file holds.
  for (const p of s.proposals) {
    const pod = s.pods?.get(p.n);
    if (p.collected !== null) {
      if (pod !== undefined) steps.push({ kind: "reap", n: p.n, pod: pod.name });
      continue;
    }
    if (p.hasResult) {
      steps.push({ kind: "collect", n: p.n, suite: p.launch?.suite ?? suiteRef ?? "" });
      continue;
    }
    if (p.launch === null) continue;
    const age = s.now - p.launch.startedAt;
    if (age > PROPOSAL_MAX_AGE_MS) {
      steps.push({ kind: "lost", n: p.n, why: `not collected ${Math.round(age / 60_000)} minutes after it started, past the ${Math.round(PROPOSAL_MAX_AGE_MS / 60_000)}-minute limit${pod?.state === "live" ? "; its pod, still up, is deleted" : ""}`, ...(pod !== undefined ? { pod: pod.name } : {}) });
      continue;
    }
    if (s.pods === undefined) continue;
    if (pod?.state === "live" || age < PROPOSAL_LOST_GRACE_MS) continue;
    steps.push({ kind: "lost", n: p.n, why: `its pod${pod !== undefined ? ` ${pod.name}` : ""} ended with no verdict`, ...(pod !== undefined ? { pod: pod.name } : {}) });
  }

  if (s.blockAbsent === true) return { steps, idle: "the store's policy has no moduleResearch block", waiting };
  if (!("ref" in s.suite)) return { steps, idle: s.suite.why, waiting };
  const { ref, row } = s.suite;
  const primary = row.subjects[0]?.model ?? null;
  const hosted = row.subjects[1]?.model ?? null;
  const squares = s.campaigns.flatMap((c) => campaignSquares(c, s.catalog, s.probeRuns));

  // 2. Each candidate the loop made, decided once nothing it reads is still
  // coming, always against the champion as it stands: never over it. A
  // module the loop did not make from a proposal is the operator's: measured
  // as its status says, never decided here.
  const changes: StatusChange[] = [];
  let champion: string | undefined;
  const base = row.champion;
  const candidates = row.modules.filter((m) => (m.status === "screening" || m.status === "validating") && m.ref !== base && s.modules.get(m.ref)?.proposed === true);
  for (const m of candidates) {
    const facts = s.modules.get(m.ref)!;
    if (base === null) {
      changes.push({ ref: m.ref, status: "held", reason: `${m.status}: the suite has no champion to measure it against` });
      continue;
    }
    if (s.table === null) {
      waiting.push({ ref: m.ref, status: m.status, why: `the suite's runs were not read: ${s.tableWhy ?? "no table"}` });
      continue;
    }
    // The screen: a screening candidate's, or a validating one's whose screen
    // was against a champion since replaced. Taken in place, once per change
    // of champion: its verdict records the champion it was against, and a
    // validating candidate keeps its status and its squares through it.
    const against = m.against ?? facts.parent;
    if (m.status === "screening" || against !== base) {
      const rescreen = m.status === "validating";
      if (primary === null) {
        changes.push({ ref: m.ref, status: "held", reason: "screening: the suite row names no subject to screen it with" });
        continue;
      }
      const climb = climbCellsOf(s.table);
      const reads = squares.filter((q) => q.ref === primary && (q.module === m.ref || q.module === base) && climb.get(q.campaign)?.has(q.cell.id) === true);
      if (!reads.some((q) => q.module === m.ref)) {
        changes.push({ ref: m.ref, status: "held", reason: `screening: it has no square to run (is ${primary} assigned a seeded arm on the climb split?)` });
        continue;
      }
      const open = unsettled(reads);
      if (open !== undefined) {
        waiting.push({ ref: m.ref, status: m.status, why: `square ${squareText(open)}` });
        continue;
      }
      const d = splitLift(s.table, { kind: "seeded", module: m.ref }, { kind: "seeded", module: base }, "climb", [primary]);
      const lineage = rescreen ? `re-screened (its screen was against ${against ?? "no champion"}): ` : "";
      const read = `δ̄ ${figure(d)} against the champion ${base} on the climb split, ${primary}`;
      const short = evidenceShort(s.table, squares, [{ figure: d, subject: primary, scope: "climb" }], [m.ref, base]);
      if (d.estimate === null || short !== null) {
        const why = short ?? ([...new Set(d.excluded.map((x) => x.why))].join("; ") || "no scenario to read it on");
        changes.push({ ref: m.ref, status: "held", reason: `screening: ${lineage}${read} with every square settled (${why})`, against: base });
      } else if (d.estimate < 0) changes.push({ ref: m.ref, status: "rejected", reason: `screening: ${lineage}${read}, below 0`, against: base });
      else changes.push({ ref: m.ref, status: "validating", reason: `screening: ${lineage}${read}, at or above 0`, against: base });
      continue;
    }
    // validating, its screen against the champion as it stands
    if (primary === null || hosted === null) {
      changes.push({ ref: m.ref, status: "held", reason: "validation: the promotion rule reads two subjects, a primary and a hosted check; the suite row names fewer" });
      continue;
    }
    if (champion !== undefined) {
      // Another candidate became the champion this pass: this one is re-screened against it next pass.
      waiting.push({ ref: m.ref, status: m.status, why: `${champion} became the champion this pass; it is screened against it next pass` });
      continue;
    }
    const reads = squares.filter((q) => q.module === m.ref || q.module === base);
    const open = unsettled(reads);
    if (open !== undefined) {
      waiting.push({ ref: m.ref, status: m.status, why: `square ${squareText(open)}` });
      continue;
    }
    const p = promotion(s.table, { candidate: m.ref, parent: base, primary, hosted, checksPassed: facts.checksPassed, withinCaps: facts.withinCaps });
    const r1 = p.rules.find((r) => r.rule === 1)!.figure!;
    const r2 = p.rules.find((r) => r.rule === 2)!.figures!;
    const r3 = p.rules.find((r) => r.rule === 3)!.figure!;
    const r4 = p.rules.find((r) => r.rule === 4)!.figure!;
    const short = evidenceShort(
      s.table,
      squares,
      [
        { figure: r1, subject: primary, scope: "climb" },
        { figure: r3, subject: hosted, scope: "climb" },
        { figure: r2[primary]!, subject: primary, scope: "heldout" },
        { figure: r2[hosted]!, subject: hosted, scope: "heldout" },
        { figure: r4, subject: primary, scope: "directed" },
        { figure: r4, subject: hosted, scope: "directed" },
      ],
      [m.ref, base],
    );
    if (short !== null) {
      changes.push({ ref: m.ref, status: "held", reason: `${VALIDATION_PREFIX} too little comparable evidence with every square settled: ${short}` });
      continue;
    }
    const text = `${VALIDATION_PREFIX} ${p.outcome === "undecided" ? "undecided with every square settled" : p.outcome}: ${promotionText(p)}`;
    if (p.outcome === "promote" && s.policy.approve === "operator") {
      // The verdict is the loop's; making a champion is the operator's.
      changes.push({ ref: m.ref, status: "held", reason: `${text}; waits for the operator to make it the champion: bun wb modules assign ${ref.slice(0, ref.lastIndexOf("@"))} ${m.ref} --champion --yes` });
    } else if (p.outcome === "promote") {
      changes.push({ ref: m.ref, status: "promoted", reason: text });
      changes.push({ ref: base, status: "retired", reason: `replaced as champion by ${m.ref}` });
      champion = m.ref;
    } else if (p.outcome === "reject") changes.push({ ref: m.ref, status: "rejected", reason: text });
    else changes.push({ ref: m.ref, status: "held", reason: p.outcome === "hold" ? `${VALIDATION_PREFIX} plays by itself: ${promotionText(p)}` : text });
  }
  if (changes.length > 0) steps.push({ kind: "status", suite: ref, changes, ...(champion !== undefined ? { champion } : {}) });

  // 3. A new proposal, when everything allows one.
  const ended = new Set(changes.filter((c) => c.status === "rejected" || c.status === "held" || c.status === "promoted").map((c) => c.ref));
  const idle = proposalGate(s, { candidates: candidates.filter((c) => !ended.has(c.ref)).length, primary, hosted });
  if (idle !== null) return { steps, idle, waiting };
  const champ = champion ?? row.champion!;
  steps.push({ kind: "propose", n: s.nextN, suite: ref, champion: champ, heldOutGate: lastHeldOutGate(s, row, primary!, hosted!) });
  return { steps, idle: null, waiting };
}

/** What a figure is read over: a split, or the directed scenarios (the model share). */
export type EvidenceScope = SuiteSplit | "directed";

/**
 * Why a decision's figures rest on too few scenarios, or null when each has
 * its minimum (`minComparable`): per figure, the scenarios it was read on for
 * its subject, less any where a square of the candidate or the champion for
 * that subject ran out of launches short of its runs.
 */
export function evidenceShort(
  table: ModuleTable,
  squares: readonly CampaignSquare[],
  reads: readonly { figure: Pooled; subject: string; scope: EvidenceScope }[],
  modules: readonly string[],
): string | null {
  const scenarioOf = new Map(table.scenarios.map((t) => [`${t.scenario.definition}\u0000${t.scenario.cell}`, t.scenario.id]));
  const capped = (subject: string): Set<string> =>
    new Set(
      squares
        .filter((q) => q.ref === subject && q.module !== null && modules.includes(q.module) && q.settled === "capped" && q.done < q.want)
        .flatMap((q) => ((id) => (id !== undefined ? [id] : []))(scenarioOf.get(`${q.campaign}@${q.version}\u0000${q.cell.id}`))),
    );
  const out: string[] = [];
  for (const r of reads) {
    const total = table.scenarios.filter((t) => (r.scope === "directed" ? t.scenario.family === "directed" : t.scenario.split === r.scope)).length;
    const min = minComparable(total);
    const lost = capped(r.subject);
    const n = (r.figure.scenarios[r.subject] ?? []).filter((id) => !lost.has(id)).length;
    if (n < min) out.push(`${n} comparable ${r.scope} scenario(s) for ${r.subject}, under the minimum of ${min} of ${total} (a scenario with no run on a side, refused, or capped short counts as missing)`);
  }
  return out.length === 0 ? null : out.join("; ");
}

/**
 * Why no proposal starts on this pass, or null when one may: the switch,
 * the suite, its champion and subjects, what is in flight, the day's caps,
 * the proposer's lane, and where it would run. In that order, so the line
 * an operator reads is the first thing to fix.
 */
export function proposalGate(s: ResearchSnapshot, o: { candidates: number; primary: string | null; hosted: string | null }): string | null {
  const p = s.policy;
  if (!p.enabled && s.manual !== true) return "policy.moduleResearch.enabled is off";
  if (p.suite === null) return "policy.moduleResearch.suite names no suite";
  if (p.proposer === null) return "policy.moduleResearch.proposer names no roster entry";
  if (!("ref" in s.suite)) return s.suite.why;
  const row = s.suite.row;
  if (!row.enabled) return `module-suites/${p.suite} is disabled: a candidate's runs would not run`;
  if (row.champion === null) return `module-suites/${p.suite} has no champion to propose a variant of`;
  if (o.primary === null || o.hosted === null) return `module-suites/${p.suite} names fewer than two subjects (a primary and a hosted check)`;
  const proposed = row.modules.filter((m) => m.status === "proposed").length;
  const flying = inFlightProposals(s.proposals).length;
  const inFlight = flying + o.candidates + proposed;
  if (inFlight >= p.inFlight) {
    return `${inFlight} in flight (${flying} proposal(s), ${o.candidates} candidate(s) screening or validating, ${proposed} waiting for the operator), at policy.moduleResearch.inFlight ${p.inFlight}`;
  }
  const today = utcDay(s.now);
  const started = s.proposals.filter((x) => x.launch !== null && utcDay(x.launch.startedAt) === today);
  if (started.length >= p.proposalsPerDay) return `${started.length} proposal(s) started today, at policy.moduleResearch.proposalsPerDay ${p.proposalsPerDay} — until 00:00 UTC`;
  // A proposal whose CLI reported no cost counts nothing here; the day's count above still bounds it.
  const spent = started.reduce((a, x) => a + (x.collected?.costUsd ?? 0), 0);
  if (spent >= p.proposerUsdPerDay) return `$${spent.toFixed(2)} of proposals today, at policy.moduleResearch.proposerUsdPerDay $${p.proposerUsdPerDay} — until 00:00 UTC`;
  if (s.table !== null) {
    const champ = row.champion;
    const runs = s.table.scenarios.filter((t) => t.scenario.split === "climb").reduce((a, t) => a + Object.values(t.modules[champ] ?? {}).reduce((b, c) => b + c.n, 0), 0);
    if (runs === 0) return `the champion ${champ} has no counted climb run yet: its brief would have nothing to show`;
  } else return `the suite's runs were not read: ${s.tableWhy ?? "no table"}`;
  if (!s.proposer.ok) return `the proposer ${p.proposer}: ${s.proposer.why}`;
  if (s.launchWhy !== null) return s.launchWhy;
  return null;
}

/** Whether the last candidate that reached validation held up on the held-out split: all a proposer is told of it. */
function lastHeldOutGate(s: ResearchSnapshot, row: ModuleSuiteRow, primary: string, hosted: string): "passed" | "failed" | null {
  if (s.table === null) return null;
  const last = [...row.modules].filter((m) => m.reason?.startsWith(VALIDATION_PREFIX) === true).sort((a, b) => b.addedAt - a.addedAt)[0];
  if (last === undefined) return null;
  const parent = s.modules.get(last.ref)?.parent ?? null;
  if (parent === null) return null;
  const rule = promotion(s.table, { candidate: last.ref, parent, primary, hosted, checksPassed: null, withinCaps: null }).rules.find((r) => r.rule === 2);
  return rule?.verdict === "pass" ? "passed" : rule?.verdict === "fail" ? "failed" : null;
}

// ------------------------------------------------------------------ status

/** The research loop's state in lines, for `bun wb modules status`: the switch, each proposal, what each candidate waits for. */
export function researchStatusLines(policy: ModuleResearchPolicy | undefined, proposals: readonly ProposalState[], plan?: ResearchPlan): string[] {
  if (policy === undefined) return ["module research: no policy.moduleResearch block — the loop does nothing"];
  const out = [
    `module research: ${policy.enabled ? "on" : "off"} · suite ${policy.suite ?? "none"} · proposer ${policy.proposer ?? "none"} · approve ${policy.approve}`,
    `  caps in effect: proposals ${policy.proposalsPerDay}/day, ${policy.inFlight} in flight, proposer $${policy.proposerUsdPerDay}/day; the suite's runs: primary ${policy.localRunsPerDay === null ? "no cap" : `${policy.localRunsPerDay} runs/day`}, hosted ${policy.hostedUsdPerDay === null ? "no cap" : `$${policy.hostedUsdPerDay}/day at list`}`,
  ];
  for (const p of proposals.slice(-10)) {
    const started = p.launch !== null ? `started ${new Date(p.launch.startedAt).toISOString()}${p.launch.pod !== null ? ` as ${p.launch.pod}` : ""} on ${p.launch.credential ?? "no credential"}` : "staged";
    const state = p.collected !== null ? `${p.collected.status}${p.collected.ref !== null ? ` ${p.collected.ref}` : ""}${p.collected.costUsd !== null ? `, $${p.collected.costUsd.toFixed(2)}` : ""}${p.collected.reason !== null ? ` — ${p.collected.reason}` : ""}` : p.hasResult ? "verdict waiting to be collected" : "in flight";
    out.push(`  proposal ${p.n}: ${started}; ${state}`);
  }
  if (plan !== undefined) {
    for (const w of plan.waiting) out.push(`  ${w.ref} ${w.status}: waits for ${w.why}`);
    out.push(`  next proposal: ${plan.idle === null ? "this pass" : `held — ${plan.idle}`}`);
  }
  return out;
}

