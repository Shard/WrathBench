/**
 * The arena ladder's derivation (`arena.ts`) and its route (`api-arena.ts`)
 * over the invented ladder (`infra/fixtures/arena-ladder.ts`): what a table
 * pools and refuses to, what a void and a capped match do, and that a public
 * handle and a publisher pass carry nothing of it.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FX_ARENA_SENTINEL, writeArenaFixture } from "../../infra/fixtures/arena-ladder";
import { arenaPool } from "../../runner/src/arena-pool";
import type { ArenaMatch } from "../../runner/src/arena-match";
import type { RosterModel } from "../../runner/src/roster-entry";
import { match, reading } from "../../runner/test/fixtures/arena";
import { createApi } from "../api";
import type { TrackResponse } from "../api-types";
import type { ArenaResponse } from "../api-types-arena";
import { readArenaPlaying } from "../api-arena";
import { arenaView, playingView, shareOf } from "../arena";
import { FIGHT_DOWN } from "../encounters";
import { createRenderer } from "../snapshot";

const roster = (...names: string[]): RosterModel[] => names.map((n) => ({ name: n, model: `v/${n}`, tier: "t0" }));
function view(matches: ArenaMatch[], o: { pool?: string[]; countFrom?: string; usd?: Record<string, number | null> } = {}): ArenaResponse {
  const names = o.pool ?? [];
  return arenaView({
    now: 0,
    matches,
    refused: [],
    pool: arenaPool({ entrants: names, ...(o.countFrom === undefined ? {} : { countFrom: o.countFrom }) }, roster(...names)),
    series: "1.0",
    costOf: (id) => {
      const usd = o.usd === undefined ? 1 : o.usd[id];
      return usd == null ? null : { usd, basis: "reported", asIfMetered: false };
    },
  });
}
const row = (v: ArenaResponse, model: string, ladder = 0) => v.ladders[ladder]!.rows.find((r) => r.model === `v/${model}`)!;

describe("a table", () => {
  test("a match counts once for each side, its rounds beside it, and a cap is half a round", () => {
    const m = match("m", "v/p", "v/q", ["a", "cap", "b"]);
    expect(shareOf(m)).toBe(0.5);
    expect(shareOf(match("m", "v/p", "v/q", ["a", "a", "b"]))).toBeCloseTo(2 / 3);
    const v = view([m, match("n", "v/r", "v/p", ["b", "b", "a"])]);
    expect(row(v, "p")).toMatchObject({ matches: { w: 1, d: 1, l: 0 }, rounds: { w: 3, d: 1, l: 2 }, met: 2, provisional: true });
    expect(row(v, "r")).toMatchObject({ matches: { w: 0, d: 0, l: 1 }, rounds: { w: 1, d: 0, l: 2 }, met: 1 });
    expect(row(v, "p").against[row(v, "r").key]).toEqual({ matches: { w: 1, d: 0, l: 0 }, rounds: { w: 2, d: 0, l: 1 }, void: 0 });
    expect(v.ladders[0]!.rows.map((r) => r.model)).toEqual(["v/p", "v/q", "v/r"]);
  });

  test("a pair met both ways round is one square of the grid and one pair of the rating", () => {
    const one = match("one", "v/p", "v/q", ["a", "a", "b"]);
    const turned = view([one, match("two", "v/q", "v/p", ["b", "b", "a"])], { pool: ["p", "q"] });
    const same = view([one, match("two", "v/p", "v/q", ["a", "a", "b"])], { pool: ["p", "q"] });
    expect(row(turned, "p").against[row(turned, "q").key]).toEqual({ matches: { w: 2, d: 0, l: 0 }, rounds: { w: 4, d: 0, l: 2 }, void: 0 });
    for (const m of ["p", "q"]) {
      const [t, s] = [row(turned, m), row(same, m)];
      expect(t.rating!.rating).toBeCloseTo(s.rating!.rating, 6);
      expect(t.rating!.lo).toBeCloseTo(s.rating!.lo, 6);
    }
    expect(turned.pool.owed).toEqual([]);
  });

  test("a void match is listed and counts nowhere, its cost included", () => {
    const v = view([match("m", "v/p", "v/q"), match("x", "v/p", "v/r", ["b"], { void: { reason: "provider-refusal", side: "b", detail: "429" } })]);
    expect(row(v, "p")).toMatchObject({ matches: { w: 1, d: 0, l: 0 }, rounds: { w: 3, d: 0, l: 0 }, met: 1, cost: { usd: 1 } });
    expect(row(v, "r")).toMatchObject({ rating: null, set: null, met: 0, cost: null });
    expect(row(v, "p").against[row(v, "r").key]!.void).toBe(1);
    expect(v.ladders[0]!.matches.find((m) => m.id === "x")).toMatchObject({ result: null, void: { reason: "provider-refusal", side: "b" } });
  });

  test("never pools two series, nor the program loop with the snippet loop, nor two efforts", () => {
    const old = { version: "harness-0.5-9-gabcdef0" };
    const v = view([
      match("m", "v/p", "v/q"),
      match("o", { model: "v/p", ...old }, { model: "v/q", ...old }, ["b", "b", "b"]),
      match("s", { model: "v/p", tuple: { loop: undefined, yield: undefined } }, { model: "v/q", tuple: { loop: undefined, yield: undefined } }, ["b", "b", "b"]),
      match("e", { model: "v/p", effort: "high" }, "v/q", ["b", "b", "b"]),
    ]);
    expect(v.ladders.map((l) => [l.series, l.group?.id])).toEqual([["1.0", "program"], ["1.0", "snippet"], ["0.5", "program"]]);
    expect(v.ladders[0]!.rows.filter((r) => r.model === "v/p").map((r) => [r.effort, r.matches.w])).toEqual([[null, 1], ["high", 0]]);
  });

  test("a format has a table of its own: the earlier one stays rated, below, and says nothing of the pool", () => {
    const old = (id: string, a: string, b: string) => match(id, a, b, ["b", "b", "b"], { episode: "arena" });
    const v = view([old("o1", "v/p", "v/q"), old("o2", "v/p", "v/r"), match("n", "v/p", "v/q")], { pool: ["p", "q", "r"] });
    expect(v.ladders.map((l) => [l.episode, l.matches.length])).toEqual([["arena-five", 1], ["arena", 2]]);
    expect(row(v, "p")).toMatchObject({ entrant: "p", owed: 1, matches: { w: 1, d: 0, l: 0 } });
    expect(row(v, "r")).toMatchObject({ entrant: "r", owed: 2, rating: null });
    expect(row(v, "p", 1)).toMatchObject({ entrant: null, owed: null, matches: { w: 0, d: 0, l: 2 } });
    expect(row(v, "p", 1).rating).not.toBeNull();
    // With none of the new format played, its table is the pool's unrated and comes first.
    const none = view([old("o1", "v/p", "v/q")], { pool: ["p", "q"] });
    expect(none.ladders.map((l) => [l.episode, l.rows.map((r) => r.owed)])).toEqual([["arena-five", [1, 1]], ["arena", [null, null]]]);
    expect(none.pool).toMatchObject({ wanted: 1, owed: [{ a: "p", b: "q" }] });
  });

  test("one model on two providers is one entrant", () => {
    const v = view([match("m", "deepseek/deepseek-v4.1-flash", "v/q"), match("n", "deepseek-v4.1-flash", "v/r")]);
    expect(v.ladders[0]!.rows).toHaveLength(3);
  });

  test("a match across two tables, of one entrant, or on an overridden episode is listed with why and rates nobody", () => {
    const v = view([
      match("cross", "v/p", { model: "v/q", tuple: { wiki: false } }),
      match("self", "v/p", "v/p"),
      match("over", "v/p", { model: "v/q", tuple: { episodeOverride: true } }),
    ]);
    expect(v.ladders[0]!.matches.map((m) => [m.id, m.result])).toEqual([["over", null], ["self", null], ["cross", null]]);
    for (const m of v.ladders[0]!.matches) expect(m.excluded).not.toBeNull();
    for (const l of v.ladders) for (const r of l.rows) expect(r).toMatchObject({ rating: null, matches: { w: 0, d: 0, l: 0 } });
  });

  test("a match set aside is listed with why, and neither it nor its cost counts", () => {
    const v = view([match("old", "v/p", "v/q", ["b", "b", "b"]), match("new", "v/p", "v/q", ["a", "a", "a"], { startedAt: 60_000 })], { pool: ["p", "q"], countFrom: "1970-01-01T00:01:00Z" });
    expect(v.ladders[0]!.matches.map((m) => [m.id, m.result, m.excluded])).toEqual([["new", "a", null], ["old", null, "set aside by the operator: played before 1970-01-01T00:01Z"]]);
    expect(row(v, "p")).toMatchObject({ matches: { w: 1, d: 0, l: 0 }, rounds: { w: 3, l: 0 }, cost: { usd: 1 } });
    expect(v.pool.owed).toEqual([]);
  });

  test("one unpriced run is no cost, never a partial sum", () => {
    const ms = [match("m", "v/p", "v/q"), match("n", "v/p", "v/r")];
    expect(row(view(ms, { usd: { "m-a": 2, "n-a": 4 } }), "p").cost).toEqual({ usd: 6, perMatch: 3, estimated: false });
    expect(row(view(ms, { usd: { "m-a": 2 } }), "p").cost).toBeNull();
  });

  test("a round's totals are by side, whichever room it held, and a scoreboard some had left says so", () => {
    const m = match("m", "v/p", "v/q");
    const partial = reading("b", "b", "green");
    m.rounds[1] = { ...m.rounds[1]!, readings: { a: null, b: { ...partial, scoreboard: partial.scoreboard.slice(2) } }, agreement: "one", server: "b", ruling: { reason: "server", result: "b" } };
    const [first, second] = view([m]).ladders[0]!.matches[0]!.rounds;
    expect(first).toMatchObject({ totals: { a: { damage: 300, healing: 50 }, b: { damage: 30, healing: 50 } }, scored: 6 });
    expect(second).toMatchObject({ totals: { a: { damage: 100 }, b: { damage: 30 } }, scored: 4, agreement: "one" });
  });
});

describe("the pool on the ladder", () => {
  test("an entrant with no match is an unrated row that owes its pairs; one taken out keeps its result", () => {
    const v = view([match("m", "v/p", "v/gone")], { pool: ["p", "q", "r"] });
    expect(v.pool).toMatchObject({ entrants: ["p", "q", "r"], wanted: 3 });
    expect(v.pool.owed).toHaveLength(3);
    expect(row(v, "p")).toMatchObject({ entrant: "p", owed: 2 });
    expect(row(v, "q")).toMatchObject({ entrant: "q", rating: null, owed: 2 });
    expect(row(v, "gone")).toMatchObject({ entrant: null, owed: null, matches: { l: 1 } });
  });

  test("with a pool and no match there is a table of the unrated; with neither, none", () => {
    expect(view([], { pool: ["p", "q"] }).ladders[0]!.rows.map((r) => r.owed)).toEqual([1, 1]);
    expect(view([])).toMatchObject({ ladders: [], pool: { entrants: [], owed: [] }, format: null });
  });
});

describe("/api/arena", async () => {
  const data = mkdtempSync(join(tmpdir(), "wb-arena-api-"));
  const runsDir = join(data, "runs");
  mkdirSync(runsDir, { recursive: true });
  const configDbPath = join(data, "config.sqlite");
  const fx = await writeArenaFixture(runsDir, configDbPath, { now: Date.now() });
  const base = { runsDir, tilesDir: join(data, "none"), configDbPath, moduleUrl: "http://127.0.0.1:1" };
  const get = async (o: Partial<Parameters<typeof createApi>[0]> = {}, path = "/api/arena") => await createApi({ ...base, ...o })(new Request(`http://x${path}`));

  test("serves the pool, the ladder over its runs' own costs, and the voids", async () => {
    const body = (await (await get()).json()) as ArenaResponse;
    expect(body.refused).toEqual([]);
    expect(body.pool).toMatchObject({ series: "1.0", entrants: fx.pool, refused: [], wanted: 36 });
    // The unplayed entrant's eight pairs, and the pair whose only match is void.
    expect(body.pool.owed).toHaveLength(9);
    const l = body.ladders[0]!;
    // The match of three rounds is a table by itself, below, and fills no pair.
    expect(body.ladders.map((x) => [x.episode, x.matches.length, x.matches[0]!.rounds.length])).toEqual([["arena-five", fx.matchIds.length - 1, 5], ["arena", 1, 3]]);
    expect(l.matches.filter((m) => m.void !== null).map((m) => m.void!.reason).sort()).toEqual(["harness-fault", "provider-refusal"]);
    expect(l.rows[0]).toMatchObject({ entrant: "fxarena-aurora-2", matches: { w: 7, d: 0, l: 0 }, provisional: false, owed: 1, effort: "high" });
    expect(l.rows[0]!.cost!.perMatch).toBeGreaterThan(2);
    expect(l.rows.find((r) => r.entrant === "fxarena-fjord-70b")).toMatchObject({ cost: null, provisional: true });
    expect(l.rows.map((r) => r.set)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, null]);
    expect(l.matches.flatMap((m) => m.rounds).find((r) => r.reason === "cap" && r.server === "b")).toBeDefined();
  });

  test("a round names its arena's map and when it was fought, and a side its run and roster", async () => {
    const l = ((await (await get()).json()) as ArenaResponse).ladders[0]!;
    const full = l.matches.find((m) => m.id === fx.replayable.full)!;
    expect(full.rounds.map((r) => r.mapId)).toEqual([562, 617, 618, 572, 559]);
    for (const r of full.rounds) expect(r.endedAt! - r.startedAt!).toBe(r.durationMs!);
    expect(full.a.characters).toHaveLength(3);
    expect(fx.runIds).toContain(full.b.runId);
    // The sides did not agree on the void one's last round, so the row names no arena for it.
    expect(l.matches.find((m) => m.id === fx.replayable.voided)!.rounds.map((r) => r.mapId)).toEqual([559, 572, null]);
  });

  test("the fixture's replays: six tracks a match, one that dies and one whose record stops", async () => {
    const l = ((await (await get()).json()) as ArenaResponse).ladders[0]!;
    const full = l.matches.find((m) => m.id === fx.replayable.full)!;
    const tracks = await Promise.all(
      [full.a, full.b].flatMap((s) => s.characters.map(async (c) => (await (await get({}, `/api/run/${encodeURIComponent(`${s.runId}~${c}`)}/track`)).json()) as TrackResponse)),
    );
    expect(tracks.map((t) => t.characterName)).toEqual([...full.a.characters, ...full.b.characters]);
    const down = tracks.filter((t) => (t.fight?.flags ?? []).some(([, bits]) => (bits & FIGHT_DOWN) !== 0));
    expect(down.length).toBeGreaterThan(2);
    const last = (t: TrackResponse): number => t.points.at(-1)!.ts;
    expect(tracks.filter((t) => last(t) < full.rounds[1]!.endedAt!).map((t) => t.characterName)).toEqual(["Redpriest"]);
  });

  test("a match being played is its own list, with the round being fought, and is on no ladder", async () => {
    const body = (await (await get()).json()) as ArenaResponse;
    expect(body.playing).toHaveLength(1);
    const m = body.playing[0]!;
    expect(m).toMatchObject({ id: fx.replayable.playing, size: 3, a: { effort: "high" } });
    expect(m.b.characters).toHaveLength(3);
    expect(m.rounds.map((r) => [r.round, r.result !== null, r.mapId, r.startedAt !== null, r.endedAt !== null])).toEqual([[1, true, 572, true, true], [2, false, 559, true, false]]);
    // Not a match, a void or a refusal; not in a rating, a cost or what the pool owes.
    expect(JSON.stringify([body.ladders, body.pool, body.refused])).not.toContain(m.id);
    expect(fx.matchIds).not.toContain(m.id);
  });

  test("a state file that is stale, half-written, another match's, or outlived by its row is no match being played", async () => {
    const now = Date.now();
    const good = readFileSync(join(runsDir, `arena-state-${fx.replayable.playing}.json`), "utf8");
    const read = async (id: string, text: string, ageMs = 0) => {
      const path = join(runsDir, `arena-state-${id}.json`);
      writeFileSync(path, text);
      utimesSync(path, (now - ageMs) / 1000, (now - ageMs) / 1000);
      const res = await get();
      rmSync(path);
      expect(res.status).toBe(200);
      const body = (await res.json()) as ArenaResponse;
      expect(body.refused).toEqual([]);
      return body.playing.map((m) => m.id);
    };
    const named = (id: string): string => JSON.stringify({ ...(JSON.parse(good) as object), id });
    expect(await read("fxarena-x", named("fxarena-x"))).toEqual(expect.arrayContaining(["fxarena-x", fx.replayable.playing]));
    for (const [id, text, age] of [
      ["fxarena-x", named("fxarena-x"), 121_000],
      ["fxarena-x", good.slice(0, 400), 0],
      ["fxarena-x", "", 0],
      ["fxarena-x", good, 0],
      [fx.replayable.full, named(fx.replayable.full), 0],
    ] as const) expect(await read(id, text, age)).toEqual([fx.replayable.playing]);
  });

  test("before its first round a match has none, and one entered shows before its gates open", async () => {
    const at = readArenaPlaying(runsDir, [], Date.now())[0]!;
    const row = { ...at.row, rounds: [] };
    expect(playingView({ row, seen: { a: null, b: null } }).rounds).toEqual([]);
    const entered = { ...at.seen.a!, rounds: [{ ...at.seen.a!.rounds[0]!, openedAt: null, endedAt: null, reading: null }] };
    const [r] = playingView({ row, seen: { a: null, b: entered } }).rounds;
    expect(r).toMatchObject({ round: 1, startedAt: null, endedAt: null, result: null, mapId: 572 });
    expect(r!.enteredAt).toBeGreaterThan(0);
  });

  test("a public handle withholds an arena run and each of its characters", async () => {
    const l = ((await (await get()).json()) as ArenaResponse).ladders[0]!;
    const { runId, characters } = l.matches.find((m) => m.id === fx.replayable.full)!.a;
    for (const path of [`/api/run/${runId}`, `/api/run/${runId}/track`, `/api/run/${encodeURIComponent(`${runId}~${characters[0]}`)}/track`]) {
      expect([path, (await get({}, path)).status]).toEqual([path, 200]);
      expect([path, (await get({ publicMode: true }, path)).status >= 400]).toEqual([path, true]);
    }
  });

  test("a public handle withholds it, and with the evals group off there is no route", async () => {
    expect((await get({ publicMode: true })).status).toBe(403);
    expect((await get({ groups: { runner: true, evals: false, viewer: true } })).status).toBe(404);
  });

  test("a publisher pass carries nothing of a match, its runs, or its entrants", async () => {
    const api = createApi({ ...base, publicMode: true });
    const out = await createRenderer({ runsDir, api, configDbPath })();
    expect(out.artifacts.length).toBeGreaterThan(5);
    const leaks = out.artifacts.filter((f) => `${f.path} ${f.body}`.includes(FX_ARENA_SENTINEL)).map((f) => f.path);
    expect(leaks).toEqual([]);
    // Nor one of their characters, now that some have session records to publish.
    const named = out.artifacts.filter((f) => /\b(Red|Blue)(warrior|priest|rogue)\b/i.test(f.body)).map((f) => f.path);
    expect(named).toEqual([]);
    // What a pass deletes is told by id, and is not published.
    expect(out.withdrawn).toEqual(expect.arrayContaining(fx.runIds));
  });
});
