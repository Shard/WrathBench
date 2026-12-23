/** Which matches the tick launches: owed ones, both sides at once, after scored attempts and before freeplay, and none once the pool is played out. */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readArenaMatches, type ArenaMatch } from "../runner/src/arena-match";
import { parseCampaignFile } from "../runner/src/campaign-file";
import { match } from "../runner/test/fixtures/arena";
import { countedFact } from "../runner/test/fixtures/counted-fact";
import { arenaJobName, MAX_UNCOUNTED, REPLAY_WAIT_MS } from "./arena-plan";
import { ARENA_BEAT_MS, ARENA_BEAT_STALE_MS, arenaStateFile, beatArenaState, settleInterrupted, writeArenaState } from "./arena-record";
import { fillEntries, planTick } from "./run-fleet-plan";
import { stateJobFacts, type StateJob } from "./run-fleet-state";
import { supervisorFromState } from "./run-fleet-status";
import { matchOfRoster } from "./run-roster";
import { parseFleet, type FleetConfig, type FleetJob } from "./run-fleet-config";
import { planOf, snapshotOf, type TickFixture } from "./fixtures/tick";
import type { RunFact } from "../runner/src/run-fact";

const SIX = ["m1", "m2", "m3", "m4", "m5", "m6"];
const NOW = 1_800_000_000_000;
const WORLDS = { max: 20 } as unknown as NonNullable<TickFixture["worlds"]>;

function fleet(o: { arena?: Record<string, unknown> | null; slots?: number; evalPool?: number; roster?: Record<string, unknown>; worlds?: string } = {}): FleetConfig {
  return parseFleet(
    {
      _notes: ["n"],
      accounts: { pool: ["RUNNER", "RUNNER2"] },
      roster: { ...Object.fromEntries(SIX.map((n) => [n, { tier: "t0", model: `v/${n}:free` }])), ...o.roster },
      credentials: { "or-free": { provider: "openrouter", secretEnv: "OPENROUTER_KEY", slots: o.slots ?? 40, billing: "free", enabled: true } },
      policy: { worlds: o.worlds ?? "evals" },
      ...(o.arena === null ? {} : { arena: o.arena ?? { entrants: SIX } }),
      queue: [],
    },
    { env: { WRATHBENCH_EVAL_POOL_SIZE: String(o.evalPool ?? 99) } },
  );
}
const tick = (cfg: FleetConfig, matches: ArenaMatch[] = [], o: TickFixture = {}) => {
  const plan = planOf(cfg, { now: NOW, arena: { matches, refused: [] }, ...o });
  return { plan, launched: plan.picks.filter((p) => p.job.episode === "arena-five"), held: plan.holds.filter((h) => h.episode === "arena-five") };
};
const counted = (a: string, b: string, id = `${a}-${b}`, over: Partial<ArenaMatch> = {}) => match(id, `v/${a}:free`, `v/${b}:free`, ["a", "a", "a"], over);
const pairs = (names: string[]) => names.flatMap((a, i) => names.slice(i + 1).map((b) => [a, b] as const));
const voided = (id: string, endedAt: number) => counted("m1", "m2", id, { endedAt, void: { reason: "provider-refusal", side: "a", detail: "429" } });

describe("what is owed", () => {
  test("six entrants owe fifteen matches, one a pair, and a pool played out launches nothing", () => {
    expect(tick(fleet()).launched).toHaveLength(15);
    const all = pairs(SIX).map(([a, b]) => counted(a, b));
    expect(all).toHaveLength(15);
    const done = tick(fleet(), all);
    expect(done.launched).toEqual([]);
    expect(done.held).toEqual([]);
    // Nor on the next harness series: only the operator's row owes more.
    expect(tick(fleet(), all.map((m) => ({ ...m, sides: { a: { ...m.sides.a, tuple: { ...m.sides.a.tuple, harnessVersion: "harness-0.9-1-gabcdef0" } }, b: m.sides.b } }))).launched).toEqual([]);
  });

  test("the extra gold round is shared out: every one of six entrants has it in two or three of its five matches", () => {
    const extra = Object.fromEntries(SIX.map((n) => [n, 0]));
    const launched = tick(fleet()).plan.spawns.filter((s) => s.name.startsWith("arena-"));
    expect(launched).toHaveLength(15);
    for (const s of launched) {
      const firsts = s.entries.map((e) => e.campaignFile!.arena!.first!);
      expect(firsts[0]).toBe(firsts[1]!);
      extra[s.entries[firsts[0] === "a" ? 0 : 1]!.ref!]! += 1;
    }
    expect(Object.values(extra).toSorted()).toEqual([2, 2, 2, 3, 3, 3]);
    // The second set is the first turned round, sides and entry both, so every pair's extra gold goes to the other.
    const again = tick(fleet({ arena: { entrants: SIX, matchesPerPair: 2 } }), pairs(SIX).map(([a, b]) => counted(a, b))).plan.spawns.filter((s) => s.name.startsWith("arena-"));
    const goldOf = (spawns: typeof launched) => spawns.map((s) => [s.entries.map((e) => e.ref!).toSorted().join(), s.entries[s.entries[0]!.campaignFile!.arena!.first === "a" ? 0 : 1]!.ref!] as const).toSorted();
    const [one, two] = [goldOf(launched), goldOf(again)];
    expect(two.map(([pair]) => pair)).toEqual(one.map(([pair]) => pair));
    for (const [i, [pair, gold]] of one.entries()) expect([gold, two[i]![1]].toSorted().join()).toBe(pair);
  });

  test("a pair's matches alternate which entrant is side a, and a replay keeps its void one's sides", () => {
    const cfg = fleet({ arena: { entrants: ["m1", "m2"], matchesPerPair: 3 } });
    const next = (matches: ArenaMatch[]) => {
      const t = tick(cfg, matches);
      expect(t.launched).toHaveLength(1);
      const { name } = t.launched[0]!.job;
      const entries = fillEntries(t.plan.spawns.find((s) => s.name === name)!, "20300314");
      expect(entries.map((e) => e.campaignFile!.arena!.first)).toEqual(["b", "b"]);
      return [name, entries.map((e) => e.ref), entries.map((e) => e.runId)];
    };
    const AB = ["arena-m1-vs-m2", ["m1", "m2"], ["fleet-arena-m1-vs-m2-20300314-side-a", "fleet-arena-m1-vs-m2-20300314-side-b"]];
    const BA = ["arena-m2-vs-m1", ["m2", "m1"], ["fleet-arena-m2-vs-m1-20300314-side-a", "fleet-arena-m2-vs-m1-20300314-side-b"]];
    const [one, two] = [counted("m1", "m2", "one"), counted("m2", "m1", "two")];
    const lost = (m: ArenaMatch) => ({ ...m, id: `${m.id}-lost`, void: { reason: "provider-refusal" as const, side: null, detail: null } });
    expect(next([])).toEqual(AB);
    expect(next([lost(one)])).toEqual(AB);
    expect(next([one])).toEqual(BA);
    expect(next([one, lost(two)])).toEqual(BA);
    expect(next([one, two])).toEqual(AB);
    // Whichever way round a recorded match was, it counts, and the next turns it.
    expect(next([two])).toEqual(AB);
    expect(tick(cfg, [two, one, { ...two, id: "three" }]).launched).toEqual([]);
  });

  test("a match turned round holds its pair while it plays, and its failures count against the pair", () => {
    const cfg = fleet({ arena: { entrants: ["m1", "m2"], matchesPerPair: 2 } });
    const one = counted("m1", "m2", "one");
    const run = (n: number, terminationReason: string | null) => ["a", "b"].map((s) => ({ runId: `fleet-${arenaJobName("m2", "m1")}-20300314${n > 1 ? `-a${n}` : ""}-side-${s}`, model: "v/m1:free", effort: null, episode: "arena-five", terminationReason, startedAt: 1, endedAt: terminationReason === null ? null : 2, live: false, pause: null, account: null, fanoutAccounts: null, credential: null, character: null }) as unknown as RunFact);
    expect(tick(cfg, [one], { runs: run(1, null) }).held[0]).toMatchObject({ name: "arena-m2-vs-m1", refs: ["m2", "m1"] });
    const again = tick(cfg, [one], { runs: run(1, "launch-failed") });
    expect(again.launched.map((p) => [p.job.name, p.why])).toEqual([["arena-m2-vs-m1", "owed 1 of 2, 1 did not count"]]);
    expect(again.plan.spawns.find((s) => s.name === "arena-m2-vs-m1")!.entries[0]!.runId).toEndWith("-a2-side-a");
  });

  test("raising matchesPerPair is one setting, 1 when absent, and what brings a played pool back", () => {
    const all = pairs(SIX).map(([a, b]) => counted(a, b));
    expect(tick(fleet({ arena: { entrants: SIX, matchesPerPair: 1 } }), all).launched).toEqual([]);
    expect(tick(fleet({ arena: { entrants: SIX, matchesPerPair: 2 } }), all).launched).toHaveLength(15);
  });

  test("countFrom brings a played pool back, and what ended before it is no failed attempt", () => {
    const at = NOW - 60_000;
    const cfg = fleet({ arena: { entrants: ["m1", "m2"], countFrom: new Date(at).toISOString() } });
    const run = (n: number, endedAt: number) => ["a", "b"].map((s) => ({ runId: `fleet-${arenaJobName("m1", "m2")}-20300314-a${n}-side-${s}`, model: "v/m1:free", effort: null, episode: "arena-five", terminationReason: "launch-failed", startedAt: endedAt - 1, endedAt, live: false, pause: null, account: null, fanoutAccounts: null, credential: null, character: null }) as unknown as RunFact);
    const old = [counted("m1", "m2"), voided("v", at - 1)];
    expect(tick(cfg, old, { runs: [2, 3, 4].flatMap((n) => run(n, at - 1)) }).launched).toHaveLength(1);
    expect(tick(cfg, old, { runs: run(2, at) }).held[0]!.why).toContain("played again after");
    expect(tick(cfg, [...old, counted("m1", "m2", "new", { startedAt: at })]).launched).toEqual([]);
  });

  test("a pool played out in an earlier format owes every match of this one, and that format's failures are no attempt", () => {
    const old = pairs(SIX).map(([a, b]) => counted(a, b, `${a}-${b}`, { episode: "arena" }));
    expect(tick(fleet(), old).launched).toHaveLength(15);
    const cfg = fleet({ arena: { entrants: ["m1", "m2"] } });
    const run = (n: number, episode: string, terminationReason: string | null = "launch-failed") => ["a", "b"].map((s) => ({ runId: `fleet-${arenaJobName("m1", "m2")}-20300314-a${n}-side-${s}`, model: "v/m1:free", effort: null, episode, terminationReason, startedAt: NOW - 2, endedAt: terminationReason === null ? null : NOW - 1, live: false, pause: null, account: null, fanoutAccounts: null, credential: null, character: null }) as unknown as RunFact);
    expect(tick(cfg, [], { runs: [2, 3, 4].flatMap((n) => run(n, "arena")) }).launched).toHaveLength(1);
    expect(tick(cfg, [], { runs: run(2, "arena-five") }).held[0]!.why).toContain("played again after");
    // One still being played holds the pair, whatever its format.
    expect(tick(cfg, [], { runs: run(2, "arena", null) }).held[0]!.why).toContain("has not ended");
  });

  test("no row, no rows read, the evals off or scored episodes closed: none", () => {
    expect(tick(fleet({ arena: null })).launched).toEqual([]);
    expect(planOf(fleet(), { now: NOW }).picks.filter((p) => p.job.episode === "arena-five")).toEqual([]);
    expect(tick(fleet(), [], { evals: false }).launched).toEqual([]);
    expect(tick(fleet(), [], { scoredWait: "closed for a release" }).launched).toEqual([]);
  });

  test("a row that does not read holds everything: what is owed is not known", () => {
    const t = tick(fleet(), [], { arena: { matches: [], refused: [{ file: "arena-match-x.json", reason: "v: bad" }] } });
    expect(t.launched).toEqual([]);
    expect(t.held[0]!.why).toContain("arena-match-x.json");
  });

  test("a void is played again after a wait, and only so many times", () => {
    const two = { arena: { entrants: ["m1", "m2"] } };
    expect(tick(fleet(two), [voided("v1", NOW - 60_000)]).held[0]!.why).toContain("played again after");
    expect(tick(fleet(two), [voided("v1", NOW - REPLAY_WAIT_MS)]).launched).toHaveLength(1);
    const spent = Array.from({ length: MAX_UNCOUNTED }, (_, i) => voided(`v${i}`, NOW - 10 * REPLAY_WAIT_MS));
    expect(tick(fleet(two), spent).launched).toEqual([]);
    expect(tick(fleet(two), spent).held[0]!.why).toContain("did not count");
  });

  test("a launch that never made a row counts toward that too", () => {
    const fact = (n: number, side: string) =>
      ({ runId: `fleet-${arenaJobName("m1", "m2")}-20300314${n > 1 ? `-a${n}` : ""}-side-${side}`, model: "v/m1:free", effort: null, episode: "arena-five", terminationReason: "launch-failed", startedAt: 1, endedAt: 2, live: false, pause: null, account: null, fanoutAccounts: null, credential: null, character: null }) as unknown as RunFact;
    const cfg = fleet({ arena: { entrants: ["m1", "m2"] } });
    const again = tick(cfg, [], { runs: [fact(1, "a"), fact(1, "b")] });
    expect(again.launched).toHaveLength(1);
    // Its ids are past the failed attempt's.
    expect(again.plan.spawns.find((s) => s.name === again.launched[0]!.job.name)!.entries[0]!.runId).toEndWith("-a2-side-a");
    expect(tick(cfg, [], { runs: [1, 2, 3].flatMap((n) => [fact(n, "a"), fact(n, "b")]) }).launched).toEqual([]);
  });
});

describe("the launch", () => {
  test("one job, two runs: each its own three accounts, names and side, both on the one definition", () => {
    const t = tick(fleet({ arena: { entrants: ["m1", "m2"] } }));
    const spawn = t.plan.spawns.find((s) => s.name === "arena-m1-vs-m2")!;
    const entries = fillEntries(spawn, "20300314");
    expect(entries.map((e) => e.runId)).toEqual(["fleet-arena-m1-vs-m2-20300314-side-a", "fleet-arena-m1-vs-m2-20300314-side-b"]);
    expect(new Set(spawn.accounts).size).toBe(6);
    const files = entries.map((e) => parseCampaignFile(JSON.parse(JSON.stringify(e.campaignFile))));
    expect(files.map((f) => f.arena)).toEqual([
      { match: "fleet-arena-m1-vs-m2-20300314", side: "a", first: "b" },
      { match: "fleet-arena-m1-vs-m2-20300314", side: "b", first: "b" },
    ]);
    expect(files.flatMap((f) => f.fanout!.members.map((m) => m.account))).toEqual(spawn.accounts!);
    expect(entries.map((e) => e.account)).toEqual([spawn.accounts![0]!, spawn.accounts![3]!]);
    expect(files[0]!.staging).toBe(files[1]!.staging!);
    expect(entries.map((e) => [e.ref, e.model, e.resumeOnPause])).toEqual([["m1", "v/m1:free", false], ["m2", "v/m2:free", false]]);
  });

  test("the roster takes the two sides as one match, and refuses half of one or two halves of different ones", () => {
    const spawn = tick(fleet({ arena: { entrants: ["m1", "m2"] } })).plan.spawns.find((s) => s.name === "arena-m1-vs-m2")!;
    const [a, b] = fillEntries(spawn, "20300314") as unknown as Parameters<typeof matchOfRoster>[0];
    expect(matchOfRoster([a!, b!])).toEqual({ id: "fleet-arena-m1-vs-m2-20300314" });
    expect(() => matchOfRoster([a!])).toThrow("its two sides and nothing else");
    expect(() => matchOfRoster([b!, a!])).toThrow("side a, then side b");
    const other = { ...b!, campaignFile: { ...b!.campaignFile!, arena: { ...b!.campaignFile!.arena!, match: "another" } } };
    expect(() => matchOfRoster([a!, other])).toThrow("of one match");
    expect(() => matchOfRoster([a!, b!].map((s) => ({ ...s, episode: "arena" })))).toThrow("is played as arena-five");
    expect(matchOfRoster([{ ...a!, campaignFile: undefined } as unknown as typeof a & object])).toBeNull();
  });

  test("both sides have a slot or neither is launched, and nothing is left on the book", () => {
    const one = tick(fleet({ slots: 1, arena: { entrants: ["m1", "m2"] } }));
    expect(one.launched).toEqual([]);
    expect(one.held).toHaveLength(1);
    // Of five slots two go to the evals the entrants owe, and three are one match and nothing of a second.
    const five = tick(fleet({ slots: 5 }));
    expect(five.plan.picks.map((p) => p.job.episode)).toEqual(["e90", "e90", "arena-five"]);
  });

  test("an entrant's freeplay session keeps its slot: a match beside it takes the credential's other two, or waits", () => {
    const at = (slots: number) => {
      const cfg = fleet({ slots, arena: { entrants: ["m1", "m2"] }, roster: { m1: { tier: "t0", idle: "unlimited", model: "v/m1:free" } } });
      const played = SIX.map((m) => countedFact({ model: `v/${m}:free` }, "e90", 1, { now: NOW, ...(cfg.policy.series !== null ? { series: cfg.policy.series } : {}) }));
      const session = { name: "m1-freeplay", account: "RUNNER", refs: ["m1"], episode: "freeplay" as const, placed: { m1: { id: "or-free", env: "OPENROUTER_KEY" } } as unknown as FleetJob["placed"] };
      return tick(cfg, [], { runs: played, running: [session] });
    };
    expect(at(3).launched.map((p) => p.job.name)).toEqual(["arena-m1-vs-m2"]);
    expect(at(2).launched).toEqual([]);
    expect(at(2).held[0]!.why).toContain("cap:");
    // The session is not drained to make room.
    expect(at(2).plan.drainReasons.size).toBe(0);
  });

  test("an entrant the roster refuses, keeps for campaigns, or that is cooling holds its own matches and no more", () => {
    const three = (m2: Record<string, unknown>) => fleet({ arena: { entrants: ["m1", "m2", "m3"] }, roster: { m2: { tier: "t0", model: "v/m2:free", ...m2 } } });
    for (const over of [{ nonsense: 1 }, { campaignOnly: true }]) {
      const t = tick(three(over));
      expect(t.launched.map((p) => p.job.name)).toEqual(["arena-m1-vs-m3"]);
      expect(t.held.map((h) => h.why)).toEqual([0, 1].map(() => "m2 is not to be launched: its roster entry is refused, or kept for campaigns"));
    }
    const cfg = three({});
    const cooling = tick(cfg, [], { runs: [{ ...countedFact({ model: "v/m2:free" }, "e90", 1, { now: NOW, ...(cfg.policy.series !== null ? { series: cfg.policy.series } : {}) }), modelResponses: 0, terminationReason: "adapter-error", endedAt: NOW - 30_000 }] });
    expect(cooling.held[0]!.why).toContain("m2 is cooling rung 1/");
    expect(cooling.launched.map((p) => p.job.name)).toEqual(["arena-m1-vs-m3"]);
  });

  test("six accounts at once, or none; and with worlds off, held", () => {
    expect(tick(fleet({ evalPool: 5 })).launched).toEqual([]);
    expect(tick(fleet({ evalPool: 13 })).launched).toHaveLength(2);
    expect(tick(fleet({ worlds: "off" })).launched).toEqual([]);
  });

  test("a live match stays its own: kept while it plays, not launched twice, drained when an entrant leaves the roster", () => {
    const cfg = fleet({ arena: { entrants: ["m1", "m2"] } });
    const { job, account } = tick(cfg).launched[0]!;
    const running = [{ name: job.name, account, refs: job.refs, job, accounts: job.accounts!, runIds: ["fleet-arena-m1-vs-m2-20300314-side-a", "fleet-arena-m1-vs-m2-20300314-side-b"] }];
    const next = tick(cfg, [], { running });
    expect(next.launched).toEqual([]);
    expect(next.plan.spawns.find((s) => s.name === job.name)!.enabled).toBe(true);
    expect(next.plan.drainReasons.size).toBe(0);
  });

  test("a report reads a match being staged off the state file alone: planned round, its accounts held, before either run is on disk", () => {
    const cfg = fleet({ arena: { entrants: ["m1", "m2", "m3"] }, evalPool: 12 });
    const { job, account } = tick(cfg).launched[0]!;
    const row: StateJob = { ...stateJobFacts(job.name, job), account, runIds: ["a", "b"].map((s) => `fleet-${job.name}-20300314-side-${s}`), models: [], pid: 1, rosterPath: "r", jsonl: "j", log: "l", spawnedAt: NOW, exitCode: null, draining: false, alive: true };
    const read = JSON.parse(JSON.stringify(row)) as StateJob;
    const supervisor = supervisorFromState({ jobs: new Map([[job.name, read]]), config: cfg });
    const plan = planTick({ ...snapshotOf(cfg, { now: NOW, arena: { matches: [], refused: [] } }), supervisor });
    expect(plan.drainReasons.size).toBe(0);
    expect(plan.spawns.find((s) => s.name === job.name)!.accounts).toEqual(job.accounts!);
    const others = plan.picks.filter((p) => p.job.episode === "arena-five");
    expect(others.length).toBeGreaterThan(0);
    expect(others.flatMap((p) => p.job.accounts!).filter((a) => job.accounts!.includes(a))).toEqual([]);
  });

  test("owed scored attempts take their slots first, and freeplay gets what matches leave", () => {
    const cfg = fleet({ slots: 3, arena: { entrants: ["m1", "m2"] }, roster: { ev: { tier: "t1", model: "v/ev:free" }, fp: { tier: "t0", idle: "unlimited", model: "v/fp:free" } } });
    const eps = planOf(cfg, { now: NOW, arena: { matches: [], refused: [] } }).picks.map((p) => p.job.episode);
    expect(eps).toContain("e90");
    expect(eps).not.toContain("freeplay");
  });
});

describe("a match whose job is gone", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "wb-arena-state-"));
  const row = () => counted("m1", "m2", "cut", { rounds: counted("m1", "m2").rounds.slice(0, 1), void: { reason: "harness-fault", side: null, detail: "the match's job was gone before it ended" } });

  test("is recorded void as it stood, once nothing plays; one whose job lives is left alone", () => {
    const runs = dir();
    writeArenaState(runs, row());
    const said: string[] = [];
    const NOW_MS = 1_800_000_000_000;
    const settle = (live = false) => settleInterrupted(runs, { live: () => live, now: NOW_MS, say: (l) => said.push(l) });
    beatArenaState(runs, "cut", NOW_MS - ARENA_BEAT_MS);
    settle();
    expect(readdirSync(runs)).toEqual([arenaStateFile("cut")]);
    // The state file is no match file: no reader takes it for a row.
    expect(readArenaMatches(runs)).toEqual({ matches: [], refused: [] });
    // Gone quiet: what still plays of it is asked to end first, once, and the row waits for that.
    beatArenaState(runs, "cut", NOW_MS - ARENA_BEAT_STALE_MS);
    for (const s of ["a", "b"] as const) mkdirSync(join(runs, row().sides[s].runId));
    settle(true);
    settle(true);
    expect(said).toHaveLength(2);
    expect(readArenaMatches(runs).matches).toEqual([]);
    settle();
    expect(readArenaMatches(runs).matches).toMatchObject([{ id: "cut", endedAt: NOW_MS, void: { reason: "harness-fault" } }]);
    expect(existsSync(join(runs, arenaStateFile("cut")))).toBe(false);
    expect(said).toHaveLength(3);
  });
});
