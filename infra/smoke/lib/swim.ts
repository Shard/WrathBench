/**
 * The swim smoke's Coilfang verdicts (infra/smoke/swim.ts `--coilfang`), kept
 * apart so they are checked without a live stack: what a move under the
 * surface, a flight into water, a swimmer's jump and a drowning must show
 * (wrath-mcp/module/PROTOCOL.md, move_to "Swimming"; wrath-mcp/docs/CONTRACTS.md,
 * "Pathing", the water paragraph).
 *
 * Every input is plain data, as the wire and the SDK's results carry it, so
 * this holds whichever SDK the checkout pins.
 */

import { dist2d, fmt } from "./geo";

type Point = { x: number; y: number; z: number };

export type Verdict = { ok: true } | { ok: false; problems: string[] };
const verdict = (problems: string[]): Verdict => (problems.length === 0 ? { ok: true } : { ok: false, problems });

/** The fields of a move verdict these read: the SDK's `MoveResult`, with `position` or the wire's `pos`. */
export type MoveAnswer = { ok?: boolean; status: string; position?: Point; pos?: Point; reachedPos?: Point; swim?: boolean; hint?: string };

/** How far a 3D arrival may settle from the point asked for: across, and in height. */
export const ARRIVE_ACROSS = 2;
export const ARRIVE_HEIGHT = 2.5;

/**
 * A move under the surface arrived where it was sent, height included: a
 * swimmer is not put back on the surface or the bed. A refused swim line is
 * named with where it stopped, the evidence a failure needs.
 */
export function judgeArrival(r: MoveAnswer, target: Point): Verdict {
  const at = r.position ?? r.pos;
  if (r.status !== "arrived") {
    const line = r.swim === true ? "a refused swim line" : "a refusal of the mesh";
    return verdict([`answered ${r.status}${r.reachedPos ? ` (${line}, clear as far as ${fmt(r.reachedPos)})` : ""}, want arrived at ${fmt(target)}`]);
  }
  if (!at) return verdict(["arrived with no position"]);
  const problems: string[] = [];
  if (dist2d(at, target) > ARRIVE_ACROSS) problems.push(`arrived at ${fmt(at)}, ${dist2d(at, target).toFixed(1)}y across from ${fmt(target)}`);
  if (Math.abs(at.z - target.z) > ARRIVE_HEIGHT) problems.push(`arrived at z ${at.z.toFixed(1)}, ${Math.abs(at.z - target.z).toFixed(1)}y from the z asked for (${target.z.toFixed(1)})`);
  return verdict(problems);
}

/** How far a refusal's `reachedPos` may lie from the point a live walk of the release read it at. */
export const REACHED_TOLERANCE = 3;

/**
 * A move refused `path_incomplete` with its `reachedPos` within `tolerance`
 * yards (3D) of `want`, and with `swim` when `swim` is asked for: where a
 * refused line stops is the evidence, so both points are named on a miss.
 */
export function judgeRefusedAt(r: MoveAnswer, want: Point, o: { swim?: boolean; tolerance?: number } = {}): Verdict {
  const tolerance = o.tolerance ?? REACHED_TOLERANCE;
  if (r.status !== "path_incomplete") {
    const at = r.reachedPos ?? r.position ?? r.pos;
    return verdict([`answered ${r.status}${at ? ` at ${fmt(at)}` : ""}, want path_incomplete with reachedPos near ${fmt(want)}`]);
  }
  const problems: string[] = [];
  if (o.swim === true && r.swim !== true) problems.push("refused without swim, want the refused swim line's swim: true");
  if (!r.reachedPos) problems.push(`no reachedPos, want one near ${fmt(want)}`);
  else {
    const off = Math.hypot(r.reachedPos.x - want.x, r.reachedPos.y - want.y, r.reachedPos.z - want.z);
    if (off > tolerance) problems.push(`reachedPos ${fmt(r.reachedPos)}, ${off.toFixed(1)}y from ${fmt(want)} (tolerance ${tolerance}y)`);
  }
  return verdict(problems);
}

/** A breath, fatigue or fire bar as `state.self.mirrorTimers` holds it, `ts` the epoch ms its `value` was stamped at. */
export type Timer = { type?: string; typeId: number; value: number; max: number; scale: number; ts?: number };

/**
 * The breath left at `now`, in ms: the bar's `value` run on at its `scale`
 * from its `ts`, within 0 and its max; the full 180s when there is no bar (on
 * land, at the surface), since the server sends none until breath runs.
 */
export function breathLeftMs(timers: readonly Timer[], now: number, max = 180_000): number {
  const b = timers.find((t) => t.typeId === 1);
  if (!b) return max;
  const run = b.ts === undefined ? 0 : Math.max(0, now - b.ts) * b.scale;
  return Math.min(b.max, Math.max(0, b.value + run));
}

/** The breath bar running down (`SMSG_START_MIRROR_TIMER` type 1, scale -1) at the server's 180s, or why not. */
export function judgeBreathRunning(timers: readonly Timer[], max = 180_000): Verdict {
  const b = timers.find((t) => t.typeId === 1);
  if (!b) return verdict(["no breath bar (no SMSG_START_MIRROR_TIMER type 1)"]);
  const problems: string[] = [];
  if (b.scale >= 0) problems.push(`the breath bar is refilling (scale ${b.scale}), not running down`);
  if (b.max !== max) problems.push(`the breath bar's max is ${b.max}, want ${max} (WaterBreath.Timer)`);
  return verdict(problems);
}

/** No breath bar running down: a body at the surface, on land, or a ghost (whose timers the core never runs). */
export function judgeNoBreath(timers: readonly Timer[]): Verdict {
  const b = timers.find((t) => t.typeId === 1 && t.scale < 0);
  return verdict(b ? [`a breath bar runs (${Math.round(b.value / 1000)}s of ${b.max / 1000}s)`] : []);
}

/** The jump while swimming: refused with nothing sent, its hint pointing at a moveTo upward. */
export function judgeSwimJump(r: { ok?: boolean; status?: string; hint?: string }): Verdict {
  const problems: string[] = [];
  if (r.ok !== false || r.status !== "swimming") problems.push(`jump answered ${String(r.status)}, want the swimming refusal`);
  const hint = r.hint ?? "";
  if (!/moveTo a point above you/.test(hint)) problems.push(`the hint does not point at a moveTo upward: ${JSON.stringify(hint)}`);
  if (!/Nothing was sent/.test(hint)) problems.push("the hint does not say nothing was sent");
  return verdict(problems);
}

/** `SMSG_ENVIRONMENTAL_DAMAGE_LOG` as the stream carries it, with the event's time. */
export type EnvDamage = { victimGuid: unknown; type: number; amount: number; ts: number };
export const DAMAGE_DROWNING = 1;
export const DAMAGE_FALLING = 2;

/** No drowning tick landed: a route under the surface came out with breath to spare. */
export function judgeNoDrowning(hits: readonly EnvDamage[]): Verdict {
  const drown = hits.filter((h) => h.type === DAMAGE_DROWNING);
  return verdict(drown.length > 0 ? [`${drown.length} drowning tick(s) landed (${drown.map((h) => h.amount).join(", ")}): the breath bar emptied on the way`] : []);
}

/** The fastest a swimmer goes with no speed aura: the 4.72 y/s base swim speed, with slack. */
export const SWIM_PACE_MAX = 5.5;

/**
 * A flight into the lake on a flying mount: the server took the mount off
 * (the swim flag removes `NOT_ABOVEWATER` auras), the character can no longer
 * fly and is not left hovering, the leg reached the depth asked for at swim
 * speed (its `underWater` yards took at least what a swimmer takes; a flier
 * goes three times as fast or more), and no fall was dealt.
 */
export function judgeFlightIntoWater(o: {
  result: MoveAnswer;
  target: Point;
  mounted: boolean | undefined;
  canFly: boolean | undefined;
  airborne: boolean | undefined;
  damage: readonly EnvDamage[];
  hpBefore: number;
  hpAfter: number | undefined;
  legMs: number;
  underWater: number;
}): Verdict {
  const problems: string[] = [];
  const arrival = judgeArrival(o.result, o.target);
  if (!arrival.ok) problems.push(...arrival.problems.map((p) => `the flight: ${p}`));
  if (o.mounted !== false) problems.push(`still mounted (${String(o.mounted)}): the server did not remove the flying mount on entering water`);
  if (o.canFly !== false) problems.push(`canFly is ${String(o.canFly)}, want false once the mount is off`);
  if (o.airborne !== false) problems.push(`airborne is ${String(o.airborne)}, want false in the water`);
  const swimMs = (o.underWater / SWIM_PACE_MAX) * 1000;
  if (o.legMs < swimMs) problems.push(`the leg took ${(o.legMs / 1000).toFixed(1)}s, under the ${(swimMs / 1000).toFixed(1)}s its ${o.underWater.toFixed(0)}y under water take at swim speed`);
  const falls = o.damage.filter((d) => d.type === DAMAGE_FALLING);
  if (falls.length > 0) problems.push(`fall damage dealt: ${falls.map((d) => d.amount).join(", ")}`);
  if (o.hpAfter === undefined || o.hpAfter < o.hpBefore) problems.push(`health ${o.hpBefore} -> ${String(o.hpAfter)}`);
  return verdict(problems);
}

/**
 * A drowning: once the breath bar empties, `DAMAGE_DROWNING` ticks on the
 * character about once a second until it dies. `hits` are this character's
 * environmental damage events, in order.
 */
export function judgeDrowning(hits: readonly EnvDamage[], died: boolean, minHits = 2): Verdict {
  const drown = hits.filter((h) => h.type === DAMAGE_DROWNING);
  const problems: string[] = [];
  if (drown.length < minHits) problems.push(`${drown.length} drowning tick(s) (SMSG_ENVIRONMENTAL_DAMAGE_LOG type 1), want at least ${minHits}`);
  for (let i = 1; i < drown.length; i++) {
    const gap = drown[i]!.ts - drown[i - 1]!.ts;
    if (gap < 500 || gap > 2500) {
      problems.push(`drowning ticks ${gap}ms apart (want about a second)`);
      break;
    }
  }
  const other = hits.filter((h) => h.type !== DAMAGE_DROWNING);
  if (other.length > 0) problems.push(`other environmental damage: types ${other.map((h) => h.type).join(", ")}`);
  if (!died) problems.push("the character did not die");
  return verdict(problems);
}
