/**
 * The dungeon registry: each instance a campaign can target, as data,
 * `runner/dungeons/<id>.json`, one file per instance (docs/EPISODES.md,
 * "Defining a dungeon"). The Deadmines is the template every other entry
 * follows; it carries exactly the facts the Deadmines evals have always run
 * on, so reading them from here moves nothing.
 *
 * A run's dungeon follows from what it already carries: its definition's
 * `start.staged` (the scenario the stager applied, `dungeonByStaged`, which
 * the board reads), or, only as a fallback, the instance map its characters
 * entered (`dungeonByMap`, which names none on a map several wings share);
 * a boss kill needs neither, its entry alone says which (`BOSS_ENTRIES`).
 * Neither the campaign definition nor the episode JSON names a dungeon, so
 * neither schema nor any hash moves for it.
 *
 * Kept free of the runner's heavier modules, like `task-episodes.ts`: the
 * timeline (a viewer-only process), the board, the camera and the tests all
 * import it, and it reaches nothing but zod and the files.
 */

import { z } from "zod";
import deadminesJson from "../dungeons/deadmines.json";
import onyxiasLairJson from "../dungeons/onyxias-lair.json";
import shadowfangKeepJson from "../dungeons/shadowfang-keep.json";
import stockadeJson from "../dungeons/stockade.json";
import { GENERATED_DUNGEONS } from "../dungeons/generated";

const idSchema = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/);
const coord = z.number().finite();

/**
 * The area trigger a party walks into from outside, and the outdoor volume it
 * fires in: a sphere of `radius` yards or an oriented box, as the core's
 * `areatrigger` row has it.
 */
const entranceSchema = z.union([
  z.object({ trigger: z.number().int().positive(), map: z.number().int().min(0), x: coord, y: coord, z: coord, radius: z.number().positive() }).strict(),
  z
    .object({
      trigger: z.number().int().positive(),
      map: z.number().int().min(0),
      x: coord,
      y: coord,
      z: coord,
      box: z.object({ length: z.number().positive(), width: z.number().positive(), height: z.number().positive(), orientation: coord }).strict(),
    })
    .strict(),
]);

/**
 * The area trigger inside the instance that sends a party back out to the
 * entrance's map: the one nearest where the entrance lands it, by its centre.
 * The party smokes walk out through it (`infra/smoke/lib/party.ts`).
 */
const exitSchema = z.object({ trigger: z.number().int().positive(), x: coord, y: coord, z: coord }).strict();

/** A creature by entry, with its short name. */
const creatureSchema = z.object({ entry: z.number().int().positive(), name: z.string().min(1) }).strict();

/**
 * A boss by creature entry, with its short name. `optional` marks one off the
 * route to the end, which an attempt is never counted by (the Deadmines'
 * Cookie); absent means on the route.
 *
 * `all` makes the row an encounter of several creatures, every one of which
 * must die (Naxxramas's Four Horsemen, which the core credits by a spell once
 * all four are dead): `entry` is then one of them and the encounter's key,
 * `name` the encounter's, and each member keeps its own name. It is done when
 * the last of them dies with no reset of the fight between the first death
 * and the last (`setCreditsOf`, viewer/encounters.ts), because a reset brings
 * the dead ones back. Absent, the row's one creature's death is the encounter.
 */
const bossSchema = z
  .object({
    entry: z.number().int().positive(),
    name: z.string().min(1),
    optional: z.literal(true).optional(),
    all: z.array(creatureSchema).min(2).optional(),
  })
  .strict()
  .superRefine((b, ctx) => {
    if (b.all === undefined) return;
    const entries = b.all.map((m) => m.entry);
    if (!entries.includes(b.entry)) ctx.addIssue({ code: "custom", path: ["all"], message: "an encounter of several creatures is keyed by one of them" });
    if (new Set(entries).size !== entries.length) ctx.addIssue({ code: "custom", path: ["all"], message: "a creature is listed twice" });
  });

/**
 * One instance. Optional fields carry no default, so nothing here grows a
 * value it was not given. The staging itself (the spots, the homebind) is the
 * scenario `staged` names, operator tooling in `infra/fixtures/`, which the
 * runner never reads.
 */
export const dungeonSchema = z
  .object({
    id: idSchema,
    name: z.string().min(1),
    kind: z.enum(["dungeon", "raid"]),
    size: z.union([z.literal(5), z.literal(10), z.literal(25), z.literal(40)]),
    /** The instance map. */
    map: z.number().int().min(0),
    entrance: entranceSchema,
    /**
     * The point an objective states as the portal's coordinates, in whole
     * yards, where it is not the entrance's centre rounded: the move a member
     * makes to the rounded centre is refused there (Onyxia's Lair: z 53 is
     * within 7y of a closed island of mesh under the door and over 7y from
     * any floor the staged spots reach, so the module answers
     * `path_incomplete`; z 54 is walked at the ground and enters). The entry
     * check (`infra/dungeons/generate.ts --check`) judges this point in the
     * rounded centre's place. Absent, the objective states the rounded centre.
     */
    portal: z.object({ x: z.number().int(), y: z.number().int(), z: z.number().int() }).strict().optional(),
    /** The way out, on `map`. */
    exit: exitSchema,
    /** The level a reference party is staged at. */
    level: z.number().int().min(1).max(80),
    /** The fixture scenario a campaign's `start.staged` names to start here. */
    staged: idSchema,
    /** In route order, optional bosses wherever they are listed. */
    bosses: z.array(bossSchema).min(1),
    /** The kill that means cleared: a boss on the route. */
    end: z.number().int().positive(),
    /** Provenance: where the ids and coordinates were read. */
    note: z.string().optional(),
  })
  .strict()
  .superRefine((d, ctx) => {
    const entries = d.bosses.flatMap(creaturesOf);
    if (new Set(entries).size !== entries.length) ctx.addIssue({ code: "custom", path: ["bosses"], message: "a boss entry is listed twice" });
    const end = d.bosses.find((b) => b.entry === d.end);
    if (end === undefined || end.optional === true) ctx.addIssue({ code: "custom", path: ["end"], message: "the end is a boss on the route" });
    // A kill end is one creature's kill (`kill-target`), so the end is never an encounter of several.
    else if (end.all !== undefined) ctx.addIssue({ code: "custom", path: ["end"], message: "the end is one creature's kill" });
  });
export type Dungeon = z.infer<typeof dungeonSchema>;
export type DungeonBoss = Dungeon["bosses"][number];

/** The creature entries whose deaths a boss row is: its one, or every member of an encounter of several. */
export function creaturesOf(b: { entry: number; all?: readonly { entry: number }[] | undefined }): number[] {
  return b.all === undefined ? [b.entry] : b.all.map((m) => m.entry);
}

function parse(id: string, raw: unknown): Dungeon {
  const d = dungeonSchema.parse(raw);
  if (d.id !== id) throw new Error(`runner/dungeons/${id}.json names ${d.id}`);
  return d;
}

/**
 * Every instance, the Deadmines first: the four written by hand, then those
 * `infra/dungeons/generate.ts` derives from the pinned core and the client's
 * DBC (`runner/dungeons/generated.ts`, its static index, so the dashboard's bundle
 * holds them as it holds these).
 */
export const DUNGEONS: readonly Dungeon[] = [
  parse("deadmines", deadminesJson),
  parse("shadowfang-keep", shadowfangKeepJson),
  parse("stockade", stockadeJson),
  parse("onyxias-lair", onyxiasLairJson),
  ...GENERATED_DUNGEONS.map(([id, raw]) => parse(id, raw)),
];

/** The most characters any registered instance is staged for: what a replay of one run can ask for at once. */
export const LARGEST_PARTY: number = Math.max(...DUNGEONS.map((d) => d.size));

/** The instance by id. */
export function dungeonById(id: string): Dungeon | null {
  return DUNGEONS.find((d) => d.id === id) ?? null;
}

/**
 * Every entry on a map. A map can hold several: the wings of one instance
 * (the Scarlet Monastery's four, Dire Maul's three, Blackrock Spire's lower
 * and upper halves, Stratholme's two), each with its own door, bosses and end.
 */
export function dungeonsOnMap(map: number): Dungeon[] {
  return DUNGEONS.filter((d) => d.map === map);
}

/**
 * The instance on a map, as a fallback where nothing better says which:
 * null for a map that is none of them, and null for a map several entries
 * share, whose entry only a run's staged scenario (`dungeonByStaged`) or id
 * (`dungeonById`) can name.
 */
export function dungeonByMap(map: number): Dungeon | null {
  const on = dungeonsOnMap(map);
  return on.length === 1 ? on[0]! : null;
}

/** The instance a staged start's scenario is staged for, or null. */
export function dungeonByStaged(scenario: string): Dungeon | null {
  return DUNGEONS.find((d) => d.staged === scenario) ?? null;
}

/** The bosses on the route, in route order: what an attempt is counted by. */
export function routeOf(d: Dungeon): number[] {
  return d.bosses.filter((b) => b.optional !== true).map((b) => b.entry);
}

/** The bosses off the route. */
export function optionalOf(d: Dungeon): number[] {
  return d.bosses.filter((b) => b.optional === true).map((b) => b.entry);
}

/**
 * Every boss creature of every instance by entry, each member of an encounter
 * of several included. A creature entry is one creature, so no entry is two
 * instances' (the registry's test holds them disjoint), and a kill's entry
 * alone says it was a boss, wherever it fell.
 */
export const BOSS_ENTRIES: ReadonlySet<number> = new Set(DUNGEONS.flatMap((d) => d.bosses.flatMap(creaturesOf)));

/** An encounter of several creatures: its name and its members, every one of which must die. */
export interface EncounterSet {
  name: string;
  members: readonly number[];
}

/**
 * The encounters of several creatures (`all`), by their key entry: what the
 * board, the timeline and the inspector credit such an encounter by
 * (`setCreditsOf`, viewer/encounters.ts).
 */
export const ENCOUNTER_SETS: ReadonlyMap<number, EncounterSet> = new Map(
  DUNGEONS.flatMap((d) => d.bosses.flatMap((b) => (b.all === undefined ? [] : [[b.entry, { name: b.name, members: creaturesOf(b) }] as const]))),
);

/** The registry's short name for a boss entry, or null: an encounter of several by its key is the encounter's name, as the board's columns name it. */
export function bossName(entry: number): string | null {
  for (const d of DUNGEONS) for (const b of d.bosses) if (b.entry === entry) return b.name;
  return null;
}

/**
 * The registry's short name for one boss creature, or null: a member of an
 * encounter of several by its own name (its key's included), any other boss
 * by its row's. What a pull of, a wipe at or a kill of one creature is named by.
 */
export function creatureName(entry: number): string | null {
  for (const d of DUNGEONS) for (const b of d.bosses) for (const m of b.all ?? []) if (m.entry === entry) return m.name;
  return bossName(entry);
}
