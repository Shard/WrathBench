/**
 * Mining, herbalism and smelting through the public SDK, in Dun Morogh.
 *
 * Arc: buy a pick; gather a herb; mine a vein; mine it again once it is gone;
 * smelt away from a forge and at one. Every refusal is read as the model reads
 * it, off the hint tally. The two skills are staged: the skinning and fishing
 * smokes learn theirs from trainers and watch them rise.
 *
 * It walks to where the nodes can be, since every low herb and vein spawns from
 * a pool; at one to three minutes past the staging it is run by name, not in
 * the suite.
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
const STEED = 23229;
const FORGE = { x: -5577.5, y: -433.5, z: 397.5 };

type Spot = { x: number; y: number; z: number };

/**
 * Where to look, in walking order. A node pool of `gameobject` spawns
 * (`pool_template.max_limit` of its points filled at a time) always holds its
 * limit, less what was taken in the last five minutes, so spots that show more
 * of its points than it leaves empty must show a node. Counted from the world
 * database at a 75y view, with one lately taken: the four vein spots do that
 * for the valley's copper pool (14 of its 16 points, 4 filled), and all six
 * herb spots miss about twice in a thousand over the Peacebloom and Silverleaf
 * pools, before what is seen on the walks between.
 */
const VALLEY: Spot = { x: -5703, y: -282, z: 362 };
const HERB_SPOTS: readonly Spot[] = [
  { x: -5736, y: -429, z: 365 },
  VALLEY,
  { x: -5815, y: -135, z: 355 },
  { x: -5519, y: -434, z: 406 },
  { x: -5413, y: -400, z: 399 },
  { x: -5519, y: -560, z: 402 },
];
const VEIN_SPOTS: readonly Spot[] = [
  { x: -5648, y: -383, z: 371 },
  { x: -5564, y: -307, z: 366 },
  { x: -5452, y: -281, z: 359 },
  { x: -5420, y: -132, z: 350 },
];

const apart = (p: { x: number; y: number }, q: { x: number; y: number }): number => Math.hypot(p.x - q.x, p.y - q.y);

/** Ride for a long leg: the walks are most of this smoke. On foot when the cast is refused or cut short. */
async function ride(a: Arc): Promise<void> {
  const c = a.client;
  if (c.state.self?.mounted?.value === true) return;
  await c.castSpell(STEED).catch(() => {});
  await until(() => c.state.self?.mounted?.value === true, 2_500);
}

/** One awaited move's reach, with room to spare. */
const LEG = 190;
/** What a leg costs: one that climbs more than this goes the long way round the forge's hill, so it is the last choice. */
const CLIMB = 34;
const cost = (p: Spot, q: Spot): number => apart(p, q) + (Math.abs(p.z - q.z) > CLIMB ? 1_000 : 0);

/** The shortest way to `to` over the spots above and the forge, no leg past one awaited move: the far spots are several from the forge. */
function route(from: Spot, to: Spot): Spot[] {
  const stops = [from, FORGE, ...HERB_SPOTS, ...VEIN_SPOTS, to];
  const best = stops.map((_, i) => ({ far: i === 0 ? 0 : Infinity, way: [] as Spot[] }));
  for (let round = 1; round < stops.length; round++) {
    stops.forEach((p, i) => stops.forEach((q, j) => {
      const far = best[i]!.far + cost(p, q);
      if (apart(p, q) <= LEG && far < best[j]!.far) best[j] = { far, way: [...best[i]!.way, q] };
    }));
  }
  const found = best[stops.length - 1]!;
  return found.far === Infinity ? fail(`no way from ${JSON.stringify(from)} to ${JSON.stringify(to)} in legs of ${LEG}y`) : found.way;
}

/** Get to a spot, riding when it is far. */
async function walkTo(a: Arc, spot: Spot, what: string): Promise<void> {
  const me = a.client.state.self?.position?.value ?? fail("no position");
  if (apart(me, spot) > 60) await ride(a);
  const way = route(me, spot);
  for (const [i, stop] of way.entries()) await walk(a, stop, i === way.length - 1 ? what : `(${stop.x}, ${stop.y}), on the way`);
}

/** Walk to the first node of `name` the spots show and empty it, retrying the roll a low skill may fail. */
async function gather(a: Arc, name: RegExp, spots: readonly Spot[]): Promise<{ guid: string; items: readonly { itemId: number }[] }> {
  const c = a.client;
  let node = c.state.closest({ name });
  // Kept from the walk too: one passed on the way is out of view on arrival.
  const watch = setInterval(() => (node ??= c.state.closest({ name })), 250);
  try {
    for (const spot of spots) {
      if (node !== undefined) break;
      await walkTo(a, spot, `(${spot.x}, ${spot.y}), looking for ${name}`);
      await until(() => node !== undefined, 1_500);
    }
  } finally {
    clearInterval(watch);
  }
  if (node === undefined) return fail(`no ${name} at any of its spots`);
  a.check(node.requiresSkill !== undefined, `${node.name} says what it takes (${node.requiresSkill?.name})`, node);
  for (let i = 0; i < 6; i++) {
    // Whatever is fought off first may have drawn us away from the node.
    await clearAttackers(a);
    await walkTo(a, node as Spot, node.name ?? "the node");
    await c.dismount();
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
  // Out of the smithy's roof, where a horse can be called.
  await walk(a, { x: -5600, y: -450, z: 398 }, "the smithy's yard");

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

  await walkTo(a, FORGE, "the Kharanos forge");
  await c.dismount();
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
