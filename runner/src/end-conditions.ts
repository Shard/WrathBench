/**
 * A campaign's end conditions: what, observed in the world, ends a run as a
 * measurement taken rather than a clock spent (docs/EPISODES.md, "Ends").
 *
 * Two kinds, one list:
 *
 *   { level: N }          the first server-observed level at or above N
 *                         (`level-target`). The older spelling is the
 *                         definition's `stopAtLevel`, which every definition
 *                         published before `end` carries and keeps.
 *   { kill: { entry } }   a kill of that creature template credited to this
 *                         character or to a member of its group
 *                         (`kill-target`; operator, 2026-10-21: deadmines@4
 *                         ends on Edwin VanCleef).
 *
 * The kill reading is the `kill` milestone the sandbox child latches off
 * `SMSG_PARTYKILLLOG` (the stack's party watcher, `wrath-mcp/mcp/src/record/party-watch.ts`): the server sends it to every
 * member of the tapping group, wherever each stands, naming the loot
 * recipient as the killer, or to the killer alone when it has no group. A
 * kill a client outside that group made is never sent to it, and a killer
 * guid that is neither this character nor one of its group's members is
 * not credited. Nothing here is told to the model.
 *
 * And five read off the session record's own rows, as the stack writes them
 * (`wrath-mcp/docs/SESSION-FORMAT.md`), never off the server's internals:
 *
 *   { quest: { id } }     a turn-in of that quest the server confirmed: an
 *                         events `quest` row (`quest-target`).
 *   { area: { id } }      the character entering that AreaTable id, a zone
 *                         or a subzone: an events `zone` or `area` row's `to`
 *                         (`area-target`). The run's very first zone and
 *                         area readings (no `from`) are where the character
 *                         stood when the record began, not an entry, and are
 *                         not read; a later reading with no `from`, a
 *                         restarted recorder's, is.
 *   { spell: { id } }     that spell appearing in the character's spellbook
 *                         after the run's first login list: an events
 *                         `spell` row, or a restarted recorder's
 *                         `spells_at_login` holding it (`spell-target`).
 *   { taxi: { area } }    a flight landing in that AreaTable id, zone or
 *                         subzone: a `taxi_landed` row's own ids, or the
 *                         first zone or area reading within
 *                         `TAXI_AREA_WINDOW_MS` after it (`taxi-target`).
 *   { reach: { map, x, y, radius } }
 *                         a trace position sample on that map within
 *                         `radius` yards of (x, y) on the plane
 *                         (`reach-target`).
 *
 * One reader folds those rows for both the live run (`RecordSignals`, the
 * watchdogs) and a record read after the fact (`endFromRecord`), so the two
 * cannot disagree.
 *
 * Import-light (zod only) so the viewer, the fleet and the party machine can
 * all read it.
 */

import { z } from "zod";

/** The smallest radius a reach end takes, in yards. */
export const REACH_MIN_RADIUS = 5;

const id = z.number().int().positive();

export const endConditionSchema = z.union([
  z.object({ level: z.number().int().min(2).max(80) }).strict(),
  z.object({ kill: z.object({ entry: id }).strict() }).strict(),
  z.object({ quest: z.object({ id }).strict() }).strict(),
  z.object({ area: z.object({ id }).strict() }).strict(),
  z.object({ spell: z.object({ id }).strict() }).strict(),
  z.object({ taxi: z.object({ area: id }).strict() }).strict(),
  z
    .object({
      reach: z
        .object({
          map: z.number().int().min(0),
          x: z.number().finite(),
          y: z.number().finite(),
          /** Yards, on the map's plane; at least five, a few strides, so a sample's spacing cannot step over it. */
          radius: z.number().finite().min(REACH_MIN_RADIUS).max(500),
        })
        .strict(),
    })
    .strict(),
]);
export type EndCondition = z.infer<typeof endConditionSchema>;

/**
 * The terminations that say a run reached its definition's end: a verdict
 * that counts, and the one a party's other members inherit when a member's
 * run ends on it (`infra/party-fate.ts`). `match-over` is no condition of a
 * definition's: an arena match's referee asks both sides' runs for it once
 * every round is ruled (`infra/arena-referee.ts`).
 */
export const END_REASONS = ["level-target", "kill-target", "quest-target", "area-target", "spell-target", "taxi-target", "reach-target", "match-over"] as const;
export type EndReason = (typeof END_REASONS)[number];

export function isEndReason(reason: string | null | undefined): reason is EndReason {
  return reason != null && (END_REASONS as readonly string[]).includes(reason);
}

/** A definition's ends as one list: `stopAtLevel` as a level end, then `end`. */
export function endConditionsOf(def: { stopAtLevel?: number | null; end?: readonly EndCondition[] | undefined }): EndCondition[] {
  return [...(def.stopAtLevel != null ? [{ level: def.stopAtLevel }] : []), ...(def.end ?? [])];
}

/** One end in words, by its ids: `level 3`, `a kill of entry 639`, `quest 7 turned in`, … */
export function endConditionText(e: EndCondition): string {
  if ("level" in e) return `level ${e.level}`;
  if ("kill" in e) return `a kill of entry ${e.kill.entry}`;
  if ("quest" in e) return `quest ${e.quest.id} turned in`;
  if ("area" in e) return `area ${e.area.id} entered`;
  if ("spell" in e) return `spell ${e.spell.id} learned`;
  if ("taxi" in e) return `a flight landed in area ${e.taxi.area}`;
  return `within ${e.reach.radius} yards of (${e.reach.x}, ${e.reach.y}) on map ${e.reach.map}`;
}

/** The lowest level end, or null: what "minutes to the stop" is measured to. */
export function levelTargetOf(ends: readonly EndCondition[]): number | null {
  const levels = ends.flatMap((e) => ("level" in e ? [e.level] : []));
  return levels.length === 0 ? null : Math.min(...levels);
}

/** The creature entries a kill end names. */
export function killEntriesOf(ends: readonly EndCondition[]): number[] {
  return ends.flatMap((e) => ("kill" in e ? [e.kill.entry] : []));
}

/**
 * The creature entry a 3.3.5a unit guid carries in bits 24..47 (high type
 * 0xF130 a creature, 0xF150 a vehicle) — the client's own reading of a guid,
 * for a kill whose victim this character's unit cache never held. Undefined
 * for any other guid.
 */
function creatureEntryOfGuid(guid: string): number | undefined {
  try {
    const g = BigInt(guid);
    const high = Number(g >> 48n);
    if (high !== 0xf130 && high !== 0xf150) return undefined;
    const entry = Number((g >> 24n) & 0xffffffn);
    return entry > 0 ? entry : undefined;
  } catch {
    return undefined;
  }
}

/** A kill as the end check reads it. */
export interface KillReading {
  killerGuid: string;
  victimGuid: string;
  entry?: number | undefined;
  /** The killer is this character. */
  self: boolean;
  /** The killer is this character or a member of its group when the kill was told; absent on a record from before the field. */
  member?: boolean | undefined;
}

/** The entry a kill names: its own, else its victim guid's. */
export function killEntry(k: Pick<KillReading, "entry" | "victimGuid">): number | undefined {
  return k.entry ?? creatureEntryOfGuid(k.victimGuid);
}

/** The kill end a credited kill meets, or null. */
export function killEndMet(ends: readonly EndCondition[], k: KillReading, members?: ReadonlySet<string>): { entry: number } | null {
  const credited = k.member ?? (k.self || (members?.has(k.killerGuid) ?? false));
  if (!credited) return null;
  const entry = killEntry(k);
  if (entry === undefined) return null;
  return killEntriesOf(ends).includes(entry) ? { entry } : null;
}

export function killEndDetail(k: { entry: number; killerGuid: string; self: boolean }): string {
  // A party member that is not one of the deployment's own sessions has no guid on the record.
  const who = k.self ? "this character" : k.killerGuid === "" ? "a party member" : `party member ${k.killerGuid}`;
  return `entry ${k.entry} killed (killer ${who})`;
}

// ------------------------------------------------------- the record's ends

/** How long after a landing a zone or area reading still says where the flight landed. */
export const TAXI_AREA_WINDOW_MS = 30_000;

/** A session-record row as the record ends read it: one kind of fact, with the row's own time. */
export type RecordEndSignal =
  | { kind: "quest"; id: number; ts: number }
  /** A zone or area reading (`level`); `first` is a recorder's first, with no `from`. */
  | { kind: "area"; level: "zone" | "area"; id: number; first: boolean; ts: number }
  | { kind: "spell"; id: number; ts: number }
  /** A recorder's login spellbook. */
  | { kind: "spells_at_login"; ids: number[]; ts: number }
  | { kind: "taxi"; ts: number }
  | { kind: "taxi_landed"; zone?: number | undefined; area?: number | undefined; ts: number }
  | { kind: "pos"; map: number; x: number; y: number; ts: number };

/** An end met, with the record's time of the row that met it. */
export interface EndMet {
  reason: EndReason;
  detail: string;
  observedTs?: number;
}

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * The record end signal a session-record row carries, or null: an events
 * `quest`, `zone`, `area`, `spell`, `spells_at_login`, `taxi` or `taxi_landed` row, or a trace
 * `key` or `pos` row with a position. Every other row, and every other
 * stream, carries none.
 */
export function recordEndSignal(stream: string, row: unknown): RecordEndSignal | null {
  if (typeof row !== "object" || row === null) return null;
  const r = row as Record<string, unknown>;
  const ts = num(r["ts"]) ? r["ts"] : 0;
  if (stream === "trace") {
    if ((r["kind"] === "pos" || r["kind"] === "key") && num(r["map"]) && num(r["x"]) && num(r["y"])) return { kind: "pos", map: r["map"], x: r["x"], y: r["y"], ts };
    return null;
  }
  if (stream !== "events") return null;
  switch (r["kind"]) {
    case "quest":
      return num(r["id"]) ? { kind: "quest", id: r["id"], ts } : null;
    case "spell":
      return num(r["id"]) ? { kind: "spell", id: r["id"], ts } : null;
    case "spells_at_login":
      return Array.isArray(r["ids"]) ? { kind: "spells_at_login", ids: (r["ids"] as unknown[]).filter(num), ts } : null;
    case "zone":
    case "area":
      return num(r["to"]) ? { kind: "area", level: r["kind"], id: r["to"], first: r["from"] === undefined, ts } : null;
    case "taxi":
      return { kind: "taxi", ts };
    case "taxi_landed":
      return { kind: "taxi_landed", ...(num(r["zone"]) ? { zone: r["zone"] } : {}), ...(num(r["area"]) ? { area: r["area"] } : {}), ts };
    default:
      return null;
  }
}

/** Whether a definition's ends name any the record's rows meet (`RecordEndReader`). */
export function hasRecordEnds(ends: readonly EndCondition[]): boolean {
  return ends.some((e) => "quest" in e || "area" in e || "spell" in e || "taxi" in e || "reach" in e);
}

/**
 * The record ends of a definition, folded over the record's rows in order:
 * the first row that meets one is the run's end, and every row after it
 * changes nothing. The one reading of those rows, live and after the fact.
 */
export class RecordEndReader {
  private met: EndMet | null = null;
  private landedAt: number | null = null;

  constructor(private readonly ends: readonly EndCondition[]) {}

  /** The end met so far, or null. */
  get reached(): EndMet | null {
    return this.met;
  }

  /** Fold one signal; returns the end it met, or null (also once an end was met before it). */
  note(s: RecordEndSignal): EndMet | null {
    if (this.met !== null) return null;
    const met = this.meet(s);
    if (met !== null) this.met = { ...met, ...(s.ts > 0 ? { observedTs: s.ts } : {}) };
    return this.met;
  }

  /** Which of zone and area the run has had a reading of: only the run's very first of each is where it stood. */
  private readLevels = new Set<"zone" | "area">();
  /** The spellbook as the run's first login list gave it and every learn since; null before the first list. */
  private known: Set<number> | null = null;

  private meet(s: RecordEndSignal): Omit<EndMet, "observedTs"> | null {
    // What this row newly says: an area entered, spells learned.
    let entered: number | null = null;
    const learned: number[] = [];
    if (s.kind === "area") {
      // The run's very first zone (or area) reading is where the character
      // stood when the record began. A later one with no `from` is a
      // restarted recorder's, and the character may have entered meanwhile.
      const runFirst = s.first && !this.readLevels.has(s.level);
      this.readLevels.add(s.level);
      if (!runFirst) entered = s.id;
    } else if (s.kind === "spells_at_login") {
      // The first list is the baseline; a later one (a restarted recorder's)
      // holds what was learned while no recorder was watching.
      if (this.known === null) this.known = new Set(s.ids);
      else for (const id of s.ids) if (!this.known.has(id)) {
        this.known.add(id);
        learned.push(id);
      }
    } else if (s.kind === "spell") {
      this.known?.add(s.id);
      learned.push(s.id);
    }
    for (const e of this.ends) {
      if ("quest" in e && s.kind === "quest" && s.id === e.quest.id) return { reason: "quest-target", detail: `quest ${s.id} turned in` };
      if ("spell" in e && learned.includes(e.spell.id)) return { reason: "spell-target", detail: `spell ${e.spell.id} learned` };
      if ("area" in e && entered === e.area.id) return { reason: "area-target", detail: `area ${e.area.id} entered` };
      if ("taxi" in e) {
        if (s.kind === "taxi_landed" && (s.area === e.taxi.area || s.zone === e.taxi.area)) return { reason: "taxi-target", detail: `a flight landed in area ${e.taxi.area}` };
        if (s.kind === "area" && this.landedAt !== null && s.ts - this.landedAt <= TAXI_AREA_WINDOW_MS && s.id === e.taxi.area) {
          return { reason: "taxi-target", detail: `a flight landed in area ${e.taxi.area}` };
        }
      }
      if ("reach" in e && s.kind === "pos" && s.map === e.reach.map && Math.hypot(s.x - e.reach.x, s.y - e.reach.y) <= e.reach.radius) {
        return { reason: "reach-target", detail: `within ${e.reach.radius} yards of (${e.reach.x}, ${e.reach.y}) on map ${e.reach.map}` };
      }
    }
    if (s.kind === "taxi") this.landedAt = null;
    if (s.kind === "taxi_landed") this.landedAt = s.ts;
    return null;
  }
}

/**
 * A session record's rows after the fact, as the live run read them: the
 * record ends (`RecordEndReader`), and the level and kill ends off the same
 * record's `level` and `kill` rows (`endFromMilestones`). `rows` are in the
 * order they were written, each with its stream.
 */
export function endFromRecord(ends: readonly EndCondition[], rows: readonly { stream: string; row: unknown }[]): EndMet | null {
  const milestones: EndMilestone[] = [];
  for (const { stream, row } of rows) {
    const r = row as Record<string, unknown>;
    if (stream === "events" && r["kind"] === "level" && num(r["to"])) {
      milestones.push({ kind: "level", to: r["to"] });
      continue;
    }
    if (stream === "events" && r["kind"] === "kill" && typeof r["victimGuid"] === "string") {
      milestones.push({
        kind: "kill",
        killerGuid: typeof r["killerGuid"] === "string" ? r["killerGuid"] : "",
        victimGuid: r["victimGuid"],
        ...(num(r["entry"]) ? { entry: r["entry"] } : {}),
        self: r["self"] === true,
        member: r["member"] === true,
        ...(num(r["ts"]) ? { observedTs: r["ts"] } : {}),
      });
      continue;
    }
    const s = recordEndSignal(stream, row);
    if (s !== null) milestones.push({ kind: "record", signal: s });
  }
  return endFromMilestones(ends, milestones);
}

/** The milestone records the retro reading folds. */
export type EndMilestone =
  | { kind: "level"; to: number }
  | { kind: "group"; event: "joined" | "changed" | "left"; members: readonly string[] }
  | ({ kind: "kill"; observedTs?: number | undefined } & KillReading)
  /** A session-record row a record end reads (`recordEndSignal`). */
  | { kind: "record"; signal: RecordEndSignal }
  | { kind: string };

/**
 * Whether a run's recorded milestones meet its ends, and on which record:
 * the same reading the live watchdog makes, over a trajectory after the fact.
 * The group's members are folded from the `group` milestones before each
 * kill, for a kill record written before kills carried `member`.
 */
export function endFromMilestones(
  ends: readonly EndCondition[],
  milestones: readonly EndMilestone[],
): { reason: EndReason; detail: string; observedTs?: number } | null {
  const target = levelTargetOf(ends);
  const record = new RecordEndReader(ends);
  let members = new Set<string>();
  for (const m of milestones) {
    if (m.kind === "record" && "signal" in m) {
      const met = record.note(m.signal);
      if (met !== null) return met;
    } else if (m.kind === "level" && "to" in m) {
      if (target !== null && m.to >= target) return { reason: "level-target", detail: `level ${m.to} observed (target ${target})` };
    } else if (m.kind === "group" && "members" in m) {
      members = m.event === "left" ? new Set() : new Set(m.members);
    } else if (m.kind === "kill" && "killerGuid" in m) {
      const met = killEndMet(ends, m, members);
      if (met !== null) {
        return {
          reason: "kill-target",
          detail: killEndDetail({ entry: met.entry, killerGuid: m.killerGuid, self: m.self }),
          ...(m.observedTs !== undefined ? { observedTs: m.observedTs } : {}),
        };
      }
    }
  }
  return null;
}
