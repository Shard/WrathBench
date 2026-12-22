/**
 * The arena ladder's rating: Bradley-Terry strengths off head-to-head matches,
 * on an Elo-style scale centred on 1500, each with an interval. Pure,
 * versioned (`ARENA_RATING_VERSION`) and recomputed from the match rows on
 * every read; nothing here is recorded.
 *
 * - **Why Bradley-Terry.** An entrant is one fixed condition, so every match
 *   counts alike whatever its order. Elo's running update depends on the
 *   order, and Glicko's and TrueSkill's machinery is for strength that drifts.
 *   The strength difference is the log odds of a point, as Elo's is, so 200
 *   points is the same claim it is there: an expected 0.76 of the points.
 * - **How a match enters.** Once, as its share of the round points (a round
 *   won 1, drawn a half) with the weight of one result. One match's rounds are
 *   played by the same two programs minutes apart, so they are not three
 *   independent results, and how far from it cannot be measured at one match a
 *   pair. One result a match is the bound that holds however dependent they
 *   are, and the share still tells 3-0 from 2-1.
 * - **The prior** is normal on each strength, `PRIOR_SD` points wide. It is
 *   what keeps an entrant that won or lost everything finite, and weak enough
 *   that a pool wider than itself still keeps its coverage.
 * - **The interval** is on what the results can say: a strength against the
 *   mean of the entrants it is connected to. The level of the whole pool is
 *   the prior's alone, so its variance is taken out.
 * - **Connected or not compared.** Entrants with no chain of matches between
 *   them share no scale: each connected set is centred on 1500 by itself, and
 *   an entrant with no match has no rating.
 *
 * `infra/arena-rating-sim.ts` measures the interval's coverage and is where
 * the prior, the weight and `PROVISIONAL_BELOW` were read off.
 */

/** The derivation's version: bumped when a rating or its interval changes for the same rows. */
export const ARENA_RATING_VERSION = 1;

/** The rating a connected set is centred on. */
export const RATING_CENTRE = 1500;
/** Points per unit of log odds: Elo's 400 per factor of ten. */
export const POINTS_PER_LOGIT = 400 / Math.LN10;
/** The prior's standard deviation, in points. */
export const PRIOR_SD = 600;
/**
 * An entrant with fewer matches than this is provisional: the first count at
 * which the simulation's interval reaches within about 300 points either way,
 * the lead that takes 85% of the points. Narrower than that, a clear winner's
 * interval can leave the average out; wider, a rating places nobody.
 */
export const PROVISIONAL_BELOW = 7;
/** The two-sided 95% normal quantile. */
const Z95 = 1.959964;

/** One match between two entrants, by key. */
export interface RatedMatch {
  a: string;
  b: string;
  /** Side `a`'s share of the round points: 0 to 1. */
  share: number;
}

export interface Rating {
  rating: number;
  /** The 95% interval. */
  lo: number;
  hi: number;
}

export interface RatedEntrant {
  key: string;
  /** Null with no match. */
  rating: Rating | null;
  matches: number;
  /** Which connected set it is in, 0 the largest; null with no match. Two sets are never compared. */
  set: number | null;
}

export interface RatingOptions {
  /** The weight one match enters with, in results. For the simulation. */
  weight?: number;
  priorSd?: number;
}

/** The expected share of the points for a lead of `points`. */
export function expectedShare(points: number): number {
  return 1 / (1 + Math.exp(-points / POINTS_PER_LOGIT));
}

/** Entrants grouped by who they are connected to through matches, the largest first; those with none left out. */
function connectedSets(keys: readonly string[], matches: readonly RatedMatch[]): string[][] {
  const root = new Map(keys.map((k) => [k, k]));
  const find = (k: string): string => {
    let at = k;
    while (root.get(at) !== at) at = root.get(at)!;
    return at;
  };
  for (const m of matches) root.set(find(m.a), find(m.b));
  const played = new Set(matches.flatMap((m) => [m.a, m.b]));
  const by = new Map<string, string[]>();
  for (const k of keys) if (played.has(k)) by.set(find(k), [...(by.get(find(k)) ?? []), k]);
  return [...by.values()].sort((x, y) => y.length - x.length);
}

/** The inverse of a small symmetric positive-definite matrix, by Gauss-Jordan. */
function inverse(m: readonly (readonly number[])[]): number[][] {
  const n = m.length;
  const a = m.map((row, i) => [...row, ...row.map((_, j) => (i === j ? 1 : 0))]);
  for (let i = 0; i < n; i++) {
    const pivot = a[i]![i]!;
    for (let j = i; j < 2 * n; j++) a[i]![j]! /= pivot;
    for (let r = 0; r < n; r++) {
      const f = a[r]![i]!;
      if (r === i || f === 0) continue;
      for (let j = i; j < 2 * n; j++) a[r]![j]! -= f * a[i]![j]!;
    }
  }
  return a.map((row) => row.slice(n));
}

/** The most likely strengths of one connected set, in log odds with mean zero, and their covariance about that mean. */
function fit(n: number, games: readonly { i: number; j: number; share: number }[], weight: number, priorVar: number): { theta: number[]; cov: number[][] } {
  let theta = Array.from({ length: n }, () => 0);
  let cov: number[][] = [];
  for (let step = 0; step < 100; step++) {
    const g = theta.map((t) => -t / priorVar);
    const h = theta.map((_, i) => theta.map((_, j) => (i === j ? 1 / priorVar : 0)));
    for (const { i, j, share } of games) {
      const p = 1 / (1 + Math.exp(theta[j]! - theta[i]!));
      const d = weight * (share - p);
      const c = weight * p * (1 - p);
      g[i]! += d;
      g[j]! -= d;
      h[i]![i]! += c;
      h[j]![j]! += c;
      h[i]![j]! -= c;
      h[j]![i]! -= c;
    }
    cov = inverse(h);
    const move = cov.map((row) => row.reduce((s, x, k) => s + x * g[k]!, 0));
    // Newton's step, held to one logit so an early one cannot overshoot.
    const scale = Math.min(1, 1 / Math.max(...move.map(Math.abs), 1e-300));
    theta = theta.map((t, i) => t + scale * move[i]!);
    if (Math.max(...move.map(Math.abs)) < 1e-10) break;
  }
  // The likelihood says nothing of the set's mean, so its part of the covariance is the prior's alone: priorVar/n everywhere.
  return { theta, cov: cov.map((row) => row.map((x) => x - priorVar / n)) };
}

/** Rate every entrant in `keys`, in that order, from the matches between them. */
export function rate(keys: readonly string[], matches: readonly RatedMatch[], opts: RatingOptions = {}): RatedEntrant[] {
  const priorSd = (opts.priorSd ?? PRIOR_SD) / POINTS_PER_LOGIT;
  const known = new Set(keys);
  const games = matches.filter((m) => m.a !== m.b && known.has(m.a) && known.has(m.b));
  const out = new Map<string, RatedEntrant>(keys.map((key) => [key, { key, rating: null, matches: 0, set: null }]));
  for (const [set, members] of connectedSets(keys, games).entries()) {
    const at = new Map(members.map((k, i) => [k, i]));
    const mine = games.filter((m) => at.has(m.a));
    const { theta, cov } = fit(members.length, mine.map((m) => ({ i: at.get(m.a)!, j: at.get(m.b)!, share: m.share })), opts.weight ?? 1, priorSd * priorSd);
    for (const [i, key] of members.entries()) {
      const rating = RATING_CENTRE + theta[i]! * POINTS_PER_LOGIT;
      const half = Z95 * Math.sqrt(Math.max(0, cov[i]![i]!)) * POINTS_PER_LOGIT;
      out.set(key, { key, rating: { rating, lo: rating - half, hi: rating + half }, matches: mine.filter((m) => m.a === key || m.b === key).length, set });
    }
  }
  return keys.map((k) => out.get(k)!);
}
