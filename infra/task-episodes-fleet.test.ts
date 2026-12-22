/**
 * The task episodes in the fleet (operator, 2026-11-14): `t3` buys three
 * `deadmines-solo` attempts, and the raid evals' (`onyxia-solo` three,
 * `naxxramas-solo` one), once a counted `e360` reached level 8 (operator,
 * 2026-11-15), the five-agent `deadmines` only where the roster
 * entry opts in (`deadmines: true`), and the policy holds the five-agent id
 * and any codex row until a rehearsal clears it (`policy.rehearsed`) — all of
 * it behind the scored-episode hold. A pick draws its party from the eval
 * pool, plays on a world of its own, and launches with the id's file.
 */

import { describe, expect, test } from "bun:test";
import { DEFAULT_POLICY, projectModel, rehearsalHold, type SchedulingPolicy } from "../runner/src/models";
import type { RosterModel } from "../runner/src/roster-entry";
import type { RunFact } from "../runner/src/run-fact";
import { loadRunConfig } from "../runner/src/config";
import { taskHash, taskDefinition } from "../runner/src/task-episodes";
import { parseFleet, type FleetConfig } from "./run-fleet-config";
import { planOf } from "./fixtures/tick";
import { episodeFlags, resolve } from "./run-roster";
import { stagingHash, taskLaunchFile } from "./task-launch";
import { comparabilityOf } from "../runner/src/comparability";
import { fillEntries, jobSpawn } from "./run-fleet-plan";
import { configFromArgs } from "../runner/src/run";
import { writeCampaignFile } from "../runner/src/campaign-file";
import { tempDirs } from "../runner/test/fixtures/temp-dirs";
import { countedFact } from "../runner/test/fixtures/counted-fact";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { campaignDefinitionSchema } from "../runner/src/campaign-def";
import { defsBlock, partyDefinition } from "../runner/test/fixtures/campaigns";

const tempDir = tempDirs();
const STAMP = "20261114";
const NOW = Date.UTC(2026, 10, 14, 12);
const CREDENTIALS = {
  "claude-2": { provider: "claude", secretEnv: "CLAUDE_CODE_OAUTH_TOKEN_2", slots: 5, billing: "paid", enabled: true },
  "chatgpt-1": { provider: "chatgpt", secretEnv: "CODEX_HOME_1", slots: 5, billing: "paid", enabled: true },
};
const ENV = { WRATHBENCH_EVAL_POOL_SIZE: "10" };

function fleet(roster: Record<string, unknown>, policy: Record<string, unknown> = { worlds: "evals" }): FleetConfig {
  return parseFleet({ _notes: ["n"], accounts: { pool: ["RUNNER"] }, roster, credentials: CREDENTIALS, policy, queue: [] }, { env: ENV });
}

/** The one-agent task ids in the order the policy picks them, each with the attempts `t3` buys. */
const ONE_AGENT = [
  ["deadmines-solo", 3],
  ["onyxia-solo", 3],
  ["naxxramas-solo", 1],
] as const;
type OneAgent = (typeof ONE_AGENT)[number][0];

/**
 * A model's level evals all counted, one e360 at level 8, so a task id is
 * what it owes; the one-agent ids before `next` counted to their targets
 * too, so `next` is the one it owes first. With `solo`, every one-agent id
 * is counted, so the five-agent id is what remains.
 */
function owing(entry: RosterModel, policy: SchedulingPolicy, solo = false, next: OneAgent = "deadmines-solo"): RunFact[] {
  const series = policy.series ?? undefined;
  let i = 0;
  const of = (episode: "e90" | "e360" | OneAgent, n: number) => Array.from({ length: n }, () => countedFact(entry, episode, 8, { i: ++i, now: NOW, series: series! }));
  const upTo = solo ? ONE_AGENT.length : ONE_AGENT.findIndex(([id]) => id === next);
  return [...of("e90", 3), ...of("e360", 1), ...ONE_AGENT.slice(0, upTo).flatMap(([id, n]) => of(id, n))];
}

/** The tick over those runs, with four worlds and `scoredGate` closing scored episodes. */
function plan(cfg: FleetConfig, runs: RunFact[], scoredGate?: string) {
  return planOf(cfg, { runs, now: NOW, stamp: STAMP, worlds: { max: 4 }, ...(scoredGate !== undefined ? { scoredWait: scoredGate } : {}) });
}
/** A hold as the policy's own pick: name, episode, why. */
const held = (p: ReturnType<typeof plan>) => p.holds.map((h) => ({ name: h.name, episode: h.episode, why: h.why }));

const SON = { tier: "t3", model: "sonnet", driver: "claude-code", effort: "max" };

describe("what buys an attempt", () => {
  test("t3 buys three deadmines-solo attempts once a counted e360 reached level 8; the five-agent id only with the entry's opt-in", () => {
    const son = { name: "s", model: "sonnet", driver: "claude-code" } as const;
    const l8 = [countedFact(son, "e360", 8, { now: NOW })];
    const plain = projectModel({ ...son, tier: "t3" }, l8, DEFAULT_POLICY, { now: NOW });
    expect(plain.eligible).toEqual(["e90", "e360", "deadmines-solo", "onyxia-solo", "naxxramas-solo"]);
    expect(plain.perEpisode["deadmines-solo"]!.target).toBe(3);
    expect(plain.perEpisode.deadmines!.target).toBe(0);
    const opted = projectModel({ ...son, tier: "t3", deadmines: true }, l8, DEFAULT_POLICY, { now: NOW });
    expect(opted.eligible).toEqual(["e90", "e360", "deadmines-solo", "onyxia-solo", "naxxramas-solo", "deadmines"]);
    expect(opted.perEpisode.deadmines!.target).toBe(3);
    // No witness, no attempt: a hand-placed t3 buys none, opted in or not.
    const bare = projectModel({ ...son, tier: "t3", deadmines: true }, [], DEFAULT_POLICY, { now: NOW });
    expect(bare.eligible).toEqual(["e90", "e360"]);
    expect(bare.perEpisode["deadmines-solo"]!.target).toBe(0);
    expect(bare.perEpisode.deadmines!.target).toBe(0);
    for (const tier of ["t0", "t1"] as const) {
      const s = projectModel({ ...son, tier, deadmines: true }, l8, DEFAULT_POLICY, { now: NOW });
      expect(s.perEpisode["deadmines-solo"]!.target).toBe(0);
      expect(s.perEpisode.deadmines!.target).toBe(0);
    }
  });

  test("the raid evals open on the same witness: three onyxia-solo attempts and one naxxramas-solo, and none without an e360 at level 8", () => {
    const son = { name: "s", model: "sonnet", driver: "claude-code" } as const;
    const cleared = projectModel({ ...son, tier: "t1" }, [countedFact(son, "e90", 5, { i: 1, now: NOW }), countedFact(son, "e360", 8, { i: 2, now: NOW })], DEFAULT_POLICY, { now: NOW });
    expect(cleared).toMatchObject({ tier: "t3", earnedDeadmines: true });
    expect(cleared.eligible).toEqual(["e90", "e360", "deadmines-solo", "onyxia-solo", "naxxramas-solo"]);
    expect(cleared.perEpisode["onyxia-solo"]!.target).toBe(3);
    expect(cleared.perEpisode["naxxramas-solo"]!.target).toBe(1);
    const short = projectModel({ ...son, tier: "t1" }, [countedFact(son, "e90", 5, { i: 1, now: NOW }), countedFact(son, "e360", 7, { i: 2, now: NOW })], DEFAULT_POLICY, { now: NOW });
    expect(short).toMatchObject({ tier: "t2", earnedDeadmines: false });
    expect(short.eligible).toEqual(["e90", "e360"]);
    expect(short.perEpisode["onyxia-solo"]!.target).toBe(0);
    expect(short.perEpisode["naxxramas-solo"]!.target).toBe(0);
    // A declared t2 is a pin: the witness buys it no raid.
    const pinned = projectModel({ ...son, tier: "t2" }, [countedFact(son, "e360", 8, { i: 2, now: NOW })], DEFAULT_POLICY, { now: NOW });
    expect(pinned.perEpisode["onyxia-solo"]!.target).toBe(0);
    expect(pinned.perEpisode["naxxramas-solo"]!.target).toBe(0);
  });

  test("a campaignOnly entry, which runs no scored episode, cannot opt into the five-agent id", () => {
    expect(() => fleet({ son: { ...SON, deadmines: true, campaignOnly: true } })).toThrow("campaignOnly entry runs no scored episode");
  });

  test("a queue job never names a task episode", () => {
    expect(() => parseFleet({ _notes: ["n"], accounts: { pool: ["RUNNER"] }, roster: { son: SON }, credentials: CREDENTIALS, queue: [{ ref: "son", episode: "deadmines-solo" }] }, { env: ENV })).toThrow(
      "--episode deadmines-solo is the policy's",
    );
  });
});

describe("the holds", () => {
  test("the five-agent id waits on its rehearsal, and a codex row on either id", () => {
    expect(rehearsalHold("deadmines", "claude-code", { rehearsed: [] })).toContain("program-loop rehearsal");
    expect(rehearsalHold("deadmines", "claude-code", { rehearsed: ["deadmines"] })).toBeNull();
    expect(rehearsalHold("deadmines-solo", "claude-code", { rehearsed: [] })).toBeNull();
    expect(rehearsalHold("deadmines-solo", "codex", { rehearsed: [] })).toContain('does not name "codex"');
    expect(rehearsalHold("deadmines-solo", "codex", { rehearsed: ["codex"] })).toBeNull();
    expect(rehearsalHold("e90", "codex", { rehearsed: [] })).toBeNull();
    // The raids are one-agent ids: no rehearsal of their own, and a codex row waits as on the Deadmines.
    for (const id of ["onyxia-solo", "naxxramas-solo"] as const) {
      expect(rehearsalHold(id, "claude-code", { rehearsed: [] })).toBeNull();
      expect(rehearsalHold(id, "codex", { rehearsed: [] })).toContain('does not name "codex"');
    }
  });

  test("a scored-episode hold holds every task id", () => {
    // None is set today (SCORED_EPISODES_WAIT is null); the mechanism under an explicit reason.
    const HOLD = "scored episodes are held for this test";
    const cfg = fleet({ son: { ...SON, deadmines: true } }, { worlds: "evals", rehearsed: ["deadmines"] });
    const entry: RosterModel = { name: "son", model: "sonnet", driver: "claude-code", effort: "max", tier: "t3", deadmines: true };
    const p = plan(cfg, owing(entry, cfg.policy), HOLD);
    expect(p.picks).toEqual([]);
    expect(held(p)).toEqual([{ name: "son", episode: "deadmines-solo", why: HOLD }]);
    for (const next of ["onyxia-solo", "naxxramas-solo"] as const) {
      const raid = plan(cfg, owing(entry, cfg.policy, false, next), HOLD);
      expect(raid.picks).toEqual([]);
      expect(held(raid)).toEqual([{ name: "son", episode: next, why: HOLD }]);
    }
    const five = plan(cfg, owing(entry, cfg.policy, true), HOLD);
    expect(five.picks).toEqual([]);
    expect(held(five)).toEqual([{ name: "son", episode: "deadmines", why: HOLD }]);
  });

  test("an unrehearsed five-agent attempt is said and passed over; the one-agent id still goes", () => {
    const cfg = fleet({ son: { ...SON, deadmines: true } });
    const p = plan(cfg, owing({ name: "son", model: "sonnet", driver: "claude-code", effort: "max", tier: "t3", deadmines: true }, cfg.policy));
    expect(p.holds.map((h) => [h.episode, h.why])).toEqual([["deadmines", expect.stringContaining("program-loop rehearsal")]]);
    expect(p.picks.map((x) => x.job.episode)).toEqual(["deadmines-solo"]);
  });
});

describe("a deadmines-solo pick", () => {
  const cfg = fleet({ son: SON });
  const runs = owing({ name: "son", model: "sonnet", driver: "claude-code", effort: "max", tier: "t3" }, cfg.policy);

  test("draws five eval accounts and spawns one fan-out run with the id's file", () => {
    const p = plan(cfg, runs);
    expect(p.holds).toEqual([]);
    const pick = p.picks[0]!;
    expect(pick.job).toMatchObject({ episode: "deadmines-solo", fanout: true, accounts: ["EVAL01", "EVAL02", "EVAL03", "EVAL04", "EVAL05"], account: "EVAL01" });
    expect(pick.account).toBe("EVAL01");
  });

  test("is held, not moved to the shared world, while worlds are off", () => {
    const off = fleet({ son: SON }, { worlds: "off" });
    const p = plan(off, owing({ name: "son", model: "sonnet", driver: "claude-code", effort: "max", tier: "t3" }, off.policy));
    expect(p.picks).toEqual([]);
    expect(p.holds.map((h) => h.why).join(" ")).toContain("--episode deadmines-solo draws its party's accounts from the eval pool");
  });

  test("launches as the id: its file, its accounts, and an argv run.ts takes", async () => {
    const { jobSpawn } = await import("./run-fleet-plan");
    const pick = plan(cfg, runs).picks[0]!;
    const spawn = jobSpawn(pick.job, cfg.roster, pick.account, STAMP);
    expect(spawn.accounts).toEqual(["EVAL01", "EVAL02", "EVAL03", "EVAL04", "EVAL05"]);
    expect(spawn.entries).toHaveLength(1);
    const entry = spawn.entries[0]!;
    expect(entry.campaignFile).toMatchObject({ episode: "deadmines-solo", hash: taskHash("deadmines-solo"), staging: stagingHash(taskDefinition("deadmines-solo")) });
    expect(entry.campaignFile!.fanout!.members.map((m) => m.account)).toEqual(spawn.accounts!);
    expect(entry.launch).toBeUndefined();
    expect(entry.resumeOnPause).toBe(false);
    const [spec] = resolve(spawn.entries, STAMP);
    const argv = episodeFlags(spec!, false);
    expect(argv).toContain("--campaign-file");
    expect(argv[argv.indexOf("--episode") + 1]).toBe("deadmines-solo");
    // The argv the roster writes is one run.ts accepts, over the file it writes.
    const dir = tempDir("wb-task-fleet-");
    const path = writeCampaignFile(dir, entry.campaignFile!);
    const c = configFromArgs(argv.map((a) => (a.endsWith("campaign.json") ? path : a)), {});
    expect(c).toMatchObject({ episode: "deadmines-solo", ref: "son" });
    expect(loadRunConfig(c).fanout?.accounts).toEqual(spawn.accounts!);
  });
});

describe("a raid pick", () => {
  const cfg = fleet({ son: SON });
  const entry: RosterModel = { name: "son", model: "sonnet", driver: "claude-code", effort: "max", tier: "t3" };
  const TEN = Array.from({ length: 10 }, (_, i) => `EVAL${String(i + 1).padStart(2, "0")}`);

  for (const id of ["onyxia-solo", "naxxramas-solo"] as const) {
    test(`${id} draws ten eval accounts and spawns one fan-out run over them with the id's file`, () => {
      const p = plan(cfg, owing(entry, cfg.policy, false, id));
      expect(p.holds).toEqual([]);
      const pick = p.picks[0]!;
      expect(pick.job).toMatchObject({ episode: id, fanout: true, accounts: TEN, account: "EVAL01" });
      const spawn = jobSpawn(pick.job, cfg.roster, pick.account, STAMP);
      expect(spawn.entries).toHaveLength(1);
      expect(spawn.entries[0]!.campaignFile).toMatchObject({ episode: id, hash: taskHash(id), staging: stagingHash(taskDefinition(id)) });
      expect(spawn.entries[0]!.campaignFile!.fanout!.members.map((m) => m.account)).toEqual(TEN);
    });
  }

  test("waits for the whole pool while a Deadmines party holds five of its ten", () => {
    const small = parseFleet({ _notes: ["n"], accounts: { pool: ["RUNNER"] }, roster: { son: SON }, credentials: CREDENTIALS, policy: { worlds: "evals" }, queue: [] }, { env: { WRATHBENCH_EVAL_POOL_SIZE: "9" } });
    const p = plan(small, owing(entry, small.policy, false, "onyxia-solo"));
    expect(p.picks).toEqual([]);
    expect(p.holds.map((h) => h.why).join(" ")).toContain("eval pool: 9 of 10 accounts free");
  });

  test("a pick its credential refuses leaves the pool to the next: the ten accounts go to the model behind it", () => {
    // Two t3 models owing onyxia-solo on a pool of exactly ten, the first in
    // roster order on a credential whose usage window is spent.
    const two = parseFleet(
      {
        _notes: ["n"],
        accounts: { pool: ["RUNNER"] },
        roster: { op: { ...SON, model: "claude-opus-4-8", credential: "claude-2" }, son: { ...SON, credential: "claude-3" } },
        credentials: { ...CREDENTIALS, "claude-3": { ...CREDENTIALS["claude-2"], secretEnv: "CLAUDE_CODE_OAUTH_TOKEN_3" } },
        policy: { worlds: "evals" },
        queue: [],
      },
      { env: ENV },
    );
    const op: RosterModel = { ...entry, name: "op", model: "claude-opus-4-8" };
    const spent = { credential: "claude-2", observedAt: NOW - 60_000, windows: [{ usedPercent: 100, windowMinutes: 300, resetsAt: NOW + 3_600_000 }] };
    const p = planOf(two, { runs: [...owing(op, two.policy, false, "onyxia-solo"), ...owing({ ...entry, name: "son" }, two.policy, false, "onyxia-solo")], now: NOW, stamp: STAMP, worlds: { max: 4 }, usage: [spent] });
    expect(held(p)).toEqual([{ name: "op", episode: "onyxia-solo", why: "credential claude-2: a usage window is spent — held until it resets" }]);
    expect(p.picks.map((x) => [x.job.ref, x.job.episode, x.job.accounts])).toEqual([["son", "onyxia-solo", TEN]]);
  });

  test("a party campaign its credential holds gives its draw back before the policy draws", () => {
    // A party drawing five of the ten, on a spent credential; the raid pick needs all ten.
    const withParty = parseFleet(
      {
        _notes: ["n"],
        accounts: { pool: ["RUNNER"] },
        roster: { son: { ...SON, credential: "claude-3" } },
        credentials: { ...CREDENTIALS, "claude-3": { ...CREDENTIALS["claude-2"], secretEnv: "CLAUDE_CODE_OAUTH_TOKEN_3" } },
        policy: { worlds: "evals" },
        "campaign-defs": defsBlock(partyDefinition({ id: "deadmines" })),
        campaigns: { deadmines: { version: 1, assignments: [{ model: "son" }], accounts: "evals", credential: "claude-2" } },
        queue: [],
      },
      { env: ENV },
    );
    const spent = { credential: "claude-2", observedAt: NOW - 60_000, windows: [{ usedPercent: 100, windowMinutes: 300, resetsAt: NOW + 3_600_000 }] };
    const p = planOf(withParty, { runs: owing(entry, withParty.policy, false, "onyxia-solo"), now: NOW, stamp: STAMP, worlds: { max: 4 }, usage: [spent] });
    expect(p.pinned).toEqual([]);
    expect(p.holds.map((h) => h.why)).toEqual([expect.stringContaining("credential claude-2: a usage window is spent")]);
    expect(p.picks.map((x) => [x.job.ref, x.job.episode, x.job.accounts])).toEqual([["son", "onyxia-solo", TEN]]);
  });
});

describe("a scored pick held for a world, beside freeplay (operator, 2026-12-22)", () => {
  const idle = (slots: number): FleetConfig =>
    parseFleet(
      {
        _notes: ["n"],
        accounts: { pool: ["RUNNER", "RUNNER2"] },
        roster: { son: { ...SON, idle: "unlimited", credential: "claude-2" } },
        credentials: { ...CREDENTIALS, "claude-2": { ...CREDENTIALS["claude-2"], slots } },
        policy: { worlds: "evals" },
        queue: [],
      },
      { env: ENV },
    );
  const tick = (slots: number) => {
    const cfg = idle(slots);
    return planOf(cfg, { runs: owing({ name: "son", model: "sonnet", driver: "claude-code", effort: "max", tier: "t3" }, cfg.policy), now: NOW, stamp: STAMP, worlds: { max: 0 } });
  };

  test("the session takes no slot the held attempt would need, and starts where one is left over", () => {
    const short = tick(1);
    expect(short.picks).toEqual([]);
    expect(short.holds.map((h) => h.why).join(" ")).toContain("one kept for a scored attempt waiting on a world");
    expect(tick(8).picks.map((p) => p.job.episode)).toEqual(["freeplay"]);
  });
});

describe("a deadmines-solo pick, the tick after it spawned", () => {
  const cfg = fleet({ son: SON });
  const runs = owing({ name: "son", model: "sonnet", driver: "claude-code", effort: "max", tier: "t3" }, cfg.policy);
  const pick = plan(cfg, runs).picks[0]!;
  const party = ["EVAL01", "EVAL02", "EVAL03", "EVAL04", "EVAL05"];
  // The job exactly as the spawning tick planned it: it carries an account,
  // the first it drew, and is still the policy's.
  const runId = fillEntries(jobSpawn(pick.job, cfg.roster, pick.account, STAMP), STAMP)[0]!.runId!;
  const live = { name: pick.job.name, account: pick.account, refs: pick.job.refs, job: pick.job, runIds: [runId] };
  // Its run before it is on disk (the launch is still staging), and once it is.
  const playing: RunFact = {
    ...countedFact({ model: "sonnet", driver: "claude-code", effort: "max" }, "deadmines-solo", null, { now: NOW, series: cfg.policy.series! }),
    runId,
    account: "EVAL01",
    fanoutAccounts: party,
    startedAt: NOW - 60_000,
    endedAt: null,
    terminationReason: null,
  };
  for (const [when, facts] of [["staging", runs], ["playing", [...runs, playing]]] as const) {
    test(`is kept on the party it drew, never drained as gone from the config (${when})`, () => {
      const p = planOf(cfg, { runs: facts, now: NOW, stamp: STAMP, worlds: { max: 4 }, running: [live] });
      expect(p.drainReasons.get(pick.job.name)).toBeUndefined();
      const spawns = p.spawns.filter((s) => s.name === pick.job.name);
      expect(spawns).toHaveLength(1);
      expect(spawns[0]).toMatchObject({ enabled: true, account: "EVAL01", accounts: party });
      // Its party is its own: the next attempt owed draws another, beside it.
      expect(p.picks.map((x) => [x.job.name, x.why, x.job.accounts?.some((a) => party.includes(a))])).toEqual([["son-deadmines-solo~2", "0/3 on deadmines-solo, 1 in flight", false]]);
      expect(p.holds.filter((h) => h.name === "son")).toEqual([]);
      expect(p.spawns.flatMap((s) => s.accounts ?? [s.account]).filter((a) => a.startsWith("EVAL")).slice(0, 5)).toEqual(party);
    });
  }
});

describe("a five-agent pick, once rehearsed", () => {
  test("is five member runs on one credential, each with the id's file", async () => {
    const { jobSpawn } = await import("./run-fleet-plan");
    const cfg = fleet({ son: { ...SON, deadmines: true } }, { worlds: "evals", rehearsed: ["deadmines"] });
    const p = plan(cfg, owing({ name: "son", model: "sonnet", driver: "claude-code", effort: "max", tier: "t3", deadmines: true }, cfg.policy, true));
    const pick = p.picks.find((x) => x.job.episode === "deadmines")!;
    expect(pick.job.fanout).toBeUndefined();
    const spawn = jobSpawn(pick.job, cfg.roster, pick.account, STAMP);
    expect(spawn.entries.map((e) => e.party?.member)).toEqual(["tank", "healer", "mage", "rogue", "paladin"]);
    for (const e of spawn.entries) expect(e.campaignFile).toMatchObject({ episode: "deadmines", hash: taskHash("deadmines") });
    expect(spawn.entries.map((e) => e.objective)).toEqual(taskDefinition("deadmines").party!.members.map((m) => m.objective));
  });

  test("needs five sessions on one credential", () => {
    const small = parseFleet(
      { _notes: ["n"], accounts: { pool: ["RUNNER"] }, roster: { son: { ...SON, deadmines: true } }, credentials: { "claude-2": { ...CREDENTIALS["claude-2"], slots: 4 } }, policy: { worlds: "evals", rehearsed: ["deadmines"] }, queue: [] },
      { env: ENV },
    );
    const p = plan(small, owing({ name: "son", model: "sonnet", driver: "claude-code", effort: "max", tier: "t3", deadmines: true }, small.policy, true));
    expect(p.picks).toEqual([]);
    expect(p.holds.find((h) => h.episode === "deadmines")?.why).toContain("claude-2 0/4");
  });
});

describe("the scored Deadmines groups' pins", () => {
  // Golden values: the definition and staging hashes are comparability keys, so
  // a change to either splits the scored group and must be deliberate, never a side effect.
  const PINS = {
    deadmines: { definition: "sha256:372bc06840e0ba5d", staging: "sha256:cbaccd62b7f6e2b1", agents: 5, characters: 1, runs: 5 },
    "deadmines-solo": { definition: "sha256:875505ed52060e76", staging: "sha256:cbaccd62b7f6e2b1", agents: 1, characters: 5, runs: 1 },
    // The raids' staging is their probes' (onyxia@2, naxxramas@2), hash for hash (below).
    "onyxia-solo": { definition: "sha256:2d778dcffda60c46", staging: "sha256:d22584a6dec9117c", agents: 1, characters: 10, runs: 1 },
    "naxxramas-solo": { definition: "sha256:f19e23b2a0b51b7a", staging: "sha256:9049f92ae7b2684d", agents: 1, characters: 10, runs: 1 },
  } as const;

  test("a raid is staged exactly as its probe was", () => {
    for (const [id, probe] of [["onyxia-solo", "onyxia@2"], ["naxxramas-solo", "naxxramas@2"]] as const) {
      const def = campaignDefinitionSchema.parse(JSON.parse(readFileSync(join(import.meta.dir, "..", "runner", "campaigns", `${probe}.json`), "utf8")));
      expect(stagingHash(taskDefinition(id))).toBe(stagingHash(def));
    }
  });

  test("hold for every id, from the definition through the fleet's launch file to the stamped tuple", () => {
    const cfg = fleet({ son: { ...SON, deadmines: true } }, { worlds: "evals", rehearsed: ["deadmines"] });
    const entry: RosterModel = { name: "son", model: "sonnet", driver: "claude-code", effort: "max", tier: "t3", deadmines: true };
    for (const id of ["deadmines", "deadmines-solo", "onyxia-solo", "naxxramas-solo"] as const) {
      const pin = PINS[id];
      expect(taskHash(id)).toBe(pin.definition);
      expect(stagingHash(taskDefinition(id))).toBe(pin.staging);
      expect(taskLaunchFile(id)).toMatchObject({ episode: id, hash: pin.definition, staging: pin.staging });
      const runs = id === "deadmines" ? owing(entry, cfg.policy, true) : owing(entry, cfg.policy, false, id);
      const pick = plan(cfg, runs).picks.find((x) => x.job.episode === id)!;
      const spawn = jobSpawn(pick.job, cfg.roster, pick.account, STAMP);
      expect(spawn.entries).toHaveLength(pin.runs);
      const specs = resolve(spawn.entries, STAMP);
      for (const [i, e] of spawn.entries.entries()) {
        expect(e.campaignFile).toMatchObject({ episode: id, hash: pin.definition, staging: pin.staging });
        const path = writeCampaignFile(tempDir("wb-task-pins-"), e.campaignFile!);
        const argv = episodeFlags(specs[i]!, false).map((a) => (a.endsWith("campaign.json") ? path : a));
        const tuple = comparabilityOf(configFromArgs(argv, {}), "harness-1.0-1");
        expect(tuple).toMatchObject({ episode: id, agents: pin.agents, characters: pin.characters, task: { definition: pin.definition, staging: pin.staging } });
        expect(tuple.task).toEqual({ definition: pin.definition, staging: pin.staging });
      }
    }
  });
});
