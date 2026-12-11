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
 * Seeds are private content, kept in the config store (`module-defs`,
 * `module-store.ts`), which a run pod cannot read. So the module reaches the
 * run as a launch file: the fleet's roster writes it into the run directory as
 * `seed.json` (`SEED_FILE`) before the run exists, and the launch reads it
 * there, checks it against the ref it was given and refuses it in one plain
 * line when it is absent or does not hash to that ref, before anything is
 * written. The file holds the module's files, its memory and its entry
 * routine, and nothing of how it was made.
 *
 * The hash is the identity: sha256 over the files alone (`seedHash`), so the
 * same code is the same seed whoever wrote it, and its metadata never moves it.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { MAIN_PATH, MEMORY_PATH } from "@wrathbench/mcp/workspace";
import { parseSeedRef, type Seed } from "./config";
import { SEED_FILE } from "./launch-files";

// The seed's record, its ref and its refusal live in config.ts, which the viewer reads without this file.
export { parseSeedRef, seedRefOf, seedRefusal, seededLaunchRefusal, seedSchema, type Seed } from "./config";
// The launch file a seeded run's directory holds, one of the `LAUNCH_FILES`: dependency-free, so the viewer reads it there.
export { SEED_FILE } from "./launch-files";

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

/** A seed's file: a workspace-relative path and its text. */
export const seedFileEntrySchema = z.object({ path: z.string().min(1), content: z.string() }).strict();

/** A seed's memory, when it seeds one: the workspace's `memory.json`. */
export const seedMemorySchema = z.record(z.string(), z.unknown());

/**
 * `seed.json`: what a launch reads of a module, and all it reads. Its id and
 * full hash, its files, its memory when it seeds one, and the routine the
 * module alone starts. Nothing of where it came from or why: that stays in
 * the store's row (`module-defs`).
 */
export const seedFileSchema = z
  .object({
    id: z.string(),
    hash: z.string().regex(/^[0-9a-f]{64}$/),
    files: z.array(seedFileEntrySchema).min(1),
    memory: seedMemorySchema.nullable().optional(),
    entry: seedEntrySchema.optional(),
  })
  .strict();
export type SeedFile = z.infer<typeof seedFileSchema>;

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
  "a module reaches a run only as the seed.json the fleet writes into its directory from the config store (module-defs) for an arm that takes an assigned module (docs/RUNBOOK.md, \"Modules\")";

/**
 * Check a seed against the ref it is named by: the id is the ref's, its hash
 * begins with the ref's, its files hash to it, and their shape is a seed's.
 * The one check every path a seed travels takes, so a run records the same
 * `Seed` whichever way its files came.
 */
export function checkSeed(ref: string, raw: unknown, where: string = SEED_FILE): SeedLoad {
  const parsed = parseSeedRef(ref);
  if (!parsed.ok) return parsed;
  const doc = seedFileSchema.safeParse(raw);
  if (!doc.success) return { ok: false, reason: `${ref}: its ${where} is not a seed (${doc.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")})` };
  const m = doc.data;
  if (m.id !== parsed.id) return { ok: false, reason: `${ref}: its ${where} names the id ${JSON.stringify(m.id)}` };
  if (!m.hash.startsWith(parsed.hash12)) return { ok: false, reason: `${ref}: its ${where}'s hash is ${m.hash.slice(0, 12)}…, not ${parsed.hash12}…` };
  const files = [...m.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (new Set(files.map((f) => f.path)).size !== files.length) return { ok: false, reason: `${ref} is not a seed: it names a file twice` };
  const shape = seedShapeRefusal(files);
  if (shape !== null) return { ok: false, reason: `${ref} is not a seed: ${shape}` };
  const memory = m.memory ?? null;
  const hash = seedHash(files, memory);
  if (hash !== m.hash) return { ok: false, reason: `${ref}: its files hash to ${hash.slice(0, 12)}…, not the ${m.hash.slice(0, 12)}… it names — the files changed after it was named` };
  const written = [...files.map((f) => f.path), ...(memory !== null ? [MEMORY_PATH] : [])].sort();
  return { ok: true, loaded: { seed: { id: parsed.id, hash, files: written }, files, memory, entry: m.entry ?? null } };
}

/**
 * Read the seed `ref` names from a run directory's `seed.json` and check it
 * (`checkSeed`). Absent is an answer, not an error: the reason is the message
 * the launch prints.
 */
export function readSeedFile(runDir: string, ref: string): SeedLoad {
  const parsed = parseSeedRef(ref);
  if (!parsed.ok) return parsed;
  const path = join(runDir, SEED_FILE);
  if (!existsSync(path)) return { ok: false, reason: `${ABSENT}, and ${path} is not there` };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (err) {
    return { ok: false, reason: `${ref}: ${path} does not read (${err instanceof Error ? err.message.split("\n")[0] : String(err)})` };
  }
  return checkSeed(ref, raw);
}

/** Write `<runDir>/seed.json`, creating the directory. Returns the path. */
export function writeSeedFile(runDir: string, file: SeedFile): string {
  mkdirSync(runDir, { recursive: true });
  const path = join(runDir, SEED_FILE);
  writeFileSync(path, `${JSON.stringify(seedFileSchema.parse(file))}\n`);
  return path;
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
