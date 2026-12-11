#!/usr/bin/env bun
/**
 * `bun wb store compare`: the derived stores side by side, through the
 * viewer's own API. For each route it builds the body twice, once off
 * ClickHouse and once off the sqlite file, with a fresh `createApi` handle on
 * each, and says whether the bytes are the same (`viewer/body-compare.ts`
 * sets aside what each request stamps for itself), and when they are not,
 * walks both bodies whole and names the first real difference.
 *
 *   bun infra/store-compare.ts [--store FILE] [--runs ID[,ID…]] [--sample N]
 *                              [--no-listings] [--no-runs] [--retries N]
 *
 * Where it runs: a pod of its own beside the collector's data
 * (`infra/store-compare-pod.ts`, what `bun wb store compare` starts), with its
 * own memory limit, never the collector's container. ClickHouse from
 * CLICKHOUSE_*, the file from --store, else WRATHBENCH_STORE_TEE_DB, else
 * WRATHBENCH_STORE_DB.
 *
 * What it compares: every listing route, and for a sample of runs (the longest
 * single-character run by trajectory, the newest fan-out run, the newest few
 * others, and any named with --runs) each series' row counts in both stores,
 * then the run page, its replay track (each character's on a fan-out run) and
 * its character page.
 *
 * What a line says:
 *
 * - `same`: the same bytes, and something to compare.
 * - `floats`: the same apart from N numbers a few units in the last place
 *   apart, ClickHouse's float parsing (`viewer/body-compare.ts`); the rest of
 *   both bodies was walked and agrees. Evidence, as `same` is.
 * - `empty`: the same bytes (or floats) with nothing in them (every list
 *   empty: a route whose roster or fleet state this pod cannot read, say).
 *   Not evidence.
 * - `files`: the same bytes (or floats), but a run page built at least partly
 *   from the run's files rather than a store, because a store holds none of
 *   one of its series (the viewer falls back to the files then). Not evidence
 *   either.
 * - `counts`: a run's series row counts (states, inventory samples, moves)
 *   in each store; `DIFFERENT` when they are not equal.
 * - `moving`: the body changed between two builds of the same store.
 * - `failed`: a store did not answer 200 (the statuses, each side's): never
 *   `same`, even when both sides failed alike, since two errors agreeing
 *   compares nothing.
 * - `DIFFERENT`: a real difference, one that is not a last-digit float: the
 *   first one's path and both values, how many more, and how many last-digit
 *   floats beside them.
 * - `skipped`: a picked run whose track would not fit in what the pod has
 *   left (its larger store's rows at `BUILD_BYTES_PER_ROW`); name it in --runs
 *   to build it anyway.
 *
 * The two stores are fed by two lanes at their own offsets (collector/README.md,
 * "The tee"), so a live run can be a pass ahead in one of them. A difference
 * is therefore built again, ClickHouse first, after one collector poll, up to
 * --retries times (default 2), and a route whose ClickHouse body moved in
 * between is reported `moving`, not as a difference. Exit 1 on any difference or failure.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storeReadiness } from "../collector/src/sqlite-store";
import { type Comparison, compareTexts, type Difference, normalizeBody } from "../viewer/body-compare";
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
  /** Why these routes are built at least partly from the run's files rather than a store; a `same` is then a `files`. */
  fromFiles?: string | null;
  /** The config store the listings read (a test names its own); else the handle's default, WRATHBENCH_CONFIG_DB. */
  configDbPath?: string;
  /** Told each route's outcome as it is decided. */
  report: (r: RouteOutcome) => void;
}

export type RouteOutcome =
  | { route: string; kind: "same"; bytes: number; ms: [number, number] }
  | { route: string; kind: "floats"; bytes: number; ms: [number, number]; lastDigits: number; sample: Difference }
  | { route: string; kind: "empty"; bytes: number; lastDigits: number }
  | { route: string; kind: "files"; bytes: number; why: string; lastDigits: number }
  | { route: string; kind: "moving"; detail: string }
  | { route: string; kind: "failed"; status: [number, number]; a: string; b: string }
  | { route: string; kind: "different"; status: [number, number]; path: string; a: string; b: string; real: number; lastDigits: number };

export type Tally = Record<RouteOutcome["kind"], number>;
const emptyTally = (): Tally => ({ same: 0, floats: 0, empty: 0, files: 0, moving: 0, different: 0, failed: 0 });

/** The routes a run's pages are built from: its page, its track (each character's on a fan-out run), its character page. */
export function runRoutes(runsDir: string, runId: string): string[] {
  const enc = encodeURIComponent(runId);
  const characters = fanoutSessions(runsDir, runId);
  const tracks = characters.length === 0 ? [`/api/run/${enc}/track`] : characters.map((c) => `/api/run/${encodeURIComponent(c.id)}/track`);
  return [`/api/run/${enc}`, ...tracks, `/api/character/${enc}`];
}

/**
 * The runs to compare: those named, the longest single-character run (by
 * trajectory bytes, which need not be the long freeplay character: name that
 * one), the newest fan-out run, and the newest `sample` others. Archived runs
 * are never served, so never picked.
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

/** Whether a body has nothing in it to compare: JSON whose every list is empty (and that has one). */
export function isEmptyBody(text: string): boolean {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return false;
  }
  let lists = 0;
  let filled = 0;
  const walk = (x: unknown): void => {
    if (Array.isArray(x)) {
      lists++;
      if (x.length > 0) filled++;
      for (const y of x) walk(y);
    } else if (x !== null && typeof x === "object") for (const y of Object.values(x)) walk(y);
  };
  walk(v);
  return lists > 0 && filled === 0;
}

/**
 * Build every route off both stores and say how each compares. Sequential,
 * one route's pair of bodies at a time; each attempt gets fresh handles, so a
 * memo from one attempt (the listing's, a held track) never answers the next.
 */
export async function compareRoutes(o: CompareOptions): Promise<Tally> {
  const tiles = mkdtempSync(join(tmpdir(), "store-compare-"));
  const handleOf = (store: RunStore) =>
    createApi({ runsDir: o.runsDir, tilesDir: join(tiles, "none"), moduleUrl: "http://127.0.0.1:1", store, publicMode: false, ...(o.configDbPath !== undefined ? { configDbPath: o.configDbPath } : {}) });
  const body = async (h: ReturnType<typeof createApi>, route: string): Promise<{ status: number; text: string; ms: number }> => {
    const t0 = performance.now();
    try {
      const res = await h(new Request(`http://compare${route}`));
      const text = normalizeBody(await res.text());
      return { status: res.status, text, ms: performance.now() - t0 };
    } catch (e) {
      // The handle lets a store's error through as thrown (a server would answer 500): status 0, and its message.
      return { status: 0, text: e instanceof Error ? e.message : String(e), ms: performance.now() - t0 };
    }
  };
  /** Two bodies that agree, byte for byte or apart from last-digit floats (`c`): evidence only when there is something in them and it came from the stores. */
  const same = (route: string, text: string, ms: [number, number], c: Comparison | null = null): RouteOutcome => {
    const lastDigits = c?.lastDigits ?? 0;
    if (isEmptyBody(text)) return { route, kind: "empty", bytes: text.length, lastDigits };
    if (o.fromFiles != null) return { route, kind: "files", bytes: text.length, why: o.fromFiles, lastDigits };
    if (c !== null && c.firstLastDigit !== null) return { route, kind: "floats", bytes: text.length, ms, lastDigits, sample: c.firstLastDigit };
    return { route, kind: "same", bytes: text.length, ms };
  };
  const tally = emptyTally();
  try {
    for (const route of o.routes) {
      let outcome: RouteOutcome | null = null;
      for (let attempt = 0; outcome === null; attempt++) {
        const [ha, hb] = [handleOf(o.a), handleOf(o.b)];
        const a = await body(ha, route);
        const b = await body(hb, route);
        const ok = (x: { status: number }): boolean => x.status >= 200 && x.status < 300;
        if (!ok(a) || !ok(b)) {
          // Not retried: a store that errors is not a pass behind.
          outcome = { route, kind: "failed", status: [a.status, b.status], a: ok(a) ? "" : a.text.slice(0, 200), b: ok(b) ? "" : b.text.slice(0, 200) };
          break;
        }
        if (a.text === b.text) {
          outcome = same(route, a.text, [a.ms, b.ms]);
          break;
        }
        // Only last-digit floats apart: not retried, since a lane a pass behind shows as a real difference.
        const c = compareTexts(a.text, b.text);
        if (c.first === null) {
          outcome = same(route, b.text, [a.ms, b.ms], c);
          break;
        }
        // Built again off the first store: if that moved, the stores were compared at two different moments.
        const again = await body(handleOf(o.a), route);
        if (ok(again)) {
          const c2 = again.text === b.text ? null : compareTexts(again.text, b.text);
          if (c2 === null || c2.first === null) {
            outcome = same(route, b.text, [again.ms, b.ms], c2);
            break;
          }
        }
        if (attempt >= o.retries) {
          if (again.text !== a.text) outcome = { route, kind: "moving", detail: `${o.names[0]} changed between two builds ${Math.round(again.ms + a.ms + b.ms)} ms apart` };
          else outcome = { route, kind: "different", status: [a.status, b.status], path: c.first.path, a: c.first.a, b: c.first.b, real: c.real, lastDigits: c.lastDigits };
          break;
        }
        await new Promise((r) => setTimeout(r, o.waitMs));
      }
      tally[outcome.kind]++;
      o.report(outcome);
      Bun.gc(true);
    }
  } finally {
    rmSync(tiles, { recursive: true, force: true });
  }
  return tally;
}

/** One series' rows in one store: what its run's pages are built from. */
export interface SeriesCounts {
  states: number;
  items: number;
  moves: number;
}

/** Each of a run's series (the run, or each fan-out character) as both stores hold it. */
export async function seriesCountsOf(a: RunStore, b: RunStore, runsDir: string, runId: string): Promise<{ series: string; a: SeriesCounts; b: SeriesCounts }[]> {
  const characters = fanoutSessions(runsDir, runId);
  const out: { series: string; a: SeriesCounts; b: SeriesCounts }[] = [];
  const countsOf = async (s: RunStore, id: string): Promise<SeriesCounts> => {
    const stamp = await s.seriesStamp(id);
    return { states: stamp.states, items: (await s.stateItemRows(id)).length, moves: stamp.moves };
  };
  for (const id of characters.length === 0 ? [runId] : characters.map((c) => c.id)) out.push({ series: id, a: await countsOf(a, id), b: await countsOf(b, id) });
  return out;
}

/**
 * Why a run's pages are built at least partly from its files on either side,
 * or null: a store with none of a series' states, inventory samples or moves
 * sends the viewer to the files for it (`viewer/api-run.ts`, `trackCoreOf`),
 * so the bodies agreeing says nothing about that store.
 */
export function fromFilesWhy(counts: readonly { series: string; a: SeriesCounts; b: SeriesCounts }[], names: [string, string]): string | null {
  const why: string[] = [];
  for (const c of counts) {
    for (const [side, n] of [
      [names[0], c.a],
      [names[1], c.b],
    ] as const) {
      const none = (["states", "items", "moves"] as const).filter((k) => n[k] === 0);
      if (none.length > 0) why.push(`${side} holds no ${none.join(", ")} of ${c.series}`);
    }
  }
  return why.length === 0 ? null : why.join("; ");
}

/**
 * What building one series' track costs at the peak, per state and move row:
 * a 240,000-sample synthetic character with 120,000 moves peaked about 1.8 GB
 * above the process's floor, off ClickHouse, whose answer is parsed whole.
 * Calibrated on that one shape; a second line, behind the pod's own limit.
 */
export const BUILD_BYTES_PER_ROW = 6 * 1024;
/** The share of the pod's free memory one run's build may take. */
const HEADROOM_SHARE = 0.8;
const mib = (n: number): string => (n / 1048576).toFixed(0);

/** A run's expected build peak: its largest series' rows (a fan-out run's largest character's), in whichever store holds more, at `BUILD_BYTES_PER_ROW`. */
export async function buildCostOf(stores: readonly RunStore[], runsDir: string, runId: string): Promise<number> {
  const characters = fanoutSessions(runsDir, runId);
  let rows = 0;
  for (const id of characters.length === 0 ? [runId] : characters.map((c) => c.id)) {
    for (const store of stores) {
      const s = await store.seriesStamp(id);
      rows = Math.max(rows, s.states + s.moves);
    }
  }
  return rows * BUILD_BYTES_PER_ROW;
}

/**
 * The memory this process's cgroup may still take before its limit, or null
 * where there is none to read: a workstation, or no limit set.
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
    console.error("store-compare: no CLICKHOUSE_URL here; run it where both stores are (bun wb store compare starts a pod for it)");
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
  // readonly=1 on every request: ClickHouse itself refuses anything this process sends but a read.
  const a = clickhouseStore({ ...ch, readonly: true });
  const b = sqliteRunStore(path);
  const names: [string, string] = ["clickhouse", "sqlite"];
  const sample = Number(flag(argv, "--sample") ?? 4);
  const retries = Number(flag(argv, "--retries") ?? 2);
  const named = (flag(argv, "--runs") ?? "").split(",").filter((s) => s.length > 0);
  let peak = 0;
  const t0 = performance.now();
  const tally = emptyTally();
  let countsDifferent = 0;
  const report = (r: RouteOutcome): void => {
    const rss = process.memoryUsage().rss;
    peak = Math.max(peak, rss);
    const kib = (n: number): string => `${(n / 1024).toFixed(0)} KiB`;
    const floats = (n: number): string => `${n} last-digit float${n === 1 ? "" : "s"}`;
    const apart = (n: number): string => (n === 0 ? "" : `, apart from ${floats(n)}`);
    if (r.kind === "same") console.log(`same       ${r.route}  ${kib(r.bytes)}, ${r.ms.map((m) => Math.round(m)).join(" / ")} ms, RSS ${mib(rss)} MiB`);
    else if (r.kind === "floats")
      console.log(`floats     ${r.route}  the same apart from ${floats(r.lastDigits)} (first at ${r.sample.path}: clickhouse ${r.sample.a} · sqlite ${r.sample.b}), ${kib(r.bytes)}, ${r.ms.map((m) => Math.round(m)).join(" / ")} ms, RSS ${mib(rss)} MiB`);
    else if (r.kind === "empty") console.log(`empty      ${r.route}  nothing to compare in either body (${kib(r.bytes)}${apart(r.lastDigits)})`);
    else if (r.kind === "files") console.log(`files      ${r.route}  the same bytes${apart(r.lastDigits)}, built partly from the run's files: ${r.why}`);
    else if (r.kind === "moving") console.log(`moving     ${r.route}  ${r.detail}`);
    else if (r.kind === "failed") console.log(`FAILED     ${r.route}  status clickhouse ${r.status[0]} · sqlite ${r.status[1]}${r.a !== "" ? `; clickhouse: ${r.a}` : ""}${r.b !== "" ? `; sqlite: ${r.b}` : ""}`);
    else console.log(`DIFFERENT  ${r.route}  status ${r.status.join(" / ")}, first at ${r.path}: clickhouse ${r.a} · sqlite ${r.b}; ${r.real - 1} more real difference${r.real === 2 ? "" : "s"} and ${floats(r.lastDigits)} in the body`);
  };
  const add = (t: Tally): void => {
    for (const k of Object.keys(t) as (keyof Tally)[]) tally[k] += t[k];
  };
  const common = { runsDir, a, b, names, retries: Number.isFinite(retries) ? retries : 2, waitMs: RETRY_WAIT_MS, report };
  if (!argv.includes("--no-listings")) add(await compareRoutes({ ...common, routes: [...LISTING_ROUTES] }));
  if (!argv.includes("--no-runs")) {
    const runs = pickRuns(await a.runRows(), runsDir, named, Number.isFinite(sample) ? sample : 4);
    console.log(`runs: ${runs.join(" ")}`);
    for (const id of runs) {
      // Read per run: what the pod has left now, against the larger of the two stores' rows.
      const headroom = cgroupHeadroom();
      const cost = await buildCostOf([a, b], runsDir, id);
      if (headroom !== null && !named.includes(id) && cost > headroom * HEADROOM_SHARE) {
        console.log(`skipped    ${id}  about ${mib(cost)} MiB to build its track, ${mib(headroom)} MiB left under this pod's limit; name it in --runs to build it anyway`);
        continue;
      }
      const counts = await seriesCountsOf(a, b, runsDir, id);
      for (const c of counts) {
        const same = c.a.states === c.b.states && c.a.items === c.b.items && c.a.moves === c.b.moves;
        if (!same) countsDifferent++;
        const show = (n: SeriesCounts): string => `${n.states} states, ${n.items} inventory samples, ${n.moves} moves`;
        console.log(same ? `counts     ${c.series}  ${show(c.a)} in each` : `DIFFERENT  counts of ${c.series}: clickhouse ${show(c.a)} · sqlite ${show(c.b)}`);
      }
      add(await compareRoutes({ ...common, routes: runRoutes(runsDir, id), fromFiles: fromFilesWhy(counts, names) }));
    }
  }
  console.log(
    `${tally.same} same, ${tally.floats} floats, ${tally.empty} empty, ${tally.files} from the files, ${tally.different} different, ${tally.failed} failed, ${countsDifferent} series counts different, ${tally.moving} moving; ` +
      `${((performance.now() - t0) / 1000).toFixed(1)} s, peak RSS ${mib(peak)} MiB`,
  );
  return tally.different > 0 || tally.failed > 0 || countsDifferent > 0 ? 1 : 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
