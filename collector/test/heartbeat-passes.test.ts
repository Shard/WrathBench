/**
 * A live run whose heartbeat moves and whose trace does not: the stack
 * rewrites `live.json` every two seconds for the life of a session, so every
 * live v1 run's directory changes on every pass, while its trace changes only
 * when something happens. A pass over such a run must read no trace and keep
 * its totals scanners, however long the trace has been quiet: an idle
 * character, or a parked fan-out member, costs a stat, not a refold. When the
 * trace does move, the pass reads on and adds only the new samples.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Trajectory } from "../../runner/src/trajectory";
import { writeFanoutRun } from "../../runner/test/fixtures/fanout";
import { recordDrain, traceOfReading, writeReadings } from "../../runner/test/fixtures/v1-session";
import { Collector } from "../src/collector";
import { readConfig } from "../src/config";
import { SCANNER_QUIET_MS } from "../src/ingest";
import { OffsetStore } from "../src/offsets";
import { memorySink } from "../src/sink";

const roots: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "collector-heartbeat-"));
  roots.push(d);
  return d;
};
afterAll(() => {
  for (const d of roots) rmSync(d, { recursive: true, force: true });
});

const T0 = 1_762_000_000_000;

/** Every file under `dir`'s session records set to `ms`, as a trace last written then would be. */
function ageSessions(dir: string, ms: number): void {
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else utimesSync(p, ms / 1000, ms / 1000);
    }
  };
  walk(dir);
}

/** A heartbeat: `live.json` rewritten now, nothing else. */
function beat(liveJson: string, ms: number): void {
  writeFileSync(liveJson, JSON.stringify({ at: ms }));
  utimesSync(liveJson, ms / 1000, ms / 1000);
}

describe("heartbeat-only passes", () => {
  test("a quiet long trace and a parked fan-out character: no trace read, the same scanners, no samples, pass after pass", async () => {
    const runsDir = tmp();
    // A single run with a long trace, its session left open.
    const dir = join(runsDir, "long");
    const traj = new Trajectory(dir, { now: () => T0 });
    await traj.writeMeta({ runId: "long", harnessVersion: "h", startedAt: T0, config: { runId: "long", driver: "openai", model: "m", race: 1, class: 1, character: "Beatwick" } as never });
    traj.append({ t: "request", turn: 1, ts: T0 + 100, messages: [{ role: "user", content: "go" }] });
    traj.close();
    const session = writeReadings(
      dir,
      Array.from({ length: 2_000 }, (_, i) => ({ ts: T0 + i * 30_000, level: 1 + (i >> 8), xp: i, map: 0, x: i, y: i, z: 1, money: i })),
    );
    // A fan-out run whose characters' sessions stay open (parked).
    const fan = await writeFanoutRun(runsDir, { runId: "parked", closed: false });

    const clock = { now: Date.now() };
    const sink = memorySink();
    const offsets = new OffsetStore(join(tmp(), "offsets.sqlite"));
    const collector = new Collector({ cfg: readConfig({ runsDir, sessionStore: null }), sink, offsets, now: () => clock.now, log: () => {} });
    await collector.pass();
    const states = (): number => (sink.tables.get("states") ?? []).length;
    const added = states();
    expect(added).toBeGreaterThan(1_000);
    const reads = collector.traceReads;
    const scanners = [collector.totalsScannerOf("long"), collector.totalsScannerOf("parked")];
    expect(scanners.every((s) => s !== undefined)).toBe(true);

    // Long past the quiet window for the traces; the heartbeats still move.
    ageSessions(join(dir, "session"), clock.now - 3 * SCANNER_QUIET_MS);
    ageSessions(join(fan, "sessions"), clock.now - 3 * SCANNER_QUIET_MS);
    for (let i = 0; i < 5; i++) {
      clock.now += SCANNER_QUIET_MS;
      beat(join(dir, "session", "live.json"), clock.now);
      for (const c of ["Alfa", "Bravo"]) beat(join(fan, "sessions", c, "live.json"), clock.now);
      const t0 = performance.now();
      await collector.pass();
      expect(performance.now() - t0).toBeLessThan(1_000);
      expect(collector.traceReads, `pass ${i}`).toBe(reads);
      expect(states(), `pass ${i}`).toBe(added);
      expect([collector.totalsScannerOf("long"), collector.totalsScannerOf("parked")], `pass ${i}`).toEqual(scanners);
    }

    // The trace moves: read on, the new sample alone added.
    clock.now += 5_000;
    session.clock.now = T0 + 2_000 * 30_000;
    const t = traceOfReading({ ts: T0 + 2_000 * 30_000, level: 30, xp: 1, map: 0, x: 9, y: 9, z: 1, money: 9 });
    session.writer.ingest(recordDrain({ trace: t.trace, dict: t.dict }));
    beat(join(dir, "session", "live.json"), clock.now);
    await collector.pass();
    expect(collector.traceReads).toBe(reads + 1);
    expect(states()).toBe(added + 1);
    offsets.close();
  }, 60_000);
});
