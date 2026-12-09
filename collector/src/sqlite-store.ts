/**
 * The derived store as one `bun:sqlite` file: what a deployment with no
 * `CLICKHOUSE_URL` gets (spike).
 *
 * Same rows as ClickHouse's `runs`, `run_totals`, `states` and `moves`, on
 * the same natural keys, so `INSERT OR REPLACE` makes a replay idempotent the
 * way `ReplacingMergeTree` does, with no `FINAL`. What it does not keep:
 *
 * - `turns` and `events`, the trajectory's text (97% of ClickHouse's bytes).
 *   The trajectory stays the record in the run's directory (or its object in
 *   a bucket, `viewer/body-store.ts`) and is read from there.
 * - `milestones` and `episodic`, which nothing reads.
 *
 * Two things it adds, both derivable from the rows:
 *
 * - `latest`, one row per series with the newest reading of each signal a
 *   listing shows, kept at insert time on the `(ts, seq)` rule
 *   `latestStatesOf` states (viewer/clickhouse.ts), so the listing's
 *   corpus-wide aggregate is a table read rather than a scan of every sample.
 * - `state_items`, the inventory column split out of `states` and zstd'd: it
 *   is most of the bytes and only the one-run inventory replay reads it.
 *
 * The collector's offsets live in the same file (`OffsetStore` opens it by
 * path), so a rebuild is: delete the file, run `bun collector/src/main.ts
 * --replay --once` (or just start the collector).
 *
 * One writer (the collector); every other process opens it read-only. WAL,
 * so readers never block the writer and the writer never blocks readers; all
 * of them must be on one host's filesystem, which a single RWO volume is.
 */

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Sink } from "./sink";

/** Column kinds: `s` a string ('' for absent), `n` a nullable number, `i` a number (0 for absent). */
type Kind = "s" | "n" | "i";

export const RUN_COLUMNS: readonly (readonly [string, Kind])[] = [
  ["run_id", "s"],
  ["archived", "i"],
  ["harness_version", "s"],
  ["started_at", "i"],
  ["ended_at", "n"],
  ["driver", "s"],
  ["shakeout", "s"],
  ["model", "s"],
  ["objective", "s"],
  ["character", "s"],
  ["platform", "s"],
  ["resolved_model", "s"],
  ["resolved_cli_version", "s"],
  ["world_id", "s"],
  ["continued_from", "s"],
  ["termination_reason", "s"],
  ["termination_detail", "s"],
  ["pause_reason", "s"],
  ["reflecting_since", "n"],
  ["config_json", "s"],
  ["comparability_json", "s"],
  ["meta_json", "s"],
  ["trajectory_bytes", "i"],
  ["trajectory_mtime", "i"],
  ["ingested_at", "i"],
];

export const TOTALS_COLUMNS: readonly (readonly [string, Kind])[] = [
  ["run_id", "s"],
  ["totals_json", "s"],
  ["fact_json", "s"],
  ["trajectory_bytes", "i"],
  ["ingested_at", "i"],
];

/** `states` without `items`, which goes to `state_items`. */
export const STATE_COLUMNS: readonly (readonly [string, Kind])[] = [
  ["run_id", "s"],
  ["seq", "i"],
  ["ts", "i"],
  ["level", "n"],
  ["xp", "n"],
  ["map", "n"],
  ["x", "n"],
  ["y", "n"],
  ["z", "n"],
  ["event_count", "n"],
  ["last_seq", "n"],
  ["money", "n"],
  ["quests_completed", "n"],
  ["turn", "n"],
  ["zone", "n"],
  ["area", "n"],
  ["health", "n"],
  ["max_health", "n"],
  ["power", "n"],
  ["max_power", "n"],
  ["power_type", "n"],
  ["next_level_xp", "n"],
];

export const MOVE_COLUMNS: readonly (readonly [string, Kind])[] = [
  ["run_id", "s"],
  ["seq", "i"],
  ["ts", "i"],
  ["move_id", "n"],
  ["map", "n"],
  ["x", "n"],
  ["y", "n"],
  ["z", "n"],
  ["target", "s"],
  ["status", "s"],
];

const cols = (c: readonly (readonly [string, Kind])[]): string => c.map(([n]) => n).join(", ");

/** The columns of a per-series table after its key: `run_id` is replaced by the series' integer id. */
const after = (c: readonly (readonly [string, Kind])[]): readonly (readonly [string, Kind])[] => c.filter(([n]) => n !== "run_id" && n !== "ts" && n !== "seq");

/*
 * A series is a run, or a fan-out character (`<run-id>~<Character>`). The
 * per-sample tables key on its integer id rather than the id's text: the text
 * repeated on every one of millions of rows was half the file. The key
 * columns are typed: without an INTEGER affinity, `sid = (SELECT sid …)` is
 * not matched to the primary key and every read became a scan.
 */
export const SQLITE_SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (${cols(RUN_COLUMNS)}, PRIMARY KEY (run_id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS run_totals (${cols(TOTALS_COLUMNS)}, PRIMARY KEY (run_id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS series (sid INTEGER PRIMARY KEY, run_id TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS states (sid INTEGER, ts INTEGER, seq INTEGER, ${cols(after(STATE_COLUMNS))}, PRIMARY KEY (sid, ts, seq)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS state_items (sid INTEGER, ts INTEGER, seq INTEGER, items, PRIMARY KEY (sid, ts, seq)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS moves (sid INTEGER, ts INTEGER, seq INTEGER, ${cols(after(MOVE_COLUMNS))}, PRIMARY KEY (sid, ts, seq)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS latest (
  run_id PRIMARY KEY,
  level_ts, level_seq, level, xp,
  money_ts, money_seq, money,
  quests_ts, quests_seq, quests,
  items_ts, items_seq, items
) WITHOUT ROWID;
`;

/** `state_items.items` is zstd-compressed JSON: ~5x smaller, and only the one-run inventory replay reads it. */
export function packItems(json: string): Uint8Array {
  return Bun.zstdCompressSync(json);
}
export function unpackItems(blob: Uint8Array): string {
  return Bun.zstdDecompressSync(blob).toString();
}

/**
 * Where the store's file is: `WRATHBENCH_STORE_DB`, else `store.sqlite` beside
 * the runs directory (`data/runs` → `data/store.sqlite`). Never inside the
 * runs directory, which is the record.
 */
export function storeDbPath(runsDir: string, env: Record<string, string | undefined> = process.env): string {
  const set = env["WRATHBENCH_STORE_DB"];
  return set !== undefined && set.length > 0 ? set : join(dirname(runsDir), "store.sqlite");
}

/** Open the store for writing, schema applied. The one writer is the collector. */
export function openStoreForWrite(path: string): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec(SQLITE_SCHEMA);
  return db;
}

function value(row: Record<string, unknown>, name: string, kind: Kind): string | number | null {
  const v = row[name];
  if (kind === "s") return typeof v === "string" ? v : v === null || v === undefined ? "" : String(v);
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  return kind === "i" ? 0 : null;
}

/** A row's newest-reading candidates, as `latestStatesOf` picks them. */
interface Pick {
  ts: number;
  seq: number;
}
const later = (a: Pick, b: Pick | null): boolean => b === null || a.ts > b.ts || (a.ts === b.ts && a.seq >= b.seq);

/**
 * A `Sink` over the store. One transaction per `insert` call (the batcher's
 * batch), prepared statements cached; DDL from the ClickHouse schema is not
 * this store's and is ignored.
 */
export function sqliteSink(db: Database): Sink {
  const upsert = (table: string, c: readonly (readonly [string, Kind])[]) =>
    db.prepare(`INSERT OR REPLACE INTO ${table} (${cols(c)}) VALUES (${c.map(() => "?").join(", ")})`);
  const runs = upsert("runs", RUN_COLUMNS);
  const totals = upsert("run_totals", TOTALS_COLUMNS);
  const perSeries = (table: string, c: readonly (readonly [string, Kind])[]) => {
    const rest = after(c);
    const stmt = db.prepare(`INSERT OR REPLACE INTO ${table} (sid, ts, seq, ${cols(rest)}) VALUES (?, ?, ?, ${rest.map(() => "?").join(", ")})`);
    return (row: Record<string, unknown>): void => {
      stmt.run(sidOf(String(row["run_id"])), value(row, "ts", "i"), value(row, "seq", "i"), ...rest.map(([n, k]) => value(row, n, k)));
    };
  };
  const findSid = db.prepare(`SELECT sid FROM series WHERE run_id = ?`);
  const addSid = db.prepare(`INSERT INTO series (run_id) VALUES (?)`);
  const sids = new Map<string, number>();
  const sidOf = (runId: string): number => {
    let sid = sids.get(runId);
    if (sid === undefined) {
      sid = (findSid.get(runId) as { sid: number } | null)?.sid ?? Number(addSid.run(runId).lastInsertRowid);
      sids.set(runId, sid);
    }
    return sid;
  };
  const states = perSeries("states", STATE_COLUMNS);
  const moves = perSeries("moves", MOVE_COLUMNS);
  const items = db.prepare(`INSERT OR REPLACE INTO state_items (sid, ts, seq, items) VALUES (?, ?, ?, ?)`);
  const getLatest = db.prepare(`SELECT * FROM latest WHERE run_id = ?`);
  const putLatest = db.prepare(
    `INSERT OR REPLACE INTO latest (run_id, level_ts, level_seq, level, xp, money_ts, money_seq, money, quests_ts, quests_seq, quests, items_ts, items_seq, items)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  type Latest = {
    level: (Pick & { level: number; xp: number | null }) | null;
    money: (Pick & { v: number }) | null;
    quests: (Pick & { v: number }) | null;
    items: (Pick & { v: string }) | null;
  };
  const loadLatest = (runId: string): Latest => {
    const r = getLatest.get(runId) as Record<string, number | string | null> | null;
    const at = (p: string): Pick | null =>
      r === null || r[`${p}_ts`] === null || r[`${p}_ts`] === undefined ? null : { ts: r[`${p}_ts`] as number, seq: r[`${p}_seq`] as number };
    const lv = at("level");
    const mo = at("money");
    const qu = at("quests");
    const it = at("items");
    return {
      level: lv === null ? null : { ...lv, level: r!["level"] as number, xp: r!["xp"] as number | null },
      money: mo === null ? null : { ...mo, v: r!["money"] as number },
      quests: qu === null ? null : { ...qu, v: r!["quests"] as number },
      items: it === null ? null : { ...it, v: r!["items"] as string },
    };
  };

  const writeStates = db.transaction((rows: readonly Record<string, unknown>[]) => {
    const touched = new Map<string, Latest>();
    for (const row of rows) {
      states(row);
      const runId = String(row["run_id"]);
      const ts = Number(row["ts"]);
      const seq = Number(row["seq"]);
      const it = typeof row["items"] === "string" ? row["items"] : "";
      if (it.length > 0) items.run(sidOf(runId), ts, seq, packItems(it));
      let l = touched.get(runId);
      if (l === undefined) {
        l = loadLatest(runId);
        touched.set(runId, l);
      }
      const p = { ts, seq };
      const level = row["level"];
      if (typeof level === "number" && level > 0 && later(p, l.level)) l.level = { ...p, level, xp: typeof row["xp"] === "number" ? row["xp"] : null };
      if (typeof row["money"] === "number" && later(p, l.money)) l.money = { ...p, v: row["money"] };
      if (typeof row["quests_completed"] === "number" && later(p, l.quests)) l.quests = { ...p, v: row["quests_completed"] };
      if (it.length > 0 && later(p, l.items)) l.items = { ...p, v: it };
    }
    for (const [runId, l] of touched) {
      putLatest.run(
        runId,
        l.level?.ts ?? null,
        l.level?.seq ?? null,
        l.level?.level ?? null,
        l.level?.xp ?? null,
        l.money?.ts ?? null,
        l.money?.seq ?? null,
        l.money?.v ?? null,
        l.quests?.ts ?? null,
        l.quests?.seq ?? null,
        l.quests?.v ?? null,
        l.items?.ts ?? null,
        l.items?.seq ?? null,
        l.items?.v ?? "",
      );
    }
  });

  const writeAll = (write: (row: Record<string, unknown>) => void) =>
    db.transaction((rows: readonly Record<string, unknown>[]) => {
      for (const row of rows) write(row);
    });
  const whole = (stmt: ReturnType<typeof db.prepare>, c: readonly (readonly [string, Kind])[]) => (row: Record<string, unknown>) => {
    stmt.run(...c.map(([n, k]) => value(row, n, k)));
  };
  const writers: Record<string, (rows: readonly Record<string, unknown>[]) => void> = {
    runs: writeAll(whole(runs, RUN_COLUMNS)),
    run_totals: writeAll(whole(totals, TOTALS_COLUMNS)),
    moves: writeAll(moves),
    states: writeStates,
  };

  return {
    async insert(table, rows) {
      const w = writers[table];
      // `turns`, `events`, `milestones`, `episodic`: not this store's.
      if (w === undefined || rows.length === 0) return;
      w(rows as readonly Record<string, unknown>[]);
    },
    async exec() {
      /* ClickHouse DDL; this store's schema is applied when it is opened */
    },
  };
}
