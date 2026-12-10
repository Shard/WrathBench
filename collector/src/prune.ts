/**
 * Objects no seal refers to any more, deleted: what a rebuilt file, a series
 * wiped and read again from its files (`SeriesRebuilding`), a seal that wrote
 * its objects and then lost the race to a new row, or a restored series left
 * behind. Nothing else ever deletes an object, so without this the objects
 * beside the store grow with every rebuild, on the volume the live runs write.
 *
 * Which keys are this file's to judge (`sealed/<store id>/…`, `sealedKey`),
 * and nothing else, wherever the objects are (the default directory is named
 * after the file, but a named directory or a bucket may be shared):
 *
 * - its own store id's: kept when a series' seal names the key, deleted
 *   otherwise;
 * - a store id the file itself recorded as one it replaced (`prior_stores`:
 *   a file the tee deleted for another layout): all of them.
 *
 * Another store id's keys are never listed, let alone deleted: a store file
 * deleted by hand leaves its prefix for the operator (docs/RUNBOOK.md). Every
 * store id is checked to be one (`isStoreId`, 16 hex characters) before a
 * prefix is built from it, so no id can widen a prefix to `sealed/`: a file
 * with one that is not refuses to prune, loudly.
 *
 * Bounded: at most `PRUNE_MAX_DELETES` deletions and `PRUNE_BUDGET_MS` a run,
 * the rest left for the next. Run by the writer alone, holding the lease and
 * beating it (`sqlite-lane.ts`), before any seal of its own begins, so a seal
 * in flight is never mistaken for an orphan; the lease is renewed before every
 * `PRUNE_BATCH` deletions, and a lease lost stops it there. Failures are
 * logged by the lane and never stop it: an orphan costs space, never a read.
 */

import type { Database } from "bun:sqlite";
import type { BodyStore } from "./body-store";
import type { SealedObjects } from "./sealed";
import { isStoreId } from "./sqlite-store";

export const PRUNE_MAX_DELETES = 5_000;
export const PRUNE_BUDGET_MS = 60_000;
/** Deletions between two checks that this writer still holds the file. */
export const PRUNE_BATCH = 100;

export interface PruneResult {
  /** Keys looked at under this file's prefixes. */
  seen: number;
  deleted: number;
  /** Stopped at its bound with keys left to look at. */
  more: boolean;
}

/** A store file whose store ids are not all store ids: nothing is pruned. */
export class PruneRefused extends Error {
  constructor(why: string) {
    super(`refusing to prune: ${why}`);
    this.name = "PruneRefused";
  }
}

/**
 * The keys under this file's own and replaced store ids that no seal of it
 * refers to, deleted within the bounds. `holds` is called before every
 * `PRUNE_BATCH` deletions and throws when the lease is gone (`WriterLease.renew`).
 */
export async function pruneObjects(
  db: Database,
  objects: BodyStore,
  log: (m: string) => void,
  holds: () => void,
  bounds = { maxDeletes: PRUNE_MAX_DELETES, budgetMs: PRUNE_BUDGET_MS },
): Promise<PruneResult> {
  const own = (db.query("SELECT store_id FROM store WHERE id = 1").get() as { store_id: string } | null)?.store_id;
  if (own === undefined) return { seen: 0, deleted: 0, more: false };
  if (!isStoreId(own)) throw new PruneRefused(`the file's own store id ${JSON.stringify(own)} is not 16 hex characters`);
  const prior = (db.query("SELECT store_id FROM prior_stores").all() as { store_id: string }[]).map((r) => r.store_id);
  const bad = prior.filter((id) => !isStoreId(id));
  if (bad.length > 0) throw new PruneRefused(`prior_stores holds ${bad.map((id) => JSON.stringify(id)).join(", ")}, not store ids`);
  const referenced = new Set<string>();
  for (const r of db.query("SELECT objects FROM series WHERE objects IS NOT NULL").all() as { objects: string }[]) {
    for (const o of Object.values(JSON.parse(r.objects) as SealedObjects)) if (o !== undefined) referenced.add(o.key);
  }
  const t0 = performance.now();
  const out: PruneResult = { seen: 0, deleted: 0, more: false };
  // Only this file's own prefix and those it replaced are ever listed.
  const prefixes = [own, ...prior.filter((id) => id !== own)].map((id) => `sealed/${id}/`);
  walk: for (const prefix of prefixes) {
    const id = prefix.split("/")[1];
    for await (const key of objects.list(prefix)) {
      if (out.deleted >= bounds.maxDeletes || performance.now() - t0 > bounds.budgetMs) {
        out.more = true;
        break walk;
      }
      out.seen++;
      // Belt and braces: a key outside the prefix listed is never this file's.
      if (!key.startsWith(prefix)) continue;
      if (id === own && referenced.has(key)) continue;
      if (out.deleted % PRUNE_BATCH === 0) holds();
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
  if (!out.more && prior.length > 0) {
    holds();
    db.query("DELETE FROM prior_stores").run();
  }
  return out;
}
