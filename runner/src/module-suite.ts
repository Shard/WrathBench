/**
 * A module suite: the scenarios a seeded workspace's module is scored on,
 * each assigned to a split, with the score spec a run of it is read by
 * (`viewer/module-ladder.ts`).
 *
 * A suite file is `runner/module-suites/<id>@<version>.json`, written once like
 * a campaign definition: a version, once runs are read against it, is never
 * edited, and a change is a new version.
 *
 * A scenario is one (campaign definition, cell): the definition carries the
 * start, the objective, the end and the clock, the cell the race and class.
 * The suite adds what the definition does not say and the model never sees:
 *
 * - `split`: `climb`, the scenarios whose results a module's author may see,
 *   or `heldout`, the ones it never sees; the ladder number is the lift on
 *   these alone;
 * - `family`: what kind of task it is, which the derivation reads where a
 *   figure is over one kind only (the model share is over `directed`);
 * - `score`: the limit `t_end` is measured against, and how a run that did
 *   not meet the end is given partial credit (`progress`);
 * - `bounds` and `needs`: the map and areas the scenario may reach and the
 *   world layers it exercises. Metadata today, read by nothing that scores;
 *   they are the slice of the world a scenario needs, stated per scenario.
 *
 * Import-light (zod and the campaign definition's names) so the viewer, the
 * fleet and the inspect commands can all read it.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { CAMPAIGN_NAME, campaignRef, issuesOf, parseCampaignRef, type CampaignDefinition } from "./campaign-def";

/** Where the checked-in suites are. */
export const MODULE_SUITES_DIR = join(import.meta.dir, "..", "module-suites");

export const SUITE_SPLITS = ["climb", "heldout"] as const;
export type SuiteSplit = (typeof SUITE_SPLITS)[number];

/**
 * The kinds of scenario: a fresh-start climb, a directed task on a staged
 * start (a quest, a trainer, a flight, a walk), an elite kill, and an
 * experience grind.
 */
export const SCENARIO_FAMILIES = ["climb", "directed", "elite", "grind"] as const;
export type ScenarioFamily = (typeof SCENARIO_FAMILIES)[number];

/**
 * The session record's `events` kinds a checkpoint may name
 * (wrath-mcp/docs/SESSION-FORMAT.md, "events"). With an `id`, the row's `id`
 * (`quest`, `spell`) or its `to` (`zone`, `area`, `level`) must equal it; a
 * `taxi` or `taxi_landed` row has neither and is matched by its kind.
 */
export const CHECKPOINT_EVENTS = ["quest", "spell", "zone", "area", "level", "taxi", "taxi_landed"] as const;
export type CheckpointEvent = (typeof CHECKPOINT_EVENTS)[number];

const nameSchema = z.string().min(1).max(64).regex(CAMPAIGN_NAME);
const id = z.number().int().nonnegative();

const checkpointSchema = z
  .object({
    event: z.enum(CHECKPOINT_EVENTS),
    id: id.optional(),
    /** The share of progress meeting it is worth; a scenario's shares sum to at most 1. */
    progress: z.number().positive().max(1),
  })
  .strict();
export type Checkpoint = z.infer<typeof checkpointSchema>;

/**
 * How a run that did not meet the definition's end earns partial credit:
 *
 * - `level`: the fractional level gained from `from` toward `to`, the share of
 *   the way there (a climb's levels, a grind's experience to the next level);
 * - `checkpoints`: the shares of the ones its record shows met;
 * - `none`: nothing: a run passes or scores 0.
 */
const progressSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("level"),
      from: z.number().int().min(1).max(80),
      to: z.number().int().min(2).max(80),
    })
    .strict()
    .refine((p) => p.to > p.from, { message: "to must be above from" }),
  z
    .object({
      kind: z.literal("checkpoints"),
      checkpoints: z.array(checkpointSchema).min(1),
    })
    .strict()
    .refine((p) => p.checkpoints.reduce((a, c) => a + c.progress, 0) <= 1 + 1e-9, { message: "the checkpoints' progress sums to more than 1" }),
  z.object({ kind: z.literal("none") }).strict(),
]);
export type ScoreProgress = z.infer<typeof progressSchema>;

const scoreSchema = z
  .object({
    /** What `t_end` is a share of: the definition's clock, stated again so a suite version pins it. */
    limitMs: z.number().int().positive(),
    progress: progressSchema,
  })
  .strict();
export type ScenarioScore = z.infer<typeof scoreSchema>;

const scenarioSchema = z
  .object({
    /** The scenario's name, unique in the suite. */
    id: nameSchema,
    /** The campaign definition, `<id>@<version>`. */
    definition: z.string().refine((s) => parseCampaignRef(s) !== null, { message: "not <id>@<version>" }),
    /** One of the definition's cells. */
    cell: nameSchema,
    split: z.enum(SUITE_SPLITS),
    family: z.enum(SCENARIO_FAMILIES),
    score: scoreSchema,
    /** The map and the area ids (zones included) the scenario may reach. Metadata. */
    bounds: z.object({ map: id, areas: z.array(id).min(1) }).strict(),
    /** The world layers it exercises (`combat`, `questing`, `taxi`, …). Metadata. */
    needs: z.array(z.string().regex(/^[a-z][a-z0-9-]*$/)).min(1),
    note: z.string().min(1).optional(),
  })
  .strict();
export type SuiteScenario = z.infer<typeof scenarioSchema>;

export const moduleSuiteSchema = z
  .object({
    id: nameSchema,
    /** 1, 2, …; a version runs were read against is never edited. */
    version: z.number().int().positive(),
    note: z.string().min(1),
    scenarios: z.array(scenarioSchema).min(1),
  })
  .strict()
  .superRefine((s, ctx) => {
    const ids = new Set<string>();
    const pairs = new Set<string>();
    s.scenarios.forEach((x, i) => {
      if (ids.has(x.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["scenarios", i, "id"], message: `scenario ${x.id} is listed twice` });
      ids.add(x.id);
      const pair = `${x.definition}\u0000${x.cell}`;
      if (pairs.has(pair)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["scenarios", i, "cell"], message: `${x.definition} cell ${x.cell} is already a scenario` });
      pairs.add(pair);
    });
  });
export type ModuleSuite = z.infer<typeof moduleSuiteSchema>;

/** `ml@1`. */
export function suiteRef(s: { id: string; version: number }): string {
  return `${s.id}@${s.version}`;
}

/** Parse `id@version`; null for anything else, a bare id included. */
export function parseSuiteRef(s: string): { id: string; version: number } | null {
  return parseCampaignRef(s);
}

/** A suite from untrusted JSON: the suite, or one line per issue. */
export function parseModuleSuite(raw: unknown): { suite: ModuleSuite } | { error: string } {
  const parsed = moduleSuiteSchema.safeParse(raw);
  return parsed.success ? { suite: parsed.data } : { error: issuesOf(parsed.error) };
}

/** A checked-in suite by ref, read from `dir` (the checkout's `runner/module-suites/` by default). */
export function readModuleSuite(ref: string, dir: string = MODULE_SUITES_DIR): { suite: ModuleSuite } | { error: string } {
  const parsed = parseSuiteRef(ref);
  if (parsed === null) return { error: `not one <id>@<version>: ${ref}` };
  const path = join(dir, `${suiteRef(parsed)}.json`);
  if (!existsSync(path)) return { error: `there is no module suite ${suiteRef(parsed)} (${path})` };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    return { error: `${suiteRef(parsed)} does not parse (${(e as Error).message})` };
  }
  const r = parseModuleSuite(raw);
  if ("error" in r) return { error: `${suiteRef(parsed)} is no module suite: ${r.error}` };
  if (r.suite.id !== parsed.id || r.suite.version !== parsed.version) return { error: `${path} holds ${suiteRef(r.suite)}` };
  return r;
}

/**
 * What a suite says that its definitions contradict: a definition it names
 * that is not there, a cell the definition does not have, or a limit that is
 * not the definition's clock. Empty when they agree.
 */
export function suiteIssues(suite: ModuleSuite, definitionOf: (ref: string) => CampaignDefinition | undefined): string[] {
  const out: string[] = [];
  for (const s of suite.scenarios) {
    const def = definitionOf(s.definition);
    if (def === undefined) {
      out.push(`${s.id}: no definition ${s.definition}`);
      continue;
    }
    if (campaignRef(def) !== s.definition) out.push(`${s.id}: ${s.definition} resolved to ${campaignRef(def)}`);
    if (!def.cells.some((c) => c.id === s.cell)) out.push(`${s.id}: ${s.definition} has no cell ${s.cell}`);
    if (def.budget.episodeMs !== s.score.limitMs) out.push(`${s.id}: limit ${s.score.limitMs} ms is not ${s.definition}'s clock of ${def.budget.episodeMs} ms`);
  }
  return out;
}
