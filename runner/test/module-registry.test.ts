/**
 * The proposer's registry over the config store (`module-registry.ts`): a
 * proposal published as a `module-defs` row that reads back and launches
 * as the same seed, its status on the suite row by the suite's ref with its
 * reason and `addedAt`, and a refused proposal listed, never stored.
 * Synthetic modules throughout.
 */

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ConfigStore } from "../src/config-store";
import type { ModuleCheckReport } from "../src/module-checks";
import type { ProposedModule } from "../src/module-propose";
import { nextOrdinalIn, storeModuleRegistry, writeSuiteStatuses } from "../src/module-registry";
import { MODULE_DEFS, parseModuleDefs, readStoredSeed } from "../src/module-store";
import { seedHash } from "../src/seed";
import { moduleDoc } from "./fixtures/module-store";
import { PLAY_MAIN, WAIT_LIB } from "./fixtures/seed-modules";
import { tempDirs } from "./fixtures/temp-dirs";

const tempDir = tempDirs();
const FILES = { "main.ts": PLAY_MAIN, "lib/wait.ts": WAIT_LIB };
const CHAMPION = moduleDoc("starter", FILES, { entry: { routine: "play" } });
const refOf = (m: { id: string; hash: string }): string => `${m.id}@${m.hash.slice(0, 12)}`;

const REPORT = { version: 1, passed: true, rules: [{ rule: "files", ok: true, reason: null, findings: [] }], measures: { files: 2, chars: 300, idLiterals: 0, nameMatches: 0 }, notes: [] } as unknown as ModuleCheckReport;

function proposal(): ProposedModule {
  const files = Object.entries({ ...FILES, "main.ts": PLAY_MAIN.replace("1000", "1500") }).map(([path, content]) => ({ path, content }));
  return {
    files,
    manifest: {
      id: "starter",
      hash: seedHash(files),
      ordinal: 2,
      parent: CHAMPION.hash,
      entry: { routine: "play", args: {} },
      routines: ["play"],
      memory: null,
      provenance: { kind: "proposed", author: "proposer-entry", proposerRun: null, sources: [], brief: "b".repeat(64), rationale: "a test", createdAt: "2026-12-11T00:00:00.000Z" },
      checks: { version: 1, passed: true, report: REPORT },
    },
  };
}

const ROW = {
  version: 1,
  enabled: false,
  subjects: [{ model: "subject", runsPerCell: 2 }],
  modules: [{ ref: refOf(CHAMPION), status: "promoted", addedAt: 1 }] as { ref: string; status: string; reason?: string; addedAt: number }[],
  champion: refOf(CHAMPION),
};

function store(): { s: ConfigStore; path: string } {
  const path = join(tempDir("wb-module-registry-"), "config.sqlite");
  const s = new ConfigStore(path, { env: {} });
  s.seed({ accounts: { pool: ["RUNNER1"] }, roster: { subject: { tier: "t1", model: "z-ai/glm-5.2:free", campaignOnly: true } }, queue: [] }, { actor: "fixture" });
  s.publishModule(CHAMPION);
  s.put("module-suites/ml", ROW);
  return { s, path };
}

describe("the store's registry", () => {
  test("a proposal publishes as a module row that reads back, and launches as the same seed; its ordinal rides in its provenance", async () => {
    const { s, path } = store();
    const reg = storeModuleRegistry(s, { now: () => 42 });
    expect(await reg.nextOrdinal("starter")).toBe(2);
    const p = proposal();
    expect(await reg.publish(p)).toEqual({ ok: true });
    const ref = refOf(p.manifest);
    const row = s.get(`${MODULE_DEFS}/${ref}`) as Record<string, unknown>;
    expect(row).toMatchObject({ id: "starter", hash: p.manifest.hash, parent: CHAMPION.hash, publishedAt: 42, provenance: { kind: "proposed", ordinal: 2 }, checks: { passed: true } });
    expect(Object.keys(row)).not.toContain("ordinal");
    expect(parseModuleDefs(s.render()[MODULE_DEFS]).refused).toEqual([]);
    expect(await reg.nextOrdinal("starter")).toBe(3);
    s.close();
    const seed = readStoredSeed(ref, path);
    expect(seed.ok && seed.loaded.seed.hash).toBe(p.manifest.hash);
    // The same ref again is a no-op; nothing is replaced.
    const again = new ConfigStore(path, { env: {} });
    expect(await storeModuleRegistry(again).publish(p)).toEqual({ ok: true });
    again.close();
  });

  test("a status lands on the suite row by the suite's ref, with its reason and the time it was added, kept on a later change", async () => {
    const { s } = store();
    let t = 100;
    const reg = storeModuleRegistry(s, { now: () => t });
    const ref = refOf(proposal().manifest);
    await reg.publish(proposal());
    expect(await reg.assign("ml@1", { ref, status: "screening", reason: "checks passed" })).toEqual({ ok: true });
    t = 200;
    expect(await reg.assign("ml@1", { ref, status: "validating", reason: "screen held" })).toEqual({ ok: true });
    const row = s.get("module-suites/ml") as typeof ROW;
    expect(row.modules.at(-1)).toEqual({ ref, status: "validating", reason: "screen held", addedAt: 100 });
    expect(s.audit(1)[0]).toMatchObject({ key: "module-suites/ml", actor: "module-research" });
    // A ref of another version than the row's, a bare id, or a suite with no row is refused.
    expect(await reg.assign("ml@2", { ref, status: "rejected", reason: "x" })).toMatchObject({ ok: false, reason: expect.stringContaining("version 1, not 2") });
    expect(await reg.assign("ml", { ref, status: "rejected", reason: "x" })).toMatchObject({ ok: false });
    expect(await reg.assign("other@1", { ref, status: "rejected", reason: "x" })).toMatchObject({ ok: false, reason: expect.stringContaining("no module-suites/other row") });
    s.close();
  });

  test("a refused proposal is listed as check-failed with its reason and no module row, and the suite still reads", async () => {
    const { s } = store();
    const reg = storeModuleRegistry(s);
    expect(await reg.assign("ml@1", { ref: "starter@00000000beef", status: "check-failed", reason: "refused twice: usage" })).toEqual({ ok: true });
    expect(s.get(`${MODULE_DEFS}/starter@00000000beef`)).toBeUndefined();
    expect((s.get("module-suites/ml") as typeof ROW).modules.map((m) => m.status)).toEqual(["promoted", "check-failed"]);
    s.close();
  });

  test("a promotion moves the champion and retires the old one in one write", () => {
    const { s } = store();
    s.publishModule(moduleDoc("starter", { ...FILES, "main.ts": PLAY_MAIN.replace("1000", "1500") }, { entry: { routine: "play" }, parent: CHAMPION.hash }));
    const next = refOf(proposal().manifest);
    expect(
      writeSuiteStatuses(
        s,
        "ml@1",
        [
          { ref: next, status: "promoted", reason: "all six rules" },
          { ref: refOf(CHAMPION), status: "retired", reason: `replaced by ${next}` },
        ],
        { champion: next, now: 5 },
      ),
    ).toEqual({ ok: true });
    const row = s.get("module-suites/ml") as typeof ROW;
    expect(row.champion).toBe(next);
    expect(row.modules.map((m) => [m.ref, m.status])).toEqual([
      [refOf(CHAMPION), "retired"],
      [next, "promoted"],
    ]);
    s.close();
  });

  test("the next ordinal counts every module of the family, numbered or not", () => {
    expect(nextOrdinalIn(undefined, "starter")).toBe(1);
    expect(nextOrdinalIn({ a: { id: "starter" }, b: { id: "other", provenance: { ordinal: 9 } } }, "starter")).toBe(2);
    expect(nextOrdinalIn({ a: { id: "starter" }, b: { id: "starter", provenance: { ordinal: 7 } } }, "starter")).toBe(8);
  });
});
