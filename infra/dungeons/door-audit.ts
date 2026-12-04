/**
 * The door audit: for every registry dungeon, the shut doors (`doors.ts`)
 * on the routes a party has to walk, judged offline on the server's navmesh,
 * and a verdict on whether the party it stages can open them. Run by hand,
 * never in the suite; it writes nothing:
 *
 *   bun infra/dungeons/door-audit.ts                       # every registry entry
 *   bun infra/dungeons/door-audit.ts deadmines uldaman     # only those
 *   bun infra/dungeons/door-audit.ts --json                # the same, as JSON
 *
 * `--core <dir>` (default `deps/azerothcore`) and `--client <dir>` (default
 * `data/client`) say where the sources are, as for `generate.ts`.
 *
 * The routes: inside, from where the entrance lands a party to each boss's
 * spawn (`creature`, the normal phase); outside, on the entrance's map, from
 * every staging spot to the entrance trigger (a member staged off the
 * approach's side of a shut door near it is named, `doors.ts` `approachOf`:
 * past one the party opens on its way in, or behind one off the way; and a
 * member whose walk into the entrance passes another portal before it, which
 * would take it elsewhere, `portals.ts`), and from the graveyard a
 * ghost of the party lands at (`corpse-run.ts`'s rule) back to it. A boss
 * with no spawn row (a script summons it) or none on the mesh is said so,
 * never judged. An outdoor route is searched only within its bounding box
 * grown by `--margin` yards (3000 by default): the continents' meshes are
 * too large to search whole, and a walk back can go a long way round.
 *
 * The verdict weighs every door on those routes against the keys the
 * staged party carries (its scenario's `keys`) and the keys it can take on
 * the way: an item a creature inside always drops or has picked from its
 * pocket (`creature_loot_template`, `pickpocketing_loot_template` at chance
 * 100 and no quest, not following reference tables), where a route reaches
 * that creature without a door whose key the party lacks. Whether a staged
 * member has the lockpicking a lock asks is not judged: the verdict names
 * the skill. The walk back is judged again for a ghost, which opens no lock
 * (an opening is a spell, and no opening spell is castable while dead) and
 * starts no script, but passes a shut door in the module (operator,
 * 2026-12-03): the doors it names stop only a member walking back alive.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseWdbc } from "../../minimap/src/dbc";
import { DUNGEONS, type Dungeon } from "../../runner/src/dungeons";
import { SCENARIOS, type Scenario } from "../fixtures/scenarios";
import { ghostGraveyard } from "./corpse-run";
import { DISABLE_GO_LOS, DoorGraph, GO_TYPE_BUTTON, GO_TYPE_DOOR, approachOf, classifyDoor, shutDoors, footprint, notShut, parseLocks, parseModelList, triggerPolys, verdictOf, type Door, type DoorRoute, type GoSpawn, type Opener } from "./doors";
import type { Point, TriggerVolume } from "./geometry";
import type { NavGraph } from "./navgraph";
import { OVERRIDES } from "./overrides";
import { crossedPortal, moduleWalk, otherPortals, PORTAL_MARGIN } from "./portals";
import { loadSources, type Sources } from "./sources";
import { loadSpawns } from "./spawns";
import { readTable, type SqlRow } from "./sql";
import { applyUpdates, type UsedColumns } from "./updates";

const ROOT = join(import.meta.dir, "..", "..");

const USED: UsedColumns = {
  gameobject: ["guid", "id", "map", "spawnMask", "phaseMask", "position_x", "position_y", "position_z", "orientation", "spawntimesecs", "state"],
  gameobject_template: ["entry", "type", "displayId", "name", "size", "Data1"],
  gameobject_template_addon: ["entry", "flags"],
  disables: "all",
  smart_scripts: ["entryorguid", "source_type", "action_type", "action_param1", "target_type", "target_param1", "target_param2"],
  creature_template: ["entry", "lootid", "pickpocketloot"],
  creature_loot_template: ["Entry", "Item", "Chance", "QuestRequired"],
  pickpocketing_loot_template: ["Entry", "Item", "Chance", "QuestRequired"],
};

/** `smart_scripts` actions that open a game object: activate it (9), take a flag off it (106), set its state (118, to 0 or 2: open). */
const OPEN_ACTIONS = new Set([9, 106, 118]);

/** What the audit reads beyond the generator's sources. */
export type DoorSources = {
  /** Every game object spawn of type door or button on a map. */
  spawnsOn(map: number): readonly GoSpawn[];
  /** The shut doors on a map, classified; with the spawns passed over and why. */
  doorsOn(map: number): { doors: Door[]; passed: { spawn: GoSpawn; why: string }[] };
  /** A creature entry's spawn points on a map. */
  spawnsOf(map: number, entry: number): Point[];
  /**
   * The creatures an item always drops from or is picked from a pocket of (chance 100, not a quest item), by their own
   * loot tables (a reference table is not followed).
   */
  droppers(item: number): { entry: number; by: "loot" | "pickpocket" }[];
  skipped: number;
};

export function loadDoorSources(core: string, client: string): DoorSources {
  const tables: Record<string, { columns: string[]; rows: SqlRow[] }> = {};
  for (const t of Object.keys(USED)) tables[t] = readTable(core, t);
  const skipped = { count: 0 };
  applyUpdates(core, tables, USED, skipped);
  const rows = (t: string) => tables[t]!.rows;
  const n = (r: SqlRow, c: string, d = 0) => (typeof r[c] === "number" ? (r[c] as number) : d);
  const s = (r: SqlRow, c: string) => (typeof r[c] === "string" ? (r[c] as string) : "");

  const templates = new Map(rows("gameobject_template").map((r) => [n(r, "entry"), r]));
  const flags = new Map(rows("gameobject_template_addon").map((r) => [n(r, "entry"), n(r, "flags")]));
  const disabled = new Set(rows("disables").filter((r) => n(r, "sourceType") === DISABLE_GO_LOS).map((r) => n(r, "entry")));
  const locks = parseLocks(parseWdbc(new Uint8Array(readFileSync(join(client, "dbc", "Lock.dbc")))));
  const models = parseModelList(new Uint8Array(readFileSync(join(client, "vmaps", "GameObjectModels.dtree"))));
  const hasFile = (name: string) => existsSync(join(client, "vmaps", `${name}.vmo`));

  const byMap = new Map<number, GoSpawn[]>();
  const byGuid = new Map<number, GoSpawn>();
  for (const r of rows("gameobject")) {
    const t = templates.get(n(r, "id"));
    if (!t) continue;
    const type = n(t, "type");
    if (type !== GO_TYPE_DOOR && type !== GO_TYPE_BUTTON) continue;
    const g: GoSpawn = {
      guid: n(r, "guid"),
      entry: n(r, "id"),
      type,
      name: s(t, "name"),
      map: n(r, "map"),
      x: n(r, "position_x"),
      y: n(r, "position_y"),
      z: n(r, "position_z"),
      o: n(r, "orientation"),
      state: n(r, "state"),
      spawnMask: n(r, "spawnMask", 1),
      phaseMask: n(r, "phaseMask", 1),
      spawnSecs: n(r, "spawntimesecs"),
      displayId: n(t, "displayId"),
      size: n(t, "size", 1),
      lockId: n(t, "Data1"),
      flags: flags.get(n(r, "id")) ?? 0,
    };
    if (!byMap.has(g.map)) byMap.set(g.map, []);
    byMap.get(g.map)!.push(g);
    byGuid.set(g.guid, g);
  }

  // The scripts that open a door, by the door's guid and by its entry.
  const openers = new Map<string, Opener[]>();
  for (const r of rows("smart_scripts")) {
    if (!OPEN_ACTIONS.has(n(r, "action_type"))) continue;
    if (n(r, "action_type") === 118 && n(r, "action_param1") === 1) continue;
    const tt = n(r, "target_type");
    const key = tt === 14 ? (n(r, "target_param1") ? `g${n(r, "target_param1")}` : `e${n(r, "target_param2")}`) : tt === 13 || tt === 15 || tt === 20 ? `e${n(r, "target_param1")}` : null;
    if (!key || key === "e0") continue;
    const st = n(r, "source_type");
    const id = n(r, "entryorguid");
    let o: Opener | null = null;
    if (st === 1) {
      const entry = id < 0 ? (byGuid.get(-id)?.entry ?? 0) : id;
      o = { source: "gameobject", entry, button: n(templates.get(entry) ?? {}, "type") === GO_TYPE_BUTTON };
    } else if (st === 0) o = { source: "creature", entry: id, button: false };
    else if (st === 9) o = { source: "actionlist", entry: id, button: false };
    if (!o) continue;
    if (!openers.has(key)) openers.set(key, []);
    openers.get(key)!.push(o);
  }

  // Which creatures drop an item, or have it picked from their pockets.
  const droppers = new Map<number, { entry: number; by: "loot" | "pickpocket" }[]>();
  for (const [table, col, by] of [["creature_loot_template", "lootid", "loot"], ["pickpocketing_loot_template", "pickpocketloot", "pickpocket"]] as const) {
    const holders = new Map<number, number[]>();
    for (const r of rows("creature_template")) {
      const id = n(r, col);
      if (!id) continue;
      if (!holders.has(id)) holders.set(id, []);
      holders.get(id)!.push(n(r, "entry"));
    }
    for (const r of rows(table)) {
      // A key that only sometimes drops, or only for a quest holder, is no way through.
      if (n(r, "Chance") < 100 || n(r, "QuestRequired")) continue;
      const item = n(r, "Item");
      for (const entry of holders.get(n(r, "Entry")) ?? []) {
        if (!droppers.has(item)) droppers.set(item, []);
        droppers.get(item)!.push({ entry, by });
      }
    }
  }

  const doors = new Map<number, ReturnType<DoorSources["doorsOn"]>>();
  let creatures: ReturnType<typeof loadSpawns> | null = null;
  return {
    spawnsOn: (map) => byMap.get(map) ?? [],
    doorsOn: (map) => {
      if (!doors.has(map)) {
        const out: ReturnType<DoorSources["doorsOn"]> = { doors: [], passed: [] };
        for (const g of byMap.get(map) ?? []) {
          if (g.type !== GO_TYPE_DOOR) continue;
          const why = notShut(g, models, disabled, hasFile);
          if (why) {
            out.passed.push({ spawn: g, why });
            continue;
          }
          const ops = [...(openers.get(`g${g.guid}`) ?? []), ...(openers.get(`e${g.entry}`) ?? [])];
          out.doors.push({ spawn: g, foot: footprint(g, models.get(g.displayId)!), cls: classifyDoor(g, g.lockId ? locks.get(g.lockId) : undefined, ops) });
        }
        doors.set(map, out);
      }
      return doors.get(map)!;
    },
    droppers: (item) => droppers.get(item) ?? [],
    spawnsOf: (map, entry) => {
      creatures ??= loadSpawns(core, client);
      return creatures.spawns(map).filter((c) => c.entry === entry).map((c) => c.at);
    },
    skipped: skipped.count,
  };
}

/** A registry entry's entrance as a volume. */
function doorVolume(e: Dungeon["entrance"]): TriggerVolume {
  const at = { id: e.trigger, map: e.map, x: e.x, y: e.y, z: e.z };
  return "radius" in e ? { ...at, radius: e.radius } : { ...at, box: { length: e.box.length, width: e.box.width, height: e.box.height, yaw: e.box.orientation } };
}

/** `box`: an outdoor route's search was kept within this many yards of the box its ends span. */
export type RouteReport = { what: string; map: number; box?: number; route: DoorRoute | { verdict: "not judged"; why: string } };
export type DungeonReport = {
  id: string;
  map: number;
  /** The keys the staged party carries. */
  keys: number[];
  routes: RouteReport[];
  /** Keys a creature inside gives up before the door that asks them. */
  found: { item: number; entry: number; by: "loot" | "pickpocket" }[];
  verdict: string;
  /**
   * The doors on the walk back from the graveyard a ghost cannot open: any with a lock (an opening is a spell, and
   * `Spell::CheckCast` refuses a dead caster one not flagged castable while dead, which no opening spell is) or opened
   * only by a script or an event. The module lets a ghost pass a shut door (operator, 2026-12-03), so they stop only a
   * member walking back alive: one the spirit healer raised, or one the core revives at the graveyard
   * (`corpse-run.ts`, NEED_FLY).
   */
  ghost: { guid: number; entry: number; how: string }[];
  /**
   * The staging spots (their index, 0 the leader's) off the approach's side of a shut door near the entrance, or within
   * `DOOR_CLEARANCE` of one (`doors.ts`, `approachOf`): past a door the party has to open on its way in, or behind one
   * off the way. Where no approach is read (no graveyard on the map and none named, or its walk on no navmesh), the
   * spots whose walk into the entrance crosses a shut door.
   */
  pastDoor: number[];
  /**
   * The staging spots whose walk into the entrance (the module's route for a plain move of its centre, and of the
   * centre rounded, where the drop guard is compiled; else the straight line) passes within `PORTAL_MARGIN` of another
   * portal before it enters (`portals.ts`): the module fires that one first, and the member is taken elsewhere.
   */
  otherPortal: { spot: number; trigger: number; target: "centre" | "rounded centre"; at: Point }[];
  /** The doors that ask a key or lockpicking the party has not got, the keys found inside counted; `openers` the scripts that also open one. */
  needs: { guid: number; entry: number; keys: number[]; lockpick: number | null; openers: string[] }[];
};

/** An outdoor route is searched, and its doors taken, only within its bounding box grown by this much. */
export const OUTDOOR_MARGIN = 3000;

/** An outdoor route's graph: its doors and its search kept to the route's bounding box grown by the margin. */
function outdoor(nav: NavGraph, doors: readonly Door[], a: Point, b: Point, margin: number): DoorGraph {
  const x0 = Math.min(a.x, b.x) - margin;
  const x1 = Math.max(a.x, b.x) + margin;
  const y0 = Math.min(a.y, b.y) - margin;
  const y1 = Math.max(a.y, b.y) + margin;
  const inBox = (x: number, y: number) => x >= x0 && x <= x1 && y >= y0 && y <= y1;
  return new DoorGraph(
    nav,
    doors.filter((d) => inBox(d.spawn.x, d.spawn.y)),
    (p) => p.maxX >= x0 && p.minX <= x1 && p.maxY >= y0 && p.minY <= y1,
  );
}

export function auditDungeon(d: Dungeon, scenario: Scenario, s: Sources, ds: DoorSources, margin = OUTDOOR_MARGIN): DungeonReport {
  const routes: RouteReport[] = [];
  const landing = s.teleports.find((t) => t.id === d.entrance.trigger);
  const graph = new DoorGraph(s.navGraph!(d.map), ds.doorsOn(d.map).doors);
  if (!landing) routes.push({ what: "inside", map: d.map, route: { verdict: "not judged", why: `no areatrigger_teleport ${d.entrance.trigger}` } });
  else {
    for (const b of d.bosses) {
      const what = `boss ${b.entry} ${b.name}${b.optional ? " (optional)" : ""}`;
      const at = ds.spawnsOf(d.map, b.entry);
      if (!at.length) {
        routes.push({ what, map: d.map, route: { verdict: "not judged", why: "no creature spawn in the normal phase (a script summons it)" } });
        continue;
      }
      // Of several spawns, the one the cheapest route reaches.
      let best: DoorRoute | null = null;
      for (const p of at) {
        const r = graph.route(landing, { at: p });
        if (!best || (r.verdict === "path" && (best.verdict !== "path" || r.crossed.length < best.crossed.length))) best = r;
      }
      routes.push({ what, map: d.map, route: best! });
    }
  }
  // Outside, on the entrance's map: the staging spot and the graveyard to the trigger.
  const door = doorVolume(d.entrance);
  const outside = s.navGraph!(door.map);
  const goal = { polys: triggerPolys(outside, door), toward: door };
  const outdoorDoors = ds.doorsOn(door.map).doors;
  const map = s.maps.get(d.map);
  const graves = landing && s.graveyards && s.graveyardLinks;
  const insideArea = graves ? s.areaAt(d.map, landing.x, landing.y) : null;
  const zone = insideArea !== null ? s.zoneOf(insideArea) : (map?.areaTable ?? 0);
  const g = graves ? ghostGraveyard(s.graveyardLinks!, s.graveyards!, insideArea, zone, map?.corpse ?? { map: -1, x: 0, y: 0 }) : null;
  // The approach the generator stands spots on (derive.ts): from the overrides' point, else the graveyard; where none is
  // read, a spot whose walk in crosses a shut door is the one named.
  const from = OVERRIDES.find((o) => o.id === d.id)?.approach ?? (g && g.map === door.map ? g : null);
  const approach = from ? approachOf(shutDoors(outside, outdoorDoors), from, door) : null;
  // Every member's spot: the generator places them on the mesh, which runs through a doorway whatever its door's
  // state, so one member can stand the far side of a shut door from the rest.
  const spots = scenario.partySpots ?? [scenario.position];
  const pastDoor: number[] = [];
  const others = otherPortals(s.triggers ?? [], s.teleports, door);
  const walk = moduleWalk(outside, s.routeGuard?.(door.map));
  const otherPortal: DungeonReport["otherPortal"] = [];
  for (const [i, spot] of spots.entries()) {
    if (spot.map !== door.map) continue;
    const crossing = crossedPortal(spot, door, others, walk);
    if (crossing) otherPortal.push({ spot: i, ...crossing });
    const route = outdoor(outside, outdoorDoors, spot, door, margin).route(spot, goal);
    routes.push({ what: spots.length > 1 ? `staging spot ${i} to the entrance` : "staging spot to the entrance", map: door.map, box: margin, route });
    if (approach && typeof approach !== "string" ? !approach.side(spot) : route.verdict === "path" && route.crossed.length) pastDoor.push(i);
  }
  if (landing && s.graveyards && s.graveyardLinks) {
    const what = g ? `graveyard ${g.id} to the entrance` : "graveyard to the entrance";
    if (!g) routes.push({ what, map: door.map, route: { verdict: "not judged", why: `graveyard_zone links no graveyard to zone ${zone}` } });
    else if (g.map !== door.map) routes.push({ what, map: g.map, route: { verdict: "not judged", why: `the graveyard is on map ${g.map}, the entrance on ${door.map}` } });
    else routes.push({ what, map: door.map, box: margin, route: outdoor(outside, outdoorDoors, g, door, margin).route(g, goal) });
  }
  const crossed = routes.flatMap((r) => (r.route.verdict === "path" ? r.route.crossed.map((c) => c.door) : []));
  const walkBack = routes.find((r) => r.what.startsWith("graveyard"))?.route;
  const ghost = [...new Map((walkBack?.verdict === "path" ? walkBack.crossed.map((c) => c.door) : []).filter((x) => x.cls.how !== "hand" || x.cls.lockId).map((x) => [x.spawn.guid, x])).values()];
  const keys = scenario.keys ?? [];
  let v = verdictOf(crossed, keys);
  // A key a creature inside drops, or has picked from its pocket, where a route reaches it without a door that asks a
  // key the party lacks, is the party's to take on the way.
  const found: DungeonReport["found"] = [];
  if (landing) {
    const locked = new Set(v.needs.map((n) => n.door.spawn.guid));
    for (const item of new Set(v.needs.flatMap((n) => n.keys))) {
      for (const dr of ds.droppers(item)) {
        const reached = ds.spawnsOf(d.map, dr.entry).some((p) => {
          const r = graph.route(landing, { at: p });
          return r.verdict === "path" && !r.crossed.some((c) => locked.has(c.door.spawn.guid));
        });
        if (reached && !found.some((f) => f.item === item)) found.push({ item, ...dr });
      }
    }
    if (found.length) v = verdictOf(crossed, keys, found.map((f) => f.item));
  }
  const foundText = found.length ? ` (${found.map((f) => `${f.item} ${f.by === "loot" ? "drops from" : "is picked from the pocket of"} creature ${f.entry}`).join("; ")})` : "";
  const ghostText = ghost.length ? `; walking back, a ghost passes but a member alive must open ${ghost.map((x) => `${x.spawn.entry} (${x.cls.how === "key" ? x.cls.why.replace(/^lock \d+: /, "") : x.cls.how})`).join(", ")}` : "";
  const pastText = pastDoor.length ? `; staged off the approach's side of a shut door: member${pastDoor.length > 1 ? "s" : ""} ${pastDoor.join(", ")} of ${spots.length}` : "";
  const portalText = otherPortal.length
    ? `; staged where the walk in passes within ${PORTAL_MARGIN}y of another portal: ${otherPortal.map((c) => `member ${c.spot} (trigger ${c.trigger}, to the ${c.target})`).join(", ")} of ${spots.length}`
    : "";
  return {
    id: d.id,
    map: d.map,
    keys,
    routes,
    found,
    verdict: `${v.verdict}${foundText}${pastText}${portalText}${ghostText}`,
    ghost: ghost.map((x) => ({ guid: x.spawn.guid, entry: x.spawn.entry, how: x.cls.how })),
    pastDoor,
    otherPortal,
    needs: v.needs.map((n) => ({ guid: n.door.spawn.guid, entry: n.door.spawn.entry, keys: n.keys, lockpick: n.lockpick, openers: n.door.cls.openers })),
  };
}

const r1 = (n: number) => Math.round(n * 10) / 10;

/** A door as a line: entry, guid, short name, where, and how it opens. */
export function describeDoor(d: Door): string {
  const g = d.spawn;
  const c = d.cls;
  return `${g.entry} (guid ${g.guid}, ${g.name}) at (${r1(g.x)}, ${r1(g.y)}, ${r1(g.z)}): ${c.how} — ${c.why}${c.openers.length ? `; opened by ${[...new Set(c.openers)].join(", ")}` : ""}`;
}

function describeRoute(x: RouteReport): string {
  const r = x.route;
  switch (r.verdict) {
    case "path":
      return r.crossed.length ? `${r.crossed.length} shut door(s) on a ${r.length}y route` : `open (${r.length}y)`;
    case "unreachable":
      return r.capped ? "not reached within the search's cap" : `unreachable on the mesh with every door open${x.box !== undefined ? `, within ${x.box}y of the box its ends span` : ""}`;
    case "off-mesh":
      return `the ${r.which} is off the mesh${r.dist !== null ? ` (${r1(r.dist)}y)` : ""}`;
    case "not judged":
      return `not judged: ${r.why}`;
  }
}

export function printReport(r: DungeonReport): void {
  console.log(`${r.id} (map ${r.map})${r.keys.length ? `, keys staged ${r.keys.join(", ")}` : ""}: ${r.verdict}`);
  for (const x of r.routes) {
    console.log(`  ${x.what}${x.map !== r.map ? ` (map ${x.map})` : ""}: ${describeRoute(x)}`);
    if (x.route.verdict === "path") for (const c of x.route.crossed) console.log(`    @${c.along}y ${describeDoor(c.door)}`);
  }
}

function parseArgs(argv: readonly string[]): { ids: string[]; core: string; client: string; json: boolean; margin: number } {
  const out = { ids: [] as string[], core: join(ROOT, "deps", "azerothcore"), client: join(ROOT, "data", "client"), json: false, margin: OUTDOOR_MARGIN };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--json") out.json = true;
    else if (a === "--margin") {
      out.margin = Number(argv[++i]);
      if (!(out.margin >= 0)) throw new Error("--margin needs a number of yards");
    } else if (a === "--core" || a === "--client") {
      const v = argv[++i];
      if (!v) throw new Error(`${a} needs a directory`);
      out[a === "--core" ? "core" : "client"] = v;
    } else if (a.startsWith("--")) throw new Error(`unknown flag ${a}; usage: bun infra/dungeons/door-audit.ts [<id>...] [--json] [--margin <yards>] [--core <dir>] [--client <dir>]`);
    else out.ids.push(a);
  }
  return out;
}

function main(argv: readonly string[]): number {
  const args = parseArgs(argv);
  const unknown = args.ids.filter((id) => !DUNGEONS.some((d) => d.id === id));
  if (unknown.length) {
    console.error(`door-audit: no registry entry ${unknown.join(", ")}`);
    return 2;
  }
  for (const [what, dir] of [["core", join(args.core, "data", "sql", "base", "db_world")], ["client", join(args.client, "vmaps")]] as const) {
    if (!existsSync(dir)) {
      console.error(`door-audit: no ${dir}: point --${what} at ${what === "core" ? "the pinned AzerothCore checkout" : "the server data directory with dbc/, mmaps/ and vmaps/"}`);
      return 2;
    }
  }
  const s = loadSources(args.core, args.client);
  const ds = loadDoorSources(args.core, args.client);
  const reports: DungeonReport[] = [];
  for (const d of DUNGEONS.filter((x) => !args.ids.length || args.ids.includes(x.id))) {
    const scenario = (SCENARIOS as Record<string, Scenario>)[d.staged];
    if (!scenario) throw new Error(`no fixture scenario '${d.staged}' for ${d.id}`);
    const r = auditDungeon(d, scenario, s, ds, args.margin);
    reports.push(r);
    if (!args.json) printReport(r);
  }
  if (args.json) {
    console.log(JSON.stringify(reports, (k, v) => (k === "foot" ? undefined : v), 2));
    return 0;
  }
  const by = (p: (r: DungeonReport) => boolean) => reports.filter(p).map((r) => r.id);
  const needs = by((r) => r.needs.some((n) => !n.openers.length));
  const orScript = by((r) => r.needs.length > 0 && r.needs.every((n) => n.openers.length > 0));
  const ghost = by((r) => r.ghost.length > 0);
  const past = by((r) => r.pastDoor.length > 0);
  const portal = by((r) => r.otherPortal.length > 0);
  const list = (ids: string[]) => (ids.length ? ` (${ids.join(", ")})` : "");
  console.log(
    `door audit: ${reports.length} entries; ${by((r) => r.verdict === "open route").length} open; ${needs.length} need a key or lockpicking the party lacks${list(needs)}; ${orScript.length} need one or the script that also opens the door${list(orScript)}; ${past.length} with a member staged off the approach's side of a shut door${list(past)}; ${portal.length} with a member whose walk in passes another portal${list(portal)}; ${ghost.length} with a door on the walk back a ghost passes and a member alive must open${list(ghost)}${ds.skipped ? `; ${ds.skipped} update statement(s) on the game object tables passed over` : ""}`,
  );
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(main(Bun.argv.slice(2)));
  } catch (e) {
    console.error(`door-audit: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
