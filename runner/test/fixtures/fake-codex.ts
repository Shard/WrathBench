#!/usr/bin/env bun
/**
 * A scripted stand-in for the `codex` CLI, used by the codex driver tests. It
 * speaks `codex exec --json`'s event JSONL on stdout, reads its prompt from
 * stdin to EOF (the `-` positional), exits at the end of the turn like the
 * real CLI, honours `exec resume <thread_id>`, and — crucially — really
 * launches the MCP server named in the `-c mcp_servers.*` overrides, so the
 * loopback bridge and the runner's tool dispatch are exercised for real. No
 * model, no network, no subscription quota.
 *
 * Behaviour is picked with $WB_FAKE_MODE:
 *   tools        (default) one agent_message + one run_snippet tool call per
 *                turn, then `turn.completed` with usage, exit 0.
 *   limit        `turn.failed` with the CLI's usage-limit message, exit 1 (the
 *                turn's rollout is written first when $WB_FAKE_ROLLOUT says).
 *   policy       `turn.failed` with the CLI's own fallback sentence for a
 *                misalignment stop ("…misalignment policy violation.").
 *   retry-429    an `error` retry notice ("Reconnecting... 1/5 (… 429 …)"),
 *                then the turn completes normally.
 *   retry-exhausted
 *                retry notices, then a `turn.failed` whose message is the last
 *                notice's (exec falls back to it when the turn names none).
 *   reroute      like tools, plus the `error` item exec prints for a
 *                server-side model reroute.
 *   flaky        the first turn fails with a transient message, later ones work.
 *   limit-stderr the usage-limit line on stderr, exit 1, no events.
 *   silent       `turn.completed` with no items at all.
 *   chatty-limit an agent_message that merely talks about limits.
 *   stubborn     a usage-limit failure, then ignores SIGTERM and never exits.
 *   long-turn    never closes its turn; keeps calling run_snippet until refused
 *                with "run terminated", then exits.
 *   wind-down    like long-turn, but a refusal saying "episode is over" makes
 *                it stop, close the turn with `turn.completed` + usage, and exit.
 *   wind-down-deaf
 *                like long-turn, but ignores refusals forever.
 *   regress      like tools, but from the third turn on the thread total
 *                reads as though the second turn never happened — LOWER at
 *                the third than at the second, as after a resume that lost
 *                turns — and grows from there.
 *   new-thread   like tools, but every turn starts a thread of its own, even
 *                when resumed (`WB_FAKE_THREAD_ID` + the turn number).
 *   enospc       like tools, but stderr carries the CLI's rollout-write
 *                failure on a full disk while the turn still completes.
 *   capacity     the provider turns the request away: an `error` and a
 *                `turn.failed` saying "Selected model is at capacity…", exit 1,
 *                on the first $WB_FAKE_CAPACITY_TURNS turns (every turn when
 *                unset), then like tools.
 *   items        like tools, plus items of exec's other types, which the
 *                driver acts on nowhere: a command execution, a collaboration
 *                tool call (with a body long enough to be cut), an `error`
 *                item that is not a reroute, and an empty agent message.
 *
 * $WB_FAKE_CALLS replaces the default turn's one `run_snippet` with a script:
 * a JSON array indexed by turn, each entry the `{name, arguments}` calls that
 * turn makes in order (none past the array's end). A fan-out run's script.
 * A call with `background: true` is sent and never waited for, as code mode
 * leaves one running when the turn ends; the turn goes on 300 ms later.
 *
 * $WB_FAKE_STALL_MS makes the default turn go quiet before its first item, as
 * a retried dead stream, and stamps that on the rollout (`stall`).
 *
 * $WB_FAKE_ROLLOUT makes the default turn write the thread's rollout as well
 * (`writeRollout`), compactions, the turn's `turn_context` and the
 * subscription's `rate_limits` included.
 *
 * Failures are what real exec prints: `{type, message}` or
 * `{type:"turn.failed", error:{message}}`, details appended in parentheses —
 * never the server's `codexErrorInfo`, which exec does not carry.
 *
 * `turn.completed.usage` is the THREAD's running total, as the real CLI's
 * is: each completed turn on a thread adds `PER_TURN` to it.
 *
 * Everything it saw is written to $WB_FAKE_RECORD as JSON after every event.
 * `--version` prints a version line and exits, as the real CLI does.
 * `delete --force <thread>` appends `{argv, codexHome}` to `$WB_FAKE_RECORD`
 * plus `.deletes.jsonl` (never the record's `argvs`) and exits 0, or 1 with the
 * real CLI's words when `$WB_FAKE_DELETE` is `fail`.
 */

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";

const argv = Bun.argv.slice(2);
const mode = Bun.env["WB_FAKE_MODE"] ?? "tools";
const recordPath = Bun.env["WB_FAKE_RECORD"];

if (argv[0] === "--version") {
  console.log("codex-cli 0.0.0-fake");
  process.exit(0);
}

if (argv[0] === "delete") {
  if (recordPath !== undefined) {
    appendFileSync(`${recordPath}.deletes.jsonl`, `${JSON.stringify({ argv, codexHome: Bun.env["CODEX_HOME"] ?? null })}\n`);
  }
  if (Bun.env["WB_FAKE_DELETE"] === "fail") {
    console.error("Error: failed to delete session");
    process.exit(1);
  }
  console.log(`Deleted session ${argv[argv.length - 1]}.`);
  process.exit(0);
}

function flagValue(name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

/** Every `-c key=value` override, as a map. */
function overrides(): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== "-c") continue;
    const kv = argv[i + 1] ?? "";
    const eq = kv.indexOf("=");
    if (eq > 0) out[kv.slice(0, eq)] = kv.slice(eq + 1);
  }
  return out;
}

function disabled(): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) if (argv[i] === "--disable") out.push(argv[i + 1] ?? "");
  return out;
}

/** A TOML basic string back to its value (only the escapes the driver emits). */
function unToml(s: string): string {
  if (!s.startsWith('"')) return s;
  return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

const cfg = overrides();
const resumed = argv[0] === "exec" && argv[1] === "resume";
const threadArg = resumed ? argv[2] : undefined;
const baseThreadId = threadArg ?? Bun.env["WB_FAKE_THREAD_ID"] ?? "fake-thread";
const instructionsPath = cfg["model_instructions_file"] !== undefined ? unToml(cfg["model_instructions_file"]) : undefined;

/** The record accumulates ACROSS processes: each turn is a new one. */
async function loadRecord(): Promise<Record<string, unknown>> {
  if (recordPath !== undefined) {
    try {
      return (await Bun.file(recordPath).json()) as Record<string, unknown>;
    } catch {
      // first process
    }
  }
  return {
    pids: [] as number[],
    mcpPids: [] as number[],
    argvs: [] as string[][],
    threadArgs: [] as (string | null)[],
    userMessages: [] as string[],
    mcpTools: [] as string[],
    toolResults: [] as unknown[],
    threadTurns: {} as Record<string, number>,
  };
}
const record = await loadRecord();
(record["pids"] as number[]).push(process.pid);
(record["argvs"] as string[][]).push(argv);
(record["threadArgs"] as (string | null)[]).push(threadArg ?? null);
record["cwd"] = process.cwd();
record["model"] = flagValue("-m") ?? null;
record["effort"] = cfg["model_reasoning_effort"] !== undefined ? unToml(cfg["model_reasoning_effort"]) : null;
// Raw, not unquoted: the CLI reads it as a TOML integer, so a quoted value is a bug.
record["autoCompactLimit"] = cfg["model_auto_compact_token_limit"] ?? null;
record["sandboxMode"] =cfg["sandbox_mode"] !== undefined ? unToml(cfg["sandbox_mode"]) : null;
record["approvalPolicy"] = cfg["approval_policy"] !== undefined ? unToml(cfg["approval_policy"]) : null;
record["webSearch"] = cfg["web_search"] !== undefined ? unToml(cfg["web_search"]) : null;
record["mcpApproval"] = cfg["mcp_servers.wrathbench.default_tools_approval_mode"] !== undefined ? unToml(cfg["mcp_servers.wrathbench.default_tools_approval_mode"]) : null;
record["disabled"] = disabled();
record["json"] = argv.includes("--json");
record["ignoreUserConfig"] = argv.includes("--ignore-user-config");
record["skipGitRepoCheck"] = argv.includes("--skip-git-repo-check");
record["promptPositional"] = argv[argv.length - 1];
record["instructionsPath"] = instructionsPath ?? null;
record["instructions"] = instructionsPath !== undefined ? await Bun.file(instructionsPath).text() : null;
record["env"] = {
  codexHome: Bun.env["CODEX_HOME"] ?? null,
  hasCodexApiKey: Bun.env["CODEX_API_KEY"] !== undefined,
  hasCodexAccessToken: Bun.env["CODEX_ACCESS_TOKEN"] !== undefined,
  hasCodexHome2: Bun.env["CODEX_HOME_2"] !== undefined,
  hasOpenAiApiKey: Bun.env["OPENAI_API_KEY"] !== undefined,
  hasOpenAiBaseUrl: Bun.env["OPENAI_BASE_URL"] !== undefined,
  hasAnthropicApiKey: Bun.env["ANTHROPIC_API_KEY"] !== undefined,
  hasOauthToken: Bun.env["CLAUDE_CODE_OAUTH_TOKEN"] !== undefined,
  hasAwsBearer: Bun.env["AWS_BEARER_TOKEN_BEDROCK"] !== undefined,
  hasDbPassword: Bun.env["WRATHBENCH_DB_PASSWORD"] !== undefined,
};
// Every variable name the CLI was given — and so what the MCP bridge it
// launches inherits. Names only, never values.
record["envKeys"] = Object.keys(Bun.env).sort();

function saveRecord(): void {
  // Synchronously: an async write still in flight could land after a later
  // one, and the next turn's process reads this file back (`threadTurns`).
  if (recordPath !== undefined) writeFileSync(recordPath, JSON.stringify(record, null, 2));
}

const out = Bun.stdout.writer();
function emit(obj: unknown): void {
  out.write(`${JSON.stringify(obj)}\n`);
  out.flush();
}

// ------------------------------------------------------------- the prompt

// The real CLI reads stdin to EOF when the prompt is `-`. So does this.
const prompt = await new Response(Bun.stdin.stream()).text();
(record["userMessages"] as string[]).push(prompt);
saveRecord();

// ------------------------------------------------------------- MCP client

interface McpChild {
  call(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
}

async function startMcp(): Promise<McpChild | null> {
  const command = cfg["mcp_servers.wrathbench.command"];
  const args = cfg["mcp_servers.wrathbench.args"];
  if (command === undefined || args === undefined) return null;
  const argList = (JSON.parse(args) as string[]).map(String);
  const proc = Bun.spawn({
    cmd: [unToml(command), ...argList],
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  (record["mcpPids"] as number[]).push(proc.pid);
  const pending = new Map<number, (v: Record<string, unknown>) => void>();
  void (async () => {
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of proc.stdout) {
      buf += decoder.decode(chunk, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (line.trim().length === 0) continue;
        const msg = JSON.parse(line) as { id?: number };
        if (typeof msg.id === "number") pending.get(msg.id)?.(msg as Record<string, unknown>);
      }
    }
  })();
  let nextId = 0;
  return {
    call(method, params) {
      const id = nextId++;
      const promise = new Promise<Record<string, unknown>>((resolve) => pending.set(id, resolve));
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      proc.stdin.flush();
      return promise;
    },
  };
}

const mcp = await startMcp();
if (mcp !== null) {
  await mcp.call("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "codex-mcp-client", title: "Codex", version: "0.0.0-fake" },
  });
  const listed = (await mcp.call("tools/list")) as { result?: { tools?: { name: string }[] } };
  record["mcpTools"] = (listed.result?.tools ?? []).map((t) => t.name);
  // The whole `tools/list` result this process was served, one per turn: what a fan-out-1 golden hashes.
  record["mcpToolsLists"] = [...((record["mcpToolsLists"] as unknown[] | undefined) ?? []), listed.result ?? null];
}
saveRecord();

const turn = (record["userMessages"] as string[]).length;
const threadId = mode === "new-thread" ? `${Bun.env["WB_FAKE_THREAD_ID"] ?? "fake-thread"}-${turn}` : baseThreadId;
emit({ type: "thread.started", thread_id: threadId });
emit({ type: "turn.started" });

/** One turn's tokens. What `turn.completed` reports is the thread's total so far (`threadUsage`). */
const PER_TURN = { input_tokens: 1916, cached_input_tokens: 1408, cache_write_input_tokens: 0, output_tokens: 157, reasoning_output_tokens: 128 };
/** The thread total after this turn: every completed turn on the thread, this one included. */
function threadUsage(): typeof PER_TURN {
  const turns = record["threadTurns"] as Record<string, number>;
  const n = (turns[threadId] ?? 0) + 1;
  turns[threadId] = n;
  saveRecord();
  // `regress`: from the third turn on, the total reads as though the second never happened.
  const k = mode === "regress" && n >= 3 ? n - 2 : n;
  return {
    input_tokens: PER_TURN.input_tokens * k,
    cached_input_tokens: PER_TURN.cached_input_tokens * k,
    cache_write_input_tokens: 0,
    output_tokens: PER_TURN.output_tokens * k,
    reasoning_output_tokens: PER_TURN.reasoning_output_tokens * k,
  };
}

/** One MCP tool call, as the real CLI reports it: an item started, then completed. A `run_snippet` saying `inner <i>` unless the call is named. */
async function callTool(i: number, call?: { name: string; arguments: Record<string, unknown> }): Promise<{ isError?: boolean; content?: { text?: string }[] } | undefined> {
  const tool = call?.name ?? "run_snippet";
  const args = call?.arguments ?? { code: `await sdk.say("inner ${i}")` };
  emit({ type: "item.started", item: { id: `item_${i}`, type: "mcp_tool_call", server: "wrathbench", tool, arguments: args, result: null, error: null, status: "in_progress" } });
  const res = (await mcp!.call("tools/call", { name: tool, arguments: args })) as {
    result?: { isError?: boolean; content?: { text?: string }[] };
  };
  (record["toolResults"] as unknown[]).push(res["result"]);
  saveRecord();
  emit({ type: "item.completed", item: { id: `item_${i}`, type: "mcp_tool_call", server: "wrathbench", tool, arguments: args, result: res.result ?? null, error: null, status: "completed" } });
  return res.result;
}

/** A failure as exec prints one (0.159.3, 0.163.0, 0.169.1 and 0.178.0): the message alone, any details in parentheses. */
function fail(kind: "turn.failed" | "error", message: string, details?: string): void {
  const text = details !== undefined && details.length > 0 ? `${message} (${details})` : message;
  emit(kind === "error" ? { type: "error", message: text } : { type: "turn.failed", error: { message: text } });
}

switch (mode) {
  case "limit":
    writeRollout();
    // The CLI's own words; $WB_FAKE_LIMIT_TEXT gives the "Try again at …" a test wants.
    fail("turn.failed", Bun.env["WB_FAKE_LIMIT_TEXT"] ?? "You’ve hit your usage limit. Try again later.");
    saveRecord();
    process.exit(1);
  case "policy":
    // The CLI's own fallback sentence (codex-api responses_error.rs).
    fail("turn.failed", "This request was blocked due to a misalignment policy violation.");
    process.exit(1);
  case "retry-429":
    fail("error", "Reconnecting... 1/5", "unexpected status 429 Too Many Requests: rate limit reached");
    break;
  case "retry-exhausted":
    fail("error", "Reconnecting... 4/5", "unexpected status 429 Too Many Requests");
    fail("error", "Reconnecting... 5/5", "unexpected status 429 Too Many Requests");
    fail("turn.failed", "Reconnecting... 5/5", "unexpected status 429 Too Many Requests");
    saveRecord();
    process.exit(1);
  case "limit-stderr":
    process.stderr.write("ERROR: usage limit reached for this account\n");
    saveRecord();
    process.exit(1);
  case "capacity": {
    const n = Bun.env["WB_FAKE_CAPACITY_TURNS"];
    if (n === undefined || turn <= Number(n)) {
      fail("error", "Selected model is at capacity. Please try a different model.");
      fail("turn.failed", "Selected model is at capacity. Please try a different model.");
      saveRecord();
      process.exit(1);
    }
    break;
  }
  case "flaky":
    if (turn === 1) {
      fail("turn.failed", "stream disconnected before completion");
      process.exit(1);
    }
    break;
  case "stubborn": {
    process.on("SIGTERM", () => {
      /* deliberately ignored */
    });
    fail("turn.failed", "You've hit your usage limit.");
    saveRecord();
    await new Promise(() => {
      /* never resolves: only a SIGKILL ends this */
    });
    break;
  }
  case "silent":
    emit({ type: "turn.completed", usage: threadUsage() });
    saveRecord();
    process.exit(0);
  case "chatty-limit": {
    const prose =
      "I reached your bag limit, and the daily quest limit resets at midnight — usage limit reached in the inn, rate limit on the auction house.";
    emit({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: prose } });
    emit({ type: "turn.completed", usage: threadUsage() });
    process.exit(0);
  }
  case "long-turn":
  case "wind-down":
  case "wind-down-deaf": {
    emit({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "working" } });
    for (let i = 1; mcp !== null && i < 10_000; i++) {
      const res = await callTool(i);
      const text = res?.content?.[0]?.text ?? "";
      if (mode === "long-turn" && res?.isError === true && text.includes("run terminated")) {
        saveRecord();
        process.exit(0);
      }
      if (mode === "wind-down" && res?.isError === true && text.includes("episode is over")) {
        emit({ type: "item.completed", item: { id: "item_final", type: "agent_message", text: "stopping: the harness ended the episode" } });
        emit({ type: "turn.completed", usage: { ...threadUsage(), output_tokens: 20_000 } });
        saveRecord();
        process.exit(0);
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    process.exit(0);
  }
  case "enospc":
    process.stderr.write(
      "2026-01-01T00:00:00Z ERROR codex_core::rollout: failed to record rollout items: No space left on device (os error 28)\n",
    );
    break;
  default:
    break;
}

/** A usage window as the rollout writes it: epoch SECONDS for the reset. */
interface FakeWindow {
  used_percent: number;
  window_minutes: number | null;
  resets_at: number | null;
}

/**
 * $WB_FAKE_ROLLOUT, a JSON array indexed by turn: `{ total, compact?: { pre,
 * post, message? }, model?, rateLimits? }`. Each turn appends to the thread's
 * rollout under $CODEX_HOME what the real CLI writes there — the turn's
 * `turn_context` naming `model` when the entry has one, a compaction's four
 * lines when the entry has one (0.159.3's remote shape: an empty `message`
 * and an encrypted item; `message` puts a readable summary there instead),
 * then the turn's last `token_count` — so the driver's rollout follower reads
 * it after the process exits. `rateLimits` (`{ primary, secondary }`, or
 * null as the CLI sometimes writes) rides on every `token_count`, with the
 * fields the driver must never keep (`credits`, `plan_type`) beside it.
 * `codeMode` writes a code-mode turn's tool calls first (`codeModeLines`).
 */
/**
 * A code-mode turn's response items as 0.163.0 writes them (read off a live
 * GPT-6 thread, metadata trimmed): an `exec` and its output; a `wait`, a
 * function tool; a `view_image` whose output is an image; one of our MCP tools
 * as the CLI writes it, in its `mcp__wrathbench` namespace; an `exec` whose
 * input is longer than a record keeps and whose output never came; and a
 * reasoning item that mentions every marker without being a call.
 */
function codeModeLines(): string[] {
  const ts = "2026-10-14T00:00:01.000Z";
  const item = (payload: Record<string, unknown>): string =>
    JSON.stringify({ timestamp: ts, type: "response_item", payload: { ...payload, internal_chat_message_metadata_passthrough: { turn } } });
  return [
    item({ type: "reasoning", summary: [{ type: "summary_text", text: 'about "custom_tool_call" and "function_call" and "token_count"' }] }),
    item({ type: "custom_tool_call", id: "ctc_1", status: "completed", call_id: `call_exec_${turn}`, name: "exec", input: "text(ALL_TOOLS.map(t => t.name));\n" }),
    item({
      type: "custom_tool_call_output",
      id: "ctco_1",
      call_id: `call_exec_${turn}`,
      output: [
        { type: "input_text", text: "Script completed\nWall time 0.0 seconds\nOutput:\n" },
        { type: "input_text", text: '["mcp__wrathbench__run_snippet"]' },
      ],
    }),
    item({ type: "function_call", id: "fc_1", name: "wait", arguments: '{"cell_id":"12","yield_time_ms":100000}', call_id: `call_wait_${turn}` }),
    item({ type: "function_call_output", id: "fco_1", call_id: `call_wait_${turn}`, output: [{ type: "input_text", text: "Script completed" }] }),
    item({ type: "function_call", id: "fc_2", name: "view_image", arguments: '{"path":"/etc/hostname"}', call_id: `call_img_${turn}` }),
    item({ type: "function_call_output", id: "fco_2", call_id: `call_img_${turn}`, output: [{ type: "input_image", image_url: `data:image/png;base64,${"A".repeat(5_000)}` }] }),
    item({ type: "function_call", id: "fc_3", name: "run_snippet", namespace: "mcp__wrathbench", arguments: '{"code":"1"}', call_id: `call_mcp_${turn}` }),
    item({ type: "function_call_output", id: "fco_3", call_id: `call_mcp_${turn}`, output: "ok" }),
    item({ type: "custom_tool_call", id: "ctc_2", status: "completed", call_id: `call_long_${turn}`, name: "exec", input: "x".repeat(6_000) }),
  ];
}

function writeRollout(): void {
  const spec = Bun.env["WB_FAKE_ROLLOUT"];
  const home = Bun.env["CODEX_HOME"];
  if (spec === undefined || home === undefined) return;
  const entry = (
    JSON.parse(spec) as {
      total: number;
      compact?: { pre: number; post: number; message?: string };
      model?: string;
      rateLimits?: { primary?: FakeWindow | null; secondary?: FakeWindow | null } | null;
      codeMode?: true;
    }[]
  )[turn - 1];
  if (entry === undefined) return;
  const dir = `${home}/sessions/2026/10/14`;
  mkdirSync(dir, { recursive: true });
  const rateLimits =
    entry.rateLimits === undefined
      ? {}
      : {
          rate_limits:
            entry.rateLimits === null
              ? null
              : {
                  limit_id: "codex",
                  limit_name: null,
                  primary: entry.rateLimits.primary ?? null,
                  secondary: entry.rateLimits.secondary ?? null,
                  credits: { has_credits: true, unlimited: false, balance: "fake-balance" },
                  individual_limit: null,
                  spend_control_reached: null,
                  plan_type: "fake-plan",
                  rate_limit_reached_type: null,
                },
        };
  const count = (total: number, input = total): string =>
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: { last_token_usage: { input_tokens: input, output_tokens: total - input, total_tokens: total }, model_context_window: 475_000 },
        ...rateLimits,
      },
    });
  const lines: string[] = [];
  if (entry.model !== undefined) {
    lines.push(JSON.stringify({ type: "turn_context", payload: { turn_id: `turn-${turn}`, cwd: "/tmp/fake", approval_policy: "never", model: entry.model, summary: "auto" } }));
  }
  if (entry.codeMode === true) lines.push(...codeModeLines());
  if (entry.compact !== undefined) {
    lines.push(
      count(entry.compact.pre),
      JSON.stringify({
        type: "compacted",
        payload: {
          message: entry.compact.message ?? "",
          replacement_history: [
            { type: "message", role: "user", content: [{ type: "input_text", text: `[turn ${turn}]\n\n== state ==` }] },
            { type: "compaction", encrypted_content: "gAAAAfake" },
          ],
          window_number: 1,
          latest_token_usage_record: { usage: { input_tokens: entry.compact.pre } },
        },
      }),
      count(entry.compact.post, 0),
      JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item: { type: "ContextCompaction" }, started_at_ms: 1_000, completed_at_ms: 120_000 } }),
    );
  }
  lines.push(count(entry.total));
  appendFileSync(`${dir}/rollout-2026-10-14T00-00-00-${threadId}.jsonl`, `${lines.join("\n")}\n`);
}

/**
 * $WB_FAKE_STALL_MS: the default turn goes quiet that long before its first
 * item, as a stream the CLI gave up on and retried. Under $CODEX_HOME the
 * thread's rollout gets what the CLI writes of it, each line stamped: the
 * thread's total as the request before left it (stamped a minute back, since
 * this process starts after the gap does), the same total again halfway through (the
 * dropped request, which added nothing) with the CLI's second retry notice on
 * stdout (its first prints none), and after the gap the total grown by the
 * response that ended it.
 */
async function stall(ms: number): Promise<void> {
  const home = Bun.env["CODEX_HOME"];
  const total = (out: number, reasoning: number) => ({ input_tokens: 5_000, cached_input_tokens: 4_000, output_tokens: out, reasoning_output_tokens: reasoning, total_tokens: 5_000 + out });
  const count = (t: ReturnType<typeof total>, at = Date.now()): string =>
    JSON.stringify({ timestamp: new Date(at).toISOString(), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: t, last_token_usage: t, model_context_window: 475_000 } } });
  const write = (line: string): void => {
    if (home === undefined) return;
    const dir = `${home}/sessions/2026/10/14`;
    mkdirSync(dir, { recursive: true });
    appendFileSync(`${dir}/rollout-2026-10-14T00-00-00-${threadId}.jsonl`, `${line}\n`);
  };
  // The thread's total as the request before this one left it, a minute ago.
  write(count(total(300, 200), Date.now() - 60_000));
  await new Promise((r) => setTimeout(r, ms / 2));
  write(count(total(300, 200)));
  fail("error", "Reconnecting... 2/5", "stream disconnected before completion: idle timeout waiting for websocket");
  await new Promise((r) => setTimeout(r, ms / 2));
  write(count(total(900, 650)));
}
if (Bun.env["WB_FAKE_STALL_MS"] !== undefined) await stall(Number(Bun.env["WB_FAKE_STALL_MS"]));

// tools (and flaky after its first turn): text, one tool call, text, done
emit({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: `turn ${turn}: acting` } });
if (mode === "reroute") {
  emit({ type: "item.completed", item: { id: "item_r", type: "error", message: "model rerouted: gpt-5.5 -> gpt-5.5-mini (HighRiskCyberActivity)" } });
}
if (mode === "items") {
  emit({ type: "item.completed", item: { id: "item_c", type: "command_execution", command: "cat /etc/hostname", aggregated_output: "fakehost\n", exit_code: 0, status: "completed" } });
  emit({
    type: "item.completed",
    item: { id: "item_k", type: "collab_tool_call", tool: "spawn_agent", prompt: "x".repeat(5_000), receiver_thread_ids: [], status: "completed" },
  });
  emit({ type: "item.completed", item: { id: "item_e", type: "error", message: "something the CLI wanted said" } });
  emit({ type: "item.completed", item: { id: "item_m", type: "agent_message", text: "" } });
  // Shapes 0.178.0 added (`codex-rs/exec/src/exec_events.rs` at rust-v0.178.0): a
  // tool attempt named but never its input or output, an error item's
  // `severity`, and an agent message's `phase`.
  emit({ type: "item.completed", item: { id: "item_t", type: "tool_call", tool: "view_image" } });
  emit({ type: "item.completed", item: { id: "item_w", type: "error", message: "a warning the CLI printed", severity: "warning" } });
  emit({ type: "item.completed", item: { id: "item_p", type: "agent_message", text: "a commentary line", phase: "commentary" } });
}
if (mcp !== null) {
  // $WB_FAKE_CALLS: a JSON array indexed by turn, each entry the `{name, arguments}` calls that turn makes.
  const spec = Bun.env["WB_FAKE_CALLS"];
  if (spec === undefined) await callTool(1);
  else
    for (const [i, c] of ((JSON.parse(spec) as { name: string; arguments: Record<string, unknown>; background?: boolean }[][])[turn - 1] ?? []).entries()) {
      if (c.background !== true) await callTool(i + 1, c);
      else {
        void callTool(i + 1, c);
        await new Promise((r) => setTimeout(r, 300));
      }
    }
}
emit({ type: "item.completed", item: { id: "item_2", type: "agent_message", text: `turn ${turn} done` } });
writeRollout();
emit({ type: "turn.completed", usage: threadUsage() });
saveRecord();
process.exit(0);
