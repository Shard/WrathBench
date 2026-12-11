/**
 * A solo staged start (`start.kit`, no party): what a definition may say, the
 * launch half its campaign file carries, the store row it takes, and what a
 * launch stamps. Fixture-based: nothing stages or launches.
 */

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { campaignDefinitionSchema, issuesOf, soloStartOf } from "../src/campaign-def";
import { CAMPAIGN_FILE, campaignFileOf, parseCampaignFile, writeCampaignFile, type CampaignFile } from "../src/campaign-file";
import { campaignLaunch, CampaignLaunchError } from "../src/campaign-launch";
import { parseCampaigns, parseCampaignDefinitions } from "../src/campaigns";
import { derivedCharacterName, isValidCharacterName } from "../src/character-name";
import { createsRaceClass, factionOfRace } from "../src/characters";
import { loadRunConfig } from "../src/config";
import { startLabelOf, type SoloLaunch } from "../src/party";
import { defsBlock, definition } from "./fixtures/campaigns";
import { tempDirs } from "./fixtures/temp-dirs";

const tempDir = tempDirs();

/** A one-cell solo staged definition in the creation kit. */
function soloDefinition(over: Record<string, unknown> = {}) {
  return definition({
    id: "solo",
    cells: [{ id: "human-paladin", race: 1, class: 2 }],
    objective: "Do the thing.",
    stopAtLevel: null,
    start: { staged: "trainer-northshire", level: 4, kit: "creation" },
    ...over,
  });
}

const issues = (over: Record<string, unknown>): string => {
  const base = { ...soloDefinition() } as Record<string, unknown>;
  const parsed = campaignDefinitionSchema.safeParse({ ...base, ...over });
  return parsed.success ? "" : issuesOf(parsed.error);
};

const LAUNCH: SoloLaunch = { account: "EVAL03", character: derivedCharacterName("run-solo", 0), spot: 1, staging: "sha256:0123456789abcdef" };

function published(def = soloDefinition()) {
  return parseCampaignDefinitions(defsBlock(def)).definitions[0]!;
}

describe("what a solo staged definition may say", () => {
  test("a staged start with no party says what it is staged in", () => {
    expect(issues({})).toBe("");
    expect(issues({ start: { staged: "trainer-northshire", level: 4 } })).toContain("a staged start with no party is one character's: give start.kit");
    expect(issues({ start: { staged: "trainer-northshire", level: 4, kit: "loadout" } })).toBe("");
    expect(issues({ start: { staged: "trainer-northshire", level: 4, kit: "gear" } })).not.toBe("");
  });

  test("a creation kit's cells are pairs the client creates, all of one side", () => {
    expect(issues({ cells: [{ id: "human-hunter", race: 1, class: 3 }] })).toContain("the client creates no race 1, class 3");
    expect(issues({ cells: [{ id: "human-paladin", race: 1, class: 2 }, { id: "orc-warrior", race: 2, class: 1 }] })).toContain("all of one side");
    expect(issues({ cells: [{ id: "human-paladin", race: 1, class: 2 }, { id: "gnome-mage", race: 7, class: 8 }] })).toBe("");
  });

  test("a party names no kit: its members wear their loadouts", () => {
    const party = definition({
      start: { staged: "moonbrook-mine", level: 20 },
      party: {
        size: 2,
        members: [
          { id: "tank", role: "tank", race: 1, class: 1, character: "Brannoc", objective: "o" },
          { id: "healer", role: "healer", race: 3, class: 5, character: "Hilda", objective: "o" },
        ],
      },
      cells: [{ id: "party", race: 1, class: 1 }],
    } as never);
    const withKit = campaignDefinitionSchema.safeParse({ ...party, start: { staged: "moonbrook-mine", level: 20, kit: "loadout" } });
    expect(withKit.success ? "" : issuesOf(withKit.error)).toContain("kit is a solo staged start's");
    expect(soloStartOf(party)).toBeNull();
    expect(soloStartOf(soloDefinition())).toEqual({ staged: "trainer-northshire", level: 4, kit: "creation" });
  });

  test("an arm may seed a solo staged character's workspace", () => {
    // An assigned module: the release image takes no static --seed (seed.ts).
    expect(issues({ arms: [{ id: "seeded", seed: "assigned" }] })).toBe("");
  });

  test("the client's pairs and sides", () => {
    expect(createsRaceClass(11, 5)).toBe(true);
    expect(createsRaceClass(7, 2)).toBe(false);
    expect([factionOfRace(3), factionOfRace(10), factionOfRace(9)]).toEqual(["alliance", "horde", null]);
  });
});

describe("the solo launch half", () => {
  test("a derived character name passes the game's rules and is the run id's", () => {
    expect(isValidCharacterName(LAUNCH.character)).toBe(true);
    expect(derivedCharacterName("run-solo", 0)).toBe(LAUNCH.character);
    expect(derivedCharacterName("run-other", 0)).not.toBe(LAUNCH.character);
  });

  test("a campaign file carries it only on a solo staged definition", () => {
    const pub = published();
    const file: CampaignFile = { ...campaignFileOf(pub, "human-paladin"), solo: LAUNCH };
    expect(parseCampaignFile(JSON.parse(JSON.stringify(file))).solo).toEqual(LAUNCH);
    const fresh = parseCampaignDefinitions(defsBlock(definition())).definitions[0]!;
    expect(() => parseCampaignFile(JSON.parse(JSON.stringify({ ...campaignFileOf(fresh, "a"), solo: LAUNCH })))).toThrow("has no solo staged start");
  });

  test("a launch takes the staged character by its name, and stamps its start as labels", () => {
    const dir = tempDir("wb-solo-launch-");
    writeCampaignFile(dir, { ...campaignFileOf(published(), "human-paladin"), solo: LAUNCH });
    const path = join(dir, CAMPAIGN_FILE);
    const raw = campaignLaunch({ "campaign-file": path, episode: "probing", character: LAUNCH.character }, {})!;
    expect(raw).toMatchObject({ character: LAUNCH.character, race: 1, class: 2, cell: "human-paladin", objective: "Do the thing." });
    expect(raw["start"]).toEqual({ scenario: "trainer-northshire", kit: "creation", spot: 1, stagingHash: LAUNCH.staging });
    expect(raw["party"]).toBeUndefined();
    expect(() => campaignLaunch({ "campaign-file": path, episode: "probing", character: "Someoneelse" }, {})).toThrow(CampaignLaunchError);
    expect(() => campaignLaunch({ "campaign-file": path, episode: "probing" }, {})).toThrow("--character");
    expect(() => campaignLaunch({ "campaign-file": path, episode: "probing", character: LAUNCH.character, account: "EVAL04" }, {})).toThrow("staged on EVAL03");
  });

  test("a solo staged file without its launch half is the fleet's to launch", () => {
    const dir = tempDir("wb-solo-bare-");
    writeCampaignFile(dir, campaignFileOf(published(), "human-paladin"));
    expect(() => campaignLaunch({ "campaign-file": join(dir, CAMPAIGN_FILE), episode: "probing", character: LAUNCH.character }, {})).toThrow("names none");
  });

  test("the start label rides the run's config and is no key of it", () => {
    const start = startLabelOf({ staged: "trainer-northshire", kit: "creation" }, LAUNCH);
    expect(start).toEqual({ scenario: "trainer-northshire", kit: "creation", spot: 1, stagingHash: LAUNCH.staging });
    const config = loadRunConfig({ runId: "r", token: "t", driver: "openai", model: "m", account: "EVAL03", episode: "probing", start } as never);
    expect(config.start).toEqual(start);
  });
});

describe("the store row", () => {
  const def = soloDefinition();
  const row = (spec: Record<string, unknown>) => parseCampaigns({ solo: { version: 1, assignments: [{ model: "m" }], ...spec } }, parseCampaignDefinitions(defsBlock(def)).definitions);

  test("draws its one account from the eval pool, and takes nothing else", () => {
    const drawn = row({ accounts: "evals" });
    expect(drawn.refused).toEqual([]);
    expect(drawn.campaigns[0]).toMatchObject({ name: "solo", drawsAccounts: true });
    expect(drawn.campaigns[0]!.account).toBeUndefined();
    expect(row({}).refused[0]!.reason).toContain('give accounts "evals"');
    expect(row({ account: "RUNNER" }).refused[0]!.reason).toContain("not account");
    expect(row({ accounts: ["EVAL01"] }).refused[0]!.reason).toContain('give accounts "evals"');
  });
});
