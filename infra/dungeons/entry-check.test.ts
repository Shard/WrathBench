/**
 * The entry check (`entry-check.ts`) and the navmesh graph it reads
 * (`navgraph.ts`), on synthetic mmtiles written as the core's generator lays
 * them out, and the generator's use of it: spots stand only where one plain
 * move of the door's centre enters, on the floor under the door when the
 * landing's is not joined to it.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { derive, kitFlies } from "./derive";
import { judgeSpot, plainMove } from "./entry-check";
import type { TriggerVolume } from "./geometry";
import { threatsAt, type Spawn } from "./hostiles";
import { AREA_FLAG_NEED_FLY, corpseRun, ghostGraveyard, type GraveyardLink, type GraveyardRow } from "./corpse-run";
import { NavGraph, closestOnPoly, type NavPoly, type P3 } from "./navgraph";
import { mmtile as tile, type Rect } from "./mesh-fixture";
import { HOMEBINDS, type DungeonOverride } from "./overrides";
import { GUARD_MARGIN, nearGuard, type GuardVerdict } from "./route-guard";
import type { Sources } from "./sources";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A client data directory holding map 571's one tile (x and y between 0 and 533 are grid 31, 31). */
function client(rects: readonly Rect[]): string {
  const dir = mkdtempSync(join(tmpdir(), "wb-navgraph-"));
  dirs.push(dir);
  mkdirSync(join(dir, "mmaps"));
  writeFileSync(join(dir, "mmaps", "5713131.mmtile"), tile(rects));
  return dir;
}

/** A door at x 100, y 100, a sphere of 5 over the floor; the landing's floor east of it, the door's own floor under it. */
const DOOR: TriggerVolume = { id: 10, map: 571, x: 100, y: 100, z: 101, radius: 5 };
const doorFloor: Rect = { x0: 85, x1: 107, y0: 80, y1: 120, z: 100 };
const landing: Rect = { x0: 107, x1: 140, y0: 80, y1: 120, z: 100 };
/** The two floors joined along x 107 (the door's edge 1 to the landing's edge 3), or with no link between them. */
const joined = [
  { ...doorFloor, links: [0, 2, 0, 0] },
  { ...landing, links: [0, 0, 0, 1] },
];
const apart = [doorFloor, landing];

describe("the navmesh graph", () => {
  test("reads a tile's polygons, their heights and their links", () => {
    const nav = new NavGraph(client(joined), 571);
    expect(nav.heightsAt(100, 100)).toEqual([100]);
    expect(nav.heightsAt(200, 100)).toEqual([]);
    const a = nav.corePoly({ x: 100, y: 100, z: 103 })!;
    const b = nav.corePoly({ x: 120, y: 100, z: 100 })!;
    expect(a.pt).toEqual({ x: 100, y: 100, z: 100 });
    expect(nav.hops(a.poly, b.poly)).toBe(1);
    expect(nav.onIsland(b.poly, a.poly)).toBe(false);
  });

  test("a point off a polygon is nearest its outline at the detail surface's height there, as Detour's closestPointOnDetailEdges reads it", () => {
    // A 10y square whose corners stand at z 0, with a detail vertex 1y lower midway along its x 10 side.
    const [a, b, c, d, m]: P3[] = [{ x: 0, y: 0, z: 0 }, { x: 10, y: 0, z: 0 }, { x: 10, y: 10, z: 0 }, { x: 0, y: 10, z: 0 }, { x: 10, y: 5, z: -1 }];
    const poly = { pts: [a, b, c, d], tris: [[a, b, m], [a, m, c], [a, c, d]], minX: 0, maxX: 10, minY: 0, maxY: 10, minZ: -1, maxZ: 0 } as unknown as NavPoly;
    expect(closestOnPoly(poly, { x: 12, y: 5, z: 0 })).toEqual({ pt: { x: 10, y: 5, z: -1 }, over: false });
    expect(closestOnPoly(poly, { x: 12, y: 7.5, z: 0 }).pt.z).toBeCloseTo(-0.5);
    // Over the polygon it is the point itself on the surface; with no detail mesh, the outline's own heights.
    expect(closestOnPoly(poly, { x: 5, y: 5, z: 3 })).toMatchObject({ over: true, pt: { x: 5, y: 5 } });
    expect(closestOnPoly({ ...poly, tris: [] }, { x: 12, y: 5, z: 0 }).pt).toEqual({ x: 10, y: 5, z: 0 });
  });

  test("two floors with no link: each a closed island to the other", () => {
    const nav = new NavGraph(client(apart), 571);
    const a = nav.corePoly({ x: 100, y: 100, z: 100 })!;
    const b = nav.corePoly({ x: 120, y: 100, z: 100 })!;
    expect(nav.hops(b.poly, a.poly)).toBeNull();
    expect(nav.onIsland(b.poly, a.poly)).toBe(true);
  });
});

describe("one plain move of the door's centre", () => {
  test("enters from a floor joined to the door's", () => {
    const nav = new NavGraph(client(joined), 571);
    expect(judgeSpot(nav, DOOR, { x: 120, y: 100, z: 100.3 })).toMatchObject({ ok: true, sure: true });
  });

  test("ends path_incomplete from a floor not joined to the door's, past the 7y the walk may end short of it", () => {
    const nav = new NavGraph(client(apart), 571);
    const v = judgeSpot(nav, DOOR, { x: 120, y: 100, z: 100.3 });
    expect(v).toMatchObject({ ok: false, sure: false });
    expect(v.why).toStartWith("path_incomplete: ");
  });

  test("ends at the reachable floor nearest the centre when the door's floor is an island within 7y, and enters if that is inside", () => {
    const near = [{ ...doorFloor, x1: 103 }, { ...landing, x0: 104 }];
    const nav = new NavGraph(client(near), 571);
    const m = plainMove(nav, { x: 120, y: 100, z: 100.3 }, DOOR);
    expect(m.status).toBe("arrived");
    expect(m.why).toContain("on an island the start is not on");
    expect(judgeSpot(nav, DOOR, { x: 120, y: 100, z: 100.3 }).ok).toBe(true);
  });

  test("a centre far over the floor is walked at the ground under it; a floor under the volume's bottom is never inside", () => {
    const nav = new NavGraph(client(joined), 571);
    const high: TriggerVolume = { id: 11, map: 571, x: 100, y: 100, z: 112, box: { length: 6, width: 6, height: 26, yaw: 0 } };
    const m = plainMove(nav, { x: 120, y: 100, z: 100.3 }, high);
    expect(m.why).toStartWith("the request is 12y over the ground under it");
    expect(judgeSpot(nav, high, { x: 120, y: 100, z: 100.3 })).toMatchObject({ ok: true, sure: true });
    const above: TriggerVolume = { ...high, box: { length: 6, width: 6, height: 20, yaw: 0 } };
    expect(judgeSpot(nav, above, { x: 120, y: 100, z: 100.3 })).toMatchObject({ ok: false });
    const edge: TriggerVolume = { ...high, box: { length: 6, width: 6, height: 24.6, yaw: 0 } };
    expect(judgeSpot(nav, edge, { x: 120, y: 100, z: 100.3 })).toMatchObject({ ok: true, sure: false });
  });
});

/** The drop guard's verdicts, as route-guard.cpp prints them. */
const refused: GuardVerdict = { status: "drop", rounds: 3, replan: "drop", drop: { x: -4441.5, y: -1629.7, z: 97.6, dz: 5.3 }, points: [[0, 0, 82], [1, 1, 114.7]] };
const passes = (slack: number): GuardVerdict => ({ status: "ok", rounds: 0, closest: { x: 110, y: 100, z: 100, dz: 2.5, slack } });

describe("one plain move of the door's centre, under the module's drop guard", () => {
  const spot = { x: 120, y: 100, z: 100.3 };

  test("fails however it ends when the guard refuses its route, and asks the guard about the request the walk is planned to", () => {
    const nav = new NavGraph(client(joined), 571);
    const asked: unknown[] = [];
    const v = judgeSpot(nav, DOOR, spot, DOOR, (from, to) => (asked.push([from, to]), refused));
    expect(v).toMatchObject({ ok: false, sure: false });
    expect(v.why).toStartWith("drop: ");
    expect(v.why).toContain("a climb of 5.3y in one step from (-4441.5, -1629.7, 97.6), the route rising to z 114.7");
    expect(asked).toEqual([[spot, DOOR]]);
  });

  test("a route the module has none for is path_incomplete", () => {
    const nav = new NavGraph(client(joined), 571);
    const v = judgeSpot(nav, DOOR, spot, DOOR, () => ({ status: "no_route", why: "no_route" }));
    expect(v).toMatchObject({ ok: false });
    expect(v.why).toStartWith("path_incomplete: ");
  });

  test("a route the guard passes by under its margin enters, steep, for a smoke to vouch for; by more, it enters sure", () => {
    const nav = new NavGraph(client(joined), 571);
    expect(nearGuard(passes(-(GUARD_MARGIN - 0.1)))).toBe(true);
    const steep = judgeSpot(nav, DOOR, spot, DOOR, () => passes(-0.4));
    expect(steep).toMatchObject({ ok: true, sure: false, steep: true });
    expect(steep.why).toContain(`passes the drop guard by under ${GUARD_MARGIN}y`);
    const sure = judgeSpot(nav, DOOR, spot, DOOR, () => passes(-GUARD_MARGIN - 0.5));
    expect(sure).toMatchObject({ ok: true, sure: true });
    expect(sure.steep).toBeUndefined();
  });
});

/** The derivation's synthetic instance (generate.test.ts's), its door and landing moved onto the tile, with the graph. */
function sources(rects: readonly Rect[]): Sources {
  return {
    triggers: [
      { id: 10, map: 571, x: 100, y: 100, z: 101, radius: 5, length: 0, width: 0, height: 0, orientation: 0 },
      { id: 11, map: 900, x: 0, y: 0, z: 0, radius: 0, length: 4, width: 10, height: 8, orientation: 0 },
    ],
    teleports: [
      { id: 10, map: 900, x: 5, y: 0, z: 0, o: 0 },
      { id: 11, map: 571, x: 125, y: 100, z: 100, o: 0 },
    ],
    encounters: [{ id: 2, map: 900, difficulty: 0, order: 1, name: "Last" }],
    credits: [{ entry: 2, creditType: 0, creditEntry: 502, lastEncounterDungeon: 77 }],
    access: [{ id: 5, map: 900, difficulty: 0, minLevel: 70, minAvgItemLevel: 0 }],
    accessReqs: [],
    maps: new Map([[900, { id: 900, name: "The Test Vault", instanceType: 1, expansion: 2 }]]),
    maxPlayers: () => 5,
    tele: [{ id: 1, name: "Dalaran", map: 571, x: 5800, y: 600, z: 660 }],
    lfg: [],
    lfgEntrances: [],
    creatureName: () => "The Vault Lord",
    creatureRank: () => 1,
    creatureLevel: () => 82,
    itemName: () => null,
    areaAt: () => 4000,
    zoneOf: () => 65,
    meshAt: (_map, x, y) => (x >= 85 && x <= 140 && y >= 80 && y <= 120 ? [100] : []),
    navGraph: (() => {
      const nav = new NavGraph(client(rects), 571);
      return () => nav;
    })(),
  };
}
const OVERRIDE: DungeonOverride = { id: "test-vault", map: 900, staged: "test-vault-door", place: "in the test fields", from: "the test fields" };

describe("the generator's spots", () => {
  test("stand round the way out's landing when its floor is joined to the door's", () => {
    const d = derive(OVERRIDE, sources(joined), HOMEBINDS);
    expect(d.scenario.partySpots![0]).toMatchObject({ x: 125, y: 100 });
    expect(d.dungeon.note).toContain("the anchor of the staging spots");
    expect(d.unvouched).toBeUndefined();
  });

  test("stand on the floor under the door when the landing's is not joined to it, outside the trigger, and the campaign is unchanged", () => {
    const d = derive(OVERRIDE, sources(apart), HOMEBINDS);
    const nav = sources(apart).navGraph!(571);
    for (const p of d.scenario.partySpots!) {
      expect(p.x).toBeLessThan(107);
      expect(Math.hypot(p.x - 100, p.y - 100, p.z - 101)).toBeGreaterThan(7);
      expect(judgeSpot(nav, DOOR, p).ok).toBe(true);
    }
    expect(d.dungeon.note).toContain("the staging spots stand instead on the floor under the entrance");
    expect(d.scenario.description).toContain("on the floor under The Test Vault's entrance trigger");
    expect(d.campaign).toEqual(derive(OVERRIDE, sources(joined), HOMEBINDS).campaign);
  });

  test("stand on the floor under the door when the guard refuses, or passes only by under its margin, every route from the landing's", () => {
    const nav = sources(joined).navGraph!(571);
    for (const fromLanding of [refused, passes(-0.2)]) {
      const s: Sources = { ...sources(joined), routeGuard: () => (from) => (from.x > 107 ? fromLanding : passes(-3)) };
      const d = derive(OVERRIDE, s, HOMEBINDS);
      for (const p of d.scenario.partySpots!) {
        expect(p.x).toBeLessThan(107);
        expect(judgeSpot(nav, DOOR, p).ok).toBe(true);
      }
      expect(d.dungeon.note).toContain("the staging spots stand instead on the floor under the entrance");
    }
  });

  test("stand round the landing, unvouched, when no floor holds spots a plain move enters from", () => {
    const d = derive(OVERRIDE, sources([landing]), HOMEBINDS);
    expect(d.scenario.partySpots![0]).toMatchObject({ x: 125, y: 100 });
    expect(d.unvouched).toContain("reaches no polygon within 7y");
  });
});

describe("the generator's spots and the creatures near them", () => {
  // A level-82 brute (the synthetic instance stages at 80) standing by the landing: 20y detection, two levels over,
  // no wander, so a spot keeps 20 + 2 + 5 = 27y from it.
  const brute = (over: Partial<Spawn> = {}): Spawn => ({ guid: 1, entry: 9, name: "Test Brute", map: 571, at: { x: 130, y: 100, z: 100 }, path: [], wander: 0, level: 82, detection: 20, faction: 14, unitFlags: 0, flagsExtra: 0, ...over });
  const near = (spawns: Spawn[]): Sources => ({ ...sources(joined), threats: (_map, level, _races, p) => threatsAt(spawns, p, level) });

  test("stand clear of a hostile creature by the landing, on floor a plain move of the door's centre still enters from", () => {
    const s = near([brute()]);
    const d = derive(OVERRIDE, s, HOMEBINDS);
    const nav = s.navGraph!(571);
    for (const p of d.scenario.partySpots!) {
      expect(threatsAt([brute()], p, 80)).toEqual([]);
      expect(judgeSpot(nav, DOOR, p).ok).toBe(true);
    }
    expect(d.hostile).toBeUndefined();
    expect(d.campaign).toEqual(derive(OVERRIDE, sources(joined), HOMEBINDS).campaign);
  });

  test("stand least inside a hostile's reach when the overrides accept the door's hostiles, on floor a plain move of the door's centre still enters from", () => {
    // Patrolling the whole landing, so no spot within reach is clear of it: the spots are the floor's farthest from the path.
    const patrol = brute({ path: [85, 95, 105, 115, 125, 135].flatMap((x) => [80, 100, 120].map((y) => ({ x, y, z: 100 }))) });
    const s = near([patrol]);
    const d = derive({ ...OVERRIDE, hostiles: "a test" }, s, HOMEBINDS);
    const nearest = derive(OVERRIDE, sources(joined), HOMEBINDS).scenario.partySpots!;
    const worst = (spots: readonly { x: number; y: number; z: number }[]) => Math.min(...spots.map((p) => Math.min(...threatsAt([patrol], p, 80).map((t) => t.distance - t.clearance))));
    expect(worst(d.scenario.partySpots!)).toBeGreaterThan(worst(nearest));
    const nav = s.navGraph!(571);
    for (const p of d.scenario.partySpots!) expect(judgeSpot(nav, DOOR, p).ok).toBe(true);
    expect(d.hostile).toBeUndefined();
    expect(d.dungeon.note).toContain("by the overrides: a test; of the floor searched, they are the spots least inside that reach.");
  });

  test("stand nearest the landing first when the overrides accept the door's hostiles and the floor is clear of them", () => {
    const d = derive({ ...OVERRIDE, hostiles: "a test" }, near([]), HOMEBINDS);
    expect(d.scenario.partySpots).toEqual(derive(OVERRIDE, sources(joined), HOMEBINDS).scenario.partySpots);
  });

  test("stand where they would without the clearance, and say so, when no floor within reach is clear", () => {
    const patrol = brute({ path: [85, 95, 105, 115, 125, 135].flatMap((x) => [80, 100, 120].map((y) => ({ x, y, z: 100 }))) });
    const d = derive(OVERRIDE, near([patrol]), HOMEBINDS);
    expect(d.scenario.partySpots).toEqual(derive(OVERRIDE, sources(joined), HOMEBINDS).scenario.partySpots);
    expect(d.hostile).toStartWith("no floor within 45y of the landing or the door holds 5 spots clear of the creatures");
  });
});

describe("the walk back after a wipe", () => {
  const graveyards = new Map<number, GraveyardRow>([
    [1, { id: 1, map: 571, x: 135, y: 115, z: 100 }],
    [2, { id: 2, map: 571, x: 900, y: 900, z: 100 }],
    [3, { id: 3, map: 0, x: 0, y: 0, z: 0 }],
    [4, { id: 4, map: 571, x: 130, y: 85, z: 100 }],
  ]);

  test("the graveyard is the core's: the area's link when friendly, else the zone's; of those on the corpse map, the nearest the corpse point", () => {
    const corpse = { map: 571, x: 120, y: 100 };
    const links: GraveyardLink[] = [
      { id: 2, ghostZone: 65, faction: 0 },
      { id: 1, ghostZone: 65, faction: 469 },
      { id: 4, ghostZone: 65, faction: 67 },
      { id: 3, ghostZone: 65, faction: 0 },
    ];
    expect(ghostGraveyard(links, graveyards, null, 65, corpse)?.id).toBe(1);
    expect(ghostGraveyard(links, graveyards, null, 65, corpse, 67)?.id).toBe(4);
    expect(ghostGraveyard([...links, { id: 2, ghostZone: 4000, faction: 0 }], graveyards, 4000, 65, corpse)?.id).toBe(2);
    expect(ghostGraveyard([{ id: 4, ghostZone: 4000, faction: 67 }, ...links], graveyards, 4000, 65, corpse)?.id).toBe(1);
    expect(ghostGraveyard(links, graveyards, null, 65, { map: -1, x: 0, y: 0 })?.id).toBe(3);
    expect(ghostGraveyard(links, graveyards, null, 66, corpse)).toBeNull();
  });

  test("reachable over floors joined to the door's; short, with the door's piece of the mesh, over floors that are not; a climb no client makes when the only link rises too steeply", () => {
    const from = { x: 135, y: 115, z: 100 };
    expect(corpseRun(new NavGraph(client(joined), 571), from, DOOR)).toMatchObject({ verdict: "reachable", moves: 1, polys: 2 });
    const apart_ = corpseRun(new NavGraph(client(apart), 571), from, DOOR);
    expect(apart_).toMatchObject({ verdict: "short", capped: false, doorPiece: 1 });
    const high = [
      { ...doorFloor, z: 140, links: [0, 2, 0, 0] },
      { ...landing, links: [0, 0, 0, 1] },
    ];
    expect(corpseRun(new NavGraph(client(high), 571), from, { ...DOOR, z: 141 })).toMatchObject({ verdict: "climb" });
    expect(corpseRun(new NavGraph(client(joined), 571), from, { ...DOOR, z: 160 })).toMatchObject({ verdict: "flight" });
  });

  test("the derivation notes a walk back that does not path, and nothing when it does", () => {
    const withGraves = (rects: readonly Rect[]): Sources => ({
      ...sources(rects),
      maps: new Map([[900, { id: 900, name: "The Test Vault", instanceType: 1, expansion: 2, areaTable: 65, corpse: { map: 571, x: 120, y: 100 } }]]),
      graveyards,
      graveyardLinks: [{ id: 1, ghostZone: 65, faction: 0 }],
    });
    const fine = derive(OVERRIDE, withGraves(joined), HOMEBINDS);
    expect(fine.corpse).toMatchObject({ graveyard: { id: 1 }, run: { verdict: "reachable" } });
    expect(fine.dungeon.note).toBe(derive(OVERRIDE, sources(joined), HOMEBINDS).dungeon.note);
    const cut = derive(OVERRIDE, withGraves(apart), HOMEBINDS);
    expect(cut.corpse).toMatchObject({ run: { verdict: "short" } });
    expect(cut.dungeon.note).toContain("no walk on the navmesh reaches the door: the door stands on a piece of the mesh of 1 polygons");
    expect(cut.campaign).toEqual(derive(OVERRIDE, sources(apart), HOMEBINDS).campaign);
  });

  test("where the area a member dies in carries NEED_FLY, the note says the core revives it and sends it alive, and whether the kit flies there", () => {
    const needFly = (rects: readonly Rect[], flags: number): Sources => ({
      ...sources(rects),
      maps: new Map([[900, { id: 900, name: "The Test Vault", instanceType: 1, expansion: 2, areaTable: 65, corpse: { map: 571, x: 120, y: 100 } }]]),
      graveyards,
      graveyardLinks: [{ id: 1, ghostZone: 65, faction: 0 }],
      areaFlags: (area) => (area === 4000 ? flags : 0),
    });
    const alive = derive(OVERRIDE, needFly(apart, AREA_FLAG_NEED_FLY | 0x40), HOMEBINDS);
    expect(alive.corpse).toMatchObject({ run: { verdict: "short" }, who: { alive: true, area: 4000, flies: true } });
    expect(alive.dungeon.note).toContain("A member who releases inside is revived where it died and sent alive to the graveyard (area 4000 carries AreaTable's NEED_FLY flag");
    expect(alive.dungeon.note).toContain("From there no walk on the navmesh reaches the door");
    expect(alive.dungeon.note).toContain("The staged kit flies there");
    expect(alive.campaign).toEqual(derive(OVERRIDE, sources(apart), HOMEBINDS).campaign);
    const ghost = derive(OVERRIDE, needFly(apart, 0x40), HOMEBINDS);
    expect(ghost.corpse).toMatchObject({ who: { alive: false } });
    expect(ghost.dungeon.note).toContain("From the graveyard a ghost of the party lands at");
  });

  test("the staged kit flies in Outland from 70 and in Northrend at 80 only", () => {
    expect([kitFlies(65, 530), kitFlies(70, 530), kitFlies(75, 571), kitFlies(80, 571), kitFlies(80, 0)]).toEqual([false, true, false, true, false]);
  });
});
