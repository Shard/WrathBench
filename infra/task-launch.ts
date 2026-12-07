/**
 * A scored task episode's launch file, as the fleet writes it
 * (`runner/src/task-episodes.ts`): the pinned definition the id names, plus
 * the hash of how the party will be staged — the definition's scenario, each
 * member's loadout at the staged level, and what the stager's own builders
 * write and do with them (`infra/fixtures/staged-state.ts`). The run stamps
 * both as comparability keys (`comparability.ts`, `task`), so a change to any
 * of it splits the episode's group instead of pooling across it, without
 * anyone having to remember a version number.
 */

import { canonicalJson, type CampaignDefinition } from "../runner/src/campaign-def";
import { taskFileOf, type CampaignFile } from "../runner/src/campaign-file";
import type { TaskEpisodeId } from "../runner/src/episodes";
import { stagedLoadout, type Loadout } from "./fixtures/loadouts";
import { stagedState, type StagedState } from "./fixtures/staged-state";
import { SCENARIOS, type Scenario } from "./fixtures/scenarios";

/**
 * The staged state (`stagedState`) of the scored Deadmines groups, both ids,
 * as `stateDigest` gives it: their state as the stager stages it when the
 * state entered the hash, and the one state the hash leaves out, so their
 * staging hash stays `sha256:cbaccd62b7f6e2b1` (infra/task-episodes-fleet.test.ts).
 * That pin predates the rested login, which the hash never saw, so attempts
 * staged before and after it share the hash; this constant includes it.
 *
 * Why the exception, and why it is safe. The hash once covered the scenario
 * and the loadouts alone, and the scored groups' runs are stamped with that;
 * hashing the state for every definition would split them. Leaving out a
 * state equal to this one loses nothing: such a state is known exactly, so
 * two hashes are still equal only where the scenario, the loadouts and the
 * state all are. Every other state is hashed whole, a raid's or a bracket's
 * from its first definition.
 *
 * And so any change to how the Deadmines party is staged (its money, the
 * rested login, the skill cap, a statement's text) moves its digest off this
 * constant, the state enters the hash, and the scored groups' pin test fails.
 * That is a split of a scored group, which is the operator's decision: either
 * the change is reverted, or the operator takes the split and the pins move.
 * Only a change shown to leave the staged character exactly as it was (a
 * statement reworded, nothing written differently) may update this constant
 * in its place, and that says so in its commit.
 */
export const DEADMINES_STAGED_STATE = "sha256:3cbceafc9782f45d";

/** `sha256:<16 hex>` over a value's canonical JSON. */
function digest(v: unknown): string {
  return `sha256:${new Bun.CryptoHasher("sha256").update(canonicalJson(v)).digest("hex").slice(0, 16)}`;
}

/** A staged state's digest, as `DEADMINES_STAGED_STATE` holds one. */
export function stateDigest(state: StagedState): string {
  return digest(state);
}

/** What the staging hash is taken over; `staged` absent exactly when the state is the scored Deadmines groups' (`DEADMINES_STAGED_STATE`). */
export type StagingInputs = {
  scenario: { name: string; level: number; def: Scenario };
  loadouts: Loadout[];
  staged?: StagedState;
};

/**
 * What a definition's staging hash covers: the scenario it stages (its
 * spots, homebind and keys), every member's loadout at the staged level as
 * the stager resolves it (`stagedLoadout`: a bracket's, a level's extension,
 * a raid's, with its riding kit, practised skills, glyphs, gear, bags,
 * supplies and money), in member order, and what the stager writes and does
 * with them (`stagedState`). Throws when the build has no scenario or
 * loadout for one, which the tests hold never to be the case for a task
 * episode: that launch could not be staged at all.
 */
export function stagingInputs(def: CampaignDefinition): StagingInputs {
  const start = def.start;
  if (start === undefined || start === "fresh" || def.party === undefined) throw new Error(`${def.id}: not a staged party`);
  const scenario = (SCENARIOS as Record<string, Scenario>)[start.staged];
  if (scenario === undefined) throw new Error(`${def.id}: no scenario ${start.staged} in this build`);
  const loadouts = def.party.members.map((m) => {
    const l = stagedLoadout(m, start.level);
    if (typeof l === "string") throw new Error(`${def.id}: member ${m.id}: ${l}`);
    return l;
  });
  return inputsOf(start.staged, start.level, scenario, loadouts);
}

/** `stagingInputs` once the scenario and the loadouts are resolved: the state built from them, and left out only when it is the scored Deadmines groups'. */
export function inputsOf(name: string, level: number, scenario: Scenario, loadouts: Loadout[]): StagingInputs {
  const staged = stagedState(name, scenario, level, loadouts);
  return { scenario: { name, level, def: scenario }, loadouts, ...(stateDigest(staged) === DEADMINES_STAGED_STATE ? {} : { staged }) };
}

/** `sha256:<16 hex>` over a definition's staging inputs (`stagingInputs`). */
export function stagingHash(def: CampaignDefinition): string {
  return hashStagingInputs(stagingInputs(def));
}

/** The staging hash of inputs as `stagingInputs` gives them. */
export function hashStagingInputs(inputs: StagingInputs): string {
  return digest(inputs);
}

/** The launch file a fresh attempt of `episode` takes, before the spawn adds its party or fan-out half. */
export function taskLaunchFile(episode: TaskEpisodeId): CampaignFile {
  const file = taskFileOf(episode);
  return { ...file, staging: stagingHash(file.definition) };
}
