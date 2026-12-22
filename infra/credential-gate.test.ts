/**
 * Credentials with slots, the fleet's half (#429): which credential a run
 * takes, which launches a credential's budget holds, the per-driver host cap,
 * the one account pool, where the supervisor asks, what it says, and what
 * never reaches a public surface. Synthetic figures and fake secret NAMES
 * only.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isStaleRun } from "../runner/src/models";
import { readRunFact, utcDay, type RunFact } from "../runner/src/run-fact";
import { loadRunConfig } from "../runner/src/config";
import { Trajectory, type RunMeta } from "../runner/src/trajectory";
import { parseCredentials } from "../runner/src/credential-slots";
import { CREDENTIAL_USAGE_SIDECAR, readCredentialUsage, type SubscriptionUsage } from "../runner/src/subscription-usage";
import { projectEntry, projectFleet, SUBSCRIPTION_WAIT_WHY } from "../viewer/public-projection";
import type { EntrySummary } from "../viewer/api-types";
import type { FleetResponse, ResumeHoldCode } from "../viewer/api-types-runner";
import { parseFleet, planResumes, resumeNotBefore, rosterModels, type FleetConfig } from "./run-fleet";
import { planOf } from "./fixtures/tick";
import type { JobSpawn } from "./run-fleet-config";
import {
  credentialGate,
  credentialStatuses,
  FleetGoUsage,
  formatCredentialStatus,
  gateSpawns,
  placeRef,
  publishedReads,
  type ReadHold,
  readHoldsOf,
  resumeHoldOf,
  SlotBook,
  writeCredentialUsageSidecar,
} from "./run-fleet-credentials";
import type { GoFetch } from "../runner/src/opencode-go";
import { awaitUsageBudget } from "./run-roster";
import { localCredentialStatuses, readerCredentialReads } from "./run-fleet-status";
import { tempDirs } from "./temp-dirs";

const tempDir = tempDirs();
const NOW = Date.parse("2030-03-14T12:00:00Z");
const H = 3_600_000;
const STAMP = "20300314";

const reading = (credential: string, used: number, resetIn = 5 * H, observedAt = NOW - 60_000): SubscriptionUsage => ({
  credential,
  observedAt,
  windows: [{ usedPercent: used, windowMinutes: 300, resetsAt: NOW + resetIn }],
});

const claude = (env: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  provider: "claude",
  secretEnv: env,
  slots: 1,
  budget: { kind: "usage", scoredMaxPct: 80, freeplayMaxPct: 80 },
  billing: "paid",
  enabled: true,
  ...over,
});

/** A fleet of claude models on two subscriptions, a free OpenRouter model, and four pool accounts. */
function fleet(over: Record<string, unknown> = {}): FleetConfig {
  return parseFleet(
    {
      accounts: { pool: ["RUNNER", "RUNNER2", "RUNNER3", "RUNNER4"] },
      credentials: {
        "claude-1": claude("CLAUDE_CODE_OAUTH_TOKEN"),
        "claude-2": claude("CLAUDE_CODE_OAUTH_TOKEN_2"),
        "or-free": { provider: "openrouter", secretEnv: "OPENROUTER_KEY", slots: 1, billing: "free", enabled: true },
      },
      roster: {
        opus: { tier: "t1", model: "opus", driver: "claude-code" },
        sonnet: { tier: "t1", model: "sonnet", driver: "claude-code" },
        haiku: { tier: "t1", model: "haiku", driver: "claude-code" },
        glm: { tier: "t1", model: "z-ai/glm-5.3-flash:free" },
      },
      queue: [],
      ...over,
    },
    { env: {} },
  );
}

/**
 * The policy's picks for one tick: ref -> the credential it took. Every live
 * run in `runs` is a job of the supervisor's in flight, on the credential its
 * run recorded, as the tick reads it back.
 */
function picks(cfg: FleetConfig, runs: RunFact[] = [], usage: GateInputs = {}) {
  const roster = rosterModels(cfg.roster);
  const running = runs
    .filter((f) => f.live)
    .map((f) => ({ name: f.runId, account: f.account ?? "RUNNER4", refs: roster.filter((r) => r.model === f.model).map((r) => r.name), runIds: [f.runId] }));
  const plan = planOf(cfg, { runs, running, now: usage.now ?? NOW, stamp: STAMP, ...(usage.usage !== undefined ? { usage: usage.usage } : {}), ...(usage.readHolds !== undefined ? { readHolds: usage.readHolds } : {}) });
  return {
    plan,
    on: Object.fromEntries(plan.picks.map((p) => [p.job.ref, p.job.placed?.[p.job.ref]?.id ?? null])),
    held: Object.fromEntries(plan.holds.map((h) => [h.name, h.why])),
  };
}

/** What a gate reads beyond the runs: the usage readings, the keys' read holds, and the clock. */
interface GateInputs {
  usage?: readonly SubscriptionUsage[];
  readHolds?: ReadonlyMap<string, ReadHold>;
  now?: number;
}

function fact(over: Partial<RunFact>): RunFact {
  return {
    runId: "fleet-x",
    model: "sonnet",
    effort: null,
    episode: "e90",
    episodeOverride: false,
    harnessVersion: null,
    harnessSeries: null,
    loop: "program",
    yield: true,
    extra: false,
    startedAt: NOW - H,
    endedAt: null,
    terminationReason: null,
    modelResponses: 3,
    bestLevel: 2,
    live: true,
    pause: null,
    account: "RUNNER",
    character: "Synth",
    episodeMs: null,
    campaign: null,
    cell: null,
    credential: null,
    driver: "claude-code",
    ...over,
  };
}

describe("a run takes a slot on the first credential that serves it and has room", () => {
  test("two credentials of one provider fill in order, and a full one is passed over", () => {
    const { on, held } = picks(fleet());
    // Three claude models, two one-slot subscriptions: the first two in
    // priority order take them in preference order, the third is held.
    expect(Object.values(on).filter((c) => c?.startsWith("claude")).sort()).toEqual(["claude-1", "claude-2"]);
    expect(on["opus"]).toBe("claude-1");
    expect(on["sonnet"]).toBe("claude-2");
    expect(held["haiku"]).toBe("no credential has room (cap: credential claude-1 1/1 in flight; cap: credential claude-2 1/1 in flight)");
    // The free model takes its own provider's credential, independently.
    expect(on["glm"]).toBe("or-free");
  });

  test("a live run holds its recorded credential's slot across a restart, so the next pick skips it", () => {
    // A live opus run on claude-1, read back off the run: the book counts it.
    const live = fact({ runId: "fleet-opus-e90", model: "opus", credential: "claude-1", account: "RUNNER4", harnessSeries: fleet().policy.series ?? null });
    const { on, held } = picks(fleet(), [live]);
    expect(on["opus"]).toBeUndefined();
    expect(on["sonnet"]).toBe("claude-2");
    expect(held["haiku"]).toContain("credential claude-1 1/1 in flight");
  });

  test("a runs-per-day budget holds however many launches one tick makes, and for launches no run on disk shows yet (operator, 2026-12-22)", () => {
    const cfg = fleet({
      credentials: { "or-free": { provider: "openrouter", secretEnv: "OPENROUTER_KEY", slots: 4, budget: { kind: "runs", perDay: 2 }, billing: "free", enabled: true } },
      roster: { glm: { tier: "t1", model: "z-ai/glm-5.3-flash:free" } },
    });
    const { plan, held } = picks(cfg);
    expect(plan.picks.map((p) => p.job.name)).toEqual(["glm-e90", "glm-e90~2"]);
    expect(held["glm"]).toContain("this tick's launches use its runs for the day");
    // The next tick, one process up with no run on disk: one launch is left.
    const first = plan.picks[0]!;
    const next = planOf(cfg, { now: NOW, stamp: STAMP, running: [{ name: first.job.name, account: first.account, refs: ["glm"], job: first.job, runIds: ["fleet-glm-e90-spawned"] }] });
    expect(next.picks.map((p) => p.job.name)).toEqual(["glm-e90~2"]);
  });

  test("a disabled credential is no candidate, and with none left the pick says so", () => {
    const cfg = fleet({ credentials: { "claude-1": claude("CLAUDE_CODE_OAUTH_TOKEN", { enabled: false }) } });
    const { on, held } = picks(cfg);
    expect(on).toEqual({});
    expect(held["opus"]).toBe("no enabled Claude subscription credential — add one under credentials");
    expect(held["glm"]).toBe("no enabled OpenRouter credential carries free models — add one under credentials");
  });

  test("a metered credential carries only its own billing side", () => {
    const cfg = fleet({
      credentials: { "or-paid": { provider: "openrouter", secretEnv: "OPENROUTER_KEY", slots: 2, billing: "paid", enabled: true } },
      roster: { glm: { tier: "t1", model: "z-ai/glm-5.3-flash:free" }, gem: { tier: "t1", model: "google/gemini-3.7-flash" } },
    });
    const { on, held } = picks(cfg);
    expect(on).toEqual({ gem: "or-paid" });
    expect(held["glm"]).toContain("carries free models");
  });

  test("a pinned credential is taken or waited for, never swapped for another", () => {
    const pinned = fleet({ roster: { sonnet: { tier: "t1", model: "sonnet", driver: "claude-code", credential: "claude-2" }, opus: { tier: "t1", model: "opus", driver: "claude-code" } } });
    expect(picks(pinned).on).toEqual({ sonnet: "claude-2", opus: "claude-1" });
    // With its credential busy the pick is held, though claude-1 is free.
    const busy = picks(fleet({ roster: { ...pinned.roster, haiku: { tier: "t1", model: "haiku", driver: "claude-code" } } }), [fact({ runId: "fleet-other", model: "haiku", credential: "claude-2", account: "RUNNER4" })]);
    expect(busy.on["sonnet"]).toBeUndefined();
    expect(busy.held["sonnet"]).toBe("cap: credential claude-2 1/1 in flight");
    // A pin naming a credential that cannot carry the entry refuses the entry by name.
    const wrong = fleet({ roster: { sonnet: { tier: "t1", model: "sonnet", driver: "claude-code", credential: "or-free" } } });
    expect(wrong.roster["sonnet"]!.refused).toContain("or-free is openrouter's");
    expect(wrong.refusals.map((r) => r.pin)).toContain("roster sonnet");
  });

  test("a queue job's credential pin is its runs', and one that cannot carry its ref refuses the job", () => {
    const cfg = fleet({ queue: [{ ref: "opus", episode: "freeplay", repeat: 1, credential: "claude-2" }] });
    const { plan } = picks(cfg);
    expect(plan.queue.assign.map((a) => [a.job.name, a.job.placed?.["opus"]?.id])).toEqual([["opus-freeplay", "claude-2"]]);
    const wrong = fleet({ queue: [{ ref: "glm", episode: "freeplay", repeat: 1, credential: "claude-2" }] });
    expect(wrong.jobs[0]!.enabled).toBe(false);
    expect(wrong.refusals.map((r) => r.why).join(" ")).toContain("claude-2 is claude's, and this model is served by openrouter");
  });

  test("the spawn carries the credential to the run: its id, its variable's NAME, its thresholds", () => {
    const { plan } = picks(fleet());
    const spawn = plan.picks.find((p) => p.job.ref === "opus")!;
    expect(spawn.job.placed?.["opus"]).toEqual({ id: "claude-1", env: "CLAUDE_CODE_OAUTH_TOKEN", usageMaxPct: { scored: 80, freeplay: 80 } });
    expect(plan.picks.length).toBeGreaterThan(0);
  });
});

describe("the per-driver host cap", () => {
  test("caps a driver's sessions whichever credential pays; other drivers are not touched", () => {
    const cfg = fleet({ policy: { maxSessions: { "claude-code": 1 } } });
    const { on, held } = picks(cfg);
    expect(on).toEqual({ opus: "claude-1", glm: "or-free" });
    expect(held["sonnet"]).toBe("no credential has room (cap: credential claude-1 1/1 in flight; cap: claude-code 1/1 sessions on this host)");
    // A live session counts against it, whatever credential it took.
    const live = picks(cfg, [fact({ runId: "fleet-haiku", model: "haiku", credential: "claude-2", account: "RUNNER4" })]);
    expect(live.on["opus"]).toBeUndefined();
    expect(live.held["opus"]).toContain("claude-code 1/1 sessions on this host");
  });
});

describe("a credential's budget holds new starts", () => {
  test("a subscription over its scored threshold holds scored starts; the other subscription still takes them", () => {
    const cfg = fleet();
    const { on, held } = picks(cfg, [], { usage: [reading("claude-1", 85)] });
    expect(on["opus"]).toBe("claude-2");
    expect(held["sonnet"]).toBe(
      "no credential has room (credential claude-1: at or over its scored usage threshold — held until its usage window resets; cap: credential claude-2 1/1 in flight)",
    );
    // Every subscription spent: nothing claude starts, and the words carry no figure.
    const all = picks(cfg, [], { usage: [reading("claude-1", 85), reading("claude-2", 100)] });
    expect(Object.keys(all.on)).toEqual(["glm"]);
    expect(Object.values(all.held).join(" ")).not.toMatch(/\d+%/);
  });

  test("scored at the scored threshold, freeplay at its own, a probe only on a spent window; 100 turns one off", () => {
    const creds = parseCredentials({ c: claude("CLAUDE_CODE_OAUTH_TOKEN", { budget: { kind: "usage", scoredMaxPct: 70, freeplayMaxPct: 90 } }) });
    const at = (used: number) => credentialGate(creds, [reading("c", used)], [], NOW);
    expect(at(75).holdOf("c", "e90")).toContain("scored usage threshold");
    expect(at(75).holdOf("c", "freeplay")).toBeUndefined();
    expect(at(92).holdOf("c", "freeplay")).toContain("freeplay usage threshold");
    expect(at(92).holdOf("c", "probing")).toBeUndefined();
    expect(at(100).holdOf("c", "probing")).toBe("credential c: a usage window is spent — held until it resets");
    // No budget on a subscription is usage at 80/80.
    const unset = parseCredentials({ c: claude("CLAUDE_CODE_OAUTH_TOKEN", { budget: undefined }) });
    expect(credentialGate(unset, [reading("c", 85)], [], NOW).holdOf("c", "e90")).toContain("scored usage threshold");
    expect(credentialGate(unset, [reading("c", 85)], [], NOW).holdOf("c", "freeplay")).toContain("freeplay usage threshold");
    // Another kind of budget: only a spent window holds on usage.
    const none = parseCredentials({ c: claude("CLAUDE_CODE_OAUTH_TOKEN", { budget: { kind: "runs", perDay: 9 } }) });
    expect(credentialGate(none, [reading("c", 99)], [], NOW).holdOf("c", "e90")).toBeUndefined();
    expect(credentialGate(none, [reading("c", 100)], [], NOW).holdOf("c", "e90")).toContain("spent");
    // A reading past its reset holds nothing.
    expect(credentialGate(creds, [reading("c", 100, -1)], [], NOW).holdOf("c", "e90")).toBeUndefined();
  });

  test("runs per day count today's launches, resumes' segments included; spend per day the provider's charge since 00:00 UTC", () => {
    const creds = parseCredentials({
      r: { provider: "openrouter", secretEnv: "OPENROUTER_KEY", slots: 3, budget: { kind: "runs", perDay: 2 }, billing: "free", enabled: true },
      s: { provider: "openrouter", secretEnv: "OPENROUTER_KEY", slots: 3, budget: { kind: "spend", usdPerDay: 1 }, billing: "paid", enabled: true },
    });
    const today = utcDay(NOW);
    const yesterday = utcDay(NOW - 24 * H);
    const runs = [
      fact({ runId: "a", credential: "r", startedAt: NOW - H }),
      fact({ runId: "b", credential: "r", startedAt: NOW - 30 * H }),
      fact({ runId: "c", credential: "s", startedAt: NOW - 30 * H, spendByDay: { [yesterday]: 5, [today]: 0.6 } }),
    ];
    const g = credentialGate(creds, [], runs, NOW);
    expect(g.runsToday("r")).toBe(1);
    expect(g.holdOf("r", "e90")).toBeUndefined();
    expect(credentialGate(creds, [], [...runs, fact({ runId: "d", credential: "r", startedAt: NOW - 60_000 })], NOW).holdOf("r", "e90")).toBe(
      "credential r: its runs for the day are used — held until 00:00 UTC",
    );
    // Each segment a resume starts is a run (operator, 2026-11-11): b started
    // yesterday, and its resume today is today's second run on r.
    const resumed = [runs[0]!, { ...runs[1]!, resumesByDay: { [yesterday]: 3, [today]: 1 } }, runs[2]!];
    const used = credentialGate(creds, [], resumed, NOW);
    expect(used.runsToday("r")).toBe(2);
    expect(used.holdOf("r", "freeplay")).toBe("credential r: its runs for the day are used — held until 00:00 UTC");
    expect(resumeHoldOf(fact({ credential: "r", episode: "freeplay" }), { credentials: creds }, used)).toEqual({
      text: "credential r: its runs for the day are used — held until 00:00 UTC",
      code: "runs-budget",
    });
    // From disk: a run started yesterday and resumed twice today reads as two
    // of today's runs on its credential, its start counting only on its own day.
    const dir = tempDir("wrathbench-runs-today-");
    const t = new Trajectory(join(dir, "seg"), { now: () => NOW - 10 * 60_000 });
    t.writeMeta({
      runId: "seg",
      harnessVersion: "harness-0.5-1-gabc",
      startedAt: NOW - 30 * H,
      config: loadRunConfig({ runId: "seg", driver: "openai", model: "m/free", episode: "freeplay", account: "POOL01", credential: "r" }),
      comparability: { episode: "freeplay" } as unknown as RunMeta["comparability"],
    });
    t.append({ t: "resume" });
    t.append({ t: "resume" });
    t.close();
    const onDisk = readRunFact(dir, "seg", NOW)!;
    expect(onDisk.credential).toBe("r");
    expect(onDisk.resumesByDay).toEqual({ [today]: 2 });
    expect(credentialGate(creds, [], [onDisk], NOW).runsToday("r")).toBe(2);
    // Yesterday's segments count nothing today.
    expect(credentialGate(creds, [], [runs[0]!, { ...runs[1]!, resumesByDay: { [yesterday]: 3 } }], NOW).holdOf("r", "freeplay")).toBeUndefined();
    expect(g.spendToday("s")).toBeCloseTo(0.6);
    expect(g.holdOf("s", "e90")).toBeUndefined();
    const spent = credentialGate(creds, [], [...runs, fact({ runId: "e", credential: "s", spendByDay: { [today]: 0.5 } })], NOW);
    expect(spent.holdOf("s", "freeplay")).toBe("credential s: its spend budget for the day is used — held until 00:00 UTC");
    expect(spent.holdReasonOf("s", "freeplay")?.code).toBe("spend-budget");
    // Neither pauses a live run: the spawns gate drains only a scored job's next episode.
  });

  test("spawns: a held start does not start, a running scored job drains to its boundary, a running freeplay job is its driver's", () => {
    const cfg = fleet();
    const gate = credentialGate(cfg.credentials, [reading("claude-1", 85)], [], NOW);
    const spawn = (name: string, episode: "e90" | "freeplay"): JobSpawn => ({
      name,
      enabled: true,
      account: "RUNNER",
      loop: false,
      entries: [{ model: "opus", driver: "claude-code", episode, placedOn: { id: "claude-1", env: "CLAUDE_CODE_OAUTH_TOKEN" } }],
    });
    const out = gateSpawns([spawn("fresh", "e90"), spawn("live", "e90"), spawn("fp", "freeplay")], gate, new Set(["live", "fp"]));
    expect(out.spawns.map((s) => [s.name, s.enabled])).toEqual([["fresh", false], ["live", false], ["fp", true]]);
    expect(out.gated.map((g) => [g.name, g.drained])).toEqual([["fresh", false], ["live", true]]);
  });
});

describe("the account pool", () => {
  test("every unreserved account is drawn from it, one live session each, under its cap", () => {
    const cfg = fleet({ accounts: { pool: ["RUNNER", "RUNNER2", "RUNNER3", "RUNNER4"], max: 2 } });
    const { plan } = picks(cfg);
    expect(plan.picks.map((p) => p.account)).toEqual(["RUNNER", "RUNNER2"]);
    // A live pool session counts against the cap.
    const live = planOf(cfg, { now: NOW, stamp: STAMP, running: [{ name: "x", account: "RUNNER4", refs: ["haiku"] }] });
    expect(live.picks.map((p) => p.account)).toEqual(["RUNNER"]);
  });

  test("reserved accounts are never the pool's: SMOKE*, PROBE, the gate's, and an enabled pin's", () => {
    expect(() => fleet({ accounts: { pool: ["RUNNER", "SMOKE2"] } })).toThrow(/SMOKE2 is reserved/);
    expect(() => fleet({ accounts: { pool: ["PROBE"] } })).toThrow(/PROBE is reserved/);
    expect(() => fleet({ preflight: { enabled: true, account: "GATE", smokes: ["infra/smoke/preflight.ts"] }, accounts: { pool: ["GATE"] } })).toThrow(/gate's account is reserved/);
    const pinned = fleet({ queue: [{ ref: "opus", episode: "freeplay", account: "RUNNER", repeat: 1 }] });
    expect(pinned.jobs[0]!.enabled).toBe(false);
    expect(pinned.refusals[0]!.why).toContain("a pinned account is reserved");
    // The retired classes are refused by name.
    expect(() => fleet({ accounts: { pool: ["RUNNER"], paid: ["PAID"] } })).toThrow(/accounts.paid is not a v1 key/);
  });
});

describe("resumes and the pause a usage budget writes", () => {
  const paused = (over: Partial<RunFact> = {}): RunFact =>
    fact({
      runId: "fleet-cx-freeplay-gpt-5-5-20300101",
      model: "gpt-5.5",
      episode: "freeplay",
      harnessVersion: "harness-0.5-1-gabc",
      harnessSeries: "0.5",
      extra: true,
      live: false,
      pause: { reason: "subscription-budget", at: NOW - H, count: 1, episodeElapsedMs: null, notBefore: NOW - 60_000 },
      driver: "codex",
      credential: "chatgpt-1",
      ...over,
    });
  const config = parseFleet(
    {
      accounts: { pool: ["RUNNER"] },
      credentials: {
        "chatgpt-1": { provider: "chatgpt", secretEnv: "CODEX_HOME", slots: 1, budget: { kind: "usage" }, billing: "paid", enabled: true },
        "chatgpt-2": { provider: "chatgpt", secretEnv: "CODEX_HOME_2", slots: 1, budget: { kind: "usage" }, billing: "paid", enabled: true },
      },
      roster: { cx: { tier: "t1", model: "gpt-5.5", driver: "codex", idle: "unlimited" } },
    },
    { env: {} },
  );
  const series = { ...config, policy: { ...config.policy, series: "0.5" } };

  test("a subscription-budget pause waits for its reset, on no ladder", () => {
    expect(resumeNotBefore({ reason: "subscription-budget", at: NOW, count: 9, episodeElapsedMs: null, notBefore: NOW + H })).toBe(NOW + H);
    expect(resumeNotBefore({ reason: "subscription-budget", at: NOW, count: 9, episodeElapsedMs: null })).toBeNull();
  });

  test("a resume comes back only on the credential it recorded: held while that one is over its threshold, gone or disabled", () => {
    const gate = credentialGate(config.credentials, [reading("chatgpt-1", 85)], [], NOW);
    const held = planResumes({ runs: [paused()], config: series, running: new Map(), held: () => undefined, now: NOW, credentialHold: (f) => resumeHoldOf(f, config, gate) });
    expect(held.resume).toEqual([]);
    expect(held.listed).toEqual([expect.objectContaining({ reason: "subscription-budget", subscriptionWait: true, hold: "usage-threshold", resumeAfter: null })]);
    // chatgpt-2 is open, and still no resume: a Codex home holds its threads.
    expect(gate.holdOf("chatgpt-2", "freeplay")).toBeUndefined();
    const gone = planResumes({ runs: [paused({ credential: "chatgpt-9" })], config: series, running: new Map(), held: () => undefined, now: NOW, credentialHold: (f) => resumeHoldOf(f, config, gate) });
    expect(gone.listed[0]!.why).toContain("credential chatgpt-9 is not configured");
    expect(gone.listed[0]).toMatchObject({ hold: "credential-off" });
    // A day's budget is not a usage window: listed as itself (a freeplay pause
    // that is not the driver's own subscription-budget one).
    const runsCfg = { ...config, credentials: config.credentials.map((c) => (c.id === "chatgpt-1" ? { ...c, budget: { kind: "runs" as const, perDay: 1 } } : c)) };
    const spentRuns = credentialGate(runsCfg.credentials, [], [fact({ runId: "today", credential: "chatgpt-1", startedAt: NOW - 60_000 })], NOW);
    const budget = planResumes({ runs: [paused({ pause: { reason: "operator-pause", at: NOW - 60_000, count: 1, episodeElapsedMs: null } })], config: series, running: new Map(), held: () => undefined, now: NOW, credentialHold: (f) => resumeHoldOf(f, runsCfg, spentRuns) });
    // Still withheld under the flag a projection of any build keys on.
    expect(budget.listed).toEqual([expect.objectContaining({ hold: "runs-budget", subscriptionWait: true, resumeAfter: null })]);
    // Open: it comes back on its account.
    const open = planResumes({ runs: [paused()], config: series, running: new Map(), held: () => undefined, now: NOW, credentialHold: () => undefined });
    expect(open.resume.map((r) => [r.runId, r.account])).toEqual([["fleet-cx-freeplay-gpt-5-5-20300101", "RUNNER"]]);
  });

  test("the public fleet page gets neither the reset nor the sentence of a usage wait, nor any credential", () => {
    const listing = { runId: "r", model: "gpt-5.5", account: "RUNNER", reason: "quota-exhausted", since: NOW, pauseCount: 1, elapsedMs: null, budgetMs: null };
    const input = {
      present: true,
      server: { phase: "running", since: NOW, build: "b", detail: "", updatedAt: NOW },
      jobs: [],
      accounts: [],
      paused: [
        { ...listing, resumeAfter: NOW + H, why: "quota-exhausted, resuming at (usage window reset)", subscriptionWait: true as const },
        { ...listing, runId: "r2", resumeAfter: NOW + H, why: "quota-exhausted, resuming at (provider reset)" },
      ],
      ended: [],
      credentials: [
        { id: "chatgpt-1", provider: "chatgpt", billing: "paid", enabled: true, secretEnv: "CODEX_HOME", secretSet: true, slots: 1, inUse: 1, budget: "usage < 80%", used: "5h 85%", held: {}, lastError: null },
      ],
      now: NOW,
    } as unknown as FleetResponse;
    const out = projectFleet(input);
    expect(out.paused[0]).toMatchObject({ resumeAfter: null, why: SUBSCRIPTION_WAIT_WHY });
    expect(out.paused[1]).toMatchObject({ resumeAfter: NOW + H, why: "quota-exhausted, resuming at (provider reset)" });
    expect(JSON.stringify(out)).not.toContain("subscriptionWait");
    // A credential's hold says only its code's phrase, whatever the row's own sentence.
    const held = (hold: ResumeHoldCode, why: string) =>
      projectFleet({ ...input, paused: [{ ...listing, resumeAfter: null, why, subscriptionWait: true as const, hold }] } as unknown as FleetResponse).paused[0];
    expect(held("usage-threshold", "credential chatgpt-1: at or over its scored usage threshold — held until its usage window resets")).toMatchObject({ why: "waiting for its subscription usage window to reset" });
    expect(held("usage-spent", "credential chatgpt-1: a usage window is spent — held until it resets")).toMatchObject({ why: "waiting for its subscription usage window to reset" });
    expect(held("runs-budget", "credential chatgpt-1: its runs for the day are used — held until 00:00 UTC")).toMatchObject({ why: "waiting for its daily run budget to reset", resumeAfter: null });
    expect(held("spend-budget", "party p: credential chatgpt-1: its spend budget for the day is used — held until 00:00 UTC")).toMatchObject({ why: "waiting for its daily spend budget to reset" });
    expect(held("credential-off", "credential chatgpt-1 is disabled — the run comes back only on it (or move it: bun wb config move-credential)")).toMatchObject({ why: "waiting for its credential" });
    // A provider's read of the key: the kind of wait, never the class or the key's variable.
    expect(held("auth-failed", "credential go-paid: its key was refused (auth-failed) — held until a usage read succeeds")).toMatchObject({ why: "waiting for its credential's key" });
    expect(held("no-access", "credential go-paid: its key may not read its usage (no-access) — held until a usage read succeeds")).toMatchObject({ why: "waiting for access to its credential's usage" });
    expect(held("overage", "credential go-paid: billed past its allowance (overage) — held until its usage shows room")).toMatchObject({ why: SUBSCRIPTION_WAIT_WHY });
    for (const code of ["usage-spent", "usage-threshold", "runs-budget", "spend-budget", "credential-off", "auth-failed", "no-access", "overage"] as const) {
      const row = JSON.stringify(held(code, "credential chatgpt-1: x"));
      expect(row).not.toContain("chatgpt-1");
      expect(row).not.toContain('"hold"');
    }
    expect(JSON.stringify(out)).not.toContain("chatgpt-1");
    expect(JSON.stringify(out)).not.toContain("CODEX_HOME");
  });

  test("a usage record and an errored claude turn's limit message never reach a public entry", () => {
    const usage = projectEntry({ i: 1, t: "harness", ts: NOW, start: 0, end: 1, kind: "rate_limits", credential: "chatgpt-1", windows: [{ usedPercent: 85, windowMinutes: 300, resetsAt: NOW }] } as EntrySummary);
    expect(usage).toMatchObject({ kind: "rate_limits" });
    expect(JSON.stringify(usage)).not.toContain("85");
    const errored = projectEntry({ i: 2, t: "claude_result", ts: NOW, start: 0, end: 1, isError: true, text: "limit · resets at a time" } as EntrySummary);
    expect(errored["text"]).toBeUndefined();
  });

  test("a resuming probe waiting on a reset is not aged into stale while its reset is ahead", () => {
    const probe = {
      episode: "probing" as const,
      episodeMs: 60 * 60_000,
      live: false,
      terminationReason: null,
      startedAt: NOW - 3 * H,
      endedAt: null,
      pause: { reason: "quota-exhausted", at: NOW - 2 * H, count: 1, episodeElapsedMs: 40 * 60_000, notBefore: NOW + 3 * 24 * H },
    };
    expect(isStaleRun(probe, NOW)).toBe(false);
    expect(isStaleRun(probe, NOW + 3 * 24 * H + 61 * 60_000)).toBe(true);
  });
});

describe("a per-model cap on a Claude subscription", () => {
  test("holds only that family's picks; the subscription's other models still launch", () => {
    const cfg = fleet({ credentials: { "claude-1": claude("CLAUDE_CODE_OAUTH_TOKEN", { slots: 2 }) }, roster: { op: { tier: "t1", model: "claude-opus-4-8", driver: "claude-code" }, son: { tier: "t1", model: "sonnet", driver: "claude-code" } } });
    const capped: SubscriptionUsage = {
      credential: "claude-1",
      observedAt: NOW - 60_000,
      windows: [
        { usedPercent: 30, windowMinutes: 10_080, resetsAt: NOW + 50 * H },
        { usedPercent: 100, windowMinutes: 10_080, resetsAt: NOW + 50 * H, family: "opus" },
      ],
    };
    const { on, held } = picks(cfg, [], { usage: [capped] });
    expect(on).toEqual({ son: "claude-1" });
    expect(held["op"]).toContain("a usage window is spent");
  });

  test("a usage-credits refusal of one model holds that family alone, past a later credential-wide reading", () => {
    const cfg = fleet({ credentials: { "claude-1": claude("CLAUDE_CODE_OAUTH_TOKEN", { slots: 2 }) }, roster: { op: { tier: "t1", model: "claude-opus-4-8", driver: "claude-code" }, son: { tier: "t1", model: "sonnet", driver: "claude-code" } } });
    // The refused run's record, as its tracker writes it, then a sonnet run's newer reading of the week at 57%.
    const refused: SubscriptionUsage = {
      credential: "claude-1",
      observedAt: NOW - H,
      windows: [
        { usedPercent: 56, windowMinutes: 10_080, resetsAt: NOW + 50 * H },
        { usedPercent: 100, windowMinutes: 10_080, resetsAt: NOW + 20 * H, family: "opus" },
      ],
    };
    const later: SubscriptionUsage = { credential: "claude-1", observedAt: NOW - 60_000, windows: [{ usedPercent: 57, windowMinutes: 10_080, resetsAt: NOW + 50 * H }] };
    const { on, held } = picks(cfg, [], { usage: [later, refused] });
    expect(on).toEqual({ son: "claude-1" });
    expect(held["op"]).toContain("a usage window is spent");
    // The credential itself is not held: a launch naming no model passes.
    const gate = credentialGate(cfg.credentials, [later, refused], [], NOW);
    expect(gate.holdReasonOf("claude-1", "e90")).toBeUndefined();
  });
});

describe("--status", () => {
  test("one line per credential: slots in use, the budget and what it used, whether its secret is set, what it holds", () => {
    const cfg = fleet({ policy: { maxSessions: { "claude-code": 2 } } });
    const book = new SlotBook(cfg.credentials, cfg.policy.maxSessions);
    book.add(book.keysOf("claude-code", "claude-1"));
    const gate = credentialGate(cfg.credentials, [reading("claude-2", 85)], [], NOW);
    const runs = [fact({ credential: "claude-2", live: false, pause: { reason: "auth-failed", at: NOW - 2 * H, count: 1, episodeElapsedMs: null } })];
    const statuses = credentialStatuses({ credentials: cfg.credentials, book, gate, runs, env: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-FAKE-NEVER-PRINTED" } });
    expect(statuses.map((s) => [s.id, s.inUse, s.secretSet])).toEqual([["claude-1", 1, true], ["claude-2", 0, false], ["or-free", 0, false]]);
    expect(statuses[1]!.lastError).toEqual({ reason: "auth-failed", at: NOW - 2 * H });
    const lines = formatCredentialStatus(statuses, cfg.policy.maxSessions, NOW);
    expect(lines[1]).toContain("claude-1");
    expect(lines[1]).toContain("1/1 slots");
    expect(lines[2]).toContain("starts HELD");
    expect(lines[2]).toContain("CLAUDE_CODE_OAUTH_TOKEN_2 !! not set");
    expect(lines[2]).toContain("last auth-failed 2h ago");
    expect(lines.at(-1)).toContain("claude-code <= 2");
    expect(lines.join("\n")).not.toContain("FAKE-NEVER-PRINTED");
    expect(formatCredentialStatus([], {}, NOW)[0]).toContain("none configured — no model run can start");
  });

  test("a window whose reset has passed is not shown as current", () => {
    const cfg = fleet();
    const book = new SlotBook(cfg.credentials, cfg.policy.maxSessions);
    const stale: SubscriptionUsage = {
      credential: "claude-1",
      observedAt: NOW - 3 * 24 * H,
      windows: [
        { usedPercent: 28, windowMinutes: 10_080, resetsAt: NOW - 2 * 24 * H },
        { usedPercent: 40, windowMinutes: 300, resetsAt: NOW + H },
      ],
    };
    const gate = credentialGate(cfg.credentials, [stale], [], NOW);
    const statuses = credentialStatuses({ credentials: cfg.credentials, book, gate, runs: [], env: {} });
    expect(statuses[0]!.used).toBe(`5h 40% (resets ${new Date(NOW + H).toISOString()})`);
    const gone = credentialGate(cfg.credentials, [{ ...stale, windows: [stale.windows[0]!] }], [], NOW);
    expect(credentialStatuses({ credentials: cfg.credentials, book, gate: gone, runs: [], env: {} })[0]!.used).toBeNull();
  });

  test("the holds, structured for the admin interface: a code and until when, beside the same sentence", () => {
    const cfg = fleet();
    const book = new SlotBook(cfg.credentials, cfg.policy.maxSessions);
    const gate = credentialGate(cfg.credentials, [reading("claude-1", 85, 5 * H), reading("claude-2", 100, 2 * H)], [], NOW);
    expect(gate.holdReasonOf("claude-1", "e90")).toEqual({ code: "usage-threshold", until: NOW + 5 * H, text: gate.holdOf("claude-1", "e90")! });
    expect(gate.holdReasonOf("claude-2", "probing")?.code).toBe("usage-spent");
    expect(gate.holdReasonOf("or-free", "e90")).toBeUndefined();
    const statuses = credentialStatuses({ credentials: cfg.credentials, book, gate, runs: [], env: { CLAUDE_CODE_OAUTH_TOKEN: "x", CLAUDE_CODE_OAUTH_TOKEN_2: "y" } });
    expect(statuses.map((s) => [s.id, s.holds?.scored?.code, s.holds?.freeplay?.code])).toEqual([
      ["claude-1", "usage-threshold", "usage-threshold"],
      ["claude-2", "usage-spent", "usage-spent"],
      ["or-free", undefined, undefined],
    ]);
    // A per-day budget clears at the next 00:00 UTC.
    const creds = parseCredentials({ r: { provider: "openrouter", secretEnv: "OPENROUTER_KEY", slots: 1, budget: { kind: "runs", perDay: 1 }, billing: "free", enabled: true } });
    const runs = credentialGate(creds, [], [fact({ credential: "r", startedAt: NOW - 60_000 })], NOW);
    expect(runs.holdReasonOf("r", "freeplay")).toMatchObject({ code: "runs-budget", until: Date.parse("2030-03-15T00:00:00Z") });
    // The health beside it: held claude-1, spent claude-2, and the windows as meters.
    expect(statuses.map((s) => [s.id, s.health?.state, s.fix?.kind ?? null])).toEqual([
      ["claude-1", "held", "raise-budget"],
      ["claude-2", "quota-spent", "wait-reset"],
      ["or-free", "secret-missing", "set-secret"],
    ]);
    expect(statuses[0]!.windows).toEqual([{ name: "5h", usedPercent: 85, resetsAt: NOW + 5 * H, limited: false }]);
  });

  test("a reader's last read reaches the health, and a refused key covers every credential of its provider naming it", () => {
    const creds = parseCredentials({
      go: { provider: "opencode-go", secretEnv: "OPENCODE_KEY", slots: 2, billing: "paid", enabled: true },
      "go-free": { provider: "opencode-go", secretEnv: "OPENCODE_KEY", slots: 2, billing: "free", enabled: true },
      zen: { provider: "opencode", secretEnv: "OPENCODE_KEY", slots: 1, billing: "paid", enabled: true },
    });
    const book = new SlotBook(creds, {});
    const reads = new Map([["go", { at: NOW - 60_000, http: 401, code: "api_key_expired", classification: "auth-failed" as const, since: NOW - 6 * 24 * H }]]);
    const statuses = credentialStatuses({ credentials: creds, book, gate: credentialGate(creds, [], [], NOW), runs: [], env: { OPENCODE_KEY: "x" }, reads });
    expect(statuses.map((s) => [s.id, s.health?.state, s.health?.since ?? null])).toEqual([
      ["go", "auth-failed", NOW - 6 * 24 * H],
      ["go-free", "auth-failed", NOW - 6 * 24 * H],
      ["zen", "ok", null],
    ]);
    expect(statuses[0]!.fix).toEqual({ kind: "replace-secret", secretEnv: "OPENCODE_KEY", text: "a new key in OPENCODE_KEY" });
    // A spent plan is the paid side's alone: the free side bills no plan.
    const spent = new Map([["go", { at: NOW - 60_000, http: 200, classification: "spent" as const }]]);
    const s2 = credentialStatuses({ credentials: creds, book, gate: credentialGate(creds, [], [], NOW), runs: [], env: { OPENCODE_KEY: "x" }, reads: spent });
    expect(s2.map((s) => [s.id, s.health?.state])).toEqual([["go", "quota-spent"], ["go-free", "ok"], ["zen", "ok"]]);
  });
});

describe("a secret the config store holds", () => {
  test("reads as set, wins over the chart's modelKeys, and one that does not open reads as missing with why", () => {
    const creds = parseCredentials({
      or: { provider: "openrouter", secretEnv: "OPENROUTER_KEY", slots: 1, billing: "paid", enabled: true },
      or2: { provider: "openrouter", secretEnv: "OPENROUTER_KEY_2", slots: 1, billing: "free", enabled: true },
    });
    const book = new SlotBook(creds, {});
    const gate = credentialGate(creds, [], [], NOW);
    const secrets = {
      env: { OPENROUTER_KEY: "sk-or-STORED-NEVER-PRINTED" },
      stored: new Set(["OPENROUTER_KEY", "OPENROUTER_KEY_2"]),
      unreadable: new Map([["OPENROUTER_KEY_2", "OPENROUTER_KEY_2: sealed under another store key (aaaa; this one is bbbb)"]]),
      updatedAt: new Map([["OPENROUTER_KEY", NOW - H]]),
    };
    // A run paused auth-failed before the key was replaced: that was the old key.
    const runs = [fact({ credential: "or", live: false, pause: { reason: "auth-failed", at: NOW - 2 * H, count: 1, episodeElapsedMs: null } })];
    const statuses = credentialStatuses({ credentials: creds, book, gate, runs, env: { OPENROUTER_KEY_2: "from-sops" }, secrets });
    expect(statuses.map((s) => [s.id, s.secretSet, s.stored ?? false, s.health?.state])).toEqual([
      ["or", true, true, "ok"],
      ["or2", false, true, "secret-missing"],
    ]);
    expect(statuses[1]!.health?.reason).toContain("another store key");
    expect(statuses[1]!.fix?.kind).toBe("replace-secret");
    expect(JSON.stringify(statuses)).not.toContain("NEVER-PRINTED");
    expect(formatCredentialStatus(statuses, {}, NOW).join("\n")).not.toContain("NEVER-PRINTED");
    // Without the replacement, the same pause still indicts it.
    const old = credentialStatuses({ credentials: creds, book, gate, runs, env: { OPENROUTER_KEY: "from-sops" } });
    expect(old[0]!.health?.state).toBe("auth-failed");
  });
});

describe("the seeded example", () => {
  test("infra/fleet.example.json parses and schedules nothing: every credential it carries is disabled", () => {
    const doc = JSON.parse(readFileSync(resolve(import.meta.dir, "fleet.example.json"), "utf8")) as unknown;
    const cfg = parseFleet(doc, { env: { WRATHBENCH_POOL_SIZE: "2" } });
    expect(cfg.accounts.pool).toEqual(["POOL01", "POOL02"]);
    expect(cfg.credentials.length).toBeGreaterThan(0);
    expect(cfg.credentials.every((c) => !c.enabled)).toBe(true);
    const plan = planOf(cfg, { now: NOW, stamp: STAMP });
    expect(plan.pinned).toEqual([]);
    expect(plan.queue.assign).toEqual([]);
    expect(plan.picks).toEqual([]);
    expect(plan.holds.length).toBeGreaterThan(0);
  });
});

describe("OpenCode Go", () => {
  const config = parseFleet(
    {
      accounts: { pool: ["RUNNER", "RUNNER2"] },
      credentials: {
        "go-paid": { provider: "opencode-go", secretEnv: "OPENCODE_KEY", slots: 1, budget: { kind: "usage" }, billing: "paid", enabled: true },
        "go-free": { provider: "opencode-go", secretEnv: "OPENCODE_KEY", slots: 1, billing: "free", enabled: true },
      },
      roster: {
        gopaid: { tier: "t1", model: "vendor/go-paid", apiBase: "https://opencode.ai/zen/go/v1", billing: "paid" },
        gofree: { tier: "t1", model: "vendor/go-free", apiBase: "https://opencode.ai/zen/go/v1", billing: "free" },
      },
    },
    { env: {} },
  );
  const okBody = (percent: number): Record<string, unknown> => ({
    rolling: { status: "ok", percent, resetsAt: new Date(NOW + 2 * H).toISOString() },
    weekly: { status: "ok", percent: 10, resetsAt: new Date(NOW + 40 * H).toISOString() },
  });
  const fetchOf = (bodies: unknown[]): GoFetch & { urls: string[]; auth: string[] } => {
    const urls: string[] = [];
    const auth: string[] = [];
    const f = (async (url: string, init: { headers: Record<string, string> }) => {
      urls.push(url);
      auth.push(init.headers["Authorization"] ?? "");
      const b = bodies[Math.min(urls.length - 1, bodies.length - 1)];
      return { ok: true, status: 200, json: () => Promise.resolve(b) };
    }) as unknown as GoFetch & { urls: string[]; auth: string[] };
    f.urls = urls;
    f.auth = auth;
    return f;
  };

  test("the supervisor reads each Go credential with a usage budget, at most once a minute; a $0 Go model's free credential is never held", async () => {
    let now = NOW;
    const said: string[] = [];
    const f = fetchOf([okBody(88)]);
    const go = new FleetGoUsage({ env: { OPENCODE_KEY: "fake-go-key" }, fetch: f, now: () => now, say: (l) => said.push(l) });
    await go.refresh(config.credentials, config.roster);
    await go.refresh(config.credentials, config.roster);
    expect(f.urls).toEqual(["https://opencode.ai/inference/go/v1/usage"]);
    expect(f.auth).toEqual(["Bearer fake-go-key"]);
    const { on, held } = picks(config, [], { usage: go.observations(), now });
    expect(on).toEqual({ gofree: "go-free" });
    expect(held["gopaid"]).toContain("credential go-paid: at or over its scored usage threshold");
    now += 60_000;
    await go.refresh(config.credentials, config.roster);
    expect(f.urls).toHaveLength(2);
    expect(said.join("\n")).not.toContain("fake-go-key");
  });

  test("the key is read each refresh from where it is passed, and a key set or rotated since gets a fresh poller", async () => {
    const f = fetchOf([okBody(10)]);
    const said: string[] = [];
    let now = NOW;
    const go = new FleetGoUsage({ env: {}, fetch: f, now: () => now, say: (l) => said.push(l) });
    await go.refresh(config.credentials, config.roster);
    expect(f.auth).toEqual([]);
    // Stored since: the supervisor hands the store's secrets over its environment.
    await go.refresh(config.credentials, config.roster, { OPENCODE_KEY: "stored-key-1" });
    expect(f.auth).toEqual(["Bearer stored-key-1"]);
    // Rotated inside the minute: the new key is read now, not after a restart.
    await go.refresh(config.credentials, config.roster, { OPENCODE_KEY: "stored-key-2" });
    expect(f.auth).toEqual(["Bearer stored-key-1", "Bearer stored-key-2"]);
    now += 10_000;
    await go.refresh(config.credentials, config.roster, { OPENCODE_KEY: "stored-key-2" });
    expect(f.auth).toHaveLength(2);
    expect(said.join("\n")).not.toContain("stored-key");
  });

  test("an unknown shape or a missing key is no observation, said once, and holds nothing", async () => {
    const said: string[] = [];
    const odd = new FleetGoUsage({ env: { OPENCODE_KEY: "fake-go-key" }, fetch: fetchOf([{ something: "else" }]), now: () => NOW, say: (l) => said.push(l) });
    await odd.refresh(config.credentials, config.roster);
    expect(odd.observations()).toEqual([]);
    expect(said).toHaveLength(1);
    const nokey = new FleetGoUsage({ env: {}, fetch: fetchOf([okBody(99)]), now: () => NOW, say: (l) => said.push(l) });
    await nokey.refresh(config.credentials, config.roster);
    await nokey.refresh(config.credentials, config.roster);
    expect(nokey.observations()).toEqual([]);
    expect(said).toHaveLength(2);
    expect(said[1]).toContain("OPENCODE_KEY is not set");
  });

  /** A fetch that refuses with `status` (and an error code) every time. */
  const refusing = (status: number, code?: string): GoFetch =>
    (async () => ({ ok: false, status, json: () => Promise.resolve(code !== undefined ? { error: { code } } : {}) })) as unknown as GoFetch;
  const gateAfter = async (go: FleetGoUsage, runs: RunFact[] = []) => {
    await go.refresh(config.credentials, config.roster);
    go.noteOverages(runs);
    return credentialGate(config.credentials, go.observations(), [], NOW, go.readHolds(config.credentials));
  };
  /** What the tick reads off `go` once it has refreshed. */
  const inputsOf = (go: FleetGoUsage): GateInputs => ({ usage: go.observations(), readHolds: go.readHolds(config.credentials) });

  test("a refused key (401) holds every Go credential naming it, free side included, said once with its code", async () => {
    const said: string[] = [];
    const go = new FleetGoUsage({ env: { OPENCODE_KEY: "fake-go-key" }, fetch: refusing(401, "api_key_expired"), now: () => NOW, say: (l) => said.push(l) });
    const gate = await gateAfter(go);
    const { on, held } = picks(config, [], inputsOf(go));
    expect(on).toEqual({});
    expect(held["gopaid"]).toBe("credential go-paid: its key was refused (auth-failed) — held until a usage read succeeds");
    expect(held["gofree"]).toBe("credential go-free: its key was refused (auth-failed) — held until a usage read succeeds");
    expect(gate.holdOf("go-free", "freeplay")).toContain("auth-failed");
    // One hold path: the structured reason carries the read's code, and the status says why.
    expect(gate.holdReasonOf("go-paid", "e90")).toEqual({ code: "auth-failed", until: null, text: gate.holdOf("go-paid", "e90")! });
    const [paid] = credentialStatuses({ credentials: config.credentials, book: new SlotBook(config.credentials, {}), gate, runs: [], env: { OPENCODE_KEY: "fake-go-key" }, reads: go.lastReads() });
    expect(paid!.held.scored).toContain("its key was refused");
    expect(paid!.holds?.scored?.code).toBe("auth-failed");
    expect(paid!.health?.state).toBe("auth-failed");
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("HTTP 401 api_key_expired");
    expect(said.join("\n")).not.toContain("fake-go-key");
    expect(go.readHolds(config.credentials).size).toBe(2);
  });

  test("a key that may not read usage (403) holds only the credential read; an unread endpoint (5xx, timeout) holds nothing", async () => {
    const fgo = new FleetGoUsage({ env: { OPENCODE_KEY: "fake-go-key" }, fetch: refusing(403), now: () => NOW });
    await gateAfter(fgo);
    const a = picks(config, [], inputsOf(fgo));
    expect(a.on).toEqual({ gofree: "go-free" });
    expect(a.held["gopaid"]).toContain("no-access");
    for (const fetch of [refusing(502), (async () => Promise.reject(new DOMException("t", "TimeoutError"))) as unknown as GoFetch]) {
      const go = new FleetGoUsage({ env: { OPENCODE_KEY: "fake-go-key" }, fetch, now: () => NOW });
      await gateAfter(go);
      const b = picks(config, [], inputsOf(go));
      expect(b.on).toEqual({ gopaid: "go-paid", gofree: "go-free" });
      expect(go.readHolds(config.credentials).size).toBe(0);
    }
  });

  test("a balance charge a run recorded holds that credential as overage until a later read shows room", async () => {
    let now = NOW;
    const go = new FleetGoUsage({ env: { OPENCODE_KEY: "fake-go-key" }, fetch: fetchOf([okBody(20)]), now: () => now });
    const billed = fact({ runId: "fleet-go-1", credential: "go-paid", credentialOverageAt: NOW + 1_000 });
    const gate = await gateAfter(go, [billed]);
    expect(picks(config, [], inputsOf(go)).held["gopaid"]).toBe("credential go-paid: billed past its allowance (overage) — held until its usage shows room");
    const [paid] = credentialStatuses({ credentials: config.credentials, book: new SlotBook(config.credentials, {}), gate, runs: [], env: { OPENCODE_KEY: "fake-go-key" }, reads: go.lastReads() });
    expect(paid!.holds?.scored?.code).toBe("overage");
    expect(paid!.health?.state).toBe("overage");
    expect(gate.holdOf("go-free", "freeplay")).toBeUndefined();
    // Off disk: the run's meta.json carries the charge as the loop recorded it.
    const dir = tempDir("wrathbench-go-overage-");
    const t = new Trajectory(join(dir, "fleet-go-1"));
    t.writeMeta({ runId: "fleet-go-1", harnessVersion: "t", startedAt: NOW - H, config: loadRunConfig({ runId: "fleet-go-1", driver: "openai", model: "m", episode: "e90", account: "POOL01", credential: "go-paid" }), comparability: { episode: "e90" } as unknown as RunMeta["comparability"] });
    t.recordCredentialOverage("go-paid", NOW + 1_000, { turn: 3 });
    t.close();
    expect(readRunFact(dir, "fleet-go-1", NOW)!.credentialOverageAt).toBe(NOW + 1_000);
    now += 2 * 60_000;
    const later = await gateAfter(go, [billed]);
    expect(later.holdOf("go-paid", "e90")).toBeUndefined();
  });

  test("the supervisor's readings reach the roster and --status through the sidecar beside the runs", () => {
    const runs = tempDir("wrathbench-credential-usage-");
    mkdirSync(join(runs, "fleet-a"), { recursive: true });
    writeFileSync(join(runs, "fleet-a", "meta.json"), JSON.stringify({ runId: "fleet-a", subscriptionUsage: reading("chatgpt-1", 40) }));
    mkdirSync(join(runs, "fleet-b"), { recursive: true });
    writeFileSync(join(runs, "fleet-b", "meta.json"), "{torn");
    writeCredentialUsageSidecar(runs, [reading("go-paid", 70)]);
    expect(readCredentialUsage(runs).map((u) => u.credential).sort()).toEqual(["chatgpt-1", "go-paid"]);
    expect(CREDENTIAL_USAGE_SIDECAR).toBe("fleet-credential-usage.json");
  });

  /** The same two Go credentials, the paid side on a runs budget. */
  const onRuns = parseFleet(
    {
      accounts: { pool: ["RUNNER", "RUNNER2"] },
      credentials: {
        "go-paid": { provider: "opencode-go", secretEnv: "OPENCODE_KEY", slots: 1, budget: { kind: "runs", perDay: 5 }, billing: "paid", enabled: true },
        "go-free": { provider: "opencode-go", secretEnv: "OPENCODE_KEY", slots: 1, billing: "free", enabled: true },
      },
      roster: {
        gopaid: { tier: "t1", model: "vendor/go-paid", apiBase: "https://opencode.ai/zen/go/v1", billing: "paid" },
        gofree: { tier: "t1", model: "vendor/go-free", apiBase: "https://opencode.ai/zen/go/v1", billing: "free" },
      },
    },
    { env: {} },
  );

  test("a runs-budget Go credential is read too: a spent window holds it, a high one does not, and the free side stays open", async () => {
    const f = fetchOf([okBody(88), { ...okBody(40), rolling: { status: "rate-limited", percent: 97, resetsAt: new Date(NOW + 2 * H).toISOString() } }]);
    let now = NOW;
    const go = new FleetGoUsage({ env: { OPENCODE_KEY: "fake-go-key" }, fetch: f, now: () => now });
    await go.refresh(onRuns.credentials, onRuns.roster);
    expect(f.urls).toEqual(["https://opencode.ai/inference/go/v1/usage"]);
    // 88% is under a runs budget's only usage line, a spent window.
    expect(picks(onRuns, [], { usage: go.observations(), readHolds: go.readHolds(onRuns.credentials), now }).on).toEqual({ gopaid: "go-paid", gofree: "go-free" });
    now += 60_000;
    await go.refresh(onRuns.credentials, onRuns.roster);
    const gate = credentialGate(onRuns.credentials, go.observations(), [], now, go.readHolds(onRuns.credentials));
    expect(gate.holdReasonOf("go-paid", "e90")?.code).toBe("usage-spent");
    expect(gate.holdReasonOf("go-paid", "freeplay")?.code).toBe("usage-spent");
    expect(picks(onRuns, [], { usage: go.observations(), readHolds: go.readHolds(onRuns.credentials), now }).on).toEqual({ gofree: "go-free" });
  });

  test("--status and the dry run hold by the reads the supervisor published, as its tick does, never by a borrowed one", async () => {
    const said: string[] = [];
    const go = new FleetGoUsage({ env: { OPENCODE_KEY: "fake-go-key" }, fetch: refusing(403), now: () => NOW, say: (l) => said.push(l) });
    const live = await gateAfter(go);
    // What the supervisor publishes: the free side's status carries the paid side's no-access, borrowed.
    const published = credentialStatuses({ credentials: config.credentials, book: new SlotBook(config.credentials, {}), gate: live, runs: [], env: { OPENCODE_KEY: "fake-go-key" }, reads: go.lastReads() });
    expect(published.find((s) => s.id === "go-free")!.lastRead?.classification).toBe("no-access");
    expect([...publishedReads(config.credentials, published).keys()]).toEqual(["go-paid"]);
    const runsDir = tempDir("wrathbench-reader-gate-");
    const { usage, readHolds, reads } = readerCredentialReads(config.credentials, published, runsDir);
    const gate = credentialGate(config.credentials, usage, [], NOW, readHolds);
    for (const id of ["go-paid", "go-free"]) {
      for (const ep of ["e90", "freeplay"]) expect(gate.holdReasonOf(id, ep)).toEqual(live.holdReasonOf(id, ep));
    }
    expect(gate.holdReasonOf("go-paid", "e90")?.code).toBe("no-access");
    expect(gate.holdOf("go-free", "freeplay")).toBeUndefined();
    const local = localCredentialStatuses(config, gate, [], [], reads);
    expect(local.find((s) => s.id === "go-paid")!.lastRead?.classification).toBe("no-access");
    expect(local.find((s) => s.id === "go-paid")!.holds?.scored?.code).toBe("no-access");
    // Without the published reads (no state file, or one from before them) nothing is held by a read.
    expect(readerCredentialReads(config.credentials, undefined, runsDir).readHolds.size).toBe(0);
    expect(readerCredentialReads(config.credentials, [{ id: "go-paid" }], runsDir).readHolds.size).toBe(0);
    // A paid side switched off after its key was refused: its stale refusal holds nothing, on the tick or the reader.
    const off = config.credentials.map((c) => (c.id === "go-paid" ? { ...c, enabled: false } : c));
    const refused = [{ id: "go-paid", lastRead: { at: NOW, http: 401, classification: "auth-failed" as const, since: NOW } }];
    expect(readHoldsOf(off, new Map([["go-paid", refused[0]!.lastRead]])).size).toBe(0);
    expect(readerCredentialReads(off, refused, runsDir).readHolds.size).toBe(0);
  });

  test("a credential no longer read keeps no poller: switched off, its stale refusal stops holding its siblings; switched on, it is read afresh", async () => {
    let calls = 0;
    let status = 401;
    const fetch = (async () => {
      calls++;
      return status === 200 ? { ok: true, status, json: () => Promise.resolve(okBody(10)) } : { ok: false, status, json: () => Promise.resolve({ error: { code: "api_key_expired" } }) };
    }) as unknown as GoFetch;
    const go = new FleetGoUsage({ env: { OPENCODE_KEY: "fake-go-key" }, fetch, now: () => NOW });
    await go.refresh(config.credentials, config.roster);
    expect([...go.readHolds(config.credentials).keys()].sort()).toEqual(["go-free", "go-paid"]);
    const off = config.credentials.map((c) => (c.id === "go-paid" ? { ...c, enabled: false } : c));
    await go.refresh(off, config.roster);
    expect(go.readHolds(off).size).toBe(0);
    expect(go.lastReads().size).toBe(0);
    expect(go.observations()).toEqual([]);
    expect(calls).toBe(1);
    // Back on: a fresh poller reads at once rather than waiting out the old one's minute.
    status = 200;
    await go.refresh(config.credentials, config.roster);
    expect(calls).toBe(2);
    expect(go.readHolds(config.credentials).size).toBe(0);
    // Its key unset: no poller either, so a refusal read before holds nothing.
    status = 401;
    const fresh = new FleetGoUsage({ env: { OPENCODE_KEY: "fake-go-key" }, fetch, now: () => NOW });
    await fresh.refresh(config.credentials, config.roster);
    expect(fresh.readHolds(config.credentials).size).toBe(2);
    await fresh.refresh(config.credentials, config.roster, {});
    expect(fresh.readHolds(config.credentials).size).toBe(0);
  });
});

describe("the roster's pre-launch check (awaitUsageBudget)", () => {
  const spec = { model: "gpt-5.5", runId: "fleet-cx-e90-gpt-5-5-20300101-r2", episode: "e90", placedOn: { id: "chatgpt-1", env: "CODEX_HOME", usageMaxPct: { scored: 80, freeplay: 80 } } };
  const runsWith = (used: number | null, resetsAt: number): string => {
    const runs = tempDir("wrathbench-roster-budget-");
    if (used !== null) {
      mkdirSync(join(runs, "fleet-a"), { recursive: true });
      writeFileSync(
        join(runs, "fleet-a", "meta.json"),
        JSON.stringify({ subscriptionUsage: { credential: "chatgpt-1", observedAt: NOW - 60_000, windows: [{ usedPercent: used, windowMinutes: 300, resetsAt }] } }),
      );
    }
    return runs;
  };

  test("a held launch waits, quietly, and goes once the window resets", async () => {
    let clock = NOW;
    const waits: number[] = [];
    const said: string[] = [];
    const recorded: string[] = [];
    const go = await awaitUsageBudget(spec, undefined, {
      runsDir: runsWith(92, NOW + 150_000),
      env: {},
      now: () => clock,
      wait: (ms) => {
        waits.push(ms);
        clock += ms;
        return Promise.resolve();
      },
      stopped: () => false,
      say: (l) => said.push(l),
      record: (e) => recorded.push(e.outcome),
    });
    expect(go).toBe(true);
    expect(waits).toEqual([60_000, 60_000, 30_000]);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(`hold gpt-5.5 (${spec.runId}): credential chatgpt-1: at or over its scored usage threshold`);
    expect(recorded).toEqual(["skipped"]);
  });

  test("a credential with no reading launches at once; a spec on none is never asked; a stop while held launches nothing", async () => {
    const waited: number[] = [];
    const deps = { env: {}, now: () => NOW, wait: (ms: number) => (waited.push(ms), Promise.resolve()), say: () => {}, record: () => {} };
    expect(await awaitUsageBudget(spec, undefined, { ...deps, runsDir: runsWith(null, 0), stopped: () => false })).toBe(true);
    expect(waited).toEqual([]);
    const { placedOn: _p, ...bare } = spec;
    expect(await awaitUsageBudget({ ...bare, placedOn: undefined }, undefined, { ...deps, runsDir: runsWith(99, NOW + H), stopped: () => false })).toBe(true);
    expect(await awaitUsageBudget(spec, undefined, { ...deps, runsDir: runsWith(99, NOW + H), stopped: () => true })).toBe(false);
  });
});

describe("placeRef", () => {
  test("never mutates the book; a scripted run needs no credential and counts only its driver", () => {
    const cfg = fleet();
    const book = new SlotBook(cfg.credentials, { stub: 1 });
    const r = placeRef({ model: "opus", driver: "claude-code" }, "e90", { credentials: cfg.credentials, book });
    expect(r.ok).toBe(true);
    expect(book.inUse("credential:claude-1")).toBe(0);
    const stub = placeRef({ model: "x", driver: "stub" as never }, "e90", { credentials: cfg.credentials, book });
    expect(stub).toEqual({ ok: true, placement: { credential: null, keys: ["driver:stub"] } });
  });
});
