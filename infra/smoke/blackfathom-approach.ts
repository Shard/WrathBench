/**
 * The way into Blackfathom Deeps from the coast, through the flooded temple:
 * a probe that proves, or names where it stops, the return a released party
 * makes from the coast to the instance (wrath-mcp/docs/CONTRACTS.md,
 * "Pathing", the water paragraph).
 *
 * What it settles. A released party on the temple's coast side could never
 * walk back to the instance portal: every move answered `path_incomplete` or
 * `target_off_mesh`. Read offline (the server's mmaps), the portal's ground
 * reaches the coast only across the temple's pool, whose water surface (z
 * about -17.3) is three pieces of mesh with a seam about a yard wide between
 * each: a north-east piece joined to the portal's ground, a middle piece
 * joined to nothing, and a south-west piece joined to the coast. Its first run
 * on a released build (wrath-mcp 505ad70) found the surface hold at z -19.07
 * and every crossing between pieces refused by the mesh: a move between two
 * points in the water that are not under the surface took the mesh's route
 * alone. wrath-mcp then swims the straight line across when the mesh refuses
 * water a swimmer could swim to (PROTOCOL.md, move_to, "Under the surface").
 * This run says whether that line is clear here.
 *
 * One throwaway level-80 character (`blackfathom-pool`, at the pool's
 * north-east edge on the portal's side) on MODULE_ACCOUNT (default SMOKE3;
 * never PROBE, a reference run's), deleted at the end, moves in order:
 *   1. out: into the north-east piece, then across each seam to the coast,
 *      at the surface, or, where the surface line is refused, under it (a
 *      dive to z -21.5, under the surface hold by more than a yard and over
 *      the bed at about -22.6, across, and up); then ashore to the room the
 *      party reached (4120.8, 898.4) and up to its ledge (4155, 894, -1.5);
 *   2. the party's own failed move from the ledge to the portal's ground
 *      (4249, 748, -24), as one move;
 *   3. back the way a player goes: from the ledge into the south-west piece,
 *      across each seam the same way as out, and to the portal's ground,
 *      which lies inside the entrance's areatrigger (257, radius 12 round
 *      (4252.4, 757.0)), so a walk there that arrives takes the character
 *      into map 48 (`transferred`).
 * Every move's line names its status, where it ended, any reachedPos, swim,
 * meshZ and dz, and its hint. A move that does not arrive is a FINDING line,
 * not a failure: the probe asserts nothing about the answers, and the last
 * line says whether the return reached map 48. It exits 1 only when it could
 * not ask (no login, no answer). The module's own reading of each move:
 *
 *   bun wb inspect audit --smoke blackfathom-approach --op move_swim,move_path --since 1h
 *
 * whose `move_swim` lines say whether the server read the start and the point
 * as water a body swims in (`startSwims`, `targetSwims`) and under the surface
 * (`startBelow`, `targetBelow`), and which leg was swum (`direct`, `across`),
 * and its `move_path` lines the route walked.
 *
 * On demand only, never in the suite or a gate (about five minutes, and one
 * of the account's five instances an hour):
 *
 *   bun wb smoke blackfathom-approach
 *
 * Coordinates are harness tooling's, not an agent run's (the observation
 * contract does not apply to this script), read off the server's mmaps and
 * the probe's first run.
 */

import { connect, type MoveResult, type WrathClient } from "@wrathbench/sdk";
import { BFD_POOL_EDGE } from "../fixtures/scenarios";
import { applyScenario, deleteFixtureCharacters, ensureFixtureCharacter, type FixtureContext } from "./lib/fixture";
import { MODULE_SECRET } from "./lib/auth";
import { moduleBase, moduleHealth } from "./lib/module";
import { probeName } from "./lib/name";
import { createSessionWithBackoff as loginWithBackoff, selfPosition } from "./lib/sdk";
import { smokeToken } from "./lib/session";
import { stampedLog } from "./lib/report";

type Pt = { x: number; y: number; z: number };

const BASE = moduleBase();
const SMOKE = "blackfathom-approach";
/**
 * The wait for one move's verdict, by route length: the most one move reaches
 * (250y in a straight line) along a route three times that, at the slowest
 * pace a walk here goes (swimming, 4.72 y/s base), and slack. The first run's
 * last move, a 411y walk, outlasted a flat 60s.
 */
const SWIM_YPS = 4.72;
const VERDICT_SLACK_MS = 30_000;
const MOVE_TIMEOUT_MS = Math.round(((3 * 250) / SWIM_YPS) * 1000) + VERDICT_SLACK_MS;
/** Under the surface: more than a yard under the surface hold (z -19.07 here on the first run), over the beds (about -22.6). */
const UNDER = -21.5;
const SURFACE = -17.3;

/** The pool's three pieces of surface mesh, a point well inside each (read off the mmaps). */
const NORTH_EAST: Pt = { x: 4155, y: 912, z: SURFACE };
const MIDDLE: Pt = { x: 4142, y: 908, z: SURFACE };
const SOUTH_WEST: Pt = { x: 4135, y: 893, z: SURFACE };
const under = (p: Pt): Pt => ({ ...p, z: UNDER });
/** The coast-side room the party reached, and the ledge over the pool it asked from. */
const COAST_ROOM: Pt = { x: 4120.8, y: 898.4, z: -7.04 };
const COAST_LEDGE: Pt = { x: 4155, y: 894, z: -1.5 };
/** The instance portal's ground, as the party asked for it: inside the entrance's areatrigger 257. */
const PORTAL_GROUND: Pt = { x: 4249, y: 748, z: -24 };
const INSTANCE_MAP = 48;

const started = Date.now();
const log = stampedLog(SMOKE, started, 6);
const fmt = (p: Pt): string => `(${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(2)})`;

class SmokeFailed extends Error {}
function fail(m: string): never {
  throw new SmokeFailed(m);
}

async function main(): Promise<number> {
  const account = process.env.MODULE_ACCOUNT ?? "SMOKE3";
  if (account === "PROBE") fail("MODULE_ACCOUNT=PROBE is a reference run's account; name another");
  const character = process.env.SMOKE_CHARACTER ?? probeName("Bf");
  const run = crypto.randomUUID();
  const ctx: FixtureContext = {
    base: BASE,
    account,
    character,
    token: smokeToken(SMOKE, { id: run }),
    log,
    fail,
    createAndLogout: async () => {
      const c = await connect({ baseUrl: BASE, token: smokeToken(SMOKE, { id: run, suffix: "create" }), secret: MODULE_SECRET });
      try {
        await loginWithBackoff(c, { account, character, log, fail });
        await c.logout();
      } finally {
        c.close();
      }
    },
  };
  const health = await moduleHealth(BASE);
  if (health.ok !== true) {
    log(`FAIL: module health not ok: ${JSON.stringify(health)}`);
    return 1;
  }
  log(`health ok: build=${health.build ?? "?"}; ${character} on ${account}`);
  const findings: string[] = [];
  let returned = false;
  let c: WrathClient | undefined;
  try {
    await ensureFixtureCharacter(ctx);
    await applyScenario(ctx, "blackfathom-pool");
    c = await connect({ baseUrl: BASE, token: smokeToken(SMOKE, { id: run, suffix: "play" }), secret: MODULE_SECRET });
    await loginWithBackoff(c, { account, character, log, fail });
    const p = await selfPosition(c, fail);
    log(`${character} in world at ${fmt(p)} on map ${p.map} (blackfathom-pool, staged at ${fmt(BFD_POOL_EDGE)})`);
    await Bun.sleep(2000);
    const client = c;
    const at = (): Pt => client.state.self.position?.value ?? fail("no position");

    /**
     * One move, its whole answer logged; one that does not arrive (or, for
     * the portal, transfer) is a finding. Its verdict is waited for as long
     * as the longest route one move can take, at swimming pace.
     */
    const go = async (step: string, to: Pt): Promise<MoveResult> => {
      const t = Date.now();
      const r = await client.moveTo(to, { timeout: MOVE_TIMEOUT_MS });
      const extra = [
        !r.ok && r.reachedPos ? `reachedPos ${fmt(r.reachedPos)}` : "",
        !r.ok && r.swim ? "swim" : "",
        r.ok && "meshZ" in r && r.meshZ !== undefined ? `meshZ ${r.meshZ.toFixed(2)}` : "",
        !r.ok && r.dz !== undefined ? `dz ${r.dz.toFixed(2)}` : "",
        "pathLength" in r && r.pathLength !== undefined ? `route ~${Math.round(r.pathLength)}y` : "",
      ].filter(Boolean);
      const breath = client.state.self.mirrorTimers.some((m) => m.typeId === 1 && m.scale < 0) ? "breath running" : "no breath bar running";
      const map = client.state.self.position?.value.map;
      log(`  ${step}: ${fmt(to)} -> ${r.status} at ${fmt(at())} on map ${map ?? "?"} in ${((Date.now() - t) / 1000).toFixed(1)}s${extra.length ? `, ${extra.join(", ")}` : ""}; ${breath}`);
      if (r.hint) log(`    hint: ${r.hint}`);
      if (r.status !== "arrived" && r.status !== "transferred") {
        findings.push(`${step} ${r.status}`);
        log(`FINDING[${step}]: ${r.status}${!r.ok && r.reachedPos ? ` at ${fmt(r.reachedPos)}` : ""}`);
      }
      return r;
    };
    const near = (a: Pt, b: Pt, yards: number): boolean => Math.hypot(a.x - b.x, a.y - b.y) <= yards;
    /** Into a piece of the pool from the last: at the surface, else under it (dive where the body is, across, up). True when the body ends in that piece. */
    const cross = async (name: string, to: Pt): Promise<boolean> => {
      const surface = await go(`${name}-surface`, to);
      if (surface.status === "arrived" && near(at(), to, 2.5)) return true;
      log(`  ${name}: the surface line did not take the body there; under the surface instead`);
      const here = at();
      await go(`${name}-dive`, { ...here, z: UNDER });
      await go(`${name}-under`, under(to));
      const up = await go(`${name}-up`, to);
      return up.status === "arrived" && near(at(), to, 2.5);
    };

    // 1. Out: across the pool to the coast, and up to the ledge.
    await go("into-ne", NORTH_EAST);
    const outMiddle = await cross("out-seam-1", MIDDLE);
    const outSouthWest = outMiddle && (await cross("out-seam-2", SOUTH_WEST));
    if (!outSouthWest) {
      log("  out: the pool was not crossed; the return is not tried from the coast");
    } else {
      await go("ashore-coast", COAST_ROOM);
      await go("to-ledge", COAST_LEDGE);
      // 2. The party's own failed move, as one move.
      const direct = await go("ledge-to-portal", PORTAL_GROUND);
      if (direct.status === "transferred") returned = true;
      else {
        // 3. Back the way a player goes.
        await go("ledge-to-sw", SOUTH_WEST);
        const backMiddle = await cross("back-seam-2", MIDDLE);
        const backNorthEast = backMiddle && (await cross("back-seam-1", NORTH_EAST));
        if (backNorthEast) {
          const portal = await go("ne-to-portal", PORTAL_GROUND);
          returned = portal.status === "transferred" || client.state.self.position?.value.map === INSTANCE_MAP;
        }
      }
    }
  } catch (e) {
    log(`FAIL: ${e instanceof SmokeFailed ? e.message : e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    return 1;
  } finally {
    if (c) {
      await c.logout().catch(() => {});
      c.close();
    }
    await deleteFixtureCharacters(ctx, [character]);
  }
  log(
    `DONE: ${SMOKE}: ${returned ? `the return from the coast reached map ${INSTANCE_MAP}` : `the return from the coast did not reach map ${INSTANCE_MAP}`}; ` +
      `${findings.length === 0 ? "every move arrived" : `${findings.length} move(s) did not arrive: ${findings.join(", ")}`} ` +
      `(the module's reading: bun wb inspect audit --smoke ${SMOKE} --op move_swim,move_path --since 1h)`,
  );
  return 0;
}

process.exit(await main());
