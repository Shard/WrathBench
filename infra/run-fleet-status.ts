/**
 * How the read-only commands RENDER it: every format* helper, plus the three
 * printers behind --status, --live-runs and --dry-run.
 *
 * Imports run-fleet-config, run-fleet-plan and run-fleet-state; never the entry
 * point. It prints; it never spawns, writes, or holds supervisor state — a
 * --status reader is a different process from the supervisor it reports on.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type ConfigRefusal,
  type FleetConfig,
  type FleetJob,
  type FleetPreflight,
  type FleetRosterEntry,
  type JobSource,
  type JobSpawn,
  pinnedJobs,
  policyExclusion,
  poolJobs,
  preflightAccounts,
  type PreflightRecord,
  probeRunsOf,
  rosterModels,
  scheduledAccounts,
  withoutEvals,
} from "./run-fleet-config";
import {
  type ConfigRejection,
  countedFrom,
  type CountedRuns,
  type EndedRun,
  fillEntries,
  type FleetPause,
  fmtElapsed,
  fmtPaused,
  HEARTBEAT_STALE_MS,
  type SupervisorView,
  type TickHold,
  type TickPlan,
  type TickSnapshot,
  diskHoldOf,
  isExtraJob,
  type Occupant,
  owedCopies,
  owesNothing,
  PAUSE_SIDECAR,
  type PausedListing,
  pausesOnDrain,
  implicitPauses,
  holdsAssignment,
  planStaleRuns,
  planTick,
  progressLabel,
  providerResetOf,
  type ResumePlan,
  settledSquareWhy,
  type Character,
  charactersFrom,
  liveCharactersFrom,
  characterStanding,
  TICK_MS,
  unownedLiveRuns,
  countOutsideRuns,
  outsideRuns,
} from "./run-fleet-plan";
import { fmtAge } from "./inspect-run";
import { researchTickRead } from "./module-research-plan";
import { SCORED_EPISODES_WAIT } from "../runner/src/config";
import { CONTAINER, type FleetState, foreignRosters, jobArgv, rosterResumes, jobCoolingOf, jobDefers, jobJsonlPath, jobLogPath, jobsByAccount, lastLaunchedRunId, liveJobsFromState, loadConfigForRead, runHasImageRecord, pidAlive, readPauseSidecar, readReportRuns, type ReportRuns, resolveStatePath, runProgress, liveRunStuck, RUNS_DIR, STATE_PATH, type StateJob, unarchived, volumeFreeBytes, volumeUsage, credentialIdsOf } from "./run-fleet-state";
import { resolveSmoke } from "./preflight-smoke";
import { readMeta } from "../runner/src/trajectory";
import { maskCredentialShapes } from "../runner/src/secret-scan";
import { accountHeldBy, accountHolders } from "./run-roster";
import { EPISODE_LIST, EPISODES, FANOUT_EPISODE_IDS, type EpisodeId, type ScoredEpisodeId } from "../runner/src/episodes";
import { className as classNameOf, raceName as raceNameOf } from "../runner/src/characters";
import { readImageRecord, runPodsHere } from "./run-pod";
import { runCampaignFile } from "../runner/src/campaign-file";
import { campaignSquares, isConcluded, type Campaign, type CampaignRefusal, type ProbeRun } from "../runner/src/campaigns";
import { EMPTY_STORE_HINT } from "../runner/src/config-store";
import { configDbPath } from "../runner/src/config-read";
import { resolveStoreSecrets } from "../runner/src/store-secrets";
import { resumesOnPause } from "../runner/src/lapse";
import {
  credentialStatuses,
  formatCredentialStatus,
  publishedReads,
  type ReadHold,
  readHoldsOf,
  SlotBook,
  type CredentialGate,
  type CredentialStatus,
} from "./run-fleet-credentials";
import type { CredentialRead } from "../runner/src/credential-health";
import { worldsHere } from "./world";
import { formatModelLists } from "./run-fleet-model-lists";
import { readModelListsSidecar } from "../runner/src/model-lists";
import { readCredentialUsage, type SubscriptionUsage } from "../runner/src/subscription-usage";
import { providerById } from "../runner/src/credential-slots";
import { rosterPriceGap } from "../viewer/pricing";
import { catalogueKeyOf } from "./model-catalogue";
import { byNewestStart, DEFAULT_POLICY as DEFAULT_POLICY_FOR_FORMAT, extrasSoFar, formatOutstanding, isStandingPause, LADDER_MS, type ModelState, modelStates, outstandingWork, readModelsSidecar, schedulability, type SchedulingPolicy, STATS_EPISODES, TIER_TABLE, holdsWitness, verdictForGroups } from "../runner/src/models";
import type { RunFact, UnstampedRun } from "../runner/src/run-fact";
import { TIERS } from "../runner/src/roster-entry";
import { GROUPS_ENV, groupsEnvValue, groupsFromEnv, type Groups } from "../viewer/groups";

/**
 * The --status character rows: one per `idle: "unlimited"` ref. Pure.
 * `live` (`liveCharactersFrom`) names the run a ref is playing now; it is the
 * row's head while it plays, since `characters` (`charactersFrom`, the tick's
 * "continue from") leaves a live run out and would name its predecessor.
 */
/**
 * The start keys of the roster, said once so `fleet status` cannot be read as
 * scoring an entry on the start it names (operator, 2026-11-15): each level
 * episode's own start, then every entry that carries `race`, `class` or
 * `chooseStart`, which set its freeplay start and nothing a scored episode
 * plays. Nothing when no entry carries one. Pure.
 */
function formatStartKeys(roster: Readonly<Record<string, Pick<FleetRosterEntry, "race" | "class" | "chooseStart">>>): string[] {
  const own = Object.entries(roster).filter(([, e]) => e.race !== undefined || e.class !== undefined || e.chooseStart === true);
  if (own.length === 0) return [];
  const fixed = EPISODE_LIST.flatMap((t) =>
    t.start === undefined ? [] : [`${t.id} ${raceNameOf(t.start.race)} ${classNameOf(t.start.class)} (race ${t.start.race}, class ${t.start.class})`],
  );
  return [
    `start: ${fixed.join(", ")} for every model; an entry's race, class or chooseStart is its freeplay start only`,
    ...own.map(([name, e]) =>
      e.chooseStart === true
        ? `  ${name}: chooseStart — the model chooses its race and class on freeplay`
        : `  ${name}: ${[e.race !== undefined ? `race ${e.race}` : null, e.class !== undefined ? `class ${e.class}` : null].filter((x) => x !== null).join(", ")} — freeplay only`,
    ),
  ];
}

function formatCharacters(
  roster: Record<string, FleetRosterEntry>,
  characters: ReadonlyMap<string, Character>,
  occupants: ReadonlyMap<string, Occupant>,
  running: ReadonlySet<string>,
  live: ReadonlyMap<string, Character> = new Map(),
): string[] {
  const out: string[] = [];
  for (const [ref, e] of Object.entries(roster)) {
    if (e.idle !== "unlimited") continue;
    const playing = live.get(ref);
    if (playing !== undefined) {
      out.push(`character ${ref}: head ${playing.runId} on ${playing.account} as ${playing.character} — in flight`);
      continue;
    }
    const st = characters.get(ref);
    if (st === undefined) {
      out.push(`character ${ref}: no head — ${running.has(ref) ? "first session in flight" : "next pick starts fresh"}`);
      continue;
    }
    const standing = characterStanding(ref, st, occupants);
    const verdict =
      running.has(ref)
        ? "in flight"
        : standing.kind === "free"
          ? "continuable"
          : standing.kind === "own"
            ? "own account, resuming"
            : standing.kind === "boundary"
              ? `held: ${standing.occupant} on it until its episode boundary`
              : `occupied by ${standing.occupant}'s character: fresh-next on a free account, lineage dropped`;
    out.push(`character ${ref}: head ${st.runId} on ${st.account} as ${st.character} — ${verdict}`);
  }
  return out;
}

/**
 * The accounts table's note for a paused run on a free account. Pure.
 *
 * The elapsed figure is the run's episode clock AT its pause, so it stands
 * still for as long as the run stays paused; the note says how long ago the
 * pause was, or a run paused for weeks reads like one that stopped a minute
 * ago. And it says what the resume plan does with the run, from the plan
 * itself: resumed, ended, listed under "paused runs not resumed", or — a cold
 * run of another harness series, which `planResumes` neither resumes, ends
 * nor lists — left out of every plan, with why.
 */
function formatPausedAccountNote(o: {
  run: Pick<RunFact, "runId" | "pause" | "episodeMs" | "harnessSeries">;
  progress?: { level: number; xp: number };
  plan: { resume: readonly Pick<ResumePlan, "runId">[]; listed: readonly Pick<PausedListing, "runId">[]; end: readonly EndedRun[] };
  fleetUp: boolean;
  now: number;
  /** The supervisor's harness series (`policy.series`); undefined when the config did not load. */
  series?: string | null;
}): string {
  const { run, plan, fleetUp } = o;
  const p = run.pause!;
  const prog = o.progress !== undefined ? ` L${o.progress.level} ${o.progress.xp}xp` : "";
  const ending = plan.end.find((e) => e.runId === run.runId);
  if (ending !== undefined) {
    return `${formatEndedRun(ending)} — ${run.runId}${prog}, ${fleetUp ? "ended on the next tick" : "ended when the fleet starts"} and reattempted fresh`;
  }
  const reset = providerResetOf(p);
  const head =
    `paused ${fmtAge(o.now - p.at)} ago (${p.reason}${reset !== undefined ? `, provider reset ${new Date(reset).toLocaleString()}` : ""}, ` +
    `${fmtPaused(p.episodeElapsedMs, run.episodeMs)}) — ${run.runId}${prog}`;
  if (plan.resume.some((r) => r.runId === run.runId)) return `${head}, ${fleetUp ? "resumes on the next tick" : "resumes when the fleet starts"}`;
  if (plan.listed.some((l) => l.runId === run.runId)) return `${head}, not resumed (listed below)`;
  if (o.series !== undefined && o.series !== null && run.harnessSeries !== o.series) {
    return (
      `${head}, not resumed or listed: harness series ${run.harnessSeries ?? "unversioned"}, this supervisor runs ${o.series}, ` +
      `and the run has been cold too long to list — resume by hand (--resume ${run.runId}) or archive`
    );
  }
  return `${head}, not in the resume plan`;
}

/** One line per run the supervisor would end rather than resume, for --status and --dry-run. */
function formatEnded(ended: readonly EndedRun[], fleetUp: boolean): string[] {
  if (ended.length === 0) return [];
  return [
    `lapsed runs the supervisor ${fleetUp ? "ends on its next tick" : "will end when it starts"} (${ended.length}):`,
    ...ended.map((e) => `  ${e.runId} — ${formatEndedRun(e)}`),
  ];
}

/**
 * "failed attempt: quota-exhausted …" — how a lapsed eval run reads on
 * `--status` and in the strip. It is never called "paused" there: the run is
 * over. What it costs the model is a rung of its cooling ladder, which the
 * model's own line shows.
 */
export function formatEndedRun(e: EndedRun): string {
  // `manual` is the supervisor ending a run for a reason its detail already
  // states in full ("ended by the supervisor: …"), so it gets no head of its own.
  const head = e.reason === "attempt-failed" ? "failed attempt: " : e.reason === "stale" ? "stale: " : "";
  return `${head}${e.detail}`;
}

/**
 * One line per paused run the supervisor is not resuming, for --status and
 * --dry-run. `detailOf` adds what the pause itself said (`pauseDetailOf`):
 * operator-only, never on `PausedListing`, whose `why` the public fleet page
 * carries.
 */
function formatPaused(listed: readonly PausedListing[], detailOf?: (l: PausedListing) => string | undefined): string[] {
  if (listed.length === 0) return [];
  return [
    `paused runs not resumed (${listed.length}):`,
    ...listed.map((l) => {
      const detail = detailOf?.(l);
      return `  ${l.runId} — ${l.model}${l.account !== null ? ` on ${l.account}` : ""}: ${l.reason}, ${fmtPaused(l.elapsedMs, l.budgetMs)} — ${l.why}${detail !== undefined ? ` — CLI: ${detail}` : ""}`;
    }),
  ];
}

/**
 * A pause's detail — the CLI's own stderr line for an `infrastructure-failed`
 * pause — as one line of at most `max` characters: whitespace collapsed, the
 * log line's timestamp, level and module target dropped, every absolute path
 * shortened to `…` (the message is what tells a full disk from a broken
 * store), credential shapes masked. Undefined for an empty one.
 */
export function pauseDetailLine(detail: string | undefined | null, max = 120): string | undefined {
  if (detail === undefined || detail === null) return undefined;
  let s = detail.replace(/\s+/g, " ").trim();
  s = s.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+(?:ERROR|WARN|INFO|DEBUG|TRACE)\s+/, "");
  s = s.replace(/^[a-z_][a-z0-9_]*(?:::[a-z_][a-z0-9_]*)+:\s+/, "");
  s = s.replace(/(?<![\w.~-])\/(?:[^\s/;:,"']+\/)+[^\s/;:,"']*/g, "…");
  s = maskCredentialShapes(s);
  if (s.length === 0) return undefined;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * The detail lookup `formatPaused` takes: an `infrastructure-failed` pause's
 * own words, off the run's meta.json pause mark; nothing for any other pause.
 */
function pauseDetailOf(runsDir: string = RUNS_DIR): (l: PausedListing) => string | undefined {
  return (l) => (l.reason === "infrastructure-failed" ? pauseDetailLine(readMeta(join(runsDir, l.runId))?.pause?.detail) : undefined);
}

/** The volume line for a Codex home credential: how full the directory its variable names here is. */
function codexHomeVolume(c: Pick<CredentialStatus, "provider" | "secretEnv">, env: Record<string, string | undefined> = process.env): string | undefined {
  if (providerById(c.provider)?.holds !== "home") return undefined;
  const dir = env[c.secretEnv];
  return dir !== undefined && dir.length > 0 ? volumeUsage(dir) : undefined;
}

/**
 * What the credentials' gate reads beyond the runs, for a reader that is not
 * the supervisor (`--status`, the dry run): the usage readings it left beside
 * the runs, and the holds the supervisor's last reads of its keys put on
 * credentials (`publishedReads`, fleet-state.json), the way its tick holds by
 * its own (`FleetGoUsage.readHolds`), so a Go credential whose key was refused
 * never reads open here. The reads come back too, for the statuses' health.
 */
export function readerCredentialReads(
  credentials: FleetConfig["credentials"],
  published: readonly Pick<CredentialStatus, "id" | "lastRead">[] | undefined,
  runsDir: string = RUNS_DIR,
): { usage: SubscriptionUsage[]; readHolds: Map<string, ReadHold>; reads: Map<string, CredentialRead> } {
  const reads = publishedReads(credentials, published);
  return { usage: readCredentialUsage(runsDir), readHolds: readHoldsOf(credentials, reads), reads };
}

/**
 * The credentials' state as this reader sees it, for when the supervisor's
 * own view is not to hand: every live run on its recorded credential's slots
 * and its driver's host sessions (`liveCredentials` on the tick is the same
 * read), under the same budgets.
 */
export function localCredentialStatuses(
  config: Pick<FleetConfig, "credentials" | "policy" | "roster">,
  gate: CredentialGate,
  runs: readonly RunFact[],
  /** The runs with no episode (`readReportRuns`): a live one is on its credential's slot like any run the fleet did not launch. */
  unstamped: readonly UnstampedRun[] = [],
  /** The supervisor's last reads of its keys (`readerCredentialReads`): the statuses' health input. */
  reads?: ReadonlyMap<string, CredentialRead>,
): CredentialStatus[] {
  const book = new SlotBook(config.credentials, config.policy.maxSessions);
  // A run the fleet did not launch is on its credential's slot alone, as the tick counts it (`countOutsideRuns`).
  const outside = outsideRuns([...runs, ...unstamped]);
  const theirs = new Set(outside.map((f) => f.runId));
  for (const f of runs) if (f.live && !theirs.has(f.runId)) book.add(book.keysOf(f.driver ?? undefined, f.credential), f.party != null ? 1 : 1);
  countOutsideRuns(book, outside);
  return credentialStatuses({ credentials: config.credentials, book, gate, runs: [...runs, ...unstamped], secrets: resolveStoreSecrets(process.env), ...(reads !== undefined ? { reads } : {}) });
}

/**
 * The first thing `--status` prints while the config is rejected (a document
 * the supervisor's parser refuses, or a store it could not open). The failure
 * it covers is silent by construction — the operator's edit looks fine to
 * THEM and is ignored by the supervisor — so the banner says both halves:
 * rejected since when, and that the store's enabled flags are not what is
 * running.
 */
function formatConfigBanner(rej: ConfigRejection | undefined, loadedAt: number | undefined): string[] {
  if (rej === undefined) return [];
  return [
    `!! config REJECTED since ${new Date(rej.since).toLocaleString()}: ${rej.error}` +
      ` — running on config loaded at ${loadedAt === undefined ? "an unrecorded time" : new Date(loadedAt).toLocaleString()};` +
      ` job enabled flags in the store are NOT in effect`,
    `   fix the config (on /config or with config-store.ts) — the supervisor retries every ${TICK_MS / 1000}s and clears this by itself`,
  ];
}

/**
 * The refused pins, printed under the rejection banner.
 *
 * A refusal is quieter than the outage it replaces, which is the point — and
 * also the risk. The file IS in effect, so nothing else looks wrong; the only
 * way an operator learns their `enabled: true` did not take is this block and
 * the supervisor's log line. `!` rather than the banner's `!!`: the fleet is
 * running, one pin is not.
 */
function formatRefusals(refusals: readonly ConfigRefusal[], inForce = true): string[] {
  if (refusals.length === 0) return [];
  // `inForce` false means the banner above already said the file is NOT what
  // the supervisor is running — a fixed file within a tick of being re-read, or
  // a whole-file failure. Saying "the rest IS in effect" under that banner
  // would contradict it at exactly the moment a board needs reading.
  return [
    `! ${refusals.length} pin(s) refused by the config rules` +
      (inForce ? " — the rest of the file IS in effect:" : " IN THE FILE — see the banner above for what is actually running:"),
    ...refusals.map((r) => `   ${r.pin} REFUSED and left disabled: ${r.why}`),
    "   a live run under a refused pin is left alone; it just will not respawn",
  ];
}

/**
 * The campaign refusals that are not a pin's: a published definition that no
 * longer checks out, and an (assignment, arm) pair that cannot launch as
 * configured. A refused row is already a refused pin above. The same list the
 * campaigns page shows under `refused`.
 */
export function formatCampaignRefusals(refusals: readonly CampaignRefusal[]): string[] {
  const own = refusals.filter((r) => r.campaign === undefined);
  if (own.length === 0) return [];
  return [`! ${own.length} campaign square(s) or definition(s) refused — nothing is launched for them:`, ...own.map((r) => `   ${r.key}: ${r.reason}`)];
}

/**
 * Enabled campaign rows whose own version the operator concluded
 * (`concluded`). Pure. The row stays enabled and launches nothing, which
 * would otherwise read as a sweep stuck in silence.
 */
function formatConcludedCampaigns(campaigns: readonly Pick<Campaign, "name" | "version" | "enabled" | "concluded">[]): string[] {
  const out = campaigns
    .filter((c) => c.enabled && isConcluded(c, c.version))
    .map((c) => `   campaigns/${c.name}: ${c.name}@${c.version} is concluded — point version at a newer one, or set enabled: false`);
  if (out.length === 0) return [];
  return [`! ${out.length} enabled campaign(s) on a concluded version — nothing is launched or resumed for them:`, ...out];
}

/**
 * Each square's why, when an enabled campaign has nothing left to launch: not
 * concluded, nothing of it in flight, and every square settled
 * (`CampaignSquare.settled`: met, or out of its `maxAttemptsPerCell`
 * launches). `campaignWork` drops each such square, so the pinned and policy
 * loops yield nothing for the campaign and say nothing about it either.
 * Undefined while any square still owes a launch. Pure.
 */
export function settledCampaignSquares(c: Campaign, catalog: readonly string[], probeRuns: readonly ProbeRun[]): string[] | undefined {
  if (!c.enabled || isConcluded(c, c.version)) return undefined;
  const squares = campaignSquares(c, catalog, probeRuns);
  if (squares.length === 0 || squares.some((s) => s.live > 0 || s.settled === null)) return undefined;
  return squares.map((s) => `${s.cell.id}/${s.arm.id} for ${s.ref} ${settledSquareWhy(s, c.maxAttemptsPerCell)}`);
}

/**
 * --status / --dry-run: one line for each enabled campaign with nothing left
 * to launch (`settledCampaignSquares`), in the queue's done voice, naming
 * each square's why. Raising `runsPerCell` is the way on only while a met
 * square has launches left under the cap; otherwise the cap is the published
 * definition's, and only a new version launches again. Pure.
 */
export function formatSettledCampaigns(campaigns: readonly Campaign[], catalog: readonly string[], probeRuns: readonly ProbeRun[]): string[] {
  const out: string[] = [];
  for (const c of campaigns) {
    const whys = settledCampaignSquares(c, catalog, probeRuns);
    if (whys === undefined) continue;
    const room = campaignSquares(c, catalog, probeRuns).some((s) => s.settled === "done" && (c.maxAttemptsPerCell === undefined || s.attempts < c.maxAttemptsPerCell));
    out.push(`campaign ${c.name}@${c.version}: done — ${whys.join("; ")}; nothing spawns (${room ? "raise runsPerCell for more" : "point version at a newer one for more"})`);
  }
  return out;
}

/** A pinned account's note when the campaign pinned to it has nothing left to launch (`settledCampaignSquares`); its squares are said once, below. */
export function settledCampaignNote(config: Pick<FleetConfig, "accounts" | "campaigns" | "roster">, account: string, probeRuns: readonly ProbeRun[]): string | undefined {
  const label = Object.entries(config.accounts.pinned).find(([a]) => a.toUpperCase() === account.toUpperCase())?.[1];
  if (label === undefined || !label.startsWith("campaign ")) return undefined;
  const c = config.campaigns.find((x) => `campaign ${x.name}` === label);
  if (c === undefined || settledCampaignSquares(c, Object.keys(config.roster), probeRuns) === undefined) return undefined;
  return `campaign ${c.name}@${c.version} done — every square settled, nothing spawns`;
}

/**
 * Roster entries whose runs would carry no expected cost (`rosterPriceGap`).
 * Pure.
 *
 * A warning line, never a refusal: the entry still runs, it just reads
 * unpriced until a row exists. Printed because the alternative is the way the
 * codex models went unpriced for a week in 2026-10 — nobody looks at a blank.
 * The usual fix is `bun wb data prices` and a release, since the price
 * file ships in the image; the line says which fix the model needs.
 */
export function formatPriceGaps(roster: Readonly<Record<string, FleetRosterEntry>>): string[] {
  const out: string[] = [];
  for (const [name, e] of Object.entries(roster)) {
    const why = rosterPriceGap(e);
    if (why !== null) out.push(`   ${name} (${e.model}): ${why}`);
  }
  if (out.length === 0) return [];
  return [`! ${out.length} roster model(s) with no price — their runs will read no expected cost:`, ...out];
}

/**
 * Roster entries whose model the model catalogue (`infra/model-catalogue.json`)
 * does not list. Pure.
 *
 * A warning line, never a refusal, like the price gaps above: the entry still
 * runs. Printed because an unlisted id falls back to its family's glob, or to
 * nothing — no name, its company guessed from a prefix and its weights read
 * `unknown` — and a roster entry added through the store or the /config
 * page's promote is the one place no test can see. The fix is an entry in the
 * catalogue and a release, since the catalogue ships in the image.
 */
export function formatCatalogueGaps(roster: Readonly<Record<string, FleetRosterEntry>>): string[] {
  const out: string[] = [];
  for (const [name, e] of Object.entries(roster)) {
    if (catalogueKeyOf(e.model) === null) out.push(`   ${name} (${e.model})`);
  }
  if (out.length === 0) return [];
  return [`! ${out.length} roster model(s) not in the model catalogue (infra/model-catalogue.json) — their company, name and weights read as unknown:`, ...out];
}

/** --status / --dry-run rendering of a gate record. Pure. */
function formatGate(rec: PreflightRecord | undefined, pf: FleetPreflight): string[] {
  const accounts = preflightAccounts(pf);
  const head =
    `preflight ${pf.enabled ? "enabled" : "disabled"} (${pf.smokes.length} smoke(s) on ${accounts.join(",")}, ` +
    `budget ${Math.round(pf.timeoutMs / 1000)}s; ` +
    (pf.deploySmokes.length === 0
      ? "no deploy-only smokes)"
      : `${pf.deploySmokes.length} deploy-only smoke(s), budget ${Math.round(pf.deployTimeoutMs / 1000)}s)`);
  if (rec === undefined) return [head, "  no gate result recorded yet"];
  const when = new Date(rec.at).toLocaleString();
  const verdict = rec.skipped === true ? "SKIPPED (gate open)" : rec.ok ? "PASS" : "FAIL — jobs blocked";
  const out = [head, `  last gate ${verdict} at ${when}, identity ${rec.serverIdentity}`];
  if (rec.build !== undefined) out.push(`  server build ${rec.build}`);
  for (const r of rec.results) {
    out.push(`    ${r.ok ? "ok  " : "FAIL"} ${r.script} (${Math.round(r.ms / 1000)}s)${r.tail === "" ? "" : ` — ${r.tail}`}`);
  }
  return out;
}

/** One running job as --status / --dry-run renders it. */
export interface JobRow {
  name: string;
  /** Model ids the job's roster carries (one, or a rotation). */
  models: string[];
  /** `null` when the supervisor could not name it; printed as "episode unknown". */
  episode: EpisodeId | null;
  runId?: string;
  level?: number;
  xp?: number;
  /** Since the run started (or the process was spawned). */
  elapsedMs?: number;
  /** The job's defer sidecar says it is cooling (or tainted) — between episodes. */
  cooling?: string;
  /** Dry-run only: this job would spawn, nothing is running yet. */
  planned?: boolean;
  /** Dry-run only, with `planned`: the spawn resumes this paused run in place rather than launching one. */
  resumes?: string;
  /** Dry-run only: the job is already running under the supervisor, and what a restart does to its run. */
  inFlight?: string;
  /** The policy's attempt number, for a policy job. */
  attempt?: number;
  /** The credentials its runs took slots on, by id. */
  credentials?: string[];
  /**
   * Another job's process is live on this account too. One session per account
   * is the invariant the whole scheduler rests on, so this is a real fault,
   * not a rendering choice: say both names rather than pick one quietly.
   */
  clash?: string;
  /**
   * The stuck detector tripped on the job's live run: no game progress over
   * its window (`liveRunStuck`). Reported, never acted on; printed after
   * `!! STUCK:` so a monitor can match it.
   */
  stuck?: string;
}

/** The marker a stuck run's account row carries. */
/**
 * The tier budgets the models table's header spells out: the level episodes,
 * then the one-agent task ids (`FANOUT_EPISODE_IDS`), so a new one-agent
 * eval joins the line with its row in the tier table. The five-agent id is
 * left out, as its runs also wait on the roster entry's opt-in.
 */
const TIER_COLUMNS: readonly ScoredEpisodeId[] = ["e90", "e360", ...FANOUT_EPISODE_IDS];

const STUCK_MARK = "!! STUCK:";

/** The tail a stuck run's row ends with, pointing at the view that says why. */
export function stuckTail(runId: string, flag: string | undefined): string {
  return flag === undefined ? "" : ` ${STUCK_MARK} ${flag} (bun wb inspect stuck ${runId})`;
}

/** What an account is doing right now, for the accounts table. */
export type AccountRow =
  | { account: string; kind: AccountKind; job: JobRow }
  | {
      account: string;
      kind: AccountKind;
      free: true;
      /** No job of this supervisor is on it, but a live run holds it: the note says which, and the row reads held, not free. */
      held?: true;
      note?: string;
    };

/** Which an account row is: reserved by a pin, or one of the pool. */
export type AccountKind = "pinned" | "pool";

/**
 * --status / --dry-run: one row per account — pinned first, then the pool in
 * preference order — with the job on it (model, episode, run id, level/xp,
 * elapsed) or free/cooling. Pure over rows the caller assembled. `max` is
 * the pool's cap when it is below the pool's size.
 */
function formatAccounts(rows: readonly AccountRow[], max?: number): string[] {
  const n = (k: AccountKind): number => rows.filter((r) => r.kind === k).length;
  const cap = max !== undefined && max < n("pool") ? ` (at most ${max} live at once)` : "";
  const out: string[] = [`accounts: ${n("pinned")} pinned, ${n("pool")} pool${cap}`];
  const w = Math.max(9, ...rows.map((r) => r.account.length));
  for (const r of rows) {
    const head = `  ${r.account.padEnd(w)} ${r.kind.padEnd(6)} `;
    if ("free" in r) {
      // A run no job owns still holds the account: say held, never "free — held by".
      out.push(r.held === true && r.note !== undefined ? `${head}${r.note}` : `${head}free${r.note !== undefined ? ` — ${r.note}` : ""}`);
      continue;
    }
    const j = r.job;
    const what =
      `${j.name}: ${j.models.join("+")} ${j.episode ?? "episode unknown"}${j.attempt !== undefined && j.attempt > 1 ? ` attempt ${j.attempt}` : ""}` +
      `${isExtraJob(j) ? " extra" : ""}` +
      // The credential(s) its runs took slots on.
      `${j.credentials !== undefined && j.credentials.length > 0 ? ` [${j.credentials.join(", ")}]` : ""}`;
    if (j.planned === true) {
      out.push(`${head}${what} — ${j.resumes !== undefined ? `resumes ${j.resumes} in place` : `would spawn${j.runId !== undefined ? ` as ${j.runId}` : ""}`}`);
      continue;
    }
    if (j.inFlight !== undefined) {
      out.push(`${head}${what} — in flight${j.runId !== undefined ? ` as ${j.runId}` : ""}; ${j.inFlight}`);
      continue;
    }
    const prog = j.level !== undefined ? `L${j.level} ${j.xp ?? 0}xp` : "no state rows yet";
    const run = j.runId !== undefined ? `${j.runId} — ${prog}` : "no run launched yet";
    out.push(
      `${head}${what} — ${run}${j.elapsedMs !== undefined ? `, ${fmtElapsed(j.elapsedMs)}` : ""}${j.cooling !== undefined ? ` — ${j.cooling}` : ""}` +
        `${j.clash !== undefined ? ` !! ${j.clash}` : ""}${j.runId !== undefined ? stuckTail(j.runId, j.stuck) : ""}`,
    );
  }
  return out;
}

/**
 * --status / --dry-run rendering of the projection as a table: one row per
 * roster model — status, counted/target per episode, best level, why it is or
 * is not schedulable — and a model on two providers as one row, its first
 * entry's, with a `└` line per other entry (operator, 2026-11-16). `excluded` names roster entries outside the policy
 * (pinned, or a probe) and why. Pure.
 */
export function formatModels(
  states: readonly ModelState[],
  running: ReadonlySet<string>,
  now = Date.now(),
  excluded: ReadonlyMap<string, string> = new Map(),
  policy: SchedulingPolicy = { ...DEFAULT_POLICY_FOR_FORMAT },
  /** The evals group (`viewer/groups.ts`): off, a model that owes a counted run reads as free, as the policy treats it. */
  evals = true,
  /** What the tick does with each model this time (`plannedVerdicts`), said after its verdict. */
  planned: ReadonlyMap<string, PlannedVerdict> = new Map(),
  /** Those of `running` whose run holds the model's other entries: scored or freeplay, never a probe (`schedulability`). */
  holding: ReadonlySet<string> = running,
): string[] {
  // One model, one row (operator, 2026-11-16): an entry's siblings — the
  // same model on another provider (`ModelState.siblings`) — follow it as
  // `└` lines carrying only what is the entry's own, since the counts are the
  // model's and the first line already says them.
  const byName = new Map(states.map((s) => [s.name, s]));
  const placed = new Set<string>();
  const rows: { s: ModelState; sibling: boolean }[] = [];
  for (const s of states) {
    if (placed.has(s.name)) continue;
    placed.add(s.name);
    rows.push({ s, sibling: false });
    for (const n of s.siblings ?? []) {
      const sib = byName.get(n);
      if (sib === undefined || placed.has(n)) continue;
      placed.add(n);
      rows.push({ s: sib, sibling: true });
    }
  }
  const SIB = "└ ";
  const w = Math.max(12, ...rows.map((r) => r.s.name.length + (r.sibling ? SIB.length : 0)));
  const series = policy.series ?? "any";
  const out: string[] = [
    `models: ${states.length} in roster (policy: tier budgets; series ${series}${policy.series === null ? " — unversioned checkout, every series counts" : ""}; ladder ${LADDER_MS.length} rungs to ${Math.round(LADDER_MS[LADDER_MS.length - 1]! / 3_600_000)}h` +
      `${Object.keys(policy.maxSessions).length > 0 ? `; host sessions ${Object.entries(policy.maxSessions).map(([d, n]) => `${d} <= ${n}`).join(", ")}` : ""}` +
      `; tiers ${TIER_COLUMNS.join("/")} ${TIERS.map((t) => `${t} ${TIER_COLUMNS.map((ep) => TIER_TABLE[t].runsPerEpisode[ep]).join("/")}`).join(", ")}` +
      `; idle unlimited (idle watchdog only; no wall clock)`,
    `  ${"model".padEnd(w)} ${"billing".padEnd(7)} ${"tier".padEnd(9)} ${"status".padEnd(8)} ${"e90".padEnd(12)} ${"e360".padEnd(12)} ${"extras".padEnd(6)} schedulable`,
  ];
  const ago = (ms: number | null): string => (ms === null ? "never" : `${Math.round((now - ms) / 60_000)}m ago`);
  /**
   * The tier column. A climb is shown as the move it was (`t1>t2`, `t1>t3`); a held
   * witness is shown as a held witness (`t0*`, `t2*`: `holdsWitness`), because a
   * pinned model that has earned the next rung is exactly the row an operator is
   * looking for when deciding what to move up — and the old table could only say
   * `promoted, 0/0`.
   */
  const tierCell = (s: ModelState): string =>
    s.tier !== s.declaredTier ? `${s.declaredTier}>${s.tier}` : holdsWitness(s) ? `${s.tier}*` : s.tier;
  const cell = (s: ModelState, ep: "e90" | "e360"): string => {
    const st = s.perEpisode[ep]!;
    if (!s.eligible.includes(ep)) return "-";
    return `${st.counted}/${st.target}${st.stillborn > 0 ? `+${st.stillborn}sb` : ""}${st.bestLevel !== null ? ` L${st.bestLevel}` : ""}`;
  };
  for (const { s, sibling } of rows) {
    const ex = excluded.get(s.name);
    // Freeplay is in the walk: a local model past its targets has nothing but
    // freeplay extras, and "last ... never" would be wrong about it.
    const last = STATS_EPISODES.map((ep) => s.perEpisode[ep]).filter((st) => st !== undefined && st.lastEnded !== null).sort((a, b) => b!.lastEnded! - a!.lastEnded!)[0];
    // Three words, not two. "no" used to mean both "cannot run" and "has
    // nothing owed but would take a spare account", and telling those apart is
    // the whole reason the verdict stopped being a pair of booleans: `free` is
    // where probe campaigns and idle work draw from.
    const verdictWord = { eval: "yes", free: "free", blocked: "no" } as const;
    const verdict = verdictForGroups(schedulability(s, running, policy, holding), evals);
    const decided = planned.get(s.name);
    // The tick's own decision wins the word: a model the projection would schedule but the tick holds is held.
    const word = decided?.held === true && verdict.verdict !== "blocked" ? "held" : verdictWord[verdict.verdict];
    const sched = ex !== undefined ? `no: ${ex}` : `${word}: ${verdict.why}${decided !== undefined ? ` — ${decided.text}` : ""}`;
    const extras = extrasSoFar(s);
    const other = (["e90", "e360"] as const).reduce((n, ep) => n + (s.perEpisode[ep]?.otherSeries ?? 0), 0);
    const shared = (ep: "e90" | "e360"): string => (sibling ? (s.eligible.includes(ep) ? "↑" : "-") : cell(s, ep));
    const lead = !sibling && (s.siblings ?? []).some((n) => byName.has(n));
    out.push(
      `  ${(sibling ? SIB + s.name : s.name).padEnd(w)} ${s.billing.padEnd(7)} ${tierCell(s).padEnd(9)} ${(ex !== undefined ? "pinned" : s.status).padEnd(8)} ${shared("e90").padEnd(12)} ${shared("e360").padEnd(12)} ${String(extras).padEnd(6)} ${sched}` +
        (last !== undefined && ex === undefined ? ` — last ${last.lastReason ?? "unterminated"} ${ago(last.lastEnded)}` : "") +
        (s.ladder > 0 ? ` — ladder ${s.ladder}` : "") +
        (other > 0 ? ` — ${other} run(s) from other series not counted` : "") +
        (lead ? ` — one model, also run as ${s.siblings!.filter((n) => byName.has(n)).join(", ")}: counted runs under any fill its targets` : ""),
    );
  }
  // A steered entry carries no tier and so has no row: it is not evidence, and
  // the table is the evidence table. It is still named here, because vanishing
  // from `--status` entirely is how an operator loses track of a probe that is
  // very much running (the accounts block above shows it on its account).
  const rowed = new Set(states.map((s) => s.name));
  const offBook = [...excluded].filter(([name]) => !rowed.has(name));
  for (const [name, why] of offBook) out.push(`  ${name.padEnd(w)} ${"—".padEnd(7)} ${"steered".padEnd(9)} ${"—".padEnd(8)} ${"—".padEnd(12)} ${"—".padEnd(12)} ${"—".padEnd(6)} no: ${why}`);
  return out;
}

/** `--status` / `--dry-run`: the launches the tick holds back and why (`TickPlan.holds`). Pure. */
export function formatHeld(held: readonly Pick<TickHold, "name" | "episode" | "why">[]): string[] {
  return held.map((h) => `  ${h.name}: HELD — ${h.episode ?? "an episode"} wanted, ${h.why}`);
}

/**
 * What the tick does with each model this time, by roster name, where it
 * decides anything: launches it (and where), resumes it, or holds it and why.
 * The models table says this in place of the projection's verdict, so a model
 * the projection calls schedulable but the tick holds reads as held. Pure.
 */
function plannedVerdicts(plan: TickPlan): Map<string, PlannedVerdict> {
  const out = new Map<string, PlannedVerdict>();
  const launches = new Set(plan.spawns.filter((sp) => sp.enabled).map((sp) => sp.name));
  const say = (refs: readonly string[], text: string, held = false): void => {
    for (const r of refs) if (!out.has(r)) out.set(r, { held, text });
  };
  for (const r of plan.resumed) if (launches.has(r.job.name)) say(r.job.refs, `next tick: resumes ${r.plan.runId} on ${r.plan.account}`);
  for (const p of plan.pinned) if (launches.has(p.job.name)) say(p.job.refs, `next tick: ${p.job.name} on ${p.job.account}`);
  for (const a of plan.queue.assign) if (launches.has(a.job.name)) say(a.job.refs, `next tick: ${a.job.name} on ${a.account}`);
  for (const p of plan.picks) if (launches.has(p.job.name)) say(p.job.refs, `next tick: ${p.job.episode} on ${p.account}`);
  for (const h of plan.holds) say(h.refs, `${h.episode ?? "a launch"} held — ${h.why}`, true);
  // The model's other entries: one scored launch toward its one target (operator, 2026-11-16).
  for (const p of plan.picks) {
    if (!launches.has(p.job.name) || !EPISODES[p.job.episode].scored) continue;
    for (const ref of p.job.refs) {
      const sibs = plan.states.find((st) => st.name === ref)?.siblings ?? [];
      say(sibs, `${p.job.episode} launches under ${ref} next tick (one model)`, true);
    }
  }
  return out;
}

/** What the tick does with one model (`plannedVerdicts`): held, or the words for what it launches. */
export interface PlannedVerdict {
  held: boolean;
  text: string;
}

/**
 * --status / --dry-run: the manual queue, only when there is one. Pure.
 *
 * With `counted` each job carries its progress, read off the runs on disk the
 * way the supervisor reads it (`owedCopies`), and a job whose `repeat` is met
 * reads `done` whether or not a supervisor is up to say so — the supervisor's
 * own sets live in its memory, which is exactly what used to forget it.
 */
export function formatQueue(
  queue: readonly FleetJob[],
  state: FleetState["queue"] | undefined,
  counted?: CountedRuns,
  /** Jobs the store enables that the evals group being off disables (`forGroups`). */
  offByGroup: ReadonlySet<string> = new Set(),
): string[] {
  if (queue.length === 0) return [];
  const enabled = queue.filter((j) => j.enabled);
  const out = [`queue: ${enabled.length} enabled manual job(s) of ${queue.length}` + (state === undefined ? " (supervisor has not reported on it)" : "")];
  for (const job of queue) {
    const progress = counted === undefined ? undefined : progressLabel(job, counted);
    const done = counted !== undefined && owesNothing(owedCopies(job, job.refs, counted));
    const status =
      !job.enabled
        ? offByGroup.has(job.name)
          ? "disabled (evals group off)"
          : "disabled"
        : state?.running.includes(job.name) === true
          ? "RUNNING"
          : done
            ? "done — repeat met by counted runs; nothing spawns (raise repeat for more)"
            : state === undefined
              ? "?"
              : state.finished.includes(job.name)
                ? "finished"
                : state.skipped.find((sk) => sk.name === job.name) !== undefined
                  ? `skipped: ${state.skipped.find((sk) => sk.name === job.name)!.reason}`
                  : state.waiting.includes(job.name)
                    ? "waiting for a free pool account"
                    : "pending";
    out.push(`  ${job.name.padEnd(28)} ${job.ref} ${job.episode} x${job.repeat}${progress !== undefined ? ` (${progress})` : ""} — ${status}`);
  }
  return out;
}

// ------------------------------------------------------------------ status

/**
 * Live episodes across every job account, for an operator (or a script) that
 * wants to know whether the world is busy: the roster's own account-busy
 * inference over the trajectory stores, which is what the scheduler leases by.
 *
 * This is a DIFFERENT source than the --status accounts table, which reports
 * the supervisor's own `jobs` record — and saying the two were "the same
 * signal" is how a stale row there went unnoticed. They should
 * now agree on every fleet-managed account; where they cannot, this one is the
 * truth about the world and that one is the truth about the supervisor.
 *
 * Exit code carries the answer so bash never parses this text. The deploy
 * script does not use it any more: it stops the fleet for its window, and a
 * live episode pauses as `operator-pause` and resumes on the far side.
 */
export function printLiveRuns(): number {
  const loaded = loadConfigForRead();
  if (loaded.config === undefined) throw new Error(loaded.error);
  const config = loaded.config;
  // Job accounts plus the gate's own and the ad-hoc debugging account: the
  // refusal claims "no episodes are live", and a PROBE session dies in a
  // recreate exactly like a job's does.
  const accounts = [
    ...new Set([...Object.keys(config.accounts.pinned), ...scheduledAccounts(config), ...preflightAccounts(config.preflight), "PROBE"]),
  ];
  let live = 0;
  for (const account of accounts) {
    const holder = accountHeldBy(account, "");
    if (holder === undefined) continue;
    live++;
    console.log(`live: account ${account} held by run ${holder}`);
  }
  console.log(`${live} live run(s)`);
  return live;
}

/**
 * The banner `--status` leads with while the fleet is paused. Two facts, kept
 * apart on purpose: the switch on disk (what the operator set) and the switch
 * the supervisor has actually picked up (its last tick). Between them lies the
 * up-to-60s window where the file says stop and jobs are still being spawned.
 * Pure.
 */
function formatPauseBanner(onDisk: FleetPause | undefined, inEffect: FleetPause | undefined): string[] {
  if (onDisk === undefined && inEffect === undefined) return [];
  if (onDisk === undefined) {
    return [
      `!! pause switch CLEARED on disk, still in effect for the supervisor (${inEffect!.why}) — it schedules again within a tick`,
    ];
  }
  const since = new Date(onDisk.at).toLocaleString();
  const head = `!! fleet PAUSED since ${since}: ${onDisk.why}`;
  return [
    head,
    inEffect === undefined
      ? `   the supervisor has NOT picked it up yet (up to 60s) — a job can still be spawned until it does`
      : `   in effect: nothing is launched, live jobs drain at their episode boundary; delete data/runs/${PAUSE_SIDECAR} to resume`,
  ];
}

/**
 * The banner `--status` and `--dry-run` lead with while the data volume is
 * under its free-space floor (`diskHoldOf`): the tick launches nothing new
 * until it is not. Read off the volume now, as the tick reads it. Pure.
 */
export function formatDiskBanner(freeBytes: number | undefined): string[] {
  const why = diskHoldOf(freeBytes);
  if (why === undefined) return [];
  return [`!! launches HELD: ${why} — nothing new launches, fresh or resumed; live runs go on (docs/RUNBOOK.md "Server log retention" says what to free)`];
}

/** fleet-state.json as a reader finds it: undefined when absent, or caught mid-write (the supervisor writes it in place). */
function readStateFile(): FleetState | undefined {
  if (!existsSync(STATE_PATH)) return undefined;
  try {
    return JSON.parse(readFileSync(STATE_PATH, "utf8")) as FleetState;
  } catch {
    return undefined;
  }
}

/**
 * The one liveness verdict for a printing, from either side of a container
 * boundary: a heartbeat refreshed every tick. kill(pid, 0) is meaningless when
 * the supervisor lives in another PID namespace — it either says "no such
 * process" for a healthy fleet or, worse, hits an unrelated host process with
 * the same number. It is still the right check for a state file written by a
 * host supervisor, which has no heartbeat field at all. `isAlive` is a job's
 * verdict under the same rule, so every reader of the jobs agrees with the
 * supervisor's. Pure but for the pid probe, which is injected.
 */
export function stateLiveness(
  state: FleetState | undefined,
  now: number,
  pidCheck: (pid: number) => boolean = pidAlive,
): { fleetUp: boolean; hbAgeMs?: number; isAlive: (j: StateJob) => boolean } {
  const hb = state?.heartbeatAt;
  const hbAgeMs = hb === undefined ? undefined : now - hb;
  const fleetUp = state === undefined ? false : hbAgeMs !== undefined ? hbAgeMs < HEARTBEAT_STALE_MS : pidCheck(state.fleetPid);
  const isAlive = (j: StateJob): boolean => (typeof j.pid !== "number" ? false : hbAgeMs !== undefined ? fleetUp && j.alive : pidCheck(j.pid));
  return { fleetUp, ...(hbAgeMs !== undefined ? { hbAgeMs } : {}), isAlive };
}

/**
 * The jobs a reader treats as running: the ones whose process is alive
 * (`stateLiveness`). Pure.
 *
 * `fleet-state.json`'s `jobs` is cumulative — an exited roster keeps its row,
 * `alive: false` — and `--status` once read every row as running. A model
 * whose last roster had exited then read "running (one character per model)",
 * which hid the real reason it was not scheduled: three tainted models read
 * that way for thirty-odd hours with nothing in flight. The supervisor's own
 * plan never had the fault: it takes running from its live processes and
 * releases the account at reap.
 */
export function runningJobs(live: ReadonlyMap<string, StateJob>, isAlive: (j: StateJob) => boolean): Map<string, StateJob> {
  return new Map([...live].filter(([, j]) => isAlive(j)));
}

/** The roster names those jobs carry: a rotation's ref is its refs joined with "+". Pure. */
export function runningRefsOf(jobs: ReadonlyMap<string, StateJob>): Set<string> {
  return new Set([...jobs.values()].flatMap((j) => j.ref.split("+")));
}

/**
 * Whether an account row shows the job `jobsByAccount` picked for it: a live
 * one, or a row from another supervisor build (no pid to judge it by), which
 * says so. An exited job leaves its account free, and the row then says what
 * holds it, if anything. Pure.
 */
function showsJob(j: StateJob, isAlive: (j: StateJob) => boolean): boolean {
  return isAlive(j) || typeof j.pid !== "number" || typeof j.spawnedAt !== "number";
}

/**
 * The job that launched a run, out of every job in the state file, by run id:
 * the ids its roster was materialized with, the run it resumed, or the last
 * one its log launched (`lastLaunched`, for a loop's later cycles). The newest
 * spawn wins. Pure.
 */
function jobOfRun(
  runId: string,
  jobs: ReadonlyMap<string, StateJob>,
  lastLaunched: (name: string, j: StateJob) => string | undefined = () => undefined,
): { name: string; j: StateJob } | undefined {
  let found: { name: string; j: StateJob } | undefined;
  for (const [name, j] of jobs) {
    const mine = (j.runIds ?? []).includes(runId) || j.resuming === runId || lastLaunched(name, j) === runId;
    if (!mine) continue;
    if (found === undefined || (typeof j.spawnedAt === "number" ? j.spawnedAt : 0) > (typeof found.j.spawnedAt === "number" ? found.j.spawnedAt : 0)) found = { name, j };
  }
  return found;
}

/**
 * What an account row says about the run holding it when no live job of the
 * supervisor is on it. Pure.
 *
 * The holder is matched back to the job that launched it by run id
 * (`jobOfRun`) — the run-id annotation a run pod carries, read off disk rather
 * than off the pod: `--status` runs in the runner pod, which mounts no API
 * token, so the pod's labels cannot be read there. `pod` is the run pod the
 * run's `image.json` names ("" when it names none). Only a run the fleet did
 * not launch is "not fleet-managed": a fleet run pod used to be called that
 * too.
 */
function formatHolder(h: {
  runId: string;
  progress?: { level: number; xp: number };
  owner?: { name: string; j: StateJob; alive: boolean };
  pod?: string;
  /** The stuck detector's flag on the holding run (`liveRunStuck`). */
  stuck?: string;
}): string {
  const head = `held by run ${h.runId}${h.progress !== undefined ? ` (L${h.progress.level}, ${h.progress.xp} xp)` : ""}`;
  const where = h.pod === undefined ? "" : h.pod === "" ? " in a run pod" : ` in run pod ${h.pod}`;
  const stuck = stuckTail(h.runId, h.stuck);
  if (h.owner !== undefined) {
    const roster = h.owner.alive ? "" : `, still live though its roster ${h.owner.j.exitCode !== null ? `exited ${h.owner.j.exitCode}` : "is gone"}`;
    return `${head} — job ${h.owner.name}'s run${where}${roster}${stuck}`;
  }
  if (h.runId.startsWith("fleet-")) return `${head} — a fleet run${where} that no job of this supervisor launched${stuck}`;
  return `${head}${where} — not fleet-managed${stuck}`;
}

/**
 * Where the supervisor's log is, for the install this status is about: the
 * namespace and release the CLI targets (`bun wb -n/--release`, which the
 * chart hands the runner pod as WRATHBENCH_K8S_NAMESPACE and
 * WRATHBENCH_K8S_RELEASE), so a second install's operator is not sent to the
 * first one's fleet. The state cannot say which orchestrator runs the
 * container, so the quickstart's is named too.
 */
function fleetLogsHint(env: Readonly<Record<string, string | undefined>>): string {
  const pick = (k: string): string => (env[k] !== undefined && env[k] !== "" ? env[k]! : "wrathbench");
  const ns = pick("WRATHBENCH_K8S_NAMESPACE");
  const release = pick("WRATHBENCH_K8S_RELEASE");
  return `  logs: kubectl -n ${ns} logs -f deploy/${release}-fleet on the cluster, docker compose -f infra/compose.yml logs -f fleet on the quickstart`;
}

/**
 * The config as this deployment's supervisor runs it (`planTick`): with the evals group off, every campaign and scored or
 * probing job reads as disabled (`withoutEvals`), and `offByGroup` names the
 * jobs and campaigns the store enables that only the group turns off, so a
 * report can say why rather than show an operator's switch. Pure.
 */
export function forGroups(config: FleetConfig, groups: Groups): { config: FleetConfig; offByGroup: Set<string> } {
  if (groups.evals) return { config, offByGroup: new Set() };
  const off = withoutEvals(config);
  const offByGroup = new Set([
    ...config.jobs.filter((j, i) => j.enabled && !off.jobs[i]!.enabled).map((j) => j.name),
    ...config.campaigns.filter((c, i) => c.enabled && !off.campaigns[i]!.enabled).map((c) => c.name),
  ]);
  return { config: off, offByGroup };
}

/** The line a report opens with when a group the fleet reads is off; nothing with every group on. Pure. */
export function formatGroupsBanner(groups: Groups): string[] {
  if (groups.evals) return [];
  return [`evals group off (${GROUPS_ENV}=${groupsEnvValue(groups)}): no scored or probing episode is launched or owed; campaigns and scored or probing jobs read as disabled`];
}

/** The outstanding-work line: what the policy still owes, and nothing with the evals group off, which owes nothing. */
export function formatOutstandingFor(o: Parameters<typeof outstandingWork>[0], evals: boolean): string {
  return evals ? formatOutstanding(outstandingWork(o)) : "outstanding: none — the evals group is off";
}

export function printStatus(groups: Groups = groupsFromEnv(process.env)): void {
  const configPath = configDbPath();
  // State first, and the banner before anything else: the store may not parse
  // here either, and even when it does, this reader can be a different code
  // version than the supervisor (that is how the shape-change incident hid).
  // The verdict that matters is the supervisor's, carried in the state file.
  const state = readStateFile();
  const rejected = state?.configRejected;
  for (const line of formatConfigBanner(rejected, state?.configLoadedAt)) console.log(line);
  // The pause switch is read from ITS OWN file, not from the state: the state
  // is only as fresh as the last tick, and an operator who has just flipped the
  // switch is asking this very question.
  for (const line of formatPauseBanner(readPauseSidecar(), state?.pausedSwitch)) console.log(line);
  for (const line of formatDiskBanner(volumeFreeBytes(RUNS_DIR))) console.log(line);
  for (const line of formatGroupsBanner(groups)) console.log(line);
  const loaded = loadConfigForRead();
  const { error: configError, empty } = loaded;
  const scoped = loaded.config !== undefined ? forGroups(loaded.config, groups) : undefined;
  const config = scoped?.config;
  const offByGroup = scoped?.offByGroup ?? new Set<string>();
  if (config === undefined) {
    console.log(
      `!! the config store does not load: ${configError}` +
        " — rows below are what the supervisor last ran, not the store's",
    );
  } else if (empty === true) {
    console.log(`!! ${EMPTY_STORE_HINT}`);
  }
  for (const line of formatRefusals(config?.refusals ?? [], rejected === undefined)) console.log(line);
  for (const line of formatCampaignRefusals(config?.campaignRefusals ?? [])) console.log(line);
  for (const line of formatConcludedCampaigns(config?.campaigns ?? [])) console.log(line);
  for (const line of formatPriceGaps(config?.roster ?? {})) console.log(line);
  for (const line of formatCatalogueGaps(config?.roster ?? {})) console.log(line);
  // Liveness, honestly, from either side of a container boundary (`stateLiveness`).
  const { fleetUp, hbAgeMs, isAlive } = stateLiveness(state, Date.now());
  const where = state?.containerized === true ? "the fleet container" : "host process";
  console.log(
    `fleet (config store ${configPath})` +
      (state === undefined
        ? " — no fleet-state.json: the fleet has never run here"
        : ` — supervisor pid ${state.fleetPid} (${where}) ${fleetUp ? "ALIVE" : "NOT RUNNING"}` +
          (hbAgeMs !== undefined
            ? `, heartbeat ${Math.round(hbAgeMs / 1000)}s ago`
            : ", no heartbeat in state (supervisor predates heartbeats)") +
          `, up since ${new Date(state.startedAt).toLocaleString()}, stamp ${state.stamp}`),
  );
  if (state?.containerized === true) {
    // The state cannot say which orchestrator runs the container, so both.
    console.log(fleetLogsHint(process.env));
  }
  if (config !== undefined) for (const line of formatGate(state?.preflight, config.preflight)) console.log(`  ${line}`);

  // Every run's facts, once (`readReportFacts`): the projection and the
  // characters read them whole, archive included, as the tick does; the paused
  // runs are the runs directory's alone (`unarchived`).
  const { facts, unstamped } = readReportRuns();
  // The projection, once: the models table reads it, and so does every job's
  // progress toward its `repeat` (archive included, as the supervisor counts).
  const projected = config !== undefined ? modelStates({ runsDir: RUNS_DIR, roster: rosterModels(config.roster), policy: config.policy, runs: facts }) : [];
  const counted = countedFrom(projected);

  // (b) accounts: pinned first, then the pool, each with the job on it.
  // Every job row the state file has, and the ones whose process is alive:
  // the rows are a cumulative record, and only the alive ones are running.
  const live = liveJobsFromState(state);
  const aliveJobs = runningJobs(live, isAlive);
  // Paused runs: what the supervisor would resume now, and what it
  // lists instead — computed from disk so it is right with the fleet down.
  // What the tick reads: a verdict-less run on a resuming lane is a paused
  // one, unless a live job of an alive supervisor holds its account.
  const aliveRunIds = new Set([...aliveJobs.values()].flatMap((j) => j.runIds ?? []));
  const aliveAccounts = new Set([...aliveJobs.values()].map((j) => j.account.toUpperCase()));
  const runFacts = implicitPauses({
    runs: unarchived(facts),
    ...(config !== undefined ? { campaigns: config.campaigns } : {}),
    running: aliveRunIds,
    busyAccounts: aliveAccounts,
    now: Date.now(),
  });
  // Newest start first, so an account's row names the paused run the resume
  // planner would bring back (`byNewestStart`).
  const pausedRuns = runFacts.filter((f) => isStandingPause(f, Date.now())).sort(byNewestStart);
  // The next tick, as the supervisor would plan it from what is on disk now
  // and what its state file says it has in flight (`planTick`): the paused
  // runs it resumes and the ones it lists instead, the lapsed ones it ends,
  // what it launches and what it holds, and why.
  const plan = config !== undefined ? plannedHere(() => readerSnapshot({ config, state, jobs: aliveJobs, runs: { facts, unstamped }, now: Date.now(), stamp: state?.stamp ?? "", evals: groups.evals })) : undefined;
  const credGate = plan?.credentials.gate;
  const resumePlan = plan?.resumes ?? { resume: [], listed: [], end: [] };
  const jobRow = (name: string, j: StateJob): JobRow => {
    const row: JobRow = {
      name,
      models: j.models.length > 0 ? j.models : [j.ref],
      episode: j.episode ?? null,
      ...(j.attempt !== undefined ? { attempt: j.attempt } : {}),
      ...(j.credentials !== undefined ? { credentials: j.credentials } : {}),
    };
    // A job record without its process half was written by another build of
    // the supervisor: say so rather than render NaN. The restart rewrites it.
    if (typeof j.pid !== "number" || typeof j.spawnedAt !== "number") {
      row.cooling = "state file from another supervisor build — restart the fleet service";
      return row;
    }
    const alive = isAlive(j);
    const stdoutLog = resolveStatePath(j.log, jobLogPath(name, state!.stamp));
    const jsonl = resolveStatePath(j.jsonl, jobJsonlPath(name, state!.stamp));
    const runId = lastLaunchedRunId(stdoutLog);
    if (runId !== undefined) {
      row.runId = runId;
      const prog = runProgress(runId);
      if (prog !== undefined) {
        row.level = prog.level;
        row.xp = prog.xp;
        row.elapsedMs = Date.now() - (prog.startedAt ?? j.spawnedAt);
      } else {
        row.elapsedMs = Date.now() - j.spawnedAt;
      }
      // Only a run with a live owner is looked at; its newest samples (`liveRunStuck`).
      if (alive) {
        const stuck = liveRunStuck(runId);
        if (stuck !== undefined) row.stuck = stuck;
      }
    }
    const defers = jobDefers(jsonl);
    const tainted = defers.find((d) => d.entry.tainted === true);
    const cooling = defers.find((d) => d.entry.tainted !== true && d.entry.notBefore > Date.now());
    if (tainted !== undefined) row.cooling = `tainted: ${tainted.spec} (${tainted.entry.defers} defers, ${tainted.entry.reason})`;
    else if (cooling !== undefined) {
      row.cooling =
        cooling.entry.reset === true
          ? `${cooling.entry.reason}, resuming at ${new Date(cooling.entry.notBefore).toLocaleString()} (provider reset)`
          : `cooling until ${new Date(cooling.entry.notBefore).toLocaleTimeString()} (${cooling.entry.reason})`;
    }
    if (!alive) row.cooling = `${row.cooling !== undefined ? `${row.cooling}; ` : ""}process ${j.exitCode !== null ? `exited ${j.exitCode}` : "dead"}`;
    return row;
  };
  // Shared with `jobsByAccount`, so the job a row picks and the note that row
  // prints can never contradict each other.
  const byAccount = jobsByAccount(live, isAlive);
  // With the config in hand the pool comes from the file; without it (an
  // older or foreign checkout) from whatever the state file published.
  const poolAccounts = config !== undefined ? config.accounts.pool : Object.keys(state?.accounts?.pool ?? {});
  // A disabled pinned job may park on a pool account (the coexistence rule),
  // so an account can be both pinned and listed: it is the pool's, and its
  // row carries the parked job as the note.
  const listed = new Set(poolAccounts.map((a) => a.toUpperCase()));
  const pinnedAccounts = (config !== undefined ? Object.keys(config.accounts.pinned) : Object.keys(state?.accounts?.pinned ?? {})).filter(
    (a) => !listed.has(a.toUpperCase()),
  );
  const rows: AccountRow[] = [];
  for (const [kind, accounts] of [["pinned", pinnedAccounts], ["pool", poolAccounts]] as const) {
    for (const account of accounts) {
      const on = byAccount.get(account.toUpperCase());
      // An exited job's account is free: the row below says what holds it now.
      if (on !== undefined && showsJob(on.j, isAlive)) {
        const row = jobRow(on.name, on.j);
        if (on.clash !== undefined) row.clash = on.clash;
        rows.push({ account, kind, job: row });
        continue;
      }
      // Honesty about the account itself: a hand-started run holds it just as
      // hard as a fleet one would. Same liveness inference as the roster guard.
      const holder = accountHeldBy(account, "");
      const pausedHere = pausedRuns.find((f) => f.account?.toUpperCase() === account.toUpperCase());
      let note: string | undefined;
      if (holder !== undefined) {
        const prog = runProgress(holder);
        const owner = jobOfRun(holder, live, (name, j) => lastLaunchedRunId(resolveStatePath(j.log, jobLogPath(name, state!.stamp))));
        const image = readImageRecord(join(RUNS_DIR, holder));
        const stuck = liveRunStuck(holder);
        note = formatHolder({
          ...(stuck !== undefined ? { stuck } : {}),
          runId: holder,
          ...(prog !== undefined ? { progress: prog } : {}),
          ...(owner !== undefined ? { owner: { ...owner, alive: isAlive(owner.j) } } : {}),
          ...(image !== undefined ? { pod: image.pod } : {}),
        });
      } else if (pausedHere !== undefined) {
        const prog = runProgress(pausedHere.runId);
        note = formatPausedAccountNote({
          run: pausedHere,
          ...(prog !== undefined ? { progress: prog } : {}),
          plan: resumePlan,
          fleetUp,
          now: Date.now(),
          ...(config !== undefined ? { series: config.policy.series } : {}),
        });
      } else if (kind !== "pool" && config !== undefined) {
        const job = pinnedJobs(config).find((j) => j.account?.toUpperCase() === account.toUpperCase() && j.enabled) ?? pinnedJobs(config).find((j) => j.account?.toUpperCase() === account.toUpperCase());
        if (job !== undefined) {
          const progress = progressLabel(job, counted);
          note = !job.enabled
            ? `job ${job.name} disabled${offByGroup.has(job.name) ? " (evals group off)" : ""}${rejected !== undefined ? " (FILE, NOT in effect)" : ""}${progress !== undefined ? ` (${progress})` : ""}`
            : owesNothing(owedCopies(job, job.refs, counted))
              ? `job ${job.name} done (${progress ?? "met"}) — repeat met, nothing spawns (raise repeat for more)`
              : `job ${job.name} enabled${rejected !== undefined ? " (FILE, NOT in effect)" : ""}, not spawned${fleetUp ? "" : " (supervisor down)"}${progress !== undefined ? ` (${progress})` : ""}`;
        } else if (plan !== undefined) {
          note = settledCampaignNote(config, account, probeRunsOf(plan.runs));
        }
      }
      rows.push({ account, kind, free: true, ...(holder !== undefined ? { held: true } : {}), ...(note !== undefined ? { note } : {}) });
    }
  }
  for (const line of formatAccounts(rows, config?.accounts.max ?? state?.accounts?.max)) console.log(`  ${line}`);
  // The credentials: the supervisor's own view while it is up (it counts the
  // runs it has just spawned), else this reader's, off the live runs.
  if (config !== undefined && credGate !== undefined) {
    const statuses = fleetUp && state?.credentials !== undefined ? state.credentials : localCredentialStatuses(config, credGate, runFacts, unarchived(unstamped), publishedReads(config.credentials, state?.credentials));
    for (const line of formatCredentialStatus(statuses, config.policy.maxSessions, Date.now(), { volumeOf: (s) => codexHomeVolume(s) })) console.log(`  ${line}`);
  }

  // (c) models: the projection, every roster entry, with why (not) schedulable.
  if (config !== undefined && Object.keys(config.roster).length > 0) {
    // Only a job whose process is alive is running: an exited one's model
    // reads its real reason (tainted, cooling, free), not "running". A live
    // fleet run no alive job owns holds its model too, as on the tick.
    const running = new Set([...runningRefsOf(aliveJobs), ...(plan?.unownedRefs ?? [])]);
    // A probe in flight holds only its own entry, never the model's others.
    const holding = new Set([...runningRefsOf(new Map([...aliveJobs].filter(([, j]) => j.episode !== "probing"))), ...(plan?.unownedRefs ?? [])]);
    // The projection the tick plans with: after its ends, its resumes holding their models' scored episodes.
    const states = plan?.states ?? projected;
    const excluded = new Map<string, string>();
    for (const name of Object.keys(config.roster)) {
      const why = policyExclusion(config, name);
      if (why !== undefined) excluded.set(name, why);
    }
    for (const line of formatModels(states, running, Date.now(), excluded, config.policy, groups.evals, plan !== undefined ? plannedVerdicts(plan) : undefined, holding)) console.log(`  ${line}`);
    // What the next tick holds back, beside what it launches (the table above): the queue's own skips are in its block below.
    for (const line of formatHeld(plan?.holds.filter((h) => h.by !== "queue") ?? [])) console.log(`  ${line}`);
    for (const line of formatModelLists(readModelListsSidecar(RUNS_DIR), Date.now())) console.log(`  ${line}`);

    if (state?.policy?.idle !== undefined) console.log(`  policy: ${state.policy.idle}`);
    // (c') freeplay characters: each unlimited ref's head and what the next pick
    // does with it. Occupancy is the live jobs' (plus the resumes that would
    // reserve theirs), the same facts the tick reads; heads read the archive.
    const occupants = new Map<string, Occupant>();
    for (const j of live.values()) {
      if (!isAlive(j)) continue;
      const unlimited = j.source === "policy" && j.episode === "freeplay" && config.roster[j.ref]?.idle === "unlimited";
      occupants.set(j.account.toUpperCase(), { ref: j.ref, unlimited });
    }
    for (const r of resumePlan.resume) {
      occupants.set(r.account.toUpperCase(), { ref: r.job.ref, unlimited: pausesOnDrain(r.job) && config.roster[r.job.ref]?.idle === "unlimited" });
    }
    const characters = charactersFrom(facts, config.roster, config.policy.series);
    for (const line of formatCharacters(config.roster, characters, occupants, running, liveCharactersFrom(facts, config.roster))) console.log(`  ${line}`);
    for (const line of formatStartKeys(config.roster)) console.log(`  ${line}`);
    /*
     * How much of the schedule is left, bounded by whether anything else
     * promotes (`outstandingWork` carries the formula). Computed from the
     * file's accounts rather than the state file's, so the line is the same
     * with the supervisor down as up.
     */
    console.log(
      `  ${formatOutstandingFor(
        {
          states,
          excluded: excluded.keys(),
          accounts: config.accounts.max,
          credentials: config.credentials,
          maxSessions: config.policy.maxSessions,
        },
        groups.evals,
      )}`,
    );
  }

  // (d) paused runs the supervisor is not resuming, and why; and the ones it
  // ends — a lapsed eval reads as a failed attempt, not as something waiting
  // to come back.
  const lapsed = plan?.ends ?? planStaleRuns({ runs: runFacts, now: Date.now() });
  for (const line of formatPaused(resumePlan.listed, pauseDetailOf())) console.log(`  ${line}`);
  for (const line of formatEnded(lapsed, fleetUp)) console.log(`  ${line}`);
  if (state?.ended !== undefined && state.ended.length > 0) {
    console.log(`  ended this session (${state.ended.length}): ${state.ended.map((e) => `${e.runId} (${e.detail})`).join("; ")}`);
  }
  if (!fleetUp && resumePlan.resume.length > 0) {
    console.log(`  resumes on the next fleet start (${resumePlan.resume.length}): ${resumePlan.resume.map((r) => `${r.runId} on ${r.account}`).join(", ")}`);
  }

  // (e) the session.
  const sess = state?.session;
  console.log(
    sess === undefined
      ? "  finished this session: (not reported by this supervisor)"
      : `  finished this session: ${sess.finished} (ok ${sess.ok}, retried ${sess.retried})`,
  );

  // (f) the manual queue, only when there is one.
  if (config !== undefined) for (const line of formatQueue(poolJobs(config), state?.queue, counted, offByGroup)) console.log(`  ${line}`);
  // (f') the enabled campaigns with nothing left to launch, once each.
  if (config !== undefined && plan !== undefined) for (const line of formatSettledCampaigns(config.campaigns, Object.keys(config.roster), probeRunsOf(plan.runs))) console.log(`  ${line}`);

  // A /proc scan only means anything when the supervisor shares this namespace.
  // Against a containerized fleet every job would show up here as "hand
  // started" (host pids, container pids in the state file) — pure noise.
  const foreign =
    state?.containerized === true
      ? []
      : foreignRosters(new Set([...live.values()].map((l) => l.pid)));
  if (foreign.length > 0) {
    console.log("  not fleet-managed (hand-started run-roster processes):");
    for (const f of foreign) console.log(`    pid ${f.pid}: ${f.argv}`);
  }
}

// ------------------------------------------------------------------ dry run

/** Something already running when the dry-run plans, with what its account row needs. */
interface InFlightRun {
  /** The job name; for a run no job owns, its run id. */
  name: string;
  account: string;
  refs: readonly string[];
  source?: JobSource;
  /** A job of the running supervisor; false for a live fleet run on disk that no live job of it owns. */
  owned: boolean;
  models: string[];
  episode: EpisodeId | null;
  runId?: string;
  attempt?: number;
  /** The credentials its runs took slots on, by id. */
  credentials?: string[];
  /** Its run comes back where it left off after a restart — same run id, account and character — instead of spending its attempt. */
  resumesInPlace: boolean;
}

/**
 * What is already running, for the dry-run's plan. Pure.
 *
 * The supervisor's own live jobs (`jobs`, the alive ones), and every live
 * fleet run on disk that none of them is playing (`unownedLiveRuns`): one
 * whose roster is gone, or one inside the two minutes a killed runner's warm
 * heartbeat outlives it. Both hold their account and their model, as on the
 * live tick; the dry-run used to plan as if nothing were running, so it
 * predicted codex-sol-61 a second character (`-a3`, on another account)
 * beside its live `-a2`. A run no job owns is on its credential and the
 * run-pod cap but no driver cap, as on the tick, and its row says what follows
 * (`planDryRun`).
 */
function inFlightRuns(opts: {
  jobs: ReadonlyMap<string, StateJob>;
  runs: readonly RunFact[];
  roster: Readonly<Record<string, FleetRosterEntry>>;
  campaigns: readonly Campaign[];
  /** The run a job is playing now (its log's last launch), when the caller can read it. */
  runIdOf?: (name: string, j: StateJob) => string | undefined;
}): InFlightRun[] {
  const out: InFlightRun[] = [];
  const claimed = new Set<string>();
  for (const [name, j] of opts.jobs) {
    const runId = opts.runIdOf?.(name, j) ?? j.resuming ?? (j.runIds?.length === 1 ? j.runIds[0] : undefined);
    for (const id of [...(j.runIds ?? []), j.resuming, runId]) if (id !== undefined) claimed.add(id);
    out.push({
      name,
      account: j.account,
      refs: j.ref.split("+"),
      source: j.source,
      owned: true,
      models: j.models.length > 0 ? j.models : [j.ref],
      episode: j.episode,
      ...(runId !== undefined ? { runId } : {}),
      ...(j.attempt !== undefined ? { attempt: j.attempt } : {}),
      ...(j.credentials !== undefined ? { credentials: j.credentials } : {}),
      // The supervisor's own word for a campaign that asked to resume; the lane's rule for the rest.
      resumesInPlace: j.resumesInPlace === true || (j.episode !== null && resumesOnPause(j.episode, false)),
    });
  }
  const busy = new Set(out.map((r) => r.account.toUpperCase()));
  for (const u of unownedLiveRuns({ runs: opts.runs, roster: opts.roster, campaigns: opts.campaigns, running: claimed, busyAccounts: busy })) {
    out.push({
      name: u.runId,
      account: u.account,
      refs: u.refs,
      owned: false,
      models: [u.model],
      episode: u.episode,
      runId: u.runId,
      ...(u.credential !== null ? { credentials: [u.credential] } : {}),
      resumesInPlace: u.resumesInPlace,
    });
  }
  return out;
}

/**
 * What fleet-state.json says of the supervisor's own jobs, as the planner
 * reads them (`SupervisorView`): the jobs with a live process, the runs they
 * were materialized with, the pool accounts they hold. A job the config
 * still names is that job; any other is rebuilt from its row. What a reader
 * cannot know it leaves empty: the jobs a tick handed out seconds ago that
 * have not spawned (`pending`), and where they were placed before their run
 * is on disk, beyond the one credential a row records. Pure.
 */
export function supervisorFromState(o: {
  jobs: ReadonlyMap<string, StateJob>;
  config: FleetConfig;
  /** The runs on disk: a job's probe square and accounts are read off the runs it plays. */
  runs?: readonly RunFact[];
  /** The queue jobs the supervisor last reported finished (`FleetState.queue.finished`). */
  finished?: readonly string[];
  /** The run a job is playing now (its log's last launch), for a row from a supervisor that wrote no run ids. */
  runIdOf?: (name: string, j: StateJob) => string | undefined;
}): SupervisorView {
  const ownRunIds = new Set<string>();
  const assigned = new Map<string, string>();
  const liveJobs = new Map<string, FleetJob>();
  const placedMemo = new Map<string, NonNullable<FleetJob["placed"]>>();
  for (const [name, j] of o.jobs) {
    const ids = j.runIds ?? [j.resuming, o.runIdOf?.(name, j)].filter((id): id is string => id !== undefined);
    for (const id of ids) ownRunIds.add(id);
    const configured = o.config.jobs.find((x) => x.name === name);
    const refs = j.ref.split("+");
    // What the row does not carry, its runs do: the square a probe plays, and every account a party or fan-out holds.
    const mine = (o.runs ?? []).filter((f) => ids.includes(f.runId));
    const lead = mine[0];
    const probe = lead?.campaign != null && lead.campaignVersion != null && lead.cell != null && lead.arm != null ? { campaign: lead.campaign, version: lead.campaignVersion, cell: lead.cell, arm: lead.arm } : undefined;
    const accounts = lead?.fanoutAccounts != null ? [...lead.fanoutAccounts] : mine.length > 1 && lead?.party != null ? mine.flatMap((f) => (f.account !== null ? [f.account] : [])) : undefined;
    const job: FleetJob = configured ?? {
      refs,
      ref: j.ref,
      episode: j.episode ?? "e90",
      repeat: 1,
      name,
      enabled: true,
      source: j.source,
      ...(j.source === "pinned" ? { account: j.account } : {}),
      ...(j.attempt !== undefined ? { attempt: j.attempt } : {}),
      ...(probe !== undefined ? { probe } : {}),
      ...(accounts !== undefined ? { accounts } : {}),
      ...(lead?.fanoutAccounts != null ? { fanout: true as const } : {}),
    };
    liveJobs.set(name, job);
    if (holdsAssignment(j)) assigned.set(name, j.account);
    // One credential for every ref is where each was placed; a job split across several reads them off its runs.
    if (j.credentials?.length === 1) placedMemo.set(name, Object.fromEntries(refs.map((r) => [r, { id: j.credentials![0]!, env: "" }])));
  }
  return {
    ownRunIds,
    running: new Set(o.jobs.keys()),
    finished: new Set(o.finished ?? []),
    assigned,
    liveJobs,
    pending: new Set(),
    placedMemo,
  };
}

/**
 * The snapshot the next tick would plan from, read where the reader runs:
 * the runs on disk, the accounts' holders, the defer sidecars, the
 * credentials' readings and the supervisor's last reads of its keys, run pods
 * and worlds as this deployment sets them, and the supervisor's jobs from its
 * state file (`supervisorFromState`). `--status` and `--dry-run` print
 * `planTick` over it.
 */
export function readerSnapshot(o: {
  config: FleetConfig;
  state: FleetState | undefined;
  /** The supervisor's jobs with a live process (`runningJobs`). */
  jobs: ReadonlyMap<string, StateJob>;
  runs: ReportRuns;
  now: number;
  stamp: string;
  evals: boolean;
}): TickSnapshot {
  const { config, state, now } = o;
  const open = o.runs.facts.filter((f) => f.terminationReason === null);
  // The defer sidecars are the supervisor's epoch's, under its stamp.
  const coolingStamp = state?.stamp ?? o.stamp;
  // The research loop's proposals in flight, their lanes' usage and today's hosted spend, as the tick reads them.
  const research = researchTickRead(dirname(RUNS_DIR), now);
  return {
    config,
    evals: o.evals,
    stamp: o.stamp,
    now,
    scoredWait: SCORED_EPISODES_WAIT,
    paused: readPauseSidecar() !== undefined,
    ...((free) => (free !== undefined ? { dataFreeBytes: free } : {}))(volumeFreeBytes(RUNS_DIR)),
    facts: o.runs.facts,
    unstamped: o.runs.unstamped,
    modelsSidecar: readModelsSidecar(RUNS_DIR),
    modelLists: readModelListsSidecar(RUNS_DIR),
    ...((r) => ({ usage: [...r.usage, ...research.usage], readHolds: r.readHolds }))(readerCredentialReads(config.credentials, state?.credentials)),
    runPods: runPodsHere(config.policy.runPods),
    worlds: worldsHere(config.policy.worlds),
    holders: accountHolders(),
    cooling: new Map(poolJobs(config).flatMap((j) => ((why) => (why !== undefined ? [[j.name, why] as const] : []))(jobCoolingOf(j, coolingStamp, now)))),
    campaignFiles: new Map(open.map((f) => [f.runId, runCampaignFile(join(RUNS_DIR, f.runId))])),
    imageRecords: new Set(open.filter((f) => runHasImageRecord(f.runId)).map((f) => f.runId)),
    proposerSessions: research.sessions,
    ...(research.spend !== undefined ? { researchSpend: research.spend } : {}),
    supervisor: supervisorFromState({
      jobs: o.jobs,
      config,
      runs: o.runs.facts,
      finished: state?.queue?.finished ?? [],
      ...(state !== undefined ? { runIdOf: (name: string, j: StateJob) => lastLaunchedRunId(resolveStatePath(j.log, jobLogPath(name, state.stamp))) } : {}),
    }),
  };
}

/**
 * The tick's plan over a reader's snapshot, or undefined with the reason said:
 * a job the state file names but this reader cannot rebuild well enough to
 * plan around (a probe whose run is not on disk yet, from an older
 * supervisor) must not take the rest of the report down with it.
 */
function plannedHere(snapshot: () => TickSnapshot): TickPlan | undefined {
  try {
    return planTick(snapshot());
  } catch (e) {
    console.log(`!! the next tick could not be planned here: ${e instanceof Error ? e.message : String(e)} — try again in a minute`);
    return undefined;
  }
}

/**
 * The supervisor's next tick as `--dry-run` plans it, for a reader that needs
 * its ledger (the module research loop run by hand): its book after its own
 * placements, its gate and what it held.
 */
export function nextTickPlanHere(read: FleetConfig, now: number = Date.now(), groups: Groups = groupsFromEnv(process.env)): TickPlan | undefined {
  const { config } = forGroups(read, groups);
  const state = readStateFile();
  const jobs = runningJobs(liveJobsFromState(state), stateLiveness(state, now).isAlive);
  return plannedHere(() => readerSnapshot({ config, state, jobs, runs: readReportRuns(now), now, stamp: state?.stamp ?? "", evals: groups.evals }));
}

/** The dry-run: the tick's plan, and one row per account saying what it does next. */
export interface DryRunPlan {
  plan: TickPlan;
  rows: AccountRow[];
  /** Every spawn the rows make, in row order, for the argv block. */
  spawns: { job: FleetJob; spawn: JobSpawn }[];
}

/**
 * --dry-run's account rows over the tick's plan (`planTick`). A row says what
 * its account does next: keeps a run in flight, resumes a paused run in
 * place, spawns one, or stays free and why. `inFlight` is what the rows show
 * as running (`inFlightRuns`); the plan holds the same runs' accounts and
 * models because its snapshot names them. Pure.
 */
function planDryRun(opts: {
  plan: TickPlan;
  /** The accounts' holders the plan read (`TickSnapshot.holders`). */
  holders: ReadonlyMap<string, string>;
  stamp: string;
  inFlight?: readonly InFlightRun[];
  /** The jobs only the evals group being off disables (`forGroups`). */
  offByGroup?: ReadonlySet<string>;
}): DryRunPlan {
  const { plan, stamp } = opts;
  const config = plan.config;
  const inFlight = opts.inFlight ?? [];
  const held = (a: string): string | undefined => opts.holders.get(a.toUpperCase());
  const counted = countedFrom(plan.states);
  const rows: AccountRow[] = [];
  const spawns: DryRunPlan["spawns"] = [];
  const planned = (job: FleetJob, spawn: JobSpawn, name: string = job.name): JobRow => {
    spawns.push({ job, spawn });
    const entries = fillEntries(spawn, stamp);
    return {
      name,
      models: [...new Set(entries.map((e) => e.model))],
      episode: job.episode,
      runId: entries.map((e) => e.runId).join(", "),
      planned: true,
      ...(spawn.resumeRunId !== undefined ? { resumes: spawn.resumeRunId } : {}),
      ...(job.attempt !== undefined ? { attempt: job.attempt } : {}),
      ...(credentialIdsOf(job).length > 0 ? { credentials: credentialIdsOf(job) } : {}),
    };
  };
  const resumeRow = (r: TickPlan["resumed"][number], account: string, kind: AccountKind): AccountRow => ({
    account,
    kind,
    job: planned(r.job, r.spawn, `${r.job.name} (paused: ${r.plan.why})`),
  });
  const inFlightOn = (account: string): InFlightRun | undefined => inFlight.find((r) => r.account.toUpperCase() === account.toUpperCase());
  const inFlightRow = (r: InFlightRun, account: string, kind: AccountKind): AccountRow =>
    r.owned
      ? {
          account,
          kind,
          job: {
            name: r.name,
            models: r.models,
            episode: r.episode,
            ...(r.runId !== undefined ? { runId: r.runId } : {}),
            ...(r.attempt !== undefined ? { attempt: r.attempt } : {}),
            ...(r.credentials !== undefined ? { credentials: r.credentials } : {}),
            inFlight: r.resumesInPlace ? "a restart pauses it and it resumes in place here" : "a restart spends its attempt (ended manual, not a strike)",
          },
        }
      : {
          account,
          kind,
          free: true,
          held: true,
          // Said plainly: nothing here knows when this run stops. The plan
          // holds its model while it is live, and its lane decides what
          // comes after.
          note:
            `held by run ${r.runId ?? r.name} — live, and no job of a running supervisor owns it` +
            (r.refs.length > 0 ? `; ${r.refs.join("+")} is held while it stays live` : "") +
            `; ${r.resumesInPlace ? "if it stops without a verdict, the supervisor resumes it in place here" : "once it lapses it is ended, not resumed"}`,
        };
  // What launches: a spawn the credential gate held is planned but does not start.
  const launch = new Map(plan.spawns.filter((sp) => sp.enabled).map((sp) => [sp.name, sp]));
  const heldRow = (account: string, kind: AccountKind, name: string): AccountRow => {
    const hold = plan.holds.find((h) => h.name === name);
    return { account, kind, free: true, note: `${name} held — ${hold?.why ?? "not launched this tick"}` };
  };
  const resumedOn = (account: string) => plan.resumed.find((r) => r.plan.account.toUpperCase() === account.toUpperCase());
  const listed = new Set(scheduledAccounts(config).map((a) => a.toUpperCase()));
  for (const account of Object.keys(config.accounts.pinned).filter((a) => !listed.has(a.toUpperCase()))) {
    const fl = inFlightOn(account);
    const rs = resumedOn(account);
    const p = plan.pinned.find((x) => x.job.account!.toUpperCase() === account.toUpperCase());
    if (fl !== undefined) rows.push(inFlightRow(fl, account, "pinned"));
    else if (rs !== undefined) rows.push(launch.has(rs.job.name) ? resumeRow(rs, account, "pinned") : heldRow(account, "pinned", rs.job.name));
    else if (p !== undefined) rows.push(launch.has(p.job.name) ? { account, kind: "pinned", job: planned(p.job, launch.get(p.job.name)!) } : heldRow(account, "pinned", p.job.name));
    else {
      const holder = held(account);
      const job = pinnedJobs(config).find((j) => j.account?.toUpperCase() === account.toUpperCase());
      const met = job?.enabled === true && owesNothing(owedCopies(job, job.refs, counted));
      const hold = job !== undefined ? plan.holds.find((h) => h.name === job.name) : undefined;
      const settled = job === undefined ? settledCampaignNote(config, account, probeRunsOf(plan.runs)) : undefined;
      rows.push({
        account,
        kind: "pinned",
        free: true,
        ...(holder !== undefined ? { held: true as const } : {}),
        note:
          holder !== undefined
            ? `held by run ${holder}`
            : met
              ? `job ${job.name} done (${progressLabel(job, counted) ?? "met"}) — repeat met, nothing spawns (raise repeat for more)`
              : job !== undefined && opts.offByGroup?.has(job.name) === true
                ? `job ${job.name} disabled (evals group off)`
                : hold !== undefined
                  ? `${hold.name} held — ${hold.why}`
                  : settled !== undefined
                    ? settled
                    : `job ${job?.name ?? "?"} disabled — flip enabled:true to spawn`,
      });
    }
  }
  for (const [kind, accounts] of [["pool", config.accounts.pool]] as const) {
    for (const account of accounts) {
      const fl = inFlightOn(account);
      const rs = resumedOn(account);
      const q = plan.queue.assign.find((a) => a.account === account);
      const pp = plan.picks.find((a) => a.account === account);
      if (fl !== undefined) rows.push(inFlightRow(fl, account, kind));
      else if (rs !== undefined) rows.push(launch.has(rs.job.name) ? resumeRow(rs, account, kind) : heldRow(account, kind, rs.job.name));
      else if (q !== undefined) rows.push(launch.has(q.job.name) ? { account, kind, job: planned(q.job, launch.get(q.job.name)!) } : heldRow(account, kind, q.job.name));
      else if (pp !== undefined) {
        rows.push(launch.has(pp.job.name) ? { account, kind, job: planned(pp.job, launch.get(pp.job.name)!, `${pp.job.name} (policy: ${pp.why})`) } : heldRow(account, kind, pp.job.name));
      } else {
        const holder = held(account);
        rows.push({ account, kind, free: true, ...(holder !== undefined ? { held: true as const, note: `held by run ${holder}` } : {}) });
      }
    }
  }
  return { plan, rows, spawns };
}

/**
 * The dry-run's argv block: one line per spawn the rows make, resumes
 * included (a resume's argv is the roster started with `--resume-roster`).
 * Nothing at all when nothing spawns, so a plan that only keeps runs going
 * never prints a bare `argv:` header over nothing.
 */
export function formatArgvBlock(
  spawns: DryRunPlan["spawns"],
  opts: { stamp: string; until: string | undefined; jsonlExists?: (path: string) => boolean },
): string[] {
  if (spawns.length === 0) return [];
  const exists = opts.jsonlExists ?? existsSync;
  return [
    "argv:",
    ...spawns.map(({ job, spawn }) => {
      // The same resume decision the live spawn makes (see the spawn path):
      // without it the plan showed a fresh launch for a job whose day jsonl was
      // on disk, which read as "the paused probe gets clobbered" when the real
      // spawn would have resumed it.
      const resumeRoster = rosterResumes(spawn, exists(jobJsonlPath(spawn.name, opts.stamp)));
      return `  ${job.name}: ${jobArgv(spawn, { stamp: opts.stamp, until: opts.until, resumeRoster }).join(" ")}`;
    }),
  ];
}

/** `facts` is the caller's `readReportRuns`, when it already made one; otherwise this reads its own. */
export function printDryRun(
  read: FleetConfig,
  cliUntil: string | undefined,
  stampToday: string,
  facts?: ReportRuns,
  groups: Groups = groupsFromEnv(process.env),
): void {
  console.log(`--- fleet plan (dry run; nothing spawned, nothing written) ---`);
  // The config as the supervisor runs it under this deployment's groups; the
  // entry point has already said which group is off.
  const { config, offByGroup } = forGroups(read, groups);
  // The running supervisor, read the way --status reads it: this is the next
  // tick's plan, so what it already has in flight keeps its account and model.
  const state = readStateFile();
  const now = Date.now();
  const jobs = runningJobs(liveJobsFromState(state), stateLiveness(state, now).isAlive);
  const pause = formatPauseBanner(readPauseSidecar(), state?.pausedSwitch);
  for (const line of pause) console.log(line);
  if (pause.length > 0) console.log("   the plan below is what launches once the switch is cleared");
  const runs = facts ?? readReportRuns(now);
  const snap = readerSnapshot({ config, state, jobs, runs, now, stamp: stampToday, evals: groups.evals });
  for (const line of formatDiskBanner(snap.dataFreeBytes)) console.log(line);
  for (const line of formatGate(undefined, config.preflight)) console.log(line);
  if (config.preflight.enabled) {
    const argv = (script: string): string => {
      const r = resolveSmoke(script);
      return r.ok ? `bun ${r.path}` : `nothing, refused: ${r.reason}`;
    };
    for (const s of config.preflight.smokes) console.log(`  would run: ${argv(s.script)} (account ${s.account})`);
    for (const s of config.preflight.deploySmokes) console.log(`  deploy window only (bun wb release deploy): ${argv(s.script)} (account ${s.account})`);
  } else {
    console.log("  gate open: jobs spawn without smoking the server first");
  }
  // The tick's own plan (`planTick`) over the tick's own snapshot, read above.
  const plan = plannedHere(() => snap);
  if (plan === undefined) return;
  const inFlight = inFlightRuns({
    jobs,
    runs: plan.runs,
    roster: config.roster,
    campaigns: config.campaigns,
    runIdOf: (name, j) => lastLaunchedRunId(resolveStatePath(j.log, jobLogPath(name, state!.stamp))),
  });
  const { rows, spawns } = planDryRun({ plan, holders: snap.holders, stamp: stampToday, inFlight, offByGroup });
  const reads = publishedReads(config.credentials, state?.credentials);
  console.log("");
  for (const line of formatCredentialStatus(localCredentialStatuses(config, plan.credentials.gate, plan.runs, runs.unstamped, reads), config.policy.maxSessions, now)) console.log(line);
  for (const line of formatAccounts(rows, config.accounts.max)) console.log(line);
  for (const line of formatArgvBlock(spawns, { stamp: stampToday, until: cliUntil })) console.log(line);
  for (const job of plan.queue.waiting) console.log(`  ${job.name}: waiting — ${job.ref} ${job.episode} x${job.repeat} (no free pool account)`);
  for (const sk of plan.queue.skipped) console.log(`  ${sk.job.name}: SKIP — ${sk.reason}`);
  for (const job of plan.queue.done) console.log(`  ${job.name}: done — ${progressLabel(job, countedFrom(plan.states)) ?? "repeat met"}; nothing spawns (raise repeat for more)`);
  for (const line of formatSettledCampaigns(plan.config.campaigns, Object.keys(plan.config.roster), probeRunsOf(plan.runs))) console.log(`  ${line}`);
  if (plan.picks.length === 0 && plan.queue.waiting.length > 0) console.log("  (manual jobs are waiting; they outrank the policy)");
  console.log("");
  const excluded = new Map<string, string>();
  for (const name of Object.keys(config.roster)) {
    const why = policyExclusion(config, name);
    if (why !== undefined) excluded.set(name, why);
  }
  // Every run in flight holds its model, owned or not, as the plan does.
  const holding = new Set(inFlight.filter((r) => r.episode !== "probing").flatMap((r) => r.refs));
  for (const line of formatModels(plan.states, new Set(inFlight.flatMap((r) => r.refs)), now, excluded, config.policy, groups.evals, plannedVerdicts(plan), holding)) console.log(line);
  for (const line of formatHeld(plan.holds.filter((h) => h.by !== "pinned" && h.by !== "queue"))) console.log(line);
  for (const line of formatPaused(plan.resumes.listed, pauseDetailOf())) console.log(line);
  for (const line of formatEnded(plan.ends, false)) console.log(line);
  console.log("finished this session: 0 (ok 0, retried 0) — dry run");
  for (const line of formatQueue(poolJobs(config), undefined, countedFrom(plan.states), offByGroup)) console.log(line);
  const running = inFlight.filter((r) => r.owned).length;
  const launching = (names: readonly string[]): number => names.filter((n) => plan.spawns.some((sp) => sp.name === n && sp.enabled)).length;
  console.log(
    `\n${running > 0 ? `${running} job(s) already running keep their accounts; ` : ""}` +
      `${launching(plan.resumed.map((r) => r.job.name))} paused run(s) would resume first; ${launching(plan.pinned.map((p) => p.job.name))} pinned job(s) would spawn now plus ${launching([...plan.queue.assign.map((a) => a.job.name), ...plan.picks.map((p) => p.job.name)])} pool job(s) over ${config.accounts.pool.length} pool account(s).` +
      `\nsupervision: re-read the config store every ${TICK_MS / 1000}s; enabled:false drains at the next episode` +
      `\nboundary; enabled:true/new jobs spawn; a malformed edit keeps the last good config.` +
      `\nstamp ${stampToday} is fixed for the life of the supervisor, not rolled at midnight.` +
      `\nrunning as: ${CONTAINER ? "the fleet container (episodes are its child processes, or run pods: every codex episode, and probes where policy.runPods says)" : "a host process (episodes go through docker compose exec)"}.`,
  );
}
