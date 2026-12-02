/**
 * The server's navmesh, read offline: the `mmaps/<map><x><y>.mmtile` tiles
 * the core's mmaps generator wrote (`data/client/mmaps`), enough of each to
 * say where the walkable ground is under a point and at what height. The
 * generator stands staging spots only where the mesh is, on the floor the
 * way out lands a party on, with mesh all round them; the module plans every
 * move on these same tiles.
 *
 * A tile file is AzerothCore's `MmapTileHeader` and then a Detour tile, whose
 * size the header's `size` gives, so the tile is the file's last `size`
 * bytes: a `dtMeshHeader` (100 bytes), the vertices (three floats each), then
 * the polygons (`dtPoly`, 32 bytes each with six vertices a polygon). Detour
 * keeps (y, z, x) of the game's (x, y, z): its second axis is up.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const DT_NAVMESH_MAGIC = ("D".charCodeAt(0) << 24) | ("N".charCodeAt(0) << 16) | ("A".charCodeAt(0) << 8) | "V".charCodeAt(0);
const POLY_SIZE = 32;
const VERTS_PER_POLY = 6;
/** `NAV_GROUND`: the polygon flag of walkable ground (MapDefines.h `NavTerrain`). */
const NAV_GROUND = 0x01;
/** `DT_POLYTYPE_OFFMESH_CONNECTION`: a link, not a surface. */
const POLYTYPE_OFFMESH = 1;

/** One ground polygon in game coordinates: its corners (x, y, z) and its 2D bounds. */
type Poly = { pts: { x: number; y: number; z: number }[]; minX: number; maxX: number; minY: number; maxY: number };

/** The ground polygons of one tile. */
export function parseTile(data: Uint8Array): Poly[] {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  // The header's `size` is at byte 12; the Detour tile is the file's last `size` bytes.
  const size = v.getUint32(12, true);
  const at = data.byteLength - size;
  if (at < 16 || v.getInt32(at, true) !== DT_NAVMESH_MAGIC) throw new Error("not an mmtile (no DNAV header where the tile should start)");
  const polyCount = v.getInt32(at + 24, true);
  const vertCount = v.getInt32(at + 28, true);
  const vertsAt = at + 100;
  const polysAt = vertsAt + vertCount * 12;
  const vert = (i: number) => ({ x: v.getFloat32(vertsAt + i * 12 + 8, true), y: v.getFloat32(vertsAt + i * 12, true), z: v.getFloat32(vertsAt + i * 12 + 4, true) });
  const out: Poly[] = [];
  for (let p = 0; p < polyCount; p++) {
    const o = polysAt + p * POLY_SIZE;
    const flags = v.getUint16(o + 4 + VERTS_PER_POLY * 4, true);
    const n = v.getUint8(o + 4 + VERTS_PER_POLY * 4 + 2);
    const type = v.getUint8(o + 4 + VERTS_PER_POLY * 4 + 3) >> 6;
    if (type === POLYTYPE_OFFMESH || !(flags & NAV_GROUND) || n < 3) continue;
    const pts = Array.from({ length: n }, (_, k) => vert(v.getUint16(o + 4 + k * 2, true)));
    out.push({ pts, minX: Math.min(...pts.map((q) => q.x)), maxX: Math.max(...pts.map((q) => q.x)), minY: Math.min(...pts.map((q) => q.y)), maxY: Math.max(...pts.map((q) => q.y)) });
  }
  return out;
}

/** The height of a triangle's plane at (x, y), or null when (x, y) is outside it. */
function inTriangle(a: Poly["pts"][number], b: Poly["pts"][number], c: Poly["pts"][number], x: number, y: number): number | null {
  const d = (b.y - c.y) * (a.x - c.x) + (c.x - b.x) * (a.y - c.y);
  if (Math.abs(d) < 1e-9) return null;
  const l1 = ((b.y - c.y) * (x - c.x) + (c.x - b.x) * (y - c.y)) / d;
  const l2 = ((c.y - a.y) * (x - c.x) + (a.x - c.x) * (y - c.y)) / d;
  const l3 = 1 - l1 - l2;
  const e = -1e-6;
  return l1 >= e && l2 >= e && l3 >= e ? l1 * a.z + l2 * b.z + l3 * c.z : null;
}

/** Every ground polygon's height at (x, y), from a tile's polygons. */
export function heightsIn(polys: readonly Poly[], x: number, y: number): number[] {
  const out: number[] = [];
  for (const p of polys) {
    if (x < p.minX || x > p.maxX || y < p.minY || y > p.maxY) continue;
    for (let k = 1; k + 1 < p.pts.length; k++) {
      const h = inTriangle(p.pts[0]!, p.pts[k]!, p.pts[k + 1]!, x, y);
      if (h !== null) {
        out.push(h);
        break;
      }
    }
  }
  return out;
}

/** The mesh of every map under a client data directory, its tiles read as they are asked for. */
export function meshReader(client: string): (map: number, x: number, y: number) => number[] | null {
  const tiles = new Map<string, Poly[] | null>();
  return (map, x, y) => {
    // The core loads a grid's tile with the grid's own coordinates (Map::LoadMMap(gx, gy)).
    const gx = Math.floor(32 - x / (1600 / 3));
    const gy = Math.floor(32 - y / (1600 / 3));
    const file = join(client, "mmaps", `${String(map).padStart(3, "0")}${String(gx).padStart(2, "0")}${String(gy).padStart(2, "0")}.mmtile`);
    if (!tiles.has(file)) tiles.set(file, existsSync(file) ? parseTile(new Uint8Array(readFileSync(file))) : null);
    const polys = tiles.get(file)!;
    return polys === null ? null : heightsIn(polys, x, y);
  };
}
