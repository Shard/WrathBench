/**
 * The sqlite store's writer as one unit: open the file, take its writer lease
 * (standing by while another collector holds it), pass or poll, and give the
 * lease up on the way out. What `main.ts` runs on `WRATHBENCH_STORE_DB`, and
 * what the tee's worker runs on `WRATHBENCH_STORE_TEE_DB` beside ClickHouse
 * (`tee.ts`): the same code either way, so the file the tee fills is the file
 * a deployment on the store would read.
 *
 * Everything that goes wrong here ends this lane and nothing else: it returns
 * how it ended (`LaneEnd`) rather than exit the process, and its abort is its
 * own. The caller decides what that means: `main.ts` turns it into an exit
 * code, the tee logs it and starts the lane again.
 */

import { Collector, type PassStats } from "./collector";
import type { CollectorConfig } from "./config";
import { OffsetStore } from "./offsets";
import { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import { pruneObjects } from "./prune";
import { isStoreId, LEASE_BEAT_MS, markFilled, objectsOf, openStoreForWrite, sqliteSink, StoreLayoutMismatch, WriterLease } from "./sqlite-store";

/** How a lane ended. */
export type LaneEnd =
  /** `once`: its one pass finished. */
  | { kind: "done"; stats: PassStats }
  /** Asked to stop (the signal), with the lease released. */
  | { kind: "stopped" }
  /** It could not start: the file would not open, or (`once`) another collector holds it. */
  | { kind: "refused"; why: string }
  /** Another collector took the lease from under it (it stalled past `LEASE_MS`). */
  | { kind: "lost" };

export interface LaneOptions {
  /** The store file; its offsets are in it too. */
  path: string;
  /** The collector's config; its `stateDb` is set to `path` here. */
  cfg: CollectorConfig;
  once: boolean;
  /** Forget every offset before the first pass. */
  replay: boolean;
  signal: AbortSignal;
  log: (msg: string) => void;
  /**
   * A file another build laid out is deleted and filled again rather than
   * refused: the tee's, which nothing reads but the comparison, so a release
   * that changes the layout rebuilds it instead of leaving it refused on
   * every start. Never the store's own file, which its readers read.
   */
  rebuildOtherLayout?: boolean;
  /** Seal finished series into objects (`sealingOf`): on for the store, off for the tee unless asked. Existing seals are read and restored either way. */
  seal: boolean;
}

/** The tables every layout of the store has had: what marks a file as one, whatever its version. */
const STORE_MARKER_TABLES = ["runs", "series", "latest", "writer", "filled"] as const;

/**
 * Before a stale tee file is deleted: is it a store file at all, by its own
 * tables (a `collector.sqlite` or the config store reads version 0 too, and
 * must never be taken for one), and is its writer lease free? The lease is
 * taken and given straight back, so a collector of another build still
 * writing it is never deleted from under. Its store id, if it recorded one,
 * so the new file's prune may delete its objects (`prune.ts`).
 */
function claimStaleStore(path: string): { ok: true; storeId: string | null } | { ok: false; why: string } {
  let db: Database;
  try {
    db = new Database(path);
  } catch (e) {
    return { ok: false, why: e instanceof Error ? e.message : String(e) };
  }
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const have = new Set((db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name));
    const missing = STORE_MARKER_TABLES.filter((t) => !have.has(t));
    if (missing.length > 0) return { ok: false, why: `the file at ${path} is not a sqlite store (it has no ${missing.join(", ")} table); refusing to delete it` };
    const lease = new WriterLease(db);
    const got = lease.tryAcquire();
    if (!got.ok) return { ok: false, why: `the sqlite store at ${path} is another layout and has a writer (${got.by.holder}); not deleting it from under that writer` };
    lease.release();
    const id = have.has("store") ? ((db.query("SELECT store_id FROM store WHERE id = 1").get() as { store_id: string } | null)?.store_id ?? null) : null;
    return { ok: true, storeId: id };
  } catch (e) {
    return { ok: false, why: e instanceof Error ? e.message : String(e) };
  } finally {
    db.close();
  }
}

export async function runSqliteLane(o: LaneOptions): Promise<LaneEnd> {
  const cfg: CollectorConfig = { ...o.cfg, stateDb: o.path };
  let db;
  /** The store id of a file this lane deleted and replaced, recorded once it holds the new one. */
  let replaced: string | null = null;
  try {
    db = openStoreForWrite(o.path);
  } catch (e) {
    if (!(e instanceof StoreLayoutMismatch && o.rebuildOtherLayout === true)) return { kind: "refused", why: e instanceof Error ? e.message : String(e) };
    const claim = claimStaleStore(o.path);
    if (!claim.ok) return { kind: "refused", why: claim.why };
    o.log(`collector: ${e.message.split(":")[0]}; deleting it to fill it again from the runs`);
    for (const f of ["", "-wal", "-shm"]) rmSync(`${o.path}${f}`, { force: true });
    try {
      db = openStoreForWrite(o.path);
    } catch (again) {
      return { kind: "refused", why: again instanceof Error ? again.message : String(again) };
    }
    // The replaced file's objects are this one's to prune, if its id is one: never a prefix wider than its own.
    if (claim.storeId !== null && isStoreId(claim.storeId)) replaced = claim.storeId;
    else if (claim.storeId !== null) o.log(`collector: the deleted file's store id ${JSON.stringify(claim.storeId)} is not one; its objects are left for the operator`);
  }
  const lease = new WriterLease(db);
  let offsets: OffsetStore | null = null;
  // The lane's own abort: a heartbeat that finds the lease gone stops this lane, never the process.
  const own = new AbortController();
  const onStop = (): void => own.abort();
  o.signal.addEventListener("abort", onStop, { once: true });
  let beat: ReturnType<typeof setInterval> | null = null;
  try {
    /*
     * One writer per file. A one-shot pass refuses while another collector
     * holds the lease; the service stands by until it is released (a
     * rollout's old pod exiting) or goes stale (one killed without the
     * chance), and only then touches the offsets.
     */
    let said = false;
    for (;;) {
      const got = lease.tryAcquire();
      if (got.ok) break;
      const who = `${got.by.holder}, heartbeat ${Math.round(got.by.ageMs / 1000)}s ago`;
      if (o.once) return { kind: "refused", why: `the sqlite store at ${o.path} has a writer (${who}); stop it first` };
      if (!said) o.log(`collector: standing by, the sqlite store at ${o.path} has a writer (${who})`);
      said = true;
      await new Promise((r) => setTimeout(r, LEASE_BEAT_MS));
      if (own.signal.aborted) return { kind: "stopped" };
    }
    o.log(`collector: writing the sqlite store at ${o.path} as ${lease.holder}`);
    offsets = new OffsetStore(cfg.stateDb);
    const store = db;
    // Readers wait for this before they serve the file (`StoreNotReady`); a filled file stays filled.
    // The first pass's marker, the line an operator waits for before `bun wb store compare`.
    const filled = (): void => {
      if (markFilled(store, Date.now())) o.log(`collector: first pass done; the sqlite store at ${o.path} is filled and ready to read`);
    };
    // From here on, between batches as well, so a stretch of pruning or reading with nothing to write keeps the lease.
    beat = setInterval(() => {
      try {
        lease.renew();
      } catch {
        own.abort();
      }
    }, LEASE_BEAT_MS);
    if (replaced !== null) {
      lease.renew();
      db.query("INSERT OR IGNORE INTO prior_stores (store_id) VALUES (?)").run(replaced);
    }
    const objects = objectsOf(db);
    /*
     * Objects no seal refers to (a rebuilt file's, a series read again from
     * its files): deleted now, the lease held and beating and checked again
     * before every batch of deletions, before any seal of this writer's
     * begins. Bounded and logged; a failure costs space, never the lane, and
     * a lease lost on the way stops the lane as it would at any point.
     */
    if (objects !== null && !o.once) {
      await pruneObjects(db, objects, o.log, () => lease.renew()).catch((e: unknown) => {
        if (lease.lost) throw e;
        o.log(`collector: pruning ${objects.label} failed (${e instanceof Error ? e.message : String(e)}); tried again at the next start`);
      });
    }
    const collector = new Collector({ cfg, sink: sqliteSink(db, lease, objects, { seal: o.seal }), offsets, log: o.log, onPass: filled });
    if (o.replay) {
      o.log(`collector: replay — forgetting every offset under ${cfg.runsDir}`);
      collector.replayFromZero();
    }
    if (o.once) {
      const stats = await collector.pass();
      filled();
      return { kind: "done", stats };
    }
    await collector.run(own.signal);
    return lease.lost ? { kind: "lost" } : { kind: "stopped" };
  } catch (e) {
    if (lease.lost) return { kind: "lost" };
    throw e;
  } finally {
    if (beat !== null) clearInterval(beat);
    o.signal.removeEventListener("abort", onStop);
    offsets?.close();
    // Released on the way out, so a rollout's new collector takes it at once.
    lease.release();
    db.close();
  }
}
