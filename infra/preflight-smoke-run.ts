/**
 * Run one preflight smoke by name, in the environment a smoke gets.
 *
 *   MODULE_ACCOUNT=<account> bun infra/preflight-smoke-run.ts <smoke>
 *
 * The deploy window runs its smokes through this in the runner pod
 * (infra/k8s-deploy.sh), and the supervisor builds the same environment for
 * its own (`spawnSmoke`, infra/run-fleet.ts). The smoke is resolved against
 * the files this tree ships (infra/preflight-smoke.ts) before anything runs,
 * and an entry that does not resolve exits 2 without running.
 *
 * `smokeEnv` is the environment minus what no smoke reads: every model
 * provider's credential (a key, a subscription token, a Codex home, by the
 * names credentials may take), the config store's key and a run pod's sealed
 * secret. What stays is what the smokes and the fixture tool they stage with
 * do read — the module URL and port secret, the game database's connection
 * and passwords, the SOAP stager's — and the process basics, which a smoke's
 * own children (Bun, the fixture tool) rely on.
 */
import { CREDENTIAL_PROVIDERS, isProviderEnvName } from "../runner/src/credential-slots";
import { preflightAccountRefusal, resolveSmoke } from "./preflight-smoke";
import { dirname } from "node:path";

const REPO_ROOT = dirname(import.meta.dir);

/** Held by the fleet or a run pod and read by no smoke: the store's key and a run pod's sealed secret (runner/src/store-secrets.ts). */
const NEVER = new Set(["WRATHBENCH_STORE_KEY", "WRATHBENCH_SEALED_SECRET"]);

/** Whether a variable is one no smoke may be handed: a model credential, or a key no smoke reads. */
export function withheldFromSmoke(name: string): boolean {
  if (NEVER.has(name)) return true;
  if (CREDENTIAL_PROVIDERS.some((p) => isProviderEnvName(p, name))) return true;
  // Provider SDKs' and CLIs' own spellings, should one ever be in the pod.
  return /^(ANTHROPIC|OPENAI|CODEX|CLAUDE|GEMINI|GOOGLE_API|OPENROUTER|DEEPSEEK|CEREBRAS|OPENCODE)_/.test(name) || /_API_KEY$/.test(name);
}

/** `env` without what `withheldFromSmoke` names, plus `extra`. */
export function smokeEnv(env: Readonly<Record<string, string | undefined>>, extra: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !withheldFromSmoke(k)) out[k] = v;
  return { ...out, ...extra };
}

if (import.meta.main) {
  const [script, ...rest] = process.argv.slice(2);
  if (script === undefined || rest.length > 0) {
    console.error("usage: MODULE_ACCOUNT=<account> bun infra/preflight-smoke-run.ts <smoke>");
    process.exit(64);
  }
  const resolved = resolveSmoke(script);
  if (!resolved.ok) {
    console.error(`preflight-smoke-run: refused, not run: ${resolved.reason}`);
    process.exit(2);
  }
  const account = process.env["MODULE_ACCOUNT"] ?? "";
  const why = preflightAccountRefusal(account);
  if (why !== undefined) {
    console.error(`preflight-smoke-run: refused, not run: MODULE_ACCOUNT ${why}`);
    process.exit(2);
  }
  const proc = Bun.spawn(["bun", resolved.path], { cwd: REPO_ROOT, stdio: ["inherit", "inherit", "inherit"], env: smokeEnv(process.env) });
  const forward = (sig: NodeJS.Signals) => () => proc.kill(sig);
  process.on("SIGTERM", forward("SIGTERM"));
  process.on("SIGINT", forward("SIGINT"));
  process.exit(await proc.exited);
}
