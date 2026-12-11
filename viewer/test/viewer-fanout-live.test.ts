/**
 * A live fan-out run on the public map: a board's attempt (a raid eval, one
 * agent driving ten) has its characters' live positions served by a public
 * handle and carried in the publisher's `live.json`, each under its session
 * id (`<run-id>~<Character>`) with only the trace windows the bucket holds;
 * a probe's characters, and a character whose roster token the strike cannot
 * name, are in neither.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { createApi } from "../api";
import { renderSnapshot } from "../snapshot";
import { traceSegmentKey } from "../public-keys";
import type { PositionsResponse } from "../api-types";
import { writeFanoutRun } from "../../runner/test/fixtures/fanout";
import { tempDirs } from "../../runner/test/fixtures/temp-dirs";

const tempDir = tempDirs();
const T0 = 1_762_000_200_000;
/** Twelve minutes of readings, one a minute: two closed trace windows and the open one. */
const MINUTES = 12;
const NOW = T0 + MINUTES * 60_000 + 30_000;
const NAMES = ["Tankraidb", "Tankraidc", "Healraidd", "Healraide", "Healraidf", "Mageraidg", "Mageraidh", "Rogueraidi", "Palaraidj", "Priestraidk"];
const RAID = "fixture-onyxia-live";
const PROBE = "fixture-probe-live";

const tokenOf = (run: string, name: string): string => createHash("sha256").update(`${run}-${name}-roster`).digest("hex");
const characters = (names: readonly string[]) =>
  names.map((name, i) => ({
    name,
    guid: String(901 + i),
    readings: Array.from({ length: MINUTES + 1 }, (_, m) => ({ ts: T0 + m * 60_000 + i * 1000, level: 80, xp: 0, map: 249, x: -220 + i, y: -460 + m, z: -85, money: 10_000 })),
  }));

async function runs(o: { shortToken?: string } = {}): Promise<string> {
  const dir = tempDir("viewer-fanout-live-");
  const tokens = (run: string, names: readonly string[]) => Object.fromEntries(names.map((n) => [n, n === o.shortToken ? "abc123" : tokenOf(run, n)]));
  await writeFanoutRun(dir, { runId: RAID, characters: characters(NAMES), episode: "onyxia-solo", driver: "openai", live: true, tokens: tokens(RAID, NAMES) });
  await writeFanoutRun(dir, { runId: PROBE, characters: characters(NAMES.slice(0, 3)), episode: "probing", driver: "openai", live: true, tokens: tokens(PROBE, NAMES.slice(0, 3)) });
  return dir;
}

const handle = (runsDir: string, publicMode: boolean) => createApi({ runsDir, tilesDir: join(runsDir, "no-tiles"), publicMode, moduleUrl: "http://127.0.0.1:1" } as Parameters<typeof createApi>[0]);
const positionsOf = async (runsDir: string, publicMode: boolean): Promise<{ text: string; body: PositionsResponse }> => {
  const text = await (await handle(runsDir, publicMode)(new Request("http://x/api/positions"))).text();
  return { text, body: JSON.parse(text) as PositionsResponse };
};
const seatsOf = (body: PositionsResponse, run: string): string[] =>
  body.positions
    .filter((p) => p.runId.startsWith(`${run}~`))
    .map((p) => p.runId.slice(run.length + 1))
    .sort();

afterEach(() => setSystemTime());

describe("a live fan-out run's positions", () => {
  test("the private handle draws every character of both runs", async () => {
    const dir = await runs();
    setSystemTime(new Date(NOW));
    const { body } = await positionsOf(dir, false);
    expect(seatsOf(body, RAID)).toEqual([...NAMES].sort());
    expect(seatsOf(body, PROBE)).toEqual(NAMES.slice(0, 3).sort());
  });

  test("a public handle draws a board attempt's characters, each by its session id, and no probe's", async () => {
    const dir = await runs();
    setSystemTime(new Date(NOW));
    const { text, body } = await positionsOf(dir, true);
    expect(seatsOf(body, RAID)).toEqual([...NAMES].sort());
    expect(text).not.toContain(PROBE);
    for (const p of body.positions.filter((x) => x.runId.startsWith(`${RAID}~`))) {
      expect({ id: p.runId, character: p.character, map: p.map }).toEqual({ id: p.runId, character: p.runId.slice(RAID.length + 1), map: 249 });
    }
    for (const n of NAMES) expect(text).not.toContain(tokenOf(RAID, n));
    expect(text).not.toMatch(/"FAN[A-J]"/);
  });

  test("a character whose roster token the strike cannot name is left out; the other nine are drawn", async () => {
    const short = NAMES[3]!;
    const dir = await runs({ shortToken: short });
    setSystemTime(new Date(NOW));
    expect(seatsOf((await positionsOf(dir, false)).body, RAID)).toContain(short);
    const seats = seatsOf((await positionsOf(dir, true)).body, RAID);
    expect(seats).toHaveLength(9);
    expect(seats).not.toContain(short);
  });
});

describe("a live fan-out run in a publisher pass", () => {
  test("live.json carries a board attempt's characters with only the windows the pass publishes, and no probe's", async () => {
    const dir = await runs();
    setSystemTime(new Date(NOW));
    const res = await renderSnapshot({ runsDir: dir, now: NOW, fanoutPassBytes: Number.POSITIVE_INFINITY });
    const objects = new Map(res.artifacts.map((a) => [a.path, a.body]));
    const liveText = objects.get("v1/live.json")!;
    // `live.json` carries the feed as the route serves it, under `positions`.
    const live = (JSON.parse(liveText) as { positions: PositionsResponse }).positions;
    expect(seatsOf(live, RAID)).toEqual([...NAMES].sort());
    expect(liveText).not.toContain(PROBE);
    for (const n of NAMES) expect(liveText).not.toContain(tokenOf(RAID, n));
    let named = 0;
    for (const p of live.positions.filter((x) => x.runId.startsWith(`${RAID}~`))) {
      expect(p.trace).toBeDefined();
      // No open window: the public playhead never reaches one, and ten in a fight are most of the file.
      expect({ id: p.runId, tail: p.trace!.tail }).toEqual({ id: p.runId, tail: null });
      for (const t0 of p.trace!.recent) {
        named++;
        expect({ id: p.runId, t0, there: objects.has(traceSegmentKey(p.runId, t0)) }).toEqual({ id: p.runId, t0, there: true });
      }
    }
    // Two closed windows a character, every one of them in the pass.
    expect(named).toBe(NAMES.length * 2);
    // No key and no body names a probe's character.
    for (const [key, body] of objects) expect({ key, named: key.includes(`${PROBE}~`) || body.includes(`${PROBE}~`) }).toEqual({ key, named: false });
  }, 60_000);

  test("a character's window the pass does not write is not named by live.json", async () => {
    const dir = await runs();
    setSystemTime(new Date(NOW));
    // A budget of one byte: the first window crosses it, so one character's oldest window is the pass's only one.
    const res = await renderSnapshot({ runsDir: dir, now: NOW, fanoutSegmentBytes: 1, fanoutPassBytes: 1 });
    const objects = new Set(res.artifacts.map((a) => a.path));
    const live = (JSON.parse(res.artifacts.find((a) => a.path === "v1/live.json")!.body) as { positions: PositionsResponse }).positions;
    const seats = live.positions.filter((x) => x.runId.startsWith(`${RAID}~`));
    expect(seats).toHaveLength(NAMES.length);
    const recent = seats.flatMap((p) => (p.trace?.recent ?? []).map((t0) => traceSegmentKey(p.runId, t0)));
    expect(recent).toHaveLength(1);
    for (const key of recent) expect(objects.has(key)).toBe(true);
  }, 60_000);
});
