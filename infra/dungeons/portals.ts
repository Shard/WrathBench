/**
 * The other portals on a staged member's walk in: where several instance
 * triggers stand close together (the Scarlet Monastery's four wings in one
 * hall), the route a member's plain move of its own portal walks can pass
 * through another one, and the module sends `CMSG_AREATRIGGER` for the first
 * volume the walk stands in (wrath-mcp/module `CheckAreaTriggers`), so the
 * member is taken into the wrong instance. The generator (`derive.ts`) stands
 * no spot whose walk in passes within `PORTAL_MARGIN` of another portal before
 * it stands inside its own, and the door audit (`door-audit.ts`) names the
 * spots that do.
 *
 * The walk is the module's own route for the move where the drop guard is
 * compiled (`route-guard.ts`: the same smooth path the module walks, to the
 * hundredth of a yard on the moves measured), else the straight line; it is
 * judged for the move of the portal's centre and of the centre as the
 * objective rounds it, the two moves the entry check follows.
 */

import { plainMove } from "./entry-check";
import { insideTrigger, volumeOf, type Point, type TriggerVolume } from "./geometry";
import type { NavGraph } from "./navgraph";
import type { GuardVerdict } from "./route-guard";
import type { TeleportRow, TriggerRow } from "./sources";

/** How far from another portal's volume a member's walk into its own must keep: the spots' own margin from every trigger (`derive.ts` TRIGGER_MARGIN). */
export const PORTAL_MARGIN = 2;
/** How near this portal's landing another trigger's must be to count as the same way in (`derive.ts` FINDER_NEAR). */
export const SAME_LANDING = 5;
/** The step a walk is sampled at. */
const SAMPLE_STEP = 0.5;

/**
 * The teleport triggers on a portal's map that lead anywhere but where it does: `areatrigger_teleport` sends them to
 * another map, or to a landing more than `SAME_LANDING` from this one's (another wing's entrance on the same map). A
 * second trigger into the same landing is the same way in, and passing it takes a member where it was going.
 */
export function otherPortals(triggers: readonly TriggerRow[], teleports: readonly TeleportRow[], door: { id: number; map: number }): TriggerVolume[] {
  const tp = new Map(teleports.map((t) => [t.id, t]));
  const own = tp.get(door.id);
  return triggers.flatMap((t) => {
    if (t.map !== door.map || t.id === door.id) return [];
    const to = tp.get(t.id);
    if (!to) return [];
    if (own && to.map === own.map && Math.hypot(to.x - own.x, to.y - own.y, to.z - own.z) <= SAME_LANDING) return [];
    const v = volumeOf(t);
    return v ? [v] : [];
  });
}

/** How a walk is read: the module's route for a plain move from a point to a point, as points from the start. */
export type Walker = (from: Point, to: Point) => Point[];

/**
 * The walk a plain move makes: on the navmesh the module resolves the request (`plainMove`) and walks the route its
 * planner gives (`guard`, which returns the route's points); where there is no guard, or no route, the straight line.
 */
export function moduleWalk(nav: NavGraph | null, guard: ((from: Point, to: Point) => GuardVerdict) | undefined): Walker {
  return (from, to) => {
    const m = nav ? plainMove(nav, from, to) : null;
    const req = m?.status === "arrived" ? m.req : to;
    const g = nav && guard && m?.status === "arrived" ? guard(from, req) : undefined;
    if (g?.status === "ok" && g.points?.length) return g.points.map(([x, y, z]) => ({ x, y, z }));
    return [from, req];
  };
}

/** Another portal on a walk: its trigger, where the walk first comes within the margin of it, and which move. */
export type PortalCrossing = { trigger: number; at: Point; target: "centre" | "rounded centre" };

/**
 * The first other portal a walk passes within `margin` of, sampled every half yard, before the walk stands inside
 * `door` (the module fires the first volume entered); null where none.
 */
export function portalOnWalk(walk: readonly Point[], door: TriggerVolume, others: readonly TriggerVolume[], margin = PORTAL_MARGIN): { trigger: number; at: Point } | null {
  if (!others.length || !walk.length) return null;
  // Only the portals within reach of the walk's box are tested.
  const reach = (v: TriggerVolume) => ("radius" in v ? v.radius : Math.hypot(v.box.length, v.box.width, v.box.height) / 2) + margin;
  const xs = walk.map((p) => p.x);
  const ys = walk.map((p) => p.y);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const near = others.filter((v) => v.x + reach(v) >= x0 && v.x - reach(v) <= x1 && v.y + reach(v) >= y0 && v.y - reach(v) <= y1);
  if (!near.length) return null;
  const at = (q: Point) => {
    if (insideTrigger(door, q)) return "home" as const;
    const v = near.find((t) => insideTrigger(t, q, margin));
    return v ? { trigger: v.id, at: { x: q.x, y: q.y, z: q.z } } : null;
  };
  const first = at(walk[0]!);
  if (first === "home") return null;
  if (first) return first;
  for (let i = 0; i + 1 < walk.length; i++) {
    const a = walk[i]!;
    const b = walk[i + 1]!;
    const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z) / SAMPLE_STEP));
    for (let k = 1; k <= n; k++) {
      const t = k / n;
      const hit = at({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t });
      if (hit === "home") return null;
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * Whether a member standing at `spot` walks past another portal on its way into `door`: the move of the centre and,
 * where it differs, of the centre as the objective rounds it (`template.ts`); the first crossing, or null.
 */
export function crossedPortal(spot: Point, door: TriggerVolume, others: readonly TriggerVolume[], walk: Walker, margin = PORTAL_MARGIN): PortalCrossing | null {
  if (!others.length) return null;
  const rounded = { x: Math.round(door.x), y: Math.round(door.y), z: Math.round(door.z) };
  const targets: [PortalCrossing["target"], Point][] = [["centre", { x: door.x, y: door.y, z: door.z }]];
  if (rounded.x !== door.x || rounded.y !== door.y || rounded.z !== door.z) targets.push(["rounded centre", rounded]);
  for (const [target, to] of targets) {
    const hit = portalOnWalk(walk(spot, to), door, others, margin);
    if (hit) return { ...hit, target };
  }
  return null;
}
