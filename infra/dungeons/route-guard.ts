/**
 * The module's drop guard, offline: whether the route the server's navmesh
 * gives a plain move passes the guard the module applies before it walks one
 * (wrath-mcp/module PROTOCOL.md, `drop`), or is refused. The entry check
 * (`entry-check.ts`) judges where a move ends on its own graph; a move that
 * ends inside the door can still be refused, because the route there climbs
 * or falls a ledge no client walks (Razorfen Kraul: a tunnel floor the mesh
 * joins to the door's only over the thorns above it, a 4.9y climb in one 4y
 * step).
 *
 * `route-guard.cpp` plans the route with the module's own code as it ships
 * (`wrath-mcp/module/src`: WbNav's corridor and smooth path, WbRoute's guard,
 * the steep re-plan's cost) on the pinned core's Detour, compiled here on
 * first use with the host's C++ compiler into a cache keyed by every source's
 * content. What it cannot read offline is the core's own floor under each
 * point (terrain and models): it stands each point on the mesh, as the
 * module's `Route::PointZ` does wherever the core's floor lifts a point more
 * than a yard over it, and it reads no water. So its verdict is the closest
 * truthful one the mesh gives, never a proof; the entry smoke after a release
 * is.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Point } from "./geometry";

/** The guard's verdict on one plain move's route. `rounds` counts the steep re-plans run; `drop` is the first refused step of the mesh's own route. */
export type GuardVerdict = {
  status: "ok" | "drop" | "no_route" | "start_off_mesh" | "target_off_mesh" | "no_mesh" | "bad_query";
  rounds?: number;
  replan?: string;
  why?: string;
  drop?: { x: number; y: number; z: number; dz: number };
  /** On a route the guard passes, its step nearest a refusal: `slack` over 0 would be refused (`closestStep`). */
  closest?: { x: number; y: number; z: number; dz: number; slack: number };
  points?: [number, number, number][];
};

/**
 * How near the guard's line a step may come before the offline verdict is no
 * longer to be trusted: the module judges a point at the core's floor
 * wherever that sits within `Route::MESH_LIFT_MAX` (1y) over the mesh, which
 * is all this reads, so either end of a step may stand higher or lower live
 * than here. Measured on Razorfen Kraul's refused entry, five members' routes
 * the module logged against this file's for the same spots: the same points to
 * the hundredth of a yard, and each step's rise off by -1.5 to +0.94y (5th and
 * 95th percentiles -0.58 and +0.66, 219 steps); a climb read as 4.9y here was
 * refused live at 5.3y.
 */
export const GUARD_MARGIN = 1;

/** Whether a route the guard passes passes it by less than `GUARD_MARGIN`. */
export function nearGuard(v: GuardVerdict): boolean {
  return v.status === "ok" && v.closest !== undefined && v.closest.slack > -GUARD_MARGIN;
}

/** Judges the route of a plain move from `from` to `to` on `map`. */
export type RouteGuard = (map: number, from: Point, to: Point) => GuardVerdict;

const ROOT = join(import.meta.dir, "..", "..");
/** The module's sources the guard compiles, as they ship in the pinned stack. */
export const STACK_SRC = join(ROOT, "wrath-mcp", "module", "src");

/** The sources one build compiles, from the pinned core (`core`) and the stack. */
function sources(core: string): { files: string[]; includes: string[] } {
  const detour = join(core, "deps", "recastnavigation", "Detour");
  const dt = (f: string) => join(detour, "Source", f);
  return {
    files: [
      join(import.meta.dir, "route-guard.cpp"),
      join(STACK_SRC, "WbNav.cpp"),
      join(STACK_SRC, "WbNavRecast.cpp"),
      join(core, "src", "common", "Navigation", "DetourExtended.cpp"),
      ...["DetourNavMesh.cpp", "DetourNavMeshQuery.cpp", "DetourCommon.cpp", "DetourNode.cpp", "DetourAlloc.cpp", "DetourAssert.cpp"].map(dt),
    ],
    includes: [join(detour, "Include"), join(core, "src", "common", "Navigation"), join(core, "src", "common", "Utilities"), STACK_SRC],
  };
}

/** The compiled guard, built once per content of its sources and headers. Throws with the reason where it cannot be built. */
export function buildRouteGuard(core: string): string {
  const { files, includes } = sources(core);
  const missing = files.filter((f) => !existsSync(f));
  if (missing.length) throw new Error(`the route guard needs ${missing.join(", ")} (the pinned core's Detour and the stack's module sources)`);
  const compiler = Bun.which("c++") ?? Bun.which("g++") ?? Bun.which("clang++");
  if (!compiler) throw new Error("the route guard needs a C++ compiler (c++, g++ or clang++) on PATH");
  const hash = createHash("sha256");
  for (const f of files) hash.update(readFileSync(f));
  for (const h of ["WbNav.h", "WbRoute.h"]) hash.update(readFileSync(join(STACK_SRC, h)));
  hash.update(compiler);
  const dir = join(tmpdir(), "wb-route-guard");
  const bin = join(dir, hash.digest("hex").slice(0, 16));
  if (existsSync(bin)) return bin;
  mkdirSync(dir, { recursive: true });
  const tmp = `${bin}.${process.pid}`;
  const r = Bun.spawnSync([compiler, "-std=c++20", "-O2", "-w", ...includes.flatMap((i) => ["-I", i]), ...files, "-o", tmp], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`the route guard did not compile: ${r.stderr.toString().slice(0, 2000)}`);
  renameSync(tmp, bin);
  return bin;
}

const key = (map: number, a: Point, b: Point) => [String(map), ...[a.x, a.y, a.z, b.x, b.y, b.z].map((n) => n.toFixed(2))].join(" ");

/** Runs the compiled guard over queries, one process for all of them. */
function run(bin: string, client: string, queries: readonly string[]): GuardVerdict[] {
  const r = Bun.spawnSync([bin, client], { stdin: Buffer.from(`${queries.join("\n")}\n`), stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`the route guard failed: ${r.stderr.toString().slice(0, 2000)}`);
  const lines = r.stdout.toString().trim().split("\n");
  if (lines.length !== queries.length) throw new Error(`the route guard answered ${lines.length} of ${queries.length} queries`);
  return lines.map((l) => JSON.parse(l) as GuardVerdict);
}

/**
 * The guard over a client data directory's mmaps, every answer kept; `prime`
 * judges many moves in one process ahead of the single calls that read them.
 */
export function routeGuard(core: string, client: string): RouteGuard & { prime(qs: readonly { map: number; from: Point; to: Point }[]): void } {
  const bin = buildRouteGuard(core);
  const known = new Map<string, GuardVerdict>();
  const guard = ((map: number, from: Point, to: Point) => {
    const k = key(map, from, to);
    if (!known.has(k)) known.set(k, run(bin, client, [k])[0]!);
    return known.get(k)!;
  }) as RouteGuard & { prime(qs: readonly { map: number; from: Point; to: Point }[]): void };
  guard.prime = (qs) => {
    const todo = [...new Set(qs.map((q) => key(q.map, q.from, q.to)).filter((k) => !known.has(k)))];
    if (!todo.length) return;
    run(bin, client, todo).forEach((v, i) => known.set(todo[i]!, v));
  };
  return guard;
}

const r1 = (n: number) => Math.round(n * 10) / 10;

/** One line for a verdict the guard refuses: where the route's first refused step is and what it does. */
export function describeGuard(v: GuardVerdict): string {
  if (v.status === "ok") {
    const passes = v.rounds ? `the route passes the drop guard after ${v.rounds} steep re-plan(s)` : "the route passes the drop guard";
    const c = v.closest;
    return nearGuard(v) && c ? `${passes} by under ${GUARD_MARGIN}y: a ${c.dz > 0 ? "climb" : "fall"} of ${Math.abs(r1(c.dz))}y in one step from (${r1(c.x)}, ${r1(c.y)}, ${r1(c.z)}), ${Math.abs(r1(c.slack))}y inside the guard's line` : passes;
  }
  if (v.status === "drop" && v.drop) {
    const top = v.points?.length ? Math.max(...v.points.map((p) => p[2])) : null;
    return `the drop guard refuses the route: a ${v.drop.dz > 0 ? "climb" : "fall"} of ${Math.abs(r1(v.drop.dz))}y in one step from (${r1(v.drop.x)}, ${r1(v.drop.y)}, ${r1(v.drop.z)})${top !== null ? `, the route rising to z ${r1(top)}` : ""}, and the steep re-plan finds none it passes (${v.replan ?? "drop"})`;
  }
  return `the module's planner has no route (${v.status}${v.why ? `: ${v.why}` : ""})`;
}
