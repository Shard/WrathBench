/**
 * Probe for staging an arena match's two sides: two parties of two at level
 * 80 from the same two loadouts (Human Mage, frost; Dwarf Priest,
 * discipline), each staged by its own `stageParty` call on the
 * `gadgetzan-arena` scenario, PARTY1-2 and PARTY3-4. Then, from what each
 * member's client is sent:
 *
 *   - every member is what the stager says it staged (`assertStagedMember`:
 *     gear, talents, spells, spot, its own side's group and leader);
 *   - each side is a normal party of two, not a raid, which is what an arena
 *     queue and the server's own `.skirmish` command take;
 *   - the sides mirror each other: class, race and max health, member for member;
 *   - each member sees the other side's two, and the arena battlemaster by
 *     his role.
 *
 * It starts no match: the module sends no battleground opcode yet.
 *
 * On demand, never in the suite: it takes the PARTY accounts, as
 * party-staging does, and needs the same staging switch (SOAP, STAGER's
 * password). About five minutes, nearly all of it the server's logout timers.
 *
 *   bun wb smoke arena-staging
 */

import type { WrathClient } from "@wrathbench/sdk";
import { stageParty, type StageRequest } from "../fixtures/stage-party";
import { MODULE_SECRET } from "./lib/auth";
import { moduleBase } from "./lib/module";
import { probeName } from "./lib/name";
import { assertRestedAtLogin, assertStagedMember, deleteMembers, loginMember, membersOf } from "./lib/party";
import { stampedLog } from "./lib/report";

const SMOKE = "arena-staging";
const BASE = moduleBase();
const BATTLEMASTER = 19859;
const started = Date.now();
const log = stampedLog(SMOKE, started, 6);

const side = (name: string, prefix: string, accounts: readonly [string, string]): StageRequest => ({
  party: `smoke-${SMOKE}-${name}`,
  campaign: `smoke-${SMOKE}`,
  version: 1,
  scenario: "gadgetzan-arena",
  level: 80,
  members: [
    { member: "mage", role: "damage", spec: "frost", race: 1, class: 8, character: probeName(`${prefix}ma`), account: accounts[0], runId: `${SMOKE}-${name}-mage` },
    { member: "heal", role: "healer", spec: "discipline", race: 3, class: 5, character: probeName(`${prefix}pr`), account: accounts[1], runId: `${SMOKE}-${name}-heal` },
  ],
});
const requests = [side("one", "Ao", ["PARTY1", "PARTY2"]), side("two", "Bo", ["PARTY3", "PARTY4"])];
const sides = requests.map(membersOf);
const all = sides.flat();

const clients: WrathClient[] = [];
try {
  const staged = await Promise.all(requests.map((r) => stageParty(r, { log })));
  for (const s of staged) {
    if (!s.ok) throw new Error(`staging failed: ${s.reason}`);
    log(s.detail);
  }
  for (const m of all) clients.push(await loginMember(BASE, MODULE_SECRET, m, SMOKE));
  await Bun.sleep(2000);
  for (const [i, m] of all.entries()) await assertRestedAtLogin(clients[i]!, m);
  for (const [i, m] of all.entries()) {
    const c = clients[i]!;
    const own = sides.find((s) => s.includes(m))!;
    const other = sides.find((s) => s !== own)!;
    await assertStagedMember(c, m, own, log);
    if (c.state.group()?.raid !== false) throw new Error(`${m.character}'s side is not a normal party`);
    const players = c.state.units({ type: "player" });
    for (const o of other) if (!players.some((p) => p.name === o.character)) throw new Error(`${m.character} does not see ${o.character} of the other side`);
    const master = c.state.units({ role: "battlemaster" }).find((u) => u.entry === BATTLEMASTER);
    if (!master) throw new Error(`${m.character} sees no battlemaster ${BATTLEMASTER}`);
  }
  const maxHealth = (i: number): number | undefined => clients[i]!.state.self.health?.value.max;
  for (const i of [0, 1]) {
    if (maxHealth(i) === undefined || maxHealth(i) !== maxHealth(i + 2)) throw new Error(`the sides differ: ${all[i]!.character} has ${maxHealth(i)} max health, ${all[i + 2]!.character} ${maxHealth(i + 2)}`);
  }
  log(`the sides mirror each other: ${maxHealth(0)} and ${maxHealth(1)} max health on both`);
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
