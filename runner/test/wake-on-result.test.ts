/**
 * The `wakeOnResult` probe arm: a wake raised while the model is awake rides
 * the foot of its next tool result, as the block a sleep would have returned
 * and taken as a sleep takes it. Off, which is every run but that arm's, no
 * result changes by a byte. Here: `ProgramWake.atResult` against a fake
 * program, the tool surface through the MCP server over a fake sandbox, and
 * the flag from argv to the tuple. The two CLI drivers are driven through
 * their fake CLIs over a real sandbox in `claude-program.test.ts` and
 * `program-sandbox.test.ts`.
 */

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Scratchpad, SecretRedactor, type ActionHintNote, type ProgramFact, type ProgramFacts, type RoutineRow } from "@wrathbench/mcp";
import { armArg, campaignPairRefusals } from "../src/campaigns";
import { comparabilityOf } from "../src/comparability";
import { loadRunConfig, wakeOnResultRefusal } from "../src/config";
import { EpisodicLog } from "../src/episodic";
import { McpServer, trajectoryToolCallWriter } from "../src/mcp";
import { ReflectGate } from "../src/reflect";
import { ARM_RESERVED_FLAGS, parseRunArgs } from "../src/run-flags";
import type { HarnessNotice, SandboxHost, SnippetResult } from "../src/sandbox/host";
import { callTool, renderActionHints, type ToolContext } from "../src/tools";
import { readTrajectory, Trajectory } from "../src/trajectory";
import { ProgramWake, WAKE_CONSOLE_CHARS, type WakeProgram } from "../src/wake";
import { checkedIn } from "./fixtures/campaigns";
import { tempDirs } from "./fixtures/temp-dirs";

const tempDir = tempDirs();

function fakeClock(start = 1_000_000) {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
    advance: (ms: number) => {
      t += ms;
    },
  };
}

const emptyFacts = (o: Partial<ProgramFacts> = {}): ProgramFacts => ({ deploy: 7, routines: [], facts: [], factsDropped: 0, repeats: [], console: { lines: [], total: 0 }, ...o });

/** A program whose drains hand back what the test queued; a fact is pushed to the wake as it happens. */
function fakeProgram() {
  let pending = emptyFacts();
  const p = {
    routines: [] as RoutineRow[],
    beats: 0,
    push(f: ProgramFact, wake: ProgramWake) {
      pending = { ...pending, facts: [...pending.facts, f] };
      wake.onFact(f);
    },
    log(text: string) {
      pending = { ...pending, console: { lines: [...pending.console.lines, { routine: "grind", level: "log" as const, text, count: 1, ts: 0 }], total: pending.console.total + 1 } };
    },
    beat: async () => {
      p.beats++;
    },
    drainFacts: () => {
      const out = { ...pending, routines: p.routines };
      pending = emptyFacts();
      return out;
    },
    shownDetails: () => new Set<string>(),
    markShown: () => {},
  };
  return p satisfies WakeProgram;
}

interface Rec {
  t: string;
  [key: string]: unknown;
}
function recording(): { records: Rec[]; trajectory: { append(r: Rec): void; scrub(t: string): string } } {
  const records: Rec[] = [];
  return { records, trajectory: { append: (r) => void records.push(r), scrub: (t) => t.replaceAll("s3cret", "[redacted]") } };
}

const called = (ts: number, reason: string): ProgramFact => ({ kind: "wake", ts, reason, routine: "grind" });
const refused = (ts: number): ProgramFact => ({
  kind: "refusal",
  ts,
  routine: "grind",
  deploy: 3,
  action: "castSpell",
  status: "out_of_range",
  hint: "Smite on Dark Rune Worker: 41y away, its range is 30y",
  signature: "grind||castSpell|out_of_range",
  fresh: true,
});
const running = (startedAt: number): RoutineRow => ({ name: "grind", deploy: 3, startedAt, state: "running" }) as RoutineRow;

describe("ProgramWake.atResult", () => {
  test("nothing pending: null, and nothing is drained, beaten, counted or recorded", async () => {
    const c = fakeClock();
    const { records, trajectory } = recording();
    const wake = new ProgramWake({ trajectory, now: c.now, sleep: c.sleep });
    const p = fakeProgram();
    p.log("still here");
    expect(await wake.atResult(p, { turn: 1, tool: "run_snippet" })).toBeNull();
    expect(p.beats).toBe(0);
    expect(records).toEqual([]);
    // The console it did not drain is the next wake's, whose number is the first.
    const next = await wake.sleep(p, { via: "yield", turn: 1, capMs: 5_000, floorMs: 0, stopped: () => false, kept: true });
    expect(next.block).toStartWith("[wake 1 · slept 5s · woke for: 5s passed]");
    expect(next.block).toContain("still here");
  });

  test("several pending reasons are one block, the one a sleep would have returned, and are taken as a sleep takes them", async () => {
    const c = fakeClock();
    let deaths = 0;
    const { records, trajectory } = recording();
    const wake = new ProgramWake({ trajectory, now: c.now, sleep: c.sleep, counts: () => ({ deaths, quests: 0 }) });
    const p = fakeProgram();
    // The run's first state sample, before anything happened: what a first block counts from.
    wake.onSample({});
    p.routines = [running(c.now())];
    p.push(called(c.now(), "bags full"), wake);
    p.push(refused(c.now()), wake);
    deaths++;
    wake.onDeath(c.now());
    c.advance(4_000);
    const block = await wake.atResult(p, { turn: 3, tool: "run_snippet" });
    expect(block).toBe(
      [
        '[wake 1 · slept 0s · woke for: wake("bags full") from grind; new refusal (grind: castSpell out_of_range); your character died]',
        "routines:",
        "grind running 4s, deploy 3, no action yet",
        "refusals:",
        "  grind castSpell out_of_range — Smite on Dark Rune Worker: 41y away, its range is 30y",
        "wake calls:",
        '  grind: "bags full", 4s ago',
        "since you slept: quests completed 0 · deaths 1",
      ].join("\n"),
    );
    // The record says where the block went: no sleep ended.
    const rec = records.filter((r) => r.t === "wake");
    expect(rec).toEqual([{ t: "wake", via: "tool-result", turn: 3, fired: "wake", sleptMs: 0, maxMs: 0, reasons: ["wake", "refusal", "died"], n: 1, block, tool: "run_snippet" }]);
    // Shown once: the next result carries nothing, and the next sleep runs to its cap and counts no death again.
    expect(wake.waker.peek()).toEqual([]);
    expect(await wake.atResult(p, { turn: 3, tool: "run_snippet" })).toBeNull();
    const slept = await wake.sleep(p, { via: "yield", turn: 3, capMs: 60_000, floorMs: 0, stopped: () => false, kept: true });
    expect(slept.fired).toBe("cap");
    expect(slept.block).toStartWith("[wake 2 · slept 1m00s · woke for: 1m00s passed]");
    expect(slept.block).toContain("deaths 0");
    expect(slept.block).not.toContain("refusals:");
    // A refusal the model was told of on a result does not wake it again this run, as one a sleep told it of does not.
    p.push(refused(c.now()), wake);
    expect(wake.waker.peek()).toEqual([]);
  });

  test("fan-out: every character's death since the last wake, each named, in one block", async () => {
    const c = fakeClock();
    let deaths = 0;
    const { records, trajectory } = recording();
    const wake = new ProgramWake({ trajectory, now: c.now, sleep: c.sleep, counts: () => ({ deaths, quests: 0 }) });
    const p = fakeProgram();
    const seat = (character: string, dead: boolean) => ({ character, level: 80, connected: true, dead, ghost: false });
    wake.onSample({ seats: [seat("Alfa", false), seat("Bravo", false), seat("Charlie", false)] });
    for (const who of ["Alfa", "Bravo"]) {
      deaths++;
      wake.onDeath(c.now(), who);
      c.advance(1_000);
    }
    wake.onSample({ seats: [seat("Alfa", true), seat("Bravo", true), seat("Charlie", false)] });
    const block = (await wake.atResult(p, { turn: 1, tool: "state_summary" }))!;
    expect(block).toStartWith("[wake 1 · slept 0s · woke for: Alfa, Bravo died]");
    expect(block).toContain("deaths 2");
    expect(block).toContain("deaths:\n  Alfa: cause not seen\n  Bravo: cause not seen");
    // No HUD follows a tool result, so the block says who is down, as a yield's does.
    expect(block).toContain("characters: Alfa dead, died 2s ago; Bravo dead, died 1s ago");
    expect(records.find((r) => r.t === "wake")).toMatchObject({ via: "tool-result", fired: "died", reasons: ["died"] });
    // A third death, later, is the next result's, alone.
    deaths++;
    wake.onDeath(c.now(), "Charlie");
    const later = (await wake.atResult(p, { turn: 1, tool: "state_summary" }))!;
    expect(later).toStartWith("[wake 2 · slept 0s · woke for: Charlie died]");
    expect(later).toContain("deaths 1");
    expect(later).toContain("deaths:\n  Charlie: cause not seen");
  });

  test("a large block keeps the wake's own caps, and no other", async () => {
    const c = fakeClock();
    const wake = new ProgramWake({ trajectory: recording().trajectory, now: c.now, sleep: c.sleep });
    const p = fakeProgram();
    for (let i = 0; i < 200; i++) p.log(`line ${i} ${"x".repeat(400)} s3cret`);
    p.push(called(c.now(), "look"), wake);
    const block = (await wake.atResult(p, { turn: 1 }))!;
    expect(block).toContain("program console: 200 lines, last 4 shown, repeats folded");
    expect(block.length).toBeLessThan(WAKE_CONSOLE_CHARS + 400);
    // Scrubbed of the run's secrets, as a sleep's block is.
    expect(block).not.toContain("s3cret");
  });

  test("a compaction forgets what a result's block showed, as it does a yield's", async () => {
    const c = fakeClock();
    const wake = new ProgramWake({ trajectory: recording().trajectory, now: c.now, sleep: c.sleep });
    const p = fakeProgram();
    const ended = { name: "trip", deploy: 3, startedAt: c.now() - 1_000, endedAt: c.now(), state: "returned" } as RoutineRow;
    p.routines = [ended];
    p.push({ kind: "ended", ts: c.now(), routine: ended, fresh: true } as ProgramFact, wake);
    expect(await wake.atResult(p, { turn: 1 })).toContain("trip returned");
    // Long past, and shown in a result the conversation keeps: counted, not listed.
    c.advance(400_000);
    p.push(called(c.now(), "again"), wake);
    expect(await wake.atResult(p, { turn: 1 })).toContain("routines: 1 that ended earlier, shown before");
    // The conversation lost that result: listed again.
    wake.forgetShown();
    p.push(called(c.now(), "once more"), wake);
    const after = (await wake.atResult(p, { turn: 1 }))!;
    expect(after).toContain("trip returned");
    expect(after).not.toContain("shown before");
  });

  test("the hook carries the queued harness notices after the block, as a yield's answer does", async () => {
    const c = fakeClock();
    const wake = new ProgramWake({ trajectory: recording().trajectory, now: c.now, sleep: c.sleep });
    const p = fakeProgram();
    const queued: HarnessNotice[] = [];
    const hook = wake.resultWakeOf(p, () => 2, () => queued, () => []);
    expect(await hook("run_snippet")).toBeNull();
    const note: HarnessNotice = { ts: c.now(), kind: "session_note", text: "sandbox reported fatal error: s3cret" };
    queued.push(note);
    wake.onNotice(note);
    expect(await hook("run_snippet")).toBe(
      "[wake 1 · slept 0s · woke for: a harness notice]\nroutines: none started\nno routine is running\nsince you slept: quests completed 0 · deaths 0\n\n[harness notices]\n- session_note: sandbox reported fatal error: [redacted]",
    );
    expect(queued).toEqual([]);
    expect(await hook("run_snippet")).toBeNull();
  });
});

// ------------------------------------------------------------ the tool surface

function fakeSandbox(o: { snippetMs?: number; onSnippet?: () => void; fail?: boolean; hints?: ActionHintNote[] } = {}): SandboxHost {
  const fake = {
    evalSnippet: async (code: string): Promise<SnippetResult> => {
      o.onSnippet?.();
      if (o.snippetMs !== undefined) await Bun.sleep(o.snippetMs);
      return o.fail === true ? { ok: false, error: "ReferenceError: nope is not defined", logs: [], durationMs: 1 } : { ok: true, value: `evaluated:${code}`, logs: [], durationMs: 1 };
    },
    recentEvents: () => Promise.resolve([]),
    stateSnapshot: () => Promise.resolve({ self: { name: "Benchy", guid: "7" }, lastSeq: 2, eventCount: 3 }),
    drainActionHints: async () => (o.hints ?? []).splice(0),
    totalRestarts: 0,
    consecutiveRestarts: 0,
    drainNotices: () => [],
  };
  return fake as unknown as SandboxHost;
}

/** A tool context over a fake sandbox, with the arm's hook when `arm`, and the wake whose reasons it reads. */
function surface(arm: boolean, sandbox: SandboxHost = fakeSandbox()) {
  const dir = tempDir("wrathbench-wake-on-result-");
  const c = fakeClock();
  const trajectory = new Trajectory(dir);
  const wake = new ProgramWake({ trajectory, now: c.now, sleep: c.sleep });
  const program = fakeProgram();
  const ctx: ToolContext = {
    sandbox,
    scratchpad: new Scratchpad(join(dir, "scratchpad.md")),
    wiki: undefined,
    sessionLive: () => true,
    reflect: new ReflectGate(),
    episodic: new EpisodicLog(join(dir, "episodic.jsonl")),
    turn: () => 1,
    secrets: new SecretRedactor(),
    onHintsDelivered: (hints) => wake.hintsDelivered(hints),
    ...(arm ? { resultWake: wake.resultWakeOf(program, () => 1, () => [], () => []) } : {}),
  };
  const server = new McpServer(ctx, { serverVersion: "test", onToolCall: trajectoryToolCallWriter(trajectory) });
  let id = 0;
  const call = async (name: string, args: unknown): Promise<{ text: string; isError: boolean }> => {
    if (id === 0) {
      await server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: id++, method: "initialize", params: {} }));
      await server.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    }
    const line = await server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }));
    const res = (JSON.parse(line!) as { result: { content: { text: string }[]; isError: boolean } }).result;
    return { text: res.content[0]!.text, isError: res.isError };
  };
  return { ctx, wake, program, call, c, dir, trajectory };
}

/** The calls every surface is checked on: a snippet, a pad write, a state read, and a call whose arguments do not parse. */
const CALLS: [string, unknown][] = [
  ["run_snippet", { code: "return 1" }],
  ["write_scratchpad", { content: "# plan" }],
  ["state_summary", {}],
  ["run_snippet", "{{{ not json"],
  ["no_such_tool", {}],
];

describe("the tool surface", () => {
  test("off: with wakes pending, every result is byte for byte what it is with none, and the wakes stay pending", async () => {
    const quiet = surface(false);
    const pending = surface(false);
    pending.program.push(called(pending.c.now(), "bags full"), pending.wake);
    pending.wake.onDeath(pending.c.now());
    for (const [name, args] of CALLS) expect(await pending.call(name, args)).toEqual(await quiet.call(name, args));
    expect(pending.wake.waker.peek().map((r) => r.key)).toEqual(["wake", "died"]);
    pending.trajectory.close();
    expect(readTrajectory(pending.dir).filter((r) => r.t === "wake")).toEqual([]);
  });

  test("on, with nothing pending: every result is byte for byte the arm-off result", async () => {
    const off = surface(false);
    const on = surface(true);
    for (const [name, args] of CALLS) expect(await on.call(name, args)).toEqual(await off.call(name, args));
  });

  test("on: every tool's result carries the pending wake at its foot, once, an error's too, and its isError is its own", async () => {
    for (const [name, args] of CALLS) {
      const off = await surface(false).call(name, args);
      const on = surface(true);
      on.program.push(called(on.c.now(), "bags full"), on.wake);
      const got = await on.call(name, args);
      expect(got.isError).toBe(off.isError);
      expect(got.text).toStartWith(`${off.text}\n\n[wake 1 · slept 0s · woke for: wake("bags full") from grind]\n`);
      // The next result is the tool's alone.
      expect(await on.call(name, args)).toEqual(off);
      // The trajectory holds the result as the model read it, and the wake record names the tool where the dispatcher knew it.
      on.trajectory.close();
      const records = readTrajectory(on.dir);
      expect(records.find((r) => r.t === "tool_result")?.["text"]).toBe(got.text);
      const rec = records.filter((r) => r.t === "wake");
      expect(rec).toHaveLength(1);
      expect(rec[0]).toMatchObject({ via: "tool-result", sleptMs: 0, fired: "wake", n: 1 });
      // A call whose arguments did not parse never reached a tool: its record names none.
      expect(rec[0]!["tool"]).toBe(typeof args === "string" ? undefined : name);
      expect(got.text).toEndWith(String(rec[0]!["block"]));
    }
  });

  test("on: a snippet that failed still carries the wake", async () => {
    const on = surface(true, fakeSandbox({ fail: true }));
    on.wake.onDeath(on.c.now());
    const got = await on.call("run_snippet", { code: "nope" });
    expect(got.isError).toBe(true);
    expect(got.text).toContain("ReferenceError: nope is not defined");
    expect(got.text).toContain("\n\n[wake 1 · slept 0s · woke for: your character died]\n");
  });

  test("on: a wake raised while a long call is in flight rides that call's result", async () => {
    let raise = (): void => {};
    const on = surface(true, fakeSandbox({ snippetMs: 60, onSnippet: () => setTimeout(() => raise(), 20) }));
    raise = () => on.wake.onDeath(on.c.now());
    expect(on.wake.waker.peek()).toEqual([]);
    const got = await on.call("run_snippet", { code: "await sdk.moveTo(far)" });
    expect(got.text).toContain("\n\n[wake 1 · slept 0s · woke for: your character died]\n");
  });

  test("on: the block follows the hint, and a refusal whose hint the result carries raises no block of its own", async () => {
    const hints: ActionHintNote[] = [];
    const on = surface(true, fakeSandbox({ hints }));
    const hint: ActionHintNote = { action: "castSpell", status: "out_of_range", count: 1, hint: "Smite on Dark Rune Worker: 41y away, its range is 30y", ts: 1, routine: "grind" };
    // The routine's refusal is pending as a wake, and its hint is this result's: delivered, so no block.
    on.program.push(refused(on.c.now()), on.wake);
    hints.push({ ...hint });
    const hinted = await on.call("write_scratchpad", { content: "a" });
    expect(hinted.text).toEndWith(renderActionHints([hint]) as string);
    expect(hinted.text).not.toContain("[wake");
    // With another reason pending, the order is the tool's text, the hint, the block.
    hints.push({ ...hint, action: "moveTo", status: "drop", routine: undefined });
    on.wake.onDeath(on.c.now());
    const both = await on.call("write_scratchpad", { content: "b" });
    const at = both.text.indexOf(renderActionHints([{ ...hint, action: "moveTo", status: "drop", routine: undefined }]) as string);
    expect(at).toBeGreaterThan(0);
    expect(both.text.indexOf("\n\n[wake 1 · slept 0s · woke for: your character died]")).toBeGreaterThan(at);
  });

  test("on: a file read is the file alone, and the wake rides the next result", async () => {
    const on = surface(true);
    const file = "// notes\nkeep the healer behind the tank\n";
    const ctx: ToolContext = { ...on.ctx, program: { readFile: () => ({ ok: true, text: file }) } as unknown as NonNullable<ToolContext["program"]> };
    on.wake.onDeath(on.c.now());
    expect(await callTool(ctx, "read_file", { path: "notes.md" })).toEqual({ text: file });
    expect(on.wake.waker.peek().map((r) => r.key)).toEqual(["died"]);
    const next = await callTool(ctx, "write_scratchpad", { content: "a" });
    expect(next.text).toContain("\n\n[wake 1 · slept 0s · woke for: your character died]\n");
  });

  test("on: a yield's result is its own wake and never carries a second", async () => {
    const on = surface(true);
    const ctx: ToolContext = {
      ...on.ctx,
      program: {} as NonNullable<ToolContext["program"]>,
      yieldWake: async () => {
        // A reason that lands as the yield returns is the next result's.
        on.wake.onDeath(on.c.now());
        return "[wake 9 · slept 1s · woke for: 1s passed]";
      },
    };
    expect(await callTool(ctx, "yield", { seconds: 1 })).toEqual({ text: "[wake 9 · slept 1s · woke for: 1s passed]" });
    expect(on.wake.waker.peek().map((r) => r.key)).toEqual(["died"]);
  });
});

// ------------------------------------------------------------ the flag

describe("the flag, from an arm's args to the run's tuple", () => {
  const base = { driver: "codex", model: "gpt-6.1-sol", credential: "chatgpt-1", usageMaxPct: { scored: 80, freeplay: 80 }, episode: "probing", loop: "program", yield: true } as const;

  test("run.ts reads it, and an arm may carry it", () => {
    expect(parseRunArgs(["--wake-on-result", "true"])).toEqual({ "wake-on-result": "true" });
    expect(ARM_RESERVED_FLAGS).not.toContain("wake-on-result");
  });

  test("off by default; on, the tuple says so and the prompt is the same bytes", () => {
    const off = loadRunConfig({ ...base });
    const on = loadRunConfig({ ...base, wakeOnResult: true });
    expect(off.wakeOnResult).toBeUndefined();
    const a = comparabilityOf(off, "harness-test");
    const b = comparabilityOf(on, "harness-test");
    expect("wakeOnResult" in a).toBe(false);
    expect(b.wakeOnResult).toBe(true);
    expect(b.promptHash).toBe(a.promptHash);
    expect(b.promptChars).toBe(a.promptChars);
    // The key is the tuple's last, so it reorders nothing a run without it stamps.
    expect(JSON.stringify(b)).toBe(`${JSON.stringify(a).slice(0, -1)},"wakeOnResult":true}`);
  });

  test("a probe's, on the program loop of a CLI driver, and refused anywhere else", () => {
    expect(wakeOnResultRefusal({ ...base, wakeOnResult: true })).toBeNull();
    expect(wakeOnResultRefusal({ ...base, driver: "claude-code", wakeOnResult: true })).toBeNull();
    expect(wakeOnResultRefusal({ ...base })).toBeNull();
    expect(() => loadRunConfig({ ...base, episode: "freeplay", wakeOnResult: true })).toThrow("--wake-on-result is a probe campaign's arm (--episode probing)");
    expect(() => loadRunConfig({ ...base, loop: "snippet", yield: undefined, wakeOnResult: true })).toThrow("--wake-on-result is a setting of the program loop");
    expect(() => loadRunConfig({ driver: "openai", model: "test/model", episode: "probing", loop: "program", yield: true, wakeOnResult: true })).toThrow(
      "--wake-on-result runs on claude-code and codex; the openai driver's window would cut a wake block at the foot of a long tool result",
    );
  });

  test("the checked-in probe: two arms of one task that differ by the flag alone, and a pair off the CLI drivers is refused before it launches", () => {
    const def = checkedIn("halls-of-stone-wake-on-result@1");
    const task = checkedIn("halls-of-stone@1");
    expect(def.arms.map((a) => [a.id, a.agents, a.args])).toEqual([
      ["sleep-only", 1, undefined],
      ["wake-on-result", 1, ["--wake-on-result", "true"]],
    ]);
    expect(def.arms[0]!.image).toBe(def.arms[1]!.image!);
    expect(armArg(def.arms[1]!, "wake-on-result")).toBe("true");
    const { id: _i, question: _q, note: _n, arms: _a, ...rest } = def;
    const { id: _ti, question: _tq, note: _tn, arms: _ta, ...taskRest } = task;
    expect(rest).toEqual(taskRest);
    const campaign = { name: def.id, version: def.version, arms: def.arms, assignments: [{ model: "fixed" }, { model: "cli" }] } as unknown as Parameters<typeof campaignPairRefusals>[0];
    const refused = campaignPairRefusals(campaign, { fixed: { driver: "openai" }, cli: { driver: "codex" } });
    expect(refused.map((r) => [r.ref, r.arm])).toEqual([["fixed", "wake-on-result"]]);
    expect(refused[0]!.reason).toContain("arm wake-on-result sets --wake-on-result, and fixed runs on the openai driver");
  });
});
