/**
 * What the dungeon generator (`generate.ts`) cannot derive, by instance, and
 * why: the registry id, the scenario's name, the place phrases the objective
 * and question use, which entrance where there are several, the bosses whose
 * kill is not how their encounter is credited, the bosses off the route, and
 * what to tell the operator about an end. Everything else is read from the
 * pinned core and the client's DBC, so a regeneration is repeatable and a
 * core bump shows as a diff. Ids, coordinates and short proper names only.
 *
 * Normal difficulty only, for now (operator, 2026-12-02): every instance here
 * is generated at its 5-player or 10-player normal mode. Left out on purpose,
 * because nothing on their route ends on a kill the way these do or the
 * operator held them back: the Culling of Stratholme, Halls of Reflection,
 * the Oculus, Trial of the Champion, Pit of Saron, the Eye of Eternity,
 * Ulduar, the Vault of Archavon, and everything below level 80.
 */

export type DungeonOverride = {
  /** The registry id, and the campaign id its probe is published under. */
  id: string;
  /** The instance map. */
  map: number;
  /** The fixture scenario that stages its party (`infra/fixtures/scenarios/<staged>.json`). */
  staged: string;
  /** Where the group stands, for the objective: "The party stands <place>, a few yards from the portal …". */
  place: string;
  /** Where it walks from, for the question: "walk from <from> into …". */
  from: string;
  /** The entrance trigger, where more than one leads in; the generator refuses to pick. */
  entrance?: { trigger: number; why: string };
  /**
   * An encounter credited by spell (instance_encounters creditType 1) whose
   * boss still dies to the party: the creature to count its kill by, read
   * from the instance script.
   */
  credit?: readonly { encounter: number; entry: number; why: string }[];
  /** Encounters left off the boss list, replaced by `extra` or by nothing. */
  skip?: readonly { encounter: number; why: string }[];
  /** Bosses that are no encounter of the map's own, each placed before `before` (an entry on the list), all optional. */
  extra?: readonly { entry: number; before: number; why: string }[];
  /** Encounter bosses off the route to the end. */
  optional?: readonly { entry: number; why: string }[];
  /** Notes for the registry and the campaign on what could break a kill end, read from the scripts. */
  notes?: readonly string[];
};

/**
 * Where every generated scenario's members hearth: the game_tele point named
 * Dalaran, the one city every Northrend instance is a flight or a portal
 * from. Its area is AreaTable 4395, Dalaran, by hand: the city floats over
 * Crystalsong Forest, so the terrain grid under it names a forest subzone,
 * and the client shows the bind's area as the hearthstone's.
 */
export const HOMEBIND = { tele: "Dalaran", area: 4395 } as const;

export const OVERRIDES: readonly DungeonOverride[] = [
  {
    id: "utgarde-keep",
    map: 574,
    staged: "howling-fjord-keep",
    place: "in the Howling Fjord",
    from: "the Howling Fjord",
    notes: [
      "Ingvar the Plunderer is fought twice: the first defeat is held at 1 health by the script (boss_ingvar_the_plunderer.cpp DamageTaken) and he rises with the same entry, so only the second is a kill.",
      "Skarvald and Dalronn are credited by Dalronn's kill (24201).",
    ],
  },
  { id: "nexus", map: 576, staged: "coldarra-nexus", place: "in Coldarra, the Borean Tundra", from: "Coldarra" },
  { id: "azjol-nerub", map: 601, staged: "narjun-azjol", place: "in the Pit of Narjun, Dragonblight", from: "the Pit of Narjun" },
  { id: "ahnkahet", map: 619, staged: "narjun-ahnkahet", place: "in the Pit of Narjun, Dragonblight", from: "the Pit of Narjun" },
  {
    id: "draktharon-keep",
    map: 600,
    staged: "grizzly-draktharon",
    place: "in the Grizzly Hills",
    from: "the Grizzly Hills",
    credit: [
      {
        encounter: 375,
        entry: 26632,
        why: "The Prophet Tharon'ja's encounter is credited by spell 61863, which he casts on himself from JustDied (boss_tharon_ja.cpp): he dies first, so his kill is in the kill log before the credit.",
      },
    ],
  },
  {
    id: "violet-hold",
    map: 608,
    staged: "dalaran-hold",
    place: "in Dalaran",
    from: "Dalaran",
    skip: [
      { encounter: 541, why: "the first prisoner is drawn at random from six (instance_violet_hold.cpp urand(BOSS_MORAGG, BOSS_ZURAMAT)); instance_encounters names only Erekem" },
      { encounter: 543, why: "the second prisoner is drawn from the same six; instance_encounters names only Moragg" },
    ],
    extra: [
      { entry: 29266, before: 31134, why: "Xevozz, one of the six prisoners" },
      { entry: 29312, before: 31134, why: "Lavanthor, one of the six prisoners" },
      { entry: 29313, before: 31134, why: "Ichoron, one of the six prisoners" },
      { entry: 29314, before: 31134, why: "Zuramat the Obliterator, one of the six prisoners" },
      { entry: 29315, before: 31134, why: "Erekem, one of the six prisoners" },
      { entry: 29316, before: 31134, why: "Moragg, one of the six prisoners" },
    ],
    notes: ["Two of the six prisoners are released in a run, so all six are optional and only Cyanigosa is on the route; the waves start at Lieutenant Sinclari's word."],
  },
  {
    id: "gundrak",
    map: 604,
    staged: "zuldrak-gundrak",
    place: "in Zul'Drak",
    from: "Zul'Drak",
    entrance: { trigger: 5205, why: "two triggers lead in, the south (5205) and the north (5206); the south is the lower id, and both reach every boss" },
    notes: ["The Drakkari Colossus is credited by the kill of the Drakkari Elemental (29573), which it releases."],
  },
  {
    id: "halls-of-stone",
    map: 599,
    staged: "stormpeaks-stone",
    place: "in Ulduar, the Storm Peaks",
    from: "the Storm Peaks",
    notes: ["The Tribunal of Ages is Brann's escort event, mid-route: Sjonnir's door opens only after it."],
  },
  { id: "halls-of-lightning", map: 602, staged: "stormpeaks-lightning", place: "in Ulduar, the Storm Peaks", from: "the Storm Peaks" },
  {
    id: "utgarde-pinnacle",
    map: 575,
    staged: "howling-fjord-pinnacle",
    place: "in the Howling Fjord",
    from: "the Howling Fjord",
    notes: ["Svala starts as entry 29281 and becomes Svala Sorrowgrave (26668) when her event begins (boss_svala.cpp UpdateEntry); the list names 26668, the one that dies."],
  },
  {
    id: "forge-of-souls",
    map: 632,
    staged: "icecrown-forge",
    place: "in the Frozen Halls, Icecrown",
    from: "the Frozen Halls",
  },
  {
    id: "naxxramas",
    map: 533,
    staged: "dragonblight-naxxramas",
    place: "in Dragonblight, beneath Naxxramas",
    from: "Dragonblight",
    entrance: { trigger: 5191, why: "four triggers around the portal circle lead in, 22y apart, all to the same hall; 5191, the east, is the lowest id" },
    notes: ["The four wings can be taken in any order; Sapphiron opens once all four are done."],
  },
  {
    id: "obsidian-sanctum",
    map: 615,
    staged: "wyrmrest-obsidian",
    place: "in the Chamber of the Aspects beneath Wyrmrest Temple, Dragonblight",
    from: "Wyrmrest Temple",
    optional: [
      { entry: 30449, why: "Vesperon: a living drake joins Sartharion's fight instead of gating it (boss_sartharion.cpp), so the three drakes are the hard modes" },
      { entry: 30452, why: "Tenebron, as Vesperon" },
      { entry: 30451, why: "Shadron, as Vesperon" },
    ],
  },
  {
    id: "trial-of-the-crusader",
    map: 649,
    staged: "icecrown-crusader",
    place: "in the Argent Tournament Grounds, Icecrown",
    from: "the Argent Tournament Grounds",
    notes: ["Each encounter starts at Barrett Ramsey's word; the Northrend Beasts are credited by Icehowl's kill (34797), the last of the three, and the twin Val'kyr by Eydis Darkbane's (34496)."],
  },
  {
    id: "ruby-sanctum",
    map: 724,
    staged: "wyrmrest-ruby",
    place: "in the Chamber of the Aspects beneath Wyrmrest Temple, Dragonblight",
    from: "Wyrmrest Temple",
    notes: [
      "General Zarithrian becomes attackable only once Baltharus and Saviana are both done, and Halion appears once Zarithrian is (instance_ruby_sanctum.cpp), so all four are on the route.",
      "Halion is fought in two realms: whichever form dies, the script kills the physical Halion (39863) by the killer (boss_halion.cpp), so the end's kill is always logged.",
    ],
  },
  {
    id: "icecrown-citadel",
    map: 631,
    staged: "icecrown-steps",
    place: "at the foot of Icecrown Citadel, Icecrown",
    from: "Icecrown",
    notes: [
      "The Blood Prince Council is credited by Prince Valanar's kill (37970).",
      "The Lich King's death is his own (LichKingDeathEvent, Unit::Kill of himself after the outro); the core still sends the kill log to the group that tapped him (Unit::Kill's loot-recipient path), so the end is logged.",
    ],
  },
];
