#!/usr/bin/env bun
/**
 * `runs/<id>/campaign.json`: the snapshot of a published campaign a probe run
 * follows, and the only campaign input `run.ts` takes (`--campaign-file`).
 *
 * The file names the campaign, its version and hash, where the definition was
 * published from, the cell and the arm this run is, and the whole definition.
 * It is written before the run starts — by the fleet's roster for a fleet
 * launch, by this module's CLI for a hand launch through
 * `infra/run-episode.sh` — and read by the run for its shape and by the
 * supervisor when it rebuilds a paused probe's job. So a paused run resumes on
 * its own arm, never on a later definition, and a run pod needs no access to
 * the config store.
 *
 * Writing it creates the run directory before the run does. A directory that
 * holds nothing but launch files (`LAUNCH_FILES`) is therefore still free for a
 * fresh launch: the runner and the roster both treat it as unused, and the next
 * launch onto it overwrites the file. Anything else in it is a run.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { holdsOnlyLaunchFiles } from "./launch-files";
import { join } from "node:path";
import { z } from "zod";
import {
  armOf,
  campaignHash,
  isOneAgentArm,
  campaignRef,
  soloStartOf,
  campaignSourceSchema,
  canonicalJson,
  cellOf,
  issuesOf,
  parseCampaignRef,
  campaignDefinitionSchema,
  type CampaignArm,
  type CampaignCell,
  type CampaignDefinition,
} from "./campaign-def";
import type { PublishedCampaign } from "./campaigns";
import { fanoutLaunchProblem, fanoutLaunchSchema, partyLaunchProblem, partyLaunchSchema, soloLaunchSchema, type FanoutLaunch, type PartyLaunch, type SoloLaunch } from "./party";
import { arenaLaunchSchema, sideDefinition, type ArenaLaunch } from "./arena-episode";
import { isArenaEpisode, TASK_EPISODE_IDS, type TaskEpisodeId } from "./episodes";
import { taskDefinition, taskHash } from "./task-episodes";

/** The file a probe's run directory holds; one of the `LAUNCH_FILES`. */
export const CAMPAIGN_FILE = "campaign.json";

export const campaignFileSchema = z
  .object({
    campaign: z.string().min(1),
    version: z.number().int().positive(),
    hash: z.string().min(1),
    /** Where a published definition came from; absent on a task episode's file, whose definition is the build's own. */
    source: campaignSourceSchema.optional(),
    /**
     * A scored task episode's launch (`task-episodes.ts`): the id whose pinned
     * definition the file holds. Absent on every probe's file.
     */
    episode: z.enum(TASK_EPISODE_IDS).optional(),
    /** A task episode's staging fixtures, hashed by the fleet that wrote the file (`stagingHash`). */
    staging: z.string().regex(/^sha256:[0-9a-f]{16}$/).optional(),
    cell: z.unknown(),
    arm: z.unknown(),
    definition: campaignDefinitionSchema,
    /** A party member's launch: the party id, which member this run is, and every member's run. */
    party: partyLaunchSchema.optional(),
    /** A one-agent arm's launch: every member's character, all on this one run. */
    fanout: fanoutLaunchSchema.optional(),
    /** A solo staged start's launch: the drawn account, the character's name, the drawn spot and the staging hash. */
    solo: soloLaunchSchema.optional(),
    /** One side of an arena match (`arenaLaunchSchema`). */
    arena: arenaLaunchSchema.optional(),
  })
  .strict();

/** What `campaign.json` holds, checked: the cell and arm are the definition's own. */
export interface CampaignFile {
  campaign: string;
  version: number;
  hash: string;
  /** Absent only on a task episode's file (`episode`). */
  source?: z.infer<typeof campaignSourceSchema>;
  /**
   * A scored task episode's file: the run is that episode, stamped with its
   * id and no campaign, and its definition is the one the id pins. Absent on
   * every probe's file.
   */
  episode?: TaskEpisodeId;
  /** A task episode's staging fixtures' hash: the scenario and the members' loadouts the stager applies. */
  staging?: string;
  cell: CampaignCell;
  arm: CampaignArm;
  definition: CampaignDefinition;
  /**
   * A party definition's launch half, one per member (`party.ts`): absent on
   * every file that is not a party member's. A file of a party definition
   * without it is a square's file before the spawn has placed its members.
   */
  party?: PartyLaunch;
  /**
   * A one-agent arm's launch half (`party.ts`, `FanoutLaunch`): absent on
   * every other file. A one-agent arm's file without it is a square's file
   * before the spawn has placed its characters.
   */
  fanout?: FanoutLaunch;
  /**
   * A solo staged start's launch half (`party.ts`, "solo staged"): absent on every
   * other file. A solo staged definition's file without it is a square's file
   * before the spawn has drawn its account and named its character.
   */
  solo?: SoloLaunch;
  /** An arena run's half of its match: absent on every other episode's file, and on an arena one before the match job has paired it. */
  arena?: ArenaLaunch;
}

/** The definition as this file's run plays it: an arena side's own names in it (`sideDefinition`). */
export function launchedDefinition(f: Pick<CampaignFile, "definition" | "arena">): CampaignDefinition {
  return sideDefinition(f.definition, f.arena?.side);
}

/** A campaign file that cannot be built or read. The message is the operator's whole notice. */
export class CampaignFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CampaignFileError";
  }
}

/**
 * The file for one (cell, arm) of a published definition. `arm` may be
 * omitted only when the definition has exactly one.
 */
export function campaignFileOf(published: PublishedCampaign, cellId: string, armId?: string): CampaignFile {
  const def = published.def;
  const cell = cellOf(def, cellId);
  if (cell === undefined) {
    throw new CampaignFileError(`${cellId} is not a cell of ${published.ref} (one of: ${def.cells.map((c) => c.id).join(", ")})`);
  }
  let arm: CampaignArm | undefined;
  if (armId === undefined) {
    if (def.arms.length !== 1) {
      throw new CampaignFileError(`${published.ref} has ${def.arms.length} arms; name one (${def.arms.map((a) => a.id).join(", ")})`);
    }
    arm = def.arms[0];
  } else {
    arm = armOf(def, armId);
  }
  if (arm === undefined) {
    throw new CampaignFileError(`${armId} is not an arm of ${published.ref} (one of: ${def.arms.map((a) => a.id).join(", ")})`);
  }
  return { campaign: def.id, version: def.version, hash: published.hash, source: published.source, cell, arm, definition: def };
}

/**
 * The launch file for a scored task episode (`task-episodes.ts`): its pinned
 * definition, its one cell and arm, and the episode id in place of a
 * publish's provenance. The fleet's spawn adds the party or fan-out half, as
 * for a probe of the same shape.
 */
export function taskFileOf(episode: TaskEpisodeId): CampaignFile {
  const def = taskDefinition(episode);
  return { campaign: def.id, version: def.version, hash: taskHash(episode), episode, cell: def.cells[0]!, arm: def.arms[0]!, definition: def };
}

/**
 * Parse a campaign file's JSON and check it holds together: the hash is its
 * definition's, and the cell and arm are the definition's own, exactly. A
 * file that disagrees with itself was edited by hand, and a run that followed
 * it would be stamped with a definition it did not run.
 */
export function parseCampaignFile(raw: unknown, where = CAMPAIGN_FILE): CampaignFile {
  const parsed = campaignFileSchema.safeParse(raw);
  if (!parsed.success) throw new CampaignFileError(`${where}: ${issuesOf(parsed.error)}`);
  const f = parsed.data;
  const def = f.definition;
  if (f.campaign !== def.id || f.version !== def.version) {
    throw new CampaignFileError(`${where}: names ${f.campaign}@${f.version} but holds the definition of ${campaignRef(def)}`);
  }
  const hash = campaignHash(def);
  if (f.hash !== hash) throw new CampaignFileError(`${where}: its definition hashes to ${hash}, not the ${f.hash} it claims`);
  // A task episode's definition is the build's own, pinned by its id: a file
  // holding any other under the id would run a different episode under its
  // name. A probe's file is a published campaign's and says where it came from.
  if (f.staging !== undefined && f.episode === undefined) throw new CampaignFileError(`${where}: a staging hash is a task episode's`);
  if (f.episode !== undefined) {
    if (f.source !== undefined) throw new CampaignFileError(`${where}: a task episode's definition is the build's, never a published campaign's`);
    if (hash !== taskHash(f.episode)) throw new CampaignFileError(`${where}: its definition is not the one --episode ${f.episode} pins (${taskHash(f.episode)})`);
  } else if (f.source === undefined) {
    throw new CampaignFileError(`${where}: names no source — a probe's definition is a published campaign's`);
  }
  const cell = def.cells.find((c) => canonicalJson(c) === canonicalJson(f.cell));
  if (cell === undefined) throw new CampaignFileError(`${where}: its cell is not one of ${campaignRef(def)}'s`);
  const arm = def.arms.find((a) => canonicalJson(a) === canonicalJson(f.arm));
  if (arm === undefined) throw new CampaignFileError(`${where}: its arm is not one of ${campaignRef(def)}'s`);
  if (f.party !== undefined) {
    if (def.party === undefined) throw new CampaignFileError(`${where}: names a party member, and ${campaignRef(def)} is not a party`);
    if (isOneAgentArm(def, arm)) throw new CampaignFileError(`${where}: names a party member, and arm ${arm.id} of ${campaignRef(def)} is one agent driving the whole party`);
    const problem = partyLaunchProblem(def.party, f.party);
    if (problem !== null) throw new CampaignFileError(`${where}: its party is not ${campaignRef(def)}'s — ${problem}`);
  }
  if (f.fanout !== undefined) {
    if (def.party === undefined || !isOneAgentArm(def, arm)) throw new CampaignFileError(`${where}: names a one-agent launch, and arm ${arm.id} of ${campaignRef(def)} is not one`);
    const problem = fanoutLaunchProblem(sideDefinition(def, f.arena?.side).party!, f.fanout);
    if (problem !== null) throw new CampaignFileError(`${where}: its characters are not ${campaignRef(def)}'s party — ${problem}`);
  }
  if (f.arena !== undefined && !isArenaEpisode(f.episode)) throw new CampaignFileError(`${where}: names a side of an arena match, and ${campaignRef(def)} is not one`);
  if (f.solo !== undefined && soloStartOf(def) === null) {
    throw new CampaignFileError(`${where}: names a solo staged character, and ${campaignRef(def)} has no solo staged start (start.kit, no party)`);
  }
  return {
    campaign: f.campaign,
    version: f.version,
    hash: f.hash,
    ...(f.source !== undefined ? { source: f.source } : {}),
    ...(f.episode !== undefined ? { episode: f.episode } : {}),
    ...(f.staging !== undefined ? { staging: f.staging } : {}),
    cell,
    arm,
    definition: def,
    ...(f.party !== undefined ? { party: f.party } : {}),
    ...(f.fanout !== undefined ? { fanout: f.fanout } : {}),
    ...(f.solo !== undefined ? { solo: f.solo } : {}),
    ...(f.arena !== undefined ? { arena: f.arena } : {}),
  };
}

/** Read and check a campaign file from disk. */
export function readCampaignFile(path: string): CampaignFile {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (err) {
    throw new CampaignFileError(`${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return parseCampaignFile(raw, path);
}

/** A run directory's own campaign file, or null when it has none or it does not read. */
export function runCampaignFile(runDir: string): CampaignFile | null {
  const path = join(runDir, CAMPAIGN_FILE);
  if (!existsSync(path)) return null;
  try {
    return readCampaignFile(path);
  } catch {
    return null;
  }
}

/** Write `<runDir>/campaign.json`, creating the directory. Returns the path. */
export function writeCampaignFile(runDir: string, file: CampaignFile): string {
  mkdirSync(runDir, { recursive: true });
  const path = join(runDir, CAMPAIGN_FILE);
  writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`);
  return path;
}

// --------------------------------------------------------------------- CLI

const USAGE = `usage: bun runner/src/campaign-file.ts --campaign <id>@<version> --cell <id> [--arm <id>] [--run-id <id>] [--runs-dir <dir>] [--db <path>]

Writes <runs-dir>/<run-id>/campaign.json from the published definition in the
config store, for a hand launch (bun wb run episode --campaign …), and prints
"<run-id> <path>". The run id defaults to a fresh run-<stamp>. Refuses an arm
that pins an image or a command: a hand launch runs this image's run.ts, and a
pinned arm runs only in a run pod the fleet launches.
`;

async function main(argv: string[]): Promise<number> {
  const opt = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i < 0 ? undefined : argv[i + 1];
  };
  const ref = opt("--campaign");
  const cellId = opt("--cell");
  if (ref === undefined || cellId === undefined) {
    console.error(USAGE);
    return 2;
  }
  const { configDbPath, readFleetConfig } = await import("./config-read");
  const { parseCampaignDefinitions } = await import("./campaigns");
  const { newRunId } = await import("./config");
  if (parseCampaignRef(ref) === null) {
    console.error(`--campaign ${ref}: name the version as <id>@<version> (e.g. race-probe@1)`);
    return 2;
  }
  const read = readFleetConfig(opt("--db") ?? configDbPath());
  if (read.status !== "ok") {
    console.error(`campaign-file: the config store at ${read.path} is ${read.status}${read.status === "unreadable" ? ` (${read.error})` : ""}`);
    return 2;
  }
  const { definitions } = parseCampaignDefinitions((JSON.parse(read.text) as Record<string, unknown>)["campaign-defs"]);
  const published = definitions.find((d) => d.ref === ref);
  if (published === undefined) {
    console.error(`campaign-file: ${ref} is not published (published: ${definitions.map((d) => d.ref).join(", ") || "none"})`);
    return 2;
  }
  let file: CampaignFile;
  try {
    file = campaignFileOf(published, cellId, opt("--arm"));
  } catch (err) {
    console.error(`campaign-file: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  if (file.arm.image !== undefined || file.arm.command !== undefined) {
    console.error(
      `campaign-file: arm ${file.arm.id} of ${ref} pins ${file.arm.image !== undefined ? `image ${file.arm.image}` : `command ${file.arm.command!.join(" ")}`} — ` +
        "a hand launch runs this image's run.ts; let the fleet launch it in a run pod",
    );
    return 2;
  }
  if (file.definition.party !== undefined) {
    console.error(
      `campaign-file: ${ref} is a party of ${file.definition.party.size} — its members are staged, launched and stopped together by the fleet's roster, never one by hand`,
    );
    return 2;
  }
  if (soloStartOf(file.definition) !== null) {
    console.error(`campaign-file: ${ref} starts on a character the fleet's roster stages on an account it draws from the eval pool — never launched by hand`);
    return 2;
  }
  const runId = opt("--run-id") ?? newRunId();
  const dir = join(opt("--runs-dir") ?? "data/runs", runId);
  if (!holdsOnlyLaunchFiles(dir)) {
    console.error(`campaign-file: ${dir} is already a run — pass another --run-id`);
    return 2;
  }
  const path = writeCampaignFile(dir, file);
  console.log(`${runId} ${path}`);
  return 0;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
