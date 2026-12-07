/**
 * A seeded workspace: a probe run that starts with program files it did not
 * write (`--seed <id>@<hash12>`, `RunConfig.seed`).
 *
 * A seed is a small program for the run's workspace (`main.ts` and a few files
 * it imports), named by an id and the hash of its files. A fresh launch copies
 * its files into the run's workspace before the sandbox's first start, and the
 * stack loads them there as it loads a continuation's carried files
 * (`ProgramHost.loadCarried`): version 1, nothing started. They are the
 * model's from then on, to run, read, change or delete, and they can do
 * nothing the model's own code could not, since they are that code's kind and
 * run in the same confined child.
 *
 * Seeded runs are probe-campaign runs only, never scored (`seedRefusal`), and
 * the seed is a key of the comparability tuple, so a seeded run never pools
 * with an unseeded one (docs/METHODOLOGY.md, "Scoring").
 *
 * Seeds are a private build input, like the scripted reference program
 * (`reference-program.ts`): the operator's build lays them at a fixed path in
 * the runner image, `runner/src/modules/<id>/<hash12>/`
 * (`infra/build-images.sh`), which is gitignored. A build without the one a
 * launch names refuses it in one plain line, before anything is written.
 *
 * The layout of one:
 *
 *   <id>/<hash12>/module.json   the manifest: { id, hash, memory?, entry?, … }; never copied
 *   <id>/<hash12>/files/…       main.ts and the files it imports
 *
 * The hash is the identity: sha256 over the files alone (`seedHash`), so the
 * same code is the same seed whoever wrote it, and the manifest's other fields
 * never move it.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { z } from "zod";
import { MAIN_PATH, MEMORY_PATH } from "@wrathbench/mcp/workspace";
import { parseSeedRef, type Seed } from "./config";

// The seed's record, its ref and its refusal live in config.ts, which the viewer reads without this file.
export { parseSeedRef, seedRefOf, seedRefusal, seededLaunchRefusal, seedSchema, type Seed } from "./config";

/** Where the seeds sit in a build that carries them: the runner image's `runner/src/modules/`. */
export const SEED_MODULES_DIR = join(import.meta.dir, "modules");

/**
 * Test seam only: a launch reads seeds from this directory instead of the
 * fixed one, so a fixture can stand in for them. Nothing in the fleet or the
 * chart sets it.
 */
export const SEED_MODULES_ENV = "WRATHBENCH_SEED_MODULES";

/** The directory a launch reads seeds from: the fixed one, unless the test seam names another. */
export function seedModulesDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const override = env[SEED_MODULES_ENV];
  return override !== undefined && override !== "" ? override : SEED_MODULES_DIR;
}

/**
 * The shape a seed may have (what a launch can verify without reading the
 * code). At most this many files, of these sizes, all
 * TypeScript at a plain relative path, `main.ts` among them.
 */
export const SEED_LIMITS = { files: 6, totalChars: 12_000, fileChars: 6_000 } as const;

/** Keys sorted at every depth, so two equal values serialise alike. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * A seed's identity: sha256 over its files in path order, each as
 * `path\0content\0` with line endings normalised to LF, then the canonical
 * JSON of its memory when it carries one. Nothing of the manifest's
 * metadata is in it.
 */
export function seedHash(files: readonly { path: string; content: string }[], memory?: unknown): string {
  const h = createHash("sha256");
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    h.update(`${f.path}\0${f.content.replace(/\r\n?/g, "\n")}\0`);
  }
  if (memory !== undefined && memory !== null) h.update(canonicalJson(memory));
  return h.digest("hex");
}

/**
 * The routine the module alone starts (`--driver module`, `module-adapter.ts`):
 * an export of `main.ts` and the one argument it is passed. Metadata, like the
 * rest of the manifest, so not part of the seed's hash; a seeded arm's model
 * never reads it.
 */
export const seedEntrySchema = z
  .object({
    routine: z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/),
    args: z.unknown().optional(),
  })
  .strict();
export type SeedEntry = z.infer<typeof seedEntrySchema>;

/** What a launch reads of a manifest; the rest of it is the module's own business. */
const manifestSchema = z.looseObject({
  id: z.string(),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  memory: z.record(z.string(), z.unknown()).nullable().optional(),
  entry: seedEntrySchema.optional(),
});

/** Why a set of files is not a seed's shape, or null when it is. */
export function seedShapeRefusal(files: readonly { path: string; content: string }[]): string | null {
  if (!files.some((f) => f.path === MAIN_PATH)) return `it has no ${MAIN_PATH}, so nothing would load`;
  if (files.length > SEED_LIMITS.files) return `it has ${files.length} files, more than ${SEED_LIMITS.files}`;
  for (const f of files) {
    if (!/^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*\.ts$/.test(f.path)) return `${f.path} is not a TypeScript file at a plain relative path`;
    if (f.path === MEMORY_PATH) return `${MEMORY_PATH} is the manifest's memory, never a file`;
    if (f.content.length > SEED_LIMITS.fileChars) return `${f.path} holds ${f.content.length} characters, more than ${SEED_LIMITS.fileChars}`;
  }
  const total = files.reduce((n, f) => n + f.content.length, 0);
  if (total > SEED_LIMITS.totalChars) return `its files hold ${total} characters, more than ${SEED_LIMITS.totalChars}`;
  return null;
}

/** A launch that names a seed it cannot run: the message is the operator's whole notice, and the launch exits 2. */
export class SeedLaunchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SeedLaunchError";
  }
}

/** A seed read off disk and checked: what a run records, and what it copies. */
export interface LoadedSeed {
  seed: Seed;
  files: { path: string; content: string }[];
  /** The memory the manifest seeds, when it carries one. */
  memory: Record<string, unknown> | null;
  /** The routine the module alone starts, when the manifest names one. */
  entry: SeedEntry | null;
}

export type SeedLoad = { ok: true; loaded: LoadedSeed } | { ok: false; reason: string };

const ABSENT =
  "seeds are a private build input, built into the operator's runner image at runner/src/modules/ (docs/RUNBOOK.md, \"Seeded workspaces\"), so this build cannot seed a run";

/** Every file under `dir`, as workspace-relative paths with `/` separators. */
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
 * Read the seed `ref` names from `dir` and check it: the manifest names the
 * same id, its hash begins with the ref's, the files hash to it, and their
 * shape is a seed's. Absent is an answer, not an error: the reason is the
 * message the launch prints.
 */
export function loadSeed(ref: string, dir: string = SEED_MODULES_DIR): SeedLoad {
  const parsed = parseSeedRef(ref);
  if (!parsed.ok) return parsed;
  const root = join(dir, parsed.id, parsed.hash12);
  const manifestPath = join(root, "module.json");
  const filesDir = join(root, "files");
  if (!existsSync(manifestPath) || !existsSync(filesDir)) return { ok: false, reason: `${ABSENT} (no ${ref} under ${dir})` };
  let manifest: z.infer<typeof manifestSchema>;
  try {
    manifest = manifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
  } catch (err) {
    return { ok: false, reason: `${ref}: its module.json is not a manifest (${err instanceof Error ? err.message.split("\n")[0] : String(err)})` };
  }
  if (manifest.id !== parsed.id) return { ok: false, reason: `${ref}: its manifest names the id ${JSON.stringify(manifest.id)}` };
  if (!manifest.hash.startsWith(parsed.hash12)) return { ok: false, reason: `${ref}: its manifest's hash is ${manifest.hash.slice(0, 12)}…, not ${parsed.hash12}…` };
  const files = filesUnder(filesDir).map((path) => ({ path, content: readFileSync(join(filesDir, path), "utf8") }));
  const shape = seedShapeRefusal(files);
  if (shape !== null) return { ok: false, reason: `${ref} is not a seed: ${shape}` };
  const memory = manifest.memory ?? null;
  const hash = seedHash(files, memory);
  if (hash !== manifest.hash) return { ok: false, reason: `${ref}: its files hash to ${hash.slice(0, 12)}…, not the manifest's ${manifest.hash.slice(0, 12)}… — the files changed after it was named` };
  const written = [...files.map((f) => f.path), ...(memory !== null ? [MEMORY_PATH] : [])].sort();
  return { ok: true, loaded: { seed: { id: parsed.id, hash, files: written }, files, memory, entry: manifest.entry ?? null } };
}

/**
 * Write a checked seed into a new run's workspace (`<run>/program/files/`),
 * its memory as `memory.json` when the manifest seeds one. A fresh launch
 * only, before the sandbox's first start, which loads them; refused when the
 * workspace already holds files, which a fresh launch's never does.
 */
export function seedProgramFiles(runDir: string, programDir: string, loaded: LoadedSeed): void {
  const to = join(runDir, programDir, "files");
  if (existsSync(to) && readdirSync(to).length > 0) throw new Error(`the workspace at ${to} already holds files; a seed is written into a new run's only`);
  for (const f of loaded.files) {
    const p = join(to, ...f.path.split("/"));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, f.content.replace(/\r\n?/g, "\n"));
  }
  if (loaded.memory !== null) writeFileSync(join(to, MEMORY_PATH), JSON.stringify(loaded.memory));
}
