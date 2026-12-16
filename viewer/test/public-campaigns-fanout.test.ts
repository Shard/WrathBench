/**
 * A probe campaign every arm of which is one agent driving a party is left
 * off the public campaigns page (operator, 2026-12-16): its runs are fan-out
 * runs stamped `probing`, which a public handle withholds
 * (`isWithheldFanoutRun`), so its page could only read empty, and a queued
 * one would read queued forever. Decided by the definition, not by its runs,
 * so it is hidden before its first run and after its last alike. A solo
 * campaign and a party of one agent per member keep their page, and the
 * private view lists every version. A one-agent launch that never wrote its
 * characters' records (a launch-failed stub) is withheld with the rest, by its
 * campaign.json, and one a pass published before is withdrawn on the next.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApi } from "../api";
import { createRenderer } from "../snapshot";
import { isWithheldFanoutRun } from "../runs-source";
import { emptyState, publishPass, type ObjectStore } from "../../infra/publish-core";
import { ConfigStore } from "../../runner/src/config-store";
import type { CampaignsResponse } from "../api-types-evals";
import { parseCampaignBlocks } from "../../runner/src/campaigns";
import type { ResultRun } from "../api-types";
import type { FleetJobView, FleetResponse } from "../api-types-runner";
import { privateCampaignIds, withoutRuns } from "../api-fleet";
import { campaignsView, isFanoutDefinition, type CampaignsRoster } from "../campaigns";
import { projectCampaigns } from "../public-projection";
import { ONE_AGENT_IMAGE, defsBlock, definition, oneAgentDefinition, partyDefinition, publication } from "../../runner/test/fixtures/campaigns";

const MODELS: CampaignsRoster["models"] = [{ name: "sonnet", model: "sonnet", effort: "low", driver: "claude-code" }];

const solo = definition({ id: "wake", arms: [{ id: "poll", image: "r.example/wb/runner:harness-0.5-931" }] });
/** A party of one agent per member: five solo runs an attempt, all public. */
const perMember = partyDefinition({ id: "deadmines", version: 4, end: [{ kill: { entry: 639 } }] });
/** A party run two ways: one arm per member, one arm fan-out. */
const mixed = oneAgentDefinition({ id: "deadmines", version: 5 });
/** Every arm one agent: every run a withheld fan-out run. */
const fanout = (id: string, version: number) => oneAgentDefinition({ id, version, arms: [{ id: "one-agent", image: ONE_AGENT_IMAGE, agents: 1 }] });
const queuedFanout = fanout("deadmines", 7);
const completeFanout = fanout("stockade", 1);

function roster(rows: Record<string, unknown>, defs: ReturnType<typeof definition>[]): CampaignsRoster {
  const pairs = Object.fromEntries(MODELS.map((m) => [m.name, { driver: m.driver, compactWindow: m.compactWindow }]));
  const r = parseCampaignBlocks(defsBlock(...defs), rows, pairs);
  return { campaigns: r.campaigns, campaignDefs: r.definitions, campaignRefusals: r.refused, models: MODELS };
}

const ACCOUNTS = ["P1", "P2", "P3", "P4", "P5"];
const ROWS = {
  wake: { version: 1, assignments: [{ model: "sonnet" }] },
  deadmines: { version: 7, accounts: ACCOUNTS, assignments: [{ model: "sonnet" }] },
  stockade: { version: 1, accounts: ACCOUNTS, assignments: [{ model: "sonnet" }], concluded: [1] },
};
const DEFS = [solo, perMember, mixed, queuedFanout, completeFanout];
const counted = (r: ResultRun): boolean => r.terminationReason !== null;

/** The stockade's one fan-out run, which no public body lists. */
const stockadeRun = {
  runId: "stockade-fanout-1",
  model: "sonnet",
  effort: "low",
  harness: "claude-code",
  harnessVersion: "harness-1.0-1",
  harnessSeries: "1.0",
  campaign: "stockade",
  campaignVersion: 1,
  cell: "party",
  arm: "one-agent",
  ref: "sonnet",
  race: 1,
  class: 1,
  episode: "probing",
  extra: false,
  episodeOverride: false,
  modelResponses: 10,
  terminationReason: "kill-target",
  startedAt: 1000,
  levels: [],
  maxLevel: 20,
  tokens: null,
  actualCost: null,
} as unknown as ResultRun;

const body = () => {
  const v = campaignsView([stockadeRun], roster(ROWS, DEFS), counted);
  return {
    now: 1,
    campaigns: v.campaigns,
    refused: [
      ...v.refused,
      { key: "campaigns/stockade", reason: "fixture: the row" },
      { key: "campaign-defs/stockade@1", reason: "fixture: the definition" },
      { key: "deadmines@7:sonnet:one-agent", reason: "fixture: a fan-out pair" },
      { key: "campaign-defs/deadmines@7", reason: "fixture: a fan-out definition" },
      { key: "campaigns/deadmines", reason: "fixture: a row with a public version" },
      { key: "deadmines@4:sonnet:base", reason: "fixture: a per-member pair" },
      { key: "wake@1:sonnet:poll", reason: "fixture: a solo pair" },
    ],
  };
};

describe("isFanoutDefinition", () => {
  test("every arm one agent driving the party, and nothing else", () => {
    expect(isFanoutDefinition(queuedFanout)).toBe(true);
    expect(isFanoutDefinition(mixed)).toBe(false);
    expect(isFanoutDefinition(perMember)).toBe(false);
    expect(isFanoutDefinition(solo)).toBe(false);
  });
});

describe("the private view", () => {
  test("lists every version, the fan-out ones marked", () => {
    const v = body();
    expect(v.campaigns.map((c) => [c.key, c.state, c.fanout])).toEqual([
      ["wake@1", "queued", false],
      ["deadmines@7", "queued", true],
      ["stockade@1", "complete", true],
      ["deadmines@4", "unassigned", false],
      ["deadmines@5", "unassigned", false],
    ]);
    expect(JSON.stringify(v)).toContain(stockadeRun.runId);
  });
});

describe("projectCampaigns", () => {
  test("leaves out the fan-out versions, queued and complete, and keeps the rest", () => {
    const out = projectCampaigns(body());
    expect(out.campaigns.map((c) => [c.key, c.state])).toEqual([
      ["wake@1", "queued"],
      ["deadmines@4", "unassigned"],
      ["deadmines@5", "unassigned"],
    ]);
    expect(JSON.stringify(out)).not.toContain(stockadeRun.runId);
    expect(JSON.stringify(out)).not.toContain("stockade");
    expect(out.campaigns.some((c) => "fanout" in c)).toBe(false);
  });

  test("drops the refusals of a hidden version, and a row's only where no version of it is shown", () => {
    expect(projectCampaigns(body()).refused.map((r) => r.key)).toEqual(["campaigns/deadmines", "deadmines@4:sonnet:base", "wake@1:sonnet:poll"]);
  });

  test("a body already projected passes through unchanged", () => {
    const once = projectCampaigns(body());
    expect(projectCampaigns(once as unknown as Parameters<typeof projectCampaigns>[0])).toEqual(once);
  });
});

describe("the public fleet", () => {
  const job = (name: string, runId: string | null = null): FleetJobView =>
    ({ name, ref: "sonnet", episode: "probing", account: "P1", accountClass: "pinned", source: "policy", models: ["sonnet"], runId, model: null, pid: 1, spawnedAt: 1, exitCode: null, draining: false, alive: true }) as FleetJobView;

  test("names no job of an id every version of which is fan-out; an id with a public version keeps its jobs", () => {
    const ids = privateCampaignIds(roster(ROWS, DEFS));
    expect(ids).toEqual(["stockade"]);
    const fleet = { jobs: [job("stockade-party-one-agent"), job("deadmines-party-one-agent"), job("wake-orc-warrior-poll")], accounts: [], paused: [], ended: [] } as unknown as FleetResponse;
    expect(withoutRuns(fleet, new Set(), ids).jobs.map((j) => j.name)).toEqual(["deadmines-party-one-agent", "wake-orc-warrior-poll"]);
  });
});

describe("over a config store", () => {
  /** The definitions and rows above, published into a store, and an empty runs directory. */
  function store(): { runs: string; db: string } {
    const runs = mkdtempSync(join(tmpdir(), "wb-fanout-campaigns-"));
    mkdirSync(join(runs, "runs"));
    const db = join(runs, "config.sqlite");
    const s = new ConfigStore(db, { env: {} });
    s.seed({ accounts: { pool: ACCOUNTS }, roster: { sonnet: { tier: "t1", model: "sonnet" } }, queue: [] });
    for (const d of DEFS) s.publishDefinition(publication(d));
    for (const [id, row] of Object.entries(ROWS)) s.put(`campaigns/${id}`, row);
    s.close();
    return { runs: join(runs, "runs"), db };
  }

  test("the public /api/campaigns and the publisher's campaigns.json leave the fan-out versions out; the private route lists them", async () => {
    const { runs, db } = store();
    const handle = (publicMode: boolean) => createApi({ runsDir: runs, tilesDir: join(runs, "no-tiles"), publicMode, configDbPath: db, moduleUrl: "http://127.0.0.1:1" });
    const keys = async (publicMode: boolean): Promise<string[]> =>
      ((await (await handle(publicMode)(new Request("http://x/api/campaigns"))).json()) as CampaignsResponse).campaigns.map((c) => c.key).sort();
    expect(await keys(false)).toEqual(["deadmines@4", "deadmines@5", "deadmines@7", "stockade@1", "wake@1"]);
    expect(await keys(true)).toEqual(["deadmines@4", "deadmines@5", "wake@1"]);
    const out = await createRenderer({ runsDir: runs, configDbPath: db })(Date.now());
    const file = out.artifacts.find((a) => a.path === out.snap["campaigns.json"]);
    const published = JSON.parse(file!.body) as CampaignsResponse;
    expect(published.campaigns.map((c) => c.key).sort()).toEqual(["deadmines@4", "deadmines@5", "wake@1"]);
    expect(file!.body).not.toContain("stockade");
    expect(file!.body).not.toContain('"fanout"');
  }, 60_000);
});

describe("a one-agent launch that wrote no session directory", () => {
  /**
   * A launch-failed stub as the fleet leaves one (`writeLaunchFailure`): a
   * meta.json stamped with its square and the verdict, and no trajectory, no
   * record, no character's session directory. `withFile` adds the
   * campaign.json the fleet wrote before the spawn.
   */
  function stub(runs: string, runId: string, def: ReturnType<typeof definition>, arm: string, withFile = true, episode?: string): void {
    const dir = join(runs, runId);
    mkdirSync(dir, { recursive: true });
    const config = {
      runId,
      driver: "openai",
      model: "fixture/model",
      ref: "sonnet",
      race: 1,
      class: 1,
      ...(episode !== undefined ? { episode } : { episode: "probing", campaign: def.id, campaignVersion: def.version, campaignHash: "sha256:0123456789abcdef", cell: def.cells[0]!.id, arm }),
    };
    writeFileSync(
      join(dir, "meta.json"),
      JSON.stringify({
        runId,
        harnessVersion: "harness-1.0-1-gabc1234",
        startedAt: 1_790_000_000_000,
        config,
        comparability: { harnessVersion: "harness-1.0-1-gabc1234", episode: episode ?? "probing", effort: null },
        termination: { reason: "launch-failed", detail: "exit 2" },
        endedAt: 1_790_000_060_000,
      }),
    );
    if (withFile) file(runs, runId, def, arm, episode);
  }
  function file(runs: string, runId: string, def: ReturnType<typeof definition>, arm: string, episode?: string): void {
    writeFileSync(
      join(runs, runId, "campaign.json"),
      JSON.stringify({ campaign: def.id, version: def.version, hash: "sha256:0123456789abcdef", ...(episode !== undefined ? { episode } : {}), cell: def.cells[0], arm: def.arms.find((a) => a.id === arm), definition: def }),
    );
  }

  const ONE_AGENT = "fleet-stockade-party-one-agent-fixture-20261210";
  const MIXED_ONE_AGENT = "fleet-deadmines-party-one-agent-fixture-20261118";
  const MIXED_MEMBER = "fleet-deadmines-party-party-fixture-20261118";
  const PER_MEMBER = "fleet-deadmines-party-base-fixture-20261101";
  const SOLO = "fleet-wake-a-poll-fixture-20261101";
  const BOARD = "fleet-deadmines-solo-fixture-20261101";
  const WITHHELD = [ONE_AGENT, MIXED_ONE_AGENT];
  const PUBLIC = [MIXED_MEMBER, PER_MEMBER, SOLO, BOARD];

  function runsDir(): string {
    const runs = mkdtempSync(join(tmpdir(), "wb-one-agent-stubs-"));
    stub(runs, ONE_AGENT, completeFanout, "one-agent");
    // A mixed definition: its one-agent arm's launch is withheld, its per-member arm's is not.
    stub(runs, MIXED_ONE_AGENT, mixed, "one-agent");
    stub(runs, MIXED_MEMBER, mixed, "party");
    stub(runs, PER_MEMBER, perMember, "base");
    stub(runs, SOLO, solo, "poll");
    // A board's task episode, launched off the same kind of file: its attempts are published.
    stub(runs, BOARD, fanout("deadmines-solo-def", 1), "one-agent", true, "deadmines-solo");
    return runs;
  }

  test("isWithheldFanoutRun reads the launch's campaign.json: a one-agent arm is withheld, any other square is not", () => {
    const runs = runsDir();
    for (const id of WITHHELD) expect({ id, withheld: isWithheldFanoutRun(runs, id) }).toEqual({ id, withheld: true });
    for (const id of PUBLIC) expect({ id, withheld: isWithheldFanoutRun(runs, id) }).toEqual({ id, withheld: false });
    // No file, or one that does not parse: nothing says it is fan-out.
    const bare = mkdtempSync(join(tmpdir(), "wb-one-agent-bare-"));
    stub(bare, ONE_AGENT, completeFanout, "one-agent", false);
    expect(isWithheldFanoutRun(bare, ONE_AGENT)).toBe(false);
    writeFileSync(join(bare, ONE_AGENT, "campaign.json"), "{not json");
    expect(isWithheldFanoutRun(bare, ONE_AGENT)).toBe(false);
  });

  test("the public handle lists none of them and hands them back as unpublished; the private handle lists all", async () => {
    const runs = runsDir();
    const handle = (publicMode: boolean) => createApi({ runsDir: runs, tilesDir: join(runs, "no-tiles"), publicMode, moduleUrl: "http://127.0.0.1:1" });
    for (const route of ["/api/runs", "/api/results?episode=all&includeOverrides=1"]) {
      const pub = await (await handle(true)(new Request(`http://x${route}`))).text();
      for (const id of WITHHELD) expect({ route, id, named: pub.includes(id) }).toEqual({ route, id, named: false });
      for (const id of PUBLIC) expect({ route, id, named: pub.includes(id) }).toEqual({ route, id, named: true });
      const priv = await (await handle(false)(new Request(`http://x${route}`))).text();
      for (const id of [...WITHHELD, ...PUBLIC]) expect({ route, id, named: priv.includes(id) }).toEqual({ route, id, named: true });
    }
    for (const id of WITHHELD) expect((await handle(true)(new Request(`http://x/api/run/${id}`))).status).toBe(404);
    const unpublished = await handle(true).unpublishedRuns();
    for (const id of WITHHELD) expect(unpublished).toContain(id);
    for (const id of PUBLIC) expect(unpublished).not.toContain(id);
  }, 60_000);

  test("a stub an earlier pass published is withdrawn on the next: its objects deleted, its rows gone from runs.json and results.json", async () => {
    const runs = runsDir();
    // The earlier pass: the one-agent stub as the old reading saw it, its campaign.json not looked at.
    rmSync(join(runs, ONE_AGENT, "campaign.json"));
    const bucket = new Map<string, string>();
    const deleted: string[] = [];
    const store: ObjectStore = {
      put: async (path, body) => void bucket.set(path, typeof body === "string" ? body : await body.text()),
      delete: async (path) => {
        deleted.push(path);
        bucket.delete(path);
      },
    };
    const state = emptyState();
    const render = createRenderer({ runsDir: runs });
    const pass = async () => await publishPass(async (sink, published) => await render(Date.now(), { sink, batch: 4 }, published), store, state);
    const listed = (name: string): string => {
      const manifest = JSON.parse(bucket.get("v1/manifest.json")!) as { artifacts: Record<string, string> };
      return bucket.get(manifest.artifacts[name]!)!;
    };
    await pass();
    const before = [...bucket.keys()].filter((k) => k.startsWith(`v1/run/${ONE_AGENT}/`));
    expect(before.length).toBeGreaterThan(0);
    expect(listed("runs.json")).toContain(ONE_AGENT);
    expect(listed("results.json")).toContain(ONE_AGENT);

    file(runs, ONE_AGENT, completeFanout, "one-agent");
    const report = await pass();
    expect(report.flipped).toBe(true);
    for (const k of before) expect({ k, deleted: deleted.includes(k), left: bucket.has(k) }).toEqual({ k, deleted: true, left: false });
    expect([...bucket.keys()].some((k) => k.includes(ONE_AGENT))).toBe(false);
    expect(listed("runs.json")).not.toContain(ONE_AGENT);
    expect(listed("results.json")).not.toContain(ONE_AGENT);
    expect(Object.keys(state.uploaded).some((k) => k.includes(ONE_AGENT))).toBe(false);
    expect(state.runVersions[ONE_AGENT]).toBeUndefined();
    // The squares beside it stay published.
    for (const id of PUBLIC) expect({ id, listed: listed("runs.json").includes(id) }).toEqual({ id, listed: true });
  }, 60_000);
});
