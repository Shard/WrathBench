/**
 * A probe campaign every arm of which is one agent driving a party is left
 * off the public campaigns page (operator, 2026-12-16): its runs are fan-out
 * runs stamped `probing`, which a public handle withholds
 * (`isWithheldFanoutRun`), so its page could only read empty, and a queued
 * one would read queued forever. Decided by the definition, not by its runs,
 * so it is hidden before its first run and after its last alike. A solo
 * campaign and a party of one agent per member keep their page, and the
 * private view lists every version.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApi } from "../api";
import { createRenderer } from "../snapshot";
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
