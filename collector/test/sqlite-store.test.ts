/**
 * The collector's sqlite store: its single-writer lease, the one rule every
 * process chooses its store by, and what a restart costs (a v1 run's trace
 * samples are neither re-added nor, on an unchanged trace, refolded).
 */

import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Trajectory } from "../../runner/src/trajectory";
import { traceSamplesOf } from "../../runner/src/run-reader";
import { TRACE_SAMPLES_DERIVATION } from "../../runner/src/trace-samples";
import { recordDrain, traceOfReading, writeReadings } from "../../runner/test/fixtures/v1-session";
import { FANOUT_RUN, writeFanoutRun } from "../../runner/test/fixtures/fanout";
import { Collector } from "../src/collector";
import { readConfig } from "../src/config";
import { OffsetStore } from "../src/offsets";
import { type Sink } from "../src/sink";
import { derivedStoreOf, LEASE_MS, LeaseLost, openStoreForWrite, sqliteSink, storeReadiness, WriterLease } from "../src/sqlite-store";

const roots: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "collector-sqlite-"));
  roots.push(d);
  return d;
};
afterAll(() => {
  for (const d of roots) rmSync(d, { recursive: true, force: true });
});

describe("one writer per file", () => {
  test("a second collector is refused while the lease is fresh, and takes it once it is stale or released", () => {
    const path = join(tmp(), "store.sqlite");
    let now = 1_000_000;
    const a = new WriterLease(openStoreForWrite(path), () => now, "pod-a:1");
    const b = new WriterLease(openStoreForWrite(path), () => now, "pod-b:1");
    expect(a.tryAcquire().ok).toBe(true);
    // Its own lease again: fine (a restart of the same holder name).
    expect(a.tryAcquire().ok).toBe(true);
    now += LEASE_MS - 1;
    const refused = b.tryAcquire();
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.by).toMatchObject({ holder: "pod-a:1", ageMs: LEASE_MS - 1 });
    // A heartbeat keeps it.
    a.renew();
    now += LEASE_MS - 1;
    expect(b.tryAcquire().ok).toBe(false);
    // Stale: taken.
    now += 2;
    expect(b.tryAcquire().ok).toBe(true);
    expect(() => a.renew()).toThrow(LeaseLost);
    expect(a.lost).toBe(true);
    // Released: the next one takes it at once.
    b.release();
    expect(a.tryAcquire().ok).toBe(true);
  });

  test("a writer that lost the lease writes nothing more, and its error stops the service's loop", async () => {
    const path = join(tmp(), "store.sqlite");
    let now = 1_000_000;
    const dbA = openStoreForWrite(path);
    const a = new WriterLease(dbA, () => now, "pod-a:1");
    const b = new WriterLease(openStoreForWrite(path), () => now, "pod-b:1");
    a.tryAcquire();
    const sink = sqliteSink(dbA, a);
    const run = (id: string) => ({ run_id: id, archived: 0, started_at: 1, ingested_at: 1 });
    await sink.insert("runs", [run("r1")]);
    now += LEASE_MS;
    expect(b.tryAcquire().ok).toBe(true);
    let err: unknown = null;
    await sink.insert("runs", [run("r2")]).catch((e: unknown) => (err = e));
    expect(err).toBeInstanceOf(LeaseLost);
    expect((new Database(path, { readonly: true }).query("SELECT run_id FROM runs").all() as { run_id: string }[]).map((r) => r.run_id)).toEqual(["r1"]);
  });

  test("the process: a one-shot pass refuses while another collector holds the file", () => {
    const dir = tmp();
    const path = join(dir, "store.sqlite");
    const held = new WriterLease(openStoreForWrite(path), Date.now, "pod-other:7");
    held.tryAcquire();
    const r = Bun.spawnSync(["bun", join(import.meta.dir, "..", "src", "main.ts"), "--once"], {
      env: { ...process.env, CLICKHOUSE_URL: "", WRATHBENCH_STORE_DB: path, WRATHBENCH_RUNS_DIR: join(dir, "runs") },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("has a writer (pod-other:7");
    // A refused run filled nothing: readers still wait.
    expect(storeReadiness(path).ready).toBe(false);
    held.release();
    const ok = Bun.spawnSync(["bun", join(import.meta.dir, "..", "src", "main.ts"), "--once"], {
      env: { ...process.env, CLICKHOUSE_URL: "", WRATHBENCH_STORE_DB: path, WRATHBENCH_RUNS_DIR: join(dir, "runs") },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(ok.exitCode, ok.stderr.toString()).toBe(0);
    // It gave the lease back on the way out, and marked the file filled: its first pass is done.
    expect(new WriterLease(openStoreForWrite(path)).current()).toBeNull();
    expect(storeReadiness(path)).toEqual({ ready: true });
  }, 30_000);
});

describe("the one rule for which store", () => {
  test("WRATHBENCH_STORE_DB names the sqlite file; CLICKHOUSE_URL ClickHouse; neither none; both is refused", () => {
    const cases: Record<string, string | undefined>[] = [
      {},
      { CLICKHOUSE_URL: "" },
      { CLICKHOUSE_URL: "http://ch:8123" },
      { WRATHBENCH_STORE_DB: "/data/store/store.sqlite" },
      { WRATHBENCH_STORE_DB: "", CLICKHOUSE_URL: "http://ch:8123" },
    ];
    expect(cases.map((env) => derivedStoreOf(env).kind)).toEqual(["memory", "memory", "clickhouse", "sqlite", "clickhouse"]);
    expect(() => derivedStoreOf({ CLICKHOUSE_URL: "http://ch:8123", WRATHBENCH_STORE_DB: "/x" })).toThrow(/both/);
  });
});

describe("a restart reads a v1 run's trace from where the last process left it", () => {
  /** A v1 run whose trace holds `n` readings, its session left open for more. */
  function v1Run(runsDir: string, n: number) {
    const dir = join(runsDir, "run-v1");
    const traj = new Trajectory(dir);
    traj.writeMeta({ runId: "run-v1", harnessVersion: "h", startedAt: 1_000_000, config: { runId: "run-v1", driver: "openai", model: "m" } as never });
    traj.append({ t: "response", turn: 1, ts: 1_000_100 });
    traj.close();
    const readings = Array.from({ length: n }, (_, i) => ({ ts: 1_000_000 + i * 1000, level: 2 + Math.floor(i / 10), xp: i, map: 0, x: i, y: 0, z: 0 }));
    return { dir, session: writeReadings(dir, readings) };
  }

  /** A sink that counts the state rows it is handed, over the sqlite one. */
  function counting(inner: Sink): Sink & { states: number } {
    const s = {
      states: 0,
      async insert(table: string, rows: readonly unknown[]) {
        if (table === "states") s.states += rows.length;
        await inner.insert(table, rows);
      },
      exec: inner.exec,
    };
    return s;
  }

  test("an unchanged trace writes nothing after a restart, a grown one only its new samples, and --replay all of them", async () => {
    const root = tmp();
    const runsDir = join(root, "runs");
    const path = join(root, "store.sqlite");
    const { dir, session } = v1Run(runsDir, 40);
    const n = traceSamplesOf(dir).length;
    expect(n).toBeGreaterThan(0);

    /** A collector process: its own sink, offsets and lease over the one file. */
    const proc = () => {
      const db = openStoreForWrite(path);
      const lease = new WriterLease(db);
      lease.tryAcquire();
      const sink = counting(sqliteSink(db, lease));
      const offsets = new OffsetStore(path);
      const collector = new Collector({ cfg: readConfig({ runsDir, stateDb: path, sessionStore: null }), sink, offsets, log: () => {} });
      return { collector, sink, close: () => (offsets.close(), lease.release(), db.close()) };
    };

    const first = proc();
    await first.collector.pass();
    expect(first.sink.states).toBe(n);
    first.close();

    const second = proc();
    await second.collector.pass();
    expect(second.sink.states).toBe(0);
    // The trace grows: only the new samples are written.
    const more = traceOfReading({ ts: 1_100_000, level: 9, xp: 1, map: 0, x: 1, y: 1, z: 0 });
    session.clock.now = 1_100_000;
    session.writer.ingest(recordDrain(more));
    const grown = traceSamplesOf(dir).length;
    expect(grown).toBeGreaterThan(n);
    await second.collector.pass();
    expect(second.sink.states).toBe(grown - n);
    second.close();

    const third = proc();
    third.collector.replayFromZero();
    await third.collector.pass();
    expect(third.sink.states).toBe(grown);
    third.close();

    // A mark another revision of the fold left: every sample is added again, from the first.
    const db = new Database(path);
    const mark = (db.query(`SELECT sig FROM file_signature WHERE run_id = 'run-v1' AND file = 'trace'`).get() as { sig: string }).sig;
    expect(mark).toStartWith(`d${TRACE_SAMPLES_DERIVATION}:${grown}|`);
    db.query(`UPDATE file_signature SET sig = ? WHERE run_id = 'run-v1' AND file = 'trace'`).run(mark.replace(/^d\d+:/, `d${TRACE_SAMPLES_DERIVATION + 1}:`));
    db.close();
    const fourth = proc();
    await fourth.collector.pass();
    expect(fourth.sink.states).toBe(grown);
    fourth.close();
    await session.writer.close();
  });

  /** A collector process over `path`: its own sink, offsets and lease over the one file. */
  function procOver(runsDir: string, path: string) {
    const db = openStoreForWrite(path);
    const lease = new WriterLease(db);
    lease.tryAcquire();
    const sink = counting(sqliteSink(db, lease));
    const offsets = new OffsetStore(path);
    const collector = new Collector({ cfg: readConfig({ runsDir, stateDb: path, sessionStore: null }), sink, offsets, log: () => {} });
    return { collector, sink, close: () => (offsets.close(), lease.release(), db.close()) };
  }
  /** Every state row the store holds, as text, in key order: what two stores must agree on. */
  function storedStates(path: string): string[] {
    const db = new Database(path, { readonly: true });
    const rows = db.query("SELECT s.run_id, t.* FROM states t JOIN series s USING (sid) ORDER BY s.run_id, t.ts, t.seq").all() as Record<string, unknown>[];
    db.close();
    return rows.map(({ sid: _sid, ...r }) => JSON.stringify(r));
  }
  /**
   * One pass into a new file: what the store should hold. Over a copy of the
   * runs, because the fold is kept per session directory for the process's
   * life (`sessionSamplesOf`), and a replay over the same directories would
   * be handed whatever this process last folded of them.
   */
  async function freshReplay(runsDir: string): Promise<string[]> {
    const root = tmp();
    const copy = join(root, "runs");
    cpSync(runsDir, copy, { recursive: true });
    const path = join(root, "fresh.sqlite");
    const p = procOver(copy, path);
    await p.collector.pass();
    p.close();
    return storedStates(path);
  }
  function traceMarkOf(path: string, id: string): string | null {
    const db = new Database(path, { readonly: true });
    const r = db.query("SELECT sig FROM file_signature WHERE run_id = ? AND file = 'trace'").get(id) as { sig: string } | null;
    db.close();
    return r?.sig ?? null;
  }
  /** A v1 run whose readings a minute apart span several five-minute trace segments; its session closed. */
  async function segmentedRun(runsDir: string, n: number): Promise<string> {
    const dir = join(runsDir, "run-seg");
    const traj = new Trajectory(dir);
    traj.writeMeta({ runId: "run-seg", harnessVersion: "h", startedAt: 1_000_000, config: { runId: "run-seg", driver: "openai", model: "m" } as never });
    traj.append({ t: "response", turn: 1, ts: 1_000_100 });
    traj.close();
    const reading = (i: number) => ({ ts: 1_000_000 + i * 61_000, level: 2 + Math.floor(i / 10), xp: i, map: 0, x: i, y: 0, z: 0, money: i });
    const s = writeReadings(dir, [reading(0)]);
    for (let i = 1; i < n; i++) {
      s.clock.now = reading(i).ts;
      s.writer.ingest(recordDrain(traceOfReading(reading(i))));
    }
    await s.writer.close();
    return dir;
  }

  test("a trace that grew while the collector was down: the restart adds the new samples, and the store is a fresh replay's", async () => {
    const root = tmp();
    const runsDir = join(root, "runs");
    const path = join(root, "store.sqlite");
    const { dir, session } = v1Run(runsDir, 30);
    const n = traceSamplesOf(dir).length;
    const first = procOver(runsDir, path);
    await first.collector.pass();
    first.close();
    // Down: the run goes on.
    for (let i = 0; i < 5; i++) {
      session.clock.now = 1_200_000 + i * 61_000;
      session.writer.ingest(recordDrain(traceOfReading({ ts: session.clock.now, level: 8, xp: i, map: 0, x: i, y: 2, z: 0 })));
    }
    await session.writer.close();
    const grown = traceSamplesOf(dir).length;
    expect(grown).toBeGreaterThan(n);
    const second = procOver(runsDir, path);
    await second.collector.pass();
    expect(second.sink.states).toBe(grown - n);
    second.close();
    expect(storedStates(path)).toEqual(await freshReplay(runsDir));
  });

  test("a read stopped short by an unreadable segment leaves no mark; the next pass, or the next process, reads it whole", async () => {
    const root = tmp();
    const runsDir = join(root, "runs");
    const path = join(root, "store.sqlite");
    const dir = await segmentedRun(runsDir, 60);
    const traceDir = join(dir, "session", "trace");
    const segs = readdirSync(traceDir).sort();
    expect(segs.length).toBeGreaterThan(4);
    // A middle segment that cannot be read for one pass (a compress mid-rename, say): a directory where its file was.
    const victim = join(traceDir, segs[Math.floor(segs.length / 2)]!);
    renameSync(victim, `${victim}.aside`);
    mkdirSync(victim);
    const first = procOver(runsDir, path);
    await first.collector.pass();
    const short = first.sink.states;
    first.close();
    expect(traceMarkOf(path, "run-seg")).toBeNull();
    rmdirSync(victim);
    renameSync(`${victim}.aside`, victim);
    const whole = await freshReplay(runsDir);
    expect(short).toBeLessThan(whole.length);
    // A restart: nothing in the shape moved, and it still reads the trace and fills the store.
    const second = procOver(runsDir, path);
    await second.collector.pass();
    second.close();
    expect(storedStates(path)).toEqual(whole);
    expect(traceMarkOf(path, "run-seg")).toStartWith(`d${TRACE_SAMPLES_DERIVATION}:${whole.length}|`);
    // And only then does a restart skip it.
    const third = procOver(runsDir, path);
    await third.collector.pass();
    expect(third.sink.states).toBe(0);
    third.close();
  });

  test("the same process reads on from a short read on its next pass", async () => {
    const root = tmp();
    const runsDir = join(root, "runs");
    const path = join(root, "store.sqlite");
    const dir = await segmentedRun(runsDir, 45);
    const traceDir = join(dir, "session", "trace");
    const segs = readdirSync(traceDir).sort();
    const victim = join(traceDir, segs[1]!);
    renameSync(victim, `${victim}.aside`);
    mkdirSync(victim);
    const p = procOver(runsDir, path);
    await p.collector.pass();
    rmdirSync(victim);
    renameSync(`${victim}.aside`, victim);
    // Nothing the pass's signature looks at moved; the collector is told the run moved by touching the trajectory.
    appendFileSync(join(dir, "trajectory.jsonl"), `${JSON.stringify({ t: "harness", kind: "note", ts: 1_000_200 })}\n`);
    await p.collector.pass();
    p.close();
    expect(storedStates(path)).toEqual(await freshReplay(runsDir));
    expect(traceMarkOf(path, "run-seg")).not.toBeNull();
  });

  test("a fan-out run's characters restart from their own marks", async () => {
    const root = tmp();
    const runsDir = join(root, "runs");
    const path = join(root, "store.sqlite");
    await writeFanoutRun(runsDir, { closed: true });
    const first = procOver(runsDir, path);
    await first.collector.pass();
    expect(first.sink.states).toBeGreaterThan(0);
    first.close();
    for (const c of ["Alfa", "Bravo"]) expect(traceMarkOf(path, `${FANOUT_RUN}~${c}`)).toStartWith(`d${TRACE_SAMPLES_DERIVATION}:`);
    const second = procOver(runsDir, path);
    await second.collector.pass();
    expect(second.sink.states).toBe(0);
    second.close();
    expect(storedStates(path)).toEqual(await freshReplay(runsDir));
  });
});

describe("the offsets share the store's file", () => {
  test("an offset write waits out another process's write lock rather than failing at once", async () => {
    const path = join(tmp(), "store.sqlite");
    openStoreForWrite(path).close();
    const offsets = new OffsetStore(path);
    // Another process (a standby asking for the lease, an operator's --once) holding the write lock briefly.
    const holder = Bun.spawn(["bun", "-e", `const { Database } = require("bun:sqlite"); const d = new Database(${JSON.stringify(path)}); d.exec("BEGIN IMMEDIATE"); console.log("held"); setTimeout(() => { d.exec("COMMIT"); process.exit(0); }, 600);`], { stdout: "pipe" });
    const reader = holder.stdout.getReader();
    await reader.read();
    const t = Date.now();
    offsets.setSignature("r", "trace", "x");
    expect(Date.now() - t).toBeGreaterThan(100);
    expect(offsets.signature("r", "trace")).toBe("x");
    await holder.exited;
    offsets.close();
  }, 20_000);
});
