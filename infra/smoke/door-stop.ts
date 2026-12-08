/**
 * A ground move stops short of a door the server holds shut
 * (wrath-mcp/module/PROTOCOL.md, `path_incomplete`; wrath-mcp/docs/CONTRACTS.md,
 * "Pathing"). The mmaps are built without game objects, so the mesh routes
 * through a doorway whatever its door's state; the module now tests a walked
 * route against the doors near it and ends it short of a shut one.
 *
 * The door is the Deadmines' first: gameobject entry 13965 (spawn 30533,
 * type 0, spawned shut) at (-191.4, -457.4, 54.4) on map 36, which the
 * instance opens when creature entry 644, in the room before it, dies. The
 * mesh links the two rooms only through its doorway.
 *
 * One fixture character on MODULE_ACCOUNT (default SMOKE4), level 80 so the
 * trash on the walk in interrupts nothing, staged beside the portal as
 * `deadmines-entry` is (`moonbrook-mine`), then:
 *   1. one move of trigger 78's centre: `transferred` onto map 36, a fresh
 *      instance or the one this character is bound to (staging straight into
 *      the instance is not possible: a login on a dungeon map with no
 *      instance id is put at its entrance, PlayerStorage.cpp);
 *   2. a walk to the near side, (-190.4, -446.8, 54.6), about 10y north of
 *      the door: `arrived`. Creature 644 must be in view and alive and the
 *      door in view, or the door may stand open and the smoke stops there;
 *   3. a raw `move_to` of the far side, (-189.7, -470.0, 54.2): `path_incomplete`
 *      with `reachedPos` about 1y short of the door's face, near
 *      (-190.1, -455.4), `door` naming entry 13965 at the door's position,
 *      and nothing moved. Its runtime guid is logged, not asserted: in an
 *      instance it is minted per map, not the spawn id;
 *   4. the SDK's `moveTo` of the same point: the same verdict, its hint saying
 *      a closed door stands there and naming no unstuck().
 *
 * Not covered: the ghost, who passes shut doors (operator decision,
 * 2026-12-03). A ghost cannot stand inside a dungeon: a release there puts it
 * at a graveyard outside, and a ghost whose corpse is inside is resurrected
 * the moment it enters (WorldSession::HandleMoveWorldportAck,
 * MovementHandler.cpp), so this door can never be a ghost's. The rule is
 * proven only where a ghost meets a shut door in the open world. Nor is a
 * door that shuts during a walk: no door shuts on cue here.
 *
 * An operator smoke, run on demand after a release that carries the module's
 * door test; not a deploy smoke and not in the suite (`edge-drop` and
 * `jump-knockback` are not either):
 *
 *   bun wb smoke door-stop
 *
 * Coordinates and ids are harness tooling's, read from the pinned core's
 * world SQL and the server's mmaps offline; the observation contract does not
 * apply to this script.
 */

import { connect, type MovePoint, type MoveResultData, type WrathClient } from "@wrathbench/sdk";
import { DEADMINES_ENTRANCE_TRIGGER } from "../fixtures/scenarios";
import { MODULE_SECRET } from "./lib/auth";
import { accountFixtureName, applyScenario, ensureFixtureCharacter, type FixtureContext } from "./lib/fixture";
import { dist2d, fmt } from "./lib/geo";
import { moduleBase, moduleHealth } from "./lib/module";
import { walkTo } from "./lib/party";
import { stampedLog } from "./lib/report";
import { createSessionWithBackoff, selfPosition } from "./lib/sdk";
import { smokeToken } from "./lib/session";
import { judgeDoorStop, type DoorStopResult, type DoorStopVerdict } from "./lib/door";

const BASE = moduleBase();
const ACCOUNT = process.env.MODULE_ACCOUNT ?? "SMOKE4";
const CHARACTER = process.env.SMOKE_CHARACTER ?? accountFixtureName("Door", ACCOUNT);
const RUN = crypto.randomUUID();
const DEADMINES_MAP = 36;
/** The near side of the door, on the mesh, and the far side past it. */
const NEAR = { x: -190.4, y: -446.8, z: 54.6 };
const FAR = { x: -189.7, y: -470.0, z: 54.2 };
/** The door: entry 13965 at its spawn position, and the stand-off the module answers 1y short of its face. */
const DOOR = { entry: 13965, x: -191.4, y: -457.4, z: 54.4 };
const STANDOFF = { x: -190.1, y: -455.4 };
/** The creature whose death opens it. */
const OPENER_ENTRY = 644;
const MOVE_TIMEOUT_MS = 120_000;

const started = Date.now();
const log = stampedLog("door-stop", started, 6);

class SmokeFailed extends Error {}
function fail(m: string): never {
  throw new SmokeFailed(m);
}

const fixtureCtx: FixtureContext = {
  base: BASE,
  account: ACCOUNT,
  character: CHARACTER,
  token: smokeToken("door-stop", { id: RUN }),
  log,
  fail,
  createAndLogout: async () => {
    const client = await connect({ baseUrl: BASE, token: smokeToken("door-stop", { id: RUN, suffix: "create" }), secret: MODULE_SECRET });
    try {
      await createSessionWithBackoff(client, { account: ACCOUNT, character: CHARACTER, log, fail });
      await client.logout();
    } finally {
      client.close();
    }
  },
};

/** A raw `move_to` and its verdict, as the module sent it: no fall estimate, no SDK reading. */
async function probe(client: WrathClient, target: MovePoint): Promise<MoveResultData> {
  const ack = await client.moveToAsync(target);
  if (ack.moveId === undefined) fail(`moveToAsync refused before sending: ${ack.status} — ${ack.hint ?? ""}`);
  const ev = await client.events.waitFor(
    (e) => e.opcode === "WB_MOVE_RESULT" && (e.data as { moveId?: number } | undefined)?.moveId === ack.moveId,
    { timeout: MOVE_TIMEOUT_MS, description: `WB_MOVE_RESULT for moveId ${ack.moveId}` },
  );
  return ev.data as MoveResultData;
}

/** Poll the cache for up to `ms` until `pred` holds. */
async function until(pred: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) return false;
    await Bun.sleep(250);
  }
  return true;
}

function report(v: DoorStopVerdict, what: string): void {
  if (!v.ok) fail(`${what}: ${v.problems.join("; ")} (why, from the module's own record: bun wb inspect audit --smoke door-stop --op move_door,move_path --since 1h)`);
}

async function main(): Promise<void> {
  const health = await moduleHealth(BASE);
  if (!health?.ok) fail(`health not ok: ${JSON.stringify(health)}`);
  log(`health ok: build=${health.build ?? "?"}; ${CHARACTER} on ${ACCOUNT}`);
  await ensureFixtureCharacter(fixtureCtx);
  await applyScenario(fixtureCtx, "moonbrook-mine");
  const client = await connect({ baseUrl: BASE, token: smokeToken("door-stop", { id: RUN }), secret: MODULE_SECRET });
  try {
    await createSessionWithBackoff(client, { account: ACCOUNT, character: CHARACTER, log, fail });
    const start = await selfPosition(client, fail);
    if (client.state.self.ghost?.value === true) fail(`${CHARACTER} logged in a ghost; reclaim its corpse before running this again`);
    log(`staged at ${fmt(start)} on map ${start.map}`);

    // 1. Into the instance, as deadmines-entry goes.
    const { x, y, z } = DEADMINES_ENTRANCE_TRIGGER;
    const inbound = await client.moveTo({ x, y, z });
    if (!(inbound.ok && inbound.status === "transferred")) fail(`the move to trigger 78 ended ${inbound.status}${!inbound.ok && inbound.hint ? `: ${inbound.hint}` : ""}`);
    if (inbound.to.map !== DEADMINES_MAP) fail(`transferred to map ${inbound.to.map}, expected ${DEADMINES_MAP}`);
    log(`PASS[entry]: on map ${DEADMINES_MAP} at ${fmt(inbound.to)}`);

    // 2. To the near side of the door.
    const walk = await walkTo(client, NEAR, log);
    const near = await selfPosition(client, fail);
    if (!(walk.ok && walk.status === "arrived") || dist2d(near, NEAR) > 3) {
      fail(`the walk to the near side ${fmt(NEAR)} ended ${walk.status} at ${fmt(near)}${!walk.ok && walk.hint ? `: ${walk.hint}` : ""}`);
    }
    log(`PASS[near]: at ${fmt(near)}, ${dist2d(near, DOOR).toFixed(1)}y from the door`);
    const opener = () => client.state.units({ entry: OPENER_ENTRY, type: "unit" })[0];
    const door = () => client.state.units({ entry: DOOR.entry, type: "gameObject" })[0];
    if (!(await until(() => opener() !== undefined && door() !== undefined, 10_000))) {
      fail(`creature ${OPENER_ENTRY} ${opener() ? "is" : "is not"} in view and door ${DOOR.entry} ${door() ? "is" : "is not"}: nothing to test against`);
    }
    if (opener()!.dead === true) fail(`creature ${OPENER_ENTRY} is dead in this instance, so the door stands open; wait for the instance to reset (or use another account) and run again`);
    log(`  creature ${OPENER_ENTRY} alive at ${opener()!.distance?.toFixed(0)}y; door ${DOOR.entry} in view at ${door()!.distance?.toFixed(1)}y, guid ${door()!.guid}`);
    // The door's template data reached the client's cache: its auto-close
    // time is a number (this scripted door's is 0, never), read from the
    // query answer's `data`. A plain door's interact is locked-door's (--hand):
    // this one is flagged locked, so a click is refused.
    if (!(await until(() => client.state.gameObjects.get(DOOR.entry) !== undefined, 10_000))) fail(`door ${DOOR.entry}'s query answer never arrived`);
    const autoCloseMs = client.state.gameObjects.get(DOOR.entry)!.value.autoCloseMs;
    if (typeof autoCloseMs !== "number") fail(`door ${DOOR.entry}'s template carries no auto-close time (the query answer's data): ${String(autoCloseMs)}`);
    log(`PASS[template]: door ${DOOR.entry} auto-close ${autoCloseMs}ms`);

    // 3. The raw verdict: stopped short of the door, the door named, nothing moved.
    const raw = await probe(client, FAR);
    report(judgeDoorStop(raw as unknown as DoorStopResult, { from: near, door: DOOR, standoff: STANDOFF }), "the raw move past the shut door");
    const named = (raw as unknown as DoorStopResult).door;
    log(`PASS[raw]: path_incomplete at ${fmt(raw.reachedPos!)}, door entry ${DOOR.entry} guid ${String(named?.guid)}; nothing moved`);

    // 4. The SDK's verdict and its hint.
    const judged = await client.moveTo(FAR, { timeout: MOVE_TIMEOUT_MS });
    if (judged.ok) fail(`the SDK's moveTo past the shut door answered ${judged.status}`);
    const sdkResult = { ...judged, pos: judged.position } as unknown as DoorStopResult;
    report(judgeDoorStop(sdkResult, { from: near, door: DOOR, standoff: STANDOFF }), "the SDK's moveTo past the shut door");
    const hint = judged.hint ?? "";
    if (!hint.startsWith("a closed door") || hint.includes("unstuck()")) fail(`the SDK's hint does not name the door, or names unstuck(): ${hint}`);
    log(`PASS[sdk]: ${hint}`);
    log("PASS: a living character's move past a shut door stops 1y short of it, the door named");
  } finally {
    await client.logout().catch(() => {});
    client.close();
  }
}

main().then(
  () => process.exit(0),
  (e: unknown) => {
    log(`FAIL: ${e instanceof SmokeFailed ? e.message : e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    process.exit(1);
  },
);
