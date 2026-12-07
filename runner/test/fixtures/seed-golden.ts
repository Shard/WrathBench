/**
 * The launch matrix the seed's golden test stamps (`seed.test.ts`): one config
 * of each shape a run is launched in today, and what the tuple and the
 * condition key say about it. The golden file beside it
 * (`seed-golden.json`) was written from this matrix before the seed existed,
 * so an unseeded run's tuple is pinned to the bytes it had then.
 *
 * The prompt hash and its length are left out of the golden: they move with
 * every in-series prompt patch, which is not this file's business. That the
 * seed never moves them is asserted on its own.
 */

import { comparabilityOf } from "../../src/comparability";
import { harnessSeries, type Comparability } from "../../src/comparability-tuple";
import { loadRunConfig, type RunConfig } from "../../src/config";
import { configFromArgs } from "../../src/run";
import { campaignFileOf, writeCampaignFile } from "../../src/campaign-file";
import { conditionKey } from "../../../viewer/condition";
import { definition, joined } from "./campaigns";

const SERVING = { weights: "qwen-27b", quant: "q4", runtime: "omlx" };

/** A probe campaign's square, as a fresh launch reads it from its file. */
function probeConfig(dir: string, args: string[], armArgs: string[] = []): RunConfig {
  const def = definition({ id: "golden", arms: [{ id: "base", ...(armArgs.length > 0 ? { args: armArgs } : {}) }] });
  const pub = joined([def], {}).definitions[0]!;
  const file = writeCampaignFile(dir, campaignFileOf(pub, "a", "base"));
  return configFromArgs([...args, "--campaign-file", file, "--run-id", "golden", "--runs-dir", dir, "--token", "0123456789abcdef0123456789abcdef", "--account", "PROBE", ...armArgs], {});
}

/** Every launch shape the golden covers, by name. */
export function goldenConfigs(dir: string): Record<string, RunConfig> {
  const base = { runId: "golden", token: "0123456789abcdef0123456789abcdef", account: "RUNNER1", moduleUrl: "http://127.0.0.1:9" };
  return {
    e90: loadRunConfig({ ...base, driver: "openai", model: "fixture/golden-model", episode: "e90", race: 1, class: 2, loop: "program", yield: true }),
    "e90-claude-code": loadRunConfig({ ...base, driver: "claude-code", model: "sonnet", episode: "e90", race: 1, class: 2, loop: "program", yield: true, compactWindow: "300k" }),
    e360: loadRunConfig({ ...base, driver: "codex", model: "fixture/golden-codex", effort: "high", episode: "e360", race: 3, class: 2, loop: "program" }),
    freeplay: loadRunConfig({ ...base, driver: "openai", model: "fixture/golden-model", episode: "freeplay", maxToolCallsPerEpisode: null, loop: "program", yield: true }),
    "freeplay-nowiki": loadRunConfig({ ...base, driver: "openai", model: "fixture/golden-model", episode: "freeplay", wiki: false, loop: "program", yield: true }),
    "freeplay-coords": loadRunConfig({ ...base, driver: "openai", model: "fixture/golden-model", episode: "freeplay", wikiCoords: true, loop: "program", yield: true }),
    "freeplay-local": loadRunConfig({ ...base, driver: "openai", model: "fixture/golden-local", apiBase: "http://127.0.0.1:8000/v1", episode: "freeplay", serving: SERVING, loop: "program", yield: true }),
    "freeplay-routed": loadRunConfig({ ...base, driver: "openai", model: "fixture/golden-model", episode: "freeplay", routing: { provider: "deepseek", allowFallbacks: false }, loop: "program", yield: true }),
    "probe-snippet": probeConfig(dir, ["--driver", "openai", "--model", "fixture/golden-model", "--loop", "snippet"]),
    "probe-program": probeConfig(dir, ["--driver", "openai", "--model", "fixture/golden-model"]),
    "probe-wake-on-result": probeConfig(dir, ["--driver", "claude-code", "--model", "haiku"], ["--wake-on-result", "true"]),
    stub: loadRunConfig({ ...base, driver: "stub", stubScript: "stub.json" }),
  };
}

/** The stub launches whose first-turn notices the golden pins (`stub-launch.ts`), as argv. */
export function goldenLaunches(dir: string): Record<string, string[]> {
  const def = definition({ id: "golden", cells: [{ id: "a", race: 3, class: 2 }], arms: [{ id: "base" }] });
  const pub = joined([def], {}).definitions[0]!;
  const file = writeCampaignFile(dir, campaignFileOf(pub, "a", "base"));
  return {
    "fresh-snippet": ["--race", "3", "--class", "2"],
    "fresh-program": ["--race", "3", "--class", "2", "--loop", "program"],
    "probe-program": ["--campaign-file", file, "--loop", "program"],
  };
}

/** What the golden pins of one config: the tuple but its prompt hash and length, and the condition key. */
export function goldenOf(config: RunConfig): { tuple: Omit<Comparability, "promptHash" | "promptChars">; condition: string } {
  const { promptHash: _h, promptChars: _c, ...tuple } = comparabilityOf(config, "0.6.0-golden", null, null);
  const condition = conditionKey({ series: harnessSeries(tuple.harnessVersion), episode: tuple.episode ?? null, harness: tuple.harness, tuple: tuple as never });
  return { tuple, condition };
}
