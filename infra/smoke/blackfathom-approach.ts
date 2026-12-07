/**
 * The way into Blackfathom Deeps from the coast, through the flooded temple:
 * a probe that settles what the module does where the server's navmesh has no
 * route a player walks and swims (wrath-mcp/docs/CONTRACTS.md, "Pathing", the
 * water paragraph).
 *
 * What it settles. A released party on the temple's coast side could never
 * walk back to the instance portal: every move answered `path_incomplete` or
 * `target_off_mesh`. Read offline (the server's mmaps), the portal's ground
 * reaches the coast only across the temple's pool, whose water surface (z
 * -17.3) is three pieces of mesh with a seam about a yard wide between each:
 * a north-east piece joined to the portal's ground, a middle piece joined to
 * nothing, and a south-west piece joined to the coast. Whether a body can
 * cross a seam, at the surface or under it, is the server's liquid read and
 * line of sight inside the temple's model, which is WMO water (no grid liquid
 * lies under the pool) and cannot be read offline. This probe asks the module
 * each crossing a client's swimmer makes, one move at a time, and prints what
 * it answered.
 *
 * One throwaway level-80 character (`blackfathom-pool`, at the pool's
 * north-east edge on the portal's side) on MODULE_ACCOUNT (default SMOKE3;
 * never PROBE, a reference run's), deleted at the end, moves in order:
 *   1. into the north-east piece at the surface, then under it;
 *   2. under the surface across the first seam into the middle piece, and up
 *      to its surface;
 *   3. under the surface across the second seam into the south-west piece,
 *      and up;
 *   4. ashore on the coast side, the room the party reached (4120.8, 898.4);
 *   5. back: from there the party's own failed move, to the portal's ground
 *      (4249, 748, -24), and from the coast-side ledge (4155, 894, -1.5);
 *   6. the same crossings at the surface, each piece to the next.
 * Every move's line names its status, where it ended, any reachedPos and
 * swim, meshZ and its hint. A step that does not arrive is a FINDING line,
 * not a failure: the probe asserts nothing about the answer, only that the
 * module answered, and exits 1 only when it could not ask (no login, no
 * answer). After it, the module's own reading of each move is
 *
 *   bun wb inspect audit --smoke blackfathom-approach --op move_swim,move_path --since 1h
 *
 * whose `move_swim` lines say whether the server read the start and the point
 * as water a body swims in (`startSwims`, `targetSwims`) and under the surface
 * (`startBelow`, `targetBelow`), and its `move_path` lines the route walked.
 *
 * On demand only, never in the suite or a gate (about three minutes):
 *
 *   bun wb smoke blackfathom-approach
 *
 * Coordinates are harness tooling's, not an agent run's (the observation
 * contract does not apply to this script), read off the server's mmaps.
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
const MOVE_TIMEOUT_MS = 60_000;
/** A depth under each piece's surface (z -17.3) a swimmer dives to: under the surface hold, over the beds the module settled (about -22.6). */
const UNDER = -20;
const SURFACE = -17.3;

/** The pool's three pieces of surface mesh, a point well inside each (read off the mmaps). */
const NORTH_EAST: Pt = { x: 4155, y: 912, z: SURFACE };
const MIDDLE: Pt = { x: 4142, y: 908, z: SURFACE };
const SOUTH_WEST: Pt = { x: 4135, y: 893, z: SURFACE };
const under = (p: Pt): Pt => ({ ...p, z: UNDER });
/** The coast-side room the party reached, and the ledge over the pool it asked from. */
const COAST_ROOM: Pt = { x: 4120.8, y: 898.4, z: -7.04 };
const COAST_LEDGE: Pt = { x: 4155, y: 894, z: -1.5 };
/** The instance portal's ground, as the party asked for it. */
const PORTAL_GROUND: Pt = { x: 4249, y: 748, z: -24 };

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

    /** One move, its whole answer logged; a move that does not arrive is a finding. */
    const go = async (step: string, to: Pt): Promise<MoveResult> => {
      const t = Date.now();
      const r = await client.moveTo(to, { timeout: MOVE_TIMEOUT_MS });
      const extra = [
        !r.ok && r.reachedPos ? `reachedPos ${fmt(r.reachedPos)}` : "",
        !r.ok && r.swim ? "swim" : "",
        r.ok && "meshZ" in r && r.meshZ !== undefined ? `meshZ ${r.meshZ.toFixed(2)}` : "",
        !r.ok && r.dz !== undefined ? `dz ${r.dz.toFixed(2)}` : "",
      ].filter(Boolean);
      const breath = client.state.self.mirrorTimers.some((m) => m.typeId === 1 && m.scale < 0) ? "breath running" : "no breath bar running";
      log(`  ${step}: ${fmt(to)} -> ${r.status} at ${fmt(at())} in ${((Date.now() - t) / 1000).toFixed(1)}s${extra.length ? `, ${extra.join(", ")}` : ""}; ${breath}`);
      if (r.hint) log(`    hint: ${r.hint}`);
      if (r.status !== "arrived") {
        findings.push(`${step} ${r.status}`);
        log(`FINDING[${step}]: ${r.status}${!r.ok && r.reachedPos ? ` at ${fmt(r.reachedPos)}` : ""}`);
      }
      return r;
    };

    // 1-4. Out across the pool, under the surface, to the coast.
    await go("into-ne-surface", NORTH_EAST);
    await go("ne-under", under(NORTH_EAST));
    await go("seam-1-under", under(MIDDLE));
    await go("middle-up", MIDDLE);
    await go("seam-2-dive", under(MIDDLE));
    await go("seam-2-under", under(SOUTH_WEST));
    await go("sw-up", SOUTH_WEST);
    await go("ashore-coast", COAST_ROOM);
    // 5. Back, as the party asked.
    await go("coast-to-portal", PORTAL_GROUND);
    await go("to-ledge", COAST_LEDGE);
    await go("ledge-to-portal", PORTAL_GROUND);
    // 6. The crossings at the surface, from the coast's piece in.
    await go("back-to-sw-surface", SOUTH_WEST);
    await go("seam-2-surface", MIDDLE);
    await go("seam-1-surface", NORTH_EAST);
    await go("ne-to-portal", PORTAL_GROUND);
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
    `DONE: ${SMOKE}: ${findings.length === 0 ? "every move arrived" : `${findings.length} move(s) did not arrive: ${findings.join(", ")}`} ` +
      `(the module's reading: bun wb inspect audit --smoke ${SMOKE} --op move_swim,move_path --since 1h)`,
  );
  return 0;
}

process.exit(await main());
