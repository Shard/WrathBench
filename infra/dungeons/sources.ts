/**
 * What the dungeon generator reads, loaded once: the pinned core's world
 * tables (its base dump with its updates applied, `updates.ts`), the client's
 * DBC files, the server's area grid (`data/client/maps`, the extracted
 * `.map` files: which area each 33-yard cell is in) and its navmesh (`data/client/mmaps`).
 * `derive.ts` takes the `Sources` shape and never a path, so the tests hand it
 * small synthetic ones.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseWdbc, type Wdbc } from "../../minimap/src/dbc";
import { mapFileName } from "../../minimap/src/mapfile";
import type { CorpsePoint, GraveyardLink, GraveyardRow } from "./corpse-run";
import type { ShutDoors } from "./doors";
import type { Point } from "./geometry";
import { hostileSpawns, threatsAt, type Spawn, type Threat } from "./hostiles";
import { NavGraph } from "./navgraph";
import { routeGuard, type GuardVerdict } from "./route-guard";
import { loadSpawns, type SpawnSource } from "./spawns";
import { meshReader } from "./navmesh";
import { num, readTable, str, type SqlRow } from "./sql";
import { applyUpdates, type UsedColumns } from "./updates";

export type TriggerRow = { id: number; map: number; x: number; y: number; z: number; radius: number; length: number; width: number; height: number; orientation: number };
export type TeleportRow = { id: number; map: number; x: number; y: number; z: number; o: number };
/** A DungeonEncounter.dbc record; `order` is OrderIndex read signed (Ruby Sanctum's first three are negative). */
export type EncounterRow = { id: number; map: number; difficulty: number; order: number; name: string };
export type CreditRow = { entry: number; creditType: number; creditEntry: number; lastEncounterDungeon: number };
export type AccessRow = { id: number; map: number; difficulty: number; minLevel: number; minAvgItemLevel: number };
export type AccessReqRow = { access: number; type: number; id: number; faction: number; leaderOnly: number };
/** A Map.dbc record; `areaTable` its zone (a WMO instance's grid holds no area), `corpse` its corpse map and point. */
export type MapRow = { id: number; name: string; instanceType: number; expansion: number; areaTable?: number; corpse?: CorpsePoint };
export type TeleRow = { id: number; name: string; map: number; x: number; y: number; z: number };
/** An LFGDungeons.dbc record: a dungeon as the finder lists it, a wing where several share a map. */
export type LfgRow = { id: number; name: string; map: number; difficulty: number; minLevel: number; maxLevel: number; targetLevel: number };
/** An `lfg_dungeon_template` row: where the finder puts a group inside, which names the door of a wing. */
export type LfgEntranceRow = { id: number; x: number; y: number; z: number };

export interface Sources {
  triggers: readonly TriggerRow[];
  teleports: readonly TeleportRow[];
  encounters: readonly EncounterRow[];
  credits: readonly CreditRow[];
  access: readonly AccessRow[];
  accessReqs: readonly AccessReqRow[];
  maps: ReadonlyMap<number, MapRow>;
  /** MapDifficulty.dbc's MaxPlayers for a map and difficulty, or null. */
  maxPlayers(map: number, difficulty: number): number | null;
  tele: readonly TeleRow[];
  lfg: readonly LfgRow[];
  lfgEntrances: readonly LfgEntranceRow[];
  /** creature_template's name for an entry, or null for none. */
  creatureName(entry: number): string | null;
  /** creature_template's rank for an entry (0 normal, 1 elite, 3 boss), or null for none: a kill end needs a victim above 0. */
  creatureRank(entry: number): number | null;
  /** creature_template's maxlevel for an entry, or null for none. */
  creatureLevel(entry: number): number | null;
  /** item_template's name for an entry, or null for none: a staged key must be an item. */
  itemName(entry: number): string | null;
  /** The AreaTable id of the terrain cell at a point, or null where the grid has none. */
  areaAt(map: number, x: number, y: number): number | null;
  /** The zone an area is in: its top ParentAreaID. */
  zoneOf(area: number): number;
  /** AreaTable.dbc's flags for an area (`AREA_FLAG_*`), for the corpse-run note; absent from synthetic sources, which read none. */
  areaFlags?(area: number): number;
  /** Every navmesh floor's height under a point (`navmesh.ts`), or null where no tile was built. */
  meshAt(map: number, x: number, y: number): number[] | null;
  /** A map's navmesh as a graph (`navgraph.ts`), for the entry check; absent from synthetic sources, which then skip it. */
  navGraph?(map: number): NavGraph;
  /**
   * The module's drop guard over a plain move's route on a map's navmesh (`route-guard.ts`), for the entry check and
   * the spots the generator places; absent from synthetic sources, which then skip it.
   */
  routeGuard?(map: number): (from: Point, to: Point) => GuardVerdict;
  /**
   * The creatures on a map that would attack a member of `level` and one of `races` standing at a point
   * (`hostiles.ts`), nearest past its clearance first; absent from synthetic sources, which then skip the check.
   */
  threats?(map: number, level: number, races: readonly number[], p: Point): Threat[];
  /**
   * A map's shut doors on its navmesh (`doors.ts`), which the mesh is built without: the walk a member makes into the
   * door and the doors on it, for the spots the generator places; absent from sources that read no game objects.
   */
  shutDoors?(map: number): ShutDoors;
  /** How many spawn-table updates the hostile check passed over (`spawns.ts`); absent until it has read them. */
  skippedSpawnUpdates?(): number;
  /** `game_graveyard` by id and `graveyard_zone`, for the corpse-run note (`corpse-run.ts`); absent from synthetic sources. */
  graveyards?: ReadonlyMap<number, GraveyardRow>;
  graveyardLinks?: readonly GraveyardLink[];
}

/** The columns the generator uses: an update that sets none of them is skipped. */
const USED: UsedColumns = {
  areatrigger: "all",
  areatrigger_teleport: "all",
  instance_encounters: "all",
  dungeon_access_template: "all",
  dungeon_access_requirements: "all",
  game_tele: "all",
  game_graveyard: "all",
  graveyard_zone: "all",
  lfg_dungeon_template: "all",
  creature_template: ["entry", "name", "rank", "maxlevel"],
  item_template: ["entry", "name"],
};

const int32 = (u: number) => u | 0;
const float32 = (u: number) => {
  const v = new DataView(new ArrayBuffer(4));
  v.setUint32(0, u);
  return v.getFloat32(0);
};

function dbc(dir: string, name: string): Wdbc {
  return parseWdbc(new Uint8Array(readFileSync(join(dir, `${name}.dbc`))));
}

/** One `.map` file's area grid (the layout `minimap/src/mapfile.ts` documents; the header's area offset is its fourth word). */
type Grid = { area: Uint16Array; uniformArea: number | null };

function parseGrid(data: Uint8Array): Grid {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (v.getUint32(0, true) !== 0x5350414d) throw new Error("not a .map file");
  const areaAt = v.getUint32(12, true);
  // AREA: fourcc, u16 flags (1 = one area for the whole tile), u16 area, then u16[256] unless uniform.
  const flags = v.getUint16(areaAt + 4, true);
  const uniformArea = flags & 1 ? v.getUint16(areaAt + 6, true) : null;
  const area = new Uint16Array(256);
  if (uniformArea === null) for (let i = 0; i < 256; i++) area[i] = v.getUint16(areaAt + 8 + i * 2, true);
  return { area, uniformArea };
}

/** Grid coordinates as the core takes them (`Map::GetGrid`, `GridTerrainData::getArea`): x picks the row, y the column. */
function gridPos(x: number, y: number): { gx: number; gy: number; fx: number; fy: number } {
  const X = 32 - x / (1600 / 3);
  const Y = 32 - y / (1600 / 3);
  const gx = Math.floor(X);
  const gy = Math.floor(Y);
  return { gx, gy, fx: X - gx, fy: Y - gy };
}

/** Everything the generator reads, from a core checkout and a client data directory. */
export function loadSources(core: string, client: string): Sources {
  const tables: Record<string, { columns: string[]; rows: SqlRow[] }> = {};
  for (const t of Object.keys(USED)) tables[t] = readTable(core, t);
  applyUpdates(core, tables, USED);
  const rows = (t: string) => tables[t]!.rows;

  const dbcDir = join(client, "dbc");
  const enc = dbc(dbcDir, "DungeonEncounter");
  const mapDbc = dbc(dbcDir, "Map");
  const md = dbc(dbcDir, "MapDifficulty");
  const at = dbc(dbcDir, "AreaTable");
  const lfg = dbc(dbcDir, "LFGDungeons");
  const records = (d: Wdbc) => Array.from({ length: d.recordCount }, (_, r) => r);

  const parents = new Map(records(at).map((r) => [at.u32(r, 0), at.u32(r, 2)]));
  // AreaTable: ID, ContinentID, ParentAreaID, AreaBit, Flags.
  const areaFlags = new Map(records(at).map((r) => [at.u32(r, 0), at.u32(r, 4)]));
  const players = new Map(records(md).map((r) => [`${md.u32(r, 1)}:${md.u32(r, 2)}`, md.u32(r, 21)]));
  const names = new Map(rows("creature_template").map((r) => [num(r, "entry"), str(r, "name")]));
  const ranks = new Map(rows("creature_template").map((r) => [num(r, "entry"), num(r, "rank")]));
  const levels = new Map(rows("creature_template").map((r) => [num(r, "entry"), num(r, "maxlevel")]));
  const items = new Map(rows("item_template").map((r) => [num(r, "entry"), str(r, "name")]));

  const grids = new Map<string, Grid | null>();
  const graphs = new Map<number, NavGraph>();
  // Compiled on first use: a run that never judges a route needs no compiler.
  let guard: ReturnType<typeof routeGuard> | undefined;
  let spawns: SpawnSource | null = null;
  const hostile = new Map<string, Spawn[]>();
  const hostilesOn = (map: number, races: readonly number[]): Spawn[] => {
    spawns ??= loadSpawns(core, client);
    const key = `${map}:${races.join(",")}`;
    if (!hostile.has(key)) hostile.set(key, hostileSpawns(spawns.spawns(map), spawns.factions, races));
    return hostile.get(key)!;
  };
  const grid = (map: number, x: number, y: number) => {
    const { gx, gy, fx, fy } = gridPos(x, y);
    const file = join(client, "maps", mapFileName(map, gx, gy));
    if (!grids.has(file)) grids.set(file, existsSync(file) ? parseGrid(new Uint8Array(readFileSync(file))) : null);
    return { g: grids.get(file)!, fx, fy };
  };

  return {
    triggers: rows("areatrigger").map((r) => ({
      id: num(r, "entry"),
      map: num(r, "map"),
      x: num(r, "x"),
      y: num(r, "y"),
      z: num(r, "z"),
      radius: num(r, "radius"),
      length: num(r, "length"),
      width: num(r, "width"),
      height: num(r, "height"),
      orientation: num(r, "orientation"),
    })),
    teleports: rows("areatrigger_teleport").map((r) => ({
      id: num(r, "ID"),
      map: num(r, "target_map"),
      x: num(r, "target_position_x"),
      y: num(r, "target_position_y"),
      z: num(r, "target_position_z"),
      o: num(r, "target_orientation"),
    })),
    encounters: records(enc).map((r) => ({ id: enc.u32(r, 0), map: enc.u32(r, 1), difficulty: enc.u32(r, 2), order: int32(enc.u32(r, 3)), name: enc.str(r, 5) })),
    credits: rows("instance_encounters").map((r) => ({ entry: num(r, "entry"), creditType: num(r, "creditType"), creditEntry: num(r, "creditEntry"), lastEncounterDungeon: num(r, "lastEncounterDungeon") })),
    access: rows("dungeon_access_template").map((r) => ({ id: num(r, "id"), map: num(r, "map_id"), difficulty: num(r, "difficulty"), minLevel: num(r, "min_level"), minAvgItemLevel: num(r, "min_avg_item_level") })),
    accessReqs: rows("dungeon_access_requirements").map((r) => ({ access: num(r, "dungeon_access_id"), type: num(r, "requirement_type"), id: num(r, "requirement_id"), faction: num(r, "faction"), leaderOnly: num(r, "leader_only") })),
    // Map.dbc: ID, Directory, InstanceType, ..., the name (enUS) 5, AreaTableID 22, CorpseMapID 59, CorpseX 60, CorpseY 61, ExpansionID 63.
    maps: new Map(
      records(mapDbc).map((r) => [
        mapDbc.u32(r, 0),
        { id: mapDbc.u32(r, 0), name: mapDbc.str(r, 5), instanceType: mapDbc.u32(r, 2), expansion: mapDbc.u32(r, 63), areaTable: mapDbc.u32(r, 22), corpse: { map: int32(mapDbc.u32(r, 59)), x: float32(mapDbc.u32(r, 60)), y: float32(mapDbc.u32(r, 61)) } },
      ]),
    ),
    maxPlayers: (map, difficulty) => players.get(`${map}:${difficulty}`) ?? null,
    tele: rows("game_tele").map((r) => ({ id: num(r, "id"), name: str(r, "name"), map: num(r, "map"), x: num(r, "position_x"), y: num(r, "position_y"), z: num(r, "position_z") })),
    // LFGDungeons.dbc: ID, the name (enUS of 17 locale strings), MinLevel 18, MaxLevel 19, Target_level 20, MapID 23, Difficulty 24.
    lfg: records(lfg).map((r) => ({ id: lfg.u32(r, 0), name: lfg.str(r, 1), map: int32(lfg.u32(r, 23)), difficulty: lfg.u32(r, 24), minLevel: lfg.u32(r, 18), maxLevel: lfg.u32(r, 19), targetLevel: lfg.u32(r, 20) })),
    lfgEntrances: rows("lfg_dungeon_template").map((r) => ({ id: num(r, "dungeonId"), x: num(r, "position_x"), y: num(r, "position_y"), z: num(r, "position_z") })),
    creatureName: (entry) => names.get(entry) ?? null,
    creatureRank: (entry) => ranks.get(entry) ?? null,
    creatureLevel: (entry) => levels.get(entry) ?? null,
    itemName: (entry) => items.get(entry) ?? null,
    areaAt: (map, x, y) => {
      const { g, fx, fy } = grid(map, x, y);
      if (!g) return null;
      const a = g.uniformArea ?? g.area[Math.floor(fx * 16) * 16 + Math.floor(fy * 16)]!;
      return a === 0 ? null : a;
    },
    zoneOf: (area) => {
      let a = area;
      for (let i = 0; i < 8; i++) {
        const p = parents.get(a);
        if (p === undefined || p === 0) return a;
        a = p;
      }
      return a;
    },
    areaFlags: (area) => areaFlags.get(area) ?? 0,
    meshAt: meshReader(client),
    navGraph: (map) => {
      if (!graphs.has(map)) graphs.set(map, new NavGraph(client, map));
      return graphs.get(map)!;
    },
    routeGuard: (map) => {
      guard ??= routeGuard(core, client);
      const g = guard;
      return (from, to) => g(map, from, to);
    },
    threats: (map, level, races, p) => threatsAt(hostilesOn(map, races), p, level),
    graveyards: new Map(rows("game_graveyard").map((r) => [num(r, "ID"), { id: num(r, "ID"), map: num(r, "Map"), x: num(r, "x"), y: num(r, "y"), z: num(r, "z") }])),
    graveyardLinks: rows("graveyard_zone").map((r) => ({ id: num(r, "ID"), ghostZone: num(r, "GhostZone"), faction: num(r, "Faction") })),
    skippedSpawnUpdates: () => spawns?.skipped ?? 0,
  };
}
