/**
 * The referee of one arena match: the clock both sides play by, and the word
 * on each round (docs/EPISODES.md, "Arena").
 *
 * It runs in the match's roster process beside the two runs and holds no game
 * session. It reads what each run says of its own characters and orders both
 * in and out of each round (`runner/src/arena-side.ts`), so neither model has
 * to queue and neither is ahead of the other. Everything it touches is a
 * dependency, so the whole match plays in a test on a clock of the test's.
 *
 * Who is answerable for what, in one place (`EXITS`, and the round below):
 *
 * - a side whose model stopped loses the round and every one after it;
 * - a side that cannot be brought in loses that round only (operator,
 *   2026-12-22), and is never void: its characters were its own to keep near;
 * - a provider's refusal, a harness fault, a stop of the supervisor's, or a
 *   round the server's word was needed for and nobody read, voids the match.
 */

import { type ArenaFormat, type ArenaMatch, type ArenaMatchSide, type ArenaResult, type ArenaRound, ARENA_SIDES, otherSide, roundOf, type RoundEnd } from "../runner/src/arena-match";
import type { ArenaOrder, ArenaSideRound, ArenaSideState } from "../runner/src/arena-side";
import { roundOverText, roundStartsText } from "../runner/src/arena-text";
import type { PauseReason, TerminationReason } from "../runner/src/config";

export type ExitKind = "stopped" | "provider-refusal" | "harness-fault";

/** What a side's run leaving the match says of it, for every reason a run can end or pause on: a new one does not compile until it is placed. */
export const EXITS: Readonly<Record<TerminationReason | PauseReason, ExitKind>> = {
  idle: "stopped",
  "no-xp": "stopped",
  "snippet-runaway": "stopped",
  "turn-limit": "stopped",
  "tool-call-limit": "stopped",
  "stub-complete": "stopped",
  "context-limit": "stopped",
  "adapter-error": "provider-refusal",
  "provider-policy": "provider-refusal",
  "quota-exhausted": "provider-refusal",
  "rate-limited": "provider-refusal",
  "provider-unresponsive": "provider-refusal",
  "auth-failed": "provider-refusal",
  "no-access": "provider-refusal",
  "subscription-budget": "provider-refusal",
  "episode-limit": "harness-fault",
  "level-target": "harness-fault",
  "kill-target": "harness-fault",
  "quest-target": "harness-fault",
  "area-target": "harness-fault",
  "spell-target": "harness-fault",
  "taxi-target": "harness-fault",
  "reach-target": "harness-fault",
  "match-over": "harness-fault",
  "harness-error": "harness-fault",
  "stale-character": "harness-fault",
  manual: "harness-fault",
  "attempt-failed": "harness-fault",
  stale: "harness-fault",
  "environment-defect": "harness-fault",
  "launch-failed": "harness-fault",
  "party-ended": "harness-fault",
  "operator-pause": "harness-fault",
  "infrastructure-failed": "harness-fault",
  "observation-stalled": "harness-fault",
  "party-paused": "harness-fault",
};

/** A run's way out by its reason's name; one that is no reason (it never came up, it left no verdict) is the harness's. */
export const exitKindOf = (reason: string): ExitKind => (EXITS as Readonly<Record<string, ExitKind>>)[reason] ?? "harness-fault";

export interface SideExit {
  kind: ExitKind;
  detail: string;
}

/** Tries at setting a round's arena before the match is void, and the wait between them: the break has the time. */
const ARENA_TRIES = 3;
const ARENA_RETRY_MS = 5_000;
export const REFEREE_TICK_MS = 500;
/** From an order written to the first side taking it up: past `ARENA_POLL_MS` and a slow tick. */
export const ORDER_LEAD_MS = 1_000;
/** The other side's order after it. The server makes the first side to queue gold, so this decides who is. */
export const SECOND_SIDE_MS = 500;
/** Both runs up and carrying out orders, or there is no match: an image pull and a boot, with room. */
export const READY_MS = 10 * 60_000;
/** How long before a round is due its sides are taken in: the queue, the invitation and the server's minute of preparation. */
export const ENTER_LEAD_MS = 65_000;
/** From that order to the gates, past which a side that is not in is absent. Past one whole invitation and a second queueing. */
export const ABSENT_MS = 4 * 60_000;
/** After the first side sees the gates open, how long the other has to. */
const OPEN_SKEW_MS = 5_000;
/** After one side's scoreboard, how long the other's is waited for. */
const READING_WAIT_MS = 10_000;
/** How long the way out of a round may take before the next one is held up by it. */
const OUT_MS = 90_000;
/** A side's file this old, its run still up, is a run that does nothing: it is written whatever the side's sandbox does (`ArenaSide.beat`). */
export const SIDE_STALE_MS = 60_000;

export interface RefereeDeps {
  format: ArenaFormat;
  /** Who is sent in first in round one; the sides take turns after it. */
  firstSide: ArenaMatchSide;
  /** The map of each round, in order (`drawArenas`). */
  arenas: readonly number[];
  /** Leave the match's world only this arena to put the next round on. */
  setArena(map: number): Promise<void>;
  side(s: ArenaMatchSide): ArenaSideState | null;
  order(s: ArenaMatchSide, o: ArenaOrder): void;
  /** How the side's run left, or null while it plays. */
  exited(s: ArenaMatchSide): SideExit | null;
  /** Something is being shut down under the match: the supervisor, its pod. */
  stopping(): boolean;
  /** After every round, with what stands. */
  progress(rounds: readonly ArenaRound[]): void;
  log(line: string): void;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface Refereed {
  rounds: ArenaRound[];
  void: ArenaMatch["void"];
}

/** The match cannot be decided. Thrown from any depth, caught once. */
class Void extends Error {
  constructor(
    readonly reason: Exclude<ExitKind, "stopped">,
    readonly side: ArenaMatchSide | null,
    detail: string,
  ) {
    super(detail);
  }
}
/** Who has stopped playing: ends the match, decided. */
class Stopped extends Error {
  constructor(readonly who: "a" | "b" | "both") {
    super(`${who} stopped`);
  }
}

const INSIDE: ReadonlySet<string> = new Set(["preparing", "in_progress", "ended"]);
const QUEUED: ReadonlySet<string> = new Set(["waiting", "invited", ...INSIDE]);

export async function referee(d: RefereeDeps): Promise<Refereed> {
  const rounds: ArenaRound[] = [];
  const f = d.format;
  let seq = 0;
  let current = 0;
  const orderBoth = (o: { do: ArenaOrder["do"]; round: number; notice: (s: ArenaMatchSide) => string | null }): void => {
    seq += 1;
    const at = d.now() + ORDER_LEAD_MS;
    const first = o.round % 2 === 1 ? d.firstSide : otherSide(d.firstSide);
    for (const s of ARENA_SIDES) d.order(s, { seq, at: s === first ? at : at + SECOND_SIDE_MS, do: o.do, round: o.round, notice: o.notice(s) });
  };
  const seen = (s: ArenaMatchSide, n: number): ArenaSideRound | null => d.side(s)?.rounds.find((r) => r.round === n) ?? null;

  /** What every wait looks at before anything else: a run that left, or that says nothing, and a stop. */
  const check = (): void => {
    if (d.stopping()) throw new Void("harness-fault", null, "the supervisor stopped during the match");
    const out = ARENA_SIDES.map((s) => [s, d.exited(s)] as const).filter((x): x is readonly [ArenaMatchSide, SideExit] => x[1] !== null);
    // A fault or a refusal beside a stop is still a fault: nobody loses rounds to it.
    for (const [s, e] of out) if (e.kind !== "stopped") throw new Void(e.kind, s, e.detail);
    if (out.length > 0) throw new Stopped(out.length === 2 ? "both" : out[0]![0]);
    for (const s of ARENA_SIDES) {
      const st = d.side(s);
      if (st !== null && d.now() - st.at > SIDE_STALE_MS) throw new Void("harness-fault", s, `side ${s}'s run has said nothing for ${Math.round((d.now() - st.at) / 1000)}s`);
    }
  };
  /** Until `done`, or the deadline: which of the two. */
  const until = async (deadline: number, done: () => boolean): Promise<boolean> => {
    for (;;) {
      if (done()) return true;
      check();
      if (d.now() >= deadline) return false;
      await d.sleep(REFEREE_TICK_MS);
    }
  };
  const readingsOf = (n: number): ArenaRound["readings"] => ({ a: seen("a", n)?.reading ?? null, b: seen("b", n)?.reading ?? null });
  const roundRow = (n: number, end: RoundEnd): ArenaRound => {
    const [a, b] = [seen("a", n), seen("b", n)];
    const entered = [a?.enteredAt, b?.enteredAt].filter((x): x is number => x != null);
    const opened = [a?.openedAt, b?.openedAt].filter((x): x is number => x != null);
    const ended = [a?.endedAt, b?.endedAt].filter((x): x is number => x != null);
    const colour = a?.colour ?? (b?.colour != null ? (b.colour === "gold" ? "green" : "gold") : null);
    const startedAt = opened.length > 0 ? Math.min(...opened) : null;
    const over = startedAt === null ? null : ended.length > 0 && end !== "cap" ? Math.min(...ended) : d.now();
    return roundOf(
      n,
      readingsOf(n),
      { enteredAt: entered.length > 0 ? Math.min(...entered) : null, startedAt, endedAt: over === null || startedAt === null ? over : Math.max(over, startedAt), map: a?.map ?? b?.map ?? null, start: colour === null ? null : { a: colour, b: colour === "gold" ? "green" : "gold" } },
      end,
    );
  };

  /** The round's arena, set once the last round is over and before anyone queues: the server picks as it pairs the two groups. */
  const setArena = async (n: number): Promise<void> => {
    const map = d.arenas[n - 1]!;
    for (let k = 1; ; k++) {
      try {
        await d.setArena(map);
        d.log(`round ${n}: on map ${map}`);
        return;
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        d.log(`round ${n}: map ${map} could not be set — ${why}`);
        check();
        if (k === ARENA_TRIES) throw new Void("harness-fault", null, `round ${n}'s arena could not be set: ${why}`);
        await d.sleep(ARENA_RETRY_MS);
      }
    }
  };

  /** One round, from the order to enter until both sides are told how it went; when it was over. */
  const play = async (n: number, due: number): Promise<number> => {
    await setArena(n);
    await until(due - ENTER_LEAD_MS, () => false);
    current = n;
    d.log(`round ${n}: both sides are taken in`);
    orderBoth({ do: "enter", round: n, notice: () => roundStartsText(n, f.rounds) });
    const ordered = d.now();
    const open = (s: ArenaMatchSide): boolean => seen(s, n)?.openedAt != null || seen(s, n)?.reading != null;
    const present = (s: ArenaMatchSide): boolean => open(s) || (d.side(s)?.members.some((m) => INSIDE.has(m.phase)) ?? false);
    let end: RoundEnd = null;
    if (await until(ordered + ABSENT_MS, () => open("a") || open("b"))) {
      await until(d.now() + OPEN_SKEW_MS, () => open("a") && open("b"));
      const gone = ARENA_SIDES.filter((s) => !present(s));
      // One side alone inside: the server gives it the round the moment the gates open.
      if (gone.length === 1) end = { absent: gone[0]! };
      else {
        const openedAt = Math.min(...ARENA_SIDES.flatMap((s) => seen(s, n)?.openedAt ?? []), d.now());
        const read = await until(openedAt + f.roundCapMs, () => ARENA_SIDES.some((s) => seen(s, n)?.reading != null));
        if (read) await until(d.now() + READING_WAIT_MS, () => ARENA_SIDES.every((s) => seen(s, n)?.reading != null));
        else end = "cap";
      }
    } else {
      const queued = ARENA_SIDES.filter((s) => d.side(s)?.members.some((m) => QUEUED.has(m.phase)));
      const why = ARENA_SIDES.map((s) => `${s}: ${d.side(s)?.members.map((m) => `${m.character} ${m.phase}${m.stuck !== null ? ` (${m.stuck})` : ""}`).join(", ") ?? "nothing said"}`).join("; ");
      d.log(`round ${n}: the gates never opened — ${why}`);
      if (queued.length === 2) throw new Void("harness-fault", null, `both sides queued for round ${n} and the server made no match of them (${why})`);
      end = { absent: queued.length === 0 ? "both" : otherSide(queued[0]!) };
    }
    const row = roundRow(n, end);
    const over = d.now();
    // Both sides were told each round is in a different arena: one anywhere else is not the match they were told of.
    if (row.map !== null && row.map.id !== d.arenas[n - 1]) throw new Void("harness-fault", null, `the server put round ${n} on map ${row.map.id}, not ${d.arenas[n - 1]}`);
    if (row.ruling === null) {
      rounds.push(row);
      throw new Void("harness-fault", null, `round ${n} has no ruling: its two readings are ${row.agreement}`);
    }
    rounds.push(row);
    d.progress(rounds);
    const result: ArenaResult = row.ruling.result;
    d.log(`round ${n}: ${result === "draw" ? "a draw" : `side ${result}'s`} (${row.ruling.reason}, readings ${row.agreement}${row.map !== null ? `, map ${row.map.id}` : ""})`);
    orderBoth({ do: "leave", round: n, notice: (s) => roundOverText(n, f.rounds, result === "draw" ? "drew" : result === s ? "won" : "lost") });
    if (n < f.rounds || end === "cap") await until(d.now() + OUT_MS, () => ARENA_SIDES.every((s) => d.side(s)?.seq === seq && d.side(s)!.members.every((m) => !INSIDE.has(m.phase))));
    return over;
  };

  const ready = await (async () => until(d.now() + READY_MS, () => ARENA_SIDES.every((s) => d.side(s) !== null)))().catch((e: unknown) => e as Error);
  try {
    if (ready instanceof Error) throw ready;
    if (!ready) throw new Void("harness-fault", null, "both runs were not up in time");
    let due = d.now() + f.prepMs;
    for (let n = 1; n <= f.rounds; n++) due = (await play(n, due)) + f.breakMs;
    return { rounds, void: null };
  } catch (e) {
    if (e instanceof Stopped) {
      // Every round is already ruled: a run that stops while it is taken out of the last one loses nothing.
      for (let n = rounds.length + 1; n <= f.rounds; n++) rounds.push(roundRow(n, { stopped: e.who }));
      d.log(`${e.who === "both" ? "both sides" : `side ${e.who}`} stopped: the rounds left are ruled`);
      d.progress(rounds);
      return { rounds, void: null };
    }
    if (!(e instanceof Void)) throw e;
    // All rounds ruled: nothing that happens on the way out can void them.
    if (rounds.length === f.rounds && rounds.every((r) => r.ruling !== null)) return { rounds, void: null };
    if (current > rounds.length) rounds.push(roundRow(current, null));
    d.log(`void (${e.reason}${e.side !== null ? `, side ${e.side}` : ""}): ${e.message}`);
    return { rounds, void: { reason: e.reason, side: e.side, detail: e.message } };
  }
}
