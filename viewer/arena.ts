/**
 * The arena ladder's derivation: match rows (`runner/src/arena-match.ts`) to
 * one table per series, episode id and chart group, each rated by itself
 * (`arena-rating.ts`). Pure: the route (`api-arena.ts`) reads the files.
 *
 * - **An entrant** is a model, whichever provider served it, under one ladder
 *   condition (`condition.ts`): two efforts are two entrants. The roster name
 *   the operator entered is a label.
 * - **A table never pools** across a harness series, an episode id (which is a
 *   match's format: rounds and how their arenas are drawn), or the
 *   conditions that share no chart (the loop, the wiki, an external agent). A
 *   match whose sides fall in two tables, or are one entrant, or whose run
 *   overrode its episode, or one the operator set aside (`countFrom`), is
 *   listed with why and counts nowhere.
 * - **A match** is won by the side with more round points; its share of them
 *   is what the rating takes. A void match counts nowhere, its cost included,
 *   and is listed.
 * - **A match being played** is served beside the tables (`playing`) and is in
 *   none of them: its state file reads as a void row until it ends.
 */

import { canonicalModelId } from "../infra/model-catalogue";
import { ARENA_SIDES, roundOf, seriesOfSide, type ArenaMatch, type ArenaMatchSide, type ArenaRound, type ArenaSideRow } from "../runner/src/arena-match";
import { arenaPairs, entrantPlayed, setAside, type ArenaPool } from "../runner/src/arena-pool";
import type { ArenaSideState } from "../runner/src/arena-side";
import { ARENA_EPISODE_ID } from "../runner/src/episodes";
import { DEFAULT_DRIVER, driverEntry } from "../runner/src/drivers";
import type { HarnessView } from "./api-types";
import type { ArenaAgainstView, ArenaLadderView, ArenaMatchView, ArenaPlayingSideView, ArenaPlayingView, ArenaRecordView, ArenaResponse, ArenaRoundView, ArenaRowView, ArenaSideView } from "./api-types-arena";
import { ARENA_RATING_VERSION, PROVISIONAL_BELOW, rate } from "./arena-rating";
import { chartGroupOf, conditionKey, conditionOf, type ChartGroup, type ConditionFacts, type ConditionTuple } from "./condition";
import type { RunCostReading } from "./run-cost";

function factsOf(m: ArenaMatch, s: ArenaSideRow): ConditionFacts {
  return { series: seriesOfSide(s), episode: m.episode, harness: s.tuple.harness, tuple: s.tuple as unknown as ConditionTuple, platform: s.platform };
}

/** An entrant's key: its model and its condition, hashed because the key is long and only ever compared. */
function entrantKey(m: ArenaMatch, s: ArenaSideRow): string {
  return Bun.hash(`${canonicalModelId(s.model)}\n${conditionKey(factsOf(m, s))}`).toString(36);
}

interface Table {
  id: string;
  episode: string;
  series: string | null;
  group: ChartGroup;
}

function tableOf(m: ArenaMatch, s: ArenaSideRow): Table {
  const group = chartGroupOf(conditionOf(factsOf(m, s)));
  const series = seriesOfSide(s);
  return { id: JSON.stringify([series, m.episode, group.id]), episode: m.episode, series, group };
}

/** Side `a`'s share of a match's round points: a win 1, a draw a half. */
export function shareOf(m: Pick<ArenaMatch, "rounds">): number {
  return m.rounds.reduce((n, r) => n + (r.ruling?.result === "a" ? 1 : r.ruling?.result === "draw" ? 0.5 : 0), 0) / m.rounds.length;
}

/** Why a match that is not void is not rated, or null when it is. */
function exclusionOf(m: ArenaMatch, pool: ArenaPool): string | null {
  if (m.void !== null) return null;
  if (setAside(pool, m)) return `set aside by the operator: played before ${new Date(pool.countFrom!).toISOString().slice(0, 16)}Z`;
  if (entrantKey(m, m.sides.a) === entrantKey(m, m.sides.b)) return "both sides are one entrant";
  if (tableOf(m, m.sides.a).id !== tableOf(m, m.sides.b).id) return "the sides' conditions share no ladder";
  if (ARENA_SIDES.some((s) => m.sides[s].tuple["episodeOverride"] === true)) return "a run overrode its episode";
  return null;
}

/** Both sides' totals over the scoreboards of a round, each player once. */
function totalsOf(r: ArenaRound): Pick<ArenaRoundView, "totals" | "scored"> {
  const start = r.start;
  if (start === null || r.agreement === "disagree") return { totals: null, scored: 0 };
  const players = new Map([...(r.readings.a?.scoreboard ?? []), ...(r.readings.b?.scoreboard ?? [])].map((p) => [p.guid, p]));
  if (players.size === 0) return { totals: null, scored: 0 };
  const of = (s: ArenaMatchSide) => {
    const mine = [...players.values()].filter((p) => p.colour === start[s]);
    return { damage: mine.reduce((n, p) => n + p.damage, 0), healing: mine.reduce((n, p) => n + p.healing, 0) };
  };
  return { totals: { a: of("a"), b: of("b") }, scored: players.size };
}

function roundView(r: ArenaRound): ArenaRoundView {
  return {
    round: r.round,
    map: r.map === null ? null : (r.map.name ?? `map ${r.map.id}`),
    mapId: r.map?.id ?? null,
    enteredAt: r.enteredAt,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    start: r.start,
    durationMs: r.startedAt === null || r.endedAt === null ? null : r.endedAt - r.startedAt,
    result: r.ruling?.result ?? null,
    reason: r.ruling?.reason ?? null,
    stopped: r.ruling?.reason === "model-stopped" ? r.ruling.stopped : null,
    absent: r.ruling?.reason === "absent" ? r.ruling.absent : null,
    server: r.server,
    agreement: r.agreement,
    ...totalsOf(r),
  };
}

function sideView(m: ArenaMatch, s: ArenaSideRow): ArenaSideView {
  return { key: entrantKey(m, s), runId: s.runId, characters: s.roster.map((c) => c.character) };
}

function matchView(m: ArenaMatch, pool: ArenaPool): ArenaMatchView {
  const excluded = exclusionOf(m, pool);
  const share = shareOf(m);
  return {
    id: m.id,
    startedAt: m.startedAt,
    endedAt: m.endedAt,
    a: sideView(m, m.sides.a),
    b: sideView(m, m.sides.b),
    rounds: m.rounds.map(roundView),
    result: m.void !== null || excluded !== null ? null : share > 0.5 ? "a" : share < 0.5 ? "b" : "draw",
    void: m.void,
    excluded,
  };
}

/** A match being played: its state row, and what each side's run last said of the rounds it has seen. */
export interface ArenaPlaying {
  row: ArenaMatch;
  seen: Record<ArenaMatchSide, ArenaSideState | null>;
}

/** The round the sides are in: seen by either run, and not on the state row, which has only the ruled ones. */
function roundUnderWay({ row, seen }: ArenaPlaying): ArenaRound | null {
  const after = Math.max(0, ...row.rounds.map((r) => r.round));
  const of = ARENA_SIDES.flatMap((s) => (seen[s]?.rounds ?? []).filter((r) => r.round > after && r.enteredAt !== null).map((r) => ({ s, r })));
  if (of.length === 0) return null;
  const n = Math.max(...of.map((x) => x.r.round));
  const here = of.filter((x) => x.r.round === n);
  const first = (key: "enteredAt" | "openedAt" | "endedAt"): number | null => {
    const at = here.flatMap((x) => x.r[key] ?? []);
    return at.length === 0 ? null : Math.min(...at);
  };
  const [startedAt, endedAt] = [first("openedAt"), first("endedAt")];
  return roundOf(n, { a: null, b: null }, { enteredAt: first("enteredAt"), startedAt, endedAt: startedAt === null ? null : endedAt, map: here.find((x) => x.r.map !== null)?.r.map ?? null }, null);
}

export function playingView(p: ArenaPlaying): ArenaPlayingView {
  const { row } = p;
  const side = (s: ArenaMatchSide): ArenaPlayingSideView => {
    const { runId, roster, model, tuple } = row.sides[s];
    return { runId, characters: roster.map((c) => c.character), model, effort: (tuple as { effort?: string | null }).effort ?? null };
  };
  const now = roundUnderWay(p);
  return { id: row.id, startedAt: row.startedAt, a: side("a"), b: side("b"), size: row.format.size, rounds: [...row.rounds, ...(now === null ? [] : [now])].map(roundView) };
}

const none = (): ArenaRecordView => ({ w: 0, d: 0, l: 0 });

function tally(into: ArenaRecordView, side: ArenaMatchSide, result: "a" | "b" | "draw"): void {
  if (result === "draw") into.d++;
  else if (result === side) into.w++;
  else into.l++;
}

/** Newest series first; a row with none last. */
export function newerSeries(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null || b === null) return a === null ? 1 : -1;
  const [x, y] = [a, b].map((s) => s.split(".").map(Number));
  return y![0]! - x![0]! || y![1]! - x![1]!;
}

export interface ArenaInputs {
  now: number;
  matches: readonly ArenaMatch[];
  refused: ArenaResponse["refused"];
  playing?: readonly ArenaPlaying[];
  pool: ArenaPool;
  /** The newest series any run has: the table an owed match will land on. */
  series: string | null;
  /** What a run cost, or null when nothing prices it. */
  costOf: (runId: string) => RunCostReading | null;
}

export function arenaView(o: ArenaInputs): ArenaResponse {
  const pairs = arenaPairs(o.pool, o.matches);
  // One entry a match owed, so a pair owing two is there twice.
  const owed = pairs.flatMap((p) => Array.from({ length: p.owed }, () => p));
  const tables = new Map<string, { table: Table; matches: ArenaMatch[] }>();
  for (const m of o.matches) {
    // A match across two tables is listed on side a's.
    const t = tableOf(m, m.sides.a);
    const held = tables.get(t.id);
    if (held === undefined) tables.set(t.id, { table: t, matches: [m] });
    else held.matches.push(m);
  }
  const ladders = [...tables.values()].map(({ table, matches }) => ladderOf(table, matches, o, owed));
  // Within a series the format played now, then any before it.
  const former = (l: ArenaLadderView): number => (l.episode === ARENA_EPISODE_ID ? 0 : 1);
  ladders.sort((x, y) => newerSeries(x.series, y.series) || former(x) - former(y) || y.matches.length - x.matches.length);
  addUnplayed(ladders, o, owed);
  const newest = o.matches[o.matches.length - 1];
  return {
    now: o.now,
    ratingVersion: ARENA_RATING_VERSION,
    provisionalBelow: PROVISIONAL_BELOW,
    format: newest === undefined ? null : { size: newest.format.size, rounds: newest.format.rounds },
    ladders,
    playing: (o.playing ?? []).map(playingView).sort((x, y) => y.startedAt - x.startedAt),
    pool: { series: o.series, entrants: o.pool.entrants.map((e) => e.name), wanted: pairs.length * o.pool.matchesPerPair, owed: owed.map(({ a, b }) => ({ a, b })), refused: o.pool.refused },
    refused: [...o.refused],
  };
}

type Owed = readonly { a: string; b: string }[];
const owes = (owed: Owed, name: string): number => owed.filter((p) => p.a === name || p.b === name).length;

function ladderOf(table: Table, matches: readonly ArenaMatch[], o: ArenaInputs, owed: Owed): ArenaLadderView {
  const views = matches.map((m) => matchView(m, o.pool));
  const sides = new Map<string, ArenaSideRow>();
  for (const [i, m] of matches.entries()) {
    for (const s of ARENA_SIDES) if (tableOf(m, m.sides[s]).id === table.id) sides.set(views[i]![s].key, m.sides[s]);
  }
  const rated = new Map(
    rate(
      [...sides.keys()],
      matches.flatMap((m, i) => (views[i]!.result === null ? [] : [{ a: views[i]!.a.key, b: views[i]!.b.key, share: shareOf(m) }])),
    ).map((r) => [r.key, r]),
  );
  const rows = [...sides].map(([key, side]): ArenaRowView => {
    const total = { matches: none(), rounds: none() };
    const against: Record<string, ArenaAgainstView> = {};
    const costs: (RunCostReading | null)[] = [];
    for (const v of views) {
      if (v.a.key === v.b.key || (v.a.key !== key && v.b.key !== key) || v.excluded !== null) continue;
      const me: ArenaMatchSide = v.a.key === key ? "a" : "b";
      const vs = (against[v[me === "a" ? "b" : "a"].key] ??= { matches: none(), rounds: none(), void: 0 });
      if (v.result === null) {
        vs.void++;
        continue;
      }
      costs.push(o.costOf(v[me].runId));
      for (const to of [total, vs]) {
        tally(to.matches, me, v.result);
        for (const r of v.rounds) tally(to.rounds, me, r.result!);
      }
    }
    const { rating, set, matches: n } = rated.get(key)!;
    const entry = table.series === o.series && table.episode === ARENA_EPISODE_ID ? o.pool.entrants.find((e) => entrantPlayed(e, side)) : undefined;
    const usd = costs.reduce<number | null>((s, c) => (s === null || c === null ? null : s + c.usd), 0);
    const tuple = side.tuple as { effort: string | null; compactWindow?: string | null };
    return {
      key,
      model: side.model,
      effort: tuple.effort,
      compactWindow: tuple.compactWindow ?? null,
      harness: side.tuple.harness as HarnessView,
      entrant: entry?.name ?? null,
      rating,
      set,
      provisional: rating !== null && n < PROVISIONAL_BELOW,
      ...total,
      met: Object.values(against).filter((v) => v.matches.w + v.matches.d + v.matches.l > 0).length,
      owed: entry === undefined ? null : owes(owed, entry.name),
      cost: usd === null || n === 0 ? null : { usd, perMatch: usd / n, estimated: costs.some((c) => c!.basis !== "reported" || c!.asIfMetered) },
      against,
    };
  });
  rows.sort((x, y) => (x.set ?? Infinity) - (y.set ?? Infinity) || (y.rating?.rating ?? 0) - (x.rating?.rating ?? 0) || x.model.localeCompare(y.model));
  return { episode: table.episode, series: table.series, group: table.group, rows, matches: views.reverse() };
}

/** The pool's entrants with no match in its series yet, as unrated rows of that series' first table of the format played now. */
function addUnplayed(ladders: ArenaLadderView[], o: ArenaInputs, owed: Owed): void {
  const here = ladders.filter((l) => l.series === o.series && l.episode === ARENA_EPISODE_ID);
  const missing = o.pool.entrants.filter((e) => !here.some((l) => l.rows.some((r) => r.entrant === e.name)));
  if (missing.length === 0) return;
  let at = here[0];
  if (at === undefined) ladders.unshift((at = { episode: ARENA_EPISODE_ID, series: o.series, group: null, rows: [], matches: [] }));
  for (const e of missing) {
    at.rows.push({
      key: `pool:${e.name}`,
      model: e.model,
      effort: e.effort ?? null,
      compactWindow: e.compactWindow ?? null,
      harness: driverEntry(e.driver ?? DEFAULT_DRIVER)?.harness ?? null,
      entrant: e.name,
      rating: null,
      set: null,
      provisional: false,
      matches: none(),
      rounds: none(),
      met: 0,
      owed: owes(owed, e.name),
      cost: null,
      against: {},
    });
  }
}
