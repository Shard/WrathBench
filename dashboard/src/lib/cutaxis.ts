/**
 * A match's clock with everything but its rounds cut out: the rounds laid end
 * to end, each with its short lead and tail, so the bar and the time beside it
 * are fight time. The page's cursor, `?t=` and the remembered place stay real
 * time; only the bar and the playback read this.
 *
 * With `lib/match.ts`, its one importer, it is in no public chunk.
 */

import type { AttemptBand, TimelineMark } from "@viewer/timeline-marks";
import type { Span } from "./timeline";
import type { TimelineStore } from "./timelinestore";

export interface CutAxis {
  /** What is kept, in real time, oldest first. */
  kept: readonly Span[];
  /** The kept stretches' length together. */
  total: number;
  /** Where one round meets the next, in cut time. */
  seams: readonly number[];
  /** Real time to cut time; a time that was cut is where the next round starts, one past the end the end. */
  cut(ts: number): number;
  /** Cut time to real time; a seam is the later round's start. */
  real(at: number): number;
  /** The nearest real time that was kept, by the same rule. */
  land(ts: number): number;
  /** The marks and bands inside the rounds, in cut time. */
  marks(list: readonly TimelineMark[]): TimelineMark[];
  bands(list: readonly AttemptBand[]): AttemptBand[];
}

/** Null with nothing kept. The stretches are in order; one that would overlap the one before starts where that ends. */
export function cutAxis(stretches: readonly Span[]): CutAxis | null {
  const kept: Span[] = [];
  const starts: number[] = [];
  let total = 0;
  for (const s of stretches) {
    const from = Math.max(s.from, kept.at(-1)?.to ?? -Infinity);
    if (s.to <= from) continue;
    kept.push({ from, to: s.to });
    starts.push(total);
    total += s.to - from;
  }
  const last = kept.at(-1);
  if (last === undefined) return null;
  const land = (ts: number): number => {
    const s = kept.find((k) => ts <= k.to);
    return s === undefined ? last.to : Math.max(s.from, ts);
  };
  const cut = (ts: number): number => {
    const at = land(ts);
    const i = kept.findIndex((k) => at <= k.to);
    return starts[i]! + at - kept[i]!.from;
  };
  const inside = (ts: number): boolean => kept.some((k) => ts >= k.from && ts <= k.to);
  return {
    kept,
    total,
    seams: starts.slice(1),
    cut,
    land,
    real: (at) => {
      const c = Math.min(total, Math.max(0, at));
      const i = Math.max(0, starts.filter((s) => s <= c).length - 1);
      return kept[i]!.from + c - starts[i]!;
    },
    marks: (list) => list.filter((m) => inside(m.ts)).map((m) => ({ ...m, ts: cut(m.ts) })),
    bands: (list) => list.map((b) => ({ ...b, from: cut(b.from), to: b.to === null ? null : cut(b.to) })),
  };
}

/** The edge of a match being played, for the bar's live button. */
export interface LiveEdge {
  live: () => boolean;
  following: () => boolean;
  join: () => void;
}

/**
 * The page's timeline as the bar draws it: the same focus, playback and speed,
 * read and moved in cut time. The bar needs to know nothing of the cut. A
 * match is hours short of a span that zooms, so this one never does.
 */
export function cutTimeline(tl: TimelineStore, axis: () => CutAxis | null, edge: LiveEdge): TimelineStore {
  const span = (): Span | null => {
    const a = axis();
    return a === null ? null : { from: 0, to: a.total };
  };
  const cut = (ts: number): number => axis()?.cut(ts) ?? 0;
  const never = (): void => {};
  return {
    ...tl,
    span,
    shown: span,
    at: () => cut(tl.at()),
    focus: () => {
      const f = tl.focus();
      return f === null ? null : cut(f);
    },
    seek: (at, by) => tl.seek(axis()?.real(at) ?? at, by),
    live: edge.live,
    following: edge.following,
    goLive: edge.join,
    view: () => null,
    zoomable: () => false,
    zoom: never,
    pan: never,
    centre: never,
    fit: never,
  };
}
