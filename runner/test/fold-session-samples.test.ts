/**
 * `foldSessionSamples` and `tailBySegment`, the collector's segment-at-a-time
 * reads of a session record, against the whole-stream reads they stand in for:
 * the same samples (seq included) as `sessionSamplesRead`, the same rows and
 * cursor as `SessionReader.tail`, whether read in one go or carried on from a
 * fold or a cursor kept between writes.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionReader, type TraceDict } from "@wrathbench/mcp/record";
import { foldSessionSamples, sessionSamplesRead, tailBySegment, type SampleFold } from "../src/run-reader";
import type { StateSample } from "../src/trace-samples";
import { openTestSession, recordDrain, recordedMove, traceOfReading } from "./fixtures/v1-session";

const roots: string[] = [];
afterAll(() => {
  for (const d of roots) rmSync(d, { recursive: true, force: true });
});

const T0 = 1_762_000_000_000;
/** A run whose session spans many five-minute trace segments, written a drain at a time. */
function writeLong(drains: number, perDrain: number): { dir: string; session: ReturnType<typeof openTestSession> } {
  const dir = mkdtempSync(join(tmpdir(), "fold-samples-"));
  roots.push(dir);
  const session = openTestSession(dir, T0);
  appendDrains(session, 0, drains, perDrain);
  return { dir, session };
}
function appendDrains(session: ReturnType<typeof openTestSession>, from: number, drains: number, perDrain: number): void {
  for (let d = from; d < from + drains; d++) {
    const trace = [];
    const items: NonNullable<TraceDict["items"]> = [];
    const moves = [];
    for (let i = 0; i < perDrain; i++) {
      const j = d * perDrain + i;
      const ts = T0 + j * 40_000;
      const t = traceOfReading({ ts, level: 1 + (j >> 4), xp: j * 7, map: 0, x: j, y: 2 * j, z: 1, money: j, quests: j >> 3, carried: [[0, 2000 + (j % 5), 1 + (j % 3), `Thing ${j % 5}`, 1]] });
      trace.push(...t.trace);
      items.push(...(t.dict.items ?? []));
      moves.push(recordedMove({ ts, moveId: j, map: 0, x: j, y: 0, z: 0 }));
    }
    session.clock.now = T0 + (d + 1) * perDrain * 40_000;
    session.writer.ingest(recordDrain({ trace, dict: { items }, moves }));
  }
}

function drain(fold?: SampleFold, sessionDir?: string, dir?: string): { samples: StateSample[]; end: { fold: SampleFold; stat: string | null; complete: boolean } } {
  const samples: StateSample[] = [];
  const read = foldSessionSamples(sessionDir!, dir!, fold);
  for (;;) {
    const step = read.next();
    if (step.done === true) return { samples, end: step.value };
    samples.push(...step.value);
  }
}

describe("folding a trace a segment at a time", () => {
  test("gives every sample sessionSamplesRead gives, in order, with the same seq, over many segments", () => {
    const { dir, session } = writeLong(12, 30);
    expect(session.reader.segments("trace").length).toBeGreaterThan(5);
    const whole = sessionSamplesRead(session.dir, dir);
    const { samples, end } = drain(undefined, session.dir, dir);
    expect(samples.length).toBeGreaterThan(100);
    expect(samples).toEqual(whole.samples);
    expect(end.fold.count).toBe(samples.length);
    expect(end.stat).toBe(whole.stat);
    expect(end.complete).toBe(true);
  });

  test("a fold carried across writes yields only what is new, and the whole is the same", () => {
    const { dir, session } = writeLong(4, 30);
    const first = drain(undefined, session.dir, dir);
    appendDrains(session, 4, 5, 30);
    const second = drain(first.end.fold, session.dir, dir);
    expect(second.samples.length).toBeGreaterThan(0);
    expect(second.samples[0]!.seq).toBe(first.samples.length + 1);
    // A fresh read of a fresh reader (no memo shared with the one above).
    const fresh = drain(undefined, session.dir, dir);
    expect([...first.samples, ...second.samples]).toEqual(fresh.samples);
  });
});

describe("tailing a stream a segment at a time", () => {
  test("the rows and the cursor of SessionReader.tail, from the start and from a kept cursor", () => {
    const { session } = writeLong(10, 20);
    const reader = new SessionReader(session.dir);
    const gather = (cursor?: { segment: string; offset: number }) => {
      const rows: unknown[] = [];
      const read = tailBySegment(reader, "calls", cursor);
      for (;;) {
        const step = read.next();
        if (step.done === true) return { rows, cursor: step.value.cursor, complete: step.value.complete };
        rows.push(...step.value.rows);
      }
    };
    const whole = reader.tail("calls");
    const all = gather();
    expect(all.rows).toEqual(whole.rows);
    expect(all.cursor).toEqual(whole.cursor);
    expect(all.complete).toBe(true);
    appendDrains(session, 10, 3, 20);
    const more = reader.tail("calls", whole.cursor);
    const next = gather(all.cursor);
    expect(next.rows).toEqual(more.rows);
    expect(next.cursor).toEqual(more.cursor);
  });
});
