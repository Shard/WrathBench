/**
 * The levelling brackets: the level-20 party's five (a Human Warrior tank, a
 * Dwarf Priest healer, a Human Mage, a Human Rogue and a Dwarf Paladin, the
 * same races, classes and roles) staged at 30, 35, 40, 45, 50, 55, 60, 65, 70
 * or 75, so a party can be staged outside any classic or Burning Crusade
 * dungeon at its level. Data and the pure checks over it; `loadouts.ts`
 * dispatches to it (`loadoutFor` at a bracket level) and the stager puts a
 * character into one exactly as it does a raid member, at the bracket's level.
 * The level-20, level-24 and level-80 loadouts are untouched by it.
 *
 * Each bracket loadout is built from two halves:
 *
 * - Its class and role's raid loadout (`BRACKET_BUILDS`: Protection warrior,
 *   Holy priest, Frost mage, Combat rogue, Retribution paladin): the class
 *   trainer, the paladin's learn-effect and class-mount exclusions, the rogue's
 *   One-Handed Swords (a weapon master's, staged at the level's cap), and
 *   the talents: the first `level - 9` points of the 71-point build, main
 *   tree first, in an order legal at every step (`brackets.ts`, proved
 *   against Talent.dbc's rules as `bracket-data.ts` commits them). Spells
 *   are the trainer's up to the level, read at staging time and dropped past
 *   a talent rank the bracket does not take, as the raid's are
 *   (`raidTrainerSpells`), plus the class quests' spells from the level
 *   their quest is taken at (`QUEST_SPELL_LEVELS`: the warrior's Defensive
 *   Stance, Taunt and Sunder Armor at 10 and Berserker Stance at 30, the
 *   paladin's Redemption and Sense Undead, the rogue's Poisons). Plate Mail
 *   is the warrior and paladin trainers' at 40; every weapon skill the
 *   character has is set to five times the level (`maxSkills`).
 * - The generated tables (`bracket-data.ts`, from
 *   `gen-bracket-loadouts.ts` over the pinned core's base world SQL and the
 *   client's DBC files): gear, key spells, bags and supplies per bracket.
 *
 * The gear, per slot the best by the role's stat weights (printed in the
 * generated file's header; the classic pieces' equip effects, attack power,
 * spell damage, healing, hit and the like, read from Spell.dbc, count with
 * the item's own stats; melee weapons by their DPS) among the pieces that are:
 *
 * - uncommon or rare, without a random property or suffix, wearable at the
 *   level (`RequiredLevel` at most the bracket);
 * - in the bracket's item level window, typical(r) the median item level of
 *   a green or blue of required level r (`BRACKET_WINDOWS`). Through the
 *   classic levels (30 to 60) what a player three to eight levels below it
 *   wears, [typical(L-8), typical(L-3)]: item level L-3 to L+2, the design's
 *   window, a few item levels under the blues of the classic dungeons staged
 *   there (Zul'Farrak's 48 at 45, Blackrock Depths' 55 at 55). From 65, what
 *   a player zero to five levels below it wears, [typical(L-5), typical(L)]:
 *   across the Burning Crusade item levels climb three a level, so the
 *   classic lag left the level-70 party at item level 91-106, a tier under
 *   its dungeons' normal blues (112-115); the window now ends at them (115
 *   at 70, 100 at 65, where the dungeons drop 88-100). The window follows
 *   the required level rather than an item level offset, since a level-70
 *   green is item level 115;
 * - its class and race's (`AllowableClass`, `AllowableRace`), never
 *   Horde-only, and its class's armour type: cloth, leather, mail, and plate
 *   for the warrior and paladin from 40 (mail where a slot has no plate);
 *   weapons of a skill the character holds (the raid table, `PROFICIENCY`):
 *   the tank a one-hander and a shield, the paladin a two-hander and a
 *   libram, the rogue two one-handers of daggers or swords, the mage a
 *   staff, the priest a staff or a mace with a held off-hand item;
 * - obtainable by an Alliance player of that race and class: a reward of a
 *   quest it can take by the bracket (race, class and minimum level, not
 *   disabled, asking for no profession skill or faction standing, offered by
 *   an object or by a spawned creature that is neither hostile to the
 *   Alliance nor of the Horde alone), or a drop of a
 *   creature or a chest spawned outside a raid, battleground or arena, loot
 *   references followed; never one needing a profession, a spell, honor,
 *   reputation, a map, an area, a holiday, a duration or a limit category.
 *   `source` names one quest, creature or chest it comes from;
 * - no two the same item. A slot with nothing that qualifies stays empty
 *   (`empty`); a trinket with no stat the role scores does too.
 *
 * No gems, enchants or glyphs below 80: a levelling character rarely has
 * them, and a glyph slot's level and the raid glyphs' would need their own
 * rules.
 *
 * From 70 a member also rides and flies as a character of its level does
 * (`riding.ts`): Expert Riding (riding 225) with the ranks before it, a 150%
 * gryphon and its race's epic ground mount, at 70 and 75 alike. The Tempest
 * Keep doors at 70 float over Netherstorm, and a wipe sends the party to a
 * graveyard below. No Cold Weather Flying (the trainer's at 77), so a member
 * at 75 flies in Outland only, as a real one does.
 *
 * The rogue's Lockpicking stands at the level's cap, the raid rogue's
 * `practisedSkills` (`LOCKPICKING`), as a rogue who picked locks on the way
 * up has it.
 *
 * Money and supplies, at the raid kit's stocks (`raid-loadouts.ts`) so a
 * four-hour run with wipes does not run dry: ten full repairs of the set at a
 * vendor's price (`Player::DurabilityRepair` over DurabilityCosts.dbc and
 * DurabilityQuality.dbc, the raid kit's 1000 gold being ten of its dearest
 * set's), never under `bracketMoney`; four bags of the level's tailored
 * cloth; 40 food and (for the mana users) 60 drink of the best level a
 * vendor sells at the bracket; 40 healing potions and (mana users) 40 mana
 * potions of the level; the rogue's Instant and Deadly Poison of the highest
 * rank it may apply, a stack each (an hour a weapon, kept through death);
 * and a hundred, at most five stacks, of each vendor reagent the top rank of
 * a spell it knows consumes (a group buff is cast again after every wipe).
 * Every line carries its stack, and the supplies leave sixteen slots of the
 * bags free, as the raid kit's do. The stager clears what character
 * creation left in the bags (`starterLeftovers`, `stage-party.ts`).
 */

import type { Loadout, LoadoutId, PartyRoleWord, StockLine, TalentPick, WeaponSkill } from "./loadouts";
import type { PartySpec } from "../../runner/src/party";
import { BRACKET_BUILDS, BRACKET_LEVELS, bracketMoney, isBracketLevel, picksAt, talentOrder, type BracketLevel } from "./brackets";
import { BRACKET_SETS, QUEST_SPELL_LEVELS, TALENT_TREES } from "./bracket-data";
import { EQUIP, PROFICIENCY, RAID_LOADOUTS, type RaidGearLine } from "./raid-loadouts";
import { ridingKit } from "./riding";

/** A bracket piece: the raid piece's `item_template` facts, and one place it comes from. */
export type BracketGearLine = Pick<RaidGearLine, "item" | "name" | "slot" | "twoHand" | "itemClass" | "subclass" | "inv" | "ilvl" | "req" | "classes" | "races" | "flags2"> & {
  source: { quest?: number; creature?: number; object?: number };
};

/** A supply line with its `item_template.stackable`, so a set's bag slots can be counted. */
export type BracketStockLine = StockLine & { stack: number };

/** One member's generated half at one bracket. */
export type BracketSet = {
  gear: readonly BracketGearLine[];
  /** Equipment slots nothing in the window fills. */
  empty: readonly number[];
  keySpells: readonly number[];
  bags: readonly StockLine[];
  supplies: readonly BracketStockLine[];
  /** Copper: ten full repairs of the set, at least `bracketMoney`. */
  money: number;
  /** Health, mana and armour from base stats, race and gear, talents and buffs aside: for a reader judging the set. */
  estimate: { health: number; mana: number; armor: number };
};

/** A bracket loadout's id: the level-20 loadout's and the level, `tank-55`. */
export type BracketLoadoutId = `${LoadoutId}-${BracketLevel}`;

/** A bracket loadout: a loadout with its tree, its one level and its own money. */
export type BracketLoadout = Omit<Loadout, "id" | "spec" | "level" | "gear" | "supplies" | "money"> & {
  id: BracketLoadoutId;
  spec: PartySpec;
  level: BracketLevel;
  gear: readonly BracketGearLine[];
  supplies: readonly BracketStockLine[];
  money: number;
};

export { bracketMoney };

const LOADOUT_IDS = Object.keys(BRACKET_BUILDS) as LoadoutId[];

function build(member: LoadoutId, level: BracketLevel): BracketLoadout {
  const raid = RAID_LOADOUTS[BRACKET_BUILDS[member]];
  const set = BRACKET_SETS[level]?.[member];
  if (!set) throw new Error(`no generated set for ${member} at ${level}`);
  const tree = TALENT_TREES[raid.class];
  if (!tree) throw new Error(`no talent rules for class ${raid.class}`);
  const talents: TalentPick[] = picksAt(raid.talents, tree, talentOrder(raid.talents, tree), level - 9);
  const weaponSkills: readonly WeaponSkill[] = raid.weaponSkills ?? [];
  const practisedSkills = raid.practisedSkills ?? [];
  // From 70 the level's riding kit (riding 225 and a 150% gryphon at 70 and 75), not the raid's level-80 one.
  const riding = ridingKit(level, raid.race);
  return {
    id: `${member}-${level}`,
    spec: raid.spec,
    level,
    partyRole: raid.partyRole as PartyRoleWord,
    race: raid.race,
    class: raid.class,
    label: raid.label,
    namePrefix: raid.namePrefix,
    trainerId: raid.trainerId,
    questSpells: raid.questSpells.filter((q) => (QUEST_SPELL_LEVELS[q.spell] ?? Infinity) <= level),
    ...(raid.trainerLearns ? { trainerLearns: raid.trainerLearns } : {}),
    ...(raid.trainerExclude ? { trainerExclude: raid.trainerExclude } : {}),
    keySpells: set.keySpells,
    talents,
    gear: set.gear,
    bags: set.bags,
    supplies: set.supplies,
    money: set.money,
    ...(weaponSkills.length ? { weaponSkills } : {}),
    ...(practisedSkills.length ? { practisedSkills } : {}),
    ...(riding ? { riding } : {}),
  };
}

/** Every bracket's five, by level and the level-20 loadout id. */
export const BRACKET_LOADOUTS: Readonly<Record<BracketLevel, Readonly<Record<LoadoutId, BracketLoadout>>>> = Object.fromEntries(
  BRACKET_LEVELS.map((level) => [level, Object.fromEntries(LOADOUT_IDS.map((m) => [m, build(m, level)]))]),
) as Record<BracketLevel, Record<LoadoutId, BracketLoadout>>;

/** Whether a loadout is a bracket's (it carries a bracket level). */
export function isBracketLoadout(l: Pick<Loadout, "level">): boolean {
  return l.level !== undefined && isBracketLevel(l.level);
}

/**
 * The bracket loadout for a member at a bracket level, or why there is none:
 * keyed by class (one of each in the party), the race and role word the
 * level-20 party's, and a spec, when the member names one, the build's own.
 */
export function bracketLoadoutFor(member: { race: number; class: number; role?: string | undefined; spec?: string | undefined }, level: BracketLevel): BracketLoadout | string {
  const l = Object.values(BRACKET_LOADOUTS[level]).find((x) => x.class === member.class);
  if (!l) return `no level ${level} loadout for class ${member.class}; the brackets stage ${Object.values(BRACKET_LOADOUTS[level]).map((x) => `${x.label} (race ${x.race}, class ${x.class})`).join(", ")}`;
  if (l.race !== member.race) return `the level ${level} class ${member.class} loadout is a ${l.label} (race ${l.race}); the member is race ${member.race}`;
  if (l.partyRole !== member.role) return `the level ${level} ${l.label} loadout plays "${l.partyRole}"; the member's role is "${member.role}"`;
  if (member.spec !== undefined && member.spec !== l.spec) return `the level ${level} ${l.label} loadout is the ${l.spec} build; the member names ${member.spec}`;
  return l;
}

/** The InventoryTypes each equipment slot takes (the raid's table). */
const SLOT_TAKES: Readonly<Record<number, readonly number[]>> = {
  [EQUIP.head]: [1],
  [EQUIP.neck]: [2],
  [EQUIP.shoulders]: [3],
  [EQUIP.chest]: [5, 20],
  [EQUIP.waist]: [6],
  [EQUIP.legs]: [7],
  [EQUIP.feet]: [8],
  [EQUIP.wrists]: [9],
  [EQUIP.hands]: [10],
  [EQUIP.finger1]: [11],
  [EQUIP.finger2]: [11],
  [EQUIP.trinket1]: [12],
  [EQUIP.trinket2]: [12],
  [EQUIP.back]: [16],
  [EQUIP.mainHand]: [13, 17, 21],
  [EQUIP.offHand]: [13, 14, 22, 23],
  [EQUIP.ranged]: [15, 25, 26, 28],
};
/** Plate Mail, the warrior and paladin trainers' at 40. */
export const PLATE_LEVEL = 40;

/**
 * Why a bracket set would not be worn as staged, or nothing: the checks
 * `Player::CanUseItem` and `CanEquipItem` make, as `raidGearProblems` makes
 * them at 80, at the bracket's level: the level, class and race masks,
 * never Horde-only, the armour type and weapon skill the character holds at
 * that level (plate from 40), the slot's inventory type, a one-hander in the
 * off hand only with Dual Wield, the two-hander alone, no item twice, and
 * the class's armour type on every armour slot.
 */
export function bracketGearProblems(l: BracketLoadout): string[] {
  const out: string[] = [];
  const prof = PROFICIENCY[l.class];
  if (!prof) return [`${l.id}: no proficiency table for class ${l.class}`];
  const armor = prof.armor.filter((a) => a !== 4 || l.level >= PLATE_LEVEL);
  for (const g of l.gear) {
    const what = `${l.id}: ${g.name} (${g.item})`;
    if (g.req > l.level) out.push(`${what} needs level ${g.req}`);
    if (g.classes !== -1 && g.classes !== 0 && (g.classes & (1 << (l.class - 1))) === 0) out.push(`${what} is not for class ${l.class} (AllowableClass ${g.classes})`);
    if (g.races !== -1 && g.races !== 0 && (g.races & (1 << (l.race - 1))) === 0) out.push(`${what} is not for race ${l.race} (AllowableRace ${g.races})`);
    if (((g.flags2 ?? 0) & 1) !== 0) out.push(`${what} is Horde-only; the party is Alliance`);
    if (g.itemClass === 4 && !armor.includes(g.subclass)) out.push(`${what}: armor subclass ${g.subclass} is not a class ${l.class} proficiency at ${l.level}`);
    if (g.itemClass === 2 && !prof.weapons.includes(g.subclass) && !(l.weaponSkills ?? []).some((w) => w.subclass === g.subclass)) out.push(`${what}: weapon subclass ${g.subclass} is not a class ${l.class} skill`);
    if (g.itemClass !== 2 && g.itemClass !== 4) out.push(`${what}: item class ${g.itemClass} is not worn`);
    if (!(SLOT_TAKES[g.slot] ?? []).includes(g.inv)) out.push(`${what}: inventory type ${g.inv} does not go in slot ${g.slot}`);
    if (g.slot === EQUIP.offHand && g.inv === 13 && !prof.dualWield) out.push(`${what}: a one-hander in the off hand needs Dual Wield`);
    if ((g.inv === 17) !== (g.twoHand === true)) out.push(`${what}: twoHand must mark exactly the two-handers`);
    if (!g.source.quest && !g.source.creature && !g.source.object) out.push(`${what}: no source`);
  }
  const items = l.gear.map((g) => g.item);
  for (const dup of new Set(items.filter((x, i) => items.indexOf(x) !== i))) out.push(`${l.id}: item ${dup} twice`);
  if (l.gear.some((g) => g.twoHand) && l.gear.some((g) => g.slot === EQUIP.offHand)) out.push(`${l.id}: a two-hander and an off hand`);
  return out;
}

/** Bag slots a set's supplies take: each line at its item's own stack. */
export function bracketSupplyStacks(l: Pick<BracketLoadout, "supplies">): number {
  return l.supplies.reduce((t, s) => t + Math.ceil(s.count / s.stack), 0);
}
/** The fewest slots a bracket's backpack and four bags hold: four Mageweave Bags' 12 each, the lowest brackets' (`bags` in the generator). */
export const BRACKET_MIN_BAG_SLOTS = 16 + 4 * 12;
/** Slots kept free of supplies, as the raid kit keeps them (`RAID_BAG_RESERVE`). */
export const BRACKET_BAG_RESERVE = 16;
