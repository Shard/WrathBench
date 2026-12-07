/**
 * The driver registry: one entry per driver, holding every per-driver fact the
 * runner, the viewer and the fleet act on. Adding a harness is one adapter
 * (`driver-adapters.ts`), one entry here and its fixtures (runner/README.md,
 * "The driver contract"); everything else reads the entry, and
 * `driver-scatter.test.ts` fails on a driver's name written as a literal in
 * the runner, the viewer or the fleet outside the registry and the adapters.
 *
 * Import-free on purpose: the viewer, `infra/` and the dashboard's wire types
 * read it, and none of them may pull an adapter in behind it. Facts only —
 * how a driver runs a turn is the adapter's.
 *
 * The order of `DRIVERS` is load-bearing: every list derived from it (the
 * harnesses, the concurrency keys, the roster's driver vocabulary, the
 * compaction-window drivers) reads in that order, and refusals print them.
 */

/**
 * Every driver a run can be started with. `stub`, `reference` and `module`
 * never score: none is a model (`stamp`).
 */
export const DRIVERS = ["openai", "claude-code", "codex", "pi", "stub", "reference", "module", "external"] as const;
export type Driver = (typeof DRIVERS)[number];

/** The driver of a run, roster entry or record that names none. */
export const DEFAULT_DRIVER: RosterDriver = "openai";

export function isDriver(raw: string): raw is Driver {
  return (DRIVERS as readonly string[]).includes(raw);
}

/**
 * The harness: what owns the agent loop and the context management.
 *
 *  - `wrathbench`: our fixed loop, with the fixed context policy
 *    (docs/METHODOLOGY.md "Context policy"). The `openai`, `stub`,
 *    `reference` and `module` drivers run under it.
 *  - `claude-code`: the Claude Code CLI scaffold, with its own history and
 *    compaction. There is no separate driver under it — the CLI is the
 *    transport.
 *  - `codex`: the OpenAI Codex CLI scaffold (operator, 2026-09-05), likewise
 *    its own history and its own compaction. A separate group from
 *    `claude-code` rather than one "CLI" group, because each scaffold is a
 *    different unversioned summarizer sitting inside the harness.
 *  - `pi`: the pi coding-agent CLI (operator, 2026-10-20), its own history
 *    and its own compaction, on a metered OpenAI-compatible endpoint.
 *    Probe-only until the operator promotes it (`DriverEntry.probeOnly`).
 *  - `external`: an agent loop that is not ours (operator, 2026-11-14),
 *    named by its declared agent and version (`RunConfig.agent`). Its own
 *    comparability group with a declared, partial set of conditions, never
 *    ranked with ours, and probe-only: this runner never launches it — it
 *    drives the stack's tools itself, through the hand-driven stdio server
 *    (`mcp.ts`) or a campaign arm's own `command`.
 *
 * A tag on every run, not a partition and not a scoring penalty (operator,
 * 2026-10-16): rows of every harness share the charts, and no row mixes two
 * harnesses because a model id runs under one harness across the roster
 * (`harnessClash`, config.ts). Distinct from `harnessVersion`, which is the git
 * describe of *this* repo and applies to all three (the SDK and MCP surface
 * each CLI drives is ours). Spelled out rather than derived, because the
 * comparability schema (`z.enum`) needs the literal tuple; `drivers.test.ts`
 * holds it to the entries.
 */
export const HARNESSES = ["wrathbench", "claude-code", "codex", "pi", "external"] as const;
export type Harness = (typeof HARNESSES)[number];

// ------------------------------------------------------- credentials, stamps

/**
 * The Claude Code CLI's credential variable: the env var the CLI itself knows,
 * and the one a run reads when nothing says otherwise. A second subscription
 * is a second variable (`CLAUDE_CODE_OAUTH_TOKEN_2`), never a second spelling
 * of this one — see `RunConfig.credentialEnv`.
 */
export const DEFAULT_CLAUDE_TOKEN_ENV = "CLAUDE_CODE_OAUTH_TOKEN";

/**
 * The `codex` driver's credential variable: the env var the Codex CLI itself
 * reads for its home directory, whose `auth.json` is the ChatGPT login. The
 * variable names a DIRECTORY, not a token — one directory per subscription,
 * shared by every run on that credential and never copied per run: a copied
 * `auth.json` carries a refresh token that whichever process refreshes first
 * consumes, and the other side then fails with "refresh token was already
 * used" (observed on this host, 2026-09-05). A second subscription is a second
 * variable (`CODEX_HOME_2`) pointing at a second directory.
 */
export const DEFAULT_CODEX_HOME_ENV = "CODEX_HOME";

/**
 * The stamp carried by meta.json, run.sqlite and the timeline for a scripted
 * stub run. The storage key is still named `shakeout` (trajectory.ts); the
 * word now only ever means "this run can never score".
 */
export const STUB_STAMP = "unscored (scripted stub)";

/**
 * The stamp carried by a scripted reference run (`--driver reference`). It is
 * a labelled line on the ladder, never a row: outside every comparability
 * group, never counted toward a target, never in the row order (operator,
 * 2026-10-19; docs/METHODOLOGY.md, "Scoring").
 */
export const REFERENCE_STAMP = "unscored (scripted reference)";

/**
 * The stamp carried by a run of a seeded workspace with no model behind it
 * (`--driver module`, `module-adapter.ts`): the module's own floor, a probe
 * campaign's arm. Stamped like the scripted reference (docs/METHODOLOGY.md,
 * "Scoring", the module ladder): never a model's run, never toward a target.
 */
export const MODULE_STAMP = "unscored (module alone)";

// ------------------------------------------------------------------ entries

/** A credential variable holds a secret token (redacted, a pod secret) or a home directory's path (a plain value and a mounted volume). */
export type CredentialHolds = "token" | "home";

/** A CLI driver that bills a flat subscription: the credential variable its CLI reads. */
export interface CliCredential {
  /** The variable a run reads when nothing names another. */
  defaultEnv: string;
  holds: CredentialHolds;
  /**
   * Whether the operator may move a paused or ended run of this driver to
   * another credential of its provider (`move-credential`,
   * runner/src/move-credential.ts). True only where the credential is a
   * credential and nothing else: the run's own state names no account, and a
   * resume starts the CLI a fresh conversation, so the next segment simply
   * bills the other subscription. A Codex home is not that — it holds the
   * CLI's own thread rollouts — so a run stays where it started.
   */
  movable: boolean;
  /** The dry run's endpoint line for a run on `env` (absent for the default). */
  describe(env: string | undefined): string;
  /** Why a launch in the fleet container cannot start when `env` is unset there. */
  containerRefusal(env: string): string;
}

/** How a driver's runs are priced (viewer/pricing.ts). */
export interface DriverCost {
  /**
   * Where a run's actual cost comes from: the provider's charge per response,
   * the CLI's own as-if-metered figure (with unreported turns backfilled), or
   * nowhere — a run that reports none is only ever estimated.
   */
  reported: "provider" | "cli" | "none";
  /** The price table its runs read: the synced catalogue, or the hand-kept Claude table. */
  table: "synced" | "claude";
  /**
   * The catalogue vendor a bare model slug is priced under (`openai/<slug>`),
   * read as as-if-metered because the driver bills a subscription. Absent where
   * the slug is already the catalogue's id.
   */
  vendor?: string;
  /**
   * A model id without this prefix is a CLI alias (`sonnet`) resolved only
   * when the CLI starts, so no roster price check can say what it will be
   * served.
   */
  modelPrefix?: string;
}

export interface DriverEntry {
  id: Driver;
  harness: Harness;
  /**
   * `loop`: our fixed loop runs the turns and the driver answers one model
   * request at a time (`ChatAdapter`). `scaffold`: a CLI runs its own turn
   * loop and history and reaches our tools over the loopback MCP listener; a
   * resume starts it a fresh conversation (`resumedFresh`).
   */
  kind: "loop" | "scaffold";
  /** The unscored stamp of a driver that is not a model; a model's driver has none. */
  stamp?: string;
  /**
   * Plays the scripted reference program's route (`reference-program.ts`)
   * instead of a model: the route's id is its model, the route's start its
   * race and class (`resolveReferenceLaunch`), and nothing — objective,
   * continuation, campaign — can steer it (`loadRunConfig`).
   */
  route?: boolean;
  /**
   * Plays its seed's entry routine instead of a model (`module-adapter.ts`):
   * a launch without `--seed` is refused, its loop is the program loop with
   * `yield` (`defaultLoopOf`), and it never edits, stops or restarts what the
   * seed runs. Not a model (`stamp`), yet a probe campaign's own arm: its runs
   * count toward their square's `runsPerCell` (`squareNotAModel`) and toward
   * no target, and they number its roster entry's attempts like any entry's.
   */
  moduleAlone?: true;
  /**
   * A scaffold that runs the program loop (`loop: "program"`): the pause
   * after each turn becomes the sleep, and `yield` sleeps inside a turn
   * (`adapter-codex.ts`, `adapter-claude.ts`). codex ends a turn every few
   * calls; claude-code's one turn can run for hours, so `yield` is its usual
   * sleep. `yield` is on by default wherever the program loop runs
   * (`yieldDefaultOf`, config.ts). Absent on pi, whose adapter has no sleep
   * yet; the fixed loop runs it whatever this says.
   */
  programLoop?: true;
  /** Whether a roster entry may name it. */
  roster: boolean;
  /**
   * A probe-only driver that may also run with no episode at all: the
   * hand-driven stdio server's runs (`mcp.ts`), which are no tier's and so
   * can stamp onto no scored row. Absent everywhere else.
   */
  handRun?: true;
  /** Why a roster entry may never name it, said by name rather than as an unknown driver. */
  rosterRefusal?: string;
  /** Whether `policy.maxSessions` may cap how many of its sessions one host carries. */
  sessionCap: boolean;
  /**
   * Reaches an OpenAI-compatible endpoint by base and key: it takes `apiBase`
   * and a declared `billing`, its key is its credential's (`apiKeyEnv` on the
   * run), the provider table guards where that key goes, and a run pod keeps
   * that one key.
   */
  endpoint: boolean;
  /**
   * Sends OpenRouter's provider routing (`routing.ts`) on its own requests.
   * Only a driver that builds the request body itself can: a CLI that
   * reaches an endpoint (pi) sends what the CLI sends, so a routing block on
   * its entry would be config that does nothing, and is refused.
   */
  routing: boolean;
  /**
   * An endpoint CLI that reaches the run's base through a provider of its own
   * catalogue, which the key's row in the provider table names (`piProvider`,
   * providers.ts): a key with no such provider is refused as the roster entry,
   * so its campaign squares are parked rather than spent on failed launches.
   * Absent on every driver that sends its own requests.
   */
  cliProvider?: true;
  /**
   * Runs only as a probe-campaign arm until the operator promotes it
   * (docs/METHODOLOGY.md, "Harness and driver are separate words"). Its
   * roster entry exists for a campaign to name in an assignment; the policy
   * schedules no scored or freeplay run of it, a queue job outside a campaign
   * may not name it, and it is outside `harnessClash`, since none of its runs
   * is in a scored lane. Promoting it is turning this off.
   */
  probeOnly: boolean;
  /** The credential variable its CLI reads, for a driver that bills a subscription. */
  credential?: CliCredential;
  /**
   * Who pays: per call (`metered`, judged by the billing rules), a flat
   * subscription, or nobody (no model, no provider). `billingOf` and
   * `runBilling` read a subscription differently on purpose (billing.ts).
   */
  bill: "metered" | "subscription" | "none";
  cost: DriverCost;
  /**
   * What the driver's CLI can serve, refused with the file whatever the
   * credentials: claude-code carries claude models only, codex none. An
   * endpoint driver has none: a claude model on it is refused only where a
   * Claude subscription is configured (`SUBSCRIPTION_FAMILIES`).
   */
  claudeModels?: { only: boolean; refusal: string };
  /** Whether the scaffold has an auto-compaction window a run can set (`compactWindow`). */
  compactWindow: boolean;
  /**
   * The window a fresh launch on this driver gets, on any credential, when
   * nothing states one (`launchCompactWindow`, config.ts), canonical like any
   * other. Absent: the CLI's own `auto`. claude-code alone has one (operator,
   * 2026-11-10); a roster entry opts out with `compactWindow: "auto"`.
   */
  defaultCompactWindow?: string;
  /**
   * The harness series whose scored episodes still launch without the
   * default, with every series before it: a scored episode takes
   * `defaultCompactWindow` only in a LATER series (operator, 2026-11-10), so
   * every scored row of this series stays on one window and nothing in it is
   * run again. Freeplay and probes take the default in any series. Stated
   * once, here; when the series moves, scored launches follow with no edit.
   */
  defaultCompactWindowScoredAfter?: string;
  /**
   * Whether each `run_snippet` result ends with what changed since the
   * previous one (`sandbox/snippet-delta.ts`), and the prompt says so. On for
   * claude-code only (operator, 2026-10-21): a CLI scaffold runs one long
   * driver turn and sees the HUD at its ends only, while the fixed loop
   * rebuilds the HUD every turn and so never takes it. Turning it on for
   * another scaffold is this flag and nothing else; the scaffold adapters
   * and the prompt both read it.
   */
  snippetDelta: boolean;
  /**
   * How usage reaches the trajectory: one figure per model `response`; a
   * response's opening snapshot whose finished count arrives on the turn's
   * result (`turn-snapshot`; the claude-code driver now also records each
   * message's own finished count where the CLI streams it, and the result
   * still settles a turn that has one); or a turn that is one whole CLI exec, its
   * figures tallies of many calls and its context the last call's prompt
   * (`exec-tally`).
   */
  usage: "response" | "turn-snapshot" | "exec-tally";
  /** Whether its CLI leaves session files (rollouts) in its credential's home, which the fleet sweeps. */
  rollouts: boolean;
  /** Run-pod template volumes only this driver mounts; every other driver's pod has them removed. */
  podVolumes: readonly string[];
  /**
   * Every episode of it runs as a run pod of its own on the cluster, whatever
   * `policy.runPods` says (`infra/episode-launcher.ts`, `episodeRunsInPod`):
   * its CLI gives the model tools no flag removes and no sandbox confines
   * (codex's GPT-6 code mode and `view_image`), so its process is kept out of
   * the fleet pod, its env Secret and its config store. Off the cluster there
   * is no pod to run in and it stays a child process. Absent everywhere else.
   */
  runPod?: true;
}

/**
 * Set to `1` on every run pod by its launcher (`infra/run-pod.ts`
 * `buildRunPod`), and nowhere else: how run.ts knows it is in one.
 */
export const RUN_POD_STAMP_ENV = "WRATHBENCH_RUN_POD";

/**
 * Why a `runPod` driver's episode may not start in this process, or null.
 * On the cluster (Kubernetes sets `KUBERNETES_SERVICE_HOST` in every pod)
 * such an episode runs in a run pod or not at all: a hand launch in the runner
 * pod, or anything in the fleet pod, would put its CLI beside those pods'
 * secrets, which is what the run pod exists to prevent. Off the cluster there
 * is no pod to run in, and nothing is refused.
 */
export function inProcessRunPodRefusal(driver: string, env: Record<string, string | undefined>): string | null {
  if (driverEntry(driver)?.runPod !== true) return null;
  if (env["KUBERNETES_SERVICE_HOST"] === undefined || env["KUBERNETES_SERVICE_HOST"] === "") return null;
  if (env[RUN_POD_STAMP_ENV] === "1") return null;
  return (
    `on the cluster a ${driver} episode runs only in a run pod of its own, away from this pod's secrets, and this process is not one ` +
    `— launch it through a roster or campaign entry, which the fleet runs in a run pod`
  );
}

const FIXED_LOOP_COST: DriverCost = { reported: "provider", table: "synced" };

/**
 * The registry. Keyed by id; `DRIVER_LIST` is the same entries in `DRIVERS`
 * order. `as const` so the roster's driver union derives from `roster`.
 */
export const DRIVER_TABLE = {
  openai: {
    id: "openai",
    harness: "wrathbench",
    kind: "loop",
    roster: true,
    sessionCap: true,
    endpoint: true,
    routing: true,
    probeOnly: false,
    bill: "metered",
    cost: FIXED_LOOP_COST,
    compactWindow: false,
    snippetDelta: false,
    usage: "response",
    rollouts: false,
    podVolumes: [],
  },
  "claude-code": {
    id: "claude-code",
    harness: "claude-code",
    kind: "scaffold",
    programLoop: true,
    roster: true,
    sessionCap: true,
    endpoint: false,
    routing: false,
    probeOnly: false,
    credential: {
      defaultEnv: DEFAULT_CLAUDE_TOKEN_ENV,
      holds: "token",
      movable: true,
      describe: () => "claude CLI subscription",
      containerRefusal: (env) =>
        `${env} is not visible to the fleet container — put it in /wrathbench/.env ` +
        "(`claude setup-token`), it is loaded by Bun there and never passed via argv",
    },
    bill: "subscription",
    cost: { reported: "cli", table: "claude", modelPrefix: "claude-" },
    claudeModels: { only: true, refusal: "roster policy — the claude-code driver carries claude models only" },
    compactWindow: true,
    defaultCompactWindow: "300k",
    defaultCompactWindowScoredAfter: "0.5",
    snippetDelta: true,
    usage: "turn-snapshot",
    rollouts: false,
    podVolumes: [],
  },
  codex: {
    id: "codex",
    harness: "codex",
    kind: "scaffold",
    programLoop: true,
    roster: true,
    sessionCap: true,
    endpoint: false,
    routing: false,
    probeOnly: false,
    credential: {
      defaultEnv: DEFAULT_CODEX_HOME_ENV,
      holds: "home",
      movable: false,
      describe: (env) => `codex CLI subscription, home ${env ?? DEFAULT_CODEX_HOME_ENV}`,
      containerRefusal: (env) =>
        `${env} is not visible to the fleet container — put it in /wrathbench/.env as the path of a ` +
        "logged-in Codex home (`codex login`); it is loaded by Bun there and never passed via argv",
    },
    bill: "subscription",
    cost: { reported: "none", table: "synced", vendor: "openai" },
    // The Codex CLI bills a ChatGPT subscription: OpenAI's catalogue only.
    claudeModels: { only: false, refusal: "roster policy — the codex driver carries no claude models" },
    compactWindow: true,
    snippetDelta: false,
    usage: "exec-tally",
    rollouts: true,
    podVolumes: ["codex-home"],
    runPod: true,
  },
  // The pi coding-agent CLI on a metered endpoint (`adapter-pi.ts`): a base and
  // a key like the fixed loop, priced from its tokens by the hand-held provider
  // rows, never by the figure pi's own catalogue puts on them. A labelled
  // harness, probe-only until the operator promotes it (operator, 2026-10-20).
  pi: {
    id: "pi",
    harness: "pi",
    kind: "scaffold",
    roster: true,
    sessionCap: true,
    endpoint: true,
    routing: false,
    cliProvider: true,
    probeOnly: true,
    bill: "metered",
    cost: { reported: "none", table: "synced" },
    compactWindow: true,
    snippetDelta: false,
    usage: "response",
    rollouts: false,
    podVolumes: [],
  },
  stub: {
    id: "stub",
    harness: "wrathbench",
    kind: "loop",
    stamp: STUB_STAMP,
    roster: false,
    sessionCap: true,
    endpoint: false,
    routing: false,
    probeOnly: false,
    bill: "metered",
    cost: FIXED_LOOP_COST,
    compactWindow: false,
    snippetDelta: false,
    usage: "response",
    rollouts: false,
    podVolumes: [],
  },
  // The scripted reference plays through the fixed loop, so its snippets reach
  // the sandbox exactly as a model's do (`reference-adapter.ts`). Launched by
  // hand once per harness series; the policy never schedules or caps one
  // (docs/EPISODES.md, "The scripted reference run").
  reference: {
    id: "reference",
    harness: "wrathbench",
    kind: "loop",
    stamp: REFERENCE_STAMP,
    route: true,
    roster: false,
    rosterRefusal: "driver reference is the scripted reference run — launched by hand on PROBE, never a roster entry",
    sessionCap: false,
    endpoint: false,
    routing: false,
    probeOnly: false,
    bill: "none",
    cost: FIXED_LOOP_COST,
    compactWindow: false,
    snippetDelta: false,
    usage: "response",
    rollouts: false,
    podVolumes: [],
  },
  // A seeded workspace with no model behind it: the fixed loop's turns are
  // scripted (`module-adapter.ts`) — log in, start the seed's entry routine,
  // then `yield` to the clock — so the run measures the module's own floor.
  // A roster entry for a probe campaign's arm; no endpoint, no credential
  // (`providerOfModel` is null, so the fleet places it on none), billed nothing.
  module: {
    id: "module",
    harness: "wrathbench",
    kind: "loop",
    stamp: MODULE_STAMP,
    moduleAlone: true,
    roster: true,
    sessionCap: true,
    endpoint: false,
    routing: false,
    probeOnly: true,
    bill: "none",
    cost: FIXED_LOOP_COST,
    compactWindow: false,
    snippetDelta: false,
    usage: "response",
    rollouts: false,
    podVolumes: [],
  },
  // An agent loop that is not ours: the run records what drove it, and this
  // runner never launches one (its adapter refuses). Probe-only, never a
  // roster entry, never billed or priced: its model is the agent's to state.
  external: {
    id: "external",
    harness: "external",
    kind: "scaffold",
    roster: false,
    handRun: true,
    rosterRefusal:
      "driver external is an agent loop that is not ours — it drives the stack itself, by hand over the stdio MCP server or as a probe-campaign arm's command, never as a roster entry",
    sessionCap: false,
    endpoint: false,
    routing: false,
    probeOnly: true,
    bill: "none",
    cost: { reported: "none", table: "synced" },
    compactWindow: false,
    snippetDelta: false,
    usage: "response",
    rollouts: false,
    podVolumes: [],
  },
} as const satisfies Record<Driver, DriverEntry>;

export const DRIVER_LIST: readonly DriverEntry[] = DRIVERS.map((d) => entryOf(d));

// ------------------------------------------------------- not a model

/**
 * Whether a stored run was driven by something that is not a model (the
 * scripted stub, the scripted reference, the module alone), by its driver or by the stamp that
 * driver leaves: either one is enough, so a row that lost one of the two
 * still reads as what it was. The one definition: the scheduler, the viewer,
 * the publisher and the dashboard all ask it here.
 */
export function isNotAModelRun(r: { driver?: string | null | undefined; unscored?: string | null | undefined }): boolean {
  if (driverEntry(r.driver)?.stamp !== undefined) return true;
  const stamp = r.unscored;
  return typeof stamp === "string" && DRIVER_LIST.some((d) => d.stamp !== undefined && stamp.startsWith(d.stamp));
}

/**
 * Whether a stored run is kept out of a campaign square's tally as not a
 * model's: `isNotAModelRun`, except a driver that is a probe campaign's own
 * arm (`moduleAlone`), whose runs are the square's evidence. Read by the
 * scheduler's square tally and the campaigns page alike (`countedRun`), never
 * by a target, which no run that is not a model fills.
 */
export function squareNotAModel(r: { driver?: string | null | undefined; unscored?: string | null | undefined }): boolean {
  if (!isNotAModelRun(r)) return false;
  if (driverEntry(r.driver)?.moduleAlone === true) return false;
  return !(r.unscored ?? "").startsWith(MODULE_STAMP);
}

/** Whether a stored run is the scripted reference, by its driver's entry (`route`) or by its stamp; one of the two is enough. */
export function isReferenceRun(r: { driver?: string | null | undefined; unscored?: string | null | undefined }): boolean {
  return driverEntry(r.driver)?.route === true || (r.unscored ?? "").startsWith(REFERENCE_STAMP);
}

// ------------------------------------------------------- model families

/**
 * True for Anthropic's Claude models: any id under the `anthropic/` vendor
 * (OpenRouter's, `anthropic/claude-sonnet-5.5:free`, also behind a further
 * prefix or as a `~anthropic/` alias), an unprefixed `claude-*` id (the API's,
 * the Claude Code CLI's and OpenCode Zen's spelling), and the Claude Code
 * CLI's bare aliases (`opus`, `sonnet`, `haiku`, `fable`, with `plan` or
 * `[1m]`). Another vendor's id that merely names Claude (a distill,
 * `someone/claude-3.7-sonnet-reasoning-gemma3-12b`, `qwen3-8b-claude-distill`)
 * is not one.
 *
 * The claude-code driver carries these only and the codex driver none
 * (`claudeModels`, what each CLI can serve). Where a deployment has a Claude
 * subscription they run only through it (`SUBSCRIPTION_FAMILIES`).
 */
export function isClaudeFamily(model: string): boolean {
  return /(?:^|\/)~?anthropic\/|^claude-|^(?:opus|sonnet|haiku|fable)(?:plan)?(?:\[1m\])?$/i.test(model);
}

/**
 * True for OpenAI's ChatGPT models, by their OpenRouter id (`openai/gpt-6.2-astra`)
 * or a bare slug (`gpt-6.2-sol`, as Codex and OpenCode spell them). The
 * open-weights `gpt-oss-*` are not ChatGPT models and run anywhere.
 */
export function isChatGptFamily(model: string): boolean {
  return /(^|\/)(chat)?gpt-(?!oss)/i.test(model);
}

/**
 * A model family that runs only through its vendor's subscription where the
 * deployment has one: the family, the credential provider that subscription
 * is (`CREDENTIAL_PROVIDERS`, credential-slots.ts), and the one driver that
 * bills it. Operator, 2026-11-18: "astra or any chatgpt model should not be
 * run on openrouter ... they should be using codex", and the same for Claude
 * on its subscription. The rule is applied with the credentials in hand
 * (`subscriptionFamilyRefusal`, roster-refusal.ts), since a deployment
 * without the subscription (quickstart, community) may still run the family
 * on an endpoint.
 */
export interface SubscriptionFamily {
  /** The family's name, as the refusal says it. */
  family: string;
  /** The credential provider of the subscription. */
  provider: string;
  /** The driver that bills that provider, the only one the family runs on while it is configured. */
  driver: Driver;
  matches: (model: string) => boolean;
  /** The model as that driver's CLI spells it, from an endpoint's id, for the refusal's hint. */
  slug: (model: string) => string;
}

const lastSegment = (model: string): string => model.slice(model.lastIndexOf("/") + 1);

export const SUBSCRIPTION_FAMILIES: readonly SubscriptionFamily[] = [
  { family: "ChatGPT", provider: "chatgpt", driver: "codex", matches: isChatGptFamily, slug: lastSegment },
  {
    family: "Claude",
    provider: "claude",
    driver: "claude-code",
    matches: isClaudeFamily,
    // OpenRouter's `anthropic/claude-haiku-4.5:free` is the CLI's `claude-haiku-4-5`.
    slug: (model) => lastSegment(model).replace(/:.*$/, "").replaceAll(".", "-"),
  },
];

/** A subscription family's refusal: by name, and what to write instead. */
export function subscriptionModelRefusal(f: SubscriptionFamily, model: string): string {
  return (
    `roster policy — ${model} is a ${f.family} model, and with a ${f.provider} credential configured ${f.family} models run only via the ${f.driver} driver: ` +
    `write it as a ${f.driver} entry on that credential instead (model ${f.slug(model)}, driver ${f.driver})`
  );
}

// ------------------------------------------------------------------ lookups

/** The entry a stored or configured name refers to; undefined for an absent or unknown one. */
export function driverEntry(name: unknown): DriverEntry | undefined {
  return typeof name === "string" && isDriver(name) ? entryOf(name) : undefined;
}

/** A known driver's entry, typed as the interface rather than as its literal. */
export function entryOf(driver: Driver): DriverEntry {
  return DRIVER_TABLE[driver];
}

export const HARNESS_OF_DRIVER: Readonly<Record<Driver, Harness>> = Object.fromEntries(
  DRIVER_LIST.map((d) => [d.id, d.harness]),
) as Record<Driver, Harness>;

export function harnessOf(driver: Driver): Harness {
  return DRIVER_TABLE[driver].harness;
}

/**
 * The first driver, in `DRIVERS` order, that runs under a harness: how a
 * stored row that kept only its harness tag is read for a driver's facts.
 * Undefined for a name that is not a harness.
 */
export function harnessDriver(name: unknown): DriverEntry | undefined {
  return DRIVER_LIST.find((d) => d.harness === name);
}

/** Whether either name a stored row carries — driver or harness — has the fact. */
export function eitherHas(
  run: { driver?: string | null | undefined; harness?: string | null | undefined },
  fact: (d: DriverEntry) => boolean,
): boolean {
  const byDriver = driverEntry(run.driver);
  const byHarness = harnessDriver(run.harness);
  return (byDriver !== undefined && fact(byDriver)) || (byHarness !== undefined && fact(byHarness));
}

/**
 * The compaction window a driver, or a harness tag where a row kept only
 * that, defaults a fresh run to (`DriverEntry.defaultCompactWindow`);
 * undefined where the CLI's own `auto` is the default. A name that is absent
 * or unknown is the default driver's, which has none.
 */
export function defaultCompactWindowOf(x: { driver?: string | null | undefined; harness?: string | null | undefined }): string | undefined {
  return (driverEntry(x.driver) ?? harnessDriver(x.harness))?.defaultCompactWindow;
}

/** The drivers a roster entry may name, in `DRIVERS` order. */
export type RosterDriver = { [K in Driver]: (typeof DRIVER_TABLE)[K]["roster"] extends true ? K : never }[Driver];
export const ROSTER_DRIVERS: readonly RosterDriver[] = DRIVERS.filter(isRosterDriver);

export function isRosterDriver(raw: string): raw is RosterDriver {
  return driverEntry(raw)?.roster === true;
}

/** Whether a stored or configured driver name — absent is the default — is probe-only (`DriverEntry.probeOnly`). */
export function isProbeOnlyDriver(name: unknown): boolean {
  return driverEntry(name ?? DEFAULT_DRIVER)?.probeOnly === true;
}

/** Why a probe-only driver's entry is outside the scored and freeplay lanes, said by name. */
export function probeOnlyRefusal(driver: string): string {
  return `driver ${driver} is probe-only: it runs only as a probe-campaign arm until the operator promotes it (docs/METHODOLOGY.md, "Harness and driver are separate words")`;
}

/** Every run-pod template volume some driver mounts; a pod keeps only its own driver's. */
export const DRIVER_POD_VOLUMES: readonly string[] = [...new Set(DRIVER_LIST.flatMap((d) => d.podVolumes))];

/** The plain env vars naming a home credential's directory: a credential's address, passed only to the driver that reads it. */
export const HOME_CREDENTIAL_ENVS: readonly string[] = DRIVER_LIST.flatMap((d) => (d.credential?.holds === "home" ? [d.credential.defaultEnv] : []));
