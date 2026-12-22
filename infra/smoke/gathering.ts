/**
 * Mining, herbalism and smelting through the public SDK, in Dun Morogh.
 *
 * Arc: buy a pick; gather a herb; mine a vein; mine it again once it is gone;
 * smelt away from a forge and at one. Every refusal is read as the model reads
 * it, off the hint tally. The two skills are staged: the skinning and fishing
 * smokes learn theirs from trainers and watch them rise.
 *
 * It goes to where the nodes can be, since every low herb and vein spawns from
 * a pool, and passes over one it cannot walk up to. At two to four minutes past
 * the staging it is run by name, not in the suite; two at once on one world
 * take each other's vein.
 *
 *   bun wb smoke gathering
 */

import { buy, carried, clearAttackers, professionSmoke, refusalOf, tryWalk, until, walk, type Arc } from "./lib/profession";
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
 * database at a 75y view, the four vein spots do that for the valley's copper
 * pool (14 of its 16 points, 4 filled). The herbs have no such certainty: the
 * six spots show a third of the Peacebloom and Silverleaf points, which misses
 * about twice in a thousand in a freshly started world and far more often after
 * several runs, since each takes a herb here and it regrows anywhere in the
 * zone. "No … at any of its spots" for a herb is that.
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

/** Get to a spot, riding when it is far; how the last leg ended when it did not arrive. */
async function rideTo(a: Arc, spot: Spot, what: string): Promise<string | undefined> {
  const me = a.client.state.self?.position?.value ?? fail("no position");
  if (apart(me, spot) > 60) await ride(a);
  const way = route(me, spot);
  for (const stop of way.slice(0, -1)) await walk(a, stop, `(${stop.x}, ${stop.y}), on the way`);
  return tryWalk(a, spot, what);
}

async function walkTo(a: Arc, spot: Spot, what: string): Promise<void> {
  const ended = await rideTo(a, spot, what);
  if (ended !== undefined) fail(`the walk to ${what} ended ${ended}`);
}

type Node = NonNullable<ReturnType<Arc["client"]["state"]["closest"]>>;

/** Get beside a node, first fighting off what would break the cast; false when there is no way up to it, as for some on a ledge. */
async function beside(a: Arc, node: Node): Promise<boolean> {
  await clearAttackers(a);
  const at = node as Spot;
  const ended = await rideTo(a, at, node.name ?? "the node");
  const me = a.client.state.self?.position?.value ?? fail("no position");
  if (ended === undefined && Math.hypot(apart(me, at), me.z - at.z) <= 5) return true;
  a.log(`  passing over ${node.name} at (${at.x}, ${at.y}): ${ended ?? "arrived below or above it"}`);
  return false;
}

/** Walk to the first node of `name` the spots show that can be reached and empty it, retrying the roll a low skill may fail. */
async function gather(a: Arc, name: RegExp, spots: readonly Spot[]): Promise<{ guid: string; items: readonly { itemId: number }[] }> {
  const c = a.client;
  const passed = new Set<string>();
  const seen = (): Node | undefined =>
    c.state.units({ type: "gameObject", name }).filter((u) => !passed.has(u.guid)).sort((p, q) => (p.distance ?? Infinity) - (q.distance ?? Infinity))[0];
  const left = [...spots];
  let node = seen();
  // Kept from the walk too: one passed on the way is out of view on arrival.
  const watch = setInterval(() => (node ??= seen()), 250);
  try {
    for (;;) {
      if (node === undefined) {
        const spot = left.shift() ?? fail(`no ${name} that can be reached at any of its spots`);
        await walkTo(a, spot, `(${spot.x}, ${spot.y}), looking for ${name}`);
        await until(() => node !== undefined, 1_500);
        continue;
      }
      const found: Node = node;
      a.check(found.requiresSkill !== undefined, `${found.name} says what it takes (${found.requiresSkill?.name})`, found);
      for (let i = 0; await beside(a, found); i++) {
        if (i === 6) fail(`${found.name} did not open in six casts`);
        await c.dismount();
        const loot = await c.lootCorpse(found.guid);
        if (loot.ok) return { guid: found.guid, items: loot.items };
        a.log(`  ${JSON.stringify(loot)}`);
        if (loot.status !== "not_opened") fail(`${found.name}: ${JSON.stringify(loot)}`);
      }
      passed.add(found.guid);
      node = seen();
    }
  } finally {
    clearInterval(watch);
  }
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
