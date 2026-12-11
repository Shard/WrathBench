/**
 * `bun wb store compare` (infra/store-compare.ts): two stores that hold the
 * same rows give the same bytes on every route it builds; a store that holds
 * a different row is named at its first real difference, past any last-digit
 * floats, which are tolerated and counted; a store that moves between builds is reported as moving, not as different; and the
 * runs it picks include the longest single run and the newest fan-out run.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Collector } from "../collector/src/collector";
import { readConfig } from "../collector/src/config";
import { OffsetStore } from "../collector/src/offsets";
import { markFilled, openStoreForWrite, sqliteSink, storeReadiness, WriterLease } from "../collector/src/sqlite-store";
import { ConfigStore } from "../runner/src/config-store";
import { Trajectory } from "../runner/src/trajectory";
import { FANOUT_RUN, writeFanoutRun } from "../runner/test/fixtures/fanout";
import { recordDrain, recordedMove, writeReadings } from "../runner/test/fixtures/v1-session";
import { compareTexts, compareValues, lastDigitApart, normalizeBody } from "../viewer/body-compare";
import { clickhouseStore, localRunStore, type RunStore, type RunTableRow } from "../viewer/clickhouse";
import { sqliteRunStore } from "../viewer/sqlite-store";
import { comparePod, RUN_LABEL, type CollectorDeployment } from "./store-compare-pod";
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

  test("last-digit floats are `floats`, not retried; a real difference past them is still DIFFERENT, naming it", async () => {
    const real = sqliteRunStore(SQL);
    // One unit in the last place, as ClickHouse's float parser is off by.
    const ulp = (x: number): number => x + Math.abs(x) * Number.EPSILON;
    const near: RunStore = { ...real, stateRows: async (id) => (await real.stateRows(id)).map((r) => ({ ...r, x: r.x === null ? null : ulp(r.x) })) };
    let builds = 0;
    const counted: RunStore = { ...near, stateRows: async (id) => (builds++, near.stateRows(id)) };
    const [f] = await compare(localRunStore(RUNS), counted, ["/api/run/cmp-long/track"], 2);
    expect(f?.kind).toBe("floats");
    expect(f?.kind === "floats" && f.lastDigits).toBeGreaterThan(0);
    expect(f?.kind === "floats" && f.sample.path).toMatch(/^\$\.points\[\d+\]/);
    expect(builds).toBe(1);
    // A float off in the last place early, a level off later: the level is named, the floats counted.
    const both: RunStore = { ...near, stateRows: async (id) => (await near.stateRows(id)).map((r, i) => (i === 4 ? { ...r, level: 99 } : r)) };
    const [d] = await compare(localRunStore(RUNS), both, ["/api/run/cmp-long/track"]);
    expect(d).toMatchObject({ kind: "different", status: [200, 200], b: "99" });
    expect(d?.kind === "different" && d.path).toMatch(/^\$\.points\[4\]/);
    expect(d?.kind === "different" && d.lastDigits).toBeGreaterThan(0);
  });

  test("a store that moves between two builds is moving, not different", async () => {
    const real = localRunStore(RUNS);
    let n = 0;
    const moving: RunStore = { ...real, runRow: async (id) => ({ ...(await real.runRow(id))!, model: `m${n++}` }) };
    const [r] = await compare(moving, sqliteRunStore(SQL), ["/api/run/cmp-long"], 1);
    expect(r?.kind).toBe("moving");
  });

  test("a store that does not answer 200 is `failed` with both statuses, never `same`, even when both fail alike", async () => {
    const real = sqliteRunStore(SQL);
    // Both sides answer the same 404 with the same body: the old check called that `same`.
    const [both] = await compare(localRunStore(RUNS), real, ["/api/run/no-such-run/track"]);
    expect(both).toMatchObject({ kind: "failed", status: [404, 404] });
    // A store whose read throws is a failure of that side (status 0, its error), and the comparison goes on.
    const broken: RunStore = { ...real, moveRows: async () => Promise.reject(new Error("store down")) };
    const out = await compare(localRunStore(RUNS), broken, ["/api/run/cmp-long/track", "/api/runs"]);
    expect(out[0]).toMatchObject({ kind: "failed", status: [200, 0], b: "store down" });
    expect(out[1]?.kind).toBe("same");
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

describe("the comparison writes nothing", () => {
  test("a ClickHouse store asked for read-only sends readonly=1 on every request; the collector's does not", async () => {
    const seen: URLSearchParams[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: (req) => {
        seen.push(new URL(req.url).searchParams);
        return Response.json({ data: [] });
      },
    });
    try {
      const cfg = { url: `http://127.0.0.1:${server.port}`, user: "default", password: "", database: "wrathbench" };
      await clickhouseStore({ ...cfg, readonly: true }).runRows();
      await clickhouseStore({ ...cfg, readonly: true }).seriesStamp("cmp-long");
      expect(seen.length).toBeGreaterThan(1);
      expect(seen.every((q) => q.get("readonly") === "1")).toBe(true);
      seen.length = 0;
      await clickhouseStore(cfg).runRows();
      expect(seen.every((q) => q.get("readonly") === null)).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  const hashes = (dir: string): Record<string, string> =>
    Object.fromEntries(
      readdirSync(dir)
        .filter((f) => !f.endsWith("-shm"))
        .map((f) => [f, statSync(join(dir, f)).size === 0 ? "" : new Bun.CryptoHasher("sha256").update(readFileSync(join(dir, f))).digest("hex")]),
    );

  test("a WAL store and a WAL config store nobody holds open: every handle is read-only, and neither file changes", async () => {
    // The bad case: WAL files with no writer open and no sidecars, as the tee's file is while its lane backs off.
    const storeDir = tmp();
    const configDir = tmp();
    const store = join(storeDir, "store.sqlite");
    {
      // The fixture's whole content (its WAL included), as a WAL file with no connection left on it.
      const src = new Database(SQL, { readonly: true });
      src.run(`VACUUM INTO '${store}'`);
      src.close();
      const w = new Database(store);
      w.exec("PRAGMA journal_mode = WAL");
      w.close();
    }
    const config = join(configDir, "config.sqlite");
    const cs = new ConfigStore(config);
    cs.db.run("INSERT INTO config (key, ord, json, updated_at) VALUES (?, ?, ?, ?)", ["models", 0, JSON.stringify({ m: { driver: "openai" } }), 1]);
    cs.close();
    for (const d of [storeDir, configDir]) expect(readdirSync(d).filter((f) => f.endsWith("-wal") || f.endsWith("-shm"))).toEqual([]);
    const isWal = (p: string): boolean => {
      const db = new Database(p, { readonly: true });
      try {
        return (db.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode === "wal";
      } finally {
        db.close();
      }
    };
    expect([isWal(store), isWal(config)]).toEqual([true, true]);
    const before = [hashes(storeDir), hashes(configDir)];

    expect(storeReadiness(store).ready).toBe(true);
    const out: RouteOutcome[] = [];
    const runs = pickRuns(await localRunStore(RUNS).runRows(), RUNS, [], 4);
    await compareRoutes({
      runsDir: RUNS,
      a: localRunStore(RUNS),
      b: sqliteRunStore(store),
      names: ["twin", "sqlite"],
      routes: [...LISTING_ROUTES, ...runs.flatMap((id) => runRoutes(RUNS, id))],
      retries: 0,
      waitMs: 1,
      configDbPath: config,
      report: (r) => out.push(r),
    });
    expect(out.filter((r) => r.kind === "same").length).toBeGreaterThan(0);
    for (const id of runs) await seriesCountsOf(localRunStore(RUNS), sqliteRunStore(store), RUNS, id);
    expect([hashes(storeDir), hashes(configDir)]).toEqual(before);
  });
});

test.skipIf(process.getuid?.() === 0)("why the comparison's pod mounts the store and the config store writable: a read-only handle cannot open a WAL file whose -wal has no -shm in a read-only directory", () => {
  const dir = tmp();
  const src = join(tmp(), "w.sqlite");
  const w = new Database(src);
  w.exec("PRAGMA journal_mode = WAL");
  w.exec("CREATE TABLE t (x)");
  w.run("INSERT INTO t VALUES (1)");
  // What a writer that stopped mid-run leaves for a reader that maps no -shm of its own: the file and its -wal.
  writeFileSync(join(dir, "s.sqlite"), readFileSync(src));
  writeFileSync(join(dir, "s.sqlite-wal"), readFileSync(`${src}-wal`));
  w.close();
  chmodSync(dir, 0o555);
  try {
    expect(() => new Database(join(dir, "s.sqlite"), { readonly: true }).query("SELECT count(*) FROM t").get()).toThrow(/unable to open database file/);
  } finally {
    chmodSync(dir, 0o755);
  }
  // Writable, the same read-only handle reads it, and writes nothing but the -shm it maps.
  const db = new Database(join(dir, "s.sqlite"), { readonly: true });
  expect(db.query("SELECT count(*) AS n FROM t").get()).toEqual({ n: 1 });
  db.close();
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
          priorityClassName: "wrathbench-high",
          imagePullSecrets: [{ name: "registry-pull" }],
          volumes: [{ name: "data", persistentVolumeClaim: { claimName: "wrathbench-data" } }],
          containers: [
            {
              name: "collector",
              image: "reg/wrathbench-runner:t",
              imagePullPolicy: "IfNotPresent",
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

  test("the collector's image and data, on its volume's node by affinity, memory requested at its limit, a CPU limit, and no selector a ReplicaSet would adopt it by", () => {
    const pod = comparePod({ deployment, release: "wrathbench", node: "node-a", nonce: "n0nce", memory: "4Gi", cpu: "1", args: ["--sample", "2"] }) as {
      metadata: { name?: string; generateName: string; labels: Record<string, string> };
      spec: {
        nodeName?: string;
        priorityClassName?: string;
        activeDeadlineSeconds: number;
        affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: { matchFields: { key: string; operator: string; values: string[] }[] }[] } } };
        restartPolicy: string;
        imagePullSecrets?: unknown[];
        containers: { image: string; imagePullPolicy?: string; command: string[]; env: { name: string }[]; resources: { requests: Record<string, string>; limits: Record<string, string> }; volumeMounts: { subPath: string; readOnly?: boolean }[] }[];
      };
    };
    expect(pod.metadata.labels["app.kubernetes.io/component"]).toBe("store-compare");
    expect(pod.metadata.labels[RUN_LABEL]).toBe("n0nce");
    expect(pod.metadata.name).toBeUndefined();
    expect(pod.metadata.generateName).toBe("wrathbench-store-compare-");
    expect(pod.spec.nodeName).toBeUndefined();
    expect(pod.spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms).toEqual([{ matchFields: [{ key: "metadata.name", operator: "In", values: ["node-a"] }] }]);
    expect(pod.spec.restartPolicy).toBe("Never");
    // Never the collector's priority class: it cannot preempt the live pods on that node.
    expect(pod.spec.priorityClassName).toBeUndefined();
    // A pod whose CLI was killed outright still ends, and gives its reservation back.
    expect(pod.spec.activeDeadlineSeconds).toBe(7200);
    const c = pod.spec.containers[0]!;
    expect(c.image).toBe("reg/wrathbench-runner:t");
    // A private registry: the collector's pull secrets and pull policy come with its image.
    expect(pod.spec.imagePullSecrets).toEqual([{ name: "registry-pull" }]);
    expect(c.imagePullPolicy).toBe("IfNotPresent");
    expect(c.command).toEqual(["bun", "infra/store-compare.ts", "--sample", "2"]);
    expect(c.resources).toEqual({ requests: { cpu: "1", memory: "4Gi" }, limits: { cpu: "1", memory: "4Gi" } });
    expect(c.env.map((e) => e.name)).toEqual(["CLICKHOUSE_URL", "CLICKHOUSE_PASSWORD", "WRATHBENCH_STORE_TEE_DB", "WRATHBENCH_RUNS_DIR", "WRATHBENCH_CONFIG_DB"]);
    // The runs tree read-only; the two sqlite directories writable, as the viewer's are.
    expect(c.volumeMounts.map((m) => [m.subPath, m.readOnly === true])).toEqual([
      ["runs", true],
      ["store", false],
      ["config", false],
    ]);
  });

  test("refused on a collector that is not teeing", () => {
    const off = structuredClone(deployment);
    off.spec.template.spec.containers[0]!.env = off.spec.template.spec.containers[0]!.env!.filter((e) => e.name !== "WRATHBENCH_STORE_TEE_DB");
    expect(() => comparePod({ deployment: off, release: "wrathbench", node: "n", nonce: "x", memory: "4Gi", cpu: "1", args: [] })).toThrow(/not teeing/);
  });

  /** `infra/store-compare-pod.ts` run against a stand-in kubectl that logs every call and takes `createMs` to create. */
  async function withStandIn(createMs: number, act: (p: Bun.Subprocess, calls: () => string[]) => Promise<void>): Promise<string[]> {
    const dir = tmp();
    const log = join(dir, "calls.log");
    writeFileSync(join(dir, "deploy.json"), JSON.stringify(deployment));
    writeFileSync(
      join(dir, "kubectl"),
      `#!/bin/bash
echo "$*" >> ${log}
case "$*" in
  *"get deploy/"*) cat ${join(dir, "deploy.json")} ;;
  *"component=collector"*) printf node-a ;;
  *" create "*) cat > ${join(dir, "created.json")}; sleep ${createMs / 1000}; printf wrathbench-store-compare-abcde ;;
  *"status.phase"*) printf Running ;;
  *" logs "*) sleep 30 ;;
esac
`,
      { mode: 0o755 },
    );
    const p = Bun.spawn(["bun", join(import.meta.dir, "store-compare-pod.ts")], { env: { ...process.env, PATH: `${dir}:${process.env["PATH"]}` }, stdout: "pipe", stderr: "pipe" });
    const calls = (): string[] => {
      try {
        return readFileSync(log, "utf8").trim().split("\n");
      } catch {
        return [];
      }
    };
    await act(p, calls);
    await p.exited;
    const nonce = (JSON.parse(readFileSync(join(dir, "created.json"), "utf8")) as { metadata: { labels: Record<string, string> } }).metadata.labels[RUN_LABEL];
    expect(nonce).toMatch(/^[0-9a-f]{12}$/);
    return calls().map((c) => c.replace(nonce!, "<nonce>"));
  }
  const until = async (f: () => boolean): Promise<void> => {
    for (let i = 0; i < 200 && !f(); i++) await Bun.sleep(25);
  };

  for (const [sig, code] of [
    ["SIGTERM", 143],
    ["SIGHUP", 129],
    ["SIGINT", 130],
  ] as const) {
    test(`${sig} while the pod is being created deletes it by this invocation's label, and nothing else`, async () => {
      let exit = -1;
      const calls = await withStandIn(1_500, async (p, calls) => {
        await until(() => calls().some((c) => c.includes(" create ")));
        p.kill(sig);
        exit = await p.exited;
      });
      expect(exit).toBe(code);
      const deletes = calls.filter((c) => c.includes(" delete "));
      expect(deletes).toEqual([`-n wrathbench delete pod -l ${RUN_LABEL}=<nonce> --wait=false --ignore-not-found`]);
    });
  }

  test("a signal while its log is followed deletes it the same way", async () => {
    const calls = await withStandIn(0, async (p, calls) => {
      await until(() => calls().some((c) => c.includes(" logs ")));
      p.kill("SIGTERM");
    });
    expect(calls.filter((c) => c.includes(" delete "))).toEqual([`-n wrathbench delete pod -l ${RUN_LABEL}=<nonce> --wait=false --ignore-not-found`]);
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

  const first = (a: unknown, b: unknown) => compareValues(a, b).first;

  test("the first real difference, depth first; key order, length, a missing key and a type are real differences", () => {
    expect(first({ a: [1, { b: 2 }] }, { a: [1, { b: 3 }] })).toEqual({ path: "$.a[1].b", a: "2", b: "3" });
    expect(first([1, 2], [1, 2, 3])).toEqual({ path: "$.length", a: "2", b: "3" });
    expect(first({ x: 1, y: 2 }, { y: 2, x: 1 })?.path).toBe("$ (key order)");
    expect(first({ x: 1 }, { x: 1, y: 2 })).toEqual({ path: "$.y", a: "(absent)", b: "2" });
    expect(first({ x: 1, y: 2 }, { x: 1 })).toEqual({ path: "$.y", a: "2", b: "(absent)" });
    expect(first({ x: [1] }, { x: { 0: 1 } })?.path).toBe("$.x");
    expect(first({ x: 1 }, { x: 1 })).toBeNull();
    expect(compareTexts("not json a", "not json b").first?.path).toBe("@9");
  });

  // ClickHouse's approximate float parsing, as measured against a real server.
  const CH = 14.994299999999999;
  const FILE = 14.9943;

  test("identical bodies: nothing", () => {
    const body = JSON.stringify({ a: [1, 2.5, { b: "x" }], c: null });
    expect(compareTexts(body, body)).toEqual({ first: null, real: 0, lastDigits: 0, firstLastDigit: null });
  });

  test("only last-digit floats: no real difference, each counted, the first kept as a sample", () => {
    const c = compareTexts(JSON.stringify({ z: CH, p: [{ x: 83.91159999999999 }, { x: 1 }] }), JSON.stringify({ z: FILE, p: [{ x: 83.9116 }, { x: 1 }] }));
    expect(c).toEqual({ first: null, real: 0, lastDigits: 2, firstLastDigit: { path: "$.z", a: "14.994299999999999", b: "14.9943" } });
  });

  test("a last-digit float, then a real difference: the real one is named, the float counted", () => {
    const c = compareValues({ z: CH, level: 3 }, { z: FILE, level: 4 });
    expect(c.first).toEqual({ path: "$.level", a: "3", b: "4" });
    expect(c.real).toBe(1);
    expect(c.lastDigits).toBe(1);
  });

  test("a real difference, then last-digit floats: the real one named, the floats after it still counted", () => {
    const c = compareValues({ level: 3, p: [CH, CH] }, { level: 4, p: [FILE, FILE] });
    expect(c.first).toEqual({ path: "$.level", a: "3", b: "4" });
    expect(c.real).toBe(1);
    expect(c.lastDigits).toBe(2);
  });

  test("an array of another length after a last-digit float is real", () => {
    const c = compareValues({ p: [CH, 1] }, { p: [FILE, 1, 2] });
    expect(c.first).toEqual({ path: "$.p.length", a: "2", b: "3" });
    expect(c.lastDigits).toBe(1);
  });

  test("nested objects: the path runs through every level, floats tolerated at any depth, several real ones counted", () => {
    const a = { run: { chars: [{ pos: { x: CH, y: 2 }, bag: { slots: [{ id: 7 }] } }, { pos: { x: 1.5 } }] } };
    const b = { run: { chars: [{ pos: { x: FILE, y: 2 }, bag: { slots: [{ id: 8 }] } }, { pos: { x: 1.5, z: 0 } }] } };
    const c = compareValues(a, b);
    expect(c.first).toEqual({ path: "$.run.chars[0].bag.slots[0].id", a: "7", b: "8" });
    expect(c.real).toBe(2);
    expect(c.lastDigits).toBe(1);
    expect(c.firstLastDigit?.path).toBe("$.run.chars[0].pos.x");
  });

  test("text that parses alike with no float between is real (spelling); text that is not JSON is real", () => {
    expect(compareTexts('{"a":1}', '{ "a": 1 }').first?.path).toBe("(whitespace or number spelling)");
    expect(compareTexts('{"a":1}', '{"a":1').real).toBe(1);
  });

  test("last digit: two finite non-integer numbers a few units in the last place apart, nothing else", () => {
    expect(lastDigitApart(CH, FILE)).toBe(true);
    expect(lastDigitApart(0.1 + 0.2, 0.3)).toBe(true);
    expect(lastDigitApart(83.9, 83.9116)).toBe(false);
    expect(lastDigitApart(1.0, 1.1)).toBe(false);
    expect(lastDigitApart(1, 1)).toBe(false);
    expect(lastDigitApart("14.9943", FILE)).toBe(false);
    expect(lastDigitApart(true, 1)).toBe(false);
    expect(lastDigitApart(null, 0)).toBe(false);
    expect(lastDigitApart(0, 5e-324)).toBe(false);
    expect(lastDigitApart(-FILE, FILE)).toBe(false);
    // Non-finite: the relative bound alone took Infinity against any large number.
    expect(lastDigitApart(Infinity, 1e308)).toBe(false);
    expect(lastDigitApart(Number.MAX_VALUE, Infinity)).toBe(false);
    expect(lastDigitApart(NaN, 1)).toBe(false);
    // Two different integers are two counts, however close relatively.
    expect(lastDigitApart(2 ** 52, 2 ** 52 + 1)).toBe(false);
    // Eight units in the last place is the bound's far edge; a hundred is well past it.
    let x = FILE;
    for (let i = 0; i < 100; i++) x = x + Math.abs(x) * Number.EPSILON;
    expect(lastDigitApart(x, FILE)).toBe(false);
    // Through the walker: a number against a string or a boolean is real.
    expect(compareValues({ z: "14.9943" }, { z: FILE }).real).toBe(1);
    expect(compareValues({ z: Infinity }, { z: 1e308 })).toMatchObject({ real: 1, lastDigits: 0 });
  });
});
