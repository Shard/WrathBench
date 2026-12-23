/**
 * The arena ladder's wire shape (`/api/arena`, `api-arena.ts`), private like
 * the module ladder's: a public handle withholds the route whole and nothing
 * publishes it. Types only, like the contract it extends (`api-types.ts`).
 */

import type { HarnessView } from "./api-types";

/** Wins, draws and losses, one side's. */
export interface ArenaRecordView {
  w: number;
  d: number;
  l: number;
}

/** One entrant's record against another. Void matches are counted apart and nowhere else. */
export interface ArenaAgainstView {
  matches: ArenaRecordView;
  rounds: ArenaRecordView;
  void: number;
}

export interface ArenaRowView {
  /** Opaque, stable for one condition: what the grid and the matches name a row by. */
  key: string;
  model: string;
  effort: string | null;
  compactWindow: string | null;
  harness: HarnessView | null;
  /** The roster name it is entered in the pool under now, or null; null too in a table of an earlier format, which the pool adds nothing to. */
  entrant: string | null;
  /** Null with no counted match. */
  rating: { rating: number; lo: number; hi: number } | null;
  /** The connected set it is rated in, 0 the largest; two sets are never compared. Null unrated. */
  set: number | null;
  /** Fewer counted matches than the derivation asks for. */
  provisional: boolean;
  matches: ArenaRecordView;
  rounds: ArenaRecordView;
  /** Opponents met in a counted match. */
  met: number;
  /** Pairs it still owes in the pool, or null where `entrant` is. */
  owed: number | null;
  /**
   * Its own runs' cost over its counted matches, read as the ladder reads a
   * run's (`run-cost.ts`); null when any of them has no price.
   */
  cost: { usd: number; perMatch: number; estimated: boolean } | null;
  /** Its record against each row it has met or had a void with, by key. */
  against: Record<string, ArenaAgainstView>;
}

/** A side's totals off a round's scoreboards. */
export interface ArenaTotalsView {
  damage: number;
  healing: number;
}

export interface ArenaRoundView {
  round: number;
  map: string | null;
  /** The map's id, which the replay draws; null where the row names none. */
  mapId: number | null;
  /** When the first character stood in its start room; null where nobody saw it. */
  enteredAt: number | null;
  /** The gates' opening and the round's end; null on a round nobody read. */
  startedAt: number | null;
  endedAt: number | null;
  start: { a: "gold" | "green"; b: "gold" | "green" } | null;
  durationMs: number | null;
  /** The ruling, or null on a round of a void match that got none. */
  result: "a" | "b" | "draw" | null;
  reason: "server" | "cap" | "model-stopped" | "absent" | null;
  stopped: "a" | "b" | "both" | null;
  /** Who could not be brought into the round, which cost it that round. */
  absent: "a" | "b" | "both" | null;
  /** What the server named, kept beside a ruling that overrides it. */
  server: "a" | "b" | "draw" | null;
  agreement: "both" | "one" | "disagree" | "none";
  /** Null where no scoreboard was read. */
  totals: { a: ArenaTotalsView; b: ArenaTotalsView } | null;
  /** Characters on the scoreboard, of both sides': fewer when some left early. */
  scored: number;
}

/** One side of a match: its row, its run, and the characters it drove, in roster order. */
export interface ArenaSideView {
  key: string;
  runId: string;
  characters: string[];
}

export interface ArenaMatchView {
  id: string;
  startedAt: number;
  endedAt: number;
  a: ArenaSideView;
  b: ArenaSideView;
  rounds: ArenaRoundView[];
  /** Side a's result over the rounds; null when the match counts nowhere. */
  result: "a" | "b" | "draw" | null;
  void: { reason: string; side: "a" | "b" | null; detail: string | null } | null;
  /** Why a match that is not void still counts nowhere, or null. */
  excluded: string | null;
}

/**
 * A match being played, for its replay and nothing else: no ruling of it is a
 * result yet, so it is on no ladder and counts nowhere.
 */
export interface ArenaPlayingView {
  id: string;
  startedAt: number;
  a: ArenaPlayingSideView;
  b: ArenaPlayingSideView;
  /** Characters a side. */
  size: number;
  /**
   * The rounds ruled so far, then the one the sides are in: `startedAt` null
   * until its gates open, `endedAt` null until it is over.
   */
  rounds: ArenaRoundView[];
}

export interface ArenaPlayingSideView extends Omit<ArenaSideView, "key"> {
  model: string;
  effort: string | null;
}

/** One table: a series of one episode id, under conditions that may share a chart. */
export interface ArenaLadderView {
  episode: string | null;
  series: string | null;
  group: { id: string; label: string } | null;
  /** By connected set, then rating; the unrated last. */
  rows: ArenaRowView[];
  /** Newest first. */
  matches: ArenaMatchView[];
}

export interface ArenaResponse {
  now: number;
  ratingVersion: number;
  /** An entrant with fewer counted matches is provisional. */
  provisionalBelow: number;
  /** Characters a side and rounds a match, off the newest row; null with none. */
  format: { size: number; rounds: number } | null;
  /** Newest series first. */
  ladders: ArenaLadderView[];
  /** Matches being played now, newest first. */
  playing: ArenaPlayingView[];
  pool: {
    /** The newest series any run has, whose table an owed match will land on. */
    series: string | null;
    entrants: string[];
    /** Matches the pool asks for: its unique pairs times its matches a pair. */
    wanted: number;
    /** Those not played yet, a pair owing two being there twice. */
    owed: { a: string; b: string }[];
    refused: { entrant: string; reason: string }[];
  };
  /** Match files that do not read, with why. */
  refused: { file: string; reason: string }[];
}
