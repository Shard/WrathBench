/**
 * The codex driver, exercised end to end against a scripted fake `codex`
 * binary on PATH. No live stack, no real CLI, no subscription quota: the fake
 * speaks the real `codex exec --json` event protocol, exits per turn and
 * honours `exec resume`, and really calls our MCP server through the loopback
 * bridge.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CAPACITY_BACKOFF_MS, CODEX_EFFORTS, CODEX_ITEM_BODY_CHARS, DISABLED_FEATURES, ORPHANED_YIELD_TEXT, capacityBackoffMs, childEnv, codexArgs, codexStatedReset, codexEffortRefusal, detectCodexFailure, isCapacityRefusal, PROGRAM_TOOL_TIMEOUT_SEC, parseCodexEvent, retriesAtCapacity, runCodexEpisode, tomlString } from "../src/adapter-codex";
import { normalizeCodexUsage } from "../src/codex-usage";
import { COMPACTED_NOTICE, COMPACTION_PENDING_NOTICE } from "../src/cli-compaction";
import { readCodexThread } from "../src/codex-rollout";
import { comparabilityOf } from "../src/comparability";
import { harnessOfRun } from "../src/comparability-tuple";
import { isUnscoredDriver, loadRunConfig, unscoredStamp } from "../src/config";
import { HARNESSES, harnessOf } from "../src/drivers";
import { CLAUDE_CODE_SYSTEM_PROMPT, CODEX_SYSTEM_PROMPT, SNIPPET_DELTA_SENTENCE, SYSTEM_PROMPT, buildSystemPrompt, contextSentence } from "../src/prompt";
import { EpisodicLog } from "../src/episodic";
import { Scratchpad, type ActionHintNote, type ProgramFact, type ProgramFacts } from "@wrathbench/mcp";
import { TOOLS } from "../src/tools";
import { Trajectory, readMeta, readTrajectory } from "../src/trajectory";
import { ProgramWake, type WakeProgram } from "../src/wake";
import { Watchdogs } from "../src/watchdogs";
import type { HarnessNotice, SandboxHost, SnippetResult } from "../src/sandbox/host";
import { LEAKED_SECRET, LEAKY_PAD, LEAKY_RESULT_AS_READ, leakyCrashNotice, leakySnippetResult } from "./fixtures/leaky-snippet";
import { tempDirs } from "./fixtures/temp-dirs";

const tempDir = tempDirs();

const FIXTURE = join(import.meta.dir, "fixtures", "fake-codex.ts");
const SAMPLE = join(import.meta.dir, "fixtures", "codex-exec-sample.jsonl");

function fakeSandbox(): SandboxHost {
  return {
    evalSnippet: (code: string): Promise<SnippetResult> =>
      Promise.resolve({ ok: true, value: `ran:${code}`, logs: [], durationMs: 1 }),
    recentEvents: () => Promise.resolve([]),
    stateSnapshot: () => Promise.resolve({ self: {}, lastSeq: -1, eventCount: 0 }),
    totalRestarts: 0,
    consecutiveRestarts: 0,
    drainNotices: () => [],
    stop: () => Promise.resolve(),
  } as unknown as SandboxHost;
}

/** A directory holding an executable `codex` that runs the fixture. */
function fakeBinDir(): string {
  const dir = tempDir("wrathbench-fakebin-");
  const path = join(dir, "codex");
  writeFileSync(path, `#!/bin/sh\nexec ${process.execPath} ${FIXTURE} "$@"\n`, "utf8");
  chmodSync(path, 0o755);
  return dir;
}

/** A lane directory that looks logged in: the CLI keeps its login in auth.json there. */
function fakeCodexHome(): string {
  const dir = tempDir("wrathbench-codex-home-");
  writeFileSync(join(dir, "auth.json"), '{"auth_mode":"chatgpt","tokens":{"access_token":"fake"}}\n', "utf8");
  return dir;
}

interface EpisodeSetup {
  runDir: string;
  recordPath: string;
  codexHome: string;
  trajectory: Trajectory;
  options: Parameters<typeof runCodexEpisode>[0];
}

function setupEpisode(
  mode: string,
  extraConfig: Record<string, unknown> = {},
  parentEnvExtra: Record<string, string> = {},
): EpisodeSetup {
  const runDir = tempDir("wrathbench-codex-run-");
  const recordPath = join(runDir, "record.json");
  const codexHome = fakeCodexHome();
  const config = {
    ...loadRunConfig({
      driver: "codex",
      model: "gpt-5.5",
      // A runs directory of its own: the driver seeds its credential's reading from one.
      runsDir: tempDir("wrathbench-codex-runs-"),
      stepIntervalMs: 0,
      stateIntervalMs: 1,
      // The credential the fleet placed it on, with its usage budget.
      credential: "chatgpt-1",
      usageMaxPct: { scored: 80, freeplay: 80 },
      ...extraConfig,
    }),
    runId: "run-test",
    token: "run-test",
  };
  const trajectory = new Trajectory(runDir);
  trajectory.writeMeta({ runId: "run-test", harnessVersion: "t", startedAt: Date.now(), config });
  return {
    runDir,
    recordPath,
    codexHome,
    trajectory,
    options: {
      config,
      runDir,
      sandbox: fakeSandbox(),
      scratchpad: new Scratchpad(join(runDir, "scratchpad.md")),
      episodic: new EpisodicLog(join(runDir, "episodic.jsonl")),
      trajectory,
      watchdogs: new Watchdogs(config.watchdogs),
      sleep: () => Promise.resolve(),
      env: {
        PATH: `${fakeBinDir()}:${process.env["PATH"] ?? ""}`,
        HOME: process.env["HOME"] ?? "/tmp",
        CODEX_HOME: codexHome,
        // credentials that must NOT reach the child
        OPENAI_API_KEY: "sk-must-not-be-used",
        OPENAI_BASE_URL: "https://openrouter.ai/api/v1",
        CODEX_API_KEY: "must-not-be-used",
        CODEX_ACCESS_TOKEN: "must-not-be-used",
        CODEX_HOME_2: "/other/lane",
        ANTHROPIC_API_KEY: "sk-ant-must-not-be-used",
        AWS_BEARER_TOKEN_BEDROCK: "must-not-be-used",
        CLAUDE_CODE_OAUTH_TOKEN: "must-not-be-used",
        WRATHBENCH_DB_PASSWORD: "must-not-leak",
        // and the rest of what a runner holds, none of which the CLI may see
        OPENROUTER_KEY: "fake-openrouter-key",
        OPENCODE_KEY: "fake-opencode-key",
        CEREBRAS_KEY: "fake-cerebras-key",
        WRATHBENCH_MODULE_SECRET: "fake-module-port-secret",
        WRATHBENCH_CLICKHOUSE_PASSWORD: "fake-clickhouse-password",
        CLICKHOUSE_PASSWORD: "fake-clickhouse-password",
        S3_SECRET_ACCESS_KEY: "fake-s3-secret",
        ...Object.fromEntries(Object.entries(parentEnvExtra).filter(([k]) => !k.startsWith("WB_FAKE_"))),
      },
      // The fake's own settings ride the test hook: the driver gives the CLI
      // an allowlisted environment, so nothing of the parent's would carry them.
      extraEnv: {
        WB_FAKE_MODE: mode,
        WB_FAKE_RECORD: recordPath,
        ...Object.fromEntries(Object.entries(parentEnvExtra).filter(([k]) => k.startsWith("WB_FAKE_"))),
      },
    },
  };
}

async function gone(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let alive: boolean;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch {
      alive = false;
    }
    if (!alive) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
}

function readRecord(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

describe("codex driver", () => {
  test("drives turns as exec then exec resume, round-trips a tool call over MCP, honours maxTurns", async () => {
    const { runDir, recordPath, trajectory, options } = setupEpisode("tools", { maxTurns: 2 });
    const outcome = await runCodexEpisode(options);
    expect(outcome).toEqual({ kind: "terminated", reason: "turn-limit", detail: "2 turns" });

    const record = readRecord(recordPath);
    // One process per turn: the first is `exec`, the second `exec resume <thread>`.
    const argvs = record["argvs"] as string[][];
    expect(argvs).toHaveLength(2);
    expect(argvs[0]!.slice(0, 2)).toEqual(["exec", "--json"]);
    expect(argvs[1]!.slice(0, 3)).toEqual(["exec", "resume", "fake-thread"]);
    expect(record["threadArgs"]).toEqual([null, "fake-thread"]);
    // The fixed prompt REPLACES the CLI's base instructions, via a file in the run dir.
    expect(String(record["instructionsPath"])).toContain(runDir);
    expect(record["instructions"]).toBe(CODEX_SYSTEM_PROMPT);
    expect(record["instructions"]).not.toBe(SYSTEM_PROMPT);
    expect(record["instructions"]).not.toContain("trimmed aggressively");
    // The flag set the header promises.
    expect(record["json"]).toBe(true);
    expect(record["ignoreUserConfig"]).toBe(true);
    expect(record["skipGitRepoCheck"]).toBe(true);
    expect(record["promptPositional"]).toBe("-");
    expect(record["model"]).toBe("gpt-5.5");
    expect(record["sandboxMode"]).toBe("read-only");
    expect(record["approvalPolicy"]).toBe("never");
    expect(record["webSearch"]).toBe("disabled");
    expect(record["mcpApproval"]).toBe("approve");
    expect(record["disabled"]).toEqual([...DISABLED_FEATURES]);
    // our MCP server really answered tools/list over the loopback bridge
    expect(record["mcpTools"]).toEqual(TOOLS.map((t) => t.name));
    // the context message is the harness's, delivered on stdin
    const userMessages = record["userMessages"] as string[];
    expect(userMessages).toHaveLength(2);
    expect(userMessages[0]).toContain("[turn 1]");
    expect(userMessages[0]).toContain("== state");
    expect(userMessages[1]).toContain("[turn 2]");
    // No trim notice is ever raised: this harness runs no message window.
    for (const msg of userMessages) expect(msg).not.toMatch(/trim_pending|window_trimmed/);

    const records = readTrajectory(runDir);
    const types = records.map((r) => r.t);
    expect(types).toContain("snippet");
    expect(types).toContain("snippet_result");
    expect(types.filter((t) => t === "request")).toHaveLength(2);
    const snippetResult = records.find((r) => r.t === "snippet_result");
    expect(snippetResult?.["text"]).toContain('ran:await sdk.say("inner 1")');
    // Appended after the call ran, so the call carries when it was dispatched:
    // a number no later than its own write time, and only on the call record.
    const toolCall = records.find((r) => r.t === "tool_call");
    const dispatchTs = toolCall?.["dispatchTs"];
    expect(typeof dispatchTs).toBe("number");
    expect(dispatchTs as number).toBeGreaterThan(0);
    expect(dispatchTs as number).toBeLessThanOrEqual(toolCall!.ts);
    expect(snippetResult?.["dispatchTs"]).toBeUndefined();
    expect(records.filter((r) => r.t === "harness" && r["kind"] === "trim_pending")).toHaveLength(0);
    // The driver record names the credential's variable by NAME, never by path or contents.
    const driver = records.find((r) => r.t === "driver");
    expect(driver?.["driver"]).toBe("codex");
    expect(driver?.["harness"]).toBe("codex");
    expect(driver?.["credentialEnv"]).toBe("CODEX_HOME");
    expect(JSON.stringify(driver)).not.toContain("auth.json");
    // Thread and per-turn results are on the record.
    expect(records.find((r) => r.t === "codex_thread")?.["threadId"]).toBe("fake-thread");
    const results = records.filter((r) => r.t === "codex_result");
    expect(results).toHaveLength(2);
    expect(results[0]?.["status"]).toBe("completed");
    expect(results[0]?.["threadId"]).toBe("fake-thread");
    expect((results[0]?.["usage"] as { reasoning_tokens?: number }).reasoning_tokens).toBe(128);
    // Second request names the thread it continues.
    expect(records.filter((r) => r.t === "request")[1]?.["threadId"]).toBe("fake-thread");
    // The CLI version was promoted onto the run.
    expect(readMeta(runDir)?.resolved?.cliVersion).toBe("0.0.0-fake");
    expect(trajectory.runRow("run-test")?.["termination_reason"]).toBe("turn-limit");
    trajectory.close();
  }, 30_000);

  test("the turn's usage lands once, on the last response entry of the turn", async () => {
    const { runDir, trajectory, options } = setupEpisode("tools", { maxTurns: 1 });
    await runCodexEpisode(options);
    const responses = readTrajectory(runDir).filter((r) => r.t === "response");
    // text, the tool call, text: three entries, exactly one carrying usage — the last.
    expect(responses).toHaveLength(3);
    const withUsage = responses.filter((r) => r["usage"] !== undefined);
    expect(withUsage).toHaveLength(1);
    expect(withUsage[0]).toBe(responses[2]!);
    expect(withUsage[0]?.["usage"]).toEqual({
      prompt_tokens: 1916,
      completion_tokens: 157,
      total_tokens: 2073,
      cached_tokens: 1408,
      cache_write_tokens: 0,
      reasoning_tokens: 128,
    });
    // The tool call is mirrored on a response entry, named server.tool.
    const toolUse = (responses[1]?.["message"] as { tool_uses?: { name: string }[] }).tool_uses?.[0];
    expect(toolUse?.name).toBe("wrathbench.run_snippet");
    trajectory.close();
  }, 20_000);

  test("the last API call's prompt is read from the thread's rollout onto the turn's last response", async () => {
    const thread = "01a119da-ef89-7a63-ac51-314ac6a70a52";
    const { runDir, trajectory, options, codexHome } = setupEpisode("tools", { maxTurns: 2 }, { WB_FAKE_THREAD_ID: thread });
    const dir = join(codexHome, "sessions", "2026", "10", "08");
    mkdirSync(dir, { recursive: true });
    const tc = JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 9, output_tokens: 9 },
          last_token_usage: { input_tokens: 240_051, cached_input_tokens: 238_336, output_tokens: 128 },
          model_context_window: 258_400,
        },
      },
    });
    writeFileSync(join(dir, `rollout-2026-10-08T04-52-21-${thread}.jsonl`), `{"type":"session_meta"}\n${tc}\n`);
    await runCodexEpisode(options);
    const withUsage = readTrajectory(runDir).filter((r) => r.t === "response" && r["usage"] !== undefined);
    expect(withUsage).toHaveLength(2);
    for (const r of withUsage) {
      expect(r["lastCall"]).toEqual({
        prompt_tokens: 240_051,
        completion_tokens: 128,
        cached_tokens: 238_336,
        context_window: 258_400,
      });
    }
    trajectory.close();
  }, 30_000);

  test("no rollout: the turn is unchanged, with no lastCall and one harness line for the run", async () => {
    const { runDir, trajectory, options } = setupEpisode("tools", { maxTurns: 3 }, { WB_FAKE_THREAD_ID: "01a119da-ef89-7a63-ac51-314ac6a70a52" });
    await runCodexEpisode(options);
    const records = readTrajectory(runDir);
    const withUsage = records.filter((r) => r.t === "response" && r["usage"] !== undefined);
    expect(withUsage).toHaveLength(3);
    for (const r of withUsage) expect(r["lastCall"]).toBeUndefined();
    const notes = records.filter((r) => r.t === "harness" && String(r["text"]).startsWith("codex last-call figure unavailable"));
    expect(notes).toHaveLength(1);
    trajectory.close();
  }, 30_000);

  test("a silent turn still counts its tokens, on a content-null response", async () => {
    const { runDir, trajectory, options } = setupEpisode("silent", { maxTurns: 1 });
    await runCodexEpisode(options);
    const records = readTrajectory(runDir);
    const responses = records.filter((r) => r.t === "response");
    expect(responses).toHaveLength(1);
    expect((responses[0]?.["message"] as { content: unknown }).content).toBeNull();
    expect((responses[0]?.["usage"] as { prompt_tokens: number }).prompt_tokens).toBe(1916);
    expect(records.some((r) => r.t === "harness" && String(r["text"]).includes("no assistant output"))).toBe(true);
    trajectory.close();
  }, 20_000);

  test("a predicted compaction is asked about the turn before, and recorded off the rollout when it lands", async () => {
    const thread = "01a119da-ef89-7a63-ac51-314ac6a70a52";
    // 475,000 reported is a 450,000 threshold. 300k + 2 × 100k crosses it at
    // the end of turn 3, so turn 4's context carries the ask; turn 4 compacts.
    const rollout = [
      { total: 100_000 },
      { total: 200_000 },
      { total: 300_000 },
      { total: 70_000, compact: { pre: 440_000, post: 50_000 } },
      { total: 80_000 },
    ];
    const { runDir, recordPath, trajectory, options } = setupEpisode("tools", { maxTurns: 5 }, {
      WB_FAKE_THREAD_ID: thread,
      WB_FAKE_ROLLOUT: JSON.stringify(rollout),
    });
    await runCodexEpisode(options);
    const users = readRecord(recordPath)["userMessages"] as string[];
    expect(users).toHaveLength(5);
    expect(users.map((u) => u.includes(`- compaction_pending: ${COMPACTION_PENDING_NOTICE}`))).toEqual([false, false, false, true, false]);
    for (const u of users) expect(u).not.toContain("- compacted:");
    const records = readTrajectory(runDir);
    expect(records.filter((r) => r.t === "harness" && r["kind"] === "compaction_ask")).toEqual([
      expect.objectContaining({ turn: 3, ask: "before", context: 300_000, threshold: 450_000, growth: 100_000 }),
    ]);
    const compactions = records.filter((r) => r.t === "harness" && r["kind"] === "compaction");
    expect(compactions).toEqual([
      expect.objectContaining({
        turn: 4,
        trigger: null,
        preTokens: 440_000,
        postTokens: 50_000,
        durationMs: 119_000,
        at: 1_000,
        summary: null,
        summaryEncrypted: true,
        encryptedChars: 9,
        retainedTurns: [4],
        window: 1,
      }),
    ]);
    // The reader found the rollout every turn.
    expect(records.some((r) => r.t === "harness" && String(r["text"]).startsWith("codex compaction reader unavailable"))).toBe(false);
    trajectory.close();
  }, 30_000);

  test("a compaction no prediction covered is asked about on the next turn", async () => {
    const rollout = [{ total: 100_000 }, { total: 60_000, compact: { pre: 446_911, post: 50_000 } }, { total: 70_000 }];
    const { runDir, recordPath, trajectory, options } = setupEpisode("tools", { maxTurns: 3 }, {
      WB_FAKE_THREAD_ID: "01a119da-ef89-7a63-ac51-314ac6a70a52",
      WB_FAKE_ROLLOUT: JSON.stringify(rollout),
    });
    await runCodexEpisode(options);
    const users = readRecord(recordPath)["userMessages"] as string[];
    expect(users.map((u) => u.includes(`- compacted: ${COMPACTED_NOTICE}`))).toEqual([false, false, true]);
    for (const u of users) expect(u).not.toContain("- compaction_pending:");
    const asks = readTrajectory(runDir).filter((r) => r.t === "harness" && r["kind"] === "compaction_ask");
    expect(asks).toEqual([expect.objectContaining({ turn: 2, ask: "after", context: 60_000 })]);
    trajectory.close();
  }, 30_000);

  test("a registered secret in the rollout's summary is [redacted] on the trajectory; the CLI's rollout is never rewritten, only removed", async () => {
    const secret = "fake-lease-secret-0123456789abcdef0123456789abcdef";
    const thread = "01a119da-ef89-7a63-ac51-314ac6a70a53";
    const message = `The agent printed WRATHBENCH_SECRET=${secret} and moved on. Next: Kharanos.`;
    const rollout = [{ total: 100_000 }, { total: 60_000, compact: { pre: 446_911, post: 50_000, message } }];
    const { runDir, codexHome, trajectory, options } = setupEpisode("tools", { maxTurns: 2 }, {
      WB_FAKE_THREAD_ID: thread,
      WB_FAKE_ROLLOUT: JSON.stringify(rollout),
    });
    trajectory.redact(secret);
    await runCodexEpisode(options);
    trajectory.close();
    const written = readFileSync(join(runDir, "trajectory.jsonl"), "utf8");
    expect(written).not.toContain(secret);
    const compactions = readTrajectory(runDir).filter((r) => r.t === "harness" && r["kind"] === "compaction");
    expect(compactions).toEqual([
      expect.objectContaining({ turn: 2, summary: "The agent printed WRATHBENCH_SECRET=[redacted] and moved on. Next: Kharanos." }),
    ]);
    // The runner writes nothing into the rollout — it is the CLI's own thread,
    // which `exec resume` reads back — and deletes it once the episode is
    // over, so nothing of it outlives the run on the lane's volume.
    const rolloutFile = join(codexHome, "sessions", "2026", "10", "14", `rollout-2026-10-14T00-00-00-${thread}.jsonl`);
    expect(existsSync(rolloutFile)).toBe(false);
  }, 30_000);

  test("the episode's thread is recorded beside the run, and its rollout is deleted at the end, after the last read", async () => {
    const thread = "01a119da-ef89-7a63-ac51-314ac6a70a54";
    const other = "01a13865-5045-7781-8109-0b9505ae9af2";
    const rollout = [{ total: 100_000 }, { total: 120_000, compact: { pre: 446_911, post: 50_000 } }];
    const { runDir, recordPath, codexHome, trajectory, options } = setupEpisode("tools", { maxTurns: 2 }, {
      WB_FAKE_THREAD_ID: thread,
      WB_FAKE_ROLLOUT: JSON.stringify(rollout),
    });
    // Another run's rollout on the same lane, and the CLI's own files: none of them the driver's.
    const day = join(codexHome, "sessions", "2026", "10", "14");
    mkdirSync(day, { recursive: true });
    const theirs = join(day, `rollout-2026-10-14T00-00-00-${other}.jsonl`);
    writeFileSync(theirs, "{}\n");
    writeFileSync(join(codexHome, "state_5.sqlite"), "x");
    await runCodexEpisode(options);
    trajectory.close();
    expect(readCodexThread(runDir)).toBe(thread);
    const records = readTrajectory(runDir);
    // Everything taken off the rollout is on the trajectory before it goes.
    expect(records.filter((r) => r.t === "harness" && r["kind"] === "compaction")).toHaveLength(1);
    const removed = records.filter((r) => r.t === "harness" && r["kind"] === "codex_rollouts_removed");
    expect(removed).toEqual([expect.objectContaining({ when: "exit", threads: [thread], files: 1, threadsDeleted: 1 })]);
    expect(removed[0]).not.toHaveProperty("deleteError");
    expect((removed[0]?.["bytes"] as number) > 0).toBe(true);
    expect(records.findIndex((r) => r["kind"] === "compaction")).toBeLessThan(records.findIndex((r) => r["kind"] === "codex_rollouts_removed"));
    expect(readdirSync(day)).toEqual([`rollout-2026-10-14T00-00-00-${other}.jsonl`]);
    // Its rows in the CLI's own stores go too, through the CLI, in the lane's home; the other run's thread is never named.
    const deletes = readFileSync(`${recordPath}.deletes.jsonl`, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[]; codexHome: string });
    expect(deletes).toEqual([{ argv: ["delete", "--force", thread], codexHome }]);
    for (const f of ["auth.json", "state_5.sqlite"]) expect(existsSync(join(codexHome, f))).toBe(true);
  }, 30_000);

  test("a thread delete the CLI refuses is logged on the removal record and costs the run nothing", async () => {
    const thread = "01a119da-ef89-7a63-ac51-314ac6a70a55";
    const { runDir, recordPath, codexHome, trajectory, options } = setupEpisode("tools", { maxTurns: 2 }, {
      WB_FAKE_THREAD_ID: thread,
      WB_FAKE_ROLLOUT: JSON.stringify([{ total: 100_000 }, { total: 110_000 }]),
      WB_FAKE_DELETE: "fail",
    });
    const outcome = await runCodexEpisode(options);
    trajectory.close();
    expect(outcome.reason).toBe("turn-limit");
    const removed = readTrajectory(runDir).filter((r) => r.t === "harness" && r["kind"] === "codex_rollouts_removed");
    expect(removed).toEqual([
      expect.objectContaining({ when: "exit", threads: [thread], files: 1, threadsDeleted: 0, deleteError: "codex delete exited 1: Error: failed to delete session" }),
    ]);
    expect(removed[0]).not.toHaveProperty("error");
    expect(readFileSync(`${recordPath}.deletes.jsonl`, "utf8")).toContain(thread);
    expect(readdirSync(join(codexHome, "sessions", "2026", "10", "14"))).toEqual([]);
  }, 30_000);

  test("a thread the episode moves off is deleted after the turn that left it; the live one at the end", async () => {
    const base = "01a119da-ef89-7a63-ac51-314ac6a70a5";
    const rollout = [{ total: 100_000 }, { total: 110_000 }, { total: 120_000 }];
    const { runDir, codexHome, trajectory, options } = setupEpisode("new-thread", { maxTurns: 3 }, {
      WB_FAKE_THREAD_ID: base,
      WB_FAKE_ROLLOUT: JSON.stringify(rollout),
    });
    await runCodexEpisode(options);
    trajectory.close();
    const removed = readTrajectory(runDir).filter((r) => r.t === "harness" && r["kind"] === "codex_rollouts_removed");
    expect(removed.map((r) => [r["when"], r["threads"], r["files"], r["turn"]])).toEqual([
      ["thread-change", [`${base}-1`], 1, 2],
      ["thread-change", [`${base}-2`], 1, 3],
      ["exit", [`${base}-3`], 1, 3],
    ]);
    // The sidecar names the thread the run ended on.
    expect(readCodexThread(runDir)).toBe(`${base}-3`);
    expect(readdirSync(join(codexHome, "sessions", "2026", "10", "14"))).toEqual([]);
  }, 30_000);

  test("a registered secret a snippet returned, logged or threw reaches the CLI as [redacted], as do a notice's and the pad's", async () => {
    // What the CLI is sent is what its rollout keeps on the lane's volume,
    // which the runner does not write: the scrub has to come before the MCP result.
    const { runDir, recordPath, trajectory, options } = setupEpisode("tools", { maxTurns: 1 });
    trajectory.redact(LEAKED_SECRET);
    const notices = [leakyCrashNotice()];
    Object.assign(options.sandbox, {
      evalSnippet: () => Promise.resolve(leakySnippetResult()),
      drainNotices: () => notices.splice(0),
    });
    writeFileSync(join(runDir, "scratchpad.md"), LEAKY_PAD, "utf8");
    await runCodexEpisode(options);
    trajectory.close();
    const record = readRecord(recordPath);
    const results = record["toolResults"] as { content: { text: string }[]; isError: boolean }[];
    expect(results.map((r) => r.content[0]!.text)).toEqual([LEAKY_RESULT_AS_READ]);
    expect(results[0]!.isError).toBe(true);
    const context = (record["userMessages"] as string[])[0]!;
    expect(context).toContain("Last stderr: dumping [redacted]");
    expect(context).toContain("key: [redacted]");
    expect(JSON.stringify(record)).not.toContain(LEAKED_SECRET);
    expect(readTrajectory(runDir).find((r) => r.t === "snippet_result")?.["text"]).toBe(LEAKY_RESULT_AS_READ);
    expect(readFileSync(join(runDir, "trajectory.jsonl"), "utf8")).not.toContain(LEAKED_SECRET);
  }, 20_000);

  test("the spawned CLI sees exactly one credential: the lane's CODEX_HOME", async () => {
    const { recordPath, codexHome, trajectory, options } = setupEpisode("tools", { maxTurns: 1 });
    await runCodexEpisode(options);
    const env = readRecord(recordPath)["env"] as Record<string, unknown>;
    expect(env["codexHome"]).toBe(codexHome);
    expect(env["hasCodexApiKey"]).toBe(false);
    expect(env["hasCodexAccessToken"]).toBe(false);
    expect(env["hasCodexHome2"]).toBe(false);
    expect(env["hasOpenAiApiKey"]).toBe(false);
    expect(env["hasOpenAiBaseUrl"]).toBe(false);
    expect(env["hasAnthropicApiKey"]).toBe(false);
    expect(env["hasOauthToken"]).toBe(false);
    expect(env["hasAwsBearer"]).toBe(false);
    expect(env["hasDbPassword"]).toBe(false);
    // And by name, everything the CLI (and so the MCP bridge it launches, and
    // the shell snapshots it writes under CODEX_HOME) was given: no provider
    // key, no secret, no password, nothing of the harness's.
    const envKeys = readRecord(recordPath)["envKeys"] as string[];
    expect(envKeys).toContain("CODEX_HOME");
    expect(envKeys.filter((k) => /_KEY$|SECRET|PASSWORD|TOKEN|^ANTHROPIC_|^OPENAI_|^WRATHBENCH_/.test(k))).toEqual([]);
    expect(envKeys.filter((k) => k.startsWith("CODEX_") && k !== "CODEX_HOME")).toEqual([]);
    trajectory.close();
  }, 20_000);

  test("a second home arrives under the one name the CLI reads", async () => {
    const other = fakeCodexHome();
    const { recordPath, trajectory, options } = setupEpisode("tools", { maxTurns: 1, credentialEnv: "CODEX_HOME_2" }, { CODEX_HOME_2: other });
    await runCodexEpisode(options);
    const env = readRecord(recordPath)["env"] as Record<string, unknown>;
    expect(env["codexHome"]).toBe(other);
    expect(env["hasCodexHome2"]).toBe(false);
    expect(readTrajectory(trajectory.dir).find((r) => r.t === "driver")?.["credentialEnv"]).toBe("CODEX_HOME_2");
    trajectory.close();
  }, 20_000);

  test("a compaction window reaches the CLI as an integer model_auto_compact_token_limit; absent sends nothing", async () => {
    const windowed = setupEpisode("tools", { maxTurns: 1, compactWindow: "200K" });
    await runCodexEpisode(windowed.options);
    // A bare TOML integer, the canonical window in tokens.
    expect(readRecord(windowed.recordPath)["autoCompactLimit"]).toBe("200000");
    // Named on the driver record beside the args that carry it, and run identity in meta.json.
    const driver = readTrajectory(windowed.runDir).find((r) => r.t === "driver");
    expect(driver?.["compactWindow"]).toBe("200k");
    expect(driver?.["args"] as string[]).toContain("model_auto_compact_token_limit=200000");
    expect(readMeta(windowed.runDir)?.config.compactWindow).toBe("200k");
    windowed.trajectory.close();

    const plain = setupEpisode("tools", { maxTurns: 1 });
    await runCodexEpisode(plain.options);
    expect(readRecord(plain.recordPath)["autoCompactLimit"]).toBeNull();
    const plainDriver = readTrajectory(plain.runDir).find((r) => r.t === "driver");
    expect("compactWindow" in plainDriver!).toBe(false);
    expect((plainDriver?.["args"] as string[]).some((a) => a.startsWith("model_auto_compact_token_limit"))).toBe(false);
    plain.trajectory.close();
  }, 30_000);

  test("the ask's threshold is the smaller of the run's window and the CLI's own limit", async () => {
    // 475,000 reported is a 450,000 limit; a 200k window is the smaller. 100k
    // + 2 × 50k reaches 200k at the end of turn 2, where `auto` would not ask.
    const rollout = [{ total: 50_000 }, { total: 100_000 }, { total: 150_000 }];
    const env = { WB_FAKE_THREAD_ID: "01a119da-ef89-7a63-ac51-314ac6a70a52", WB_FAKE_ROLLOUT: JSON.stringify(rollout) };
    const windowed = setupEpisode("tools", { maxTurns: 3, compactWindow: "200k" }, env);
    expect(await runCodexEpisode(windowed.options)).toMatchObject({ kind: "terminated", reason: "turn-limit" });
    expect(readTrajectory(windowed.runDir).filter((r) => r.t === "harness" && r["kind"] === "compaction_ask")).toEqual([
      expect.objectContaining({ turn: 2, ask: "before", context: 100_000, threshold: 200_000, growth: 50_000 }),
    ]);
    windowed.trajectory.close();
    const auto = setupEpisode("tools", { maxTurns: 3 }, env);
    await runCodexEpisode(auto.options);
    expect(readTrajectory(auto.runDir).filter((r) => r.t === "harness" && r["kind"] === "compaction_ask")).toEqual([]);
    auto.trajectory.close();
  }, 30_000);

  test("a window at or above the CLI's own limit ends the run as harness-error at the first turn that reports it", async () => {
    // 475,000 reported is a 500,000 catalogue window and a 450,000 limit:
    // 450k is the limit itself, which the CLI would apply anyway; 449k is a real window.
    const rollout = [{ total: 50_000 }, { total: 60_000 }, { total: 70_000 }];
    const env = { WB_FAKE_THREAD_ID: "01a119da-ef89-7a63-ac51-314ac6a70a52", WB_FAKE_ROLLOUT: JSON.stringify(rollout) };
    const capped = setupEpisode("tools", { maxTurns: 3, compactWindow: "450k" }, env);
    const outcome = await runCodexEpisode(capped.options);
    expect(outcome).toMatchObject({ kind: "terminated", reason: "harness-error" });
    const detail = String((outcome as { detail?: unknown }).detail);
    expect(detail).toContain("compactWindow 450k (450000 tokens) is at or above");
    expect(detail).toContain("(450000 tokens)");
    expect(detail).toContain("500000-token catalogue window");
    // One turn, and no second one.
    expect(readRecord(capped.recordPath)["userMessages"] as string[]).toHaveLength(1);
    capped.trajectory.close();

    const real = setupEpisode("tools", { maxTurns: 3, compactWindow: "449k" }, env);
    expect(await runCodexEpisode(real.options)).toMatchObject({ kind: "terminated", reason: "turn-limit" });
    real.trajectory.close();
  }, 30_000);

  test("a declared effort reaches the CLI as model_reasoning_effort; an undeclared one sends nothing", async () => {
    const plain = setupEpisode("tools", { maxTurns: 1 });
    await runCodexEpisode(plain.options);
    expect(readRecord(plain.recordPath)["effort"]).toBeNull();
    plain.trajectory.close();

    const ultra = setupEpisode("tools", { maxTurns: 1, effort: "ultra" });
    await runCodexEpisode(ultra.options);
    expect(readRecord(ultra.recordPath)["effort"]).toBe("ultra");
    expect(readMeta(ultra.runDir)?.config.effort).toBe("ultra");
    ultra.trajectory.close();
  }, 30_000);

  test("none and minimal are refused by name, never mapped", () => {
    expect(codexEffortRefusal(undefined)).toBeNull();
    for (const e of CODEX_EFFORTS) expect(codexEffortRefusal(e)).toBeNull();
    expect(codexEffortRefusal("none")).toContain("not a Codex reasoning level");
    expect(codexEffortRefusal("minimal")).toContain("minimal");
    expect(() => codexArgs({ effort: "none", instructionsPath: "/i", bunBin: "/b", bridgePath: "/p", mcpPort: 1 })).toThrow(/not a Codex reasoning level/);
  });

  test("a usage-limit failure pauses the run as quota-exhausted", async () => {
    const { trajectory, options } = setupEpisode("limit", { maxTurns: 3 });
    const outcome = await runCodexEpisode(options);
    expect(outcome.kind === "paused" && outcome.reason).toBe("quota-exhausted");
    expect(outcome.kind === "paused" && outcome.detail).toContain("usage limit");
    expect(trajectory.runRow("run-test")?.["pause_reason"]).toBe("quota-exhausted");
    expect(trajectory.runRow("run-test")?.["termination_reason"]).toBeNull();
    trajectory.close();
  }, 20_000);

  test("the CLI's usage is the thread total: each response carries the turn's delta, the total beside it", async () => {
    const { runDir, trajectory, options } = setupEpisode("tools", { maxTurns: 3 });
    await runCodexEpisode(options);
    const records = readTrajectory(runDir);
    const withUsage = records.filter((r) => r.t === "response" && r["usage"] !== undefined);
    expect(withUsage).toHaveLength(3);
    // Every turn spent the same, so every delta is one turn's worth...
    for (const r of withUsage) {
      expect(r["usage"]).toEqual({
        prompt_tokens: 1916,
        completion_tokens: 157,
        total_tokens: 2073,
        cached_tokens: 1408,
        cache_write_tokens: 0,
        reasoning_tokens: 128,
      });
    }
    // ...while the CLI's own figure climbed, and is kept as reported.
    expect(withUsage.map((r) => (r["usageCumulative"] as { prompt_tokens: number }).prompt_tokens)).toEqual([1916, 3832, 5748]);
    const results = records.filter((r) => r.t === "codex_result");
    expect(results.map((r) => (r["usage"] as { prompt_tokens: number }).prompt_tokens)).toEqual([1916, 1916, 1916]);
    expect(results.map((r) => (r["usageRaw"] as { input_tokens: number }).input_tokens)).toEqual([1916, 3832, 5748]);
    trajectory.close();
  }, 30_000);

  test("a thread total that goes backwards counts zero, is noted for the operator, and is the next baseline", async () => {
    const { runDir, trajectory, options } = setupEpisode("regress", { maxTurns: 4 });
    await runCodexEpisode(options);
    const records = readTrajectory(runDir);
    const prompts = records
      .filter((r) => r.t === "response" && r["usage"] !== undefined)
      .map((r) => (r["usage"] as { prompt_tokens: number }).prompt_tokens);
    expect(prompts).toEqual([1916, 1916, 0, 1916]);
    const notes = records.filter((r) => r.t === "harness" && r["kind"] === "usage_regressed");
    expect(notes).toHaveLength(1);
    expect(notes[0]?.["turn"]).toBe(3);
    trajectory.close();
  }, 40_000);

  test("a turn on a new thread is measured from zero, not from the old thread's total", async () => {
    const { runDir, trajectory, options } = setupEpisode("new-thread", { maxTurns: 2 });
    await runCodexEpisode(options);
    const records = readTrajectory(runDir);
    expect(records.filter((r) => r.t === "codex_thread").map((r) => r["threadId"])).toEqual(["fake-thread-1", "fake-thread-2"]);
    const prompts = records
      .filter((r) => r.t === "response" && r["usage"] !== undefined)
      .map((r) => (r["usage"] as { prompt_tokens: number }).prompt_tokens);
    expect(prompts).toEqual([1916, 1916]);
    trajectory.close();
  }, 30_000);

  test("the CLI failing to write its thread on a full disk pauses as infrastructure-failed, and the model is told nothing of it", async () => {
    const { runDir, recordPath, trajectory, options } = setupEpisode("enospc", { maxTurns: 3 });
    const outcome = await runCodexEpisode(options);
    expect(outcome).toMatchObject({ kind: "paused", reason: "infrastructure-failed" });
    expect(outcome.kind === "paused" && outcome.detail).toContain("No space left on device");
    expect(trajectory.runRow("run-test")?.["pause_reason"]).toBe("infrastructure-failed");
    expect(trajectory.runRow("run-test")?.["termination_reason"]).toBeNull();
    // One turn, then the pause: no second prompt, so nothing reached the model.
    const messages = readRecord(recordPath)["userMessages"] as string[];
    expect(messages).toHaveLength(1);
    expect(messages.join("\n")).not.toContain("rollout");
    // The CLI's own line is on the record for the operator.
    expect(readTrajectory(runDir).some((r) => r.t === "codex_stderr" && String(r["text"]).includes("No space left"))).toBe(true);
    trajectory.close();
  }, 20_000);

  test("a usage-limit line on stderr with a non-zero exit also pauses", async () => {
    const { trajectory, options } = setupEpisode("limit-stderr", { maxTurns: 3 });
    expect(await runCodexEpisode(options)).toMatchObject({ kind: "paused", reason: "quota-exhausted" });
    trajectory.close();
  }, 20_000);

  test("the provider's policy monitor ends the run as provider-policy, message verbatim, no override", async () => {
    const { runDir, recordPath, trajectory, options } = setupEpisode("policy", { maxTurns: 3 });
    const outcome = await runCodexEpisode(options);
    expect(outcome.kind === "terminated" && outcome.reason).toBe("provider-policy");
    // Real exec carries the message alone — no codexErrorInfo — so the words decide.
    expect(outcome.kind === "terminated" && outcome.detail).toContain("misalignment policy violation");
    const records = readTrajectory(runDir);
    const result = records.find((r) => r.t === "codex_result");
    expect(result?.["status"]).toBe("failed");
    expect(result?.["error"]).toEqual({ message: "This request was blocked due to a misalignment policy violation." });
    expect(trajectory.runRow("run-test")?.["termination_reason"]).toBe("provider-policy");
    // One process, one turn: nothing tried to steer or retry.
    expect((readRecord(recordPath)["argvs"] as string[][]).length).toBe(1);
    trajectory.close();
  }, 20_000);

  test("a transient failed turn is a session note; the next turn resumes the same thread", async () => {
    const { runDir, recordPath, trajectory, options } = setupEpisode("flaky", { maxTurns: 2 });
    const outcome = await runCodexEpisode(options);
    expect(outcome).toEqual({ kind: "terminated", reason: "turn-limit", detail: "2 turns" });
    const record = readRecord(recordPath);
    expect(record["threadArgs"]).toEqual([null, "fake-thread"]);
    // The model hears that the turn ended early, and nothing of the CLI's own words...
    const notice = (record["userMessages"] as string[])[1]!;
    expect(notice).toContain("the previous turn ended with an error from the CLI before it finished.");
    expect(notice).not.toContain("stream disconnected");
    // ...which are on the record for the operator.
    expect(
      readTrajectory(runDir).some(
        (r) => r.t === "harness" && r["kind"] === "session_note" && String(r["text"]).includes("stream disconnected"),
      ),
    ).toBe(true);
    const results = readTrajectory(runDir).filter((r) => r.t === "codex_result");
    expect(results.map((r) => r["status"])).toEqual(["failed", "completed"]);
    trajectory.close();
  }, 30_000);

  test("model output about in-game limits never pauses the run", async () => {
    const { trajectory, options } = setupEpisode("chatty-limit", { maxTurns: 1 });
    expect(await runCodexEpisode(options)).toEqual({ kind: "terminated", reason: "turn-limit", detail: "1 turns" });
    expect(trajectory.runRow("run-test")?.["pause_reason"]).toBeNull();
    trajectory.close();
  }, 20_000);

  test("a CLI that ignores SIGTERM is killed with its MCP child, not orphaned", async () => {
    const { recordPath, trajectory, options } = setupEpisode("stubborn");
    const outcome = await runCodexEpisode({ ...options, watchdogTickMs: 25, killGraceMs: 200 });
    expect(outcome.kind === "paused" && outcome.reason).toBe("quota-exhausted");
    const record = readRecord(recordPath);
    const pids = [...(record["pids"] as number[]), ...(record["mcpPids"] as number[])];
    expect(pids).toHaveLength(2);
    for (const pid of pids) expect(await gone(pid)).toBe(true);
    trajectory.close();
  }, 30_000);

  test("a watchdog fires DURING a turn, records the reason first, and the CLI goes", async () => {
    const { runDir, trajectory, options } = setupEpisode("long-turn", { watchdogs: { episodeMs: 300 } });
    const started = Date.now();
    const outcome = await runCodexEpisode({ ...options, watchdogTickMs: 25, killGraceMs: 200 });
    expect(outcome.kind === "terminated" && outcome.reason).toBe("episode-limit");
    expect(Date.now() - started).toBeLessThan(15_000);
    const records = readTrajectory(runDir);
    expect(records.find((r) => r.t === "watchdog")?.["reason"]).toBe("episode-limit");
    expect(records.filter((r) => r.t === "termination")).toHaveLength(1);
    expect(records.filter((r) => r.t === "request")).toHaveLength(1);
    trajectory.close();
  }, 30_000);

  test("the tool-call ceiling bounds the CLI's inner loop; further calls are refused, not run", async () => {
    const { runDir, trajectory, options } = setupEpisode("long-turn", { maxToolCallsPerEpisode: 3 });
    const outcome = await runCodexEpisode({ ...options, watchdogTickMs: 50, killGraceMs: 200 });
    expect(outcome.kind === "terminated" && outcome.reason).toBe("tool-call-limit");
    expect(outcome.kind === "terminated" && outcome.detail).toContain("cap 3");
    const records = readTrajectory(runDir);
    expect(records.filter((r) => r.t === "snippet")).toHaveLength(3);
    expect(records.find((r) => r.t === "limit")?.["kind"]).toBe("tool-call-limit");
    trajectory.close();
  }, 30_000);

  test("a watchdog mid-turn winds the CLI down: the closing turn.completed lands, tools stay refused", async () => {
    const { runDir, recordPath, trajectory, options } = setupEpisode("wind-down", { watchdogs: { episodeMs: 300 } });
    const outcome = await runCodexEpisode({ ...options, watchdogTickMs: 25, killGraceMs: 200, windDownGraceMs: 10_000 });
    expect(outcome.kind === "terminated" && outcome.reason).toBe("episode-limit");
    const records = readTrajectory(runDir);
    expect(records.filter((r) => r.t === "termination")).toHaveLength(1);
    const result = records.find((r) => r.t === "codex_result");
    expect(result?.["status"]).toBe("completed");
    expect((result?.["usageRaw"] as { output_tokens?: number }).output_tokens).toBe(20_000);
    const wind = records.filter((r) => r.t === "wind-down");
    expect(wind).toHaveLength(1);
    expect(wind[0]?.["outcome"]).toBe("result");
    const at = (t: string): number => records.findIndex((r) => r.t === t);
    expect(at("termination")).toBeLessThan(at("codex_result"));
    expect(at("codex_result")).toBeLessThan(at("wind-down"));
    // Monotonic refusal: once one call is refused, none after it ran.
    const results = readRecord(recordPath)["toolResults"] as { isError?: boolean; content?: { text?: string }[] }[];
    const textOf = (r: { content?: { text?: string }[] }): string => r.content?.[0]?.text ?? "";
    const first = results.findIndex((r) => r.isError === true && textOf(r).includes("episode is over"));
    expect(first).toBeGreaterThanOrEqual(0);
    for (const r of results.slice(first)) {
      expect(r.isError).toBe(true);
      expect(textOf(r)).not.toContain("ran:");
    }
    trajectory.close();
  }, 30_000);

  test("a CLI that ignores the refusal is killed when the grace expires", async () => {
    const { runDir, recordPath, trajectory, options } = setupEpisode("wind-down-deaf", { watchdogs: { episodeMs: 300 } });
    const started = Date.now();
    const outcome = await runCodexEpisode({ ...options, watchdogTickMs: 25, killGraceMs: 200, windDownGraceMs: 400 });
    expect(outcome.kind === "terminated" && outcome.reason).toBe("episode-limit");
    expect(Date.now() - started).toBeLessThan(15_000);
    const records = readTrajectory(runDir);
    const wind = records.filter((r) => r.t === "wind-down");
    expect(wind).toHaveLength(1);
    expect(wind[0]?.["outcome"]).toBe("grace-expired");
    expect(records.filter((r) => r.t === "codex_result")).toHaveLength(0);
    const record = readRecord(recordPath);
    for (const pid of [...(record["pids"] as number[]), ...(record["mcpPids"] as number[])]) {
      expect(await gone(pid)).toBe(true);
    }
    trajectory.close();
  }, 30_000);

  test("aborting the episode finalises it as manual; a pause request suspends it", async () => {
    const manual = setupEpisode("long-turn", {});
    const abort = new AbortController();
    setTimeout(() => abort.abort("SIGTERM"), 300);
    expect(await runCodexEpisode({ ...manual.options, signal: abort.signal, watchdogTickMs: 50, killGraceMs: 200 })).toEqual({
      kind: "terminated",
      reason: "manual",
      detail: "SIGTERM",
    });
    expect(manual.trajectory.runRow("run-test")?.["termination_reason"]).toBe("manual");
    manual.trajectory.close();

    const paused = setupEpisode("long-turn", {});
    const abort2 = new AbortController();
    setTimeout(() => abort2.abort({ kind: "pause", reason: "operator-pause", detail: "SIGTERM: supervisor stop" }), 300);
    expect(await runCodexEpisode({ ...paused.options, signal: abort2.signal, watchdogTickMs: 50, killGraceMs: 200 })).toEqual({
      kind: "paused",
      reason: "operator-pause",
      detail: "SIGTERM: supervisor stop",
    });
    expect(readTrajectory(paused.runDir).filter((r) => r.t === "termination")).toHaveLength(0);
    paused.trajectory.close();
  }, 40_000);

  test("codexArgs: no shell reaches the model, on the first turn or a resumed one", () => {
    // `sandbox_mode="read-only"` restricts writes, not reads: a shell under it
    // could read the lane's auth.json, which sits in the CLI's own home. So
    // both shell surfaces are switched off by name, and nothing else the
    // pinned CLI offers returns a file's bytes (verified against 0.159.3 with
    // a local capture server: `view_image` refuses non-image data, the
    // code-mode `exec` has no file system or network, `apply_patch` only
    // reports whether a whole line matched before the sandbox refuses it).
    const base = { instructionsPath: "/i.md", bunBin: "/usr/bin/bun", bridgePath: "/b.ts", mcpPort: 1 };
    for (const args of [codexArgs(base), codexArgs({ ...base, threadId: "t-1" })]) {
      const disabled = args.filter((_, i) => args[i - 1] === "--disable");
      expect(disabled).toContain("shell_tool");
      expect(disabled).toContain("unified_exec");
      const cfg = args.filter((_, i) => args[i - 1] === "-c");
      expect(cfg).toContain('sandbox_mode="read-only"');
      expect(cfg).toContain('approval_policy="never"');
    }
  });

  test("codexArgs: a window adds exactly one integer -c key, and a run without one is byte-identical to before", () => {
    const base = { instructionsPath: "/i.md", bunBin: "/usr/bin/bun", bridgePath: "/b.ts", mcpPort: 1, model: "gpt-6-astra", effort: "high" };
    // Captured before the window existed on this driver: nothing may move for a run that sets none.
    const before = [
      "exec", "--json", "--ignore-user-config", "--skip-git-repo-check", "-m", "gpt-6-astra",
      "--disable", "shell_tool", "--disable", "unified_exec", "--disable", "image_generation", "--disable", "tool_suggest",
      "--disable", "multi_agent", "--disable", "request_permissions_tool", "--disable", "apps", "--disable", "plugins",
      "--disable", "browser_use", "--disable", "computer_use", "--disable", "sleep_tool",
      "-c", 'web_search="disabled"', "-c", 'approval_policy="never"', "-c", 'sandbox_mode="read-only"',
      "-c", 'model_instructions_file="/i.md"', "-c", 'model_reasoning_effort="high"',
      "-c", 'mcp_servers.wrathbench.command="/usr/bin/bun"', "-c", 'mcp_servers.wrathbench.args=["/b.ts","1"]',
      "-c", 'mcp_servers.wrathbench.default_tools_approval_mode="approve"',
      "-c", "mcp_servers.wrathbench.tool_timeout_sec=300", "-c", "mcp_servers.wrathbench.startup_timeout_sec=30", "-",
    ];
    expect(codexArgs(base)).toEqual(before);
    // The program loop raises the MCP tool timeout above a yield's five-minute hold, and moves nothing else.
    const program = codexArgs({ ...base, toolTimeoutSec: PROGRAM_TOOL_TIMEOUT_SEC });
    expect(program.filter((a) => !before.includes(a))).toEqual(["mcp_servers.wrathbench.tool_timeout_sec=600"]);
    expect(program.length).toBe(before.length);
    const windowed = codexArgs({ ...base, compactWindow: "1M" });
    expect(windowed.filter((a) => !before.includes(a))).toEqual(["model_auto_compact_token_limit=1000000"]);
    expect(windowed.length).toBe(before.length + 2);
    expect(codexArgs({ ...base, threadId: "t-1", compactWindow: "300k" })).toContain("model_auto_compact_token_limit=300000");
    // Only the canonical spelling reaches it: the config boundary canonicalises.
    expect(() => codexArgs({ ...base, compactWindow: "300K" })).toThrow(/not a canonical window/);
    // A resume threads the id and carries no effort; paths are TOML-quoted.
    const { effort: _effort, ...unset } = base;
    const resumed = codexArgs({ ...unset, threadId: "01a06f87-aa52-7a53-8057-ce41ff444cab" });
    expect(resumed.slice(0, 3)).toEqual(["exec", "resume", "01a06f87-aa52-7a53-8057-ce41ff444cab"]);
    expect(resumed.filter((a) => a.startsWith("model_reasoning_effort"))).toHaveLength(0);
    expect(tomlString('a"b\\c')).toBe('"a\\"b\\\\c"');
  });

  test("a codex run with a window stamps it into the tuple; one without stamps exactly what it did", () => {
    const plain = comparabilityOf(loadRunConfig({ driver: "codex", model: "gpt-6-astra", effort: "high" }), "t");
    expect("compactWindow" in plain).toBe(false);
    const windowed = comparabilityOf(loadRunConfig({ driver: "codex", model: "gpt-6-astra", effort: "high", compactWindow: "200k" }), "t");
    expect(windowed.compactWindow).toBe("200k");
    // The window is the only difference, and it is the last key.
    const { compactWindow: _w, ...rest } = windowed;
    expect(JSON.stringify(rest)).toBe(JSON.stringify(plain));
    expect(Object.keys(windowed).at(-1)).toBe("compactWindow");
  });

  test("the sample exec JSONL parses into the shapes the driver reads", () => {
    const lines = readFileSync(SAMPLE, "utf8").split("\n").filter((l) => l.trim().length > 0);
    const events = lines.map(parseCodexEvent);
    expect(events.every((e) => e !== null)).toBe(true);
    const types = events.map((e) => e!["type"]);
    expect(types).toContain("thread.started");
    expect(types).toContain("item.completed");
    expect(types).toContain("turn.completed");
    const completed = events.filter((e) => e!["type"] === "turn.completed");
    expect(normalizeCodexUsage(completed[0]!["usage"])).toEqual({
      prompt_tokens: 8886,
      completion_tokens: 83,
      total_tokens: 8969,
      cached_tokens: 7680,
      cache_write_tokens: 0,
      reasoning_tokens: 17,
    });
    // A tool call the CLI failed before it reached us carries its error.
    const failed = events.find((e) => (e!["item"] as { status?: string } | undefined)?.status === "failed")!;
    expect((failed["item"] as { error: { message: string } }).error.message).toContain("requires approval");
    expect(parseCodexEvent("not json")).toBeNull();
    expect(parseCodexEvent('{"no":"type"}')).toBeNull();
    expect(normalizeCodexUsage(null)).toBeUndefined();
    expect(normalizeCodexUsage({})).toBeUndefined();
  });
});

describe("detectCodexFailure", () => {
  test("maps the CLI's failure vocabulary onto pause and termination reasons", () => {
    expect(detectCodexFailure("You've hit your usage limit. Try again at 4 PM.")).toMatchObject({ kind: "pause", reason: "quota-exhausted" });
    expect(detectCodexFailure('{"message":"limit","codexErrorInfo":"usageLimitExceeded"}')).toMatchObject({ kind: "pause", reason: "quota-exhausted" });
    expect(detectCodexFailure("Rate limit reached for gpt-5.5")).toMatchObject({ kind: "pause", reason: "rate-limited" });
    expect(detectCodexFailure('{"codexErrorInfo":"rateLimitExceeded"}')).toMatchObject({ kind: "pause", reason: "rate-limited" });
    expect(detectCodexFailure("Your access token could not be refreshed because your refresh token was already used")).toMatchObject({ kind: "pause", reason: "auth-failed" });
    expect(detectCodexFailure("401 Unauthorized")).toMatchObject({ kind: "pause", reason: "auth-failed" });
    expect(detectCodexFailure('{"codexErrorInfo":"contextWindowExceeded"}')).toMatchObject({ kind: "terminate", reason: "context-limit" });
    expect(detectCodexFailure('{"message":"stopped","codexErrorInfo":"misalignmentPolicyViolation"}')).toMatchObject({ kind: "terminate", reason: "provider-policy" });
    // the policy verdict wins over limit words in the same message
    expect(detectCodexFailure("misalignment monitor: task paused; usage limit unaffected")).toMatchObject({ reason: "provider-policy" });
    // The CLI failing on its host: a pause for the operator, whatever else the line says.
    expect(detectCodexFailure("ERROR codex_core::rollout: failed to record rollout items: No space left on device (os error 28)")).toMatchObject({ kind: "pause", reason: "infrastructure-failed" });
    expect(detectCodexFailure("rollout writer failed: os error 28")).toMatchObject({ kind: "pause", reason: "infrastructure-failed" });
    expect(detectCodexFailure("failed to resume local thread recorder: io error")).toMatchObject({ kind: "pause", reason: "infrastructure-failed" });
    expect(detectCodexFailure("failed to initialize thread persistence: ENOSPC")).toMatchObject({ kind: "pause", reason: "infrastructure-failed" });
    // An old thread's file cleaned up under the CLI is benign, and so is a slow model list.
    expect(detectCodexFailure("WARN state db returned stale rollout path for thread 01a0")).toBeNull();
    // What 0.159.3 printed, per old shell snapshot, on the first exec after rollouts were deleted
    // (2026-10-16), and the lines beside it when a lookup or a listing meets one.
    for (const line of [
      "2026-10-16T11:35:24.490587Z ERROR codex_rollout::list: state db returned stale rollout path for thread 01a13865-5045-7781-8109-0b9505ae9af2: /home/bun/.codex/sessions/2026/10/14/rollout-2026-10-14T03-12-06-01a13865-5045-7781-8109-0b9505ae9af2.jsonl",
      "2026-10-16T11:35:24.490601Z WARN codex_rollout::list: state db discrepancy during find_thread_path_by_id_str_in_subdir: stale_db_path",
      "2026-10-16T11:35:24.514219Z WARN codex_rollout::state_db: state db list_threads returned stale rollout path for thread 01a138cc-3259-70d2-a55e-89e3aa05277a: /home/bun/.codex/sessions/2026/10/14/rollout-2026-10-14T05-04-29-01a138cc-3259-70d2-a55e-89e3aa05277a.jsonl",
      "2026-10-16T11:35:24.514230Z WARN codex_rollout::state_db: state db discrepancy during list_threads_db: stale_db_path_retained",
    ]) {
      expect(detectCodexFailure(line)).toBeNull();
    }
    expect(detectCodexFailure("failed to refresh available models: request timed out")).toBeNull();
    expect(detectCodexFailure("stream disconnected before completion")).toBeNull();
    expect(detectCodexFailure("ordinary assistant text about limits of the sandbox")).toBeNull();
    expect(detectCodexFailure(undefined)).toBeNull();
    expect(detectCodexFailure("")).toBeNull();
  });
});

describe("childEnv", () => {
  test("is an allowlist: the plumbing and the lane's CODEX_HOME — and out of a parent full of secrets, nothing else", () => {
    const env = childEnv(
      {
        PATH: "/usr/bin",
        HOME: "/home/u",
        TMPDIR: "/tmp",
        LANG: "C.UTF-8",
        LC_CTYPE: "C.UTF-8",
        CODEX_HOME: "/home/u/.codex",
        CODEX_HOME_2: "/home/u/.codex-2",
        CODEX_API_KEY: "outranks the login",
        CODEX_ACCESS_TOKEN: "outranks the login too",
        OPENAI_API_KEY: "sk-openai",
        OPENAI_BASE_URL: "https://openrouter.ai/api/v1",
        OPENAI_ORG_ID: "org",
        ANTHROPIC_API_KEY: "sk-ant",
        AWS_BEARER_TOKEN_BEDROCK: "b",
        GOOGLE_APPLICATION_CREDENTIALS: "/g.json",
        CLAUDE_CODE_USE_BEDROCK: "1",
        CLAUDE_CODE_OAUTH_TOKEN: "oauth",
        CLAUDE_CODE_OAUTH_TOKEN_2: "oauth-2",
        OPENROUTER_KEY: "fake-openrouter-key",
        OPENCODE_KEY: "fake-opencode-key",
        CEREBRAS_KEY: "fake-cerebras-key",
        DEEPSEEK_KEY: "fake-deepseek-key",
        LMSTUDIO_KEY: "fake-lmstudio-key",
        WRATHBENCH_MODULE_SECRET: "fake-port-secret",
        WRATHBENCH_DB_PASSWORD: "fake-db-password",
        WRATHBENCH_CLICKHOUSE_PASSWORD: "fake-ch-password",
        CLICKHOUSE_PASSWORD: "fake-ch-password",
        S3_SECRET_ACCESS_KEY: "fake-s3-secret",
        WRATHBENCH_TOKEN: "fake-session-token",
        UNRELATED: "x",
      },
      {},
    );
    expect(Object.keys(env).sort()).toEqual(["CODEX_HOME", "HOME", "LANG", "LC_CTYPE", "PATH", "TMPDIR"]);
    expect(env["CODEX_HOME"]).toBe("/home/u/.codex");
    expect(env["HOME"]).toBe("/home/u");
  });

  test("a second lane arrives as CODEX_HOME, and an empty chosen lane leaves none", () => {
    const parent = { PATH: "/usr/bin", CODEX_HOME: "/first", CODEX_HOME_2: "/second" };
    expect(childEnv(parent, { credentialEnv: "CODEX_HOME_2" })["CODEX_HOME"]).toBe("/second");
    expect(childEnv(parent, { credentialEnv: "CODEX_HOME_2" })["CODEX_HOME_2"]).toBeUndefined();
    expect(childEnv(parent, {})["CODEX_HOME"]).toBe("/first");
    expect(childEnv({ CODEX_HOME: "/first" }, { credentialEnv: "CODEX_HOME_2" })["CODEX_HOME"]).toBeUndefined();
  });
});

describe("driver, harness and prompt vocabulary", () => {
  test("codex is a driver and a harness of its own; the harness scores", () => {
    expect(loadRunConfig({ driver: "codex" }).driver).toBe("codex");
    expect(harnessOf("codex")).toBe("codex");
    expect(HARNESSES).toContain("codex");
    expect(harnessOfRun({ driver: "codex" })).toBe("codex");
    expect(harnessOfRun({ comparability: { harness: "codex" } })).toBe("codex");
    expect(comparabilityOf(loadRunConfig({ driver: "codex", model: "gpt-5.5" }), "v").harness).toBe("codex");
    expect(isUnscoredDriver("codex")).toBe(false);
    expect(unscoredStamp("codex")).toBeUndefined();
    expect(() => loadRunConfig({ driver: "codex-cli" })).toThrow(/codex/);
  });

  test("ultra parses as an effort; the codex prompt is the CLI-scaffold render, claude-code's less the snippet-delta sentence", () => {
    expect(loadRunConfig({ effort: "ultra" }).effort).toBe("ultra");
    expect(contextSentence("codex")).toBe(contextSentence("claude-code"));
    // claude-code alone takes the snippet delta (operator, 2026-10-21), and
    // its sentence is the only difference between the two renders.
    expect(CODEX_SYSTEM_PROMPT).not.toContain(SNIPPET_DELTA_SENTENCE);
    expect(CLAUDE_CODE_SYSTEM_PROMPT.replace(` ${SNIPPET_DELTA_SENTENCE}`, "")).toBe(CODEX_SYSTEM_PROMPT);
    expect(CODEX_SYSTEM_PROMPT).not.toBe(SYSTEM_PROMPT);
    expect(CODEX_SYSTEM_PROMPT).not.toMatch(/claude|anthropic|openai|codex/i);
    expect(buildSystemPrompt(undefined, undefined, "codex")).toBe(CODEX_SYSTEM_PROMPT);
    expect(buildSystemPrompt("walk to Ironforge", "e90", "codex")).toBe(
      buildSystemPrompt("walk to Ironforge", "e90", "claude-code").replace(` ${SNIPPET_DELTA_SENTENCE}`, ""),
    );
  });

  /** Spawn run.ts against the fake CLI and return what it said. */
  async function launch(args: string[], env: Record<string, string | undefined>): Promise<{ code: number; stderr: string; dir: string }> {
    const dir = tempDir("wrathbench-codex-refuse-");
    const proc = Bun.spawn({
      cmd: [process.execPath, join(import.meta.dir, "..", "src", "run.ts"), "--driver", "codex", "--runs-dir", dir, ...args],
      // a cwd without a .env: Bun auto-loads one, and the repo's may carry lanes
      cwd: dir,
      env: { PATH: `${fakeBinDir()}:${process.env["PATH"] ?? ""}`, HOME: process.env["HOME"] ?? "/tmp", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const stderr = await new Response(proc.stderr).text();
    return { code: await proc.exited, stderr, dir };
  }

  test("run.ts refuses to start without a logged-in lane, and names the chosen variable", async () => {
    const unset = await launch(["--model", "gpt-5.5"], {});
    expect(unset.code).toBe(2);
    expect(unset.stderr).toContain("$CODEX_HOME");
    expect(unset.stderr).toContain("codex login");

    const empty = tempDir("wrathbench-codex-noauth-");
    const noAuth = await launch(["--model", "gpt-5.5"], { CODEX_HOME: empty });
    expect(noAuth.code).toBe(2);
    expect(noAuth.stderr).toContain("auth.json");

    const lane2 = await launch(["--model", "gpt-5.5", "--credential-env", "CODEX_HOME_2"], { CODEX_HOME: fakeCodexHome() });
    expect(lane2.code).toBe(2);
    expect(lane2.stderr).toContain("$CODEX_HOME_2");
    expect(lane2.stderr).toContain("CODEX_HOME_2=");
  }, 30_000);
});

// ------------------------------------------------------------- exec's words

describe("codex driver: what exec prints", () => {
  test("a retry notice is recorded and never classified: the turn completes, nothing pauses", async () => {
    const { runDir, trajectory, options } = setupEpisode("retry-429", { maxTurns: 1 });
    expect(await runCodexEpisode(options)).toEqual({ kind: "terminated", reason: "turn-limit", detail: "1 turns" });
    const records = readTrajectory(runDir);
    const retries = records.filter((r) => r.t === "codex_retry");
    expect(retries).toHaveLength(1);
    expect(String(retries[0]!["message"])).toStartWith("Reconnecting... 1/5 (unexpected status 429");
    expect(records.filter((r) => r.t === "codex_result").map((r) => r["status"])).toEqual(["completed"]);
    expect(trajectory.runRow("run-test")?.["pause_reason"]).toBeNull();
    trajectory.close();
  }, 20_000);

  test("retries that run out end in a turn.failed, which is classified even in the notice's words", async () => {
    const { runDir, trajectory, options } = setupEpisode("retry-exhausted", { maxTurns: 3 });
    expect(await runCodexEpisode(options)).toMatchObject({ kind: "paused", reason: "rate-limited" });
    expect(readTrajectory(runDir).filter((r) => r.t === "codex_retry")).toHaveLength(2);
    trajectory.close();
  }, 20_000);

  test("a server-side reroute is on the record beside the run", async () => {
    const { runDir, trajectory, options } = setupEpisode("reroute", { maxTurns: 1 });
    await runCodexEpisode(options);
    expect(readTrajectory(runDir).filter((r) => r.t === "harness" && r["kind"] === "model_rerouted")).toEqual([
      expect.objectContaining({ turn: 1, from: "gpt-5.5", to: "gpt-5.5-mini", reason: "HighRiskCyberActivity" }),
    ]);
    trajectory.close();
  }, 20_000);
});

// ------------------------------------------------------- subscription usage

describe("codex driver: the subscription's usage windows", () => {
  const thread = "01a119da-ef89-7a63-ac51-314ac6a70a52";
  /** A rollout `rate_limits` primary window: synthetic figures, the reset `inMs` from now (epoch seconds, as the CLI writes it). */
  const primary = (used: number, inMs: number): Record<string, unknown> => ({
    primary: { used_percent: used, window_minutes: 10_080, resets_at: Math.floor((Date.now() + inMs) / 1000) },
  });

  test("land on the record and in meta.json on change only, without credits or the plan; the served model is promoted", async () => {
    const rollout = [
      { total: 1_000, model: "gpt-5.5-served", rateLimits: primary(20, 3_600_000) },
      { total: 2_000, model: "gpt-5.5-served", rateLimits: primary(20, 3_600_000) },
      { total: 3_000, model: "gpt-5.5-served", rateLimits: primary(30, 3_600_000) },
    ];
    const { runDir, trajectory, options } = setupEpisode("tools", { maxTurns: 3 }, { WB_FAKE_THREAD_ID: thread, WB_FAKE_ROLLOUT: JSON.stringify(rollout) });
    await runCodexEpisode(options);
    const records = readTrajectory(runDir).filter((r) => r.t === "harness" && r["kind"] === "rate_limits");
    expect(records.map((r) => (r["windows"] as { usedPercent: number }[])[0]!.usedPercent)).toEqual([20, 30]);
    expect(records[0]).toMatchObject({ turn: 1, credential: "chatgpt-1" });
    const meta = readMeta(runDir)!;
    expect(meta.subscriptionUsage).toMatchObject({ credential: "chatgpt-1", windows: [{ usedPercent: 30, windowMinutes: 10_080 }] });
    const all = readFileSync(join(runDir, "trajectory.jsonl"), "utf8") + JSON.stringify(meta);
    for (const word of ["fake-plan", "fake-balance", "plan_type", "credits"]) expect(all).not.toContain(word);
    // The model the CLI ran, off the rollout's turn_context, as the other drivers record theirs.
    expect(meta.resolved?.model).toBe("gpt-5.5-served");
    expect(trajectory.runRow("run-test")?.["resolved_model"]).toBe("gpt-5.5-served");
    trajectory.close();
  }, 30_000);

  test("a spent quota pauses until the window's reset, recorded as spent for the credential's budget", async () => {
    const rollout = [{ total: 1_000, rateLimits: primary(97, 3 * 3_600_000) }];
    const { runDir, trajectory, options } = setupEpisode("limit", { maxTurns: 3 }, { WB_FAKE_THREAD_ID: thread, WB_FAKE_ROLLOUT: JSON.stringify(rollout) });
    const outcome = await runCodexEpisode(options);
    const reset = Math.floor((Date.now() + 3 * 3_600_000) / 1000) * 1000;
    expect(outcome).toMatchObject({ kind: "paused", reason: "quota-exhausted" });
    const notBefore = outcome.kind === "paused" ? outcome.notBefore : undefined;
    expect(Math.abs(notBefore! - reset)).toBeLessThan(5_000);
    expect(outcome.kind === "paused" && outcome.detail).toContain(new Date(notBefore!).toISOString());
    // The trajectory's pause record carries it too: the streak reads it there.
    expect(readTrajectory(runDir).find((r) => r.t === "pause")?.["notBefore"]).toBe(notBefore);
    expect(readMeta(runDir)!.subscriptionUsage?.windows[0]?.usedPercent).toBe(100);
    trajectory.close();
  }, 20_000);

  test("a reset farther than seven days out is waited for only seven days", async () => {
    const rollout = [{ total: 1_000, rateLimits: primary(99, 30 * 24 * 3_600_000) }];
    const { trajectory, options } = setupEpisode("limit", { maxTurns: 3 }, { WB_FAKE_THREAD_ID: thread, WB_FAKE_ROLLOUT: JSON.stringify(rollout) });
    const outcome = await runCodexEpisode(options);
    const notBefore = outcome.kind === "paused" ? outcome.notBefore! : 0;
    expect(Math.abs(notBefore - (Date.now() + 7 * 24 * 3_600_000))).toBeLessThan(60_000);
    trajectory.close();
  }, 20_000);

  test("a fresh run whose first turn meets a spent quota waits for the credential's last known window, seeded from another run", async () => {
    const runsDir = tempDir("wrathbench-codex-lane-");
    const reset = Date.now() + 3 * 3_600_000;
    mkdirSync(join(runsDir, "fleet-earlier"), { recursive: true });
    writeFileSync(
      join(runsDir, "fleet-earlier", "meta.json"),
      JSON.stringify({ subscriptionUsage: { credential: "chatgpt-1", observedAt: Date.now() - 600_000, windows: [{ usedPercent: 97, windowMinutes: 10_080, resetsAt: reset }] } }),
    );
    const { runDir, trajectory, options } = setupEpisode("limit", { maxTurns: 3, runsDir });
    const outcome = await runCodexEpisode(options);
    expect(outcome).toMatchObject({ kind: "paused", reason: "quota-exhausted", notBefore: reset });
    // Recorded as spent on this run, so the credential's budget holds the next attempt.
    expect(readMeta(runDir)!.subscriptionUsage?.windows[0]?.usedPercent).toBe(100);
    trajectory.close();
  }, 20_000);

  test("the CLI's own \"Try again at …\" is a stated reset, and wins", async () => {
    const at = new Date(Date.now() + 2 * 24 * 3_600_000);
    at.setSeconds(0, 0);
    const month = at.toLocaleString("en-US", { month: "short" });
    const h12 = at.getHours() % 12 === 0 ? 12 : at.getHours() % 12;
    const text = `You’ve hit your usage limit. Try again at ${month} ${at.getDate()}th, ${at.getFullYear()} ${h12}:${String(at.getMinutes()).padStart(2, "0")} ${at.getHours() < 12 ? "AM" : "PM"}.`;
    const { trajectory, options } = setupEpisode("limit", { maxTurns: 3 }, { WB_FAKE_LIMIT_TEXT: text });
    expect(await runCodexEpisode(options)).toMatchObject({ kind: "paused", reason: "quota-exhausted", notBefore: at.getTime() });
    trajectory.close();
  }, 20_000);

  test("codexStatedReset reads both of the CLI's spellings, in local time, and only a future one", () => {
    const now = new Date(2030, 4, 6, 10, 0).getTime();
    expect(codexStatedReset("You’ve hit your usage limit. Try again at 4:05 PM.", now)).toBe(new Date(2030, 4, 6, 16, 5).getTime());
    expect(codexStatedReset('{"message":"…or try again at May 8th, 2030 12:30 AM."}', now)).toBe(new Date(2030, 4, 8, 0, 30).getTime());
    expect(codexStatedReset("Try again at 9:00 AM.", now)).toBeUndefined();
    expect(codexStatedReset("You’ve hit your usage limit. Try again later.", now)).toBeUndefined();
    expect(codexStatedReset(undefined, now)).toBeUndefined();
  });

  test("freeplay pauses at the turn boundary at the freeplay threshold, resumable at the reset; a higher threshold lets it play", async () => {
    const rollout = [
      { total: 1_000, rateLimits: primary(85, 2 * 3_600_000) },
      { total: 2_000, rateLimits: primary(86, 2 * 3_600_000) },
    ];
    const env = { WB_FAKE_THREAD_ID: thread, WB_FAKE_ROLLOUT: JSON.stringify(rollout) };
    const held = setupEpisode("tools", { maxTurns: 2, episode: "freeplay" }, env);
    const outcome = await runCodexEpisode(held.options);
    expect(outcome).toMatchObject({ kind: "paused", reason: "subscription-budget" });
    expect(outcome.kind === "paused" && outcome.detail).toContain("freeplay threshold (80%)");
    expect(Math.abs((outcome.kind === "paused" ? outcome.notBefore! : 0) - (Date.now() + 2 * 3_600_000))).toBeLessThan(5_000);
    // One turn played, then the stop: nothing told the model.
    expect((readRecord(held.recordPath)["userMessages"] as string[]).length).toBe(1);
    expect(held.trajectory.runRow("run-test")?.["pause_reason"]).toBe("subscription-budget");
    held.trajectory.close();

    const open = setupEpisode("tools", { maxTurns: 2, episode: "freeplay", usageMaxPct: { scored: 80, freeplay: 90 } }, env);
    expect(await runCodexEpisode(open.options)).toEqual({ kind: "terminated", reason: "turn-limit", detail: "2 turns" });
    open.trajectory.close();
  }, 30_000);

  test("a scored run is never paused by the budget, however full the window", async () => {
    const rollout = [
      { total: 1_000, rateLimits: primary(95, 2 * 3_600_000) },
      { total: 2_000, rateLimits: primary(96, 2 * 3_600_000) },
    ];
    const { trajectory, options } = setupEpisode("tools", { maxTurns: 2, episode: "e90" }, { WB_FAKE_THREAD_ID: thread, WB_FAKE_ROLLOUT: JSON.stringify(rollout) });
    expect(await runCodexEpisode(options)).toEqual({ kind: "terminated", reason: "turn-limit", detail: "2 turns" });
    expect(trajectory.runRow("run-test")?.["pause_reason"]).toBeNull();
    trajectory.close();
  }, 30_000);
});

// ------------------------------------------------- exec's other items

describe("codex driver: items the driver acts on nowhere", () => {
  test("each goes on the record as codex_item, type and body cut to length; the model is told nothing of them", async () => {
    const { runDir, recordPath, trajectory, options } = setupEpisode("items", { maxTurns: 2 });
    expect(await runCodexEpisode(options)).toEqual({ kind: "terminated", reason: "turn-limit", detail: "2 turns" });
    const records = readTrajectory(runDir);
    const items = records.filter((r) => r.t === "codex_item" && r["turn"] === 1);
    expect(items.map((r) => r["type"])).toEqual(["command_execution", "collab_tool_call", "error", "agent_message", "tool_call", "error"]);
    // 0.178.0's shapes: a named tool attempt and a warning-severity error item
    // are operator records, and a warning is never a failed turn.
    expect(JSON.parse(String(items[4]!["body"]))).toEqual({ id: "item_t", type: "tool_call", tool: "view_image" });
    expect(JSON.parse(String(items[5]!["body"]))).toMatchObject({ severity: "warning" });
    expect(records.filter((r) => r.t === "codex_result" && r["status"] !== "completed")).toEqual([]);
    // An agent message with a `phase` is still the model's text.
    const responses = records.filter((r) => r.t === "response" && r["turn"] === 1);
    expect(responses.some((r) => (r["message"] as { content: unknown }).content === "a commentary line")).toBe(true);
    expect(JSON.parse(String(items[0]!["body"]))).toMatchObject({ type: "command_execution", command: "cat /etc/hostname" });
    expect(items[0]!["truncated"]).toBeUndefined();
    // The long one is cut, and says how long it was.
    expect(String(items[1]!["body"])).toHaveLength(CODEX_ITEM_BODY_CHARS);
    expect(items[1]!["truncated"]).toBe(true);
    expect(Number(items[1]!["chars"])).toBeGreaterThan(5_000);
    // What the driver records elsewhere is not recorded again.
    expect(records.filter((r) => r.t === "codex_item" && ["mcp_tool_call"].includes(String(r["type"])))).toEqual([]);
    expect(records.filter((r) => r.t === "codex_item" && r["type"] === "agent_message" && String(r["body"]).includes("acting"))).toEqual([]);
    // The next turn's message carries nothing of them.
    const second = (readRecord(recordPath)["userMessages"] as string[])[1]!;
    expect(second).not.toContain("cat /etc/hostname");
    expect(second).not.toContain("something the CLI wanted said");
    expect(second).not.toContain("spawn_agent");
    trajectory.close();
  }, 30_000);
});

// ------------------------------------------------- the CLI's own tools, off the rollout

describe("codex driver: calls to the CLI's own tools", () => {
  const thread = "01a119da-ef89-7a63-ac51-314ac6a70a52";

  test("each goes on the record as codex_tool_call with its output; ours and other items do not; the model is told nothing", async () => {
    const rollout = [{ total: 100_000, codeMode: true }, { total: 110_000 }];
    const { runDir, recordPath, trajectory, options } = setupEpisode("tools", { maxTurns: 2 }, { WB_FAKE_THREAD_ID: thread, WB_FAKE_ROLLOUT: JSON.stringify(rollout) });
    expect(await runCodexEpisode(options)).toEqual({ kind: "terminated", reason: "turn-limit", detail: "2 turns" });
    const records = readTrajectory(runDir);
    const calls = records.filter((r) => r.t === "codex_tool_call");
    expect(calls.map((r) => [r["turn"], r["kind"], r["name"]])).toEqual([
      [1, "custom", "exec"],
      [1, "function", "wait"],
      [1, "function", "view_image"],
      [1, "custom", "exec"],
    ]);
    expect(calls[0]).toMatchObject({ callId: "call_exec_1", status: "completed", input: "text(ALL_TOOLS.map(t => t.name));\n", at: "2026-10-14T00:00:01.000Z" });
    expect(JSON.parse(String(calls[0]!["output"]))).toEqual([
      { type: "input_text", text: "Script completed\nWall time 0.0 seconds\nOutput:\n" },
      { type: "input_text", text: '["mcp__wrathbench__run_snippet"]' },
    ]);
    expect(calls[1]).toMatchObject({ input: '{"cell_id":"12","yield_time_ms":100000}' });
    // An image is its size, never the image.
    expect(JSON.parse(String(calls[2]!["output"]))).toEqual([{ type: "input_image", chars: 5_022 }]);
    expect(calls[2]!["input"]).toBe('{"path":"/etc/hostname"}');
    // A call whose output never came is recorded at the turn's end with none; a long input is cut and says how long.
    expect(calls[3]).toMatchObject({ callId: "call_long_1", output: null, inputChars: 6_000 });
    expect(String(calls[3]!["input"])).toHaveLength(CODEX_ITEM_BODY_CHARS);
    // The CLI's metadata is not kept.
    for (const c of calls) expect(JSON.stringify(c)).not.toContain("internal_chat_message_metadata_passthrough");
    // The turn's other lines still read as they did.
    expect(records.some((r) => r.t === "harness" && String(r["text"]).startsWith("codex compaction reader unavailable"))).toBe(false);
    // The next turn's message carries nothing of them.
    const second = (readRecord(recordPath)["userMessages"] as string[])[1]!;
    for (const marker of ["ALL_TOOLS", "Script completed", "view_image", "cell_id", "/etc/hostname"]) expect(second).not.toContain(marker);
    trajectory.close();
  }, 30_000);

  test("the model's next message is the same with and without them on the rollout", async () => {
    const message = async (codeMode: boolean): Promise<string> => {
      const rollout = [{ total: 100_000, ...(codeMode ? { codeMode: true } : {}) }, { total: 110_000 }];
      const { recordPath, trajectory, options } = setupEpisode("tools", { maxTurns: 2 }, { WB_FAKE_THREAD_ID: thread, WB_FAKE_ROLLOUT: JSON.stringify(rollout) });
      await runCodexEpisode(options);
      trajectory.close();
      return (readRecord(recordPath)["userMessages"] as string[])[1]!;
    };
    expect(await message(true)).toBe(await message(false));
  }, 60_000);
});

// ------------------------------------------------- capacity refusals

describe("codex driver: a model at capacity", () => {
  /** A clock the injected sleep moves, shared by the watchdogs: the waits cost no real time. */
  function fakeTime(): { now: () => number; sleep: (ms: number) => Promise<void>; slept: number[] } {
    let t = Date.now();
    const slept: number[] = [];
    return {
      now: () => t,
      sleep: (ms: number) => {
        slept.push(ms);
        t += ms;
        return Promise.resolve();
      },
      slept,
    };
  }
  const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);

  test("is not a classified failure", () => {
    expect(isCapacityRefusal('{"message":"Selected model is at capacity. Please try a different model."}')).toBe(true);
    expect(detectCodexFailure("Selected model is at capacity. Please try a different model.")).toBeNull();
    expect(isCapacityRefusal("stream disconnected before completion")).toBe(false);
  });

  test("is retried on the unscored tiers only, read off the episode table, until the ladder is spent", () => {
    const failure = "Selected model is at capacity. Please try a different model.";
    expect(retriesAtCapacity("freeplay")).toBe(true);
    expect(retriesAtCapacity("probing")).toBe(true);
    expect(retriesAtCapacity("e90")).toBe(false);
    expect(retriesAtCapacity("e360")).toBe(false);
    expect(retriesAtCapacity(undefined)).toBe(false);
    expect(retriesAtCapacity("e45")).toBe(false);
    expect(CAPACITY_BACKOFF_MS).toEqual([30_000, 60_000, 120_000, 240_000, 300_000]);
    expect(CAPACITY_BACKOFF_MS.map((_, i) => capacityBackoffMs({ episode: "freeplay", failure, retriesSoFar: i }))).toEqual([...CAPACITY_BACKOFF_MS]);
    expect(capacityBackoffMs({ episode: "freeplay", failure, retriesSoFar: CAPACITY_BACKOFF_MS.length })).toBeUndefined();
    expect(capacityBackoffMs({ episode: "freeplay", failure: "stream disconnected", retriesSoFar: 0 })).toBeUndefined();
    expect(capacityBackoffMs({ episode: "e90", failure, retriesSoFar: 0 })).toBeUndefined();
  });

  for (const episode of ["freeplay"] as const) {
    test(`on ${episode}, four refusals in a row are waited out with a growing backoff, the idle clock held, and the run plays on`, async () => {
      const time = fakeTime();
      const { runDir, recordPath, trajectory, options } = setupEpisode("capacity", { maxTurns: 5, episode }, { WB_FAKE_CAPACITY_TURNS: "4" });
      // An idle watchdog shorter than the waits: held, it never fires.
      const watchdogs = new Watchdogs({ ...options.config.watchdogs, idleMs: 60_000 }, time.now);
      expect(await runCodexEpisode({ ...options, watchdogs, sleep: time.sleep })).toEqual({ kind: "terminated", reason: "turn-limit", detail: "5 turns" });
      const records = readTrajectory(runDir);
      const retries = records.filter((r) => r.t === "harness" && r["kind"] === "capacity_retry");
      expect(retries.map((r) => [r["turn"], r["retry"], r["waitMs"]])).toEqual([
        [1, 1, 30_000],
        [2, 2, 60_000],
        [3, 3, 120_000],
        [4, 4, 240_000],
      ]);
      expect(sum(time.slept)).toBe(30_000 + 60_000 + 120_000 + 240_000);
      expect(Math.max(...time.slept)).toBeLessThanOrEqual(1_000);
      expect(records.filter((r) => r.t === "codex_result").map((r) => r["status"])).toEqual(["error", "failed", "error", "failed", "error", "failed", "error", "failed", "completed"]);
      // The model hears of each failed turn what it always did, and nothing of the wait.
      const messages = readRecord(recordPath)["userMessages"] as string[];
      expect(messages).toHaveLength(5);
      expect(messages[4]).toContain("the previous turn ended with an error from the CLI before it finished.");
      expect(messages.join("\n")).not.toMatch(/capacity|backoff|retry/i);
      expect(trajectory.runRow("run-test")?.["termination_reason"]).toBe("turn-limit");
      trajectory.close();
    }, 60_000);
  }

  for (const episode of ["e90"] as const) {
    test(`on ${episode ?? "a launch with no episode"}, three refusals in a row end the run as adapter-error, unwaited, as before`, async () => {
      const time = fakeTime();
      const { runDir, trajectory, options } = setupEpisode("capacity", { maxTurns: 6, ...(episode !== undefined ? { episode } : {}) });
      const outcome = await runCodexEpisode({ ...options, sleep: time.sleep });
      expect(outcome).toMatchObject({ kind: "terminated", reason: "adapter-error" });
      expect(outcome.kind === "terminated" && outcome.detail).toContain("failed 3 turns in a row");
      expect(outcome.kind === "terminated" && outcome.detail).toContain("Selected model is at capacity");
      expect(readTrajectory(runDir).filter((r) => r.t === "harness" && r["kind"] === "capacity_retry")).toEqual([]);
      expect(sum(time.slept)).toBe(0);
      trajectory.close();
    }, 60_000);
  }

  test("a model that stays at capacity still ends the run: the ladder, then three counted failures", async () => {
    const time = fakeTime();
    const { runDir, trajectory, options } = setupEpisode("capacity", { maxTurns: 20, episode: "freeplay" });
    const outcome = await runCodexEpisode({ ...options, sleep: time.sleep });
    expect(outcome).toMatchObject({ kind: "terminated", reason: "adapter-error" });
    expect(outcome.kind === "terminated" && outcome.detail).toContain("failed 3 turns in a row");
    const records = readTrajectory(runDir);
    expect(records.filter((r) => r.t === "harness" && r["kind"] === "capacity_retry").map((r) => r["waitMs"])).toEqual([...CAPACITY_BACKOFF_MS]);
    expect(records.filter((r) => r.t === "request")).toHaveLength(CAPACITY_BACKOFF_MS.length + 3);
    expect(sum(time.slept)).toBe(sum(CAPACITY_BACKOFF_MS));
    trajectory.close();
  }, 60_000);

  test("on the program loop the backoff is the turn-end sleep's floor, and the wake says how long it slept", async () => {
    const time = fakeTime();
    const { runDir, trajectory, options } = setupEpisode("capacity", { maxTurns: 3, episode: "freeplay", loop: "program" }, { WB_FAKE_CAPACITY_TURNS: "2", WB_FAKE_CALLS: "[]" });
    const facts = { deploy: null, routines: [], facts: [], factsDropped: 0, repeats: [], console: { lines: [], total: 0 } };
    const program = {
      routines: () => [],
      drainFacts: () => facts,
      beat: () => Promise.resolve(),
      shownDetails: () => new Set<string>(),
      markShown: () => undefined,
      forgetShown: () => undefined,
    };
    const sandbox = Object.assign(fakeSandbox(), { program }) as unknown as SandboxHost;
    const wake = new ProgramWake({ trajectory, now: time.now, sleep: time.sleep, tickMs: 1_000, coalesceMs: 0 });
    const watchdogs = new Watchdogs({ ...options.config.watchdogs, idleMs: 45_000 }, time.now);
    const outcome = await runCodexEpisode({ ...options, sandbox, watchdogs, programWake: wake, capacityBackoffMs: [30_000, 60_000] });
    expect(outcome).toEqual({ kind: "terminated", reason: "turn-limit", detail: "3 turns" });
    const wakes = readTrajectory(runDir).filter((r) => r.t === "wake");
    expect(wakes.map((r) => [r["turn"], r["fired"], r["sleptMs"]])).toEqual([
      [1, "notice", 30_000],
      [2, "notice", 60_000],
    ]);
    trajectory.close();
  }, 30_000);

  test("a stop request during the wait ends it", async () => {
    const { trajectory, options } = setupEpisode("capacity", { maxTurns: 5, episode: "freeplay" });
    const ac = new AbortController();
    let calls = 0;
    const sleep = (): Promise<void> => {
      if (++calls === 3) ac.abort();
      return Promise.resolve();
    };
    expect(await runCodexEpisode({ ...options, sleep, signal: ac.signal })).toMatchObject({ kind: "terminated", reason: "manual" });
    // Two steps of the first wait, the stop, and nothing after it.
    expect(calls).toBe(3);
    trajectory.close();
  }, 30_000);
});

describe("codex driver: a yield that outlives its turn", () => {
  const NOTE = "a note only the model's next message carries";
  const HINT = "Smite on Dark Rune Worker: 41y away, its range is 30y";
  const YIELD = { name: "yield", arguments: { seconds: 60 }, background: true };

  interface Orphan {
    /** Turn 1's calls; turn 2 makes none, and is the run's last. */
    calls?: unknown[];
    /** When the notice, the death and the refusal land: as the yield starts, or once its turn has ended. */
    raise: "asleep" | "after";
    coalesceMs: number;
    /** What holds until the turn has ended: the yield's beat, before it takes anything, or the hint drain, after it has. */
    hold?: "beat" | "hints";
    /** Two unless said. */
    maxTurns?: number;
  }

  /** Turn 1 leaves a `yield` running, as code mode does; a notice, a death and a refusal with a hint land around the turn's end. */
  async function orphaned(o: Orphan) {
    const { runDir, recordPath, trajectory, options } = setupEpisode("tools", { maxTurns: o.maxTurns ?? 2, loop: "program", yield: true }, { WB_FAKE_CALLS: JSON.stringify([o.calls ?? [YIELD], []]) });
    const wake = new ProgramWake({ trajectory, tickMs: 20, coalesceMs: o.coalesceMs });
    const empty = (): ProgramFacts => ({ deploy: 7, routines: [], facts: [], factsDropped: 0, repeats: [], console: { lines: [], total: 0 } });
    let facts = empty();
    const notices: HarnessNotice[] = [];
    const hints: ActionHintNote[] = [];
    let turnEnded = (): void => {};
    const ended = new Promise<void>((res) => (turnEnded = res));
    let held = false;
    const hold = async (at: Orphan["hold"]): Promise<void> => {
      if (o.hold !== at || held) return;
      held = true;
      await ended;
    };
    const raise = (): void => {
      const ts = Date.now();
      const note = { ts, kind: "session_note" as const, text: NOTE };
      notices.push(note);
      wake.onNotice(note);
      wake.onDeath(ts);
      const fact = { kind: "refusal", ts, routine: "grind", deploy: 7, action: "castSpell", status: "out_of_range", hint: HINT, signature: "grind||castSpell|out_of_range", fresh: true } as ProgramFact;
      facts = { ...facts, facts: [...facts.facts, fact] };
      hints.push({ action: "castSpell", status: "out_of_range", hint: HINT, count: 1, ts, routine: "grind" } as unknown as ActionHintNote);
      wake.onFact(fact);
    };
    const program = {
      routines: () => [],
      drainFacts: () => {
        const out = facts;
        facts = empty();
        return out;
      },
      beat: () => hold("beat"),
      shownDetails: () => new Set<string>(),
      markShown: () => undefined,
      forgetShown: () => undefined,
    } satisfies WakeProgram & { routines: unknown; forgetShown: unknown };
    const sandbox = Object.assign(fakeSandbox(), {
      program,
      drainNotices: () => notices.splice(0),
      drainActionHints: async () => {
        const out = hints.splice(0);
        await hold("hints");
        return out;
      },
    }) as unknown as SandboxHost;
    const append = trajectory.append.bind(trajectory);
    trajectory.append = (r) => {
      append(r);
      if (r.t !== "codex_result" || r["turn"] !== 1) return;
      setTimeout(turnEnded, 50);
      if (o.raise === "after") setTimeout(raise, 600);
    };
    // The yield is the first sleep: its start holds the idle clock.
    const watchdogs = new Watchdogs(options.config.watchdogs);
    const asleep = watchdogs.noteAsleep.bind(watchdogs);
    let sleeps = 0;
    watchdogs.noteAsleep = () => {
      asleep();
      if (++sleeps === 1 && o.raise === "asleep") raise();
    };
    const ac = new AbortController();
    const giveUp = setTimeout(() => ac.abort(), 15_000);
    const outcome = await runCodexEpisode({ ...options, sandbox, watchdogs, programWake: wake, signal: ac.signal, sleep: (ms) => Bun.sleep(ms) });
    clearTimeout(giveUp);
    trajectory.close();
    const records = readTrajectory(runDir);
    return {
      outcome,
      messages: readRecord(recordPath)["userMessages"] as string[],
      hints,
      wakes: records.filter((r) => r.t === "wake").map((r) => [r["via"], r["turn"], r["fired"]]),
      orphans: records.filter((r) => r.t === "harness" && r["kind"] === "yield_orphaned"),
      results: records.filter((r) => r.t === "tool_result" && r["name"] === "yield").map((r) => [r["turn"], r["text"]]),
    };
  }

  /** The next message says all three, once each. */
  function expectAll(message: string | undefined): void {
    expect(message).toContain(`[harness notices]\n- session_note: ${NOTE}`);
    expect(message).toContain("your character died");
    expect(message).toContain(`grind castSpell out_of_range — ${HINT}`);
    expect(message!.split(NOTE)).toHaveLength(2);
  }
  const DONE = { kind: "terminated", reason: "turn-limit", detail: "2 turns" } as const;

  test("what lands after the turn ended wakes the turn-end sleep, and the yield takes none of it", async () => {
    const r = await orphaned({ raise: "after", coalesceMs: 100 });
    expect(r.outcome).toEqual(DONE);
    expectAll(r.messages[1]);
    expect(r.wakes).toEqual([["turn-end", 1, "notice"]]);
    expect(r.orphans).toHaveLength(1);
    expect(r.orphans[0]).toMatchObject({ turn: 1, handedOver: false });
    expect(r.orphans[0]!["sleptMs"] as number).toBeGreaterThan(0);
    expect(r.results).toEqual([[1, ORPHANED_YIELD_TEXT]]);
    // Its hint waits for a result the model reads.
    expect(r.hints).toHaveLength(1);
  }, 30_000);

  test("what was already pending as the turn ended waits for the turn-end sleep too", async () => {
    const r = await orphaned({ raise: "asleep", coalesceMs: 3_000 });
    expect(r.outcome).toEqual(DONE);
    expectAll(r.messages[1]);
    expect(r.wakes).toEqual([["turn-end", 1, "notice"]]);
    expect(r.orphans).toMatchObject([{ turn: 1, handedOver: false }]);
    expect(r.hints).toHaveLength(1);
  }, 30_000);

  test("a turn that ends between the yield's waking and its taking leaves everything in place", async () => {
    const r = await orphaned({ raise: "asleep", coalesceMs: 0, hold: "beat" });
    expect(r.outcome).toEqual(DONE);
    expectAll(r.messages[1]);
    expect(r.wakes).toEqual([["turn-end", 1, "notice"]]);
    expect(r.orphans).toMatchObject([{ turn: 1, handedOver: false }]);
  }, 30_000);

  test("a wake taken in the instant the turn ended is the next message's, block and notice, with no sleep between", async () => {
    const r = await orphaned({ raise: "asleep", coalesceMs: 0, hold: "hints" });
    expect(r.outcome).toEqual(DONE);
    expectAll(r.messages[1]);
    expect(r.messages[1]).toContain("[wake 1 · ");
    expect(r.wakes).toEqual([["yield", 1, "notice"]]);
    expect(r.orphans).toMatchObject([{ turn: 1, handedOver: true }]);
  }, 30_000);

  test("a second yield queued behind the first is not run once their turn is over", async () => {
    const r = await orphaned({ raise: "after", coalesceMs: 100, calls: [YIELD, YIELD] });
    expect(r.outcome).toEqual(DONE);
    expectAll(r.messages[1]);
    expect(r.wakes).toEqual([["turn-end", 1, "notice"]]);
    expect(r.orphans).toMatchObject([{ turn: 1 }, { turn: 1, sleptMs: 0 }]);
  }, 30_000);

  test("a yield the turn waits for is answered as ever", async () => {
    const r = await orphaned({ raise: "asleep", coalesceMs: 0, maxTurns: 1, calls: [{ ...YIELD, background: false }] });
    expect(r.wakes).toEqual([["yield", 1, "notice"]]);
    expect(r.orphans).toEqual([]);
    expect(String(r.results[0]?.[1])).toContain(`[harness notices]\n- session_note: ${NOTE}`);
    expect(r.hints).toEqual([]);
  }, 30_000);
});

describe("codex driver: a model silence is the operator's record only", () => {
  const THREAD = "01a119da-ef89-7a63-ac51-314ac6a70a52";
  /** One turn that goes quiet 600 ms before its first item, under the given threshold. */
  async function stalled(silenceMs: number) {
    const { runDir, recordPath, trajectory, options } = setupEpisode("tools", { maxTurns: 1 }, { WB_FAKE_STALL_MS: "600", WB_FAKE_THREAD_ID: THREAD });
    const outcome = await runCodexEpisode({ ...options, silenceMs, silenceSettleMs: 50 });
    const records = readTrajectory(runDir);
    trajectory.close();
    return { outcome, record: readRecord(recordPath), records, silences: records.filter((r) => r.t === "model_silence") };
  }

  test("past the threshold: one record, ended by the model's first item, with the retry notice and the rollout's reading of the gap", async () => {
    const { outcome, silences } = await stalled(300);
    expect(outcome).toEqual({ kind: "terminated", reason: "turn-limit", detail: "1 turns" });
    expect(silences).toHaveLength(1);
    const s = silences[0]!;
    expect(s).toMatchObject({ turn: 1, after: "request", endedBy: { kind: "output", name: "agent_message" }, retries: 1 });
    expect(s["durationMs"] as number).toBeGreaterThanOrEqual(300);
    expect(s["end"] as number).toBe((s["start"] as number) + (s["durationMs"] as number));
    // The count resent unchanged mid-gap, and what the response that ended it added.
    expect(s["rollout"]).toMatchObject({ counts: 2, resent: 1, outputTokens: 600, reasoningTokens: 450, cliTools: {} });
    expect((s["rollout"] as { firstCountMs: number }).firstCountMs).toBeGreaterThan(0);
  }, 30_000);

  test("what the model sees is the same bytes whether or not a silence was recorded", async () => {
    const recorded = await stalled(300);
    const unrecorded = await stalled(60_000);
    expect(recorded.silences).toHaveLength(1);
    expect(unrecorded.silences).toHaveLength(0);
    // What the CLI was handed: every prompt on stdin, every tool result over MCP, its instructions and its tool list.
    for (const key of ["userMessages", "toolResults", "instructions", "mcpToolsLists"]) expect(recorded.record[key]).toEqual(unrecorded.record[key]);
    const seen = (records: typeof recorded.records) =>
      records.filter((r) => r.t === "request" || r.t === "tool_result" || r.t === "snippet_result").map((r) => JSON.stringify(r["messages"] ?? r["text"]));
    expect(seen(recorded.records)).toEqual(seen(unrecorded.records));
    // And every other record the run wrote is of the same kinds, in the same order.
    const kinds = (records: typeof recorded.records) => records.map((r) => r.t).filter((t) => t !== "model_silence");
    expect(kinds(recorded.records)).toEqual(kinds(unrecorded.records));
  }, 30_000);
});
