/**
 * The tail cache's replay bodies: held under the key they were built from and
 * no other, bounded in count (`TRACK_MEMO_RUNS`) and in bytes
 * (`TRACK_MEMO_BYTES`), the least recently used going first; and `release`,
 * what a publisher pass drops once it has published a run, a fan-out run's
 * characters' bodies with its own, and no other run's.
 */
import { describe, expect, test } from "bun:test";
import { createTailCache, TRACK_MEMO_RUNS, type HeldTrack } from "../api-tails";

const held = (key: string, bytes = 16): HeldTrack => ({ key, body: new Uint8Array(bytes), etag: `W/"${key}"` });

describe("release", () => {
  test("drops the run's body and its characters', and leaves a run whose id only begins like it", () => {
    const tails = createTailCache();
    for (const id of ["r1", "r1~Alfa", "r1~Bravo", "r10", "r10~Alfa", "r2"]) tails.keepTrack(id, held("k"));
    tails.release("r1");
    expect(tails.cachedRuns().tracks).toBe(3);
    for (const id of ["r1", "r1~Alfa", "r1~Bravo"]) expect(tails.heldTrack(id, "k")).toBeUndefined();
    for (const id of ["r10", "r10~Alfa", "r2"]) expect(tails.heldTrack(id, "k")).toBeDefined();
  });
});

describe("the replay bodies", () => {
  test("answer only the key they were built under, and a moved key drops the entry", () => {
    const tails = createTailCache();
    const body = held("stamp-1");
    tails.keepTrack("r", body);
    expect(tails.heldTrack("r", "stamp-1")).toBe(body);
    expect(tails.heldTrack("r", "stamp-2")).toBeUndefined();
    // Dropped, not kept beside the new key: the next build replaces it.
    expect(tails.heldTrack("r", "stamp-1")).toBeUndefined();
    expect(tails.cachedRuns()).toMatchObject({ tracks: 0, trackBytes: 0 });
  });

  test("hold at most `TRACK_MEMO_RUNS`, the least recently used going first", () => {
    const tails = createTailCache();
    for (let i = 0; i <= TRACK_MEMO_RUNS; i++) {
      tails.keepTrack(`r${i}`, held("k"));
      // r0 is asked for every time, so it is never the least recently used.
      if (i > 0) expect(tails.heldTrack("r0", "k")).toBeDefined();
    }
    expect(tails.cachedRuns().tracks).toBe(TRACK_MEMO_RUNS);
    expect(tails.heldTrack("r1", "k")).toBeUndefined();
    expect(tails.heldTrack("r0", "k")).toBeDefined();
  });

  test("hold at most their byte budget between them, and keep none larger than the whole budget", () => {
    // The rule at a test's scale; the default budget is `TRACK_MEMO_BYTES`.
    const budget = 3_000;
    const tails = createTailCache({ runs: TRACK_MEMO_RUNS, bytes: budget });
    for (const id of ["a", "b", "c"]) tails.keepTrack(id, held("k", 900));
    expect(tails.cachedRuns().tracks).toBe(3);
    expect(tails.heldTrack("a", "k")).toBeDefined();
    // Over budget: "b" is now the least recently used, and goes.
    tails.keepTrack("d", held("k", 900));
    expect(tails.cachedRuns().tracks).toBe(3);
    expect(tails.heldTrack("b", "k")).toBeUndefined();
    expect(tails.cachedRuns().trackBytes).toBeLessThanOrEqual(budget);
    // Served by the route, never kept: it would evict everything for one body.
    tails.keepTrack("huge", held("k", budget + 1));
    expect(tails.heldTrack("huge", "k")).toBeUndefined();
    expect(tails.cachedRuns().tracks).toBe(3);
  });
  test("count their keys as well as their bodies", () => {
    const tails = createTailCache();
    tails.keepTrack("r", held("x".repeat(100), 10));
    expect(tails.cachedRuns().trackBytes).toBe(10 + 200);
    tails.release("r");
    expect(tails.cachedRuns().trackBytes).toBe(0);
  });
});
