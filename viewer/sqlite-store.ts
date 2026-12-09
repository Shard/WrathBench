/**
 * `RunStore` over the collector's sqlite file (`collector/src/sqlite-store.ts`):
 * what the viewer, the publisher and the snapshot renderer read when no
 * `CLICKHOUSE_URL` is set and the collector has written the file (spike).
 *
 * Read-only: the collector is the one writer. Every read is a key or range
 * lookup on a primary key, or a whole read of a table of one row per run, and
 * `latest` is kept at insert time, so nothing here aggregates over samples.
 *
 * `bun:sqlite` is synchronous: a read holds the event loop for as long as it
 * takes. The biggest one (every listed run's series) is ~200 ms on the
 * operator's corpus; ClickHouse's took as long plus a JSON parse of the same
 * rows, so this is no worse, and neither is the fix for a stalled loop.
 */

import { Database } from "bun:sqlite";
import { MOVE_COLUMNS, STATE_COLUMNS, unpackItems } from "../collector/src/sqlite-store";
import type {
  FactTableRow,
  LatestReading,
  LatestState,
  MoveTableRow,
  RunListingRow,
  RunStore,
  RunTableRow,
  StatePointRow,
  TotalsTableRow,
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

export function sqliteRunStore(path: string): RunStore {
  const db = new Database(path, { readonly: true });
  db.exec("PRAGMA busy_timeout = 5000");
  const q = {
    runs: db.prepare(`SELECT * FROM runs`),
    run: db.prepare(`SELECT * FROM runs WHERE run_id = ?`),
    totals: db.prepare(`SELECT * FROM run_totals`),
    total: db.prepare(`SELECT * FROM run_totals WHERE run_id = ?`),
    listing: db.prepare(`SELECT run_id, archived, trajectory_mtime, termination_reason, pause_reason FROM runs`),
    facts: db.prepare(`SELECT run_id, fact_json FROM run_totals`),
    latestAll: db.prepare(`SELECT run_id, level, xp, money, quests, items FROM latest`),
    readingsAll: db.prepare(`SELECT run_id, level, xp, money, quests FROM latest`),
    latestOne: db.prepare(`SELECT run_id, level, xp, money, quests, items FROM latest WHERE run_id = ?`),
    readingsOf: db.prepare(`SELECT run_id, level, xp, money, quests FROM latest WHERE run_id IN (SELECT value FROM json_each(?))`),
    states: db.prepare(`SELECT ${select(STATE_COLUMNS, "?1")} ${ONE.replace("%T", "states")}`),
    statesOf: db.prepare(`SELECT ${select(STATE_COLUMNS, "s.run_id")} ${MANY.replace("%T", "states")}`),
    items: db.prepare(`SELECT t.ts, t.seq, t.items ${ONE.replace("%T", "state_items")}`),
    moves: db.prepare(`SELECT ${select(MOVE_COLUMNS, "?1")} ${ONE.replace("%T", "moves")}`),
  };
  const map = <T>(rows: LatestRow[], f: (r: LatestRow) => T): Map<string, T> => {
    const out = new Map<string, T>();
    for (const r of rows) out.set(r.run_id, f(r));
    return out;
  };
  return {
    runRows: async () => q.runs.all() as RunTableRow[],
    runRow: async (runId) => (q.run.get(runId) as RunTableRow | null) ?? null,
    totalsRows: async () => q.totals.all() as TotalsTableRow[],
    totalsRow: async (runId) => (q.total.get(runId) as TotalsTableRow | null) ?? null,
    latestStates: async () => map(q.latestAll.all() as LatestRow[], stateOf),
    latestReadings: async () => map(q.readingsAll.all() as LatestRow[], readingOf),
    latestState: async (runId) => {
      const r = q.latestOne.get(runId) as LatestRow | null;
      return r === null ? undefined : stateOf(r);
    },
    latestReadingsOf: async (runIds) =>
      runIds.length === 0 ? new Map() : map(q.readingsOf.all(JSON.stringify(runIds)) as LatestRow[], readingOf),
    runListing: async () => q.listing.all() as RunListingRow[],
    factRows: async () => q.facts.all() as FactTableRow[],
    stateRows: async (runId) => q.states.all(runId) as StatePointRow[],
    stateItemRows: async (runId) =>
      (q.items.all(runId) as { ts: number; seq: number; items: Uint8Array }[]).map((r): StateItemsRow => ({ ts: r.ts, seq: r.seq, items: unpackItems(r.items) })),
    stateRowsByRun: async (runIds) => {
      const out = new Map<string, StatePointRow[]>();
      if (runIds.length === 0) return out;
      for (const row of q.statesOf.all(JSON.stringify(runIds)) as StatePointRow[]) {
        const bucket = out.get(row.run_id);
        if (bucket === undefined) out.set(row.run_id, [row]);
        else bucket.push(row);
      }
      return out;
    },
    moveRows: async (runId) => q.moves.all(runId) as MoveTableRow[],
  };
}
