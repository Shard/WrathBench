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
 * sqlite file instead (`sqlite-lane.ts`), its schema applied when it is
 * opened, and this process writes it only while it holds the file's writer
 * lease.
 *
 * With `WRATHBENCH_STORE_TEE_DB` set beside ClickHouse, the process feeds
 * both: ClickHouse as always, and that sqlite file through a lane of its own
 * in a worker (`tee.ts`), so the two can be compared before readers move.
 * `--once` and `--replay` apply to both lanes; `--apply-schema` to ClickHouse
 * alone.
 */

import { resolve } from "node:path";
import { configDbPath } from "../../runner/src/config-read";
import { readConfig } from "./config";
import { Collector, openOffsets } from "./collector";
import { applySchema } from "./schema";
import { clickhouseSink, SinkAborted } from "./sink";
import { runSqliteLane } from "./sqlite-lane";
import { derivedStoreOf, openStoreForWrite, sealingOf, WriterLease } from "./sqlite-store";
import { runTee } from "./tee";

/** The tee's file: the sqlite store fed beside ClickHouse, read by nothing but `bun wb store compare`. */
export function teeStoreOf(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  const path = env["WRATHBENCH_STORE_TEE_DB"] ?? "";
  return path.length > 0 ? path : null;
}

/**
 * Why the tee's file may not be `tee`, or null: it must be a file of its own,
 * never ClickHouse's offsets file or the config store, which the tee would
 * otherwise write into (and, at another layout, could be asked to delete).
 */
export function teePathClash(tee: string, offsetsDb: string, configDb: string): string | null {
  const t = resolve(tee);
  if (t === resolve(offsetsDb)) return `WRATHBENCH_STORE_TEE_DB is the collector's offsets file (${offsetsDb}); give the tee a file of its own`;
  if (t === resolve(configDb)) return `WRATHBENCH_STORE_TEE_DB is the config store (${configDb}); give the tee a file of its own`;
  return null;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const has = (flag: string): boolean => argv.includes(flag);
  const once = has("--once");
  const replay = has("--replay") || has("--backfill");
  const schemaOnly = has("--apply-schema");
  const noSchema = has("--no-schema");
  const log = (m: string): void => console.log(m);

  /*
   * The store by the one rule every reader uses too (`derivedStoreOf`):
   * `WRATHBENCH_STORE_DB` names a sqlite file, and the offsets live in it as
   * well, so deleting that one file is a full rebuild. Otherwise ClickHouse,
   * as always, and beside it the tee's file when one is named.
   */
  let chosen: ReturnType<typeof derivedStoreOf>;
  try {
    chosen = derivedStoreOf();
  } catch (e) {
    console.error(`collector: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  const tee = teeStoreOf();
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  if (chosen.kind === "sqlite") {
    if (tee !== null) {
      console.error("collector: WRATHBENCH_STORE_TEE_DB feeds a sqlite file beside ClickHouse; with WRATHBENCH_STORE_DB the sqlite file is the store already, so unset one of them");
      return 1;
    }
    const cfg = readConfig({ stateDb: chosen.path });
    if (schemaOnly) {
      // The schema is applied on open; refused, as a pass would be, while another collector writes the file.
      try {
        const db = openStoreForWrite(chosen.path);
        const lease = new WriterLease(db);
        const got = lease.tryAcquire();
        lease.release();
        db.close();
        if (!got.ok) {
          console.error(`collector: the sqlite store at ${chosen.path} has a writer (${got.by.holder}); stop it first`);
          return 1;
        }
      } catch (e) {
        console.error(`collector: ${e instanceof Error ? e.message : String(e)}`);
        return 1;
      }
      return 0;
    }
    const end = await runSqliteLane({ path: chosen.path, cfg, once, replay, signal: controller.signal, log, seal: sealingOf(false) });
    if (end.kind === "done") {
      const stats = end.stats;
      console.log(
        `collector: pass over ${stats.seen} runs — ${stats.trajectoryLines} trajectory lines, ` +
          `${stats.episodicLines} episodic lines, ${stats.states} states, ${stats.moves} moves, ` +
          `${stats.runs} run rows, ${stats.totals} totals`,
      );
      return 0;
    }
    if (end.kind === "refused") {
      console.error(`collector: ${end.why}`);
      return 1;
    }
    if (end.kind === "lost") {
      console.error("collector: another collector took the sqlite store's writer lease; exiting");
      return 1;
    }
    return 0;
  }

  const cfg = readConfig();
  /*
   * `schema.sql` names `wrathbench.` on every statement, so a `CLICKHOUSE_DATABASE`
   * pointing anywhere else would create the tables in one database and insert
   * into another — an empty store with no error anywhere. Refuse at startup
   * rather than run in that shape.
   */
  if (cfg.database !== "wrathbench") {
    console.error(
      `collector: CLICKHOUSE_DATABASE is ${cfg.database}, but schema.sql creates every table in wrathbench. ` +
        "Unset it, or set it to wrathbench.",
    );
    return 1;
  }
  const clash = tee === null ? null : teePathClash(tee, cfg.stateDb, configDbPath());
  if (clash !== null) {
    console.error(`collector: ${clash}`);
    return 1;
  }
  /*
   * One line per outage, not one per retry: a ClickHouse that is down for an
   * hour must not be an hour of log. The latch is raised on the first wait and
   * lowered by the first call that succeeds after it — so the second outage of
   * a long-lived process is logged too, which it was not while the latch was
   * cleared once at startup and never again.
   */
  let waiting = false;
  const sink = clickhouseSink(cfg, {
    signal: controller.signal,
    onRetry: (attempt, err) => {
      if (waiting) return;
      waiting = true;
      console.warn(`collector: clickhouse unavailable, retrying (${err instanceof Error ? err.message : String(err)})`);
      void attempt;
    },
    onOk: () => {
      if (!waiting) return;
      waiting = false;
      console.log("collector: clickhouse is back");
    },
  });
  /*
   * The tee's lane, started before anything of ClickHouse's and on its own:
   * it reads and writes its file at its own pace in its own thread, and
   * whatever becomes of it is its own log line and restart (`tee.ts`). A
   * ClickHouse that is not there at boot parks the schema step below, and
   * with it this lane, but never the tee.
   */
  const teeLane = tee === null || schemaOnly ? null : runTee({ path: tee, cfg, once, replay, signal: controller.signal, log });
  if (teeLane !== null) console.log(`collector: teeing into the sqlite store at ${tee} beside ClickHouse`);
  if (!noSchema) {
    try {
      const n = await applySchema(sink);
      console.log(`collector: schema applied (${n} statements) at ${cfg.url}/${cfg.database}`);
    } catch (e) {
      // Stopped while ClickHouse was still away: the tee is told to stop too, and gets to release its lease.
      if (!(e instanceof SinkAborted)) throw e;
      controller.abort();
      if (teeLane !== null) await teeLane;
      return 0;
    }
  }
  if (schemaOnly) return 0;

  const offsets = openOffsets(cfg);
  const collector = new Collector({ cfg, sink, offsets, log });
  if (replay) {
    console.log(`collector: replay — forgetting every offset under ${cfg.runsDir}`);
    collector.replayFromZero();
  }
  let ok = true;
  try {
    if (once) {
      const stats = await collector.pass();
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
    offsets.close();
    // The service: ClickHouse's lane stopped because the process is stopping, so the tee stops with it.
    if (!once) controller.abort();
    if (teeLane !== null) ok = (await teeLane) && ok;
  }
  return ok ? 0 : 1;
}

if (import.meta.main) process.exit(await main());
