/** The arena tab's wording (`src/lib/arena.ts`): the rating, the grid's cells, and what a round's mark and hover admit to. */

import { describe, expect, test } from "bun:test";
import type { ArenaRoundView, ArenaRowView } from "@viewer/api-types-arena";
import { ARENA_TAB, arenaParam, costText, costTitle, gridCell, intervalText, matchBadge, opensSet, ratingText, recordText, roundMark, roundTitle } from "../src/lib/arena";
import { DUNGEON_CHOICES, EPISODE_CHOICES } from "../src/lib/episodes";

const row = (key: string, over: Partial<ArenaRowView> = {}): ArenaRowView => ({
  key,
  model: `v/${key}`,
  effort: null,
  compactWindow: null,
  harness: "wrathbench",
  entrant: key,
  rating: { rating: 1612.4, lo: 1324, hi: 1900.8 },
  set: 0,
  provisional: true,
  matches: { w: 1, d: 0, l: 0 },
  rounds: { w: 2, d: 0, l: 1 },
  met: 1,
  owed: 0,
  cost: { usd: 3, perMatch: 3, estimated: false },
  against: {},
  ...over,
});
const round = (over: Partial<ArenaRoundView> = {}): ArenaRoundView => ({
  round: 1,
  map: "Nagrand Arena",
  mapId: 559,
  enteredAt: 940_000,
  startedAt: 1_000_000,
  endedAt: 1_090_000,
  start: { a: "gold", b: "green" },
  durationMs: 90_000,
  result: "a",
  reason: "server",
  stopped: null,
  absent: null,
  server: "a",
  agreement: "both",
  totals: { a: { damage: 52_000, healing: 9000 }, b: { damage: 31_000, healing: 8000 } },
  scored: 6,
  ...over,
});

describe("a row", () => {
  test("its rating is whole points with half the interval beside it; no match is a dash, never 1500", () => {
    expect([ratingText(row("p")), intervalText(row("p"))]).toEqual(["1612", "± 288"]);
    expect([ratingText({ rating: null }), intervalText({ rating: null })]).toEqual(["—", ""]);
  });

  test("its cost is a match's, and a missing price is a dash that says why", () => {
    expect(costText(row("p"))).toBe("$3.00");
    expect(costText(row("p", { cost: null }))).toBe("—");
    expect(costTitle(row("p", { cost: null }))).toContain("no price");
    expect(costTitle(row("p", { cost: null, matches: { w: 0, d: 0, l: 0 } }))).toBe("no counted match");
  });

  test("a set begins where the number changes, and the unrated begin none", () => {
    const rows = [row("p"), row("q"), row("r", { set: 1 }), row("s", { set: null })];
    expect(rows.map((_, i) => opensSet(rows, i))).toEqual([false, false, true, false]);
  });
});

describe("the grid", () => {
  test("a cell is the rounds, shaded by the match", () => {
    const against = { q: { matches: { w: 0, d: 0, l: 1 }, rounds: { w: 1, d: 0, l: 2 }, void: 0 } };
    expect(gridCell(row("p", { against }), row("q"))).toMatchObject({ text: "1–0–2", cls: "err" });
    expect(recordText({ w: 1, d: 2, l: 0 })).toBe("1–2–0");
  });

  test("owed, void, not met and a row's own square each read differently", () => {
    const voided = { q: { matches: { w: 0, d: 0, l: 0 }, rounds: { w: 0, d: 0, l: 0 }, void: 1 } };
    expect(gridCell(row("p"), row("q")).text).toBe("owed");
    expect(gridCell(row("p", { against: voided }), row("q"))).toMatchObject({ text: "void", cls: "warn" });
    expect(gridCell(row("p"), row("q", { owed: null })).text).toBe("—");
    expect(gridCell(row("p"), row("p")).text).toBe("");
  });
});

describe("a round", () => {
  test("a plain mark is two sides agreeing on a round played out; anything less is starred, no result is a question", () => {
    expect(roundMark(round()).text).toBe("W");
    expect(roundMark(round({ result: "b" })).text).toBe("L");
    expect(roundMark(round({ agreement: "one" })).text).toBe("W*");
    expect(roundMark(round({ reason: "cap", result: "draw", server: "b" })).text).toBe("D*");
    expect(roundMark(round({ result: null, reason: null, agreement: "disagree" })).text).toBe("?");
  });

  test("its hover keeps the winner the server named beside our draw, and says who was off the scoreboard", () => {
    expect(roundTitle(round({ reason: "cap", result: "draw", server: "b" }), "P", "Q", 3)).toBe("round 1: a draw · reached the time cap, where the server named Q · Nagrand Arena · 1m30s · damage 52,000 to 31,000 · healing 9,000 to 8,000");
    expect(roundTitle(round({ agreement: "one", scored: 4 }), "P", "Q", 3)).toContain("read from one side only");
    expect(roundTitle(round({ scored: 4 }), "P", "Q", 3)).toContain("4 of 6 characters");
    expect(roundTitle(round({ reason: "model-stopped", stopped: "a", result: "b", agreement: "none", server: null, totals: null, map: null, durationMs: null }), "P", "Q", 3)).toBe("round 1: Q won · P had stopped");
  });

  test("a match that counts nowhere says why", () => {
    expect(matchBadge({ void: { reason: "provider-refusal", side: "b", detail: "429" }, excluded: null }, "P", "Q")).toMatchObject({ text: "void", title: expect.stringContaining("a provider refused a side · Q · 429") });
    expect(matchBadge({ void: null, excluded: "one entrant on both sides" }, "P", "P")?.text).toBe("unrated");
    expect(matchBadge({ void: null, excluded: null }, "P", "Q")).toBeNull();
  });
});

test("the tab's address is no episode's", () => {
  expect(arenaParam("arena")).toBe(true);
  expect(arenaParam("e90")).toBe(false);
  expect([...EPISODE_CHOICES, ...DUNGEON_CHOICES] as string[]).not.toContain(ARENA_TAB);
});
