/**
 * Seeds as a build lays them out (`runner/src/seed.ts`), written into a test's
 * own directory: synthetic programs, never a real one. A test points a launch
 * at the directory through `WRATHBENCH_SEED_MODULES`.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { seedHash } from "../../src/seed";

/** A small program that loads and exports one routine, starting nothing. */
export const PLAY_MAIN = `// play: a loop that waits; nothing in it acts.\nimport { pause } from "./lib/wait";\nexport async function play() {\n  while (!signal.aborted) await pause(1000);\n}\n`;
export const WAIT_LIB = `export function pause(ms: number): Promise<void> {\n  return new Promise((r) => setTimeout(r, ms));\n}\n`;

/**
 * Write seed `id` with `files` under `dir` as `<id>/<hash12>/`, its manifest
 * carrying the files' hash (or `manifestHash` in its place, to stand for a
 * manifest that no longer matches) and the `entry` the module alone starts
 * when given, and return its ref and hash.
 */
export function writeSeed(
  dir: string,
  id: string,
  files: Record<string, string>,
  o: { memory?: Record<string, unknown>; manifestHash?: string; manifestId?: string; entry?: { routine: string; args?: unknown } } = {},
): { ref: string; hash: string; root: string } {
  const list = Object.entries(files).map(([path, content]) => ({ path, content }));
  const hash = seedHash(list, o.memory);
  const named = o.manifestHash ?? hash;
  const root = join(dir, id, named.slice(0, 12));
  for (const f of list) {
    const p = join(root, "files", f.path);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, f.content);
  }
  writeFileSync(join(root, "module.json"), JSON.stringify({ id: o.manifestId ?? id, hash: named, ...(o.memory !== undefined ? { memory: o.memory } : {}), ...(o.entry !== undefined ? { entry: o.entry } : {}), provenance: { kind: "hand" } }, null, 2));
  return { ref: `${id}@${named.slice(0, 12)}`, hash: named, root };
}
