/**
 * The eval pool (`EVAL01`…, the chart's `worlds.pool.size`): the accounts a
 * party campaign that draws its own (`accounts: "evals"`) takes per attempt,
 * so two parties run side by side, each on a world of its own. Pinned:
 * the draw is the tick's (`planTick`), disjoint across
 * parties, held with a reason when the pool is short or worlds are off;
 * an eval account is never pinned, listed or a gate's; a paused party comes
 * back on the accounts it drew; and the chart puts the pool on no allowlist
 * of the long-lived world's.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { isEvalPoolAccountName } from "../runner/src/account-pool";
import { defsBlock, PARTY_MEMBERS, partyDefinition } from "../runner/test/fixtures/campaigns";
import { parseFleet, pinnedCampaignJobs, type FleetConfig, type FleetJob } from "./run-fleet-config";
import { evalPoolDraw, evalPoolTaken, fillEntries, jobSpawn, planResumes } from "./run-fleet-plan";
import { DEFAULT_POLICY } from "../runner/src/models";
import type { RunFact } from "../runner/src/run-fact";
import { planOf } from "./fixtures/tick";

const STAMP = "20261114";
const ROSTER = {
  son2: { tier: "t1", model: "sonnet", driver: "claude-code", effort: "max" },
  glm: { tier: "t1", model: "z-ai/glm-5.2:free" },
};
const CREDENTIALS = {
  "claude-2": { provider: "claude", secretEnv: "CLAUDE_CODE_OAUTH_TOKEN_2", slots: 20, billing: "paid", enabled: true },
  "or-free": { provider: "openrouter", secretEnv: "OPENROUTER_KEY", slots: 1, billing: "free", enabled: true },
};
const ENV = { WRATHBENCH_EVAL_POOL_SIZE: "10" };

/** Party campaigns `ids`, each drawing its accounts, with worlds `worlds`. */
function fleet(ids: string[], o: { worlds?: string; env?: Record<string, string>; extra?: Record<string, unknown> } = {}): FleetConfig {
  return parseFleet(
    {
      _notes: ["n"],
      accounts: { pool: ["RUNNER", "RUNNER2"] },
      roster: ROSTER,
      credentials: CREDENTIALS,
      policy: { worlds: o.worlds ?? "evals" },
      "campaign-defs": defsBlock(...ids.map((id) => partyDefinition({ id }))),
      campaigns: Object.fromEntries(ids.map((id) => [id, { version: 1, assignments: [{ model: "son2" }], accounts: "evals", credential: "claude-2" }])),
      queue: [],
      ...o.extra,
    },
    { env: o.env ?? ENV },
  );
}

const drawFor = (cfg: FleetConfig, runs: Pick<RunFact, "account" | "fanoutAccounts" | "terminationReason">[] = [], held: (a: string) => string | undefined = () => undefined) =>
  evalPoolDraw({ mode: cfg.policy.worlds, pool: cfg.accounts.evalPool ?? [], taken: evalPoolTaken(runs, []), held });

describe("the eval pool", () => {
  test("an eval account is never pinned on a job or a campaign, listed in the pool, or the gate's", () => {
    const pinnedJob = fleet([], { extra: { queue: [{ ref: "glm", episode: "e90", account: "EVAL03" }] } });
    expect(pinnedJob.refusals.map((r) => r.why).join(" ")).toContain("EVAL03 is an eval pool account");
    const pinnedParty = parseFleet(
      {
        _notes: ["n"],
        accounts: { pool: ["RUNNER"] },
        roster: ROSTER,
        credentials: CREDENTIALS,
        "campaign-defs": defsBlock(partyDefinition()),
        campaigns: { deadmines: { version: 1, assignments: [{ model: "son2" }], accounts: ["EVAL01", "EVAL02", "EVAL03", "EVAL04", "EVAL05"], credential: "claude-2" } },
        queue: [],
      },
      { env: ENV },
    );
    expect(pinnedParty.campaigns.find((c) => c.name === "deadmines")!.enabled).toBe(false);
    expect(() => parseFleet({ _notes: ["n"], accounts: { pool: ["RUNNER", "EVAL02"] }, roster: ROSTER, queue: [] }, { env: ENV })).toThrow(/eval pool account/);
    expect(() => parseFleet({ _notes: ["n"], accounts: { pool: ["RUNNER"] }, roster: ROSTER, queue: [], preflight: { enabled: true, account: "EVAL01", smokes: [{ script: "infra/smoke/preflight.ts", account: "EVAL01" }] } }, { env: ENV })).toThrow(/eval pool account/);
  });
});

describe("parties side by side", () => {
  test("two parties each draw five eval accounts, disjoint, and both spawn on a world each; the third is held on the pool", () => {
    const cfg = fleet(["deadmines", "stockades", "wailing"]);
    const plan = planOf(cfg, { stamp: STAMP, worlds: { max: 2 } });
    const spawned = plan.pinned.map((p) => p.spawn);
    expect(spawned.map((s) => s.name).sort()).toEqual(["deadmines-party-base", "stockades-party-base"]);
    const accounts = spawned.map((s) => s.accounts!);
    for (const a of accounts) {
      expect(a).toHaveLength(5);
      expect(a.every(isEvalPoolAccountName)).toBe(true);
    }
    expect(new Set(accounts.flat()).size).toBe(10);
    const third = plan.holds.find((h) => h.name === "wailing-party-base");
    expect(third?.why).toContain("eval pool: 0 of 5 accounts free");
  });

  test("a party its credential holds gives its draw back: the party the pool held takes it on the same tick", () => {
    const base = fleet(["deadmines", "stockades", "wailing"]);
    // The first party on a credential whose usage window is spent, the other two on one with room.
    const cfg: FleetConfig = {
      ...base,
      credentials: [...base.credentials, { ...base.credentials.find((c) => c.id === "claude-2")!, id: "claude-3", secretEnv: "CLAUDE_CODE_OAUTH_TOKEN_3" }],
      campaigns: base.campaigns.map((c) => (c.name === "deadmines" ? c : { ...c, credential: "claude-3" })),
    };
    const NOW = 1_800_000_000_000;
    const spent = { credential: "claude-2", observedAt: NOW - 60_000, windows: [{ usedPercent: 100, windowMinutes: 300, resetsAt: NOW + 3_600_000 }] };
    const plan = planOf(cfg, { stamp: STAMP, now: NOW, worlds: { max: 4 }, usage: [spent] });
    const spawned = plan.pinned.map((p) => p.spawn);
    expect(spawned.map((s) => s.name).sort()).toEqual(["stockades-party-base", "wailing-party-base"]);
    expect(new Set(spawned.flatMap((s) => s.accounts!)).size).toBe(10);
    expect(plan.holds.map((h) => [h.name, h.why])).toEqual([["deadmines-party-base", expect.stringContaining("credential claude-2: a usage window is spent")]]);
  });

  test("with the world cap full, a party that drew its accounts waits on the world key", () => {
    const cfg = fleet(["deadmines", "stockades"]);
    const plan = planOf(cfg, { stamp: STAMP, worlds: { max: 1 } });
    expect(plan.pinned).toHaveLength(1);
    expect(plan.holds.map((h) => h.why).join(" ")).toContain("worlds 1/1");
  });

  test("accounts a run without a verdict holds, or a live session, are never drawn", () => {
    const cfg = fleet(["deadmines", "stockades"]);
    const paused = ["EVAL01", "EVAL02", "EVAL03"].map((account) => ({ account, fanoutAccounts: null, terminationReason: null }));
    const ended = [{ account: "EVAL04", fanoutAccounts: null, terminationReason: "episode-limit" }];
    const draw = drawFor(cfg, [...paused, ...ended], (a) => (a === "EVAL05" ? "run-live" : undefined));
    const held: { job: FleetJob; why: string }[] = [];
    const jobs = pinnedCampaignJobs(cfg, [], undefined, draw, held);
    expect(jobs[0]!.accounts).toEqual(["EVAL04", "EVAL06", "EVAL07", "EVAL08", "EVAL09"]);
    expect(held.map((h) => h.why)).toEqual(["eval pool: 1 of 5 accounts free (10 in the pool, the chart's worlds.pool.size) — waits for a party to end"]);
  });

  test("a running job keeps the accounts it drew", () => {
    const cfg = fleet(["deadmines"]);
    const own = ["EVAL06", "EVAL07", "EVAL08", "EVAL09", "EVAL10"];
    const draw = evalPoolDraw({ mode: "evals", pool: cfg.accounts.evalPool!, taken: evalPoolTaken([], own), held: () => undefined, running: (n) => (n === "deadmines-party-base" ? own : undefined) });
    expect(pinnedCampaignJobs(cfg, [], undefined, draw)[0]!.accounts).toEqual(own);
  });

  test("a draw given back frees only what this tick drew, never a run's or a running job's accounts", () => {
    const cfg = fleet(["deadmines"]);
    const own = ["EVAL06", "EVAL07", "EVAL08", "EVAL09", "EVAL10"];
    const draw = evalPoolDraw({ mode: "evals", pool: cfg.accounts.evalPool!, taken: evalPoolTaken([], own), held: () => undefined, running: (n) => (n === "live" ? own : undefined) });
    const first = draw({ name: "a" }, "a", 5);
    expect(first).toEqual({ accounts: ["EVAL01", "EVAL02", "EVAL03", "EVAL04", "EVAL05"] });
    expect(draw({ name: "live" }, "live", 5)).toEqual({ accounts: own });
    draw.release(own);
    expect(draw({ name: "b" }, "b", 5)).toMatchObject({ held: expect.stringContaining("0 of 5 accounts free") });
    draw.release(["EVAL01", "EVAL02", "EVAL03", "EVAL04", "EVAL05"]);
    expect(draw({ name: "b" }, "b", 5)).toEqual(first);
  });
});

describe("the chart", () => {
  const helm = Bun.which("helm");
  const chart = join(import.meta.dir, "chart", "wrathbench");
  const render = (extra: string[]) => {
    const r = Bun.spawnSync([helm!, "template", "wrathbench", chart, "--namespace", "wrathbench", "--set", "image.registry=r/w", "--set", "image.tag=t", ...extra], { stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    return r.stdout.toString();
  };
  test.skipIf(helm === null)("creates the eval pool and hands its size to config readers, with worlds on only; it is on no allowlist of the long-lived world's", () => {
    expect(render([])).not.toContain("WRATHBENCH_EVAL_POOL_SIZE");
    const on = render(["--set", "worlds.enabled=true", "--set", "worlds.pool.size=12", "--set", "hosted.enabled=true"]);
    expect(on).toContain('name: WRATHBENCH_EVAL_POOL_SIZE\n              value: "12"');
    // Parsed, so a comment that names the pool does not count: no allowlist and no reserved list carries one.
    const docs = on.split(/^---$/m).map((d) => Bun.YAML.parse(d) as Record<string, unknown> | null);
    const values = JSON.stringify(docs).match(/"AC_WRATH_BENCH_ACCOUNTS","value":"[^"]*"/g) ?? [];
    expect(values.length).toBeGreaterThan(0);
    for (const v of values) expect(v).not.toMatch(/EVAL\d\d/);
    const hosted = docs.find((d) => (d as { metadata?: { name?: string } } | null)?.metadata?.name === "wrathbench-hosted") as { data: Record<string, string> } | undefined;
    expect(hosted?.data["reserved-accounts"]).not.toMatch(/EVAL\d\d/);
  }, 30_000);
});

describe("a paused party that drew its accounts", () => {
  const NOW = 1_800_000_000_000;
  const cfg = fleet(["deadmines"]);
  const DRAWN = ["EVAL03", "EVAL04", "EVAL05", "EVAL06", "EVAL07"];
  const stem = `fleet-deadmines-party-base-sonnet-max-${STAMP}`;
  const draw = evalPoolDraw({ mode: "evals", pool: cfg.accounts.evalPool!, taken: new Set(["EVAL01", "EVAL02"]), held: () => undefined });
  const job = pinnedCampaignJobs(cfg, [], undefined, draw)[0]!;
  const fileOf = (runId: string) => fillEntries(jobSpawn(job, cfg.roster, job.account!, STAMP, undefined, cfg.campaigns), STAMP).find((e) => e.runId === runId)?.campaignFile ?? null;
  const facts = (accounts: string[]): RunFact[] =>
    PARTY_MEMBERS.map((m, i) => ({
      runId: `${stem}-${m.id}`,
      model: "sonnet",
      effort: "max",
      episode: "probing",
      episodeOverride: false,
      harnessVersion: `harness-${cfg.policy.series ?? "0.9"}-1-gabc`,
      harnessSeries: cfg.policy.series ?? "0.9",
      extra: false,
      startedAt: NOW - 3_600_000,
      endedAt: null,
      terminationReason: null,
      modelResponses: 40,
      bestLevel: 20,
      live: false,
      pause: { reason: "party-paused", at: NOW - 30 * 60_000, count: 0, episodeElapsedMs: 50 * 60_000 },
      account: accounts[i]!,
      character: m.character,
      episodeMs: 14_400_000,
      campaign: "deadmines",
      cell: "party",
      campaignVersion: 1,
      ref: "son2",
      arm: "base",
      credential: "claude-2",
      driver: "claude-code",
      party: { id: stem, member: m.id, size: 5 },
    }));

  test("comes back whole on the accounts it drew, with no pin to match", () => {
    expect(job.accounts).toEqual(DRAWN);
    const p = planResumes({ runs: facts(DRAWN), config: { ...cfg, policy: { ...DEFAULT_POLICY, ...cfg.policy } }, running: new Map(), held: () => undefined, now: NOW, campaignFileOf: fileOf });
    expect(p.listed).toEqual([]);
    expect(p.resume[0]!.job).toMatchObject({ name: "deadmines-party-base", account: "EVAL03", accounts: DRAWN, partyId: stem });
  });
});
