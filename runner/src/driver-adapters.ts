/**
 * The adapter half of the driver seam: per driver, what `run.ts` calls to
 * launch it. The facts about a driver (its harness, credential, billing, cost and the
 * rest) are in `drivers.ts`, which everything can read; this module imports
 * the adapters, so only `run.ts` and the tests import it.
 *
 * Keyed `Record<Driver, …>` so a driver in the registry with no adapter here
 * fails typecheck, and `drivers.test.ts` holds `kind` to `runEpisode`: a
 * scaffold runs its own episode, a fixed-loop driver hands `runLoop` a
 * `ChatAdapter`.
 */

import type { Database } from "bun:sqlite";
import { OpenAiChatAdapter, StubAdapter, type ChatAdapter } from "./adapter";
import { runClaudeEpisode } from "./adapter-claude";
import { codexEffortRefusal, runCodexEpisode } from "./adapter-codex";
import { homeLooksLoggedIn } from "./codex-home";
import { isTokenEnvName, type RunConfig } from "./config";
import { DEFAULT_CLAUDE_TOKEN_ENV, DEFAULT_CODEX_HOME_ENV, type Driver } from "./drivers";
import type { EpisodicLog } from "./episodic";
import type { LoopOutcome, ObservationStallHook } from "./loop";
import { piEffortRefusal, runPiEpisode } from "./adapter-pi";
import { apiKeyRefusal, DEFAULT_API_BASE, piProviderOf } from "./providers";
import { ModuleAloneAdapter } from "./module-adapter";
import { ReferenceAdapter } from "./reference-adapter";
import type { ReferenceProgram } from "./reference-program";
import { routingForRun } from "./routing";
import type { HarnessNotice, SandboxHost } from "./sandbox/host";
import type { Scratchpad } from "@wrathbench/mcp";
import type { Trajectory } from "./trajectory";
import type { ProgramWake } from "./wake";
import { seedRefOf, type SeedEntry } from "./seed";
import type { Watchdogs } from "./watchdogs";

/** What a driver's launch preflight hands back. */
export interface DriverLaunch<C extends RunConfig> {
  /** The config the run records: a CLI credential variable is named even when it was the default. */
  config: C;
  /** The fixed loop's transport; absent on a scaffold, which runs its own turns. */
  adapter?: ChatAdapter;
}

/** What `run.ts` resolved before the run directory existed, for the driver that needs it. */
export interface LaunchInputs {
  /** The scripted reference program, loaded at launch (`resolveReferenceLaunch`). */
  reference?: ReferenceProgram;
  /**
   * The module alone's launch (`moduleAlone`): the seed's entry routine to
   * start, read from its manifest on a fresh launch, or null on a resume,
   * where the host restarts the routines that were running.
   */
  module?: { start: SeedEntry | null };
}

/** What `run.ts` hands a scaffold's episode: the fields every scaffold driver takes. */
export interface ScaffoldEpisodeOptions {
  config: RunConfig & { runId: string; token: string };
  runDir: string;
  sandbox: SandboxHost;
  scratchpad: Scratchpad;
  episodic: EpisodicLog;
  wiki?: Database | undefined;
  trajectory: Trajectory;
  watchdogs: Watchdogs;
  initialNotices?: HarnessNotice[];
  turnOffset?: number;
  signal?: AbortSignal;
  onObservationStalled?: ObservationStallHook | undefined;
  /** The program loop's waking (`wake.ts`), on a `loop: "program"` run of a driver that runs it (`runsProgramLoop`). */
  programWake?: ProgramWake | undefined;
}

export interface DriverAdapter {
  /**
   * Before the sandbox and the game session are up: check the driver's key or
   * credential, redact it, and build the fixed loop's adapter. A missing
   * credential or key must fail in a second, naming the variable, so a refusal
   * prints and exits 2.
   */
  prepare<C extends RunConfig>(config: C, trajectory: Trajectory, inputs?: LaunchInputs): DriverLaunch<C>;
  /** A scaffold's whole episode; absent on a fixed-loop driver, whose turns `runLoop` runs. */
  runEpisode?: (o: ScaffoldEpisodeOptions) => Promise<LoopOutcome>;
}

export const DRIVER_ADAPTERS: Readonly<Record<Driver, DriverAdapter>> = {
  openai: {
    prepare(config, trajectory) {
      // No base stated means OpenRouter, the same default the fleet's roster
      // gives an openai entry with none (`DEFAULT_API_BASE`); the key name
      // defaults to its pair in the config schema. Recorded in the returned
      // config, so the run's meta and tuple name the base it actually used.
      const apiBase = config.apiBase ?? process.env["OPENAI_BASE_URL"] ?? DEFAULT_API_BASE;
      // Before the variable is even read: a key name and a base are config, and
      // the pair may only be one the provider table holds (runner/src/providers.ts).
      // The fleet refuses such an entry at parse and the store refuses the write;
      // this is the last place a run could still send one, so it refuses to start.
      const keyRefusal = apiKeyRefusal(config.apiKeyEnv, apiBase);
      if (keyRefusal !== null) {
        console.error(`openai driver refuses to start: ${keyRefusal}`);
        process.exit(2);
      }
      const apiKey = process.env[config.apiKeyEnv];
      if (config.model === undefined || apiKey === undefined) {
        console.error(`openai driver needs --model and $${config.apiKeyEnv} set`);
        process.exit(2);
      }
      trajectory.redact(apiKey);
      // Resolved once, here, and handed to both the adapter and the tuple
      // (`comparabilityOf` calls the same function): what the wire carries is
      // what the run records.
      const routing = routingForRun({ ...config, apiBase });
      const adapter = new OpenAiChatAdapter({
        baseUrl: apiBase,
        apiKey,
        apiKeyEnv: config.apiKeyEnv,
        model: config.model,
        ...(config.effort !== undefined ? { effort: config.effort } : {}),
        ...(routing !== null ? { routing } : {}),
        // The run is the conversation: one id for its whole life, resumes
        // included. Sent to OpenCode only (`openCodeSessionHeaders`).
        sessionId: config.runId,
        // Every retry on the record, out of the model's context: a lane's 429s
        // and cut streams are read from the run, not inferred from its latency.
        onRetry: (r) => trajectory.append({ t: "harness", kind: "adapter_retry", ...r }),
      });
      return { config: { ...config, apiBase }, adapter };
    },
  },

  "claude-code": {
    prepare(config, trajectory) {
      // The credential: a var NAME, defaulting to the one the CLI itself knows
      // (a 0.5 run being resumed names it as its lane). Everything below says
      // the CHOSEN name, so an operator reading a refusal is told which of two
      // subscriptions is missing.
      const tokenEnv = config.credentialEnv ?? config.subscription ?? DEFAULT_CLAUDE_TOKEN_ENV;
      if (!isTokenEnvName(tokenEnv)) {
        console.error(`--credential-env ${tokenEnv} is not an environment variable name (it must not be the token itself)`);
        process.exit(2);
      }
      const token = process.env[tokenEnv];
      if (token === undefined || token.trim().length === 0) {
        console.error(
          `--driver claude-code needs $${tokenEnv}.\n` +
            "  generate one with:  claude setup-token\n" +
            `  then put it in .env as ${tokenEnv}=... (.env is gitignored)\n` +
            "  and start the run through infra/run-episode.sh, which exports it for you.",
        );
        process.exit(2);
      }
      trajectory.redact(token);
      // Recorded, so the run names its credential variable rather than leaving
      // a reader to infer the default. The NAME, never the value.
      return { config: { ...config, credentialEnv: tokenEnv } };
    },
    runEpisode: runClaudeEpisode,
  },

  codex: {
    prepare(config) {
      // The credential, by var NAME: its VALUE is a CODEX_HOME directory whose
      // auth.json holds the ChatGPT login (drivers.ts, DEFAULT_CODEX_HOME_ENV).
      // Checked here for the same reason the claude token is: a missing home
      // must fail in a second, naming the variable, not after the sandbox and the
      // game session are up. The directory is never copied and auth.json never read.
      const homeEnv = config.credentialEnv ?? config.subscription ?? DEFAULT_CODEX_HOME_ENV;
      if (!isTokenEnvName(homeEnv)) {
        console.error(`--credential-env ${homeEnv} is not an environment variable name (for codex it names the var holding a CODEX_HOME path)`);
        process.exit(2);
      }
      const home = process.env[homeEnv];
      if (!homeLooksLoggedIn(home)) {
        console.error(
          `--driver codex needs $${homeEnv} to name a Codex home directory containing auth.json` +
            (home === undefined || home.trim().length === 0 ? " (it is unset)." : ` (${home} has none).`) +
            "\n  log in once with:  codex login   (a ChatGPT subscription; the login lands in ~/.codex/auth.json)\n" +
            `  then put the directory in .env as ${homeEnv}=/home/<you>/.codex (.env is gitignored)\n` +
            "  and start the run through infra/run-episode.sh, which exports it for you.\n" +
            "  One directory per subscription, shared by its runs — never a per-run copy: a copied\n" +
            "  refresh token is spent by whichever process refreshes first.",
        );
        process.exit(2);
      }
      // `none`/`minimal` are not Codex levels; refused by name, never mapped.
      const refusal = codexEffortRefusal(config.effort);
      if (refusal !== null) {
        console.error(refusal);
        process.exit(2);
      }
      if (config.model === undefined) {
        console.error("--driver codex needs --model (e.g. gpt-6-astra, gpt-5.5 — the ChatGPT catalogue's ids)");
        process.exit(2);
      }
      return { config: { ...config, credentialEnv: homeEnv } };
    },
    runEpisode: runCodexEpisode,
  },

  pi: {
    prepare(config, trajectory) {
      // The openai driver's key rule, before the variable is read: the pair is
      // config, and only one the provider table holds may be sent.
      const apiBase = config.apiBase;
      const keyRefusal = apiBase === undefined ? null : apiKeyRefusal(config.apiKeyEnv, apiBase);
      if (keyRefusal !== null) {
        console.error(`pi driver refuses to start: ${keyRefusal}`);
        process.exit(2);
      }
      const apiKey = process.env[config.apiKeyEnv];
      if (config.model === undefined || apiKey === undefined || apiKey.length === 0 || apiBase === undefined) {
        console.error(`--driver pi needs --model, --api-base and $${config.apiKeyEnv} set`);
        process.exit(2);
      }
      // A key whose provider pi has no built-in for, refused by name.
      const provider = piProviderOf(config.apiKeyEnv);
      if ("refusal" in provider) {
        console.error(`pi driver refuses to start: ${provider.refusal}`);
        process.exit(2);
      }
      // `ultra` is not a pi level; refused, never mapped.
      const effort = piEffortRefusal(config.effort);
      if (effort !== null) {
        console.error(effort);
        process.exit(2);
      }
      trajectory.redact(apiKey);
      // Recorded as the run will use it: the base the launch resolved.
      return { config: { ...config, apiBase } };
    },
    runEpisode: runPiEpisode,
  },

  stub: {
    prepare(config) {
      if (config.stubScript === undefined) {
        console.error("--driver stub requires --stub <script.json>");
        process.exit(2);
      }
      return { config, adapter: StubAdapter.fromScriptFile(config.stubScript) };
    },
  },

  // Never launched here: an external agent drives the stack itself (`mcp.ts`
  // by hand, or a campaign arm's own command), and this runner records what
  // drove it rather than driving it.
  external: {
    prepare() {
      console.error(
        "driver external is an agent loop that is not ours: this runner does not launch it. Drive the stack with it over `bun runner/src/mcp.ts --agent-name … --agent-version … --model …`, or give a probe-campaign arm its own command.",
      );
      process.exit(2);
    },
    // A scaffold's episode is its own; this one's is the agent's, never ours.
    runEpisode() {
      throw new Error("driver external is never launched by this runner");
    },
  },

  module: {
    prepare(config, _trajectory, inputs) {
      // A seeded workspace with no model behind it (`module-adapter.ts`): no
      // key, no credential. run.ts has already refused a launch without a
      // seed or an entry routine, before anything was written.
      const launch = inputs?.module;
      if (launch === undefined || config.seed === undefined) throw new Error("the module driver was prepared without its seed; run.ts reads it first");
      const adapter = new ModuleAloneAdapter({
        seed: seedRefOf(config.seed),
        start: launch.start,
        runId: config.runId ?? "",
        race: config.race,
        class: config.class,
        character: config.character,
      });
      return { config, adapter };
    },
  },

  reference: {
    prepare(config, _trajectory, inputs) {
      // The scripted reference: its route through `run_snippet`, in this run's
      // sandbox and session like any model (`reference-adapter.ts`). No key, no
      // credential; `resolveReferenceLaunch` has already loaded the program, checked
      // the start and named the model, and refused the launch without it.
      const program = inputs?.reference;
      if (program === undefined) throw new Error("the reference driver was prepared without its program; run.ts loads it first (resolveReferenceLaunch)");
      const adapter = new ReferenceAdapter({
        program,
        snippetTimeoutMs: config.snippetTimeoutMs,
        race: config.race,
        class: config.class,
      });
      return { config, adapter };
    },
  },
};
