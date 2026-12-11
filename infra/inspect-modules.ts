#!/usr/bin/env bun
/**
 * `bun wb inspect modules`: a module suite read off its recorded runs, as the
 * module ladder's derivation scores it (`viewer/module-ladder.ts`): per module,
 * the ladder number and the climb lift per subject against the unseeded
 * control, the module alone and the model share; per scenario, each arm's
 * mean score with n and each module's lift with its standard error.
 *
 *   bun infra/inspect-modules.ts [--suite <id>@<version>] [--module <id>@<hash12>]
 *                                [--runs] [--json] [--files] [--runs-dir DIR]
 *
 * Which runs a scenario holds, and whether each counts, is `inspect
 * campaign`'s reading and nothing re-derived here: each of the suite's
 * definitions' runs off disk (`campaignRuns`), its cell, and the tally's
 * `counted`; whether it met the end, the active minutes to it and its end
 * level are `runFigures` and `reachedOf`. A run's arm is what it carries: no
 * seed is the control, a seed is the module, and the module driver is the
 * module alone. Its image is the digest its launcher recorded (`image.json`),
 * else the reference it was launched with; its staging hash is its start's.
 *
 * Read-only and bounded as `inspect campaign` is: a live run is never read
 * past its fact, and an ended counted run's trajectory is streamed once (or
 * read from the store) into numbers.
 *
 * The promotion rule (`promotion`) is not read here: it needs the parent, the
 * subjects' roles and the candidate's manifest, which no run carries.
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { RunFact } from "../runner/src/run-fact";
import { campaignRef, parseCampaignRef, type CampaignDefinition } from "../runner/src/campaign-def";
import { driverEntry } from "../runner/src/drivers";
import { endConditionsOf, levelTargetOf } from "../runner/src/end-conditions";
import { MODULE_SUITES_DIR, readModuleSuite, suiteIssues, suiteRef, type ModuleSuite, type SuiteScenario } from "../runner/src/module-suite";
import { BOOTSTRAP_REPLICATES, BOOTSTRAP_SEED, MODULE_SCORE_VERSION, ladderRows, liftOf, moduleTable, shortImage, type ArmCell, type EventRef, type LadderRow, type ModuleRun, type ModuleTable, type Pooled } from "../viewer/module-ladder";
import { campaignRuns, configDocOf, DEFINITIONS_DIR, otherStartOf, reachedOf, readDefinition, runFigures, storeOf, type CampaignDeps, type ReadContext } from "./inspect-campaign";
import { catalogueAt, readMeta, sessionsOf, StoreError, streamRows, type Ctx, type Out } from "./inspect-run";
import { readImageRecord } from "./run-pod";

const ALL = { since: null, until: null };

function obj(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

/** What the CLI is handed besides its arguments, for the tests: `inspect campaign`'s, and where the suites are. */
export interface ModulesDeps extends CampaignDeps {
  suitesDir?: string;
}

/** Runs of the suite's definitions that are in no scenario's figures, by why. */
export interface Unscored {
  /** Live, paused or ownerless: in flight. */
  inFlight: number;
  /** Ended and not counted by the tally (a failed launch, an adapter error), by verdict. */
  uncounted: Record<string, number>;
  /** A cell the suite does not list. */
  otherCells: number;
}

/** The arm a run is by what it carries: the module driver (`moduleAlone` in the registry) is the module alone, any other seeded run is seeded, none the control. */
export function armOf(driver: string | null, seed: { id: string; hash: string } | null): { arm: ModuleRun["arm"]; module: string | null } {
  if (seed === null) return { arm: "control", module: null };
  const module = `${seed.id}@${seed.hash.slice(0, 12)}`;
  return { arm: driverEntry(driver)?.moduleAlone === true ? "alone" : "seeded", module };
}

/**
 * A run's image as one key: the digest its launcher recorded, else the digest
 * its launch reference pins, else that reference, else `unknown`; so a run with
 * a record and one without, on one pinned image, are one image.
 */
export function imageOf(recorded: string | null, launched: string | null): string {
  return recorded ?? (launched === null ? null : /sha256:[0-9a-f]{64}/.exec(launched)?.[0]) ?? launched ?? "unknown";
}

/** The suite's counted runs as the derivation takes them, and what was left out. */
export async function suiteRuns(
  suite: ModuleSuite,
  defs: ReadonlyMap<string, CampaignDefinition>,
  rcOf: (def: CampaignDefinition) => ReadContext,
  runsDir: string,
  now: number,
): Promise<{ runs: ModuleRun[]; unscored: Unscored; onDisk: number; sources: Map<string, number> }> {
  const runs: ModuleRun[] = [];
  const unscored: Unscored = { inFlight: 0, uncounted: {}, otherCells: 0 };
  const sources = new Map<string, number>();
  let onDisk = 0;
  for (const [ref, def] of defs) {
    const scenarios = new Map(suite.scenarios.filter((s) => s.definition === ref).map((s) => [s.cell, s]));
    const rc = rcOf(def);
    for (const f of campaignRuns(runsDir, def.id, def.version, now)) {
      onDisk++;
      const scenario = f.entry.cell === null ? undefined : scenarios.get(f.entry.cell);
      if (scenario === undefined) {
        unscored.otherCells++;
        continue;
      }
      if (f.fact === null || f.entry.probe.live) {
        unscored.inFlight++;
        continue;
      }
      if (!f.entry.probe.counted) {
        unscored.uncounted[f.entry.verdict] = (unscored.uncounted[f.entry.verdict] ?? 0) + 1;
        continue;
      }
      const config = obj(readMeta(f.dir)?.["config"]);
      const seed = obj(config["seed"]);
      const { arm, module } = armOf(f.fact.driver ?? str(config["driver"]), typeof seed["id"] === "string" && typeof seed["hash"] === "string" ? { id: seed["id"], hash: seed["hash"] } : null);
      const figures = await runFigures(rc, f.entry.runId, f.dir, f.fact);
      const kind = figures.source.startsWith("the files") ? "the files" : figures.source.split(" ")[0]!;
      sources.set(kind, (sources.get(kind) ?? 0) + 1);
      const passed = reachedOf(f.fact, rc.levelTarget);
      const fractions = figures.characters.map((c) => c.fraction).filter((x): x is number => x !== null);
      runs.push({
        runId: f.entry.runId,
        scenario: scenario.id,
        arm,
        module,
        subject: f.entry.ref ?? f.entry.model ?? "?",
        image: imageOf(readImageRecord(f.dir)?.digest ?? null, str(config["image"])),
        staging: str(obj(config["start"])["stagingHash"]),
        passed,
        endMs: passed && figures.minutesToEnd !== null ? figures.minutesToEnd * 60_000 : null,
        fraction: fractions.length === 0 ? null : Math.max(...fractions),
        ...(scenario.score.progress.kind === "checkpoints" ? { events: checkpointEvents(f.dir, scenario) } : {}),
        ...(otherStartOf(def, f) !== undefined ? { otherStart: true } : {}),
      });
    }
  }
  return { runs, unscored, onDisk, sources };
}

/** A suite read whole, as the command reads it: the suite, its definitions, the runs found and the table over the counted ones. */
export interface SuiteReading {
  suite: ModuleSuite;
  table: ModuleTable;
  /** Each definition and where it was read from, as the command's `source` line prints them. */
  definitions: string[];
  /** Runs of the suite's definitions in no figure, by why. */
  unscored: Unscored;
  /** Runs of its definitions on disk, counted or not. */
  onDisk: number;
  /** Counted runs scored, by where their figures were read. */
  sources: Record<string, number>;
  /** Why no derived store answered, when none did; "" when one did. */
  noStore: string;
}

/** Why a suite could not be read, and the command's exit code for it: 2 for a store it was told to use and cannot, else 1. */
export interface SuiteReadError {
  error: string;
  exit?: 1 | 2;
}

/**
 * A suite's table over its counted runs, read as the command reads it: its
 * definitions from the config store (else the checkout), the runs off disk,
 * the figures from the derived store where one answers. For the research
 * loop (`module-research.ts`) and the viewer's module ladder
 * (`viewer/api-modules.ts`), which read the same table the command prints.
 */
export async function readSuiteTable(
  ref: string,
  o: { runsDir: string; env: Readonly<Record<string, string | undefined>>; now: number; deps?: ModulesDeps; files?: boolean },
): Promise<SuiteReading | SuiteReadError> {
  const deps = o.deps ?? {};
  const read = readModuleSuite(ref, deps.suitesDir ?? MODULE_SUITES_DIR);
  if ("error" in read) return { error: read.error, exit: 1 };
  const suite = read.suite;
  const { doc, docWhy } = configDocOf(o.env, deps);
  const defs = new Map<string, CampaignDefinition>();
  const definitions: string[] = [];
  for (const d of [...new Set(suite.scenarios.map((s) => s.definition))]) {
    const p = parseCampaignRef(d)!;
    const r = readDefinition(p.id, p.version, doc, docWhy, deps.definitionsDir ?? DEFINITIONS_DIR);
    if ("error" in r) return { error: `${suiteRef(suite)}: ${r.error}`, exit: 1 };
    defs.set(d, r.pub.def);
    definitions.push(`${campaignRef(r.pub.def)} from ${r.line}`);
  }
  const issues = suiteIssues(suite, (d) => defs.get(d));
  if (issues.length > 0) return { error: `${suiteRef(suite)} disagrees with its definitions: ${issues.join("; ")}`, exit: 1 };
  const chosen = storeOf(o.files === true, o.env, deps);
  if ("error" in chosen) return { error: chosen.error, exit: 2 };
  const ctx: Ctx = { runsDir: o.runsDir, now: o.now, width: 200, store: chosen.store, noStore: chosen.noStore };
  const catalogue = catalogueAt(null).cat;
  const rcOf = (def: CampaignDefinition): ReadContext => ({ ctx, levelTarget: levelTargetOf(endConditionsOf(def)), withinMs: 0, catalogue });
  try {
    const found = await suiteRuns(suite, defs, rcOf, o.runsDir, o.now);
    return {
      suite,
      table: moduleTable(suite, found.runs),
      definitions,
      unscored: found.unscored,
      onDisk: found.onDisk,
      sources: Object.fromEntries(found.sources),
      noStore: chosen.store === null ? chosen.noStore : "",
    };
  } catch (e) {
    if (e instanceof StoreError) return { error: `ClickHouse failed mid-read (${e.message}); --files reads the files`, exit: 1 };
    return { error: e instanceof Error ? e.message : String(e), exit: 1 };
  }
}

/**
 * The command's `--json` body: the suite, how it was read, the ladder rows
 * and every scenario's cells with each module's lift against control; run
 * ids only when `runs` asks. One builder for the command and the viewer's
 * module ladder (`viewer/api-modules.ts`), so the two cannot disagree.
 */
export function modulesJson(r: SuiteReading, o: { module: string | null; runs: boolean }) {
  const { table } = r;
  const strip = (c: ArmCell): ArmCell | Omit<ArmCell, "runIds"> => (o.runs ? c : (({ runIds: _r, ...rest }) => rest)(c));
  return {
    suite: suiteRef(r.suite),
    scoreVersion: MODULE_SCORE_VERSION,
    bootstrap: { replicates: BOOTSTRAP_REPLICATES, seed: BOOTSTRAP_SEED },
    definitions: r.definitions,
    unscored: r.unscored,
    subjects: table.subjects,
    ladder: ladderRows(table).filter((x) => o.module === null || x.module === o.module),
    scenarios: table.scenarios.map((t) => ({
      id: t.scenario.id,
      definition: t.scenario.definition,
      cell: t.scenario.cell,
      split: t.scenario.split,
      family: t.scenario.family,
      control: Object.fromEntries(Object.entries(t.control).map(([k, c]) => [k, strip(c)])),
      modules: Object.fromEntries(
        Object.entries(t.modules)
          .filter(([m]) => o.module === null || m === o.module)
          .map(([m, bySubject]) => [m, Object.fromEntries(Object.entries(bySubject).map(([s, c]) => [s, { ...strip(c), vsControl: liftOf(c, t.control[s]) }]))]),
      ),
      alone: Object.fromEntries(Object.entries(t.alone).filter(([m]) => o.module === null || m === o.module).map(([m, c]) => [m, strip(c)])),
    })),
  };
}

export type ModulesJson = ReturnType<typeof modulesJson>;

/**
 * Runs' cost at list, summed, as `inspect run` and `inspect campaign` read
 * each (`runFigures`' `cost`): a subscription endpoint's tokens priced at
 * list (as-if-metered), the Claude CLI's own total, else the provider's
 * charge. A run whose directory is gone counts nothing. For the research
 * loop's hosted spend cap.
 */
export async function costAtListOf(
  runs: readonly RunFact[],
  o: { runsDir: string; env: Readonly<Record<string, string | undefined>>; now: number; deps?: ModulesDeps },
): Promise<number> {
  const chosen = storeOf(false, o.env, o.deps ?? {});
  if ("error" in chosen) throw new Error(chosen.error);
  const ctx: Ctx = { runsDir: o.runsDir, now: o.now, width: 200, store: chosen.store, noStore: chosen.noStore };
  const rc: ReadContext = { ctx, levelTarget: null, withinMs: 0, catalogue: catalogueAt(null).cat };
  let usd = 0;
  for (const f of runs) {
    const dir = [join(o.runsDir, f.runId), join(o.runsDir, "archive", f.runId)].find((d) => existsSync(join(d, "meta.json")));
    if (dir === undefined) continue;
    usd += (await runFigures(rc, f.runId, dir, f)).cost.usd ?? 0;
  }
  return usd;
}

/** The `events` rows a scenario's checkpoints may name, off every character's record. */
function checkpointEvents(dir: string, scenario: SuiteScenario): EventRef[] {
  const p = scenario.score.progress;
  if (p.kind !== "checkpoints") return [];
  const kinds = new Set<string>(p.checkpoints.map((c) => c.event));
  const out: EventRef[] = [];
  for (const ref of sessionsOf(dir)) {
    for (const r of streamRows(ref.session, "events", ALL, (x) => kinds.has(x.kind))) {
      const id = r.row["id"];
      const to = r.row["to"];
      out.push({ kind: r.kind, ...(typeof id === "number" ? { id } : {}), ...(typeof to === "number" ? { to } : {}) });
    }
  }
  return out;
}

// ------------------------------------------------------------------ printing

function num(n: number | null, digits = 3): string {
  return n === null ? "–" : n.toFixed(digits);
}

function signed(n: number): string {
  return `${n >= 0 ? "+" : ""}${n.toFixed(3)}`;
}

/** A pooled figure in words: its estimate and error over how many scenarios, or why there is none. */
function pooledText(f: Pooled, none: string, subject?: string): string {
  const refused = new Set(f.excluded.filter((x) => x.refused).map((x) => x.scenario)).size;
  const tail = refused > 0 ? ` · ${refused} scenario(s) refused (two images or staging hashes)` : "";
  if (f.estimate === null) return `– (${none})${tail}`;
  const k = subject !== undefined ? (f.scenarios[subject]?.length ?? 0) : Math.max(0, ...Object.values(f.scenarios).map((x) => x.length));
  return `${signed(f.estimate)}${f.se === null ? ", SE undefined" : ` ± ${f.se.toFixed(3)} SE`} over ${k} scenario(s)${tail}`;
}

function cellText(c: ArmCell | undefined): string {
  if (c === undefined) return "no run";
  return `${num(c.mean)}${c.sd === null ? "" : ` sd ${num(c.sd)}`} · ${c.passed}/${c.n} passed${c.otherStart > 0 ? ` · ${c.otherStart} not the pinned start` : ""}`;
}

export function formatModules(table: ModuleTable, rows: readonly LadderRow[], o: { module: string | null; runs: boolean }, out: Out): void {
  const counts = { climb: 0, heldout: 0 };
  for (const t of table.scenarios) counts[t.scenario.split]++;
  if (rows.length === 0) out("modules   none: no counted run of the suite carried a seed");
  for (const r of rows) {
    if (o.module !== null && r.module !== o.module) continue;
    out("");
    out(`module ${r.module}`);
    out(`  ${"ladder".padEnd(9)} L ${pooledText(r.ladder, counts.heldout === 0 ? "the suite has no held-out scenario" : "no held-out scenario with both a module and a control run")}`);
    for (const s of table.subjects) out(`  ${"climb".padEnd(9)} ${s} ${pooledText(r.climb[s]!, "no climb scenario with both a module and a control run", s)}`);
    out(`  ${"alone".padEnd(9)} ${r.alone.estimate === null ? "– (no run of the module alone)" : `mean ${num(r.alone.estimate)}${r.alone.se === null ? ", SE undefined" : ` ± ${r.alone.se.toFixed(3)} SE`} over ${r.alone.scenarios[""]?.length ?? 0} scenario(s), n ${r.aloneN}`}`);
    for (const s of table.subjects) out(`  ${"share".padEnd(9)} ${s} ${pooledText(r.share[s]!, table.scenarios.some((t) => t.scenario.family === "directed") ? "no directed scenario with both a module and an alone run" : "the suite has no directed scenario", s)}`);
    out(`  ${"runs".padEnd(9)} ${table.subjects.map((s) => `${s} ${r.n[s] ?? 0}`).join(" · ")} · alone ${r.aloneN} (counted)`);
  }
  out("");
  for (const t of table.scenarios) {
    const s = t.scenario;
    out(`${s.id} (${s.definition} ${s.cell}) · ${s.split} · ${s.family}`);
    for (const subject of table.subjects) out(`  ${"control".padEnd(9)} ${subject} ${cellText(t.control[subject])}${o.runs && t.control[subject] !== undefined ? ` · ${t.control[subject]!.runIds.join(" ")}` : ""}`);
    for (const m of table.modules) {
      if (o.module !== null && m !== o.module) continue;
      for (const subject of table.subjects) {
        const c = t.modules[m]?.[subject];
        if (c === undefined) continue;
        const l = liftOf(c, t.control[subject]);
        const lift = l.refused !== null ? ` · vs control refused: ${l.refused}` : l.delta === null ? "" : ` · Δ ${signed(l.delta)}${l.se === null ? ", SE undefined" : ` ± ${l.se.toFixed(3)} SE`} (n ${l.n} vs ${l.baselineN})`;
        out(`  ${m.padEnd(9)} ${subject} ${cellText(c)}${lift}${o.runs ? ` · ${c.runIds.join(" ")}` : ""}`);
      }
      const a = t.alone[m];
      if (a !== undefined) out(`  ${`alone:${m}`} ${cellText(a)}${o.runs ? ` · ${a.runIds.join(" ")}` : ""}`);
    }
    const images = [...new Set([...Object.values(t.control), ...Object.values(t.alone), ...Object.values(t.modules).flatMap((x) => Object.values(x))].flatMap((c) => c.images))].sort();
    if (images.length > 0) out(`  ${"image".padEnd(9)} ${images.map(shortImage).join(", ")}`);
  }
}

// ------------------------------------------------------------------ the CLI

const USAGE = `usage: bun wb inspect modules [--suite <id>@<version>] [--module <id>@<hash12>] [--runs] [--json] [--files] [--runs-dir DIR]
  a module suite off its recorded runs, scored as the module ladder scores them (score v${MODULE_SCORE_VERSION}): per module, the ladder number
  (held-out lift against control), climb lift per subject, the module alone and the model share, each with its bootstrap SE;
  per scenario, each arm's mean score, passes and n, and each module's lift against control with Welch's SE. A comparison
  across two images or staging hashes is refused with the reason. --suite defaults to the one checked-in suite.`;

const VALUED = new Set(["--suite", "--module", "--runs-dir"]);
const BARE = new Set(["--runs", "--json", "--files"]);

export async function main(argv: readonly string[], env: Readonly<Record<string, string | undefined>>, out: Out, err: Out, now = Date.now(), deps: ModulesDeps = {}): Promise<number> {
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-h" || a === "--help") {
      out(USAGE);
      return 0;
    }
    if (VALUED.has(a)) {
      const v = argv[++i];
      if (v === undefined) {
        err(`${a} needs a value\n${USAGE}`);
        return 2;
      }
      flags.set(a, v);
    } else if (BARE.has(a)) flags.set(a, true);
    else {
      err(`${a.startsWith("--") ? `unknown flag ${a}` : `no positional argument is taken: ${a}`}\n${USAGE}`);
      return 2;
    }
  }
  const suitesDir = deps.suitesDir ?? MODULE_SUITES_DIR;
  let ref = flags.get("--suite") as string | undefined;
  if (ref === undefined) {
    let names: string[] = [];
    try {
      names = readdirSync(suitesDir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -".json".length)).sort();
    } catch {}
    if (names.length !== 1) {
      err(names.length === 0 ? `there is no module suite in ${suitesDir}` : `--suite names one of ${names.join(", ")}`);
      return 2;
    }
    ref = names[0]!;
  }
  const read = readModuleSuite(ref, suitesDir);
  if ("error" in read) {
    err(read.error);
    return 1;
  }
  const suite = read.suite;
  const module = (flags.get("--module") as string | undefined) ?? null;
  if (module !== null && !/^[a-z0-9][a-z0-9-]{0,47}@[0-9a-f]{12}$/.test(module)) {
    err(`--module takes <id>@<hash12>, got ${module}`);
    return 2;
  }
  const runsDir = (flags.get("--runs-dir") as string | undefined) ?? env["WRATHBENCH_RUNS_DIR"] ?? "data/runs";

  // The definitions, the runs and the table, read once as every reader of a suite reads them (`readSuiteTable`).
  const r = await readSuiteTable(ref, { runsDir, env, now, deps, files: flags.has("--files") });
  if ("error" in r) {
    err(r.error);
    return r.exit ?? 1;
  }
  const table = r.table;
  const rows = ladderRows(table);
  if (module !== null && !table.modules.includes(module)) {
    err(`--module ${module}: no counted run of ${suiteRef(suite)} carried it${table.modules.length > 0 ? `; the modules are ${table.modules.join(", ")}` : ""}`);
    return 1;
  }
  if (flags.has("--json")) {
    out(JSON.stringify(modulesJson(r, { module, runs: flags.has("--runs") })));
    return 0;
  }
  const split = { climb: suite.scenarios.filter((s) => s.split === "climb").length, heldout: suite.scenarios.filter((s) => s.split === "heldout").length };
  out(`suite     ${suiteRef(suite)}: ${suite.scenarios.length} scenario(s), ${split.climb} climb, ${split.heldout} held-out · score v${MODULE_SCORE_VERSION} · bootstrap ${BOOTSTRAP_REPLICATES} replicates, seed 0x${BOOTSTRAP_SEED.toString(16)}`);
  for (const [i, l] of r.definitions.entries()) out(`${i === 0 ? "source    definitions: " : "                       "}${l}`);
  const u = r.unscored;
  const scored = Object.values(r.sources).reduce((a, n) => a + n, 0);
  const readFrom = Object.entries(r.sources).map(([k, n]) => `${k} (${n})`).join(", ");
  const uncounted = Object.entries(u.uncounted).map(([k, n]) => `${k} ${n}`).join(", ");
  out(
    `          runs: ${r.onDisk} of its definitions on disk; ${scored} counted and scored, read from ${readFrom === "" ? "nothing" : readFrom}${r.noStore !== "" ? ` (${r.noStore})` : ""}${u.inFlight > 0 ? ` · ${u.inFlight} in flight` : ""}${uncounted === "" ? "" : ` · not counted: ${uncounted}`}${u.otherCells > 0 ? ` · ${u.otherCells} in a cell the suite does not list` : ""}`,
  );
  out(`subjects  ${table.subjects.length === 0 ? "none: no counted model run" : table.subjects.join(", ")}`);
  out(`arms      control: no seed · seeded: a seed, a model driving · alone:<module>: the module driver, no model, one per scenario for every subject`);
  formatModules(table, rows, { module, runs: flags.has("--runs") }, out);
  out("");
  out(`promotion not read here: it needs the parent, which subject is primary and the candidate's manifest (its checks and size), which no run carries`);
  return 0;
}

if (import.meta.main) {
  process.exit(await main(Bun.argv.slice(2), process.env, (l) => console.log(l), (l) => console.error(l)));
}

