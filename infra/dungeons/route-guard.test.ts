/**
 * The offline drop guard (`route-guard.ts`) builds from the stack's module
 * sources as they ship and the pinned core's Detour, and answers a query a
 * line. It needs the core's tree (`deps/azerothcore`, or `WB_AZEROTHCORE`) and
 * a C++ compiler, which CI has neither of, so it is skipped, visibly, without
 * them; its verdicts on real routes are the generator's to print.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeGuard, routeGuard } from "./route-guard";

const core = process.env.WB_AZEROTHCORE ?? join(import.meta.dir, "..", "..", "deps", "azerothcore");
const buildable = existsSync(join(core, "deps", "recastnavigation", "Detour")) && (Bun.which("c++") ?? Bun.which("g++") ?? Bun.which("clang++")) !== null;

test.skipIf(!buildable)("compiles from the module's sources and the core's Detour, and says where a map has no mesh", () => {
  const client = mkdtempSync(join(tmpdir(), "wb-route-guard-"));
  try {
    const guard = routeGuard(core, client);
    const v = guard(1, { x: 1, y: 2, z: 3 }, { x: 4, y: 5, z: 6 });
    expect(v).toEqual({ status: "no_mesh" });
    expect(describeGuard(v)).toBe("the module's planner has no route (no_mesh)");
  } finally {
    rmSync(client, { recursive: true, force: true });
  }
}, 120_000);
