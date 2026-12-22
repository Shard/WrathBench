/**
 * What the profession smokes share (gathering, skinning, fishing,
 * enchanting): a throwaway character placed by a fixture, the arc run on the
 * public SDK alone, one PASS or FAIL line, and the character deleted however
 * it ends. Learning is part of each arc, so a persistent character would know
 * the profession already by its second run.
 */

import { connect, type WrathClient } from "@wrathbench/sdk";
import { MODULE_SECRET } from "./auth";
import { applyScenario, deleteFixtureCharacters, type FixtureContext } from "./fixture";
import { moduleBase, moduleHealth } from "./module";
import { probeName } from "./name";
import { fail, stampedLog } from "./report";
import { sdkCreateAndLogout } from "./sdk";
import { smokeSubToken, smokeToken } from "./session";

export interface Arc {
  readonly client: WrathClient;
  readonly character: string;
  readonly log: (msg: string) => void;
  /** One check: its line on success, the smoke's end on failure. */
  readonly check: (ok: boolean, what: string, detail?: unknown) => void;
}

/** Create, place, log in, run `arc`, report, delete. */
export async function professionSmoke(name: string, prefix: string, scenario: string, arc: (a: Arc) => Promise<void>): Promise<void> {
  const started = Date.now();
  const log = stampedLog(name, started);
  const base = moduleBase();
  const account = process.env.MODULE_ACCOUNT ?? "SMOKE2";
  const token = smokeToken(name);
  const character = probeName(prefix);
  const make = { base, account, character, race: 1, class: 1 };
  const ctx: FixtureContext = {
    base,
    account,
    character,
    token,
    log,
    fail,
    createAndLogout: () => sdkCreateAndLogout({ ...make, token: smokeSubToken(token, "create") }),
  };
  let client: WrathClient | undefined;
  try {
    const health = await moduleHealth(base);
    if (!health?.ok) fail(`health not ok: ${JSON.stringify(health)}`);
    await ctx.createAndLogout();
    await applyScenario(ctx, scenario);
    client = await connect({ baseUrl: base, token, secret: MODULE_SECRET });
    await client.createSession({ account, character, race: 1, class: 1 });
    await until(() => client!.state.spells().length > 0 && client!.state.skills().length > 0, 15_000);
    log(`in world as ${character} on ${account}`);
    const check = (ok: boolean, what: string, detail?: unknown): void => {
      if (!ok) fail(`${what}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
      log(`ok ${what}`);
    };
    await arc({ client, character, log, check });
    console.log(`PASS: ${name} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  } catch (e) {
    console.log(`FAIL: ${name}: ${String(e instanceof Error ? (e.stack ?? e.message) : e)}`);
    process.exitCode = 1;
  } finally {
    await client?.logout().catch(() => {});
    client?.close();
    await deleteFixtureCharacters(ctx, [character]);
  }
}

/** Poll until `f` holds or `ms` pass; whether it did. */
export async function until(f: () => boolean, ms: number): Promise<boolean> {
  const by = Date.now() + ms;
  while (Date.now() < by) {
    if (f()) return true;
    await Bun.sleep(50);
  }
  return f();
}

export const carried = (c: WrathClient, itemId: number): number =>
  c.state
    .bag()
    .items.filter((i) => i.itemId === itemId)
    .reduce((n, i) => n + (i.count ?? 1), 0);

/** Walk to a point or a unit, or to the nearest ground when it is off the mesh; anything but an arrival ends the smoke. */
export async function walk(a: Arc, to: { x: number; y: number; z: number }, what: string): Promise<void> {
  const ended = await tryWalk(a, to, what);
  if (ended !== undefined) fail(`the walk to ${what} ended ${ended}`);
}

/** `walk`, for a place there may be no way to: how it ended when it did not arrive. */
export async function tryWalk(a: Arc, to: { x: number; y: number; z: number }, what: string): Promise<string | undefined> {
  let r = await a.client.moveTo({ x: to.x, y: to.y, z: to.z }, { timeout: 90_000 });
  if (!r.ok && r.status === "target_off_mesh" && r.nearest) r = await a.client.moveTo(r.nearest, { timeout: 90_000 });
  if (!r.ok) return JSON.stringify(r);
  a.log(`at ${what}`);
  return undefined;
}

/** An NPC by name, once its name has answered. */
async function present(a: Arc, name: string): Promise<string> {
  await until(() => a.client.state.closest({ name }) !== undefined, 10_000);
  return a.client.state.closest({ name })?.guid ?? fail(`${name} is not in view`);
}

/** Buy an item by id off a vendor in reach and wait for it. */
export async function buy(a: Arc, vendor: string, itemId: number, count = 1): Promise<void> {
  const c = a.client;
  const before = carried(c, itemId);
  const guid = await present(a, vendor);
  await c.vendorList(vendor);
  await until(() => c.state.lastVendorList(guid) !== undefined, 5_000);
  const row = c.state.lastVendorList(guid)?.items.find((i) => i.itemId === itemId) ?? fail(`${vendor} does not stock item ${itemId}`);
  await c.buyItem(guid, itemId, row.slot, count);
  if (!(await until(() => carried(c, itemId) >= before + count, 5_000))) fail(`${vendor} sold no item ${itemId}`);
  a.log(`bought ${count} of item ${itemId}`);
}

/** Learn the first spell a trainer will teach, and what it put in the book. */
export async function learnFrom(a: Arc, trainer: string): Promise<readonly { spellId: number; name: string | undefined }[]> {
  await present(a, trainer);
  const list = await a.client.trainerList(trainer);
  const row = list.spells.find((s) => s.learnable) ?? fail(`${trainer} teaches nothing now: ${JSON.stringify(list)}`);
  a.check(row.name !== undefined, `${trainer}'s row is named (${row.name})`, row);
  const got = await a.client.buySpell(trainer, row.spellId);
  if (!got.ok) fail(`${trainer} refused: ${JSON.stringify(got)}`);
  a.check((got.learned?.length ?? 0) > 0, `learned ${got.learned?.map((s) => `${s.name} (${s.spellId})`).join(", ")}`, got);
  return got.learned ?? [];
}

/** Cast, and the words of the refusal that came back. The hint is the model's own, off the tally a turn renders. */
export async function refusalOf(a: Arc, cast: () => Promise<unknown>, waitMs = 1_500): Promise<string> {
  a.client.drainActionHints();
  await cast();
  const hints: string[] = [];
  await until(() => {
    hints.push(...a.client.drainActionHints().filter((h) => h.action === "castSpell" || h.action === "interact").map((h) => h.hint));
    return hints.length > 0;
  }, waitMs);
  return hints.join(" | ");
}

/** Kill whatever is on us, so nothing breaks a cast. */
export async function clearAttackers(a: Arc): Promise<void> {
  for (let i = 0; i < 5; i++) {
    const on = a.client.state.units({ type: "unit" }).find((u) => u.targetGuid === a.client.state.self.guid && u.inCombat === true && u.dead === false);
    if (on === undefined) return;
    // Nothing is fought from the saddle.
    if (a.client.state.self.mounted?.value === true) await a.client.dismount();
    await a.client.killTarget(on.guid, { timeout: 30_000 });
  }
}
