/**
 * Whether `state.cooldowns()` and the server agree on what can be cast: six
 * characters in the arena loadouts (`infra/fixtures/pvp-loadouts.ts`), two
 * mages, two priests, two rogues, cast spells of their own books as raw
 * `cast_spell`s, the ones the state lists and the ones it does not, and the
 * server's answer is held to what the state said at the moment of sending. The
 * server checks cooldowns before anything else about a cast, so a cast that
 * would fail for want of a target or power still says whether it was ready.
 *
 *   0. a Cold Snap frees a Frost Nova and an Ice Barrier, every rank;
 *   1. in the square: PROBE_MS of such casts;
 *   2. the times: every cooldown the server saves for the character
 *      (`character_spell_cooldown`) against the state's own, to the second
 *      the server keeps; it saves the long ones here, all of them at logout;
 *   3. a replay: a second client that joins the same session late reads the
 *      same cooldowns, and works out the next one alike;
 *   4. into an arena, whose entry resets the cooldowns: both are empty of
 *      everything under ten minutes, then more casts, at enemies, in combat;
 *   5. the times again, all of them, as the logout saves them.
 *
 * A cast sent inside EDGE_MS of the end of a cooldown proves nothing either
 * way, and the core queues one sent up to 400ms early (`SpellQueue.Window`)
 * instead of refusing it, so those are counted apart. QUEUE_OFF=1 says the
 * server runs with `SpellQueue.Enabled = 0` and holds that window to the rule.
 *
 * One difference is the core's own. It times the global cooldown after an
 * instant cast has gone off, so a Power Word: Shield whose talent hastes the
 * priest shortens its own; a client started it before, with the haste it had.
 * The state keeps the client's, and is up to a quarter longer; counted apart.
 *
 * On demand, never in the suite: six stageable accounts and the staging
 * switch, as arena-match. About five minutes.
 *
 *   bun wb smoke cooldowns
 */

import { connect as connectClient, type WrathClient } from "@wrathbench/sdk";
import { connect as connectSql } from "../fixtures/apply";
import { PVP_LOADOUTS, PVP_LOADOUT_IDS } from "../fixtures/pvp-loadouts";
import { soapFromEnv } from "../fixtures/soap";
import { stageParty, type StageRequest } from "../fixtures/stage-party";
import { MODULE_SECRET } from "./lib/auth";
import { moduleBase } from "./lib/module";
import { probeName } from "./lib/name";
import { deleteMembers, loginMember, membersOf } from "./lib/party";
import { stampedLog } from "./lib/report";

const SMOKE = "cooldowns";
const BASE = moduleBase();
const BATTLEMASTER = 19859;
const SIZE = 3;
const EDGE_MS = 60;
const QUEUE_MS = process.env["QUEUE_OFF"] === "1" ? 0 : 400;
/** The most a quarter's haste takes off a global cooldown. */
const HASTED_MS = 375;
const PROBE_MS = Number(process.env["PROBE_MS"] ?? 90_000);
const log = stampedLog(SMOKE, Date.now(), 6);
const NOT_READY = 67;

const accounts = (process.env["MODULE_PARTY_ACCOUNTS"] ?? "PARTY1,PARTY2,PARTY3,PARTY4,PARTY5,PARTY6").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
if (accounts.length !== SIZE * 2) throw new Error(`MODULE_PARTY_ACCOUNTS names ${accounts.length} accounts; this takes ${SIZE * 2}`);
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
const sides = [request("one", "Cd", accounts.slice(0, SIZE)), request("two", "Dd", accounts.slice(SIZE))];
const all = sides.map(membersOf).flat();

/** Casts that take the character away or out of play, and the wand, which goes on firing by itself. */
const LEFT_OUT = /^(Shoot$|Teleport|Portal|Hearthstone|Stuck|Ritual|Vanish|Mind Control|Mind Vision|Levitate|Invisibility)/;

interface Tally { casts: number; refused: number; went: number; edge: number; queued: number; hasted: number; silent: number; wrong: string[] }
const tally = (): Tally => ({ casts: 0, refused: 0, went: 0, edge: 0, queued: 0, hasted: 0, silent: 0, wrong: [] });
type Raw = { action(body: Record<string, unknown>): Promise<unknown> };

async function until<T>(what: string, ms: number, read: () => T | undefined | false): Promise<T> {
  for (const deadline = Date.now() + ms; ; await Bun.sleep(100)) {
    const v = read();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > deadline) throw new Error(`${what}: not observed within ${Math.round(ms / 1000)}s`);
  }
}

/** One raw cast and the server's first word on it, held to what the state said as it was sent. */
async function probe(c: WrathClient, who: string, spellId: number, target: string | undefined, t: Tally): Promise<void> {
  const seen = c.state.lastSeq;
  const now = Date.now();
  const held = c.state.cooldowns(now).find((r) => r.spellId === spellId);
  const left = held === undefined ? 0 : (held.readyAt ?? Number.POSITIVE_INFINITY) - now;
  // Read before the cast, whose own cooldown would answer it afterwards.
  const justEnded = held === undefined && recentlyEnded(c, spellId, now);
  await (c as unknown as Raw).action({ action: "cast_spell", spellId, ...(target === undefined ? {} : { targetGuid: target }) }).catch(() => undefined);
  const me = c.state.self.guid;
  let word: string | undefined;
  for (const deadline = Date.now() + 700; word === undefined && Date.now() < deadline; await Bun.sleep(15)) {
    for (const e of c.events.recent(60)) {
      const d = e.data as { spellId?: number; result?: number; casterGuid?: string };
      if (e.seq <= seen || d?.spellId !== spellId) continue;
      if (e.opcode === "SMSG_CAST_FAILED") { word = d.result === NOT_READY ? "not_ready" : `${(d as { reason?: string }).reason ?? d.result}`; break; }
      if (e.opcode === "SMSG_SPELL_START" && d.casterGuid === me) { word = "went"; break; }
    }
  }
  t.casts++;
  /** What the client had been told of itself in the seconds before, newest last. */
  const before = (): string => c.events.recent(400)
    .filter((e) => /SPELL|COOLDOWN|CAST_FAILED/.test(e.opcode) && now - e.ts < 4000 && ((e.data as { casterGuid?: string; guid?: string }).casterGuid ?? (e.data as { guid?: string }).guid ?? me) === me)
    .map((e) => { const d = e.data as { spellId?: number; result?: number }; return `${e.ts - now}ms ${e.opcode.slice(5)} ${d.spellId ?? ""}${d.result === undefined ? "" : ` r${d.result}`}`; }).join("; ");
  // A cast in progress is refused before the cooldown is looked at.
  if (word === undefined || word === "spell_in_progress") { t.silent++; return; }
  const label = `${who} ${c.state.spell(spellId)?.name} (${spellId})${held?.gcd ? " gcd" : ""}`;
  if (left > EDGE_MS) {
    if (word === "not_ready") t.refused++;
    else if (left <= QUEUE_MS + EDGE_MS) t.queued++;
    else if (held?.gcd === true && left <= HASTED_MS && /^Power Word: Shield/.test(c.state.spell(lastStarted(c, now) ?? 0)?.name ?? "")) t.hasted++;
    else t.wrong.push(`${label}: the state had ${Math.round(left)}ms left, and the server said ${word} [${before()}]`);
  } else if (left > 0 || justEnded) t.edge++;
  else if (word === "not_ready") t.wrong.push(`${label}: the state had it ready, and the server said not_ready [${before()}]`);
  else t.went++;
}

/** The spell of our own that last began before `now`. */
function lastStarted(c: WrathClient, now: number): number | undefined {
  const mine = c.events.recent(400).filter((e) => e.opcode === "SMSG_SPELL_START" && e.ts < now && (e.data as { casterGuid?: string }).casterGuid === c.state.self.guid);
  return (mine.at(-1)?.data as { spellId?: number } | undefined)?.spellId;
}

/** Whether the state let the spell go only just now: the server may be a tick behind. */
function recentlyEnded(c: WrathClient, spellId: number, now: number): boolean {
  return c.state.cooldowns(now - EDGE_MS).some((r) => r.spellId === spellId);
}

const usable = (c: WrathClient) => c.state.spells().filter((s) => s.recipe === undefined && s.name !== undefined && !LEFT_OUT.test(s.name));
const pick = <T>(xs: readonly T[]): T | undefined => xs[Math.floor(Math.random() * xs.length)];

async function probing(c: WrathClient, who: string, ms: number, target: () => string | undefined): Promise<Tally> {
  const t = tally();
  const book = usable(c);
  const ids = new Set(book.map((s) => s.spellId));
  const timed = new Set<number>();
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(40 + Math.random() * 500)) {
    const rows = c.state.cooldowns().filter((r) => ids.has(r.spellId));
    for (const r of rows) if (r.gcd !== true) timed.add(r.spellId);
    const roll = Math.random();
    // A listed spell, one whose cooldown has been seen to run, or any of the book.
    const real = rows.filter((r) => r.gcd !== true);
    const id = roll < 0.25 ? pick(real)?.spellId : roll < 0.45 ? pick(rows)?.spellId : roll < 0.65 ? pick([...timed]) : pick(book)?.spellId;
    if (id !== undefined) await probe(c, who, id, target(), t);
  }
  log(`  ${who}: ${t.casts} casts; listed and refused ${t.refused}, unlisted and not refused ${t.went}, at the edge ${t.edge}, queued ${t.queued}, hasted by the cast itself ${t.hasted}, not judged ${t.silent}, WRONG ${t.wrong.length}; ${timed.size} spells seen on cooldown`);
  for (const w of t.wrong.slice(0, 12)) log(`    ${w}`);
  return t;
}

const problems: string[] = [];
const clients: WrathClient[] = [];
const sql = await connectSql();

/** The server's own table against the state's, after it saves everyone. */
async function savedTimes(cs: readonly { c: WrathClient; name: string }[], atLogout = false): Promise<void> {
  // A save keeps what runs five minutes more, the one at a logout everything.
  const least = atLogout ? 3000 : 305_000;
  if (atLogout) {
    for (const { c } of cs) await c.logout().catch(() => undefined);
    for (const { name } of cs) for (let n = 0; n < 60; n++) {
      const [row] = (await sql`SELECT online FROM characters WHERE name = ${name}`) as { online: number }[];
      if (Number(row?.online) === 0) break;
      await Bun.sleep(1000);
    }
  } else await soapFromEnv().execute("saveall");
  await Bun.sleep(1500);
  for (const { c, name } of cs) {
    const saved = (await sql`SELECT s.spell, s.item, s.time FROM character_spell_cooldown s JOIN characters c ON c.guid = s.guid WHERE c.name = ${name}`) as { spell: number; item: number; time: number }[];
    const now = Date.now();
    const mine = new Map(c.state.cooldowns(now).filter((r) => r.gcd !== true).map((r) => [r.spellId, r]));
    let same = 0;
    let worst = 0;
    for (const s of saved) {
      const left = Number(s.time) * 1000 - now;
      const r = mine.get(Number(s.spell));
      if (left < least) continue;
      if (r === undefined) {
        // The server's table has every spell of a category; the state only what this character has.
        if (c.state.spell(Number(s.spell)) !== undefined || Number(s.item) !== 0 && c.state.bag().items.some((i) => i.itemId === Number(s.item))) problems.push(`${name}: the server holds ${s.spell} (item ${s.item}) for ${Math.round(left / 1000)}s more, the state does not`);
        continue;
      }
      const off = (r.readyAt ?? 0) - Number(s.time) * 1000;
      worst = Math.max(worst, Math.abs(off));
      // The save drops the fraction of the time left and of the clock: up to two seconds early, never late.
      if (off < -100 || off > 2100) problems.push(`${name}: ${c.state.spell(Number(s.spell))?.name ?? s.spell} ends ${off}ms from where the server saved it`);
      else same++;
    }
    const savedIds = new Set(saved.map((s) => Number(s.spell)));
    const extra = [...mine.values()].filter((r) => Number.isFinite(r.readyAt) && (r.readyAt ?? 0) - now > least + 2000 && !savedIds.has(r.spellId));
    for (const r of extra) problems.push(`${name}: the state holds ${c.state.spell(r.spellId)?.name ?? r.spellId} ${Math.round(((r.readyAt ?? 0) - now) / 1000)}s more, the server does not`);
    log(`  ${name}: ${same} cooldowns end where the server saved them (worst ${worst}ms off, saved to the second), ${extra.length} only in the state`);
  }
}

const keyed = (c: WrathClient, now: number) => new Map(c.state.cooldowns(now).filter((r) => r.gcd !== true).map((r) => [r.spellId, r.readyAt] as const));

try {
  for (const s of await Promise.all(sides.map((r) => stageParty(r, { log })))) if (!s.ok) throw new Error(`staging failed: ${s.reason}`);
  for (const m of all) clients.push(await loginMember(BASE, MODULE_SECRET, m, SMOKE));
  await Bun.sleep(3000);
  const f = all.map((m, i) => ({ c: clients[i]!, name: m.character, role: MEMBERS[i % SIZE]! }));
  for (const x of f.slice(0, SIZE)) {
    const speed = x.c.state.self.fields.get("castSpeed")?.value;
    log(`${x.name} the ${x.role}: ${x.c.state.spells().length} spells, cast speed ${speed}`);
    if (speed === undefined) problems.push(`${x.name}: no cast speed served`);
    if (process.env["DUMP"] === "1") await Bun.write(`data/cd-${x.role}.json`, JSON.stringify(x.c.state.spells()));
  }

  log("0. a cooldown that ends the others");
  for (const m of [f[0]!, f[SIZE]!]) {
    const [NOVA, LOWER_NOVA, COLD_SNAP, BARRIER] = [42917, 865, 11958, 43039];
    const left = (id: number) => { const r = m.c.state.cooldowns().find((x) => x.spellId === id && x.gcd !== true); return r === undefined ? 0 : (r.readyAt ?? Infinity) - Date.now(); };
    // A channel, an Ice Block or a fear left over from the casts before: try until each has gone.
    const goes = async (id: number) => { for (let n = 0; n < 12 && left(id) === 0; n++) { await Bun.sleep(1700); await probe(m.c, m.name, id, undefined, tally()); } };
    await goes(NOVA);
    await goes(BARRIER);
    await Bun.sleep(1700);
    const [before, barrier] = [left(NOVA), left(BARRIER)];
    await goes(COLD_SNAP);
    const at = Date.now();
    while (left(BARRIER) > 0 && Date.now() - at < 1000) await Bun.sleep(5);
    log(`  ${m.name}: Ice Barrier had ${Math.round(barrier)}ms left, and ${Math.round(left(BARRIER))}ms ${Date.now() - at}ms after Cold Snap was seen to go`);
    if (left(BARRIER) > 0) problems.push(`${m.name}: Cold Snap did not clear Ice Barrier`);
    await Bun.sleep(1700);
    const after = Math.max(left(NOVA), left(LOWER_NOVA));
    const t = tally();
    await probe(m.c, `${m.name} after Cold Snap`, LOWER_NOVA, undefined, t);
    problems.push(...t.wrong);
    log(`  ${m.name}: Frost Nova had ${Math.round(before)}ms left, ${Math.round(after)}ms after Cold Snap (itself ${Math.round(left(COLD_SNAP) / 1000)}s), and a lower rank cast: ${t.went === 1 ? "not refused" : `not shown (${JSON.stringify(t)})`}`);
    if (t.went !== 1) problems.push(`${m.name}: a lower Frost Nova was not cast after Cold Snap`);
    if (before <= 0 || after > 0) problems.push(`${m.name}: Cold Snap did not clear Frost Nova (${before}, ${after})`);
  }

  log("0b. a stealth's end just behind a refused one, and Preparation");
  const own = (c: WrathClient, id: number) => c.state.cooldowns().find((r) => r.spellId === id && r.gcd !== true);
  const span = (c: WrathClient, id: number) => { const r = own(c, id); return r === undefined ? 0 : (r.readyAt ?? Number.POSITIVE_INFINITY) - Date.now(); };
  await Promise.all([f[2]!, f[SIZE + 2]!].map(async ({ c, name }) => {
    const [STEALTH, SPRINT, LOWER_SPRINT, EVASION, PREPARATION] = [1784, 11305, 8696, 26669, 14185];
    const go = async (id: number) => { await Bun.sleep(1200); const t = tally(); await probe(c, name, id, undefined, t); return t; };
    await go(STEALTH);
    const held = span(c, STEALTH);
    await Promise.all([(c as unknown as Raw).action({ action: "cast_spell", spellId: STEALTH }), c.raw("CMSG_CANCEL_AURA", [{ u32: STEALTH }])]);
    await Bun.sleep(600);
    const after = span(c, STEALTH);
    log(`  ${name}: Stealth had ${held} left while stealthed, ${Math.round(after)}ms once it ended behind a refusal`);
    if (held !== Number.POSITIVE_INFINITY) problems.push(`${name}: Stealth was not held while stealthed (${held})`);
    if (!(after > 0 && after < 11_000)) problems.push(`${name}: Stealth's cooldown did not start as it ended (${after})`);
    problems.push(...(await go(STEALTH)).wrong);
    await Bun.sleep(Math.max(0, Math.min(11_000, span(c, STEALTH))) + 200);
    const free = await go(STEALTH);
    problems.push(...free.wrong);
    if (free.went !== 1) problems.push(`${name}: Stealth did not go once its time was up (${JSON.stringify(free)})`);
    await c.raw("CMSG_CANCEL_AURA", [{ u32: STEALTH }]);

    // Not a Combat rogue's: taught for the test.
    await soapFromEnv().execute(`player learn ${name} ${PREPARATION}`);
    await until(`${name} knows Preparation`, 10_000, () => c.state.spell(PREPARATION) !== undefined);
    await go(SPRINT);
    await go(EVASION);
    const before = [span(c, SPRINT), span(c, EVASION)];
    await go(PREPARATION);
    await until(`${name}'s Preparation`, 5000, () => span(c, PREPARATION) > 0);
    await Bun.sleep(300);
    const freed = [span(c, SPRINT), span(c, LOWER_SPRINT), span(c, EVASION)];
    const again = await go(EVASION);
    problems.push(...again.wrong);
    log(`  ${name}: Sprint and Evasion had ${before.map((ms) => Math.round(ms / 1000)).join(" and ")}s left, ${freed.map((ms) => Math.round(ms / 1000)).join(", ")} (the lower Sprint between them) after Preparation, itself ${Math.round(span(c, PREPARATION) / 1000)}s; Evasion then ${again.went === 1 ? "went again" : JSON.stringify(again)}`);
    if (before.some((ms) => ms <= 0) || freed.some((ms) => ms > 0) || again.went !== 1) problems.push(`${name}: Preparation: ${before} before, ${freed} after, ${JSON.stringify(again)}`);
  }));

  log(`1. ${PROBE_MS / 1000}s of casts in the square`);
  for (const t of await Promise.all(f.map((x) => probing(x.c, `${x.role} ${x.name}`, PROBE_MS, () => undefined)))) problems.push(...t.wrong);
  if (process.env["DUMP"] === "1") {
    const m = f[0]!;
    await Bun.sleep(4000);
    await (m.c as unknown as Raw).action({ action: "cast_spell", spellId: 43024 });
    await Bun.sleep(150);
    await Bun.write("data/cd-gcd.json", JSON.stringify(m.c.state.cooldowns()));
  }

  log("2. the times, against the server's own table");
  await savedTimes(f);

  log("2b. carried items, used and used again");
  await Promise.all(f.slice(0, SIZE).map(async (x) => {
    await until(`${x.name} out of its cast`, 15_000, () => x.c.state.cooldowns().every((r) => r.gcd !== true) && x.c.state.self.casting === undefined);
    const uses = x.c.state.bag().items.filter((i) => (x.c.state.items.get(i.itemId ?? 0)?.value.spells ?? []).some((s) => s.trigger === 0) && !LEFT_OUT.test(i.name ?? ""));
    for (const i of uses) {
      const first = await x.c.useItem(i.bag, i.slot).then((u) => u as { ok: boolean; status?: string; reason?: string }, (e) => ({ ok: false, status: String(e), reason: undefined }));
      await Bun.sleep(1700);
      if (!x.c.state.bag().items.some((b) => b.bag === i.bag && b.slot === i.slot && b.itemId === i.itemId)) { log(`  ${x.name}: ${i.name} used up (${JSON.stringify(first)})`); continue; }
      const row = x.c.state.cooldowns().find((r) => r.itemId === i.itemId);
      const again = await x.c.useItem(i.bag, i.slot).then((u) => u as { ok: boolean; reason?: string; hint?: string }, () => ({ ok: false, reason: undefined, hint: undefined }));
      const agree = (row !== undefined) === (again.reason === "not_ready");
      log(`  ${x.name}: ${i.name}: ${first.ok ? "used" : (first.reason ?? first.status)}; then the state has ${row === undefined ? "nothing" : `${Math.round(((row.readyAt ?? 0) - Date.now()) / 1000)}s left`}, and again: ${again.ok ? "used" : again.reason}`);
      if (!agree && first.ok) problems.push(`${x.name}: ${i.name} is ${row === undefined ? "ready" : "on cooldown"} to the state and ${again.reason ?? "used"} to the server`);
      await Bun.sleep(1700);
    }
  }));

  log("3. a client that joins late");
  const SURE = { mage: [42917, 43012], heal: [10890, 48158], rogue: [26669, 11305] } as const;
  for (const [i, x] of f.slice(0, SIZE).entries()) {
    await probe(x.c, x.name, SURE[x.role][0], undefined, tally());
    await Bun.sleep(1700);
    const late = await connectClient({ baseUrl: BASE, token: x.c.token, secret: MODULE_SECRET, account: all[i]!.account, subscribeEvents: false });
    await late.events.connect({ replay: true });
    // The item templates a program's client keeps in its cache, this bare one asks for.
    for (const id of new Set(x.c.state.bag().items.map((i) => i.itemId))) if (id !== undefined) await late.raw("CMSG_ITEM_QUERY_SINGLE", [{ u32: id }]);
    await Bun.sleep(1500);
    // A potion drunk in a fight that still goes on: the login's list leaves it out, so a client that joins cannot know.
    const heldPotion = (id: number) => x.c.state.cooldowns().some((r) => r.spellId === id && r.itemId !== undefined && r.readyAt === Number.POSITIVE_INFINITY);
    const compare = (when: string) => {
      const now = Date.now();
      const [a, b] = [keyed(x.c, now), keyed(late, now)];
      const off = [...new Set([...a.keys(), ...b.keys()])].filter((id) => !(Math.abs((a.get(id) ?? 0) - (b.get(id) ?? 0)) <= 250 || (a.get(id) === b.get(id))));
      for (const id of off) problems.push(`${x.name}, ${when}: ${x.c.state.spell(id)?.name ?? id} is ${a.get(id)} to one and ${b.get(id)} to the other`);
      log(`  ${x.name}, ${when}: ${a.size} cooldowns, ${off.length} differ`);
    };
    compare("on joining");
    const t = tally();
    await probe(x.c, x.name, SURE[x.role][1], undefined, t);
    for (let n = 0; n < 12; n++) { await probe(x.c, x.name, pick(usable(x.c))!.spellId, undefined, t); await Bun.sleep(400); }
    compare("after a dozen casts");
    late.close();
  }

  for (const t of await Promise.all(f.map((x) => probing(x.c, `${x.role} ${x.name}`, 10_000, () => undefined)))) problems.push(...t.wrong);

  log("4. an arena");
  await Bun.sleep(8000); // whatever is being cast or suffered
  const master = (c: WrathClient) => c.state.units({ role: "battlemaster" }).find((u) => u.entry === BATTLEMASTER)!.guid;
  for (const i of [0, SIZE]) { const r = await clients[i]!.joinArena(master(clients[i]!), { size: SIZE, group: true }); if (!r.ok) throw new Error(`queueing: ${JSON.stringify(r)}`); }
  await until("the invitation", 90_000, () => clients.every((c) => c.state.arena()?.phase === "invited"));
  for (const x of f) await probe(x.c, x.name, SURE[x.role][0], undefined, tally());
  const before = clients.map((c) => keyed(c, Date.now()));
  // A Holy Nova on a passer-by is a fight, and a fight keeps you out: wait it out.
  await Promise.all(clients.map(async (c) => { for (let n = 0; n < 30 && !(await c.acceptArena()).ok; n++) await Bun.sleep(1500); }));
  await until("the arena", 30_000, () => clients.every((c) => c.state.arena()?.phase === "preparing")).catch((e) => { throw new Error(`${String(e)} (${clients.map((c) => c.state.arena()?.phase).join(", ")})`); });
  await Bun.sleep(1500);
  for (const [i, x] of f.entries()) {
    const after = keyed(x.c, Date.now());
    log(`  ${x.name}: ${before[i]!.size} cooldowns before the arena, ${after.size} in it${after.size ? ` (${[...after].map(([id, at]) => `${x.c.state.spell(id)?.name ?? id} ${Math.round(((at ?? 0) - Date.now()) / 1000)}s`).join(", ")})` : ""}`);
  }
  await savedTimes(f);
  log("  casts while preparing");
  for (const t of await Promise.all(f.map((x) => probing(x.c, `${x.role} ${x.name}`, 25_000, () => undefined)))) problems.push(...t.wrong);
  await until("the gates", 90_000, () => clients.every((c) => c.state.arena()?.phase === "in_progress"));
  log("  casts at the enemy");
  for (const x of f) void x.c.moveTo({ x: 0, y: 0, z: 0 }).catch(() => undefined);
  const foe = (c: WrathClient) => c.state.units({ type: "player", alive: true }).filter((u) => u.reaction === "hostile").sort((a, b) => (a.distance ?? 99) - (b.distance ?? 99))[0];
  const chase = setInterval(() => { for (const c of clients) { const u = foe(c); if (u && (u.distance ?? 0) > 4) void c.moveTo(u.guid, { timeout: 1500 }).catch(() => undefined); } }, 1600);
  log("  a pet's own: the priests' Shadowfiends and their Shadowcrawl");
  await Promise.all([f[1]!, f[SIZE + 1]!].map(async ({ c, name }) => {
    const [FIEND, CRAWL] = [34433, 63619];
    const span = () => { const r = c.state.pet()?.cooldowns.find((x) => x.spellId === CRAWL); return r === undefined ? 0 : (r.readyAt ?? Number.POSITIVE_INFINITY) - Date.now(); };
    for (let n = 0; n < 30 && c.state.pet() === undefined; n++) { const u = foe(c); if (u) await probe(c, name, FIEND, u.guid, tally()); await Bun.sleep(1000); }
    const pet = c.state.pet()?.guid;
    if (pet === undefined) { log(`  ${name}: no Shadowfiend`); return; }
    const said: string[] = [];
    let wentAt = 0;
    for (const end = Date.now() + 14_000; Date.now() < end && c.state.pet() !== undefined; await Bun.sleep(900)) {
      const u = foe(c);
      if (!u) continue;
      const left = span();
      const seen = c.state.lastSeq;
      const sent = await c.petCast(CRAWL, u.guid);
      let word = sent.ok ? "silence" : (sent as { status: string }).status;
      for (const end = Date.now() + 500; word === "silence" && Date.now() < end; await Bun.sleep(20)) for (const e of c.events.recent(100)) {
        const d = e.data as { spellId?: number; result?: number; casterGuid?: string };
        if (e.seq <= seen || d?.spellId !== CRAWL) continue;
        if (e.opcode === "SMSG_PET_CAST_FAILED") word = d.result === NOT_READY ? "not_ready" : `refused ${d.result}`;
        if (e.opcode === "SMSG_SPELL_GO" && d.casterGuid === pet) { word = "went"; wentAt = Date.now(); }
      }
      said.push(`${Math.round(left)}ms left: ${word}`);
      if ((left > EDGE_MS && word === "went") || (left === 0 && word === "not_ready")) problems.push(`${name}'s Shadowfiend: the state had ${Math.round(left)}ms left, and the server said ${word}`);
      if (word === "went" && span() <= 0) problems.push(`${name}'s Shadowfiend: Shadowcrawl went and the state lists no cooldown`);
    }
    log(`  ${name}'s Shadowfiend: ${said.join("; ") || "no enemy in sight"}${wentAt === 0 ? " (never seen to go)" : ""}`);
  }));
  for (const t of await Promise.all(f.map((x) => probing(x.c, `${x.role} ${x.name}`, 60_000, () => (Math.random() < 0.7 ? foe(x.c)?.guid : undefined))))) problems.push(...t.wrong);
  clearInterval(chase);
  log("5. what the logout saves");
  await savedTimes(f, true);
} catch (e) {
  problems.push(e instanceof Error ? (e.stack ?? e.message) : String(e));
} finally {
  for (const c of clients) { await c.logout().catch(() => undefined); c.close(); }
  await sql.close();
  if (process.env["KEEP"] !== "1") await deleteMembers(BASE, MODULE_SECRET, all, SMOKE, log).catch((e) => log(String(e)));
}
for (const p of problems) log(`PROBLEM ${p}`);
log(problems.length === 0 ? "ok: the state and the server agree" : `${problems.length} problems`);
process.exit(problems.length === 0 ? 0 : 1);
