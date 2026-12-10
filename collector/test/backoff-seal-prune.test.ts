/**
 * What keeps a trial of the sqlite store cheap beside a live deployment: a
 * run that keeps failing is backed off rather than read again from its start
 * every pass; the tee seals nothing unless asked; objects no seal refers to
 * are pruned, within bounds, and only those this file may judge; and giving
 * up a dead lane's lease never waits on a locked file.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Trajectory } from "../../runner/src/trajectory";
import { recordDrain, recordedMove, writeReadings } from "../../runner/test/fixtures/v1-session";
import { dirBodyStore, BESIDE_THE_FILE, objectsStoreFor, type BodyStore } from "../src/body-store";
import { Collector, RUN_BACKOFF_MS } from "../src/collector";
import { readConfig } from "../src/config";
import { OffsetStore } from "../src/offsets";
import { PRUNE_BATCH, PruneRefused, pruneObjects } from "../src/prune";
import { SEAL_QUIET_MS, sealedKey } from "../src/sealed";
import type { Sink } from "../src/sink";
import { runSqliteLane } from "../src/sqlite-lane";
import { isStoreId, markFilled, openStoreForWrite, sealingOf, SQLITE_STORE_VERSION, sqliteSink, WriterLease } from "../src/sqlite-store";
import { sqliteRunStore } from "../../viewer/sqlite-store";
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

/** A collector over `runsDir` whose sink fails every `states` batch of run `bad` while `failing.on`. */
function failingLane(runsDir: string) {
  const s = store();
  const real = sqliteSink(s.db, s.lease);
  const failing = { on: true, tries: 0 };
  const sink: Sink = {
    ...real,
    insert: async (table, rows) => {
      if (table === "states" && (rows as { run_id: string }[]).some((r) => r.run_id === "bad")) {
        failing.tries++;
        if (failing.on) throw new Error("this run will not write");
      }
      return real.insert(table, rows);
    },
  };
  const clock = { now: Date.now() };
  const lines: string[] = [];
  const collector = new Collector({ cfg: readConfig({ runsDir, stateDb: s.path, sessionStore: null }), sink, offsets: s.offsets, now: () => clock.now, log: (m) => lines.push(m), chunkBytes: 1 << 20 });
  const states = (): number => (s.db.query("SELECT count(*) AS n FROM states t JOIN series r USING (sid) WHERE r.run_id = 'bad'").get() as { n: number }).n;
  return { s, failing, clock, lines, collector, states };
}

/** A heartbeat: the run's `session/live.json` rewritten, as its writer does every tick. */
function beat(runsDir: string, runId: string, n: number): void {
  writeFileSync(join(runsDir, runId, "session", "live.json"), JSON.stringify({ beat: n, pad: "x".repeat(n) }));
}

describe("a run that keeps failing", () => {
  test("a live run is read again on the very next pass once its cause clears: anything of it moving clears the hold", async () => {
    const runsDir = tmp();
    for (const id of ["bad", "good"]) await writeRun(runsDir, id);
    const { s, failing, lines, collector, states } = failingLane(runsDir);
    await collector.pass();
    expect(failing.tries).toBe(1);
    expect(collector.backoffOf("bad")?.failures).toBe(1);
    // The cause clears, and the run beats; the clock has not moved at all.
    failing.on = false;
    beat(runsDir, "bad", 1);
    await collector.pass();
    expect(failing.tries).toBe(2);
    expect(states()).toBeGreaterThan(0);
    expect(collector.backoffOf("bad")).toBeUndefined();
    expect(lines.filter((l) => l.includes("failed this pass"))).toHaveLength(1);
    s.close();
  });

  test("a live run failing on every pass is held one pass at most: each beat is read", async () => {
    const runsDir = tmp();
    for (const id of ["bad", "good"]) await writeRun(runsDir, id);
    const { s, failing, collector } = failingLane(runsDir);
    for (let i = 1; i <= 4; i++) {
      await collector.pass();
      expect(failing.tries).toBe(i);
      beat(runsDir, "bad", i);
    }
    s.close();
  });

  test("a cold run failing the same way with nothing changed is backed off, doubling; a read that succeeds clears it", async () => {
    const runsDir = tmp();
    for (const id of ["bad", "good"]) await writeRun(runsDir, id);
    const { s, failing, clock, lines, collector, states } = failingLane(runsDir);
    await collector.pass();
    expect(failing.tries).toBe(1);
    expect(lines.join("\n")).toContain(`bad failed this pass (this run will not write); read again in ${RUN_BACKOFF_MS / 1000} s`);
    // Passes inside the wait do not read it.
    for (let i = 0; i < 3; i++) await collector.pass();
    expect(failing.tries).toBe(1);
    clock.now += RUN_BACKOFF_MS + 1;
    await collector.pass();
    expect(failing.tries).toBe(2);
    expect(lines.join("\n")).toContain(`read again in ${(2 * RUN_BACKOFF_MS) / 1000} s`);
    clock.now += RUN_BACKOFF_MS + 1;
    await collector.pass();
    expect(failing.tries).toBe(2);
    failing.on = false;
    clock.now += RUN_BACKOFF_MS + 1;
    await collector.pass();
    expect(failing.tries).toBe(3);
    // Read, and the hold gone with it.
    expect(states()).toBeGreaterThan(0);
    expect(collector.backoffOf("bad")).toBeUndefined();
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
    const objects = dirBodyStore(`${s.path}.objects`);
    const off = sqliteSink(s.db, s.lease, objects, { seal: false });
    const collector = new Collector({ cfg: readConfig({ runsDir, stateDb: s.path, sessionStore: null }), sink: off, offsets: s.offsets, log: () => {} });
    await collector.pass();
    for (let i = 0; i < 3; i++) await off.afterPass!(Date.now() + SEAL_QUIET_MS + 60_000);
    expect(existsSync(`${s.path}.objects`)).toBe(false);
    // Sealed by a writer that does, then written by one that does not: restored, not refused.
    const on = sqliteSink(s.db, s.lease, objects, { seal: true });
    await on.afterPass!(Date.now() + SEAL_QUIET_MS + 60_000);
    expect((s.db.query("SELECT count(*) AS n FROM series WHERE sealed_at IS NOT NULL").get() as { n: number }).n).toBe(1);
    await off.insert("moves", [{ run_id: "ended", ts: T0 + 9_000, seq: 0, ingested_at: 1 }]);
    expect((s.db.query("SELECT count(*) AS n FROM series WHERE sealed_at IS NOT NULL").get() as { n: number }).n).toBe(0);
    s.close();
  });

  test("a lane says once when its first pass has filled the file", async () => {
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
    expect(lines.filter((l) => l.includes("first pass done"))).toEqual([`collector: first pass done; the sqlite store at ${path} is filled and ready to read`]);
  }, 15_000);

  /** A store file already holding an ended run whose rows were written an hour ago: a seal candidate for any writer that seals. */
  async function readyToSeal(): Promise<{ runsDir: string; path: string }> {
    const runsDir = tmp();
    await writeRun(runsDir, "ended");
    const s = store();
    const anHourAgo = Date.now() - 3_600_000;
    await new Collector({ cfg: readConfig({ runsDir, stateDb: s.path, sessionStore: null }), sink: sqliteSink(s.db, s.lease, null), offsets: s.offsets, now: () => anHourAgo, log: () => {} }).pass();
    s.close();
    return { runsDir, path: s.path };
  }
  /** A service lane over it until its first pass and the sealing after it have run. */
  async function laneOver(runsDir: string, path: string, seal: boolean): Promise<void> {
    const ac = new AbortController();
    let passes = 0;
    const lane = runSqliteLane({ path, cfg: { ...readConfig({ runsDir, sessionStore: null }), pollMs: 10 }, once: false, replay: false, signal: ac.signal, log: (m) => void (m.includes("writing the sqlite store") && passes++), seal });
    const deadline = Date.now() + 5_000;
    // Two polls past the first: its pass, then the seals after it.
    while (Date.now() < deadline && !(passes > 0 && existsSync(path))) await Bun.sleep(20);
    await Bun.sleep(300);
    ac.abort();
    await lane;
  }
  const sealedIn = (path: string): number => {
    const db = new Database(path, { readonly: true });
    try {
      return (db.query("SELECT count(*) AS n FROM series WHERE sealed_at IS NOT NULL").get() as { n: number }).n;
    } finally {
      db.close();
    }
  };

  test("the tee's lane seals nothing by default, with a series ready to seal in front of it; a lane that seals seals it", async () => {
    const tee = await readyToSeal();
    await laneOver(tee.runsDir, tee.path, sealingOf(true, {}));
    expect(sealedIn(tee.path)).toBe(0);
    expect(existsSync(`${tee.path}.objects`)).toBe(false);
    // The same file and run under a lane that seals: the candidate was real.
    const store = await readyToSeal();
    await laneOver(store.runsDir, store.path, sealingOf(false, {}));
    expect(sealedIn(store.path)).toBe(1);
    expect(existsSync(`${store.path}.objects`)).toBe(true);
  }, 20_000);
});

describe("the prune", () => {
  /** A file with one sealed series, and its objects store (beside it, or a named one). */
  async function sealedStore(objectsAt: "beside" | "named") {
    const runsDir = tmp();
    await writeRun(runsDir, "ended");
    const s = store();
    const objects: BodyStore = objectsAt === "beside" ? dirBodyStore(`${s.path}.objects`, BESIDE_THE_FILE) : dirBodyStore(join(tmp(), "shared"));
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

  const holds = (): void => {};

  test("beside the file: its own keys no seal names go, its sealed ones stay, and another store id's are never touched", async () => {
    const { s, objects, own } = await sealedStore("beside");
    const kept = await keys(objects);
    expect(kept.length).toBeGreaterThan(0);
    await put(objects, sealedKey(own, SQLITE_STORE_VERSION, "gone-run", "moves"));
    const theirs = sealedKey("0123456789abcdef", SQLITE_STORE_VERSION, "ended", "moves");
    await put(objects, theirs);
    const lines: string[] = [];
    const r = await pruneObjects(s.db, objects, (m) => lines.push(m), holds);
    expect(r).toMatchObject({ deleted: 1, more: false });
    expect(await keys(objects)).toEqual([...kept, theirs].sort());
    expect(lines.join("\n")).toContain("pruned 1 sealed object no seal refers to");
    s.close();
  });

  test("two store files in one directory: each has objects of its own, and a prune of one leaves the other's whole", async () => {
    const runsDir = tmp();
    await writeRun(runsDir, "ended");
    const dir = tmp();
    const files = ["store.sqlite", "tee.sqlite"].map((name) => {
      const path = join(dir, name);
      const db = openStoreForWrite(path);
      markFilled(db, 1);
      const lease = new WriterLease(db);
      lease.tryAcquire();
      return { path, db, lease, offsets: new OffsetStore(path), objects: objectsStoreFor(path, {}) };
    });
    for (const f of files) {
      const sink = sqliteSink(f.db, f.lease, f.objects);
      await new Collector({ cfg: readConfig({ runsDir, stateDb: f.path, sessionStore: null }), sink, offsets: f.offsets, log: () => {} }).pass();
      await sink.afterPass!(Date.now() + SEAL_QUIET_MS + 60_000);
    }
    const [a, b] = files as [(typeof files)[0], (typeof files)[0]];
    expect(a.objects.label).not.toBe(b.objects.label);
    const before = await keys(b.objects);
    expect(before.length).toBeGreaterThan(0);
    await pruneObjects(a.db, a.objects, () => {}, holds);
    expect(await keys(b.objects)).toEqual(before);
    expect((await sqliteRunStore(b.path).moveRows("ended")).length).toBeGreaterThan(0);
    for (const f of files) (f.offsets.close(), f.lease.release(), f.db.close());
  });

  test("a store id that is not 16 hex characters is refused loudly, and nothing is deleted: an empty one would have widened the prefix to sealed/", async () => {
    const { s, objects, own } = await sealedStore("named");
    const before = await keys(objects);
    await put(objects, sealedKey("feedfacefeedface", SQLITE_STORE_VERSION, "theirs", "moves"));
    const all = await keys(objects);
    for (const bad of ["", "../x", "FEEDFACEFEEDFACE", "0123456789abcde"]) {
      s.db.query("DELETE FROM prior_stores").run();
      s.db.query("INSERT INTO prior_stores (store_id) VALUES (?)").run(bad);
      await expect(pruneObjects(s.db, objects, () => {}, holds)).rejects.toBeInstanceOf(PruneRefused);
      expect(await keys(objects)).toEqual(all);
    }
    expect(before.every((k) => k.startsWith(`sealed/${own}/`))).toBe(true);
    // And the stores themselves refuse a key or prefix with an empty, `.` or `..` segment.
    for (const p of ["sealed//", "sealed/./", "sealed/../", "/sealed/"]) expect(() => objects.list(p)[Symbol.asyncIterator]().next()).toThrow(/not a prefix/);
    for (const k of ["sealed//x", "a/./b", "a/../b", "a/", "/a"]) await expect(objects.delete(k)).rejects.toThrow(/not a key/);
    expect(isStoreId(own)).toBe(true);
    expect([isStoreId(""), isStoreId("0123456789abcdef0"), isStoreId(7)]).toEqual([false, false, false]);
    s.close();
  });

  test("the lease is checked before every batch of deletions: lost, the prune stops there", async () => {
    const { s, objects, own } = await sealedStore("beside");
    for (let i = 0; i < PRUNE_BATCH + 20; i++) await put(objects, sealedKey(own, SQLITE_STORE_VERSION, `gone-${i}`, "moves"));
    let checks = 0;
    const lost = (): void => {
      if (++checks > 1) throw new Error("lease lost");
    };
    await expect(pruneObjects(s.db, objects, () => {}, lost)).rejects.toThrow("lease lost");
    const left = (await keys(objects)).filter((k) => k.includes("gone-"));
    expect(left).toHaveLength(20);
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
    const r = await pruneObjects(s.db, objects, () => {}, holds);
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
    const first = await pruneObjects(s.db, objects, (m) => lines.push(m), holds, { maxDeletes: 3, budgetMs: 60_000 });
    expect(first).toMatchObject({ deleted: 3, more: true });
    expect(lines.join("\n")).toContain("stopped at its bound");
    const second = await pruneObjects(s.db, objects, () => {}, holds, { maxDeletes: 100, budgetMs: 60_000 });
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
    const objects = dirBodyStore(`${path}.objects`, BESIDE_THE_FILE);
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
