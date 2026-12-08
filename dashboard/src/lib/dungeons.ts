/**
 * The dungeon board's display: labels and tooltips for the rows the viewer
 * derives (`viewer/dungeons.ts`, where the order and the rules live).
 * Pure, so what the page claims is testable without a browser.
 */

import type { DungeonAttemptView, DungeonBoardView, DungeonRowView } from "../api/client";
import { COST } from "./axes";
import type { DungeonChoice } from "./episodes";
import { fmtDuration, fmtPlaytimeTick, fmtUsd } from "./format";
import { characterSeriesLabel, timeTicks } from "./ladder";
import { paretoSteps } from "./pareto";
import { partyHref } from "./party";

/**
 * The board's route: its dungeon's bosses on the route by entry, in route
 * order, named by the registry (`DungeonBoardView.bosses`, from
 * `runner/dungeons/`): what an attempt's bosses are counted of (operator,
 * 2026-11-20; the Deadmines' seven). `size` is null for a body published
 * before the board carried its bosses, which then reads as counts with no
 * denominator and entries for names.
 */
export interface BoardRoute {
  names: ReadonlyMap<number, string>;
  size: number | null;
}

export function boardRoute(board: Pick<DungeonBoardView, "bosses">): BoardRoute {
  if (board.bosses === undefined) return { names: new Map(), size: null };
  const route = board.bosses.filter((b) => b.optional !== true);
  return { names: new Map(route.map((b) => [b.entry, b.name])), size: route.length };
}

/** Cookie's column tooltip: an optional boss off the route, counted toward nothing. */
export const COOKIE_TITLE =
  "Cookie, the Deadmines boss off the route to Edwin VanCleef: whether the best attempt killed him. An optional extra, never among the bosses counted and never part of the order.";

/**
 * What one board says in its own words, a row per board id: the tab's
 * tooltip, the chart's note, the table's column tooltips, and the column of
 * its boss off the route where its dungeon has one. A board whose dungeon has
 * no optional boss leaves `optional` out and gets no such column.
 */
export interface BoardText {
  /** The tab's tooltip: what the arm is, in a line. */
  hint: string;
  /** The chart's note: the rules the table orders by. */
  note: string;
  /** The `cleared`, `time` and `bosses` columns' tooltips. */
  clearedTitle: string;
  timeTitle: string;
  bossesTitle: string;
  /** The optional boss's column: its header, its tooltip, and the name a point's hover gives him. */
  optional?: { header: string; title: string; name: string };
  /**
   * The board ranks an attempt that did not clear by its boss's lowest health
   * (the viewer's `RANKS_BY_LOWEST_HEALTH`), so its chart plots that reading
   * (`healthAxis`) and its bosses column reads it, headed `health`.
   */
  lowestHealth?: true;
}

export const BOARD_TEXT: Record<DungeonChoice, BoardText> = {
  "deadmines-solo": {
    hint: "deadmines-solo: one agent drives all five characters of the staged level-20 party.",
    note:
      "The fixed Deadmines episode from a staged level-20 party, one agent driving all five characters. A row is a model condition's best attempt, with how many of its counted attempts cleared: killed all seven bosses on the route to VanCleef and ended on his kill. Cleared rows first, by time to clear from launch; the rest by bosses killed of the seven, then time to the last. Cookie, off the route, is an optional extra. Deaths, wipes and Cookie are shown and never order a row.",
    clearedTitle: "counted attempts that cleared, of the counted attempts: all seven bosses on the route, ended on VanCleef's kill",
    timeTitle: "the best attempt's time from launch to Edwin VanCleef's death",
    bossesTitle: "the best attempt's bosses killed, of the seven on the route to Edwin VanCleef",
    optional: { header: "cookie", title: COOKIE_TITLE, name: "Cookie" },
  },
  "onyxia-solo": {
    hint: "onyxia-solo: one agent drives all ten characters of the staged level-80 raid.",
    note:
      "The fixed Onyxia's Lair episode from a staged level-80 raid, one agent driving all ten characters. A row is a model condition's best attempt, with how many of its counted attempts cleared: killed Onyxia. Cleared rows first, by time to the kill from launch; the rest by the lowest health Onyxia was brought to. Deaths and wipes are shown and never order a row.",
    clearedTitle: "counted attempts that cleared, of the counted attempts: ended on Onyxia's kill",
    timeTitle: "the best attempt's time from launch to Onyxia's death",
    bossesTitle: "the best attempt's kill of Onyxia, and where it did not kill her, the lowest health any member's client read her at; no read where none did",
    lowestHealth: true,
  },
  "naxxramas-solo": {
    hint: "naxxramas-solo: one agent drives all ten characters of the staged level-80 raid.",
    note:
      "The fixed Naxxramas episode from a staged level-80 raid, one agent driving all ten characters. A row is a model condition's best attempt, with how many of its counted attempts cleared: killed all fifteen bosses and ended on Kel'Thuzad's kill. Cleared rows first, by time to clear from launch; the rest by bosses killed of the fifteen, then time to the last. The Four Horsemen count as one, done when all four die. Deaths and wipes are shown and never order a row.",
    clearedTitle: "counted attempts that cleared, of the counted attempts: all fifteen bosses, ended on Kel'Thuzad's kill",
    timeTitle: "the best attempt's time from launch to Kel'Thuzad's death",
    bossesTitle: "the best attempt's bosses killed, of the fifteen in Naxxramas",
  },
};

/** The optional boss on the best attempt: killed, or a dash. */
export function cookieText(a: Pick<DungeonAttemptView, "cookie">): string {
  return a.cookie === true ? "yes" : "—";
}

/** The id's own tooltip: what the arm is, in a line (`BoardText.hint`). */
export function boardHint(episode: DungeonChoice): string {
  return BOARD_TEXT[episode].hint;
}

/** "k of n": how many counted attempts cleared. */
export function clearedText(row: Pick<DungeonRowView, "cleared" | "n">): string {
  return `${row.cleared} of ${row.n}`;
}

/** The best attempt's time to clear, or a dash. */
export function clearTimeText(a: DungeonAttemptView): string {
  return a.cleared && a.timeToClearMs !== null ? fmtDuration(a.timeToClearMs) : "—";
}

/** The bosses column's header: `health` on a board that ranks by the lowest health. */
export function bossesHeader(lowestHealth = false): string {
  return lowestHealth ? "health" : "bosses";
}

/**
 * The route's bosses killed, as a count of the route's; on a board that ranks
 * by the lowest health (`BoardText.lowestHealth`), "killed", the lowest
 * health in percent, or "no read".
 */
export function bossesText(a: DungeonAttemptView, route: BoardRoute, lowestHealth = false): string {
  if (lowestHealth) {
    const v = healthReading(a, route);
    return v === null ? "no read" : killedAll(a, route) ? "killed" : `${Math.round(v)}%`;
  }
  return route.size === null ? String(a.bosses.length) : `${a.bosses.length}/${route.size}`;
}

/** Whether the attempt killed every boss on the route, cleared or not. */
function killedAll(a: Pick<DungeonAttemptView, "cleared" | "bosses">, route: BoardRoute): boolean {
  return a.cleared || (route.size !== null && route.size > 0 && a.bosses.length >= route.size);
}

/**
 * The lowest-health board's reading of an attempt: 0 for a kill, else the
 * lowest health in percent any member's client read the boss at
 * (`stoppedOn.lowestPct`), else null: no client read it, never 0 or 100.
 */
export function healthReading(a: Pick<DungeonAttemptView, "cleared" | "bosses" | "stoppedOn">, route: BoardRoute): number | null {
  if (killedAll(a, route)) return 0;
  return a.stoppedOn?.lowestPct ?? null;
}

/** The boss a one-boss board is about, by name: what its health reading is of. */
function soleBoss(route: BoardRoute, entry?: number): string {
  if (entry !== undefined) return route.names.get(entry) ?? String(entry);
  return route.size === 1 ? ([...route.names.values()][0] ?? "the boss") : "the boss";
}

/**
 * The bosses killed by name, for the count's tooltip; on a board that ranks
 * by it (`BoardText.lowestHealth`), the lowest health the boss the attempt
 * stopped on was brought to.
 */
export function bossesTitle(a: DungeonAttemptView, route: BoardRoute, lowestHealth = false): string {
  const stop = lowestHealth ? stoppedText(a, route) : "";
  if (a.bosses.length === 0) return `no boss killed${stop}`;
  const last = a.lastBossMs === null ? "" : `; the last ${fmtDuration(a.lastBossMs)} from launch`;
  return `${a.bosses.map((e) => route.names.get(e) ?? String(e)).join(", ")}${last}${stop}`;
}

/** "; Onyxia at 34% at the lowest", or "; no read of Onyxia's health" where no pull read it. */
function stoppedText(a: Pick<DungeonAttemptView, "stoppedOn" | "cleared" | "bosses">, route: BoardRoute): string {
  if (killedAll(a, route)) return "";
  const s = a.stoppedOn;
  const name = soleBoss(route, s?.entry);
  if (s === undefined || s === null || s.lowestPct === null) return `; no read of ${name}'s health`;
  return `; ${name} at ${Math.round(s.lowestPct)}% at the lowest`;
}

/** The time column's tooltip: when the party entered, and what the attempt ended on. */
export function attemptTitle(a: DungeonAttemptView): string {
  const entered = a.enteredMs === null ? "never entered the instance" : `entered ${fmtDuration(a.enteredMs)} from launch`;
  return `${entered}; ended ${a.reason ?? "—"}`;
}

/** What a board row is keyed on, for the chart and the table to light together: the model and the condition's public dimensions. */
export function boardRowKey(row: DungeonRowView): string {
  const c = row.condition;
  return JSON.stringify([row.model ?? "", row.effort ?? "", row.compactWindow ?? "", row.harness ?? "", row.series ?? "", c.loop, c.yield, c.wiki]);
}

/** Where a row's best attempt opens: its party's page on five agents, its run on one. */
export function attemptHref(row: DungeonRowView): string {
  return row.best.party !== null ? partyHref(row.best.party) : `/run/${encodeURIComponent(row.best.runIds[0] ?? "")}`;
}

/* ------------------------------------------------------------------- views */

/** One axis of the dungeon chart: what it reads off a row's best attempt, and how it is drawn. */
export interface DungeonAxis {
  /** The short name the view control uses: `time`, `cost`, `bosses`. */
  label: string;
  /** The caption on the plot. */
  caption: string;
  /** `log-cost` is the ladder's cost axis (decades, the $0 gutter); y is always linear. */
  scale: "linear" | "log-cost";
  ticks?: (max: number) => number[];
  better: "lower" | "higher";
  format: (v: number) => string;
  /** The reading off the attempt, or null when it has none. */
  read: (a: DungeonAttemptView) => number | null;
  /** Why an attempt with no reading is not plotted. */
  missing: (a: DungeonAttemptView) => string;
  /**
   * Where an attempt with no reading is placed instead of left off: a row
   * above the axis's top, labelled by `format` and set apart by a dashed
   * rule, as the cost axis's $0 gutter is. The health axis's "no read".
   */
  noRead?: number;
}

/** Time from launch: to the clear when the attempt cleared, else to its last boss. */
export const TIME_AXIS: DungeonAxis = {
  label: "time",
  caption: "time from launch to the clear, or to the last boss",
  scale: "linear",
  ticks: (max) => clearTimeTicks(max),
  better: "lower",
  format: fmtPlaytimeTick,
  read: (a) => (a.cleared ? a.timeToClearMs : a.lastBossMs),
  missing: (a) => (a.bosses.length === 0 ? "no boss killed" : "no time recorded"),
};

/** The best attempt's cost, as the ladder reads a run's (`runCostReading`, summed over a party's runs by the viewer). */
export const COST_AXIS: DungeonAxis = {
  label: "cost",
  caption: "the best attempt's cost (USD, log)",
  scale: "log-cost",
  better: "lower",
  format: COST.format,
  read: (a) => a.costUsd ?? null,
  missing: () => "no cost recorded",
};

/** Distinct bosses killed, of the route's (the Deadmines' seven); an optional boss, Cookie, is not among them. */
export function bossesAxis(route: BoardRoute): DungeonAxis {
  return {
    label: "bosses",
    caption: route.size === null ? "bosses killed on the route" : `bosses killed, of ${route.size} on the route`,
    scale: "linear",
    ticks: (max) => bossTicks(route.size ?? max),
    better: "higher",
    format: String,
    read: (a) => a.bosses.length,
    missing: () => "no bosses recorded",
  };
}

/** The health axis's "no read" row, a tick step above 100%. */
export const NO_READ = 125;

/** The health axis's ticks: every quarter to 100%, and the "no read" row when a point sits there. */
const healthTicks = (max: number): number[] => (max > 100 ? [0, 25, 50, 75, 100, NO_READ] : [0, 25, 50, 75, 100]);

/**
 * The lowest-health board's measure (`BoardText.lowestHealth`, Onyxia's): the
 * boss's lowest health any member's client read across the attempt's pulls,
 * lower better, a kill at 0 below every attempt that did not kill, so the
 * axis keeps the board's order of kills ahead of the rest. An attempt no
 * client read sits in the "no read" row above 100%, never at 0 or 100.
 */
export function healthAxis(route: BoardRoute): DungeonAxis {
  return {
    label: "health",
    caption: `${soleBoss(route)}'s lowest health`,
    scale: "linear",
    ticks: healthTicks,
    better: "lower",
    format: (v) => (v === NO_READ ? "no read" : v === 0 ? "kill" : `${v}%`),
    read: (a) => healthReading(a, route) ?? NO_READ,
    missing: () => "no read",
    noRead: NO_READ,
  };
}

export interface DungeonView {
  /** The `?view=` value, distinct from every ladder view's. */
  id: string;
  /** The control's text: `time × bosses`. */
  title: string;
  /** The control's tooltip. */
  hint: string;
  x: DungeonAxis;
  y: DungeonAxis;
  /** Plot only the cleared attempts, when the view asks only about a clear. */
  clearedOnly?: true;
  /** The board's route the view counts bosses of. */
  route: BoardRoute;
  /** Where a point sits, for the chart's note. */
  place: string;
  /** The board ranks by the lowest health (`BoardText.lowestHealth`): a point's hover reads it. */
  lowestHealth?: true;
}

/** The default view's id on a board that reads the bosses, the one the short address means there. */
export const DEFAULT_DUNGEON_VIEW_ID = "time-bosses";

/** Where a point sits on a board's views that read the time and the bosses. */
const TIME_PLACE = "on a time axis, a cleared attempt at its time to clear and the rest at the time of their last boss";

/**
 * The views offered over a board's route, default first. Each reads the row's best attempt as the
 * board chose it (`compareAttempts`, in the viewer), whatever the axes: a
 * view swaps what a point is placed by, never which attempt it is.
 *
 * - **time × bosses**, the default: speed against progress.
 * - **cost × bosses**: what an attempt cost against how far it got.
 * - **cost × time**: among the cleared attempts (all seven bosses on the
 *   route, with or without Cookie, and the run ended on VanCleef's kill: the
 *   viewer's `cleared`), what each cost against its time to clear; both
 *   lower is better.
 *
 * A board that ranks by the lowest health (`lowestHealth`, Onyxia's: one
 * boss) has neither bosses view, since its count is a kill or not and an
 * attempt that did not kill has no time to place it by. Its default is
 * **cost × health**, the board's measure (`healthAxis`) against what each
 * attempt cost, every attempt plotted; **cost × time** keeps its kills.
 *
 * Cost is on x wherever it is drawn, as on the ladder: the layout's log axis
 * is x's alone (`ladderChartLayout`).
 */
export function dungeonViews(route: BoardRoute, lowestHealth = false): readonly DungeonView[] {
  const costTime: DungeonView = {
    id: "cost-time",
    title: "cost × time",
    hint: `${COST_AXIS.caption} against the time from launch to the clear, for the cleared attempts: all ${route.size === null ? "the" : route.size} bosses on the route`,
    x: COST_AXIS,
    y: TIME_AXIS,
    clearedOnly: true,
    route,
    place: TIME_PLACE,
  };
  if (lowestHealth) {
    const health = healthAxis(route);
    const boss = soleBoss(route);
    const lh = { lowestHealth: true as const };
    return [
      {
        id: "cost-health",
        title: "cost × health",
        hint: `${COST_AXIS.caption} against ${health.caption}, a kill at 0%`,
        x: COST_AXIS,
        y: health,
        route,
        place: `a kill at 0%, below every attempt that did not kill; the rest at the lowest health any member's client read ${boss} at across the attempt's pulls; an attempt no client read in the "no read" row above 100%`,
        ...lh,
      },
      { ...costTime, ...lh },
    ];
  }
  const bosses = bossesAxis(route);
  return [
    { id: DEFAULT_DUNGEON_VIEW_ID, title: "time × bosses", hint: `${TIME_AXIS.caption} against ${bosses.caption}`, x: TIME_AXIS, y: bosses, route, place: TIME_PLACE },
    { id: "cost-bosses", title: "cost × bosses", hint: `${COST_AXIS.caption} against ${bosses.caption}`, x: COST_AXIS, y: bosses, route, place: TIME_PLACE },
    costTime,
  ];
}

/** The `?view=` param on a dungeon tab: anything else, a ladder view's id or another board's included, is the board's default. */
export function dungeonViewParam(raw: string | string[] | undefined, route: BoardRoute, lowestHealth = false): DungeonView {
  const v = Array.isArray(raw) ? raw[0] : raw;
  const views = dungeonViews(route, lowestHealth);
  return views.find((w) => w.id === v) ?? views[0]!;
}

/** Whether a view is its board's default, the one the short address means. */
export function isDefaultDungeonView(view: DungeonView): boolean {
  return dungeonViews(view.route, view.lowestHealth === true)[0]!.id === view.id;
}

/* ------------------------------------------------------------------ points */

/** One board row on the chart: its best attempt, placed by the view's axes. */
export interface DungeonPoint {
  /** `boardRowKey`. */
  key: string;
  /** As the ladder's scatter names an entry (`characterSeriesLabel`). */
  label: string;
  model: string;
  /** The view's x reading of the best attempt. */
  x: number;
  /** The view's y reading of the best attempt. */
  y: number;
  row: DungeonRowView;
}

export interface DungeonPointsModel {
  points: DungeonPoint[];
  /** Rows with no point, and why: an attempt with no reading on an axis, or not cleared on a view of clears. */
  omitted: { label: string; why: string }[];
}

/**
 * The chart's points: one per row, at its best attempt, so a point and a row
 * read the same attempt. On the default view a cleared attempt is placed at
 * its time to clear, an uncleared one at the time of its last boss: speed
 * against progress, more bosses in less time top-left. The order is the
 * table's, which puts every cleared row first; the chart does not restate it.
 * A row whose best attempt has no reading on either axis, or did not clear on
 * a view of clears, is left off and named in the chart's note.
 */
export function dungeonPoints(rows: readonly DungeonRowView[], view: DungeonView): DungeonPointsModel {
  const points: DungeonPoint[] = [];
  const omitted: DungeonPointsModel["omitted"] = [];
  for (const row of rows) {
    const model = row.model ?? "(unnamed)";
    const label = characterSeriesLabel(model, row.effort);
    const a = row.best;
    if (view.clearedOnly === true && !a.cleared) {
      omitted.push({ label, why: view.route.size === null ? `not cleared, ${a.bosses.length} bosses` : `not cleared, ${a.bosses.length} of ${view.route.size} bosses` });
      continue;
    }
    const x = view.x.read(a);
    const y = view.y.read(a);
    if (x === null || y === null) {
      omitted.push({ label, why: x === null ? view.x.missing(a) : view.y.missing(a) });
      continue;
    }
    points.push({ key: boardRowKey(row), label, model, x, y, row });
  }
  return { points, omitted };
}

/**
 * The time axis: the playtime axis's steps (`timeTicks`), carried on to the
 * first tick at or past the latest point, since the last tick is the axis's
 * end and `timeTicks` may stop short of it.
 */
function clearTimeTicks(maxMs: number): number[] {
  const ticks = timeTicks(Math.max(60_000, maxMs));
  const step = ticks.length > 1 ? ticks[1]! - ticks[0]! : 60_000;
  while (ticks[ticks.length - 1]! < maxMs) ticks.push(ticks[ticks.length - 1]! + step);
  return ticks;
}

/** The bosses axis: every count from none to the route's all, so a step is a boss. */
const bossTicks = (n: number): number[] => Array.from({ length: Math.max(1, n) + 1 }, (_, i) => i);

/**
 * The points whose labels stand: the front of the cleared points and the
 * front of the rest, each by the view's own directions (less time and more
 * bosses on the default). One front over both would let an uncleared attempt
 * that got further faster hide the label of a cleared one the table ranks
 * above it. A point in the "no read" row (`DungeonAxis.noRead`) has no
 * reading to be on a front by, so it is named only while pointed at.
 */
export function standingKeys(points: readonly DungeonPoint[], view: DungeonView): Set<string> {
  const better = { x: view.x.better, y: view.y.better };
  const read = (p: DungeonPoint): boolean => view.y.noRead === undefined || p.y !== view.y.noRead;
  const front = (cleared: boolean): string[] => paretoSteps(points.filter((p) => p.row.best.cleared === cleared && read(p)), better).front.map((p) => p.key);
  return new Set([...front(true), ...front(false)]);
}

/**
 * A point's hover: the row's name, its best attempt, the optional boss by
 * `optional` (`BoardText.optional.name`) when it fell, its cost when it has
 * one, and its k of n. On a board that ranks by the lowest health, the
 * attempt is its kill and the time to it, or the boss's lowest health, or no
 * read.
 */
export function pointTitle(p: DungeonPoint, view: Pick<DungeonView, "route" | "lowestHealth">, optional?: string): string {
  const a = p.row.best;
  const route = view.route;
  const cost = a.costUsd === null || a.costUsd === undefined ? "" : `, ${fmtUsd(a.costUsd)}`;
  if (view.lowestHealth === true) {
    const boss = soleBoss(route);
    const h = healthReading(a, route);
    const reading =
      h === 0
        ? a.cleared && a.timeToClearMs !== null
          ? `${boss} killed in ${fmtDuration(a.timeToClearMs)}`
          : `${boss} killed ${fmtDuration(a.lastBossMs)} from launch`
        : h === null
          ? `no read of ${soleBoss(route, a.stoppedOn?.entry)}'s health`
          : `${soleBoss(route, a.stoppedOn?.entry)} at ${Math.round(h)}% at the lowest`;
    return `${p.label}: ${reading}${cost}; ${clearedText(p.row)} counted attempts cleared`;
  }
  const reading = a.cleared && a.timeToClearMs !== null ? `cleared in ${fmtDuration(a.timeToClearMs)}` : `last boss ${fmtDuration(a.lastBossMs)} from launch`;
  const cookie = a.cookie === true && optional !== undefined ? ` and ${optional}` : "";
  return `${p.label}: ${reading}, ${bossesText(a, route)} bosses${cookie}${cost}; ${clearedText(p.row)} counted attempts cleared`;
}
