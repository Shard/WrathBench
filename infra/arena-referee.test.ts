/** The referee's match on a clock of the test's: two sides that behave as a script says, and what the rounds come to. */

import { describe, expect, test } from "bun:test";
import { ARENA_FORMAT } from "../runner/src/arena-episode";
import { arenaMatchSchema, readingOf, type ArenaMatchSide } from "../runner/src/arena-match";
import type { ArenaOrder, ArenaSideRound, ArenaSideState } from "../runner/src/arena-side";
import { PAUSE_REASONS, TERMINATION_REASONS } from "../runner/src/config";
import { match } from "../runner/test/fixtures/arena";
import { ABSENT_MS, ENTER_LEAD_MS, exitKindOf, EXITS, ORDER_LEAD_MS, referee, SECOND_SIDE_MS, type Refereed, type SideExit } from "./arena-referee";

const GUIDS = { a: ["11", "12", "13"], b: ["21", "22", "23"] };
const NAMES = { a: ["Am", "Ap", "Ar"], b: ["Bm", "Bp", "Br"] };

interface Script {
  firstSide?: ArenaMatchSide;
  /** Who wins each round and how long after the gates; null plays on past the cap. */
  rounds: ({ winner: ArenaMatchSide | null; afterMs: number } | null)[];
  /** A side that is not brought into a round, by round. */
  missing?: Partial<Record<number, ArenaMatchSide[]>>;
  /** Both queue and the server makes no match. */
  stuckQueue?: number;
  /** A run's way out, and when (ms from the start). */
  exits?: Partial<Record<ArenaMatchSide, SideExit & { at: number }>>;
  stopAt?: number;
  /** A side whose scoreboard is never read. */
  unread?: ArenaMatchSide[];
  /** From when a side's file stops being written. */
  staleFrom?: number;
}

async function play(s: Script): Promise<{ r: Refereed; orders: Record<ArenaMatchSide, ArenaOrder[]>; at: (seq: number) => number; ended: number }> {
  let now = 1_000_000;
  const t0 = now;
  const orders: Record<ArenaMatchSide, ArenaOrder[]> = { a: [], b: [] };
  const times = new Map<number, number>();
  const rounds: Record<ArenaMatchSide, ArenaSideRound[]> = { a: [], b: [] };
  const side = (x: ArenaMatchSide): ArenaSideState | null => {
    if (now < t0 + 30_000) return null;
    const o = orders[x].at(-1);
    const at = s.staleFrom !== undefined && now > t0 + s.staleFrom ? t0 + s.staleFrom : now;
    const members = (phase: ArenaSideState["members"][number]["phase"]) => NAMES[x].map((character) => ({ character, online: true, phase, stuck: null }));
    if (o === undefined || o.do === "leave") return { seq: o?.seq ?? 0, at, members: members("none"), rounds: rounds[x].filter(Boolean) };
    const since = now - times.get(o.seq)!;
    const missing = s.missing?.[o.round] ?? [];
    if (missing.includes(x)) return { seq: o.seq, at, members: members("none"), rounds: rounds[x].filter(Boolean) };
    if (s.stuckQueue === o.round) return { seq: o.seq, at, members: members("waiting"), rounds: rounds[x].filter(Boolean) };
    if (since < 5_000 || missing.length > 0) return { seq: o.seq, at, members: members("waiting"), rounds: rounds[x].filter(Boolean) };
    const mine = (rounds[x][o.round - 1] ??= { round: o.round, enteredAt: now, openedAt: null, endedAt: null, colour: null, map: null, reading: null });
    mine.colour = (x === "a") === (o.round % 2 === 1) ? "gold" : "green";
    mine.map = { id: 559 };
    if (since < 65_000) return { seq: o.seq, at, members: members("preparing"), rounds: rounds[x].filter(Boolean) };
    mine.openedAt ??= now;
    const plan = s.rounds[o.round - 1] ?? null;
    if (plan !== null && now - mine.openedAt >= plan.afterMs) {
      mine.endedAt ??= now;
      const colour = (y: ArenaMatchSide): 0 | 1 => ((y === "a") === (o.round % 2 === 1) ? 1 : 0);
      if (!(s.unread ?? []).includes(x)) {
        mine.reading ??= readingOf(
          { ended: true, winner: plan.winner === null ? 2 : colour(plan.winner), players: (["a", "b"] as const).flatMap((y) => GUIDS[y].map((guid) => ({ guid, arenaFaction: colour(y), killingBlows: 0, damage: 1, healing: 0 }))) },
          GUIDS[x],
          { id: 559 },
        );
      }
      return { seq: o.seq, at, members: members("ended"), rounds: rounds[x].filter(Boolean) };
    }
    return { seq: o.seq, at, members: members("in_progress"), rounds: rounds[x].filter(Boolean) };
  };
  const r = await referee({
    format: ARENA_FORMAT,
    firstSide: s.firstSide ?? "a",
    side,
    order: (x, o) => {
      orders[x].push(o);
      times.set(o.seq, now);
    },
    exited: (x) => {
      const e = s.exits?.[x];
      return e !== undefined && now >= t0 + e.at ? { kind: e.kind, detail: e.detail } : null;
    },
    stopping: () => s.stopAt !== undefined && now >= t0 + s.stopAt,
    progress: () => {},
    log: () => {},
    now: () => now,
    sleep: async (ms) => void (now += ms),
  });
  // Every outcome is a row that parses.
  const base = match("m", "v/p", "v/q");
  const sides = Object.fromEntries((["a", "b"] as const).map((x) => [x, { ...base.sides[x], roster: base.sides[x].roster.map((m, i) => ({ ...m, guid: GUIDS[x][i]! })) }])) as typeof base.sides;
  const parsed = arenaMatchSchema.safeParse({ ...base, sides, startedAt: 0, endedAt: now, rounds: r.rounds, void: r.void });
  expect(parsed.error?.issues ?? []).toEqual([]);
  return { r, orders, at: (seq) => times.get(seq)! - t0, ended: now - t0 };
}

const won = (winner: ArenaMatchSide, afterMs = 90_000) => ({ winner, afterMs });
const results = (r: Refereed) => r.rounds.map((x) => `${x.ruling?.reason ?? "none"}:${x.ruling?.result ?? "?"}`);

describe("a match", () => {
  test("the sides take turns at being sent in first, the other half a second after", async () => {
    for (const firstSide of ["a", "b"] as const) {
      const { orders, at } = await play({ rounds: [won("a"), won("a"), won("a")], firstSide });
      const other: ArenaMatchSide = firstSide === "a" ? "b" : "a";
      for (const [i, first] of ([firstSide, other, firstSide] as const).entries()) {
        const [mine, theirs] = [orders[first][i * 2]!, orders[first === "a" ? "b" : "a"][i * 2]!];
        expect([mine.do, mine.round]).toEqual(["enter", i + 1]);
        expect(mine.at - 1_000_000).toBe(at(mine.seq) + ORDER_LEAD_MS);
        expect(theirs.at - mine.at).toBe(SECOND_SIDE_MS);
      }
    }
  });

  test("three rounds on the server's word, each side told its own result", async () => {
    const { r, orders, at } = await play({ rounds: [won("a"), won("b"), { winner: null, afterMs: 60_000 }] });
    expect(r.void).toBeNull();
    expect(results(r)).toEqual(["server:a", "server:b", "server:draw"]);
    expect(orders.a.map((o) => o.do)).toEqual(["enter", "leave", "enter", "leave", "enter", "leave"]);
    expect(orders.a[0]!.notice).toBe("Arena round 1 of 3: your side is being taken into the arena, and the gates open about a minute after it enters.");
    expect(orders.a[1]!.notice).toBe("Arena round 1 of 3 is over: your side won. Round 2 starts in about two minutes.");
    expect(orders.b[1]!.notice).toBe("Arena round 1 of 3 is over: your side lost. Round 2 starts in about two minutes.");
    expect(orders.b[5]!.notice).toBe("Arena round 3 of 3 is over: your side drew.");
    // The gates open when the directive says: ten minutes after both runs are up, and two after a round is over.
    const gates = (n: number) => r.rounds[n]!.startedAt! - 1_000_000;
    expect(gates(0)).toBeGreaterThanOrEqual(630_000);
    expect(gates(0)).toBeLessThan(640_000);
    expect(gates(1) - at(2)).toBeLessThan(130_000);
    expect(gates(1) - at(2)).toBeGreaterThanOrEqual(120_000);
    expect(at(1)).toBe(630_000 - ENTER_LEAD_MS);
    expect(r.rounds[0]).toMatchObject({ map: { id: 559 }, start: { a: "gold", b: "green" }, agreement: "both" });
    expect(r.rounds[0]!.enteredAt!).toBeLessThan(r.rounds[0]!.startedAt!);
    expect(r.rounds[0]!.startedAt!).toBeLessThan(r.rounds[0]!.endedAt!);
  });

  test("a round past its cap is a draw and both are taken out", async () => {
    const { r, orders } = await play({ rounds: [null, won("a"), won("a")] });
    expect(results(r)).toEqual(["cap:draw", "server:a", "server:a"]);
    expect(r.rounds[0]!.endedAt! - r.rounds[0]!.startedAt!).toBeGreaterThanOrEqual(300_000);
    expect(orders.b[1]!.notice).toStartWith("Arena round 1 of 3 is over: your side drew.");
  });

  test("one side's scoreboard is enough, and none is a void", async () => {
    const one = await play({ rounds: [won("a"), won("a"), won("a")], unread: ["b"] });
    expect(one.r.void).toBeNull();
    expect(one.r.rounds.map((x) => x.agreement)).toEqual(["one", "one", "one"]);
  });
});

describe("who is answerable", () => {
  test("a side not brought in loses that round only; neither in is a draw", async () => {
    const { r } = await play({ rounds: [won("a"), won("a"), won("a")], missing: { 1: ["a"], 2: ["a", "b"] } });
    expect(r.void).toBeNull();
    expect(results(r)).toEqual(["absent:b", "absent:draw", "server:a"]);
  });

  test("both queued and no match made is the server's fault: void", async () => {
    const { r } = await play({ rounds: [won("a"), won("a"), won("a")], stuckQueue: 2 });
    expect(r.void).toMatchObject({ reason: "harness-fault", side: null });
    expect(results(r)).toEqual(["server:a", "none:?"]);
  });

  test("a side that stops loses the round and the rest, before the first or in the middle of one", async () => {
    const stop = (at: number) => ({ kind: "stopped" as const, detail: "side a's run ended: idle", at });
    expect(results((await play({ rounds: [won("a"), won("a"), won("a")], exits: { a: stop(60_000) } })).r)).toEqual(["model-stopped:b", "model-stopped:b", "model-stopped:b"]);
    const mid = await play({ rounds: [won("a"), won("a"), won("a")], exits: { a: stop(880_000) } });
    expect(mid.r.void).toBeNull();
    expect(results(mid.r)).toEqual(["server:a", "model-stopped:b", "model-stopped:b"]);
    const both = await play({ rounds: [won("a"), won("a"), won("a")], exits: { a: stop(60_000), b: stop(60_000) } });
    expect(results(both.r)).toEqual(["model-stopped:draw", "model-stopped:draw", "model-stopped:draw"]);
  });

  test("a refusal voids the match, whatever the other side did, and what was played stays on the row", async () => {
    const { r } = await play({ rounds: [won("a"), won("a"), won("a")], exits: { a: { kind: "stopped", detail: "idle", at: 880_000 }, b: { kind: "provider-refusal", detail: "side b's run ended: rate-limited", at: 880_000 } } });
    expect(r.void).toEqual({ reason: "provider-refusal", side: "b", detail: "side b's run ended: rate-limited" });
    expect(r.rounds[0]!.ruling?.result).toBe("a");
  });

  test("a stop of the supervisor's, or a run that carries out nothing, voids it", async () => {
    expect((await play({ rounds: [won("a"), won("a"), won("a")], stopAt: 900_000 })).r.void).toMatchObject({ reason: "harness-fault", side: null });
    expect((await play({ rounds: [won("a"), won("a"), won("a")], staleFrom: 700_000 })).r.void).toMatchObject({ reason: "harness-fault" });
  });

  test("once every round is ruled, nothing undoes it", async () => {
    const full = await play({ rounds: [won("a"), won("a"), won("a")] });
    const late = await play({ rounds: [won("a"), won("a"), won("a")], stopAt: full.ended });
    expect(late.r.void).toBeNull();
    expect(late.r.rounds).toHaveLength(3);
  });

  test("the no-show window outlasts an invitation and a second queueing", () => {
    expect(ABSENT_MS).toBeGreaterThan(ENTER_LEAD_MS * 2);
  });

  test("every reason a run ends or pauses on is placed, and one that is none is the harness's", () => {
    for (const r of [...TERMINATION_REASONS, ...PAUSE_REASONS]) expect(EXITS[r]).toBeDefined();
    expect(exitKindOf("launch-failed")).toBe("harness-fault");
    expect(exitKindOf("unknown")).toBe("harness-fault");
  });
});
