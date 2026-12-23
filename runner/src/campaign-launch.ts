/**
 * A fresh probe launch, resolved from its campaign file.
 *
 * The rule (operator decision, 2026-10-09): a `probing` run exists only as a
 * cell of a published, versioned campaign definition. Every way a run starts —
 * the fleet, `infra/run-episode.sh`, a `kubectl exec`, a run pod on another
 * image — ends in `run.ts`, so this is where it is enforced:
 *
 * - `--episode probing` needs `--campaign-file <path>`, a `campaign.json`
 *   (`campaign-file.ts`) naming the definition, the cell and the arm;
 * - `--campaign-file` with another episode is refused, and so is `--ref`
 *   without one;
 * - the run's shape comes from the file and nowhere else, so every flag that
 *   would set part of it is refused — a different shape is a new version, not
 *   a launch flag. An arm's own args were checked against the same list when
 *   the definition was published.
 *
 * A definition whose start is staged runs on a character the operator's
 * stager made before the launch: the launch names it (`--character`), and a
 * party member's must be the one its definition names for it. `--character`
 * means nothing anywhere else — a fresh start's name is the model's — so it is
 * refused on every other launch. A one-agent arm (`arms[].agents: 1`) runs
 * every member's staged character on one run: its grant (`RunConfig.fanout`)
 * comes from the campaign file's `fanout` half, and it names no `--character`,
 * since no one character is the run. A solo staged start (`start.kit`, no
 * party) names the character the fleet named and staged, from the file's
 * `solo` half, and stamps its start as labels (`config.start`).
 *
 * Fresh launches only. A `--resume` reloads the run's own stored config and
 * never comes through here.
 */

import { launchedDefinition, readCampaignFile, CampaignFileError, type CampaignFile } from "./campaign-file";
import { armTakesModule, campaignRef, cellDimensions, isOneAgentArm, soloStartOf } from "./campaign-def";
import { fanoutConfigOf, partyConfigOf, startLabelOf, type PartyMember } from "./party";
import { isArenaEpisode, isTaskEpisode } from "./episodes";
import { PROBE_SHAPE_FLAGS } from "./run-flags";

/** A launch the rule refuses. The message is the operator's whole notice. */
export class CampaignLaunchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CampaignLaunchError";
  }
}

/** The environment variable a run pod's launcher names the requested image in. */
export const RUN_IMAGE_ENV = "WRATHBENCH_RUN_IMAGE";

/**
 * The raw config fields a campaign launch contributes, or null when the
 * launch names no campaign file and is not a probe. Throws
 * `CampaignLaunchError` for every launch the rule refuses.
 */
export function campaignLaunch(
  args: Readonly<Record<string, string | boolean>>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, unknown> | null {
  const path = args["campaign-file"];
  const episode = args["episode"];
  if (path === undefined) {
    if (typeof episode === "string" && isTaskEpisode(episode)) {
      throw new CampaignLaunchError(
        `--episode ${episode} starts on a staged party the fleet's roster puts in place, and launches with the file it writes (--campaign-file); it is never launched by hand`,
      );
    }
    if (episode === "probing") {
      throw new CampaignLaunchError(
        "--episode probing needs --campaign-file <path>: a probe is a cell of a published campaign definition " +
          "(by hand: bun wb run episode --campaign <id>@<version> --cell <id> [--arm <id>], which writes the file from the store)",
      );
    }
    if (args["ref"] !== undefined) throw new CampaignLaunchError("--ref records the roster entry a campaign launch was made as; pass it with --campaign-file");
    if (args["character"] !== undefined) {
      throw new CampaignLaunchError(
        "--character launches on a character the operator staged, which only a campaign whose start is staged has; a fresh start's name is the model's to choose",
      );
    }
    return null;
  }
  if (typeof path !== "string") throw new CampaignLaunchError("--campaign-file takes the path of a campaign.json");
  let file: CampaignFile;
  try {
    file = readCampaignFile(path);
  } catch (err) {
    if (err instanceof CampaignFileError) throw new CampaignLaunchError(`--campaign-file ${err.message}`);
    throw err;
  }
  // A task episode's file is that episode's and nothing else's; every other
  // file is a probe's. Either way the launch says which, and the two agree.
  const fileEpisode = file.episode ?? "probing";
  if (episode !== undefined && episode !== fileEpisode) {
    throw new CampaignLaunchError(
      file.episode !== undefined
        ? `--campaign-file holds the pinned definition of --episode ${file.episode}, not --episode ${String(episode)}`
        : `--campaign-file is a probe: it runs --episode probing, not --episode ${String(episode)}`,
    );
  }
  if (file.episode !== undefined && episode === undefined) {
    throw new CampaignLaunchError(`--campaign-file holds the pinned definition of --episode ${file.episode}; name it with --episode ${file.episode}`);
  }
  const ref = file.episode ?? `${file.campaign}@${file.version}`;
  const shape = PROBE_SHAPE_FLAGS.filter((f) => args[f] !== undefined);
  if (shape.length > 0) {
    throw new CampaignLaunchError(
      `${ref} takes the run's shape from its campaign file; ${shape.map((f) => `--${f}`).join(", ")} ` +
        `${shape.length === 1 ? "is" : "are"} not ${shape.length === 1 ? "a flag" : "flags"} a probe may set — a different shape is a new version`,
    );
  }
  const rosterRef = args["ref"];
  if (rosterRef !== undefined && (typeof rosterRef !== "string" || rosterRef.length === 0)) {
    throw new CampaignLaunchError("--ref takes the roster name the launch was made as");
  }
  // A pinned arm names the build it measures. A process the launcher did not
  // start in that image would run the fleet's own build under the arm's name,
  // which is the silent mismeasure arms exist to rule out.
  const image = env[RUN_IMAGE_ENV];
  if (file.arm.image !== undefined && (image === undefined || image.length === 0)) {
    throw new CampaignLaunchError(
      `arm ${file.arm.id} of ${ref} pins image ${file.arm.image}, and this process was not launched in it ($${RUN_IMAGE_ENV} is unset) — a pinned arm runs in a run pod`,
    );
  }
  // An arm that takes an assigned module runs one only: the fleet names it
  // with --seed and writes it beside the run as seed.json (`seed.ts`).
  if (armTakesModule(file.arm) && args["seed"] === undefined) {
    throw new CampaignLaunchError(`arm ${file.arm.id} of ${ref} takes an assigned module: launch it with --seed <id>@<hash12>, its module written beside the run as seed.json`);
  }
  const def = file.definition;
  const staged = def.start !== undefined && def.start !== "fresh";
  const character = args["character"];
  if (isOneAgentArm(def, file.arm)) {
    if (character !== undefined) {
      throw new CampaignLaunchError(`arm ${file.arm.id} of ${campaignRef(def)} is one agent driving the whole party, whose characters its campaign file names; --character is a party member's`);
    }
    if (file.fanout === undefined) {
      throw new CampaignLaunchError(`arm ${file.arm.id} of ${campaignRef(def)} drives a party's staged characters, and this campaign file names none — it launches through the fleet's roster`);
    }
    if (isArenaEpisode(file.episode) && file.arena === undefined) {
      throw new CampaignLaunchError(`--episode ${file.episode} is one side of a match, and this campaign file names none — two sides launch together through the fleet's roster`);
    }
    const dims = cellDimensions(launchedDefinition(file), file.cell);
    return {
      ...probeStamp(file, rosterRef),
      race: dims.race,
      class: dims.class,
      watchdogs: dims.watchdogs,
      maxToolCallsPerEpisode: dims.maxToolCalls,
      wikiCoords: dims.wikiCoords,
      wiki: dims.wiki,
      ...steering(file, dims.objective),
      ...(dims.stopAtLevel !== undefined ? { stopAtLevel: dims.stopAtLevel } : {}),
      ...(dims.end !== undefined ? { end: dims.end } : {}),
      // The grant, and every staged character with where it lives.
      fanout: fanoutConfigOf(file.fanout),
      ...(file.arena !== undefined ? { arena: file.arena } : {}),
    };
  }
  if (!staged && character !== undefined) {
    throw new CampaignLaunchError(`${campaignRef(def)} starts fresh, on a character the model names and creates; --character is for a staged start`);
  }
  if (staged && (typeof character !== "string" || character.length === 0)) {
    throw new CampaignLaunchError(`${campaignRef(def)} starts on a staged character: name it with --character <name>`);
  }
  // A solo staged start's character is the one the fleet named and staged on
  // the account it drew, both in the file's solo half; its start is stamped
  // as labels.
  const solo = soloStartOf(def);
  if (solo !== null) {
    if (file.solo === undefined) {
      throw new CampaignLaunchError(`${campaignRef(def)} starts on a character the fleet's roster stages alone, and this campaign file names none — it launches through the fleet's roster`);
    }
    if (character !== file.solo.character) {
      throw new CampaignLaunchError(`--character ${String(character)}: ${campaignRef(def)}'s character for this launch is staged as ${file.solo.character}`);
    }
    if (typeof args["account"] === "string" && args["account"].toUpperCase() !== file.solo.account.toUpperCase()) {
      throw new CampaignLaunchError(`--account ${args["account"]}: the character is staged on ${file.solo.account}`);
    }
  }
  let member: PartyMember | undefined;
  if (def.party !== undefined) {
    const launch = file.party;
    if (launch === undefined) {
      throw new CampaignLaunchError(`${campaignRef(def)} is a party of ${def.party.size}, and this campaign file names no member — a party launches through the fleet's roster`);
    }
    member = def.party.members.find((m) => m.id === launch.member);
    if (member === undefined) throw new CampaignLaunchError(`--campaign-file: ${launch.member} is not a member of ${campaignRef(def)}'s party`);
    if (character !== member.character) {
      throw new CampaignLaunchError(`--character ${String(character)}: member ${member.id} of ${campaignRef(def)} is staged as ${member.character}`);
    }
  }
  const dims = cellDimensions(def, file.cell, member);
  return {
    ...probeStamp(file, rosterRef),
    race: dims.race,
    class: dims.class,
    watchdogs: dims.watchdogs,
    maxToolCallsPerEpisode: dims.maxToolCalls,
    wikiCoords: dims.wikiCoords,
    wiki: dims.wiki,
    ...steering(file, dims.objective),
    ...(dims.stopAtLevel !== undefined ? { stopAtLevel: dims.stopAtLevel } : {}),
    ...(dims.end !== undefined ? { end: dims.end } : {}),
    // Only on a staged start, so every fresh probe's config is what it was.
    ...(staged ? { character } : {}),
    ...(def.party !== undefined && file.party !== undefined ? { party: partyConfigOf(def.party, file.party) } : {}),
    ...(solo !== null && file.solo !== undefined ? { start: startLabelOf(solo, file.solo) } : {}),
  };
}

/**
 * Where the definition's text goes: a probe's is an operator objective, which
 * is what makes it unscored; a task episode's is the directive its id pins
 * (`RunConfig.directive`), rendered through the same block and bytes but
 * never an objective, so the run stays scored.
 */
function steering(file: CampaignFile, text: string | undefined): Record<string, unknown> {
  if (text === undefined) return {};
  return file.episode !== undefined ? { directive: text } : { objective: text };
}

/**
 * What every probe launch stamps: the campaign, its version and hash, the
 * cell, the arm, and the roster name it was launched as. A task episode's
 * launch stamps its episode id and the roster name only: it is no campaign's
 * square, and its definition is the id's.
 */
function probeStamp(file: CampaignFile, rosterRef: string | boolean | undefined): Record<string, unknown> {
  if (file.episode !== undefined) {
    return {
      episode: file.episode,
      task: { definition: file.hash, ...(file.staging !== undefined ? { staging: file.staging } : {}) },
      ...(typeof rosterRef === "string" ? { ref: rosterRef } : {}),
    };
  }
  return {
    episode: "probing",
    campaign: file.campaign,
    campaignVersion: file.version,
    campaignHash: file.hash,
    cell: file.cell.id,
    arm: file.arm.id,
    ...(typeof rosterRef === "string" ? { ref: rosterRef } : {}),
  };
}
