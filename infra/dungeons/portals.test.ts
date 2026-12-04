/**
 * The other portals on a staged member's walk in (`portals.ts`), on synthetic
 * trigger rows and walks: which triggers count as another way, where a walk
 * comes within the margin of one before it enters its own, and both moves a
 * member makes (the centre, and the centre the objective rounds).
 */

import { describe, expect, test } from "bun:test";
import type { Point, TriggerVolume } from "./geometry";
import { PORTAL_MARGIN, crossedPortal, moduleWalk, otherPortals, portalOnWalk, type Walker } from "./portals";
import type { TeleportRow, TriggerRow } from "./sources";

const row = (id: number, x: number, y: number, o: Partial<TriggerRow> = {}): TriggerRow => ({ id, map: 0, x, y, z: 100, radius: 8, length: 0, width: 0, height: 0, orientation: 0, ...o });
const to = (id: number, map: number, x: number, y = 0, z = 18): TeleportRow => ({ id, map, x, y, z, o: 0 });

/** The Scarlet Monastery's hall in miniature: this wing's portal, another wing's beside it, both into map 189. */
const DOOR: TriggerVolume = { id: 610, map: 0, x: 0, y: 0, z: 100, radius: 8 };
const GRAVEYARD: TriggerVolume = { id: 45, map: 0, x: 0, y: 22, z: 100, radius: 8 };
const straight: Walker = (from, end) => [from, end];
const p = (x: number, y: number, z = 100): Point => ({ x, y, z });

describe("the other portals", () => {
  test("every teleport trigger on the door's map but the door and a second trigger into the same landing: another map, or another landing on the same map", () => {
    const triggers = [row(610, 0, 0), row(45, 0, 22), row(612, -47, -18, { radius: 6 }), row(700, 40, 0), row(701, 60, 0), row(800, 5, 5, { map: 1 }), row(900, 80, 0)];
    const teleports = [to(610, 189, 855.7, 1321.5), to(45, 189, 1689, 1053.5), to(612, 189, 1610.8, -323.4), to(700, 189, 857, 1322), to(701, 36, 0), to(800, 189, 1689, 1053.5)];
    // 700 lands within 5y of the door's own landing: the same way in. 800 is on another map, 900 sends nowhere.
    expect(otherPortals(triggers, teleports, DOOR).map((v) => v.id)).toEqual([45, 612, 701]);
    expect(otherPortals(triggers, teleports, DOOR).find((v) => v.id === 612)).toEqual({ id: 612, map: 0, x: -47, y: -18, z: 100, radius: 6 });
  });

  test("a walk that passes within the margin of another portal before it enters its own is named where it first does", () => {
    // The paladin's walk: from an alcove beside the door, round through the other wing's portal, then on into its own.
    const walk = [p(4, 10), p(0, 20), p(-12, 10), p(-6, 0)];
    expect(portalOnWalk(walk, DOOR, [GRAVEYARD])).toMatchObject({ trigger: 45 });
    const hit = portalOnWalk(walk, DOOR, [GRAVEYARD])!;
    expect(Math.hypot(hit.at.x - GRAVEYARD.x, hit.at.y - GRAVEYARD.y)).toBeCloseTo(8 + PORTAL_MARGIN, 0);
    // A walk that keeps the margin is clear, and one that stands inside its own first is in before it gets there.
    expect(portalOnWalk([p(14, 4), p(6, 0)], DOOR, [GRAVEYARD])).toBeNull();
    expect(portalOnWalk([p(4, 10), p(2, 7), p(0, 20)], DOOR, [GRAVEYARD])).toBeNull();
    // Starting inside the margin is a crossing at the start; a wider margin catches a nearer miss.
    expect(portalOnWalk([p(0, 13), p(0, 0)], DOOR, [GRAVEYARD])).toMatchObject({ trigger: 45, at: { x: 0, y: 13 } });
    // 10.6y from the other portal's centre: outside its 8 and the 2y margin, inside a 4y one.
    expect(portalOnWalk([p(8, 15), p(6, 0)], DOOR, [GRAVEYARD])).toBeNull();
    expect(portalOnWalk([p(8, 15), p(6, 0)], DOOR, [GRAVEYARD], 4)).toMatchObject({ trigger: 45 });
  });

  test("a box trigger is held by its own volume; a portal far off the walk's box is not tested", () => {
    const box: TriggerVolume = { id: 46, map: 0, x: 20, y: 0, z: 100, box: { length: 4, width: 20, height: 10, yaw: 0 } };
    expect(portalOnWalk([p(30, 0), p(6, 0)], DOOR, [box])).toMatchObject({ trigger: 46 });
    expect(portalOnWalk([p(30, 20), p(10, 14)], DOOR, [box])).toBeNull();
    expect(portalOnWalk([p(30, 0), p(6, 0)], DOOR, [{ ...GRAVEYARD, y: 500 }])).toBeNull();
  });

  test("both moves a member makes are judged: the centre's, and the rounded centre's where it differs", () => {
    const door: TriggerVolume = { ...DOOR, x: 0.4, y: 0.4 };
    // A walker that goes round through the other portal only on the move to the rounded centre.
    const walker: Walker = (from, end) => (end.x === 0 ? [from, p(0, 20), end] : [from, end]);
    expect(crossedPortal(p(12, 4), door, [GRAVEYARD], walker)).toMatchObject({ trigger: 45, target: "rounded centre" });
    expect(crossedPortal(p(12, 4), door, [GRAVEYARD], straight)).toBeNull();
    expect(crossedPortal(p(12, 4), door, [], walker)).toBeNull();
  });

  test("with no navmesh the walk is the straight line to the target", () => {
    expect(moduleWalk(null, undefined)(p(1, 2), p(3, 4))).toEqual([p(1, 2), p(3, 4)]);
  });
});
