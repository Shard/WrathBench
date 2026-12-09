/**
 * The sqlite store (spike) against the in-memory twin: the same collector
 * pass over the same runs, read back through both `RunStore`s, must give the
 * same answer for every method.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Collector } from "../../collector/src/collector";
import { readConfig } from "../../collector/src/config";
import { OffsetStore } from "../../collector/src/offsets";
import { openStoreForWrite, sqliteSink } from "../../collector/src/sqlite-store";
import { readRunRow } from "../../runner/src/run-reader";
import { Trajectory } from "../../runner/src/trajectory";
import { writeLegacy05Moves, writeLegacy05Run } from "../../runner/test/fixtures/legacy05-writer";
import { openTestSession, recordDrain, recordedMove } from "../../runner/test/fixtures/v1-session";
import { localRunStore, type RunStore } from "../clickhouse";
import { sqliteRunStore } from "../sqlite-store";

const roots: string[] = [];
afterAll(() => {
  for (const d of roots) rmSync(d, { recursive: true, force: true });
});

function writeRun(runsDir: string, runId: string, v1 = false): string {
  const dir = join(runsDir, runId);
  let clock = 1_000_000;
  const traj = new Trajectory(dir, { now: () => clock++ });
  traj.writeMeta({
    runId,
    harnessVersion: "h",
    startedAt: 1_000_000,
    config: { runId, driver: "openai", model: "a-model", race: 3, class: 1 } as never,
  });
  traj.setCharacter(runId, "Brakk");
  traj.append({ t: "response", turn: 1, ts: 1_000_200, usage: { prompt_tokens: 10, completion_tokens: 5 } });
  traj.setTermination(runId, "episode-elapsed" as never, "done");
  traj.close();
  if (!v1) {
    writeLegacy05Run(dir, readRunRow(dir, runId)!, [
      { ts: 1_000_300, level: 3, xp: 900, map: 0, x: 1, y: 2, z: 3, money: 0, questsCompleted: 2, turn: 1 },
      { ts: 1_000_301, level: 4, xp: 120, map: 0, x: 4, y: 5, z: 6, money: 71, turn: 2, items: [{ name: "Invented Jerky", count: 4, equipped: false }] },
      { ts: 1_000_302, level: 0, xp: 5, map: 0, x: 4, y: 5, z: 6, turn: 3 },
    ]);
    writeLegacy05Moves(dir, runId, [
      { ts: clock++, moveId: 1, map: 0, x: 7, y: 8, z: 9 },
      { ts: clock++, moveId: 1, map: 0, x: 7, y: 8, z: 9, status: "arrived" },
    ]);
  }
  return dir;
}

async function bothStores(runsDir: string): Promise<{ mem: RunStore; sql: RunStore }> {
  const root = mkdtempSync(join(tmpdir(), "viewer-sqlite-"));
  roots.push(root);
  const path = join(root, "store.sqlite");
  const db = openStoreForWrite(path);
  const offsets = new OffsetStore(path);
  await new Collector({ cfg: readConfig({ runsDir, stateDb: path, sessionStore: null }), sink: sqliteSink(db), offsets, log: () => {} }).pass();
  offsets.close();
  db.close();
  return { mem: localRunStore(runsDir), sql: sqliteRunStore(path) };
}

/** Rows as both stores mean them: `ingested_at` is each pass's own clock, and `items` is not a series column (the ClickHouse store selects without it too). */
const strip = <T extends object>(r: T): Partial<T> => {
  const { ingested_at: _i, items: _t, ...rest } = r as T & { ingested_at?: unknown; items?: unknown };
  return rest as Partial<T>;
};
const byId = <T extends { run_id: string }>(rows: T[]): Partial<T>[] => [...rows].sort((a, b) => a.run_id.localeCompare(b.run_id)).map(strip);
const rows = <T extends object>(r: T[]): Partial<T>[] => r.map(strip);
const sortedMap = <V>(m: Map<string, V>): [string, V][] => [...m.entries()].sort(([a], [b]) => a.localeCompare(b));

describe("the sqlite store reads back what the in-memory twin holds", async () => {
  const runsDir = mkdtempSync(join(tmpdir(), "viewer-sqlite-runs-"));
  roots.push(runsDir);
  writeRun(runsDir, "run-a");
  writeRun(join(runsDir, "archive"), "run-old");
  const v1 = writeRun(runsDir, "run-v1", true);
  const { writer } = openTestSession(v1, 1_000_500);
  writer.ingest(recordDrain({ moves: [recordedMove({ ts: 1_000_400, moveId: 1, map: 0, x: 7, y: 8, z: 9 })] }));
  await writer.close();
  const { mem, sql } = await bothStores(runsDir);
  const ids = ["run-a", "run-old", "run-v1", "run-nothing"];

  test("whole-table reads", async () => {
    expect(byId(await sql.runRows())).toEqual(byId(await mem.runRows()));
    expect(byId(await sql.totalsRows())).toEqual(byId(await mem.totalsRows()));
    expect(byId(await sql.runListing())).toEqual(byId(await mem.runListing()));
    expect(byId(await sql.factRows())).toEqual(byId(await mem.factRows()));
  });

  test("latest readings, corpus-wide and per run", async () => {
    expect(sortedMap(await sql.latestStates())).toEqual(sortedMap(await mem.latestStates()));
    expect(sortedMap(await sql.latestReadings())).toEqual(sortedMap(await mem.latestReadings()));
    expect(sortedMap(await sql.latestReadingsOf(ids))).toEqual(sortedMap(await mem.latestReadingsOf(ids)));
    for (const id of ids) expect(await sql.latestState(id)).toEqual(await mem.latestState(id));
    expect((await sql.latestState("run-a"))?.level).toBe(4);
  });

  test("per-run rows and series", async () => {
    for (const id of ids) {
      const [a, b] = [await sql.runRow(id), await mem.runRow(id)];
      expect(a === null ? null : strip(a)).toEqual(b === null ? null : strip(b));
      const [c, d] = [await sql.totalsRow(id), await mem.totalsRow(id)];
      expect(c === null ? null : strip(c)).toEqual(d === null ? null : strip(d));
      expect(rows(await sql.stateRows(id))).toEqual(rows(await mem.stateRows(id)));
      expect(await sql.stateItemRows(id)).toEqual(await mem.stateItemRows(id));
      expect(rows(await sql.moveRows(id))).toEqual(rows(await mem.moveRows(id)));
    }
    const bulk = (m: Map<string, object[]>) => sortedMap(m).map(([k, v]) => [k, rows(v)]);
    expect(bulk(await sql.stateRowsByRun(ids))).toEqual(bulk(await mem.stateRowsByRun(ids)));
  });
});

describe("the latest row keeps the (ts, seq) rule whatever order rows arrive in", () => {
  test("a later batch with an older sample does not overwrite a newer reading", async () => {
    const root = mkdtempSync(join(tmpdir(), "viewer-sqlite-latest-"));
    roots.push(root);
    const path = join(root, "store.sqlite");
    const db = openStoreForWrite(path);
    const sink = sqliteSink(db);
    const row = (ts: number, seq: number, o: Record<string, unknown>) => ({ run_id: "r", ts, seq, items: "", ...o });
    await sink.insert("states", [row(20, 2, { level: 5, xp: 50, money: 9 })]);
    await sink.insert("states", [row(10, 1, { level: 4, xp: 40, money: 3, quests_completed: 1 }), row(20, 1, { level: 0, xp: 1 })]);
    db.close();
    expect(await sqliteRunStore(path).latestState("r")).toEqual({ level: 5, xp: 50, money: 9, questsCompleted: 1, items: "" });
  });
});
