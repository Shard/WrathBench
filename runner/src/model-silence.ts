/**
 * A model that went quiet: one `model_silence` record on the trajectory for
 * every stretch longer than `MODEL_SILENCE_MS` in which the model said
 * nothing while nothing of the harness's was outstanding. An operator record
 * only: nothing here is sent to the model, nothing waits on it, and no wake,
 * hint or timing follows from it.
 *
 * It exists because a request that never came back looks, after the fact,
 * like a model that thought for a long time. The codex CLI's stream idle
 * timeout is 300 s, its first websocket retry prints nothing, and a codex
 * driver turn is one usage tally however long it ran, so a party run's one
 * turn cannot tell a dead stream from silent reasoning. This record says when
 * the model went quiet, for how long, after what, what ended it and how many
 * retry notices the CLI printed inside it; on codex the driver adds what the
 * CLI's own rollout holds of the gap (`silenceOfRolloutLines`).
 *
 * The rule, the same on every driver that feeds it:
 *
 * - The clock runs only while a turn is in flight (the request is written)
 *   and no tool call is: a tool call in flight, `yield` among them, is the
 *   harness's time, and so are the turn-end sleep and anything else between
 *   turns.
 * - It starts when the harness hands the model something (the request, a tool
 *   result that leaves no other call in flight) and restarts at every piece
 *   of the model's own output.
 * - It ends at the model's next output, its next tool call, the turn's end, or
 *   the harness stopping the turn; a CLI's retry notice is not output, so it
 *   is counted on the silence instead of ending it.
 *
 * What "output" is depends on what each CLI streams, and the record says
 * which: claude-code streams every token (`stream_event`), so a silence there
 * is a stream with no bytes on it (or the CLI compacting, which its
 * `compact_boundary` names as the end); codex exec prints whole items only, so
 * a codex silence also covers reasoning it never prints, its compactions and
 * the CLI's own tools (code mode's `exec` and `wait`), which the rollout
 * fields tell apart.
 *
 * The threshold, 120 s, is a constant and not config. Every request that hit
 * the codex CLI's 300 s timeout is past it whatever the retry did after (the
 * gaps seen on codex ran 310–403 s, with none between 240 and 300 s), and
 * ordinary requests' long tail is past it too (claude-code's reach 210 s), on
 * purpose: those are the population a dead stream is told apart from. It is
 * above the 100 s a code-mode `wait` was seen to ask for.
 */

/** How long the model must have said nothing, with nothing of the harness's outstanding, for a silence to be recorded. */
export const MODEL_SILENCE_MS = 120_000;

/**
 * What ended a silence: a tool call (`call` is its `tool_call` record's number,
 * where the harness served it), the model's output, the CLI saying something
 * that is not a retry (an error), the turn's own end, or the harness stopping
 * the turn (`stopped`). `name` is the event or item, as the CLI named it.
 */
export interface SilenceEnd {
  kind: "tool_call" | "output" | "cli" | "turn_end" | "stopped";
  name?: string;
  call?: number;
}

/** A silence as it closed: what a driver's detail reads from. */
export interface SilenceSpan {
  start: number;
  end: number;
}

export interface ModelSilenceOptions {
  append: (record: { t: string; [key: string]: unknown }) => void;
  now?: () => number;
  /** `MODEL_SILENCE_MS` unless a test says otherwise. */
  thresholdMs?: number;
  /**
   * A driver's own reading of the gap, merged into the record (codex: the
   * rollout's). Called as the silence closes, to fix what it reads (codex: the
   * thread it was on); the read it returns runs `detailDelayMs` later, off the
   * path that handles the model's next event, so the CLI has written what it
   * writes about the response that ended it. `settle` runs it at once.
   */
  detail?: (span: SilenceSpan) => () => Promise<Record<string, unknown>>;
  detailDelayMs?: number;
}

/**
 * The tracker one episode feeds. Every method is synchronous and cheap (a
 * clock read and a compare), so it can sit on the per-token path; only a
 * silence past the threshold appends, and only a driver's `detail` does any
 * reading, later.
 */
export class ModelSilence {
  private readonly now: () => number;
  private readonly thresholdMs: number;
  /** A turn is in flight: the request is written and its end not yet seen. */
  private active = false;
  private inFlight = 0;
  private turn = 0;
  /** The open silence, if the clock is running. */
  private open: { start: number; after: string; retries: number } | null = null;
  private readonly waiting = new Set<() => void>();
  private readonly pending = new Set<Promise<void>>();

  constructor(private readonly o: ModelSilenceOptions) {
    this.now = o.now ?? Date.now;
    this.thresholdMs = o.thresholdMs ?? MODEL_SILENCE_MS;
  }

  /** The turn's request is written: the model has it. */
  requestSent(turn: number): void {
    this.turn = turn;
    this.active = true;
    this.inFlight = 0;
    this.start("request");
  }

  /** The model said something: whatever was open ends here, and the clock starts again from it. */
  heard(end: SilenceEnd): void {
    this.close(end);
    if (this.active && this.inFlight === 0) this.start("output");
  }

  /** A CLI's retry notice: counted on the open silence, which it does not end. */
  retry(): void {
    if (this.open !== null) this.open.retries++;
  }

  /** A tool call reached the harness: the model's act, and the harness's time until it is answered. */
  toolStarted(name: string, call?: number): void {
    this.close({ kind: "tool_call", name, ...(call !== undefined ? { call } : {}) });
    this.inFlight++;
  }

  /** A tool call was answered: with none left in flight, the model has the next move. */
  toolEnded(name: string): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    if (this.active && this.inFlight === 0) this.start(`tool_result:${name}`);
  }

  /** The turn is over, by its own end or the harness's: the time until the next request is the harness's. */
  turnEnded(end: SilenceEnd): void {
    this.close(end);
    this.active = false;
    this.inFlight = 0;
  }

  /** Every record still waiting on its driver's detail, read now and appended. Never throws. */
  async settle(): Promise<void> {
    for (const run of [...this.waiting]) run();
    await Promise.all([...this.pending]);
  }

  private start(after: string): void {
    this.open = { start: this.now(), after, retries: 0 };
  }

  private close(end: SilenceEnd): void {
    const open = this.open;
    this.open = null;
    if (open === null) return;
    const at = this.now();
    const durationMs = at - open.start;
    if (durationMs < this.thresholdMs) return;
    const record = { t: "model_silence", turn: this.turn, start: open.start, end: at, durationMs, after: open.after, endedBy: end, retries: open.retries };
    let read: (() => Promise<Record<string, unknown>>) | undefined;
    try {
      read = this.o.detail?.({ start: open.start, end: at });
    } catch {
      read = undefined;
    }
    if (read === undefined) {
      this.o.append(record);
      return;
    }
    const readDetail = read;
    let ran = false;
    const run = (): void => {
      if (ran) return;
      ran = true;
      clearTimeout(timer);
      this.waiting.delete(run);
      const p = Promise.resolve()
        .then(readDetail)
        .then(
          (d) => this.o.append({ ...record, ...d }),
          () => this.o.append(record),
        )
        .catch(() => undefined)
        .finally(() => this.pending.delete(p));
      this.pending.add(p);
    };
    const timer = setTimeout(run, this.o.detailDelayMs ?? 0);
    (timer as { unref?: () => void }).unref?.();
    this.waiting.add(run);
  }
}
