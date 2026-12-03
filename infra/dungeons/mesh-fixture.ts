/**
 * Synthetic mmtiles for the dungeon tooling's tests, written as the core's
 * mmaps generator lays a tile out, so `navgraph.ts` reads them as it reads
 * the server's. Test support only: nothing here is read from client data.
 */

export type Rect = { x0: number; x1: number; y0: number; y1: number; z: number; links?: (number | 0)[] };

/**
 * One mmtile of axis-aligned rectangles, each a four-corner ground polygon
 * (corners (x0, y0), (x1, y0), (x1, y1), (x0, y1), so edge 0 is its y0 side,
 * edge 1 its x1 side, edge 2 its y1 side and edge 3 its x0 side); `links[k]`
 * is the index (plus one) of the rectangle across edge k. No detail mesh:
 * heights are the polygons' own.
 */
export function mmtile(rects: readonly Rect[]): Uint8Array {
  const verts = rects.flatMap((r) => [[r.x0, r.y0], [r.x1, r.y0], [r.x1, r.y1], [r.x0, r.y1]].map(([x, y]) => ({ x: x!, y: y!, z: r.z })));
  const size = 100 + verts.length * 12 + rects.length * 32;
  const buf = new Uint8Array(20 + size);
  const v = new DataView(buf.buffer);
  v.setUint32(12, size, true);
  const at = 20;
  v.setInt32(at, ("D".charCodeAt(0) << 24) | ("N".charCodeAt(0) << 16) | ("A".charCodeAt(0) << 8) | "V".charCodeAt(0), true);
  v.setInt32(at + 24, rects.length, true);
  v.setInt32(at + 28, verts.length, true);
  v.setFloat32(at + 68, 1, true); // walkableClimb
  verts.forEach((p, i) => {
    // Detour keeps (y, z, x).
    v.setFloat32(at + 100 + i * 12, p.y, true);
    v.setFloat32(at + 100 + i * 12 + 4, p.z, true);
    v.setFloat32(at + 100 + i * 12 + 8, p.x, true);
  });
  const polys = at + 100 + verts.length * 12;
  rects.forEach((r, i) => {
    const o = polys + i * 32;
    for (let k = 0; k < 4; k++) {
      v.setUint16(o + 4 + k * 2, i * 4 + k, true);
      v.setUint16(o + 16 + k * 2, r.links?.[k] ?? 0, true);
    }
    v.setUint16(o + 28, 0x01, true); // NAV_GROUND
    v.setUint8(o + 30, 4);
    v.setUint8(o + 31, 0); // a ground polygon
  });
  return buf;
}
