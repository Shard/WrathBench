/**
 * The record ends (`end-conditions.ts`): a quest turned in, an area entered,
 * a spell learned, a flight landed in an area and a point reached, each read
 * off the session record's own rows as the stack writes them. The definition
 * field, the one reader the live run and a reading after the fact share, the
 * live feed through `RecordSignals`, the watchdog's verdict, a party member's
 * end request carrying one, and a fixture session record read back.
 */

import { describe, expect, test } from "bun:test";
import type { EventRow, TraceRow } from "@wrathbench/mcp/record";
import { campaignDefinitionSchema, issuesOf } from "../src/campaign-def";
import { watchdogConfigSchema } from "../src/config";
import { endConditionText, endFromRecord, isEndReason, RecordEndReader, recordEndSignal, TAXI_AREA_WINDOW_MS, type EndCondition } from "../src/end-conditions";
import { readEndRequest, writeEndRequest } from "../src/end-request";
import { endFromSession, RecordSignals } from "../src/session-record";
import { Watchdogs } from "../src/watchdogs";
import { definition, oneAgentDefinition, partyDefinition } from "./fixtures/campaigns";
import { tempDirs } from "./fixtures/temp-dirs";
import { openTestSession, recordDrain } from "./fixtures/v1-session";

const tempDir = tempDirs();
const cfg = watchdogConfigSchema.parse({ idleMs: 600_000, noXpMs: null, episodeMs: 3_600_000, maxSandboxRestarts: 3 });

const issues = (end: unknown): string => {
  const parsed = campaignDefinitionSchema.safeParse({ ...definition(), stopAtLevel: null, end });
  return parsed.success ? "" : issuesOf(parsed.error);
};

/** A reader over `ends`, fed `signals` in order; the first end met. */
function read(ends: EndCondition[], rows: { stream: string; row: unknown }[]) {
  const r = new RecordEndReader(ends);
  for (const { stream, row } of rows) {
    const s = recordEndSignal(stream, row);
    if (s !== null) r.note(s);
  }
  return r.reached;
}
const ev = (row: Record<string, unknown>) => ({ stream: "events", row });
const pos = (ts: number, map: number, x: number, y: number) => ({ stream: "trace", row: { ts, kind: "pos", map, x, y, z: 0, o: 0 } });

describe("the definition's record ends", () => {
  test("each kind parses with its ids, and nothing else does", () => {
    for (const end of [[{ quest: { id: 7 } }], [{ area: { id: 131 } }], [{ spell: { id: 19740 } }], [{ taxi: { area: 38 } }], [{ reach: { map: 0, x: -5917.5, y: -266.3, radius: 10 } }]]) {
      expect([end, issues(end)]).toEqual([end, ""]);
    }
    expect(issues([{ quest: { id: 0 } }])).not.toBe("");
    expect(issues([{ taxi: { node: 8 } }])).not.toBe("");
    expect(issues([{ reach: { map: 0, x: 1, y: 2, radius: 4 } }])).not.toBe("");
    expect(issues([{ reach: { map: 0, x: 1, y: 2 } }])).not.toBe("");
  });

  test("a definition with a one-agent arm names none: one run's reading would end it on any seat's row", () => {
    const fanout = oneAgentDefinition();
    const parse = (end: unknown) => {
      const p = campaignDefinitionSchema.safeParse({ ...fanout, end });
      return p.success ? "" : issuesOf(p.error);
    };
    for (const end of [[{ quest: { id: 7 } }], [{ area: { id: 131 } }], [{ spell: { id: 1 } }], [{ taxi: { area: 38 } }], [{ reach: { map: 0, x: 0, y: 0, radius: 5 } }]]) {
      expect(parse(end)).toContain("is one agent driving every member on one run, and a quest, area, spell, taxi or reach end is one character's");
    }
    expect(parse([{ kill: { entry: 639 } }])).toBe("");
    // A party of agents is one run a member, each its own record: it may.
    const party = partyDefinition();
    expect(campaignDefinitionSchema.safeParse({ ...party, end: [{ quest: { id: 7 } }] }).success).toBe(true);
  });

  test("every kind's reason is an end reason, and each end reads in words by its ids", () => {
    for (const r of ["quest-target", "area-target", "spell-target", "taxi-target", "reach-target"]) expect(isEndReason(r)).toBe(true);
    expect(endConditionText({ quest: { id: 7 } })).toBe("quest 7 turned in");
    expect(endConditionText({ taxi: { area: 38 } })).toBe("a flight landed in area 38");
    expect(endConditionText({ reach: { map: 0, x: 1, y: 2, radius: 5 } })).toBe("within 5 yards of (1, 2) on map 0");
  });
});

describe("the reader", () => {
  test("a quest turned in, a spell learned: the id the definition names, and no other", () => {
    expect(read([{ quest: { id: 7 } }], [ev({ ts: 1, kind: "quest", id: 33 }), ev({ ts: 2, kind: "quest", id: 7 })])).toEqual({ reason: "quest-target", detail: "quest 7 turned in", observedTs: 2 });
    expect(read([{ spell: { id: 19740 } }], [ev({ ts: 1, kind: "spells_at_login", ids: [19740] }), ev({ ts: 2, kind: "spell", id: 465 })])).toBeNull();
    expect(read([{ spell: { id: 19740 } }], [ev({ ts: 3, kind: "spell", id: 19740 })])).toMatchObject({ reason: "spell-target", observedTs: 3 });
  });

  test("an area entered, as a zone or a subzone; the run's very first reading is where it stood, not an entry", () => {
    const ends = [{ area: { id: 131 } }];
    expect(read(ends, [ev({ ts: 1, kind: "zone", to: 1 }), ev({ ts: 1, kind: "area", to: 131 })])).toBeNull();
    expect(read(ends, [ev({ ts: 1, kind: "area", to: 132 }), ev({ ts: 2, kind: "area", from: 132, to: 131 })])).toMatchObject({ reason: "area-target", observedTs: 2 });
    expect(read([{ area: { id: 38 } }], [ev({ ts: 5, kind: "zone", from: 1, to: 38 })])).toMatchObject({ reason: "area-target" });
    // The zone's first reading is the zone's alone: the area's own first is still the run's first area reading.
    expect(read([{ area: { id: 1 } }], [ev({ ts: 1, kind: "area", to: 132 }), ev({ ts: 1, kind: "zone", to: 1 })])).toBeNull();
  });

  test("a restarted recorder's first reading counts: the character may have entered while none was watching", () => {
    const ends = [{ area: { id: 131 } }];
    // The run's first, then a restart (a key row restates it, the readings come again with no `from`) inside the target.
    expect(
      read(ends, [ev({ ts: 1, kind: "zone", to: 1 }), ev({ ts: 1, kind: "area", to: 132 }), ev({ ts: 500, kind: "key", state: {} }), ev({ ts: 500, kind: "zone", to: 1 }), ev({ ts: 500, kind: "area", to: 131 })]),
    ).toMatchObject({ reason: "area-target", observedTs: 500 });
  });

  test("a spell a restarted recorder's login list holds, which the run's first list did not, was learned", () => {
    const ends = [{ spell: { id: 19740 } }];
    const login = (ts: number, ids: number[]) => ev({ ts, kind: "spells_at_login", ids });
    // The first list is the baseline, even when it holds the spell: a character that knew it at the start learned nothing.
    expect(read(ends, [login(1, [635, 19740])])).toBeNull();
    expect(read(ends, [login(1, [635]), login(900, [635, 21084])])).toBeNull();
    expect(read(ends, [login(1, [635]), login(900, [635, 19740])])).toMatchObject({ reason: "spell-target", detail: "spell 19740 learned", observedTs: 900 });
    // A spell the first list held is never "learned" by a later list.
    expect(read(ends, [login(1, [19740]), login(900, [19740])])).toBeNull();
    // Nor by one the run already saw learned.
    expect(read([{ spell: { id: 465 } }], [login(1, [635]), ev({ ts: 2, kind: "spell", id: 19740 }), login(900, [635, 19740])])).toBeNull();
  });

  test("a flight landed: on the landing's own ids, or the first reading shortly after it; never on a walk in later", () => {
    const ends = [{ taxi: { area: 38 } }];
    expect(read(ends, [ev({ ts: 1, kind: "taxi" }), ev({ ts: 100, kind: "taxi_landed", zone: 38, area: 144 })])).toMatchObject({ reason: "taxi-target", observedTs: 100 });
    expect(read([{ taxi: { area: 144 } }], [ev({ ts: 100, kind: "taxi_landed", zone: 38, area: 144 })])).toMatchObject({ reason: "taxi-target" });
    // The landing read the zone it flew over; the next reading says where it is.
    expect(read(ends, [ev({ ts: 100, kind: "taxi_landed", zone: 1 }), ev({ ts: 2_000, kind: "zone", from: 1, to: 38 })])).toMatchObject({ reason: "taxi-target", observedTs: 2_000 });
    expect(read(ends, [ev({ ts: 100, kind: "taxi_landed", zone: 1 }), ev({ ts: 100 + TAXI_AREA_WINDOW_MS + 1, kind: "zone", from: 1, to: 38 })])).toBeNull();
    // A new flight starts the window again from its own landing only.
    expect(read(ends, [ev({ ts: 100, kind: "taxi_landed", zone: 1 }), ev({ ts: 200, kind: "taxi" }), ev({ ts: 300, kind: "zone", from: 1, to: 38 })])).toBeNull();
    // Walking into the zone is an area end's, not a flight's.
    expect(read(ends, [ev({ ts: 300, kind: "zone", from: 1, to: 38 })])).toBeNull();
  });

  test("a point reached: a position sample on its map within its radius on the plane", () => {
    const ends = [{ reach: { map: 0, x: 100, y: 100, radius: 10 } }];
    expect(read(ends, [pos(1, 0, 120, 100), pos(2, 1, 100, 100), pos(3, 0, 108, 105)])).toMatchObject({ reason: "reach-target", observedTs: 3 });
    expect(read(ends, [pos(1, 0, 111, 100)])).toBeNull();
    expect(read(ends, [{ stream: "trace", row: { ts: 1, kind: "flight", map: 0, x: 100, y: 100 } }])).toBeNull();
  });

  test("the first end met is the end; a reader with none reads nothing", () => {
    const ends: EndCondition[] = [{ quest: { id: 7 } }, { area: { id: 131 } }];
    expect(read(ends, [ev({ ts: 1, kind: "area", from: 1, to: 131 }), ev({ ts: 2, kind: "quest", id: 7 })])).toMatchObject({ reason: "area-target" });
    expect(read([{ level: 5 }], [ev({ ts: 1, kind: "quest", id: 7 })])).toBeNull();
  });
});

describe("the live run", () => {
  test("RecordSignals folds every row as it is written and hands the end over once; a run with none folds nothing", () => {
    const signals = new RecordSignals();
    signals.watchEnds([{ reach: { map: 0, x: 0, y: 0, radius: 5 } }]);
    // Hundreds of samples between two drains: the crossing among them is kept.
    const far = Array.from({ length: 400 }, (_, i): TraceRow => ({ ts: i, kind: "pos", map: 0, x: 1000 + i, y: 0, z: 0, o: 0 }));
    signals.onRows("trace", [...far.slice(0, 200), { ts: 200, kind: "pos", map: 0, x: 3, y: 0, z: 0, o: 0 }, ...far.slice(200)]);
    expect(signals.drainEnd()).toMatchObject({ reason: "reach-target", observedTs: 200 });
    expect(signals.drainEnd()).toBeNull();
    const none = new RecordSignals();
    none.watchEnds([{ level: 3 }]);
    none.onRows("events", [{ ts: 1, kind: "quest", id: 7 } as EventRow]);
    expect(none.drainEnd()).toBeNull();
    expect(none.counts().quests).toBe(1);
  });

  test("the watchdog ends the run on it, after a level end met in the same tick", () => {
    const w = new Watchdogs(cfg, () => 0, 0, { end: [{ quest: { id: 7 } }] });
    expect(w.check()).toBeNull();
    w.noteRecordEnd({ reason: "quest-target", detail: "quest 7 turned in", observedTs: 5 });
    expect(w.check()).toEqual({ reason: "quest-target", detail: "quest 7 turned in" });
    const both = new Watchdogs(cfg, () => 0, 0, { stopAtLevel: 3, end: [{ quest: { id: 7 } }] });
    both.noteRecordEnd({ reason: "quest-target", detail: "quest 7 turned in" });
    both.noteProgress(3, 0);
    expect(both.check()?.reason).toBe("level-target");
  });

  test("a party member's end request carries a record end to the rest", () => {
    const dir = tempDir("wb-record-end-req-");
    writeEndRequest(dir, { reason: "taxi-target", detail: "a flight landed in area 38", at: 1 });
    expect(readEndRequest(dir)).toMatchObject({ reason: "taxi-target" });
    const w = new Watchdogs(cfg, () => 0);
    w.noteEndRequest({ reason: "taxi-target", detail: "a flight landed in area 38" });
    expect(w.check()?.reason).toBe("taxi-target");
  });
});

describe("a recorded session, read after the fact", () => {
  test("meets the end on the row the live run met it on", () => {
    const runDir = tempDir("wb-record-end-session-");
    const s = openTestSession(runDir, 1_800_000_000_000);
    const t = 1_800_000_000_000;
    s.writer.ingest(
      recordDrain({
        events: [
          { ts: t + 1_000, kind: "area", to: 132 },
          { ts: t + 2_000, kind: "level", from: 1, to: 2, xp: 0 },
          { ts: t + 9_000, kind: "area", from: 132, to: 131 },
        ],
        trace: [{ ts: t + 500, kind: "pos", map: 0, x: -6115, y: 372, z: 395, o: 0 }],
      }),
    );
    s.writer.close();
    expect(endFromSession([{ area: { id: 131 } }], s.dir)).toEqual({ reason: "area-target", detail: "area 131 entered", observedTs: t + 9_000 });
    expect(endFromSession([{ level: 2 }], s.dir)).toMatchObject({ reason: "level-target" });
    expect(endFromSession([{ reach: { map: 0, x: -6115, y: 372, radius: 5 } }], s.dir)).toMatchObject({ reason: "reach-target", observedTs: t + 500 });
    expect(endFromSession([{ quest: { id: 7 } }], s.dir)).toBeNull();
    expect(endFromRecord([{ quest: { id: 7 } }], [ev({ ts: 1, kind: "quest", id: 7 })])).toMatchObject({ reason: "quest-target" });
  });
});
