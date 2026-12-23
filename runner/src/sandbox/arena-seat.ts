/**
 * One character of an arena match's side, as the harness drives it in and out
 * of a round: queued at the battlemaster, entered, and taken out again.
 *
 * It runs in the sandbox child on the seat's own client, so every step is a
 * call the model has too (`joinArena`, `acceptArena`, `leaveArena`, `moveTo`,
 * `attackStop`) through the same opcodes, and nothing here reaches past what a
 * client can do. Installed by the child extension (`child-extension.ts`) only
 * on an arena run, whose host lays `ARENA_SEAT_FILE` beside this module; the
 * runner starts and polls the steps by rpc (`../arena-side.ts`).
 *
 * The model's program runs on the same client at the same time, so who wins is
 * settled here:
 *
 * - **The program is left alone while it is not in the way.** A leader within
 *   reach of the battlemaster queues where it stands, moving or casting, and a
 *   character is entered in the middle of either.
 * - **When it is in the way it waits, and is never refused.** While the leader
 *   is walked back, while the last of an invitation runs out on a character
 *   in combat, and while a side is taken out of a round that reached its cap,
 *   the program's actions on that character are held and sent once the step is
 *   over (`HOLD_MAX_MS` at most). A walk of the program's that the harness's
 *   replaced ends `superseded`, as one of its own would have.
 * - **A leader that cannot be walked back is left alone.** Farther off than one
 *   move reaches, on another map, or where the server finds no route, it is
 *   reported as stuck and the program goes on: every walk asked for ends the
 *   one the program has under way, refused or not.
 * - **What the harness's own steps are refused is not the program's.** None of
 *   it is tallied in the hints the model reads.
 * - **Queueing is the harness's.** `joinArena` answers that and sends nothing,
 *   and so does a `leaveArena` that would give up a place in the queue or an
 *   invitation, or the raw opcode behind either: one side queueing by itself
 *   would start a round early or lose one by accident. Leaving a round it is
 *   in stays the model's to do, and costs it what it costs any side.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { WrathClient } from "@wrathbench/sdk";

/** The file in the child's mirror that says this run is one side of an arena match. */
export const ARENA_SEAT_FILE = "arena-seat.json";

/** What a refused queueing call answers. Model-visible: one constant, so a change of wording is one edit. */
export const ARENA_QUEUE_REFUSAL = "the harness queues this run's rounds and enters its characters; nothing was sent.";

/** The longest one hold keeps the program's actions waiting. */
export const HOLD_MAX_MS = 45_000;
/** An invitation with this little left is taken by holding a program that is still fighting. */
const LAST_CALL_S = 30;
/** Inside the server's reach of a creature spoken to. */
const REACH_YARDS = 4;
const TICK_MS = 150;
/** Between two tries at a step the server or the client refused. */
const RETRY_MS = 1_500;
/** Farther than this in a straight line is no walk back: the module refuses a move past 250 yards, and the position it is measured from here can be a step old. */
export const WALK_BACK_YARDS = 240;
/** What a walk is refused with where asking again from the same place would be refused again. */
const NO_ROUTE: ReadonlySet<string> = new Set(["too_far", "no_mesh", "start_off_mesh", "target_off_mesh", "path_incomplete", "drop"]);
/** A character with no route back is asked for one again once it stands this far from where it was refused, or this much later. */
const NO_ROUTE_MOVED_YARDS = 5;
const NO_ROUTE_RETRY_MS = 15_000;

export type ArenaSeatTask = "enter" | "leave";

/** What the runner reads off a seat (`arena_state`). */
export interface ArenaSeatState {
  phase: "none" | "waiting" | "invited" | "preparing" | "in_progress" | "ended";
  map: { id: number; name?: string } | null;
  side: "gold" | "green" | null;
  /** Leads the group its side queues as. */
  leader: boolean;
  /** Yards to the battlemaster, or null where none has been seen on this map. */
  distance: number | null;
  inCombat: boolean;
  /** The step running, if any, and what last kept it from finishing. */
  task: ArenaSeatTask | null;
  stuck: string | null;
  /** The last end-of-round scoreboard as the wire carried it, with the map it was read on. */
  log: { ts: number; packet: unknown; map: { id: number; name?: string } | null } | null;
}

type Client = Pick<WrathClient, "state" | "events" | "joinArena" | "acceptArena" | "leaveArena" | "moveTo" | "stop" | "attackStop">;
type Request = (method: string, path: string, body: unknown, schema: unknown) => Promise<unknown>;

const QUEUE_OPCODES: ReadonlySet<string> = new Set(["CMSG_BATTLEMASTER_JOIN_ARENA", "CMSG_BATTLEMASTER_JOIN"]);

export class ArenaSeat {
  private task: ArenaSeatTask | null = null;
  private stuck: string | null = null;
  private log: ArenaSeatState["log"] = null;
  private map: ArenaSeatState["map"] = null;
  /** The battlemaster as last seen, for the walk back once he is out of view. */
  private master: { guid: string; map: number; x: number; y: number; z: number } | null = null;
  private hold: { until: Promise<void>; release: () => void } | null = null;
  private readonly ours = new AsyncLocalStorage<true>();
  /** Counts the steps started: one that is no longer the newest does nothing more. */
  private run = 0;
  /** The harness's own walk that may still be under way, one whose wait ran out included. */
  private walk: object | null = null;
  /** Where and when the walk back was last found to have no route, and why. */
  private noRoute: { x: number; y: number; at: number; why: string } | null = null;
  /** Where the character stood at the last look while it has no route: standing still, no walk of the program's is lost by asking. */
  private stood: { x: number; y: number } | null = null;

  constructor(
    private readonly client: Client,
    private readonly o: { size: number; sleep?: (ms: number) => Promise<void>; holdMaxMs?: number; now?: () => number } = { size: 3 },
  ) {
    this.guard();
    client.events.onAny((e) => {
      if (e.opcode !== "MSG_PVP_LOG_DATA" || (e.data as { ended?: unknown } | undefined)?.ended !== true) return;
      this.log = { ts: Date.now(), packet: e.data, map: this.map };
    });
  }

  private sleep(ms: number): Promise<void> {
    return this.o.sleep?.(ms) ?? new Promise((r) => setTimeout(r, ms));
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private phase(): ArenaSeatState["phase"] {
    return this.client.state.arena()?.phase ?? "none";
  }

  /** Read the seat, and remember the battlemaster and the arena's map while they are in view. */
  state(): ArenaSeatState {
    const s = this.client.state;
    const a = s.arena();
    const inside = a?.phase === "preparing" || a?.phase === "in_progress" || a?.phase === "ended";
    if (inside && a?.map !== undefined) this.map = { id: a.map.id, ...(a.map.name !== undefined ? { name: a.map.name } : {}) };
    const at = s.self.position?.value;
    const seen = inside ? undefined : s.units({ role: "battlemaster" })[0];
    if (seen?.x !== undefined && seen.y !== undefined && seen.z !== undefined && at?.map !== undefined) this.master = { guid: seen.guid, map: at.map, x: seen.x, y: seen.y, z: seen.z };
    const m = this.master;
    return {
      phase: a?.phase ?? "none",
      map: inside ? this.map : null,
      side: a?.side ?? null,
      leader: s.group()?.leader === true,
      distance: m === null || at === undefined || at.map !== m.map ? null : Math.hypot(at.x - m.x, at.y - m.y),
      inCombat: s.self.inCombat?.value === true,
      task: this.task,
      stuck: this.stuck,
      log: this.log,
    };
  }

  /** Start bringing the character into the round. A step already running is left to run; one the other way is replaced. */
  enter(): void {
    this.start("enter", (live) => this.enterOnce(live));
  }

  /** Start taking the character out: of the queue, an invitation, or the match. */
  leave(): void {
    this.start("leave", () => this.leaveOnce());
  }

  private start(task: ArenaSeatTask, step: (live: () => boolean) => Promise<"done" | string>): void {
    if (this.task === task) return;
    const run = ++this.run;
    const live = (): boolean => this.run === run;
    this.task = task;
    this.stuck = null;
    this.noRoute = this.stood = null;
    // On its way in it holds its program only for what it does itself.
    if (task === "enter") this.release();
    void this.ours.run(true, async () => {
      // The step before this one may still be walking the character: that walk ends with it.
      if (this.walk !== null) {
        this.walk = null;
        await this.client.stop().catch(() => {});
      }
      while (live()) {
        let r: string;
        try {
          r = await step(live);
        } catch (e) {
          r = e instanceof Error ? e.message : String(e);
        }
        if (!live()) return;
        if (r === "done") {
          this.task = null;
          this.stuck = null;
          this.release();
          return;
        }
        if (r !== "") {
          this.stuck = r;
          await this.sleep(RETRY_MS);
        } else await this.sleep(TICK_MS);
      }
    });
  }

  /** One look at a character on its way in: "done" once inside, "" to look again soon, else what is in the way. */
  private async enterOnce(live: () => boolean): Promise<"done" | string> {
    const s = this.state();
    if (s.phase === "preparing" || s.phase === "in_progress") return "done";
    if (s.phase === "ended") return this.said(await this.client.leaveArena());
    if (s.phase === "waiting") {
      this.release();
      return "";
    }
    if (s.phase === "invited") {
      if (s.inCombat) {
        const left = this.client.state.arena()?.inviteSecondsLeft ?? 0;
        if (left > LAST_CALL_S) return "";
        this.keep();
        await this.client.attackStop();
        return "in combat";
      }
      return this.said(await this.client.acceptArena());
    }
    // Not queued. Only the leader can queue the party; the others wait for it.
    if (!s.leader) return "";
    if (s.distance === null || this.master === null) return this.leaveBe("the battlemaster is not on this map");
    if (s.distance > WALK_BACK_YARDS) return this.leaveBe(`the battlemaster is ${Math.round(s.distance)} yards away, too far to walk back`);
    // Walked first when it is out of his reach: a join is refused for range.
    if (s.distance > REACH_YARDS) {
      const none = this.stillNoRoute();
      if (none !== null) return none;
      this.keep();
      const walk = (this.walk = {});
      const walked = await this.client.moveTo({ x: this.master.x, y: this.master.y, z: this.master.z }, { timeout: 20_000 });
      if (this.walk === walk) this.walk = null;
      // The round may have ended while it walked: queued now, it would be bound for no round.
      if (!live()) return "";
      if (!walked.ok) {
        const why = this.said(walked);
        const at = this.client.state.self.position?.value;
        if (!NO_ROUTE.has(walked.status) || at === undefined) return why;
        this.noRoute = { x: at.x, y: at.y, at: this.now(), why };
        this.stood = null;
        return this.leaveBe(why);
      }
    }
    return this.said(await this.client.joinArena(this.master.guid, { size: this.o.size as 3, group: true }));
  }

  /** Nothing to be done for this character from here: its program goes on, and the runner reads why. */
  private leaveBe(why: string): string {
    this.release();
    return why;
  }

  /** Why the walk back is not asked for again yet, or null when it may be: standing still, and somewhere else or some time later. */
  private stillNoRoute(): string | null {
    const no = this.noRoute;
    const at = this.client.state.self.position?.value;
    if (no === null || at === undefined) return null;
    const still = this.stood !== null && this.stood.x === at.x && this.stood.y === at.y;
    this.stood = { x: at.x, y: at.y };
    if (still && (Math.hypot(at.x - no.x, at.y - no.y) > NO_ROUTE_MOVED_YARDS || this.now() - no.at >= NO_ROUTE_RETRY_MS)) {
      this.noRoute = null;
      return null;
    }
    return no.why;
  }

  /** One look at a character on its way out, its program held so combat can end. */
  private async leaveOnce(): Promise<"done" | string> {
    const s = this.state();
    if (s.phase === "none") return "done";
    if (s.phase === "ended" || s.phase === "waiting" || s.phase === "invited") return this.said(await this.client.leaveArena());
    this.keep();
    if (s.inCombat) {
      await this.client.attackStop();
      await this.sleep(RETRY_MS / 3);
      return "";
    }
    return this.said(await this.client.leaveArena());
  }

  private said(r: { ok: boolean; status?: string; hint?: string }): string {
    return r.ok ? "" : `${r.status ?? "refused"}${r.hint !== undefined ? `: ${r.hint}` : ""}`;
  }

  // ------------------------------------------------------------ the program

  private keep(): void {
    if (this.hold !== null) return;
    let release!: () => void;
    const until = new Promise<void>((r) => (release = r));
    const mine = { until, release };
    this.hold = mine;
    // A hold always ends: a step that cannot finish must not stop the program for good.
    const t = setTimeout(() => release(), this.o.holdMaxMs ?? HOLD_MAX_MS);
    (t as { unref?: () => void }).unref?.();
    void until.then(() => clearTimeout(t));
  }

  private release(): void {
    this.hold?.release();
    this.hold = null;
  }

  /** Whether an action body gives up a place in the queue or an invitation: the port opcode's last byte is its answer. */
  private declines(body: { opcode?: unknown; payload?: unknown }): boolean {
    const phase = this.phase();
    return body.opcode === "CMSG_BATTLEFIELD_PORT" && (phase === "waiting" || phase === "invited") && typeof body.payload === "string" && body.payload.endsWith("00");
  }

  private guard(): void {
    const c = this.client as Client & { request: Request; tallyActionHint: (...a: unknown[]) => void };
    const put = (name: string, value: unknown): void => {
      Object.defineProperty(c, name, { value, writable: true, configurable: true, enumerable: false });
    };
    const request = c.request.bind(c);
    put("request", async (method: string, path: string, body: unknown, schema: unknown): Promise<unknown> => {
      if (path !== "/action" || this.ours.getStore() === true) return request(method, path, body, schema);
      const b = (body ?? {}) as { opcode?: unknown; payload?: unknown };
      if ((typeof b.opcode === "string" && QUEUE_OPCODES.has(b.opcode)) || this.declines(b)) throw new Error(`harness_queues: ${ARENA_QUEUE_REFUSAL}`);
      if (this.hold !== null) await this.hold.until;
      return request(method, path, body, schema);
    });
    // The SDK tallies each refusal for the model's next result, whoever made the call.
    const tally = c.tallyActionHint.bind(c);
    put("tallyActionHint", (...a: unknown[]) => (this.ours.getStore() === true ? undefined : tally(...a)));
    const refused = { ok: false, status: "harness_queues", hint: ARENA_QUEUE_REFUSAL } as const;
    const join = c.joinArena.bind(c);
    put("joinArena", async (...a: Parameters<Client["joinArena"]>) => (this.ours.getStore() === true ? join(...a) : refused));
    const leave = c.leaveArena.bind(c);
    put("leaveArena", async (...a: Parameters<Client["leaveArena"]>) => {
      const phase = this.phase();
      return this.ours.getStore() === true || (phase !== "waiting" && phase !== "invited") ? leave(...a) : refused;
    });
  }
}
