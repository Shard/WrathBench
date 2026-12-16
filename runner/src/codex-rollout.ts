/**
 * The size of the last API call's prompt, read from the Codex CLI's own
 * rollout file.
 *
 * `codex exec --json` reports only the thread's running total on
 * `turn.completed` (`codex-usage.ts`), and one harness turn is a whole
 * `codex exec`, many API calls long: a turn can total 63M prompt tokens against
 * a 258k window. What "context" means for every other driver is the prompt of
 * the last call, and that figure exists only in the rollout the CLI keeps at
 * `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<timestamp>-<thread_id>.jsonl`, in
 * its `token_count` events:
 *
 *   {"type":"event_msg","payload":{"type":"token_count","info":{
 *     "total_token_usage":{"input_tokens":…,"cached_input_tokens":…,"output_tokens":…,…},
 *     "last_token_usage":{"input_tokens":…,"cached_input_tokens":…,"output_tokens":…,…},
 *     "model_context_window":258400}, "rate_limits":{…}}}
 *
 * Rollouts reach hundreds of megabytes, so only the tail is ever read. Nothing
 * here may fail or delay a turn: every failure is an absent figure. Only
 * `sessions/**` is read or deleted here, never `auth.json`; a finished
 * thread's rows go through the CLI itself (`deleteCodexThread`). No imports beyond
 * `codex-usage.ts` (and a type from `subscription-usage.ts`), so tests can use
 * it without the driver.
 *
 * The same lines carry the subscription's usage windows (`rate_limits`, read by
 * `rateLimitsOfLine`), and the thread's `turn_context` lines name the model each
 * turn ran on (`turnModelOfLine`); `CodexRolloutFollower` reads both. It also
 * reads the calls the model made to the CLI's own tools, which exec never
 * prints (`CodexToolCall`).
 *
 * The end of this file deletes rollouts (`removeThreadRollouts`,
 * `pruneRollouts`) and the threads they belong to (`deleteCodexThread`): the
 * CLI never does, and a lane's volume filled twice.
 */
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeCodexUsage } from "./codex-usage";
import type { UsageWindow } from "./subscription-usage";

/** The last API call's accounting as the response record carries it. */
export interface CodexLastCall {
  prompt_tokens: number;
  completion_tokens: number;
  cached_tokens?: number;
  context_window?: number;
}

/** First read, and the one widening if that holds no `token_count`. */
export const ROLLOUT_TAIL_BYTES = 256 * 1024;
export const ROLLOUT_TAIL_WIDE_BYTES = 4 * 1024 * 1024;

/** One rollout line as a `CodexLastCall`, or undefined where it is not a usable `token_count`. */
export function lastCallOfLine(line: string): CodexLastCall | undefined {
  if (!line.includes('"token_count"')) return undefined;
  let rec: unknown;
  try {
    rec = JSON.parse(line);
  } catch {
    return undefined;
  }
  const payload = (rec as { payload?: { type?: unknown; info?: unknown } } | null)?.payload;
  if (payload === null || typeof payload !== "object" || payload.type !== "token_count") return undefined;
  const info = payload.info;
  if (info === null || typeof info !== "object") return undefined;
  const i = info as Record<string, unknown>;
  const u = normalizeCodexUsage(i["last_token_usage"]);
  if (u === undefined) return undefined;
  const out: CodexLastCall = { prompt_tokens: u.prompt_tokens, completion_tokens: u.completion_tokens };
  if (u.cached_tokens !== undefined) out.cached_tokens = u.cached_tokens;
  const w = i["model_context_window"];
  if (typeof w === "number" && Number.isFinite(w) && w > 0) out.context_window = w;
  return out;
}

/**
 * The last `token_count` in a chunk of rollout text. `partialHead` is true when
 * the chunk starts mid-file: its first line is then a fragment and is skipped.
 * A malformed or unusable line is passed over for the one before it.
 */
function lastCallOfText(text: string, partialHead: boolean): CodexLastCall | undefined {
  const lines = text.split("\n");
  if (partialHead) lines.shift();
  for (let k = lines.length - 1; k >= 0; k--) {
    const found = lastCallOfLine(lines[k]!);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Up to `bytes` from the end of a file, and whether that left the head of the file unread. */
function readTail(path: string, bytes: number): { text: string; partialHead: boolean } {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const n = readSync(fd, buf, got, len - got, size - len + got);
      if (n <= 0) break;
      got += n;
    }
    return { text: buf.subarray(0, got).toString("utf8"), partialHead: size > len };
  } finally {
    closeSync(fd);
  }
}

/**
 * The last call of a rollout file: a bounded tail read, widened once when the
 * first holds no `token_count`. Throws on an unreadable file; the caller turns
 * that into an absent figure.
 */
export function lastCallOfRollout(
  path: string,
  o: { tailBytes?: number; wideBytes?: number } = {},
): CodexLastCall | undefined {
  const narrow = o.tailBytes ?? ROLLOUT_TAIL_BYTES;
  const first = readTail(path, narrow);
  const found = lastCallOfText(first.text, first.partialHead);
  if (found !== undefined || !first.partialHead) return found;
  const wide = readTail(path, Math.max(narrow, o.wideBytes ?? ROLLOUT_TAIL_WIDE_BYTES));
  return lastCallOfText(wide.text, wide.partialHead);
}

/** A thread id is a UUID; anything else is not interpolated into a glob. */
const THREAD_ID = /^[0-9a-fA-F-]{8,64}$/;

/** The thread's rollout under `<codexHome>/sessions`, or undefined. Looks at `sessions/` only. */
export function findRollout(codexHome: string, threadId: string): string | undefined {
  if (!THREAD_ID.test(threadId)) return undefined;
  const glob = new Bun.Glob(`*/*/*/rollout-*-${threadId}.jsonl`);
  let newest: string | undefined;
  try {
    for (const rel of glob.scanSync({ cwd: join(codexHome, "sessions"), onlyFiles: true })) {
      if (newest === undefined || rel > newest) newest = rel;
    }
  } catch {
    return undefined; // no sessions directory yet
  }
  return newest === undefined ? undefined : join(codexHome, "sessions", newest);
}

/**
 * Per-run reader: caches each thread's rollout path, and says why it failed at
 * most once (`onFailure`), however many turns follow. Never throws.
 */
export class CodexLastCallReader {
  private readonly paths = new Map<string, string>();
  private noted = false;

  constructor(
    private readonly codexHome: string | undefined,
    private readonly onFailure: (reason: string) => void,
    private readonly tail: { tailBytes?: number; wideBytes?: number } = {},
  ) {}

  read(threadId: string | undefined): CodexLastCall | undefined {
    try {
      if (this.codexHome === undefined || this.codexHome.length === 0) return this.fail("no CODEX_HOME");
      if (threadId === undefined) return this.fail("no thread id");
      let path = this.paths.get(threadId);
      if (path === undefined) {
        path = findRollout(this.codexHome, threadId);
        if (path === undefined) return this.fail("rollout file not found");
        this.paths.set(threadId, path);
      }
      const found = lastCallOfRollout(path, this.tail);
      return found ?? this.fail("no token_count in the rollout tail");
    } catch (err) {
      return this.fail(err instanceof Error ? err.message : String(err));
    }
  }

  private fail(reason: string): undefined {
    if (!this.noted) {
      this.noted = true;
      try {
        this.onFailure(reason);
      } catch {
        // a log line never costs a turn
      }
    }
    return undefined;
  }
}

// ------------------------------------------------------------ compactions

/**
 * One compaction as the Codex CLI's rollout records it (0.159.3, and the same
 * items in 0.163.0's, 0.169.1's and 0.178.0's source, and 0.178.0's over a
 * loopback stub; read off a live GPT-6.1 Sol thread). In file order:
 *
 *   {"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{…"total_tokens":446911},"model_context_window":475000}}}
 *   {"type":"compacted","payload":{"message":"","replacement_history":[…user messages…,{"type":"compaction","encrypted_content":"…"}],
 *     "window_number":1,"latest_token_usage_record":{"usage":{"input_tokens":447305,…}},"guardian_history":[…], …}}
 *   {"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{…all zero…,"total_tokens":77759}}}}
 *   {"type":"event_msg","payload":{"type":"item_completed","item":{"type":"ContextCompaction",…},"started_at_ms":…,"completed_at_ms":…}}
 *
 * `message` is the summary when the CLI summarised locally; on a ChatGPT
 * login it compacts remotely and `message` is empty, the summary living only
 * in the encrypted `compaction` item. `preTokens` is the compaction call's
 * own input (`latest_token_usage_record`), else the last total reported
 * before it; `postTokens` is the first total reported after it, the CLI's own
 * estimate of the compacted context. The compacted line can exceed 1.5 MB
 * (`guardian_history` is the whole prior history), so nothing of its arrays
 * but a length and turn numbers is kept.
 */
export interface CodexCompaction {
  at: number | null;
  durationMs: number | null;
  preTokens: number | null;
  postTokens: number | null;
  /** `payload.message` when non-empty. */
  summary: string | null;
  /** Characters of the encrypted summary item, when the compaction was remote. */
  encryptedChars: number | null;
  /** The `[turn N]` of each harness context message the CLI kept verbatim. */
  retainedTurns: number[];
  window: number | null;
}

/** The context the CLI last reported: its last call's input plus output, and the window it reported. */
export interface CodexContextReading {
  total: number;
  window?: number;
}

const finite = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/**
 * The subscription's usage windows off one rollout line (0.159.3, unchanged in 0.163.0, 0.169.1 and 0.178.0). `codex
 * exec --json` never prints them (codex issue #14728, closed), but every
 * `token_count` the CLI persists carries the account's `rate_limits`:
 *
 *   "rate_limits":{"limit_id":…,"primary":{"used_percent":…,"window_minutes":…,"resets_at":<epoch s>},
 *                  "secondary":null,"credits":{…},"plan_type":…,"rate_limit_reached_type":null,…}
 *
 * Only `primary` and `secondary` are read, and of each only the used percent,
 * the window's length and its reset (ms here): never `credits`, `plan_type`
 * or any other field (operator, 2026-10-16). Undefined for a line that is not
 * a `token_count`, or whose `rate_limits` is null or holds no window.
 */
export function rateLimitsOfLine(line: string): UsageWindow[] | undefined {
  if (!line.includes('"rate_limits"')) return undefined;
  let rec: unknown;
  try {
    rec = JSON.parse(line);
  } catch {
    return undefined;
  }
  const payload = (rec as { payload?: { type?: unknown; rate_limits?: unknown } } | null)?.payload;
  if (payload === null || typeof payload !== "object" || payload.type !== "token_count") return undefined;
  const rl = payload.rate_limits;
  if (rl === null || typeof rl !== "object") return undefined;
  const windows: UsageWindow[] = [];
  for (const key of ["primary", "secondary"] as const) {
    const w = (rl as Record<string, unknown>)[key];
    if (w === null || typeof w !== "object") continue;
    const o = w as Record<string, unknown>;
    const used = finite(o["used_percent"]);
    if (used === undefined) continue;
    const minutes = finite(o["window_minutes"]);
    const resets = finite(o["resets_at"]);
    windows.push({ usedPercent: used, windowMinutes: minutes ?? null, resetsAt: resets !== undefined ? resets * 1000 : null });
  }
  return windows.length > 0 ? windows : undefined;
}

/**
 * The model a turn ran on, off a `turn_context` line — the CLI's own record
 * of the turn's settings, written at its start. Undefined for any other line.
 * It is the model the CLI asked for; a mid-turn reroute by the server is not
 * persisted (exec prints it on stdout, where the driver records it).
 */
function turnModelOfLine(line: string): string | undefined {
  if (!line.includes('"turn_context"')) return undefined;
  let rec: unknown;
  try {
    rec = JSON.parse(line);
  } catch {
    return undefined;
  }
  const r = rec as { type?: unknown; payload?: { model?: unknown } } | null;
  if (r === null || r.type !== "turn_context") return undefined;
  const model = r.payload?.model;
  return typeof model === "string" && model.length > 0 ? model : undefined;
}

/** A `token_count` line's last-call total and reported window; undefined for any other line. */
export function tokenCountOfLine(line: string): CodexContextReading | undefined {
  if (!line.includes('"token_count"')) return undefined;
  let rec: unknown;
  try {
    rec = JSON.parse(line);
  } catch {
    return undefined;
  }
  const payload = (rec as { payload?: { type?: unknown; info?: unknown } } | null)?.payload;
  if (payload === null || typeof payload !== "object" || payload.type !== "token_count") return undefined;
  const info = payload.info as Record<string, unknown> | null | undefined;
  if (info === null || typeof info !== "object") return undefined;
  const last = info["last_token_usage"] as Record<string, unknown> | null | undefined;
  if (last === null || typeof last !== "object") return undefined;
  const total = finite(last["total_tokens"]) ?? (finite(last["input_tokens"]) ?? 0) + (finite(last["output_tokens"]) ?? 0);
  const window = finite(info["model_context_window"]);
  return window !== undefined && window > 0 ? { total, window } : { total };
}

/** The `[turn N]` prefix of a retained harness context message (`assembleContext`). */
const TURN_PREFIX = /^\[turn (\d+)\]/;

// ------------------------------------------------------------- tool calls

/**
 * One call the model made to a tool of the CLI's own, with its output, read
 * off the rollout. `codex exec --json` prints none of them: GPT-6's code mode
 * (`exec`, a freeform tool, and `wait`, a function tool) and whatever else the
 * CLI gives a model and no flag removes (`view_image`, `request_user_input`;
 * runner/README.md, "The codex driver") are on the thread's rollout only, as
 * `response_item` lines (0.163.0, read off a live GPT-6 thread):
 *
 *   {"type":"response_item","payload":{"type":"custom_tool_call","call_id":"call_…","name":"exec","input":"text(…)","status":"completed",…}}
 *   {"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"call_…","output":[{"type":"input_text","text":"Script completed…"},…]}}
 *   {"type":"response_item","payload":{"type":"function_call","call_id":"call_…","name":"wait","arguments":"{\"cell_id\":\"12\",…}"}}
 *   {"type":"response_item","payload":{"type":"function_call_output","call_id":"call_…","output":[…]}}
 *
 * Both shapes are read, because which of them a tool takes is the CLI's
 * choice: `exec` is freeform, `wait` is not, and a later CLI may move one.
 * A function call in an `mcp__…` namespace is one of our tools, which exec
 * prints and the driver records already; it and its output are passed over.
 * A tool a code-mode script calls from inside `exec` is not an item of its
 * own: it is in that call's input and output.
 */
export interface CodexToolCall {
  /** `custom` for a freeform tool (`exec`), `function` for a JSON one (`wait`, `view_image`). */
  kind: "custom" | "function";
  callId: string;
  /** Null for an output whose call this follower never saw. */
  name: string | null;
  /** The call as the model wrote it: a freeform tool's `input`, a function's `arguments`. */
  input: string | null;
  status: string | null;
  /** The output as the CLI wrote it, an image part reduced to its type and size (`toolOutputOf`); null when it wrote none. */
  output: unknown;
  /** The call's line's timestamp, else its output's. */
  at: string | null;
}

const TOOL_ITEM_TYPES = new Set(["custom_tool_call", "custom_tool_call_output", "function_call", "function_call_output"]);

/**
 * An output as recorded: text parts and anything else as written, but an
 * `input_image` part (what `view_image` returns) as its type and the length
 * of its URL, never the image itself.
 */
function toolOutputOf(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw ?? null;
  return raw.map((part: unknown) => {
    if (part === null || typeof part !== "object") return part;
    const p = part as Record<string, unknown>;
    if (p["type"] !== "input_image") return p;
    const url = p["image_url"];
    return { type: "input_image", chars: typeof url === "string" ? url.length : null };
  });
}

/** One rollout line as a tool item of the CLI's own, or undefined for any other line. */
function toolItemOfLine(line: string): { type: string; payload: Record<string, unknown>; at: string | null } | undefined {
  if (!line.includes('"response_item"') || !(line.includes('"custom_tool_call') || line.includes('"function_call'))) return undefined;
  let rec: unknown;
  try {
    rec = JSON.parse(line);
  } catch {
    return undefined;
  }
  const r = rec as { type?: unknown; timestamp?: unknown; payload?: unknown } | null;
  if (r === null || r.type !== "response_item" || r.payload === null || typeof r.payload !== "object") return undefined;
  const payload = r.payload as Record<string, unknown>;
  const type = payload["type"];
  if (typeof type !== "string" || !TOOL_ITEM_TYPES.has(type) || typeof payload["call_id"] !== "string") return undefined;
  return { type, payload, at: typeof r.timestamp === "string" ? r.timestamp : null };
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

type PendingCompaction = Partial<CodexCompaction> & { seenCompacted: boolean; awaitingPost: boolean };

/**
 * Folds rollout lines, in file order, into compactions and the latest context
 * reading. Pure apart from its own state, so a compaction whose lines
 * straddle two reads is still one compaction. Lines that cannot matter are
 * passed over on a substring test, before any parse.
 */
export class CodexRolloutScan {
  /** The newest `token_count` seen, if any. */
  context: CodexContextReading | undefined;
  /** The newest usage windows a `token_count` carried (`rateLimitsOfLine`); a null `rate_limits` leaves them as they were. */
  rateLimits: UsageWindow[] | undefined;
  /** The model the newest `turn_context` names. */
  model: string | undefined;
  private pending: PendingCompaction | null = null;
  private readonly done: CodexCompaction[] = [];
  /** Tool calls still waiting for their output, by call id, in the order made. */
  private readonly openCalls = new Map<string, CodexToolCall>();
  /** Call ids of our own MCP tools, whose outputs are passed over too. */
  private readonly ourCalls = new Set<string>();
  private readonly calls: CodexToolCall[] = [];

  line(line: string): void {
    // First, and settled here: a response item is no other kind of line, and
    // the text it carries may hold any other kind's marker.
    const item = toolItemOfLine(line);
    if (item !== undefined) {
      this.toolItem(item);
      return;
    }
    if (line.includes('"turn_context"')) {
      const model = turnModelOfLine(line);
      if (model !== undefined) {
        this.model = model;
        return;
      }
    }
    if (line.includes('"token_count"')) {
      this.rateLimits = rateLimitsOfLine(line) ?? this.rateLimits;
      const reading = tokenCountOfLine(line);
      if (reading === undefined) return;
      const window = reading.window ?? this.context?.window;
      this.context = window !== undefined ? { total: reading.total, window } : { total: reading.total };
      if (this.pending?.awaitingPost === true) {
        this.pending.postTokens = reading.total;
        this.pending.awaitingPost = false;
      }
      return;
    }
    if (line.includes('"type":"compacted"')) this.compacted(line);
    else if (line.includes('"ContextCompaction"')) this.compactionItem(line);
  }

  private compacted(line: string): void {
    let rec: { type?: unknown; payload?: Record<string, unknown> | null };
    try {
      rec = JSON.parse(line) as typeof rec;
    } catch {
      return;
    }
    const p = rec.payload;
    if (rec.type !== "compacted" || p === undefined || p === null || typeof p !== "object") return;
    // A second compacted line closes the one before it.
    if (this.pending?.seenCompacted === true) this.settle();
    const usage = (p["latest_token_usage_record"] as { usage?: Record<string, unknown> } | null | undefined)?.usage;
    const history = Array.isArray(p["replacement_history"]) ? (p["replacement_history"] as unknown[]) : [];
    let encryptedChars: number | null = null;
    const retainedTurns: number[] = [];
    for (const raw of history) {
      if (raw === null || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      if (item["type"] === "compaction" && typeof item["encrypted_content"] === "string") {
        encryptedChars = (encryptedChars ?? 0) + (item["encrypted_content"] as string).length;
      } else if (item["type"] === "message" && item["role"] === "user" && Array.isArray(item["content"])) {
        const first = (item["content"] as { text?: unknown }[])[0]?.text;
        const m = typeof first === "string" ? TURN_PREFIX.exec(first) : null;
        if (m !== null) retainedTurns.push(Number(m[1]));
      }
    }
    const message = typeof p["message"] === "string" && p["message"].length > 0 ? p["message"] : null;
    this.pending = {
      ...(this.pending ?? {}),
      seenCompacted: true,
      awaitingPost: true,
      preTokens: finite(usage?.["input_tokens"]) ?? this.context?.total ?? null,
      postTokens: null,
      summary: message,
      encryptedChars,
      retainedTurns,
      window: finite(p["window_number"]) ?? null,
    };
  }

  private compactionItem(line: string): void {
    let rec: { payload?: Record<string, unknown> | null };
    try {
      rec = JSON.parse(line) as typeof rec;
    } catch {
      return;
    }
    const p = rec.payload;
    if (p === undefined || p === null || p["type"] !== "item_completed") return;
    if ((p["item"] as { type?: unknown } | null | undefined)?.type !== "ContextCompaction") return;
    const started = finite(p["started_at_ms"]);
    const completed = finite(p["completed_at_ms"]);
    const timing = {
      at: started ?? null,
      durationMs: started !== undefined && completed !== undefined ? Math.max(0, completed - started) : null,
    };
    if (this.pending === null) this.pending = { seenCompacted: false, awaitingPost: false, ...timing };
    else Object.assign(this.pending, timing);
  }

  private toolItem(item: { type: string; payload: Record<string, unknown>; at: string | null }): void {
    const p = item.payload;
    const callId = p["call_id"] as string;
    if (item.type === "custom_tool_call" || item.type === "function_call") {
      const name = str(p["name"]);
      const namespace = str(p["namespace"]);
      if (item.type === "function_call" && (namespace?.startsWith("mcp__") === true || name?.startsWith("mcp__") === true)) {
        this.ourCalls.add(callId);
        return;
      }
      this.openCalls.set(callId, {
        kind: item.type === "custom_tool_call" ? "custom" : "function",
        callId,
        name,
        input: str(item.type === "custom_tool_call" ? p["input"] : p["arguments"]),
        status: str(p["status"]),
        output: null,
        at: item.at,
      });
      return;
    }
    if (this.ourCalls.delete(callId)) return;
    const open = this.openCalls.get(callId);
    this.openCalls.delete(callId);
    this.calls.push({
      ...(open ?? { kind: item.type === "custom_tool_call_output" ? "custom" : "function", callId, name: null, input: null, status: null, at: item.at }),
      output: toolOutputOf(p["output"]),
    });
  }

  /**
   * The tool calls settled so far, each with its output, in the order their
   * outputs were written. With `final` a call still waiting is settled with
   * none: at the end of a turn the CLI has exited, so an output it never
   * wrote will not come.
   */
  drainCalls(final: boolean): CodexToolCall[] {
    if (final) {
      for (const c of this.openCalls.values()) this.calls.push(c);
      this.openCalls.clear();
    }
    return this.calls.splice(0, this.calls.length);
  }

  private settle(): void {
    const p = this.pending;
    this.pending = null;
    if (p === null || !p.seenCompacted) return;
    this.done.push({
      at: p.at ?? null,
      durationMs: p.durationMs ?? null,
      preTokens: p.preTokens ?? null,
      postTokens: p.postTokens ?? null,
      summary: p.summary ?? null,
      encryptedChars: p.encryptedChars ?? null,
      retainedTurns: p.retainedTurns ?? [],
      window: p.window ?? null,
    });
  }

  /**
   * The compactions settled so far, oldest first. With `final` one still open
   * is settled as it stands: at the end of a turn the CLI has exited, so every
   * line it wrote for that compaction is already on disk. A timing item that
   * never met a compacted line is not a compaction and is dropped.
   */
  drain(final: boolean): CodexCompaction[] {
    if (final) this.settle();
    return this.done.splice(0, this.done.length);
  }
}

/** What one `CodexRolloutFollower.read` answers. */
export interface CodexRolloutRead {
  compactions: CodexCompaction[];
  context: CodexContextReading | undefined;
  /** The newest usage windows on the thread (`rateLimitsOfLine`). */
  rateLimits: UsageWindow[] | undefined;
  /** The model the thread's newest `turn_context` names. */
  model: string | undefined;
  /** The calls to the CLI's own tools since the last read (`CodexToolCall`). */
  toolCalls: CodexToolCall[];
  /**
   * The rollout could not be read this time, so a compaction may have gone
   * unseen: a thread context (`ThreadContext`) no longer trusts what it
   * thinks the thread holds. Absent on a read that worked.
   */
  failed?: true;
}

/** How much of the rollout one read step takes. */
export const ROLLOUT_FOLLOW_CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * Follows one thread's rollout across turns: each `read` parses only the
 * bytes the CLI appended since the last one, so every compaction is seen
 * exactly once whatever the file's size. A new thread starts over on its own
 * file. Like `CodexLastCallReader` it touches `sessions/**` only, says why it
 * failed at most once, and never throws.
 */
export class CodexRolloutFollower {
  private threadId: string | undefined;
  private path: string | undefined;
  private offset = 0;
  private carry = "";
  private decoder = new TextDecoder();
  private scan = new CodexRolloutScan();
  private noted = false;

  constructor(
    private readonly codexHome: string | undefined,
    private readonly onFailure: (reason: string) => void,
    private readonly chunkBytes = ROLLOUT_FOLLOW_CHUNK_BYTES,
  ) {}

  /**
   * What the CLI appended since the last read: its compactions and tool
   * calls, and the newest context reading, usage windows and turn model so
   * far on this thread.
   */
  read(threadId: string | undefined): CodexRolloutRead {
    try {
      if (this.codexHome === undefined || this.codexHome.length === 0) return this.fail("no CODEX_HOME");
      if (threadId === undefined) return this.fail("no thread id");
      if (threadId !== this.threadId) {
        this.threadId = threadId;
        this.path = undefined;
        this.restart();
        this.scan = new CodexRolloutScan();
      }
      this.path ??= findRollout(this.codexHome, threadId);
      if (this.path === undefined) return this.fail("rollout file not found");
      const fd = openSync(this.path, "r");
      try {
        const size = fstatSync(fd).size;
        // A file shorter than what was read is a different file: start it over.
        if (size < this.offset) this.restart();
        const buf = Buffer.alloc(Math.min(this.chunkBytes, Math.max(0, size - this.offset)));
        while (this.offset < size && buf.length > 0) {
          const n = readSync(fd, buf, 0, Math.min(buf.length, size - this.offset), this.offset);
          if (n <= 0) break;
          this.offset += n;
          const lines = (this.carry + this.decoder.decode(buf.subarray(0, n), { stream: true })).split("\n");
          this.carry = lines.pop() ?? "";
          for (const l of lines) this.scan.line(l);
        }
      } finally {
        closeSync(fd);
      }
      return {
        compactions: this.scan.drain(true),
        context: this.scan.context,
        rateLimits: this.scan.rateLimits,
        model: this.scan.model,
        toolCalls: this.scan.drainCalls(true),
      };
    } catch (err) {
      return this.fail(err instanceof Error ? err.message : String(err));
    }
  }

  private restart(): void {
    this.offset = 0;
    this.carry = "";
    this.decoder = new TextDecoder();
  }

  private fail(reason: string): CodexRolloutRead {
    if (!this.noted) {
      this.noted = true;
      try {
        this.onFailure(reason);
      } catch {
        // a log line never costs a turn
      }
    }
    return { compactions: [], context: undefined, rateLimits: undefined, model: undefined, toolCalls: [], failed: true };
  }
}

// ------------------------------------------------------------- silences

/**
 * What the rollout holds of one model silence (`model-silence.ts`): the
 * figures that tell a stream the CLI gave up on and retried from a model that
 * reasoned at length, or from the CLI running a tool of its own. Read off the
 * lines' own `timestamp`s (ISO, the CLI's clock, which is this container's):
 *
 * - `counts`: `token_count` lines stamped inside the gap, and `firstCountMs`,
 *   how far into it the first came. A request that completes writes one at its
 *   end; one stamped mid-gap is a request that ended inside it.
 * - `resent`: how many of them carry the thread's total unchanged from the
 *   count before (`total_token_usage`, whole): a request that added nothing,
 *   which is what a stream the CLI dropped at its idle timeout and retried
 *   leaves behind. `resentAtMs` says how far into the gap each was (the first
 *   `RESENT_KEPT`), so one 300 s in reads as the timeout whatever else the gap
 *   holds. The count right after a compaction is never one: a compaction
 *   resets the call's usage, not the thread's total.
 * - `compactions`: the CLI's compactions stamped inside the gap, which are
 *   the CLI's own work and can run past the threshold on their own.
 * - `outputTokens`, `reasoningTokens`: what the thread's total grew by from
 *   the last count at or before the gap's start to the last at or before its
 *   end and `settleMs` (the count of the response that ended it lands just
 *   after); null where either count is not in the tail read.
 * - `cliTools`: the CLI's own tool calls stamped inside the gap, by name (code
 *   mode's `exec` and `wait`; never ours, which the harness served).
 *
 * Untested against a live rollout's silence: the line shapes are the ones
 * this file reads elsewhere, off live threads (0.159.3–0.169.1; 0.178.0 in
 * source and over a loopback stub).
 */
export interface RolloutSilence {
  counts: number;
  firstCountMs: number | null;
  resent: number;
  resentAtMs: number[];
  compactions: number;
  outputTokens: number | null;
  reasoningTokens: number | null;
  cliTools: Record<string, number>;
}

/** One `token_count` line's stamp and thread total, or undefined. */
function stampedCountOfLine(line: string): { at: number; total: Record<string, unknown> } | undefined {
  if (!line.includes('"token_count"')) return undefined;
  let rec: unknown;
  try {
    rec = JSON.parse(line);
  } catch {
    return undefined;
  }
  const r = rec as { timestamp?: unknown; payload?: { type?: unknown; info?: { total_token_usage?: unknown } | null } } | null;
  if (r === null || r.payload?.type !== "token_count" || typeof r.timestamp !== "string") return undefined;
  const at = Date.parse(r.timestamp);
  const total = r.payload.info?.total_token_usage;
  if (!Number.isFinite(at) || total === null || typeof total !== "object") return undefined;
  return { at, total: total as Record<string, unknown> };
}

/** How many of a gap's resent counts keep their place in it (`RolloutSilence.resentAtMs`). */
export const RESENT_KEPT = 8;

/**
 * A `compacted` line's stamp (NaN when it has none), or undefined for any
 * other line. The line can pass 1.5 MB, so only its head is looked at: the
 * top-level `type` and `timestamp`, both before its `payload`.
 */
function compactedAtOfLine(line: string): number | undefined {
  const head = line.slice(0, 400);
  const p = head.indexOf('"payload"');
  const top = p < 0 ? head : head.slice(0, p);
  if (!top.includes('"type":"compacted"')) return undefined;
  const m = /"timestamp":"([^"]+)"/.exec(top);
  return m === null ? NaN : Date.parse(m[1]!);
}

/** A gap's figures off rollout lines in file order (`RolloutSilence`). Pure. */
export function silenceOfRolloutLines(lines: readonly string[], span: { start: number; end: number }, settleMs = 0): RolloutSilence {
  const out: RolloutSilence = { counts: 0, firstCountMs: null, resent: 0, resentAtMs: [], compactions: 0, outputTokens: null, reasoningTokens: null, cliTools: {} };
  let before: Record<string, unknown> | undefined;
  let prev: string | undefined;
  let after: Record<string, unknown> | undefined;
  /** A compaction since the last count: the next count's total is not a resend. */
  let compacted = false;
  const inGap = (at: number): boolean => at > span.start && at <= span.end;
  for (const line of lines) {
    const compactedAt = compactedAtOfLine(line);
    if (compactedAt !== undefined) {
      compacted = true;
      if (inGap(compactedAt)) out.compactions++;
      continue;
    }
    const item = toolItemOfLine(line);
    if (item !== undefined) {
      const p = item.payload;
      const name = str(p["name"]);
      const ours = str(p["namespace"])?.startsWith("mcp__") === true || name?.startsWith("mcp__") === true;
      const at = item.at === null ? NaN : Date.parse(item.at);
      if ((item.type === "custom_tool_call" || item.type === "function_call") && !ours && inGap(at)) {
        const key = name ?? "?";
        out.cliTools[key] = (out.cliTools[key] ?? 0) + 1;
      }
      continue;
    }
    const count = stampedCountOfLine(line);
    if (count === undefined) continue;
    const key = JSON.stringify(count.total);
    if (count.at <= span.start) before = count.total;
    if (count.at <= span.end + settleMs) after = count.total;
    if (inGap(count.at)) {
      out.counts++;
      out.firstCountMs ??= count.at - span.start;
      if (prev === key && !compacted) {
        out.resent++;
        if (out.resentAtMs.length < RESENT_KEPT) out.resentAtMs.push(count.at - span.start);
      }
    }
    prev = key;
    compacted = false;
  }
  const grew = (k: string): number | null => {
    const a = finite(after?.[k]);
    const b = finite(before?.[k]);
    return a === undefined || b === undefined ? null : a - b;
  };
  if (before !== undefined && after !== undefined) {
    out.outputTokens = grew("output_tokens");
    out.reasoningTokens = grew("reasoning_output_tokens");
  }
  return out;
}

/**
 * A gap's figures off the thread's rollout: a bounded tail read, widened once
 * when the first holds no count from before the gap. Async, so the read never
 * holds up a turn. Throws on an unreadable file; the caller says why.
 */
export async function silenceOfRollout(
  path: string,
  span: { start: number; end: number },
  o: { settleMs?: number; tailBytes?: number; wideBytes?: number } = {},
): Promise<RolloutSilence> {
  const read = async (bytes: number): Promise<{ lines: string[]; partialHead: boolean }> => {
    const file = Bun.file(path);
    const size = file.size;
    const from = Math.max(0, size - bytes);
    const lines = (await file.slice(from, size).text()).split("\n");
    if (from > 0) lines.shift();
    return { lines, partialHead: from > 0 };
  };
  const first = await read(o.tailBytes ?? ROLLOUT_TAIL_WIDE_BYTES);
  const found = silenceOfRolloutLines(first.lines, span, o.settleMs);
  const baseline = first.lines.some((l) => {
    const c = stampedCountOfLine(l);
    return c !== undefined && c.at <= span.start;
  });
  if (baseline || !first.partialHead) return found;
  const wide = await read(Math.max(o.tailBytes ?? ROLLOUT_TAIL_WIDE_BYTES, o.wideBytes ?? ROLLOUT_SILENCE_WIDE_BYTES));
  return silenceOfRolloutLines(wide.lines, span, o.settleMs);
}

/** The one widening of a silence's tail read: a compacted line alone can pass 1.5 MB. */
export const ROLLOUT_SILENCE_WIDE_BYTES = 16 * 1024 * 1024;

// ------------------------------------------------------------- deletion

/**
 * Rollouts are deleted when their thread is done with, never archived
 * (operator, 2026-10-16). The CLI keeps one per thread and never removes one;
 * a lane's volume filled twice. Nothing reads a rollout once its thread is
 * finished: what the driver takes from one — compactions, the last call's
 * context, the usage windows, the turn model — is on the trajectory by then,
 * and `exec resume` is only ever pointed at the thread the live episode is on,
 * because every resume of a run starts a new thread (`run.ts`, `resumedFresh`).
 * So:
 *
 * - the driver deletes its own: an old thread's when the episode moves to a
 *   new one, and every one at the episode's end, after the last read
 *   (`removeThreadRollouts`);
 * - the supervisor sweeps up after a runner killed outright: every rollout
 *   that is not the recorded thread of a run with a live owner, and that has
 *   not been written for `ROLLOUT_PRUNE_MIN_AGE_MS` (`pruneRollouts`).
 *
 * Only `sessions/YYYY/MM/DD/rollout-*.jsonl` files are deleted, then the date
 * directories they leave empty; never `auth.json` or the CLI's config. Neither
 * ever throws.
 *
 * The CLI's sqlite stores keep a thread after its rollout is gone, and
 * `thread_history_1.sqlite` holds every item of it: tens of MiB a day on a
 * freeplay stream, with no retention setting in the pinned CLI. So each thread
 * whose rollout either of the two just unlinked then goes through the CLI's own
 * `codex delete --force <thread>` (`deleteCodexThread`), which drops its rows
 * there and in `state_5.sqlite`. It is offered nothing else, so it can never
 * reach a thread the rollout rules keep. A delete that fails leaves the rows
 * behind and nothing revisits them; the space is the CLI's, never a run's.
 *
 * A thread whose rows are still there says "state db returned stale rollout
 * path for thread …" when the CLI next looks it up — the first `exec` of a new
 * thread does, once per old shell snapshot, while it clears those — which
 * `detectCodexFailure` does not classify.
 */

/** The thread a run is on: a sidecar in its run directory, rewritten by the driver when the thread changes. */
export const CODEX_THREAD_FILE = "codex-thread.json";

/** Record the thread a run is on now. Best effort: a failed write leaves the sweep's age floor as the guard. */
export function writeCodexThread(runDir: string, threadId: string, now = Date.now()): void {
  try {
    writeFileSync(join(runDir, CODEX_THREAD_FILE), `${JSON.stringify({ threadId, since: now })}\n`, "utf8");
  } catch {
    // a run directory that cannot be written has bigger problems; never a turn's
  }
}

/** The thread a run last recorded, or undefined when it recorded none. */
export function readCodexThread(runDir: string): string | undefined {
  try {
    const v = (JSON.parse(readFileSync(join(runDir, CODEX_THREAD_FILE), "utf8")) as { threadId?: unknown } | null)?.threadId;
    return typeof v === "string" && v.length > 0 ? v : undefined;
  } catch {
    return undefined;
  }
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/**
 * A rollout's file name as the pinned CLI parses it (`rollout_file_name.rs`):
 * `rollout-<YYYY-MM-DDTHH-MM-SS>-<thread>.jsonl`, or `…-<thread>_<rollout>.jsonl`
 * for a further rollout of the same thread (a revert, which exec never makes).
 */
const ROLLOUT_NAME = new RegExp(`^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-(${UUID})(?:_${UUID})?\\.jsonl$`, "i");

/** The thread a rollout file name belongs to, lowercased, or undefined for any other name. */
export function rolloutThreadId(name: string): string | undefined {
  return ROLLOUT_NAME.exec(name)?.[1]?.toLowerCase();
}

/** How long `codex delete` may take: it is ~60 ms, and a shared home's sqlite may be busy with a live run's writes. */
export const THREAD_DELETE_TIMEOUT_MS = 10_000;

const STRICT_THREAD_ID = new RegExp(`^${UUID}$`, "i");

/**
 * Delete one finished thread from the CLI's own stores with
 * `codex delete --force <thread>`, run as the driver runs the CLI: `env` is the
 * lane's child environment, `CODEX_HOME` included, stdin closed, a temp cwd.
 * It needs no login and no network (checked against the pinned CLI), and
 * succeeds whether or not the rollout is still there. Only a UUID is passed
 * (`--force` takes nothing else), and never without a `CODEX_HOME`: unset, the
 * CLI would fall back to `~/.codex`. Undefined on success, else why; never
 * throws, and a busy store or a hung CLI costs at most `timeoutMs`.
 */
export function deleteCodexThread(
  threadId: string,
  o: { bin?: string; env: Record<string, string>; timeoutMs?: number },
): string | undefined {
  if (!STRICT_THREAD_ID.test(threadId)) return `not a thread id: ${threadId}`;
  if ((o.env["CODEX_HOME"] ?? "").length === 0) return "no CODEX_HOME";
  const timeoutMs = o.timeoutMs ?? THREAD_DELETE_TIMEOUT_MS;
  try {
    const r = Bun.spawnSync({
      cmd: [o.bin ?? "codex", "delete", "--force", threadId],
      cwd: tmpdir(),
      env: o.env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      timeout: timeoutMs,
    });
    if (r.success) return undefined;
    if (r.exitedDueToTimeout === true) return `codex delete timed out after ${timeoutMs} ms`;
    const said = new TextDecoder().decode(r.stderr).trim().split("\n").at(-1)?.trim().slice(0, 200);
    return `codex delete exited ${r.exitCode ?? r.signalCode ?? "?"}${said ? `: ${said}` : ""}`;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** What a deletion removed; `error` is the first failure's message. */
export interface RolloutRemoval {
  files: number;
  bytes: number;
  errors: number;
  error?: string;
}

function failed(out: RolloutRemoval, err: unknown): void {
  out.errors++;
  out.error ??= err instanceof Error ? err.message : String(err);
}

const errCode = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

/** Unlink one regular file and count it; a symlink or anything else is left where it is. */
function unlinkRollout(path: string, out: RolloutRemoval): void {
  try {
    const st = lstatSync(path);
    if (!st.isFile()) return;
    unlinkSync(path);
    out.files++;
    out.bytes += st.size;
  } catch (err) {
    if (errCode(err) !== "ENOENT") failed(out, err);
  }
}

/** Delete every rollout of one thread under `<codexHome>/sessions`, whatever its age. Never throws. */
export function removeThreadRollouts(codexHome: string | undefined, threadId: string): RolloutRemoval {
  const out: RolloutRemoval = { files: 0, bytes: 0, errors: 0 };
  if (codexHome === undefined || codexHome.length === 0 || !THREAD_ID.test(threadId)) return out;
  const sessions = join(codexHome, "sessions");
  try {
    if (!lstatSync(sessions).isDirectory()) return out;
  } catch {
    return out; // no sessions directory: nothing was written
  }
  try {
    // The thread's own file, and any further rollout of it (`<thread>_<rollout>`).
    const glob = new Bun.Glob(`*/*/*/rollout-*-${threadId}{,_*}.jsonl`);
    for (const rel of glob.scanSync({ cwd: sessions, onlyFiles: true })) unlinkRollout(join(sessions, rel), out);
  } catch (err) {
    failed(out, err);
  }
  return out;
}

/**
 * How long a rollout must have gone unwritten before the sweep may delete one
 * no live run claims. It covers what ownership cannot see: the moment between
 * the CLI creating a thread's rollout and the driver recording the thread, a
 * failed sidecar write, and a `codex` session run by hand on the lane.
 */
export const ROLLOUT_PRUNE_MIN_AGE_MS = 2 * 60 * 60_000;

/** What a sweep did: files and bytes removed, rollouts kept, date directories removed, and the threads none of whose rollouts are left. */
export interface RolloutPrune extends RolloutRemoval {
  kept: number;
  dirs: number;
  threads: string[];
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** `YYYY/MM/DD` of today and yesterday, in UTC and in local time: the date directories the CLI may be writing into. */
function currentDays(now: number): string[] {
  const out = new Set<string>();
  for (const t of [now, now - 24 * 60 * 60_000]) {
    const d = new Date(t);
    out.add(`${d.getUTCFullYear()}/${pad2(d.getUTCMonth() + 1)}/${pad2(d.getUTCDate())}`);
    out.add(`${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`);
  }
  return [...out];
}

/**
 * The supervisor's sweep of one Codex home. A rollout goes when its thread is
 * not in `keep` (the recorded threads of every run with a live owner) AND it
 * has not been written for `minAgeMs`. A date directory goes when it is empty,
 * has not changed for as long, and is not today's or yesterday's or one of
 * their parents: the CLI creates the directory and then the file, so an empty
 * current one may be about to fill. Nothing under `sessions/` that is not a
 * date directory or a rollout is looked at. Never throws: a failure is counted
 * and the sweep goes on.
 */
export function pruneRollouts(codexHome: string, o: { keep: ReadonlySet<string>; now: number; minAgeMs?: number }): RolloutPrune {
  const out: RolloutPrune = { files: 0, bytes: 0, errors: 0, kept: 0, dirs: 0, threads: [] };
  const removed = new Set<string>();
  const stays = new Set<string>();
  const minAge = o.minAgeMs ?? ROLLOUT_PRUNE_MIN_AGE_MS;
  const keep = new Set([...o.keep].map((t) => t.toLowerCase()));
  const current = currentDays(o.now);
  const settled = (mtimeMs: number): boolean => o.now - mtimeMs >= minAge;
  const removeDirIfDone = (path: string, key: string): void => {
    if (current.some((day) => day === key || day.startsWith(`${key}/`))) return;
    try {
      if (readdirSync(path).length > 0 || !settled(lstatSync(path).mtimeMs)) return;
      rmdirSync(path);
      out.dirs++;
    } catch {
      // filled again in between, or already gone: not the sweep's to force
    }
  };
  const walk = (dir: string, key: string, depth: number): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (err) {
      if (errCode(err) !== "ENOENT") failed(out, err);
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      if (depth < 3) {
        if (!(depth === 0 ? /^\d{4}$/ : /^\d{2}$/).test(name)) continue;
        try {
          if (!lstatSync(path).isDirectory()) continue;
        } catch {
          continue;
        }
        const sub = key === "" ? name : `${key}/${name}`;
        walk(path, sub, depth + 1);
        removeDirIfDone(path, sub);
        continue;
      }
      const thread = rolloutThreadId(name);
      if (thread === undefined) continue;
      try {
        const st = lstatSync(path);
        if (!st.isFile()) continue;
        if (keep.has(thread) || !settled(st.mtimeMs)) {
          out.kept++;
          stays.add(thread);
          continue;
        }
      } catch (err) {
        if (errCode(err) !== "ENOENT") failed(out, err);
        continue;
      }
      const before = out.files;
      unlinkRollout(path, out);
      (out.files > before ? removed : stays).add(thread);
    }
  };
  try {
    walk(join(codexHome, "sessions"), "", 0);
  } catch (err) {
    failed(out, err);
  }
  out.threads = [...removed].filter((t) => !stays.has(t));
  return out;
}
