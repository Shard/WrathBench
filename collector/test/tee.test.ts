/**
 * The tee (`collector/src/tee.ts`): the sqlite store filled by a lane of its
 * own beside ClickHouse. What it must hold:
 *
 * - the file it fills is the file a deployment on the store would have, from
 *   the first byte of every run, whatever ClickHouse's offsets say;
 * - whatever becomes of the sqlite lane (it throws, its thread dies, its lease
 *   is taken, its file will not open) is a log line and a restart, and never
 *   stops or holds back ClickHouse's lane;
 * - the lease is the file's, as for any writer: a one-shot tee beside a
 *   running writer is refused, and says so.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Trajectory } from "../../runner/src/trajectory";
import { recordDrain, recordedMove, writeReadings } from "../../runner/test/fixtures/v1-session";
import { writeFanoutRun } from "../../runner/test/fixtures/fanout";
import { readConfig } from "../src/config";
import { runSqliteLane } from "../src/sqlite-lane";
import { openStoreForWrite, storeReadiness, WriterLease } from "../src/sqlite-store";
import { runTee } from "../src/tee";

const roots: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "collector-tee-"));
  roots.push(d);
  return d;
};
afterAll(() => {
  for (const d of roots) rmSync(d, { recursive: true, force: true });
});

async function writeRuns(runsDir: string): Promise<void> {
  for (const runId of ["tee-a", "tee-b"]) {
    const dir = join(runsDir, runId);
    const traj = new Trajectory(dir, { now: () => 1_000_000 });
    traj.writeMeta({ runId, harnessVersion: "h", startedAt: 1_000_000, config: { runId, driver: "openai", model: "m", race: 1, class: 1, character: "Teewick" } as never });
    traj.append({ t: "request", turn: 1, ts: 1_000_100, messages: [{ role: "user", content: "go" }] });
    traj.append({ t: "response", turn: 1, ts: 1_000_200, usage: { prompt_tokens: 10, completion_tokens: 5 } });
    traj.close();
    const s = writeReadings(dir, [
      { ts: 1_000_400, level: 2, xp: 50, map: 0, x: 10, y: 20, z: 30, money: 5 },
      { ts: 1_000_460, level: 3, xp: 10, map: 0, x: 11, y: 21, z: 30, money: 9 },
    ]);
    s.writer.ingest(recordDrain({ moves: [recordedMove({ ts: 1_000_410, moveId: 1, map: 0, x: 7, y: 8, z: 9 })] }));
    await s.writer.close();
  }
  await writeFanoutRun(runsDir, { closed: true });
}

/** Every row of the tables a reader reads, in key order, without the pass's own clock. */
function contents(path: string): unknown {
  const db = new Database(path, { readonly: true });
  // The tee's worker may still be closing the file, which locks it for a moment.
  db.exec("PRAGMA busy_timeout = 5000");
  try {
    const all = (sql: string) => (db.query(sql).all() as Record<string, unknown>[]).map(({ ingested_at: _i, ...r }) => r);
    return {
      runs: all("SELECT * FROM runs ORDER BY run_id"),
      totals: all("SELECT run_id, totals_json, fact_json FROM run_totals ORDER BY run_id"),
      series: all("SELECT run_id, states_n, moves_n FROM series ORDER BY run_id"),
      states: all("SELECT s.run_id, t.* FROM states t JOIN series s USING (sid) ORDER BY s.run_id, t.ts, t.seq"),
      items: all("SELECT s.run_id, t.ts, t.seq, t.items FROM state_items t JOIN series s USING (sid) ORDER BY s.run_id, t.ts, t.seq"),
      moves: all("SELECT s.run_id, t.* FROM moves t JOIN series s USING (sid) ORDER BY s.run_id, t.ts, t.seq"),
      latest: all("SELECT * FROM latest ORDER BY run_id"),
    };
  } finally {
    db.close();
  }
}

const quiet = (): void => {};

describe("the sqlite lane", () => {
  test("a one-shot lane fills the file and marks it filled; beside a running writer it is refused", async () => {
    const runsDir = tmp();
    await writeRuns(runsDir);
    const path = join(tmp(), "store.sqlite");
    const cfg = readConfig({ runsDir, sessionStore: null });
    const end = await runSqliteLane({ path, cfg, once: true, replay: false, signal: new AbortController().signal, log: quiet, seal: false });
    expect(end.kind).toBe("done");
    expect(storeReadiness(path).ready).toBe(true);
    const held = new WriterLease(openStoreForWrite(path), Date.now, "elsewhere:1");
    expect(held.tryAcquire().ok).toBe(true);
    const refused = await runSqliteLane({ path, cfg, once: true, replay: false, signal: new AbortController().signal, log: quiet, seal: false });
    expect(refused).toMatchObject({ kind: "refused" });
    expect(refused.kind === "refused" && refused.why).toContain("elsewhere:1");
    held.release();
  });

  test("a file another build laid out is refused, not read", async () => {
    const path = join(tmp(), "store.sqlite");
    const db = new Database(path);
    db.exec("CREATE TABLE x (a); PRAGMA user_version = 999");
    db.close();
    const end = await runSqliteLane({ path, cfg: readConfig({ runsDir: tmp(), sessionStore: null }), once: true, replay: false, signal: new AbortController().signal, log: quiet, seal: false });
    expect(end).toMatchObject({ kind: "refused" });
  });
});

describe("the tee", () => {
  test("its one-shot pass, in its worker, fills the same file a store of its own would have", async () => {
    const runsDir = tmp();
    await writeRuns(runsDir);
    const cfg = readConfig({ runsDir, sessionStore: null });
    const alone = join(tmp(), "alone.sqlite");
    expect((await runSqliteLane({ path: alone, cfg, once: true, replay: false, signal: new AbortController().signal, log: quiet, seal: false })).kind).toBe("done");
    const teed = join(tmp(), "tee.sqlite");
    const lines: string[] = [];
    expect(await runTee({ path: teed, cfg, once: true, replay: true, signal: new AbortController().signal, log: (m) => lines.push(m) })).toBe(true);
    expect(storeReadiness(teed).ready).toBe(true);
    expect(contents(teed)).toEqual(contents(alone));
    expect((contents(teed) as { states: unknown[] }).states.length).toBeGreaterThan(0);
    expect(lines.join("\n")).toContain("collector (sqlite tee): pass over");
  });

  test.each(["reply", "throw", "lost"])("a lane that ends unasked (%s) is logged and started again, and stopping the tee stops it", async (how) => {
    const ac = new AbortController();
    const lines: string[] = [];
    let starts = 0;
    const done = runTee({
      // The stand-in fails by the file's name.
      path: join(tmp(), `${how}.sqlite`),
      cfg: readConfig({ runsDir: tmp(), sessionStore: null }),
      once: false,
      replay: false,
      signal: ac.signal,
      log: (m) => {
        lines.push(m);
        if (m.includes("starting it again")) starts++;
        if (starts >= 2 || (how === "lost" && starts >= 1)) ac.abort();
      },
      workerUrl: new URL("./fixtures/tee-failing-worker.ts", import.meta.url),
      backoffMs: { first: 5, max: 20 },
      stopGraceMs: 2_000,
    });
    expect(await done).toBe(true);
    const text = lines.join("\n");
    expect(text).toContain("ClickHouse carries on");
    if (how === "reply") expect(text).toContain("it threw: Error: disk I/O error");
    if (how === "throw") expect(text).toContain("its thread failed");
    if (how === "lost") expect(text).toContain("another collector took its writer lease");
  }, 30_000);

  test("a lane that does not stop in its grace is ended, and its lease given up for it rather than left for two minutes", async () => {
    const path = join(tmp(), "hang.sqlite");
    const ac = new AbortController();
    const done = runTee({
      path,
      cfg: readConfig({ runsDir: tmp(), sessionStore: null }),
      once: false,
      replay: false,
      signal: ac.signal,
      log: () => {},
      workerUrl: new URL("./fixtures/tee-failing-worker.ts", import.meta.url),
      stopGraceMs: 200,
    });
    const holder = (): string | null => {
      if (!existsSync(path)) return null;
      const db = new Database(path, { readonly: true });
      try {
        return (db.query("SELECT holder FROM writer WHERE id = 1").get() as { holder: string } | null)?.holder ?? null;
      } catch {
        return null;
      } finally {
        db.close();
      }
    };
    const deadline = Date.now() + 10_000;
    while (holder() === null && Date.now() < deadline) await Bun.sleep(20);
    expect(holder()).not.toBeNull();
    ac.abort();
    expect(await done).toBe(true);
    expect(holder()).toBeNull();
  }, 20_000);

  test("a one-shot tee whose lane fails says so and reports failure", async () => {
    const lines: string[] = [];
    const ok = await runTee({
      path: join(tmp(), "never.sqlite"),
      cfg: readConfig({ runsDir: tmp(), sessionStore: null }),
      once: true,
      replay: false,
      signal: new AbortController().signal,
      log: (m) => lines.push(m),
      workerUrl: new URL("./fixtures/tee-failing-worker.ts", import.meta.url),
    });
    expect(ok).toBe(false);
    expect(lines.join("\n")).toContain("the pass did not finish");
  });
});

describe("the process: ClickHouse's lane whatever the sqlite lane does", () => {
  /** A stand-in ClickHouse that takes every insert and counts the rows of each table. */
  function stubClickhouse() {
    const rows = new Map<string, number>();
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const q = new URL(req.url).searchParams.get("query") ?? "";
        const table = /INSERT INTO \w+\.(\w+)/.exec(q)?.[1];
        const body = await req.text();
        if (table !== undefined) rows.set(table, (rows.get(table) ?? 0) + body.split("\n").filter((l) => l.length > 0).length);
        return new Response("");
      },
    });
    return { url: `http://127.0.0.1:${server.port}`, rows, stop: () => server.stop(true) };
  }

  async function collect(env: Record<string, string>): Promise<{ code: number; out: string }> {
    const p = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "main.ts"), "--once", "--no-schema"], {
      env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, out: out + err };
  }

  test("an unopenable tee file: ClickHouse gets every row, the failure is said, and the exit says it", async () => {
    const runsDir = tmp();
    await writeRuns(runsDir);
    // A file where its directory should be: nothing can open the store under it.
    const blocker = join(tmp(), "not-a-directory");
    writeFileSync(blocker, "");
    const bad = join(blocker, "store.sqlite");
    const ch = stubClickhouse();
    try {
      const r = await collect({ CLICKHOUSE_URL: ch.url, WRATHBENCH_RUNS_DIR: runsDir, WRATHBENCH_COLLECTOR_DB: join(tmp(), "offsets.sqlite"), WRATHBENCH_STORE_TEE_DB: bad });
      expect(r.code).toBe(1);
      expect(r.out).toContain("collector: pass over 3 runs");
      expect(r.out).toContain("collector (sqlite tee): the pass did not finish");
      expect(ch.rows.get("states") ?? 0).toBeGreaterThan(0);
      expect(ch.rows.get("runs")).toBe(3);
    } finally {
      ch.stop();
    }
  }, 30_000);

  test("a tee file another build laid out is deleted and filled again, not refused", async () => {
    const runsDir = tmp();
    await writeRuns(runsDir);
    const path = join(tmp(), "store.sqlite");
    // A store file, as another build would have laid it out.
    const db = openStoreForWrite(path);
    db.exec("PRAGMA user_version = 999");
    db.close();
    const ch = stubClickhouse();
    try {
      const r = await collect({ CLICKHOUSE_URL: ch.url, WRATHBENCH_RUNS_DIR: runsDir, WRATHBENCH_COLLECTOR_DB: join(tmp(), "offsets.sqlite"), WRATHBENCH_STORE_TEE_DB: path });
      expect(r.out).toContain("is layout 999");
      expect(r.out).toContain("deleting it to fill it again from the runs");
      expect(r.code).toBe(0);
      expect(storeReadiness(path).ready).toBe(true);
    } finally {
      ch.stop();
    }
  }, 30_000);

  test("never deleted: a file that is not a store, a store another collector is writing, the offsets file, the config store", async () => {
    const runsDir = tmp();
    await writeRuns(runsDir);
    const ch = stubClickhouse();
    try {
      // A sqlite file of another kind at version 0: the collector's offsets, the config store.
      const other = join(tmp(), "other.sqlite");
      const o = new Database(other);
      o.exec("CREATE TABLE file_offset (run_id TEXT, file TEXT, offset INTEGER, next_line INTEGER)");
      o.close();
      const r1 = await collect({ CLICKHOUSE_URL: ch.url, WRATHBENCH_RUNS_DIR: runsDir, WRATHBENCH_COLLECTOR_DB: join(tmp(), "offsets.sqlite"), WRATHBENCH_STORE_TEE_DB: other });
      expect(r1.code).toBe(1);
      expect(r1.out).toContain("is not a sqlite store");
      expect(new Database(other, { readonly: true }).query("SELECT name FROM sqlite_master").all()).toEqual([{ name: "file_offset" }]);
      // A store of another layout whose writer is alive.
      const held = join(tmp(), "store.sqlite");
      const h = openStoreForWrite(held);
      const lease = new WriterLease(h, Date.now, "elsewhere:7");
      expect(lease.tryAcquire().ok).toBe(true);
      h.exec("PRAGMA user_version = 999");
      const r2 = await collect({ CLICKHOUSE_URL: ch.url, WRATHBENCH_RUNS_DIR: runsDir, WRATHBENCH_COLLECTOR_DB: join(tmp(), "offsets.sqlite"), WRATHBENCH_STORE_TEE_DB: held });
      expect(r2.code).toBe(1);
      expect(r2.out).toContain("has a writer (elsewhere:7)");
      expect(existsSync(held)).toBe(true);
      lease.release();
      h.close();
      // The offsets file or the config store named as the tee's: refused before anything runs.
      const offsets = join(tmp(), "offsets.sqlite");
      const r3 = await collect({ CLICKHOUSE_URL: ch.url, WRATHBENCH_RUNS_DIR: runsDir, WRATHBENCH_COLLECTOR_DB: offsets, WRATHBENCH_STORE_TEE_DB: offsets });
      expect(r3.code).toBe(1);
      expect(r3.out).toContain("is the collector's offsets file");
      const config = join(tmp(), "config.sqlite");
      const r4 = await collect({ CLICKHOUSE_URL: ch.url, WRATHBENCH_RUNS_DIR: runsDir, WRATHBENCH_COLLECTOR_DB: join(tmp(), "o.sqlite"), WRATHBENCH_CONFIG_DB: config, WRATHBENCH_STORE_TEE_DB: config });
      expect(r4.code).toBe(1);
      expect(r4.out).toContain("is the config store");
    } finally {
      ch.stop();
    }
  }, 60_000);

  test("a ClickHouse that is not there at boot parks its own lane and not the tee's; a stop ends both", async () => {
    const runsDir = tmp();
    await writeRuns(runsDir);
    const path = join(tmp(), "store.sqlite");
    // A port nothing listens on: the schema step waits on it for as long as the process runs.
    const closed = Bun.serve({ port: 0, fetch: () => new Response("") });
    const url = `http://127.0.0.1:${closed.port}`;
    closed.stop(true);
    const p = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "main.ts")], {
      env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", CLICKHOUSE_URL: url, WRATHBENCH_RUNS_DIR: runsDir, WRATHBENCH_COLLECTOR_DB: join(tmp(), "offsets.sqlite"), WRATHBENCH_STORE_TEE_DB: path },
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    const deadline = Date.now() + 20_000;
    while (!(existsSync(path) && storeReadiness(path).ready) && Date.now() < deadline) await Bun.sleep(100);
    expect(storeReadiness(path).ready).toBe(true);
    p.kill("SIGTERM");
    expect(await p.exited).toBe(0);
    const text = (await out).join("");
    expect(text).toContain("clickhouse unavailable, retrying");
    expect(text).not.toContain("schema applied");
  }, 40_000);

  test("a good tee file: both stores filled in the one run, exit 0", async () => {
    const runsDir = tmp();
    await writeRuns(runsDir);
    const path = join(tmp(), "store.sqlite");
    const ch = stubClickhouse();
    try {
      const r = await collect({ CLICKHOUSE_URL: ch.url, WRATHBENCH_RUNS_DIR: runsDir, WRATHBENCH_COLLECTOR_DB: join(tmp(), "offsets.sqlite"), WRATHBENCH_STORE_TEE_DB: path });
      expect(r.out).toContain("collector (sqlite tee): pass over 3 runs");
      expect(r.code).toBe(0);
      expect(storeReadiness(path).ready).toBe(true);
      const states = (contents(path) as { states: unknown[] }).states.length;
      expect(ch.rows.get("states")).toBe(states);
    } finally {
      ch.stop();
    }
  }, 30_000);

  test("the tee beside WRATHBENCH_STORE_DB is refused before anything is read", async () => {
    const r = await collect({ WRATHBENCH_STORE_DB: join(tmp(), "a.sqlite"), WRATHBENCH_STORE_TEE_DB: join(tmp(), "b.sqlite"), WRATHBENCH_RUNS_DIR: tmp() });
    expect(r.code).toBe(1);
    expect(r.out).toContain("unset one of them");
  });
});
