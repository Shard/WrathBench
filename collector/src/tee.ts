/**
 * The tee: one collector process feeding ClickHouse and, beside it, the
 * sqlite store (`WRATHBENCH_STORE_TEE_DB`), so a deployment can compare the
 * two (`bun wb store compare`) before it switches its readers over.
 *
 * Two lanes, not one sink with two ends. Each store has its own offsets
 * (ClickHouse's in `WRATHBENCH_COLLECTOR_DB`, the file's in the file), so
 * each is exactly as correct as it would be alone: a file added to a
 * deployment whose ClickHouse is long caught up is filled from the first byte
 * of every run, and a lane that fails resumes from what it committed, which
 * one shared offset could promise neither store. The price is that a run's
 * files are read once per lane.
 *
 * The ClickHouse lane is the collector as it always was, on the main thread.
 * The sqlite lane runs in a worker (`tee-worker.ts`), so its synchronous work
 * (a long trace's fold, its write transactions) never holds the ClickHouse
 * lane's event loop, and anything it throws ends that thread alone. Here, the
 * main thread watches it: an ending it did not ask for is logged and the lane
 * started again after a backoff, from the offsets in its file; a lease taken
 * by another collector sends it back to standing by. Nothing it does can stop
 * or slow ClickHouse's ingestion but the process's own memory and CPU, which
 * the two lanes share.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { hostname } from "node:os";
import type { CollectorConfig } from "./config";
import type { LaneEnd } from "./sqlite-lane";
import { LEASE_BEAT_MS } from "./sqlite-store";
import type { TeeReply, TeeRequest } from "./tee-worker";

export interface TeeOptions {
  path: string;
  cfg: CollectorConfig;
  once: boolean;
  replay: boolean;
  signal: AbortSignal;
  log: (msg: string) => void;
  /** The worker's module; a test points it at a stand-in. */
  workerUrl?: URL;
  /** First and longest wait before the lane is started again after a failure. */
  backoffMs?: { first: number; max: number };
  /** How long a stopping lane gets to release its lease before its thread is ended. */
  stopGraceMs?: number;
}

/** 15 s, doubling to five minutes: a lane that fails at once on every start logs a line every five minutes, not a stream. */
export const TEE_BACKOFF = { first: 15_000, max: 5 * 60_000 };
/**
 * The tee lane's own batch bounds, under the ClickHouse lane's: it shares the
 * process's memory with a lane that must not run out, so it holds less in
 * flight. It reads one run at a time, as every lane does, so its peak follows
 * the largest single run plus one batch, never the size of the tree.
 */
export const TEE_BATCH = { rows: 500, bytes: 2 * 1024 * 1024 };

/** The tee lane's config: the collector's, its batches held to `TEE_BATCH`. */
export function teeLaneConfig(cfg: CollectorConfig): CollectorConfig {
  return { ...cfg, batchRows: Math.min(cfg.batchRows, TEE_BATCH.rows), batchBytes: Math.min(cfg.batchBytes, TEE_BATCH.bytes) };
}

/** A lane that ran this long before it ended starts its backoff afresh. */
const HEALTHY_MS = 10 * 60_000;

type Outcome = { kind: "reply"; reply: TeeReply } | { kind: "crashed"; why: string };

function describe(o: Outcome): string {
  if (o.kind === "crashed") return o.why;
  if (o.reply.type === "failed") return `it threw: ${o.reply.why.split("\n")[0]}`;
  const end: LaneEnd = o.reply.end;
  if (end.kind === "refused") return end.why;
  if (end.kind === "lost") return "another collector took its writer lease";
  return end.kind;
}

/** One lane in one worker, until it ends or `signal` stops it. */
async function laneOnce(o: TeeOptions, replay: boolean): Promise<Outcome> {
  // `smol`: a heap that collects sooner, for a thread whose memory is the ClickHouse lane's too.
  const worker = new Worker(o.workerUrl ?? new URL("./tee-worker.ts", import.meta.url), { smol: true });
  const ended = new Promise<Outcome>((resolve) => {
    worker.onmessage = (e: MessageEvent<TeeReply>) => resolve({ kind: "reply", reply: e.data });
    worker.onerror = (e: ErrorEvent) => resolve({ kind: "crashed", why: `its thread failed: ${e.message}` });
    worker.addEventListener("close", () => resolve({ kind: "crashed", why: "its thread exited" }));
  });
  // Told to stop, the lane gets a grace to release its lease; past it, its thread is ended regardless.
  const overdue = new Promise<Outcome>((resolve) => {
    const late = (): void => void setTimeout(() => resolve({ kind: "crashed", why: "it did not stop in time" }), o.stopGraceMs ?? 20_000);
    if (o.signal.aborted) late();
    else o.signal.addEventListener("abort", late, { once: true });
  });
  const stop = (): void => worker.postMessage({ type: "stop" } satisfies TeeRequest);
  o.signal.addEventListener("abort", stop, { once: true });
  worker.postMessage({ type: "start", path: o.path, cfg: teeLaneConfig(o.cfg), once: o.once, replay } satisfies TeeRequest);
  if (o.signal.aborted) stop();
  let outcome: Outcome | undefined;
  try {
    outcome = await Promise.race([ended, overdue]);
    return outcome;
  } finally {
    o.signal.removeEventListener("abort", stop);
    worker.terminate();
    /*
     * A thread ended from here never ran its `finally`, so its lease would
     * stand for `LEASE_MS`: give it up for it. The worker writes as this
     * process (`WriterLease`'s holder is host and pid), so only a lease this
     * process holds is released.
     */
    if ((outcome === undefined || outcome.kind === "crashed") && !releaseLeaseOf(o.path)) {
      o.log(`collector (sqlite tee): its writer lease on ${o.path} could not be given up at once; it lapses by itself`);
    }
  }
}

/**
 * Give up this process's writer lease on a store file, if it holds one;
 * nothing else is touched. Runs on the ClickHouse lane's thread, so it never
 * waits: a worker that died mid-transaction can leave the file locked by a
 * connection of this same process for as long as it lives, and a busy wait
 * here would stall ClickHouse's ingestion behind it. One try with a 50 ms
 * busy timeout; false when the file was locked, and the lease then lapses by
 * itself (`LEASE_MS`), as a killed collector's does.
 */
export function releaseLeaseOf(path: string, holder = `${hostname()}:${process.pid}`): boolean {
  try {
    if (!existsSync(path)) return true;
    const db = new Database(path);
    try {
      db.exec(`PRAGMA busy_timeout = ${RELEASE_BUSY_MS}`);
      if (db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'writer'").get() === null) return true;
      db.query("DELETE FROM writer WHERE id = 1 AND holder = ?").run(holder);
      return true;
    } finally {
      db.close();
    }
  } catch (e) {
    // Locked (SQLITE_BUSY): left to lapse. Anything else: nothing to give up, or the file is gone.
    return !/locked|busy/i.test(e instanceof Error ? e.message : String(e));
  }
}

/** How long `releaseLeaseOf` waits on a locked file: a moment, never the lane's loop. */
const RELEASE_BUSY_MS = 50;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) return resolve();
    const t = setTimeout(done, ms);
    function done(): void {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * Run the sqlite lane until `signal` (the service) or for its one pass
 * (`once`). True when the lane did what it was asked: stopped when told, or
 * finished its pass. In the service it never gives up: every ending it was
 * not asked for is one log line and a restart.
 */
export async function runTee(o: TeeOptions): Promise<boolean> {
  const backoff = o.backoffMs ?? TEE_BACKOFF;
  let wait = backoff.first;
  let replay = o.replay;
  for (;;) {
    const started = Date.now();
    const outcome = await laneOnce(o, replay);
    // A replay is the first start's alone: a restart resumes from what the lane committed.
    replay = false;
    if (outcome.kind === "reply" && outcome.reply.type === "end") {
      const end = outcome.reply.end;
      if (end.kind === "done") {
        const s = end.stats;
        o.log(`collector (sqlite tee): pass over ${s.seen} runs — ${s.states} states, ${s.moves} moves, ${s.runs} run rows, ${s.totals} totals`);
        return true;
      }
      if (end.kind === "stopped" && o.signal.aborted) return true;
    }
    if (o.once) {
      o.log(`collector (sqlite tee): the pass did not finish: ${describe(outcome)}`);
      return false;
    }
    if (o.signal.aborted) return true;
    if (Date.now() - started >= HEALTHY_MS) wait = backoff.first;
    const lost = outcome.kind === "reply" && outcome.reply.type === "end" && outcome.reply.end.kind === "lost";
    // A lost lease is another collector writing: back to standing by at the lease's own pace.
    const delay = lost ? LEASE_BEAT_MS : wait;
    o.log(`collector (sqlite tee): stopped (${describe(outcome)}); ClickHouse carries on; starting it again in ${Math.round(delay / 1000)}s`);
    if (!lost) wait = Math.min(backoff.max, wait * 2);
    await sleep(delay, o.signal);
    if (o.signal.aborted) return true;
  }
}
