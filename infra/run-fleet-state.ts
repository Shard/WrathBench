/**
 * What the fleet's files and processes SAY right now: where everything lives
 * under data/runs, fleet-state.json and the pause switch, the config re-read
 * for a reader, the deploy window's phase file, and the /proc answers.
 *
 * Imports run-fleet-config and run-fleet-plan; never run-fleet-status or the
 * entry point. It reads and resolves — it does not decide, print, or spawn.
 * main() reads several of these too (the defer ladder, run progress), which is
 * why they are here and not beside the status renderer.
 */

import { openRunDb } from "../runner/src/rundb";
import { characterSamplesOf, fanoutCharacters, fanoutLead, fanoutReadings, fanoutSessionDir, isFanoutRunDir, isV1RunDir, latestReading, readRunRow, readStateSamples, sessionDirOfRun } from "../runner/src/run-reader";
import { type FleetRead, readFleetConfig } from "../runner/src/config-read";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statfsSync, statSync } from "node:fs";
import { readCodexThread } from "../runner/src/codex-rollout";
import { DEFAULT_CODEX_HOME_ENV, driverEntry } from "../runner/src/drivers";
import type { CredentialStatus } from "./run-fleet-credentials";
import { HEARTBEAT_DEAD_MS } from "../runner/src/heartbeat";
import { progressSampleOf, progressVerdict, recordWrites, STUCK_DEFAULTS, stuckFlag } from "./inspect-run";
import { dirname, isAbsolute, join } from "node:path";
import type { EpisodeId } from "../runner/src/episodes";
import {
  type FleetConfig,
  type FleetJob,
  type JobSource,
  type JobSpawn,
  parseFleet,
  type PreflightRecord,
} from "./run-fleet-config";
import {
  type ConfigRejection,
  type EndedRun,
  type FleetPause,
  parsePauseSidecar,
  PAUSE_SIDECAR,
  type PausedListing,
} from "./run-fleet-plan";
import { type DeferEntry, deferSidecarPath, parseDefers } from "./run-roster";
import { type Campaign } from "../runner/src/campaigns";
import type { FleetServerView, FleetWorldView } from "../viewer/api-types-runner";
import { IMAGE_RECORD_FILE } from "./run-pod";
import { episodeRunsInPod } from "./episode-launcher";
import { runFactCache, type RunPodsMode, type WorldsMode } from "../runner/src/models";
import { readFleetRuns, type RunFact, type UnstampedRun } from "../runner/src/run-fact";

/** Set where the runner image runs the fleet or an episode: the chart's fleet, runner and run pods, and compose's `fleet` service; see run-roster's inContainer(). */
export const CONTAINER = process.env["WRATHBENCH_IN_CONTAINER"] === "1";
export const REPO_ROOT = dirname(import.meta.dir);
export const RUNS_DIR = join(REPO_ROOT, "data", "runs");
export const ROSTER_SH = join(REPO_ROOT, "infra", "run-roster.sh");
export const STATE_PATH = join(RUNS_DIR, "fleet-state.json");
/**
 * The deploy window's phase file (infra/k8s-deploy.sh): what the viewer's
 * /api/fleet serves as `server`. A window phase found here with the `.lock`
 * sibling FREE was left by a deploy that did not finish, and this process is
 * what clears it. The cluster window holds no lock; it keeps the fleet at 0.
 */
export const SERVER_STATE_PATH = join(RUNS_DIR, "server-state.json");
export const PAUSE_PATH = join(RUNS_DIR, "fleet-pause.json");
/** Terminated runs' facts, kept across restarts (`runFactCache`); safe to delete, which costs one cold read. */
export const RUN_FACTS_CACHE = join(RUNS_DIR, "run-facts.cache.json");

/**
 * Every run's facts, archive included, for a one-shot report (`--status`,
 * `--dry-run`): read once, and served from the supervisor's kept facts
 * wherever they still hold, without ever writing them (`runFactCache`'s
 * `readOnly`). Same facts as a cold `readRunFacts` either way.
 *
 * A report read the whole tree cold, and `--status` did it three times: over
 * the cluster's ~15 GB of trajectories that was ~110 s, nearly all of it
 * counting the records of runs that ended long ago. The read the report still
 * makes in full is the runs that have not ended (live, paused, never given a
 * verdict), which no reader keeps. With no cache file, or one another reader
 * version wrote (after a release that changed the reader, until the new
 * supervisor's first tick rewrites it), it is one cold read.
 */
export function readReportFacts(now = Date.now(), runsDir = RUNS_DIR, cachePath = RUN_FACTS_CACHE): RunFact[] {
  return readReportRuns(now, runsDir, cachePath).facts;
}

/** `readReportFacts`, with the runs that carry no episode beside the facts, as the tick reads them for the credentials (`readFleetRuns`). */
export function readReportRuns(now = Date.now(), runsDir = RUNS_DIR, cachePath = RUN_FACTS_CACHE): ReportRuns {
  return readFleetRuns(runsDir, now, { includeArchived: true, facts: runFactCache(cachePath, { readOnly: true }) });
}

/** One read of every run for a report: the facts, and the runs with no episode, which only the credentials read. */
export interface ReportRuns {
  facts: RunFact[];
  unstamped: UnstampedRun[];
}

/** The facts an archive-less `readRunFacts` answers, out of an archive-inclusive read: the same runs, in the same order. Pure. */
export function unarchived<T extends Pick<RunFact, "archived">>(facts: readonly T[]): T[] {
  return facts.filter((f) => f.archived !== true);
}

/**
 * Re-read the config during supervision. A broken edit must never take down
 * running jobs, so a document that does not parse keeps the last good config
 * and is reported.
 *
 * The store's two non-`ok` states are handled differently, deliberately:
 * `empty` (zero rows) is a real config — the empty board — and is returned as
 * one with `empty: true`, so a fresh deployment runs and says how to seed;
 * `unreadable` (the store could not be opened) keeps the last good config and
 * reports the error, exactly like a document that does not parse, because a
 * locked or corrupt file must never read as "every job vanished".
 */
export function rereadFleet(
  lastGood: FleetConfig,
  read: () => FleetRead = readFleetConfig,
  /** The supervisor's own knowledge of where it runs (`parseFleet`). */
  parse: { onCluster?: boolean } = {},
): { config: FleetConfig; error?: string; empty?: boolean } {
  const r = read();
  if (r.status === "empty") return { config: parseFleet({}, parse), empty: true };
  if (r.status === "unreadable") return { config: lastGood, error: `config store ${r.path} could not be read: ${r.error}` };
  try {
    return { config: parseFleet(JSON.parse(r.text), parse) };
  } catch (e) {
    return { config: lastGood, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Load a config for a read-only reader (`--status`), which must survive a
 * store the supervisor already rejected instead of dying on it. An empty store
 * is the empty config with `empty: true`.
 */
export function loadConfigForRead(
  read: () => FleetRead = readFleetConfig,
): { config?: FleetConfig; error?: string; empty?: boolean } {
  const r = read();
  if (r.status === "empty") return { config: parseFleet({}), empty: true };
  if (r.status === "unreadable") return { error: `config store ${r.path} could not be read: ${r.error}` };
  try {
    return { config: parseFleet(JSON.parse(r.text)) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}
/** Per-job files, all hanging off the job name and the supervisor's stamp. */
export function jobRosterPath(job: string, stamp: string): string {
  return join(RUNS_DIR, `fleet-${job}-${stamp}.roster.json`);
}
export function jobJsonlPath(job: string, stamp: string): string {
  return join(RUNS_DIR, `fleet-${job}-${stamp}.jsonl`);
}
export function jobLogPath(job: string, stamp: string): string {
  return join(RUNS_DIR, `fleet-${job}-${stamp}.log`);
}

/** The last episode a roster recorded in its job jsonl (`--log`, `jobJsonlPath`). */
export interface LastEpisode {
  runId: string;
  outcome: string;
  detail?: string;
}

/** Records that follow an episode rather than end one, or say one never started. */
const NOT_AN_EPISODE = new Set(["session-freed", "skipped", "budget-stop"]);
/** Outcomes with no verdict and no pause behind them: the runner's exit said nothing the row kept. */
const UNSETTLED = new Set(["unknown", "launch-failed"]);
const LAST_EPISODE_TAIL = 256 * 1024;

/**
 * The newest episode record in a job's jsonl written at or after `since` (the
 * roster process's spawn, so a respawn never reads the one before it). Reads
 * the file's tail only; undefined when there is none or it cannot be read.
 */
export function lastEpisodeOf(jsonl: string, since: number): LastEpisode | undefined {
  let text: string;
  try {
    const size = statSync(jsonl).size;
    const fd = openSync(jsonl, "r");
    try {
      const len = Math.min(size, LAST_EPISODE_TAIL);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      text = buf.toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    let r: { ts?: unknown; runId?: unknown; outcome?: unknown; detail?: unknown };
    try {
      r = JSON.parse(lines[i]!) as typeof r;
    } catch {
      continue;
    }
    if (typeof r.ts !== "number" || r.ts < since) return undefined;
    if (typeof r.runId !== "string" || typeof r.outcome !== "string" || NOT_AN_EPISODE.has(r.outcome)) continue;
    return { runId: r.runId, outcome: r.outcome, ...(typeof r.detail === "string" ? { detail: r.detail } : {}) };
  }
  return undefined;
}

/**
 * The episode a roster launched but never recorded: on a full volume its
 * jsonl append fails with the run's. The run its stdout log last launched
 * (written at the launch, before the volume filled), when that run has no
 * termination, no pause and no live owner. `read` is the run's fact
 * (`readRunFact`), null when there is none.
 */
export function unrecordedEpisodeOf(stdoutLog: string, read: (runId: string) => Pick<RunFact, "terminationReason" | "pause" | "live"> | null): LastEpisode | undefined {
  try {
    const runId = lastLaunchedRunId(stdoutLog);
    if (runId === undefined) return undefined;
    const f = read(runId);
    if (f === null || f.terminationReason !== null || f.pause !== null || f.live) return undefined;
    return { runId, outcome: "unknown", detail: "no episode record from the roster, and the run has neither termination nor pause" };
  } catch {
    return undefined;
  }
}

/**
 * What the supervisor says after "roster exited N" when it reaps a job: a
 * drain is said as one only when the roster's last episode settled. One that
 * ended with no verdict (`unknown`: the runner exited and its row has neither
 * termination nor pause; `launch-failed`) is said as what it was, since a
 * drain did not cause it and "(drained)" read as a clean stop. Pure.
 */
export function rosterExitNote(drained: boolean, last: LastEpisode | undefined): string {
  if (last !== undefined && UNSETTLED.has(last.outcome)) {
    return ` (last episode ${last.runId}: ${last.outcome}${last.detail !== undefined ? ` — ${last.detail}` : ""}${drained ? "; the job was draining" : ""})`;
  }
  return drained ? " (drained)" : "";
}

/**
 * Whether a reaped roster settled every episode it launched: it exited 0,
 * which it does only after awaiting each one, and no run pod of its is left
 * (`hasLivePod`, asked only of a roster that can hold one: false only when
 * the API listed no live pod of it; anything else, a throw included, reads
 * as one left). What the tick's dead-run settle stands on (`planDeadRuns`);
 * anything less leaves the roster's runs to the stale sweep.
 */
export async function rosterSettledAtExit(p: { exitCode: number | null; runPods: boolean; pid: number }, hasLivePod: (pid: number) => Promise<boolean>): Promise<boolean> {
  if (p.exitCode !== 0) return false;
  if (!p.runPods) return true;
  try {
    return !(await hasLivePod(p.pid));
  } catch {
    return false;
  }
}

/**
 * Whether a spawn's roster starts with `--resume-roster`, given whether the
 * job's day jsonl is on disk. A resume always does. So does a respawn the same
 * day (the job toggled off and on), which then resumes its materialized roster
 * instead of relaunching finished runs from scratch. A fresh party attempt
 * never does: it is staged fresh onto new ids (`freshAttempt`), and the day's
 * jsonl is the previous attempt's, whatever that attempt's version. A paused
 * party comes back as a resume (`resumeRunId`). One rule for the live spawn
 * and the dry-run's argv. Pure.
 */
export function rosterResumes(spawn: Pick<JobSpawn, "resumeRunId" | "accounts">, jsonlExists: boolean): boolean {
  if (spawn.resumeRunId !== undefined) return true;
  if (spawn.accounts !== undefined) return false;
  return jsonlExists;
}

/**
 * The exact run-roster argv for one spawn. Pure; tested. `until` is the CLI's
 * optional cap; under the fleet service there is none — the supervisor is up
 * while the machine is up and jobs are steered through the config store.
 */
export function jobArgv(
  spawn: JobSpawn,
  opts: { stamp: string; until: string | undefined; resumeRoster?: boolean; runPods?: RunPodsMode; worlds?: WorldsMode },
): string[] {
  const argv = [
    ROSTER_SH,
    jobRosterPath(spawn.name, opts.stamp),
    "--log",
    jobJsonlPath(spawn.name, opts.stamp),
    "--date",
    opts.stamp,
  ];
  if (spawn.loop) argv.push("--loop");
  if (opts.until !== undefined) argv.push("--until", opts.until);
  // The fleet setting as this tick read it, handed to the roster that will act
  // on it. Only when on, so every argv a pre-pod config produced is unchanged;
  // a roster started under `probes` keeps it for its life, as it keeps its
  // stamp — the switch reaches a running job at its next spawn.
  if (opts.runPods !== undefined && opts.runPods !== "off") argv.push("--run-pods", opts.runPods);
  // `policy.worlds` likewise: only when on, so an argv from before worlds is unchanged.
  if (opts.worlds !== undefined && opts.worlds !== "off") argv.push("--worlds", opts.worlds);
  // A resume spawn always reattaches: the roster must find the paused run's
  // row and --resume it rather than launch the id fresh.
  if (opts.resumeRoster === true || spawn.resumeRunId !== undefined) argv.push("--resume-roster");
  return argv;
}
/** The switch as it stands on disk, or undefined when the fleet is not paused. */
export function readPauseSidecar(runsDir: string = RUNS_DIR): FleetPause | undefined {
  const p = join(runsDir, PAUSE_SIDECAR);
  if (!existsSync(p)) return undefined;
  try {
    return parsePauseSidecar(readFileSync(p, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Whether a run's directory holds a run pod's `image.json` — the digest a
 * resume relaunches, and so `planResumes`' only reason to resume a probe
 * across harness series.
 */
export function runHasImageRecord(runId: string, runsDir: string = RUNS_DIR): boolean {
  return existsSync(join(runsDir, runId, IMAGE_RECORD_FILE));
}

/** A Codex home this process can reach: the credential variable that names it, and its real path. */
export interface CodexHome {
  env: string;
  path: string;
}

/**
 * The Codex homes this process can reach: `CODEX_HOME`, and each variable a
 * ChatGPT credential names (`codexHomeEnvsOf`, run-fleet-credentials.ts),
 * read from `env`, kept only when set to a directory that exists here, and
 * one entry per real path (two variables may name one directory).
 */
export function codexHomesOf(homeEnvs: readonly string[], env: Record<string, string | undefined> = process.env): CodexHome[] {
  const names = [DEFAULT_CODEX_HOME_ENV, ...homeEnvs.filter((s) => s !== DEFAULT_CODEX_HOME_ENV)];
  const seen = new Set<string>();
  const out: CodexHome[] = [];
  for (const name of names) {
    const value = env[name];
    if (value === undefined || value.length === 0) continue;
    let path: string;
    try {
      path = realpathSync(value);
      if (!statSync(path).isDirectory()) continue;
    } catch {
      continue; // not mounted in this container
    }
    if (seen.has(path)) continue;
    seen.add(path);
    out.push({ env: name, path });
  }
  return out;
}

/**
 * The rollouts the sweep must keep: the recorded thread (`CODEX_THREAD_FILE`)
 * of every codex run with a live owner: a fresh heartbeat or the `live`
 * reading. A run that has just paused or ended is no longer `live` but is
 * still reading its rollout while it unwinds, and its heartbeat says so (a
 * runner beats from its start and removes the file on a clean exit; a
 * terminated run in a live roster owns nothing). `unrecorded` is every such run
 * with no thread on record — one whose first turn has not started a thread
 * yet, or a runner from before the record — and while there is one the sweep
 * cannot tell its rollout from a dead one's.
 */
export function liveCodexThreads(
  runs: readonly Pick<RunFact, "runId" | "driver" | "live" | "heartbeatAt" | "archived">[],
  o: { runsDir?: string; now: number; threadOf?: (runId: string) => string | undefined },
): { keep: Set<string>; unrecorded: string[] } {
  const runsDir = o.runsDir ?? RUNS_DIR;
  const threadOf = o.threadOf ?? ((id: string) => readCodexThread(join(runsDir, id)));
  const keep = new Set<string>();
  const unrecorded: string[] = [];
  for (const f of runs) {
    if (driverEntry(f.driver)?.rollouts !== true || f.archived === true) continue;
    const beating = f.heartbeatAt != null && o.now - f.heartbeatAt < HEARTBEAT_DEAD_MS;
    if (!f.live && !beating) continue;
    const thread = threadOf(f.runId);
    if (thread === undefined) unrecorded.push(f.runId);
    else keep.add(thread.toLowerCase());
  }
  return { keep, unrecorded };
}

/** The bytes free to an unprivileged writer on the volume a directory sits on, or undefined when it cannot be read. */
export function volumeFreeBytes(path: string): number | undefined {
  try {
    const s = statfsSync(path);
    const free = s.bavail * s.bsize;
    return Number.isFinite(free) && free >= 0 ? free : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The supervisor's reading of the data volume's free space, each tick. One
 * that fails holds nothing (`diskHoldOf`), and says so once per stretch of
 * failures rather than every tick: the floor is off until it reads again.
 */
export function freeSpaceReader(read: () => number | undefined, say: (line: string) => void): () => number | undefined {
  let unread = false;
  return () => {
    const free = read();
    if (free === undefined && !unread) say("data volume: its free space could not be read — the free-space floor holds nothing until it can");
    unread = free === undefined;
    return free;
  };
}

/** "16% of 4.9G used" for the volume a directory sits on, or undefined when it cannot be read. */
export function volumeUsage(path: string): string | undefined {
  try {
    const s = statfsSync(path);
    const total = s.blocks * s.bsize;
    if (!(total > 0)) return undefined;
    const used = total - s.bfree * s.bsize;
    return `${Math.round((used / total) * 100)}% of ${(total / 1024 ** 3).toFixed(1)}G used`;
  } catch {
    return undefined;
  }
}

/** Does this pid have a live child (an episode in flight)? /proc scan. */
export function hasLiveChild(pid: number): boolean {
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return false;
  }
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    try {
      const stat = readFileSync(`/proc/${e}/stat`, "utf8");
      // field 4 (after the parenthesised comm, which can contain spaces)
      const after = stat.slice(stat.lastIndexOf(")") + 2);
      const ppid = Number(after.split(" ")[1]);
      if (ppid === pid) return true;
    } catch {
      // process vanished mid-scan
    }
  }
  return false;
}

/**
 * Whether a roster the fleet spawns can have an episode running as a pod
 * (`JobProc.runPods`): one handed `--run-pods`, or on the cluster one with an
 * entry whose driver always runs as a pod (`episodeRunsInPod`).
 */
export function rosterCanHoldPod(argv: readonly string[], entries: readonly { driver?: string | undefined }[], onCluster: boolean): boolean {
  return argv.includes("--run-pods") || entries.some((e) => episodeRunsInPod({ driver: e.driver, probing: false, runPods: "off", onCluster }));
}

/**
 * Whether a draining roster still has an episode in flight, so its SIGTERM
 * waits for the episode boundary. A child process answers for itself (the
 * /proc scan). A run pod is asked of the API only for a roster the fleet
 * spawned with `--run-pods` (`jobArgv`) or with an entry whose driver always
 * runs as a pod (`episodeRunsInPod`): any other roster can have no pod,
 * and asking for it would cost every drain tick an API round trip per roster
 * — and, while the API did not answer, read a roster sitting between episodes
 * as mid-episode, so it was never stopped.
 */
export async function rosterEpisodeInFlight(
  roster: { pid: number; runPods: boolean },
  probe: { hasLiveChild: (pid: number) => boolean; hasRunPod: (pid: number) => Promise<boolean> },
): Promise<boolean> {
  if (probe.hasLiveChild(roster.pid)) return true;
  if (!roster.runPods) return false;
  return await probe.hasRunPod(roster.pid);
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export interface FleetState {
  fleetPid: number;
  startedAt: number;
  /** Refreshed every tick. The only honest liveness signal across a namespace. */
  heartbeatAt?: number;
  /** True when the supervisor runs in the fleet container (the chart's `fleet` Deployment, or compose's `fleet` service), not as a host process. */
  containerized?: boolean;
  /**
   * Set while a preflight sequence is running against `identity`. The gate
   * record itself is only written when the sequence ends, so this is how an
   * outside observer tells "smoking now, wait for the verdict" from "not
   * gating at all" without racing a second smoke onto the same account. (The
   * deploy script no longer reads it — it stops the fleet for the window — but
   * --status does.)
   */
  preflightInFlight?: { identity: string; since: number };
  stamp: string;
  /** The config store the supervisor reads (`configDbPath`), for the reader's banner. */
  fleetConfig: string;
  /** When the config the supervisor is actually running was last parsed. */
  configLoadedAt?: number;
  /**
   * Present while the store cannot be loaded. The supervisor keeps its
   * last good config, which means every `enabled` flag in the file is inert —
   * so `--status` must say so loudly. Cleared by a successful re-read.
   */
  configRejected?: ConfigRejection;
  /** The last deploy-window gate result; absent for a pre-gate supervisor. */
  preflight?: PreflightRecord;
  /**
   * Present while the pause switch (`data/runs/fleet-pause.json`) is set: the
   * fleet is launching nothing and every live job is draining to its episode
   * boundary. What `infra/fleet-update.sh` waits on, and what `--status` says
   * instead of leaving an operator to wonder why nothing spawns.
   */
  pausedSwitch?: FleetPause;
  /**
   * Every credential's state as of the last tick (`credentialStatuses`): slots
   * in use, the budget and what it has used, whether its secret is set, what
   * it holds and the newest failure that indicts it — so `--status` from
   * another pod reports what the supervisor sees. Operator-only, like the
   * rest of this file; never a secret's value.
   */
  credentials?: CredentialStatus[];
  /** The worlds per eval, as the fleet page lists them (`fleetWorldViews`); absent with none to list. */
  worlds?: FleetWorldView[];
  /** Why no world may be booted now (`worldsHold`). */
  worldsHold?: string;
  /** Who holds which account: pinned -> job name; pool -> job name or null when free. */
  accounts?: {
    pinned: Record<string, string>;
    pool: Record<string, string | null>;
    /** `accounts.max`: at most this many pool accounts live at once. */
    max?: number;
  };
  /** The manual queue's shape, present only when the file has one. */
  queue?: {
    depth: number;
    running: string[];
    waiting: string[];
    finished: string[];
    skipped: { name: string; reason: string }[];
  };
  /**
   * Every job with a process: the one unit of work — what it is
   * (ref, tier, account, source) and the process that runs it (pid, files,
   * exit). Written fresh every tick; the supervisor rewrites the whole file
   * on boot, so nothing reads an older shape.
   */
  jobs: Record<string, StateJob>;
  /** Why the last tick spawned nothing from the policy, when it did not. */
  policy?: { idle?: string };
  /** Counters since the supervisor started. */
  session?: { finished: number; ok: number; retried: number };
  /** Paused runs the supervisor is not resuming right now, with why. */
  paused?: PausedListing[];
  /** Paused runs the supervisor ended instead of resuming, this session. */
  ended?: EndedRun[];
}

/** One job in the state file: the job and its process. */
export interface StateJob {
  ref: string;
  /** `null` only when the supervisor genuinely does not know it — never guessed. */
  episode: EpisodeId | null;
  account: string;
  source: JobSource;
  attempt?: number;
  /** The paused run this spawn is resuming. */
  resuming?: string;
  /**
   * The run ids the roster was materialized with, written at spawn: what was
   * running is on disk from the moment the process exists, so a supervisor
   * that comes back after a hard kill can name the runs its predecessor was
   * playing even when a runner never got to write anything. Absent on a state
   * file written by an older supervisor.
   */
  runIds?: string[];
  /**
   * Every account a job of several holds (`FleetJob.accounts`), and whether
   * one run plays them all. Its runs say so too, once they are on disk: a
   * party or a match is minutes in staging before that. Absent on a job of one
   * account, and on a state file from an older supervisor.
   */
  accounts?: string[];
  fanout?: true;
  /** The credentials this job's runs took slots on, by id. Absent on a job placed on none (a scripted run). */
  credentials?: string[];
  models: string[];
  pid: number;
  /** Repo-relative: the reader may be on the other side of the mount. */
  rosterPath: string;
  jsonl: string;
  log: string;
  spawnedAt: number;
  exitCode: number | null;
  draining: boolean;
  /** The supervisor's own view of the process; see resolveStatePath. */
  alive: boolean;
  /**
   * `resumesInPlace`: this job's run comes back where it left off after a
   * supervisor restart, so a drain that is waiting on it is waiting for
   * nothing. Absent on a supervisor older than this field — readers must fall
   * back to the `source`/`episode` pair rather than reading absence as false.
   */
  resumesInPlace?: boolean;
}

/**
 * Resolve a path recorded in fleet-state.json against THIS side of the mount.
 *
 * The supervisor writes repo-relative paths so `--status` works from the host
 * while the state was written in the container (where REPO_ROOT is
 * /wrathbench). A host-side supervisor writes the same relative form; an
 * absolute path is honoured when it exists, otherwise the path is recomputed
 * locally from the job name and stamp. Pure, so the mapping is testable
 * without a live fleet.
 */
export function resolveStatePath(
  stored: string | undefined,
  fallback: string,
  exists: (p: string) => boolean = existsSync,
  root: string = REPO_ROOT,
): string {
  if (stored !== undefined && stored.length > 0) {
    const p = isAbsolute(stored) ? stored : join(root, stored);
    if (exists(p)) return p;
  }
  return fallback;
}

/** Live job bookkeeping, published into the state file every tick. */
export interface PoolView {
  pinned: Record<string, string>;
  pool: string[];
  /** `accounts.max`. */
  max: number;
  /** job name -> the account it is running on (pinned or pool) */
  assigned: Map<string, string>;
  /** job name -> the job, for every job with a live process */
  jobs: Map<string, FleetJob>;
  queue: FleetJob[];
  finished: Set<string>;
  waiting: string[];
  skipped: { name: string; reason: string }[];
  policyIdle?: string;
  session: { finished: number; ok: number; retried: number };
  /** The campaigns in force, for the per-job `resumesInPlace` flag. */
  campaigns: readonly Campaign[];
  /** Paused runs the last plan did not resume, with why. */
  paused: PausedListing[];
  /** Paused runs ended instead of resumed, this session. */
  ended: EndedRun[];
}

/**
 * What a state row says about the job behind a process. Pure, and the only
 * place the fallbacks live: a row whose job is unknown says so — `episode` is
 * `null` rather than a guessed "freeplay", and the rest degrade to the name.
 */
export function stateJobFacts(
  name: string,
  job: FleetJob | undefined,
): Pick<StateJob, "ref" | "episode" | "source" | "attempt" | "accounts" | "fanout" | "credentials"> {
  if (job === undefined) return { ref: name, episode: null, source: "pinned" };
  return {
    ref: job.ref,
    episode: job.episode,
    source: job.source,
    ...(job.attempt !== undefined ? { attempt: job.attempt } : {}),
    ...(job.accounts !== undefined ? { accounts: job.accounts } : {}),
    ...(job.fanout === true ? { fanout: true as const } : {}),
    ...(credentialIdsOf(job).length > 0 ? { credentials: credentialIdsOf(job) } : {}),
  };
}

/** The credentials a job's refs were placed on, de-duplicated, in ref order. */
export function credentialIdsOf(job: Pick<FleetJob, "placed">): string[] {
  return [...new Set(Object.values(job.placed ?? {}).flatMap((c) => (c != null ? [c.id] : [])))];
}

// ------------------------------------------------------------ server state

/** The phases infra/k8s-deploy.sh writes; `running` is the rest state, `failed` a verdict. */
export type ServerPhase = FleetServerView["phase"];
/** Phases that mean a deploy is in progress RIGHT NOW: the window keeps the fleet at 0, so a supervisor that finds one is looking at a window that died. */
export const WINDOW_PHASES: ReadonlySet<ServerPhase> = new Set<ServerPhase>(["draining", "waiting", "verifying", "resuming"]);

export interface ServerState {
  phase: ServerPhase;
  since: number;
  build: string;
  detail: string;
  pid?: number;
  updatedAt: number;
}

export function lastLaunchedRunId(stdoutLog: string): string | undefined {
  if (!existsSync(stdoutLog)) return undefined;
  let found: string | undefined;
  for (const line of readFileSync(stdoutLog, "utf8").split("\n")) {
    const m = /\] launch \S+ as (\S+)/.exec(line);
    if (m !== null) found = m[1];
  }
  return found;
}

export function lastLine(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const lines = readFileSync(path, "utf8").split("\n").filter((l) => l.trim().length > 0);
  return lines[lines.length - 1];
}

/**
 * The stuck detector's flag for a run with a live owner, or undefined: no
 * game progress over the last `STUCK_DEFAULTS.windowMs` (`progressVerdict`,
 * infra/inspect-run.ts). A run whose heartbeat is cold or gone is not looked
 * at. The cost is bounded per run, because status runs often: a v1 run's
 * trace samples, folded on from where the last poll left them, or on a 0.5
 * run one statement on run.sqlite, the newest state rows by rowid (an index walk from the end,
 * never a scan, and never `ORDER BY ts`, which has no index), as many as the
 * window holds at two samples a minute. The failure signals are left to
 * `bun wb inspect stuck`, which reads the trajectory.
 */
export function liveRunStuck(runId: string, now = Date.now(), runsDir = RUNS_DIR): string | undefined {
  const dir = join(runsDir, runId);
  let hb: number;
  try {
    hb = statSync(join(dir, "heartbeat")).mtimeMs;
  } catch {
    return undefined;
  }
  if (now - hb >= HEARTBEAT_DEAD_MS) return undefined;
  const windowMs = STUCK_DEFAULTS.windowMs;
  let rows: Record<string, unknown>[];
  // A v1 run's samples are its trace's (`runner/src/run-reader.ts`), kept
  // and read on per run, so a status poll folds only what is new. The
  // newest one before the window is the reading it starts from, and the
  // record's other writes cover the stretches a still character leaves
  // the trace silent through, as `inspect stuck` reads them.
  const w = { since: now - windowMs, until: now };
  const verdictOf = (rows: readonly Record<string, unknown>[], sessionDir: string): ReturnType<typeof progressVerdict> => {
    const all = rows.filter((r) => typeof r["ts"] === "number");
    let from = all.findIndex((r) => (r["ts"] as number) >= w.since);
    from = from < 0 ? all.length - 1 : Math.max(0, from - 1);
    const samples = all.slice(from).map((r) => progressSampleOf(r, Number(r["ts"])));
    const rec = recordWrites(sessionDir, w);
    return progressVerdict(samples, w, STUCK_DEFAULTS, rec.writes, rec.deaths);
  };
  if (isV1RunDir(dir)) {
    const verdict = verdictOf(readStateSamples(dir, runId), sessionDirOfRun(dir));
    return verdict.state === "stuck" ? stuckFlag(verdict, windowMs) : undefined;
  }
  // A fan-out run is stuck only when every character is: one agent moving
  // any of its characters is making progress.
  if (isFanoutRunDir(dir)) {
    const verdicts = fanoutCharacters(dir).flatMap((c) => {
      const sessionDir = fanoutSessionDir(dir, c);
      return sessionDir === null ? [] : [verdictOf(characterSamplesOf(dir, c) as unknown as Record<string, unknown>[], sessionDir)];
    });
    return verdicts.length > 0 && verdicts.every((v) => v.state === "stuck") ? stuckFlag(verdicts[0]!, windowMs) : undefined;
  }
  const path = join(dir, "run.sqlite");
  if (!existsSync(path)) return undefined;
  try {
    const db = openRunDb(path, { readonly: true });
    try {
      const have = new Set((db.query("PRAGMA table_info(state)").all() as { name: string }[]).map((c) => c.name));
      if (!have.has("ts")) return undefined;
      const cols = ["ts", "level", "xp", "money", "quests_completed", "map", "x", "y", "z", "items"].map((c) => (have.has(c) ? c : `NULL AS ${c}`));
      rows = db.query(`SELECT ${cols.join(", ")} FROM state ORDER BY rowid DESC LIMIT ?`).all(Math.ceil(windowMs / 30_000) + 10) as Record<string, unknown>[];
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
  const samples = rows.map((r) => progressSampleOf(r, Number(r["ts"])));
  const verdict = progressVerdict(samples, { since: now - windowMs, until: now }, STUCK_DEFAULTS);
  return verdict.state === "stuck" ? stuckFlag(verdict, windowMs) : undefined;
}

/**
 * A run's level and xp from its newest state sample, and its start. Status
 * reads it for every held run, so it reads the newest row by rowid, like
 * `liveRunStuck`: the runner appends state rows in time order (one writer,
 * `insertState`, through a queue that keeps call order), so the last row is
 * the newest sample, and a walk from the end stops at it where `ORDER BY ts`
 * sorted the whole table.
 */
export function runProgress(runId: string, runsDir = RUNS_DIR): { level: number; xp: number; startedAt?: number } | undefined {
  const dir = join(runsDir, runId);
  // A fan-out run: its lead character's reading (`fanoutLead`), as the run listing shows it.
  if (isFanoutRunDir(dir)) {
    const lead = fanoutLead(fanoutReadings(dir));
    if (lead === null || lead.level === null) return undefined;
    const started = readRunRow(dir, runId)?.["started_at"];
    return { level: lead.level, xp: lead.xp ?? 0, ...(typeof started === "number" ? { startedAt: started } : {}) };
  }
  if (isV1RunDir(dir)) {
    // A v1 run: the newest sample its trace yields, and the start meta.json holds (`run-reader.ts`).
    const latest = latestReading(dir, runId);
    if (latest === null || latest.level === null) return undefined;
    const started = readRunRow(dir, runId)?.["started_at"];
    return { level: latest.level, xp: latest.xp ?? 0, ...(typeof started === "number" ? { startedAt: started } : {}) };
  }
  const path = join(runsDir, runId, "run.sqlite");
  if (!existsSync(path)) return undefined;
  try {
    const db = openRunDb(path, { readonly: true });
    try {
      const row = db
        .query("SELECT level, xp FROM state WHERE run_id = ? ORDER BY rowid DESC LIMIT 1")
        .get(runId) as { level: number | null; xp: number | null } | null;
      if (row === null || row.level === null) return undefined;
      let startedAt: number | undefined;
      try {
        const r = db.query("SELECT started_at FROM run WHERE run_id = ?").get(runId) as { started_at: number | null } | null;
        if (r !== null && typeof r.started_at === "number") startedAt = r.started_at;
      } catch {
        // older store
      }
      return { level: row.level, xp: row.xp ?? 0, ...(startedAt !== undefined ? { startedAt } : {}) };
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

/** run-roster processes on the host that this fleet did not spawn. */
export function foreignRosters(managedPids: Set<number>): { pid: number; argv: string }[] {
  const out: { pid: number; argv: string }[] = [];
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return out;
  }
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    const pid = Number(e);
    if (managedPids.has(pid)) continue;
    try {
      const cmd = readFileSync(`/proc/${e}/cmdline`, "utf8").split("\0").join(" ").trim();
      if (cmd.includes("run-roster.ts")) out.push({ pid, argv: cmd });
    } catch {
      // vanished
    }
  }
  return out;
}

/**
 * Why a job is not runnable on the defer ladder this epoch, or undefined:
 * tainted, or cooling until its sidecar's next instant (a provider's stated
 * reset said as one). Reads the job's own sidecar under `stamp`.
 */
export function jobCoolingOf(job: { name: string; ref: string }, stamp: string, now: number): string | undefined {
  for (const d of jobDefers(jobJsonlPath(job.name, stamp))) {
    if (d.entry.tainted === true) return `${job.ref} tainted this epoch (${d.entry.defers} defers, ${d.entry.reason})`;
    if (now < d.entry.notBefore) {
      return d.entry.reset === true
        ? `${job.ref} ${d.entry.reason}, resuming at ${new Date(d.entry.notBefore).toLocaleString()} (provider reset)`
        : `${job.ref} cooling until ${new Date(d.entry.notBefore).toLocaleTimeString()} (${d.entry.reason})`;
    }
  }
  return undefined;
}

/**
 * Backed-off / tainted specs for one job, straight off the roster's defer
 * sidecar. Read-only and tolerant: a job mid-write (or no sidecar at all)
 * must degrade to "no rows", never break the status report for other jobs.
 */
export function jobDefers(jsonl: string): { spec: string; entry: DeferEntry }[] {
  const path = deferSidecarPath(jsonl);
  if (!existsSync(path)) return [];
  try {
    return [...parseDefers(readFileSync(path, "utf8"))].map(([specRunId, entry]) => ({
      spec: specRunId,
      entry,
    }));
  } catch {
    return [];
  }
}

/** The jobs with a process, as the state file tells them. A state without a `jobs` map is not this supervisor's. */
export function liveJobsFromState(state: Pick<FleetState, "jobs"> | undefined): Map<string, StateJob> {
  const out = new Map<string, StateJob>();
  if (state === undefined || typeof state.jobs !== "object" || state.jobs === null) return out;
  for (const [name, j] of Object.entries(state.jobs)) out.set(name, j);
  return out;
}

/**
 * Which job is on each account, out of every job the supervisor has spawned.
 *
 * `state.jobs` is keyed by job NAME — stable across attempts — so it is a
 * cumulative record, not a live set: over a long night a dozen entries name
 * the same pool account and all but one of them exited hours ago. Keying a map
 * by account and letting the last write win therefore reads the object's
 * insertion order, which is FIRST-spawn order, and a job that finished at noon
 * can mask the run holding the account now. That is what made the accounts
 * table disagree with --live-runs.
 *
 * So rank rather than overwrite: a live job beats a dead one, and among live
 * ones the most recently spawned wins. `alive` is passed in so the selection
 * and the row's own liveness note are the same verdict — with the supervisor
 * down, `j.alive` is stale on every job and only the caller knows that.
 *
 * Two live jobs on one account is a double-lease. It is reported, never
 * resolved silently: the scheduler leases by `accountHeldBy`, so this table is
 * the only place such a fault would ever surface.
 */
export function jobsByAccount(
  live: ReadonlyMap<string, StateJob>,
  alive: (j: StateJob) => boolean,
): Map<string, { name: string; j: StateJob; clash?: string }> {
  const groups = new Map<string, { name: string; j: StateJob }[]>();
  for (const [name, j] of live) {
    const key = j.account.toUpperCase();
    const g = groups.get(key);
    if (g === undefined) groups.set(key, [{ name, j }]);
    else g.push({ name, j });
  }
  const out = new Map<string, { name: string; j: StateJob; clash?: string }>();
  for (const [key, g] of groups) {
    const ranked = [...g].sort((a, b) => {
      const la = alive(a.j) ? 1 : 0;
      const lb = alive(b.j) ? 1 : 0;
      // A state file from another supervisor build carries no spawnedAt; it
      // sorts last rather than throwing the comparison.
      if (la !== lb) return lb - la;
      return (typeof b.j.spawnedAt === "number" ? b.j.spawnedAt : 0) - (typeof a.j.spawnedAt === "number" ? a.j.spawnedAt : 0);
    });
    const pick = ranked[0]!;
    const alsoLive = ranked.slice(1).filter((o) => alive(o.j));
    out.set(
      key,
      alive(pick.j) && alsoLive.length > 0
        ? { ...pick, clash: `also live here: ${alsoLive.map((o) => o.name).join(", ")} — one session per account` }
        : pick,
    );
  }
  return out;
}
