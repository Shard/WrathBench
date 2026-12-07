/**
 * A seeded workspace (`--seed`, `runner/src/seed.ts`): a probe run that starts
 * with program files it did not write.
 *
 * The load-bearing claims: a seed is named by the hash of its files and
 * nothing else; a build's copy that changed, or is not a seed's shape, is
 * refused; only a probe on the program loop, one character, may carry one,
 * so a scored eval refuses it; a seeded run copies the files before the
 * sandbox's first start, which loads them and starts nothing, stamps `seed`
 * as a key, and says so once on its first turn; and the system prompt, and
 * so the prompt hash, is the unseeded run's.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { comparabilityOf } from "../src/comparability";
import { sameComparability } from "../src/comparability-tuple";
import { loadRunConfig } from "../src/config";
import { workspaceFilesNote } from "../src/prompt";
import { configFromArgs } from "../src/run";
import { loadSeed, SEED_LIMITS, SEED_MODULES_ENV, SeedLaunchError, seedHash, seedRefusal } from "../src/seed";
import { readMeta, readTrajectory } from "../src/trajectory";
import { ARM_RESERVED_FLAGS, parseRunArgs } from "../src/run-flags";
import { campaignPairRefusals } from "../src/campaigns";
import { definition } from "./fixtures/campaigns";
import { conditionKey, conditionOf } from "../../viewer/condition";
import { goldenLaunches } from "./fixtures/seed-golden";
import { PLAY_MAIN, WAIT_LIB, writeSeed } from "./fixtures/seed-modules";
import { noticesOf, stubLaunch } from "./fixtures/stub-launch";
import { tempDirs } from "./fixtures/temp-dirs";

const tempDir = tempDirs();

const FILES = { "main.ts": PLAY_MAIN, "lib/wait.ts": WAIT_LIB };

/** A probe square's argv, as the golden launches it, on the openai driver. */
function probeArgs(): string[] {
  return ["--driver", "openai", "--model", "m", "--run-id", "seed-run", "--runs-dir", tempDir("wb-seed-runs-"), ...goldenLaunches(tempDir("wb-seed-probe-"))["probe-program"]!];
}

describe("a seed's identity", () => {
  test("is the hash of its files: order and line endings do not move it, a changed byte or memory does", () => {
    const a = seedHash([
      { path: "main.ts", content: "export async function play() {}\n" },
      { path: "lib/x.ts", content: "export const x = 1;\n" },
    ]);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(seedHash([
      { path: "lib/x.ts", content: "export const x = 1;\r\n" },
      { path: "main.ts", content: "export async function play() {}\r\n" },
    ])).toBe(a);
    expect(seedHash([
      { path: "main.ts", content: "export async function play() {}\n" },
      { path: "lib/x.ts", content: "export const x = 2;\n" },
    ])).not.toBe(a);
    expect(seedHash([{ path: "main.ts", content: "export async function play() {}\n" }, { path: "lib/x.ts", content: "export const x = 1;\n" }], { phase: "grind" })).not.toBe(a);
  });

  test("two seeds with different file contents get different hashes, refs and conditions", () => {
    const mods = tempDir("wb-seed-mods-");
    const one = writeSeed(mods, "starter", FILES);
    const two = writeSeed(mods, "starter", { ...FILES, "main.ts": PLAY_MAIN.replace("1000", "2000") });
    expect(one.hash).not.toBe(two.hash);
    expect(one.ref).not.toBe(two.ref);
    const env = { [SEED_MODULES_ENV]: mods };
    const c1 = configFromArgs([...probeArgs(), "--seed", one.ref], env);
    const c2 = configFromArgs([...probeArgs(), "--seed", two.ref], env);
    const t1 = comparabilityOf(c1, "0.6.0");
    const t2 = comparabilityOf(c2, "0.6.0");
    expect(t1.seed).toEqual({ id: "starter", hash: one.hash });
    expect(t2.seed).toEqual({ id: "starter", hash: two.hash });
    expect(sameComparability(t1, t2)).toBe(false);
    const key = (t: typeof t1) => conditionKey({ series: "0.6", episode: t.episode ?? null, harness: t.harness, tuple: t });
    expect(key(t1)).not.toBe(key(t2));
    expect(conditionOf({ series: "0.6", episode: "probing", harness: t1.harness, tuple: t1 }).seed).toEqual({ id: "starter", hash12: one.hash.slice(0, 12) });
  });
});

describe("loadSeed: what a launch reads", () => {
  test("a seed as the build lays it out loads, its paths sorted, memory among them when it seeds one", () => {
    const mods = tempDir("wb-seed-mods-");
    const s = writeSeed(mods, "starter", FILES);
    const load = loadSeed(s.ref, mods);
    expect(load.ok).toBe(true);
    if (!load.ok) return;
    expect(load.loaded.seed).toEqual({ id: "starter", hash: s.hash, files: ["lib/wait.ts", "main.ts"] });
    const m = writeSeed(mods, "remembers", FILES, { memory: { phase: "start" } });
    const withMemory = loadSeed(m.ref, mods);
    expect(withMemory.ok && withMemory.loaded.seed.files).toEqual(["lib/wait.ts", "main.ts", "memory.json"]);
  });

  test("refuses, in one line each: absent, a bad ref, changed files, another id, and a shape no seed has", () => {
    const mods = tempDir("wb-seed-mods-");
    const reason = (ref: string): string => {
      const l = loadSeed(ref, mods);
      expect(l.ok).toBe(false);
      return l.ok ? "" : l.reason;
    };
    expect(reason("starter@0123456789ab")).toContain("private build input");
    expect(reason("Starter@0123")).toContain("<id>@<hash12>");
    // The manifest names a hash the files no longer have: an edit after it was named.
    const real = seedHash(Object.entries(FILES).map(([path, content]) => ({ path, content })));
    const stale = `${real.slice(0, 12)}${"0".repeat(52)}`;
    expect(reason(writeSeed(mods, "edited", FILES, { manifestHash: stale }).ref)).toContain("the files changed after it was named");
    expect(reason(writeSeed(mods, "renamed", FILES, { manifestId: "other" }).ref)).toContain('names the id "other"');
    expect(reason(writeSeed(mods, "nomain", { "lib/wait.ts": WAIT_LIB }).ref)).toContain("no main.ts");
    const many = Object.fromEntries([["main.ts", PLAY_MAIN], ...Array.from({ length: SEED_LIMITS.files }, (_, i) => [`lib/f${i}.ts`, "export {};\n"])]);
    expect(reason(writeSeed(mods, "many", many).ref)).toContain(`more than ${SEED_LIMITS.files}`);
    expect(reason(writeSeed(mods, "big", { ...FILES, "lib/big.ts": `// ${"x".repeat(SEED_LIMITS.fileChars)}\n` }).ref)).toContain(`more than ${SEED_LIMITS.fileChars}`);
    expect(reason(writeSeed(mods, "notts", { ...FILES, "lib/data.json": "{}" }).ref)).toContain("not a TypeScript file");
  });
});

describe("only a probe on the program loop, one character, may carry a seed", () => {
  const mods = tempDir("wb-seed-mods-");
  const s = writeSeed(mods, "starter", FILES);
  const env = { [SEED_MODULES_ENV]: mods };
  const seed = { id: "starter", hash: s.hash, files: ["lib/wait.ts", "main.ts"] };

  test("a scored eval refuses a seed, at launch and in a stored config", () => {
    for (const episode of ["e90", "e360"]) {
      const launch = () => configFromArgs(["--driver", "openai", "--model", "m", "--episode", episode, "--race", episode === "e90" ? "1" : "3", "--class", "2", "--seed", s.ref], env);
      expect(launch).toThrow(SeedLaunchError);
      expect(launch).toThrow("probe campaign's");
      expect(() => loadRunConfig({ driver: "openai", model: "m", episode, loop: "program", seed })).toThrow("probe campaign's");
    }
  });

  test("freeplay, an unnamed launch, the snippet loop, fan-out, a party and the external driver refuse it too", () => {
    expect(() => configFromArgs(["--driver", "openai", "--model", "m", "--episode", "freeplay", "--seed", s.ref], env)).toThrow(SeedLaunchError);
    expect(() => configFromArgs(["--driver", "openai", "--model", "m", "--seed", s.ref], env)).toThrow(SeedLaunchError);
    const base = { episode: "probing" as const, loop: "program" as const, driver: "openai" as const, seed };
    expect(seedRefusal(base)).toBeNull();
    expect(seedRefusal({ ...base, loop: "snippet" })).toContain("--loop program");
    expect(seedRefusal({ ...base, fanout: { characters: 2, accounts: ["A", "B"] } })).toContain("several characters");
    expect(seedRefusal({ ...base, party: { id: "p", size: 5, index: 0 } as never })).toContain("party member");
    expect(seedRefusal({ ...base, continuedFrom: "run-1" })).toContain("continuation");
    expect(seedRefusal({ ...base, driver: "external" })).toContain("external");
    expect(seedRefusal({ ...base, seed: undefined, episode: "e90" })).toBeNull();
    const snippet = probeArgs().map((a, i, all) => (all[i - 1] === "--loop" ? "snippet" : a));
    expect(() => configFromArgs([...snippet, "--seed", s.ref], env)).toThrow("--loop program");
  });

  test("a probe on the program loop is stamped with it, and the system prompt does not move", () => {
    const c = configFromArgs([...probeArgs(), "--seed", s.ref], env);
    expect(c.seed).toEqual(seed);
    const plain = configFromArgs(probeArgs(), env);
    expect(plain.seed).toBeUndefined();
    const seeded = comparabilityOf(c, "0.6.0");
    const unseeded = comparabilityOf(plain, "0.6.0");
    expect(seeded.promptHash).toBe(unseeded.promptHash);
    expect(seeded.promptChars).toBe(unseeded.promptChars);
    // The key is the tuple's last, so every field before it reads as it did.
    expect(Object.keys(seeded).at(-1)).toBe("seed");
    const { seed: _seed, ...rest } = seeded;
    expect(JSON.stringify(rest)).toBe(JSON.stringify(unseeded));
    // A resume keeps it: the stored config parses back to the same seed.
    expect(loadRunConfig(JSON.parse(JSON.stringify(c))).seed).toEqual(seed);
  });

  test("a build without the seed refuses the launch in one plain line", () => {
    expect(() => configFromArgs([...probeArgs(), "--seed", "absent@0123456789ab"], env)).toThrow("private build input");
  });
});

describe("the first turn's line", () => {
  test("names the files, sorted, and whether they loaded; it never says seed", () => {
    expect(workspaceFilesNote({ files: ["main.ts", "lib/wait.ts"] })).toBe(
      "Your workspace already holds files: lib/wait.ts, main.ts. They are loaded and nothing is running. They are yours to run, read, change or delete.",
    );
    expect(workspaceFilesNote({ files: ["main.ts"], loadError: "main.ts:1 parse error" })).toBe(
      "Your workspace already holds files: main.ts. They did not load: main.ts:1 parse error. Nothing is running. They are yours to read, change or delete.",
    );
    expect(workspaceFilesNote({ files: ["main.ts"] }).toLowerCase()).not.toContain("seed");
  });
});

describe("a seeded launch, end to end (run.ts, the stub driver)", () => {
  const launch = async (files: Record<string, string>, extra: string[] = []) => {
    const mods = tempDir("wb-seed-mods-");
    const s = writeSeed(mods, "starter", files);
    const probe = goldenLaunches(tempDir("wb-seed-probe-"))["probe-program"]!;
    const run = await stubLaunch(tempDir("wb-seed-run-"), [...probe, "--seed", s.ref, ...extra], { [SEED_MODULES_ENV]: mods });
    return { ...run, seed: s };
  };

  test("copies the files, loads them as version 1 starting nothing, stamps the seed and says so once", async () => {
    const run = await launch(FILES);
    expect(run.code).toBe(0);
    for (const [path, content] of Object.entries(FILES)) expect(readFileSync(join(run.runDir, "program", "files", path), "utf8")).toBe(content);
    expect(existsSync(join(run.runDir, "program", "files", "memory.json"))).toBe(false);
    const meta = readMeta(run.runDir)!;
    expect(meta.config.seed).toEqual({ id: "starter", hash: run.seed.hash, files: ["lib/wait.ts", "main.ts"] });
    expect(meta.comparability?.seed).toEqual({ id: "starter", hash: run.seed.hash });
    const deploys = readTrajectory(run.runDir).filter((r) => r.t === "deploy") as unknown as { ok: boolean; by: string; deploy: number; routines: string[] }[];
    expect(deploys).toEqual([expect.objectContaining({ ok: true, by: "carried", deploy: 1, routines: ["play"] })]);
    const line = "- session_note: Your workspace already holds files: lib/wait.ts, main.ts. They are loaded and nothing is running. They are yours to run, read, change or delete.";
    const notices = noticesOf(run.first!.user);
    expect(notices.split("\n").filter((l) => l === line)).toHaveLength(1);
    // The session note comes first, as on every launch; the line follows it.
    expect(notices.split("\n").at(-1)).toBe(line);
    // Nothing was started: no routine row in the registry is running.
    const registry = JSON.parse(readFileSync(join(run.runDir, "program", "registry.json"), "utf8")) as { deploy: number | null; routines: { state: string }[] };
    expect(registry.deploy).toBe(1);
    expect(registry.routines).toEqual([]);
  }, 30_000);

  test("the system prompt is the unseeded probe's", async () => {
    const seeded = await launch(FILES);
    const plain = await stubLaunch(tempDir("wb-seed-run-"), goldenLaunches(tempDir("wb-seed-probe-"))["probe-program"]!);
    expect(seeded.first!.systemHash).toBe(plain.first!.systemHash);
  }, 30_000);

  test("files that do not load are named with the load's error, and nothing runs", async () => {
    const run = await launch({ ...FILES, "main.ts": "export async function play( {" });
    expect(run.code).toBe(0);
    const notices = noticesOf(run.first!.user).split("\n");
    const line = notices.find((l) => l.startsWith("- session_note: Your workspace already holds files:"));
    expect(line).toStartWith("- session_note: Your workspace already holds files: lib/wait.ts, main.ts. They did not load: ");
    expect(line).toContain("main.ts:1");
    expect(line).toEndWith(". Nothing is running. They are yours to read, change or delete.");
  }, 30_000);

  test("a scored episode's launch exits 2 before anything is written; so does --seed on a resume", async () => {
    const mods = tempDir("wb-seed-mods-");
    const s = writeSeed(mods, "starter", FILES);
    const runsDir = tempDir("wb-seed-run-");
    const e90 = await stubLaunch(runsDir, ["--episode", "e90", "--race", "1", "--class", "2", "--loop", "program", "--seed", s.ref], { [SEED_MODULES_ENV]: mods });
    expect(e90.code).toBe(2);
    expect(e90.stderr).toContain("probe campaign's");
    expect(existsSync(e90.runDir)).toBe(false);
    const resumed = await stubLaunch(runsDir, ["--resume", "run-x", "--seed", s.ref], { [SEED_MODULES_ENV]: mods });
    expect(resumed.code).toBe(2);
    expect(resumed.stderr).toContain("a resumed run keeps");
  }, 30_000);
});

describe("the flag, from a campaign arm's args to the launch", () => {
  test("run.ts reads it, and an arm may carry it", () => {
    expect(parseRunArgs(["--seed", "starter@0123456789ab"])).toEqual({ seed: "starter@0123456789ab" });
    expect(ARM_RESERVED_FLAGS).not.toContain("seed");
  });

  test("a definition refuses an arm whose seed is no ref", () => {
    expect(() => definition({ arms: [{ id: "seeded", args: ["--seed", "starter"] }] })).toThrow("<id>@<hash12>");
    expect(definition({ arms: [{ id: "seeded", args: ["--seed", "starter@0123456789ab"] }] }).arms[0]!.args).toEqual(["--seed", "starter@0123456789ab"]);
  });

  test("a pair the launch would refuse is refused before it launches: the snippet loop, a one-agent arm, a driver not ours", () => {
    const arms = [
      { id: "control" },
      { id: "seeded", args: ["--seed", "starter@0123456789ab"] },
      { id: "seeded-snippet", args: ["--seed", "starter@0123456789ab", "--loop", "snippet"] },
      { id: "seeded-fanout", agents: 1, args: ["--seed", "starter@0123456789ab"] },
    ];
    const campaign = { name: "seeded", version: 1, arms, assignments: [{ model: "fixed" }, { model: "ext" }] } as unknown as Parameters<typeof campaignPairRefusals>[0];
    const refused = campaignPairRefusals(campaign, { fixed: { driver: "openai" }, ext: { driver: "external" } });
    expect(refused.map((r) => `${r.ref}:${r.arm}`).sort()).toEqual(["ext:seeded", "ext:seeded-fanout", "ext:seeded-snippet", "fixed:seeded-fanout", "fixed:seeded-snippet"]);
    expect(refused.find((r) => r.ref === "fixed" && r.arm === "seeded-snippet")!.reason).toContain("--loop program");
    expect(refused.find((r) => r.ref === "fixed" && r.arm === "seeded-fanout")!.reason).toContain("several characters");
  });
});
