/**
 * `bun wb store compare` (infra/store-compare.ts): two stores that hold the
 * same rows give the same bytes on every route it builds; a store that holds
 * a different row is named at the first path where the bodies part; a store
 * that moves between builds is reported as moving, not as different; and the
 * runs it picks include the longest single run and the newest fan-out run.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Collector } from "../collector/src/collector";
import { readConfig } from "../collector/src/config";
import { OffsetStore } from "../collector/src/offsets";
import { markFilled, openStoreForWrite, sqliteSink, WriterLease } from "../collector/src/sqlite-store";
import { Trajectory } from "../runner/src/trajectory";
import { FANOUT_RUN, writeFanoutRun } from "../runner/test/fixtures/fanout";
import { recordDrain, recordedMove, writeReadings } from "../runner/test/fixtures/v1-session";
import { firstDifference, firstTextDifference, normalizeBody } from "../viewer/body-compare";
import { localRunStore, type RunStore, type RunTableRow } from "../viewer/clickhouse";
import { sqliteRunStore } from "../viewer/sqlite-store";
import { comparePod, type CollectorDeployment } from "./store-compare-pod";
import { BUILD_BYTES_PER_ROW, buildCostOf, cgroupHeadroom, compareRoutes, fromFilesWhy, isEmptyBody, LISTING_ROUTES, pickRuns, runRoutes, seriesCountsOf, type RouteOutcome } from "./store-compare";

const roots: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "store-compare-"));
  roots.push(d);
  return d;
};
afterAll(() => {
  for (const d of roots) rmSync(d, { recursive: true, force: true });
});

async function writeV1(runsDir: string, runId: string, readings: number): Promise<void> {
  const dir = join(runsDir, runId);
  const traj = new Trajectory(dir, { now: () => 1_000_000 });
  traj.writeMeta({ runId, harnessVersion: "h", startedAt: 1_000_000, config: { runId, driver: "openai", model: "m", race: 1, class: 1, character: "Cmpwick" } as never });
  traj.append({ t: "request", turn: 1, ts: 1_000_100, messages: [{ role: "user", content: "x".repeat(readings * 50) }] });
  traj.setTermination(runId, "episode-elapsed" as never, "done");
  traj.close();
  const s = writeReadings(
    dir,
    Array.from({ length: readings }, (_, i) => ({ ts: 1_000_400 + i * 60_000, level: 2 + i, xp: 10 * i, map: 0, x: i, y: i, z: 1, money: i })),
  );
  s.writer.ingest(recordDrain({ moves: [recordedMove({ ts: 1_000_410, moveId: 1, map: 0, x: 7, y: 8, z: 9 })] }));
  await s.writer.close();
}

const RUNS = tmp();
await writeV1(RUNS, "cmp-short", 2);
await writeV1(RUNS, "cmp-long", 6);
await writeFanoutRun(RUNS, { closed: true });
const SQL = join(tmp(), "store.sqlite");
{
  const db = openStoreForWrite(SQL);
  const lease = new WriterLease(db);
  lease.tryAcquire();
  const offsets = new OffsetStore(SQL);
  await new Collector({ cfg: readConfig({ runsDir: RUNS, stateDb: SQL, sessionStore: null }), sink: sqliteSink(db, lease), offsets, log: () => {} }).pass();
  markFilled(db, Date.now());
  offsets.close();
  lease.release();
  db.close();
}

async function compare(a: RunStore, b: RunStore, routes: string[], retries = 0): Promise<RouteOutcome[]> {
  const out: RouteOutcome[] = [];
  await compareRoutes({ runsDir: RUNS, a, b, names: ["twin", "sqlite"], routes, retries, waitMs: 1, report: (r) => out.push(r) });
  return out;
}

describe("the comparison", () => {
  test("the in-memory twin and the sqlite file give the same bytes on every route it builds", async () => {
    const runs = pickRuns(await localRunStore(RUNS).runRows(), RUNS, [], 4);
    const routes = [...LISTING_ROUTES, ...runs.flatMap((id) => runRoutes(RUNS, id))];
    expect(routes).toContain(`/api/run/${encodeURIComponent(`${FANOUT_RUN}~Alfa`)}/track`);
    const out = await compare(localRunStore(RUNS), sqliteRunStore(SQL), routes);
    expect(out.filter((r) => r.kind === "different" || r.kind === "moving")).toEqual([]);
    expect(out.filter((r) => r.kind === "same").length).toBeGreaterThan(0);
    expect(out).toHaveLength(routes.length);
  });

  test("a row one store holds differently is named at the first path where the bodies part", async () => {
    const real = sqliteRunStore(SQL);
    const off: RunStore = { ...real, stateRows: async (id) => (await real.stateRows(id)).map((r, i) => (i === 1 ? { ...r, level: 99 } : r)) };
    const [r] = await compare(localRunStore(RUNS), off, ["/api/run/cmp-long/track"]);
    expect(r).toMatchObject({ kind: "different", status: [200, 200] });
    expect(r?.kind === "different" && r.path).toMatch(/^\$\.points\[1\]/);
  });

  test("a store that moves between two builds is moving, not different", async () => {
    const real = localRunStore(RUNS);
    let n = 0;
    const moving: RunStore = { ...real, runRow: async (id) => ({ ...(await real.runRow(id))!, model: `m${n++}` }) };
    const [r] = await compare(moving, sqliteRunStore(SQL), ["/api/run/cmp-long"], 1);
    expect(r?.kind).toBe("moving");
  });

  test("the runs picked: those named, the longest single run, the newest fan-out run, then the newest others", () => {
    const row = (run_id: string, o: Partial<RunTableRow>): RunTableRow => ({ run_id, archived: 0, started_at: 0, trajectory_bytes: 0, ...o }) as RunTableRow;
    const rows = [
      row("old-small", { started_at: 1, trajectory_bytes: 10 }),
      row("long", { started_at: 2, trajectory_bytes: 1_000 }),
      row(FANOUT_RUN, { started_at: 3, trajectory_bytes: 5_000 }),
      row("newest", { started_at: 9, trajectory_bytes: 5 }),
      row("archived-huge", { archived: 1, started_at: 10, trajectory_bytes: 1e9 }),
    ];
    expect(pickRuns(rows, RUNS, ["named"], 1)).toEqual(["named", "long", FANOUT_RUN, "newest"]);
  });
});

describe("what a same body does not prove", () => {
  test("a store holding none of a run's series: its counts differ, and its pages, built from the files, are never `same`", async () => {
    const real = sqliteRunStore(SQL);
    const missing: RunStore = {
      ...real,
      stateRows: async (id) => (id === "cmp-long" ? [] : real.stateRows(id)),
      stateItemRows: async (id) => (id === "cmp-long" ? [] : real.stateItemRows(id)),
      moveRows: async (id) => (id === "cmp-long" ? [] : real.moveRows(id)),
      seriesStamp: async (id) => (id === "cmp-long" ? { states: 0, statesAt: 0, moves: 0, movesAt: 0 } : real.seriesStamp(id)),
    };
    const counts = await seriesCountsOf(localRunStore(RUNS), missing, RUNS, "cmp-long");
    expect(counts).toHaveLength(1);
    expect(counts[0]!.a.states).toBeGreaterThan(0);
    expect(counts[0]!.b).toEqual({ states: 0, items: 0, moves: 0 });
    const why = fromFilesWhy(counts, ["twin", "sqlite"]);
    expect(why).toContain("sqlite holds no states, items, moves of cmp-long");
    const out: RouteOutcome[] = [];
    await compareRoutes({ runsDir: RUNS, a: localRunStore(RUNS), b: missing, names: ["twin", "sqlite"], routes: runRoutes(RUNS, "cmp-long"), retries: 0, waitMs: 1, fromFiles: why, report: (r) => out.push(r) });
    expect(out.some((r) => r.kind === "same")).toBe(false);
    expect(out.some((r) => r.kind === "files")).toBe(true);
    // Both stores whole: no files, and the counts agree.
    const whole = await seriesCountsOf(localRunStore(RUNS), real, RUNS, "cmp-long");
    expect(whole[0]!.a).toEqual(whole[0]!.b);
  });

  test("a body with every list empty is `empty`, not `same`", () => {
    expect(isEmptyBody('{"models":[],"now":0}')).toBe(true);
    expect(isEmptyBody('{"runs":[{"id":1}],"x":[]}')).toBe(false);
    expect(isEmptyBody('{"ok":true}')).toBe(false);
  });
});

describe("the comparison's own pod", () => {
  const deployment: CollectorDeployment = {
    spec: {
      template: {
        spec: {
          securityContext: { runAsUser: 1000 },
          volumes: [{ name: "data", persistentVolumeClaim: { claimName: "wrathbench-data" } }],
          containers: [
            {
              name: "collector",
              image: "reg/wrathbench-runner:t",
              env: [
                { name: "CLICKHOUSE_URL", value: "http://wrathbench-clickhouse:8123" },
                { name: "CLICKHOUSE_PASSWORD", valueFrom: { secretKeyRef: { name: "wrathbench-env", key: "CLICKHOUSE_PASSWORD" } } },
                { name: "WRATHBENCH_STORE_TEE_DB", value: "/wrathbench/data/store/store.sqlite" },
                { name: "WRATHBENCH_RUNS_DIR", value: "/wrathbench/data/runs" },
                { name: "WRATHBENCH_COLLECTOR_DB", value: "/wrathbench/data/collector/collector.sqlite" },
              ],
              volumeMounts: [
                { name: "data", mountPath: "/wrathbench/data/runs", subPath: "runs" },
                { name: "data", mountPath: "/wrathbench/data/collector", subPath: "collector" },
                { name: "data", mountPath: "/wrathbench/data/store", subPath: "store" },
              ],
            },
          ],
        },
      },
    },
  };

  test("the collector's image and data, read-only, on its node, with its own memory, and no selector a ReplicaSet would adopt it by", () => {
    const pod = comparePod({ deployment, release: "wrathbench", node: "node-a", name: "wrathbench-store-compare-x", memory: "4Gi", args: ["--sample", "2"] }) as {
      metadata: { labels: Record<string, string> };
      spec: { nodeName: string; restartPolicy: string; containers: { image: string; command: string[]; env: { name: string }[]; resources: { limits: { memory: string } }; volumeMounts: { subPath: string; readOnly: boolean }[] }[] };
    };
    expect(pod.metadata.labels["app.kubernetes.io/component"]).toBe("store-compare");
    expect(pod.spec.nodeName).toBe("node-a");
    expect(pod.spec.restartPolicy).toBe("Never");
    const c = pod.spec.containers[0]!;
    expect(c.image).toBe("reg/wrathbench-runner:t");
    expect(c.command).toEqual(["bun", "infra/store-compare.ts", "--sample", "2"]);
    expect(c.resources.limits.memory).toBe("4Gi");
    expect(c.env.map((e) => e.name)).toEqual(["CLICKHOUSE_URL", "CLICKHOUSE_PASSWORD", "WRATHBENCH_STORE_TEE_DB", "WRATHBENCH_RUNS_DIR", "WRATHBENCH_CONFIG_DB"]);
    expect(c.volumeMounts.map((m) => [m.subPath, m.readOnly])).toEqual([
      ["runs", true],
      ["store", true],
      ["config", true],
    ]);
  });

  test("refused on a collector that is not teeing", () => {
    const off = structuredClone(deployment);
    off.spec.template.spec.containers[0]!.env = off.spec.template.spec.containers[0]!.env!.filter((e) => e.name !== "WRATHBENCH_STORE_TEE_DB");
    expect(() => comparePod({ deployment: off, release: "wrathbench", node: "n", name: "x", memory: "4Gi", args: [] })).toThrow(/not teeing/);
  });
});

describe("the memory guard", () => {
  test("the pod's headroom from its cgroup; none where there is no limit or nothing to read", () => {
    const dir = tmp();
    writeFileSync(join(dir, "memory.max"), "2147483648\n");
    writeFileSync(join(dir, "memory.current"), "536870912\n");
    expect(cgroupHeadroom(dir)).toBe(1610612736);
    writeFileSync(join(dir, "memory.max"), "max\n");
    expect(cgroupHeadroom(dir)).toBeNull();
    expect(cgroupHeadroom(join(dir, "nowhere"))).toBeNull();
  });

  test("a run's build cost is its largest series' rows; a fan-out run's, its largest character's", async () => {
    const store = sqliteRunStore(SQL);
    const long = await store.seriesStamp("cmp-long");
    expect(await buildCostOf([store], RUNS, "cmp-long")).toBe((long.states + long.moves) * BUILD_BYTES_PER_ROW);
    // The larger of the two stores' counts: the expensive build may be either's.
    const none: RunStore = { ...store, seriesStamp: async () => ({ states: 0, statesAt: 0, moves: 0, movesAt: 0 }) };
    expect(await buildCostOf([none, store], RUNS, "cmp-long")).toBe((long.states + long.moves) * BUILD_BYTES_PER_ROW);
    const chars = await Promise.all([`${FANOUT_RUN}~Alfa`, `${FANOUT_RUN}~Bravo`].map((id) => store.seriesStamp(id)));
    expect(await buildCostOf([store], RUNS, FANOUT_RUN)).toBe(Math.max(...chars.map((s) => s.states + s.moves)) * BUILD_BYTES_PER_ROW);
  });
});

describe("the body comparison", () => {
  test("what each request stamps is set aside, nothing else", () => {
    expect(normalizeBody('{"now":123,"playtimeMs":5,"server":{"state":"up","since":7},"level":3}')).toBe('{"now":0,"playtimeMs":0,"server":{"state":"up","since":0},"level":3}');
  });

  test("the first difference, depth first; key order and length are differences too", () => {
    expect(firstDifference({ a: [1, { b: 2 }] }, { a: [1, { b: 3 }] })).toEqual({ path: "$.a[1].b", a: "2", b: "3" });
    expect(firstDifference([1, 2], [1, 2, 3])).toEqual({ path: "$.length", a: "2", b: "3" });
    expect(firstDifference({ x: 1, y: 2 }, { y: 2, x: 1 })?.path).toBe("$ (key order)");
    expect(firstDifference({ x: 1 }, { x: 1, y: 2 })).toEqual({ path: "$.y", a: "(absent)", b: "2" });
    expect(firstDifference({ x: 1 }, { x: 1 })).toBeNull();
    // ClickHouse's approximate float parsing, as measured against a real server: said, and still a difference.
    expect(firstDifference({ z: 83.91159999999999 }, { z: 83.9116 })).toEqual({ path: "$.z", a: "83.91159999999999", b: "83.9116", lastDigit: true });
    expect(firstDifference({ z: 83.9 }, { z: 83.9116 })?.lastDigit).toBeUndefined();
    expect(firstTextDifference("not json a", "not json b")?.path).toBe("@9");
  });
});
