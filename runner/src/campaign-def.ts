/**
 * A probe campaign definition: the STATIC half of a campaign, as data.
 *
 * A campaign is a matrix: cells (the start: race and class) × arms (the
 * harness: image, command, args) × assignments (the models, which are the
 * store row's and change while the definition stands still). What a run of it
 * IS — its question, its cells, its arms, its leash, what ends it and what
 * counts as a cell done — is a JSON document, `runner/campaigns/<id>@<version>.json`,
 * validated here at the boundary.
 *
 * A definition reaches the fleet by being PUBLISHED (`campaign-publish.ts`),
 * which writes it into the config store under `campaign-defs/<id>@<version>`
 * with its content hash and the commit it came from. The store refuses a
 * second write to that key with a different hash, so a published version is
 * never edited: a change is a new version. That is the rule a wrong episode
 * default is held to ("replaced by a new id, never widened in place"),
 * applied to campaigns, because a cell whose meaning changes under the same id
 * silently re-scopes every run already recorded against it. Nothing compiles a
 * definition into an image, so adding a campaign needs no release.
 */

import { z } from "zod";
import { parseCompactWindow, parseSeedRef } from "./config";
import { ARM_RESERVED_FLAGS, RUN_FLAGS, flagsOf } from "./run-flags";
import { PARTY_MAX, STAGED_KITS, partyDefinitionSchema, type PartyMember, type StagedKit } from "./party";
import { dungeonByStaged } from "./dungeons";
import { endConditionSchema, hasRecordEnds, type EndCondition } from "./end-conditions";
import { createsRaceClass, factionOfRace } from "./characters";

/** Names a campaign id, a cell id and an arm id must all survive: safe in a run id and a path. */
export const CAMPAIGN_NAME = /^[A-Za-z0-9._-]+$/;

/** The command an arm with no `command` runs: this repository's runner. */
export const DEFAULT_RUN_COMMAND: readonly string[] = ["bun", "runner/src/run.ts"];

/**
 * An OCI image reference: `[registry[:port]/]repo[/more][:tag][@sha256:<64 hex>]`.
 * A port is read only when a path follows it, so `repo:5000` is a tag.
 */
const IMAGE_REF =
  /^(?<name>[a-z0-9]+(?:[._-][a-z0-9]+)*(?::[0-9]+(?=\/))?(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*)(?::(?<tag>[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}))?(?:@(?<digest>sha256:[a-f0-9]{64}))?$/;

/**
 * Why an arm's image reference cannot be launched, or null when it can. A
 * ref must name a build: a tag, a digest, or both. An untagged ref and
 * `:latest` both mean "whatever the registry says today", which a comparison
 * between named builds cannot be. Which registries a run pod may pull from is
 * the launcher's rule, not the definition's.
 */
export function imageRefProblem(ref: string): string | null {
  const m = IMAGE_REF.exec(ref);
  if (m === null) return `${JSON.stringify(ref)} is not an image reference ([registry/]repo[:tag][@sha256:<digest>])`;
  const tag = m.groups?.["tag"];
  const digest = m.groups?.["digest"];
  if (tag === undefined && digest === undefined) return `${ref} names no build: give it a tag or a @sha256: digest`;
  if (tag === "latest") return `${ref}: :latest names no build — use the build's own tag or its digest`;
  return null;
}

const nameSchema = z.string().min(1).max(64).regex(CAMPAIGN_NAME);

const cellSchema = z
  .object({
    /** Safe in a run id and a path; recorded on the run as `cell`. */
    id: nameSchema,
    /** The client's own race and class ids (`enum Races`/`enum Classes` in SharedDefines.h). */
    race: z.number().int().positive(),
    class: z.number().int().positive(),
    /** Why the cell is what it is, when that is not obvious — e.g. a substitute class. */
    note: z.string().min(1).optional(),
  })
  .strict();

const armSchema = z
  .object({
    /** Safe in a run id and a path; recorded on the run as `arm`. */
    id: nameSchema,
    note: z.string().min(1).optional(),
    /** The image a run of this arm executes. Absent: the fleet's release image at launch. */
    image: z
      .string()
      .min(1)
      .superRefine((v, ctx) => {
        const problem = imageRefProblem(v);
        if (problem !== null) ctx.addIssue({ code: "custom", message: problem });
      })
      .optional(),
    /** The container command. Absent: `bun runner/src/run.ts`. */
    command: z.array(z.string().min(1)).min(1).optional(),
    /** Appended after the supervisor's own argv; opaque to the supervisor, validated by the image. */
    args: z.array(z.string()).optional(),
    /**
     * How many agent loops play a party: absent is one per member (the
     * party's own shape), and 1 is one agent driving every member's character
     * on one run (fan-out, Shard/wrath-mcp#29, decision 2). Only a party
     * definition's arm says it, and the one agent's objective is then the
     * definition's top-level `objective`. Optional with no default, so an arm
     * written before it hashes as it always did.
     */
    agents: z.literal(1).optional(),
    /**
     * The arm's workspace starts with a module the campaign row assigns
     * (`modules`, or a suite's), one square per module: the fleet passes the
     * run `--seed <id>@<hash12>` and writes the module beside it as
     * `seed.json` (`seed.ts`). Optional with no default, so an arm written
     * before it hashes as it always did; never beside a `--seed` of its own.
     */
    seed: z.literal("assigned").optional(),
  })
  .strict();

/** Whether an arm's runs start with a module: a static `--seed` in its args, or one the row assigns. */
export function armSeeds(arm: Pick<CampaignArm, "args" | "seed">): boolean {
  return arm.seed === "assigned" || (arm.args ?? []).includes("--seed");
}

/** Whether an arm takes its module from the campaign row (`seed: "assigned"`): one square per module. */
export function armTakesModule(arm: Pick<CampaignArm, "seed">): boolean {
  return arm.seed === "assigned";
}

/**
 * Where a run of the definition starts. `fresh` (the default, and what a
 * definition that says nothing means) is a level-1 character the model names
 * and creates. `staged` is a character the operator's stager put in place
 * before the launch — a fixture scenario applied to it, level and loadout
 * included (the operator's loadout decision for the Deadmines party,
 * 2026-10-19) — which the run is launched on by name (`--character`) and
 * keeps through hygiene. `level` is the level the scenario stages, stated so
 * the launch note can say it rather than assume it.
 *
 * A staged start with no party is one character's, and says what it is
 * staged in (`kit`, `party.ts`): the fleet draws one eval-pool account
 * per attempt, names the character and has the stager make it alone.
 */
const startSchema = z.union([
  z.literal("fresh"),
  z
    .object({
      /** The fixture scenario the stager applies (infra/fixtures/scenarios.ts). */
      staged: nameSchema,
      level: z.number().int().min(1).max(80),
      /**
       * A solo staged start's kit; a party's members wear their loadouts and
       * name none. Optional with no default, so a definition written before
       * it hashes as it always did.
       */
      kit: z.enum(STAGED_KITS).optional(),
    })
    .strict(),
]);
export type CampaignStart = z.infer<typeof startSchema>;

/** A definition's solo staged start (`start.kit`, no party), or null for any other start. */
export function soloStartOf(def: Pick<CampaignDefinition, "start" | "party">): { staged: string; level: number; kit: StagedKit } | null {
  const s = def.start;
  if (def.party !== undefined || s === undefined || s === "fresh" || s.kit === undefined) return null;
  return { staged: s.staged, level: s.level, kit: s.kit };
}

/** A campaign definition, as `runner/campaigns/<id>@<version>.json` holds it. */
export const campaignDefinitionSchema = z
  .object({
    id: nameSchema,
    /** 1, 2, …; a published version is never edited. */
    version: z.number().int().positive(),
    /** The one question the sweep answers. */
    question: z.string().min(1),
    /** Why the definition is shaped the way it is: the reasoning a reader would otherwise ask for. */
    note: z.string().min(1).optional(),
    cells: z.array(cellSchema).min(1),
    arms: z.array(armSchema).min(1),
    /** Rendered verbatim into the prompt's delimited operator-objective block, in place of the broad goal; null for the standing goal alone. */
    objective: z.string().min(1).nullable(),
    /**
     * End the run on the first server-observed level at or above this
     * (`level-target`); null for none. The first spelling of a level end,
     * which every definition published before `end` carries; `end` holds the
     * rest (`end-conditions.ts`).
     */
    stopAtLevel: z.number().int().min(2).max(80).nullable(),
    /**
     * What else ends a run as reached: `{ level: N }` (`level-target`) or
     * `{ kill: { entry } }` (`kill-target`), the first met ending it. In a
     * party, the member whose run meets one ends the rest on the same reason.
     * Optional with no default, so a definition written before it hashes as
     * it always did.
     */
    end: z.array(endConditionSchema).min(1).optional(),
    budget: z
      .object({
        /** The ceiling, on the play clock (a resumed run continues it). */
        episodeMs: z.number().int().positive(),
        idleMs: z.number().int().positive(),
        /** Null: the no-XP watchdog is off. */
        noXpMs: z.number().int().positive().nullable(),
        /** The runaway guard, never a task budget. */
        maxToolCalls: z.number().int().positive(),
      })
      .strict(),
    wiki: z.boolean(),
    wikiCoords: z.boolean(),
    /** A paused run resumes, rather than ending as a failed attempt. */
    resume: z.boolean(),
    /** Abandon an (assignment, arm, cell) square after this many launches, counted or not; null never. */
    maxAttemptsPerCell: z.number().int().positive().nullable(),
    /**
     * Where a run starts. Absent is `fresh`. Optional with no default, so a
     * definition written before it hashes as it always did.
     */
    start: startSchema.optional(),
    /**
     * A party (docs/proposals/GROUP-PLAY.md): each square's launch is this
     * many runs of the assignment's model at once, one staged character each,
     * started, stopped and counted together. Absent on every definition that
     * is not one; optional for the hash's sake like `start`.
     */
    party: partyDefinitionSchema.optional(),
  })
  .strict()
  .superRefine((d, ctx) => {
    const dupes = (ids: readonly string[]): string[] => [...new Set(ids.filter((x, i) => ids.indexOf(x) !== i))];
    for (const id of dupes(d.cells.map((c) => c.id))) ctx.addIssue({ code: "custom", path: ["cells"], message: `cell ${id} is declared twice` });
    for (const id of dupes(d.arms.map((a) => a.id))) ctx.addIssue({ code: "custom", path: ["arms"], message: `arm ${id} is declared twice` });
    // One level end, in one spelling: `stopAtLevel` and a level in `end`
    // would be two stopping rules a reader has to reconcile.
    if (d.stopAtLevel !== null && d.end?.some((e) => "level" in e) === true) {
      ctx.addIssue({ code: "custom", path: ["end"], message: "a level end is stopAtLevel or a { level } in end, not both" });
    }
    if (d.wikiCoords && !d.wiki) ctx.addIssue({ code: "custom", path: ["wikiCoords"], message: "wikiCoords needs the reference wiki, and wiki is false" });
    // A staged start is a party's, whose block names its characters, or one
    // character's, which says what it is staged in and is named by the fleet.
    if (d.party === undefined && d.start !== undefined && d.start !== "fresh") {
      const kit = d.start.kit;
      if (kit === undefined) {
        ctx.addIssue({ code: "custom", path: ["start"], message: `a staged start with no party is one character's: give start.kit (${STAGED_KITS.join(" or ")}), a party block, or start fresh` });
      } else if (kit === "creation") {
        // As character creation makes it: any pair the client creates, all of one side, since one scenario stands them all in one place.
        d.cells.forEach((c, i) => {
          if (!createsRaceClass(c.race, c.class)) ctx.addIssue({ code: "custom", path: ["cells", i], message: `cell ${c.id}: the client creates no race ${c.race}, class ${c.class}` });
        });
        const sides = new Set(d.cells.map((c) => factionOfRace(c.race)));
        if (sides.size > 1) ctx.addIssue({ code: "custom", path: ["cells"], message: "a creation kit's cells are all of one side: its scenario stands every one of them in the same place" });
      }
    }
    if (d.party !== undefined && d.start !== undefined && d.start !== "fresh" && d.start.kit !== undefined) {
      ctx.addIssue({ code: "custom", path: ["start", "kit"], message: "kit is a solo staged start's; a party's members wear their loadouts" });
    }
    if (d.party !== undefined) {
      // Characters the model did not create: they are the stager's.
      if (d.start === undefined || d.start === "fresh") {
        ctx.addIssue({ code: "custom", path: ["start"], message: "a party starts on staged characters: give start { staged, level }" });
      }
      // Each member carries its own objective, rendered in its own block; a
      // one-agent arm's run is every member at once, so its objective is the
      // top-level one, which only a definition with such an arm states.
      const oneAgent = d.arms.some((a) => a.agents === 1);
      if (!oneAgent && d.objective !== null) {
        ctx.addIssue({ code: "custom", path: ["objective"], message: "a party's objective is per member (party.members[].objective); the top-level objective is null" });
      }
      if (oneAgent && d.objective === null) {
        ctx.addIssue({ code: "custom", path: ["objective"], message: "a one-agent arm drives the whole party on one run: its objective is the top-level objective, which is null" });
      }
      // A group is five. A larger party is a raid's, staged outside a raid
      // instance as large as it (the dungeon registry's `size`), and played by
      // one agent: a party of agents is stamped one member a run, and that
      // stamp (`partyConfigSchema`) is a group's.
      const staged = d.start !== undefined && d.start !== "fresh" ? dungeonByStaged(d.start.staged) : null;
      const max = staged !== null && staged.size > PARTY_MAX ? staged.size : PARTY_MAX;
      if (d.party.size > max) {
        ctx.addIssue({
          code: "custom",
          path: ["party", "size"],
          message:
            staged !== null && staged.size > PARTY_MAX
              ? `${staged.name} holds ${staged.size}; the party is ${d.party.size}`
              : `a party is at most ${PARTY_MAX}, unless its staged start is outside a larger instance (runner/dungeons/); ${d.start !== undefined && d.start !== "fresh" ? `'${d.start.staged}' is ${staged === null ? "no registered instance's" : `${staged.name}'s, which holds ${staged.size}`}` : "it starts nowhere staged"}`,
        });
      }
      if (d.party.size > PARTY_MAX) {
        d.arms.forEach((a, i) => {
          if (a.agents !== 1) ctx.addIssue({ code: "custom", path: ["arms", i, "agents"], message: `arm ${a.id}: a party above ${PARTY_MAX} is one agent driving every member (agents: 1)` });
        });
      }
      // The cell is the party; its start reads as the leader's, so a reader
      // of the cell is never told a start no member had.
      const leader = d.party.members[0];
      d.cells.forEach((c, i) => {
        if (leader !== undefined && (c.race !== leader.race || c.class !== leader.class)) {
          ctx.addIssue({
            code: "custom",
            path: ["cells", i],
            message: `a party's cell carries its leader's start (race ${leader.race}, class ${leader.class}), not race ${c.race}, class ${c.class}`,
          });
        }
      });
    }
    // A record end (a quest, an area, a spell, a landing, a point) is read off
    // one character's record. A fan-out run is every member's character on
    // one run, whose one reading would end the whole run on any seat's row.
    const fanoutArm = d.arms.find((a) => a.agents === 1);
    if (fanoutArm !== undefined && hasRecordEnds(d.end ?? [])) {
      ctx.addIssue({
        code: "custom",
        path: ["end"],
        message: `arm ${fanoutArm.id} is one agent driving every member on one run, and a quest, area, spell, taxi or reach end is one character's: give such an end only to a definition with no one-agent arm`,
      });
    }
    // Fan-out drives a party's staged characters; a definition with no party
    // has none to hand one agent.
    if (d.party === undefined) {
      d.arms.forEach((a, i) => {
        if (a.agents !== undefined) ctx.addIssue({ code: "custom", path: ["arms", i, "agents"], message: `arm ${a.id}: agents is a party's (one agent driving its members); this definition has no party` });
      });
    }
    // Harness drift between builds is as large as a model difference, so the
    // arms of a comparison are always named builds: a floating arm would be
    // whatever master was on the day each of its runs launched.
    if (d.arms.length > 1) {
      const floating = d.arms.filter((a) => a.image === undefined).map((a) => a.id);
      if (floating.length > 0) {
        ctx.addIssue({
          code: "custom",
          path: ["arms"],
          message: `a definition with more than one arm pins every arm's image; ${floating.join(", ")} ${floating.length === 1 ? "floats" : "float"} on the release image`,
        });
      }
    }
    d.arms.forEach((a, i) => {
      const args = a.args ?? [];
      for (const f of dupes(flagsOf(args))) {
        ctx.addIssue({ code: "custom", path: ["arms", i, "args"], message: `arm ${a.id}: --${f} is given twice` });
      }
      const reserved = flagsOf(args).filter((f) => ARM_RESERVED_FLAGS.includes(f));
      if (reserved.length > 0) {
        ctx.addIssue({
          code: "custom",
          path: ["arms", i, "args"],
          message: `arm ${a.id}: ${reserved.map((f) => `--${f}`).join(", ")} ${reserved.length === 1 ? "is" : "are"} the definition's or the supervisor's to set, never an arm's`,
        });
      }
      // The window is this runner's own flag on any image that runs it, so a
      // value it would refuse is caught here, not by three failed launches.
      const wi = args.indexOf("--compact-window");
      if (a.command === undefined && wi >= 0) {
        try {
          parseCompactWindow(args[wi + 1]);
        } catch (err) {
          ctx.addIssue({ code: "custom", path: ["arms", i, "args"], message: `arm ${a.id}: ${(err as Error).message}` });
        }
      }
      // A seed (`--seed <id>@<hash12>`, seed.ts) is one character's, and named
      // by its ref: a value the launch would refuse, or a party to seed, is
      // caught here rather than by three failed launches.
      const si = args.indexOf("--seed");
      if (si >= 0) {
        const ref = parseSeedRef(args[si + 1]);
        if (!ref.ok) ctx.addIssue({ code: "custom", path: ["arms", i, "args"], message: `arm ${a.id}: ${ref.reason}` });
        if (d.party !== undefined) ctx.addIssue({ code: "custom", path: ["arms", i, "args"], message: `arm ${a.id}: --seed is one character's workspace; a party has no seed yet` });
        if (a.seed !== undefined) ctx.addIssue({ code: "custom", path: ["arms", i, "args"], message: `arm ${a.id}: takes an assigned module (seed: "assigned") and names one with --seed too — one or the other` });
        // The release image reads a module only from the seed.json the fleet
        // writes for an assigned arm; a static --seed is a pinned older build's.
        if (a.image === undefined && a.command === undefined) {
          ctx.addIssue({ code: "custom", path: ["arms", i, "args"], message: `arm ${a.id} runs the release image, which takes a module only as an assigned one (seed: "assigned") — a static --seed is an older pinned build's` });
        }
      }
      if (a.seed !== undefined && d.party !== undefined) {
        ctx.addIssue({ code: "custom", path: ["arms", i, "seed"], message: `arm ${a.id}: a module is one character's workspace; a party has no seed yet` });
      }
      // An arm on the release image runs this checkout's run.ts, so its args
      // can be checked here rather than at the first launch. An arm with its
      // own image or command carries flags only that image knows.
      if (a.image === undefined && a.command === undefined) {
        const unknown = flagsOf(args).filter((f) => !(RUN_FLAGS as readonly string[]).includes(f));
        if (unknown.length > 0) {
          ctx.addIssue({
            code: "custom",
            path: ["arms", i, "args"],
            message: `arm ${a.id} runs the release image, whose run.ts has no ${unknown.map((f) => `--${f}`).join(", ")}`,
          });
        }
      }
    });
  });

export type CampaignDefinition = z.infer<typeof campaignDefinitionSchema>;
export type CampaignCell = CampaignDefinition["cells"][number];
export type CampaignArm = CampaignDefinition["arms"][number];

/** What a publish recorded about where a definition came from. Informational: the hash is the identity. */
export const campaignSourceSchema = z
  .object({
    commit: z.string().regex(/^[0-9a-f]{40}$/),
    path: z.string().min(1),
    /** The origin branches that contained the commit when it was published. */
    branch: z.array(z.string().min(1)),
  })
  .strict();
export type CampaignSource = z.infer<typeof campaignSourceSchema>;

/** A `campaign-defs/<id>@<version>` row: a definition as it was published. */
export const publishedCampaignSchema = z
  .object({
    definition: campaignDefinitionSchema,
    hash: z.string().regex(/^sha256:[0-9a-f]{16}$/),
    source: campaignSourceSchema,
    publishedAt: z.number().int().positive(),
  })
  .strict();
export type PublishedCampaignDoc = z.infer<typeof publishedCampaignSchema>;

/** The store row prefix only publishing writes. */
export const CAMPAIGN_DEFS_PREFIX = "campaign-defs/";

/** `race-probe@1`: how a definition is named on the command line, in the store and in messages. */
export function campaignRef(def: { id: string; version: number }): string {
  return `${def.id}@${def.version}`;
}

/** `campaign-defs/race-probe@1`. */
export function campaignDefKey(def: { id: string; version: number }): string {
  return `${CAMPAIGN_DEFS_PREFIX}${campaignRef(def)}`;
}

/**
 * Parse `id@version`. Null for anything else — a bare id included, because a
 * reference that does not say which version it is would let a newer
 * definition re-target it silently.
 */
export function parseCampaignRef(s: string): { id: string; version: number } | null {
  const m = /^([A-Za-z0-9._-]+)@([1-9][0-9]*)$/.exec(s);
  if (m === null) return null;
  return { id: m[1]!, version: Number(m[2]) };
}

/** JSON with every object's keys sorted, so the hash is a function of content, not of key order. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/**
 * A definition's content hash: `sha256:<16 hex>` (the prompt hash's shape)
 * over its canonical JSON, exactly as written — the schema fills no defaults,
 * so the file, the published row, `campaign.json` and the run's stamp all hash
 * the same object. The store's write-once rule compares it; a run stamped with
 * it says which definition it followed.
 */
export function campaignHash(def: CampaignDefinition): string {
  return `sha256:${new Bun.CryptoHasher("sha256").update(canonicalJson(def)).digest("hex").slice(0, 16)}`;
}

/** The cell a definition declares under `cellId`, or undefined. */
export function cellOf(def: Pick<CampaignDefinition, "cells">, cellId: string | null): CampaignCell | undefined {
  return cellId === null ? undefined : def.cells.find((c) => c.id === cellId);
}

/**
 * Whether a run of this arm is one agent driving every member of the
 * definition's party (fan-out), rather than one run per member.
 */
export function isOneAgentArm(def: Pick<CampaignDefinition, "party">, arm: Pick<CampaignArm, "agents"> | undefined): boolean {
  return def.party !== undefined && arm?.agents === 1;
}

/** The arm a definition declares under `armId`, or undefined. */
export function armOf(def: Pick<CampaignDefinition, "arms">, armId: string | null): CampaignArm | undefined {
  return armId === null ? undefined : def.arms.find((a) => a.id === armId);
}

/**
 * Whether a run's recorded start differs from the start its cell declares —
 * the check that would have caught class-probe's `nightelf-hunter` cell, whose
 * first runs were Night Elf Rogues under a hunter's id. Only a reading both
 * sides recorded can disagree; a run with no race or class on record does not.
 * `offStart` applies it to both of a run's readings, its launch and its record.
 */
export function startMismatch(
  cell: { race: number; class: number } | undefined,
  run: { race: number | null; class: number | null },
): boolean {
  if (cell === undefined) return false;
  return (run.race !== null && run.race !== cell.race) || (run.class !== null && run.class !== cell.class);
}

/** A start as a run's launch config or its record states it; either id may be unrecorded. */
export interface RecordedStart {
  race: number | null;
  class: number | null;
}

/**
 * The start a run is flagged for, against the one its cell (or party member)
 * pins, when either of its readings is off it: the character its record shows
 * (`seen: "record"`, `observedStartOf`), named first because it is what was
 * played, else its launch config (`seen: "launch"`), which says the model was
 * told another start; null when neither is off. The record is what the launch
 * config alone cannot show: the fixed loop tells the model the pin and the
 * model creates the character itself. An annotation after the fact: it
 * changes no count, verdict or tally.
 */
export function offStart(
  pinned: { race: number; class: number } | undefined,
  launched: RecordedStart,
  observed: RecordedStart | null,
): { start: RecordedStart; seen: "record" | "launch" } | null {
  if (observed !== null && startMismatch(pinned, observed)) return { start: observed, seen: "record" };
  return startMismatch(pinned, launched) ? { start: launched, seen: "launch" } : null;
}

/**
 * The run dimensions a cell launches under. One function for both sides of a
 * launch: the runner fills a fresh probe's config from it, and the fleet plans
 * with the same numbers (the ceiling for ETAs and drains), so the two cannot
 * disagree about what a probe was given.
 */
export function cellDimensions(
  def: CampaignDefinition,
  cell: CampaignCell,
  /** A party member: its own start and objective stand in for the cell's and the definition's. */
  member?: PartyMember,
): {
  race: number;
  class: number;
  watchdogs: { idleMs: number; noXpMs: number | null; episodeMs: number };
  maxToolCalls: number;
  wikiCoords: boolean;
  wiki: boolean;
  objective?: string;
  stopAtLevel?: number;
  end?: EndCondition[];
} {
  const objective = member !== undefined ? member.objective : def.objective;
  return {
    race: member?.race ?? cell.race,
    class: member?.class ?? cell.class,
    watchdogs: { idleMs: def.budget.idleMs, noXpMs: def.budget.noXpMs, episodeMs: def.budget.episodeMs },
    maxToolCalls: def.budget.maxToolCalls,
    wikiCoords: def.wikiCoords,
    wiki: def.wiki,
    ...(objective !== null ? { objective } : {}),
    ...(def.stopAtLevel !== null ? { stopAtLevel: def.stopAtLevel } : {}),
    ...(def.end !== undefined ? { end: [...def.end] } : {}),
  };
}

/** A zod error as one line per issue, with the path it was found at. */
export function issuesOf(err: z.ZodError): string {
  return err.issues.map((i) => `${i.path.length > 0 ? `${i.path.join(".")}: ` : ""}${i.message}`).join("; ");
}
