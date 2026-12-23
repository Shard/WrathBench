#!/usr/bin/env bun
/**
 * Overnight roster orchestrator.
 *
 *   ./infra/run-roster.sh <roster.json> --until 07:30
 *   ./infra/run-roster.sh <roster.json> --max-hours 8 --skip nvidia/nemotron-3-ultra-550b-a55b:free
 *   ./infra/run-roster.sh <roster.json> --dry-run
 *   ./infra/run-roster.sh <roster.json> --loop --until 07:30
 *
 * The fleet supervisor (run-fleet.ts) materialises one of these per job from
 * the config store; a hand-written roster is the ad-hoc path.
 *
 * Every entry is config: `model`, `driver` (openai | claude-code),
 * `account`, `effort`, `apiBase`/`apiKeyEnv`/`billing` (openai only; the fleet
 * names the key through `placedOn`, the credential it placed the run on),
 * `race`/`class`, `episodeMs`. No name: the model names its own character and
 * the run records what it chose. Everything but `model` has a default, so the old shape — a bare
 * list of `{ "model": ... }` — still means exactly what it meant before.
 *
 * One episode at a time, in roster order. On the host each is launched through
 * `infra/run-episode.sh` (so its preflight, .env handling and harness version
 * stamping all still apply — nothing here reimplements it). Inside the runner
 * image — where the fleet supervisor now lives — there is no docker
 * to exec with, so the episode is spawned as a direct `bun runner/src/run.ts`
 * child and the few things run-episode.sh contributed (harness stamp, claude
 * token check) are done here. See `inContainer()`.
 *
 * Why this exists: OpenRouter free-tier limits are per *upstream provider*, not
 * per account. When one model's pool is saturated the useful move is not to sit
 * on a backoff, it is to advance to the next model and come back later. So a
 * run that pauses `rate-limited` before it got going is deferred to a retry
 * queue and the roster moves on; a run that pauses mid-episode is worth
 * resuming in place, because its character and scratchpad are live progress.
 *
 * Two live-world facts drive the session handling here:
 *
 *  - A PAUSED run keeps its module session alive on purpose (that is what
 *    `--resume` reattaches to), and a live session holds the game account. The
 *    whole roster shares RUNNER, so the next episode would fail every
 *    createSession with `account_in_use`. Whenever the roster advances past a
 *    paused run, and defensively before every launch, we DELETE /session for
 *    that run's token, read back from its meta.json (`tokenOfRun`) now that
 *    tokens are random secrets rather than the run id. The *character*
 *    survives, so a later
 *    `--resume` still works.
 *  - A fresh (non-resumed) run wipes every character on its account first
 *    (runner/src/run.ts episode hygiene). So a run deferred to the end of the
 *    roster comes back to an empty account: `--resume` restores its trajectory
 *    and scratchpad, not its level. That is the reason mid-episode pauses are
 *    retried in place *before* being deferred.
 */

import { launchSecret } from "../runner/src/store-secrets";
import { bestLevelOf, readRunRow as readRecordedRunRow } from "../runner/src/run-reader";
// The one zod schema for a watchdog override lives with the run config it
// overrides (runner/src/config.ts). Importing it keeps roster, fleet and
// runner validating the same shape instead of three hand-rolled copies.
import { ARCHIVE_DIR } from "../runner/src/archive-dir";
import { DEFAULT_DRIVER, entryOf, isRosterDriver, ROSTER_DRIVERS, type RosterDriver } from "../runner/src/drivers";
import { compactWindowDriverRefusal, driverHasCompactWindow, isTokenEnvName, parseEntryCompactWindow, parseSeedRef, stampedCompactWindow, watchdogOverrideSchema, type TerminationReason, type WatchdogOverride } from "../runner/src/config";
import { armTakesModule } from "../runner/src/campaign-def";
import { readStoredSeed } from "../runner/src/module-store";
import { readSeedFile, writeSeedFile, type SeedFile } from "../runner/src/seed";
import { moduleAuthHeaders } from "@wrathbench/mcp/module-auth";
import { isOpenRouterBase, parseRouting, resolveRouting, routingLabel, type RoutingSpec } from "../runner/src/routing";
import { parseServing, parseServingLabels, type ServingLabels, type ServingSpec } from "../runner/src/serving";
import { servingRefusal } from "../runner/src/roster-refusal";
import { DEFAULT_API_BASE, DEFAULT_API_KEY_ENV } from "../runner/src/providers";
import { classifyLapse, PARTY_PAUSE, resumesOnPause, SUBSCRIPTION_PAUSE } from "../runner/src/lapse";
import { ARENA_EPISODE_ID, episodeStart } from "../runner/src/episodes";
import type { PlacedCredential } from "./run-fleet-credentials";
import { EXHAUSTED_PCT, gateClassOf, newestByCredential, readCredentialUsage, thresholdOf, thresholdsOf, usageHold } from "../runner/src/subscription-usage";
import { Trajectory, writeMetaFile } from "../runner/src/trajectory";
import { readRoster } from "../runner/src/fanout-run";
import { liveOwnerOf, LADDER_MS, parseRunPodsMode, parseWorldsMode, type RunPodsMode, type WorldsMode } from "../runner/src/models";
import { MODEL_RESPONSE_RECORD, RecordCountScanner, verdictOfTrajectory, type ScanReads } from "../runner/src/run-fact";
import { CAMPAIGN_FILE, launchedDefinition, parseCampaignFile, writeCampaignFile, type CampaignFile } from "../runner/src/campaign-file";
import { holdsOnlyLaunchFiles } from "../runner/src/launch-files";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  chooseLauncher,
  EPISODE_TERM_GRACE_MS,
  parseLaunchSpec,
  ProcessLauncher,
  refusedEpisode,
  type EpisodeExit,
  type EpisodeHandle,
  type EpisodeLauncher,
  type LaunchSpec,
} from "./episode-launcher";
import { K8sClient } from "./k8s-client";
import { harnessStampOf, IMAGE_RECORD_FILE, loadPodLauncher, parseImageRef } from "./run-pod";
import { fanoutAccountsOf, partyConfigOf, withFanoutGuids, withMemberGuids, startLabelOf, withSoloGuid, type PartyStamp } from "../runner/src/party";
import { soloStartOf } from "../runner/src/campaign-def";
import { PARTY_END_GRACE_MS, writeEndRequest } from "../runner/src/end-request";
import { runParty, type MemberVerdict, type PartyMemberRun } from "./party-fate";
import { ARENA_SIDES, writeArenaMatch, type ArenaMatch, type ArenaMatchSide, type ArenaRound } from "../runner/src/arena-match";
import { ARENA_FORMAT, drawArenas } from "../runner/src/arena-episode";
import { ARENA_MAP_IDS } from "../runner/src/arena-pool";
import { readArenaSide, writeArenaOrder } from "../runner/src/arena-side";
import { exitKindOf, referee, type SideExit } from "./arena-referee";
import { dropArenaState, matchRowOf, sideRowOf, writeArenaState, ARENA_BEAT_MS, beatArenaState } from "./arena-record";
import { soapFromEnv } from "./fixtures/soap";
import { commandStager, STAGER_SCRIPT, type PartyStager, type StagedGuid, type StageRequest } from "./party-stager";
import { DEFAULT_SOAP_PORT, loadWorldLauncher, moduleUrlOfRun, mysqlWorldDb, readWorldPointer, removeWorldPointer, stagingEnvOf, worldAuthHeaders, worldFateOf, worldUsedBy, type WorldLauncher } from "./world";

// ------------------------------------------------------------------ types

export interface RosterSpec {
  model: string;
  /** Operator override of the free/paid verdict (`runner/src/model-cost.ts`); normally absent. */
  billing?: "free" | "paid";
  /**
   * Defaults to "openai". `claude-code` runs go through the Claude Code CLI
   * and `codex` runs through the OpenAI Codex CLI, each of which is its own
   * harness — a tag on the run, not a separate benchmark.
   */
  driver?: RosterDriver;
  /** Game account for the entry's session. Omitted -> the runner's default. */
  account?: string;
  /** Reasoning effort. Omitted -> the provider's own default, not a level. */
  effort?: string;
  /**
   * `claude-code` and `codex` only: the CLI's auto-compaction window, `auto`
   * or 100k–1M tokens (`parseEntryCompactWindow`). Omitted -> the driver's
   * default: claude-code's 300k on every fresh launch (operator,
   * 2026-11-10), the CLI's own `auto` on codex. `auto` ->
   * the CLI's own. Part of the run's identity like effort (operator
   * decisions 2026-10-09, and 2026-10-11 for codex).
   */
  compactWindow?: string;
  apiBase?: string;
  apiKeyEnv?: string;
  /**
   * Which backend the aggregator may route this entry to (`routing.ts`).
   * `openai` driver on an OpenRouter base only — every other endpoint has one
   * machine behind it and nothing to choose. Absent means the model author's
   * own provider with fallbacks off (operator decision 2026-09-16).
   */
  routing?: RoutingSpec;
  /**
   * A local build's weights, quantisation and runtime (`serving.ts`); required
   * of a local entry, refused on a hosted one (operator, 2026-11-14).
   */
  serving?: ServingSpec;
  /** The machine and the runtime's version: labels, never a key. */
  servingLabels?: ServingLabels;
  /**
   * The credential the fleet placed this entry's run on (`placeRef`,
   * infra/run-fleet-credentials.ts): its id, the NAME of the env var holding
   * its secret — the OAuth token for claude-code, the CODEX_HOME directory
   * for codex, the key for an endpoint, whose `apiKeyEnv` it replaces — and
   * its usage thresholds. Never the secret. Absent on a hand-written roster:
   * the run reads its driver's default variable and records no credential.
   */
  placedOn?: PlacedCredential;
  runId?: string;
  /**
   * The start, by the client's ids: a freeplay run's, or a hand-written
   * roster's with no episode. A level episode's start is its id's
   * (`episodeStart`) and a probe's its cell's, whatever the entry says.
   */
  race?: number;
  class?: number;
  /**
   * The model chooses its own race and class (`--choose-start`; operator,
   * 2026-11-15), in place of `race` and `class`: a freeplay run's only, and
   * ignored on every other episode as they are.
   */
  chooseStart?: true;
  episodeMs?: number;
  /**
   * Run dimensions, both optional and both recorded in the run's
   * metadata. `objective` is one operator-authored line rendered into the
   * fixed prompt for every model alike, and stamps the run unscored;
   * `watchdogs` is a partial threshold override where `null`/`0` disables one.
   * `maxToolCalls` bounds the whole episode's tool calls — the runner's 500
   * default is a runaway guard sized for a 90-minute episode, so a multi-hour
   * entry has to raise it or it terminates `tool-call-limit` mid-probe.
   * `null` removes the ceiling outright, which only the policy's
   * `idle: "unlimited"` freeplay lane asks for: absent still means the
   * runner's own default, so nothing else changes shape.
   */
  objective?: string;
  watchdogs?: WatchdogOverride;
  maxToolCalls?: number | null;
  /**
   * Whether `search_reference` serves wiki coordinates. Absent or
   * false is names-first, the scored default; only freeplay/unscored jobs
   * should set it. Stamped into the run's comparability tuple.
   */
  wikiCoords?: boolean;
  /**
   * Whether this entry's runs have the reference wiki at all: the
   * `search_reference` tool, its line in the prompt, and the bundle. Default
   * true — the wiki is a capability every run has unless the entry switches it
   * off (operator decision 2026-09-16, issue #61), and a run without it is a
   * different condition, stamped as one in the comparability tuple.
   */
  wiki?: boolean;
  /** An extra run past the policy target: stamped `extra: true`, never counted. */
  extra?: boolean;
  /**
   * Episode tier id: `e90`, `e360`, `probing` or `freeplay`. Passed to the
   * runner verbatim as `--episode <id>`; the explicit watchdog/maxToolCalls
   * flags the fleet derives from it travel alongside, so a runner that does
   * not know the flag yet still runs the right shape.
   */
  episode?: string;
  /**
   * A probe's campaign file (`runner/src/campaign-file.ts`): the published
   * definition, the cell and the arm this run is. The roster writes it to
   * `runs/<runId>/campaign.json` before a fresh launch and passes the runner
   * `--campaign-file` to it; the runner takes the run's whole shape from it
   * and refuses any flag that would set part of it, so a campaign spec's argv
   * carries no objective, race/class, wiki or leash flag on a fresh launch.
   * The arm's own args come last.
   */
  campaignFile?: CampaignFile;
  /**
   * The roster name a campaign run is launched as (`--ref`), recorded on the
   * run so the sweep counts its work against the assignment that made it.
   */
  ref?: string;
  /**
   * The module a square of an arm that takes an assigned module runs
   * (`<id>@<hash12>`). On a fresh launch the roster reads it from the config
   * store (`module-defs`), writes it beside the run as `seed.json` and passes
   * `--seed`; the ref alone travels here, never the module's files.
   */
  seed?: string;
  /**
   * Whether a run of this entry that pauses is resumed. The fleet
   * writes it from the lane: `freeplay` yes, a probe campaign only if it asked
   * (its published definition's `resume`), a scored eval never. Absent falls back to
   * `resumesOnPause(episode)`, so a hand-written roster with no episode keeps
   * the lane's behaviour.
   */
  resumeOnPause?: boolean;
  /**
   * A freeplay continuation: the run id whose character and scratchpad this
   * launch carries on (`--continue-from`). The fleet sets it on the
   * `idle: "unlimited"` lane's next session when the character's previous run
   * ended; a fresh launch only, never restated on `--resume`.
   */
  continueFrom?: string;
  /**
   * Characters on this account that belong to another ref's freeplay character
   * and must survive this launch's hygiene (`--keep-characters`).
   */
  keepCharacters?: string[];
  /**
   * A character head this launch deliberately does not continue: the supervisor
   * found its account occupied by another ref's character and started fresh
   * elsewhere (`--continue-dropped`, `--continue-dropped-reason`). Record only.
   */
  continueDropped?: { runId: string; reason: string };
  /**
   * How the episode is executed: as its own pod, on `image` (null = the
   * release image) with `command` (null = this repository's runner). The
   * planner sets it on every probing job so arms compare on one execution
   * path; absent means a child process, which every other lane still is.
   * Honoured only where the fleet setting `policy.runPods` and the cluster
   * allow (`chooseLauncher`); an arm with an image is refused elsewhere.
   */
  launch?: LaunchSpec;
  /**
   * A party member's stamp (docs/proposals/GROUP-PLAY.md §1): the party id
   * (the attempt's run-id stem), which member, its role and the size. Set by
   * the fleet's `partySpawn` on each of a party's entries, with the member's
   * own account, run id and campaign file; a roster whose entries carry it is
   * one party, launched, stopped and given its fate together
   * (`infra/party-fate.ts`). Absent on every other entry.
   */
  party?: PartyStamp;
}

export interface Resolved {
  model: string;
  driver: RosterDriver;
  account: string | undefined;
  effort: string | undefined;
  /** As declared (`parseEntryCompactWindow`): canonical `100k`…`1M`, `"auto"` on a driver that defaults a window, or undefined for the driver's default. */
  compactWindow: string | undefined;
  apiBase: string;
  apiKeyEnv: string;
  /** The declared routing block, or undefined for "the entry said nothing". */
  routing: RoutingSpec | undefined;
  /** A local build's serving block and labels; undefined on a hosted entry. */
  serving: ServingSpec | undefined;
  servingLabels: ServingLabels | undefined;
  /** The entry's own billing (openai only), recorded on the run; undefined is derived. */
  billing: "free" | "paid" | undefined;
  /** The credential the run takes (`RosterSpec.placedOn`); undefined on a hand-written roster. */
  placedOn: PlacedCredential | undefined;
  runId: string;
  /** The effective start: the episode's where it fixes one (`episodeStart`), else the entry's, else Human Paladin. */
  race: number;
  class: number;
  /** The model chooses its start instead: a fresh freeplay launch whose entry asked for it. */
  chooseStart: boolean;
  /** Where `race` and `class` came from, for the dry run. */
  startFrom: "episode" | "file" | "entry" | "default";
  /** The entry's own start where this launch does not use it (`ignoredStart`), for the dry run. */
  startIgnored: string | undefined;
  /** Null when the episode watchdog is disabled outright. */
  episodeMs: number | null;
  objective: string | undefined;
  watchdogs: WatchdogOverride;
  /** Undefined = the runner's default; null = no ceiling at all. */
  maxToolCalls: number | null | undefined;
  wikiCoords: boolean;
  /** False only when the entry withheld the reference wiki; true by default. */
  wiki: boolean;
  extra: boolean;
  episode: string | undefined;
  /** Checked against itself (`parseCampaignFile`): the roster file is a boundary. */
  campaignFile: CampaignFile | undefined;
  ref: string | undefined;
  /** The module the launch passes `--seed` and writes beside the run; only on an arm that takes an assigned module. */
  seed: string | undefined;
  /** Resolved once here, so no caller has to remember the fallback. */
  resumeOnPause: boolean;
  continueFrom: string | undefined;
  keepCharacters: string[];
  continueDropped: { runId: string; reason: string } | undefined;
  launch: LaunchSpec | undefined;
  party: PartyStamp | undefined;
}

type Outcome =
  | "launch-failed"
  | "no-capacity"
  | "done"
  | "done-failed"
  | "retry"
  | "deferred"
  | "paused-operator"
  | "unknown"
  | "session-freed"
  | "skipped"
  | "tainted"
  | "budget-stop";

const DEFAULT_EPISODE_MS = 5_400_000; // 90 minutes
// Two ladders, deliberately different shapes.
//
//  - RESUME_BACKOFF_MS is the *mid-episode* pause retry: a run with real turns
//    on the board paused; we want it back quickly, and after three tries it
//    goes to the defer queue. Unchanged from the original behaviour.
//  - DEFER_BACKOFF_MS is the *per-spec* cooling ladder for a model whose pool
//    is saturated. It used to be the same three steps, which clamped at 10m
//    forever: a fully saturated free model (z-ai/glm-5.2:free, 2026-08-22) was
//    relaunched 17 times in one day, each a 0-turn rate-limited stub. It now
//    escalates to 6h and then taints the spec out of the rotation. Its rungs
//    are the scheduler's cooling ladder (`LADDER_MS`), one set of timings for
//    both, so an operator reading either log sees the same rungs.
const RESUME_BACKOFF_MS = [2 * 60_000, 5 * 60_000, 10 * 60_000];
const DEFER_BACKOFF_MS: readonly number[] = LADDER_MS;
const MAX_RETRY_CYCLES = 2;
const CYCLE_GAP_MS = 10 * 60_000;
const EARLY_TURN_THRESHOLD = 2;
/**
 * SIGTERM → SIGKILL grace for the episode, child process or pod alike; the
 * number and its reasoning live with the launcher (`EPISODE_TERM_GRACE_MS`).
 */
export const CHILD_TERM_GRACE_MS = EPISODE_TERM_GRACE_MS;
const RUNS_DIR = "data/runs";
/** A trajectory touched more recently than this belongs to a live process. */
const LIVE_TRAJECTORY_MS = 3 * 60_000;
const ACCOUNT_WAIT_POLL_MS = 60_000;
const ACCOUNT_WAIT_MAX_MS = 30 * 60_000;

const REPO_ROOT = dirname(import.meta.dir);
const COMPOSE_FILE = join(REPO_ROOT, "infra", "compose.yml");
const EPISODE_SH = join(REPO_ROOT, "infra", "run-episode.sh");
const RUNNER_ENTRY = join(REPO_ROOT, "runner", "src", "run.ts");

// --------------------------------------------------------------- where am I
//
// Two homes, one code path. On the HOST the roster shells out to
// `infra/run-episode.sh`, which docker-compose-execs the quickstart's runner
// container — that is how it has always worked and it stays byte-identical.
// Inside the runner image (the fleet container: the chart's `fleet`
// Deployment, or compose's `fleet` service) there is no docker CLI
// and no container to exec into: the runner is a sibling process, so the
// roster spawns `bun runner/src/run.ts` directly, talks to the module over the
// container network itself, and signals its own child.
//
// The flag is explicit rather than sniffed (`command -v docker` would also be
// absent on a host without Docker, which is a different situation and deserves
// a different error).

/** True when this process runs inside the runner image, not on the host. */
function inContainer(env: Record<string, string | undefined> = process.env): boolean {
  return env["WRATHBENCH_IN_CONTAINER"] === "1";
}

const CONTAINER = inContainer();

/**
 * The honest version marker, computed the way infra/run-episode.sh computes it
 * on the host — same command, same fallback, so a stamp does not depend on
 * which side launched the episode. Per-episode, not once at supervisor start:
 * a supervisor that has been up for a week must still stamp `-dirty` the moment
 * someone edits a tracked file. `--no-optional-locks` keeps `git describe` from
 * refreshing (and writing) the index under the operator's feet.
 *
 * `WRATHBENCH_HARNESS_VERSION` wins when it is set, exactly as
 * `runner/src/version.ts` reads it. On the k8s fleet the supervisor runs from
 * a baked-in checkout with no `.git` and no git binary, so `git describe`
 * fails and the fallback claimed `0.0.0-phase0` — a stamp that names no
 * SERIES. Every run the pod launched or resumed was then out of the policy's
 * series, which made it invisible to the projection AND to `planResumes`
 * (`infra/run-fleet-plan.ts`): on 2026-09-08 a paused freeplay character head
 * (`...-20260905-a12`) was neither resumed nor listed, and the policy started
 * a fresh attempt off the older ENDED run instead. The image tag the chart
 * passes is the honest marker for a checkout that cannot describe itself.
 */
export function harnessVersion(env: Record<string, string | undefined> = process.env): string {
  const fromEnv = env["WRATHBENCH_HARNESS_VERSION"];
  if (fromEnv !== undefined && fromEnv.trim().length > 0) return fromEnv.trim();
  try {
    const p = Bun.spawnSync(
      ["git", "--no-optional-locks", "-C", REPO_ROOT, "describe", "--tags", "--always", "--dirty"],
      { stdout: "pipe", stderr: "ignore" },
    );
    if (p.exitCode === 0) {
      const out = p.stdout.toString().trim();
      if (out.length > 0) return out;
    }
  } catch {
    // no git: fall through
  }
  return "0.0.0-phase0";
}

// ------------------------------------------------------------------ args

function parseArgs(argv: string[]): {
  roster: string | undefined;
  dryRun: boolean;
  loop: boolean;
  resumeRoster: boolean;
  until: string | undefined;
  maxHours: number | undefined;
  skip: string[];
  freeTokens: string[];
  date: string | undefined;
  log: string | undefined;
  runPods: RunPodsMode;
  worlds: WorldsMode;
} {
  let roster: string | undefined;
  let dryRun = false;
  let loop = false;
  let resumeRoster = false;
  let until: string | undefined;
  let maxHours: number | undefined;
  let log: string | undefined;
  let date: string | undefined;
  let runPods: RunPodsMode = "off";
  let worlds: WorldsMode = "off";
  const skip: string[] = [];
  const freeTokens: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    switch (a) {
      case "--dry-run":
        dryRun = true;
        break;
      case "--run-pods":
        runPods = parseRunPodsMode(argv[++i], "--run-pods");
        break;
      case "--worlds":
        worlds = parseWorldsMode(argv[++i], "--worlds");
        break;
      case "--loop":
        loop = true;
        break;
      case "--resume-roster":
        resumeRoster = true;
        break;
      case "--until":
        until = argv[++i];
        break;
      case "--max-hours":
        maxHours = Number(argv[++i]);
        break;
      case "--skip":
        {
          const v = argv[++i];
          if (v !== undefined) skip.push(v);
        }
        break;
      case "--date":
        date = argv[++i];
        break;
      case "--free-tokens":
        {
          const v = argv[++i];
          if (v !== undefined) freeTokens.push(...v.split(",").filter((t) => t.length > 0));
        }
        break;
      case "--log":
        log = argv[++i];
        break;
      case "-h":
      case "--help":
        usage();
        process.exit(0);
        break;
      default:
        if (a.startsWith("--")) {
          console.error(`run-roster: unknown flag ${a}`);
          usage();
          process.exit(2);
        }
        roster = a;
    }
  }
  return { roster, dryRun, loop, resumeRoster, until, maxHours, skip, freeTokens, date, log, runPods, worlds };
}

function usage(): void {
  console.error(
    [
      "usage: infra/run-roster.sh <roster.json> [flags]",
      "",
      "  --until HH:MM        stop launching after this local time (tomorrow if already past)",
      "  --max-hours N        stop launching after N hours from now",
      "  --skip <model-id>    omit a model from the roster (repeatable)",
      "  --free-tokens a,b    DELETE /session for these run ids (or literal tokens) before",
      "                       starting; a run id is resolved to its stored token —",
      "                       a hand-started paused run still holds the shared game account",
      "  --loop               when the roster is exhausted, start over (cycle 2+ run ids get a",
      "                       -cN suffix so each pass is its own run). With no --until/--max-hours",
      "                       it loops until stopped — that is the fleet-service shape (see docs/RUNBOOK.md)",
      "  --resume-roster      continue a partially completed roster",
      "  --date YYYYMMDD      the stamp in derived run ids and the log name. Defaults to today —",
      "                       pass the ORIGINAL date when resuming a roster after midnight, or the",
      "                       derived run ids change and every model relaunches from scratch",
      "  --dry-run            print the plan and the exact argv per episode; launch nothing",
      "  --log <path>         roster JSONL (default data/runs/roster-<YYYYMMDD>.jsonl)",
      "  --run-pods off|probes  the fleet setting policy.runPods as the supervisor read it: with",
      "                       `probes`, on the cluster, an entry carrying `launch` runs as its own pod",
      "                       (docs/RUNBOOK.md, \"Run pods\"). Default off: every episode is a child process",
      "  --worlds off|evals   the fleet setting policy.worlds as the supervisor read it: with `evals`,",
      "                       on the cluster, a fresh e90, e360 or probing attempt plays on a world of",
      "                       its own (docs/RUNBOOK.md, \"Worlds\"). A resume goes back to its run's world",
      "",
      `  backoff: a spec that defers (pool saturated) cools for ${DEFER_LADDER} on`,
      `           consecutive defers, then is TAINTED — dropped from the rotation for the rest of`,
      `           this process — on defer ${DEFER_TAINT_AFTER}. A mid-episode pause is retried in place first`,
      `           (${RESUME_LADDER}). A successful episode clears the count.`,
      `  defer state is persisted next to --log as <log>.defer.json and reloaded under`,
      `  --resume-roster, so a supervisor restart does not reset a ${DEFER_LADDER.split("/").pop()} backoff to ${DEFER_LADDER.split("/")[0]}.`,
    ].join("\n"),
  );
}

// ------------------------------------------------------------- derivation

export function slug(model: string): string {
  const tail = model.split("/").pop() ?? model;
  return tail
    .replace(/:free$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/** `0` is the argv-expressible spelling of "disabled"; `null` is the internal one. */
function normalizeMs(v: number | null | undefined): number | null | undefined {
  return v === 0 ? null : v;
}

function dateStamp(d: Date = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

export function resolve(specs: RosterSpec[], stamp: string): Resolved[] {
  const out: Resolved[] = [];
  for (const s of specs) {
    if (typeof s.model !== "string" || s.model.length === 0) {
      throw new Error(`roster entry without a model: ${JSON.stringify(s)}`);
    }
    const driver: string = s.driver ?? DEFAULT_DRIVER;
    if (!isRosterDriver(driver)) {
      throw new Error(`roster entry ${s.model}: unknown driver ${String(s.driver)} (${ROSTER_DRIVERS.join(" | ")})`);
    }
    const entry = entryOf(driver);
    const parsedWatchdogs = watchdogOverrideSchema.safeParse(s.watchdogs ?? {});
    if (!parsedWatchdogs.success) {
      throw new Error(`roster entry ${s.model}: watchdogs — ${parsedWatchdogs.error.message}`);
    }
    const watchdogs = parsedWatchdogs.data;
    if (s.objective !== undefined && (typeof s.objective !== "string" || s.objective.length === 0)) {
      throw new Error(`roster entry ${s.model}: objective must be a non-empty string`);
    }
    if (s.wikiCoords !== undefined && typeof s.wikiCoords !== "boolean") {
      throw new Error(`roster entry ${s.model}: wikiCoords must be a boolean`);
    }
    if (s.wiki !== undefined && typeof s.wiki !== "boolean") {
      throw new Error(`roster entry ${s.model}: wiki must be a boolean`);
    }
    // Refused, not silently won by either side: coordinates are a setting of
    // the reference surface, so asking for them from a run that has none is a
    // config that cannot mean what it says (the runner refuses it too).
    if (s.wiki === false && s.wikiCoords === true) {
      throw new Error(`roster entry ${s.model}: wikiCoords needs the reference wiki, and this entry has wiki: false`);
    }
    // Canonicalised here too, for a hand-written roster that never went
    // through `parseFleet`; refused off the CLI harnesses, never ignored.
    let compactWindow: string | undefined;
    if (s.compactWindow !== undefined) {
      if (!driverHasCompactWindow(driver)) {
        throw new Error(`roster entry ${s.model}: ${compactWindowDriverRefusal(driver)}`);
      }
      try {
        compactWindow = parseEntryCompactWindow(s.compactWindow, driver);
      } catch (err) {
        throw new Error(`roster entry ${s.model}: ${(err as Error).message}`);
      }
    }
    if (s.placedOn !== undefined && !isTokenEnvName(s.placedOn.env)) {
      // A NAME, never a secret: the value would end up in argv, and argv is
      // visible in `ps` to anything sharing the container.
      throw new Error(`roster entry ${s.model}: placedOn.env must be an environment variable name, not a secret`);
    }
    const apiBase = s.apiBase ?? DEFAULT_API_BASE;
    if (s.routing !== undefined) {
      // Refused, not ignored. A routing block on a Cerebras, LM Studio,
      // OpenCode Zen or CLI entry would be config that does nothing, and an
      // operator who wrote one believed the run was pinned.
      if (!entry.routing || !isOpenRouterBase(apiBase)) {
        throw new Error(
          `roster entry ${s.model}: routing is an OpenRouter setting — this entry runs on ${entry.routing ? apiBase : `the ${driver} CLI`}, which is single-backend or (OpenCode Go) routed by its provider`,
        );
      }
    }
    // A hand-written roster never went through `parseFleet`: the same refusal.
    const servingWhy = servingRefusal({ ...s, apiBase });
    if (servingWhy !== null) throw new Error(`roster entry ${s.model}: ${servingWhy}`);
    const campaignFile = s.campaignFile === undefined ? undefined : parseCampaignFile(s.campaignFile, `roster entry ${s.model}: campaignFile`);
    if (s.seed !== undefined) {
      const ref = parseSeedRef(s.seed);
      if (!ref.ok) throw new Error(`roster entry ${s.model}: seed: ${ref.reason}`);
      if (campaignFile === undefined || !armTakesModule(campaignFile.arm)) throw new Error(`roster entry ${s.model}: seed names a module, and only an arm that takes an assigned module runs one`);
    }
    out.push({
      model: s.model,
      driver,
      account: s.account,
      effort: s.effort,
      compactWindow,
      apiBase,
      // An endpoint's key is its credential's when the fleet placed it on one.
      apiKeyEnv: (entry.endpoint ? s.placedOn?.env : undefined) ?? s.apiKeyEnv ?? DEFAULT_API_KEY_ENV,
      // Normalised here too: a hand-written roster passed straight to
      // `run-roster.ts` never went through `parseFleet`, and the shorthands
      // must mean the same thing on both paths.
      routing: s.routing === undefined ? undefined : parseRouting(s.routing, `roster entry ${s.model}`),
      serving: s.serving === undefined ? undefined : parseServing(s.serving, `roster entry ${s.model}`),
      servingLabels: s.servingLabels === undefined ? undefined : parseServingLabels(s.servingLabels, `roster entry ${s.model}`),
      // A subscription driver's bill is the subscription, so only openai records one.
      billing: entry.endpoint ? s.billing : undefined,
      placedOn: s.placedOn,
      // Effort is part of the run's identity, so it is part of the derived id:
      // opus at low and opus at high are two rows in the matrix, and a shared
      // run id would make them one run appended to twice.
      runId:
        s.runId ??
        `roster-${slug(s.model)}${s.effort !== undefined ? `-${slug(s.effort)}` : ""}${stampedCompactWindow(compactWindow) !== undefined ? `-${slug(stampedCompactWindow(compactWindow)!)}` : ""}-${stamp}`,
      // A level episode's start is its id's, whatever the entry says
      // (operator, 2026-11-15); the entry's applies only where no episode fixes one.
      race: episodeStart(s.episode)?.race ?? s.race ?? 1,
      class: episodeStart(s.episode)?.class ?? s.class ?? 2,
      chooseStart: s.chooseStart === true && s.episode === "freeplay" && s.campaignFile === undefined,
      startFrom:
        s.campaignFile !== undefined ? "file" : episodeStart(s.episode) !== undefined ? "episode" : s.race !== undefined || s.class !== undefined ? "entry" : "default",
      startIgnored: s.campaignFile !== undefined ? undefined : ignoredStart(s, s.episode),
      // Precedence, fixed and tested: `watchdogs.episodeMs` wins over the
      // entry's own `episodeMs`, which wins over the roster default. They are
      // the same threshold under two names, and only the watchdog spelling can
      // say `null` (no wall clock at all).
      episodeMs:
        watchdogs.episodeMs !== undefined
          ? normalizeMs(watchdogs.episodeMs) ?? null
          : s.episodeMs ?? DEFAULT_EPISODE_MS,
      objective: s.objective,
      watchdogs,
      maxToolCalls: s.maxToolCalls,
      wikiCoords: s.wikiCoords === true,
      wiki: s.wiki !== false,
      extra: s.extra === true,
      episode: s.episode,
      campaignFile,
      ref: s.ref,
      seed: s.seed,
      resumeOnPause: s.resumeOnPause ?? resumesOnPause(s.episode),
      continueFrom: s.continueFrom,
      keepCharacters: s.keepCharacters ?? [],
      continueDropped: s.continueDropped,
      launch: s.launch === undefined ? undefined : parseLaunchSpec(s.launch, `roster entry ${s.model}`),
      party: s.party === undefined ? undefined : partyStampOf(s, `roster entry ${s.model}`),
    });
  }
  return out;
}

/**
 * A party entry's stamp, checked against its campaign file: the file names
 * this member of this party, under this run id and account. The roster file
 * is a boundary, and an entry that disagrees with its own file would launch
 * a member as somebody else.
 */
function partyStampOf(s: RosterSpec, where: string): PartyStamp {
  const p = s.party!;
  const launch = s.campaignFile?.party;
  if (launch === undefined) throw new Error(`${where}: a party member launches from a campaign file that names its party`);
  if (launch.id !== p.id || launch.member !== p.member) throw new Error(`${where}: its party stamp (${p.id} ${p.member}) is not its campaign file's (${launch.id} ${launch.member})`);
  const me = launch.members.find((m) => m.member === p.member);
  if (me === undefined || (s.runId !== undefined && me.runId !== s.runId) || (s.account !== undefined && me.account.toUpperCase() !== s.account.toUpperCase())) {
    throw new Error(`${where}: member ${p.member}'s run id or account is not the one its campaign file names`);
  }
  if (launch.members.length !== p.size) throw new Error(`${where}: a party of ${p.size} whose campaign file names ${launch.members.length}`);
  return { id: p.id, member: p.member, role: p.role, size: p.size };
}

/** The character a staged member is launched on: its own record in the party's campaign file. */
export function partyCharacterOf(spec: Pick<Resolved, "campaignFile">): string | undefined {
  // A solo staged start's character is its launch half's.
  if (spec.campaignFile?.solo !== undefined) return spec.campaignFile.solo.character;
  const launch = spec.campaignFile?.party;
  return launch?.members.find((m) => m.member === launch.member)?.character;
}

/**
 * The api-base/api-key-env pair is meaningless to the claude-code and codex
 * drivers (each authenticates through its CLI's own login), so those entries
 * get neither flag. Everything else is driver-independent.
 */
/**
 * The watchdog overrides that cannot ride their own flag: everything but
 * `episodeMs` (which has `--episode-ms`), plus `episodeMs: null` when the wall
 * clock is disabled. Undefined when there is nothing to say.
 */
export function watchdogsJson(spec: Resolved): string | undefined {
  const out: WatchdogOverride = {};
  if (spec.watchdogs.idleMs !== undefined) out.idleMs = normalizeMs(spec.watchdogs.idleMs) ?? null;
  if (spec.watchdogs.noXpMs !== undefined) out.noXpMs = normalizeMs(spec.watchdogs.noXpMs) ?? null;
  if (spec.watchdogs.maxSandboxRestarts !== undefined) {
    out.maxSandboxRestarts = spec.watchdogs.maxSandboxRestarts;
  }
  if (spec.episodeMs === null) out.episodeMs = null;
  return Object.keys(out).length === 0 ? undefined : JSON.stringify(out);
}

/**
 * The runtime leash: the limit and watchdog flags `run.ts` accepts as EXPLICIT
 * overrides, on a fresh launch and on a resume alike.
 *
 * A resume takes its identity from the stored meta.json, but not its leash. The
 * runner reloads the stored config and only replaces a watchdog when the flag
 * is present, so a run stored under an older policy comes back under the older
 * policy's clock: a freeplay run created before the six-hour cap was removed
 * kept `episodeMs: 21600000` through every automatic resume, and the absence of
 * `--episode-ms` said nothing — only `--watchdogs-json {"episodeMs":null}`
 * migrates it. One helper for both paths, so the two can never drift again.
 */
function leashArgv(spec: Resolved): string[] {
  const argv: string[] = [];
  // 0 is the argv spelling of "no ceiling": a flag value cannot be null, and
  // run.ts normalises the sentinel back to null the moment it reads it.
  if (spec.maxToolCalls !== undefined) {
    argv.push("--max-tool-calls", spec.maxToolCalls === null ? "0" : String(spec.maxToolCalls));
  }
  // The wall clock keeps its own flag when it is a number (that is what every
  // existing job emits); a disabled one can only travel in the JSON.
  if (spec.episodeMs !== null) argv.push("--episode-ms", String(spec.episodeMs));
  const watchdogs = watchdogsJson(spec);
  if (watchdogs !== undefined) argv.push("--watchdogs-json", watchdogs);
  return argv;
}

/**
 * Where a probe's campaign file lives, as the runner is told it: relative to
 * the repository root every launch path runs from (the roster's cwd, the
 * runner container's and a run pod's workdir), so one spelling serves them all.
 */
export function campaignFilePath(runId: string): string {
  return join(RUNS_DIR, runId, CAMPAIGN_FILE);
}

export function episodeArgv(spec: Resolved, resume: boolean, opts: { container?: boolean } = {}): string[] {
  // Everything after the launcher is identical: run-episode.sh passes its
  // unknown flags through to `bun runner/src/run.ts` verbatim, so the two heads
  // are interchangeable and only one of them needs docker.
  const head = opts.container === true ? ["bun", RUNNER_ENTRY] : [EPISODE_SH];
  return [...head, ...episodeFlags(spec, resume)];
}

/**
 * run.ts's own flags, with no launcher head: what a run pod's container is
 * given as `args` after its command (infra/run-pod.ts), and the tail of every
 * child-process argv above. Every flag here is one `run.ts` reads
 * (`runner/src/run-flags.ts`, `SUPERVISOR_FLAGS`), and `run-argv.test.ts`
 * runs every lane's output through the runner's own parser.
 */
/**
 * An entry's own start (`race`, `class`, `chooseStart`) that a launch of this
 * episode does not use, said in one phrase, or undefined when there is none
 * or it applies. The keys are a freeplay start (operator, 2026-11-15): a
 * level episode's start is its id's. A launch from a campaign file (a probe,
 * a task episode) is not asked: its start is the file's, and the spec no
 * longer holds the entry's. Pure; the dry run says it.
 */
export function ignoredStart(entry: Pick<RosterSpec, "race" | "class" | "chooseStart">, episode: string | undefined): string | undefined {
  const own =
    entry.chooseStart === true
      ? "chooseStart"
      : entry.race !== undefined || entry.class !== undefined
        ? [entry.race !== undefined ? `race ${entry.race}` : null, entry.class !== undefined ? `class ${entry.class}` : null].filter((x) => x !== null).join(", ")
        : undefined;
  if (own === undefined) return undefined;
  const fixed = episodeStart(episode);
  if (fixed !== undefined) {
    // The episode's own start, restated, is no start ignored.
    if (entry.chooseStart !== true && (entry.race ?? fixed.race) === fixed.race && (entry.class ?? fixed.class) === fixed.class) return undefined;
    return `the entry's ${own} is ignored: ${episode} fixes race ${fixed.race}, class ${fixed.class}`;
  }
  if (entry.chooseStart === true && episode !== "freeplay") return `the entry's chooseStart is ignored: only a freeplay run lets the model choose`;
  return undefined;
}

/** The dry run's start phrase for one spec: what the run starts as, from where, and what of the entry's it ignores. */
function startLine(s: Pick<Resolved, "race" | "class" | "chooseStart" | "startFrom" | "startIgnored" | "episode">): string {
  const what = s.chooseStart
    ? "race and class chosen by the model at createSession (the entry's chooseStart)"
    : `race ${s.race}, class ${s.class} fixed by ${
        s.startFrom === "episode" ? `the episode (${s.episode})` : s.startFrom === "file" ? "its campaign file" : s.startFrom === "entry" ? "the entry" : "default"
      }`;
  return s.startIgnored === undefined ? what : `${what} — ${s.startIgnored}`;
}

export function episodeFlags(spec: Resolved, resume: boolean): string[] {
  // Identity — driver, model, account, effort, compactWindow, objective, wiki, race/class,
  // episode, the campaign file — is the resumed run's own and is never restated;
  // nor are an arm's args, which the run stored with the rest of its config.
  if (resume) return ["--resume", spec.runId, ...leashArgv(spec)];
  const argv = ["--driver", spec.driver, "--model", spec.model, "--run-id", spec.runId];
  if (entryOf(spec.driver).endpoint) {
    argv.push("--api-base", spec.apiBase, "--api-key-env", spec.apiKeyEnv);
    // Only when the entry stated one: the runner derives the same default from
    // the model slug, so an unstated routing produces the argv it always did
    // and every pinned roster.test expectation stays what it was.
    // A routing block on a CLI that reaches an endpoint was refused at parse.
    if (spec.routing !== undefined && entryOf(spec.driver).routing) argv.push("--routing-json", JSON.stringify(spec.routing));
    // Only when the entry stated one, so every other argv is unchanged.
    if (spec.billing !== undefined) argv.push("--billing", spec.billing);
    if (spec.serving !== undefined) argv.push("--serving-json", JSON.stringify(spec.serving));
    if (spec.servingLabels !== undefined) argv.push("--serving-labels-json", JSON.stringify(spec.servingLabels));
  }
  // The credential the fleet placed the run on: its id, which the run
  // records; for a CLI driver the variable its CLI reads (an endpoint's is
  // `--api-key-env` above); its usage thresholds when it has a usage budget.
  if (spec.placedOn !== undefined) {
    argv.push("--credential", spec.placedOn.id);
    if (entryOf(spec.driver).credential !== undefined) argv.push("--credential-env", spec.placedOn.env);
    if (spec.placedOn.usageMaxPct !== undefined) argv.push("--usage-max-pct", `${spec.placedOn.usageMaxPct.scored},${spec.placedOn.usageMaxPct.freeplay}`);
  }
  if (spec.account !== undefined) argv.push("--account", spec.account);
  if (spec.effort !== undefined) argv.push("--effort", spec.effort);
  // Only when the entry stated one, `auto` included where its driver defaults
  // another; an entry that states none passes nothing and the runner fills in
  // the driver's default (`launchCompactWindow`).
  if (spec.compactWindow !== undefined) argv.push("--compact-window", spec.compactWindow);
  // A freeplay character's lineage and the other refs' characters on this
  // account: launch inputs, so a fresh launch only (a resume keeps the stored
  // identity and the account's hygiene does not run).
  if (spec.continueFrom !== undefined) argv.push("--continue-from", spec.continueFrom);
  if (spec.keepCharacters.length > 0) argv.push("--keep-characters", spec.keepCharacters.join(","));
  if (spec.continueDropped !== undefined) {
    argv.push("--continue-dropped", spec.continueDropped.runId, "--continue-dropped-reason", spec.continueDropped.reason);
  }
  // A probe's campaign file names its whole shape: the runner reads it and
  // refuses every flag that would set part of it (objective, race/class, wiki,
  // leash). So a probe's argv is its identity, then the arm's own args — after
  // the supervisor's, opaque here, and checked against the reserved flags when
  // the definition was published.
  if (spec.campaignFile !== undefined) {
    // A task episode's file is its id's (`task-episodes.ts`); every other is a probe's.
    argv.push("--episode", spec.campaignFile.episode ?? "probing", "--campaign-file", campaignFilePath(spec.runId));
    if (spec.ref !== undefined) argv.push("--ref", spec.ref);
    // A party member runs on the character the stager made for it, named in
    // its campaign file; every other probe's argv is what it was.
    const character = partyCharacterOf(spec);
    if (character !== undefined) argv.push("--character", character);
    // An arm that takes an assigned module: the square's module, written beside the run as seed.json.
    return [...argv, ...(spec.campaignFile.arm.args ?? []), ...(spec.seed !== undefined ? ["--seed", spec.seed] : [])];
  }
  if (spec.objective !== undefined) argv.push("--objective", spec.objective);
  // Explicit value rather than a bare flag, so the runner's argv parser never
  // has to guess whether the next token is this flag's value.
  if (spec.wikiCoords) argv.push("--wiki-coords", "true");
  // Only when the wiki is withheld: the runner defaults it on, so every argv a
  // pre-#61 roster produced is unchanged.
  if (!spec.wiki) argv.push("--wiki", "false");
  if (spec.extra) argv.push("--extra", "true");
  // The tier id rides its own flag (a string, never interpreted here).
  if (spec.episode !== undefined) argv.push("--episode", spec.episode);
  // Race and class only: the name is the model's, and the runner records it.
  // On a freeplay entry that lets the model choose, not even those.
  if (spec.chooseStart) argv.push("--choose-start", "true");
  else argv.push("--race", String(spec.race), "--class", String(spec.class));
  return [...argv, ...leashArgv(spec)];
}

export type FreshPlan = { kind: "launch" } | { kind: "skip"; reason: string };

/**
 * Whether a spec that is NOT resuming may be launched onto its projected run
 * id. The id is a projection off the run facts the fleet can see, so a run
 * directory that yields no fact (unparseable meta.json or run.sqlite, or a
 * directory moved by hand) is invisible to the counter and the next launch
 * projects the id that is already there. The runner refuses that outright
 * (`assertRunDirFree`), so launching anyway would only turn a collision into a
 * crashed child the supervisor has to interpret.
 *
 * Gated on the DIRECTORY, not on the run row: the row being unreadable is
 * exactly the case this exists for. The spec stays in the rotation — cycle 1
 * is skipped with a reason in the log, and `freeCycle` hands it a clean `-cN`
 * on the next cycle.
 */
export function planFreshLaunch(opts: { runId: string; dirExists: boolean; resumeRoster: boolean }): FreshPlan {
  if (!opts.dirExists) return { kind: "launch" };
  return {
    kind: "skip",
    reason:
      `${opts.runId} is already a run directory on disk` +
      (opts.resumeRoster
        ? ", but it yielded no readable run row (unparseable meta.json or run.sqlite)"
        : ", and this is not --resume-roster") +
      "; not launching a second run onto the same id (the runner refuses to open it)",
  };
}

/** A cycle-2+ copy of a spec: same identity, its own run id. */
export function forCycle(spec: Resolved, cycle: number): Resolved {
  return cycle <= 1 ? spec : { ...spec, runId: `${spec.runId}-c${cycle}` };
}

/**
 * Cycle numbering restarts at 1 with the roster process, so a relaunch after a
 * ctrl-C would hand cycle 2 the run id an earlier process already used —
 * appending to its trajectory and overwriting the row classify() reads. Skip
 * forward past any cycle id that already exists on disk.
 */
function freeCycle(specs: Resolved[], cycle: number): number {
  for (let c = cycle; c < cycle + 100; c++) {
    if (specs.every((s) => !existsSync(runDir(forCycle(s, c).runId)))) return c;
  }
  return cycle;
}

// ------------------------------------------------------------- defer backoff
//
// Why a per-spec backoff instead of dropping deferred specs onto the retry
// queue: the retry queue at the end of main() is only reachable in NON-loop
// runs — under `--loop` the main cycle loop exits only on stop or deadline, and
// both disable the retry loop. So an overnight `--loop` fleet has to back a
// rate-limited model off *within* the rotation, or it either never retries
// (dropped) or hammers the saturated provider (relaunched fresh every cycle
// with no gap — the observed mimo-v2.5-free failure: 3 launches/min, all 429).
//
// A deferred spec therefore stays in the rotation but carries a `notBefore`:
// cycles before it are skipped with no launch and no session churn; the first
// cycle after it *resumes the same run id* rather than spawning a fresh L1
// `-cN`. Backoff escalates through DEFER_BACKOFF_MS on consecutive defers and
// is cleared the moment the spec finishes (`done`). After the whole ladder is
// spent the spec is TAINTED: dropped from the rotation for the rest of this
// process, because a pool that has refused for 6h is not coming back today.

export interface DeferEntry {
  /** The run id that actually paused — resume targets this, never a new -cN. */
  runId: string;
  /** now + backoff; cycles before this skip the spec without launching. */
  notBefore: number;
  /** Consecutive defers, indexes DEFER_BACKOFF_MS (clamped to the last step). */
  defers: number;
  /** The pause reason carried for the log and operator lines. */
  reason: string;
  /**
   * Out of rungs: the spec is removed from the rotation for the rest of this
   * roster process. `notBefore` is meaningless once this is set (and must not
   * be Infinity — JSON round-trips that to null), so every read gates on this
   * flag first.
   */
  tainted?: boolean;
  /**
   * `notBefore` is the provider's own stated reset, not a rung (`resetDefer`):
   * the spec waits for it once, the defer count is left as it was, and the
   * non-loop retry queue leaves it to the supervisor.
   */
  reset?: boolean;
}

export type AttemptPlan =
  | { kind: "skip"; until: number; reason: string }
  | { kind: "resume"; runId: string; reason: string }
  | { kind: "tainted"; reason: string; defers: number }
  | { kind: "fresh" };

/** Escalating backoff for the Nth consecutive defer (1-based), clamped. */
export function backoffMs(defers: number): number {
  const i = Math.min(Math.max(defers, 1) - 1, DEFER_BACKOFF_MS.length - 1);
  return DEFER_BACKOFF_MS[i]!;
}

/**
 * True once a spec has deferred more times than there are rungs — i.e. it sat
 * out the whole ladder up to 6h and still could not get a turn on the board.
 * At that point relaunching is pure noise: the pool is not coming back today.
 */
export function isTainted(defers: number): boolean {
  return defers > DEFER_BACKOFF_MS.length;
}

/** Human-readable rungs for --help and the dry-run plan ("1m/3m/.../6h"). */
function ladder(rungs: readonly number[]): string {
  return rungs
    .map((m) => (m >= 60 * 60_000 ? `${m / (60 * 60_000)}h` : `${m / 60_000}m`))
    .join("/");
}

export const DEFER_LADDER = ladder(DEFER_BACKOFF_MS);
export const RESUME_LADDER = ladder(RESUME_BACKOFF_MS);
const DEFER_TAINT_AFTER = DEFER_BACKOFF_MS.length + 1;

/**
 * What a loop cycle should do with one spec, given its defer state.
 *
 *  - no entry            -> `fresh` (a healthy spec; the caller applies forCycle
 *                           for its own -cN burn sample, preserving loop semantics)
 *  - tainted entry        -> `tainted` (never launch again this process)
 *  - entry, still cooling -> `skip` (do not launch; this is what kills hammering,
 *                           and it is per-spec so a rotation-mate failing in seconds
 *                           cannot drag this spec back into a fast relaunch)
 *  - entry, cooled off    -> `resume` the *stored* run id in place
 */
export function planAttempt(entry: DeferEntry | undefined, now: number): AttemptPlan {
  if (entry === undefined) return { kind: "fresh" };
  if (entry.tainted === true) return { kind: "tainted", reason: entry.reason, defers: entry.defers };
  if (now < entry.notBefore) return { kind: "skip", until: entry.notBefore, reason: entry.reason };
  return { kind: "resume", runId: entry.runId, reason: entry.reason };
}

export type CyclePlan = AttemptPlan | { kind: "already-done" };

/**
 * planAttempt plus the one thing that is cycle-dependent: a spec whose cycle-1
 * run was already terminated when --resume-roster started. That is a statement
 * about cycle 1 only — the spec stays in the rotation and cycle 2+ launches it
 * fresh under a -cN id. Dropping it instead is what idled the jobs.
 */
export function planCycle(
  entry: DeferEntry | undefined,
  doneCycle1: boolean,
  cycle: number,
  now: number,
): CyclePlan {
  if (cycle === 1 && doneCycle1) return { kind: "already-done" };
  return planAttempt(entry, now);
}

/**
 * Record one defer against a spec's existing state and return the new entry.
 * Pure so the ladder and the taint threshold are testable without a live run.
 */
export function nextDefer(
  prev: DeferEntry | undefined,
  now: number,
  runId: string,
  reason: string,
): DeferEntry {
  const defers = (prev?.defers ?? 0) + 1;
  if (isTainted(defers)) return { runId, notBefore: now, defers, reason, tainted: true };
  return { runId, notBefore: now + backoffMs(defers), defers, reason };
}

/**
 * Hold a spec until the reset its provider stated (the pause mark's
 * `notBefore`, adapter.ts). Not a defer: the count is carried over unchanged,
 * because a refusal the provider announced says nothing the ladder measures,
 * and every attempt before the reset would only be refused again. Pure, like
 * `nextDefer`.
 */
export function resetDefer(prev: DeferEntry | undefined, until: number, runId: string, reason: string): DeferEntry {
  return { runId, notBefore: until, defers: prev?.defers ?? 0, reason, reset: true };
}

/**
 * The non-loop retry queue: the deferred map, materialised, each spec resumed
 * on the run id that paused. A tainted spec is not in it, and neither is one
 * waiting for its provider's stated reset: a retry ten minutes on would be
 * refused again and add a pause to the run's streak, so the process exits
 * and the supervisor resumes the run at the reset.
 */
export function retryQueueOf(roster: readonly Attempt[], deferred: ReadonlyMap<string, DeferEntry>): Attempt[] {
  const queue: Attempt[] = [];
  for (const a of roster) {
    const entry = deferred.get(a.spec.runId);
    if (entry === undefined || entry.tainted === true || entry.reset === true) continue;
    queue.push({ spec: { ...a.spec, runId: entry.runId }, resume: true });
  }
  return queue;
}

// ------------------------------------------------------------ defer sidecar
//
// Defer state has to outlive the process: a supervisor restart or a config
// edit respawns the job, and without this a spec sitting on a 6h backoff would
// come back as `fresh` and start hammering again from rung 1. The sidecar sits
// next to the roster's --log jsonl and is keyed on the SPEC's stable cycle-1
// run id — NOT on DeferEntry.runId, which may be a -cN from a mid-loop defer.

export function deferSidecarPath(log: string): string {
  return `${log}.defer.json`;
}

// ------------------------------------------------------------- drain marker
//
// The supervisor drains a job by SIGTERMing its roster once no episode is in
// flight, and it looks once a tick. A roster launches its next episode within
// milliseconds of the last one ending, so a multi-episode job almost never
// showed the supervisor a boundary, and a drained `repeat: 3` ran all three.
// The marker says the drain where the roster can see it: the supervisor writes
// `<log>.drain` when it drains the job and removes it on an undrain or a
// respawn, and the roster reads it before every launch. The SIGTERM path is
// unchanged and still covers the roster's naps and account waits.

export function drainMarkerPath(log: string): string {
  return `${log}.drain`;
}

/** Whether the job this roster's `--log` belongs to is being drained. */
export function drainRequested(log: string): boolean {
  return log !== "" && existsSync(drainMarkerPath(log));
}

export function serializeDefers(map: Map<string, DeferEntry>): string {
  return JSON.stringify({ version: 1, entries: Object.fromEntries(map) }, null, 2);
}

/** Tolerant by design: a truncated or foreign sidecar means "no state", never a crash. */
export function parseDefers(text: string): Map<string, DeferEntry> {
  const out = new Map<string, DeferEntry>();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return out;
  }
  const entries = (raw as { entries?: unknown } | null)?.entries;
  if (entries === null || typeof entries !== "object") return out;
  for (const [key, v] of Object.entries(entries as Record<string, unknown>)) {
    const e = v as Partial<DeferEntry>;
    if (typeof e?.runId !== "string" || typeof e.defers !== "number") continue;
    out.set(key, {
      runId: e.runId,
      notBefore: typeof e.notBefore === "number" ? e.notBefore : 0,
      defers: e.defers,
      reason: typeof e.reason === "string" ? e.reason : "unknown",
      ...(e.tainted === true ? { tainted: true } : {}),
      ...(e.reset === true ? { reset: true } : {}),
    });
  }
  return out;
}

function loadDefers(log: string): Map<string, DeferEntry> {
  const path = deferSidecarPath(log);
  if (!existsSync(path)) return new Map();
  try {
    return parseDefers(readFileSync(path, "utf8"));
  } catch {
    return new Map();
  }
}

/** Written via tmp+rename: `--status` may read this while a job is writing it. */
function saveDefers(log: string, map: Map<string, DeferEntry>, dryRun: boolean): void {
  if (dryRun || log === "") return;
  const path = deferSidecarPath(log);
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, serializeDefers(map));
    renameSync(tmp, path);
  } catch (e) {
    say(`warning: could not write defer sidecar ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// -------------------------------------------------------------- cycle gap
//
// Three distinct reasons a cycle can end, and they want different waits.

export type GapPlan =
  | { kind: "gap"; ms: number; why: string }
  | { kind: "cooling"; ms: number; why: string }
  | { kind: "none"; why: string };

/**
 * `launched` episodes ran this cycle; `cooling` specs were held on a backoff
 * with the earliest due at `earliest`. Nothing launched AND nothing cooling
 * means the cycle was a no-op (every entry already terminated under
 * --resume-roster, or tainted out) — sleeping 10m there just wastes the night,
 * and the old code printed "all models backing off", which was a lie.
 */
export function planGap(
  launched: number,
  cooling: number,
  earliest: number | undefined,
  now: number,
  nextCycle: number,
): GapPlan {
  if (launched > 0) return { kind: "gap", ms: CYCLE_GAP_MS, why: `gap before cycle ${nextCycle}` };
  if (cooling > 0 && earliest !== undefined) {
    return {
      kind: "cooling",
      ms: Math.max(0, earliest - now),
      why: `all remaining models backing off before cycle ${nextCycle}`,
    };
  }
  return { kind: "none", why: `nothing launched and nothing cooling — starting cycle ${nextCycle} immediately` };
}

// ------------------------------------------------------------------- run state

interface RunRow {
  termination_reason: string | null;
  termination_detail: string | null;
  pause_reason: string | null;
}

/**
 * A run's directory. The archive is a fallback, not a second home: the runner
 * archives a run that terminated without a single model response, and the
 * roster's own post-episode reads (the termination row, the level, the turn
 * count) happen after the child has exited — so they have to look where the
 * run actually is, or a launch that did not happen would read as one that
 * left no database at all.
 */
function runDir(runId: string): string {
  const live = join(REPO_ROOT, RUNS_DIR, runId);
  if (existsSync(live)) return live;
  const archived = join(REPO_ROOT, RUNS_DIR, ARCHIVE_DIR, runId);
  return existsSync(archived) ? archived : live;
}

/** The run's row (`runner/src/run-reader.ts`): meta.json's on a v1 run, run.sqlite's on a 0.5 one. */
function readRunRow(runId: string): RunRow | undefined {
  return rowOf(runDir(runId), runId);
}

/** `readRunRow` for a run directory. */
function rowOf(dir: string, runId: string): RunRow | undefined {
  const row = readRecordedRunRow(dir, runId);
  if (row === null) return undefined;
  const s = (v: unknown): string | null => (typeof v === "string" ? v : null);
  return { termination_reason: s(row["termination_reason"]), termination_detail: s(row["termination_detail"]), pause_reason: s(row["pause_reason"]) };
}

/** The character a resumed run will actually use, per its stored meta.json. */
function metaCharacter(runId: string): string | undefined {
  const path = join(runDir(runId), "meta.json");
  if (!existsSync(path)) return undefined;
  try {
    const meta = JSON.parse(readFileSync(path, "utf8")) as { config?: { character?: string } };
    return meta.config?.character;
  } catch {
    return undefined;
  }
}

/** The provider's stated reset on the run's pause mark (meta.json `pause.notBefore`), when it carried one. */
function pauseResetOf(runId: string): number | undefined {
  const path = join(runDir(runId), "meta.json");
  if (!existsSync(path)) return undefined;
  try {
    const meta = JSON.parse(readFileSync(path, "utf8")) as { pause?: { notBefore?: unknown } };
    return typeof meta.pause?.notBefore === "number" ? meta.pause.notBefore : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The session token a run actually holds. Tokens used to equal the run id;
 * since token hardening they are random secrets, so the only
 * way to address a run's module session is to read the token back out of the
 * meta.json the runner persisted. The run-id fallback covers pre-hardening
 * runs, whose token *was* the run id.
 */
function tokenOfRun(runId: string): string {
  const path = join(runDir(runId), "meta.json");
  if (!existsSync(path)) return runId;
  try {
    const meta = JSON.parse(readFileSync(path, "utf8")) as { config?: { token?: string } };
    return meta.config?.token ?? runId;
  } catch {
    return runId;
  }
}

/**
 * The session tokens a run holds: a fan-out run's characters' (its roster
 * file, `runner/src/fanout-run.ts`; its config's own token names no
 * session), else its one token (`tokenOfRun`).
 */
function tokensOfRun(runId: string): string[] {
  try {
    const meta = JSON.parse(readFileSync(join(runDir(runId), "meta.json"), "utf8")) as { config?: { fanout?: unknown } };
    if (typeof meta.config?.fanout === "object" && meta.config.fanout !== null) return readRoster(runDir(runId)).map((e) => e.token);
  } catch {
    // no meta.json, or one that does not read: the run's own token, as before
  }
  return [tokenOfRun(runId)];
}

/** The highest level the run's samples reached (`run-reader.ts`): its trace's on a v1 run, its state rows' on a 0.5 one. */
function readLevel(runId: string): number | undefined {
  return bestLevelOf(runDir(runId), runId) ?? undefined;
}

function trajectoryOf(runId: string): string {
  return join(runDir(runId), "trajectory.jsonl");
}

/** A count that could not be taken, and why. Never a 0 standing in for "could not read". */
export interface Uncounted {
  unknown: string;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Where an attempt launched now starts writing: its trajectory's size, 0
 * before the file exists, and uncounted when the file is there but will not
 * stat.
 */
export function launchOffset(path: string): number | Uncounted {
  try {
    return statSync(path).size;
  } catch (e) {
    if ((e as { code?: unknown }).code === "ENOENT") return 0;
    return { unknown: `${path} would not stat: ${errText(e)}` };
  }
}

/**
 * Turns made by *this* attempt: the `response` records in the bytes the
 * trajectory gained past `from`, its size when the attempt launched
 * (`launchOffset`). A resumed run appends to the same trajectory, so a
 * whole-file count would read "one turn, twice" as a healthy two-turn run and
 * retry something that never got off the ground. Not available from sqlite at
 * all — the run table has no turn column.
 *
 * Counting from a byte is the same answer the old `ts >= launch` filter gave:
 * the file is append-only, every record is stamped as it is appended, and the
 * live-owner guard means nothing else writes it while the attempt runs. It
 * also means the earlier attempts' bytes are never read, so the count costs
 * what this attempt wrote and not what the whole run has. The old whole-file
 * read failed past ~2 GiB (Bun will not decode a string that long) and
 * answered 0, which is early saturation, so a long freeplay stream climbed the
 * defer ladder on every pause from then on.
 *
 * Uncounted, never 0, whenever the count cannot be taken: the offset was not
 * known, the file shrank below it or vanished (truncated or replaced, which an
 * append-only trajectory never is), or the read failed. `reads` is for tests.
 */
export function turnsSince(path: string, from: number | Uncounted, reads: ScanReads = {}): number | Uncounted {
  if (typeof from !== "number") return { unknown: `the size at launch is not known (${from.unknown})` };
  const now = launchOffset(path);
  if (typeof now !== "number") return now;
  if (now === from) return 0;
  if (now < from) return { unknown: `${path} is ${now} bytes, under the ${from} it had at launch (truncated, replaced or removed)` };
  const scanner = new RecordCountScanner(path, [MODEL_RESPONSE_RECORD], { from, ...reads });
  // `countOnce`: the runner has exited, so a final record with no newline is
  // whole and counts, as it did when the file was read as one string.
  const tally = scanner.countOnce();
  if (tally === null) return { unknown: `${path} past byte ${from} could not be read: ${errText(scanner.failure)}` };
  return tally.counts.get(MODEL_RESPONSE_RECORD) ?? 0;
}

/**
 * Whether a rate pause came too early in its attempt for an in-place retry to
 * be worth it, which sends the spec to the defer ladder instead. A count that
 * could not be taken is not early: deferring climbs a ladder that a long
 * stream's every later pause would climb again, while an in-place retry is
 * bounded by `RESUME_BACKOFF_MS` and then defers anyway.
 */
export function earlySaturation(turns: number | null): boolean {
  return turns !== null && turns < EARLY_TURN_THRESHOLD;
}

/** `turns` for a log line or a record's detail. */
function turnsText(turns: number | null): string {
  return turns === null ? "unknown" : String(turns);
}

// ------------------------------------------------------------- account guard

/**
 * The core allows one live session per game account, and the module answers
 * `account_in_use` to the second createSession. Two roster processes (the
 * two-wide pattern) or a hand-started run therefore have to stay off each
 * other's account.
 *
 * `freeSession` cannot be the answer here: it is keyed on the run's own stored
 * token, so it only ever frees the session of the very run the roster is about to launch
 * or resume — never someone else's. Freeing another run's session would kick a
 * *running* process out of the world. So the guard only reads, and waits.
 *
 * "Live" is inferred from the run's own files: no termination row and a write
 * in the last few minutes. A crashed run — no termination row, cold files — is
 * not live and is not waited on. Deliberately no process scan: the
 * only pattern available for one (`*run.ts*<runId>*`, as in signalInContainer)
 * is a substring match, and `roster-x-<date>` is a prefix of the loop's
 * `roster-x-<date>-c2`, so cycle 2 would see cycle 1 as forever alive.
 * The spec's own run id is always excluded — a `--resume` attempt would
 * otherwise refuse to launch the entry it is guarding, forever.
 */
function accountsOfRunDir(dir: string): string[] {
  const path = join(dir, "meta.json");
  if (!existsSync(path)) return [];
  try {
    const meta = JSON.parse(readFileSync(path, "utf8")) as { config?: { account?: unknown; fanout?: { accounts?: unknown } } };
    // A fan-out run holds every account of its grant, the first of which is
    // also its `account`; any other run holds the one.
    const fanout = meta.config?.fanout?.accounts;
    const all = [...(typeof meta.config?.account === "string" ? [meta.config.account] : []), ...(Array.isArray(fanout) ? fanout.filter((a): a is string => typeof a === "string") : [])];
    return [...new Set(all.map((a) => a.toUpperCase()))];
  } catch {
    return [];
  }
}

/**
 * Age of the most recently touched artefact of a run, whichever it is. The
 * heartbeat counts (runner/src/trajectory.ts, rewritten every 20s while
 * run.ts lives and removed on exit): a run waiting on a slow provider writes
 * neither its trajectory nor its database for longer than LIVE_TRAJECTORY_MS
 * and still holds its account. So does `image.json`, which the pod launcher
 * writes the moment a run pod's container starts — before run.ts has opened
 * anything — so a booting pod is live from its first second.
 */
function activityAgeMs(dir: string): number | undefined {
  let newest: number | undefined;
  // `run.sqlite-wal`: a 0.5 run's database writes land there until a
  // checkpoint; a v1 run's session writer rewrites `live.json` on every tick.
  // A fan-out run's characters each rewrite their own `sessions/<Character>/live.json`.
  let characters: string[] = [];
  try {
    characters = readdirSync(join(dir, "sessions")).map((c) => join("sessions", c, "live.json"));
  } catch {
    // not a fan-out run, or none logged in yet
  }
  for (const name of ["trajectory.jsonl", "run.sqlite", "run.sqlite-wal", "session/live.json", "heartbeat", IMAGE_RECORD_FILE, ...characters]) {
    try {
      const m = statSync(join(dir, name)).mtimeMs;
      if (newest === undefined || m > newest) newest = m;
    } catch {
      // not written yet
    }
  }
  return newest === undefined ? undefined : Date.now() - newest;
}

/** @returns the run id holding `account`, or undefined when it is free. */
export function accountHeldBy(account: string | undefined, ownRunId: string): string | undefined {
  return accountHolderIn(join(REPO_ROOT, RUNS_DIR), account, ownRunId);
}

/**
 * `accountHeldBy` over a given runs directory. A run holds every account it
 * was launched on: a fan-out run its whole grant (`config.fanout.accounts`),
 * live while any of its characters' records is.
 */
export function accountHolderIn(root: string, account: string | undefined, ownRunId: string): string | undefined {
  const want = (account ?? "RUNNER").toUpperCase();
  let dirs: string[];
  try {
    dirs = readdirSync(root);
  } catch {
    return undefined;
  }
  for (const id of dirs) {
    if (id === ownRunId) continue;
    /*
     * The age test first, because it is two stats and every other test is a
     * file parse or a database open. A run whose newest artefact is colder
     * than LIVE_TRAJECTORY_MS cannot be the holder however it ended, so
     * hoisting the cheapest term of the conjunction skips the meta.json read
     * and the run.sqlite open for every finished run in the directory —
     * which is all of them but a handful. The answer is
     * unchanged: same conjunction, same readdir order, same first match.
     */
    const dir = join(root, id);
    const age = activityAgeMs(dir);
    if (age === undefined || age >= LIVE_TRAJECTORY_MS) continue;
    if (!accountsOfRunDir(dir).includes(want)) continue;
    const row = rowOf(dir, id);
    if (row !== undefined && row.termination_reason !== null && row.termination_reason !== "") continue;
    // A pause row means the session is already gone: every path in attemptSpec
    // that leaves a paused run behind frees its session first, and
    // pause_reason is only cleared by --resume. Without this skip, the
    // activity-age test parks the job for LIVE_TRAJECTORY_MS behind
    // its own just-deferred run's still-warm trajectory (fleet-free-or-a
    // waited 3m behind its deferred glm run, 2026-08-22). A hand-paused run
    // whose operator kept the session alive is the module's to defend: the
    // next createSession fails loudly with account_owned_by_other_token.
    if (row !== undefined && row.pause_reason !== null && row.pause_reason !== "") continue;
    return id;
  }
  return undefined;
}

/**
 * `accountHolderIn` for every account at once, in one pass over the runs
 * directory: each account's first holder in the same readdir order, under the
 * same tests. What a tick's snapshot reads (`TickSnapshot.holders`); an
 * account absent from the map is free.
 */
export function accountHoldersIn(root: string): Map<string, string> {
  const out = new Map<string, string>();
  let dirs: string[];
  try {
    dirs = readdirSync(root);
  } catch {
    return out;
  }
  for (const id of dirs) {
    const dir = join(root, id);
    const age = activityAgeMs(dir);
    if (age === undefined || age >= LIVE_TRAJECTORY_MS) continue;
    const accounts = accountsOfRunDir(dir).filter((a) => !out.has(a));
    if (accounts.length === 0) continue;
    const row = rowOf(dir, id);
    if (row !== undefined && row.termination_reason !== null && row.termination_reason !== "") continue;
    if (row !== undefined && row.pause_reason !== null && row.pause_reason !== "") continue;
    for (const a of accounts) out.set(a, id);
  }
  return out;
}

/** Every account's holder in this checkout's runs directory (`accountHoldersIn`). */
export function accountHolders(): Map<string, string> {
  return accountHoldersIn(join(REPO_ROOT, RUNS_DIR));
}

/** @returns true when the account came free (or was never held). */
async function awaitAccount(
  spec: Resolved,
  deadline: number | undefined,
  dryRun: boolean,
): Promise<boolean> {
  if (dryRun) return true;
  const giveUp = Date.now() + ACCOUNT_WAIT_MAX_MS;
  // A one-agent run's every account, which it launches on together or not at all.
  const accounts = specAccounts(spec);
  for (;;) {
    let held: { account: string; holder: string } | undefined;
    for (const a of accounts) {
      const holder = accountHeldBy(a, spec.runId);
      if (holder !== undefined) {
        held = { account: a ?? "RUNNER", holder };
        break;
      }
    }
    if (held === undefined) return true;
    const { account, holder } = held;
    if (stopping || Date.now() >= giveUp || (deadline !== undefined && Date.now() >= deadline)) {
      say(`account ${account} still held by ${holder} — skipping ${spec.runId}`);
      record({
        runId: spec.runId,
        model: spec.model,
        outcome: "skipped",
        detail: `account ${account} in use by ${holder}`,
      });
      return false;
    }
    say(`account ${account} is live under ${holder} — waiting before ${spec.runId}`);
    await nap(ACCOUNT_WAIT_POLL_MS, deadline, `account ${account} held by ${holder}`);
  }
}

/**
 * Every account a spec launches on: a one-agent arm's whole party (its
 * campaign file's `fanout` half), else its one account (undefined being the
 * default RUNNER).
 */
export function specAccounts(spec: Pick<Resolved, "account" | "campaignFile">): (string | undefined)[] {
  const fanout = fanoutAccountsOf(spec.campaignFile?.fanout);
  return fanout.length > 0 ? fanout : [spec.account];
}

/** How often a launch held by a credential's usage budget looks again. */
const SUB_GATE_POLL_MS = 60_000;

/**
 * A credential's usage budget before a launch (operator, 2026-10-16;
 * `infra/run-fleet-credentials.ts`). A roster runs `repeat: n` back to back,
 * faster than the supervisor's tick, so the next scored episode on a
 * credential at or over its threshold — or any launch on one whose quota is
 * spent — waits here, re-reading the credential every minute. The supervisor
 * drains the job on its next tick, which ends the wait (`drainSeen`); a
 * hand-run roster has no credential and is not held. False when stopping or
 * drained: launch nothing. A spend or runs budget is the supervisor's alone,
 * which drains the job on the tick it is used.
 *
 * `deps` is for tests: the runs directory, the environment, the clock, the
 * wait, the stop check and the two writers, each defaulting to this process's.
 */
export async function awaitUsageBudget(
  spec: Pick<Resolved, "model" | "runId" | "episode" | "placedOn">,
  deadline: number | undefined,
  deps: {
    runsDir?: string;
    env?: Record<string, string | undefined>;
    now?: () => number;
    wait?: (ms: number) => Promise<void>;
    stopped?: () => boolean;
    say?: (line: string) => void;
    record?: (entry: Parameters<typeof record>[0]) => void;
  } = {},
): Promise<boolean> {
  const placed = spec.placedOn;
  if (placed === undefined) return true;
  const now = deps.now ?? Date.now;
  const tell = deps.say ?? say;
  const log = deps.record ?? record;
  const stopped = deps.stopped ?? ((): boolean => stopping || drainSeen());
  const wait =
    deps.wait ??
    ((ms: number): Promise<void> =>
      new Promise<void>((res) => {
        const timer = setTimeout(res, ms);
        wakeups.push(() => {
          clearTimeout(timer);
          res();
        });
      }));
  let said: string | undefined;
  for (;;) {
    if (stopped()) return false;
    const t = now();
    if (said !== undefined && deadline !== undefined && t >= deadline) {
      tell(`wall-clock budget reached — not launching ${spec.model}`);
      log({ runId: spec.runId, model: spec.model, outcome: "budget-stop", detail: "not launched (credential usage budget)" });
      return false;
    }
    const usage = newestByCredential(readCredentialUsage(deps.runsDir ?? join(REPO_ROOT, RUNS_DIR))).get(placed.id);
    const threshold = thresholdOf(gateClassOf(spec.episode), thresholdsOf(placed.usageMaxPct));
    const hold = usageHold(usage, threshold, t, spec.model);
    if (hold === null) return true;
    const why =
      hold.threshold >= EXHAUSTED_PCT || gateClassOf(spec.episode) === "spent-only" || hold.windows.some((w) => w.usedPercent >= EXHAUSTED_PCT)
        ? `credential ${placed.id}: a usage window is spent — held until it resets`
        : `credential ${placed.id}: at or over its ${gateClassOf(spec.episode)} usage threshold — held until its usage window resets`;
    if (why !== said) {
      said = why;
      tell(`hold ${spec.model} (${spec.runId}): ${why} — not launching until it reopens`);
      log({ runId: spec.runId, model: spec.model, outcome: "skipped", detail: why });
    }
    // Quietly, unlike `nap`: this can last days, and one line per minute
    // would bury the log.
    await wait(Math.max(1_000, Math.min(SUB_GATE_POLL_MS, hold.until - t, deadline !== undefined ? deadline - t : SUB_GATE_POLL_MS)));
  }
}

// ------------------------------------------------------------------ output

let logPath = "";

function stamp(ts: number = Date.now()): string {
  const d = new Date(ts);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function say(line: string): void {
  console.log(`[${stamp()}] ${line}`);
}

function record(entry: {
  runId: string;
  model: string;
  outcome: Outcome;
  level?: number;
  detail?: string;
}): void {
  if (logPath === "") return;
  mkdirSync(dirname(logPath), { recursive: true });
  appendFileSync(logPath, JSON.stringify({ ts: Date.now(), ...entry }) + "\n");
}

// ------------------------------------------------------------------ process

let stopping = false;
/** The supervisor's drain marker was seen: launch nothing more (`drainSeen`). */
let drained = false;

/**
 * Whether the supervisor has drained this job, read off its marker before every
 * launch. Said once. Kept apart from `stopping` so a SIGTERM that follows the
 * drain is an ordinary first signal, not the second one that hard-exits.
 */
function drainSeen(): boolean {
  if (drained) return true;
  if (!drainRequested(logPath)) return false;
  drained = true;
  say(`drained: ${drainMarkerPath(logPath)} is set — the supervisor is draining this job; no further episodes will be launched`);
  return true;
}
/** The episode in flight — a child process or a run pod — behind one handle. */
let episode: EpisodeHandle | undefined;
/** A party's episodes in flight, one handle per member: the shared stop stops them all. */
const partyEpisodes = new Map<string, EpisodeHandle>();
/** Aborted by the stop: a staging in flight is killed rather than left running past the roster. */
const stagingAbort = new AbortController();
let childRunId: string | undefined;
const wakeups: (() => void)[] = [];
/** `--run-pods`, as the supervisor read the fleet setting; off for a hand-run roster. */
let runPodsMode: RunPodsMode = "off";
const processLauncher = new ProcessLauncher({ cwd: REPO_ROOT });
/** Built once per roster process when a pod is first wanted; a string says why there is none. */
let podLauncher: EpisodeLauncher | { error: string } | undefined;
/** `--worlds`, as the supervisor read the fleet setting; off for a hand-run roster. */
let worldsMode: WorldsMode = "off";
/** Built once per roster process when a world is first wanted; a string says why there is none. */
let worldLauncher: WorldLauncher | { error: string } | undefined;

/**
 * Signal the runner *inside* the container.
 *
 * Verified by hand: SIGTERM to the local `docker compose exec` process does NOT
 * reach the process it started in the container — the exec'd command survives
 * and would be orphaned. So the signal has to be delivered on the other side.
 * Scoped to the run id (which appears in the runner's argv as `--run-id` or
 * `--resume`) so a parallel claude-code run in the same container is never hit.
 *
 * A no-op when the roster is itself inside the container: there the episode is
 * our direct child, so `child.kill()` reaches it and there is no docker CLI to
 * exec with anyway.
 */
function signalInContainer(runId: string, signal: "TERM" | "KILL"): void {
  if (CONTAINER) return;
  const sh =
    `for d in /proc/[0-9]*; do c=$(tr "\\0" " " < $d/cmdline 2>/dev/null); ` +
    `case "$c" in *run.ts*${runId}*) kill -${signal} "\${d#/proc/}" 2>/dev/null ;; esac; done`;
  try {
    Bun.spawnSync(["docker", "compose", "-f", COMPOSE_FILE, "exec", "-T", "runner", "sh", "-c", sh], {
      cwd: REPO_ROOT,
      stdout: "ignore",
      stderr: "ignore",
    });
  } catch {
    // best effort
  }
}

function requestStop(sig: string): void {
  if (stopping) process.exit(130);
  stopping = true;
  say(`${sig}: no further episodes will be launched`);
  for (const w of wakeups.splice(0)) w();
  if (episode !== undefined) {
    const e = episode;
    const id = childRunId;
    say(`${sig}: pausing the running episode (${e.describe()}) — the runner pauses as operator-pause on SIGTERM (grace ${CHILD_TERM_GRACE_MS / 1000}s)`);
    // SIGTERM now, SIGKILL at the grace for a child; a pod is deleted with
    // the same grace and the kubelet does the killing. runEpisode is awaiting
    // the same handle, so nothing here waits.
    void e.stop(CHILD_TERM_GRACE_MS);
    if (id !== undefined) signalInContainer(id, "TERM");
    setTimeout(() => {
      if (id !== undefined) signalInContainer(id, "KILL");
    }, CHILD_TERM_GRACE_MS).unref();
  }
  stagingAbort.abort();
  // A party: the same stop for every member, through the same handle each was
  // started on, so a drain, a fleet stop or a deploy window pauses all of
  // them at once as it pauses one.
  for (const [id, e] of partyEpisodes) {
    say(`${sig}: pausing party member ${id} (${e.describe()}) — operator-pause on SIGTERM (grace ${CHILD_TERM_GRACE_MS / 1000}s)`);
    void e.stop(CHILD_TERM_GRACE_MS);
    signalInContainer(id, "TERM");
    setTimeout(() => signalInContainer(id, "KILL"), CHILD_TERM_GRACE_MS).unref();
  }
}

/** Sleep that wakes early on stop, and never sleeps past the budget. */
async function nap(ms: number, deadline: number | undefined, why: string): Promise<void> {
  let capped = ms;
  if (deadline !== undefined) capped = Math.min(capped, Math.max(0, deadline - Date.now()));
  if (capped <= 0 || stopping) return;
  say(`waiting ${Math.round(capped / 60_000)}m — ${why}`);
  await new Promise<void>((res) => {
    const timer = setTimeout(res, capped);
    wakeups.push(() => {
      clearTimeout(timer);
      res();
    });
  });
}

/**
 * Which launcher this episode gets (`chooseLauncher`), built on first use. The
 * pod launcher needs the chart's mounted template and the pod's own
 * ServiceAccount; without either, a spec that wanted a pod is refused with the
 * reason rather than run as a process it was not planned for.
 */
function launcherFor(spec: Resolved): EpisodeLauncher | { refused: string } {
  const choice = chooseLauncher({ runPods: runPodsMode, onCluster: CONTAINER && K8sClient.inCluster() !== null, launch: spec.launch, driver: spec.driver });
  if (choice.kind === "refused") return { refused: choice.reason };
  if (choice.kind === "process") return processLauncher;
  podLauncher ??= loadPodLauncher({ rosterPid: process.pid });
  if ("error" in podLauncher) return { refused: `run pod wanted for ${spec.runId} but no launcher: ${podLauncher.error}` };
  return podLauncher;
}

/** The stamps every episode's environment gets: the harness version in the container, and its world's module when it has one. */
function episodeEnv(world: ActiveWorld | undefined): Record<string, string> {
  return { ...(CONTAINER ? { WRATHBENCH_HARNESS_VERSION: harnessVersion() } : {}), ...(world !== undefined ? { WRATHBENCH_MODULE_URL: world.url } : {}) };
}

async function runEpisode(spec: Resolved, resume: boolean, world: ActiveWorld | undefined): Promise<EpisodeExit> {
  const launcher = launcherFor(spec);
  if ("refused" in launcher) return refusedEpisode(launcher.refused).exited;
  childRunId = spec.runId;
  // On the host run-episode.sh stamps the version; in the container we are the
  // launcher, so we stamp it. Secrets still never travel via argv or env from
  // here: Bun loads /wrathbench/.env in a child itself, and a pod gets its own
  // from the chart's Secret references.
  episode = await launcher.start({
    spec,
    resume,
    runDir: join(REPO_ROOT, RUNS_DIR, spec.runId),
    argv: episodeArgv(spec, resume, { container: CONTAINER }),
    args: episodeFlags(spec, resume),
    env: episodeEnv(world),
    onWorld: world !== undefined,
    log: say,
  });
  if (launcher.kind === "pod") say(`episode ${spec.runId} runs as ${episode.describe()}`);
  const exit = await episode.exited;
  episode = undefined;
  childRunId = undefined;
  return exit;
}

/**
 * Start one party member's episode and hand its handle back without waiting:
 * a party's members run at once, so each is tracked for the shared stop
 * (`partyEpisodes`) until it exits, and nothing global is held for it.
 */
async function startPartyEpisode(spec: Resolved, resume: boolean, world: ActiveWorld | undefined): Promise<EpisodeHandle> {
  const launcher = launcherFor(spec);
  if ("refused" in launcher) return refusedEpisode(launcher.refused);
  const handle = await launcher.start({
    spec,
    resume,
    runDir: join(REPO_ROOT, RUNS_DIR, spec.runId),
    argv: episodeArgv(spec, resume, { container: CONTAINER }),
    args: episodeFlags(spec, resume),
    env: episodeEnv(world),
    onWorld: world !== undefined,
    log: say,
  });
  if (launcher.kind === "pod") say(`episode ${spec.runId} runs as ${handle.describe()}`);
  partyEpisodes.set(spec.runId, handle);
  // A stop that lands while the launch was in flight still reaches it.
  if (stopping) void handle.stop(CHILD_TERM_GRACE_MS);
  void handle.exited.then(() => partyEpisodes.delete(spec.runId));
  return handle;
}

/**
 * Free the game account held by a paused run's still-live module session.
 * Best effort: the module is only reachable from inside the compose network.
 */
async function freeSession(spec: { runId: string; model: string }, why: string, dryRun: boolean): Promise<void> {
  if (dryRun) {
    say(`dry-run: would free module session for ${spec.runId} (${why})`);
    return;
  }
  const detail = await releaseRunSession(spec.runId);
  if (detail.startsWith("failed:")) {
    say(`could not free session for ${spec.runId}: ${detail}`);
    record({ runId: spec.runId, model: spec.model, outcome: "session-freed", detail });
    return;
  }
  say(`freed session for ${spec.runId} (${why}) — ${detail}`);
  record({ runId: spec.runId, model: spec.model, outcome: "session-freed", detail: `${why}; ${detail}` });
}

/**
 * DELETE the module session a run's token names, and return what happened:
 * every character's, for a fan-out run, whose tokens are its roster file's
 * (`tokensOfRun`).
 *
 * The transport only — no roster logging, no defer bookkeeping — so the fleet
 * supervisor can release the account of a run it just ended without
 * pulling the roster's own log with it. Best effort by construction: a failure
 * comes back as a `failed: …` string rather than throwing, because the caller
 * is always doing something else that matters more.
 */
export async function releaseRunSession(runId: string): Promise<string> {
  const tokens = tokensOfRun(runId);
  // A fan-out run with no seat on record yet holds no session.
  if (tokens.length === 0) return "no session: a fan-out run with no character on its roster";
  // The run's sessions are on its own world when it has one (its pointer), else the shared one.
  const moduleUrl = moduleUrlOfRun(runDir(runId), process.env.WRATHBENCH_MODULE_URL ?? "http://worldserver:8086");
  // An eval world opens with its own port secret under hosted mode (`worldAuthHeaders`).
  const auth = readWorldPointer(runDir(runId)) !== undefined ? worldAuthHeaders() : moduleAuthHeaders();
  if (tokens.length === 1) return releaseToken(tokens[0]!, moduleUrl, auth);
  // A fan-out run's every character, one DELETE each; a failure of one is said, not thrown.
  const out: string[] = [];
  for (const [i, t] of tokens.entries()) out.push(`seat ${i + 1}: ${await releaseToken(t, moduleUrl, auth)}`);
  const text = out.join("; ");
  return out.some((o) => o.includes(": failed:")) ? `failed: ${text}` : text;
}

/** DELETE the module session one token names, on the module at `moduleUrl`. */
async function releaseToken(token: string, moduleUrl: string, auth: Record<string, string>): Promise<string> {
  // Inside the container the module is one fetch away; on the host it is only
  // reachable from the compose network, hence the exec hop.
  if (CONTAINER) {
    const url = moduleUrl + "/session";
    try {
      const r = await fetch(url, {
        method: "DELETE",
        // Operator class: the roster holds the port secret, not the run's lease.
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify({ token }),
      });
      return `delete-session ${r.status} ${(await r.text()).trim()}`;
    } catch (e) {
      return `failed: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  // The exec'd bun autoloads /wrathbench/.env, which is where the port secret
  // lives (wrath-mcp/module/PROTOCOL.md "Authentication").
  const code = `const url=(process.env.WRATHBENCH_MODULE_URL??"http://worldserver:8086")+"/session";
const s=process.env.WRATHBENCH_MODULE_SECRET;const h={"content-type":"application/json",...(s?{authorization:"Bearer "+s}:{})};
const r=await fetch(url,{method:"DELETE",headers:h,body:JSON.stringify({token:process.env.WB_TOKEN})});
console.log("delete-session",r.status,await r.text());`;
  try {
    const p = Bun.spawn(
      ["docker", "compose", "-f", COMPOSE_FILE, "exec", "-T", "-e", `WB_TOKEN=${token}`, "runner", "bun", "-e", code],
      { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
    );
    const out = (await new Response(p.stdout).text()).trim();
    const err = (await new Response(p.stderr).text()).trim();
    const rc = await p.exited;
    return rc === 0 ? out || "no output" : `failed: exit ${rc}: ${err || out}`;
  } catch (e) {
    return `failed: ${e instanceof Error ? e.message : String(e)}`;
  }
}

// ------------------------------------------------------------------ classify

type Verdict =
  | { kind: "launch-failed"; detail: string }
  | { kind: "terminated"; reason: string; detail: string | undefined }
  | { kind: "paused"; reason: string }
  | { kind: "unknown"; detail: string };

function classify(spec: Resolved, exit: EpisodeExit): Verdict {
  const row = readRunRow(spec.runId);
  // The launcher's own reason first, when it had one: an image that would not
  // pull or a pod never scheduled leaves no run row, and "exit 1, no
  // run.sqlite" would be all the operator got.
  const why = exit.failure !== undefined ? `${exit.failure}; ` : "";
  if (row === undefined) {
    return { kind: "launch-failed", detail: `${why}exit ${exit.code}, no run.sqlite for ${spec.runId}` };
  }
  // Termination first: `--resume` clears the pause row, but checking in this
  // order is correct either way.
  if (row.termination_reason !== null && row.termination_reason !== "") {
    return {
      kind: "terminated",
      reason: row.termination_reason,
      detail: row.termination_detail ?? undefined,
    };
  }
  if (row.pause_reason !== null && row.pause_reason !== "") {
    return { kind: "paused", reason: row.pause_reason };
  }
  // The runner has exited: a verdict on the trajectory that never reached the
  // row (a row write that gave up after its retries, or was still queued at a
  // kill) is the run's verdict, as `readRunFact` reads it.
  const recorded = verdictOfTrajectory(join(runDir(spec.runId), "trajectory.jsonl"));
  if (recorded?.kind === "terminated") return { kind: "terminated", reason: recorded.reason, detail: recorded.detail ?? undefined };
  if (recorded?.kind === "paused") return { kind: "paused", reason: recorded.reason };
  return { kind: "unknown", detail: `${why}exit ${exit.code}, run row has neither termination nor pause` };
}

/**
 * Leave a counted record of a fresh probe launch that failed before the run
 * wrote anything — the launcher refused it, the pod never ran, or run.ts
 * refused its flags — so the square shows it was tried.
 *
 * Without one the directory held only launch files, which is not a run: no
 * fact, no attempt, so `maxAttemptsPerCell` never engaged and the scheduler
 * re-picked the square every tick. The stub is the smallest run the readers
 * count (`readRunFact`): a `meta.json` with the stamps the run would have
 * written — the roster entry's identity, so the probing attempt counter moves
 * on to a fresh run id, and the campaign, version, cell, arm and ref, so it
 * lands in its square — and the run row's verdict, `launch-failed` with the
 * reason. No trajectory: it played no turn, so it is no model's evidence, no
 * rung on the defer ladder, and no play time on any page. It is left where it
 * is rather than archived, because the campaigns page reads only the runs
 * directory and must count the attempt the scheduler counts.
 *
 * The stamp and the verdict are one meta.json, written whole and renamed into
 * place, so a write cut short never leaves a stamped run with no verdict for
 * the resume planner to mistake for one that went offline.
 */
export function writeLaunchFailure(runDir: string, spec: Resolved, detail: string, opts: { harnessVersion: string; now?: number }): void {
  const file = spec.campaignFile;
  if (file === undefined) throw new Error(`${spec.runId}: only a probe launch leaves a launch-failed stub`);
  const now = opts.now ?? Date.now();
  // A party member's stub carries the member's own start and the party it was
  // to be part of, so its square tallies it with the rest of the attempt.
  const member = file.party === undefined ? undefined : file.definition.party?.members.find((m) => m.id === file.party!.member);
  // The seed.json the roster wrote beside it, checked: never a module it did not read.
  const read = spec.seed === undefined ? null : readSeedFile(runDir, spec.seed);
  const seed = read?.ok === true ? read.loaded.seed : undefined;
  const config = {
    runId: spec.runId,
    driver: spec.driver,
    model: spec.model,
    ...(spec.effort !== undefined ? { effort: spec.effort } : {}),
    // As the run would have recorded it: a stated `auto` is the absent field.
    ...(stampedCompactWindow(spec.compactWindow) !== undefined ? { compactWindow: stampedCompactWindow(spec.compactWindow) } : {}),
    ...(spec.account !== undefined ? { account: spec.account } : {}),
    // A task episode's stub is that episode's, and no campaign's square.
    ...(file.episode !== undefined
      ? { episode: file.episode }
      : { episode: "probing", campaign: file.campaign, campaignVersion: file.version, campaignHash: file.hash, cell: file.cell.id, arm: file.arm.id }),
    ...(spec.ref !== undefined ? { ref: spec.ref } : {}),
    // The module it was to run, as the run would have recorded it, so the attempt lands in that module's square.
    ...(seed !== undefined ? { seed } : {}),
    // With no seed.json to read it from (the store could not give it): its ref alone, which lands it there all the same.
    ...(seed === undefined && spec.seed !== undefined ? { seedRef: spec.seed } : {}),
    race: member?.race ?? file.cell.race,
    class: member?.class ?? file.cell.class,
    ...(spec.launch?.image != null ? { image: spec.launch.image } : {}),
    ...(member !== undefined && file.party !== undefined && file.definition.party !== undefined
      ? { character: member.character, party: partyConfigOf(file.definition.party, file.party) }
      : {}),
    // A solo staged start's stub names its character and its start, as its run would have.
    ...(file.solo !== undefined && soloStartOf(file.definition) !== null ? { character: file.solo.character, start: startLabelOf(soloStartOf(file.definition)!, file.solo) } : {}),
  };
  mkdirSync(runDir, { recursive: true });
  // Nothing appended: no trajectory. The row is meta.json's, verdict and all,
  // in one atomic write (runner/src/trajectory.ts, `RunVerdictFields`).
  const meta = {
    runId: spec.runId,
    harnessVersion: opts.harnessVersion,
    startedAt: now,
    config,
    comparability: {
      harnessVersion: opts.harnessVersion,
      episode: file.episode ?? "probing",
      effort: spec.effort ?? null,
      ...(stampedCompactWindow(spec.compactWindow) !== undefined ? { compactWindow: stampedCompactWindow(spec.compactWindow) } : {}),
      ...(seed !== undefined ? { seed: { id: seed.id, hash: seed.hash } } : {}),
    },
    termination: { reason: "launch-failed", detail },
    endedAt: now,
  };
  writeMetaFile(runDir, meta);
}

/**
 * A fresh launch of an assigned module the config store could not give: a
 * failed attempt of its square, its campaign file and a launch-failed stub
 * stamped with the module's ref (`writeLaunchFailure`), so the attempt counts
 * toward the square's cap and the stub is withheld as the square's runs are.
 * Nothing over a run that wrote its own meta.json.
 */
export function recordNoModule(runDir: string, spec: Resolved, detail: string, opts: { harnessVersion: string; now?: number }): void {
  if (spec.campaignFile === undefined || existsSync(join(runDir, "meta.json"))) return;
  writeCampaignFile(runDir, spec.campaignFile);
  writeLaunchFailure(runDir, spec, detail, opts);
}

/**
 * What a launch that never became a run leaves on disk. A fresh probe spent
 * an attempt on its square, and the stub is that attempt (`writeLaunchFailure`)
 * — never on a resume, never over a run that wrote its own meta.json, never
 * for another lane. Nothing either when the launcher found no room for it
 * (`EpisodeExit.noCapacity`, a quota refusal): that is no attempt.
 */
export function recordUnlaunched(
  dir: string,
  spec: Resolved,
  exit: EpisodeExit,
  detail: string,
  opts: { resume: boolean; harnessVersion: string; now?: number },
): { kind: "no-capacity" | "stub" | "none" } | { kind: "error"; error: string } {
  if (exit.noCapacity === true) return { kind: "no-capacity" };
  if (opts.resume || spec.campaignFile === undefined || existsSync(join(dir, "meta.json"))) return { kind: "none" };
  try {
    writeLaunchFailure(dir, spec, detail, { harnessVersion: opts.harnessVersion, ...(opts.now !== undefined ? { now: opts.now } : {}) });
    return { kind: "stub" };
  } catch (e) {
    return { kind: "error", error: e instanceof Error ? e.message : String(e) };
  }
}

/** The build a launch-failed stub names: the arm's pinned image's stamp, or this roster's own. */
function launchStamp(spec: Resolved): string {
  const image = spec.launch?.image ?? null;
  if (image === null) return harnessVersion();
  const parsed = parseImageRef(image);
  return "error" in parsed ? image : harnessStampOf(parsed);
}

const RATE_PAUSES = new Set(["rate-limited", "provider-unresponsive", "quota-exhausted", "window-exhausted"]);

// ------------------------------------------------------------------ main

export interface Attempt {
  spec: Resolved;
  resume: boolean;
  /**
   * --resume-roster found this spec's cycle-1 run already terminated. Cycle 1
   * is done for it; later loop cycles still give it a fresh -cN. It used to be
   * dropped from `pending` outright, which idled a whole job: five of six
   * fleet jobs spent 2026-08-22 16:48-17:01 logging "restarting the roster
   * (0 episode(s))" every cycle because every entry had finished cycle 1.
   */
  doneCycle1?: boolean;
}

// ------------------------------------------------------------------ worlds

/** The world an attempt plays on, once it is up. */
interface ActiveWorld {
  id: string;
  url: string;
}

/** The port of the SOAP console the fleet's env names (the chart's `staging.soapPort`). */
function soapPort(): number {
  try {
    const p = Number(new URL(process.env["WRATHBENCH_SOAP_URL"] ?? "").port);
    return Number.isInteger(p) && p > 0 ? p : DEFAULT_SOAP_PORT;
  } catch {
    return DEFAULT_SOAP_PORT;
  }
}

function worldLauncherHere(): WorldLauncher | { error: string } {
  if (!CONTAINER) return { error: "worlds run on the cluster only, and this roster is a host process" };
  worldLauncher ??= loadWorldLauncher({ rosterPid: process.pid, repoRoot: REPO_ROOT, log: say });
  return worldLauncher;
}

/**
 * The world an attempt needs, up, or why it has none. A resumed run goes back
 * to the world its pointer names, whatever the setting says now: a run's
 * world is its identity. A fresh scored or probing launch gets a new one
 * while `--worlds` is on, and never falls back to the shared world; every
 * other launch (freeplay, worlds off) is on the shared world (`undefined`).
 */
export async function openWorld(
  specs: readonly Pick<Resolved, "runId" | "episode" | "account" | "campaignFile">[],
  resume: boolean,
  deps: { mode: WorldsMode; launcher: () => WorldLauncher | { error: string }; runDir: (runId: string) => string },
): Promise<{ world: ActiveWorld | undefined } | { refused: string }> {
  const dirs = specs.map((s) => deps.runDir(s.runId));
  const pointers = dirs.map((d) => readWorldPointer(d));
  if (resume) {
    const ids = [...new Set(pointers.filter((p) => p !== undefined))];
    if (ids.length === 0) return { world: undefined };
    if (ids.length > 1 || pointers.some((p) => p === undefined)) return { refused: `its runs name different worlds (${pointers.map((p) => p ?? "shared").join(", ")})` };
    const launcher = deps.launcher();
    if ("error" in launcher) return { refused: `its world ${ids[0]} cannot be booted: ${launcher.error}` };
    const r = await launcher.resume(ids[0]!);
    return r.ok ? { world: { id: r.id, url: r.url } } : { refused: r.reason };
  }
  if (!specs.some((s) => worldUsedBy(deps.mode, s.episode))) {
    // On the shared world: a pointer a launch that never came up left behind would route this run's session release elsewhere.
    for (const d of dirs) removeWorldPointer(d);
    return { world: undefined };
  }
  const launcher = deps.launcher();
  if ("error" in launcher) return { refused: `no world for a ${specs[0]!.episode} attempt: ${launcher.error}` };
  const accounts = specs.flatMap((s) => specAccounts(s).map((a) => (a ?? "RUNNER").toUpperCase()));
  const r = await launcher.create({ runDirs: dirs, runIds: specs.map((s) => s.runId), accounts });
  return r.ok ? { world: { id: r.id, url: r.url } } : { refused: r.reason };
}

/** Settle an attempt's world from its runs' own files (`worldFateOf`): ended at the verdict, parked while it may resume. */
async function settleWorld(world: ActiveWorld | undefined, runIds: readonly string[], why: string): Promise<void> {
  if (world === undefined) return;
  const launcher = worldLauncherHere();
  if ("error" in launcher) return;
  const fate = worldFateOf(runIds.map((id) => runDir(id)));
  try {
    if (fate === "end") await launcher.end(world.id, why);
    // Stopping: the fleet pod's grace is the limit, and the GC and the next reconcile see the pod go.
    else await launcher.park(world.id, why, { noWait: stopping });
  } catch (e) {
    say(`world ${world.id}: could not be ${fate === "end" ? "ended" : "parked"} — ${e instanceof Error ? e.message : String(e)}; the reconcile settles it`);
  }
}

/** A world that could not be had: no attempt, as a run pod the namespace refused. */
function noWorld(spec: Pick<Resolved, "runId" | "model">, detail: string): void {
  say(`no world for ${spec.runId}: ${detail} — not an attempt, nothing recorded`);
  record({ runId: spec.runId, model: spec.model, outcome: "no-capacity", detail: `no world: ${detail}` });
}

/**
 * `done` when the spec is finished with (done or given up on), `defer` when it
 * goes on the defer ladder, and the provider's stated reset when it waits for
 * that instead. Around the attempt, its world (`openWorld`), settled from the
 * run's own files once the attempt is over.
 */
async function attemptSpec(
  spec: Resolved,
  opts: { resume: boolean; deadline: number | undefined; dryRun: boolean },
): Promise<"done" | "defer" | { resetAt: number; reason: string }> {
  const held: { world?: ActiveWorld } = {};
  try {
    return await attemptSpecOn(spec, opts, held);
  } finally {
    await settleWorld(held.world, [spec.runId], `${spec.runId}'s attempt is over`);
  }
}

async function attemptSpecOn(
  spec: Resolved,
  opts: { resume: boolean; deadline: number | undefined; dryRun: boolean },
  held: { world?: ActiveWorld },
): Promise<"done" | "defer" | { resetAt: number; reason: string }> {
  let resume = opts.resume;
  // A fresh launch of an assigned module reads it from the store before
  // anything is held. A module the store cannot give is a failed launch of
  // its square, recorded as one (`writeLaunchFailure`, with the campaign file
  // so the stub is withheld as the square's runs are), so it counts against
  // the square's attempt cap rather than being picked again every tick. The
  // module goes beside the run as seed.json with the campaign file, below.
  let seedFile: SeedFile | undefined;
  if (!resume && spec.campaignFile !== undefined && armTakesModule(spec.campaignFile.arm)) {
    const read = spec.seed === undefined ? ({ ok: false, reason: `arm ${spec.campaignFile.arm.id} takes an assigned module, and the launch names none` } as const) : readStoredSeed(spec.seed);
    if (!read.ok || read.file === undefined) {
      const detail = `no module: ${read.ok ? `${spec.seed} could not be read from the config store` : read.reason}`;
      say(`launch-failed ${spec.runId}: ${detail}`);
      record({ runId: spec.runId, model: spec.model, outcome: "launch-failed", detail });
      if (!opts.dryRun) {
        try {
          recordNoModule(join(REPO_ROOT, RUNS_DIR, spec.runId), spec, detail, { harnessVersion: launchStamp(spec) });
        } catch (e) {
          say(`launch-failed ${spec.runId}: could not record the attempt — ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      return "done";
    }
    seedFile = read.file;
  }
  // run-episode.sh's driver preflight does not run on the in-container path, and
  // its one load-bearing check is this: without the token every claude episode
  // burns a session setup to fail at the first turn.
  const cli = entryOf(spec.driver).credential;
  if (CONTAINER && cli !== undefined && !opts.dryRun) {
    // The CHOSEN credential's variable, and the message names it: with two
    // subscriptions the useful sentence is which one is missing. A Claude
    // credential holds a token, a Codex one a CODEX_HOME directory; without it
    // the CLI has no login to bill.
    const credentialEnv = spec.placedOn?.env ?? cli.defaultEnv;
    // A stored secret wins over the environment's, and one that does not open is not there.
    const stored = cli.holds === "token" ? launchSecret(credentialEnv) : ({ source: "env" } as const);
    const value = stored.source === "store" ? stored.value : stored.source === "env" ? process.env[credentialEnv] : undefined;
    if (value === undefined || value.trim().length === 0) {
      const detail = stored.source === "refused" ? stored.why : cli.containerRefusal(credentialEnv);
      say(`launch-failed ${spec.runId}: ${detail}`);
      record({ runId: spec.runId, model: spec.model, outcome: "launch-failed", detail });
      return "done";
    }
  }
  for (let retry = 0; ; retry++) {
    if (!(await awaitAccount(spec, opts.deadline, opts.dryRun))) return "done";
    // Before the session is touched: the pre-resume release below is keyed on
    // the run's own token, and on a run somebody is still playing it would log
    // the live owner's character out from under it. The runner refuses the
    // same resume itself; this keeps the refusal ahead of the one side effect
    // that precedes it. The run is left exactly as it is, for a later tick.
    if (resume && !opts.dryRun) {
      const owner = liveOwnerOf(join(REPO_ROOT, RUNS_DIR), spec.runId);
      if (owner !== null) {
        say(`resume ${spec.runId} refused: the run has a live owner — ${owner}`);
        record({ runId: spec.runId, model: spec.model, outcome: "unknown", detail: `resume refused, live owner: ${owner}` });
        return "done";
      }
    }
    // The attempt's world, before anything touches a session or stages a
    // character: a fresh one for a fresh scored or probing launch, its own
    // again on a resume. Kept up across an in-place retry.
    if (held.world === undefined && !opts.dryRun) {
      const w = await openWorld([spec], resume, { mode: worldsMode, launcher: worldLauncherHere, runDir });
      if ("refused" in w) {
        noWorld(spec, w.refused);
        return "done";
      }
      held.world = w.world;
      if (stopping && held.world !== undefined && !resume) {
        noWorld(spec, "the roster is stopping");
        return "done";
      }
    }
    // A one-agent arm's party is staged before its fresh launch, as a party's
    // is: every character on its own account, in its loadout and its spot,
    // grouped. Never on a resume or a retry (the characters are the run's own).
    let campaignFile = spec.campaignFile;
    if (!resume && campaignFile?.fanout !== undefined && !opts.dryRun) {
      say(`stage ${spec.runId}: ${campaignFile.fanout.members.map((m) => `${m.character} on ${m.account}`).join(", ")}`);
      const staged = await partyStager.stage(fanoutStageRequestOf(spec), stagingAbort.signal, held.world !== undefined ? stagingEnvOf(held.world.id, soapPort()) : undefined);
      if (!staged.ok) {
        const detail = `staging: ${staged.reason}`;
        say(`launch-failed ${spec.runId}: ${detail}`);
        record({ runId: spec.runId, model: spec.model, outcome: "launch-failed", detail });
        const dir = join(REPO_ROOT, RUNS_DIR, spec.runId);
        if (!existsSync(join(dir, "meta.json"))) {
          try {
            writeLaunchFailure(dir, spec, detail, { harnessVersion: launchStamp(spec) });
          } catch (e) {
            say(`launch-failed ${spec.runId}: could not record the attempt — ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        return "done";
      }
      if (staged.detail !== undefined) say(`staged ${spec.runId}: ${staged.detail}`);
      campaignFile = stagedFanoutFile(campaignFile, staged.members);
    }
    // A solo staged start's one character is staged before its fresh launch
    // the same way, alone on the account the attempt drew. Never on a resume
    // or a retry (the character is the run's own).
    if (!resume && campaignFile?.solo !== undefined && !opts.dryRun) {
      say(`stage ${spec.runId}: ${campaignFile.solo.character} on ${campaignFile.solo.account}, spot ${campaignFile.solo.spot}`);
      const staged = await partyStager.stage(soloStageRequestOf(spec), stagingAbort.signal, held.world !== undefined ? stagingEnvOf(held.world.id, soapPort()) : undefined);
      if (!staged.ok) {
        const detail = `staging: ${staged.reason}`;
        say(`launch-failed ${spec.runId}: ${detail}`);
        record({ runId: spec.runId, model: spec.model, outcome: "launch-failed", detail });
        const dir = join(REPO_ROOT, RUNS_DIR, spec.runId);
        if (!existsSync(join(dir, "meta.json"))) {
          try {
            writeLaunchFailure(dir, spec, detail, { harnessVersion: launchStamp(spec) });
          } catch (e) {
            say(`launch-failed ${spec.runId}: could not record the attempt — ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        return "done";
      }
      if (staged.detail !== undefined) say(`staged ${spec.runId}: ${staged.detail}`);
      campaignFile = stagedSoloFile(campaignFile, staged.members);
    }
    await freeSession(spec, resume ? "pre-resume hygiene" : "pre-launch hygiene", opts.dryRun);
    const launchedAt = launchOffset(trajectoryOf(spec.runId));
    // The name is the model's own and is not known until it creates the
    // character, so the launch line has none to print.
    say(`launch ${spec.model} as ${spec.runId}${resume ? " (--resume)" : ""}`);
    // A fresh probe's campaign file goes beside the run before the run exists:
    // the runner reads its whole shape from it, and a run pod needs no store.
    // A resume keeps the file the run launched with.
    if (!resume && campaignFile !== undefined && !opts.dryRun) writeCampaignFile(join(REPO_ROOT, RUNS_DIR, spec.runId), campaignFile);
    // And its module, when it runs one: the run checks it against --seed, and a run pod reads no store.
    if (!resume && seedFile !== undefined && !opts.dryRun) writeSeedFile(join(REPO_ROOT, RUNS_DIR, spec.runId), seedFile);
    const exit = await runEpisode(spec, resume, held.world);
    // The namespace had no room for the pod (`isQuotaRefusal`): nothing ran, so
    // this is no attempt — no stub, no ladder, the run left as it was. The
    // supervisor plans under the chart's run-pod cap, so this is the race
    // that cap cannot see (another pod taking the room), and the square is
    // picked again once there is room.
    if (exit.noCapacity === true) {
      const detail = exit.failure ?? "no capacity";
      say(`no capacity for ${spec.runId}: ${detail} — not an attempt, nothing recorded`);
      record({ runId: spec.runId, model: spec.model, outcome: "no-capacity", detail });
      return "done";
    }
    const verdict = classify(spec, exit);
    const level = readLevel(spec.runId);
    // Resolved again: a run archived as it exited has moved, bytes and all.
    const counted = turnsSince(trajectoryOf(spec.runId), launchedAt);
    const turns = typeof counted === "number" ? counted : null;
    if (typeof counted !== "number") say(`turns of ${spec.runId} not counted: ${counted.unknown}`);

    if (verdict.kind === "launch-failed") {
      say(`launch-failed ${spec.runId}: ${verdict.detail}`);
      record({ runId: spec.runId, model: spec.model, outcome: "launch-failed", detail: verdict.detail });
      if (!opts.dryRun) {
        const left = recordUnlaunched(join(REPO_ROOT, RUNS_DIR, spec.runId), spec, exit, verdict.detail, { resume, harnessVersion: launchStamp(spec) });
        if (left.kind === "stub") say(`launch-failed ${spec.runId}: recorded as a launch-failed attempt on ${spec.campaignFile!.episode !== undefined ? `--episode ${spec.campaignFile!.episode}` : `${spec.campaignFile!.campaign}@${spec.campaignFile!.version} ${spec.campaignFile!.cell.id}/${spec.campaignFile!.arm.id}`}`);
        if (left.kind === "error") say(`launch-failed ${spec.runId}: could not record the attempt — ${left.error}`);
      }
      return "done";
    }
    if (verdict.kind === "unknown") {
      say(`unknown outcome ${spec.runId}: ${verdict.detail} — advancing`);
      record({
        runId: spec.runId,
        model: spec.model,
        outcome: "unknown",
        ...(level !== undefined ? { level } : {}),
        detail: verdict.detail,
      });
      await freeSession(spec, "unknown outcome", opts.dryRun);
      return "done";
    }
    if (verdict.kind === "terminated") {
      const failed =
        verdict.reason === "adapter-error" || verdict.reason === "harness-error" || verdict.reason === "stale-character";
      say(
        `done ${spec.runId}: terminated ${verdict.reason}${level !== undefined ? `, level ${level}` : ""}`,
      );
      record({
        runId: spec.runId,
        model: spec.model,
        outcome: failed ? "done-failed" : "done",
        ...(level !== undefined ? { level } : {}),
        detail: `${verdict.reason}${verdict.detail !== undefined ? `: ${verdict.detail}` : ""}; turns ${turnsText(turns)}`,
      });
      return "done";
    }

    // paused
    //
    // A run of a lane that does not resume is a FAILED ATTEMPT, not
    // a suspension. It is ended here — through the runner's own termination
    // writer, the one path anything writes a termination on — its session is
    // freed so the account and character go back, and the scheduler gives the
    // model a fresh attempt with a new run id and a full clock. That covers
    // every pause reason at once, so none of the branches below (the operator
    // pause, the claude-code no-defer rule, the in-place retry, the defer
    // ladder) is reachable for a scored eval any more: each of them ends in
    // `--resume <this run id>`, which is exactly what this record forbids.
    if (!spec.resumeOnPause) {
      const lapse = classifyLapse({ episode: spec.episode, pause: { reason: verdict.reason }, staleForMs: null });
      const reason = lapse.reason ?? "attempt-failed";
      say(`failed attempt ${spec.runId}: ${verdict.reason} — ${lapse.detail ?? reason}`);
      await freeSession(spec, `failed attempt (${verdict.reason})`, opts.dryRun);
      try {
        const t = new Trajectory(runDir(spec.runId));
        try {
          t.setTermination(spec.runId, reason, lapse.detail);
        } finally {
          t.close();
        }
      } catch (e) {
        say(`could not write the termination for ${spec.runId}: ${e instanceof Error ? e.message : String(e)}`);
      }
      record({
        runId: spec.runId,
        model: spec.model,
        outcome: "done-failed",
        ...(level !== undefined ? { level } : {}),
        detail: `${reason}: ${lapse.detail ?? verdict.reason}; turns ${turnsText(turns)}`,
      });
      return "done";
    }
    if (verdict.reason === "operator-pause") {
      // The supervisor stopped under it (or an operator SIGTERMed the runner):
      // the run is suspended with its clock and session released by the
      // runner itself. The fleet resumes it on its next boot — same
      // run id, same account, same character. Nothing to free, nothing to
      // retry here.
      say(
        `paused ${spec.runId}: operator-pause${level !== undefined ? `, level ${level}` : ""} — ` +
          (stopping ? "stopping; the fleet resumes it on boot" : "left for the supervisor to resume, advancing"),
      );
      record({
        runId: spec.runId,
        model: spec.model,
        outcome: "paused-operator",
        ...(level !== undefined ? { level } : {}),
        detail: `operator-pause; ${stopping ? "supervisor stop" : "runner was signalled"}; resumable with --resume; turns ${turnsText(turns)}`,
      });
      return "done";
    }
    if (verdict.reason === SUBSCRIPTION_PAUSE) {
      // A credential's usage budget stopped a freeplay run (operator, 2026-10-16):
      // nothing to retry here, no defer, no strike — the supervisor resumes
      // it once its lane's usage window resets.
      say(`paused ${spec.runId}: ${verdict.reason} — the supervisor resumes it once its credential's usage window resets, advancing`);
      record({
        runId: spec.runId,
        model: spec.model,
        outcome: "paused-operator",
        ...(level !== undefined ? { level } : {}),
        detail: `${verdict.reason}; turns ${turnsText(turns)}`,
      });
      await freeSession(spec, `paused ${verdict.reason}`, opts.dryRun);
      return "done";
    }
    if (!RATE_PAUSES.has(verdict.reason)) {
      say(`paused ${spec.runId}: ${verdict.reason} — leaving it for the operator, advancing`);
      record({
        runId: spec.runId,
        model: spec.model,
        outcome: "paused-operator",
        ...(level !== undefined ? { level } : {}),
        detail: verdict.reason,
      });
      await freeSession(spec, `paused ${verdict.reason}`, opts.dryRun);
      return "done";
    }

    // The defer/retry queue exists for OpenRouter's per-provider free-tier
    // pools: another model's pool may be open while this one is saturated, so
    // advancing and coming back is the useful move. A Claude subscription has
    // no such per-provider structure — its episodes end at the episode or
    // tool-call limit, and a pause that does happen will not be cleared by
    // running a different model first. So a claude entry never defers: it is
    // recorded and the roster advances.
    if (entryOf(spec.driver).credential !== undefined) {
      say(`paused ${spec.runId}: ${verdict.reason} (${spec.driver} — no defer queue), advancing`);
      record({
        runId: spec.runId,
        model: spec.model,
        outcome: "paused-operator",
        ...(level !== undefined ? { level } : {}),
        detail: `${verdict.reason}; ${spec.driver} entries are not deferred; turns ${turnsText(turns)}`,
      });
      await freeSession(spec, `paused ${verdict.reason}`, opts.dryRun);
      return "done";
    }

    // The provider stated when its allowance comes back (the pause mark's
    // `notBefore`, adapter.ts). Every retry before that instant is a refusal
    // it has already announced, and each one adds a pause to the streak the
    // supervisor's ladder reads — the in-place retries and the retry cycles
    // together spent a whole ladder on one daily allowance, hours before its
    // reset. So none: the session is freed and the spec waits for the reset
    // once, off the ladder, and the supervisor resumes it then.
    const reset = pauseResetOf(spec.runId);
    if (reset !== undefined && reset > Date.now()) {
      say(`wait ${spec.model} (${spec.runId}): ${verdict.reason} until the provider's reset at ${new Date(reset).toISOString()}`);
      record({
        runId: spec.runId,
        model: spec.model,
        outcome: "deferred",
        ...(level !== undefined ? { level } : {}),
        detail: `${verdict.reason}; provider reset at ${new Date(reset).toISOString()}, waited for once, off the defer ladder; turns ${turnsText(turns)}`,
      });
      await freeSession(spec, `waiting for the provider reset (${verdict.reason})`, opts.dryRun);
      return { resetAt: reset, reason: verdict.reason };
    }

    const early = earlySaturation(turns);
    const outOfRetries = retry >= RESUME_BACKOFF_MS.length;
    if (early || outOfRetries || stopping) {
      const why = stopping
        ? "stopping"
        : early
          ? `early saturation (${turnsText(turns)} turn(s) this attempt)`
          : `still ${verdict.reason} after ${retry} retries`;
      say(`defer ${spec.model} (${spec.runId}): ${why}`);
      record({
        runId: spec.runId,
        model: spec.model,
        outcome: "deferred",
        ...(level !== undefined ? { level } : {}),
        detail: `${verdict.reason}; ${why}; deferred runs resume onto a wiped account (character recreated at level 1)`,
      });
      // The paused session still holds the shared account. Free it before the
      // next model starts, or every createSession there fails account_in_use.
      await freeSession(spec, `deferred while ${verdict.reason}`, opts.dryRun);
      return "defer";
    }

    const backoff = RESUME_BACKOFF_MS[retry]!;
    say(
      `retry ${spec.runId} in ${backoff / 60_000}m (${verdict.reason} mid-episode, ${turnsText(turns)} turns this attempt, attempt ${retry + 1}/${RESUME_BACKOFF_MS.length})`,
    );
    record({
      runId: spec.runId,
      model: spec.model,
      outcome: "retry",
      ...(level !== undefined ? { level } : {}),
      detail: `${verdict.reason}; backoff ${backoff}ms; attempt ${retry + 1}/${RESUME_BACKOFF_MS.length}`,
    });
    await nap(backoff, opts.deadline, `backoff before resuming ${spec.runId}`);
    if (stopping || (opts.deadline !== undefined && Date.now() >= opts.deadline)) {
      say(`budget reached during backoff — deferring ${spec.runId}`);
      record({ runId: spec.runId, model: spec.model, outcome: "deferred", detail: "budget reached during backoff" });
      await freeSession(spec, "budget reached during backoff", opts.dryRun);
      return "defer";
    }
    resume = true;
  }
}

/**
 * A roster whose entries are one party's members (`RosterSpec.party`), or
 * null for an ordinary roster. Refused when the entries do not make one whole
 * party — a party is launched whole or not at all.
 */
export function partyOfRoster(specs: readonly Resolved[]): { id: string; size: number } | null {
  const members = specs.filter((s) => s.party !== undefined);
  if (members.length === 0) return null;
  if (members.length !== specs.length) throw new Error("a party roster holds the party's members and nothing else");
  const id = members[0]!.party!.id;
  const size = members[0]!.party!.size;
  if (members.some((s) => s.party!.id !== id)) throw new Error("a party roster holds one party");
  if (members.length !== size) throw new Error(`party ${id}: a party of ${size} with ${members.length} entries`);
  if (new Set(members.map((s) => s.party!.member)).size !== size) throw new Error(`party ${id}: a member is listed twice`);
  return { id, size };
}

/** What the stager is asked for a fresh party launch: every member, in member order. */
export function stageRequestOf(specs: readonly Resolved[]): StageRequest {
  const file = specs[0]!.campaignFile!;
  const launch = file.party!;
  const def = file.definition;
  const start = def.start;
  if (start === undefined || start === "fresh") throw new Error(`party ${launch.id}: ${file.campaign}@${file.version} does not start staged`);
  return {
    party: launch.id,
    campaign: file.campaign,
    version: file.version,
    scenario: start.staged,
    level: start.level,
    members: def.party!.members.map((m) => {
      const rec = launch.members.find((r) => r.member === m.id)!;
      return { member: m.id, role: m.role, ...(m.spec !== undefined ? { spec: m.spec } : {}), race: m.race, class: m.class, character: m.character, account: rec.account, runId: rec.runId };
    }),
  };
}

/**
 * A member's campaign file as a fresh launch writes it: with every member's
 * character guid the stager reported, so the member's session record counts
 * the other members as the deployment's own from its first row
 * (`runner/src/session-record.ts`). A stager that reported none leaves the
 * file as it was, and the record learns them from the siblings' records.
 */
export function stagedCampaignFile(file: CampaignFile, staged: readonly StagedGuid[] | undefined): CampaignFile {
  if (file.party === undefined || staged === undefined || staged.length === 0) return file;
  return { ...file, party: withMemberGuids(file.party, new Map(staged.map((m) => [m.member, m.guid]))) };
}

/**
 * What the stager is asked for before a fresh one-agent launch: the same
 * party, staged the same way, every member's character on its own account,
 * all of them this one run's (its id stands as the party id and every
 * member's run id).
 */
export function fanoutStageRequestOf(spec: Pick<Resolved, "runId" | "campaignFile">): StageRequest {
  const file = spec.campaignFile;
  const launch = file?.fanout;
  const def = file?.definition;
  if (file === undefined || launch === undefined || def?.party === undefined) throw new Error(`${spec.runId}: not a one-agent arm's launch`);
  const start = def.start;
  if (start === undefined || start === "fresh") throw new Error(`${spec.runId}: ${file.campaign}@${file.version} does not start staged`);
  return {
    party: spec.runId,
    campaign: file.campaign,
    version: file.version,
    scenario: start.staged,
    level: start.level,
    members: launchedDefinition(file).party!.members.map((m) => {
      const rec = launch.members.find((r) => r.member === m.id)!;
      return { member: m.id, role: m.role, ...(m.spec !== undefined ? { spec: m.spec } : {}), race: m.race, class: m.class, character: m.character, account: rec.account, runId: spec.runId };
    }),
  };
}

/**
 * What the stager is asked for before a fresh solo staged launch: the one
 * character, alone, in the definition's kit, on the spot the spawn drew.
 * The run id stands as the party id, as a one-agent run's does.
 */
export function soloStageRequestOf(spec: Pick<Resolved, "runId" | "campaignFile">): StageRequest {
  const file = spec.campaignFile;
  const launch = file?.solo;
  const start = file === undefined ? null : soloStartOf(file.definition);
  if (file === undefined || launch === undefined || start === null) throw new Error(`${spec.runId}: not a solo staged launch`);
  return {
    party: spec.runId,
    campaign: file.campaign,
    version: file.version,
    scenario: start.staged,
    level: start.level,
    kit: start.kit,
    spot: launch.spot,
    members: [{ member: "solo", race: file.cell.race, class: file.cell.class, character: launch.character, account: launch.account, runId: spec.runId }],
  };
}

/** A solo staged run's campaign file as a fresh launch writes it: with the character's guid the stager reported. */
export function stagedSoloFile(file: CampaignFile, staged: readonly StagedGuid[] | undefined): CampaignFile {
  const guid = staged?.find((m) => m.member === "solo")?.guid;
  if (file.solo === undefined || guid === undefined) return file;
  return { ...file, solo: withSoloGuid(file.solo, guid) };
}

/**
 * A one-agent run's campaign file as a fresh launch writes it: with each
 * character's guid the stager reported, which the run's write gate counts as
 * the deployment's own from the first row (`RunConfig.fanout.staged`).
 */
export function stagedFanoutFile(file: CampaignFile, staged: readonly StagedGuid[] | undefined): CampaignFile {
  if (file.fanout === undefined || staged === undefined || staged.length === 0) return file;
  return { ...file, fanout: withFanoutGuids(file.fanout, new Map(staged.map((m) => [m.member, m.guid]))) };
}

/**
 * The stager the roster process runs before a fresh party launch. A test or
 * a hand roster may swap it (`setPartyStager`); the fleet's is the script
 * the staging track installs (`party-stager.ts`).
 */
let partyStager: PartyStager = commandStager({ cwd: REPO_ROOT });
export function setPartyStager(s: PartyStager): void {
  partyStager = s;
}

/**
 * Re-pause a party member the roster's stop paused (`operator-pause`) as
 * `party-paused`, keeping the episode clock the runner's own mark recorded,
 * so the resume continues the clock and the planner groups the party.
 */
function repauseMember(runId: string, detail: string): void {
  const dir = runDir(runId);
  const t = new Trajectory(dir);
  try {
    let meta: Record<string, unknown> | null = null;
    try {
      meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as Record<string, unknown>;
    } catch {
      meta = null;
    }
    const prior = (meta?.["pause"] ?? {}) as { episodeElapsedMs?: unknown };
    t.clearPause(runId);
    t.pauseWithMark(
      runId,
      {
        reason: PARTY_PAUSE,
        detail,
        at: Date.now(),
        episodeElapsedMs: typeof prior.episodeElapsedMs === "number" ? prior.episodeElapsedMs : 0,
      },
      (meta ?? { runId, harnessVersion: harnessVersion(), startedAt: Date.now(), config: {} }) as never,
    );
  } finally {
    t.close();
  }
}

/** Write a termination through the runner's own writer. */
function endMember(runId: string, reason: TerminationReason, detail: string | undefined): void {
  const t = new Trajectory(runDir(runId));
  try {
    t.setTermination(runId, reason, detail);
  } finally {
    t.close();
  }
}

/**
 * One party, as one attempt (docs/proposals/GROUP-PLAY.md §1): every
 * member's account free, the stager before a fresh launch, the members
 * launched in one pass, and the fate of `runParty` written through the
 * runner's own writers. A party is never retried in place or put on the
 * defer ladder: a pause leaves it for the supervisor to resume whole.
 */
async function attemptParty(party: readonly Attempt[], opts: { deadline: number | undefined }): Promise<void> {
  const id = party[0]!.spec.party!.id;
  // Every account, before anything is touched: half a party cannot start.
  for (const a of party) {
    if (!(await awaitAccount(a.spec, opts.deadline, false))) {
      say(`party ${id}: account ${a.spec.account ?? "RUNNER"} of ${a.spec.party!.member} is not free — not launching any member`);
      return;
    }
  }
  const resume = party.every((a) => a.resume);
  if (resume) {
    for (const a of party) {
      const owner = liveOwnerOf(join(REPO_ROOT, RUNS_DIR), a.spec.runId);
      if (owner !== null) {
        say(`party ${id}: resume of ${a.spec.runId} refused, the run has a live owner — ${owner}`);
        record({ runId: a.spec.runId, model: a.spec.model, outcome: "unknown", detail: `party resume refused, live owner: ${owner}` });
        return;
      }
    }
  }
  // The party's world: one for the whole attempt, its own again on a resume.
  const w = await openWorld(
    party.map((a) => a.spec),
    resume,
    { mode: worldsMode, launcher: worldLauncherHere, runDir },
  );
  if ("refused" in w) {
    for (const a of party) noWorld(a.spec, w.refused);
    return;
  }
  const world = w.world;
  try {
    await runPartyOn(party, id, resume, world);
  } finally {
    await settleWorld(world, party.map((a) => a.spec.runId), `party ${id}'s attempt is over`);
  }
}

async function runPartyOn(party: readonly Attempt[], id: string, resume: boolean, world: ActiveWorld | undefined): Promise<void> {
  const bySpec = new Map(party.map((a) => [a.spec.runId, a]));
  const specOf = (m: PartyMemberRun): Resolved => bySpec.get(m.runId)!.spec;
  const members: PartyMemberRun[] = party.map((a) => ({ member: a.spec.party!.member, runId: a.spec.runId, resume: a.resume }));
  say(`party ${id}: ${resume ? "resuming" : "launching"} ${members.map((m) => `${m.member} as ${m.runId}`).join(", ")}`);
  // Each member's character guid, as the stager reports it; written into
  // every member's campaign file before any member launches.
  let staged: StagedGuid[] | undefined;
  const outcome = await runParty<EpisodeExit>(members, {
    ...(resume
      ? {}
      : {
          stage: async () => {
            const r = await partyStager.stage(stageRequestOf(party.map((a) => a.spec)), stagingAbort.signal, world !== undefined ? stagingEnvOf(world.id, soapPort()) : undefined);
            if (r.ok) staged = r.members;
            return r;
          },
        }),
    launch: async (m) => {
      const spec = specOf(m);
      await freeSession(spec, m.resume ? "pre-resume hygiene" : "pre-launch hygiene", false);
      if (!m.resume && spec.campaignFile !== undefined) writeCampaignFile(join(REPO_ROOT, RUNS_DIR, spec.runId), stagedCampaignFile(spec.campaignFile, staged));
      say(`launch ${spec.model} as ${spec.runId} (party ${id}, ${m.member})${m.resume ? " (--resume)" : ""}`);
      return startPartyEpisode(spec, m.resume, world);
    },
    verdict: (m, exit) => classify(specOf(m), exit) as MemberVerdict,
    end: (m, reason, detail) => endMember(m.runId, reason as TerminationReason, detail),
    // The party's end, written where the member's own runner looks for it
    // (`runner/src/end-request.ts`): it ends through its own wind-down.
    requestEnd: (m, reason, detail) => {
      try {
        writeEndRequest(runDir(m.runId), { reason, detail });
      } catch (e) {
        say(`party ${id}: could not ask ${m.member} (${m.runId}) to end — ${e instanceof Error ? e.message : String(e)}; it is stopped after the grace`);
      }
    },
    endGraceMs: PARTY_END_GRACE_MS,
    repause: (m, detail) => repauseMember(m.runId, detail),
    launchFailed: (m, detail) => {
      const spec = specOf(m);
      const dir = join(REPO_ROOT, RUNS_DIR, spec.runId);
      if (existsSync(join(dir, "meta.json"))) return;
      try {
        writeLaunchFailure(dir, spec, detail, { harnessVersion: launchStamp(spec) });
      } catch (e) {
        say(`launch-failed ${spec.runId}: could not record the attempt — ${e instanceof Error ? e.message : String(e)}`);
      }
    },
    endOwnPause: (m, v) => {
      const spec = specOf(m);
      const lapse = classifyLapse({ episode: spec.episode, pause: { reason: v.reason }, staleForMs: null });
      const reason = lapse.reason ?? "attempt-failed";
      endMember(m.runId, reason, lapse.detail);
      return reason;
    },
    stopping: () => stopping,
    resumeOnPause: party[0]!.spec.resumeOnPause,
    graceMs: CHILD_TERM_GRACE_MS,
    log: say,
  });
  for (const a of party) {
    const m = a.spec.party!.member;
    const v = outcome.verdicts[m];
    const wrote = outcome.written.find((w) => w.member === m)?.wrote;
    const level = readLevel(a.spec.runId);
    record({
      runId: a.spec.runId,
      model: a.spec.model,
      outcome: v?.kind === "launch-failed" ? "launch-failed" : v?.kind === "paused" && wrote === undefined ? "paused-operator" : "done",
      ...(level !== undefined ? { level } : {}),
      detail: `party ${id} ${outcome.fate}${outcome.trigger !== undefined ? ` (${outcome.trigger.member}: ${outcome.trigger.reason})` : ""}; ${m}: ${v === undefined ? "?" : `${v.kind}${v.kind === "terminated" || v.kind === "paused" ? ` ${v.reason}` : ""}`}${wrote !== undefined ? `; wrote ${wrote}` : ""}`,
    });
    // A member paused on its provider keeps its session for an in-place
    // retry, which a party never makes: the account goes back now.
    if (v?.kind === "paused") await freeSession(a.spec, `party ${outcome.fate}`, false);
  }
}

/**
 * A roster whose two entries are the sides of one arena match, side a first,
 * or null for any other. Refused when it is anything but one whole match.
 */
export function matchOfRoster(specs: readonly Resolved[]): { id: string } | null {
  const sides = specs.flatMap((s) => s.campaignFile?.arena ?? []);
  if (sides.length === 0) return null;
  if (specs.length !== 2 || sides.length !== 2) throw new Error("a match roster holds its two sides and nothing else");
  const former = specs.find((s) => s.episode !== ARENA_EPISODE_ID);
  if (former !== undefined) throw new Error(`a match is played as ${ARENA_EPISODE_ID}, and this roster's is ${former.episode ?? "no episode"}`);
  if (sides[0]!.match !== sides[1]!.match || sides[0]!.side !== "a" || sides[1]!.side !== "b") throw new Error("a match roster holds side a, then side b, of one match");
  return { id: sides[0]!.match };
}

/**
 * One arena match, as one attempt: both sides on one world, each staged,
 * launched together, refereed (`arena-referee.ts`) and ended together, and
 * the row written. Never retried or resumed here: a match cut short is void,
 * and the supervisor plays the pair again.
 */
async function attemptMatch(id: string, specs: readonly Resolved[], opts: { deadline: number | undefined }): Promise<void> {
  const runs = join(REPO_ROOT, RUNS_DIR);
  for (const spec of specs) if (!(await awaitAccount(spec, opts.deadline, false))) return;
  const w = await openWorld(specs, false, { mode: worldsMode, launcher: worldLauncherHere, runDir });
  if ("refused" in w) {
    for (const s of specs) noWorld(s, w.refused);
    return;
  }
  try {
    await playMatch(id, specs, w.world, runs);
  } finally {
    await settleWorld(w.world, specs.map((s) => s.runId), `match ${id} is over`);
  }
}

/**
 * Leave a match's world one arena to draw. Only the reload touches the
 * running server, on its world thread between two ticks: it reads the
 * templates' rows again, and neither a queue nor an arena still closing holds
 * one (docs/EPISODES.md, `arena-five`).
 */
async function setArena(map: number, world: ActiveWorld | undefined): Promise<void> {
  const soap = soapFromEnv(world !== undefined ? { ...process.env, ...stagingEnvOf(world.id, soapPort()) } : process.env);
  const db = await mysqlWorldDb();
  try {
    await db.onlyArena!(map, () => soap.execute(".reload battleground_template"));
  } finally {
    await db.close();
  }
}

async function playMatch(id: string, specs: readonly Resolved[], world: ActiveWorld | undefined, runs: string): Promise<void> {
  const startedAt = Date.now();
  const at = (s: ArenaMatchSide): number => (s === "a" ? 0 : 1);
  const failBoth = (detail: string): void => {
    say(`match ${id}: ${detail}`);
    for (const spec of specs) {
      record({ runId: spec.runId, model: spec.model, outcome: "launch-failed", detail });
      const dir = join(runs, spec.runId);
      if (existsSync(join(dir, "meta.json"))) continue;
      try {
        writeLaunchFailure(dir, spec, detail, { harnessVersion: launchStamp(spec) });
      } catch (e) {
        say(`launch-failed ${spec.runId}: could not record the attempt — ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  };
  // Both sides before either launches: a side whose opponents are not standing there has no match.
  // At once: a side takes minutes to stage, on accounts and names of its own.
  const staged = await Promise.all(
    specs.map((spec) => {
      say(`stage ${spec.runId}: ${spec.campaignFile!.fanout!.members.map((m) => `${m.character} on ${m.account}`).join(", ")}`);
      return partyStager.stage(fanoutStageRequestOf(spec), stagingAbort.signal, world !== undefined ? stagingEnvOf(world.id, soapPort()) : undefined);
    }),
  );
  // A stop is no attempt: nothing was launched, and the pair is played at the next start.
  if (stopping) return say(`match ${id}: the roster is stopping — nothing launched`);
  const files: CampaignFile[] = [];
  for (const [i, s] of staged.entries()) {
    const spec = specs[i]!;
    if (!s.ok) return failBoth(`staging ${spec.runId}: ${s.reason}`);
    if (s.detail !== undefined) say(`staged ${spec.runId}: ${s.detail}`);
    files.push(stagedFanoutFile(spec.campaignFile!, s.members));
  }
  // Before anyone launches, so nothing a side does can bear on it.
  const arenas = drawArenas(specs[0]!.campaignFile!.arena!.maps ?? ARENA_MAP_IDS, ARENA_FORMAT.rounds);
  say(`match ${id}: rounds on maps ${arenas.join(", ")}`);
  const guids = files.map((f) => f.fanout!.members.flatMap((m) => m.guid ?? []));
  const exits: Partial<Record<ArenaMatchSide, SideExit>> = {};
  const raw = new Map<string, EpisodeExit>();
  const handles: EpisodeHandle[] = [];
  const exited: Promise<void>[] = [];
  for (const side of ARENA_SIDES) {
    const spec = specs[at(side)]!;
    const file = files[at(side)]!;
    files[at(side)] = { ...file, arena: { ...file.arena!, opponents: guids[1 - at(side)]! } };
    await freeSession(spec, "pre-launch hygiene", false);
    writeCampaignFile(runDir(spec.runId), files[at(side)]!);
  }
  for (const side of ARENA_SIDES) {
    const spec = specs[at(side)]!;
    say(`launch ${spec.model} as ${spec.runId} (match ${id}, side ${side})`);
    const handle = await startPartyEpisode(spec, false, world);
    handles.push(handle);
    exited.push(
      handle.exited.then((exit) => {
        raw.set(spec.runId, exit);
        const v = classify(spec, exit);
        const reason = v.kind === "terminated" || v.kind === "paused" ? v.reason : v.kind;
        const detail = v.kind === "paused" ? v.reason : `${reason}${v.detail !== undefined ? `: ${v.detail}` : ""}`;
        exits[side] = { kind: exitKindOf(reason), detail: `side ${side}'s run ended: ${detail}` };
        say(`match ${id}: side ${side} (${spec.runId}) exited, ${detail}`);
      }),
    );
  }
  const rowNow = (rounds: readonly ArenaRound[], voided: ArenaMatch["void"]): ArenaMatch | null => {
    const [a, b] = specs.map((spec, i) => sideRowOf(runDir(spec.runId), { runId: spec.runId, entrant: spec.ref ?? spec.model, file: files[i]! }));
    if (a == null || b == null) return null;
    return matchRowOf({ id, startedAt, endedAt: Date.now(), format: ARENA_FORMAT, arenas, staging: files[0]!.staging ?? null, sides: { a, b }, rounds, void: voided });
  };
  let stated = false;
  const state = (rounds: readonly ArenaRound[]): void => {
    try {
      const row = rowNow(rounds, { reason: "harness-fault", side: null, detail: "the match's job was gone before it ended" });
      if (row === null) return;
      writeArenaState(runs, row);
      stated = true;
    } catch (e) {
      say(`match ${id}: its state could not be written — ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const beat = setInterval(() => beatArenaState(runs, id), ARENA_BEAT_MS);
  const result = await referee({
    format: ARENA_FORMAT,
    firstSide: specs[0]!.campaignFile!.arena!.first ?? "a",
    arenas,
    setArena: (map) => setArena(map, world),
    side: (s) => {
      const st = readArenaSide(runDir(specs[at(s)]!.runId));
      if (!stated && st !== null) state([]);
      return st;
    },
    order: (s, o) => writeArenaOrder(runDir(specs[at(s)]!.runId), o),
    exited: (s) => exits[s] ?? null,
    stopping: () => stopping,
    progress: state,
    log: (line) => say(`match ${id}: ${line}`),
    now: Date.now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  }).finally(() => clearInterval(beat));
  // The row first: whatever is stopping this process may not wait for the runs to wind down.
  const row = rowNow(result.rounds, result.void);
  if (row !== null) {
    try {
      say(`match ${id}: row ${writeArenaMatch(runs, row)}${row.void !== null ? ` — void, ${row.void.reason}` : ""}`);
      dropArenaState(runs, id);
    } catch (e) {
      // Left beside it, the state file still tells the match as void.
      say(`match ${id}: its row could not be written — ${e instanceof Error ? e.message : String(e)}`);
    }
  } else say(`match ${id}: no row, a side's run never came up`);
  for (const [i, spec] of specs.entries()) {
    if (exits[ARENA_SIDES[i]!] !== undefined || stopping) continue;
    try {
      writeEndRequest(runDir(spec.runId), { reason: "match-over", detail: result.void !== null ? `the match is void: ${result.void.detail ?? result.void.reason}` : "every round of the match is ruled" });
    } catch (e) {
      say(`match ${id}: could not ask ${spec.runId} to end — ${e instanceof Error ? e.message : String(e)}; it is stopped after the grace`);
    }
  }
  const over = Promise.all(exited);
  const inTime = await Promise.race([over.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), PARTY_END_GRACE_MS).unref())]);
  if (!inTime) for (const h of handles) void h.stop(CHILD_TERM_GRACE_MS);
  await over;
  for (const spec of specs) {
    const exit = raw.get(spec.runId)!;
    const v = classify(spec, exit);
    if (v.kind === "launch-failed") {
      recordUnlaunched(runDir(spec.runId), spec, exit, `match ${id}: the run never came up`, { resume: false, harnessVersion: launchStamp(spec) });
    } else if (v.kind !== "terminated") {
      // Never resumed: a match is played once, so its run ends here whatever paused it.
      const lapse = classifyLapse({ episode: spec.episode, pause: { reason: v.kind === "paused" ? v.reason : "offline" }, staleForMs: null });
      endMember(spec.runId, lapse.reason ?? "attempt-failed", lapse.detail);
    }
    const level = readLevel(spec.runId);
    record({ runId: spec.runId, model: spec.model, outcome: "done", ...(level !== undefined ? { level } : {}), detail: `match ${id}${result.void !== null ? ` void: ${result.void.detail ?? result.void.reason}` : ""}; ${v.kind === "terminated" || v.kind === "paused" ? v.reason : v.kind}` });
    await freeSession(spec, `match ${id} is over`, false);
  }
}

function computeDeadline(until: string | undefined, maxHours: number | undefined): number | undefined {
  const now = Date.now();
  const candidates: number[] = [];
  if (until !== undefined) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(until);
    if (m === null) throw new Error(`--until wants HH:MM, got ${until}`);
    const d = new Date();
    d.setHours(Number(m[1]), Number(m[2]), 0, 0);
    // Overnight script: a time already past means tomorrow.
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    candidates.push(d.getTime());
  }
  if (maxHours !== undefined) {
    if (!Number.isFinite(maxHours) || maxHours <= 0) throw new Error(`--max-hours wants a positive number`);
    candidates.push(now + maxHours * 3_600_000);
  }
  return candidates.length === 0 ? undefined : Math.min(...candidates);
}

async function main(): Promise<void> {
  const args = parseArgs(Bun.argv.slice(2));
  if (args.roster === undefined) {
    console.error("run-roster: a roster JSON file path is required");
    usage();
    process.exit(2);
  }
  const rosterPath = args.roster;
  if (!existsSync(rosterPath)) {
    console.error(`run-roster: no such roster file: ${rosterPath}`);
    process.exit(2);
  }
  const raw = JSON.parse(readFileSync(rosterPath, "utf8")) as unknown;
  if (!Array.isArray(raw)) {
    console.error(`run-roster: ${rosterPath} must contain a JSON array of specs`);
    process.exit(2);
  }
  if (args.date !== undefined && !/^\d{8}$/.test(args.date)) {
    console.error(`run-roster: --date wants YYYYMMDD, got ${args.date}`);
    process.exit(2);
  }
  const stampToday = args.date ?? dateStamp();
  let specs = resolve(raw as RosterSpec[], stampToday);
  const skip = new Set(args.skip);
  if (skip.size > 0) {
    const before = specs.length;
    specs = specs.filter((s) => !skip.has(s.model));
    say(`skipping ${before - specs.length} model(s): ${[...skip].join(", ")}`);
  }
  const deadline = computeDeadline(args.until, args.maxHours);
  // --loop with no deadline used to be refused, on the theory that an
  // unbounded loop is always an operator mistake. The fleet-as-a-service shape
  // makes it the normal case: the supervisor is up while the machine
  // is up and steering is done through the config store, not by a wall clock. The
  // stop conditions remain available as optional caps.
  if (args.loop && deadline === undefined) {
    say("--loop with no --until/--max-hours: looping until stopped (SIGTERM/SIGINT, or the job is disabled)");
  }
  logPath = args.log ?? join(REPO_ROOT, RUNS_DIR, `roster-${stampToday}.jsonl`);
  runPodsMode = args.runPods;
  worldsMode = args.worlds;
  const party = partyOfRoster(specs);
  const match = matchOfRoster(specs);
  if (match !== null && args.loop) {
    console.error(`run-roster: match ${match.id} is one attempt — a match roster does not --loop`);
    process.exit(2);
  }
  if (party !== null && args.loop) {
    console.error(`run-roster: party ${party.id} is one attempt — a party roster does not --loop`);
    process.exit(2);
  }

  let pending: Attempt[] = [];
  for (const spec of specs) {
    const row = readRunRow(spec.runId);
    if (args.resumeRoster && row !== undefined) {
      if (row.termination_reason !== null && row.termination_reason !== "") {
        say(
          `skip ${spec.model} (${spec.runId}): already terminated ${row.termination_reason}` +
            ` (cycle 1 only — under --loop it gets a fresh -cN next cycle)`,
        );
        if (!args.dryRun) {
          record({
            runId: spec.runId,
            model: spec.model,
            outcome: "skipped",
            ...(readLevel(spec.runId) !== undefined ? { level: readLevel(spec.runId)! } : {}),
            detail: `resume-roster: already terminated ${row.termination_reason}; kept in the rotation for later loop cycles`,
          });
        }
        pending.push({ spec, resume: false, doneCycle1: true });
        continue;
      }
      say(
        `resume-roster: ${spec.model} (${spec.runId}) will continue with --resume` +
          (row.pause_reason !== null && row.pause_reason !== "" ? ` (paused ${row.pause_reason})` : ""),
      );
      pending.push({ spec, resume: true });
      continue;
    }
    const fresh = planFreshLaunch({
      runId: spec.runId,
      // Launch files alone (a campaign.json a failed launch left) are not a
      // run: the next launch onto that id overwrites them, as the runner does.
      dirExists: !holdsOnlyLaunchFiles(runDir(spec.runId)),
      resumeRoster: args.resumeRoster === true,
    });
    if (fresh.kind === "skip") {
      say(`skip ${spec.model} (${spec.runId}): ${fresh.reason} (cycle 1 only — under --loop it gets a fresh -cN next cycle)`);
      if (!args.dryRun) {
        record({ runId: spec.runId, model: spec.model, outcome: "skipped", detail: fresh.reason });
      }
      pending.push({ spec, resume: false, doneCycle1: true });
      continue;
    }
    if (args.resumeRoster && row === undefined) {
      say(
        `resume-roster: no existing run for ${spec.runId} — launching fresh` +
          ` (if you expected a resume, the date stamp moved: pass --date <the original YYYYMMDD>)`,
      );
    }
    pending.push({ spec, resume: false });
  }

  const doneAlready = pending.filter((a) => a.doneCycle1 === true).length;
  say(
    `roster ${rosterPath}: ${pending.length} episode(s)` +
      (doneAlready > 0 ? ` (${doneAlready} skipped for cycle 1 — already terminated, or the run id is taken; kept for later --loop cycles)` : "") +
      `, log ${logPath}` +
      (deadline !== undefined ? `, stop launching at ${new Date(deadline).toLocaleString()}` : ", no wall-clock budget"),
  );

  if (args.dryRun) {
    console.log("\n--- plan (dry run; nothing launched, nothing logged) ---");
    if (party !== null) {
      console.log(
        `\nparty ${party.id}: ${party.size} members launched together after the stager (bun ${STAGER_SCRIPT} --request -), on a fresh launch only;` +
          `\n      the first member to leave the world ends the others (party-ended, or the end reason it reached) or pauses them (party-paused); a shared stop pauses all`,
      );
    }
    for (const [i, a] of pending.entries()) {
      const s = a.spec;
      // A resumed episode reloads identity from meta.json; the derived values
      // here would be a lie, so show what it will actually use.
      const cli = entryOf(s.driver).credential;
      const endpoint =
        entryOf(s.driver).endpoint
          ? `   apiBase   ${s.apiBase} (key env ${s.apiKeyEnv})\n` +
            (entryOf(s.driver).routing && isOpenRouterBase(s.apiBase)
              ? `   routing   ${routingLabel(resolveRouting(s.routing, undefined, s.model, { effort: s.effort }))}${s.routing === undefined ? " [default: the model author's own provider]" : ""}\n`
              : "")
          : cli !== undefined
            ? `   endpoint  ${cli.describe(s.placedOn?.env)} (no api-base/api-key-env)\n`
            : "";
      const cycle1 = a.doneCycle1 === true ? " [cycle 1 skipped (already terminated, or its run id is taken) — launches fresh from cycle 2 under --loop]" : "";
      const identity = a.resume
        ? `   identity  from ${join(RUNS_DIR, s.runId, "meta.json")} (character ${metaCharacter(s.runId) ?? "unknown"})`
        : `   driver    ${s.driver}, account ${s.account ?? "RUNNER (runner default)"}, effort ${s.effort ?? "unset (provider default)"}` +
          (s.compactWindow !== undefined ? `, compact window ${s.compactWindow}` : "") +
          "\n" +
          `   character named by the model at createSession; ${startLine(s)}\n` +
          endpoint +
          `   episodeMs ${s.episodeMs === null ? "disabled (no wall clock)" : `${s.episodeMs} (${s.episodeMs / 60_000}m)`}` +
          (s.objective !== undefined ? `\n   objective ${s.objective}  [UNSCORED]` : "") +
          (s.wikiCoords ? `\n   wiki coords served (unscored-lane setting; see docs/METHODOLOGY.md)` : "") +
          (s.wiki ? "" : `\n   NO reference wiki: no search_reference tool, and the prompt does not name it`) +
          (watchdogsJson(s) !== undefined ? `\n   watchdogs ${watchdogsJson(s)}` : "") +
          (s.maxToolCalls !== undefined ? `\n   maxTools  ${s.maxToolCalls}` : "");
      const launch = (() => {
        const choice = chooseLauncher({ runPods: runPodsMode, onCluster: CONTAINER && K8sClient.inCluster() !== null, launch: s.launch, driver: s.driver });
        if (s.launch === undefined) return choice.kind === "pod" ? `\n   launch    run pod, image (release) — every ${s.driver} episode is one on the cluster` : "";
        const how = choice.kind === "refused" ? `REFUSED — ${choice.reason}` : choice.kind === "pod" ? `run pod, image ${s.launch.image ?? "(release)"}, command ${s.launch.command?.join(" ") ?? "(this runner)"}` : `child process (image-less arm; policy.runPods ${runPodsMode})`;
        return `\n   launch    ${how}`;
      })();
      console.log(
        `\n${i + 1}. ${s.model}${cycle1}\n   runId     ${s.runId}\n${identity}${launch}\n   pre-launch: DELETE /session with ${s.runId}'s stored token ${CONTAINER ? "(direct fetch to the module)" : "via docker compose exec -T runner"}\n   argv      ${episodeArgv(s, a.resume, { container: CONTAINER }).join(" ")}`,
      );
    }
    if (args.freeTokens.length > 0) {
      console.log(`\npre-roster: DELETE /session for tokens ${args.freeTokens.join(", ")}`);
    }
    if (args.loop) {
      console.log(
        `\nloop: after the last entry the roster starts over until the budget is spent, with a` +
          `\n      ${CYCLE_GAP_MS / 60_000}m gap between cycles (never spins faster than the backoff).` +
          `\n      A HEALTHY spec gets a fresh burn sample under a -cN run id each cycle:` +
          `\n      ${pending.map((a) => forCycle(a.spec, 2).runId).join(", ")}` +
          `\n      A spec that deferred rate-limited does NOT get a fresh -cN: it is skipped while` +
          `\n      cooling and then RESUMED on its own run id in place (backoff ${DEFER_LADDER}, escalating;` +
          `\n      tainted out of the rotation after ${DEFER_TAINT_AFTER} consecutive defers).`,
      );
    }
    console.log(
      `\nguard:  an entry waits (poll ${ACCOUNT_WAIT_POLL_MS / 60_000}m, give up after ${ACCOUNT_WAIT_MAX_MS / 60_000}m)` +
        ` while another run holds its account — no termination row\n        and a write in the last` +
        ` ${LIVE_TRAJECTORY_MS / 60_000}m. Never frees another run's session.` +
        `\n        accounts in this roster: ${[...new Set(pending.map((a) => a.spec.account ?? "RUNNER (default)"))].join(", ")}`,
    );
    console.log(
      `\npolicy: terminated -> done | paused rate-limited/quota-exhausted with <${EARLY_TURN_THRESHOLD} turns -> defer` +
        `\n        (turns that could not be counted are not early: the pause is retried in place)` +
        `\n        claude-code and codex entries never defer (no per-provider pools to wait on)` +
        `\n        mid-episode pause -> --resume with backoff ${RESUME_LADDER}, then defer` +
        `\n        deferred spec -> per-spec backoff (${DEFER_LADDER}, escalating): skipped while cooling,` +
        `\n        then RESUMED in place on its own run id (never relaunched fresh at L1); TAINTED` +
        `\n        (dropped from the rotation) on consecutive defer ${DEFER_TAINT_AFTER}. Resume` +
        `\n        restores trajectory + scratchpad but NOT level — a rotation-mate's fresh launch wipes` +
        `\n        the shared account, so a resumed character is recreated at level 1.` +
        `\n        non-loop retry queue: up to ${MAX_RETRY_CYCLES} cycle(s), ${CYCLE_GAP_MS / 60_000}m gap before each (loop mode` +
        `\n        resumes in the rotation instead)` +
        `\n        a pause whose provider stated its reset -> no in-place retry, no retry cycle and no defer:` +
        `\n        the spec waits for the reset once, and the supervisor resumes it then` +
        `\n        roster log: ${logPath}`,
    );
    return;
  }

  process.on("SIGINT", () => requestStop("SIGINT"));
  process.on("SIGTERM", () => requestStop("SIGTERM"));

  // A party is one attempt over all its entries: launched together, once,
  // never looped, never retried or deferred here (`attemptParty`).
  if (party !== null) {
    if (pending.every((a) => a.doneCycle1 === true)) {
      say(`party ${party.id}: every member is already done — nothing to launch`);
    } else if (pending.some((a) => a.doneCycle1 === true) || pending.some((a) => a.resume) !== pending.every((a) => a.resume)) {
      const states = pending.map((a) => `${a.spec.party!.member} ${a.doneCycle1 === true ? "done" : a.resume ? "paused" : "fresh"}`).join(", ");
      say(`party ${party.id}: its members are not in one state (${states}) — a party launches or resumes whole; nothing launched`);
      for (const a of pending) record({ runId: a.spec.runId, model: a.spec.model, outcome: "skipped", detail: `party ${party.id} not whole: ${states}` });
    } else if (!stopping && !drainSeen() && (deadline === undefined || Date.now() < deadline)) {
      if (await awaitUsageBudget(pending[0]!.spec, deadline)) await attemptParty(pending, { deadline });
    }
    say("roster complete");
    return;
  }

  // A match is one attempt over its two entries, the same way (`attemptMatch`).
  if (match !== null) {
    if (pending.some((a) => a.resume || a.doneCycle1 === true)) {
      say(`match ${match.id}: it has been played, or cut short — a match is never resumed; nothing launched`);
    } else if (!stopping && !drainSeen() && (deadline === undefined || Date.now() < deadline)) {
      if ((await awaitUsageBudget(pending[0]!.spec, deadline)) && (await awaitUsageBudget(pending[1]!.spec, deadline))) {
        await attemptMatch(match.id, pending.map((a) => a.spec), { deadline });
      }
    }
    say("roster complete");
    return;
  }

  // Stale sessions from hand-started runs hold the shared account too.
  for (const token of args.freeTokens) {
    await freeSession({ runId: token, model: "(external)" }, "pre-roster account release", false);
  }

  // Defer state, keyed on each spec's stable (cycle-1) run id. This is the one
  // source of truth for what is backed off: the retry queue below is derived
  // from it at loop exit, so a spec can never be both relaunched fresh AND
  // retried (the old code pushed to `queue` while the spec also stayed in the
  // rotation — double-booking that spawned a fresh L1 -cN every cycle).
  // Persisted across process restarts (see the defer sidecar section): without
  // this, a supervisor restart or a config edit would hand a spec sitting
  // on a 6h backoff a `fresh` plan and start the hammering over at rung 1.
  // Loaded unconditionally, not just under --resume-roster: the sidecar is
  // scoped by the --log path (which carries the date stamp), so it can only
  // exist if a previous process for THIS roster and date wrote it — and the
  // fleet's respawn path decides --resume-roster from the jsonl's existence,
  // which is exactly the case we must not miss.
  const deferred = loadDefers(logPath);
  if (deferred.size > 0) {
    say(
      `reloaded defer state for ${deferred.size} spec(s) from ${deferSidecarPath(logPath)}` +
        ` (${[...deferred.values()].filter((e) => e.tainted === true).length} tainted)`,
    );
  }
  const roster: Attempt[] = [...pending];
  /** Dropped from the rotation this process; reported at exit. */
  const taintedModels = new Set<string>();

  /** Prune tainted specs out of the rotation, once, loudly. */
  const pruneTainted = (): void => {
    const keep: Attempt[] = [];
    for (const a of pending) {
      const entry = deferred.get(a.spec.runId);
      if (entry?.tainted === true) {
        if (!taintedModels.has(a.spec.model)) {
          taintedModels.add(a.spec.model);
          say(
            `TAINTED ${a.spec.model} (${a.spec.runId}): ${entry.defers} consecutive defers (${entry.reason})` +
              ` — the whole ${DEFER_LADDER} ladder is spent, dropping it from the rotation for this roster process`,
          );
          record({
            runId: entry.runId,
            model: a.spec.model,
            outcome: "tainted",
            detail: `${entry.defers} consecutive defers; last reason ${entry.reason}; removed from the rotation`,
          });
        }
        continue;
      }
      keep.push(a);
    }
    pending = keep;
  };

  pruneTainted();
  for (let cycle = 1; ; cycle++) {
    // Cycle 1 is the roster as written (so a non-loop run is byte-identical to
    // before; the map is empty, so every spec plans `fresh`). Later cycles give
    // each *healthy* spec a fresh run under a -cN run id — reusing the id would
    // append to one trajectory and overwrite the run row classify() reads.
    // A fresh episode wipes the account's characters first, so a cycle-N burn
    // sample starts at level 1 whatever the model names its new one. Loop mode
    // burns tokens; it does not accumulate progress.
    //
    // A spec that deferred (rate-limited) does NOT get a fresh -cN here: it is
    // either skipped (still cooling) or resumed in place. freeCycle only needs
    // to dodge collisions among the specs that will actually launch fresh.
    const freshBases = pending.filter((a) => !deferred.has(a.spec.runId)).map((a) => a.spec);
    const n = cycle === 1 ? 1 : freeCycle(freshBases.length > 0 ? freshBases : pending.map((a) => a.spec), cycle);
    if (cycle > 1) say(`loop cycle ${n}: restarting the roster (${pending.length} episode(s))`);
    let launched = 0;
    let cooling = 0;
    let earliest: number | undefined;
    for (const a of pending) {
      if (stopping || drainSeen()) break;
      const plan = planCycle(deferred.get(a.spec.runId), a.doneCycle1 === true, cycle, Date.now());
      // Cycle 1 already ran for this spec (--resume-roster found it terminated).
      // No nap is owed for it either: planGap only counts cooling specs.
      if (plan.kind === "already-done") continue;
      // Belt and braces: pruneTainted() normally removes these before the cycle
      // starts, but an explicit guard here means a tainted plan can never fall
      // through the fresh/resume ternary below and launch the model anyway.
      if (plan.kind === "tainted") continue;
      if (plan.kind === "skip") {
        cooling++;
        earliest = earliest === undefined ? plan.until : Math.min(earliest, plan.until);
        say(`hold ${a.spec.model} (${a.spec.runId}): ${plan.reason}, backing off until ${stamp(plan.until)}`);
        // Positive evidence in the log that the spec was HELD (not silently
        // dropped, not relaunched) — otherwise the fix is invisible to post-run
        // analysis, which would only see fewer `deferred` rows than before.
        record({
          runId: a.spec.runId,
          model: a.spec.model,
          outcome: "skipped",
          detail: `held ${plan.reason}; backing off until ${stamp(plan.until)}`,
        });
        continue;
      }
      // A deferred spec resumes its stored run id in place instead of spawning
      // a fresh L1 -cN — this is the "resume, don't recreate" Mark asked for.
      // Honesty (§C): resume restores that run's trajectory and scratchpad, but
      // NOT its level — a rotation-mate's fresh launch wipes every character on the
      // shared account (run.ts hygiene, which we cannot change from here), so a
      // resumed run recreates its character at level 1. For a 0-turn rate-limit
      // there was nothing to preserve anyway; for a real-turns pause the model
      // keeps its own context but restarts its climb.
      const target =
        plan.kind === "resume" ? { ...a.spec, runId: plan.runId } : cycle === 1 ? a.spec : forCycle(a.spec, n);
      const resume = plan.kind === "resume" ? true : cycle === 1 ? a.resume : false;
      // The deadline check goes *after* the plan so a budget-stop logs the id
      // that would actually have launched (the -cN in a later loop cycle), not
      // the base id.
      if (deadline !== undefined && Date.now() >= deadline) {
        say(`wall-clock budget reached — not launching ${a.spec.model}`);
        record({ runId: target.runId, model: a.spec.model, outcome: "budget-stop", detail: "not launched" });
        continue;
      }
      if (plan.kind === "resume") {
        say(`resume ${a.spec.model}: retrying paused run ${plan.runId} in place (was ${plan.reason})`);
        record({
          runId: target.runId,
          model: a.spec.model,
          outcome: "retry",
          detail: `resuming in place after ${plan.reason}; resume restores trajectory + scratchpad, not level`,
        });
      }
      if (!(await awaitUsageBudget(target, deadline))) break;
      launched++;
      const res = await attemptSpec(target, { resume, deadline, dryRun: false });
      if (res === "defer") {
        const reason = readRunRow(target.runId)?.pause_reason ?? "rate-limited";
        deferred.set(a.spec.runId, nextDefer(deferred.get(a.spec.runId), Date.now(), target.runId, reason));
      } else if (res !== "done") {
        deferred.set(a.spec.runId, resetDefer(deferred.get(a.spec.runId), res.resetAt, target.runId, res.reason));
      } else {
        // A completed episode clears the count: the ladder measures CONSECUTIVE
        // defers, so a model that gets one turn on the board starts over at 1m.
        deferred.delete(a.spec.runId);
      }
      saveDefers(logPath, deferred, false);
    }
    pruneTainted();
    if (!args.loop || stopping || drained) break;
    if (deadline !== undefined && Date.now() >= deadline) break;
    if (pending.length === 0) {
      say("nothing left to run (every entry already terminated or tainted) — ending the loop");
      break;
    }
    // A gap between cycles so the main loop can never spin faster than the
    // backoff: without it, a whole roster of saturated free models would 429 in
    // seconds and immediately loop. When every remaining spec is cooling, sleep
    // exactly until the earliest is due; when the cycle was a pure no-op (every
    // entry skipped as already-terminated) there is nothing to wait FOR, so go
    // straight round again instead of napping 10m against a lie.
    const gap = planGap(launched, cooling, earliest, Date.now(), cycle + 1);
    if (gap.kind === "none") say(gap.why);
    else await nap(gap.ms, deadline, gap.why);
    if (stopping || drainSeen() || (deadline !== undefined && Date.now() >= deadline)) break;
  }

  // Only *reached* in non-loop runs (a --loop run exits this point only on
  // stop or deadline, both of which disable the loop below); a looped run has
  // already been resuming these in place, cycle after cycle.
  let queue = retryQueueOf(roster, deferred);

  for (let cycle = 1; cycle <= MAX_RETRY_CYCLES && queue.length > 0 && !stopping && !drainSeen(); cycle++) {
    if (deadline !== undefined && Date.now() >= deadline) break;
    say(`retry cycle ${cycle}/${MAX_RETRY_CYCLES}: ${queue.length} deferred model(s)`);
    await nap(CYCLE_GAP_MS, deadline, `gap before retry cycle ${cycle}`);
    const next: Attempt[] = [];
    for (const a of queue) {
      if (stopping || drainSeen()) {
        next.push(a);
        continue;
      }
      if (deadline !== undefined && Date.now() >= deadline) {
        say(`wall-clock budget reached — not retrying ${a.spec.model}`);
        record({ runId: a.spec.runId, model: a.spec.model, outcome: "budget-stop", detail: "retry not launched" });
        next.push(a);
        continue;
      }
      const res = await attemptSpec(a.spec, { resume: true, deadline, dryRun: false });
      if (res === "defer") next.push(a);
      else if (res !== "done") {
        // Out of the queue, and the sidecar says why: keyed on the spec's
        // cycle-1 id, which the queue entry no longer carries.
        for (const [key, e] of deferred) {
          if (e.runId === a.spec.runId) deferred.set(key, resetDefer(e, res.resetAt, a.spec.runId, res.reason));
        }
      }
    }
    queue = next;
  }

  saveDefers(logPath, deferred, false);
  if (queue.length > 0) {
    say(`still deferred at exit: ${queue.map((a) => a.spec.model).join(", ")}`);
  }
  if (taintedModels.size > 0) {
    say(
      `tainted at exit (out of the rotation after ${DEFER_TAINT_AFTER} consecutive defers each): ` +
        [...taintedModels].join(", "),
    );
  }
  say("roster complete");
}

if (import.meta.main) {
  void main().catch((e: unknown) => {
    console.error(`run-roster: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
}
