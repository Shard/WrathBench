/**
 * The collector loop.
 *
 * One pass = list the runs tree, ingest every directory whose artefacts have
 * moved since the last pass, sleep, repeat. `--replay` is the same pass with
 * the offsets cleared first: there is one code path, which is the point — the
 * backfill and the recovery path are the steady-state path, so a bug in either
 * is a bug in the one everybody exercises daily.
 *
 * Nothing here ever gives up. ClickHouse being down parks the pass inside
 * `Sink.insert` (see `sink.ts`), which retries until it works or the process
 * is asked to stop. Offsets are committed only past rows the sink has
 * acknowledged, so a collector that has been waiting all night resumes from
 * exactly where it stopped.
 */

import { Batcher } from "./batch";
import type { CollectorConfig } from "./config";
import { Ingester } from "./ingest";
import { OffsetStore } from "./offsets";
import { listBareSessionDirs, listRunDirs, type RunDirEntry } from "./scan";
import { SeriesRebuilding } from "./sealed";
import { SinkAborted, type Sink } from "./sink";

export interface PassStats {
  /** Run directories seen. */
  seen: number;
  /** Of those, the ones that had something new. */
  ingested: number;
  trajectoryLines: number;
  episodicLines: number;
  states: number;
  moves: number;
  runs: number;
  totals: number;
}

export interface CollectorDeps {
  cfg: CollectorConfig;
  sink: Sink;
  offsets: OffsetStore;
  now?: () => number;
  chunkBytes?: number;
  log?: (msg: string) => void;
  /** Told after each pass `run` finishes without throwing: the sqlite store marks its first (`markFilled`). */
  onPass?: (stats: PassStats) => void;
}

/** A failing run's first wait before it is read again, doubling with each failure in a row. */
export const RUN_BACKOFF_MS = 30_000;
export const RUN_BACKOFF_MAX_MS = 30 * 60_000;

export class Collector {
  private readonly batcher: Batcher;
  private readonly ingester: Ingester;
  private readonly now: () => number;
  /** Each run's artefact signature at its last pass; a cheap "has it moved". */
  private readonly lastSeen = new Map<string, string>();
  /** Run ids already reported as living in two directories; logged once each. */
  private readonly reportedDuplicates = new Set<string>();
  /**
   * Runs whose last read failed with nothing of theirs moving since, and
   * when each may be read again (`RUN_BACKOFF_MS` doubling to
   * `RUN_BACKOFF_MAX_MS`). Only a cold run is held: the hold remembers the
   * run's signature, and any change to it (new bytes, a heartbeat) clears it,
   * so a live run is read again on the very next pass, as before, and a
   * cold one that fails the same way every pass is not refolded from its
   * start every five seconds nor its objects store's timeout spent every
   * pass. Bounded by the runs listed: a run no longer listed is dropped.
   */
  private readonly backoff = new Map<string, { failures: number; until: number; sig: string }>();

  constructor(private readonly deps: CollectorDeps) {
    this.now = deps.now ?? Date.now;
    this.batcher = new Batcher(deps.sink, deps.cfg.batchRows, deps.cfg.batchBytes);
    this.ingester = new Ingester({
      batcher: this.batcher,
      offsets: deps.offsets,
      now: this.now,
      ...(deps.chunkBytes === undefined ? {} : { chunkBytes: deps.chunkBytes }),
      log: deps.log ?? ((m: string) => console.log(m)),
      ...(deps.sink.keeps !== undefined ? { keeps: (t: string) => deps.sink.keeps!(t) } : {}),
    });
  }

  /** The count scanner a run's next re-derivation folds into (`Ingester.countScannerOf`), for a test or a probe. */
  countScannerOf(runId: string): ReturnType<Ingester["countScannerOf"]> {
    return this.ingester.countScannerOf(runId);
  }

  /** How many trace reads the ingester has made (`Ingester.traceReads`), for a test or a probe. */
  get traceReads(): number {
    return this.ingester.traceReads;
  }

  /** The totals scanner a run's next re-derivation folds into (`Ingester.totalsScannerOf`), for a test or a probe. */
  totalsScannerOf(runId: string): ReturnType<Ingester["totalsScannerOf"]> {
    return this.ingester.totalsScannerOf(runId);
  }

  /** A run's hold after failed reads (`backoff`), or undefined: for a test or a probe. */
  backoffOf(runId: string): { failures: number; until: number } | undefined {
    const h = this.backoff.get(runId);
    return h === undefined ? undefined : { failures: h.failures, until: h.until };
  }

  /** Forget what was read of one series (a run, or `<run-id>~<Character>`), in the offsets and in this process, so the next pass reads it whole. */
  forgetSeries(id: string): void {
    this.deps.offsets.forgetSeries(id);
    this.ingester.forgetSeries(id);
  }

  /** Forget every offset, so the next pass reads every run from byte zero. */
  replayFromZero(): void {
    this.deps.offsets.reset();
    this.lastSeen.clear();
  }

  async pass(): Promise<PassStats> {
    const stats: PassStats = {
      seen: 0,
      ingested: 0,
      trajectoryLines: 0,
      episodicLines: 0,
      states: 0,
      moves: 0,
      runs: 0,
      totals: 0,
    };
    const listed = new Set<string>();
    const log = this.deps.log ?? ((m: string) => console.log(m));
    const entries: RunDirEntry[] = listRunDirs(this.deps.cfg.runsDir, (runId, skipped, kept) => {
      if (this.reportedDuplicates.has(runId)) return;
      this.reportedDuplicates.add(runId);
      log(`collector: ${runId} exists twice; ingesting ${kept}, skipping ${skipped}`);
    });
    // A standalone wrath-mcp's sessions, each under its viewer id; a run directory of the same name wins.
    const store = this.deps.cfg.sessionStore;
    if (store !== null) {
      entries.push(
        ...listBareSessionDirs(store, new Set(entries.map((e) => e.runId)), (runId) => {
          if (this.reportedDuplicates.has(runId)) return;
          this.reportedDuplicates.add(runId);
          log(`collector: ${runId} is both a run and a stored session; ingesting the run`);
        }),
      );
    }
    for (const entry of entries) {
      stats.seen++;
      listed.add(entry.runId);
      let held = this.backoff.get(entry.runId);
      // Anything of the run moved (its bytes, its heartbeat): read again at once, whatever the hold said.
      if (held !== undefined && held.sig !== entry.sig) {
        this.backoff.delete(entry.runId);
        held = undefined;
      }
      if (held !== undefined && this.now() < held.until) continue;
      const before = this.lastSeen.get(entry.runId);
      if (before !== undefined && before === entry.sig) {
        /*
         * Nothing in this run has moved since the last pass, so there is
         * nothing to read. Its resumable scanners are kept through a quiet
         * stretch — a model can think for minutes — and dropped once the run
         * has been quiet for `SCANNER_QUIET_MS`.
         */
        this.ingester.forget(entry.runId);
        continue;
      }
      let r: Awaited<ReturnType<Ingester["ingestRun"]>>;
      try {
        r = await this.ingester.ingestRun(entry.runId, entry.dir, entry.archived);
      } catch (err) {
        if (err instanceof SinkAborted) throw err;
        this.batcher.discard();
        /*
         * One run's failure is that run's alone: the runs after it in this pass
         * are still read. Its offsets stand where they were committed, and it is
         * read again next pass. A sealed series that could not be restored has
         * been dropped from the store (`SeriesRebuilding`): its offsets go too,
         * so that next read is from its first byte.
         */
        if (err instanceof SeriesRebuilding) for (const id of err.series) this.forgetSeries(id);
        else {
          // Backed off, doubling: a run that keeps failing is not refolded from its start every pass.
          const failures = (held?.failures ?? 0) + 1;
          const wait = Math.min(RUN_BACKOFF_MS * 2 ** (failures - 1), RUN_BACKOFF_MAX_MS);
          this.backoff.set(entry.runId, { failures, until: this.now() + wait, sig: entry.sig });
          log(`collector: ${entry.runId} failed this pass (${err instanceof Error ? err.message : String(err)}); read again in ${Math.round(wait / 1000)} s, or as soon as it moves`);
        }
        this.ingester.forgetRun(entry.runId);
        this.lastSeen.delete(entry.runId);
        continue;
      }
      this.backoff.delete(entry.runId);
      this.lastSeen.set(entry.runId, entry.sig);
      const touched =
        r.trajectoryLines + r.episodicLines + r.states + r.moves > 0 || r.run || r.totals;
      if (touched) stats.ingested++;
      stats.trajectoryLines += r.trajectoryLines;
      stats.episodicLines += r.episodicLines;
      stats.states += r.states;
      stats.moves += r.moves;
      if (r.run) stats.runs++;
      if (r.totals) stats.totals++;
    }
    this.ingester.retainListed(listed);
    for (const id of this.backoff.keys()) if (!listed.has(id)) this.backoff.delete(id);
    await this.batcher.flushAll();
    return stats;
  }

  /** Poll until `signal` fires. One pass, sleep, repeat. */
  async run(signal: AbortSignal): Promise<void> {
    const log = this.deps.log ?? ((m: string) => console.log(m));
    while (!signal.aborted) {
      const started = this.now();
      try {
        const s = await this.pass();
        this.deps.onPass?.(s);
        // Sealing (the sqlite store's), after the pass's rows are committed and the file marked filled, and time-boxed.
        await this.deps.sink.afterPass?.(this.now());
        if (s.ingested > 0) {
          log(
            `collector: ${s.ingested}/${s.seen} runs, ${s.trajectoryLines} trajectory lines, ` +
              `${s.states} states, ${s.moves} moves, ${s.runs} run rows, ${s.totals} totals ` +
              `in ${this.now() - started}ms`,
          );
        }
      } catch (err) {
        if (err instanceof SinkAborted) return;
        // A pass that throws for any other reason must not end the service:
        // the offsets it did commit stand and the next pass picks up there.
        log(`collector: pass failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      await sleepUntil(this.deps.cfg.pollMs, signal);
    }
  }
}

function sleepUntil(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done(): void {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Open the offset store the collector's config names. */
export function openOffsets(cfg: CollectorConfig): OffsetStore {
  return new OffsetStore(cfg.stateDb);
}
