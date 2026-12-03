/**
 * Whether a staged member's one plain move of its entrance trigger's centre
 * ends inside the trigger, judged offline on the server's navmesh
 * (`navgraph.ts`): the move the entry smoke makes (`infra/smoke/party-entry.ts`)
 * and the one an agent told the portal's coordinates makes. A move that never
 * stands inside the volume sends no `CMSG_AREATRIGGER`, so it ends `arrived`
 * outside, or `path_incomplete` when the member's floor is not joined to the
 * door's.
 *
 * The move is followed as the module resolves it (wrath-mcp/module
 * WbManager.cpp `ResolvePath`, `ResolvePathAt`; PROTOCOL.md `arrived`): the
 * polygon the core picks for the request (`GetPolyByLocation`); when that
 * polygon is on a closed island the start is not on, the reachable mesh
 * nearest the request within 7y instead; a request more than 7y from its
 * polygon is off the mesh and is tried again at the ground under it; and the
 * walk ends at the point of the end polygon nearest the request, on its
 * surface. The ground under a point is read off the mesh, the highest walkable
 * surface at most 2y over it; the server reads it off its terrain and models,
 * which a mesh only approximates, so this check is a floor, never a proof:
 * the smoke after a release is.
 *
 * Where the drop guard is compiled (`route-guard.ts`, the generator's run),
 * the route the module would walk is judged by it too: a move that ends
 * inside the door is still refused, whole, when its route climbs or falls a
 * ledge no client walks (Razorfen Kraul's thorn tunnel, joined to the door's
 * floor only over the canopy above it), and one the guard passes by under
 * `GUARD_MARGIN` is `steep`, a smoke's to vouch for.
 */

import { insideTrigger, type Point, type TriggerVolume } from "./geometry";
import { closestOnPoly, type NavGraph } from "./navgraph";
import { describeGuard, nearGuard, type GuardVerdict } from "./route-guard";

/** The core's far-from-polygon distance (`PathGenerator`, 7y), the module's END_REACHABLE_RADIUS. */
export const FAR_FROM_POLY = 7;
/** How far inside the volume the end must stand, every way, for the check to vouch for it: the mesh's detail is not the server's floor. */
export const INSIDE_MARGIN = 0.5;
/** The most polygons the core's route holds (`MAX_PATH_LENGTH`); a longer one ends short. */
export const MAX_PATH_POLYS = 74;
/** How high over a point the ground under it may be found, as `Map::GetHeight` looks down from a little above. */
const GROUND_REACH = 2;

/**
 * The ground under a point, as `Map::GetHeight` reads it looking down from
 * just over the point: the highest walkable surface under it at most 2y over
 * it; where the mesh has none straight under the point (its edge is held back
 * from walls by the agent's radius, where the server's floor is not), the
 * highest such surface within the core's 3y poly search of it.
 */
function groundUnder(nav: NavGraph, p: Point): number | undefined {
  const under = nav.heightsAt(p.x, p.y).filter((h) => h <= p.z + GROUND_REACH);
  if (under.length) return under.at(-1);
  const near = nav
    .polysIn(p, 3, 1e6)
    .map((q) => closestOnPoly(q, p).pt.z)
    .filter((h) => h <= p.z + GROUND_REACH);
  return near.length ? Math.max(...near) : undefined;
}

export type MoveEnd =
  | { status: "start_off_mesh" | "target_off_mesh"; why: string }
  | { status: "path_incomplete"; why: string; end?: Point }
  | { status: "arrived"; end: Point; hops: number; why: string; req: Point };

const r1 = (n: number) => Math.round(n * 10) / 10;
const fmt = (p: Point) => `(${r1(p.x)}, ${r1(p.y)}, ${r1(p.z)})`;

/** Where a plain move from `from` to `to` ends on the mesh, as the module resolves it. */
export function plainMove(nav: NavGraph, from: Point, to: Point): MoveEnd {
  const start = nav.corePoly(from);
  if (!start || start.dist > FAR_FROM_POLY) return { status: "start_off_mesh", why: `no polygon within ${FAR_FROM_POLY}y of the start ${fmt(from)}` };
  const at = (req: Point): MoveEnd => {
    let target = req;
    let detour = "";
    const first = nav.corePoly(req);
    if (first && nav.onIsland(start.poly, first.poly)) {
      const near = nav.nearestReachable(start.poly, req, FAR_FROM_POLY);
      if (near && near.dist <= FAR_FROM_POLY) {
        target = near.pt;
        detour = `the request's polygon is on an island the start is not on, so the walk ends at the reachable mesh nearest it, ${fmt(near.pt)}; `;
      }
    }
    const end = nav.corePoly(target);
    if (!end || end.dist > FAR_FROM_POLY) return { status: "target_off_mesh", why: `${detour}no polygon within ${FAR_FROM_POLY}y of ${fmt(target)}` };
    const hops = nav.hops(start.poly, end.poly);
    if (hops === null) return { status: "path_incomplete", why: `${detour}the start's floor ${fmt(start.pt)} is not joined to the end's ${fmt(end.pt)}`, end: end.pt };
    if (hops >= MAX_PATH_POLYS) return { status: "path_incomplete", why: `${detour}the route crosses ${hops + 1} polygons, past the core's ${MAX_PATH_POLYS}`, end: end.pt };
    return { status: "arrived", end: end.pt, hops, why: `${detour}ends at ${fmt(end.pt)} after ${hops + 1} polygons`, req: target };
  };
  const r = at(to);
  if (r.status !== "target_off_mesh") return r;
  const ground = groundUnder(nav, to);
  if (ground === undefined || Math.abs(ground - to.z) <= 0.5) return r;
  const g = at({ ...to, z: ground });
  return { ...g, why: `the request is ${r1(to.z - ground)}y over the ground under it, so it is walked at the ground; ${g.why}` } as MoveEnd;
}

/**
 * What one member's plain move of the door's centre does from a spot: `ok`
 * when it stands inside the volume (its end, or a point of its straight walk
 * there), so the client's `CMSG_AREATRIGGER` goes out; `sure` when it does so
 * by `INSIDE_MARGIN` every way, which the mesh's detail can be trusted to
 * (an end nearer the edge than that is the server's floor to settle, and only
 * a smoke can). `steep` when the module's drop guard passes the route there
 * by less than `GUARD_MARGIN` (`route-guard.ts`): also a smoke's to vouch for.
 */
export type SpotVerdict = { ok: boolean; sure: boolean; why: string; steep?: true };

/**
 * `guard`, where given (`route-guard.ts`, the module's drop guard over the
 * route the mesh gives the move), refuses a move whose route the module would
 * refuse as `drop` however it ends: the module walks none of it.
 */
export function judgeSpot(nav: NavGraph, door: TriggerVolume, spot: Point, target: Point = door, guard?: (from: Point, to: Point) => GuardVerdict): SpotVerdict {
  const m = plainMove(nav, spot, target);
  if (m.status !== "arrived") return { ok: false, sure: false, why: `${m.status}: ${m.why}` };
  const g = guard?.(spot, m.req);
  if (g && g.status !== "ok") return { ok: false, sure: false, why: `${g.status === "drop" ? "drop" : "path_incomplete"}: ${m.why}, but ${describeGuard(g)}` };
  const v = enters(nav, door, spot, m);
  if (!v.ok || !g || !nearGuard(g)) return v;
  return { ok: true, sure: false, steep: true, why: `${v.why}; ${describeGuard(g)}` };
}

function enters(nav: NavGraph, door: TriggerVolume, spot: Point, m: Extract<MoveEnd, { status: "arrived" }>): SpotVerdict {
  if (insideTrigger(door, m.end, -INSIDE_MARGIN)) return { ok: true, sure: true, why: `enters: ${m.why}, inside trigger ${door.id}` };
  const on = walkInside(nav, door, spot, m.end);
  if (on) return { ok: true, sure: true, why: `enters: ${m.why}, outside trigger ${door.id}, but the straight walk there stands inside it at ${fmt(on)}` };
  if (insideTrigger(door, m.end)) return { ok: true, sure: false, why: `enters at the edge: ${m.why}, inside trigger ${door.id} by less than ${INSIDE_MARGIN}y` };
  return { ok: false, sure: false, why: `arrived outside: ${m.why}, outside trigger ${door.id}` };
}

/**
 * Where a plain move of the door's centre ends whatever floor it starts on:
 * the point of the polygon the core picks for the centre, or for the ground
 * under it when the centre is more than 7y over its polygon. Null when
 * neither has a polygon within 7y.
 */
export function doorFloor(nav: NavGraph, door: TriggerVolume): Point | null {
  const at = nav.corePoly(door);
  if (at && at.dist <= FAR_FROM_POLY) return at.pt;
  const ground = groundUnder(nav, door);
  if (ground === undefined) return null;
  const g = nav.corePoly({ x: door.x, y: door.y, z: ground });
  return g && g.dist <= FAR_FROM_POLY ? g.pt : null;
}

/** A point of the straight walk from `a` to `b`, on the mesh all the way, that stands inside the volume by the margin, or null. */
function walkInside(nav: NavGraph, door: TriggerVolume, a: Point, b: Point): Point | null {
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  const n = Math.max(1, Math.ceil(len / 0.5));
  let z = a.z;
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    const x = a.x + (b.x - a.x) * t;
    const y = a.y + (b.y - a.y) * t;
    const hs = nav.heightsAt(x, y).filter((h) => Math.abs(h - z) <= 1.5);
    if (!hs.length) return null;
    z = hs.reduce((p, h) => (Math.abs(h - z) < Math.abs(p - z) ? h : p));
    if (insideTrigger(door, { x, y, z }, -INSIDE_MARGIN)) return { x, y, z };
  }
  return null;
}
