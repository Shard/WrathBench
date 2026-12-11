/**
 * Modules and module suites in the config store: the two private collections
 * a module ladder runs from.
 *
 * - **`module-defs/<id>@<hash12>`**: one module each, written once. A module
 *   is a seed (`seed.ts`): a few TypeScript files for a run's workspace, named
 *   by its id and the hash of its files, with the routine the module alone
 *   starts and its manifest's metadata (where it came from, what it descends
 *   from, what the checks said). Like a published campaign definition it is
 *   config, read and checked with the rest, but only `ConfigStore.publishModule`
 *   writes one, the same key with another hash is refused, and nothing deletes
 *   one. A run pod never reads the store: the fleet's roster writes the
 *   module's files beside the run as `seed.json` (`writeSeedFile`), and the
 *   launch checks them against the ref it was given.
 * - **`module-suites/<suite>`**: one row per suite, mutable: the suite file's
 *   version (`module-suite.ts`), whether it runs, its subjects and the module
 *   alone as campaign assignments, the modules it measures with their
 *   status, and its champion. A row expands, where the config is read, into
 *   the campaigns of the definitions its suite names (`expandModuleSuites`),
 *   so the planner and the square tally run as they do for any campaign, and
 *   a module is added to every scenario by one row edit.
 *
 * Both are private. The store is read on admin routes only and never
 * projected; a module's content leaves it only as a run's `seed.json`, inside
 * a run directory the public site withholds (`viewer/runs-source.ts`). Not
 * even a module's ref is public: the public site carries no run, job,
 * campaign or refusal of a campaign that seeds a workspace.
 *
 * An older build reads neither key (`renderFleet` walks the keys it knows) and
 * refuses to write either (`isConfigKey`), so a store holding them is read by
 * that build as if they were not there: no suite of it is scheduled.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { z } from "zod";
import { CONFIG_DB_BUSY_TIMEOUT_MS, configDbPath } from "./config-read";
import { parseSeedRef } from "./config";
import { armTakesModule, issuesOf, parseCampaignRef, soloStartOf, type CampaignDefinition } from "./campaign-def";
import { campaignAssignmentSchema, parseCampaignBlocks, type Campaign, type CampaignRefusal, type PublishedCampaign } from "./campaigns";
import { readModuleSuite, suiteIssues, suiteRef, type ModuleSuite } from "./module-suite";
import { checkSeed, seedEntrySchema, seedFileEntrySchema, seedMemorySchema, type SeedEntry, type SeedFile, type SeedLoad } from "./seed";

/** The two collections' keys, and their rows' prefixes. */
export const MODULE_DEFS = "module-defs";
export const MODULE_SUITES = "module-suites";
export const MODULE_DEFS_PREFIX = `${MODULE_DEFS}/`;
export const MODULE_SUITES_PREFIX = `${MODULE_SUITES}/`;

/** `<id>@<hash12>`: a module's ref, and its row's name under `module-defs`. */
export const MODULE_REF = /^[a-z0-9][a-z0-9-]{0,47}@[0-9a-f]{12}$/;

/** A suite row's name: the suite file's id (`module-suite.ts`). */
export const SUITE_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

const hash64 = z.string().regex(/^[0-9a-f]{64}$/);
const moduleRef = z.string().regex(MODULE_REF, { message: "a module is named <id>@<hash12>" });

/**
 * A `module-defs/<ref>` row: the module and its manifest. The files, memory
 * and entry are the seed a run gets (`seed.json`); the rest is metadata, in
 * no hash and never written beside a run.
 */
export const moduleDefSchema = z
  .object({
    id: z.string(),
    /** sha256 over the files and memory (`seedHash`): the identity. */
    hash: hash64,
    files: z.array(seedFileEntrySchema).min(1),
    memory: seedMemorySchema.nullable().optional(),
    /** The routine the module alone starts, and its argument. */
    entry: seedEntrySchema.optional(),
    /** The module this one was made from, by full hash; null for a first. */
    parent: hash64.nullable().optional(),
    /** The routines `main.ts` exports, as the checks found them. */
    routines: z.array(z.string().min(1)).optional(),
    /** Who or what made it, from what, and why: the manifest's own business. */
    provenance: z.record(z.string(), z.unknown()).optional(),
    /** What the static checks said, as their report. */
    checks: z.record(z.string(), z.unknown()).optional(),
    publishedAt: z.number().int().nonnegative(),
  })
  .strict();
export type ModuleDef = z.infer<typeof moduleDefSchema>;

/** `starter@c0d9abbe7d3f`. */
export function moduleRefOf(m: { id: string; hash: string }): string {
  return `${m.id}@${m.hash.slice(0, 12)}`;
}

/** `module-defs/<id>@<hash12>`. */
export function moduleDefKey(m: { id: string; hash: string }): string {
  return `${MODULE_DEFS_PREFIX}${moduleRefOf(m)}`;
}

/** Whether a key is a module's: written only by `publishModule`. */
export function isModuleDefKey(key: string): boolean {
  return key === MODULE_DEFS || key.startsWith(MODULE_DEFS_PREFIX);
}

/** The seed a run gets of a module: its files, memory and entry, and nothing of its manifest. */
export function seedFileOf(m: ModuleDef): SeedFile {
  return {
    id: m.id,
    hash: m.hash,
    files: m.files.map((f) => ({ path: f.path, content: f.content })),
    ...(m.memory != null ? { memory: m.memory } : {}),
    ...(m.entry !== undefined ? { entry: m.entry } : {}),
  };
}

/**
 * A module row checked as a publish checks it: the schema, then the seed
 * check every launch takes (`checkSeed`: the id, the hash the files give,
 * the shape). The reason is one line, and quotes nothing of the files.
 */
export function checkModuleDef(doc: unknown): { ok: true; def: ModuleDef; ref: string } | { ok: false; reason: string } {
  const parsed = moduleDefSchema.safeParse(doc);
  if (!parsed.success) return { ok: false, reason: `not a module: ${issuesOf(parsed.error)}` };
  const def = parsed.data;
  const ref = moduleRefOf(def);
  const seed = checkSeed(ref, seedFileOf(def), "row");
  if (!seed.ok) return { ok: false, reason: seed.reason };
  return { ok: true, def, ref };
}

/** What a reader of the config needs of a module: never its files' text. */
export interface PublishedModule {
  ref: string;
  id: string;
  hash: string;
  /** The workspace paths it writes, sorted, `memory.json` among them when it seeds one. */
  files: string[];
  /** Its files' characters, in all. */
  chars: number;
  entry: SeedEntry | null;
  parent: string | null;
  publishedAt: number;
}

function summaryOf(def: ModuleDef, ref: string): PublishedModule {
  return {
    ref,
    id: def.id,
    hash: def.hash,
    files: [...def.files.map((f) => f.path), ...(def.memory != null ? ["memory.json"] : [])].sort(),
    chars: def.files.reduce((n, f) => n + f.content.length, 0),
    entry: def.entry ?? null,
    parent: def.parent ?? null,
    publishedAt: def.publishedAt,
  };
}

/**
 * Parse the `module-defs` block, checking each module again on read. A row
 * that no longer checks out is refused by key and left out: a module reaches
 * the store only through a publish that checked it, so either is a store
 * edited by hand or a schema that moved, and neither may take the rest of the
 * config down.
 */
export function parseModuleDefs(raw: unknown): { modules: PublishedModule[]; refused: CampaignRefusal[] } {
  if (raw === undefined) return { modules: [], refused: [] };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { modules: [], refused: [{ key: MODULE_DEFS, reason: `${MODULE_DEFS} must be an object of { "<id>@<hash12>": { id, hash, files, … } }` }] };
  }
  const modules: PublishedModule[] = [];
  const refused: CampaignRefusal[] = [];
  for (const [name, doc] of Object.entries(raw as Record<string, unknown>)) {
    const key = `${MODULE_DEFS_PREFIX}${name}`;
    const checked = checkModuleDef(doc);
    if (!checked.ok) {
      refused.push({ key, reason: checked.reason });
      continue;
    }
    if (checked.ref !== name) {
      refused.push({ key, reason: `holds ${checked.ref}, not ${name}` });
      continue;
    }
    modules.push(summaryOf(checked.def, checked.ref));
  }
  return { modules, refused };
}

/**
 * The seed of module `ref` read straight from the store, checked: what the
 * fleet's roster writes beside a run as `seed.json`. Opened read-only, never
 * creating the file; absent, unreadable and changed are each an answer.
 */
export function readStoredSeed(ref: string, path: string = configDbPath()): SeedLoad & { file?: SeedFile } {
  const parsed = parseSeedRef(ref);
  if (!parsed.ok) return parsed;
  if (!existsSync(path)) return { ok: false, reason: `${ref}: there is no config store at ${path}` };
  let raw: unknown;
  let db: Database | null = null;
  try {
    db = new Database(path, { readonly: true });
    db.exec(`PRAGMA busy_timeout = ${CONFIG_DB_BUSY_TIMEOUT_MS}`);
    const row = db.query("SELECT json FROM config WHERE key = ?").get(`${MODULE_DEFS_PREFIX}${ref}`) as { json: string } | null;
    if (row === null) return { ok: false, reason: `${ref} is not in the config store (${MODULE_DEFS_PREFIX}${ref}) — publish it with bun wb modules publish` };
    raw = JSON.parse(row.json) as unknown;
  } catch (e) {
    return { ok: false, reason: `${ref}: the config store at ${path} could not be read (${e instanceof Error ? e.message : String(e)})` };
  } finally {
    db?.close();
  }
  const checked = checkModuleDef(raw);
  if (!checked.ok) return { ok: false, reason: `${MODULE_DEFS_PREFIX}${ref}: ${checked.reason}` };
  if (checked.ref !== ref) return { ok: false, reason: `${MODULE_DEFS_PREFIX}${ref} holds ${checked.ref}` };
  const file = seedFileOf(checked.def);
  const load = checkSeed(ref, file);
  return load.ok ? { ...load, file } : load;
}

// ------------------------------------------------------------------ suites

/**
 * Where a module stands in its suite. The planner owns the transitions; a
 * module is measured, its squares owed, while it is `screening`, `validating`
 * or `promoted`, and the champion always is.
 */
export const MODULE_STATUSES = ["proposed", "check-failed", "screening", "rejected", "validating", "promoted", "held", "retired"] as const;
export type ModuleStatus = (typeof MODULE_STATUSES)[number];
export const MEASURED_STATUSES: readonly ModuleStatus[] = ["screening", "validating", "promoted"];

export const suiteModuleSchema = z
  .object({
    ref: moduleRef,
    status: z.enum(MODULE_STATUSES),
    reason: z.string().min(1).optional(),
    addedAt: z.number().int().nonnegative(),
    /**
     * The champion its screen was taken against (the research loop's,
     * `infra/module-research-plan.ts`): a candidate whose screen was against
     * a champion since replaced is screened again, once, against the new one.
     */
    against: moduleRef.optional(),
  })
  .strict();
export type SuiteModule = z.infer<typeof suiteModuleSchema>;

/** A `module-suites/<suite>` row. */
export const moduleSuiteRowSchema = z
  .object({
    /** The suite file's version: `runner/module-suites/<suite>@<version>.json`. */
    version: z.number().int().positive(),
    /** Off by default: a suite schedules nothing until the operator turns it on. */
    enabled: z.boolean().default(false),
    /** The subject models, as campaign assignments: a roster name, its runs per square and the arms it sweeps. */
    subjects: z.array(campaignAssignmentSchema).default([]),
    /** The module driven by no model, as an assignment of its own. */
    alone: campaignAssignmentSchema.optional(),
    modules: z.array(suiteModuleSchema).default([]),
    champion: moduleRef.nullable().default(null),
  })
  .strict()
  .superRefine((r, ctx) => {
    const refs = r.modules.map((m) => m.ref);
    if (new Set(refs).size !== refs.length) ctx.addIssue({ code: "custom", path: ["modules"], message: "a module is listed twice" });
    if (r.champion !== null && !refs.includes(r.champion)) ctx.addIssue({ code: "custom", path: ["champion"], message: `the champion ${r.champion} is not one of the suite's modules` });
    const names = [...r.subjects.map((a) => a.model), ...(r.alone !== undefined ? [r.alone.model] : [])];
    if (new Set(names).size !== names.length) ctx.addIssue({ code: "custom", path: ["subjects"], message: "a roster entry is assigned twice" });
  });
export type ModuleSuiteRow = z.infer<typeof moduleSuiteRowSchema>;

/** Why a `module-suites/<name>` row does not read, or null: one check for the reader and the store's write path. */
export function suiteRowProblem(name: string, spec: unknown): string | null {
  if (!SUITE_NAME.test(name)) return `module suite ${name}: the id must match ${SUITE_NAME}`;
  const parsed = moduleSuiteRowSchema.safeParse(spec);
  if (parsed.success) return null;
  return `module suite ${name}: ${issuesOf(parsed.error)} — a row is { version, enabled, subjects [{ model, runsPerCell, arms? }], alone?, modules [{ ref, status, reason?, addedAt }], champion }`;
}

/** The modules a suite row measures, in its order: a measured status, or the champion. */
export function measuredModules(row: Pick<ModuleSuiteRow, "modules" | "champion">): string[] {
  return row.modules.filter((m) => MEASURED_STATUSES.includes(m.status) || m.ref === row.champion).map((m) => m.ref);
}

/**
 * The modules a suite row is screening: measured only on the climb split, by
 * its primary subject (the first of `subjects`), at `SCREEN_RUNS_PER_CELL`
 * runs a square, and by no other subject and not alone. A candidate that
 * holds up there is validated on every square (`validating`).
 */
export function screeningModules(row: Pick<ModuleSuiteRow, "modules" | "champion">): string[] {
  return row.modules.filter((m) => m.status === "screening" && m.ref !== row.champion).map((m) => m.ref);
}

/** A screening square's runs: the first half of the successive halving. */
export const SCREEN_RUNS_PER_CELL = 2;

/**
 * A suite row with each of `changes` applied: a module's status and why,
 * added with `addedAt` = `now` when the row does not list it yet, its
 * `addedAt` kept when it does; and the champion moved when `champion` names
 * one. The raw row's other keys are kept as they are.
 */
export function withModuleStatuses(
  raw: unknown,
  changes: readonly { ref: string; status: ModuleStatus; reason?: string; against?: string }[],
  o: { champion?: string; now: number },
): { ok: true; row: Record<string, unknown> } | { ok: false; reason: string } {
  const parsed = moduleSuiteRowSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: `the row does not read (${issuesOf(parsed.error)})` };
  const modules = parsed.data.modules.map((m) => ({ ...m }));
  for (const c of changes) {
    if (!MODULE_REF.test(c.ref)) return { ok: false, reason: `${c.ref} is not <id>@<hash12>` };
    const at = modules.findIndex((m) => m.ref === c.ref);
    const reason = c.reason !== undefined && c.reason !== "" ? { reason: c.reason } : {};
    // The champion a screen was against: set with a screen's verdict, kept otherwise.
    const against = c.against !== undefined ? { against: c.against } : {};
    if (at >= 0) {
      const { reason: _was, ...rest } = modules[at]!;
      modules[at] = { ...rest, status: c.status, ...reason, ...against };
    } else modules.push({ ref: c.ref, status: c.status, ...reason, addedAt: o.now, ...against });
  }
  if (o.champion !== undefined && !modules.some((m) => m.ref === o.champion)) return { ok: false, reason: `the champion ${o.champion} is not one of the suite's modules` };
  return { ok: true, row: { ...(raw as Record<string, unknown>), modules, ...(o.champion !== undefined ? { champion: o.champion } : {}) } };
}

/** How a suite file is found: the checkout's `runner/module-suites/` by default, a fixture's in a test. */
export type SuiteReader = (ref: string) => { suite: ModuleSuite } | { error: string };

/**
 * Expand the `module-suites` block into campaigns: for each row, one campaign
 * per definition its suite file names, over that suite's cells of it, swept
 * by the row's subjects and the module alone, with the row's measured
 * modules. A row that does not read, names a suite file that is not there,
 * a definition not published, a module the store does not hold, or a
 * definition another campaign already sweeps is refused by key and expands to
 * nothing; the rest of the config loads as if it were not there.
 */
export function expandModuleSuites(
  raw: unknown,
  definitions: readonly PublishedCampaign[],
  modules: readonly PublishedModule[],
  /** Campaign ids a `campaigns` row already sweeps: a suite never takes one over. */
  taken: ReadonlySet<string>,
  readSuite: SuiteReader = readModuleSuite,
): { campaigns: Campaign[]; refused: CampaignRefusal[] } {
  if (raw === undefined) return { campaigns: [], refused: [] };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { campaigns: [], refused: [{ key: MODULE_SUITES, reason: `${MODULE_SUITES} must be an object of { <suite>: { version, enabled, subjects, alone?, modules, champion } }` }] };
  }
  const campaigns: Campaign[] = [];
  const refused: CampaignRefusal[] = [];
  const claimed = new Set(taken);
  for (const [name, spec] of Object.entries(raw as Record<string, unknown>)) {
    const key = `${MODULE_SUITES_PREFIX}${name}`;
    const problem = suiteRowProblem(name, spec);
    if (problem !== null) {
      refused.push({ key, reason: problem });
      continue;
    }
    const row = moduleSuiteRowSchema.parse(spec);
    const ref = suiteRef({ id: name, version: row.version });
    const read = readSuite(ref);
    if ("error" in read) {
      refused.push({ key, reason: `module suite ${ref}: ${read.error}` });
      continue;
    }
    const suite = read.suite;
    const defOf = (r: string): CampaignDefinition | undefined => definitions.find((d) => d.ref === r)?.def;
    const issues = suiteIssues(suite, defOf);
    // Only a module the suite measures must be stored: one the checks refused
    // before it was ever published is listed with its reason and never run.
    const missing = measuredModules(row).filter((r) => !modules.some((m) => m.ref === r));
    const byDef = new Map<string, string[]>();
    for (const s of suite.scenarios) byDef.set(s.definition, [...(byDef.get(s.definition) ?? []), s.cell]);
    const ids = [...byDef.keys()].map((r) => parseCampaignRef(r)!.id);
    const twice = ids.filter((id, i) => ids.indexOf(id) !== i);
    const clash = [...new Set(ids)].filter((id) => claimed.has(id));
    const unassigned = [...byDef.keys()].filter((r) => {
      const def = defOf(r);
      return def !== undefined && !def.arms.some(armTakesModule);
    });
    const measured = measuredModules(row);
    const reasons = [
      ...issues,
      ...(unassigned.length > 0 ? [`${unassigned.join(", ")} ${unassigned.length === 1 ? "has" : "have"} no arm that takes an assigned module (seed: "assigned"), so no stored module would run there`] : []),
      ...(measured.length === 0 ? ["it measures no module: none is screening, validating or promoted, and there is no champion"] : []),
      ...(missing.length > 0 ? [`${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not in the store (${MODULE_DEFS})`] : []),
      ...(twice.length > 0 ? [`names two versions of ${[...new Set(twice)].join(", ")}`] : []),
      ...(clash.length > 0 ? [`${clash.join(", ")} ${clash.length === 1 ? "is" : "are"} already swept by another campaign`] : []),
    ];
    if (reasons.length > 0) {
      refused.push({ key, reason: `module suite ${ref}: ${reasons.join("; ")}` });
      continue;
    }
    const screening = screeningModules(row);
    const primary = row.subjects[0];
    const assignments = [...row.subjects, ...(row.alone !== undefined ? [row.alone] : [])];
    for (const [defRef, cellIds] of byDef) {
      const published = definitions.find((d) => d.ref === defRef)!;
      const def = published.def;
      claimed.add(def.id);
      const climb = suite.scenarios.filter((s) => s.definition === defRef && s.split === "climb").map((s) => s.cell);
      campaigns.push({
        name: def.id,
        version: def.version,
        published,
        versions: definitions.filter((d) => d.def.id === def.id),
        def,
        enabled: row.enabled,
        assignments,
        excludeUnhealthy: true,
        concluded: [],
        cells: def.cells.filter((c) => cellIds.includes(c.id)),
        arms: def.arms,
        resume: def.resume,
        ...(def.maxAttemptsPerCell !== null ? { maxAttemptsPerCell: def.maxAttemptsPerCell } : {}),
        refusedPairs: [],
        modules: measured,
        suite: ref,
        roles: { primary: row.subjects[0]?.model ?? null, hosted: row.subjects[1]?.model ?? null },
        ...(screening.length > 0 && primary !== undefined
          ? { screening: { modules: screening, model: primary.model, cells: climb, runsPerCell: Math.min(SCREEN_RUNS_PER_CELL, primary.runsPerCell) } }
          : {}),
        // A solo staged start's character is staged on an eval-pool account the
        // fleet draws per attempt, as its campaign row would say (`accounts:
        // "evals"`): never placed on the policy's pool, where the stager stages nothing.
        ...(soloStartOf(def) !== null ? { drawsAccounts: true as const } : {}),
      });
    }
  }
  return { campaigns, refused };
}

/**
 * The campaigns a config document schedules, as every reader of it takes
 * them: the `campaigns` rows joined to their published definitions, a row
 * whose modules are not all stored refused, then each module suite's
 * campaigns after them. Nothing here throws; whatever is not used is refused
 * by key. The (assignment, arm) pair refusals are the caller's, against its
 * own reading of the roster (`applyPairRefusals`).
 */
export function parseCampaignConfig(
  doc: { "campaign-defs"?: unknown; campaigns?: unknown; "module-defs"?: unknown; "module-suites"?: unknown },
  readSuite?: SuiteReader,
): { definitions: PublishedCampaign[]; campaigns: Campaign[]; modules: PublishedModule[]; refused: CampaignRefusal[] } {
  const blocks = parseCampaignBlocks(doc["campaign-defs"], doc.campaigns);
  const { modules, refused: moduleRefusals } = parseModuleDefs(doc[MODULE_DEFS]);
  const refused: CampaignRefusal[] = [...blocks.refused, ...moduleRefusals];
  const campaigns: Campaign[] = [];
  for (const c of blocks.campaigns) {
    const missing = c.modules.filter((m) => !modules.some((x) => x.ref === m));
    const takes = c.arms.some(armTakesModule);
    const reason =
      missing.length > 0
        ? `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not in the store (${MODULE_DEFS}) — publish ${missing.length === 1 ? "it" : "them"} with bun wb modules publish`
        : takes && c.modules.length === 0
          ? `an arm takes an assigned module (seed: "assigned"), and the row assigns none — assign one with bun wb modules assign --campaign ${c.name} <ref>`
          : !takes && c.modules.length > 0
            ? `the row assigns modules, and no arm of ${c.name}@${c.version} takes an assigned module (seed: "assigned"), so none would run`
            : null;
    if (reason === null) campaigns.push(c);
    else refused.push({ key: `campaigns/${c.name}`, campaign: c.name, reason: `campaign ${c.name}: ${reason}` });
  }
  const suites = expandModuleSuites(doc[MODULE_SUITES], blocks.definitions, modules, new Set(blocks.campaigns.map((c) => c.name)), readSuite);
  return { definitions: blocks.definitions, campaigns: [...campaigns, ...suites.campaigns], modules, refused: [...refused, ...suites.refused] };
}
