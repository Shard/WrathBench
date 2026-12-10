/**
 * One run directory, into the store.
 *
 * Five sources, each with its own resume rule, because they change in
 * different ways:
 *
 *   trajectory.jsonl  append-only  → tailed from a byte offset
 *   episodic.jsonl    append-only  → tailed from a byte offset
 *   session/trace     append-only  → folded into state samples (v1)
 *   session/events    append-only  → tailed from a stream cursor (v1)
 *   session/calls     append-only  → tailed from a stream cursor: moves (v1)
 *   run.sqlite state  append-only  → read from a rowid cursor (0.5)
 *   run.sqlite move   append-only  → read from a rowid cursor (0.5)
 *   run.sqlite run    mutated      → re-read whole when (size, mtime) moves (0.5)
 *   meta.json         rewritten    → re-read whole when (size, mtime) moves
 *
 * A v1 run (`session/session.json`) is read off its session record: its
 * `states` are the samples `runner/src/trace-samples.ts` folds from the
 * trace, its `milestones` the `events` stream's rows, its `moves` the `calls`
 * stream's move rows, and its run row meta.json's (`runner/src/run-reader.ts`).
 * Its trajectory is model-side.
 *
 * A fan-out run (`sessions/<Character>/`) is read the same way once per
 * character, and each character's `states`, `milestones` and `moves` rows
 * carry its session id, `<run-id>~<Character>`, as their `run_id`. Every
 * table is keyed by `run_id` first and a session's ordinals restart at one,
 * so two characters under the run's own id would land on each other's keys;
 * under their own ids they cannot, and no table needs another column or a
 * new key. The run's own id keeps its run row, totals and trajectory, as for
 * any run, and no state, milestone or move row.
 *
 * A bare session (`runner/src/session-store.ts`), a standalone wrath-mcp's
 * record in the store read beside the runs, is read as a v1 run whose session
 * directory is itself, under its viewer id: its `states`, `milestones` and
 * `moves` as a v1 run's, its run row off `session.json`, its liveness off
 * `live.json`. It has no trajectory, so no turns, events or totals, and with
 * no totals it has no `RunFact`: the scheduler never counts it.
 *
 * Nothing here decides anything about a run. It reads what the runner wrote
 * and hands it to the sink; the runner is untouched by design and
 * every judgement — what is live, what counts, what a level means — stays
 * where it already lives.
 *
 * The one derivation this file does own is `run_totals`, and it owns it by
 * *calling the viewer's own code*: `RunTotalsScanner` and `readRunFact`, the
 * same implementations the viewer ran in its request path. See `schema.sql`
 * for why that is not a SQL job.
 */

import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { SessionReader, type CallRow, type EventRow, type StreamCursor } from "@wrathbench/mcp/record";
import { openRunDb } from "../../runner/src/rundb";
import { FANOUT_SEP, fanoutCharacters, fanoutSessionDir, fanoutSessionId, foldSessionSamples, isFanoutRunDir, isV1RunDir, milestoneOfEvent, readRunRow, type SampleFold, SESSIONS_DIR, sessionDirOfRun, tailBySegment, traceStatOf, turnIndexOf } from "../../runner/src/run-reader";
import { RUN_TOTALS_DERIVATION, RunTotalsScanner } from "../../runner/src/run-totals";
import { type StateSample, TRACE_SAMPLES_DERIVATION } from "../../runner/src/trace-samples";
import { type CountCache, readRunFact, type RecordCountScanner } from "../../runner/src/run-fact";
import { isBareSessionDir } from "../../runner/src/session-store";
import { strikableSessionToken, strikeSessionToken } from "../../runner/src/session-token";
import type { Batcher } from "./batch";
import type { OffsetStore } from "./offsets";
import {
  TURN_KINDS,
  episodicRow,
  eventRow,
  milestoneRow,
  parseEpisodicLine,
  parseLine,
  turnRow,
  unparseableRow,
} from "./lines";
import { tailLines } from "./tailer";

export interface IngestDeps {
  batcher: Batcher;
  offsets: OffsetStore;
  now: () => number;
  /** Chunk size for the tailer; only a test narrows it. */
  chunkBytes?: number;
  /** Where a pass says what it chose not to read. */
  log?: (msg: string) => void;
  /**
   * Whether the sink keeps a table (`Sink.keeps`); every table when absent. A
   * source whose every table the sink drops is not read at all: the sqlite
   * store keeps no trajectory text, so it never tails a trajectory.
   */
  keeps?: (table: string) => boolean;
}

export interface IngestResult {
  runId: string;
  trajectoryLines: number;
  episodicLines: number;
  states: number;
  moves: number;
  /** Whether the run row was (re)written this pass. */
  run: boolean;
  totals: boolean;
}

/**
 * What the collector keeps between passes for one run: the trajectory it read
 * (path, inode, device), when it last read it, and its resumable totals
 * scanner. The run's record-count scanner, `readRunFact`'s, sits in `counts`
 * under the same path.
 *
 * A live trajectory grows on every poll, and both `RunTotals` and
 * `readRunFact`'s record count are whole-file derivations, so without these the
 * collector would re-read a 400 MB file every five seconds. Each scanner keeps
 * its accumulators and folds only the bytes appended since its last read.
 */
interface KeptRun {
  path: string;
  ino: number;
  dev: number;
  readAt: number;
  /** Absent after a scan that threw: the next derivation starts it again. */
  totals?: RunTotalsScanner;
}

/**
 * How long a run's scanners outlive the last read of its trajectory. They are
 * kept across a quiet pass — a model can think for minutes with nothing
 * written, and dropping them there would read the whole file again on the
 * next write (~2 s for a 417 MB trajectory's totals) — and dropped once the run
 * has been quiet this long, when it is no longer listed, or when its
 * trajectory is another file: moved (archived), rotated or replaced (another
 * inode or device), or shorter than what was read. A paused run that resumes
 * later than this, and every live run after a restart, is read whole once and
 * incrementally from there. The same answers either way. A kept totals scanner
 * holds ~0.5–2% of its trajectory's bytes, so the window costs that across
 * every run a pass re-derives: a replay of a ~15 GB runs tree holds a few
 * hundred MB for ten minutes.
 */
export const SCANNER_QUIET_MS = 10 * 60_000;

/** Rows a 0.5 run.sqlite's `state` or `move` table is copied in at a time. */
export const COPY_PAGE_ROWS = 5_000;

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}
function int(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : null;
}
function real(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** The events cursor and row count a pass left in the offsets store, `<segment>:<offset>:<n>`. */
function parseEventsCursor(sig: string | null): { cursor: StreamCursor | undefined; n: number } {
  const m = sig === null ? null : /^(.+):(\d+):(\d+)$/.exec(sig);
  return m === null ? { cursor: undefined, n: 0 } : { cursor: { segment: m[1]!, offset: Number(m[2]) }, n: Number(m[3]) };
}

/**
 * The trace samples an earlier pass added and the trace's shape when it did,
 * `d<fold revision>:<count>|<shape>`. A mark from another revision of the fold
 * is no mark: its count is of samples the current fold may number otherwise,
 * so the series is added again from its first sample.
 */
function parseTraceMark(sig: string | null): { n: number; stat: string } | null {
  const m = sig === null ? null : /^d(\d+):(\d+)\|(.+)$/.exec(sig);
  return m === null || Number(m[1]) !== TRACE_SAMPLES_DERIVATION ? null : { n: Number(m[2]), stat: m[3]! };
}
const traceMark = (n: number, stat: string): string => `d${TRACE_SAMPLES_DERIVATION}:${n}|${stat}`;

/** (size, mtime) of a file, and which file it is (inode, device); null when it is not there. */
function sigOf(path: string): { sig: string; size: number; mtime: number; ino: number; dev: number } | null {
  try {
    const st = statSync(path);
    return { sig: `${st.size}:${st.mtimeMs}`, size: st.size, mtime: st.mtimeMs, ino: st.ino, dev: st.dev };
  } catch {
    return null;
  }
}

export class Ingester {
  /** Each run's kept scanners and the file they read (`KeptRun`). */
  private readonly runs = new Map<string, KeptRun>();
  /** `readRunFact`'s record-count scanners, by trajectory path. */
  private readonly counts: CountCache = new Map();
  /** How many of a v1 run's (or a fan-out character's, by session id) trace samples this process has added to the store. */
  private readonly statesAdded = new Map<string, number>();
  /**
   * The trace folds of series whose trace is still being written, by series
   * id (`SampleFold`): a live run's next pass folds only what is new. Dropped
   * with the run's scanners, and never kept for a trace quiet past
   * `SCANNER_QUIET_MS`, so a replay holds none for the runs it has passed.
   */
  private readonly folds = new Map<string, SampleFold>();
  /** How many trace reads (folds, from a held fold or from the first segment) this process has made: for a test or a probe. */
  traceReads = 0;

  /** Whether any of `paths` (or the time `also`) was written within `SCANNER_QUIET_MS` of now. */
  private recentlyWritten(paths: readonly string[], also: number | null = null): boolean {
    const now = this.deps.now();
    if (also !== null && now - also < SCANNER_QUIET_MS) return true;
    for (const p of paths) {
      const m = sigOf(p)?.mtime;
      if (m !== undefined && now - m < SCANNER_QUIET_MS) return true;
    }
    return false;
  }

  constructor(private readonly deps: IngestDeps) {}

  /** A pass found nothing new in this run: drop its scanners once it has been quiet for `SCANNER_QUIET_MS`. */
  forget(runId: string): void {
    const r = this.runs.get(runId);
    if (r !== undefined && this.deps.now() - r.readAt >= SCANNER_QUIET_MS) this.drop(runId);
  }

  /**
   * Forget the folds and scanners a run's failed read may have moved past what
   * was committed: its next read starts from what the store holds (the counts
   * and marks), not from where the failed one got to.
   */
  forgetRun(runId: string): void {
    this.drop(runId);
  }

  /** Forget what this process holds of one series' samples (its count and fold), so its next read starts from its first sample. */
  forgetSeries(id: string): void {
    this.statesAdded.delete(id);
    this.folds.delete(id);
  }

  /** Drop the scanners of runs a pass no longer lists: deleted, or gone from the tree. */
  retainListed(listed: ReadonlySet<string>): void {
    for (const runId of [...this.runs.keys()]) if (!listed.has(runId)) this.drop(runId);
    // A fan-out character's count is under its session id, kept while its run is listed.
    for (const key of [...this.statesAdded.keys()]) if (!listed.has(key.split(FANOUT_SEP)[0]!)) this.statesAdded.delete(key);
    for (const key of [...this.folds.keys()]) if (!listed.has(key.split(FANOUT_SEP)[0]!)) this.folds.delete(key);
  }

  /** The count scanner a run's next re-derivation would fold into, if any: for a test or a probe. */
  countScannerOf(runId: string): RecordCountScanner | undefined {
    const r = this.runs.get(runId);
    return r === undefined ? undefined : this.counts.get(r.path)?.scanner;
  }

  /** The totals scanner a run's next re-derivation would fold into, if any: for a test or a probe. */
  totalsScannerOf(runId: string): RunTotalsScanner | undefined {
    return this.runs.get(runId)?.totals;
  }

  private drop(runId: string): void {
    for (const key of [...this.folds.keys()]) if (key.split(FANOUT_SEP)[0] === runId) this.folds.delete(key);
    this.dropScanners(runId);
  }

  private dropScanners(runId: string): void {
    const r = this.runs.get(runId);
    if (r === undefined) return;
    this.counts.delete(r.path);
    this.runs.delete(runId);
  }

  async ingestRun(runId: string, dir: string, archived: boolean): Promise<IngestResult> {
    const out: IngestResult = {
      runId,
      trajectoryLines: 0,
      episodicLines: 0,
      states: 0,
      moves: 0,
      run: false,
      totals: false,
    };
    /*
     * The store's one session-token strike: read once per pass from meta.json
     * and struck by value from every text this run's rows copy — each
     * trajectory and episodic line, meta.json itself, `config_json`. A
     * backstop for runs recorded before the token stopped reaching the record
     * (in the `meta` record and `config_json`, and wherever a snippet logged a
     * module reply that echoed it), so a `--replay` cleans the store.
     */
    const token = strikableSessionToken(dir, runId);
    const keeps = this.deps.keeps ?? (() => true);
    if (keeps("turns") || keeps("events") || keeps("milestones")) out.trajectoryLines = await this.tailTrajectory(runId, dir, token);
    if (keeps("episodic")) out.episodicLines = await this.tailEpisodic(runId, dir, token);
    const milestones = keeps("milestones");
    if (isV1RunDir(dir)) {
      const session = sessionDirOfRun(dir);
      out.states = await this.readTraceStates(runId, session, dir);
      if (milestones) await this.readEventMilestones(runId, session, dir);
      out.moves = await this.readCallMoves(runId, session);
    } else if (isFanoutRunDir(dir)) {
      // Each character under its session id (the header); the run row, totals and trajectory are the run's.
      for (const character of fanoutCharacters(dir)) {
        const key = fanoutSessionId(runId, character);
        const session = fanoutSessionDir(dir, character)!;
        out.states += await this.readTraceStates(key, session, dir);
        if (milestones) await this.readEventMilestones(key, session, dir);
        out.moves += await this.readCallMoves(key, session);
      }
    } else {
      const sqlite = await this.readSqlite(runId, dir);
      out.states = sqlite.states;
      out.moves = sqlite.moves;
    }
    out.run = await this.writeRunRow(runId, dir, archived, token);
    out.totals = await this.writeTotals(runId, dir);
    return out;
  }

  // ------------------------------------------------------------- trajectory

  private async tailTrajectory(runId: string, dir: string, token: string | null): Promise<number> {
    const path = join(dir, "trajectory.jsonl");
    const st = sigOf(path);
    if (st === null) return 0;
    const at = this.deps.offsets.fileOffset(runId, "trajectory.jsonl");
    /*
     * A file that shrank was truncated or replaced. Replaying it whole is the
     * only answer that cannot double-count: the natural keys make the re-read
     * lines land on the rows they already occupy.
     */
    const from = st.size < at.offset ? { offset: 0, nextLine: 0 } : at;
    if (st.size === from.offset) return 0;
    const ingestedAt = this.deps.now();
    // A fan-out run's trajectory is a v1 one: model-side, its milestones in the session records.
    const v1 = isV1RunDir(dir) || isFanoutRunDir(dir);
    let lineNo = from.nextLine;
    let offset = from.offset;
    let count = 0;
    for await (const line of tailLines(path, from.offset, st.size, this.deps.chunkBytes)) {
      const ctx = { runId, lineNo, ingestedAt };
      lineNo++;
      offset = line.endOffset;
      if (line.text.length === 0) continue;
      // Before anything reads it, so every column of every row is the struck
      // text; the offsets are the file's, so nothing downstream moves.
      const text = strikeSessionToken(line.text, token);
      const parsed = parseLine(text);
      if (!parsed.ok) {
        await this.deps.batcher.add("events", unparseableRow(ctx, text));
        count++;
        continue;
      }
      if (TURN_KINDS.has(parsed.t)) {
        await this.deps.batcher.add("turns", turnRow(ctx, parsed.rec, text));
      } else {
        await this.deps.batcher.add("events", eventRow(ctx, parsed.rec, text));
        // A v1 run's milestones are its session record's (`readEventMilestones`).
        if (parsed.t === "milestone" && !v1) {
          await this.deps.batcher.add("milestones", milestoneRow(ctx, parsed.rec, text));
        }
      }
      count++;
    }
    /*
     * The commit point. Everything read above is only in the batcher until
     * this flush returns, so a crash before it means the same bytes are read
     * again next start — which the keys make a no-op rather than a duplicate.
     */
    await this.deps.batcher.flushAll();
    this.deps.offsets.setFileOffset(runId, "trajectory.jsonl", { offset, nextLine: lineNo });
    return count;
  }

  private async tailEpisodic(runId: string, dir: string, token: string | null): Promise<number> {
    const path = join(dir, "episodic.jsonl");
    const st = sigOf(path);
    if (st === null) return 0;
    const at = this.deps.offsets.fileOffset(runId, "episodic.jsonl");
    const from = st.size < at.offset ? { offset: 0, nextLine: 0 } : at;
    if (st.size === from.offset) return 0;
    const ingestedAt = this.deps.now();
    let lineNo = from.nextLine;
    let offset = from.offset;
    let count = 0;
    for await (const line of tailLines(path, from.offset, st.size, this.deps.chunkBytes)) {
      const ctx = { runId, lineNo, ingestedAt };
      lineNo++;
      offset = line.endOffset;
      if (line.text.length === 0) continue;
      const text = strikeSessionToken(line.text, token);
      // Its own parse: an entry carries no `t` (`parseEpisodicLine`).
      const parsed = parseEpisodicLine(text);
      const rec = parsed.ok ? parsed.rec : { t: "unparseable", ts: 0 };
      await this.deps.batcher.add("episodic", episodicRow(ctx, rec, text));
      count++;
    }
    await this.deps.batcher.flushAll();
    this.deps.offsets.setFileOffset(runId, "episodic.jsonl", { offset, nextLine: lineNo });
    return count;
  }

  // ---------------------------------------------------------- session record

  /**
   * A v1 run's state samples, folded from its trace (`traceSamplesOf`, which
   * keeps the fold per run and reads on from where it was left). Each sample's
   * `seq` is its ordinal in the derivation, which the same trace always gives
   * the same way, so a pass after a restart re-adds rows onto the keys they
   * already hold. Only the samples past the ones this process has added go to
   * the batcher.
   */
  private async readTraceStates(runId: string, session: string, dir: string): Promise<number> {
    /*
     * What an earlier process added, kept in the offsets store as
     * `<count>|<trace shape>` (`traceStatOf`): a restart neither re-adds those
     * samples nor, when the trace has not moved since, folds it at all. The
     * fold is per process, so without this the first pass after every restart
     * refolded every v1 trace and rewrote every sample onto its own key.
     *
     * A mark is written only for a read that reached the trace's newest
     * segment (`sessionSamplesRead`'s `complete`). A tail that stopped at a
     * segment it could not read leaves the mark as it was, so the next pass,
     * or the next process, reads the trace again rather than taking the short
     * count for the whole.
     */
    const kept = parseTraceMark(this.deps.offsets.signature(runId, "trace"));
    /*
     * On every pass, fold held or not: a trace whose shape is the one the
     * mark was written at has nothing new, and is not read at all. A live
     * run's directory moves on every heartbeat (`live.json`, every two
     * seconds) while its trace moves only when something happens, so this is
     * what keeps an idle character's pass a stat rather than a refold.
     */
    if (kept !== null && (this.statesAdded.get(runId) ?? kept.n) === kept.n) {
      const now = traceStatOf(session);
      if (now !== null && kept.stat === now) {
        this.statesAdded.set(runId, kept.n);
        return 0;
      }
    }
    this.traceReads++;
    const from = this.statesAdded.get(runId) ?? kept?.n ?? 0;
    /*
     * The fold, one trace segment at a time (`foldSessionSamples`): only one
     * segment's rows and one batch of samples are ever held, where folding
     * the whole trace first held all of a long run's rows and samples at once
     * (gigabytes on a replay of a long character). A fold kept from the last
     * pass reads on from where it stopped and yields only new samples; without
     * one the trace is folded from its first segment and the samples already
     * added are skipped by their ordinal.
     */
    const held = this.folds.get(runId);
    const ingestedAt = this.deps.now();
    let added = 0;
    const addFrom = async (fold: SampleFold | undefined, skip: number) => {
      const read = foldSessionSamples(session, dir, fold);
      for (;;) {
        const step = read.next();
        if (step.done === true) return step.value;
        for (const r of step.value) {
          if (r.seq <= skip) continue;
          await this.addState(runId, r, ingestedAt);
          added++;
        }
      }
    };
    let read = await addFrom(held, held === undefined ? from : 0);
    // Fewer samples than were added: another trace than the one read (a replaced run). Add it whole.
    if (held === undefined && read.fold.count < from) read = await addFrom(undefined, 0);
    await this.deps.batcher.flushAll();
    this.statesAdded.set(runId, read.fold.count);
    // Kept while the session is alive (its trace or its heartbeat moved within the window); a closed one is folded again only if it ever moves.
    if (this.recentlyWritten([join(session, "live.json")], new SessionReader(session).touched("trace"))) this.folds.set(runId, read.fold);
    else this.folds.delete(runId);
    if (read.complete && read.stat !== null) this.deps.offsets.setSignature(runId, "trace", traceMark(read.fold.count, read.stat));
    return added;
  }

  /** One trace sample into the `states` batch. */
  private async addState(runId: string, r: StateSample, ingestedAt: number): Promise<void> {
    await this.deps.batcher.add("states", {
      run_id: runId,
      seq: r.seq,
      ts: r.ts,
      level: r.level,
      xp: r.xp,
      map: r.map,
      x: r.x,
      y: r.y,
      z: r.z,
      event_count: r.event_count,
      last_seq: r.last_seq,
      money: r.money,
      quests_completed: r.quests_completed,
      turn: r.turn,
      zone: r.zone,
      area: r.area,
      health: r.health,
      max_health: r.max_health,
      power: r.power,
      max_power: r.max_power,
      power_type: r.power_type,
      next_level_xp: r.next_level_xp,
      items: r.items ?? "",
      ingested_at: ingestedAt,
    });
  }

  /**
   * A v1 run's milestones: the `events` stream's rows, read on from a stream
   * cursor kept in the offsets store, each as the milestone record it stands
   * for (`milestoneOfEvent`) with the turn in flight. Keyed by a `line_no`
   * below zero, its ordinal in the stream negated, so a session row can never
   * land on a trajectory line's key.
   */
  private async readEventMilestones(runId: string, session: string, dir: string): Promise<number> {
    const kept = parseEventsCursor(this.deps.offsets.signature(runId, "events"));
    const ingestedAt = this.deps.now();
    let n = kept.n;
    let count = 0;
    let turns: ReturnType<typeof turnIndexOf> | null = null;
    // A segment at a time (`tailBySegment`): a long record's events are never all held at once.
    const end = await this.eachSegment(session, "events", kept.cursor, async (rows) => {
      turns ??= turnIndexOf(dir);
      for (const row of rows) {
        n++;
        const rec = milestoneOfEvent(row, turns.at(row.ts));
        if (rec === null) continue;
        const text = JSON.stringify(rec);
        await this.deps.batcher.add("milestones", milestoneRow({ runId, lineNo: -n, ingestedAt }, rec, text));
        count++;
      }
    });
    if (n === kept.n) return 0;
    await this.deps.batcher.flushAll();
    if (end !== undefined) this.deps.offsets.setSignature(runId, "events", `${end.segment}:${end.offset}:${n}`);
    return count;
  }

  /**
   * `each` over a stream's rows past `cursor`, a segment at a time; the cursor
   * after the last segment read, or undefined when the record could not be
   * listed or holds none of the stream.
   */
  private async eachSegment<S extends "events" | "calls">(
    session: string,
    stream: S,
    cursor: StreamCursor | undefined,
    each: (rows: (S extends "events" ? EventRow : CallRow)[]) => Promise<void>,
  ): Promise<StreamCursor | undefined> {
    let read;
    try {
      read = tailBySegment(new SessionReader(session), stream, cursor);
    } catch {
      return undefined;
    }
    for (;;) {
      let step;
      try {
        step = read.next();
      } catch {
        return undefined;
      }
      if (step.done === true) return step.value.cursor;
      await each(step.value.rows as (S extends "events" ? EventRow : CallRow)[]);
    }
  }

  /**
   * A v1 run's movement intentions: the `calls` stream's `move` rows (the
   * dispatch, and the module's verdict), read on from a stream cursor kept in
   * the offsets store, in the `moves` table's shape a 0.5 run's `move` rows
   * have: the target by its client-cache name. `seq` is the row's ordinal
   * among the stream's move rows, which a replay reproduces.
   */
  private async readCallMoves(runId: string, session: string): Promise<number> {
    const kept = parseEventsCursor(this.deps.offsets.signature(runId, "calls"));
    const ingestedAt = this.deps.now();
    let n = kept.n;
    let count = 0;
    let seen = 0;
    // A segment at a time: the calls stream also holds every tool call, result and served batch, the bulk of a long record.
    const end = await this.eachSegment(session, "calls", kept.cursor, async (rows) => {
      seen += rows.length;
      for (const row of rows) {
        if (row.kind !== "move") continue;
        n++;
        await this.deps.batcher.add("moves", {
          run_id: runId,
          seq: n,
          ts: row.ts,
          move_id: int(row.moveId),
          map: int(row.map),
          x: real(row.x),
          y: real(row.y),
          z: real(row.z),
          target: str(row.name),
          status: str(row.status),
          ingested_at: ingestedAt,
        });
        count++;
      }
    });
    if (seen === 0) return 0;
    await this.deps.batcher.flushAll();
    if (end !== undefined) this.deps.offsets.setSignature(runId, "calls", `${end.segment}:${end.offset}:${n}`);
    return count;
  }

  // ----------------------------------------------------------------- sqlite

  private async readSqlite(runId: string, dir: string): Promise<{ states: number; moves: number }> {
    const path = join(dir, "run.sqlite");
    if (!existsSync(path)) return { states: 0, moves: 0 };
    let db: Database | null = null;
    const ingestedAt = this.deps.now();
    let states = 0;
    let moves = 0;
    try {
      db = openRunDb(path, { readonly: true });
      states = await this.copyRows(db, runId, "state", "states", (r, seq) => ({
        run_id: runId,
        seq,
        ts: int(r["ts"]) ?? 0,
        level: int(r["level"]),
        xp: int(r["xp"]),
        map: int(r["map"]),
        x: real(r["x"]),
        y: real(r["y"]),
        z: real(r["z"]),
        event_count: int(r["event_count"]),
        last_seq: int(r["last_seq"]),
        money: int(r["money"]),
        quests_completed: int(r["quests_completed"]),
        turn: int(r["turn"]),
        zone: int(r["zone"]),
        area: int(r["area"]),
        health: int(r["health"]),
        max_health: int(r["max_health"]),
        power: int(r["power"]),
        max_power: int(r["max_power"]),
        power_type: int(r["power_type"]),
        next_level_xp: int(r["next_level_xp"]),
        items: str(r["items"]),
        ingested_at: ingestedAt,
      }));
      moves = await this.copyRows(db, runId, "move", "moves", (r, seq) => ({
        run_id: runId,
        seq,
        ts: int(r["ts"]) ?? 0,
        move_id: int(r["move_id"]),
        map: int(r["map"]),
        x: real(r["x"]),
        y: real(r["y"]),
        z: real(r["z"]),
        target: str(r["target"]),
        status: str(r["status"]),
        ingested_at: ingestedAt,
      }));
    } catch {
      /*
       * A busy, foreign or half-written run.sqlite costs this pass its state
       * rows and nothing else. The cursor is not advanced, so the next pass
       * picks up exactly where this one would have.
       */
    } finally {
      db?.close();
    }
    return { states, moves };
  }

  /**
   * Copy the rows a run.sqlite table has gained since the last pass.
   *
   * `state` and `move` are append-only — nothing in `trajectory.ts` updates or
   * deletes a row of either — so the rowid is a watermark and a pass reads
   * only what is new. A rowid also gives the ClickHouse key its tiebreaker for
   * two samples that landed in the same millisecond.
   */
  private async copyRows(
    db: Database,
    runId: string,
    table: "state" | "move",
    target: string,
    row: (r: Record<string, unknown>, seq: number) => Record<string, unknown>,
  ): Promise<number> {
    const cursor = this.deps.offsets.cursor(runId, table);
    let page: ReturnType<Database["query"]>;
    try {
      page = db.query(`SELECT rowid AS __rowid, * FROM ${table} WHERE run_id = ? AND rowid > ? ORDER BY rowid LIMIT ${COPY_PAGE_ROWS}`);
    } catch {
      // A run.sqlite written before this table existed simply has none.
      return 0;
    }
    // A page at a time: a long 0.5 run's states carry an inventory each, and all of them at once were hundreds of MB.
    let max = cursor;
    let copied = 0;
    for (;;) {
      const rows = page.all(runId, max) as Record<string, unknown>[];
      for (const r of rows) {
        const seq = int(r["__rowid"]) ?? 0;
        max = Math.max(max, seq);
        await this.deps.batcher.add(target, row(r, seq));
      }
      copied += rows.length;
      if (rows.length < COPY_PAGE_ROWS) break;
    }
    if (copied === 0) return 0;
    await this.deps.batcher.flushAll();
    this.deps.offsets.setCursor(runId, table, max);
    return copied;
  }

  // --------------------------------------------------------------- run row

  /**
   * The `runs` row: the run.sqlite `run` row merged with meta.json.
   *
   * Both are rewritten in place rather than appended to, so there is no
   * watermark to carry — the pass compares a (size, mtime) signature over the
   * two and rewrites the row when either moved. The trajectory's own size and
   * mtime ride along, because liveness is decided from that mtime and a reader
   * of this store must be able to decide it without touching the tree.
   *
   * `meta_json` and `config_json` are copies, and meta.json holds the run's
   * module session token (the one place the runner keeps it, for `--resume`),
   * so both are stored with it struck (`ingestRun`): byte for byte otherwise.
   */
  private async writeRunRow(runId: string, dir: string, archived: boolean, token: string | null): Promise<boolean> {
    const metaPath = join(dir, "meta.json");
    const dbPath = join(dir, "run.sqlite");
    const jsonlPath = join(dir, "trajectory.jsonl");
    const metaSig = sigOf(metaPath);
    const dbSig = sigOf(dbPath);
    // An UPDATE of the run row on a live run lands in the WAL, not the file.
    const walSig = sigOf(`${dbPath}-wal`);
    const jsonlSig = sigOf(jsonlPath);
    /*
     * A bare session (`runner/src/session-store.ts`) has neither file: its
     * row is its `session.json`'s (`readRunRow`), and its liveness rides its
     * writer's heartbeat, `live.json`, where a run's rides its trajectory.
     */
    const bare = isBareSessionDir(dir);
    const sessionSig = bare ? sigOf(join(dir, "session.json")) : null;
    const heartbeat = bare ? sigOf(join(dir, "live.json")) : jsonlSig;
    if (metaSig === null && dbSig === null && sessionSig === null) return false;
    const sig = `${metaSig?.sig ?? "-"}|${dbSig?.sig ?? "-"}${walSig !== null ? `+${walSig.sig}` : ""}|${jsonlSig?.sig ?? "-"}|${archived ? 1 : 0}${bare ? `|${sessionSig?.sig ?? "-"}|${heartbeat?.sig ?? "-"}` : ""}`;
    if (this.deps.offsets.signature(runId, "run") === sig) return false;

    let meta: Record<string, unknown> = {};
    let metaText = "";
    if (metaSig !== null) {
      try {
        metaText = await Bun.file(metaPath).text();
        const parsed: unknown = JSON.parse(metaText);
        if (typeof parsed === "object" && parsed !== null) meta = parsed as Record<string, unknown>;
      } catch {
        metaText = "";
      }
    }
    const config = (meta["config"] ?? {}) as Record<string, unknown>;

    // The run's row wherever it keeps it (`run-reader.ts`): meta.json's on a
    // v1 run, run.sqlite's on a 0.5 one.
    const r: Record<string, unknown> = readRunRow(dir, runId) ?? {};

    const resolved = (meta["resolved"] ?? {}) as Record<string, unknown>;
    await this.deps.batcher.add("runs", {
      run_id: runId,
      archived: archived ? 1 : 0,
      // The column wins where it has an answer; meta.json fills the rest. The
      // same order `readRun` merges them in, so the two cannot disagree.
      harness_version: str(r["harness_version"]) || str(meta["harnessVersion"]),
      started_at: int(r["started_at"]) ?? int(meta["startedAt"]) ?? 0,
      ended_at: int(r["ended_at"]),
      driver: str(r["driver"]) || str(config["driver"]),
      shakeout: str(r["shakeout"]) || str(meta["shakeout"]),
      model: str(r["model"]) || str(config["model"]),
      objective: str(r["objective"]) || str(config["objective"]),
      // A fan-out run's launch names a character, and no one character is the run (`readRunRow`).
      character: isFanoutRunDir(dir) ? "" : str(r["character"]) || str(config["character"]),
      platform: str(r["platform"]),
      resolved_model: str(r["resolved_model"]) || str(resolved["model"]),
      resolved_cli_version: str(r["resolved_cli_version"]) || str(resolved["cliVersion"]),
      continued_from: str(r["continued_from"]) || str(config["continuedFrom"]),
      world_id: str(config["world"]),
      termination_reason: str(r["termination_reason"]),
      termination_detail: str(r["termination_detail"]),
      pause_reason: str(r["pause_reason"]),
      reflecting_since: int(r["reflecting_since"]),
      config_json:
        strikeSessionToken(str(r["config_json"]), token) ||
        (Object.keys(config).length > 0 ? strikeSessionToken(JSON.stringify(config), token) : ""),
      comparability_json: meta["comparability"] === undefined ? "" : JSON.stringify(meta["comparability"]),
      meta_json: strikeSessionToken(metaText, token),
      trajectory_bytes: jsonlSig?.size ?? 0,
      trajectory_mtime: heartbeat?.mtime ?? 0,
      ingested_at: this.deps.now(),
    });
    await this.deps.batcher.flushAll();
    this.deps.offsets.setSignature(runId, "run", sig);
    return true;
  }

  // ----------------------------------------------------------------- totals

  private async writeTotals(runId: string, dir: string): Promise<boolean> {
    const path = join(dir, "trajectory.jsonl");
    const st = sigOf(path);
    if (st === null) return false;
    // The derivation's revision is part of the signature: a run whose file is
    // unchanged is still re-derived once when what the scanner derives changes.
    // A v1 run's milestones are its session record's, so its writes move the totals too;
    // a fan-out run's characters' writes move its fact's best level (`bestLevelOf`).
    const lives = [join(dir, "session", "live.json"), ...fanoutCharacters(dir).map((c) => join(dir, SESSIONS_DIR, c, "live.json"))];
    const sig = `d${RUN_TOTALS_DERIVATION}:${st.sig}${lives.map((p) => sigOf(p)).map((l) => (l !== null ? `|${l.sig}` : "")).join("")}`;
    if (this.deps.offsets.signature(runId, "totals") === sig) return false;

    let run = this.runs.get(runId);
    // Another file than the one read: moved (archived), rotated, or replaced
    // by a rename at any size. Both scanners start over on it.
    if (run !== undefined && (run.path !== path || run.ino !== st.ino || run.dev !== st.dev)) {
      this.drop(runId);
      run = undefined;
    }
    if (run === undefined) {
      run = { path, ino: st.ino, dev: st.dev, readAt: this.deps.now() };
      this.runs.set(runId, run);
    }
    run.readAt = this.deps.now();
    // A scanner that has read past the current size saw a different file.
    if (run.totals === undefined || run.totals.size > st.size) run.totals = new RunTotalsScanner(path);
    let totals: unknown;
    try {
      totals = await run.totals.scan();
    } catch {
      run.totals = undefined;
      return false;
    }
    /*
     * `readRunFact` is the scheduler's own reader: it is what `--status` and
     * the fleet supervisor count runs with. Storing its answer rather than a
     * SQL imitation is what lets `/api/models` keep serving the scheduler's
     * verdict after the viewer stops opening run directories.
     */
    let fact: unknown = null;
    try {
      // `readRunFact` joins (parent, runId) itself, and an archived run lives
      // one level down — so the parent of THIS directory is what it is told,
      // never the configured runs dir.
      fact = readRunFact(dirname(dir), runId, this.deps.now(), { counts: this.counts });
    } catch {
      fact = null;
    }
    await this.deps.batcher.add("run_totals", {
      run_id: runId,
      totals_json: JSON.stringify(totals),
      fact_json: fact === null ? "" : JSON.stringify(fact),
      trajectory_bytes: st.size,
      ingested_at: this.deps.now(),
    });
    await this.deps.batcher.flushAll();
    this.deps.offsets.setSignature(runId, "totals", sig);
    /*
     * A run nobody has written to for the scanners' window (its trajectory
     * and every session's heartbeat) is not about to grow: its scanners go now
     * rather than ten minutes on, so a replay holds one finished run's at a
     * time instead of every run's it read in the last ten minutes. A live
     * run's heartbeat moves its totals signature every pass, so its scanners
     * stay while it beats, and a heartbeat-only pass folds nothing new. If a
     * quiet run does grow, it is read whole once, as after any quiet stretch.
     */
    if (!this.recentlyWritten([path, ...lives])) this.dropScanners(runId);
    return true;
  }
}
