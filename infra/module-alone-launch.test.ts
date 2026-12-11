/**
 * The module alone (`--driver module`) through the path the fleet launches
 * it: its roster entry parses with no credential and no endpoint, a campaign
 * job for it resolves to an argv that names neither, and that argv with the
 * square's module, read from the config store and written beside the run as
 * the roster writes it, is a launch run.ts accepts, on the program loop with
 * `yield`, the seed stamped and the entry's model kept. The run pod's env is
 * `run-pod.test.ts`'s.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeCampaignFile } from "../runner/src/campaign-file";
import { ConfigStore } from "../runner/src/config-store";
import { readStoredSeed } from "../runner/src/module-store";
import { configFromArgs } from "../runner/src/run";
import { writeSeedFile } from "../runner/src/seed";
import { definition, joined } from "../runner/test/fixtures/campaigns";
import { moduleDoc } from "../runner/test/fixtures/module-store";
import { PLAY_MAIN, WAIT_LIB } from "../runner/test/fixtures/seed-modules";
import { parseFleet } from "./run-fleet-config";
import { jobSpawn } from "./run-fleet-plan";
import { episodeFlags, recordNoModule, resolve, writeLaunchFailure } from "./run-roster";
import { probeRunsOf } from "./run-fleet-config";
import { campaignSquares } from "../runner/src/campaigns";
import { readRunFacts } from "../runner/src/run-fact";
import { isWithheldSeededRun } from "../viewer/runs-source";
import { tempDirs } from "./temp-dirs";

const tempDir = tempDirs();
const STAMP = "20261208";
const ENTRY = { model: "module-alone", driver: "module", tier: "t1" };

describe("the module alone, from its roster entry to run.ts", () => {
  test("its entry parses on a fleet with no credential at all", () => {
    const cfg = parseFleet({ _notes: ["n"], accounts: { pool: ["RUNNER4"] }, roster: { "ml-module-alone": ENTRY }, queue: [] }, { env: {} });
    expect(cfg.roster["ml-module-alone"]).toMatchObject({ model: "module-alone", driver: "module" });
    expect(cfg.credentials).toEqual([]);
  });

  test("a campaign job's argv names no key, base or credential, and with the square's module from the store run.ts launches it", () => {
    const store = new ConfigStore(join(tempDir("wb-module-store-"), "config.sqlite"));
    const doc = moduleDoc("starter", { "main.ts": PLAY_MAIN, "lib/wait.ts": WAIT_LIB }, { entry: { routine: "play" } });
    const { ref } = store.publishModule(doc);
    const def = definition({ id: "ladder", version: 1, cells: [{ id: "a", race: 1, class: 2 }], arms: [{ id: "alone", seed: "assigned" }] });
    const { campaigns } = joined([def], { ladder: { version: 1, assignments: [{ model: "ml-module-alone", runsPerCell: 3 }], modules: [ref] } }, { "ml-module-alone": { driver: "module" } });
    expect(campaigns[0]!.refusedPairs).toEqual([]);
    const job = { ref: "ml-module-alone", refs: ["ml-module-alone"], episode: "probing" as const, repeat: 1, name: "ml-module-alone-probing", enabled: true, source: "policy" as const, attempt: 1, probe: { campaign: "ladder", version: 1, cell: "a", arm: "alone", module: ref } };
    const [spec] = resolve(jobSpawn(job, { "ml-module-alone": ENTRY } as never, "RUNNER1", STAMP, () => true, campaigns).entries, STAMP);
    expect(spec!.seed).toBe(ref);
    const flags = episodeFlags(spec!, false);
    expect(flags.slice(0, 4)).toEqual(["--driver", "module", "--model", "module-alone"]);
    for (const f of ["--api-base", "--api-key-env", "--credential", "--credential-env", "--billing"]) expect(flags).not.toContain(f);
    expect(flags.slice(-2)).toEqual(["--seed", ref]);
    // What the roster writes beside the run before the launch: the campaign file, and the module from the store.
    const runsDir = tempDir("wb-module-runs-");
    const runDir = join(runsDir, spec!.runId);
    const path = writeCampaignFile(runDir, spec!.campaignFile!);
    const read = readStoredSeed(ref, store.db.filename);
    expect(read.ok).toBe(true);
    writeSeedFile(runDir, read.file!);
    const i = flags.indexOf("--campaign-file");
    const config = configFromArgs([...flags.slice(0, i + 1), path, ...flags.slice(i + 2), "--runs-dir", runsDir], {});
    expect(config).toMatchObject({ driver: "module", model: "module-alone", episode: "probing", campaign: "ladder", arm: "alone", ref: "ml-module-alone", loop: "program", yield: true, race: 1, class: 2 });
    expect(config.seed).toEqual({ id: "starter", hash: doc.hash, files: ["lib/wait.ts", "main.ts"] });
    expect(config.apiBase).toBeUndefined();
    expect(config.credential).toBeUndefined();
    store.close();
  });

  test("a module the store cannot give, and a stub with no seed.json, each count as an attempt of the module's square, withheld like its runs", () => {
    const doc = moduleDoc("starter", { "main.ts": PLAY_MAIN, "lib/wait.ts": WAIT_LIB }, { entry: { routine: "play" } });
    const ref = `starter@${doc.hash.slice(0, 12)}`;
    const def = definition({ id: "ladder", version: 1, cells: [{ id: "a", race: 1, class: 2 }], arms: [{ id: "alone", seed: "assigned" }], maxAttemptsPerCell: 2 });
    const { campaigns } = joined([def], { ladder: { version: 1, assignments: [{ model: "ml-module-alone", runsPerCell: 1 }], modules: [ref] } }, { "ml-module-alone": { driver: "module" } });
    const runsDir = tempDir("wb-module-nostore-");
    const specFor = (attempt: number) => {
      const job = { ref: "ml-module-alone", refs: ["ml-module-alone"], episode: "probing" as const, repeat: 1, name: "ml-module-alone-probing", enabled: true, source: "policy" as const, attempt, probe: { campaign: "ladder", version: 1, cell: "a", arm: "alone", module: ref } };
      return resolve(jobSpawn(job, { "ml-module-alone": ENTRY } as never, "RUNNER1", STAMP, () => true, campaigns).entries, STAMP)[0]!;
    };
    // The store had no such row: the roster records the failed attempt, campaign file and all.
    const first = specFor(1);
    recordNoModule(join(runsDir, first.runId), first, `no module: ${ref} is not in the config store`, { harnessVersion: "harness-1.0-1-gabc1234" });
    // run.ts refused the launch and its seed.json is gone: the stub still names the module by its ref.
    const second = specFor(2);
    writeCampaignFile(join(runsDir, second.runId), second.campaignFile!);
    writeLaunchFailure(join(runsDir, second.runId), second, "exit 2", { harnessVersion: "harness-1.0-1-gabc1234" });
    const facts = readRunFacts(runsDir, Date.now(), { includeArchived: true });
    expect(facts.map((f) => [f.terminationReason, f.seed])).toEqual([
      ["launch-failed", ref],
      ["launch-failed", ref],
    ]);
    const [square] = campaignSquares(campaigns[0]!, ["ml-module-alone"], probeRunsOf(facts));
    expect(square).toMatchObject({ module: ref, attempts: 2, done: 0, settled: "capped" });
    for (const id of [first.runId, second.runId]) expect(`${id} ${isWithheldSeededRun(runsDir, id, "ladder")}`).toBe(`${id} true`);
    // A stub beside a seed.json is stamped from it, the full hash and all.
    const third = specFor(3);
    writeSeedFile(join(runsDir, third.runId), { id: doc.id, hash: doc.hash, files: doc.files });
    writeLaunchFailure(join(runsDir, third.runId), third, "exit 2", { harnessVersion: "harness-1.0-1-gabc1234" });
    const meta = JSON.parse(readFileSync(join(runsDir, third.runId, "meta.json"), "utf8")) as { config: { seed?: { hash: string }; seedRef?: string } };
    expect([meta.config.seed?.hash, meta.config.seedRef]).toEqual([doc.hash, undefined]);
  });
});
