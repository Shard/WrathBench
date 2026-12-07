#!/usr/bin/env bun
/**
 * A scripted stand-in for the `claude` CLI, used by the claude-code
 * driver tests. It speaks the same stream-json protocol on stdin/stdout and,
 * crucially, really connects to the MCP server named in `--mcp-config` — so
 * the loopback-socket bridge and the runner's tool dispatch are exercised for
 * real. No model, no network, no subscription quota.
 *
 * Behaviour is picked with $WB_FAKE_MODE:
 *   tools       (default) one assistant text block + one run_snippet tool call
 *               per user message, then a `result`.
 *   limit       first turn ends with the CLI's usage-limit `result`.
 *   limit-exit  writes the usage-limit line to stderr and exits non-zero.
 *   model-credits
 *               first turn is the CLI's refusal of the model alone for usage
 *               credits: a typed API-error `assistant` envelope, then an
 *               errored `result`.
 *   silent      ends the turn with a `result` and no assistant output.
 *   stubborn    pauses the run with a usage-limit result, then ignores SIGTERM
 *               and keeps running: the shape that used to leave an orphaned CLI
 *               behind, because a pause tears down through shutdown() alone.
 *               Records its own pid and its MCP child's so the test can assert
 *               both are dead once the driver returns.
 *   wind-down   like long-turn, but when a tool call comes back refused it does
 *               what a well-behaved model does: stops calling tools and closes
 *               the turn with a `result` carrying usage and cost. The shape the
 *               wind-down grace exists to collect.
 *   wind-down-deaf
 *               like long-turn, but it ignores refusals and keeps hammering
 *               tools forever, so the grace expires and the CLI is killed.
 *   partial-messages
 *               the `--include-partial-messages` stream: `stream_event`
 *               envelopes around the `assistant` ones, each message's
 *               finished output count on its `message_delta`.
 *
 * $WB_FAKE_CALLS replaces the default turn's one `run_snippet` with a script:
 * a JSON array indexed by turn, each entry the `{name, arguments}` calls that
 * turn makes in order (none past the array's end). A fan-out run's script.
 *
 * $WB_FAKE_COMPACT_TURN=<n> adds a `compact_boundary` envelope at the start of
 * turn n, in any mode; $WB_FAKE_COMPACT_SUMMARY also writes its summary into
 * the session transcript, as the real CLI does.
 *
 * $WB_FAKE_SESSION_TURN=<n> names another session on the default turn's
 * `result` from turn n on, as a CLI that started a new session would.
 *
 * $WB_FAKE_ERROR_TURN=<n> ends the default turn n with an errored `result`
 * (`is_error`, an API error's words), as a CLI whose API call failed does.
 *
 * $WB_FAKE_CONTEXT_STEP=<tokens> makes the default turn's API call read that
 * many tokens per turn so far from the cache, and $WB_FAKE_CONTEXT_WINDOW
 * puts the model's window on the `result` envelope's `modelUsage`.
 *
 * $WB_FAKE_STALL_MS makes the default turn go quiet that long after its tool
 * results, but for a keep-alive `ping` and a `system` `api_retry` notice, before
 * the model speaks again.
 *
 * Everything it saw (argv, selected env, the system prompt, the MCP tool list,
 * the user messages) is written to $WB_FAKE_RECORD as JSON after every event.
 */

import { appendFileSync, mkdirSync } from "node:fs";

const argv = Bun.argv.slice(2);
const mode = Bun.env["WB_FAKE_MODE"] ?? "tools";
const recordPath = Bun.env["WB_FAKE_RECORD"];

function flagValue(name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

function variadic(name: string): string[] {
  const i = argv.indexOf(name);
  if (i < 0) return [];
  const out: string[] = [];
  for (let j = i + 1; j < argv.length; j++) {
    const a = argv[j]!;
    if (a.startsWith("--")) break;
    out.push(a);
  }
  return out;
}

const record: Record<string, unknown> = {
  pid: process.pid,
  mcpPid: null as number | null,
  argv,
  cwd: process.cwd(),
  systemPrompt: flagValue("--system-prompt"),
  effort: flagValue("--effort") ?? null,
  toolsFlag: argv.includes("--tools") ? (argv[argv.indexOf("--tools") + 1] ?? null) : null,
  allowedTools: variadic("--allowed-tools"),
  strictMcpConfig: argv.includes("--strict-mcp-config"),
  verbose: argv.includes("--verbose"),
  inputFormat: flagValue("--input-format"),
  outputFormat: flagValue("--output-format"),
  model: flagValue("--model"),
  env: {
    hasAnthropicApiKey: Bun.env["ANTHROPIC_API_KEY"] !== undefined,
    hasAnthropicAuthToken: Bun.env["ANTHROPIC_AUTH_TOKEN"] !== undefined,
    hasAwsBearer: Bun.env["AWS_BEARER_TOKEN_BEDROCK"] !== undefined,
    hasOauthToken: Bun.env["CLAUDE_CODE_OAUTH_TOKEN"] !== undefined,
    configDir: Bun.env["CLAUDE_CONFIG_DIR"] ?? null,
    // How `effort: "none"` reaches the CLI: a thinking budget of zero, no flag.
    maxThinkingTokens: Bun.env["MAX_THINKING_TOKENS"] ?? null,
    // How `compactWindow` reaches the CLI: env only, no flag.
    compactWindow: Bun.env["CLAUDE_CODE_AUTO_COMPACT_WINDOW"] ?? null,
    // The program loop's MCP tool timeout: env only, in milliseconds.
    mcpToolTimeout: Bun.env["MCP_TOOL_TIMEOUT"] ?? null,
  },
  // Every variable name the CLI was given — and so what the MCP bridge it
  // launches inherits. Names only, never values.
  envKeys: Object.keys(Bun.env).sort(),
  userMessages: [] as string[],
  mcpTools: [] as string[],
  toolResults: [] as unknown[],
};

function saveRecord(): void {
  if (recordPath !== undefined) Bun.write(recordPath, JSON.stringify(record, null, 2));
}

const out = Bun.stdout.writer();
function emit(obj: unknown): void {
  out.write(`${JSON.stringify(obj)}\n`);
  out.flush();
}

// ------------------------------------------------------------- MCP client

interface McpChild {
  call(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
}

async function startMcp(): Promise<McpChild | null> {
  const cfgPath = flagValue("--mcp-config");
  if (cfgPath === undefined) return null;
  const cfg = (await Bun.file(cfgPath).json()) as {
    mcpServers: Record<string, { command: string; args: string[] }>;
  };
  const first = Object.values(cfg.mcpServers)[0];
  if (first === undefined) return null;
  const proc = Bun.spawn({
    cmd: [first.command, ...first.args],
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  record["mcpPid"] = proc.pid;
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
  let nextId = 1;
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

emit({
  type: "system",
  subtype: "init",
  session_id: "fake-session",
  tools: (record["allowedTools"] as string[]) ?? [],
  mcp_servers: [{ name: "wrathbench", status: mcp === null ? "failed" : "connected" }],
  // The real CLI resolves an alias (`opus`) to an id (`claude-opus-5`) and
  // names the resolved one here, which is the whole reason the driver promotes
  // it onto the run. $WB_FAKE_RESOLVED_MODEL stands in for that resolution.
  model: Bun.env["WB_FAKE_RESOLVED_MODEL"] ?? record["model"] ?? "fake",
  apiKeySource: Bun.env["CLAUDE_CODE_OAUTH_TOKEN"] !== undefined ? "oauth" : "none",
  claude_code_version: Bun.env["WB_FAKE_CLI_VERSION"] ?? "0.0.0-fake",
});

if (mcp !== null) {
  await mcp.call("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "fake-claude", version: "0" } });
  const listed = (await mcp.call("tools/list")) as { result?: { tools?: { name: string }[] } };
  record["mcpTools"] = (listed.result?.tools ?? []).map((t) => t.name);
  // The whole `tools/list` result, as served: what a fan-out-1 golden hashes.
  record["mcpToolsList"] = listed.result ?? null;
}
saveRecord();

/**
 * The default turn's tool calls: $WB_FAKE_CALLS (a JSON array indexed by
 * turn, each entry a list of `{name, arguments}`) when it names this turn,
 * else the one `run_snippet` every default turn makes.
 */
function callsOf(turn: number): { name: string; arguments: Record<string, unknown> }[] {
  const spec = Bun.env["WB_FAKE_CALLS"];
  if (spec !== undefined) return (JSON.parse(spec) as { name: string; arguments: Record<string, unknown> }[][])[turn - 1] ?? [];
  return [{ name: "run_snippet", arguments: { code: `await sdk.say("turn ${turn}")` } }];
}

// ------------------------------------------------------------- turn loop

const decoder = new TextDecoder();
let buf = "";
let turn = 0;

for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  let idx: number;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (line.trim().length === 0) continue;
    const msg = JSON.parse(line) as { message?: { content?: { text?: string }[] } };
    const text = (msg.message?.content ?? []).map((c) => c.text ?? "").join("");
    (record["userMessages"] as string[]).push(text);
    turn++;
    saveRecord();

    // The CLI compacted its history at the start of this turn, which it
    // announces as a `compact_boundary` system envelope (the shape real runs
    // recorded on 2.1.239).
    if (Bun.env["WB_FAKE_COMPACT_TURN"] === String(turn)) {
      // The summary goes where the real CLI writes it: the session transcript
      // under CLAUDE_CONFIG_DIR, after the boundary and the two attachment
      // lines 2.1.293 puts between them.
      const summary = Bun.env["WB_FAKE_COMPACT_SUMMARY"];
      const configDir = Bun.env["CLAUDE_CONFIG_DIR"];
      if (summary !== undefined && configDir !== undefined) {
        mkdirSync(`${configDir}/projects/-tmp-fake`, { recursive: true });
        appendFileSync(
          `${configDir}/projects/-tmp-fake/fake-session.jsonl`,
          [
            { type: "system", subtype: "compact_boundary", uuid: "fake-compact", parentUuid: null },
            { type: "attachment", uuid: "fake-ctx", parentUuid: "fake-compact", attachment: { type: "session_context" } },
            { type: "attachment", uuid: "fake-date", parentUuid: "fake-ctx", attachment: { type: "date" } },
            { type: "user", uuid: "fake-summary", parentUuid: "fake-date", isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: "user", content: summary } },
          ]
            .map((l) => `${JSON.stringify(l)}\n`)
            .join(""),
        );
      }
      emit({
        type: "system",
        subtype: "compact_boundary",
        session_id: "fake-session",
        uuid: "fake-compact",
        compact_metadata: { trigger: "auto", pre_tokens: 80_412, post_tokens: 3_127, cumulative_dropped_tokens: 77_285, duration_ms: 41_000 },
      });
    }

    // The subscription's usage windows, as the pinned CLI frames them on the
    // stream (`rate_limit_event`): $WB_FAKE_RATE_LIMITS is a JSON array of
    // `rate_limit_info` objects indexed by turn (null for none). The overage
    // and credit fields ride along so a test can see the driver drop them.
    {
      const spec = Bun.env["WB_FAKE_RATE_LIMITS"];
      const info = spec !== undefined ? (JSON.parse(spec) as unknown[])[turn - 1] : undefined;
      if (info !== undefined && info !== null) {
        emit({
          type: "rate_limit_event",
          rate_limit_info: { ...(info as object), overageStatus: "allowed", isUsingOverage: false, canUserPurchaseCredits: true },
          uuid: `rl-${turn}`,
          session_id: "fake-session",
        });
      }
    }

    if (mode === "limit-exit" && turn === 1) {
      process.stderr.write("Claude AI usage limit reached|1780000000\n");
      saveRecord();
      process.exit(1);
    }

    if (mode === "stubborn" && turn === 1) {
      // Swallow the polite signal, then answer with the pause the driver acts
      // on. The pause path never calls killClaude: shutdown() is the only
      // thing standing between this process and an orphan.
      process.on("SIGTERM", () => {
        /* deliberately ignored */
      });
      emit({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        result: "Claude AI usage limit reached|1780000000",
        num_turns: 1,
        duration_ms: 5,
        session_id: "fake-session",
      });
      saveRecord();
      await new Promise(() => {
        /* never resolves: only a SIGKILL ends this */
      });
    }

    // The CLI's refusal of the model alone for usage credits: an `assistant`
    // envelope typed `model_requires_usage_credits` with its `rate_limit_info`
    // record ($WB_FAKE_REFUSAL_RESET, epoch s), then an errored `result` with
    // the 429's words ($WB_FAKE_REFUSAL_TEXT replaces them).
    if (mode === "model-credits" && turn === 1) {
      const text = Bun.env["WB_FAKE_REFUSAL_TEXT"] ?? "API Error: 429 You've reached your usage limit for this model. Switch to another model to keep going.";
      const reset = Bun.env["WB_FAKE_REFUSAL_RESET"];
      emit({
        type: "assistant",
        message: { id: "msg-refused", role: "assistant", content: [{ type: "text", text }] },
        session_id: "fake-session",
        error: "rate_limit",
        is_api_error_message: true,
        api_error: "model_requires_usage_credits",
        api_error_params: {
          rate_limit_info: {
            status: "rejected",
            ...(reset !== undefined ? { resetsAt: Number(reset) } : {}),
            rateLimitType: "seven_day_overage_included",
            overageStatus: "rejected",
            overageDisabledReason: "org_level_disabled",
          },
        },
      });
      emit({ type: "result", subtype: "success", is_error: true, result: text, num_turns: 1, duration_ms: 5, session_id: "fake-session" });
      continue;
    }

    if (mode === "limit" && turn === 1) {
      emit({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        result: "Claude AI usage limit reached|1780000000",
        num_turns: 1,
        duration_ms: 5,
        session_id: "fake-session",
      });
      continue;
    }

    // Winding down: the harness ends the episode under us, refuses every tool
    // call from then on, and waits for this `result`. `wind-down` obeys the
    // refusal; `wind-down-deaf` never does and has to be killed.
    if (mode === "wind-down" || mode === "wind-down-deaf") {
      emit({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "working" }] },
        session_id: "fake-session",
      });
      for (let i = 0; mcp !== null && i < 10_000; i++) {
        const res = (await mcp.call("tools/call", {
          name: "run_snippet",
          arguments: { code: `await sdk.say("inner ${i}")` },
        })) as { result?: { isError?: boolean; content?: { text?: string }[] } };
        // Every result, in order: the test asserts that once a refusal appears
        // nothing after it was executed.
        (record["toolResults"] as unknown[]).push(res["result"]);
        saveRecord();
        const refused = res.result?.isError === true && (res.result.content?.[0]?.text ?? "").includes("episode is over");
        if (refused && mode === "wind-down") {
          // What the grace is for: the turn closes properly, so the finished
          // output count and the metered cost actually land.
          emit({
            type: "result",
            subtype: "success",
            is_error: false,
            result: "stopping: the harness ended the episode",
            num_turns: 9,
            duration_ms: 4_242,
            duration_api_ms: 2_121,
            total_cost_usd: 1.25,
            usage: { input_tokens: 40, output_tokens: 20_000, cache_read_input_tokens: 900 },
            session_id: "fake-session",
          });
          saveRecord();
          // and then it stops calling tools and waits, exactly as the real CLI
          // does between turns. Only the driver's teardown ends this process.
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      continue;
    }

    // One driver turn that never ends on its own and keeps calling tools —
    // the shape the first real subscription run took (168 tool calls, 40
    // minutes, one turn). Only the harness can stop it.
    if (mode === "long-turn") {
      emit({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "working" }] },
        session_id: "fake-session",
      });
      for (let i = 0; mcp !== null && i < 10_000; i++) {
        const res = (await mcp.call("tools/call", {
          name: "run_snippet",
          arguments: { code: `await sdk.say("inner ${i}")` },
        })) as { result?: { isError?: boolean; content?: { text?: string }[] } };
        if (res.result?.isError === true && (res.result.content?.[0]?.text ?? "").includes("run terminated")) {
          saveRecord();
          process.exit(0);
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      continue;
    }

    // model output that merely talks about in-game limits: must not pause
    if (mode === "chatty-limit") {
      const prose =
        "I reached your bag limit, and the daily quest limit resets at midnight — usage limit reached in the inn.";
      emit({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: prose }] },
        session_id: "fake-session",
      });
      emit({ type: "result", subtype: "success", is_error: false, result: prose, num_turns: 1, session_id: "fake-session" });
      continue;
    }

    if (mode === "silent") {
      emit({ type: "result", subtype: "success", is_error: false, result: "", num_turns: 1, session_id: "fake-session" });
      continue;
    }

    // One API reply split across two assistant envelopes sharing a message.id,
    // the real CLI's shape for a text+tool_use turn — and its usage is a
    // RUNNING TOTAL, so the early envelope reports a fraction of the output the
    // final one does. Counting the first undercounted morning-opus-1 20x. It
    // must be counted once, from the last envelope.
    if (mode === "split-usage") {
      const partial = {
        input_tokens: 12,
        output_tokens: 1,
        cache_creation_input_tokens: 3,
        cache_read_input_tokens: 100,
      };
      const final = { ...partial, output_tokens: 7 };
      emit({
        type: "assistant",
        message: {
          id: `msg-${turn}`,
          role: "assistant",
          content: [{ type: "text", text: "thinking" }],
          usage: partial,
        },
        session_id: "fake-session",
      });
      emit({
        type: "assistant",
        message: {
          id: `msg-${turn}`,
          role: "assistant",
          content: [{ type: "tool_use", id: `tu-${turn}`, name: "mcp__wrathbench__run_snippet", input: { code: "1" } }],
          usage: final,
        },
        session_id: "fake-session",
      });
      emit({
        type: "result",
        subtype: "success",
        is_error: false,
        result: `turn ${turn} done`,
        num_turns: 1,
        usage: final,
        session_id: "fake-session",
      });
      continue;
    }

    // The 2.1.321 stream under `--include-partial-messages` (shapes from a
    // captured two-call turn): each API call's raw stream events arrive as
    // `stream_event` envelopes around the unchanged `assistant` ones, whose
    // usage is the `message_start` snapshot; the finished output count is on
    // the message's `message_delta`. Three messages: text + tool_use (16 at
    // the start, 52 finished, 9 of them thinking), one with neither text nor
    // a tool call (so no response entry), and a closing text whose delta's
    // wrapper names no message id. The flag gates the events, as on the real
    // CLI; $WB_FAKE_NO_STREAM_EVENTS drops them to compare the same turn.
    if (mode === "partial-messages") {
      const partial = argv.includes("--include-partial-messages") && Bun.env["WB_FAKE_NO_STREAM_EVENTS"] === undefined;
      const ev = (id: string | undefined, event: Record<string, unknown>): void => {
        if (!partial) return;
        emit({ type: "stream_event", event, session_id: "fake-session", parent_tool_use_id: null, uuid: `ev-${Math.random()}`, ...(id !== undefined ? { api_message_id: id } : {}) });
      };
      const opening = (out: number) => ({ input_tokens: 2, cache_creation_input_tokens: 30, cache_read_input_tokens: 3_000, output_tokens: out });
      const finished = (out: number, thinking: number) => ({ ...opening(out), output_tokens_details: { thinking_tokens: thinking } });
      const a = `msg-a-${turn}`;
      ev(a, { type: "message_start", message: { id: a, type: "message", role: "assistant", content: [], usage: opening(16) } });
      ev(a, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      ev(a, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "reading" } });
      emit({ type: "assistant", message: { id: a, role: "assistant", content: [{ type: "text", text: "reading" }], usage: opening(16) }, session_id: "fake-session" });
      ev(a, { type: "content_block_stop", index: 0 });
      ev(a, { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: `tu-${turn}`, name: "mcp__wrathbench__run_snippet", input: {} } });
      ev(a, { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"code": "1"}' } });
      emit({
        type: "assistant",
        message: { id: a, role: "assistant", content: [{ type: "tool_use", id: `tu-${turn}`, name: "mcp__wrathbench__run_snippet", input: { code: "1" } }], usage: opening(16) },
        session_id: "fake-session",
      });
      ev(a, { type: "content_block_stop", index: 1 });
      ev(a, { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: finished(52, 9) });
      ev(a, { type: "message_stop" });
      if (mcp !== null) {
        const res = await mcp.call("tools/call", { name: "run_snippet", arguments: { code: "1" } });
        (record["toolResults"] as unknown[]).push(res["result"]);
        saveRecord();
      }
      emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `tu-${turn}`, content: "ok" }] }, session_id: "fake-session" });
      const b = `msg-b-${turn}`;
      ev(b, { type: "message_start", message: { id: b, type: "message", role: "assistant", content: [], usage: opening(1) } });
      ev(b, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: finished(3, 3) });
      ev(b, { type: "message_stop" });
      const c = `msg-c-${turn}`;
      ev(c, { type: "message_start", message: { id: c, type: "message", role: "assistant", content: [], usage: opening(4) } });
      ev(c, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      ev(c, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } });
      emit({ type: "assistant", message: { id: c, role: "assistant", content: [{ type: "text", text: "done" }], usage: opening(4) }, session_id: "fake-session" });
      ev(c, { type: "content_block_stop", index: 0 });
      ev(undefined, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: finished(6, 0) });
      ev(c, { type: "message_stop" });
      emit({
        type: "result",
        subtype: "success",
        is_error: false,
        result: `turn ${turn} done`,
        num_turns: 3,
        usage: { input_tokens: 6, output_tokens: 61, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 90 },
        session_id: "fake-session",
      });
      continue;
    }

    emit({
      type: "assistant",
      // The real CLI hangs the usage of the API call that produced this message
      // off `message.usage`, in Anthropic's vocabulary: `input_tokens` counts
      // only what was neither read from nor written to the cache.
      message: {
        role: "assistant",
        content: [{ type: "text", text: `turn ${turn}: acting` }],
        usage: {
          input_tokens: 12,
          output_tokens: 7,
          cache_creation_input_tokens: 3,
          cache_read_input_tokens: Bun.env["WB_FAKE_CONTEXT_STEP"] !== undefined ? turn * Number(Bun.env["WB_FAKE_CONTEXT_STEP"]) : 100,
        },
      },
      session_id: "fake-session",
    });

    if (mcp !== null) {
      for (const [i, c] of callsOf(turn).entries()) {
        const id = i === 0 ? `tu-${turn}` : `tu-${turn}-${i}`;
        emit({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "tool_use", id, name: `mcp__wrathbench__${c.name}`, input: c.arguments }] },
          session_id: "fake-session",
        });
        const res = await mcp.call("tools/call", { name: c.name, arguments: c.arguments });
        (record["toolResults"] as unknown[]).push(res["result"]);
        saveRecord();
        emit({
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
          session_id: "fake-session",
        });
      }
    }

    // $WB_FAKE_STALL_MS: after the tool results, the stream goes quiet that long
    // but for the API's keep-alive and one retry notice, then the model speaks.
    if (Bun.env["WB_FAKE_STALL_MS"] !== undefined) {
      const ms = Number(Bun.env["WB_FAKE_STALL_MS"]);
      await new Promise((r) => setTimeout(r, ms / 2));
      emit({ type: "stream_event", event: { type: "ping" }, session_id: "fake-session", parent_tool_use_id: null, uuid: `ping-${turn}` });
      emit({ type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, retry_delay_ms: 500, error_status: 529, error: "overloaded", session_id: "fake-session" });
      await new Promise((r) => setTimeout(r, ms / 2));
      emit({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `turn ${turn}: after a pause` }] }, session_id: "fake-session" });
    }

    const errored = Bun.env["WB_FAKE_ERROR_TURN"] !== undefined && turn === Number(Bun.env["WB_FAKE_ERROR_TURN"]);
    emit({
      type: "result",
      subtype: errored ? "error_during_execution" : "success",
      is_error: errored,
      result: errored ? "API Error: 500 Internal server error" : `turn ${turn} done`,
      num_turns: 2,
      duration_ms: 12,
      duration_api_ms: 7,
      total_cost_usd: 0,
      usage: { input_tokens: 10, output_tokens: 5 },
      ...(Bun.env["WB_FAKE_CONTEXT_WINDOW"] !== undefined
        ? {
            modelUsage: {
              [Bun.env["WB_FAKE_RESOLVED_MODEL"] ?? (record["model"] as string | undefined) ?? "fake"]: {
                contextWindow: Number(Bun.env["WB_FAKE_CONTEXT_WINDOW"]),
                maxOutputTokens: 64_000,
              },
            },
          }
        : {}),
      session_id: Bun.env["WB_FAKE_SESSION_TURN"] !== undefined && turn >= Number(Bun.env["WB_FAKE_SESSION_TURN"]) ? "fake-session-2" : "fake-session",
    });
  }
}
saveRecord();
