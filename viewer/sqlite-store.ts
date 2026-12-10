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
 * Opened lazily and reopened when the file is replaced. Until the file is
 * there and the collector has finished its first pass over it (`markFilled`),
 * every read rejects with `StoreNotReady`, as a ClickHouse that does not
 * answer rejects: a reader started before the collector, or during a rebuild,
 * never serves the short listings of a store still filling, and never falls
 * back to the in-memory twin for its whole life. A rebuilt file reaches it
 * without a restart. One `stat` a call is what that costs.
 *
 * `bun:sqlite` is synchronous: a read holds the event loop for as long as it
 * takes. The biggest are the corpus-wide series read behind the listings and
 * one long run's series; viewer/README.md says what they measured.
 */

import { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { objectsStoreFor, type BodyStore } from "../collector/src/body-store";
import { readSealed, type SealedKind, type SealedObjects } from "../collector/src/sealed";
import { checkStoreVersion, ObjectsElsewhere, selectSeries, SERIES_READS, STATE_COLUMNS, StoreNotReady, unpackItems } from "../collector/src/sqlite-store";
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
    states: db.prepare(SERIES_READS.states),
    statesOf: db.prepare(`SELECT ${selectSeries(STATE_COLUMNS, "s.run_id")} ${MANY.replace("%T", "states")}`),
    items: db.prepare(SERIES_READS.items),
    moves: db.prepare(SERIES_READS.moves),
    seal: db.prepare(`SELECT objects FROM series WHERE run_id = ? AND sealed_at IS NOT NULL`),
    objectsAt: db.prepare(`SELECT objects FROM store WHERE id = 1`),
    /** `f` in one read transaction: one snapshot of the file however many statements it runs. */
    snapshot: <T>(f: () => T): T => db.transaction(f)(),
    stamp: db.prepare(`SELECT states_n, states_at, moves_n, moves_at FROM series WHERE run_id = ?`),
    filled: db.prepare(`SELECT 1 AS one FROM filled WHERE id = 1`),
  };
}
type Queries = ReturnType<typeof prepare>;

/**
 * The file's handle and statements, (re)opened as the file comes and goes.
 * Throws `StoreNotReady` while there is no file, or one whose first pass the
 * collector has not finished (`markFilled`): a reader answers then as it does
 * when ClickHouse is unreachable, never with the short listings a half-filled
 * store would give. Once a file is filled it stays so, and is not asked again.
 */
function lazyHandle(path: string): () => Queries {
  let open: { db: Database; q: Queries; ino: number; dev: number; filled: boolean } | null = null;
  const close = (): void => {
    open?.db.close();
    open = null;
  };
  return () => {
    const st = statSync(path, { throwIfNoEntry: false });
    if (st === undefined) {
      close();
      throw new StoreNotReady(path, "missing");
    }
    if (open === null || open.ino !== st.ino || open.dev !== st.dev) {
      close();
      const db = new Database(path, { readonly: true });
      try {
        db.exec("PRAGMA busy_timeout = 5000");
        // A file with no tables yet is one the collector is laying out.
        if ((db.query("SELECT count(*) AS n FROM sqlite_master WHERE name = 'filled'").get() as { n: number }).n === 0) throw new StoreNotReady(path, "filling");
        checkStoreVersion(db, path);
        open = { db, q: prepare(db), ino: st.ino, dev: st.dev, filled: false };
      } catch (e) {
        if (open === null) db.close();
        throw e;
      }
    }
    if (!open.filled) {
      if (open.q.filled.get() === null) throw new StoreNotReady(path, "filling");
      open.filled = true;
    }
    return open.q;
  };
}

export function sqliteRunStore(path: string, given?: BodyStore | null): RunStore {
  /*
   * The objects store, resolved at the first sealed read rather than at
   * construction: a process that never reads one run's series (the fleet's
   * scheduler, a listing) does not need its settings, and a bad setting fails
   * the sealed reads, not every read.
   */
  let resolved: { store: BodyStore | null } | { error: unknown } | undefined = given === undefined ? undefined : { store: given };
  const objectsNow = (): BodyStore | null => {
    if (resolved === undefined) {
      try {
        resolved = { store: objectsStoreFor(path) };
      } catch (error) {
        resolved = { error };
      }
    }
    if ("error" in resolved) throw resolved.error;
    return resolved.store;
  };
  const handle = lazyHandle(path);
  const map = <T>(rows: LatestRow[], f: (r: LatestRow) => T): Map<string, T> => {
    const out = new Map<string, T>();
    for (const r of rows) out.set(r.run_id, f(r));
    return out;
  };
  /** `f` over the open file; rejected with `StoreNotReady` while it is not ready to read. */
  const read = <T>(f: (q: Queries) => T): Promise<T> => {
    try {
      return Promise.resolve(f(handle()));
    } catch (e) {
      return Promise.reject(e);
    }
  };
  /**
   * One series' rows of one kind: its sealed object's when the collector has
   * sealed it (`collector/src/sealed.ts`), else its table's. The seal and the
   * table are read in one snapshot, so a seal that lands between the two can
   * never leave this reading a table already emptied. An object that cannot
   * be read rejects (`SealedSeriesUnreadable`), never answers an empty series.
   */
  const seriesOf = <T>(runId: string, kind: SealedKind, fromTable: (q: Queries) => T[]): Promise<T[]> => {
    let got: { sealed: SealedObjects | null; rows: T[] };
    try {
      const q = handle();
      got = q.snapshot(() => {
        const s = q.seal.get(runId) as { objects: string } | null;
        return s === null ? { sealed: null, rows: fromTable(q) } : { sealed: JSON.parse(s.objects) as SealedObjects, rows: [] };
      });
    } catch (e) {
      return Promise.reject(e);
    }
    if (got.sealed === null) return Promise.resolve(got.rows);
    const o = got.sealed[kind];
    // Sealed with none of this kind: it had none, and the table has none either.
    if (o === undefined) return Promise.resolve([]);
    // Objects recorded as elsewhere than this process is told: refused, never read as gone.
    let objects: BodyStore | null;
    try {
      objects = objectsNow();
    } catch (e) {
      return Promise.reject(e);
    }
    const at = (handle().objectsAt.get() as { objects: string | null } | null)?.objects ?? null;
    if (objects !== null && at !== null && at !== objects.identity) return Promise.reject(new ObjectsElsewhere(at, objects.identity));
    return readSealed<T>(objects, runId, kind, o);
  };
  return {
    runRows: () => read((q) => q.runs.all() as RunTableRow[]),
    runRow: (runId) => read((q) => (q.run.get(runId) as RunTableRow | null) ?? null),
    totalsRows: () => read((q) => q.totals.all() as TotalsTableRow[]),
    totalsRow: (runId) => read((q) => (q.total.get(runId) as TotalsTableRow | null) ?? null),
    latestStates: () => read((q) => map(q.latestAll.all() as LatestRow[], stateOf)),
    latestReadings: () => read((q) => map(q.readingsAll.all() as LatestRow[], readingOf)),
    latestState: (runId) =>
      read((q) => {
        const r = q.latestOne.get(runId) as LatestRow | null;
        return r === null ? undefined : stateOf(r);
      }),
    latestReadingsOf: (runIds) =>
      runIds.length === 0 ? Promise.resolve(new Map()) : read((q) => map(q.readingsOf.all(JSON.stringify(runIds)) as LatestRow[], readingOf)),
    runListing: () => read((q) => q.listing.all() as RunListingRow[]),
    factRows: () => read((q) => q.facts.all() as FactTableRow[]),
    // A sealed series keeps its states in the file (`collector/src/sealed.ts`).
    stateRows: (runId) => read((q) => q.states.all(runId) as StatePointRow[]),
    stateItemRows: (runId) =>
      seriesOf(runId, "items", (q) =>
        (q.items.all(runId) as { ts: number; seq: number; items: Uint8Array }[]).map((r): StateItemsRow => ({ ts: r.ts, seq: r.seq, items: unpackItems(r.items) })),
      ),
    stateRowsByRun: (runIds) =>
      read((q) => {
        const out = new Map<string, StatePointRow[]>();
        if (runIds.length === 0) return out;
        for (const row of q.statesOf.all(JSON.stringify(runIds)) as StatePointRow[]) {
          const bucket = out.get(row.run_id);
          if (bucket === undefined) out.set(row.run_id, [row]);
          else bucket.push(row);
        }
        return out;
      }),
    moveRows: (runId) => seriesOf(runId, "moves", (q) => q.moves.all(runId) as MoveTableRow[]),
    seriesStamp: (runId) =>
      read((q): SeriesStamp => {
        const r = q.stamp.get(runId) as { states_n: number; states_at: number; moves_n: number; moves_at: number } | null;
        return r === null ? { states: 0, statesAt: 0, moves: 0, movesAt: 0 } : { states: r.states_n, statesAt: r.states_at, moves: r.moves_n, movesAt: r.moves_at };
      }),
  };
}
