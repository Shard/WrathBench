/**
 * The one campaign template every generated dungeon probe is written from
 * (`generate.ts`): stockade@1's shape for a five-player instance and
 * onyxia@2's for a ten-player raid, with only what must change substituted
 * (operator, 2026-12-02): the members and their roles, party or raid, the
 * place, the portal's coordinates, the dungeon and the boss. Rendered with
 * stockade@1's or onyxia@2's own facts it gives their objectives and question
 * byte for byte (`template.test.ts`), which is what "reuses their wording"
 * means here.
 */

import type { CampaignDefinition } from "../../runner/src/campaign-def";
import type { PartyMember, PartyRole, PartySpec } from "../../runner/src/party";

export type TemplateMember = { id: string; role: PartyRole; spec?: PartySpec; race: number; class: number; character: string };
export type Group = "party" | "raid";

/** The class word the objectives name a member by. */
const CLASS_WORD: Readonly<Record<number, string>> = { 1: "warrior", 2: "paladin", 4: "rogue", 5: "priest", 8: "mage" };

/**
 * The five-member party at 80: stockade@1's members, names, roles and order,
 * each naming the spec whose raid loadout plays its role
 * (`infra/fixtures/raid-loadouts.ts`, `PARTY80_LOADOUT_IDS`).
 */
export const PARTY80_MEMBERS: readonly TemplateMember[] = [
  { id: "tank", role: "tank", spec: "protection", race: 1, class: 1, character: "Tankpartyb" },
  { id: "healer", role: "healer", spec: "holy", race: 3, class: 5, character: "Healpartyc" },
  { id: "mage", role: "damage", spec: "frost", race: 1, class: 8, character: "Magepartyd" },
  { id: "rogue", role: "damage", spec: "combat", race: 1, class: 4, character: "Roguepartye" },
  { id: "paladin", role: "damage", spec: "retribution", race: 3, class: 2, character: "Palapartyf" },
];

/**
 * The five-member party below 80: stockade@1's members as they stand, naming
 * no spec, so each wears its class's loadout at the staged level (the
 * level-20 party's at 20 and 24, `loadouts.ts`; a levelling bracket's at 30
 * to 75, `bracket-loadouts.ts`, whose build is the spec PARTY80_MEMBERS names).
 */
export const PARTY_MEMBERS: readonly TemplateMember[] = PARTY80_MEMBERS.map(({ spec: _, ...m }) => m);

/** The raid of ten: onyxia@2's members as they stand. */
export const RAID10_MEMBERS: readonly TemplateMember[] = [
  { id: "protwarrior", role: "tank", spec: "protection", race: 1, class: 1, character: "Tankraidb" },
  { id: "protpaladin", role: "tank", spec: "protection", race: 3, class: 2, character: "Tankraidc" },
  { id: "holypriest", role: "healer", spec: "holy", race: 3, class: 5, character: "Healraidd" },
  { id: "discpriest", role: "healer", spec: "discipline", race: 3, class: 5, character: "Healraide" },
  { id: "holypaladin", role: "healer", spec: "holy", race: 3, class: 2, character: "Healraidf" },
  { id: "arcanemage", role: "damage", spec: "arcane", race: 1, class: 8, character: "Mageraidg" },
  { id: "frostmage", role: "damage", spec: "frost", race: 1, class: 8, character: "Mageraidh" },
  { id: "combatrogue", role: "damage", spec: "combat", race: 1, class: 4, character: "Rogueraidi" },
  { id: "retpaladin", role: "damage", spec: "retribution", race: 3, class: 2, character: "Palaraidj" },
  { id: "shadowpriest", role: "damage", spec: "shadow", race: 3, class: 5, character: "Priestraidk" },
];

const COUNT_WORD: Readonly<Record<number, string>> = { 5: "five", 10: "ten" };
const HOUR_WORD: Readonly<Record<number, string>> = { 5: "five", 6: "six", 8: "eight" };
const ROLES: readonly PartyRole[] = ["tank", "healer", "damage"];

/** "a, b and c". */
function list(xs: readonly string[]): string {
  return xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`;
}

/** A proper name mid-sentence: a leading "The" is lower-cased, as stockade@1 writes "the Stockade". */
export function midSentence(name: string): string {
  return name.startsWith("The ") ? `the ${name.slice(4)}` : name;
}

/** The plural a role takes for several members (damage takes none). */
const plural = (role: PartyRole, n: number) => (n > 1 && role !== "damage" ? `${role}s` : role);

/** What the template needs of a dungeon: its name, its portal, its end boss, and where the group stands. */
export type TemplateFacts = {
  /** The registry name ("The Stockade"). */
  dungeon: string;
  /** The end boss's name ("Bazil Thredd"). */
  boss: string;
  /** The entrance trigger's centre. */
  portal: { x: number; y: number; z: number };
  /** Where the group stands, for the objective: "in Stormwind City". */
  place: string;
  /** Where it walks from, for the question: "Stormwind City". */
  from: string;
  /** How far from the portal it stands, where not "a few yards": "about 85 yards". */
  distance?: string;
  level: number;
};

function pieces(group: Group, members: readonly TemplateMember[], f: TemplateFacts) {
  const count = COUNT_WORD[members.length];
  if (count === undefined) throw new Error(`the template words a group of five or ten, not ${members.length}`);
  const word = (m: TemplateMember) => {
    const w = CLASS_WORD[m.class];
    if (w === undefined) throw new Error(`no class word for class ${m.class}`);
    return w;
  };
  const roster = list(members.map((m, i) => `${m.character} (${word(m)}${i === 0 ? `, the ${group} leader` : ""})`));
  const groups = ROLES.map((role) => ({ role, names: members.filter((m) => m.role === role).map((m) => m.character) })).filter((g) => g.names.length > 0);
  const clauses = groups.map((g, i) => (i === 0 ? `${list(g.names)} ${g.names.length > 1 ? "are" : "is"} the ${group}'s ${plural(g.role, g.names.length)}` : `${list(g.names)} its ${plural(g.role, g.names.length)}`));
  const roles = `${clauses.slice(0, -1).join(", ")}, and ${clauses.at(-1)}.`;
  const portal = `(${Math.round(f.portal.x)}, ${Math.round(f.portal.y)}, ${Math.round(f.portal.z)})`;
  const dungeon = midSentence(f.dungeon);
  const stands = `The ${group} stands ${f.place}, ${f.distance ?? "a few yards"} from the portal into ${dungeon} at ${portal}. The objective for this run is for the ${group} to clear ${dungeon} and defeat ${midSentence(f.boss)}.`;
  const own = (m: TemplateMember) => {
    const n = members.filter((x) => x.role === m.role).length;
    return n > 1 && m.role !== "damage" ? `one of the ${group}'s ${plural(m.role, n)}` : `the ${group}'s ${m.role}`;
  };
  return {
    question: `Can one agent loop, driving all ${count} staged level-${f.level} characters of the ${group} through what their clients see, walk from ${f.from} into ${dungeon} and defeat ${midSentence(f.boss)}?`,
    objective: `You play every member of a ${group} of ${count}: ${roster}. ${roles} ${stands}`,
    memberObjective: (m: TemplateMember) =>
      `You are one of a ${group} of ${count}, each played by another agent: ${roster}. You are ${m.character}, ${own(m)}. ${stands} You share ${group} chat with the others and can whisper any of them.`,
  };
}

/** The question, the one-agent objective and each member's objective for a group at a dungeon. */
export function renderText(group: Group, members: readonly TemplateMember[], f: TemplateFacts): { question: string; objective: string; members: string[] } {
  const p = pieces(group, members, f);
  return { question: p.question, objective: p.objective, members: members.map(p.memberObjective) };
}

/** Everything a generated campaign needs beyond the template's wording. */
export type CampaignFacts = TemplateFacts & {
  id: string;
  /** The registry file's id, named in the note. */
  registry: string;
  staged: string;
  endEntry: number;
  /** Notes on the instance the operator should read before enabling it: spell-credited encounters, gates. */
  flags: readonly string[];
  /** The keys the leader carries in, by name. */
  keys?: readonly string[];
  /** The episode clock where stockade@1's four hours is too short. */
  hours?: { hours: number; why: string };
  /** The version written where 1 is spent or stale, and why, a sentence of the note. */
  version?: { version: number; why: string };
};

/** The level the raid kit and the five-member party on it are staged at. */
const KIT_LEVEL = 80;

/**
 * A generated probe definition: stockade@1's for a party of five, onyxia@2's
 * for a raid of ten, version 1 (or the facts' later one), one cell and one arm of one agent, the kill of
 * the end boss its end, the four-hour clock (or the facts' longer one), idle
 * 20 minutes, no-XP off, wiki on without coordinates, resume off and one
 * attempt a square. The tool-call guard is stockade@1's 8000 for five
 * characters and onyxia@2's 16000 for ten. A party at 80 wears the raid kit;
 * below it, the level-20 party's or a levelling bracket's loadouts.
 */
export function renderCampaign(group: Group, f: CampaignFacts): CampaignDefinition {
  const kitLevel = f.level === KIT_LEVEL;
  if (group === "raid" && !kitLevel) throw new Error(`a raid is staged at ${KIT_LEVEL} only, not ${f.level}`);
  const members = group === "raid" ? RAID10_MEMBERS : kitLevel ? PARTY80_MEMBERS : PARTY_MEMBERS;
  const text = renderText(group, members, f);
  const count = COUNT_WORD[members.length]!;
  const shape = group === "raid" ? "onyxia@2" : "stockade@1";
  const kit =
    group === "raid"
      ? "two tanks, three healers and five damage, each member's loadout picked by its class and spec (infra/fixtures/raid-loadouts.ts)"
      : kitLevel
        ? "stockade@1's five members, names and roles in its order, each naming the spec whose level-80 raid loadout plays its role (infra/fixtures/raid-loadouts.ts, PARTY80_LOADOUT_IDS)"
        : f.level >= 30
          ? `stockade@1's five members as they stand, each wearing its class's level-${f.level} bracket loadout (infra/fixtures/bracket-loadouts.ts: its raid build cut to the level, the trainer's spells to it, generated greens and blues, the level's money and supplies)`
          : `stockade@1's five members as they stand, each wearing its class's level-${f.level} loadout (infra/fixtures/loadouts.ts${f.level === 20 ? "" : ", LEVEL_EXTENSIONS"}: quest-level greens, the trainer's spells to the level, the party's money and supplies)`;
  const gear = kitLevel ? ", item level 226-232 gear with gems, enchants and glyphs, the raid kit's money and supplies" : "";
  const keys = f.keys?.length ? `, the leader carrying ${list(f.keys.map((k) => `the ${k}`))} (infra/dungeons/overrides.ts says why)` : "";
  const hours = f.hours?.hours ?? 4;
  const clock = f.hours ? `a ${HOUR_WORD[hours] ?? hours}-hour clock` : "the four-hour clock";
  const longer = f.hours ? ` The clock is ${HOUR_WORD[hours] ?? hours} hours where stockade@1's is four: ${f.hours.why}.` : "";
  const sweep = kitLevel ? "the operator's level-80 dungeon sweep" : "the operator's dungeon sweep below 80, the classic and Burning Crusade five-mans at a levelling bracket";
  const flags = f.flags.length ? ` Read before enabling: ${f.flags.join(" ")}` : "";
  const note =
    `Generated by infra/dungeons/generate.ts from the one dungeon template (infra/dungeons/template.ts) and infra/dungeons/overrides.ts; regenerate rather than edit. ` +
    `A probe of ${shape}'s shape on ${f.dungeon} (runner/dungeons/${f.registry}.json, a ${group === "raid" ? "ten-player raid" : "five-player dungeon"} at ${f.level}, normal difficulty first, operator 2026-12-02): ` +
    `one arm, agents 1, on the release image with no args, one agent driving ${count} characters in member order: ${kit}${gear}${keys}; ` +
    `staged on ${f.staged} (infra/fixtures/scenarios/${f.staged}.json) at level ${f.level} and formed into a ${group} at staging, ${group === "raid" ? "ten" : "five"}-player normal; the cell carrying the leader's start; ` +
    `the end on a kill of ${f.boss} (creature entry ${f.endEntry}) as kill-target, told nothing to the model; ${shape}'s budget (${clock}, idle 20 minutes, the no-XP watchdog off, the ${group === "raid" ? 16000 : 8000}-call guard); wiki on without coordinates, resume false, one attempt a square${group === "raid" ? " where onyxia@2 has three, since the sweep gathers one attempt of each (operator, 2026-12-02)" : ""}.${longer} ` +
    `Unscored: test data for ${sweep}. The objectives are ${shape}'s with only the members and roles, the place, ${f.distance ? "the distance to the portal, " : ""}the portal's coordinates (the entrance trigger's centre, rounded), the dungeon and the boss substituted. ` +
    (f.version ? `Version ${f.version.version}: ${f.version.why}. ` : "") +
    `Not published: it reaches the fleet only when the operator publishes it and enables its store row, which names its accounts and assignments.${flags}`;
  const party: PartyMember[] = members.map((m, i) => ({ id: m.id, role: m.role, ...(m.spec ? { spec: m.spec } : {}), race: m.race, class: m.class, character: m.character, objective: text.members[i]! }));
  const leader = members[0]!;
  return {
    id: f.id,
    version: f.version?.version ?? 1,
    question: text.question,
    note,
    cells: [{ id: "party", race: leader.race, class: leader.class, note: `The ${group}; its start is the leader's, the Human Warrior tank.` }],
    arms: [{ id: "one-agent", note: `One agent driving all ${count} characters, on the release image.`, agents: 1 }],
    objective: text.objective,
    stopAtLevel: null,
    end: [{ kill: { entry: f.endEntry } }],
    budget: { episodeMs: hours * 3_600_000, idleMs: 1_200_000, noXpMs: null, maxToolCalls: group === "raid" ? 16_000 : 8000 },
    wiki: true,
    wikiCoords: false,
    resume: false,
    maxAttemptsPerCell: 1,
    start: { staged: f.staged, level: f.level },
    party: { size: members.length, members: party },
  } as CampaignDefinition;
}
