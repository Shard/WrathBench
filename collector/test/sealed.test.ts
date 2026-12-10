/**
 * Sealing in the collector's passes (`collector/src/sealed.ts`): which series
 * a pass seals (ended and paused runs once quiet, never a live one), that a
 * paused run resumed is brought back into the tables by its first write and
 * sealed again at its next pause, a few at a time and only after the pass is
 * committed and the file filled; that a series whose objects are gone is
 * dropped and read again from its files, never wedging a pass; and that a
 * failing seal or an objects store that does not answer is backed off and
 * never holds ingestion.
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
import { dirBodyStore, s3BodyStore, type BodyStore } from "../src/body-store";
import { SEAL_PAGE_ROWS, SEAL_QUIET_MS, SEALS_PER_PASS } from "../src/sealed";
import { fakeS3 } from "./fixtures/fake-s3";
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
async function rowsOf(path: string, runId: string, objects?: BodyStore | null): Promise<unknown> {
  const store = sqliteRunStore(path, objects);
  return { states: await store.stateRows(runId), items: await store.stateItemRows(runId), moves: await store.moveRows(runId), stamp: await store.seriesStamp(runId) };
}

/** A sqlite store and a collector over `runsDir` on a clock the test moves. */
function lane(runsDir: string, clock: { now: number }, objects?: BodyStore | null) {
  const path = join(tmp(), "store.sqlite");
  const db = openStoreForWrite(path);
  markFilled(db, 1);
  const lease = new WriterLease(db);
  lease.tryAcquire();
  const offsets = new OffsetStore(path);
  const sink = objects === undefined ? sqliteSink(db, lease) : sqliteSink(db, lease, objects);
  const lines: string[] = [];
  const collector = new Collector({ cfg: readConfig({ runsDir, stateDb: path, sessionStore: null }), sink, offsets, now: () => clock.now, log: (m) => lines.push(m) });
  /** Seal as the service does after a pass, the clock past the quiet window, until nothing more is sealed. */
  const seal = async (): Promise<void> => {
    for (let i = 0; i < 10; i++) await sink.afterPass!(clock.now + SEAL_QUIET_MS + 60_000);
  };
  return { path, db, sink, collector, lines, seal, close: () => (offsets.close(), lease.release(), db.close()) };
}

describe("what a pass seals", () => {
  test("ended and paused runs once quiet, never a live one; a paused run resumed comes back by its first write and is sealed at its next pause", async () => {
    const runsDir = tmp();
    await writeRun(runsDir, "ended", "ended");
    const paused = await writeRun(runsDir, "paused", "paused");
    await writeRun(runsDir, "live", "live");
    const clock = { now: Date.now() };
    for (const id of ["ended", "paused", "live"]) quieten(runsDir, id, clock.now);
    /** Two stores fed by the same passes: one that seals, and one that never does (no objects store). */
    const sealing = lane(runsDir, clock);
    const plain = lane(runsDir, clock, null);
    const pass = async (): Promise<void> => {
      for (const l of [sealing, plain]) await l.collector.pass();
      for (const id of ["ended", "paused", "live"]) expect(await rowsOf(sealing.path, id), id).toEqual(await rowsOf(plain.path, id, null));
    };
    await pass();
    // Not before the series' own rows are quiet too.
    await sealing.sink.afterPass!(clock.now);
    expect(sealedOf(sealing.path)).toEqual({ ended: false, live: false, paused: false });
    await sealing.seal();
    expect(sealedOf(sealing.path)).toEqual({ ended: true, live: false, paused: true });
    expect(existsSync(join(sealing.path, "..", "objects"))).toBe(true);
    expect(count(sealing.path, "state_items", "paused")).toBe(0);
    expect(count(sealing.path, "moves", "paused")).toBe(0);
    expect(count(sealing.path, "states", "paused")).toBe(count(plain.path, "states", "paused"));
    for (const id of ["ended", "paused", "live"]) expect(await rowsOf(sealing.path, id), id).toEqual(await rowsOf(plain.path, id, null));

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
    for (const table of ["states", "state_items", "moves"]) expect(count(sealing.path, table, "paused"), table).toBe(count(plain.path, table, "paused"));
    expect(count(sealing.path, "moves", "paused")).toBe(2);

    // Paused again and quiet: sealed again.
    const again = new Trajectory(join(runsDir, "paused"), { now: () => clock.now });
    await again.setPause("paused", "operator" as never, "test");
    again.close();
    quieten(runsDir, "paused", clock.now);
    clock.now += 5_000;
    await pass();
    await sealing.seal();
    expect(sealedOf(sealing.path).paused).toBe(true);
    expect(count(sealing.path, "state_items", "paused")).toBe(0);
    for (const l of [sealing, plain]) l.close();
  });

  test("at most a few seals a pass: a store of many finished series is sealed over several", async () => {
    const runsDir = tmp();
    for (let i = 0; i < SEALS_PER_PASS + 4; i++) await writeRun(runsDir, `r${String(i).padStart(2, "0")}`, "ended");
    const clock = { now: Date.now() };
    for (let i = 0; i < SEALS_PER_PASS + 4; i++) quieten(runsDir, `r${String(i).padStart(2, "0")}`, clock.now);
    const l = lane(runsDir, clock);
    await l.collector.pass();
    await l.sink.afterPass!(clock.now + SEAL_QUIET_MS + 60_000);
    expect(Object.values(sealedOf(l.path)).filter(Boolean)).toHaveLength(SEALS_PER_PASS);
    await l.sink.afterPass!(clock.now + SEAL_QUIET_MS + 60_000);
    expect(Object.values(sealedOf(l.path)).every(Boolean)).toBe(true);
    l.close();
  });

  test("an object is written a page of rows at a time, as frames, and read back the same", async () => {
    const runsDir = tmp();
    const dir = join(runsDir, "long");
    const traj = new Trajectory(dir, { now: () => T0 });
    await traj.writeMeta({ runId: "long", harnessVersion: "h", startedAt: T0, config: { runId: "long", driver: "openai", model: "m", race: 1, class: 1, character: "Pagewick" } as never });
    await traj.setTermination("long", "episode-elapsed" as never, "done");
    traj.close();
    const n = SEAL_PAGE_ROWS * 2 + 17;
    const s = writeReadings(dir, Array.from({ length: 3 }, (_, i) => ({ ts: T0 + i * 1_000, level: 2, xp: i, map: 0, x: i, y: i, z: 1 })));
    s.writer.ingest(recordDrain({ moves: Array.from({ length: n }, (_, i) => recordedMove({ ts: T0 + 10_000 + i, moveId: i, map: 0, x: i, y: 0, z: 0 })) }));
    const clock = { now: Date.now() };
    quieten(runsDir, "long", clock.now);
    const sealing = lane(runsDir, clock);
    const plain = lane(runsDir, clock, null);
    for (const l of [sealing, plain]) await l.collector.pass();
    await sealing.seal();
    expect(sealedOf(sealing.path).long).toBe(true);
    const seal = JSON.parse((sealing.db.query("SELECT objects FROM series WHERE run_id = 'long'").get() as { objects: string }).objects) as Record<string, { key: string; rows: number }>;
    expect(seal["moves"]!.rows).toBe(n);
    // Frames: three pages' worth, each behind its length.
    const bytes = new Uint8Array(await Bun.file(join(sealing.path, "..", "objects", seal["moves"]!.key)).arrayBuffer());
    let frames = 0;
    for (let at = 0; at < bytes.length; frames++) at += 4 + new DataView(bytes.buffer, at, 4).getUint32(0);
    expect(frames).toBe(3);
    expect(await rowsOf(sealing.path, "long")).toEqual(await rowsOf(plain.path, "long", null));
    for (const l of [sealing, plain]) l.close();
  });
});

describe("a sealed series whose objects are gone (the reviewer's case)", () => {
  test("six runs, one paused and sealed, its objects deleted, then resumed: every run is still read, the lost series is rebuilt from its files, and the store reads as one never sealed", async () => {
    const runsDir = tmp();
    const ids = ["a", "b", "c", "paused", "x", "y"];
    const sessions = new Map<string, TestSession>();
    for (const id of ids) sessions.set(id, await writeRun(runsDir, id, id === "paused" ? "paused" : "live"));
    const clock = { now: Date.now() };
    quieten(runsDir, "paused", clock.now);
    const sealing = lane(runsDir, clock);
    const plain = lane(runsDir, clock, null);
    for (const l of [sealing, plain]) await l.collector.pass();
    await sealing.seal();
    expect(sealedOf(sealing.path)).toEqual({ a: false, b: false, c: false, paused: true, x: false, y: false });
    rmSync(join(sealing.path, "..", "objects"), { recursive: true });

    // The paused run resumes, and every other run gains a reading in the same pass.
    const traj = new Trajectory(join(runsDir, "paused"), { now: () => clock.now });
    await traj.clearPause("paused");
    traj.append({ t: "request", turn: 2, ts: T0 + 200_000, messages: [{ role: "user", content: "again" }] });
    traj.close();
    for (const [id, s] of sessions) {
      s.clock.now = T0 + 200_000;
      const t = traceOfReading({ ts: T0 + 200_000, level: 5, xp: id.length, map: 0, x: 9, y: 9, z: 1, money: 9, carried: [[0, 2004, 1, "Invented Kettle", 1]] });
      s.writer.ingest(recordDrain({ trace: t.trace, dict: t.dict, moves: [recordedMove({ ts: T0 + 200_500, moveId: 2, map: 0, x: 9, y: 9, z: 1 })] }));
    }
    clock.now += 5_000;
    // No pass throws; the runs after the broken one are read in the same pass.
    for (const l of [sealing, plain]) await l.collector.pass();
    for (const id of ["x", "y"]) expect(await rowsOf(sealing.path, id), id).toEqual(await rowsOf(plain.path, id, null));
    expect(sealing.lines.join("\n") + "").not.toContain("pass failed");
    // The lost series is dropped and read again whole on the next pass.
    clock.now += 5_000;
    await sealing.collector.pass();
    for (const id of ids) {
      const [a, b] = [(await rowsOf(sealing.path, id)) as Record<string, unknown>, (await rowsOf(plain.path, id, null)) as Record<string, unknown>];
      expect({ ...a, stamp: undefined }, id).toEqual({ ...b, stamp: undefined });
      expect((a["stamp"] as { states: number; moves: number }).states, id).toBe((b["stamp"] as { states: number }).states);
      expect((a["stamp"] as { moves: number }).moves, id).toBe((b["stamp"] as { moves: number }).moves);
    }
    expect(sealedOf(sealing.path).paused).toBe(false);
    for (const l of [sealing, plain]) l.close();
  });
});

describe("a seal that fails", () => {
  test("a failure of its own backs that series off, recorded in the file; the others are sealed", async () => {
    const runsDir = tmp();
    for (const id of ["bad", "good"]) await writeRun(runsDir, id, "ended");
    const clock = { now: Date.now() };
    for (const id of ["bad", "good"]) quieten(runsDir, id, clock.now);
    const root = tmp();
    const real = dirBodyStore(root);
    let tries = 0;
    const picky: BodyStore = {
      ...real,
      write: async (key, chunks) => {
        if (key.includes("/bad/")) {
          tries++;
          throw new Error("this one will not write");
        }
        return real.write(key, chunks);
      },
    };
    const l = lane(runsDir, clock, picky);
    const warn = console.warn;
    const warned: string[] = [];
    console.warn = (m: string) => void warned.push(m);
    try {
      await l.collector.pass();
      await l.sink.afterPass!(clock.now + SEAL_QUIET_MS + 60_000);
      expect(sealedOf(l.path)).toEqual({ bad: false, good: true });
      expect(warned.join("\n")).toContain("sealing bad failed (this one will not write)");
      const row = l.db.query("SELECT seal_attempts, seal_retry_at FROM series WHERE run_id = 'bad'").get() as { seal_attempts: number; seal_retry_at: number };
      expect(row.seal_attempts).toBe(1);
      expect(row.seal_retry_at).toBeGreaterThan(clock.now + SEAL_QUIET_MS);
      // Not tried again before its backoff, however many passes come.
      for (let i = 0; i < 3; i++) await l.sink.afterPass!(clock.now + SEAL_QUIET_MS + 60_000);
      expect(tries).toBe(1);
    } finally {
      console.warn = warn;
      l.close();
    }
  });

  test("an objects store that does not answer: sealing stops at once and backs off, within the call timeout, and ingestion goes on", async () => {
    const runsDir = tmp();
    for (const id of ["one", "two", "three"]) await writeRun(runsDir, id, "ended");
    const clock = { now: Date.now() };
    for (const id of ["one", "two", "three"]) quieten(runsDir, id, clock.now);
    const s3 = fakeS3("wb");
    // Every request hangs: a blackholed endpoint.
    s3.state.blackhole = true;
    const bucket = s3BodyStore({ bucket: "wb", endpoint: s3.url, region: "auto", accessKeyId: "k", secretAccessKey: "s", timeoutMs: 300 });
    const l = lane(runsDir, clock, bucket);
    const warn = console.warn;
    const warned: string[] = [];
    console.warn = (m: string) => void warned.push(m);
    try {
      await l.collector.pass();
      const t0 = performance.now();
      await l.sink.afterPass!(clock.now + SEAL_QUIET_MS + 60_000);
      // One call's timeout, not one a candidate.
      expect(performance.now() - t0).toBeLessThan(2_000);
      expect(warned.join("\n")).toContain("sealing stopped");
      expect(Object.values(sealedOf(l.path)).some(Boolean)).toBe(false);
      // Backed off: the next passes do not touch the bucket.
      const before = s3.seen.length;
      await l.sink.afterPass!(clock.now + SEAL_QUIET_MS + 61_000);
      expect(s3.seen.length).toBe(before);
      // And ingestion carries on.
      await l.collector.pass();
    } finally {
      console.warn = warn;
      l.close();
      s3.stop();
    }
  }, 20_000);
});

describe("when sealing runs", () => {
  test("never in a one-shot pass; in the service, after the pass is committed and the file marked filled", async () => {
    const runsDir = tmp();
    await writeRun(runsDir, "ended", "ended");
    quieten(runsDir, "ended", Date.now());
    const path = join(tmp(), "store.sqlite");
    const p = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "main.ts"), "--replay", "--once"], {
      env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", WRATHBENCH_STORE_DB: path, WRATHBENCH_RUNS_DIR: runsDir },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await p.exited).toBe(0);
    expect(sealedOf(path)).toEqual({ ended: false });
    // The service: a pass, the file marked filled, then sealing, its clock past the quiet window.
    const clock = { now: Date.now() + SEAL_QUIET_MS + 60_000 };
    const db = openStoreForWrite(path);
    const lease = new WriterLease(db);
    lease.tryAcquire();
    const offsets = new OffsetStore(path);
    const order: string[] = [];
    const sink = sqliteSink(db, lease);
    const afterPass = sink.afterPass!;
    sink.afterPass = async (now) => {
      order.push(db.query("SELECT 1 FROM filled").get() !== null ? "seal after filled" : "seal before filled");
      await afterPass(now);
    };
    const ac = new AbortController();
    const collector = new Collector({ cfg: { ...readConfig({ runsDir, stateDb: path, sessionStore: null }), pollMs: 10 }, sink, offsets, now: () => clock.now, log: () => {}, onPass: () => void order.push("pass") });
    const running = collector.run(ac.signal);
    const deadline = Date.now() + 10_000;
    while (!sealedOf(path).ended && Date.now() < deadline) await Bun.sleep(20);
    ac.abort();
    await running;
    expect(sealedOf(path)).toEqual({ ended: true });
    expect(order.slice(0, 2)).toEqual(["pass", "seal after filled"]);
    offsets.close();
    lease.release();
    db.close();
  }, 30_000);
});
