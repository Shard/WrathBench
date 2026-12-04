/**
 * The levelling brackets: every bracket member is legal at its level (talents
 * legal at every point and summing to level - 9, every piece equippable by its
 * class, race and level), the stager takes the bracket levels and refuses the
 * rest, and the level-20, level-24 and level-80 loadouts are what they were
 * before the brackets existed, byte for byte. Fixture data only: no database,
 * no module, no client files.
 */
import { describe, expect, test } from "bun:test";
import { canonicalJson } from "../../runner/src/campaign-def";
import { BRACKET_SETS, BRACKET_WINDOWS, QUEST_SPELL_LEVELS, TALENT_TREES } from "./bracket-data";
import { BRACKET_BAG_RESERVE, BRACKET_LOADOUTS, BRACKET_MIN_BAG_SLOTS, bracketGearProblems, bracketLoadoutFor, bracketMoney, bracketSupplyStacks, isBracketLoadout, PLATE_LEVEL, type BracketLoadout } from "./bracket-loadouts";
import { BRACKET_BUILDS, BRACKET_LEVELS, frameOf, isBracketLevel, picksAt, ruleOf, talentOrder, walkTalentOrder, type TalentTree } from "./brackets";
import { LOADOUTS, LOADOUT_IDS, PARTY_LEVELS, checkTalentsAgainstFrame, loadoutAt, loadoutFor, partyScenario, talentPointsAt, validateLoadout, type Loadout, type LoadoutId } from "./loadouts";
import { EQUIP, LOCKPICKING, RAID_LOADOUTS, RAID_LOADOUT_IDS, isRaidLoadout, raidTrainerSpells } from "./raid-loadouts";
import { RIDING_KIT_LEVEL, kitKeySpells, kitSpells, ridingKit } from "./riding";
import { buildStatements, renderStatement } from "./apply";
import { checkStageRequest, defaultStageRequest } from "./stage-party";
import { validateScenario, type Scenario } from "./scenarios";
import { membersOf, partyDungeon, smokeRequest } from "../smoke/lib/party";

const tree = (cls: number): TalentTree => TALENT_TREES[cls]!;
const all = (): [LoadoutId, BracketLoadout][] => BRACKET_LEVELS.flatMap((level) => LOADOUT_IDS.map((m) => [m, BRACKET_LOADOUTS[level][m]] as [LoadoutId, BracketLoadout]));

describe("the committed talent rules", () => {
  test("hold every raid preset's talent where the preset says, rank for rank", () => {
    for (const l of Object.values(RAID_LOADOUTS)) {
      for (const p of l.talents) {
        const r = ruleOf(tree(l.class), p.talentId);
        expect([l.id, p.name, r?.tab, r?.rule.row, r?.rule.col, r?.rule.ranks.length, r?.rule.ranks[p.rank - 1]]).toEqual([l.id, p.name, p.tab, p.row, p.col, p.maxRank, p.spell]);
        if (p.dependsOn) expect([l.id, p.name, r?.rule.dependsOn]).toEqual([l.id, p.name, p.dependsOn]);
      }
    }
  });

  test("cover the five classes, three trees each, with prerequisites on the same tree and a lower or the same tier", () => {
    expect(Object.keys(TALENT_TREES).map(Number).sort((a, b) => a - b)).toEqual([1, 2, 4, 5, 8]);
    for (const t of Object.values(TALENT_TREES)) {
      expect(t.tabs.length).toBe(3);
      for (const tab of t.tabs) {
        for (const r of tab.talents) {
          expect(r.ranks.length).toBeGreaterThanOrEqual(1);
          const dep = r.dependsOn && tab.talents.find((x) => x.talentId === r.dependsOn!.talentId);
          if (dep) expect(dep.row).toBeLessThanOrEqual(r.row);
        }
      }
    }
  });
});

describe("the talent order", () => {
  test("spends each of the five builds' 71 points, main tree first, legal at every point", () => {
    for (const member of LOADOUT_IDS) {
      const raid = RAID_LOADOUTS[BRACKET_BUILDS[member]];
      const order = talentOrder(raid.talents, tree(raid.class));
      expect([member, order.length]).toEqual([member, 71]);
      expect([member, walkTalentOrder(order, tree(raid.class))]).toEqual([member, []]);
      // The first 21 points (level 30) are all in the tree the build spends most in.
      const spentIn = (tab: number) => raid.talents.filter((t) => t.tab === tab).reduce((n, t) => n + t.rank, 0);
      const main = [...new Set(raid.talents.map((t) => t.tab))].sort((a, b) => spentIn(b) - spentIn(a))[0]!;
      expect([member, new Set(order.slice(0, 21).map((id) => ruleOf(tree(raid.class), id)!.tab))]).toEqual([member, new Set([main])]);
    }
  });

  test("the walk refuses a tier before its points, a prerequisite before its rank, a rank too many and another class's talent", () => {
    const warrior = tree(1);
    // Last Stand (tier 3) as the first point.
    expect(walkTalentOrder([153], warrior).join()).toMatch(/tier 3, which needs 10 points/);
    // Deep Wounds (needs Impale 2) with Impale at 1: five points of Improved Heroic Strike/Deflection first to reach tier 3.
    expect(walkTalentOrder([124, 124, 124, 130, 130, 126, 126, 128, 128, 128, 662, 121], warrior).join()).toMatch(/needs talent 662 at 2; it holds 1/);
    expect(walkTalentOrder([124, 124, 124, 124], warrior).join()).toMatch(/already holds all 3 ranks/);
    expect(walkTalentOrder([37], warrior).join()).toMatch(/not class 1's/);
  });

  test("Deep Wounds after Impale, Enduring Winter after the Water Elemental, when both are in one tier", () => {
    const warrior = RAID_LOADOUTS.protwarrior;
    const o = talentOrder(warrior.talents, tree(1));
    expect(o.lastIndexOf(662)).toBeLessThan(o.indexOf(121));
    const mage = RAID_LOADOUTS.frostmage;
    const m = talentOrder(mage.talents, tree(8));
    expect(m.indexOf(1741)).toBeLessThan(m.indexOf(1855));
  });
});

describe("every bracket member", () => {
  test("is the level-20 party's race, class and role, at its own level, on its class's raid build", () => {
    for (const [m, l] of all()) {
      const base = LOADOUTS[m];
      expect([l.id, l.race, l.class, l.partyRole, l.namePrefix]).toEqual([`${m}-${l.level}`, base.race, base.class, base.partyRole, base.namePrefix]);
      expect(l.spec).toBe(RAID_LOADOUTS[BRACKET_BUILDS[m]].spec);
      expect(isBracketLoadout(l)).toBe(true);
      expect(isRaidLoadout(l)).toBe(false);
      expect(loadoutAt(l, l.level)).toBe(l);
      expect(() => loadoutAt(l, l.level + 5)).toThrow(/built for level/);
    }
  });

  test("spends exactly level - 9 talent points, legal at every point of the way there, matching the rules' frame", () => {
    for (const [m, l] of all()) {
      const raid = RAID_LOADOUTS[BRACKET_BUILDS[m]];
      const t = tree(l.class);
      expect([l.id, l.talents.reduce((n, p) => n + p.rank, 0)]).toEqual([l.id, talentPointsAt(l.level)]);
      // Rebuilt point by point from the picks alone (each pick's ranks in pick order), the walk is legal.
      const points = l.talents.flatMap((p) => Array.from({ length: p.rank }, () => p.talentId));
      expect([l.id, walkTalentOrder(points, t)]).toEqual([l.id, []]);
      expect([l.id, checkTalentsAgainstFrame(l, frameOf(t))]).toEqual([l.id, []]);
      expect([l.id, validateLoadout(l, l.level)]).toEqual([l.id, []]);
      // Every pick is the raid build's talent, at most at the build's rank; a spellbook pick stays one.
      for (const p of l.talents) {
        const b = raid.talents.find((x) => x.talentId === p.talentId)!;
        expect(p.rank).toBeLessThanOrEqual(b.rank);
        expect(p.spellbook).toBe(b.spellbook);
      }
    }
  });

  test("wears only pieces its class, race and level can equip, in their slots, of its armour type", () => {
    for (const [, l] of all()) {
      expect([l.id, bracketGearProblems(l)]).toEqual([l.id, []]);
      const armor = l.class === 5 || l.class === 8 ? [1] : l.class === 4 ? [2] : l.level >= PLATE_LEVEL ? [4, 3] : [3];
      for (const g of l.gear) {
        expect(g.req).toBeLessThanOrEqual(l.level);
        const window = BRACKET_WINDOWS[l.level]!;
        expect([l.id, g.name, g.ilvl >= window[0] && g.ilvl <= window[1]]).toEqual([l.id, g.name, true]);
        const bodySlot = [EQUIP.head, EQUIP.shoulders, EQUIP.chest, EQUIP.waist, EQUIP.legs, EQUIP.feet, EQUIP.wrists, EQUIP.hands].includes(g.slot as 0);
        if (bodySlot) expect([l.id, g.name, armor.includes(g.subclass)]).toEqual([l.id, g.name, true]);
      }
      // Below 40 no plate at all; from 40 plate wherever the window has it (mail only where it has none).
      if (l.level < PLATE_LEVEL) expect(l.gear.some((g) => g.itemClass === 4 && g.subclass === 4)).toBe(false);
    }
  });

  test("fills every slot but those the generator found nothing for, and the shape of its role", () => {
    for (const [m, l] of all()) {
      const set = BRACKET_SETS[l.level]![m]!;
      const filled = new Set(l.gear.map((g) => g.slot));
      for (const e of set.empty) expect(filled.has(e)).toBe(false);
      const twoHand = l.gear.some((g) => g.twoHand);
      const slots = Object.values(EQUIP).filter((s) => !(twoHand && s === EQUIP.offHand) && !(m === "mage" && s === EQUIP.offHand) && !(m === "paladin" && s === EQUIP.offHand));
      for (const s of slots) expect([l.id, s, filled.has(s) || set.empty.includes(s)]).toEqual([l.id, s, true]);
      // Every body slot, the neck, the back and a ring are filled at every bracket.
      for (const s of [EQUIP.head, EQUIP.neck, EQUIP.shoulders, EQUIP.chest, EQUIP.waist, EQUIP.legs, EQUIP.feet, EQUIP.wrists, EQUIP.hands, EQUIP.finger1, EQUIP.back, EQUIP.mainHand]) {
        expect([l.id, s, filled.has(s)]).toEqual([l.id, s, true]);
      }
      if (m === "tank") expect(l.gear.find((g) => g.slot === EQUIP.offHand)?.subclass).toBe(6);
      if (m === "paladin") expect(l.gear.find((g) => g.slot === EQUIP.mainHand)?.twoHand).toBe(true);
      if (m === "rogue") expect(l.gear.find((g) => g.slot === EQUIP.offHand)?.itemClass).toBe(2);
    }
  });

  test("carries its level's quest spells, key spells, money, bags and supplies", () => {
    for (const [m, l] of all()) {
      const raid = RAID_LOADOUTS[BRACKET_BUILDS[m]];
      expect(l.questSpells.map((q) => q.spell)).toEqual(raid.questSpells.filter((q) => QUEST_SPELL_LEVELS[q.spell]! <= l.level).map((q) => q.spell));
      expect([l.id, l.keySpells.length >= 5]).toEqual([l.id, true]);
      expect([l.id, l.money >= bracketMoney(l.level)]).toEqual([l.id, true]);
      expect(l.bags.length).toBe(4);
      // The raid kit's stocks: 40 food and healing potions, 60 drink and 40 mana potions for the mana users, the rogue's two poisons a stack each.
      const count = (re: RegExp) => l.supplies.filter((s) => re.test(s.name)).map((s) => s.count);
      expect([l.id, l.supplies[0]!.count, count(/Healing Potion/)]).toEqual([l.id, 40, [40]]);
      expect([l.id, count(/Mana Potion/)]).toEqual([l.id, m === "tank" || m === "rogue" ? [] : [40]]);
      if (m === "rogue") expect(count(/Poison/)).toEqual([20, 20]);
      // Every line at its own stack, sixteen slots of the smallest bags left free.
      for (const s of l.supplies) expect([l.id, s.name, Number.isInteger(s.stack) && s.stack >= 1]).toEqual([l.id, s.name, true]);
      expect([l.id, bracketSupplyStacks(l) + BRACKET_BAG_RESERVE <= BRACKET_MIN_BAG_SLOTS]).toEqual([l.id, true]);
    }
    // The warrior's Berserker Stance from 30, the rogue's Poisons from 20: every bracket has both.
    expect(QUEST_SPELL_LEVELS).toEqual({ 71: 10, 355: 10, 7386: 10, 2458: 30, 7328: 12, 5502: 20, 2842: 20 });
    expect(BRACKET_LOADOUTS[30].tank.questSpells.map((q) => q.spell)).toEqual([71, 355, 7386, 2458]);
  });

  test("stages through the member scenario like a raid member: the level, its talents' spellbook rows, the rogue's swords at the cap", () => {
    const spot = (i: number) => ({ map: 0, zone: 1, x: i, y: i, z: 0, o: 0 });
    const base: Scenario = { description: "test", level: 1, position: spot(0), partySpots: Array.from({ length: 5 }, (_, i) => spot(i)) };
    const rogue = BRACKET_LOADOUTS[55].rogue;
    const s = partyScenario(rogue, [1752], base, 55, 3);
    expect([s.level, s.money, s.skills, s.position.x]).toEqual([55, BRACKET_LOADOUTS[55].rogue.money, [43, 633], 3]);
    expect(s.spells).toEqual([201, 1752, 1804, 2842]);
    expect(s.talentSpells).toEqual(rogue.talents.filter((t) => t.spellbook).map((t) => t.spell));
    expect(s.talentSpells).toContain(13877); // Blade Flurry, 20 points into Combat by 55
  });

  test("the rogue picks locks at the level's cap at every bracket, Pick Lock known; no other member carries a practised skill", () => {
    const spot = (i: number) => ({ map: 0, zone: 1, x: i, y: i, z: 0, o: 0 });
    const base: Scenario = { description: "test", level: 1, position: spot(0), partySpots: Array.from({ length: 5 }, (_, i) => spot(i)) };
    for (const [m, l] of all()) {
      expect([l.id, l.practisedSkills]).toEqual([l.id, m === "rogue" ? [LOCKPICKING] : undefined]);
      if (m !== "rogue") continue;
      const s = partyScenario(l, [], base, l.level, 3);
      expect([l.id, s.spells?.includes(1804), s.skills?.includes(633)]).toEqual([l.id, true, true]);
      const cap = l.level * 5;
      expect(buildStatements(7, s).map(renderStatement)).toContain(`REPLACE INTO character_skills (guid, skill, value, max) VALUES (7, 633, ${cap}, ${cap})`);
    }
    // The level-20 and level-24 rogues (the scored Deadmines groups' staging hash) do not move.
    for (const level of [20, 24]) expect(partyScenario(loadoutAt(LOADOUTS.rogue, level), [1804], base, level, 3).skills).toBeUndefined();
    // Pick Lock is learnt at 16: a practised skill above the level is refused.
    expect(validateLoadout({ ...LOADOUTS.rogue, practisedSkills: [LOCKPICKING] }, 15).join()).toMatch(/Lockpicking \(spell 1804\) is learnt at 16, above level 15/);
  });

  test("rides from 70 as a character of its level does: riding 225, a 150% gryphon and its race's ground mount, no Cold Weather Flying; nothing below 70", () => {
    const spot = (i: number) => ({ map: 0, zone: 1, x: i, y: i, z: 0, o: 0 });
    const base: Scenario = { description: "test", level: 1, position: spot(0), partySpots: Array.from({ length: 5 }, (_, i) => spot(i)) };
    for (const [m, l] of all()) {
      if (l.level < RIDING_KIT_LEVEL) expect([l.id, l.riding]).toEqual([l.id, undefined]);
      else expect([l.id, l.riding]).toEqual([l.id, ridingKit(l.level, l.race)!]);
      expect([l.id, validateLoadout(l, l.level)]).toEqual([l.id, []]);
      const s = partyScenario(l, [], base, l.level, LOADOUT_IDS.indexOf(m));
      validateScenario(s);
      expect([l.id, s.riding]).toEqual([l.id, l.level >= RIDING_KIT_LEVEL ? 225 : undefined]);
    }
    expect(BRACKET_LOADOUTS[70].tank.riding).toEqual({
      skill: 225,
      ranks: [
        { spell: 33388, name: "Apprentice Riding" },
        { spell: 33391, name: "Journeyman Riding" },
        { spell: 34090, name: "Expert Riding" },
      ],
      ground: { spell: 23229, name: "Swift Brown Steed" },
      flying: { spell: 32235, name: "Golden Gryphon" },
    });
    expect(kitKeySpells(BRACKET_LOADOUTS[75].healer.riding!)).toEqual([34090, 23238, 32235]);
    const rendered = buildStatements(7, partyScenario(BRACKET_LOADOUTS[70].paladin, [], base, 70, 4)).map(renderStatement);
    // After the cap UPDATE, which would raise a 225 row to 350; and the class mount stays excluded.
    const cap = rendered.indexOf("UPDATE character_skills SET value = 350, max = 350 WHERE guid = 7 AND max > 1 AND max < 300");
    expect(cap).toBeGreaterThan(0);
    expect(rendered.indexOf("REPLACE INTO character_skills (guid, skill, value, max) VALUES (7, 762, 225, 225)")).toBeGreaterThan(cap);
    expect(rendered.join("\n")).not.toMatch(/VALUES \(7, (34091|54197|13820), /);
    // Below 70 nothing is written for riding.
    expect(buildStatements(7, partyScenario(BRACKET_LOADOUTS[65].tank, [], base, 65, 0)).map(renderStatement).join("\n")).not.toMatch(/762|33388/);
  });

  test("never learns a trainer rank past a talent the bracket does not take", () => {
    // The frost mage at 40 holds no Fire talent: Pyroblast rank 2 (12505, needs the talent's 11366) is dropped.
    const mage = BRACKET_LOADOUTS[40].mage;
    const kept = raidTrainerSpells(mage, [{ spell: 116, reqs: [] }, { spell: 12505, reqs: [11366] }, { spell: 11426, reqs: [] }], frameOf(tree(8)));
    expect(kept).toEqual([116, 11426]);
  });
});

describe("the stager at a bracket", () => {
  test("loadoutFor picks the bracket loadout by class at a bracket level, with or without the build's spec", () => {
    for (const level of BRACKET_LEVELS) {
      for (const m of LOADOUT_IDS) {
        const base = LOADOUTS[m];
        expect(loadoutFor({ race: base.race, class: base.class, role: base.partyRole }, level)).toBe(BRACKET_LOADOUTS[level][m]);
        expect(loadoutFor({ race: base.race, class: base.class, role: base.partyRole, spec: BRACKET_LOADOUTS[level][m].spec }, level)).toBe(BRACKET_LOADOUTS[level][m]);
      }
    }
    expect(bracketLoadoutFor({ race: 3, class: 5, role: "healer", spec: "shadow" }, 55)).toMatch(/is the holy build; the member names shadow/);
    expect(bracketLoadoutFor({ race: 1, class: 5, role: "healer" }, 55)).toMatch(/race 3\); the member is race 1/);
    expect(bracketLoadoutFor({ race: 1, class: 1, role: "damage" }, 55)).toMatch(/plays "tank"/);
    expect(bracketLoadoutFor({ race: 1, class: 3, role: "damage" }, 55)).toMatch(/no level 55 loadout for class 3/);
  });

  test("a default request at every bracket passes, and a level between brackets is refused before anything is touched", () => {
    for (const level of BRACKET_LEVELS) expect([level, checkStageRequest(defaultStageRequest({ party: "p", level }))]).toEqual([level, []]);
    for (const level of [25, 31, 56, 79, 81]) expect(checkStageRequest(defaultStageRequest({ party: "p", level })).join("; ")).toMatch(new RegExp(`level ${level}: the loadouts are built for levels 20 and 24, the brackets 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, and 80`));
    expect(isBracketLevel(55)).toBe(true);
    expect(isBracketLevel(24)).toBe(false);
    expect(PARTY_LEVELS).toEqual([20, 24]);
  });

  test("the party-staging smoke's request and members at a bracket dungeon are the bracket's five", () => {
    // Any party dungeon staged at a bracket level: the smoke reads its level and scenario, nothing else of it.
    const dungeon = { ...partyDungeon("moonbrook-mine"), level: 55 };
    const req = smokeRequest("t", {}, dungeon);
    expect(checkStageRequest(req)).toEqual([]);
    const members = membersOf(req);
    expect(members.map((m) => [m.loadout.id, m.level])).toEqual(LOADOUT_IDS.map((m) => [`${m}-55`, 55]));
    expect(members[0]!.loadout).toBe(BRACKET_LOADOUTS[55].tank);
  });
});

describe("the loadouts that were there before the brackets", () => {
  // sha256 of canonicalJson, first 16 hex, taken on the tree before the
  // brackets were added: the level-20 objects, their level-24 extensions, the
  // raid's ten, and each one's member scenario over a fixed trainer list and
  // a fixed base, so neither a loadout nor what the stager writes from it can
  // move for a bracket's sake.
  const h = (v: unknown) => new Bun.CryptoHasher("sha256").update(canonicalJson(v)).digest("hex").slice(0, 16);
  const SYN = [100, 116, 6574, 12505, 8400, 10321, 13820, 34768, 2061];
  const spot = (i: number) => ({ map: 0, zone: 1, x: i, y: i, z: 0, o: 0 });
  const BASE: Scenario = { description: "pin", level: 1, position: spot(0), partySpots: Array.from({ length: 10 }, (_, i) => spot(i)), homebind: { map: 0, zone: 1, x: 0, y: 0, z: 0 } };

  // The raid's ten have since gained the riding kit (`riding.ts`) and the
  // rogue its Lockpicking (`practisedSkills`), and nothing else: without
  // them they are the objects they were.
  const withoutRiding = (l: Loadout): Loadout => {
    const { riding: _riding, practisedSkills: _practised, ...rest } = l;
    return rest;
  };

  test("are unchanged, object for object", () => {
    expect(h(LOADOUT_IDS.map((id) => LOADOUTS[id]))).toBe("13684c307c4a818d");
    expect(h(LOADOUT_IDS.map((id) => loadoutAt(LOADOUTS[id], 24)))).toBe("ad5e00fa83fc17a0");
    expect(h(RAID_LOADOUT_IDS.map((id) => withoutRiding(RAID_LOADOUTS[id])))).toBe("69642582525dc4c7");
    for (const id of RAID_LOADOUT_IDS) expect([id, RAID_LOADOUTS[id].riding]).toEqual([id, ridingKit(80, RAID_LOADOUTS[id].race)!]);
  });

  test("stage the same scenarios they always did", () => {
    expect(h(LOADOUT_IDS.map((id, i) => partyScenario(LOADOUTS[id], SYN, BASE, 20, i)))).toBe("84218c16b23bfcbf");
    expect(h(LOADOUT_IDS.map((id, i) => partyScenario(loadoutAt(LOADOUTS[id], 24), SYN, BASE, 24, i)))).toBe("c443e306331b7a5b");
    expect(h(RAID_LOADOUT_IDS.map((id, i) => partyScenario(withoutRiding(RAID_LOADOUTS[id]), SYN, BASE, 80, i)))).toBe("d422a225b87eb2db");
    // With the kit: the same scenario, its spells added, the riding skill set
    // and the rogue's Lockpicking among its skills, nothing else.
    for (const [i, id] of RAID_LOADOUT_IDS.entries()) {
      const l = RAID_LOADOUTS[id];
      const practised = l.practisedSkills ?? [];
      const { description: _a, spells, riding, skills, ...was } = partyScenario(withoutRiding(l), SYN, BASE, 80, i);
      const { description: _b, spells: now, riding: skill, skills: nowSkills, ...is } = partyScenario(l, SYN, BASE, 80, i);
      expect([id, is, skill, riding]).toEqual([id, was, 300, undefined]);
      expect([id, now]).toEqual([id, [...new Set([...spells!, ...kitSpells(l.riding), ...practised.map((p) => p.spell)])].sort((a, b) => a - b)]);
      const both = [...(skills ?? []), ...practised.map((p) => p.skill)];
      expect([id, nowSkills]).toEqual([id, both.length ? both : undefined]);
    }
  });

  test("are still what loadoutFor answers at 20, 24 and 80", () => {
    for (const id of LOADOUT_IDS) {
      const l = LOADOUTS[id];
      expect(loadoutFor({ race: l.race, class: l.class, role: l.partyRole }, 20)).toBe(l);
      expect(loadoutFor({ race: l.race, class: l.class, role: l.partyRole }, 24)).toBe(l);
      expect(loadoutFor({ race: l.race, class: l.class, role: l.partyRole })).toBe(l);
    }
    for (const id of RAID_LOADOUT_IDS) {
      const r = RAID_LOADOUTS[id];
      expect(loadoutFor({ race: r.race, class: r.class, role: r.partyRole, spec: r.spec }, 80)).toBe(r);
    }
  });
});

describe("the generated tables", () => {
  test("have a set for every bracket and member, and nothing else", () => {
    expect(Object.keys(BRACKET_SETS).map(Number)).toEqual([...BRACKET_LEVELS]);
    for (const level of BRACKET_LEVELS) expect(Object.keys(BRACKET_SETS[level]!).sort()).toEqual([...LOADOUT_IDS].sort());
    expect(Object.keys(BRACKET_WINDOWS).map(Number)).toEqual([...BRACKET_LEVELS]);
  });

  test("the classic windows are the design's item level L-3 to L+2", () => {
    for (const level of BRACKET_LEVELS.filter((l) => l <= 60)) expect(BRACKET_WINDOWS[level]).toEqual([level - 3, level + 2]);
  });

  test("the Burning Crusade windows end at their dungeons' normal blues: 100 at 65, 115 at 70", () => {
    expect([BRACKET_WINDOWS[65], BRACKET_WINDOWS[70]]).toEqual([
      [68, 100],
      [100, 115],
    ]);
    for (const m of Object.keys(BRACKET_SETS[70]!)) {
      const gear = BRACKET_SETS[70]![m]!.gear;
      expect([m, gear.reduce((t, g) => t + g.ilvl, 0) / gear.length >= 110]).toEqual([m, true]);
    }
  });

  test("a reagent is the top rank's: Sacred Candle alone at 70, never the Holy Candle of Prayer of Fortitude's first rank", () => {
    const names = BRACKET_SETS[70]!["healer"]!.supplies.map((s) => s.name);
    expect([names.includes("Sacred Candle"), names.includes("Holy Candle")]).toEqual([true, false]);
    expect(BRACKET_SETS[70]!["healer"]!.supplies.find((s) => s.name === "Sacred Candle")!.count).toBe(100);
  });

  test("the picks at each level are the first level - 9 points of the order", () => {
    for (const [m, l] of all()) {
      const raid = RAID_LOADOUTS[BRACKET_BUILDS[m]];
      const t = tree(raid.class);
      expect(l.talents).toEqual(picksAt(raid.talents, t, talentOrder(raid.talents, t), l.level - 9));
    }
  });
});
