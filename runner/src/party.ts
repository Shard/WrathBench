/**
 * A party: several runs of one model, one character each, launched together
 * as one attempt (docs/proposals/GROUP-PLAY.md, the operator's decisions of
 * 2026-10-19). The shapes every side of a party launch shares, and nothing
 * else:
 *
 * - the definition's half (`PartyDefinition`), a block of a campaign
 *   definition: the size, and per member its id, role, start and staged
 *   character name, and the objective it is given;
 * - the launch's half (`PartyLaunch`), in each member's `campaign.json`: the
 *   party id and which member this run is, with every member's run id,
 *   account and, once staged, character guid, so the five trajectories name
 *   each other and each session record knows the other four as its own;
 * - the run's stamp (`PartyConfig`), `meta.config.party`, built from the two.
 *
 * The party id is the job's run-id stem and a member's run id is
 * `<stem>-<member>` (`memberRunId`), so the five directories sort together
 * and the stem alone names the attempt.
 *
 * Kept free of the runner's heavier modules: the fleet, the roster and the
 * viewer import it.
 */

import { z } from "zod";
import { CHARACTER_NAME_RULE, isValidCharacterName } from "./character-name";

/** The roles a member is, one word each, the same for every model (GROUP-PLAY.md §8). */
export const PARTY_ROLES = ["tank", "healer", "damage"] as const;
export type PartyRole = (typeof PARTY_ROLES)[number];

/**
 * A member's talent tree, by its name, for a party whose two members of one
 * class and role need telling apart (a raid's holy and discipline priests).
 * The stager keys a loadout by class, spec and level
 * (`infra/fixtures/loadouts.ts`); a member with no spec wears its class's
 * level-20 loadout, as every party did before raids. Never rendered to the
 * model: the member's objective is the only text a definition hands it.
 */
export const PARTY_SPECS = [
  "arms",
  "fury",
  "protection",
  "holy",
  "retribution",
  "assassination",
  "combat",
  "subtlety",
  "discipline",
  "shadow",
  "arcane",
  "fire",
  "frost",
  // The arena sides': the tree in player-versus-player gear (`infra/fixtures/pvp-loadouts.ts`).
  "frost-pvp",
  "discipline-pvp",
  "combat-pvp",
] as const;
export type PartySpec = (typeof PARTY_SPECS)[number];

/**
 * The largest party a definition may declare without a larger instance to
 * hold it: a group. A raid's definition may declare up to its dungeon's
 * registry size, which `campaign-def.ts` checks against the staged start.
 */
export const PARTY_MAX = 5;
/** The structural ceiling, a 40-player raid's: the dungeon's own size is the real bound (`campaign-def.ts`). */
export const RAID_MAX = 40;

/** Safe in a run id and a path: a member id is the run id's suffix. */
const MEMBER_ID = /^[a-z][a-z0-9]{0,15}$/;

const characterSchema = z.string().refine(isValidCharacterName, { message: CHARACTER_NAME_RULE });

export const partyMemberSchema = z
  .object({
    /** The run id's suffix: `tank`, `healer`, `mage`, … */
    id: z.string().regex(MEMBER_ID, "a member id is 1-16 lowercase letters and digits, starting with a letter"),
    role: z.enum(PARTY_ROLES),
    /**
     * The member's talent tree (`PARTY_SPECS`), which picks its loadout with
     * its class and the staged level. Optional with no default, so a member
     * written before it parses, and hashes, as it always did.
     */
    spec: z.enum(PARTY_SPECS).optional(),
    /** The client's own race and class ids, as a cell declares them. */
    race: z.number().int().positive(),
    class: z.number().int().positive(),
    /**
     * The name the stager creates the member under, and the one its run is
     * launched with (`--character`). In the definition, and so in its hash,
     * because the objective text names the other members by it.
     */
    character: characterSchema,
    /** Rendered verbatim into this member's operator-objective block. */
    objective: z.string().min(1).max(4000),
  })
  .strict();
export type PartyMember = z.infer<typeof partyMemberSchema>;

export const partyDefinitionSchema = z
  .object({
    /**
     * At most `PARTY_MAX`, unless the definition stages it outside a larger
     * instance: `campaign-def.ts` holds a party above five to its staged
     * dungeon's registry size, and to a one-agent arm.
     */
    size: z.number().int().min(2).max(RAID_MAX),
    /** In member order; the first is the party leader. */
    members: z.array(partyMemberSchema).min(2),
  })
  .strict()
  .superRefine((p, ctx) => {
    if (p.members.length !== p.size) {
      ctx.addIssue({ code: "custom", path: ["members"], message: `a party of size ${p.size} declares ${p.members.length} member(s)` });
    }
    const dupes = <T>(xs: readonly T[]): T[] => [...new Set(xs.filter((x, i) => xs.indexOf(x) !== i))];
    for (const id of dupes(p.members.map((m) => m.id))) ctx.addIssue({ code: "custom", path: ["members"], message: `member ${id} is declared twice` });
    for (const n of dupes(p.members.map((m) => m.character.toLowerCase()))) {
      ctx.addIssue({ code: "custom", path: ["members"], message: `character ${n} is declared twice` });
    }
  });
export type PartyDefinition = z.infer<typeof partyDefinitionSchema>;

/** One member as a launch knows it: which run is whose. */
export const partyMemberRecordSchema = z
  .object({
    member: z.string().regex(MEMBER_ID),
    role: z.enum(PARTY_ROLES),
    runId: z.string().min(1),
    account: z.string().min(2).max(16),
    character: characterSchema,
    /**
     * The character's guid as the session record writes one (decimal, a
     * player's high part zero), which the stager learns when it creates the
     * character and the roster writes here before any member launches. Each
     * member's write gate counts these as the deployment's own from its first
     * row (`partyOwnGuids`), rather than only once a sibling's record names
     * its character. Absent on a launch whose stager did not say.
     */
    guid: z.string().regex(/^[1-9][0-9]{0,9}$/, "a character guid is its decimal low part").optional(),
  })
  .strict();
export type PartyMemberRecord = z.infer<typeof partyMemberRecordSchema>;

/** The launch half, as a member's `campaign.json` carries it. */
export const partyLaunchSchema = z
  .object({
    /** The run-id stem the five member ids hang off. */
    id: z.string().min(1).max(200),
    /** Which member this run is. */
    member: z.string().regex(MEMBER_ID),
    members: z.array(partyMemberRecordSchema).min(2),
  })
  .strict();
export type PartyLaunch = z.infer<typeof partyLaunchSchema>;

/** `meta.config.party`: the launch, with this member's role and the party's size spelled out. */
export const partyConfigSchema = z
  .object({
    id: z.string().min(1).max(200),
    member: z.string().regex(MEMBER_ID),
    role: z.enum(PARTY_ROLES),
    /** A party of agents, one a member, is a group: larger is one agent's (`campaign-def.ts`). */
    size: z.number().int().min(2).max(PARTY_MAX),
    members: z.array(partyMemberRecordSchema).min(2),
  })
  .strict();
export type PartyConfig = z.infer<typeof partyConfigSchema>;

/**
 * One member's character as a one-agent launch knows it: the account and the
 * staged name, and the guid once the stager reported one. No run id of its
 * own: every member is a character of the one run.
 */
export const fanoutMemberRecordSchema = partyMemberRecordSchema.omit({ runId: true });
export type FanoutMemberRecord = z.infer<typeof fanoutMemberRecordSchema>;

/**
 * The launch half of a one-agent arm (`arms[].agents: 1`), as its run's
 * `campaign.json` carries it: every member's character, in member order, all
 * on the one run. What `RunConfig.fanout` is built from (`fanoutConfigOf`).
 */
export const fanoutLaunchSchema = z
  .object({
    members: z.array(fanoutMemberRecordSchema).min(2),
  })
  .strict();
export type FanoutLaunch = z.infer<typeof fanoutLaunchSchema>;

/**
 * Why a one-agent launch half does not belong to a definition's party, or
 * null when it does: the members are the definition's, in its order, with
 * its roles and characters, each on an account of its own.
 */
export function fanoutLaunchProblem(def: PartyDefinition, launch: FanoutLaunch): string | null {
  if (launch.members.length !== def.size) return `the launch names ${launch.members.length} member(s), the party is ${def.size}`;
  for (const [i, m] of def.members.entries()) {
    const l = launch.members[i]!;
    if (l.member !== m.id) return `member ${i + 1} is ${l.member}, the definition's is ${m.id}`;
    if (l.role !== m.role) return `member ${m.id} is launched as ${l.role}, the definition says ${m.role}`;
    if (l.character !== m.character) return `member ${m.id} is launched as ${l.character}, the definition names ${m.character}`;
  }
  const accounts = launch.members.map((m) => m.account.toUpperCase());
  if (new Set(accounts).size !== accounts.length) return "two members share an account — the module holds one session per account";
  return null;
}

/** The one-agent launch half for a party pinned to `accounts` (member order). */
export function fanoutLaunchOf(def: PartyDefinition, accounts: readonly string[]): FanoutLaunch {
  return { members: def.members.map((m, i) => ({ member: m.id, role: m.role, account: accounts[i]!, character: m.character })) };
}

/** The launch with the guids the stager reported stamped onto its members (member id to guid). */
export function withFanoutGuids(launch: FanoutLaunch, guids: ReadonlyMap<string, string>): FanoutLaunch {
  return {
    members: launch.members.map((m) => {
      const guid = guids.get(m.member);
      return guid === undefined ? { ...m } : { ...m, guid };
    }),
  };
}

/**
 * Every account a one-agent launch drives, in member order: its members'.
 * The one reading of them that the run's grant (`fanoutConfigOf`), the
 * roster's account wait (`specAccounts`) and a run pod's launch context
 * (`stageRunDir`) share, so the launcher hands owners for exactly the
 * accounts the runner checks. None for a launch with no fan-out half.
 */
export function fanoutAccountsOf(launch: Pick<FanoutLaunch, "members"> | undefined): string[] {
  return launch === undefined ? [] : launch.members.map((m) => m.account);
}

/**
 * The run's fan-out grant for a one-agent launch (`RunConfig.fanout`): as
 * many characters as the party has, on its members' accounts, each member's
 * character staged on its own account, so the agent logs them in by name.
 */
export function fanoutConfigOf(launch: FanoutLaunch): {
  characters: number;
  accounts: string[];
  staged: { character: string; account: string; guid?: string }[];
} {
  return {
    characters: launch.members.length,
    accounts: fanoutAccountsOf(launch),
    staged: launch.members.map((m) => ({ character: m.character, account: m.account, ...(m.guid !== undefined ? { guid: m.guid } : {}) })),
  };
}

/** The stamp each of a party's roster entries carries (`RosterSpec.party`). */
export interface PartyStamp {
  id: string;
  member: string;
  role: PartyRole;
  size: number;
}

/** A member's run id: `<stem>-<member>`. */
export function memberRunId(stem: string, member: string): string {
  return `${stem}-${member}`;
}

/**
 * Why a launch half does not belong to a definition, or null when it does:
 * the members are the definition's, in its order, each with the definition's
 * role and character, and each run id is the stem's.
 */
export function partyLaunchProblem(def: PartyDefinition, launch: PartyLaunch): string | null {
  if (launch.members.length !== def.size) return `the launch names ${launch.members.length} member(s), the party is ${def.size}`;
  for (const [i, m] of def.members.entries()) {
    const l = launch.members[i]!;
    if (l.member !== m.id) return `member ${i + 1} is ${l.member}, the definition's is ${m.id}`;
    if (l.role !== m.role) return `member ${m.id} is launched as ${l.role}, the definition says ${m.role}`;
    if (l.character !== m.character) return `member ${m.id} is launched as ${l.character}, the definition names ${m.character}`;
    if (l.runId !== memberRunId(launch.id, m.id)) return `member ${m.id}'s run id ${l.runId} is not ${memberRunId(launch.id, m.id)}`;
  }
  if (!def.members.some((m) => m.id === launch.member)) return `${launch.member} is not a member of the party`;
  const accounts = launch.members.map((m) => m.account.toUpperCase());
  if (new Set(accounts).size !== accounts.length) return "two members share an account — the module holds one session per account";
  return null;
}

/**
 * The launch with the guids the stager reported stamped onto its members
 * (member id to guid). A member the map does not name keeps what it had.
 */
export function withMemberGuids(launch: PartyLaunch, guids: ReadonlyMap<string, string>): PartyLaunch {
  return {
    ...launch,
    members: launch.members.map((m) => {
      const guid = guids.get(m.member);
      return guid === undefined ? { ...m } : { ...m, guid };
    }),
  };
}

/**
 * The party's characters by guid, as the run's write gate takes them to be
 * the deployment's own (`session-record.ts`). Empty for a run that is no
 * party member or whose launch carried no guids.
 */
export function partyOwnGuids(party: Pick<PartyConfig, "members"> | undefined): string[] {
  return party === undefined ? [] : party.members.flatMap((m) => (m.guid !== undefined ? [m.guid] : []));
}

/** The run's stamp for one member of a launch. */
export function partyConfigOf(def: PartyDefinition, launch: PartyLaunch): PartyConfig {
  const me = def.members.find((m) => m.id === launch.member)!;
  return { id: launch.id, member: launch.member, role: me.role, size: def.size, members: launch.members.map((m) => ({ ...m })) };
}

// ------------------------------------------------------------ solo staged
//
// A solo staged start: one character the operator's stager put in place
// before the launch, on a definition with no party (`start.kit`), here
// because it is a party's staging with one member and no group. The shapes:
//
// - the definition's half is its `start` (`campaign-def.ts`): the fixture
//   scenario, the level, and the kit the character is staged in;
// - the launch's half (`SoloLaunch`), in the run's `campaign.json`: the
//   account the fleet drew, the name it gave the character, the start spot it
//   drew and the staging's hash, and the character's guid once staged;
// - the run's stamp (`StartLabel`, `meta.config.start`), built from the two:
//   labels a reader groups and filters by, never comparability keys.
//
// Kits:
// - `creation`: the character as character creation made it, at the
//   scenario's level with the scenario's state written (position, homebind,
//   quests, money, taxi nodes, the spells the scenario names) and nothing the
//   scenario does not name: no gear, no trainer spells, no talents.
// - `loadout`: a party member's loadout of the same race and class at the
//   staged level (`infra/fixtures/loadouts.ts`), alone and ungrouped.

/** What a solo staged character is staged in. */
export const STAGED_KITS = ["creation", "loadout"] as const;
export type StagedKit = (typeof STAGED_KITS)[number];

/** `sha256:<16 hex>`, the staging hash's shape (`infra/task-launch.ts`). */
const STAGING_HASH = /^sha256:[0-9a-f]{16}$/;

/** The launch half of a solo staged start, as the run's `campaign.json` carries it. */
export const soloLaunchSchema = z
  .object({
    /** The eval-pool account the attempt drew. */
    account: z.string().min(2).max(16),
    /** The name the fleet gave the character (`derivedCharacterName` of the run id), and the one the run is launched with. */
    character: characterSchema,
    /**
     * The start spot drawn for this attempt: an index into the scenario's
     * spots (`Scenario.partySpots`), 0 for a scenario with one place to stand.
     * Attempt k of every arm draws the same one.
     */
    spot: z.number().int().min(0),
    /** The hash of how the character is staged: the scenario, the kit and what the kit wears. */
    staging: z.string().regex(STAGING_HASH),
    /** The character's guid as the session record writes one, once the stager reported it. */
    guid: z.string().regex(/^[1-9][0-9]{0,9}$/, "a character guid is its decimal low part").optional(),
  })
  .strict();
export type SoloLaunch = z.infer<typeof soloLaunchSchema>;

/**
 * `meta.config.start`: how a solo staged run started, as labels. A reader
 * groups by them and a suite refuses to compare across two staging hashes;
 * none of them is a comparability key.
 */
export const startLabelSchema = z
  .object({
    scenario: z.string().min(1),
    kit: z.enum(STAGED_KITS),
    spot: z.number().int().min(0),
    stagingHash: z.string().regex(STAGING_HASH),
  })
  .strict();
export type StartLabel = z.infer<typeof startLabelSchema>;

/** The run's start label for a solo launch of a definition staged at `scenario` in `kit`. */
export function startLabelOf(start: { staged: string; kit: StagedKit }, launch: SoloLaunch): StartLabel {
  return { scenario: start.staged, kit: start.kit, spot: launch.spot, stagingHash: launch.staging };
}

/** The launch with the guid the stager reported. */
export function withSoloGuid(launch: SoloLaunch, guid: string | undefined): SoloLaunch {
  return guid === undefined ? { ...launch } : { ...launch, guid };
}
