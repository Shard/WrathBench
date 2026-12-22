/**
 * Mining, herbalism and smelting through the public SDK, in Dun Morogh.
 *
 * Arc: buy a pick; gather a herb; mine a vein; mine it again once it is gone;
 * smelt away from a forge and at one. Every refusal is read as the model reads
 * it, off the hint tally. The two skills are staged: the skinning and fishing
 * smokes learn theirs from trainers and watch them rise.
 *
 * Every low herb and vein spawns from a pool, so a run can find none at the
 * spots it looks. That failure ("at any of its spots") is the world's, and why
 * this is run by name, never in the suite.
 *
 *   bun wb smoke gathering
 */

import { buy, carried, clearAttackers, professionSmoke, refusalOf, until, walk, type Arc } from "./lib/profession";
import { fail } from "./lib/report";

const PICK = 2901;
const ORE = 2770;
const BAR = 2840;
const MINING = 2575;
const SMELT_COPPER = 2657;
const FORGE = { x: -5577.5, y: -433.5, z: 397.5 };

type Spot = { x: number; y: number; z: number };

/**
 * Where the zone's node pools spawn, in the order to look: a node taken lately
 * stands empty until its pool fills another. The herbs' first spot overlooks
 * the thickest patch.
 */
const HERB_SPOTS: readonly Spot[] = [
  { x: -5731, y: -400, z: 366 },
  { x: -5701, y: -345, z: 366 },
  { x: -5519, y: -434, z: 406 },
  { x: -5413, y: -400, z: 399 },
  { x: -5519, y: -560, z: 402 },
];
const VEIN_SPOTS: readonly Spot[] = [
  { x: -5648, y: -383, z: 371 },
  { x: -5553, y: -290, z: 364 },
  { x: -5518.4, y: -362.1, z: 364.2 },
  { x: -5463, y: -326, z: 362 },
];

/** Walk to a spot, by way of the forge in the middle when it is past one awaited move. */
async function walkTo(a: Arc, spot: Spot, what: string): Promise<void> {
  const me = a.client.state.self?.position?.value ?? fail("no position");
  if (Math.hypot(spot.x - me.x, spot.y - me.y) > 190) await walk(a, FORGE, "the forge, on the way");
  await walk(a, spot, what);
}

/** Walk to the first node of `name` the spots show and empty it, retrying the roll a low skill may fail. */
async function gather(a: Arc, name: RegExp, spots: readonly Spot[]): Promise<{ guid: string; items: readonly { itemId: number }[] }> {
  const c = a.client;
  let node = c.state.closest({ name });
  for (const spot of spots) {
    if (node !== undefined) break;
    await walkTo(a, spot, `(${spot.x}, ${spot.y}), looking for ${name}`);
    await until(() => c.state.closest({ name }) !== undefined, 1_500);
    node = c.state.closest({ name });
  }
  if (node === undefined) return fail(`no ${name} at any of its spots`);
  a.check(node.requiresSkill !== undefined, `${node.name} says what it takes (${node.requiresSkill?.name})`, node);
  for (let i = 0; i < 6; i++) {
    // Whatever is fought off first may have drawn us away from the node.
    await clearAttackers(a);
    await walk(a, node as { x: number; y: number; z: number }, node.name ?? "the node");
    const loot = await c.lootCorpse(node.guid);
    if (loot.ok) return { guid: node.guid, items: loot.items };
    a.log(`  ${JSON.stringify(loot)}`);
    if (loot.status !== "not_opened") fail(`${node.name}: ${JSON.stringify(loot)}`);
  }
  return fail(`${node.name} did not open in six casts`);
}

await professionSmoke("gathering", "Gt", "kharanos-forge", async (a) => {
  const c = a.client;
  const row = c.state.spell(SMELT_COPPER)?.recipe;
  await until(() => c.state.spell(SMELT_COPPER)?.recipe?.reagents?.[0]?.name !== undefined, 3_000);
  a.check(row?.near === "forge" && row.reagents?.[0]?.itemId === ORE && row.creates?.itemId === BAR, "Smelt Copper reads as a recipe", row);

  await buy(a, "Thrawn Boltar", PICK);

  const herb = await gather(a, /^(Peacebloom|Silverleaf)$/, HERB_SPOTS);
  a.check(herb.items.length > 0, "a herb gave its flower", herb.items);

  const vein = await gather(a, /^Copper Vein$/, VEIN_SPOTS);
  a.check(vein.items.some((i) => i.itemId === ORE), "the vein gave ore", vein.items);
  // A vein gives several digs or one; mine until it leaves view.
  for (let i = 0; i < 5 && c.state.nearby.has(vein.guid); i++) await c.lootCorpse(vein.guid);
  await until(() => !c.state.nearby.has(vein.guid), 3_000);
  const gone = await refusalOf(a, () => c.castSpell(MINING, vein.guid), 6_000);
  a.check(/no longer there/.test(gone), `a vein already taken: ${gone}`);

  const far = await refusalOf(a, () => c.castSpell(SMELT_COPPER));
  a.check(/forge/.test(far), `smelting far from a forge: ${far}`);

  await walk(a, FORGE, "the Kharanos forge");
  const ore = carried(c, ORE);
  await c.castSpell(SMELT_COPPER);
  a.check(await until(() => carried(c, BAR) >= 1 && carried(c, ORE) === ore - 1, 6_000), "one ore became one bar", { ore: carried(c, ORE), bars: carried(c, BAR) });

  const pick = c.state.bag().items.find((i) => i.itemId === PICK) ?? fail("the pick is gone");
  await c.destroyItem(pick.bag, pick.slot);
  await until(() => carried(c, PICK) === 0, 3_000);
  const next = c.state.closest({ name: /^Copper Vein$/ });
  if (next !== undefined) {
    const bare = await c.lootCorpse(next.guid);
    a.check(!bare.ok && "hint" in bare && /mining pick/.test(bare.hint ?? ""), `a vein with no pick: ${"hint" in bare ? bare.hint : bare.status}`, bare);
  }
});
