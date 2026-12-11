/**
 * Watchdogs: the named ways a run ends without the model choosing to stop.
 * Thresholds live in config.ts (one place); the semantics live here:
 *
 *   idle            no successful model response for idleMs. Guards against a
 *                   dead adapter or a model that stops producing output.
 *                   Also a model that has stopped acting (operator,
 *                   2026-11-18): on the program loop, consecutive wakes
 *                   answered without acting, as many as fit the idle window
 *                   at the wake cap (`ceil(idleMs / WAKE_CAP_MS)`, four at
 *                   twenty minutes), with no act for idleMs of wall clock,
 *                   sleep included. A reply resets the first clock, so a
 *                   model that answers every wake in a few words and never
 *                   acts would otherwise hold its world to the episode limit.
 *                   Any tool call is acting, `yield` included: a model that
 *                   yields while its routine plays has acted. So is a rise
 *                   in (level, xp) since the previous sleep (operator,
 *                   2026-11-20): a driver without `yield` sleeps only by
 *                   replying, and a model whose routine is still gaining has
 *                   not given up. A quest turn-in is not read on its own; below
 *                   the level cap it pays xp, which is.
 *   no-xp           no increase in (level, xp) for noXpMs, measured from the
 *                   first observed progress value — a session that never forms
 *                   is `idle`'s problem, not this one's.
 *   episode-limit   wall clock since episode start exceeds episodeMs.
 *   level-target    a probe campaign's stopping rule: the first observed level
 *                   at or above the definition's `stopAtLevel`. Not a failure:
 *                   the measurement the campaign was commissioned for has been
 *                   taken, and the rest of the clock would buy nothing.
 *   quest-target, area-target, spell-target, taxi-target, reach-target
 *                   a probe campaign's record ends: read off the session
 *                   record's own rows as the stack writes them
 *                   (`end-conditions.ts`, `noteRecordEnd`). Not failures.
 *   kill-target     a probe campaign's kill end: a kill of the creature the
 *                   definition's `end` names, credited to this character or a
 *                   member of its group (`end-conditions.ts`). Not a failure,
 *                   for the same reason. Also the reason a party member
 *                   ends on when another member's run met one of these
 *                   ends first (`noteEndRequest`, `end-request.ts`).
 *   snippet-runaway maxSandboxRestarts consecutive sandbox kills without an
 *                   intervening successful snippet.
 *
 * A threshold of `null` (which is what `0` normalises to at the config
 * boundary) disables that watchdog outright: it is checked for `null` here,
 * never compared, so a long-running probe job can turn off `no-xp` without
 * the threshold quietly firing on its first check.
 *
 * `environment-defect` is deliberately not detected here: it is a human
 * classification applied after reading a trajectory (classify.ts), because a
 * broken quest looks exactly like a stuck model until someone checks.
 *
 * Everything takes an injectable clock so the tests run in fake time.
 */

import type { TerminationReason, WatchdogConfig } from "./config";
import { WAKE_CAP_MS } from "./wake";
import { endConditionsOf, killEndDetail, killEndMet, levelTargetOf, type EndCondition, type EndMet, type EndReason, type KillReading } from "./end-conditions";

export interface WatchdogVerdict {
  reason: TerminationReason;
  detail: string;
}

export class Watchdogs {
  private readonly startedAt: number;
  private lastModelOutputAt: number;
  /** When the model last acted (a tool call, or a rise in (level, xp)): the no-action half of `idle`. */
  private lastActedAt: number;
  /** Whether the model acted since the program loop last put it to sleep. */
  private actedSinceSleep = false;
  /** Wakes answered in a row without acting (`noteWakeAnswered`). */
  private wakesWithoutAction = 0;
  /** The no-action verdict's detail, once the rule has met. */
  private stoppedActing: string | null = null;
  private lastProgressAt: number | null = null;
  private lastProgress: { level: number; xp: number } | null = null;
  private sandboxRestarts = 0;
  /**
   * Fresh-episode precondition. Set by `expectFreshCharacter` on a
   * non-resumed run; `noteFirstLive` evaluates the first in-world observation
   * against it once and, if it fails, `check()` ends the run as
   * `stale-character` from then on. A resumed run never arms it: its
   * character is meant to have history.
   */
  private fresh: { staleGuids: ReadonlySet<string>; checked: boolean } | null = null;
  private stale: string | null = null;
  /** The level that met the level end, once one has been observed. */
  private targetReached: number | null = null;
  /** The kill that met a kill end, once one has been told. */
  private killReached: string | null = null;
  /** The record end met (`noteRecordEnd`), once one has been. */
  private recordReached: { reason: EndReason; detail: string } | null = null;
  /** Another party member's end, as the roster asked this run to follow it (`end-request.ts`). */
  private endRequested: { reason: EndReason; detail: string } | null = null;
  private readonly ends: EndCondition[];
  private readonly stopAtLevel: number | null;

  /**
   * `elapsedBeforeMs` is the episode clock a paused run had already spent:
   * a resumed run's wall clock continues from there, not from this process's
   * start, so the 90/360-minute budget is a budget of play and not of calendar
   * time. Persisted by run.ts in meta.json at every pause.
   */
  constructor(
    private readonly cfg: WatchdogConfig,
    private readonly now: () => number = Date.now,
    elapsedBeforeMs = 0,
    /** The run's ends: `stopAtLevel` and `end` as its config carries them, folded to one list. */
    opts: { stopAtLevel?: number | null; end?: readonly EndCondition[] | undefined } = {},
  ) {
    this.startedAt = this.now() - Math.max(0, elapsedBeforeMs);
    this.lastModelOutputAt = this.now();
    this.lastActedAt = this.now();
    this.ends = endConditionsOf({ stopAtLevel: opts.stopAtLevel ?? null, end: opts.end });
    this.stopAtLevel = levelTargetOf(this.ends);
  }

  /** Episode wall clock spent so far, including what earlier segments spent. */
  elapsedMs(): number {
    return this.now() - this.startedAt;
  }

  /** A model response arrived. */
  noteModelOutput(): void {
    this.lastModelOutputAt = this.now();
  }

  /**
   * The model called a tool: noted at dispatch, before the call runs, so a
   * `yield` counts as acting before the sleep it starts.
   */
  noteToolCall(): void {
    this.noteActed();
  }

  /** A tool call or a rise in (level, xp): either resets the no-action count and clock. */
  private noteActed(): void {
    this.lastActedAt = this.now();
    this.actedSinceSleep = true;
    this.wakesWithoutAction = 0;
  }

  /**
   * The program loop is about to put the model to sleep (a turn's end, or a
   * `yield`, whose call has already been noted): it has answered what it was
   * handed. With no tool call and no rise in (level, xp) since the previous
   * sleep, that was a wake answered without acting. Counted at the sleep's
   * start, and only here: a capacity backoff holds the idle clock
   * (`noteAsleep`) but is no answer. Progress arrives on the state ticker,
   * which samples through the sleep on every driver (`startStateTicker`).
   */
  noteWakeAnswered(): void {
    const acted = this.actedSinceSleep;
    this.actedSinceSleep = false;
    if (acted) {
      this.wakesWithoutAction = 0;
      return;
    }
    this.wakesWithoutAction++;
    if (this.cfg.idleMs === null || this.stoppedActing !== null) return;
    const quietMs = this.now() - this.lastActedAt;
    if (this.wakesWithoutAction >= Math.ceil(this.cfg.idleMs / WAKE_CAP_MS) && quietMs >= this.cfg.idleMs) {
      this.stoppedActing = `no tool call and no level/xp progress for ${quietMs}ms: ${this.wakesWithoutAction} wakes in a row answered without either`;
    }
  }

  /** When the model went to sleep on the program loop (`wake.ts`), or null while it is awake. */
  private asleepSince: number | null = null;

  /**
   * The model is asleep by the harness's design (the program loop's sleep or
   * `yield`): time asleep is not `idle`. The idle clock stops here and
   * resumes at `noteAwake`, so only time awake without a response counts.
   */
  noteAsleep(): void {
    this.asleepSince ??= this.now();
  }

  noteAwake(): void {
    if (this.asleepSince === null) return;
    this.lastModelOutputAt += this.now() - this.asleepSince;
    this.asleepSince = null;
  }

  /** A state observation arrived. Progress = lexicographic (level, xp). */
  noteProgress(level: number | undefined, xp: number | undefined): void {
    if (level === undefined && xp === undefined) return;
    // The server's own level, as the state sample read it: the stopping rule
    // reads what the world says, never the model's account of it.
    if (this.stopAtLevel !== null && this.targetReached === null && level !== undefined && level >= this.stopAtLevel) {
      this.targetReached = level;
    }
    const current = { level: level ?? 0, xp: xp ?? 0 };
    if (this.lastProgress === null) {
      // The first value seen, a resume's included, is where progress is measured from, not a rise.
      this.lastProgress = current;
      this.lastProgressAt = this.now();
    } else if (
      current.level > this.lastProgress.level ||
      (current.level === this.lastProgress.level && current.xp > this.lastProgress.xp)
    ) {
      this.lastProgress = current;
      this.lastProgressAt = this.now();
      // A character still gaining is not a model that has given up (`idle`).
      this.noteActed();
    } else if (this.lastProgressAt === null) {
      this.lastProgressAt = this.now();
    }
  }

  /**
   * A kill the sandbox child latched (`SMSG_PARTYKILLLOG`, the stack's party watcher).
   * The server's word, like the level: only a kill credited to this character
   * or a member of its group meets a kill end, and the first one that does
   * ends the run at the next check.
   */
  noteKill(k: KillReading): void {
    if (this.killReached !== null) return;
    const met = killEndMet(this.ends, k);
    if (met !== null) this.killReached = killEndDetail({ entry: met.entry, killerGuid: k.killerGuid, self: k.self });
  }

  /**
   * A record end the session record met (`RecordEndReader`, through
   * `RecordSignals`): a quest turned in, an area entered, a spell learned, a
   * flight landed or a point reached, as the stack wrote it. The first ends
   * the run at the next check; a run whose ends name none is never handed one.
   */
  noteRecordEnd(met: EndMet): void {
    this.recordReached ??= { reason: met.reason, detail: met.detail };
  }

  /**
   * The party's end, reached by another member first: the roster asks the
   * rest to end on that member's reason (`infra/party-fate.ts`), and this run
   * ends on it at the next check, through the same wind-down its own end
   * would take. Its own level or kill end, met first, keeps its own detail.
   */
  noteEndRequest(req: { reason: EndReason; detail: string }): void {
    this.endRequested ??= { reason: req.reason, detail: req.detail };
  }

  /**
   * Arm the fresh-character precondition. `staleGuids` are the character guids
   * episode hygiene listed on the account before the run (the ones it tried to
   * delete): seeing one of them in the world is proof the run is on a used
   * character, whatever its level.
   */
  expectFreshCharacter(staleGuids: ReadonlySet<string>): void {
    this.fresh = { staleGuids, checked: false };
  }

  /**
   * The first observation with a character in the world. A fresh level-1
   * character has exactly level 1; hygiene's guids can never be its. `level`
   * alone is the tripwire (not xp or quests): the first live sample can trail
   * the login by a whole turn on the openai-compatible path,
   * long enough for a kill or a turn-in, but not for level 2.
   */
  noteFirstLive(obs: { guid: string | undefined; level: number | undefined }): void {
    if (this.fresh === null || this.fresh.checked) return;
    this.fresh.checked = true;
    const guid = obs.guid === undefined ? undefined : String(obs.guid);
    if (guid !== undefined && this.fresh.staleGuids.has(guid)) {
      this.stale = `character guid ${guid} is one episode hygiene listed before the run — the previous episode's character, not a fresh one`;
    } else if (obs.level !== undefined && obs.level > 1) {
      this.stale = `first observation is level ${obs.level}; a fresh episode starts at level 1`;
    }
  }

  noteSandboxRestart(): void {
    this.sandboxRestarts++;
  }

  noteSnippetSuccess(): void {
    this.sandboxRestarts = 0;
  }

  /** Evaluate all watchdogs. First tripped wins, in severity order. */
  check(): WatchdogVerdict | null {
    const t = this.now();
    // Integrity first: nothing this run does afterwards is a result.
    if (this.stale !== null) return { reason: "stale-character", detail: this.stale };
    // The stopping rule before every other watchdog: a run that reached its
    // target in the same tick its clock ran out ended because it got there.
    if (this.targetReached !== null) {
      return { reason: "level-target", detail: `level ${this.targetReached} observed (target ${this.stopAtLevel})` };
    }
    if (this.killReached !== null) return { reason: "kill-target", detail: this.killReached };
    if (this.recordReached !== null) return { ...this.recordReached };
    if (this.endRequested !== null) return { ...this.endRequested };
    if (this.sandboxRestarts >= this.cfg.maxSandboxRestarts) {
      return {
        reason: "snippet-runaway",
        detail: `${this.sandboxRestarts} consecutive sandbox restarts`,
      };
    }
    if (this.cfg.episodeMs !== null && t - this.startedAt >= this.cfg.episodeMs) {
      return { reason: "episode-limit", detail: `episode wall clock ${t - this.startedAt}ms` };
    }
    // Idle time stops at the moment the model went to sleep (`noteAsleep`); on the snippet loop it never sleeps.
    const awakeUntil = this.asleepSince ?? t;
    if (this.cfg.idleMs !== null && awakeUntil - this.lastModelOutputAt >= this.cfg.idleMs) {
      return { reason: "idle", detail: `no model output for ${awakeUntil - this.lastModelOutputAt}ms` };
    }
    if (this.stoppedActing !== null) return { reason: "idle", detail: this.stoppedActing };
    if (
      this.cfg.noXpMs !== null &&
      this.lastProgressAt !== null &&
      t - this.lastProgressAt >= this.cfg.noXpMs
    ) {
      return {
        reason: "no-xp",
        detail: `no level/XP progress for ${t - this.lastProgressAt}ms (last: level ${this.lastProgress?.level ?? "?"}, xp ${this.lastProgress?.xp ?? "?"})`,
      };
    }
    return null;
  }
}
