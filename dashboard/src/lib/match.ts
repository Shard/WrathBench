/**
 * An arena match as one replay (`/map?match=<id>`): two runs, one a side, all
 * their characters on one clock, with the rounds the row names. A match still
 * being played is the same replay off `ArenaResponse.playing`, read again as
 * its rounds go by (`reloadMatch`).
 *
 * Private like the ladder it comes from (`viewer/api-arena.ts`): the map page
 * loads this file lazily and only in the private build, so the public bundle
 * has no chunk of it. The page draws what `loadMatch` returns and derives
 * nothing of a match itself.
 */

import type { ArenaMatchView, ArenaPlayingView, ArenaResponse, ArenaRoundView } from "@viewer/api-types-arena";
import { FIGHT_DOWN } from "@viewer/encounters";
import type { AttemptBand, TimelineMark } from "@viewer/timeline-marks";
import { isArenaMap } from "@viewer/worldmap";
import type { Client, TrackResponse } from "../api/client";
import { nameOf, roundTitle } from "./arena";
import { cutAxis, type CutAxis } from "./cutaxis";
import { runIdOf } from "./livegroups";
import { mapName } from "./mapview";
import { groupTrack, seatIndex } from "./party";

export { cutTimeline } from "./cutaxis";

/** Kept before the gates open and after a round ends; what lies between is cut from the bar. */
export const LEAD_MS = 5_000;
export const TAIL_MS = 4_000;
/** A record that stops this long before the match's end is a character that left it. */
const LEFT_MS = 15_000;

export interface MatchRound {
  round: number;
  /** The first character in its start room, or the lead before the gates where nobody saw one. */
  entered: number | null;
  /** The gates' opening and the end. Without the first there is nowhere to jump; without the second it is being fought. */
  from: number | null;
  to: number | null;
  map: number | null;
  text: string;
  title: string;
}

export interface MatchSide {
  name: string;
  runId: string;
}

export interface MatchReplay {
  id: string;
  sides: { a: MatchSide; b: MatchSide };
  /** Side a's characters, then side b's, each in roster order. */
  tracks: readonly TrackResponse[];
  /** Each track's place, as `seatIndex` numbers it. */
  seats: ReadonlyMap<string, number>;
  rounds: readonly MatchRound[];
  /** Still being played: more of it, and more rounds, may come. */
  playing: boolean;
  /** The rounds end to end (`axisOf`), given the newest moment recorded. */
  axis: (edge: number) => CutAxis | null;
  marks: readonly TimelineMark[];
  bands: readonly AttemptBand[];
  /** What the transport steps over; its id is the page's key for the match. */
  play: TrackResponse;
  /** The round under a time, its start room and tail included; null in a break. */
  roundAt: (ts: number) => MatchRound | null;
  /** Whether a character's record had stopped by `ts`, well before the match did: it left. */
  leftBy: (recordEnd: number | null, ts: number) => boolean;
  /** What `reloadMatch` tells an answer that says something new by. */
  said: string;
}

/** A match as the replay reads one: a row's, or one being played, which has no end yet. */
export type MatchFacts = Pick<ArenaMatchView, "id" | "startedAt" | "rounds"> & { endedAt: number | null } & Record<"a" | "b", { runId: string; characters: readonly string[] }>;

export interface FoundMatch {
  match: MatchFacts;
  a: string;
  b: string;
}

const playingOf = (m: ArenaPlayingView): FoundMatch => ({ match: { ...m, endedAt: null }, a: nameOf(m.a), b: nameOf(m.b) });

export function matchOf(body: Pick<ArenaResponse, "ladders" | "playing">, id: string): FoundMatch | null {
  for (const l of body.ladders) {
    const match = l.matches.find((m) => m.id === id);
    if (match === undefined) continue;
    const name = (key: string): string => {
      const row = l.rows.find((r) => r.key === key);
      return row === undefined ? "?" : nameOf(row);
    };
    return { match, a: name(match.a.key), b: name(match.b.key) };
  }
  const live = body.playing.find((m) => m.id === id);
  return live === undefined ? null : playingOf(live);
}

/** The match a run is or was a side of, or null. */
export function matchOfRun(body: Pick<ArenaResponse, "ladders" | "playing">, runId: string): string | null {
  for (const m of [...body.ladders.flatMap((l) => l.matches), ...body.playing]) if (m.a.runId === runId || m.b.runId === runId) return m.id;
  return null;
}

/** `matchOfRun` asked of the API. */
export async function findMatchOfRun(client: Pick<Client, "arena">, runId: string): Promise<string | null> {
  return matchOfRun(await client.arena(), runId);
}

/** The arena a round was in where the row names none: the one most of the record's own readings stand on. */
function mapFromTracks(tracks: readonly TrackResponse[], from: number, to: number): number | null {
  const n = new Map<number, number>();
  for (const t of tracks) for (const p of t.points) if (p.ts >= from && p.ts <= to && isArenaMap(p.map)) n.set(p.map, (n.get(p.map) ?? 0) + 1);
  return [...n].sort((x, y) => y[1] - x[1])[0]?.[0] ?? null;
}

function resultText(r: ArenaRoundView, playing: boolean): string {
  if (playing && r.result === null) return r.startedAt === null ? "entering" : r.endedAt === null ? "being fought" : "over";
  return r.result === null ? "no result" : r.result === "draw" ? "draw" : `${r.result.toUpperCase()} won`;
}

/**
 * What the bar keeps of a match: each round from just before its gates to just
 * after its end. One still being fought runs to `edge`, the newest moment
 * recorded. Null where no gates have opened, and there is no fight to lay out.
 */
export function axisOf(rounds: readonly Pick<MatchRound, "from" | "to">[], edge: number): CutAxis | null {
  return cutAxis(rounds.flatMap((r) => (r.from === null ? [] : [{ from: r.from - LEAD_MS, to: r.to === null ? Math.max(r.from, edge) : r.to + TAIL_MS }])));
}

export function roundAt(rounds: readonly MatchRound[], ts: number): MatchRound | null {
  return rounds.find((r) => r.entered !== null && ts >= r.entered && (r.to === null || ts <= r.to + TAIL_MS)) ?? null;
}

/** When a character went down inside the rounds, off its own fight track (`FightTrack.flags`). */
export function deathsOf(track: TrackResponse, rounds: readonly MatchRound[]): number[] {
  const out: number[] = [];
  let down = false;
  for (const [ts, bits] of track.fight?.flags ?? []) {
    const now = (bits & FIGHT_DOWN) !== 0;
    if (now && !down && roundAt(rounds, ts) !== null) out.push(ts);
    down = now;
  }
  return out;
}

export function leftBy(recordEnd: number | null, ts: number, endedAt: number): boolean {
  return recordEnd !== null && recordEnd < endedAt - LEFT_MS && ts > recordEnd + LEAD_MS;
}

export function matchReplayOf(found: FoundMatch, sides: { a: readonly TrackResponse[]; b: readonly TrackResponse[] }, size: number | null): MatchReplay {
  const { match: m, a, b } = found;
  const tracks = [...sides.a, ...sides.b];
  const seats = new Map<string, number>();
  const tags = new Map<string, string>();
  for (const s of ["a", "b"] as const) {
    for (const t of sides[s]) {
      const slot = Math.max(0, m[s].characters.indexOf(t.characterName ?? ""));
      seats.set(t.runId, seatIndex(s, slot));
      tags.set(t.runId, `${s.toUpperCase()}${slot + 1} ${t.characterName ?? ""}`.trim());
    }
  }
  const playing = m.endedAt === null;
  const rounds = m.rounds.map((r): MatchRound => {
    const map = r.mapId ?? (r.startedAt === null || r.endedAt === null ? null : mapFromTracks(tracks, r.startedAt, r.endedAt));
    return {
      round: r.round,
      // A start room whose gates never opened is a round only while they still may.
      entered: r.startedAt === null ? (playing ? r.enteredAt : null) : (r.enteredAt ?? r.startedAt - LEAD_MS),
      from: r.startedAt,
      // Only a match being played has a round without an end.
      to: r.endedAt ?? (r.startedAt === null ? null : m.endedAt),
      map,
      text: [String(r.round), map === null ? null : mapName(map), resultText(r, playing)].filter((x) => x !== null).join(" · "),
      title: playing && r.result === null ? `round ${r.round}: ${resultText(r, true)}` : roundTitle(r, a, b, size),
    };
  });
  const marks: TimelineMark[] = [];
  const bands: AttemptBand[] = [];
  for (const [i, r] of rounds.entries()) {
    if (r.from === null) continue;
    marks.push({ ts: r.from, kind: "round", role: "event", label: `round ${r.text}` });
    bands.push({ from: r.from, to: r.to, outcome: m.rounds[i]!.result ?? (playing ? null : "none") });
  }
  for (const t of tracks) for (const ts of deathsOf(t, rounds)) marks.push({ ts, kind: "death", role: "event", label: `${tags.get(t.runId)} died` });
  marks.sort((x, y) => x.ts - y.ts);
  return {
    id: m.id,
    sides: { a: { name: a, runId: m.a.runId }, b: { name: b, runId: m.b.runId } },
    tracks,
    seats,
    rounds,
    playing,
    axis: (edge) => axisOf(rounds, edge),
    marks,
    bands,
    play: { ...groupTrack(m.id, tracks), runId: `match:${m.id}` },
    roundAt: (ts) => roundAt(rounds, ts),
    leftBy: (recordEnd, ts) => m.endedAt !== null && leftBy(recordEnd, ts, m.endedAt),
    said: saidOf(m),
  };
}

/** What a poll of a match being played looks for: its rounds, and whether it has ended. */
const saidOf = (m: MatchFacts): string => JSON.stringify([m.endedAt, m.rounds]);

/** Each side's characters' tracks, in roster order; one that fails is `held`'s, or left out. */
async function tracksOf(client: Pick<Client, "track">, m: MatchFacts, held: readonly TrackResponse[]): Promise<{ a: TrackResponse[]; b: TrackResponse[] }> {
  const side = async (s: "a" | "b"): Promise<TrackResponse[]> => {
    const { runId, characters } = m[s];
    const run = await client.track(runId).catch(() => null);
    if (run === null) return held.filter((t) => runIdOf(t.runId) === runId);
    const got = await Promise.all((run.fanout ?? []).map((c) => client.track(c.id).then((t) => ({ ...t, characterName: t.characterName ?? c.character })).catch(() => held.find((t) => t.runId === c.id) ?? null)));
    return got
      .filter((t) => t !== null)
      .sort((x, y) => characters.indexOf(x.characterName ?? "") - characters.indexOf(y.characterName ?? ""));
  };
  const [a, b] = await Promise.all([side("a"), side("b")]);
  return { a, b };
}

/** The match, its two runs' tracks and each character's. Null when the ladder has no such match, played or playing. */
export async function loadMatch(client: Pick<Client, "arena" | "track">, id: string): Promise<MatchReplay | null> {
  const body = await client.arena();
  const found = matchOf(body, id);
  if (found === null) return null;
  const sides = await tracksOf(client, found.match, []);
  if (sides.a.length + sides.b.length === 0) throw new Error(`no character of ${id} has a track`);
  return matchReplayOf(found, sides, body.format?.size ?? null);
}

/**
 * A match being played, asked after again: the replay anew when a round has
 * begun or been ruled, the match has ended, or a character had no track yet;
 * null when nothing has. One the API no longer names (its job died, and its
 * void row is not written yet) keeps what is on screen.
 */
export async function reloadMatch(client: Pick<Client, "arena" | "track">, m: MatchReplay): Promise<MatchReplay | null> {
  const body = await client.arena();
  const found = matchOf(body, m.id);
  if (found === null) return null;
  const all = found.match.a.characters.length + found.match.b.characters.length;
  if (saidOf(found.match) === m.said && m.tracks.length >= all) return null;
  return matchReplayOf(found, await tracksOf(client, found.match, m.tracks), body.format?.size ?? null);
}
