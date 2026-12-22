/**
 * The sqlite store against the in-memory twin and ClickHouse: the same
 * collector pass over the same runs, read back through each `RunStore`, must
 * give the same rows for every method, and the viewer must serve the same
 * bytes off each for every listing route and a run's own routes, whatever
 * order a store reads its rows in.
 *
 * ClickHouse is not here, so its store (`clickhouseStore`, its SQL and its
 * parsing included) is served the twin's rows through a stand-in `fetch`, in
 * reverse, which is an order no real store reads in: what the bodies must not
 * depend on.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Collector } from "../../collector/src/collector";
import { readConfig } from "../../collector/src/config";
import { OffsetStore } from "../../collector/src/offsets";
import { dirBodyStore, s3BodyStore } from "../../collector/src/body-store";
import { fakeS3 } from "../../collector/test/fixtures/fake-s3";
import { SEAL_QUIET_MS, SealedSeriesUnreadable, sealedKey } from "../../collector/src/sealed";
import { ObjectsElsewhere, objectsIdentityOf } from "../../collector/src/sqlite-store";
import { markFilled, openStoreForWrite, sqliteSink, sqliteStoreNotReady, SQLITE_STORE_VERSION, StoreNotReady, WriterLease } from "../../collector/src/sqlite-store";
import { readRunRow } from "../../runner/src/run-reader";
import { Trajectory } from "../../runner/src/trajectory";
import { writeLegacy05Moves, writeLegacy05Run } from "../../runner/test/fixtures/legacy05-writer";
import { recordDrain, recordedMove, writeReadings } from "../../runner/test/fixtures/v1-session";
import { writeFanoutRun, FANOUT_RUN } from "../../runner/test/fixtures/fanout";
import { createRenderer } from "../snapshot";
import { createApi } from "../api";
import { normalizeBody } from "../body-compare";
import { clickhouseStore, latestStatesOf, localRunStore, storeFor, type RunStore, type StateTableRow } from "../clickhouse";
import { sqliteRunStore } from "../sqlite-store";
import { Database } from "bun:sqlite";

const roots: string[] = [];
const tmp = (prefix: string): string => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  roots.push(d);
  return d;
};
afterAll(() => {
  for (const d of roots) rmSync(d, { recursive: true, force: true });
});

/** One run as the runner writes one; every run here starts in the same millisecond, so a listing's order is all ties. */
function writeRun(runsDir: string, runId: string, o: { v1?: boolean; terminated?: boolean } = {}): string {
  const dir = join(runsDir, runId);
  let clock = 1_000_000;
  const traj = new Trajectory(dir, { now: () => clock++ });
  traj.writeMeta({
    runId,
    harnessVersion: "h",
    startedAt: 1_000_000,
    config: { runId, driver: "openai", model: "a-model", apiBase: "https://openrouter.ai/api/v1", race: 3, class: 1, character: "Brakk" } as never,
  });
  traj.setCharacter(runId, "Brakk");
  traj.append({ t: "request", turn: 1, ts: 1_000_100, messages: [{ role: "user", content: "go" }] });
  traj.append({ t: "response", turn: 1, ts: 1_000_200, usage: { prompt_tokens: 10, completion_tokens: 5 } });
  if (o.terminated !== false) traj.setTermination(runId, "episode-elapsed" as never, "done");
  traj.close();
  if (o.v1 !== true) {
    writeLegacy05Run(dir, readRunRow(dir, runId)!, [
      { ts: 1_000_300, level: 3, xp: 900, map: 0, x: 1, y: 2, z: 3, money: 0, questsCompleted: 2, turn: 1 },
      { ts: 1_000_301, level: 4, xp: 120, map: 0, x: 4, y: 5, z: 6, money: 71, turn: 2, items: [{ name: "Invented Jerky", count: 4, equipped: false }] },
      { ts: 1_000_302, level: 0, xp: 5, map: 0, x: 4, y: 5, z: 6, turn: 3 },
    ]);
    writeLegacy05Moves(dir, runId, [
      { ts: clock++, moveId: 1, map: 0, x: 7, y: 8, z: 9 },
      { ts: clock++, moveId: 1, map: 0, x: 7, y: 8, z: 9, status: "arrived" },
    ]);
  }
  return dir;
}

/** A v1 run with trace samples and moves in its session record. */
async function writeV1(runsDir: string, runId: string): Promise<string> {
  const dir = writeRun(runsDir, runId, { v1: true });
  const s = writeReadings(dir, [
    { ts: 1_000_400, level: 2, xp: 50, map: 0, x: 10, y: 20, z: 30, money: 5 },
    { ts: 1_000_460, level: 3, xp: 10, map: 0, x: 11, y: 21, z: 30, money: 9 },
  ]);
  s.writer.ingest(recordDrain({ moves: [recordedMove({ ts: 1_000_410, moveId: 1, map: 0, x: 7, y: 8, z: 9 })] }));
  await s.writer.close();
  return dir;
}

/** One collector pass into a sqlite file, as the service makes it (the lease held). */
async function collectInto(runsDir: string, path: string, filled = true): Promise<void> {
  const db = openStoreForWrite(path);
  const lease = new WriterLease(db);
  expect(lease.tryAcquire().ok).toBe(true);
  const offsets = new OffsetStore(path);
  await new Collector({ cfg: readConfig({ runsDir, stateDb: path, sessionStore: null }), sink: sqliteSink(db, lease), offsets, log: () => {} }).pass();
  if (filled) markFilled(db, Date.now());
  offsets.close();
  lease.release();
  db.close();
}

/**
 * Two live v1 runs, launched in the same millisecond, each reading at the
 * same moment a few seconds ago, their sessions left open: the map lists
 * both, and only the run-id tie-break orders them.
 */
const LIVE_AT = Date.now() - 5_000;
function writeLive(runsDir: string, runId: string): void {
  const dir = join(runsDir, runId);
  const traj = new Trajectory(dir, { now: () => LIVE_AT });
  traj.writeMeta({
    runId,
    harnessVersion: "h",
    startedAt: 1_000_000,
    config: { runId, driver: "openai", model: "a-model", apiBase: "https://openrouter.ai/api/v1", race: 3, class: 1, character: "Brakk" } as never,
  });
  traj.setCharacter(runId, "Brakk");
  traj.append({ t: "request", turn: 1, ts: LIVE_AT, messages: [{ role: "user", content: "go" }] });
  traj.close();
  writeReadings(dir, [{ ts: LIVE_AT, level: 7, xp: 70, map: 0, x: -9000, y: 100, z: 50, money: 3 }]);
}

async function bothStores(runsDir: string): Promise<{ mem: RunStore; sql: RunStore; path: string }> {
  const path = join(tmp("viewer-sqlite-"), "store.sqlite");
  await collectInto(runsDir, path);
  return { mem: localRunStore(runsDir), sql: sqliteRunStore(path), path };
}

/** Rows as both stores mean them: `ingested_at` is each pass's own clock, and `items` is not a series column (the ClickHouse store selects without it too). */
const strip = <T extends object>(r: T): Partial<T> => {
  const { ingested_at: _i, items: _t, ...rest } = r as T & { ingested_at?: unknown; items?: unknown };
  return rest as Partial<T>;
};
const byId = <T extends { run_id: string }>(rows: T[]): Partial<T>[] => [...rows].sort((a, b) => (a.run_id < b.run_id ? -1 : 1)).map(strip);
const rows = <T extends object>(r: T[]): Partial<T>[] => r.map(strip);
const sortedMap = <V>(m: Map<string, V>): [string, V][] => [...m.entries()].sort(([a], [b]) => (a < b ? -1 : 1));

// ------------------------------------------------------------------ the corpus

const RUNS = tmp("viewer-sqlite-runs-");
writeRun(RUNS, "run-b");
writeRun(RUNS, "run-a");
writeRun(RUNS, "run-c");
writeRun(join(RUNS, "archive"), "run-old");
await writeV1(RUNS, "run-v1");
await writeFanoutRun(RUNS, { closed: true });
// A fan-out run that has ended, whose characters a seal takes.
{
  const dir = await writeFanoutRun(RUNS, { runId: "fanout-ended", closed: true });
  const t = new Trajectory(dir, { now: () => 1_762_000_400_000 });
  await t.setTermination("fanout-ended", "episode-elapsed" as never, "done");
  t.close();
}
writeLive(RUNS, "run-live-b");
writeLive(RUNS, "run-live-a");
const IDS = ["run-a", "run-b", "run-c", "run-old", "run-v1", `${FANOUT_RUN}~Alfa`, `${FANOUT_RUN}~Bravo`, FANOUT_RUN, "fanout-ended~Alfa", "fanout-ended", "run-nothing"];
const { mem, sql, path: SQL_PATH } = await bothStores(RUNS);

/** A store file copied whole: with its WAL, where an open reader may have kept the last commits. */
function copyStore(from: string, to: string): void {
  cpSync(from, to);
  for (const side of ["-wal"]) if (existsSync(`${from}${side}`)) cpSync(`${from}${side}`, `${to}${side}`);
}

/**
 * The same file with every finished series sealed (`collector/src/sealed.ts`):
 * its inventory and moves moved out to objects in `objects/` beside it. Passes'
 * `afterPass` at a clock past the quiet window, as the collector's next passes
 * would be, until nothing is left to seal.
 */
async function sealedCopy(from: string): Promise<string> {
  const path = join(tmp("viewer-sqlite-sealed-"), "store.sqlite");
  copyStore(from, path);
  const db = openStoreForWrite(path);
  const lease = new WriterLease(db);
  lease.tryAcquire();
  await sealAll(db, sqliteSink(db, lease));
  lease.release();
  db.close();
  return path;
}

/** `afterPass` until no series is left to seal (each pass seals at most a few). */
async function sealAll(db: Database, sink: ReturnType<typeof sqliteSink>): Promise<void> {
  for (let i = 0; i < 20; i++) {
    const before = (db.query("SELECT count(*) AS n FROM series WHERE sealed_at IS NOT NULL").get() as { n: number }).n;
    await sink.afterPass!(Date.now() + SEAL_QUIET_MS + 60_000);
    if ((db.query("SELECT count(*) AS n FROM series WHERE sealed_at IS NOT NULL").get() as { n: number }).n === before) return;
  }
}

/** The store file's own id, which its objects' keys are under. */
function storeIdOf(path: string): string {
  const db = new Database(path, { readonly: true });
  try {
    return objectsIdentityOf(db)!.storeId;
  } finally {
    db.close();
  }
}
const SEALED_PATH = await sealedCopy(SQL_PATH);
const sealed = sqliteRunStore(SEALED_PATH);
/** The series a pass sealed: every one of a finished run, a fan-out run's characters included; never a live run's. */
const SEALED_IDS = (() => {
  const db = new Database(SEALED_PATH, { readonly: true });
  try {
    return (db.query("SELECT run_id FROM series WHERE sealed_at IS NOT NULL ORDER BY run_id").all() as { run_id: string }[]).map((r) => r.run_id);
  } finally {
    db.close();
  }
})();

describe("the sqlite store reads back what the in-memory twin holds", () => {
  test("whole-table reads", async () => {
    expect(byId(await sql.runRows())).toEqual(byId(await mem.runRows()));
    expect(byId(await sql.totalsRows())).toEqual(byId(await mem.totalsRows()));
    expect(byId(await sql.runListing())).toEqual(byId(await mem.runListing()));
    expect(byId(await sql.factRows())).toEqual(byId(await mem.factRows()));
  });

  test("latest readings, corpus-wide and per run", async () => {
    expect(sortedMap(await sql.latestStates())).toEqual(sortedMap(await mem.latestStates()));
    expect(sortedMap(await sql.latestReadings())).toEqual(sortedMap(await mem.latestReadings()));
    expect(sortedMap(await sql.latestReadingsOf(IDS))).toEqual(sortedMap(await mem.latestReadingsOf(IDS)));
    for (const id of IDS) expect(await sql.latestState(id)).toEqual(await mem.latestState(id));
    expect((await sql.latestState("run-a"))?.level).toBe(4);
  });

  test("per-run rows and series", async () => {
    for (const id of IDS) {
      const [a, b] = [await sql.runRow(id), await mem.runRow(id)];
      expect(a === null ? null : strip(a)).toEqual(b === null ? null : strip(b));
      const [c, d] = [await sql.totalsRow(id), await mem.totalsRow(id)];
      expect(c === null ? null : strip(c)).toEqual(d === null ? null : strip(d));
      expect(rows(await sql.stateRows(id))).toEqual(rows(await mem.stateRows(id)));
      expect(await sql.stateItemRows(id)).toEqual(await mem.stateItemRows(id));
      expect(rows(await sql.moveRows(id))).toEqual(rows(await mem.moveRows(id)));
    }
    expect((await sql.stateRows("run-v1")).length).toBeGreaterThan(0);
    expect((await sql.moveRows("run-v1")).length).toBeGreaterThan(0);
    // Sealed: the same rows off the objects, and the same stamps (a seal adds no row).
    for (const id of IDS) {
      expect(await sealed.stateRows(id), id).toEqual(await sql.stateRows(id));
      expect(await sealed.stateItemRows(id), id).toEqual(await sql.stateItemRows(id));
      expect(await sealed.moveRows(id), id).toEqual(await sql.moveRows(id));
      expect(await sealed.seriesStamp(id), id).toEqual(await sql.seriesStamp(id));
    }
    const bulk = (m: Map<string, object[]>) => sortedMap(m).map(([k, v]) => [k, rows(v)]);
    expect(bulk(await sql.stateRowsByRun(IDS))).toEqual(bulk(await mem.stateRowsByRun(IDS)));
  });

  test("the series stamps count the same rows; the clocks are each pass's own", async () => {
    for (const id of IDS) {
      const [a, b] = [await sql.seriesStamp(id), await mem.seriesStamp(id)];
      expect([a.states, a.moves]).toEqual([b.states, b.moves]);
      expect([a.states, a.moves]).toEqual([(await sql.stateRows(id)).length, (await sql.moveRows(id)).length]);
      expect(a.statesAt > 0).toBe(a.states > 0);
      expect(a.movesAt > 0).toBe(a.moves > 0);
    }
    expect(await sql.seriesStamp("run-nothing")).toEqual({ states: 0, statesAt: 0, moves: 0, movesAt: 0 });
  });
});

describe("the series stamp moves with any write", () => {
  test("an append adds to the count; a rewrite over its own key keeps the count and moves the clock", async () => {
    const path = join(tmp("viewer-sqlite-stamp-"), "store.sqlite");
    const db = openStoreForWrite(path);
    markFilled(db, 1);
    const lease = new WriterLease(db);
    lease.tryAcquire();
    const sink = sqliteSink(db, lease);
    const store = sqliteRunStore(path);
    const state = (ts: number, seq: number, at: number) => ({ run_id: "r", ts, seq, level: 2, items: "", ingested_at: at });
    const move = (ts: number, seq: number, at: number) => ({ run_id: "r", ts, seq, move_id: 1, map: 0, x: 1, y: 2, z: 3, target: "", status: "", ingested_at: at });
    await sink.insert("states", [state(10, 1, 100), state(11, 2, 100)]);
    await sink.insert("moves", [move(10, 1, 100)]);
    const one = await store.seriesStamp("r");
    expect(one).toEqual({ states: 2, statesAt: 100, moves: 1, movesAt: 100 });
    await sink.insert("states", [state(12, 3, 200)]);
    const two = await store.seriesStamp("r");
    expect(two).toEqual({ states: 3, statesAt: 200, moves: 1, movesAt: 100 });
    await sink.insert("states", [state(10, 1, 300)]);
    await sink.insert("moves", [move(10, 1, 300)]);
    expect(await store.seriesStamp("r")).toEqual({ states: 3, statesAt: 300, moves: 1, movesAt: 300 });
    db.close();
  });

  test("a rewrite without an inventory drops the one the key had, as a whole-row replace does", async () => {
    const path = join(tmp("viewer-sqlite-items-"), "store.sqlite");
    const db = openStoreForWrite(path);
    markFilled(db, 1);
    const sink = sqliteSink(db);
    await sink.insert("states", [{ run_id: "r", ts: 1, seq: 1, items: '[{"name":"Jerky"}]', ingested_at: 1 }]);
    expect(await sqliteRunStore(path).stateItemRows("r")).toHaveLength(1);
    await sink.insert("states", [{ run_id: "r", ts: 1, seq: 1, items: "", ingested_at: 2 }]);
    expect(await sqliteRunStore(path).stateItemRows("r")).toEqual([]);
    db.close();
  });
});

describe("the latest row keeps the (ts, seq) rule whatever order rows arrive in", () => {
  test("a later batch with an older sample does not overwrite a newer reading", async () => {
    const path = join(tmp("viewer-sqlite-latest-"), "store.sqlite");
    const db = openStoreForWrite(path);
    markFilled(db, 1);
    const sink = sqliteSink(db);
    const row = (ts: number, seq: number, o: Record<string, unknown>) => ({ run_id: "r", ts, seq, items: "", ...o });
    await sink.insert("states", [row(20, 2, { level: 5, xp: 50, money: 9 })]);
    await sink.insert("states", [row(10, 1, { level: 4, xp: 40, money: 3, quests_completed: 1 }), row(20, 1, { level: 0, xp: 1 })]);
    db.close();
    expect(await sqliteRunStore(path).latestState("r")).toEqual({ level: 5, xp: 50, money: 9, questsCompleted: 1, items: "" });
  });

  test("a sample rewritten without its readings hands them back to the sample before, as the twin and ClickHouse's FINAL do", async () => {
    const path = join(tmp("viewer-sqlite-unpick-"), "store.sqlite");
    const db = openStoreForWrite(path);
    markFilled(db, 1);
    const sink = sqliteSink(db);
    const row = (ts: number, seq: number, o: Record<string, unknown>, at: number): StateTableRow =>
      ({ run_id: "r", ts, seq, level: null, xp: null, money: null, quests_completed: null, items: "", ingested_at: at, ...o }) as unknown as StateTableRow;
    const first = [row(10, 1, { level: 3, xp: 30, money: 5, quests_completed: 1, items: '[{"name":"Mace"}]' }, 1), row(20, 2, { level: 4, xp: 40, money: 9, quests_completed: 2, items: '[{"name":"Jerky"}]' }, 1)];
    await sink.insert("states", first);
    expect((await sqliteRunStore(path).latestState("r"))?.level).toBe(4);
    // The same key re-derived without a level, money, quests or inventory (a new fold, a replaced trace).
    const second = [row(20, 2, {}, 2)];
    await sink.insert("states", second);
    db.close();
    const want = latestStatesOf([first[0]!, second[0]!]).get("r");
    expect(want).toEqual({ level: 3, xp: 30, money: 5, questsCompleted: 1, items: '[{"name":"Mace"}]' });
    expect(await sqliteRunStore(path).latestState("r")).toEqual(want);
    expect((await sqliteRunStore(path).latestReadings()).get("r")).toEqual({ level: 3, xp: 30, money: 5, questsCompleted: 1 });
  });
});

// ------------------------------------------------------- the bodies, store by store

/**
 * The reads `RunStore` promises no order for: the corpus-wide ones. A run's
 * series come oldest first by contract (each store sorts them), so those are
 * left as they are.
 */
const UNORDERED = new Set(["runRows", "totalsRows", "runListing", "factRows", "latestStates", "latestReadings", "latestReadingsOf", "stateRowsByRun"]);

/** A store answering its unordered reads in the reverse of the twin's order. */
function reversed(inner: RunStore): RunStore {
  const rev = (v: unknown): unknown => (Array.isArray(v) ? [...v].reverse() : v instanceof Map ? new Map([...v.entries()].reverse()) : v);
  const out = { ...inner } as Record<string, unknown>;
  for (const k of UNORDERED) {
    const f = (inner as unknown as Record<string, (...x: unknown[]) => Promise<unknown>>)[k]!;
    out[k] = async (...a: unknown[]) => rev(await f(...a));
  }
  return out as unknown as RunStore;
}

/**
 * ClickHouse's answer to one of `clickhouseStore`'s queries, off the twin, in
 * reverse. A stand-in for the server: it recognises which query was sent by
 * its text and answers it from the in-memory store, so it exercises the
 * store's parsing and the order the rows arrive in, and does NOT run the SQL.
 * Whether ClickHouse computes the same rows is not tested here.
 */
async function clickhouseAnswer(sql: string, twin: RunStore): Promise<unknown[]> {
  const one = /WHERE run_id = '([^']*)'/.exec(sql)?.[1];
  const many = /WHERE run_id IN \(([^)]*)\)/.exec(sql)?.[1]?.split(", ").map((s) => s.slice(1, -1));
  const latest = (id: string, r: { level: number | null; xp: number | null; money: number | null; questsCompleted: number | null; items?: string }) => ({
    run_id: id,
    v_level: r.level,
    v_xp: r.xp,
    v_money: r.money,
    v_quests: r.questsCompleted,
    ...(r.items !== undefined ? { v_items: r.items } : {}),
  });
  let out: unknown[];
  if (sql.includes("UNION ALL")) {
    const s = await twin.seriesStamp(one!);
    out = [{ t: "states", n: s.states, at: s.statesAt }, { t: "moves", n: s.moves, at: s.movesAt }];
  } else if (sql.includes("argMaxIf")) {
    const items = sql.includes("argMaxIf(items");
    if (one !== undefined) {
      const r = await twin.latestState(one);
      out = r === undefined ? [] : [latest(one, r)];
    } else if (many !== undefined) out = [...(await twin.latestReadingsOf(many))].map(([id, r]) => latest(id, r));
    else out = [...(items ? await twin.latestStates() : await twin.latestReadings())].map(([id, r]) => latest(id, r));
  } else if (sql.includes("FROM runs FINAL")) {
    if (sql.startsWith("SELECT run_id, archived")) out = await twin.runListing();
    else if (one !== undefined) out = [await twin.runRow(one)].filter((r) => r !== null);
    else out = await twin.runRows();
  } else if (sql.includes("FROM run_totals FINAL")) {
    if (sql.startsWith("SELECT run_id, fact_json")) out = await twin.factRows();
    else if (one !== undefined) out = [await twin.totalsRow(one)].filter((r) => r !== null);
    else out = await twin.totalsRows();
  } else if (sql.includes("FROM states FINAL")) {
    if (sql.includes("SELECT ts, seq, items")) out = await twin.stateItemRows(one!);
    else if (many !== undefined) out = [...(await twin.stateRowsByRun(many)).values()].flat();
    else out = await twin.stateRows(one!);
  } else if (sql.includes("FROM moves FINAL")) return await twin.moveRows(one!); // `ORDER BY ts, seq`: the order is the query's
  else throw new Error(`no stand-in answer for: ${sql}`);
  return [...out].reverse();
}

const CH_HOST = "ch.invalid";
const realFetch = globalThis.fetch;

/** The routes whose bodies the store decides: every listing, and a run's own. */
const ROUTES = [
  "/api/runs",
  "/api/results",
  "/api/results?episode=all",
  "/api/ladder",
  "/api/models",
  "/api/positions",
  "/api/fleet",
  "/api/run/run-a",
  "/api/run/run-a/track",
  "/api/run/run-c",
  "/api/run/run-v1",
  "/api/run/run-v1/track",
  `/api/run/${FANOUT_RUN}`,
  `/api/run/${FANOUT_RUN}~Alfa/track`,
  "/api/run/fanout-ended",
  "/api/run/fanout-ended~Alfa/track",
  "/api/run/run-v1/trace",
  "/api/character/run-v1",
  "/api/character/run-a",
  "/api/info",
  "/api/episodes",
  "/api/campaigns",
  "/api/dungeons",
  "/api/highlight",
];

describe("every route serves the same bytes off each store, whatever order it reads in", () => {
  beforeAll(() => {
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = new URL(typeof url === "string" ? url : url instanceof URL ? url : url.url);
      if (u.hostname !== CH_HOST) return realFetch(url, init);
      return new Response(JSON.stringify({ data: await clickhouseAnswer(String(init?.body ?? ""), localRunStore(RUNS)) }));
    }) as typeof fetch;
  });
  afterAll(() => {
    globalThis.fetch = realFetch;
  });

  const handleOf = (store: RunStore, publicMode = false) =>
    createApi({ runsDir: RUNS, tilesDir: join(RUNS, "..", "no-tiles"), moduleUrl: "http://127.0.0.1:1", store, publicMode, configDbPath: join(RUNS, "..", "no-config.sqlite") });
  /** A body with the clock it was served at set aside, which is each request's own. */
  const body = async (handle: ReturnType<typeof createApi>, route: string): Promise<string> => {
    const res = await handle(new Request(`http://x${route}`));
    // What each request stamps for itself, set aside as `bun wb store compare` sets it aside.
    const text = normalizeBody(await res.text());
    return `${res.status} ${text}`;
  };

  test.each([false, true])("the twin, the twin reversed, the sqlite file and ClickHouse (public handle: %p)", async (publicMode) => {
    const stores: [string, RunStore][] = [
      ["memory", localRunStore(RUNS)],
      ["memory reversed", reversed(localRunStore(RUNS))],
      ["sqlite", sqliteRunStore(SQL_PATH)],
      ["sqlite, finished series sealed", sqliteRunStore(SEALED_PATH)],
      ["clickhouse", clickhouseStore({ url: `http://${CH_HOST}:8123`, user: "u", password: "", database: "wrathbench" })],
    ];
    const handles = stores.map(([name, s]) => [name, handleOf(s, publicMode)] as const);
    for (const route of ROUTES) {
      const want = await body(handles[0]![1], route);
      // A public handle withholds what it never publishes (the fan-out probe): the same answer off each store, whatever it is.
      if (!publicMode) expect(want.startsWith("200 "), `${route}: ${want.slice(0, 200)}`).toBe(true);
      for (const [name, h] of handles.slice(1)) expect(await body(h, route), `${route} off ${name}`).toBe(want);
    }
  });

  test("runs that started in the same millisecond list by run id, on the runs page and the map", async () => {
    const handle = handleOf(reversed(sqliteRunStore(SQL_PATH)));
    const res = (await (await handle(new Request("http://x/api/runs"))).json()) as { runs: { runId: string; startedAt: number }[] };
    const tied = res.runs.filter((r) => r.startedAt === 1_000_000).map((r) => r.runId);
    expect(tied).toEqual([...tied].sort());
    expect(tied).toContain("run-a");
    expect(tied).toContain("run-b");
    // The two live runs read at the same moment: only the tie-break orders them.
    const map = (await (await handle(new Request("http://x/api/positions"))).json()) as { positions: { runId: string; ts: number }[] };
    expect(map.positions.map((p) => p.runId)).toEqual(["run-live-a", "run-live-b"]);
  });
});

// -------------------------------------------------------- opening and choosing it

describe("which store a process reads, and when the file comes and goes", () => {
  test("WRATHBENCH_STORE_DB names the sqlite store whether or not the file exists yet; both stores at once is refused", async () => {
    const dir = tmp("viewer-sqlite-choice-");
    const path = join(dir, "store.sqlite");
    const store = storeFor(RUNS, { WRATHBENCH_STORE_DB: path });
    // Not there yet: not ready, as an unreachable ClickHouse is; never the in-memory twin over the runs.
    await expect(store.runRows()).rejects.toThrow(/is not there yet/);
    await expect(store.runRow("run-a")).rejects.toBeInstanceOf(StoreNotReady);
    // There, and its first pass not finished: still not ready, never the short listing it holds so far.
    await collectInto(RUNS, path, false);
    await expect(store.runRows()).rejects.toThrow(/has not finished its first pass/);
    expect(sqliteStoreNotReady({ WRATHBENCH_STORE_DB: path })).toContain("has not finished its first pass");
    await collectInto(RUNS, path);
    expect(sqliteStoreNotReady({ WRATHBENCH_STORE_DB: path })).toBeNull();
    expect(sqliteStoreNotReady({})).toBeNull();
    expect((await store.runRows()).map((r) => r.run_id)).toContain("run-a");
    expect(() => storeFor(RUNS, { WRATHBENCH_STORE_DB: path, CLICKHOUSE_URL: "http://ch:8123" })).toThrow(/both CLICKHOUSE_URL and WRATHBENCH_STORE_DB/);
    expect((await storeFor(RUNS, {}).runRows()).length).toBeGreaterThan(0);
  });

  test("a rebuilt file reaches an open reader without a restart", async () => {
    const dir = tmp("viewer-sqlite-rebuild-");
    const path = join(dir, "store.sqlite");
    await collectInto(RUNS, path);
    const store = sqliteRunStore(path);
    expect((await store.runRows()).length).toBeGreaterThan(0);
    for (const f of ["", "-wal", "-shm"]) rmSync(`${path}${f}`, { force: true });
    await expect(store.runRows()).rejects.toBeInstanceOf(StoreNotReady);
    // The viewer's handler fails as it does when ClickHouse does not answer (serve.ts makes that a 500), never an empty listing.
    const handle = createApi({ runsDir: RUNS, tilesDir: join(RUNS, "..", "no-tiles"), moduleUrl: "http://127.0.0.1:1", store, configDbPath: join(RUNS, "..", "no-config.sqlite") });
    await expect(handle(new Request("http://x/api/runs"))).rejects.toThrow(/is not there yet/);
    const small = tmp("viewer-sqlite-rebuild-runs-");
    writeRun(small, "run-z");
    await collectInto(small, path);
    expect((await store.runRows()).map((r) => r.run_id)).toEqual(["run-z"]);
  });

  test("a file another layout wrote is refused with the rebuild to do, not read as missing columns", async () => {
    const path = join(tmp("viewer-sqlite-version-"), "store.sqlite");
    openStoreForWrite(path).close();
    const db = new Database(path);
    db.exec(`PRAGMA user_version = ${SQLITE_STORE_VERSION + 1}`);
    db.close();
    expect(() => openStoreForWrite(path)).toThrow(new RegExp(`layout ${SQLITE_STORE_VERSION + 1}, this build reads layout ${SQLITE_STORE_VERSION}`));
    await expect(sqliteRunStore(path).runRows()).rejects.toThrow(/delete the file/);
    // A file someone else's tool left: no tables, no version.
    const foreign = join(tmp("viewer-sqlite-foreign-"), "store.sqlite");
    const f = new Database(foreign);
    f.exec("CREATE TABLE x (a)");
    f.close();
    expect(() => openStoreForWrite(foreign)).toThrow(/layout 0/);
  });
});


// ------------------------------------------------------------- sealed series

describe("a sealed series", () => {
  test("every finished series is sealed, none of a live run's; its inventory and moves leave the file, its states stay", () => {
    expect(SEALED_IDS).toEqual(["fanout-ended~Alfa", "fanout-ended~Bravo", "run-a", "run-b", "run-c", "run-old", "run-v1"]);
    expect(SEALED_IDS.filter((id) => id.startsWith("run-live"))).toEqual([]);
    const db = new Database(SEALED_PATH, { readonly: true });
    try {
      const left = (t: string) => (db.query(`SELECT count(*) AS n FROM ${t} t JOIN series s USING (sid) WHERE s.sealed_at IS NOT NULL`).get() as { n: number }).n;
      expect(left("state_items")).toBe(0);
      expect(left("moves")).toBe(0);
      expect(left("states")).toBeGreaterThan(0);
      // The pages they held went back to the file.
      expect((db.query("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count).toBe(0);
    } finally {
      db.close();
    }
  });

  test("a missing object, a short one or a foreign one is an error, never an empty series", async () => {
    const path = await sealedCopy(SQL_PATH);
    const objects = `${path}.objects`;
    const store = sqliteRunStore(path);
    const id = storeIdOf(path);
    const items = join(objects, sealedKey(id, SQLITE_STORE_VERSION, "run-a", "items"));
    const moves = join(objects, sealedKey(id, SQLITE_STORE_VERSION, "run-a", "moves"));
    rmSync(items);
    await expect(store.stateItemRows("run-a")).rejects.toBeInstanceOf(SealedSeriesUnreadable);
    await expect(store.stateItemRows("run-a")).rejects.toThrow(/is not in/);
    truncateSync(moves, 10);
    await expect(store.moveRows("run-a")).rejects.toThrow(/10 bytes, sealed as/);
    writeFileSync(join(objects, sealedKey(id, SQLITE_STORE_VERSION, "run-b", "moves")), "not the object");
    await expect(store.moveRows("run-b")).rejects.toBeInstanceOf(SealedSeriesUnreadable);
    // The track fails as for an unreachable store (serve.ts makes that a 500), and never builds off the files.
    const handle = createApi({ runsDir: RUNS, tilesDir: join(RUNS, "..", "no-tiles"), moduleUrl: "http://127.0.0.1:1", store, configDbPath: join(RUNS, "..", "no-config.sqlite") });
    await expect(handle(new Request("http://x/api/run/run-a/track"))).rejects.toBeInstanceOf(SealedSeriesUnreadable);
    // A series still in the tables reads as ever.
    expect((await store.moveRows("run-live-a")).length).toBe((await sql.moveRows("run-live-a")).length);
  });

  test("through the real handle, a publish pass keeps a run whose sealed object is gone at its version and renders the rest", async () => {
    /*
     * The publisher renders in-process through `createApi`, which lets a store
     * read's error through as it was thrown (no route turns it into a 500), so
     * the renderer sees `SealedSeriesUnreadable` itself and keeps that run alone.
     */
    const path = await sealedCopy(SQL_PATH);
    const id = storeIdOf(path);
    rmSync(join(`${path}.objects`, sealedKey(id, SQLITE_STORE_VERSION, "run-a", "moves")));
    const store = sqliteRunStore(path);
    const api = createApi({ runsDir: RUNS, tilesDir: join(RUNS, "..", "no-tiles"), moduleUrl: "http://127.0.0.1:1", store, publicMode: true, configDbPath: join(RUNS, "..", "no-config.sqlite") });
    const out = await createRenderer({ runsDir: RUNS, api })(111, undefined, { traceSegment: () => false, object: () => true, version: (r) => (r === "run-a" ? "v0prev" : null) });
    expect(out.failedRuns?.map((f) => [f.runId, f.kept])).toEqual([["run-a", "v0prev"]]);
    expect(out.failedRuns?.[0]?.why).toMatch(/sealed moves of run-a/);
    const listed = JSON.parse(out.artifacts.find((a) => a.path === out.snap["runs.json"])!.body) as { runs: { runId: string; snapshot?: { detail: string } }[] };
    expect(listed.runs.find((r) => r.runId === "run-a")?.snapshot?.detail).toBe("v1/run/run-a/v0prev/detail.json");
    // Every other sealed run rendered from its objects.
    expect(listed.runs.filter((r) => r.runId !== "run-a" && r.snapshot !== undefined).length).toBeGreaterThan(0);
  });

  test("a write to a sealed series brings its rows back first, and the store reads as one that was never sealed", async () => {
    const path = await sealedCopy(SQL_PATH);
    const plain = join(tmp("viewer-sqlite-unsealed-"), "store.sqlite");
    copyStore(SQL_PATH, plain);
    const more = [
      { run_id: "run-v1", ts: 1_000_900, seq: 99, level: 9, xp: 1, map: 0, x: 1, y: 1, z: 1, money: 3, items: '[{"name":"Invented Pickaxe","count":1}]', ingested_at: 7 },
    ];
    const move = [{ run_id: "run-v1", ts: 1_000_901, seq: 99, move_id: 2, map: 0, x: 1, y: 2, z: 3, target: "", status: "arrived", ingested_at: 7 }];
    for (const p of [path, plain]) {
      const db = openStoreForWrite(p);
      const lease = new WriterLease(db);
      lease.tryAcquire();
      const sink = sqliteSink(db, lease);
      await sink.insert("states", more);
      await sink.insert("moves", move);
      lease.release();
      db.close();
    }
    const [a, b] = [sqliteRunStore(path), sqliteRunStore(plain)];
    expect(await a.stateItemRows("run-v1")).toEqual(await b.stateItemRows("run-v1"));
    expect(await a.moveRows("run-v1")).toEqual(await b.moveRows("run-v1"));
    expect(await a.stateRows("run-v1")).toEqual(await b.stateRows("run-v1"));
    expect(await a.latestState("run-v1")).toEqual(await b.latestState("run-v1"));
    expect(await a.seriesStamp("run-v1")).toEqual(await b.seriesStamp("run-v1"));
    // Unsealed by the write; another series stays sealed.
    const db = new Database(path, { readonly: true });
    const seal = (id: string) => (db.query("SELECT sealed_at FROM series WHERE run_id = ?").get(id) as { sealed_at: number | null }).sealed_at;
    expect(seal("run-v1")).toBeNull();
    expect(seal("run-a")).not.toBeNull();
    db.close();
  });

  test("sealed into a bucket and read back from it: the same rows and the same track as the tables", async () => {
    const s3 = fakeS3("wb");
    try {
      const bucket = s3BodyStore({ bucket: "wb", prefix: "store/", endpoint: s3.url, region: "auto", accessKeyId: "id", secretAccessKey: "secret" });
      const path = join(tmp("viewer-sqlite-s3-"), "store.sqlite");
      copyStore(SQL_PATH, path);
      const db = openStoreForWrite(path);
      const lease = new WriterLease(db);
      lease.tryAcquire();
      await sealAll(db, sqliteSink(db, lease, bucket));
      lease.release();
      db.close();
      expect([...s3.objects.keys()]).toContain(`store/${sealedKey(storeIdOf(path), SQLITE_STORE_VERSION, "run-v1", "moves")}`);
      const store = sqliteRunStore(path, bucket);
      for (const id of IDS) {
        expect(await store.stateItemRows(id), id).toEqual(await sql.stateItemRows(id));
        expect(await store.moveRows(id), id).toEqual(await sql.moveRows(id));
      }
      const handleOf = (s: RunStore) => createApi({ runsDir: RUNS, tilesDir: join(RUNS, "..", "no-tiles"), moduleUrl: "http://127.0.0.1:1", store: s, configDbPath: join(RUNS, "..", "no-config.sqlite") });
      for (const route of ["/api/run/run-v1/track", "/api/run/fanout-ended~Alfa/track", "/api/run/run-a"]) {
        const [a, b] = await Promise.all([handleOf(store)(new Request(`http://x${route}`)), handleOf(sql)(new Request(`http://x${route}`))]);
        const stamped = (t: string) => t.replace(/"now":\d+/g, "").replace(/"playtimeMs":\d+/g, "");
        expect(stamped(await a.text()), route).toBe(stamped(await b.text()));
      }
      // Gone from the bucket: an error, as from a directory.
      s3.objects.clear();
      await expect(sqliteRunStore(path, bucket).moveRows("run-v1")).rejects.toBeInstanceOf(SealedSeriesUnreadable);
    } finally {
      s3.stop();
    }
  });

  test("the objects are read through the store the file recorded; another one is refused, never read as gone", async () => {
    const path = await sealedCopy(SQL_PATH);
    const elsewhere = tmp("viewer-sqlite-objects-");
    cpSync(`${path}.objects`, elsewhere, { recursive: true });
    // Another location than the one the file's objects were sealed into: refused, with what to do.
    await expect(sqliteRunStore(path, dirBodyStore(elsewhere)).moveRows("run-a")).rejects.toBeInstanceOf(ObjectsElsewhere);
    await expect(sqliteRunStore(path, dirBodyStore(elsewhere)).moveRows("run-a")).rejects.toThrow(/needs a rebuild of the store/);
    // The writer too: a collector pointed elsewhere does not start on the file.
    const db = openStoreForWrite(path);
    expect(() => sqliteSink(db, null, dirBodyStore(elsewhere))).toThrow(ObjectsElsewhere);
    // Moved there on purpose and recorded: read from the new place.
    const prev = process.env["WRATHBENCH_STORE_OBJECTS_MOVED"];
    process.env["WRATHBENCH_STORE_OBJECTS_MOVED"] = "1";
    try {
      sqliteSink(db, null, dirBodyStore(elsewhere));
    } finally {
      if (prev === undefined) delete process.env["WRATHBENCH_STORE_OBJECTS_MOVED"];
      else process.env["WRATHBENCH_STORE_OBJECTS_MOVED"] = prev;
      db.close();
    }
    rmSync(`${path}.objects`, { recursive: true });
    expect(await sqliteRunStore(path, dirBodyStore(elsewhere)).moveRows("run-a")).toEqual(await sql.moveRows("run-a"));
    // A sealed file opened for writing with no objects store at all is refused: its writes would land past the seals.
    const again = openStoreForWrite(path);
    expect(() => sqliteSink(again, null, null)).toThrow(/has sealed series and this writer has no objects store/);
    again.close();
  });
});
