/**
 * The arena ladder's entrant pool: the config store's `arena` row, the roster
 * entries the operator has entered by name. Empty unless he has: no tier,
 * promotion or default puts a model in.
 *
 * Every unique pair of entrants owes `matchesPerPair` matches, one unless the
 * row says more (operator, 2026-12-22), so a new entrant owes only its own
 * pairs, and one taken out owes none. **A pool played out is over**: nothing
 * is owed and nothing launches until the operator changes this row, and a
 * release is no such change, so a match counts here whatever harness series
 * played it, but not whatever format: one played under an earlier arena id
 * (`ARENA_EPISODE_ID`) has its own table and fills nothing here. The pool says
 * what is owed, never what is rated: a match played stays on the ladder
 * whoever is in the pool now. The one exception is `countFrom`: a match that
 * began before it is set aside, still listed, rated nowhere and filling
 * nothing, for a set played on a build later found faulty.
 *
 * Read by the viewer and the fleet's tick, and checked by the store on a
 * write. Reading never throws, so a bad row can never reject the fleet's config.
 */

import { z } from "zod";
import { ARENA_SIDES, type ArenaMatch, type ArenaMatchSide, type ArenaSideRow } from "./arena-match";
import { ARENA_EPISODE_ID } from "./episodes";
import { modelIdentityOf, sameModel } from "./models";
import type { RosterIdentity, RosterModel } from "./roster-entry";

/** The config store's key. */
export const ARENA_POOL_KEY = "arena";

/** The arenas the server can draw, by map id: its battleground template each. */
export const ARENA_MAPS: Readonly<Record<number, { name: string; template: number }>> = {
  559: { name: "Nagrand Arena", template: 4 },
  562: { name: "Blade's Edge Arena", template: 5 },
  572: { name: "Ruins of Lordaeron", template: 8 },
  617: { name: "Dalaran Sewers", template: 10 },
  618: { name: "The Ring of Valor", template: 11 },
};
export const ARENA_MAP_IDS: readonly number[] = Object.keys(ARENA_MAPS).map(Number);

const poolSchema = z
  .object({
    entrants: z.array(z.string().min(1)),
    /** Counted matches every pair is to have. Raising it is how more is asked for; one when absent. */
    matchesPerPair: z.number().int().min(1).max(20).optional(),
    /** Matches that began before this moment are set aside; every match counts when absent. */
    countFrom: z.string().datetime().optional(),
  })
  .strict();

const SHAPE = `arena must be an object like { "entrants": ["<roster name>", …], "matchesPerPair": 1, "countFrom": "2026-01-01T00:00:00Z" }, all but the first optional`;

/**
 * Why an `arena` row may not be written, or null. Judged only on a write of
 * the row itself, against the roster it is written beside: a roster entry
 * dropped later is refused by name on read (`arenaPool`), and blocks no edit.
 * With no roster to judge by (`null`, a seed), only the shape is.
 */
export function arenaPoolProblem(raw: unknown, rosterNames: readonly string[] | null): string | null {
  const p = poolSchema.safeParse(raw);
  if (!p.success) return SHAPE;
  const dup = p.data.entrants.find((n, i) => p.data.entrants.indexOf(n) !== i);
  if (dup !== undefined) return `arena.entrants names ${dup} twice`;
  const unknown = rosterNames === null ? [] : p.data.entrants.filter((n) => !rosterNames.includes(n));
  return unknown.length > 0 ? `arena.entrants: ${unknown.join(", ")} ${unknown.length === 1 ? "is" : "are"} not on the roster` : null;
}

export interface ArenaPool {
  entrants: RosterModel[];
  matchesPerPair: number;
  /** Epoch ms before which a match is set aside, or null. */
  countFrom: number | null;
  /** What the row names and the pool leaves out, with why. */
  refused: { entrant: string; reason: string }[];
}

/** The pool as it reads now. Never throws: an entrant that does not read is refused by name, and the rest stand. */
export function arenaPool(raw: unknown, roster: readonly RosterModel[]): ArenaPool {
  const none = { entrants: [], matchesPerPair: 1, countFrom: null };
  if (raw === undefined || raw === null) return { ...none, refused: [] };
  const p = poolSchema.safeParse(raw);
  if (!p.success) return { ...none, refused: [{ entrant: ARENA_POOL_KEY, reason: SHAPE }] };
  const out: ArenaPool = { entrants: [], refused: [], matchesPerPair: p.data.matchesPerPair ?? 1, countFrom: p.data.countFrom === undefined ? null : Date.parse(p.data.countFrom) };
  const taken = new Map<string, string>();
  for (const name of new Set(p.data.entrants)) {
    const entry = roster.find((r) => r.name === name);
    if (entry === undefined) {
      out.refused.push({ entrant: name, reason: "not on the roster" });
      continue;
    }
    // Two entries of one model on two providers are one entrant (operator, 2026-11-16).
    // A run with the wiki and one without share no ladder (docs/METHODOLOGY.md), so a match across them could rate nobody.
    const lead = out.entrants[0];
    if (lead !== undefined && (entry.wiki === false) !== (lead.wiki === false)) {
      out.refused.push({ entrant: name, reason: `plays ${entry.wiki === false ? "without" : "with"} the wiki and ${lead.name} ${lead.wiki === false ? "without" : "with"} it, which share no ladder` });
      continue;
    }
    const key = modelIdentityOf(entry);
    const first = taken.get(key);
    if (first !== undefined) {
      out.refused.push({ entrant: name, reason: `the same model and condition as ${first}` });
      continue;
    }
    taken.set(key, name);
    out.entrants.push(entry);
  }
  return out;
}

/** Whether a side of a match was this entrant: its model on any provider, its effort, window, build and wiki. */
export function entrantPlayed(entry: RosterModel, side: ArenaSideRow): boolean {
  const t = side.tuple as Pick<RosterIdentity, "compactWindow" | "serving"> & { effort: string | null; harness: string; wiki?: boolean };
  return (
    sameModel(entry, { model: side.model, effort: t.effort, compactWindow: t.compactWindow ?? null, harness: t.harness, serving: t.serving ?? null }) &&
    (entry.wiki !== false) === (t.wiki !== false)
  );
}

/** Whether the operator has set a match aside: it began before the pool's `countFrom`. */
export function setAside(pool: Pick<ArenaPool, "countFrom">, m: Pick<ArenaMatch, "startedAt">): boolean {
  return pool.countFrom !== null && m.startedAt < pool.countFrom;
}

/** One unique pair of the pool, in pool order, and what it has played. */
export interface ArenaPair {
  a: string;
  b: string;
  /** The matches that count for the pair, oldest first. */
  played: string[];
  /** Its void ones: they count nowhere, and the scheduler replays only so many (`infra/arena-plan.ts`). */
  voids: { id: string; endedAt: number }[];
  /** Matches it still owes. */
  owed: number;
  /** Its next match: who is side a, who is side b, and the side sent in first in round one, which is gold in three of the five rounds. */
  next: { a: string; b: string; first: ArenaMatchSide };
}

/**
 * Every unique pair of the pool with the matches of theirs, in either seat. A
 * void match and one that overrode its episode fill nothing, so the pair
 * owes it again; one set aside, or of another format, is as if never played.
 *
 * A pair's matches alternate which entrant is side a, so what the side is
 * worth and what the entrant is can be told apart: the next match is its last
 * one turned round. One that filled nothing is played again as it was.
 */
export function arenaPairs(pool: Pick<ArenaPool, "entrants" | "matchesPerPair" | "countFrom">, matches: readonly ArenaMatch[]): ArenaPair[] {
  const standing = matches.filter((m) => m.episode === ARENA_EPISODE_ID && !setAside(pool, m));
  return pool.entrants.flatMap((x, i) =>
    pool.entrants.slice(i + 1).map((y, k): ArenaPair => {
      const theirs = standing.filter(({ sides: { a, b } }) => (entrantPlayed(x, a) && entrantPlayed(y, b)) || (entrantPlayed(x, b) && entrantPlayed(y, a)));
      const counts = (m: ArenaMatch): boolean => m.void === null && ARENA_SIDES.every((s) => m.sides[s].tuple["episodeOverride"] !== true);
      const played = theirs.filter(counts).map((m) => m.id);
      // Oldest first (`readArenaMatches`). Turned from the match itself, not counted off, so the pool's own order may change.
      const last = theirs.at(-1);
      const lastHadX = last !== undefined && entrantPlayed(x, last.sides.a);
      const xIsA = last === undefined || (counts(last) ? !lastHadX : lastHadX);
      const [a, b] = xIsA ? [x, y] : [y, x];
      return {
        a: x.name,
        b: y.name,
        played,
        voids: theirs.filter((m) => m.void !== null).map((m) => ({ id: m.id, endedAt: m.endedAt })),
        owed: Math.max(0, pool.matchesPerPair - played.length),
        // The side by the pair's place in the pool, which shares the extra gold out; it stays, so the entrant who has it turns with the sides.
        next: { a: a.name, b: b.name, first: (i + (i + 1 + k)) % 2 === 0 ? "a" : "b" },
      };
    }),
  );
}
