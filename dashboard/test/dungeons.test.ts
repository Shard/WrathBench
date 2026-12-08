/**
 * The dungeon tabs' chart (`src/lib/dungeons.ts`): one point per board row at
 * its best attempt, the route's bosses (the board's, served) counted and an
 * optional one never.
 */

import { describe, expect, test } from "bun:test";
import type { DungeonAttemptView, DungeonBossView, DungeonRowView } from "../src/api/client";
import { BOARD_TEXT, NO_READ, boardRoute, bossesHeader, bossesText, bossesTitle, dungeonPoints, dungeonViewParam, dungeonViews, isDefaultDungeonView, pointTitle, standingKeys } from "../src/lib/dungeons";

/** The Deadmines board's bosses as the viewer serves them, invented names. */
const BOSSES: DungeonBossView[] = [
  ...[644, 643, 642, 1763, 646, 647, 639].map((entry, i) => ({ entry, name: `Boss ${i + 1}` })),
  { entry: 645, name: "Extra", optional: true },
];
const ROUTE = boardRoute({ bosses: BOSSES });

const attempt = (o: Partial<DungeonAttemptView> = {}): DungeonAttemptView => ({
  runIds: ["r1"],
  party: null,
  launchedAt: 0,
  counted: true,
  live: false,
  cleared: false,
  reason: "episode-timeout",
  timeToClearMs: null,
  bosses: [],
  lastBossMs: null,
  enteredMs: 60_000,
  deaths: 0,
  wipes: 0,
  cookie: false,
  costUsd: null,
  ...o,
});

const row = (model: string, best: DungeonAttemptView, o: Partial<DungeonRowView> = {}): DungeonRowView => ({
  model,
  effort: "high",
  harness: "wrathbench",
  series: "0.5",
  condition: { loop: "program", yield: false, pinned: true, wiki: true },
  n: 2,
  cleared: best.cleared ? 1 : 0,
  best,
  ...o,
});

describe("dungeonPoints", () => {
  const cleared = row("fast", attempt({ cleared: true, reason: "kill-target", timeToClearMs: 6_000_000, bosses: [644, 643, 642, 1763, 646, 647, 639], lastBossMs: 6_000_000, party: "p1" }));
  const partway = row("slow", attempt({ bosses: [644, 643, 642], lastBossMs: 4_200_000 }));
  const none = row("none", attempt());

  test("a cleared attempt sits at its time to clear, an uncleared one at its last boss, both by bosses; no boss, no point", () => {
    const m = dungeonPoints([cleared, partway, none], dungeonViewParam(undefined, ROUTE));
    expect(m.points.map((p) => [p.model, p.x, p.y])).toEqual([
      ["fast", 6_000_000, 7],
      ["slow", 4_200_000, 3],
    ]);
    expect(m.omitted).toEqual([{ label: m.omitted[0]!.label, why: "no boss killed" }]);
    expect(m.omitted[0]!.label).toContain("none");
  });
});

describe("the views", () => {
  const all = [644, 643, 642, 1763, 646, 647, 639];
  const clear8 = row("eight", attempt({ cleared: true, reason: "kill-target", timeToClearMs: 7_000_000, bosses: all, cookie: true, lastBossMs: 7_000_000, costUsd: 4.2 }));
  const clear7 = row("seven", attempt({ cleared: true, reason: "kill-target", timeToClearMs: 5_000_000, bosses: all, lastBossMs: 5_000_000, costUsd: 9 }));
  const short = row("short", attempt({ bosses: [644, 643, 642], lastBossMs: 4_200_000, costUsd: 0.36 }));
  const unpriced = row("unpriced", attempt({ bosses: [644], lastBossMs: 1_000_000, costUsd: null }));

  test("cost × time plots only the cleared attempts, with or without Cookie", () => {
    const v = dungeonViewParam("cost-time", ROUTE);
    const m = dungeonPoints([clear8, clear7, short, unpriced], v);
    expect(m.points.map((p) => [p.model, p.x, p.y])).toEqual([
      ["eight", 4.2, 7_000_000],
      ["seven", 9, 5_000_000],
    ]);
    expect(m.omitted.map((o) => o.why)).toEqual(["not cleared, 3 of 7 bosses", "not cleared, 1 of 7 bosses"]);
    // Its set is the cleared set: an uncleared attempt is left off whatever its bosses.
    const notCleared = row("skip", attempt({ bosses: all.slice(0, 6), lastBossMs: 3_000_000, costUsd: 1 }));
    expect(dungeonPoints([clear8, clear7, notCleared], v).points.map((p) => p.model)).toEqual(["eight", "seven"]);
  });
});

describe("Cookie (operator, 2026-11-20)", () => {
  test("the bosses are the route's seven, and the optional one is not among them", () => {
    expect([...ROUTE.names.keys()]).toEqual([644, 643, 642, 1763, 646, 647, 639]);
    expect(ROUTE.names.has(645)).toBe(false);
    expect(bossesText(attempt({ bosses: [644, 643, 642, 1763, 646, 647, 639], cookie: true }), ROUTE)).toBe("7/7");
    expect(bossesTitle(attempt({ bosses: [644, 642] }), ROUTE)).toBe("Boss 1, Boss 3");
  });
});

describe("the raid boards", () => {
  test("Onyxia's bosses tooltip says the lowest health she was brought to, which its order reads; the Deadmines' never does", () => {
    const ony = boardRoute({ bosses: [{ entry: 10184, name: "Onyxia" }] });
    const short = attempt({ bosses: [], stoppedOn: { entry: 10184, lowestPct: 23.4 } });
    expect(BOARD_TEXT["onyxia-solo"].lowestHealth).toBe(true);
    expect(bossesText(short, ony)).toBe("0/1");
    expect(bossesTitle(short, ony, true)).toBe("no boss killed; Onyxia at 23% at the lowest");
    expect(bossesTitle(attempt({ bosses: [], stoppedOn: { entry: 10184, lowestPct: null } }), ony, true)).toBe("no boss killed; no read of Onyxia's health");
    expect(bossesTitle(attempt({ bosses: [10184], cleared: true }), ony, true)).toBe("Onyxia");
    expect(bossesTitle(short, ony)).toBe("no boss killed");
    expect(BOARD_TEXT["deadmines-solo"].lowestHealth).toBeUndefined();
    expect(BOARD_TEXT["naxxramas-solo"].lowestHealth).toBeUndefined();
    // Neither raid has a boss off its route, so neither has the optional column.
    expect(BOARD_TEXT["onyxia-solo"].optional).toBeUndefined();
    expect(BOARD_TEXT["naxxramas-solo"].optional).toBeUndefined();
  });
});

describe("the lowest-health board (Onyxia's)", () => {
  const ony = boardRoute({ bosses: [{ entry: 10184, name: "Onyxia" }] });
  const killed = row("killed", attempt({ cleared: true, reason: "kill-target", timeToClearMs: 1_500_000, bosses: [10184], lastBossMs: 1_500_000, costUsd: 3 }));
  const low = row("low", attempt({ bosses: [], stoppedOn: { entry: 10184, lowestPct: 23.6 }, costUsd: 1 }));
  const high = row("high", attempt({ bosses: [], stoppedOn: { entry: 10184, lowestPct: 61 }, costUsd: 0.5 }));
  const nullPct = row("null-pct", attempt({ bosses: [], stoppedOn: { entry: 10184, lowestPct: null }, costUsd: 0.2 }));
  const nullStop = row("null-stop", attempt({ bosses: [], stoppedOn: null, costUsd: 0.3 }));
  const absent = row("absent", attempt({ bosses: [], costUsd: 0.4 }));

  test("its views are cost × health, the default, and cost × time; neither bosses view", () => {
    expect(dungeonViews(ony, true).map((v) => v.id)).toEqual(["cost-health", "cost-time"]);
    expect(dungeonViewParam(undefined, ony, true).id).toBe("cost-health");
    // An old address on a bosses view lands on the default.
    expect(dungeonViewParam("time-bosses", ony, true).id).toBe("cost-health");
    expect(isDefaultDungeonView(dungeonViewParam(undefined, ony, true))).toBe(true);
    expect(isDefaultDungeonView(dungeonViewParam("cost-time", ony, true))).toBe(false);
    // The other boards keep theirs, and never the health view.
    expect(dungeonViews(ROUTE).map((v) => v.id)).toEqual(["time-bosses", "cost-bosses", "cost-time"]);
    expect(dungeonViewParam("cost-health", ROUTE).id).toBe("time-bosses");
    expect(isDefaultDungeonView(dungeonViewParam(undefined, ROUTE))).toBe(true);
  });

  test("a kill reads 0, the rest their lowest health, and an attempt no client read sits in the no-read row, never 0 or 100", () => {
    const v = dungeonViewParam(undefined, ony, true);
    expect(v.y.caption).toBe("Onyxia's lowest health");
    expect(v.y.better).toBe("lower");
    const m = dungeonPoints([killed, low, high, nullPct, nullStop, absent], v);
    expect(m.points.map((p) => [p.model, p.x, p.y])).toEqual([
      ["killed", 3, 0],
      ["low", 1, 23.6],
      ["high", 0.5, 61],
      ["null-pct", 0.2, NO_READ],
      ["null-stop", 0.3, NO_READ],
      ["absent", 0.4, NO_READ],
    ]);
    expect(m.omitted).toEqual([]);
    expect(v.y.ticks!(61)).toEqual([0, 25, 50, 75, 100]);
    expect(v.y.ticks!(NO_READ)).toEqual([0, 25, 50, 75, 100, NO_READ]);
    expect([0, 25, 100, NO_READ].map(v.y.format)).toEqual(["kill", "25%", "100%", "no read"]);
  });

  test("a point in the no-read row stands on no front", () => {
    const v = dungeonViewParam(undefined, ony, true);
    const m = dungeonPoints([killed, low, high, nullPct], v);
    // The cheapest point is the unread one, and it would dominate on cost; it is not named.
    expect([...standingKeys(m.points, v)].map((k) => m.points.find((p) => p.key === k)!.model).sort()).toEqual(["high", "killed", "low"]);
  });

  test("the hover and the table read the kill and its time, the lowest health, or no read", () => {
    const v = dungeonViewParam(undefined, ony, true);
    const at = (r: ReturnType<typeof row>) => pointTitle(dungeonPoints([r], v).points[0]!, v);
    expect(at(killed)).toContain("Onyxia killed in 25m00s, $3");
    expect(at(low)).toContain("Onyxia at 24% at the lowest");
    expect(at(nullStop)).toContain("no read of Onyxia's health");
    expect(at(low)).not.toContain("bosses");
    expect(bossesHeader(true)).toBe("health");
    expect(bossesHeader()).toBe("bosses");
    expect([killed, low, nullPct, nullStop, absent].map((r) => bossesText(r.best, ony, true))).toEqual(["killed", "24%", "no read", "no read", "no read"]);
  });
});

describe("a board published before it carried its bosses", () => {
  test("counts with no denominator, names by entry, and still draws", () => {
    const old = boardRoute({});
    expect(old.size).toBeNull();
    expect(bossesText(attempt({ bosses: [644, 643] }), old)).toBe("2");
    expect(bossesTitle(attempt({ bosses: [644] }), old)).toBe("644");
    const v = dungeonViewParam(undefined, old);
    expect(v.y.caption).toBe("bosses killed on the route");
    expect(v.y.ticks!(3)).toEqual([0, 1, 2, 3]);
    expect(dungeonPoints([row("r", attempt({ bosses: [644], lastBossMs: 1 }))], v).points).toHaveLength(1);
  });

  test("a served route of seven reads as the board always has", () => {
    const v = dungeonViewParam(undefined, ROUTE);
    expect(v.hint).toBe("time from launch to the clear, or to the last boss against bosses killed, of 7 on the route");
    expect(v.y.ticks!(0)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(dungeonViewParam("cost-time", ROUTE).hint).toBe("the best attempt's cost (USD, log) against the time from launch to the clear, for the cleared attempts: all 7 bosses on the route");
  });
});
