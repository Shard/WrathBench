#!/usr/bin/env bun
/**
 * `bun wb <group> <command> [args…]`: one front door to the operator's
 * scripts. It is for people only.
 *
 * Every command is a fixed argv in front of the operator's own arguments,
 * which pass through untouched, `--help` included. So `bun wb fleet status`
 * is exactly `bun infra/run-fleet.ts --status`, run where the data is. The
 * scripts keep their paths and their own flags. The chart, the supervisor and
 * the config store go on calling them by path and never through here: a
 * roster or a run launched through wb would hide from the argv matchers the
 * drain and the archive guard read.
 *
 * Where a command runs is decided once, here:
 *
 *  - A `runner` command reads or writes the data volume: the fleet's state,
 *    the config store, the smokes' accounts. On a cluster it runs in the
 *    runner pod, as `kubectl -n <ns> exec -i deploy/<release>-runner -- bun
 *    <path> …`. The pod is only ever asked to run a file its image already
 *    has, never this one, because the deployed image can be older than the
 *    checkout (mid-release, on a branch, after a merge before the pin). When
 *    such a command fails and its file is not in the pod, wb names the image
 *    the pod runs. A row whose meaning rests on a flag the file gained later
 *    names that flag, and wb checks the pod's copy carries it before running
 *    anything: an older file would ignore the flag and do something else.
 *  - A `host` command runs on this machine, from the repository root. The
 *    release, the fleet's update window and the server probe drive kubectl
 *    themselves; the site and data commands write this checkout or the public
 *    bucket.
 *
 * The cluster is the default target. `--local`, or WRATHBENCH_TARGET=local,
 * targets the compose quickstart on this machine instead: a runner command is
 * exec'd into compose's `runner` container, and a command with no compose
 * form is refused. The namespace and the release come from
 * WRATHBENCH_K8S_NAMESPACE and WRATHBENCH_K8S_RELEASE (default `wrathbench`),
 * or `-n`/`--release`; a host script gets them through that same environment,
 * never as an added flag. `--env NAME=value`, repeatable, sets a variable for
 * the command alone: `env NAME=value` after kubectl's `--` in the pod,
 * compose's `-e` in the container, the environment of a host command. Only
 * what is named goes; wb never forwards its own environment, where the
 * secrets are. Global flags go before the group. Everything after the
 * command belongs to the script.
 */

import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dir, "..");
const COMPOSE_FILE = "infra/compose.yml";

/** Where a command's argv is executed. */
/**
 * Where a form runs: here (`host`), in the runner (the operator's shell pod, or
 * compose's `runner`), or in the fleet pod (`fleet`), the one that holds the
 * Kubernetes token, the run-pod template and the research loop's directory.
 */
export type Place = "runner" | "host" | "fleet";

/** One way to run a command: a fixed argv, then the operator's arguments. */
export interface Form {
  readonly place: Place;
  readonly argv: readonly string[];
}

export interface Entry {
  readonly group: string;
  readonly command: string;
  /** What the command takes, for the help line. */
  readonly takes?: string;
  readonly summary: string;
  readonly cluster: Form;
  /** The compose quickstart's form; null when there is none, and --local is refused. */
  readonly local: Form | null;
  /**
   * A flag the runner's copy of the file must carry before this runs there on
   * the cluster. bootstrap.ts from before `--accounts-only` ignores its
   * arguments and runs the whole bootstrap, which in the runner pod would
   * re-advertise the realm; so the row is refused until the image has it.
   * Under --local the runner's file is this checkout's (compose bind-mounts it).
   */
  readonly requires?: string;
}

/** The groups, in help order, with what each is for. A group with no command is not here. */
export const GROUPS: Readonly<Record<string, string>> = {
  fleet: "the supervisor: what it runs, what it would run, and its update window",
  run: "one episode by hand",
  config: "the config store (the fleet config)",
  campaign: "probe campaign definitions",
  modules: "modules in the config store, the suites that measure them, and copies out of it",
  release: "build the images, release them, and the deploy window",
  server: "the worldserver's module, and the viewer",
  accounts: "game accounts: the harness's, the operator's GM spectator, the party stager's, the camera's, and the characters on them",
  smoke: "the smoke scripts under infra/smoke",
  site: "the public site",
  data: "prices and logos this checkout carries",
  chart: "checks on the Helm chart",
  inspect: "read-only views of runs, the audit log and the publisher; bounded, never a token",
  store: "the derived stores side by side while the tee feeds the sqlite file; read-only",
  export: "results in outside formats (the ladders as Every Eval Ever records, runs as JSONL rows), written here and sent nowhere",
  dashboard: "the dashboard rendered here over fixture runs: both builds, headless screenshots",
};

/** Runs in the runner: the pod on a cluster, compose's `runner` container under --local. */
function inRunner(...argv: string[]): Pick<Entry, "cluster" | "local"> {
  const form: Form = { place: "runner", argv };
  return { cluster: form, local: form };
}

/**
 * Runs in the fleet pod, on a cluster only: what needs the supervisor's
 * mounts and token (the research loop's proposals, a proposer pod). Compose
 * runs no pods, so there is no --local form.
 */
function inFleet(...argv: string[]): Pick<Entry, "cluster" | "local"> {
  return { cluster: { place: "fleet", argv }, local: null };
}

/** Runs here, the same way on either target. */
function onHost(...argv: string[]): Pick<Entry, "cluster" | "local"> {
  const form: Form = { place: "host", argv };
  return { cluster: form, local: form };
}

/** Runs here, against the cluster only. */
function clusterOnly(...argv: string[]): Pick<Entry, "cluster" | "local"> {
  return { cluster: { place: "host", argv }, local: null };
}

/** The smokes, one command each, named for their file. */
function smokeEntries(): Entry[] {
  const names = readdirSync(join(REPO_ROOT, "infra", "smoke"), { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".ts"))
    .map((e) => e.name.slice(0, -".ts".length))
    .sort();
  return names.map((name) => {
    const path = `infra/smoke/${name}.ts`;
    // The local-model probe calls a model endpoint and never the module, so it
    // needs neither the pod nor the stack.
    if (name === "local-model") {
      return { group: "smoke", command: name, summary: "can a self-hosted endpoint drive the tool loop", ...onHost("bun", path) };
    }
    return { group: "smoke", command: name, summary: path, ...inRunner("bun", path) };
  });
}

const CONFIG_STORE = "runner/src/config-store.ts";
const BOOTSTRAP = "infra/bootstrap/bootstrap.ts";
const SPECTATOR = "infra/spectator-account.ts";
const STAGER = "infra/stager-account.ts";
const CAMERA = "infra/camera-account.ts";
const RUN_FLEET = "infra/run-fleet.ts";
const FLEET_UPDATE = "infra/fleet-update.sh";
const INSPECT_RUN = "infra/inspect-run.ts";
const CHARACTER_ARCHIVE = "infra/character-archive.ts";

/**
 * The table. Help and dispatch both read it and nothing else, so they cannot
 * disagree. Every `run-fleet.ts` row carries its mode flag: a bare
 * `run-fleet.ts` in the runner pod would be a second supervisor on the same
 * store.
 */
export const ENTRIES: readonly Entry[] = [
  { group: "fleet", command: "status", summary: "accounts, models and sessions; read-only", ...inRunner("bun", RUN_FLEET, "--status") },
  { group: "fleet", command: "dry-run", summary: "what the next tick would spawn; spawns nothing", ...inRunner("bun", RUN_FLEET, "--dry-run") },
  {
    group: "fleet",
    command: "clear-model",
    takes: "<roster-name>",
    summary: "forgive a model's defer ladder or retirement; the next tick picks it up",
    ...inRunner("bun", RUN_FLEET, "--clear-model"),
  },
  { group: "fleet", command: "state", summary: "the pause switch, the heartbeat, the live jobs", ...clusterOnly(FLEET_UPDATE, "status") },
  { group: "fleet", command: "graceful", summary: "new supervisor code, with nobody's run interrupted", ...clusterOnly(FLEET_UPDATE, "graceful") },
  { group: "fleet", command: "force", summary: "recreate the supervisor now; live scored runs spend their attempt", ...clusterOnly(FLEET_UPDATE, "force") },
  { group: "fleet", command: "drain", summary: "pause, wait for quiet, scale the fleet to 0; the switch stays set", ...clusterOnly(FLEET_UPDATE, "drain") },
  { group: "fleet", command: "resume", summary: "clear the pause switch", ...clusterOnly(FLEET_UPDATE, "resume") },

  {
    group: "run",
    command: "episode",
    takes: "--model <id> … | --resume <run-id>",
    summary: "one episode, launched in the runner",
    cluster: { place: "host", argv: ["infra/run-episode.sh", "--k8s"] },
    local: { place: "host", argv: ["infra/run-episode.sh"] },
  },

  { group: "config", command: "get", takes: "[key]", summary: "one row's document, or every key", ...inRunner("bun", CONFIG_STORE, "get") },
  { group: "config", command: "set", takes: "<key> <json|->", summary: "replace one row; validated", ...inRunner("bun", CONFIG_STORE, "set") },
  { group: "config", command: "patch", takes: "<key> <json>", summary: "merge into one row; validated", ...inRunner("bun", CONFIG_STORE, "patch") },
  { group: "config", command: "delete", takes: "<key>", summary: "remove one row; validated", ...inRunner("bun", CONFIG_STORE, "delete") },
  { group: "config", command: "audit", takes: "[n]", summary: "the last n changes", ...inRunner("bun", CONFIG_STORE, "audit") },
  {
    group: "config",
    command: "credentials",
    takes: "[list | add <id> <json> | edit <id> <json> | disable <id>]",
    summary: "the provider credentials runs take slots on; validated, never a secret",
    ...inRunner("bun", CONFIG_STORE, "credentials"),
  },
  {
    group: "config",
    command: "secrets",
    takes: "[list | set <NAME> (value on stdin) | clear <NAME>]",
    summary: "credentials' secrets sealed in the store under WRATHBENCH_STORE_KEY; write-only, a value only ever on stdin",
    ...inRunner("bun", CONFIG_STORE, "secrets"),
  },
  {
    group: "config",
    command: "move-credential",
    takes: "<run-id> <credential id> [--pin] [--note <why>]",
    summary: "move a paused or ended run to another credential of its provider: its meta.json, then (--pin) its roster entry's pin",
    ...inRunner("bun", CONFIG_STORE, "move-credential"),
  },
  {
    group: "config",
    command: "export",
    takes: "[file]",
    summary: "the store as one document, to stdout (a file argument is a path in the runner)",
    ...inRunner("bun", CONFIG_STORE, "export"),
  },
  {
    group: "config",
    command: "seed",
    takes: "[file] [--force]",
    summary: "import a config document (default infra/fleet.example.json, as the runner has it)",
    ...inRunner("bun", CONFIG_STORE, "seed"),
  },

  {
    group: "campaign",
    command: "publish",
    takes: "runner/campaigns/<id>@<v>.json",
    summary: "publish a definition into the store; checked here, where git is",
    cluster: { place: "host", argv: ["bun", "runner/src/campaign-publish.ts", "--k8s"] },
    local: { place: "host", argv: ["bun", "runner/src/campaign-publish.ts"] },
  },

  {
    group: "modules",
    command: "publish",
    takes: "<dir> [--dry-run]",
    summary: "a module directory (module.json, files/) into the store, once; checked here",
    cluster: { place: "host", argv: ["bun", "runner/src/modules.ts", "publish", "--k8s"] },
    local: { place: "host", argv: ["bun", "runner/src/modules.ts", "publish"] },
  },
  {
    group: "modules",
    command: "assign",
    takes: "<suite> <ref> [--status S] [--champion] | --campaign <id> <ref>",
    summary: "a stored module onto a suite row, or a campaign row's modules; validated",
    ...inRunner("bun", "runner/src/modules.ts", "assign"),
  },
  { group: "modules", command: "status", takes: "[suite]", summary: "the stored modules, the suites and what they expand to, and the research loop's proposals; refs, never files", ...inRunner("bun", "runner/src/modules.ts", "status") },
  {
    group: "modules",
    command: "propose",
    takes: "[--dry-run]",
    summary: "one pass of the module research loop by hand, in the fleet pod: collect, decide each candidate's stage, start a proposal if allowed; --dry-run writes nothing",
    ...inFleet("bun", "infra/module-research.ts", "propose"),
  },
  {
    group: "modules",
    command: "research",
    takes: "",
    summary: "the research loop's switch, its proposals and what each candidate waits for, read in the fleet pod; refs, never files",
    ...inFleet("bun", "infra/module-research.ts", "status"),
  },
  {
    group: "modules",
    command: "export",
    takes: "<dir> [ref…]",
    summary: "modules out of the store into <dir>/<id>/<hash12>/, here; no ref: the promoted ones",
    cluster: { place: "host", argv: ["bun", "runner/src/modules.ts", "export", "--k8s"] },
    local: { place: "host", argv: ["bun", "runner/src/modules.ts", "export"] },
  },

  { group: "release", command: "run", summary: "the whole release: build, drain, pin, deploy, resume", ...clusterOnly("infra/k8s-release.sh") },
  { group: "release", command: "build", summary: "build every image at one tag, from the commit", ...onHost("infra/build-images.sh") },
  { group: "release", command: "deploy", summary: "the deploy window alone: drain, wait, smoke, resume", ...clusterOnly("infra/k8s-deploy.sh") },
  { group: "release", command: "viewer", summary: "the viewer group alone: build, pin image.viewerTag, wait; the fleet runs on", ...clusterOnly("infra/k8s-release-viewer.sh") },

  { group: "server", command: "health", summary: "the module's health census, read inside the worldserver", ...clusterOnly("infra/module-health.sh") },
  { group: "server", command: "restart-viewer", summary: "rollout restart the viewer, then check it answers", ...clusterOnly("infra/viewer-restart.sh") },
  { group: "server", command: "log-retention", takes: "[--days n | --apply]", summary: "what the audit-log retention pass would prune now, as counts and bytes; --apply runs it", ...clusterOnly("infra/log-retention.sh") },

  // All four write game accounts, so none has a default: `ensure` creates
  // only the accounts it is given, `spectator`, `stager` and `camera` only
  // with a password on stdin.
  {
    group: "accounts",
    command: "ensure",
    takes: "<NAME>…",
    summary: "create each named account that is missing (password: its name); nothing else is written",
    requires: "--accounts-only",
    cluster: { place: "runner", argv: ["bun", BOOTSTRAP, "--accounts-only"] },
    // On the quickstart, a one-off of compose's `bootstrap` service rather
    // than an exec into `runner`: the same file, with Bun, the repository and
    // the database's coordinates, and it needs only `db` up, so it works on a
    // stack that runs the game server alone (infra/README.md). --no-deps
    // leaves db-import and everything else as it is; --accounts-only reads
    // none of the service's realm or runner-account settings.
    local: { place: "host", argv: ["docker", "compose", "-f", COMPOSE_FILE, "run", "--rm", "--no-deps", "-T", "bootstrap", "bun", BOOTSTRAP, "--accounts-only"] },
  },
  {
    group: "accounts",
    command: "spectator",
    takes: "(password on stdin)",
    summary: "ensure the operator's GM account SPECTATOR; read -rs P && printf '%s\\n' \"$P\" | bun wb accounts spectator",
    requires: "--password-stdin",
    ...inRunner("bun", SPECTATOR, "--password-stdin"),
  },
  {
    group: "accounts",
    command: "stager",
    takes: "(password on stdin)",
    summary: "ensure the party stager's SOAP account STAGER (GM, never on the module allowlist); read -rs P && printf '%s\\n' \"$P\" | bun wb accounts stager",
    requires: "--password-stdin",
    ...inRunner("bun", STAGER, "--password-stdin"),
  },
  {
    group: "accounts",
    command: "camera",
    takes: "(password on stdin)",
    summary: "ensure the camera's GM account CAMERA (never on the module allowlist); read -rs P && printf '%s\\n' \"$P\" | bun wb accounts camera",
    requires: "--password-stdin",
    ...inRunner("bun", CAMERA, "--password-stdin"),
  },
  // The character archive (docs/RUNBOOK.md, "Backing up and moving a
  // character"): the runs volume, the databases and SOAP are all in the runner.
  {
    group: "accounts",
    command: "export-character",
    takes: "<run-id> [file] [--no-trajectory]",
    summary: "a paused or ended run and its character to one archive under data/characters: run directory, the core's pdump, a manifest",
    ...inRunner("bun", CHARACTER_ARCHIVE, "export"),
  },
  {
    group: "accounts",
    command: "import-character",
    takes: "<file> [--account NAME] [--note TEXT]",
    summary: "restore an archive: load the character, put its run back under its own id, paused as it left; never resumes it",
    ...inRunner("bun", CHARACTER_ARCHIVE, "import"),
  },

  ...smokeEntries(),

  { group: "site", command: "ship", summary: "build and deploy the public site", ...onHost("infra/deploy-dashboard.sh") },
  { group: "site", command: "og", summary: "render the social card", ...onHost("bun", "infra/render-og.ts") },
  { group: "site", command: "tiles", summary: "upload changed minimap and art tiles (--dry-run | --upload)", ...onHost("bun", "infra/publish-tiles.ts") },
  { group: "site", command: "verify", summary: "read the public bucket back and check it", ...onHost("bun", "infra/publish-accept.ts") },

  { group: "data", command: "prices", summary: "sync list prices into the model catalogue: OpenRouter's, and a provider's own listing (OpenCode Go)", ...onHost("bun", "infra/sync-prices.ts") },
  { group: "data", command: "logos", summary: "fetch the model logos the model catalogue names (--check: drift only)", ...onHost("bun", "infra/fetch-model-logos.ts") },
  { group: "data", command: "catalogue", summary: "model ids a published generation names that the catalogue does not list (--base URL), or --format the catalogue file", ...onHost("bun", "infra/model-catalogue-check.ts") },

  { group: "chart", command: "check", summary: "the database pods do not roll when only the release moves", ...onHost("infra/chart/stable-pod-templates.sh") },

  { group: "inspect", command: "live", summary: "every run with a heartbeat: live, or left cold by a killed process", ...inRunner("bun", INSPECT_RUN, "live") },
  {
    group: "inspect",
    command: "run",
    takes: "<run-id> [--since D] [--until D] [--files]",
    summary: "live, paused, ended or ownerless; level (per character on a fan-out run), quests across restarts, counts, errors by class, marks, cost, sizes, trace",
    ...inRunner("bun", INSPECT_RUN, "run"),
  },
  {
    group: "inspect",
    command: "trajectory",
    takes: "<run-id> [--last N | --next N] [--errors] [--grep RE] [--all] [--since D] [--until D] [--files]",
    summary: "one capped line per snippet or tool call with its result, oldest first",
    ...inRunner("bun", INSPECT_RUN, "trajectory"),
  },
  {
    group: "inspect",
    command: "tools",
    takes: "<run-id> [--since D] [--until D] [--files]",
    summary: "calls per tool with ok and error counts, reflect granted and refused, its windows, the pad's writers",
    ...inRunner("bun", INSPECT_RUN, "tools"),
  },
  {
    group: "inspect",
    command: "pad",
    takes: "<run-id> [--since D] [--until D] [--last N] | --at D [--files]",
    summary: "the scratchpad's size over time, its writes and cap refusals, drops flagged; --at: its text at a moment",
    ...inRunner("bun", INSPECT_RUN, "pad"),
  },
  {
    group: "inspect",
    command: "stuck",
    takes: "[<run-id>] [--window D] [--until D] [--move N] [--max-gap D] [--deaths N] [--repeat N] [--hints N] [--schema N] [--restarts N] [--asks N] [--files]",
    summary: "no game progress over a window (level, xp, quests, money, items, position; a death loop, whatever moved), and the failure signals in it; no run id: every live run",
    ...inRunner("bun", INSPECT_RUN, "stuck"),
  },
  {
    group: "inspect",
    command: "session",
    takes: "<run-id>[~<Name>] [--stream events|calls] [--character NAME] [--kind K[,K]] [--grep RE] [--last N | --next N] [--since D] [--until D]",
    summary: "a v1 run's session record, one capped line per row: events (deaths, levels, turn-ins) or calls (tool calls, actions, moves, served batches); a fan-out run's characters together, or one by its session id <run-id>~<Name>",
    ...inRunner("bun", INSPECT_RUN, "session"),
  },
  {
    group: "inspect",
    command: "requests",
    takes: "<run-id> [--since D] [--until D] [--at-level N[,N]] [--at-minutes N[,N]] [--stall D] [--price-at DAY] [--json] [--files]",
    summary: "per request (uncached and cached input, output, reasoning), per wake or turn, and per hour (requests, levels, turn-ins), the reported and the priced cost, and stall minutes; over the run and up to each cut",
    ...inRunner("bun", INSPECT_RUN, "requests"),
  },
  {
    group: "inspect",
    command: "messages",
    takes: "<run-id> [--since D] [--until D] [--last N] [--wakes] [--text] [--files]",
    summary: "each request's context message by part (turn, wake block, notices, HUD, event window, scratchpad) in characters, the last N and their mean; --wakes prints the wake blocks, --text each message whole",
    ...inRunner("bun", INSPECT_RUN, "messages"),
  },
  {
    group: "inspect",
    command: "program",
    takes: "<run-id> [--last N] [--version N] [--diff-seed] [--full] [--files]",
    summary: "the program workspace: its files and sizes, its versions (when each was saved, what changed, its loads and failed loads, the routines started on it and their errors), one version's source, or a diff against the run's seed; bounded unless --full",
    ...inRunner("bun", INSPECT_RUN, "program"),
  },
  {
    group: "inspect",
    command: "audit",
    takes: "<run-id>[~Name] [--character Name] | --smoke <name> [--op X[,Y] [--status S] [--last N | --summary]] [--since D] [--until D]",
    summary: "the module audit log of a run (a fan-out run's every character, or one) or of a smoke's sessions (one session name at a time: group-a, mail-r), counts per op and status or the last records, reduced where it lives",
    cluster: { place: "host", argv: ["bun", "infra/inspect-audit.ts", "--k8s"] },
    local: { place: "host", argv: ["bun", "infra/inspect-audit.ts"] },
  },
  {
    group: "inspect",
    command: "encounters",
    takes: "<run-id> [--json] [--until T]",
    summary: "a run's boss encounters as the run view derives them: each pull, how it ended (kill, wipe, reset), the boss's lowest health and how many went down; an encounter of several one row an attempt; party wipes no boss is named for; a fan-out run's characters together; per dungeon, the route bosses done, the boss it stopped on and the wipes, as the dungeon board reads them; --until reads the record as it stood at a moment",
    ...inRunner("bun", "infra/inspect-encounters.ts"),
  },
  {
    group: "inspect",
    command: "campaign",
    takes: "<id>@<version> [--model M] [--cell C] [--arm A] [--baseline ARM] [--within MIN] [--runs] [--json] [--files]",
    summary: "one probe campaign version read whole, a row per cell × assignment × arm: runs counted, launched and owed, verdicts; end level (level + xp fraction) per character; pass rate to the definition's end and the median active minutes to it; cost and tokens per run; snippet and tool error rates; on seeded runs, routine starts on the seed, its load failures and saves to its files; each arm against a baseline arm (control by default) with standard errors; live runs listed and left out",
    ...inRunner("bun", "infra/inspect-campaign.ts"),
  },
  {
    group: "inspect",
    command: "modules",
    takes: "[--suite <id>@<version>] [--module <id>@<hash12>] [--runs] [--json] [--files]",
    summary: "a module suite off its recorded runs, scored as the module ladder scores them: per module, the ladder number (held-out lift against control), climb lift per subject, the module alone and the model share with bootstrap standard errors; per scenario, each arm's mean score and n and each module's lift against control with Welch's error; a comparison across two images or staging hashes refused with the reason",
    ...inRunner("bun", "infra/inspect-modules.ts"),
  },
  {
    group: "inspect",
    command: "worlds",
    takes: "[--all]",
    summary: "the worlds per eval: state, runs, realm, boots and teardown, the boot hold, and schemas or realm rows no record holds",
    ...inRunner("bun", "infra/inspect-worlds.ts"),
  },
  {
    group: "inspect",
    command: "publisher",
    takes: "[<run-id>]",
    summary: "the publisher's state: last flip, versions per run, the secret scan, the last passes",
    cluster: { place: "host", argv: ["bun", "infra/inspect-publisher.ts", "--k8s"] },
    local: { place: "host", argv: ["bun", "infra/inspect-publisher.ts"] },
  },

  {
    group: "store",
    command: "compare",
    takes: "[--memory 4Gi] [--cpu 1] [--deadline 7200] [--runs ID[,ID…]] [--sample N] [--no-listings] [--no-runs] [--retries N]",
    summary: "creates a short-lived pod on the collector's node (deleted when it ends) that builds every listing route and a sample of runs' pages, tracks and characters off ClickHouse and off the tee's sqlite file through the viewer's API, and each run's series counts: same, or where they first part; its own memory and CPU, read-only handles on both stores, one request at a time",
    // A pod of its own beside the collector's data, never the collector's container (values.yaml `sqliteStore.tee`); compose has no tee.
    ...clusterOnly("bun", "infra/store-compare-pod.ts"),
  },
  {
    group: "store",
    command: "status",
    takes: "[--store FILE]",
    summary: "the sqlite store file's own account, read-only: whether its first pass is done and when, its layout, store id, size, writer and its last beat, runs, series and sealed series (the tee's file when the collector tees)",
    // In the collector's own container on a cluster (the only one that mounts the tee's directory), by `kubectl exec`.
    cluster: { place: "host", argv: ["bun", "infra/store-status.ts", "--k8s"] },
    local: { place: "host", argv: ["bun", "infra/store-status.ts"] },
  },

  {
    group: "export",
    command: "eee",
    takes: "(--base URL | --runs DIR) [--series S] [--include-free] [--out DIR] [--bundle FILE]",
    summary: "the e90 and e360 ladders as Every Eval Ever records, under data/eee unless --out says",
    ...onHost("bun", "infra/eee-export.ts"),
  },
  {
    group: "export",
    command: "runs",
    takes: "[--runs DIR] [--model M] [--episode E] [--series S] [--since D] [--until D] [--out FILE]",
    summary: "one JSON row per run the public site lists (docs/RUN-EXPORT.md), to stdout unless --out says",
    ...onHost("bun", "infra/run-export.ts", "runs"),
  },
  {
    group: "export",
    command: "series",
    takes: "<run-id>… [--runs DIR] [--out FILE]",
    summary: "level and xp over a run's wall and active clock, one JSON row per change (docs/RUN-EXPORT.md)",
    ...onHost("bun", "infra/run-export.ts", "series"),
  },

  {
    group: "dashboard",
    command: "shots",
    takes: "[--run DIR]… [--path P]… [--out DIR] [--serve]",
    summary: "fixture runs, a private viewer and a public build here, then named headless screenshots",
    ...onHost("bun", "infra/dashboard-shots.ts"),
  },
];

/** The repository file a form runs: the first `.ts` or `.sh` in its argv. */
export function targetPath(form: Form): string | undefined {
  return form.argv.find((a) => a.endsWith(".ts") || a.endsWith(".sh"));
}

export interface Options {
  readonly target: "cluster" | "local";
  readonly namespace: string;
  readonly release: string;
  /**
   * `--env NAME=value`, in the order given: variables set for the command
   * itself, and only these. A runner command gets them on the pod's or the
   * container's side (`env NAME=value` after kubectl's `--`, compose's `-e`),
   * a host command in its environment. Nothing of wb's own environment is
   * forwarded, so a secret never rides along unasked.
   */
  readonly env?: readonly (readonly [string, string])[];
}

/** A forwarded variable's name: capitals, digits and underscores, not starting with a digit. */
export const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
/** Names `--env` refuses: wb sets these itself from `-n` and `--release`. */
const ENV_RESERVED = new Set(["WRATHBENCH_K8S_NAMESPACE", "WRATHBENCH_K8S_RELEASE"]);

export type Parsed =
  | { kind: "help"; opts: Options; group?: string }
  | { kind: "run"; opts: Options; entry: Entry; args: string[] }
  | { kind: "error"; message: string; opts: Options; group?: string };

function nonEmpty(v: string | undefined): string | undefined {
  return v === undefined || v === "" ? undefined : v;
}

/** Read the global flags, the group and the command. Nothing after the command is looked at. */
export function parse(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): Parsed {
  const envTarget = nonEmpty(env["WRATHBENCH_TARGET"]);
  let target: Options["target"] = "cluster";
  let namespace = nonEmpty(env["WRATHBENCH_K8S_NAMESPACE"]) ?? "wrathbench";
  let release = nonEmpty(env["WRATHBENCH_K8S_RELEASE"]) ?? "wrathbench";
  const forwarded: [string, string][] = [];
  const opts = (): Options => ({ target, namespace, release, ...(forwarded.length ? { env: forwarded } : {}) });
  if (envTarget !== undefined) {
    if (envTarget !== "cluster" && envTarget !== "local") {
      return { kind: "error", message: `WRATHBENCH_TARGET is "${envTarget}"; it is cluster or local`, opts: opts() };
    }
    target = envTarget;
  }
  let i = 0;
  for (; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("-")) break;
    if (a === "-h" || a === "--help") return { kind: "help", opts: opts() };
    if (a === "--local") {
      target = "local";
      continue;
    }
    if (a === "--env") {
      const v = argv[++i];
      const eq = v === undefined ? -1 : v.indexOf("=");
      const name = eq < 0 ? "" : v!.slice(0, eq);
      // The value is never echoed: it may be what the operator meant to keep out of a log.
      if (!ENV_NAME.test(name)) return { kind: "error", message: `--env takes NAME=value, NAME in capitals, digits and underscores${name === "" ? "" : `; got the name ${JSON.stringify(name)}`}`, opts: opts() };
      if (ENV_RESERVED.has(name)) return { kind: "error", message: `--env cannot set ${name}; use -n or --release`, opts: opts() };
      forwarded.push([name, v!.slice(eq + 1)]);
      continue;
    }
    if (a === "-n" || a === "--namespace" || a === "--release") {
      const v = argv[++i];
      if (v === undefined || v === "" || v.startsWith("-")) return { kind: "error", message: `${a} needs a value`, opts: opts() };
      if (a === "--release") release = v;
      else namespace = v;
      continue;
    }
    return { kind: "error", message: `unknown flag ${a} (global flags go before the group)`, opts: opts() };
  }
  const group = argv[i];
  if (group === undefined) return { kind: "help", opts: opts() };
  if (!(group in GROUPS)) return { kind: "error", message: `no group "${group}"`, opts: opts() };
  const command = argv[i + 1];
  if (command === undefined || command === "-h" || command === "--help") return { kind: "help", opts: opts(), group };
  const entry = ENTRIES.find((e) => e.group === group && e.command === command);
  if (entry === undefined) return { kind: "error", message: `no command "${group} ${command}"`, opts: opts(), group };
  return { kind: "run", opts: opts(), entry, args: argv.slice(i + 2) };
}

export interface Plan {
  readonly argv: string[];
  readonly cwd: string;
  /** Added to the inherited environment. */
  readonly env: Record<string, string>;
}

/** The runner pod, as kubectl names it. */
export function runnerPod(opts: Options): string {
  return `deploy/${opts.release}-runner`;
}

/** The fleet pod, as kubectl names it. */
export function fleetPod(opts: Options): string {
  return `deploy/${opts.release}-fleet`;
}

/** The argv a form runs on a target, with the operator's arguments appended untouched. */
export function argvFor(form: Form, opts: Options, args: readonly string[]): string[] {
  if (form.place === "host") return [...form.argv, ...args];
  const env = opts.env ?? [];
  if (opts.target === "cluster") {
    // kubectl exec has no flag for the command's environment: `env` sets it in the pod.
    const prefix = env.length ? ["env", ...env.map(([k, v]) => `${k}=${v}`)] : [];
    const pod = form.place === "fleet" ? [fleetPod(opts), "-c", "fleet"] : [runnerPod(opts)];
    return ["kubectl", "-n", opts.namespace, "exec", "-i", ...pod, "--", ...prefix, ...form.argv, ...args];
  }
  return ["docker", "compose", "-f", COMPOSE_FILE, "exec", "-T", ...env.flatMap(([k, v]) => ["-e", `${k}=${v}`]), "runner", ...form.argv, ...args];
}

/** What one command runs, or why it cannot. */
export function plan(entry: Entry, opts: Options, args: readonly string[]): Plan | { refused: string } {
  const form = opts.target === "local" ? entry.local : entry.cluster;
  if (form === null) return { refused: `"${entry.group} ${entry.command}" drives the cluster; it has no --local form` };
  // A host command's `--env` rides in its own environment; a runner command's is in its argv.
  const forwarded = form.place === "host" ? Object.fromEntries(opts.env ?? []) : {};
  return {
    argv: argvFor(form, opts, args),
    cwd: REPO_ROOT,
    env: { ...forwarded, WRATHBENCH_K8S_NAMESPACE: opts.namespace, WRATHBENCH_K8S_RELEASE: opts.release },
  };
}

// ------------------------------------------------------------------ help

function topHelp(opts: Options): string {
  const lines = [
    "usage: bun wb [--local] [-n <namespace>] [--release <name>] [--env NAME=value]… <group> <command> [args…]",
    "",
  ];
  for (const [group, what] of Object.entries(GROUPS)) {
    const commands = ENTRIES.filter((e) => e.group === group).map((e) => e.command);
    lines.push(`  ${group.padEnd(9)} ${what}`);
    lines.push(`  ${"".padEnd(9)} ${wrap(commands.join(", "), 66).join(`\n  ${"".padEnd(9)} `)}`);
  }
  lines.push(
    "",
    "`bun wb <group>` shows what each command runs. Arguments after the command",
    "reach the script untouched, --help included.",
    "",
    `Target: ${opts.target === "cluster" ? `the cluster (namespace ${opts.namespace}, release ${opts.release})` : "the compose quickstart on this machine"}.`,
    "--local, or WRATHBENCH_TARGET=local, is the compose quickstart; -n and --release,",
    "or WRATHBENCH_K8S_NAMESPACE and WRATHBENCH_K8S_RELEASE, name the cluster's.",
    "--env NAME=value, repeatable, sets a variable for the command alone (a runner",
    "command's in the pod or container); nothing else of this shell's environment goes.",
  );
  return lines.join("\n");
}

function groupHelp(group: string, opts: Options): string {
  // The table's argv, never the operator's --env values.
  const clusterOpts: Options = { target: "cluster", namespace: opts.namespace, release: opts.release };
  const localOpts: Options = { ...clusterOpts, target: "local" };
  const lines = [`usage: bun wb ${group} <command> [args…]`, "", `${GROUPS[group]}.`, ""];
  for (const e of ENTRIES.filter((x) => x.group === group)) {
    lines.push(`  ${[e.command, e.takes].filter(Boolean).join(" ")}`);
    lines.push(`      ${e.summary}`);
    const cluster = argvFor(e.cluster, clusterOpts, []).join(" ");
    const local = e.local === null ? null : argvFor(e.local, localOpts, []).join(" ");
    if (local === cluster) lines.push(`      runs: ${cluster}`);
    else {
      lines.push(`      runs: ${cluster}`);
      lines.push(`      --local: ${local ?? "(none: it drives the cluster)"}`);
    }
    if (e.requires !== undefined) lines.push(`      first: the runner pod's ${targetPath(e.cluster)} must have ${e.requires}, or nothing runs`);
  }
  return lines.join("\n");
}

function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line !== "" && line.length + 1 + word.length > width) {
      out.push(line);
      line = word;
    } else line = line === "" ? word : `${line} ${word}`;
  }
  if (line !== "") out.push(line);
  return out;
}

// ------------------------------------------------------------------ run

/**
 * When a runner command fails on the cluster, is its file in the pod at all?
 * A checkout ahead of the cluster names files the deployed image does not
 * have yet, and bun's "module not found" does not say that is why.
 */
function explainMissing(form: Form, opts: Options): void {
  const path = targetPath(form);
  if (path === undefined) return;
  if (podProbe(opts, 'if [ -e "$1" ]; then echo present; else echo absent; fi', path) !== "absent") return;
  console.error(
    `wb: ${path} is not in the runner pod, which runs ${runnerImage(opts)}. ` +
      "This checkout is ahead of what the cluster runs; the command reaches the pod with the release that ships it.",
  );
}

/**
 * When a --local runner command fails, is compose's `runner` container up at
 * all? A stack brought up for an MCP client alone (infra/README.md, "The game
 * server alone") never starts it, and compose's own "service is not running"
 * does not say how to.
 */
function explainNoRunner(): void {
  const ps = Bun.spawnSync(["docker", "compose", "-f", COMPOSE_FILE, "ps", "--status", "running", "-q", "runner"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "ignore",
  });
  if (ps.exitCode !== 0 || ps.stdout.toString().trim() !== "") return;
  console.error(
    "wb: under --local this command runs in compose's `runner` container, which is not running. Start it with\n" +
      `  docker compose --env-file .env -f ${COMPOSE_FILE} up -d --no-deps runner\n` +
      "(it builds the runner image on first use; --no-deps leaves the game server exactly as it is).",
  );
}

/** One `sh -c` in the runner pod, its stdout trimmed; empty when kubectl fails. */
function podProbe(opts: Options, script: string, ...args: string[]): string {
  return Bun.spawnSync(["kubectl", "-n", opts.namespace, "exec", runnerPod(opts), "--", "sh", "-c", script, "sh", ...args], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "ignore",
  })
    .stdout.toString()
    .trim();
}

/** The image the runner Deployment runs, for a message. */
function runnerImage(opts: Options): string {
  const image = Bun.spawnSync(
    ["kubectl", "-n", opts.namespace, "get", runnerPod(opts), "-o", "jsonpath={.spec.template.spec.containers[0].image}"],
    { cwd: REPO_ROOT, stdout: "pipe", stderr: "ignore" },
  )
    .stdout.toString()
    .trim();
  return image === "" ? "an image wb could not read" : image;
}

/**
 * Before a row with `requires` runs in the runner pod: does the pod's copy of
 * its file carry the flag? An older file would ignore it and do something
 * else, so anything but a clear yes refuses, and nothing runs.
 */
function refuseUnlessPodCarries(form: Form, flag: string, opts: Options): string | undefined {
  const path = targetPath(form)!;
  const found = podProbe(opts, 'if grep -qF -e "$1" "$2"; then echo present; else echo absent; fi', flag, path);
  if (found === "present") return undefined;
  if (found === "absent") {
    return (
      `the runner pod's ${path} predates ${flag}; the pod runs ${runnerImage(opts)}. ` +
      "That file would ignore the flag and do something else, so nothing was run; the command works once a release ships the flag."
    );
  }
  return `could not read the runner pod's ${path} to check it has ${flag}, so nothing was run`;
}

async function main(argv: readonly string[]): Promise<number> {
  const parsed = parse(argv, process.env);
  if (parsed.kind === "help") {
    console.log(parsed.group === undefined ? topHelp(parsed.opts) : groupHelp(parsed.group, parsed.opts));
    return 0;
  }
  if (parsed.kind === "error") {
    console.error(`wb: ${parsed.message}\n`);
    console.error(parsed.group === undefined ? topHelp(parsed.opts) : groupHelp(parsed.group, parsed.opts));
    return 2;
  }
  const p = plan(parsed.entry, parsed.opts, parsed.args);
  if ("refused" in p) {
    console.error(`wb: ${p.refused}`);
    return 2;
  }
  const form = parsed.opts.target === "local" ? parsed.entry.local : parsed.entry.cluster;
  if (parsed.entry.requires !== undefined && form?.place === "runner" && parsed.opts.target === "cluster") {
    const refusal = refuseUnlessPodCarries(form, parsed.entry.requires, parsed.opts);
    if (refusal !== undefined) {
      console.error(`wb: ${refusal}`);
      return 2;
    }
  }
  // A relative argv[0] is a repository path; execvp would resolve it against
  // the child's cwd, so do the same here rather than lean on a PATH search.
  const argv0 = p.argv[0]!;
  const child = Bun.spawn([argv0.includes("/") ? resolve(p.cwd, argv0) : argv0, ...p.argv.slice(1)], {
    cwd: p.cwd,
    env: { ...process.env, ...p.env },
    stdio: ["inherit", "inherit", "inherit"],
  });
  // Ctrl-C reaches the child from the terminal, as it would without wb; wb
  // stays to report the exit, so a script's own traps (the pause switch left
  // set, the fleet scaled back) finish first. A signal sent to wb alone is
  // handed on.
  process.on("SIGINT", () => {});
  for (const sig of ["SIGTERM", "SIGHUP"] as const) process.on(sig, () => child.kill(sig));
  const code = await child.exited;
  // Not after a signal: an interrupted command is not a missing one.
  if (code !== 0 && code < 128 && form?.place === "runner" && parsed.opts.target === "cluster") explainMissing(form, parsed.opts);
  if (code !== 0 && code < 128 && form?.place === "runner" && parsed.opts.target === "local") explainNoRunner();
  return code;
}

if (import.meta.main) process.exit(await main(Bun.argv.slice(2)));
