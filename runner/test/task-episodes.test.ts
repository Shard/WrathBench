/**
 * The task episodes (operator, 2026-11-14): `deadmines`, five agents of one
 * model with one character each, and `deadmines-solo`, one agent driving all
 * five. Pinned here:
 *
 * - each id's definition is the build's own, consistent with its row in the
 *   episode table, and its directive is byte for byte the text the
 *   rehearsals ran (deadmines@5's one agent, deadmines@4's members);
 * - the prompt a task run renders is the rehearsal's, byte for byte, while
 *   the run stays scored (a directive is no objective);
 * - the launch takes its whole shape from the id's file, stamps the episode
 *   and no campaign, and carries `agents`, `characters` and the pins into
 *   the tuple as keys — absent on every other run;
 * - a config that does not hold together as its task episode is refused.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ARENA_FORMAT, drawArenas, sideDefinition } from "../src/arena-episode";
import { ARENA_QUEUE_SENTENCE } from "../src/arena-text";
import { campaignDefinitionSchema, campaignHash, type CampaignDefinition } from "../src/campaign-def";
import { launchedDefinition, parseCampaignFile, taskFileOf, writeCampaignFile, type CampaignFile } from "../src/campaign-file";
import { comparabilityOf } from "../src/comparability";
import { loadRunConfig, taskEpisodeRefusal } from "../src/config";
import { EPISODES, TASK_EPISODE_IDS, isLevelEpisode, isScoredEpisode } from "../src/episodes";
import { fanoutLaunchOf, memberRunId, partyLaunchSchema } from "../src/party";
import { buildSystemPrompt, programPromptOf, steeringOf } from "../src/prompt";
import { configFromArgs } from "../src/run";
import { taskDefinition, taskDefinitionProblem, taskHash } from "../src/task-episodes";
import { tempDirs } from "./fixtures/temp-dirs";
import { countedFact } from "./fixtures/counted-fact";
import { DEFAULT_POLICY, projectModel, schedulability } from "../src/models";
import type { RosterModel } from "../src/roster-entry";
import { withoutUnpublishedEpisodes } from "../../viewer/public-projection";

const tempDir = tempDirs();
const ROOT = join(import.meta.dir, "..", "campaigns");
const v4 = campaignDefinitionSchema.parse(JSON.parse(readFileSync(join(ROOT, "deadmines@4.json"), "utf8"))) as CampaignDefinition;
const v5 = campaignDefinitionSchema.parse(JSON.parse(readFileSync(join(ROOT, "deadmines@5.json"), "utf8"))) as CampaignDefinition;
const MODEL = ["--driver", "claude-code", "--model", "sonnet", "--credential", "claude-2", "--credential-env", "CLAUDE_CODE_OAUTH_TOKEN_2"];
const ACCOUNTS = ["EVAL01", "EVAL02", "EVAL03", "EVAL04", "EVAL05"];

function soloFile(): CampaignFile {
  const f = taskFileOf("deadmines-solo");
  return { ...f, staging: "sha256:0123456789abcdef", fanout: fanoutLaunchOf(f.definition.party!, ACCOUNTS) };
}

function memberFile(member: string): CampaignFile {
  const f = taskFileOf("deadmines");
  const def = f.definition.party!;
  const stem = "fleet-sonnet-deadmines-20261114";
  const members = def.members.map((m, i) => ({ member: m.id, role: m.role, runId: memberRunId(stem, m.id), account: ACCOUNTS[i]!, character: m.character }));
  return { ...f, party: partyLaunchSchema.parse({ id: stem, member, members }) };
}

function refused(argv: string[]): string {
  try {
    configFromArgs([...MODEL, ...argv], {});
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error(`launch was accepted: ${argv.join(" ")}`);
}

const DEADMINES_IDS = ["deadmines-solo", "deadmines"] as const;
/**
 * Each raid eval and its probe. `door` is where the eval's directive differs
 * from the probe's, the only place (operator, 2026-12-07): Onyxia's portal
 * stated at z 54 where onyxia@2 states 53, which the module refuses
 * (`portal`, runner/dungeons/onyxias-lair.json).
 */
const RAIDS = [
  { id: "onyxia-solo", probe: "onyxia@2.json", minutes: 180, toolCalls: 16_000, clock: "This run lasts three hours.", door: ["(-4769, -3752, 53)", "(-4769, -3752, 54)"] },
  { id: "naxxramas-solo", probe: "naxxramas@2.json", minutes: 360, toolCalls: 24_000, clock: "This run lasts six hours.", door: null },
] as const;
const probeOf = (file: string) => campaignDefinitionSchema.parse(JSON.parse(readFileSync(join(ROOT, file), "utf8"))) as CampaignDefinition;
/** The probe's directive as the eval states it: byte for byte, but for the door's coordinates where the eval restates them. */
const directiveOf = (r: (typeof RAIDS)[number]): string => {
  const text = probeOf(r.probe).objective!;
  if (r.door === null) return text;
  expect(text.split(r.door[0]).length).toBe(2);
  return text.replace(r.door[0], r.door[1]);
};

describe("the pinned definitions", () => {
  test("each holds together with its row in the episode table", () => {
    expect([...TASK_EPISODE_IDS].sort()).toEqual([...DEADMINES_IDS, ...RAIDS.map((r) => r.id), "arena" as const, "arena-five" as const].sort());
    for (const id of TASK_EPISODE_IDS) {
      expect(taskDefinitionProblem(id)).toBeNull();
      expect(taskDefinition(id).id).toBe(id);
      expect(isScoredEpisode(id)).toBe(true);
      expect(isLevelEpisode(id)).toBe(false);
      expect(EPISODES[id]).toMatchObject({ idleMinutes: 20, noXpMinutes: null, objectiveAllowed: false, scored: true });
    }
    for (const id of DEADMINES_IDS) expect(EPISODES[id]).toMatchObject({ minutes: 240, toolCalls: 8000 });
    for (const r of RAIDS) expect(EPISODES[r.id]).toMatchObject({ minutes: r.minutes, toolCalls: r.toolCalls, task: { agents: 1, characters: 10 } });
    expect(EPISODES.deadmines.task).toEqual({ agents: 5, characters: 1 });
    expect(EPISODES["deadmines-solo"].task).toEqual({ agents: 1, characters: 5 });
  });

  test("a raid's party, start, end and directive are its probe's byte for byte, Onyxia's door apart; only the clock, the guard and the attempt cap are the eval's", () => {
    for (const r of RAIDS) {
      const probe = probeOf(r.probe);
      const def = taskDefinition(r.id);
      expect(def.party).toEqual(probe.party!);
      expect(def.start).toEqual(probe.start!);
      expect(def.end).toEqual(probe.end);
      expect(def.cells).toEqual(probe.cells);
      expect(def.objective).toBe(directiveOf(r));
      expect(def.wiki).toBe(probe.wiki);
      expect(def.wikiCoords).toBe(probe.wikiCoords);
      expect(def.resume).toBe(false);
      expect(def.maxAttemptsPerCell).toBeNull();
      expect(def.arms).toEqual([{ id: "one-agent", note: "One agent driving all ten characters.", agents: 1 }]);
      expect(def.budget).toEqual({ ...probe.budget, episodeMs: r.minutes * 60_000, maxToolCalls: r.toolCalls });
      // The probe's operator notes do not carry over: no word of what the route does not count.
      expect(def.note).not.toContain("nothing on the route counts it");
    }
  });

  test("the party, start and end are the rehearsals', and the directives their texts byte for byte", () => {
    for (const id of DEADMINES_IDS) {
      const def = taskDefinition(id);
      expect(def.party).toEqual(v4.party!);
      expect(def.party).toEqual(v5.party!);
      expect(def.start).toEqual(v5.start!);
      expect(def.end).toEqual(v5.end!);
      expect(def.cells).toEqual(v5.cells);
      expect(def.budget).toEqual(v5.budget);
      expect(def.wiki).toBe(v5.wiki);
      expect(def.wikiCoords).toBe(v5.wikiCoords);
    }
    // One agent: deadmines@5's top-level objective. Five agents: none at the
    // top, each member's own, which is deadmines@4's.
    expect(taskDefinition("deadmines-solo").objective).toBe(v5.objective!);
    expect(taskDefinition("deadmines").objective).toBeNull();
    expect(taskDefinition("deadmines-solo").arms).toEqual([{ id: "one-agent", note: "One agent driving all five characters.", agents: 1 }]);
    expect(taskDefinition("deadmines").arms[0]!.agents).toBeUndefined();
  });

  test("a file holding any other definition under the id is refused, and so is a probe's provenance on it", () => {
    const f = taskFileOf("deadmines-solo");
    expect(parseCampaignFile(JSON.parse(JSON.stringify(f))).episode).toBe("deadmines-solo");
    const edited = { ...f.definition, budget: { ...f.definition.budget, episodeMs: 10_800_000 } };
    const forged = { ...f, definition: edited, hash: `sha256:${new Bun.CryptoHasher("sha256").update(JSON.stringify(edited)).digest("hex").slice(0, 16)}` };
    expect(() => parseCampaignFile(forged)).toThrow();
    const rehashed = { ...forged, hash: campaignHash(edited) };
    expect(() => parseCampaignFile(rehashed)).toThrow(`not the one --episode deadmines-solo pins (${taskHash("deadmines-solo")})`);
    expect(() => parseCampaignFile({ ...f, source: { commit: "0".repeat(40), path: "x", branch: [] } })).toThrow("never a published campaign's");
    expect(() => parseCampaignFile({ ...f, episode: "deadmines" })).toThrow("not the one --episode deadmines pins");
  });
});

describe("the arena's two sides", () => {
  const file = (side: "a" | "b"): CampaignFile => {
    const f = taskFileOf("arena-five");
    return { ...f, staging: "sha256:0123456789abcdef", fanout: fanoutLaunchOf(sideDefinition(f.definition, side).party!, ACCOUNTS.slice(0, 3)), arena: { match: "fleet-arena-p-vs-q-20261222", side } };
  };

  test("one definition and hash, and each side its own three names in the party and the directive", () => {
    const [a, b] = (["a", "b"] as const).map((s) => parseCampaignFile(JSON.parse(JSON.stringify(file(s)))));
    expect(a!.hash).toBe(b!.hash);
    const names = (f: CampaignFile) => launchedDefinition(f).party!.members.map((m) => m.character);
    expect(names(a!)).toEqual(["Magealda", "Priestalda", "Roguealda"]);
    expect(names(b!)).toEqual(["Magebryn", "Priestbryn", "Roguebryn"]);
    for (const f of [a!, b!]) for (const n of names(f)) expect(launchedDefinition(f).objective!.split(n).length - 1).toBe(n.startsWith("Mage") ? 2 : 1);
    for (const n of names(a!)) expect(launchedDefinition(b!).objective).not.toContain(n);
    expect(launchedDefinition(b!).party!.members.map((m) => ({ ...m, character: "" }))).toEqual(launchedDefinition(a!).party!.members.map((m) => ({ ...m, character: "" })));
    // Side b's file with side a's names is another match's.
    expect(() => parseCampaignFile(JSON.parse(JSON.stringify({ ...b!, fanout: a!.fanout })))).toThrow();
  });

  test("the directive says what the operator approved, and the format is the one it states", () => {
    const text = taskDefinition("arena-five").objective!;
    expect(text.endsWith(` ${ARENA_QUEUE_SENTENCE}`)).toBe(true);
    expect(text).toContain("five rounds and all five are played. The first starts ten minutes after the run does, and there are two minutes between rounds;");
    expect(text).toContain("A round still going after five minutes is a draw. If you stop, you lose the rounds that are left.");
    expect(ARENA_FORMAT).toEqual({ size: 3, rounds: 5, prepMs: 600_000, breakMs: 120_000, roundCapMs: 300_000, mirror: true });
  });

  test("the match of three keeps its definition, and its successor's differs in the count of rounds", () => {
    const [was, is] = [taskDefinition("arena"), taskDefinition("arena-five")];
    // Its hash as its runs were stamped with it: an edit would split their table.
    expect(taskHash("arena")).toBe("sha256:df140ca6f9815fb5");
    expect(was.objective!.replace("three rounds and all three are played", "five rounds and all five are played")).toBe(is.objective!);
    expect({ ...was, id: "", note: "", objective: "" }).toEqual({ ...is, id: "", note: "", objective: "" });
  });

  test("the arenas are drawn once each before any comes back, evenly over the rounds", () => {
    const five = [559, 562, 572, 617, 618];
    const seen = five.map(() => new Map<number, number>());
    let seed = 1;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (let k = 0; k < 5000; k++) {
      const order = drawArenas(five, 5, random);
      expect([...order].sort()).toEqual(five);
      for (const [i, m] of order.entries()) seen[i]!.set(m, (seen[i]!.get(m) ?? 0) + 1);
    }
    // Every arena on every round alike, so none leans to the rounds one side is gold in.
    for (const s of seen) for (const m of five) expect(Math.abs(s.get(m)! - 1000)).toBeLessThan(120);
    const few = drawArenas([559, 572], 5, random);
    expect(few).toHaveLength(5);
    expect(new Set(few.slice(0, 2)).size).toBe(2);
    expect(new Set(few.slice(2, 4)).size).toBe(2);
    expect(drawArenas([617], 5)).toEqual([617, 617, 617, 617, 617]);
    expect(() => drawArenas([], 5)).toThrow("at least one arena");
  });

  test("a launch that names no side is refused: a match is never one run", () => {
    const dir = tempDir("wb-arena-launch-");
    const { arena: _none, ...alone } = file("a");
    writeCampaignFile(dir, alone);
    expect(refused(["--episode", "arena-five", "--campaign-file", join(dir, "campaign.json")])).toContain("one side of a match");
    writeCampaignFile(dir, file("b"));
    const config = configFromArgs([...MODEL, "--episode", "arena-five", "--campaign-file", join(dir, "campaign.json")], {});
    expect(config.arena).toEqual({ match: "fleet-arena-p-vs-q-20261222", side: "b" });
    expect(steeringOf(config)).toContain("You play every member of a side of three: Magebryn (mage)");
  });
});

describe("the prompt", () => {
  test("a task run renders the rehearsal's prompt byte for byte, on every harness and loop", () => {
    const fourHours = 14_400_000;
    for (const harness of ["wrathbench", "claude-code", "codex"] as const) {
      for (const program of [undefined, programPromptOf({ loop: "program", yield: true })]) {
        expect(buildSystemPrompt(taskDefinition("deadmines-solo").objective!, "deadmines-solo", harness, true, fourHours, program)).toBe(
          buildSystemPrompt(v5.objective!, "probing", harness, true, fourHours, program),
        );
        for (const m of v4.party!.members) {
          expect(buildSystemPrompt(m.objective, "deadmines", harness, true, fourHours, program)).toBe(buildSystemPrompt(m.objective, "probing", harness, true, fourHours, program));
        }
      }
    }
    expect(buildSystemPrompt(v5.objective!, "deadmines-solo")).toContain("This run lasts four hours.");
  });

  test("a raid run renders its probe's prompt at the eval's own clock, on every harness and loop", () => {
    for (const r of RAIDS) {
      const clock = r.minutes * 60_000;
      for (const harness of ["wrathbench", "claude-code", "codex"] as const) {
        for (const program of [undefined, programPromptOf({ loop: "program", yield: true })]) {
          expect(buildSystemPrompt(taskDefinition(r.id).objective!, r.id, harness, true, clock, program)).toBe(
            buildSystemPrompt(directiveOf(r), "probing", harness, true, clock, program),
          );
        }
      }
      expect(buildSystemPrompt(taskDefinition(r.id).objective!, r.id)).toContain(r.clock);
    }
  });

  test("the directive steers the prompt and is no objective: the run stays scored", () => {
    expect(steeringOf({ directive: "d" })).toBe("d");
    expect(steeringOf({ objective: "o" })).toBe("o");
    const path = writeCampaignFile(tempDir("wb-task-"), soloFile());
    const c = configFromArgs([...MODEL, "--episode", "deadmines-solo", "--campaign-file", path, "--ref", "sub-sonnet"], {});
    expect(c.objective).toBeUndefined();
    expect(c.directive).toBe(v5.objective!);
    expect(comparabilityOf(c, "harness-1.0-1").objective).toBe(false);
  });
});

describe("a task launch", () => {
  test("one agent: a fan-out run over the party, stamped with its episode and no campaign", () => {
    const path = writeCampaignFile(tempDir("wb-task-"), soloFile());
    const c = configFromArgs([...MODEL, "--episode", "deadmines-solo", "--campaign-file", path, "--ref", "sub-sonnet"], {});
    expect(c).toMatchObject({ episode: "deadmines-solo", ref: "sub-sonnet", race: 1, class: 1, maxToolCallsPerEpisode: 8000 });
    expect(c.campaign).toBeUndefined();
    expect(c.cell).toBeUndefined();
    expect(c.arm).toBeUndefined();
    expect(c.party).toBeUndefined();
    expect(c.fanout?.characters).toBe(5);
    expect(c.watchdogs).toMatchObject({ episodeMs: 14_400_000, idleMs: 1_200_000, noXpMs: null });
    expect(c.task).toEqual({ definition: taskHash("deadmines-solo"), staging: "sha256:0123456789abcdef" });
    const t = comparabilityOf(c, "harness-1.0-1");
    expect(t).toMatchObject({ episode: "deadmines-solo", episodeOverride: false, agents: 1, characters: 5, task: { definition: taskHash("deadmines-solo"), staging: "sha256:0123456789abcdef" } });
  });

  test("five agents: each member one character of a party of five, its own directive", () => {
    const path = writeCampaignFile(tempDir("wb-task-"), memberFile("healer"));
    const c = configFromArgs([...MODEL, "--episode", "deadmines", "--campaign-file", path, "--character", "Healpartyc"], {});
    expect(c).toMatchObject({ episode: "deadmines", character: "Healpartyc", race: 3, class: 5 });
    expect(c.directive).toBe(v4.party!.members.find((m) => m.id === "healer")!.objective);
    expect(c.party?.size).toBe(5);
    expect(c.fanout).toBeUndefined();
    expect(comparabilityOf(c, "harness-1.0-1")).toMatchObject({ agents: 5, characters: 1, task: { definition: taskHash("deadmines") } });
  });

  test("is refused by hand, against another episode, or with a probe's flags", () => {
    expect(refused(["--episode", "deadmines-solo"])).toContain("never launched by hand");
    const path = writeCampaignFile(tempDir("wb-task-"), soloFile());
    expect(refused(["--episode", "probing", "--campaign-file", path])).toContain("not --episode probing");
    expect(refused(["--campaign-file", path])).toContain("name it with --episode deadmines-solo");
    expect(refused(["--episode", "deadmines-solo", "--campaign-file", path, "--objective", "x"])).toContain("--objective is not a flag a probe may set");
  });

  test("leaves every other run's tuple without the task keys", () => {
    const c = loadRunConfig({ runId: "r", token: "t", driver: "openai", model: "m", episode: "e90", race: 1, class: 2 });
    const t = comparabilityOf(c, "harness-1.0-1");
    for (const k of ["agents", "characters", "task"]) expect(k in t).toBe(false);
  });
});

describe("what a task episode's config must be", () => {
  const base = { runId: "r", token: "t", driver: "openai", model: "m" };
  const fanout = { characters: 5, accounts: ACCOUNTS };
  test("a directive only on a task episode, never beside an objective, and never missing on one", () => {
    expect(() => loadRunConfig({ ...base, episode: "e90", directive: "d" })).toThrow("a directive is a task episode's");
    expect(() => loadRunConfig({ ...base, episode: "freeplay", task: { definition: "x" } })).toThrow("task pins are a task episode's");
    expect(taskEpisodeRefusal({ episode: "deadmines-solo", objective: "o", directive: "d", fanout })).toContain("an operator objective would steer it");
    expect(taskEpisodeRefusal({ episode: "deadmines-solo", fanout })).toContain("has none");
  });

  test("one agent drives five characters; five agents one each; fan-out stays refused on the level episodes", () => {
    expect(taskEpisodeRefusal({ episode: "deadmines-solo", directive: "d" })).toContain("grants 1");
    expect(taskEpisodeRefusal({ episode: "deadmines-solo", directive: "d", fanout: { ...fanout, characters: 3 } })).toContain("grants 3");
    expect(taskEpisodeRefusal({ episode: "deadmines-solo", directive: "d", fanout })).toBeNull();
    expect(taskEpisodeRefusal({ episode: "deadmines", directive: "d" })).toContain("no party member");
    expect(() => loadRunConfig({ ...base, episode: "deadmines", directive: "d", fanout })).toThrow("fan-out (--max-characters above 1)");
    for (const episode of ["e90", "e360"]) expect(() => loadRunConfig({ ...base, episode, fanout })).toThrow("a scored single-character episode");
  });

  test("the refusals name the other shape's ids in the words they always did", () => {
    const party = { size: 5 } as unknown as Parameters<typeof taskEpisodeRefusal>[0]["party"];
    expect(taskEpisodeRefusal({ episode: "deadmines-solo", directive: "d", fanout, party })).toBe(
      "--episode deadmines-solo is one agent driving the party; a party member is --episode deadmines",
    );
    expect(taskEpisodeRefusal({ episode: "deadmines", directive: "d", fanout })).toBe(
      "--episode deadmines is 5 agents of one character each; fan-out is --episode deadmines-solo, --episode onyxia-solo, --episode naxxramas-solo, --episode arena or --episode arena-five",
    );
    expect(() => loadRunConfig({ ...base, episode: "deadmines", directive: "d", fanout })).toThrow(
      "fan-out (--max-characters above 1) is a probe's, a freeplay run's, --episode deadmines-solo's, --episode onyxia-solo's, --episode naxxramas-solo's, --episode arena's or --episode arena-five's; --episode deadmines is five agents of one character each",
    );
  });

  test("a raid id is one agent driving ten characters", () => {
    const ten = { characters: 10, accounts: Array.from({ length: 10 }, (_, i) => `EVAL${String(i + 1).padStart(2, "0")}`) };
    for (const episode of ["onyxia-solo", "naxxramas-solo"] as const) {
      expect(taskEpisodeRefusal({ episode, directive: "d", fanout: ten })).toBeNull();
      expect(taskEpisodeRefusal({ episode, directive: "d", fanout })).toContain("grants 5");
    }
  });
});

describe("the launch file's staging hash", () => {
  test("is a task file's only", () => {
    const f = { ...taskFileOf("deadmines-solo"), staging: "sha256:0123456789abcdef" };
    expect(parseCampaignFile(JSON.parse(JSON.stringify(f))).staging).toBe("sha256:0123456789abcdef");
    expect(() => parseCampaignFile({ ...f, episode: undefined, source: { commit: "0".repeat(40), path: "x", branch: [] } })).toThrow();
  });
});

describe("the public projection of the task episodes", () => {
  test("names deadmines-solo on the episode list and a model row, and neither the five-agent id nor the arena's", async () => {
    const { projectEpisodes, projectModels } = await import("../../viewer/public-projection");
    const tier = (id: string) => ({ id, minutes: 240, idleMinutes: 20, noXpMinutes: null, toolCalls: 8000, objectiveAllowed: true, scored: true, summary: id, members: 1, overrides: 0, lapsed: 0, derived: 0 });
    const episodes = projectEpisodes({ episodes: ["e90", "deadmines-solo", "deadmines", "arena", "arena-five"].map(tier), untiered: 0, now: 1 } as unknown as Parameters<typeof projectEpisodes>[0]);
    expect(episodes.episodes.map((e) => e.id)).toEqual(["e90", "deadmines-solo"]);
    // What a t3 model's Deadmines eval waits on is as public as the eval (operator, 2026-11-15).
    const wait = "; not yet on deadmines-solo: the group evals open on level 8 in a counted e360, on a tier that buys them";
    const stats = { counted: 1, attempts: 1, extras: 0, target: 3, bestLevel: null };
    const row = (why: string) => ({
      name: "m", model: "m", effort: null, platform: null, harness: "wrathbench", billing: "metered", declaredTier: "t3", tier: "t3",
      earnedPromotion: true, earnedDeadmines: true, idle: "none", status: "ok", eligible: ["e90", "e360", "deadmines-solo", "deadmines"],
      perEpisode: { e90: stats, "deadmines-solo": stats, deadmines: stats }, ladder: null, schedulable: { ok: true, why, extras: false }, runs: [], newestRunId: null, lastError: null,
    });
    const tiers = Object.fromEntries(["t0", "t1", "t2", "t3"].map((t) => [t, { runsPerEpisode: { e90: 1, e360: 1 }, promotesTo: null, label: t }]));
    const project = (why: string) =>
      projectModels({ models: [row(why)], roster: { path: null, shape: "roster", count: 1, excluded: [] }, policy: { promoteAtLevel: 5, series: "1.0", tiers, maxSessions: {} }, ladderMs: [], harness: "all", now: 1 } as unknown as Parameters<typeof projectModels>[0]).models[0]!;
    const projected = project(`schedulable on e90, e360${wait}`);
    expect(projected.eligible).toEqual(["e90", "e360", "deadmines-solo"]);
    expect(Object.keys(projected.perEpisode)).toEqual(["e90", "deadmines-solo"]);
    expect(projected.schedulable.why).toBe(`schedulable on e90, e360${wait}`);
    // No page reads it, so it is not published.
    expect("earnedDeadmines" in projected).toBe(false);
    expect(project("targets covered on e360, deadmines; 2 attempts in flight").schedulable.why).toBe("targets covered on e360; 2 attempts in flight");
    expect(project("targets covered on deadmines; 1 attempt in flight").schedulable.why).toBe("targets covered; 1 attempt in flight");
    expect(project("targets met on e90, e360, deadmines-solo, deadmines — unlimited sessions while its account is idle").schedulable.why).toBe(
      "targets met on e90, e360, deadmines-solo — unlimited sessions while its account is idle",
    );
    expect(project("schedulable on deadmines, e90").schedulable.why).toBe("schedulable on e90");
    // A list of nothing else loses the list, never naming the id (the scheduler's own line for a t3
    // entry opted into the five-agent id with every other target met).
    expect(project("schedulable on deadmines").schedulable.why).toBe("schedulable");
    expect(project("cooling until 12:00").schedulable.why).toBe("cooling until 12:00");
  });

  test("the scheduler's own lines for a t3 entry opted into both ids never name the five-agent one in public", () => {
    const now = Date.now();
    const policy = { ...DEFAULT_POLICY, series: "1.0" };
    const entry = { name: "s", model: "sonnet", driver: "claude-code", tier: "t3", deadmines: true } as unknown as RosterModel;
    const lines: string[] = [];
    for (const level of [7, 8]) {
      const s = projectModel(entry, [countedFact(entry, "e90", 6, { now, series: "1.0" }), countedFact(entry, "e360", level, { now, series: "1.0" })], policy, { now });
      lines.push(schedulability(s, policy).why);
      for (const ep of ["e90", "e360", "deadmines-solo"] as const) if (s.perEpisode[ep] !== undefined) s.perEpisode[ep]!.counted = s.perEpisode[ep]!.target;
      lines.push(schedulability(s, policy).why);
    }
    expect(lines.some((l) => /\bdeadmines\b(?!-)/.test(l))).toBe(true);
    for (const l of lines) expect({ l, named: /\bdeadmines\b(?!-)/.test(withoutUnpublishedEpisodes(l)) }).toEqual({ l, named: false });
  });
});
