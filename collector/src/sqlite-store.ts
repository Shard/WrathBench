/**
 * The derived store as one `bun:sqlite` file: the single-node alternative to
 * ClickHouse a deployment opts into by setting `WRATHBENCH_STORE_DB` and no
 * `CLICKHOUSE_URL` (`derivedStoreOf`).
 *
 * Same rows as ClickHouse's `runs`, `run_totals`, `states` and `moves`, on
 * the same natural keys, so `INSERT OR REPLACE` makes a replay idempotent the
 * way `ReplacingMergeTree` does, with no `FINAL`. What it does not keep:
 *
 * - `turns` and `events`, the trajectory's text (97% of ClickHouse's bytes).
 *   The trajectory stays the record in the run's directory and is read from
 *   there.
 * - `milestones` and `episodic`, which nothing reads.
 *
 * What it adds, all derivable from the rows and kept at insert time so that
 * every read is a key lookup or a range on a primary key:
 *
 * - `latest`, one row per series with the newest reading of each signal a
 *   listing shows, on the `(ts, seq)` rule `latestStatesOf` states
 *   (viewer/clickhouse.ts), so the listing's corpus-wide aggregate is a table
 *   read rather than a scan of every sample.
 * - `state_items`, the inventory column split out of `states` and zstd'd: it
 *   is most of the bytes and only the one-run inventory replay reads it.
 * - `series`, a run's (or a fan-out character's) integer id, with the counts
 *   and newest `ingested_at` of its `states` and `moves` rows: what
 *   `RunStore.seriesStamp` answers, so a replay's memo check reads one row.
 * - `writer`, the lease that keeps the collector the only writer
 *   (`WriterLease`).
 * - `filled`, set once the collector's first pass over the file is done;
 *   readers treat a file without it as not ready (`StoreNotReady`).
 *
 * The collector's offsets live in the same file (`OffsetStore` opens it by
 * path), so a rebuild is: stop the collector, delete the file (and its `-wal`
 * and `-shm`), start it again; its first pass is the replay.
 *
 * One writer (the collector); every other process opens it read-only. WAL,
 * so readers never block the writer and the writer never blocks readers; all
 * of them must be on one host's filesystem (WAL's index is shared memory), so
 * never NFS or any other shared filesystem.
 */

import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { ObjectStoreUnavailable, objectsStoreFor, type BodyStore } from "./body-store";
import {
  digestOf,
  framesOf,
  isUnreadable,
  readSealed,
  SEAL_BUDGET_MS,
  SEAL_PAGE_ROWS,
  SEAL_RETRY_MS,
  sealBackoff,
  sealCandidates,
  SEALED_KINDS,
  sealedKey,
  type SealedObjects,
  SeriesRebuilding,
} from "./sealed";
import { SinkAborted, type Sink } from "./sink";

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

/** A per-series table's columns as `t.<col>`, `run_id` given as `runId` (a parameter or a column). */
export const selectSeries = (c: readonly (readonly [string, string])[], runId: string): string => c.map(([n]) => (n === "run_id" ? `${runId} AS run_id` : `t.${n}`)).join(", ");
const ofSeries = (table: string): string => `FROM ${table} t WHERE t.sid = (SELECT sid FROM series WHERE run_id = ?1) ORDER BY t.ts, t.seq`;

/**
 * One series' rows, oldest first, in the shape the per-run reads return them
 * (`viewer/sqlite-store.ts`): what a reader serves, and what a sealed series'
 * objects hold (`sealed.ts`), so the two cannot differ. `items` is the raw
 * column, zstd (`unpackItems`).
 */
export const SERIES_READS = {
  states: `SELECT ${selectSeries(STATE_COLUMNS, "?1")} ${ofSeries("states")}`,
  items: `SELECT t.ts, t.seq, t.items ${ofSeries("state_items")}`,
  moves: `SELECT ${selectSeries(MOVE_COLUMNS, "?1")} ${ofSeries("moves")}`,
} as const;

/** The columns of a per-series table after its key: `run_id` is replaced by the series' integer id. */
const after = (c: readonly (readonly [string, Kind])[]): readonly (readonly [string, Kind])[] => c.filter(([n]) => n !== "run_id" && n !== "ts" && n !== "seq");

/**
 * The file's layout version, in `PRAGMA user_version`. `CREATE TABLE IF NOT
 * EXISTS` never adds a column to a table already on disk, and the collector
 * (at the viewer's tag) and inspect (at the fleet's) can run different
 * builds, so every opener checks it and a mismatch is refused with the
 * rebuild to do rather than read as missing columns. Raise it with any change
 * to `SQLITE_SCHEMA`.
 */
export const SQLITE_STORE_VERSION = 2;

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
CREATE TABLE IF NOT EXISTS series (
  sid INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE,
  states_n INTEGER NOT NULL DEFAULT 0,
  states_at INTEGER NOT NULL DEFAULT 0,
  moves_n INTEGER NOT NULL DEFAULT 0,
  moves_at INTEGER NOT NULL DEFAULT 0,
  sealed_at INTEGER,
  objects TEXT,
  seal_attempts INTEGER NOT NULL DEFAULT 0,
  seal_retry_at INTEGER
);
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
CREATE TABLE IF NOT EXISTS writer (id INTEGER PRIMARY KEY CHECK (id = 1), holder TEXT NOT NULL, since INTEGER NOT NULL, beat INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS filled (id INTEGER PRIMARY KEY CHECK (id = 1), at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS store (id INTEGER PRIMARY KEY CHECK (id = 1), store_id TEXT NOT NULL, objects TEXT);
CREATE TABLE IF NOT EXISTS prior_stores (store_id TEXT PRIMARY KEY);
`;

/**
 * The file's first pass is done (`filled`): written by the collector once its
 * first pass over the runs has finished, and never again for the life of the
 * file. Until then the store holds only what that pass has reached, so a
 * reader treats a file without it as not ready (`StoreNotReady`) rather than
 * serve short listings as the corpus: a new deployment on the store, or a
 * rebuild, would otherwise have the publisher publish them.
 */
/** What a store id is (`store.store_id`, made with the file): exactly 16 lowercase hex characters, never a path. */
export function isStoreId(id: unknown): id is string {
  return typeof id === "string" && /^[0-9a-f]{16}$/.test(id);
}

/** Mark the file's first pass finished; true when this call is the one that did (the first pass's marker line). */
export function markFilled(db: Database, at: number): boolean {
  return db.query("INSERT OR IGNORE INTO filled (id, at) VALUES (1, ?)").run(at).changes > 0;
}

/** A reader of a store whose file is missing or whose first pass has not finished. */
export class StoreNotReady extends Error {
  constructor(path: string, why: "missing" | "filling") {
    super(
      why === "missing"
        ? `the sqlite store at ${path} is not there yet: the collector creates it and fills it on its first pass`
        : `the sqlite store at ${path} has not finished its first pass: the collector is still filling it`,
    );
    this.name = "StoreNotReady";
  }
}

/**
 * Why the configured store may not be read yet, or null when it may (or is
 * not the sqlite one): what the publisher asks before a pass, so it publishes
 * nothing rather than a store the collector is still filling.
 */
export function sqliteStoreNotReady(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  const chosen = derivedStoreOf(env);
  if (chosen.kind !== "sqlite") return null;
  const r = storeReadiness(chosen.path);
  return r.ready ? null : r.error.message;
}

/** Whether a store file is ready to read: there, and its first pass finished. Opens it read-only for the one question. */
export function storeReadiness(path: string): { ready: true } | { ready: false; error: StoreNotReady } {
  if (!existsSync(path)) return { ready: false, error: new StoreNotReady(path, "missing") };
  const db = new Database(path, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const filled = db.query("SELECT count(*) AS n FROM sqlite_master WHERE name = 'filled'").get() as { n: number };
    if (filled.n === 0 || db.query("SELECT 1 FROM filled WHERE id = 1").get() === null) return { ready: false, error: new StoreNotReady(path, "filling") };
    return { ready: true };
  } finally {
    db.close();
  }
}

/** `state_items.items` is zstd-compressed JSON: ~5x smaller, and only the one-run inventory replay reads it. */
export function packItems(json: string): Uint8Array {
  return Bun.zstdCompressSync(json);
}
export function unpackItems(blob: Uint8Array): string {
  return Bun.zstdDecompressSync(blob).toString();
}

/** Which derived store a process uses, by its environment (`derivedStoreOf`). */
export type DerivedStore = { kind: "clickhouse"; url: string } | { kind: "sqlite"; path: string } | { kind: "memory" };

/**
 * The one rule every reader and the writer choose their store by:
 *
 * - `CLICKHOUSE_URL` set: ClickHouse.
 * - `WRATHBENCH_STORE_DB` set: the sqlite file it names.
 * - neither: no store. The collector then still means ClickHouse at its
 *   default address (`config.ts`), and a reader builds its rows in memory.
 * - both: refused. One store per deployment until there is a reason for two.
 *
 * Opt-in by an explicit path and never by a default one: a default would sit
 * on a container's own filesystem or a read-only mount in every deployment
 * that did not ask for it, and a stale file left beside a laptop's runs would
 * be read as the truth. `infra/inspect-run.ts` keeps an import-free copy,
 * pinned to this one by its test.
 */
export function derivedStoreOf(env: Readonly<Record<string, string | undefined>> = process.env): DerivedStore {
  const url = env["CLICKHOUSE_URL"] ?? "";
  const path = env["WRATHBENCH_STORE_DB"] ?? "";
  if (url.length > 0 && path.length > 0) {
    throw new Error("both CLICKHOUSE_URL and WRATHBENCH_STORE_DB are set: a deployment has one derived store, so unset one of them");
  }
  if (url.length > 0) return { kind: "clickhouse", url };
  if (path.length > 0) return { kind: "sqlite", path };
  return { kind: "memory" };
}

/** A store file another build laid out (`checkStoreVersion`). */
export class StoreLayoutMismatch extends Error {
  override name = "StoreLayoutMismatch";
}

/** Refuse a file another build laid out (`SQLITE_STORE_VERSION`). */
export function checkStoreVersion(db: Database, path: string): void {
  const v = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (v !== SQLITE_STORE_VERSION) {
    throw new StoreLayoutMismatch(
      `the sqlite store at ${path} is layout ${v}, this build reads layout ${SQLITE_STORE_VERSION}: ` +
        "stop the collector, delete the file (and its -wal and -shm) and start it again to rebuild",
    );
  }
}

/**
 * Open the store for writing, schema applied. The one writer is the collector,
 * and only once it holds the lease (`WriterLease`).
 */
export function openStoreForWrite(path: string): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  /*
   * So a sealed series' deleted rows give their pages back to the file
   * (`incremental_vacuum`). It takes only on a new file, and only before the
   * switch to WAL writes its first page; on a file that has tables it changes
   * nothing.
   */
  db.exec("PRAGMA auto_vacuum = INCREMENTAL");
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA busy_timeout = 5000");
  const fresh = (db.query("SELECT count(*) AS n FROM sqlite_master").get() as { n: number }).n === 0;
  if (fresh) {
    db.transaction(() => {
      db.exec(SQLITE_SCHEMA);
      db.exec(`PRAGMA user_version = ${SQLITE_STORE_VERSION}`);
      // This file's own id: its sealed objects' keys are under it, so no two files share one.
      db.query("INSERT INTO store (id, store_id) VALUES (1, ?)").run(crypto.randomUUID().replaceAll("-", "").slice(0, 16));
    })();
  }
  try {
    checkStoreVersion(db, path);
  } catch (e) {
    db.close();
    throw e;
  }
  // The store ids of files this one replaced, whose objects the prune may delete (`prune.ts`); a file laid out before it had none.
  db.exec("CREATE TABLE IF NOT EXISTS prior_stores (store_id TEXT PRIMARY KEY)");
  return db;
}

// ------------------------------------------------------------------ the lease

/**
 * How long a writer's lease outlives its last heartbeat. It is renewed by
 * every batch the sink writes and by a timer besides, so only a writer that
 * has neither written nor yielded the event loop this long loses it: well
 * past the longest synchronous stretch a pass has (a large trace's fold, a
 * long trajectory's totals), and short enough that a collector killed without
 * a chance to release it is replaced within a couple of minutes.
 */
export const LEASE_MS = 120_000;
/** How often the timer renews the lease, and a standby asks for it. */
export const LEASE_BEAT_MS = 15_000;

/** Raised by every write once the lease has gone to another collector: the pass stops and the process exits. */
export class LeaseLost extends SinkAborted {
  constructor(holder: string) {
    super();
    this.message = `collector: the sqlite store's writer lease is no longer ${holder}'s; another collector writes it now`;
    this.name = "LeaseLost";
  }
}

/** Who holds the lease, and how long since it last said so. */
export interface LeaseHolder {
  holder: string;
  since: number;
  ageMs: number;
}

/**
 * The single-writer guard: one row in the store naming the collector that
 * may write it, with a heartbeat. sqlite would keep two writers safe on its
 * own (one write transaction at a time), but both would re-read the same
 * bytes and fight over the offsets, so a second collector stands by (the
 * service) or refuses (a one-shot pass) until the lease is free or stale.
 *
 * Not `locking_mode = EXCLUSIVE`: in WAL that would lock the readers out too.
 */
export class WriterLease {
  readonly holder: string;
  private held = false;
  private lostTo: string | null = null;

  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
    holder = `${hostname()}:${process.pid}`,
  ) {
    this.holder = holder;
  }

  /** The current holder, or null when the lease is free. */
  current(): LeaseHolder | null {
    const r = this.db.query("SELECT holder, since, beat FROM writer WHERE id = 1").get() as { holder: string; since: number; beat: number } | null;
    return r === null ? null : { holder: r.holder, since: r.since, ageMs: this.now() - r.beat };
  }

  /** Take the lease if it is free, stale or already ours; otherwise say who has it. */
  tryAcquire(): { ok: true } | { ok: false; by: LeaseHolder } {
    const take = this.db.transaction((): LeaseHolder | null => {
      const cur = this.current();
      if (cur !== null && cur.holder !== this.holder && cur.ageMs < LEASE_MS) return cur;
      const t = this.now();
      this.db.query("INSERT OR REPLACE INTO writer (id, holder, since, beat) VALUES (1, ?, ?, ?)").run(this.holder, t, t);
      return null;
    });
    const by = take.immediate();
    if (by !== null) return { ok: false, by };
    this.held = true;
    this.lostTo = null;
    return { ok: true };
  }

  /**
   * Say we are still here. Throws `LeaseLost` when the row names someone
   * else: this writer stalled past `LEASE_MS` and was replaced, and every
   * write it would make now is the other's to make.
   */
  renew(): void {
    if (this.lostTo !== null) throw new LeaseLost(this.holder);
    if (!this.held) throw new Error("collector: writing the sqlite store without its writer lease");
    const r = this.db.query("UPDATE writer SET beat = ? WHERE id = 1 AND holder = ?").run(this.now(), this.holder);
    if (r.changes === 0) {
      this.lostTo = this.current()?.holder ?? "nobody";
      this.held = false;
      throw new LeaseLost(this.holder);
    }
  }

  /** Whether the lease was taken from under this writer. */
  get lost(): boolean {
    return this.lostTo !== null;
  }

  /** Give the lease up, so a successor (a `Recreate` rollout's new pod) takes it at once. */
  release(): void {
    if (!this.held) return;
    this.db.query("DELETE FROM writer WHERE id = 1 AND holder = ?").run(this.holder);
    this.held = false;
  }
}

// ------------------------------------------------------------------- the sink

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
 * batch), prepared statements cached, the lease renewed inside each one so a
 * writer that lost it never commits another row; DDL from the ClickHouse
 * schema is not this store's and is ignored.
 *
 * A per-sample row is inserted with `OR IGNORE` first and replaced only when
 * its key was already there, which is what keeps `series`' row counts exact
 * (a rewrite over its own key is counted once, as `count()` over `FINAL`
 * counts it) at the cost of a second statement on a rewrite alone.
 */
export function sqliteSink(db: Database, lease: WriterLease | null = null, objects: BodyStore | null = objectsOf(db), opts: { seal?: boolean } = {}): Sink {
  /*
   * Whether this writer seals finished series (`afterPass`). Its own switch,
   * apart from the objects store: a writer that does not seal still restores
   * a series an earlier one sealed before it writes to it, so it needs the
   * objects store either way (`sealingOf`: on for the store, off for the tee).
   */
  const sealing = opts.seal ?? true;
  const statement = (verb: string, table: string, names: string) =>
    db.prepare(`${verb} INTO ${table} (${names}) VALUES (${names.split(", ").map(() => "?").join(", ")})`);
  const runs = statement("INSERT OR REPLACE", "runs", cols(RUN_COLUMNS));
  const totals = statement("INSERT OR REPLACE", "run_totals", cols(TOTALS_COLUMNS));
  const findSid = db.prepare(`SELECT sid FROM series WHERE run_id = ?`);
  const addSid = db.prepare(`INSERT INTO series (run_id) VALUES (?)`);
  /*
   * Bounded by the series the store holds (a few thousand, one small entry
   * each), not by anything that grows with a run's length.
   */
  const sids = new Map<string, number>();
  const sidOf = (runId: string): number => {
    let sid = sids.get(runId);
    if (sid === undefined) {
      sid = (findSid.get(runId) as { sid: number } | null)?.sid ?? Number(addSid.run(runId).lastInsertRowid);
      sids.set(runId, sid);
    }
    return sid;
  };
  const stamp = {
    states: db.prepare(`UPDATE series SET states_n = states_n + ?, states_at = max(states_at, ?) WHERE sid = ?`),
    moves: db.prepare(`UPDATE series SET moves_n = moves_n + ?, moves_at = max(moves_at, ?) WHERE sid = ?`),
  };
  /** Per series in one batch: rows newly added, and the newest `ingested_at` written. */
  type Tally = Map<number, { added: number; at: number }>;
  const tally = (t: Tally, sid: number, added: boolean, at: number): void => {
    const e = t.get(sid) ?? { added: 0, at: 0 };
    if (added) e.added++;
    if (at > e.at) e.at = at;
    t.set(sid, e);
  };
  const flushTally = (t: Tally, stmt: ReturnType<typeof db.prepare>): void => {
    for (const [sid, e] of t) stmt.run(e.added, e.at, sid);
  };

  /** Insert one per-series row; true when its key was new. */
  const perSeries = (table: string, c: readonly (readonly [string, Kind])[]) => {
    const rest = after(c);
    const names = `sid, ts, seq, ${cols(rest)}`;
    const add = statement("INSERT OR IGNORE", table, names);
    const replace = statement("INSERT OR REPLACE", table, names);
    return (sid: number, row: Record<string, unknown>): boolean => {
      const args = [sid, value(row, "ts", "i"), value(row, "seq", "i"), ...rest.map(([n, k]) => value(row, n, k))];
      if (add.run(...args).changes > 0) return true;
      replace.run(...args);
      return false;
    };
  };
  const states = perSeries("states", STATE_COLUMNS);
  const moves = perSeries("moves", MOVE_COLUMNS);
  const items = db.prepare(`INSERT OR REPLACE INTO state_items (sid, ts, seq, items) VALUES (?, ?, ?, ?)`);
  const noItems = db.prepare(`DELETE FROM state_items WHERE sid = ? AND ts = ? AND seq = ?`);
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

  /*
   * A series' newest readings recomputed from its rows as they now stand, the
   * rule `latestStatesOf` and ClickHouse's `argMaxIf` over `FINAL` apply:
   * what a rewrite needs, since a sample rewritten without a reading it had
   * (a new fold, a replaced trace) hands that reading back to the sample
   * before it, which keeping the maximum at insert cannot do. Each is a
   * backward walk of the series' primary key to its first match.
   */
  const newest = {
    level: db.prepare(`SELECT ts, seq, level, xp FROM states WHERE sid = ? AND level > 0 ORDER BY ts DESC, seq DESC LIMIT 1`),
    money: db.prepare(`SELECT ts, seq, money AS v FROM states WHERE sid = ? AND money IS NOT NULL ORDER BY ts DESC, seq DESC LIMIT 1`),
    quests: db.prepare(`SELECT ts, seq, quests_completed AS v FROM states WHERE sid = ? AND quests_completed IS NOT NULL ORDER BY ts DESC, seq DESC LIMIT 1`),
    items: db.prepare(`SELECT ts, seq, items FROM state_items WHERE sid = ? ORDER BY ts DESC, seq DESC LIMIT 1`),
  };
  const recompute = (sid: number): Latest => {
    const it = newest.items.get(sid) as { ts: number; seq: number; items: Uint8Array } | null;
    return {
      level: newest.level.get(sid) as Latest["level"],
      money: newest.money.get(sid) as Latest["money"],
      quests: newest.quests.get(sid) as Latest["quests"],
      items: it === null ? null : { ts: it.ts, seq: it.seq, v: unpackItems(it.items) },
    };
  };

  const writeStates = (rows: readonly Record<string, unknown>[]): void => {
    const touched = new Map<string, Latest>();
    /** The series a batch rewrote a sample of: their readings are recomputed after it. */
    const rewritten = new Map<string, number>();
    const t: Tally = new Map();
    for (const row of rows) {
      const runId = String(row["run_id"]);
      const sid = sidOf(runId);
      const ts = Number(row["ts"]);
      const seq = Number(row["seq"]);
      const added = states(sid, row);
      if (!added) rewritten.set(runId, sid);
      tally(t, sid, added, Number(row["ingested_at"] ?? 0));
      const it = typeof row["items"] === "string" ? row["items"] : "";
      if (it.length > 0) items.run(sid, ts, seq, packItems(it));
      // A rewrite without an inventory replaces one that had it, as a whole-row replace would.
      else if (!added) noItems.run(sid, ts, seq);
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
    for (const [runId, sid] of rewritten) touched.set(runId, recompute(sid));
    flushTally(t, stamp.states);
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
  };

  const writeMoves = (rows: readonly Record<string, unknown>[]): void => {
    const t: Tally = new Map();
    for (const row of rows) {
      const sid = sidOf(String(row["run_id"]));
      tally(t, sid, moves(sid, row), Number(row["ingested_at"] ?? 0));
    }
    flushTally(t, stamp.moves);
  };

  const whole = (stmt: ReturnType<typeof db.prepare>, c: readonly (readonly [string, Kind])[]) => (rows: readonly Record<string, unknown>[]) => {
    for (const row of rows) stmt.run(...c.map(([n, k]) => value(row, n, k)));
  };
  const writers: Record<string, (rows: readonly Record<string, unknown>[]) => void> = {
    runs: whole(runs, RUN_COLUMNS),
    run_totals: whole(totals, TOTALS_COLUMNS),
    moves: writeMoves,
    states: writeStates,
  };
  const write = db.transaction((w: (rows: readonly Record<string, unknown>[]) => void, rows: readonly Record<string, unknown>[]) => {
    lease?.renew();
    w(rows);
  });

  // ------------------------------------------------------------ sealed series (sealed.ts)

  const meta = db.query("SELECT store_id, objects FROM store WHERE id = 1").get() as { store_id: string; objects: string | null } | null;
  if (meta === null) throw new Error("the sqlite store has no store row: a file from before its layout recorded one; rebuild it");
  const storeId = meta.store_id;
  // It names every key this writer writes: never one that could reach outside its own prefix.
  if (!isStoreId(storeId)) throw new Error(`the sqlite store's store id ${JSON.stringify(storeId)} is not 16 hex characters; rebuild it`);
  if (objects === null) {
    // No objects store: a sealed series' rows are not in the file, and a write to it would land past them.
    if (db.query("SELECT 1 FROM series WHERE sealed_at IS NOT NULL LIMIT 1").get() !== null) {
      throw new Error("the sqlite store has sealed series and this writer has no objects store to restore them from; open it with its objects store");
    }
  } else {
    checkObjectsIdentity(db, objects);
  }
  const page = {
    items: db.prepare(`SELECT ts, seq, items FROM state_items WHERE sid = ?1 AND (ts > ?2 OR (ts = ?2 AND seq > ?3)) ORDER BY ts, seq LIMIT ?4`),
    moves: db.prepare(`SELECT ${selectSeries(MOVE_COLUMNS, "?5")} FROM moves t WHERE t.sid = ?1 AND (t.ts > ?2 OR (t.ts = ?2 AND t.seq > ?3)) ORDER BY t.ts, t.seq LIMIT ?4`),
  };
  const counts = db.prepare(`SELECT states_n, moves_n FROM series WHERE sid = ?`);
  const isSealed = db.prepare(`SELECT objects FROM series WHERE run_id = ? AND sealed_at IS NOT NULL`);
  const markSealed = db.prepare(`UPDATE series SET sealed_at = ?, objects = ?, seal_attempts = 0, seal_retry_at = NULL WHERE sid = ?`);
  const bump = db.prepare(`UPDATE series SET seal_attempts = seal_attempts + 1 WHERE sid = ? RETURNING seal_attempts`);
  const retryAt = db.prepare(`UPDATE series SET seal_retry_at = ? WHERE sid = ?`);
  const unmark = db.prepare(`UPDATE series SET sealed_at = NULL, objects = NULL WHERE sid = ?`);
  const dropItems = db.prepare(`DELETE FROM state_items WHERE sid = ?`);
  const dropMoves = db.prepare(`DELETE FROM moves WHERE sid = ?`);
  const restoreMove = statement("INSERT OR REPLACE", "moves", `sid, ts, seq, ${cols(after(MOVE_COLUMNS))}`);
  /** After a pass whose objects store failed, no seal is tried before this: a bucket that is down is not hammered every five seconds. */
  let sealAgainAt = 0;

  /** One kind's rows, a page at a time by its key, oldest first, in the shape the per-run reads return. */
  function* pagesOf(kind: "items" | "moves", sid: number, runId: string): Generator<unknown[]> {
    let ts = -Infinity;
    let seq = -Infinity;
    for (;;) {
      const rows =
        kind === "items"
          ? (page.items.all(sid, ts, seq, SEAL_PAGE_ROWS) as { ts: number; seq: number; items: Uint8Array }[]).map((r) => ({ ts: r.ts, seq: r.seq, items: unpackItems(r.items) }))
          : (page.moves.all(sid, ts, seq, SEAL_PAGE_ROWS, runId) as { ts: number; seq: number }[]);
      if (rows.length === 0) return;
      yield rows;
      const last = rows[rows.length - 1]!;
      ts = last.ts;
      seq = last.seq;
      if (rows.length < SEAL_PAGE_ROWS) return;
    }
  }

  /**
   * Seal one series. The attempt is recorded first, committed, with the time
   * it may next be tried, so a seal that never finishes (a crash, an OOM) is
   * backed off and not retried on every start. Each kind is written a page,
   * a frame, at a time, streamed back and checked; then, in one write
   * transaction and only if the series gained no row meanwhile, the seal is
   * recorded and its `state_items` and `moves` rows deleted. False when it
   * was not sealed.
   */
  const seal = async (sid: number, runId: string, now: number): Promise<boolean> => {
    db.transaction(() => {
      lease?.renew();
      const n = (bump.get(sid) as { seal_attempts: number }).seal_attempts;
      retryAt.run(now + sealBackoff(n), sid);
      // The first seal records where this file's objects are (`checkObjectsIdentity`).
      db.query("UPDATE store SET objects = ? WHERE id = 1 AND objects IS NULL").run(objects!.identity);
    }).immediate();
    const before = counts.get(sid) as { states_n: number; moves_n: number };
    const sealed: SealedObjects = {};
    for (const kind of SEALED_KINDS) {
      const key = sealedKey(storeId, SQLITE_STORE_VERSION, runId, kind);
      const count = { rows: 0 };
      const written = await objects!.write(key, framesOf(pagesOf(kind, sid, runId), count));
      if (count.rows === 0) continue;
      const back = await digestOf(objects!, key);
      if (back === null || back.bytes !== written.bytes || back.sha256 !== written.sha256) {
        throw new Error(`sealing ${runId}: ${key} did not read back from ${objects!.label} as written`);
      }
      sealed[kind] = { key, bytes: written.bytes, rows: count.rows, sha256: written.sha256 };
    }
    return db.transaction((): boolean => {
      lease?.renew();
      const n = counts.get(sid) as { states_n: number; moves_n: number };
      if (n.states_n !== before.states_n || n.moves_n !== before.moves_n) return false;
      markSealed.run(now, JSON.stringify(sealed), sid);
      if (sealed.items !== undefined) dropItems.run(sid);
      if (sealed.moves !== undefined) dropMoves.run(sid);
      return true;
    }).immediate();
  };

  /** Everything of one series out of the file, its seal and counts with it: what a rebuild from its files starts from. */
  const wipe = db.transaction((sid: number, runId: string) => {
    lease?.renew();
    for (const t of ["states", "state_items", "moves"]) db.query(`DELETE FROM ${t} WHERE sid = ?`).run(sid);
    db.query("DELETE FROM latest WHERE run_id = ?").run(runId);
    db.query("UPDATE series SET states_n = 0, states_at = 0, moves_n = 0, moves_at = 0, sealed_at = NULL, objects = NULL, seal_attempts = 0, seal_retry_at = NULL WHERE sid = ?").run(sid);
  });

  /**
   * Before a write to a sealed series: its inventory and moves back into the
   * tables from its objects, and the seal cleared, so the write lands on the
   * series as it was. The series' counts are untouched, as they were by the
   * seal. An objects store that does not answer stops this write
   * (`ObjectStoreUnavailable`), and the run is tried again next pass. An
   * object that is gone or not the one sealed cannot be restored from, ever:
   * the series is dropped from the file (`wipe`) and `SeriesRebuilding` tells
   * the collector to forget its offsets, so its next pass reads it again from
   * the run's files, which are the record.
   */
  const restoreSealed = async (rows: readonly Record<string, unknown>[]): Promise<void> => {
    const ids = new Set<string>();
    for (const r of rows) ids.add(String(r["run_id"]));
    for (const runId of ids) {
      const held = isSealed.get(runId) as { objects: string } | null;
      if (held === null) continue;
      const o = JSON.parse(held.objects) as SealedObjects;
      const sid = sidOf(runId);
      let itemRows: { ts: number; seq: number; items: string }[];
      let moved: Record<string, unknown>[];
      try {
        itemRows = o.items === undefined ? [] : await readSealed(objects, runId, "items", o.items);
        moved = o.moves === undefined ? [] : await readSealed(objects, runId, "moves", o.moves);
      } catch (e) {
        if (!isUnreadable(e)) throw e;
        wipe(sid, runId);
        console.warn(`collector: ${e.message}; ${runId} is dropped from the store and read again from its files`);
        throw new SeriesRebuilding([runId], e.message);
      }
      db.transaction(() => {
        lease?.renew();
        for (const r of itemRows) items.run(sid, r.ts, r.seq, packItems(r.items));
        for (const r of moved) restoreMove.run(sid, value(r, "ts", "i"), value(r, "seq", "i"), ...after(MOVE_COLUMNS).map(([n, k]) => value(r, n, k)));
        unmark.run(sid);
      }).immediate();
    }
  };

  /*
   * After a pass, its rows committed and the file marked filled: seal what
   * has finished (`sealCandidates`), at most `SEALS_PER_PASS` and none begun
   * past `budgetMs`, then give the freed pages back to the file. A failed
   * seal leaves the series in the tables, correct as ever, and backs that
   * series off (`sealBackoff`); an objects store that does not answer ends
   * the pass's sealing and backs all of it off `SEAL_RETRY_MS`, one line,
   * never the pass failed. A lost lease still stops it.
   */
  const afterPass = async (now: number, budgetMs = SEAL_BUDGET_MS): Promise<void> => {
    if (!sealing || objects === null || now < sealAgainAt) return;
    const t0 = performance.now();
    let sealed = 0;
    for (const c of sealCandidates(db, now)) {
      if (performance.now() - t0 > budgetMs) break;
      try {
        if (await seal(c.sid, c.runId, now)) sealed++;
      } catch (e) {
        if (e instanceof SinkAborted) throw e;
        const why = e instanceof Error ? e.message : String(e);
        if (e instanceof ObjectStoreUnavailable) {
          sealAgainAt = now + SEAL_RETRY_MS;
          console.warn(`collector: sealing stopped: ${why}; every series stays in the file, sealing tried again in ${SEAL_RETRY_MS / 60_000} minutes`);
          break;
        }
        console.warn(`collector: sealing ${c.runId} failed (${why}); its rows stay in the file, and it is tried again later`);
      }
    }
    // Stepped to its end: the pragma frees a page a step, and a bare exec may take only the first.
    if (sealed > 0) db.query("PRAGMA incremental_vacuum").all();
  };

  return {
    afterPass,
    async insert(table, rows) {
      const w = writers[table];
      // `turns`, `events`, `milestones`, `episodic`: not this store's.
      if (w === undefined || rows.length === 0) return;
      if (objects !== null && (table === "states" || table === "moves")) await restoreSealed(rows as readonly Record<string, unknown>[]);
      // A lost lease throws `LeaseLost` here, before a row is written; a `SinkAborted`, so the service stops.
      write.immediate(w, rows as readonly Record<string, unknown>[]);
    },
    async exec() {
      /* ClickHouse DDL; this store's schema is applied when it is opened */
    },
    // No trajectory text: the ingester then never tails a trajectory or an episodic log for this store.
    keeps: (table) => writers[table] !== undefined,
  };
}

/**
 * Whether a writer seals (`sqliteSink`'s `seal`), by `WRATHBENCH_STORE_SEAL`
 * (`1` or `0`), else by what it writes: the store seals, as its readers expect
 * a small file; the tee does not, unless asked, since its objects would land
 * on the volume the live runs write for a file only the comparison reads.
 */
export function sealingOf(tee: boolean, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const v = env["WRATHBENCH_STORE_SEAL"];
  if (v === "1") return true;
  if (v === "0") return false;
  return !tee;
}

/** The objects store beside a store file (`objectsStoreFor`); none for an in-memory database, which seals nothing. */
export function objectsOf(db: Database): BodyStore | null {
  const path = db.filename;
  return path === "" || path === ":memory:" ? null : objectsStoreFor(path);
}

/** A store file whose sealed objects are in another store than the one configured. */
export class ObjectsElsewhere extends Error {
  constructor(recorded: string, configured: string) {
    super(
      `the sqlite store's sealed series are in ${recorded}, and this process is configured for ${configured}: ` +
        "moving them needs a rebuild of the store (delete it and its objects), or the objects copied there first and WRATHBENCH_STORE_OBJECTS_MOVED=1 on the collector once to record the new place",
    );
    this.name = "ObjectsElsewhere";
  }
}

/**
 * The objects store this file's sealed series are in, checked against the one
 * configured (`BodyStore.identity`): recorded by the first seal, refused when
 * it differs, so a changed `WRATHBENCH_STORE_OBJECTS` is
 * never read as every sealed series gone. `WRATHBENCH_STORE_OBJECTS_MOVED=1`
 * records the new one, for a deployment that copied its objects there.
 */
export function checkObjectsIdentity(db: Database, objects: BodyStore, env: Readonly<Record<string, string | undefined>> = process.env): void {
  const r = db.query("SELECT objects FROM store WHERE id = 1").get() as { objects: string | null } | null;
  const recorded = r?.objects ?? null;
  // Nothing sealed yet: any store will do, and the first seal records it.
  if (recorded === null || recorded === objects.identity) return;
  if (env["WRATHBENCH_STORE_OBJECTS_MOVED"] !== "1") throw new ObjectsElsewhere(recorded, objects.identity);
  db.query("UPDATE store SET objects = ? WHERE id = 1").run(objects.identity);
}

/** The objects identity a store file recorded, or null: for a reader, which never records one (`viewer/sqlite-store.ts`). */
export function objectsIdentityOf(db: Database): { storeId: string; objects: string | null } | null {
  const r = db.query("SELECT store_id, objects FROM store WHERE id = 1").get() as { store_id: string; objects: string | null } | null;
  return r === null ? null : { storeId: r.store_id, objects: r.objects };
}
