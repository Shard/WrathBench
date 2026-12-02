/**
 * The riding kit: what a staged member at 70 and above rides. Some doors a
 * party is staged at stand off the ground (the Tempest Keep satellites in
 * Netherstorm at 70, Naxxramas over Dragonblight at 80, and others in
 * Northrend), and after a wipe a released member comes back from a
 * graveyard on the ground, so a member who cannot fly cannot get back in. A
 * real character of these levels has flying, and the kit gives it what one
 * would have, at its level:
 *
 * - 70 and 75: Apprentice, Journeyman and Expert Riding (riding 225, Expert
 *   the trainer's at 60), which fly in Outland; no Cold Weather Flying, the
 *   trainer's at 77, so a member at 75 flies in Outland only, as a real one
 *   does. A 150% flying mount: the Golden Gryphon (item 25470, riding 225).
 * - 80: Artisan Riding too (riding 300, the trainer's at 70) and Cold Weather
 *   Flying, which `Player::canFlyInZone` asks for in Northrend (it checks the
 *   spell, `HasSpell(54197)`). A 280% flying mount: the Swift Blue Gryphon
 *   (item 25473, riding 300).
 * - At every kit level an epic ground mount of the member's race, for where
 *   flying is not allowed (Kalimdor, the Eastern Kingdoms, a no-fly area):
 *   the Swift Brown Steed for a Human (18777, riding 150), the Swift Brown
 *   Ram for a Dwarf (18786, riding 150).
 *
 * Below 70 nothing: every door a party is staged at below 70 is on the
 * ground, and the level-20 and level-24 loadouts (the scored Deadmines
 * groups' staging hash) never carry it.
 *
 * Read offline from the pinned core's base world SQL: the riding trainer's
 * `trainer_spell` rows (the four ranks and Cold Weather Flying, their levels
 * and the riding each needs), and the mounts' `item_template` rows (the
 * learned spell is the item's second spell, after the Learning spell 55884;
 * Alliance race mask 1101, no reputation, level and riding requirements
 * every kit meets) and their `npc_vendor` rows (the steeds sold in
 * Stormwind, the rams in Ironforge, the gryphons in Shadowmoon Valley and
 * Dalaran). Plain vendor mounts, not the paladin's class mount, so every
 * member rides alike.
 *
 * How it is staged (`partyScenario`, `buildStatements`): every spell is a
 * `character_spell` row at the all-specs mask, as a trainer's or a mount
 * item's learning leaves it, and the riding skill (SkillLine 762) is its own
 * `character_skills` row at the top rank's value, written after the
 * level-cap UPDATE, which would otherwise raise a 225 row to the level's cap.
 * The core needs no more: casting a mount checks no riding skill in 3.3.5,
 * and each rank's spell sets the skill as it loads (`_addSpell`, the spell's
 * learn-skill node), never lowering it. The lower ranks load superseded and
 * are not sent at login (`addSpell`, `SendInitialSpells`), so the staging
 * smoke looks for the top rank only (`keySpells`).
 */

/** Riding's SkillLine.dbc id. */
export const SKILL_RIDING = 762;

/** A spell the kit stages, with its short name. */
export type KitSpell = { spell: number; name: string };

export type RidingKit = {
  /** Riding (`SKILL_RIDING`) value and max: 75 a rank. */
  skill: number;
  /** The riding ranks up to the kit's, in rank order. */
  ranks: readonly KitSpell[];
  /** Cold Weather Flying, at 80. */
  coldWeather?: KitSpell;
  ground: KitSpell;
  flying: KitSpell;
};

/** The riding trainer's ranks, each with the riding it gives (75 a rank) and the level the trainer teaches it at. */
export const RIDING_RANKS: readonly (KitSpell & { skill: number; level: number })[] = [
  { spell: 33388, name: "Apprentice Riding", skill: 75, level: 20 },
  { spell: 33391, name: "Journeyman Riding", skill: 150, level: 40 },
  { spell: 34090, name: "Expert Riding", skill: 225, level: 60 },
  { spell: 34091, name: "Artisan Riding", skill: 300, level: 70 },
];
/** Cold Weather Flying, the trainer's at 77 (riding 225 first). */
export const COLD_WEATHER_FLYING: KitSpell & { level: number } = { spell: 54197, name: "Cold Weather Flying", level: 77 };

/** The lowest level a staged member carries the kit at. */
export const RIDING_KIT_LEVEL = 70;

/** Each mount's riding and level, from its item (`RequiredSkillRank`, `RequiredLevel`). */
const GOLDEN_GRYPHON = { spell: 32235, name: "Golden Gryphon", skill: 225, level: 60 };
const SWIFT_BLUE_GRYPHON = { spell: 32242, name: "Swift Blue Gryphon", skill: 300, level: 70 };
/** The epic ground mount of each staged race: Human (1) and Dwarf (3). */
const GROUND: Readonly<Record<number, KitSpell & { skill: number; level: number }>> = {
  1: { spell: 23229, name: "Swift Brown Steed", skill: 150, level: 40 },
  3: { spell: 23238, name: "Swift Brown Ram", skill: 150, level: 40 },
};

const strip = ({ spell, name }: KitSpell): KitSpell => ({ spell, name });

/**
 * The kit of a member at `level` of `race`, or undefined below
 * `RIDING_KIT_LEVEL`: riding 225 and a 150% flyer to 79, riding 300, Cold
 * Weather Flying and a 280% flyer at 80. Throws for a race no ground mount is
 * chosen for.
 */
export function ridingKit(level: number, race: number): RidingKit | undefined {
  if (level < RIDING_KIT_LEVEL) return undefined;
  const ground = GROUND[race];
  if (!ground) throw new Error(`no ground mount chosen for race ${race}; the kit has ${Object.keys(GROUND).join(", ")}`);
  const top = level >= 80 ? 4 : 3;
  return {
    skill: RIDING_RANKS[top - 1]!.skill,
    ranks: RIDING_RANKS.slice(0, top).map(strip),
    ...(level >= 80 ? { coldWeather: strip(COLD_WEATHER_FLYING) } : {}),
    ground: strip(ground),
    flying: strip(level >= 80 ? SWIFT_BLUE_GRYPHON : GOLDEN_GRYPHON),
  };
}

/** Every spell the kit writes as a `character_spell` row. */
export function kitSpells(k: RidingKit): number[] {
  return [...k.ranks.map((r) => r.spell), ...(k.coldWeather ? [k.coldWeather.spell] : []), k.ground.spell, k.flying.spell];
}

/** What a client sees of the kit in its login spellbook: the top rank (the lower ones load superseded), Cold Weather Flying, the two mounts. */
export function kitKeySpells(k: RidingKit): number[] {
  return [k.ranks[k.ranks.length - 1]!.spell, ...(k.coldWeather ? [k.coldWeather.spell] : []), k.ground.spell, k.flying.spell];
}

/**
 * Why a member of `level` and `race` carries a kit (or none) that a character
 * of that level could not hold, or nothing: a kit from `RIDING_KIT_LEVEL` and
 * none below it; the ranks the trainer's in order, each at or below the
 * level, and the skill their top one's; Cold Weather Flying only from its
 * level; the ground mount the race's and the flyer a gryphon, each mount's
 * riding and level met.
 */
export function ridingKitProblems(k: RidingKit | undefined, level: number, race: number): string[] {
  if (k === undefined) return level >= RIDING_KIT_LEVEL ? [`a member at ${level} carries no riding kit (every member from ${RIDING_KIT_LEVEL} does)`] : [];
  if (level < RIDING_KIT_LEVEL) return [`a member at ${level} carries a riding kit (none below ${RIDING_KIT_LEVEL})`];
  const out: string[] = [];
  k.ranks.forEach((r, i) => {
    const want = RIDING_RANKS[i];
    if (!want || want.spell !== r.spell) out.push(`riding rank ${i + 1} is ${r.spell}, the trainer's is ${want?.spell ?? "none"}`);
    else if (want.level > level) out.push(`${want.name} is the trainer's at ${want.level}; the member is ${level}`);
  });
  if (k.skill !== k.ranks.length * 75) out.push(`riding ${k.skill} with ${k.ranks.length} ranks (75 a rank)`);
  if (k.coldWeather && (k.coldWeather.spell !== COLD_WEATHER_FLYING.spell || level < COLD_WEATHER_FLYING.level || k.skill < 225)) out.push(`Cold Weather Flying (${k.coldWeather.spell}) needs level ${COLD_WEATHER_FLYING.level} and riding 225`);
  const pools = [
    [k.ground, GROUND[race] ? [GROUND[race]] : [], `race ${race}'s ground mount`],
    [k.flying, [GOLDEN_GRYPHON, SWIFT_BLUE_GRYPHON], "a gryphon of the kit"],
  ] as const;
  for (const [m, pool, what] of pools) {
    const fact = pool.find((x) => x.spell === m.spell);
    if (!fact) out.push(`mount ${m.spell} is not ${what}`);
    else if (fact.skill > k.skill || fact.level > level) out.push(`${fact.name} (${m.spell}) needs riding ${fact.skill} and level ${fact.level}; the member has ${k.skill} at ${level}`);
  }
  return out;
}
