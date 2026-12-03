/**
 * The door-stop smoke's verdict on one move past a shut door
 * (infra/smoke/door-stop.ts), kept apart so it is checked without a live
 * stack: what a `path_incomplete` at a door must carry
 * (wrath-mcp/module/PROTOCOL.md, `path_incomplete` and `WB_MOVE_RESULT`).
 *
 * The result is read as plain data, `door` included, so this holds whichever
 * SDK the checkout pins: one that predates the field reads it as missing.
 */

import { dist2d, fmt } from "./geo";

type Point = { x: number; y: number; z: number };

/** The fields of a move verdict this reads, as the wire and the SDK's results both carry them. */
export type DoorStopResult = {
  status: string;
  pos?: Point;
  reachedPos?: Point;
  door?: { guid?: unknown; entry?: unknown; x?: unknown; y?: unknown; z?: unknown };
};

export type DoorStopVerdict = { ok: true } | { ok: false; problems: string[] };

/** How far `reachedPos` may lie from the expected stand-off, across: the route's own corners move it. */
const STANDOFF_SLOP = 1.5;
/** How far the named door may lie from its spawn position. */
const DOOR_SLOP = 1;
/** How far the character may have moved on a refusal at planning. */
const STILL_SLOP = 1;

/**
 * `path_incomplete` with `reachedPos` at the stand-off short of the door,
 * `door` naming the door's entry at its position (its guid is the map's own,
 * not asserted), and the character where it stood (`from`).
 */
export function judgeDoorStop(r: DoorStopResult, want: { from: Point; door: { entry: number } & Point; standoff: { x: number; y: number } }): DoorStopVerdict {
  const problems: string[] = [];
  if (r.status !== "path_incomplete") problems.push(`answered ${r.status}, want path_incomplete (arrived means it walked through the shut door)`);
  if (!r.reachedPos) problems.push("no reachedPos");
  else if (dist2d(r.reachedPos, want.standoff) > STANDOFF_SLOP) {
    problems.push(`reachedPos ${fmt(r.reachedPos)} is ${dist2d(r.reachedPos, want.standoff).toFixed(1)}y from the stand-off ${fmt(want.standoff)}`);
  }
  const d = r.door;
  if (!d) problems.push("no door named (a module or SDK before the door test)");
  else {
    const at = typeof d.x === "number" && typeof d.y === "number" && typeof d.z === "number" ? { x: d.x, y: d.y, z: d.z } : undefined;
    if (d.entry !== want.door.entry) problems.push(`door entry ${String(d.entry)}, want ${want.door.entry}`);
    if (typeof d.guid !== "string" || d.guid === "") problems.push("the door has no guid");
    if (!at) problems.push("the door has no position");
    else if (Math.hypot(at.x - want.door.x, at.y - want.door.y, at.z - want.door.z) > DOOR_SLOP) problems.push(`door at ${fmt(at)}, want ${fmt(want.door)}`);
  }
  if (r.pos && (dist2d(r.pos, want.from) > STILL_SLOP || Math.abs(r.pos.z - want.from.z) > STILL_SLOP)) {
    problems.push(`the character moved: ${fmt(r.pos)} from ${fmt(want.from)}`);
  }
  return problems.length === 0 ? { ok: true } : { ok: false, problems };
}
