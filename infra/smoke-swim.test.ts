/**
 * The swim smoke's Coilfang verdicts (infra/smoke/lib/swim.ts), against
 * hand-written results: what an arrival under the surface, the breath bar, a
 * swimmer's jump, a flight into water and a drowning show, where a refused
 * line must stop, the breath left on a route, and the failures a module
 * before the water change would show.
 */
import { describe, expect, test } from "bun:test";
import {
  breathLeftMs,
  judgeArrival,
  judgeBreathRunning,
  judgeDrowning,
  judgeFlightIntoWater,
  judgeNoBreath,
  judgeNoDrowning,
  judgeRefusedAt,
  judgeSwimJump,
  type EnvDamage,
} from "./smoke/lib/swim";

const target = { x: 606, y: 6916, z: -29 };

describe("judgeArrival", () => {
  test("an arrival at the depth asked for passes", () => {
    expect(judgeArrival({ status: "arrived", position: { x: 606, y: 6916, z: -28.4 } }, target)).toEqual({ ok: true });
  });

  test("an arrival held at the surface fails, naming the height", () => {
    expect(judgeArrival({ status: "arrived", position: { x: 606, y: 6916, z: 16.7 } }, target)).toEqual({
      ok: false,
      problems: ["arrived at z 16.7, 45.7y from the z asked for (-29.0)"],
    });
  });

  test("a refused swim line fails with where it is clear", () => {
    const r = { status: "path_incomplete", swim: true, reachedPos: { x: 606, y: 6916, z: -31.4 }, position: { x: 606, y: 6916, z: 14 } };
    expect(judgeArrival(r, { ...target, z: -48.5 })).toEqual({
      ok: false,
      problems: ["answered path_incomplete (a refused swim line, clear as far as (606.0, 6916.0, -31.4)), want arrived at (606.0, 6916.0, -48.5)"],
    });
  });

  test("a mesh refusal says so, and an arrival elsewhere fails across", () => {
    const drop = judgeArrival({ status: "drop", reachedPos: { x: 741.7, y: 6835.2, z: 0.9 } }, target);
    expect(!drop.ok && drop.problems[0]).toContain("a refusal of the mesh");
    const off = judgeArrival({ status: "arrived", pos: { x: 610, y: 6916, z: -29 } }, target);
    expect(!off.ok && off.problems).toEqual(["arrived at (610.0, 6916.0, -29.0), 4.0y across from (606.0, 6916.0, -29.0)"]);
  });
});

describe("judgeRefusedAt", () => {
  // The smoke's points (CF_TUNNEL_REFUSED, CF_DEEP_REFUSED), read off a live run.
  const tunnel = { x: 613.3, y: 6910.5, z: -35.0 };

  test("a refusal at the direct line's last clear point passes, within a few yards", () => {
    expect(judgeRefusedAt({ status: "path_incomplete", swim: true, reachedPos: { x: 612.8, y: 6910.9, z: -34.4 } }, tunnel)).toEqual({ ok: true });
  });

  test("the last leg tried, far from the line toward the request, fails naming both points", () => {
    expect(judgeRefusedAt({ status: "path_incomplete", reachedPos: { x: 650.3, y: 6869.8, z: -15.4 } }, tunnel)).toEqual({
      ok: false,
      problems: ["reachedPos (650.3, 6869.8, -15.4), 58.4y from (613.3, 6910.5, -35.0) (tolerance 3y)"],
    });
  });

  test("an arrival, or a refusal with no reachedPos or no swim where swim is asked, fails", () => {
    const arrived = judgeRefusedAt({ status: "arrived", position: { x: 606, y: 6916, z: -48.5 } }, tunnel);
    expect(!arrived.ok && arrived.problems).toEqual(["answered arrived at (606.0, 6916.0, -48.5), want path_incomplete with reachedPos near (613.3, 6910.5, -35.0)"]);
    const deep = { x: 606, y: 6916, z: -31.4 };
    const bare = judgeRefusedAt({ status: "path_incomplete", reachedPos: { x: 606, y: 6916, z: -31.2 } }, deep, { swim: true });
    expect(!bare.ok && bare.problems).toEqual(["refused without swim, want the refused swim line's swim: true"]);
    const none = judgeRefusedAt({ status: "path_incomplete", swim: true }, deep, { swim: true });
    expect(!none.ok && none.problems).toEqual(["no reachedPos, want one near (606.0, 6916.0, -31.4)"]);
  });
});

describe("the breath bar", () => {
  const breath = (scale: number, max = 180_000) => [{ type: "breath", typeId: 1, value: 170_000, max, scale }];

  test("running down at 180s passes; refilling, another max or none fails", () => {
    expect(judgeBreathRunning(breath(-1))).toEqual({ ok: true });
    expect(judgeBreathRunning(breath(10))).toEqual({ ok: false, problems: ["the breath bar is refilling (scale 10), not running down"] });
    expect(judgeBreathRunning(breath(-1, 60_000))).toEqual({ ok: false, problems: ["the breath bar's max is 60000, want 180000 (WaterBreath.Timer)"] });
    expect(judgeBreathRunning([])).toEqual({ ok: false, problems: ["no breath bar (no SMSG_START_MIRROR_TIMER type 1)"] });
  });

  test("a ghost has none running; a refilling bar is not one", () => {
    expect(judgeNoBreath([])).toEqual({ ok: true });
    expect(judgeNoBreath(breath(10))).toEqual({ ok: true });
    expect(judgeNoBreath(breath(-1))).toEqual({ ok: false, problems: ["a breath bar runs (170s of 180s)"] });
  });
});

describe("breathLeftMs", () => {
  const bar = (value: number, scale: number, ts: number) => [{ type: "breath", typeId: 1, value, max: 180_000, scale, ts }];

  test("a running bar counts down from its stamp, a refilling one up, within 0 and its max", () => {
    expect(breathLeftMs(bar(170_000, -1, 1_000), 31_000)).toBe(140_000);
    expect(breathLeftMs(bar(170_000, -1, 1_000), 400_000)).toBe(0);
    expect(breathLeftMs(bar(100_000, 10, 1_000), 3_000)).toBe(120_000);
    expect(breathLeftMs(bar(100_000, 10, 1_000), 60_000)).toBe(180_000);
  });

  test("no bar is full breath; a bar stamped later than now has run none", () => {
    expect(breathLeftMs([], 5_000)).toBe(180_000);
    expect(breathLeftMs(bar(90_000, -1, 10_000), 5_000)).toBe(90_000);
  });
});

describe("judgeSwimJump", () => {
  const hint = "you are swimming, and a swimmer's jump key swims up: moveTo a point above you in the water, or on the shore, to rise. Nothing was sent.";

  test("the refusal with the move up passes", () => {
    expect(judgeSwimJump({ ok: false, status: "swimming", hint })).toEqual({ ok: true });
  });

  test("a jump sent, or the old hint, fails", () => {
    const sent = judgeSwimJump({ ok: true, status: "landed" });
    expect(!sent.ok && sent.problems[0]).toBe("jump answered landed, want the swimming refusal");
    const old = judgeSwimJump({ ok: false, status: "swimming", hint: "you are swimming: a swimmer cannot jump. Nothing was sent." });
    expect(!old.ok && old.problems).toEqual(['the hint does not point at a moveTo upward: "you are swimming: a swimmer cannot jump. Nothing was sent."']);
  });
});

describe("judgeFlightIntoWater", () => {
  const ok = {
    result: { ok: true, status: "arrived", position: { x: 606, y: 6916, z: -30 } },
    target: { x: 606, y: 6916, z: -30 },
    mounted: false,
    canFly: false,
    airborne: false,
    damage: [] as EnvDamage[],
    hpBefore: 5594,
    hpAfter: 5594,
    legMs: 12_300,
    underWater: 48.3,
  };

  test("the mount off, no flying, no hover, no fall: passes", () => {
    expect(judgeFlightIntoWater(ok)).toEqual({ ok: true });
  });

  test("a module that flew on under the water fails on every count", () => {
    const v = judgeFlightIntoWater({ ...ok, mounted: true, canFly: true, airborne: true, damage: [{ victimGuid: "1", type: 2, amount: 900, ts: 0 }], hpAfter: 4694, legMs: 5_100 });
    expect(!v.ok && v.problems).toEqual([
      "still mounted (true): the server did not remove the flying mount on entering water",
      "canFly is true, want false once the mount is off",
      "airborne is true, want false in the water",
      "the leg took 5.1s, under the 8.8s its 48y under water take at swim speed",
      "fall damage dealt: 900",
      "health 5594 -> 4694",
    ]);
  });
});

describe("judgeDrowning", () => {
  const tick = (ts: number, type = 1): EnvDamage => ({ victimGuid: "1", type, amount: 1118, ts });

  test("ticks a second apart, then death: passes", () => {
    expect(judgeDrowning([tick(0), tick(1000), tick(2010), tick(3000), tick(4005)], true)).toEqual({ ok: true });
  });

  test("no ticks, a survivor, or ticks of another kind fail", () => {
    expect(judgeDrowning([], false)).toEqual({
      ok: false,
      problems: ["0 drowning tick(s) (SMSG_ENVIRONMENTAL_DAMAGE_LOG type 1), want at least 2", "the character did not die"],
    });
    const v = judgeDrowning([tick(0), tick(5000), tick(5100, 0)], true);
    expect(!v.ok && v.problems).toEqual(["drowning ticks 5000ms apart (want about a second)", "other environmental damage: types 0"]);
  });

  test("a route under the surface with no drowning tick passes judgeNoDrowning; one tick fails it", () => {
    expect(judgeNoDrowning([tick(0, 2)])).toEqual({ ok: true });
    expect(judgeNoDrowning([tick(0), tick(1000, 2)])).toEqual({ ok: false, problems: ["1 drowning tick(s) landed (1118): the breath bar emptied on the way"] });
  });
});
