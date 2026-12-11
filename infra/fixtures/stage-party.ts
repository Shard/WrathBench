/**
 * Stage a party for the Deadmines eval (docs/proposals/GROUP-PLAY.md §3):
 * each member a fresh character on its party account (PARTY1..PARTY5, or
 * the accounts the attempt drew from the eval pool, EVAL01..EVALnn) under the
 * name the campaign definition gives it, put into the loadout of its race and
 * class (level 20, or a level `LEVEL_EXTENSIONS` covers; trainer spells to
 * that level, preset talents, skills, quest-level greens worn, bags,
 * supplies), or, for a member that names its spec, the level-80 raid loadout
 * of its class and spec (`raid-loadouts.ts`), or at a levelling bracket (30 to
 * 75) that bracket's loadout of its class (`bracket-loadouts.ts`), staged as a
 * raid member's is, standing on its own spot of the
 * request's scenario, grouped with the first member leading (a raid group,
 * up to the raid's size, outside a raid), and logged out.
 *
 * The roster's contract (infra/party-stager.ts on the fleet side, which this
 * file matches and never changes):
 *
 *   bun infra/fixtures/stage-party.ts --request -
 *
 * reads one StageRequest as JSON on stdin,
 *
 *   { party, campaign, version, scenario, level,
 *     members: [{ member, role, race, class, character, account, runId }] }
 *
 * with the members in member order and the first one leading. It exits 0 once
 * every member is staged, the party is formed and no session is open on any
 * member's account; its last stdout line is then `{"ok":true,"detail":"…"}`.
 * Any other exit is a failure whose reason is the last line on stderr: 1 for
 * a staging that failed, 2 for a request or usage refused before anything was
 * touched. Progress goes to stdout above the last line, and nothing else
 * reads it. `--request <file>` reads the request from a file; `--example`
 * prints the default party's request (PARTY1..PARTY5, one of each loadout),
 * which by hand is
 *
 *   bun infra/fixtures/stage-party.ts --example | bun infra/fixtures/stage-party.ts --request -
 *
 * from the runner pod with the chart's staging switch on (which hands it the
 * SOAP URL and STAGER's password). `stageParty` is what the CLI calls; the
 * smokes call it in-process.
 *
 * A request that names a `kit` is a solo staged start's: one member, staged
 * alone and grouped with nobody, on the request's `spot` of the scenario (its
 * one position where it has no spots). Kit `loadout` takes the steps below
 * with its class's loadout; kit `creation` takes only the account reset, the
 * create and the scenario write (`stageCreation`).
 *
 * Operator tooling: never imported by `runner/` or `sdk/`. A run, once
 * launched, sees only what its own client is sent at login.
 *
 * The steps, per member, and why each is where it is:
 *
 *   1. Every character on the account is deleted through the module (a
 *      `CMSG_CHAR_DELETE`, which also clears the core's name cache) and the
 *      member is created fresh through `POST /session`, the same utility
 *      session the fixture smokes make. While that session is open the
 *      module's talent frame for the class (Talent.dbc as the client reads
 *      it) is asked for and the loadout's preset checked against it: a
 *      `character_talent` row that is not a talent rank spell ASSERTs in
 *      `Player::_LoadTalents` at the next login and takes the world down.
 *   2. After the logout save, one transaction writes the scenario: level,
 *      position, homebind, quest log, the trainer's spells read from the
 *      world DB's `trainer_spell`, talents, skills, and from 70 the riding
 *      kit's spells and skill (riding.ts, apply.ts).
 *   3. The member logs in again and STAGER's SOAP `.additem` stores the
 *      gear and two bags while it is online, so the running server's own
 *      generator allocates every item guid on the world thread and the
 *      player's own save writes the rows (route (c) of the design). The
 *      bag view is read until each line has landed: SOAP's answer alone does
 *      not say so.
 *   4. After that save, one transaction moves the gear and the bags from the
 *      backpack to their slots, swapping starter gear into the places they
 *      left (`bag`/`slot` only, never a guid). A raid set's enchants and
 *      gems follow in one more, on the rows now worn: the `enchantments`
 *      column a client's enchanting and socketing leave, never a guid.
 *      A raid set (17 pieces and four bags) does not fit a fresh backpack,
 *      so its bags go through 3 and 4 alone first (`bagsFirst`).
 *   5. All members log in together: a bracket member's leftovers from
 *      character creation (the starter pieces step 4 swapped out, the starter
 *      bread and water; never the Hearthstone) are cleared with SOAP's
 *      subtract (`starterLeftovers`; best effort, one that stays is logged),
 *      supplies go into the now-worn bags, the
 *      worn gear is checked, the first member invites the others and each
 *      accepts through the SDK — the client path, so the group's guid comes
 *      from the server's generator — and everyone logs out. Outside a raid
 *      the leader converts the group to a raid after the first accept
 *      (`convertToRaid`), before the sixth invite. A group survives
 *      its members' logout (`LeaveGroupOnLogout.Enabled` is off), so the runs
 *      log in grouped. A scenario's keys (`Scenario.keys`, a door on a
 *      dungeon's route) go to the leader with its supplies; a key lands on
 *      the keyring, which no bag view lists, so they are read back off the
 *      saved inventory after the logout. A scenario's items (`Scenario.items`)
 *      go to the leader after its supplies, read off the bag view
 *      (`addScenarioItems`); a creation kit's character gets them in a login
 *      of its own after the scenario write.
 *   6. After that save, health, mana and energy are written full and rage
 *      and runic power empty (`buildRestedStatements`). Every save since the
 *      gear round holds that round's health, clamped to the maximum of a
 *      character whose gear was still in its backpack, and a login only
 *      clamps down: the run's own login brings it to the geared maximum.
 *
 * Why the item guids are safe across a worldserver boot: every one was
 * handed out by the live generator and saved by the player, so the next
 * boot's `SELECT MAX(guid)` covers it and the boot's one-time DELETEs above
 * that watermark never reach it. The smoke proves that once, across the
 * first worldserver recreate after SOAP is on (party-staging.ts --keep,
 * then --recheck).
 */

import type { SQL } from "bun";
import { connect as connectModule, guidKey, type WrathClient } from "@wrathbench/sdk";
import { isEvalPoolAccountName } from "../../runner/src/account-pool";
import { isValidCharacterName } from "../../runner/src/character-name";
import { createsRaceClass } from "../../runner/src/characters";
import { PARTY_MAX, STAGED_KITS, type StagedKit } from "../../runner/src/party";
import { dungeonByStaged } from "../../runner/src/dungeons";
import { MODULE_SECRET } from "../smoke/lib/auth";
import { accountFixtureName, characterNames, type FixtureContext } from "../smoke/lib/fixture";
import { moduleBase } from "../smoke/lib/module";
import { BRACKET_LEVELS, isBracketLevel } from "./brackets";
import {
  OFFHAND_SLOT,
  applyStatements,
  buildEnchantStatements,
  buildEquipStatements,
  buildRestedStatements,
  buildStatements,
  connect as connectDb,
  connectOptions,
  readCharacter,
  readInventory,
  snapshot,
  waitForNewSave,
  waitUntilOffline,
  type CharacterRow,
  type EquipTarget,
  type InventoryRow,
} from "./apply";
import {
  LOADOUTS,
  LOADOUT_IDS,
  PARTY_LEVEL,
  PARTY_LEVELS,
  checkTalentsAgainstFrame,
  isPartyLevel,
  loadoutAt,
  loadoutFor,
  partyCharacterName,
  partyScenario,
  soloLoadout,
  stagedLoadout,
  validateLoadout,
  type Loadout,
  type StockLine,
} from "./loadouts";
import { PARTY80_LOADOUT_IDS, RAID_LEVEL, RAID_LOADOUTS, RAID_LOADOUT_IDS, raidTrainerSpells, type RaidLoadoutId, type TrainerRow } from "./raid-loadouts";
import { SCENARIOS, isScenarioName, type Scenario, type ScenarioItem } from "./scenarios";
import { soapFromEnv, type SoapClient } from "./soap";
import { clearsStarterLeftovers, creationScenario, enchantTargets, groupKind, soloSpotCount } from "./staged-state";

// Pure parts of the staging that the staging hash reads too (`infra/task-launch.ts`, `infra/solo-launch.ts`), kept beside it; re-exported for this file's readers.
export { creationScenario, enchantTargets, groupKind, soloSpotCount };

/** The pinned party accounts. */
export const PARTY_ACCOUNT_PATTERN = /^PARTY\d$/;

/**
 * The accounts a party may be staged on, and nothing else: the pinned party
 * accounts, and the eval pool's (`EVAL01`…), which a party campaign with
 * `accounts: "evals"` draws per attempt for a world of its own. Every other
 * account is refused: the generated pool's and the named runner accounts (a
 * benchmark run starts from a character the agent created), hosted mode's
 * tenants (a person's character), the smoke and probe accounts, and STAGER.
 */
export function isStageableAccount(account: string): boolean {
  return PARTY_ACCOUNT_PATTERN.test(account) || isEvalPoolAccountName(account);
}
export const DEFAULT_PARTY_ACCOUNTS = ["PARTY1", "PARTY2", "PARTY3", "PARTY4", "PARTY5"] as const;
/** A raid's default accounts: the PARTY accounts stop at five, so ten from the eval pool. */
export const DEFAULT_RAID_ACCOUNTS = ["EVAL01", "EVAL02", "EVAL03", "EVAL04", "EVAL05", "EVAL06", "EVAL07", "EVAL08", "EVAL09", "EVAL10"] as const;
/** The scenario a Deadmines party stands in. */
export const DEFAULT_PARTY_SCENARIO = "moonbrook-mine";

/** One member to stage, as the roster sends it (infra/party-stager.ts `StageMember`). */
export type StageMember = {
  /** The member id (`tank`, `healer`, …), its run id's suffix. */
  member: string;
  /** The party definition's role word: tank, healer or damage. A solo staged character (`kit`) has none. */
  role?: string;
  /** The definition's talent tree for the member, when it names one (a raid's): with the class and level, what picks the loadout. */
  spec?: string;
  race: number;
  class: number;
  /** The name to create it under: the definition's, and the one its run is launched with. */
  character: string;
  account: string;
  /** For the log and nothing else. */
  runId: string;
};

/** What the roster asks for (infra/party-stager.ts `StageRequest`). Members in order; the first leads. */
export type StageRequest = {
  party: string;
  campaign: string;
  version: number;
  /** A fixture scenario name (scenarios.ts): where the members stand and hearth. */
  scenario: string;
  level: number;
  members: StageMember[];
  /**
   * A solo staged start's kit (`runner/src/party.ts`, "solo staged"): one member, alone
   * and ungrouped, as character creation made it (`creation`) or in its
   * class's loadout (`loadout`). Absent on a party's request.
   */
  kit?: StagedKit;
  /** A solo staged start's drawn spot: an index into the scenario's spots, 0 where it has none. */
  spot?: number;
};

export type StageStep = "request" | "preflight" | "reset" | "create" | "gear" | "equip" | "supplies" | "verify" | "group" | "logout";

export type StagedMember = {
  member: string;
  account: string;
  character: string;
  loadout: string;
  /** The character's guid low part (`characters.guid`). */
  characterGuid: number;
  /** Item entries worn in equipment slots, by slot. */
  equipped: Record<number, number>;
  talents: number[];
};

export type StageOutcome =
  | { ok: true; detail: string; leader: string; members: StagedMember[]; ms: number }
  | { ok: false; reason: string; step: StageStep; member?: string; ms: number };

export type StageOptions = {
  /** Progress lines. Default: stdout, prefixed `[stage-party]`. */
  log?: (msg: string) => void;
  /** Overrides, for the tests and for a caller that already holds them. */
  moduleUrl?: string;
  moduleSecret?: string;
  soap?: SoapClient;
  sql?: SQL;
  /** How long one logout save may take to land. Default 90 s. */
  saveWaitMs?: number;
};

class StageFailure extends Error {
  constructor(
    readonly step: StageStep,
    message: string,
    readonly member?: string,
  ) {
    super(message);
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The request's shape, checked at the boundary: stdin is external input.
 * Unknown keys are refused, as the roster's own schemas refuse them, so a
 * contract that drifts fails loudly instead of being half read.
 */
export function parseStageRequest(doc: unknown): { ok: true; request: StageRequest } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!isRecord(doc)) return { ok: false, errors: ["the request is not a JSON object"] };
  const top = ["party", "campaign", "version", "scenario", "level", "members", "kit", "spot"];
  for (const k of Object.keys(doc)) if (!top.includes(k)) errors.push(`unknown request key '${k}'`);
  if (doc["kit"] !== undefined && !(STAGED_KITS as readonly unknown[]).includes(doc["kit"])) errors.push(`kit must be one of ${STAGED_KITS.join(", ")}`);
  if (doc["spot"] !== undefined && (!Number.isInteger(doc["spot"]) || (doc["spot"] as number) < 0)) errors.push("spot must be a non-negative integer");
  if (doc["spot"] !== undefined && doc["kit"] === undefined) errors.push("spot is a solo staged start's (kit); a party's members stand on its spots in member order");
  // A solo staged character has no party role.
  const roleRequired = doc["kit"] === undefined;
  for (const k of ["party", "campaign", "scenario"]) if (typeof doc[k] !== "string" || doc[k] === "") errors.push(`${k} must be a non-empty string`);
  for (const k of ["version", "level"]) if (!Number.isInteger(doc[k])) errors.push(`${k} must be an integer`);
  if (!Array.isArray(doc["members"])) errors.push("members must be an array");
  const fields = ["member", "role", "spec", "race", "class", "character", "account", "runId"];
  for (const [i, m] of (Array.isArray(doc["members"]) ? doc["members"] : []).entries()) {
    if (!isRecord(m)) {
      errors.push(`members[${i}] is not an object`);
      continue;
    }
    for (const k of Object.keys(m)) if (!fields.includes(k)) errors.push(`members[${i}]: unknown key '${k}'`);
    for (const k of ["member", "role", "character", "account", "runId"]) {
      if (k === "role" && !roleRequired && m[k] === undefined) continue;
      if (typeof m[k] !== "string" || m[k] === "") errors.push(`members[${i}].${k} must be a non-empty string`);
    }
    for (const k of ["race", "class"]) if (!Number.isInteger(m[k])) errors.push(`members[${i}].${k} must be an integer`);
    if (m["spec"] !== undefined && (typeof m["spec"] !== "string" || m["spec"] === "")) errors.push(`members[${i}].spec must be a non-empty string when given`);
  }
  return errors.length ? { ok: false, errors } : { ok: true, request: doc as unknown as StageRequest };
}

/**
 * The most members a request on this scenario may name: a group's five, or
 * the registry size of the raid the scenario stages outside
 * (`runner/dungeons/`), so ten only outside a ten-player raid.
 */
export function maxMembers(scenario: string): number {
  const d = dungeonByStaged(scenario);
  return d !== null && d.size > PARTY_MAX ? d.size : PARTY_MAX;
}

/**
 * A scenario's keys the leader's saved inventory does not hold, anywhere in
 * it (a key lands on the keyring, bag 0 slots 86-117): what the staging read
 * back after the logout refuses.
 */
export function missingKeys(inventory: readonly { entry: number }[], keys: readonly number[]): number[] {
  const held = new Set(inventory.map((r) => r.entry));
  return keys.filter((k) => !held.has(k));
}

/** What a well-shaped request must also be before anything is touched. Pure. */
export function checkStageRequest(req: StageRequest): string[] {
  if (req.kit !== undefined) return checkSoloRequest(req);
  const errors: string[] = [];
  const ms = req.members;
  const max = maxMembers(req.scenario);
  if (ms.length < 1 || ms.length > max) errors.push(`a party is 1..${max} members${max > PARTY_MAX ? ` outside ${dungeonByStaged(req.scenario)!.name}` : ""}, got ${ms.length}`);
  if (!isScenarioName(req.scenario)) errors.push(`unknown scenario '${req.scenario}'`);
  else {
    // One spot a member: never two members stood in one another.
    const spots = (SCENARIOS[req.scenario] as Scenario).partySpots?.length ?? 0;
    if (ms.length > spots) errors.push(`scenario '${req.scenario}' has ${spots} party spots for ${ms.length} members`);
  }
  // The loadouts' talents are eleven points at 20; a level above it is one an
  // extension is written for, or the raid loadouts' one level, which every
  // member reaches by naming its spec (`loadoutFor`).
  const raid = req.level === RAID_LEVEL;
  const levelOk = isPartyLevel(req.level) || raid || isBracketLevel(req.level);
  if (!levelOk) errors.push(`level ${req.level}: the loadouts are built for levels ${PARTY_LEVELS.join(" and ")}, the brackets ${BRACKET_LEVELS.join(", ")}, and ${RAID_LEVEL} for a member that names its spec`);
  const dupes = (xs: string[]) => [...new Set(xs.filter((x, i) => xs.indexOf(x) !== i))];
  // Account names are case-blind in auth, and the eval pool's check is too.
  for (const a of dupes(ms.map((m) => m.account.toUpperCase()))) errors.push(`account ${a} is named twice`);
  for (const n of dupes(ms.map((m) => m.character.toLowerCase()))) errors.push(`character ${n} is named twice`);
  for (const id of dupes(ms.map((m) => m.member))) errors.push(`member ${id} is named twice`);
  for (const m of ms) {
    if (!isStageableAccount(m.account)) errors.push(`refusing to stage on '${m.account}': only the party accounts (PARTY1..PARTY5) and the eval pool's (EVAL01..) are staged`);
    if (!isValidCharacterName(m.character)) errors.push(`'${m.character}' is not a character name the game accepts`);
    if (!/^[a-z][a-z0-9]{0,15}$/.test(m.member)) errors.push(`member id '${m.member}' is not a member id`);
    const l = loadoutFor(m, levelOk ? req.level : undefined);
    if (typeof l === "string") errors.push(`${m.member}: ${l}`);
    else if (levelOk) errors.push(...validateLoadout(loadoutAt(l, req.level), req.level));
    else errors.push(...validateLoadout(l, l.level));
  }
  return errors;
}

/**
 * What a solo staged request (`kit`) must also be before anything is touched:
 * one member, on a stageable account, a spot the scenario has, and a kit the
 * member can wear there. A `creation` character is any pair the client
 * creates, staged at its scenario's own level; a `loadout` character is its
 * class's loadout at a level the loadouts are built for (20, 24, a bracket),
 * never 80, whose loadouts are a raid member's and keyed by a spec. Pure.
 */
export function checkSoloRequest(req: StageRequest): string[] {
  const errors: string[] = [];
  if (req.members.length !== 1) errors.push(`a solo staged start (kit ${req.kit}) stages one character, got ${req.members.length}`);
  const scenario = isScenarioName(req.scenario) ? (SCENARIOS[req.scenario] as Scenario) : undefined;
  if (scenario === undefined) errors.push(`unknown scenario '${req.scenario}'`);
  const spot = req.spot ?? 0;
  if (scenario !== undefined && spot >= soloSpotCount(scenario)) errors.push(`spot ${spot}: scenario '${req.scenario}' has ${soloSpotCount(scenario)} place${soloSpotCount(scenario) === 1 ? "" : "s"} to start`);
  for (const m of req.members) {
    if (!isStageableAccount(m.account)) errors.push(`refusing to stage on '${m.account}': only the party accounts (PARTY1..PARTY5) and the eval pool's (EVAL01..) are staged`);
    if (!isValidCharacterName(m.character)) errors.push(`'${m.character}' is not a character name the game accepts`);
    if (!/^[a-z][a-z0-9]{0,15}$/.test(m.member)) errors.push(`member id '${m.member}' is not a member id`);
    if (req.kit === "creation") {
      if (!createsRaceClass(m.race, m.class)) errors.push(`the client creates no race ${m.race}, class ${m.class}`);
      if (scenario !== undefined && req.level !== scenario.level) errors.push(`level ${req.level}: a creation kit stages its scenario as written, and '${req.scenario}' is level ${scenario.level}`);
    } else {
      const l = soloLoadout(m, req.level);
      if (typeof l === "string") errors.push(`${m.member}: ${l}`);
      else errors.push(...validateLoadout(l, req.level));
    }
  }
  return errors;
}

/**
 * The default party's request: PARTY1..PARTY5, one of each loadout, in
 * loadout order (the tank first, so it leads), on the Deadmines' scenario at
 * 20 unless told otherwise. At the raid level outside a raid it is the ten
 * raid loadouts in theirs, each naming its spec, on EVAL01..EVAL10 unless
 * told otherwise; outside a five-player instance it is the five-member party
 * at 80 (`PARTY80_LOADOUT_IDS`), each naming its spec, on PARTY1..PARTY5.
 */
export function defaultStageRequest(
  over: Partial<Pick<StageRequest, "party" | "campaign" | "scenario" | "level">> & { accounts?: readonly string[] } = {},
): StageRequest {
  if (over.level === RAID_LEVEL) {
    const scenario = over.scenario ?? DEFAULT_PARTY_SCENARIO;
    const raid = groupKind(scenario) === "raid";
    const accounts = over.accounts ?? (raid ? DEFAULT_RAID_ACCOUNTS : DEFAULT_PARTY_ACCOUNTS);
    const ids: readonly RaidLoadoutId[] = raid ? RAID_LOADOUT_IDS : PARTY80_LOADOUT_IDS;
    return {
      party: over.party ?? `manual-${Date.now()}`,
      campaign: over.campaign ?? "manual",
      version: 0,
      scenario,
      level: RAID_LEVEL,
      members: ids.map((id, i) => {
        const l = RAID_LOADOUTS[id];
        const account = accounts[i]!;
        return { member: id, role: l.partyRole, spec: l.spec, race: l.race, class: l.class, character: accountFixtureName(l.namePrefix, account), account, runId: over.party ?? "manual" };
      }),
    };
  }
  const accounts = over.accounts ?? DEFAULT_PARTY_ACCOUNTS;
  return {
    party: over.party ?? `manual-${Date.now()}`,
    campaign: over.campaign ?? "manual",
    version: 0,
    scenario: over.scenario ?? DEFAULT_PARTY_SCENARIO,
    level: over.level ?? PARTY_LEVEL,
    members: LOADOUT_IDS.map((id, i) => {
      const l = LOADOUTS[id];
      const account = accounts[i]!;
      return { member: id, role: l.partyRole, race: l.race, class: l.class, character: partyCharacterName(id, account), account, runId: over.party ?? "manual" };
    }),
  };
}

/** Worn-bag targets: each staged bag into the first bag slot (19-22) nothing occupies. Pure. */
function bagTargets(rows: readonly InventoryRow[], bags: readonly StockLine[]): EquipTarget[] {
  const taken = new Set(rows.filter((r) => r.bag === 0 && r.slot >= 19 && r.slot <= 22).map((r) => r.slot));
  const out: EquipTarget[] = [];
  for (const b of bags) {
    let slot = 19;
    while (taken.has(slot) && slot <= 22) slot++;
    if (slot > 22) throw new Error(`no free bag slot for ${b.name}`);
    taken.add(slot);
    out.push({ entry: b.item, slot });
  }
  return out;
}

/** Item counts by entry across a bag view. */
function countByItem(items: readonly { itemId: number | undefined; count: number | undefined }[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const it of items) if (it.itemId !== undefined) out.set(it.itemId, (out.get(it.itemId) ?? 0) + (it.count ?? 1));
  return out;
}

/**
 * A raid member's trainer rows up to its level, each with its prerequisites
 * (`ReqAbility1..3`), which `raidTrainerSpells` filters against the build's
 * talents once the module's frame is in hand. The level-20 and level-24 path
 * reads spells alone (`readTrainerSpells`), as it always has.
 */
export async function readTrainerRows(sql: SQL, loadout: Loadout, maxLevel: number): Promise<TrainerRow[]> {
  const world = process.env["WRATHBENCH_WORLD_DB"] ?? "acore_world";
  if (!/^\w+$/.test(world)) throw new Error(`WRATHBENCH_WORLD_DB '${world}' is not a schema name`);
  const rows = (await sql.unsafe(
    `SELECT ts.SpellId AS spell, ts.ReqAbility1 AS r1, ts.ReqAbility2 AS r2, ts.ReqAbility3 AS r3
     FROM ${world}.trainer_spell ts JOIN ${world}.trainer t ON t.Id = ts.TrainerId
     WHERE ts.TrainerId = ? AND t.Type = 0 AND t.Requirement = ? AND ts.ReqLevel <= ?
     ORDER BY ts.SpellId`,
    [loadout.trainerId, loadout.class, maxLevel],
  )) as { spell: number; r1: number; r2: number; r3: number }[];
  const out = rows.map((r) => ({ spell: Number(r.spell), reqs: [r.r1, r.r2, r.r3].map(Number).filter((x) => x > 0) }));
  if (out.length < 10) throw new Error(`trainer ${loadout.trainerId} (class ${loadout.class}) lists ${out.length} spells up to level ${maxLevel}; expected the class trainer`);
  return out;
}

/** The class trainer's spells up to the party level, from the table the core loads (`ObjectMgr::LoadTrainers`). */
export async function readTrainerSpells(sql: SQL, loadout: Loadout, maxLevel = PARTY_LEVEL): Promise<number[]> {
  const world = process.env["WRATHBENCH_WORLD_DB"] ?? "acore_world";
  if (!/^\w+$/.test(world)) throw new Error(`WRATHBENCH_WORLD_DB '${world}' is not a schema name`);
  const rows = (await sql.unsafe(
    `SELECT DISTINCT ts.SpellId AS spell
     FROM ${world}.trainer_spell ts JOIN ${world}.trainer t ON t.Id = ts.TrainerId
     WHERE ts.TrainerId = ? AND t.Type = 0 AND t.Requirement = ? AND ts.ReqLevel <= ?
     ORDER BY ts.SpellId`,
    [loadout.trainerId, loadout.class, maxLevel],
  )) as { spell: number }[];
  const spells = rows.map((r) => Number(r.spell));
  // A class trainer of this id teaches dozens of spells by level 20; none
  // means the id is wrong or the world DB is not the one the core loads.
  if (spells.length < 10) throw new Error(`trainer ${loadout.trainerId} (class ${loadout.class}) lists ${spells.length} spells up to level ${maxLevel}; expected the class trainer`);
  return spells;
}

/**
 * A fresh character's backpack holds 16, a few taken by what it is created
 * with; a loadout whose gear and bags together pass 12 (a raid set's 17 pieces
 * and four bags) cannot land at once, so its bags are stored and worn in a
 * round of their own first. The level-20 sets (at most ten pieces and two
 * bags) never reach it, so their staging is the one round it always was.
 */
export const BACKPACK_ROOM = 12;
export function bagsFirst(l: Pick<Loadout, "gear" | "bags">): boolean {
  return l.gear.length + l.bags.length > BACKPACK_ROOM;
}

/** Equipment slots 0-18; the worn bags (19-22) and the backpack follow. */
const EQUIPMENT_END = 19;
/** The Hearthstone, which a member keeps: a party hearths to its city. */
export const HEARTHSTONE = 6948;

/**
 * What character creation left in a bracket member's bags, to clear before
 * its supplies land: every carried entry that is neither the loadout's
 * (gear, bags, supplies), a scenario key nor the Hearthstone, so the starter
 * pieces the equipment move swapped out (Recruit's, Neophyte's, a Worn
 * weapon) and the starter bread and water. An entry also worn is skipped,
 * since the core's subtract would reach the worn one too. Only a bracket's:
 * the level-20 and level-24 party (the scored Deadmines groups) and the
 * level-80 kit stage as they always have. Pure.
 */
export function starterLeftovers(
  loadout: Pick<Loadout, "level" | "gear" | "bags" | "supplies">,
  carried: ReadonlyMap<number, number>,
  worn: ReadonlySet<number>,
  keys: readonly number[] = [],
): StockLine[] {
  if (!clearsStarterLeftovers(loadout)) return [];
  const kit = new Set([HEARTHSTONE, ...keys, ...loadout.gear.map((g) => g.item), ...loadout.bags.map((b) => b.item), ...loadout.supplies.map((s) => s.item)]);
  return [...carried]
    .filter(([item, count]) => count > 0 && !kit.has(item) && !worn.has(item))
    .sort((a, b) => a[0] - b[0])
    .map(([item, count]) => ({ item, name: `item ${item}`, count }));
}

/** The client opcode that makes the leader's group a raid (`WorldSession::HandleGroupRaidConvertOpcode`). */
export const RAID_CONVERT_OPCODE = "CMSG_GROUP_RAID_CONVERT";

/** The leader's side of the convert, as `convertToRaid` needs it: the SDK's raw action and its group view, and a dedicated method if the SDK grows one. */
export type RaidLeader = Pick<WrathClient, "raw" | "state"> & { convertToRaid?: () => Promise<unknown> };

/**
 * Make the leader's group a raid, through the client's own packet, and wait
 * until the server's group list says so. A dedicated SDK method is preferred
 * when the SDK has one (the stack's rule is one audited path per opcode, so a
 * method takes the opcode off the raw allowlist); until then it is the raw
 * action. A module whose raw allowlist does not carry the opcode refuses it
 * (`opcode_not_allowed`), which ends the staging at the group step with the
 * reason, after every member is staged and before any run launches. The raid
 * is ten-player normal without asking: a group takes its leader's raid
 * difficulty when it is created (`Group::Create`), and a fresh character's is
 * 10-player normal (`instance_mode_mask` 0, `Player::LoadFromDB`).
 */
export async function convertToRaid(lead: RaidLeader, opts: { timeoutMs?: number; pollMs?: number } = {}): Promise<void> {
  try {
    if (typeof lead.convertToRaid === "function") await lead.convertToRaid();
    else await lead.raw(RAID_CONVERT_OPCODE);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // The SDK's WrathRequestError carries the module's code; its message
    // ("module rejected request: opcode_not_allowed (…)") names it too.
    const code = typeof e === "object" && e !== null && "code" in e ? (e as { code: unknown }).code : undefined;
    throw new Error(
      code === "opcode_not_allowed" || /opcode_not_allowed/.test(msg)
        ? `the module refused ${RAID_CONVERT_OPCODE} (not on its raw allowlist): a raid needs the stack release that allows it; ${msg}`
        : `${RAID_CONVERT_OPCODE} failed: ${msg}`,
    );
  }
  const deadline = Date.now() + (opts.timeoutMs ?? 10_000);
  while (lead.state.group()?.raid !== true) {
    if (Date.now() > deadline) throw new Error(`sent ${RAID_CONVERT_OPCODE}, but the leader's group is still not a raid (the server ignores a convert from a group of one, or from a member who is not the leader)`);
    await Bun.sleep(opts.pollMs ?? 200);
  }
}

type Member = {
  index: number;
  /** The scenario spot it stands on: its member order in a party, the drawn spot of a solo staged start. */
  spot: number;
  id: string;
  account: string;
  character: string;
  runId: string;
  loadout: Loadout;
  guid?: number;
  spells?: number[];
  /** A raid member's trainer rows, filtered into `spells` once the talent frame is read. */
  trainerRows?: TrainerRow[];
};

const sleep = (ms: number) => Bun.sleep(ms);

/**
 * Stage a party. Resolves with what was staged, or with the step and member
 * that failed; it does not throw for a staging failure. Every session it
 * opened is logged out before it resolves. A failure leaves the accounts'
 * characters wherever they got to: the next staging deletes them first, and
 * nothing else reads them.
 */
export async function stageParty(req: StageRequest, opts: StageOptions = {}): Promise<StageOutcome> {
  const t0 = Date.now();
  const log = opts.log ?? ((m: string) => console.log(`[stage-party] ${m}`));
  const saveWaitMs = opts.saveWaitMs ?? 90_000;
  let step: StageStep = "request";
  const clients = new Set<WrathClient>();
  let sql: SQL | undefined = opts.sql;
  const ownSql = opts.sql === undefined;
  try {
    const errors = checkStageRequest(req);
    if (errors.length) throw new StageFailure("request", errors.join("; "));

    step = "preflight";
    const base = (opts.moduleUrl ?? moduleBase()).replace(/\/+$/, "");
    const secret = opts.moduleSecret ?? MODULE_SECRET;
    if (!secret) throw new StageFailure("preflight", "no module port secret (WRATHBENCH_MODULE_SECRET); the stager opens utility sessions with it");
    const soap = opts.soap ?? soapFromEnv();
    // Where it stages, before anything is asked or touched: a world's module, SOAP and schema, or the shared world's.
    log(`staging on module ${base}, SOAP ${soap.url}${ownSql ? `, characters schema ${connectOptions().database}` : ""}`);
    await soap.check().catch((e) => {
      throw new StageFailure("preflight", `SOAP refused STAGER before anything was touched: ${e instanceof Error ? e.message : String(e)}`);
    });
    sql ??= await connectDb();
    const scenario = SCENARIOS[req.scenario as keyof typeof SCENARIOS];
    const keys: readonly number[] = (scenario as Scenario).keys ?? [];
    if (req.kit === "creation") return await stageCreation(req, scenario as Scenario, { base, secret, soap, sql, log, saveWaitMs, t0, clients });
    const members: Member[] = req.members.map((m, index) => {
      // A solo staged character wears its class's loadout whatever role it plays in a party, on its drawn spot.
      const loadout = req.kit === "loadout" ? soloLoadout(m, req.level) : stagedLoadout(m, req.level);
      if (typeof loadout === "string") throw new StageFailure("request", `${m.member}: ${loadout}`, m.character);
      return { index, spot: req.kit === "loadout" ? (req.spot ?? 0) : index, id: m.member, account: m.account, character: m.character, runId: m.runId, loadout };
    });
    for (const m of members) {
      // A loadout built for its one level (a raid's, a bracket's) drops trainer rows past a talent it does not take.
      if (m.loadout.level !== undefined) m.trainerRows = await readTrainerRows(sql, m.loadout, req.level);
      else m.spells = await readTrainerSpells(sql, m.loadout, req.level);
    }
    log(`party ${req.party} (${req.campaign}@${req.version}, scenario ${req.scenario}, level ${req.level}): ${members.map((m) => `${m.character} (${m.id}, ${m.loadout.label}) on ${m.account} for ${m.runId}`).join(", ")}`);

    const token = (m: Member, phase: string) => `stage-${req.party.replace(/[^\w-]/g, "-").slice(0, 40)}-${m.account}-${phase}-${crypto.randomUUID()}`;
    const open = async (m: Member, phase: string): Promise<WrathClient> => {
      const c = await connectModule({ baseUrl: base, token: token(m, phase), secret, account: m.account });
      clients.add(c);
      return c;
    };
    const close = async (c: WrathClient, logout: boolean): Promise<void> => {
      if (logout) await c.logout();
      c.close();
      clients.delete(c);
    };
    /** Each member's leg in parallel; the first failure is the result, after every leg has settled. */
    const each = async (s: StageStep, fn: (m: Member) => Promise<void>): Promise<void> => {
      step = s;
      const settled = await Promise.allSettled(members.map(fn));
      const bad = settled.findIndex((r) => r.status === "rejected");
      if (bad >= 0) {
        const reason = (settled[bad] as PromiseRejectedResult).reason;
        if (reason instanceof StageFailure) throw reason;
        throw new StageFailure(s, reason instanceof Error ? reason.message : String(reason), members[bad]!.character);
      }
    };
    /** Wait until the bag view holds `want` of each entry beyond `baseline`. */
    const waitForItems = async (c: WrathClient, baseline: Map<number, number>, lines: readonly StockLine[], what: string): Promise<void> => {
      const want = new Map<number, number>();
      for (const l of lines) want.set(l.item, (want.get(l.item) ?? baseline.get(l.item) ?? 0) + l.count);
      const deadline = Date.now() + 15_000;
      for (;;) {
        const have = countByItem(c.state.bag().items);
        const short = [...want].filter(([item, n]) => (have.get(item) ?? 0) < n);
        if (short.length === 0) return;
        if (Date.now() > deadline) {
          throw new Error(`${what}: still short after .additem: ${short.map(([item, n]) => `${item} has ${have.get(item) ?? 0}/${n}`).join(", ")} (bags full, or the store failed)`);
        }
        await sleep(250);
      }
    };
    /** Wait until the bag view holds none of `lines`' entries, and answer what it still holds after 15 s: the subtract's lines that did not land. */
    const waitForGone = async (c: WrathClient, lines: readonly StockLine[]): Promise<string[]> => {
      const deadline = Date.now() + 15_000;
      for (;;) {
        const have = countByItem(c.state.bag().items);
        const left = lines.filter((l) => (have.get(l.item) ?? 0) > 0);
        if (left.length === 0 || Date.now() > deadline) return left.map((l) => `${l.item} x${have.get(l.item)}`);
        await sleep(250);
      }
    };
    const sessionAtLeast = async (since: number) => {
      const left = 1500 - (Date.now() - since);
      if (left > 0) await sleep(left); // logout_time is in seconds; see waitForNewSave
    };

    // 1 + 2: fresh character, talent check, scenario.
    await each("reset", async (m) => {
      const ctx: FixtureContext = {
        base,
        account: m.account,
        character: m.character,
        token: token(m, "list"),
        log,
        fail: (msg) => {
          throw new StageFailure("reset", msg, m.character);
        },
        createAndLogout: async () => {},
        contendedDeadlineMs: 3 * 60_000,
        contendedRetryMs: 10_000,
      };
      const names = await characterNames(ctx);
      if (names.length) {
        const c = await connectModule({ baseUrl: base, token: token(m, "del"), secret, account: m.account, subscribeEvents: false });
        try {
          for (const name of names) await c.deleteCharacter(name, { account: m.account });
        } finally {
          c.close();
        }
        log(`  ${m.account}: deleted ${names.join(", ")}`);
      }
      const left = await characterNames(ctx);
      if (left.length) throw new StageFailure("reset", `${m.account} still holds ${left.join(", ")} after the deletes`, m.character);

      const c = await open(m, "create");
      await c.createSession({ account: m.account, character: m.character, race: m.loadout.race, class: m.loadout.class });
      const frame = await c.queryTalentTree();
      const bad = checkTalentsAgainstFrame(m.loadout, frame);
      // Log out before throwing: the character exists but has no talent rows yet.
      await close(c, true);
      if (bad.length) throw new StageFailure("create", `talent preset does not match the module's frame, nothing written: ${bad.join("; ")}`, m.character);
      // A raid member's trainer rows past a talent it does not take are dropped against the module's own frame.
      if (m.trainerRows !== undefined) m.spells = raidTrainerSpells(m.loadout, m.trainerRows, frame);
      const row = await readCharacter(sql!, m.account, m.character);
      if (!row) throw new StageFailure("create", `${m.character} is not in the characters table after its create`, m.character);
      await waitUntilOffline(sql!, row, saveWaitMs);
      m.guid = row.guid;
      const placed = partyScenario(m.loadout, m.spells!, scenario, req.level, m.spot);
      await applyStatements(sql!, buildStatements(row.guid, placed));
      log(`  ${m.character}: created (guid ${row.guid}) and placed: ${placed.description}`);
    });

    // 3 + 4: gear and bags through SOAP while online, then the offline equipment move.
    /** One round: store `lines` while online, log out, then move what `targetsOf` names to its slots offline. */
    const storeAndEquip = async (m: Member, lines: readonly StockLine[], targetsOf: (rows: InventoryRow[]) => EquipTarget[], clear: readonly number[], what: string): Promise<void> => {
      const before: CharacterRow = await snapshot(sql!, m.guid!);
      const c = await open(m, "gear");
      const loginAt = Date.now();
      await c.createSession({ account: m.account, character: m.character });
      await sleep(1000); // the login burst, so the bag view has its baseline
      const baseline = countByItem(c.state.bag().items);
      for (const l of lines) await soap.addItem(m.character, l.item, l.count);
      await waitForItems(c, baseline, lines, `${m.character} ${what}`);
      await sessionAtLeast(loginAt);
      await close(c, true);
      await waitForNewSave(sql!, before, saveWaitMs);

      const rows = await readInventory(sql!, m.guid!);
      const moves = buildEquipStatements(m.guid!, rows, targetsOf(rows), clear);
      await applyStatements(sql!, moves);
      log(`  ${m.character}: ${lines.length} items stored by the server, ${moves.length / 2} moved to their slots`);
    };
    await each("gear", async (m) => {
      const gear = m.loadout.gear.map((g) => ({ item: g.item, name: g.name, count: 1 }));
      const gearTargets = m.loadout.gear.map((g) => ({ entry: g.item, slot: g.slot }));
      const clear = m.loadout.gear.some((g) => g.twoHand) ? [OFFHAND_SLOT] : [];
      if (!bagsFirst(m.loadout)) {
        await storeAndEquip(m, [...gear, ...m.loadout.bags], (rows) => [...gearTargets, ...bagTargets(rows, m.loadout.bags)], clear, "gear");
        return;
      }
      // A raid set does not fit a fresh backpack: the bags are worn first, in a round of their own.
      await storeAndEquip(m, m.loadout.bags, (rows) => bagTargets(rows, m.loadout.bags), [], "bags");
      await storeAndEquip(m, gear, () => gearTargets, clear, "gear");
      // A raid set's enchants and gems, on the rows the move just put in their slots, still offline.
      const targets = enchantTargets(m.loadout);
      if (targets.length) {
        await applyStatements(sql!, buildEnchantStatements(m.guid!, await readInventory(sql!, m.guid!), targets));
        log(`  ${m.character}: ${targets.length} worn pieces enchanted and socketed`);
      }
    });

    // 5: everyone in together: supplies, the worn-gear check, the party.
    step = "supplies";
    const befores = new Map<number, CharacterRow>();
    for (const m of members) befores.set(m.index, await snapshot(sql, m.guid!));
    const online = new Map<number, WrathClient>();
    const loginAt = Date.now();
    await each("supplies", async (m) => {
      const c = await open(m, "party");
      online.set(m.index, c);
      await c.createSession({ account: m.account, character: m.character });
      await sleep(1000);
      // A bracket member's starter leftovers go first, read back off the bag view. Best effort: one that
      // stays is logged and the staging goes on, as it did before the clearing.
      const worn = new Set((await readInventory(sql!, m.guid!)).filter((r) => r.bag === 0 && r.slot < EQUIPMENT_END).map((r) => r.entry));
      const leftovers = starterLeftovers(m.loadout, countByItem(c.state.bag().items), worn, m.index === 0 ? keys : []);
      if (leftovers.length) {
        for (const l of leftovers) {
          await soap.removeItem(m.character, l.item, l.count).catch((e: unknown) => log(`  ${m.character}: could not clear ${l.item} x${l.count}: ${e instanceof Error ? e.message : String(e)}`));
        }
        const stayed = await waitForGone(c, leftovers);
        log(`  ${m.character}: cleared ${leftovers.map((l) => `${l.item} x${l.count}`).join(", ")} left by character creation${stayed.length ? `; still carried: ${stayed.join(", ")}` : ""}`);
      }
      const baseline = countByItem(c.state.bag().items);
      for (const l of m.loadout.supplies) await soap.addItem(m.character, l.item, l.count);
      await waitForItems(c, baseline, m.loadout.supplies, `${m.character} supplies`);
      if (m.index === 0) for (const key of keys) await soap.addItem(m.character, key, 1);
      // The scenario's own items, the leader's (a solo character's), once its supplies are in.
      const items = (scenario as Scenario).items ?? [];
      if (m.index === 0 && items.length) {
        // Its worn bags, as the gear round's save left them: what the bag view must show before a fill is sized.
        const wornBags = (await readInventory(sql!, m.guid!)).filter((r) => r.bag === 0 && r.slot >= 19 && r.slot <= 22).length;
        log(`  ${m.character}: carries ${(await addScenarioItems(c, m.character, items, soap, { wornBags })).join("; ")}`);
      }
    });

    const staged: StagedMember[] = [];
    await each("verify", async (m) => {
      const c = online.get(m.index)!;
      const equipped: Record<number, number> = {};
      for (const it of c.state.inventory) if (it.slot < 19 && it.itemId !== undefined) equipped[it.slot] = it.itemId;
      const missing = m.loadout.gear.filter((g) => equipped[g.slot] !== g.item);
      if (missing.length) {
        throw new Error(
          `the loader did not wear ${missing.map((g) => `${g.name} (${g.item}) in slot ${g.slot}, found ${equipped[g.slot] ?? "nothing"}`).join("; ")}` +
            ` — it mails what it will not equip; the design's fallback is to leave the gear in the bags (GROUP-PLAY.md §3 step 4)`,
        );
      }
      const level = c.state.self.level?.value;
      if (level !== req.level) throw new Error(`${m.character} is level ${level}, expected ${req.level}`);
      staged.push({ member: m.id, account: m.account, character: m.character, loadout: m.loadout.id, characterGuid: m.guid!, equipped, talents: m.loadout.talents.map((t) => t.spell) });
    });

    step = "group";
    const leader = members[0]!;
    const lead = online.get(leader.index)!;
    // A raid's door admits a raid group only (MapMgr::PlayerCannotEnter), and
    // a group holds five: the leader converts once the first member is in
    // (the core ignores a convert from a group of one), before the sixth.
    const raidGroup = groupKind(req.scenario) === "raid";
    for (const [i, m] of members.slice(1).entries()) {
      const c = online.get(m.index)!;
      const invited = await lead.inviteToGroup(m.character, { timeout: 10_000 });
      if (!invited.ok) throw new StageFailure("group", `${leader.character} could not invite ${m.character}: ${invited.hint}`, m.character);
      await c.events.waitForOpcode("SMSG_GROUP_INVITE", { timeout: 10_000 });
      const g = await c.acceptGroupInvite({ timeout: 10_000 });
      if ("status" in g) throw new StageFailure("group", `${m.character} could not accept ${leader.character}'s invite: ${g.hint}`, m.character);
      if (!g.inGroup || g.leaderName !== leader.character) {
        throw new StageFailure("group", `${m.character} accepted but lists leader ${g.leaderName} (inGroup ${g.inGroup})`, m.character);
      }
      if (raidGroup && i === 0) {
        await convertToRaid(lead).catch((e) => {
          throw new StageFailure("group", e instanceof Error ? e.message : String(e), leader.character);
        });
        log(`  ${leader.character} converted the group to a raid`);
      }
    }
    if (members.length > 1) {
      const deadline = Date.now() + 10_000;
      const want = members.slice(1).map((m) => m.character);
      while (Date.now() < deadline && !want.every((n) => lead.state.group()?.members.some((x) => x.name === n))) await sleep(200);
      const listed = lead.state.group()?.members.map((x) => x.name) ?? [];
      const absent = want.filter((n) => !listed.includes(n));
      if (absent.length) throw new StageFailure("group", `${leader.character}'s party lists ${listed.join(", ") || "nobody"}; missing ${absent.join(", ")}`);
      log(`  party formed: ${leader.character} leads ${want.join(", ")}`);
    }

    step = "logout";
    const left = 1500 - (Date.now() - loginAt);
    if (left > 0) await sleep(left);
    for (const [, c] of online) await close(c, true);
    await each("logout", async (m) => {
      await waitForNewSave(sql!, befores.get(m.index)!, saveWaitMs);
      // A member killed while it stood staged is refused, never handed to a run as a ghost.
      const dead = await deathInDb(sql!, m.guid!);
      if (dead) throw new StageFailure("logout", `${m.character} died while it was staged (${dead}): a creature near its spot, most likely; nothing is handed to a run`, m.character);
      // That save holds the health of the naked gear login, clamped; the run's login clamps this to the geared maximum.
      await applyStatements(sql!, buildRestedStatements(m.guid!));
    });
    if (keys.length) {
      const missing = missingKeys(await readInventory(sql, leader.guid!), keys);
      if (missing.length) throw new StageFailure("supplies", `the saved inventory lacks key ${missing.join(", ")} after .additem`, leader.character);
      log(`  ${leader.character} carries ${keys.length === 1 ? "key" : "keys"} ${keys.join(", ")}`);
    }

    const ms = Date.now() - t0;
    const detail = `staged ${members.length} for party ${req.party} in ${Math.round(ms / 1000)}s: ${members.map((m) => `${m.character} (${m.loadout.label})`).join(", ")}; ${leader.character} leads`;
    log(detail);
    return { ok: true, detail, leader: leader.character, members: staged.sort((a, b) => req.members.findIndex((x) => x.member === a.member) - req.members.findIndex((x) => x.member === b.member)), ms };
  } catch (e) {
    const ms = Date.now() - t0;
    if (e instanceof StageFailure) {
      return { ok: false, step: e.step, ...(e.member ? { member: e.member } : {}), reason: `${e.step}${e.member ? ` (${e.member})` : ""}: ${e.message}`, ms };
    }
    return { ok: false, step, reason: `${step}: ${e instanceof Error ? e.message : String(e)}`, ms };
  } finally {
    // No session is left open on any member's account: their runs log in next.
    for (const c of clients) {
      await c.logout().catch(() => {});
      c.close();
    }
    if (ownSql && sql) await sql.close().catch(() => {});
  }
}

/** What `addScenarioItems` reads of an online character: its bag view. */
export type BagReader = {
  state: { bag(): { items: readonly { itemId: number | undefined; count: number | undefined }[]; freeSlots: number; bags: readonly { numSlots: number }[] } };
};

/**
 * Wait until an online character's bag view is whole. The SDK gives no
 * signal that it is: the view is folded from the login's create blocks as
 * they arrive, and before a worn bag's own block lands it reads as no bag
 * and its slots are missing from `freeSlots`. So the view counts as whole
 * once it shows every bag the saved inventory says the character wears
 * (`wornBags`, equipment slots 19-22), each with its size, and the carried
 * items it lists have not changed across two reads. Throws after
 * `timeoutMs`.
 */
export async function waitForBagView(c: BagReader, wornBags: number, opts: { timeoutMs?: number; pollMs?: number } = {}): Promise<void> {
  const pollMs = opts.pollMs ?? 250;
  const deadline = Date.now() + (opts.timeoutMs ?? 15_000);
  let last = -1;
  for (;;) {
    const view = c.state.bag();
    const whole = view.bags.length === wornBags && view.bags.every((b) => b.numSlots > 0);
    if (whole && view.items.length === last) return;
    last = whole ? view.items.length : -1;
    if (Date.now() > deadline) {
      throw new Error(`the bag view shows ${view.bags.length} of the ${wornBags} worn bags the saved inventory holds${whole ? ", and its items kept changing" : ""}: the login's inventory never arrived whole`);
    }
    await Bun.sleep(pollMs);
  }
}

/** How many of a filling item leave `leave` slots free of `freeSlots`: never fewer than none. */
export function fillCount(freeSlots: number, leave: number): number {
  return Math.max(0, freeSlots - leave);
}

/**
 * Give an online character its scenario's items (`Scenario.items`) over
 * SOAP, in order, and wait on its bag view until each line has landed: a
 * count as given, a fill as many as leave its `leave` slots free, sized off
 * the bag view once it is whole (`waitForBagView`) and every line before it
 * landed. Returns what it gave, one line each, for the log. Throws when a
 * line does not land (bags full, or the store failed), and when a fill
 * leaves any other number of slots free than its `leave`.
 */
export async function addScenarioItems(
  c: BagReader,
  character: string,
  items: readonly ScenarioItem[],
  soap: Pick<SoapClient, "addItem">,
  opts: { wornBags: number; timeoutMs?: number; pollMs?: number },
): Promise<string[]> {
  const given: string[] = [];
  await waitForBagView(c, opts.wornBags, opts);
  for (const it of items) {
    const n = "count" in it ? it.count : fillCount(c.state.bag().freeSlots, it.fill.leave);
    if (n > 0) {
      const baseline = countByItem(c.state.bag().items);
      await soap.addItem(character, it.entry, n);
      const want = (baseline.get(it.entry) ?? 0) + n;
      const deadline = Date.now() + (opts.timeoutMs ?? 15_000);
      for (;;) {
        const have = countByItem(c.state.bag().items).get(it.entry) ?? 0;
        if (have >= want) break;
        if (Date.now() > deadline) throw new Error(`${character} items: ${it.entry} has ${have}/${want} after .additem (bags full, or the store failed)`);
        await Bun.sleep(opts.pollMs ?? 250);
      }
    }
    if ("fill" in it) {
      // A fill is what the scenario is about: exactly `leave` slots free, or the staging fails.
      const free = c.state.bag().freeSlots;
      if (free !== it.fill.leave) {
        throw new Error(`${character} items: after a fill of ${it.entry} x${n} the bags have ${free} slots free, not the ${it.fill.leave} the scenario leaves (${n === 0 ? "they were already fuller than that" : "the item stacks, or the view was not whole"})`);
      }
    }
    given.push(`${it.entry} x${n}${"fill" in it ? `, leaving ${it.fill.leave} slots free` : ""}`);
  }
  return given;
}

/** What `stageParty` hands a creation kit's staging once its preflight passed. */
type CreationContext = {
  base: string;
  secret: string;
  soap: SoapClient;
  sql: SQL;
  log: (msg: string) => void;
  saveWaitMs: number;
  t0: number;
  /** `stageParty`'s open sessions, which its `finally` logs out whatever happens here. */
  clients: Set<WrathClient>;
};

/**
 * A creation kit's one character (`kit: "creation"`): the account emptied,
 * the character created through `POST /session` as a client creates one,
 * logged out, and then its scenario written as the smoke fixtures write
 * theirs (`apply.ts`) — level, position on the drawn spot, homebind, quests,
 * money, taxi nodes, the scenario's own spells, skills at the level's cap —
 * and its health and power full. No gear round, no trainer spells, no
 * talents and no group: the character is what character creation made it,
 * at the scenario's level and in its place. A failure throws a
 * `StageFailure`, which `stageParty` answers with.
 */
async function stageCreation(req: StageRequest, scenario: Scenario, ctx: CreationContext): Promise<StageOutcome> {
  const { base, secret, sql, log, saveWaitMs, t0, clients } = ctx;
  const m = req.members[0]!;
  const spot = req.spot ?? 0;
  const token = (phase: string) => `stage-${req.party.replace(/[^\w-]/g, "-").slice(0, 40)}-${m.account}-${phase}-${crypto.randomUUID()}`;
  log(`solo ${req.party} (${req.campaign}@${req.version}, scenario ${req.scenario} spot ${spot}, level ${req.level}, kit creation): ${m.character} (race ${m.race}, class ${m.class}) on ${m.account} for ${m.runId}`);

  const fixture: FixtureContext = {
    base,
    account: m.account,
    character: m.character,
    token: token("list"),
    log,
    fail: (msg) => {
      throw new StageFailure("reset", msg, m.character);
    },
    createAndLogout: async () => {},
    contendedDeadlineMs: 3 * 60_000,
    contendedRetryMs: 10_000,
  };
  const names = await characterNames(fixture);
  if (names.length) {
    const c = await connectModule({ baseUrl: base, token: token("del"), secret, account: m.account, subscribeEvents: false });
    try {
      for (const name of names) await c.deleteCharacter(name, { account: m.account });
    } finally {
      c.close();
    }
    log(`  ${m.account}: deleted ${names.join(", ")}`);
  }
  const left = await characterNames(fixture);
  if (left.length) throw new StageFailure("reset", `${m.account} still holds ${left.join(", ")} after the deletes`, m.character);

  const c = await connectModule({ baseUrl: base, token: token("create"), secret, account: m.account });
  clients.add(c);
  try {
    await c.createSession({ account: m.account, character: m.character, race: m.race, class: m.class });
  } catch (e) {
    throw new StageFailure("create", e instanceof Error ? e.message : String(e), m.character);
  }
  await c.logout();
  c.close();
  clients.delete(c);
  const row = await readCharacter(sql, m.account, m.character);
  if (!row) throw new StageFailure("create", `${m.character} is not in the characters table after its create`, m.character);
  await waitUntilOffline(sql, row, saveWaitMs);
  const placed = creationScenario(scenario, spot);
  await applyStatements(sql, buildStatements(row.guid, placed));
  log(`  ${m.character}: created (guid ${row.guid}) and placed: ${placed.description}`);
  // The scenario's items, given online (the server's own generator) in a login of their own, where it now stands.
  const items = scenario.items ?? [];
  if (items.length) {
    const before = await snapshot(sql, row.guid);
    const s = await connectModule({ baseUrl: base, token: token("items"), secret, account: m.account });
    clients.add(s);
    const loginAt = Date.now();
    try {
      await s.createSession({ account: m.account, character: m.character });
    } catch (e) {
      throw new StageFailure("supplies", e instanceof Error ? e.message : String(e), m.character);
    }
    // The bag view is waited on until it is whole (`waitForBagView`): a created character wears the bags its save holds.
    const wornBags = (await readInventory(sql, row.guid)).filter((r) => r.bag === 0 && r.slot >= 19 && r.slot <= 22).length;
    const given = await addScenarioItems(s, m.character, items, ctx.soap, { wornBags }).catch((e: unknown) => {
      throw new StageFailure("supplies", e instanceof Error ? e.message : String(e), m.character);
    });
    const left = 1500 - (Date.now() - loginAt);
    if (left > 0) await Bun.sleep(left); // logout_time is in seconds; see waitForNewSave
    await s.logout();
    s.close();
    clients.delete(s);
    await waitForNewSave(sql, before, saveWaitMs);
    log(`  ${m.character}: carries ${given.join("; ")}`);
  }
  // Health and power full, after the last save.
  await applyStatements(sql, buildRestedStatements(row.guid));
  const dead = await deathInDb(sql, row.guid);
  if (dead) throw new StageFailure("logout", `${m.character} is dead after its staging (${dead}); nothing is handed to a run`, m.character);

  const ms = Date.now() - t0;
  const detail = `staged ${m.character} alone in ${Math.round(ms / 1000)}s: created as race ${m.race}, class ${m.class}, at level ${req.level} on spot ${spot} of ${req.scenario}`;
  log(detail);
  return {
    ok: true,
    detail,
    leader: m.character,
    members: [{ member: m.member, account: m.account, character: m.character, loadout: "creation", characterGuid: row.guid, equipped: {}, talents: [] }],
    ms,
  };
}

/** The core's `PLAYER_FLAGS_GHOST`: a released spirit. */
const PLAYER_FLAGS_GHOST = 0x10;

/**
 * Why a staged member's saved row is dead, or null when it is alive: a ghost,
 * a body at no health, or a corpse lying somewhere. A member stands online
 * and undriven for minutes while it is staged, and one that a creature by
 * its spot killed meanwhile would hand its run a ghost at a graveyard.
 */
export function deathOf(row: { playerFlags: number; health: number }, corpse: { posX: number; posY: number; posZ: number; mapId: number } | null): string | null {
  const ghost = (row.playerFlags & PLAYER_FLAGS_GHOST) !== 0;
  if (!ghost && row.health > 0 && !corpse) return null;
  const how = ghost ? "a ghost" : row.health <= 0 ? "dead" : "alive with a corpse";
  const at = corpse ? `, its corpse on map ${corpse.mapId} at (${corpse.posX.toFixed(1)}, ${corpse.posY.toFixed(1)}, ${corpse.posZ.toFixed(1)})` : "";
  return `${how}${at}`;
}

/** `deathOf` for a member's saved row and corpse. */
async function deathInDb(sql: SQL, guid: number): Promise<string | null> {
  const rows = (await sql.unsafe(`SELECT playerFlags, health FROM characters WHERE guid = ?`, [guid])) as { playerFlags: number; health: number }[];
  if (!rows[0]) throw new Error(`character ${guid} vanished`);
  const corpses = (await sql.unsafe(`SELECT posX, posY, posZ, mapId FROM corpse WHERE guid = ?`, [guid])) as { posX: number; posY: number; posZ: number; mapId: number }[];
  return deathOf({ playerFlags: Number(rows[0].playerFlags), health: Number(rows[0].health) }, corpses[0] ? { posX: Number(corpses[0].posX), posY: Number(corpses[0].posY), posZ: Number(corpses[0].posZ), mapId: Number(corpses[0].mapId) } : null);
}

// --------------------------------------------------------------------- CLI

const USAGE = "usage: bun infra/fixtures/stage-party.ts --request <-|file>   |   --example";

export type CliArgs = { kind: "request"; source: string } | { kind: "example" };

function parseCliArgs(argv: readonly string[]): CliArgs {
  if (argv.length === 1 && argv[0] === "--example") return { kind: "example" };
  if (argv.length === 2 && argv[0] === "--request" && argv[1]) return { kind: "request", source: argv[1] };
  throw new Error(USAGE);
}

/**
 * The roster's line for a staging that succeeded: the detail for its log, and
 * each member's character guid as the session record writes one (a player's
 * guid is its low part, in decimal), for the members' campaign files.
 */
export function stageResultLine(out: Extract<StageOutcome, { ok: true }>): string {
  return JSON.stringify({ ok: true, detail: out.detail, members: out.members.map((m) => ({ member: m.member, guid: guidKey(BigInt(m.characterGuid)) })) });
}

/** Exit 0 staged (last stdout line `{"ok":true,"detail":…,"members":[…]}`), 1 a staging that failed, 2 refused; the reason is stderr's last line. */
async function main(argv: readonly string[]): Promise<number> {
  let args: CliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
  if (args.kind === "example") {
    console.log(JSON.stringify(defaultStageRequest(), null, 2));
    return 0;
  }
  let doc: unknown;
  try {
    const text = args.source === "-" ? await Bun.stdin.text() : await Bun.file(args.source).text();
    doc = JSON.parse(text);
  } catch (e) {
    console.error(`stage-party: the request is not readable JSON: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  const parsed = parseStageRequest(doc);
  if (!parsed.ok) {
    console.error(`stage-party: refused the request: ${parsed.errors.join("; ")}`);
    return 2;
  }
  const refused = checkStageRequest(parsed.request);
  if (refused.length) {
    console.error(`stage-party: refused the request: ${refused.join("; ")}`);
    return 2;
  }
  const out = await stageParty(parsed.request);
  // Bun.write resolves once the bytes are out, so the line the roster reads
  // is never lost to the exit that follows.
  if (!out.ok) {
    await Bun.write(Bun.stderr, `stage-party: ${out.reason}\n`);
    return 1;
  }
  await Bun.write(Bun.stdout, `${stageResultLine(out)}\n`);
  return 0;
}

if (import.meta.main) process.exit(await main(Bun.argv.slice(2)));
