/**
 * Skinning and leatherworking through the public SDK, at Goldshire.
 *
 * Arc: buy a knife; learn both professions; kill, be told a corpse with loot
 * on it cannot be skinned yet, loot and skin it; make leather of the scraps
 * and an armor kit of the leather.
 *
 *   bun wb smoke skinning
 */

import { buy, carried, clearAttackers, learnFrom, professionSmoke, refusalOf, until, walk } from "./lib/profession";
import { fail } from "./lib/report";

const KNIFE = 7005;
const LEATHER = 2318;
const KIT = 2304;
const SKINNING = 8613;
const LIGHT_ARMOR_KIT = 2152;
// A low beast gives scraps more often than leather, and three make one.
const SCRAPS = 2934;
const LIGHT_LEATHER = 2881;

await professionSmoke("skinning", "Sk", "goldshire-trade-supplies", async (a) => {
  const c = a.client;
  await buy(a, "Tharynn Bouden", KNIFE);
  await walk(a, { x: -9381, y: -72.5, z: 64.5 }, "Helene Peltskinner");
  await learnFrom(a, "Helene Peltskinner");
  await learnFrom(a, "Adele Fielder");
  const short = await refusalOf(a, () => c.castSpell(LIGHT_ARMOR_KIT));
  a.check(/Light Leather/.test(short) && /carry 0/.test(short), `a craft with no reagent: ${short}`);

  await walk(a, { x: -9450, y: -160, z: 60 }, "the wolves");
  let told = false;
  for (let i = 0; i < 9 && carried(c, LEATHER) === 0 && carried(c, SCRAPS) < 3; i++) {
    const beast = c.state.closest({ name: /wolf|boar/i, alive: true }) ?? fail("no beast in view");
    const kill = await c.killTarget(beast.guid, { timeout: 45_000 });
    if (!kill.ok) continue;
    await clearAttackers(a);
    if (!told && (await until(() => c.state.units().find((u) => u.guid === beast.guid)?.lootable === true, 1_000))) {
      const early = await refusalOf(a, () => c.castSpell(SKINNING, beast.guid));
      a.check(/loot it empty first/.test(early), `skinning before looting: ${early}`);
      told = true;
    }
    await c.lootCorpse(beast.guid);
    if (!(await until(() => c.state.units().find((u) => u.guid === beast.guid)?.skinnable === true, 2_000))) continue;
    // The order a program writes: the cast, then the loot, nothing between.
    await c.castSpell(SKINNING, beast.guid);
    const hide = await c.lootCorpse(beast.guid);
    a.log(`  ${beast.name}: ${JSON.stringify(hide)}`);
  }
  a.check(told, "a corpse with loot on it was refused in words");
  a.check(carried(c, LEATHER) + carried(c, SCRAPS) > 0, "hides are in the bag", { leather: carried(c, LEATHER), scraps: carried(c, SCRAPS) });
  a.check((c.state.skill("Skinning")?.value ?? 0) >= 2, "Skinning rose", c.state.skill("Skinning"));

  if (carried(c, LEATHER) === 0) {
    await c.castSpell(LIGHT_LEATHER);
    a.check(await until(() => carried(c, LEATHER) >= 1, 5_000), "scraps made leather", c.drainActionHints());
  }
  await c.castSpell(LIGHT_ARMOR_KIT);
  a.check(await until(() => carried(c, KIT) === 1, 5_000), "leather made an armor kit", c.drainActionHints());
  a.check((c.state.skill("Leatherworking")?.value ?? 0) >= 2, "Leatherworking rose", c.state.skill("Leatherworking"));
});
