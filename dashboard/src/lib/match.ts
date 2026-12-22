/**
 * An arena match as one replay (`/map?match=<id>`): two runs, one a side, all
 * their characters on one clock, with the rounds the row names.
 *
 * Private like the ladder it comes from (`viewer/api-arena.ts`): the map page
 * loads this file lazily and only in the private build, so the public bundle
 * has no chunk of it. The page draws what `loadMatch` returns and derives
 * nothing of a match itself.
 */

import type { ArenaMatchView, ArenaResponse, ArenaRoundView } from "@viewer/api-types-arena";
import { FIGHT_DOWN } from "@viewer/encounters";
import type { AttemptBand, TimelineMark } from "@viewer/timeline-marks";
import { isArenaMap } from "@viewer/worldmap";
import type { Client, TrackResponse } from "../api/client";
import { nameOf, roundTitle } from "./arena";
import { mapName } from "./mapview";
import { groupTrack, seatIndex } from "./party";

/** Kept before the gates open and after a round ends; what lies between is skipped over. */
export const LEAD_MS = 5_000;
export const TAIL_MS = 4_000;
/** A record that stops this long before the match's end is a character that left it. */
const LEFT_MS = 15_000;

export interface MatchRound {
  round: number;
  /** The first character in its start room, or the lead before the gates where nobody saw one. */
  entered: number | null;
  /** The gates' opening and the end; null where the row has none, and there is nowhere to jump. */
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
  /** The preparation and the breaks, for playback to pass over. */
  idle: readonly { from: number; to: number }[];
  marks: readonly TimelineMark[];
  bands: readonly AttemptBand[];
  /** Where it opens: the first round's gates. */
  start: number | null;
  /** What the transport steps over; its id is the page's key for the match. */
  play: TrackResponse;
  /** The round under a time, its start room and tail included; null in a break. */
  roundAt: (ts: number) => MatchRound | null;
  /** Whether a character's record had stopped by `ts`, well before the match did: it left. */
  leftBy: (recordEnd: number | null, ts: number) => boolean;
}

export function matchOf(body: Pick<ArenaResponse, "ladders">, id: string): { match: ArenaMatchView; a: string; b: string } | null {
  for (const l of body.ladders) {
    const match = l.matches.find((m) => m.id === id);
    if (match === undefined) continue;
    const name = (key: string): string => {
      const row = l.rows.find((r) => r.key === key);
      return row === undefined ? "?" : nameOf(row);
    };
    return { match, a: name(match.a.key), b: name(match.b.key) };
  }
  return null;
}

/** The match a run was a side of, or null. */
export function matchOfRun(body: Pick<ArenaResponse, "ladders">, runId: string): string | null {
  for (const l of body.ladders) for (const m of l.matches) if (m.a.runId === runId || m.b.runId === runId) return m.id;
  return null;
}

/** The arena a round was in where the row names none: the one most of the record's own readings stand on. */
function mapFromTracks(tracks: readonly TrackResponse[], from: number, to: number): number | null {
  const n = new Map<number, number>();
  for (const t of tracks) for (const p of t.points) if (p.ts >= from && p.ts <= to && isArenaMap(p.map)) n.set(p.map, (n.get(p.map) ?? 0) + 1);
  return [...n].sort((x, y) => y[1] - x[1])[0]?.[0] ?? null;
}

function resultText(r: ArenaRoundView): string {
  return r.result === null ? "no result" : r.result === "draw" ? "draw" : `${r.result.toUpperCase()} won`;
}

/** The stretches between rounds: before the first, each break, and what follows the last. None where no round has a time. */
export function breaksOf(rounds: readonly Pick<MatchRound, "from" | "to">[], startedAt: number, endedAt: number): { from: number; to: number }[] {
  const played = rounds.filter((r): r is { from: number; to: number } => r.from !== null && r.to !== null);
  if (played.length === 0) return [];
  const out: { from: number; to: number }[] = [];
  let at = startedAt;
  for (const r of played) {
    out.push({ from: at, to: r.from - LEAD_MS });
    at = r.to + TAIL_MS;
  }
  out.push({ from: at, to: endedAt });
  return out.filter((s) => s.to > s.from);
}

export function roundAt(rounds: readonly MatchRound[], ts: number): MatchRound | null {
  return rounds.find((r) => r.entered !== null && r.to !== null && ts >= r.entered && ts <= r.to + TAIL_MS) ?? null;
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

export function matchReplayOf(found: { match: ArenaMatchView; a: string; b: string }, sides: { a: readonly TrackResponse[]; b: readonly TrackResponse[] }, size: number | null): MatchReplay {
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
  const rounds = m.rounds.map((r): MatchRound => {
    const map = r.mapId ?? (r.startedAt === null || r.endedAt === null ? null : mapFromTracks(tracks, r.startedAt, r.endedAt));
    return {
      round: r.round,
      entered: r.enteredAt ?? (r.startedAt === null ? null : r.startedAt - LEAD_MS),
      from: r.startedAt,
      to: r.endedAt,
      map,
      text: [String(r.round), map === null ? null : mapName(map), resultText(r)].filter((x) => x !== null).join(" · "),
      title: roundTitle(r, a, b, size),
    };
  });
  const marks: TimelineMark[] = [];
  const bands: AttemptBand[] = [];
  for (const [i, r] of rounds.entries()) {
    if (r.from === null || r.to === null) continue;
    marks.push({ ts: r.from, kind: "round", role: "event", label: `round ${r.text}` });
    bands.push({ from: r.from, to: r.to, outcome: m.rounds[i]!.result ?? "none" });
  }
  for (const t of tracks) for (const ts of deathsOf(t, rounds)) marks.push({ ts, kind: "death", role: "event", label: `${tags.get(t.runId)} died` });
  marks.sort((x, y) => x.ts - y.ts);
  return {
    id: m.id,
    sides: { a: { name: a, runId: m.a.runId }, b: { name: b, runId: m.b.runId } },
    tracks,
    seats,
    rounds,
    idle: breaksOf(rounds, m.startedAt, m.endedAt),
    marks,
    bands,
    start: rounds.find((r) => r.from !== null)?.from ?? null,
    play: { ...groupTrack(m.id, tracks), runId: `match:${m.id}` },
    roundAt: (ts) => roundAt(rounds, ts),
    leftBy: (recordEnd, ts) => leftBy(recordEnd, ts, m.endedAt),
  };
}

/** The match, its two runs' tracks and each character's; a track that fails is left out. Null when no row has the id. */
export async function loadMatch(client: Pick<Client, "arena" | "track">, id: string): Promise<MatchReplay | null> {
  const body = await client.arena();
  const found = matchOf(body, id);
  if (found === null) return null;
  const side = async (s: "a" | "b"): Promise<TrackResponse[]> => {
    const { runId, characters } = found.match[s];
    const run = await client.track(runId).catch(() => null);
    const got = await Promise.all((run?.fanout ?? []).map((c) => client.track(c.id).then((t) => ({ ...t, characterName: t.characterName ?? c.character })).catch(() => null)));
    return got
      .filter((t) => t !== null)
      .sort((x, y) => characters.indexOf(x.characterName ?? "") - characters.indexOf(y.characterName ?? ""));
  };
  const [a, b] = await Promise.all([side("a"), side("b")]);
  if (a.length + b.length === 0) throw new Error(`no character of ${id} has a track`);
  return matchReplayOf(found, { a, b }, body.format?.size ?? null);
}
