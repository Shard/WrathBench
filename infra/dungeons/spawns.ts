/**
 * The world's creature spawns for the hostile-spawn check (`hostiles.ts`),
 * read from the pinned core's base dump with its updates applied, and the
 * client's faction tables. Loaded only when the check runs: the spawn tables
 * are the largest the generator reads.
 *
 * The spawn tables' updates use session variables, GUID ranges and bit
 * arithmetic that the generator's update reader does not follow; such a
 * statement is passed over and counted (`skipped`), never guessed at. Columns
 * an update sets only by such arithmetic (a spawn's phase, a template's
 * flags) are read as the base dump has them.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseWdbc, type Wdbc } from "../../minimap/src/dbc";
import type { Point } from "./geometry";
import type { Faction, FactionData, FactionTemplate, Spawn } from "./hostiles";
import { num, readTable, str, type SqlRow } from "./sql";
import { applyUpdates, type UsedColumns } from "./updates";

const USED: UsedColumns = {
  creature: ["guid", "id1", "map", "position_x", "position_y", "position_z", "wander_distance", "MovementType"],
  creature_template: ["entry", "name", "maxlevel", "faction", "detection_range"],
  creature_addon: ["guid", "path_id"],
  creature_template_addon: ["entry", "path_id"],
  waypoint_data: ["id", "point", "position_x", "position_y", "position_z"],
};

/** `MovementType` 2: a waypoint path. */
const WAYPOINT_MOTION = 2;

export type SpawnSource = { spawns(map: number): readonly Spawn[]; factions: FactionData; skipped: number };

function dbc(client: string, name: string): Wdbc {
  return parseWdbc(new Uint8Array(readFileSync(join(client, "dbc", `${name}.dbc`))));
}

/** FactionTemplate.dbc, Faction.dbc and ChrRaces.dbc as hostility reads them. */
export function factionData(client: string): FactionData {
  const ft = dbc(client, "FactionTemplate");
  const fa = dbc(client, "Faction");
  const races = dbc(client, "ChrRaces");
  const recs = (d: Wdbc) => Array.from({ length: d.recordCount }, (_, r) => r);
  const i32 = (u: number) => u | 0;
  // FactionTemplate: ID, Faction, Flags, FactionGroup (our mask), FriendGroup, EnemyGroup (hostile mask), Enemies[4], Friends[4].
  const templates = new Map<number, FactionTemplate>(
    recs(ft).map((r) => [
      ft.u32(r, 0),
      { id: ft.u32(r, 0), faction: ft.u32(r, 1), ourMask: ft.u32(r, 3), hostileMask: ft.u32(r, 5), enemies: [6, 7, 8, 9].map((f) => ft.u32(r, f)).filter((x) => x), friends: [10, 11, 12, 13].map((f) => ft.u32(r, f)).filter((x) => x) },
    ]),
  );
  // Faction: ID, ReputationIndex, ReputationRaceMask[4], ReputationClassMask[4], ReputationBase[4].
  const factions = new Map<number, Faction>(
    recs(fa).map((r) => [
      fa.u32(r, 0),
      { id: fa.u32(r, 0), repIndex: i32(fa.u32(r, 1)), raceMasks: [2, 3, 4, 5].map((f) => fa.u32(r, f)), classMasks: [6, 7, 8, 9].map((f) => fa.u32(r, f)), values: [10, 11, 12, 13].map((f) => i32(fa.u32(r, f))) },
    ]),
  );
  // ChrRaces: ID, Flags, FactionID.
  const raceTemplates = new Map(recs(races).map((r) => [races.u32(r, 0), races.u32(r, 2)]));
  return { template: (id) => templates.get(id), faction: (id) => factions.get(id), raceTemplate: (race) => raceTemplates.get(race) };
}

/** Every creature spawn on the world's maps, by map, with its template's aggro data and its patrol path. */
export function loadSpawns(core: string, client: string): SpawnSource {
  const tables: Record<string, { columns: string[]; rows: SqlRow[] }> = {};
  for (const t of Object.keys(USED)) tables[t] = readTable(core, t);
  const skipped = { count: 0 };
  applyUpdates(core, tables, USED, skipped);
  const rows = (t: string) => tables[t]!.rows;
  // A row an update inserts with a column list holds null in the columns it leaves out, which the server fills with
  // the schema's default: read those defaults, never 0, where 0 would hide a spawn or blind it.
  const n = (r: SqlRow, c: string, schemaDefault = 0) => (typeof r[c] === "number" ? (r[c] as number) : schemaDefault);

  const templates = new Map(rows("creature_template").map((r) => [num(r, "entry"), r]));
  const paths = new Map<number, Point[]>();
  for (const r of rows("waypoint_data").sort((a, b) => n(a, "id") - n(b, "id") || n(a, "point") - n(b, "point"))) {
    const id = n(r, "id");
    if (!paths.has(id)) paths.set(id, []);
    paths.get(id)!.push({ x: n(r, "position_x"), y: n(r, "position_y"), z: n(r, "position_z") });
  }
  const spawnPath = new Map(rows("creature_addon").map((r) => [n(r, "guid"), n(r, "path_id")]));
  const entryPath = new Map(rows("creature_template_addon").map((r) => [n(r, "entry"), n(r, "path_id")]));

  const byMap = new Map<number, Spawn[]>();
  for (const r of rows("creature")) {
    // Only spawns in the normal phase a fresh character stands in.
    if ((n(r, "phaseMask", 1) & 1) === 0) continue;
    const entry = n(r, "id1");
    const t = templates.get(entry);
    if (!t) continue;
    const guid = n(r, "guid");
    const pathId = n(r, "MovementType") === WAYPOINT_MOTION ? spawnPath.get(guid) || entryPath.get(entry) || 0 : 0;
    const spawn: Spawn = {
      guid,
      entry,
      name: str(t, "name"),
      map: n(r, "map"),
      at: { x: n(r, "position_x"), y: n(r, "position_y"), z: n(r, "position_z") },
      path: pathId ? (paths.get(pathId) ?? []) : [],
      wander: n(r, "wander_distance"),
      level: n(t, "maxlevel", 1),
      detection: n(t, "detection_range", 20),
      faction: n(t, "faction"),
      unitFlags: n(t, "unit_flags") | n(r, "unit_flags"),
      flagsExtra: n(t, "flags_extra"),
    };
    if (!byMap.has(spawn.map)) byMap.set(spawn.map, []);
    byMap.get(spawn.map)!.push(spawn);
  }
  return { spawns: (map) => byMap.get(map) ?? [], factions: factionData(client), skipped: skipped.count };
}
