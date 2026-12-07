/**
 * What the dungeon generator (`generate.ts`) cannot derive, by instance, and
 * why: the registry id, the scenario's name, the place phrases the objective
 * and question use, which entrance where there are several, the bosses whose
 * kill is not how their encounter is credited, the bosses off the route, the
 * keys a door on the route asks for, and what to tell the operator about an
 * end. Everything else is read from the pinned core and the client's DBC, so
 * a regeneration is repeatable and a core bump shows as a diff. Ids,
 * coordinates and short proper names only.
 *
 * Normal difficulty only, for now (operator, 2026-12-02): every instance here
 * is generated at its 5-player or 10-player normal mode. Left out on purpose,
 * because nothing on their route ends on a kill the way these do or the
 * operator held them back: the Culling of Stratholme, Halls of Reflection,
 * the Oculus, Trial of the Champion, Pit of Saron, the Eye of Eternity,
 * Ulduar and the Vault of Archavon. Below 80 (the classic and Burning Crusade
 * five-mans, each staged at a levelling bracket, `stagingLevel` in
 * derive.ts), left out: Ragefire Chasm (its door is inside Orgrimmar, a Horde
 * city the Alliance party cannot walk through), and the Escape from Durnholde
 * and the Black Morass (dungeon_access_requirements asks a quest of the
 * normal mode, and each ends on an escort or a defence event rather than on
 * a walk to a kill).
 */

export type DungeonOverride = {
  /** The registry id, and the campaign id its probe is published under. */
  id: string;
  /** The instance map. */
  map: number;
  /** The fixture scenario that stages its party (`infra/fixtures/scenarios/<staged>.json`). */
  staged: string;
  /** Where the group stands, for the objective: "The party stands <place>, a few yards (or `distance`) from the portal …". */
  place: string;
  /** Where it walks from, for the question: "walk from <from> into …". */
  from: string;
  /** How far from the portal the group stands, where the staging spots are not "a few yards" from it (`anchor`): "about 85 yards". */
  distance?: string;
  /** The entrance trigger, where more than one leads in; the generator refuses to pick. */
  entrance?: { trigger: number; why: string };
  /**
   * An encounter credited by spell (instance_encounters creditType 1) whose
   * boss still dies to the party: the creature to count its kill by, read
   * from the instance script. With `all`, the encounter is several creatures
   * the script credits once every one of them is dead: `all` lists them,
   * `entry` among them as the encounter's key, and the boss row is named for
   * the encounter (the registry's `all`, runner/src/dungeons.ts).
   */
  credit?: readonly { encounter: number; entry: number; all?: readonly number[]; why: string }[];
  /** Encounters left off the boss list, replaced by `extra` or by nothing. */
  skip?: readonly { encounter: number; why: string }[];
  /** Bosses that are no encounter of the map's own, each placed before `before` (an entry on the list), all optional. */
  extra?: readonly { entry: number; before: number; why: string }[];
  /** Encounter bosses off the route to the end. */
  optional?: readonly { entry: number; why: string }[];
  /** Notes for the registry and the campaign on what could break a kill end, read from the scripts. */
  notes?: readonly string[];
  /**
   * The finder's dungeon (LFGDungeons.dbc) this entry is, where several share
   * the map (the Scarlet Monastery's wings, Dire Maul's, the two halves of
   * Blackrock Spire and of Stratholme): its end is the encounter
   * instance_encounters marks as that dungeon's last, its bosses the
   * encounters after the previous such last in DungeonEncounter.dbc order, and
   * its door the one trigger that lands a party where lfg_dungeon_template puts
   * the finder's group, unless `entrance` names one.
   */
  lfg?: number;
  /** The entry's name where Map.dbc's names the whole map (a wing's). Short and proper. */
  name?: string;
  /** The staged level where the rule (`stagingLevel`) does not fit, with why. */
  level?: { level: number; why: string };
  /** Why a party of five is right where MapDifficulty.dbc's normal mode holds more (Blackrock Spire's fifteen). */
  party?: string;
  /**
   * Why the staging spots may stand within reach of a hostile creature (`hostiles.ts`): the generator then places
   * them without the clearance, and the hostile check lists the scenario as accepted rather than failing it.
   */
  hostiles?: string;
  /**
   * Why the staging spots may stand past a shut door between the approach and the portal, or behind one off the way
   * in (`derive.ts`, the approach): the generator then places them without the approach, and lists the entry as
   * accepted.
   */
  doors?: string;
  /**
   * Why the staging spots may stand where a member's walk into the portal passes another portal near it
   * (`portals.ts`): the generator then places them without that check, and lists the entry as accepted.
   */
  portals?: string;
  /**
   * Where the spots stand and how the party walks out, where no trigger out of
   * the instance lands near its door, or where the floor round its landing
   * and under the door holds no spot clear of hostile creatures but another
   * floor beside the door does: a point on the door's map the floor search
   * starts from, and the trigger that leads out (`exit`). The search never
   * leaves the floor the anchor stands on, and the entry check judges only
   * each spot's move of the door, so the anchor stands on the walk in's own
   * floor: a rise beside it can pass that move and still be a fall the drop
   * guard refuses on every move down to the walk (razorfen-kraul@2).
   */
  anchor?: { x: number; y: number; z: number; exit: number; why: string };
  /**
   * Where a player arrives from, where a shut door stands near the door and the walk into it from the graveyard a
   * ghost is sent to is not on the navmesh (a door reached only in flight): a point on the door's map whose walk into
   * the door crosses the shut doors a player arriving meets (`derive.ts`, the approach).
   */
  approach?: { x: number; y: number; z: number; why: string };
  /** How far from the door the anchor may stand, where no floor within the generator's 60y (`ANCHOR_MAX`) holds the spots, with why. */
  anchorMax?: { yards: number; why: string };
  /** Items the leader carries in, one each: a key a door on the route asks for, as a player who had been there holds it. */
  keys?: readonly { item: number; why: string }[];
  /** The episode clock in hours where stockade@1's four is too short, with why. */
  hours?: { hours: number; why: string };
  /**
   * The campaign version the generator writes, where 1 is spent or stale, with
   * why (a sentence of its note). A written version is never rewritten, so a
   * new one is how a probe runs again; the earlier files stay as they are.
   */
  version?: { version: number; why: string };
};

/** Where a scenario's members hearth: a game_tele point, and its area where the terrain grid under it does not name it. */
export type Homebind = { tele: string; area?: number };

/**
 * Where every generated scenario's members hearth, by the continent the door
 * is on. Northrend's is the game_tele point named Dalaran, the one city every
 * Northrend instance is a flight or a portal from; its area is AreaTable
 * 4395, Dalaran, by hand: the city floats over Crystalsong Forest, so the
 * terrain grid under it names a forest subzone, and the client shows the
 * bind's area as the hearthstone's. The Eastern Kingdoms' is Stormwind, the
 * Alliance capital; Kalimdor's Theramore, the Alliance harbour with flights
 * toward every Kalimdor dungeon's zone; Outland's Shattrath, which its
 * flights and the portal to the Isle of Quel'Danas start from. Those three
 * read their area off the terrain grid.
 */
export const HOMEBINDS: Readonly<Record<number, Homebind>> = {
  571: { tele: "Dalaran", area: 4395 },
  0: { tele: "Stormwind" },
  1: { tele: "Theramore" },
  530: { tele: "Shattrath" },
};

/**
 * Why three Scarlet Monastery wings' spots stand within reach of the monastery's hall patrol (`hostiles.ts`): the hall,
 * on the approach's side of the Cathedral Door (101850) and the Armory Door (101851), is in reach at 30 and 35 of the
 * courtyard's Scarlet Sentry patrols and the Scarlet Disciple who stands in it (the hall's first spots lost members while
 * staged), and holds too few spots clear of them. The operator decided (2026-12-07) that the three stand in the hall as the Cathedral's party does at 40, whose
 * runs staged there saw no fight before entry; the spots are the ones least inside the patrol's reach.
 */
const SM_HALL_PATROL =
  "the monastery's hall, on the approach's side of the Cathedral Door (101850) and the Armory Door (101851), is in reach at 30 and 35 of the courtyard's Scarlet Sentry patrols and the Scarlet Disciple standing in it (the hall's first spots lost members while staged), and holds too few spots clear of them; the operator decided (2026-12-07) that the party stands in the hall, as the Cathedral's does at 40";

/** Why the three wings held off the approach (`SM_HALL_PATROL`) run again in the hall. */
const SM_STAGED_IN_THE_HALL =
  "the previous version stood the party where the approach would not have it, members behind the Armory Door or beside another wing's portal; the party now stands in the monastery's hall on the approach's side of its shut doors, each member's walk in clear of the other wings' portals, within reach of the hall's patrol by the operator's decision and on the spots farthest from it";

/** Why a probe runs again where another portal on a member's walk in (`portals.ts`) moved its spots. */
const CLEAR_OF_OTHER_PORTALS =
  "no member is staged where its walk into the portal passes another portal near it, as one of the previous version's members was, whose walk in passed through another wing's portal and took it into that wing";

/** Why a probe runs again where the approach (`derive.ts`) moved its spots. */
const STAGED_BEFORE_THE_DOOR =
  "the party is staged on the approach's side of the shut door before the portal, where @1 stood some or all of its members past it, so it unlocks the door on its way in as a player arriving does";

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
    notes: [
      "Two of the six prisoners are released in a run, so all six are optional and only Cyanigosa is on the route; the waves start at Lieutenant Sinclari's word.",
      "The Violet Hold's door (193019), on the walk in from Dalaran, is locked (lock 1687: the Violet Hold Key, 42482, or lockpicking 365) and no key is staged (the key is quest 13159's reward), so the rogue's Pick Lock opens it (lockpicking 400 at 80), each time for about 5 seconds (its template's auto-close, 5000 ms); the lever that also opens it (193020, no lock) stands 12y inside it, on the portal's side.",
    ],
    version: {
      version: 2,
      why: "violet-hold@1 stood the party past the Violet Hold's door (193019), between it and the portal, where no player arriving stands; the party now stands on the Dalaran side of it, and the staged rogue, who picks locks at the level's cap since violet-hold@1 was written, opens it",
    },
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
    version: { version: 2, why: "halls-of-stone@1's one attempt is spent, and the level-80 kit has changed since: members are staged with riding and flying, at full health and mana" },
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
    approach: { x: 5667.7, y: 2007.2, z: 798.3, why: "the walk into the Frozen Halls from the graveyard is on no navmesh within reach; the point is where the way out lands a party, from which a party's members have walked into the portal with no door between" },
  },
  {
    id: "naxxramas",
    map: 533,
    staged: "dragonblight-naxxramas",
    place: "in Dragonblight, beneath Naxxramas",
    from: "Dragonblight",
    entrance: { trigger: 5191, why: "four triggers around the portal circle lead in, 22y apart, all to the same hall; 5191, the east, is the lowest id" },
    credit: [
      {
        encounter: 692,
        entry: 30549,
        all: [30549, 16063, 16064, 16065],
        why: "The Four Horsemen are counted by the kills of all four, Baron Rivendare (30549), Sir Zeliek (16063), Thane Korth'azz (16064) and Lady Blaumeux (16065), keyed by the Baron's: instance_naxxramas.cpp sets BOSS_HORSEMAN done only once all four are dead, and the Baron then casts the credit spell, 59450; a wipe or a reset (NOT_STARTED) respawns the dead ones, so the four deaths count only with no reset between them.",
      },
    ],
    notes: ["The four wings can be taken in any order; Sapphiron opens once all four are done."],
    version: { version: 2, why: "naxxramas@1's one attempt is spent, and the level-80 kit has changed since: members are staged with riding and flying, at full health and mana" },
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

  // The classic five-mans an Alliance party walks to, each at the bracket its end boss's level picks (derive.ts `stagingLevel`).
  {
    id: "wailing-caverns",
    map: 43,
    staged: "barrens-wailing",
    place: "in the Barrens",
    from: "the Barrens",
    notes: ["Mutanus the Devourer, the end, is not spawned: the Disciple of Naralex's event summons him once the four Fanglords (Lady Anacondra, Lord Cobrahn, Lord Pythas, Lord Serpentis) are dead (instance_wailing_caverns.cpp)."],
  },
  {
    id: "blackfathom-deeps",
    map: 48,
    staged: "darkshore-blackfathom",
    place: "on the Darkshore coast",
    from: "the Darkshore coast",
    notes: ["Aku'mai is behind the Portal of Aku'Mai (21117), which the instance script opens (blackfathom_deeps.h), no key."],
    version: { version: 2, why: "blackfathom-deeps@1's one attempt is spent, and the stack's moves now route the swim across the pool to the portal" },
  },
  {
    id: "gnomeregan",
    map: 90,
    staged: "dunmorogh-gnomeregan",
    place: "in Dun Morogh",
    from: "Dun Morogh",
    optional: [{ entry: 7361, why: "Grubbis is not spawned: Blastmaster Emi Shortfuse's escort summons him (instance_gnomeregan.cpp TYPE_GRUBBIS)" }],
    notes: ["The Final Chamber (142207) before Mekgineer Thermaplugg is lock type 10, Quick Open (LockType.dbc): any member opens it, no key. The Workshop Door (90858, the Workshop Key or lockpicking 150) is the back door's, off the front route."],
  },
  {
    id: "razorfen-kraul",
    map: 47,
    staged: "barrens-kraul",
    place: "in the Barrens",
    from: "the Barrens",
    anchor: {
      x: -4478,
      y: -1840,
      z: 87,
      exit: 242,
      why: "the walk in from the graveyard follows one floor north to the door, and four Razorfen Servitors (creature 6132, spawns 20949 to 20952, 20952 patrolling from under the door to 75y south of it, 20950 on from there to 155y south, and 20949 and 20951 wandering beside that path) hold it to about 175y south of the door, so no spot on it nearer is clear of them at 24; the thorn tunnel beside the door is joined to the door's floor only over the canopy above it, and the rises either side of the walk stand 10 to 15y over it, their faces to it a fall the module's drop guard refuses or passes by under a yard (the rise 85y south-east of the door, razorfen-kraul@2's, cost a live party its first moves); so the spots stand on the walk's own floor south of the Servitors, from which each member walks north into them as a party arriving does",
    },
    anchorMax: { yards: 190, why: "the walk in is held by the Servitors' patrols to about 175y south of the door, and every floor nearer that is clear of them is a rise off the walk" },
    distance: "about 185 yards",
    version: { version: 3, why: "razorfen-kraul@2 stood the party on a rise about 14 yards over the walk in, from which a move down to it was a fall the module refused; the party now stands on the walk in's own floor about 185 yards south of the portal, clear of the Razorfen Servitors that hold the walk nearer it" },
  },
  {
    id: "scarlet-monastery-graveyard",
    map: 189,
    lfg: 18,
    name: "The Scarlet Monastery Graveyard",
    staged: "tirisfal-graveyard",
    place: "in Tirisfal Glades",
    from: "Tirisfal Glades",
    anchor: {
      x: 2871,
      y: -719,
      z: 150,
      exit: 602,
      why: "the monastery's hall, where the way out lands a party, is in reach at 30 of the courtyard's Scarlet Sentry patrols and the Scarlet Disciple standing in it (scarlet-monastery-graveyard@2's spots stood 15 to 20y from them, and a member died there while staged), and the Graveyard portal's alcove beside it holds four spots 3y apart clear of them, not five; the nearest floor that holds five, on the approach's side of every shut door and with each member's walk in clear of the other wings' portals, is north of the courtyard on the walk in from the graveyard, from which each member walks south through the courtyard into the portal as a party arriving does",
    },
    anchorMax: { yards: 110, why: "the floor clear of the hall's and the courtyard's hostiles at 30 nearest the portal is about 95y north of it" },
    distance: "about 95 to 100 yards",
    version: {
      version: 3,
      why: "scarlet-monastery-graveyard@2 stood the party in the monastery's hall within reach of its patrol, and a member died there while staged; the party now stands clear of every hostile creature at its level, north of the courtyard on the walk in, about 100 yards from the portal",
    },
  },
  {
    id: "scarlet-monastery-library",
    map: 189,
    lfg: 165,
    name: "The Scarlet Monastery Library",
    staged: "tirisfal-library",
    place: "in Tirisfal Glades",
    from: "Tirisfal Glades",
    distance: "about 10 to 20 yards",
    hostiles: SM_HALL_PATROL,
    version: { version: 2, why: SM_STAGED_IN_THE_HALL },
  },
  {
    id: "scarlet-monastery-armory",
    map: 189,
    lfg: 163,
    name: "The Scarlet Monastery Armory",
    staged: "tirisfal-armory",
    place: "in Tirisfal Glades",
    from: "Tirisfal Glades",
    distance: "about 15 yards",
    hostiles: SM_HALL_PATROL,
    version: { version: 2, why: SM_STAGED_IN_THE_HALL },
    keys: [{ item: 7146, why: "Herod's Door inside (101854) and the Armory Door outside (101851) are locked to The Scarlet Key or lockpicking 175, as a player who has been there holds it" }],
  },
  {
    id: "scarlet-monastery-cathedral",
    map: 189,
    lfg: 164,
    name: "The Scarlet Monastery Cathedral",
    staged: "tirisfal-cathedral",
    place: "in Tirisfal Glades",
    from: "Tirisfal Glades",
    distance: "about 15 to 40 yards",
    version: { version: 3, why: CLEAR_OF_OTHER_PORTALS },
    keys: [{ item: 7146, why: "the Chapel Door inside (104591) and the Cathedral Door outside (101850, between the spots and the portal) are locked to The Scarlet Key or lockpicking 175, as a player who has been there holds it" }],
    notes: ["High Inquisitor Whitemane's door (104600) opens when Scarlet Commander Mograine falls (smart_scripts on Whitemane, data 0 1); she then joins and raises him."],
  },
  {
    id: "razorfen-downs",
    map: 129,
    staged: "barrens-downs",
    place: "in the Barrens",
    from: "the Barrens",
  },
  {
    id: "uldaman",
    map: 70,
    staged: "lochmodan-uldaman",
    place: "in Loch Modan",
    from: "Loch Modan",
    notes: [
      "The Temple Doors 124368 and 141869 and the Echomok Door are lock type 10, Quick Open (LockType.dbc), which any member opens; 124367 opens when the Stone Keepers die (smart_scripts), and the Ancient Vault (124369) by script; Archaedas wakes at his altar. The Keystone (124371) asks the Staff of Prehistoria and is off the route.",
    ],
  },
  {
    id: "zulfarrak",
    map: 209,
    staged: "tanaris-zulfarrak",
    place: "in Tanaris",
    from: "Tanaris",
    optional: [{ entry: 7273, why: "Gahz'rilla is not spawned: the gong summons it with the Mallet of Zul'Farrak, which staging does not give (instance_zulfarrak.cpp DATA_GAHZRILLA)" }],
    notes: ["Chief Ukorz Sandscalp is past the pyramid event: the troll cages (141070-141074) take the Executioner's Key (go_troll_cage), which the Sandfury Executioner on the pyramid always drops (creature_loot_template 7274); freeing the prisoners starts the stairs event, and Weegli's Armed Barrel opens the End Door (146084, smart_scripts 141612). Nothing is staged for it."],
  },
  {
    id: "maraudon",
    map: 349,
    lfg: 273,
    staged: "desolace-maraudon",
    place: "in Desolace",
    from: "Desolace",
    entrance: { trigger: 3133, why: "two triggers lead in, the orange side (3133) and the purple (3134), and the finder's Pristine Waters landing is inside, at neither; the orange side is the lower id and the way down to the inner waters on foot" },
    extra: [
      { entry: 13282, before: 12225, why: "Noxxion, the orange side's (LFGDungeons 26)" },
      { entry: 12258, before: 12225, why: "Razorlash, the orange side's last" },
      { entry: 12236, before: 12225, why: "Lord Vyletongue, the purple side's last (LFGDungeons 272)" },
    ],
    notes: ["The end is the inner part's, Princess Theradras (LFGDungeons 273, Pristine Waters); the Scepter of Celebras portal that shortens it is not staged."],
  },
  {
    id: "sunken-temple",
    map: 109,
    staged: "swamp-sunken",
    place: "in the Swamp of Sorrows",
    from: "the Swamp of Sorrows",
    optional: [
      { entry: 8580, why: "Atal'alarion stands in another phase (creature phaseMask 2) until the six Atal'ai Statues are used in order" },
      { entry: 8443, why: "the Avatar of Hakkar is not spawned: an event summons it (event_scripts 8502), from the Egg of Hakkar, which staging does not give" },
    ],
  },
  {
    id: "blackrock-depths",
    map: 230,
    lfg: 276,
    staged: "blackrock-mountain-depths",
    place: "in Blackrock Mountain",
    from: "Blackrock Mountain",
    extra: [{ entry: 9018, before: 9025, why: "High Interrogator Gerstahn, the Detention Block's (LFGDungeons 30), beside the way in" }],
    keys: [{ item: 11000, why: "the Shadowforge Gates (170559, 170560), the Shadowforge Lock (161460), the East Garrison Door (170570) and the Lyceum (170558) are locked to the Shadowforge Key or lockpicking 250, as a player who has been there holds it" }],
    hours: { hours: 6, why: "the operator singled Blackrock Depths out for its size: nineteen encounters and the walk from the Ring of Law up through Shadowforge City to the throne" },
    notes: [
      "Between the door and the Emperor: the Ring of Law's arena gates open with High Justice Grimstone's event; the Shadowforge Gates, the Shadowforge Lock and the Lyceum door take the Shadowforge Key (staged) or lockpicking 250; the Grim Guzzler's Bar Door (170571) takes the Grim Guzzler Key or opens with the bar's event (blackrock_depths.cpp); lighting the Lyceum's two Shadowforge Braziers opens the Golem Room doors (170573, 170574) to Magmus (instance_blackrock_depths.cpp TYPE_LYCEUM), and Magmus' kill opens the Throne Room doors (170575) to the Emperor (TYPE_IRON_HALL). The Seven's tomb doors open and close with their event, off the route; the cell doors (Prison Cell Key) and the Relic Coffer doors are off it too.",
      "Princess Moira Bronzebeard stands with the Emperor; the end is his kill.",
    ],
    version: { version: 2, why: "blackrock-depths@1's one attempt is spent" },
  },
  {
    id: "lower-blackrock-spire",
    map: 229,
    lfg: 32,
    name: "Lower Blackrock Spire",
    staged: "blackrock-mountain-lower",
    place: "in Blackrock Mountain",
    from: "Blackrock Mountain",
    party: "Map.dbc makes Blackrock Spire a dungeon (instance type 1), so the core asks no raid group at the door, and the finder sends five to Lower Blackrock Spire",
    optional: [{ entry: 10584, why: "Urok Doomhowl is not spawned: a scripted challenge at his tribute pile summons him (smart_scripts 17558400)" }],
    notes: ["Gizrul the Slavener is not spawned at the start: Halycon's death summons him (boss_halycon.cpp)."],
  },
  {
    id: "upper-blackrock-spire",
    map: 229,
    lfg: 44,
    name: "Upper Blackrock Spire",
    staged: "blackrock-mountain-upper",
    place: "in Blackrock Mountain",
    from: "Blackrock Mountain",
    entrance: { trigger: 1468, why: "the one trigger from Blackrock Mountain, the lower and upper halves' shared door (3728 is from Blackwing Lair); lfg_dungeon_template has no landing for LFGDungeons 44" },
    party: "Map.dbc makes Blackrock Spire a dungeon (instance type 1), so the core asks no raid group at the door, and the finder sends five to Upper Blackrock Spire",
    optional: [{ entry: 10264, why: "Solakar Flamewreath is not spawned: the Rookery's event summons him" }],
    notes: ["Pyroguard Emberseer's event opens the door out of his hall (175153, boss_pyroguard_emberseer.cpp); General Drakkisath's doors (175946, 175947) are his encounter's (instance_blackrock_spire.cpp DOOR_TYPE_PASSAGE)."],
  },
  {
    id: "dire-maul-east",
    map: 429,
    lfg: 34,
    name: "Dire Maul East",
    staged: "feralas-east",
    place: "in Feralas",
    from: "Feralas",
    notes: ["The Conservatory Door (176907) and the Crumble Wall (177220) on the wing's way are scripted, not keyed."],
  },
  {
    id: "dire-maul-west",
    map: 429,
    lfg: 36,
    name: "Dire Maul West",
    staged: "feralas-west",
    place: "in Feralas",
    from: "Feralas",
    distance: "about 35 yards",
    version: { version: 2, why: STAGED_BEFORE_THE_DOOR },
    keys: [{ item: 18249, why: "the doors inside the West (177221, 179550) and those from the courtyard into it (177188, 177189, one of them between the spots and the portal) are locked to the Crescent Key or lockpicking 300, as a player who has been there holds it" }],
    notes: ["Immol'thar's prison stands until its five pylons are shut down (instance_dire_maul.cpp TYPE_PYLONS_STATE)."],
  },
  {
    id: "dire-maul-north",
    map: 429,
    lfg: 38,
    name: "Dire Maul North",
    staged: "feralas-north",
    place: "in Feralas",
    from: "Feralas",
    distance: "about 40 yards",
    version: { version: 2, why: STAGED_BEFORE_THE_DOOR },
    keys: [
      { item: 18249, why: "the door from the courtyard into the North (177192), between the spots and the portal, and one inside (179549) are locked to the Crescent Key or lockpicking 300; a player who has been there holds it" },
      { item: 18266, why: "the Gordok Courtyard Door (177219) takes the Gordok Courtyard Key alone, no lockpicking, and the key drops only by chance from the wing's ogres (creature_loot_template: 22% from a Gordok Brute)" },
    ],
    notes: ["The Gordok Inner Door (177217) takes the Gordok Inner Door Key, which Guard Mol'dar always drops (creature_loot_template 14326), or lockpicking 200; it is not staged. Each Gordok door sets the wing's data as it opens (smart_scripts)."],
  },
  {
    id: "scholomance",
    map: 289,
    staged: "caerdarrow-scholomance",
    place: "in Caer Darrow, the Western Plaguelands",
    from: "Caer Darrow",
    version: { version: 2, why: STAGED_BEFORE_THE_DOOR },
    keys: [{ item: 13704, why: "the Scholomance Door outside (174626), between the spots and the portal, is locked to the Skeleton Key or lockpicking 280 (a torch beside it opens it too, smart_scripts 176767); a player who has been there holds it" }],
    optional: [{ entry: 10506, why: "Kirtonos the Herald is not spawned: the instance summons him at the Porch when his event starts (instance_scholomance.cpp DATA_KIRTONOS_THE_HERALD), from an item staging does not give" }],
    notes: ["Darkmaster Gandling, the end, is spawned but unseen until six room bosses' deaths are counted (instance_scholomance.cpp DATA_MINI_BOSSES; boss_darkmaster_gandling.cpp SetVisible); his entrance gate (177374) shuts while he fights, and his Shadow Portal sends a member into a side room whose gates close until its guardians die. The Viewing Room Door (175167, the Viewing Room Key) is off the route."],
  },
  {
    id: "stratholme-main-gate",
    map: 329,
    lfg: 40,
    name: "Stratholme Main Gate",
    staged: "plaguelands-main-gate",
    place: "in the Eastern Plaguelands",
    from: "the Eastern Plaguelands",
    entrance: { trigger: 2216, why: "two triggers either side of the main gate (2216, 2217) both land where the finder puts the Main Gate's group; 2216 is the lower id" },
    anchor: {
      x: 3392.5,
      y: -3379.3,
      z: 143,
      exit: 2221,
      why: "no trigger out of map 329 lands near the main gate: its one way out, 2221, is the service entrance's, so the spots stand between the main gate's two triggers, where they land a party on map 329 as on map 0",
    },
    keys: [{ item: 12382, why: "the King's Square Gates (175352, 175353) and the Service Entrance and Gauntlet gates (175368, 175356, 175357) are locked to the Key to the City or lockpicking 300, as a player who has been there holds it" }],
    notes: ["The Bastion Door (175967), the Hoard Door (175968) and the Hall of the High Command (176194) are lock type 10, Quick Open (LockType.dbc): any member opens them. Balnazzar (10813), the end, is not spawned: Grand Crusader Dathrohan (10812) becomes him mid-fight (smart_scripts Update Entry), so the kill is logged under 10813."],
  },
  {
    id: "stratholme-service-entrance",
    map: 329,
    lfg: 274,
    name: "Stratholme Service Entrance",
    staged: "plaguelands-service",
    place: "in the Eastern Plaguelands",
    from: "the Eastern Plaguelands",
    anchorMax: { yards: 70, why: "the Elders' Square Service Entrance (175369) stands about 55 yards from the portal, and the spots stand before it" },
    distance: "about 60 yards",
    version: { version: 2, why: STAGED_BEFORE_THE_DOOR },
    keys: [{ item: 12382, why: "the Elders' Square Service Entrance (175369) between the spots and the portal, the Service Entrance Gate (175368) beside the landing and the Gauntlet Gates (175356, 175357) are locked to the Key to the City or lockpicking 300, as a player who has been there holds it" }],
    notes: ["Baron Rivendare's door opens once the three ziggurat lords (Baroness Anastari, Nerub'enkan, Maleki the Pallid) and Ramstein the Gorger are dead (instance_stratholme.cpp); the Baron's ultimatum is a timer, not an end."],
  },

  // The Burning Crusade's five-mans, each at the bracket its end boss's level picks.
  { id: "hellfire-ramparts", map: 543, name: "Hellfire Ramparts", staged: "hellfire-ramparts", place: "in Hellfire Peninsula", from: "Hellfire Peninsula", notes: ["Vazruden (17537), the end, is not spawned: Vazruden the Herald's event brings him down with Nazan (hellfire_ramparts.h); the encounter is credited by his kill."] },
  { id: "blood-furnace", map: 542, name: "The Blood Furnace", staged: "hellfire-furnace", place: "in Hellfire Peninsula", from: "Hellfire Peninsula", notes: ["Broggok's cells open in waves at his lever (blood_furnace.h GO_BROGGOK_LEVER)."] },
  {
    id: "shattered-halls",
    map: 540,
    name: "The Shattered Halls",
    staged: "hellfire-halls",
    place: "in Hellfire Peninsula",
    from: "Hellfire Peninsula",
    version: { version: 2, why: STAGED_BEFORE_THE_DOOR },
    keys: [{ item: 28395, why: "the Shattered Halls door outside (184912), which stands between the spots and the portal and which a member walking back from the graveyard after a death comes through, is locked to the Shattered Halls Key or lockpicking 350 (a lever, 183517, opens it from the portal's side); a player who has been there holds it" }],
    notes: ["The Grand Warlock Chamber doors (182539, 182540) open with Grand Warlock Nethekurse's death (instance_shattered_halls.cpp DOOR_TYPE_PASSAGE)."],
  },
  { id: "slave-pens", map: 547, name: "The Slave Pens", staged: "zangarmarsh-pens", place: "in the Coilfang Reservoir, Zangarmarsh", from: "the Coilfang Reservoir" },
  { id: "underbog", map: 546, name: "The Underbog", staged: "zangarmarsh-underbog", place: "in the Coilfang Reservoir, Zangarmarsh", from: "the Coilfang Reservoir" },
  {
    id: "steamvault",
    map: 545,
    name: "The Steamvault",
    staged: "zangarmarsh-steamvault",
    place: "in the Coilfang Reservoir, Zangarmarsh",
    from: "the Coilfang Reservoir",
    approach: { x: 816.6, y: 6937.7, z: -79.9, why: "the reservoir is reached by swimming down, so the walk from the graveyard is on no navmesh; the shut door near it is the reservoir's waterfall (184212), over the way in, and the point is where the way out lands a party, the floor a player swims down to" },
    notes: ["The Main Chambers Door (183049) before Warlord Kalithresh opens once both access panels are used (go_main_chambers_access_panel), each after Hydromancer Thespia's and Mekgineer Steamrigger's deaths."],
  },
  { id: "mana-tombs", map: 557, name: "Mana-Tombs", staged: "terokkar-mana-tombs", place: "in Auchindoun, Terokkar Forest", from: "Auchindoun", notes: ["The stasis chambers (185519, 185522) ask their keys and are off the route."] },
  { id: "auchenai-crypts", map: 558, name: "Auchenai Crypts", staged: "terokkar-crypts", place: "in Auchindoun, Terokkar Forest", from: "Auchindoun" },
  { id: "sethekk-halls", map: 556, name: "Sethekk Halls", staged: "terokkar-sethekk", place: "in Auchindoun, Terokkar Forest", from: "Auchindoun", notes: ["Anzu's summoning (the Raven's Claw, 185554) asks an item staging does not give and is off the route."] },
  {
    id: "shadow-labyrinth",
    map: 555,
    name: "Shadow Labyrinth",
    staged: "terokkar-labyrinth",
    place: "in Auchindoun, Terokkar Forest",
    from: "Auchindoun",
    anchorMax: { yards: 120, why: "the shut door stands at the far end of the 100-yard hall that leads to the portal, and the spots stand before it" },
    distance: "about 110 yards",
    version: { version: 2, why: STAGED_BEFORE_THE_DOOR },
    notes: ["The Refectory Door (183296) opens with Blackheart the Inciter's death and the Screaming Hall Door (183295) with Grandmaster Vorpil's, the way to Murmur (instance_shadow_labyrinth.cpp)."],
    keys: [{ item: 27991, why: "the Shadow Labyrinth door outside (183294), between the spots and the portal at the end of the hall beyond it, is locked to the Shadow Labyrinth Key or lockpicking 350 (a lever, 183518, beside it); a player who has been there holds it" }],
  },
  { id: "mechanar", map: 554, name: "The Mechanar", staged: "netherstorm-mechanar", place: "on Tempest Keep's platforms, Netherstorm", from: "Netherstorm" },
  { id: "botanica", map: 553, name: "The Botanica", staged: "netherstorm-botanica", place: "on Tempest Keep's platforms, Netherstorm", from: "Netherstorm" },
  {
    id: "arcatraz",
    map: 552,
    name: "The Arcatraz",
    staged: "netherstorm-arcatraz",
    place: "on Tempest Keep's platforms, Netherstorm",
    from: "Netherstorm",
    version: { version: 2, why: STAGED_BEFORE_THE_DOOR },
    approach: { x: 3303.1, y: 1334.9, z: 505.6, why: "Tempest Keep's platforms are reached only in flight, so the walk from the graveyard is on no navmesh; the point is on the platform outside the Arcatraz door, the side a player lands on" },
    keys: [{ item: 31084, why: "the Arcatraz door outside (184320), which stands between the spots and the portal, is locked to the Key to the Arcatraz or lockpicking 350; a player who has been there holds it" }],
    notes: ["The Containment Core Security Fields open with Dalliah the Doomsayer's death (184319) and Wrath-Scryer Soccothrates' (184318) (arcatraz.h). Harbinger Skyriss (20912), the end, is not spawned: the warden's prison event brings him after five stasis pods' waves (183961-183965); the end is his kill."],
  },
  {
    id: "magisters-terrace",
    map: 585,
    name: "Magisters' Terrace",
    staged: "queldanas-terrace",
    place: "on the Isle of Quel'Danas",
    from: "the Isle of Quel'Danas",
    notes: ["The bosses' doors (magisters_terrace.h: Selin's, Vexallus', Delrissa's, Kael'thas') open by script as the bosses fall. Three gates on the map (187766, 187764, 187765) are Quick Open (lock type 10) but flagged locked and named by no script: the smokes and the first probe show whether one stands on the route."],
  },
];
