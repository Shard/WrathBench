/**
 * What the map adds inside a dungeon or a raid: a health ring round each
 * character's pip, the bar of the boss being fought, the bosses among the
 * units in view. The encounters themselves are the viewer's derivation
 * (`@viewer/encounters`); this is how the page reads them at a moment.
 * Pure, so what the map claims is testable without a browser.
 */

import { BOSS_ENTRIES, creatureName, dungeonsOnMap } from "@runner/dungeons";
import { bossHealthAt, bossPlaceAt, encounterAt, lastEndedAt, type Encounter } from "@viewer/encounters";
import { lostLabel } from "@viewer/timeline-marks";

/** Whether a map is an instance of the dungeon registry: where the rings and the boss bar are drawn. */
export function isInstanceMap(map: number): boolean {
  return dungeonsOnMap(map).length > 0;
}

/** How long a fight's result stays on the boss bar after it ends, on the run's own clock. */
export const RESULT_MS = 12_000;

/** Below this share of health a ring is drawn in the warning colour. */
export const RING_LOW = 0.35;

/** A pip's health ring: the share of health left, null where no reading says, and whether the character is down. */
export interface HealthRing {
  f: number | null;
  down: boolean;
}

/** The ring for a character's gauges (`gaugesOf`): down when the trace says dead, or its health reads zero. */
export function healthRing(g: { health?: number | null | undefined; maxHealth?: number | null | undefined; dead?: true | undefined }): HealthRing {
  const hp = g.health ?? null;
  const max = g.maxHealth ?? null;
  const f = hp === null || max === null || max <= 0 ? null : Math.min(1, Math.max(0, hp / max));
  return { f, down: g.dead === true || f === 0 };
}

/** A ring as one short string, so a frame knows when any pip's ring has to be drawn again. */
export function ringKey(r: HealthRing): string {
  return `${r.down ? "x" : ""}${r.f === null ? "-" : Math.round(r.f * 50)}`;
}

/** The boss bar at a moment. */
export interface BossBar {
  entry: number;
  name: string;
  /** Health in percent, 0 to 100; null where no reading says (a boss nobody's target read, killed or not yet). */
  hp: number | null;
  /** "pull 3", where the boss has been pulled more than once so far; else null. */
  pull: string | null;
  /** Since the pull, in ms; frozen at the end once it is over. */
  elapsedMs: number;
  /** Set once the fight is over, for the few seconds its result stays up. */
  result: { kind: "kill" | "lost"; text: string } | null;
}

/** A fight is one creature's: a member of an encounter of several is named as itself. */
const nameOf = (entry: number): string => creatureName(entry) ?? `boss ${entry}`;

/**
 * A replay's boss bar at `ts`: the encounter under way, or the one that
 * ended within `RESULT_MS`, with how it ended. Null between fights.
 */
export function bossBarAt(encounters: readonly Encounter[], ts: number): BossBar | null {
  const open = encounterAt(encounters, ts);
  const e = open ?? lastEndedAt(encounters, ts);
  if (e === null || e.pull === e.end) return null;
  const over = open === null;
  if (over && ts - e.end! > RESULT_MS) return null;
  const pull = e.attempt > 1 ? `pull ${e.attempt}` : null;
  return {
    entry: e.entry,
    name: nameOf(e.entry),
    hp: over ? (e.outcome === "kill" ? 0 : e.low) : bossHealthAt(e, ts),
    pull,
    elapsedMs: (over ? e.end! : ts) - e.pull,
    result: !over ? null : e.outcome === "kill" ? { kind: "kill", text: "killed" } : { kind: "lost", text: lostLabel(e) },
  };
}

/** What one live character's trace says of itself and its target, as far as a boss bar needs. */
export interface LiveFighter {
  dead: boolean;
  ghost: boolean;
  combat: boolean;
  target: { kind: string; entry?: number; hpPct?: number } | null;
}

/**
 * The live map's boss bar: the registered boss some character who is alive
 * and in combat has targeted, below full health. Where they read different
 * numbers (one of them out of range), the lowest: health only falls in a
 * fight. No pull count and no clock: the live feed holds a few minutes, not
 * the run.
 */
export function liveBossBar(fighters: readonly (LiveFighter | null)[]): BossBar | null {
  let best: { entry: number; hp: number } | null = null;
  for (const f of fighters) {
    if (f === null || f.dead || f.ghost || !f.combat) continue;
    const t = f.target;
    if (t === null || t.kind !== "creature" || t.entry === undefined || t.hpPct === undefined || !BOSS_ENTRIES.has(t.entry)) continue;
    if (t.hpPct >= 100 || t.hpPct <= 0) continue;
    if (best === null || (t.entry === best.entry && t.hpPct < best.hp)) best = { entry: t.entry, hp: t.hpPct };
  }
  return best === null ? null : { entry: best.entry, name: nameOf(best.entry), hp: best.hp, pull: null, elapsedMs: 0, result: null };
}

/** Two bars that draw the same: the bar's signal changes only when what it shows does. */
export function sameBossBar(a: BossBar | null, b: BossBar | null): boolean {
  if (a === null || b === null) return a === b;
  return a.entry === b.entry && a.hp === b.hp && a.pull === b.pull && Math.floor(a.elapsedMs / 1000) === Math.floor(b.elapsedMs / 1000) && a.result?.text === b.result?.text;
}

/** `m:ss`, for the bar's clock. */
export function fightClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * The creature entry a unit's guid names, or null for a guid that is no
 * creature's or vehicle's: the 3.3.5 layout, the high type in the top 16
 * bits and the entry in the 24 below them. What says a unit in view is a
 * boss, since a nearby dot carries its guid and not its entry.
 */
export function creatureEntryOfGuid(guid: string): number | null {
  let g: bigint;
  try {
    g = BigInt(guid);
  } catch {
    return null;
  }
  const high = Number(g >> 48n) & 0xfff0;
  if (high !== 0xf130 && high !== 0xf150) return null;
  return Number((g >> 24n) & 0xffffffn);
}

/** Whether a unit in view is a boss of the dungeon registry. */
export function isBossGuid(guid: string): boolean {
  const entry = creatureEntryOfGuid(guid);
  return entry !== null && BOSS_ENTRIES.has(entry);
}

/** Where a pip is drawn once the pips stacked on it are fanned out: its place, the side its name goes on, and whether it was moved. */
export interface SpreadPoint {
  sx: number;
  sy: number;
  side: 1 | -1;
  moved: boolean;
}

/**
 * Screen points with every stack fanned out: points closer than `gap` to one
 * another (directly, or through others) are one stack, laid on a circle round
 * the spot they share, `gap` apart, in the order given, clockwise from the top.
 * Names go outward: on the right for the right half, on the left for the
 * left. A point with nothing near it stays where it is. One pass: a fanned
 * stack is not tested against its neighbours again.
 */
export function spreadStacked(points: readonly { sx: number; sy: number }[], gap: number): SpreadPoint[] {
  const group = points.map((_, i) => i);
  const find = (i: number): number => {
    while (group[i] !== i) i = group[i] = group[group[i]!]!;
    return i;
  };
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      if (Math.hypot(points[i]!.sx - points[j]!.sx, points[i]!.sy - points[j]!.sy) < gap) group[find(j)] = find(i);
    }
  }
  const stacks = new Map<number, number[]>();
  points.forEach((_, i) => stacks.set(find(i), [...(stacks.get(find(i)) ?? []), i]));
  const out: SpreadPoint[] = points.map((p) => ({ sx: p.sx, sy: p.sy, side: 1, moved: false }));
  for (const members of stacks.values()) {
    const n = members.length;
    if (n < 2) continue;
    const cx = members.reduce((a, i) => a + points[i]!.sx, 0) / n;
    const cy = members.reduce((a, i) => a + points[i]!.sy, 0) / n;
    const r = gap / (2 * Math.sin(Math.PI / n));
    members.forEach((i, k) => {
      // Half a step off the top, so no pip sits where its neighbour's name would go.
      const a = -Math.PI / 2 + (2 * Math.PI * (k + 0.5)) / n;
      const cos = Math.cos(a);
      out[i] = { sx: cx + r * cos, sy: cy + r * Math.sin(a), side: cos < -1e-9 ? -1 : 1, moved: true };
    });
  }
  return out;
}

/** The boss's pin on a replay's map: where the record placed it, and whether it has been killed. */
export interface BossPin {
  entry: number;
  name: string;
  map: number;
  x: number;
  y: number;
  dead: boolean;
}

/**
 * A replay's boss pin at `ts`: the boss of the encounter the bar shows (under
 * way, or ended within `RESULT_MS`), where its last reading placed it. Null
 * between fights, and for a record that never said where its target was.
 */
export function bossPinAt(encounters: readonly Encounter[], ts: number): BossPin | null {
  const open = encounterAt(encounters, ts);
  const e = open ?? lastEndedAt(encounters, ts);
  if (e === null || e.pull === e.end) return null;
  if (open === null && ts - e.end! > RESULT_MS) return null;
  const at = bossPlaceAt(e, ts);
  return at === null ? null : { entry: e.entry, name: nameOf(e.entry), ...at, dead: open === null && e.outcome === "kill" };
}
