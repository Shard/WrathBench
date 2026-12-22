/**
 * Probe for a whole arena skirmish through the SDK, 3v3 between two sides of
 * one faction staged alike: a frost mage, a discipline priest and a rogue in
 * the arena loadouts (`infra/fixtures/pvp-loadouts.ts`), each side its own
 * `stageParty` call on the `gadgetzan-arena` scenario. In order:
 *
 *   - staging: every member is what the stager says (`assertStagedMember`),
 *     each side is a normal party, the sides mirror each other, across the
 *     square nobody reads as an enemy, and a mage that blinks is seen where it
 *     landed;
 *   - declining: both sides queue as groups, one member of the second side
 *     turns the invitation down, and that whole side is out of the queue;
 *   - queueing alone: all six queue one by one and fill a match between them;
 *     when the gates open one side walks out, and the other wins it;
 *   - a fight: both sides queue as groups, accept, wait out the preparation
 *     and fight until one side is dead. Enemies read hostile
 *     and teammates do not, a released enemy does not read alive, every
 *     client reads the same winner and the same scoreboard, whose kills and
 *     damage are the fight's; the server has the characters until they leave
 *     (`no_control`), and then they stand at the battlemaster again and can
 *     walk;
 *   - the rogue's stealth: how long an enemy is out of the other side's
 *     sight, printed, not judged.
 *
 * The fighting is a few lines a class, enough to end a match and to put
 * numbers on the scoreboard; it is nobody's idea of good play. The
 * length it prints is for that play.
 *
 * On demand, never in the suite: it takes six stageable accounts, which the
 * suite's fleet gate holds, and the same staging switch as party-staging
 * (SOAP, STAGER's password). MODULE_PARTY_ACCOUNTS names six others. About
 * ten minutes: the logout timers, and a minute's preparation a match.
 *
 *   bun wb smoke arena-match
 */

import type { ArenaState, WrathClient } from "@wrathbench/sdk";
import { PVP_LOADOUTS, PVP_LOADOUT_IDS } from "../fixtures/pvp-loadouts";
import { stageParty, type StageRequest } from "../fixtures/stage-party";
import { MODULE_SECRET } from "./lib/auth";
import { moduleBase } from "./lib/module";
import { probeName } from "./lib/name";
import { assertRestedAtLogin, assertStagedMember, deleteMembers, loginMember, membersOf } from "./lib/party";
import { stampedLog } from "./lib/report";

const SMOKE = "arena-match";
const BASE = moduleBase();
const BATTLEMASTER = 19859;
const SIZE = 3;
/** Past this the second side's priest stops healing, so a match of two careful sides still ends. */
const HEAL_FOR_MS = 240_000;
const FIGHT_CAP_MS = 480_000;
const started = Date.now();
const log = stampedLog(SMOKE, started, 6);
const fail = (why: string): never => {
  throw new Error(why);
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
const requests = [request("one", "Ao", accounts.slice(0, SIZE)), request("two", "Bo", accounts.slice(SIZE))];
const sides = requests.map(membersOf);
const all = sides.flat();

type Fighter = { c: WrathClient; name: string; role: (typeof MEMBERS)[number]; guid: string; home: 0 | 1 };
const clients: WrathClient[] = [];
let fighters: Fighter[] = [];

async function until<T>(what: string, ms: number, read: () => T | undefined | false): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = read();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > deadline) return fail(`${what}: not observed within ${Math.round(ms / 1000)}s`);
    await Bun.sleep(200);
  }
}
const arena = (f: Fighter): ArenaState => f.c.state.arena() ?? fail(`${f.name} reads no arena state`);
const phase = (f: Fighter): ArenaState["phase"] => f.c.state.arena()?.phase ?? "none";
const inPhase = (fs: readonly Fighter[], want: ArenaState["phase"], ms: number) => until(`${fs.map((f) => f.name).join(", ")} ${want}`, ms, () => fs.every((f) => phase(f) === want));
const players = (f: Fighter) => f.c.state.units({ type: "player" });
const master = (f: Fighter) => f.c.state.units({ role: "battlemaster" }).find((u) => u.entry === BATTLEMASTER) ?? fail(`${f.name} sees no battlemaster ${BATTLEMASTER}`);
const ok = async <T extends { ok: boolean }>(what: string, p: Promise<T>): Promise<T> => {
  const r = await p;
  if (!r.ok) fail(`${what}: ${JSON.stringify(r)}`);
  return r;
};
const health = (f: Fighter) => f.c.state.self.health?.value;
const dead = (f: Fighter) => (health(f)?.current ?? 1) === 0 || f.c.state.self.ghost?.value === true;

/** Everyone enters, on a side each; returns the two sides as the server drew them. */
async function enter(): Promise<[Fighter[], Fighter[]]> {
  await inPhase(fighters, "invited", 90_000);
  const left = arena(fighters[0]!).inviteSecondsLeft;
  if (left === undefined || left <= 0 || left > 120) fail(`an invitation with ${left} seconds left`);
  await Promise.all(fighters.map((f) => ok(`${f.name} accepts`, f.c.acceptArena())));
  await inPhase(fighters, "preparing", 20_000);
  const a = arena(fighters[0]!);
  if (a.size !== SIZE || a.rated !== false || a.map?.id === undefined || a.startsInSeconds === undefined) fail(`inside, state.arena() is ${JSON.stringify(a)}`);
  const gold = fighters.filter((f) => arena(f).side === "gold");
  const green = fighters.filter((f) => arena(f).side === "green");
  if (gold.length !== SIZE || green.length !== SIZE) fail(`the sides are ${gold.length} gold and ${green.length} green`);
  log(`inside ${a.map!.name} (map ${a.map!.id}); gold ${gold.map((f) => f.name).join(", ")}; green ${green.map((f) => f.name).join(", ")}; gates in ${a.startsInSeconds}s`);
  return [gold, green];
}

/** Wait for the gates, and hold the SDK's countdown to the moment they opened. */
async function gates(): Promise<void> {
  const f = fighters[0]!;
  const since = Date.now();
  const due = since + arena(f).startsInSeconds! * 1000;
  await inPhase(fighters, "in_progress", 90_000);
  const begun = await until("the server's word that the match has begun", 10_000, () => f.c.state.chat.find((m) => m.ts > since && /has begun/i.test(m.message ?? "")));
  log(`the gates opened ${((begun.ts - due) / 1000).toFixed(1)}s from where startsInSeconds had them`);
}

/** What everyone still inside reads once it is over: one winner, one scoreboard. */
function result(inside: readonly Fighter[]) {
  const views = inside.map((f) => arena(f).result ?? fail(`${f.name} reads no result`));
  const board = (v: (typeof views)[number]) => JSON.stringify([v.winner, v.scoreboard.map((s) => [s.guid, s.name, s.side, s.killingBlows, s.damage, s.healing])]);
  for (const [i, v] of views.entries()) {
    const f = inside[i]!;
    if (board(v) !== board(views[0]!)) fail(`${f.name} reads ${board(v)}, ${inside[0]!.name} ${board(views[0]!)}`);
    if (v.won !== (v.winner === arena(f).side)) fail(`${f.name} is ${arena(f).side}, the winner ${v.winner}, and won is ${v.won}`);
    if (v.scoreboard.filter((s) => s.you).map((s) => s.name).join() !== f.name) fail(`${f.name} is not "you" on its own scoreboard`);
  }
  const r = views[0]!;
  log(`winner ${r.winner}`);
  for (const s of r.scoreboard) log(`  ${s.side} ${s.name}: ${s.killingBlows} killing blows, ${s.damage} damage, ${s.healing} healing`);
  return r;
}

async function backHome(fs: readonly Fighter[]): Promise<void> {
  await inPhase(fs, "none", 30_000);
  await Bun.sleep(2000);
  for (const f of fs) {
    const at = master(f);
    if ((at.distance ?? 999) > 15) fail(`${f.name} is ${at.distance}y from the battlemaster after the match`);
  }
}

/** Nobody in the square is anyone's enemy: the free-for-all bit is an arena's, not theirs. */
function peace(when: string): void {
  for (const f of fighters) for (const u of players(f)) {
    if (!all.some((m) => m.character === u.name)) continue;
    if (u.reaction === "hostile") fail(`${when}, ${f.name} reads ${u.name} as ${u.reaction}`);
  }
}

// ---- the fight: a few lines a class

const SPELL = { frostbolt: 42842, iceBarrier: 43039, blink: 1953, shield: 48066, flashHeal: 48071, stealth: 1784, sinister: 48638, eviscerate: 48668 } as const;
const SPELLS_OF = { mage: [SPELL.frostbolt, SPELL.iceBarrier, SPELL.blink], heal: [SPELL.shield, SPELL.flashHeal], rogue: [SPELL.stealth, SPELL.sinister, SPELL.eviscerate] } as const;
const quiet = <T>(p: Promise<T>): Promise<T | undefined> => p.catch(() => undefined);

/** A rogue's opening: stealth, then a walk up to the other side's mage unseen, ten seconds at most. */
async function openInStealth(f: Fighter, mates: readonly Fighter[], over: () => boolean): Promise<void> {
  const mark = fighters.find((o) => !mates.includes(o) && o.role === "mage")!;
  await quiet(f.c.castSpell(SPELL.stealth));
  for (const until = Date.now() + 10_000; Date.now() < until && !over(); await Bun.sleep(100)) {
    const u = players(f).find((p) => p.guid === mark.guid);
    if (u && (u.distance ?? 99) <= 4) return;
    await quiet(f.c.moveTo(mark.guid, { timeout: 2000 }));
  }
}

/** What a mage gets for casting at the other side's rogue once it is out of sight: the answer and what the server says after it. */
async function castAtUnseen(f: Fighter, rogue: Fighter): Promise<string> {
  const gone = await until("the rogue out of sight", 4000, () => !players(f).some((u) => u.guid === rogue.guid)).catch(() => false);
  if (gone === false) return "the rogue never left its sight";
  f.c.drainActionHints();
  const said = await f.c.castSpell(SPELL.frostbolt, rogue.guid).then((r) => JSON.stringify(r), (e) => String(e));
  await Bun.sleep(700);
  return `castSpell answered ${said}; then ${f.c.drainActionHints().map((h) => `"${h.hint}"`).join(", ") || "nothing"}`;
}

async function play(f: Fighter, mates: readonly Fighter[], over: () => boolean, heals: () => boolean): Promise<void> {
  let strikes = 0;
  let shieldAt = 0;
  if (f.role === "rogue") await openInStealth(f, mates, over);
  if (f.role === "mage") {
    const rogue = fighters.find((o) => !mates.includes(o) && o.role === "rogue")!;
    log(`  ${f.name} at the stealthed ${rogue.name}: ${await castAtUnseen(f, rogue)}`);
    await quiet(f.c.castSpell(SPELL.iceBarrier));
  }
  while (!over()) {
    if (dead(f)) {
      if (f.c.state.self.ghost?.value !== true) await quiet(f.c.repop());
      await Bun.sleep(1000);
      continue;
    }
    if (f.role === "heal") {
      const hurt = mates.filter((m) => !dead(m)).map((m) => ({ m, pct: (health(m)?.current ?? 1) / (health(m)?.max ?? 1) })).sort((a, b) => a.pct - b.pct)[0];
      if (!hurt || !heals()) { await Bun.sleep(500); continue; }
      const seen = players(f).find((u) => u.guid === hurt.m.guid);
      if (hurt.m !== f && (seen?.distance ?? 99) > 30) { await quiet(f.c.moveTo(hurt.m.guid, { timeout: 2500 })); continue; }
      if (hurt.pct > 0.9) { await Bun.sleep(400); continue; }
      if (Date.now() - shieldAt > 16_000) { shieldAt = Date.now(); await quiet(f.c.castSpell(SPELL.shield, hurt.m.guid)); }
      else await quiet(f.c.castSpell(SPELL.flashHeal, hurt.m.guid));
      await Bun.sleep(1600);
      continue;
    }
    const foes = f.c.state.units({ type: "player", alive: true }).filter((u) => u.reaction === "hostile");
    const foe = foes.sort((a, b) => (a.health ?? 0) - (b.health ?? 0))[0];
    if (!foe) {
      // Nobody in sight: walk to where the other side stood.
      const other = fighters.find((o) => !mates.includes(o) && !dead(o))?.c.state.self.position?.value;
      if (other) await quiet(f.c.moveTo({ x: other.x, y: other.y, z: other.z }, { timeout: 2500 }));
      else await Bun.sleep(300);
      continue;
    }
    if ((foe.distance ?? 99) > (f.role === "mage" ? 30 : 4)) { await quiet(f.c.moveTo(foe.guid, { timeout: 2000 })); continue; }
    await quiet(f.c.face(foe as { x: number; y: number }));
    if (f.role === "mage") { await quiet(f.c.castSpell(SPELL.frostbolt, foe.guid)); await Bun.sleep(2300); continue; }
    if (strikes === 0) await quiet(f.c.attackStart(foe.guid));
    await quiet(f.c.castSpell(++strikes % 5 === 0 ? SPELL.eviscerate : SPELL.sinister, foe.guid));
    await Bun.sleep(1200);
  }
}

try {
  for (const s of await Promise.all(requests.map((r) => stageParty(r, { log })))) {
    if (!s.ok) throw new Error(`staging failed: ${s.reason}`);
    log(s.detail);
  }
  for (const m of all) clients.push(await loginMember(BASE, MODULE_SECRET, m, SMOKE));
  await Bun.sleep(2000);
  for (const [i, m] of all.entries()) await assertRestedAtLogin(clients[i]!, m);
  fighters = all.map((m, i) => ({ c: clients[i]!, name: m.character, role: MEMBERS[i % SIZE]!, guid: clients[i]!.state.self.guid!, home: i < SIZE ? 0 : 1 }));
  for (const [i, m] of all.entries()) {
    const c = clients[i]!;
    await assertStagedMember(c, m, sides[i < SIZE ? 0 : 1]!, log);
    if (c.state.group()?.raid !== false) throw new Error(`${m.character}'s side is not a normal party`);
    for (const o of all) if (o !== m && !players(fighters[i]!).some((p) => p.name === o.character)) throw new Error(`${m.character} does not see ${o.character}`);
    master(fighters[i]!);
    for (const id of SPELLS_OF[fighters[i]!.role]) if (!c.state.spell(id)) throw new Error(`${m.character} does not know spell ${id}, which the fight casts`);
  }
  for (const i of [0, 1, 2]) {
    const [one, two] = [health(fighters[i]!)?.max, health(fighters[i + SIZE]!)?.max];
    if (one === undefined || one !== two) throw new Error(`the sides differ: ${all[i]!.character} has ${one} max health, ${all[i + SIZE]!.character} ${two}`);
  }
  peace("at the battlemaster");
  // A blink is a teleport within the map: the others must have the mage where it landed before it takes a step.
  const from = fighters[0]!.c.state.self.position!.value;
  await fighters[0]!.c.castSpell(SPELL.blink);
  await until(`${fighters[0]!.name}'s blink`, 5000, () => Math.hypot(fighters[0]!.c.state.self.position!.value.x - from.x, fighters[0]!.c.state.self.position!.value.y - from.y) > 5);
  await Bun.sleep(500);
  const landed = fighters[0]!.c.state.self.position!.value;
  for (const f of fighters.slice(1)) {
    const u = players(f).find((p) => p.guid === fighters[0]!.guid);
    if (!u || Math.hypot((u.x ?? 0) - landed.x, (u.y ?? 0) - landed.y) > 1) fail(`${f.name} has ${fighters[0]!.name} at ${u?.x}, ${u?.y} after its blink to ${landed.x}, ${landed.y}`);
  }
  if (fighters[0]!.c.events.recent().some((e) => e.opcode === "MSG_MOVE_TELEPORT" && (e.data as { guid: string }).guid === fighters[0]!.guid)) fail(`${fighters[0]!.name} was sent the onlookers' word on its own blink`);
  await ok(`${fighters[0]!.name} walks back`, fighters[0]!.c.moveTo({ x: from.x, y: from.y, z: from.z }, { timeout: 15_000 }));
  log(`the sides mirror each other: ${[0, 1, 2].map((i) => `${MEMBERS[i]} ${health(fighters[i]!)?.max}`).join(", ")} max health`);
  const [one, two] = [fighters.slice(0, SIZE), fighters.slice(SIZE)];
  const leaders = [one[0]!, two[0]!];
  const queue = () => Promise.all(leaders.map((f) => ok(`${f.name} queues its party`, f.c.joinArena(master(f).guid, { size: SIZE, group: true }))));

  log("1. declining");
  const notLeader = await one[1]!.c.joinArena(master(one[1]!).guid, { size: SIZE, group: true });
  if (notLeader.ok || notLeader.status !== "not_leader") fail(`a member who does not lead queued the party: ${JSON.stringify(notLeader)}`);
  const early = await one[1]!.c.acceptArena();
  if (early.ok || early.status !== "not_invited") fail(`accepted with no invitation: ${JSON.stringify(early)}`);
  await queue();
  await inPhase(fighters, "invited", 90_000);
  const declined = await ok(`${two[2]!.name} declines`, two[2]!.c.leaveArena());
  if (declined.status !== "left_queue") fail(`declining answered ${declined.status}`);
  await inPhase(two, "none", 10_000);
  log(`${two[2]!.name} declined; its side is out of the queue; the other side reads ${one.map(phase).join(", ")}`);
  if (phase(one[0]!) !== "none") await ok(`${one[0]!.name} leaves the queue`, one[0]!.c.leaveArena());
  await inPhase(one, "none", 10_000);

  log("2. queueing alone, and a side that leaves");
  await Bun.sleep(2000);
  for (const f of fighters) await ok(`${f.name} queues alone`, f.c.joinArena(master(f).guid, { size: SIZE }));
  const [stay, go] = await enter();
  await gates();
  for (const f of go) {
    const r = await ok(`${f.name} leaves the match`, f.c.leaveArena());
    if (r.status !== "left_match") fail(`leaving the match answered ${r.status}`);
  }
  await inPhase(stay, "ended", 30_000);
  const walkover = result(stay);
  if (walkover.winner !== "gold") fail(`green walked out and the winner is ${walkover.winner}`);
  if (go.some((f) => walkover.scoreboard.some((s) => s.name === f.name))) log("  the players who left are still on the scoreboard");
  await Promise.all(stay.map((f) => ok(`${f.name} leaves`, f.c.leaveArena())));
  await backHome(fighters);

  log("3. a fight");
  await queue();
  const drawn = await enter();
  const sideOf = (f: Fighter) => drawn.find((s) => s.includes(f))!;
  if (sideOf(one[0]!).some((f) => f.home !== one[0]!.home)) fail("a side that queued together was split");
  await gates();
  const opened = Date.now();
  const deaths = new Map<Fighter, number>();
  // An enemy's rogue: when each side first and last had it in sight.
  const rogues = fighters.filter((f) => f.role === "rogue").map((r) => ({ r, watcher: fighters.find((f) => f.role === "mage" && sideOf(f) !== sideOf(r))!, trace: "" }));
  const hostileSeen = new Set<string>();
  const ghosts = new Set<string>();
  let badTeam: string | undefined;
  let badGhost: string | undefined;
  const watch = setInterval(() => {
    for (const f of fighters) {
      if (dead(f) && !deaths.has(f)) { deaths.set(f, Date.now()); log(`  ${f.name} died ${((Date.now() - opened) / 1000).toFixed(0)}s in`); }
      if (phase(f) !== "in_progress") continue;
      for (const u of players(f)) {
        const who = fighters.find((o) => o.guid === u.guid);
        if (!who || who === f) continue;
        if (sideOf(who) === sideOf(f)) { if (u.reaction === "hostile") badTeam ??= `${f.name} reads its teammate ${who.name} as ${u.reaction}`; }
        else if (u.reaction === "hostile") hostileSeen.add(`${f.name}>${who.name}`);
        if (who.c.state.self.ghost?.value === true) { ghosts.add(who.name); if (u.dead !== true && Date.now() - (deaths.get(who) ?? Date.now()) > 5000) badGhost ??= `${f.name} reads the released ${who.name} as alive, health ${u.health}`; }
      }
    }
    for (const w of rogues) w.trace += dead(w.r) ? "x" : players(w.watcher).some((u) => u.guid === w.r.guid) ? "S" : ".";
  }, 1000);
  const over = () => fighters.some((f) => phase(f) !== "in_progress") || Date.now() - opened > FIGHT_CAP_MS;
  try {
    await Promise.all(fighters.map((f) => play(f, sideOf(f), over, () => f.home === 0 || Date.now() - opened < HEAL_FOR_MS)));
  } finally {
    clearInterval(watch);
  }
  const length = (Date.now() - opened) / 1000;
  await inPhase(fighters, "ended", 30_000);
  const first = Math.min(...deaths.values());
  log(`the fight: ${length.toFixed(0)}s from the gates to the end, first death at ${((first - opened) / 1000).toFixed(0)}s, ${deaths.size} deaths seen before the last`);
  for (const w of rogues) log(`  ${w.r.name} (rogue) as ${w.watcher.name} saw it, a second a mark (S in sight, . not, x dead): ${w.trace}`);
  if (badTeam) fail(badTeam);
  if (badGhost) fail(badGhost);
  if (hostileSeen.size < SIZE) fail(`enemies read hostile only for ${[...hostileSeen].join(", ") || "nobody"}`);
  log(`enemies read hostile (${hostileSeen.size} pairs), teammates never; released and read dead: ${[...ghosts].join(", ") || "nobody released in sight"}`);

  const r = result(fighters);
  const loser = drawn.find((s) => arena(s[0]!).side !== r.winner)!;
  // The last death ends the match, and the server revives everyone as it does, so that one is on the scoreboard alone.
  const fell = loser.filter((f) => deaths.has(f)).length;
  const kills = r.scoreboard.filter((s) => s.side === r.winner).reduce((n, s) => n + s.killingBlows, 0);
  if (r.winner === undefined || fell < SIZE - 1) fail(`the winner is ${r.winner} and the dead are ${[...deaths.keys()].map((f) => f.name).join(", ")}`);
  if (r.scoreboard.length !== SIZE * 2 || kills !== SIZE) fail(`the scoreboard has ${r.scoreboard.length} players and ${kills} killing blows on the winning side for ${SIZE} dead`);
  if (r.scoreboard.reduce((n, s) => n + s.damage, 0) === 0 || r.scoreboard.reduce((n, s) => n + s.healing, 0) === 0) fail("the scoreboard shows no damage or no healing");

  const walker = fighters.find((f) => arena(f).side === r.winner && !dead(f)) ?? fail("no winner is alive");
  const at = walker.c.state.self.position!.value;
  const moved = await walker.c.moveTo({ x: at.x + 4, y: at.y, z: at.z }, { timeout: 6000 });
  if (moved.ok || (moved as { status: string }).status !== "no_control") fail(`a move after the end answered ${JSON.stringify(moved)}`);
  log(`after the end a move is refused: ${(moved as { status: string }).status}`);

  await Promise.all(fighters.map((f) => ok(`${f.name} leaves`, f.c.leaveArena())));
  await backHome(fighters);
  peace("back at the battlemaster");
  const home = walker.c.state.self.position!.value;
  const step = await walker.c.moveTo({ x: home.x + 2, y: home.y, z: home.z }, { timeout: 10_000 });
  if (!step.ok) fail(`${walker.name} cannot walk back at the battlemaster: ${JSON.stringify(step)}`);
  if (arena(walker).result?.winner !== r.winner) fail("the result is gone after leaving");
  log("everyone is back at the battlemaster and walks; the result still reads");
  console.log(`PASS: ${SMOKE} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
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
