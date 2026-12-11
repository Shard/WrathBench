/**
 * A solo staged start in the fleet and the stager: one character, alone, on
 * one eval-pool account the attempt draws, staged as character creation made
 * it (`kit: "creation"`) or in its class's loadout (`kit: "loadout"`), on the
 * spot the attempt's ordinal draws. What the stager takes and refuses before
 * anything is touched, what the creation kit writes, the spawn's launch half
 * and staging hash, and the roster's request, flags and stub. Fixture-based:
 * nothing launches a run, talks to a module or writes a store. The live
 * staging is proven by a staging in the runner pod after a release.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CAMPAIGN_FILE, writeCampaignFile } from "../runner/src/campaign-file";
import { campaignLaunch } from "../runner/src/campaign-launch";
import { derivedCharacterName } from "../runner/src/character-name";
import type { CampaignDefinition } from "../runner/src/campaign-def";
import { checkedIn, checkedInFiles, defsBlock, definition } from "../runner/test/fixtures/campaigns";
import { soloStartOf } from "../runner/src/campaign-def";
import { buildStatements } from "./fixtures/apply";
import { SCENARIOS, type Scenario } from "./fixtures/scenarios";
import { checkStageRequest, creationScenario, parseStageRequest, soloSpotCount, type StageRequest } from "./fixtures/stage-party";
import { parseFleet, pinnedCampaignJobs, type FleetConfig } from "./run-fleet-config";
import { evalPoolDraw, evalPoolTaken, fillEntries, jobSpawn } from "./run-fleet-plan";
import { episodeFlags, resolve, soloStageRequestOf, stagedSoloFile, writeLaunchFailure } from "./run-roster";
import { soloLaunchOf, soloSpotOf, soloStagingHash } from "./solo-launch";
import { tempDirs } from "./temp-dirs";
import { MODULE_DEFS, MODULE_SUITES } from "../runner/src/module-store";
import { readModuleSuite, suiteIssues, type ModuleSuite } from "../runner/src/module-suite";
import { moduleDoc } from "../runner/test/fixtures/module-store";
import { PLAY_MAIN, WAIT_LIB } from "../runner/test/fixtures/seed-modules";

const tempDir = tempDirs();
const STAMP = "20261211";
const ROSTER = { son2: { tier: "t1", model: "sonnet", driver: "claude-code", effort: "max" } };
const CREDENTIALS = { "claude-2": { provider: "claude", secretEnv: "CLAUDE_CODE_OAUTH_TOKEN_2", slots: 20, billing: "paid", enabled: true } };
const ENV = { WRATHBENCH_EVAL_POOL_SIZE: "10" };

function solo(over: Partial<CampaignDefinition> = {}): CampaignDefinition {
  return definition({
    id: "solo",
    cells: [{ id: "human-warrior", race: 1, class: 1 }],
    objective: "Do the thing.",
    stopAtLevel: null,
    resume: false,
    start: { staged: "vineyard-last-kill", level: 1, kit: "creation" },
    ...over,
  });
}

function fleet(def: CampaignDefinition): FleetConfig {
  return parseFleet(
    {
      _notes: ["n"],
      accounts: { pool: ["RUNNER", "RUNNER2"] },
      roster: ROSTER,
      credentials: CREDENTIALS,
      policy: { worlds: "evals" },
      "campaign-defs": defsBlock(def),
      campaigns: { [def.id]: { version: def.version, assignments: [{ model: "son2" }], accounts: "evals", credential: "claude-2" } },
      queue: [],
    },
    { env: ENV },
  );
}

/** One member, as the roster asks for a solo staged character. */
function soloRequest(over: Partial<StageRequest> = {}, member: Partial<StageRequest["members"][number]> = {}): StageRequest {
  return {
    party: "fleet-solo-human-warrior-base-sonnet-max-20261211",
    campaign: "solo",
    version: 1,
    scenario: "vineyard-last-kill",
    level: 1,
    kit: "creation",
    spot: 0,
    members: [{ member: "solo", race: 1, class: 1, character: "Qwertyuiop", account: "EVAL01", runId: "fleet-solo", ...member }],
    ...over,
  };
}

describe("the stager's solo request", () => {
  test("parses with a kit and a spot and no role; a spot is a solo start's alone", () => {
    const ok = parseStageRequest(JSON.parse(JSON.stringify(soloRequest())));
    expect(ok.ok).toBe(true);
    const bad = (doc: unknown) => {
      const r = parseStageRequest(doc);
      return r.ok ? "" : r.errors.join("; ");
    };
    expect(bad({ ...soloRequest(), kit: "gear" })).toContain("kit must be one of creation, loadout");
    expect(bad({ ...soloRequest(), spot: -1 })).toContain("spot must be a non-negative integer");
    const { kit: _kit, ...noKit } = soloRequest();
    expect(bad(noKit)).toContain("spot is a solo staged start's");
    expect(bad({ ...noKit, spot: undefined })).toContain("members[0].role must be a non-empty string");
  });

  test("a creation kit stages one character at its scenario's own level: 1, 5, 12 and 80", () => {
    const cases: [string, number, number, number][] = [
      ["vineyard-last-kill", 1, 1, 1],
      ["felix-bucket", 5, 3, 2],
      ["coldridge-valley", 12, 7, 8],
      ["steep-dunmorogh-ridge", 80, 3, 1],
    ];
    for (const [scenario, level, race, klass] of cases) {
      expect([scenario, checkStageRequest(soloRequest({ scenario, level }, { race, class: klass }))]).toEqual([scenario, []]);
    }
  });

  test("a creation kit refuses another level, a pair the client does not create, two members, a spot the scenario lacks, and an account outside the pools", () => {
    expect(checkStageRequest(soloRequest({ level: 5 })).join("; ")).toContain("'vineyard-last-kill' is level 1");
    expect(checkStageRequest(soloRequest({}, { race: 1, class: 3 })).join("; ")).toContain("the client creates no race 1, class 3");
    const two = soloRequest();
    two.members.push({ ...two.members[0]!, member: "other", character: "Asdfghjkl", account: "EVAL02" });
    expect(checkStageRequest(two).join("; ")).toContain("stages one character, got 2");
    expect(checkStageRequest(soloRequest({ spot: 1 })).join("; ")).toContain("has 1 place to start");
    expect(checkStageRequest(soloRequest({}, { account: "RUNNER" })).join("; ")).toContain("refusing to stage on 'RUNNER'");
  });

  test("a loadout kit wears its class's loadout whatever its party role, at 20, 24 or a bracket, never at 80 or another level", () => {
    const at = (level: number, race: number, klass: number, scenario = "moonbrook-mine", spot = 3) => checkStageRequest(soloRequest({ kit: "loadout", scenario, level, spot }, { race, class: klass })).join("; ");
    expect(at(20, 1, 1)).toBe("");
    expect(at(20, 3, 5)).toBe("");
    expect(at(24, 1, 4)).toBe("");
    expect(at(20, 1, 1, "northshire-fresh", 0)).toBe("");
    expect(at(12, 1, 1)).toContain("no level 12 extension");
    expect(at(80, 1, 1)).toContain("names its spec");
    expect(at(20, 7, 8)).toContain("Human Mage (race 1); the member is race 7");
  });

  test("a party's request is what it always was: no kit, a role per member", () => {
    const { kit: _k, spot: _s, ...party } = soloRequest({}, { role: "tank" });
    expect(checkStageRequest({ ...party, scenario: "moonbrook-mine", level: 20 })).toEqual([]);
  });
});

describe("what a creation kit writes", () => {
  test("the scenario as written, on the drawn spot, skills at the level's cap, and nothing of a loadout", () => {
    const base = SCENARIOS["felix-bucket"] as Scenario;
    const s = creationScenario(base, 0);
    expect(s.position).toEqual(base.position);
    expect(s).toMatchObject({ level: 5, maxSkills: true, quests: { inProgress: [3361] } });
    expect(s.talents).toBeUndefined();
    expect(s.partySpots).toBeUndefined();
    expect(() => buildStatements(7, s)).not.toThrow();
    const spots = SCENARIOS["moonbrook-mine"] as Scenario;
    expect(creationScenario(spots, 4).position).toEqual(spots.partySpots![4]!);
    expect(() => creationScenario(spots, 5)).toThrow();
  });

  test("a scenario with spots has as many places to start; one without has one", () => {
    expect(soloSpotCount(SCENARIOS["moonbrook-mine"] as Scenario)).toBe(5);
    expect(soloSpotCount(SCENARIOS["trainer-northshire"] as Scenario)).toBe(1);
  });
});

describe("the solo launch half and its staging hash", () => {
  const def = solo();

  test("attempt k of every arm draws the same spot: the ordinal over the scenario's spots", () => {
    const spotted = solo({ start: { staged: "moonbrook-mine", level: 20, kit: "loadout" } });
    expect([1, 2, 5, 6, 7].map((k) => soloSpotOf(spotted, k))).toEqual([0, 1, 4, 0, 1]);
    expect([1, 2, 3].map((k) => soloSpotOf(def, k))).toEqual([0, 0, 0]);
  });

  test("names the character from the run id and hashes how it is staged, the same for every arm and attempt", () => {
    const l = soloLaunchOf(def, def.cells[0]!, { runId: "run-a", account: "EVAL04", attempt: 1 });
    expect(l).toEqual({ account: "EVAL04", character: derivedCharacterName("run-a", 0), spot: 0, staging: soloStagingHash(def, def.cells[0]!) });
    expect(soloStagingHash(def, def.cells[0]!)).toMatch(/^sha256:[0-9a-f]{16}$/);
    expect(soloStagingHash(solo({ arms: [{ id: "other" }] }), def.cells[0]!)).toBe(l.staging);
    expect(soloStagingHash(solo({ start: { staged: "felix-bucket", level: 5, kit: "creation" } }), def.cells[0]!)).not.toBe(l.staging);
    const loadout = solo({ start: { staged: "moonbrook-mine", level: 20, kit: "loadout" } });
    expect(soloStagingHash(loadout, { race: 1, class: 1 })).not.toBe(soloStagingHash(loadout, { race: 1, class: 8 }));
  });
});

describe("the checked-in solo staged definitions", () => {
  const solos = checkedInFiles()
    .map((f) => checkedIn(f.replace(/\.json$/, "")))
    .filter((d) => soloStartOf(d) !== null);

  test("there are some: the loop below is not run over nothing", () => {
    expect(solos.length).toBeGreaterThan(0);
  });

  for (const d of solos) {
    test(`${d.id}@${d.version}: the stager takes every cell on every spot, and the staging hashes`, () => {
      const start = soloStartOf(d)!;
      const spots = soloSpotCount(SCENARIOS[start.staged as keyof typeof SCENARIOS] as Scenario);
      for (const c of d.cells) {
        for (let spot = 0; spot < spots; spot++) {
          const req = soloRequest({ campaign: d.id, version: d.version, scenario: start.staged, level: start.level, kit: start.kit, spot }, { race: c.race, class: c.class, account: "EVAL07" });
          expect([c.id, spot, checkStageRequest(req)]).toEqual([c.id, spot, []]);
        }
        expect(soloStagingHash(d, c)).toMatch(/^sha256:[0-9a-f]{16}$/);
      }
    });
  }
});

describe("the module suite ml@2 over the checked-in definitions", () => {
  const suite = (readModuleSuite("ml@2") as { suite: ModuleSuite }).suite;
  const defs = [...new Set(suite.scenarios.map((s) => s.definition))].map((r) => checkedIn(r));
  const MODULE = moduleDoc("starter", { "main.ts": PLAY_MAIN, "lib/wait.ts": WAIT_LIB }, { entry: { routine: "play" } });
  const MODULE_REF = `${MODULE.id}@${MODULE.hash.slice(0, 12)}`;
  const cfg = parseFleet(
    {
      _notes: ["n"],
      accounts: { pool: ["RUNNER", "RUNNER2"] },
      roster: { subject: { tier: "t1", model: "z-ai/glm-5.2:free", campaignOnly: true }, alone: { model: "module-alone", driver: "module", tier: "t1" } },
      policy: { worlds: "evals", runPods: "probes" },
      "campaign-defs": defsBlock(...defs),
      [MODULE_DEFS]: { [MODULE_REF]: MODULE },
      [MODULE_SUITES]: {
        ml: {
          version: 2,
          enabled: true,
          subjects: [{ model: "subject", runsPerCell: 4, arms: ["control", "seeded"] }],
          alone: { model: "alone", runsPerCell: 2, arms: ["alone"] },
          modules: [{ ref: MODULE_REF, status: "promoted", addedAt: 1 }],
          champion: MODULE_REF,
        },
      },
      queue: [],
    },
    // Eleven solo staged campaigns, each an account an attempt: a pool of ten holds the eleventh.
    { env: { WRATHBENCH_EVAL_POOL_SIZE: "12" }, onCluster: true },
  );

  test("twenty scenarios, fourteen to climb and six held out, each a cell of a definition whose arms take the assigned module", () => {
    expect(suite.scenarios).toHaveLength(20);
    expect(suite.scenarios.filter((s) => s.split === "heldout").map((s) => s.id)).toEqual(["climb-ammen-vale", "climb-camp-narache", "item-started-quest", "steep-walk", "elite-solo-mage", "bags-full-priest"]);
    expect(suiteIssues(suite, (r) => defs.find((d) => `${d.id}@${d.version}` === r))).toEqual([]);
    for (const d of defs) {
      expect([d.id, d.arms.map((a) => [a.id, a.seed ?? null, (a.args ?? []).includes("--seed")])]).toEqual([d.id, [["control", null, false], ["seeded", "assigned", false], ["alone", "assigned", false]]]);
    }
  });

  test("a suite row expands it into twelve campaigns with no refusal, and every solo staged one draws its account from the eval pool", () => {
    expect(cfg.campaignRefusals).toEqual([]);
    expect(cfg.campaigns.map((c) => c.name).sort()).toEqual(defs.map((d) => d.id).sort());
    for (const c of cfg.campaigns) {
      expect([c.name, c.refusedPairs, c.drawsAccounts === true]).toEqual([c.name, [], soloStartOf(c.def) !== null]);
    }
    const draw = evalPoolDraw({ mode: "evals", pool: cfg.accounts.evalPool!, taken: evalPoolTaken([], []), held: () => undefined });
    const jobs = pinnedCampaignJobs(cfg, [], undefined, draw);
    // Every solo staged campaign is a pinned job on one drawn eval account; the fresh climb is the policy's.
    expect(jobs.map((j) => j.probe!.campaign).sort()).toEqual(defs.filter((d) => soloStartOf(d) !== null).map((d) => d.id).sort());
    for (const j of jobs) expect(j.accounts).toHaveLength(1);
  });
});

describe("in the fleet", () => {
  const def = solo();
  const cfg = fleet(def);

  test("draws one eval-pool account per attempt", () => {
    const draw = evalPoolDraw({ mode: "evals", pool: cfg.accounts.evalPool!, taken: evalPoolTaken([], []), held: () => undefined });
    const [job] = pinnedCampaignJobs(cfg, [], undefined, draw);
    expect(job).toMatchObject({ name: "solo-human-warrior-base", accounts: ["EVAL01"], attempt: 1 });
    expect(job!.fanout).toBeUndefined();
  });

  test("spawns one run on it with the solo half, and the roster stages it alone and launches it on the character", () => {
    const draw = evalPoolDraw({ mode: "evals", pool: cfg.accounts.evalPool!, taken: evalPoolTaken([], []), held: () => undefined });
    const [job] = pinnedCampaignJobs(cfg, [], undefined, draw);
    const spawn = jobSpawn(job!, cfg.roster, job!.account!, STAMP, undefined, cfg.campaigns);
    expect(spawn).toMatchObject({ account: "EVAL01", accounts: ["EVAL01"], loop: false });
    const [spec] = resolve(fillEntries(spawn, STAMP), STAMP);
    const launch = spec!.campaignFile!.solo!;
    expect(launch).toEqual({ account: "EVAL01", character: derivedCharacterName(spec!.runId, 0), spot: 0, staging: soloStagingHash(def, def.cells[0]!) });

    const req = soloStageRequestOf(spec!);
    expect(req).toEqual({
      party: spec!.runId,
      campaign: "solo",
      version: 1,
      scenario: "vineyard-last-kill",
      level: 1,
      kit: "creation",
      spot: 0,
      members: [{ member: "solo", race: 1, class: 1, character: launch.character, account: "EVAL01", runId: spec!.runId }],
    });
    expect(checkStageRequest(req)).toEqual([]);

    const flags = episodeFlags(spec!, false);
    expect(flags.slice(flags.indexOf("--character"), flags.indexOf("--character") + 2)).toEqual(["--character", launch.character]);
    expect(flags.slice(flags.indexOf("--account"), flags.indexOf("--account") + 2)).toEqual(["--account", "EVAL01"]);

    // The stager's guid reaches the file the run reads, and the run stamps its start.
    const dir = tempDir("wb-solo-fleet-");
    const staged = stagedSoloFile(spec!.campaignFile!, [{ member: "solo", guid: "4242" }]);
    expect(staged.solo!.guid).toBe("4242");
    writeCampaignFile(dir, staged);
    const raw = campaignLaunch({ "campaign-file": join(dir, CAMPAIGN_FILE), episode: "probing", character: launch.character, account: "EVAL01" }, {})!;
    expect(raw).toMatchObject({ character: launch.character, start: { scenario: "vineyard-last-kill", kit: "creation", spot: 0, stagingHash: launch.staging } });
  });

  test("a staging that failed leaves a stub naming the character and the start, in its square", () => {
    const draw = evalPoolDraw({ mode: "evals", pool: cfg.accounts.evalPool!, taken: evalPoolTaken([], []), held: () => undefined });
    const [job] = pinnedCampaignJobs(cfg, [], undefined, draw);
    const [spec] = resolve(fillEntries(jobSpawn(job!, cfg.roster, job!.account!, STAMP, undefined, cfg.campaigns), STAMP), STAMP);
    const dir = tempDir("wb-solo-stub-");
    writeLaunchFailure(dir, spec!, "staging: create: refused", { harnessVersion: "harness-1.0-1-gabc1234", now: 1_900_000_000_000 });
    const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as { config: Record<string, unknown>; termination: { reason: string } };
    expect(meta.termination.reason).toBe("launch-failed");
    expect(meta.config).toMatchObject({ campaign: "solo", cell: "human-warrior", account: "EVAL01", character: spec!.campaignFile!.solo!.character, start: { scenario: "vineyard-last-kill", kit: "creation", spot: 0 } });
  });
});
