/**
 * The collector as a process.
 *
 *   bun collector/src/main.ts                 poll forever (the service)
 *   bun collector/src/main.ts --once          one pass, then exit
 *   bun collector/src/main.ts --replay        forget every offset, one full
 *                                             pass from byte zero, then poll
 *   bun collector/src/main.ts --replay --once the backfill
 *   bun collector/src/main.ts --apply-schema  create the tables, then exit
 *
 * `--apply-schema` is safe to run every start and the service does: every
 * statement in `schema.sql` is `IF NOT EXISTS`, and a collector pointed at an
 * empty ClickHouse should come up rather than fail on a missing table.
 *
 * With `WRATHBENCH_STORE_DB` set (and no `CLICKHOUSE_URL`) the store is that
 * sqlite file instead (`sqlite-store.ts`), its schema applied when it is
 * opened, and this process writes it only while it holds the file's writer
 * lease.
 */

import { readConfig } from "./config";
import { Collector, openOffsets } from "./collector";
import { applySchema } from "./schema";
import { clickhouseSink, type Sink } from "./sink";
import { derivedStoreOf, LEASE_BEAT_MS, markFilled, openStoreForWrite, sqliteSink, WriterLease } from "./sqlite-store";

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const has = (flag: string): boolean => argv.includes(flag);
  const once = has("--once");
  const replay = has("--replay") || has("--backfill");
  const schemaOnly = has("--apply-schema");
  const noSchema = has("--no-schema");

  /*
   * The store by the one rule every reader uses too (`derivedStoreOf`):
   * `WRATHBENCH_STORE_DB` names a sqlite file, and the offsets live in it as
   * well, so deleting that one file is a full rebuild. Otherwise ClickHouse,
   * as always.
   */
  let chosen: ReturnType<typeof derivedStoreOf>;
  try {
    chosen = derivedStoreOf();
  } catch (e) {
    console.error(`collector: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  const sqlitePath = chosen.kind === "sqlite" ? chosen.path : null;
  const cfg = sqlitePath === null ? readConfig() : readConfig({ stateDb: sqlitePath });
  /*
   * `schema.sql` names `wrathbench.` on every statement, so a `CLICKHOUSE_DATABASE`
   * pointing anywhere else would create the tables in one database and insert
   * into another — an empty store with no error anywhere. Refuse at startup
   * rather than run in that shape.
   */
  if (sqlitePath === null && cfg.database !== "wrathbench") {
    console.error(
      `collector: CLICKHOUSE_DATABASE is ${cfg.database}, but schema.sql creates every table in wrathbench. ` +
        "Unset it, or set it to wrathbench.",
    );
    return 1;
  }
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  let lease: WriterLease | null = null;
  let sink: Sink;
  /** The sqlite store's "first pass done", told after every whole pass; nothing on ClickHouse. */
  let filledAfterPass: (() => void) | undefined;
  if (sqlitePath !== null) {
    let db;
    try {
      db = openStoreForWrite(sqlitePath);
    } catch (e) {
      console.error(`collector: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
    const held = new WriterLease(db);
    /*
     * One writer per file. A one-shot run refuses while another collector
     * holds the lease; the service stands by until it is released (a
     * rollout's old pod exiting) or goes stale (one killed without the
     * chance), and only then touches the offsets.
     */
    let said = false;
    for (;;) {
      const got = held.tryAcquire();
      if (got.ok) break;
      const who = `${got.by.holder}, heartbeat ${Math.round(got.by.ageMs / 1000)}s ago`;
      if (once || schemaOnly) {
        console.error(`collector: the sqlite store at ${sqlitePath} has a writer (${who}); stop it first`);
        return 1;
      }
      if (!said) console.log(`collector: standing by, the sqlite store at ${sqlitePath} has a writer (${who})`);
      said = true;
      await new Promise((r) => setTimeout(r, LEASE_BEAT_MS));
      if (controller.signal.aborted) return 0;
    }
    lease = held;
    sink = sqliteSink(db, lease);
    // Readers wait for this before they serve the file (`StoreNotReady`); a filled file stays filled.
    const store = db;
    filledAfterPass = () => markFilled(store, Date.now());
    console.log(`collector: writing the sqlite store at ${sqlitePath} as ${lease.holder}`);
  } else {
    /*
     * One line per outage, not one per retry: a ClickHouse that is down for an
     * hour must not be an hour of log. The latch is raised on the first wait and
     * lowered by the first call that succeeds after it — so the second outage of
     * a long-lived process is logged too, which it was not while the latch was
     * cleared once at startup and never again.
     */
    let waiting = false;
    sink = clickhouseSink(cfg, {
      signal: controller.signal,
      onRetry: (attempt, err) => {
        if (waiting) return;
        waiting = true;
        console.warn(
          `collector: clickhouse unavailable, retrying (${err instanceof Error ? err.message : String(err)})`,
        );
        void attempt;
      },
      onOk: () => {
        if (!waiting) return;
        waiting = false;
        console.log("collector: clickhouse is back");
      },
    });
    if (!noSchema) {
      const n = await applySchema(sink);
      console.log(`collector: schema applied (${n} statements) at ${cfg.url}/${cfg.database}`);
    }
  }
  if (schemaOnly) {
    lease?.release();
    return 0;
  }

  const offsets = openOffsets(cfg);
  const collector = new Collector({ cfg, sink, offsets, log: (m) => console.log(m), ...(filledAfterPass !== undefined ? { onPass: () => filledAfterPass!() } : {}) });
  if (replay) {
    console.log(`collector: replay — forgetting every offset under ${cfg.runsDir}`);
    collector.replayFromZero();
  }
  // Between batches as well, so a stretch of reading with nothing to write keeps the lease.
  const beat =
    lease === null
      ? null
      : setInterval(() => {
          try {
            lease.renew();
          } catch {
            controller.abort();
          }
        }, LEASE_BEAT_MS);

  try {
    if (once) {
      const stats = await collector.pass();
      filledAfterPass?.();
      console.log(
        `collector: pass over ${stats.seen} runs — ${stats.trajectoryLines} trajectory lines, ` +
          `${stats.episodicLines} episodic lines, ${stats.states} states, ${stats.moves} moves, ` +
          `${stats.runs} run rows, ${stats.totals} totals`,
      );
    } else {
      console.log(`collector: watching ${cfg.runsDir} every ${cfg.pollMs}ms`);
      await collector.run(controller.signal);
    }
  } finally {
    if (beat !== null) clearInterval(beat);
    offsets.close();
    // Released on the way out, so a rollout's new collector takes it at once.
    lease?.release();
  }
  if (lease?.lost === true) {
    console.error("collector: another collector took the sqlite store's writer lease; exiting");
    return 1;
  }
  return 0;
}

process.exit(await main());
