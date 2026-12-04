/**
 * Swimming, as a client swims: a character crosses the open sea north of
 * Menethil Harbor and back, and a second character on the shore watches it
 * go in and come out (wrath-mcp/module/PROTOCOL.md, `move_to`, "Swimming").
 *
 * The route (infra/fixtures/scenarios.ts `SWIM_SHORE`, read off the server
 * data's terrain and liquid grid): from the shore into the sea, three legs out
 * along it to about (-3040, -721), three legs back to the shore. The sea is 8
 * to 35 yards deep from x -3590 outward, so all but the first and last few
 * yards are swum, about 250 seconds of it: longer than the 180s breath timer
 * (WaterBreath.Timer), so a body sent deeper than its own height would run
 * out of breath and take drowning damage before the end.
 *
 * Asserts, and exits 1 on any miss:
 *   1. the swim flag: the observer receives the swimmer's MSG_MOVE_START_SWIM
 *      on the way in, carrying MOVEMENTFLAG_SWIMMING, and its MSG_MOVE_STOP_SWIM
 *      on the way out, without it. These are the swimmer's own packets as
 *      the server accepted and relayed them, the same any client nearby sees;
 *   2. the pace: on each all-water leg (the four between the first and the
 *      last) the swimmer's own progress points advance at 4.0-5.5 y/s, the
 *      4.72 y/s base swim speed and not the 7 y/s run speed (a fixture
 *      character carries no speed aura);
 *   3. no breath or drowning damage: every progress point of the all-water
 *      legs sits 1.0-2.0 yards under the sea's surface (in the water, not on
 *      it, and short of the 2.03 a human's collision height puts the breath
 *      timer at), and the swimmer's health at the end is what it was at the
 *      start, alive.
 * Every leg must also arrive.
 *
 * An operator smoke, never a startup or deploy smoke (it takes about six
 * minutes): run it on demand once a release carries the module, on two
 * accounts because the module holds one session per account.
 *
 *   bun wb smoke swim
 *   bun wb --local smoke swim   # the quickstart
 *
 * MODULE_ACCOUNT (default PROBE) swims, as in every module smoke. The
 * observer is MODULE_ACCOUNT_OBSERVER, default SMOKE3: on the module's
 * allowlist and on neither the preflight gate's accounts (SMOKE, SMOKE2) nor
 * the deploy smokes', and not death-recovery's priest (SMOKE4), so a
 * six-minute watch never collides with the gate. A busy observer account is
 * a FAIL line within seconds naming the account and the variable to set,
 * never a long wait and never a takeover of the other session.
 * SMOKE_CHARACTER / SMOKE_CHARACTER2 name the fixture characters.
 *
 * `--coilfang` is the other mode: under the surface, as a client swims it
 * (wrath-mcp/docs/CONTRACTS.md, "Pathing", the water paragraph), at the
 * Coilfang Reservoir in Zangarmarsh, the lake over the cavern that holds the
 * Underbog, the Steamvault and the Slave Pens. One throwaway Human at 70 with
 * the riding kit (`coilfang-shore`) on MODULE_ACCOUNT (default SMOKE3; never
 * PROBE, a reference run's), deleted at the end, does in order:
 *   1. a swim from the shore to the surface, and a jump there refused with
 *      the way up;
 *   2. one straight line under the surface to over the hole, the breath bar
 *      running at 180s;
 *   3. a dive straight down to where open water ends (z about -29, rock to a
 *      flown line too), a dive past it refused `path_incomplete`, `swim` at
 *      about z -31.4, and a move from there toward the tunnel's cavern side
 *      refused at the direct line's last clear point, about
 *      (613.3, 6910.5, -35.0) (both points read off a live run);
 *   4. up and out to the shore in one move, and a swim at the surface across
 *      the deep lake to over the hole (a route that once ran along the bed
 *      and was refused the step back up);
 *   5. the drain, from over the hole: seven straight legs under the surface
 *      down to the drain's floor, each arriving with the breath bar running;
 *      a forced walk along the floor out of the water and down the dry
 *      tunnel to the cavern; the walk back onto the drain's floor (and a rise
 *      to the last leg's end if it ended off it), the seven legs in reverse
 *      and ashore. Breath is logged on every leg, under 40s of it left gives
 *      the route up for a fresh login on the shore, and no drowning tick may
 *      land. The character is a Human (`race: 1` at its create, checked at
 *      login), as the passage is tight for taller races;
 *   6. a flight from a hover into the lake on a flying mount: the mount off,
 *      canFly and airborne false, no fall, the leg arriving at depth;
 *      dismount `not_mounted`; a ground move after;
 *   7. a drowning under the hole: the breath bar empties and
 *      SMSG_ENVIRONMENTAL_DAMAGE_LOG type 1 lands once a second to death;
 *   8. the ghost from the graveyard to the lake, the same dive with no breath bar,
 *      the corpse reclaimed under water, and ashore in one move;
 *   9. an ordinary flight over land, landed;
 *  10. the cavern, staged at the Underbog's landing spot
 *      (`zangarmarsh-underbog`): down to its pool, straight legs down the
 *      tunnel to its low point and up its far side to where the cavern's
 *      water ends, and back; then into each of the three portals and out
 *      again (three of the account's five instances an hour; `--no-portals`
 *      leaves them out).
 * Each check is a PASS or FAIL line naming its step and leg, with where the
 * move ended and any `reachedPos`, and the run goes on past a FAIL where it
 * can. About 15 minutes, 17 with the portals.
 *
 *   bun wb smoke swim --coilfang
 *
 * Coordinates are harness tooling's, not an agent run's (the observation
 * contract does not apply to this script); the Coilfang ones were read off
 * live walks of the release that swims under the surface.
 */

import { connect, type MovePoint, type MoveResult, type MoveResultData, type StreamEvent, type WrathClient } from "@wrathbench/sdk";
import { COILFANG_LAKE_LEVEL, COILFANG_SHORE, SCENARIOS, SWIM_SEA_LEVEL, SWIM_SHORE, type ScenarioName } from "../fixtures/scenarios";
import { accountFixtureName, applyScenario, characterNames, deleteFixtureCharacters, ensureFixtureCharacter, type FixtureContext } from "./lib/fixture";
import { MODULE_SECRET } from "./lib/auth";
import { moduleBase, moduleHealth } from "./lib/module";
import { probeName } from "./lib/name";
import { walkOut, walkTo } from "./lib/party";
import { createSessionWithBackoff as loginWithBackoff, selfPosition } from "./lib/sdk";
import { smokeToken } from "./lib/session";
import { stampedLog } from "./lib/report";
import {
  breathLeftMs,
  judgeArrival,
  judgeBreathRunning,
  judgeDrowning,
  judgeFlightIntoWater,
  judgeNoBreath,
  judgeNoDrowning,
  judgeRefusedAt,
  judgeSwimJump,
  type EnvDamage,
  type Verdict,
} from "./lib/swim";

const BASE = moduleBase();
const SWIMMER_ACCOUNT = process.env.MODULE_ACCOUNT ?? "PROBE";
const OBSERVER_ACCOUNT = process.env.MODULE_ACCOUNT_OBSERVER ?? "SMOKE3";
const SWIMMER = process.env.SMOKE_CHARACTER ?? accountFixtureName("Sw", SWIMMER_ACCOUNT);
const OBSERVER = process.env.SMOKE_CHARACTER2 ?? accountFixtureName("Sx", OBSERVER_ACCOUNT);
const RUN = crypto.randomUUID();

const MOVEMENTFLAG_SWIMMING = 0x00200000;
// A leg's verdict: 224y at 4.72 y/s is 47s; the SDK's own default leaves slack.
const MOVE_TIMEOUT_MS = 135_000;
const SWIM_PACE_MIN = 4.0;
const SWIM_PACE_MAX = 5.5;
// Under the surface, and short of a human's collision height (2.03128,
// DEFAULT_COLLISION_HEIGHT), past which the server runs the breath timer.
const SWIM_DEPTH_MIN = 1.0;
const SWIM_DEPTH_MAX = 2.0;

type Vec = { x: number; y: number; z: number };
type Leg = { name: string; to: MovePoint; allWater: boolean };

const sea = (x: number, y: number): MovePoint => ({ x, y, z: SWIM_SEA_LEVEL });
const LEGS: Leg[] = [
  { name: "in", to: sea(-3480, -800), allWater: false },
  { name: "out 1", to: sea(-3260, -760), allWater: true },
  { name: "out 2", to: sea(-3040, -721), allWater: true },
  { name: "back 1", to: sea(-3260, -760), allWater: true },
  { name: "back 2", to: sea(-3480, -800), allWater: true },
  { name: "ashore", to: { ...SWIM_SHORE }, allWater: false },
];

const started = Date.now();
const log = stampedLog("swim", started, 6);
const fmt = (p: Vec): string => `(${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(2)})`;

class SmokeFailed extends Error {}
function fail(m: string): never {
  throw new SmokeFailed(m);
}

async function createSessionWithBackoff(client: WrathClient, account: string, character: string): Promise<void> {
  // Another probe may hold the account; wait it out (up to 20min).
  const deadline = Date.now() + 20 * 60_000;
  for (;;) {
    try {
      await client.createSession({ account, character, race: 1, class: 1 });
      return;
    } catch (e) {
      const msg = String(e instanceof Error ? e.message : e);
      if (/char_create_failed_code_53/.test(msg)) {
        fail(`${account} is at the realm's ten-character cap, so ${character} cannot be created; delete a spare character or name an existing one`);
      }
      if (!/account_in_use|token_in_use|in use/i.test(msg) || Date.now() > deadline) throw e;
      log(`  ${account} busy (${msg.slice(0, 80)}); retrying in 60s`);
      await Bun.sleep(60_000);
    }
  }
}

const observerBusyHint =
  " — the observer needs an account nothing else is logged into; set MODULE_ACCOUNT_OBSERVER to a free SMOKE account on the module's allowlist";

// The observer's login, as death-recovery's priest's. POST /session never
// answers account_in_use — it takes the account over from whatever holds it —
// so a busy account is caught first by POST /characters, the read-only call
// that does answer account_in_use (characterNames: one short retry, then a
// FAIL), and only a free one is logged into.
async function observerLogin(client: WrathClient, ctx: FixtureContext): Promise<void> {
  await characterNames(ctx);
  try {
    await client.createSession({ account: OBSERVER_ACCOUNT, character: OBSERVER, race: 1, class: 1 });
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "token_in_use" || code === "timeout") {
      fail(`observer account ${OBSERVER_ACCOUNT} did not come free for the login (${code})${observerBusyHint}`);
    }
    if (code === "unknown_account" || code === "account_not_permitted") {
      fail(`observer account ${OBSERVER_ACCOUNT} is not usable (${code}): it must exist (bun wb accounts ensure ${OBSERVER_ACCOUNT}) and be on worldserver.accounts`);
    }
    throw e;
  }
}

function fixtureCtx(account: string, character: string, tag: string): FixtureContext {
  const observer = tag === "obs";
  const ctx: FixtureContext = {
    base: BASE,
    account,
    character,
    token: smokeToken("swim", { role: tag, id: RUN }),
    log,
    fail: observer ? (msg: string) => fail(`observer account ${OBSERVER_ACCOUNT}: ${msg}${observerBusyHint}`) : fail,
    // The observer's account is meant to be free: one short retry, then a
    // FAIL, since a busy one is a misconfiguration to report, not something
    // to wait out.
    ...(observer ? { contendedDeadlineMs: 5_000, contendedRetryMs: 5_000 } : {}),
    createAndLogout: async () => {
      const client = await connect({ baseUrl: BASE, token: smokeToken("swim", { role: tag, id: RUN, suffix: "create" }), secret: MODULE_SECRET });
      try {
        if (observer) await observerLogin(client, ctx);
        else await createSessionWithBackoff(client, account, character);
        await client.logout();
      } finally {
        client.close();
      }
    },
  };
  return ctx;
}

async function placeAndLogin(account: string, character: string, tag: string, scenario: ScenarioName): Promise<WrathClient> {
  const ctx = fixtureCtx(account, character, tag);
  await ensureFixtureCharacter(ctx);
  await applyScenario(ctx, scenario);
  const client = await connect({ baseUrl: BASE, token: smokeToken("swim", { role: tag, id: RUN, suffix: "play" }), secret: MODULE_SECRET });
  if (tag === "obs") await observerLogin(client, ctx);
  else await createSessionWithBackoff(client, account, character);
  const want = SCENARIOS[scenario].position;
  const deadline = Date.now() + 10_000;
  for (;;) {
    const at = client.state.self.position?.value;
    if (at !== undefined) {
      const off = Math.hypot(at.x - want.x, at.y - want.y, at.z - want.z);
      if (at.map !== want.map || off > 3) {
        fail(`${character}: fixture did not land: map ${at.map} ${fmt(at)}, ${off.toFixed(1)}y from ${fmt(want)} on map ${want.map}`);
      }
      return client;
    }
    if (Date.now() > deadline) fail(`${character}: no self position observed after login`);
    await Bun.sleep(100);
  }
}

function health(client: WrathClient): { current: number; max: number } | undefined {
  return client.state.self.health?.value;
}

/** One leg: a raw `move_to`, its progress points and its verdict. */
async function walk(client: WrathClient, leg: Leg): Promise<{ data: MoveResultData; progress: { pos: Vec; ts: number }[] }> {
  const progress: { pos: Vec; ts: number }[] = [];
  let moveId = -1;
  const off = client.events.on("WB_MOVE_PROGRESS", (e: StreamEvent) => {
    const d = e.data as { moveId?: number; pos?: Vec } | undefined;
    if (d?.moveId === moveId && d.pos) progress.push({ pos: d.pos, ts: e.ts });
  });
  try {
    const ack = await client.moveToAsync(leg.to);
    if (ack.moveId === undefined) fail(`moveToAsync refused before sending: ${ack.status} — ${ack.hint ?? ""}`);
    moveId = ack.moveId;
    const ev = await client.events.waitFor(
      (e) => e.opcode === "WB_MOVE_RESULT" && (e.data as { moveId?: number } | undefined)?.moveId === ack.moveId,
      { timeout: MOVE_TIMEOUT_MS, description: `WB_MOVE_RESULT for the ${leg.name} leg (moveId ${ack.moveId})` },
    );
    return { data: ev.data as MoveResultData, progress };
  } finally {
    off();
  }
}

// ------------------------------------------------------------------ --coilfang

type Pt = { x: number; y: number; z: number };
/** The lake's surface hold (18.27 less a human's 1.57) and a point under it, over the hole. */
const CF_SURFACE: Pt = { x: 755, y: 6835, z: 16.7 };
const CF_OVER_HOLE: Pt = { x: 606, y: 6916, z: 14 };
/** The surface hold over the hole: the far end of a swim at the surface across the deep lake from the shore. */
const CF_HOLE_SURFACE: Pt = { x: 606, y: 6916, z: 16.7 };
/** Where open water ends under the hole: a flown or swum line from above is refused just under it (rock; the swum one at z -31.4, CF_DEEP_REFUSED). */
const CF_STOP: Pt = { x: 606, y: 6916, z: -28 };
/** The depth an earlier module put a flier at; under rock to a straight line down from the hole. */
const CF_DEEP: Pt = { x: 606, y: 6916, z: -48.5 };
/**
 * Where the dive past the rock is refused, the straight line down's last clear
 * point. Read off a live run on a released build (z -31.42), not derived
 * offline: an earlier offline estimate put it at z -29.3.
 */
const CF_DEEP_REFUSED: Pt = { x: 606, y: 6916, z: -31.4 };
/** The tunnel's cavern side, where the cavern's water (surface about z -70.7) ends going up toward the hole. */
const CF_TUNNEL_TOP: Pt = { x: 652.4, y: 6881.3, z: -72.6 };
/**
 * Where a move from CF_STOP to the tunnel's cavern side is refused: the direct
 * line's last clear point (the mesh's failed leg, the direct one). Read off a
 * live run on a released build, reachedPos (613.3, 6910.5, -35.04): an offline
 * estimate put it at (608.0, 6913.9, -31.5), 7.2y short along the same line.
 */
const CF_TUNNEL_REFUSED: Pt = { x: 613.3, y: 6910.5, z: -35.0 };
/**
 * The drain, from over the hole (CF_OVER_HOLE): seven straight legs under the
 * surface round the rock down to the drain's floor, the route wrath-mcp's
 * change that walks out of the drain along its floor (780c8dc) was made
 * against; this smoke is their first live check here.
 */
const CF_DRAIN_DOWN: Pt[] = [
  { x: 580, y: 6933, z: -5.5 },
  { x: 572.5, y: 6940.5, z: -11.5 },
  { x: 569.5, y: 6939, z: -22 },
  { x: 577, y: 6939, z: -29.5 },
  { x: 593.5, y: 6922.5, z: -41.5 },
  { x: 596.5, y: 6919.5, z: -40 },
  { x: 605.5, y: 6910.5, z: -47.5 },
];
/** Forced walks from the last leg's end along the drain's floor, out of the water and down the dry tunnel to the cavern. */
const CF_DRAIN_WALK: Pt[] = [
  { x: 608, y: 6908, z: -50 },
  { x: 611, y: 6890, z: -58 },
  { x: 651, y: 6869, z: -83 },
];
/** The drain's floor under the last leg's end: the walk back from the cavern ends here. */
const CF_DRAIN_FLOOR: Pt = { x: 605.5, y: 6910.5, z: -48.5 };
/** A walk back that ends further than this from CF_DRAIN_FLOOR rises to the last leg's end before the legs up. */
const CF_DRAIN_OFF_SPOT = 1;
/** Breath left under which the drain route is given up for a fresh login on the shore (the way up is about 60s). */
const BREATH_FLOOR_MS = 40_000;
/** The lake's surface on the graveyard's side (the graveyard at about (248, 7085) is 380y from the hole). */
const CF_GHOST_SURFACE: Pt = { x: 427.7, y: 6996.5, z: 16.7 };
const CF_HOVER: Pt = { x: 606, y: 6916, z: 60 };
const CF_INTO_LAKE: Pt = { x: 606, y: 6916, z: -30 };
/** Over land behind the shore, and the shore again, for a flight that lands. */
const CF_OVER_LAND: Pt = { x: 800, y: 6790, z: 50 };
/** From the Underbog's landing spot (`zangarmarsh-underbog`) down to the cavern's pool, swimming from (685, 6841). */
const CF_TO_POOL: Pt[] = [
  { x: 766.2, y: 6771.4, z: -68.2 },
  { x: 754.4, y: 6781.9, z: -61.2 },
  { x: 742.7, y: 6792.5, z: -61.5 },
  { x: 731.2, y: 6802.1, z: -63.5 },
  { x: 719.7, y: 6811.8, z: -65.4 },
  { x: 708.3, y: 6821.5, z: -67.1 },
  { x: 696.8, y: 6831.1, z: -69.3 },
  { x: 685.3, y: 6840.8, z: -72.3 },
  { x: 673.8, y: 6850.4, z: -72.3 },
];
/** Straight legs from the pool down the tunnel to its low point and up its far side to where the water ends. */
const CF_TUNNEL: Pt[] = [
  { x: 669.4, y: 6854.0, z: -74.1 },
  { x: 664.9, y: 6857.6, z: -75.9 },
  { x: 660.5, y: 6861.3, z: -77.6 },
  { x: 656.0, y: 6864.9, z: -79.4 },
  { x: 652.2, y: 6868.0, z: -82.8 },
  { x: 654.2, y: 6872.6, z: -79.4 },
  { x: 653.3, y: 6878.2, z: -77.6 },
  CF_TUNNEL_TOP,
];
/** The three instance portals in the cavern (runner/dungeons/*.json): entrance trigger centre, the map, the way out. */
const CF_PORTALS = [
  { name: "the Underbog", map: 546, entrance: { x: 782.879, y: 6741.94, z: -72.5406 }, exit: { x: 3.96863, y: -8.23096, z: -2.75157 } },
  { name: "the Steamvault", map: 545, entrance: { x: 818.487, y: 6951.3, z: -80.5704 }, exit: { x: -29.3038, y: 4.54638, z: -4.30645 } },
  { name: "the Slave Pens", map: 547, entrance: { x: 745.839, y: 7015.27, z: -72.1185 }, exit: { x: 120.382, y: -144.004, z: -0.315267 } },
];
const CF_GOLDEN_GRYPHON = 32235;
/** The breath bar's 180s, the drowning ticks after it (about a fifth of max health each), and slack. */
const DROWN_WAIT_MS = 240_000;

/**
 * The Coilfang mode: one throwaway level-70 character with the riding kit on
 * MODULE_ACCOUNT (default SMOKE3), deleted at the end. Each check is a PASS or
 * FAIL line and the run goes on past a FAIL where it can; any FAIL exits 1.
 */
async function coilfang(): Promise<number> {
  const account = process.env.MODULE_ACCOUNT ?? "SMOKE3";
  const character = process.env.SMOKE_CHARACTER ?? probeName("Sw");
  const run = crypto.randomUUID();
  const withPortals = !Bun.argv.includes("--no-portals");
  const failed: string[] = [];
  const check = (name: string, v: Verdict, detail = ""): boolean => {
    if (v.ok) log(`PASS[${name}]${detail ? `: ${detail}` : ""}`);
    else {
      failed.push(name);
      log(`FAIL[${name}]: ${v.problems.join("; ")}`);
    }
    return v.ok;
  };
  const ctx: FixtureContext = {
    base: BASE,
    account,
    character,
    token: smokeToken("swim", { role: "coilfang", id: run }),
    log,
    fail,
    createAndLogout: async () => {
      const c = await connect({ baseUrl: BASE, token: smokeToken("swim", { role: "coilfang", id: run, suffix: "create" }), secret: MODULE_SECRET });
      try {
        await loginWithBackoff(c, { account, character, log, fail });
        await c.logout();
      } finally {
        c.close();
      }
    },
  };
  let c: WrathClient | undefined;
  const env: EnvDamage[] = [];
  const play = async (scenario: ScenarioName): Promise<WrathClient> => {
    if (c) {
      await c.logout().catch(() => {});
      c.close();
    }
    await applyScenario(ctx, scenario);
    const client = await connect({ baseUrl: BASE, token: smokeToken("swim", { role: "coilfang", id: run, suffix: scenario }), secret: MODULE_SECRET });
    await loginWithBackoff(client, { account, character, log, fail });
    const p = await selfPosition(client, fail);
    client.events.on("SMSG_ENVIRONMENTAL_DAMAGE_LOG", (e: StreamEvent) => {
      const d = e.data as { victimGuid?: unknown; type: number; amount: number };
      if (String(d.victimGuid) === String(client.state.self.guid)) env.push({ victimGuid: d.victimGuid, type: d.type, amount: d.amount, ts: e.ts });
    });
    log(`${character} in world at ${fmt(p)} on map ${p.map} (${scenario})`);
    await Bun.sleep(2000);
    c = client;
    return client;
  };
  const self = () => c!.state.self;
  const at = (): Pt => self().position?.value ?? fail("no position");
  const timers = () => self().mirrorTimers;
  /** The breath left now, as the log prints it. */
  const breath = (): string => {
    const bar = timers().find((t) => t.typeId === 1);
    if (!bar) return "no breath bar";
    return `breath ${(breathLeftMs(timers(), Date.now()) / 1000).toFixed(0)}s of ${(bar.max / 1000).toFixed(0)}s${bar.scale < 0 ? ", running" : ", refilling"}`;
  };
  /** One moveTo, logged with its time, the point it ended at, any reachedPos, the breath left and its hint. */
  const go = async (label: string, to: Pt, o: { fly?: boolean; force?: boolean } = {}): Promise<MoveResult> => {
    const t = Date.now();
    const r = await c!.moveTo(to, { ...o, timeout: MOVE_TIMEOUT_MS });
    const extra = !r.ok && r.reachedPos ? `, reachedPos ${fmt(r.reachedPos)}${r.swim ? " (swim)" : ""}` : "";
    const how = `${o.fly ? " flown" : ""}${o.force ? " forced" : ""}`;
    log(`  ${label}: ${fmt(to)}${how} -> ${r.status} at ${fmt(at())} in ${((Date.now() - t) / 1000).toFixed(1)}s${extra}; ${breath()}`);
    if (!r.ok && r.hint) log(`    hint: ${r.hint}`);
    return r;
  };
  const arrive = async (name: string, label: string, to: Pt, o: { fly?: boolean; force?: boolean } = {}): Promise<boolean> =>
    check(name, judgeArrival(await go(label, to, o), to));
  /**
   * A straight leg under the surface: it arrives, the breath bar runs, and
   * enough breath is left for the way up (else the leg FAILs as low breath).
   */
  const swimLeg = async (name: string, label: string, to: Pt): Promise<boolean> => {
    const r = await go(label, to);
    const arrival = judgeArrival(r, to);
    const running = judgeBreathRunning(timers());
    const left = breathLeftMs(timers(), Date.now());
    const problems = [
      ...(arrival.ok ? [] : arrival.problems),
      ...(running.ok ? [] : running.problems),
      ...(left < BREATH_FLOOR_MS ? [`${(left / 1000).toFixed(0)}s of breath left, under the ${BREATH_FLOOR_MS / 1000}s the way up needs`] : []),
    ];
    return check(name, problems.length === 0 ? { ok: true } : { ok: false, problems: [...problems, `ended at ${fmt(at())}`] });
  };

  const health = await moduleHealth(BASE);
  if (health.ok !== true) {
    log(`FAIL: module health not ok: ${JSON.stringify(health)}`);
    return 1;
  }
  log(`health ok: build=${health.build ?? "?"}; ${character} on ${account}${withPortals ? "" : " (no portals)"}`);
  try {
    await ensureFixtureCharacter(ctx);
    await play("coilfang-shore");
    // The drain's passage is tight for taller races: the route is read off a Human's walks.
    const race = c!.state.characters?.value.find((ch) => ch.name.toLowerCase() === character.toLowerCase())?.race;
    if (race === undefined) log(`  ${character}'s race not in the character list; created as a Human (race 1)`);
    else if (race !== 1) fail(`${character} is race ${race}, not a Human (1): the drain's passage is read off a Human's walks; unset SMOKE_CHARACTER or name a Human`);

    // 1. Into the lake at the surface; a swimmer's jump is refused with the way up.
    await arrive("surface", "to the surface", CF_SURFACE);
    const jump = await c!.jump();
    log(`  jump while swimming -> ${JSON.stringify(jump)}`);
    check("swim-jump", judgeSwimJump(jump));

    // 2. Under the surface to over the hole: one straight line, the breath bar running.
    const swum = Date.now();
    await arrive("under", "under the surface to over the hole", CF_OVER_HOLE);
    check("breath", judgeBreathRunning(timers()), `${((Date.now() - swum) / 1000).toFixed(0)}s from the surface`);

    // 3. The dive: straight down to where open water ends, a dive past it refused at the rock, and the
    // direct line toward the tunnel's cavern side refused where it is last clear.
    await arrive("dive", "dive", CF_STOP);
    check("dive-refused", judgeRefusedAt(await go("dive past the rock", CF_DEEP), CF_DEEP_REFUSED, { swim: true }));
    check("tunnel-refused", judgeRefusedAt(await go("toward the tunnel's cavern side", CF_TUNNEL_TOP), CF_TUNNEL_REFUSED));

    // 4. Up and out to the shore in one move, then at the surface across the deep lake to over the hole.
    // A failed way out still FAILs; the fresh login only keeps the surface swim starting from the shore.
    if (!(await arrive("out-one-move", "up and out to the shore in one move", COILFANG_SHORE))) {
      log(`  not ashore at ${fmt(at())}; back to the shore by a fresh login before the swim across`);
      await play("coilfang-shore");
    }
    await arrive("surface-across", "at the surface across the lake to over the hole", CF_HOLE_SURFACE);

    // 5. The drain: down to its floor, out along it to the cavern, back, up and ashore.
    await drain();

    // 6. A flight into the lake: the mount comes off, the leg swims on, nothing falls.
    const cast = await c!.castSpell(CF_GOLDEN_GRYPHON);
    log(`  castSpell(${CF_GOLDEN_GRYPHON}) -> ${JSON.stringify(cast)}`);
    await Bun.sleep(3500);
    log(`  mounted ${String(self().mounted?.value)}, canFly ${String(self().canFly?.value)}`);
    if (await arrive("hover", "up to a hover over the hole", CF_HOVER, { fly: true })) {
      const hp = self().health?.value?.current ?? 0;
      const before = env.length;
      const flown = Date.now();
      const r = await go("flight into the lake", CF_INTO_LAKE, { fly: true });
      const legMs = Date.now() - flown;
      await Bun.sleep(1500);
      check(
        "flight-into-water",
        judgeFlightIntoWater({
          result: r,
          target: CF_INTO_LAKE,
          mounted: self().mounted?.value,
          canFly: self().canFly?.value,
          airborne: self().airborne?.value,
          damage: env.slice(before),
          hpBefore: hp,
          hpAfter: self().health?.value?.current,
          legMs,
          underWater: COILFANG_LAKE_LEVEL - CF_INTO_LAKE.z,
        }),
      );
      const dm = await c!.dismount();
      log(`  dismount -> ${JSON.stringify(dm)}`);
      check("not-mounted", dm.status === "not_mounted" ? { ok: true } : { ok: false, problems: [`dismount answered ${dm.status}`] });
      await arrive("after-flight", "a ground move after", CF_STOP);
    }

    // 7. Drowning, under the hole: the breath bar empties and drowning ticks once a second.
    log("  waiting under the surface for the breath bar to empty");
    const drownFrom = env.length;
    const t0 = Date.now();
    while (Date.now() - t0 < DROWN_WAIT_MS && (self().health?.value?.current ?? 1) > 0) await Bun.sleep(1000);
    await Bun.sleep(1500);
    const hits = env.slice(drownFrom);
    log(`  ${hits.length} environmental hit(s): ${hits.map((h) => `type ${h.type} ${h.amount} at +${((h.ts - (hits[0]?.ts ?? h.ts)) / 1000).toFixed(1)}s`).join(", ")}; dead after ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    check("drowning", judgeDrowning(hits, (self().health?.value?.current ?? 1) === 0));
    if ((self().health?.value?.current ?? 1) === 0 && (await ghost())) await landFlight();
    await cavern();
  } catch (e) {
    failed.push("error");
    log(`FAIL: ${e instanceof SmokeFailed ? e.message : e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  } finally {
    if (c) {
      await c.logout().catch(() => {});
      c.close();
    }
    await deleteFixtureCharacters(ctx, [character]);
  }
  log(failed.length === 0 ? `PASS: swim --coilfang (build=${health.build ?? "?"})` : `FAIL: swim --coilfang: ${failed.join(", ")} (the module's record: bun wb inspect audit --smoke swim-coilfang --op move_swim,move_path,move_flight_leg,move_flight_water --since 1h)`);
  return failed.length === 0 ? 0 : 1;

  // 5. The drain, from over the hole at the surface: the seven legs down to its floor, the forced walks out
  // along it to the cavern, the walk back, the legs up in reverse and ashore. A failed leg stops the route
  // (the next would start from the wrong place) and a fresh login puts the character back on the shore. Each
  // leg's line in the log names where it ended, any reachedPos and the breath left.
  async function drain(): Promise<void> {
    const from = env.length;
    const done = await drainRoute();
    check("drain-no-drowning", judgeNoDrowning(env.slice(from)));
    if (!done) {
      log(`  the drain route stopped at ${fmt(at())} (${breath()}); back to the shore by a fresh login`);
      await play("coilfang-shore");
    }
  }

  async function drainRoute(): Promise<boolean> {
    if (!(await arrive("drain-start", "under the surface over the hole", CF_OVER_HOLE))) return false;
    for (const [i, p] of CF_DRAIN_DOWN.entries()) {
      if (!(await swimLeg(`drain-down-${i + 1}`, `drain down, leg ${i + 1} of ${CF_DRAIN_DOWN.length}`, p))) return false;
    }
    for (const [i, p] of CF_DRAIN_WALK.entries()) {
      const label = i === CF_DRAIN_WALK.length - 1 ? "along the floor into the cavern" : `along the drain's floor, walk ${i + 1}`;
      if (!(await arrive(`drain-walk-${i + 1}`, label, p, { force: true }))) return false;
    }
    if (!(await arrive("drain-back", "back along the floor to the drain", CF_DRAIN_FLOOR))) return false;
    const last = CF_DRAIN_DOWN[CF_DRAIN_DOWN.length - 1]!;
    const off = Math.hypot(at().x - CF_DRAIN_FLOOR.x, at().y - CF_DRAIN_FLOOR.y, at().z - CF_DRAIN_FLOOR.z);
    if (off > CF_DRAIN_OFF_SPOT) {
      log(`  the walk back ended ${off.toFixed(1)}y off ${fmt(CF_DRAIN_FLOOR)}: rising straight to the last leg's end first`);
      if (!(await arrive("drain-rise", "rise straight to the last leg's end", last))) return false;
    } else log(`  the walk back ended ${off.toFixed(1)}y off ${fmt(CF_DRAIN_FLOOR)}: no rise`);
    const up = [...CF_DRAIN_DOWN.slice(0, -1).reverse(), CF_OVER_HOLE];
    for (const [i, p] of up.entries()) {
      if (!(await swimLeg(`drain-up-${i + 1}`, `drain up, leg ${i + 1} of ${up.length}`, p))) return false;
    }
    return arrive("drain-ashore", "from over the hole ashore", COILFANG_SHORE);
  }

  // 8. The ghost: back from the graveyard, the same dive with no breath bar, the corpse reclaimed, and ashore.
  async function ghost(): Promise<boolean> {
    const dead = at();
    const rp = await c!.repop();
    log(`  repop -> ${JSON.stringify(rp)}`);
    await waitUntil(() => self().ghost?.value === true && Math.hypot(at().x - dead.x, at().y - dead.y) > 20, 15_000);
    log(`  a ghost at ${fmt(at())}; corpse ${JSON.stringify(self().corpse?.value)}`);
    if (!(await arrive("ghost-back", "a ghost from the graveyard to the lake's surface", CF_GHOST_SURFACE))) return false;
    await arrive("ghost-under", "a ghost under the surface to over the hole", CF_OVER_HOLE);
    await arrive("ghost-dive", "a ghost's dive", CF_STOP);
    check("ghost-no-breath", judgeNoBreath(timers()));
    const rc = await c!.reclaimCorpse(undefined, { timeout: 90_000 });
    log(`  reclaimCorpse -> ${JSON.stringify(rc)}`);
    if (!check("reclaim", rc.ok ? { ok: true } : { ok: false, problems: [`reclaimCorpse answered ${rc.status}`] })) return false;
    await Bun.sleep(2000);
    check("alive-breath", judgeBreathRunning(timers()));
    return arrive("revived-ashore", "up and out to the shore in one move", COILFANG_SHORE);
  }

  // 9. An ordinary flight over land, and its landing.
  async function landFlight(): Promise<void> {
    await c!.castSpell(CF_GOLDEN_GRYPHON);
    await Bun.sleep(3500);
    if (await arrive("land-flight", "a flight over land", CF_OVER_LAND, { fly: true })) {
      await arrive("land-landing", "a flight down onto the shore", COILFANG_SHORE, { fly: true });
      log(`  airborne ${String(self().airborne?.value)}, mounted ${String(self().mounted?.value)}`);
      check("landed", self().airborne?.value === false ? { ok: true } : { ok: false, problems: ["still airborne after a flight to a ground point"] });
      const dm = await c!.dismount();
      log(`  dismount -> ${JSON.stringify(dm)}`);
    }
  }

  // 10. The cavern: from the Underbog's landing spot down to the pool, the tunnel to its low point and up its far
  // side, and back; then through each portal and out again.
  async function cavern(): Promise<void> {
    await play("zangarmarsh-underbog");
    for (const [i, p] of CF_TO_POOL.entries()) {
      const r = await go(`to the pool, ${i + 1}`, p);
      if (!r.ok) return void check("cavern-pool", judgeArrival(r, p));
    }
    for (const [i, p] of CF_TUNNEL.entries()) if (!(await arrive(`tunnel-${i + 1}`, `tunnel leg ${i + 1}`, p))) return;
    log(`  breath at the tunnel's top: ${JSON.stringify(timers())}`);
    for (const p of [...CF_TUNNEL].reverse().slice(1)) await go("back down the tunnel", p);
    for (const p of [...CF_TO_POOL].reverse()) await go("back to the landing", p);
    if (!withPortals) return;
    for (const portal of CF_PORTALS) {
      const r = await walkTo(c!, portal.entrance, (s) => log(`  ${s}`), 4);
      const into = r.ok && r.status === "transferred" && r.to.map === portal.map;
      if (!check(`portal-${portal.map}`, into ? { ok: true } : { ok: false, problems: [`the walk into ${portal.name} ended ${r.status}`] }, `into ${portal.name}`)) continue;
      await Bun.sleep(2000);
      const o = await walkOut(c!, portal.exit, (s) => log(`  ${s}`));
      check(`portal-${portal.map}-out`, o.ok && o.status === "transferred" && o.to.map === 530 ? { ok: true } : { ok: false, problems: [`the walk out of ${portal.name} ended ${o.status}`] });
      await Bun.sleep(2000);
    }
  }
}

async function waitUntil(pred: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) return false;
    await Bun.sleep(250);
  }
  return true;
}

if (Bun.argv.slice(2).includes("--coilfang")) process.exit(await coilfang());

const health0 = await moduleHealth(BASE);
if (health0.ok !== true) {
  console.log(`FAIL: module health not ok: ${JSON.stringify(health0)}`);
  process.exit(1);
}
log(`health ok: build=${health0.build ?? "?"}; ${SWIMMER} on ${SWIMMER_ACCOUNT} swims, ${OBSERVER} on ${OBSERVER_ACCOUNT} watches`);

const problems: string[] = [];
const notes: string[] = [];
let swimmer: WrathClient | undefined;
let observer: WrathClient | undefined;
try {
  observer = await placeAndLogin(OBSERVER_ACCOUNT, OBSERVER, "obs", "swim-menethil-observer");
  swimmer = await placeAndLogin(SWIMMER_ACCOUNT, SWIMMER, "swim", "swim-menethil-shore");
  const swimmerGuid = String(swimmer.state.self.guid ?? fail("swimmer has no guid after login"));
  log(`both in world at the shore; swimmer ${fmt(swimmer.state.self.position!.value)}`);

  // Everything the observer is told about the swimmer's movement.
  const seen: { opcode: string; flags: number; pos: Vec }[] = [];
  observer.events.onAny((e) => {
    if (!e.opcode.startsWith("MSG_MOVE")) return;
    const d = e.data as { guid?: unknown; flags?: number; pos?: Vec } | undefined;
    if (d === undefined || String(d.guid) !== swimmerGuid || d.flags === undefined || d.pos === undefined) return;
    seen.push({ opcode: e.opcode, flags: d.flags, pos: d.pos });
  });

  await Bun.sleep(2000); // let the swimmer's own health and the observer's view settle
  const hp0 = health(swimmer) ?? fail("swimmer's health not observed after login");
  log(`swimmer health ${hp0.current}/${hp0.max}`);

  for (const leg of LEGS) {
    const { data, progress } = await walk(swimmer, leg);
    const legStart = progress[0];
    const legEnd = progress[progress.length - 1];
    let pace = "";
    if (data.status !== "arrived") problems.push(`${leg.name}: ended ${data.status} at ${fmt(data.pos)}, not arrived`);
    if (leg.allWater) {
      if (legStart === undefined || legEnd === undefined || legEnd.ts - legStart.ts < 5000) {
        problems.push(`${leg.name}: too few progress points (${progress.length}) to judge the pace`);
      } else {
        let yards = 0;
        for (let i = 1; i < progress.length; i++) {
          const a = progress[i - 1]!.pos;
          const b = progress[i]!.pos;
          yards += Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
        }
        const ys = yards / ((legEnd.ts - legStart.ts) / 1000);
        pace = `, ${ys.toFixed(2)} y/s over ${yards.toFixed(0)}y`;
        if (ys < SWIM_PACE_MIN || ys > SWIM_PACE_MAX) {
          problems.push(`${leg.name}: paced ${ys.toFixed(2)} y/s, outside ${SWIM_PACE_MIN}-${SWIM_PACE_MAX} (base swim 4.72, run 7)`);
        }
      }
      const depths = progress.map((p) => SWIM_SEA_LEVEL - p.pos.z);
      const shallow = depths.filter((d) => d < SWIM_DEPTH_MIN).length;
      const deep = depths.filter((d) => d > SWIM_DEPTH_MAX).length;
      if (depths.length > 0) pace += `, ${Math.min(...depths).toFixed(2)}-${Math.max(...depths).toFixed(2)}y under the surface`;
      if (shallow > 0) problems.push(`${leg.name}: ${shallow} of ${depths.length} progress points within ${SWIM_DEPTH_MIN}y of the surface (on the water, not in it)`);
      if (deep > 0) problems.push(`${leg.name}: ${deep} of ${depths.length} progress points deeper than ${SWIM_DEPTH_MAX}y (breath timer territory)`);
    }
    log(`  ${leg.name} -> ${fmt(leg.to as Vec)}: ${data.status} at ${fmt(data.pos)}${data.pathLength !== undefined ? `, route ${data.pathLength.toFixed(0)}y` : ""}${pace}`);
  }

  await Bun.sleep(3000); // the regen tick and any late damage land before the reading
  const hp1 = health(swimmer) ?? fail("swimmer's health not observed at the end");
  log(`swimmer health ${hp1.current}/${hp1.max}`);
  if (hp1.current <= 0) problems.push("the swimmer is dead");
  else if (hp1.current < hp0.current) problems.push(`the swimmer lost health in the water: ${hp0.current} -> ${hp1.current}`);

  const starts = seen.filter((m) => m.opcode === "MSG_MOVE_START_SWIM");
  const stops = seen.filter((m) => m.opcode === "MSG_MOVE_STOP_SWIM");
  const swimmingBeats = seen.filter((m) => m.opcode === "MSG_MOVE_HEARTBEAT" && (m.flags & MOVEMENTFLAG_SWIMMING) !== 0).length;
  notes.push(
    `observer saw ${seen.length} of the swimmer's movement packets: ${starts.length} MSG_MOVE_START_SWIM, ${stops.length} MSG_MOVE_STOP_SWIM, ${swimmingBeats} heartbeats flagged swimming`,
  );
  if (starts.length === 0) problems.push("the observer never saw the swimmer's MSG_MOVE_START_SWIM");
  else if (starts.some((m) => (m.flags & MOVEMENTFLAG_SWIMMING) === 0)) problems.push("a relayed MSG_MOVE_START_SWIM lacks MOVEMENTFLAG_SWIMMING");
  if (stops.length === 0) problems.push("the observer never saw the swimmer's MSG_MOVE_STOP_SWIM");
  else if (stops.some((m) => (m.flags & MOVEMENTFLAG_SWIMMING) !== 0)) problems.push("a relayed MSG_MOVE_STOP_SWIM still carries MOVEMENTFLAG_SWIMMING");
  for (const m of [...starts, ...stops]) notes.push(`  ${m.opcode} flags 0x${m.flags.toString(16)} at ${fmt(m.pos)}`);
} catch (e) {
  problems.push(e instanceof Error ? e.message : String(e));
} finally {
  for (const c of [swimmer, observer]) {
    if (c === undefined) continue;
    await c.logout().catch(() => {});
    c.close();
  }
}

for (const n of notes) console.log(n);
const elapsed = ((Date.now() - started) / 1000).toFixed(1);
if (problems.length > 0) {
  for (const p of problems) console.log(`FAIL: ${p}`);
  console.log(`build=${health0.build ?? "?"} (${elapsed}s)`);
  process.exitCode = 1;
} else {
  console.log(`PASS: swim (build=${health0.build ?? "?"}, ${elapsed}s)`);
}
