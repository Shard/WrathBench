/** The arena match row: what a round's readings give, what a row may not say, the write-once file, and the row checked against its runs. */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { arenaMatchSchema, matchDisagreements, readArenaMatches, readingOf, roundOf, serverRead, writeArenaMatch, type ArenaMatch } from "../src/arena-match";
import { listRuns } from "../src/run-list";
import { GUIDS, match, reading } from "./fixtures/arena";

const problems = (m: unknown): string => arenaMatchSchema.safeParse(m).error?.issues.map((i) => i.message).join("; ") ?? "";
const seen = { startedAt: 1, endedAt: 2 };

describe("a round's readings", () => {
  test("the winner is a side, whichever colour it was dealt", () => {
    for (const colour of ["gold", "green"] as const) {
      expect(serverRead({ a: reading("a", "b", colour), b: reading("b", "b", colour) })).toMatchObject({ agreement: "both", server: "b", start: { a: colour } });
    }
  });

  test("neither side named is the server's draw", () => {
    expect(roundOf(1, { a: reading("a", null), b: reading("b", null) }, seen, null)).toMatchObject({ server: "draw", ruling: { reason: "server", result: "draw" } });
  });

  test("one side's reading is enough, and says it is one side's", () => {
    const r = roundOf(1, { a: null, b: reading("b", "a", "green") }, seen, null);
    expect(r).toMatchObject({ agreement: "one", server: "a", start: { a: "green", b: "gold" }, ruling: { reason: "server", result: "a" } });
  });

  test("two that contradict, or none, give no result and no ruling", () => {
    expect(roundOf(1, { a: reading("a", "a"), b: reading("b", "b") }, seen, null)).toMatchObject({ agreement: "disagree", server: null, ruling: null });
    // Both cannot have held one room.
    expect(serverRead({ a: reading("a", "a", "gold"), b: reading("b", "a", "green") }).agreement).toBe("disagree");
    expect(roundOf(1, { a: null, b: null }, seen, null)).toMatchObject({ agreement: "none", server: null, ruling: null });
  });

  test("a capped round is a draw, and keeps the winner the server named", () => {
    expect(roundOf(1, { a: reading("a", "b"), b: reading("b", "b") }, seen, "cap")).toMatchObject({ server: "b", ruling: { reason: "cap", result: "draw" } });
  });

  test("a side that stopped loses; both, and it is a draw", () => {
    const bare = { a: null, b: null };
    expect(roundOf(1, bare, seen, { stopped: "a" }).ruling).toMatchObject({ result: "b" });
    expect(roundOf(1, bare, seen, { stopped: "both" }).ruling).toMatchObject({ result: "draw" });
  });
});

describe("the scoreboard packet", () => {
  const packet = { ended: true, winner: 1, teams: [], players: [{ guid: "11", arenaFaction: 1, killingBlows: 1, damage: 5, healing: 0 }, { guid: "21", arenaFaction: 0, killingBlows: 0, damage: 4, healing: 9 }] };
  test("is read from the side's own characters", () => {
    expect(readingOf(packet, GUIDS.b, null)).toMatchObject({ colour: "green", winner: "gold", scoreboard: [{ guid: "11", colour: "gold" }, { guid: "21", healing: 9 }] });
    expect(readingOf({ ...packet, winner: 2 }, GUIDS.a, null)?.winner).toBeNull();
  });
  test("is no reading without one of them, mid-round, or malformed", () => {
    expect(readingOf(packet, ["99"], null)).toBeNull();
    expect(readingOf({ ...packet, ended: false }, GUIDS.a, null)).toBeNull();
    expect(readingOf({ winner: 1 }, GUIDS.a, null)).toBeNull();
  });
});

describe("a row", () => {
  test("holds a played match, a stop, a cap and a void one cut short", () => {
    expect(problems(match("m", "x", "y", ["a", "cap", "b"]))).toBe("");
    expect(problems(match("m", "x", "y", ["a", "b-stopped", "b-stopped"]))).toBe("");
    expect(problems(match("m", "x", "y", ["a"], { void: { reason: "provider-refusal", side: "a", detail: null } }))).toBe("");
  });

  test("is refused where it contradicts itself", () => {
    expect(problems(match("m", "x", "y", ["a", "a"]))).toContain("2 of 3 rounds");
    expect(problems(match("m", "x", "y", ["a", "b-stopped", "a"]))).toContain("had stopped in an earlier round");
    const edit = (f: (m: ArenaMatch) => void): string => {
      const m = structuredClone(match("m", "x", "y"));
      f(m);
      return problems(m);
    };
    expect(edit((m) => (m.rounds[0]!.server = "b"))).toContain("its readings give both/a");
    expect(edit((m) => (m.rounds[0]!.ruling = { reason: "server", result: "b" }))).toContain("on the server's word");
    expect(edit((m) => (m.rounds[0]!.ruling = null))).toContain("has no ruling");
    expect(edit((m) => (m.rounds[0]!.start = { a: "green", b: "gold" }))).toContain("colours");
    expect(edit((m) => (m.sides.b.runId = m.sides.a.runId))).toContain("one run");
    expect(edit((m) => m.sides.b.roster.pop())).toContain("the format is 3 a side");
    expect(edit((m) => (m.sides.b.roster[0]!.class = 9))).toContain("mirror match");
    expect(edit((m) => ((m as { v: number }).v = 2))).not.toBe("");
    expect(edit((m) => ((m as unknown as Record<string, unknown>)["rating"] = 1500))).not.toBe("");
  });
});

describe("the file", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "wb-arena-"));

  test("is written once: the same row again is nothing, another is refused, and no part-written file is left", () => {
    const d = dir();
    const m = match("m1", "x", "y");
    expect(writeArenaMatch(d, m)).toBe("written");
    expect(writeArenaMatch(d, m)).toBe("unchanged");
    expect(() => writeArenaMatch(d, match("m1", "x", "y", ["b", "b", "b"]))).toThrow("written once");
    expect(() => writeArenaMatch(d, match("m2", "x", "y", ["a"]))).toThrow("1 of 3 rounds");
    expect(() => writeArenaMatch(d, { ...m, id: "../m" })).toThrow("match id");
    expect(readdirSync(d)).toEqual(["arena-match-m1.json"]);
    expect(readArenaMatches(d)).toEqual({ matches: [m], refused: [] });
  });

  test("one that does not read is named, the rest stand, and none is a run", () => {
    const d = dir();
    writeArenaMatch(d, match("m2", "x", "y", undefined, { startedAt: 2000 }));
    writeArenaMatch(d, match("m1", "x", "y", undefined, { startedAt: 3000 }));
    writeFileSync(join(d, "arena-match-bad.json"), "{");
    writeFileSync(join(d, "arena-match-moved.json"), JSON.stringify(match("m9", "x", "y")));
    writeFileSync(join(d, "fleet-x.jsonl"), "");
    const read = readArenaMatches(d);
    expect(read.matches.map((m) => m.id)).toEqual(["m2", "m1"]);
    expect(read.refused.map((r) => r.file)).toEqual(["arena-match-bad.json", "arena-match-moved.json"]);
    expect(listRuns(d)).toEqual([]);
    expect(readArenaMatches(join(d, "nowhere"))).toEqual({ matches: [], refused: [] });
  });
});

describe("a row against its two runs", () => {
  const m = match("m", "x", "y", ["a", "cap", "b"]);
  const evidence = (s: "a" | "b") => ({ runId: m.sides[s].runId, model: m.sides[s].model, tuple: { ...m.sides[s].tuple, resolvedModel: "seen-later" }, readings: m.rounds.map((r) => r.readings[s]) });

  test("agrees with the records it was made from", () => {
    expect(matchDisagreements(m, { a: evidence("a"), b: evidence("b") })).toEqual([]);
  });

  test("names what they do not say", () => {
    const b = { ...evidence("b"), model: "z", tuple: { ...m.sides.b.tuple, effort: "high" }, readings: [null, m.rounds[1]!.readings.b] };
    expect(matchDisagreements(m, { a: evidence("a"), b })).toEqual(["side b's run is z, the row says y", "side b's tuple is not its run's", "round 1: side b's reading is not its run's", "round 3: side b's reading is not its run's"]);
  });
});
