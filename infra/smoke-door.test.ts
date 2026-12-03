/**
 * The door-stop smoke's verdict (infra/smoke/lib/door.ts), against
 * hand-written move results: the shape a `path_incomplete` at a shut door
 * carries (wrath-mcp/module/PROTOCOL.md), and the failures a module or SDK
 * before the door test would show.
 */
import { describe, expect, test } from "bun:test";
import { judgeDoorStop } from "./smoke/lib/door";

const from = { x: -190.4, y: -446.8, z: 54.6 };
const want = { from, door: { entry: 13965, x: -191.4, y: -457.4, z: 54.4 }, standoff: { x: -190.1, y: -455.4 } };
const stopped = {
  status: "path_incomplete",
  pos: { ...from },
  reachedPos: { x: -190.2, y: -455.3, z: 54.7 },
  door: { guid: "17370386827624500", entry: 13965, x: -191.4, y: -457.4, z: 54.4 },
};

describe("judgeDoorStop", () => {
  test("a stop short of the door, the door named, nothing moved: passes", () => {
    expect(judgeDoorStop(stopped, want)).toEqual({ ok: true });
  });

  test("a walk through the door fails, saying so", () => {
    const v = judgeDoorStop({ status: "arrived", pos: { x: -189.7, y: -470, z: 54.2 } }, want);
    expect(v.ok).toBe(false);
    expect(!v.ok && v.problems).toEqual([
      "answered arrived, want path_incomplete (arrived means it walked through the shut door)",
      "no reachedPos",
      "no door named (a module or SDK before the door test)",
      "the character moved: (-189.7, -470.0, 54.2) from (-190.4, -446.8, 54.6)",
    ]);
  });

  test("another door, a stop elsewhere, or no guid each fail", () => {
    const v = judgeDoorStop({ ...stopped, reachedPos: { x: -190, y: -450, z: 54.6 }, door: { entry: 13966, x: -191.4, y: -457.4, z: 54.4 } }, want);
    expect(!v.ok && v.problems).toEqual([
      "reachedPos (-190.0, -450.0, 54.6) is 5.4y from the stand-off (-190.1, -455.4)",
      "door entry 13966, want 13965",
      "the door has no guid",
    ]);
  });
});
