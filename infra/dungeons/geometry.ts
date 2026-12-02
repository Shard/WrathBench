/**
 * The geometry a party's staging spots are checked by, shared by the dungeon
 * generator (which places them) and the tests (which hold every party
 * scenario to the same rules): an area trigger's volume and whether a point
 * is in it, and the facing from a spot toward the trigger.
 */

export type Point = { x: number; y: number; z: number };

/** An area trigger's volume: a sphere, or the oriented box `Position::IsWithinBox` tests (`yaw` its orientation). */
export type TriggerVolume = Point & { id: number; map: number } & ({ radius: number } | { box: { length: number; width: number; height: number; yaw: number } });

/**
 * Whether `p` is inside the trigger's volume grown by `margin` yards on every
 * side: a sphere's radius in three dimensions (`AreaTrigger` radius checks,
 * `IsInDist`), or the box's half extents about its centre along its yaw, its
 * height about the centre's z (`IsWithinBox`).
 */
export function insideTrigger(t: TriggerVolume, p: Point, margin = 0): boolean {
  if ("radius" in t) return Math.hypot(p.x - t.x, p.y - t.y, p.z - t.z) <= t.radius + margin;
  const b = t.box;
  const dx = p.x - t.x;
  const dy = p.y - t.y;
  const c = Math.cos(-b.yaw);
  const s = Math.sin(-b.yaw);
  return Math.abs(dx * c - dy * s) <= b.length / 2 + margin && Math.abs(dx * s + dy * c) <= b.width / 2 + margin && Math.abs(p.z - t.z) <= b.height / 2 + margin;
}

/** Facing from one point toward another, in [0, 2*PI): atan2(dy, dx), +x east and +y north, as the client and the core store it. */
export function facing(from: { x: number; y: number }, to: { x: number; y: number }): number {
  const o = Math.atan2(to.y - from.y, to.x - from.x);
  return o < 0 ? o + 2 * Math.PI : o;
}
