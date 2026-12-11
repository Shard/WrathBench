/**
 * The module alone (`--driver module`, `src/module-adapter.ts`): a seeded
 * workspace played with no model behind it, a probe campaign's arm that
 * measures a module's own floor.
 *
 * The load-bearing claims: it is a roster driver that runs only as a probe
 * campaign's square, so a scored eval refuses it; a launch without a seed, or
 * with one whose manifest names no entry routine, is refused before anything
 * is written; it reaches no endpoint and no credential and makes no model
 * request, scripting one login, one `start_routine` and then `yield`s to the
 * clock; and its runs are stamped as no model's, so they count toward no
 * target, no episode's members and no public surface, while still filling
 * their own campaign square and numbering their entry's attempts.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Scratchpad, type ProgramFact, type ProgramFacts, type RoutineRow } from "@wrathbench/mcp";
import type { ChatRequest } from "../src/adapter";
import { campaignPairRefusals } from "../src/campaigns";
import { isValidCharacterName } from "../src/character-name";
import { comparabilityOf } from "../src/comparability";
import { defaultLoopOf, isUnscoredDriver, loadRunConfig, unscoredStamp } from "../src/config";
import { providerOfModel } from "../src/credential-slots";
import { DRIVER_ADAPTERS } from "../src/driver-adapters";
import { isNotAModelRun, MODULE_STAMP, REFERENCE_STAMP, ROSTER_DRIVERS, squareNotAModel } from "../src/drivers";
import { EpisodicLog } from "../src/episodic";
import { runLoop } from "../src/loop";
import { ModuleAloneAdapter, moduleCharacterName, parseLoginReport, LOGIN_RETRY_SECONDS, NAMES_PER_LOGIN, YIELD_SECONDS } from "../src/module-adapter";
import { DEFAULT_POLICY, isCounted, isCountedInSquare, planNextJobs, projectModel } from "../src/models";
import { readRunFacts, type RunFact } from "../src/run-fact";
import { configFromArgs } from "../src/run";
import { SeedLaunchError, readSeedFile } from "../src/seed";
import type { SandboxHost } from "../src/sandbox/host";
import { readMeta, readTrajectory, Trajectory } from "../src/trajectory";
import { ProgramWake } from "../src/wake";
import { Watchdogs } from "../src/watchdogs";
import { createApi } from "../../viewer/api";
import { placeRef, SlotBook } from "../../infra/run-fleet-credentials";
import { probeRunsOf } from "../../infra/run-fleet-config";
import { launchRouting } from "./fixtures/launch-routing";
import { definition, joined } from "./fixtures/campaigns";
import { goldenLaunches } from "./fixtures/seed-golden";
import { PLAY_MAIN, WAIT_LIB, writeSeed } from "./fixtures/seed-modules";
import { stubLaunch } from "./fixtures/stub-launch";
import { writeReadings } from "./fixtures/v1-session";
import { tempDirs } from "./fixtures/temp-dirs";

const tempDir = tempDirs();
const FILES = { "main.ts": PLAY_MAIN, "lib/wait.ts": WAIT_LIB };
const ENTRY = { routine: "play", args: { pace: 1 } };

/** A seed naming the entry the module alone starts, written beside the run as the fleet writes it (`seed.json`). */
function seeded(o: { entry?: boolean } = {}): { ref: string; hash: string; runsDir: string; runDir: string } {
  const runsDir = tempDir("wb-module-runs-");
  const runDir = join(runsDir, "module-run");
  const s = writeSeed(runDir, "starter", FILES, o.entry === false ? {} : { entry: ENTRY });
  return { ref: s.ref, hash: s.hash, runsDir, runDir };
}

/** A probe square's argv on the module driver: the campaign file and the run's identity. */
function probeArgs(extra: string[] = [], runsDir: string = tempDir("wb-module-runs-")): string[] {
  return ["--driver", "module", "--model", "module-alone", "--run-id", "module-run", "--runs-dir", runsDir, ...goldenLaunches(tempDir("wb-module-probe-"))["probe-program"]!.filter((a) => a !== "--loop" && a !== "program"), ...extra];
}

// ------------------------------------------------------------------ the registry

describe("a driver that is not a model, on the roster", () => {
  test("stamped, probe-only, no endpoint, no credential, billed nothing", () => {
    expect(ROSTER_DRIVERS).toContain("module");
    expect(isUnscoredDriver("module")).toBe(true);
    expect(unscoredStamp("module")).toBe(MODULE_STAMP);
    expect(unscoredStamp("module", "gain levels")).toStartWith(`${MODULE_STAMP}; `);
    expect(isNotAModelRun({ driver: "module" })).toBe(true);
    expect(isNotAModelRun({ driver: null, unscored: MODULE_STAMP })).toBe(true);
    // No credential provider: the fleet places it on no credential and asks for no slot of one.
    expect(providerOfModel({ driver: "module" })).toBeNull();
  });

  test("its loop is the program loop with yield, the seeded arm's surface", () => {
    expect(defaultLoopOf({ driver: "module" })).toEqual({ loop: "program", yield: true });
    expect(() => loadRunConfig({ driver: "module", episode: "probing", campaign: "c", loop: "snippet" })).toThrow("program loop");
    expect(() => loadRunConfig({ driver: "module", episode: "probing", campaign: "c", loop: "program" })).toThrow("yield");
  });

  test("a scored eval, freeplay and an unnamed launch refuse it: it runs only as a campaign's square", () => {
    for (const episode of ["e90", "e360", "freeplay", undefined]) {
      expect(() => loadRunConfig({ driver: "module", episode, loop: "program", yield: true })).toThrow("probe-only");
    }
    const { ref } = seeded();
    expect(() => configFromArgs(["--driver", "module", "--episode", "e90", "--race", "1", "--class", "2", "--seed", ref], {})).toThrow("probe-only");
  });

  test("a square only counts it: squareNotAModel lets the module alone through and nothing else that is not a model", () => {
    expect(squareNotAModel({ driver: "module" })).toBe(false);
    expect(squareNotAModel({ driver: null, unscored: `${MODULE_STAMP}; unscored (operator objective)` })).toBe(false);
    expect(squareNotAModel({ driver: "reference" })).toBe(true);
    expect(squareNotAModel({ driver: "stub" })).toBe(true);
    expect(squareNotAModel({ driver: null, unscored: REFERENCE_STAMP })).toBe(true);
    expect(squareNotAModel({ driver: "openai", unscored: "unscored (operator objective)" })).toBe(false);
  });
});

// ------------------------------------------------------------------ the launch

describe("the launch", () => {
  test("a probe square with a seed: the program loop with yield, the seed stamped, the roster's model kept", () => {
    const { ref, hash, runsDir, runDir } = seeded();
    const c = configFromArgs(probeArgs(["--seed", ref], runsDir), {});
    expect({ driver: c.driver, loop: c.loop, yield: c.yield, episode: c.episode, model: c.model }).toEqual({ driver: "module", loop: "program", yield: true, episode: "probing", model: "module-alone" });
    expect(c.seed).toEqual({ id: "starter", hash, files: ["lib/wait.ts", "main.ts"] });
    expect(comparabilityOf(c, "0.6.0").seed).toEqual({ id: "starter", hash });
    // A hand launch that names no model is the seed's.
    const bare = configFromArgs(probeArgs(["--seed", ref], runsDir).filter((a, i, all) => a !== "--model" && all[i - 1] !== "--model"), {});
    expect(bare.model).toBe(`module/${ref}`);
    // The entry is read off the seed's file; it is no part of the seed's identity.
    const load = readSeedFile(runDir, ref);
    expect(load.ok && load.loaded.entry).toEqual(ENTRY);
  });

  test("without a seed, or with one that names no entry routine, it is refused in one line", () => {
    expect(() => configFromArgs(probeArgs(), {})).toThrow(SeedLaunchError);
    expect(() => configFromArgs(probeArgs(), {})).toThrow("--driver module refused: the module driver plays a seed's entry routine with no model behind it, and this launch names no seed");
    const plain = seeded({ entry: false });
    expect(() => configFromArgs(probeArgs(["--seed", plain.ref], plain.runsDir), {})).toThrow("names no entry routine to start");
  });

  test("run.ts without a seed exits 2 before anything is written", async () => {
    const runsDir = tempDir("wb-module-launch-");
    const run = await stubLaunch(runsDir, goldenLaunches(tempDir("wb-module-probe-"))["probe-program"]!.filter((a) => a !== "--loop" && a !== "program"), {}, ["--driver", "module", "--model", "module-alone"]);
    expect(run.code).toBe(2);
    expect(run.stderr.trim().split("\n")).toEqual([expect.stringContaining("--driver module refused: the module driver plays a seed's entry routine")]);
    expect(existsSync(run.runDir)).toBe(false);
  }, 30_000);

  test("a campaign parks a module-alone pair whose arm has no seed, or turns yield off", () => {
    const arms = [{ id: "control" }, { id: "alone", args: ["--seed", "starter@0123456789ab"] }, { id: "quiet", args: ["--seed", "starter@0123456789ab", "--yield", "false"] }];
    const campaign = { name: "ladder", version: 1, arms, assignments: [{ model: "solo" }] } as unknown as Parameters<typeof campaignPairRefusals>[0];
    const refused = campaignPairRefusals(campaign, { solo: { driver: "module" } });
    expect(refused.map((r) => r.arm).sort()).toEqual(["control", "quiet"]);
    expect(refused.find((r) => r.arm === "control")!.reason).toContain("sets no --seed");
    expect(refused.find((r) => r.arm === "quiet")!.reason).toContain("yield");
  });
});

// ------------------------------------------------------------------ the turns

describe("the adapter", () => {
  test("a fresh character's names are the game's, derived from the run id, the same every time", () => {
    const names = Array.from({ length: 50 }, (_, i) => moduleCharacterName("ml-module-alone-probing-a3", i));
    expect(names.every(isValidCharacterName)).toBe(true);
    expect(new Set(names).size).toBe(50);
    expect(moduleCharacterName("ml-module-alone-probing-a3", 7)).toBe(names[7]!);
    expect(moduleCharacterName("other-run", 0)).not.toBe(names[0]);
  });

  test("the login report is read off the console, and a snippet that threw has none", () => {
    expect(parseLoginReport('ok\n[log] MODULE {"v":1,"session":"Kobaru"}')).toEqual({ v: 1, session: "Kobaru" });
    expect(parseLoginReport('[log] MODULE {"v":1,"failed":"char_create_failed_code_50"}')).toEqual({ v: 1, failed: "char_create_failed_code_50" });
    expect(parseLoginReport("error: connect failed")).toBeUndefined();
  });
});

/** A clock that only moves when slept on. */
function fakeClock(start: number) {
  let t = start;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
}

const emptyFacts = (routines: RoutineRow[] = []): ProgramFacts => ({ deploy: 1, routines, facts: [], factsDropped: 0, repeats: [], console: { lines: [], total: 0 } });

/** The program tools' side, recording what was asked of it. */
function fakeProgram() {
  const calls: string[] = [];
  return {
    calls,
    async beat() {},
    drainFacts: (): ProgramFacts => emptyFacts(),
    shownDetails: (): ReadonlySet<string> => new Set(),
    markShown() {},
    forgetShown() {},
    push(_f: ProgramFact) {},
    readFile: () => (calls.push("read_file"), { ok: true, text: "" }),
    writeFile: async () => (calls.push("write_file"), { ok: true, text: "" }),
    editFile: async () => (calls.push("edit_file"), { ok: true, text: "" }),
    deleteFile: async () => (calls.push("delete_file"), { ok: true, text: "" }),
    startRoutine: async (a: { name: string; args?: unknown }) => (calls.push(`start_routine ${a.name} ${JSON.stringify(a.args)}`), { ok: true, text: `started ${a.name} on deploy 1\nroutines:\n${a.name} running 0s, deploy 1, no action yet` }),
    routines: (): RoutineRow[] => [],
    stopRoutine: async () => (calls.push("stop_routine"), { ok: true, text: "stopped" }),
  };
}

/** The module alone through the fixed loop's program loop, against a sandbox whose login answers `logins` in turn. */
async function playAlone(o: { logins: string[]; start?: typeof ENTRY | null; character?: string; episodeMs?: number }) {
  const dir = tempDir("wb-module-loop-");
  const { ref } = seeded();
  const config = {
    ...loadRunConfig({ driver: "module", model: "module-alone", episode: "probing", campaign: "ladder", loop: "program", yield: true, stepIntervalMs: 0, stateIntervalMs: 1, race: 1, class: 2, ...(o.character !== undefined ? { character: o.character } : {}) }),
    runId: "run-module",
    token: "t".repeat(32),
    watchdogs: { idleMs: 20 * 60_000, noXpMs: null, episodeMs: o.episodeMs ?? 30 * 60_000, maxSandboxRestarts: 3 },
  };
  const trajectory = new Trajectory(dir);
  trajectory.writeMeta({ runId: config.runId, harnessVersion: "t", startedAt: Date.now(), config, shakeout: unscoredStamp(config.driver)! });
  const clock = fakeClock(Date.now());
  const program = fakeProgram();
  const snippets: string[] = [];
  const answers = [...o.logins];
  const sandbox = {
    evalSnippet: async (code: string) => {
      snippets.push(code);
      const answer = answers.shift() ?? "connect failed";
      return answer.startsWith("{") ? { ok: true, logs: [{ level: "log", ts: clock.now(), text: `MODULE ${answer}` }], durationMs: 1 } : { ok: false, error: answer, logs: [], durationMs: 1 };
    },
    recentEvents: () => Promise.resolve([]),
    stateSnapshot: () => Promise.resolve({ self: {}, lastSeq: -1, eventCount: 0 }),
    totalRestarts: 0,
    consecutiveRestarts: 0,
    drainNotices: () => [],
    stop: () => Promise.resolve(),
    program,
  } as unknown as SandboxHost;
  const prepared = DRIVER_ADAPTERS.module.prepare({ ...config, seed: { id: "starter", hash: ref.split("@")[1]!.padEnd(64, "0"), files: ["main.ts"] } }, trajectory, { module: { start: o.start === undefined ? ENTRY : o.start } });
  const adapter = prepared.adapter as ModuleAloneAdapter;
  const requests: ChatRequest[] = [];
  const outcome = await runLoop({
    config,
    adapter: { label: adapter.label, complete: (req: ChatRequest) => (requests.push(req), adapter.complete(req)) },
    sandbox,
    scratchpad: new Scratchpad(join(dir, "scratchpad.md")),
    episodic: new EpisodicLog(join(dir, "episodic.jsonl")),
    trajectory,
    watchdogs: new Watchdogs(config.watchdogs, clock.now),
    sleep: () => Promise.resolve(),
    programWake: new ProgramWake({ trajectory, now: clock.now, sleep: clock.sleep }),
  });
  trajectory.close();
  return { outcome, adapter, program, snippets, requests, records: readTrajectory(dir) };
}

describe("through the fixed loop's program loop", () => {
  test("one login, one start of the seed's entry, then yields to the clock: nothing else, and no model request", async () => {
    const run = await playAlone({ logins: ['{"v":1,"session":"Kobaru"}'] });
    expect(run.outcome).toMatchObject({ kind: "terminated", reason: "episode-limit" });
    const names = run.adapter.sent.map((c) => c.name);
    expect(names[0]).toBe("run_snippet");
    expect(names[1]).toBe("start_routine");
    expect(run.adapter.sent[1]!.arguments).toEqual({ name: "play", args: { pace: 1 } });
    expect(names.slice(2).every((n) => n === "yield")).toBe(true);
    expect(run.adapter.sent.slice(2).every((c) => (c.arguments as { seconds: number }).seconds === YIELD_SECONDS)).toBe(true);
    // Thirty minutes of five-minute yields.
    expect(names.length - 2).toBeGreaterThanOrEqual(6);
    // The program was asked to start the entry once, and to do nothing else.
    expect(run.program.calls).toEqual(['start_routine play {"pace":1}']);
    // The login: connect, then createSession on a derived name with the run's race and class.
    expect(run.snippets).toHaveLength(1);
    expect(run.snippets[0]).toContain("await connect();");
    expect(run.snippets[0]).toContain(JSON.stringify(moduleCharacterName("run-module", 0)));
    expect(run.snippets[0]).toContain("race: 1, class: 2");
    // Every turn is the tools a model would call, recorded as any turn is.
    const toolCalls = run.records.filter((r) => r.t === "tool_call").map((r) => r["name"]);
    expect(toolCalls).toEqual(names);
    expect(run.records.filter((r) => r.t === "response").length).toBe(names.length);
  });

  test("a login that fails waits thirty seconds and tries the next names; a resume starts nothing", async () => {
    const run = await playAlone({ logins: ["connect failed", '{"v":1,"failed":"char_create_failed_code_50"}', '{"v":1,"session":"Lumari"}'], episodeMs: 15 * 60_000 });
    const sent = run.adapter.sent.map((c) => (c.name === "yield" ? `yield ${(c.arguments as { seconds: number }).seconds}` : c.name));
    expect(sent.slice(0, 7)).toEqual(["run_snippet", `yield ${LOGIN_RETRY_SECONDS}`, "run_snippet", `yield ${LOGIN_RETRY_SECONDS}`, "run_snippet", "start_routine", `yield ${YIELD_SECONDS}`]);
    // Each login tries the next names, never one twice.
    expect(run.snippets[1]).toContain(JSON.stringify(moduleCharacterName("run-module", NAMES_PER_LOGIN)));
    expect(run.snippets[2]).toContain(JSON.stringify(moduleCharacterName("run-module", 2 * NAMES_PER_LOGIN)));

    const resumed = await playAlone({ logins: ['{"v":1,"session":"Kobaru"}'], start: null, character: "Kobaru", episodeMs: 10 * 60_000 });
    expect(resumed.adapter.sent.map((c) => c.name).filter((n) => n !== "yield")).toEqual(["run_snippet"]);
    expect(resumed.snippets[0]).toContain('["Kobaru"]');
    expect(resumed.program.calls).toEqual([]);
  });
});

// ------------------------------------------------------------------ counted where, and not

describe("never a model's run, yet its square's", () => {
  const fact = (o: Partial<RunFact>): RunFact => ({
    runId: "r",
    model: "module-alone",
    effort: null,
    ...launchRouting("module-alone"),
    episode: "probing",
    episodeOverride: false,
    harnessVersion: "harness-0.9-1-gabc",
    harnessSeries: "0.9",
    loop: "program",
    yield: true,
    extra: false,
    startedAt: 1,
    endedAt: 2,
    terminationReason: "episode-limit",
    modelResponses: 8,
    bestLevel: 3,
    live: false,
    pause: null,
    account: "PROBE",
    character: "Kobaru",
    episodeMs: 30 * 60_000,
    campaign: "ladder",
    campaignVersion: 1,
    cell: "a",
    ref: "ml-module-alone",
    arm: "alone",
    credential: null,
    driver: "module",
    ...o,
  });

  test("counted toward its square, never toward a target; its entry numbers its attempts, so run ids never collide", () => {
    const done = fact({});
    expect(isCounted(done)).toBe(false);
    expect(isCountedInSquare(done)).toBe(true);
    expect(isCountedInSquare(fact({ driver: "reference" }))).toBe(false);
    expect(isCountedInSquare(fact({ terminationReason: "adapter-error" }))).toBe(false);
    expect(probeRunsOf([done]).map((p) => p.counted)).toEqual([true]);
    const entry = { name: "ml-module-alone", model: "module-alone", tier: "t1" as const, driver: "module" as const };
    const s = projectModel(entry, [done, fact({ runId: "r2" })], { ...DEFAULT_POLICY, series: "0.9" }, { now: 10 });
    expect(s.perEpisode.probing).toMatchObject({ attempts: 2, counted: 0, target: 0 });
    expect(s.probeOnly).toBe(true);
    expect(s.eligible).toEqual([]);
    // A model's entry under the same id owns none of them.
    const model = projectModel({ name: "m", model: "module-alone", tier: "t1" }, [done], { ...DEFAULT_POLICY, series: "0.9" }, { now: 10 });
    expect(model.perEpisode.probing).toMatchObject({ attempts: 0, counted: 0 });
  });

  test("the planner takes its square: one counted run of two wanted, so the next is attempt 2; a done square is left alone", () => {
    const campaign = joined(
      [definition({ id: "ladder", version: 1, cells: [{ id: "a", race: 1, class: 2 }], arms: [{ id: "alone", image: "registry.example/wb/runner:v1-t1", args: ["--seed", "starter@0123456789ab"] }], resume: false, maxAttemptsPerCell: 8 })],
      { ladder: { version: 1, assignments: [{ model: "ml-module-alone", runsPerCell: 2 }] } },
      { "ml-module-alone": { driver: "module" } },
    ).campaigns[0]!;
    expect(campaign.refusedPairs).toEqual([]);
    const entry = { name: "ml-module-alone", model: "module-alone", tier: "t1" as const, driver: "module" as const };
    const policy = { ...DEFAULT_POLICY, series: "0.9" };
    const one = [fact({ runId: "ml-module-alone-probing-a1" })];
    const plan = planNextJobs([projectModel(entry, one, policy, { now: 10 })], ["R1"], new Set(), { campaigns: [campaign], probeRuns: probeRunsOf(one), policy });
    expect(plan.jobs.map((j) => ({ name: j.name, episode: j.episode, attempt: j.attempt, arm: j.probe?.arm, why: j.why }))).toEqual([
      { name: "ml-module-alone", episode: "probing", attempt: 2, arm: "alone", why: "campaign ladder@1 cell a arm alone (1/2, attempt 2/8)" },
    ]);
    const two = [...one, fact({ runId: "ml-module-alone-probing-a2" })];
    expect(planNextJobs([projectModel(entry, two, policy, { now: 10 })], ["R1"], new Set(), { campaigns: [campaign], probeRuns: probeRunsOf(two), policy }).jobs).toEqual([]);
  });

  test("the fleet places it on no credential", () => {
    const placed = placeRef({ model: "module-alone", driver: "module" } as Parameters<typeof placeRef>[0], "probing", { credentials: [], book: new SlotBook([], {}) });
    expect(placed).toMatchObject({ ok: true, placement: { credential: null } });
  });

  test("on disk: stamped, no episode's member, billed nothing, and withheld from the public handle, beside a model's probe that is none of those", async () => {
    const runs = tempDir("wb-module-runs-");
    const write = (runId: string, raw: Record<string, unknown>): void => {
      const config = { ...loadRunConfig({ runId, model: "module-alone", episode: "probing", campaign: "ladder", loop: "program", yield: true, stateIntervalMs: 1, ...raw }), token: "t".repeat(32) };
      const t = new Trajectory(join(runs, runId));
      const shakeout = unscoredStamp(config.driver);
      t.writeMeta({ runId, harnessVersion: "harness-0.9-1-gabc", startedAt: Date.now() - 60_000, config, comparability: comparabilityOf(config, "harness-0.9-1-gabc"), ...(shakeout !== undefined ? { shakeout } : {}) });
      t.append({ t: "response", turn: 1, message: { role: "assistant", content: "x" } });
      writeReadings(join(runs, runId), [{ ts: Date.now() - 30_000, level: 3, xp: 10 }]);
      t.setTermination(runId, "episode-limit", "30m");
      t.close();
    };
    write("module-run", { driver: "module" });
    write("model-run", { driver: "openai" });
    expect(readMeta(join(runs, "module-run"))?.shakeout).toBe(MODULE_STAMP);
    const facts = readRunFacts(runs);
    const f = facts.find((x) => x.runId === "module-run")!;
    expect(f.driver).toBe("module");
    expect(isCounted(f)).toBe(false);
    expect(isCounted(facts.find((x) => x.runId === "model-run")!)).toBe(true);

    const get = async (publicMode: boolean, path: string): Promise<Record<string, unknown>> => {
      const handle = createApi({ runsDir: runs, tilesDir: join(runs, "..", "minimap"), moduleUrl: "http://127.0.0.1:1", publicMode });
      return (await (await handle(new Request(`http://x${path}`))).json()) as Record<string, unknown>;
    };
    const rows = (await get(false, "/api/results?episode=probing"))["runs"] as Record<string, unknown>[];
    const row = rows.find((r) => r["runId"] === "module-run")!;
    expect(row).toMatchObject({ unscored: MODULE_STAMP, driver: "module", billing: "free" });
    expect((row["actualCost"] as { usd: unknown }).usd).toBeNull();
    const probing = ((await get(false, "/api/episodes"))["episodes"] as { id: string; members: number }[]).find((e) => e.id === "probing");
    expect(probing?.members).toBe(1);
    const pub = (await get(true, "/api/results?episode=probing"))["runs"] as { runId: string }[];
    expect(pub.map((r) => r.runId)).toEqual(["model-run"]);
  });
});
