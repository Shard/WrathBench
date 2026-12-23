/**
 * One side of an arena match, inside its run: the referee's orders carried
 * out on the run's own characters, and what they saw handed back.
 *
 * The referee (`infra/arena-referee.ts`) runs in the match's roster process and
 * reaches a run only through its directory, as a party's end does
 * (`end-request.ts`): the module holds one session an account and this run has
 * them. Two files, each written whole:
 *
 *   arena-order.json  the referee's, one order at a time, numbered: `enter` a
 *                     round, or `leave` it, with the notice the model gets;
 *   arena-side.json   the run's: the last order it took up, where each
 *                     character is, and every round as this side saw it.
 *
 * The steps themselves are the seat's (`sandbox/arena-seat.ts`). Here is what a
 * seat cannot do: log in a character the model left out of the world, put a
 * step to a sandbox that restarted, and, where combat never lets a character
 * go at the cap, log it out and in, which is a player's own way out.
 *
 * Import-light (zod and node:fs) apart from the reading, so the referee can
 * share the shapes.
 */

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { arenaReadingSchema, readingOf, type ArenaColour, type ArenaReading } from "./arena-match";
import type { ArenaSeatState } from "./sandbox/arena-seat";

export const ARENA_ORDER_FILE = "arena-order.json";
export const ARENA_SIDE_FILE = "arena-side.json";

export const ARENA_POLL_MS = 500;
/** The file is written at least this often while the run is up, so its age says whether anything still carries orders out. */
export const ARENA_SIDE_BEAT_MS = 5_000;
/** Held out of combat this long and still inside: the character is logged out of the round. */
export const LEAVE_BY_LOGOUT_MS = 30_000;

const orderSchema = z
  .object({
    /** Grows by one an order; a run takes each up once. */
    seq: z.number().int().positive(),
    /** When this side takes it up. Past its poll, whose own offset would else make one side first in every round. */
    at: z.number().int().positive(),
    do: z.enum(["enter", "leave"]),
    round: z.number().int().positive(),
    /** What the model is told with it, or null for nothing. */
    notice: z.string().min(1).nullable(),
  })
  .strict();
export type ArenaOrder = z.infer<typeof orderSchema>;

const memberSchema = z
  .object({
    character: z.string().min(1),
    /** In the world on this run. */
    online: z.boolean(),
    phase: z.enum(["none", "waiting", "invited", "preparing", "in_progress", "ended"]),
    /** What last kept it from where the order wants it. */
    stuck: z.string().nullable(),
  })
  .strict();

const roundSchema = z
  .object({
    round: z.number().int().positive(),
    /** When this side's first character was inside, or null. */
    enteredAt: z.number().int().nullable(),
    /** When this side first saw the gates open, or null. */
    openedAt: z.number().int().nullable(),
    endedAt: z.number().int().nullable(),
    colour: z.enum(["gold", "green"]).nullable(),
    map: z.object({ id: z.number().int().nonnegative(), name: z.string().optional() }).strict().nullable(),
    reading: arenaReadingSchema.nullable(),
  })
  .strict();
export type ArenaSideRound = z.infer<typeof roundSchema>;

export const arenaSideSchema = z
  .object({
    /** The last order taken up, 0 before the first. */
    seq: z.number().int().nonnegative(),
    at: z.number().int().nonnegative(),
    members: z.array(memberSchema),
    rounds: z.array(roundSchema),
  })
  .strict();
export type ArenaSideState = z.infer<typeof arenaSideSchema>;

function writeWhole(path: string, body: unknown): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(body)}\n`);
  renameSync(tmp, path);
}

function read<T>(path: string, schema: z.ZodType<T>): T | null {
  try {
    const p = schema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return p.success ? p.data : null;
  } catch {
    return null;
  }
}

export const writeArenaOrder = (runDir: string, o: ArenaOrder): void => writeWhole(join(runDir, ARENA_ORDER_FILE), orderSchema.parse(o));
export const readArenaOrder = (runDir: string): ArenaOrder | null => read(join(runDir, ARENA_ORDER_FILE), orderSchema);
export const readArenaSide = (runDir: string): ArenaSideState | null => read(join(runDir, ARENA_SIDE_FILE), arenaSideSchema);

export interface ArenaSideDeps {
  runDir: string;
  /** The side's characters with their guids, in member order. */
  characters: readonly { character: string; guid: string | undefined }[];
  /** The roster's own word on who is in the world, and its login and logout (`CharacterRoster`). */
  online(character: string): boolean;
  login(character: string): Promise<{ ok: boolean; error?: string }>;
  logout(character: string): Promise<unknown>;
  seat(character: string): Promise<ArenaSeatState | null>;
  step(step: "enter" | "leave", character: string): Promise<void>;
  notice(text: string): void;
  log(line: string): void;
  now?: () => number;
}

const INSIDE: ReadonlySet<string> = new Set(["preparing", "in_progress", "ended"]);

/** Carries out the referee's orders until stopped. `tick` is the whole of it; `watchArena` only calls it. */
export class ArenaSide {
  private order: ArenaOrder | null = null;
  private tookAt = 0;
  private written = "";
  private last: Omit<ArenaSideState, "at"> | null = null;
  private writtenAt = 0;
  private readonly rounds = new Map<number, ArenaSideRound>();
  /** The characters that have been inside a round, by the round and the name. */
  private readonly inside = new Set<string>();

  constructor(private readonly d: ArenaSideDeps) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  async tick(): Promise<void> {
    const next = readArenaOrder(this.d.runDir);
    if (next !== null && next.seq > (this.order?.seq ?? 0)) {
      if (next.at > this.now()) await new Promise((r) => setTimeout(r, next.at - this.now()));
      this.order = next;
      this.tookAt = this.now();
      if (next.notice !== null) this.d.notice(next.notice);
      if (next.do === "enter") this.rounds.set(next.round, { round: next.round, enteredAt: null, openedAt: null, endedAt: null, colour: null, map: null, reading: null });
    }
    // Side by side: a login or an unanswering sandbox costs its own character, not the other two.
    this.write(await Promise.all(this.d.characters.map((c) => this.member(c.character))));
  }

  private async member(character: string): Promise<ArenaSideState["members"][number]> {
    const o = this.order;
    const out = (phase: ArenaSeatState["phase"], online: boolean, stuck: string | null) => ({ character, online, phase, stuck });
    if (!this.d.online(character)) {
      if (o?.do !== "enter") return out("none", false, null);
      const r = await this.d.login(character).catch((e: unknown) => ({ ok: false, error: String(e) }));
      return out("none", r.ok, r.ok ? null : `not logged in: ${r.error ?? "refused"}`);
    }
    let s: ArenaSeatState | null;
    try {
      s = await this.d.seat(character);
      if (s === null) return out("none", true, "the sandbox is not running");
      if (o !== null) {
        this.note(o, s);
        const been = `${o.round} ${character}`;
        if (o.do === "enter" && (s.phase === "preparing" || s.phase === "in_progress")) this.inside.add(been);
        // Once in, out is its own doing (a model's `leaveArena`): queued again it would be bound for a match that is not this one.
        const over = this.rounds.get(o.round)?.endedAt != null;
        const there = o.do === "enter" ? this.inside.has(been) || over : s.phase === "none";
        // A round that is over is over for a character that never got in: its way in, a walk perhaps, is stopped whatever its phase.
        const cut = s.task === "enter" && (o.do === "leave" || over);
        const want = cut ? "leave" : o.do;
        if ((cut || !there) && s.task !== want) await this.d.step(want, character);
        if (o.do === "leave" && s.phase === "in_progress" && this.now() - this.tookAt > LEAVE_BY_LOGOUT_MS) {
          this.d.log(`${character} is held in combat past the round's end: logged out of the arena and in again`);
          await this.d.logout(character);
          await this.d.login(character);
        }
      }
    } catch (e) {
      return out("none", true, e instanceof Error ? e.message : String(e));
    }
    return out(s.phase, true, s.stuck);
  }

  /** Fold one character's view into the round it is of. */
  private note(o: ArenaOrder, s: ArenaSeatState): void {
    const r = this.rounds.get(o.round);
    if (r === undefined) return;
    if (INSIDE.has(s.phase)) {
      r.enteredAt ??= this.now();
      r.map ??= s.map;
      r.colour ??= s.side as ArenaColour | null;
    }
    if (s.phase === "in_progress") r.openedAt ??= this.now();
    // A scoreboard from before the order that opened this round is an earlier round's.
    if (r.reading === null && s.log !== null && s.log.ts >= this.enteredAt(o)) {
      const own = this.d.characters.flatMap((c) => (c.guid !== undefined ? [c.guid] : []));
      const reading: ArenaReading | null = readingOf(s.log.packet, own, s.log.map ?? r.map);
      if (reading !== null) {
        r.reading = reading;
        r.endedAt = s.log.ts;
        r.map ??= reading.map;
        r.colour ??= reading.colour;
      }
    }
  }

  private readonly entered = new Map<number, number>();
  private enteredAt(o: ArenaOrder): number {
    let at = this.entered.get(o.round);
    if (at === undefined) this.entered.set(o.round, (at = this.tookAt));
    return at;
  }

  private write(members: ArenaSideState["members"]): void {
    const now = this.now();
    const body = { seq: this.order?.seq ?? 0, members, rounds: [...this.rounds.values()] };
    const text = JSON.stringify(body);
    if (text === this.written && now - this.writtenAt < ARENA_SIDE_BEAT_MS) return;
    writeWhole(join(this.d.runDir, ARENA_SIDE_FILE), { ...body, at: now } satisfies ArenaSideState);
    this.last = body;
    this.written = text;
    this.writtenAt = now;
  }

  /**
   * Say again what was last said, while a tick waits on the sandbox. A program
   * that blocks its sandbox is its side's own doing and may cost it the round;
   * silence would void the match for it.
   */
  beat(): void {
    const now = this.now();
    if (this.last === null || now - this.writtenAt < ARENA_SIDE_BEAT_MS) return;
    writeWhole(join(this.d.runDir, ARENA_SIDE_FILE), { ...this.last, at: now } satisfies ArenaSideState);
    this.writtenAt = now;
  }
}

/** Run a side's orders beside the episode. The returned stop waits for the tick in flight. */
export function watchArena(side: ArenaSide, log: (line: string) => void): () => Promise<void> {
  let stopped = false;
  const beat = setInterval(() => {
    try {
      side.beat();
    } catch (e) {
      log(`arena: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, ARENA_SIDE_BEAT_MS);
  const loop = (async () => {
    while (!stopped) {
      try {
        await side.tick();
      } catch (e) {
        log(`arena: ${e instanceof Error ? e.message : String(e)}`);
      }
      await new Promise((r) => setTimeout(r, ARENA_POLL_MS));
    }
  })();
  return () => {
    stopped = true;
    clearInterval(beat);
    return loop;
  };
}
