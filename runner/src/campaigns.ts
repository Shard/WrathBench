/**
 * Probe campaigns: the commissioned middle lane, as the fleet schedules it.
 *
 * A campaign is a published definition swept by a set of models. The two
 * halves live apart:
 *
 * - **Static, published** (`campaign-defs/<id>@<version>`, written only by
 *   `campaign-publish.ts` from `runner/campaigns/<id>@<version>.json`): the
 *   question, the cells, the arms, the leash, what ends a run and what counts
 *   as a square done. Write-once: a change is a new version.
 * - **Dynamic, a store row** (`campaigns/<id>`, parsed here): which version is
 *   active, whether it is enabled, which roster entries sweep it and how many
 *   counted runs each owes per square, the account it is pinned to, and
 *   whether an unhealthy model is skipped.
 *
 * Three properties, each of which replaced a mechanism rather than adding one:
 *
 * - **The roster is a catalog.** An assignment names a roster entry for its
 *   credentials, model and effort; the definition supplies the task shape.
 * - **Completion is derived, never recorded.** A square is one (assignment,
 *   arm, cell); what it still owes is its `runsPerCell` minus the counted
 *   probe runs on disk stamped with that campaign, version, roster name, arm
 *   and cell — and nothing at all once the definition's `maxAttemptsPerCell`
 *   launches have been made, so a square that only ever fails is abandoned
 *   instead of swept forever. Counting is per VERSION. `campaignSquares` is
 *   the one tally, read by the scheduler and the campaigns page alike.
 * - **A finished campaign is not archived.** `enabled: false` stops the
 *   scheduling; the results stay visible while the definition is published.
 *
 * One verdict is the operator's rather than the tally's: a version the row
 * lists in `concluded` is finished whatever its squares hold (operator,
 * 2026-10-21: deadmines@1–3, cleared under @3, whose runs all ended as
 * operator pauses). It launches and resumes nothing, and the page shows it
 * complete with its counts as they were.
 */

import { isEndReason } from "./end-conditions";
import { z } from "zod";
import { driverHasCompactWindow, launchLoopOf, moduleAloneLoopRefusal, moduleAloneSeedRefusal, parseSeedRef, refuseTenantAccount, runsProgramLoop, seededLaunchRefusal, wakeOnResultRefusal } from "./config";
import { DEFAULT_DRIVER, entryOf, isDriver } from "./drivers";
import type { RunPodsMode } from "./models";
import {
  armSeeds,
  armTakesModule,
  CAMPAIGN_NAME,
  campaignDefKey,
  campaignHash,
  campaignRef,
  issuesOf,
  publishedCampaignSchema,
  soloStartOf,
  type CampaignArm,
  type CampaignCell,
  type CampaignDefinition,
  type CampaignSource,
} from "./campaign-def";

/** One roster entry sweeping a campaign, and how many counted runs per square it owes. */
export const campaignAssignmentSchema = z
  .object({
    /** A roster name: the catalog entry whose model, effort and credentials the runs use. */
    model: z.string().min(1),
    runsPerCell: z.number().int().positive().default(1),
    /**
     * The arms this assignment sweeps, by id. Absent: every arm. An entry runs
     * one square at a time, so arms meant to run side by side are given to
     * separate entries, one arm each.
     */
    arms: z.array(z.string().min(1)).min(1).optional(),
  })
  .strict();
export type CampaignAssignment = z.infer<typeof campaignAssignmentSchema>;

/** A `campaigns/<id>` row. */
/** A party campaign's `accounts` when it draws them from the eval pool per attempt. */
export const DRAWN_ACCOUNTS = "evals";

export const campaignRowSchema = z
  .object({
    /** Which published version is active. Explicit, never "latest": a new publish must not re-target a sweep. */
    version: z.number().int().positive(),
    enabled: z.boolean().default(true),
    /** In priority order: the sweep spreads across them breadth-first. */
    assignments: z.array(campaignAssignmentSchema).default([]),
    /**
     * Pin the whole campaign to one account. Absent or null: it draws from the
     * account pool like anything else. A pinned campaign follows
     * the pinned-job account rules.
     */
    account: z.string().min(1).superRefine(refuseTenantAccount).nullable().optional(),
    /**
     * A party campaign's accounts (docs/proposals/GROUP-PLAY.md §2): the pin
     * generalised to a list, one account per member in member order, so the
     * whole party is pinned. Only a definition with a `party` takes it, and it
     * must take it, with exactly the party's size; `account` is then absent.
     * Each account follows the pinned-job account rules. Or `"evals"`: the
     * party draws its members' accounts from the eval pool (`EVAL01`…) per
     * attempt, which plays on a world of its own (`policy.worlds`), so two
     * party campaigns run side by side.
     */
    accounts: z.union([z.literal(DRAWN_ACCOUNTS), z.array(z.string().min(2).max(16).superRefine(refuseTenantAccount)).min(1)]).optional(),
    /**
     * The credential this campaign's launches take a slot on, by id
     * (`credentials/<id>`), for a pinned campaign: it overrides the
     * assignment's own placement for this campaign's runs and nothing else,
     * so the same entry's scored evals keep their own (operator, 2026-10-19:
     * the Deadmines party on the second Claude subscription). Checked against
     * the credentials and the assignments (`campaignCredentialProblem`).
     */
    credential: z.string().min(1).max(64).optional(),
    /**
     * Skip a model the projection considers unhealthy (retired, or cooling on
     * the defer ladder). Default true: burning a square against a dead
     * endpoint produces no observation.
     */
    excludeUnhealthy: z.boolean().default(true),
    /**
     * Versions of this campaign the operator has declared finished, whichever
     * version `version` names. Such a version owes nothing: no square of it
     * launches and no paused run of it resumes, and the campaigns page shows
     * it complete — marked as the operator's verdict — with the counts the
     * runs made (operator, 2026-10-21).
     */
    concluded: z
      .array(z.number().int().positive())
      .refine((vs) => new Set(vs).size === vs.length, { message: "concluded lists a version twice" })
      .optional(),
    /**
     * The modules (`module-defs`, by `<id>@<hash12>`) an arm that takes an
     * assigned module (`seed: "assigned"`) runs, one square each; an arm
     * that takes none is swept once whatever this lists. A module suite's
     * campaigns carry its measured modules here (`expandModuleSuites`).
     */
    modules: z
      .array(z.string().refine((v) => parseSeedRef(v).ok, { message: "a module is named <id>@<hash12>" }))
      .refine((vs) => new Set(vs).size === vs.length, { message: "modules lists a module twice" })
      .optional(),
  })
  .strict();

/** A definition as the store holds it, read and checked. */
export interface PublishedCampaign {
  /** `race-probe@1`. */
  ref: string;
  def: CampaignDefinition;
  hash: string;
  source: CampaignSource;
  publishedAt: number;
}

/** One campaign as everything downstream passes it around: the store row joined to its published definition. */
export interface Campaign {
  /** The campaign id — the store row's key and the definition's `id`. */
  name: string;
  version: number;
  published: PublishedCampaign;
  /** Every published version of this id, the active one included: a paused run follows its own. */
  versions: PublishedCampaign[];
  def: CampaignDefinition;
  enabled: boolean;
  assignments: CampaignAssignment[];
  /** The account the campaign is pinned to; for a party, its leader's (`accounts[0]`). */
  account?: string;
  /** A party campaign's pinned accounts, one per member in member order. */
  accounts?: string[];
  /**
   * A party campaign whose accounts are drawn from the eval pool per attempt
   * (`accounts: "evals"`): pinned like a party, with no `account` of its own.
   */
  drawsAccounts?: true;
  /** The credential this campaign's launches take (`campaigns.<id>.credential`); absent: the assignment's own placement. */
  credential?: string;
  excludeUnhealthy: boolean;
  /** The versions of this id the operator declared finished (`campaigns.<id>.concluded`); empty when none. */
  concluded: number[];
  /**
   * The modules an arm that takes an assigned module runs, one square each
   * (`campaigns.<id>.modules`, or a suite's measured ones); empty when none.
   */
  modules: string[];
  /** The module suite (`<id>@<version>`) this campaign is an expansion of, when it is one (`expandModuleSuites`). */
  suite?: string;
  /**
   * A suite's screening scope: the modules it is screening run only for
   * `model` (its primary subject), on `cells` (its climb split's), at
   * `runsPerCell` a square, and have no square for any other assignment or
   * cell. Every other module's squares are whole. Absent: no module screens.
   */
  screening?: { modules: string[]; model: string; cells: string[]; runsPerCell: number };
  /**
   * A suite's subjects by role, for an expansion of one: the primary (its
   * first subject, the climb target) and the hosted check (its second), as
   * the promotion rule and the research loop's caps read them; null where
   * the row names none.
   */
  roles?: { primary: string | null; hosted: string | null };
  /** The definition's cells and arms, here because every planner walks them. */
  cells: readonly CampaignCell[];
  arms: readonly CampaignArm[];
  resume: boolean;
  /** The definition's attempt cap, when it set one. */
  maxAttemptsPerCell?: number;
  /**
   * (assignment, arm) pairs that cannot launch as configured, found before
   * any launch (`campaignPairRefusals`): their squares stay in the grid and
   * are never scheduled. Empty when the roster was not consulted.
   */
  refusedPairs: { ref: string; arm: string; reason: string }[];
}

/**
 * A store row, a published definition or an (assignment, arm) pair the
 * parser could read but will not use, and why. Carried to `--status` and to
 * `/api/campaigns`; never dropped.
 */
export interface CampaignRefusal {
  /**
   * The store key (`campaigns/<id>`, `campaign-defs/<id>@<version>`), or
   * `<id>@<version>:<ref>:<arm>` for a pair.
   */
  key: string;
  reason: string;
  /** For a row: the campaign id, so its pin is refused and named. */
  campaign?: string;
}

/** The value an arm's args give a flag, or undefined when they do not name it. */
export function armArg(arm: CampaignArm, flag: string): string | undefined {
  const args = arm.args ?? [];
  const i = args.indexOf(`--${flag}`);
  if (i < 0) return undefined;
  const v = args[i + 1];
  return v === undefined || v.startsWith("--") ? "true" : v;
}

/** What the pair check needs of a roster entry. */
export interface PairRosterEntry {
  driver?: string | undefined;
  compactWindow?: string | undefined;
  /**
   * The fleet's refusal of the whole entry (`rosterEntryRefusal`, the one
   * verdict the parser's `FleetRosterEntry.refused` and the viewer both read:
   * a key it does not read, a base no credential provider serves, a pinned
   * credential that cannot carry it).
   */
  refused?: string | undefined;
}

/**
 * Where the fleet can launch an arm, as far as the reader knows: the fleet
 * setting `policy.runPods`, and whether the supervisor is on the cluster.
 * `onCluster` is known only to the supervisor itself; a reader that cannot
 * tell (the viewer, `--status`, the store's validator) leaves it out, and
 * nothing is refused on that ground.
 */
export interface PairLaunchContext {
  runPods: RunPodsMode;
  onCluster?: boolean;
}

/**
 * The (assignment, arm) pairs of a campaign that would fail at launch, said
 * before one is made: a failed launch spends an attempt, and three spend the
 * square.
 *
 * - **A pinned arm with nowhere to run.** An arm that names an `image` or a
 *   `command` runs only in a run pod, so while `policy.runPods` is not
 *   `probes`, or the supervisor is not on the cluster, every pair of it is
 *   refused: parked and shown, never launched, and back the tick the setting
 *   allows it. The launcher would refuse each launch anyway (`chooseLauncher`)
 *   — and before the run existed, so nothing counted the attempt.
 * - **The compaction window**, which an arm may vary (operator, 2026-10-11):
 *   an arm that sets `--compact-window` cannot run an assignment whose roster
 *   entry sets one too (the run would get the flag twice), nor one off the
 *   claude-code and codex drivers (no other harness has the window).
 * - **A refused roster entry.** Every pair of an assignment whose entry the
 *   parser refused: nothing schedules that entry, so its squares are parked
 *   here rather than offered. Otherwise a pinned campaign's next square could
 *   be one the planner then gates on the entry, every tick, and the
 *   campaign's other assignments would never get the account. The reason
 *   names the entry and not its refusal, which can name a host and goes to
 *   the public page; the refusal itself is the config's (`refusals`).
 *
 * One entry per pair, its reasons joined.
 */
export function campaignPairRefusals(
  c: Pick<Campaign, "name" | "version" | "assignments" | "arms">,
  roster: Readonly<Record<string, PairRosterEntry>>,
  launch?: PairLaunchContext,
): { ref: string; arm: string; reason: string }[] {
  const out: { ref: string; arm: string; reason: string }[] = [];
  for (const a of c.assignments) {
    const entry = roster[a.model];
    if (entry === undefined) continue;
    for (const arm of assignmentArms(c, a)) {
      const reasons: string[] = [];
      if (entry.refused !== undefined) reasons.push(`roster entry ${a.model} is refused, so nothing schedules it`);
      const pins = arm.image !== undefined ? `image ${arm.image}` : arm.command !== undefined ? `command ${arm.command.join(" ")}` : undefined;
      if (pins !== undefined && launch !== undefined) {
        if (launch.runPods !== "probes") {
          reasons.push(`arm ${arm.id} pins ${pins}, which runs only in a run pod, and policy.runPods is ${JSON.stringify(launch.runPods)} — set it to "probes" to launch it`);
        } else if (launch.onCluster === false) {
          reasons.push(`arm ${arm.id} pins ${pins}, which runs only in a run pod, and this supervisor is not on the cluster`);
        }
      }
      const window = armArg(arm, "compact-window");
      if (window !== undefined) {
        const driver = entry.driver ?? DEFAULT_DRIVER;
        if (!driverHasCompactWindow(driver)) {
          reasons.push(`arm ${arm.id} sets --compact-window ${window}, and ${a.model} runs on the ${driver} driver, which has no compaction window`);
        } else if (entry.compactWindow !== undefined) {
          reasons.push(`arm ${arm.id} sets --compact-window ${window}, and roster entry ${a.model} already sets compactWindow ${entry.compactWindow} — assign an entry with no window`);
        }
      }
      // The arm's loop as its launch resolves it (`launchLoopOf`): `--loop`
      // and `--yield` when it sets them, else the driver's default. The
      // program loop runs on the fixed loop, claude-code and codex (`runsProgramLoop`),
      // at fan-out too, and plays no route; `--yield` is a setting of
      // it. Refused here as `programLoopRefusal` refuses at launch.
      const d = entry.driver ?? DEFAULT_DRIVER;
      const askedLoop = armArg(arm, "loop");
      const yieldArg = armArg(arm, "yield");
      if (isDriver(d) && (askedLoop === undefined || askedLoop === "program" || askedLoop === "snippet")) {
        const resolved = launchLoopOf(
          { driver: d, ...(arm.agents === 1 ? { fanout: true } : {}) },
          { loop: askedLoop, ...(yieldArg !== undefined ? { yield: yieldArg !== "false" } : {}) },
        );
        if (resolved.loop === "program" && askedLoop === "program") {
          if (!runsProgramLoop(d)) reasons.push(`arm ${arm.id} sets --loop program, and ${a.model} runs on the ${d} driver, which runs a CLI's own turn loop`);
          else if (entryOf(d).route === true) reasons.push(`arm ${arm.id} sets --loop program, and ${a.model} runs on the ${d} driver, which plays a scripted route`);
        } else if (resolved.loop !== "program" && resolved.yield === true) {
          reasons.push(`arm ${arm.id} sets --yield, which is a setting of the program loop, and runs the snippet loop on the ${d} driver`);
        }
      } else if (!isDriver(d) && askedLoop === "program") {
        reasons.push(`arm ${arm.id} sets --loop program, and ${a.model} runs on the ${d} driver, which runs a CLI's own turn loop`);
      }
      // `--wake-on-result` as its launch refuses it (`wakeOnResultRefusal`): the program loop of a CLI driver.
      const wakeArg = armArg(arm, "wake-on-result");
      if (wakeArg !== undefined && wakeArg !== "false") {
        const loop = askedLoop === "program" || askedLoop === "snippet" ? askedLoop : undefined;
        const refusal = isDriver(d)
          ? wakeOnResultRefusal({ wakeOnResult: true, episode: "probing", driver: d, loop: launchLoopOf({ driver: d, ...(arm.agents === 1 ? { fanout: true } : {}) }, { loop }).loop })
          : `--wake-on-result runs on claude-code and codex; ${d} is neither`;
        if (refusal !== null) reasons.push(`arm ${arm.id} sets --wake-on-result, and ${a.model} runs on the ${d} driver: ${refusal}`);
      }
      // `--seed` as its launch refuses it (`seededLaunchRefusal`): the program loop, one character, a driver of ours.
      if (armSeeds(arm)) {
        const loop = askedLoop === "program" || askedLoop === "snippet" ? askedLoop : undefined;
        const refusal = isDriver(d)
          ? seededLaunchRefusal({
              episode: "probing",
              driver: d,
              loop: launchLoopOf({ driver: d, ...(arm.agents === 1 ? { fanout: true } : {}) }, { loop }).loop,
              ...(arm.agents === 1 ? { fanout: { characters: 2, accounts: [] } } : {}),
            })
          : `--seed fills a workspace of ours; ${d} is not a driver of ours`;
        if (refusal !== null) reasons.push(`arm ${arm.id} sets --seed, and ${a.model} runs on the ${d} driver: ${refusal}`);
      }
      // The module alone plays its arm's seed, on the program loop with `yield`, as its launch refuses otherwise.
      if (isDriver(d) && entryOf(d).moduleAlone === true) {
        const seedless = moduleAloneSeedRefusal({ driver: d, ...(armSeeds(arm) ? { seed: true } : {}) });
        if (seedless !== null) reasons.push(`arm ${arm.id} sets no --seed, and ${a.model} runs on the ${d} driver: ${seedless}`);
        const loop = askedLoop === "program" || askedLoop === "snippet" ? askedLoop : undefined;
        const resolved = launchLoopOf({ driver: d }, { loop, ...(yieldArg !== undefined ? { yield: yieldArg !== "false" } : {}) });
        // The snippet loop is the seed check's refusal above; `--yield false` is this one's.
        const loopRefusal = resolved.loop === "program" ? moduleAloneLoopRefusal({ driver: d, loop: resolved.loop, yield: resolved.yield }) : null;
        if (loopRefusal !== null) reasons.push(`arm ${arm.id}, on ${a.model}: ${loopRefusal}`);
      }
      // A one-agent arm is a fan-out run, which a route driver refuses at launch.
      const driver = entry.driver ?? DEFAULT_DRIVER;
      if (arm.agents === 1 && isDriver(driver) && entryOf(driver).route === true) {
        reasons.push(`arm ${arm.id} is one agent driving the whole party, and ${a.model} runs on the ${driver} driver, which plays one character's route`);
      }
      if (reasons.length > 0) out.push({ ref: a.model, arm: arm.id, reason: reasons.join("; ") });
    }
  }
  return out;
}

/** The key a pair refusal is filed under in `refused[]`. */
export function pairRefusalKey(c: Pick<Campaign, "name" | "version">, ref: string, arm: string): string {
  return `${c.name}@${c.version}:${ref}:${arm}`;
}

/**
 * Parse the `campaign-defs` block: every published definition, checked again
 * on read. A row that no longer parses, or whose stored hash is not its
 * definition's, is refused by key and left out — a definition can only reach
 * the store through a publish that checked both, so either is a store edited
 * by hand or a schema that moved, and neither may take the rest of the config
 * down.
 */
export function parseCampaignDefinitions(raw: unknown): { definitions: PublishedCampaign[]; refused: CampaignRefusal[] } {
  if (raw === undefined) return { definitions: [], refused: [] };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { definitions: [], refused: [{ key: "campaign-defs", reason: 'campaign-defs must be an object of { "<id>@<version>": { definition, hash, source, publishedAt } }' }] };
  }
  const definitions: PublishedCampaign[] = [];
  const refused: CampaignRefusal[] = [];
  for (const [ref, doc] of Object.entries(raw as Record<string, unknown>)) {
    const key = `campaign-defs/${ref}`;
    const parsed = publishedCampaignSchema.safeParse(doc);
    if (!parsed.success) {
      refused.push({ key, reason: `not a published definition: ${issuesOf(parsed.error)}` });
      continue;
    }
    const p = parsed.data;
    if (campaignRef(p.definition) !== ref) {
      refused.push({ key, reason: `holds ${campaignRef(p.definition)}, not ${ref}` });
      continue;
    }
    const hash = campaignHash(p.definition);
    if (hash !== p.hash) {
      refused.push({ key, reason: `its definition hashes to ${hash}, but it was published as ${p.hash} — edited after publication` });
      continue;
    }
    definitions.push({ ref, def: p.definition, hash: p.hash, source: p.source, publishedAt: p.publishedAt });
  }
  return { definitions, refused };
}

/**
 * Why a `campaigns/<name>` row does not read, or null when it does: the id
 * and the strict row schema. One check for the reader, which refuses such a
 * row by key, and the store's write path, which refuses to write one.
 */
export function campaignRowProblem(name: string, spec: unknown): string | null {
  if (!CAMPAIGN_NAME.test(name)) return `campaign ${name}: the id must match ${CAMPAIGN_NAME}`;
  const parsed = campaignRowSchema.safeParse(spec);
  if (parsed.success) return null;
  return `campaign ${name}: ${issuesOf(parsed.error)} — a row is { version, enabled, assignments [{ model, runsPerCell, arms? }], account?, accounts?, credential?, excludeUnhealthy?, concluded?, modules? }`;
}

/**
 * Parse the `campaigns` block, in declaration order, against the published
 * definitions.
 *
 * Order is load-bearing: it is the last tie-break when two campaigns both want
 * the same free account, so an operator can say which sweep matters by where
 * they put it.
 *
 * Nothing here throws. A row the parser cannot read (no version, an unknown
 * key, a bad value, a bad id) and a row it can read but will not schedule (a
 * version nobody has published) are both refused by key and left out, and the
 * rest of the config — every other campaign, the roster, the policy — loads as
 * if the row were not there: one bad campaign row must never empty the board.
 * The store still refuses to WRITE a row that does not read
 * (`campaignRowProblem`), so a malformed row can only be one written before
 * this shape, by an older image, or past the store.
 */
export function parseCampaigns(
  raw: unknown,
  definitions: readonly PublishedCampaign[],
): { campaigns: Campaign[]; refused: CampaignRefusal[] } {
  if (raw === undefined) return { campaigns: [], refused: [] };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { campaigns: [], refused: [{ key: "campaigns", reason: "campaigns must be an object of { <id>: { version, enabled, assignments, … } }" }] };
  }
  const campaigns: Campaign[] = [];
  const refused: CampaignRefusal[] = [];
  for (const [name, spec] of Object.entries(raw as Record<string, unknown>)) {
    const problem = campaignRowProblem(name, spec);
    if (problem !== null) {
      refused.push({ key: `campaigns/${name}`, campaign: name, reason: problem });
      continue;
    }
    const row = campaignRowSchema.parse(spec);
    const ref = campaignRef({ id: name, version: row.version });
    const published = definitions.find((d) => d.ref === ref);
    if (published === undefined) {
      refused.push({ key: `campaigns/${name}`, campaign: name, reason: `${ref} is not published (${campaignDefKey({ id: name, version: row.version })} is absent) — publish it with runner/src/campaign-publish.ts` });
      continue;
    }
    const def = published.def;
    const unknownArm = row.assignments.flatMap((a) => (a.arms ?? []).filter((id) => !def.arms.some((arm) => arm.id === id)).map((id) => `${a.model}: ${id}`));
    if (unknownArm.length > 0) {
      refused.push({ key: `campaigns/${name}`, campaign: name, reason: `campaign ${name}: an assignment names an arm ${ref} does not have (${unknownArm.join(", ")}; its arms are ${def.arms.map((a) => a.id).join(", ")})` });
      continue;
    }
    const partyProblem = partyRowProblem(def, row);
    if (partyProblem !== null) {
      refused.push({ key: `campaigns/${name}`, campaign: name, reason: `campaign ${name}: ${partyProblem}` });
      continue;
    }
    const accounts = def.party !== undefined && Array.isArray(row.accounts) ? row.accounts : undefined;
    // A party, or a solo staged start, that draws its accounts per attempt.
    const draws = (def.party !== undefined || soloStartOf(def) !== null) && row.accounts === DRAWN_ACCOUNTS;
    campaigns.push({
      name,
      version: def.version,
      published,
      versions: definitions.filter((d) => d.def.id === name),
      def,
      enabled: row.enabled,
      assignments: row.assignments,
      ...(row.account !== undefined && row.account !== null ? { account: row.account } : {}),
      // A party is pinned whole: the leader's account stands for the pin
      // wherever one account is read, and the list carries the rest.
      ...(accounts !== undefined ? { account: accounts[0]!, accounts: [...accounts] } : {}),
      ...(draws ? { drawsAccounts: true as const } : {}),
      ...(row.credential !== undefined ? { credential: row.credential } : {}),
      excludeUnhealthy: row.excludeUnhealthy,
      concluded: [...(row.concluded ?? [])],
      modules: [...(row.modules ?? [])],
      cells: def.cells,
      arms: def.arms,
      resume: def.resume,
      ...(def.maxAttemptsPerCell !== null ? { maxAttemptsPerCell: def.maxAttemptsPerCell } : {}),
      refusedPairs: [],
    });
  }
  return { campaigns, refused };
}

/**
 * Why a row cannot sweep its definition as a party, or null. A party is
 * pinned to its members' accounts, one each and no two alike — a party drawn
 * from the pool is a later generalisation (GROUP-PLAY.md §1) — and only a
 * party takes a list.
 */
function partyRowProblem(def: CampaignDefinition, row: z.infer<typeof campaignRowSchema>): string | null {
  // A solo staged start's one character is staged on an eval-pool account the
  // fleet draws per attempt, for a world of its own: the stager stages on no
  // other account, so a row that would let the policy place it on a pool
  // account is refused rather than left to fail every launch.
  if (soloStartOf(def) !== null) {
    return row.accounts === DRAWN_ACCOUNTS ? null : `${campaignRef(def)} starts on one staged character, drawn from the eval pool per attempt: give accounts "${DRAWN_ACCOUNTS}"${row.account != null ? ", not account" : ""}`;
  }
  if (def.party === undefined) return row.accounts !== undefined ? "accounts is a party's pin, and this definition is no party — pin it with account" : null;
  const size = def.party.size;
  if (row.account !== undefined && row.account !== null) return `a party of ${size} is pinned with accounts (one per member), not account`;
  if (row.accounts === undefined) return `a party of ${size} is pinned to its members' accounts: give accounts with ${size} names, or "${DRAWN_ACCOUNTS}" to draw them from the eval pool per attempt`;
  if (row.accounts === DRAWN_ACCOUNTS) return null;
  if (row.accounts.length !== size) return `a party of ${size} needs ${size} accounts, and accounts names ${row.accounts.length}`;
  const upper = row.accounts.map((a) => a.toUpperCase());
  if (new Set(upper).size !== upper.length) return "two members share an account — the module holds one session per account";
  return null;
}

/**
 * Set each campaign's `refusedPairs` against the roster, and against where the
 * fleet can launch when that is given, and return them as `refused[]` entries.
 */
export function applyPairRefusals(
  campaigns: readonly Campaign[],
  roster: Readonly<Record<string, PairRosterEntry>>,
  launch?: PairLaunchContext,
): CampaignRefusal[] {
  const pairs: CampaignRefusal[] = [];
  for (const camp of campaigns) {
    camp.refusedPairs = campaignPairRefusals(camp, roster, launch);
    for (const p of camp.refusedPairs) pairs.push({ key: pairRefusalKey(camp, p.ref, p.arm), reason: p.reason });
  }
  return pairs;
}

/**
 * Both blocks at once, as every reader of the config wants them, with each
 * campaign's pair refusals found against the roster when one is given, and
 * against where the fleet can launch when that is given too.
 */
export function parseCampaignBlocks(
  rawDefs: unknown,
  rawRows: unknown,
  roster?: Readonly<Record<string, PairRosterEntry>>,
  launch?: PairLaunchContext,
): { definitions: PublishedCampaign[]; campaigns: Campaign[]; refused: CampaignRefusal[] } {
  const d = parseCampaignDefinitions(rawDefs);
  const c = parseCampaigns(rawRows, d.definitions);
  const pairs = roster === undefined ? [] : applyPairRefusals(c.campaigns, roster, launch);
  return { definitions: d.definitions, campaigns: c.campaigns, refused: [...d.refused, ...c.refused, ...pairs] };
}

/** Whether the operator declared this version of the campaign finished (`concluded`): it owes nothing. */
export function isConcluded(c: Pick<Campaign, "concluded">, version: number): boolean {
  return c.concluded.includes(version);
}

/**
 * The assignments a campaign sweeps, resolved against the catalog, in the
 * campaign's own priority order.
 *
 * `eligible` answers "is this model worth launching at all" and is asked only
 * when `excludeUnhealthy` is set. It takes a name that may not be in the
 * projection at all — a catalog-only entry has no `ModelState` — and such an
 * entry must default to eligible rather than being silently dropped: absence
 * from the projection means "never eval-scheduled", not "unhealthy".
 */
export function campaignAssignments(
  c: Campaign,
  catalog: readonly string[],
  eligible?: (name: string) => boolean,
): CampaignAssignment[] {
  const named = c.assignments.filter((a) => catalog.includes(a.model));
  if (!c.excludeUnhealthy || eligible === undefined) return named;
  return named.filter((a) => eligible(a.model));
}

/** The arms an assignment sweeps: its `arms`, in the definition's order, else every arm. */
export function assignmentArms(c: Pick<Campaign, "arms">, a: Pick<CampaignAssignment, "arms">): readonly CampaignArm[] {
  return a.arms === undefined ? c.arms : c.arms.filter((arm) => a.arms!.includes(arm.id));
}

/** Which square a probe job is: travels on a pick, a job and a resume. */
export interface ProbeIdentity {
  campaign: string;
  version: number;
  cell: string;
  arm: string;
  /** The module the square runs (`<id>@<hash12>`): an arm that takes an assigned module's square only. */
  module?: string;
}

/** A module's ref as a job name carries it: `starter@c0d9abbe7d3f` reads `starter-c0d9abbe7d3f`. */
function moduleSlug(module: string | undefined): string {
  return module === undefined ? "" : `-${module.replace("@", "-")}`;
}

/**
 * The job a pinned campaign's square spawns under: `<campaign>-<cell>-<arm>`.
 * A job name is what run ids, log paths and the defer sidecar hang off, so it
 * names the whole square; the version is not in it because one row names one
 * version at a time.
 */
export function pinnedCampaignJobName(campaign: string, cell: string, arm: string, module?: string): string {
  return `${campaign}-${cell}-${arm}${moduleSlug(module)}`;
}

/** The job a policy pick of a square spawns under: `<ref>-<campaign>-<cell>-<arm>`, and its module's ref when it runs one. */
export function policyCampaignJobName(ref: string, campaign: string, cell: string, arm: string, module?: string): string {
  return `${ref}-${campaign}-${cell}-${arm}${moduleSlug(module)}`;
}

/** A probe run on disk, as the tally reads it: its stamps and nothing inferred. */
export interface ProbeRun {
  campaign: string | null;
  version: number | null;
  cell: string | null;
  /** The roster name the fleet launched it as (`config.ref`). */
  ref: string | null;
  /** The arm it ran (`config.arm`). A run with none predates arms and belongs to no square. */
  arm: string | null;
  /**
   * The module its workspace started with (`config.seed`, as `<id>@<hash12>`),
   * or null. Read only for an arm that takes an assigned module, whose
   * square is its module's.
   */
  seed?: string | null;
  /**
   * Whether the run counts toward `runsPerCell` (`isCountedInSquare`). Every campaign
   * run is passed in, counted or not, because a launch that failed is still
   * evidence the square was tried — the only thing that can stop a failing
   * square being swept forever.
   */
  counted: boolean;
  /** Still in flight: an attempt that may yet count. */
  live: boolean;
  /**
   * The party the run is a member of (`config.party`): its id and size. A
   * party is one launch of all its members, so a square tallies parties by
   * this id, not runs. Null or absent on a run that is no party member.
   */
  party?: { id: string; size: number } | null;
  /** The run's termination reason, which a party's count reads; null while it has none. */
  terminationReason?: string | null;
  /**
   * Whether the run reached its definition's end. Absent: it ended on an end
   * reason (`isEndReason`). The viewer passes its own reading, which also
   * takes a level run that got to the stop level.
   */
  reached?: boolean;
}

/** Whether one run reached its definition's end. */
function runReached(r: ProbeRun): boolean {
  return r.reached ?? isEndReason(r.terminationReason);
}

/**
 * One party's members as one attempt (GROUP-PLAY.md §1, "Counting"): live
 * while any member is; counted once it is whole on disk, nothing is in
 * flight, no member is `launch-failed`, and every member that ended on a
 * verdict of its own counts. A `party-ended` member inherits the party's
 * fate rather than voting: it was ended because another member's verdict
 * ended the attempt, so whether the attempt counts is that verdict's
 * question — an `episode-limit` counts, an `adapter-error` does not.
 *
 * Reached when it counts and a member reached the definition's end: the
 * party-fate machine ends the rest on the same reason, so that is all five.
 */
export function partyAttempt(members: readonly ProbeRun[]): { live: boolean; counted: boolean; reached: boolean } {
  const live = members.some((m) => m.live);
  const size = members.find((m) => m.party != null)?.party?.size ?? members.length;
  const own = members.filter((m) => m.terminationReason !== "party-ended");
  const counted =
    !live &&
    members.length >= size &&
    !members.some((m) => m.terminationReason === "launch-failed") &&
    own.length > 0 &&
    own.every((m) => m.counted);
  return { live, counted, reached: counted && members.some(runReached) };
}

/** One (assignment, arm, cell) of a campaign, and what is on disk for it. */
export interface CampaignSquare {
  campaign: string;
  version: number;
  /** Roster name — the catalog entry whose credentials the runs use. */
  ref: string;
  arm: CampaignArm;
  cell: CampaignCell;
  /** The module the square runs, for an arm that takes an assigned module; null on every other arm's. */
  module: string | null;
  /** The assignment's `runsPerCell`. */
  want: number;
  /** Counted runs, uncapped. */
  done: number;
  /** Of those, the ones that reached the definition's end (a party is one). */
  reached: number;
  /** Launches, counted or not, live included. */
  attempts: number;
  live: number;
  /**
   * `done`: it has its runs. `capped`: it had its launches without them and
   * nothing is in flight, so no more are coming. Null: still owed.
   */
  settled: "done" | "capped" | null;
  /** Why its (assignment, arm) pair cannot launch (`campaignPairRefusals`); null when it can. Never scheduled while set. */
  refused: string | null;
}

function squareKey(campaign: string, version: number, ref: string, arm: string, cell: string, module: string | null): string {
  return `${campaign}\u0000${version}\u0000${ref}\u0000${arm}\u0000${cell}\u0000${module ?? ""}`;
}

/** The modules an arm's squares run: one per module the campaign assigns for an arm that takes one, else the one square with none. */
export function armModules(c: Pick<Campaign, "modules">, arm: CampaignArm): (string | null)[] {
  return armTakesModule(arm) ? c.modules : [null];
}

/**
 * Every square of one campaign, in assignment × cell × arm order, with its
 * tally. The ONE count: the scheduler derives its work from it and the
 * campaigns page its progress and its state, so "complete" and the numbers
 * beside it can never disagree. A run belongs to a square only by its own
 * stamps — campaign, version, roster name, arm and cell — never by matching
 * its model against whatever the roster says today.
 *
 * An arm that takes an assigned module (`seed: "assigned"`) has one square
 * per module the campaign assigns, and a run lands in its module's by its
 * `seed` stamp; every other arm has one square whatever the modules, so a
 * control arm's squares are shared by every module a comparison reads.
 *
 * Over every assignment the catalog names, healthy or not: eligibility is a
 * fact about this tick, not about the sweep (`campaignWork` applies it).
 */
export function campaignSquares(c: Campaign, catalog: readonly string[], probeRuns: readonly ProbeRun[]): CampaignSquare[] {
  const tally = new Map<string, { done: number; reached: number; attempts: number; live: number }>();
  const bump = (k: string, a: { live: boolean; counted: boolean; reached: boolean }): void => {
    const t = tally.get(k) ?? { done: 0, reached: 0, attempts: 0, live: 0 };
    t.attempts++;
    if (a.live) t.live++;
    if (a.counted) t.done++;
    if (a.counted && a.reached) t.reached++;
    tally.set(k, t);
  };
  // A party member is a fifth of one attempt: its square tallies the party.
  const parties = new Map<string, { key: string; members: ProbeRun[] }>();
  for (const r of probeRuns) {
    if (r.campaign !== c.name || r.version !== c.version || r.cell === null || r.ref === null || r.arm === null) continue;
    const arm = c.arms.find((a) => a.id === r.arm);
    const k = squareKey(r.campaign, r.version, r.ref, r.arm, r.cell, arm !== undefined && armTakesModule(arm) ? (r.seed ?? null) : null);
    if (r.party == null) {
      bump(k, { live: r.live, counted: r.counted, reached: runReached(r) });
      continue;
    }
    const p = parties.get(`${k}\u0000${r.party.id}`) ?? { key: k, members: [] };
    p.members.push(r);
    parties.set(`${k}\u0000${r.party.id}`, p);
  }
  for (const p of parties.values()) bump(p.key, partyAttempt(p.members));
  const out: CampaignSquare[] = [];
  for (const a of campaignAssignments(c, catalog)) {
    for (const cell of c.cells) {
      for (const arm of assignmentArms(c, a)) for (const module of armModules(c, arm)) {
        // A screening module has squares only for the primary subject on the climb split.
        const screen = module !== null && c.screening?.modules.includes(module) === true ? c.screening : undefined;
        if (screen !== undefined && (a.model !== screen.model || !screen.cells.includes(cell.id))) continue;
        const want = screen !== undefined ? screen.runsPerCell : a.runsPerCell;
        const t = tally.get(squareKey(c.name, c.version, a.model, arm.id, cell.id, module)) ?? { done: 0, reached: 0, attempts: 0, live: 0 };
        const capped = c.maxAttemptsPerCell !== undefined && t.attempts >= c.maxAttemptsPerCell;
        out.push({
          campaign: c.name,
          version: c.version,
          ref: a.model,
          arm,
          cell,
          module,
          want,
          done: t.done,
          reached: t.reached,
          attempts: t.attempts,
          live: t.live,
          settled: t.done >= want ? "done" : capped && t.live === 0 ? "capped" : null,
          refused: c.refusedPairs.find((p) => p.ref === a.model && p.arm === arm.id)?.reason ?? null,
        });
      }
    }
  }
  return out;
}

/** What a campaign's squares add up to, as the page states it. */
export interface CampaignProgress {
  /** cells × arms × Σ runsPerCell, over the assignments the catalog names. */
  want: number;
  /** Counted runs, never more per square than it wants. */
  done: number;
  /** Launches, counted or not, live included. */
  attempted: number;
  /** Runs wanted on squares abandoned at the attempt cap: never coming, so `done + capped === want` exactly when every square is settled. */
  capped: number;
  live: number;
}

export function campaignProgress(squares: readonly CampaignSquare[]): CampaignProgress {
  let want = 0;
  let done = 0;
  let attempted = 0;
  let capped = 0;
  let live = 0;
  for (const s of squares) {
    want += s.want;
    done += Math.min(s.done, s.want);
    attempted += s.attempts;
    if (s.settled === "capped") capped += s.want - Math.min(s.done, s.want);
    live += s.live;
  }
  return { want, done, attempted, capped, live };
}

/** One square with work left on it, as the scheduler takes it. */
export interface CampaignWork {
  campaign: string;
  version: number;
  /** Roster name — the catalog entry whose credentials the run uses. */
  model: string;
  arm: CampaignArm;
  cell: CampaignCell;
  /** The module the square runs, for an arm that takes an assigned module. */
  module?: string;
  /** Counted probe runs already done for this square. */
  done: number;
  /** The assignment's `runsPerCell`: how many are wanted. */
  want: number;
  /** Launches already made for this square, counted or not. */
  attempts: number;
  /** The definition's `maxAttemptsPerCell`, when it set one. */
  maxAttempts?: number;
  /** Declaration order of the campaign, for tie-breaks. */
  order: number;
}

/**
 * Every square that still owes runs, across the enabled campaigns, in sweep
 * order.
 *
 * Sweep order spreads across models before it finishes any one of them: a
 * campaign that has touched every model once has told us more than one that
 * has finished a single model's cells, and a sweep that is going to be
 * interrupted (by an operator, a harness bump, a dead key) should be
 * interrupted holding breadth. So the first sort key is how much this model has
 * already done in this campaign, then the campaign's declaration order, then
 * the assignment's priority; within one assignment the arm that has done
 * least goes first, so a comparison's arms advance together, then cells and
 * arms in declaration order.
 *
 * A square is work while it is short of its counted runs and has not had its
 * `maxAttemptsPerCell` launches — a live launch counts toward the cap, so a
 * square at its cap is never launched again while its last attempt plays —
 * and while its (assignment, arm) pair is not refused. A version the operator
 * concluded has no work at all, whatever its squares hold.
 */
export function campaignWork(
  campaigns: readonly Campaign[],
  catalog: readonly string[],
  probeRuns: readonly ProbeRun[],
  eligible?: (name: string) => boolean,
): CampaignWork[] {
  const out: (CampaignWork & { modelDone: number; armDone: number; moduleDone: number; aIdx: number; cIdx: number; armIdx: number; mIdx: number })[] = [];
  campaigns.forEach((c, order) => {
    if (!c.enabled || isConcluded(c, c.version)) return;
    const healthy = new Set(campaignAssignments(c, catalog, eligible).map((a) => a.model));
    const squares = campaignSquares(c, catalog, probeRuns);
    const modelDone = new Map<string, number>();
    const armDone = new Map<string, number>();
    const moduleDone = new Map<string, number>();
    const moduleKey = (s: CampaignSquare): string => `${s.ref}\u0000${s.arm.id}\u0000${s.module ?? ""}`;
    for (const s of squares) {
      modelDone.set(s.ref, (modelDone.get(s.ref) ?? 0) + s.done);
      armDone.set(`${s.ref}\u0000${s.arm.id}`, (armDone.get(`${s.ref}\u0000${s.arm.id}`) ?? 0) + s.done);
      moduleDone.set(moduleKey(s), (moduleDone.get(moduleKey(s)) ?? 0) + s.done);
    }
    const assignmentIdx = new Map(c.assignments.map((a, i) => [a.model, i]));
    for (const s of squares) {
      if (!healthy.has(s.ref)) continue;
      if (s.refused !== null) continue;
      if (s.done >= s.want) continue;
      if (c.maxAttemptsPerCell !== undefined && s.attempts >= c.maxAttemptsPerCell) continue;
      out.push({
        campaign: c.name,
        version: c.version,
        model: s.ref,
        arm: s.arm,
        cell: s.cell,
        ...(s.module !== null ? { module: s.module } : {}),
        done: s.done,
        want: s.want,
        attempts: s.attempts,
        ...(c.maxAttemptsPerCell !== undefined ? { maxAttempts: c.maxAttemptsPerCell } : {}),
        order,
        modelDone: modelDone.get(s.ref) ?? 0,
        armDone: armDone.get(`${s.ref}\u0000${s.arm.id}`) ?? 0,
        moduleDone: moduleDone.get(moduleKey(s)) ?? 0,
        aIdx: assignmentIdx.get(s.ref) ?? 0,
        cIdx: c.cells.indexOf(s.cell),
        armIdx: c.arms.indexOf(s.arm),
        mIdx: s.module === null ? 0 : c.modules.indexOf(s.module),
      });
    }
  });
  return out
    .sort(
      (a, b) =>
        a.modelDone - b.modelDone ||
        a.order - b.order ||
        a.aIdx - b.aIdx ||
        a.armDone - b.armDone ||
        a.moduleDone - b.moduleDone ||
        a.cIdx - b.cIdx ||
        a.armIdx - b.armIdx ||
        a.mIdx - b.mIdx,
    )
    .map(({ modelDone: _m, armDone: _a, moduleDone: _d, aIdx: _i, cIdx: _c, armIdx: _r, mIdx: _x, ...w }) => w);
}
