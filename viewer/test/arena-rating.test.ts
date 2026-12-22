/** The arena rating: its scale, its edge cases, and its interval's coverage on simulated pools (`infra/arena-rating-sim.ts` runs the full table). */

import { describe, expect, test } from "bun:test";
import { simulate } from "../../infra/arena-rating-sim";
import { expectedShare, PROVISIONAL_BELOW, rate, RATING_CENTRE, type RatedMatch } from "../arena-rating";

const m = (a: string, b: string, share: number): RatedMatch => ({ a, b, share });
const by = (keys: string[], matches: RatedMatch[]) => Object.fromEntries(rate(keys, matches).map((r) => [r.key, r]));
const mean = (xs: number[]): number => xs.reduce((s, x) => s + x, 0) / xs.length;

describe("the rating", () => {
  test("is centred on 1500 and symmetric, and a draw moves nobody", () => {
    const r = by(["x", "y"], [m("x", "y", 1)]);
    expect(r["x"]!.rating!.rating).toBeGreaterThan(RATING_CENTRE);
    expect(r["x"]!.rating!.rating + r["y"]!.rating!.rating).toBeCloseTo(2 * RATING_CENTRE, 6);
    for (const e of rate(["x", "y"], [m("x", "y", 0.5)])) expect(e.rating!.rating).toBeCloseTo(RATING_CENTRE, 6);
  });

  test("is Elo's scale: with results enough, the gap is the share's log odds", () => {
    expect(expectedShare(200)).toBeCloseTo(0.76, 2);
    const many = Array.from({ length: 4000 }, (_, i) => m("x", "y", i % 100 < 76 ? 1 : 0));
    const r = by(["x", "y"], many);
    expect(r["x"]!.rating!.rating - r["y"]!.rating!.rating).toBeCloseTo(200, -1);
  });

  test("does not depend on the order of the matches or on which side was a", () => {
    const ms = [m("x", "y", 1), m("y", "z", 2 / 3), m("x", "z", 1 / 3)];
    const flipped = [...ms].reverse().map((g) => m(g.b, g.a, 1 - g.share));
    const [p, q] = [rate(["x", "y", "z"], ms), rate(["x", "y", "z"], flipped)];
    for (const [i, r] of p.entries()) expect(r.rating!.rating).toBeCloseTo(q[i]!.rating!.rating, 6);
  });

  test("tells three rounds to none from two to one", () => {
    const gap = (share: number) => by(["x", "y"], [m("x", "y", share)])["x"]!.rating!.rating;
    expect(gap(1)).toBeGreaterThan(gap(2 / 3));
  });

  test("all wins, and all losses, are finite with an interval about them", () => {
    const keys = ["w", "x", "y", "z"];
    const r = by(keys, [m("w", "x", 1), m("w", "y", 1), m("w", "z", 1), m("x", "z", 1), m("y", "z", 1), m("x", "y", 0.5)]);
    for (const k of keys) {
      const { rating, lo, hi } = r[k]!.rating!;
      expect(Number.isFinite(rating) && lo < rating && rating < hi).toBe(true);
    }
    expect(r["w"]!.rating!.rating).toBeGreaterThan(r["x"]!.rating!.rating);
    expect(r["z"]!.rating!.rating).toBeLessThan(r["y"]!.rating!.rating);
  });

  test("no match is no rating, never the centre", () => {
    expect(rate(["x", "y", "idle"], [m("x", "y", 1)])[2]).toEqual({ key: "idle", rating: null, matches: 0, set: null });
    expect(rate([], [])).toEqual([]);
    expect(rate(["x"], [m("x", "x", 1)])[0]!.rating).toBeNull();
  });

  test("a disconnected pool is two sets, each centred by itself, the larger first", () => {
    const r = by(["p", "q", "x", "y", "z"], [m("p", "q", 1), m("x", "y", 1), m("y", "z", 1)]);
    expect([r["x"]!.set, r["y"]!.set, r["z"]!.set]).toEqual([0, 0, 0]);
    expect([r["p"]!.set, r["q"]!.set]).toEqual([1, 1]);
    expect(mean([r["p"]!, r["q"]!].map((e) => e.rating!.rating))).toBeCloseTo(RATING_CENTRE, 6);
    expect(mean([r["x"]!, r["y"]!, r["z"]!].map((e) => e.rating!.rating))).toBeCloseTo(RATING_CENTRE, 6);
    // The other set's matches move nothing in this one.
    expect(r["p"]!.rating).toEqual(by(["p", "q"], [m("p", "q", 1)])["p"]!.rating);
  });

  test("more matches narrow the interval", () => {
    const half = (n: number) => {
      const r = by(["x", "y"], Array.from({ length: n }, (_, i) => m("x", "y", i % 2)))["x"]!.rating!;
      return r.hi - r.lo;
    };
    expect(half(8)).toBeLessThan(half(2));
  });
});

describe("the interval's coverage, one match a pair", () => {
  // Enough pools that the simulation's own error is about a point.
  const pools = 300;
  for (const entrants of [4, 8, 12]) {
    test(`holds at 95% in a pool of ${entrants}, however dependent the rounds and at twice the expected spread`, () => {
      for (const spread of [200, 400]) for (const rho of [0, 1]) {
        const r = simulate({ entrants, spread, rho, pools });
        expect({ spread, rho, covered: r.coverage > 0.945 }).toEqual({ spread, rho, covered: true });
        expect({ spread, rho, covered: r.extremes > 0.9 }).toEqual({ spread, rho, covered: true });
      }
    });
  }

  test("does not hold where three rounds count as three results", () => {
    expect(simulate({ entrants: 8, spread: 200, rho: 1, pools, weight: 3 }).coverage).toBeLessThan(0.9);
  });

  test("the provisional count is where the interval comes within about 300 points", () => {
    const half = (newcomer: number) => simulate({ entrants: 12, spread: 200, rho: 0.5, pools, newcomer }).half;
    expect(half(PROVISIONAL_BELOW)).toBeLessThan(310);
    expect(half(PROVISIONAL_BELOW - 1)).toBeGreaterThan(310);
  });
});
