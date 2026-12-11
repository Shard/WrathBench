#!/usr/bin/env bun
/**
 * `bun wb modules`: modules into the config store, onto a suite or a
 * campaign, read back, and out to a directory (`module-store.ts`).
 *
 *   publish <dir>      a module directory (`module.json` and `files/`) into
 *                      `module-defs`, checked here: its files hash to the
 *                      manifest's hash when it names one, and are a seed's
 *                      shape. `--k8s` pipes the checked row into the runner
 *                      Deployment's store, as a campaign publish does.
 *   assign <suite> <ref> [--status S] [--champion]
 *                      a module onto a suite row (`module-suites/<suite>`),
 *                      or its status there; `--champion` makes it the
 *                      suite's champion. `--campaign <id>` assigns it to a
 *                      campaign row's `modules` instead.
 *   status [<suite>]   every module in the store by its ref, every suite row
 *                      and what it expands to, and what the reader refused.
 *                      Never a module's files.
 *   export <dir> [<ref>…]
 *                      modules out of the store into `<dir>/<id>/<hash12>/`,
 *                      the layout `publish` reads; with no ref, every module
 *                      a suite has promoted or made its champion. `--k8s`
 *                      reads them from the runner Deployment's store.
 *
 * A module's files leave the store only through `export`, onto the
 * operator's own disk, and as a run's `seed.json`; `status` prints refs.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { configDbPath } from "./config-read";
import { ConfigStore, ConfigRejected, type PutOptions } from "./config-store";
import {
  checkModuleDef,
  measuredModules,
  MODULE_DEFS,
  MODULE_DEFS_PREFIX,
  MODULE_STATUSES,
  MODULE_SUITES,
  MODULE_SUITES_PREFIX,
  moduleRefOf,
  moduleSuiteRowSchema,
  withModuleStatuses,
  parseCampaignConfig,
  type ModuleDef,
  type ModuleStatus,
  type SuiteReader,
} from "./module-store";
import { seedHash } from "./seed";
import { parsePolicyBlock, type SchedulingPolicy } from "./models";
import { MODULE_LADDER_DIR, readProposals, researchStatusLines } from "../../infra/module-research-plan";
import { campaignSquares, type CampaignSquare } from "./campaigns";

/** A module refused before anything is written. The message is the operator's whole notice. */
export class ModuleRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModuleRefused";
  }
}

/** Every file under `dir`, as `/`-separated relative paths, sorted. */
function filesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p).split(sep).join("/"));
    }
  };
  walk(dir);
  return out;
}

/**
 * The `module-defs` row a module directory makes: its manifest's id, entry,
 * memory and metadata, its files, and the hash they give. A manifest that
 * names a hash must name theirs; the row is checked as a launch checks a
 * seed before it is returned.
 */
export function moduleOfDir(dir: string, now = Date.now()): ModuleDef {
  const manifestPath = join(dir, "module.json");
  const filesDir = join(dir, "files");
  if (!existsSync(manifestPath) || !existsSync(filesDir)) throw new ModuleRefused(`${dir} is not a module directory: it needs module.json and files/`);
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
  } catch (err) {
    throw new ModuleRefused(`${manifestPath} does not read (${err instanceof Error ? err.message : String(err)})`);
  }
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) throw new ModuleRefused(`${manifestPath} is not an object`);
  const files = filesUnder(filesDir).map((path) => ({ path, content: readFileSync(join(filesDir, path), "utf8").replace(/\r\n?/g, "\n") }));
  const memory = (manifest["memory"] ?? null) as Record<string, unknown> | null;
  const hash = seedHash(files, memory);
  if (manifest["hash"] !== undefined && manifest["hash"] !== hash) {
    throw new ModuleRefused(`${dir}: its files hash to ${hash}, not the ${String(manifest["hash"])} its manifest names — the files changed after it was named`);
  }
  const pick = (k: string): Record<string, unknown> => (manifest[k] !== undefined && manifest[k] !== null ? { [k]: manifest[k] } : {});
  const doc = {
    id: manifest["id"],
    hash,
    files,
    ...(memory !== null ? { memory } : {}),
    ...pick("entry"),
    ...(manifest["parent"] !== undefined ? { parent: manifest["parent"] } : {}),
    ...pick("routines"),
    ...pick("provenance"),
    ...pick("checks"),
    publishedAt: now,
  };
  const checked = checkModuleDef(doc);
  if (!checked.ok) throw new ModuleRefused(`${dir}: ${checked.reason}`);
  return checked.def;
}

/** Write a module out as `<dir>/<id>/<hash12>/`: `module.json` (everything but the files) and `files/`. */
export function writeModuleDir(dir: string, m: ModuleDef): string {
  const root = join(dir, m.id, m.hash.slice(0, 12));
  const { files, ...manifest } = m;
  for (const f of files) {
    const p = join(root, "files", ...f.path.split("/"));
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, f.content);
  }
  writeFileSync(join(root, "module.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return root;
}

/** A suite row with `ref` added (or its status changed), and made champion when asked. */
export function assignToSuite(row: unknown, suite: string, ref: string, o: { status?: ModuleStatus; reason?: string; champion?: boolean; now?: number }): unknown {
  if (row === undefined) throw new ModuleRefused(`there is no ${MODULE_SUITES_PREFIX}${suite} row — set it first with bun wb config set ${MODULE_SUITES_PREFIX}${suite} '{"version":…,"subjects":[…]}'`);
  const parsed = moduleSuiteRowSchema.safeParse(row);
  if (!parsed.success) throw new ModuleRefused(`${MODULE_SUITES_PREFIX}${suite} does not read; fix it with bun wb config set first`);
  const was = parsed.data.modules.find((m) => m.ref === ref);
  // A plain hand assign measures a module on every square (`validating`); only `--status screening` asks for the screen's narrower scope.
  const status: ModuleStatus = o.status ?? (was !== undefined ? was.status : o.champion === true ? "promoted" : "validating");
  // A status set by hand keeps the reason it had unless it names another.
  const reason = o.reason ?? (was !== undefined && was.status === status ? was.reason : undefined);
  const next = withModuleStatuses(row, [{ ref, status, ...(reason !== undefined ? { reason } : {}) }], { ...(o.champion === true ? { champion: ref } : {}), now: o.now ?? Date.now() });
  if (!next.ok) throw new ModuleRefused(`${MODULE_SUITES_PREFIX}${suite}: ${next.reason}`);
  return next.row;
}

/** A campaign row with `ref` among its modules. */
export function assignToCampaign(row: unknown, campaign: string, ref: string): unknown {
  if (typeof row !== "object" || row === null || Array.isArray(row)) throw new ModuleRefused(`there is no campaigns/${campaign} row to assign a module to`);
  const r = row as { modules?: unknown };
  const modules = Array.isArray(r.modules) ? (r.modules as string[]) : [];
  return { ...r, modules: modules.includes(ref) ? modules : [...modules, ref] };
}

/** The config document with one row replaced. */
function withRow(doc: Record<string, unknown>, key: string, value: unknown): Record<string, unknown> {
  const [head, name] = [key.slice(0, key.indexOf("/")), key.slice(key.indexOf("/") + 1)];
  return { ...doc, [head]: { ...((doc[head] ?? {}) as Record<string, unknown>), [name]: value } };
}

/** Whether a row, as it would be written, schedules: a campaign row is on unless it says otherwise, a suite is off. */
function isEnabled(row: unknown, campaign: boolean): boolean {
  const e = (row as { enabled?: unknown }).enabled;
  return campaign ? e !== false : e === true;
}

/**
 * What a module row write adds: per campaign, the squares it creates — of
 * the module, and the control and other squares a suite that measured nothing
 * before now sweeps — as cells × assignment arms, the runs they want and the
 * launches the attempt cap allows. Nothing is written; read off the same
 * parse the supervisor takes (`parseCampaignConfig`).
 */
export function launchPlan(before: Record<string, unknown>, after: Record<string, unknown>, ref: string, readSuite?: SuiteReader): { squares: number; lines: string[] } {
  const catalog = Object.keys((after["roster"] ?? {}) as Record<string, unknown>);
  const key = (s: CampaignSquare): string => `${s.campaign}@${s.version}/${s.ref}/${s.arm.id}/${s.cell.id}/${s.module ?? ""}`;
  const squaresOf = (doc: Record<string, unknown>) => parseCampaignConfig(doc, readSuite).campaigns.flatMap((c) => campaignSquares(c, catalog, []).map((s) => ({ c, s })));
  const had = new Set(squaresOf(before).map(({ s }) => key(s)));
  const added = squaresOf(after).filter(({ s }) => !had.has(key(s)));
  const lines: string[] = [];
  for (const name of [...new Set(added.map(({ s }) => `${s.campaign}@${s.version}`))]) {
    const mine = added.filter(({ s }) => `${s.campaign}@${s.version}` === name);
    const cells = new Set(mine.map(({ s }) => s.cell.id)).size;
    const pairs = new Set(mine.map(({ s }) => `${s.ref}/${s.arm.id}`)).size;
    const want = mine.reduce((n, { s }) => n + s.want, 0);
    const ofRef = mine.filter(({ s }) => s.module === ref).length;
    const cap = mine[0]!.c.maxAttemptsPerCell;
    lines.push(
      `${name}: +${mine.length} square(s), ${ofRef} of ${ref} = ${cells} cell(s) × ${pairs} assignment arm(s); ${want} run(s) wanted, ${cap === undefined ? "no attempt cap" : `at most ${mine.length * cap} launch(es)`}`,
    );
  }
  if (lines.length === 0) lines.push(`${ref}: no square added — nothing more launches for it`);
  return { squares: added.length, lines };
}

/** What a module's status on a suite row measures, and who moves it next: printed with every suite assign. */
export function statusScopeLine(row: unknown, ref: string): string {
  const r = moduleSuiteRowSchema.safeParse(row);
  const m = r.success ? r.data.modules.find((x) => x.ref === ref) : undefined;
  if (m === undefined) return `${ref}: not on the row`;
  const scope: Record<string, string> = {
    screening: `screened: only the primary subject (${r.success ? (r.data.subjects[0]?.model ?? "none") : "?"}) on the climb split, 2 runs a square; with a moduleResearch block the loop then moves it to validating or rejects it`,
    validating: "measured on every square, every subject and alone; with a moduleResearch block the loop then promotes, holds or rejects it",
    promoted: "measured on every square",
  };
  return `${ref}: ${m.status} — ${r.success && r.data.champion === ref ? "the champion, measured on every square" : (scope[m.status] ?? "not measured")}`;
}

/** `status`'s lines: refs, rows and refusals, never a file. */
export function statusLines(doc: Record<string, unknown>, suite?: string, readSuite?: SuiteReader): string[] {
  const out: string[] = [];
  const read = parseCampaignConfig(doc, readSuite);
  const suites = (doc[MODULE_SUITES] ?? {}) as Record<string, unknown>;
  if (suite === undefined) {
    out.push(`${MODULE_DEFS}: ${read.modules.length}`);
    for (const m of read.modules) {
      out.push(`  ${m.ref}  ${m.files.length} file(s), ${m.chars} chars${m.entry !== null ? `, entry ${m.entry.routine}` : ""}${m.parent !== null ? `, from ${m.parent.slice(0, 12)}` : ""}  published ${new Date(m.publishedAt).toISOString()}`);
    }
    for (const c of read.campaigns.filter((x) => x.suite === undefined && x.modules.length > 0)) out.push(`campaigns/${c.name}: modules ${c.modules.join(", ")}`);
  }
  for (const [name, spec] of Object.entries(suites)) {
    if (suite !== undefined && name !== suite) continue;
    const row = moduleSuiteRowSchema.safeParse(spec);
    if (!row.success) {
      out.push(`${MODULE_SUITES_PREFIX}${name}: does not read`);
      continue;
    }
    const r = row.data;
    out.push(`${MODULE_SUITES_PREFIX}${name}: ${name}@${r.version}, ${r.enabled ? "enabled" : "disabled"}, champion ${r.champion ?? "none"}`);
    out.push(`  subjects ${r.subjects.map((a) => `${a.model}×${a.runsPerCell}${a.arms !== undefined ? ` [${a.arms.join(", ")}]` : ""}`).join(", ") || "none"}${r.alone !== undefined ? `; alone ${r.alone.model}×${r.alone.runsPerCell}${r.alone.arms !== undefined ? ` [${r.alone.arms.join(", ")}]` : ""}` : ""}`);
    const measured = measuredModules(r);
    for (const m of r.modules) out.push(`  ${m.ref}  ${m.status}${m.ref === r.champion ? " (champion)" : ""}${measured.includes(m.ref) ? ", measured" : ""}${m.reason !== undefined ? ` — ${m.reason}` : ""}`);
    for (const c of read.campaigns.filter((x) => x.suite === `${name}@${r.version}`)) out.push(`  expands to ${c.name}@${c.version}: ${c.cells.length} cell(s) × ${c.modules.length} module(s)`);
  }
  for (const f of read.refused.filter((x) => x.key.startsWith(MODULE_DEFS) || x.key.startsWith(MODULE_SUITES) || /not in the store/.test(x.reason))) {
    if (suite === undefined || f.key === `${MODULE_SUITES_PREFIX}${suite}`) out.push(`refused ${f.key}: ${f.reason}`);
  }
  return out;
}

/**
 * The research loop's switch and proposals (`infra/module-research.ts`), as
 * `status` prints them: refs, statuses and reasons, never a brief or a file.
 * What each candidate waits for and why no proposal starts is the loop's own
 * pass, `bun wb modules propose --dry-run`.
 */
export function researchLines(doc: Record<string, unknown>, dataDir: string): string[] {
  let policy: SchedulingPolicy["moduleResearch"];
  try {
    policy = parsePolicyBlock(doc["policy"]).moduleResearch;
  } catch (e) {
    return [`module research: the policy block does not read (${e instanceof Error ? e.message : String(e)})`];
  }
  // The runner pod does not mount the loop's directory: the fleet pod holds the proposals.
  if (!existsSync(join(dataDir, MODULE_LADDER_DIR))) return [...researchStatusLines(policy, []).slice(0, 2), "  proposals: read in the fleet pod, which holds them — bun wb modules research"];
  return researchStatusLines(policy, readProposals(dataDir));
}

/** The modules `export` writes with no ref named: each a suite has promoted or made its champion. */
export function promotedRefs(doc: Record<string, unknown>): string[] {
  const out = new Set<string>();
  for (const spec of Object.values((doc[MODULE_SUITES] ?? {}) as Record<string, unknown>)) {
    const row = moduleSuiteRowSchema.safeParse(spec);
    if (!row.success) continue;
    if (row.data.champion !== null) out.add(row.data.champion);
    for (const m of row.data.modules) if (m.status === "promoted") out.add(m.ref);
  }
  return [...out];
}

const USAGE = `usage: bun runner/src/modules.ts <command> [options]

  publish <dir> [--dry-run]       a module directory (module.json, files/) into the store, once
  publish -                       a checked module row read from stdin (what publish --k8s pipes in)
  assign <suite> <ref> [--status ${MODULE_STATUSES.join("|")}] [--reason <text>] [--champion] [--dry-run] [--yes]
  assign --campaign <id> <ref>    a module onto a suite row, or a campaign row's modules; prints the
                                  squares it adds, and on an enabled row writes only with --yes
  status [<suite>]                the modules, the suites and what they expand to; refs only
  export <dir> [<ref>…]           modules out into <dir>/<id>/<hash12>/; no ref: the promoted ones
  get [<ref>…]                    the module rows as JSON (what export --k8s reads)

  --db <path>        the store (default $WRATHBENCH_CONFIG_DB, else $WRATHBENCH_DATA/config.sqlite)
  --data-dir <path>  status: where the research loop keeps its proposals (default the checkout's data/)
  --k8s              publish and export: the runner Deployment's store (kubectl exec)
  --namespace <ns>   with --k8s (default $WRATHBENCH_K8S_NAMESPACE, else wrathbench)
  --release <name>   with --k8s (default $WRATHBENCH_K8S_RELEASE, else wrathbench)
  --actor <name>     who to record the change as (default "cli")
  --note <text>      why, if you want it in the history (optional)
`;

export async function main(argv: string[], io: { out: (s: string) => void; err: (s: string) => void } = { out: (s) => console.log(s), err: (s) => console.error(s) }): Promise<number> {
  const args = [...argv];
  const opt = (name: string): string | undefined => {
    const i = args.indexOf(name);
    if (i < 0) return undefined;
    const v = args[i + 1];
    args.splice(i, v === undefined ? 1 : 2);
    return v;
  };
  const has = (name: string): boolean => {
    const i = args.indexOf(name);
    if (i < 0) return false;
    args.splice(i, 1);
    return true;
  };
  const db = opt("--db") ?? configDbPath();
  const dataDir = opt("--data-dir") ?? join(import.meta.dir, "..", "..", "data");
  const k8s = has("--k8s");
  const dryRun = has("--dry-run");
  const champion = has("--champion");
  const yes = has("--yes");
  const status = opt("--status");
  const reason = opt("--reason");
  const campaign = opt("--campaign");
  const namespace = opt("--namespace") ?? process.env["WRATHBENCH_K8S_NAMESPACE"] ?? "wrathbench";
  const release = opt("--release") ?? process.env["WRATHBENCH_K8S_RELEASE"] ?? "wrathbench";
  const actor = opt("--actor") ?? "cli";
  const note = opt("--note");
  const opts: PutOptions = { actor, ...(note !== undefined ? { note } : {}) };
  const cmd = args.shift();
  const kubectl = (rest: string[], stdin?: string): { code: number; out: string } => {
    const p = Bun.spawnSync(["kubectl", "-n", namespace, "exec", ...(stdin !== undefined ? ["-i"] : []), `deploy/${release}-runner`, "--", "bun", "runner/src/modules.ts", ...rest], {
      ...(stdin !== undefined ? { stdin: new TextEncoder().encode(stdin) } : {}),
      stdout: "pipe",
      stderr: "inherit",
    });
    return { code: p.exitCode ?? 1, out: p.stdout.toString() };
  };
  const tail = ["--actor", actor, ...(note !== undefined ? ["--note", note] : [])];
  if (status !== undefined && !(MODULE_STATUSES as readonly string[]).includes(status)) {
    io.err(`--status is one of ${MODULE_STATUSES.join(", ")}`);
    return 2;
  }
  try {
    switch (cmd) {
      case "publish": {
        const dir = args[0];
        if (dir === undefined || args.length !== 1) break;
        const doc = dir === "-" ? (JSON.parse(await Bun.stdin.text()) as unknown) : moduleOfDir(resolve(dir));
        const checked = checkModuleDef(doc);
        if (!checked.ok) throw new ModuleRefused(checked.reason);
        const m = checked.def;
        io.err(`${checked.ref}  ${m.hash}  ${m.files.length} file(s), ${m.files.reduce((n, f) => n + f.content.length, 0)} chars${m.entry !== undefined ? `, entry ${m.entry.routine}` : ""}`);
        if (dryRun) return 0;
        if (k8s) {
          const r = kubectl(["publish", "-", ...tail], JSON.stringify(m));
          if (r.out.length > 0) io.out(r.out.trimEnd());
          return r.code;
        }
        const store = new ConfigStore(db);
        try {
          const { key, status: s } = store.publishModule(m, opts);
          io.err(s === "published" ? `published ${key}` : `${key} is already in the store with this hash — nothing written`);
          return 0;
        } finally {
          store.close();
        }
      }
      case "assign": {
        const target = campaign ?? args[0];
        const ref = campaign !== undefined ? args[0] : args[1];
        if (target === undefined || ref === undefined || args.length !== (campaign !== undefined ? 1 : 2)) break;
        const store = new ConfigStore(db);
        try {
          if (store.get(`${MODULE_DEFS_PREFIX}${ref}`) === undefined) throw new ModuleRefused(`${ref} is not in the store — publish it first with bun wb modules publish`);
          if (campaign !== undefined && (status !== undefined || reason !== undefined || champion)) throw new ModuleRefused("a campaign row lists its modules; --status, --reason and --champion are a suite's");
          const key = campaign !== undefined ? `campaigns/${campaign}` : `${MODULE_SUITES_PREFIX}${target}`;
          const before = store.get(key);
          const next =
            campaign !== undefined
              ? assignToCampaign(before, campaign, ref)
              : assignToSuite(before, target, ref, { ...(status !== undefined ? { status: status as ModuleStatus } : {}), ...(reason !== undefined ? { reason } : {}), champion });
          // What the write starts: the squares it adds, and whether the row is on.
          const doc = store.render();
          const plan = launchPlan(doc, withRow(doc, key, next), ref);
          for (const line of plan.lines) io.out(line);
          if (campaign === undefined) io.out(statusScopeLine(next, ref));
          const enabled = isEnabled(next, campaign !== undefined);
          if (dryRun) {
            io.err(`${key}: dry run, nothing written${enabled ? " (the row is enabled: this would launch at once)" : ""}`);
            return 0;
          }
          if (enabled && plan.squares > 0 && !yes) {
            io.err(`${key} is enabled, so this starts launching at once — pass --yes to write it, or --dry-run to look`);
            return 2;
          }
          store.put(key, next, opts);
          io.err(`${key}: ${ref} assigned${champion ? ", champion" : ""}`);
          return 0;
        } finally {
          store.close();
        }
      }
      case "status": {
        if (args.length > 1) break;
        const store = new ConfigStore(db, { readonly: true });
        try {
          const doc = store.render();
          for (const line of statusLines(doc, args[0])) io.out(line);
          if (args[0] === undefined) for (const line of researchLines(doc, dataDir)) io.out(line);
          return 0;
        } finally {
          store.close();
        }
      }
      case "get": {
        const store = new ConfigStore(db, { readonly: true });
        try {
          const doc = store.render();
          const refs = args.length > 0 ? args : promotedRefs(doc);
          const rows = refs.map((r) => {
            const v = store.get(`${MODULE_DEFS_PREFIX}${r}`);
            if (v === undefined) throw new ModuleRefused(`${r} is not in the store`);
            return v;
          });
          io.out(JSON.stringify(rows));
          return 0;
        } finally {
          store.close();
        }
      }
      case "export": {
        const dir = args.shift();
        if (dir === undefined) break;
        let rows: unknown[];
        if (k8s) {
          const r = kubectl(["get", ...args]);
          if (r.code !== 0) return r.code;
          rows = JSON.parse(r.out) as unknown[];
        } else {
          const got: string[] = [];
          const code = await main(["get", ...args, "--db", db], { out: (s) => got.push(s), err: io.err });
          if (code !== 0) return code;
          rows = JSON.parse(got.join("\n")) as unknown[];
        }
        if (rows.length === 0) io.err("no module to export: name refs, or promote one in a suite");
        for (const row of rows) {
          const checked = checkModuleDef(row);
          if (!checked.ok) throw new ModuleRefused(checked.reason);
          io.err(`${moduleRefOf(checked.def)} → ${writeModuleDir(resolve(dir), checked.def)}`);
        }
        return 0;
      }
    }
  } catch (err) {
    if (err instanceof ModuleRefused || err instanceof ConfigRejected) {
      io.err(`modules: ${err.message}`);
      return err instanceof ModuleRefused ? 2 : 1;
    }
    throw err;
  }
  io.err(USAGE);
  return 2;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
