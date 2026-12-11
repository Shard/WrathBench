/**
 * A scenario's items (`Scenario.items`): what a fixture may say, and the
 * stager giving them to an online character over SOAP and reading its bag
 * view until each line landed, a fill up to a backpack and two worn bags
 * nearly full included: sized only once the view is whole, and failing the
 * staging unless exactly its `leave` slots are free after. Fixture-based: a
 * fake bag view the fake SOAP console fills as the server would.
 */

import { describe, expect, test } from "bun:test";
import { SCENARIOS, validateScenario, type Scenario, type ScenarioItem } from "./scenarios";
import { addScenarioItems, fillCount, waitForBagView, type BagReader } from "./stage-party";

/**
 * A backpack of 16 and worn bags of `bags` slots holding `held`, which
 * `.additem` fills one slot an item (a non-stacking item) or one stack. The
 * worn bags show in the view only from read `bagsAfter` on, as a login's
 * create blocks arrive, and their slots are missing from it until then.
 */
function fakeBag(bags: number[], held: { itemId: number; count: number }[], o: { stacks?: ReadonlySet<number>; bagsAfter?: number } = {}) {
  const items = [...held];
  const commands: string[] = [];
  let reads = 0;
  const total = (): number => 16 + (reads > (o.bagsAfter ?? 0) ? bags.reduce((a, b) => a + b, 0) : 0);
  const view: BagReader = {
    state: {
      bag: () => {
        reads++;
        const shown = reads > (o.bagsAfter ?? 0) ? bags.map((numSlots) => ({ numSlots })) : [];
        return { items: [...items], freeSlots: total() - items.length, bags: shown };
      },
    },
  };
  const soap = {
    async addItem(character: string, item: number, count = 1): Promise<string> {
      commands.push(`.additem ${character} ${item} ${count}`);
      if (o.stacks?.has(item)) {
        if (items.length < total()) items.push({ itemId: item, count });
        return "ok";
      }
      for (let i = 0; i < count && items.length < total(); i++) items.push({ itemId: item, count: 1 });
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
  const held = Array.from({ length: 9 }, (_, i) => ({ itemId: 100 + i, count: 1 }));

  test("a backpack and two six-slot bags nearly full: the counts first, then the junk until exactly two slots are free", async () => {
    // 28 slots: the backpack's 16 and two worn bags of 6; nine taken by what the character already carries.
    const bag = fakeBag([6, 6], held, { stacks: new Set([FOOD]) });
    const given = await addScenarioItems(bag.view, "Testwick", [{ entry: FOOD, count: 10 }, { entry: JUNK, fill: { leave: 2 } }], bag.soap, { wornBags: 2, pollMs: 1 });
    expect(bag.commands).toEqual([".additem Testwick 3770 10", ".additem Testwick 1770 16"]);
    expect(bag.view.state.bag().freeSlots).toBe(2);
    expect(bag.items.filter((x) => x.itemId === JUNK)).toHaveLength(16);
    expect(given).toEqual(["3770 x10", "1770 x16, leaving 2 slots free"]);
  });

  test("the fill is sized only once the view shows the worn bags the save holds, never off a backpack-only view", async () => {
    // The worn bags arrive on the fourth read: a fill sized before then would have counted 16 slots, not 28.
    const late = fakeBag([6, 6], held, { bagsAfter: 3 });
    expect(await addScenarioItems(late.view, "Testwick", [{ entry: JUNK, fill: { leave: 2 } }], late.soap, { wornBags: 2, pollMs: 1 })).toEqual(["1770 x17, leaving 2 slots free"]);
    expect(late.view.state.bag().freeSlots).toBe(2);
    // A view that never shows them ends the staging, naming why.
    const never = fakeBag([6, 6], held, { bagsAfter: 1e9 });
    await expect(waitForBagView(never.view, 2, { pollMs: 1, timeoutMs: 20 })).rejects.toThrow("shows 0 of the 2 worn bags");
  });

  test("a fill that does not leave exactly its slots free fails the staging: bags already fuller, or an item that stacks", async () => {
    const full = fakeBag([], [{ itemId: 1, count: 1 }, ...Array.from({ length: 14 }, (_, i) => ({ itemId: 200 + i, count: 1 }))]);
    await expect(addScenarioItems(full.view, "Testwick", [{ entry: JUNK, fill: { leave: 2 } }], full.soap, { wornBags: 0, pollMs: 1 })).rejects.toThrow("the bags have 1 slots free, not the 2 the scenario leaves (they were already fuller than that)");
    expect(full.commands).toEqual([]);
    const stacking = fakeBag([6, 6], held, { stacks: new Set([JUNK]) });
    await expect(addScenarioItems(stacking.view, "Testwick", [{ entry: JUNK, fill: { leave: 2 } }], stacking.soap, { wornBags: 2, pollMs: 1 })).rejects.toThrow("the item stacks");
    // Exactly full to the leave already: nothing given, and that is the scenario.
    const exact = fakeBag([], Array.from({ length: 14 }, (_, i) => ({ itemId: 200 + i, count: 1 })));
    expect(await addScenarioItems(exact.view, "Testwick", [{ entry: JUNK, fill: { leave: 2 } }], exact.soap, { wornBags: 0, pollMs: 1 })).toEqual(["1770 x0, leaving 2 slots free"]);
  });

  test("a line that does not land ends the staging naming it", async () => {
    const tight = fakeBag([], Array.from({ length: 14 }, (_, i) => ({ itemId: 200 + i, count: 1 })));
    await expect(addScenarioItems(tight.view, "Testwick", [{ entry: JUNK, count: 3 }], tight.soap, { wornBags: 0, pollMs: 1, timeoutMs: 20 })).rejects.toThrow("1770 has 2/3 after .additem");
  });
});
