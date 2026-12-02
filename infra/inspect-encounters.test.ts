/**
 * `bun wb inspect encounters` over a fan-out run written by the stack's own
 * SessionWriter: two characters, a wipe on a boss and the pull that kills it,
 * read off the records' trace and events as the viewer's track route reads
 * them (`viewer/fight-read.ts`).
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { emptyTraceSheet, emptyTraceState, type EventRow, SessionWriter, type TraceRow } from "@wrathbench/mcp/record";
import { DUNGEONS } from "../runner/src/dungeons";
import { SESSIONS_DIR } from "../runner/src/run-reader";
import { encountersOf } from "../viewer/encounters";
import { fightTracksOfRun, formatEncounter, main } from "./inspect-encounters";
import { tempDirs } from "./temp-dirs";

const tmp = tempDirs();
const BOSS = DUNGEONS[0]!.bosses[0]!;
const T0 = Date.UTC(2030, 0, 2, 12, 0, 0);
const at = (s: number): number => T0 + s * 1000;

/** One character's record: a key at T0, then the rows given. */
async function writeCharacter(run: string, name: string, guid: string, trace: TraceRow[], events: EventRow[]): Promise<void> {
  const dir = join(run, SESSIONS_DIR, name);
  mkdirSync(dir, { recursive: true });
  let clock = T0;
  const writer = new SessionWriter({ dir, id: guid.padStart(16, "0"), stack: { version: "test" }, now: () => clock, log: () => {} });
  writer.open();
  const key: TraceRow = { ts: T0, kind: "key", map: 36, x: 1, y: 2, z: 3, o: 0, data: { ...emptyTraceState(), ...emptyTraceSheet(), hp: 200, hpMax: 200, level: 20 } };
  writer.ingest({
    trace: { rows: [key, ...trace], dropped: 0 },
    events: { rows: events, dropped: 0 },
    nearby: { rows: [], dropped: 0, through: 0 },
    moves: [],
    character: { guid, name, race: 1, class: 1 },
    stream: { connected: true, events: 1, seq: 1 },
  });
  clock = at(900);
  await writer.close();
}

const state = (s: number, data: Record<string, unknown>): TraceRow => ({ ts: at(s), kind: "state", data }) as TraceRow;
const boss = (hpPct: number): { target: { kind: "creature"; entry: number; hpPct: number } } => ({ target: { kind: "creature", entry: BOSS.entry, hpPct } });
const entered: EventRow = { ts: at(1), kind: "instance", event: "entered", map: 36, instanceType: 1, from: { map: 0, instanceType: 0 } };
const kill = (s: number): EventRow => ({ ts: at(s), kind: "kill", victimGuid: "fixture-victim", entry: BOSS.entry, rank: 1, self: false, member: true });

async function writeRun(runsDir: string, runId: string): Promise<void> {
  const run = join(runsDir, runId);
  await writeCharacter(
    run,
    "Tankfixture",
    "101",
    [
      state(10, { combat: true, ...boss(100) }),
      state(12, boss(97)),
      state(30, boss(71)),
      state(50, { hp: 0, dead: true, combat: false }),
      state(200, { dead: false, hp: 200 }),
      state(300, { combat: true, ...boss(96) }),
      state(320, boss(40)),
      state(338, boss(3)),
      state(342, { combat: false, target: null }),
    ],
    [entered, kill(340)],
  );
  // The healer never targets the boss; its record still says when it was down.
  await writeCharacter(run, "Healfixture", "102", [state(10, { combat: true }), state(44, { hp: 0, dead: true, combat: false }), state(200, { dead: false, hp: 200 }), state(300, { combat: true }), state(342, { combat: false })], [entered, kill(340)]);
}

/** A run whose characters never set a target (a program casting by guid): a party wipe, then a kill. */
async function writeUntargetedRun(runsDir: string, runId: string): Promise<void> {
  const run = join(runsDir, runId);
  const rows = (downAt: number): TraceRow[] => [
    state(10, { combat: true }),
    state(downAt, { hp: 0, dead: true, combat: false }),
    state(200, { dead: false, hp: 200 }),
    state(300, { combat: true }),
    state(372, { combat: false }),
  ];
  await writeCharacter(run, "Tankfixture", "101", rows(50), [entered, kill(370)]);
  await writeCharacter(run, "Healfixture", "102", rows(44), [entered, kill(370)]);
}

describe("inspect encounters", () => {
  test("a run with no target rows: the kill pulled where the combat began, the wipe a party wipe", async () => {
    const runsDir = tmp("wb-inspect-encounters-");
    await writeUntargetedRun(runsDir, "fixture-untargeted");
    const lines: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]): void => void lines.push(a.join(" "));
    try {
      expect(await main(["fixture-untargeted", "--runs-dir", runsDir])).toBe(0);
    } finally {
      console.log = log;
    }
    expect(lines.slice(2)).toEqual([
      `${BOSS.name.padEnd(22)} 1 pull(s): 1 kill, 0 wipe, 0 reset, 0 open · lowest 0%`,
      `2030-01-02T12:05:00Z  ${BOSS.name.padEnd(22)} pull  1  kill           1m10s  no health read, pull from combat`,
      "2030-01-02T12:00:50Z  party wipe             no boss read: trash, or a boss nobody targeted",
    ]);
  });


  test("a fan-out run's characters together: a wipe, then the kill", async () => {
    const runsDir = tmp("wb-inspect-encounters-");
    await writeRun(runsDir, "fixture-raid");
    const tracks = await fightTracksOfRun(runsDir, "fixture-raid");
    expect(tracks.map((t) => [t.character, t.fight?.sights.length, t.fight?.kills.length])).toEqual([
      ["Healfixture", 0, 1],
      ["Tankfixture", 6, 1],
    ]);
    const list = encountersOf(tracks.map((t) => t.fight));
    expect(list.map((e) => [e.attempt, e.outcome, e.pull, e.end, e.low, e.down, e.members])).toEqual([
      [1, "wipe", at(12), at(50), 71, 2, 2],
      [2, "kill", at(300), at(340), 0, 0, 2],
    ]);
    expect(formatEncounter(list[0]!)).toBe(`2030-01-02T12:00:12Z  ${BOSS.name.padEnd(22)} pull  1  wipe at 71%    0m38s  2/2 down`);
    expect(formatEncounter(list[1]!)).toBe(`2030-01-02T12:05:00Z  ${BOSS.name.padEnd(22)} pull  2  kill           0m40s`);
  });

  test("the view prints a line per boss and per pull, and --json the same without the health series", async () => {
    const runsDir = tmp("wb-inspect-encounters-");
    await writeRun(runsDir, "fixture-raid");
    const lines: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]): void => void lines.push(a.join(" "));
    try {
      expect(await main(["fixture-raid", "--runs-dir", runsDir])).toBe(0);
      expect(await main(["fixture-raid", "--runs-dir", runsDir, "--json"])).toBe(0);
      expect(await main(["no-such-run", "--runs-dir", runsDir])).toBe(0);
    } finally {
      console.log = log;
    }
    expect(lines[0]).toBe("fixture-raid: 2 character(s), 2 that met a boss");
    expect(lines[2]).toBe(`${BOSS.name.padEnd(22)} 2 pull(s): 1 kill, 1 wipe, 0 reset, 0 open · lowest 0%`);
    expect(lines).toHaveLength(5 + 1 + 3);
    const json = JSON.parse(lines[5]!) as Record<string, unknown>[];
    expect(json.map((e) => [e["name"], e["outcome"], "hp" in e])).toEqual([[BOSS.name, "wipe", false], [BOSS.name, "kill", false]]);
    expect(lines.slice(6)).toEqual(["no-such-run: 1 character(s), 0 that met a boss", "source    the files: the session records' trace and events", "no boss encounter"]);
  });
});
