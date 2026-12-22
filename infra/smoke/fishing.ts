/**
 * Fishing and cooking through the public SDK, at Goldshire and Crystal Lake.
 *
 * Arc: buy a pole, a recipe and flour; learn cooking; read the recipe item;
 * bake away from a fire and beside one, several in a row; learn fishing; cast
 * at land; use the bobber too early; miss a bite; land a catch.
 *
 *   bun wb smoke fishing
 */

import { buy, carried, learnFrom, professionSmoke, refusalOf, until, walk, type Arc } from "./lib/profession";
import { fail } from "./lib/report";

const POLE = 6256;
const RECIPE = 6325;
const SMALLFISH = 7751;
const FLOUR = 30817;
const SPICES = 2678;
const SPICED_BREAD = 37836;
const BREAD = 30816;
const FISHING = 7620;

/** The bobber of our own channel, once in view. */
const bobber = (a: Arc) => {
  const guid = a.client.state.self.channeling?.value.targetGuid;
  return guid === undefined ? undefined : a.client.state.units({ type: "gameObject" }).find((u) => u.guid === guid && u.goType === "fishingnode");
};

/** Cast until a line lands in water, turning between tries as the refusal says to. */
async function castLine(a: Arc, turn: { at: number }): Promise<string> {
  const c = a.client;
  for (let i = 0; i < 40; i++) {
    const me = c.state.self.position?.value ?? fail("no position");
    const o = (turn.at * Math.PI) / 8;
    await c.face({ x: me.x + 15 * Math.cos(o), y: me.y + 15 * Math.sin(o) });
    await c.castSpell(FISHING);
    if (await until(() => bobber(a) !== undefined, 900)) return bobber(a)!.guid;
    // The landing spot is rolled per cast: two tries a heading.
    if (i % 2 === 1) turn.at += 1;
  }
  return fail("no heading here reaches water");
}

await professionSmoke("fishing", "Fs", "goldshire-trade-supplies", async (a) => {
  const c = a.client;
  await buy(a, "Tharynn Bouden", POLE);
  await buy(a, "Tharynn Bouden", RECIPE);
  await buy(a, "Tharynn Bouden", FLOUR, 3);
  await buy(a, "Tharynn Bouden", SPICES, 3);

  await walk(a, { x: -9466, y: -4, z: 57 }, "Tomas");
  await learnFrom(a, "Tomas");
  const read = await c.useItem("Recipe: Brilliant Smallfish");
  a.check(await until(() => c.state.spell(SMALLFISH) !== undefined, 5_000), "the recipe item taught its recipe", read);

  // The camp's fire is beside Tomas: step out of its reach first.
  const list = await c.trainerList("Tomas");
  const bread = list.spells.find((s) => s.spellId === SPICED_BREAD);
  if (c.state.spell(SPICED_BREAD) === undefined && bread?.learnable) await c.buySpell("Tomas", SPICED_BREAD);
  await walk(a, { x: -9440, y: 20, z: 57 }, "the road");
  if (c.state.spell(SPICED_BREAD) === undefined) fail(`Spiced Bread is not in the book: ${JSON.stringify(bread)}`);
  const cold = await refusalOf(a, () => c.castSpell(SPICED_BREAD));
  a.log(`away from Tomas: ${cold}`);
  await walk(a, { x: -9467, y: -8, z: 57 }, "the fire");
  const flour = carried(c, FLOUR);
  for (let n = 1; n <= 3; n++) {
    await c.castSpell(SPICED_BREAD);
    if (!(await until(() => carried(c, BREAD) >= n, 6_000))) fail(`loaf ${n} never came: ${JSON.stringify(c.drainActionHints())}`);
  }
  a.check(carried(c, FLOUR) === flour - 3, "three loaves in a row", { flour, left: carried(c, FLOUR) });
  a.check(/cooking fire/.test(cold), `baking away from a fire: ${cold}`);

  await walk(a, { x: -9386, y: -118.5, z: 59 }, "Lee Brown");
  await learnFrom(a, "Lee Brown");
  await c.equipItem("Fishing Pole");
  await c.face({ x: -9386, y: -60 });
  const land = await refusalOf(a, () => c.castSpell(FISHING));
  a.check(/did not land in water|too shallow/.test(land), `a line cast at land: ${land}`);

  const turn = { at: 8 };
  const early = await castLine(a, turn);
  c.drainActionHints();
  const soon = await refusalOf(a, () => c.interact(early));
  a.check(/no fish was on the line/.test(soon), `the bobber used too early: ${soon}`);

  const missed = await castLine(a, turn);
  a.check(await until(() => bobber(a)?.hooked === true, 25_000), "a bite reads hooked: true");
  c.drainActionHints();
  const lost: string[] = [];
  await until(() => {
    lost.push(...c.drainActionHints().map((h) => h.hint));
    return lost.some((h) => /got away/.test(h));
  }, 15_000);
  a.check(lost.some((h) => /got away/.test(h)), `a bite missed (${missed}): ${lost.join(" | ")}`);

  const before = c.state.skill("Fishing")?.value ?? 0;
  const line = await castLine(a, turn);
  if (!(await until(() => bobber(a)?.hooked === true, 25_000))) fail("no bite in 25s");
  await c.interact(line);
  const caught = await c.lootCorpse(line);
  a.check(caught.ok && caught.items.length > 0, "the catch is in the bag", caught);
  a.check(await until(() => (c.state.skill("Fishing")?.value ?? 0) > before, 3_000), "Fishing rose", c.state.skill("Fishing"));
});
