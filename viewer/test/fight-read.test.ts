/**
 * `fightTrackOf` (`viewer/fight-read.ts`) reads a record a few segments at a
 * time and folds each chunk in, so what it holds at once is bounded by the
 * chunk, not by the record's length: a long 0.5 freeplay run's trace read
 * whole was millions of rows, which ran the public publisher out of memory.
 * Over a record of many segments it must still give exactly what `fightOf`
 * gives over every row at once, equal timestamps included, and a read that
 * fails part-way must leave that stream with nothing, as a whole read did.
 */

import { describe, expect, test } from "bun:test";
import type { SegmentInfo, SessionHandle } from "@wrathbench/inspector";
import { BOSS_ENTRIES } from "../../runner/src/dungeons";
import { fightOf, type FightEventRow, type FightTraceRow } from "../encounters";
import { FIGHT_READ_SEGMENTS, fightTrackOf } from "../fight-read";

const BOSS = [...BOSS_ENTRIES][0]!;
const SEG = 5 * 60_000;
const T0 = Date.UTC(2030, 0, 2, 12, 0, 0);
/** Enough segments for several chunks and a short last one. */
const SEGMENTS = FIGHT_READ_SEGMENTS * 5 + 3;

type Row = { ts: number; kind: string } & Record<string, unknown>;

/** A record of `SEGMENTS` five-minute windows: a pull and a fall per window, the boss read in view at the same moments its target is. */
function record(): { trace: Row[][]; events: Row[][] } {
  const trace: Row[][] = [];
  const events: Row[][] = [];
  for (let s = 0; s < SEGMENTS; s++) {
    const t = T0 + s * SEG;
    const hp = 100 - (s % 90);
    trace.push([
      { ts: t, kind: "key", map: 533, data: { dead: false, ghost: false, combat: false, target: null } },
      { ts: t + 1000, kind: "pos", map: 533 },
      { ts: t + 2000, kind: "state", data: { combat: true, target: { kind: "creature", entry: BOSS, hpPct: hp, at: [s, s] } } },
      { ts: t + 3000, kind: "state", data: { target: { kind: "creature", entry: BOSS, hpPct: hp - 1 } } },
      { ts: t + 4000, kind: "state", data: s % 7 === 0 ? { dead: true, combat: false } : { combat: false } },
      { ts: t + 9000, kind: "state", data: { dead: false } },
    ]);
    events.push([
      // The same instant as the target's reading above: a tie the merge must order as a whole read did.
      { ts: t + 2000, kind: "health", entry: BOSS, hpPct: hp },
      { ts: t + 3000, kind: "health", entry: BOSS, hpPct: hp - 2 },
      ...(s === 0 ? [{ ts: t + 500, kind: "instance", event: "entered", instanceType: 2 }] : []),
      ...(s % 11 === 10 ? [{ ts: t + 4000, kind: "kill", entry: BOSS }] : []),
    ]);
  }
  return { trace, events };
}

/** A session handle over the rows above that records how many segments each read asked for, and can fail a chosen read of a stream. */
function handleOf(rows: { trace: Row[][]; events: Row[][] }, failAt?: { stream: "trace" | "events"; read: number }) {
  const widest = { trace: 0, events: 0 };
  const reads = { trace: 0, events: 0 };
  const segs = (stream: "trace" | "events"): SegmentInfo[] =>
    rows[stream].map((_, i) => ({ t0: T0 + i * SEG, t1: T0 + (i + 1) * SEG, ref: `${stream}/${i}`, closed: true }));
  const handle = {
    id: "fixture",
    async segments(stream: string): Promise<SegmentInfo[]> {
      return stream === "trace" || stream === "events" ? segs(stream) : [];
    },
    async read(stream: string, segments: readonly SegmentInfo[], o?: { kinds?: readonly string[] }): Promise<Row[][]> {
      if (stream !== "trace" && stream !== "events") return segments.map(() => []);
      widest[stream] = Math.max(widest[stream], segments.length);
      reads[stream]++;
      if (failAt !== undefined && failAt.stream === stream && failAt.read === reads[stream]) throw new Error("fixture: unreadable segment");
      return segments.map((seg) => {
        const i = Number(seg.ref.split("/")[1]);
        return rows[stream][i]!.filter((r) => o?.kinds === undefined || o.kinds.includes(r.kind));
      });
    },
  } as unknown as SessionHandle;
  return { handle, widest, reads };
}

const TRACE_KINDS = ["key", "state", "pos"];
const EVENT_KINDS = ["kill", "instance", "key", "health"];
const flat = (rows: Row[][], kinds: string[]): Row[] => rows.flat().filter((r) => kinds.includes(r.kind));

describe("fightTrackOf reads a record a chunk at a time", () => {
  test("no read asks for more than a chunk of segments, however long the record", async () => {
    const rows = record();
    const { handle, widest, reads } = handleOf(rows);
    await fightTrackOf("chunked", handle, false);
    expect(widest.trace).toBeLessThanOrEqual(FIGHT_READ_SEGMENTS);
    expect(widest.events).toBeLessThanOrEqual(FIGHT_READ_SEGMENTS);
    expect(reads.trace).toBe(Math.ceil(SEGMENTS / FIGHT_READ_SEGMENTS));
  });

  test("the track is the one a read of every row at once gives, ties included", async () => {
    const rows = record();
    const whole = fightOf(flat(rows.trace, TRACE_KINDS) as FightTraceRow[], flat(rows.events, EVENT_KINDS) as FightEventRow[], BOSS_ENTRIES);
    expect(whole).not.toBeNull();
    expect(whole!.sights.length).toBeGreaterThan(SEGMENTS * 3);
    expect(await fightTrackOf("same", handleOf(rows).handle, false)).toEqual(whole);
  });

  test("a stream whose read fails part-way adds nothing, as a whole read that failed did", async () => {
    const rows = record();
    const noTrace = fightOf([], flat(rows.events, EVENT_KINDS) as FightEventRow[], BOSS_ENTRIES);
    expect(await fightTrackOf("trace-fails", handleOf(rows, { stream: "trace", read: 3 }).handle, false)).toEqual(noTrace);
    const noEvents = fightOf(flat(rows.trace, TRACE_KINDS) as FightTraceRow[], [], BOSS_ENTRIES);
    expect(await fightTrackOf("events-fail", handleOf(rows, { stream: "events", read: 2 }).handle, false)).toEqual(noEvents);
  });
});

describe("fightTrackOf keeps what it read under the streams' stamps", () => {
  /** `handleOf`'s handle with a `stat` whose stamps the test moves. */
  function stamped(rows: { trace: Row[][]; events: Row[][] }, failAt?: { stream: "trace" | "events"; read: number }) {
    const inner = handleOf(rows, failAt);
    const stamps = { trace: "t1", events: "e1" };
    const handle = Object.assign(Object.create(inner.handle) as SessionHandle, {
      stat: async (stream: string) => (stream === "trace" || stream === "events" ? { stamp: stamps[stream], touched: 0 } : null),
    });
    return { handle, stamps, reads: inner.reads };
  }

  test("a session that can still change is read again only when a stream has been written", async () => {
    const rows = record();
    const { handle, stamps, reads } = stamped(rows);
    const first = await fightTrackOf("stamped", handle, false);
    const perRead = reads.trace;
    expect(await fightTrackOf("stamped", handle, false)).toBe(first);
    expect(reads.trace).toBe(perRead);
    stamps.events = "e2";
    expect(await fightTrackOf("stamped", handle, false)).toEqual(first!);
    // Every segment here is closed: the kept folds over them stand, and nothing is read again.
    expect(reads.trace).toBe(perRead);
    // Settling is a key of its own: kept whatever is written after.
    await fightTrackOf("stamped", handle, true);
    stamps.trace = "t9";
    await fightTrackOf("stamped", handle, true);
    expect(reads.trace).toBe(perRead);
  });

  test("a live record is folded from where its closed segments end: the open one and any new are read, the closed ones once", async () => {
    const all = record();
    const live = { trace: all.trace.slice(0, SEGMENTS - 2), events: all.events.slice(0, SEGMENTS - 2) };
    const stamps = { trace: "t1", events: "e1" };
    const asked: string[] = [];
    const handle = {
      id: "live",
      async stat(stream: string) {
        return stream === "trace" || stream === "events" ? { stamp: stamps[stream], touched: 0 } : null;
      },
      async segments(stream: "trace" | "events"): Promise<SegmentInfo[]> {
        // The newest segment is the one still being written.
        return live[stream].map((_, i, list) => ({ t0: T0 + i * SEG, t1: T0 + (i + 1) * SEG, ref: `${stream}/${i}`, closed: i < list.length - 1 }));
      },
      async read(stream: "trace" | "events", segments: readonly SegmentInfo[], o?: { kinds?: readonly string[] }): Promise<Row[][]> {
        if (stream === "trace") asked.push(...segments.map((g) => g.ref));
        return segments.map((g) => live[stream][Number(g.ref.split("/")[1])]!.filter((r) => o?.kinds === undefined || o.kinds.includes(r.kind)));
      },
    } as unknown as SessionHandle;
    const whole = (rows: { trace: Row[][]; events: Row[][] }) => fightOf(flat(rows.trace, TRACE_KINDS) as FightTraceRow[], flat(rows.events, EVENT_KINDS) as FightEventRow[], BOSS_ENTRIES);
    expect(await fightTrackOf("live", handle, false)).toEqual(whole(live));
    expect(asked).toHaveLength(SEGMENTS - 2);
    // The open segment grows and a new one opens: the closed ones are not read again, and the track is still a whole read's.
    asked.length = 0;
    live.trace = all.trace.slice(0, SEGMENTS - 1);
    live.events = all.events.slice(0, SEGMENTS - 1);
    stamps.trace = "t2";
    expect(await fightTrackOf("live", handle, false)).toEqual(whole(live));
    expect(asked).toEqual([`trace/${SEGMENTS - 3}`, `trace/${SEGMENTS - 2}`]);
    asked.length = 0;
    live.trace = all.trace;
    live.events = all.events;
    stamps.trace = "t3";
    expect(await fightTrackOf("live", handle, false)).toEqual(whole(all));
    expect(asked).toEqual([`trace/${SEGMENTS - 2}`, `trace/${SEGMENTS - 1}`]);
  });

  test("a read that failed part-way is served and not kept", async () => {
    const rows = record();
    const { handle, reads } = stamped(rows, { stream: "trace", read: 2 });
    await fightTrackOf("failed-once", handle, false);
    const after = reads.trace;
    // The stamps have not moved, but the failure was not kept: read again, and whole this time.
    const whole = fightOf(flat(rows.trace, TRACE_KINDS) as FightTraceRow[], flat(rows.events, EVENT_KINDS) as FightEventRow[], BOSS_ENTRIES);
    expect(await fightTrackOf("failed-once", handle, false)).toEqual(whole);
    expect(reads.trace).toBeGreaterThan(after);
  });
});
