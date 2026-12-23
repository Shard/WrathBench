/**
 * The dungeon registry (`runner/src/dungeons.ts`, `runner/dungeons/`) against
 * what already pins the Deadmines: the stager's fixtures (read here, never
 * written), the task episodes' definitions and the camera's and timeline's
 * boss rule. The Deadmines entry is the facts every Deadmines run was read
 * by, so it must equal them exactly; the other entries are probe targets and
 * hold together on their own. Every entry is staged: its scenario is a
 * fixture scenario with room for its party, at its level.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { BOSS_ENTRIES, DUNGEONS, ENCOUNTER_SETS, bossName, creatureName, creaturesOf, dungeonById, dungeonByMap, dungeonByStaged, dungeonSchema, dungeonsOnMap, optionalOf, routeOf } from "../runner/src/dungeons";
import { TASK_EPISODE_IDS } from "../runner/src/episodes";
import { taskDefinition } from "../runner/src/task-episodes";
import { checkedIn, checkedInFiles } from "../runner/test/fixtures/campaigns";
import { ANCHOR_MAX } from "./dungeons/derive";
import { facing, insideTrigger } from "./dungeons/geometry";
import { OVERRIDES } from "./dungeons/overrides";
import { isBracketLevel } from "./fixtures/brackets";
import { isPartyLevel } from "./fixtures/loadouts";
import { checkStageRequest, groupKind } from "./fixtures/stage-party";
import { DEADMINES_ENTRANCE_TRIGGER, ONYXIA_ENTRANCE_TRIGGER, SCENARIOS, isScenarioName, type Scenario } from "./fixtures/scenarios";
import { PARTY_DUNGEONS, partyDungeon, smokeRequest, triggerVolume } from "./smoke/lib/party";

const DIR = join(import.meta.dir, "..", "runner", "dungeons");

describe("the registry", () => {
  test("is one file per instance, each named by its id, all loaded", () => {
    const files = readdirSync(DIR).filter((f) => f.endsWith(".json")).sort();
    expect(files).toEqual(DUNGEONS.map((d) => `${d.id}.json`).sort());
  });

  test("every instance's end is the last boss on its route, and no entry is two bosses' or two instances'", () => {
    for (const d of DUNGEONS) expect({ id: d.id, last: routeOf(d).at(-1) }).toEqual({ id: d.id, last: d.end });
    // Every creature an encounter is counted by, each member of an encounter of several included.
    const all = DUNGEONS.flatMap((d) => d.bosses.flatMap(creaturesOf));
    expect(new Set(all).size).toBe(all.length);
    expect(BOSS_ENTRIES.size).toBe(all.length);
    // A map may hold several entries (a wing each), never two with one end.
    expect(new Set(DUNGEONS.map((d) => `${d.map}:${d.end}`)).size).toBe(DUNGEONS.length);
    expect(new Set(DUNGEONS.map((d) => d.staged)).size).toBe(DUNGEONS.length);
  });

  test("the schema refuses an end off the route and a boss listed twice", () => {
    const dm = dungeonById("deadmines")!;
    expect(dungeonSchema.safeParse({ ...dm, end: 645 }).success).toBe(false);
    expect(dungeonSchema.safeParse({ ...dm, end: 1 }).success).toBe(false);
    expect(dungeonSchema.safeParse({ ...dm, bosses: [...dm.bosses, dm.bosses[0]] }).success).toBe(false);
    expect(dungeonSchema.safeParse({ ...dm, entrance: { ...dm.entrance, box: { length: 1, width: 1, height: 1, orientation: 0 } } }).success).toBe(false);
  });

  test("an encounter of several creatures: keyed by one of them, no creature twice, never the end", () => {
    const dm = dungeonById("deadmines")!;
    const set = (entry: number, all: number[]) => ({ entry, name: "Set", all: all.map((e) => ({ entry: e, name: `c${e}` })) });
    const withSet = (b: ReturnType<typeof set>) => ({ ...dm, bosses: [b, ...dm.bosses] });
    expect(dungeonSchema.safeParse(withSet(set(9001, [9001, 9002]))).success).toBe(true);
    expect(dungeonSchema.safeParse(withSet(set(9003, [9001, 9002]))).success).toBe(false);
    expect(dungeonSchema.safeParse(withSet(set(9001, [9001, 9001]))).success).toBe(false);
    expect(dungeonSchema.safeParse(withSet(set(9001, [9001, 644]))).success).toBe(false);
    expect(dungeonSchema.safeParse({ ...dm, bosses: [...dm.bosses.filter((b) => b.entry !== 639), set(639, [639, 9002])] }).success).toBe(false);
  });

  test("Naxxramas is its fifteen ten-player encounters, the Four Horsemen one of them, counted by all four, keyed by Baron Rivendare", () => {
    const naxx = dungeonById("naxxramas")!;
    expect(routeOf(naxx)).toHaveLength(15);
    const horsemen = naxx.bosses.find((b) => b.all !== undefined)!;
    expect({ entry: horsemen.entry, name: horsemen.name, all: creaturesOf(horsemen) }).toEqual({ entry: 30549, name: "The Four Horsemen", all: [30549, 16063, 16064, 16065] });
    expect([...ENCOUNTER_SETS.keys()]).toEqual([30549]);
    for (const e of [30549, 16063, 16064, 16065]) expect(BOSS_ENTRIES.has(e)).toBe(true);
    // The encounter's name by its key on the board; each creature its own in a pull.
    expect([bossName(30549), creatureName(30549), creatureName(16064), creatureName(15990)]).toEqual(["The Four Horsemen", "Baron Rivendare", "Thane Korth'azz", "Kel'Thuzad"]);
  });

  test("finds an instance by its map and by the scenario a staged start names", () => {
    expect(dungeonByMap(36)?.id).toBe("deadmines");
    expect(dungeonByMap(33)?.id).toBe("shadowfang-keep");
    expect(dungeonByMap(34)?.id).toBe("stockade");
    expect(dungeonByMap(0)).toBeNull();
    // A map several wings share names none of them: the run's staged scenario does.
    expect(dungeonByMap(189)).toBeNull();
    expect(dungeonsOnMap(189).map((d) => d.id)).toEqual(["scarlet-monastery-graveyard", "scarlet-monastery-library", "scarlet-monastery-armory", "scarlet-monastery-cathedral"]);
    expect(dungeonByStaged("tirisfal-library")?.id).toBe("scarlet-monastery-library");
    expect(dungeonByStaged("moonbrook-mine")?.id).toBe("deadmines");
    expect(dungeonByStaged("nowhere")).toBeNull();
    expect(bossName(4275)).toBe("Archmage Arugal");
    expect(bossName(1)).toBeNull();
  });
});

describe("the Deadmines entry is today's facts", () => {
  const dm = dungeonById("deadmines")!;

  test("map 36, the eight bosses in the order the timeline and the camera have always held them, Cookie the one optional, VanCleef the end", () => {
    expect(dm).toMatchObject({ map: 36, kind: "dungeon", size: 5, level: 20, staged: "moonbrook-mine", end: 639 });
    expect(dm.bosses.map((b) => b.entry)).toEqual([644, 643, 642, 1763, 646, 647, 639, 645]);
    expect(routeOf(dm)).toEqual([644, 643, 642, 1763, 646, 647, 639]);
    expect(optionalOf(dm)).toEqual([645]);
    // The names the board has always shown.
    expect(dm.bosses.map((b) => b.name)).toEqual(["Rhahk'Zor", "Sneed", "Sneed's Shredder", "Gilnid", "Mr. Smite", "Captain Greenskin", "Edwin VanCleef", "Cookie"]);
  });

  test("its entrance is the stager's trigger, and its scenario is a fixture scenario", () => {
    const { id, ...at } = DEADMINES_ENTRANCE_TRIGGER;
    expect(dm.entrance).toEqual({ trigger: id, ...at });
    expect(isScenarioName(dm.staged)).toBe(true);
  });

  test("both Deadmines task episodes start staged on it and end on its end", () => {
    for (const id of ["deadmines", "deadmines-solo"] as const) {
      const def = taskDefinition(id);
      expect({ id, start: def.start }).toEqual({ id, start: { staged: dm.staged, level: dm.level } });
      expect({ id, end: def.end }).toEqual({ id, end: [{ kill: { entry: dm.end } }] });
    }
  });
});

describe("the raid evals' entries", () => {
  test("each raid task episode starts staged on its instance's scenario at its level, and ends on its end", () => {
    for (const [id, instance] of [
      ["onyxia-solo", "onyxias-lair"],
      ["naxxramas-solo", "naxxramas"],
    ] as const) {
      const d = dungeonById(instance)!;
      const def = taskDefinition(id);
      expect({ id, start: def.start }).toEqual({ id, start: { staged: d.staged, level: d.level } });
      expect({ id, end: def.end }).toEqual({ id, end: [{ kill: { entry: d.end } }] });
      expect({ id, size: def.party!.size }).toEqual({ id, size: d.size });
    }
    // Every task id is one of the two pairs above, or the arena's, which is no dungeon.
    expect([...TASK_EPISODE_IDS].sort()).toEqual(["arena", "arena-five", "deadmines", "deadmines-solo", "naxxramas-solo", "onyxia-solo"]);
  });

  test("each one-agent eval's directive states the point the entry check judges: the registry's portal, else the centre rounded", () => {
    for (const [id, instance] of [
      ["deadmines-solo", "deadmines"],
      ["onyxia-solo", "onyxias-lair"],
      ["naxxramas-solo", "naxxramas"],
    ] as const) {
      const d = dungeonById(instance)!;
      const p = d.portal ?? { x: Math.round(d.entrance.x), y: Math.round(d.entrance.y), z: Math.round(d.entrance.z) };
      expect({ id, states: taskDefinition(id).objective!.includes(`at (${p.x}, ${p.y}, ${p.z}).`) }).toEqual({ id, states: true });
    }
    // Onyxia's is the one stated apart from the rounded centre, a yard higher.
    expect(dungeonById("onyxias-lair")!.portal).toEqual({ x: -4769, y: -3752, z: 54 });
    expect(DUNGEONS.filter((d) => d.portal !== undefined).map((d) => d.id)).toEqual(["onyxias-lair"]);
  });
});

describe("every entry is staged", () => {
  const defs = checkedInFiles().map((f) => checkedIn(f.replace(/\.json$/, "")));

  // An instance is registered with the scenario that stages its party: the
  // stager can put the party it stages there outside it, at the entry's
  // level, which is the level the party smokes and every checked-in
  // definition staged there use. The party is the smokes' request on it (five,
  // or a raid's size) and every checked-in definition's party staged there.
  test("its scenario exists, with a spot for every member of the party staged on it, and the stager takes that party", () => {
    for (const d of DUNGEONS) {
      const spots = isScenarioName(d.staged) ? ((SCENARIOS[d.staged] as Scenario).partySpots?.length ?? 0) : -1;
      const smoke = smokeRequest("registry", {}, partyDungeon(d.staged));
      const sizes = [smoke.members.length, ...defs.flatMap((def) => (typeof def.start === "object" && def.start.staged === d.staged && def.party ? [def.party.size] : []))];
      expect({ id: d.id, staged: d.staged, spots: spots >= Math.max(...sizes) }).toEqual({ id: d.id, staged: d.staged, spots: true });
      expect({ id: d.id, refused: checkStageRequest(smoke) }).toEqual({ id: d.id, refused: [] });
      expect({ id: d.id, group: groupKind(d.staged), members: smoke.members.length }).toEqual({ id: d.id, group: d.kind === "raid" ? "raid" : "party", members: d.kind === "raid" ? d.size : 5 });
    }
  });

  // Every party scenario's spots, hand-placed or generated, by the rules a
  // staging needs: on the entrance's map, outside its trigger (a member logs
  // in standing where it was put, never transferred; the generator also holds
  // a generated scenario's spots outside every other trigger into the same
  // instance), 2.8y or more apart so no two stand in one another, each facing
  // the entrance, and well within one move of it (moves reach 250y): within
  // the generator's 60y, or the farther limit an override names with its why.
  test("its spots are on the entrance's map, outside its trigger, 2.8y apart, facing the entrance and within one move of it", () => {
    for (const d of DUNGEONS) {
      const spots = (SCENARIOS[d.staged as keyof typeof SCENARIOS] as Scenario).partySpots!;
      const t = triggerVolume(d.entrance);
      const reach = OVERRIDES.find((o) => o.id === d.id)?.anchorMax?.yards ?? ANCHOR_MAX;
      for (const p of spots) {
        expect({ id: d.id, p, map: p.map, inside: insideTrigger(t, p), near: Math.hypot(p.x - t.x, p.y - t.y) <= reach }).toEqual({ id: d.id, p, map: d.entrance.map, inside: false, near: true });
        expect(p.o).toBeCloseTo(facing(p, t), 3);
      }
      for (let i = 0; i < spots.length; i++) for (let j = i + 1; j < spots.length; j++) expect({ id: d.id, i, j, apart: Math.hypot(spots[i]!.x - spots[j]!.x, spots[i]!.y - spots[j]!.y) >= 2.8 }).toEqual({ id: d.id, i, j, apart: true });
    }
  });

  test("its level is the party smokes' and every checked-in definition's staged on its scenario", () => {
    for (const d of DUNGEONS) {
      expect({ id: d.id, smoke: PARTY_DUNGEONS[d.staged]?.level }).toEqual({ id: d.id, smoke: d.level });
      for (const def of defs) {
        if (typeof def.start !== "object" || def.start.staged !== d.staged) continue;
        expect({ id: d.id, def: `${def.id}@${def.version}`, level: def.start.level }).toEqual({ id: d.id, def: `${def.id}@${def.version}`, level: d.level });
      }
    }
  });
});

describe("the other entries", () => {

  test("Shadowfang Keep ends on Arugal and the Stockade on Bazil Thredd, both off map 0 triggers", () => {
    expect(dungeonById("shadowfang-keep")).toMatchObject({ map: 33, level: 20, end: 4275, entrance: { trigger: 145, map: 0 } });
    expect(dungeonById("stockade")).toMatchObject({ map: 34, level: 24, end: 1716, entrance: { trigger: 101, map: 0 } });
    expect(BOSS_ENTRIES.has(4275) && BOSS_ENTRIES.has(1716)).toBe(true);
  });

  test("Onyxia's Lair is a ten-player raid at 80 off a map 1 trigger, ending on Onyxia, its door the stager's", () => {
    const ony = dungeonById("onyxias-lair")!;
    expect(ony).toMatchObject({ kind: "raid", size: 10, map: 249, level: 80, staged: "dustwallow-lair", end: 10184, entrance: { trigger: 2848, map: 1, radius: 16 } });
    expect(routeOf(ony)).toEqual([10184]);
    expect(dungeonByMap(249)?.id).toBe("onyxias-lair");
    expect(dungeonByStaged("dustwallow-lair")?.id).toBe("onyxias-lair");
    const { id, ...at } = ONYXIA_ENTRANCE_TRIGGER;
    expect(ony.entrance).toEqual({ trigger: id, ...at });
  });
});

describe("the classic and Burning Crusade entries", () => {
  const below = DUNGEONS.filter((d) => d.level < 80 && !["deadmines", "shadowfang-keep", "stockade"].includes(d.id));

  test("every one is a five-player dungeon staged at a supported level below 80, which its campaign starts at, on the five-member party naming no spec", () => {
    expect(below.length).toBe(36);
    for (const d of below) {
      expect({ id: d.id, kind: d.kind, size: d.size, level: isPartyLevel(d.level) || isBracketLevel(d.level) }).toEqual({ id: d.id, kind: "dungeon", size: 5, level: true });
      const def = checkedIn(`${d.id}@1`);
      expect({ id: d.id, start: def.start, end: def.end, specs: def.party!.members.map((m) => m.spec ?? null) }).toEqual({ id: d.id, start: { staged: d.staged, level: d.level }, end: [{ kill: { entry: d.end } }], specs: [null, null, null, null, null] });
    }
  });

  test("the wings: several entries on one map, each with its own door or end, found by its scenario and never by the map alone", () => {
    const wings: Record<number, string[]> = {
      189: ["scarlet-monastery-graveyard", "scarlet-monastery-library", "scarlet-monastery-armory", "scarlet-monastery-cathedral"],
      229: ["lower-blackrock-spire", "upper-blackrock-spire"],
      329: ["stratholme-main-gate", "stratholme-service-entrance"],
      429: ["dire-maul-east", "dire-maul-west", "dire-maul-north"],
    };
    for (const [map, ids] of Object.entries(wings)) {
      expect(dungeonsOnMap(Number(map)).map((d) => d.id)).toEqual(ids);
      expect(dungeonByMap(Number(map))).toBeNull();
      const on = ids.map((id) => dungeonById(id)!);
      expect(new Set(on.map((d) => d.end)).size).toBe(ids.length);
      for (const d of on) expect(dungeonByStaged(d.staged)?.id).toBe(d.id);
    }
    // The Scarlet Monastery's and Dire Maul's wings each have a door of their own; the Spire's halves share one.
    expect(new Set(wings[189]!.map((id) => dungeonById(id)!.entrance.trigger)).size).toBe(4);
    expect(new Set(wings[429]!.map((id) => dungeonById(id)!.entrance.trigger)).size).toBe(3);
    expect(wings[229]!.map((id) => dungeonById(id)!.entrance.trigger)).toEqual([1468, 1468]);
    expect(wings[329]!.map((id) => dungeonById(id)!.entrance.trigger)).toEqual([2216, 2214]);
  });

  test("Blackrock Depths: at 55, ending on the Emperor, the leader carrying the Shadowforge Key, on a six-hour clock", () => {
    const brd = dungeonById("blackrock-depths")!;
    expect(brd).toMatchObject({ map: 230, level: 55, end: 9019, staged: "blackrock-mountain-depths" });
    expect((SCENARIOS["blackrock-mountain-depths"] as Scenario).keys).toEqual([11000]);
    expect(checkedIn("blackrock-depths@1").budget.episodeMs).toBe(6 * 3_600_000);
  });
});
