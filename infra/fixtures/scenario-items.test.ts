/**
 * A scenario's items (`Scenario.items`): what a fixture may say, and the
 * stager giving them to an online character over SOAP and reading its bag
 * view until each line landed, a fill up to a backpack and two worn bags
 * nearly full included. Fixture-based: a fake bag view the fake SOAP console
 * fills as the server would.
 */

import { describe, expect, test } from "bun:test";
import { SCENARIOS, validateScenario, type Scenario, type ScenarioItem } from "./scenarios";
import { addScenarioItems, fillCount, type BagReader } from "./stage-party";

/** A bag of `total` slots holding `held`, which `.additem` fills one slot an item (a non-stacking item) or one stack. */
function fakeBag(total: number, held: { itemId: number; count: number }[], o: { stacks?: ReadonlySet<number>; refuseOver?: boolean } = {}) {
  const items = [...held];
  const commands: string[] = [];
  const view: BagReader = { state: { bag: () => ({ items: [...items], freeSlots: total - items.length }) } };
  const soap = {
    async addItem(character: string, item: number, count = 1): Promise<string> {
      commands.push(`.additem ${character} ${item} ${count}`);
      if (o.stacks?.has(item)) {
        if (items.length < total) items.push({ itemId: item, count });
        return "ok";
      }
      for (let i = 0; i < count && items.length < total; i++) items.push({ itemId: item, count: 1 });
      return "ok";
    },
  };
  return { view, soap, commands, items };
}

const JUNK = 1770;
const FOOD = 3770;

describe("a scenario's items", () => {
  test("are a count of an item or one fill, the fill last", () => {
    const base = SCENARIOS["northshire-fresh"] as Scenario;
    const ok: ScenarioItem[] = [{ entry: FOOD, count: 5 }, { entry: JUNK, fill: { leave: 2 } }];
    expect(() => validateScenario({ ...base, items: ok })).not.toThrow();
    expect(() => validateScenario({ ...base, items: [{ entry: JUNK, fill: { leave: 2 } }, { entry: FOOD, count: 5 }] })).toThrow("a fill is the last of items");
    expect(() => validateScenario({ ...base, items: [{ entry: 0, count: 1 }] })).toThrow("items[].entry");
    expect(() => validateScenario({ ...base, items: [{ entry: FOOD, count: 0 }] })).toThrow("items[].count");
    expect(() => validateScenario({ ...base, items: [{ entry: JUNK, fill: { leave: -1 } }] })).toThrow("items[].fill.leave");
  });

  test("a fill counts the free slots down to its leave, never below none", () => {
    expect(fillCount(19, 2)).toBe(17);
    expect(fillCount(2, 2)).toBe(0);
    expect(fillCount(1, 2)).toBe(0);
  });
});

describe("the stager gives them", () => {
  test("a backpack and two six-slot bags nearly full: the counts first, then the junk until two slots are free", async () => {
    // 28 slots: the backpack's 16 and two worn bags of 6; nine taken by what the character already carries.
    const held = Array.from({ length: 9 }, (_, i) => ({ itemId: 100 + i, count: 1 }));
    const bag = fakeBag(28, held, { stacks: new Set([FOOD]) });
    const given = await addScenarioItems(bag.view, "Testwick", [{ entry: FOOD, count: 10 }, { entry: JUNK, fill: { leave: 2 } }], bag.soap, { pollMs: 1 });
    expect(bag.commands).toEqual([".additem Testwick 3770 10", ".additem Testwick 1770 16"]);
    expect(bag.view.state.bag().freeSlots).toBe(2);
    expect(bag.items.filter((x) => x.itemId === JUNK)).toHaveLength(16);
    expect(given).toEqual(["3770 x10", "1770 x16, leaving 2 slots free"]);
  });

  test("a fill with the bags already that full gives nothing; a line that does not land ends the staging naming it", async () => {
    const full = fakeBag(4, [{ itemId: 1, count: 1 }, { itemId: 2, count: 1 }, { itemId: 3, count: 1 }]);
    expect(await addScenarioItems(full.view, "Testwick", [{ entry: JUNK, fill: { leave: 2 } }], full.soap, { pollMs: 1 })).toEqual(["1770 x0 (the bags already had at most 2 slots free)"]);
    expect(full.commands).toEqual([]);
    const tight = fakeBag(2, []);
    await expect(addScenarioItems(tight.view, "Testwick", [{ entry: JUNK, count: 3 }], tight.soap, { pollMs: 1, timeoutMs: 20 })).rejects.toThrow("1770 has 2/3 after .additem");
  });
});
