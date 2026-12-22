/**
 * The arena ladder's entrant pool: the config store's `arena` row, the roster
 * entries the operator has entered by name. Empty unless he has: no tier,
 * promotion or default puts a model in.
 *
 * Every unique pair of entrants owes one match (operator, 2026-12-22), so a
 * new entrant owes only its own pairs, and one taken out owes none. The pool
 * says what is owed, never what is rated: a match played stays on the ladder
 * whoever is in the pool now.
 *
 * Read by the viewer and checked by the store on a write; `parseFleet` does
 * not read it, so a bad row can never reject the fleet's config.
 */

import { z } from "zod";
import { ARENA_SIDES, seriesOfSide, type ArenaMatch, type ArenaSideRow } from "./arena-match";
import { modelIdentityOf, sameModel } from "./models";
import type { RosterIdentity, RosterModel } from "./roster-entry";

/** The config store's key. */
export const ARENA_POOL_KEY = "arena";

const poolSchema = z.object({ entrants: z.array(z.string().min(1)) }).strict();

const SHAPE = 'arena must be an object like { "entrants": ["<roster name>", …] }';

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
  /** What the row names and the pool leaves out, with why. */
  refused: { entrant: string; reason: string }[];
}

/** The pool as it reads now. Never throws: an entrant that does not read is refused by name, and the rest stand. */
export function arenaPool(raw: unknown, roster: readonly RosterModel[]): ArenaPool {
  if (raw === undefined || raw === null) return { entrants: [], refused: [] };
  const p = poolSchema.safeParse(raw);
  if (!p.success) return { entrants: [], refused: [{ entrant: ARENA_POOL_KEY, reason: SHAPE }] };
  const out: ArenaPool = { entrants: [], refused: [] };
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

/** One unique pair of the pool, in pool order, and the match that filled it. */
export interface ArenaPair {
  a: string;
  b: string;
  /** The match that counts for the pair in this series, or null: it owes one. */
  matchId: string | null;
}

/**
 * Every unique pair of the pool, each filled by a match of theirs in `series`
 * that is not void and did not override its episode: neither of those counts,
 * so the pair owes it again. A new series starts every pair over.
 */
export function arenaPairs(entrants: readonly RosterModel[], matches: readonly ArenaMatch[], series: string | null): ArenaPair[] {
  const played = matches.filter((m) => m.void === null && ARENA_SIDES.every((s) => seriesOfSide(m.sides[s]) === series && m.sides[s].tuple["episodeOverride"] !== true));
  return entrants.flatMap((x, i) =>
    entrants.slice(i + 1).map((y): ArenaPair => {
      const hit = played.find(
        ({ sides: { a, b } }) => (entrantPlayed(x, a) && entrantPlayed(y, b)) || (entrantPlayed(x, b) && entrantPlayed(y, a)),
      );
      return { a: x.name, b: y.name, matchId: hit?.id ?? null };
    }),
  );
}
