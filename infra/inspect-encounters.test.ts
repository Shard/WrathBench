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
import { creatureName, DUNGEONS, ENCOUNTER_SETS } from "../runner/src/dungeons";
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
      "2030-01-02T12:00:50Z  party wipe             no boss read: trash, adds, or a boss nobody targeted",
      "deadmines              1 of 7 route bosses · Edwin VanCleef not killed · 1 wipe",
    ]);
  });

  test("a run with no target rows but the health its clients had in view (events `health`): the pull, its lowest health and its wipe", async () => {
    const runsDir = tmp("wb-inspect-encounters-");
    const run = join(runsDir, "fixture-in-view");
    const guid = String((0xf130n << 48n) | (BigInt(BOSS.entry) << 24n) | 7n);
    const hp = (s: number, hpPct: number): EventRow => ({ ts: at(s), kind: "health", guid, entry: BOSS.entry, hpPct });
    const rows = (downAt: number): TraceRow[] => [state(10, { combat: true }), state(downAt, { hp: 0, dead: true, combat: false }), state(200, { dead: false, hp: 200 })];
    // Neither selects the boss; each client reads her as she falls, the healer's a moment behind.
    await writeCharacter(run, "Tankfixture", "101", rows(50), [entered, hp(12, 97), hp(30, 71), hp(48, 38)]);
    await writeCharacter(run, "Healfixture", "102", rows(44), [entered, hp(13, 97), hp(31, 71)]);
    const lines: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]): void => void lines.push(a.join(" "));
    try {
      expect(await main(["fixture-in-view", "--runs-dir", runsDir])).toBe(0);
    } finally {
      console.log = log;
    }
    expect(lines.slice(2)).toEqual([
      `${BOSS.name.padEnd(22)} 1 pull(s): 0 kill, 1 wipe, 0 reset, 0 open · lowest 38%`,
      `2030-01-02T12:00:12Z  ${BOSS.name.padEnd(22)} pull  1  wipe at 38%    0m38s  2/2 down`,
      "deadmines              0 of 7 route bosses · Edwin VanCleef not killed · stopped on Rhahk'Zor, lowest 38% · 1 wipe",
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

  test("an encounter of several creatures is done once all of them died, one row an attempt; the dungeon line says where the run stopped", async () => {
    const runsDir = tmp("wb-inspect-encounters-");
    const run = join(runsDir, "fixture-naxx");
    const target = (entry: number, hpPct: number) => ({ target: { kind: "creature" as const, entry, hpPct } });
    const naxxKill = (s: number, entry: number): EventRow => ({ ts: at(s), kind: "kill", victimGuid: `v${entry}`, entry, rank: 3, self: false, member: true });
    const inNaxx: EventRow = { ts: at(1), kind: "instance", event: "entered", map: 533, instanceType: 2, from: { map: 571, instanceType: 0 } };
    const events = (downAt: number): EventRow[] => [
      inNaxx,
      // The first try at the Horsemen: Lady Blaumeux dies, then the raid.
      naxxKill(40, 16065),
      { ts: at(downAt), kind: "death" },
      { ts: at(200), kind: "resurrect" },
      // The second: all four.
      ...[16064, 30549, 16063, 16065].map((e, i) => naxxKill(320 + 10 * i, e)),
      { ts: at(560 + downAt - 50), kind: "death" },
    ] as EventRow[];
    const trace = (downAt: number, sights: boolean): TraceRow[] => [
      state(10, { combat: true, ...(sights ? target(16064, 100) : {}) }),
      ...(sights ? [state(12, target(16064, 80)), state(30, target(16064, 52))] : []),
      state(downAt, { hp: 0, dead: true, combat: false }),
      state(200, { dead: false, hp: 200 }),
      state(300, { combat: true, ...(sights ? target(16064, 90) : {}) }),
      state(360, { combat: false, target: null }),
      state(500, { combat: true, ...(sights ? target(15989, 100) : {}) }),
      ...(sights ? [state(510, target(15989, 90)), state(540, target(15989, 35))] : []),
      state(560 + downAt - 50, { hp: 0, dead: true, combat: false }),
      state(700, { dead: false, hp: 200 }),
    ];
    await writeCharacter(run, "Tankfixture", "101", trace(50, true), events(50));
    await writeCharacter(run, "Healfixture", "102", trace(55, false), events(55));
    const lines: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]): void => void lines.push(a.join(" "));
    const until: string[] = [];
    try {
      expect(await main(["fixture-naxx", "--runs-dir", runsDir])).toBe(0);
      console.log = (...a: unknown[]): void => void until.push(a.join(" "));
      // As the record stood after the first wipe, and partway into the second pull at the four.
      expect(await main(["fixture-naxx", "--until", "2030-01-02T12:03:00Z", "--runs-dir", runsDir])).toBe(0);
      expect(await main(["fixture-naxx", "--until", String(at(335)), "--runs-dir", runsDir])).toBe(0);
      expect(await main(["fixture-naxx", "--until", "yesterday", "--runs-dir", runsDir])).toBe(2);
    } finally {
      console.log = log;
    }
    // The four are one row: the first attempt lost though one of them died in it, the second the kill that did it.
    const four = ENCOUNTER_SETS.get(30549)!;
    const last = (entry: number): string => creatureName(entry)!.split(" ").at(-1)!;
    expect(lines).toContain(`${four.name.padEnd(22)} 2 pull(s): 1 kill, 1 wipe, 0 reset, 0 open`);
    expect(lines).toContain(`2030-01-02T12:00:10Z  ${four.name.padEnd(22)} pull  1  wipe           0m45s  2/2 down  lowest ${last(30549)} not pulled, ${last(16063)} not pulled, ${last(16064)} 52%, ${last(16065)} 0%`);
    expect(lines).toContain(`2030-01-02T12:05:00Z  ${four.name.padEnd(22)} pull  2  kill           0m50s`);
    expect(lines.filter((l) => four.members.some((m) => l.includes(creatureName(m)!)) && !l.includes("lowest"))).toEqual([]);
    expect(lines).toContain(`2030-01-02T12:08:30Z  ${"Sapphiron".padEnd(22)} pull  1  wipe at 35%    0m55s  2/2 down`);
    expect(lines.at(-1)).toBe("naxxramas              1 of 15 route bosses · Kel'Thuzad not killed · The Four Horsemen done 2030-01-02T12:05:50Z · stopped on Sapphiron, lowest 35% · 2 wipes");
    // Blaumeux died before the wipe, the other three after it: not yet all four dead together.
    expect(until.filter((l) => l.startsWith("naxxramas"))).toEqual([
      "naxxramas              0 of 15 route bosses · Kel'Thuzad not killed · stopped on The Four Horsemen, lowest not read · 1 wipe",
      "naxxramas              0 of 15 route bosses · Kel'Thuzad not killed · stopped on The Four Horsemen, lowest not read · 1 wipe",
    ]);
  });

  test("a raid released alive at once: a wipe at adds no boss is named for is listed, and the pull that killed every one is one wipe, all down", async () => {
    const runsDir = tmp("wb-inspect-encounters-");
    const run = join(runsDir, "fixture-released");
    const GLUTH = 15932;
    const ADD = 15929;
    const inNaxx: EventRow = { ts: at(1), kind: "instance", event: "entered", map: 533, instanceType: 2, from: { map: 571, instanceType: 0 } };
    const target = (entry: number, hpPct: number) => ({ target: { kind: "creature" as const, entry, hpPct } });
    const guid = String((0xf130n << 48n) | (BigInt(GLUTH) << 24n) | 9n);
    // Each falls and is sent to the graveyard alive two seconds later: never both down at once.
    const fallAt = (s: number): TraceRow[] => [state(s, { hp: 0, dead: true, combat: false }), state(s + 2, { dead: false, hp: 200 })];
    await writeCharacter(
      run,
      "Tankfixture",
      "101",
      [
        // Adds the registry names no boss: the tank falls at 20, the healer at 30.
        state(10, { combat: true, ...target(ADD, 90) }),
        ...fallAt(20),
        // The boss: 99, then 98 a moment after the healer's client read it full, then the fight.
        state(300, { combat: true, ...target(GLUTH, 99) }),
        state(306, target(GLUTH, 98)),
        state(330, target(GLUTH, 40)),
        ...fallAt(335),
        // Later trash: what the record holds after the pull.
        state(600, { combat: true, target: null }),
        state(605, { combat: false }),
      ],
      [inNaxx],
    );
    await writeCharacter(
      run,
      "Healfixture",
      "102",
      [state(10, { combat: true }), ...fallAt(30), state(300, { combat: true }), ...fallAt(340), state(600, { hp: 200 })],
      [inNaxx, { ts: at(305), kind: "health", guid, entry: GLUTH, hpPct: 100 } as EventRow],
    );
    const lines: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]): void => void lines.push(a.join(" "));
    try {
      expect(await main(["fixture-released", "--runs-dir", runsDir])).toBe(0);
    } finally {
      console.log = log;
    }
    const name = creatureName(GLUTH)!.padEnd(22);
    expect(lines.slice(2, 5)).toEqual([
      `${name} 1 pull(s): 0 kill, 1 wipe, 0 reset, 0 open · lowest 40%`,
      `2030-01-02T12:05:00Z  ${name} pull  1  wipe at 40%    0m40s  2/2 down`,
      "2030-01-02T12:00:30Z  party wipe             no boss read: trash, adds, or a boss nobody targeted",
    ]);
  });

  test("three fall to trash and are released, then the boss kills the fourth: the party wipe named for the pull, a reset or one the record ended in, and the dungeon line counts it", async () => {
    const runsDir = tmp("wb-inspect-encounters-");
    const fall = (s: number): TraceRow[] => [state(s, { hp: 0, dead: true, combat: false }), state(s + 2, { dead: false, hp: 200 })];
    /** `later`: the tank fights trash once more after, which closes the pull; without it the record ends with the pull open. */
    const write = async (runId: string, later: boolean): Promise<string[]> => {
      const run = join(runsDir, runId);
      for (const [i, name] of ["Magefixture", "Roguefixture", "Healfixture"].entries()) await writeCharacter(run, name, String(102 + i), [state(10, { combat: true }), ...fall(20 + i), state(200, { hp: 200 })], [entered]);
      await writeCharacter(run, "Tankfixture", "101", [state(10, { combat: true }), state(36, boss(99)), state(40, boss(80)), ...fall(50), ...(later ? [state(300, { combat: true, target: null }), state(305, { combat: false })] : [])], [entered]);
      const lines: string[] = [];
      const log = console.log;
      console.log = (...a: unknown[]): void => void lines.push(a.join(" "));
      try {
        expect(await main([runId, "--runs-dir", runsDir])).toBe(0);
      } finally {
        console.log = log;
      }
      return lines.slice(2);
    };
    expect(await write("fixture-open-wipe", false)).toEqual([
      `${BOSS.name.padEnd(22)} 1 pull(s): 0 kill, 0 wipe, 0 reset, 1 open · lowest 80%`,
      `2030-01-02T12:00:36Z  ${BOSS.name.padEnd(22)} pull  1  open         `,
      `2030-01-02T12:00:50Z  ${BOSS.name.padEnd(22)} pull  1  party wipe     the pull open when the record ended`,
      "deadmines              0 of 7 route bosses · Edwin VanCleef not killed · stopped on Rhahk'Zor, lowest 80% · 1 wipe",
    ]);
    expect(await write("fixture-reset-wipe", true)).toEqual([
      `${BOSS.name.padEnd(22)} 1 pull(s): 0 kill, 0 wipe, 1 reset, 0 open · lowest 80%`,
      `2030-01-02T12:00:36Z  ${BOSS.name.padEnd(22)} pull  1  reset at 80%   0m14s  1/4 down`,
      `2030-01-02T12:00:50Z  ${BOSS.name.padEnd(22)} pull  1  party wipe     the pull a reset, 1/4 down at it`,
      "deadmines              0 of 7 route bosses · Edwin VanCleef not killed · stopped on Rhahk'Zor, lowest 80% · 1 wipe",
    ]);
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
    expect(lines[5]).toBe("deadmines              1 of 7 route bosses · Edwin VanCleef not killed · 1 wipe");
    expect(lines).toHaveLength(6 + 1 + 3);
    const json = JSON.parse(lines[6]!) as Record<string, unknown>[];
    expect(json.map((e) => [e["name"], e["outcome"], "hp" in e])).toEqual([[BOSS.name, "wipe", false], [BOSS.name, "kill", false]]);
    expect(lines.slice(7)).toEqual(["no-such-run: 1 character(s), 0 that met a boss", "source    the files: the session records' trace and events", "no boss encounter"]);
  });
});
