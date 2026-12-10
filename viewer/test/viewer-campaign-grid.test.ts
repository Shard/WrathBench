/**
 * The campaigns page's numbers, as a pure derivation (`campaignsView`): one
 * entry per published version, a column per assignment × arm, a square per
 * cell, and the arms side by side per assignment.
 *
 * A reading, never a ranking: columns keep the assignments' and the arms'
 * order whatever the squares say. Progress and state come from the same tally
 * the scheduler uses, so "complete" never stands beside a short count.
 */

import { describe, expect, test } from "bun:test";
import { parseCampaignBlocks } from "../../runner/src/campaigns";
import type { CostFigure, ResultRun } from "../api-types";
import { campaignsView, type CampaignsRoster } from "../campaigns";
import { defsBlock, definition, partyDefinition } from "../../runner/test/fixtures/campaigns";

const arms = definition({
  id: "wake",
  question: "Does waking on events beat polling?",
  cells: [
    { id: "orc-warrior", race: 2, class: 1 },
    { id: "human-warrior", race: 1, class: 1 },
  ],
  arms: [
    { id: "poll", image: "r.example/wb/runner:harness-0.5-931" },
    { id: "wake", image: "r.example/wb/runner:harness-0.5-931-wake", args: ["--compact-window", "200k"] },
  ],
  maxAttemptsPerCell: 2,
});

function cost(usd: number, asIfMetered = false): CostFigure {
  return { usd, basis: "reported", asIfMetered, breakdown: null, priceId: null, asOf: null, note: "" } as CostFigure;
}

/** A finished run of `wake@1` that levelled at the given minutes of play. */
function run(over: Partial<ResultRun> & { minutes?: number[] }): ResultRun {
  const minutes = over.minutes ?? [];
  const levels = minutes.map((m, i) => ({ level: i + 1, ts: 1000 + m * 60_000, turn: (i + 1) * 10, playtimeMs: m * 60_000 }));
  return {
    runId: "r",
    model: "sonnet",
    effort: "low",
    harness: "claude-code",
    harnessVersion: "harness-0.5-931",
    harnessSeries: "0.5",
    campaign: "wake",
    campaignVersion: 1,
    cell: "orc-warrior",
    arm: "poll",
    ref: "sonnet",
    race: 2,
    class: 1,
    episode: "probing",
    extra: false,
    episodeOverride: false,
    modelResponses: 10,
    terminationReason: levels.length >= 10 ? "level-target" : "episode-limit",
    startedAt: 1000,
    levels,
    maxLevel: levels.length > 0 ? levels[levels.length - 1]!.level : null,
    tokens: null,
    actualCost: null,
    ...over,
  } as unknown as ResultRun;
}

/** Ten levels, the tenth at `m` minutes. */
const toTen = (m: number): number[] => [0, 5, 12, 20, 30, 60, 100, 150, 200, m];

const MODELS: CampaignsRoster["models"] = [
  { name: "sonnet", model: "sonnet", effort: "low", driver: "claude-code" },
  { name: "haiku", model: "haiku", effort: "max", driver: "claude-code" },
];

function roster(rows: Record<string, unknown>, defs = [arms]): CampaignsRoster {
  const pairs = Object.fromEntries(MODELS.map((m) => [m.name, { driver: m.driver, compactWindow: m.compactWindow }]));
  const r = parseCampaignBlocks(defsBlock(...defs), rows, pairs);
  return { campaigns: r.campaigns, campaignDefs: r.definitions, campaignRefusals: r.refused, models: MODELS };
}

const ROW = { wake: { version: 1, assignments: [{ model: "sonnet" }, { model: "haiku" }] } };
const counted = (r: ResultRun): boolean => r.terminationReason !== null && r.modelResponses !== 0;
const view = (runs: ResultRun[], rows: Record<string, unknown> = ROW) => campaignsView(runs, roster(rows), counted).campaigns[0]!;

describe("one entry per published version", () => {
  test("the definition, its provenance and the store row, with the effective window per column", () => {
    const v = view([]);
    expect(v).toMatchObject({ id: "wake", version: 1, key: "wake@1", question: "Does waking on events beat polling?", state: "queued" });
    expect(v.source).toMatchObject({ path: "runner/campaigns/wake@1.json", branch: ["master"] });
    expect(v.arms).toEqual([
      { id: "poll", image: "r.example/wb/runner:harness-0.5-931", command: null, args: [] },
      { id: "wake", image: "r.example/wb/runner:harness-0.5-931-wake", command: null, args: ["--compact-window", "200k"] },
    ]);
    expect(v.columns.map((c) => `${c.key}:${c.compactWindow ?? "auto"}`)).toEqual(["sonnet/poll:auto", "sonnet/wake:200k", "haiku/poll:auto", "haiku/wake:200k"]);
    expect(v.config!.assignments.map((a) => a.ref)).toEqual(["sonnet", "haiku"]);
    expect(v.progress).toEqual({ want: 2 * 2 * 2, done: 0, attempted: 0, capped: 0, live: 0 });
  });
});

describe("a party's square", () => {
  test("a party that met its kill end is one counted attempt that reached it, and the campaign is complete", () => {
    const def = partyDefinition({ id: "deadmines", version: 4, end: [{ kill: { entry: 639 } }] });
    const rows = { deadmines: { version: 4, accounts: ["P1", "P2", "P3", "P4", "P5"], assignments: [{ model: "sonnet" }] } };
    const runs = def.party!.members.map((m, i) =>
      run({
        runId: `dm-a1-${m.id}`,
        campaign: "deadmines",
        campaignVersion: 4,
        cell: "party",
        arm: "base",
        race: m.race,
        class: m.class,
        maxLevel: 20,
        terminationReason: "kill-target",
        party: { id: "dm-a1", member: m.id, size: 5, role: m.role, index: i },
      }),
    );
    const v = campaignsView(runs, roster(rows, [def]), counted).campaigns[0]!;
    expect(v.shape.end).toEqual([{ kill: { entry: 639 } }]);
    expect(v.grid[0]!.squares[0]!).toMatchObject({ runs: 1, counted: 1, reached: 1, settled: "done" });
    expect(v.progress).toMatchObject({ want: 1, done: 1 });
    expect(v.state).toBe("complete");
    expect(v.comparison[0]!.arms[0]!).toMatchObject({ reached: 5, terminations: { "kill-target": 5 } });
  });
});

describe("the squares", () => {
  test("runs are ended runs; live ones are apart; runIds holds both", () => {
    const v = view([run({ runId: "done", minutes: toTen(300) }), run({ runId: "live", terminationReason: null, startedAt: 2000 })]);
    const sq = v.grid[0]!.squares[0]!;
    expect(sq).toMatchObject({ column: "sonnet/poll", runs: 1, counted: 1, reached: 1, live: 1, bestLevel: 10, runIds: ["done", "live"] });
    expect(sq.minutesToStop).toEqual({ min: 300, median: 300, max: 300 });
    expect(v.state).toBe("running");
    // A live-only square still links.
    const onlyLive = view([run({ runId: "l", terminationReason: null })]).grid[0]!.squares[0]!;
    expect(onlyLive).toMatchObject({ runs: 0, live: 1, runIds: ["l"] });
  });

  test("another start: the launch config off its cell, or the character its record shows; a run with no record reads its launch", () => {
    // The orc-warrior cell (2/1): a match, a launch off the pin, a launch on the pin with a record of another class, and one whose record has no character.
    const runs = [
      run({ runId: "match" }),
      run({ runId: "launched-off", race: 1, class: 1 }),
      run({ runId: "played-off" }),
      run({ runId: "no-character" }),
    ];
    const observed: Record<string, { race: number | null; class: number | null } | null> = {
      match: { race: 2, class: 1 },
      "played-off": { race: 2, class: 4 },
      "no-character": null,
    };
    expect(view(runs).grid[0]!.squares[0]!.mismatchedStart).toBe(1);
    const v = campaignsView(runs, roster(ROW), counted, (id) => observed[id] ?? null).campaigns[0]!;
    expect(v.grid[0]!.squares[0]!.mismatchedStart).toBe(2);
    // A party member is held to its own start, which is not the cell's.
    const def = partyDefinition({ id: "deadmines", version: 4, end: [{ kill: { entry: 639 } }] });
    const rows = { deadmines: { version: 4, accounts: ["P1", "P2", "P3", "P4", "P5"], assignments: [{ model: "sonnet" }] } };
    const members = def.party!.members.map((m, i) =>
      run({ runId: `dm-${m.id}`, campaign: "deadmines", campaignVersion: 4, cell: "party", arm: "base", race: m.race, class: m.class, terminationReason: "kill-target", party: { id: "dm", member: m.id, size: 5, role: m.role, index: i } }),
    );
    const own = (id: string) => {
      const m = def.party!.members.find((x) => `dm-${x.id}` === id)!;
      return { race: m.race, class: m.class };
    };
    expect(campaignsView(members, roster(rows, [def]), counted, own).campaigns[0]!.grid[0]!.squares[0]!.mismatchedStart).toBe(0);
    const last = members[members.length - 1]!.runId;
    const swapped = (id: string) => (id === last ? { race: 1, class: 1 } : own(id));
    expect(campaignsView(members, roster(rows, [def]), counted, swapped).campaigns[0]!.grid[0]!.squares[0]!.mismatchedStart).toBe(1);
  });

  test("a run belongs to a square by its stamps: a run with no arm is in no square", () => {
    const v = view([run({ runId: "old", arm: null }), run({ runId: "wrong-arm", arm: "nope" }), run({ runId: "ok", arm: "wake", cell: "human-warrior", race: 1 })]);
    const all = v.grid.flatMap((g) => g.squares.flatMap((s) => s.runIds));
    expect(all).toEqual(["ok"]);
    expect(v.grid[1]!.squares[1]).toMatchObject({ column: "sonnet/wake", runs: 1 });
  });

  test("cost is what was billed: a subscription's as-if-metered figure is not money anyone paid", () => {
    const v = view([run({ runId: "a", actualCost: cost(1.5) }), run({ runId: "b", actualCost: cost(9, true) }), run({ runId: "c" })]);
    expect(v.grid[0]!.squares[0]!.costUsd).toBe(1.5);
    expect(v.costUsd).toBe(1.5);
    expect(view([run({ actualCost: cost(9, true) })]).costUsd).toBeNull();
  });

  test("what nobody billed is the square's estimate: the as-if-metered figure, else the list price; never the bill's", () => {
    const none = { usd: null, basis: "none", asIfMetered: false, breakdown: null, priceId: null, asOf: null, note: "" } as CostFigure;
    const listed = (usd: number): CostFigure => ({ ...none, usd, basis: "list-price", asIfMetered: true, asOf: "2026-11-01" }) as CostFigure;
    const v = view([
      // A metered run: its bill, and its own list price is never added on top.
      run({ runId: "or", actualCost: cost(1.5), expectedCost: listed(7) }),
      // claude-code: the SDK's as-if-metered figure, an estimate and never the bill.
      run({ runId: "cc", actualCost: cost(2, true), expectedCost: listed(5) }),
      // OpenCode Go or codex: no actual, the list-price estimate.
      run({ runId: "go", actualCost: none, expectedCost: listed(0.25) }),
      // Unpriced: nothing.
      run({ runId: "x", actualCost: none, expectedCost: none }),
    ]);
    expect(v.grid[0]!.squares[0]).toMatchObject({ costUsd: 1.5, estimatedUsd: 2.25 });
    // The campaign's own figure stays the bill alone.
    expect(v.costUsd).toBe(1.5);
    expect(view([run({ actualCost: cost(1.5), expectedCost: listed(7) })]).grid[0]!.squares[0]!.estimatedUsd).toBeNull();
  });
});

describe("progress and state agree", () => {
  test("a capped square is settled in the count and the state alike: done + capped = want, complete", () => {
    const one = { wake: { version: 1, assignments: [{ model: "sonnet" }] } };
    const runs = [
      run({ runId: "1", minutes: toTen(100) }),
      run({ runId: "2", arm: "wake", modelResponses: 0 }),
      run({ runId: "3", arm: "wake", modelResponses: 0 }),
      run({ runId: "4", cell: "human-warrior", race: 1, minutes: toTen(100) }),
      run({ runId: "5", cell: "human-warrior", race: 1, arm: "wake", minutes: toTen(90) }),
    ];
    const v = view(runs, one);
    expect(v.progress).toEqual({ want: 4, done: 3, attempted: 5, capped: 1, live: 0 });
    expect(v.state).toBe("complete");
    expect(v.grid[0]!.squares[1]).toMatchObject({ settled: "capped", want: 1 });
  });

  test("a disabled row with work left is disabled, not complete", () => {
    expect(view([], { wake: { ...ROW.wake, enabled: false } }).state).toBe("disabled");
    expect(view([]).concluded).toBe(false);
  });

  test("a version the operator concluded is complete by that verdict, and says so; its counts are what was counted", () => {
    const runs = [run({ runId: "1", minutes: toTen(100) }), run({ runId: "2", arm: "wake", modelResponses: 0 })];
    const derived = view(runs);
    for (const enabled of [true, false]) {
      const v = view(runs, { wake: { ...ROW.wake, enabled, concluded: [1] } });
      expect(v).toMatchObject({ state: "complete", concluded: true });
      expect(v.progress).toEqual(derived.progress);
      expect(v.grid).toEqual(derived.grid);
    }
    // A run still in flight: the verdict stands, and the progress says live.
    const live = view([run({ runId: "l", terminationReason: null })], { wake: { ...ROW.wake, concluded: [1] } });
    expect(live).toMatchObject({ state: "complete", concluded: true, progress: { live: 1 } });
  });

  test("concluded applies to any version of the id, whichever version the row now names", () => {
    const v2 = definition({ ...arms, version: 2 });
    const rows = { wake: { ...ROW.wake, version: 2, concluded: [1] } };
    // A run of @1 left paused: no termination, which reads as live.
    const old = [run({ runId: "old", minutes: toTen(100) }), run({ runId: "paused", terminationReason: null, startedAt: 2000 })];
    const r = campaignsView(old, roster(rows, [arms, v2]), counted).campaigns;
    expect(r.map((c) => `${c.key}:${c.state}:${c.concluded}`)).toEqual(["wake@2:queued:false", "wake@1:complete:true"]);
    // No row names @1, so it wants nothing: its runs are counted, never invented.
    expect(r[1]!.progress).toEqual({ want: 0, done: 0, attempted: 0, capped: 0, live: 0 });
    expect(r[1]!.config).toBeNull();
    expect(r[1]!.grid[0]!.squares[0]).toMatchObject({ runs: 1, counted: 1, live: 1 });
    // Without the verdict the same version reads as before.
    const plain = campaignsView(old, roster({ wake: { ...ROW.wake, version: 2 } }, [arms, v2]), counted).campaigns;
    expect(plain.map((c) => `${c.key}:${c.state}:${c.concluded}`)).toEqual(["wake@2:queued:false", "wake@1:running:false"]);
  });
});

describe("the arm comparison", () => {
  test("per assignment, one summary per arm: medians to the stop level over the counted runs that reached it", () => {
    const runs = [
      run({ runId: "p1", minutes: toTen(300), tokens: { promptTokens: 1000 } as never, actualCost: cost(2) }),
      run({ runId: "p2", cell: "human-warrior", race: 1, minutes: toTen(200), tokens: { promptTokens: 3000 } as never, actualCost: cost(4) }),
      run({ runId: "p3", minutes: [0, 5, 12] }),
      run({ runId: "w1", arm: "wake", minutes: toTen(120), tokens: { promptTokens: 500 } as never, actualCost: cost(1, true) }),
    ];
    const v = view(runs);
    const sonnet = v.comparison.find((c) => c.ref === "sonnet")!;
    expect(sonnet.arms.map((a) => a.arm)).toEqual(["poll", "wake"]);
    expect(sonnet.arms[0]).toMatchObject({
      runs: 3,
      reached: 2,
      medianMinutesToStop: 200,
      medianTurnsToStop: 100,
      medianCostToStop: 2,
      medianPromptTokensToStop: 1000,
      terminations: { "level-target": 2, "episode-limit": 1 },
      costAsIfMetered: 0,
    });
    // The subscription arm's as-if-metered figure is its cost to the stop, and says so.
    expect(sonnet.arms[1]).toMatchObject({ reached: 1, medianMinutesToStop: 120, medianCostToStop: 1, costAsIfMetered: 1 });
    expect(v.comparison.find((c) => c.ref === "haiku")!.arms[0]).toMatchObject({ runs: 0, reached: 0, medianMinutesToStop: null });
  });
});

describe("history and refusals", () => {
  test("a (ref, arm) only the runs remember keeps its column after the row moves on", () => {
    const v = view([run({ runId: "gone", ref: "retired-entry", model: "old/model" })], { wake: { version: 1, assignments: [{ model: "sonnet" }] } });
    expect(v.columns.map((c) => c.key)).toEqual(["sonnet/poll", "sonnet/wake", "retired-entry/poll", "retired-entry/wake"]);
    expect(v.grid[0]!.squares[2]).toMatchObject({ runs: 1, want: 0 });
    expect(v.progress.want).toBe(4);
  });

  test("a pair that cannot launch is in refused[] by `<id>@<v>:<ref>:<arm>` and on its squares", () => {
    const windowed: CampaignsRoster["models"] = [...MODELS, { name: "sonnet-1m", model: "sonnet", effort: "low", driver: "claude-code", compactWindow: "1M" }];
    const pairs = Object.fromEntries(windowed.map((m) => [m.name, { driver: m.driver, compactWindow: m.compactWindow }]));
    const r = parseCampaignBlocks(defsBlock(arms), { wake: { version: 1, assignments: [{ model: "sonnet-1m" }] } }, pairs);
    const body = campaignsView([], { campaigns: r.campaigns, campaignDefs: r.definitions, campaignRefusals: r.refused, models: windowed }, counted);
    expect(body.refused).toEqual([{ key: "wake@1:sonnet-1m:wake", reason: expect.stringContaining("already sets compactWindow 1M") }]);
    expect(body.campaigns[0]!.grid[0]!.squares[1]!.refused).toContain("already sets compactWindow");
  });
});
