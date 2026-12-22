/**
 * Modules and module suites in the config store (`module-store.ts`).
 *
 * The load-bearing claims: a module is written once, only by its publish, out
 * of reach of every generic write path and kept through a seed; a reader sees
 * its ref and never its files; a code that knows neither key reads a store
 * holding them as if they were absent; a suite row expands into the campaigns
 * of its suite's definitions, refused alone when it cannot; and an arm that
 * takes an assigned module has a square per module while every other arm's
 * square is shared, so a control run counts once for every module.
 */

import { describe, expect, test } from "bun:test";
import { ARENA_POOL_KEY } from "../src/arena-pool";
import { join } from "node:path";
import { createApi } from "../../viewer/api";
import { parseFleet } from "../../infra/run-fleet-config";
import { jobSpawn, policyJob } from "../../infra/run-fleet-plan";
import { resolve as resolveRoster } from "../../infra/run-roster";
import { campaignSquares, campaignWork, type CampaignSquare, type ProbeRun } from "../src/campaigns";
import { TOP_LEVEL_KEYS } from "../src/config-read";
import { ConfigRejected, ConfigStore } from "../src/config-store";
import { DEFAULT_POLICY, planNextJobs, projectModel } from "../src/models";
import { checkModuleDef, MODULE_DEFS, MODULE_SUITES, readStoredSeed, type SuiteReader } from "../src/module-store";
import type { ModuleSuite } from "../src/module-suite";
import { checkedIn, defsBlock, definition } from "./fixtures/campaigns";
import { moduleDoc } from "./fixtures/module-store";
import { PLAY_MAIN, WAIT_LIB } from "./fixtures/seed-modules";
import { tempDirs } from "./fixtures/temp-dirs";

const tempDir = tempDirs();

/** A sentinel in a module's file: it must never leave the store through a reader. */
const SENTINEL = "sentinel-module-text-7f3a";
const FILES = { "main.ts": PLAY_MAIN, "lib/wait.ts": WAIT_LIB.replace("ms));", `ms)); // ${SENTINEL}`) };
const A = moduleDoc("starter", FILES, { entry: { routine: "play" } });
const B = moduleDoc("starter", { ...FILES, "main.ts": PLAY_MAIN.replace("1000", "2000") }, { entry: { routine: "play" }, parent: A.hash });
const C = moduleDoc("starter", { ...FILES, "main.ts": PLAY_MAIN.replace("1000", "3000") }, { entry: { routine: "play" } });
const ref = (m: { id: string; hash: string }): string => `${m.id}@${m.hash.slice(0, 12)}`;

const CONFIG = {
  accounts: { pool: ["RUNNER1", "RUNNER2", "RUNNER3"] },
  roster: { subject: { tier: "t1", model: "z-ai/glm-5.2:free", campaignOnly: true }, alone: { model: "module-alone", driver: "module", tier: "t1" } },
  queue: [],
};

/** A climb definition: an unseeded control, a seeded arm and the module alone, every arm on one pinned build. */
const IMAGE = "registry.example/wb/runner:v1-t1";
const CLIMB = definition({
  id: "climb",
  cells: [
    { id: "a", race: 1, class: 2 },
    { id: "b", race: 3, class: 3 },
  ],
  arms: [
    { id: "control", image: IMAGE },
    { id: "seeded", image: IMAGE, seed: "assigned" },
    { id: "alone", image: IMAGE, seed: "assigned" },
  ],
  resume: false,
  maxAttemptsPerCell: 8,
});

/** The suite file `ml@1` names, over both of CLIMB's cells. */
const SUITE: ModuleSuite = {
  id: "ml",
  version: 1,
  note: "a fixture suite",
  scenarios: ["a", "b"].map((cell) => ({
    id: `climb-${cell}`,
    definition: "climb@1",
    cell,
    split: "climb" as const,
    family: "climb" as const,
    score: { limitMs: CLIMB.budget.episodeMs!, progress: { kind: "level" as const, from: 1, to: 3 } },
    bounds: { map: 0, areas: [12] },
    needs: ["combat"],
  })),
};
const readSuite: SuiteReader = (r) => (r === "ml@1" ? { suite: SUITE } : { error: `there is no module suite ${r}` });

const SUITE_ROW = {
  version: 1,
  enabled: true,
  subjects: [{ model: "subject", runsPerCell: 2, arms: ["control", "seeded"] }],
  alone: { model: "alone", runsPerCell: 1, arms: ["alone"] },
  modules: [
    { ref: ref(A), status: "promoted", addedAt: 1 },
    { ref: ref(B), status: "validating", addedAt: 2 },
    { ref: ref(C), status: "rejected", reason: "lost on the climb", addedAt: 3 },
  ],
  champion: ref(A),
};

function store(): { s: ConfigStore; path: string } {
  const path = join(tempDir("wb-module-store-"), "config.sqlite");
  const s = new ConfigStore(path, { env: {} });
  s.seed(CONFIG, { actor: "fixture" });
  return { s, path };
}

/** The config document with the suite, its definition and its modules. */
function suiteDoc(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...CONFIG,
    policy: { runPods: "probes" },
    "campaign-defs": defsBlock(CLIMB),
    [MODULE_DEFS]: Object.fromEntries([A, B, C].map((m) => [ref(m), m])),
    [MODULE_SUITES]: { ml: SUITE_ROW },
    ...over,
  };
}

describe("module-defs: written once, by its publish alone", () => {
  test("a publish writes module-defs/<id>@<hash12>, audited; the same module again is a no-op, whatever its metadata says", () => {
    const { s } = store();
    expect(s.publishModule(A, { actor: "op", note: "first" })).toEqual({ key: `module-defs/${ref(A)}`, ref: ref(A), status: "published" });
    expect(s.audit(1)[0]).toMatchObject({ key: `module-defs/${ref(A)}`, actor: "op", note: "first", before: null });
    expect(s.publishModule({ ...A, provenance: { kind: "proposed", author: "someone" }, publishedAt: 5 })).toMatchObject({ status: "unchanged" });
    expect(s.get(`module-defs/${ref(A)}`)).toEqual(A);
    // A row under the same ref holding another module, written past the store: never replaced.
    s.db.run("UPDATE config SET json = ? WHERE key = ?", [JSON.stringify({ ...A, hash: `${A.hash.slice(0, 12)}${"0".repeat(52)}` }), `module-defs/${ref(A)}`]);
    expect(() => s.publishModule(A)).toThrow(/is already published as .* never changed/);
    s.close();
  });

  test("every other write path refuses the key: set, patch, delete, the bare key and the viewer's /config routes", async () => {
    const { s, path } = store();
    s.publishModule(A);
    const key = `module-defs/${ref(A)}`;
    expect(() => s.put(key, A)).toThrow(/written once/);
    expect(() => s.patch(key, { publishedAt: 1 })).toThrow(/written once/);
    expect(() => s.put(key, undefined)).toThrow(/written once/);
    expect(() => s.put(`module-defs/${ref(B)}`, B)).toThrow(/written once/);
    expect(() => s.put("module-defs", {})).toThrow(ConfigRejected);
    s.close();
    const root = tempDir("wb-module-api-");
    const handle = createApi({ runsDir: join(root, "runs"), tilesDir: join(root, "tiles"), configDbPath: path, admin: true });
    for (const method of ["PUT", "PATCH", "DELETE"] as const) {
      const res = await handle(new Request(`http://x/api/config/${key}`, { method, headers: { "content-type": "application/json" }, ...(method === "DELETE" ? {} : { body: JSON.stringify({ publishedAt: 1 }) }) }));
      expect([method, res!.status]).toEqual([method, 400]);
      expect(((await res!.json()) as { error: string }).error).toContain("written once");
    }
  });

  test("a module that is not one is refused in one line that quotes nothing of its files", () => {
    const { s } = store();
    const changed = { ...A, files: A.files.map((f) => (f.path === "main.ts" ? { ...f, content: `${f.content}// ${SENTINEL}\n` } : f)) };
    const tries = [changed, { ...A, id: "Starter" }, { ...A, files: [{ path: "lib/wait.ts", content: SENTINEL }] }, { ...A, extra: SENTINEL }];
    for (const doc of tries) {
      let message = "";
      try {
        s.publishModule(doc);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).not.toBe("");
      expect(message).not.toContain(SENTINEL);
    }
    expect(s.get(`module-defs/${ref(A)}`)).toBeUndefined();
    s.close();
  });

  test("a seed keeps them, refuses one it does not hold, and accepts one exactly as stored", () => {
    const { s } = store();
    s.publishModule(A);
    s.seed(CONFIG, { force: true });
    expect(s.get(`module-defs/${ref(A)}`)).toEqual(A);
    expect(() => s.seed({ ...CONFIG, [MODULE_DEFS]: { [ref(B)]: B } }, { force: true })).toThrow(/does not publish modules.*modules publish/);
    expect(() => s.seed({ ...CONFIG, [MODULE_DEFS]: { [ref(A)]: { ...A, publishedAt: 9 } } }, { force: true })).toThrow(/never changed/);
    s.seed(s.render(), { force: true });
    expect(s.get(`module-defs/${ref(A)}`)).toEqual(A);
    s.close();
  });

  test("a reader sees a module's ref, paths and size, never its files; the roster reads them from the store, checked", () => {
    const { s, path } = store();
    s.publishModule(A);
    s.close();
    const fleet = parseFleet(suiteDoc({ [MODULE_DEFS]: { [ref(A)]: A }, [MODULE_SUITES]: undefined }), { env: {} });
    expect(fleet.modules.map((m) => [m.ref, m.files, m.entry?.routine])).toEqual([[ref(A), ["lib/wait.ts", "main.ts"], "play"]]);
    expect(JSON.stringify(fleet)).not.toContain(SENTINEL);
    const read = readStoredSeed(ref(A), path);
    expect(read.ok && read.loaded.seed).toEqual({ id: "starter", hash: A.hash, files: ["lib/wait.ts", "main.ts"] });
    expect(read.file?.files.map((f) => f.path).sort()).toEqual(["lib/wait.ts", "main.ts"]);
    // The seed file carries the module's files and entry, nothing of its manifest.
    expect(Object.keys(read.file!).sort()).toEqual(["entry", "files", "hash", "id"]);
    expect(readStoredSeed(ref(B), path)).toMatchObject({ ok: false, reason: expect.stringContaining("not in the config store") });
  });

  test("code older than these keys reads a store holding them as if they were absent: they render last, and without them nothing of a suite is scheduled", () => {
    // The order they were added in, so a build that knows some of them still knows a prefix.
    expect(TOP_LEVEL_KEYS.slice(-3)).toEqual([MODULE_DEFS, MODULE_SUITES, ARENA_POOL_KEY]);
    const doc = suiteDoc();
    const now = parseFleet(doc, { env: {}, readSuite });
    expect(now.campaigns.map((c) => c.name)).toEqual(["climb"]);
    // What an older build renders of the same rows: the keys it knows, in the same order.
    const { [MODULE_DEFS]: _d, [MODULE_SUITES]: _s, ...older } = doc;
    const then = parseFleet(older, { env: {}, readSuite });
    expect(then.campaigns).toEqual([]);
    expect(then.roster).toEqual(now.roster);
  });
});

describe("module-suites: a row expands into its suite's campaigns", () => {
  test("one campaign per definition, over the suite's cells, swept by the subjects and the module alone, measuring the promoted, validating and champion modules", () => {
    const fleet = parseFleet(suiteDoc(), { env: {}, readSuite });
    expect(fleet.campaignRefusals).toEqual([]);
    const [c] = fleet.campaigns;
    expect(c).toMatchObject({ name: "climb", version: 1, enabled: true, suite: "ml@1", modules: [ref(A), ref(B)] });
    expect(c!.cells.map((x) => x.id)).toEqual(["a", "b"]);
    expect(c!.assignments.map((a) => a.model)).toEqual(["subject", "alone"]);
    expect(c!.refusedPairs).toEqual([]);
  });

  test("a row is refused alone, by name: a module not stored, a suite file not there, a definition a campaign row already sweeps", () => {
    const missing = parseFleet(suiteDoc({ [MODULE_DEFS]: { [ref(A)]: A } }), { env: {}, readSuite });
    expect(missing.campaigns).toEqual([]);
    expect(missing.campaignRefusals.map((r) => [r.key, r.reason.includes("not in the store")])).toEqual([["module-suites/ml", true]]);
    const nofile = parseFleet(suiteDoc({ [MODULE_SUITES]: { ml: { ...SUITE_ROW, version: 2 } } }), { env: {}, readSuite });
    expect(nofile.campaignRefusals.map((r) => r.key)).toEqual(["module-suites/ml"]);
    const taken = parseFleet(suiteDoc({ campaigns: { climb: { version: 1, assignments: [{ model: "subject" }], modules: [ref(A)] } } }), { env: {}, readSuite });
    expect(taken.campaigns.map((c) => [c.name, c.suite ?? null])).toEqual([["climb", null]]);
    expect(taken.campaignRefusals.find((r) => r.key === "module-suites/ml")?.reason).toContain("already swept by another campaign");
    // A campaign row naming a module the store does not hold is refused alone too.
    const row = parseFleet(suiteDoc({ [MODULE_SUITES]: undefined, campaigns: { climb: { version: 1, assignments: [{ model: "subject" }], modules: ["starter@0123456789ab"] } } }), { env: {}, readSuite });
    expect(row.campaigns).toEqual([]);
    expect(row.campaignRefusals.map((r) => r.key)).toEqual(["campaigns/climb"]);
    // An assigned arm with no module to run is a stated refusal, never a campaign of no squares.
    const none = parseFleet(suiteDoc({ [MODULE_SUITES]: undefined, campaigns: { climb: { version: 1, assignments: [{ model: "subject" }] } } }), { env: {}, readSuite });
    expect(none.campaigns).toEqual([]);
    expect(none.campaignRefusals.map((r) => [r.key, r.reason.includes("assigns none")])).toEqual([["campaigns/climb", true]]);
    const idle = parseFleet(suiteDoc({ [MODULE_SUITES]: { ml: { ...SUITE_ROW, modules: [{ ...SUITE_ROW.modules[2]! }], champion: null } } }), { env: {}, readSuite });
    expect(idle.campaigns).toEqual([]);
    expect(idle.campaignRefusals.find((r) => r.key === "module-suites/ml")?.reason).toContain("measures no module");
  });

  test("the store writes a suite row that reads and refuses one that does not", () => {
    const { s } = store();
    expect(() => s.put("module-suites/ml", { version: 1, modules: [{ ref: "starter", status: "promoted", addedAt: 1 }] })).toThrow(/module suite ml/);
    expect(() => s.put("module-suites/ml", { ...SUITE_ROW, champion: "other@0123456789ab" })).toThrow(/champion/);
    expect(() => s.put("module-suites/Bad Name", SUITE_ROW)).toThrow(ConfigRejected);
    s.put("module-suites/ml", SUITE_ROW);
    expect(s.get("module-suites/ml")).toEqual(SUITE_ROW);
    s.close();
  });

  test("the checked-in ml@1 over scenario-climb@1 is refused in a plain line: its arms take no assigned module, so a stored one would never run", () => {
    const def = checkedIn("scenario-climb@1");
    const roster = { ...CONFIG.roster, hosted: { tier: "t1", model: "z-ai/glm-5.2:free", campaignOnly: true } };
    const fleet = parseFleet(
      {
        ...CONFIG,
        roster,
        policy: { runPods: "probes" },
        "campaign-defs": defsBlock(def),
        [MODULE_DEFS]: { [ref(A)]: A },
        [MODULE_SUITES]: { ml: { ...SUITE_ROW, subjects: [{ model: "subject", runsPerCell: 5, arms: ["control", "seeded"] }], alone: { model: "alone", runsPerCell: 3, arms: ["alone"] }, modules: [SUITE_ROW.modules[0]] } },
      },
      { env: {}, onCluster: true },
    );
    expect(fleet.campaigns).toEqual([]);
    expect(fleet.campaignRefusals.map((r) => r.key)).toEqual(["module-suites/ml"]);
    expect(fleet.campaignRefusals[0]!.reason).toContain('scenario-climb@1 has no arm that takes an assigned module (seed: "assigned")');
    // A campaign row naming a module over it is refused the same way, while the row without one is today's.
    const row = parseFleet({ ...CONFIG, roster, policy: { runPods: "probes" }, "campaign-defs": defsBlock(def), [MODULE_DEFS]: { [ref(A)]: A }, campaigns: { "scenario-climb": { version: 1, assignments: [{ model: "subject" }], modules: [ref(A)] } } }, { env: {}, onCluster: true });
    expect(row.campaignRefusals.map((r) => [r.key, r.reason.includes("no arm of scenario-climb@1 takes an assigned module")])).toEqual([["campaigns/scenario-climb", true]]);
    const plain = parseFleet({ ...CONFIG, roster, policy: { runPods: "probes" }, "campaign-defs": defsBlock(def), campaigns: { "scenario-climb": { version: 1, assignments: [{ model: "subject" }] } } }, { env: {}, onCluster: true });
    expect(campaignSquares(plain.campaigns[0]!, ["subject"], []).every((s) => s.module === null)).toBe(true);
  });
});

describe("module-keyed squares: control shared, seeded and alone multiplied", () => {
  const fleet = parseFleet(suiteDoc(), { env: {}, readSuite });
  const camp = fleet.campaigns[0]!;
  const catalog = ["subject", "alone"];
  const key = (s: Pick<CampaignSquare, "ref" | "arm" | "cell" | "module">): string => `${s.ref}/${s.arm.id}/${s.cell.id}/${s.module ?? "-"}`;
  const run = (over: Partial<ProbeRun>): ProbeRun => ({ campaign: "climb", version: 1, cell: "a", ref: "subject", arm: "control", counted: true, live: false, ...over });

  test("a control square per (subject, cell), whatever the modules; a seeded square per (subject, cell, module); an alone square per (cell, module)", () => {
    const squares = campaignSquares(camp, catalog, []);
    expect(squares.map(key).sort()).toEqual(
      [
        "subject/control/a/-",
        "subject/control/b/-",
        ...["a", "b"].flatMap((cell) => [ref(A), ref(B)].map((m) => `subject/seeded/${cell}/${m}`)),
        ...["a", "b"].flatMap((cell) => [ref(A), ref(B)].map((m) => `alone/alone/${cell}/${m}`)),
      ].sort(),
    );
    expect(squares.reduce((n, s) => n + s.want, 0)).toBe(2 * 2 + 2 * 2 * 2 + 2 * 2 * 1);
    // A third measured module adds seeded and alone squares and no control one.
    const more = campaignSquares({ ...camp, modules: [...camp.modules, ref(C)] }, catalog, []);
    expect(more.filter((s) => s.arm.id === "control")).toHaveLength(2);
    expect(more.filter((s) => s.arm.id !== "control")).toHaveLength(squares.filter((s) => s.arm.id !== "control").length + 4);
  });

  test("a run counts in its own module's square by its seed stamp; a control run counts once, for every module", () => {
    const runs = [run({}), run({ arm: "seeded", seed: ref(A) }), run({ arm: "seeded", seed: ref(C) }), run({ ref: "alone", arm: "alone", seed: ref(B) })];
    const done = Object.fromEntries(campaignSquares(camp, catalog, runs).filter((s) => s.done > 0 || s.attempts > 0).map((s) => [key(s), s.done]));
    expect(done).toEqual({ "subject/control/a/-": 1, [`subject/seeded/a/${ref(A)}`]: 1, [`alone/alone/a/${ref(B)}`]: 1 });
  });

  test("the work names each square's module, and the planner's job, its name and the roster's spec carry it", () => {
    const work = campaignWork([camp], catalog, []);
    expect(work.filter((w) => w.arm.id === "control").every((w) => w.module === undefined)).toBe(true);
    expect(new Set(work.filter((w) => w.arm.id !== "control").map((w) => w.module))).toEqual(new Set([ref(A), ref(B)]));
    const policy = { ...DEFAULT_POLICY, series: "0.9" };
    const states = [projectModel({ name: "alone", model: "module-alone", tier: "t1", driver: "module" }, [], policy, { now: 10 })];
    const plan = planNextJobs(states, ["RUNNER1"], new Set(), { campaigns: [camp], probeRuns: [], policy });
    const [pick] = plan.jobs;
    expect(pick!.probe).toEqual({ campaign: "climb", version: 1, cell: "a", arm: "alone", module: ref(A) });
    const job = policyJob(pick!);
    expect(job.name).toBe(`alone-climb-a-alone-starter-${A.hash.slice(0, 12)}`);
    const [spec] = resolveRoster(jobSpawn(job, fleet.roster, "RUNNER1", "20261211", () => true, [camp]).entries, "20261211");
    expect(spec!.seed).toBe(ref(A));
    expect(spec!.campaignFile?.arm.id).toBe("alone");
  });

  test("a screening module is measured only by the primary subject on the climb split, two runs a square; validating, every square", () => {
    // ml@1 with a held-out scenario on cell b: the screen never reaches it.
    const split: ModuleSuite = { ...SUITE, scenarios: SUITE.scenarios.map((s) => (s.cell === "b" ? { ...s, id: "held-b", split: "heldout" as const } : s)) };
    const reader: SuiteReader = (r) => (r === "ml@1" ? { suite: split } : { error: "no" });
    const rowWith = (status: string): Record<string, unknown> => ({
      ...SUITE_ROW,
      subjects: [
        { model: "subject", runsPerCell: 4, arms: ["control", "seeded"] },
        { model: "hosted", runsPerCell: 3, arms: ["control", "seeded"] },
      ],
      modules: [SUITE_ROW.modules[0], { ref: ref(B), status, addedAt: 2 }],
    });
    const roster = { ...CONFIG.roster, hosted: { tier: "t1", model: "z-ai/glm-5.2:free", campaignOnly: true } };
    const squaresOf = (status: string): CampaignSquare[] => {
      const f = parseFleet(suiteDoc({ roster, [MODULE_SUITES]: { ml: rowWith(status) } }), { env: {}, readSuite: reader });
      expect(f.campaignRefusals).toEqual([]);
      return campaignSquares(f.campaigns[0]!, ["subject", "hosted", "alone"], []);
    };
    const ofB = (sq: CampaignSquare[]): string[] => sq.filter((s) => s.module === ref(B)).map((s) => `${key(s)}×${s.want}`).sort();
    expect(ofB(squaresOf("screening"))).toEqual([`subject/seeded/a/${ref(B)}×2`]);
    expect(ofB(squaresOf("validating"))).toEqual(
      [`subject/seeded/a/${ref(B)}×4`, `subject/seeded/b/${ref(B)}×4`, `hosted/seeded/a/${ref(B)}×3`, `hosted/seeded/b/${ref(B)}×3`, `alone/alone/a/${ref(B)}×1`, `alone/alone/b/${ref(B)}×1`].sort(),
    );
    // The champion's and the control's squares are whole either way.
    const champion = (sq: CampaignSquare[]): number => sq.filter((s) => s.module !== ref(B)).reduce((n, s) => n + s.want, 0);
    expect(champion(squaresOf("screening"))).toBe(champion(squaresOf("validating")));
    // A screening square is met at its two runs.
    const f = parseFleet(suiteDoc({ roster, [MODULE_SUITES]: { ml: rowWith("screening") } }), { env: {}, readSuite: reader });
    const runs = [run({ arm: "seeded", seed: ref(B) }), run({ arm: "seeded", seed: ref(B) })];
    const sq = campaignSquares(f.campaigns[0]!, ["subject", "hosted", "alone"], runs).find((s) => s.module === ref(B))!;
    expect([sq.done, sq.want, sq.settled]).toEqual([2, 2, "done"]);
  });

  test("a module the checks refused is listed with its reason and never stored; the row still expands", () => {
    const row = { ...SUITE_ROW, modules: [...SUITE_ROW.modules, { ref: "starter@00000000beef", status: "check-failed", reason: "refused twice: usage", addedAt: 4 }] };
    const f = parseFleet(suiteDoc({ [MODULE_SUITES]: { ml: row } }), { env: {}, readSuite });
    expect(f.campaignRefusals).toEqual([]);
    expect(f.campaigns[0]!.modules).toEqual([ref(A), ref(B)]);
  });

  test("a module's checks are the seed's: shape, id and hash", () => {
    expect(checkModuleDef(A).ok).toBe(true);
    expect(checkModuleDef({ ...A, hash: B.hash })).toMatchObject({ ok: false });
  });
});
