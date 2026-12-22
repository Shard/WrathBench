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

type Client = Pick<WrathClient, "state" | "events" | "joinArena" | "acceptArena" | "leaveArena" | "moveTo" | "attackStop">;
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

  constructor(
    private readonly client: Client,
    private readonly o: { size: number; sleep?: (ms: number) => Promise<void>; holdMaxMs?: number } = { size: 3 },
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
    this.start("enter", () => this.enterOnce());
  }

  /** Start taking the character out: of the queue, an invitation, or the match. */
  leave(): void {
    this.start("leave", () => this.leaveOnce());
  }

  private start(task: ArenaSeatTask, step: () => Promise<"done" | string>): void {
    if (this.task === task) return;
    this.task = task;
    this.stuck = null;
    void this.ours.run(true, async () => {
      while (this.task === task) {
        let r: string;
        try {
          r = await step();
        } catch (e) {
          r = e instanceof Error ? e.message : String(e);
        }
        if (this.task !== task) break;
        if (r === "done") {
          this.task = null;
          this.stuck = null;
          break;
        }
        if (r !== "") {
          this.stuck = r;
          await this.sleep(RETRY_MS);
        } else await this.sleep(TICK_MS);
      }
      // The step that replaced this one makes its own hold.
      if (this.task !== "leave" || task === "leave") this.release();
    });
  }

  /** One look at a character on its way in: "done" once inside, "" to look again soon, else what is in the way. */
  private async enterOnce(): Promise<"done" | string> {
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
    if (s.distance === null || this.master === null) return "the battlemaster is not on this map";
    // Walked first when it is out of his reach: a join refused for range would reach the model as a hint of its own.
    if (s.distance > REACH_YARDS) {
      this.keep();
      const walked = await this.client.moveTo({ x: this.master.x, y: this.master.y, z: this.master.z }, { timeout: 20_000 });
      if (!walked.ok) return this.said(walked);
    }
    return this.said(await this.client.joinArena(this.master.guid, { size: this.o.size as 3, group: true }));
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
    const c = this.client as Client & { request: Request };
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
