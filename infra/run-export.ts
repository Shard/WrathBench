#!/usr/bin/env bun
/**
 * `bun wb export runs` and `bun wb export series`: recorded runs as JSONL rows
 * for outside tooling (docs/RUN-EXPORT.md is the contract).
 *
 *   bun infra/run-export.ts runs [--runs DIR] [--model M] [--episode E] [--series S]
 *                                [--since D] [--until D] [--out FILE]
 *   bun infra/run-export.ts series <run-id>… [--runs DIR] [--out FILE]
 *
 * It writes rows and nothing else: where they go after that is the operator's
 * call. The adapters that read them (`integrations/`) live outside every
 * workspace, so nothing here depends on any of them.
 *
 * **One source, the public site's.** Rows come from the viewer's own handle,
 * in-process and in public mode, exactly as the snapshot renderer reads it
 * (`viewer/snapshot.ts`): `/api/results?episode=all&includeOverrides=1`, the
 * runs the public site lists, through `projectResults`, with the scripted
 * drivers held out as the renderer holds them out. A run the public site
 * withholds (the scripted reference, a probe fan-out run) is in no row. The
 * dungeon fields are the board's own derivation (`viewer/dungeons.ts`) over
 * the same rows, and the per-run series is the public `/api/run/<id>`'s
 * samples. No run directory is opened here, and the handle's store is the
 * one derived from the tree in memory, never ClickHouse.
 *
 * **What a row never carries.** Game text, trajectory content, the
 * character's name, race, class or maps: a row is figures, ids and stamps.
 * Every row is scanned with the publisher's own scans before anything is
 * written, and a finding writes nothing.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createApi, type ApiHandle } from "../viewer/api";
import { localRunStore } from "../viewer/clickhouse";
import type { ResultRun, ResultsResponse, RunDetailResponse } from "../viewer/api-types";
import { conditionOfRun } from "../dashboard/src/lib/ladder";
import { dungeonRunsOf } from "../viewer/dungeon-marks";
import { attemptOf, attemptsOf, boardDungeon, countedRow, DUNGEON_BOARD_VERSION } from "../viewer/dungeons";
import { projectResults, projectRunDetail } from "../viewer/public-projection";
import { isTierMember } from "../viewer/results";
import { readRosterBase, rosterNameOf } from "../viewer/roster";
import { runCostReading } from "../viewer/run-cost";
import { routeOf } from "../runner/src/dungeons";
import { isNotAModelRun } from "../runner/src/drivers";
import { EPISODE_IDS, hasBoard, isTaskEpisode, type TaskEpisodeId } from "../runner/src/episodes";
import { activeMsUntil } from "../runner/src/sessions";
import { describeFindings, envSecrets, SecretScanner } from "../runner/src/secret-scan";
import { canonicalModelId } from "./model-catalogue";
import { scanBody } from "./publish-accept";

const REPO_ROOT = resolve(import.meta.dir, "..");

/** The run row's schema. Fields are only ever added within a version; anything else is a new one. */
export const RUN_SCHEMA = "wrathbench.run/1";
/** The series point's schema, versioned the same way. */
export const SERIES_SCHEMA = "wrathbench.series/1";

/* ----------------------------------------------------------------- rows --- */

/** A dungeon episode's score: the board's attempt this run belongs to (`attemptOf`). */
export interface DungeonScore {
  /** `DUNGEON_BOARD_VERSION`: the derivation is versioned apart from this schema. */
  boardVersion: number;
  cleared: boolean;
  /** Distinct route bosses the attempt killed, and how many the route has. */
  bosses: number;
  routeBosses: number;
  /** The killed route bosses' creature entries, in route order. */
  bossEntries: number[];
  /** From launch (the attempt's earliest start) to the end boss's kill; null unless cleared. */
  timeToClearMs: number | null;
  lastBossMs: number | null;
  /**
   * For an attempt not cleared, the route boss it last pulled and never
   * killed, and the lowest health in percent its clients read it at across
   * its pulls (`stoppedOn`, board version 5); null where there is none.
   */
  stoppedOnEntry: number | null;
  stoppedOnLowestPct: number | null;
  enteredMs: number | null;
  deaths: number;
  wipes: number;
  /** The attempt's member runs (one on a solo id, the party's on a party id) and whether the attempt counts. */
  attemptRunIds: string[];
  party: string | null;
  attemptCounted: boolean;
}

/** One run, as `wrathbench.run/1` states it. Every key is always present; unknown is null. */
export interface RunExportRow {
  schema: string;
  runId: string;
  model: {
    /** The model id the run recorded, as the roster names it. */
    id: string | null;
    /** The one id across providers the ladder keys on (`canonicalModelId`). */
    canonical: string | null;
    /** The id the provider reported serving, where it said. */
    served: string | null;
    /** The roster entry the run's (model, effort, window) belongs to, from the config store when one is here. */
    roster: string | null;
    effort: string | null;
    compactWindow: string | null;
    driver: string | null;
    billing: "free" | "paid" | null;
  };
  harness: {
    tag: string | null;
    /** `major.minor`, the comparability group. */
    series: string | null;
    /** The exact harness version stamp. */
    build: string | null;
    loop: "program" | "snippet" | null;
    yield: boolean | null;
    wiki: boolean | null;
  };
  episode: {
    id: string | null;
    source: "stamped" | "derived" | "none";
    override: boolean;
  };
  campaign: { id: string; version: number | null; arm: string | null; cell: string | null } | null;
  extra: boolean;
  startedAt: string | null;
  endedAt: string | null;
  /** Wall clock, start to end; null while the run has not ended. */
  durationMs: number | null;
  /** Active time, pauses left out: the clock a level's time on the ladder is read on. */
  activeMs: number | null;
  status: "live" | "paused" | "ended";
  /** Why the run ended (`terminationReason`), or null while it has not. */
  verdict: string | null;
  /** Whether the run is evidence on its episode's board; see docs/RUN-EXPORT.md. */
  counted: boolean;
  uncountedReason: string | null;
  /** The viewer's own unscored reason, raw. */
  unscored: string | null;
  score: {
    /** What the episode's board ranks by. */
    kind: "level" | "dungeon";
    level: number | null;
    /** XP within `level`, read at that level. */
    xp: number | null;
    /** Copper held at the newest sample. */
    money: number | null;
    dungeon: DungeonScore | null;
  };
  cost: { usd: number; basis: "reported" | "list-price"; asIfMetered: boolean } | null;
  tokens: {
    source: "reported" | "estimated" | "snapshot";
    /** Input includes the cache reads and writes, which are a subset of it. */
    input: number;
    output: number;
    cacheRead: number | null;
    cacheWrite: number | null;
    total: number;
  } | null;
  /** Model turns (`TokenTotals.turns`); on claude-code the CLI's own count. */
  turns: number | null;
  modelResponses: number | null;
  toolCalls: number | null;
}

/** One sample of a run's progress, as `wrathbench.series/1` states it. */
export interface SeriesPoint {
  schema: string;
  runId: string;
  ts: string;
  elapsedMs: number | null;
  activeMs: number | null;
  level: number | null;
  xp: number | null;
}

const iso = (ms: number | null | undefined): string | null => (typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : null);

function statusOf(r: ResultRun): RunExportRow["status"] {
  if (r.pauseReason !== null) return "paused";
  if (r.live === true || (r.live === undefined && r.terminationReason === null)) return "live";
  return "ended";
}

/**
 * Why a run is not evidence on its episode's board, or null when it is. The
 * board's own predicates: on a level ladder a tier member with no unscored
 * reason, extras kept (`isTierMember`, the ladder's filter); on a dungeon id
 * with a table the board's `countedRow` over a stamped row, then its
 * attempt's verdict; a dungeon id with no table counts nothing.
 * The reasons are the viewer's where it has one.
 */
export function uncountedReasonOf(r: ResultRun, attemptCounted: boolean | null): string | null {
  if (r.episode === null) return "no episode";
  if (r.unscored !== null) return r.unscored;
  if (r.episodeSource !== "stamped") return "episode derived, not stamped";
  if (r.episodeOverride) return "episode overridden";
  if (!isTaskEpisode(r.episode)) return isTierMember(r) ? null : "not a tier member";
  // The five-agent id runs only as a probe campaign and has no table yet
  // (docs/METHODOLOGY.md, "The Deadmines evals"): its attempt is still
  // derived (`score.dungeon.attemptCounted`), and no row of it is evidence.
  if (!hasBoard(r.episode)) return "no board for this episode";
  if (!countedRow(r)) return "extra";
  if (attemptCounted === false) return "attempt not counted";
  return null;
}

/** One projected result row as an export row, with its attempt when it ran a dungeon episode. */
export function rowOf(r: ResultRun, dungeon: DungeonScore | null, roster: string | null): RunExportRow {
  const c = conditionOfRun(r);
  const cost = runCostReading(r);
  const t = r.tokens;
  const reason = uncountedReasonOf(r, dungeon === null ? null : dungeon.attemptCounted);
  const ended = r.endedAt ?? null;
  return {
    schema: RUN_SCHEMA,
    runId: r.runId,
    model: {
      id: r.model,
      canonical: r.model === null ? null : canonicalModelId(r.model),
      served: r.resolvedModel ?? null,
      roster,
      effort: r.effort,
      compactWindow: r.compactWindow ?? null,
      driver: r.driver ?? null,
      billing: r.billing ?? null,
    },
    harness: { tag: r.harness, series: r.harnessSeries, build: r.harnessVersion, loop: c.loop, yield: c.yield, wiki: c.wiki },
    episode: { id: r.episode, source: r.episodeSource, override: r.episodeOverride },
    campaign: r.campaign === null ? null : { id: r.campaign, version: r.campaignVersion ?? null, arm: r.arm ?? null, cell: r.cell },
    extra: r.extra,
    startedAt: iso(r.startedAt),
    endedAt: iso(ended),
    durationMs: r.startedAt !== null && ended !== null ? Math.max(0, ended - r.startedAt) : null,
    activeMs: r.playtimeMs,
    status: statusOf(r),
    verdict: r.terminationReason,
    counted: reason === null,
    uncountedReason: reason,
    unscored: r.unscored,
    score: { kind: dungeon === null ? "level" : "dungeon", level: r.maxLevel, xp: r.xp, money: r.money, dungeon },
    cost: cost === null ? null : { usd: cost.usd, basis: cost.basis, asIfMetered: cost.asIfMetered },
    tokens:
      t === null
        ? null
        : { source: t.source, input: t.promptTokens, output: t.completionTokens, cacheRead: t.cacheReadTokens, cacheWrite: t.cacheWriteTokens, total: t.totalTokens },
    turns: t?.turns ?? null,
    modelResponses: r.modelResponses,
    toolCalls: r.toolCalls,
  };
}

/* -------------------------------------------------------------- filters --- */

export interface RunFilter {
  /** Matches the recorded id, the canonical id or the roster entry, case-insensitively. */
  model?: string;
  episode?: string;
  series?: string;
  /** Epoch ms; a run started at or after it. */
  since?: number;
  /** Epoch ms; a run started before it. */
  until?: number;
}

export function matches(row: RunExportRow, f: RunFilter, startedAtMs: number | null): boolean {
  if (f.model !== undefined) {
    const want = f.model.toLowerCase();
    const ids = [row.model.id, row.model.canonical, row.model.roster].filter((x): x is string => x !== null).map((x) => x.toLowerCase());
    if (!ids.includes(want)) return false;
  }
  if (f.episode !== undefined && row.episode.id !== f.episode) return false;
  if (f.series !== undefined && row.harness.series !== f.series) return false;
  if (f.since !== undefined && (startedAtMs === null || startedAtMs < f.since)) return false;
  if (f.until !== undefined && (startedAtMs === null || startedAtMs >= f.until)) return false;
  return true;
}

/* -------------------------------------------------------------- sources --- */

export interface ExportSource {
  runsDir: string;
  /** The config store the roster entry is read from; absent is the data volume's default. A missing store leaves `model.roster` null. */
  configDbPath?: string;
}

/**
 * The viewer's public handle over a runs tree, as the snapshot renderer builds
 * it, on the store derived from that tree in memory (`localRunStore`) whatever
 * CLICKHOUSE_URL or WRATHBENCH_STORE_DB says: the export reads the tree it is pointed at, and never
 * reaches a shared store.
 */
function publicHandle(src: ExportSource): ApiHandle {
  return createApi({
    runsDir: src.runsDir,
    tilesDir: resolve(src.runsDir, "no-tiles"),
    publicMode: true,
    store: localRunStore(src.runsDir),
    // Never asked: /api/info is not read here, and nothing may reach a module.
    moduleUrl: "http://127.0.0.1:1",
    ...(src.configDbPath !== undefined ? { configDbPath: src.configDbPath } : {}),
  });
}

async function getJson<T>(api: ApiHandle, path: string): Promise<T | null> {
  const res = await api(new Request(`http://export.invalid${path}`));
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

/** Every exported run row over a runs tree, filtered, oldest first. */
export async function exportRuns(src: ExportSource, filter: RunFilter = {}): Promise<RunExportRow[]> {
  const api = publicHandle(src);
  const body = await getJson<ResultsResponse>(api, "/api/results?episode=all&includeOverrides=1");
  if (body === null) throw new Error("the viewer answered no results");
  // The renderer's own `keepResults`: no scripted driver, whatever the handle served.
  const runs = projectResults(body).runs.filter((r) => !isNotAModelRun(r));
  const roster = readRosterBase(src.configDbPath);

  // The board's attempts, each member run mapped to its own.
  const task = runs.filter((r): r is ResultRun & { episode: TaskEpisodeId } => isTaskEpisode(r.episode));
  const dungeonOf = new Map<string, DungeonScore>();
  const byEpisode = new Map<TaskEpisodeId, (ResultRun & { episode: TaskEpisodeId })[]>();
  for (const r of task) byEpisode.set(r.episode, [...(byEpisode.get(r.episode) ?? []), r]);
  for (const [episode, list] of byEpisode) {
    const dungeon = boardDungeon(episode);
    const routeBosses = routeOf(dungeon).length;
    for (const members of attemptsOf(await dungeonRunsOf(src.runsDir, list))) {
      const a = attemptOf(dungeon, members);
      const score: DungeonScore = {
        boardVersion: DUNGEON_BOARD_VERSION,
        cleared: a.cleared,
        bosses: a.bosses.length,
        routeBosses,
        bossEntries: [...a.bosses],
        timeToClearMs: a.timeToClearMs,
        lastBossMs: a.lastBossMs,
        stoppedOnEntry: a.stoppedOn?.entry ?? null,
        stoppedOnLowestPct: a.stoppedOn?.lowestPct ?? null,
        enteredMs: a.enteredMs,
        deaths: a.deaths,
        wipes: a.wipes,
        attemptRunIds: [...a.runIds],
        party: a.party,
        attemptCounted: a.counted,
      };
      for (const m of members) dungeonOf.set(m.run.runId, score);
    }
  }

  const rows: { row: RunExportRow; started: number | null }[] = [];
  for (const r of runs) {
    const row = rowOf(r, dungeonOf.get(r.runId) ?? null, rosterNameOf(roster, r.model, r.effort, r.compactWindow ?? null));
    if (matches(row, filter, r.startedAt)) rows.push({ row, started: r.startedAt });
  }
  rows.sort((a, b) => (a.started ?? Number.POSITIVE_INFINITY) - (b.started ?? Number.POSITIVE_INFINITY) || a.row.runId.localeCompare(b.row.runId));
  return rows.map((x) => x.row);
}

/**
 * One run's progress over time, from its public detail's samples: level and
 * xp at each change, against the wall clock from the run's start and its
 * active time. Null when the public site does not serve the run.
 */
export async function exportSeries(src: ExportSource, runId: string): Promise<SeriesPoint[] | null> {
  const raw = await getJson<RunDetailResponse>(publicHandle(src), `/api/run/${encodeURIComponent(runId)}`);
  if (raw === null) return null;
  const d = projectRunDetail(raw);
  const start = d.run.startedAt ?? null;
  const sessions = d.sessions ?? [];
  const out: SeriesPoint[] = [];
  let prev: { level: number | null; xp: number | null } | null = null;
  for (const s of [...d.states].sort((a, b) => a.ts - b.ts)) {
    if (s.level === null && s.xp === null) continue;
    if (prev !== null && prev.level === s.level && prev.xp === s.xp) continue;
    prev = { level: s.level, xp: s.xp };
    out.push({
      schema: SERIES_SCHEMA,
      runId,
      ts: new Date(s.ts).toISOString(),
      elapsedMs: start === null ? null : Math.max(0, s.ts - start),
      activeMs: activeMsUntil(sessions, s.ts),
      level: s.level,
      xp: s.xp,
    });
  }
  return out;
}

/**
 * What the publisher would refuse, over every row: filesystem paths, host
 * facts and credential shapes (`scanBody`), and this process's own
 * credentials by value. Empty when the rows may be written.
 */
export function scanRows(rows: readonly unknown[], env: Record<string, string | undefined> = Bun.env): string[] {
  const scanner = new SecretScanner(envSecrets(env).secrets);
  const out: string[] = [];
  rows.forEach((row, i) => {
    for (const x of scanBody(`row-${i}.json`, row).findings) out.push(`row ${i} ${x.at}: ${x.kind}`);
    const known = scanner.scan(JSON.stringify(row));
    if (known.length > 0) out.push(`row ${i}: ${describeFindings(known)}`);
  });
  return out;
}

/* ------------------------------------------------------------------ CLI --- */

export const USAGE = `usage: bun infra/run-export.ts runs [--runs DIR] [--config DB] [--model M] [--episode E] [--series S] [--since D] [--until D] [--out FILE]
       bun infra/run-export.ts series <run-id>… [--runs DIR] [--out FILE]
  --runs DIR     the runs tree; default WRATHBENCH_RUNS_DIR, else data/runs
  --config DB    the config store the roster entry is read from; default the data volume's
  --model M      the recorded model id, its canonical id or its roster entry
  --episode E    one of ${EPISODE_IDS.join(", ")}
  --series S     a harness series, major.minor
  --since D      runs started at or after D (an ISO date or time, or epoch ms)
  --until D      runs started before D
  --out FILE     write the JSONL here instead of stdout`;

/** An ISO date or time, or epoch ms. */
export function parseWhen(v: string): number | null {
  if (/^\d{10,}$/.test(v)) return Number(v);
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}

export interface Args {
  command: "runs" | "series";
  runsDir: string;
  configDbPath: string | undefined;
  filter: RunFilter;
  runIds: string[];
  out: string | null;
}

export function parseArgs(argv: readonly string[], env: Record<string, string | undefined> = Bun.env): Args | { error: string } {
  const [command, ...rest] = argv;
  if (command !== "runs" && command !== "series") return { error: "give a command: runs or series" };
  const a: Args = { command, runsDir: env["WRATHBENCH_RUNS_DIR"] || resolve(REPO_ROOT, "data", "runs"), configDbPath: undefined, filter: {}, runIds: [], out: null };
  const filters = ["--model", "--episode", "--series", "--since", "--until"];
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]!;
    if (!flag.startsWith("--")) {
      if (command !== "series") return { error: `unexpected argument ${flag}` };
      a.runIds.push(flag);
      continue;
    }
    if (!["--runs", "--config", "--out", ...filters].includes(flag)) return { error: `unknown flag ${flag}` };
    if (command === "series" && filters.includes(flag)) return { error: `${flag} does not apply to series` };
    const v = rest[++i];
    if (v === undefined || v === "" || v.startsWith("--")) return { error: `${flag} needs a value` };
    if (flag === "--runs") a.runsDir = resolve(v);
    else if (flag === "--config") a.configDbPath = resolve(v);
    else if (flag === "--out") a.out = resolve(v);
    else if (flag === "--model") a.filter.model = v;
    else if (flag === "--episode") {
      if (!(EPISODE_IDS as readonly string[]).includes(v)) return { error: `--episode is one of ${EPISODE_IDS.join(", ")}, got ${v}` };
      a.filter.episode = v;
    } else if (flag === "--series") {
      if (!/^\d+\.\d+$/.test(v)) return { error: `--series is major.minor, got ${v}` };
      a.filter.series = v;
    } else {
      const ms = parseWhen(v);
      if (ms === null) return { error: `${flag} takes an ISO date or time, or epoch ms; got ${v}` };
      if (flag === "--since") a.filter.since = ms;
      else a.filter.until = ms;
    }
  }
  if (command === "series" && a.runIds.length === 0) return { error: "series takes one or more run ids" };
  return a;
}

async function main(argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv);
  if ("error" in args) {
    console.error(`run-export: ${args.error}\n${USAGE}`);
    return 2;
  }
  const src: ExportSource = { runsDir: args.runsDir, ...(args.configDbPath !== undefined ? { configDbPath: args.configDbPath } : {}) };
  let rows: unknown[];
  if (args.command === "runs") {
    rows = await exportRuns(src, args.filter);
  } else {
    rows = [];
    for (const id of args.runIds) {
      const points = await exportSeries(src, id);
      if (points === null) {
        console.error(`run-export: ${id} is no run the public site serves`);
        return 1;
      }
      rows.push(...points);
    }
  }
  const findings = scanRows(rows);
  if (findings.length > 0) {
    console.error(`run-export: nothing written; the scan found ${findings.length} finding(s):`);
    for (const f of findings.slice(0, 20)) console.error(`  ${f}`);
    return 1;
  }
  const text = rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length > 0 ? "\n" : "");
  if (args.out === null) {
    process.stdout.write(text);
  } else {
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, text);
    console.error(`run-export: ${rows.length} row(s) to ${args.out}`);
  }
  return 0;
}

if (import.meta.main) process.exit(await main(Bun.argv.slice(2)));
