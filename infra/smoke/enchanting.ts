/**
 * Enchanting and disenchanting through the public SDK, in Stormwind.
 *
 * Arc: learn enchanting; disenchant a green item and empty the window it
 * opens; be told what the rod, the enchant and a wrong item are missing; make
 * the rod; enchant a bracer; and a craft with no room for what it makes.
 *
 * Needs the staging switch (SOAP and STAGER's password), which puts the green
 * item, the bracer and the materials in the bags: no vendor sells a green in
 * unlimited stock. So it is run by name, never in the suite.
 *
 *   bun wb smoke enchanting
 */

import { soapFromEnv } from "../fixtures/soap";
import { carried, learnFrom, professionSmoke, refusalOf, until } from "./lib/profession";
import { fail } from "./lib/report";

const GREEN = 4786;
const BRACER = 3365;
const FILLER = 2901;
const COPPER_ROD = 6217;
const DUST = 10940;
const ESSENCE = 10938;
const RUNED_ROD = 6218;
const DISENCHANT = 13262;
const MAKE_ROD = 7421;
const MINOR_HEALTH = 7418;

const soap = soapFromEnv();

await professionSmoke("enchanting", "En", "stormwind-enchanter", async (a) => {
  const c = a.client;
  const give = async (id: number, n = 1): Promise<void> => {
    const had = carried(c, id);
    await soap.addItem(a.character, id, n);
    if (!(await until(() => carried(c, id) >= had + n, 5_000))) fail(`item ${id} did not land`);
  };
  await learnFrom(a, "Lucan Cordell");
  await give(GREEN);
  await give(BRACER);
  await give(FILLER);

  const white = await refusalOf(a, () => c.castSpell(DISENCHANT, undefined, { targetItem: "Mining Pick" }));
  a.check(/cannot be disenchanted/.test(white), `disenchanting a white item: ${white}`);
  const green = c.state.bag().items.find((i) => i.itemId === GREEN) ?? fail("no green");
  await c.castSpell(DISENCHANT, undefined, { targetItem: { bag: green.bag, slot: green.slot } });
  const dust = await c.lootCorpse(green.guid);
  // The server destroys the item as its window is released, an update behind the loot.
  const gone = await until(() => carried(c, GREEN) === 0, 3_000);
  a.check(dust.ok && dust.items.length > 0 && gone, "the green became materials", { dust, gone });

  await give(DUST, 3);
  const bare = await refusalOf(a, () => c.castSpell(MINOR_HEALTH, undefined, { targetItem: "Frayed Bracers" }));
  a.check(/runed copper rod/.test(bare), `enchanting with no rod: ${bare}`);
  const short = await refusalOf(a, () => c.castSpell(MAKE_ROD));
  a.check(/Copper Rod/.test(short), `the rod with no reagents: ${short}`);
  await give(COPPER_ROD);
  if (carried(c, ESSENCE) === 0) await give(ESSENCE);
  await c.castSpell(MAKE_ROD);
  a.check(await until(() => carried(c, RUNED_ROD) === 1, 13_000), "the runed rod is made", c.drainActionHints());

  const wrong = await refusalOf(a, () => c.castSpell(MINOR_HEALTH, undefined, { targetItem: "Mining Pick" }));
  a.check(wrong.length > 0 && !/the server refused it/.test(wrong), `enchanting the wrong item: ${wrong}`);
  const had = carried(c, DUST);
  await c.castSpell(MINOR_HEALTH, undefined, { targetItem: "Frayed Bracers" });
  a.check(await until(() => carried(c, DUST) === had - 1, 9_000), "the bracer is enchanted", c.drainActionHints());

  await give(COPPER_ROD);
  await give(ESSENCE);
  await give(DUST, 2);
  const rod = c.state.bag().items.find((i) => i.itemId === RUNED_ROD) ?? fail("no runed rod");
  await c.destroyItem(rod.bag, rod.slot);
  await until(() => carried(c, RUNED_ROD) === 0, 5_000);
  for (let i = 0; i < 3 && c.state.bag().freeSlots > 0; i++) {
    await soap.addItem(a.character, FILLER, c.state.bag().freeSlots);
    await until(() => c.state.bag().freeSlots === 0, 5_000);
  }
  a.check(c.state.bag().freeSlots === 0, "the bags are full", c.state.bag().freeSlots);
  const full = await refusalOf(a, () => c.castSpell(MAKE_ROD));
  a.check(/bags are full/.test(full), `a craft with full bags: ${full}`);
});
