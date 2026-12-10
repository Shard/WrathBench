/**
 * Sealing in the collector's passes (`collector/src/sealed.ts`): which series
 * a pass seals (ended and paused runs once quiet, never a live one), that a
 * paused run resumed is brought back into the tables by its first write and
 * sealed again at its next pause, and that a one-shot replay seals what it
 * filled.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Trajectory } from "../../runner/src/trajectory";
import { recordDrain, recordedMove, traceOfReading, writeReadings, type TestSession } from "../../runner/test/fixtures/v1-session";
import { Collector } from "../src/collector";
import { readConfig } from "../src/config";
import { OffsetStore } from "../src/offsets";
import { dirBodyStore, type BodyStore } from "../src/body-store";
import { SEAL_QUIET_MS, SEAL_RETRY_MS } from "../src/sealed";
import { markFilled, openStoreForWrite, sqliteSink, WriterLease } from "../src/sqlite-store";
import { sqliteRunStore } from "../../viewer/sqlite-store";

const roots: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "collector-sealed-"));
  roots.push(d);
  return d;
};
afterAll(() => {
  for (const d of roots) rmSync(d, { recursive: true, force: true });
});

const T0 = 1_762_000_000_000;
type How = "ended" | "paused" | "live";
async function writeRun(runsDir: string, runId: string, how: How): Promise<TestSession> {
  const dir = join(runsDir, runId);
  const traj = new Trajectory(dir, { now: () => T0 });
  await traj.writeMeta({ runId, harnessVersion: "h", startedAt: T0, config: { runId, driver: "openai", model: "m", race: 1, class: 1, character: "Sealwick" } as never });
  traj.append({ t: "request", turn: 1, ts: T0 + 100, messages: [{ role: "user", content: "go" }] });
  if (how === "ended") await traj.setTermination(runId, "episode-elapsed" as never, "done");
  if (how === "paused") await traj.setPause(runId, "operator" as never, "test");
  traj.close();
  const s = writeReadings(dir, [
    { ts: T0 + 1_000, level: 2, xp: 5, map: 0, x: 1, y: 1, z: 1, money: 1, carried: [[0, 2001, 1, "Invented Spoon", 1]] },
    { ts: T0 + 61_000, level: 3, xp: 9, map: 0, x: 2, y: 2, z: 1, money: 4, carried: [[0, 2002, 2, "Invented Fork", 1]] },
  ]);
  s.writer.ingest(recordDrain({ moves: [recordedMove({ ts: T0 + 1_500, moveId: 1, map: 0, x: 3, y: 4, z: 5 })] }));
  return s;
}

/** The trajectory's mtime pushed back past the quiet window, as an hour of nobody writing would leave it. */
function quieten(runsDir: string, runId: string, now: number): void {
  const old = (now - SEAL_QUIET_MS - 60_000) / 1000;
  utimesSync(join(runsDir, runId, "trajectory.jsonl"), old, old);
}

function sealedOf(path: string): Record<string, boolean> {
  const db = new Database(path, { readonly: true });
  try {
    const rows = db.query("SELECT run_id, sealed_at FROM series ORDER BY run_id").all() as { run_id: string; sealed_at: number | null }[];
    return Object.fromEntries(rows.map((r) => [r.run_id, r.sealed_at !== null]));
  } finally {
    db.close();
  }
}

function count(path: string, table: string, runId: string): number {
  const db = new Database(path, { readonly: true });
  try {
    return (db.query(`SELECT count(*) AS n FROM ${table} t JOIN series s USING (sid) WHERE s.run_id = ?`).get(runId) as { n: number }).n;
  } finally {
    db.close();
  }
}

/** Every row of one series, as the per-run reads return them, whether sealed or not. */
async function rowsOf(path: string, runId: string): Promise<unknown> {
  const store = sqliteRunStore(path);
  return { states: await store.stateRows(runId), items: await store.stateItemRows(runId), moves: await store.moveRows(runId) };
}

describe("what a pass seals", () => {
  test("ended and paused runs once quiet, never a live one; a paused run resumed comes back by its first write and is sealed at its next pause", async () => {
    const runsDir = tmp();
    await writeRun(runsDir, "ended", "ended");
    const paused = await writeRun(runsDir, "paused", "paused");
    await writeRun(runsDir, "live", "live");
    const now = Date.now();
    for (const id of ["ended", "paused", "live"]) quieten(runsDir, id, now);
    const clock = { now };
    /** Two stores fed by the same passes: one that seals, and one that never does (no objects store). */
    const lanes = [true, false].map((seals) => {
      const path = join(tmp(), "store.sqlite");
      const db = openStoreForWrite(path);
      markFilled(db, 1);
      const lease = new WriterLease(db);
      lease.tryAcquire();
      const offsets = new OffsetStore(path);
      const sink = seals ? sqliteSink(db, lease) : sqliteSink(db, lease, null);
      const collector = new Collector({ cfg: readConfig({ runsDir, stateDb: path, sessionStore: null }), sink, offsets, now: () => clock.now, log: () => {} });
      return { path, collector, close: () => (offsets.close(), lease.release(), db.close()) };
    });
    const [sealing, plain] = lanes as [(typeof lanes)[0], (typeof lanes)[0]];
    const pass = async (): Promise<void> => {
      for (const l of lanes) await l.collector.pass();
      for (const id of ["ended", "paused", "live"]) expect(await rowsOf(sealing.path, id), id).toEqual(await rowsOf(plain.path, id));
    };
    await pass();
    expect(sealedOf(sealing.path)).toEqual({ ended: true, live: false, paused: true });
    expect(sealedOf(plain.path)).toEqual({ ended: false, live: false, paused: false });
    expect(existsSync(join(sealing.path, "..", "objects"))).toBe(true);
    expect(count(sealing.path, "state_items", "paused")).toBe(0);
    expect(count(sealing.path, "moves", "paused")).toBe(0);
    expect(count(sealing.path, "states", "paused")).toBe(count(plain.path, "states", "paused"));

    // Resumed: the pause cleared, a new reading, a new move.
    const traj = new Trajectory(join(runsDir, "paused"), { now: () => clock.now });
    await traj.clearPause("paused");
    traj.append({ t: "request", turn: 2, ts: T0 + 200_000, messages: [{ role: "user", content: "again" }] });
    traj.close();
    paused.clock.now = T0 + 200_000;
    const t = traceOfReading({ ts: T0 + 200_000, level: 4, xp: 1, map: 0, x: 9, y: 9, z: 1, money: 9, carried: [[0, 2003, 1, "Invented Ladle", 1]] });
    paused.writer.ingest(recordDrain({ trace: t.trace, dict: t.dict, moves: [recordedMove({ ts: T0 + 200_500, moveId: 2, map: 0, x: 9, y: 9, z: 1 })] }));
    clock.now += 5_000;
    await pass();
    expect(sealedOf(sealing.path).paused).toBe(false);
    // Every row back in the tables, the new ones after them.
    for (const table of ["states", "state_items", "moves"]) expect(count(sealing.path, table, "paused"), table).toBe(count(plain.path, table, "paused"));
    expect(count(sealing.path, "moves", "paused")).toBe(2);

    // Paused again and quiet: sealed again.
    const again = new Trajectory(join(runsDir, "paused"), { now: () => clock.now });
    await again.setPause("paused", "operator" as never, "test");
    again.close();
    quieten(runsDir, "paused", clock.now);
    clock.now += 5_000;
    await pass();
    expect(sealedOf(sealing.path).paused).toBe(true);
    expect(count(sealing.path, "state_items", "paused")).toBe(0);
    for (const l of lanes) l.close();
  });
});

describe("a seal that fails", () => {
  test("leaves the series in the tables, fails no pass, and is not tried again for a while", async () => {
    const runsDir = tmp();
    await writeRun(runsDir, "ended", "ended");
    quieten(runsDir, "ended", Date.now());
    const path = join(tmp(), "store.sqlite");
    const db = openStoreForWrite(path);
    const lease = new WriterLease(db);
    lease.tryAcquire();
    let puts = 0;
    const down: BodyStore = { ...dirBodyStore(tmp()), label: "a bucket that is down" };
    down.put = async () => {
      puts++;
      throw new Error("connect ECONNREFUSED");
    };
    const offsets = new OffsetStore(path);
    const clock = { now: Date.now() };
    const collector = new Collector({ cfg: readConfig({ runsDir, stateDb: path, sessionStore: null }), sink: sqliteSink(db, lease, down), offsets, now: () => clock.now, log: () => {} });
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (m: string) => void warned.push(m);
    try {
      await collector.pass();
      expect(sealedOf(path)).toEqual({ ended: false });
      expect(count(path, "moves", "ended")).toBe(1);
      expect(warned.join("\n")).toContain("sealing 1 series into a bucket that is down failed (connect ECONNREFUSED)");
      const tried = puts;
      clock.now += 60_000;
      await collector.pass();
      expect(puts).toBe(tried);
      clock.now += SEAL_RETRY_MS;
      await collector.pass();
      expect(puts).toBeGreaterThan(tried);
    } finally {
      console.warn = warn;
      offsets.close();
      lease.release();
      db.close();
    }
  });
});

describe("a one-shot replay", () => {
  test("seals what it filled, through the collector's own process", async () => {
    const runsDir = tmp();
    const path = join(tmp(), "store.sqlite");
    await writeRun(runsDir, "ended", "ended");
    quieten(runsDir, "ended", Date.now());
    const p = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "main.ts"), "--replay", "--once"], {
      env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", WRATHBENCH_STORE_DB: path, WRATHBENCH_RUNS_DIR: runsDir },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await p.exited).toBe(0);
    expect(sealedOf(path)).toEqual({ ended: true });
    expect(count(path, "moves", "ended")).toBe(0);
  }, 30_000);
});
