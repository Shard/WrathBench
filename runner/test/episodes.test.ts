/**
 * Episode tiers.
 *
 * The load-bearing claims: `--episode` sets the whole leash from one flag, an
 * explicit threshold on top of it still wins but costs the run its tier
 * membership, the id reaches the comparability tuple, and a run that predates
 * the tiers is *labeled* by the reader without ever becoming a member of the
 * group it resembles.
 */

import { describe, expect, test } from "bun:test";
import { comparabilityOf } from "../src/comparability";
import { episodeOverrideOf, loadRunConfig } from "../src/config";
import { EPISODES, EPISODE_IDS, FANOUT_EPISODE_IDS, PARTY_EPISODE_IDS, isFanoutEpisode, matchesTier, playsOnOwnWorld, watchdogsFor } from "../src/episodes";
import { POLICY_EPISODES } from "../src/models";
import { configFromArgs } from "../src/run";
import type { ResultRun, RunRow } from "../../viewer/api-types";
import { episodeOf, isTierMember, unscoredReason } from "../../viewer/results";

const M = 60_000;

function runRow(over: Partial<RunRow> = {}): RunRow {
  return {
    runId: "r", model: "m", driver: "openai", harness: "wrathbench", shakeout: null,
    objective: null, campaign: null, cell: null, extra: false, character: "c", race: 1, raceName: "Human", class: 2,
    className: "Paladin", characterLabel: "Human Paladin", platform: "p", resolvedModel: null, cliVersion: null, apiBase: null, harnessVersion: "v",
    comparability: null, startedAt: 1, endedAt: null, terminationReason: null,
    terminationDetail: null, pauseReason: null, continuedFrom: null, level: null, xp: null, money: null,
    questsCompleted: null, items: null, mtime: null, bytes: null, live: false,
    ...over,
  };
}

function resultRun(over: Partial<ResultRun> = {}): ResultRun {
  return {
    runId: "r", model: "m", platform: null, harnessVersion: "v", harnessSeries: null, extra: false, effort: null,
    race: 1, raceName: "Human", class: 2, className: "Paladin", characterLabel: "Human Paladin",
    campaign: null, cell: null,
    harness: null, promptHash: null, serverBuild: null, wikiCoords: null,
    toolCalls: null, snippets: null, modelResponses: null,
    episode: null, episodeSource: "none", episodeOverride: false, unscored: null,
    startedAt: null, terminationReason: null, levels: [], maxLevel: null,
    questsCompleted: null, maps: [], xp: null, money: null,
    character: null, playtimeMs: null, tokens: null, actualCost: null, pauseReason: null,
    continuedFrom: null, stillborn: null,
    ...over,
  };
}

describe("the table", () => {
  test("every id is its own key, and the numbers are the ones EPISODES.md states", () => {
    for (const id of EPISODE_IDS) expect(EPISODES[id].id).toBe(id);
    expect(EPISODES.e90).toMatchObject({
      minutes: 90, idleMinutes: 20, noXpMinutes: null, toolCalls: 3000,
      objectiveAllowed: false, scored: true,
    });
    expect(EPISODES.e360).toMatchObject({
      minutes: 360, idleMinutes: 20, noXpMinutes: null, objectiveAllowed: false, scored: true,
    });
    // The same rate — 1000 calls per 30 minutes — held across four times the clock.
    expect(EPISODES.e360.toolCalls).toBe(12_000);
    // freeplay pins nothing: the job's own ceiling stands.
    expect(EPISODES.freeplay.toolCalls).toBeNull();
    expect(EPISODES.freeplay).toMatchObject({
      minutes: null, noXpMinutes: null, objectiveAllowed: true, scored: false,
    });
    // probing's ninety minutes is only a fallback (every campaign definition
    // names its own clock), not a leash the tier enforces — which is why it pins no ceiling
    // and why `matchesTier` never reads a probe run as overridden.
    expect(EPISODES.probing).toMatchObject({
      minutes: 90, idleMinutes: 20, noXpMinutes: null, toolCalls: null,
      objectiveAllowed: true, scored: false,
    });
  });

  test("watchdogsFor carries a disabled watchdog through as null, not zero", () => {
    expect(watchdogsFor(EPISODES.e90)).toEqual({ idleMs: 20 * M, noXpMs: null, episodeMs: 90 * M });
    expect(watchdogsFor(EPISODES.e360)).toEqual({ idleMs: 20 * M, noXpMs: null, episodeMs: 360 * M });
    expect(watchdogsFor(EPISODES.freeplay)).toEqual({ idleMs: 20 * M, noXpMs: null, episodeMs: null });
  });

  test("a ceiling the tier does not pin cannot be departed from", () => {
    const leash = { idleMs: 20 * M, noXpMs: null, episodeMs: null };
    // freeplay pins no ceiling, so no ceiling can take a run out of it.
    expect(matchesTier(EPISODES.freeplay, { ...leash, maxToolCalls: 2500 })).toBe(true);
    expect(matchesTier(EPISODES.e90, { idleMs: 20 * M, noXpMs: null, episodeMs: 90 * M, maxToolCalls: 2500 })).toBe(false);
  });
});

describe("the lists read off the table", () => {
  // Each pinned to the literal it replaced, so reading it off the table moved
  // nothing for the ids there are.
  test("the one-agent and the party task ids", () => {
    expect(FANOUT_EPISODE_IDS).toEqual(["deadmines-solo", "onyxia-solo", "naxxramas-solo", "arena", "arena-five"]);
    expect(PARTY_EPISODE_IDS).toEqual(["deadmines"]);
    expect(EPISODE_IDS.filter((id) => isFanoutEpisode(id))).toEqual(["deadmines-solo", "onyxia-solo", "naxxramas-solo", "arena", "arena-five"]);
    expect(isFanoutEpisode(undefined)).toBe(false);
  });

  test("the policy's episodes are the scored ids, in the order they were listed", () => {
    expect(POLICY_EPISODES).toEqual(["e90", "e360", "deadmines-solo", "onyxia-solo", "naxxramas-solo", "deadmines", "arena", "arena-five"]);
  });

  test("the ids that play on a world of their own", () => {
    expect(EPISODE_IDS.filter((id) => playsOnOwnWorld(id))).toEqual(["e90", "e360", "probing", "deadmines-solo", "onyxia-solo", "naxxramas-solo", "deadmines", "arena", "arena-five"]);
    for (const e of ["freeplay", undefined, null, "e90x"]) expect(playsOnOwnWorld(e)).toBe(false);
  });
});

describe("--episode sets the leash", () => {
  test("e90 supplies the idle watchdog, the wall clock and the tool-call ceiling, with no-xp off", () => {
    const c = configFromArgs(["--episode", "e90", "--model", "m"]);
    expect(c.episode).toBe("e90");
    expect(c.watchdogs).toMatchObject({ idleMs: 20 * M, noXpMs: null, episodeMs: 90 * M });
    expect(c.maxToolCallsPerEpisode).toBe(3000);
    expect(episodeOverrideOf(c)).toBe(false);
    expect(comparabilityOf(c, "v").budget.noXpMs).toBeNull();
    // Saying "off" out loud is the tier's own leash, not an override.
    expect(episodeOverrideOf(configFromArgs(["--episode", "e90", "--no-xp-ms", "0"]))).toBe(false);
  });

  test("e360 disables no-xp and supplies the 12000-call ceiling", () => {
    const c = configFromArgs(["--episode", "e360"]);
    expect(c.watchdogs.noXpMs).toBeNull();
    expect(c.watchdogs.episodeMs).toBe(360 * M);
    expect(c.maxToolCallsPerEpisode).toBe(12_000);
    expect(episodeOverrideOf(c)).toBe(false);
    // A different ceiling is an override, same as a different watchdog.
    expect(episodeOverrideOf(configFromArgs(["--episode", "e360", "--max-tool-calls", "2500"]))).toBe(true);
  });

  test("freeplay has no wall clock, keeps only idle, and pins no ceiling", () => {
    const c = configFromArgs(["--episode", "freeplay"]);
    expect(c.maxToolCallsPerEpisode).toBe(500); // the config default, not a tier pin
    expect(c.watchdogs.episodeMs).toBeNull();
    expect(c.watchdogs.noXpMs).toBeNull();
    expect(c.watchdogs.idleMs).toBe(20 * M);
  });

  test("no --episode leaves the bare defaults, no-xp off as on every tier", () => {
    const c = configFromArgs(["--model", "m"]);
    expect(c.episode).toBeUndefined();
    expect(c.watchdogs).toMatchObject({ idleMs: 10 * M, noXpMs: null, episodeMs: 6 * 60 * M });
    expect(episodeOverrideOf(c)).toBe(false);
    // An opt-in still works where a run names it.
    expect(configFromArgs(["--model", "m", "--no-xp-ms", String(45 * M)]).watchdogs.noXpMs).toBe(45 * M);
  });

  test("a stored config keeps the no-xp it was launched with", () => {
    // What a resume parses: meta.json's config carries every watchdog key.
    expect(loadRunConfig({ watchdogs: { noXpMs: 45 * M } }).watchdogs.noXpMs).toBe(45 * M);
    expect(loadRunConfig({ episode: "e90", watchdogs: { idleMs: 20 * M, noXpMs: 20 * M, episodeMs: 90 * M } }).watchdogs.noXpMs).toBe(20 * M);
  });
});

describe("overrides cost membership, not the flag", () => {
  test("an explicit threshold wins and stamps episodeOverride", () => {
    // e90's leash before the no-XP watchdog was turned off: on a launch (or a
    // resume of a run stored with it) it is no longer the tier's.
    const c = configFromArgs(["--episode", "e90", "--no-xp-ms", String(20 * M)]);
    expect(c.watchdogs.noXpMs).toBe(20 * M);
    expect(c.watchdogs.episodeMs).toBe(90 * M); // the rest of the tier still applies
    expect(episodeOverrideOf(c)).toBe(true);
    expect(comparabilityOf(c, "v").episodeOverride).toBe(true);
  });

  test("--watchdogs-json is an override too", () => {
    const c = configFromArgs(["--episode", "e360", "--watchdogs-json", '{"episodeMs":120000}']);
    expect(c.watchdogs.episodeMs).toBe(120_000);
    expect(episodeOverrideOf(c)).toBe(true);
  });

  test("a tighter leash applied on the resume path reads as an override too", () => {
    // Resume rebuilds config from stored meta, never from argv: the predicate
    // has to be over the effective leash, or a restamp would lie: the tuple
    // records what will actually be enforced.
    const launched = configFromArgs(["--episode", "e90"]);
    const resumed = loadRunConfig({
      ...launched,
      watchdogs: { ...launched.watchdogs, episodeMs: 5 * M },
    });
    expect(episodeOverrideOf(resumed)).toBe(true);
    expect(comparabilityOf(resumed, "v").episode).toBe("e90");
  });
});

describe("the tuple", () => {
  test("the id is stamped, and a run with no tier stamps null", () => {
    expect(comparabilityOf(configFromArgs(["--episode", "e360"]), "v").episode).toBe("e360");
    expect(comparabilityOf(configFromArgs([]), "v").episode).toBeNull();
  });
});

describe("the reader labels, it does not enroll", () => {
  test("a stamped tier is read straight off the tuple", () => {
    const c = comparabilityOf(configFromArgs(["--episode", "e90"]), "v");
    expect(episodeOf(runRow({ comparability: c }))).toEqual({
      episode: "e90", source: "stamped", override: false,
    });
  });

  test("a ninety-minute run with no objective is labeled e90, as derived", () => {
    const c = comparabilityOf(loadRunConfig({ watchdogs: { episodeMs: 90 * M } }), "v");
    expect(episodeOf(runRow({ comparability: c }))).toEqual({
      episode: "e90", source: "derived", override: false,
    });
  });

  test("an objective run is labeled freeplay whatever its tuple says", () => {
    expect(episodeOf(runRow({ objective: "walk to Ironforge" }))).toEqual({
      episode: "freeplay", source: "derived", override: false,
    });
  });

  test("a run with no tuple at all is labeled nothing — never guessed at", () => {
    expect(episodeOf(runRow())).toEqual({ episode: null, source: "none", override: false });
  });

  test("a run naming a campaign derives to probing, not to the sandbox", () => {
    // Probe runs are always launched stamped, so this is the tuple-went-missing
    // path — but deriving a commissioned run to `freeplay` would file it in the
    // sandbox, and the campaign name is right there saying otherwise.
    expect(episodeOf(runRow({ campaign: "class-probe", cell: "human-warrior", objective: "play a warrior" }))).toEqual({
      episode: "probing",
      source: "derived",
      override: false,
    });
    const sixHours = comparabilityOf(loadRunConfig({}), "v");
    expect(episodeOf(runRow({ comparability: sixHours })).episode).toBeNull();
  });

  test("only a stamped, un-overridden run is a member of its tier's group", () => {
    expect(isTierMember(resultRun({ episode: "e90", episodeSource: "stamped" }))).toBe(true);
    expect(isTierMember(resultRun({ episode: "e90", episodeSource: "derived" }))).toBe(false);
    expect(
      isTierMember(resultRun({ episode: "e90", episodeSource: "stamped", episodeOverride: true })),
    ).toBe(false);
    expect(isTierMember(resultRun())).toBe(false);
  });
});

describe("scorability", () => {
  test("freeplay is unscored, stamped or derived", () => {
    const c = comparabilityOf(configFromArgs(["--episode", "freeplay"]), "v");
    expect(unscoredReason(runRow({ comparability: c }))).toBe("unscored (episode freeplay)");
    expect(unscoredReason(runRow({ objective: "go" }))).toBe("unscored (operator objective)");
  });

  test("a scored tier stays scored; an override is a membership question, not a stamp", () => {
    const clean = comparabilityOf(configFromArgs(["--episode", "e90"]), "v");
    expect(unscoredReason(runRow({ comparability: clean }))).toBeNull();
    const over = comparabilityOf(configFromArgs(["--episode", "e90", "--idle-ms", "0"]), "v");
    expect(unscoredReason(runRow({ comparability: over }))).toBeNull();
  });

  test("a derived e90 label never flips an old run to unscored", () => {
    const c = comparabilityOf(loadRunConfig({ watchdogs: { episodeMs: 90 * M } }), "v");
    expect(unscoredReason(runRow({ comparability: c }))).toBeNull();
  });
});
