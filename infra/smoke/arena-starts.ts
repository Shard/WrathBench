/**
 * Probe for how an arena begins, where it is not a gate opening onto flat
 * ground: the Ring of Valor's lifts and the Dalaran Sewers' pipes. Six
 * characters (`gadgetzan-arena`, the arena loadouts), one skirmish, and the
 * checks of whichever arena the server drew; any other is only named.
 *
 * Ring of Valor: everyone falls onto its deck, stays on it whatever it asks
 * for, rises with it with no teleport, reads the enemy at the arena's height
 * once up, and then walks and jumps as on any floor. Boarding and leaving the
 * lift break no cast, channel or stealth. One leaves the arena on the way up
 * and stands on its own ground again.
 *
 * Dalaran Sewers: from inside the pipe a walk to the arena's floor drops off
 * the end of the pipe, forced or not, unless the arena knocks it out first,
 * and one to an enemy still in the other pipe ends at the lip.
 *
 * On demand, as arena-match: six stageable accounts and the staging switch.
 *
 *   bun wb smoke arena-starts
 */

import type { WrathClient } from "@wrathbench/sdk";
import { PVP_LOADOUTS, PVP_LOADOUT_IDS } from "../fixtures/pvp-loadouts";
import { stageParty, type StageRequest } from "../fixtures/stage-party";
import { MODULE_SECRET } from "./lib/auth";
import { moduleBase } from "./lib/module";
import { probeName } from "./lib/name";
import { deleteMembers, loginMember, membersOf } from "./lib/party";
import { stampedLog } from "./lib/report";

const SMOKE = "arena-starts";
const BASE = moduleBase();
const BATTLEMASTER = 19859;
const SIZE = 3;
const RING = 618;
const SEWERS = 617;
/** The lifts' centres, and how far from one a deck reaches. */
const LIFTS = [{ x: 763.54, y: -294.54 }, { x: 763.51, y: -273.87 }] as const;
const DECK_YARDS = 7.8;
const DECK_LOW = 2.78;
const DECK_HIGH = 28.16;
const RISE_MS = 22_000;
const [FLASH_HEAL, EVOCATION, STEALTH] = [48071, 12051, 1784] as const;

const log = stampedLog(SMOKE, Date.now(), 6);
const problems: string[] = [];
const check = (ok: boolean, what: string): void => {
  log(`  ${ok ? "ok" : "WRONG"}: ${what}`);
  if (!ok) problems.push(what);
};

const accounts = (process.env["MODULE_PARTY_ACCOUNTS"] ?? "PARTY1,PARTY2,PARTY3,PARTY4,PARTY5,PARTY6").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
if (accounts.length !== SIZE * 2) throw new Error(`MODULE_PARTY_ACCOUNTS names ${accounts.length} accounts; the match takes ${SIZE * 2}`);
const MEMBERS = ["mage", "heal", "rogue"] as const;
const request = (name: string, prefix: string, of: readonly string[]): StageRequest => ({
  party: `smoke-${SMOKE}-${name}`,
  campaign: `smoke-${SMOKE}`,
  version: 1,
  scenario: "gadgetzan-arena",
  level: 80,
  members: PVP_LOADOUT_IDS.map((id, i) => {
    const l = PVP_LOADOUTS[id];
    return { member: MEMBERS[i]!, role: l.partyRole, spec: l.spec, race: l.race, class: l.class, character: probeName(`${prefix}${MEMBERS[i]!.slice(0, 2)}`), account: of[i]!, runId: `${SMOKE}-${name}-${MEMBERS[i]!}` };
  }),
});
const requests = [request("one", "Eo", accounts.slice(0, SIZE)), request("two", "Fo", accounts.slice(SIZE))];
const all = requests.map(membersOf).flat();
const clients: WrathClient[] = [];

async function until(what: string, ms: number, read: () => boolean): Promise<void> {
  const deadline = Date.now() + ms;
  while (!read()) {
    if (Date.now() > deadline) throw new Error(`${what}: not observed within ${Math.round(ms / 1000)}s`);
    await Bun.sleep(100);
  }
}
const inPhase = (want: string, ms: number) => until(`everyone ${want}`, ms, () => clients.every((c) => c.state.arena()?.phase === want));
const at = (c: WrathClient) => c.state.self.position!.value;
const show = (p: { x: number; y: number; z: number } | undefined) => (p ? `${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(2)}` : "nowhere");
const name = (c: WrathClient) => all[clients.indexOf(c)]!.character;
const guidOf = (c: WrathClient) => c.state.self.guid!;
const seen = (by: WrathClient, who: WrathClient) => by.state.units({ type: "player" }).find((u) => u.guid === guidOf(who));
const spread = (c: WrathClient) => Math.min(...LIFTS.map((l) => Math.max(Math.abs(at(c).x - l.x), Math.abs(at(c).y - l.y))));
const verdict = (r: unknown) => {
  const v = r as { ok: boolean; status?: string; reachedPos?: { x: number; y: number; z: number }; hint?: string };
  return { status: v.status, ok: v.ok, reached: v.reachedPos, hint: v.hint };
};

const stealthed = (c: WrathClient) => c.state.aurasOf(guidOf(c)).some((a) => a.spellId === STEALTH);

async function ring(): Promise<void> {
  const [mageA, healA, rogueA, mageB, healB, rogueB] = clients as [WrathClient, WrathClient, WrathClient, WrathClient, WrathClient, WrathClient];
  const entered = clients.map((c) => at(c).z);
  log(`  put in at ${entered.map((z) => z.toFixed(2)).join(", ")}`);
  await Bun.sleep(4000);
  for (const c of clients) check(Math.abs(at(c).z - DECK_LOW) < 0.3, `${name(c)} fell onto its deck: ${show(at(c))}`);
  const lift = LIFTS.reduce((a, b) => (Math.abs(at(rogueA).y - a.y) < Math.abs(at(rogueA).y - b.y) ? a : b));
  const corner = (n: number) => ({ x: lift.x + (n % 2 ? 4 : -4), y: lift.y + 3, z: at(rogueA).z });
  const step = verdict(await rogueA.moveTo(corner(0), { timeout: 5000 }));
  check(step.ok, `a walk on the still deck: ${step.status}`);
  const across = verdict(await healA.moveTo(guidOf(mageB), { timeout: 5000, force: true }));
  check(across.status === "path_incomplete" && across.reached !== undefined, `the still deck to the enemy's: ${across.status}, reached ${show(across.reached)}; ${across.hint}`);
  log(`  jump on the deck: ${JSON.stringify(await mageA.jump().catch(String)).slice(0, 200)}`);

  await rogueA.castSpell(STEALTH);
  await Bun.sleep(500);
  check(stealthed(rogueA), `${name(rogueA)} stealths on the deck`);
  const home = { ...at(healB) };

  await inPhase("in_progress", 90_000);
  const opened = Date.now();
  const mark = new Map(clients.map((c) => [c, c.events.recent().at(-1)?.seq ?? 0]));
  const last = new Map(clients.map((c) => [c, at(c).z]));
  const first = new Map(last);
  const worst = new Map(clients.map((c) => [c, 0]));
  const far = new Map(clients.map((c) => [c, 0]));
  const out = new Set<WrathClient>();
  const track: string[] = [];
  const watch = setInterval(() => {
    for (const c of clients) {
      if (out.has(c)) continue;
      const z = at(c).z;
      const by = z - last.get(c)!;
      if (Math.abs(by) > Math.abs(worst.get(c)!)) worst.set(c, by);
      last.set(c, z);
      far.set(c, Math.max(far.get(c)!, spread(c)));
    }
    if (Math.round((Date.now() - opened) / 250) % 16 === 0) track.push(`${((Date.now() - opened) / 1000).toFixed(0)}s ${at(mageA).z.toFixed(1)}/${at(rogueA).z.toFixed(1)}`);
  }, 250);
  const verdicts = new Map<string, number>();
  const pace = (async () => { for (let n = 1; Date.now() - opened < RISE_MS - 3000; n++) { const v = verdict(await rogueA.moveTo(corner(n), { timeout: 4000 })); verdicts.set(`walk ${v.status}`, (verdicts.get(`walk ${v.status}`) ?? 0) + 1); await Bun.sleep(300); } })();
  const reach = (async () => {
    for (let n = 0; Date.now() - opened < RISE_MS - 3000; n++) {
      const [what, to] = n % 2 ? (["to the enemy", at(mageA)] as const) : (["to the arena", { x: 763.5, y: -284, z: 28.28 }] as const);
      const v = verdict(await mageB.moveTo(to, { timeout: 3000, force: true }));
      verdicts.set(`${what} ${v.status}`, (verdicts.get(`${what} ${v.status}`) ?? 0) + 1);
      await Bun.sleep(400);
    }
  })();
  // Heals one after the other, all the way up and past the moment the lift stops being one.
  const heals = (async () => { let n = 0; for (; Date.now() - opened < RISE_MS + 1000; n++) { await healA.castSpell(FLASH_HEAL, guidOf(healA)).catch(() => undefined); await Bun.sleep(1650); } return n; })();
  // A channel across that moment (20.5 s), which any step would end.
  const channel = Bun.sleep(16_000).then(() => mageA.castSpell(EVOCATION));
  await Bun.sleep(8000);
  out.add(healB);
  const from = at(healB).z;
  const left = await healB.leaveArena();
  log(`  ${name(healB)} leaves the arena at ${from.toFixed(2)}: ${JSON.stringify(left).slice(0, 120)}`);
  await Promise.all([pace, reach]);
  await until("the rise's end", 10_000, () => Date.now() - opened > RISE_MS);
  clearInterval(watch);
  log(`  own height, an idle one / a walking one: ${track.join(", ")}`);
  log(`  moves on the way up: ${[...verdicts].map(([k, n]) => `${k} x${n}`).join(", ")}`);
  const here = clients.filter((c) => !out.has(c));
  const casts = await heals;
  await channel;
  const broken = (c: WrathClient) => c.events.recent().filter((e) => e.seq > mark.get(c)! && e.opcode === "SMSG_SPELL_FAILURE" && (e.data as { casterGuid?: string }).casterGuid === guidOf(c));
  const done = (c: WrathClient, id: number) => c.events.recent().filter((e) => e.seq > mark.get(c)! && e.opcode === "SMSG_SPELL_GO" && (e.data as { casterGuid?: string; spellId?: number }).casterGuid === guidOf(c) && (e.data as { spellId?: number }).spellId === id);
  check(broken(healA).length === 0 && done(healA, FLASH_HEAL).length >= casts - 2, `${name(healA)}'s heals: ${casts} begun, ${done(healA, FLASH_HEAL).length} went off, ${broken(healA).length} broken, the last ${((done(healA, FLASH_HEAL).at(-1)!.ts - opened) / 1000).toFixed(1)}s in`);
  const began = done(mageA, EVOCATION)[0]?.ts;
  const ended = () => mageA.events.recent().find((e) => e.seq > mark.get(mageA)! && e.opcode === "MSG_CHANNEL_UPDATE" && (e.data as { casterGuid?: string; timeMs?: number }).casterGuid === guidOf(mageA) && (e.data as { timeMs?: number }).timeMs === 0)?.ts;
  await until("the channel's end", 10_000, () => ended() !== undefined).catch((e) => log(`  ${String(e)}`));
  const ends = ended();
  check(began !== undefined && ends !== undefined && broken(mageA).length === 0 && ends - began > 7000, `${name(mageA)}'s channel ran ${began === undefined || ends === undefined ? "unseen" : `from ${((began - opened) / 1000).toFixed(1)}s to ${((ends - opened) / 1000).toFixed(1)}s`}, broken ${broken(mageA).length} times`);
  check(stealthed(rogueA), `${name(rogueA)} is still in stealth`);
  for (const c of here) {
    check(Math.abs(at(c).z - DECK_HIGH) < 0.4, `${name(c)} is up: ${first.get(c)!.toFixed(2)} to ${show(at(c))}, the largest step ${worst.get(c)!.toFixed(2)}y`);
    check(Math.abs(worst.get(c)!) < 2.5, `${name(c)} rose without a leap`);
    check(far.get(c)! < DECK_YARDS, `${name(c)} never left the deck (${far.get(c)!.toFixed(1)}y from its middle)`);
    const ports = c.events.recent().filter((e) => e.seq > mark.get(c)! && e.opcode.startsWith("MSG_MOVE_TELEPORT") && (e.data as { guid?: string }).guid === guidOf(c)).length;
    check(ports === 0, `${name(c)} was not teleported (${ports})`);
  }
  for (const by of here) for (const who of here) {
    if (by === who) continue;
    const u = seen(by, who);
    if (u && Math.abs((u.z ?? 0) - DECK_HIGH) > 0.6) check(false, `${name(by)} has ${name(who)} at ${u.x?.toFixed(1)}, ${u.y?.toFixed(1)}, ${u.z?.toFixed(2)}`);
  }
  check(true, "everyone's height as the others read it was looked at");
  // Whoever left on the way up stands on its own ground again, aboard nothing.
  const back = healB.state.self.position?.value;
  const hop = await healB.jump();
  const stroll = await healB.moveTo({ x: at(healB).x + 4, y: at(healB).y, z: at(healB).z }, { timeout: 8000 });
  check(back?.map !== RING && (hop as { ok: boolean }).ok && stroll.ok && (stroll as { onTransport?: unknown }).onTransport === undefined,
    `${name(healB)}, who left from ${home.z.toFixed(2)} and up, is on map ${back?.map} at ${show(back)}: jump ${(hop as { status?: string }).status}, walk ${(stroll as { status?: string }).status}, aboard ${JSON.stringify((stroll as { onTransport?: unknown }).onTransport ?? null)}`);
  const jump = await mageA.jump();
  check((jump as { ok: boolean }).ok, `a jump once up: ${JSON.stringify(jump).slice(0, 160)}`);
  await Bun.sleep(1500);
  const other = LIFTS.find((l) => l !== lift)!;
  const walk = verdict(await rogueA.moveTo({ x: other.x, y: other.y, z: 28.28 }, { timeout: 15_000 }));
  check(walk.ok, `a walk over to the other raised deck: ${walk.status} at ${show(at(rogueA))}`);
  const on = verdict(await rogueA.moveTo({ x: 740, y: -284, z: 28.28 }, { timeout: 15_000 }));
  check(on.ok, `and on across the arena: ${on.status} at ${show(at(rogueA))}`);
}

async function sewers(): Promise<void> {
  const [mageA, healA, rogueA, mageB] = clients as [WrathClient, WrathClient, WrathClient, WrathClient];
  const floor = { x: 1291.6, y: 790.6, z: 7.11 };
  await inPhase("in_progress", 90_000);
  const opened = Date.now();
  // The phase turns on the match's clock and the gate on the server's next look at it, so the walk is asked for again until no shut door answers.
  let gate = "";
  for (; Date.now() - opened < 6000; await Bun.sleep(200)) {
    // One still walking after a second has been let through.
    gate = await rogueA.moveTo(floor, { timeout: 1000 }).then((r) => verdict(r).hint ?? "", () => "");
    if (!gate.includes("door")) break;
  }
  log(`  the gate no longer stands in the way ${Date.now() - opened}ms after the phase turned`);
  const since = () => `${((Date.now() - opened) / 1000).toFixed(1)}s`;
  const started = clients.map((c) => at(c));
  const [forced, plain, enemy] = await Promise.all([
    mageA.moveTo(floor, { timeout: 20_000, force: true }).then((r) => ({ v: verdict(r), t: since(), p: at(mageA) })),
    rogueA.moveTo(floor, { timeout: 20_000 }).then((r) => ({ v: verdict(r), t: since(), p: at(rogueA) })),
    healA.moveTo(at(mageB), { timeout: 20_000, force: true }).then((r) => ({ v: verdict(r), t: since(), p: at(healA) })),
  ]);
  for (const [i, c] of clients.entries()) log(`  ${name(c)} began at ${show(started[i])}`);
  log(`  forced to the floor: ${forced.v.status} after ${forced.t} at ${show(forced.p)}; ${forced.v.hint ?? ""}`);
  log(`  unforced to the floor: ${plain.v.status} after ${plain.t} at ${show(plain.p)}, reached ${show(plain.v.reached)}; ${plain.v.hint ?? ""}`);
  log(`  forced to the enemy in the other pipe: ${enemy.v.status} after ${enemy.t}, reached ${show(enemy.v.reached)}; ${enemy.v.hint ?? ""}`);
  check(forced.v.ok || forced.v.status === "knocked_back", "a forced walk leaves the pipe");
  check(plain.v.ok || plain.v.status === "knocked_back", "so does an unforced one: the fall off the lip is harmless");
  check(enemy.v.status === "path_incomplete", "the other pipe is no walk away");
}

try {
  for (const s of await Promise.all(requests.map((r) => stageParty(r, { log })))) if (!s.ok) throw new Error(`staging failed: ${s.reason}`);
  for (const m of all) clients.push(await loginMember(BASE, MODULE_SECRET, m, SMOKE));
  await Bun.sleep(3000);
  for (const c of [clients[0]!, clients[SIZE]!]) {
    const master = c.state.units({ role: "battlemaster" }).find((u) => u.entry === BATTLEMASTER)!.guid;
    const r = await c.joinArena(master, { size: SIZE, group: true });
    if (!r.ok) throw new Error(`queueing: ${JSON.stringify(r)}`);
  }
  await inPhase("invited", 90_000);
  await Promise.all(clients.map((c) => c.acceptArena()));
  await inPhase("preparing", 30_000);
  const map = clients[0]!.state.arena()!.map;
  log(`inside ${map?.name} (map ${map?.id})`);
  if (map?.id === RING) await ring();
  else if (map?.id === SEWERS) await sewers();
  else log("  an arena that starts on the flat: nothing to check here");
  if (problems.length) throw new Error(`${problems.length} wrong: ${problems.join("; ")}`);
  console.log(`PASS: ${SMOKE} on ${map?.name}`);
} catch (e) {
  console.log(`FAIL: ${String(e instanceof Error ? (e.stack ?? e.message) : e)}`);
  process.exitCode = 1;
} finally {
  for (const c of clients) {
    await c.logout().catch(() => {});
    c.close();
  }
  await deleteMembers(BASE, MODULE_SECRET, all, SMOKE, log);
}
