/**
 * The model's silences (`model_silence` records, runner/src/model-silence.ts)
 * as `inspect run`, `trajectory` and `requests` show them, off the files and
 * off the store, and a run recorded before the record reading as it did.
 */

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { loadRunConfig } from "../runner/src/config";
import { Trajectory } from "../runner/src/trajectory";
import { type InspectStore, main, silenceItemLine, type WindowFigures } from "./inspect-run";
import { memoryStore } from "./inspect-memory-store";
import { tempDirs } from "./temp-dirs";

const tmp = tempDirs();
const MIN = 60_000;
const NOW = Date.UTC(2030, 0, 2, 12, 0, 0);
const T0 = NOW - 3 * 3_600_000;
const TOKEN = "cd34".repeat(16);
const RUNS = tmp("inspect-silences-");

type At = [number, Record<string, unknown>];

async function writeRun(runId: string, records: At[], end: number): Promise<void> {
  let clock = T0;
  const traj = new Trajectory(join(RUNS, runId), { now: () => clock });
  traj.writeMeta({ runId, harnessVersion: "harness-test", startedAt: T0, config: { ...loadRunConfig({ driver: "stub" }), runId, token: TOKEN, character: "Testwick" } });
  for (const [ts, r] of records) {
    clock = ts;
    traj.append(r as Parameters<Trajectory["append"]>[0]);
  }
  clock = end;
  await traj.setTermination(runId, "episode-limit", "test");
  traj.close();
}

/** One request, one tool call and its result, a response: a turn of the stub's shape. */
function turn(ts: number, n: number): At[] {
  return [
    [ts, { t: "request", turn: n, adapter: "stub", messages: [{ role: "user", content: `turn ${n}` }] }],
    [ts + 2_000, { t: "tool_call", turn: n, call: n, name: "run_snippet", args: { code: "1" }, dispatchTs: ts + 1_000 }],
    [ts + 2_000, { t: "snippet", turn: n, call: n, code: "1" }],
    [ts + 2_000, { t: "snippet_result", turn: n, call: n, name: "run_snippet", isError: false, text: "ok (5ms)\n=> 1" }],
    [ts + 3_000, { t: "response", turn: n, message: { role: "assistant", content: "ok" }, usage: { prompt_tokens: 1000, completion_tokens: 50 } }],
  ];
}

const DEAD: Record<string, unknown> = {
  t: "model_silence",
  turn: 2,
  start: T0 + 30 * MIN,
  end: T0 + 30 * MIN + 403_000,
  durationMs: 403_000,
  after: "tool_result:run_snippet",
  endedBy: { kind: "tool_call", name: "run_snippet", call: 3 },
  retries: 0,
  rollout: { counts: 1, firstCountMs: 301_000, resent: 1, resentAtMs: [301_000], compactions: 0, outputTokens: 640, reasoningTokens: 512, cliTools: {} },
};
const THOUGHT: Record<string, unknown> = {
  t: "model_silence",
  turn: 3,
  start: T0 + 90 * MIN,
  end: T0 + 90 * MIN + 150_000,
  durationMs: 150_000,
  after: "request",
  endedBy: { kind: "output", name: "agent_message" },
  retries: 0,
  rolloutUnread: "rollout file not found",
};

await writeRun(
  "run-silent",
  [
    ...turn(T0 + MIN, 1),
    ...turn(T0 + 20 * MIN, 2),
    [T0 + 30 * MIN + 408_000, DEAD],
    ...turn(T0 + 37 * MIN, 3),
    [T0 + 90 * MIN + 155_000, THOUGHT],
  ],
  T0 + 2 * 60 * MIN,
);
await writeRun("run-before", [...turn(T0 + MIN, 1), ...turn(T0 + 20 * MIN, 2)], T0 + 60 * MIN);

async function inspect(argv: string[], store?: InspectStore): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {}, (l) => out.push(l), (l) => err.push(l), NOW, store === undefined ? {} : { store });
  return { code, out, err };
}

const sources = async (): Promise<[string, InspectStore | undefined][]> => [
  ["the files", undefined],
  ["the store", await memoryStore(RUNS)],
];

describe("inspect run", () => {
  test("one line: how many, the minutes in all, the longest", async () => {
    for (const [, store] of await sources()) {
      const r = await inspect(["run", "run-silent", "--runs-dir", RUNS], store);
      expect(r.code).toBe(0);
      expect(r.out.filter((l) => l.startsWith("silences"))).toEqual(["silences   2 model silence(s) past 2m, 9.2 min in all, longest 6m43s"]);
    }
  });

  test("a run recorded before the record has no line and no error", async () => {
    for (const [, store] of await sources()) {
      const r = await inspect(["run", "run-before", "--runs-dir", RUNS], store);
      expect(r.code).toBe(0);
      expect(r.err).toEqual([]);
      expect(r.out.some((l) => l.startsWith("silences"))).toBe(false);
    }
  });
});

describe("inspect trajectory", () => {
  test("the default view shows each silence as a line of its own", async () => {
    for (const [, store] of await sources()) {
      const r = await inspect(["trajectory", "run-silent", "--runs-dir", RUNS, "--width", "400"], store);
      expect(r.code).toBe(0);
      const lines = r.out.filter((l) => l.includes("model_silence"));
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain("t2 6m43s silent from");
      expect(lines[0]).toContain("after tool_result:run_snippet, ended by tool_call run_snippet #3 · retries 0 · rollout: 1 count(s) in it, 1 resent unchanged (5m01s in), output +640 (reasoning +512)");
      expect(lines[1]).toContain("t3 2m30s silent from");
      expect(lines[1]).toContain("after request, ended by output agent_message · retries 0 · rollout unread: rollout file not found");
    }
  });

  test("--all shows the same line", async () => {
    const r = await inspect(["trajectory", "run-silent", "--runs-dir", RUNS, "--all", "--width", "400"]);
    expect(r.out.filter((l) => l.includes("model_silence")).map((l) => l.slice(l.indexOf("model_silence")))).toEqual([`model_silence  ${silenceItemLine(DEAD)}`, `model_silence  ${silenceItemLine(THOUGHT)}`]);
  });

  test("the CLI's own tools are named", () => {
    expect(silenceItemLine({ ...DEAD, rollout: { counts: 0, resent: 0, resentAtMs: [], compactions: 1, outputTokens: null, reasoningTokens: null, cliTools: { wait: 2 } } })).toContain(
      "0 resent unchanged, 1 compaction(s), output ? (reasoning ?), CLI tools wait 2",
    );
  });
});

describe("inspect requests", () => {
  test("a row and the figures per window, placed by when each silence ended", async () => {
    for (const [, store] of await sources()) {
      const r = await inspect(["requests", "run-silent", "--runs-dir", RUNS, "--at-minutes", "60", "--json"], store);
      expect(r.code).toBe(0);
      const windows = (JSON.parse(r.out[0]!) as { windows: WindowFigures[] }).windows;
      expect(windows.map((w) => w.silences)).toEqual([
        { count: 2, totalMs: 553_000, longestMs: 403_000 },
        { count: 1, totalMs: 403_000, longestMs: 403_000 },
      ]);
      const text = await inspect(["requests", "run-silent", "--runs-dir", RUNS, "--at-minutes", "60"], store);      expect(text.out.find((l) => l.startsWith("model silences"))).toMatch(/^model silences\s+2\s+1$/);
      expect(text.out.find((l) => l.startsWith("  minutes, longest"))).toMatch(/^ {2}minutes, longest\s+9\.2, 6\.7\s+6\.7, 6\.7$/);
    }
  });

  test("a run recorded before the record has no row, and zero in its figures", async () => {
    const r = await inspect(["requests", "run-before", "--runs-dir", RUNS]);
    expect(r.code).toBe(0);
    expect(r.out.some((l) => l.startsWith("model silences") || l.includes("model silences:"))).toBe(false);
    const j = await inspect(["requests", "run-before", "--runs-dir", RUNS, "--json"]);
    expect((JSON.parse(j.out[0]!) as { windows: WindowFigures[] }).windows[0]!.silences).toEqual({ count: 0, totalMs: 0, longestMs: 0 });
  });
});
