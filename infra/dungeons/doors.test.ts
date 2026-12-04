/**
 * The door audit's geometry and classification (`doors.ts`), on synthetic
 * mmtiles (`mesh-fixture.ts`), model lists, Lock.dbc records and spawn rows:
 * nothing here is read from client data or the core's SQL.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Wdbc } from "../../minimap/src/dbc";
import { DoorGraph, classifyDoor, clipSegment, footprint, notShut, parseLocks, parseModelList, triggerPolys, verdictOf, type Door, type DoorClass, type GoSpawn, type ModelBounds } from "./doors";
import type { Dungeon } from "../../runner/src/dungeons";
import type { Scenario } from "../fixtures/scenarios";
import { auditDungeon, type DoorSources } from "./door-audit";
import { mmtile, type Rect } from "./mesh-fixture";
import { NavGraph } from "./navgraph";
import type { Sources } from "./sources";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A client data directory holding map 571's one tile (x and y between 0 and 533 are grid 31, 31). */
function nav(rects: readonly Rect[]): NavGraph {
  const dir = mkdtempSync(join(tmpdir(), "wb-doors-"));
  dirs.push(dir);
  mkdirSync(join(dir, "mmaps"));
  writeFileSync(join(dir, "mmaps", "5713131.mmtile"), mmtile(rects));
  return new NavGraph(dir, 571);
}

const spawn = (o: Partial<GoSpawn> = {}): GoSpawn => ({
  guid: 1,
  entry: 100,
  type: 0,
  name: "Door",
  map: 571,
  x: 25,
  y: 15,
  z: 100,
  o: 0,
  state: 1,
  spawnMask: 1,
  phaseMask: 1,
  spawnSecs: 7200,
  displayId: 7,
  size: 1,
  lockId: 0,
  flags: 0,
  ...o,
});

/** A slab 2 thick and 12 wide (model y), 7 high: with orientation 0 it runs north-south. */
const SLAB: ModelBounds = { name: "Door.m2", isWmo: false, low: { x: -1, y: -6, z: 0 }, high: { x: 1, y: 6, z: 7 } };

const cls = (how: DoorClass["how"], o: Partial<DoorClass> = {}): DoorClass => ({ how, lockId: 0, keys: [], lockpick: null, flags: 0, openers: [], why: how, ...o });
const door = (o: Partial<GoSpawn>, c: DoorClass = cls("scripted"), m: ModelBounds = SLAB): Door => {
  const s = spawn(o);
  return { spawn: s, foot: footprint(s, m), cls: c };
};

/**
 * A corridor of three rooms along x at y 10..20 (A, B, C), and a way round them to the north (G over A, H above B
 * but not touching it, I over C): A-B-C joined east-west, A-G, G-H, H-I and I-C joined.
 */
const A: Rect = { x0: 10, x1: 20, y0: 10, y1: 20, z: 100, links: [0, 2, 4, 0] };
const B: Rect = { x0: 20, x1: 30, y0: 10, y1: 20, z: 100, links: [0, 3, 0, 1] };
const C: Rect = { x0: 30, x1: 40, y0: 10, y1: 20, z: 100, links: [0, 0, 6, 2] };
const G: Rect = { x0: 10, x1: 20, y0: 20, y1: 40, z: 100, links: [1, 5, 0, 0] };
const H: Rect = { x0: 20, x1: 30, y0: 30, y1: 40, z: 100, links: [0, 6, 0, 4] };
const I: Rect = { x0: 30, x1: 40, y0: 20, y1: 40, z: 100, links: [3, 0, 0, 5] };
const corridor = [{ ...A, links: [0, 2, 0, 0] }, B, { ...C, links: [0, 0, 0, 2] }];
const withWayRound = [A, B, C, G, H, I];
const WEST = { x: 12, y: 15, z: 100 };
const EAST = { x: 38, y: 15, z: 100 };

describe("the model list and Lock.dbc", () => {
  test("reads GameObjectModels.dtree as LoadGameObjectModelList does", () => {
    const enc = new TextEncoder();
    const entry = (id: number, wmo: boolean, name: string, b: number[]) => {
      const n = enc.encode(name);
      const buf = new Uint8Array(9 + n.length + 24);
      const v = new DataView(buf.buffer);
      v.setUint32(0, id, true);
      v.setUint8(4, wmo ? 1 : 0);
      v.setUint32(5, n.length, true);
      buf.set(n, 9);
      b.forEach((f, i) => v.setFloat32(9 + n.length + i * 4, f, true));
      return buf;
    };
    const parts = [enc.encode("VMAP_4.8"), entry(394, false, "Gate.m2", [-1, -4.5, 0, 1, 4.5, 7.5]), entry(12, true, "Tower.wmo", [0, 0, 0, 2, 2, 2])];
    const all = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
    let o = 0;
    for (const p of parts) {
      all.set(p, o);
      o += p.length;
    }
    const list = parseModelList(all);
    expect(list.get(394)).toEqual({ name: "Gate.m2", isWmo: false, low: { x: -1, y: -4.5, z: 0 }, high: { x: 1, y: 4.5, z: 7.5 } });
    expect(list.get(12)?.isWmo).toBe(true);
    expect(() => parseModelList(enc.encode("NOTAVMAP"))).toThrow(/not a game object model list/);
  });

  test("reads a lock's key items, its lockpicking and its other slots", () => {
    // ID, Type[8], Index[8], Skill[8], Action[8].
    const rec = (id: number, slots: [number, number, number][]) => {
      const r = Array.from({ length: 33 }, () => 0);
      r[0] = id;
      slots.forEach(([type, index, skill], k) => {
        r[1 + k] = type;
        r[9 + k] = index;
        r[17 + k] = skill;
      });
      return r;
    };
    const rows = [rec(879, [[1, 12382, 0], [2, 1, 300], [2, 10, 0]]), rec(86, [[2, 10, 0]])];
    const d: Wdbc = { recordCount: rows.length, fieldCount: 33, recordSize: 132, u32: (r, f) => rows[r]![f]!, str: () => "" };
    const locks = parseLocks(d);
    expect(locks.get(879)).toEqual({ id: 879, keys: [12382], lockpick: 300, other: [{ lockType: 10, skill: 0 }] });
    expect(locks.get(86)).toEqual({ id: 86, keys: [], lockpick: null, other: [{ lockType: 10, skill: 0 }] });
  });
});

describe("how a door opens", () => {
  const keyLock = { id: 879, keys: [12382], lockpick: 300, other: [{ lockType: 10, skill: 0 }] };
  test("a locked door whose lock takes a key or lockpicking is keyed, its free slot no use", () => {
    expect(classifyDoor({ lockId: 879, flags: 0x22 }, keyLock, [])).toMatchObject({ how: "key", keys: [12382], lockpick: 300 });
  });
  test("an unlocked door with a slot that asks nothing opens with a click", () => {
    expect(classifyDoor({ lockId: 86, flags: 0x20 }, { id: 86, keys: [], lockpick: null, other: [{ lockType: 10, skill: 0 }] }, []).how).toBe("hand");
    expect(classifyDoor({ lockId: 0, flags: 0 }, undefined, []).how).toBe("hand");
  });
  test("a locked door no key opens is the script's, or a button's when a button's script opens it", () => {
    const free = { id: 85, keys: [], lockpick: null, other: [{ lockType: 10, skill: 0 }] };
    expect(classifyDoor({ lockId: 85, flags: 0x22 }, free, []).how).toBe("scripted");
    expect(classifyDoor({ lockId: 85, flags: 0x22 }, free, [{ source: "gameobject", entry: 101831, button: true }])).toMatchObject({ how: "button", openers: ["button 101831"] });
    expect(classifyDoor({ lockId: 85, flags: 0x22 }, free, [{ source: "creature", entry: 644, button: false }])).toMatchObject({ how: "scripted", openers: ["creature 644"] });
  });
  test("a door no player can select is the script's whatever its lock; lockpicking past the skill cap is no way in", () => {
    expect(classifyDoor({ lockId: 879, flags: 0x10 }, keyLock, []).how).toBe("scripted");
    expect(classifyDoor({ lockId: 1620, flags: 0x22 }, { id: 1620, keys: [], lockpick: 5000, other: [] }, [])).toMatchObject({ how: "scripted", why: expect.stringContaining("past any player's skill") });
    expect(classifyDoor({ lockId: 9999, flags: 0 }, undefined, []).how).toBe("scripted");
  });
});

describe("which spawns are shut, solid doors", () => {
  const models = new Map([[7, SLAB], [8, { ...SLAB, low: { x: 0, y: 0, z: 0 }, high: { x: 0, y: 0, z: 0 } }]]);
  const has = (name: string) => name === "Door.m2";
  test("a shut door with a model is one; open, despawned, other modes or phases, disabled or modelless ones are not", () => {
    expect(notShut(spawn(), models, new Set(), has)).toBeNull();
    expect(notShut(spawn({ type: 1 }), models, new Set(), has)).toMatch(/not a door/);
    expect(notShut(spawn({ state: 0 }), models, new Set(), has)).toMatch(/open/);
    expect(notShut(spawn({ spawnSecs: -7200 }), models, new Set(), has)).toMatch(/despawned/);
    expect(notShut(spawn({ spawnMask: 2 }), models, new Set(), has)).toMatch(/normal mode/);
    expect(notShut(spawn({ phaseMask: 2 }), models, new Set(), has)).toMatch(/normal phase/);
    expect(notShut(spawn(), models, new Set([100]), has)).toMatch(/disabled/);
    expect(notShut(spawn({ displayId: 9 }), models, new Set(), has)).toMatch(/no collision model/);
    expect(notShut(spawn({ displayId: 8 }), models, new Set(), has)).toMatch(/zero bounds/);
    expect(notShut(spawn(), models, new Set(), () => false)).toMatch(/\.vmo/);
  });

  test("the footprint is the bounds' long axis, scaled, turned by the orientation and moved to the spawn", () => {
    const f = footprint(spawn({ x: 25, y: 15, o: 0 }), SLAB);
    expect([f.a, f.b]).toEqual([{ x: 25, y: 9 }, { x: 25, y: 21 }]);
    expect([f.zLow, f.zHigh, f.width, f.thickness]).toEqual([100, 107, 12, 2]);
    const turned = footprint(spawn({ x: 25, y: 15, o: Math.PI / 2, size: 0.5 }), SLAB);
    expect(turned.a.x).toBeCloseTo(28);
    expect(turned.a.y).toBeCloseTo(15);
    expect(turned.b.x).toBeCloseTo(22);
    expect(turned.width).toBe(6);
  });

  test("a segment is clipped to a convex outline, boundary included, either winding", () => {
    const sq = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }];
    expect(clipSegment(sq, { x: -5, y: 5 }, { x: 15, y: 5 })).toEqual([0.25, 0.75]);
    expect(clipSegment([...sq].reverse(), { x: -5, y: 5 }, { x: 15, y: 5 })).toEqual([0.25, 0.75]);
    expect(clipSegment(sq, { x: -5, y: 15 }, { x: 15, y: 15 })).toBeNull();
  });
});

describe("routes across shut doors", () => {
  test("a door across the corridor is crossed on the way east, and its place on the route is given", () => {
    const d = door({ x: 25, y: 15 });
    const r = new DoorGraph(nav(corridor), [d]).route(WEST, { at: EAST });
    expect(r).toMatchObject({ verdict: "path", crossed: [{ door: d }] });
    if (r.verdict === "path") expect(r.crossed[0]!.along).toBe(10);
    // Back to the west room from the east one: the same door.
    expect(new DoorGraph(nav(corridor), [d]).route(EAST, { at: WEST })).toMatchObject({ verdict: "path", crossed: [{ door: d }] });
    // A point on the same side of it is reached without it.
    expect(new DoorGraph(nav(corridor), [d]).route(WEST, { at: { x: 22, y: 15, z: 100 } })).toMatchObject({ verdict: "path", crossed: [] });
    expect(new DoorGraph(nav(corridor), [d]).route(WEST, { at: { x: 28, y: 15, z: 100 } })).toMatchObject({ verdict: "path", crossed: [{ door: d }] });
  });

  test("a door that ends inside the corridor leaves a way round its end", () => {
    const short: ModelBounds = { ...SLAB, low: { x: -1, y: -3, z: 0 }, high: { x: 1, y: 3, z: 7 } };
    expect(new DoorGraph(nav(corridor), [door({ x: 25, y: 15 }, cls("scripted"), short)]).route(WEST, { at: EAST })).toMatchObject({ verdict: "path", crossed: [] });
  });

  test("a door whose bounds stand clear of a body's line over the floor does not cut it", () => {
    expect(new DoorGraph(nav(corridor), [door({ x: 25, y: 15, z: 105 })]).route(WEST, { at: EAST })).toMatchObject({ verdict: "path", crossed: [] });
    expect(new DoorGraph(nav(corridor), [door({ x: 25, y: 15, z: 92 })]).route(WEST, { at: EAST })).toMatchObject({ verdict: "path", crossed: [] });
  });

  test("a way round the door is taken, however long", () => {
    expect(new DoorGraph(nav(withWayRound), [door({ x: 25, y: 15 })]).route(WEST, { at: EAST })).toMatchObject({ verdict: "path", crossed: [] });
  });

  test("doors in series are all crossed, in the order met", () => {
    const first = door({ guid: 1, x: 22, y: 15 });
    const second = door({ guid: 2, x: 28, y: 15 });
    const r = new DoorGraph(nav(corridor), [second, first]).route(WEST, { at: EAST });
    expect(r.verdict === "path" ? r.crossed.map((c) => c.door.spawn.guid) : r).toEqual([1, 2]);
  });

  test("two doors side by side close the corridor together though neither spans it alone", () => {
    // Two halves of a gate meeting at y 15, each 6 wide: neither alone crosses the 10-wide corridor from side to side.
    const half: ModelBounds = { ...SLAB, low: { x: -1, y: -3, z: 0 }, high: { x: 1, y: 3, z: 7 } };
    const north = door({ guid: 1, x: 25, y: 18 }, cls("scripted"), half);
    const south = door({ guid: 2, x: 25, y: 12 }, cls("scripted"), half);
    // Each ends inside B (at y 15) and outside it: B is cut by neither, so the halves leave a way through the middle,
    // which a centreline test of the two models would not; the audit is a floor here, as it says.
    expect(new DoorGraph(nav(corridor), [north, south]).route(WEST, { at: EAST })).toMatchObject({ verdict: "path", crossed: [] });
  });

  test("of two ways each through a door, the one through the easier door is taken", () => {
    const keyed = door({ guid: 1, x: 25, y: 15 }, cls("key", { keys: [5] }));
    // H spans y 30..40: a door 12 long at y 35 crosses it from side to side.
    const scripted = door({ guid: 2, x: 25, y: 35 }, cls("scripted"));
    const r = new DoorGraph(nav(withWayRound), [keyed, scripted]).route(WEST, { at: EAST });
    expect(r.verdict === "path" ? r.crossed.map((c) => c.door.spawn.guid) : r).toEqual([2]);
  });

  test("a goal of polygons (a portal's volume), an unreachable goal and a start off the mesh", () => {
    const n = nav(corridor);
    const portal = { id: 1, map: 571, x: 38, y: 15, z: 101, radius: 2 };
    const polys = triggerPolys(n, portal);
    expect(polys.size).toBe(1);
    expect(new DoorGraph(n, [door({ x: 25, y: 15 })]).route(WEST, { polys, toward: portal })).toMatchObject({ verdict: "path", crossed: [{ door: { spawn: { guid: 1 } } }] });
    const apart = nav([{ ...A, links: [] }, { ...C, links: [] }]);
    expect(new DoorGraph(apart, []).route(WEST, { at: EAST })).toEqual({ verdict: "unreachable", capped: false });
    expect(new DoorGraph(apart, []).route({ x: 200, y: 200, z: 100 }, { at: EAST })).toMatchObject({ verdict: "off-mesh", which: "start" });
    // A search kept to the west room's neighbourhood does not reach the east.
    expect(new DoorGraph(n, [], (p) => p.maxX <= 30).route(WEST, { at: EAST })).toEqual({ verdict: "unreachable", capped: false });
  });
});

describe("the audit's staging spots", () => {
  test("every member's spot is walked to the entrance, and one standing past a shut door is named", () => {
    const n = nav(corridor);
    const shut = door({ x: 25, y: 15 }, cls("key", { keys: [7146], lockpick: 175 }));
    const dungeon = { id: "test-vault", name: "The Test Vault", kind: "dungeon", size: 5, map: 900, entrance: { trigger: 1, map: 571, x: 38, y: 15, z: 101, radius: 2 }, exit: { trigger: 2, x: 0, y: 0, z: 0 }, level: 80, staged: "test-vault-door", bosses: [], end: 1, note: "" } as unknown as Dungeon;
    const at = (x: number) => ({ map: 571, zone: 65, x, y: 15, z: 100, o: 0 });
    const scenario = { partySpots: [at(34), at(12), at(33)], position: at(34), keys: [7146] } as unknown as Scenario;
    const sources = { teleports: [{ id: 1, map: 900, x: 5, y: 0, z: 0, o: 0 }], navGraph: () => n, maps: new Map() } as unknown as Sources;
    const doorSources: DoorSources = { doorsOn: () => ({ doors: [shut], passed: [] }), spawnsOn: () => [], spawnsOf: () => [], droppers: () => [], skipped: 0 };
    const r = auditDungeon(dungeon, scenario, sources, doorSources);
    expect(r.routes.map((x) => [x.what, x.route.verdict === "path" ? x.route.crossed.length : x.route.verdict])).toEqual([
      ["staging spot 0 to the entrance", 0],
      ["staging spot 1 to the entrance", 1],
      ["staging spot 2 to the entrance", 0],
    ]);
    expect(r.pastDoor).toEqual([1]);
    expect(r.verdict).toBe("key carried (7146); staged off the approach's side of a shut door: member 1 of 3");
  });

  test("with the graveyard's walk in read, a member past the door it meets on the way is named, and none on its side", () => {
    const n = nav(corridor);
    const shut = door({ x: 25, y: 15 }, cls("key", { keys: [7146], lockpick: 175 }));
    const dungeon = { id: "test-vault", name: "The Test Vault", kind: "dungeon", size: 5, map: 900, entrance: { trigger: 1, map: 571, x: 38, y: 15, z: 101, radius: 2 }, exit: { trigger: 2, x: 0, y: 0, z: 0 }, level: 80, staged: "test-vault-door", bosses: [], end: 1, note: "" } as unknown as Dungeon;
    const at = (x: number) => ({ map: 571, zone: 65, x, y: 15, z: 100, o: 0 });
    // The graveyard is in the west room: a player arrives through the door, so the spots stand west of it.
    const sources = {
      teleports: [{ id: 1, map: 900, x: 5, y: 0, z: 0, o: 0 }],
      navGraph: () => n,
      maps: new Map(),
      areaAt: () => 10,
      zoneOf: () => 10,
      graveyards: new Map([[3, { id: 3, map: 571, x: 11, y: 15, z: 100 }]]),
      graveyardLinks: [{ id: 3, ghostZone: 10, faction: 0 }],
    } as unknown as Sources;
    const doorSources: DoorSources = { doorsOn: () => ({ doors: [shut], passed: [] }), spawnsOn: () => [], spawnsOf: () => [], droppers: () => [], skipped: 0 };
    const past = auditDungeon(dungeon, { partySpots: [at(34), at(12), at(33)], position: at(34), keys: [7146] } as unknown as Scenario, sources, doorSources);
    expect(past.pastDoor).toEqual([0, 2]);
    const before = auditDungeon(dungeon, { partySpots: [at(12), at(14), at(16)], position: at(12), keys: [7146] } as unknown as Scenario, sources, doorSources);
    expect(before.pastDoor).toEqual([]);
  });

  test("a member whose walk into the entrance passes another portal before it is named", () => {
    const n = nav(corridor);
    const dungeon = { id: "test-vault", name: "The Test Vault", kind: "dungeon", size: 5, map: 900, entrance: { trigger: 1, map: 571, x: 38, y: 15, z: 101, radius: 2 }, exit: { trigger: 2, x: 0, y: 0, z: 0 }, level: 80, staged: "test-vault-door", bosses: [], end: 1, note: "" } as unknown as Dungeon;
    const at = (x: number) => ({ map: 571, zone: 65, x, y: 15, z: 100, o: 0 });
    const trigger = (id: number, x: number, radius: number) => ({ id, map: 571, x, y: 15, z: 100, radius, length: 0, width: 0, height: 0, orientation: 0 });
    // Another wing's portal in the corridor at x 28, leading to another map: a member west of it walks through it first.
    const sources = {
      triggers: [trigger(1, 38, 2), trigger(5, 28, 1)],
      teleports: [{ id: 1, map: 900, x: 5, y: 0, z: 0, o: 0 }, { id: 5, map: 901, x: 0, y: 0, z: 0, o: 0 }],
      navGraph: () => n,
      maps: new Map(),
    } as unknown as Sources;
    const doorSources: DoorSources = { doorsOn: () => ({ doors: [], passed: [] }), spawnsOn: () => [], spawnsOf: () => [], droppers: () => [], skipped: 0 };
    const r = auditDungeon(dungeon, { partySpots: [at(34), at(12), at(33)], position: at(34) } as unknown as Scenario, sources, doorSources);
    expect(r.otherPortal.map((c) => [c.spot, c.trigger])).toEqual([[1, 5]]);
    expect(r.verdict).toBe("open route; staged where the walk in passes within 2y of another portal: member 1 (trigger 5, to the centre) of 3");
    // A trigger into the entrance's own landing is the same way in.
    const same = { ...sources, teleports: [{ id: 1, map: 900, x: 5, y: 0, z: 0, o: 0 }, { id: 5, map: 900, x: 5, y: 1, z: 0, o: 0 }] } as unknown as Sources;
    expect(auditDungeon(dungeon, { partySpots: [at(34), at(12), at(33)], position: at(34) } as unknown as Scenario, same, doorSources).otherPortal).toEqual([]);
  });
});

describe("the verdict", () => {
  const key = (guid: number, keys: number[], lockpick: number | null, openers: string[] = []) => door({ guid }, cls("key", { keys, lockpick, openers }));
  test("open, by hand, scripted, key carried, and needs a key", () => {
    expect(verdictOf([], []).verdict).toBe("open route");
    expect(verdictOf([door({}, cls("hand"))], []).verdict).toBe("doors open by hand only");
    expect(verdictOf([door({}, cls("hand")), door({ guid: 2 }, cls("button"))], []).verdict).toBe("scripted doors only");
    expect(verdictOf([key(1, [12382], 300), door({ guid: 2 }, cls("scripted"))], [12382]).verdict).toBe("key carried (12382), scripted doors otherwise");
    const v = verdictOf([key(1, [12382], 300), key(1, [12382], 300), key(2, [11602], null)], [12382]);
    expect(v.verdict).toBe("needs key 11602");
    expect(v.needs.map((n) => n.door.spawn.guid)).toEqual([2]);
    expect(verdictOf([key(3, [18268], 200)], [18266]).verdict).toBe("needs key 18268 or lockpick 200");
    // A key a creature inside gives up on the way is the party's.
    expect(verdictOf([key(3, [18268], 200), key(4, [18266], null)], [18266], [18268])).toEqual({ verdict: "key carried (18266), key found inside (18268)", needs: [] });
    expect(verdictOf([key(4, [42482], 365, ["button 193020"])], []).verdict).toBe("needs key 42482 or lockpick 365, or the script that opens it (button 193020)");
  });
});
