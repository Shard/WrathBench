/**
 * Shut doors on the server's navmesh, judged offline. The mmaps are built
 * without game objects, so the mesh routes through a doorway whatever its
 * door's state, and the generator's checks (`entry-check.ts`,
 * `corpse-run.ts`) treat the mesh's links as walkable. A walk that crosses a
 * door the server holds shut is one no client makes; the module's walk is
 * meant to stop short of one (`path_incomplete`). This says, from data only,
 * which shut doors stand across a route a party has to take, and how each
 * opens.
 *
 * A door here is what the core gives a collision model and holds solid: a
 * `GAMEOBJECT_TYPE_DOOR` (0) spawn in `GO_STATE_READY` (1; collision follows
 * the state alone, `GameObject::EnableCollision`), spawned (`spawntimesecs`
 * not negative) in the normal difficulty and the normal phase, with no
 * `disables` row of `DISABLE_TYPE_GO_LOS` (7), whose display is in the
 * vmaps' model list (`GameObjectModels.dtree`) with bounds and a `.vmo`.
 * Its footprint is the model's bounds as `GameObjectModel::initialize` turns
 * them: scaled by the template's `size`, rotated about z by the spawn's
 * orientation, moved to its position. A door is a slab, so it is cut as the
 * line along the bounds' long horizontal axis, from the bottom of its bounds
 * to the top; a body is the line half a body's height over the floor, as the
 * module's walk tests it.
 *
 * The line splits each polygon it crosses from side to side into its two
 * sides (several lines, into the cells their sides make): a polygon's
 * neighbour joins the cell of the shared edge it meets, and passing between
 * a polygon's cells crosses the doors between them. A line that ends inside
 * a polygon leaves a way round its end there. Every crossing is kept, at a
 * cost by how the door opens (a key above a script above a button above a
 * hand), and the cheapest route to a point is searched by that cost first
 * and length after: the doors on it are the ones no route avoids at less
 * cost, in the order they are met. As in `corpse-run.ts`, the search follows
 * the mesh's links between polygons, so a route found is a floor, never a
 * proof.
 *
 * How a door opens is read from data and nothing else: its lock (Lock.dbc:
 * a key item, or lockpicking to a skill), its flags, and the `smart_scripts`
 * rows that open it (a button's, a creature's). A door the client cannot
 * click and no lock opens is opened by its instance's script or an event,
 * which this never reads. An instance script also sets the doors it
 * registers on load (a room door stands open until its encounter starts), so
 * a door shut in the spawn table may stand open in the world, and one open
 * there may be shut.
 */

import type { Wdbc } from "../../minimap/src/dbc";
import { insideTrigger, type Point, type TriggerVolume } from "./geometry";
import { closestOnPoly, polyHeight, type NavGraph, type NavPoly } from "./navgraph";

export const GO_TYPE_DOOR = 0;
export const GO_TYPE_BUTTON = 1;
/** `GO_STATE_READY`: a door shut, its collision on. */
export const GO_STATE_READY = 1;
/** `DISABLE_TYPE_GO_LOS`: a `disables` row that turns a game object's collision off. */
export const DISABLE_GO_LOS = 7;
const GO_FLAG_LOCKED = 0x2;
const GO_FLAG_INTERACT_COND = 0x4;
const GO_FLAG_NOT_SELECTABLE = 0x10;
/** Lock.dbc: a slot of type 1 names a key item, of type 2 a lock type, 1 being lockpicking. */
const LOCK_KEY_ITEM = 1;
const LOCK_KEY_SKILL = 2;
const LOCKTYPE_PICKLOCK = 1;
/** The module's walk tests a line half a body's height over the floor; a body is about two yards. */
export const BODY_LINE = 1;
/** A boss or a start farther than this from the mesh is not judged (the core's 7y reach, as `corpse-run.ts` uses it). */
const MESH_REACH = 7;

/** A game object spawn with its template's fields this reads. */
export type GoSpawn = {
  guid: number;
  entry: number;
  type: number;
  name: string;
  map: number;
  x: number;
  y: number;
  z: number;
  o: number;
  state: number;
  spawnMask: number;
  phaseMask: number;
  spawnSecs: number;
  displayId: number;
  size: number;
  /** `Data1`: a door's and a button's lock. */
  lockId: number;
  /** `gameobject_template_addon.flags`. */
  flags: number;
};

/** One model of `GameObjectModels.dtree`: its file under `vmaps/` (less `.vmo`) and its bounds in model space. */
export type ModelBounds = { name: string; isWmo: boolean; low: Point; high: Point };

/**
 * `GameObjectModels.dtree` as `LoadGameObjectModelList` reads it: an 8-byte
 * magic, then per model its display id (u32), whether it is a WMO (u8), its
 * name's length (u32) and name, and its bounds' low and high corners (three
 * floats each).
 */
export function parseModelList(data: Uint8Array): Map<number, ModelBounds> {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const magic = new TextDecoder().decode(data.subarray(0, 8));
  if (!magic.startsWith("VMAP_")) throw new Error(`not a game object model list (magic ${JSON.stringify(magic)})`);
  const out = new Map<number, ModelBounds>();
  const f = (o: number) => v.getFloat32(o, true);
  let o = 8;
  while (o + 9 <= data.byteLength) {
    const id = v.getUint32(o, true);
    const isWmo = v.getUint8(o + 4) !== 0;
    const len = v.getUint32(o + 5, true);
    if (o + 9 + len + 24 > data.byteLength) throw new Error(`model list truncated at offset ${o}`);
    const name = new TextDecoder().decode(data.subarray(o + 9, o + 9 + len));
    o += 9 + len;
    const low = { x: f(o), y: f(o + 4), z: f(o + 8) };
    const high = { x: f(o + 12), y: f(o + 16), z: f(o + 20) };
    o += 24;
    if ([low.x, low.y, low.z, high.x, high.y, high.z].some(Number.isNaN)) continue;
    out.set(id, { name, isWmo, low, high });
  }
  return out;
}

/** A Lock.dbc record: any one slot opens it. */
export type Lock = { id: number; keys: number[]; lockpick: number | null; other: { lockType: number; skill: number }[] };

/** Lock.dbc (`LockEntryfmt`: ID, Type[8] 1-8, Index[8] 9-16, Skill[8] 17-24, Action[8] 25-32). */
export function parseLocks(d: Wdbc): Map<number, Lock> {
  const out = new Map<number, Lock>();
  for (let r = 0; r < d.recordCount; r++) {
    const lock: Lock = { id: d.u32(r, 0), keys: [], lockpick: null, other: [] };
    for (let k = 0; k < 8; k++) {
      const type = d.u32(r, 1 + k);
      const index = d.u32(r, 9 + k);
      const skill = d.u32(r, 17 + k);
      if (type === LOCK_KEY_ITEM && index) lock.keys.push(index);
      else if (type === LOCK_KEY_SKILL && index === LOCKTYPE_PICKLOCK) lock.lockpick = lock.lockpick === null ? skill : Math.min(lock.lockpick, skill);
      else if (type === LOCK_KEY_SKILL) lock.other.push({ lockType: index, skill });
    }
    out.set(lock.id, lock);
  }
  return out;
}

/** How a door opens. `key`: a key item or lockpicking; `scripted`: no lock a player can work (a script or an event); `button`: a button's script; `hand`: a click. */
export type DoorHow = "key" | "scripted" | "button" | "hand";
export type DoorClass = { how: DoorHow; lockId: number; keys: number[]; lockpick: number | null; flags: number; openers: string[]; why: string };

/** What a `smart_scripts` row that opens a door names as its source: a game object (a button when its type is 1) or a creature. */
export type Opener = { source: "gameobject" | "creature" | "actionlist"; entry: number; button: boolean };

const hex = (n: number) => `0x${n.toString(16)}`;

/** How a door opens, from its lock, its flags and the scripts that open it. */
export function classifyDoor(s: Pick<GoSpawn, "lockId" | "flags">, lock: Lock | undefined, openers: readonly Opener[]): DoorClass {
  const names = [...new Set(openers.map((o) => `${o.button ? "button" : o.source} ${o.entry}`))];
  const base = { lockId: s.lockId, keys: lock?.keys ?? [], lockpick: lock?.lockpick ?? null, flags: s.flags, openers: names };
  const button = openers.some((o) => o.button);
  const scripted = (why: string): DoorClass => ({ ...base, how: button ? "button" : "scripted", why: button ? `${why}; a button's script opens it` : why });
  // Not selectable, or used only on a condition: no player opens it, whatever its lock.
  if (s.flags & (GO_FLAG_NOT_SELECTABLE | GO_FLAG_INTERACT_COND)) return scripted(`flags ${hex(s.flags)}: no player can use it`);
  // Locked: only a key or lockpicking works it (the keyed doors of the classic dungeons are all flagged so); unlocked, a slot that asks nothing is a click.
  const locked = (s.flags & GO_FLAG_LOCKED) !== 0;
  if (lock && !locked && lock.other.some((o) => o.skill === 0 && FREE_LOCK_TYPES.has(o.lockType))) return { ...base, how: "hand", why: `lock ${s.lockId} asks no key or skill` };
  // Lockpicking past the game's skill cap is no way in (the Steamvault's main chamber door asks 5000).
  const pick = lock?.lockpick !== null && lock?.lockpick !== undefined && lock.lockpick <= MAX_SKILL ? lock.lockpick : null;
  if (lock && (lock.keys.length || pick !== null)) {
    const ways = [...(lock.keys.length ? [`key ${lock.keys.join("/")}`] : []), ...(pick !== null ? [`lockpick ${pick}`] : [])];
    return { ...base, lockpick: pick, how: "key", why: `lock ${s.lockId}: ${ways.join(" or ")}` };
  }
  if (lock?.lockpick !== null && lock?.lockpick !== undefined) return scripted(`lock ${s.lockId}: lockpicking ${lock.lockpick}, past any player's skill`);
  if (locked) return scripted(`flags ${hex(s.flags)}: locked, and its lock ${s.lockId || "(none)"} takes no key or lockpicking`);
  if (s.lockId && !lock) return scripted(`lock ${s.lockId} is not in Lock.dbc`);
  if (lock) return scripted(`lock ${s.lockId} asks a skill or a spell other than lockpicking`);
  return { ...base, how: "hand", why: "no lock and no flag keeps a player from it: a click, unless its instance's script holds it" };
}

/** The highest a profession's skill goes in 3.3.5a. */
const MAX_SKILL = 450;

/** Lock types a slot of which, asking no skill, any player works with a click: open, treasure, quick open, tinkering, kneeling, attacking, slow open. */
const FREE_LOCK_TYPES = new Set([5, 6, 10, 12, 13, 14, 17]);

/** A door's slab as a line on the floor plan, and the heights its bounds span. */
export type Footprint = { a: { x: number; y: number }; b: { x: number; y: number }; zLow: number; zHigh: number; width: number; thickness: number };

/** A model's bounds turned as `GameObjectModel::initialize` turns them, cut to the line along their long horizontal axis. */
export function footprint(s: Pick<GoSpawn, "x" | "y" | "z" | "o" | "size">, m: ModelBounds): Footprint {
  const k = s.size || 1;
  const lo = { x: m.low.x * k, y: m.low.y * k, z: m.low.z * k };
  const hi = { x: m.high.x * k, y: m.high.y * k, z: m.high.z * k };
  const ex = hi.x - lo.x;
  const ey = hi.y - lo.y;
  const cx = (lo.x + hi.x) / 2;
  const cy = (lo.y + hi.y) / 2;
  const [p, q] = ex >= ey ? [{ x: lo.x, y: cy }, { x: hi.x, y: cy }] : [{ x: cx, y: lo.y }, { x: cx, y: hi.y }];
  const c = Math.cos(s.o);
  const n = Math.sin(s.o);
  const turn = (v: { x: number; y: number }) => ({ x: s.x + v.x * c - v.y * n, y: s.y + v.x * n + v.y * c });
  return { a: turn(p), b: turn(q), zLow: s.z + lo.z, zHigh: s.z + hi.z, width: Math.max(ex, ey), thickness: Math.min(ex, ey) };
}

/** A shut door with its footprint and how it opens. */
export type Door = { spawn: GoSpawn; foot: Footprint; cls: DoorClass };

/** Why a door spawn is not a shut, solid door; null when it is. */
export function notShut(s: GoSpawn, models: ReadonlyMap<number, ModelBounds>, disabled: ReadonlySet<number>, hasModelFile: (name: string) => boolean): string | null {
  if (s.type !== GO_TYPE_DOOR) return `type ${s.type}, not a door`;
  if (s.state !== GO_STATE_READY) return `spawned in state ${s.state}, open`;
  if (s.spawnSecs < 0) return "spawned despawned";
  if (!(s.spawnMask & 1)) return `spawn mask ${s.spawnMask} leaves out the normal mode`;
  if (!(s.phaseMask & 1)) return `phase mask ${s.phaseMask} leaves out the normal phase`;
  if (disabled.has(s.entry)) return "its collision is disabled (disables, type 7)";
  const m = models.get(s.displayId);
  if (!m) return `display ${s.displayId} has no collision model`;
  if (m.low.x === 0 && m.low.y === 0 && m.low.z === 0 && m.high.x === 0 && m.high.y === 0 && m.high.z === 0) return `display ${s.displayId}'s model has zero bounds`;
  if (!hasModelFile(m.name)) return `no ${m.name}.vmo`;
  return null;
}

/** How hard a crossing is, highest first: a route crosses fewer of a harder kind before it crosses any of an easier one. */
const TIER: Record<DoorHow, number> = { key: 0, scripted: 1, button: 2, hand: 3 };
const TIERS = 4;

type P2 = { x: number; y: number };
const cross2 = (o: P2, a: P2, b: P2) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

/** Whether a point is strictly inside a convex outline (2D). */
function strictlyInside(pts: readonly P2[], q: P2): boolean {
  let pos = false;
  let neg = false;
  for (let i = 0; i < pts.length; i++) {
    const c = cross2(pts[i]!, pts[(i + 1) % pts.length]!, q);
    if (c >= -1e-6) pos = true;
    if (c <= 1e-6) neg = true;
    if (Math.abs(c) <= 1e-6) return false;
  }
  return !(pos && neg);
}

/** The part of segment a-b over a convex outline, boundary included, as [t0, t1] along it (Cyrus-Beck); null when it misses. */
export function clipSegment(pts: readonly P2[], a: P2, b: P2): [number, number] | null {
  let area = 0;
  for (let i = 0; i < pts.length; i++) area += cross2({ x: 0, y: 0 }, pts[i]!, pts[(i + 1) % pts.length]!);
  const w = area >= 0 ? 1 : -1;
  const d = { x: b.x - a.x, y: b.y - a.y };
  let t0 = 0;
  let t1 = 1;
  for (let i = 0; i < pts.length; i++) {
    const e0 = pts[i]!;
    const e1 = pts[(i + 1) % pts.length]!;
    // The inward normal of a counter-clockwise outline is the edge's left.
    const n = { x: -(e1.y - e0.y) * w, y: (e1.x - e0.x) * w };
    const num = n.x * (a.x - e0.x) + n.y * (a.y - e0.y);
    const den = n.x * d.x + n.y * d.y;
    if (Math.abs(den) < 1e-12) {
      if (num < -1e-6) return null;
      continue;
    }
    const t = -num / den;
    if (den > 0) t0 = Math.max(t0, t);
    else t1 = Math.min(t1, t);
    if (t0 > t1 + 1e-9) return null;
  }
  return [t0, t1];
}

const centre = (p: NavPoly): Point => {
  const n = p.pts.length;
  return { x: p.pts.reduce((s, q) => s + q.x, 0) / n, y: p.pts.reduce((s, q) => s + q.y, 0) / n, z: p.pts.reduce((s, q) => s + q.z, 0) / n };
};
const dist3 = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/**
 * Whether a door's line splits a polygon: it crosses the polygon from side to side (both its ends off it), at a height
 * where a body's line over the floor there meets the door's bounds.
 */
export function cuts(p: NavPoly, f: Footprint): boolean {
  if (Math.max(f.a.x, f.b.x) < p.minX || Math.min(f.a.x, f.b.x) > p.maxX || Math.max(f.a.y, f.b.y) < p.minY || Math.min(f.a.y, f.b.y) > p.maxY) return false;
  if (p.maxZ + BODY_LINE < f.zLow || p.minZ + BODY_LINE > f.zHigh) return false;
  if (strictlyInside(p.pts, f.a) || strictlyInside(p.pts, f.b)) return false;
  const t = clipSegment(p.pts, f.a, f.b);
  if (!t) return false;
  const m = (t[0] + t[1]) / 2;
  const at = { x: f.a.x + (f.b.x - f.a.x) * m, y: f.a.y + (f.b.y - f.a.y) * m };
  const floor = polyHeight(p, at.x, at.y) ?? closestOnPoly(p, { ...at, z: p.minZ }).pt.z;
  return floor + BODY_LINE >= f.zLow && floor + BODY_LINE <= f.zHigh;
}

/** The pieces of boundary two neighbouring polygons share (2D): collinear edges that overlap. */
function shared(p: NavPoly, q: NavPoly): [P2, P2][] {
  const out: [P2, P2][] = [];
  for (let i = 0; i < p.pts.length; i++) {
    const a = p.pts[i]!;
    const b = p.pts[(i + 1) % p.pts.length]!;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 1e-6) continue;
    const u = { x: (b.x - a.x) / len, y: (b.y - a.y) / len };
    for (let j = 0; j < q.pts.length; j++) {
      const c = q.pts[j]!;
      const d = q.pts[(j + 1) % q.pts.length]!;
      const off = (r: P2) => Math.abs(u.x * (r.y - a.y) - u.y * (r.x - a.x));
      if (off(c) > 0.2 || off(d) > 0.2) continue;
      const tc = u.x * (c.x - a.x) + u.y * (c.y - a.y);
      const td = u.x * (d.x - a.x) + u.y * (d.y - a.y);
      const lo = Math.max(0, Math.min(tc, td));
      const hi = Math.min(len, Math.max(tc, td));
      if (hi - lo < 0.01) continue;
      out.push([
        { x: a.x + u.x * lo, y: a.y + u.y * lo },
        { x: a.x + u.x * hi, y: a.y + u.y * hi },
      ]);
    }
  }
  return out;
}

/** Which side of each door's line a point is on: a polygon's cell. */
const sideOf = (doors: readonly Door[], q: P2) => doors.map((d) => (cross2(d.foot.a, d.foot.b, q) >= 0 ? "+" : "-")).join("");

type Node = { poly: NavPoly; sig: string; key: string };
type Link = { to: Node; run: number; crossed: Door[] };

/** Cost: crossings by tier, then length. */
type Cost = number[];
const less = (a: Cost, b: Cost) => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
};

class Heap<T> {
  private readonly items: [Cost, T][] = [];
  get size(): number {
    return this.items.length;
  }
  push(c: Cost, v: T): void {
    const a = this.items;
    a.push([c, v]);
    let i = a.length - 1;
    while (i > 0) {
      const up = (i - 1) >> 1;
      if (!less(a[i]![0], a[up]![0])) break;
      [a[up], a[i]] = [a[i]!, a[up]!];
      i = up;
    }
  }
  pop(): [Cost, T] {
    const a = this.items;
    const top = a[0]!;
    const last = a.pop()!;
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && less(a[l]![0], a[m]![0])) m = l;
        if (r < a.length && less(a[r]![0], a[m]![0])) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i]!, a[m]!];
        i = m;
      }
    }
    return top;
  }
}

/** A door crossed on a route, and how far along the route it stands. */
export type Crossing = { door: Door; along: number };
export type DoorRoute =
  | { verdict: "path"; length: number; crossed: Crossing[]; points: (Point & { along: number })[] }
  | { verdict: "unreachable"; capped: boolean }
  | { verdict: "off-mesh"; which: "start" | "goal"; dist: number | null };

/** The most cells a search visits. */
export const SEARCH_MAX = 400_000;

const CELL = 32;
/** The keys of the grid cells a box covers. */
function cellsOver(x0: number, x1: number, y0: number, y1: number): string[] {
  const out: string[] = [];
  for (let i = Math.floor(x0 / CELL); i <= Math.floor(x1 / CELL); i++) for (let j = Math.floor(y0 / CELL); j <= Math.floor(y1 / CELL); j++) out.push(`${i},${j}`);
  return out;
}

/** A map's navmesh with its shut doors' lines cut into it. */
export class DoorGraph {
  private readonly cutCache = new Map<NavPoly, Door[]>();
  private readonly expanded = new Map<NavPoly, Map<string, Link[]>>();
  /** Cells a route starts or ends in, with the point there. */
  private readonly extraCells = new Map<NavPoly, Map<string, P2>>();

  /** The doors by the 32-yard cells their lines pass over. */
  private readonly grid = new Map<string, Door[]>();

  /** `within` keeps a search to the polygons it accepts (an outdoor route to its neighbourhood). */
  constructor(
    readonly nav: NavGraph,
    readonly doors: readonly Door[],
    private readonly within: (p: NavPoly) => boolean = () => true,
  ) {
    for (const d of doors) for (const k of cellsOver(Math.min(d.foot.a.x, d.foot.b.x), Math.max(d.foot.a.x, d.foot.b.x), Math.min(d.foot.a.y, d.foot.b.y), Math.max(d.foot.a.y, d.foot.b.y))) this.grid.set(k, [...(this.grid.get(k) ?? []), d]);
  }

  /** The doors whose lines split a polygon, in the order the doors were given. */
  cutsOf(p: NavPoly): Door[] {
    let c = this.cutCache.get(p);
    if (!c) {
      const near = new Set(cellsOver(p.minX, p.maxX, p.minY, p.maxY).flatMap((k) => this.grid.get(k) ?? []));
      c = this.doors.filter((d) => near.has(d) && cuts(p, d.foot));
      this.cutCache.set(p, c);
    }
    return c;
  }

  private node(poly: NavPoly, sig: string): Node {
    return { poly, sig, key: sig ? `${poly.id}|${sig}` : poly.id };
  }

  /** The cell of its polygon a point stands in. */
  private nodeAt(poly: NavPoly, q: P2): Node {
    const sig = sideOf(this.cutsOf(poly), q);
    if (sig) {
      if (!this.extraCells.has(poly)) this.extraCells.set(poly, new Map());
      this.extraCells.get(poly)!.set(sig, q);
      this.expanded.delete(poly);
    }
    return this.node(poly, sig);
  }

  /** A polygon's links, by cell: to its neighbours' cells across the edges they share, and between its own cells. */
  private expand(p: NavPoly): Map<string, Link[]> {
    const known = this.expanded.get(p);
    if (known) return known;
    const mine = this.cutsOf(p);
    const cp = centre(p);
    const out = new Map<string, Link[]>();
    // Each cell with a point in it, where a route enters it: the doors crossed between two cells are met nearest that first.
    const cells = new Map<string, P2>(this.extraCells.get(p) ?? []);
    const add = (sig: string, at: P2, l: Link) => {
      if (!cells.has(sig)) cells.set(sig, at);
      if (!out.has(sig)) out.set(sig, []);
      out.get(sig)!.push(l);
    };
    for (const q of this.nav.neighbours(p)) {
      if (!this.within(q)) continue;
      const theirs = this.cutsOf(q);
      const run = dist3(cp, centre(q));
      if (!mine.length && !theirs.length) {
        add("", cp, { to: this.node(q, ""), run, crossed: [] });
        continue;
      }
      // Sample the shared boundary between every door line's crossing of it: each sample is one cell to one cell.
      const pieces = shared(p, q);
      const samples: P2[] = [];
      if (!pieces.length) samples.push(closestOnPoly(p, centre(q)).pt);
      for (const [u, v] of pieces) {
        const ts = [0, 1];
        for (const d of [...mine, ...theirs]) {
          const cu = cross2(d.foot.a, d.foot.b, u);
          const cv = cross2(d.foot.a, d.foot.b, v);
          if (cu !== cv && cu * cv < 0) ts.push(cu / (cu - cv));
        }
        ts.sort((x, y) => x - y);
        for (let i = 0; i + 1 < ts.length; i++) {
          if (ts[i + 1]! - ts[i]! < 1e-6) continue;
          const t = (ts[i]! + ts[i + 1]!) / 2;
          samples.push({ x: u.x + (v.x - u.x) * t, y: u.y + (v.y - u.y) * t });
        }
      }
      const seen = new Set<string>();
      for (const s of samples) {
        const from = sideOf(mine, s);
        const to = sideOf(theirs, s);
        if (seen.has(`${from}>${to}`)) continue;
        seen.add(`${from}>${to}`);
        add(from, s, { to: this.node(q, to), run, crossed: [] });
      }
    }
    // Between a polygon's own cells: crossing every door whose side differs.
    if (mine.length) {
      const mid = (d: Door) => ({ x: (d.foot.a.x + d.foot.b.x) / 2, y: (d.foot.a.y + d.foot.b.y) / 2 });
      for (const [a, at] of [...cells])
        for (const b of [...cells.keys()]) {
          if (a === b) continue;
          const crossed = mine.filter((_, i) => a[i] !== b[i]).sort((x, y) => Math.hypot(mid(x).x - at.x, mid(x).y - at.y) - Math.hypot(mid(y).x - at.x, mid(y).y - at.y));
          add(a, at, { to: this.node(p, b), run: 0, crossed });
        }
    }
    this.expanded.set(p, out);
    return out;
  }

  /**
   * The cheapest route from a point to a goal: crossings of the hardest kind first, then length; `toward` steers the
   * search (A*, by length) when given. A goal is a point (its cell) or a set of polygons (any cell of them).
   */
  route(from: Point, goal: { at: Point } | { polys: ReadonlySet<NavPoly>; toward: Point }, cap = SEARCH_MAX): DoorRoute {
    const start = this.nav.corePoly(from);
    if (!start || start.dist > MESH_REACH) return { verdict: "off-mesh", which: "start", dist: start?.dist ?? null };
    let isGoal: (n: Node) => boolean;
    let toward: Point;
    if ("at" in goal) {
      const g = this.nav.corePoly(goal.at);
      if (!g || g.dist > MESH_REACH) return { verdict: "off-mesh", which: "goal", dist: g?.dist ?? null };
      const gn = this.nodeAt(g.poly, goal.at);
      isGoal = (n) => n.key === gn.key;
      toward = goal.at;
    } else {
      const polys = goal.polys;
      isGoal = (n) => polys.has(n.poly);
      toward = goal.toward;
    }
    const s = this.nodeAt(start.poly, from);
    const zero = (): Cost => Array.from({ length: TIERS + 1 }, () => 0);
    const cost = new Map<string, Cost>([[s.key, zero()]]);
    const prev = new Map<string, { from: Node; link: Link }>();
    const heap = new Heap<Node>();
    const f = (c: Cost, n: Node) => [...c.slice(0, TIERS), c[TIERS]! + dist3(centre(n.poly), toward)];
    heap.push(f(zero(), s), s);
    const done = new Set<string>();
    while (heap.size) {
      if (done.size >= cap) return { verdict: "unreachable", capped: true };
      const [, n] = heap.pop();
      if (done.has(n.key)) continue;
      done.add(n.key);
      const g = cost.get(n.key)!;
      if (isGoal(n)) return this.path(s, n, prev, g[TIERS]!, from);
      for (const l of this.expand(n.poly).get(n.sig) ?? []) {
        if (done.has(l.to.key)) continue;
        const c = g.slice();
        for (const d of l.crossed) c[TIER[d.cls.how]]!++;
        c[TIERS]! += l.run;
        const known = cost.get(l.to.key);
        if (known && !less(c, known)) continue;
        cost.set(l.to.key, c);
        prev.set(l.to.key, { from: n, link: l });
        heap.push(f(c, l.to), l.to);
      }
    }
    return { verdict: "unreachable", capped: false };
  }

  private path(s: Node, end: Node, prev: Map<string, { from: Node; link: Link }>, length: number, from: Point): DoorRoute {
    const steps: Link[] = [];
    for (let k = end.key; k !== s.key; ) {
      const p = prev.get(k)!;
      steps.unshift(p.link);
      k = p.from.key;
    }
    const crossed: Crossing[] = [];
    // The start, then each polygon stepped onto at its centre (a step between a polygon's own cells stands nowhere new).
    const points: (Point & { along: number })[] = [{ x: from.x, y: from.y, z: from.z, along: 0 }];
    let along = 0;
    for (const l of steps) {
      along += l.run;
      for (const door of l.crossed) crossed.push({ door, along: Math.round(along) });
      if (l.run > 0) points.push({ ...centre(l.to.poly), along: Math.round(along) });
    }
    return { verdict: "path", length: Math.round(length), crossed, points };
  }
}

/** The polygons whose surface stands inside a trigger's volume: where a walk to a portal ends (as `corpse-run.ts` reads it). */
export function triggerPolys(nav: NavGraph, t: TriggerVolume): Set<NavPoly> {
  const reach = ("radius" in t ? t.radius : Math.hypot(t.box.length, t.box.width) / 2) + 1;
  const vz = "radius" in t ? t.radius + 2 : t.box.height + 2;
  return new Set(nav.polysIn(t, reach, vz).filter((p) => insideTrigger(t, closestOnPoly(p, t).pt)));
}

/** A walk into a trigger as `ShutDoors.walk` gives it: its length, and the shut doors on it by guid with how far along each stands. */
export type DoorWalk = { length: number; crossed: { guid: number; entry: number; along: number }[]; points: (Point & { along: number })[] };

/** What the generator holds staging spots to (`derive.ts`): the shut doors a walk crosses, and how near a point stands to one. */
export type ShutDoors = {
  /**
   * The cheapest walk from a point to a point, or into a trigger (`DoorGraph.route`), searched within `margin` yards of
   * the box the two span; null where the mesh holds none.
   */
  walk(from: Point, to: Point | TriggerVolume, margin: number): DoorWalk | null;
  /** How far a point stands from the nearest shut door's line across the floor, of the doors a body there meets; Infinity where none. */
  nearest(p: Point): number;
  /** The guids of the shut doors whose lines pass within `r` yards of a point across the floor, and whose heights within `NEAR_RISE` of it. */
  near(p: Point, r: number): number[];
};

/** How far above or below its bounds a door is still near a point: a floor or two, not a ledge far overhead. */
export const NEAR_RISE = 20;

/** The distance from a point to a segment, across the floor. */
function toSegment(q: P2, a: P2, b: P2): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((q.x - a.x) * dx + (q.y - a.y) * dy) / len2)) : 0;
  return Math.hypot(q.x - (a.x + dx * t), q.y - (a.y + dy * t));
}

/** A map's shut doors as `ShutDoors`, on its navmesh. */
export function shutDoors(nav: NavGraph, doors: readonly Door[]): ShutDoors {
  const goals = new Map<string, Set<NavPoly>>();
  return {
    walk(from, to, margin) {
      const x0 = Math.min(from.x, to.x) - margin;
      const x1 = Math.max(from.x, to.x) + margin;
      const y0 = Math.min(from.y, to.y) - margin;
      const y1 = Math.max(from.y, to.y) + margin;
      const graph = new DoorGraph(
        nav,
        doors.filter((d) => d.spawn.x >= x0 && d.spawn.x <= x1 && d.spawn.y >= y0 && d.spawn.y <= y1),
        (p) => p.maxX >= x0 && p.minX <= x1 && p.maxY >= y0 && p.minY <= y1,
      );
      let r: DoorRoute;
      if ("radius" in to || "box" in to) {
        const key = `${to.id}|${to.x}|${to.y}|${to.z}`;
        if (!goals.has(key)) goals.set(key, triggerPolys(nav, to));
        r = graph.route(from, { polys: goals.get(key)!, toward: to });
      } else r = graph.route(from, { at: to });
      return r.verdict === "path" ? { length: r.length, crossed: r.crossed.map((c) => ({ guid: c.door.spawn.guid, entry: c.door.spawn.entry, along: c.along })), points: r.points } : null;
    },
    nearest(p) {
      let best = Infinity;
      for (const d of doors) {
        if (p.z + BODY_LINE < d.foot.zLow - 1 || p.z > d.foot.zHigh + 1) continue;
        best = Math.min(best, toSegment(p, d.foot.a, d.foot.b));
      }
      return best;
    },
    near(p, r) {
      return doors.filter((d) => toSegment(p, d.foot.a, d.foot.b) <= r && p.z >= d.foot.zLow - NEAR_RISE && p.z <= d.foot.zHigh + NEAR_RISE).map((d) => d.spawn.guid);
    },
  };
}

/**
 * The approach: where a shut door stands within `APPROACH_NEAR` yards of an entrance, the side of every such door a
 * player arriving is on, read off the walk into the entrance from where a player comes from (the graveyard a ghost is
 * sent to, or a point the overrides name), searched within `APPROACH_MARGIN` yards of the box the two span.
 */
export const APPROACH_NEAR = 100;
export const APPROACH_MARGIN = 1000;
/** How far before the first such door (or the entrance) the walk's gate stands, from which a point's short walk is judged. */
export const GATE_BACK = 10;
/** How far round its two ends a short walk (from the gate to a point, or on into the entrance) is searched. */
export const SPOT_WALK_MARGIN = 60;
/** How far a staging spot stands from a shut door's line, so a member never logs in inside its slab. */
export const DOOR_CLEARANCE = 2;

export type Approach = {
  /** A point of the walk in before the first door near the entrance, from which the walk on crosses the same ones; and that door's entry. */
  gate: Point & { door?: number };
  /** The near doors' entries the walk on into the entrance crosses, in order. */
  onWay: number[];
  /** Whether a point stands on the approach's side of every near door, `DOOR_CLEARANCE` or more from any shut door's line. */
  side(p: Point): boolean;
};

/**
 * The approach to an entrance from a point, or null where no shut door stands near it; a string, why not, where the
 * walk in is on no navmesh or no point of it walks on into the entrance across the same doors.
 */
export function approachOf(shut: ShutDoors, from: Point, to: TriggerVolume): Approach | string | null {
  const nearDoors = new Set(shut.near(to, APPROACH_NEAR));
  if (!nearDoors.size) return null;
  const ref = shut.walk(from, to, APPROACH_MARGIN);
  if (!ref) return `the walk into it is on no navmesh within ${APPROACH_MARGIN}y`;
  const nearOn = (w: DoorWalk) => w.crossed.filter((c) => nearDoors.has(c.guid)).map((c) => c.guid).join(",");
  const firstNear = ref.crossed.find((c) => nearDoors.has(c.guid));
  // The walk's own start is a gate where it starts nearer than GATE_BACK (an approach the overrides name).
  const until = Math.max(0, (firstNear ? firstNear.along : ref.length) - GATE_BACK);
  const at = ref.points
    .filter((q) => q.along <= until && q.along >= until - APPROACH_NEAR)
    .reverse()
    .find((q) => {
      const w = shut.walk(q, to, SPOT_WALK_MARGIN);
      return w !== null && nearOn(w) === nearOn(ref);
    });
  if (!at) return `no point of the walk in within ${APPROACH_NEAR}y before ${firstNear ? `shut door ${firstNear.entry}` : "the entrance"} walks on into it across the same shut doors`;
  return {
    gate: { x: at.x, y: at.y, z: at.z, ...(firstNear ? { door: firstNear.entry } : {}) },
    onWay: [...new Map(ref.crossed.filter((c) => nearDoors.has(c.guid)).map((c) => [c.guid, c.entry])).values()],
    side: (p) => {
      if (shut.nearest(p) < DOOR_CLEARANCE) return false;
      const walk = shut.walk(at, p, SPOT_WALK_MARGIN);
      return walk !== null && !walk.crossed.some((c) => nearDoors.has(c.guid));
    },
  };
}

/** The doors a dungeon's verdict weighs, against the keys its party carries. */
export type Verdict = { verdict: string; needs: { door: Door; keys: number[]; lockpick: number | null }[] };

/**
 * One line for a set of doors crossed: "open route" when none; "needs key …/lockpick …" when a keyed one asks a key
 * the party does not carry (", or the script that opens it" when every such door has one, whose side of the door is
 * not in the data); "key carried …" or "key found inside …" when every keyed one's key is carried or `found` on the
 * way (a creature's drop); "scripted doors only" when every door
 * opens by a script, an event or a button, "doors open by hand only" when every one by a click.
 */
export function verdictOf(crossed: readonly Door[], carried: readonly number[], found: readonly number[] = []): Verdict {
  const has = [...carried, ...found];
  const unique = [...new Map(crossed.map((d) => [d.spawn.guid, d])).values()];
  if (!unique.length) return { verdict: "open route", needs: [] };
  const keyed = unique.filter((d) => d.cls.how === "key");
  const uncarried = keyed.filter((d) => !d.cls.keys.some((k) => has.includes(k)));
  const ask = (ds: readonly Door[]) => {
    const keys = [...new Set(ds.flatMap((d) => d.cls.keys))];
    const picks = ds.map((d) => d.cls.lockpick).filter((p): p is number => p !== null);
    return [...(keys.length ? [`key ${keys.join("/")}`] : []), ...(picks.length ? [`lockpick ${Math.max(...picks)}`] : [])].join(" or ");
  };
  const needs = uncarried.map((door) => ({ door, keys: door.cls.keys, lockpick: door.cls.lockpick }));
  // A keyed door a script also opens (a button's, a creature's) may need no key: which side its button is on is not in the data.
  const bare = uncarried.filter((d) => !d.cls.openers.length);
  if (bare.length) return { verdict: `needs ${ask(bare)}`, needs };
  if (uncarried.length) return { verdict: `needs ${ask(uncarried)}, or the script that opens it (${[...new Set(uncarried.flatMap((d) => d.cls.openers))].join(", ")})`, needs };
  const used = (from: readonly number[]) => [...new Set(keyed.flatMap((d) => d.cls.keys.filter((k) => from.includes(k))))];
  const parts = [...(used(carried).length ? [`key carried (${used(carried).join(", ")})`] : []), ...(used(found).filter((k) => !carried.includes(k)).length ? [`key found inside (${used(found).filter((k) => !carried.includes(k)).join(", ")})`] : [])];
  if (parts.length) return { verdict: `${parts.join(", ")}${unique.length > keyed.length ? ", scripted doors otherwise" : ""}`, needs: [] };
  return { verdict: unique.every((d) => d.cls.how === "hand") ? "doors open by hand only" : "scripted doors only", needs: [] };
}
