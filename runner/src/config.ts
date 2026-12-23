/**
 * All runner configuration in one place, validated with zod at the boundary.
 *
 * Two kinds of knob live here and the distinction is load-bearing:
 *
 *  - Run config: which model, which character, where the module is. Varies per
 *    run, recorded in the run's metadata.
 *  - Watchdog config: thresholds with fixed defaults. Overridable for harness
 *    development (a two-minute smoke run does not want a six-hour wall clock),
 *    but overrides are recorded in metadata, and a *result* run uses defaults.
 *
 * What deliberately does NOT live here: the context policy (event window,
 * message window, summary format). That is fixed in `context.ts` and written
 * down in docs/METHODOLOGY.md ("Context policy"), because it is part of the
 * harness version, not a knob.
 */

import { randomBytes } from "node:crypto";
import { z } from "zod";
import { EPISODE_IDS, EPISODES, FANOUT_EPISODE_IDS, PARTY_EPISODE_IDS, TASK_EPISODE_IDS, episodeIdSchema, isArenaEpisode, isFanoutEpisode, isScoredEpisode, isTaskEpisode, matchesTier, watchdogsFor, type EpisodeId } from "./episodes";
import { PARTY_PAUSE, STALL_PAUSE, SUBSCRIPTION_PAUSE } from "./lapse";
import { routingSchema } from "./routing";
import { agentSchema, servingLabelsSchema, servingSchema } from "./serving";
import { CHARACTER_NAME_RULE, isValidCharacterName } from "./character-name";
import { arenaLaunchSchema } from "./arena-episode";
import { partyConfigSchema, startLabelSchema } from "./party";
import { endConditionSchema } from "./end-conditions";
import { tenantAccountRefusal } from "../../infra/tenant-accounts";
import { MIN_TOKEN_LENGTH } from "./session-token";
import {
  DEFAULT_DRIVER,
  DRIVER_LIST,
  DRIVER_TABLE,
  DRIVERS,
  defaultCompactWindowOf,
  entryOf,
  harnessOf,
  isDriver,
  probeOnlyRefusal,
  type Driver,
  type Harness,
} from "./drivers";

// ---------------------------------------------------------------- watchdogs

/**
 * A millisecond threshold that can be turned off.
 *
 * `null` is the internal representation of "this watchdog does not fire", and
 * `0` normalises to it — argv can only carry strings, so `--no-xp-ms 0` is the
 * disable spelling on the command line while a roster/fleet JSON can say
 * `null` outright. `watchdogs.ts` guards on `!== null`; a zero left as zero
 * would trip the threshold on the first check instead of disabling it.
 */
function msThreshold(defaultMs: number | null) {
  return z
    .union([z.number().int().nonnegative(), z.null()])
    .default(defaultMs)
    .transform((v) => (v === null || v === 0 ? null : v));
}

/**
 * Watchdog thresholds and the named reasons they terminate with.
 * See `watchdogs.ts` for the semantics of each.
 */
export const watchdogConfigSchema = z.object({
  /** No model response for this long => `idle`. Null/0 disables. */
  idleMs: msThreshold(10 * 60_000),
  /**
   * No level/XP progress for this long (session must exist) => `no-xp`. Null/0
   * disables. Off by default, as on every episode tier (docs/EPISODES.md,
   * `e90`): an opt-in a run or a campaign definition names for itself. It was
   * 45 minutes until then, which a run launched before keeps in its stored config.
   */
  noXpMs: msThreshold(null),
  /** Episode wall-clock limit => `episode-limit`. Generous by default. Null/0 disables. */
  episodeMs: msThreshold(6 * 60 * 60_000),
  /** Consecutive sandbox restarts (event-loop-blocking snippets) => `snippet-runaway`. */
  maxSandboxRestarts: z.number().int().positive().default(3),
});
export type WatchdogConfig = z.infer<typeof watchdogConfigSchema>;

/**
 * A partial watchdog override, as a roster entry or fleet job may carry it.
 * Same vocabulary as the full config, every key optional, unknown
 * keys refused so a typo in the fleet config is a config error rather than a
 * silently-ignored knob.
 */
export const watchdogOverrideSchema = z
  .object({
    idleMs: z.union([z.number().int().nonnegative(), z.null()]).optional(),
    noXpMs: z.union([z.number().int().nonnegative(), z.null()]).optional(),
    episodeMs: z.union([z.number().int().nonnegative(), z.null()]).optional(),
    maxSandboxRestarts: z.number().int().positive().optional(),
  })
  .strict();
export type WatchdogOverride = z.infer<typeof watchdogOverrideSchema>;

/** Reasons a run can end. Named, closed set; the trajectory records one. */
export const TERMINATION_REASONS = [
  "idle", // watchdog: no model output, or wakes answered without a tool call for as long
  "no-xp", // watchdog: no XP/level progress in the window
  "episode-limit", // watchdog: wall clock
  // A probe campaign's stopping rule: the first server-observed level at or
  // above the definition's `stopAtLevel`. The measurement is taken; the rest of
  // the clock would buy nothing. A verdict, so it counts like `episode-limit`.
  "level-target",
  // A probe campaign's kill end: a kill of the creature its definition's `end`
  // names, credited to this character or a member of its group
  // (`end-conditions.ts`). A verdict like `level-target`, and the reason a
  // party's other members inherit when one member's run ends on it.
  "kill-target",
  // A probe campaign's record ends (`end-conditions.ts`): a quest the server
  // confirmed turned in, an area entered, a spell learned, a flight landed in
  // an area, a point reached, each read off the session record's own rows.
  // Verdicts like `level-target`, inherited by a party's other members alike.
  "quest-target",
  "area-target",
  "spell-target",
  "taxi-target",
  "reach-target",
  // An arena match's end: its referee ruled the last round, or voided it (the detail says which).
  "match-over",
  "snippet-runaway", // watchdog: sandbox kept getting killed for blocking
  "turn-limit", // config maxTurns reached (smoke/dev runs)
  "tool-call-limit", // config maxToolCallsPerEpisode reached (bounds an external scaffold's inner loop)
  "stub-complete", // the scripted stub adapter played its last response
  "adapter-error", // fatal, non-retryable model API error
  "harness-error", // an unexpected error in the runner itself
  "stale-character", // a fresh episode found a used character (precondition violated); never the model's fault
  "manual", // operator stopped the run (SIGINT / classify CLI)
  "attempt-failed", // a scored run paused and was not resumed; the model's attempt, spent
  "stale", // nothing came back for it: the fleet was down or the host slept past its budget
  "environment-defect", // manually assigned after reading the trajectory
  // The provider's own policy layer stopped the model — GPT-6 Astra's
  // misalignment monitor can pause or end a long-running agentic task, and in
  // `codex exec` nobody is there to approve a continuation (adapter-codex.ts).
  // Named apart from adapter-error because it is a verdict about the run, not a
  // transport fault; the provider's message is recorded verbatim. Never
  // auto-overridden: what to do about it is the operator's call.
  "provider-policy",
  // The scaffold's own context window overflowed and it could not compact its
  // way out (codex `contextWindowExceeded`). The fixed loop cannot hit this —
  // its window is rebuilt every turn — so it only ever names a CLI harness.
  "context-limit",
  // A probe launch that failed before the run wrote anything: the launcher
  // refused it (an image outside the allow-list, a pod the API would not
  // create), the pod never ran (a pull that failed, never scheduled, evicted),
  // or run.ts refused its flags. The run never existed, so the roster writes
  // this on a stub of it (infra/run-roster.ts, `writeLaunchFailure`) — the
  // record that the square was tried, without which the scheduler re-picked
  // it every tick. Never the model's: no turn was played.
  "launch-failed",
  // A member of a party (docs/proposals/GROUP-PLAY.md) whose run was ended
  // because another member's ended first: the party is one attempt, so the
  // first member to leave the world ends it for the rest. The detail names
  // that member and its own verdict (`<member>: <reason>`); the roster writes
  // it through this runner's own termination writer once the member has
  // stopped (infra/party-fate.ts). Never written on a run that is not a party
  // member.
  "party-ended",
] as const;
export type TerminationReason = (typeof TERMINATION_REASONS)[number];

/**
 * Pause reasons: the run is suspended, not judged. Resumable with `--resume`.
 * `quota-exhausted` covers exhaustion of the model API budget: paid credit,
 * or a subscription's usage window. `rate-limited` covers post-retry HTTP 429
 * without quota wording (free pools). Neither has anything to do with context
 * size — which is what the old name, `window-exhausted`, kept implying.
 * `provider-unresponsive` is the model API answering nothing at all through
 * every retry (the last attempt ended by the silence timer or the ceiling, or
 * answered 2xx with no choice in it): a hung provider, not a refusal. It is a provider pause like `rate-limited`
 * and handled as one everywhere (`PROVIDER_PAUSES`, the roster's ladder).
 * `auth-failed` is a credential that stopped working (codex: "Your access
 * token could not be refreshed" — a refresh token spent by another process on
 * the same CODEX_HOME; any provider's 401 on an API key, `adapter.ts`).
 * Nothing about the model; the run resumes once the operator has logged the
 * credential back in or replaced the key.
 * `no-access` is a key the provider accepts but will not serve here (an API
 * key's 403 that is not a moderation refusal, `adapter.ts`: a workspace with
 * no plan, a restricted key). The credential's too, resumed alike once the
 * key has access.
 * `infrastructure-failed` is a CLI scaffold failing on the host under it —
 * the codex CLI unable to write its thread under `$CODEX_HOME` (a full disk;
 * `detectCodexFailure`). Nothing about the model or the provider either: it
 * cools on the same defer ladder as the rest, so a disk the operator has
 * freed is picked back up and one that is still full climbs the ladder
 * rather than burning turns on a thread that is losing them.
 * `observation-stalled` is the sandbox's event stream closed with the
 * observation standing still (`STALL_PAUSE`, lapse.ts).
 * `subscription-budget` is a freeplay run stopped at its turn boundary because
 * its credential's usage window reached the freeplay threshold
 * (`SUBSCRIPTION_PAUSE`, lapse.ts; `subscription-usage.ts`).
 * `party-paused` is a party member paused because another member paused
 * first (`PARTY_PAUSE`, lapse.ts): a party resumes whole or not at all.
 */
export const PAUSE_REASONS = [
  "quota-exhausted",
  "rate-limited",
  "provider-unresponsive",
  "operator-pause",
  "auth-failed",
  "no-access",
  "infrastructure-failed",
  STALL_PAUSE,
  SUBSCRIPTION_PAUSE,
  PARTY_PAUSE,
] as const;
export type PauseReason = (typeof PAUSE_REASONS)[number];

// --------------------------------------------------------------- run config

/**
 * Whether a string is usable as the NAME of an env var holding a credential.
 * An env var name and nothing else: the runner looks it up in `process.env`,
 * so a value that snuck in here would be a credential in a config file.
 */
export function isTokenEnvName(raw: string): boolean {
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(raw);
}

/**
 * The driver vocabulary is closed and has one spelling per driver. A value
 * outside it is refused by name, so an old file (`claude-subscription`, the
 * former spelling) fails loudly rather than parsing as something else.
 */
const driverSchema = z.string().superRefine((v, ctx) => {
  if (!isDriver(v)) {
    ctx.addIssue({
      code: "custom",
      message: `driver "${v}" is not one of ${DRIVERS.join("|")} — the current shape writes driver: "claude-code" for the Claude Code CLI and driver: "codex" for the Codex CLI`,
    });
  }
}).transform((v) => v as Driver);

/**
 * The roster rule that keeps the harness a tag (docs/METHODOLOGY.md, "Harness
 * and driver are separate words"; operator, 2026-10-16): one model id, one
 * harness, across the whole roster. Every entry the policy schedules is in the
 * scored lanes — its tier is required and the smallest buys one counted `e90`,
 * and `idle` only adds freeplay after it. A pinned queue job can hold an entry
 * out of the policy, but it can name a scored episode as well, so the rule
 * reads the roster and not the queue. A run is mapped
 * back to its entry by model id (`RosterIdentity`), so an id under two
 * harnesses would pool both into one ladder row, one tier count and one
 * freeplay character. A variant of a harness runs as a probe-campaign arm,
 * which is not a roster entry.
 *
 * An entry on a probe-only driver (`DriverEntry.probeOnly`, pi until the
 * operator promotes it) is outside the rule: the policy schedules no scored
 * or freeplay run of it, so none of its runs is in a scored lane, and a probe
 * run maps back to the entry it names (`ref`), never by model id. That is
 * what lets one model run under `wrathbench` in the scored lanes and under
 * `pi` in a probe campaign at once.
 *
 * The id is compared exactly, as `RosterIdentity` compares it: two spellings
 * of one model (a vendor-prefixed aggregator slug and a CLI catalogue id) are
 * two ids and two rows. Returns the refusal for the first clash in roster
 * order, or null.
 */
export function harnessClash(
  roster: Readonly<Record<string, { model: string; driver?: string | undefined }>>,
): string | null {
  const first = new Map<string, { name: string; harness: Harness }>();
  for (const [name, e] of Object.entries(roster)) {
    const driver = e.driver ?? DEFAULT_DRIVER;
    if (!isDriver(driver) || DRIVER_TABLE[driver].probeOnly) continue;
    const harness = harnessOf(driver);
    const seen = first.get(e.model);
    if (seen === undefined) {
      first.set(e.model, { name, harness });
      continue;
    }
    if (seen.harness === harness) continue;
    return (
      `roster policy — model ${e.model} runs under two harnesses: ${seen.name} (${seen.harness}) and ${name} (${harness}). ` +
      `A model id runs under one harness in the scored lanes; a variant runs as a probe-campaign arm until the operator promotes it ` +
      `(docs/METHODOLOGY.md, "Harness and driver are separate words")`
    );
  }
  return null;
}

/**
 * The drivers whose CLI has an auto-compaction window a run can set: Claude
 * Code (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`), Codex
 * (`model_auto_compact_token_limit`) and pi (`compaction.reserveTokens`,
 * `piReserveTokens`). A general harness setting since the
 * operator's decision of 2026-10-11; the fixed loop and the stub have no such
 * window, so a run on either that named one would record a dimension nothing
 * applied. One predicate for every boundary that refuses it (this config, the
 * fleet roster, a hand roster, a campaign arm).
 */
export const COMPACT_WINDOW_DRIVERS: readonly Driver[] = DRIVERS.filter((d) => DRIVER_TABLE[d].compactWindow);
export function driverHasCompactWindow(driver: string): boolean {
  return (COMPACT_WINDOW_DRIVERS as readonly string[]).includes(driver);
}
/** The refusal every boundary words the same way. */
export function compactWindowDriverRefusal(driver: string): string {
  return `compactWindow is a CLI harness's auto-compaction window (${COMPACT_WINDOW_DRIVERS.join(", ")}) — the ${driver} driver has none`;
}

/**
 * A CLI harness's auto-compaction window, as a run dimension
 * (`RunConfig.compactWindow`): `auto` or 100k–1M tokens, which is the range
 * `CLAUDE_CODE_AUTO_COMPACT_WINDOW` accepts in the pinned Claude Code CLI
 * ("Expected 'auto' or 100k–1M tokens"; read as written from 2.1.304, where
 * an older CLI read every `<n>k` as 100k), and the same range and
 * spelling for the Codex CLI, whose integer `model_auto_compact_token_limit`
 * takes any size. One canonical spelling per value — `<n>k`, and
 * `1M` for a million — so a roster's `100K` and `100k` are one condition, and
 * `auto` (any case) is `undefined`: the CLI's own window is what a recorded
 * run with no window ran under, so naming it must not make a second tuple for
 * it. Throws with the reason on anything else.
 */
export function parseCompactWindow(raw: unknown): string | undefined {
  const why = `compactWindow must be "auto" or 100k–1M tokens (e.g. "100k", "500k", "1M"), got ${JSON.stringify(raw)}`;
  if (typeof raw !== "string") throw new Error(why);
  const v = raw.trim();
  if (v.toLowerCase() === "auto") return undefined;
  const m = /^(\d+)([kKmM])$/.exec(v);
  if (m === null) throw new Error(why);
  const k = Number(m[1]) * (m[2]!.toLowerCase() === "m" ? 1000 : 1);
  if (k < 100 || k > 1000) throw new Error(why);
  return k === 1000 ? "1M" : `${k}k`;
}

/**
 * How a roster entry spells the CLI's own window where its driver defaults
 * another (`DriverEntry.defaultCompactWindow`): the entry's opt-out.
 */
export const AUTO_COMPACT_WINDOW = "auto";

/**
 * A roster entry's declared window, which has three states where a run's has
 * two. A stated window is canonical (`parseCompactWindow`). A stated `auto`
 * stays `"auto"` on a driver that defaults a window (claude-code: operator,
 * 2026-11-10), because there it is a choice the absent field no longer makes;
 * on any other driver it is the absent field, as it always was, so it cannot
 * make a second identity for one condition. Absent is not this function's:
 * the caller leaves the field off, and the entry then takes its driver's
 * default at launch (`launchCompactWindow`).
 */
export function parseEntryCompactWindow(raw: unknown, driver: string): string | undefined {
  const window = parseCompactWindow(raw);
  return window === undefined && defaultCompactWindowOf({ driver }) !== undefined ? AUTO_COMPACT_WINDOW : window;
}

/**
 * The window a run of an entry that DECLARES one is stamped with, for the
 * places that spell a run before it exists (its id, a launch-failed stub):
 * the window itself, and nothing for `"auto"`, which a run records as the
 * absent field. So an `auto` entry's run ids are what they always were.
 */
export function stampedCompactWindow(declared: string | undefined): string | undefined {
  return declared === AUTO_COMPACT_WINDOW ? undefined : declared;
}

/**
 * The window a FRESH launch is configured with, as the config fields it sets.
 * What the launch states wins, `auto` included (the schema reads it as the
 * absent field). A launch that states none takes its driver's default
 * (operator, 2026-11-10): a freeplay session and a campaign's square in any
 * series, so an arm that measures the CLI's own window says `auto`; a scored
 * episode only in a series after the one the driver names
 * (`DriverEntry.defaultCompactWindowScoredAfter`), so the scored rows of that
 * series stay on the CLI's `auto` they were all made on. `series` is the
 * launching build's (`harnessSeries(harnessVersion())`); a build that names
 * no series has not shown it is a later one, so its scored launches hold too.
 * `compactWindowDefaulted` marks a window nobody stated, which is the one a
 * model's smaller context may clamp without ending the run.
 *
 * Never asked on a resume. A stored config with no window is a run that ran
 * on `auto`, whenever it was written, and stays one: the default is resolved
 * once, here, and recorded as the window it is.
 */
export function launchCompactWindow(o: {
  stated: string | undefined;
  driver: string;
  episode: string | undefined;
  series: string | null;
}): { compactWindow?: string; compactWindowDefaulted?: true } {
  if (o.stated !== undefined) return { compactWindow: o.stated };
  const window = defaultCompactWindowOf({ driver: o.driver });
  if (window === undefined) return {};
  const held = isDriver(o.driver) ? entryOf(o.driver).defaultCompactWindowScoredAfter : undefined;
  const scored = o.episode !== undefined && (EPISODE_IDS as readonly string[]).includes(o.episode) && EPISODES[o.episode as EpisodeId].scored;
  if (scored && held !== undefined && (o.series === null || !seriesAfter(o.series, held))) return {};
  return { compactWindow: window, compactWindowDefaulted: true };
}

/** Whether series `a` (`major.minor`) is later than `b`. A series that does not parse is not later than anything. */
export function seriesAfter(a: string, b: string): boolean {
  const parse = (s: string): [number, number] | null => {
    const m = /^(\d+)\.(\d+)$/.exec(s);
    return m === null ? null : [Number(m[1]), Number(m[2])];
  };
  const x = parse(a);
  const y = parse(b);
  if (x === null || y === null) return false;
  return x[0] !== y[0] ? x[0] > y[0] : x[1] > y[1];
}

/** zod at the boundary for `parseCompactWindow`: canonical string, or undefined for `auto`. */
const compactWindowSchema = z.string().transform((v, ctx) => {
  try {
    return parseCompactWindow(v);
  } catch (err) {
    ctx.addIssue({ code: "custom", message: (err as Error).message });
    return z.NEVER;
  }
});

/**
 * A zod refinement refusing a hosted tenant's account (infra/tenant-accounts.ts),
 * which the operator's runs never lease. On every account a run's config or a
 * campaign row names, so a lease (`leaseRunSecret`, a fan-out's logins) can
 * never be for one: both read the account from a parsed `RunConfig`.
 */
export function refuseTenantAccount(name: string, ctx: z.RefinementCtx): void {
  const why = tenantAccountRefusal(name);
  if (why !== null) ctx.addIssue({ code: "custom", message: why });
}

/** The account a launch that names none plays on. */
export const DEFAULT_ACCOUNT = "RUNNER";

const accountSchema = z.string().min(2).max(16).superRefine(refuseTenantAccount);

/**
 * The same refusal where a run leases, the last line behind the schema: a path
 * that changes an account after `loadRunConfig` would otherwise lease it.
 */
export function assertNoTenantAccount(config: Pick<RunConfig, "account" | "fanout">): void {
  for (const a of [config.account, ...(config.fanout?.accounts ?? [])]) {
    const why = tenantAccountRefusal(a);
    if (why !== null) throw new Error(why);
  }
}

/** `RunConfig.fanout`: the grant, and the characters staged for it. */
export const fanoutConfigSchema = z
  .object({
    /**
     * How many characters may be in the world at once: 2 to 40, the stack's
     * own ceiling (`MAX_CHARACTERS_LIMIT`). One is a run with no `fanout` at all.
     */
    characters: z.number().int().min(2).max(40),
    accounts: z.array(accountSchema).min(2),
    staged: z
      .array(
        z
          .object({
            character: z.string().refine(isValidCharacterName, { message: CHARACTER_NAME_RULE }),
            account: accountSchema,
            /** The character's guid as the session record writes one, when the stager said: the write gate's own from the first row. */
            guid: z.string().regex(/^[1-9][0-9]{0,9}$/).optional(),
          })
          .strict(),
      )
      .min(1)
      .optional(),
  })
  .strict()
  .superRefine((f, ctx) => {
    const upper = f.accounts.map((a) => a.toUpperCase());
    if (new Set(upper).size !== upper.length) ctx.addIssue({ code: "custom", path: ["accounts"], message: "an account is listed twice — the module holds one session per account" });
    if (f.accounts.length < f.characters) {
      ctx.addIssue({ code: "custom", path: ["accounts"], message: `${f.characters} characters at once need ${f.characters} accounts, and ${f.accounts.length} are given` });
    }
    for (const [i, s] of (f.staged ?? []).entries()) {
      if (!upper.includes(s.account.toUpperCase())) ctx.addIssue({ code: "custom", path: ["staged", i], message: `${s.character} is staged on ${s.account}, which is not one of this run's accounts` });
    }
    const names = (f.staged ?? []).map((s) => s.character.toLowerCase());
    if (new Set(names).size !== names.length) ctx.addIssue({ code: "custom", path: ["staged"], message: "a character is staged twice" });
  });
export type FanoutConfig = z.infer<typeof fanoutConfigSchema>;

/**
 * A seed as a run records it (`--seed`, `seed.ts`): its id, the full hash of
 * its files, and the workspace paths it wrote, sorted. Here, with its ref and
 * its refusal (`seedRefusal`), so the viewer and the campaign checks read them
 * without the copy and its file reads.
 */
export const seedSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/),
    hash: z.string().regex(/^[0-9a-f]{64}$/),
    files: z.array(z.string().min(1)).min(1),
  })
  .strict();
export type Seed = z.infer<typeof seedSchema>;

/** `<id>@<hash12>`: how a person and an arm name a seed. */
const SEED_REF = /^([a-z0-9][a-z0-9-]{0,47})@([0-9a-f]{12})$/;

/** A `--seed` value, or why it is not one. */
export function parseSeedRef(v: unknown): { ok: true; id: string; hash12: string } | { ok: false; reason: string } {
  const m = typeof v === "string" ? SEED_REF.exec(v) : null;
  if (m === null) return { ok: false, reason: `--seed takes <id>@<hash12> (a lowercase id and the first 12 hex of the files' hash), got ${JSON.stringify(v)}` };
  return { ok: true, id: m[1]!, hash12: m[2]! };
}

/** How a person reads a seed: `<id>@<hash12>`. */
export function seedRefOf(s: Pick<Seed, "id" | "hash">): string {
  return `${s.id}@${s.hash.slice(0, 12)}`;
}

export const runConfigSchema = z.object({
  /** Generated as `run-<timestamp>` when absent. */
  runId: z.string().min(1).optional(),
  /** Module base URL; the compose network name is the default. */
  moduleUrl: z.string().default("http://worldserver:8086"),
  /**
   * Session token — the bearer secret for `POST /action`, `DELETE /session`
   * and `/events`. Generated random when absent (see `resolveSessionToken`)
   * and persisted through meta.json so a resume reattaches.
   *
   * Deliberately still `min(1)`: this schema also parses *stored* meta.json on
   * `--resume`, and a length floor here would refuse to load every run created
   * before token hardening instead of letting run.ts regenerate theirs.
   */
  token: z.string().min(1).optional(),

  /**
   * The character the run is PLAYING — the name the model chose, written here
   * by `trajectory.setCharacter` once `createSession` lands and read back on
   * `--resume`. A launch input in exactly one case: a run on a character the
   * operator staged before it (`--character`, a party member), which keeps
   * that character through hygiene the way a continuation keeps its
   * predecessor's. Otherwise nothing suggests a name and no flag sets one,
   * and absent means the model has not named one yet, which is every run's
   * first minute.
   */
  character: z
    .string()
    .refine(isValidCharacterName, { message: CHARACTER_NAME_RULE })
    .optional(),
  /**
   * The freeplay run this one CONTINUES (`--continue-from`): a new run id on
   * the predecessor's account, character and scratchpad, stamped so the
   * lineage is readable off the run record. A freeplay character is the operator's
   * to disable and re-enable at will, and its character must survive that
   * (operator ask, 2026-08-29). Only `freeplay` may carry it — a scored
   * episode is a fresh character by definition — and run.ts refuses anything
   * else at launch. Identity on `--resume`, like `character`.
   */
  continuedFrom: z.string().min(1).optional(),
  /** Game account for this run's sessions. Parallel runs need distinct accounts
   * (the core allows one live session per account). Created via bootstrap. */
  account: accountSchema.default(DEFAULT_ACCOUNT),
  /**
   * The character's race and class, by the client's ids. A level episode's
   * are its id's (`EpisodeTier.start`, filled in at launch); otherwise the
   * launch's, else Human Paladin. On a run whose model chooses its start
   * they are a placeholder until the character is in the world, then what it
   * chose (`trajectory.setStart`).
   */
  race: z.number().int().min(1).max(11).default(1),
  class: z.number().int().min(1).max(11).default(2),
  /**
   * The model chooses its own race and class (`--choose-start`; operator,
   * 2026-11-15): told so at its first launch, it names them at createSession,
   * and the run records what it chose over the placeholder above. A freeplay
   * run's only (`loadRunConfig`), so never part of a comparison; a
   * continuation keeps the character it has and drops it.
   */
  chooseStart: z.literal(true).optional(),

  /**
   * Which driver reaches the model.
   *
   *  - `openai`: the fixed loop (the `wrathbench` harness) over an
   *    OpenAI-compatible endpoint.
   *  - `stub`: the fixed loop over a scripted response file. Harness testing
   *    without a model; never scores.
   *  - `reference`: the fixed loop over the scripted reference program
   *    (`reference-adapter.ts`; the program itself is a private build input,
   *    `reference-program.ts`), a TypeScript route played through
   *    `run_snippet` against the SDK: the per-series ceiling on what the
   *    surface allows (docs/METHODOLOGY.md, "Scoring"). Stamped
   *    `REFERENCE_STAMP`; never scores and is never scheduled.
   *  - `claude-code`: the Claude Code CLI is both transport and harness — it
   *    owns its own history, compaction and preamble, so the run belongs to the
   *    `claude-code` harness and is tagged with it on every row.
   *  - `codex`: the OpenAI Codex CLI, the same shape on a ChatGPT
   *    subscription: transport and harness at once, tagged `codex`.
   */
  driver: driverSchema.default(DEFAULT_DRIVER),
  /** Model id passed through verbatim to the OpenAI-compatible endpoint. */
  model: z.string().optional(),
  /**
   * e.g. https://openrouter.ai/api/v1 — or OPENAI_BASE_URL from env. Unset, the
   * openai driver uses `DEFAULT_API_BASE` (OpenRouter) and records it here.
   */
  apiBase: z.string().optional(),
  /** Name of the env var holding the API key. The key itself is never stored. */
  apiKeyEnv: z.string().default("OPENROUTER_KEY"),
  /**
   * The credential this run took a slot on (`runner/src/credential-slots.ts`), by
   * id. Recorded because the fleet counts live runs per credential and that
   * count has to survive a supervisor restart, so it is read back off the run;
   * and a resume goes back to the credential it started on. Like the account
   * it is identity, never a model dimension: which key paid says nothing
   * about what a run measured. Absent on a run launched by hand with none.
   */
  credential: z.string().min(1).max(64).optional(),
  /**
   * `claude-code` and `codex` only: the NAME of the env var holding the
   * credential the CLI reads — the OAuth token (a secret, redacted out of
   * everything this run writes), or the Codex home directory whose auth.json
   * holds the ChatGPT login. Never the secret. An endpoint run names its key
   * in `apiKeyEnv` instead. Absent: the driver's default variable.
   */
  credentialEnv: z.string().min(1).max(128).optional(),
  /**
   * The credential's `usage` budget, as the run acts on it: a live freeplay
   * run pauses at its turn boundary at `freeplay` percent of a usage window
   * (`subscription-usage.ts`). Absent: no budget, and only a spent window
   * holds anything.
   */
  usageMaxPct: z.object({ scored: z.number().gt(0).lte(100), freeplay: z.number().gt(0).lte(100) }).strict().optional(),
  /**
   * 0.5's subscription lane (the env var NAME a claude-code or codex run
   * billed). Read so a 0.5 run's meta.json still parses and shows the lane it
   * ran on; never written by a v1 launch, which records `credential`.
   */
  subscription: z.string().min(1).max(128).optional(),
  /**
   * An operator-set objective for this one run — a run dimension, not a
   * per-model prompt. The same text is rendered into the same
   * place in the same fixed prompt for every model and every driver, and it
   * replaces the broad goal's directive sentences for this run rather than
   * adding to them (operator, 2026-10-21). Because a run steered at a
   * named task is not comparable with a free-play run, a run that carries one
   * is stamped unscored (`OBJECTIVE_STAMP`) exactly the way a stub run is.
   */
  objective: z.string().min(1).max(4000).optional(),
  /**
   * A task episode's directive (operator, 2026-11-14): the text its id pins
   * (`task-episodes.ts`), one agent's or one member's, rendered into the
   * prompt by the same block and bytes as an objective but never one. Nobody
   * authors it at launch and it is identical for every model, so it is not
   * steering and the run stays scored; the prompt hash covers it. Only a task
   * episode carries one (`loadRunConfig`).
   */
  directive: z.string().min(1).max(4000).optional(),
  /**
   * A task episode's pins as the launch file named them: the content hash of
   * the definition its id pins, and of the stager's fixtures the party was
   * staged from. Stamped into the tuple as a key (`comparability.ts`).
   */
  task: z.object({ definition: z.string().min(1), staging: z.string().min(1).optional() }).strict().optional(),
  /**
   * Whether `search_reference` serves wiki-recorded coordinates.
   * Default false — names-first: the scored tiers measure whether a model can
   * find things, and exact yards would make every model converge on
   * "search, read a number, moveTo". Freeplay/unscored jobs may turn it on.
   * Stamped into the comparability tuple so the two never share a chart.
   */
  wikiCoords: z.boolean().default(false),
  /**
   * Whether this run has the reference wiki at all — the `search_reference`
   * tool, its line in the prompt, and the bundle itself.
   *
   * A CAPABILITY, included by default and switchable off per run (operator
   * decision 2026-09-16, issue #61): the reference surface is part of the
   * fixed harness, so a run without it is a different condition, declared at
   * launch and stamped into the comparability tuple. False means the tool is
   * never registered, the prompt never names it, and no bundle is opened —
   * which is not the same thing as a bundle that failed to load, where the
   * tool exists and reports itself unavailable.
   */
  wiki: z.boolean().default(true),
  /**
   * An extra run: the scheduling policy launched it past the
   * model's target, for a free model with nothing else to do. It is a normal
   * scored run of its tier — same prompt, same leash — and it is stamped so
   * the projection can report it apart and never count it toward a target.
   */
  extra: z.boolean().default(false),
  /**
   * The roster entry's own `billing`, when it stated one: the operator's word
   * on which side of the bill this run is, for the case the derivation from
   * the model id cannot see (a stealth id quoted at zero with no free suffix).
   * Recorded so the reader's verdict (`runner/src/billing.ts`) and the price
   * table agree with the scheduler's. The fleet passes it for the openai driver
   * only; a subscription driver's bill is the subscription. Absent — the usual
   * case — means the verdict is derived.
   */
  billing: z.enum(["free", "paid"]).optional(),

  /**
   * The probe campaign that commissioned this run, and which of its cells this
   * is. Both present or both absent; set only on a `probing` run.
   *
   * Recorded on the run rather than derived, for two reasons. It is what the
   * scheduler counts to know what a sweep still owes, so it has to survive a
   * restart. And it is what lets a campaign's results outlive the deletion of
   * its config entry — the results surfaces read the run directory, so a
   * campaign that has been switched off and removed from the file still groups.
   *
   * Deliberately NOT `extra: true`, which means "past-target idle work" and
   * would put a commissioned run in the same bucket as a spare-account one.
   */
  campaign: z.string().min(1).max(64).optional(),
  cell: z.string().min(1).max(64).optional(),
  /**
   * Which published version of the campaign this run is a cell of, and that
   * definition's content hash (`runner/src/campaign-def.ts`), both from the
   * run's `campaign.json`. Recorded, not compared: `probing` has no
   * comparability group for them to key.
   */
  campaignVersion: z.number().int().positive().optional(),
  campaignHash: z.string().min(1).max(80).optional(),
  /**
   * The campaign arm this run is: which harness build, command and extra argv
   * the definition paired with the cell. A campaign's work is counted per
   * (assignment, arm, cell), by this stamp and nothing inferred.
   */
  arm: z.string().min(1).max(64).optional(),
  /**
   * The roster name the fleet launched this run as. Recorded on campaign runs
   * so a sweep's remaining work is counted against the assignment that made
   * the run, rather than re-derived by matching model and effort against
   * whatever the roster says today.
   */
  ref: z.string().min(1).max(64).optional(),
  /**
   * The image reference the launcher asked for (`WRATHBENCH_RUN_IMAGE`), when
   * the run was started as a probe's pod. The digest it resolved to is the
   * launcher's record (`image.json` beside the run). Absent on a child-process
   * launch, and on a codex run's pod, which both run the fleet's own image.
   */
  image: z.string().min(1).max(512).optional(),
  /**
   * The world the run plays on: a world per eval's id (`infra/world.ts`), or
   * `shared` for the deployment's long-lived world. Read at a fresh launch
   * from the pointer its launcher left beside it (`world.json`) and identity
   * from then on, so a resume never changes it; absent on a run written
   * before worlds, which played on the shared world. A label on the run,
   * never a key in the comparability tuple: every attempt's world is its own
   * (docs/METHODOLOGY.md, "Every scored attempt plays on a world of its own").
   */
  world: z.string().regex(/^(shared|w[a-z2-7]{10})$/).optional(),
  /**
   * End the run on the first server-observed level at or above this
   * (`level-target`). Set only from a campaign file's `stopAtLevel`.
   */
  stopAtLevel: z.number().int().min(2).max(80).optional(),
  /**
   * The definition's `end` (`end-conditions.ts`): a level end ends the run as
   * `level-target`, a kill end as `kill-target`. Set only from a campaign
   * file whose definition gives `end`; one that gives `stopAtLevel` sets that.
   */
  end: z.array(endConditionSchema).min(1).optional(),
  /**
   * The party this run is a member of (docs/proposals/GROUP-PLAY.md): its id
   * (the run-id stem), this member, its role, the size, and every member's
   * run id, account and character, so the trajectories name each other.
   * Stamped at launch from the run's `campaign.json`; absent on every run that
   * is not a party member. Not in the comparability tuple: a party probe is
   * unscored, and what a party key would mean is the promotion's to decide.
   */
  party: partyConfigSchema.optional(),
  /**
   * How a solo staged start was staged (`party.ts`, "solo staged"): the scenario, the
   * kit, the drawn start spot and the staging's hash. Labels, never in the
   * comparability tuple: a reader groups by them, and a suite refuses to
   * compare across two staging hashes. Absent on every other run.
   */
  start: startLabelSchema.optional(),
  /**
   * Fan-out (Shard/wrath-mcp#29): this run's one agent may have up to
   * `characters` characters in the world at once, on `accounts` (one live
   * session per account, so at least that many). An operator's grant, like
   * the account itself: set at launch (`--max-characters`, `--accounts`) and
   * identity on a resume. `staged` names characters the operator put in
   * place before the launch and where each lives, so the agent logs them in
   * by name. Absent on every run that drives one character, which is every
   * run that does not say otherwise; such a run's record, prompt and tools
   * are exactly what they were. Not in the comparability tuple: a fan-out
   * run is a probe, and what its key is belongs to the eval's definition
   * (the operator's working assumption of 2026-11-11: the character count is
   * part of it).
   */
  fanout: fanoutConfigSchema.optional(),

  /** One side of an arena match (`arena-side.ts`), from its campaign file: on `--episode arena` alone, and always there. */
  arena: arenaLaunchSchema.optional(),

  /**
   * The episode tier this run was launched under (`runner/src/episodes.ts`).
   *
   * A tier names the whole shape of a run at once — wall clock, watchdogs, and
   * whether an operator objective is allowed — so that "a 90-minute run" is
   * something the harness knows rather than a convention held in the fleet config.
   * Absent means the run was launched flag-by-flag and belongs to no tier; the
   * reader may still *derive* one for such a run (viewer/results.ts), but nothing
   * writes it back — the tuple records what was launched, never what a reader
   * inferred.
   *
   * The tier supplies watchdog *defaults*: a threshold given explicitly still
   * wins, and the run is then stamped `episodeOverride` so it cannot pass as a
   * clean tier run.
   */
  episode: episodeIdSchema.optional(),

  /**
   * Reasoning effort for this run — a profile-matrix dimension, not a tuning
   * knob for one model: it is set per roster entry and recorded, so `opus at
   * low` and `opus at high` are two comparable rows.
   *
   * Absent means "say nothing", which is not the same as any named level: the
   * request goes out without the field and the provider's own default applies.
   *
   * The vocabulary is the union of the two drivers'. `openai` sends it as the
   * OpenAI-compatible `reasoning_effort` (verified honoured by OpenRouter:
   * low/high moved reasoning_tokens 216/310 on the same prompt); a provider
   * that does not know the level is the operator's problem, which is why the
   * field is opt-in and never sent by default. `claude-code` passes it
   * as the CLI's `--effort`, which accepts low|medium|high|xhigh|max (verified
   * against the 2.1.238 binary in the runner image). `codex` passes it as
   * `-c model_reasoning_effort="<level>"`, whose levels are
   * low|medium|high|xhigh|max|ultra (`ultra` is what the ChatGPT catalogue
   * advertises for gpt-6-astra, 2026-09-05) — `none` and `minimal` are not
   * Codex levels and that driver refuses them by name rather than mapping
   * them. `xhigh`/`max` are claude-and-codex; `minimal` is OpenAI-API-only.
   *
   * `none` means extended thinking OFF, which is a level like any other and
   * not the same as absent: absent is the provider's default, which for these
   * models thinks. `claude-code` reaches it by setting `MAX_THINKING_TOKENS=0`
   * in the CLI's environment and passing no `--effort` — the flag has no such
   * level; `openai` sends `reasoning_effort: "none"`, which some OpenRouter
   * models accept and others reject, as with every level here.
   */
  effort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]).optional(),
  /**
   * The CLI harness's auto-compaction window (`parseCompactWindow`):
   * canonical `100k`…`1M`, set per roster entry or campaign arm and recorded
   * like `effort`, so `haiku at max · 100k` and `haiku at max` are two
   * comparable rows (operator decisions 2026-10-09, and 2026-10-11 for codex).
   * `claude-code` and `codex` only — `loadRunConfig` refuses it on any other
   * driver. Absent is the CLI's own `auto`: nothing is sent, and the tuple
   * carries no field. That reading is the stored record's and never changes;
   * a driver's default window (claude-code's 300k, operator 2026-11-10) is
   * filled in when a fresh launch builds this config (`launchCompactWindow`),
   * so a defaulted run carries its window here like a stated one. The claude
   * driver passes it as
   * `CLAUDE_CODE_AUTO_COMPACT_WINDOW` in the CLI's environment (`compactEnv`,
   * adapter-claude.ts), the codex driver as `-c
   * model_auto_compact_token_limit=<tokens>` (`codexArgs`). A window the CLI
   * would cap to its own limit is refused at the first turn that reports the
   * model's window (`compactWindowCapRefusal`, cli-compaction.ts). Identity,
   * like effort: a resume keeps it.
   */
  compactWindow: compactWindowSchema.optional(),
  /**
   * Set when `compactWindow` is the driver's default and nobody stated it
   * (`launchCompactWindow`). It changes one thing: a stated window at or
   * above the model's context ends the run, because it would record a
   * condition the entry or arm asked for and never got, while a defaulted one
   * plays on at the model's own limit (operator, 2026-11-10). Not in the
   * tuple: the window is. A resume keeps it with the window.
   */
  compactWindowDefaulted: z.literal(true).optional(),
  /**
   * The agent loop (operator, 2026-11-14). `program`: the model keeps its
   * code in a file workspace rooted at `main.ts`, whose exported functions
   * are routines the harness runs and tracks, and it sleeps between wakes
   * (`wake.ts`). `snippet`: the persistent-snippet loop, kept as a probe
   * campaign's legacy arm (`loopLaunchRefusal`). Written at every launch
   * (`launchLoopOf`); ABSENT on a config stored before it was, which was the
   * snippet loop. The program loop runs on the fixed loop, claude-code and
   * codex (`programLoopRefusal`), never yet a scored tier
   * (`loopLaunchRefusal`); at fan-out one program drives every character.
   * Identity: a resume keeps it.
   */
  loop: z.enum(["program", "snippet"]).optional(),
  /**
   * The program loop's `yield` tool (`--yield true`): a call held open until
   * a wake, whose result is the wake. Absent when off; only with
   * `loop: "program"`. On by default on the fixed loop, off on codex
   * (`launchLoopOf`).
   */
  yield: z.literal(true).optional(),
  /**
   * A probe campaign's arm (`--wake-on-result true`; operator, 2026-12-02,
   * to be measured before it is any rule): a wake raised while the model is
   * awake reaches it at the foot of its next tool result, as the block a
   * sleep would have returned and taken as a sleep takes it (`wake.ts`,
   * `ProgramWake.atResult`). Off, a wake waits for the model's next sleep.
   * Absent when off; only on a probe, on the program loop, on a CLI driver
   * (`wakeOnResultRefusal`). Identity: a resume keeps it.
   */
  wakeOnResult: z.literal(true).optional(),
  /**
   * The files the run's workspace started with (`--seed <id>@<hash12>`,
   * `seed.ts`): the seed's id, the full hash of its files and the workspace
   * paths it wrote. Copied in at a fresh launch before the sandbox's first
   * start, which loads them and starts nothing. Absent on every run that
   * started with an empty workspace; only on a probe, on the program loop,
   * one character (`seedRefusal`). Identity: a resume keeps it and never
   * copies again.
   */
  seed: seedSchema.optional(),
  /**
   * Which backend the aggregator may route this run to, as the fleet config
   * declared it (`routing.ts`) — the DECLARED block, not the resolved one, so
   * a resumed run re-derives against the same rules rather than freezing a
   * default that was never written down. Absent means "the entry said
   * nothing", which resolves to the model author's own provider with fallbacks
   * off. Identity, like effort: a resumed run keeps the routing it was
   * launched with, and the resolved answer is stamped in the tuple.
   */
  routing: routingSchema.optional(),
  /**
   * A local build's weights, quantisation and runtime, as its roster entry
   * declared them (`serving.ts`; operator, 2026-11-14). A key in the tuple,
   * with routing's standing; absent on a hosted run. Identity: a resume keeps it.
   */
  serving: servingSchema.optional(),
  /** The machine and the runtime's version: labels, never a key and never published. */
  servingLabels: servingLabelsSchema.optional(),
  /**
   * The agent an `external` run declared (operator, 2026-11-14): its name and
   * version, a key of its own comparability group. Declared, never observed,
   * and null where the operator stated none rather than a guess.
   */
  agent: agentSchema.optional(),
  /** Path to a JSON file of scripted stub turns (driver: "stub"). */
  stubScript: z.string().optional(),

  /** Stop after this many model steps. Unlimited when absent (result runs). */
  maxTurns: z.number().int().positive().optional(),
  /**
   * Hard ceiling on tool calls for the whole episode => `tool-call-limit`.
   *
   * `maxTurns` counts *driver* turns, which is a real bound only when the
   * driver owns the tool loop. The claude-code and codex harnesses do not: one
   * claude-code driver turn observed 168 tool calls over 40 minutes, and
   * neither CLI has a `--max-turns`. So the count that matters under those
   * harnesses is this one, enforced at the MCP boundary where the calls
   * actually arrive. Generous by default — it is a runaway guard, not a task
   * budget. Ignored by the fixed loop, whose bound is `maxTurns`.
   *
   * `null` disables it outright, and exactly one lane asks for that: the
   * policy's `idle: "unlimited"` freeplay session, which is meant to be one
   * continuous character and has no wall clock either. A guard sized for a
   * ninety-minute episode is not a guard on a session with no end — four of
   * the six sub-opus-low freeplay runs ended `tool-call-limit` at 500 and the
   * fleet started a fresh level-1 character each time. Every other launch
   * keeps the 500. Disabling it does not disable the idle watchdog, the
   * snippet-runaway guard, or any fatal path: those remain the stops.
   */
  maxToolCallsPerEpisode: z.number().int().positive().nullable().default(500),
  /** Fixed pacing between model steps; not a tuning knob, an API courtesy. */
  stepIntervalMs: z.number().int().nonnegative().default(3_000),
  /** How often a periodic state line is recorded. */
  stateIntervalMs: z.number().int().positive().default(60_000),

  /** Per-snippet evaluation timeout. The runtime survives; the eval does not. */
  snippetTimeoutMs: z.number().int().positive().default(30_000),
  /** How long an unresponsive sandbox gets to answer a ping before restart. */
  sandboxPingGraceMs: z.number().int().positive().default(2_000),

  runsDir: z.string().default("data/runs"),
  wikiBundle: z.string().default("data/wiki/bundle.sqlite"),

  watchdogs: watchdogConfigSchema.prefault({}),
});

/** The stamp each driver that is not a model carries; a model's driver has none. */
export const DRIVER_STAMPS: Readonly<Partial<Record<Driver, string>>> = Object.fromEntries(
  DRIVER_LIST.flatMap((d) => (d.stamp !== undefined ? [[d.id, d.stamp]] : [])),
);

/**
 * The stamp carried by a run with an operator objective. It is a probe, not a
 * result: the run was steered at a named task, so it can never enter a scored
 * comparison against free-play runs.
 */
export const OBJECTIVE_STAMP = "unscored (operator objective)";

export type RunConfig = z.infer<typeof runConfigSchema>;

export function newRunId(now: Date = new Date()): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\..+$/, "")
    .replace("T", "-");
  return `run-${stamp}`;
}

/** A fresh session secret: 16 random bytes, 32 hex characters. */
export function newSessionToken(): string {
  return randomBytes(16).toString("hex");
}

/**
 * Decide the session token for a run, given whatever was stored or passed.
 *
 * A token shorter than `MIN_TOKEN_LENGTH` is a pre-hardening run id (or a
 * hand-passed placeholder): it is replaced rather than carried forward, and
 * the caller is expected to persist the replacement and log why. Swapping the
 * token on resume cannot strand a live module session in practice — the 18:00
 * worldserver recreate clears every module session nightly, so by the time any
 * run is resumed across that boundary there is no session left to reattach to,
 * and a same-day resume of a weak-token run loses at most one still-parked
 * session that the module frees on its own account timeout.
 */
export function resolveSessionToken(stored: string | undefined): {
  token: string;
  regenerated: boolean;
} {
  if (stored !== undefined && stored.length >= MIN_TOKEN_LENGTH) {
    return { token: stored, regenerated: false };
  }
  return { token: newSessionToken(), regenerated: true };
}

/**
 * Fill a raw config's unspecified watchdogs from its episode tier.
 *
 * Done on the *raw* object, before zod: after parsing, a threshold the caller
 * gave and one zod defaulted are the same value and cannot be told apart, so
 * the tier would either be unable to move a default or would trample an
 * explicit flag. A resumed run's stored config carries every watchdog key
 * already, so this is a no-op there and the stored leash is preserved.
 */
function withEpisodeDefaults(raw: unknown): unknown {
  const o = (raw ?? {}) as Record<string, unknown>;
  const id = o["episode"];
  if (!isEpisodeIdValue(id)) return o;
  const tier = EPISODES[id];
  const given = (o["watchdogs"] ?? {}) as Record<string, unknown>;
  const want = watchdogsFor(tier);
  return {
    ...o,
    // A tier that pins a tool-call ceiling supplies it too; `null` there means
    // the tier does not name one (e360, freeplay) and the job's value stands.
    ...(tier.toolCalls !== null && o["maxToolCallsPerEpisode"] === undefined
      ? { maxToolCallsPerEpisode: tier.toolCalls }
      : {}),
    watchdogs: {
      ...(given["idleMs"] === undefined ? { idleMs: want.idleMs } : {}),
      ...(given["noXpMs"] === undefined ? { noXpMs: want.noXpMs } : {}),
      ...(given["episodeMs"] === undefined ? { episodeMs: want.episodeMs } : {}),
      ...given,
    },
  };
}

function isEpisodeIdValue(v: unknown): v is EpisodeId {
  return typeof v === "string" && v in EPISODES;
}

/**
 * Whether this run's effective leash still is its tier's.
 *
 * False for a run with no tier at all — "not a tier run" and "a tier run that
 * was overridden" are different claims, and only the second is a warning. The
 * question is asked of the *effective* thresholds, so a resume that tightened
 * the leash restamps as an override exactly the way a launch flag does.
 */
export function episodeOverrideOf(config: RunConfig): boolean {
  if (config.episode === undefined) return false;
  return !matchesTier(EPISODES[config.episode], {
    ...config.watchdogs,
    maxToolCalls: config.maxToolCallsPerEpisode,
  });
}

/**
 * Parse and default a run config object (e.g. from CLI flags or meta.json).
 *
 * `driver` is the one field that names the driver. A config that carries the
 * former `adapter` key *instead* is refused by name; one that carries both
 * (the builds that wrote the duplicate) reads `driver` and the
 * duplicate is dropped like any other unknown key.
 */
export function loadRunConfig(raw: unknown): RunConfig {
  const o = (raw ?? {}) as Record<string, unknown>;
  if (o["driver"] === undefined && o["adapter"] !== undefined) {
    throw new Error(
      `config names the driver as "adapter" (${JSON.stringify(o["adapter"])}); the current shape is driver: ${DRIVERS.map((d) => `"${d}"`).join(" | ")}`,
    );
  }
  const config = runConfigSchema.parse(withEpisodeDefaults(raw));
  // Refused, never ignored: `wikiCoords` is a setting *of* the reference
  // surface, so asking for coordinates from a run that has no reference
  // surface is a config that cannot mean what it says.
  if (!config.wiki && config.wikiCoords) {
    throw new Error("wikiCoords is a setting of the reference wiki, and this run has none (wiki: false)");
  }
  // Refused, never ignored: the window is a CLI harness's, and a run on
  // another driver would record a dimension nothing applied.
  if (config.compactWindow !== undefined && !driverHasCompactWindow(config.driver)) {
    throw new Error(compactWindowDriverRefusal(config.driver));
  }
  // Refused, never ignored: the program loop runs on the fixed loop,
  // claude-code and codex.
  const loopRefusal = programLoopRefusal(config);
  if (loopRefusal !== null) throw new Error(loopRefusal);
  // Refused, never ignored: the arm is a probe's, on the program loop of a CLI driver.
  const wakeRefusal = wakeOnResultRefusal(config);
  if (wakeRefusal !== null) throw new Error(wakeRefusal);
  // Refused, never ignored: a seed is a probe's, on the program loop, one character's.
  const seeded = seedRefusal(config);
  if (seeded !== null) throw new Error(seeded);
  // Refused, never ignored: the module alone's turns are `yield`s on the program loop.
  const moduleLoop = moduleAloneLoopRefusal(config);
  if (moduleLoop !== null) throw new Error(moduleLoop);
  // Refused, never ignored: one agent driving several characters is its own
  // measurement (operator, 2026-11-11), whose scored episodes are the task
  // ids one agent plays (`FANOUT_EPISODE_IDS`: `deadmines-solo`, operator
  // 2026-11-14), so no other scored tier starts as one; a party is several
  // agents, and a continuation or a staged `--character` is one character's.
  if (config.fanout !== undefined) {
    if (config.episode !== undefined && config.episode !== "probing" && config.episode !== "freeplay" && !isFanoutEpisode(config.episode)) {
      // "five agents": the one party id's shape, `deadmines`.
      throw new Error(
        `fan-out (--max-characters above 1) is ${orList(["a probe's", "a freeplay run's", ...FANOUT_EPISODE_IDS.map((id) => `--episode ${id}'s`)])}; --episode ${config.episode} is ${isTaskEpisode(config.episode) ? "five agents of one character each" : "a scored single-character episode"}`,
      );
    }
    if (config.party !== undefined) throw new Error("fan-out is one agent driving several characters; a party member drives one");
    if (config.continuedFrom !== undefined) throw new Error("fan-out does not continue a single character's run (--continue-from)");
    if (entryOf(config.driver).route === true) throw new Error(`driver ${config.driver} plays one character's route; it has no fan-out`);
  }
  // Refused, never ignored: a task episode's shape is its id's (operator,
  // 2026-11-14). Its directive is the only text a scored run may carry in the
  // objective's place, and it carries exactly as many agents and characters
  // as the id says: one agent driving the party's five (`deadmines-solo`,
  // the grant), or one member of five (`deadmines`, the party stamp).
  // Refused, never ignored: a chosen start is freeplay's alone (operator,
  // 2026-11-15); a level episode's start is its id's, a probe's its cell's
  // and a task episode's its staged party's.
  if (config.chooseStart === true && config.episode !== "freeplay") {
    throw new Error(`a start the model chooses is a freeplay run's; --episode ${config.episode ?? "(none)"} has its own`);
  }
  if (config.chooseStart === true && config.fanout !== undefined) throw new Error("a start the model chooses is one character's; a fan-out run's characters are staged");
  const taskProblem = taskEpisodeRefusal(config);
  if (taskProblem !== null) throw new Error(taskProblem);
  // Refused at launch as well as in the scheduler: a probe-only driver's run
  // is a campaign's square and nothing else, so a hand launch on a scored,
  // freeplay or unnamed episode — which would carry a scored stamp and could
  // map onto another harness's row by model id — never starts.
  const handRun = entryOf(config.driver).handRun === true && config.episode === undefined;
  if (entryOf(config.driver).probeOnly && !handRun && (config.episode !== "probing" || config.campaign === undefined)) {
    throw new Error(`${probeOnlyRefusal(config.driver)} — launch it as a campaign's square (--campaign <id>@<v> --cell <id>), not as episode ${config.episode ?? "(none)"}`);
  }
  // Refused, never ignored: the reference program reads no prompt, so an
  // objective would be stamped on a run nothing steered, and its route is a
  // fresh character's, so it neither continues one nor fills a campaign cell.
  if (entryOf(config.driver).route === true) {
    const steered = [
      config.objective !== undefined ? "objective" : null,
      config.continuedFrom !== undefined ? "continuedFrom" : null,
      config.campaign !== undefined ? "campaign" : null,
    ].filter((k) => k !== null);
    if (steered.length > 0) {
      throw new Error(`the reference driver plays its own fixed route from a fresh character; ${steered.join(", ")} cannot apply to it`);
    }
    // The start and the model are the route's, and the route is the program's,
    // which is loaded at launch (`resolveReferenceLaunch`, reference-program.ts):
    // the program is a private build input, so this synchronous parse cannot
    // see it.
  }
  return config;
}

/** "a", "a or b", "a, b or c": a refusal's alternatives, read off a list. */
function orList(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;
}

/**
 * Why a config does not hold together as its task episode, or as no task
 * episode, or null when it does. A directive belongs to a task episode alone
 * and is refused beside an objective; a task episode needs one, starts on a
 * staged character, and its grant is the id's: `deadmines-solo` one run with
 * fan-out over the party's characters and no party stamp, `deadmines` one
 * member of a party with no fan-out.
 */
export function taskEpisodeRefusal(config: Pick<RunConfig, "episode" | "directive" | "objective" | "fanout" | "party" | "continuedFrom" | "task" | "arena">): string | null {
  const ep = config.episode;
  if (!isTaskEpisode(ep)) {
    if (config.task !== undefined) return `task pins are a task episode's (${TASK_EPISODE_IDS.join(", ")}); --episode ${ep ?? "(none)"} has none`;
    return config.directive !== undefined ? `a directive is a task episode's (${TASK_EPISODE_IDS.join(", ")}); --episode ${ep ?? "(none)"} has none` : null;
  }
  if (config.objective !== undefined) return `--episode ${ep} is scored: its directive is pinned by the id, and an operator objective would steer it`;
  if (config.directive === undefined) return `--episode ${ep} carries the directive its id pins, and this launch has none — it launches from the fleet's file for the id`;
  if (config.continuedFrom !== undefined) return `--episode ${ep} starts on a staged party; it continues no run`;
  if ((config.arena !== undefined) !== isArenaEpisode(ep)) return isArenaEpisode(ep) ? `--episode ${ep} is one side of a match, and this launch names none` : `--episode ${ep} is no side of an arena match`;
  const want = EPISODES[ep].task;
  if (want.agents === 1) {
    if (config.party !== undefined) return `--episode ${ep} is one agent driving the party${PARTY_EPISODE_IDS.length > 0 ? `; a party member is ${orList(PARTY_EPISODE_IDS.map((id) => `--episode ${id}`))}` : ""}`;
    if (config.fanout === undefined || config.fanout.characters !== want.characters) {
      return `--episode ${ep} is one agent driving ${want.characters} characters; this launch grants ${config.fanout?.characters ?? 1}`;
    }
    return null;
  }
  if (config.fanout !== undefined) return `--episode ${ep} is ${want.agents} agents of one character each${FANOUT_EPISODE_IDS.length > 0 ? `; fan-out is ${orList(FANOUT_EPISODE_IDS.map((id) => `--episode ${id}`))}` : ""}`;
  if (config.party === undefined || config.party.size !== want.agents) {
    return `--episode ${ep} is a party of ${want.agents} agents; this launch is ${config.party === undefined ? "no party member" : `a member of a party of ${config.party.size}`}`;
  }
  return null;
}

/**
 * Whether a driver's loop runs the program loop: the fixed loop, and a
 * scaffold the registry says does (`DriverEntry.programLoop`: claude-code and
 * codex, whose end-of-turn pause becomes the sleep). pi does not yet.
 */
export function runsProgramLoop(driver: Driver): boolean {
  return entryOf(driver).kind === "loop" || entryOf(driver).programLoop === true;
}

/**
 * The loop a fresh launch runs when it does not say (operator, 2026-11-14):
 * the program loop wherever it is built — the fixed loop, claude-code and
 * codex, each with `yield` (`yieldDefaultOf`) — and the snippet loop on
 * the drivers that are not a model (the stub and the scripted reference,
 * `isUnscoredDriver`) and on pi until its program adapter exists. The module
 * alone (`DriverEntry.moduleAlone`) is not a model either, and plays its
 * seed on the program loop with `yield`, the surface the seeded arm's model
 * has. A fan-out run takes the same default as a solo run on its driver: one
 * program drives every character.
 */
export function defaultLoopOf(c: { driver: Driver; fanout?: unknown }): { loop: "program" | "snippet"; yield: boolean } {
  if (entryOf(c.driver).moduleAlone === true) return { loop: "program", yield: true };
  if (isUnscoredDriver(c.driver) || !runsProgramLoop(c.driver)) return { loop: "snippet", yield: false };
  return { loop: "program", yield: yieldDefaultOf(c.driver) };
}

/**
 * Whether the program loop has `yield` on a driver when a launch does not
 * say: on every driver that runs it, so each serves the same tool surface
 * (operator, 2026-11-20; codex ran without it before). Never on a driver
 * that is not a model, but the module alone, whose turns are `yield`s.
 * `--yield false` still turns it off for one launch.
 */
export function yieldDefaultOf(driver: Driver): boolean {
  return runsProgramLoop(driver) && (!isUnscoredDriver(driver) || entryOf(driver).moduleAlone === true);
}

/**
 * A fresh launch's loop and `yield`, as written into its config: `--loop`
 * and `--yield` when given, else `defaultLoopOf`. `--loop program` without
 * `--yield` takes the driver's `yield` default; the snippet loop has none.
 */
export function launchLoopOf(
  c: { driver: Driver; fanout?: unknown },
  asked: { loop?: "program" | "snippet" | undefined; yield?: boolean | undefined },
): { loop: "program" | "snippet"; yield?: true } {
  const d = defaultLoopOf(c);
  const loop = asked.loop ?? d.loop;
  const yieldOn = asked.yield ?? (loop === "program" && yieldDefaultOf(c.driver));
  return { loop, ...(yieldOn ? { yield: true as const } : {}) };
}

/**
 * Why a config's program loop cannot run as stated, or null. The fixed loop,
 * claude-code and codex run it (`runsProgramLoop`), pi's own turn loop does
 * not yet, and a route driver plays no model. At fan-out one program drives
 * every character. `yield` is a setting of the program loop and means
 * nothing without it. Which episodes may launch at all is
 * `loopLaunchRefusal`'s.
 */
export function programLoopRefusal(c: Pick<RunConfig, "loop" | "yield" | "driver" | "episode">): string | null {
  if (c.loop !== "program") return c.yield === true ? "--yield is a setting of the program loop; it needs --loop program" : null;
  const entry = entryOf(c.driver);
  if (!runsProgramLoop(c.driver)) return `--loop program runs on the fixed loop, claude-code and codex; the ${c.driver} driver runs a CLI's own turn loop`;
  if (entry.route === true) return `--loop program drives a model; the ${c.driver} driver plays a scripted route`;
  return null;
}

/**
 * Why a config's `wakeOnResult` cannot run as stated, or null. It is a probe
 * campaign's arm and nothing else's until the operator has read one, so it
 * runs only on `--episode probing`; a wake is the program loop's; and it
 * runs on the CLI drivers (claude-code, codex), whose one turn can run for
 * hours of tool calls with no sleep in it. The fixed loop is refused: its
 * window keeps the head of a tool result (`WINDOW_MESSAGE_CHARS`), which
 * would cut a block at its foot after the wake had been taken.
 */
export function wakeOnResultRefusal(c: Pick<RunConfig, "wakeOnResult" | "loop" | "driver" | "episode">): string | null {
  if (c.wakeOnResult !== true) return null;
  if (c.episode !== "probing") return "--wake-on-result is a probe campaign's arm (--episode probing)";
  if (c.loop !== "program") return "--wake-on-result is a setting of the program loop; it needs --loop program";
  if (entryOf(c.driver).kind !== "scaffold" || !runsProgramLoop(c.driver)) {
    return `--wake-on-result runs on claude-code and codex; the ${c.driver} driver's window would cut a wake block at the foot of a long tool result`;
  }
  return null;
}

/**
 * Why a config's `seed` cannot run as stated, or null. A seed is a probe
 * campaign's and nothing else's: a scored episode, freeplay or an unnamed
 * launch never starts with files it did not write. It is the program loop's,
 * whose workspace it fills; a continuation already carries its predecessor's
 * files; one agent driving several characters, or one member of a party, is a
 * shape no seed is written for yet; and the external driver's workspace is
 * not ours.
 */
export function seedRefusal(c: Pick<RunConfig, "seed" | "episode" | "loop" | "continuedFrom" | "fanout" | "party" | "driver">): string | null {
  return c.seed === undefined ? null : seededLaunchRefusal(c);
}

/** `seedRefusal` for a launch that asks for a seed it has not resolved yet (`--seed`). */
export function seededLaunchRefusal(c: Pick<RunConfig, "episode" | "loop" | "continuedFrom" | "fanout" | "party" | "driver">): string | null {
  if (c.episode !== "probing") return `--seed is a probe campaign's (--episode probing); --episode ${c.episode ?? "(none)"} never starts with files it did not write`;
  if (c.loop !== "program") return "--seed fills the program loop's workspace; it needs --loop program";
  if (c.continuedFrom !== undefined) return "--seed starts a fresh workspace; a continuation carries its predecessor's files";
  if (c.fanout !== undefined) return "--seed is one character's; one agent driving several characters has no seed yet";
  if (c.party !== undefined) return "--seed is one character's; a party member has no seed yet";
  if (c.driver === "external") return "--seed fills a workspace of ours; the external driver's agent loop keeps its own";
  return null;
}

/**
 * Why a module-alone run's loop cannot run as stated, or null. Its turns are
 * one login, one `start_routine` and then `yield`s to the clock
 * (`module-adapter.ts`), so it needs the program loop with `yield`, which is
 * its default (`defaultLoopOf`). Its seed is checked where the launch reads
 * it (`moduleAloneSeedRefusal`), since a fresh config is parsed before that.
 */
export function moduleAloneLoopRefusal(c: Pick<RunConfig, "driver" | "loop" | "yield">): string | null {
  if (entryOf(c.driver).moduleAlone !== true) return null;
  if (c.loop !== "program") return `the ${c.driver} driver plays its seed on the program loop; it cannot run --loop ${c.loop}`;
  if (c.yield !== true) return `the ${c.driver} driver's turns are yields; it cannot run with --yield false`;
  return null;
}

/**
 * Why a launch on the module alone cannot start for want of a seed, or null:
 * it plays a seed's entry routine and nothing else, so a launch that names no
 * `--seed` has nothing to play.
 */
export function moduleAloneSeedRefusal(c: { driver: Driver; seed?: unknown }): string | null {
  if (entryOf(c.driver).moduleAlone !== true || c.seed !== undefined) return null;
  return `the ${c.driver} driver plays a seed's entry routine with no model behind it, and this launch names no seed: give it --seed <id>@<hash12> (a probe arm's args)`;
}

/**
 * Why scored episodes do not launch, while they are held; null while they are
 * open, as they are now. Held, the launch refuses them (`loopLaunchRefusal`)
 * and the scheduler holds them, saying this, rather than picking a launch
 * that would be refused (`NextJobsOptions.scoredGate`). They waited for a
 * long-clock program-loop run to be read (operator, 2026-11-14), and opened
 * once it was (2026-11-15); a future hold is this line set to its reason.
 */
export const SCORED_EPISODES_WAIT: string | null = null;

/**
 * Whether an episode is held (`SCORED_EPISODES_WAIT`), and why, or null: the one
 * decision the launch's refusal (`loopLaunchRefusal`) and the planner's hold
 * (`scoredHold`, infra/run-fleet-plan.ts) both read, so a job is never held
 * that the launch would take, nor spawned for the launch to refuse.
 */
export function scoredWaitFor(episode: string | null | undefined, wait: string | null = SCORED_EPISODES_WAIT): string | null {
  if (wait === null || episode === null || episode === undefined || !isEpisodeIdValue(episode) || !isScoredEpisode(episode)) return null;
  return wait;
}

/**
 * Why a model driver's run may not launch on its loop and episode, or null
 * (operator, 2026-11-14). The snippet loop is kept as a legacy arm of probe
 * campaigns, so it runs only on `--episode probing`: never a scored episode,
 * freeplay or an unnamed episode. A scored episode on the program loop is
 * refused too while `SCORED_EPISODES_WAIT` (`held`) holds them. The stub and the
 * scripted reference are not a model and are exempt (`isUnscoredDriver`).
 * Checked at a fresh launch and again at a resume (`run.ts`), so a run
 * stored before the loop was written down, which was the snippet loop, is
 * refused on resume too. Not part of `loadRunConfig`, which also reads
 * stored configs.
 */
export function loopLaunchRefusal(c: Pick<RunConfig, "loop" | "driver" | "episode">, held: string | null = SCORED_EPISODES_WAIT): string | null {
  if (isUnscoredDriver(c.driver)) return null;
  if (c.loop === "program") {
    const wait = scoredWaitFor(c.episode, held);
    return wait !== null ? `--episode ${c.episode} is a scored episode, and ${wait}` : null;
  }
  if (c.episode === "probing") return null;
  const what = c.episode === undefined ? "a launch with no --episode" : `--episode ${c.episode}`;
  return runsProgramLoop(c.driver)
    ? `the snippet loop is a probe campaign's legacy arm (--episode probing); ${what} runs the program loop (--loop program)`
    : `the ${c.driver} driver runs only the snippet loop for now, which is a probe campaign's legacy arm (--episode probing); ${what} cannot run on it`;
}

/**
 * Whether a driver keeps a scaffold's thread context (`ThreadContext`,
 * context.ts): a scaffold that runs the program loop (`DriverEntry.programLoop`:
 * claude-code and codex), where a fresh message with the HUD, the events and
 * the pad goes to the same conversation after every turn-end sleep. codex
 * ends a turn every few calls; claude-code's turn can run for hours between
 * `yield`s, and the rule holds there the same way. The fixed loop rebuilds
 * its window each turn and holds no thread.
 */
export function keepsThreadContext(driver: Driver): boolean {
  const entry = entryOf(driver);
  return entry.kind === "scaffold" && entry.programLoop === true;
}

/**
 * Whether a run's turn messages follow a scaffold's thread context: the
 * program loop on a driver that keeps one (`keepsThreadContext`). Never the
 * fixed loop, never the snippet loop.
 */
export function threadContextOf(c: Pick<RunConfig, "loop" | "driver">): boolean {
  return c.loop === "program" && keepsThreadContext(c.driver);
}

/** `--loop`: `program` or `snippet`, or undefined when not given (`launchLoopOf` then picks). */
export function loopOf(v: string | boolean | undefined): "program" | "snippet" | undefined {
  if (v === undefined) return undefined;
  if (v === "program" || v === "snippet") return v;
  throw new Error(`--loop takes program or snippet, got ${JSON.stringify(v)}`);
}

/**
 * True when this driver's runs can never be read as a score: `stub`,
 * `reference` and `module`, the drivers that are not a model.
 */
export function isUnscoredDriver(driver: Driver): boolean {
  return DRIVER_STAMPS[driver] !== undefined;
}

/**
 * `isUnscoredDriver` over whatever a stored record names — a run fact, a
 * result row, a meta.json — where the driver is an unchecked string or absent.
 * Absent or unknown is not an unscored driver; the other predicates still
 * decide those runs.
 */
export function isUnscoredDriverName(driver: string | null | undefined): boolean {
  return typeof driver === "string" && isDriver(driver) && isUnscoredDriver(driver);
}

/**
 * The stamp a run gets, or undefined for a run that can score.
 *
 * Two independent reasons a run never scores, and a run can carry both: the
 * driver is not a model (the scripted stub or the scripted reference), and/or
 * the operator steered the run with an objective. The driver's stamp stays the *prefix* so anything
 * matching on it keeps matching. The harness is *not* a reason: a
 * `claude-code` or `codex` run scores, tagged with its harness.
 */
export function unscoredStamp(driver: Driver, objective?: string | undefined): string | undefined {
  const byDriver = DRIVER_STAMPS[driver];
  const byObjective = objective !== undefined && objective.length > 0 ? OBJECTIVE_STAMP : undefined;
  if (byDriver !== undefined && byObjective !== undefined) return `${byDriver}; ${byObjective}`;
  return byDriver ?? byObjective;
}
