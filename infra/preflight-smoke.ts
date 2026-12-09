/**
 * Which smoke a `preflight` entry names, and where it is on disk.
 *
 * A gate or deploy smoke runs with the fleet's whole environment, so the
 * config names one only by the smokes the image ships: a bare name
 * (`preflight`) or the older `infra/smoke/<name>.ts` form the stored rows
 * carry. Anything else — an absolute path, `..`, another directory, a
 * subdirectory such as `infra/smoke/lib/` — is refused.
 *
 * `smokeName` is the shape rule alone, pure, so `parseFleet` can refuse a bad
 * entry without touching disk. `resolveSmoke` is the rule plus the tree: the
 * name must be a regular `.ts` file directly under `infra/smoke/` (not a
 * symlink, and still inside that directory once resolved). The store runs it
 * on every write and the supervisor again before each spawn, so a row written
 * before the rule, or a file that went away, fails the gate closed rather
 * than running something else.
 */
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, sep } from "node:path";

const REPO_ROOT = dirname(import.meta.dir);

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const PATH_FORM = /^infra\/smoke\/([A-Za-z0-9][A-Za-z0-9_-]*)\.ts$/;

/** The sentence a refusal ends with: what an entry may be. */
export const SMOKE_NAME_RULE = "name a smoke that ships under infra/smoke/ by its name (preflight) or as infra/smoke/<name>.ts";

/** How to put a refused row right, appended to every refusal the parser makes of it. */
export const PREFLIGHT_FIX = "overwrite the row: bun wb config set preflight '<json>' (docs/RUNBOOK.md, \"The preflight gate\")";

/**
 * Smokes under infra/smoke/ that are not a gate's or a deploy window's to run:
 * the suite spawns other smokes and runs far past the gate's budget, and the
 * local-model probe calls a model endpoint from the operator's host with a
 * model key no smoke is handed. Neither is in any preflight list today.
 */
const NOT_PREFLIGHT: Readonly<Record<string, string>> = {
  suite: "the regression suite runs on demand (bun wb smoke suite), never in the gate or the deploy window",
  "local-model": "the local-model probe runs on the operator's host against a model endpoint, never in the gate or the deploy window",
};

/** The smoke an entry names, or undefined when the entry is not one of the two accepted forms. */
export function smokeName(script: string): string | undefined {
  if (NAME.test(script)) return script;
  return PATH_FORM.exec(script)?.[1];
}

/** Why `script` cannot be a preflight entry by its shape alone, or undefined when it may be one. Pure. */
export function smokeRefusal(script: string): string | undefined {
  const name = smokeName(script);
  if (name === undefined) return `${JSON.stringify(script)} is not a smoke name: ${SMOKE_NAME_RULE}`;
  const not = NOT_PREFLIGHT[name];
  return not === undefined ? undefined : `${name} is not a preflight smoke: ${not}`;
}

/**
 * A preflight account: a game account name, a letter then letters and digits,
 * 16 at most (the rule `bun wb accounts ensure` creates them by), in either
 * case. The deploy window writes it into the line it hands the pod, so nothing
 * else may pass.
 */
const ACCOUNT = /^[A-Za-z][A-Za-z0-9]{0,15}$/;

/** Why `account` cannot be a preflight account, or undefined when it may be one. Pure. */
export function preflightAccountRefusal(account: string): string | undefined {
  return ACCOUNT.test(account) ? undefined : `${JSON.stringify(account)} is not an account name: a letter, then letters and digits, 16 at most`;
}

export type ResolvedSmoke = { ok: true; name: string; path: string } | { ok: false; reason: string };

/**
 * The absolute path of the smoke `script` names under `root`'s `infra/smoke/`,
 * or why it is refused. Only a regular file that is present there counts.
 */
export function resolveSmoke(script: string, root: string = REPO_ROOT): ResolvedSmoke {
  const refusal = smokeRefusal(script);
  if (refusal !== undefined) return { ok: false, reason: refusal };
  const name = smokeName(script)!;
  const dir = join(root, "infra", "smoke");
  const file = `${name}.ts`;
  let present: boolean;
  try {
    present = readdirSync(dir, { withFileTypes: true }).some((e) => e.name === file && e.isFile());
  } catch {
    return { ok: false, reason: `no smoke directory at ${dir}` };
  }
  if (!present) return { ok: false, reason: `no smoke named ${name} under infra/smoke/` };
  const path = join(dir, file);
  try {
    // Belt and braces over the listing: the file itself is no link, and
    // resolved it is still inside the (resolved) smoke directory.
    if (!lstatSync(path).isFile()) return { ok: false, reason: `infra/smoke/${file} is not a regular file` };
    const real = realpathSync(path);
    if (!real.startsWith(realpathSync(dir) + sep)) return { ok: false, reason: `infra/smoke/${file} resolves outside infra/smoke/` };
  } catch {
    return { ok: false, reason: `no smoke named ${name} under infra/smoke/` };
  }
  return { ok: true, name, path };
}
