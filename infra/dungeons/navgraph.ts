/**
 * The server's navmesh as a graph, read offline from the same
 * `mmaps/<map><x><y>.mmtile` tiles `navmesh.ts` reads heights from: every
 * walkable polygon with its detail heights (the surface the core's
 * `getPolyHeight` and a walk stand on, finer than the polygon's own corners),
 * its links to the polygons beside it in its tile, across a tile's edge
 * (Detour's `connectExtLinks`, rebuilt here as the core rebuilds it when it
 * loads a tile) and along an off-mesh connection. Enough to answer what the
 * generator's entry check asks: which polygon the core picks for a point
 * (`dtFindNearestPolyQuery`), where on it, and whether two polygons are joined.
 *
 * A Detour tile as the core's mmaps generator writes it (`DT_POLYREF64`, so a
 * `dtLink` is 16 bytes): the 100-byte `dtMeshHeader`, then vertices (12 bytes
 * each), polygons (`dtPoly`, 32), the link space (`maxLinkCount` links, filled
 * only when the tile is loaded), the detail meshes (`dtPolyDetail`, 12), the
 * detail vertices (12), the detail triangles (4), the BV tree (16 a node) and
 * the off-mesh connections (36). Detour keeps (y, z, x) of the game's (x, y, z).
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type P3 = { x: number; y: number; z: number };

const DT_NAVMESH_MAGIC = ("D".charCodeAt(0) << 24) | ("N".charCodeAt(0) << 16) | ("A".charCodeAt(0) << 8) | "V".charCodeAt(0);
const VERTS_PER_POLY = 6;
const DT_EXT_LINK = 0x8000;
const POLYTYPE_OFFMESH = 1;
/** The polygon flags a player's walk may cross: `NAV_GROUND | NAV_MAGMA | NAV_WATER`, the module's filter (WbManager.cpp). */
const WALKABLE = 0x01 | 0x02 | 0x08;
const GRID = 1600 / 3;

export type NavPoly = {
  /** Unique across the mesh: the tile's file and the polygon's index in it. */
  id: string;
  tile: NavTile;
  index: number;
  pts: P3[];
  /** Detail triangles over the polygon, in game coordinates. */
  tris: [P3, P3, P3][];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  /** `dtPoly.neis` as stored: 0 none, 1..n an index in the tile plus one, DT_EXT_LINK | side across the tile's edge. */
  neis: number[];
  offMesh: boolean;
};

export type NavTile = { file: string; polys: NavPoly[]; byIndex: Map<number, NavPoly>; climb: number; offMesh: { a: P3; b: P3; rad: number; poly: number }[] };

function parse(file: string, data: Uint8Array): NavTile {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const size = v.getUint32(12, true);
  const at = data.byteLength - size;
  if (at < 16 || v.getInt32(at, true) !== DT_NAVMESH_MAGIC) throw new Error(`${file}: not an mmtile (no DNAV header where the tile should start)`);
  const i32 = (o: number) => v.getInt32(at + o, true);
  const polyCount = i32(24);
  const vertCount = i32(28);
  const maxLinkCount = i32(32);
  const detailMeshCount = i32(36);
  const detailVertCount = i32(40);
  const detailTriCount = i32(44);
  const bvNodeCount = i32(48);
  const offMeshConCount = i32(52);
  const climb = v.getFloat32(at + 68, true);
  const vertsAt = at + 100;
  const polysAt = vertsAt + vertCount * 12;
  const linksAt = polysAt + polyCount * 32;
  const detailMeshesAt = linksAt + maxLinkCount * 16;
  const detailVertsAt = detailMeshesAt + detailMeshCount * 12;
  const detailTrisAt = detailVertsAt + detailVertCount * 12;
  const bvAt = detailTrisAt + detailTriCount * 4;
  const offMeshAt = bvAt + bvNodeCount * 16;
  const f = (o: number) => v.getFloat32(o, true);
  const game = (o: number): P3 => ({ x: f(o + 8), y: f(o), z: f(o + 4) });
  const vert = (i: number) => game(vertsAt + i * 12);
  const tile: NavTile = { file, polys: [], byIndex: new Map(), climb, offMesh: [] };
  for (let p = 0; p < polyCount; p++) {
    const o = polysAt + p * 32;
    const flags = v.getUint16(o + 28, true);
    const n = v.getUint8(o + 30);
    const type = v.getUint8(o + 31) >> 6;
    const pts = Array.from({ length: n }, (_, k) => vert(v.getUint16(o + 4 + k * 2, true)));
    const neis = Array.from({ length: n }, (_, k) => v.getUint16(o + 16 + k * 2, true));
    const tris: [P3, P3, P3][] = [];
    if (type !== POLYTYPE_OFFMESH && p < detailMeshCount) {
      const d = detailMeshesAt + p * 12;
      const vb = v.getUint32(d, true);
      const tb = v.getUint32(d + 4, true);
      const tc = v.getUint8(d + 9);
      const dv = (k: number): P3 => (k < n ? pts[k]! : game(detailVertsAt + (vb + k - n) * 12));
      for (let t = 0; t < tc; t++) {
        const to = detailTrisAt + (tb + t) * 4;
        tris.push([dv(v.getUint8(to)), dv(v.getUint8(to + 1)), dv(v.getUint8(to + 2))]);
      }
    }
    const all = [...pts, ...tris.flat()];
    tile.polys.push({
      id: `${file}#${p}`,
      tile,
      index: p,
      pts,
      tris,
      minX: Math.min(...all.map((q) => q.x)),
      maxX: Math.max(...all.map((q) => q.x)),
      minY: Math.min(...all.map((q) => q.y)),
      maxY: Math.max(...all.map((q) => q.y)),
      minZ: Math.min(...all.map((q) => q.z)),
      maxZ: Math.max(...all.map((q) => q.z)),
      neis,
      offMesh: type === POLYTYPE_OFFMESH,
      ...(flags & WALKABLE || type === POLYTYPE_OFFMESH ? {} : { blocked: true }),
    } as NavPoly);
  }
  for (let c = 0; c < offMeshConCount; c++) {
    const o = offMeshAt + c * 36;
    tile.offMesh.push({ a: game(o), b: game(o + 12), rad: f(o + 24), poly: v.getUint16(o + 28, true) });
  }
  tile.polys = tile.polys.filter((p) => !(p as NavPoly & { blocked?: true }).blocked);
  for (const p of tile.polys) tile.byIndex.set(p.index, p);
  return tile;
}

/** The height of triangle (a, b, c)'s plane at (x, y), or null outside it. */
function triHeight(a: P3, b: P3, c: P3, x: number, y: number): number | null {
  const d = (b.y - c.y) * (a.x - c.x) + (c.x - b.x) * (a.y - c.y);
  if (Math.abs(d) < 1e-9) return null;
  const l1 = ((b.y - c.y) * (x - c.x) + (c.x - b.x) * (y - c.y)) / d;
  const l2 = ((c.y - a.y) * (x - c.x) + (a.x - c.x) * (y - c.y)) / d;
  const l3 = 1 - l1 - l2;
  const e = -1e-4;
  return l1 >= e && l2 >= e && l3 >= e ? l1 * a.z + l2 * b.z + l3 * c.z : null;
}

/** Whether (x, y) is inside a polygon's outline (2D, convex as Detour's are). */
function inside2d(pts: readonly P3[], x: number, y: number): boolean {
  let pos = false;
  let neg = false;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    const c = (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x);
    if (c > 1e-6) pos = true;
    if (c < -1e-6) neg = true;
  }
  return !(pos && neg);
}

/** The detail surface's height at (x, y) on a polygon, or null where (x, y) is off it. */
export function polyHeight(p: NavPoly, x: number, y: number): number | null {
  if (x < p.minX - 1e-3 || x > p.maxX + 1e-3 || y < p.minY - 1e-3 || y > p.maxY + 1e-3) return null;
  for (const [a, b, c] of p.tris) {
    const h = triHeight(a, b, c, x, y);
    if (h !== null) return h;
  }
  if (!p.tris.length && inside2d(p.pts, x, y)) {
    for (let k = 1; k + 1 < p.pts.length; k++) {
      const h = triHeight(p.pts[0]!, p.pts[k]!, p.pts[k + 1]!, x, y);
      if (h !== null) return h;
    }
  }
  return null;
}

/**
 * Detour's `closestPointOnPoly`: the point itself on the surface when over the
 * polygon, else the nearest point (in 2D) of its outline, at the detail
 * surface's height there (`closestPointOnDetailEdges`): the outline's corners
 * alone can sit a yard or more off the detail heights along an edge, which
 * moved the Wailing Caverns door's nearest reachable point inside the core's
 * 7y where the module's own read puts it outside. Every edge of the detail
 * triangles is tried; for a point off the polygon the nearest is on its
 * boundary, as Detour's boundary-only pass finds it.
 */
export function closestOnPoly(p: NavPoly, q: P3): { pt: P3; over: boolean } {
  if (inside2d(p.pts, q.x, q.y)) {
    const h = polyHeight(p, q.x, q.y);
    if (h !== null) return { pt: { x: q.x, y: q.y, z: h }, over: true };
  }
  const edges: [P3, P3][] = p.tris.length ? p.tris.flatMap(([a, b, c]) => [[a, b], [b, c], [c, a]] as [P3, P3][]) : p.pts.map((a, i) => [a, p.pts[(i + 1) % p.pts.length]!]);
  let best: P3 = p.pts[0]!;
  let bd = Infinity;
  for (const [a, b] of edges) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = dx * dx + dy * dy;
    const t = len > 0 ? Math.max(0, Math.min(1, ((q.x - a.x) * dx + (q.y - a.y) * dy) / len)) : 0;
    const c = { x: a.x + dx * t, y: a.y + dy * t, z: a.z + (b.z - a.z) * t };
    const d = (c.x - q.x) ** 2 + (c.y - q.y) ** 2;
    if (d < bd) {
      bd = d;
      best = c;
    }
  }
  return { pt: best, over: false };
}

const dist3 = (a: P3, b: P3) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/** One map's navmesh, its tiles read as they are asked for and joined as the core joins them. */
export class NavGraph {
  private readonly tiles = new Map<string, NavTile | null>();
  private readonly links = new Map<string, NavPoly[]>();
  private readonly hopCache = new Map<string, number | null>();

  constructor(
    private readonly client: string,
    readonly map: number,
  ) {}

  /** The tile under a point, as the core loads it (`Map::LoadMMap(gx, gy)`), or null where none was built. */
  tileAt(x: number, y: number): NavTile | null {
    const gx = Math.floor(32 - x / GRID);
    const gy = Math.floor(32 - y / GRID);
    const file = join(this.client, "mmaps", `${String(this.map).padStart(3, "0")}${String(gx).padStart(2, "0")}${String(gy).padStart(2, "0")}.mmtile`);
    if (!this.tiles.has(file)) this.tiles.set(file, existsSync(file) ? parse(file, new Uint8Array(readFileSync(file))) : null);
    return this.tiles.get(file)!;
  }

  /** The polygons whose bounds meet the box `half` round `c` (h across, v up and down). */
  polysIn(c: P3, h: number, vz: number): NavPoly[] {
    const out = new Set<NavPoly>();
    for (const [dx, dy] of [[-h, -h], [-h, h], [h, -h], [h, h]] as const) {
      const t = this.tileAt(c.x + dx, c.y + dy);
      if (!t) continue;
      for (const p of t.polys) {
        if (p.offMesh || p.maxX < c.x - h || p.minX > c.x + h || p.maxY < c.y - h || p.minY > c.y + h || p.maxZ < c.z - vz || p.minZ > c.z + vz) continue;
        out.add(p);
      }
    }
    return [...out];
  }

  /** Every walkable surface's height under (x, y), lowest first. */
  heightsAt(x: number, y: number): number[] {
    return this.polysIn({ x, y, z: 0 }, 0.01, 1e6)
      .flatMap((p) => {
        const h = polyHeight(p, x, y);
        return h === null ? [] : [h];
      })
      .sort((a, b) => a - b);
  }

  /** `dtFindNearestPolyQuery` within `half` (h across, v up and down): over a polygon within its climb counts as on it. */
  nearest(q: P3, h: number, vz: number, among?: (p: NavPoly) => boolean): { poly: NavPoly; pt: P3 } | null {
    let best: { poly: NavPoly; pt: P3 } | null = null;
    let bd = Infinity;
    for (const p of this.polysIn(q, h, vz)) {
      if (among && !among(p)) continue;
      const { pt, over } = closestOnPoly(p, q);
      let d: number;
      if (over) {
        const e = Math.abs(q.z - pt.z) - p.tile.climb;
        d = e > 0 ? e * e : 0;
      } else d = (q.x - pt.x) ** 2 + (q.y - pt.y) ** 2 + (q.z - pt.z) ** 2;
      if (d < bd) {
        bd = d;
        best = { poly: p, pt };
      }
    }
    return best;
  }

  /** The core's `PathGenerator::GetPolyByLocation`: the nearest polygon in a 3 by 5 by 3 box, else in a 3 by 50 by 3 one. */
  corePoly(q: P3): { poly: NavPoly; pt: P3; dist: number } | null {
    const r = this.nearest(q, 3, 5) ?? this.nearest(q, 3, 50);
    return r ? { ...r, dist: dist3(q, r.pt) } : null;
  }

  /** The polygons a polygon links to: its neighbours in its tile, across the tile's edge and along off-mesh connections. */
  neighbours(p: NavPoly): NavPoly[] {
    const known = this.links.get(p.id);
    if (known) return known;
    const out = new Set<NavPoly>();
    for (let k = 0; k < p.neis.length; k++) {
      const n = p.neis[k]!;
      if (n === 0) continue;
      if (!(n & DT_EXT_LINK)) {
        const q = p.tile.byIndex.get(n - 1);
        if (q) out.add(q);
        continue;
      }
      for (const q of this.across(p, k, n & 0xff)) out.add(q);
    }
    for (const c of p.tile.offMesh) {
      if (dist3(c.a, closestOnPoly(p, c.a).pt) > c.rad + 0.5 && dist3(c.b, closestOnPoly(p, c.b).pt) > c.rad + 0.5) continue;
      for (const end of [c.a, c.b]) {
        const r = this.nearest(end, c.rad, p.tile.climb);
        if (r && r.poly !== p) out.add(r.poly);
      }
    }
    const list = [...out];
    this.links.set(p.id, list);
    return list;
  }

  /** The polygons across edge `k` of `p`, which lies on its tile's `side` edge: Detour's `findConnectingPolys` and `overlapSlabs`. */
  private across(p: NavPoly, k: number, side: number): NavPoly[] {
    const a = p.pts[k]!;
    const b = p.pts[(k + 1) % p.pts.length]!;
    // Side 0 and 4 hold detour x (game y) fixed and run along detour z (game x); 2 and 6 the other way round.
    const alongX = side === 0 || side === 4;
    const out = side === 0 ? { x: 0, y: 1 } : side === 4 ? { x: 0, y: -1 } : side === 2 ? { x: 1, y: 0 } : { x: -1, y: 0 };
    const mid = { x: (a.x + b.x) / 2 + out.x * 1, y: (a.y + b.y) / 2 + out.y * 1 };
    const t = this.tileAt(mid.x, mid.y);
    if (!t || t === p.tile) return [];
    const opposite = (side + 4) & 7;
    const fixed = (q: P3) => (alongX ? q.y : q.x);
    const along = (q: P3) => (alongX ? q.x : q.y);
    const slab = (u: P3, w: P3) => (along(u) < along(w) ? [u, w] : [w, u]) as [P3, P3];
    const [amin, amax] = slab(a, b);
    const found: NavPoly[] = [];
    for (const q of t.polys) {
      for (let j = 0; j < q.neis.length; j++) {
        if (q.neis[j] !== (DT_EXT_LINK | opposite)) continue;
        const c = q.pts[j]!;
        const d = q.pts[(j + 1) % q.pts.length]!;
        if (Math.abs(fixed(c) - fixed(a)) > 0.01 || Math.abs(fixed(d) - fixed(a)) > 0.01) continue;
        const [bmin, bmax] = slab(c, d);
        if (overlapSlabs(along(amin), amin.z, along(amax), amax.z, along(bmin), bmin.z, along(bmax), bmax.z, 0.01, p.tile.climb)) found.push(q);
      }
    }
    return found;
  }

  /**
   * The fewest links from `from` to `to`, searching at most `limit`
   * polygons breadth first, or null when the search closes or runs out
   * without meeting it.
   */
  hops(from: NavPoly, to: NavPoly, limit = 8192): number | null {
    if (from === to) return 0;
    const key = `${from.id} ${to.id}`;
    if (this.hopCache.has(key)) return this.hopCache.get(key)!;
    const h = this.search(from, to, limit);
    this.hopCache.set(key, h);
    return h;
  }

  private search(from: NavPoly, to: NavPoly, limit: number): number | null {
    const seen = new Map<NavPoly, number>([[from, 0]]);
    const queue = [from];
    for (let i = 0; i < queue.length && seen.size < limit; i++) {
      const p = queue[i]!;
      for (const q of this.neighbours(p)) {
        if (seen.has(q)) continue;
        const h = seen.get(p)! + 1;
        if (q === to) return h;
        seen.set(q, h);
        queue.push(q);
      }
    }
    return null;
  }

  /**
   * The module's `WbNav::OnIsland`: `ref`'s part of the mesh closes under
   * 1024 polygons without holding `start`, so no route reaches it from there.
   */
  onIsland(start: NavPoly, ref: NavPoly, island?: Set<NavPoly>): boolean {
    if (ref === start) return false;
    const seen = new Set<NavPoly>([ref]);
    const open = [ref];
    while (open.length) {
      const p = open.pop()!;
      for (const q of this.neighbours(p)) {
        if (seen.has(q)) continue;
        if (q === start) return false;
        seen.add(q);
        if (seen.size >= ISLAND_MAX_POLYS) return false;
        open.push(q);
      }
    }
    for (const p of seen) island?.add(p);
    return true;
  }

  /** The module's `WbNav::NearestReachable`: the nearest polygon within `r` (a cube) that is on no island apart from `start`. */
  nearestReachable(start: NavPoly, q: P3, r: number): { poly: NavPoly; pt: P3; dist: number } | null {
    const islands = new Set<NavPoly>();
    for (let round = 0; round <= NEAREST_MAX_ISLANDS; round++) {
      const n = this.nearest(q, r, r, (p) => !islands.has(p));
      if (!n) return null;
      if (!this.onIsland(start, n.poly, islands)) return { ...n, dist: dist3(q, n.pt) };
    }
    return null;
  }
}

/** `WbNav::ISLAND_MAX_POLYS`, `NEAREST_MAX_ISLANDS`. */
const ISLAND_MAX_POLYS = 1024;
const NEAREST_MAX_ISLANDS = 8;

/** Detour's `overlapSlabs`: two edges on a tile's border meet along it, at heights within the climb. */
function overlapSlabs(a0: number, ay0: number, a1: number, ay1: number, b0: number, by0: number, b1: number, by1: number, px: number, py: number): boolean {
  const minx = Math.max(a0 + px, b0 + px);
  const maxx = Math.min(a1 - px, b1 - px);
  if (minx > maxx) return false;
  const ad = (ay1 - ay0) / (a1 - a0);
  const ak = ay0 - ad * a0;
  const bd = (by1 - by0) / (b1 - b0);
  const bk = by0 - bd * b0;
  const dmin = bd * minx + bk - (ad * minx + ak);
  const dmax = bd * maxx + bk - (ad * maxx + ak);
  if (dmin * dmax < 0) return true;
  const thr = (py * 2) ** 2;
  return dmin * dmin <= thr || dmax * dmax <= thr;
}
