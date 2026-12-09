/**
 * The tail cache's `release`: what a publisher pass drops once it has
 * published a run, a fan-out run's characters' settled track cores with its
 * own, and no other run's.
 */
import { describe, expect, test } from "bun:test";
import { createTailCache, type TrackCore } from "../api-tails";

const core: TrackCore = { points: [], moves: [] };

describe("release", () => {
  test("drops the run's settled core and its characters', and leaves a run whose id only begins like it", () => {
    const tails = createTailCache();
    for (const id of ["r1", "r1~Alfa", "r1~Bravo", "r10", "r10~Alfa", "r2"]) tails.trackCores.set(id, core);
    tails.release("r1");
    expect([...tails.trackCores.keys()].sort()).toEqual(["r10", "r10~Alfa", "r2"]);
  });
});
