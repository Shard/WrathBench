#!/usr/bin/env bun
/**
 * `bun wb inspect campaign <id>@<version>`: one probe campaign version read
 * as a whole, a row per cell × assignment × arm, so its result is one command
 * and not one `inspect run` per run.
 *
 *   bun infra/inspect-campaign.ts <id>@<version> [--model M] [--cell C] [--arm A]
 *                                 [--baseline ARM] [--within MINUTES] [--runs] [--json]
 *                                 [--runs-dir DIR] [--files]
 *
 * Which runs a row holds, and whether each counts, is the scheduler's own
 * reading and nothing re-derived here: each run's fact (`readRunFact`), its
 * square's stamps (`probeRunsOf`) and the one tally (`campaignSquares`, with
 * `partyAttempt` for a party), so counted, launched and owed are what the
 * fleet and the campaigns page say. A run counts as reached as the page
 * reads it: it ended on an end reason, or a level run got to the stop level.
 *
 * What each row says, all over its COUNTED attempts (an attempt is a run, or
 * a party's members together); live, paused and uncounted runs are listed by
 * verdict and left out of every figure:
 *
 * - the end level per character (level plus the fraction of the way to the
 *   next): mean, spread and n, a fan-out run's or a party's characters each;
 * - the pass rate to the definition's end, and the median active minutes to
 *   it (pauses left out), to the level mark on a level end, else to the end;
 * - cost and tokens per attempt, the figures `inspect run`'s `cost` line
 *   leads with (`costFigures`), a party's members summed;
 * - snippet and tool error rates, errors over results pooled over the runs;
 * - the counted runs whose start is not the one their cell (or party member)
 *   pins, each named with what it ran as: the character its session record
 *   shows, else its launch config (`offStart`). The fixed loop only tells the
 *   model the pin, so the record is what shows a character created as
 *   another start; a fan-out run has no one character and is compared on its
 *   launch alone. An annotation: it changes no count;
 * - on a seeded run (`config.seed`), off the same program record `inspect
 *   program` reads (`programReducer`): whether a routine was started on the
 *   seed's own version within `--within` active minutes of the start, whether
 *   that version failed to load, and the saves that changed a seed file;
 * - against the baseline arm in the same cell and assignment, or the cell's
 *   one baseline row when the assignment runs no baseline of its own (an arm
 *   no model drives), named (`--baseline`, `control` when the definition
 *   has such an arm): the difference of means
 *   with its standard error (Welch's, undefined below n=2 a side) and of pass
 *   rates, with n. Nothing is tested or starred, and rows keep the
 *   definition's order: a reading, never a ranking.
 *
 * Read-only and bounded: run directories are listed and each matching run's
 * meta.json read; then, one run at a time, its trajectory streamed once (or
 * read from the derived store, as `inspect run` does) into counts that are
 * kept, never its records. A live run is never read past its fact, and a 0.5
 * run with a fresh heartbeat not even that, since its fact opens run.sqlite.
 * The definition and the store row come from the config store, read as the
 * viewer reads it; with none (a copy), from the checkout's
 * `runner/campaigns/<id>@<version>.json`, and then nothing is known to be owed.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { armTakesModule, campaignDefinitionSchema, campaignHash, campaignRef, cellOf, issuesOf, offStart, parseCampaignRef, type CampaignDefinition, type RecordedStart } from "../runner/src/campaign-def";
import { campaignProgress, campaignSquares, isConcluded, partyAttempt, type Campaign, type CampaignAssignment, type CampaignProgress, type CampaignSquare, type ProbeRun, type PublishedCampaign } from "../runner/src/campaigns";
import { configDbPath, readFleetConfig } from "../runner/src/config-read";
import { parseCampaignConfig } from "../runner/src/module-store";
import { endConditionsOf, isEndReason, levelTargetOf } from "../runner/src/end-conditions";
import { readRunFact, type RunFact } from "../runner/src/run-fact";
import { observedStartOf } from "../runner/src/run-reader";
import { probeRunsOf } from "./run-fleet-config";
import {
  activeMs,
  ARCHIVE_DIR,
  catalogueAt,
  clickhouseConfigOf,
  clickhouseStore,
  costFigures,
  DRIVER_USAGE,
  factsOf,
  fileForward,
  fmtTokens,
  FANOUT_SEP,
  HEARTBEAT_DEAD_MS,
  heartbeatAt,
  isV1Dir,
  isValidRunId,
  lastState,
  newActivity,
  newCost,
  noteActivity,
  noteCost,
  openDb,
  PROGRAM_SPEC,
  programReducer,
  readMeta,
  requestPrice,
  sessionsOf,
  SQLITE_LABEL,
  sqliteInspectStore,
  storeActivity,
  storeChoiceOf,
  storeCost,
  StoreError,
  storeRead,
  streamRows,
  strike,
  strikableToken,
  subscriptionBase,
  traceLatest,
  viaFor,
  type Activity,
  type CostFigures,
  type CostTally,
  type Ctx,
  type InspectStore,
  type Out,
  type ProgramScan,
  type RecFn,
  type StateRow,
  type Window,
} from "./inspect-run";

const REPO_ROOT = join(import.meta.dir, "..");
/** Where a definition is read from when the config store has none: the checkout's published files. */
export const DEFINITIONS_DIR = join(REPO_ROOT, "runner", "campaigns");
/** The arm a row is compared with when `--baseline` names none and the definition has it. */
export const DEFAULT_BASELINE = "control";
/** `--within`'s default: active minutes from the start for a routine to have been started on the seed. */
export const DEFAULT_WITHIN_MINUTES = 10;
const ALL: Window = { since: null, until: null };

// ------------------------------------------------------------------ the figures

/** A sample's spread: n, mean, the sample standard deviation (null below 2), least and most. */
export interface Spread {
  n: number;
  mean: number | null;
  sd: number | null;
  min: number | null;
  max: number | null;
}

export function spreadOf(xs: readonly number[]): Spread {
  const n = xs.length;
  if (n === 0) return { n, mean: null, sd: null, min: null, max: null };
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  const sd = n < 2 ? null : Math.sqrt(xs.reduce((a, x) => a + (x - mean) ** 2, 0) / (n - 1));
  return { n, mean, sd, min: Math.min(...xs), max: Math.max(...xs) };
}

/** The lower of the two middles on an even count, as the campaigns page takes it: a value some attempt had. */
export function medianOf(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor((s.length - 1) / 2)]!;
}

/** One arm against the baseline: the difference and its standard error, with each side's n. Null where a side has too few. */
export interface Diff {
  delta: number | null;
  se: number | null;
  n: number;
  baselineN: number;
}

/** Difference of means, Welch's standard error √(s₁²/n₁ + s₂²/n₂): a delta from one attempt a side, an error from two. */
export function meanDiff(a: Spread, b: Spread): Diff {
  const delta = a.mean !== null && b.mean !== null ? a.mean - b.mean : null;
  const se = a.sd !== null && b.sd !== null ? Math.sqrt(a.sd ** 2 / a.n + b.sd ** 2 / b.n) : null;
  return { delta, se, n: a.n, baselineN: b.n };
}

/** Difference of two rates, its standard error √(p₁q₁/n₁ + p₂q₂/n₂), from two attempts a side. */
export function rateDiff(a: { k: number; n: number }, b: { k: number; n: number }): Diff {
  if (a.n === 0 || b.n === 0) return { delta: null, se: null, n: a.n, baselineN: b.n };
  const pa = a.k / a.n;
  const pb = b.k / b.n;
  const se = a.n < 2 || b.n < 2 ? null : Math.sqrt((pa * (1 - pa)) / a.n + (pb * (1 - pb)) / b.n);
  return { delta: pa - pb, se, n: a.n, baselineN: b.n };
}

/** A character's level with the fraction of the way to the next: 7 and 600 of 1200 xp is 7.5. Null without a level. */
export function fractionalLevel(level: number | null, xp: number | null, next: number | null): number | null {
  if (level === null || level <= 0) return null;
  if (xp === null || next === null || next <= 0) return level;
  return level + Math.min(Math.max(xp / next, 0), 0.999);
}

/** What one run's record says, as numbers: read only for a run whose attempt counted. */
export interface RunFigures {
  /** Each character's end reading: one on a solo run, each of a fan-out run's. */
  characters: { character: string | null; level: number | null; fraction: number | null }[];
  /** Active minutes from the start to where it met the definition's end; null when it did not, or the record cannot place it. */
  minutesToEnd: number | null;
  cost: CostFigures;
  snippets: { errors: number; results: number };
  tools: { errors: number; results: number };
  /** On a seeded run; null on any other. `loadFailed` is null when the record shows no load of the seed's files at all. */
  seed: { startedWithin: boolean; loadFailed: boolean | null; edits: number } | null;
  /** Where the trajectory figures were read: the store or the files, and why. */
  source: string;
}

/** One run of the version as the aggregate takes it: the tally's reading of it, and its figures where they were read. */
export interface RunEntry {
  runId: string;
  cell: string | null;
  ref: string | null;
  arm: string | null;
  model: string | null;
  startedAt: number;
  archived: boolean;
  /** Its square's reading (`probeRunsOf`), with `reached` as the campaigns page reads it. */
  probe: ProbeRun;
  /** `live`, `paused`, `ownerless`, `unread` (a 0.5 run with a fresh heartbeat), or its termination reason. */
  verdict: string;
  figures: RunFigures | null;
  /** Set only when the run's start is not the pinned one (`offStart`): what it ran as, which reading says so, and the pin. */
  otherStart?: OtherStart;
}

/** A run's start that is not its pin: the record's character, else its launch config, with the start it was pinned to. */
export interface OtherStart {
  start: RecordedStart;
  seen: "record" | "launch";
  pinned: { race: number; class: number };
}

export interface RateFigure {
  errors: number;
  results: number;
  rate: number | null;
}

/** One cell × assignment × arm. */
export interface CampaignRow {
  cell: string;
  ref: string;
  arm: string;
  /** The module the square runs, on an arm that takes an assigned module; null on every other arm's. */
  module: string | null;
  /** The model ids its runs ran. */
  models: string[];
  /** Whether the store row assigns this ref this arm on this version (false: only runs remember it). */
  assigned: boolean;
  /** The assignment's `runsPerCell`; null when no row of this version assigns it. */
  want: number | null;
  /** Counted attempts, launches (counted or not, live and archived included) and live ones, as the tally has them. */
  counted: number;
  launched: number;
  live: number;
  /** Still owed: null where nothing is known to be (no row, another version active, concluded). */
  owed: number | null;
  settled: "done" | "capped" | null;
  verdicts: Record<string, number>;
  level: Spread;
  pass: { reached: number; of: number; rate: number | null };
  minutesToEnd: { median: number | null; n: number };
  usd: Spread & { bases: Record<string, number> };
  tokensIn: Spread;
  tokensOut: Spread;
  snippets: RateFigure;
  tools: RateFigure;
  /** Its counted runs (a party's members each) whose start is not the pinned one, each with what it ran as, of all its counted runs. */
  otherStart: { runs: number; of: number; ran: ({ runId: string } & OtherStart)[] };
  /** Over its counted runs that started seeded; null when none did. */
  seed: { runs: number; startedWithin: number; loadFailed: number; loadUnknown: number; edited: number; edits: number } | null;
  /** Against the baseline arm in the same cell: the same assignment's row, else the cell's one baseline row, whose `ref` it names. */
  vsBaseline: { arm: string; ref: string; level: Diff; pass: Diff; usd: Diff } | null;
  liveRunIds: string[];
  runIds: string[];
}

export interface Aggregate {
  rows: CampaignRow[];
  progress: CampaignProgress;
  /** Runs of the version with no cell, ref or arm stamp: from before arms, in no row. */
  unplaced: string[];
  baseline: string | null;
}

/** What the aggregate is filtered to; absent is everything. */
export interface Filters {
  model?: string;
  cell?: string;
  arm?: string;
}

/**
 * The campaign as the tally reads it for this version: the store row's
 * assignments when the row names this version, else none (a version the row
 * moved on from, no row, no store); and every (ref, arm) only the runs
 * remember added, so its counts are tallied too.
 */
export function campaignOf(pub: PublishedCampaign, row: Campaign | undefined, runs: readonly (Pick<RunEntry, "ref" | "arm" | "startedAt"> & { probe?: Pick<ProbeRun, "seed"> })[]): Campaign {
  const def = pub.def;
  const assignments: CampaignAssignment[] = row === undefined ? [] : row.assignments.map((a) => ({ ...a }));
  // The runs' own refs after the row's, in the order they first ran, as the campaigns page adds its columns.
  for (const r of [...runs].sort((x, y) => x.startedAt - y.startedAt)) {
    if (r.ref === null || r.arm === null || !def.arms.some((a) => a.id === r.arm)) continue;
    const a = assignments.find((x) => x.model === r.ref);
    if (a === undefined) assignments.push({ model: r.ref, runsPerCell: 0, arms: [r.arm] });
    else if (a.arms !== undefined && !a.arms.includes(r.arm)) a.arms = def.arms.filter((x) => a.arms!.includes(x.id) || x.id === r.arm).map((x) => x.id);
  }
  // The row's modules, then any only the runs of an arm that takes one remember.
  const modules = [...(row?.modules ?? [])];
  for (const r of runs) {
    const arm = def.arms.find((a) => a.id === r.arm);
    const seed = r.probe?.seed ?? null;
    if (arm !== undefined && armTakesModule(arm) && seed !== null && !modules.includes(seed)) modules.push(seed);
  }
  return {
    name: def.id,
    version: def.version,
    published: pub,
    versions: [pub],
    def,
    enabled: row?.enabled ?? false,
    assignments,
    excludeUnhealthy: false,
    concluded: [...(row?.concluded ?? [])],
    modules,
    // A module suite sweeps only its own cells of the definition.
    cells: row?.suite !== undefined ? row.cells : def.cells,
    arms: def.arms,
    resume: def.resume,
    ...(def.maxAttemptsPerCell !== null ? { maxAttemptsPerCell: def.maxAttemptsPerCell } : {}),
    refusedPairs: [],
  };
}

/**
 * The rows of one version, in the definition's order: cells, then the
 * assignments in the row's order and any only the runs remember, then arms.
 * Pure over its inputs.
 */
export function aggregate(
  pub: PublishedCampaign,
  /** The store row for the campaign id, whichever version it names; undefined without one. */
  row: Campaign | undefined,
  runs: readonly RunEntry[],
  opts: {
    baseline: string | null;
    filters?: Filters;
    /**
     * The roster's names, as the scheduler and the campaigns page hand the
     * tally its catalog: an assignment whose entry is gone owes nothing
     * (`campaignAssignments`). Absent: every assignment the row names.
     */
    catalog?: readonly string[];
  } = { baseline: null },
): Aggregate {
  const def = pub.def;
  const placed = runs.filter((r) => r.cell !== null && r.ref !== null && r.arm !== null && def.arms.some((a) => a.id === r.arm));
  const active = row !== undefined && row.version === def.version;
  const campaign = campaignOf(pub, active ? row : undefined, placed);
  const owing = active && !isConcluded(row, def.version);
  const catalog = opts.catalog;
  const assigned = new Map((active ? row.assignments : []).filter((a) => catalog === undefined || catalog.includes(a.model)).map((a) => [a.model, a]));
  // Every ref the tally knows: the row's and the runs'.
  const squares: CampaignSquare[] = campaignSquares(campaign, campaign.assignments.map((a) => a.model), placed.map((r) => r.probe));
  const isAssigned = (s: CampaignSquare): boolean => {
    const a = assigned.get(s.ref);
    return a !== undefined && (a.arms === undefined || a.arms.includes(s.arm.id));
  };
  const progress = campaignProgress(squares.filter(isAssigned));
  const all: CampaignRow[] = [];
  // Cells, then assignments, then arms: a cell's arms of one model side by side, and its models in the row's order.
  const order = (s: CampaignSquare): [number, number, number] => [def.cells.indexOf(s.cell), campaign.assignments.findIndex((a) => a.model === s.ref), def.arms.indexOf(s.arm)];
  const byOrder = [...squares].sort((x, y) => {
    const [a, b] = [order(x), order(y)];
    return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  });
  for (const s of byOrder) {
    const mine = placed.filter((r) => r.cell === s.cell.id && r.ref === s.ref && r.arm === s.arm.id && (s.module === null || r.probe.seed === s.module));
    const models = [...new Set(mine.map((r) => r.model).filter((m): m is string => m !== null))].sort();
    // A square no assignment of this version owes is a row only where runs remember it.
    if (!isAssigned(s) && mine.length === 0) continue;
    all.push(rowOf(s, mine, models, isAssigned(s), owing, def));
  }
  // Each arm against the baseline in its cell: the same assignment's row, else
  // the cell's one baseline row (an arm no model drives has no baseline of its
  // own), set before any filter so a filtered row keeps it.
  const baseline = opts.baseline;
  if (baseline !== null) {
    for (const r of all) {
      if (r.arm === baseline) continue;
      const others = all.filter((x) => x.cell === r.cell && x.arm === baseline);
      const b = others.find((x) => x.ref === r.ref) ?? (others.length === 1 ? others[0]! : undefined);
      if (b === undefined) continue;
      r.vsBaseline = {
        arm: baseline,
        ref: b.ref,
        level: meanDiff(r.level, b.level),
        pass: rateDiff({ k: r.pass.reached, n: r.pass.of }, { k: b.pass.reached, n: b.pass.of }),
        usd: meanDiff(r.usd, b.usd),
      };
    }
  }
  const f = opts.filters ?? {};
  const rows = all.filter((r) => (f.cell === undefined || r.cell === f.cell) && (f.arm === undefined || r.arm === f.arm) && (f.model === undefined || r.ref === f.model || r.models.includes(f.model)));
  const unplaced = runs.filter((r) => !placed.includes(r)).map((r) => r.runId);
  return { rows, progress, unplaced, baseline };
}

function rowOf(s: CampaignSquare, runs: readonly RunEntry[], models: string[], assigned: boolean, owing: boolean, def: CampaignDefinition): CampaignRow {
  const verdicts: Record<string, number> = {};
  for (const r of runs) verdicts[r.verdict] = (verdicts[r.verdict] ?? 0) + 1;
  // An attempt: a run, or one party's members together, as the tally counts it.
  const byAttempt = new Map<string, RunEntry[]>();
  for (const r of runs) {
    const key = def.party !== undefined && r.probe.party != null ? `party\u0000${r.probe.party.id}` : r.runId;
    byAttempt.set(key, [...(byAttempt.get(key) ?? []), r]);
  }
  const attempts = [...byAttempt.values()].map((members) => {
    const reading = def.party !== undefined && members[0]!.probe.party != null ? partyAttempt(members.map((m) => m.probe)) : { live: members[0]!.probe.live, counted: members[0]!.probe.counted, reached: members[0]!.probe.counted && members[0]!.probe.reached === true };
    return { members, ...reading };
  });
  const counted = attempts.filter((x) => x.counted);
  const read = counted.flatMap((x) => x.members).filter((m) => m.figures !== null) as (RunEntry & { figures: RunFigures })[];
  const levels = read.flatMap((m) => m.figures.characters.map((c) => c.fraction)).filter((x): x is number => x !== null);
  const reached = counted.filter((x) => x.reached);
  const minutes = reached
    .map((x) => {
      const ms = x.members.map((m) => m.figures?.minutesToEnd ?? null).filter((v): v is number => v !== null);
      return ms.length === 0 ? null : Math.min(...ms);
    })
    .filter((v): v is number => v !== null);
  // Per attempt: a party's members summed, and no figure where a member has none.
  const perAttempt = (pick: (c: CostFigures) => number | null): number[] =>
    counted
      .map((x) => {
        const vs = x.members.map((m) => (m.figures === null ? null : pick(m.figures.cost)));
        return vs.some((v) => v === null) ? null : (vs as number[]).reduce((p, q) => p + q, 0);
      })
      .filter((v): v is number => v !== null);
  const bases: Record<string, number> = {};
  for (const m of read) if (m.figures.cost.basis !== null) bases[m.figures.cost.basis] = (bases[m.figures.cost.basis] ?? 0) + 1;
  const rate = (pick: (f: RunFigures) => { errors: number; results: number }): RateFigure => {
    const errors = read.reduce((n, m) => n + pick(m.figures).errors, 0);
    const results = read.reduce((n, m) => n + pick(m.figures).results, 0);
    return { errors, results, rate: results === 0 ? null : errors / results };
  };
  const seeded = read.filter((m) => m.figures.seed !== null).map((m) => m.figures.seed!);
  const live = runs.filter((r) => r.probe.live);
  const countedRuns = counted.flatMap((x) => x.members).sort((a, b) => a.startedAt - b.startedAt);
  const other = countedRuns.filter((m) => m.otherStart !== undefined).map((m) => ({ runId: m.runId, ...m.otherStart! }));
  return {
    cell: s.cell.id,
    ref: s.ref,
    arm: s.arm.id,
    module: s.module,
    models,
    assigned,
    want: assigned ? s.want : null,
    counted: s.done,
    launched: s.attempts,
    live: s.live,
    owed: assigned && owing ? (s.settled === null ? Math.max(0, s.want - s.done) : 0) : null,
    settled: assigned ? s.settled : null,
    verdicts,
    level: spreadOf(levels),
    pass: { reached: reached.length, of: counted.length, rate: counted.length === 0 ? null : reached.length / counted.length },
    minutesToEnd: { median: medianOf(minutes), n: minutes.length },
    usd: { ...spreadOf(perAttempt((c) => c.usd)), bases },
    tokensIn: spreadOf(perAttempt((c) => c.input)),
    tokensOut: spreadOf(perAttempt((c) => c.output)),
    snippets: rate((f) => f.snippets),
    tools: rate((f) => f.tools),
    otherStart: { runs: other.length, of: countedRuns.length, ran: other },
    seed:
      seeded.length === 0
        ? null
        : {
            runs: seeded.length,
            startedWithin: seeded.filter((x) => x.startedWithin).length,
            loadFailed: seeded.filter((x) => x.loadFailed === true).length,
            loadUnknown: seeded.filter((x) => x.loadFailed === null).length,
            edited: seeded.filter((x) => x.edits > 0).length,
            edits: seeded.reduce((n, x) => n + x.edits, 0),
          },
    vsBaseline: null,
    liveRunIds: live.sort((a, b) => a.startedAt - b.startedAt).map((r) => (r.verdict === "live" ? r.runId : `${r.runId} (${r.verdict})`)),
    runIds: [...runs].sort((a, b) => a.startedAt - b.startedAt).map((r) => r.runId),
  };
}

// ------------------------------------------------------------------ reading one run

/** The save a program tool's result names (`ProgramVersion.how`): the tool and the path. */
const SAVE_HOW = /^(?:write_file|edit_file|delete_file) (.+)$/;

/** A seed's files by their workspace path, `./` and leading slashes dropped. */
function normPath(p: string): string {
  return p.replace(/^\.?\/+/, "");
}

/**
 * The seed's figures off the program record (`programReducer`, what `inspect
 * program` reads): a routine started on the version the seed's files loaded
 * as within `withinMs` active time of the start; that version's load failing;
 * and the saves after it whose path is a seed file.
 */
export function seedFigures(scan: ProgramScan, seedFiles: readonly string[], start: number, pauses: readonly { from: number; to: number | null }[], withinMs: number): NonNullable<RunFigures["seed"]> {
  const files = new Set(seedFiles.map(normPath));
  const carried = scan.carried;
  const v = carried === null ? undefined : scan.versions.get(carried);
  const first = v?.firstStart ?? null;
  let edits = 0;
  for (const x of scan.versions.values()) {
    if (x.n === carried || x.how === null) continue;
    const m = SAVE_HOW.exec(x.how);
    if (m !== null && files.has(normPath(m[1]!))) edits++;
  }
  return {
    startedWithin: first !== null && activeMs(start, first, pauses) <= withinMs,
    loadFailed: carried === null ? null : v?.failed != null,
    edits,
  };
}

/** The run's end reading per character: a v1 run's record each (the store's newest sample when it holds one), a 0.5 run's last sample. */
async function endReadings(ctx: Ctx, runId: string, dir: string, facts: ReturnType<typeof factsOf>): Promise<RunFigures["characters"]> {
  const refs = sessionsOf(dir);
  const reading = (character: string | null, st: StateRow | null | undefined): RunFigures["characters"][number] => ({
    character,
    level: st?.level ?? null,
    fraction: fractionalLevel(st?.level ?? null, st?.xp ?? null, st?.next_level_xp ?? null),
  });
  if (refs.length > 0) {
    const single = isV1Dir(dir) && refs.length === 1 && refs[0]!.session === join(dir, "session");
    const keys = refs.map((r) => (single ? runId : `${runId}${FANOUT_SEP}${r.character ?? "?"}`));
    const states = facts !== null ? await facts.store.latestStates(keys) : null;
    return refs.map((r, i) => reading(r.character, states !== null ? (states.get(keys[i]!) ?? traceLatest(r.session)) : traceLatest(r.session)));
  }
  if (facts !== null) return [reading(null, (await facts.store.latestStates([runId])).get(runId))];
  // A 0.5 run off its files: only when no live owner holds its run.sqlite.
  if (heartbeatFresh(dir, ctx.now)) return [];
  const db = openDb(dir);
  try {
    return [reading(null, db === null ? null : lastState(db))];
  } finally {
    db?.close();
  }
}

function heartbeatFresh(dir: string, now: number): boolean {
  const hb = heartbeatAt(dir);
  return hb !== null && now - hb < HEARTBEAT_DEAD_MS;
}

/** The first moment any character's record shows the level end met: its `level` events. Null when none does. */
function levelMetAt(dir: string, target: number): number | null {
  let first: number | null = null;
  for (const ref of sessionsOf(dir)) {
    const rows = streamRows(ref.session, "events", ALL, (r) => r.kind === "level" && typeof r.row["to"] === "number" && (r.row["to"] as number) >= target, { n: 1, forward: true });
    if (rows.length > 0 && (first === null || rows[0]!.ts < first)) first = rows[0]!.ts;
  }
  return first;
}

function obj(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

const sum = (m: Map<string, number>): number => [...m.values()].reduce((a, b) => a + b, 0);

/** What the per-run read needs that is the same for every run. */
export interface ReadContext {
  ctx: Ctx;
  levelTarget: number | null;
  withinMs: number;
  catalogue: Record<string, unknown> | null;
}

/**
 * One ended run's figures: its record read once, from the store when it holds
 * the run (as `inspect run` reads it), else one forward pass over the file
 * with every reducer at once. Only numbers are kept.
 */
export async function runFigures(rc: ReadContext, runId: string, dir: string, fact: RunFact): Promise<RunFigures> {
  const { ctx } = rc;
  const meta = readMeta(dir);
  const config = obj(meta?.["config"]);
  const token = strikableToken(meta, runId);
  const driver = fact.driver ?? str(config["driver"]);
  const claude = driver !== null && DRIVER_USAGE[driver] === "turn-snapshot";
  const via = await viaFor(ctx, runId, dir, ALL);
  let a: Activity;
  let cost: CostTally;
  const program = programReducer();
  const pauses: { from: number; to: number | null }[] = [];
  const notePause: RecFn = (r) => {
    if (r.t === "pause" && (pauses.length === 0 || pauses[pauses.length - 1]!.to !== null)) pauses.push({ from: r.ts, to: null });
    else if (r.t === "resume" && pauses.length > 0 && pauses[pauses.length - 1]!.to === null) pauses[pauses.length - 1]!.to = r.ts;
  };
  const traj = join(dir, "trajectory.jsonl");
  if (via.store !== null) {
    a = await storeActivity(via.store, runId, via.ext, ALL, token, claude);
    cost = await storeCost(via.store, runId, claude);
    const kinds = { ...(PROGRAM_SPEC.kinds as Record<string, { raw: "all" | "none" }>), pause: { raw: "none" as const }, resume: { raw: "none" as const } };
    await storeRead(via.store, runId, { kinds }, ALL, via.ext.window, true, (r) => {
      notePause(r);
      program.fn(r);
    });
  } else {
    a = newActivity(false);
    cost = newCost();
    if (existsSync(traj)) {
      fileForward(traj, (r) => {
        a.records++;
        a.kinds.set(r.t, (a.kinds.get(r.t) ?? 0) + 1);
        noteActivity(a, r, token);
        noteCost(cost, r);
        notePause(r);
        program.fn(r);
      });
    }
  }
  const k = (t: string): number => a.kinds.get(t) ?? 0;
  const subRun = { model: fact.model, driver, apiBase: str(config["apiBase"]), resolvedModel: str(obj(meta?.["resolved"])["model"]), billing: str(config["billing"]) };
  const isClaude = claude || k("claude_result") > 0;
  const subscription = !isClaude && subscriptionBase(rc.catalogue, subRun) ? requestPrice(rc.catalogue, subRun, fact.startedAt) : undefined;
  const characters = await endReadings(ctx, runId, dir, factsOf(via));

  // Where it met the end: the level mark on a level end, else the end itself.
  let metAt: number | null = null;
  const best = Math.max(...characters.map((c) => c.level ?? 0), fact.bestLevel ?? 0);
  if (rc.levelTarget !== null && best >= rc.levelTarget) metAt = levelMetAt(dir, rc.levelTarget) ?? (fact.terminationReason === "level-target" ? fact.endedAt : null);
  else if (isEndReason(fact.terminationReason)) metAt = fact.endedAt;
  const seed = obj(config["seed"]);
  const seeded = typeof seed["id"] === "string" && typeof seed["hash"] === "string";
  return {
    characters,
    minutesToEnd: metAt === null ? null : activeMs(fact.startedAt, metAt, pauses) / 60_000,
    cost: costFigures(cost, { claude: isClaude, ...(subscription !== undefined ? { subscription } : {}) }),
    snippets: { errors: sum(a.snippetErrors), results: k("snippet_result") },
    tools: { errors: sum(a.toolErrors), results: k("tool_result") },
    seed: seeded ? seedFigures(program.done(), Array.isArray(seed["files"]) ? seed["files"].map(String) : [], fact.startedAt, pauses, rc.withinMs) : null,
    source: strike(via.line, token),
  };
}

/** A run's verdict in a word: in flight, paused, left without its process, or how it ended. */
export function verdictOfFact(f: Pick<RunFact, "live" | "pause" | "terminationReason">): string {
  if (f.terminationReason !== null) return f.terminationReason;
  if (f.pause !== null) return "paused";
  return f.live ? "live" : "ownerless";
}

/** One run of the version as found on disk: its entry, its fact, where it is, and its start as launched and as recorded. */
export interface FoundRun {
  entry: Omit<RunEntry, "figures">;
  fact: RunFact | null;
  dir: string;
  start: {
    launched: RecordedStart;
    /** The record's character (`observedStartOf`); null on a live run, which is never read past its fact, and wherever there is none. */
    observed: RecordedStart | null;
    /** The party member it was launched as; null on a run that is none. */
    member: string | null;
  };
}

/**
 * Every run of one version on disk, archive included as the scheduler reads
 * it: the run directories listed, each one's meta.json read for its stamps,
 * and the fact read only for those that match. An ended run's session record
 * is read for its character's start (`observedStartOf`); a live one's is not.
 */
export function campaignRuns(runsDir: string, id: string, version: number, now: number): FoundRun[] {
  const out: FoundRun[] = [];
  for (const [base, archived] of [[runsDir, false], [join(runsDir, ARCHIVE_DIR), true]] as const) {
    let names: string[];
    try {
      names = readdirSync(base);
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (name === ARCHIVE_DIR || !isValidRunId(name)) continue;
      const dir = join(base, name);
      const meta = readMeta(dir);
      const config = obj(meta?.["config"]);
      if (config["campaign"] !== id || config["campaignVersion"] !== version) continue;
      // A 0.5 run whose process is alive: its fact would open run.sqlite, which a live run's writer holds.
      const live05 = !isV1Dir(dir) && sessionsOf(dir).length === 0 && existsSync(join(dir, "run.sqlite")) && heartbeatFresh(dir, now);
      const fact = live05 ? null : readRunFact(base, name, now);
      const party = obj(config["party"]);
      const partyStamp = typeof party["id"] === "string" && typeof party["size"] === "number" ? { id: party["id"], size: party["size"] } : null;
      const probe: ProbeRun =
        fact !== null
          ? probeRunsOf([fact])[0]!
          : { campaign: id, version, cell: str(config["cell"]), ref: str(config["ref"]), arm: str(config["arm"]), counted: false, live: true, terminationReason: null, ...(partyStamp !== null ? { party: partyStamp } : {}) };
      out.push({
        entry: {
          runId: name,
          cell: probe.cell,
          ref: probe.ref,
          arm: probe.arm,
          model: fact?.model ?? str(config["model"]),
          startedAt: fact?.startedAt ?? (typeof meta?.["startedAt"] === "number" ? (meta["startedAt"] as number) : 0),
          archived,
          probe,
          verdict: fact === null ? "unread" : verdictOfFact(fact),
        },
        fact,
        dir,
        start: {
          launched: { race: typeof config["race"] === "number" ? config["race"] : null, class: typeof config["class"] === "number" ? config["class"] : null },
          observed: fact === null || probe.live ? null : observedStartOf(dir),
          member: str(party["member"]),
        },
      });
    }
  }
  return out;
}

/** A found run's start against its pin, the party member's or the cell's: set only when they differ (`offStart`). */
export function otherStartOf(def: CampaignDefinition, f: Pick<FoundRun, "entry" | "start">): OtherStart | undefined {
  const member = f.start.member === null ? undefined : def.party?.members.find((m) => m.id === f.start.member);
  const pin = member ?? cellOf(def, f.entry.cell);
  if (pin === undefined) return undefined;
  const off = offStart(pin, f.start.launched, f.start.observed);
  return off === null ? undefined : { ...off, pinned: { race: pin.race, class: pin.class } };
}

/** The campaigns page's reading of reached: an end reason, or a level run at the stop level. */
export function reachedOf(f: Pick<RunFact, "terminationReason" | "bestLevel">, levelTarget: number | null): boolean {
  return isEndReason(f.terminationReason) || (levelTarget !== null && (f.bestLevel ?? 0) >= levelTarget);
}

// ------------------------------------------------------------------ the definition

/** Where the definition and the row came from, in words, and what they are. */
interface DefinitionRead {
  pub: PublishedCampaign;
  row: Campaign | undefined;
  /** The roster's names, when a config store was read: the tally's catalog. */
  catalog?: string[];
  line: string;
}

/**
 * The definition and the store row: the config store's, as the viewer reads
 * it; else the checkout's published file, with no row. Null, with why, when
 * neither has it.
 */
export function readDefinition(id: string, version: number, doc: unknown, docWhy: string, definitionsDir: string): DefinitionRead | { error: string } {
  const ref = campaignRef({ id, version });
  if (doc !== null) {
    const d = obj(doc);
    // The rows and every module suite's expansion, as the supervisor reads them (`parseCampaignConfig`).
    const blocks = parseCampaignConfig(d);
    const pub = blocks.definitions.find((p) => p.ref === ref);
    const row = blocks.campaigns.find((c) => c.name === id);
    const catalog = Object.keys(obj(d["roster"]));
    const refused = blocks.refused.find((r) => r.key === `campaigns/${id}` || (r.key.startsWith("module-suites/") && r.reason.includes(ref)));
    const rowLine =
      row === undefined
        ? refused !== undefined
          ? `the store row is refused (${refused.reason})`
          : "no store row names it"
        : row.version !== version
          ? `the store row names v${row.version}, so nothing of v${version} is owed`
          : isConcluded(row, version)
            ? "the store row names it and lists it concluded, so nothing is owed"
            : `${row.suite !== undefined ? `module suite ${row.suite} sweeps it` : "the store row names it"}, ${row.enabled ? "enabled" : "disabled"}, ${row.assignments.length} assignment(s)${row.modules.length > 0 ? `, module(s) ${row.modules.join(", ")}` : ""}`;
    if (pub !== undefined) return { pub, row, catalog, line: `the config store (published ${new Date(pub.publishedAt).toISOString().slice(0, 10)}, ${pub.source.commit.slice(0, 12)}); ${rowLine}` };
    const file = fromFile(id, version, definitionsDir);
    if ("error" in file) return { error: `${ref} is not published in the config store, and ${file.error}` };
    return { pub: file, row, catalog, line: `the checkout's ${relPath(id, version, definitionsDir)}, not published in the config store; ${rowLine}` };
  }
  const file = fromFile(id, version, definitionsDir);
  if ("error" in file) return { error: `no config store (${docWhy}), and ${file.error}` };
  return { pub: file, row: undefined, line: `the checkout's ${relPath(id, version, definitionsDir)} (no config store: ${docWhy}), so nothing is known to be owed` };
}

function relPath(id: string, version: number, dir: string): string {
  const p = join(dir, `${campaignRef({ id, version })}.json`);
  return p.startsWith(`${REPO_ROOT}/`) ? p.slice(REPO_ROOT.length + 1) : p;
}

function fromFile(id: string, version: number, dir: string): PublishedCampaign | { error: string } {
  const path = join(dir, `${campaignRef({ id, version })}.json`);
  if (!existsSync(path)) return { error: `there is no ${relPath(id, version, dir)}` };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    return { error: `${relPath(id, version, dir)} does not parse (${(e as Error).message})` };
  }
  const parsed = campaignDefinitionSchema.safeParse(raw);
  if (!parsed.success) return { error: `${relPath(id, version, dir)} is no definition: ${issuesOf(parsed.error)}` };
  if (parsed.data.id !== id || parsed.data.version !== version) return { error: `${relPath(id, version, dir)} holds ${campaignRef(parsed.data)}` };
  return { ref: campaignRef(parsed.data), def: parsed.data, hash: campaignHash(parsed.data), source: { commit: "checkout", path, branch: [] }, publishedAt: 0 };
}

// ------------------------------------------------------------------ printing

function fmt(n: number | null, digits = 2): string {
  return n === null ? "–" : n.toFixed(digits);
}

function usd(n: number | null): string {
  return n === null ? "–" : `$${n.toFixed(n !== 0 && Math.abs(n) < 1 ? 4 : 2)}`;
}

function tok(n: number | null): string {
  return n === null ? "–" : fmtTokens(Math.round(n));
}

function pct(r: number | null): string {
  return r === null ? "–" : `${Math.round(r * 1000) / 10}%`;
}

function signed(n: number, f: (x: number) => string): string {
  return `${n >= 0 ? "+" : "-"}${f(Math.abs(n))}`;
}

function diffText(d: Diff, f: (x: number) => string, unit: string): string {
  if (d.delta === null) return `${unit} – (n ${d.n} vs ${d.baselineN})`;
  return `${unit} ${signed(d.delta, f)}${d.se === null ? ", SE undefined" : ` ± ${f(d.se)} SE`} (n ${d.n} vs ${d.baselineN})`;
}

function spreadText(s: Spread, f: (x: number) => string, unit: string): string {
  if (s.n === 0) return `none (n 0)`;
  return `mean ${f(s.mean!)}${s.sd === null ? "" : ` sd ${f(s.sd)}`} · ${f(s.min!)}–${f(s.max!)} · n ${s.n} ${unit}`;
}

function rateText(r: RateFigure): string {
  return `${r.errors}/${r.results} (${pct(r.rate)})`;
}

/** The end condition in words. */
function endText(def: CampaignDefinition): string {
  const ends = endConditionsOf(def);
  if (ends.length === 0) return "none: a run plays to its clock, so the pass rate is of no end";
  return ends.map((e) => ("level" in e ? `level ${e.level}` : `a kill of entry ${e.kill.entry}`)).join(" or ");
}

/** A start by its ids, never a name: `race 1 class 4`, an unrecorded id as `?`. */
function startText(s: RecordedStart): string {
  return `race ${s.race ?? "?"} class ${s.class ?? "?"}`;
}

/** What a run ran as, and which reading says so: `played` off its record, `launched as` off its launch config. */
function ranAs(x: OtherStart): string {
  return `${x.seen === "record" ? "played" : "launched as"} ${startText(x.start)}`;
}

export function formatAggregate(
  def: CampaignDefinition,
  agg: Aggregate,
  /** `otherStarts`: every run whose start is not its pin, counted or not, for the `--runs` line. */
  o: { runs: boolean; withinMinutes: number; otherStarts?: readonly ({ runId: string } & OtherStart)[] },
  out: Out,
): void {
  const party = def.party !== undefined;
  const unit = party ? "attempt" : "run";
  if (agg.rows.length === 0) out("no row: no assignment names this version and no run of it is on disk (or the filters leave none)");
  for (const r of agg.rows) {
    out("");
    out(`${r.cell} · ${r.ref}${r.models.length > 0 && !(r.models.length === 1 && r.models[0] === r.ref) ? ` (${r.models.join(", ")})` : ""} · arm ${r.arm}${r.module !== null ? ` · module ${r.module}` : ""}${r.assigned ? "" : " · not assigned on this version: its runs alone"}`);
    const owed = r.owed === null ? "owed –" : `owed ${r.owed}${r.settled === "capped" ? " (capped: its launches spent)" : ""}`;
    const verdicts = Object.entries(r.verdicts)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([k, n]) => `${k} ${n}`)
      .join(", ");
    out(`  ${"runs".padEnd(9)} counted ${r.counted}${r.want !== null ? ` of ${r.want} wanted` : ""}, launched ${r.launched}, ${owed}, live ${r.live}${verdicts === "" ? " · no run yet" : ` · ${verdicts}`}`);
    if (r.liveRunIds.length > 0) out(`  ${"in flight".padEnd(9)} ${r.liveRunIds.join(" ")} (left out of every figure)`);
    if (r.otherStart.runs > 0) {
      const ran = r.otherStart.ran.map((x) => `${x.runId} ${ranAs(x)} (pinned ${startText(x.pinned)})`).join(", ");
      out(`  ${"start".padEnd(9)} ${r.otherStart.runs}/${r.otherStart.of} counted run(s) not the pinned start: ${ran}`);
    }
    if (r.pass.of === 0) {
      out(`  ${"figures".padEnd(9)} none: no counted ${unit} yet`);
    } else {
      out(`  ${"level".padEnd(9)} ${spreadText(r.level, (x) => fmt(x), "character(s)")}`);
      out(`  ${"pass".padEnd(9)} ${r.pass.reached}/${r.pass.of} ${unit}(s) reached the end (${pct(r.pass.rate)}) · median ${r.minutesToEnd.median === null ? "–" : `${Math.round(r.minutesToEnd.median)}m`} active to it (n ${r.minutesToEnd.n})`);
      const bases = Object.entries(r.usd.bases)
        .map(([k, n]) => `${k} ${n}`)
        .join(", ");
      out(`  ${"cost".padEnd(9)} ${spreadText(r.usd, usd, `${unit}(s)`)}${bases === "" ? "" : ` · ${bases}`} · tokens in ${tok(r.tokensIn.mean)} out ${tok(r.tokensOut.mean)} mean (n ${r.tokensIn.n})`);
      out(`  ${"errors".padEnd(9)} snippets ${rateText(r.snippets)} · tools ${rateText(r.tools)} (errors over results, all its counted runs)`);
      if (r.seed !== null) {
        const s = r.seed;
        out(
          `  ${"seed".padEnd(9)} ${s.runs} seeded run(s): ${s.startedWithin}/${s.runs} started a routine on the seed within ${o.withinMinutes}m · the seed's load failed on ${s.loadFailed}/${s.runs}${s.loadUnknown > 0 ? ` (${s.loadUnknown} with no load on the record)` : ""} · ${s.edited}/${s.runs} saved a seed file, ${s.edits} save(s) in all`,
        );
      }
    }
    if (r.vsBaseline !== null) {
      const v = r.vsBaseline;
      out(`  ${`vs ${v.arm}`.padEnd(9)}${v.ref === r.ref ? "" : ` (${v.ref}'s)`} ${diffText(v.level, (x) => fmt(x), "level")} · ${diffText(v.pass, (x) => `${(x * 100).toFixed(1)} pts`, "pass")} · ${diffText(v.usd, usd, "cost")}`);
    }
    if (o.runs) {
      const other = new Map((o.otherStarts ?? []).map((x) => [x.runId, x]));
      const ids = r.runIds.map((id) => {
        const x = other.get(id);
        return x === undefined ? id : `${id} (${ranAs(x)})`;
      });
      out(`  ${"run ids".padEnd(9)} ${ids.length === 0 ? "none" : ids.join(" ")}`);
    }
  }
}

// ------------------------------------------------------------------ the CLI

const USAGE = `usage: bun wb inspect campaign <id>@<version> [--model M] [--cell C] [--arm A] [--baseline ARM] [--within MINUTES] [--runs] [--json] [--files] [--runs-dir DIR]
  one row per cell × assignment × arm: runs counted, launched and owed, verdicts; end level (level + xp fraction) per character;
  pass rate to the definition's end and median active minutes to it; cost and tokens per run (a party's per attempt); snippet and
  tool error rates; on seeded runs, routine starts on the seed within --within (default ${DEFAULT_WITHIN_MINUTES}) minutes, its load failures and saves to its files;
  counted runs whose character (its session record, else its launch) is not the pinned race and class, each named by ids;
  each arm against --baseline (default ${DEFAULT_BASELINE}, when the definition has it). Live runs are listed and left out of every figure.`;

const VALUED = new Set(["--model", "--cell", "--arm", "--baseline", "--within", "--runs-dir"]);
const BARE = new Set(["--runs", "--json", "--files"]);

/** The config store's rendered document, as the viewer reads it, or null with why; the one a test hands in when it does. */
export function configDocOf(env: Readonly<Record<string, string | undefined>>, deps: { config?: unknown }): { doc: unknown; docWhy: string } {
  if (deps.config !== undefined) return { doc: deps.config, docWhy: "" };
  const read = readFleetConfig(configDbPath(env as Record<string, string | undefined>));
  if (read.status !== "ok") return { doc: null, docWhy: read.status === "empty" ? `${read.path} is empty or absent` : `${read.path} is unreadable` };
  try {
    return { doc: JSON.parse(read.text), docWhy: "" };
  } catch {
    return { doc: null, docWhy: `${read.path} does not render` };
  }
}

/** The derived store by the collector's rule, as `inspect run` takes it, or why the files are read; the one a test hands in when it does. */
export function storeOf(files: boolean, env: Readonly<Record<string, string | undefined>>, deps: { store?: InspectStore | null }): { store: InspectStore | null; noStore: string } | { error: string } {
  if (files) return { store: null, noStore: "--files" };
  if (deps.store !== undefined) return { store: deps.store, noStore: "no store (CLICKHOUSE_URL and WRATHBENCH_STORE_DB unset)" };
  try {
    const choice = storeChoiceOf(env);
    if (choice.kind === "clickhouse") return { store: clickhouseStore(clickhouseConfigOf(env)!), noStore: "" };
    if (choice.kind === "memory") return { store: null, noStore: "no store (CLICKHOUSE_URL and WRATHBENCH_STORE_DB unset)" };
    if (!existsSync(choice.path)) return { store: null, noStore: `${SQLITE_LABEL} at ${choice.path} is not there yet (the collector creates it)` };
    return { store: sqliteInspectStore(choice.path), noStore: "" };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/** What the CLI is handed besides its arguments, for the tests: a store, the rendered config document, where definitions are. */
export interface CampaignDeps {
  store?: InspectStore | null;
  /** The config store's document (`renderFleet`); null for none. */
  config?: unknown;
  definitionsDir?: string;
}

export async function main(argv: readonly string[], env: Readonly<Record<string, string | undefined>>, out: Out, err: Out, now = Date.now(), deps: CampaignDeps = {}): Promise<number> {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-h" || a === "--help") {
      out(USAGE);
      return 0;
    }
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    if (VALUED.has(a)) {
      const v = argv[++i];
      if (v === undefined) {
        err(`${a} needs a value\n${USAGE}`);
        return 2;
      }
      flags.set(a, v);
    } else if (BARE.has(a)) flags.set(a, true);
    else {
      err(`unknown flag ${a}\n${USAGE}`);
      return 2;
    }
  }
  const parsed = positional.length === 1 ? parseCampaignRef(positional[0]!) : null;
  if (parsed === null) {
    err(positional.length === 0 ? `campaign needs <id>@<version>\n${USAGE}` : `not one <id>@<version>: ${positional.join(" ")}\n${USAGE}`);
    return 2;
  }
  const within = flags.has("--within") ? Number(flags.get("--within")) : DEFAULT_WITHIN_MINUTES;
  if (!(Number.isFinite(within) && within > 0)) {
    err("--within is a number of minutes above 0");
    return 2;
  }
  const runsDir = (flags.get("--runs-dir") as string | undefined) ?? env["WRATHBENCH_RUNS_DIR"] ?? "data/runs";

  // The definition and the row.
  const { doc, docWhy } = configDocOf(env, deps);
  const def = readDefinition(parsed.id, parsed.version, doc, docWhy, deps.definitionsDir ?? DEFINITIONS_DIR);
  if ("error" in def) {
    err(def.error);
    return 1;
  }
  const d = def.pub.def;
  const baselineFlag = flags.get("--baseline") as string | undefined;
  if (baselineFlag !== undefined && !d.arms.some((a) => a.id === baselineFlag)) {
    err(`--baseline ${baselineFlag}: ${def.pub.ref} has no such arm; its arms are ${d.arms.map((a) => a.id).join(", ")}`);
    return 2;
  }
  const baseline = baselineFlag ?? (d.arms.some((a) => a.id === DEFAULT_BASELINE) ? DEFAULT_BASELINE : null);
  for (const [f, ids] of [["--cell", d.cells.map((c) => c.id)], ["--arm", d.arms.map((a) => a.id)]] as const) {
    const v = flags.get(f) as string | undefined;
    if (v !== undefined && !ids.includes(v)) {
      err(`${f} ${v}: ${def.pub.ref} has no such ${f.slice(2)}; it has ${ids.join(", ")}`);
      return 2;
    }
  }

  // The store, by the collector's rule, as `inspect run` takes it.
  const chosen = storeOf(flags.has("--files"), env, deps);
  if ("error" in chosen) {
    err(chosen.error);
    return 2;
  }
  const { store, noStore } = chosen;
  const ctx: Ctx = { runsDir, now, width: 200, store, noStore };
  const filters: Filters = {
    ...(flags.has("--model") ? { model: flags.get("--model") as string } : {}),
    ...(flags.has("--cell") ? { cell: flags.get("--cell") as string } : {}),
    ...(flags.has("--arm") ? { arm: flags.get("--arm") as string } : {}),
  };

  try {
    const levelTarget = levelTargetOf(endConditionsOf(d));
    const found = campaignRuns(runsDir, parsed.id, parsed.version, now);
    for (const f of found) if (f.fact !== null) f.entry.probe.reached = !f.entry.probe.live && reachedOf(f.fact, levelTarget);
    // The figures, one run at a time, for the runs a counted attempt holds and the filters keep.
    const preview = aggregate(def.pub, def.row, found.map((f) => ({ ...f.entry, figures: null })), { baseline, filters, ...(def.catalog !== undefined ? { catalog: def.catalog } : {}) });
    const wanted = new Set(preview.rows.flatMap((r) => r.runIds));
    const countedRuns = new Set(countedRunIds(d, found.map((f) => f.entry)));
    const rc: ReadContext = { ctx, levelTarget, withinMs: within * 60_000, catalogue: catalogueAt(null).cat };
    const sources = new Map<string, number>();
    const runs: RunEntry[] = [];
    for (const f of found) {
      let figures: RunFigures | null = null;
      if (f.fact !== null && wanted.has(f.entry.runId) && countedRuns.has(f.entry.runId)) {
        figures = await runFigures(rc, f.entry.runId, f.dir, f.fact);
        const kind = figures.source.startsWith("the files") ? "the files" : figures.source.split(" ")[0]!;
        sources.set(kind, (sources.get(kind) ?? 0) + 1);
      }
      const otherStart = otherStartOf(d, f);
      runs.push({ ...f.entry, figures, ...(otherStart !== undefined ? { otherStart } : {}) });
    }
    const agg = aggregate(def.pub, def.row, runs, { baseline, filters, ...(def.catalog !== undefined ? { catalog: def.catalog } : {}) });

    if (flags.has("--json")) {
      out(
        JSON.stringify({
          campaign: def.pub.ref,
          definition: def.line,
          end: endConditionsOf(d),
          party: d.party !== undefined,
          baseline: agg.baseline,
          withinMinutes: within,
          progress: agg.progress,
          unplaced: agg.unplaced,
          rows: agg.rows.map((r) => {
            const { runIds, ...rest } = r;
            return flags.has("--runs") ? { ...rest, runIds } : rest;
          }),
        }),
      );
      return 0;
    }
    out(`campaign  ${def.pub.ref}: ${d.question.length > 160 ? `${d.question.slice(0, 159)}…` : d.question}`);
    out(`source    definition: ${def.line}`);
    const read = [...sources].map(([k, n]) => `${k} (${n})`).join(", ");
    out(`          runs: ${found.length} on disk (${found.filter((f) => f.entry.archived).length} archived); figures of ${runs.filter((r) => r.figures !== null).length} counted run(s) read from ${read === "" ? "nothing" : read}${store === null ? ` (${noStore})` : ""}`);
    out(`end       ${endText(d)}${d.party !== undefined ? ` · a party of ${d.party.size}: an attempt is its members together` : ""}`);
    const p = agg.progress;
    out(`progress  ${p.done} of the ${p.want} counted run(s) the version wants are done · ${p.attempted} launched · ${p.live} in flight${p.capped > 0 ? ` · ${p.capped} abandoned at the attempt cap` : ""}${def.row === undefined || def.row.version !== parsed.version ? " (no assignment on this version: rows are its runs alone)" : ""}`);
    out(`baseline  ${agg.baseline === null ? `none: no arm is called ${DEFAULT_BASELINE} (--baseline names one; the arms are ${d.arms.map((a) => a.id).join(", ")})` : `arm ${agg.baseline}${baselineFlag === undefined ? " (the default)" : ""}; each other arm against it in its cell and assignment, else the cell's one baseline row, named`}`);
    const shown = Object.entries(filters).map(([k, v]) => `--${k} ${v}`);
    if (shown.length > 0) out(`filters   ${shown.join(" ")}`);
    if (agg.unplaced.length > 0) out(`unplaced  ${agg.unplaced.length} run(s) of this version carry no cell, assignment or arm stamp and are in no row: ${agg.unplaced.slice(0, 8).join(" ")}${agg.unplaced.length > 8 ? " …" : ""}`);
    const otherStarts = runs.filter((r) => r.otherStart !== undefined).map((r) => ({ runId: r.runId, ...r.otherStart! }));
    formatAggregate(d, agg, { runs: flags.has("--runs"), withinMinutes: within, otherStarts }, out);
    return 0;
  } catch (e) {
    if (e instanceof StoreError) {
      err(`ClickHouse failed mid-read (${e.message}); --files reads the files`);
      return 1;
    }
    throw e;
  }
}

/** The runs of counted attempts: a run that counts, or every member of a party attempt that does. */
function countedRunIds(def: CampaignDefinition, entries: readonly Omit<RunEntry, "figures">[]): string[] {
  if (def.party === undefined) return entries.filter((e) => e.probe.counted).map((e) => e.runId);
  const byParty = new Map<string, Omit<RunEntry, "figures">[]>();
  for (const e of entries) {
    const key = e.probe.party != null ? `${e.cell}\u0000${e.ref}\u0000${e.arm}\u0000${e.probe.party.id}` : e.runId;
    byParty.set(key, [...(byParty.get(key) ?? []), e]);
  }
  return [...byParty.values()].filter((m) => (m[0]!.probe.party != null ? partyAttempt(m.map((x) => x.probe)).counted : m[0]!.probe.counted)).flatMap((m) => m.map((x) => x.runId));
}

if (import.meta.main) {
  process.exit(await main(Bun.argv.slice(2), process.env, (l) => console.log(l), (l) => console.error(l)));
}
