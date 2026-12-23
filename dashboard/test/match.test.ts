/** An arena match's replay (`src/lib/match.ts`): whose track is whose, how its bar is cut to the fights, one still being played, and what a missing reading leaves. */

import { describe, expect, test } from "bun:test";
import type { ArenaMatchView, ArenaPlayingView, ArenaResponse, ArenaRoundView } from "@viewer/api-types-arena";
import { FIGHT_DOWN } from "@viewer/encounters";
import type { TrackResponse } from "../src/api/client";
import { createRoot, createSignal } from "solid-js";
import { cutAxis, cutTimeline } from "../src/lib/cutaxis";
import { LEAD_MS, TAIL_MS, axisOf, leftBy, loadMatch, matchOfRun, matchReplayOf, reloadMatch, roundAt } from "../src/lib/match";
import { createTimeline } from "../src/lib/timelinestore";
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

  test("keeps each round with its lead and tail, and nothing of the preparation, the breaks or what follows", () => {
    const m = matchReplayOf({ match: match([round(1), round(2)]), a: "p", b: "q" }, sides(), 3);
    expect(m.axis(400_000)!.kept).toEqual([{ from: 95_000, to: 164_000 }, { from: 195_000, to: 264_000 }]);
    // The start room is the round's, though the bar cuts it; a round with nobody seen entering begins just before its gates.
    expect([m.roundAt(79_000)?.round, m.roundAt(81_000)?.round, m.roundAt(170_000)?.round, m.roundAt(263_000)?.round]).toEqual([undefined, 1, undefined, 2]);
    const unseen = matchReplayOf({ match: match([round(1, { enteredAt: null })]), a: "p", b: "q" }, sides(), 3);
    expect([unseen.roundAt(94_000), unseen.roundAt(96_000)?.round]).toEqual([null, 1]);
    expect(axisOf([{ from: null, to: null }], 10)).toBeNull();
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
    const body = { ladders: [{ rows: [], matches: [match([round(1)])] }], playing: [], format: null } as unknown as ArenaResponse;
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

describe("a match being played", () => {
  const live = (rounds: ArenaRoundView[]): ArenaPlayingView => ({
    id: "m1",
    startedAt: 0,
    size: 3,
    a: { runId: "run-a", characters: ["Ann", "Abe", "Ada"], model: "v/p", effort: "high" },
    b: { runId: "run-b", characters: ["Bob", "Bea", "Ben"], model: "v/q", effort: null },
    rounds,
  });
  const open = { result: null, reason: null, endedAt: null, durationMs: null, agreement: "none" } as const;
  const client = (body: () => Partial<ArenaResponse>, tracks: { n: number } = { n: 0 }) => ({
    arena: async () => ({ ladders: [], playing: [], format: null, ...body() }) as unknown as ArenaResponse,
    track: async (id: string) => {
      tracks.n++;
      if (!id.includes("~")) return { ...track(id, ""), fanout: (id === "run-a" ? ["Ann", "Abe", "Ada"] : ["Bob", "Bea", "Ben"]).map((c) => ({ id: `${id}~${c}`, character: c })) } as unknown as TrackResponse;
      return track(id.split("~")[0]!, id.split("~")[1]!);
    },
  });

  test("a side's run is found before any row exists, and both sides load under their models' names", async () => {
    const body = { playing: [live([])] };
    expect(matchOfRun({ ladders: [], ...body }, "run-b")).toBe("m1");
    const m = (await loadMatch(client(() => body), "m1"))!;
    expect([m.playing, m.tracks.length, m.sides.b.runId]).toEqual([true, 6, "run-b"]);
    expect(m.sides.a.name).toEndWith("· high");
    // Nothing to lay out before the first gates, whatever is recorded.
    expect(m.axis(90_000)).toBeNull();
    expect(matchReplayOf({ match: { ...live([round(1, { ...open, startedAt: null })]), endedAt: null }, a: "p", b: "q" }, sides(), 3).axis(90_000)).toBeNull();
  });

  test("the round being fought runs to the newest moment, says so, and has an open band", () => {
    const m = matchReplayOf({ match: { ...live([round(1), round(2, open)]), endedAt: null }, a: "p", b: "q" }, sides(), 3);
    expect(m.axis(230_000)!.kept.at(-1)).toEqual({ from: 200_000 - LEAD_MS, to: 230_000 });
    expect(m.rounds.map((r) => r.text)).toEqual(["1 · Nagrand Arena · A won", "2 · Nagrand Arena · being fought"]);
    expect(m.bands[1]).toEqual({ from: 200_000, to: null, outcome: null });
    expect(m.roundAt(229_000)?.round).toBe(2);
    expect(m.leftBy(1, 229_000)).toBe(false);
  });

  test("asked again: nothing new costs no track, a ruled round and the row that ends it do", async () => {
    let body: Partial<ArenaResponse> = { playing: [live([round(1, open)])] };
    const tracks = { n: 0 };
    const c = client(() => body, tracks);
    const first = (await loadMatch(c, "m1"))!;
    const loaded = tracks.n;
    expect(await reloadMatch(c, first)).toBeNull();
    // Its job is gone and its row not written yet: what is on screen stays.
    body = {};
    expect(await reloadMatch(c, first)).toBeNull();
    expect(tracks.n).toBe(loaded);
    body = { playing: [live([round(1)])] };
    const second = (await reloadMatch(c, first))!;
    expect([second.playing, second.rounds[0]!.to]).toEqual([true, 160_000]);
    body = { ladders: [{ rows: [], matches: [match([round(1)])] }] as unknown as ArenaResponse["ladders"] };
    expect((await reloadMatch(c, second))!.playing).toBe(false);
  });

  test("a character whose track was not there yet is asked for until it is, and one that fails keeps the track it had", async () => {
    const body = { playing: [live([round(1, open)])] };
    const c = client(() => body);
    const without = (id: string) => ({ ...c, track: async (x: string) => (x === id ? Promise.reject(new Error("gone")) : c.track(x)) });
    const five = (await loadMatch(without("run-b~Bea"), "m1"))!;
    expect(five.tracks).toHaveLength(5);
    const six = (await reloadMatch(c, five))!;
    expect(six.tracks).toHaveLength(6);
    body.playing = [live([round(1)])];
    expect((await reloadMatch(without("run-b~Bea"), six))!.tracks).toHaveLength(6);
    expect((await reloadMatch(without("run-b"), six))!.tracks).toHaveLength(6);
  });
});

describe("the cut axis", () => {
  const axis = cutAxis([{ from: 1_000, to: 5_000 }, { from: 20_000, to: 26_000 }, { from: 90_000, to: 91_000 }])!;

  test("maps every kept time to fight time and back", () => {
    expect([axis.total, axis.seams]).toEqual([11_000, [4_000, 10_000]]);
    for (const [real, at] of [[1_000, 0], [4_999, 3_999], [20_000, 4_000], [25_999, 9_999], [90_000, 10_000], [91_000, 11_000]] as const) {
      expect([real, axis.cut(real), axis.real(at)]).toEqual([real, at, real]);
    }
  });

  test("a time that was cut is the next round's start; one outside the match is its nearer end", () => {
    for (const [ts, landed] of [[0, 1_000], [3_000, 3_000], [6_000, 20_000], [89_999, 90_000], [500_000, 91_000]] as const) expect([ts, axis.land(ts), axis.real(axis.cut(ts))]).toEqual([ts, landed, landed]);
    // The seam itself is the later round's: playback crosses it with no time between.
    expect([axis.cut(5_000), axis.real(4_000)]).toEqual([4_000, 20_000]);
    expect([axis.real(-5), axis.real(99_999)]).toEqual([1_000, 91_000]);
  });

  test("marks inside a round move with it, one in a cut is dropped, and an open band stays open", () => {
    const mark = (ts: number) => ({ ts, kind: "death", role: "event", label: "x" }) as const;
    expect(axis.marks([mark(2_000), mark(10_000), mark(21_000)]).map((m) => m.ts)).toEqual([1_000, 5_000]);
    expect(axis.bands([{ from: 21_000, to: null, outcome: null }])).toEqual([{ from: 5_000, to: null, outcome: null }]);
  });

  test("nothing kept is no axis, and stretches that would overlap are laid once", () => {
    expect(cutAxis([])).toBeNull();
    expect(cutAxis([{ from: 5, to: 5 }])).toBeNull();
    expect(cutAxis([{ from: 0, to: 10 }, { from: 8, to: 20 }])!.total).toBe(20);
    // A real break is longer than a tail and a lead.
    expect(LEAD_MS + TAIL_MS).toBeLessThan(120_000);
  });

  test("the bar over it reads and moves the page's own cursor, which stays real time", () => {
    createRoot((dispose) => {
      const [kept] = createSignal(axis);
      const tl = createTimeline({ span: () => ({ from: 1_000, to: 91_000 }), external: true });
      const bar = cutTimeline(tl, kept, { live: () => false, following: () => false, join: () => {} });
      expect(bar.span()).toEqual({ from: 0, to: 11_000 });
      bar.seek(6_000, "timeline");
      expect([tl.at(), bar.at(), tl.focus(), bar.focus()]).toEqual([22_000, 6_000, 22_000, 6_000]);
      bar.setPlaying(true);
      expect([tl.playing(), bar.zoomable()]).toEqual([true, false]);
      dispose();
    });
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
