/**
 * The arena loadouts: one side of a 3v3 at level 80, a frost mage, a
 * discipline priest and a rogue, in player-versus-player gear. Both sides of
 * a match stage from the same three, so a match is a mirror.
 *
 * Each is the raid loadout of the same tree (`raid-loadouts.ts`) with its
 * gear replaced: talents, glyphs, trainer spells, supplies, money and riding
 * are the raid's, already checked against the client's tables and the
 * trainers. The gear is what differs a fight: the raid sets carry no
 * resilience, and two of them end each other in a few casts.
 *
 * Gear: the Season 6 sets, item level 226-232, the same tier as the raid
 * sets, so the two differ in kind and not in level. Every slot is a piece
 * with resilience except the second trinket, which is the raid set's own;
 * the first is the Medallion, which breaks loss of control. Facts read from
 * `item_template`, gems and enchants by the raid sets' rules.
 *
 * A member asks for one by its `spec` word (`frost-pvp`), which is a word of
 * its own rather than a second field so that a party definition, the stager
 * and the staging hash carry it with nothing added.
 */

import { EQUIP, RAID_LOADOUTS, type RaidGearLine, type RaidLoadout, type RaidLoadoutId } from "./raid-loadouts";

/** One side of a 3v3, in member order. */
export const PVP_LOADOUT_IDS = ["frostmage-pvp", "discpriest-pvp", "combatrogue-pvp"] as const;
export type PvpLoadoutId = (typeof PVP_LOADOUT_IDS)[number];

export type PvpGearLine = RaidGearLine & { /** Resilience rating (stat type 35). */ resilience?: number };
export type PvpLoadout = Omit<RaidLoadout, "id" | "gear"> & { id: PvpLoadoutId; gear: readonly PvpGearLine[] };

const MAGE_GEAR: readonly PvpGearLine[] = [
  { item: 41946, name: "Furious Gladiator's Silk Cowl", slot: EQUIP.head, itemClass: 4, subclass: 1, inv: 1, ilvl: 232, req: 80, classes: 128, races: 32767, resilience: 64, sockets: [1, 2], socketBonus: 3821, gems: [41285, 40113], enchant: 3820 },
  { item: 42036, name: "Furious Gladiator's Pendant of Dominance", slot: EQUIP.neck, itemClass: 4, subclass: 0, inv: 2, ilvl: 226, req: 80, classes: 262143, races: 32767, resilience: 42, unique: true },
  { item: 41965, name: "Furious Gladiator's Silk Amice", slot: EQUIP.shoulders, itemClass: 4, subclass: 1, inv: 3, ilvl: 232, req: 80, classes: 128, races: 32767, resilience: 60, sockets: [4], socketBonus: 2868, gems: [40155], enchant: 3810 },
  { item: 41953, name: "Furious Gladiator's Silk Raiment", slot: EQUIP.chest, itemClass: 4, subclass: 1, inv: 20, ilvl: 232, req: 80, classes: 128, races: 32767, resilience: 80, sockets: [2, 4], socketBonus: 3307, gems: [40113, 40155], enchant: 3832 },
  { item: 41898, name: "Furious Gladiator's Cord of Dominance", slot: EQUIP.waist, itemClass: 4, subclass: 1, inv: 6, ilvl: 226, req: 80, classes: 400, races: 32767, resilience: 56, sockets: [8], socketBonus: 2872, gems: [40132] },
  { item: 41959, name: "Furious Gladiator's Silk Trousers", slot: EQUIP.legs, itemClass: 4, subclass: 1, inv: 7, ilvl: 232, req: 80, classes: 128, races: 32767, resilience: 80, sockets: [2, 8], socketBonus: 2770, gems: [40113, 40132], enchant: 3721 },
  { item: 41903, name: "Furious Gladiator's Slippers of Dominance", slot: EQUIP.feet, itemClass: 4, subclass: 1, inv: 8, ilvl: 226, req: 80, classes: 400, races: 32767, resilience: 56, sockets: [4], socketBonus: 2878, gems: [40155], enchant: 3826 },
  { item: 41909, name: "Furious Gladiator's Cuffs of Dominance", slot: EQUIP.wrists, itemClass: 4, subclass: 1, inv: 9, ilvl: 226, req: 80, classes: 400, races: 32767, resilience: 42, enchant: 2332 },
  { item: 41971, name: "Furious Gladiator's Silk Handguards", slot: EQUIP.hands, itemClass: 4, subclass: 1, inv: 10, ilvl: 232, req: 80, classes: 128, races: 32767, resilience: 47, sockets: [8], socketBonus: 3198, gems: [40132], enchant: 3246 },
  { item: 42116, name: "Furious Gladiator's Band of Dominance", slot: EQUIP.finger1, itemClass: 4, subclass: 0, inv: 11, ilvl: 226, req: 80, classes: 262143, races: 32767, resilience: 42, unique: true },
  { item: 48999, name: "Titan-Forged Band of Ascendancy", slot: EQUIP.finger2, itemClass: 4, subclass: 0, inv: 11, ilvl: 226, req: 80, classes: 262143, races: 32767, resilience: 42, unique: true },
  { item: 42124, name: "Medallion of the Alliance", slot: EQUIP.trinket1, itemClass: 4, subclass: 0, inv: 12, ilvl: 226, req: 80, classes: 262143, races: 1101, flags2: 2, resilience: 108, unique: true },
  { item: 45466, name: "Scale of Fates", slot: EQUIP.trinket2, itemClass: 4, subclass: 0, inv: 12, ilvl: 226, req: 80, classes: 262143, races: 32767, unique: true },
  { item: 42069, name: "Furious Gladiator's Cloak of Dominance", slot: EQUIP.back, itemClass: 4, subclass: 1, inv: 16, ilvl: 226, req: 80, classes: 262143, races: 32767, resilience: 42, unique: true, enchant: 3831 },
  { item: 42364, name: "Furious Gladiator's Battle Staff", slot: EQUIP.mainHand, twoHand: true, itemClass: 2, subclass: 10, inv: 17, ilvl: 232, req: 80, classes: -1, races: -1, resilience: 86, sockets: [2, 8], socketBonus: 3602, gems: [40113, 40132], enchant: 3854 },
  { item: 42503, name: "Furious Gladiator's Touch of Defeat", slot: EQUIP.ranged, itemClass: 2, subclass: 19, inv: 26, ilvl: 232, req: 80, classes: -1, races: -1, resilience: 24 },
];

const PRIEST_GEAR: readonly PvpGearLine[] = [
  { item: 41854, name: "Furious Gladiator's Mooncloth Hood", slot: EQUIP.head, itemClass: 4, subclass: 1, inv: 1, ilvl: 232, req: 80, classes: 16, races: 32767, resilience: 64, sockets: [1, 2], socketBonus: 3352, gems: [41401, 40113], enchant: 3819 },
  { item: 42039, name: "Furious Gladiator's Pendant of Deliverance", slot: EQUIP.neck, itemClass: 4, subclass: 0, inv: 2, ilvl: 226, req: 80, classes: 262143, races: 32767, resilience: 42, unique: true },
  { item: 41869, name: "Furious Gladiator's Mooncloth Mantle", slot: EQUIP.shoulders, itemClass: 4, subclass: 1, inv: 3, ilvl: 232, req: 80, classes: 16, races: 32767, resilience: 60, sockets: [4], socketBonus: 2890, gems: [40155], enchant: 3809 },
  { item: 41859, name: "Furious Gladiator's Mooncloth Robe", slot: EQUIP.chest, itemClass: 4, subclass: 1, inv: 20, ilvl: 232, req: 80, classes: 16, races: 32767, resilience: 80, sockets: [2, 4], socketBonus: 3600, gems: [40113, 40155], enchant: 3832 },
  { item: 41881, name: "Furious Gladiator's Cord of Salvation", slot: EQUIP.waist, itemClass: 4, subclass: 1, inv: 6, ilvl: 226, req: 80, classes: 400, races: 32767, resilience: 56, sockets: [8], socketBonus: 2872, gems: [40133] },
  { item: 41864, name: "Furious Gladiator's Mooncloth Leggings", slot: EQUIP.legs, itemClass: 4, subclass: 1, inv: 7, ilvl: 232, req: 80, classes: 16, races: 32767, resilience: 80, sockets: [2, 8], socketBonus: 2770, gems: [40113, 40133], enchant: 3719 },
  { item: 41885, name: "Furious Gladiator's Slippers of Salvation", slot: EQUIP.feet, itemClass: 4, subclass: 1, inv: 8, ilvl: 226, req: 80, classes: 400, races: 32767, resilience: 56, sockets: [4], socketBonus: 2878, gems: [40155], enchant: 3232 },
  { item: 41893, name: "Furious Gladiator's Cuffs of Salvation", slot: EQUIP.wrists, itemClass: 4, subclass: 1, inv: 9, ilvl: 226, req: 80, classes: 400, races: 32767, resilience: 42, enchant: 2332 },
  { item: 41874, name: "Furious Gladiator's Mooncloth Gloves", slot: EQUIP.hands, itemClass: 4, subclass: 1, inv: 10, ilvl: 232, req: 80, classes: 16, races: 32767, resilience: 47, sockets: [8], socketBonus: 2890, gems: [40133], enchant: 3246 },
  { item: 42116, name: "Furious Gladiator's Band of Dominance", slot: EQUIP.finger1, itemClass: 4, subclass: 0, inv: 11, ilvl: 226, req: 80, classes: 262143, races: 32767, resilience: 42, unique: true },
  { item: 48999, name: "Titan-Forged Band of Ascendancy", slot: EQUIP.finger2, itemClass: 4, subclass: 0, inv: 11, ilvl: 226, req: 80, classes: 262143, races: 32767, resilience: 42, unique: true },
  { item: 42124, name: "Medallion of the Alliance", slot: EQUIP.trinket1, itemClass: 4, subclass: 0, inv: 12, ilvl: 226, req: 80, classes: 262143, races: 1101, flags2: 2, resilience: 108, unique: true },
  { item: 45466, name: "Scale of Fates", slot: EQUIP.trinket2, itemClass: 4, subclass: 0, inv: 12, ilvl: 226, req: 80, classes: 262143, races: 32767, unique: true },
  { item: 42073, name: "Furious Gladiator's Cloak of Deliverance", slot: EQUIP.back, itemClass: 4, subclass: 1, inv: 16, ilvl: 226, req: 80, classes: 262143, races: 32767, resilience: 42, unique: true, enchant: 3831 },
  { item: 42385, name: "Furious Gladiator's Energy Staff", slot: EQUIP.mainHand, twoHand: true, itemClass: 2, subclass: 10, inv: 17, ilvl: 232, req: 80, classes: -1, races: -1, resilience: 86, sockets: [2, 8], socketBonus: 3602, gems: [40113, 40133], enchant: 3854 },
  { item: 42514, name: "Furious Gladiator's Baton of Light", slot: EQUIP.ranged, itemClass: 2, subclass: 19, inv: 26, ilvl: 232, req: 80, classes: -1, races: -1, resilience: 24 },
];

const ROGUE_GEAR: readonly PvpGearLine[] = [
  { item: 41672, name: "Furious Gladiator's Leather Helm", slot: EQUIP.head, itemClass: 4, subclass: 2, inv: 1, ilvl: 232, req: 80, classes: 8, races: -1, resilience: 64, sockets: [1, 2], socketBonus: 3314, gems: [41398, 40112], enchant: 3817 },
  { item: 42034, name: "Furious Gladiator's Pendant of Triumph", slot: EQUIP.neck, itemClass: 4, subclass: 0, inv: 2, ilvl: 226, req: 80, classes: 262143, races: 32767, resilience: 42, unique: true },
  { item: 41683, name: "Furious Gladiator's Leather Spaulders", slot: EQUIP.shoulders, itemClass: 4, subclass: 2, inv: 3, ilvl: 232, req: 80, classes: 8, races: -1, resilience: 60, sockets: [4], socketBonus: 2952, gems: [40148], enchant: 3808 },
  { item: 41650, name: "Furious Gladiator's Leather Tunic", slot: EQUIP.chest, itemClass: 4, subclass: 2, inv: 5, ilvl: 232, req: 80, classes: 8, races: -1, resilience: 80, sockets: [2, 4], socketBonus: 3600, gems: [40112, 40148], enchant: 3832 },
  { item: 41832, name: "Furious Gladiator's Belt of Triumph", slot: EQUIP.waist, itemClass: 4, subclass: 2, inv: 6, ilvl: 226, req: 80, classes: 1032, races: 32767, resilience: 56, sockets: [8], socketBonus: 2877, gems: [40130] },
  { item: 41655, name: "Furious Gladiator's Leather Legguards", slot: EQUIP.legs, itemClass: 4, subclass: 2, inv: 7, ilvl: 232, req: 80, classes: 8, races: -1, resilience: 80, sockets: [2, 8], socketBonus: 3355, gems: [40112, 40130], enchant: 3823 },
  { item: 41836, name: "Furious Gladiator's Boots of Triumph", slot: EQUIP.feet, itemClass: 4, subclass: 2, inv: 8, ilvl: 226, req: 80, classes: 1032, races: 32767, resilience: 56, sockets: [4], socketBonus: 2878, gems: [40148], enchant: 3826 },
  { item: 41840, name: "Furious Gladiator's Armwraps of Triumph", slot: EQUIP.wrists, itemClass: 4, subclass: 2, inv: 9, ilvl: 226, req: 80, classes: 1032, races: 32767, resilience: 41, enchant: 3845 },
  { item: 41767, name: "Furious Gladiator's Leather Gloves", slot: EQUIP.hands, itemClass: 4, subclass: 2, inv: 10, ilvl: 232, req: 80, classes: 8, races: -1, resilience: 47, sockets: [8], socketBonus: 2874, gems: [40130], enchant: 1603 },
  { item: 42117, name: "Furious Gladiator's Band of Triumph", slot: EQUIP.finger1, itemClass: 4, subclass: 0, inv: 11, ilvl: 226, req: 80, classes: 262143, races: 32767, resilience: 42, unique: true },
  { item: 49000, name: "Titan-Forged Band of Victory", slot: EQUIP.finger2, itemClass: 4, subclass: 0, inv: 11, ilvl: 226, req: 80, classes: 262143, races: 32767, resilience: 42, unique: true },
  { item: 42124, name: "Medallion of the Alliance", slot: EQUIP.trinket1, itemClass: 4, subclass: 0, inv: 12, ilvl: 226, req: 80, classes: 262143, races: 1101, flags2: 2, resilience: 108, unique: true },
  { item: 46038, name: "Dark Matter", slot: EQUIP.trinket2, itemClass: 4, subclass: 0, inv: 12, ilvl: 226, req: 80, classes: 262143, races: 32767, unique: true },
  { item: 42074, name: "Furious Gladiator's Cloak of Triumph", slot: EQUIP.back, itemClass: 4, subclass: 1, inv: 16, ilvl: 226, req: 80, classes: 262143, races: 32767, resilience: 42, unique: true, enchant: 1099 },
  { item: 42286, name: "Furious Gladiator's Slicer", slot: EQUIP.mainHand, itemClass: 2, subclass: 7, inv: 13, ilvl: 232, req: 80, classes: -1, races: -1, resilience: 34, sockets: [8], socketBonus: 2936, gems: [40130], enchant: 3789 },
  { item: 42291, name: "Furious Gladiator's Quickblade", slot: EQUIP.offHand, itemClass: 2, subclass: 7, inv: 22, ilvl: 232, req: 80, classes: -1, races: -1, resilience: 34, enchant: 3789 },
  { item: 42451, name: "Furious Gladiator's War Edge", slot: EQUIP.ranged, itemClass: 2, subclass: 16, inv: 25, ilvl: 232, req: 80, classes: -1, races: -1, resilience: 25 },
];

const pvp = (id: PvpLoadoutId, spec: PvpLoadout["spec"], of: RaidLoadoutId, gear: readonly PvpGearLine[]): PvpLoadout => {
  const raid = RAID_LOADOUTS[of];
  return { ...raid, id, spec, label: raid.label.replace(/\)$/, ", PvP)"), gear };
};

export const PVP_LOADOUTS: Readonly<Record<PvpLoadoutId, PvpLoadout>> = {
  "frostmage-pvp": pvp("frostmage-pvp", "frost-pvp", "frostmage", MAGE_GEAR),
  "discpriest-pvp": pvp("discpriest-pvp", "discipline-pvp", "discpriest", PRIEST_GEAR),
  "combatrogue-pvp": pvp("combatrogue-pvp", "combat-pvp", "combatrogue", ROGUE_GEAR),
};

/** The arena loadout for a class and spec word, or undefined. */
export function pvpLoadoutOf(cls: number, spec: string): PvpLoadout | undefined {
  return Object.values(PVP_LOADOUTS).find((l) => l.class === cls && l.spec === spec);
}

/** A set's resilience rating, from the gear alone. */
export function gearResilience(l: Pick<PvpLoadout, "gear">): number {
  return l.gear.reduce((n, g) => n + (g.resilience ?? 0), 0);
}
