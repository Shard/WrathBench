/** An arena match's replay (`src/lib/match.ts`): whose track is whose, what playback passes over, and what a missing reading leaves. */

import { describe, expect, test } from "bun:test";
import type { ArenaMatchView, ArenaResponse, ArenaRoundView } from "@viewer/api-types-arena";
import { FIGHT_DOWN } from "@viewer/encounters";
import type { TrackResponse } from "../src/api/client";
import { breaksOf, leftBy, loadMatch, matchOfRun, matchReplayOf, roundAt } from "../src/lib/match";
import { arenaView, project } from "../src/lib/mapview";
import { ARENA_BOUNDS } from "@viewer/worldmap";
import { memberClass, memberClasses, seatIndex, seatOf } from "../src/lib/party";

const round = (n: number, over: Partial<ArenaRoundView> = {}): ArenaRoundView => ({
  round: n,
  map: "Nagrand Arena",
  mapId: 559,
  enteredAt: n * 100_000 - 20_000,
  startedAt: n * 100_000,
  endedAt: n * 100_000 + 60_000,
  start: null,
  durationMs: 60_000,
  result: "a",
  reason: "server",
  stopped: null,
  absent: null,
  server: "a",
  agreement: "both",
  totals: null,
  scored: 6,
  ...over,
});
const match = (rounds: ArenaRoundView[]): ArenaMatchView =>
  ({
    id: "m1",
    startedAt: 0,
    endedAt: 400_000,
    a: { key: "p", runId: "run-a", characters: ["Ann", "Abe", "Ada"] },
    b: { key: "q", runId: "run-b", characters: ["Bob", "Bea", "Ben"] },
    rounds,
    result: null,
    void: null,
  }) as unknown as ArenaMatchView;
const track = (run: string, name: string, over: Partial<TrackResponse> = {}): TrackResponse =>
  ({ runId: `${run}~${name}`, characterName: name, startedAt: 0, endedAt: 400_000, live: false, points: [], events: [], segments: [], marks: [], ...over }) as unknown as TrackResponse;
const sides = (over: Record<string, Partial<TrackResponse>> = {}) => ({
  a: ["Ann", "Abe", "Ada"].map((n) => track("run-a", n, over[n])),
  b: ["Bob", "Bea", "Ben"].map((n) => track("run-b", n, over[n])),
});

describe("a match's replay", () => {
  test("a character's seat is its side and its place in the roster, whoever else has no track", () => {
    const s = sides();
    const m = matchReplayOf({ match: match([round(1)]), a: "p", b: "q" }, { a: s.a, b: s.b.slice(2) }, 3);
    expect(m.seats.get("run-a~Ann")).toBe(seatIndex("a", 0));
    expect(m.seats.get("run-b~Ben")).toBe(seatIndex("b", 2));
    expect(m.play.runId).toBe("match:m1");
  });

  test("opens at the first gates, and passes over the preparation, each break and what follows", () => {
    const m = matchReplayOf({ match: match([round(1), round(2)]), a: "p", b: "q" }, sides(), 3);
    expect(m.start).toBe(100_000);
    expect(m.idle).toEqual([{ from: 0, to: 95_000 }, { from: 164_000, to: 195_000 }, { from: 264_000, to: 400_000 }]);
    // The start room is the round's, though playback passes over it; a round with nobody seen entering begins just before its gates.
    expect([m.roundAt(79_000)?.round, m.roundAt(81_000)?.round, m.roundAt(170_000)?.round, m.roundAt(263_000)?.round]).toEqual([undefined, 1, undefined, 2]);
    const unseen = matchReplayOf({ match: match([round(1, { enteredAt: null })]), a: "p", b: "q" }, sides(), 3);
    expect([unseen.roundAt(94_000), unseen.roundAt(96_000)?.round]).toEqual([null, 1]);
    expect(breaksOf([{ from: null, to: null }], 0, 10)).toEqual([]);
  });

  test("a round's mark says its result; one nobody timed has a chip and no mark", () => {
    const m = matchReplayOf({ match: match([round(1), round(2, { result: "draw", mapId: 617 }), round(3, { result: null, startedAt: null, endedAt: null, mapId: null })]), a: "p", b: "q" }, sides(), 3);
    expect(m.marks.filter((x) => x.kind === "round").map((x) => x.label)).toEqual(["round 1 · Nagrand Arena · A won", "round 2 · Dalaran Sewers · draw"]);
    expect(m.bands.map((b) => b.outcome)).toEqual(["a", "draw"]);
    expect(m.rounds[2]).toMatchObject({ from: null, map: null, text: "3 · no result" });
  });

  test("the sides keep their seats, colours and results while the first side in alternates", () => {
    const gold = { a: "gold", b: "green" } as const;
    const green = { a: "green", b: "gold" } as const;
    const m = matchReplayOf({ match: match([round(1, { start: gold }), round(2, { start: green, result: "b" }), round(3, { start: gold })]), a: "p", b: "q" }, sides(), 3);
    expect(m.rounds.map((r) => r.text)).toEqual(["1 · Nagrand Arena · A won", "2 · Nagrand Arena · B won", "3 · Nagrand Arena · A won"]);
    expect(m.bands.map((b) => b.outcome)).toEqual(["a", "b", "a"]);
    expect([...m.seats.values()]).toEqual((["a", "b"] as const).flatMap((s) => [0, 1, 2].map((i) => seatIndex(s, i))));
  });

  test("a round the row names no arena for takes the one the tracks stand in", () => {
    const at = (map: number, ts: number) => ({ ts, map, x: 0, y: 0, z: 0, o: 0 }) as unknown as TrackResponse["points"][number];
    const m = matchReplayOf({ match: match([round(1, { mapId: null })]), a: "p", b: "q" }, sides({ Ann: { points: [at(0, 100_100), at(618, 101_000), at(618, 102_000), at(559, 170_000)] } }), 3);
    expect(m.rounds[0]!.map).toBe(618);
  });

  test("a death is marked once, by name and tag, and not outside a round", () => {
    const flags = [[110_000, FIGHT_DOWN], [111_000, FIGHT_DOWN], [120_000, 0], [180_000, FIGHT_DOWN]];
    const m = matchReplayOf({ match: match([round(1)]), a: "p", b: "q" }, sides({ Bea: { fight: { flags } as unknown as NonNullable<TrackResponse["fight"]> } }), 3);
    expect(m.marks.filter((x) => x.kind === "death")).toEqual([{ ts: 110_000, kind: "death", role: "event", label: "B2 Bea died" }]);
  });

  test("a record that stops well before the match does is a character that left; one that ends with it is not", () => {
    expect([leftBy(200_000, 199_000, 400_000), leftBy(200_000, 210_000, 400_000), leftBy(395_000, 400_000, 400_000), leftBy(null, 1, 400_000)]).toEqual([false, true, false, false]);
    expect(roundAt([], 5)).toBeNull();
  });

  test("loads both runs' characters in roster order, a failed track left out, and an unknown id is null", async () => {
    const body = { ladders: [{ rows: [], matches: [match([round(1)])] }], format: null } as unknown as ArenaResponse;
    const client = {
      arena: async () => body,
      track: async (id: string) => {
        if (id === "run-b~Bea") throw new Error("gone");
        if (!id.includes("~")) return { ...track(id, ""), fanout: (id === "run-a" ? ["Ada", "Ann", "Abe"] : ["Bob", "Bea", "Ben"]).map((c) => ({ id: `${id}~${c}`, character: c })) } as unknown as TrackResponse;
        return track(id.split("~")[0]!, id.split("~")[1]!);
      },
    };
    expect((await loadMatch(client, "m1"))!.tracks.map((t) => t.characterName)).toEqual(["Ann", "Abe", "Ada", "Bob", "Ben"]);
    expect(await loadMatch(client, "nope")).toBeNull();
    expect([matchOfRun(body, "run-b"), matchOfRun(body, "other")]).toEqual(["m1", null]);
  });
});

describe("a side's looks", () => {
  test("six characters have six classes, a party's member keeps its own, and every class has a colour in both themes", async () => {
    const six = (["a", "b"] as const).flatMap((s) => [0, 1, 2].map((i) => memberClass(seatIndex(s, i))));
    expect(six).toEqual(["side-a-1", "side-a-2", "side-a-3", "side-b-1", "side-b-2", "side-b-3"]);
    expect([memberClass(0), seatOf(0), seatOf(seatIndex("b", 1))]).toEqual(["member-1", null, { side: "b", slot: 1 }]);
    const css = await Bun.file(new URL("../src/styles.css", import.meta.url)).text();
    for (const c of memberClasses()) {
      expect([c, css.split(`--${c}:`).length - 1]).toEqual([c, 2]);
      expect(css).toContain(`.swatch.${c} {`);
    }
  });
});

describe("an arena's frame", () => {
  test("holds the whole arena clear of the strips, on a desktop and on a phone", () => {
    for (const [w, h] of [[1100, 800], [390, 420]] as const) {
      for (const [id, b] of Object.entries(ARENA_BOUNDS)) {
        const v = arenaView({ w, h }, Number(id))!;
        for (const x of b.x) for (const y of b.y) {
          const p = project(v, x, y);
          expect([id, p.sx >= 0 && p.sx <= w && p.sy >= 40 && p.sy <= h - 70]).toEqual([id, true]);
        }
        // Closer than a character is ever framed.
        expect(v.scale).toBeGreaterThan(2);
      }
    }
    expect(arenaView({ w: 100, h: 100 }, 0)).toBeNull();
  });
});
