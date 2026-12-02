/**
 * The offline generator of the levelling brackets' tables (`bracket-data.ts`):
 * reads the pinned core's base world SQL and the client's DBC files, and
 * writes ids, numbers and short names only. Nothing it reads is committed;
 * only what it writes is. Run it from the repository root with the core and
 * the client data where they are on an operator's machine:
 *
 *   bun infra/fixtures/gen-bracket-loadouts.ts [--core deps/azerothcore] [--dbc data/client/dbc]
 *
 * Deterministic: a second run is a no-op diff, every choice breaks its ties
 * by item id. What it decides, and why, is in `bracket-loadouts.ts`; the
 * numbers it decides with (the item level windows, the stat weights) are
 * printed at the top of what it writes.
 */

import { parseWdbc, type Wdbc } from "../../minimap/src/dbc";
import { BRACKET_BUILDS, BRACKET_LEVELS, bracketMoney, frameOf, picksAt, talentOrder, type BracketLevel, type TalentRule, type TalentTree } from "./brackets";
import type { LoadoutId, StockLine } from "./loadouts";
import { EQUIP, PROFICIENCY, RAID_LOADOUTS, RAID_MONEY, raidTrainerSpells, type TrainerRow } from "./raid-loadouts";

// ------------------------------------------------------------------ inputs

type Value = string | number | null;
type Row = Record<string, Value>;

function arg(name: string, fallback: string): string {
  const i = Bun.argv.indexOf(name);
  return i >= 0 && Bun.argv[i + 1] ? Bun.argv[i + 1]! : fallback;
}
const CORE = arg("--core", "deps/azerothcore");
const DBC = arg("--dbc", "data/client/dbc");
const OUT = arg("--out", "infra/fixtures/bracket-data.ts");
const WORLD = `${CORE}/data/sql/base/db_world`;

/** Every row of a base world SQL dump, keyed by column name. */
async function table(name: string, keep?: readonly string[]): Promise<Row[]> {
  const text = await Bun.file(`${WORLD}/${name}.sql`).text();
  const create = text.slice(text.indexOf("CREATE TABLE"), text.indexOf(") ENGINE"));
  const cols = [...create.matchAll(/^\s+`(\w+)`/gm)].map((m) => m[1]!);
  const want = keep ? cols.map((c) => keep.includes(c)) : cols.map(() => true);
  const rows: Row[] = [];
  let i = text.indexOf("INSERT INTO");
  while (i >= 0) {
    i = text.indexOf("VALUES", i) + 6;
    for (;;) {
      while (text[i] !== "(" && text[i] !== ";") i++;
      if (text[i] === ";") break;
      i++;
      const r: Row = {};
      for (let k = 0; ; k++) {
        while (text[i] === " ") i++;
        let v: Value;
        if (text[i] === "'") {
          let s = "";
          i++;
          for (;;) {
            const c = text[i]!;
            if (c === "\\") {
              s += text[i + 1];
              i += 2;
            } else if (c === "'" && text[i + 1] === "'") {
              s += "'";
              i += 2;
            } else if (c === "'") {
              i++;
              break;
            } else {
              s += c;
              i++;
            }
          }
          v = s;
        } else {
          let j = i;
          while (text[j] !== "," && text[j] !== ")") j++;
          const tok = text.slice(i, j).trim();
          v = tok === "NULL" ? null : Number(tok);
          i = j;
        }
        if (want[k]) r[cols[k]!] = v;
        while (text[i] === " ") i++;
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === ")") {
          i++;
          break;
        }
        throw new Error(`${name}: unparsed SQL near ${JSON.stringify(text.slice(i - 40, i + 40))}`);
      }
      rows.push(r);
    }
    i = text.indexOf("INSERT INTO", i);
  }
  if (rows.length === 0) throw new Error(`${name}: no rows`);
  return rows;
}
const n = (r: Row, c: string): number => {
  const v = r[c];
  if (typeof v !== "number") throw new Error(`column ${c} is ${JSON.stringify(v)}`);
  return v;
};
const s = (r: Row, c: string): string => String(r[c] ?? "");

async function dbc(name: string): Promise<Wdbc> {
  return parseWdbc(new Uint8Array(await Bun.file(`${DBC}/${name}.dbc`).arrayBuffer()));
}
const i32 = (d: Wdbc, r: number, f: number) => d.u32(r, f) | 0;

// --------------------------------------------------------------- the reads

const CLASSES = [1, 2, 4, 5, 8] as const;
const MEMBERS = Object.keys(BRACKET_BUILDS) as LoadoutId[];
const ALLIANCE_RACES = 1 | 4 | 8 | 64 | 512 | 1024;

console.log(`reading ${WORLD} and ${DBC}`);
/** The core checkout's commit, read off its git files (a submodule's `.git` names its git dir), so the header says what was read. */
async function coreCommit(): Promise<string> {
  try {
    let gitDir = `${CORE}/.git`;
    const dotGit = Bun.file(gitDir);
    if ((await dotGit.exists()) && (await dotGit.stat()).isFile()) gitDir = `${CORE}/${(await dotGit.text()).replace(/^gitdir:\s*/, "").trim()}`;
    const head = (await Bun.file(`${gitDir}/HEAD`).text()).trim();
    if (!head.startsWith("ref: ")) return head;
    const ref = head.slice(5);
    const loose = Bun.file(`${gitDir}/${ref}`);
    if (await loose.exists()) return (await loose.text()).trim();
    const packed = (await Bun.file(`${gitDir}/packed-refs`).text()).split("\n").find((l) => l.endsWith(` ${ref}`));
    return packed?.split(" ")[0] ?? "unknown";
  } catch {
    return "unknown";
  }
}
const CORE_COMMIT = await coreCommit();
// The pin this repository records (`deps/azerothcore`), which the core read must be.
const PINNED_CORE = "3cafaf4a588fd1f287678fdb37438fdedd1ed85c";
if (CORE_COMMIT !== PINNED_CORE) throw new Error(`${CORE} is at ${CORE_COMMIT}; the pinned core is ${PINNED_CORE} (infra/PINS.md)`);

// Spell.dbc, by DBCStructure.h's SpellEntry: effects 71-73, die sides 74-76,
// base points 80-82, aura 95-97, item type 107-109, misc 110-112, trigger
// 116-118, reagents 52-59 and their counts 60-67, the name 136 and rank 153.
const spellDbc = await dbc("Spell");
const spellRow = new Map<number, number>();
for (let r = 0; r < spellDbc.recordCount; r++) spellRow.set(spellDbc.u32(r, 0), r);
type Effect = { effect: number; aura: number; misc: number; amount: number; trigger: number; itemType: number };
function effects(spell: number): Effect[] {
  const r = spellRow.get(spell);
  if (r === undefined) return [];
  const out: Effect[] = [];
  for (let e = 0; e < 3; e++) {
    const effect = spellDbc.u32(r, 71 + e);
    if (!effect) continue;
    const die = i32(spellDbc, r, 74 + e);
    out.push({ effect, aura: spellDbc.u32(r, 95 + e), misc: i32(spellDbc, r, 110 + e), amount: i32(spellDbc, r, 80 + e) + (die > 0 ? 1 : 0), trigger: spellDbc.u32(r, 116 + e), itemType: spellDbc.u32(r, 107 + e) });
  }
  return out;
}
const spellName = (spell: number) => (spellRow.has(spell) ? spellDbc.str(spellRow.get(spell)!, 136) : "");
function reagents(spell: number): number[] {
  const r = spellRow.get(spell);
  if (r === undefined) return [];
  const out: number[] = [];
  for (let k = 0; k < 8; k++) {
    const item = i32(spellDbc, r, 52 + k);
    if (item > 0 && i32(spellDbc, r, 60 + k) > 0) out.push(item);
  }
  return out;
}

// Talent.dbc (DBCStructure.h TalentEntry): tab 1, row 2, col 3, ranks 4-8,
// DependsOn 13, DependsOnRank 16 (0-based). TalentTab.dbc: ClassMask 20, tab page 22.
const talentDbc = await dbc("Talent");
const tabDbc = await dbc("TalentTab");
const tabClass = new Map<number, { classMask: number; page: number }>();
for (let r = 0; r < tabDbc.recordCount; r++) tabClass.set(tabDbc.u32(r, 0), { classMask: tabDbc.u32(r, 20), page: tabDbc.u32(r, 22) });
const TALENT_TREES: Record<number, TalentTree> = {};
for (const cls of CLASSES) {
  const tabs = [...tabClass].filter(([, t]) => t.classMask === 1 << (cls - 1)).sort((a, b) => a[1].page - b[1].page);
  TALENT_TREES[cls] = {
    class: cls,
    tabs: tabs.map(([tabId]) => {
      const talents: TalentRule[] = [];
      for (let r = 0; r < talentDbc.recordCount; r++) {
        if (talentDbc.u32(r, 1) !== tabId) continue;
        const ranks = [4, 5, 6, 7, 8].map((f) => talentDbc.u32(r, f)).filter((x) => x > 0);
        const dep = talentDbc.u32(r, 13);
        talents.push({ talentId: talentDbc.u32(r, 0), row: talentDbc.u32(r, 2), col: talentDbc.u32(r, 3), ranks, ...(dep ? { dependsOn: { talentId: dep, rank: talentDbc.u32(r, 16) + 1 } } : {}) });
      }
      talents.sort((a, b) => a.row - b.row || a.col - b.col || a.talentId - b.talentId);
      return { tabId, talents };
    }),
  };
}
// The reader is proved by the raid presets, read the same way when they were written: every pick agrees.
for (const l of Object.values(RAID_LOADOUTS)) {
  const tree = TALENT_TREES[l.class];
  if (!tree) continue;
  for (const p of l.talents) {
    const tab = tree.tabs.find((t) => t.tabId === p.tab);
    const rule = tab?.talents.find((t) => t.talentId === p.talentId);
    if (!rule || rule.row !== p.row || rule.col !== p.col || rule.ranks.length !== p.maxRank || rule.ranks[p.rank - 1] !== p.spell) {
      throw new Error(`Talent.dbc disagrees with the raid preset ${l.id} ${p.name}: ${JSON.stringify(rule)}`);
    }
    if (p.dependsOn && (rule.dependsOn?.talentId !== p.dependsOn.talentId || rule.dependsOn.rank !== p.dependsOn.rank)) {
      throw new Error(`Talent.dbc's prerequisite of ${l.id} ${p.name} is ${JSON.stringify(rule.dependsOn)}, the preset says ${JSON.stringify(p.dependsOn)}`);
    }
  }
}

const mapDbc = await dbc("Map");
const mapType = new Map<number, number>();
for (let r = 0; r < mapDbc.recordCount; r++) mapType.set(mapDbc.u32(r, 0), mapDbc.u32(r, 2));
/** Continents and five-player dungeons: not a raid (2), a battleground (3) or an arena (4). */
const openMap = (map: number) => (mapType.get(map) ?? 0) <= 1;

const ITEM_COLS = [
  "entry", "class", "subclass", "name", "Quality", "Flags", "FlagsExtra", "InventoryType", "AllowableClass", "AllowableRace", "ItemLevel", "RequiredLevel",
  "RequiredSkill", "requiredspell", "requiredhonorrank", "RequiredCityRank", "RequiredReputationFaction", "maxcount", "stackable", "ContainerSlots",
  ...Array.from({ length: 10 }, (_, k) => [`stat_type${k + 1}`, `stat_value${k + 1}`]).flat(),
  "ScalingStatDistribution", "dmg_min1", "dmg_max1", "dmg_min2", "dmg_max2", "armor", "delay",
  ...Array.from({ length: 5 }, (_, k) => [`spellid_${k + 1}`, `spelltrigger_${k + 1}`]).flat(),
  "RandomProperty", "RandomSuffix", "block", "area", "Map", "duration", "ItemLimitCategory", "HolidayId", "socketColor_1", "BagFamily",
  "MaxDurability",
];
const items = await table("item_template", ITEM_COLS);
const item = new Map(items.map((r) => [n(r, "entry"), r]));
const quests = await table("quest_template", ["ID", "QuestLevel", "MinLevel", "AllowableRaces", "RewardSpell", "RewardDisplaySpell", "RewardItem1", "RewardItem2", "RewardItem3", "RewardItem4", ...[1, 2, 3, 4, 5, 6].map((k) => `RewardChoiceItemID${k}`)]);
const questAddonRows = await table("quest_template_addon", ["ID", "AllowableClasses", "RequiredSkillID", "RequiredMinRepFaction"]);
const questAddon = new Map(questAddonRows.map((r) => [n(r, "ID"), n(r, "AllowableClasses")]));
/** Quests that ask for a profession's skill or a faction's standing, as items that ask for one are left out: a staged character has neither. */
const gatedQuests = new Set(questAddonRows.filter((r) => n(r, "RequiredSkillID") > 0 || n(r, "RequiredMinRepFaction") > 0).map((r) => n(r, "ID")));
// FactionTemplate.dbc (DBCStructure.h FactionTemplateEntry): ourMask 3, hostileMask 5; masks player 1, Alliance 2, Horde 4.
const factionDbc = await dbc("FactionTemplate");
const factionMasks = new Map<number, { our: number; hostile: number }>();
for (let r = 0; r < factionDbc.recordCount; r++) factionMasks.set(factionDbc.u32(r, 0), { our: factionDbc.u32(r, 3), hostile: factionDbc.u32(r, 5) });
/** A creature an Alliance player can talk to: not hostile to players or the Alliance, and not of the Horde alone. */
const allianceCanTalkTo = (faction: number) => {
  const f = factionMasks.get(faction);
  return f !== undefined && (f.hostile & 3) === 0 && !((f.our & 4) !== 0 && (f.our & 2) === 0);
};
const disabledQuests = new Set((await table("disables")).filter((r) => n(r, "sourceType") === 1).map((r) => n(r, "entry")));
const creatureTemplate = await table("creature_template", ["entry", "lootid", "faction"]);
const creatureFaction = new Map(creatureTemplate.map((r) => [n(r, "entry"), n(r, "faction")]));
const spawnedCreatures = new Set<number>();
for (const r of await table("creature", ["id1", "id2", "id3", "map"])) if (openMap(n(r, "map"))) for (const c of ["id1", "id2", "id3"]) if (n(r, c) > 0) spawnedCreatures.add(n(r, c));
/**
 * Quests an Alliance player can be offered: started by a chest or object, or
 * by a creature spawned outside a raid that it can talk to (a quest open to
 * every race whose only giver is a Horde NPC is not).
 */
const started = new Set<number>();
let untakeable = 0;
{
  const byQuest = new Map<number, number[]>();
  for (const r of await table("creature_queststarter")) (byQuest.get(n(r, "quest")) ?? byQuest.set(n(r, "quest"), []).get(n(r, "quest"))!).push(n(r, "id"));
  for (const [quest, givers] of byQuest) {
    if (givers.some((c) => spawnedCreatures.has(c) && allianceCanTalkTo(creatureFaction.get(c) ?? 0))) started.add(quest);
    else untakeable++;
  }
  for (const r of await table("gameobject_queststarter")) started.add(n(r, "quest"));
}
console.log(`${untakeable} quests have no giver an Alliance player can reach (unspawned, or Horde or hostile only); their rewards are not sources`);
const goTemplate = await table("gameobject_template", ["entry", "type", "Data1"]);
const spawnedObjects = new Set((await table("gameobject", ["id", "map"])).filter((r) => openMap(n(r, "map"))).map((r) => n(r, "id")));
type LootRow = { item: number; reference: number; mode: number };
function lootIndex(rows: Row[]): Map<number, LootRow[]> {
  const out = new Map<number, LootRow[]>();
  for (const r of rows) (out.get(n(r, "Entry")) ?? out.set(n(r, "Entry"), []).get(n(r, "Entry"))!).push({ item: n(r, "Item"), reference: n(r, "Reference"), mode: n(r, "LootMode") });
  return out;
}
const LOOT_COLS = ["Entry", "Item", "Reference", "LootMode"];
const creatureLoot = lootIndex(await table("creature_loot_template", LOOT_COLS));
const objectLoot = lootIndex(await table("gameobject_loot_template", LOOT_COLS));
const referenceLoot = lootIndex(await table("reference_loot_template", LOOT_COLS));
const vendorRows = await table("npc_vendor", ["entry", "item", "ExtendedCost"]);
const trainerSpell = await table("trainer_spell", ["TrainerId", "SpellId", "ReqAbility1", "ReqAbility2", "ReqAbility3", "ReqLevel"]);
const trainers = new Map((await table("trainer")).map((r) => [n(r, "Id"), r]));
const classStats = await table("player_class_stats");
const raceStats = new Map((await table("player_race_stats")).map((r) => [n(r, "Race"), r]));

/** Each item a loot table yields, references followed, in the default loot mode. */
function lootItems(index: Map<number, LootRow[]>, entry: number, into: Map<number, number>, source: number, seen = new Set<string>()): void {
  const key = `${index === referenceLoot ? "r" : "t"}${entry}`;
  if (seen.has(key)) return;
  seen.add(key);
  for (const row of index.get(entry) ?? []) {
    if ((row.mode & 1) === 0) continue;
    if (row.reference > 0) lootItems(referenceLoot, row.reference, into, source, seen);
    else if (!into.has(row.item) || into.get(row.item)! > source) into.set(row.item, source);
  }
}
/** Item -> the lowest creature entry outside a raid that drops it. */
const droppedBy = new Map<number, number>();
for (const c of [...creatureTemplate].sort((a, b) => n(a, "entry") - n(b, "entry"))) {
  if (n(c, "lootid") > 0 && spawnedCreatures.has(n(c, "entry"))) lootItems(creatureLoot, n(c, "lootid"), droppedBy, n(c, "entry"));
}
/** Item -> the lowest chest (gameobject type 3) entry outside a raid that holds it. */
const chestOf = new Map<number, number>();
for (const g of goTemplate) if (n(g, "type") === 3 && n(g, "Data1") > 0 && spawnedObjects.has(n(g, "entry"))) lootItems(objectLoot, n(g, "Data1"), chestOf, n(g, "entry"));
const vendorSold = new Set(vendorRows.filter((r) => n(r, "ExtendedCost") === 0).map((r) => n(r, "item")));
/** Items a profession recipe a trainer teaches creates (Spell.dbc effect 24, create item). */
const crafted = new Set<number>();
for (const r of trainerSpell) for (const e of effects(n(r, "SpellId"))) if (e.effect === 24 && e.itemType > 0) crafted.add(e.itemType);
/** A spell a trainer row teaches, or the spells a learn-effect row teaches (effect 36). */
const learnt = (spell: number) => effects(spell).filter((e) => e.effect === 36 && e.trigger > 0).map((e) => e.trigger);

/** Item -> the lowest quest id a member of this race and class can take that rewards it. */
function questRewards(race: number, cls: number, level: number): Map<number, number> {
  const out = new Map<number, number>();
  for (const q of quests) {
    const id = n(q, "ID");
    if (!started.has(id) || disabledQuests.has(id) || gatedQuests.has(id) || n(q, "MinLevel") > level) continue;
    const races = n(q, "AllowableRaces");
    if (races !== 0 && (races & (1 << (race - 1))) === 0) continue;
    const classes = questAddon.get(id) ?? 0;
    if (classes !== 0 && (classes & (1 << (cls - 1))) === 0) continue;
    for (const c of ["RewardItem1", "RewardItem2", "RewardItem3", "RewardItem4", ...[1, 2, 3, 4, 5, 6].map((k) => `RewardChoiceItemID${k}`)]) {
      const it = n(q, c);
      if (it > 0 && (!out.has(it) || out.get(it)! > id)) out.set(it, id);
    }
  }
  return out;
}

// ------------------------------------------------------------ item scoring

/** Stat keys a piece is scored on. */
type Stat =
  | "sta" | "str" | "agi" | "int" | "spi" | "armor" | "health" | "ap" | "spellDmg" | "healing" | "spellPower" | "mp5"
  | "hitR" | "spellHitR" | "critR" | "spellCritR" | "hasteR" | "expertiseR" | "arpR" | "defR" | "dodgeR" | "parryR" | "blockR" | "blockValue"
  | "hitPct" | "spellHitPct" | "critPct" | "spellCritPct" | "dodgePct" | "parryPct" | "blockPct" | "defSkill" | "weaponSkill";
type Stats = Partial<Record<Stat, number>>;

/** `item_template` stat types (ItemModType) as scored stats. */
const STAT_TYPE: Readonly<Record<number, readonly Stat[]>> = {
  1: ["health"], 3: ["agi"], 4: ["str"], 5: ["int"], 6: ["spi"], 7: ["sta"],
  12: ["defR"], 13: ["dodgeR"], 14: ["parryR"], 15: ["blockR"], 16: ["hitR"], 18: ["spellHitR"], 19: ["critR"], 21: ["spellCritR"],
  28: ["hasteR"], 30: ["hasteR"], 31: ["hitR", "spellHitR"], 32: ["critR", "spellCritR"], 36: ["hasteR"], 37: ["expertiseR"],
  38: ["ap"], 41: ["healing"], 42: ["spellDmg"], 43: ["mp5"], 44: ["arpR"], 45: ["spellPower"], 48: ["blockValue"],
};
/** SPELL_AURA_MOD_RATING's combat ratings (Unit.h CR_*) as scored stats. */
const RATING: Readonly<Record<number, Stat>> = { 1: "defR", 2: "dodgeR", 3: "parryR", 4: "blockR", 5: "hitR", 7: "spellHitR", 8: "critR", 10: "spellCritR", 17: "hasteR", 19: "hasteR", 23: "expertiseR", 24: "arpR" };
const DEFENSE_SKILL = 95;

/**
 * The stat weights per member, per point (a percent counts as roughly ten
 * points of its rating), and the spell schools whose damage counts
 * (SpellSchoolMask: holy 2, frost 16). Small and explicit: the raid kit
 * commits none to reuse.
 */
type Role = { weights: Stats; school: number; mhDps: number; ohDps: number };
const ROLES: Readonly<Record<LoadoutId, Role>> = {
  tank: { weights: { sta: 1, armor: 0.07, defR: 1, defSkill: 1.5, dodgeR: 0.8, parryR: 0.7, blockR: 0.5, blockValue: 0.3, dodgePct: 12, parryPct: 10, blockPct: 5, str: 0.5, agi: 0.6, hitR: 0.4, hitPct: 4, expertiseR: 0.4, ap: 0.15, critR: 0.2, health: 0.1, weaponSkill: 1 }, school: 0, mhDps: 1, ohDps: 0 },
  healer: { weights: { int: 1, spi: 0.7, healing: 0.8, spellPower: 1, mp5: 2, sta: 0.5, spellCritR: 0.5, spellCritPct: 7, hasteR: 0.4, armor: 0.005 }, school: 0, mhDps: 0, ohDps: 0 },
  mage: { weights: { spellDmg: 1, spellPower: 1, int: 0.5, spellHitR: 0.9, spellHitPct: 9, spellCritR: 0.6, spellCritPct: 8, hasteR: 0.6, sta: 0.3, spi: 0.1, mp5: 0.5, armor: 0.005 }, school: 16, mhDps: 0, ohDps: 0 },
  rogue: { weights: { agi: 1, str: 0.5, ap: 0.5, hitR: 0.9, hitPct: 9, critR: 0.7, critPct: 10, hasteR: 0.6, expertiseR: 0.8, arpR: 0.3, sta: 0.3, weaponSkill: 3, armor: 0.01 }, school: 0, mhDps: 4, ohDps: 2 },
  paladin: { weights: { str: 1, agi: 0.5, ap: 0.5, hitR: 0.8, hitPct: 8, critR: 0.7, critPct: 10, hasteR: 0.5, expertiseR: 0.8, sta: 0.3, int: 0.2, spellDmg: 0.1, spellPower: 0.2, mp5: 0.3, weaponSkill: 3, armor: 0.01 }, school: 2, mhDps: 4, ohDps: 0 },
};

function itemStats(r: Row, school: number): Stats {
  const out: Stats = {};
  const add = (k: Stat, v: number) => (out[k] = (out[k] ?? 0) + v);
  for (let k = 1; k <= 10; k++) {
    const v = n(r, `stat_value${k}`);
    if (v) for (const st of STAT_TYPE[n(r, `stat_type${k}`)] ?? []) add(st, v);
  }
  add("armor", n(r, "armor"));
  if (n(r, "block")) add("blockValue", n(r, "block"));
  // Equip effects (spell trigger 1): the classic pieces' attack power, spell damage, healing, hit and the like.
  for (let k = 1; k <= 5; k++) {
    if (n(r, `spelltrigger_${k}`) !== 1 || n(r, `spellid_${k}`) <= 0) continue;
    for (const e of effects(n(r, `spellid_${k}`))) {
      if (e.effect !== 6) continue;
      const v = e.amount;
      switch (e.aura) {
        case 99: add("ap", v); break;
        case 13: if (e.misc & school) add("spellDmg", v); break;
        case 135: add("healing", v); break;
        case 85: if (e.misc === 0) add("mp5", v); break;
        case 189: for (const [bit, st] of Object.entries(RATING)) if (e.misc & (1 << Number(bit))) add(st, v); break;
        case 54: add("hitPct", v); break;
        case 55: add("spellHitPct", v); break;
        case 52: add("critPct", v); break;
        case 57: add("spellCritPct", v); break;
        case 71: if (e.misc & (school || 126)) add("spellCritPct", v); break;
        case 47: add("parryPct", v); break;
        case 49: add("dodgePct", v); break;
        case 51: add("blockPct", v); break;
        case 158: add("blockValue", v); break;
        case 22: if (e.misc & 1) add("armor", v); break;
        case 34: add("health", v); break;
        case 29: {
          // SPELL_AURA_MOD_STAT: misc is the stat (0 str, 1 agi, 2 sta, 3 int, 4 spi), -1 all.
          const stats: Stat[] = ["str", "agi", "sta", "int", "spi"];
          for (const [i, st] of stats.entries()) if (e.misc === -1 || e.misc === i) add(st, v);
          break;
        }
        case 30: add(e.misc === DEFENSE_SKILL ? "defSkill" : "weaponSkill", v); break;
      }
    }
  }
  return out;
}
const weaponDps = (r: Row) => (n(r, "delay") > 0 ? ((n(r, "dmg_min1") + n(r, "dmg_max1") + n(r, "dmg_min2") + n(r, "dmg_max2")) / 2) / (n(r, "delay") / 1000) : 0);
const score = (stats: Stats, w: Stats) => Object.entries(stats).reduce((t, [k, v]) => t + (w[k as Stat] ?? 0) * v, 0);

// ---------------------------------------------------------- the brackets

/**
 * The item level a green or blue of each required level typically has: the
 * median over every uncommon or rare piece without a random property. Below
 * 58 it is the required level plus five; across the Burning Crusade it climbs
 * three item levels a level.
 */
const typicalIlvl = new Map<number, number>();
{
  const by = new Map<number, number[]>();
  for (const r of items) {
    const req = n(r, "RequiredLevel");
    if ((n(r, "class") === 2 || n(r, "class") === 4) && [2, 3].includes(n(r, "Quality")) && n(r, "RandomProperty") === 0 && n(r, "RandomSuffix") === 0 && n(r, "InventoryType") > 0 && req > 0) {
      (by.get(req) ?? by.set(req, []).get(req)!).push(n(r, "ItemLevel"));
    }
  }
  for (const [req, v] of by) typicalIlvl.set(req, v.sort((a, b) => a - b)[v.length >> 1]!);
}
/**
 * A bracket's item level window. Through the classic levels, what a player
 * three to eight levels below it wears, [typical(L-8), typical(L-3)]: the
 * design's item level L-3 to L+2, a few item levels under the blues of the
 * classic dungeons staged there. From the Burning Crusade brackets
 * (`LATE_WINDOW_FROM`) on, what a player zero to five levels below it wears,
 * [typical(L-5), typical(L)]: there item levels climb three a level, so the
 * classic lag left the level-70 party at item level 91-106 against its
 * dungeons' normal blues of 112-115, a tier under them; this window ends at
 * those blues (115 at 70, 100 at 65).
 */
const LATE_WINDOW_FROM = 65;
const windowOf = (level: number): [number, number] =>
  level >= LATE_WINDOW_FROM ? [typicalIlvl.get(level - 5)!, typicalIlvl.get(level)!] : [typicalIlvl.get(level - 8)!, typicalIlvl.get(level - 3)!];

const TEST_NAME = /\b(test|deprecated|unused|old|qa|monster|npc|debug)\b|\[ph\]|^zz/i;
const ITEM_FLAG_DEPRECATED = 0x10;
const ITEM_FLAG2_FACTION_HORDE = 1;

type SlotSpec = { slot: number; take: (r: Row) => boolean };
const isArmor = (sub: number) => (r: Row) => n(r, "class") === 4 && n(r, "subclass") === sub;
const inv = (...t: number[]) => (r: Row) => t.includes(n(r, "InventoryType"));
const weapon = (subs: readonly number[], ...invs: number[]) => (r: Row) => n(r, "class") === 2 && subs.includes(n(r, "subclass")) && invs.includes(n(r, "InventoryType"));

/** The armour type a member wears at a level, best first: plate from 40 (the trainer's Plate Mail), mail before. */
function armorTypes(member: LoadoutId, level: number): number[] {
  if (member === "healer" || member === "mage") return [1];
  if (member === "rogue") return [2];
  return level >= 40 ? [4, 3] : [3];
}
const ARMOR_SLOTS: readonly [number, number[]][] = [
  [EQUIP.head, [1]], [EQUIP.shoulders, [3]], [EQUIP.chest, [5, 20]], [EQUIP.waist, [6]], [EQUIP.legs, [7]], [EQUIP.feet, [8]], [EQUIP.wrists, [9]], [EQUIP.hands, [10]],
];
const ONE_HAND = [13, 21];

type Candidate = { r: Row; stats: Stats; score: number; source: { quest?: number; creature?: number; object?: number } };
type Chosen = { slot: number; c: Candidate; twoHand?: true };

function choose(member: LoadoutId, level: BracketLevel): { gear: Chosen[]; empty: number[]; window: [number, number] } {
  const raid = RAID_LOADOUTS[BRACKET_BUILDS[member]];
  const role = ROLES[member];
  const prof = PROFICIENCY[raid.class]!;
  const weapons = [...prof.weapons, ...(raid.weaponSkills ?? []).map((w) => w.subclass)];
  const window = windowOf(level);
  const rewards = questRewards(raid.race, raid.class, level);
  const pool: Candidate[] = [];
  for (const r of items) {
    const id = n(r, "entry");
    if (n(r, "class") !== 2 && n(r, "class") !== 4) continue;
    if (![2, 3].includes(n(r, "Quality"))) continue;
    if (n(r, "ItemLevel") < window[0] || n(r, "ItemLevel") > window[1] || n(r, "RequiredLevel") > level) continue;
    if (n(r, "RandomProperty") || n(r, "RandomSuffix") || n(r, "ScalingStatDistribution")) continue;
    if (n(r, "RequiredSkill") || n(r, "requiredspell") || n(r, "requiredhonorrank") || n(r, "RequiredCityRank") || n(r, "RequiredReputationFaction")) continue;
    if (n(r, "Map") || n(r, "area") || n(r, "duration") || n(r, "ItemLimitCategory") || n(r, "HolidayId")) continue;
    if (n(r, "Flags") & ITEM_FLAG_DEPRECATED || n(r, "FlagsExtra") & ITEM_FLAG2_FACTION_HORDE || TEST_NAME.test(s(r, "name"))) continue;
    const classes = n(r, "AllowableClass");
    const races = n(r, "AllowableRace");
    if (classes !== -1 && classes !== 0 && (classes & (1 << (raid.class - 1))) === 0) continue;
    if (races !== -1 && races !== 0 && (races & (1 << (raid.race - 1))) === 0) continue;
    if (races !== -1 && races !== 0 && (races & ALLIANCE_RACES) === 0) continue;
    const source = rewards.has(id) ? { quest: rewards.get(id)! } : droppedBy.has(id) ? { creature: droppedBy.get(id)! } : chestOf.has(id) ? { object: chestOf.get(id)! } : undefined;
    if (!source) continue;
    const stats = itemStats(r, role.school);
    pool.push({ r, stats, score: score(stats, role.weights), source });
  }
  const best = (take: (r: Row) => boolean, used: Set<number>, bonus: (c: Candidate) => number = () => 0): Candidate | undefined =>
    pool
      .filter((c) => take(c.r) && !used.has(n(c.r, "entry")) && c.score + bonus(c) > 0)
      .sort((a, b) => b.score + bonus(b) - (a.score + bonus(a)) || n(a.r, "entry") - n(b.r, "entry"))[0];
  const used = new Set<number>();
  const gear: Chosen[] = [];
  const empty: number[] = [];
  const put = (slot: number, c: Candidate | undefined, twoHand?: true) => {
    if (!c) return void empty.push(slot);
    used.add(n(c.r, "entry"));
    gear.push({ slot, c, ...(twoHand ? { twoHand } : {}) });
  };
  for (const [slot, invs] of ARMOR_SLOTS) {
    let c: Candidate | undefined;
    for (const sub of armorTypes(member, level)) if ((c = best((r) => isArmor(sub)(r) && inv(...invs)(r), used))) break;
    put(slot, c);
  }
  put(EQUIP.neck, best((r) => isArmor(0)(r) && inv(2)(r), used));
  put(EQUIP.back, best((r) => isArmor(1)(r) && inv(16)(r), used));
  put(EQUIP.finger1, best((r) => isArmor(0)(r) && inv(11)(r), used));
  put(EQUIP.finger2, best((r) => isArmor(0)(r) && inv(11)(r), used));
  put(EQUIP.trinket1, best((r) => isArmor(0)(r) && inv(12)(r), used));
  put(EQUIP.trinket2, best((r) => isArmor(0)(r) && inv(12)(r), used));
  const mh = (c: Candidate) => role.mhDps * weaponDps(c.r);
  const oh = (c: Candidate) => role.ohDps * weaponDps(c.r);
  const oneHanders = weapons.filter((w) => [0, 4, 7, 13, 15].includes(w));
  const twoHanders = weapons.filter((w) => [1, 5, 8, 10].includes(w));
  if (member === "tank") {
    put(EQUIP.mainHand, best(weapon(oneHanders, ...ONE_HAND), used, mh));
    put(EQUIP.offHand, best((r) => isArmor(6)(r) && inv(14)(r), used));
  } else if (member === "rogue") {
    put(EQUIP.mainHand, best(weapon(oneHanders, ...ONE_HAND), used, mh));
    put(EQUIP.offHand, best(weapon(oneHanders, 13, 22), used, oh));
  } else if (member === "paladin") {
    put(EQUIP.mainHand, best(weapon(twoHanders, 17), used, mh), true);
  } else {
    // A staff, or for the priest a mace and a held off-hand item when the pair scores more.
    const staff = best(weapon([10], 17), used);
    const mace = member === "healer" ? best(weapon(oneHanders, ...ONE_HAND), used) : undefined;
    const held = member === "healer" ? best((r) => isArmor(0)(r) && inv(23)(r), used) : undefined;
    if (mace && held && mace.score + held.score > (staff?.score ?? 0)) {
      put(EQUIP.mainHand, mace);
      put(EQUIP.offHand, held);
    } else put(EQUIP.mainHand, staff, true);
  }
  if (member === "paladin") put(EQUIP.ranged, best((r) => isArmor(7)(r) && inv(28)(r), used));
  else if (member === "healer" || member === "mage") put(EQUIP.ranged, best(weapon([19], 26), used));
  else put(EQUIP.ranged, best(weapon([16], 25), used));
  gear.sort((a, b) => a.slot - b.slot);
  return { gear, empty: empty.sort((a, b) => a - b), window };
}

// ---------------------------------------------------------- spells, supplies

/** A raid loadout's quest spells, each with the lowest level its class quest is taken at. */
function questSpellLevels(): Record<number, number> {
  const out: Record<number, number> = {};
  for (const member of MEMBERS) {
    const raid = RAID_LOADOUTS[BRACKET_BUILDS[member]];
    for (const qs of raid.questSpells) {
      let level = Infinity;
      for (const q of quests) {
        const classes = questAddon.get(n(q, "ID")) ?? 0;
        if (classes === 0 || (classes & (1 << (raid.class - 1))) === 0 || !started.has(n(q, "ID")) || disabledQuests.has(n(q, "ID"))) continue;
        const races = n(q, "AllowableRaces");
        if (races !== 0 && (races & (1 << (raid.race - 1))) === 0) continue;
        const taught = [n(q, "RewardSpell"), n(q, "RewardDisplaySpell")].filter((x) => x > 0).flatMap((x) => [x, ...learnt(x)]);
        if (!taught.includes(qs.spell)) continue;
        level = Math.min(level, n(q, "MinLevel") || n(q, "QuestLevel"));
      }
      if (!Number.isFinite(level)) throw new Error(`no class quest teaches ${qs.name} (${qs.spell}) to class ${raid.class}`);
      out[qs.spell] = level;
    }
  }
  return out;
}
const QUEST_SPELL_LEVELS = questSpellLevels();

// Plate from 40 rests on the warrior and paladin trainers' Plate Mail (750): a plate piece without it is mailed back at login.
for (const raid of [RAID_LOADOUTS.protwarrior, RAID_LOADOUTS.retpaladin]) {
  if (!trainerSpell.some((r) => n(r, "TrainerId") === raid.trainerId && n(r, "SpellId") === 750 && n(r, "ReqLevel") <= 40)) throw new Error(`trainer ${raid.trainerId} does not teach Plate Mail (750) by 40`);
}

function trainerRows(member: LoadoutId, level: number): (TrainerRow & { level: number })[] {
  const raid = RAID_LOADOUTS[BRACKET_BUILDS[member]];
  const t = trainers.get(raid.trainerId);
  if (!t || n(t, "Type") !== 0 || n(t, "Requirement") !== raid.class) throw new Error(`trainer ${raid.trainerId} is not class ${raid.class}'s`);
  return trainerSpell
    .filter((r) => n(r, "TrainerId") === raid.trainerId && n(r, "ReqLevel") <= level)
    .map((r) => ({ spell: n(r, "SpellId"), reqs: ["ReqAbility1", "ReqAbility2", "ReqAbility3"].map((c) => n(r, c)).filter((x) => x > 0), level: n(r, "ReqLevel") }));
}

/** What a member knows at a level, as the stager will write it: the talent-filtered trainer rows, learn effects resolved, and the level's quest spells. */
function knownSpells(member: LoadoutId, level: BracketLevel): { spells: number[]; rowLevel: Map<number, number> } {
  const raid = RAID_LOADOUTS[BRACKET_BUILDS[member]];
  const tree = TALENT_TREES[raid.class]!;
  const talents = picksAt(raid.talents, tree, talentOrder(raid.talents, tree), level - 9);
  const rows = trainerRows(member, level);
  const kept = raidTrainerSpells({ ...raid, talents }, rows, frameOf(tree));
  const rowLevel = new Map<number, number>();
  for (const r of rows) for (const sp of raid.trainerLearns?.[r.spell] ?? [r.spell]) rowLevel.set(sp, Math.min(rowLevel.get(sp) ?? 99, r.level));
  const spells = kept.flatMap((sp) => raid.trainerLearns?.[sp] ?? [sp]);
  for (const qs of raid.questSpells) if (QUEST_SPELL_LEVELS[qs.spell]! <= level) {
    spells.push(qs.spell);
    rowLevel.set(qs.spell, 0);
  }
  for (const t of talents) if (t.spellbook) spells.push(t.spell);
  return { spells: [...new Set(spells)].sort((a, b) => a - b), rowLevel };
}

/** The abilities the staging smoke looks for, by name: each one's highest rank the member knows at the level. */
const KEY_NAMES: Readonly<Record<LoadoutId, readonly string[]>> = {
  tank: ["Defensive Stance", "Taunt", "Sunder Armor", "Revenge", "Shield Block", "Thunder Clap"],
  healer: ["Heal", "Greater Heal", "Renew", "Power Word: Shield", "Power Word: Fortitude", "Resurrection"],
  mage: ["Frostbolt", "Frost Nova", "Arcane Intellect", "Blizzard", "Polymorph", "Cone of Cold"],
  rogue: ["Sinister Strike", "Eviscerate", "Slice and Dice", "Kick", "Stealth", "Evasion"],
  paladin: ["Seal of Righteousness", "Blessing of Might", "Devotion Aura", "Holy Light", "Hammer of Justice", "Redemption"],
};
function keySpells(member: LoadoutId, known: { spells: number[]; rowLevel: Map<number, number> }): number[] {
  const out: number[] = [];
  for (const name of KEY_NAMES[member]) {
    const ranks = known.spells.filter((sp) => spellName(sp) === name).sort((a, b) => (known.rowLevel.get(b) ?? 0) - (known.rowLevel.get(a) ?? 0) || b - a);
    if (ranks[0] !== undefined) out.push(ranks[0]);
  }
  return out;
}

const vendorOrMade = (id: number) => vendorSold.has(id) || crafted.has(id) || droppedBy.has(id);
type Consumable = { r: Row; amount: number };
/** The best consumable of a kind a player of the level may use: highest required level, then amount, then lowest id. */
function bestConsumable(level: number, take: (r: Row) => number | undefined, source: (id: number) => boolean = vendorOrMade): Row | undefined {
  const c: Consumable[] = [];
  for (const r of items) {
    if (n(r, "RequiredLevel") > level || n(r, "Map") || n(r, "area") || n(r, "RequiredSkill") || n(r, "requiredspell") || n(r, "ItemLimitCategory") || n(r, "Flags") & (ITEM_FLAG_DEPRECATED | 0x2) || n(r, "FlagsExtra") & ITEM_FLAG2_FACTION_HORDE) continue;
    if (TEST_NAME.test(s(r, "name")) || !source(n(r, "entry"))) continue;
    const amount = take(r);
    if (amount !== undefined && amount > 0) c.push({ r, amount });
  }
  c.sort((a, b) => n(b.r, "RequiredLevel") - n(a.r, "RequiredLevel") || b.amount - a.amount || n(a.r, "entry") - n(b.r, "entry"));
  return c[0]?.r;
}
/**
 * A consumable whose one use spell does exactly this, its amount: food is
 * aura 84 (health regeneration) alone; drink is aura 85 (mana regeneration)
 * with at most the drinking dummy (aura 226), so neither is a buff food; a
 * potion is effect 10 (heal) or 30 (energize mana) alone.
 */
const onlyEffect = (r: Row, want: (e: Effect) => boolean, extra: (e: Effect) => boolean = () => false): number | undefined => {
  if (n(r, "class") !== 0) return undefined;
  const spell = n(r, "spellid_1");
  if (spell <= 0 || n(r, "spellid_2") > 0) return undefined;
  const es = effects(spell);
  const main = es.filter(want);
  // A drink's amount rides on its dummy (the regeneration aura's base is -1): the larger is the amount.
  return main.length === 1 && es.every((e) => want(e) || extra(e)) ? Math.max(1, ...es.map((e) => e.amount)) : undefined;
};
const FOOD = (r: Row) => (n(r, "subclass") === 5 ? onlyEffect(r, (e) => e.effect === 6 && e.aura === 84) : undefined);
const DRINK = (r: Row) => (n(r, "subclass") === 5 ? onlyEffect(r, (e) => e.effect === 6 && e.aura === 85 && e.misc === 0, (e) => e.effect === 6 && e.aura === 226) : undefined);
const HEAL_POT = (r: Row) => (n(r, "subclass") === 1 ? onlyEffect(r, (e) => e.effect === 10) : undefined);
const MANA_POT = (r: Row) => (n(r, "subclass") === 1 ? onlyEffect(r, (e) => e.effect === 30 && e.misc === 0) : undefined);
const POISON = (prefix: string) => (r: Row) => (n(r, "class") === 0 && n(r, "subclass") === 8 && s(r, "name").startsWith(prefix) ? n(r, "ItemLevel") : undefined);
const BAG = (r: Row) => (n(r, "class") === 1 && n(r, "subclass") === 0 && n(r, "BagFamily") === 0 ? n(r, "ContainerSlots") : undefined);

const line = (r: Row, count: number): StockLine & { stack: number } => ({ item: n(r, "entry"), name: s(r, "name"), count, stack: Math.max(1, n(r, "stackable")) });
const MANA_USERS: readonly LoadoutId[] = ["healer", "mage", "paladin"];

/**
 * The stocks, the raid kit's (`raid-loadouts.ts`) where it has the line, so a
 * four-hour run with wipes does not run dry: 40 food, 60 drink for every mana
 * user, 40 healing and 40 mana potions, the rogue's poisons a stack each (an
 * hour a weapon, kept through death), and each class reagent a hundred, at
 * most five stacks: a group buff is cast again after every wipe (the raid
 * kit carries 200 candles and powders for its two groups).
 */
const STOCK = { food: 40, drink: 60, healingPotion: 40, manaPotion: 40, poison: 20, reagent: 100, reagentStacks: 5 } as const;

function supplies(member: LoadoutId, level: BracketLevel, known: { spells: number[]; rowLevel: Map<number, number> }): (StockLine & { stack: number })[] {
  const out: (StockLine & { stack: number })[] = [];
  const need = (what: string, r: Row | undefined, count: number) => {
    if (!r) throw new Error(`${member} at ${level}: no ${what}`);
    out.push(line(r, count));
  };
  const vendor = (id: number) => vendorSold.has(id);
  need("food", bestConsumable(level, FOOD, vendor), STOCK.food);
  if (MANA_USERS.includes(member)) need("drink", bestConsumable(level, DRINK, vendor), STOCK.drink);
  need("healing potion", bestConsumable(level, HEAL_POT), STOCK.healingPotion);
  if (MANA_USERS.includes(member)) need("mana potion", bestConsumable(level, MANA_POT), STOCK.manaPotion);
  if (member === "rogue") {
    need("instant poison", bestConsumable(level, POISON("Instant Poison"), vendor), STOCK.poison);
    need("deadly poison", bestConsumable(level, POISON("Deadly Poison"), vendor), STOCK.poison);
  }
  // Class reagents: what the top rank of each spell the member knows consumes (a lower rank's,
  // Prayer of Fortitude's Holy Candle beside its top rank's Sacred Candle, is never cast), sold by a vendor.
  const regs = [...new Set(topRanks(known).flatMap(reagents))].filter((id) => vendorSold.has(id) && item.has(id) && !(n(item.get(id)!, "Flags") & ITEM_FLAG_DEPRECATED)).sort((a, b) => a - b);
  for (const id of regs) {
    const r = item.get(id)!;
    const stack = Math.max(1, n(r, "stackable"));
    out.push(line(r, Math.min(STOCK.reagent, STOCK.reagentStacks * stack)));
  }
  return out;
}

/** Each spell name's top rank among what a member knows: the latest trainer level, then the highest id. */
function topRanks(known: { spells: number[]; rowLevel: Map<number, number> }): number[] {
  const byName = new Map<string, number>();
  for (const sp of known.spells) {
    const name = spellName(sp);
    const was = byName.get(name);
    if (was === undefined || (known.rowLevel.get(sp) ?? 0) > (known.rowLevel.get(was) ?? 0) || ((known.rowLevel.get(sp) ?? 0) === (known.rowLevel.get(was) ?? 0) && sp > was)) byName.set(name, sp);
  }
  return [...byName.values()].sort((a, b) => a - b);
}

/** Slots in the backpack and four bags kept free of supplies, as the raid kit keeps them (`RAID_BAG_RESERVE`): what the equipment move swaps out, the hearthstone, room to loot. */
const BAG_RESERVE = 16;
/** The slots a set's supplies take, each line at its own stack. */
const supplySlots = (lines: readonly { count: number; stack: number }[]) => lines.reduce((t, l) => t + Math.ceil(l.count / l.stack), 0);

// ------------------------------------------------------------- the money

// DurabilityCosts.dbc (id the item level, 29 multipliers: weapon subclass, then armour subclass + 21) and
// DurabilityQuality.dbc (id (quality + 1) * 2, a float), as `Player::DurabilityRepair` prices a repair.
const durabilityCosts = await dbc("DurabilityCosts");
const durabilityCostRow = new Map<number, number>();
for (let r = 0; r < durabilityCosts.recordCount; r++) durabilityCostRow.set(durabilityCosts.u32(r, 0), r);
const durabilityQualityDbc = await dbc("DurabilityQuality");
const qualityMod = new Map<number, number>();
for (let r = 0; r < durabilityQualityDbc.recordCount; r++) {
  const v = new DataView(new ArrayBuffer(4));
  v.setUint32(0, durabilityQualityDbc.u32(r, 1), true);
  qualityMod.set(durabilityQualityDbc.u32(r, 0), v.getFloat32(0, true));
}
/** Copper to repair one item from broken to whole, as the core prices it at a vendor without a discount. */
function fullRepair(entry: number): number {
  const r = item.get(entry);
  if (!r || n(r, "MaxDurability") === 0) return 0;
  const row = durabilityCostRow.get(n(r, "ItemLevel"));
  const mod = qualityMod.get((n(r, "Quality") + 1) * 2);
  if (row === undefined || mod === undefined) throw new Error(`item ${entry}: no repair cost row`);
  const k = n(r, "class") === 2 ? n(r, "subclass") : n(r, "subclass") + 21;
  return Math.floor(n(r, "MaxDurability") * durabilityCosts.u32(row, 1 + k) * mod);
}
const setRepair = (entries: readonly number[]) => entries.reduce((t, e) => t + fullRepair(e), 0);
/**
 * Full repairs the money buys: the raid kit's ratio. Its 1000 gold is about
 * ten full repairs of its dearest set (the plate tanks'), checked below.
 */
const REPAIRS = 10;
{
  const dearest = Math.max(...Object.values(RAID_LOADOUTS).map((l) => setRepair(l.gear.map((g) => g.item))));
  const ratio = RAID_MONEY / dearest;
  if (ratio < REPAIRS || ratio > REPAIRS + 1) throw new Error(`the raid kit's money buys ${ratio.toFixed(1)} full repairs of its dearest set; REPAIRS says ${REPAIRS}`);
}
/** A bracket member's money: `REPAIRS` full repairs of its set in whole gold, and never under `bracketMoney`'s floor. */
const moneyOf = (level: number, entries: readonly number[]) => Math.max(bracketMoney(level), Math.ceil((REPAIRS * setRepair(entries)) / 10_000) * 10_000);

/** Four bags: the roomiest general bag of the brackets' cloth, tailored at the level (Mageweave to 45, Runecloth to 60, Netherweave above). */
function bags(level: number): StockLine[] {
  const cloth = level >= 65 ? "Netherweave Bag" : level >= 50 ? "Runecloth Bag" : "Mageweave Bag";
  const r = items.find((x) => s(x, "name") === cloth && BAG(x));
  if (!r) throw new Error(`no ${cloth}`);
  return [line(r, 1), line(r, 1), line(r, 1), line(r, 1)];
}

// ------------------------------------------------------------ the estimate

/** Health, mana and armour at the level from base stats, race, and the gear (talents and buffs aside). */
function estimate(member: LoadoutId, level: number, gear: Chosen[]): { health: number; mana: number; armor: number } {
  const raid = RAID_LOADOUTS[BRACKET_BUILDS[member]];
  const base = classStats.find((r) => n(r, "Class") === raid.class && n(r, "Level") === level)!;
  const race = raceStats.get(raid.race)!;
  const sum = (k: Stat) => gear.reduce((t, g) => t + (g.c.stats[k] ?? 0), 0);
  const sta = n(base, "Stamina") + n(race, "Stamina") + sum("sta");
  const int = n(base, "Intellect") + n(race, "Intellect") + sum("int");
  const agi = n(base, "Agility") + n(race, "Agility") + sum("agi");
  const health = n(base, "BaseHP") + Math.min(sta, 20) + Math.max(sta - 20, 0) * 10 + sum("health");
  const mana = n(base, "BaseMana") > 0 ? n(base, "BaseMana") + Math.min(int, 20) + Math.max(int - 20, 0) * 15 : 0;
  return { health, mana, armor: sum("armor") + agi * 2 };
}

// --------------------------------------------------------------- the write

const SLOT_NAME = Object.fromEntries(Object.entries(EQUIP).map(([k, v]) => [v, k])) as Record<number, string>;
const lines: string[] = [];
const w = (x: string) => lines.push(x);
w(`/**`);
w(` * GENERATED by infra/fixtures/gen-bracket-loadouts.ts; do not edit by hand.`);
w(` * Read from the pinned core's base world SQL (azerothcore ${CORE_COMMIT.slice(0, 12)}) and the client's`);
w(` * Talent.dbc, TalentTab.dbc, Spell.dbc and Map.dbc: ids, numbers and short names only.`);
w(` * What it decides and why: bracket-loadouts.ts.`);
w(` *`);
w(` * Item level windows ([typical(L-8), typical(L-3)], the median item level of a green or blue of that required level):`);
w(` *   ${BRACKET_LEVELS.map((l) => `${l}: ${windowOf(l).join("-")}`).join(", ")}`);
w(` * Stat weights per point (a percent counts as its points; spell damage of the role's school only):`);
for (const m of MEMBERS) w(` *   ${m}: ${Object.entries(ROLES[m].weights).map(([k, v]) => `${k} ${v}`).join(", ")}${ROLES[m].mhDps ? `; weapon DPS ${ROLES[m].mhDps}${ROLES[m].ohDps ? ` main, ${ROLES[m].ohDps} off` : ""}` : ""}`);
w(` */`);
w(``);
w(`import type { BracketSet } from "./bracket-loadouts";`);
w(`import type { TalentTree } from "./brackets";`);
w(``);
w(`/** Talent.dbc for the five classes (warrior, paladin, rogue, priest, mage): each tree's talents, tier, column, every rank's spell and the prerequisite (1-based rank). */`);
w(`export const TALENT_TREES: Readonly<Record<number, TalentTree>> = {`);
for (const cls of CLASSES) {
  w(`  ${cls}: {`);
  w(`    class: ${cls},`);
  w(`    tabs: [`);
  for (const t of TALENT_TREES[cls]!.tabs) {
    w(`      {`);
    w(`        tabId: ${t.tabId},`);
    w(`        talents: [`);
    for (const r of t.talents) w(`          { talentId: ${r.talentId}, row: ${r.row}, col: ${r.col}, ranks: [${r.ranks.join(", ")}]${r.dependsOn ? `, dependsOn: { talentId: ${r.dependsOn.talentId}, rank: ${r.dependsOn.rank} }` : ""} },`);
    w(`        ],`);
    w(`      },`);
  }
  w(`    ],`);
  w(`  },`);
}
w(`};`);
w(``);
w(`/** The level each raid loadout's quest spell is taught at: the lowest MinLevel of a class quest that rewards it. */`);
w(`export const QUEST_SPELL_LEVELS: Readonly<Record<number, number>> = { ${Object.entries(QUEST_SPELL_LEVELS).map(([k, v]) => `${k}: ${v}`).join(", ")} };`);
w(``);
w(`/** Each bracket's item level window. */`);
w(`export const BRACKET_WINDOWS: Readonly<Record<number, readonly [number, number]>> = { ${BRACKET_LEVELS.map((l) => `${l}: [${windowOf(l).join(", ")}]`).join(", ")} };`);
w(``);
w(`/** Each bracket's five sets: gear (with the item_template facts the checks read and where it comes from), key spells, bags, supplies (each with its stack), money and the estimate. */`);
w(`export const BRACKET_SETS: Readonly<Record<number, Readonly<Record<string, BracketSet>>>> = {`);
const report: string[] = [];
for (const level of BRACKET_LEVELS) {
  w(`  ${level}: {`);
  for (const member of MEMBERS) {
    const { gear, empty } = choose(member, level);
    const known = knownSpells(member, level);
    const est = estimate(member, level, gear);
    const weakest = empty.length ? `${empty.map((x) => SLOT_NAME[x]).join(", ")} empty` : (() => {
      const g = [...gear].sort((a, b) => n(a.c.r, "ItemLevel") - n(b.c.r, "ItemLevel") || a.slot - b.slot)[0]!;
      return `${SLOT_NAME[g.slot]} (item level ${n(g.c.r, "ItemLevel")})`;
    })();
    const avg = gear.reduce((t, g) => t + n(g.c.r, "ItemLevel"), 0) / Math.max(1, gear.length);
    report.push(`${level} ${member}: ${gear.length} pieces, avg ilvl ${avg.toFixed(1)}, health ${est.health}, mana ${est.mana}, armor ${est.armor}, weakest ${weakest}`);
    w(`    // ${member}: ${gear.length} pieces, average item level ${avg.toFixed(1)}; about ${est.health} health, ${est.mana} mana, ${est.armor} armour; weakest: ${weakest}`);
    w(`    ${member}: {`);
    w(`      gear: [`);
    for (const g of gear) {
      const r = g.c.r;
      const src = g.c.source.quest ? `quest: ${g.c.source.quest}` : g.c.source.creature ? `creature: ${g.c.source.creature}` : `object: ${g.c.source.object}`;
      const flags2 = n(r, "FlagsExtra") & 3;
      w(
        `        { item: ${n(r, "entry")}, name: ${JSON.stringify(s(r, "name"))}, slot: ${g.slot}${g.twoHand ? ", twoHand: true" : ""}, itemClass: ${n(r, "class")}, subclass: ${n(r, "subclass")}, inv: ${n(r, "InventoryType")}, ilvl: ${n(r, "ItemLevel")}, req: ${n(r, "RequiredLevel")}, classes: ${n(r, "AllowableClass")}, races: ${n(r, "AllowableRace")}${flags2 ? `, flags2: ${flags2}` : ""}, source: { ${src} } },`,
      );
    }
    w(`      ],`);
    w(`      empty: [${empty.join(", ")}],`);
    w(`      keySpells: [${keySpells(member, known).join(", ")}],`);
    const bagLines = bags(level);
    const stock = supplies(member, level, known);
    const bagSlots = 16 + bagLines.reduce((t, b) => t + n(item.get(b.item)!, "ContainerSlots"), 0);
    if (supplySlots(stock) + BAG_RESERVE > bagSlots) throw new Error(`${member} at ${level}: supplies take ${supplySlots(stock)} of ${bagSlots} bag slots, leaving under ${BAG_RESERVE}`);
    const money = moneyOf(level, gear.map((g) => n(g.c.r, "entry")));
    report[report.length - 1] += `, supplies ${supplySlots(stock)}/${bagSlots} slots, money ${money / 10_000}g (full repair ${(setRepair(gear.map((g) => n(g.c.r, "entry"))) / 10_000).toFixed(1)}g)`;
    w(`      bags: [${bagLines.map((b) => `{ item: ${b.item}, name: ${JSON.stringify(b.name)}, count: ${b.count} }`).join(", ")}],`);
    w(`      supplies: [${stock.map((b) => `{ item: ${b.item}, name: ${JSON.stringify(b.name)}, count: ${b.count}, stack: ${b.stack} }`).join(", ")}],`);
    w(`      money: ${money},`);
    w(`      estimate: { health: ${est.health}, mana: ${est.mana}, armor: ${est.armor} },`);
    w(`    },`);
  }
  w(`  },`);
}
w(`};`);
await Bun.write(OUT, `${lines.join("\n")}\n`);
console.log(report.join("\n"));
console.log(`wrote ${OUT}`);
