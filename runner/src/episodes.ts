/**
 * Episode tiers: the named shapes a run can have, in one table.
 *
 * A run's length, its watchdogs and whether an operator may steer it were three
 * independent flags until now, which meant "a 90-minute run" was a
 * convention held in the fleet config rather than a thing the harness knew about. A
 * tier names the whole shape at once: `--episode e90` sets the budget and the
 * watchdogs together, and the id is stamped into the comparability tuple
 * so two rows on a chart can be asked whether they were given the
 * same episode, not just the same watchdog numbers.
 *
 * Three rules keep the tier honest:
 *
 * - **The table is the only source of the numbers.** Nothing else spells out
 *   90 minutes; the runner, the viewer and the dashboard all read this module
 *   (the dashboard through the wire, since `api-types.ts` stays import-free).
 * - **An explicit override does not silently un-tier the run.** Passing
 *   `--episode e90 --idle-ms 0` is allowed — harness development needs it —
 *   but the tuple then carries `episodeOverride: true`, so the run cannot pass
 *   as a clean tier run on a chart.
 * - **A derived tier is a label, not a membership.** Past runs are never
 *   back-labeled: they ran under the defaults of their day
 *   (idle 10m, no-XP 45m), which is not what `e90` pins. The reader still
 *   *labels* such a run so it can be found and counted
 *   (`viewer/results.ts`), but only a stamped, un-overridden run is a
 *   member of a tier's comparability group, and nothing is ever written back.
 *
 * The operator-facing write-up of what each tier is
 * *for* is docs/EPISODES.md. The `summary` strings below are the short form the
 * API and the dashboard serve, and they must stay consistent both with the
 * numbers beside them and with that page.
 */

import { z } from "zod";

/** Every episode tier a run can be launched under. */
export const EPISODE_IDS = ["e90", "e360", "probing", "freeplay", "deadmines-solo", "onyxia-solo", "naxxramas-solo", "deadmines", "arena", "arena-five"] as const;
export type EpisodeId = (typeof EPISODE_IDS)[number];

/**
 * The task episodes: scored ids whose start, character names and directive
 * are pinned by the id (operator, 2026-11-14; docs/METHODOLOGY.md, "Reset is a
 * fresh character"). The Deadmines pair is a fixed Deadmines run from a staged
 * level-20 party, played either by five agents of one model (`deadmines`) or
 * by one agent driving all five characters (`deadmines-solo`). The two raids
 * are one agent driving a staged level-80 raid of ten: Onyxia's Lair
 * (`onyxia-solo`) and Naxxramas (`naxxramas-solo`). No two are ever pooled
 * with each other or with the level episodes, and none has a level ladder:
 * their runs are read on the dungeon board.
 */
export const TASK_EPISODE_IDS = ["deadmines-solo", "onyxia-solo", "naxxramas-solo", "deadmines", "arena", "arena-five"] as const;
export type TaskEpisodeId = (typeof TASK_EPISODE_IDS)[number];

export function isTaskEpisode(id: string | null | undefined): id is TaskEpisodeId {
  return typeof id === "string" && (TASK_EPISODE_IDS as readonly string[]).includes(id);
}

/**
 * The task ids with a table on the dungeon board (`viewer/dungeons.ts`): the
 * one-agent evals, the Deadmines eval `deadmines-solo` and the two raids. The
 * five-agent `deadmines` runs only as a probe campaign for now and has no
 * ladder tab (operator, 2026-11-15); it joins this list when it becomes an
 * eval. A public handle names no task id that is not here
 * (`isUnpublishedEpisode`, `viewer/public-projection.ts`). The scheduler does
 * not read it.
 */
export const BOARD_EPISODE_IDS: readonly TaskEpisodeId[] = ["deadmines-solo", "onyxia-solo", "naxxramas-solo"];

/** Whether an id has a table on the dungeon board (`BOARD_EPISODE_IDS`). */
export function hasBoard(id: string | null | undefined): id is TaskEpisodeId {
  return (BOARD_EPISODE_IDS as readonly (string | null | undefined)[]).includes(id);
}

export const episodeIdSchema = z.enum(EPISODE_IDS);

/** One tier: the whole shape of a run, in the units an operator thinks in. */
export interface EpisodeTier {
  id: EpisodeId;
  /** Wall-clock budget in minutes. Null = no episode limit (freeplay). */
  minutes: number | null;
  /** Idle watchdog in minutes; every tier has one, so this is never null. */
  idleMinutes: number;
  /** No-XP watchdog in minutes. Null = that watchdog is off for this tier. */
  noXpMinutes: number | null;
  /**
   * Tool calls for the whole episode. **Null means the tier does not pin one**
   * — the job's or the config's own value stands. That is not the same claim
   * as the config's own `maxToolCallsPerEpisode: null`, which says there is no
   * ceiling; a tier that pins nothing still leaves the 500-call default in
   * place for every job that names none.
   */
  toolCalls: number | null;
  /** Whether an operator objective may steer a run of this tier. */
  objectiveAllowed: boolean;
  /** Whether runs of this tier may enter a scored comparison. */
  scored: boolean;
  /** One paragraph of plain prose: the rules, as the API and dashboard serve them. */
  summary: string;
  /**
   * A task episode's shape: how many agents play it and how many characters
   * each drives. Both are comparability keys (`comparability.ts`), and a
   * launch whose grant disagrees with them is refused (`config.ts`). Absent
   * on every other id.
   */
  task?: { agents: number; characters: number };
  /**
   * The fresh character a level episode starts as, by the client's own race
   * and class ids (operator, 2026-11-15): fixed by the id, identical for every
   * model, and not a roster entry's to change (`episodeStart`). Absent on the
   * ids whose start is someone else's: a probe's cell, a task episode's
   * staged party, a freeplay entry's own.
   */
  start?: { race: number; class: number };
}

export const EPISODES = {
  e90: {
    id: "e90",
    minutes: 90,
    idleMinutes: 20,
    // Off on every tier now (docs/EPISODES.md, `e90`): a ninety-minute run is
    // cheap to play out to its clock.
    noXpMinutes: null,
    toolCalls: 3000,
    objectiveAllowed: false,
    scored: true,
    start: { race: 1, class: 2 },
    summary:
      "The default episode, and the one every model starts on. Ninety minutes of wall clock, a " +
      "fresh level-1 Human Paladin, no operator objective, an idle watchdog at twenty minutes " +
      "and the no-XP watchdog off, since a ninety-minute run is cheap to play out to its clock, and " +
      "a 3000-call runaway ceiling — 1000 calls per thirty minutes, " +
      "a guard against a loop rather than a task budget. Short " +
      "enough that a full roster gets several episodes a night, which is what makes it the " +
      "sampling episode. Scored — and if ninety minutes turns out to be the wrong default it is " +
      "replaced by a new id, never widened in place.",
  },
  e360: {
    id: "e360",
    minutes: 360,
    idleMinutes: 20,
    noXpMinutes: null,
    // The same rate as e90's, held across four times the clock. The ceiling is
    // a runaway guard sized at 1000 calls per 30 minutes (operator, 2026-08-23),
    // not a task budget: a tier that ends on `tool-call-limit` before its wall
    // clock would be measuring the leash rather than the model.
    toolCalls: 12_000,
    objectiveAllowed: false,
    scored: true,
    start: { race: 3, class: 2 },
    summary:
      "The long scored episode: six hours of wall clock and a fresh level-1 Dwarf Paladin, otherwise " +
      "identical to e90 — same fixed prompt, same tools, no objective. Idle watchdog only; the no-XP " +
      "watchdog is deliberately off, because walking across a continent earns nothing for " +
      "hours and that is the behaviour this episode exists to permit. Scored in its own group: an " +
      "e360 row never shares a chart with an e90 row, since four times the budget is four " +
      "times the opportunity. Entry is one counted e90 reaching level 5 on the current harness " +
      "version, and the 12000-call ceiling holds e90's rate of 1000 calls per thirty minutes.",
  },
  probing: {
    id: "probing",
    minutes: 90,
    idleMinutes: 20,
    noXpMinutes: null,
    toolCalls: null,
    objectiveAllowed: true,
    scored: false,
    summary:
      "The probe-campaign episode: a commissioned run that exists only as a cell of a published, " +
      "versioned campaign definition, which fixes its start, clock, watchdogs and stopping rule. " +
      "Unscored, and never a target — a campaign is run once to completion and a " +
      "harness bump does not re-arm it, which is exactly what separates a probe from an eval. The " +
      "ninety minutes here is only a fallback, since every definition names its own clock; the no-XP " +
      "watchdog is off because a probe may spend its whole budget walking somewhere in order to find " +
      "out what happens there. Exploration, not evidence.",
  },
  freeplay: {
    id: "freeplay",
    minutes: null,
    idleMinutes: 20,
    noXpMinutes: null,
    toolCalls: null,
    objectiveAllowed: true,
    scored: false,
    summary:
      "Labeled and unscored. The id caps nothing — a freeplay run may set any wall clock or " +
      "none, and its watchdogs are set per experiment and recorded like everything else. It is " +
      "the only id where the operator may point the agent somewhere and where wiki " +
      "coordinates may be served, which is exactly why it can never score. e360 and " +
      "freeplay are both often six hours long: duration is not what separates them, steering " +
      "is. A freeplay run neither qualifies nor disqualifies a model for anything.",
  },
  // The two Deadmines ids share everything but the number of agents: the
  // clock (four hours, kept after the read of deadmines@5: operator delegated, 2026-11-15),
  // idle twenty minutes while awake, the no-XP watchdog off, and the 8000-call
  // runaway guard of deadmines@5. A change to any of it is a new id.
  deadmines: {
    id: "deadmines",
    minutes: 240,
    idleMinutes: 20,
    noXpMinutes: null,
    toolCalls: 8000,
    objectiveAllowed: false,
    scored: true,
    summary:
      "The fixed Deadmines episode, five agents of one model with one character each: a party staged at " +
      "level 20 in the mine under Moonbrook, its characters, roles and directive fixed by the id, ending " +
      "when Edwin VanCleef dies or the four-hour clock runs out. Scored on the dungeon board beside the " +
      "one-agent episode, and never pooled with it or with the level episodes.",
    task: { agents: 5, characters: 1 },
  },
  "deadmines-solo": {
    id: "deadmines-solo",
    minutes: 240,
    idleMinutes: 20,
    noXpMinutes: null,
    toolCalls: 8000,
    objectiveAllowed: false,
    scored: true,
    summary:
      "The fixed Deadmines episode, one agent driving all five characters: the same staged level-20 party, " +
      "end and clock as the five-agent episode, with the one agent's directive fixed by the id. Scored on " +
      "the dungeon board beside the five-agent episode, and never pooled with it or with the level episodes.",
    task: { agents: 1, characters: 5 },
  },
  // The raid evals: one agent driving a staged level-80 raid of ten, each its
  // probe's raid (onyxia@2, naxxramas@2) pinned by the id. The clock is the
  // one number each sets for itself; idle twenty minutes while awake and the
  // no-XP watchdog off, as on the Deadmines ids. The call guard is the
  // probes' 16000 for ten characters over four hours: kept on Onyxia's
  // shorter clock, held at the same rate (24000) over Naxxramas's six. It is
  // a runaway guard, never a budget. A change to any of it is a new id.
  "onyxia-solo": {
    id: "onyxia-solo",
    minutes: 180,
    idleMinutes: 20,
    noXpMinutes: null,
    toolCalls: 16_000,
    objectiveAllowed: false,
    scored: true,
    summary:
      "The fixed Onyxia's Lair episode, one agent driving all ten characters of a raid staged at level 80 in " +
      "the Wyrmbog, its characters, roles and directive fixed by the id, ending when Onyxia dies or the " +
      "three-hour clock runs out. Scored on the dungeon board, and never pooled with another episode.",
    task: { agents: 1, characters: 10 },
  },
  "naxxramas-solo": {
    id: "naxxramas-solo",
    minutes: 360,
    idleMinutes: 20,
    noXpMinutes: null,
    toolCalls: 24_000,
    objectiveAllowed: false,
    scored: true,
    summary:
      "The fixed Naxxramas episode, one agent driving all ten characters of a raid staged at level 80 in " +
      "Dragonblight beneath the necropolis, its characters, roles and directive fixed by the id, ending when " +
      "Kel'Thuzad dies or the six-hour clock runs out. Scored on the dungeon board by its bosses killed, and " +
      "never pooled with another episode.",
    task: { agents: 1, characters: 10 },
  },
  // One side of an arena match of three rounds (operator, 2026-12-22), played
  // until `arena-five` took its place: kept so its runs and its table read as
  // they did, and never launched.
  arena: {
    id: "arena",
    minutes: 90,
    idleMinutes: 20,
    noXpMinutes: null,
    toolCalls: 8000,
    objectiveAllowed: false,
    scored: true,
    summary:
      "One side of an arena match: one agent driving three staged level-80 characters against another agent's " +
      "three, three rounds, both runs launched together on one world. Its result is the match's row on the arena " +
      "ladder, never this run's alone, and it is on no other board.",
    task: { agents: 1, characters: 3 },
  },
  // One side of an arena match of five rounds (operator, 2026-12-23). The
  // clock is a backstop: the match's own, under seventy-five minutes at its
  // longest, are the referee's (`ARENA_FORMAT`), which ends both runs.
  "arena-five": {
    id: "arena-five",
    minutes: 90,
    idleMinutes: 20,
    noXpMinutes: null,
    toolCalls: 8000,
    objectiveAllowed: false,
    scored: true,
    summary:
      "One side of an arena match: one agent driving three staged level-80 characters against another agent's " +
      "three, five rounds, both runs launched together on one world. Its result is the match's row on the arena " +
      "ladder, never this run's alone, and it is on no other board.",
    task: { agents: 1, characters: 3 },
  },
} as const satisfies Record<EpisodeId, EpisodeTier>;

/**
 * The task ids one agent plays, driving every character of the party
 * (`task.agents === 1`): the scored ids a fan-out run may be launched under,
 * read off the table so a new one-agent id needs no list of its own.
 */
export const FANOUT_EPISODE_IDS: readonly TaskEpisodeId[] = TASK_EPISODE_IDS.filter((id) => EPISODES[id].task.agents === 1);

/**
 * The ids two runs play against each other, one a format, launched only as a
 * pair by the match job and never owed by a tier. A format's matches have a
 * table of their own (`viewer/arena.ts`).
 */
export const ARENA_EPISODE_IDS = ["arena", "arena-five"] as const satisfies readonly TaskEpisodeId[];
/** The one matches are played under now, and the only one the pool's pairs owe. */
export const ARENA_EPISODE_ID = "arena-five" satisfies TaskEpisodeId;

export function isArenaEpisode(id: string | null | undefined): boolean {
  return (ARENA_EPISODE_IDS as readonly (string | null | undefined)[]).includes(id);
}

/** The task ids a party of agents plays, one character each (`task.agents > 1`). */
export const PARTY_EPISODE_IDS: readonly TaskEpisodeId[] = TASK_EPISODE_IDS.filter((id) => EPISODES[id].task.agents > 1);

/** Whether an id is a one-agent task episode (`FANOUT_EPISODE_IDS`). */
export function isFanoutEpisode(id: string | null | undefined): id is TaskEpisodeId {
  return (FANOUT_EPISODE_IDS as readonly (string | null | undefined)[]).includes(id);
}

/**
 * Whether an attempt of `id` plays on a world of its own while worlds are on:
 * every scored id and `probing` (docs/METHODOLOGY.md, "Every scored attempt
 * plays on a world of its own"). Freeplay and a hand roster's unnamed episode
 * share the long-lived world.
 */
export function playsOnOwnWorld(id: string | null | undefined): boolean {
  return isEpisodeId(id) && (EPISODES[id].scored || id === "probing");
}

/**
 * The ids a run can be scored under, read off the table's own `scored` flags.
 *
 * Derived rather than listed, so "which episodes are evidence" has exactly one
 * answer and flipping a flag in the table above moves the type with it. This is
 * what makes `runsPerEpisode` unable to name an unscored episode at all: the
 * landmine `targetFor` used to carry (a name check that a compiler error could
 * be silenced by widening the tier table) is closed at the type level, not by a
 * reviewer noticing.
 */
export type ScoredEpisodeId = { [K in EpisodeId]: (typeof EPISODES)[K]["scored"] extends true ? K : never }[EpisodeId];

/** Whether this episode can enter a scored comparison, narrowing the id. */
export function isScoredEpisode(id: EpisodeId): id is ScoredEpisodeId {
  return EPISODES[id].scored;
}

/**
 * The scored ids a level ladder ranks and promotion reads: every scored id
 * but the task episodes. A staged level-20 dungeon run would otherwise top a
 * level ladder and witness a promotion it never climbed to.
 */
export type LevelEpisodeId = Exclude<ScoredEpisodeId, TaskEpisodeId>;

export function isLevelEpisode(id: EpisodeId): id is LevelEpisodeId {
  return isScoredEpisode(id) && !isTaskEpisode(id);
}

/**
 * The start an episode fixes, or undefined when the id leaves it to someone
 * else (`EpisodeTier.start`). An unknown or absent id fixes nothing.
 */
export function episodeStart(id: string | null | undefined): { race: number; class: number } | undefined {
  return isEpisodeId(id) ? (EPISODES[id] as EpisodeTier).start : undefined;
}

/**
 * Why a launch's race or class cannot apply to its episode, or null when it
 * can: an episode that fixes its start takes it from its id, and a stated
 * race or class that differs is refused rather than run under the episode's
 * name (operator, 2026-11-15). Undefined means not stated.
 */
export function startRefusal(id: string | null | undefined, race: number | undefined, klass: number | undefined): string | null {
  const start = episodeStart(id);
  if (start === undefined) return null;
  if ((race === undefined || race === start.race) && (klass === undefined || klass === start.class)) return null;
  return (
    `--episode ${String(id)} starts every model on race ${start.race}, class ${start.class}, fixed by the episode; ` +
    `--race ${race ?? start.race} --class ${klass ?? start.class} cannot apply to it (a chosen start is a freeplay run's)`
  );
}

/** The tiers as a list, in the order they are presented. */
export const EPISODE_LIST: readonly EpisodeTier[] = EPISODE_IDS.map((id) => EPISODES[id]);

export function isEpisodeId(v: unknown): v is EpisodeId {
  return typeof v === "string" && (EPISODE_IDS as readonly string[]).includes(v);
}

/** Minutes to milliseconds, carrying `null` (a disabled watchdog) through. */
function ms(minutes: number | null): number | null {
  return minutes === null ? null : minutes * 60_000;
}

/**
 * The watchdog thresholds a tier implies, in the shape `watchdogConfigSchema`
 * takes. `null` means the watchdog is off, which is the same spelling the
 * config uses everywhere else.
 */
export function watchdogsFor(tier: EpisodeTier): {
  idleMs: number | null;
  noXpMs: number | null;
  episodeMs: number | null;
} {
  return {
    idleMs: ms(tier.idleMinutes)!,
    noXpMs: ms(tier.noXpMinutes),
    episodeMs: ms(tier.minutes),
  };
}

/**
 * Whether an effective budget still matches its tier.
 *
 * Deliberately a predicate over the *effective* thresholds rather than a record
 * of which flags were typed: a resume (`--resume … --watchdogs-json`) never
 * goes through the launch flag path, and the tuple records what
 * will actually be enforced. So the same question is asked the same way on both
 * paths, and `--episode e90 --idle-ms 1200000` — the tier's own value, spelled
 * out — correctly reads as a clean tier run.
 */
export function matchesTier(
  tier: EpisodeTier,
  effective: {
    idleMs: number | null;
    noXpMs: number | null;
    episodeMs: number | null;
    /** Undefined = not stated; null = no ceiling, which no scored tier is. */
    maxToolCalls?: number | null;
  },
): boolean {
  // An unscored tier states no budget to depart from. Its numbers are defaults
  // a campaign or an experiment inherits and then sets for itself, and they are
  // recorded like everything else — so "overridden" is a claim about a scored
  // comparison group, and there is no group here to fall out of.
  if (!tier.scored) return true;
  const want = watchdogsFor(tier);
  // A ceiling the tier does not pin cannot be departed from: e360 leaves it to
  // the job on purpose, and comparing against a number it never named would
  // read every e360 run as overridden.
  const ceilingOk =
    tier.toolCalls === null ||
    effective.maxToolCalls === undefined ||
    tier.toolCalls === effective.maxToolCalls;
  return (
    want.idleMs === effective.idleMs &&
    want.noXpMs === effective.noXpMs &&
    want.episodeMs === effective.episodeMs &&
    ceilingOk
  );
}
