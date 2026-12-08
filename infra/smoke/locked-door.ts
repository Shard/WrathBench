/**
 * A locked door opens only to its key, a lever beside it, or lockpicking
 * (wrath-mcp/docs/CONTRACTS.md, "Interaction"; module/PROTOCOL.md,
 * `409 locked`). The core's `CMSG_GAMEOBJ_USE` reads no lock, so the module
 * refuses a plain use of a locked door or button, and an open-hand Opening
 * spell at an object flagged locked, with nothing sent; the SDK's `interact`
 * uses a carried key at the door instead (`CMSG_USE_ITEM` aimed at it) and
 * answers when the key's cast has ended, with the door's state (`open`).
 *
 * The party mode stages a party on PARTY1..PARTY5 (MODULE_PARTY_ACCOUNTS
 * overrides them) for one of the scenarios below, every one of whose doors
 * stands outside on the entrance's map, so nothing here enters an instance
 * unless `--enter` asks. Then:
 *   0. where the scenario stages the key, the leader sees it in
 *      `state.bag().keyring` (bag 255, slots 86-117), not among the items;
 *   1. a keyless member beside the door: `interact` answers `locked`, the
 *      door's entry, its key and lockpicking, and a hint; the door stays shut
 *      for 10s;
 *   2. the same member's `castSpell(6247, door)`, the quick-open Opening spell
 *      every character knows and the lock's open-hand case: refused as
 *      `castSpell locked`, and the door stays shut for 10s;
 *   3. where the scenario stages the key, the leader's `interact`: the key's
 *      use at the door, answered once its cast has ended with `open: true`
 *      and the door reading open; straight after, the same `interact` again
 *      answers `cast_failed` `already_open` (the core's check at the cast's
 *      start), and the time the door stands open is logged;
 *   4. where a lever opens the door, a member beside it pulls it (a button
 *      with no lock, the plain use it always was): the door opens;
 *   5. with `--enter`, first as staged, the door shut: every member but the
 *      key's carrier makes party-entry's one move of the entrance trigger's
 *      centre at once, and a member past the door stops at it, named, with
 *      nothing moved. Then, while anyone is outside, they wait at the door,
 *      it is opened (the key while its carrier is outside, else the lever)
 *      and they move as soon as it reads open, up to three times. This is the one step that counts
 *      toward the core's instances an hour (five per account).
 *
 * The hand mode (`--hand`) is one fixture character on MODULE_ACCOUNT
 * (default SMOKE3; SMOKE4 holds the realm's ten-character cap) at
 * `dustwallow-lair`, level 80: a door whose lock an open
 * hand works, unflagged (gameobject entry 177928, lock 81), opens to a plain
 * `interact`, the door's state changing, and the answer says so: `open`, the
 * template's auto-close time as `autoCloseMs` and a note saying when it
 * closes again.
 *
 *   bun wb smoke locked-door                                  # tirisfal-armory's party, then the hand door
 *   bun wb smoke locked-door --scenario netherstorm-arcatraz  # another scenario's door
 *   bun wb smoke locked-door --scenario tirisfal-cathedral --enter
 *   bun wb smoke locked-door --hand                           # the hand door alone
 *   bun wb smoke locked-door --party                          # the party alone
 *   bun wb smoke locked-door --staged --keep                  # a party a --keep left, kept again
 *
 * Every staging deletes every character on the party accounts, so never run
 * it while a party run holds them (docs/RUNBOOK.md, "The lean path").
 *
 * Not covered: a rogue's Pick Lock (a `castSpell` at the door, which the SDK
 * waits out as it does a key's use), and a consumed key (the Gordok keys,
 * whose doors stand deep inside Dire Maul North).
 *
 * An operator smoke, run on demand after a release that carries the module's
 * lock check; not a deploy smoke and not in the suite. Ids and coordinates
 * are harness tooling's, read from the pinned core's world SQL and the
 * client's Lock.dbc offline (`infra/dungeons/door-audit.ts` lists every
 * staged dungeon's doors); the observation contract does not apply to this
 * script.
 */

import { connect, type MoveResult, type WrathClient } from "@wrathbench/sdk";
import { stageParty } from "../fixtures/stage-party";
import { SCENARIOS, type Scenario } from "../fixtures/scenarios";
import { MODULE_SECRET } from "./lib/auth";
import { accountFixtureName, applyScenario, ensureFixtureCharacter, type FixtureContext } from "./lib/fixture";
import { dist2d, fmt } from "./lib/geo";
import {
  GO_STATE_OPEN,
  GO_STATE_SHUT,
  heldShut,
  judgeAlreadyOpen,
  judgeKeyInteract,
  judgeKeyring,
  judgeLockedCast,
  judgeLockedInteract,
  type DoorSample,
  type LockVerdict,
  type LockWant,
} from "./lib/lock";
import { moduleBase, moduleHealth } from "./lib/module";
import { deleteMembers, loginMember, membersOf, partyDungeon, smokeRequest, walkTo, type PartyMember } from "./lib/party";
import { stampedLog } from "./lib/report";
import { createSessionWithBackoff } from "./lib/sdk";
import { smokeToken } from "./lib/session";

type Point = { x: number; y: number; z: number };

/** A scenario's locked door: its entry, what its lock takes (Lock.dbc), and the lever beside it, if one opens it. */
type LockedDoor = { lock: LockWant; lever?: number };

/**
 * Locks 299 (the Scarlet Monastery's courtyard doors), 1717 (the Arcatraz) and 1804 (the Shattered Halls): each scenario's
 * door is one between its spots and its portal. The Graveyard's and the Library's parties have none on their way in.
 */
const LOCKED_DOORS: Readonly<Record<string, LockedDoor>> = {
  "tirisfal-armory": { lock: { entry: 101851, keys: [7146], lockpick: 175 }, lever: 101852 },
  "tirisfal-cathedral": { lock: { entry: 101850, keys: [7146], lockpick: 175 }, lever: 101853 },
  "netherstorm-arcatraz": { lock: { entry: 184320, keys: [31084], lockpick: 350 } },
  "hellfire-halls": { lock: { entry: 184912, keys: [28395], lockpick: 350 }, lever: 183517 },
};
const DEFAULT_SCENARIO = "tirisfal-armory";
/** The quick-open Opening spell (SPELL_EFFECT_OPEN_LOCK, lock type 10), the open-hand case of every lock above. */
const QUICK_OPEN = 6247;
/** The hand door: lock 81 (a quick-open case at skill 0), flags 0x20, beside `dustwallow-lair`'s first spot. */
const HAND = { entry: 177928, scenario: "dustwallow-lair" };

const SHUT_WATCH_MS = 10_000;
/** How long a lever's door is given to read open; a key's `interact` answers once the door is open (its cast, The Scarlet Key's spell 3366, takes 5s). */
const OPEN_WAIT_MS = 10_000;
const RESHUT_WAIT_MS = 90_000;
/** How close a member stands to a door or lever before using it: well inside the core's interaction distance. */
const STAND_OFF = 2.5;

const BASE = moduleBase();
const started = Date.now();
const log = stampedLog("locked-door", started, 6);

class SmokeFailed extends Error {}
function fail(m: string): never {
  throw new SmokeFailed(m);
}
function check(v: LockVerdict, what: string): void {
  if (!v.ok) fail(`${what}: ${v.problems.join("; ")} (the module's record: bun wb inspect audit --smoke locked-door --op interact,cast_spell,use_item --since 1h)`);
}

// ------------------------------------------------------------------ arguments

const SWITCHES = ["--hand", "--party", "--enter", "--staged", "--keep"] as const;
const argv = Bun.argv.slice(2).filter((a) => a !== "-");
const on = new Set<string>();
let scenarioArg: string | undefined;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (a === "--scenario") scenarioArg = argv[++i];
  else if ((SWITCHES as readonly string[]).includes(a)) on.add(a);
  else fail(`unknown argument ${a}; usage: locked-door [--scenario <${Object.keys(LOCKED_DOORS).join("|")}>] ${SWITCHES.map((s) => `[${s}]`).join(" ")}`);
}
const SCENARIO = scenarioArg ?? DEFAULT_SCENARIO;
const RUN_PARTY = !on.has("--hand") || on.has("--party");
const RUN_HAND = !on.has("--party") || on.has("--hand");

// ------------------------------------------------------------------ reading the door

const goObject = (c: WrathClient, entry: number) => c.state.units({ entry, type: "gameObject" })[0];
const goState = (c: WrathClient, guid: string): number | undefined => c.state.nearby.get(guid)?.fields.get("goState")?.value;
const here = (c: WrathClient): Point => c.state.self.position?.value ?? fail("no position");
const mapOf = (c: WrathClient): number | undefined => c.state.self.map?.value?.id;
const posOf = (u: { x: number | undefined; y: number | undefined; z: number | undefined } | undefined): Point | undefined =>
  u && u.x !== undefined && u.y !== undefined && u.z !== undefined ? { x: u.x, y: u.y, z: u.z } : undefined;

async function until(pred: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) return false;
    await Bun.sleep(250);
  }
  return true;
}

/** Read the door's state every 250ms for `ms`, from each client that sees it (the first that does). */
async function watch(clients: readonly WrathClient[], guid: string, ms: number): Promise<DoorSample[]> {
  const out: DoorSample[] = [];
  const t0 = Date.now();
  while (Date.now() - t0 <= ms) {
    const state = clients.map((c) => goState(c, guid)).find((s) => s !== undefined);
    out.push({ at: Date.now() - t0, state });
    await Bun.sleep(250);
  }
  return out;
}

/** Wait for the door to read `state`; the ms it took, or undefined past `ms`. */
async function waitState(clients: readonly WrathClient[], guid: string, state: number, ms: number): Promise<number | undefined> {
  const t0 = Date.now();
  const ok = await until(() => clients.some((c) => goState(c, guid) === state), ms);
  return ok ? Date.now() - t0 : undefined;
}

/** Walk to within STAND_OFF of `target` on the side the character stands, when it is further. */
async function approach(c: WrathClient, target: Point, who: string): Promise<void> {
  const p = here(c);
  const d = dist2d(p, target);
  if (d <= STAND_OFF + 1) return;
  const f = STAND_OFF / d;
  const to = { x: target.x + (p.x - target.x) * f, y: target.y + (p.y - target.y) * f, z: p.z };
  let r = await walkTo(c, to, (s) => log(`  ${who}:${s}`));
  // A shut door's face can lie nearer than the stand-off: the module stops the
  // walk 1y short of it and names it, which is beside the door, where a use reaches.
  if (!r.ok && r.status === "path_incomplete" && r.reachedPos && dist2d(r.reachedPos, target) <= STAND_OFF + 3) {
    r = await c.moveTo(r.reachedPos, { timeout: 120_000 });
    log(`  ${who}: to the stand-off the door left, ${fmt(here(c))}: ${r.status}, ${dist2d(here(c), target).toFixed(1)}y from it`);
  }
  if (!(r.ok && r.status === "arrived")) fail(`${who}'s walk to ${fmt(to)}, beside ${fmt(target)}, ended ${r.status}${!r.ok && r.hint ? `: ${r.hint}` : ""}`);
}

const moveLine = (r: MoveResult): string => {
  if (r.ok) return r.status === "transferred" ? `transferred onto map ${r.to.map}` : r.status;
  const door = (r as { door?: { entry?: number } }).door;
  return `${r.status}${door ? ` at door ${door.entry}` : ""}${r.hint ? `: ${r.hint}` : ""}`;
};

// ------------------------------------------------------------------ the party mode

async function partyMode(): Promise<void> {
  const door = LOCKED_DOORS[SCENARIO] ?? fail(`no locked door for scenario '${SCENARIO}'; this smoke knows ${Object.keys(LOCKED_DOORS).join(", ")}`);
  const dungeon = partyDungeon(SCENARIO);
  const staged = (SCENARIOS as Record<string, Scenario>)[SCENARIO]?.keys ?? [];
  const key = staged.find((k) => door.lock.keys.includes(k));
  const request = smokeRequest("locked-door", process.env, dungeon);
  const party = membersOf(request);
  const clients: WrathClient[] = [];
  let ok = false;
  try {
    if (!on.has("--staged")) {
      const r = await stageParty(request, { log });
      if (!r.ok) fail(`staging failed: ${r.reason}`);
    }
    for (const m of party) clients.push(await loginMember(BASE, MODULE_SECRET, m, "locked-door"));
    await Bun.sleep(2000);
    log(`${party.length} logged in for ${SCENARIO} at ${dungeon.level}; the leader carries ${key === undefined ? "no key for this door" : `key ${key}`}`);
    const onMap = () => party.flatMap((m, i) => (mapOf(clients[i]!) === dungeon.entrance.map ? [{ m, c: clients[i]! }] : []));

    // 0. The staged key, on the leader's keyring.
    if (key !== undefined) {
      const leader = clients[0]!;
      await until(() => leader.state.bag().keyring.some((k) => k.itemId === key), 10_000);
      const bag = leader.state.bag();
      log(`  ${party[0]!.character}: bag().keyring -> ${JSON.stringify(bag.keyring.map((k) => ({ bag: k.bag, slot: k.slot, itemId: k.itemId, name: k.name })))}`);
      check(judgeKeyring(bag, key), `${party[0]!.character}'s keyring`);
      log(`PASS[keyring]: key ${key} on ${party[0]!.character}'s keyring, not among the bag items`);
    }

    // The door, in view and shut.
    if (!(await until(() => clients.some((c) => goObject(c, door.lock.entry)), 10_000))) fail(`door ${door.lock.entry} is in no member's view`);
    const seen = clients.map((c) => goObject(c, door.lock.entry)).find((u) => u !== undefined)!;
    const guid = seen.guid;
    const doorAt: Point = posOf(seen) ?? fail("the door has no position");
    log(`door ${door.lock.entry} guid ${guid} at ${fmt(doorAt)}, goState ${String(goState(clients.find((c) => goState(c, guid) !== undefined) ?? clients[0]!, guid))}`);
    if ((await waitState(clients, guid, GO_STATE_SHUT, RESHUT_WAIT_MS)) === undefined) fail(`door ${door.lock.entry} did not read shut within ${RESHUT_WAIT_MS / 1000}s`);
    for (const { m, c } of onMap()) log(`  ${m.character} (${m.member}) ${dist2d(here(c), doorAt).toFixed(1)}y from the door at ${fmt(here(c))}`);

    // 1. A keyless member beside the door: locked, nothing sent.
    const keyless = onMap()
      .filter(({ m }) => key === undefined || m !== party[0])
      .sort((a, b) => dist2d(here(a.c), doorAt) - dist2d(here(b.c), doorAt))[0] ?? fail("no keyless member on the door's map");
    const kc = keyless.c;
    const kname = keyless.m.character;
    await approach(kc, doorAt, kname);
    kc.drainActionHints();
    const refused = await kc.interact(guid);
    log(`  ${kname}: interact(door) -> ${JSON.stringify(refused)}`);
    check(judgeLockedInteract(refused as unknown as Record<string, unknown>, door.lock), `${kname}'s keyless interact`);
    log(`  hints the model reads: ${JSON.stringify(kc.drainActionHints())}`);
    check(heldShut(await watch(clients, guid, SHUT_WATCH_MS)), `the door after ${kname}'s keyless interact`);
    log(`PASS[keyless]: locked, the door shut for ${SHUT_WATCH_MS / 1000}s; hint: ${(refused as { hint?: string }).hint}`);

    // 2. The quick-open Opening spell at it: refused, nothing sent.
    let thrown: unknown;
    try {
      const r = await kc.castSpell(QUICK_OPEN, guid);
      log(`  ${kname}: castSpell(${QUICK_OPEN}, door) -> ${JSON.stringify(r)}`);
    } catch (e) {
      thrown = e;
      log(`  ${kname}: castSpell(${QUICK_OPEN}, door) threw: ${e instanceof Error ? e.message : String(e)}`);
    }
    log(`  hints the model reads: ${JSON.stringify(kc.drainActionHints())}`);
    check(judgeLockedCast(thrown, door.lock), `${kname}'s castSpell(${QUICK_OPEN}) at the door`);
    check(heldShut(await watch(clients, guid, SHUT_WATCH_MS)), `the door after ${kname}'s castSpell(${QUICK_OPEN})`);
    log(`PASS[opening-spell]: refused as locked, the door shut for ${SHUT_WATCH_MS / 1000}s`);

    // 3. The leader's key, where it is staged: the call answers once the
    // key's cast has ended, and the door reads open on the leader's own view
    // then. The ms the call took is the time to open.
    const openByKey = async (): Promise<number> => {
      const leader = clients[0]!;
      if (mapOf(leader) !== dungeon.entrance.map) fail(`${party[0]!.character}, the key's carrier, is no longer on the door's map`);
      await approach(leader, doorAt, party[0]!.character);
      const t0 = Date.now();
      const r = await leader.interact(guid);
      const took = Date.now() - t0;
      log(`  ${party[0]!.character}: interact(door) with key ${key} -> ${JSON.stringify(r)} after ${(took / 1000).toFixed(1)}s`);
      check(judgeKeyInteract(r as unknown as Record<string, unknown>, key!), `${party[0]!.character}'s interact with the key`);
      const st = goState(leader, guid);
      if (st === undefined || st === GO_STATE_SHUT) fail(`the key's interact answered open, but ${party[0]!.character}'s view of the door reads ${String(st)}`);
      return took;
    };
    // The key again at the door it just opened: already_open, at once (the
    // core's CheckCast at the cast's start). A re-cast at a door already shut
    // would open it again, so a door that shut first is no verdict on the stack.
    const recastOpen = async (): Promise<void> => {
      const leader = clients[0]!;
      const st = goState(leader, guid);
      if (st === undefined || st === GO_STATE_SHUT) fail(`the door read ${String(st)} before the re-cast could be sent: it closed before the re-cast (not a stack verdict)`);
      const r = await leader.interact(guid);
      log(`  ${party[0]!.character}: interact(door) again, the door open -> ${JSON.stringify(r)}`);
      check(judgeAlreadyOpen(r as unknown as Record<string, unknown>), `${party[0]!.character}'s interact at the open door`);
      log(`PASS[already-open]: the key's re-cast at the open door answered already_open`);
    };
    // 4. The lever, from the member nearest it that sees it.
    const openByLever = async (): Promise<number> => {
      const near = onMap()
        .flatMap(({ m, c }) => {
          const lever = goObject(c, door.lever!);
          const at = posOf(lever);
          return lever && at ? [{ m, c, lever, at }] : [];
        })
        .sort((a, b) => dist2d(here(a.c), a.at) - dist2d(here(b.c), b.at))[0] ?? fail(`lever ${door.lever} is in no member's view`);
      const leverAt = near.at;
      log(`  lever ${door.lever} guid ${near.lever.guid} at ${fmt(leverAt)}; ${near.m.character} ${dist2d(here(near.c), leverAt).toFixed(1)}y from it`);
      await approach(near.c, leverAt, near.m.character);
      const r = await near.c.interact(near.lever.guid);
      log(`  ${near.m.character}: interact(lever) -> ${JSON.stringify(r)}`);
      if (!r.ok) fail(`the lever's interact answered ${r.status}${"hint" in r ? `: ${r.hint}` : ""}`);
      return (await waitState(clients, guid, GO_STATE_OPEN, OPEN_WAIT_MS)) ?? fail(`the lever was pulled but the door did not open within ${OPEN_WAIT_MS / 1000}s`);
    };
    const standsOpen = async (how: string, took: number): Promise<void> => {
      const shut = await waitState(clients, guid, GO_STATE_SHUT, RESHUT_WAIT_MS);
      log(`PASS[${how}]: the door opened ${(took / 1000).toFixed(1)}s after the use and stood open ${shut === undefined ? `past ${RESHUT_WAIT_MS / 1000}s` : `${(shut / 1000).toFixed(1)}s`}`);
      if (shut === undefined) fail(`the door did not shut again within ${RESHUT_WAIT_MS / 1000}s; nothing after this can be judged`);
    };
    if (key !== undefined) {
      const took = await openByKey();
      await recastOpen();
      await standsOpen("key", took);
    }
    if (door.lever !== undefined) await standsOpen("lever", await openByLever());

    // 5. In. First as staged, the door shut: every member but the key's
    // carrier makes party-entry's one move of the trigger's centre at once,
    // and a member past the door stops at it with nothing moved. Then, while
    // anyone is still outside, those members wait at the door, it is opened
    // (the key while its carrier is outside, else the lever), and they move.
    if (on.has("--enter")) {
      const { x, y, z } = dungeon.entrance;
      const inside = (r: MoveResult) => r.ok && r.status === "transferred" && r.to.map === dungeon.instanceMap;
      const enter = async (who: { m: PartyMember; c: WrathClient }[], label: string) => {
        log(`  ${label}: ${who.map(({ m }) => m.character).join(", ")} move to trigger ${dungeon.entrance.id}'s centre`);
        const moved = await Promise.all(who.map(async ({ m, c }) => ({ m, c, r: await c.moveTo({ x, y, z }, { timeout: 120_000 }) })));
        for (const { m, r } of moved) log(`    ${m.character} (${m.member}): ${moveLine(r)}`);
        return moved.filter(({ r }) => !inside(r)).map(({ m, c }) => ({ m, c }));
      };
      const all = party.map((m, i) => ({ m, c: clients[i]! })).filter(({ c }) => mapOf(c) === dungeon.entrance.map);
      const carrier = key !== undefined ? all.filter(({ m }) => m === party[0]) : [];
      await waitState(clients, guid, GO_STATE_SHUT, RESHUT_WAIT_MS);
      let pending = [...carrier, ...(await enter(all.filter((x) => !carrier.includes(x)), "as staged, the door shut"))];
      for (let round = 1; round <= 3 && pending.length > 0; round++) {
        await waitState(clients, guid, GO_STATE_SHUT, RESHUT_WAIT_MS);
        await Promise.all(pending.map(({ m, c }) => approach(c, doorAt, m.character)));
        const opener = key !== undefined && mapOf(clients[0]!) === dungeon.entrance.map ? openByKey : door.lever !== undefined ? openByLever : undefined;
        if (!opener) fail(`${pending.map(({ m }) => m.character).join(", ")} wait at the door with no one outside to open it: the key's carrier is inside and no lever opens it`);
        log(`  round ${round}: the door opened ${((await opener()) / 1000).toFixed(1)}s after the use`);
        pending = await enter(pending, `round ${round}`);
      }
      if (pending.length > 0) fail(`not every member got in: ${pending.map(({ m }) => m.character).join(", ")} still outside`);
      log(`PASS[enter]: all ${party.length} transferred onto map ${dungeon.instanceMap}`);
    }
    ok = true;
    log(`PASS: party ${SCENARIO}: door ${door.lock.entry} refused a keyless use and the Opening spell${key !== undefined ? ", opened to the key" : ""}${door.lever !== undefined ? ", opened to the lever" : ""}${on.has("--enter") ? ", and every member got in" : ""}`);
  } finally {
    for (const c of clients) {
      await c.logout().catch(() => {});
      c.close();
    }
    if (on.has("--keep") && ok) log("--keep: the party is left staged");
    else await deleteMembers(BASE, MODULE_SECRET, party, "locked-door", log);
  }
}

// ------------------------------------------------------------------ the hand mode

async function handMode(): Promise<void> {
  const account = process.env.MODULE_ACCOUNT ?? "SMOKE3";
  const character = process.env.SMOKE_CHARACTER ?? accountFixtureName("Lock", account);
  const run = crypto.randomUUID();
  const ctx: FixtureContext = {
    base: BASE,
    account,
    character,
    token: smokeToken("locked-door", { id: run }),
    log,
    fail,
    createAndLogout: async () => {
      const c = await connect({ baseUrl: BASE, token: smokeToken("locked-door", { id: run, suffix: "create" }), secret: MODULE_SECRET });
      try {
        await createSessionWithBackoff(c, { account, character, log, fail });
        await c.logout();
      } finally {
        c.close();
      }
    },
  };
  await ensureFixtureCharacter(ctx);
  await applyScenario(ctx, HAND.scenario);
  const c = await connect({ baseUrl: BASE, token: smokeToken("locked-door", { id: run }), secret: MODULE_SECRET });
  try {
    await createSessionWithBackoff(c, { account, character, log, fail });
    if (!(await until(() => goObject(c, HAND.entry) !== undefined, 10_000))) fail(`door ${HAND.entry} is not in view from ${fmt(here(c))}`);
    const door = goObject(c, HAND.entry)!;
    const at: Point = posOf(door) ?? fail("the door has no position");
    log(`${character} on ${account} at ${fmt(here(c))}; door ${HAND.entry} guid ${door.guid} at ${fmt(at)}, ${dist2d(here(c), at).toFixed(1)}y, goState ${String(goState(c, door.guid))}`);
    if ((await waitState([c], door.guid, GO_STATE_SHUT, RESHUT_WAIT_MS)) === undefined) fail(`door ${HAND.entry} did not read shut within ${RESHUT_WAIT_MS / 1000}s: nothing to open`);
    await approach(c, at, character);
    const r = await c.interact(door.guid);
    log(`  interact(door) -> ${JSON.stringify(r)}`);
    if (!(r.ok && r.action === "interact")) fail(`a plain interact on an unlocked door answered ${JSON.stringify(r)}`);
    // The door's auto-close time, from the template data the query answer
    // carries, and the answer's own word on the door: open, and when it closes.
    const autoCloseMs = c.state.gameObjects.get(HAND.entry)?.value.autoCloseMs;
    if (typeof autoCloseMs !== "number") fail(`door ${HAND.entry}'s template carries no auto-close time (the query answer's data): ${String(autoCloseMs)}`);
    const note = "note" in r ? r.note : undefined;
    if (!("open" in r && r.open === true && r.autoCloseMs === autoCloseMs && note !== undefined && note.includes(" is open now; it closes again on its own after "))) {
      fail(`a plain interact that opened the door did not say so: ${JSON.stringify(r)}`);
    }
    log(`PASS[hand-note]: auto-close ${autoCloseMs}ms; note: ${note}`);
    const took = await waitState([c], door.guid, GO_STATE_OPEN, OPEN_WAIT_MS);
    if (took === undefined) fail(`the use was sent but the door did not open within ${OPEN_WAIT_MS / 1000}s`);
    const shut = await waitState([c], door.guid, GO_STATE_SHUT, RESHUT_WAIT_MS);
    log(`PASS[hand]: door ${HAND.entry} opened ${(took / 1000).toFixed(1)}s after a plain interact, stood open ${shut === undefined ? `past ${RESHUT_WAIT_MS / 1000}s` : `${(shut / 1000).toFixed(1)}s`}`);
  } finally {
    await c.logout().catch(() => {});
    c.close();
  }
}

async function main(): Promise<void> {
  const health = await moduleHealth(BASE);
  if (!health?.ok) fail(`health not ok: ${JSON.stringify(health)}`);
  log(`health ok: build=${health.build ?? "?"}`);
  if (RUN_PARTY) await partyMode();
  if (RUN_HAND) await handMode();
  log("PASS: locked-door");
}

main().then(
  () => process.exit(0),
  (e: unknown) => {
    log(`FAIL: ${e instanceof SmokeFailed ? e.message : e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    process.exit(1);
  },
);
