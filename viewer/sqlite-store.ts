/**
 * `RunStore` over the collector's sqlite file (`collector/src/sqlite-store.ts`):
 * what the viewer, the publisher and the snapshot renderer read when the
 * deployment names the file in `WRATHBENCH_STORE_DB` (`storeFor`).
 *
 * Read-only: the collector is the one writer. Every read is a key or range
 * lookup on a primary key, or a whole read of a table of one row per run, and
 * `latest` and `series`' stamps are kept at insert time, so nothing here
 * aggregates over samples.
 *
 * Opened lazily and reopened when the file is replaced. A reader that starts
 * before the collector has created the file answers as an empty store until
 * it appears (each run's page then reads its own files, as for a run the
 * collector has not reached), rather than falling back to the in-memory twin
 * for its whole life, and a rebuild (the file deleted and written again)
 * reaches it without a restart. One `stat` a call is what that costs.
 *
 * `bun:sqlite` is synchronous: a read holds the event loop for as long as it
 * takes. The biggest are the corpus-wide series read behind the listings and
 * one long run's series; viewer/README.md says what they measured.
 */

import { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { checkStoreVersion, MOVE_COLUMNS, STATE_COLUMNS, unpackItems } from "../collector/src/sqlite-store";
import type {
  LatestReading,
  LatestState,
  MoveTableRow,
  RunListingRow,
  RunStore,
  RunTableRow,
  StatePointRow,
  TotalsTableRow,
  FactTableRow,
  SeriesStamp,
} from "./clickhouse";
import type { StateItemsRow } from "./api-types";

/** A per-series table's columns as `t.<col>`, `run_id` from the series it is keyed by. */
const select = (c: readonly (readonly [string, string])[], runId: string): string => c.map(([n]) => (n === "run_id" ? `${runId} AS run_id` : `t.${n}`)).join(", ");
const ONE = `FROM %T t WHERE t.sid = (SELECT sid FROM series WHERE run_id = ?1) ORDER BY t.ts, t.seq`;
const MANY = `FROM series s JOIN %T t ON t.sid = s.sid WHERE s.run_id IN (SELECT value FROM json_each(?)) ORDER BY t.sid, t.ts, t.seq`;

interface LatestRow {
  run_id: string;
  level: number | null;
  xp: number | null;
  money: number | null;
  quests: number | null;
  items?: string;
}
const readingOf = (r: LatestRow): LatestReading => ({ level: r.level, xp: r.xp, money: r.money, questsCompleted: r.quests });
const stateOf = (r: LatestRow): LatestState => ({ ...readingOf(r), items: r.items ?? "" });

function prepare(db: Database) {
  return {
    runs: db.prepare(`SELECT * FROM runs ORDER BY run_id`),
    run: db.prepare(`SELECT * FROM runs WHERE run_id = ?`),
    totals: db.prepare(`SELECT * FROM run_totals ORDER BY run_id`),
    total: db.prepare(`SELECT * FROM run_totals WHERE run_id = ?`),
    listing: db.prepare(`SELECT run_id, archived, trajectory_mtime, termination_reason, pause_reason FROM runs ORDER BY run_id`),
    facts: db.prepare(`SELECT run_id, fact_json FROM run_totals ORDER BY run_id`),
    latestAll: db.prepare(`SELECT run_id, level, xp, money, quests, items FROM latest ORDER BY run_id`),
    readingsAll: db.prepare(`SELECT run_id, level, xp, money, quests FROM latest ORDER BY run_id`),
    latestOne: db.prepare(`SELECT run_id, level, xp, money, quests, items FROM latest WHERE run_id = ?`),
    readingsOf: db.prepare(`SELECT run_id, level, xp, money, quests FROM latest WHERE run_id IN (SELECT value FROM json_each(?)) ORDER BY run_id`),
    states: db.prepare(`SELECT ${select(STATE_COLUMNS, "?1")} ${ONE.replace("%T", "states")}`),
    statesOf: db.prepare(`SELECT ${select(STATE_COLUMNS, "s.run_id")} ${MANY.replace("%T", "states")}`),
    items: db.prepare(`SELECT t.ts, t.seq, t.items ${ONE.replace("%T", "state_items")}`),
    moves: db.prepare(`SELECT ${select(MOVE_COLUMNS, "?1")} ${ONE.replace("%T", "moves")}`),
    stamp: db.prepare(`SELECT states_n, states_at, moves_n, moves_at FROM series WHERE run_id = ?`),
  };
}
type Queries = ReturnType<typeof prepare>;

/**
 * The file's handle and statements, (re)opened as the file comes and goes;
 * null while there is no file, or one the collector has created and not yet
 * laid out.
 */
function lazyHandle(path: string): () => Queries | null {
  let open: { db: Database; q: Queries; ino: number; dev: number } | null = null;
  const close = (): void => {
    open?.db.close();
    open = null;
  };
  return () => {
    const st = statSync(path, { throwIfNoEntry: false });
    if (st === undefined) {
      close();
      return null;
    }
    if (open !== null && open.ino === st.ino && open.dev === st.dev) return open.q;
    close();
    const db = new Database(path, { readonly: true });
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      // A file with no tables yet is one the collector is laying out: empty, not wrong.
      if ((db.query("SELECT count(*) AS n FROM sqlite_master WHERE name = 'series'").get() as { n: number }).n === 0) {
        db.close();
        return null;
      }
      checkStoreVersion(db, path);
      open = { db, q: prepare(db), ino: st.ino, dev: st.dev };
      return open.q;
    } catch (e) {
      db.close();
      throw e;
    }
  };
}

export function sqliteRunStore(path: string): RunStore {
  const handle = lazyHandle(path);
  const map = <T>(rows: LatestRow[], f: (r: LatestRow) => T): Map<string, T> => {
    const out = new Map<string, T>();
    for (const r of rows) out.set(r.run_id, f(r));
    return out;
  };
  /** `f` over the open file, or `empty` while there is none. */
  const read = <T>(empty: T, f: (q: Queries) => T): Promise<T> => {
    try {
      const q = handle();
      return Promise.resolve(q === null ? empty : f(q));
    } catch (e) {
      return Promise.reject(e);
    }
  };
  return {
    runRows: () => read([], (q) => q.runs.all() as RunTableRow[]),
    runRow: (runId) => read(null, (q) => (q.run.get(runId) as RunTableRow | null) ?? null),
    totalsRows: () => read([], (q) => q.totals.all() as TotalsTableRow[]),
    totalsRow: (runId) => read(null, (q) => (q.total.get(runId) as TotalsTableRow | null) ?? null),
    latestStates: () => read(new Map(), (q) => map(q.latestAll.all() as LatestRow[], stateOf)),
    latestReadings: () => read(new Map(), (q) => map(q.readingsAll.all() as LatestRow[], readingOf)),
    latestState: (runId) =>
      read(undefined, (q) => {
        const r = q.latestOne.get(runId) as LatestRow | null;
        return r === null ? undefined : stateOf(r);
      }),
    latestReadingsOf: (runIds) =>
      runIds.length === 0 ? Promise.resolve(new Map()) : read(new Map(), (q) => map(q.readingsOf.all(JSON.stringify(runIds)) as LatestRow[], readingOf)),
    runListing: () => read([], (q) => q.listing.all() as RunListingRow[]),
    factRows: () => read([], (q) => q.facts.all() as FactTableRow[]),
    stateRows: (runId) => read([], (q) => q.states.all(runId) as StatePointRow[]),
    stateItemRows: (runId) =>
      read([], (q) =>
        (q.items.all(runId) as { ts: number; seq: number; items: Uint8Array }[]).map((r): StateItemsRow => ({ ts: r.ts, seq: r.seq, items: unpackItems(r.items) })),
      ),
    stateRowsByRun: (runIds) =>
      read(new Map(), (q) => {
        const out = new Map<string, StatePointRow[]>();
        if (runIds.length === 0) return out;
        for (const row of q.statesOf.all(JSON.stringify(runIds)) as StatePointRow[]) {
          const bucket = out.get(row.run_id);
          if (bucket === undefined) out.set(row.run_id, [row]);
          else bucket.push(row);
        }
        return out;
      }),
    moveRows: (runId) => read([], (q) => q.moves.all(runId) as MoveTableRow[]),
    seriesStamp: (runId) =>
      read({ states: 0, statesAt: 0, moves: 0, movesAt: 0 }, (q): SeriesStamp => {
        const r = q.stamp.get(runId) as { states_n: number; states_at: number; moves_n: number; moves_at: number } | null;
        return r === null ? { states: 0, statesAt: 0, moves: 0, movesAt: 0 } : { states: r.states_n, statesAt: r.states_at, moves: r.moves_n, movesAt: r.moves_at };
      }),
  };
}
