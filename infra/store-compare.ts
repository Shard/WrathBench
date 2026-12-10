#!/usr/bin/env bun
/**
 * `bun wb store compare`: the derived stores side by side, through the
 * viewer's own API. For each route it builds the body twice, once off
 * ClickHouse and once off the sqlite file, with a fresh `createApi` handle on
 * each, and says whether the bytes are the same (`viewer/body-compare.ts`
 * sets aside what each request stamps for itself), and where they first part
 * when they are not.
 *
 *   bun infra/store-compare.ts [--store FILE] [--runs ID[,ID…]] [--sample N]
 *                              [--no-listings] [--no-runs] [--retries N]
 *
 * Where it runs: the collector pod, the one place with both stores while the
 * tee feeds the sqlite file (values.yaml `sqliteStore.tee`), which is where
 * `bun wb store compare` sends it. ClickHouse from CLICKHOUSE_*, the file from
 * --store, else WRATHBENCH_STORE_TEE_DB, else WRATHBENCH_STORE_DB.
 *
 * What it compares: every listing route, and for a sample of runs (the longest
 * single-character run by trajectory, the newest fan-out run, the newest few
 * others, and any named with --runs) the run page, its replay track (each
 * character's on a fan-out run) and its character page.
 *
 * Read-only against both stores and the runs tree, and safe beside live runs:
 * one request at a time, one pair of bodies held at once, a fresh pair of
 * handles per run so no per-run memo outlives it. Its peak is the largest
 * body the viewer builds, which is the longest run's track; the closing line
 * says what it reached.
 *
 * The two stores are fed by two lanes at their own offsets (collector/README.md,
 * "The tee"), so a live run can be a pass ahead in one of them. A difference
 * is therefore built again, ClickHouse first, after one collector poll, up to
 * --retries times (default 2), and a route whose ClickHouse body moved in
 * between is reported `moving`, not as a difference. Exit 1 on any difference.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storeReadiness } from "../collector/src/sqlite-store";
import { firstTextDifference, normalizeBody } from "../viewer/body-compare";
import { createApi } from "../viewer/api";
import { clickhouseConfigFromEnv, clickhouseStore, type RunStore, type RunTableRow } from "../viewer/clickhouse";
import { fanoutSessions } from "../viewer/runs-source";
import { sqliteRunStore } from "../viewer/sqlite-store";

/** The listing routes: every body the store decides across the corpus. */
export const LISTING_ROUTES = [
  "/api/runs",
  "/api/results",
  "/api/results?episode=all",
  "/api/ladder",
  "/api/models",
  "/api/positions",
  "/api/fleet",
  "/api/episodes",
  "/api/campaigns",
  "/api/dungeons",
  "/api/highlight",
] as const;

/** One collector poll and a little: what a lane a pass behind needs to catch up. */
const RETRY_WAIT_MS = 6_000;

export interface CompareOptions {
  runsDir: string;
  a: RunStore;
  b: RunStore;
  /** Names for the two sides, in reports. */
  names: [string, string];
  routes: string[];
  retries: number;
  waitMs: number;
  /** Told each route's outcome as it is decided. */
  report: (r: RouteOutcome) => void;
}

export type RouteOutcome =
  | { route: string; kind: "same"; bytes: number; ms: [number, number] }
  | { route: string; kind: "moving"; detail: string }
  | { route: string; kind: "different"; status: [number, number]; path: string; a: string; b: string; lastDigit?: true };

/** The routes a run's pages are built from: its page, its track (each character's on a fan-out run), its character page. */
export function runRoutes(runsDir: string, runId: string): string[] {
  const enc = encodeURIComponent(runId);
  const characters = fanoutSessions(runsDir, runId);
  const tracks = characters.length === 0 ? [`/api/run/${enc}/track`] : characters.map((c) => `/api/run/${encodeURIComponent(c.id)}/track`);
  return [`/api/run/${enc}`, ...tracks, `/api/character/${enc}`];
}

/**
 * The runs to compare: those named, the longest single-character run (by
 * trajectory bytes, the long freeplay character on a real corpus), the newest
 * fan-out run, and the newest `sample` others. Archived runs are never served,
 * so never picked.
 */
export function pickRuns(rows: readonly RunTableRow[], runsDir: string, named: readonly string[], sample: number): string[] {
  const live = rows.filter((r) => r.archived !== 1);
  const fanout = (r: RunTableRow): boolean => fanoutSessions(runsDir, r.run_id).length > 0;
  const out: string[] = [...named];
  const longest = [...live].filter((r) => !fanout(r)).sort((x, y) => y.trajectory_bytes - x.trajectory_bytes || (x.run_id < y.run_id ? -1 : 1))[0];
  if (longest !== undefined) out.push(longest.run_id);
  const newest = [...live].sort((x, y) => y.started_at - x.started_at || (x.run_id < y.run_id ? -1 : 1));
  const raid = newest.find(fanout);
  if (raid !== undefined) out.push(raid.run_id);
  for (const r of newest) {
    if (out.length >= named.length + 2 + sample) break;
    if (!out.includes(r.run_id)) out.push(r.run_id);
  }
  return [...new Set(out)];
}

/**
 * Build every route off both stores and say how each compares. Sequential,
 * one route's pair of bodies at a time; each attempt gets fresh handles, so a
 * memo from one attempt (the listing's, a held track) never answers the next.
 */
export async function compareRoutes(o: CompareOptions): Promise<{ different: number; moving: number; same: number }> {
  const tiles = mkdtempSync(join(tmpdir(), "store-compare-"));
  const handleOf = (store: RunStore) => createApi({ runsDir: o.runsDir, tilesDir: join(tiles, "none"), moduleUrl: "http://127.0.0.1:1", store, publicMode: false });
  const body = async (h: ReturnType<typeof createApi>, route: string): Promise<{ status: number; text: string; ms: number }> => {
    const t0 = performance.now();
    const res = await h(new Request(`http://compare${route}`));
    const text = normalizeBody(await res.text());
    return { status: res.status, text, ms: performance.now() - t0 };
  };
  const tally = { different: 0, moving: 0, same: 0 };
  try {
    for (const route of o.routes) {
      let outcome: RouteOutcome | null = null;
      for (let attempt = 0; outcome === null; attempt++) {
        const [ha, hb] = [handleOf(o.a), handleOf(o.b)];
        const a = await body(ha, route);
        const b = await body(hb, route);
        if (a.status === b.status && a.text === b.text) {
          outcome = { route, kind: "same", bytes: a.text.length, ms: [a.ms, b.ms] };
          break;
        }
        // Built again off the first store: if that moved, the stores were compared at two different moments.
        const again = await body(handleOf(o.a), route);
        if (again.status === b.status && again.text === b.text) {
          outcome = { route, kind: "same", bytes: b.text.length, ms: [again.ms, b.ms] };
          break;
        }
        if (attempt >= o.retries) {
          if (again.text !== a.text) outcome = { route, kind: "moving", detail: `${o.names[0]} changed between two builds ${Math.round(again.ms + a.ms + b.ms)} ms apart` };
          else {
            const d = firstTextDifference(a.text, b.text);
            outcome = { route, kind: "different", status: [a.status, b.status], path: d?.path ?? "(status)", a: d?.a ?? "", b: d?.b ?? "", ...(d?.lastDigit === true ? { lastDigit: true as const } : {}) };
          }
          break;
        }
        await new Promise((r) => setTimeout(r, o.waitMs));
      }
      if (outcome.kind === "same") tally.same++;
      else if (outcome.kind === "moving") tally.moving++;
      else tally.different++;
      o.report(outcome);
      Bun.gc(true);
    }
  } finally {
    rmSync(tiles, { recursive: true, force: true });
  }
  return tally;
}

/**
 * What building one series' track costs at the peak, per state and move row:
 * a 240,000-sample synthetic character with 120,000 moves peaked about 1.8 GB
 * above the process's floor, off ClickHouse, whose answer is parsed whole.
 */
export const BUILD_BYTES_PER_ROW = 6 * 1024;
/** The share of the pod's free memory one run's build may take. */
const HEADROOM_SHARE = 0.8;
const mib = (n: number): string => (n / 1048576).toFixed(0);

/** A run's expected build peak: its largest series' rows (a fan-out run's largest character's) at `BUILD_BYTES_PER_ROW`. */
export async function buildCostOf(store: RunStore, runsDir: string, runId: string): Promise<number> {
  const characters = fanoutSessions(runsDir, runId);
  let rows = 0;
  for (const id of characters.length === 0 ? [runId] : characters.map((c) => c.id)) {
    const s = await store.seriesStamp(id);
    rows = Math.max(rows, s.states + s.moves);
  }
  return rows * BUILD_BYTES_PER_ROW;
}

/**
 * The memory this process's cgroup may still take before its limit (the pod
 * it shares with the collector), or null where there is none to read: a
 * workstation, or no limit set.
 */
export function cgroupHeadroom(root = "/sys/fs/cgroup"): number | null {
  try {
    const max = readFileSync(join(root, "memory.max"), "utf8").trim();
    if (max === "max") return null;
    const current = Number(readFileSync(join(root, "memory.current"), "utf8").trim());
    const limit = Number(max);
    return Number.isFinite(limit) && Number.isFinite(current) ? Math.max(0, limit - current) : null;
  } catch {
    return null;
  }
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
}

async function main(argv: string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log("usage: bun infra/store-compare.ts [--store FILE] [--runs ID[,ID…]] [--sample N] [--no-listings] [--no-runs] [--retries N]");
    return 0;
  }
  const env = process.env;
  const ch = clickhouseConfigFromEnv(env);
  if (ch === null) {
    console.error("store-compare: no CLICKHOUSE_URL here; run it where both stores are (bun wb store compare: the collector pod)");
    return 2;
  }
  const path = flag(argv, "--store") ?? env["WRATHBENCH_STORE_TEE_DB"] ?? env["WRATHBENCH_STORE_DB"] ?? "";
  if (path === "") {
    console.error("store-compare: no sqlite store named: --store FILE, or WRATHBENCH_STORE_TEE_DB (the tee's file)");
    return 2;
  }
  const ready = storeReadiness(path);
  if (!ready.ready) {
    console.error(`store-compare: ${ready.error.message}`);
    return 2;
  }
  const runsDir = env["WRATHBENCH_RUNS_DIR"] ?? join(env["WRATHBENCH_DATA"] ?? "data", "runs");
  const a = clickhouseStore(ch);
  const b = sqliteRunStore(path);
  const sample = Number(flag(argv, "--sample") ?? 4);
  const retries = Number(flag(argv, "--retries") ?? 2);
  const named = (flag(argv, "--runs") ?? "").split(",").filter((s) => s.length > 0);
  const routes: string[] = argv.includes("--no-listings") ? [] : [...LISTING_ROUTES];
  if (!argv.includes("--no-runs")) {
    const runs = pickRuns(await a.runRows(), runsDir, named, Number.isFinite(sample) ? sample : 4);
    console.log(`runs: ${runs.join(" ")}`);
    const headroom = cgroupHeadroom();
    for (const id of runs) {
      // A picked run whose track would not fit beside the collector under the pod's limit is left out, and said; a named one is built.
      const cost = await buildCostOf(b, runsDir, id);
      if (headroom !== null && !named.includes(id) && cost > headroom * HEADROOM_SHARE) {
        console.log(`skipped    ${id}  about ${mib(cost)} MiB to build its track, ${mib(headroom)} MiB left under this pod's limit; name it in --runs to build it anyway`);
        continue;
      }
      routes.push(...runRoutes(runsDir, id));
    }
  }
  console.log(`comparing ${routes.length} routes: clickhouse ${ch.url} against sqlite ${path}`);
  let peak = 0;
  const t0 = performance.now();
  const tally = await compareRoutes({
    runsDir,
    a,
    b,
    names: ["clickhouse", "sqlite"],
    routes,
    retries: Number.isFinite(retries) ? retries : 2,
    waitMs: RETRY_WAIT_MS,
    report: (r) => {
      const rss = process.memoryUsage().rss;
      peak = Math.max(peak, rss);
      if (r.kind === "same") console.log(`same       ${r.route}  ${(r.bytes / 1024).toFixed(0)} KiB, ${r.ms.map((m) => Math.round(m)).join(" / ")} ms, RSS ${(rss / 1048576).toFixed(0)} MiB`);
      else if (r.kind === "moving") console.log(`moving     ${r.route}  ${r.detail}`);
      else console.log(`DIFFERENT  ${r.route}  status ${r.status.join(" / ")}, first at ${r.path}: clickhouse ${r.a} · sqlite ${r.b}${r.lastDigit === true ? " (last digit: ClickHouse parses floats approximately)" : ""}`);
    },
  });
  console.log(
    `${tally.same} same, ${tally.different} different, ${tally.moving} moving; ${((performance.now() - t0) / 1000).toFixed(1)} s, peak RSS ${(peak / 1048576).toFixed(0)} MiB`,
  );
  return tally.different > 0 ? 1 : 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
