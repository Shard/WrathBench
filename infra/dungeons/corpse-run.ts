/**
 * Can a party that wiped inside a dungeon walk back to its door? Judged
 * offline on the server's navmesh (`navgraph.ts`), for the generator's
 * per-dungeon note: never a failing check, since a wipe is the model's to
 * avoid and the spirit healer is always there.
 *
 * Where a ghost lands is the core's rule (`Graveyard::GetClosestGraveyard`,
 * after `Player::RepopAtGraveyard`): the graveyards `graveyard_zone` links to
 * the area the ghost died in, else to its zone, friendly or neutral to its
 * team; of those on the instance's corpse map (Map.dbc's corpse map and
 * point, `entrance_map`, `entrance_x`, `entrance_y`), the nearest that point
 * in 2D; else any linked one. A wipe is judged where the door lands a party.
 *
 * The walk back is the module's: a ghost walks the mesh as the living do,
 * one `move_to` at most 250 yards in a straight line (`too_far` past it), so
 * a run longer than that is several moves by design, each to a point on the
 * way; a route the core cannot plan in one search (74 polygons, the
 * module's own planner 512) is also split. A route that steps up more than
 * 2 yards at steeper than 1.2 is refused (`drop`, a climb no client makes);
 * stepping down one is a fall the module walks with `force`. The search
 * follows the mesh's links between polygons, judging each link by the rise
 * between their centres, which is coarser than the module's per-segment
 * guard: a reachable verdict is a floor, never a proof.
 *
 * Not every wipe walks back as a ghost. Where the area a member dies in
 * carries AreaTable's `AREA_FLAG_NEED_FLY` (the Tempest Keep satellites,
 * Naxxramas), the core counts it unreachable as a ghost: releasing there
 * revives the member where it died and sends it alive to the same graveyard
 * (`Player::RepopAtGraveyard`), so the way back is a living member's, who
 * may mount, and fly where the zone allows it and the staged kit carries
 * flying (`infra/fixtures/riding.ts`: Outland from 70, Northrend at 80). The
 * walk is judged the same either way; the note says who makes it.
 */

import { insideTrigger, type Point, type TriggerVolume } from "./geometry";
import { closestOnPoly, type NavGraph, type NavPoly } from "./navgraph";

/** `game_graveyard`. */
export type GraveyardRow = { id: number; map: number; x: number; y: number; z: number };
/** `graveyard_zone`: a graveyard linked to a ghost's area or zone, for a team (469 Alliance, 67 Horde, 0 both). */
export type GraveyardLink = { id: number; ghostZone: number; faction: number };
/** Map.dbc's corpse map and point for an instance (`entrance_map`, `entrance_x`, `entrance_y`); map -1 where none. */
export type CorpsePoint = { map: number; x: number; y: number };

export const ALLIANCE = 469;
/** AreaTable.dbc's `AREA_FLAG_NEED_FLY`: a member who releases in the area is revived and sent to the graveyard alive. */
export const AREA_FLAG_NEED_FLY = 0x1000;

/** Who walks back from the graveyard: a ghost, or (`AREA_FLAG_NEED_FLY`) a member the core revived, and whether its kit flies there. */
export type Returner = { alive: false } | { alive: true; area: number; flies: boolean };
/** The module's single-move cap in 2D (`too_far`). */
export const MOVE_MAX = 250;
/** The module's long planner's polygon cap (`move_long_plan`). */
export const PLAN_POLYS = 512;
/** A step up more than this, and steeper than `CLIMB_SLOPE`, is a climb no client makes (the module's `drop`). */
export const CLIMB_STEP = 2;
export const CLIMB_SLOPE = 1.2;
/** The most polygons the walk-back search visits. */
const SEARCH_MAX = 150_000;

/** The graveyard a ghost of `team` that died in `area` of `zone` inside the instance lands at, as the core picks it; null when none is linked. */
export function ghostGraveyard(links: readonly GraveyardLink[], graveyards: ReadonlyMap<number, GraveyardRow>, area: number | null, zone: number, corpse: CorpsePoint, team = ALLIANCE): GraveyardRow | null {
  const friendly = (l: GraveyardLink) => l.faction === 0 || l.faction === team;
  let linked = area === null ? [] : links.filter((l) => l.ghostZone === area);
  if (linked.length === 0 || !friendly(linked[0]!)) linked = links.filter((l) => l.ghostZone === zone);
  let near: GraveyardRow | null = null;
  let nearD = Infinity;
  let far: GraveyardRow | null = null;
  for (const l of linked) {
    const g = graveyards.get(l.id);
    if (!g || !friendly(l)) continue;
    if (corpse.map < 0 || g.map !== corpse.map || (corpse.x === 0 && corpse.y === 0)) {
      far = g;
      continue;
    }
    const d = (g.x - corpse.x) ** 2 + (g.y - corpse.y) ** 2;
    if (d < nearD) {
      nearD = d;
      near = g;
    }
  }
  return near ?? far;
}

export type CorpseRun =
  | { verdict: "reachable"; length: number; moves: number; polys: number; via: Point[] }
  | { verdict: "climb"; at: Point; rise: number; nearest: { at: Point; short: number } }
  | { verdict: "short"; nearest: { at: Point; short: number }; capped: boolean; doorPiece: number | null }
  | { verdict: "flight"; why: string }
  | { verdict: "off-mesh"; why: string };

const centre = (p: NavPoly): Point => {
  const n = p.pts.length;
  return { x: p.pts.reduce((s, q) => s + q.x, 0) / n, y: p.pts.reduce((s, q) => s + q.y, 0) / n, z: p.pts.reduce((s, q) => s + q.z, 0) / n };
};
const dist2 = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const dist3 = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/** A binary min-heap of polygons by cost. */
class Heap {
  private readonly items: [number, NavPoly][] = [];
  get size(): number {
    return this.items.length;
  }
  push(cost: number, p: NavPoly): void {
    const a = this.items;
    a.push([cost, p]);
    let i = a.length - 1;
    while (i > 0) {
      const up = (i - 1) >> 1;
      if (a[up]![0] <= a[i]![0]) break;
      [a[up], a[i]] = [a[i]!, a[up]!];
      i = up;
    }
  }
  pop(): [number, NavPoly] {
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
        if (l < a.length && a[l]![0] < a[m]![0]) m = l;
        if (r < a.length && a[r]![0] < a[m]![0]) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i]!, a[m]!];
        i = m;
      }
    }
    return top;
  }
}

/** The polygons whose surface stands inside the door's volume: where a walk back ends at the door. */
function doorPolys(nav: NavGraph, door: TriggerVolume): NavPoly[] {
  const reach = ("radius" in door ? door.radius : Math.hypot(door.box.length, door.box.width) / 2) + 1;
  const vz = "radius" in door ? door.radius + 2 : door.box.height + 2;
  return nav.polysIn(door, reach, vz).filter((p) => insideTrigger(door, closestOnPoly(p, door).pt));
}

/**
 * Search from `start` toward the door: A* over the mesh's links by the rise and run between polygon centres, a link
 * that climbs past the client's slope barred when `climbs` is false. Returns where it got: the door, or the
 * reachable polygon nearest the door's centre, and the first barred climb met on the way there.
 */
function search(nav: NavGraph, start: NavPoly, goal: ReadonlySet<NavPoly>, door: Point, climbs: boolean) {
  const cost = new Map<NavPoly, number>([[start, 0]]);
  const prev = new Map<NavPoly, NavPoly>();
  const heap = new Heap();
  heap.push(dist3(centre(start), door), start);
  let best = { poly: start, d: dist3(closestOnPoly(start, door).pt, door) };
  let barred: { at: Point; rise: number } | null = null;
  let seen = 0;
  while (heap.size && seen < SEARCH_MAX) {
    const [, p] = heap.pop();
    seen++;
    if (goal.has(p)) return { reached: p, prev, cost: cost.get(p)!, best, barred, capped: false };
    const cp = centre(p);
    const g = cost.get(p)!;
    const d = dist3(closestOnPoly(p, door).pt, door);
    if (d < best.d) best = { poly: p, d };
    for (const q of nav.neighbours(p)) {
      const cq = centre(q);
      const run = dist2(cp, cq);
      const rise = cq.z - cp.z;
      if (!climbs && rise > CLIMB_STEP && rise > CLIMB_SLOPE * run) {
        if (!barred) barred = { at: cp, rise };
        continue;
      }
      const ng = g + Math.hypot(run, rise);
      if (ng < (cost.get(q) ?? Infinity)) {
        cost.set(q, ng);
        prev.set(q, p);
        heap.push(ng + dist3(cq, door), q);
      }
    }
  }
  return { reached: null, prev, cost: 0, best, barred, capped: seen >= SEARCH_MAX };
}

/**
 * The moves a route needs, and the points each further one starts from: a new move each time the next polygon is
 * past 250y in 2D from where the move began, or past the planner's 512 polygons.
 */
function movesOf(path: readonly NavPoly[]): Point[] {
  const via: Point[] = [];
  let from = centre(path[0]!);
  let polys = 0;
  let last = from;
  for (const p of path) {
    const c = centre(p);
    polys++;
    if (dist2(from, c) > MOVE_MAX - 10 || polys > PLAN_POLYS) {
      via.push(last);
      from = last;
      polys = 1;
    }
    last = c;
  }
  return via;
}

/** How many polygons the mesh joined to the door's holds, when that piece closes within the search's reach; null when it does not. */
function pieceSize(nav: NavGraph, goal: ReadonlySet<NavPoly>): number | null {
  const seen = new Set<NavPoly>(goal);
  const open = [...goal];
  while (open.length) {
    if (seen.size >= SEARCH_MAX) return null;
    for (const q of nav.neighbours(open.pop()!)) {
      if (seen.has(q)) continue;
      seen.add(q);
      open.push(q);
    }
  }
  return seen.size;
}

/** Whether, and how, a ghost at `from` walks back to the door. */
export function corpseRun(nav: NavGraph, from: Point, door: TriggerVolume): CorpseRun {
  const goal = new Set(doorPolys(nav, door));
  if (goal.size === 0) return { verdict: "flight", why: "no walkable surface stands inside the door's volume" };
  const start = nav.corePoly(from);
  if (!start || start.dist > 7) return { verdict: "off-mesh", why: "no polygon within 7y of the graveyard" };
  const walk = search(nav, start.poly, goal, door, false);
  if (walk.reached) {
    const path: NavPoly[] = [walk.reached];
    while (path[0] !== start.poly) path.unshift(walk.prev.get(path[0]!)!);
    const via = movesOf(path);
    return { verdict: "reachable", length: Math.round(walk.cost), moves: via.length + 1, polys: path.length, via };
  }
  const nearest = { at: closestOnPoly(walk.best.poly, door).pt, short: walk.best.d };
  const climbing = search(nav, start.poly, goal, door, true);
  if (climbing.reached && walk.barred) return { verdict: "climb", at: walk.barred.at, rise: walk.barred.rise, nearest };
  return { verdict: "short", nearest, capped: walk.capped, doorPiece: pieceSize(nav, goal) };
}

const r1 = (n: number) => Math.round(n * 10) / 10;
const fmt = (p: Point) => `(${r1(p.x)}, ${r1(p.y)}, ${r1(p.z)})`;

/** One sentence for the registry's note (two where the member walking back is alive). */
export function describeCorpseRun(g: GraveyardRow, door: Point, r: CorpseRun, who: Returner = { alive: false }): string {
  const at = `(${r1(g.x)}, ${r1(g.y)}, ${r1(g.z)}) on map ${g.map}, ${Math.round(dist2(g, door))}y from the door,`;
  if (who.alive) {
    const walk = describeWalk(`From there`, r);
    const fly = who.flies ? " The staged kit flies there (infra/fixtures/riding.ts), so a member mounts and flies back." : "";
    return `A member who releases inside is revived where it died and sent alive to the graveyard (area ${who.area} carries AreaTable's NEED_FLY flag, Player::RepopAtGraveyard), at ${at} so the way back is a living member's. ${walk}${fly}`;
  }
  return describeWalk(`From the graveyard a ghost of the party lands at, ${at}`, r);
}

function describeWalk(from: string, r: CorpseRun): string {
  switch (r.verdict) {
    case "reachable":
      return `${from} the navmesh walks back into the door, about ${r.length}y${r.moves > 1 ? ` in at least ${r.moves} moves of at most ${MOVE_MAX}y` : " in one move"}.`;
    case "climb":
      return `${from} the navmesh reaches the door only up a climb no client makes (${r1(r.rise)}y steeper than ${CLIMB_SLOPE} near ${fmt(r.at)}); without it a walk back ends ${r1(r.nearest.short)}y from the door's centre, at ${fmt(r.nearest.at)}.`;
    case "short":
      return r.doorPiece !== null
        ? `${from} no walk on the navmesh reaches the door: the door stands on a piece of the mesh of ${r.doorPiece} polygons that nothing joins to the graveyard's, and the nearest a walk gets is ${r1(r.nearest.short)}y from the door's centre, at ${fmt(r.nearest.at)}.`
        : `${from} no walk on the navmesh reaches the door within the ${SEARCH_MAX} polygons searched: the nearest it gets is ${r1(r.nearest.short)}y from the door's centre, at ${fmt(r.nearest.at)}.`;
    case "flight":
      return `${from} the door is out of a walker's reach (${r.why}): the way back needs flight.`;
    case "off-mesh":
      return `${from} the walk back is not judged (${r.why}).`;
  }
}
