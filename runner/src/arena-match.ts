/**
 * The arena ladder's match record: one versioned row per match between two
 * entrants, written once, as `arena-match-<id>.json` in the runs directory.
 *
 * A match is one run per side on one world and a fixed number of rounds, each
 * round one arena match of the server's. The row is what neither run can say
 * alone: which run faced which, who held which start room, and how each round
 * was ruled. It holds raw signals and the harness's rulings, never a rating
 * (docs/METHODOLOGY.md, "Record signals, derive scores offline"); the rating
 * is `viewer/arena-rating.ts`.
 *
 * - **Keyed by entrant, never by colour.** The server deals gold and green
 *   anew each round, so a round says which colour each side held (`start`) and
 *   every result names side `a` or `b`.
 * - **The server's word and ours are kept apart.** `readings` is what each
 *   side's client was told as the round ended, as told; `agreement` and
 *   `server` are read off them (`serverRead`) and checked against them on
 *   every parse; `ruling` is the harness's, with its reason. A capped round is
 *   a draw whatever the server named, and both stay on the row.
 * - **What was not read is said.** A player who left early is on no
 *   scoreboard and is sent none, so a round may rest on one side's reading, or
 *   none, or two that disagree (`agreement`). Only a round the server's word
 *   was needed for is lost by that: it has no ruling, and its match is void.
 * - **Void is the whole match's.** A provider's refusal or a harness fault
 *   voids it; the rounds it had stay on the row and count nowhere.
 *
 * In the runs directory because that is the directory every reader of results
 * mounts, and a flat file because a directory there is a run: every walk of
 * the runs directory already passes over plain files (the supervisor's own
 * `fleet-*.jsonl` are such).
 */

import { linkSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { harnessSeries } from "./comparability-tuple";
import { PARTY_ROLES, PARTY_SPECS } from "./party";

/** The row's version. A reader refuses a version it does not know. */
export const ARENA_MATCH_VERSION = 1;

export const ARENA_SIDES = ["a", "b"] as const;
export type ArenaMatchSide = (typeof ARENA_SIDES)[number];
export const otherSide = (s: ArenaMatchSide): ArenaMatchSide => (s === "a" ? "b" : "a");

/** The start room, as the server deals it per round. */
const colourSchema = z.enum(["gold", "green"]);
export type ArenaColour = z.infer<typeof colourSchema>;
const otherColour = (c: ArenaColour): ArenaColour => (c === "gold" ? "green" : "gold");

const guidSchema = z.string().regex(/^[1-9][0-9]*$/, "a guid is its decimal text");
const msSchema = z.number().int().nonnegative();
const matchIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/, "a match id is 1-160 letters, digits, dots, dashes and underscores");

/** One player's line on the scoreboard the server sent. */
export const arenaScoreSchema = z
  .object({
    guid: guidSchema,
    name: z.string().optional(),
    colour: colourSchema,
    killingBlows: z.number().int().nonnegative(),
    damage: z.number().nonnegative(),
    healing: z.number().nonnegative(),
  })
  .strict();
export type ArenaScoreRow = z.infer<typeof arenaScoreSchema>;

const mapSchema = z.object({ id: z.number().int().nonnegative(), name: z.string().optional() }).strict();
export type ArenaMap = z.infer<typeof mapSchema>;

/** What one side's client was told as a round ended. */
export const arenaReadingSchema = z
  .object({
    /** The colour this side held. */
    colour: colourSchema,
    /** The colour the server named the winner, or null where it named neither. */
    winner: colourSchema.nullable(),
    map: mapSchema.nullable(),
    /** As sent: whoever was still in the arena, so possibly fewer than both sides. */
    scoreboard: z.array(arenaScoreSchema),
  })
  .strict();
export type ArenaReading = z.infer<typeof arenaReadingSchema>;

/** How the two sides' readings of a round stand: both and alike, one side's only, two that contradict, or none. */
export const ARENA_AGREEMENTS = ["both", "one", "disagree", "none"] as const;
export type ArenaAgreement = (typeof ARENA_AGREEMENTS)[number];

const resultSchema = z.enum(["a", "b", "draw"]);
export type ArenaResult = z.infer<typeof resultSchema>;

/**
 * Why the harness ruled a round as it did:
 * - `server`: the result the server named, neither side being a draw;
 * - `cap`: the round reached the harness's cap, a draw;
 * - `model-stopped`: `stopped` names who had stopped playing. One side loses
 *   the round; both, and it is a draw;
 * - `absent`: `absent` names who could not be brought into this round, which
 *   costs it this round alone (operator, 2026-12-22).
 */
export const arenaRulingSchema = z.discriminatedUnion("reason", [
  z.object({ reason: z.literal("server"), result: resultSchema }).strict(),
  z.object({ reason: z.literal("cap"), result: z.literal("draw") }).strict(),
  z.object({ reason: z.literal("model-stopped"), result: resultSchema, stopped: z.enum(["a", "b", "both"]) }).strict(),
  z.object({ reason: z.literal("absent"), result: resultSchema, absent: z.enum(["a", "b", "both"]) }).strict(),
]);
export type ArenaRuling = z.infer<typeof arenaRulingSchema>;

const pair = <T extends z.ZodType>(s: T) => z.object({ a: s, b: s }).strict();

export const arenaRoundSchema = z
  .object({
    round: z.number().int().positive(),
    /** When the first character stood in its start room, or null where none did or nobody saw it: a replay's first moment. */
    enteredAt: msSchema.nullable(),
    /** When the gates opened, or null for a round never played. */
    startedAt: msSchema.nullable(),
    endedAt: msSchema.nullable(),
    map: mapSchema.nullable(),
    /** The colour each side held, or null where nobody read it. */
    start: pair(colourSchema).nullable(),
    readings: pair(arenaReadingSchema.nullable()),
    agreement: z.enum(ARENA_AGREEMENTS),
    /** The server's result by side, or null where the readings do not give one. */
    server: resultSchema.nullable(),
    /** The harness's ruling; null only on a round of a void match. */
    ruling: arenaRulingSchema.nullable(),
  })
  .strict();
export type ArenaRound = z.infer<typeof arenaRoundSchema>;

const rosterMemberSchema = z
  .object({
    member: z.string().min(1),
    role: z.enum(PARTY_ROLES),
    character: z.string().min(1),
    /** Null where the stager reported none. */
    guid: guidSchema.nullable(),
    race: z.number().int().positive(),
    class: z.number().int().positive(),
    spec: z.enum(PARTY_SPECS).nullable(),
  })
  .strict();

/**
 * The run's comparability tuple, whole and as stamped. Loose, and none of
 * `comparabilitySchema`'s enums: the row outlives a tuple field, and a reader
 * that keys on one reads it off here (`viewer/condition.ts`).
 */
const tupleSchema = z.looseObject({ harnessVersion: z.string().min(1), harness: z.string().min(1), effort: z.string().nullable() });

const sideSchema = z
  .object({
    runId: z.string().min(1),
    /** The roster name the operator entered. A label: what a side is keyed on is its model and its tuple. */
    entrant: z.string().min(1),
    /** The model id the run was launched with. */
    model: z.string().min(1),
    /** The run's platform, for the subject of a tuple that states none. */
    platform: z.string().nullable(),
    tuple: tupleSchema,
    roster: z.array(rosterMemberSchema).min(1),
  })
  .strict();
export type ArenaSideRow = z.infer<typeof sideSchema>;

/** The shape the match was played in, as run. */
export const arenaFormatSchema = z
  .object({
    /** Characters a side. */
    size: z.number().int().positive(),
    rounds: z.number().int().positive(),
    prepMs: msSchema,
    breakMs: msSchema,
    roundCapMs: z.number().int().positive(),
    /** Both sides play the same classes, specs and gear. */
    mirror: z.boolean(),
  })
  .strict();
export type ArenaFormat = z.infer<typeof arenaFormatSchema>;

export const ARENA_VOID_REASONS = ["provider-refusal", "harness-fault"] as const;

const voidSchema = z
  .object({
    reason: z.enum(ARENA_VOID_REASONS),
    /** Whose run it happened to, or null for neither's alone. */
    side: z.enum(ARENA_SIDES).nullable(),
    detail: z.string().nullable(),
  })
  .strict();

const matchShape = z
  .object({
    v: z.literal(ARENA_MATCH_VERSION),
    id: matchIdSchema,
    /** The episode id both runs were stamped with. A string, so a row outlives the enum. */
    episode: z.string().min(1),
    startedAt: msSchema,
    endedAt: msSchema,
    format: arenaFormatSchema,
    /** The map each round was to be on, in order, drawn before round one; absent where the server drew them. A round's own `map` is where it was. */
    arenas: z.array(z.number().int().positive()).optional(),
    /** The hash of the staging fixtures both sides were staged from, or null where the launch named none. */
    staging: z.string().min(1).nullable(),
    sides: pair(sideSchema),
    rounds: z.array(arenaRoundSchema),
    void: voidSchema.nullable(),
  })
  .strict();

export const arenaMatchSchema = matchShape.superRefine((m, ctx) => {
  for (const message of matchIssues(m)) ctx.addIssue({ code: "custom", message });
});
export type ArenaMatch = z.infer<typeof matchShape>;

/** What the readings of a round say between them: the one derivation the writer and the parser share. */
export function serverRead(readings: ArenaRound["readings"]): Pick<ArenaRound, "agreement" | "server" | "start" | "map"> {
  const { a, b } = readings;
  const one = a ?? b;
  if (one === null) return { agreement: "none", server: null, start: null, map: null };
  const start = a !== null ? { a: a.colour, b: otherColour(a.colour) } : { a: otherColour(b!.colour), b: b!.colour };
  if (a !== null && b !== null) {
    const alike = a.colour !== b.colour && a.winner === b.winner && (a.map === null || b.map === null || a.map.id === b.map.id);
    if (!alike) return { agreement: "disagree", server: null, start: null, map: null };
  }
  const server = one.winner === null ? "draw" : one.winner === start.a ? "a" : "b";
  return { agreement: a !== null && b !== null ? "both" : "one", server, start, map: a?.map ?? b?.map ?? null };
}

/** What the harness saw of a round itself, for one its sides' readings do not cover. */
export interface RoundObserved {
  enteredAt?: number | null;
  startedAt: number | null;
  endedAt: number | null;
  map?: ArenaMap | null;
  start?: ArenaRound["start"];
}

/** Why the harness is ending a round, or `null` to take the server's word for it. */
export type RoundEnd = null | "cap" | { stopped: "a" | "b" | "both" } | { absent: "a" | "b" | "both" };

/** What a round is when `out` is not playing it: the other side's, or a draw between two that are not. */
const without = (out: "a" | "b" | "both"): ArenaResult => (out === "both" ? "draw" : otherSide(out));

/**
 * A round's row from its two readings and the harness's reason for ending it.
 * With no reason of its own the ruling is the server's, and null where the
 * readings give none: the caller then voids the match, never guesses.
 */
export function roundOf(round: number, readings: ArenaRound["readings"], seen: RoundObserved, end: RoundEnd): ArenaRound {
  const r = serverRead(readings);
  const ruling: ArenaRuling | null =
    end === "cap"
      ? { reason: "cap", result: "draw" }
      : end !== null
        ? "absent" in end
          ? { reason: "absent", result: without(end.absent), absent: end.absent }
          : { reason: "model-stopped", result: without(end.stopped), stopped: end.stopped }
        : r.server === null
          ? null
          : { reason: "server", result: r.server };
  return {
    round,
    enteredAt: seen.enteredAt ?? null,
    startedAt: seen.startedAt,
    endedAt: seen.endedAt,
    map: r.map ?? seen.map ?? null,
    start: r.start ?? seen.start ?? null,
    readings,
    agreement: r.agreement,
    server: r.server,
    ruling,
  };
}

/** The end-of-match scoreboard as the wire carries it (`MSG_PVP_LOG_DATA`). */
const pvpLogSchema = z.looseObject({
  ended: z.literal(true),
  winner: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  players: z.array(z.looseObject({ guid: guidSchema, name: z.string().optional(), arenaFaction: z.union([z.literal(0), z.literal(1)]), killingBlows: z.number(), damage: z.number(), healing: z.number() })),
});

/**
 * One side's reading of a round from the packet its client was sent, or null
 * when it does not read, is a scoreboard asked for mid-round, or shows none
 * of the side's own characters, which leaves its colour unknown.
 */
export function readingOf(packet: unknown, own: readonly string[], map: ArenaMap | null): ArenaReading | null {
  const p = pvpLogSchema.safeParse(packet);
  if (!p.success) return null;
  const colour = (f: 0 | 1): ArenaColour => (f === 1 ? "gold" : "green");
  const mine = new Set(p.data.players.filter((x) => own.includes(x.guid)).map((x) => colour(x.arenaFaction)));
  if (mine.size !== 1) return null;
  return {
    colour: [...mine][0]!,
    winner: p.data.winner === 2 ? null : colour(p.data.winner),
    map,
    scoreboard: p.data.players.map((x) => ({ guid: x.guid, ...(x.name !== undefined ? { name: x.name } : {}), colour: colour(x.arenaFaction), killingBlows: x.killingBlows, damage: x.damage, healing: x.healing })),
  };
}

const same = (x: unknown, y: unknown): boolean => Bun.deepEquals(x, y);

/** Every rule a row holds to beyond its shape; empty when it holds to all of them. */
function matchIssues(m: ArenaMatch): string[] {
  const out: string[] = [];
  const { a, b } = m.sides;
  if (a.runId === b.runId) out.push("both sides are one run");
  if (m.endedAt < m.startedAt) out.push("the match ended before it started");
  for (const s of ARENA_SIDES) {
    if (m.sides[s].roster.length !== m.format.size) out.push(`side ${s} has ${m.sides[s].roster.length} character(s), the format is ${m.format.size} a side`);
  }
  if (m.format.mirror) {
    const kit = (s: ArenaSideRow): string[] => s.roster.map((r) => `${r.class}/${r.spec ?? ""}`).sort();
    if (!same(kit(a), kit(b))) out.push("a mirror match whose sides play different classes or specs");
  }
  if (m.rounds.length > m.format.rounds) out.push(`${m.rounds.length} rounds of ${m.format.rounds}`);
  if (m.void === null && m.rounds.length !== m.format.rounds) out.push(`${m.rounds.length} of ${m.format.rounds} rounds, and not void`);
  if (m.arenas !== undefined && m.arenas.length !== m.format.rounds) out.push(`${m.arenas.length} arenas for ${m.format.rounds} rounds`);
  const stopped = new Set<ArenaMatchSide>();
  for (const [i, r] of m.rounds.entries()) {
    const at = `round ${r.round}`;
    if (r.round !== i + 1) out.push(`${at} is number ${i + 1} on the row`);
    if (r.startedAt !== null && r.endedAt !== null && r.endedAt < r.startedAt) out.push(`${at} ended before it started`);
    if (r.enteredAt !== null && r.startedAt !== null && r.startedAt < r.enteredAt) out.push(`${at}: the gates opened before anyone was inside`);
    if (r.start !== null && r.start.a === r.start.b) out.push(`${at}: both sides hold ${r.start.a}`);
    const read = serverRead(r.readings);
    if (r.agreement !== read.agreement || r.server !== read.server) out.push(`${at}: its readings give ${read.agreement}/${read.server ?? "none"}, the row says ${r.agreement}/${r.server ?? "none"}`);
    if (read.start !== null && !same(read.start, r.start)) out.push(`${at}: its readings' colours are not the row's`);
    if (read.map !== null && !same(read.map, r.map)) out.push(`${at}: its readings' map is not the row's`);
    const k = r.ruling;
    if (k === null) {
      if (m.void === null) out.push(`${at} has no ruling, and the match is not void`);
      continue;
    }
    if (k.reason === "server" && k.result !== r.server) out.push(`${at} is ruled ${k.result} on the server's word, which is ${r.server ?? "none"}`);
    if (k.reason === "model-stopped") {
      if (k.result !== without(k.stopped)) out.push(`${at}: ${k.stopped} stopped, so it is ${without(k.stopped)}, not ${k.result}`);
    }
    if (k.reason === "absent" && k.result !== without(k.absent)) out.push(`${at}: ${k.absent} was absent, so it is ${without(k.absent)}, not ${k.result}`);
    // A side that stopped has stopped for the rest of the match.
    const now = k.reason !== "model-stopped" ? [] : k.stopped === "both" ? ARENA_SIDES : [k.stopped];
    for (const s of stopped) if (!now.includes(s)) out.push(`${at}: side ${s} had stopped in an earlier round`);
    for (const s of now) stopped.add(s);
  }
  return out;
}

/** The series a side was played in, off its stamp. */
export function seriesOfSide(s: Pick<ArenaSideRow, "tuple">): string | null {
  return harnessSeries(s.tuple.harnessVersion);
}

/** A run as its own files tell it, for `matchDisagreements`. `readings` is one per round, null where the run holds none. */
export interface RunEvidence {
  runId: string;
  model: string | null;
  tuple: unknown;
  readings: readonly (ArenaReading | null)[];
}

/**
 * What a row says that its two runs' own records do not: empty when the row
 * can be rebuilt from them as far as they reach. What only the harness knew
 * (the cap, a stop's cause, a void) is not theirs to confirm. The model a CLI
 * resolved to is observed after the stamp, so the tuples are compared without
 * it.
 */
export function matchDisagreements(m: ArenaMatch, runs: { a: RunEvidence; b: RunEvidence }): string[] {
  const out: string[] = [];
  const stamped = (t: unknown): unknown => {
    if (typeof t !== "object" || t === null) return t;
    const { resolvedModel: _observed, ...rest } = t as Record<string, unknown>;
    return rest;
  };
  for (const s of ARENA_SIDES) {
    const row = m.sides[s];
    const run = runs[s];
    if (row.runId !== run.runId) out.push(`side ${s} is ${row.runId}, not ${run.runId}`);
    if (row.model !== run.model) out.push(`side ${s}'s run is ${run.model ?? "unnamed"}, the row says ${row.model}`);
    if (!same(stamped(row.tuple), stamped(run.tuple))) out.push(`side ${s}'s tuple is not its run's`);
    for (const r of m.rounds) {
      if (!same(r.readings[s], run.readings[r.round - 1] ?? null)) out.push(`round ${r.round}: side ${s}'s reading is not its run's`);
    }
  }
  return out;
}

// ------------------------------------------------------------------- files

const FILE = /^arena-match-([A-Za-z0-9][A-Za-z0-9._-]*)\.json$/;

export function arenaMatchFile(id: string): string {
  return `arena-match-${id}.json`;
}

const issues = (e: z.ZodError): string => e.issues.map((i) => (i.path.length > 0 ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; ");

/**
 * Write a match's row, once. The same row again is `unchanged`; another under
 * the same id is refused. The file appears whole or not at all: it is linked
 * into place, which fails where the name is taken.
 */
export function writeArenaMatch(runsDir: string, match: unknown): "written" | "unchanged" {
  const parsed = arenaMatchSchema.safeParse(match);
  if (!parsed.success) throw new Error(`arena match: ${issues(parsed.error)}`);
  const row = parsed.data;
  const path = join(runsDir, arenaMatchFile(row.id));
  const tmp = join(runsDir, `.${arenaMatchFile(row.id)}.${crypto.randomUUID()}`);
  writeFileSync(tmp, `${JSON.stringify(row)}\n`, { flag: "wx" });
  try {
    linkSync(tmp, path);
    return "written";
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    const kept = arenaMatchSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (kept.success && same(kept.data, row)) return "unchanged";
    throw new Error(`arena match ${row.id} is already recorded, and differently: a row is written once`);
  } finally {
    unlinkSync(tmp);
  }
}

export interface ArenaMatches {
  /** Oldest first. */
  matches: ArenaMatch[];
  /** Files that do not read, each with why; never dropped in silence. */
  refused: { file: string; reason: string }[];
}

/** Every match row in a runs directory. */
export function readArenaMatches(runsDir: string): ArenaMatches {
  const out: ArenaMatches = { matches: [], refused: [] };
  let names: string[];
  try {
    names = readdirSync(runsDir);
  } catch {
    return out;
  }
  for (const file of names.sort()) {
    const id = FILE.exec(file)?.[1];
    if (id === undefined) continue;
    try {
      const parsed = arenaMatchSchema.safeParse(JSON.parse(readFileSync(join(runsDir, file), "utf8")));
      if (!parsed.success) out.refused.push({ file, reason: issues(parsed.error) });
      else if (parsed.data.id !== id) out.refused.push({ file, reason: `it holds match ${parsed.data.id}` });
      else out.matches.push(parsed.data);
    } catch (e) {
      out.refused.push({ file, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  out.matches.sort((x, y) => x.startedAt - y.startedAt || x.id.localeCompare(y.id));
  return out;
}
