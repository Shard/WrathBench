/**
 * `dungeonMarksOf` (`viewer/dungeon-marks.ts`) keeps an ended run's marks
 * once read, since they cannot change; a read that failed (a store that threw
 * mid-read) is served and never kept, or the board would read that attempt's
 * deaths and wipes off an empty record until a restart.
 */

import { describe, expect, test } from "bun:test";
import type { SegmentInfo, SessionHandle } from "@wrathbench/inspector";
import { dungeonMarksOf, type RunSessions } from "../dungeon-marks";

const T0 = Date.UTC(2030, 0, 2, 12, 0, 0);
/** Whether the fixture store throws on a read, as a store that failed mid-read does. */
const store = { failing: true, reads: 0 };

const segs = (stream: string): SegmentInfo[] => (stream === "events" || stream === "trace" ? [{ t0: T0, t1: T0 + 300_000, ref: `${stream}/0`, closed: true }] : []);
const handle = {
  id: "fixture",
  async stat() {
    return { stamp: "s", touched: 0 };
  },
  async segments(stream: string): Promise<SegmentInfo[]> {
    return segs(stream);
  },
  async read(stream: string, segments: readonly SegmentInfo[]): Promise<unknown[][]> {
    store.reads++;
    if (store.failing) throw new Error("fixture: the store failed mid-read");
    return segments.map(() =>
      stream === "events"
        ? [{ ts: T0 + 50_000, kind: "death" }, { ts: T0 + 1000, kind: "instance", event: "entered", map: 36, instanceType: 1 }]
        : [{ ts: T0, kind: "key", data: { dead: false, ghost: false, combat: false } }, { ts: T0 + 50_000, kind: "state", data: { dead: true } }],
    );
  },
} as unknown as SessionHandle;

const sessions: RunSessions = () => [{ character: "Tankfixture", handle, key: "fixture-marks\0Tankfixture" }];

describe("an ended run's marks", () => {
  test("are kept once read whole, and not when a read failed", async () => {
    const read = async () => (await dungeonMarksOf("/fixture-runs", "fixture-marks", { ended: true, character: "Tankfixture", map: 36 }, sessions))[0]!;
    const failed = await read();
    expect([failed.deaths.length, failed.fight ?? null]).toEqual([0, null]);
    // Not kept: read again once the store answers, whole this time.
    store.failing = false;
    const whole = await read();
    expect(whole.deaths).toEqual([T0 + 50_000]);
    expect(whole.fight?.flags.length).toBeGreaterThan(0);
    // And kept from here: no more reads, whatever the store does.
    const reads = store.reads;
    store.failing = true;
    expect(await read()).toBe(whole);
    expect(store.reads).toBe(reads);
  });
});
