import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claudeSilenceEvent } from "../src/adapter-claude";
import { codexSilenceEvent } from "../src/adapter-codex";
import { silenceOfRollout, silenceOfRolloutLines } from "../src/codex-rollout";
import { MODEL_SILENCE_MS, ModelSilence } from "../src/model-silence";
import { tempDirs } from "./fixtures/temp-dirs";

const tmp = tempDirs();

function tracker(o: { thresholdMs?: number; detail?: ConstructorParameters<typeof ModelSilence>[0]["detail"]; detailDelayMs?: number } = {}) {
  let now = 1_000_000;
  const records: Record<string, unknown>[] = [];
  const s = new ModelSilence({ append: (r) => records.push(r), now: () => now, ...o });
  return { s, records, wait: (ms: number) => (now += ms) };
}

describe("ModelSilence: the rule", () => {
  test("the threshold is two minutes", () => {
    expect(MODEL_SILENCE_MS).toBe(120_000);
  });

  test("a silence from the request to the model's first output, once, with what ended it", () => {
    const { s, records, wait } = tracker();
    s.requestSent(7);
    wait(130_000);
    s.heard({ kind: "output", name: "agent_message" });
    wait(130_000);
    s.toolStarted("run_snippet", 12);
    expect(records).toEqual([
      { t: "model_silence", turn: 7, start: 1_000_000, end: 1_130_000, durationMs: 130_000, after: "request", endedBy: { kind: "output", name: "agent_message" }, retries: 0 },
      { t: "model_silence", turn: 7, start: 1_130_000, end: 1_260_000, durationMs: 130_000, after: "output", endedBy: { kind: "tool_call", name: "run_snippet", call: 12 }, retries: 0 },
    ]);
  });

  test("below the threshold nothing is written", () => {
    const { s, records, wait } = tracker();
    s.requestSent(1);
    wait(119_999);
    s.heard({ kind: "output", name: "assistant" });
    expect(records).toEqual([]);
  });

  test("a tool call in flight, a yield among them, is the harness's time", () => {
    const { s, records, wait } = tracker();
    s.requestSent(1);
    wait(1_000);
    s.toolStarted("yield", 1);
    wait(600_000);
    s.toolEnded("yield");
    wait(5_000);
    s.heard({ kind: "output", name: "assistant" });
    expect(records).toEqual([]);
  });

  test("the clock starts again at a tool result, and the record says so", () => {
    const { s, records, wait } = tracker();
    s.requestSent(2);
    s.toolStarted("run_snippet", 1);
    wait(10_000);
    s.toolEnded("run_snippet");
    wait(400_000);
    s.toolStarted("run_snippet", 2);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ after: "tool_result:run_snippet", durationMs: 400_000, endedBy: { kind: "tool_call", call: 2 } });
  });

  test("with two calls in flight the clock waits for both", () => {
    const { s, records, wait } = tracker();
    s.requestSent(1);
    s.toolStarted("a", 1);
    s.toolStarted("b", 2);
    s.toolEnded("a");
    wait(300_000);
    s.toolEnded("b");
    wait(1_000);
    s.heard({ kind: "output", name: "x" });
    expect(records).toEqual([]);
  });

  test("between turns is the harness's time; a turn the harness stopped closes its silence", () => {
    const { s, records, wait } = tracker();
    s.requestSent(1);
    wait(1_000);
    s.turnEnded({ kind: "turn_end", name: "turn.completed" });
    wait(3_600_000);
    s.heard({ kind: "output", name: "late" });
    s.requestSent(2);
    wait(200_000);
    s.turnEnded({ kind: "stopped", name: "harness" });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ turn: 2, after: "request", durationMs: 200_000, endedBy: { kind: "stopped", name: "harness" } });
  });

  test("retry notices are counted on the open silence and do not end it", () => {
    const { s, records, wait } = tracker();
    s.requestSent(1);
    wait(300_000);
    s.retry();
    wait(10_000);
    s.retry();
    wait(5_000);
    s.heard({ kind: "output", name: "agent_message" });
    expect(records).toEqual([expect.objectContaining({ durationMs: 315_000, retries: 2 })]);
  });

  test("a driver's detail is read after its delay, merged, and settled at once on demand", async () => {
    const spans: unknown[] = [];
    const { s, records, wait } = tracker({
      detailDelayMs: 60_000,
      detail: (span) => {
        spans.push(span);
        return () => Promise.resolve({ rollout: { counts: 1 } });
      },
    });
    s.requestSent(1);
    wait(200_000);
    s.heard({ kind: "output", name: "agent_message" });
    expect(records).toEqual([]);
    await s.settle();
    expect(spans).toEqual([{ start: 1_000_000, end: 1_200_000 }]);
    expect(records).toEqual([expect.objectContaining({ durationMs: 200_000, rollout: { counts: 1 } })]);
    await s.settle();
    expect(records).toHaveLength(1);
  });

  test("a detail that fails still writes the record", async () => {
    const { s, records, wait } = tracker({ detail: () => () => Promise.reject(new Error("gone")) });
    s.requestSent(1);
    wait(200_000);
    s.heard({ kind: "output", name: "agent_message" });
    await s.settle();
    expect(records).toEqual([expect.objectContaining({ t: "model_silence", durationMs: 200_000 })]);
  });
});

describe("what each CLI's events say of the model", () => {
  test("codex: items are output, the turn's end is its end, a retry notice is a retry, the rest nothing", () => {
    expect(codexSilenceEvent({ type: "item.completed", item: { type: "reasoning" } })).toEqual({ kind: "output", name: "reasoning" });
    expect(codexSilenceEvent({ type: "item.started", item: { type: "mcp_tool_call" } })).toEqual({ kind: "output", name: "mcp_tool_call" });
    expect(codexSilenceEvent({ type: "turn.completed" })).toEqual({ kind: "turn_end", name: "turn.completed" });
    expect(codexSilenceEvent({ type: "turn.failed", error: { message: "x" } })).toEqual({ kind: "turn_end", name: "turn.failed" });
    expect(codexSilenceEvent({ type: "error", message: "Reconnecting... 2/5 (stream disconnected)" })).toBe("retry");
    expect(codexSilenceEvent({ type: "error", message: "Selected model is at capacity." })).toEqual({ kind: "cli", name: "error" });
    for (const type of ["thread.started", "turn.started", "__wrathbench_wake"]) expect(codexSilenceEvent({ type })).toBeNull();
  });

  test("claude-code: assistant envelopes and stream events are output but the keep-alive; api_retry is a retry", () => {
    expect(claudeSilenceEvent({ type: "assistant", message: {} })).toEqual({ kind: "output", name: "assistant" });
    expect(claudeSilenceEvent({ type: "stream_event", event: { type: "content_block_delta" } })).toEqual({ kind: "output", name: "content_block_delta" });
    expect(claudeSilenceEvent({ type: "stream_event", event: { type: "ping" } })).toBeNull();
    expect(claudeSilenceEvent({ type: "result" })).toEqual({ kind: "turn_end", name: "result" });
    expect(claudeSilenceEvent({ type: "system", subtype: "api_retry" })).toBe("retry");
    expect(claudeSilenceEvent({ type: "system", subtype: "compact_boundary" })).toEqual({ kind: "cli", name: "compact_boundary" });
    for (const m of [{ type: "system", subtype: "init" }, { type: "rate_limit_event" }, { type: "user" }, { type: "__wrathbench_wake" }]) expect(claudeSilenceEvent(m)).toBeNull();
  });
});

const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const iso = (ms: number): string => new Date(T0 + ms).toISOString();
const total = (out: number, reasoning: number) => ({ input_tokens: 9_000, cached_input_tokens: 8_000, output_tokens: out, reasoning_output_tokens: reasoning, total_tokens: 9_000 + out });
/** A `token_count` line as the CLI writes it, stamped `at` ms after T0. */
const count = (at: number, t: ReturnType<typeof total>): string =>
  JSON.stringify({ timestamp: iso(at), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: t, last_token_usage: t, model_context_window: 475_000 }, rate_limits: null } });
const item = (at: number, payload: Record<string, unknown>): string => JSON.stringify({ timestamp: iso(at), type: "response_item", payload });
const GAP = { start: T0 + 10_000, end: T0 + 400_000 };

describe("silenceOfRolloutLines", () => {
  test("a dead stream: the total resent unchanged at the idle timeout, then the retried response's", () => {
    const lines = [count(0, total(100, 50)), count(310_000, total(100, 50)), count(401_000, total(700, 500))];
    // The retried response's count lands a second after the gap's end: in the growth, inside the settle, not among the gap's counts.
    expect(silenceOfRolloutLines(lines, GAP, 5_000)).toEqual({ counts: 1, firstCountMs: 300_000, resent: 1, resentAtMs: [300_000], compactions: 0, outputTokens: 600, reasoningTokens: 450, cliTools: {} });
    // Without the settle it is not read at all.
    expect(silenceOfRolloutLines(lines, GAP)).toMatchObject({ outputTokens: 0, reasoningTokens: 0 });
  });

  test("silent reasoning: no count inside the gap until the response that ended it, which added the reasoning", () => {
    const lines = [count(0, total(100, 50)), count(400_000, total(30_100, 29_000))];
    expect(silenceOfRolloutLines(lines, GAP)).toEqual({ counts: 1, firstCountMs: 390_000, resent: 0, resentAtMs: [], compactions: 0, outputTokens: 30_000, reasoningTokens: 28_950, cliTools: {} });
  });

  test("the CLI's own tools inside the gap are counted by name; ours, and anything outside the gap, are not", () => {
    const lines = [
      count(0, total(100, 50)),
      item(5_000, { type: "function_call", name: "wait", call_id: "c0", arguments: "{}" }),
      item(20_000, { type: "custom_tool_call", name: "exec", call_id: "c1", input: "x" }),
      item(30_000, { type: "function_call", name: "wait", call_id: "c2", arguments: '{"yield_time_ms":100000}' }),
      item(31_000, { type: "function_call_output", call_id: "c2", output: "ok" }),
      item(40_000, { type: "function_call", name: "run_snippet", namespace: "mcp__wrathbench", call_id: "c3", arguments: "{}" }),
    ];
    expect(silenceOfRolloutLines(lines, GAP).cliTools).toEqual({ exec: 1, wait: 1 });
  });

  test("each resend keeps its place in the gap, whatever came before it", () => {
    const lines = [count(0, total(100, 50)), count(20_000, total(100, 50)), count(60_000, total(200, 120)), count(360_000, total(200, 120))];
    expect(silenceOfRolloutLines(lines, GAP)).toMatchObject({ counts: 3, firstCountMs: 10_000, resent: 2, resentAtMs: [10_000, 350_000] });
  });

  test("a compaction inside the gap is counted, and the count after it is never a resend", () => {
    const compacted = (at: number): string => JSON.stringify({ timestamp: iso(at), type: "compacted", payload: { message: "", replacement_history: [{ type: "compaction", encrypted_content: "x".repeat(1_000) }] } });
    const lines = [count(0, total(100, 50)), count(150_000, total(400, 300)), compacted(151_000), count(152_000, total(400, 300)), count(300_000, total(900, 600))];
    expect(silenceOfRolloutLines(lines, GAP)).toMatchObject({ counts: 3, resent: 0, resentAtMs: [], compactions: 1, outputTokens: 800 });
  });

  test("no count before the gap: the growth is unknown, not zero; unstamped and malformed lines are passed over", () => {
    const lines = ['{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"output_tokens":1}}}}', "{not json", count(200_000, total(100, 50))];
    expect(silenceOfRolloutLines(lines, GAP)).toEqual({ counts: 1, firstCountMs: 190_000, resent: 0, resentAtMs: [], compactions: 0, outputTokens: null, reasoningTokens: null, cliTools: {} });
  });

  test("off a file: the tail, widened once when it holds no count from before the gap", async () => {
    const dir = join(tmp("silence-rollout-"), "sessions", "2026", "12", "01");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "rollout.jsonl");
    const filler = JSON.stringify({ type: "response_item", payload: { type: "message", text: "x".repeat(2_000) } });
    writeFileSync(path, `${[count(0, total(100, 50)), filler, filler, count(310_000, total(100, 50)), count(401_000, total(700, 500))].join("\n")}\n`);
    const narrow = await silenceOfRollout(path, GAP, { settleMs: 5_000, tailBytes: 1_000, wideBytes: 1 << 20 });
    expect(narrow).toEqual({ counts: 1, firstCountMs: 300_000, resent: 1, resentAtMs: [300_000], compactions: 0, outputTokens: 600, reasoningTokens: 450, cliTools: {} });
  });
});
