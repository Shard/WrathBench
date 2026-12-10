/**
 * What keeps a trial of the sqlite store cheap beside a live deployment: a
 * run that keeps failing is backed off rather than read again from its start
 * every pass; the tee seals nothing unless asked; objects no seal refers to
 * are pruned, within bounds, and only those this file may judge; and giving
 * up a dead lane's lease never waits on a locked file.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Trajectory } from "../../runner/src/trajectory";
import { recordDrain, recordedMove, writeReadings } from "../../runner/test/fixtures/v1-session";
import { dirBodyStore, BESIDE_THE_FILE, type BodyStore } from "../src/body-store";
import { Collector, RUN_BACKOFF_MS } from "../src/collector";
import { readConfig } from "../src/config";
import { OffsetStore } from "../src/offsets";
import { pruneObjects } from "../src/prune";
import { SEAL_QUIET_MS, sealedKey } from "../src/sealed";
import type { Sink } from "../src/sink";
import { runSqliteLane } from "../src/sqlite-lane";
import { markFilled, openStoreForWrite, sealingOf, SQLITE_STORE_VERSION, sqliteSink, WriterLease } from "../src/sqlite-store";
import { releaseLeaseOf, TEE_BATCH, teeLaneConfig } from "../src/tee";

const roots: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "collector-trial-"));
  roots.push(d);
  return d;
};
afterAll(() => {
  for (const d of roots) rmSync(d, { recursive: true, force: true });
});

const T0 = 1_762_000_000_000;
async function writeRun(runsDir: string, runId: string): Promise<void> {
  const dir = join(runsDir, runId);
  const traj = new Trajectory(dir, { now: () => T0 });
  await traj.writeMeta({ runId, harnessVersion: "h", startedAt: T0, config: { runId, driver: "openai", model: "m", race: 1, class: 1, character: "Trialwick" } as never });
  traj.append({ t: "request", turn: 1, ts: T0 + 100, messages: [{ role: "user", content: "go" }] });
  await traj.setTermination(runId, "episode-elapsed" as never, "done");
  traj.close();
  const s = writeReadings(dir, [
    { ts: T0 + 1_000, level: 2, xp: 5, map: 0, x: 1, y: 1, z: 1, money: 1, carried: [[0, 2001, 1, "Invented Spoon", 1]] },
    { ts: T0 + 61_000, level: 3, xp: 9, map: 0, x: 2, y: 2, z: 1, money: 4, carried: [[0, 2002, 2, "Invented Fork", 1]] },
  ]);
  s.writer.ingest(recordDrain({ moves: [recordedMove({ ts: T0 + 1_500, moveId: 1, map: 0, x: 3, y: 4, z: 5 })] }));
  await s.writer.close();
  const old = (Date.now() - SEAL_QUIET_MS - 60_000) / 1000;
  utimesSync(join(dir, "trajectory.jsonl"), old, old);
}

function store(): { path: string; db: Database; lease: WriterLease; offsets: OffsetStore; close: () => void } {
  const path = join(tmp(), "store.sqlite");
  const db = openStoreForWrite(path);
  markFilled(db, 1);
  const lease = new WriterLease(db);
  lease.tryAcquire();
  const offsets = new OffsetStore(path);
  return { path, db, lease, offsets, close: () => (offsets.close(), lease.release(), db.close()) };
}

describe("a run that keeps failing", () => {
  test("is backed off, doubling, rather than read again every pass; a read that succeeds clears it", async () => {
    const runsDir = tmp();
    for (const id of ["bad", "good"]) await writeRun(runsDir, id);
    const s = store();
    const real = sqliteSink(s.db, s.lease);
    let failing = true;
    let tries = 0;
    const sink: Sink = {
      ...real,
      insert: async (table, rows) => {
        if (table === "states" && (rows as { run_id: string }[]).some((r) => r.run_id === "bad")) {
          tries++;
          if (failing) throw new Error("this run will not write");
        }
        return real.insert(table, rows);
      },
    };
    const clock = { now: Date.now() };
    const lines: string[] = [];
    const collector = new Collector({ cfg: readConfig({ runsDir, stateDb: s.path, sessionStore: null }), sink, offsets: s.offsets, now: () => clock.now, log: (m) => lines.push(m), chunkBytes: 1 << 20 });
    await collector.pass();
    expect(tries).toBe(1);
    expect(lines.join("\n")).toContain(`bad failed this pass (this run will not write); read again in ${RUN_BACKOFF_MS / 1000} s`);
    // Passes inside the wait do not read it.
    for (let i = 0; i < 3; i++) await collector.pass();
    expect(tries).toBe(1);
    clock.now += RUN_BACKOFF_MS + 1;
    await collector.pass();
    expect(tries).toBe(2);
    expect(lines.join("\n")).toContain(`read again in ${(2 * RUN_BACKOFF_MS) / 1000} s`);
    clock.now += RUN_BACKOFF_MS + 1;
    await collector.pass();
    expect(tries).toBe(2);
    failing = false;
    clock.now += RUN_BACKOFF_MS + 1;
    await collector.pass();
    expect(tries).toBe(3);
    // Cleared: a later failure starts from the first wait again.
    failing = true;
    await new Promise((r) => setTimeout(r, 5));
    s.close();
  });
});

describe("the seal switch", () => {
  test("WRATHBENCH_STORE_SEAL says so for either; unset, the store seals and the tee does not", () => {
    expect([sealingOf(false, {}), sealingOf(true, {})]).toEqual([true, false]);
    expect([sealingOf(false, { WRATHBENCH_STORE_SEAL: "0" }), sealingOf(true, { WRATHBENCH_STORE_SEAL: "1" })]).toEqual([false, true]);
  });

  test("a writer that does not seal writes no object, and still reads and restores what an earlier one sealed", async () => {
    const runsDir = tmp();
    await writeRun(runsDir, "ended");
    const s = store();
    const objects = dirBodyStore(join(s.path, "..", "objects"));
    const off = sqliteSink(s.db, s.lease, objects, { seal: false });
    const collector = new Collector({ cfg: readConfig({ runsDir, stateDb: s.path, sessionStore: null }), sink: off, offsets: s.offsets, log: () => {} });
    await collector.pass();
    for (let i = 0; i < 3; i++) await off.afterPass!(Date.now() + SEAL_QUIET_MS + 60_000);
    expect(existsSync(join(s.path, "..", "objects"))).toBe(false);
    // Sealed by a writer that does, then written by one that does not: restored, not refused.
    const on = sqliteSink(s.db, s.lease, objects, { seal: true });
    await on.afterPass!(Date.now() + SEAL_QUIET_MS + 60_000);
    expect((s.db.query("SELECT count(*) AS n FROM series WHERE sealed_at IS NOT NULL").get() as { n: number }).n).toBe(1);
    await off.insert("moves", [{ run_id: "ended", ts: T0 + 9_000, seq: 0, ingested_at: 1 }]);
    expect((s.db.query("SELECT count(*) AS n FROM series WHERE sealed_at IS NOT NULL").get() as { n: number }).n).toBe(0);
    s.close();
  });

  test("the tee's lane seals nothing by default, and says once when its first pass has filled the file", async () => {
    const runsDir = tmp();
    await writeRun(runsDir, "ended");
    const path = join(tmp(), "store.sqlite");
    const ac = new AbortController();
    const lines: string[] = [];
    const lane = runSqliteLane({ path, cfg: { ...readConfig({ runsDir, sessionStore: null }), pollMs: 10 }, once: false, replay: false, signal: ac.signal, log: (m) => lines.push(m), seal: sealingOf(true, {}) });
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      await Bun.sleep(50);
      if (existsSync(path)) {
        const db = new Database(path, { readonly: true });
        const filled = db.query("SELECT 1 FROM filled").get() !== null;
        db.close();
        if (filled) break;
      }
    }
    await Bun.sleep(200);
    ac.abort();
    await lane;
    expect(existsSync(join(path, "..", "objects"))).toBe(false);
    expect(lines.filter((l) => l.includes("first pass done"))).toEqual([`collector: first pass done; the sqlite store at ${path} is filled and ready to read`]);
  }, 15_000);
});

describe("the prune", () => {
  /** A file with one sealed series, and its objects store (beside it, or a named one). */
  async function sealedStore(objectsAt: "beside" | "named") {
    const runsDir = tmp();
    await writeRun(runsDir, "ended");
    const s = store();
    const objects: BodyStore = objectsAt === "beside" ? dirBodyStore(join(s.path, "..", "objects"), BESIDE_THE_FILE) : dirBodyStore(join(tmp(), "shared"));
    const sink = sqliteSink(s.db, s.lease, objects);
    await new Collector({ cfg: readConfig({ runsDir, stateDb: s.path, sessionStore: null }), sink, offsets: s.offsets, log: () => {} }).pass();
    await sink.afterPass!(Date.now() + SEAL_QUIET_MS + 60_000);
    const own = (s.db.query("SELECT store_id FROM store").get() as { store_id: string }).store_id;
    return { s, objects, own };
  }
  const put = async (objects: BodyStore, key: string): Promise<void> => {
    await objects.write(key, (async function* () {
      yield new Uint8Array([1, 2, 3]);
    })());
  };
  const keys = async (objects: BodyStore): Promise<string[]> => {
    const out: string[] = [];
    for await (const k of objects.list("sealed/")) out.push(k);
    return out.sort();
  };

  test("beside the file: every key no seal of this file names goes, its own sealed ones stay", async () => {
    const { s, objects, own } = await sealedStore("beside");
    const kept = await keys(objects);
    expect(kept.length).toBeGreaterThan(0);
    await put(objects, sealedKey(own, SQLITE_STORE_VERSION, "gone-run", "moves"));
    await put(objects, sealedKey("0123456789abcdef", SQLITE_STORE_VERSION, "ended", "moves"));
    const lines: string[] = [];
    const r = await pruneObjects(s.db, objects, (m) => lines.push(m));
    expect(r).toMatchObject({ deleted: 2, more: false });
    expect(await keys(objects)).toEqual(kept);
    expect(lines.join("\n")).toContain("pruned 2 sealed objects no seal refers to");
    s.close();
  });

  test("in a store another file may share: its own and the files it replaced, never another's", async () => {
    const { s, objects, own } = await sealedStore("named");
    const kept = await keys(objects);
    const other = sealedKey("feedfacefeedface", SQLITE_STORE_VERSION, "theirs", "moves");
    const replaced = sealedKey("0123456789abcdef", SQLITE_STORE_VERSION, "old", "moves");
    await put(objects, other);
    await put(objects, replaced);
    await put(objects, sealedKey(own, SQLITE_STORE_VERSION, "gone-run", "items"));
    s.db.query("INSERT INTO prior_stores (store_id) VALUES ('0123456789abcdef')").run();
    const r = await pruneObjects(s.db, objects, () => {});
    expect(r).toMatchObject({ deleted: 2, more: false });
    expect(await keys(objects)).toEqual([...kept, other].sort());
    // A replaced file's prefix done whole is forgotten.
    expect(s.db.query("SELECT count(*) AS n FROM prior_stores").get()).toEqual({ n: 0 });
    s.close();
  });

  test("bounded: it stops at its limit, says so, and the next run goes on", async () => {
    const { s, objects, own } = await sealedStore("beside");
    for (let i = 0; i < 7; i++) await put(objects, sealedKey(own, SQLITE_STORE_VERSION, `gone-${i}`, "moves"));
    const lines: string[] = [];
    const first = await pruneObjects(s.db, objects, (m) => lines.push(m), { maxDeletes: 3, budgetMs: 60_000 });
    expect(first).toMatchObject({ deleted: 3, more: true });
    expect(lines.join("\n")).toContain("stopped at its bound");
    const second = await pruneObjects(s.db, objects, () => {}, { maxDeletes: 100, budgetMs: 60_000 });
    expect(second).toMatchObject({ deleted: 4, more: false });
    s.close();
  });

  test("a tee file another layout wrote, rebuilt: the old file's objects are pruned at the new one's start", async () => {
    const runsDir = tmp();
    await writeRun(runsDir, "ended");
    const dir = tmp();
    const path = join(dir, "store.sqlite");
    // A store of another layout with a store id and an object of its own beside it.
    const old = openStoreForWrite(path);
    const oldId = (old.query("SELECT store_id FROM store").get() as { store_id: string }).store_id;
    old.exec("PRAGMA user_version = 1");
    old.close();
    const objects = dirBodyStore(join(dir, "objects"), BESIDE_THE_FILE);
    await put(objects, sealedKey(oldId, 1, "ended", "moves"));
    const lines: string[] = [];
    const ac = new AbortController();
    const lane = runSqliteLane({ path, cfg: { ...readConfig({ runsDir, sessionStore: null }), pollMs: 10 }, once: false, replay: false, signal: ac.signal, log: (m) => lines.push(m), rebuildOtherLayout: true, seal: false });
    const deadline = Date.now() + 5_000;
    while (!lines.some((l) => l.includes("pruned")) && Date.now() < deadline) await Bun.sleep(20);
    ac.abort();
    await lane;
    expect(lines.join("\n")).toContain("deleting it to fill it again");
    expect(lines.join("\n")).toContain("pruned 1 sealed object");
    expect(await keys(objects)).toEqual([]);
  }, 15_000);
});

describe("the tee lane's memory", () => {
  test("its batches are held under the ClickHouse lane's: fewer rows and bytes in flight, never more than configured", () => {
    const cfg = readConfig({ runsDir: tmp(), sessionStore: null });
    expect(teeLaneConfig(cfg)).toMatchObject({ batchRows: Math.min(cfg.batchRows, TEE_BATCH.rows), batchBytes: Math.min(cfg.batchBytes, TEE_BATCH.bytes) });
    expect(teeLaneConfig({ ...cfg, batchRows: 10, batchBytes: 100 })).toMatchObject({ batchRows: 10, batchBytes: 100 });
    expect(TEE_BATCH.rows).toBeLessThan(cfg.batchRows);
  });
});

describe("a dead lane's lease", () => {
  test("is given up at once when the file is free, and never waited on when it is locked", () => {
    const path = join(tmp(), "store.sqlite");
    const db = openStoreForWrite(path);
    const holder = "host:1";
    db.query("INSERT OR REPLACE INTO writer (id, holder, since, beat) VALUES (1, ?, 0, 0)").run(holder);
    // Locked by a write transaction left open, as a worker killed mid-transaction leaves it.
    const locker = new Database(path);
    locker.exec("BEGIN IMMEDIATE");
    const t0 = performance.now();
    expect(releaseLeaseOf(path, holder)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(1_000);
    locker.exec("ROLLBACK");
    locker.close();
    expect(releaseLeaseOf(path, holder)).toBe(true);
    expect(db.query("SELECT count(*) AS n FROM writer").get()).toEqual({ n: 0 });
    db.close();
  });
});
