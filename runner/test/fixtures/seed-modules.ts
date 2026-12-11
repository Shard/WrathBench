/**
 * Seeds as the fleet writes them (`runner/src/seed.ts`): a run directory's
 * `seed.json`, written into a test's own directory, holding synthetic
 * programs, never a real one.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { seedHash, SEED_FILE } from "../../src/seed";

/** A small program that loads and exports one routine, starting nothing. */
export const PLAY_MAIN = `// play: a loop that waits; nothing in it acts.\nimport { pause } from "./lib/wait";\nexport async function play() {\n  while (!signal.aborted) await pause(1000);\n}\n`;
export const WAIT_LIB = `export function pause(ms: number): Promise<void> {\n  return new Promise((r) => setTimeout(r, ms));\n}\n`;

export interface SeedOptions {
  memory?: Record<string, unknown>;
  /** The hash the file names in place of its files' own: a module that changed after it was named. */
  fileHash?: string;
  /** The id the file names in place of `id`. */
  fileId?: string;
  entry?: { routine: string; args?: unknown };
}

/** The `seed.json` document for seed `id` with `files`, and its ref and hash. */
export function seedDoc(id: string, files: Record<string, string>, o: SeedOptions = {}): { ref: string; hash: string; doc: Record<string, unknown> } {
  const list = Object.entries(files).map(([path, content]) => ({ path, content }));
  const hash = seedHash(list, o.memory);
  const named = o.fileHash ?? hash;
  const doc = {
    id: o.fileId ?? id,
    hash: named,
    files: list,
    ...(o.memory !== undefined ? { memory: o.memory } : {}),
    ...(o.entry !== undefined ? { entry: o.entry } : {}),
  };
  return { ref: `${id}@${named.slice(0, 12)}`, hash: named, doc };
}

/**
 * Write seed `id` with `files` as `<runDir>/seed.json`, as the fleet's roster
 * writes it beside a run before the launch, and return its ref and hash.
 */
export function writeSeed(runDir: string, id: string, files: Record<string, string>, o: SeedOptions = {}): { ref: string; hash: string; path: string } {
  const { ref, hash, doc } = seedDoc(id, files, o);
  mkdirSync(runDir, { recursive: true });
  const path = join(runDir, SEED_FILE);
  writeFileSync(path, JSON.stringify(doc));
  return { ref, hash, path };
}
