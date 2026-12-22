#!/usr/bin/env bun
/**
 * Run entry point.
 *
 *   bun runner/src/run.ts --driver openai --model <id> [--api-base URL] [--effort low] [flags]
 *   bun runner/src/run.ts --driver stub --stub <script.json> [flags]
 *   bun runner/src/run.ts --driver reference --episode e90 --account PROBE  [the scripted reference; never scored]
 *   bun runner/src/run.ts --driver module --episode probing --campaign-file <f> --seed <id>@<hash12>  [a seed with no model; never scored]
 *   bun runner/src/run.ts --driver claude-code --model opus  [claude-code harness]
 *   bun runner/src/run.ts --driver claude-code --model opus --credential-env CLAUDE_CODE_OAUTH_TOKEN_2
 *   bun runner/src/run.ts --driver claude-code --model haiku --effort max --compact-window 100k
 *   bun runner/src/run.ts --driver codex --model gpt-6-astra --effort high  [codex harness; home $CODEX_HOME]
 *   bun runner/src/run.ts --driver codex --model gpt-5.5 --credential-env CODEX_HOME_2
 *   bun runner/src/run.ts --resume <run-id>
 *   bun runner/src/run.ts --driver openai --model <id> --campaign-file data/runs/<id>/campaign.json --run-id <id>
 *
 * Every flag is one `run-flags.ts` lists; anything else fails the launch
 * (exit 2), so a typo in a campaign arm's args cannot run the base harness
 * under the arm's name. A probe takes its whole shape from its campaign file
 * (`campaign-launch.ts`).
 *
 * Two run dimensions are recorded and never model-specific:
 * `--objective "<text>"` renders one delimited operator objective into the
 * fixed prompt and stamps the run unscored, and `--watchdogs-json '{...}'`
 * (or the individual `--idle-ms`/`--no-xp-ms`/`--episode-ms` flags) overrides
 * watchdog thresholds, where `null`/`0` disables one. A third, `--wiki-coords`,
 * serves wiki-recorded coordinates through `search_reference`;
 * the default is names-first, and the choice is stamped into the
 * comparability tuple so the two never share a chart. `--wiki false` goes
 * further and withholds the reference surface entirely — no `search_reference`
 * tool, no line for it in the prompt, no bundle opened — which is a different
 * condition and is stamped as one.
 *
 * `--episode <e90|e360|probing|freeplay>` names an episode tier (`episodes.ts`): the
 * wall clock and both watchdogs come from that one flag, and the id is stamped
 * into the comparability tuple. An explicit `--idle-ms`/`--no-xp-ms`/
 * `--episode-ms`/`--watchdogs-json` on top of it still wins, and the run is
 * then stamped `episodeOverride: true` so it cannot pass as a clean tier run.
 *
 * `--max-characters <n> --accounts <a,b,…>` is fan-out (`fanout-run.ts`): this
 * run's one agent may have up to `n` characters in the world at once, on
 * those accounts. An operator's grant, never a scored episode's, and absent
 * on every run that drives one character.
 *
 * Flags map 1:1 onto config.ts. A resumed run reloads its config from
 * meta.json, keeps its token (so a still-alive module session is reattached by
 * the model's next createSession call), keeps its scratchpad and trajectory,
 * and starts the message window empty with a harness notice saying so — the
 * scratchpad, not the chat history, is the durable memory.
 */

import { unsealLaunchSecret } from "./store-secrets";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { hostname } from "node:os";
import { latestReading } from "./run-reader";
import { archiveIfNoResponses } from "./archive";
import { ARCHIVE_DIR } from "./archive-dir";
import { characterOwners, clearAccountCharacters } from "./hygiene";
import { leaseRunSecret, moduleAuthHeaders, moduleIdentity, releaseSessionSecret } from "@wrathbench/mcp/module-auth";
import { comparabilityOf, fetchServerBuild } from "./comparability";
import { harnessSeries, sameComparability } from "./comparability-tuple";
import { CampaignLaunchError, RUN_IMAGE_ENV, campaignLaunch } from "./campaign-launch";
import { readCampaignFile } from "./campaign-file";
import { holdsOnlyLaunchFiles } from "./launch-files";
import { RunArgsError, parseRunArgs } from "./run-flags";
import { EPISODES, EPISODE_IDS, episodeStart, isEpisodeId, startRefusal } from "./episodes";
import { INVALID_START_FAILURE } from "./starts";
import { openWikiBundle, wikiBundleMeta } from "./wiki";
import type { ChatAdapter } from "./adapter";
import { DRIVER_ADAPTERS, type LaunchInputs } from "./driver-adapters";
import { DEFAULT_DRIVER, DRIVER_TABLE, entryOf, inProcessRunPodRefusal, isDriver, RUN_POD_STAMP_ENV, type Driver, DRIVERS } from "./drivers";
import { LAUNCH_CONTEXT_ENV, launchContextOf, launchOwners } from "./launch-context";
import { referenceProgramPath, resolveReferenceLaunch } from "./reference-program";
import { readSeedFile, SeedLaunchError, seededLaunchRefusal, seedProgramFiles, seedRefOf, type LoadedSeed } from "./seed";
import { parseRouting, type RoutingSpec } from "./routing";
import { providerOfModel } from "./credential-slots";
import { LOCAL_WITHOUT_SERVING, parseServing, parseServingLabels, type ServingLabels, type ServingSpec } from "./serving";
import { episodeOverrideOf, launchCompactWindow, assertNoTenantAccount, launchLoopOf, loadRunConfig, loopOf, loopLaunchRefusal, moduleAloneSeedRefusal, newRunId, newSessionToken, resolveSessionToken, unscoredStamp, watchdogOverrideSchema, type RunConfig, type WatchdogOverride } from "./config";
import { MIN_TOKEN_LENGTH } from "./session-token";
import { STALL_PAUSE, SUBSCRIPTION_PAUSE } from "./lapse";
import { runLoop, type StopRequest } from "./loop";
import { chooseCharacterNote, continuedSessionNote, freshCharacterNote, invalidStartNote, pinnedStartSentence, resumeSessionNote, stagedCharacterNote, workspaceFilesNote } from "./prompt";
import { PINNED_START_FAILURE } from "./sandbox/pinned-start";
import { CLIENT_CACHE_FILE, ClientCacheStore } from "@wrathbench/mcp/client-cache";
import { SandboxHost } from "./sandbox/host";
import { Workspace } from "@wrathbench/mcp/workspace";
import { PROGRAM_DIR, ProgramWake, wakeClockLimit } from "./wake";
import { EpisodicLog } from "./episodic";
import { Scratchpad } from "@wrathbench/mcp/scratchpad";
import { liveOwnerOf, RESUME_REFUSED_EXIT } from "./models";
import { isOpenCodeGoBase } from "./platform";
import { billingOf } from "./model-cost";
import { GoUsageGauge, goUsageUrl } from "./opencode-go";
import { Trajectory, readMeta, type PauseMark, type RunMeta } from "./trajectory";
import { ArenaSide, watchArena } from "./arena-side";
import { startHeartbeat } from "./heartbeat";
import { partyOwnGuids } from "./party";
import { fanoutSessionNote, openFanout, writeRoster } from "./fanout-run";
import { openSessionRecord, RecordSignals, removeSessionRing, SHARED_WORLD, worldPointerOf } from "./session-record";
import type { CharacterRoster } from "@wrathbench/mcp/fanout";
import type { SnippetResult } from "@wrathbench/mcp";
import { harnessVersion, stackCommit } from "./version";
import { SDK_VERSION } from "@wrathbench/sdk";
import { Watchdogs } from "./watchdogs";
import { endConditionsOf } from "./end-conditions";
import { watchEndRequest } from "./end-request";
import { className, raceName } from "./characters";

/**
 * A boolean flag: bare `--wiki-coords` or `--wiki-coords true|1|yes` is on,
 * `--wiki-coords false|0|no` is off, absent is undefined (the zod default).
 */
function flag(v: string | boolean | undefined): boolean | undefined {
  if (v === undefined) return undefined;
  if (typeof v === "boolean") return v;
  const t = v.trim().toLowerCase();
  if (t === "true" || t === "1" || t === "yes") return true;
  if (t === "false" || t === "0" || t === "no") return false;
  return undefined;
}

/**
 * `--routing-json`: the entry's routing block, as the fleet wrote it.
 *
 * Parsed through the same `parseRouting` the config file goes through, so a
 * shape the fleet would have refused cannot reach a run by another door. A
 * malformed value fails the launch rather than quietly running unrouted —
 * unrouted is a different measurement, and a run must never take that branch
 * by accident.
 */
function routingOverride(v: string | boolean | undefined): RoutingSpec | undefined {
  if (typeof v !== "string" || v.trim().length === 0) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(v);
  } catch {
    throw new Error(`--routing-json is not valid JSON: ${v.slice(0, 200)}`);
  }
  return parseRouting(raw, "--routing-json");
}

/** `--serving-json` and `--serving-labels-json`: the entry's build and its labels, parsed as the roster parses them. */
function jsonFlag<T>(v: string | boolean | undefined, name: string, parse: (raw: unknown, where: string) => T): T | undefined {
  if (typeof v !== "string" || v.trim().length === 0) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(v);
  } catch {
    throw new Error(`--${name} is not valid JSON: ${v.slice(0, 200)}`);
  }
  return parse(raw, `--${name}`);
}

function num(v: string | boolean | undefined): number | undefined {
  return typeof v === "string" ? Number(v) : undefined;
}

/**
 * `--max-characters <n> --accounts <a,b,…>`: the fan-out grant, or undefined
 * for a run that drives one character (the flags absent, or a count of 1).
 * The schema refuses the rest (`fanoutConfigSchema`); what it cannot see is
 * refused here: accounts with no count, which would be a grant nobody asked
 * for, and a count that is no whole number.
 */
export function fanoutFromArgs(args: Readonly<Record<string, string | boolean>>): { characters: number; accounts: string[] } | undefined {
  const raw = args["max-characters"];
  const accounts = typeof args["accounts"] === "string" ? args["accounts"].split(",").map((a) => a.trim()).filter((a) => a.length > 0) : undefined;
  if (raw === undefined) {
    if (accounts !== undefined) throw new RunArgsError("--accounts is the fan-out grant's and needs --max-characters above 1; a run that drives one character takes --account");
    return undefined;
  }
  if (typeof raw !== "string" || !/^\d+$/.test(raw) || Number(raw) < 1) throw new RunArgsError("--max-characters must be a whole number, 1 or more");
  if (Number(raw) === 1) {
    if (accounts !== undefined) throw new RunArgsError("--accounts is the fan-out grant's and needs --max-characters above 1; a run that drives one character takes --account");
    return undefined;
  }
  return { characters: Number(raw), accounts: accounts ?? [] };
}

/**
 * `--max-tool-calls`, where `0` means no ceiling at all.
 *
 * Argv cannot carry null, so 0 is the transport spelling — the same trick
 * `--no-xp-ms 0` already uses for a disabled watchdog — and it is normalised
 * the moment it is read. Nothing past this function ever sees the sentinel:
 * the config, meta.json, the comparability tuple and the API all hold `null`,
 * so "disabled" reads the same everywhere it is stored or compared. Undefined
 * (the flag absent) is left alone, which is what lets the stored config stand
 * on a resume and the 500 default stand on a launch.
 */
function toolCallCap(v: string | boolean | undefined): number | null | undefined {
  const n = num(v);
  if (n === undefined) return undefined;
  return n === 0 ? null : n;
}

/**
 * `--watchdogs-json '{"noXpMs":null,"idleMs":1200000}'` — the whole override
 * object in one flag. The individual `--idle-ms`/`--no-xp-ms`/`--episode-ms`
 * flags still work and are applied first; this one wins where they overlap,
 * because it is the only spelling that can carry `null` (disable) through
 * argv, and the roster emits it for exactly that reason.
 */
function watchdogOverrides(v: string | boolean | undefined): WatchdogOverride {
  if (typeof v !== "string") return {};
  let raw: unknown;
  try {
    raw = JSON.parse(v);
  } catch {
    console.error(`--watchdogs-json is not valid JSON: ${v}`);
    process.exit(2);
  }
  const parsed = watchdogOverrideSchema.safeParse(raw);
  if (!parsed.success) {
    console.error(`--watchdogs-json rejected: ${parsed.error.message}`);
    process.exit(2);
  }
  return parsed.data;
}

/**
 * A fresh run's config, assembled from raw argv.
 *
 * Exported (and taking argv rather than a parsed object) so the whole seam —
 * `parseArgs`, the per-flag plumbing, `--watchdogs-json`, and the zod defaults
 * — is testable as one unit. A dropped flag here is invisible until a run ends
 * hours early for the wrong reason, which is exactly what the roster's
 * generated argv must be pinned against.
 */
export function configFromArgs(
  argv: string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): RunConfig & { runId: string; token: string } {
  const args = parseRunArgs(argv);
  // A probe's shape comes from its campaign file and nothing else
  // (`campaign-launch.ts`): resolved first, so a refused launch fails before
  // anything is built, and spread last, so nothing below can override what
  // the definition says.
  const probe = campaignLaunch(args, env);
  // The image a run pod's launcher asked for, recorded so the run names its
  // build without a reader having to trust the harness version alone.
  const runImage = env[RUN_IMAGE_ENV];
  const runId = typeof args["run-id"] === "string" ? args["run-id"] : newRunId();
  const fanout = fanoutFromArgs(args);
  const driverArg = typeof args["driver"] === "string" ? args["driver"] : DEFAULT_DRIVER;
  const c = loadRunConfig({
    runId,
    // The grant, when the launch carries one. The run's `account` is then the
    // first of its accounts unless the launch names one: every reader that
    // asks which account a run is on still gets an answer that is true.
    ...(fanout !== undefined ? { fanout } : {}),
    moduleUrl:
      typeof args["module-url"] === "string"
        ? args["module-url"]
        : process.env["WRATHBENCH_MODULE_URL"] ?? undefined,
    token: typeof args["token"] === "string" ? args["token"] : newSessionToken(),
    account: typeof args["account"] === "string" ? args["account"] : fanout?.accounts[0],
    // A level episode's start is its id's (operator, 2026-11-15): filled in
    // here when the launch states none, and a stated one that differs is
    // refused in `main` before this runs (`startRefusal`).
    race: num(args["race"]) ?? episodeStart(typeof args["episode"] === "string" ? args["episode"] : undefined)?.race,
    class: num(args["class"]) ?? episodeStart(typeof args["episode"] === "string" ? args["episode"] : undefined)?.class,
    // A freeplay run's model chooses its own race and class (`loadRunConfig` refuses it elsewhere).
    ...(flag(args["choose-start"]) === true ? { chooseStart: true as const } : {}),
    episode: typeof args["episode"] === "string" ? args["episode"] : undefined,
    driver: typeof args["driver"] === "string" ? args["driver"] : undefined,
    model: typeof args["model"] === "string" ? args["model"] : undefined,
    apiBase:
      typeof args["api-base"] === "string"
        ? args["api-base"]
        : process.env["OPENAI_BASE_URL"] ?? undefined,
    apiKeyEnv: typeof args["api-key-env"] === "string" ? args["api-key-env"] : undefined,
    // The credential the fleet placed the run on (its id), the env var NAME a
    // CLI driver reads it from, and its usage thresholds ("<scored>,<freeplay>").
    // Identity, like the account: a resumed run stays on the credential it
    // started on, so none of these is an override on --resume.
    credential: typeof args["credential"] === "string" ? args["credential"] : undefined,
    credentialEnv: typeof args["credential-env"] === "string" ? args["credential-env"] : undefined,
    usageMaxPct: typeof args["usage-max-pct"] === "string" ? usageMaxPctOf(args["usage-max-pct"]) : undefined,
    // Identity, like model and driver: a resumed run keeps the effort it was
    // launched with, so --effort is not an override on --resume.
    effort: typeof args["effort"] === "string" ? args["effort"] : undefined,
    // A CLI harness's auto-compaction window (claude-code, codex); identity
    // like effort, so --compact-window is not an override on --resume either.
    // A fresh launch that states none takes its driver's default (claude-code:
    // 300k): freeplay and a probe now, a scored episode from the series after
    // the one the driver names; `auto` states the CLI's own (`launchCompactWindow`).
    ...launchCompactWindow({
      stated: typeof args["compact-window"] === "string" ? args["compact-window"] : undefined,
      driver: typeof args["driver"] === "string" ? args["driver"] : DEFAULT_DRIVER,
      episode: probe !== null ? (typeof probe["episode"] === "string" ? probe["episode"] : "probing") : typeof args["episode"] === "string" ? args["episode"] : undefined,
      // The series this launch will be stamped with (`main` stamps the same version).
      series: harnessSeries(harnessVersion(env)),
    }),
    // Which backend may serve this run, as the fleet entry declared it. JSON
    // because it is a small object and argv is not a place to spell one out
    // flag at a time; identity like the rest, so a resume keeps it.
    routing: routingOverride(args["routing-json"]),
    // A local build's weights, quantisation and runtime, and its labels;
    // identity like routing, so a resume keeps them.
    serving: jsonFlag<ServingSpec>(args["serving-json"], "serving-json", parseServing),
    servingLabels: jsonFlag<ServingLabels>(args["serving-labels-json"], "serving-labels-json", parseServingLabels),
    // Identity, like model and effort: an objective steers what the whole
    // run was for, so a resumed run keeps the one it was launched with.
    objective: typeof args["objective"] === "string" ? args["objective"] : undefined,
    // Identity too: what the reference surface served is part of
    // what the run was, so a resume keeps the stored value.
    wikiCoords: flag(args["wiki-coords"]),
    // The reference surface itself, on by default: `--wiki false` runs without
    // `search_reference`, without its line in the prompt and without a bundle.
    // Identity like the rest — a resume keeps the condition it launched under.
    wiki: flag(args["wiki"]),
    // Identity as well: a resumed extra is still an extra.
    extra: flag(args["extra"]),
    // The agent loop and its `yield`, written at every launch: `--loop` and
    // `--yield` when given, else the driver's default (`launchLoopOf`).
    // Identity like the rest, so a resume keeps the loop it launched on.
    ...launchLoopOf(
      // A probe's fan-out grant is its campaign file's, so it is read there too.
      { driver: isDriver(driverArg) ? driverArg : DEFAULT_DRIVER, fanout: fanout ?? (probe as { fanout?: unknown } | undefined)?.fanout },
      { loop: loopOf(args["loop"]), yield: flag(args["yield"]) },
    ),
    // A probe campaign's arm: wakes raised while the model is awake ride its
    // tool results. Identity like the loop, so a resume keeps it.
    ...(flag(args["wake-on-result"]) === true ? { wakeOnResult: true as const } : {}),
    // The roster entry's own billing, when it stated one; identity like the
    // rest, so a resume keeps the side it launched on.
    billing: typeof args["billing"] === "string" ? args["billing"] : undefined,
    // A freeplay continuation: the run id whose character and scratchpad this
    // launch carries on. Validated against the predecessor in `main`.
    continuedFrom: typeof args["continue-from"] === "string" ? args["continue-from"] : undefined,
    stubScript: typeof args["stub"] === "string" ? args["stub"] : undefined,
    maxTurns: num(args["max-turns"]),
    maxToolCallsPerEpisode: toolCallCap(args["max-tool-calls"]),
    stepIntervalMs: num(args["step-interval-ms"]),
    stateIntervalMs: num(args["state-interval-ms"]),
    snippetTimeoutMs: num(args["snippet-timeout-ms"]),
    runsDir: typeof args["runs-dir"] === "string" ? args["runs-dir"] : undefined,
    wikiBundle: typeof args["wiki-bundle"] === "string" ? args["wiki-bundle"] : undefined,
    watchdogs: {
      ...(num(args["idle-ms"]) !== undefined ? { idleMs: num(args["idle-ms"]) } : {}),
      ...(num(args["no-xp-ms"]) !== undefined ? { noXpMs: num(args["no-xp-ms"]) } : {}),
      ...(num(args["episode-ms"]) !== undefined ? { episodeMs: num(args["episode-ms"]) } : {}),
      ...watchdogOverrides(args["watchdogs-json"]),
    },
    ...(runImage !== undefined && runImage.length > 0 ? { image: runImage } : {}),
    // A probe campaign's identity and the cell's whole shape, from the
    // campaign file: campaign, version, hash, cell, arm, race/class, leash,
    // wiki, objective and stopping rule.
    ...(probe ?? {}),
  });
  const id = c.runId ?? runId;
  // The files the workspace starts with (`--seed`, a probe arm's): refused on
  // any other launch before the seed is looked for, then read from the run
  // directory's seed.json and checked (`readSeedFile`). Identity from here on.
  const loaded = seedFromArgs(args["seed"], c, join(c.runsDir, id));
  const seed = loaded?.seed;
  // The module alone plays its seed's entry routine and nothing else: refused
  // without a seed, or with one whose manifest names no routine to start.
  const moduleRefused = moduleAloneSeedRefusal({ driver: c.driver, seed });
  if (moduleRefused !== null) throw new SeedLaunchError(`--driver ${c.driver} refused: ${moduleRefused}`);
  const moduleAlone = entryOf(c.driver).moduleAlone === true && seed !== undefined;
  if (moduleAlone && loaded?.entry === null) {
    throw new SeedLaunchError(`--driver ${c.driver} refused: ${seedRefOf(seed)} names no entry routine to start (its "entry": { "routine": … })`);
  }
  // A hand launch that names no model is the seed's (a roster launch passes its entry's model, which owns the run).
  const model = c.model ?? (moduleAlone ? `module/${seedRefOf(seed)}` : undefined);
  // The world its launcher made for it, else the shared one: identity from here on.
  return {
    ...c,
    ...(model !== undefined ? { model } : {}),
    ...(seed !== undefined ? { seed } : {}),
    runId: id,
    token: c.token ?? newSessionToken(),
    world: worldPointerOf(join(c.runsDir, id)) ?? SHARED_WORLD,
  };
}

/**
 * `--seed <id>@<hash12>`: the seed a fresh launch's workspace starts with, or
 * undefined when the launch names none. A launch that may not carry one
 * (`seededLaunchRefusal`), or whose directory holds no `seed.json` for it or
 * one that does not hash to it, is a `SeedLaunchError`, which exits 2 before
 * anything is written.
 */
function seedFromArgs(v: string | boolean | undefined, c: RunConfig, runDir: string): LoadedSeed | undefined {
  if (v === undefined) return undefined;
  const refused = seededLaunchRefusal(c);
  if (refused !== null) throw new SeedLaunchError(refused);
  const load = readSeedFile(runDir, typeof v === "string" ? v : "");
  if (!load.ok) throw new SeedLaunchError(`--seed refused: ${load.reason}`);
  return load.loaded;
}

/**
 * The runner's note on a snippet whose createSession named a race and class
 * no character can have, on a run whose model chooses its start
 * (`SandboxHost`'s `resultNote`): the pairs the server allows, said with the
 * failure. Read from everything the snippet returned, since a snippet that
 * caught the error itself still holds it in its value or its console.
 */
export function chosenStartNote(res: Pick<SnippetResult, "error" | "value" | "logs">): string | undefined {
  const text = [res.error ?? "", res.value ?? "", ...res.logs.map((l) => l.text)].join("\n");
  return INVALID_START_FAILURE.test(text) ? invalidStartNote() : undefined;
}

/**
 * The runner's note on a snippet whose createSession was refused for naming
 * another race and class than the run's pinned start (`pinned-start.ts`):
 * the pin's sentence, said with the failure, read from everything the
 * snippet returned as `chosenStartNote` reads it. `sentence` is the run's
 * `pinnedStartSentence`.
 */
export function pinnedStartNote(res: Pick<SnippetResult, "error" | "value" | "logs">, sentence: string): string | undefined {
  const text = [res.error ?? "", res.value ?? "", ...res.logs.map((l) => l.text)].join("\n");
  return PINNED_START_FAILURE.test(text) ? sentence : undefined;
}

/**
 * The run's pinned start, or undefined when it has none: its race and class
 * are the episode's and its launch note is the fresh character note, so the
 * runs and only the runs `main` gives `freshCharacterNote` — a fresh launch,
 * and a resume that has no character yet. Never fan-out, a staged character,
 * a continuation that found its character, or a model that chooses its start.
 *
 * A continuation whose predecessor's character is gone has been made fresh by
 * then (`continuation` undefined, `character` cleared), but it keeps the
 * predecessor's race and class, and a `chooseStart` the continuation cleared
 * is not restored: it is pinned to the predecessor's start, which is what its
 * fresh launch note already tells it.
 */
export function pinnedStartOf(o: {
  config: Pick<RunConfig, "fanout" | "chooseStart" | "character" | "race" | "class">;
  resumed: boolean;
  staged: string | undefined;
  continuation: unknown;
}): { race: number; class: number } | undefined {
  const { config } = o;
  if (config.fanout !== undefined || o.continuation !== undefined || o.staged !== undefined || config.chooseStart === true) return undefined;
  if (o.resumed && config.character !== undefined) return undefined;
  return { race: config.race, class: config.class };
}

/**
 * Copy a predecessor's program files (`<run>/program/files/`, `memory.json`
 * among them) into a new run's workspace, leaving its versions and registry
 * behind. True when there were files to carry. A directory already there is
 * left alone: a fresh launch onto a populated run directory is refused before
 * this, so it is belt and braces.
 */
export function carryProgramFiles(fromRunDir: string, toRunDir: string): boolean {
  const from = join(fromRunDir, PROGRAM_DIR, "files");
  const to = join(toRunDir, PROGRAM_DIR, "files");
  if (!existsSync(from) || existsSync(to) || readdirSync(from).length === 0) return false;
  cpSync(from, to, { recursive: true });
  return true;
}

/**
 * Empty a new run's workspace files again, after a continuation whose
 * character turned out to be gone: the run starts fresh, and the files it
 * carried were that character's. Before the sandbox's first start only.
 */
export function dropCarriedProgramFiles(runDir: string): void {
  const files = join(runDir, PROGRAM_DIR, "files");
  rmSync(files, { recursive: true, force: true });
  mkdirSync(files, { recursive: true });
}

/** What a continuation takes from its predecessor: the character's identity. */
export interface Continuation {
  from: string;
  character: string;
  race: number;
  class: number;
  /** The predecessor's run directory. */
  dir: string;
}

/**
 * `--continue-from <run-id>`: a freeplay character coming back under a new run id
 * on its predecessor's character. Everything that would make the lineage a
 * lie is refused here, before a directory exists: the launch must be
 * `freeplay` (a scored episode is a fresh character by definition), the
 * predecessor must be a freeplay run on the SAME account (a character
 * lives on one account; a continuation elsewhere would find nothing), and
 * must have recorded a character at all. Race and class are the
 * predecessor's — they are the character's, not the launch's.
 *
 * A predecessor that has been ARCHIVED is read from `<runs>/archive/<id>`:
 * archiving parks a run so the listings stop counting it, and says nothing
 * about whether its character is still standing on the account. The character
 * election reads archived facts too (`charactersFrom`, `includeArchived`), so
 * refusing here would break exactly the continuation the archive was meant
 * to leave alone.
 *
 * A predecessor found in NEITHER place returns null rather than throwing: the
 * run degrades to a fresh start and says so (`continue-dropped`), the same
 * answer as a character that turned out to be gone. A missing directory is
 * not a lie about lineage, it is an absent one, and killing a launch over it
 * costs the night's run.
 */
export function loadContinuation(
  config: Pick<RunConfig, "episode" | "account" | "runsDir" | "continuedFrom">,
): Continuation | null {
  const from = config.continuedFrom;
  if (from === undefined) throw new Error("no --continue-from");
  if (config.episode !== "freeplay") {
    throw new Error(`--continue-from is a freeplay continuation; --episode ${config.episode ?? "(none)"} starts a fresh character`);
  }
  const live = join(config.runsDir, from);
  const archived = join(config.runsDir, ARCHIVE_DIR, from);
  const dir = readMeta(live) !== null ? live : archived;
  const meta = readMeta(dir);
  if (meta === null) return null;
  const episode = meta.comparability?.episode ?? meta.config.episode;
  if (episode !== "freeplay") throw new Error(`--continue-from ${from}: that run is ${String(episode ?? "no episode")}, not freeplay`);
  const account = meta.config.account;
  if (account.toUpperCase() !== config.account.toUpperCase()) {
    throw new Error(`--continue-from ${from}: that run was on ${account}, this launch is on ${config.account} — a character lives on one account`);
  }
  if (meta.config.character === undefined) throw new Error(`--continue-from ${from}: that run never recorded a character`);
  return { from, character: meta.config.character, race: meta.config.race, class: meta.config.class, dir };
}

/**
 * A fresh launch must land on a name nothing holds yet.
 *
 * The run id is a projection, not a record: the fleet builds
 * `fleet-<job>-<model>[-effort][-compactWindow]-<stamp>[-aN]` and the attempt counter `N` is a
 * count of the run facts it can SEE. A run directory that yields no fact — a
 * missing or unparseable meta.json, no episode, no model, or a directory moved
 * or renamed by hand — is invisible to that count, so the next launch projects
 * the id that is already on disk. `new Trajectory(runDir)` would then mkdir
 * into it and write a second run through the first one's trajectory, which is
 * the one failure mode that corrupts a run nobody is watching.
 *
 * `archiveRun` already refuses to overwrite; the launch is the louder of the
 * two places to refuse, because the roster sees the exit code. The archive is
 * checked too: an archived run is parked, not gone, and a launch that landed
 * on its id would leave two runs answering to one name.
 *
 * Resumes are exempt — reopening the directory is the whole point of one — and
 * so is nothing else: `-cN` cycle copies and `-r<k>` sequence copies are
 * distinct ids, and a `--continue-from` continuation is a fresh run id by
 * construction.
 */
export function assertRunDirFree(runsDir: string, runId: string): void {
  for (const dir of [join(runsDir, runId), join(runsDir, ARCHIVE_DIR, runId)]) {
    // A directory holding only what a launcher wrote ahead of the run (its
    // campaign.json, a run pod's image.json) is this launch's, not a run.
    if (holdsOnlyLaunchFiles(dir)) continue;
    throw new Error(
      `run id already on disk: ${dir}\n` +
        "  the attempt counter projected an id that exists — that run left no readable fact, so it was not counted\n" +
        `  resume it with --resume ${runId}, or archive/remove that directory, or launch under a different --run-id`,
    );
  }
}

/**
 * The level a staged start was staged at: the campaign definition's
 * `start.level`, read from the launch's campaign file. Undefined when the
 * launch names none or it does not read — `campaignLaunch` has already
 * refused that launch by then, so this is only belt and braces.
 */
export function stagedLevelOf(args: Readonly<Record<string, string | boolean>>): number | undefined {
  const path = args["campaign-file"];
  if (typeof path !== "string") return undefined;
  try {
    const start = readCampaignFile(path).definition.start;
    return typeof start === "object" ? start.level : undefined;
  } catch {
    return undefined;
  }
}

/** The predecessor's last recorded level/xp, read-only (`run-reader.ts`); null when there is none. */
function lastStateIn(dir: string, runId: string): { level?: number; xp?: number } | null {
  const r = latestReading(dir, runId);
  if (r === null || (r.level === null && r.xp === null)) return null;
  return { ...(r.level !== null ? { level: r.level } : {}), ...(r.xp !== null ? { xp: r.xp } : {}) };
}

/**
 * Wait for `p` at most `ms`, never throwing. The bound's timer is cleared
 * once `p` settles: left running, it held a finished run's process open for
 * the whole bound after its last line (10 s for every run, 10 s plus 2 s a
 * character for a fan-out run's give-back).
 */
async function settledWithin(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([p, new Promise((r) => (timer = setTimeout(r, ms)))]);
  } catch {
    // Bounded and best-effort: never the reason an exit fails.
  } finally {
    clearTimeout(timer);
  }
}

async function main(): Promise<void> {
  // First, before anything reads the environment: a run pod's stored secret
  // arrives sealed, and is opened into its variable here; the sealed form and
  // the store key are dropped either way, so no child can inherit them
  // (runner/src/store-secrets.ts). One that does not open refuses the launch.
  try {
    unsealLaunchSecret(process.env);
  } catch (err) {
    console.error(`[wrathbench] refusing to start: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  /** This process segment's start: an end request older than it is not this segment's (`end-request.ts`). */
  const segmentStartedAt = Date.now();
  const rawArgs = Bun.argv.slice(2);
  let args: Record<string, string | boolean>;
  try {
    args = parseRunArgs(rawArgs);
  } catch (err) {
    if (!(err instanceof RunArgsError)) throw err;
    console.error(err.message);
    process.exit(2);
  }
  const resumeId = typeof args["resume"] === "string" ? args["resume"] : undefined;
  /**
   * `--keep-characters a,b`: names on this account that belong to another
   * ref's freeplay character and must survive this launch's hygiene. A launch
   * input, not identity — nothing about this run is different for it except
   * that those names are taken.
   */
  const keepCharacters =
    typeof args["keep-characters"] === "string"
      ? args["keep-characters"].split(",").map((n) => n.trim()).filter((n) => n.length > 0)
      : [];
  /**
   * `--allow-character-delete`: let hygiene delete a character above level 1
   * that no ended run on this account accounts for. Never passed by the
   * fleet; an operator's explicit choice on a hand launch (hygiene.ts).
   */
  const allowCharacterDelete = flag(args["allow-character-delete"]) === true;
  /**
   * `--continue-dropped <run-id> --continue-dropped-reason <why>`: the character
   * head the supervisor chose NOT to continue (its account is occupied by
   * another ref's character), so this launch is a fresh start by decision. A
   * launch input for the record only — the run carries no lineage, exactly as
   * a `continue-dropped` that the runner itself decides.
   */
  const droppedHead = typeof args["continue-dropped"] === "string" ? args["continue-dropped"] : undefined;
  const droppedReason = typeof args["continue-dropped-reason"] === "string" ? args["continue-dropped-reason"] : "unspecified";
  if (typeof args["driver"] === "string" && !(DRIVERS as readonly string[]).includes(args["driver"])) {
    console.error(`unknown --driver ${args["driver"]} (one of: ${DRIVERS.join(", ")})`);
    process.exit(2);
  }
  /*
   * `--adapter` is the former spelling of `--driver`. It is refused by name,
   * never translated — the same rule `loadRunConfig` applies to a stored
   * config that names the driver `adapter`. Silently accepting it would run
   * the default driver while the operator believed they had chosen one.
   */
  if (args["adapter"] !== undefined) {
    console.error(
      `--adapter is the former spelling; the flag is --driver (one of: ${DRIVERS.join(", ")})`,
    );
    process.exit(2);
  }
  /*
   * `--character` is a character the operator staged (a party member, a staged
   * campaign start): its race and class are the staging's, it is never
   * created, and a resume or a continuation already knows its character.
   * `campaign-launch.ts` decides which launches may name one at all.
   */
  if (args["character"] !== undefined) {
    const clash = (["race", "class", "choose-start", "resume", "continue-from"] as const).filter((f) => args[f] !== undefined);
    if (clash.length > 0) {
      console.error(
        `--character launches on a staged character, whose race and class are the staging's and which a resume or a continuation already names; it cannot be given with ${clash.map((f) => `--${f}`).join(", ")}`,
      );
      process.exit(2);
    }
  }
  // A seed is a fresh workspace's; a resumed run keeps the one it launched with.
  if (args["resume"] !== undefined && args["seed"] !== undefined) {
    console.error("--seed fills a fresh run's workspace; a resumed run keeps the files it has, and the seed it launched with");
    process.exit(2);
  }
  if (args["episode"] !== undefined && !isEpisodeId(args["episode"])) {
    console.error(`unknown --episode ${String(args["episode"])} (one of: ${EPISODE_IDS.join(", ")})`);
    process.exit(2);
  }
  /*
   * A level episode's start is its id's (operator, 2026-11-15): a launch that
   * states another race or class is refused, never run under the episode's
   * name. A resume restates neither and keeps the start it was launched on.
   */
  if (args["resume"] === undefined) {
    const startWhy = startRefusal(typeof args["episode"] === "string" ? args["episode"] : undefined, num(args["race"]), num(args["class"]));
    if (startWhy !== null) {
      console.error(startWhy);
      process.exit(2);
    }
    if (flag(args["choose-start"]) === true && (args["race"] !== undefined || args["class"] !== undefined)) {
      console.error("--choose-start lets the model choose its race and class; it cannot be given with --race or --class");
      process.exit(2);
    }
  }
  /*
   * A tier that forbids an objective forbids it at launch, not on the chart.
   * The alternative — accepting the pair and stamping the run unscored — would
   * quietly turn a scored run into an unscored one, which is exactly the kind
   * of silent downgrade the tuple exists to prevent.
   */
  if (
    isEpisodeId(args["episode"]) &&
    typeof args["objective"] === "string" &&
    !EPISODES[args["episode"]].objectiveAllowed
  ) {
    console.error(
      `--episode ${args["episode"]} does not allow --objective; a steered run is --episode probing (a campaign) or --episode freeplay`,
    );
    process.exit(2);
  }

  let config: RunConfig & { runId: string; token: string };
  let resumed = false;
  /** The meta.json a resume loaded, kept so a regenerated token can be persisted. */
  let resumedMeta: RunMeta | undefined;
  /** The pause mark the resumed meta carried, read before the mark is consumed. */
  let resumedPause: PauseMark | undefined;
  let tokenRegenerated = false;
  if (resumeId !== undefined) {
    const runsDir = typeof args["runs-dir"] === "string" ? args["runs-dir"] : "data/runs";
    const meta = readMeta(join(runsDir, resumeId));
    if (meta === null) {
      console.error(`no meta.json for run ${resumeId} under ${runsDir}`);
      process.exit(2);
    }
    const c = loadRunConfig(meta.config);
    // Explicit limit/watchdog flags override the stored config: resuming a
    // runaway with a tighter leash is the whole point of passing them here.
    // Identity (character, token, driver, model) stays as stored.
    const overrides = {
      ...(num(args["max-turns"]) !== undefined ? { maxTurns: num(args["max-turns"])! } : {}),
      // `--max-tool-calls 0` migrates a run stored under the old 500 onto the
      // uncapped lane, the same way `--watchdogs-json {"episodeMs":null}`
      // migrates one stored under the old six-hour clock. Absence of the flag
      // leaves the stored ceiling standing, so this is never implicit.
      ...(toolCallCap(args["max-tool-calls"]) !== undefined
        ? { maxToolCallsPerEpisode: toolCallCap(args["max-tool-calls"]) as number | null }
        : {}),
      watchdogs: {
        ...c.watchdogs,
        ...(num(args["idle-ms"]) !== undefined ? { idleMs: num(args["idle-ms"])! } : {}),
        ...(num(args["no-xp-ms"]) !== undefined ? { noXpMs: num(args["no-xp-ms"])! } : {}),
        ...(num(args["episode-ms"]) !== undefined ? { episodeMs: num(args["episode-ms"])! } : {}),
        ...watchdogOverrides(args["watchdogs-json"]),
      },
    };
    // A stored token shorter than the module's floor is a pre-hardening run's
    // (it was the run id): replace it and persist the replacement below.
    const session = resolveSessionToken(c.token);
    config = { ...c, ...overrides, runId: resumeId, token: session.token };
    resumedMeta = meta;
    resumedPause = meta.pause;
    tokenRegenerated = session.regenerated;
    resumed = true;
  } else {
    try {
      config = configFromArgs(rawArgs);
    } catch (err) {
      if (!(err instanceof CampaignLaunchError) && !(err instanceof SeedLaunchError)) throw err;
      console.error(err.message);
      process.exit(2);
    }
  }
  // The snippet loop is a probe campaign's legacy arm, and scored episodes
  // wait: refused at a fresh launch and on a resume alike, before anything
  // is written. A run stored before the loop was written down was the
  // snippet loop, so it is refused here too.
  const loopRefused = loopLaunchRefusal(config);
  if (loopRefused !== null) {
    console.error(`[wrathbench] ${resumed ? `--resume ${config.runId}` : "launch"} refused: ${loopRefused}`);
    process.exit(2);
  }
  // The module alone with no seed has nothing to play: a stored config that
  // somehow lost it is refused on resume as a launch is (`configFromArgs`).
  const moduleSeedRefused = moduleAloneSeedRefusal(config);
  if (moduleSeedRefused !== null) {
    console.error(`[wrathbench] ${resumed ? `--resume ${config.runId}` : "launch"} refused: ${moduleSeedRefused}`);
    process.exit(2);
  }
  // A codex episode on the cluster runs in a run pod or not at all
  // (`inProcessRunPodRefusal`): a launch and a resume alike, before anything
  // is written.
  const podRefused = inProcessRunPodRefusal(config.driver, process.env);
  if (podRefused !== null) {
    console.error(`[wrathbench] ${resumed ? `--resume ${config.runId}` : "launch"} refused: ${podRefused}`);
    process.exit(2);
  }
  // A local build states what it serves (operator, 2026-11-14): the roster
  // refuses an entry without it, and this is the door a hand launch comes
  // through. A fresh launch only: a run stored before the key existed resumes
  // as what it was.
  if (!resumed && config.serving === undefined && providerOfModel(config) === "local") {
    console.error(`[wrathbench] launch refused: ${LOCAL_WITHOUT_SERVING} (--serving-json '{"weights":…,"quant":…,"runtime":…}')`);
    process.exit(2);
  }
  // The scripted reference program is a private build input, at a fixed path
  // in the operator's image (`reference-program.ts`). Loaded here, on a fresh
  // launch and a resume alike, before anything is written: a build without it
  // refuses the launch in one plain line, and leaves no run behind.
  let launchInputs: LaunchInputs = {};
  if (entryOf(config.driver).route === true) {
    const ref = await resolveReferenceLaunch(config, referenceProgramPath());
    if (!ref.ok) {
      console.error(`[wrathbench] --driver ${config.driver} refused: ${ref.reason}`);
      process.exit(2);
    }
    config = ref.config;
    launchInputs = { reference: ref.program };
  }
  /**
   * The files a fresh seeded launch writes into its workspace, read again here
   * before anything is written: the run directory's seed.json must still be
   * the one the config names (`readSeedFile` checks its hash), or the launch
   * is refused.
   */
  let seedFiles: LoadedSeed | undefined;
  if (!resumed && config.seed !== undefined) {
    const load = readSeedFile(join(config.runsDir, config.runId!), seedRefOf(config.seed));
    if (!load.ok || load.loaded.seed.hash !== config.seed.hash) {
      console.error(`[wrathbench] --seed refused: ${load.ok ? `${seedRefOf(config.seed)} changed after the launch read it` : load.reason}`);
      process.exit(2);
    }
    seedFiles = load.loaded;
  }
  // The module alone starts its seed's entry routine on a fresh launch; a
  // resume starts nothing, since the host restarts what was running.
  if (entryOf(config.driver).moduleAlone === true) {
    if (!resumed && seedFiles?.entry == null) {
      console.error(`[wrathbench] --driver ${config.driver} refused: the seed names no entry routine to start`);
      process.exit(2);
    }
    launchInputs = { ...launchInputs, module: { start: resumed ? null : seedFiles!.entry } };
  }
  /**
   * The character the operator staged for this run (`--character`, through
   * the campaign file), on a fresh launch only: a resume finds its character
   * in its own config, like any other.
   */
  const staged = !resumed && args["character"] !== undefined ? config.character : undefined;
  /** The level its staging put it at: the campaign definition's `start`, read from the campaign file. */
  const stagedLevel = staged === undefined ? undefined : stagedLevelOf(args);
  /** The freeplay run this launch continues, once its predecessor checks out. */
  let continuation: Continuation | undefined;
  /** A predecessor named on the command line that is on disk nowhere. */
  let missingPredecessor: string | undefined;
  if (!resumed && config.continuedFrom !== undefined) {
    let loaded: Continuation | null = null;
    try {
      loaded = loadContinuation(config);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(2);
    }
    if (loaded === null) {
      // Nothing to read: start fresh and record the drop once the trajectory
      // exists. The lineage leaves the config here, before meta.json is
      // written, so no record ever claims a predecessor that is not there.
      missingPredecessor = config.continuedFrom;
      console.error(`[wrathbench] --continue-from ${missingPredecessor}: no such run under ${config.runsDir} — starting fresh`);
      config = { ...config, continuedFrom: undefined };
    } else {
      continuation = loaded;
      // The character's identity is the predecessor's; the launch's race/class
      // flags are the fleet restating the entry, and they must not disagree.
      // A chosen start was chosen by the predecessor: the character it has is kept.
      config = { ...config, character: loaded.character, race: loaded.race, class: loaded.class, chooseStart: undefined };
    }
  }
  // Deliberately NOT registered with `trajectory.redact`: meta.json is scrubbed
  // with the same secret list, and a redacted token could never be read back by
  // `--resume`. Trajectories are gitignored and stay on the operator's disk.

  // Before the run directory, the trajectory and the session: a stale bundle is
  // a deploy mistake, and failing here leaves no half-run behind — the roster
  // sees an exit with no run.sqlite and calls it `launch-failed`.
  // Not opened at all on a run configured without the reference surface
  // (`--wiki false`, issue #61): there is no tool to answer from it, and the
  // tuple's `wikiBundle` is then absent because the run read no bundle.
  const wiki = config.wiki ? openWikiBundle(config.wikiBundle) : undefined;
  if (config.wiki && wiki === undefined) {
    console.error(`warning: wiki bundle not found at ${config.wikiBundle}; search_reference will report unavailable`);
  }
  // What was *in* that file, for the tuple: the config records only the path,
  // and the path holds a different reference surface after every rebuild.
  const wikiBundle = wikiBundleMeta(wiki);

  // A run pod mounts its own run directory and nothing else of the runs tree
  // (infra/run-pod.ts): what the runner would read from the other runs, its
  // launcher read for it and handed over in the env (`launch-context.ts`). A fresh
  // launch there without hygiene's owners for every account it clears is
  // refused before anything is written, never run on an empty map.
  const inRunPod = process.env[RUN_POD_STAMP_ENV] === "1";
  const launchContext = launchContextOf(process.env);
  if (inRunPod && !resumed) {
    const accounts = config.fanout !== undefined && config.fanout.accounts.length > 0 ? config.fanout.accounts : [config.account];
    const unread = accounts.filter((a) => launchOwners(launchContext, a) === undefined);
    if (unread.length > 0) {
      console.error(`[wrathbench] launch refused: a run pod's launcher left no character owners for ${unread.join(", ")} (${LAUNCH_CONTEXT_ENV}), and hygiene cannot read the other runs here`);
      process.exit(2);
    }
  }
  /** Hygiene's owners on an account: the launcher's reading in a run pod, the runs directory's otherwise. */
  const ownersOf = (account: string) => launchOwners(launchContext, account) ?? characterOwners(config.runsDir, account, config.runId);
  /**
   * A run that ended with no model response is archived (`archiveIfNoResponses`).
   * A run pod cannot see the archive; its launcher archives it once the pod is gone.
   */
  const archiveStillborn = (): string | null => (inRunPod ? null : archiveIfNoResponses(config.runsDir, config.runId));

  // Nothing is written until the name is known to be free: a fresh launch onto
  // an existing run directory is a projection fault (see `assertRunDirFree`),
  // and continuing would write a second run into the first one's trajectory.
  if (!resumed) {
    try {
      assertRunDirFree(config.runsDir, config.runId);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(2);
    }
  } else {
    // A resume onto a run somebody is still playing is two runners on one run
    // id, one account and one character. Refused before anything is written —
    // the directory, the row and the session are the owner's. A cold heartbeat
    // is not an owner: that is the hard-killed run a resume exists for.
    const owner = liveOwnerOf(config.runsDir, config.runId);
    if (owner !== null) {
      console.error(`[wrathbench] --resume ${config.runId} refused: the run has a live owner — ${owner}. Nothing was written; retry once it has stopped.`);
      process.exit(RESUME_REFUSED_EXIT);
    }
  }

  const runDir = join(config.runsDir, config.runId);
  // The run's own writer: the trajectory (the model side) and meta.json (its
  // bookkeeping). The game side is the session record, opened below.
  const trajectory = new Trajectory(runDir);
  // From here until the process exits, however it exits short of a SIGKILL.
  const stopHeartbeat = startHeartbeat(runDir, `${hostname()} ${process.pid}`);
  process.on("exit", stopHeartbeat);
  const scratchpad = new Scratchpad(join(runDir, "scratchpad.md"));
  // The episodic log lives beside the scratchpad and survives a pause the same
  // way: it is append-only, so a resumed run reads its own past back.
  const episodic = new EpisodicLog(join(runDir, "episodic.jsonl"));
  // The client's query-answer cache (`sandbox/client-cache.ts`): kept across a
  // sandbox restart and a resume as a client keeps its on-disk cache, and
  // never copied into another run — a continuation's new session asks the
  // server for every entry again. The exit hook covers the exits that never
  // reach `sandbox.stop()`.
  const clientCache = new ClientCacheStore(join(runDir, CLIENT_CACHE_FILE));
  process.on("exit", () => clientCache.flush());
  // The predecessor's notes come along: the scratchpad is the durable memory,
  // and a continuation that started with an empty one would be a stranger to
  // its own character. The `existsSync` guard is now belt and braces: a fresh
  // launch onto a populated directory is refused above, so the only way here
  // is an empty one.
  if (continuation !== undefined && !existsSync(scratchpad.path) && existsSync(join(continuation.dir, "scratchpad.md"))) {
    copyFileSync(join(continuation.dir, "scratchpad.md"), scratchpad.path);
  }
  // On the program loop its files come along too, `memory.json` among them,
  // and not its registry: nothing it was running starts by itself (operator,
  // 2026-11-14). The stack loads them at the sandbox's first start
  // (`ProgramHost`, a workspace filled before it). A snippet-loop predecessor
  // has none, and the workspace starts empty.
  const carriedFiles = continuation !== undefined && config.loop === "program" ? carryProgramFiles(continuation.dir, runDir) : false;
  // A seeded probe's files, written the same way before the same first start,
  // which loads them as it loads a continuation's: nothing starts by itself.
  if (seedFiles !== undefined) seedProgramFiles(runDir, PROGRAM_DIR, seedFiles);

  // driver: its launch preflight (`driver-adapters.ts`) checks the key or the
  // lane, redacts the credential, names a CLI lane in the config the run
  // records, and builds the fixed loop's adapter.
  const driver = DRIVER_ADAPTERS[config.driver];
  const launch = driver.prepare(config, trajectory, launchInputs);
  config = launch.config;
  const adapter: ChatAdapter | undefined = launch.adapter;

  const shakeout = unscoredStamp(config.driver, config.objective);
  const version = harnessVersion();
  const stack = stackCommit();
  // Never blocks launch: an unreachable module (or one that predates the
  // field) reads as `null`, same as "not recorded" everywhere else in the
  // tuple. Fetched fresh on every launch and every resume-restamp, so a
  // resumed run's tuple names the build it is actually resuming against.
  const serverBuild = await fetchServerBuild(config.moduleUrl);
  const comparability = comparabilityOf(config, version, serverBuild, wikiBundle);
  let resumeTurnOffset = 0;
  /** The wakes this run had before this process: a resume's wake count continues from them. */
  let resumeWakes = 0;
  if (!resumed) {
    await trajectory.writeMeta({
      runId: config.runId,
      harnessVersion: version,
      sdkVersion: SDK_VERSION,
      stackCommit: stack,
      startedAt: Date.now(),
      config,
      comparability,
      ...(shakeout !== undefined ? { shakeout } : {}),
    });
    // The lineage never reached meta.json or the run row (it left the config
    // above), so the record is all there is to write — and it names the id, so
    // an operator reading the trajectory knows which predecessor went missing.
    if (missingPredecessor !== undefined) {
      trajectory.append({
        t: "harness",
        kind: "continue-dropped",
        detail: `--continue-from ${missingPredecessor}: no run directory, live or archived — starting a fresh character`,
      });
    }
    // The supervisor's own drop (`--continue-dropped`): the head it left
    // behind and why, so the trajectory says this fresh start was a decision.
    if (droppedHead !== undefined) {
      trajectory.append({
        t: "harness",
        kind: "continue-dropped",
        detail: `${droppedHead} not continued (${droppedReason}) — starting a fresh character on ${config.account}`,
      });
    }
  } else {
    await trajectory.clearPause(config.runId);
    // The run's turns and wakes so far, which this segment's numbering continues from.
    ({ turnOffset: resumeTurnOffset, wakesBefore: resumeWakes } = trajectory.appendResume(config.runId, {
      harnessVersion: version,
      ...(resumedPause !== undefined ? { after: resumedPause.reason, episodeElapsedMs: resumedPause.episodeElapsedMs } : {}),
    }));
    /*
     * The pause mark is consumed: meta.json says "paused" only while the run
     * is. The claude-code driver cannot reattach the CLI's own conversation
     * (the CLI owns that history; the runner starts a fresh session with the
     * same fixed prompt and the scratchpad), so such a resume is stamped
     * `resumedFresh` in meta.json — sticky: the run had at least one fresh
     * restart in its life, which a reader of its turns should know.
     */
    if (resumedMeta !== undefined) {
      const { pause: _pause, ...rest } = resumedMeta;
      resumedMeta = {
        ...rest,
        // Codex could resume its own thread, but the runner starts a fresh one
        // on purpose: the thread id is not run identity and a resumed run's
        // conversation should be exactly what the scratchpad note says it is.
        ...(DRIVER_TABLE[config.driver].kind === "scaffold" ? { resumedFresh: true } : {}),
      };
      await trajectory.writeMeta({ ...resumedMeta, harnessVersion: version, sdkVersion: SDK_VERSION, stackCommit: stack, config, comparability });
    }
    /*
     * A resume may tighten the leash (`--max-turns`, `--watchdogs-json`), and a
     * budget stamped at launch would then describe a run that no longer exists.
     * The tuple is re-stamped to what will actually be enforced, and the change
     * is recorded so the earlier portion is still readable in the trajectory.
     */
    if (
      resumedMeta !== undefined &&
      (resumedMeta.comparability === undefined ||
        !sameComparability(resumedMeta.comparability, comparability))
    ) {
      /*
       * The harness version moves with the tuple. A resumed run is driven by
       * the build that resumed it, and leaving the top-level stamp at the
       * launch build would have the run row and its own tuple naming two
       * different versions — on charts whose entire claim is comparability.
       */
      await trajectory.writeMeta({ ...resumedMeta, harnessVersion: version, sdkVersion: SDK_VERSION, stackCommit: stack, config, comparability });
      trajectory.append({
        t: "harness",
        kind: "comparability_restamped",
        // Whether anything but the build stamp moved: a resume onto a newer
        // commit always restamps, and only this says the leash actually changed.
        leashChanged:
          resumedMeta.comparability !== undefined &&
          !sameComparability(
            { ...resumedMeta.comparability, harnessVersion: version },
            comparability,
          ),
        before: resumedMeta.comparability ?? null,
        after: comparability,
      });
    }
    if (tokenRegenerated && resumedMeta !== undefined) {
      // Persist the new secret, or the next resume would regenerate again and
      // orphan this one. Everything else about the stored meta is preserved:
      // only `config` is replaced, and only its token differs.
      console.error(
        `[wrathbench] session token regenerated: the stored one was shorter than ` +
          `${MIN_TOKEN_LENGTH} chars (a pre-hardening run id, which the module now refuses as ` +
          `weak_token). No live session is stranded — the nightly worldserver recreate clears ` +
          `every module session.`,
      );
      await trajectory.writeMeta({ ...resumedMeta, harnessVersion: version, sdkVersion: SDK_VERSION, stackCommit: stack, config, comparability });
      trajectory.append({ t: "harness", kind: "token_regenerated", reason: "weak_stored_token" });
    }
  }

  /*
   * Where this episode's turn numbering continues from. `maxTurns` still counts
   * this process's turns; every turn recorded is the run's, so a resumed run's
   * turns-to-level is the run's cost and not this episode's.
   */
  const turnOffset = resumed ? resumeTurnOffset : 0;

  /*
   * Lease this token on the module before the child exists: binds it to the
   * run's account and yields the session secret the child authenticates with
   * (wrath-mcp/module/PROTOCOL.md, "Authentication"). The host keeps the port secret;
   * the child gets only this. A resume re-leases the stored token, which
   * rotates the secret and keeps the character binding. The secret is on the
   * trajectory's redaction list before the child exists (`leaseRunSecret`): a
   * snippet can print its own environment.
   */
  // A fan-out run leases nothing here: each character's token is leased as it
  // is logged in (`fanout-run.ts`), and `config.token` names no session.
  assertNoTenantAccount(config);
  const lease = config.fanout !== undefined ? { secret: undefined } : await leaseRunSecret({ moduleUrl: config.moduleUrl, token: config.token, account: config.account }, trajectory);
  if (config.fanout === undefined && lease.secret === undefined) console.error(`[wrathbench] ${(lease as { note: string }).note}`);

  /*
   * The session record (`session-record.ts`): the stack writes what the
   * character did into `session/` in the run directory, as it happens, and
   * the trajectory keeps the model side only. Opened after the lease, so the leased secret
   * is already on the scrub every line passes. The ring of nearby units is
   * live only: the writer removes it when the session closes, and the exit
   * hook catches the exits that never get that far.
   */
  // A fan-out run has no one record: each character's is opened in
  // `sessions/<Character>/` as it logs in, and all of them feed one drain.
  const session =
    config.fanout !== undefined
      ? undefined
      : openSessionRecord({ runDir, runsDir: config.runsDir, ...(config.world !== undefined ? { world: config.world } : {}), ownGuids: [...partyOwnGuids(config.party), ...(launchContext?.ownGuids ?? [])], token: config.token, scrub: (text) => trajectory.scrub(text) });
  const fanoutSignals = config.fanout !== undefined ? new RecordSignals() : undefined;
  // A definition's record ends are read off the one character's record as it is written (`end-conditions.ts`); a fan-out definition names none.
  session?.signals.watchEnds(endConditionsOf({ stopAtLevel: config.stopAtLevel ?? null, end: config.end }));
  process.on("exit", () => removeSessionRing(runDir));
  if (session !== undefined) void moduleIdentity(config.moduleUrl, moduleAuthHeaders()).then((m) => session.writer.setModule(m));

  /*
   * The program loop (`loop: "program"`): the sandbox also hosts
   * the model's program, a file workspace in the run directory whose routines
   * the stack runs and tracks, and the run sleeps between wakes
   * (`wake.ts`). The wake is made first: the program's facts are its from the
   * first one. The workspace is the run's, so a resume finds its files,
   * memory and registry where it left them.
   */
  const programWake =
    config.loop === "program"
      ? new ProgramWake({ trajectory, counts: () => (session?.signals ?? fanoutSignals)?.counts() ?? { deaths: 0, quests: 0 }, wakesBefore: resumeWakes, ...(config.seed !== undefined ? { seeded: true } : {}) })
      : undefined;
  /** How a seeded workspace's first load went (`loadCarried`): latched off the program's facts for the first turn's line. */
  let seedLoad: { ok: true } | { ok: false; error: string } | undefined;
  if (programWake !== undefined && session !== undefined) session.signals.onDeath = (ts) => programWake.onDeath(ts);
  // A fan-out run's characters share one drain, and any one's death wakes, by name.
  if (programWake !== undefined && fanoutSignals !== undefined) fanoutSignals.onDeath = (ts, character) => programWake.onDeath(ts, character);
  /**
   * The pinned start's sentence (`pinnedStartSentence`), on a run whose launch
   * note is the fresh character note: set beside that note, below, once a
   * continuation that fell through is known, and before the child first starts.
   */
  let pinnedStart: string | undefined;
  const sandbox = new SandboxHost({
    moduleUrl: config.moduleUrl,
    token: config.token,
    secret: lease.secret,
    account: config.account,
    scratchpad,
    snippetTimeoutMs: config.snippetTimeoutMs,
    pingGraceMs: config.sandboxPingGraceMs,
    onNotice: (n) => {
      trajectory.append({ t: "harness", ...n });
      programWake?.onNotice(n);
    },
    ...(programWake !== undefined
      ? {
          program: {
            workspace: new Workspace(join(runDir, PROGRAM_DIR)),
            onFact:
              config.seed === undefined
                ? programWake.onFact
                : (f: Parameters<ProgramWake["onFact"]>[0]) => {
                    if (seedLoad === undefined && f.kind === "loaded" && f.by === "carried") seedLoad = { ok: true };
                    if (seedLoad === undefined && f.kind === "load_failed" && f.by === "carried") seedLoad = { ok: false, error: f.error };
                    programWake.onFact(f);
                  },
          },
        }
      : {}),
    clientCache,
    ...(session !== undefined ? { session } : {}),
    ...(config.fanout !== undefined ? { fanout: { maxCharacters: config.fanout.characters }, signals: fanoutSignals } : {}),
    ...(config.arena !== undefined && config.fanout !== undefined ? { arena: { size: config.fanout.characters } } : {}),
    // A run whose model chooses its start is told the pairs again whenever a createSession names one no character can have;
    // a run with a pinned start is told the pin again whenever a createSession off it is refused (`pinnedStart`, set below).
    ...(config.chooseStart === true
      ? { resultNote: chosenStartNote }
      : { resultNote: (res: SnippetResult) => (pinnedStart === undefined || !sandbox.pinHeld ? undefined : pinnedStartNote(res, pinnedStart)) }),
  });
  // A death wake says what killed the character, from the child's latch, at fan-out each seat's (`wake.ts`, `deathLine`, `fanoutDeathLine`).
  if (programWake !== undefined) programWake.useDeathCause((character) => sandbox.deathCause(character));
  // A fan-out wake reads each character's worn gear from its seat: the roll-up's briefs carry none.
  if (programWake !== undefined && config.fanout !== undefined) programWake.useWorn(() => sandbox.wornDurabilityAll());
  /** A fan-out run's roster, on that sandbox: its seats, their leases and their records (`fanout-run.ts`). */
  const roster: CharacterRoster | undefined =
    config.fanout !== undefined && fanoutSignals !== undefined
      ? openFanout({ fanout: config.fanout, moduleUrl: config.moduleUrl, runDir, runsDir: config.runsDir, ...(config.world !== undefined ? { world: config.world } : {}), sandbox, secrets: trajectory, signals: fanoutSignals, ownGuids: [...(launchContext?.ownGuids ?? []), ...(config.arena?.opponents ?? [])] })
      : undefined;
  /** Stop the sandbox, then close the record it was draining into: bounded, and never the reason an exit fails. */
  const stopSandbox = async (): Promise<void> => {
    await sandbox.stop();
    if (session !== undefined) await settledWithin(session.writer.close(), 10_000);
  };
  /**
   * Give a run's game sessions back, as each exit below decides: `logout`
   * frees the account (a finished run, and the pauses that free it), without
   * it the session stays in the world for an in-place retry. `ended` says the
   * run will never resume. A single character is logged out by its own
   * client, before the sandbox stops, and its lease released when the run
   * has ended. A fan-out run's characters are given back by the roster once
   * the sandbox has stopped, with the port secret, their records closed
   * either way; a paused one keeps on record which of them were in the
   * world, so the resume brings those back.
   */
  const releaseSessions = async (o: { logout: boolean; ended: boolean }): Promise<void> => {
    if (roster === undefined) {
      if (o.logout) {
        try {
          await sandbox.evalSnippet("if (typeof sdk !== 'undefined' && sdk) { try { await sdk.deleteSession(); } catch {} }");
        } catch {
          // Best-effort: a dead sandbox or module leaves the session to the
          // module's own logout path.
        }
      }
      await stopSandbox();
      if (o.ended) await releaseSessionSecret({ moduleUrl: config.moduleUrl, token: config.token }).catch(() => undefined);
      return;
    }
    const before = roster.snapshot();
    await stopSandbox();
    await settledWithin(roster.shutdown({ logout: o.logout }), 10_000 + 2_000 * before.length);
    if (!o.ended) writeRoster(runDir, before);
  };
  /*
   * The episode clock continues from where the last segment left it: a
   * paused run's meta.json carries the wall clock it had spent, so a 90-minute
   * budget is 90 minutes of play however many times the fleet restarted
   * underneath it. A pause written before the mark existed resumes at zero.
   */
  const elapsedBeforeMs = resumedPause?.episodeElapsedMs ?? 0;
  const watchdogs = new Watchdogs(config.watchdogs, Date.now, elapsedBeforeMs, { stopAtLevel: config.stopAtLevel ?? null, end: config.end });
  if (resumed && elapsedBeforeMs > 0) {
    console.error(`[wrathbench] episode clock resumes at ${Math.round(elapsedBeforeMs / 60_000)}m`);
  }
  // Every wake block states this clock against the limit, on a run whose prompt states its clock (operator, 2026-12-07).
  const wakeLimitMs = wakeClockLimit(config);
  if (programWake !== undefined && wakeLimitMs !== null) programWake.useClock(() => watchdogs.elapsedMs(), wakeLimitMs);

  const metaNow = (): RunMeta => ({
    runId: config.runId,
    harnessVersion: version,
    sdkVersion: SDK_VERSION,
    stackCommit: stack,
    startedAt: Date.now(),
    config,
    comparability,
    ...(shakeout !== undefined ? { shakeout } : {}),
  });
  const pauseMark = (p: { reason: PauseMark["reason"]; detail?: string | undefined; notBefore?: number }): PauseMark => ({
    reason: p.reason,
    ...(p.detail !== undefined ? { detail: p.detail } : {}),
    at: Date.now(),
    episodeElapsedMs: watchdogs.elapsedMs(),
    ...(p.notBefore !== undefined ? { notBefore: p.notBefore } : {}),
  });
  // A stopped runner must still leave a run that says what happened to it.
  // Two signals, two meanings:
  //  - SIGTERM is what a supervisor sends — `docker compose stop`, a drain, a
  //    recreate. The run PAUSES as `operator-pause`: clock stopped, session
  //    released, resumable with --resume. The fleet's stop must not cost a run.
  //  - SIGINT is the operator's Ctrl-C on a hand-started run: `manual`.
  // The verdict is written FIRST, synchronously, before the driver is asked
  // to do anything: on 2026-09-20 the kubelet evicted the fleet pod under
  // DiskPressure and SIGKILLed it two seconds after SIGTERM, inside the
  // cooperative unwind, and the freeplay run it was playing was left with
  // neither a termination nor a pause — invisible to the resume planner and
  // its level-7 character wiped by the next launch's hygiene. The pause row,
  // its trajectory record and the meta.json mark are a few synchronous writes
  // and they land before this handler returns; whatever the kill grace is,
  // the run reads as paused. Then the driver unwinds cooperatively (the
  // request in flight is abandoned, the CLI child torn down, the session
  // released); its own pause write is a no-op against the row already there,
  // and a backstop exits the process if the unwind wedges.
  let stopping = false;
  const abort = new AbortController();
  /** The pause row, its record and its meta.json mark, written now rather than after the unwind. */
  const pauseNow = (req: { reason: PauseMark["reason"]; detail: string }): void => {
    try {
      const row = trajectory.runRow(config.runId);
      const ended = row !== null && (row["termination_reason"] ?? null) !== null;
      // A run that already has its termination keeps it; a pause never
      // overwrites a verdict.
      // Nor does it move a pause already there: a run that paused on its
      // provider and is then stopped keeps that pause's reason AND its
      // instant, which is what the resume cadence counts from.
      // The record, the row's first attempt and the mark land before this
      // returns; a row that met a lock keeps retrying behind it.
      if (!ended) {
        trajectory.pauseWithMark(config.runId, pauseMark(req), readMeta(runDir) ?? metaNow()).catch((err: unknown) => {
          console.error(`[wrathbench] could not write the pause row: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
    } catch (err) {
      console.error(`[wrathbench] could not write the pause record at once: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const onSignal = (sig: "SIGINT" | "SIGTERM"): void => {
    if (stopping) process.exit(130);
    stopping = true;
    const req: StopRequest =
      sig === "SIGTERM"
        ? { kind: "pause", reason: "operator-pause", detail: `${sig}: supervisor stop` }
        : { kind: "terminate", detail: sig };
    console.error(
      req.kind === "pause"
        ? `\n${sig}: pausing run as \`operator-pause\` (resume with --resume ${config.runId})`
        : `\n${sig}: terminating run as \`manual\``,
    );
    if (req.kind === "pause") pauseNow(req);
    abort.abort(req);
    // Backstop: never hang forever waiting for a wedged child or snippet. If
    // the loop has not written its record by then, write it here so the run
    // is never left with neither a termination nor a pause.
    setTimeout(() => {
      const row = trajectory.runRow(config.runId);
      const recorded = row !== null && ((row["termination_reason"] ?? null) !== null || (row["pause_reason"] ?? null) !== null);
      if (!recorded) {
        // The exit follows at once: a backstop does not wait on a lock.
        if (req.kind === "pause") {
          trajectory.pauseWithMark(config.runId, pauseMark({ reason: req.reason, detail: `${req.detail} (backstop)` }), readMeta(runDir) ?? metaNow()).catch(() => undefined);
        } else {
          trajectory.setTermination(config.runId, "manual", `${req.detail} (backstop)`).catch(() => undefined);
        }
      }
      process.exit(130);
    }, req.kind === "pause" ? 60_000 : 20_000).unref();
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  /*
   * The observation stalled (loop.ts, `noteObservationStall`): the sandbox's
   * event stream is closed and nothing has moved for the whole reconnect
   * window. The run stops the way a supervisor stop does — the pause written
   * first, then the driver unwound through the same abort — but as
   * `observation-stalled`, which the scheduler resumes on the defer ladder a
   * provider pause cools on (lapse.ts, `STALL_PAUSE`). A stop already under
   * way keeps its own verdict.
   */
  const onObservationStalled = (detail: string): void => {
    if (stopping || abort.signal.aborted) return;
    const req: StopRequest = { kind: "pause", reason: STALL_PAUSE, detail };
    console.error(`[wrathbench] observation stalled: pausing run as \`${STALL_PAUSE}\` (resume with --resume ${config.runId})`);
    pauseNow(req);
    abort.abort(req);
  };

  console.error(
    `[wrathbench] run ${config.runId} (${resumed ? "resumed" : "new"}) — driver ${config.driver}${adapter !== undefined ? ` (${adapter.label})` : ""}, harness ${version}`,
  );
  if (config.episode !== undefined) {
    console.error(
      `[wrathbench] episode ${config.episode}${episodeOverrideOf(config) ? " (OVERRIDDEN — not a clean tier run)" : ""}`,
    );
  }
  if (shakeout !== undefined) {
    console.error(`[wrathbench] ${shakeout.toUpperCase()} — this run is NOT a scored result`);
  }
  console.error(`[wrathbench] trajectory: ${runDir}`);

  // Names still standing on the account after hygiene (slot-eaters it could
  // not delete). The model chooses its own name, so these are the
  // ones it must not choose: `createSession` REUSES an existing character of
  // that name, and landing on one is a `stale-character` attempt burned.
  let takenNames: string[] = [];
  if (!resumed) {
    // Episode hygiene (fresh character per episode): the account has
    // ~10 character slots and every character on it is disposable between
    // episodes. Clear them so whatever name the model picks is free.
    //
    // Best-effort on what it deletes, strict on what it BELIEVES: the run
    // starts only once an OK listing has actually been read (hygiene.ts has
    // the 2026-08-24 history — a refused listing during the core's post-logout
    // linger used to read as "clear", and three scored e90s started on their
    // predecessor's character). A refusal terminates the run as a
    // zero-response `stale-character`, which the stillborn path below
    // archives and the scheduler's defer ladder retries in a minute — after
    // the core has released the account. The guids hygiene saw arm the
    // watchdogs' first-observation tripwire, the belt to this braces.
    // A fan-out run clears each of its accounts the same way, keeping the
    // characters staged on it; the first one that cannot be read ends the
    // launch as the single account's refusal does. What follows this block
    // (the names a model must not pick, the freshness tripwire) is one
    // character's, so the last account's outcome stands in and is then
    // ignored below.
    const fanoutAccounts = config.fanout?.accounts ?? [];
    for (const account of fanoutAccounts.slice(0, -1)) {
      const h = await clearAccountCharacters({
        moduleUrl: config.moduleUrl,
        token: config.token,
        account,
        log: (line) => console.error(`[wrathbench] ${account}: ${line}`),
        keep: (config.fanout?.staged ?? []).filter((s) => s.account.toUpperCase() === account.toUpperCase()).map((s) => s.character),
        owners: ownersOf(account),
        allowCharacterDelete,
      });
      if (!h.ok) {
        console.error(`[wrathbench] ${account}: ${h.reason}`);
        await trajectory.setTermination(config.runId, "stale-character", `${account}: ${h.reason}`);
        await trajectory.finish();
        try {
          const moved = archiveStillborn();
          if (moved !== null) console.error(`[wrathbench] no model response — archived to ${moved}`);
        } catch (err) {
          console.error(`[wrathbench] could not archive ${config.runId}: ${err instanceof Error ? err.message : String(err)}`);
        }
        wiki?.close();
        process.exit(1);
      }
      if (h.cleared > 0) trajectory.append({ t: "harness", kind: "hygiene", cleared: h.cleared });
    }
    const lastAccount = fanoutAccounts.at(-1);
    const hygiene = await clearAccountCharacters({
      moduleUrl: config.moduleUrl,
      token: config.token,
      account: lastAccount ?? config.account,
      log: (line) => console.error(`[wrathbench] ${line}`),
      // A continuation keeps its predecessor's character, and every launch
      // keeps another ref's freeplay character it shares the account with;
      // everything else on the account is the usual leftover — unless a run
      // that has not ended still owns it, or it is levelled and unaccounted
      // for (hygiene's own guard, from the run directories).
      keep: [
        ...(continuation !== undefined ? [continuation.character] : []),
        ...(staged !== undefined ? [staged] : []),
        ...keepCharacters,
        ...(lastAccount !== undefined ? (config.fanout?.staged ?? []).filter((s) => s.account.toUpperCase() === lastAccount.toUpperCase()).map((s) => s.character) : []),
      ],
      owners: ownersOf(lastAccount ?? config.account),
      allowCharacterDelete,
    });
    if (!hygiene.ok) {
      console.error(`[wrathbench] ${hygiene.reason}`);
      await trajectory.setTermination(config.runId, "stale-character", hygiene.reason);
      await trajectory.finish();
      try {
        const moved = archiveStillborn();
        if (moved !== null) console.error(`[wrathbench] no model response — archived to ${moved}`);
      } catch (err) {
        console.error(`[wrathbench] could not archive ${config.runId}: ${err instanceof Error ? err.message : String(err)}`);
      }
      wiki?.close();
      process.exit(1);
    }
    if (hygiene.cleared > 0) {
      console.error(`[wrathbench] hygiene: cleared ${hygiene.cleared} leftover character(s)`);
      trajectory.append({ t: "harness", kind: "hygiene", cleared: hygiene.cleared });
    }
    // A kept character is as taken as a slot-eater: `createSession` on its
    // name would reuse it, and the tripwire below would end the run. So is
    // one the guard refused to delete.
    const ownName = continuation?.character ?? staged;
    const keptOthers = hygiene.kept.filter((k) => ownName === undefined || k.name.toLowerCase() !== ownName.toLowerCase());
    takenNames = [...hygiene.leftover, ...keptOthers.map((k) => k.name), ...hygiene.protected.map((p) => p.name)];
    if (keptOthers.length > 0) {
      console.error(`[wrathbench] hygiene: kept ${keptOthers.map((k) => k.name).join(", ")} (another ref's freeplay character on this account)`);
    }
    for (const p of hygiene.protected) {
      console.error(`[wrathbench] hygiene: KEPT ${p.name} (guid ${p.guid || "?"}${p.level !== null ? `, level ${p.level}` : ""}) — ${p.why}`);
      trajectory.append({ t: "harness", kind: "hygiene-kept", character: p.name, guid: p.guid, level: p.level, detail: p.why });
    }
    if (hygiene.leftover.length > 0) {
      console.error(
        `[wrathbench] hygiene: ${hygiene.leftover.length} leftover character(s) not cleared (${hygiene.leftover.join(", ")}) — proceeding, the model is told not to pick them`,
      );
    }
    const own = ownName === undefined ? undefined : hygiene.kept.find((k) => k.name.toLowerCase() === ownName.toLowerCase());
    if (staged !== undefined) {
      // A staged character that is not on the account is a staging that did
      // not land: nothing here can make one, and creating a fresh character
      // in its place would run the attempt on the wrong start. Ended like a
      // hygiene refusal — no response, archived — so the roster reads the
      // verdict and the party's other members are ended with it.
      if (own === undefined) {
        const detail = `the staged character ${staged} is not on ${config.account} — the staging did not land`;
        console.error(`[wrathbench] ${detail}`);
        await trajectory.setTermination(config.runId, "stale-character", detail);
        await trajectory.finish();
        try {
          const moved = archiveStillborn();
          if (moved !== null) console.error(`[wrathbench] no model response — archived to ${moved}`);
        } catch (err) {
          console.error(`[wrathbench] could not archive ${config.runId}: ${err instanceof Error ? err.message : String(err)}`);
        }
        wiki?.close();
        process.exit(1);
      }
      // The staging gave it its history on purpose: the freshness belt stays
      // off, as on a continuation.
      console.error(`[wrathbench] staged character ${own.name} (guid ${own.guid}) is on ${config.account}`);
      trajectory.append({ t: "harness", kind: "staged-character", character: own.name, guid: own.guid });
    } else if (continuation !== undefined && own !== undefined) {
      // The character is there: the chain goes on, and the freshness belt
      // stays off, as on a resume — this character is meant to have history.
      console.error(`[wrathbench] continuing ${continuation.from}: ${own.name} (guid ${own.guid}) is on ${config.account}`);
      trajectory.append({ t: "continue", from: continuation.from, character: own.name, guid: own.guid });
    } else {
      if (continuation !== undefined) {
        // The predecessor's character is gone (deleted by hand, or by another
        // account's hygiene): nothing to continue. The run goes on as a fresh
        // one and says so everywhere the lineage was written, and the copied
        // notes go with it — they describe a character that no longer exists.
        const detail = `${continuation.character} is not on ${config.account} any more — starting a fresh character instead of continuing ${continuation.from}`;
        console.error(`[wrathbench] ${detail}`);
        await trajectory.dropContinuation(config.runId, detail);
        config = { ...config, character: undefined, continuedFrom: undefined };
        if (existsSync(scratchpad.path)) rmSync(scratchpad.path);
        // The program files it carried describe that character too: the
        // workspace starts empty, before the sandbox's first start loads them.
        if (carriedFiles) dropCarriedProgramFiles(runDir);
        continuation = undefined;
      }
      // The freshness tripwire is one character's first sight; a fan-out
      // run's characters are logged in one by one and judged by nothing here.
      if (config.fanout === undefined) watchdogs.expectFreshCharacter(new Set(hygiene.seen.values()));
    }
  }

  // A resumed fan-out run brings back the characters that were in the world
  // when it paused, before the model's first turn.
  const fanoutLost = roster !== undefined && resumed ? await roster.resume() : [];
  if (roster !== undefined && config.fanout !== undefined) {
    for (const l of fanoutLost) console.error(`[wrathbench] ${l.character} was not logged back in: ${trajectory.scrub(l.error)}`);
    trajectory.append({ t: "harness", kind: "fanout", characters: config.fanout.characters, accounts: config.fanout.accounts.length, ...(resumed ? { back: roster.views().filter((v) => v.state === "in").map((v) => v.character) } : {}) });
  }

  /* The resumed run's session note (prompt.ts owns the wording). */
  const resumeNote = (): string => {
    const spentM = Math.round(elapsedBeforeMs / 60_000);
    const budgetMs = config.watchdogs.episodeMs;
    const clock =
      budgetMs !== null && budgetMs !== undefined
        ? `${spentM} minutes elapsed of ${Math.round(budgetMs / 60_000)}`
        : `${spentM} minutes elapsed`;
    const last = trajectory.lastState(config.runId);
    const seen =
      last === null || (last.level === undefined && last.xp === undefined)
        ? ""
        : ` It was last observed at level ${last.level ?? "?"}` +
          (last.xp !== undefined ? ` with ${last.xp} xp` : "") +
          `, and that progress is still there.`;
    return resumeSessionNote({
      character: config.character,
      race: config.race,
      class: config.class,
      clock,
      seen,
      raceName: raceName(config.race),
      className: className(config.class),
      ...(config.loop === "program" ? { program: true } : {}),
      ...(config.chooseStart === true ? { chooseStart: true } : {}),
    });
  };

  /* The continued run's session note: the predecessor's character, as it was last seen there. */
  const continueNote = (c: Continuation): string => {
    const last = lastStateIn(c.dir, c.from);
    const seen =
      last === null || (last.level === undefined && last.xp === undefined)
        ? ""
        : ` It was last observed at level ${last.level ?? "?"}` +
          (last.xp !== undefined ? ` with ${last.xp} xp` : "") +
          `, and that progress is still there.`;
    return continuedSessionNote({
      character: c.character,
      race: c.race,
      class: c.class,
      from: c.from,
      seen,
      raceName: raceName(c.race),
      className: className(c.class),
      ...(config.loop === "program" ? { programFiles: carriedFiles } : {}),
    });
  };

  /*
   * A pinned start (`pinnedStartOf`), set before any child starts, so the
   * first one already refuses a createSession off the pin; the fixed loop
   * also repeats the sentence until a character exists.
   */
  const pin = pinnedStartOf({ config, resumed, staged, continuation });
  if (pin !== undefined) {
    pinnedStart = pinnedStartSentence({ race: pin.race, class: pin.class, raceName: raceName(pin.race), className: className(pin.class) });
    sandbox.pinStart(pin);
  }

  /*
   * A seeded workspace is loaded before the first request, so the first turn
   * can say what it holds and whether it loaded: the sandbox's first start
   * loads it (`loadCarried`) and starts nothing, as a resume's start does its
   * program. A start that fails leaves the files unloaded, and the line says
   * they did not load.
   */
  if (!resumed && config.seed !== undefined && programWake !== undefined) {
    try {
      await sandbox.start();
    } catch (err) {
      seedLoad ??= { ok: false, error: `the sandbox did not start (${err instanceof Error ? err.message : String(err)})` };
    }
    seedLoad ??= { ok: false, error: "the sandbox reported no load" };
  }
  const seedNotices =
    !resumed && config.seed !== undefined && seedLoad !== undefined
      ? [{ ts: Date.now(), kind: "session_note", text: workspaceFilesNote({ files: config.seed.files, ...(seedLoad.ok ? {} : { loadError: seedLoad.error }) }) } as const]
      : [];
  const launchNotices = roster !== undefined && config.fanout !== undefined
      ? [
          {
            ts: Date.now(),
            kind: "session_note",
            text: fanoutSessionNote({
              characters: config.fanout.characters,
              staged: (config.fanout.staged ?? []).map((s) => s.character),
              resumed,
              back: roster.views().filter((v) => v.state === "in").map((v) => v.character),
              lost: fanoutLost,
              ...(config.loop === "program" ? { program: true } : {}),
            }),
          } as const,
        ]
      : resumed
      ? [
          {
            ts: Date.now(),
            kind: "session_note",
            text: resumeNote(),
          } as const,
        ]
      : continuation !== undefined
        ? [
            {
              ts: Date.now(),
              kind: "session_note",
              text: continueNote(continuation),
            } as const,
          ]
        : staged !== undefined
          ? [
              {
                ts: Date.now(),
                kind: "session_note",
                text: stagedCharacterNote({
                  character: staged,
                  level: stagedLevel,
                  raceName: raceName(config.race) ?? `race ${config.race}`,
                  className: className(config.class) ?? `class ${config.class}`,
                }),
              } as const,
            ]
          : [
          {
            ts: Date.now(),
            kind: "session_note",
            text:
              config.chooseStart === true
                ? chooseCharacterNote({ taken: takenNames })
                : freshCharacterNote({
                    race: config.race,
                    class: config.class,
                    raceName: raceName(config.race),
                    className: className(config.class),
                    taken: takenNames,
                  }),
          } as const,
        ];
  // The seeded workspace's line follows the session note; every other run's notices are as they were.
  const initialNotices = seedNotices.length > 0 ? [...launchNotices, ...seedNotices] : launchNotices;

  // A party's end, reached by another member first: the roster asks this run
  // to follow it, and the watchdogs end it the way its own end would — the
  // driver winds down and its closing result is recorded (`end-request.ts`).
  // A resumed program-loop run brings its program back before the first
  // request, as the resume note says: the stack's host loads the last loaded
  // version and starts the routines that were running from the top.
  if (resumed && programWake !== undefined) {
    try {
      await sandbox.start();
    } catch (err) {
      console.error(`[wrathbench] the program's sandbox did not start on resume: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const stopEndWatch = watchEndRequest({
    runDir,
    since: segmentStartedAt,
    onRequest: (req) => {
      console.error(`[wrathbench] party end requested: ${req.reason} (${req.detail}) — ending at the next watchdog check`);
      watchdogs.noteEndRequest(req);
    },
  });
  // One side of an arena match: the referee's orders, carried out beside the episode on this run's own characters.
  const stopArena =
    config.arena !== undefined && roster !== undefined
      ? watchArena(
          new ArenaSide({
            runDir,
            characters: (config.fanout?.staged ?? []).map((s) => ({ character: s.character, guid: s.guid })),
            online: (c) => roster.views().some((v) => v.character === c && v.state === "in"),
            login: (c) => roster.login({ name: c }),
            logout: (c) => roster.logout(c),
            seat: (c) => sandbox.arenaState(c),
            step: (step, c) => sandbox.arenaStep(step, c),
            notice: (text) => sandbox.raiseNotice("arena_round", text),
            log: (line) => {
              console.error(`[wrathbench] ${line}`);
              trajectory.append({ t: "harness", kind: "arena", detail: trajectory.scrub(line) });
            },
          }),
          (line) => console.error(`[wrathbench] ${trajectory.scrub(line)}`),
        )
      : undefined;
  const episode = (
    driver.runEpisode !== undefined
      ? driver.runEpisode({
          config,
          runDir,
          sandbox,
          scratchpad,
          episodic,
          wiki,
          trajectory,
          watchdogs,
          initialNotices,
          turnOffset,
          signal: abort.signal,
          onObservationStalled,
          ...(programWake !== undefined ? { programWake } : {}),
        })
      : runLoop({
          config,
          adapter: adapter!,
          sandbox,
          scratchpad,
          episodic,
          wiki,
          trajectory,
          watchdogs,
          initialNotices,
          turnOffset,
          signal: abort.signal,
          onObservationStalled,
          usage: goUsageGaugeFor(config, trajectory),
          ...(programWake !== undefined ? { programWake } : {}),
          // The fixed loop alone keeps no earlier turn: the CLI drivers hold the launch note in their own conversation.
          ...(pinnedStart !== undefined ? { pinnedStart } : {}),
        })
  ).finally(async () => {
    stopEndWatch();
    // Before the sessions are given back: a tick in flight may hold a login.
    await stopArena?.();
  });
  let outcome: Awaited<typeof episode>;
  try {
    outcome = await episode;
  } catch (err) {
    /*
     * The episode threw past its own catch: in practice a verdict whose
     * run.sqlite write still met a lock after its retries. The verdict is in
     * trajectory.jsonl already (appended before the row), and the supervisor
     * reads it from there (`readRunFact`), or, for a pause, from the meta.json
     * mark written here as the normal path writes it. What must not be skipped
     * is the cleanup, by the same rules as below: the session deleted and its
     * secret released for an end, the session deleted (secret kept for the
     * resume) for the pauses that free it, the sandbox stopped and the file
     * closed, before the error leaves the process.
     */
    console.error(`[wrathbench] the episode failed: ${err instanceof Error ? err.message : String(err)}`);
    const paused = trajectory.recordedPause;
    if (paused !== null && readMeta(runDir)?.pause === undefined) {
      try {
        trajectory.writeMeta({ ...(readMeta(runDir) ?? metaNow()), pause: paused }).catch(() => undefined);
      } catch (e) {
        console.error(`[wrathbench] could not write the pause mark: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    await releaseSessions({
      logout: paused === null || paused.reason === "operator-pause" || paused.reason === STALL_PAUSE || paused.reason === SUBSCRIPTION_PAUSE,
      ended: paused === null,
    }).catch(() => undefined);
    await trajectory.finish();
    wiki?.close();
    throw err;
  }

  if (outcome.kind === "paused") {
    /*
     * The pause mark: what a supervisor reads to find resumable runs, and
     * what the next --resume continues the episode clock from. Written before
     * the session is touched so a crash in the release still leaves a
     * resumable run.
     */
    // Once per segment, like the pause itself: when the signal handler has
    // already marked this pause, the mark stands — rewriting it here would move
    // its instant by however long the unwind took. (`--resume` consumes the
    // mark, so one that is present is this segment's.)
    const metaThen = readMeta(runDir);
    if (metaThen?.pause === undefined) await trajectory.writeMeta({ ...(metaThen ?? metaNow()), pause: pauseMark(outcome) });
  }
  // A finished run frees its module session so the account is not held
  // (the realm caps characters/sessions per account). So does a run the
  // supervisor paused: the fleet is going down, and the account must be
  // free for the resume (same character — logout, never a wipe). So does a
  // run whose observation stalled: the session is what stopped reporting,
  // and the resume's fresh one is the cure. So does a freeplay run the
  // usage budget stopped: it waits hours or days for a usage window,
  // and nothing retries it in place. A run
  // paused by its provider keeps the session alive on purpose: that is
  // the in-place retry path, and the roster frees it when it moves on.
  // The token's lease goes with a terminated run; a resume never follows a
  // termination, so nothing will present that secret again.
  await releaseSessions({
    logout:
      outcome.kind === "terminated" ||
      outcome.reason === "operator-pause" ||
      outcome.reason === STALL_PAUSE ||
      outcome.reason === SUBSCRIPTION_PAUSE,
    ended: outcome.kind === "terminated",
  });
  if (outcome.kind === "paused") {
    const reset = outcome.notBefore !== undefined ? ` (provider reset at ${new Date(outcome.notBefore).toISOString()})` : "";
    console.error(`[wrathbench] paused: ${outcome.reason}${reset} — resume with --resume ${config.runId}`);
  } else {
    console.error(`[wrathbench] terminated: ${outcome.reason}${outcome.detail !== undefined ? ` (${outcome.detail})` : ""}`);
  }
  // Every write landed (or threw to its caller), the file checkpointed and
  // back on the rollback journal: a finished or paused run is run.sqlite alone.
  await trajectory.finish();
  /*
   * A launch that did not happen does not become a run. A terminated run with
   * zero `response` records — the provider was dead on the first request, the
   * key was refused, the adapter threw before a turn existed — is moved into
   * `data/runs/archive/` right here, after the termination row is written and
   * the trajectory is closed, so no listing ever counts it. A PAUSE is not a
   * termination: a paused run with no response yet is resumed, not buried.
   */
  if (outcome.kind === "terminated") {
    try {
      const moved = archiveStillborn();
      if (moved !== null) console.error(`[wrathbench] no model response — archived to ${moved}`);
    } catch (err) {
      console.error(`[wrathbench] could not archive ${config.runId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (stopping) {
    wiki?.close();
    process.exit(130);
  }
  wiki?.close();
}

/**
 * `--usage-max-pct <scored>,<freeplay>`: a credential's usage thresholds, each
 * a percent in (0, 100]. Anything else is refused by `loadRunConfig`'s schema.
 */
export function usageMaxPctOf(raw: string): { scored: number; freeplay: number } | undefined {
  const [a, b] = raw.split(",").map((x) => Number(x.trim()));
  return a === undefined || b === undefined || !Number.isFinite(a) || !Number.isFinite(b) ? undefined : { scored: a, freeplay: b };
}

/**
 * The OpenCode Go allowance a fixed-loop run draws on, as the loop's usage
 * gauge (`opencode-go.ts`), or undefined for any run that draws on none: not
 * on a Go base, on no credential, on the free side (a `$0` Go model, which
 * runs on the free credential and does not draw the allowance) unless its
 * credential has a usage budget, no key in the environment, or a base with
 * no usage endpoint. A paid model runs on the paid credential whatever its
 * budget's kind — the side the supervisor reads too (`readsGoUsage`) — so a
 * run on a `runs` budget records its readings and its overage marks like one
 * on a `usage` budget; with no thresholds of its own only a spent window
 * stops it (`thresholdsOf`). The key is handed to the reader and nothing else.
 */
export function goUsageGaugeFor(config: RunConfig, trajectory: Trajectory): GoUsageGauge | undefined {
  if (!isOpenCodeGoBase(config.apiBase) || config.credential === undefined) return undefined;
  const paid = billingOf({ model: config.model ?? "", apiBase: config.apiBase, driver: config.driver, ...(config.billing !== undefined ? { billing: config.billing } : {}) }) === "paid";
  if (!paid && config.usageMaxPct === undefined) return undefined;
  const url = goUsageUrl(config.apiBase);
  const key = process.env[config.apiKeyEnv];
  if (url === undefined || key === undefined || key.length === 0) return undefined;
  return new GoUsageGauge(config.credential, url, key, (u) => trajectory.recordSubscriptionUsage(u), {
    onNote: (text) => console.error(`[wrathbench] ${text}`),
  });
}

if (import.meta.main) {
  void main();
}
