/**
 * A levelling member's talents: the first `level - 9` points of its class's
 * 71-point raid build (`raid-loadouts.ts`), spent in an order a player could
 * click at every step. Pure; the rules are Talent.dbc's as `talent-trees.ts`
 * commits them (ids and numbers only), and the walk is the core's own check
 * (`Player::LearnTalent`): a talent in tier `row` needs `5 * row` points
 * already spent in its tree, and a talent with a prerequisite needs that
 * talent at the prerequisite's rank. A prerequisite the data does not hold
 * is skipped, as the core skips one it cannot look up (Sanctified
 * Retribution's).
 *
 * The order. The raid builds list their off-tree points first (the Protection
 * warrior's Arms and Fury, the Frost mage's Arcane), so a literal prefix would
 * make a level-30 tank an Arms warrior. The order is instead the build's main
 * tree (the one it spends most in) first, then each other tree it spends in,
 * most points first; within a tree tier by tier, and within a tier a
 * prerequisite before what needs it, then by column; every rank of a talent
 * before the next talent. Taken tier by tier, the points a tier needs are the
 * build's own points in the tiers above it, which the full build already
 * proves are enough.
 */

import type { LoadoutId, TalentFrame, TalentPick } from "./loadouts";
import type { RaidLoadoutId } from "./raid-loadouts";

/** The levelling brackets a party is staged at besides 20, 24 and 80: every classic and Burning Crusade dungeon's. */
export const BRACKET_LEVELS = [30, 35, 40, 45, 50, 55, 60, 65, 70, 75] as const;
export type BracketLevel = (typeof BRACKET_LEVELS)[number];
export function isBracketLevel(level: number): level is BracketLevel {
  return (BRACKET_LEVELS as readonly number[]).includes(level);
}

/** A bracket member's least money, in copper: a hundred times the level squared (9 gold at 30, 30 at 55, 49 at 70). The generator raises it to ten full repairs of the set where that is more (`bracket-loadouts.ts`). */
export const bracketMoney = (level: number): number => 100 * level * level;

/**
 * The level-20 party's five (same race, class and role), each on the raid
 * build of its class and role: the tree, the talents, the trainer and the
 * quest spells come from that raid loadout.
 */
export const BRACKET_BUILDS: Readonly<Record<LoadoutId, RaidLoadoutId>> = {
  tank: "protwarrior",
  healer: "holypriest",
  mage: "frostmage",
  rogue: "combatrogue",
  paladin: "retpaladin",
};

/** One talent as Talent.dbc has it: tree, tier, column, each rank's spell, and its prerequisite (1-based rank) when it has one. */
export type TalentRule = { talentId: number; row: number; col: number; ranks: readonly number[]; dependsOn?: { talentId: number; rank: number } };
/** A class's trees: what `talent-trees.ts` commits, a module talent frame with the prerequisites. */
export type TalentTree = { class: number; tabs: readonly { tabId: number; talents: readonly TalentRule[] }[] };

/** Points a talent tier needs in its tree first (`MAX_TALENT_RANK` in the core). */
export const POINTS_PER_TIER = 5;

/** The rules as the module's talent frame (`queryTalentTree`) has them, for the checks that read a frame. */
export function frameOf(tree: TalentTree): TalentFrame {
  return { class: tree.class, tabs: tree.tabs.map((t) => ({ tabId: t.tabId, talents: t.talents.map((x) => ({ talentId: x.talentId, row: x.row, col: x.col, maxRank: x.ranks.length, ranks: x.ranks })) })) };
}

/** A talent's rule and its tree, or undefined. */
export function ruleOf(tree: TalentTree, talentId: number): { tab: number; rule: TalentRule } | undefined {
  for (const t of tree.tabs) {
    const rule = t.talents.find((x) => x.talentId === talentId);
    if (rule) return { tab: t.tabId, rule };
  }
  return undefined;
}

/**
 * The build's points one at a time, as talent ids, in the order above. Throws
 * when a pick is not in the class's trees, or no order within a tier puts each
 * prerequisite first.
 */
export function talentOrder(build: readonly TalentPick[], tree: TalentTree): number[] {
  const byTab = new Map<number, TalentPick[]>();
  for (const p of build) {
    const r = ruleOf(tree, p.talentId);
    if (!r) throw new Error(`talent ${p.talentId} (${p.name}) is not in class ${tree.class}'s trees`);
    (byTab.get(r.tab) ?? byTab.set(r.tab, []).get(r.tab)!).push(p);
  }
  const spent = (ps: readonly TalentPick[]) => ps.reduce((n, p) => n + p.rank, 0);
  const tabs = [...byTab.entries()].sort((a, b) => spent(b[1]) - spent(a[1]) || a[0] - b[0]);
  const out: number[] = [];
  for (const [, picks] of tabs) {
    const rows = [...new Set(picks.map((p) => p.row))].sort((a, b) => a - b);
    for (const row of rows) {
      const left = picks.filter((p) => p.row === row).sort((a, b) => a.col - b.col || a.talentId - b.talentId);
      while (left.length) {
        // A same-tier prerequisite first: Deep Wounds after Impale, Enduring Winter after the Water Elemental.
        const i = left.findIndex((p) => {
          const dep = ruleOf(tree, p.talentId)!.rule.dependsOn;
          return !dep || !left.some((q) => q.talentId === dep.talentId);
        });
        if (i < 0) throw new Error(`tier ${row}: the prerequisites of ${left.map((p) => p.name).join(", ")} form a cycle`);
        const [p] = left.splice(i, 1);
        for (let k = 0; k < p!.rank; k++) out.push(p!.talentId);
      }
    }
  }
  return out;
}

/**
 * Walk a point order as the core would take it, one click at a time, and say
 * what it would refuse: a talent of another class, a rank past the talent's
 * last, a tier its tree has not reached, a prerequisite not yet at its rank.
 * Empty when every prefix is legal.
 */
export function walkTalentOrder(order: readonly number[], tree: TalentTree): string[] {
  const errors: string[] = [];
  const ranks = new Map<number, number>();
  const inTab = new Map<number, number>();
  order.forEach((talentId, step) => {
    const r = ruleOf(tree, talentId);
    if (!r) return void errors.push(`point ${step + 1}: talent ${talentId} is not class ${tree.class}'s`);
    const have = ranks.get(talentId) ?? 0;
    if (have >= r.rule.ranks.length) errors.push(`point ${step + 1}: talent ${talentId} already holds all ${r.rule.ranks.length} ranks`);
    const spentHere = inTab.get(r.tab) ?? 0;
    if (spentHere < r.rule.row * POINTS_PER_TIER) errors.push(`point ${step + 1}: talent ${talentId} is in tier ${r.rule.row + 1}, which needs ${r.rule.row * POINTS_PER_TIER} points in tree ${r.tab}; it has ${spentHere}`);
    const dep = r.rule.dependsOn;
    if (dep && ruleOf(tree, dep.talentId) && (ranks.get(dep.talentId) ?? 0) < dep.rank) {
      errors.push(`point ${step + 1}: talent ${talentId} needs talent ${dep.talentId} at ${dep.rank}; it holds ${ranks.get(dep.talentId) ?? 0}`);
    }
    ranks.set(talentId, have + 1);
    inTab.set(r.tab, spentHere + 1);
  });
  return errors;
}

/**
 * The picks the first `points` of an order buy: one per talent, at the rank
 * reached and that rank's spell, in the order first taken. A pick keeps the
 * build's `spellbook` mark (every one marked is a one-rank talent, so it is
 * the build's own rank) and gets its prerequisite from the rules.
 */
export function picksAt(build: readonly TalentPick[], tree: TalentTree, order: readonly number[], points: number): TalentPick[] {
  if (points > order.length) throw new Error(`${points} points asked of a ${order.length}-point build`);
  const ranks = new Map<number, number>();
  for (const id of order.slice(0, points)) ranks.set(id, (ranks.get(id) ?? 0) + 1);
  return [...ranks].map(([talentId, rank]) => {
    const { tab, rule } = ruleOf(tree, talentId)!;
    const base = build.find((p) => p.talentId === talentId)!;
    const dep = rule.dependsOn && ruleOf(tree, rule.dependsOn.talentId) ? rule.dependsOn : undefined;
    return {
      talentId,
      tab,
      row: rule.row,
      col: rule.col,
      rank,
      maxRank: rule.ranks.length,
      spell: rule.ranks[rank - 1]!,
      name: base.name,
      ...(base.spellbook ? { spellbook: true as const } : {}),
      ...(dep ? { dependsOn: dep } : {}),
    };
  });
}
