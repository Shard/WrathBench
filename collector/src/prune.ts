/**
 * Objects no seal refers to any more, deleted: what a rebuilt file, a series
 * wiped and read again from its files (`SeriesRebuilding`), a seal that wrote
 * its objects and then lost the race to a new row, or a restored series left
 * behind. Nothing else ever deletes an object, so without this the objects
 * beside the store grow with every rebuild, on the volume the live runs write.
 *
 * Which keys are this file's to judge (`sealed/<store id>/…`, `sealedKey`):
 *
 * - its own store id's: kept when a series' seal names the key, deleted
 *   otherwise;
 * - a store id the file records as one it replaced (`prior_stores`: a file
 *   the tee deleted for another layout): all of them;
 * - any other id's only when the objects store is the directory beside the
 *   file (`BESIDE_THE_FILE`), which no other store file shares. In a named
 *   directory or a bucket another store file may keep its own, and they are
 *   never touched: an operator removes a deleted file's prefix by hand
 *   (docs/RUNBOOK.md).
 *
 * Bounded: at most `PRUNE_MAX_DELETES` deletions and `PRUNE_BUDGET_MS` a run,
 * the rest left for the next. Run by the writer alone, holding the lease,
 * before any seal of its own begins (`sqlite-lane.ts`), so a seal in flight
 * is never mistaken for an orphan. Failures are logged and never stop the
 * lane: an orphan costs space, never a read.
 */

import type { Database } from "bun:sqlite";
import { BESIDE_THE_FILE, type BodyStore } from "./body-store";
import type { SealedObjects } from "./sealed";

export const PRUNE_MAX_DELETES = 5_000;
export const PRUNE_BUDGET_MS = 60_000;

export interface PruneResult {
  /** Keys looked at under `sealed/`. */
  seen: number;
  deleted: number;
  /** Stopped at its bound with keys left to look at. */
  more: boolean;
}

/** The keys under `sealed/` no seal of this file refers to, deleted within the bounds. */
export async function pruneObjects(db: Database, objects: BodyStore, log: (m: string) => void, bounds = { maxDeletes: PRUNE_MAX_DELETES, budgetMs: PRUNE_BUDGET_MS }): Promise<PruneResult> {
  const own = (db.query("SELECT store_id FROM store WHERE id = 1").get() as { store_id: string } | null)?.store_id;
  if (own === undefined) return { seen: 0, deleted: 0, more: false };
  const prior = new Set((db.query("SELECT store_id FROM prior_stores").all() as { store_id: string }[]).map((r) => r.store_id));
  const referenced = new Set<string>();
  for (const r of db.query("SELECT objects FROM series WHERE objects IS NOT NULL").all() as { objects: string }[]) {
    for (const o of Object.values(JSON.parse(r.objects) as SealedObjects)) if (o !== undefined) referenced.add(o.key);
  }
  const ownsAll = objects.identity === BESIDE_THE_FILE;
  const t0 = performance.now();
  const out: PruneResult = { seen: 0, deleted: 0, more: false };
  // Only the prefixes this file may judge are listed: a shared bucket's other files are never even read.
  const prefixes = ownsAll ? ["sealed/"] : [`sealed/${own}/`, ...[...prior].map((id) => `sealed/${id}/`)];
  walk: for (const prefix of prefixes) {
    for await (const key of objects.list(prefix)) {
      if (out.deleted >= bounds.maxDeletes || performance.now() - t0 > bounds.budgetMs) {
        out.more = true;
        break walk;
      }
      out.seen++;
      if (key.split("/")[1] === own && referenced.has(key)) continue;
      await objects.delete(key);
      out.deleted++;
    }
  }
  if (out.deleted > 0 || out.more) {
    log(
      `collector: pruned ${out.deleted} sealed object${out.deleted === 1 ? "" : "s"} no seal refers to from ${objects.label}` +
        `${out.more ? `; stopped at its bound with more to look at, the next start goes on` : ""}`,
    );
  }
  // A replaced file's prefix gone whole: forgotten, so it is not listed for again.
  if (!out.more && prior.size > 0) db.query("DELETE FROM prior_stores").run();
  return out;
}
