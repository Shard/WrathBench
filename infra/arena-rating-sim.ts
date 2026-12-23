#!/usr/bin/env bun
/**
 * How the arena ladder's rating (`viewer/arena-rating.ts`) behaves on pools
 * whose true strengths are known: the coverage of its 95% interval, over all
 * entrants and over each pool's strongest and weakest, how wide the interval
 * is, and how often the order of two entrants comes out right.
 *
 * A pool's strengths are normal draws, centred as the rating centres them.
 * Every pair plays one match, of `ARENA_FORMAT`'s rounds. A round's expected points are
 * what the strengths say whatever the draw rate, and with probability `rho` a
 * later round repeats the first one's result, which makes a match's rounds
 * dependent without moving that expectation: `rho` 0 is independent
 * rounds, 1 is one result told every time.
 *
 *   bun infra/arena-rating-sim.ts [--pools N] [--weight W] [--prior POINTS]
 *
 * No model, no server and no recorded match: arithmetic only.
 */

import { ARENA_FORMAT } from "../runner/src/arena-episode";
import { expectedShare, rate, type RatedMatch, type RatingOptions } from "../viewer/arena-rating";

export interface SimCase extends RatingOptions {
  entrants: number;
  /** The true strengths' standard deviation, in points. */
  spread: number;
  rho: number;
  /** The draw rate of an even round; it falls off as a round gets one-sided. */
  draws?: number;
  /** Pools simulated. */
  pools: number;
  seed?: number;
  /** Matches a pair plays. */
  perPair?: number;
  /** Matches one entrant has played, for a newcomer; every pair by default. */
  newcomer?: number;
}

export interface SimResult {
  /** Share of intervals that held the true strength. */
  coverage: number;
  /** The same over each pool's strongest and weakest entrant. */
  extremes: number;
  /** The interval's mean half-width, in points. */
  half: number;
  /** Share of pairs whose order came out right. */
  ordered: number;
  /** Share of pairs whose intervals do not touch. */
  apart: number;
}

/** mulberry32, so a seed repeats. */
function generator(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One match's share for the first of two entrants `lead` points apart. */
function playMatch(lead: number, rho: number, draws: number, random: () => number): number {
  const p = expectedShare(lead);
  const d = Math.min(draws, 0.5) * 4 * p * (1 - p);
  const round = (): number => {
    const u = random();
    return u < p - d / 2 ? 1 : u < p + d / 2 ? 0.5 : 0;
  };
  const first = round();
  let points = first;
  for (let n = 1; n < ARENA_FORMAT.rounds; n++) points += random() < rho ? first : round();
  return points / ARENA_FORMAT.rounds;
}

export function simulate(c: SimCase): SimResult {
  const random = generator(c.seed ?? 1);
  const normal = (): number => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  const keys = Array.from({ length: c.entrants }, (_, i) => String(i));
  const sum = { covered: 0, extremes: 0, half: 0, ordered: 0, apart: 0 };
  const judged = c.newcomer === undefined ? c.entrants : 1;
  for (let k = 0; k < c.pools; k++) {
    const drawn = keys.map(() => normal() * c.spread);
    const mean = drawn.reduce((s, x) => s + x, 0) / c.entrants;
    const truth = drawn.map((x) => x - mean);
    const matches: RatedMatch[] = [];
    for (let i = 0; i < c.entrants; i++) {
      for (let j = i + 1; j < c.entrants; j++) {
        // The newcomer is entrant 0, and has met only the first few.
        if (c.newcomer !== undefined && i === 0 && j > c.newcomer) continue;
        for (let n = 0; n < (c.perPair ?? 1); n++) matches.push({ a: keys[i]!, b: keys[j]!, share: playMatch(truth[i]! - truth[j]!, c.rho, c.draws ?? 0.2, random) });
      }
    }
    const rated = rate(keys, matches, c).map((r) => r.rating!);
    const held = rated.map((r, i) => (Math.abs(r.rating - 1500 - truth[i]!) <= (r.hi - r.lo) / 2 ? 1 : 0));
    for (let i = 0; i < judged; i++) {
      sum.covered += held[i]!;
      sum.half += (rated[i]!.hi - rated[i]!.lo) / 2;
      for (let j = i + 1; j < c.entrants; j++) {
        if ((rated[i]!.rating - rated[j]!.rating) * (truth[i]! - truth[j]!) > 0) sum.ordered++;
        if (rated[i]!.lo > rated[j]!.hi || rated[j]!.lo > rated[i]!.hi) sum.apart++;
      }
    }
    sum.extremes += held[truth.indexOf(Math.max(...truth))]! + held[truth.indexOf(Math.min(...truth))]!;
  }
  const pairs = c.newcomer === undefined ? (c.entrants * (c.entrants - 1)) / 2 : c.entrants - 1;
  return {
    coverage: sum.covered / (c.pools * judged),
    extremes: sum.extremes / (c.pools * 2),
    half: sum.half / (c.pools * judged),
    ordered: sum.ordered / (c.pools * pairs),
    apart: sum.apart / (c.pools * pairs),
  };
}

const pct = (x: number): string => `${(100 * x).toFixed(1)}%`.padStart(9);

if (import.meta.main) {
  const arg = (name: string, dflt: number): number => {
    const i = process.argv.indexOf(name);
    const v = i < 0 ? dflt : Number(process.argv[i + 1]);
    if (!Number.isFinite(v) || v <= 0) throw new Error(`${name} takes a positive number`);
    return v;
  };
  const pools = arg("--pools", 4000);
  const opts: RatingOptions = { weight: arg("--weight", 1), ...(process.argv.includes("--prior") ? { priorSd: arg("--prior", 0) } : {}) };
  console.log("entrants matches spread  rho  coverage  extremes  half-width  ordered     apart");
  for (const entrants of [4, 8, 12]) {
    for (const spread of [100, 200, 400]) {
      for (const rho of [0, 0.5, 1]) {
        const r = simulate({ entrants, spread, rho, pools, ...opts });
        console.log(
          `${String(entrants).padStart(8)} ${String(entrants - 1).padStart(7)} ${String(spread).padStart(6)} ${rho.toFixed(1).padStart(4)} ${pct(r.coverage)} ${pct(r.extremes)}  ${r.half.toFixed(0).padStart(10)} ${pct(r.ordered)} ${pct(r.apart)}`,
        );
      }
    }
  }
  console.log("\na newcomer to a full pool of 12, by matches played (spread 200, rho 0.5)");
  console.log("matches  coverage  half-width  ordered");
  for (let n = 1; n <= 11; n++) {
    const r = simulate({ entrants: 12, spread: 200, rho: 0.5, pools, newcomer: n, ...opts });
    console.log(`${String(n).padStart(7)} ${pct(r.coverage)}  ${r.half.toFixed(0).padStart(10)} ${pct(r.ordered)}`);
  }
}
