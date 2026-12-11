/**
 * The module proposer's registry (`ModuleRegistry`, `module-propose.ts`) over
 * the config store's module keys (`module-store.ts`): the one place a
 * proposal becomes a `module-defs` row and a status on its suite's row.
 *
 * - **The suite.** A suite's row is `module-suites/<id>`, keyed by the bare
 *   id, with the suite file's version in the row. Everything that reads a
 *   suite file (the proposer pod, the brief, the checks) names it by ref,
 *   `<id>@<version>`; `assign` takes that ref and refuses one whose version
 *   is not the row's, since the checks it was judged by read that version's
 *   scenarios.
 * - **The module.** A proposal's manifest maps onto the row's schema as is,
 *   but for its ordinal, which rides in its provenance (the row has no
 *   ordinal of its own): the next in its family, counting every stored
 *   module of the id, a hand-published champion included.
 * - **A refused proposal** is listed on the suite row as `check-failed` with
 *   its reason and never published: a suite measures only what it stores
 *   (`expandModuleSuites`), so the listing costs nothing.
 *
 * Every write is the store's own, validated and audited, as `actor`.
 */

import { ConfigRejected, type ConfigStore } from "./config-store";
import { MODULE_DEFS, MODULE_SUITES_PREFIX, withModuleStatuses, type ModuleDef, type ModuleStatus } from "./module-store";
import type { ModuleRegistry, ProposedModule } from "./module-propose";
import { parseSuiteRef } from "./module-suite";

/** Who the registry's writes are recorded as. */
export const MODULE_RESEARCH_ACTOR = "module-research";

/** The `module-defs` row a proposal publishes as: its manifest, the ordinal in its provenance. */
export function moduleDefOfProposal(p: ProposedModule, publishedAt: number): ModuleDef {
  const m = p.manifest;
  return {
    id: m.id,
    hash: m.hash,
    files: p.files.map((f) => ({ path: f.path, content: f.content })),
    entry: m.entry,
    parent: m.parent,
    routines: [...m.routines],
    provenance: { ...m.provenance, ...(m.ordinal !== null ? { ordinal: m.ordinal } : {}) },
    checks: m.checks as unknown as Record<string, unknown>,
    publishedAt,
  };
}

/** The next ordinal in family `id`: one past the highest stored, and past how many it holds. */
export function nextOrdinalIn(defs: unknown, id: string): number {
  const rows = typeof defs === "object" && defs !== null ? Object.values(defs as Record<string, unknown>) : [];
  let n = 0;
  let max = 0;
  for (const r of rows) {
    if (typeof r !== "object" || r === null || (r as { id?: unknown }).id !== id) continue;
    n++;
    const o = ((r as { provenance?: { ordinal?: unknown } }).provenance ?? {}).ordinal;
    if (typeof o === "number" && Number.isInteger(o)) max = Math.max(max, o);
  }
  return Math.max(n, max) + 1;
}

/** A suite ref's row key, or why it names none. */
export function suiteRowKey(suite: string): { key: string; id: string; version: number } | { error: string } {
  const p = parseSuiteRef(suite);
  if (p === null) return { error: `${suite} is not a suite ref, <id>@<version>` };
  return { key: `${MODULE_SUITES_PREFIX}${p.id}`, id: p.id, version: p.version };
}

/**
 * Set modules' statuses (and the champion) on suite `suite`'s row, by ref, in
 * one write; refused when the row is not there or is at another version.
 */
export function writeSuiteStatuses(
  store: ConfigStore,
  suite: string,
  changes: readonly { ref: string; status: ModuleStatus; reason: string; against?: string }[],
  o: { champion?: string; now: number; actor?: string },
): { ok: true } | { ok: false; reason: string } {
  const k = suiteRowKey(suite);
  if ("error" in k) return { ok: false, reason: k.error };
  const raw = store.get(k.key);
  if (raw === undefined) return { ok: false, reason: `there is no ${k.key} row` };
  const version = (raw as { version?: unknown }).version;
  if (version !== k.version) return { ok: false, reason: `${k.key} is at version ${String(version)}, not ${k.version}` };
  const next = withModuleStatuses(raw, changes, { ...(o.champion !== undefined ? { champion: o.champion } : {}), now: o.now });
  if (!next.ok) return { ok: false, reason: `${k.key}: ${next.reason}` };
  try {
    store.put(k.key, next.row, { actor: o.actor ?? MODULE_RESEARCH_ACTOR });
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
  return { ok: true };
}

/** The registry a proposal is collected into: `store`, written as `actor`. */
export function storeModuleRegistry(store: ConfigStore, o: { actor?: string; now?: () => number } = {}): ModuleRegistry {
  const actor = o.actor ?? MODULE_RESEARCH_ACTOR;
  const now = o.now ?? Date.now;
  return {
    nextOrdinal: async (id) => nextOrdinalIn(store.render()[MODULE_DEFS], id),
    publish: async (p) => {
      try {
        store.publishModule(moduleDefOfProposal(p, now()), { actor, note: `proposed by ${p.manifest.provenance.author}` });
        return { ok: true };
      } catch (e) {
        if (e instanceof ConfigRejected) return { ok: false, reason: e.message };
        throw e;
      }
    },
    assign: async (suite, entry) => writeSuiteStatuses(store, suite, [entry], { now: now(), actor }),
  };
}
