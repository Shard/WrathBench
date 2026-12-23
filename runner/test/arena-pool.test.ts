/** The arena pool: empty unless the operator names entrants, every unique pair owed one match, and the store's checks on the row. */

import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARENA_FORMAT } from "../src/arena-episode";
import { ARENA_MAP_IDS, arenaPairs, arenaPool } from "../src/arena-pool";
import { ConfigStore } from "../src/config-store";
import type { RosterModel } from "../src/roster-entry";
import { match } from "./fixtures/arena";

const entry = (name: string, over: Partial<RosterModel> = {}): RosterModel => ({ name, model: `v/${name}`, tier: "t0", ...over });
const ROSTER = [entry("p"), entry("q"), entry("r"), entry("p-high", { model: "v/p", effort: "high" })];
const owed = (names: string[], matches: Parameters<typeof arenaPairs>[1], matchesPerPair?: number) =>
  arenaPairs(arenaPool({ entrants: names, ...(matchesPerPair !== undefined ? { matchesPerPair } : {}) }, ROSTER), matches).flatMap((p) => Array.from({ length: p.owed }, () => `${p.a}-${p.b}`));

describe("the pool", () => {
  test("no row, and an empty one, enter nobody, whatever the roster holds", () => {
    expect(arenaPool(undefined, [entry("top", { tier: "t3" })])).toMatchObject({ entrants: [], refused: [] });
    expect(arenaPool({ entrants: [] }, ROSTER)).toMatchObject({ entrants: [], refused: [] });
  });

  test("a name off the roster, or a second of one entrant, is refused alone", () => {
    const twin = entry("p-again", { model: "v/p" });
    const read = arenaPool({ entrants: ["p", "gone", "p-again", "p-high"] }, [...ROSTER, twin]);
    expect(read.entrants.map((e) => e.name)).toEqual(["p", "p-high"]);
    expect(read.refused.map((r) => r.entrant)).toEqual(["gone", "p-again"]);
  });

  test("an entrant whose wiki setting differs from the first's is refused: their match could rate nobody", () => {
    const read = arenaPool({ entrants: ["p", "blind", "q"] }, [...ROSTER, entry("blind", { wiki: false })]);
    expect(read.entrants.map((e) => e.name)).toEqual(["p", "q"]);
    expect(read.refused).toEqual([{ entrant: "blind", reason: "plays without the wiki and p with it, which share no ladder" }]);
  });

  test("a row that does not read throws nothing and enters nobody", () => {
    for (const raw of ["p", [], { entrants: "p" }, { entrants: ["p"], tier: "t1" }]) expect(arenaPool(raw, ROSTER)).toMatchObject({ entrants: [], refused: [{ entrant: "arena" }] });
  });
});

describe("the pairs", () => {
  test("every unique pair owes one match, and a new entrant only its own", () => {
    expect(owed(["p", "q"], [])).toEqual(["p-q"]);
    const played = [match("m", "v/q", "v/p")];
    expect(owed(["p", "q"], played)).toEqual([]);
    expect(owed(["p", "q", "r"], played)).toEqual(["p-r", "q-r"]);
  });

  test("a void match fills nothing; a match of any series fills its pair, so a release owes nothing again", () => {
    expect(owed(["p", "q"], [match("m", "v/p", "v/q", [], { void: { reason: "harness-fault", side: null, detail: null } })])).toEqual(["p-q"]);
    expect(owed(["p", "q"], [match("m", { model: "v/p", version: "harness-0.5-9-gabcdef0" }, { model: "v/q", version: "harness-0.5-9-gabcdef0" })])).toEqual([]);
  });

  test("a match of an earlier format fills nothing: every pair owes one of the format played now, and first goes by those alone", () => {
    const old = match("m", "v/p", "v/q", ["a", "a", "a"], { episode: "arena" });
    expect(owed(["p", "q"], [old])).toEqual(["p-q"]);
    const pool = arenaPool({ entrants: ["p", "q"] }, ROSTER);
    expect(arenaPairs(pool, [old])).toEqual(arenaPairs(pool, []));
    expect(owed(["p", "q"], [old, match("n", "v/p", "v/q")])).toEqual([]);
  });

  test("a match that overrode its episode is unrated, and fills nothing either", () => {
    expect(owed(["p", "q"], [match("m", "v/p", { model: "v/q", tuple: { episodeOverride: true } })])).toEqual(["p-q"]);
  });

  test("matches a pair is one setting: absent it is 1, and a pool played out owes nothing until it is raised", () => {
    const all = [match("m1", "v/p", "v/q"), match("m2", "v/p", "v/r"), match("m3", "v/r", "v/q")];
    expect(arenaPool({ entrants: ["p", "q", "r"] }, ROSTER).matchesPerPair).toBe(1);
    expect(owed(["p", "q", "r"], all)).toEqual([]);
    expect(owed(["p", "q", "r"], all, 1)).toEqual([]);
    expect(owed(["p", "q", "r"], all, 2)).toEqual(["p-q", "p-r", "q-r"]);
  });

  test("the next match is the last one turned round; one that did not count is played again as it was", () => {
    const next = (matches: Parameters<typeof arenaPairs>[1], names = ["p", "q"]) => arenaPairs(arenaPool({ entrants: names, matchesPerPair: 4 }, ROSTER), matches)[0]!.next;
    const lost = (a: string, b: string) => match("lost", a, b, [], { void: { reason: "harness-fault", side: null, detail: null } });
    const [pq, qp] = [match("m1", "v/p", "v/q"), match("m2", "v/q", "v/p")];
    // The letter stays, so the entrant sent in first turns with the sides.
    expect(next([])).toEqual({ a: "p", b: "q", first: "b" });
    expect(next([pq])).toEqual({ a: "q", b: "p", first: "b" });
    expect(next([pq, qp])).toEqual({ a: "p", b: "q", first: "b" });
    expect(next([pq, lost("v/q", "v/p")])).toEqual({ a: "q", b: "p", first: "b" });
    expect(next([lost("v/p", "v/q")])).toEqual({ a: "p", b: "q", first: "b" });
    // The pool named the other way round since: it is the match that is turned, not the pool's order.
    expect(next([pq], ["q", "p"])).toEqual({ a: "q", b: "p", first: "b" });
  });

  test("a match that began before countFrom is as if never played", () => {
    const at = (countFrom: string) => arenaPairs(arenaPool({ entrants: ["p", "q"], countFrom }, ROSTER), [match("old", "v/p", "v/q", [], { startedAt: Date.parse("2030-01-02T00:00:00Z") })])[0]!;
    expect(at("2030-01-02T00:00:00Z")).toMatchObject({ owed: 0, played: ["old"] });
    expect(at("2030-01-02T00:00:01Z")).toMatchObject({ owed: 1, played: [], next: { a: "p", b: "q" } });
    expect(arenaPool({ entrants: ["p"], countFrom: "yesterday" }, ROSTER)).toMatchObject({ entrants: [], refused: [{ entrant: "arena" }] });
  });

  test("no row narrows the arenas: the directive says a match is on all five", () => {
    expect(arenaPool({ entrants: ["p"], maps: [559, 562, 572] }, ROSTER)).toMatchObject({ entrants: [], refused: [{ entrant: "arena" }] });
    expect(ARENA_MAP_IDS).toHaveLength(ARENA_FORMAT.rounds);
  });

  test("an effort is another entrant, so two of one model owe each other", () => {
    expect(owed(["p", "p-high", "q"], [match("m", { model: "v/p", effort: "high" }, "v/q")])).toEqual(["p-p-high", "p-q"]);
  });
});

describe("the store", () => {
  const store = () => {
    const s = new ConfigStore(join(mkdtempSync(join(tmpdir(), "wb-arena-pool-")), "config.sqlite"), { env: {} });
    s.seed({ roster: { p: { model: "v/p", tier: "t0" }, q: { model: "v/q", tier: "t0" } }, queue: [] });
    return s;
  };

  test("takes a pool of roster names, renders it, and lets it go", () => {
    const s = store();
    expect(s.render()["arena"]).toBeUndefined();
    s.put("arena", { entrants: ["p", "q"] });
    expect(s.render()["arena"]).toEqual({ entrants: ["p", "q"] });
    s.put("arena", undefined);
    expect(s.render()["arena"]).toBeUndefined();
    s.close();
  });

  test("refuses a name off the roster, one twice, and any other key", () => {
    const s = store();
    expect(() => s.put("arena", { entrants: ["p", "z"] })).toThrow("z is not on the roster");
    expect(() => s.put("arena", { entrants: ["p", "p"] })).toThrow("names p twice");
    expect(() => s.put("arena", { entrants: ["p"], rounds: 5 })).toThrow("arena must be an object");
    s.close();
  });

  test("an entrant dropped from the roster blocks no other edit, nor the export's restore", () => {
    const s = store();
    s.put("arena", { entrants: ["p", "q"] });
    s.put("roster/q", undefined);
    s.put("roster/p", { model: "v/p", tier: "t1" });
    const doc = s.render();
    s.close();
    const again = store();
    again.seed(doc, { force: true });
    expect(again.render()["arena"]).toEqual({ entrants: ["p", "q"] });
    again.close();
  });
});
