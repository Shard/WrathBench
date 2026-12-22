/**
 * The arena tab's derivations (`components/ArenaBoard.tsx`), pure so they are
 * testable without a browser. Every figure is the viewer's (`api.arena`); this
 * file only words and shades them.
 */

import type { ArenaLadderView, ArenaMatchView, ArenaRecordView, ArenaResponse, ArenaRoundView, ArenaRowView } from "@viewer/api-types-arena";
import { fmtDuration, fmtUsd, modelDisplay, titleOf } from "./format";

/** The tab's `?episode=` value. Not an episode id: the board pools none, and one an episode took would be refused here. */
export const ARENA_TAB = "arena";

/** Whether `?episode=` names the arena tab. */
export function arenaParam(raw: string | string[] | undefined): boolean {
  return (Array.isArray(raw) ? raw[0] : raw) === ARENA_TAB;
}

export const ARENA_HINT = "head-to-head arena matches between models, ordered on one rating derived from them. Private: never published.";

/** A record as the page prints it everywhere: wins, draws, losses. */
export function recordText(r: ArenaRecordView): string {
  return `${r.w}–${r.d}–${r.l}`;
}

export function ratingText(row: Pick<ArenaRowView, "rating">): string {
  return row.rating === null ? "—" : String(Math.round(row.rating.rating));
}

/** Half the interval's width, as the figure beside the rating. */
export function intervalText(row: Pick<ArenaRowView, "rating">): string {
  return row.rating === null ? "" : `± ${Math.round((row.rating.hi - row.rating.lo) / 2)}`;
}

export function ratingTitle(row: Pick<ArenaRowView, "rating">): string {
  if (row.rating === null) return "no counted match, so no rating";
  return `95% interval ${Math.round(row.rating.lo)} to ${Math.round(row.rating.hi)}; two entrants whose intervals overlap are not told apart`;
}

export function costText(row: Pick<ArenaRowView, "cost">): string {
  if (row.cost === null) return "—";
  return `${fmtUsd(row.cost.perMatch)}${row.cost.estimated ? "*" : ""}`;
}

export function costTitle(row: Pick<ArenaRowView, "cost" | "matches">): string {
  const n = row.matches.w + row.matches.d + row.matches.l;
  if (n === 0) return "no counted match";
  if (row.cost === null) return "a run of its counted matches has no price, so there is no sum";
  return `${fmtUsd(row.cost.usd)} over ${n} counted match${n === 1 ? "" : "es"}, its own side only${row.cost.estimated ? "; part of it estimated at list price" : ""}`;
}

/** Whether a row opens a connected set the rows above it never met. */
export function opensSet(rows: readonly ArenaRowView[], i: number): boolean {
  const row = rows[i];
  const above = rows[i - 1];
  return row !== undefined && above !== undefined && row.set !== null && row.set !== above.set;
}

export interface GridCell {
  text: string;
  cls: string;
  title: string;
}

/** Row against column: the rounds, shaded by the match; an owed pair, a void one, and its own square say which they are. */
export function gridCell(row: ArenaRowView, col: ArenaRowView): GridCell {
  if (row.key === col.key) return { text: "", cls: "dim", title: "" };
  const names = `${nameOf(row)} against ${nameOf(col)}`;
  const g = row.against[col.key];
  const played = g === undefined ? 0 : g.matches.w + g.matches.d + g.matches.l;
  const voids = g === undefined || g.void === 0 ? null : `${g.void} void match${g.void === 1 ? "" : "es"}, counted nowhere`;
  if (g === undefined || played === 0) {
    const owed = row.owed !== null && col.owed !== null;
    return { text: voids !== null ? "void" : owed ? "owed" : "—", cls: voids !== null ? "warn" : "dim", title: titleOf(`${names}: ${owed ? "a match owed" : "not met"}`, voids) ?? "" };
  }
  const lead = g.matches.w - g.matches.l;
  return {
    text: recordText(g.rounds),
    cls: lead > 0 ? "ok" : lead < 0 ? "err" : "",
    title: titleOf(`${names}: rounds ${recordText(g.rounds)}, matches ${recordText(g.matches)} (won–drawn–lost)`, voids) ?? "",
  };
}

export function nameOf(row: Pick<ArenaRowView, "model" | "effort">): string {
  return row.effort === null ? modelDisplay(row.model) : `${modelDisplay(row.model)} · ${row.effort}`;
}

/** One round from side a's end: its letter, `*` where the record is less than two sides agreeing on a played-out round. */
export function roundMark(r: ArenaRoundView): { text: string; cls: string } {
  if (r.result === null) return { text: "?", cls: "warn" };
  const letter = r.result === "draw" ? "D" : r.result === "a" ? "W" : "L";
  const plain = r.reason === "server" && r.agreement === "both";
  return { text: plain ? letter : `${letter}*`, cls: r.result === "draw" ? "dim" : r.result === "a" ? "ok" : "err" };
}

/** Everything the record says of a round, for its hover. `a` and `b` are the two entrants' names. */
export function roundTitle(r: ArenaRoundView, a: string, b: string, perSide: number | null): string {
  const who = (x: "a" | "b" | "draw"): string => (x === "draw" ? "neither side" : x === "a" ? a : b);
  const parts: (string | null)[] = [
    `round ${r.round}: ${r.result === null ? "no result" : r.result === "draw" ? "a draw" : `${who(r.result)} won`}`,
    r.reason === "cap" ? `reached the time cap${r.server !== null && r.server !== "draw" ? `, where the server named ${who(r.server)}` : ""}` : null,
    r.stopped === null ? null : r.stopped === "both" ? "both had stopped" : `${who(r.stopped)} had stopped`,
    r.absent === null ? null : r.absent === "both" ? "neither could be brought into the arena" : `${who(r.absent)} could not be brought into the arena`,
    r.reason === "model-stopped" || r.reason === "absent" ? null : r.agreement === "one" ? "read from one side only" : r.agreement === "disagree" ? "the two sides read different results" : r.agreement === "none" ? "no scoreboard read" : null,
    r.map,
    r.durationMs === null ? null : fmtDuration(r.durationMs),
  ];
  if (r.totals !== null) {
    parts.push(`damage ${r.totals.a.damage.toLocaleString("en-US")} to ${r.totals.b.damage.toLocaleString("en-US")}`, `healing ${r.totals.a.healing.toLocaleString("en-US")} to ${r.totals.b.healing.toLocaleString("en-US")}`);
    if (perSide !== null && r.scored < perSide * 2) parts.push(`${r.scored} of ${perSide * 2} characters on the scoreboard`);
  }
  return titleOf(...parts) ?? "";
}

const VOID_TEXT: Record<string, string> = { "provider-refusal": "a provider refused a side", "harness-fault": "a fault of the harness" };

/** A match that counts nowhere, as a badge; null for one that counts. */
export function matchBadge(m: Pick<ArenaMatchView, "void" | "excluded">, a: string, b: string): { text: string; cls: string; title: string } | null {
  if (m.void !== null) {
    const side = m.void.side === null ? null : m.void.side === "a" ? a : b;
    return { text: "void", cls: "badge warn", title: titleOf(VOID_TEXT[m.void.reason] ?? m.void.reason, side, m.void.detail, "counted nowhere, and its pair still owes a match") ?? "" };
  }
  if (m.excluded !== null) return { text: "unrated", cls: "badge", title: m.excluded };
  return null;
}

/** What tells one table from another when the series holds several. */
export function ladderTitle(l: Pick<ArenaLadderView, "episode" | "series" | "group">): string {
  return [l.episode, l.series, l.group?.label].filter((x): x is string => typeof x === "string").join(" · ");
}

export function ratingHint(b: Pick<ArenaResponse, "ratingVersion" | "provisionalBelow">): string {
  return `Bradley-Terry over the counted matches, on Elo's scale: 1500 is the pool's middle, and 200 points is about three rounds in four. A match enters once, as its share of the three rounds, a draw as half. Provisional under ${b.provisionalBelow} counted matches. Derivation v${b.ratingVersion}.`;
}
