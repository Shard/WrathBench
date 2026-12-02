/**
 * Which creatures outside a door would attack a staged party standing there,
 * and how far from them a staging spot must stand. A party is staged by
 * logging its members in at their spots and out again over a few minutes;
 * a member standing inside a hostile creature's aggro range is attacked
 * while nobody drives it, and a run handed a dead member starts with a ghost
 * (Gnomeregan's, Razorfen Kraul's and the Scarlet Monastery's first spots
 * stood 16 to 26 yards from such creatures, and lost two to five members
 * each while staging).
 *
 * Hostility is the core's own (`Unit::GetFactionReactionTo`): a creature
 * whose faction carries reputation is hostile to a member whose race starts
 * at Hostile or below with that faction (Faction.dbc's base standing);
 * otherwise its faction template's enemies, friends and hostile mask decide
 * (`FactionTemplateEntry::IsHostileTo`). A civilian, or one immune to players
 * or not selectable, never starts a fight. The range is the core's
 * (`Creature::GetAggroRange`): its detection range, a yard more for each
 * level it has over the member and a yard less for each it has under, at
 * most 45 and at least 5. A creature that wanders may stand its wander
 * distance nearer, and one that patrols anywhere on its path.
 */

import type { Point } from "./geometry";

/** The core's `MAX_AGGRO_RADIUS`. */
export const MAX_AGGRO = 45;
/** The core's least aggro radius for a creature that is no pet. */
export const MIN_AGGRO = 5;
/**
 * Room past a creature's aggro range a spot keeps: the 3D distance the
 * core measures from the creature's own position, which a respawn or a leash
 * moves by a few yards, and a member that stands a yard off its spot.
 */
export const HOSTILE_MARGIN = 5;

/** `CREATURE_FLAG_EXTRA_CIVILIAN`: never aggroes. */
const CIVILIAN = 0x2;
/** `UNIT_FLAG_NON_ATTACKABLE | UNIT_FLAG_IMMUNE_TO_PC | UNIT_FLAG_NOT_SELECTABLE`. */
const PEACEFUL_UNIT_FLAGS = 0x2 | 0x100 | 0x2000000;

/** A FactionTemplate.dbc record. */
export type FactionTemplate = { id: number; faction: number; ourMask: number; hostileMask: number; enemies: readonly number[]; friends: readonly number[] };
/** A Faction.dbc record: whether it carries reputation, and its base standing by race. */
export type Faction = { id: number; repIndex: number; raceMasks: readonly number[]; classMasks: readonly number[]; values: readonly number[] };

/** What hostility needs of the client's DBC. */
export type FactionData = {
  template(id: number): FactionTemplate | undefined;
  faction(id: number): Faction | undefined;
  /** ChrRaces.dbc's faction template for a race. */
  raceTemplate(race: number): number | undefined;
};

/** A creature spawn as the check reads it: where it stands and may move, and what of its template decides whether and how far it aggroes. */
export type Spawn = {
  guid: number;
  entry: number;
  name: string;
  map: number;
  at: Point;
  /** The points of its waypoint path, when it patrols one. */
  path: readonly Point[];
  wander: number;
  level: number;
  detection: number;
  faction: number;
  unitFlags: number;
  flagsExtra: number;
};

/** `ReputationMgr::GetBaseReputation` for a race, any class. */
function baseStanding(f: Faction, race: number): number {
  const bit = 1 << (race - 1);
  for (let i = 0; i < 4; i++) {
    if ((f.raceMasks[i]! & bit) !== 0 || (f.raceMasks[i] === 0 && f.classMasks[i] !== 0)) return f.values[i]!;
  }
  return 0;
}

/** Whether a creature of faction template `creature` is hostile to a fresh member of `race`. */
export function hostileTo(data: FactionData, creature: number, race: number): boolean {
  const self = data.template(creature);
  const playerId = data.raceTemplate(race);
  const player = playerId === undefined ? undefined : data.template(playerId);
  if (!self || !player) return false;
  const faction = data.faction(self.faction);
  // Hostile is -6000 to -3001 and Hated below it (ReputationMgr::ReputationToRank).
  if (faction && faction.repIndex >= 0) return baseStanding(faction, race) <= -3001;
  if (player.faction) {
    if (self.enemies.includes(player.faction)) return true;
    if (self.friends.includes(player.faction)) return false;
  }
  return (self.hostileMask & player.ourMask) !== 0;
}

/** Whether a creature starts a fight at all (not a civilian, not immune to players or unselectable). */
export function aggressive(s: Pick<Spawn, "unitFlags" | "flagsExtra" | "detection">): boolean {
  return (s.flagsExtra & CIVILIAN) === 0 && (s.unitFlags & PEACEFUL_UNIT_FLAGS) === 0 && s.detection >= 1;
}

/** `Creature::GetAggroRange` against a member of `level`, with no auras. */
export function aggroRange(detection: number, creatureLevel: number, level: number): number {
  const diff = Math.max(level - creatureLevel, -25);
  return Math.min(MAX_AGGRO, Math.max(MIN_AGGRO, detection - diff));
}

/** How far from a spawn's own position a member of `level` must stand: its aggro range, its wander, and the margin. */
export function clearanceOf(s: Spawn, level: number): number {
  return aggroRange(s.detection, s.level, level) + s.wander + HOSTILE_MARGIN;
}

/** A spot within a hostile's reach: the creature, how near it comes, and the clearance it asks. */
export type Threat = { spawn: Spawn; distance: number; clearance: number };

const dist3 = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/**
 * The spawns that would attack a member of `level` standing at `p`, nearest
 * past its clearance first; empty when the spot is clear. `spawns` are the
 * map's hostile, aggressive ones (`hostileSpawns`).
 */
export function threatsAt(spawns: readonly Spawn[], p: Point, level: number): Threat[] {
  const out: Threat[] = [];
  for (const s of spawns) {
    const clearance = clearanceOf(s, level);
    if (s.path.length === 0 && (Math.abs(s.at.x - p.x) >= clearance || Math.abs(s.at.y - p.y) >= clearance)) continue;
    const distance = Math.min(dist3(s.at, p), ...s.path.map((q) => dist3(q, p)));
    if (distance < clearance) out.push({ spawn: s, distance, clearance });
  }
  return out.sort((a, b) => a.distance - a.clearance - (b.distance - b.clearance));
}

/** Of a map's spawns, those that would attack a member of any of `races`. */
export function hostileSpawns(spawns: readonly Spawn[], data: FactionData, races: readonly number[]): Spawn[] {
  return spawns.filter((s) => aggressive(s) && races.some((r) => hostileTo(data, s.faction, r)));
}

const r1 = (n: number) => Math.round(n * 10) / 10;

/** One line for a threat: "Scarlet Disciple (4291, level 33) 21.0y off, inside its 28.0y". */
export function describeThreat(t: Threat): string {
  return `${t.spawn.name} (${t.spawn.entry}, level ${t.spawn.level}${t.spawn.path.length ? ", patrolling" : t.spawn.wander ? `, wandering ${r1(t.spawn.wander)}y` : ""}) ${r1(t.distance)}y off, inside its ${r1(t.clearance)}y`;
}
