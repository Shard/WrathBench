import { describe, expect, test } from "bun:test";
import { PIN_SCALE_MIN, proximityScale, proximityScales } from "../src/lib/mapview";

describe("proximityScale", () => {
  const full = 40;

  test("far apart is full size", () => {
    expect(proximityScale(full, full)).toBe(1);
    expect(proximityScale(500, full)).toBe(1);
    expect(proximityScale(Infinity, full)).toBe(1);
  });

  test("touching or on top of each other is never below half", () => {
    expect(PIN_SCALE_MIN).toBe(0.5);
    for (const d of [0, 1, full / 4, full / 2]) expect(proximityScale(d, full)).toBe(PIN_SCALE_MIN);
    for (let d = 0; d <= full; d += 0.5) expect(proximityScale(d, full)).toBeGreaterThanOrEqual(PIN_SCALE_MIN);
  });

  test("monotonic and continuous in the distance", () => {
    let prev = proximityScale(0, full);
    for (let d = 0.25; d <= full * 1.5; d += 0.25) {
      const s = proximityScale(d, full);
      expect(s).toBeGreaterThanOrEqual(prev);
      expect(s - prev).toBeLessThan(0.05);
      prev = s;
    }
  });

  test("a degenerate reach scales nothing", () => {
    expect(proximityScale(0, 0)).toBe(1);
    expect(proximityScale(Number.NaN, full)).toBe(1);
  });
});

describe("proximityScales", () => {
  test("a lone pin and pins far apart stay full size", () => {
    expect(proximityScales([{ sx: 0, sy: 0, r: 20 }], 4)).toEqual([1]);
    expect(proximityScales([{ sx: 0, sy: 0, r: 20 }, { sx: 200, sy: 0, r: 20 }], 4)).toEqual([1, 1]);
  });

  test("a stack shrinks to the floor, and a pin is scaled by its nearest neighbour", () => {
    const s = proximityScales(
      [
        { sx: 0, sy: 0, r: 20 },
        { sx: 1, sy: 0, r: 20 },
        { sx: 300, sy: 0, r: 20 },
      ],
      4,
    );
    expect(s).toEqual([PIN_SCALE_MIN, PIN_SCALE_MIN, 1]);
  });

  test("two pins at the floor do not overlap", () => {
    const r = 20;
    const margin = 4;
    // The farthest apart two pins can be and still sit at the floor.
    const d = (2 * r + margin) * PIN_SCALE_MIN;
    const [a, b] = proximityScales([{ sx: 0, sy: 0, r }, { sx: d, sy: 0, r }], margin);
    expect(a).toBe(PIN_SCALE_MIN);
    expect(r * a! + r * b!).toBeLessThanOrEqual(d);
  });
});
