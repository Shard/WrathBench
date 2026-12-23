/**
 * One side of a match as its run drives it: the seat's steps over a client
 * that keeps the arena's rules, with a program acting on the same character,
 * and the side's file as the referee reads it.
 */

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ARENA_SIDE_BEAT_MS, ArenaSide, LEAVE_BY_LOGOUT_MS, readArenaSide, writeArenaOrder } from "../src/arena-side";
import { WrathClient } from "@wrathbench/sdk";
import { ARENA_QUEUE_REFUSAL, ArenaSeat, WALK_BACK_YARDS, type ArenaSeatState } from "../src/sandbox/arena-seat";
import { tempDirs } from "./fixtures/temp-dirs";

const tempDir = tempDirs();
const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 2000 && !done(); i++) await tick(1);
  expect(done()).toBe(true);
}

/** A client with the calls a seat makes, and `request` under all of them as the SDK has it. */
function fakeClient(o: { leader?: boolean; at?: number; inCombat?: boolean } = {}) {
  const sent: string[] = [];
  const w = {
    phase: "none" as ArenaSeatState["phase"],
    x: o.at ?? 0,
    inCombat: o.inCombat ?? false,
    inviteSecondsLeft: 80,
    masterInView: true,
    map: 1,
    /** What the module answers a walk with instead of walking it. */
    refuse: undefined as string | undefined,
    /** A walk that goes on until it is stopped. */
    endless: false,
  };
  const hints: string[] = [];
  let halt: (() => void) | undefined;
  let onAny: ((e: unknown) => void) | undefined;
  const client = {
    state: {
      self: {
        get position() {
          return { value: { map: w.map, x: w.x, y: 0, z: 0 } };
        },
        get inCombat() {
          return { value: w.inCombat };
        },
      },
      group: () => ({ leader: o.leader ?? true }),
      units: () => (w.masterInView ? [{ guid: "m", x: 0, y: 0, z: 0 }] : []),
      arena: () => (w.phase === "none" ? undefined : { phase: w.phase, inviteSecondsLeft: w.inviteSecondsLeft, side: "gold", map: { id: 559, name: "Nagrand Arena" } }),
    },
    events: { onAny: (f: (e: unknown) => void) => void (onAny = f) },
    request: async (_m: string, _p: string, body: { opcode?: string; kind?: string }) => {
      sent.push(body.opcode ?? body.kind ?? "?");
      return { ok: true };
    },
    act: (body: { opcode?: string; kind?: string; payload?: string }) => (client.request as (...a: unknown[]) => Promise<unknown>)("POST", "/action", body, null),
    joinArena: async (_guid: string, opts: { size: number; group?: boolean }) => {
      await client.act({ kind: `join${opts.size}${opts.group === true ? "group" : "alone"}` });
      w.phase = "waiting";
      return { ok: true, status: "queued" };
    },
    acceptArena: async () => {
      if (w.inCombat) return { ok: false, status: "in_combat" };
      await client.act({ kind: "accept" });
      w.phase = "preparing";
      return { ok: true };
    },
    leaveArena: async () => {
      if (w.phase === "in_progress" && w.inCombat) return { ok: false, status: "in_combat" };
      await client.act({ kind: "leave" });
      w.phase = "none";
      return { ok: true };
    },
    tallyActionHint: (_origin: unknown, action: string, status: string) => void hints.push(`${action}:${status}`),
    stop: async () => {
      await client.act({ kind: "stop" });
      halt?.();
      return { ok: true };
    },
    moveTo: async (to: { x: number }) => {
      await client.act({ kind: "move" });
      const no = Math.abs(to.x - w.x) > 250 ? "too_far" : w.refuse;
      if (no !== undefined) {
        client.tallyActionHint(undefined, "moveTo", no);
        return { ok: false, status: no };
      }
      if (w.endless) {
        await new Promise<void>((r) => (halt = r));
        return { ok: false, status: "stopped" };
      }
      w.x = to.x;
      return { ok: true };
    },
    attackStop: async () => void (await client.act({ kind: "attackStop" })),
  };
  return { w, sent, hints, client, emit: (e: unknown) => onAny?.(e) };
}
const seatOf = (f: ReturnType<typeof fakeClient>, holdMaxMs?: number, now?: () => number) => new ArenaSeat(f.client as never, { size: 3, sleep: () => tick(1), ...(now !== undefined ? { now } : {}), ...(holdMaxMs !== undefined ? { holdMaxMs } : {}) });

describe("a seat on its way in", () => {
  test("a leader in reach queues the group where it stands, and accepts; the program is never held", async () => {
    const f = fakeClient({ at: 2 });
    const seat = seatOf(f);
    seat.enter();
    await until(() => f.w.phase === "waiting");
    await f.client.act({ kind: "cast" });
    f.w.phase = "invited";
    await until(() => seat.state().task === null);
    expect(f.sent).toEqual(["join3group", "cast", "accept"]);
  });

  test("a leader the program walked away is walked back, with the program's own actions sent after", async () => {
    const f = fakeClient({ at: 200 });
    const seat = seatOf(f);
    seat.state();
    f.w.masterInView = false; // out of view: walked to where he was last seen
    seat.enter();
    const mine = f.client.act({ kind: "program-move" });
    await mine;
    expect(f.sent.slice(0, 2)).toEqual(["move", "join3group"]);
    expect(f.sent).toContain("program-move");
  });

  test("a member never queues itself: it waits for the leader's invitation", async () => {
    const f = fakeClient({ leader: false, at: 2 });
    const seat = seatOf(f);
    seat.enter();
    await tick(20);
    expect(f.sent).toEqual([]);
    f.w.phase = "invited";
    await until(() => f.w.phase === "preparing");
  });

  test("in combat it waits, and only the last of the invitation holds the program", async () => {
    const f = fakeClient({ at: 2, inCombat: true });
    const seat = seatOf(f);
    f.w.phase = "invited";
    seat.enter();
    await tick(10);
    await f.client.act({ kind: "cast" });
    expect(f.sent).toEqual(["cast"]);
    f.w.inviteSecondsLeft = 20;
    await until(() => f.sent.includes("attackStop"));
    let cast = false;
    void f.client.act({ kind: "cast2" }).then(() => (cast = true));
    await tick(10);
    expect(cast).toBe(false);
    f.w.inCombat = false;
    await until(() => cast);
    expect(f.sent.indexOf("accept")).toBeLessThan(f.sent.indexOf("cast2"));
  });

  test("a hold ends by itself: a step that cannot finish never stops the program for good", async () => {
    const f = fakeClient({ at: 2, inCombat: true });
    const seat = seatOf(f, 30);
    f.w.phase = "in_progress";
    seat.leave();
    await until(() => f.sent.includes("attackStop"));
    await f.client.act({ kind: "program" });
    expect(f.sent).toContain("program");
  });
});

describe("a leader that cannot be walked back", () => {
  test("too far, or on another map: no walk is sent, it is said to be stuck, and its program is not held", async () => {
    for (const away of [{ x: 3500, map: 1 }, { x: WALK_BACK_YARDS + 1, map: 1 }, { x: 5, map: 0 }]) {
      const f = fakeClient({ at: 2 });
      const seat = seatOf(f);
      seat.state();
      Object.assign(f.w, away, { masterInView: false });
      seat.enter();
      await tick(20);
      await f.client.act({ kind: "program-move" });
      expect(f.sent).toEqual(["program-move"]);
      expect(f.hints).toEqual([]);
      expect(seat.state()).toMatchObject({ task: "enter", stuck: expect.stringContaining("the battlemaster is") });
      // Back near him by its own doing, it is queued.
      Object.assign(f.w, { x: 2, map: 1 });
      await until(() => f.w.phase === "waiting");
    }
  });

  test("no route: asked once, then the program walks undisturbed, and it is asked again when the character stands elsewhere", async () => {
    const f = fakeClient({ at: 100 });
    f.w.refuse = "path_incomplete";
    const seat = seatOf(f, undefined, () => 0);
    seat.enter();
    await until(() => seat.state().stuck !== null);
    await f.client.act({ kind: "program-move" });
    // Walking, a yard or more every look: never asked over.
    for (let i = 0; i < 30; i++) {
      f.w.x += 1;
      await tick(1);
    }
    f.w.x = 60;
    f.w.refuse = undefined;
    await until(() => f.w.phase === "waiting");
    expect(f.sent.filter((x) => x === "move").length).toBeLessThanOrEqual(3);
    expect(f.sent.slice(0, 2)).toEqual(["move", "program-move"]);
  });

  test("no route from where it stands: asked again after a while, in case it was the moment's", async () => {
    let now = 0;
    const f = fakeClient({ at: 100 });
    f.w.refuse = "start_off_mesh";
    const seat = seatOf(f, undefined, () => now);
    seat.enter();
    await until(() => seat.state().stuck !== null);
    await tick(20);
    expect(f.sent).toEqual(["move"]);
    f.w.refuse = undefined;
    now = 15_000;
    await until(() => f.w.phase === "waiting");
  });
});

describe("a step that is over", () => {
  test("a leave stops the walk back under way, for a character in no queue too, and nothing is queued after", async () => {
    const f = fakeClient({ at: 200 });
    f.w.endless = true;
    const seat = seatOf(f);
    seat.enter();
    await until(() => f.sent.includes("move"));
    await tick(2);
    seat.leave();
    await until(() => seat.state().task === null);
    await f.client.act({ kind: "program" });
    await tick(20);
    expect(f.sent).toEqual(["move", "stop", "program"]);
  });

  test("a walk whose wait ran out is still walking, and is stopped too", async () => {
    const f = fakeClient({ at: 200 });
    f.client.moveTo = async () => {
      await f.client.act({ kind: "move" });
      throw new Error("timed out");
    };
    const seat = new ArenaSeat(f.client as never, { size: 3, sleep: () => tick(30) });
    seat.enter();
    await until(() => seat.state().stuck === "timed out");
    seat.leave();
    await until(() => seat.state().task === null);
    expect(f.sent).toEqual(["move", "stop"]);
  });

  test("a round ordered right after one leaves a single step running", async () => {
    const f = fakeClient({ at: 200 });
    f.w.endless = true;
    const seat = seatOf(f);
    seat.enter();
    await until(() => f.sent.includes("move"));
    await tick(2);
    f.w.endless = false;
    seat.leave();
    seat.enter();
    await until(() => f.w.phase === "waiting");
    await tick(10);
    expect(f.sent.filter((x) => x === "join3group")).toHaveLength(1);
  });
});

describe("what the harness's step is refused", () => {
  test("is no hint of the model's, and the program's own refusals still are", async () => {
    const f = fakeClient({ at: 100 });
    f.w.refuse = "path_incomplete";
    const seat = seatOf(f);
    seat.enter();
    await until(() => seat.state().stuck !== null);
    expect(f.hints).toEqual([]);
    await f.client.moveTo({ x: 0 });
    expect(f.hints).toEqual(["moveTo:path_incomplete"]);
  });

  test("the SDK's client: its tally is the one the seat leaves its own steps out of", async () => {
    const client = new WrathClient({ baseUrl: "http://127.0.0.1:1", token: "t", subscribeEvents: false });
    const seat = new ArenaSeat(client, { size: 3 });
    const refused = () => client.moveTo("nobody by this name");
    await (seat as unknown as { ours: { run: (v: true, f: () => Promise<unknown>) => Promise<unknown> } }).ours.run(true, refused);
    expect(client.drainActionHints()).toEqual([]);
    await refused();
    expect(client.drainActionHints()).toMatchObject([{ action: "moveTo", status: "unknown_target" }]);
  });
});

describe("the program's own arena calls", () => {
  test("queueing and giving up a place or an invitation answer the approved text and send nothing", async () => {
    const f = fakeClient({ at: 2 });
    seatOf(f);
    const refused = { ok: false, status: "harness_queues", hint: "the harness queues this run's rounds and enters its characters; nothing was sent." };
    expect(ARENA_QUEUE_REFUSAL).toBe(refused.hint);
    expect((await f.client.joinArena("m", { size: 3 })) as unknown).toEqual(refused);
    for (const phase of ["waiting", "invited"] as const) {
      f.w.phase = phase;
      expect((await f.client.leaveArena()) as unknown).toEqual(refused);
      expect(f.client.act({ opcode: "CMSG_BATTLEFIELD_PORT", payload: "0100" })).rejects.toThrow("harness_queues");
    }
    expect(f.client.act({ opcode: "CMSG_BATTLEMASTER_JOIN_ARENA", payload: "" })).rejects.toThrow(ARENA_QUEUE_REFUSAL);
    expect(f.sent).toEqual([]);
  });

  test("accepting is allowed, and so is leaving the round it is in: that is its own loss", async () => {
    const f = fakeClient({ at: 2 });
    seatOf(f);
    f.w.phase = "invited";
    expect((await f.client.acceptArena()).ok).toBe(true);
    f.w.phase = "in_progress";
    expect((await f.client.leaveArena()).ok).toBe(true);
    expect(f.sent).toEqual(["accept", "leave"]);
  });
});

describe("a side's orders", () => {
  function side(o: { offline?: string[] } = {}) {
    const runDir = tempDir("wb-arena-side-");
    let now = 1000;
    const said: string[] = [];
    const online = new Set(["M", "P", "R"].filter((c) => !(o.offline ?? []).includes(c)));
    const seats = new Map(["M", "P", "R"].map((c) => [c, { phase: "none", map: null, side: null, leader: c === "M", distance: 1, inCombat: false, task: null, stuck: null, log: null } as ArenaSeatState]));
    let held: Promise<void> | undefined;
    let free = (): void => {};
    const s = new ArenaSide({
      runDir,
      characters: [{ character: "M", guid: "11" }, { character: "P", guid: "12" }, { character: "R", guid: "13" }],
      online: (c) => online.has(c),
      login: async (c) => (said.push(`login ${c}`), online.add(c), { ok: true }),
      logout: async (c) => void (said.push(`logout ${c}`), online.delete(c)),
      seat: async (c) => {
        await held;
        return { ...seats.get(c)! };
      },
      step: async (step, c) => void said.push(`${step} ${c}`),
      notice: (t) => void said.push(`notice ${t}`),
      log: () => {},
      now: () => now,
    });
    return { s, runDir, said, set: (p: Partial<ArenaSeatState>) => seats.forEach((v, k) => seats.set(k, { ...v, ...p })), pass: (ms: number) => void (now += ms), hang: (on: boolean) => { if (on) held = new Promise((r) => (free = r)); else { free(); held = undefined; } }, read: () => readArenaSide(runDir)! };
  }

  test("an order is taken once, its notice said once, and a character left offline is logged in", async () => {
    const t = side({ offline: ["R"] });
    await t.s.tick();
    expect(t.read()).toMatchObject({ seq: 0, members: [{ character: "M", online: true }, {}, { character: "R", online: false }] });
    writeArenaOrder(t.runDir, { seq: 1, at: 1, do: "enter", round: 1, notice: "round 1" });
    await t.s.tick();
    t.set({ task: "enter" });
    await t.s.tick();
    expect(t.said.filter((x) => x.startsWith("notice"))).toEqual(["notice round 1"]);
    expect(t.said).toContain("login R");
    expect(t.said.filter((x) => x === "enter M")).toHaveLength(1);
    // A sandbox that restarted lost the step: it is put again.
    t.set({ task: null });
    await t.s.tick();
    expect(t.said.filter((x) => x === "enter M")).toHaveLength(2);
  });

  test("an order is taken up when it says, not when it is found", async () => {
    const t = side();
    writeArenaOrder(t.runDir, { seq: 1, at: 1030, do: "enter", round: 1, notice: "round 1" });
    const taken = t.s.tick();
    await tick(5);
    expect(t.said).toEqual([]);
    await taken;
    expect(t.said).toEqual(["notice round 1", "enter M", "enter P", "enter R"]);
  });

  test("a round is written as this side saw it, and an earlier round's scoreboard is not taken for it", async () => {
    const t = side();
    const board = (ts: number, winner: 0 | 1): ArenaSeatState["log"] => ({ ts, map: { id: 572 }, packet: { ended: true, winner, players: ["11", "21"].map((guid, i) => ({ guid, arenaFaction: i === 0 ? 1 : 0, killingBlows: 0, damage: 1, healing: 0 })) } });
    writeArenaOrder(t.runDir, { seq: 1, at: 1, do: "enter", round: 1, notice: null });
    await t.s.tick();
    t.pass(5000);
    t.set({ phase: "preparing", map: { id: 572 }, side: "gold" });
    await t.s.tick();
    t.pass(60_000);
    t.set({ phase: "in_progress" });
    await t.s.tick();
    t.pass(30_000);
    t.set({ phase: "ended", log: board(96_000, 1) });
    await t.s.tick();
    expect(t.read().rounds[0]).toMatchObject({ round: 1, enteredAt: 6000, openedAt: 66_000, endedAt: 96_000, colour: "gold", map: { id: 572 }, reading: { winner: "gold" } });
    t.pass(10_000);
    writeArenaOrder(t.runDir, { seq: 2, at: 1, do: "leave", round: 1, notice: null });
    await t.s.tick();
    expect(t.said).toContain("leave M");
    t.pass(60_000);
    t.set({ phase: "none" });
    writeArenaOrder(t.runDir, { seq: 3, at: 1, do: "enter", round: 2, notice: null });
    await t.s.tick();
    expect(t.read().rounds[1]).toMatchObject({ round: 2, reading: null, openedAt: null });
    expect(join(t.runDir, "arena-side.json")).toBeTruthy();
  });

  test("a character that walked out of the running round is not queued again; the next round takes it in", async () => {
    const t = side();
    writeArenaOrder(t.runDir, { seq: 1, at: 1, do: "enter", round: 1, notice: null });
    t.set({ phase: "in_progress", map: { id: 572 }, side: "gold" });
    await t.s.tick();
    t.set({ phase: "none" });
    await t.s.tick();
    expect(t.said).toEqual([]);
    writeArenaOrder(t.runDir, { seq: 2, at: 1, do: "enter", round: 2, notice: null });
    await t.s.tick();
    expect(t.said).toEqual(["enter M", "enter P", "enter R"]);
  });

  test("a finished round stops a way in that never got there, whatever its phase", async () => {
    const t = side();
    writeArenaOrder(t.runDir, { seq: 1, at: 1, do: "enter", round: 1, notice: null });
    await t.s.tick();
    t.set({ task: "enter" });
    t.said.length = 0;
    writeArenaOrder(t.runDir, { seq: 2, at: 1, do: "leave", round: 1, notice: null });
    await t.s.tick();
    expect(t.said).toEqual(["leave M", "leave P", "leave R"]);
    t.set({ task: null });
    await t.s.tick();
    expect(t.said).toHaveLength(3);
  });

  test("so does the round's own scoreboard, before the order to leave", async () => {
    const t = side();
    writeArenaOrder(t.runDir, { seq: 1, at: 1, do: "enter", round: 1, notice: null });
    await t.s.tick();
    t.said.length = 0;
    t.set({ task: "enter", log: { ts: 2000, map: { id: 572 }, packet: { ended: true, winner: 1, players: ["11", "21"].map((guid, i) => ({ guid, arenaFaction: i === 0 ? 1 : 0, killingBlows: 0, damage: 1, healing: 0 })) } } });
    await t.s.tick();
    expect(t.said).toEqual(["leave M", "leave P", "leave R"]);
  });

  test("a sandbox that does not answer leaves the side saying it lives, with what it last saw", async () => {
    const t = side();
    await t.s.tick();
    t.hang(true);
    const waiting = t.s.tick();
    t.pass(ARENA_SIDE_BEAT_MS);
    t.s.beat();
    expect(t.read()).toMatchObject({ at: 1000 + ARENA_SIDE_BEAT_MS, members: [{ character: "M", online: true }, {}, {}] });
    t.hang(false);
    await waiting;
  });

  test("a character combat never lets go of is logged out of a capped round and in again", async () => {
    const t = side();
    writeArenaOrder(t.runDir, { seq: 1, at: 1, do: "leave", round: 1, notice: null });
    t.set({ phase: "in_progress", inCombat: true, task: "leave" });
    await t.s.tick();
    expect(t.said.some((x) => x.startsWith("logout"))).toBe(false);
    t.pass(LEAVE_BY_LOGOUT_MS + 1);
    await t.s.tick();
    expect(t.said).toEqual(expect.arrayContaining(["logout M", "login M"]));
  });
});
