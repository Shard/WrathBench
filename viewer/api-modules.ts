/**
 * The module ladder's private routes (`api-types-modules.ts`):
 *
 * - `GET /api/modules`: every suite row in the config store with its
 *   champion, each module's status and reason, its lineage, `bun wb inspect
 *   modules`' readout of the suite, each module's held-out lift per subject,
 *   the scheduler's tally of the suite's squares, and the research loop's
 *   policy, the caps holding a subject today and its proposals.
 * - `GET /api/modules/<id>@<hash12>`: one module's manifest facts and its
 *   files by path and size, its lineage and children, and per suite its
 *   ladder row and each scenario's cells against control, its parent and
 *   itself alone, with the runs behind each.
 *
 * Private, like everything of a module (`runner/src/module-store.ts`): a
 * public handle answers both with `withheld()` before anything is read
 * (`api.ts`), the snapshot client refuses them, and the publisher renders
 * neither. A module's file text is not served here; the admin switch's
 * config API has it (`GET /api/config/module-defs/<ref>`).
 *
 * The figures are the command's: `readSuiteTable` and `modulesJson`
 * (`infra/inspect-modules.ts`) over `module-ladder.ts`. A suite's reading
 * reads every counted run, so it is held for a minute per suite and read by
 * one request at a time; the row, the statuses and the tally are read fresh
 * on every request, so an admin write shows on the next poll.
 */

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { campaignProgress, campaignSquares, type CampaignSquare } from "../runner/src/campaigns";
import {
  checkModuleDef,
  measuredModules,
  MODULE_DEFS,
  MODULE_REF,
  MODULE_SUITES,
  MODULE_SUITES_PREFIX,
  moduleSuiteRowSchema,
  parseModuleDefs,
  type ModuleSuiteRow,
  type PublishedModule,
} from "../runner/src/module-store";
import type { SuiteReading } from "../infra/inspect-modules";
import { MODULE_LADDER_DIR, moduleResearchCaps, readProposals } from "../infra/module-research-plan";
import { probeRunsOf } from "../infra/run-fleet-config";
import type { ApiContext } from "./api-context";
import type {
  ArmCellView,
  LiftView,
  ModuleDetailResponse,
  ModuleEntryView,
  ModuleOnSuiteView,
  ModuleProgressView,
  ModuleProposalView,
  ModuleResearchView,
  ModulesReadoutView,
  ModulesResponse,
  ModuleSuiteView,
  PooledView,
} from "./api-types-modules";
import { notFound } from "./http";
import { MODULE_SCORE_VERSION, splitLift } from "./module-ladder";
import { fullRosterOf, type RosterRead } from "./models";

/** How long a suite's reading is served before it is read again. */
export const MODULE_READING_MS = 60_000;

/** How many of the newest proposals the route lists. */
const PROPOSALS_SHOWN = 20;

/**
 * How the routes read a suite. Declared again, by shape, on `createApi`'s
 * options (`api.ts`), which may not import this module but by the gate.
 */
export interface ModulesApiOptions {
  /** Where the derived store is chosen from, as the command chooses it (`storeOf`): with neither store set, the files. The process's own by default. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Where the suite files are; the checkout's by default. */
  suitesDir?: string;
}

const NO_PROGRESS: ModuleProgressView = { want: 0, done: 0, attempted: 0, capped: 0, live: 0 };

function obj(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** Each stored module's ref by its full hash, and its parent's ref (or hash head) by its ref. */
function lineageOf(modules: readonly PublishedModule[]): { parentOf: (ref: string) => string | null; refOfHash: Map<string, string> } {
  const refOfHash = new Map(modules.map((m) => [m.hash, m.ref]));
  const byRef = new Map(modules.map((m) => [m.ref, m]));
  const parentOf = (ref: string): string | null => {
    const p = byRef.get(ref)?.parent ?? null;
    return p === null ? null : (refOfHash.get(p) ?? p.slice(0, 12));
  };
  return { parentOf, refOfHash };
}

/** The chain from the first ancestor known to `ref`: stored ancestors by ref, an unknown one by its hash head, which ends it. */
function chainOf(ref: string, parentOf: (ref: string) => string | null, stored: (ref: string) => boolean): { ref: string; stored: boolean }[] {
  const out: { ref: string; stored: boolean }[] = [{ ref, stored: stored(ref) }];
  const seen = new Set([ref]);
  let at = ref;
  for (;;) {
    const p = parentOf(at);
    if (p === null || seen.has(p)) break;
    seen.add(p);
    out.unshift({ ref: p, stored: stored(p) });
    if (!stored(p)) break;
    at = p;
  }
  return out;
}

function proposalState(p: ReturnType<typeof readProposals>[number]): string {
  if (p.collected !== null) return p.collected.status;
  if (p.hasResult) return "verdict waiting";
  return p.launch !== null ? "in flight" : "staged";
}

export function createModulesApi(ctx: ApiContext, o: ModulesApiOptions = {}) {
  const env = o.env ?? process.env;
  const readings = new Map<string, { at: number; value: Promise<SuiteReading | { error: string }> }>();

  /** A suite's reading, held for `MODULE_READING_MS` and read once however many ask at a time. */
  function reading(ref: string, doc: unknown, now: number): Promise<SuiteReading | { error: string }> {
    const held = readings.get(ref);
    if (held !== undefined && now - held.at < MODULE_READING_MS) return held.value;
    const value = (async () => {
      const { readSuiteTable } = await import("../infra/inspect-modules");
      return await readSuiteTable(ref, {
        runsDir: ctx.runsDir,
        env,
        now,
        deps: { config: doc ?? null, ...(o.suitesDir !== undefined ? { suitesDir: o.suitesDir } : {}) },
      });
    })().catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
    readings.set(ref, { at: now, value });
    return value;
  }

  /** What every route reads first: the config document, the roster over it, the stored modules and the suite rows. */
  function base() {
    const rosterBase = ctx.fleetRoster();
    const doc = rosterBase.doc as Record<string, unknown> | null;
    const roster: RosterRead = fullRosterOf(rosterBase);
    const modules = parseModuleDefs(doc?.[MODULE_DEFS]).modules;
    const rows = Object.entries(obj(doc?.[MODULE_SUITES]));
    return { doc, roster, modules, rows };
  }

  /** Each suite's squares by the scheduler's tally, off the runs' facts. */
  async function squaresOf(roster: RosterRead, ref: string, now: number): Promise<CampaignSquare[]> {
    const probes = probeRunsOf(await ctx.runFacts(now));
    const catalog = roster.models.map((m) => m.name);
    return roster.campaigns.filter((c) => c.suite === ref).flatMap((c) => campaignSquares(c, catalog, probes));
  }

  function heldoutOf(r: SuiteReading, module: string): Record<string, PooledView> {
    return Object.fromEntries(r.table.subjects.map((s) => [s, splitLift(r.table, { kind: "seeded", module }, { kind: "control" }, "heldout", [s])]));
  }

  async function suiteView(name: string, spec: unknown, b: ReturnType<typeof base>, now: number): Promise<ModuleSuiteView> {
    const refused = b.roster.campaignRefusals.filter((r) => r.key === `${MODULE_SUITES_PREFIX}${name}`).map((r) => r.reason);
    const parsed = moduleSuiteRowSchema.safeParse(spec);
    const version = parsed.success ? parsed.data.version : typeof obj(spec)["version"] === "number" ? (obj(spec)["version"] as number) : 0;
    const ref = `${name}@${version}`;
    if (!parsed.success) {
      return { name, ref, version, enabled: false, champion: null, subjects: [], alone: null, refused: refused.length > 0 ? refused : ["the row does not read"], error: null, progress: NO_PROGRESS, readout: null, modules: [] };
    }
    const row: ModuleSuiteRow = parsed.data;
    const squares = await squaresOf(b.roster, ref, now);
    const read = await reading(ref, b.doc, now);
    const { modulesJson } = await import("../infra/inspect-modules");
    const readout: ModulesReadoutView | null = "error" in read ? null : modulesJson(read, { module: null, runs: false });
    const { parentOf } = lineageOf(b.modules);
    const stored = (ref: string): boolean => b.modules.some((m) => m.ref === ref);
    const measured = new Set(measuredModules(row));
    const listed = row.modules.map((m) => m.ref);
    const ran = "error" in read ? [] : read.table.modules.filter((m) => !listed.includes(m));
    const order = new Map((readout?.ladder ?? []).map((l, i) => [l.module, i]));
    const entries = [...listed, ...ran].map((ref): ModuleEntryView => {
      const m = row.modules.find((x) => x.ref === ref);
      return {
        ref,
        status: m?.status ?? null,
        reason: m?.reason ?? null,
        addedAt: m?.addedAt ?? null,
        against: m?.against ?? null,
        champion: row.champion === ref,
        // Only what the loop proposed is its candidate; a module the checks refused was a proposal, and is never stored.
        proposed: obj(obj(obj(b.doc?.[MODULE_DEFS])[ref])["provenance"])["kind"] === "proposed" || m?.status === "check-failed",
        parent: parentOf(ref),
        depth: chainOf(ref, parentOf, stored).length - 1,
        stored: stored(ref),
        measured: measured.has(ref),
        heldout: "error" in read || !read.table.modules.includes(ref) ? {} : heldoutOf(read, ref),
        progress: campaignProgress(squares.filter((s) => s.module === ref)),
      };
    });
    entries.sort((a, b) => (order.get(a.ref) ?? Infinity) - (order.get(b.ref) ?? Infinity) || (a.addedAt ?? 0) - (b.addedAt ?? 0) || a.ref.localeCompare(b.ref));
    return {
      name,
      ref,
      version: row.version,
      enabled: row.enabled,
      champion: row.champion,
      subjects: row.subjects.map((s, i) => ({ model: s.model, runsPerCell: s.runsPerCell, role: i === 0 ? "primary" : i === 1 ? "hosted" : null })),
      alone: row.alone?.model ?? null,
      refused,
      error: "error" in read ? read.error : null,
      progress: campaignProgress(squares),
      readout,
      modules: entries,
    };
  }

  function research(roster: RosterRead, facts: Parameters<typeof moduleResearchCaps>[2], now: number): ModuleResearchView {
    const policy = roster.policy.moduleResearch;
    const holds = policy === undefined ? [] : moduleResearchCaps(roster.campaigns, policy, facts, now).holds;
    // The loop keeps its proposals beside the runs, on the fleet's mount of the volume; a viewer that does not mount it says so.
    const dataDir = dirname(ctx.runsDir);
    const here = existsSync(join(dataDir, MODULE_LADDER_DIR));
    const proposals: ModuleProposalView[] | null = !here
      ? null
      : readProposals(dataDir)
          .slice(-PROPOSALS_SHOWN)
          .reverse()
          .map((p) => ({
            n: p.n,
            suite: p.launch?.suite ?? null,
            author: p.launch?.author ?? null,
            champion: p.launch?.champion ?? null,
            startedAt: p.launch?.startedAt ?? null,
            state: proposalState(p),
            ref: p.collected?.ref ?? null,
            reason: p.collected?.reason ?? null,
            costUsd: p.collected?.costUsd ?? null,
            at: p.collected?.at ?? null,
          }));
    return {
      policy: policy === undefined ? null : { ...policy },
      holds,
      proposals,
      proposalsWhy: here ? null : `the proposals are kept in ${MODULE_LADDER_DIR}/ on the fleet's volume, which this viewer does not mount; the suite rows carry each collected one's status`,
    };
  }

  async function modulesResponse(): Promise<Response> {
    const now = Date.now();
    const b = base();
    const suites = await Promise.all(b.rows.map(([name, spec]) => suiteView(name, spec, b, now)));
    const body: ModulesResponse = { now, scoreVersion: MODULE_SCORE_VERSION, research: research(b.roster, await ctx.runFacts(now), now), suites };
    return ctx.pub(body, neverProjected);
  }

  async function moduleResponse(ref: string): Promise<Response> {
    if (!MODULE_REF.test(ref)) return notFound(`not a module ref: ${ref} (one is <id>@<hash12>)`);
    const now = Date.now();
    const b = base();
    const raw = obj(b.doc?.[MODULE_DEFS])[ref];
    const checked = raw === undefined ? null : checkModuleDef(raw);
    const def = checked !== null && checked.ok ? checked.def : null;
    const { parentOf, refOfHash } = lineageOf(b.modules);
    const stored = (r: string): boolean => b.modules.some((m) => m.ref === r);
    const { modulesJson } = await import("../infra/inspect-modules");
    const suites: ModuleOnSuiteView[] = [];
    for (const [name, spec] of b.rows) {
      const parsed = moduleSuiteRowSchema.safeParse(spec);
      if (!parsed.success) continue;
      const row = parsed.data;
      const suite = `${name}@${row.version}`;
      const m = row.modules.find((x) => x.ref === ref);
      const read = await reading(suite, b.doc, now);
      const ran = !("error" in read) && read.table.modules.includes(ref);
      if (m === undefined && !ran) continue;
      const parent = parentOf(ref);
      const base = { name, suite, status: m?.status ?? null, reason: m?.reason ?? null, champion: row.champion === ref };
      if ("error" in read) {
        suites.push({ ...base, subjects: [], ladder: null, heldout: {}, scenarios: [], error: read.error });
        continue;
      }
      const mine = modulesJson(read, { module: ref, runs: true });
      suites.push({
        ...base,
        // The row's order, the primary subject first, then any only the runs name.
        subjects: [...row.subjects.map((x) => x.model).filter((x) => read.table.subjects.includes(x)), ...read.table.subjects.filter((x) => !row.subjects.some((y) => y.model === x))],
        ladder: mine.ladder[0] ?? null,
        heldout: ran ? heldoutOf(read, ref) : {},
        scenarios: read.table.scenarios.map((t, i) => {
          const j = mine.scenarios[i]!;
          const modCells: Record<string, ArmCellView & { vsControl: LiftView }> = j.modules[ref] ?? {};
          const parentCells: Record<string, ArmCellView> = parent === null ? {} : (t.modules[parent] ?? {});
          return {
            id: j.id,
            definition: j.definition,
            cell: j.cell,
            split: j.split,
            family: j.family,
            control: j.control,
            module: modCells,
            parent: parentCells,
            alone: (j.alone[ref] as ArmCellView | undefined) ?? null,
          };
        }),
        error: null,
      });
    }
    const listed = b.rows.some(([, spec]) => moduleSuiteRowSchema.safeParse(spec).data?.modules.some((x) => x.ref === ref) === true);
    if (def === null && !listed && suites.length === 0) return notFound(`no such module: ${ref}`);
    const body: ModuleDetailResponse = {
      now,
      ref,
      id: ref.slice(0, ref.indexOf("@")),
      hash: def?.hash ?? null,
      stored: def !== null,
      manifest:
        def === null
          ? null
          : {
              publishedAt: def.publishedAt,
              entry: def.entry ?? null,
              routines: def.routines ?? [],
              provenance: def.provenance ?? null,
              checks: def.checks ?? null,
            },
      files:
        def === null
          ? []
          : [
              ...def.files.map((f) => ({ path: f.path, bytes: Buffer.byteLength(f.content, "utf8") })),
              ...(def.memory != null ? [{ path: "memory.json", bytes: Buffer.byteLength(JSON.stringify(def.memory), "utf8") }] : []),
            ].sort((x, y) => x.path.localeCompare(y.path)),
      lineage: chainOf(ref, parentOf, stored),
      children: def === null ? [] : b.modules.filter((m) => m.parent === def.hash).map((m) => refOfHash.get(m.hash) ?? m.ref).sort(),
      suites,
    };
    return ctx.pub(body, neverProjected);
  }

  return { modulesResponse, moduleResponse };
}

/**
 * The projection a public handle would apply: there is none, because a public
 * handle never reaches these routes (`api.ts` answers `withheld()` first). It
 * throws rather than return a body, so a route that ever did reach here in
 * public mode would fail instead of publishing a module.
 */
function neverProjected(): never {
  throw new Error("the module ladder is never projected: a public handle withholds its routes");
}

