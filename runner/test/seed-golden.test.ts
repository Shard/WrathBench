/**
 * An unseeded run is stamped and told exactly what it was before the seed
 * existed. `fixtures/seed-golden.json` was written from the code as it stood
 * before `RunConfig.seed` was added (`fixtures/seed-golden.ts` says what it
 * holds): the tuple of every launch shape but its prompt hash, the condition
 * key the viewer reads off it, and the first turn's harness notices of a
 * fresh and a probe launch.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { goldenConfigs, goldenLaunches, goldenOf } from "./fixtures/seed-golden";
import { noticesOf, stubLaunch } from "./fixtures/stub-launch";
import { tempDirs } from "./fixtures/temp-dirs";

const tempDir = tempDirs();

const GOLDEN = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "seed-golden.json"), "utf8")) as {
  tuples: Record<string, unknown>;
  notices: Record<string, string>;
};

describe("an unseeded run, against the golden written before the seed", () => {
  test("every launch shape's tuple and condition key are byte-identical", () => {
    const configs = goldenConfigs(tempDir("wb-golden-"));
    expect(Object.keys(configs).sort()).toEqual(Object.keys(GOLDEN.tuples).sort());
    for (const [name, config] of Object.entries(configs)) {
      expect(JSON.stringify(goldenOf(config))).toBe(JSON.stringify(GOLDEN.tuples[name]));
    }
  });

  test("the first turn's harness notices are byte-identical", async () => {
    const launches = goldenLaunches(tempDir("wb-golden-launch-"));
    expect(Object.keys(launches).sort()).toEqual(Object.keys(GOLDEN.notices).sort());
    for (const [name, args] of Object.entries(launches)) {
      const l = await stubLaunch(tempDir("wb-golden-run-"), args);
      expect(l.first).not.toBeNull();
      expect(noticesOf(l.first!.user)).toBe(GOLDEN.notices[name]!);
    }
  }, 60_000);
});
