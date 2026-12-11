/**
 * A solo staged start's launch half, as the fleet's spawn writes it into the
 * run's campaign file (`runner/src/party.ts`, "solo staged"): the eval-pool account the
 * attempt drew, the character's name (derived from the run id, as the module
 * alone derives one), the start spot the attempt draws, and the staging's
 * hash.
 *
 * The spot is drawn by the attempt's ordinal, so attempt k of every arm and
 * every assignment of a definition starts on the same spot: a paired design,
 * stamped on the run (`config.start.spot`), with no randomness of its own.
 *
 * The hash covers how the character is staged and nothing else: the scenario
 * as this build holds it (every spot included), the kit, what the kit wears
 * (a `loadout` kit's loadout at the level as the stager resolves it), and the
 * statements the stager writes for each spot. A change to any of it moves the
 * hash, so a suite comparing scenarios refuses to pool runs across it. It is
 * a label on the run, never a comparability key.
 */

import { canonicalJson, soloStartOf, type CampaignCell, type CampaignDefinition } from "../runner/src/campaign-def";
import { derivedCharacterName } from "../runner/src/character-name";
import type { SoloLaunch } from "../runner/src/party";
import { buildRestedStatements, buildStatements, renderStatement } from "./fixtures/apply";
import { partyScenario, soloLoadout } from "./fixtures/loadouts";
import { SCENARIOS, type Scenario } from "./fixtures/scenarios";
import { creationScenario, soloSpotCount } from "./fixtures/staged-state";

/** A guid no character has: the statements are hashed for their shape, not for a character. */
const NO_GUID = 0;

/** `sha256:<16 hex>` over a value's canonical JSON. */
function digest(v: unknown): string {
  return `sha256:${new Bun.CryptoHasher("sha256").update(canonicalJson(v)).digest("hex").slice(0, 16)}`;
}

/** The scenario a solo staged definition names, or why this build cannot stage it. */
export function soloScenarioOf(def: CampaignDefinition): { name: string; scenario: Scenario } | string {
  const start = soloStartOf(def);
  if (start === null) return `${def.id}@${def.version} has no solo staged start`;
  const scenario = (SCENARIOS as Record<string, Scenario>)[start.staged];
  if (scenario === undefined) return `${def.id}@${def.version}: no scenario ${start.staged} in this build`;
  return { name: start.staged, scenario };
}

/**
 * What the solo staging hash is taken over, for one cell of a solo staged
 * definition. Throws when this build cannot stage it (no scenario, no
 * loadout), which the definitions' own test holds never to be so for a
 * checked-in definition.
 */
export function soloStagingInputs(def: CampaignDefinition, cell: Pick<CampaignCell, "race" | "class">): unknown {
  const start = soloStartOf(def)!;
  const found = soloScenarioOf(def);
  if (typeof found === "string") throw new Error(found);
  const { name, scenario } = found;
  const spots = Array.from({ length: soloSpotCount(scenario) }, (_, i) => i);
  if (start.kit === "creation") {
    return {
      kit: start.kit,
      scenario: { name, level: start.level, def: scenario },
      statements: spots.map((i) => [...buildStatements(NO_GUID, creationScenario(scenario, i)), ...buildRestedStatements(NO_GUID)].map(renderStatement)),
    };
  }
  const loadout = soloLoadout(cell, start.level);
  if (typeof loadout === "string") throw new Error(`${def.id}@${def.version}: ${loadout}`);
  return {
    kit: start.kit,
    scenario: { name, level: start.level, def: scenario },
    loadout,
    statements: spots.map((i) => buildStatements(NO_GUID, partyScenario(loadout, [], scenario, start.level, i)).map(renderStatement)),
  };
}

/** `sha256:<16 hex>` over a cell's solo staging inputs. */
export function soloStagingHash(def: CampaignDefinition, cell: Pick<CampaignCell, "race" | "class">): string {
  return digest(soloStagingInputs(def, cell));
}

/** The spot attempt `attempt` (1-based) of a definition draws: its ordinal over the scenario's spots. */
export function soloSpotOf(def: CampaignDefinition, attempt: number | undefined): number {
  const found = soloScenarioOf(def);
  const n = typeof found === "string" ? 1 : soloSpotCount(found.scenario);
  return (Math.max(1, attempt ?? 1) - 1) % n;
}

/** The launch half a fresh solo staged attempt is spawned with. */
export function soloLaunchOf(def: CampaignDefinition, cell: Pick<CampaignCell, "race" | "class">, o: { runId: string; account: string; attempt: number | undefined }): SoloLaunch {
  return {
    account: o.account,
    character: derivedCharacterName(o.runId, 0),
    spot: soloSpotOf(def, o.attempt),
    staging: soloStagingHash(def, cell),
  };
}
