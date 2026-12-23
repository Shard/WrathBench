/**
 * The claude-code driver: the Claude Code CLI as harness and transport.
 *
 * Runs launched here belong to the `claude-code` harness — a comparability
 * group of their own, scored against each other and never against the fixed
 * loop's (`wrathbench`) rows. Not a shakeout, not a penalty: a different loop.
 *
 * ## Why this is an episode driver and not a `ChatAdapter`
 *
 * `ChatAdapter.complete()` is "one request, one assistant turn": the runner
 * owns the loop, the context, and the tool dispatch. `claude -p` is not that
 * shape. It runs its own agentic loop — it will call tools, read results and
 * call more tools until it decides the turn is finished. Wrapping it in
 * `complete()` would mean either throwing away its tool loop or lying about
 * what a "turn" is. So this driver replaces the inner loop instead: it owns
 * one long-lived `claude` process and feeds it the harness's context message
 * once per driver turn, while every other piece of the harness — sandbox,
 * watchdogs, trajectory, scratchpad, named termination/pause reasons, the
 * fixed system prompt, the run's tool list (`toolsFor`), the fixed context
 * assembly — is the same machinery the fixed loop uses.
 *
 * ## How it is wired
 *
 * - One process, kept alive for the whole episode, via
 *   `--input-format stream-json --output-format stream-json`. Each driver turn
 *   writes one user message to its stdin and reads stream-json until the
 *   `result` message that closes the turn. (`--continue` per turn was the
 *   fallback; it is not needed and would re-pay session startup every turn.)
 * - Tools reach the runner's *single* SandboxHost over a loopback TCP MCP
 *   server plus `wrath-mcp/mcp/src/bridge.ts` (see that file for why the bridge exists).
 *   The MCP server is `mcp.ts`'s `McpServer` over `tools.ts` — the same
 *   tools, the same dispatch, the same trajectory records. A fan-out run's
 *   server serves the fan-out list, and `--allowed-tools` grants that list.
 * - Billing: the child environment is an allowlist (`childEnv`) holding no
 *   Anthropic/Bedrock/Vertex credential and no other secret of the runner's,
 *   so the CLI can only bill the subscription this run was scheduled on — its
 *   CREDENTIAL, whose variable is `RunConfig.credentialEnv` and is copied onto
 *   `CLAUDE_CODE_OAUTH_TOKEN` — or refuse. It can never silently fall back to
 *   API-key credits, and it never sees another credential's token.
 *
 * ## Measured scaffold gap (claude 2.1.238, verified against a local capture
 * proxy, no model calls)
 *
 * With `--tools ""` the request carries *only* our six MCP tools, named
 * `mcp__wrathbench__<tool>`. What remains that the fixed loop does not have:
 *
 *  1. Claude Code keeps its own conversation history across turns and applies
 *     its own compaction. The context policy's 24-message window is therefore
 *     NOT in force. This is the big one: an unversioned, model-side summarizer
 *     sits inside the scaffold, which is why these runs are their own harness
 *     group rather than `wrathbench` rows.
 *  2. Two system blocks precede our prompt: a billing header and
 *     "You are a Claude agent, built on Anthropic's Claude Agent SDK."
 *  3. Every user message is prefixed with a `<system-reminder>` block (the
 *     current date, and whatever else the CLI decides to inject).
 *  4. Skills and subagents are still registered as slash commands even though
 *     no built-in tool is exposed.
 *  5. There is no `--max-turns` in this CLI version, so `maxTurns` bounds only
 *     driver turns. The first real subscription run spent 40 minutes and 168
 *     tool calls inside ONE driver turn, which is why control is enforced at
 *     the MCP boundary instead: every tool dispatch re-checks the watchdogs
 *     and the `maxToolCallsPerEpisode` ceiling, and a coarse timer covers a
 *     turn that makes no tool calls at all.
 *
 * That list is why `harness: "claude-code"` is in the comparability tuple, and
 * why the tool-call ceiling exists at all.
 *
 * ## The subscription's usage windows
 *
 * The CLI reports its subscription's five-hour and weekly windows on the
 * stream as `rate_limit_event` frames (`claudeRateLimitWindows`). The driver
 * records them on change (`subscription-usage.ts`) for the credential's budget,
 * waits a spent quota's pause for the window's reset, and stops a freeplay run
 * at its turn boundary once the credential reaches its freeplay threshold
 * (`subscription-budget`; operator, 2026-10-16). None of it reaches the model.
 *
 * ## Winding down instead of killing mid-turn
 *
 * The whole episode is usually ONE CLI turn, and the only place the metered
 * cost and the turn clock ever appear is the stream-json `result` envelope that
 * closes it (`claude_result`). So killing the CLI the instant a watchdog fires
 * threw both away: on 2026-08-25, 6 of 9 lane-2 runs fell back to
 * `tokens.source: "snapshot"` — the API's `message_start` snapshots, ~300× low
 * — with no cost at all. Each message's finished output count now also arrives
 * on its own `message_delta` stream event (`--include-partial-messages`), but
 * the cost still does not.
 *
 * So a watchdog or the tool-call ceiling firing WHILE A TURN IS IN FLIGHT no
 * longer sends SIGTERM. The termination is recorded first, exactly as before —
 * same reason, same `termination` record, and playtime closes at it — and then
 * the driver winds down:
 *
 * - every subsequent MCP `tools/call` is refused with an `isError` result that
 *   tells the model the episode is over and to stop calling tools. Nothing is
 *   dispatched to the sandbox, so no observation or action reaches the game
 *   after the termination (wrath-mcp/docs/CONTRACTS.md);
 * - the driver keeps reading the CLI's stream for a bounded grace
 *   (`windDownGraceMs`, 90s) so the closing `result` can land;
 * - it ends on that `result`, on the CLI exiting, or on the grace expiring,
 *   and tears down through the same `shutdown()` either way.
 *
 * One `wind-down` record says which of the three happened and how long it
 * waited. The grace is not playtime: the `termination` record that closes the
 * active segment was written before it started.
 *
 * Operator intent keeps the old behaviour: a signalled stop or pause
 * (`pauseEpisode`, the abort handler) kills immediately, because the operator
 * asked for the process to go, not for one more measurement.
 */

import type { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { threadContextOf, type PauseReason, type RunConfig, type TerminationReason } from "./config";
import { DEFAULT_CLAUDE_TOKEN_ENV, harnessOf, entryOf } from "./drivers";
import { ThreadContext } from "./context";
import { ContextBuilder, startStateTicker, stopRequestOf, type LoopOutcome, type ObservationStallHook } from "./loop";
import { MCP_BRIDGE_PATH } from "@wrathbench/mcp/paths";
import { McpServer } from "./mcp";
import { ModelSilence, type SilenceEnd } from "./model-silence";
import { CLAUDE_CODE_SYSTEM_PROMPT, buildSystemPrompt, programPromptOf, steeringOf } from "./prompt";
import { toolsFor, type ProgramTools, type ToolContext } from "./tools";
import { MessageQueue, cliBaseEnv, readLines, signalGroup } from "./adapter-shared";
import {
  CompactionAsk,
  claudeAutoCompactLimit,
  claudeCompactSummary,
  claudeModelWindow,
  claudeWindowCapRefusal,
  compactionNotice,
  compactWindowTokens,
  messageText,
  summaryFields,
  type CompactionRecord,
} from "./cli-compaction";
import type { EpisodicLog } from "./episodic";
import { SUBSCRIPTION_PAUSE } from "./lapse";
import {
  SubscriptionUsageTracker,
  describeWindows,
  newestCredentialUsage,
  thresholdsOf,
  usageKeyOf,
  type UsageWindow,
} from "./subscription-usage";
import { launchContextOf } from "./launch-context";
import type { HarnessNotice, SandboxHost } from "./sandbox/host";
import type { Scratchpad } from "@wrathbench/mcp";
import type { Trajectory } from "./trajectory";
import type { Watchdogs } from "./watchdogs";
import { PROGRAM_TOOL_TIMEOUT_MS, WAKE_CAP_MS, type ProgramWake } from "./wake";

/** MCP server name in the generated config; also the tool-name prefix. */
export const MCP_SERVER_NAME = "wrathbench";

/**
 * The tools as `claude` names them once they arrive over MCP — the grant on
 * `--allowed-tools`, so it must be the same list the MCP server serves. A run
 * without the reference wiki (`wiki: false`) is not granted `search_reference`;
 * absent reads as "the run has it", which is every run by default. A
 * program-loop run (`programTools`) is granted the program's list, `yield`
 * with it when the run serves it: under `-p` a tool served and not granted
 * is denied.
 */
export function mcpToolNames(
  opts: { wikiSearch?: boolean | undefined; fanout?: boolean | undefined; programTools?: ProgramTools | undefined } = {},
): string[] {
  return toolsFor(opts).map((t) => `mcp__${MCP_SERVER_NAME}__${t.name}`);
}

// ------------------------------------------------------------------ billing

/**
 * The CLI's thinking budget. The run's `effort` is the only thing that may set
 * it (`thinkingEnv`), so an operator's shell variable cannot silently become a
 * run dimension nobody recorded — it is not in the child's environment unless
 * the run put it there.
 */
const THINKING_ENV = "MAX_THINKING_TOKENS";

/**
 * The CLI's auto-compaction window. The run's `compactWindow` is the only thing
 * that may set it (`compactEnv`), for the reason `THINKING_ENV` is the run's:
 * an operator's shell value would otherwise become a run dimension nobody
 * recorded. The CLI also reads an `autoCompactWindow` setting, but
 * `CLAUDE_CONFIG_DIR` is the run's own directory, so no settings file sets it,
 * and the env wins over one anyway.
 */
export const COMPACT_WINDOW_ENV = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";

/**
 * The CLI's MCP tool-call timeout, in milliseconds. Set on the program loop
 * only (`programToolEnv`), where a `yield` is held open up to five minutes;
 * every other run sends nothing and keeps the CLI's own default.
 */
export const MCP_TOOL_TIMEOUT_ENV = "MCP_TOOL_TIMEOUT";

/**
 * The child environment: an allowlist, never the runner's own.
 *
 * `cliBaseEnv` (adapter-shared.ts) is the plumbing — PATH, HOME, temp, locale,
 * terminal. On top of it exactly three things, all explicit:
 *
 * - The run's credential: the token in `$<credentialEnv>`, copied onto
 *   `CLAUDE_CODE_OAUTH_TOKEN`, the only name the CLI knows. No other
 *   subscription's token is in the child at all — a run bills the subscription
 *   it was scheduled on and cannot see, let alone spend, another — and no
 *   `ANTHROPIC_*`, Bedrock or Vertex variable either, so the CLI bills the
 *   subscription or refuses; it never falls back to API credits (it reports
 *   `apiKeySource: "ANTHROPIC_API_KEY"` whenever that variable is set).
 * - `CLAUDE_CONFIG_DIR`, the run's own directory, so no user-level settings,
 *   skills, hooks, memory or `apiKeyHelper` are read.
 * - `extra`: the run-controlled knobs (`thinkingEnv`, `compactEnv`) and, in
 *   tests only, the fake CLI's own variables.
 *
 * Everything else the runner holds stays out: the other providers' keys, the
 * module's port secret, the database and derived-store passwords. The CLI runs
 * with `--tools ""` and only our MCP tools, so it has no Bash or Read to dump
 * its environment with — but none of those has any business in the model's own
 * process either way. The MCP bridge it launches needs nothing from here
 * (`CLI_BASE_ENV`), so the MCP config carries no `env` block.
 */
export function childEnv(
  parent: Record<string, string | undefined>,
  o: { configDir: string; credentialEnv?: string; extra?: Record<string, string> },
): Record<string, string> {
  const out = cliBaseEnv(parent);
  const token = parent[o.credentialEnv ?? DEFAULT_CLAUDE_TOKEN_ENV];
  if (token !== undefined && token.length > 0) out[DEFAULT_CLAUDE_TOKEN_ENV] = token;
  out["CLAUDE_CONFIG_DIR"] = o.configDir;
  return { ...out, ...(o.extra ?? {}) };
}

/**
 * Env the CLI needs on the program loop: an MCP tool timeout above the
 * longest `yield` hold (`PROGRAM_TOOL_TIMEOUT_MS`, the same 600 s codex is
 * given). The run's loop is the only thing that sets it, for the reason
 * `THINKING_ENV` is the run's; nothing on the snippet loop.
 */
export function programToolEnv(program: boolean): Record<string, string> {
  return program ? { [MCP_TOOL_TIMEOUT_ENV]: String(PROGRAM_TOOL_TIMEOUT_MS) } : {};
}

// ------------------------------------------------------------- limit detect

const LIMIT_EPOCH = /usage limit reached\|(\d{9,13})/i;
const LIMIT_PATTERNS = [
  /usage limit reached/i,
  /(hit|reached|exceeded) your [^.\n]{0,60}limit/i,
  /limit[^.\n]{0,60}reset(s|ting)?\b/i,
  /rate[_ ]limit[^\n]{0,60}(reset|upgrade)/i,
  /out of (credits|usage)/i,
];

/**
 * Whether the episode's tool-call ceiling has been reached, given how many
 * calls it has made and the ceiling it is under.
 *
 * `cap === null` is "no ceiling" and can never be reached. Extracted because
 * the comparison this replaces was `toolCalls >= cap` with `cap` widened to
 * `number | null`, and JS coerces null to 0 there: `0 >= null` is true, so an
 * uncapped run would have terminated `tool-call-limit` on its very first tool
 * call — the exact opposite of what the null is for. Enforcement is still one
 * branch in `enforceLimits`; this is only the question it asks.
 */
export function toolCallLimitReached(toolCalls: number, cap: number | null): boolean {
  return cap !== null && toolCalls >= cap;
}

/**
 * Subscription usage-window exhaustion, as the CLI reports it — the one place
 * where an exhausted *window* is literally what happened; it is still the same
 * spent-budget condition the API adapter's 402/quota path hits, so it shares
 * the `quota-exhausted` pause reason (see PAUSE_REASONS in config.ts). A spent
 * budget says nothing about the model, so it is a PAUSE: the run resumes when
 * the window does.
 *
 * Only ever called on CLI-originated text: stderr, an unparseable stdout line,
 * or an errored `result`. Never on assistant output — an agent narrating "the
 * daily quest limit resets at midnight" must not pause the run.
 */
export function detectLimit(text: string | undefined | null): { reason: PauseReason; detail: string; resetAt?: number } | null {
  if (text === undefined || text === null) return null;
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  if (!LIMIT_PATTERNS.some((p) => p.test(trimmed))) return null;
  const epoch = LIMIT_EPOCH.exec(trimmed);
  let detail = trimmed.slice(0, 400);
  if (epoch?.[1] !== undefined) {
    const raw = Number(epoch[1]);
    const ms = raw > 1e11 ? raw : raw * 1000;
    detail = `${detail} (resets at ${new Date(ms).toISOString()})`;
    return { reason: "quota-exhausted", detail, resetAt: ms };
  }
  return { reason: "quota-exhausted", detail };
}

/** The window lengths the CLI's `unifiedWindows` keys name, in minutes. */
const CLAUDE_WINDOWS: Readonly<Record<string, number>> = { five_hour: 300, seven_day: 10_080 };

/** The model family a per-model cap's `rateLimitType` names (`seven_day_opus` → `opus`), or undefined for a credential-wide one. */
function claudeFamilyOfType(type: unknown): string | undefined {
  if (typeof type !== "string") return undefined;
  const m = /^seven_day_([a-z]+)$/.exec(type);
  return m !== null && m[1] !== "overage" ? m[1] : undefined;
}

/** A rejected frame's `rateLimitType`, as the window it spent: the per-model weekly caps are weekly windows. */
function claudeWindowOfType(type: unknown): number | undefined {
  if (type === "five_hour") return 300;
  if (typeof type === "string" && type.startsWith("seven_day") && type !== "seven_day_overage_included") return 10_080;
  return undefined;
}

/**
 * The subscription's usage windows off a stream-json `rate_limit_event` (read
 * off 2.1.293's bundle, and the same keys on a 2.1.309 probe: the frame is
 * emitted whenever the status changes or any window's rounded percent or reset
 * does):
 *
 *   {"type":"rate_limit_event","rate_limit_info":{"status":"allowed"|"allowed_warning"|"rejected",
 *     "resetsAt":<epoch s>,"rateLimitType":"five_hour"|"seven_day"|…,"utilization":<0..1>,
 *     "unifiedWindows":{"five_hour":{"utilization":<0..1>,"resetsAt":<epoch s>},"seven_day":{…}}, …}}
 *
 * Kept, per window: the used percent (the CLI's fraction × 100), the window's
 * length and its reset (ms). Never the overage or credit fields the frame also
 * carries, nor the `seven_day_overage_included` window, which is about paid
 * extra usage (operator, 2026-10-16: used percent, window length, reset time
 * only). A `rejected` frame marks the window it names as spent. Undefined when
 * the frame holds no window this can use.
 */
export function claudeRateLimitWindows(info: unknown): UsageWindow[] | undefined {
  if (info === null || typeof info !== "object") return undefined;
  const i = info as Record<string, unknown>;
  const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const byMinutes = new Map<number, UsageWindow>();
  const unified = i["unifiedWindows"];
  if (unified !== null && typeof unified === "object") {
    for (const [key, minutes] of Object.entries(CLAUDE_WINDOWS)) {
      const w = (unified as Record<string, unknown>)[key];
      if (w === null || typeof w !== "object") continue;
      const used = num((w as Record<string, unknown>)["utilization"]);
      const resets = num((w as Record<string, unknown>)["resetsAt"]);
      if (used === undefined) continue;
      byMinutes.set(minutes, { usedPercent: used * 100, windowMinutes: minutes, resetsAt: resets !== undefined ? resets * 1000 : null });
    }
  }
  const named = claudeWindowOfType(i["rateLimitType"]);
  const topResets = num(i["resetsAt"]);
  const family = claudeFamilyOfType(i["rateLimitType"]);
  const scoped: UsageWindow[] = [];
  if (named !== undefined && family !== undefined) {
    // A per-model weekly cap: its own window, binding only that family's
    // launches; the subscription-wide weekly window stays what the frame says of it.
    const topUsed = num(i["utilization"]);
    const usedPercent = i["status"] === "rejected" ? 100 : topUsed !== undefined ? topUsed * 100 : undefined;
    if (usedPercent !== undefined) {
      scoped.push({ usedPercent, windowMinutes: named, resetsAt: topResets !== undefined ? topResets * 1000 : null, family });
    }
  } else if (named !== undefined) {
    const have = byMinutes.get(named);
    const topUsed = num(i["utilization"]);
    const usedPercent = i["status"] === "rejected" ? 100 : topUsed !== undefined ? topUsed * 100 : have?.usedPercent;
    if (usedPercent !== undefined) {
      byMinutes.set(named, {
        usedPercent: Math.max(usedPercent, have?.usedPercent ?? 0),
        windowMinutes: named,
        resetsAt: topResets !== undefined ? topResets * 1000 : (have?.resetsAt ?? null),
      });
    }
  }
  const windows = [...[...byMinutes.entries()].sort(([a], [b]) => a - b).map(([, w]) => w), ...scoped];
  return windows.length > 0 ? windows : undefined;
}

/** A refusal of the run's model alone (`claudeModelRefusal`): what the CLI said of it. */
export interface ClaudeModelRefusal {
  /** The refusal's reset (epoch ms), when its record has one. */
  resetAt?: number;
  /** The window it names by length (`seven_day…` a week, `five_hour` five hours), or null when it names none. */
  windowMinutes: number | null;
  /** The family it names itself (`seven_day_opus`), when it names one; otherwise the run's model's. */
  family?: string;
}

/**
 * Whether a stream-json `assistant` envelope is the CLI's refusal of the
 * model for usage credits: `api_error: "model_requires_usage_credits"` — "the
 * model runs on usage credits for this account, and credits are off or the
 * included allowance is used up", in the CLI's own words — with its
 * `api_error_params.rate_limit_info` record (`rateLimitType` typically
 * `seven_day_overage_included`, `resetsAt` in epoch seconds). The stream spells
 * the fields in snake case and the CLI's transcript in camel case; both are read.
 *
 * It is the typed cause, not the 429's words, that says the refusal is of one
 * model: the credential's other models still run, so the spent window it
 * records binds only the run's family. A `usage_limit_reached` or a plain
 * usage-limit text is the credential's, and is not this. Of the record, only
 * the reset and the window's length are kept (operator, 2026-10-16), never the
 * overage or credit fields.
 */
export function claudeModelRefusal(msg: unknown): ClaudeModelRefusal | undefined {
  if (msg === null || typeof msg !== "object") return undefined;
  const m = msg as Record<string, unknown>;
  if ((m["api_error"] ?? m["apiError"]) !== "model_requires_usage_credits") return undefined;
  const params = m["api_error_params"] ?? m["apiErrorParams"];
  const raw = params !== null && typeof params === "object" ? (params as Record<string, unknown>)["rate_limit_info"] : undefined;
  const info = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const resets = info["resetsAt"];
  const type = info["rateLimitType"];
  const family = claudeFamilyOfType(type);
  return {
    ...(typeof resets === "number" && Number.isFinite(resets) && resets > 0 ? { resetAt: resets * 1000 } : {}),
    windowMinutes: type === "five_hour" ? 300 : typeof type === "string" && type.startsWith("seven_day") ? 10_080 : null,
    ...(family !== undefined ? { family } : {}),
  };
}

/**
 * The family a Claude model id names, as `windowApplies` matches a scoped
 * window against a launch's model: its first word that is neither `claude`
 * nor a vendor prefix (`claude-opus-5-5`, `anthropic/claude-opus-5.5`, `opus`,
 * `opusplan`, `opus[1m]` → `opus`; `claude-3-7-sonnet-…` → `sonnet`). No
 * table of names: an id with no such word is its own family, so the window it
 * spends binds that id and nothing wider.
 */
export function claudeModelFamily(model: string): string {
  const id = model.toLowerCase().replace(/\[1m\]$/, "");
  const word = id.split(/[^a-z]+/).find((w) => w.length > 1 && w !== "claude" && w !== "anthropic");
  if (word === undefined) return id;
  return word.length > "plan".length && word.endsWith("plan") ? word.slice(0, -"plan".length) : word;
}

// ------------------------------------------------------------------- stream

/**
 * stream-json envelopes we act on. Loose: the CLI adds fields freely and an
 * unknown field must never break a run.
 */
const streamMessageSchema = z.looseObject({ type: z.string() });

interface AssistantBlock {
  type?: string;
  text?: string;
  name?: string;
  input?: unknown;
  id?: string;
}

function assistantBlocks(msg: Record<string, unknown>): AssistantBlock[] {
  const message = msg["message"] as { content?: unknown } | undefined;
  const content = message?.content;
  if (!Array.isArray(content)) return [];
  return content as AssistantBlock[];
}

/**
 * The CLI's token accounting, translated into the one shape the rest of the
 * harness reads.
 *
 * Every stream-json `assistant` envelope carries the usage of the API call that
 * produced it (`message.usage`), and the closing `result` envelope carries the
 * session total (`usage`). Anthropic reports `input_tokens` *excluding* what
 * came from or went into the cache, while the OpenAI-compatible `prompt_tokens`
 * the runner normalises to is the whole input with the cached part as a subset.
 * Summing the three keeps that invariant true across drivers, so a viewer can
 * do the same arithmetic either way. `cache_write_tokens` is the one field with
 * no OpenAI-compat counterpart: it is present only when the provider says so,
 * because "unknown" and "zero" must not render alike.
 *
 * An `assistant` envelope's output count is the API's `message_start`
 * snapshot, not what the message ended up producing. The driver replaces it
 * with the finished count off the message's `message_delta` stream event when
 * one arrives (`finalizeClaudeUsage`), and says so with `completion_final`.
 */
export interface ClaudeUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cached_tokens?: number;
  cache_write_tokens?: number;
  /** Present, and true, only where `completion_tokens` is the message's finished count. */
  completion_final?: true;
  /** The message's thinking tokens, part of `completion_tokens`; only beside a finished count that says. */
  reasoning_tokens?: number;
}

export function normalizeClaudeUsage(raw: unknown): ClaudeUsage | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const u = raw as Record<string, unknown>;
  const n = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const input = n(u["input_tokens"]);
  const output = n(u["output_tokens"]);
  const read = n(u["cache_read_input_tokens"]);
  const write = n(u["cache_creation_input_tokens"]);
  if (input === undefined && output === undefined && read === undefined && write === undefined) return undefined;
  const prompt = (input ?? 0) + (read ?? 0) + (write ?? 0);
  const completion = output ?? 0;
  const usage: ClaudeUsage = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
  };
  if (read !== undefined) usage.cached_tokens = read;
  if (write !== undefined) usage.cache_write_tokens = write;
  return usage;
}

/** Usage off an `assistant` envelope, which nests it under `message`. */
function assistantUsage(msg: Record<string, unknown>): ClaudeUsage | undefined {
  const message = msg["message"] as { usage?: unknown } | undefined;
  return normalizeClaudeUsage(message?.usage);
}

/**
 * What a `stream_event` envelope (`--include-partial-messages`) says about a
 * message's finished output, or null when it says nothing.
 *
 * The CLI forwards the API's raw stream events, each wrapped with the message
 * id it belongs to (`api_message_id`). Only `message_delta` matters here: it
 * closes the message and its `usage.output_tokens` is the finished count, where
 * the `assistant` envelopes carry the `message_start` snapshot (on the 2.1.321
 * probe, 16 there against 52 here, and the deltas of a turn sum exactly to its
 * `result`). `message_start` is read for its id only, the fallback where a
 * delta's wrapper carries none. Every other event is token-by-token content
 * the `assistant` envelopes repeat whole.
 */
export type ClaudeStreamEvent =
  | { kind: "start"; id: string }
  | { kind: "delta"; id: string | undefined; usage: Record<string, unknown> };

export function claudeStreamEvent(msg: Record<string, unknown>): ClaudeStreamEvent | null {
  const event = msg["event"];
  if (event === null || typeof event !== "object") return null;
  const e = event as Record<string, unknown>;
  const wrapped = typeof msg["api_message_id"] === "string" ? msg["api_message_id"] : undefined;
  if (e["type"] === "message_start") {
    const id = (e["message"] as { id?: unknown } | undefined)?.id;
    const own = typeof id === "string" ? id : wrapped;
    return own === undefined ? null : { kind: "start", id: own };
  }
  if (e["type"] !== "message_delta") return null;
  const usage = e["usage"];
  if (usage === null || typeof usage !== "object") return null;
  const out = (usage as Record<string, unknown>)["output_tokens"];
  if (typeof out !== "number" || !Number.isFinite(out)) return null;
  return { kind: "delta", id: wrapped, usage: usage as Record<string, unknown> };
}

/**
 * A message's usage with its output side replaced by the finished count off
 * its `message_delta` (`claudeStreamEvent`). The input side stays the
 * envelope's, which is already the finished count; where the envelope carried
 * no usage at all, the delta's own is normalised instead. Thinking tokens ride
 * along where the delta reports them.
 */
export function finalizeClaudeUsage(base: ClaudeUsage | undefined, delta: Record<string, unknown>): ClaudeUsage | undefined {
  const from = base ?? normalizeClaudeUsage(delta);
  if (from === undefined) return undefined;
  const completion = delta["output_tokens"] as number;
  const usage: ClaudeUsage = {
    ...from,
    completion_tokens: completion,
    total_tokens: from.prompt_tokens + completion,
    completion_final: true,
  };
  const details = delta["output_tokens_details"];
  const thinking = details !== null && typeof details === "object" ? (details as Record<string, unknown>)["thinking_tokens"] : undefined;
  if (typeof thinking === "number" && Number.isFinite(thinking)) usage.reasoning_tokens = thinking;
  return usage;
}

/**
 * What a stream-json envelope says of the model, for its silences
 * (`model-silence.ts`): an `assistant` envelope or any stream event but the
 * API's keep-alive `ping` is the model's output (the CLI streams every token),
 * the `result` the turn's end, a `compact_boundary` the CLI's own compaction
 * ending, and a `system` envelope of subtype `api_retry` a retry counted on
 * the open silence (that subtype is assumed from the CLI's documentation; no
 * recorded run has carried one). Every other `system`
 * envelope, `rate_limit_event`, the `user` echo of a tool result and the
 * driver's own wake marker are nothing of the model's.
 */
export function claudeSilenceEvent(msg: Record<string, unknown>): SilenceEnd | "retry" | null {
  switch (msg["type"]) {
    case "assistant":
      return { kind: "output", name: "assistant" };
    case "stream_event": {
      const type = (msg["event"] as { type?: unknown } | null | undefined)?.type;
      if (type === "ping") return null;
      return { kind: "output", name: typeof type === "string" ? type : "stream_event" };
    }
    case "result":
      return { kind: "turn_end", name: "result" };
    case "system":
      // A compaction is the CLI's own work, quiet until its boundary: that ends the silence it was, by name.
      if (msg["subtype"] === "compact_boundary") return { kind: "cli", name: "compact_boundary" };
      return msg["subtype"] === "api_retry" ? "retry" : null;
    default:
      return null;
  }
}

/** The envelope type `wakeReader` pushes; not a CLI message, and acted on nowhere. */
const WAKE_TYPE = "__wrathbench_wake";

// -------------------------------------------------------------------- flags

export interface ClaudeArgsOptions {
  mcpConfigPath: string;
  model?: string | undefined;
  /** `--effort` level, when the run declares one. `none` is env, not a flag. */
  effort?: string | undefined;
  /** Defaults to the claude-code render of the fixed prompt, never the fixed loop's. */
  systemPrompt?: string;
  /** Whether this run has `search_reference` (`config.wiki`); absent is true. */
  wikiSearch?: boolean | undefined;
  /** A fan-out run (`config.fanout`): grant the fan-out tool list. */
  fanout?: boolean | undefined;
  /** A program-loop run (`programPromptOf`): grant the program's tool list. */
  programTools?: ProgramTools | undefined;
  /**
   * The names to grant, as the run's MCP server lists them (`toolsFor` over
   * its tool context). Given, it is the grant and the three options above
   * are not read: the grant cannot drift from what the server serves.
   */
  grant?: readonly string[] | undefined;
}

/**
 * The effort level that means "no extended thinking".
 *
 * The CLI has no `--effort none`; it reads a thinking budget from
 * `MAX_THINKING_TOKENS`, and zero turns the feature off. Keeping this inside
 * the effort dimension rather than adding a flag of its own is what makes
 * `sonnet at none` one more row of the same (model, effort) matrix, comparable
 * to `sonnet at low` — nothing new is recorded, the run config already says it.
 */
export const NO_THINKING = "none";

/** Env the CLI needs for an effort level, where a level is not a flag. */
export function thinkingEnv(effort: string | undefined): Record<string, string> {
  return effort === NO_THINKING ? { [THINKING_ENV]: "0" } : {};
}

/**
 * Env the CLI needs for the run's compaction window (`RunConfig.compactWindow`,
 * already canonical). There is no flag for it in 2.1.293, only the env var;
 * absent is the CLI's own `auto` and sends nothing. With `--debug` the CLI logs
 * the window it applies as `autocompact: … effectiveWindow=…` (`auto` gave
 * 980000 for Claude Haiku 5.5, `100k` gave 80000, compacting ~13K below that).
 * A CLI before 2.1.304 read any `<n>k` here as 100k: 2.1.293 gave 80000 for
 * both `200k` and `300k`, where 2.1.309 gives 180000 and 280000.
 */
export function compactEnv(window: string | undefined): Record<string, string> {
  if (window === undefined) return {};
  // The integer token count, never the canonical `<n>k`: CLIs before 2.1.304
  // read any `<n>k` as 100k (2.1.293 logged effectiveWindow=80000 for both
  // `200k` and `300k`, and 180000 for `200000`), and the integer reads as
  // written on every version. The run's recorded spelling stays `<n>k`.
  const tokens = compactWindowTokens(window);
  if (tokens === undefined) throw new Error(`compactWindow ${JSON.stringify(window)} is not canonical (<n>k or <n>M)`);
  return { [COMPACT_WINDOW_ENV]: String(tokens) };
}

/**
 * The CLI's compaction marker, reduced to the harness's own record.
 *
 * stream-json emits a `system` envelope with `subtype: "compact_boundary"` each
 * time the CLI summarises its history, carrying `compact_metadata` —
 * `trigger` (`auto` | `manual`), `pre_tokens`, and when known `post_tokens` and
 * `duration_ms` (recorded by 2.1.239 runs; the same mapping is in the 2.1.293
 * binary, where the last two are optional, and a 2.1.309 compaction carries all
 * four beside new fields this does not keep). The raw envelope is already on the trajectory as
 * `claude_system`; this is the same fact as a `harness` record of kind
 * `compaction` (`cli-compaction.ts`, the shape both CLI drivers write), so a
 * reader can find every compaction of a run without knowing the CLI's
 * vocabulary. The driver adds when it saw the boundary (`at`) and the summary
 * the CLI wrote (`summary`, from its transcript) before appending it; nothing
 * about it reaches the model. Missing numbers read as null rather than zero.
 * Null when the envelope is not a compaction.
 */
export function compactionRecord(turn: number, msg: Record<string, unknown>): CompactionRecord | null {
  if (msg["type"] !== "system" || msg["subtype"] !== "compact_boundary") return null;
  const raw = msg["compact_metadata"];
  const meta = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const n = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    t: "harness",
    kind: "compaction",
    turn,
    trigger: typeof meta["trigger"] === "string" ? meta["trigger"] : null,
    preTokens: n(meta["pre_tokens"]),
    postTokens: n(meta["post_tokens"]),
    durationMs: n(meta["duration_ms"]),
  };
}

/**
 * The exact flag set, in one place so the README and the tests can assert it.
 * Every flag here exists in claude 2.1.238 (`claude -p --help`) except
 * `--include-partial-messages`, verified on the pinned 2.1.354; nothing is
 * invented. Notably absent: `--max-turns` (not in this CLI version — driver
 * turns are bounded by `maxTurns` in the runner instead) and
 * `--permission-mode` (`--allowed-tools` grants exactly the tools our server
 * serves, which is the narrower grant).
 */
export function claudeArgs(o: ClaudeArgsOptions): string[] {
  return [
    "-p",
    // required by this CLI: -p + stream-json output demands --verbose
    "--verbose",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    // The API's raw stream events as `stream_event` envelopes: each message's
    // `message_delta` carries its finished output count, which the `assistant`
    // envelopes do not (they carry the `message_start` snapshot). Read for that
    // one figure and never recorded; nothing about what the model sees changes.
    "--include-partial-messages",
    "--system-prompt",
    o.systemPrompt ?? CLAUDE_CODE_SYSTEM_PROMPT,
    "--mcp-config",
    o.mcpConfigPath,
    "--strict-mcp-config",
    // "" disables the entire built-in tool set; only MCP tools remain
    "--tools",
    "",
    ...(o.model !== undefined ? ["--model", o.model] : []),
    // `--effort <low|medium|high|xhigh|max>` in 2.1.238. Only when the run
    // declares one: absent means the CLI's own default, which is not the same
    // as any named level. `none` is not one of the CLI's levels — it is
    // extended thinking off, which the CLI takes as `MAX_THINKING_TOKENS=0` in
    // its environment (`thinkingEnv`), so the flag stays off the line.
    ...(o.effort !== undefined && o.effort !== NO_THINKING ? ["--effort", o.effort] : []),
    // variadic, therefore last
    "--allowed-tools",
    ...(o.grant !== undefined
      ? o.grant.map((name) => `mcp__${MCP_SERVER_NAME}__${name}`)
      : mcpToolNames({
          wikiSearch: o.wikiSearch,
          ...(o.fanout === true ? { fanout: true } : {}),
          ...(o.programTools !== undefined ? { programTools: o.programTools } : {}),
        })),
  ];
}

// ------------------------------------------------------------------ episode

export interface ClaudeEpisodeOptions {
  config: RunConfig & { runId: string; token: string };
  runDir: string;
  sandbox: SandboxHost;
  scratchpad: Scratchpad;
  /** The run's append-only episodic log (`log_status` / `read_log`). */
  episodic: EpisodicLog;
  wiki?: Database | undefined;
  trajectory: Trajectory;
  watchdogs: Watchdogs;
  initialNotices?: HarnessNotice[];
  /** Turns this run recorded before this process; see `LoopOptions.turnOffset`. */
  turnOffset?: number;
  /** Executable to run. Tests point this at a scripted fake. */
  claudeBin?: string;
  /** Parent environment to derive the child environment from. */
  env?: Record<string, string | undefined>;
  /** Extra child env. Test hook only — never set from the CLI. */
  extraEnv?: Record<string, string>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** How often watchdogs are evaluated and the world sampled while a turn is in flight. */
  watchdogTickMs?: number;
  /** Grace between SIGTERM and SIGKILL when tearing the CLI down. */
  killGraceMs?: number;
  /**
   * Grace given to the CLI to close its turn with a `result` envelope after a
   * watchdog or the tool-call ceiling ended the episode mid-turn. Tool calls
   * are refused throughout; see the header. 0 restores the old immediate kill.
   */
  windDownGraceMs?: number;
  /**
   * Aborting ends the episode as `manual` — the runner's own SIGINT/SIGTERM
   * handler, so an externally killed run still finalises its termination
   * record instead of leaving the trajectory open.
   */
  signal?: AbortSignal;
  /** See `ContextBuilderOptions.onObservationStalled` (loop.ts). */
  onObservationStalled?: ObservationStallHook | undefined;
  /**
   * The program loop's waking (`wake.ts`), on a `loop: "program"` run: the
   * pause after each turn becomes a sleep until a wake, and `yield` sleeps
   * inside the turn.
   */
  programWake?: ProgramWake | undefined;
  /** A model silence's threshold (`MODEL_SILENCE_MS`). Test hook only. */
  silenceMs?: number;
}

/**
 * How long the CLI is given to close its turn after the harness has ended the
 * episode under it. Long because the point is to get the `result` envelope
 * that carries the only true output/cost figures the driver ever sees: the
 * model has to notice a refused tool call, stop, and let the API return. Not
 * the 5s SIGTERM→SIGKILL grace, which is about a process that will not die;
 * this is about a measurement that has not arrived. Nothing in it is playtime
 * and nothing in it can be scored.
 */
export const DEFAULT_WIND_DOWN_GRACE_MS = 90_000;

/**
 * A wind-down in progress: the episode is over and recorded, the CLI has NOT
 * been signalled, and the driver is reading its stream until the deadline in
 * the hope of a closing `result`.
 */
interface WindDown {
  /** Wall clock (real, not the injected `now`) at which the grace runs out. */
  deadline: number;
  since: number;
  /** The termination already on record; unchanged by anything that follows. */
  reason: TerminationReason;
}

export async function runClaudeEpisode(o: ClaudeEpisodeOptions): Promise<LoopOutcome> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const { config, trajectory, watchdogs } = o;
  const runId = config.runId;
  const windDownGraceMs = o.windDownGraceMs ?? DEFAULT_WIND_DOWN_GRACE_MS;

  /**
   * The single end-of-episode seam.
   *
   * A watchdog, the tool-call ceiling or a signal can fire while the CLI is
   * deep inside its own tool loop, so ending cannot wait for the turn to come
   * back. The termination record is written FIRST and exactly once, then the
   * CLI is torn down; everything that unwinds afterwards reports the reason
   * already recorded.
   */
  let ended: { reason: TerminationReason; detail?: string } | null = null;
  /**
   * The pause twin of `ended`: the supervisor is stopping and the run is to
   * be suspended, not judged. Recorded once, then the CLI is torn down the
   * same way; the CLI's own conversation is not reattached on resume (the
   * run is restarted with a fresh CLI session and stamped `resumedFresh`).
   */
  let pausedAs: { reason: PauseReason; detail: string } | null = null;
  let killClaude: () => void = () => undefined;
  /**
   * Wake the turn's read loop when nothing is arriving on the CLI's stream.
   * A wind-down starts from a timer or a socket callback while the loop is
   * parked on `queue.next()`, and a CLI that is looping on tool calls without
   * emitting envelopes would park it there past the deadline. Assigned once
   * the queue exists, like `killClaude`.
   */
  let wakeReader: () => void = () => undefined;
  /** Whether the CLI's own `init` word has already been promoted onto the run. */
  let promotedResolved = false;
  /** Whether the driver is inside a turn's read loop, i.e. can observe a `result`. */
  let turnInFlight = false;
  /**
   * The wind-down, when one is running: the deadline the read loop races and
   * the reason it is winding down for. Non-null means the episode is over, the
   * CLI has NOT been signalled, and every tool call is being refused.
   */
  let windDown: WindDown | null = null;
  /*
   * The verdict's row write. `endEpisode` and `pauseEpisode` are called from
   * stream callbacks that cannot wait, and the write's first attempt is
   * synchronous; one that met a lock retries in the background
   * (`Trajectory.write`). Kept here, with a handler so it is never an
   * unhandled rejection, and awaited by `finish`: a verdict whose row write
   * gave up throws out of the episode exactly as a synchronous failure did.
   */
  let rowWrite: Promise<unknown> = Promise.resolve();
  const noteRowWrite = (p: Promise<unknown>): void => {
    p.catch(() => undefined);
    rowWrite = p;
  };
  const endEpisode = (
    reason: TerminationReason,
    detail?: string,
    record?: Record<string, unknown> & { t: string },
    opts?: { windDown?: boolean },
  ): void => {
    if (ended !== null) return;
    ended = { reason, detail };
    if (record !== undefined) trajectory.append(record);
    noteRowWrite(trajectory.setTermination(runId, reason, detail));
    // The termination is on record either way. What differs is whether the CLI
    // is killed now or given a bounded chance to close its turn — see the
    // header. Only the harness's own limits wind down, and only mid-turn:
    // between turns nobody is reading the stream, and a signalled stop is the
    // operator asking for the process to go.
    if (opts?.windDown === true && turnInFlight && windDownGraceMs > 0) {
      // A real clock, deliberately: this is a bounded wait on another process,
      // not episode pacing, and the injected `now` is a test's fake clock.
      const since = Date.now();
      windDown = { deadline: since + windDownGraceMs, since, reason };
      wakeReader();
      return;
    }
    killClaude();
  };
  const pauseEpisode = (reason: PauseReason, detail: string): void => {
    if (ended !== null || pausedAs !== null) return;
    pausedAs = { reason, detail };
    noteRowWrite(trajectory.setPause(runId, reason, detail, watchdogs.elapsedMs()));
    killClaude();
  };
  /** Whether an end or a pause is already on record. */
  const done = (): boolean => ended !== null || pausedAs !== null;
  const finish = async (): Promise<LoopOutcome> => {
    await rowWrite;
    const e = ended as { reason: TerminationReason; detail?: string } | null;
    const p = pausedAs as { reason: PauseReason; detail: string } | null;
    if (e === null && p !== null) return { kind: "paused", reason: p.reason, detail: p.detail };
    if (e === null) return { kind: "terminated", reason: "harness-error", detail: "ended without a reason" };
    return e.detail === undefined
      ? { kind: "terminated", reason: e.reason }
      : { kind: "terminated", reason: e.reason, detail: e.detail };
  };

  const terminate = async (reason: TerminationReason, detail?: string): Promise<LoopOutcome> => {
    if (done()) return finish();
    endEpisode(reason, detail);
    return finish();
  };
  /** `notBefore`: a usage window's reset, which the supervisor waits for (`subscription-usage.ts`). */
  const pause = async (reason: PauseReason, detail: string, notBefore?: number): Promise<LoopOutcome> => {
    if (done()) return finish(); // a recorded termination (or pause) wins over a late pause
    await trajectory.setPause(runId, reason, detail, watchdogs.elapsedMs(), notBefore);
    return notBefore !== undefined ? { kind: "paused", reason, detail, notBefore } : { kind: "paused", reason, detail };
  };

  const builder = new ContextBuilder({
    config,
    sandbox: o.sandbox,
    scratchpad: o.scratchpad,
    trajectory,
    watchdogs,
    ...(o.now !== undefined ? { now: o.now } : {}),
    onObservationStalled: o.onObservationStalled,
    ...(o.programWake !== undefined ? { onSample: (snap) => o.programWake!.onSample(snap) } : {}),
  });

  /*
   * The program loop (`loop: "program"`), mapped onto the CLI as codex maps
   * it (adapter-codex.ts). The CLI keeps one session and closes a turn only
   * when the model replies with no tool call, which on this driver may be
   * hours apart: so `yield`, held open on the MCP call under a raised tool
   * timeout (`programToolEnv`), is the usual sleep, its result the wake
   * block; and a turn that does close sleeps until a wake, whose block opens
   * the next turn's message. Either sleep ends on a stop request or a
   * watchdog verdict too, and time asleep is not idle.
   */
  const programPrompt = programPromptOf(config);
  const program = programPrompt !== undefined ? o.sandbox.program : undefined;
  const programWake = o.programWake;
  if (programPrompt !== undefined && (program === undefined || programWake === undefined)) {
    throw new Error('loop: "program" needs a sandbox that hosts a program and the run\'s wake (run.ts)');
  }
  /** The last turn-end wake's block, for the next turn's message only. */
  let currentWake: string | undefined;
  /**
   * What the session holds of the scratchpad, on the program loop
   * (`threadContextOf`): a turn's message sends the pad whole only when the
   * session does not hold it as it stands. A compaction, or a session the
   * CLI names that is not the one before, resets it. Undefined on the
   * snippet loop, whose every message carries the whole pad as it always has.
   */
  const thread = threadContextOf(config) ? new ThreadContext() : undefined;
  /** The CLI's session, as its envelopes name it: a new one holds nothing of ours. */
  let sessionId: string | undefined;
  const noteSession = (id: unknown): void => {
    if (typeof id !== "string" || id.length === 0) return;
    if (sessionId !== undefined && sessionId !== id) {
      thread?.reset();
      program?.forgetShown();
      programWake?.forgetShown();
    }
    sessionId = id;
  };
  const sleepFor = (via: "turn-end" | "yield", capMs: number) => {
    watchdogs.noteWakeAnswered();
    return programWake!.sleep(program!, {
      via,
      turn,
      capMs,
      floorMs: config.stepIntervalMs,
      stopped: () => done() || watchdogs.check() !== null,
      queuedNotices: () => pendingNotices.length,
      idle: watchdogs,
      // A turn's message carries the HUD; a yield's result is the block alone.
      hud: via === "turn-end",
      // A yield result and a turn's message alike stay in the session.
      kept: true,
    });
  };
  /** Restarts the program was blamed for count toward snippet-runaway as a snippet's do; read on every sample, since one turn can run for hours. */
  const noteBlamedRestarts = (): void => {
    if (programWake !== undefined) for (let k = programWake.takeBlamedRestarts(); k > 0; k--) watchdogs.noteSandboxRestart();
  };

  // ---- MCP over loopback TCP, dispatching into the one live sandbox
  const toolCtx: ToolContext = {
    sandbox: o.sandbox,
    // The session record's side of every tool call; absent on a sandbox that keeps none.
    ...(o.sandbox.callRecord !== undefined ? { record: o.sandbox.callRecord } : {}),
    scratchpad: o.scratchpad,
    wiki: o.wiki,
    wikiCoords: config.wikiCoords,
    wikiSearch: config.wiki,
    sessionLive: () => builder.sessionLive,
    reflect: builder.reflect,
    episodic: o.episodic,
    turn: () => builder.currentTurn,
    secrets: trajectory,
    // The registry's switch (`DriverEntry.snippetDelta`): what changed since
    // the previous snippet rides each snippet result on a driver that has it.
    snippetDelta: entryOf(config.driver).snippetDelta,
    onEpisodicEntry: (entry) => trajectory.append({ t: "episodic", ...entry }),
    ...(program !== undefined && programWake !== undefined
      ? {
          program,
          onRoutinesShown: () => programWake.routinesShown(program.routines()),
          // What a result carries of the routines' refusals, and of a death, is delivered (`ProgramWake.hintsDelivered`).
          onHintsDelivered: (hints) => programWake.hintsDelivered(hints),
          // A probe arm (`RunConfig.wakeOnResult`): a wake raised while the model is awake rides its next tool result.
          ...(config.wakeOnResult === true ? { resultWake: programWake.resultWakeOf(program, () => turn, () => pendingNotices, () => o.sandbox.drainNotices()) } : {}),
          ...(programPrompt?.yield === true
            ? {
                // The block is this call's result, in the session: the next turn's message does not repeat it.
                // No orphan to end here, as codex has (`adapter-codex.ts`): the CLI waits for every call before its
                // `result`, the driver never interrupts a turn, and a CLI that exits mid-turn ends or pauses the episode.
                yieldWake: async (seconds: number): Promise<string> => {
                  const woke = await sleepFor("yield", Math.min(WAKE_CAP_MS, Math.round(seconds * 1000)));
                  currentWake = undefined;
                  // The notices queued for the next message go with it, and that message does not repeat them.
                  return programWake.yieldAnswer(woke.block, pendingNotices, () => o.sandbox.drainNotices());
                },
              }
            : {}),
        }
      : {}),
  };
  /** The run's turn: this episode's count from the offset, so every record continues the run's numbering (`LoopOptions.turnOffset`). */
  const turnOffset = o.turnOffset ?? 0;
  let turn = turnOffset;
  let restartsBefore = 0;
  let toolCalls = 0;

  /**
   * Evaluated at every tool dispatch, which for this driver is the only place
   * control reliably passes back to the runner: one driver turn was observed
   * running 168 tool calls over 40 minutes, so a check that only happens
   * between turns is not a control at all.
   */
  const enforceLimits = (): boolean => {
    if (done()) return false;
    const verdict = watchdogs.check();
    if (verdict !== null) {
      endEpisode(verdict.reason, verdict.detail, { t: "watchdog", ...verdict }, { windDown: true });
      return false;
    }
    if (toolCallLimitReached(toolCalls, config.maxToolCallsPerEpisode)) {
      // Non-null by construction: the predicate is false for a null ceiling,
      // so reaching here means there was a number to reach.
      const cap = config.maxToolCallsPerEpisode!;
      endEpisode(
        "tool-call-limit",
        `${toolCalls} tool calls (cap ${cap})`,
        { t: "limit", kind: "tool-call-limit", toolCalls, cap },
        { windDown: true },
      );
      return false;
    }
    return true;
  };

  /** The model's silences past `MODEL_SILENCE_MS` (`model-silence.ts`): an operator record, nothing of it reaches the model. */
  const silence = new ModelSilence({ append: (r) => trajectory.append(r), ...(o.silenceMs !== undefined ? { thresholdMs: o.silenceMs } : {}) });

  const server = new McpServer(toolCtx, {
    onToolCall: (name, args, result, dispatchTs) => {
      const short = name.replace(`mcp__${MCP_SERVER_NAME}__`, "");
      // The model's own pad tools leave a pad the session holds (`PadSeen`).
      if (thread !== undefined && result.isError !== true) {
        const a = args as { content?: unknown; old?: unknown; new?: unknown; replaceAll?: unknown };
        if (short === "write_scratchpad" && typeof a.content === "string") thread.pad.wrote(a.content, o.scratchpad.read());
        else if (short === "edit_scratchpad" && typeof a.old === "string" && typeof a.new === "string") thread.pad.edited(a.old, a.new, a.replaceAll === true, o.scratchpad.read());
      }
      // `turn` is the driver turn and this driver legitimately runs one long
      // turn (the CLI owns the inner loop), so it is nearly always 1 here —
      // `call` is the monotonic tool-call index that turn-style analysis of
      // this driver should key on instead. These records are appended after
      // the call ran, so `dispatchTs` is when it started, not their `ts`.
      trajectory.append({ t: "tool_call", turn, call: toolCalls, name: short, args, dispatchTs });
      if (short === "run_snippet") {
        trajectory.append({ t: "snippet", turn, call: toolCalls, code: (args as { code?: string }).code ?? "" });
      }
      trajectory.append({
        t: short === "run_snippet" ? "snippet_result" : "tool_result",
        turn,
        call: toolCalls,
        name: short,
        isError: result.isError ?? false,
        text: result.text,
        // Same marker the fixed loop writes; see loop.ts. The trim notice has
        // no counterpart here on purpose — this driver runs no message window.
        ...(short === "reflect" ? { reflect: true } : {}),
      });
      if (short === "run_snippet") {
        if (o.sandbox.totalRestarts > restartsBefore) watchdogs.noteSandboxRestart();
        else if (result.isError !== true) watchdogs.noteSnippetSuccess();
      }
    },
  });

  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, data) {
        const text = new TextDecoder().decode(data);
        const conn = socket.data as { buf: string; chain: Promise<void> };
        conn.buf += text;
        let idx: number;
        while ((idx = conn.buf.indexOf("\n")) >= 0) {
          const line = conn.buf.slice(0, idx);
          conn.buf = conn.buf.slice(idx + 1);
          if (line.trim().length === 0) continue;
          // Serialised: one sandbox, one snippet at a time.
          conn.chain = conn.chain.then(async () => {
            let method: string | undefined;
            let id: unknown;
            let tool = "?";
            try {
              const m = JSON.parse(line) as { method?: string; id?: unknown; params?: { name?: unknown } };
              method = m.method;
              id = m.id;
              if (typeof m.params?.name === "string") tool = m.params.name.replace(`mcp__${MCP_SERVER_NAME}__`, "");
            } catch {
              // handleLine answers with a parse error
            }
            if (method === "tools/call") {
              if (!enforceLimits()) {
                // The model acted, though nothing ran.
                silence.heard({ kind: "tool_call", name: tool });
                // Refuse rather than run: the episode is over, nothing here
                // reaches the game, and a refused call is honest about why.
                //
                // The text is the mechanism, not decoration. While the driver
                // is winding down (see the header) this is the only thing that
                // tells the model to stop, and whether the closing `result`
                // arrives in seconds or never turns on it — so it is final and
                // imperative. It stays an MCP result with `isError`, never a
                // JSON-RPC error, which the CLI could read as the transport
                // failing rather than as something to tell the model.
                if (id !== undefined) {
                  // A pause is not an ending — the run resumes — so it keeps
                  // the plain sentence it always had.
                  const why =
                    pausedAs !== null && ended === null
                      ? `run paused by the harness: ${pausedAs.reason}. This call was not executed.`
                      : `run terminated by the harness: ${ended?.reason ?? "?"}. The episode is over: this call was not executed, no further tool call will be, and nothing more can be scored. Stop calling tools and end your turn now.`;
                  socket.write(
                    `${JSON.stringify({
                      jsonrpc: "2.0",
                      id,
                      result: {
                        content: [
                          {
                            type: "text",
                            text: why,
                          },
                        ],
                        isError: true,
                      },
                    })}\n`,
                  );
                }
                return;
              }
              toolCalls++;
              // Acting, at dispatch: a `yield` counts before the sleep it starts (`Watchdogs.noteToolCall`).
              watchdogs.noteToolCall();
              // A tool call IS model output. Without this the `idle` watchdog
              // would fire mid-turn on a model that is demonstrably working:
              // assistant text can be minutes apart while tool calls stream.
              watchdogs.noteModelOutput();
              silence.toolStarted(tool, toolCalls);
            }
            restartsBefore = o.sandbox.totalRestarts;
            try {
              const response = await server.handleLine(line);
              if (response !== null) socket.write(`${response}\n`);
            } finally {
              if (method === "tools/call") silence.toolEnded(tool);
            }
            // A snippet can burn minutes; re-check before the next one arrives.
            if (method === "tools/call") enforceLimits();
          });
        }
      },
      open(socket) {
        socket.data = { buf: "", chain: Promise.resolve() };
      },
    },
    data: { buf: "", chain: Promise.resolve() },
  });

  // ---- files the CLI needs, all inside the run directory
  // Absolute: the CLI runs from a scratch temp cwd, so every path handed to it
  // must not be relative to the repo.
  const configDir = resolve(o.runDir, "claude-config");
  mkdirSync(configDir, { recursive: true });
  const mcpConfigPath = resolve(o.runDir, "claude-mcp.json");
  const bridgePath = MCP_BRIDGE_PATH;
  writeFileSync(
    mcpConfigPath,
    `${JSON.stringify(
      {
        mcpServers: {
          [MCP_SERVER_NAME]: {
            command: process.execPath,
            args: [bridgePath, String(listener.port)],
          },
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  // A cwd outside the repo: `claude` walks parents for CLAUDE.md, and the run
  // directory lives under a checkout that has one.
  const cwd = mkdtempSync(join(tmpdir(), "wrathbench-claude-"));
  // The claude-code render: same prompt, except the sentence about older
  // conversation, which on this harness must describe the CLI's regime and not
  // the fixed loop's trim (`contextSentence`).
  const systemPrompt = buildSystemPrompt(steeringOf(config), config.episode, harnessOf("claude-code"), config.wiki, config.watchdogs.episodeMs, programPrompt);
  const args = claudeArgs({
    mcpConfigPath,
    systemPrompt,
    model: config.model,
    wikiSearch: config.wiki,
    // Granted exactly what the run's MCP server lists (`McpServer` lists
    // `toolsFor(toolCtx)`): the fan-out list on a fan-out run, the program's
    // on a program-loop run, and whatever the two make together.
    grant: toolsFor({ ...toolCtx, ...(config.fanout !== undefined ? { fanout: true } : {}) }).map((t) => t.name),
    ...(config.effort !== undefined ? { effort: config.effort } : {}),
  });
  const thinking = thinkingEnv(config.effort);
  const toolTimeout = programToolEnv(programPrompt !== undefined);
  const extra = { ...thinking, ...compactEnv(config.compactWindow), ...toolTimeout, ...(o.extraEnv ?? {}) };
  const env = childEnv(o.env ?? process.env, {
    configDir,
    // The run's credential (`RunConfig.credentialEnv`): the CLI only ever sees
    // the token, under the one name it knows.
    ...(config.credentialEnv !== undefined ? { credentialEnv: config.credentialEnv } : {}),
    ...(Object.keys(extra).length > 0 ? { extra } : {}),
  });

  /**
   * The credential's usage windows, off the CLI's `rate_limit_event` frames,
   * recorded on change; and its two thresholds (`subscription-usage.ts`). Only
   * the freeplay one is the driver's to act on: a scored run is never paused
   * by the budget, which holds the next launch instead.
   */
  const thresholds = thresholdsOf(config.usageMaxPct);
  const usage = new SubscriptionUsageTracker(usageKeyOf(config, DEFAULT_CLAUDE_TOKEN_ENV)!, (u) => trajectory.recordSubscriptionUsage(u, turn));
  // The credential's newest reading from before this run (`SubscriptionUsageTracker.seed`).
  usage.seed(newestCredentialUsage(config.runsDir, usage.credential, launchContextOf(process.env)?.subscriptionUsage));
  /**
   * A spent quota's pause, waiting for its window's reset when one is known.
   * When this turn's API error said the refusal was of the run's model alone
   * (`claudeModelRefusal`), the spent window is that family's, with the
   * refusal's own reset, and the credential's other families stay open.
   */
  const quotaPause = (l: { reason: PauseReason; detail: string; resetAt?: number }): Promise<LoopOutcome> => {
    const model = cliModel ?? config.model;
    const refusal = modelRefusal;
    const family = refusal === undefined ? undefined : (refusal.family ?? (model !== undefined ? claudeModelFamily(model) : undefined));
    // A model refusal with no model to scope it to records nothing: never the credential's window.
    const scoped = refusal === undefined || family !== undefined;
    const scope = refusal !== undefined && family !== undefined ? { family, windowMinutes: refusal.windowMinutes } : undefined;
    const notBefore = l.reason === "quota-exhausted" && scoped ? usage.quotaReset(Date.now(), refusal?.resetAt ?? l.resetAt, model, scope) : undefined;
    return notBefore !== undefined
      ? pause(l.reason, `${l.detail} (usage window resets ${new Date(notBefore).toISOString()})`, notBefore)
      : pause(l.reason, l.detail);
  };

  trajectory.append({
    t: "driver",
    driver: "claude-code",
    harness: harnessOf("claude-code"),
    bin: o.claudeBin ?? "claude",
    args,
    cwd,
    configDir,
    mcpConfigPath,
    mcpPort: listener.port,
    systemPromptChars: systemPrompt.length,
    ...(config.objective !== undefined ? { objective: config.objective } : {}),
    // The one dimension that travels in env rather than `args`.
    ...(config.compactWindow !== undefined ? { compactWindow: config.compactWindow } : {}),
    // The program loop's raised MCP tool timeout, also env only.
    ...(toolTimeout[MCP_TOOL_TIMEOUT_ENV] !== undefined ? { mcpToolTimeoutMs: Number(toolTimeout[MCP_TOOL_TIMEOUT_ENV]) } : {}),
  });

  /**
   * `detached` puts the CLI in its own process group, so a signal sent to
   * -pid reaches the CLI *and* everything it spawned — notably the MCP bridge
   * (`bun wrath-mcp/mcp/src/bridge.ts`), which the CLI starts itself and which would
   * otherwise be reparented to init and survive. Observed twice: an orphaned
   * `claude -p` outliving its runner, and one from the day before still
   * burning CPU 23 hours later.
   */
  const proc = Bun.spawn({
    cmd: [o.claudeBin ?? "claude", ...args],
    cwd,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });

  /**
   * Last net, for the paths that never unwind: an uncaught throw, process.exit
   * from elsewhere in the runner. Registered before the first await for that
   * reason, and removed in shutdown() once the child is reaped — the closure
   * holds a pid, and a reaped pid can be recycled onto someone else's group.
   */
  const onProcessExit = (): void => {
    signalGroup(proc, "SIGKILL");
  };
  process.on("exit", onProcessExit);

  // SIGTERM first so the CLI can flush its session, SIGKILL if it will not go.
  let sigkillTimer: ReturnType<typeof setTimeout> | undefined;
  killClaude = (): void => {
    signalGroup(proc, "SIGTERM");
    sigkillTimer = setTimeout(() => {
      signalGroup(proc, "SIGKILL");
    }, o.killGraceMs ?? 5_000);
    sigkillTimer.unref?.();
  };

  // An externally killed runner must still finalise: run.ts aborts this on
  // SIGINT/SIGTERM and the episode ends as `manual`.
  // An externally stopped runner must still finalise: run.ts aborts this on
  // SIGINT/SIGTERM, and the `StopRequest` it carries says whether the run
  // pauses (the supervisor is stopping; resumable) or ends as `manual`.
  if (o.signal !== undefined) {
    const onAbort = (): void => {
      const req = stopRequestOf(o.signal);
      if (req?.kind === "pause") pauseEpisode(req.reason, req.detail);
      else endEpisode("manual", req?.detail ?? "aborted");
    };
    if (o.signal.aborted) onAbort();
    else o.signal.addEventListener("abort", onAbort, { once: true });
  }

  const queue = new MessageQueue();
  // Ignored by the turn loop's switch (`default`), and never written anywhere:
  // its only job is to unpark a reader so it re-reads the wind-down deadline.
  wakeReader = (): void => queue.push({ type: WAKE_TYPE });
  const stderrChunks: string[] = [];
  let limit: { reason: PauseReason; detail: string; resetAt?: number } | null = null;
  /**
   * This turn's refusal of the run's model for usage credits, off its
   * `assistant` envelope. Held beside `limit` rather than as it: the read loop
   * leaves on a `limit`, and the turn's `result` (its cost) is still to come.
   */
  let modelRefusal: ClaudeModelRefusal | undefined;

  const stdoutTask = (async () => {
    for await (const line of readLines(proc.stdout)) {
      if (line.trim().length === 0) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        trajectory.append({ t: "claude_unparseable", turn, line: line.slice(0, 500) });
        limit ??= detectLimit(line);
        continue;
      }
      if (!streamMessageSchema.safeParse(parsed).success) continue;
      queue.push(parsed);
    }
    queue.end();
  })();

  const stderrTask = (async () => {
    for await (const line of readLines(proc.stderr)) {
      if (line.trim().length === 0) continue;
      stderrChunks.push(line);
      limit ??= detectLimit(line);
      trajectory.append({ t: "claude_stderr", turn, text: line.slice(0, 500) });
    }
  })();

  const stdin = proc.stdin;
  // The shared state ticker (loop.ts), alongside the per-tool-call check: it
  // samples the world on `stateIntervalMs` so a long turn still produces state
  // rows (and so `no-xp` has data). This driver additionally *enforces* on each
  // sample — it can kill the CLI from outside the turn — which catches a
  // wall-clock watchdog during a turn that is making no tool calls at all.
  const stopTicker = startStateTicker({
    builder,
    tickMs: o.watchdogTickMs,
    stopped: done,
    onSample: () => {
      noteBlamedRestarts();
      const verdict = watchdogs.check();
      if (verdict !== null)
        endEpisode(verdict.reason, verdict.detail, { t: "watchdog", ...verdict }, { windDown: true });
    },
  });

  /**
   * The end of every path through this function, and the only place the child
   * is guaranteed to die.
   *
   * It used to send one SIGTERM and then `await proc.exited` with no bound. A
   * CLI that is slow to go, or ignores the signal while deep in its own loop,
   * parked the runner there forever; the runner was eventually killed from
   * outside and the CLI outlived it. So: SIGTERM to the group, a bounded wait,
   * then SIGKILL to the group, then a bounded wait again. Nothing here can
   * block the episode from finishing.
   */
  // A real timer, deliberately not `sleep`: the injected sleep is episode
  // pacing and tests make it instant, which would turn every SIGTERM into an
  // immediate SIGKILL and never exercise the graceful path.
  const waitMs = (ms: number): Promise<void> =>
    new Promise<void>((r) => {
      const t = setTimeout(r, ms);
      t.unref?.();
    });
  const reaped = (ms: number): Promise<boolean> =>
    Promise.race([proc.exited.then(() => true).catch(() => true), waitMs(ms).then(() => false)]);
  const shutdown = async (): Promise<void> => {
    // A turn cut short mid-message still has its newest response entry held
    // back one envelope. It goes to the trajectory, usage and all.
    flushPendingResponse();
    // So does a compaction whose summary had not turned up yet.
    settleCompactions(true);
    // A reflection window still open when the episode ends is closed on the
    // record rather than left dangling, exactly as `runLoop`'s finally does.
    // Before `stopTicker`, so the record is written while the trajectory is
    // still the live one.
    builder.reflect.close("run_end");
    for (const e of builder.reflect.drainEvents()) {
      trajectory.append({ t: "reflect_window", turn: builder.currentTurn, ...e });
    }
    await stopTicker();
    if (sigkillTimer !== undefined) clearTimeout(sigkillTimer);
    try {
      stdin.end();
    } catch {
      // already closed
    }
    const grace = o.killGraceMs ?? 5_000;
    signalGroup(proc, "SIGTERM");
    if (!(await reaped(grace))) {
      trajectory.append({ t: "harness", kind: "session_note", text: "claude ignored SIGTERM; killing its process group" });
      signalGroup(proc, "SIGKILL");
      await reaped(grace);
    }
    // Only now: the pid is reaped and could be recycled onto another group.
    process.off("exit", onProcessExit);
    await stdoutTask.catch(() => undefined);
    await stderrTask.catch(() => undefined);
    listener.stop(true);
    // The scratch cwd goes with the CLI: it holds nothing of the run's, and a
    // temp dir left per episode piles up in the host's /tmp. Never allowed to
    // throw, since this runs in the episode's finally and would replace its verdict.
    try {
      rmSync(cwd, { recursive: true, force: true });
    } catch {
      // left behind; the verdict matters more than the directory
    }
  };

  const pendingNotices: HarnessNotice[] = [...(o.initialNotices ?? [])];
  /**
   * The CLI emits one `assistant` envelope per content block, so a text+tool_use
   * reply arrives as several envelopes sharing one message.id. Attaching usage
   * to every response entry double-counts a single API call for any consumer
   * that sums the entries (run-totals.ts does), so exactly one entry per id
   * carries it — and it has to be the last envelope's, because the usage grows
   * as the message streams.
   *
   * Which means the newest entry of a message is held back by one envelope: it
   * is written as soon as anything shows it was not the last (a new message id,
   * the end of the turn) and, failing that, by shutdown(). While it is held,
   * the message's `message_delta` stream event lands and replaces its output
   * snapshot with the finished count (`finalizeClaudeUsage`).
   */
  interface PendingResponse {
    idKey: string;
    entry: Record<string, unknown> & { t: string };
    usage: ClaudeUsage | undefined;
  }
  let pendingResponse: PendingResponse | null = null;
  /** The id of the newest `message_start` seen, for a `message_delta` whose wrapper names none. */
  let streamMessageId: string | undefined;
  const flushPendingResponse = (): void => {
    if (pendingResponse === null) return;
    const { entry, usage } = pendingResponse;
    pendingResponse = null;
    trajectory.append(usage !== undefined ? { ...entry, usage } : entry);
  };

  /**
   * The CLI's own compactions, and the episodic-log ask they drive
   * (`cli-compaction.ts`; METHODOLOGY, "An episodic log, asked for at each
   * trim or compaction"). A boundary's record waits for its summary, which the
   * CLI writes into its session transcript beside the boundary: it is looked
   * up on the envelopes that follow, a bounded number of times, and the record
   * goes out when it is found or when the turn closes without it.
   */
  const compactionAsk = new CompactionAsk();
  /** Whether the run's window has been checked against the first model window the CLI reported (`claudeWindowCapRefusal`). */
  let windowChecked = config.compactWindow === undefined;
  interface PendingCompaction {
    record: CompactionRecord;
    uuid: string | undefined;
    sessionId: string | undefined;
    summary: string | undefined;
    lookups: number;
  }
  const pendingCompactions: PendingCompaction[] = [];
  /** The context each of this turn's compactions was reported at, for the ask. */
  let turnCompactions: (number | null)[] = [];
  /** The last API call's prompt plus output, off its `assistant` envelope. */
  let lastContext: number | undefined;
  /** The main model's window, off the newest `result` envelope's `modelUsage`. */
  let modelWindow: { contextWindow: number; maxOutputTokens?: number } | undefined;
  /** The model the CLI resolved at `init`, which keys `modelUsage`. */
  let cliModel: string | undefined;
  const SUMMARY_LOOKUPS = 5;
  const settleCompactions = (final: boolean): void => {
    while (pendingCompactions.length > 0) {
      const p = pendingCompactions[0]!;
      if (p.summary === undefined && p.uuid !== undefined && p.sessionId !== undefined) {
        p.summary = claudeCompactSummary(configDir, p.sessionId, p.uuid);
        p.lookups++;
        if (p.summary === undefined && !final && p.lookups < SUMMARY_LOOKUPS) return;
      }
      pendingCompactions.shift();
      trajectory.append({ ...p.record, ...summaryFields(p.summary) });
    }
  };

  /**
   * The wind-down's three ends, in one place: `result` (the CLI closed its
   * turn — the whole point), `grace-expired` (we waited the full grace and it
   * did not), and `exit` for everything else that stops the wait without a
   * result — the CLI's stream ending, or the read loop leaving because a
   * usage-limit line turned up on stderr. One record either way, so a reader
   * can tell a run whose figures are real from one whose CLI never came back.
   */
  const finishWindDown = (outcome: "result" | "exit" | "grace-expired"): void => {
    const wd = windDown as WindDown | null;
    if (wd === null) return;
    windDown = null;
    trajectory.append({
      t: "wind-down",
      turn,
      reason: wd.reason,
      outcome,
      graceMs: windDownGraceMs,
      waitedMs: Date.now() - wd.since,
    });
    killClaude();
  };

  /** Pulled from the queue, or the grace expiring first. */
  const GRACE_EXPIRED = Symbol("wind-down grace expired");
  const nextBefore = (deadline: number): Promise<Record<string, unknown> | null | typeof GRACE_EXPIRED> => {
    const ms = deadline - Date.now();
    if (ms <= 0) return Promise.resolve(GRACE_EXPIRED);
    return new Promise((res) => {
      // A real timer, like `waitMs` above and for the same reason: the injected
      // sleep is episode pacing and tests make it instant, which would expire
      // every grace at once and never exercise the path that gets a `result`.
      const timer = setTimeout(() => res(GRACE_EXPIRED), ms);
      timer.unref?.();
      void queue.next().then((m) => {
        clearTimeout(timer);
        res(m);
      });
    });
  };

  try {
    for (;;) {
      if (done()) return finish();
      const verdict = watchdogs.check();
      if (verdict !== null) {
        endEpisode(verdict.reason, verdict.detail, { t: "watchdog", ...verdict });
        return finish();
      }
      noteBlamedRestarts();

      turn++;
      const contextText = await builder.build(turn, pendingNotices, currentWake, thread);
      currentWake = undefined;
      // What this context shows (the HUD, the notices) is no longer a reason to wake.
      programWake?.shown();
      trajectory.append({
        t: "request",
        turn,
        adapter: `claude-code:${config.model ?? "default"}`,
        messages: [{ role: "user", content: contextText }],
      });

      try {
        stdin.write(
          `${JSON.stringify({
            type: "user",
            message: { role: "user", content: [{ type: "text", text: contextText }] },
          })}\n`,
        );
        stdin.flush();
      } catch (err) {
        const detected = limit ?? detectLimit(stderrChunks.join("\n"));
        if (detected !== null) return pause(detected.reason, detected.detail);
        return terminate(
          "adapter-error",
          `claude stdin closed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      silence.requestSent(turn);

      // Read this turn's stream until its `result` message.
      let turnEnded = false;
      let sawOutput = false;
      modelRefusal = undefined;
      // From here the driver can observe a `result`, which is what makes a
      // wind-down worth attempting rather than an immediate kill.
      turnInFlight = true;
      while (!turnEnded) {
        // Cast like `finish()` does for `ended`: it is assigned from a
        // closure the compiler does not follow, so the narrowing is a lie.
        const wd = windDown as WindDown | null;
        const msg = wd === null ? await queue.next() : await nextBefore(wd.deadline);
        if (msg === GRACE_EXPIRED) {
          finishWindDown("grace-expired");
          break;
        }
        if (msg === null) {
          // The process ended. During a wind-down that IS an ending: the CLI
          // went away rather than closing its turn.
          finishWindDown("exit");
          break; // process ended mid-turn
        }
        const heard = claudeSilenceEvent(msg);
        if (heard === "retry") silence.retry();
        else if (heard?.kind === "turn_end") silence.turnEnded(heard);
        else if (heard !== null) silence.heard(heard);
        switch (msg["type"]) {
          case "system": {
            trajectory.append({ t: "claude_system", turn, ...msg });
            if (msg["subtype"] === "init" && typeof msg["model"] === "string") cliModel = msg["model"];
            noteSession(msg["session_id"]);
            const compaction = compactionRecord(turn, msg);
            if (compaction !== null) {
              // A compacted session no longer holds the pad as it was sent,
              // nor the routine errors and values results showed: the next
              // message sends the pad whole. Here, at the boundary, because
              // on this driver one turn can hold several compactions.
              thread?.reset();
              program?.forgetShown();
              programWake?.forgetShown();
              // The boundary arrives once the compaction is done, so it began
              // its duration earlier.
              const at = Date.now() - (compaction.durationMs ?? 0);
              pendingCompactions.push({
                record: { ...compaction, at },
                uuid: typeof msg["uuid"] === "string" ? msg["uuid"] : undefined,
                sessionId: typeof msg["session_id"] === "string" ? msg["session_id"] : undefined,
                summary: undefined,
                lookups: 0,
              });
              turnCompactions.push(compaction.preTokens);
            }
            /*
             * The CLI resolves the roster's alias (`sonnet`) to a real id
             * (`claude-sonnet-5`) at launch and names it — with its own version —
             * only here. Promoted onto the run the first time it is seen, so
             * nothing downstream has to replay a trajectory to say which Claude
             * a row was. First-wins is enforced by `recordResolved`; the local
             * flag only keeps a second `system` envelope from re-reading meta.
             */
            if (!promotedResolved) {
              const resolvedModel = msg["model"];
              const cliVersion = msg["claude_code_version"];
              if (typeof resolvedModel === "string" || typeof cliVersion === "string") {
                promotedResolved = true;
                trajectory.recordResolved(runId, {
                  model: typeof resolvedModel === "string" ? resolvedModel : null,
                  cliVersion: typeof cliVersion === "string" ? cliVersion : null,
                });
              }
            }
            const servers = msg["mcp_servers"];
            if (Array.isArray(servers)) {
              const bad = (servers as { name?: string; status?: string }[]).filter(
                (s) => s.status !== "connected",
              );
              if (bad.length > 0) {
                pendingNotices.push({
                  ts: Date.now(),
                  kind: "session_note",
                  text: `MCP server not connected: ${JSON.stringify(bad)}`,
                });
              }
            }
            break;
          }
          case "assistant": {
            modelRefusal = claudeModelRefusal(msg) ?? modelRefusal;
            const blocks = assistantBlocks(msg);
            const text = blocks
              .filter((b) => b.type === "text" && typeof b.text === "string")
              .map((b) => b.text)
              .join("\n");
            const toolUses = blocks
              .filter((b) => b.type === "tool_use")
              .map((b) => ({ id: b.id ?? "", name: b.name ?? "", input: b.input }));
            if (text.length > 0 || toolUses.length > 0) {
              sawOutput = true;
              watchdogs.noteModelOutput();
              // One API reply can span several `assistant` envelopes (one per
              // content block) sharing a message.id, and the usage on each is a
              // running total for the INPUT side: on morning-opus-1 the first
              // envelope of a message reported 1 completion token where the last
              // reported 208. So exactly one entry per message id carries usage,
              // and it is the LAST envelope's. Note what that figure is and is
              // not: input is the finished count, output is the `message_start`
              // snapshot the API sends before the reply exists (1–33 tokens),
              // never what the reply ended up costing. The message's
              // `message_delta` stream event, which lands while this entry is
              // held, replaces it with the finished count (`stream_event`
              // below); a message cut short before its delta keeps the snapshot.
              const messageId = (msg["message"] as { id?: unknown } | undefined)?.id;
              const idKey = typeof messageId === "string" ? messageId : undefined;
              const entry = {
                t: "response",
                turn,
                message: {
                  role: "assistant",
                  content: text.length > 0 ? text : null,
                  ...(toolUses.length > 0 ? { tool_uses: toolUses } : {}),
                },
              };
              const usage = assistantUsage(msg);
              if (usage !== undefined) lastContext = usage.prompt_tokens + usage.completion_tokens;
              if (idKey === undefined) {
                flushPendingResponse();
                trajectory.append(usage !== undefined ? { ...entry, usage } : entry);
              } else {
                if (pendingResponse !== null && pendingResponse.idKey !== idKey) flushPendingResponse();
                if (pendingResponse === null) {
                  pendingResponse = { idKey, entry, usage };
                } else {
                  // Same message: the earlier envelope goes out without usage,
                  // and the newest running total rides on the newest entry.
                  trajectory.append(pendingResponse.entry);
                  // A finished count already in hand outranks a later envelope's snapshot.
                  const held: ClaudeUsage | undefined = pendingResponse.usage;
                  pendingResponse = { idKey, entry, usage: held?.completion_final === true ? held : (usage ?? held) };
                }
              }
            }
            break;
          }
          case "rate_limit_event": {
            // The subscription's usage windows; recorded on change, never
            // shown to the model.
            const windows = claudeRateLimitWindows(msg["rate_limit_info"]);
            if (windows !== undefined) usage.observe(windows, Date.now());
            break;
          }
          case "user": {
            // Tool results echoed back, which the MCP side already recorded.
            // A summary the CLI flags as a compaction's, if the stream carries
            // one, saves the transcript lookup.
            if (msg["isCompactSummary"] === true) {
              const text = messageText(msg["message"]);
              const p = pendingCompactions.find((c) => c.summary === undefined);
              if (p !== undefined && text !== undefined) p.summary = text;
            }
            break;
          }
          case "result": {
            turnEnded = true;
            noteSession(msg["session_id"]);
            // the message is over: nothing more can arrive for its id
            flushPendingResponse();
            modelWindow = claudeModelWindow(msg["modelUsage"], cliModel) ?? modelWindow;
            settleCompactions(true);
            const resultText = typeof msg["result"] === "string" ? (msg["result"] as string) : "";
            trajectory.append({
              t: "claude_result",
              turn,
              subtype: msg["subtype"],
              isError: msg["is_error"] === true,
              numTurns: msg["num_turns"],
              // Which CLI session this turn belongs to. `total_cost_usd` below
              // is cumulative WITHIN a session, so a reader needs the boundary
              // to know when a figure restarts (`ClaudeCostTally` in the
              // viewer). A pause and resume opens a new one.
              sessionId: msg["session_id"],
              durationMs: msg["duration_ms"],
              // Wall clock the CLI spent inside API calls, as against
              // `duration_ms` which also covers every tool round trip the turn
              // made. The closest thing the driver reports to model time.
              durationApiMs: msg["duration_api_ms"],
              // CUMULATIVE for the session, not this turn's charge: it climbs
              // across the turns of one CLI invocation, so a run's cost is the
              // last figure per session and not the sum of the records.
              costUsd: msg["total_cost_usd"],
              // Raw for fidelity; normalised so a reader never has to know two
              // token vocabularies. This covers ONE harness turn — one CLI
              // invocation, `num_turns` API calls inside it — so a run's output
              // is the sum over these records. The viewer reads a turn's output
              // tokens from here and prompt tokens from the responses: a
              // response's output is the finished count only where its
              // `message_delta` landed (`completion_final`), and the snapshot
              // (a token or two) otherwise, so this settles the turn whole.
              usageRaw: msg["usage"],
              usage: normalizeClaudeUsage(msg["usage"]),
              text: resultText.slice(0, 2_000),
            });
            // The record this whole wind-down existed to collect. It is on
            // disk now, so stop waiting and tear down.
            finishWindDown("result");
            // An errored turn may not have kept its message in the session:
            // the next message sends the pad and the event window whole.
            if (msg["is_error"] === true) thread?.reset();
            // Gated on is_error: a successful turn's text is model output.
            if (msg["is_error"] === true) limit ??= detectLimit(resultText);
            // A refusal of the model for usage credits is a spent quota whatever its words say.
            if (msg["is_error"] === true && limit === null && modelRefusal !== undefined) {
              limit = { reason: "quota-exhausted", detail: (resultText.trim() || "model_requires_usage_credits").slice(0, 400) };
            }
            if (msg["is_error"] === true && limit === null) {
              pendingNotices.push({
                ts: Date.now(),
                kind: "session_note",
                text: `the previous turn ended with an error from the CLI: ${resultText.slice(0, 300)}`,
              });
            }
            break;
          }
          case "stream_event": {
            // One per token delta, so never recorded and never logged: the
            // `assistant` envelopes already carry every content block whole.
            // Read for one figure, the finished output count on the message's
            // `message_delta`, which goes onto the response entry still held
            // for that message. A message with no held entry (neither text nor
            // a tool call) wrote no response and gets none here.
            const ev = claudeStreamEvent(msg);
            if (ev?.kind === "start") streamMessageId = ev.id;
            else if (ev?.kind === "delta") {
              const id = ev.id ?? streamMessageId;
              // Cast like `wd` above: assigned from closures the compiler does not follow.
              const held = pendingResponse as PendingResponse | null;
              if (held !== null && id !== undefined && held.idKey === id) {
                pendingResponse = { ...held, usage: finalizeClaudeUsage(held.usage, ev.usage) };
              }
            }
            break;
          }
          default:
            // The MCP side already records tool calls and results authoritatively.
            break;
        }
        // Not per stream event: a compaction's summary lookup reads the CLI's
        // transcript and is bounded by count, which token deltas would spend
        // in milliseconds.
        if (msg["type"] !== "stream_event") settleCompactions(false);
        // A wind-down is `done()` by construction — the termination is already
        // recorded — and breaking here is exactly what used to throw the
        // closing `result` away. Keep reading until `finishWindDown` runs.
        if (limit !== null || (done() && (windDown as WindDown | null) === null)) break;
      }
      // A turn that ended without its `result` said so: the CLI exited, hit its limit, or the harness stopped it.
      silence.turnEnded({ kind: "stopped", name: done() ? "harness" : limit !== null ? "failure" : "exit" });
      turnInFlight = false;
      // Nothing else can resolve a wind-down once the read loop is out.
      finishWindDown("exit");

      // A recorded termination (or pause) wins: the reason is already in the trajectory.
      if (done()) return finish();
      if (limit !== null) return quotaPause(limit);

      if (!turnEnded) {
        // The process died. Window exhaustion is a pause; anything else while
        // nothing has ended the episode is an adapter error.
        const detected =
          detectLimit(stderrChunks.join("\n")) ?? (modelRefusal !== undefined ? { reason: "quota-exhausted" as const, detail: "model_requires_usage_credits" } : null);
        if (detected !== null) return quotaPause(detected);
        const code = await proc.exited;
        return terminate(
          "adapter-error",
          `claude exited (code ${code}) mid-turn: ${stderrChunks.slice(-3).join(" | ").slice(0, 300)}`,
        );
      }
      if (!sawOutput) {
        trajectory.append({ t: "harness", kind: "session_note", text: `turn ${turn} produced no assistant output` });
      }

      // A window the CLI would cap to the model's own ends the run at the
      // first turn that reports the model's window, before it records a
      // condition nothing applied (`compactWindowCapRefusal`, cli-compaction.ts).
      if (!windowChecked && modelWindow !== undefined) {
        windowChecked = true;
        const capped = claudeWindowCapRefusal(config.compactWindow, modelWindow.contextWindow);
        // A STATED window only. The driver's default never fails a run
        // (operator, 2026-11-10): above a model's context it is that model's
        // own limit, which is what the CLI applies, and the run plays on with
        // the clamp on its record. `claudeAutoCompactLimit` already takes the
        // smaller of the two, so the ask's threshold is the one really met.
        if (capped !== null && config.compactWindowDefaulted !== true) return terminate("harness-error", capped);
        if (capped !== null) {
          trajectory.append({
            t: "harness",
            kind: "session_note",
            text:
              `the default compaction window ${config.compactWindow} is at or above this model's context window ` +
              `(${modelWindow.contextWindow} tokens), so the CLI compacts at the model's own limit`,
          });
        }
      }
      // `maxTurns` bounds this episode: its own turns, not the run's.
      if (config.maxTurns !== undefined && turn - turnOffset >= config.maxTurns) {
        return terminate("turn-limit", `${turn - turnOffset} turns`);
      }
      // The freeplay budget, at the turn boundary: a credential at or over its
      // freeplay threshold stops the run until the window resets. Never a
      // scored run: pausing one would spend its attempt.
      if (config.episode === "freeplay") {
        const now = Date.now();
        const hold = usage.freeplayHold(thresholds.freeplay, now, cliModel ?? config.model);
        if (hold !== null) {
          return pause(
            SUBSCRIPTION_PAUSE,
            `subscription usage at or over the freeplay threshold (${hold.threshold}%): ${describeWindows(hold.windows, usage.current?.observedAt ?? now)}`,
            hold.until,
          );
        }
      }
      // The episodic-log ask, delivered in the next turn's context. Only a
      // turn boundary can carry it, so on a turn long enough to cross the
      // threshold alone the ask comes after the compaction.
      const ask = compactionAsk.noteTurn({
        context: lastContext,
        threshold:
          modelWindow !== undefined ? claudeAutoCompactLimit({ ...modelWindow, compactWindow: config.compactWindow }) : undefined,
        compactions: turnCompactions,
      });
      turnCompactions = [];
      if (ask !== null) {
        pendingNotices.push(compactionNotice(ask.ask, Date.now()));
        trajectory.append({ t: "harness", kind: "compaction_ask", turn, ...ask });
      }
      // The program loop sleeps until a wake where the snippet loop pauses for the step interval.
      if (programWake !== undefined) currentWake = (await sleepFor("turn-end", WAKE_CAP_MS)).block;
      else await sleep(config.stepIntervalMs);
    }
  } catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    // Said before the verdict is written: when that write fails too (a full
    // volume fails both), the runner's log is all that names the cause.
    console.error(`[wrathbench] harness-error: ${detail}`);
    return terminate("harness-error", detail);
  } finally {
    await shutdown();
  }
}
