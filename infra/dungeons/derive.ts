/**
 * One instance's registry entry, staging scenario and probe definition,
 * derived from the core's tables and the client's DBC (`Sources`) and the
 * instance's override. Pure: the generator loads the sources and writes the
 * result; the tests hand it synthetic sources. Anything it cannot derive
 * without guessing throws with the reason, and the generator writes nothing.
 */

import type { CampaignDefinition } from "../../runner/src/campaign-def";
import type { Dungeon } from "../../runner/src/dungeons";
import type { Position, Scenario } from "../fixtures/scenarios";
import { AREA_FLAG_NEED_FLY, corpseRun, describeCorpseRun, ghostGraveyard, type CorpseRun, type GraveyardRow, type Returner } from "./corpse-run";
import { ridingKit } from "../fixtures/riding";
import { APPROACH_NEAR, DOOR_CLEARANCE, GATE_BACK, approachOf } from "./doors";
import { doorFloor, judgeSpot } from "./entry-check";
import { PORTAL_MARGIN, crossedPortal, moduleWalk, otherPortals } from "./portals";
import { facing, insideTrigger, volumeOf, type Point } from "./geometry";
export { volumeOf } from "./geometry";
import { LOADOUTS, PARTY_LEVELS } from "../fixtures/loadouts";
import { BRACKET_LEVELS, isBracketLevel } from "../fixtures/brackets";
import { BRACKET_LOADOUTS } from "../fixtures/bracket-loadouts";
import { RAID_LEVEL, RAID_LOADOUTS } from "../fixtures/raid-loadouts";
import type { DungeonOverride, Homebind } from "./overrides";
import type { Sources, TriggerRow } from "./sources";
import { renderCampaign } from "./template";

/** The level every generated Wrath instance is staged at: the raid kit's. */
export const GENERATED_LEVEL = 80;
/** A spot's distance from its neighbours, over the 2.8y the hand-placed scenarios keep. */
export const SPOT_SPACING = 3;
/** How far outside any trigger into the instance a spot must stand, beyond the volume itself. */
export const TRIGGER_MARGIN = 2;
/** How far the way out may land from the door before the generator calls it some other door. */
export const ANCHOR_MAX = 60;
/** The floor search's grid step and reach from the landing. */
export const SEARCH_STEP = 1.5;
export const SEARCH_RADIUS = 15;
/** The mesh a spot needs on every side. */
export const CLEARANCE = 0.75;
/** The most one step of the floor search climbs or drops, and a ring point may differ from its spot. */
export const STEP_CLIMB = 1;
/** A spot stands this far over the mesh, so a member logs in on the floor rather than in it. */
export const SPOT_LIFT = 0.3;
/** The highest minimum average item level the raid kit (226-232) is held to clear with room. */
export const KIT_ITEM_LEVEL = 220;

/**
 * How much further than the first try the floor search reaches for spots clear of hostile creatures
 * (`hostiles.ts`): the staging still stands within a short walk of the door, as the objective says.
 */
export const HOSTILE_WIDEN: readonly number[] = [10, 20, 30];

/**
 * The farthest from the entrance trigger's centre spots round the gate may stand while the objective says "a few yards":
 * past the farthest the landing's floor already stands a party (38y, the Halls of Lightning), the overrides name the distance.
 */
export const FEW_YARDS = 40;

/** Every race a staged party is made of: the levelling, bracket and raid loadouts' (Human and Dwarf). */
export const STAGED_RACES: readonly number[] = [
  ...new Set([...Object.values(LOADOUTS), ...Object.values(BRACKET_LOADOUTS).flatMap((b) => Object.values(b)), ...Object.values(RAID_LOADOUTS)].map((l) => l.race)),
].sort((a, b) => a - b);

/**
 * `unvouched`: why no floor holds spots from which a plain move of the door's centre enters, where none does (the
 * entry check's to report, never the campaign's). `hostile`: why no floor within reach holds spots clear of the
 * creatures that would attack a staged member (the hostile check's to report).
 */
export type Derived = { dungeon: Dungeon; scenario: Scenario; campaign: CampaignDefinition; flags: string[]; unvouched?: string; hostile?: string; corpse?: { graveyard: GraveyardRow; run: CorpseRun; who: Returner } | string };

/** Outland, and Northrend, where a staged member at `level` flies on its riding kit (`riding.ts`: Outland from 70, Northrend with Cold Weather Flying at 80). */
const OUTLAND = 530;
const NORTHREND = 571;
export function kitFlies(level: number, map: number): boolean {
  const kit = ridingKit(level, STAGED_RACES[0]!);
  return kit !== undefined && (map === OUTLAND || (map === NORTHREND && kit.coldWeather !== undefined));
}

export class DeriveError extends Error {}

const fail = (o: DungeonOverride, why: string): never => {
  throw new DeriveError(`${o.id} (map ${o.map}): ${why}`);
};

const r1 = (n: number) => Math.round(n * 10) / 10;
const fmt = (p: Point) => `(${r1(p.x)}, ${r1(p.y)}, ${r1(p.z)})`;
const dist2 = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);
const dist3 = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/** The height in `hs` nearest `z` and within `within` of it, or null. */
function nearestWithin(hs: readonly number[], z: number, within: number): number | null {
  let best: number | null = null;
  for (const h of hs) if (Math.abs(h - z) <= within && (best === null || Math.abs(h - z) < Math.abs(best - z))) best = h;
  return best;
}

/**
 * The staging spots, `count` of them: points of the navmesh floor the way out
 * lands a party on, found by walking a 1.5y grid out from the landing over
 * that floor (a step climbs or drops at most a yard, so a wall, a ledge or a
 * floor above or below stops it), each with mesh on every side 0.75y out (as
 * the hand-placed spots have it), outside every trigger near it, nearest the
 * landing first and 3y or more apart. `blocked` names the trigger a point is
 * too near, or null; `enters`, when given, says whether a member standing at
 * a point enters with one plain move of the door's centre (`entry-check.ts`),
 * and a point it refuses is no spot; `clear`, when given, says whether a member
 * standing there is out of every hostile creature's reach (`hostiles.ts`), and
 * `turnedAway` counts the points it refused; `side`, when given, says whether a
 * point stands on the approach's side of every shut door (`doors.ts`), and
 * `wrongSide` counts the points it refused; `apart`, when given, says whether a
 * member's walk from a point into the door passes no other portal
 * (`portals.ts`), and `crossing` counts the points it refused; `rank`, when
 * given, orders the points before any is picked, the highest first and then
 * nearest the landing (the overrides accepting a door's hostiles: least inside
 * their reach first). `radius` widens the search.
 * Throws when the floor holds fewer than `count`.
 */
export function placeSpots(
  o: DungeonOverride,
  meshAt: (x: number, y: number) => number[] | null,
  anchor: Point,
  count: number,
  blocked: (p: Point) => number | null,
  opts: {
    enters?: (p: Point) => boolean;
    clear?: (p: Point) => boolean;
    side?: (p: Point) => boolean;
    apart?: (p: Point) => boolean;
    rank?: (p: Point) => number;
    radius?: number;
    what?: string;
    turnedAway?: { count: number };
    wrongSide?: { count: number };
    crossing?: { count: number };
  } = {},
): Point[] {
  const what = opts.what ?? "the way out's landing";
  const under = meshAt(anchor.x, anchor.y) ?? fail(o, `no navmesh tile under ${what} ${fmt(anchor)}`);
  const start = nearestWithin(under, anchor.z, 4) ?? fail(o, `${what} is ${fmt(anchor)}, on no navmesh floor within 4y (the mesh there is at ${under.map((h) => h.toFixed(1)).join(", ") || "nothing"})`);
  const n = Math.round((opts.radius ?? SEARCH_RADIUS) / SEARCH_STEP);
  const at = (i: number, j: number) => ({ x: anchor.x + i * SEARCH_STEP, y: anchor.y + j * SEARCH_STEP });
  const floor = new Map<string, { i: number; j: number; h: number }>([["0,0", { i: 0, j: 0, h: start }]]);
  const queue = [floor.get("0,0")!];
  for (let q = 0; q < queue.length; q++) {
    const { i, j, h } = queue[q]!;
    for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const a = i + di;
      const b = j + dj;
      if (a * a + b * b > n * n || floor.has(`${a},${b}`)) continue;
      const p = at(a, b);
      const hh = nearestWithin(meshAt(p.x, p.y) ?? [], h, STEP_CLIMB);
      if (hh === null) continue;
      const node = { i: a, j: b, h: hh };
      floor.set(`${a},${b}`, node);
      queue.push(node);
    }
  }
  const ring = Array.from({ length: 8 }, (_, k) => ({ x: Math.cos((k * Math.PI) / 4) * CLEARANCE, y: Math.sin((k * Math.PI) / 4) * CLEARANCE }));
  const candidates = [...floor.values()]
    .map(({ i, j, h }) => ({ ...at(i, j), z: h, d: Math.hypot(i, j), i, j }))
    .filter((c) => ring.every((r) => nearestWithin(meshAt(c.x + r.x, c.y + r.y) ?? [], c.z, STEP_CLIMB) !== null))
    .filter((c) => blocked({ x: c.x, y: c.y, z: c.z + SPOT_LIFT }) === null)
    // Judged where the member will stand, as the scenario records it.
    .map((c) => ({ ...c, stand: { x: r1(c.x), y: r1(c.y), z: r1(c.z + SPOT_LIFT) } }))
    .map((c) => ({ ...c, rank: opts.rank ? opts.rank(c.stand) : 0 }))
    .sort((a, b) => (a.rank === b.rank ? 0 : a.rank > b.rank ? -1 : 1) || a.d - b.d || a.i - b.i || a.j - b.j);
  const picked: Point[] = [];
  for (const c of candidates) {
    if (picked.length === count) break;
    if (!picked.every((p) => dist2(p, c) >= SPOT_SPACING)) continue;
    const stand = c.stand;
    if (opts.clear && !opts.clear(stand)) {
      if (opts.turnedAway) opts.turnedAway.count++;
      continue;
    }
    if (opts.side && !opts.side(stand)) {
      if (opts.wrongSide) opts.wrongSide.count++;
      continue;
    }
    if (opts.enters && !opts.enters(stand)) continue;
    if (opts.apart && !opts.apart(stand)) {
      if (opts.crossing) opts.crossing.count++;
      continue;
    }
    picked.push({ x: c.x, y: c.y, z: c.z });
  }
  if (picked.length < count)
    fail(o, `the floor round ${what} ${fmt(anchor)} holds ${picked.length} spots ${SPOT_SPACING}y apart with mesh on every side and clear of the triggers${opts.turnedAway?.count ? " and of hostile creatures" : ""}${opts.side ? ", on the approach's side of every shut door" : ""}${opts.enters ? ", from which one plain move of the door's centre enters" : ""}${opts.crossing?.count ? ", whose walk into it passes no other portal" : ""}, for ${count} members`);
  return picked.map((p) => ({ x: r1(p.x), y: r1(p.y), z: r1(p.z + SPOT_LIFT) }));
}

/**
 * The levels a group is staged at: the level-20 party's own and its level-24
 * extension (`loadouts.ts`), the levelling brackets 30 to 75 (`brackets.ts`),
 * and the raid kit's 80.
 */
export const STAGING_LEVELS: readonly number[] = [...PARTY_LEVELS, ...BRACKET_LEVELS, RAID_LEVEL];
/** How far above the end boss's level a party may be staged. */
export const LEVEL_ABOVE_END = 2;
/** Map.dbc's expansion for Wrath: its instances are the operator's level-80 sweep, staged on the raid kit whatever their bosses' levels. */
export const WRATH_EXPANSION = 2;
/** How near the finder's landing (lfg_dungeon_template) a door must land a party to be its door. */
export const FINDER_NEAR = 5;

/**
 * The level a classic or Burning Crusade instance's party is staged at: the
 * highest staging level at most two above its end boss's (creature_template
 * maxlevel), so the party meets the end at about the end's level and never
 * far above it. Null when none is that low.
 */
export function stagingLevel(endLevel: number): number | null {
  const fit = STAGING_LEVELS.filter((l) => l <= endLevel + LEVEL_ABOVE_END);
  return fit.length ? Math.max(...fit) : null;
}

export function derive(o: DungeonOverride, s: Sources, homebinds: Readonly<Record<number, Homebind>>): Derived {
  const flags: string[] = [];
  const map = s.maps.get(o.map) ?? fail(o, "no Map.dbc record");
  const name = o.name ?? map.name;
  const kind = map.instanceType === 1 ? "dungeon" : map.instanceType === 2 ? "raid" : fail(o, `Map.dbc instance type ${map.instanceType} is neither a dungeon (1) nor a raid (2)`);
  const capacity = s.maxPlayers(o.map, 0);
  if (kind === "dungeon" && capacity !== 5 && !o.party) fail(o, `its normal mode holds ${capacity} (MapDifficulty.dbc), not a group's five`);
  if (kind === "raid" && capacity !== 10) fail(o, `its first raid difficulty holds ${capacity} (MapDifficulty.dbc); the generator stages ten-player normal only`);
  const size = kind === "dungeon" ? 5 : 10;
  const group = kind === "raid" ? "raid" : "party";
  const members = kind === "raid" ? 10 : 5;

  // The bosses: the normal mode's encounters in DungeonEncounter.dbc order (signed), each by its credited creature;
  // a wing's (`lfg`) only those after the previous wing's last.
  const credits = new Map(s.credits.map((c) => [c.entry, c]));
  const encounters = s.encounters.filter((e) => e.map === o.map && e.difficulty === 0).sort((a, b) => a.order - b.order || a.id - b.id);
  if (encounters.length === 0) fail(o, "no DungeonEncounter.dbc encounters at difficulty 0");
  const lastOf = (e: (typeof encounters)[number]) => credits.get(e.id)?.lastEncounterDungeon ?? 0;
  let segment = encounters;
  let previous: (typeof encounters)[number] | undefined;
  let lfgId: number;
  if (o.lfg !== undefined) {
    const ends = encounters.filter((e) => lastOf(e) === o.lfg);
    if (ends.length !== 1) fail(o, `instance_encounters marks ${ends.length} encounters as LFGDungeons ${o.lfg}'s last`);
    const endEnc = ends[0]!;
    previous = encounters.filter((e) => lastOf(e) !== 0 && e.order < endEnc.order).at(-1);
    segment = encounters.filter((e) => e.order <= endEnc.order && (previous === undefined || e.order > previous.order));
    lfgId = o.lfg;
  } else {
    const lasts = encounters.filter((e) => lastOf(e) !== 0);
    if (lasts.length !== 1 || lasts[0] !== encounters.at(-1)) fail(o, `instance_encounters marks ${lasts.map((e) => e.id).join(", ") || "none"} as the last encounter; the last in order is ${encounters.at(-1)!.id}`);
    lfgId = lastOf(encounters.at(-1)!);
  }
  const bosses: { entry: number; name: string; optional?: true; all?: { entry: number; name: string }[] }[] = [];
  const bySpell: string[] = [];
  /*
   * The campaign's own caution about spell credits (`flags`, "Read before enabling"). An encounter of
   * several (`all`) keeps the sentence it was published with: naxxramas@2 carries it, a published
   * campaign version is never edited (generate.ts refuses), and the next version's wording is the
   * operator's. The registry's note (`bySpell`) says how it is counted now.
   */
  const spellFlags: string[] = [];
  const skipped = new Set((o.skip ?? []).map((k) => k.encounter));
  for (const k of o.skip ?? []) if (!segment.some((e) => e.id === k.encounter)) fail(o, `the overrides skip encounter ${k.encounter}, which is not one of its difficulty-0 encounters`);
  for (const c of o.credit ?? []) if (!segment.some((e) => e.id === c.encounter)) fail(o, `the overrides credit encounter ${c.encounter}, which is not one of its difficulty-0 encounters`);
  const creature = (entry: number) => s.creatureName(entry) ?? fail(o, `creature ${entry} is not in creature_template`);
  let end: number | null = null;
  for (const e of segment) {
    const c = credits.get(e.id) ?? fail(o, `encounter ${e.id} (${e.name}) has no instance_encounters row`);
    if (skipped.has(e.id)) continue;
    let entry: number | null = null;
    let all: readonly number[] | undefined;
    if (c.creditType === 0) entry = c.creditEntry;
    else if (c.creditType === 1) {
      const over = o.credit?.find((x) => x.encounter === e.id);
      const uncounted = `${e.name} (encounter ${e.id}) is credited by spell ${c.creditEntry}, not by a kill, so it has no boss entry and nothing on the route counts it.`;
      if (over) {
        entry = over.entry;
        all = over.all;
        if (all !== undefined) {
          if (!all.includes(over.entry)) fail(o, `the overrides key encounter ${e.id} by ${over.entry}, which is not one of its creatures`);
          if (e === segment.at(-1)) fail(o, `its last encounter, ${e.name} (${e.id}), is several creatures: a kill end is one creature's`);
          // Each death is read off the kill records, which skip rank-0 victims.
          for (const x of all) if (!((s.creatureRank(x) ?? 0) > 0)) fail(o, `${e.name} (${e.id}) counts creature ${x}, rank ${s.creatureRank(x)}: kill records skip rank 0, so its death is never seen`);
          spellFlags.push(uncounted);
        }
      } else if (e === segment.at(-1)) fail(o, `its last encounter, ${e.name} (${e.id}), is credited by spell ${c.creditEntry}: name the creature whose kill ends it in the overrides`);
      else {
        bySpell.push(uncounted);
        spellFlags.push(uncounted);
      }
    } else fail(o, `encounter ${e.id} has credit type ${c.creditType}`);
    if (entry === null) continue;
    const members = all ?? [entry];
    if (bosses.some((b) => [b.entry, ...(b.all ?? []).map((m) => m.entry)].some((x) => members.includes(x)))) fail(o, `creature ${members.join(", ")} credits two encounters`);
    bosses.push(all === undefined ? { entry, name: creature(entry) } : { entry, name: e.name, all: all.map((x) => ({ entry: x, name: creature(x) })) });
    if (e === segment.at(-1)) end = entry;
  }
  for (const x of o.extra ?? []) {
    const at = bosses.findIndex((b) => b.entry === x.before);
    if (at < 0) fail(o, `extra boss ${x.entry} goes before ${x.before}, which is not on the list`);
    if (bosses.some((b) => b.entry === x.entry)) fail(o, `extra boss ${x.entry} is already on the list`);
    bosses.splice(at, 0, { entry: x.entry, name: creature(x.entry), optional: true });
  }
  for (const x of o.optional ?? []) {
    const b = bosses.find((y) => y.entry === x.entry) ?? fail(o, `optional boss ${x.entry} is not on the list`);
    b.optional = true;
  }
  if (end === null) fail(o, "no end");
  const route = bosses.filter((b) => b.optional !== true);
  if (route.at(-1)?.entry !== end) fail(o, `the route ends on ${route.at(-1)?.entry}, not the last encounter's ${end}`);
  const endName = bosses.find((b) => b.entry === end)!.name;
  // A kill end is read off kill records, which skip rank-0 victims.
  if (!((s.creatureRank(end!) ?? 0) > 0)) fail(o, `the end, ${endName} (${end}), is rank ${s.creatureRank(end!)}: kill records skip rank 0, so its kill could never end a run`);

  // The door: the outdoor trigger areatrigger_teleport sends to the map; of several, the one the overrides name or the finder's.
  const tp = new Map(s.teleports.map((t) => [t.id, t]));
  const doors = s.triggers.filter((t) => t.map !== o.map && tp.get(t.id)?.map === o.map).sort((a, b) => a.id - b.id);
  if (doors.length === 0) fail(o, "no areatrigger outside is sent to the map by areatrigger_teleport");
  let door: TriggerRow;
  let byFinder = false;
  if (o.entrance) door = doors.find((d) => d.id === o.entrance!.trigger) ?? fail(o, `the overrides name entrance ${o.entrance.trigger}, but the doors are ${doors.map((d) => d.id).join(", ")}`);
  else if (doors.length > 1) {
    const finder = s.lfgEntrances.find((l) => l.id === lfgId);
    const landing = finder ? doors.filter((d) => dist3(tp.get(d.id)!, finder) <= FINDER_NEAR) : [];
    if (landing.length !== 1) {
      const why = !finder ? `lfg_dungeon_template has no landing for LFGDungeons ${lfgId}` : landing.length ? `${landing.map((d) => d.id).join(" and ")} all land where the finder puts LFGDungeons ${lfgId}'s group` : `none lands where the finder puts LFGDungeons ${lfgId}'s group`;
      fail(o, `${doors.length} triggers lead in (${doors.map((d) => `${d.id} on map ${d.map}`).join(", ")}): name one in the overrides (${why})`);
    }
    door = landing[0]!;
    byFinder = true;
  } else door = doors[0]!;
  const doorVolume = volumeOf(door) ?? fail(o, `trigger ${door.id} has neither a radius nor a box`);
  const inside = tp.get(door.id)!;

  // The way out: the trigger on the map sending back to the door's map, nearest where the door lands a party; or the one the overrides name.
  const exits = s.triggers
    .filter((t) => t.map === o.map && tp.get(t.id)?.map === door.map)
    .map((t) => ({ t, d: dist3(t, inside) }))
    .sort((a, b) => a.d - b.d || a.t.id - b.t.id);
  if (exits.length === 0) fail(o, `no trigger on map ${o.map} is sent back to map ${door.map}`);
  let exit = exits[0]!;
  let anchor: Point;
  if (o.anchor) {
    exit = exits.find((x) => x.t.id === o.anchor!.exit) ?? fail(o, `the overrides name way out ${o.anchor.exit}, but the triggers out are ${exits.map((x) => x.t.id).join(", ")}`);
    anchor = { x: o.anchor.x, y: o.anchor.y, z: o.anchor.z };
  } else {
    if (exit.d > 50) fail(o, `the nearest way out (trigger ${exit.t.id}) is ${exit.d.toFixed(0)}y from where the door lands a party`);
    const anchorRow = tp.get(exit.t.id)!;
    anchor = { x: anchorRow.x, y: anchorRow.y, z: anchorRow.z };
  }
  const out = dist2(anchor, door);
  const anchorMax = o.anchorMax?.yards ?? ANCHOR_MAX;
  if (out > anchorMax) fail(o, `${o.anchor ? "the overrides' anchor is" : `trigger ${exit.t.id} lands a party`} ${out.toFixed(0)}y from the door, past ${anchorMax}y`);

  // The difficulty a fresh leader's group gets, and what it asks at the door.
  const access = s.access.filter((a) => a.map === o.map && a.difficulty === 0);
  if (access.length !== 1) fail(o, `${access.length} dungeon_access_template rows for difficulty 0`);
  const acc = access[0]!;
  const reqs = s.accessReqs.filter((r) => r.access === acc.id);
  if (reqs.length) fail(o, `dungeon_access_requirements gates its normal mode (${reqs.map((r) => `${["achievement", "quest", "item"][r.type] ?? `type ${r.type}`} ${r.id}`).join(", ")}), which staging does not meet`);

  // The level: Wrath's at the raid kit's; an older instance's by the rule, inside the finder's range for it.
  const lfg = s.lfg.find((l) => l.id === lfgId && l.difficulty === 0);
  let level: number;
  let levelNote = "";
  if (map.expansion === WRATH_EXPANSION) level = o.level?.level ?? GENERATED_LEVEL;
  else {
    const endLevel = s.creatureLevel(end!) ?? fail(o, `the end, ${endName} (${end}), has no creature_template level`);
    if (!lfg) fail(o, `LFGDungeons.dbc has no normal-mode dungeon ${lfgId}, which instance_encounters names for ${endName}`);
    const rule = stagingLevel(endLevel);
    if (o.level) level = o.level.level;
    else level = rule ?? fail(o, `no staging level (${STAGING_LEVELS.join(", ")}) is at most ${LEVEL_ABOVE_END} above ${endName}'s ${endLevel}`);
    if (!o.level && (level < lfg!.minLevel || level > lfg!.maxLevel)) fail(o, `the rule stages it at ${level}, outside LFGDungeons ${lfgId}'s ${lfg!.minLevel}-${lfg!.maxLevel}: name a level in the overrides`);
    levelNote = o.level
      ? `Staged at ${level}, by the overrides: ${o.level.why}.`
      : `Staged at ${level}: the highest staging level (${STAGING_LEVELS.join(", ")}) at most ${LEVEL_ABOVE_END} above ${endName}'s ${endLevel} (creature_template maxlevel), inside the finder's ${lfg!.minLevel}-${lfg!.maxLevel} for LFGDungeons ${lfgId}, ${lfg!.name}.`;
  }
  if (!STAGING_LEVELS.includes(level)) fail(o, `level ${level} is no staging level (${STAGING_LEVELS.join(", ")})`);
  if (kind === "raid" && level !== GENERATED_LEVEL) fail(o, `a raid is staged at ${GENERATED_LEVEL} only, on the raid kit`);
  if (acc.minLevel > level) fail(o, `its minimum level is ${acc.minLevel}, above the staged ${level}`);
  if (level === GENERATED_LEVEL) {
    if (acc.minAvgItemLevel > KIT_ITEM_LEVEL) fail(o, `its minimum average item level is ${acc.minAvgItemLevel}, past the kit's margin (${KIT_ITEM_LEVEL})`);
    if (acc.minAvgItemLevel > 0) flags.push(`The door asks a minimum average item level of ${acc.minAvgItemLevel} (dungeon_access_template ${acc.id}); the kit is 226-232.`);
  } else if (acc.minAvgItemLevel > 0) fail(o, `its minimum average item level is ${acc.minAvgItemLevel}; a levelling bracket's gear has none to show`);
  flags.push(...spellFlags);

  // The keys the leader carries: items, each with its reason.
  const keys = (o.keys ?? []).map((k) => ({ ...k, name: s.itemName(k.item) ?? fail(o, `key ${k.item} is not in item_template`) }));

  // The spots: on the navmesh floor the way out lands a party on (or the overrides' anchor),
  // reached from there over that floor, outside every trigger near them.
  const near = s.triggers
    .filter((t) => t.map === door.map && tp.has(t.id) && dist2(t, anchor) < 120)
    .flatMap((t) => {
      const v = volumeOf(t);
      return v ? [{ t, v }] : [];
    });
  // Where the navmesh graph is read (the generator; the tests' synthetic sources have none), a spot must be
  // one from which a member's one plain move of the door's centre enters (entry-check.ts). When the landing's
  // floor holds too few such spots (it is not joined to the floor under the door), the spots stand on the floor
  // under the door instead, round where that move ends.
  const meshAt = (x: number, y: number) => s.meshAt(door.map, x, y);
  const blocked = (p: Point) => near.find(({ v }) => insideTrigger(v, p, TRIGGER_MARGIN))?.t.id ?? null;
  const nav = s.navGraph?.(door.map) ?? null;
  // Where the module's drop guard is compiled (route-guard.ts), the move's route must also pass it, by a margin the
  // mesh's reading of the floor can be trusted to: a spot whose route the guard refuses never enters.
  const guard = nav ? s.routeGuard?.(door.map) : undefined;
  const enters = nav
    ? (p: Point) => {
        const v = judgeSpot(nav, doorVolume, p, doorVolume, guard);
        return v.ok && !v.steep;
      }
    : undefined;
  // Where the world's spawns are read (the generator), a spot must also stand clear of every creature that would
  // attack a member there while the party is staged (hostiles.ts), unless the overrides accept the door as it is.
  const threats = s.threats ? (p: Point) => s.threats!(door.map, level, STAGED_RACES, p) : undefined;
  const clear = threats && !o.hostiles ? (p: Point) => threats(p).length === 0 : undefined;
  // Where the overrides accept the door's hostiles, the spots are still the floor's farthest from them: least inside the
  // nearest one's reach first (its clearance less how near it comes), a spot clear of all of them before any.
  const rank = threats && o.hostiles ? (p: Point) => Math.min(Infinity, ...threats(p).map((t) => t.distance - t.clearance)) : undefined;
  // The graveyard a ghost that died where the door lands a party is sent to (corpse-run.ts): the approach below, and the
  // walk back after a wipe.
  const insideArea = s.areaAt(o.map, inside.x, inside.y);
  const ghostZone = insideArea !== null ? s.zoneOf(insideArea) : (map.areaTable ?? 0);
  const graveyard = s.graveyards && s.graveyardLinks ? ghostGraveyard(s.graveyardLinks, s.graveyards, insideArea, ghostZone, map.corpse ?? { map: -1, x: 0, y: 0 }) : null;
  // The approach (doors.ts): the navmesh runs through a doorway whatever its door's state, so the floor search alone stands
  // a member past a shut door, or in a room behind one off the way in. Where a shut door stands near the door, a spot's own
  // walk into the door crosses exactly the shut doors a player arriving meets that near it: those on the walk into the door
  // from the graveyard, or from the overrides' approach where that walk is not on the mesh.
  const shut = s.shutDoors?.(door.map);
  let side: ((p: Point) => boolean) | undefined;
  let gate: (Point & { door?: number }) | undefined;
  let approachNote = "";
  if (shut && !o.doors && shut.near(doorVolume, APPROACH_NEAR).length > 0) {
    const from = o.approach ?? (graveyard && graveyard.map === door.map ? graveyard : null);
    const fromText = o.approach ? `the overrides' approach ${fmt(o.approach)}` : graveyard ? `graveyard ${graveyard.id}` : "";
    const a = from
      ? approachOf(shut, from, doorVolume)
      : !graveyard
        ? `graveyard_zone links no graveyard to zone ${ghostZone}`
        : `its graveyard, ${graveyard.id}, is on map ${graveyard.map}`;
    if (typeof a === "string") fail(o, `a shut door stands within ${APPROACH_NEAR}y of the door, and ${from ? `from ${fromText}, ${a}` : a}: name an approach in the overrides`);
    if (a && typeof a !== "string") {
      ({ gate, side } = a);
      approachNote = ` The staging spots stand on the approach's side of every shut door within ${APPROACH_NEAR}y of the entrance, ${DOOR_CLEARANCE}y or more from one (infra/dungeons/doors.ts): the walk to each from ${o.approach ? `${fmt(o.approach)}, named by the overrides (${o.approach.why}),` : `graveyard ${graveyard!.id}`} crosses none of them${a.onWay.length ? `, and the walk on into the entrance crosses ${list(a.onWay.map(String))}` : ""}.`;
    }
  }
  // Other portals (portals.ts): where several instance triggers stand close together (the Scarlet Monastery's wings in
  // one hall), a member's walk into this one can pass through another's, and the module fires the first volume the walk
  // stands in. A spot stands only where its walk in (the module's route for a plain move of the centre and of the
  // centre rounded, where the guard is compiled; else the straight line) keeps PORTAL_MARGIN from every other portal,
  // unless the overrides accept the door as it is.
  const otherWays = otherPortals(s.triggers, s.teleports, door);
  const walk = moduleWalk(nav, guard);
  const crossedBy = new Set<number>();
  const apart =
    otherWays.length && !o.portals
      ? (p: Point) => {
          const c = crossedPortal(p, doorVolume, otherWays, walk);
          if (c) crossedBy.add(c.trigger);
          return c === null;
        }
      : undefined;
  const reach = ("radius" in doorVolume ? doorVolume.radius : Math.hypot(doorVolume.box.length, doorVolume.box.width) / 2) + TRIGGER_MARGIN + SEARCH_RADIUS;
  const turnedAway = { count: 0 };
  const wrongSide = { count: 0 };
  const crossing = { count: 0 };
  type Placed = { spots: Point[]; at: Point; moved: string | null; gated?: string };
  // The landing's floor, else the floor under the door, each searched `widen` yards further than the first try; else,
  // where shut doors turned spots away there, the floor round the approach's gate, before the first door it meets.
  const attempt = (withClear: boolean, widen: number): Placed => {
    try {
      return attemptNear(withClear, widen);
    } catch (e) {
      if (!gate || !wrongSide.count || !(e instanceof DeriveError)) throw e;
      try {
        const spots = placeSpots(o, meshAt, gate, members, blocked, { enters, clear: withClear ? clear : undefined, side, apart, rank, turnedAway, wrongSide, crossing, ...(widen ? { radius: SEARCH_RADIUS + widen } : {}), what: "the approach's gate" });
        return { spots, at: gate, moved: null, gated: e.message.replace(/^[^:]*: /, "") };
      } catch (g) {
        if (!(g instanceof DeriveError)) throw g;
        throw new DeriveError(`${o.id} (map ${o.map}): ${e.message.replace(/^[^:]*: /, "")}; and ${g.message.replace(/^[^:]*: /, "")}`);
      }
    }
  };
  const attemptNear = (withClear: boolean, widen: number): Placed => {
    const c = withClear ? clear : undefined;
    try {
      return { spots: placeSpots(o, meshAt, anchor, members, blocked, { enters, clear: c, side, apart, rank, turnedAway, wrongSide, crossing, ...(widen ? { radius: SEARCH_RADIUS + widen } : {}) }), at: anchor, moved: null };
    } catch (caught) {
      if (!enters || !(caught instanceof DeriveError)) throw caught;
      // Why the landing's floor holds too few: the clearance's, only when the floor holds enough without it.
      let e: DeriveError = caught;
      if (c) {
        try {
          placeSpots(o, meshAt, anchor, members, blocked, { enters, side, apart, ...(widen ? { radius: SEARCH_RADIUS + widen } : {}) });
        } catch (plain) {
          if (!(plain instanceof DeriveError)) throw plain;
          e = plain;
        }
      }
      const floor = doorFloor(nav!, doorVolume);
      try {
        if (!floor) throw new DeriveError(`a plain move of trigger ${door.id}'s centre reaches no polygon within 7y of it`);
        const spots = placeSpots(o, meshAt, floor, members, blocked, { enters, clear: c, side, apart, rank, turnedAway, wrongSide, crossing, radius: reach + widen, what: `the floor under trigger ${door.id}` });
        return { spots, at: floor, moved: e.message.replace(/^[^:]*: /, "") };
      } catch (f) {
        if (!(f instanceof DeriveError)) throw f;
        throw new DeriveError(`${o.id} (map ${o.map}): ${e.message.replace(/^[^:]*: /, "")}; and ${f.message.replace(/^[^:]*: /, "")}`);
      }
    }
  };
  let spots: Point[];
  let spotsAt = anchor;
  let moved: string | null = null;
  let unvouched: string | null = null;
  let hostile: string | null = null;
  let widened = 0;
  let gated: string | undefined;
  let placed: Placed | null = null;
  let why = "";
  // What a search turned away before the one that placed the spots: why it widened.
  let widenedFor = { creatures: false, doors: false, portals: false };
  for (const widen of clear || side || apart ? [0, ...HOSTILE_WIDEN] : [0]) {
    try {
      placed = attempt(true, widen);
      widened = widen;
      break;
    } catch (e) {
      if (!(e instanceof DeriveError)) throw e;
      why = e.message;
      widenedFor = { creatures: turnedAway.count > 0, doors: wrongSide.count > 0, portals: crossing.count > 0 };
      // Widen only past spots the hostile clearance, a shut door or another portal turned away; a door no spot enters
      // stays the entry check's.
      if (!turnedAway.count && !wrongSide.count && !crossing.count) break;
    }
  }
  if (placed) {
    ({ spots, at: spotsAt, moved, gated } = placed);
  } else if (clear && turnedAway.count) {
    // No floor within reach holds spots clear of the hostiles: stand them where they would stand without the
    // clearance, and the generator's hostile check names the scenario.
    try {
      ({ spots, at: spotsAt, moved, gated } = attempt(false, 0));
      hostile = `no floor within ${SEARCH_RADIUS + HOSTILE_WIDEN.at(-1)!}y of the landing or the door holds ${members} spots clear of the creatures that would attack a member there (${why.replace(/^[^:]*: /, "")})`;
    } catch (e) {
      if (!(e instanceof DeriveError)) throw e;
      // A shut door or another portal is never passed over: the spots stand on the approach's side, their walks in
      // clear of other portals, whatever else they miss.
      spots = placeSpots(o, meshAt, anchor, members, blocked, { side, apart });
      unvouched = e.message.replace(/^[^:]*: /, "");
    }
  } else if (enters) {
    // No floor holds spots a plain move enters from: the door's own geometry, which no spot mends. The spots stand
    // where they would without the check, and the generator's entry check names the entry.
    spots = placeSpots(o, meshAt, anchor, members, blocked, { side, apart });
    unvouched = why.replace(/^[^:]*: /, "");
  } else throw new DeriveError(why);
  const widenWhy = [
    ...(widenedFor.creatures ? ["to stand clear of the creatures that would attack a member staged nearer (infra/dungeons/hostiles.ts)"] : []),
    ...(widenedFor.doors ? ["to stand on the approach's side of every shut door"] : []),
    ...(widenedFor.portals ? ["to stand where a member's walk into the entrance passes no other portal"] : []),
  ];
  const clearNote = widened ? ` The staging spots are searched up to ${widened}y further out than the first try, ${widenWhy.join(" and ")}.` : "";
  // Spots round the gate can stand a walk from the portal, past what the objective calls a few yards: the overrides name how far.
  const farthest = Math.max(...spots.map((p) => dist3(p, doorVolume)));
  const farthest2 = Math.max(...spots.map((p) => dist2(p, doorVolume)));
  if (gated && farthest2 > anchorMax) fail(o, `the spots stand round the approach's gate ${fmt(gate!)}, up to ${farthest2.toFixed(0)}y from the entrance across the floor, past ${anchorMax}y: name a farther limit in the overrides (anchorMax)`);
  if (gated && farthest > FEW_YARDS && !o.distance)
    fail(o, `the spots stand round the approach's gate ${fmt(gate!)}, up to ${farthest.toFixed(0)}y from the entrance trigger's centre, past the ${FEW_YARDS}y the objective calls a few yards, because ${gated}: name the distance the objective words in the overrides`);
  const portalNote = crossing.count
    ? ` The staging spots stand where a member's walk into the entrance, the module's route for a plain move of its centre and of the centre rounded, passes within ${PORTAL_MARGIN}y of no other portal before it enters (infra/dungeons/portals.ts): the walk in from floor nearer the landing passes ${list([...crossedBy].sort((a, b) => a - b).map((id) => `trigger ${id}`))}, which ${crossedBy.size > 1 ? "lead" : "leads"} elsewhere.`
    : "";
  const gateText = gate?.door !== undefined ? `before shut door ${gate.door}` : "before the entrance";
  // The walk back after a wipe (corpse-run.ts): from the graveyard to the door. Noted on the registry entry only when it
  // does not path; never a failure.
  let corpse: Derived["corpse"];
  let corpseNote = "";
  if (nav && s.graveyards && s.graveyardLinks) {
    const g = graveyard;
    if (!g) corpse = `graveyard_zone links no graveyard to zone ${ghostZone}`;
    else if (g.map !== door.map) corpse = `its graveyard, ${g.id}, is on map ${g.map}, the door on ${door.map}`;
    else {
      const run = corpseRun(nav, g, doorVolume);
      // The area the core reads at the death (`GetAreaId`): the grid's under where the door lands a party, else the map's own.
      const deathArea = insideArea ?? map.areaTable ?? 0;
      const who: Returner = ((s.areaFlags?.(deathArea) ?? 0) & AREA_FLAG_NEED_FLY) !== 0 ? { alive: true, area: deathArea, flies: kitFlies(level, door.map) } : { alive: false };
      corpse = { graveyard: g, run, who };
      if (run.verdict !== "reachable") corpseNote = ` ${describeCorpseRun(g, door, run, who)}`;
    }
  }
  const area = s.areaAt(door.map, spotsAt.x, spotsAt.y) ?? fail(o, `no area in the terrain grid at ${fmt(spotsAt)} on map ${door.map}`);
  const zone = s.zoneOf(area);
  const positions: Position[] = spots.map((p) => ({ map: door.map, zone, ...p, o: facing(p, door) }));

  const homebind = homebinds[door.map] ?? fail(o, `no homebind for a door on map ${door.map} (overrides.ts HOMEBINDS)`);
  const teles = s.tele.filter((t) => t.name.toLowerCase() === homebind.tele.toLowerCase());
  if (teles.length !== 1) fail(o, `${teles.length} game_tele rows are named ${homebind.tele}`);
  const tele = teles[0]!;
  const bindArea = homebind.area ?? s.areaAt(tele.map, tele.x, tele.y) ?? fail(o, `no area in the terrain grid at the game_tele point ${tele.name}`);

  const volumeText = "radius" in doorVolume ? `a sphere of radius ${doorVolume.radius}` : `a box ${doorVolume.box.length} by ${doorVolume.box.width} by ${doorVolume.box.height} at orientation ${doorVolume.box.yaw}`;
  const others = doors.filter((d) => d.id !== door.id).map((d) => d.id);
  const entrance: Dungeon["entrance"] =
    "radius" in doorVolume
      ? { trigger: door.id, map: door.map, x: door.x, y: door.y, z: door.z, radius: doorVolume.radius }
      : { trigger: door.id, map: door.map, x: door.x, y: door.y, z: door.z, box: { length: door.length, width: door.width, height: door.height, orientation: door.orientation } };

  const spellNote = bySpell.length ? ` ${bySpell.join(" ")}` : "";
  const keyNote = keys.length ? `The leader carries ${list(keys.map((k) => `the ${k.name} (${k.item})`))}, stored by the party stager: ${keys.map((k) => k.why).join("; ")}.` : "";
  const overrideNotes = [
    ...(o.entrance ? [`Of the triggers that lead in, ${door.id} is used: ${o.entrance.why}.`] : []),
    ...(byFinder ? [`Of the triggers that lead in, ${door.id} is the one that lands a party where lfg_dungeon_template puts the finder's group for LFGDungeons ${lfgId}.`] : []),
    ...(o.party ? [`MapDifficulty.dbc's normal mode holds ${capacity}; a party of five is staged: ${o.party}.`] : []),
    ...(levelNote ? [levelNote] : []),
    ...(keyNote ? [keyNote] : []),
    ...(o.credit ?? []).map((c) => c.why),
    ...(o.skip ?? []).map((k) => `Encounter ${k.encounter} is left off: ${k.why}.`),
    ...(o.extra?.length ? [`Optional and no encounter of their own: ${o.extra.map((x) => `${x.entry}`).join(", ")} (${o.extra.map((x) => x.why).join("; ")}).`] : []),
    ...(o.optional ?? []).map((x) => `${x.entry} is optional: ${x.why}.`),
    ...(o.notes ?? []),
    ...(o.doors ? [`The staging spots are placed without the approach's side of the shut doors near the entrance, by the overrides: ${o.doors}.`] : []),
    ...(o.portals ? [`The staging spots are placed without holding a member's walk into the entrance clear of the other portals near it, by the overrides: ${o.portals}.`] : []),
    ...(o.hostiles ? [`The staging spots may stand within reach of creatures that would attack a staged member (infra/dungeons/hostiles.ts), by the overrides: ${o.hostiles}; of the floor searched, they are the spots least inside that reach.`] : []),
  ];
  const wayOut = gated
    ? `the way out is areatrigger ${exit.t.id}, ${exit.d.toFixed(0)}y from where the entrance lands a party, which brings it out at ${fmt(anchor)}, ${out.toFixed(0)}y from the entrance; the staging spots stand instead round ${fmt(spotsAt)}, on the walk in ${GATE_BACK}y or more ${gateText}, ${dist2(spotsAt, door).toFixed(0)}y from the entrance, because the floor where the way out lands and under the entrance holds too few spots on the approach's side of the shut doors there. `
    : o.anchor
    ? `the way out is areatrigger ${exit.t.id}, ${exit.d.toFixed(0)}y from where the entrance lands a party, named by the overrides: ${o.anchor.why}; the staging spots stand round ${fmt(anchor)} on map ${door.map}, ${out.toFixed(0)}y from the entrance. `
    : moved
      ? `the way out is areatrigger ${exit.t.id}, ${exit.d.toFixed(0)}y from where the entrance lands a party, which brings it out at ${fmt(anchor)}, ${out.toFixed(0)}y from the entrance; the staging spots stand instead on the floor under the entrance, round ${fmt(spotsAt)}, because ${moved}. `
      : `the way out is areatrigger ${exit.t.id}, ${exit.d.toFixed(0)}y from where the entrance lands a party, which brings it out at ${fmt(anchor)}, ${out.toFixed(0)}y from the entrance and the anchor of the staging spots. `;
  const bossText =
    o.lfg !== undefined
      ? `The bosses are DungeonEncounter.dbc's difficulty-0 encounters on map ${o.map} in its order (OrderIndex read signed) ${previous ? `after ${previous.name} (encounter ${previous.id}), the last of LFGDungeons ${lastOf(previous)}, ` : ""}up to the one instance_encounters names the last of LFGDungeons ${o.lfg}${lfg ? ` (${lfg.name})` : ""}, ${endName} (${end}), each resolved through instance_encounters to the creature_template entry it credits.`
      : `The bosses are DungeonEncounter.dbc's difficulty-0 encounters on map ${o.map} in its order (OrderIndex read signed), each resolved through instance_encounters to the creature_template entry it credits; instance_encounters names ${endName} (${end}) the instance's last encounter.`;
  const note =
    `Generated by infra/dungeons/generate.ts from the pinned core (base world SQL with its updates) and the client's DBC; regenerate rather than edit. ` +
    `The entrance is areatrigger ${door.id} on map ${door.map}, ${volumeText}, which areatrigger_teleport ${door.id} sends to map ${o.map}${others.length ? ` (the other ${others.length === 1 ? "trigger" : "triggers"} into it: ${others.join(", ")})` : ""}; ` +
    wayOut +
    `Map ${o.map} is a ${kind} (Map.dbc instance type ${map.instanceType}); dungeon_access_template ${acc.id} is its ${size}-player normal mode, minimum level ${acc.minLevel}${acc.minAvgItemLevel ? `, minimum average item level ${acc.minAvgItemLevel}` : ""}, with no achievement, quest or item requirement (dungeon_access_requirements has none for it)${kind === "raid" ? ", and the core refuses a player outside a raid group at the door" : ""}. ` +
    bossText +
    spellNote +
    (overrideNotes.length ? ` ${overrideNotes.join(" ")}` : "") +
    approachNote +
    portalNote +
    clearNote +
    corpseNote;

  const dungeon = {
    id: o.id,
    name,
    kind,
    size: size as 5 | 10,
    map: o.map,
    entrance,
    exit: { trigger: exit.t.id, x: exit.t.x, y: exit.t.y, z: exit.t.z },
    level,
    staged: o.staged,
    bosses,
    end: end!,
    note,
  } as Dungeon;

  const kit = level === GENERATED_LEVEL ? "infra/fixtures/raid-loadouts.ts" : isBracketLevel(level) ? "infra/fixtures/bracket-loadouts.ts" : "infra/fixtures/loadouts.ts";
  const where = gated
    ? `on the walk to ${name}'s entrance ${gateText}, ${dist2(spotsAt, door).toFixed(0)}y from its entrance trigger`
    : moved
    ? `on the floor under ${name}'s entrance trigger, outside it`
    : o.anchor
      ? `round the point the overrides name outside ${name}, ${out.toFixed(0)}y from its entrance trigger`
      : `where the way out of ${name} lands a party, ${out.toFixed(0)}y from its entrance trigger`;
  const scenario: Scenario = {
    description: `level ${level}, 1g, ${where} and facing it, homebind ${tele.name}, empty quest log${keys.length ? `, the leader carrying ${list(keys.map((k) => `the ${k.name}`))}` : ""} (a ${group} scenario generated by infra/dungeons/generate.ts: the ${members === 10 ? "ten" : "five"} members stand on the ${members === 10 ? "ten" : "five"} spots there at ${level}, ${kit}; a single character stands on the first)`,
    level,
    xp: 0,
    money: 10000,
    position: positions[0]!,
    partySpots: positions,
    homebind: { map: tele.map, zone: bindArea, x: tele.x, y: tele.y, z: tele.z },
    clearQuests: true,
    ...(keys.length ? { keys: keys.map((k) => k.item) } : {}),
  };

  const campaign = renderCampaign(group, {
    id: o.id,
    registry: o.id,
    staged: o.staged,
    dungeon: name,
    boss: endName,
    endEntry: end!,
    portal: door,
    place: o.place,
    from: o.from,
    ...(o.distance ? { distance: o.distance } : {}),
    level,
    flags: [...flags, ...(o.notes ?? [])],
    keys: keys.map((k) => k.name),
    ...(o.hours ? { hours: o.hours } : {}),
    ...(o.version ? { version: o.version } : {}),
  });

  return { dungeon, scenario, campaign, flags: [...flags, ...(o.notes ?? [])], ...(unvouched ? { unvouched } : {}), ...(hostile ? { hostile } : {}), ...(corpse ? { corpse } : {}) };
}

/** "a, b and c". */
function list(xs: readonly string[]): string {
  return xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`;
}
