/**
 * The session records of an invented arena match's six characters, for the
 * match replay: where each stands, its health, and when it falls, over the
 * rounds the fixture's row names (`arena-ladder.ts`). The arenas' coordinates
 * are the real ones, off AzerothCore's arena scripts; everything done in them
 * is made up.
 *
 * Each is a fan-out character's record as a run writes one, under
 * `sessions/<Character>/`: the preparation outside, the starting room for the
 * minute before the gates, the fight, and outside again.
 */

import { SessionWriter } from "@wrathbench/mcp/record";
import type { EventRow, TraceRow } from "@wrathbench/mcp/record";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { SESSIONS_DIR } from "../../runner/src/run-reader";

type Side = "a" | "b";
type Point = readonly [x: number, y: number];

/** Each arena's middle and its two gates, the first the gold side's. */
const ARENAS: Record<number, { z: number; middle: Point; gates: readonly [Point, Point] }> = {
  559: { z: 13, middle: [4055.5, 2919.7], gates: [[4023.7, 2981.8], [4090.1, 2858.4]] },
  562: { z: 5, middle: [6238.9, 263], gates: [[6299.1, 296.5], [6177.7, 227.3]] },
  572: { z: 32, middle: [1285.8, 1667.9], gates: [[1293.6, 1601.9], [1278.6, 1730.6]] },
  617: { z: 7, middle: [1291.7, 790.8], gates: [[1351, 817.2], [1232.7, 764.9]] },
  618: { z: 28, middle: [763.5, -284], gates: [[790, -284], [737, -284]] },
};
/** Where they wait between rounds. */
const OUTSIDE = { map: 0, x: -9460, y: 60, z: 56 };
const HP_MAX = 21_000;
/** In the starting room this long before the gates. */
const ROOM_MS = 55_000;

export interface TracedRound {
  map: number;
  from: number;
  to: number;
  /** The side at the first gate. */
  first: Side;
  /** Null on a round nobody won: nobody's side is wiped. */
  winner: Side | null;
}

export interface ArenaSessions {
  rosters: Record<Side, readonly { character: string; guid: string; race: number; class: number }[]>;
  runIds: Record<Side, string>;
  startedAt: number;
  endedAt: number;
  rounds: readonly TracedRound[];
  /** A character whose record stops in the middle of the second round. */
  leaves?: string;
}

function recordOf(o: ArenaSessions, side: Side, slot: number, until: number): { trace: TraceRow[]; events: EventRow[] } {
  const trace: TraceRow[] = [];
  const events: EventRow[] = [];
  const seat = slot + (side === "a" ? 0 : 3);
  const pos = (ts: number, map: number, x: number, y: number, z: number, o_: number, jump = false): void => {
    trace.push({ ts, kind: "pos", map, x, y, z, o: ((o_ % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI), ...(jump ? { data: { jump: 1 } } : {}) });
  };
  const state = (ts: number, data: Record<string, unknown>): void => {
    trace.push({ ts, kind: "state", data } as TraceRow);
  };
  const outside = (from: number, to: number): void => {
    for (let ts = from, first = true; ts < to; ts += 5_000, first = false) pos(ts, OUTSIDE.map, OUTSIDE.x + 4 * Math.cos(seat + ts / 40_000), OUTSIDE.y + 4 * Math.sin(seat + ts / 40_000), OUTSIDE.z, seat, first);
  };
  trace.push({
    ts: o.startedAt,
    kind: "key",
    map: OUTSIDE.map,
    x: OUTSIDE.x,
    y: OUTSIDE.y,
    z: OUTSIDE.z,
    o: 0,
    data: {
      hp: HP_MAX, hpMax: HP_MAX, pw: 100, pwMax: 100, pwType: slot === 2 ? 3 : 0, level: 80, xp: 0, xpMax: null, auras: [], combat: false, mounted: false, taxi: false,
      dead: false, ghost: false, resting: false, zone: null, area: null, target: null, cast: null, money: 0, equip: [], bags: [], inv: [], dur: [], quests: [], rep: [], skills: [],
    },
  } as TraceRow);
  let at = o.startedAt + 1_000;
  for (const [i, r] of o.rounds.entries()) {
    const arena = ARENAS[r.map]!;
    const enter = r.from - ROOM_MS + seat * 700;
    outside(at, enter);
    events.push({ kind: "instance", event: "entered", map: r.map, instanceType: 4, from: { map: OUTSIDE.map, instanceType: 0 }, ts: enter });
    const gate = arena.gates[side === r.first ? 0 : 1];
    const [mx, my] = arena.middle;
    const out: Point = [gate[0] - mx, gate[1] - my];
    const reach = Math.hypot(...out);
    const room = (ts: number): Point => [mx + out[0] * 1.15 - (out[1] / reach) * (slot - 1) * 4, my + out[1] * 1.15 + (out[0] / reach) * (slot - 1) * 4 + Math.sin(ts / 5_000 + seat)];
    // The fight turns about the middle: the healer hangs back toward its own gate, the others close in.
    const spot = (ts: number): Point => {
      const t = (ts - r.from) / 1000;
      const back = slot === 1 ? 0.35 : slot === 0 ? 0.18 : 0.02;
      const turn = t / (9 + slot * 3) + seat;
      const wide = 7 + slot * 2;
      return [mx + out[0] * back + wide * Math.cos(turn), my + out[1] * back + wide * Math.sin(turn)];
    };
    for (let ts = enter, first = true; ts < r.from; ts += 2_000, first = false) pos(ts, r.map, ...room(ts), arena.z, Math.atan2(-out[1], -out[0]), first);
    state(enter + 100, { hp: HP_MAX, dead: false, ghost: false });
    const length = r.to - r.from;
    // The losers fall one after another, the last as the round ends; the winners lose their rogue on odd rounds.
    const falls = r.winner === null ? null : r.winner !== side ? r.from + length * [0.72, 1, 0.55][slot]! - (slot === 1 ? 900 : 0) : slot === 2 && i % 2 === 1 ? r.from + length * 0.8 : null;
    state(r.from + 6_000, { combat: true });
    for (let ts = r.from; ts <= r.to; ts += 1_000) {
      if (falls !== null && ts >= falls) break;
      const run = Math.min(1, (ts - r.from) / 7_000);
      const [ax, ay] = room(r.from);
      const [bx, by] = spot(ts);
      pos(ts, r.map, ax + (bx - ax) * run, ay + (by - ay) * run, arena.z, Math.atan2(my - by, mx - bx));
      const f = (ts - r.from) / ((falls ?? r.to) - r.from);
      const left = falls === null ? 0.75 + 0.25 * Math.cos(ts / 7_000 + seat) : Math.max(0.06, 1 - 0.9 * f + 0.15 * Math.sin(ts / 4_000 + seat));
      if (run === 1 && (ts - r.from) % 2_000 === 0) state(ts + 10, { hp: Math.round(HP_MAX * Math.min(1, left)) });
    }
    if (falls !== null) {
      state(Math.round(falls), { hp: 0, dead: true, combat: false });
      events.push({ kind: "death", ts: Math.round(falls) });
    }
    at = r.to + 12_000 + seat * 500;
    events.push({ kind: "instance", event: "left", map: OUTSIDE.map, instanceType: 0, from: { map: r.map, instanceType: 4 }, ts: at });
    state(at, { hp: HP_MAX, dead: false, ghost: false, combat: false });
  }
  outside(at, o.endedAt);
  const kept = <T extends { ts: number }>(rows: T[]): T[] => rows.filter((x) => x.ts <= until).sort((x, y) => x.ts - y.ts);
  return { trace: kept(trace), events: kept(events) };
}

export async function writeArenaSessions(runsDir: string, o: ArenaSessions): Promise<void> {
  for (const side of ["a", "b"] as const) {
    const dir = join(runsDir, o.runIds[side]);
    // In the runner's shape: each character's own token, which only the strike reads.
    const token = (c: string): string => createHash("sha256").update(`${o.runIds[side]}-${c}-roster`).digest("hex");
    writeFileSync(join(dir, "roster.json"), JSON.stringify(o.rosters[side].map((c, i) => ({ character: c.character, account: `FXA${i + 1}`, token: token(c.character), in: false }))), { mode: 0o600 });
    for (const [slot, c] of o.rosters[side].entries()) {
      const second = o.rounds[1];
      const until = c.character === o.leaves && second !== undefined ? second.from + (second.to - second.from) * 0.4 : o.endedAt;
      let clock = o.startedAt;
      const writer = new SessionWriter({ dir: join(dir, SESSIONS_DIR, c.character), id: token(c.character).slice(0, 16), stack: { version: "fixture" }, now: () => clock, log: () => {} });
      writer.open();
      const { trace, events } = recordOf(o, side, slot, until);
      writer.ingest({
        trace: { rows: trace, dropped: 0 },
        events: { rows: events, dropped: 0 },
        nearby: { rows: [], dropped: 0, through: 0 },
        moves: [],
        character: { guid: c.guid, name: c.character, race: c.race, class: c.class },
        stream: { connected: true, events: 0, seq: 0 },
      });
      clock = until;
      await writer.close();
    }
  }
}
