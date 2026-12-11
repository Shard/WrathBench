/**
 * What the stager does to a party beyond the fixtures' data, as its own pure
 * builders give it: per member the scenario statements the offline write
 * makes (`partyScenario`, `buildStatements`: level, xp, money, position,
 * homebind, quest log, the spells that are not the trainer's, talents and
 * their spellbook abilities, glyphs, skills and the level's cap, riding), the
 * enchantments a raid set's worn pieces get, whether character creation's
 * leftovers are cleared, and the scenario's keys the leader carries; for the
 * group, the rested write after the last save (`buildRestedStatements`) and
 * the kind of group it is formed into (`groupKind`).
 *
 * Kept free of the stager's heavier imports (the SDK, SOAP, MySQL): the fleet
 * hashes it into a task episode's launch file (`infra/task-launch.ts`), and
 * the stager reads `groupKind`, `enchantTargets` and `clearsStarterLeftovers`
 * from here, so what is hashed is what it does.
 *
 * Not here, because no build can know it offline: the class trainer's spells,
 * which the stager reads from the world DB at staging time (fixed by the
 * AzerothCore pin, `infra/PINS.md`, not by any hash).
 */

import { dungeonByStaged } from "../../runner/src/dungeons";
import { buildRestedStatements, buildStatements, renderStatement } from "./apply";
import { isBracketLoadout } from "./bracket-loadouts";
import { partyScenario, partySpot, type Loadout } from "./loadouts";
import { isRaidLoadout, itemEnchantments } from "./raid-loadouts";
import type { Scenario } from "./scenarios";
import type { EnchantTarget } from "./apply";

/**
 * The group a request's members are formed into: a raid group outside a raid
 * (the core admits only one at a raid's door, `MapMgr::PlayerCannotEnter`),
 * a party everywhere else, whatever the level or the loadouts: a five-member
 * party at 80 outside a five-player instance is a party.
 */
export function groupKind(scenario: string): "party" | "raid" {
  return dungeonByStaged(scenario)?.kind === "raid" ? "raid" : "party";
}

/**
 * The worn pieces a loadout enchants or sockets, with the enchantments text a
 * client's enchanting and socketing leave (`itemEnchantments`): a raid set's
 * only. A level-20 set has none and its staging writes nothing more.
 */
export function enchantTargets(l: Loadout): EnchantTarget[] {
  if (!isRaidLoadout(l)) return [];
  return l.gear.flatMap((g) => {
    const enchantments = itemEnchantments(g);
    return enchantments === undefined ? [] : [{ entry: g.item, slot: g.slot, enchantments }];
  });
}

/**
 * Whether the stager clears what character creation left in a member's bags
 * (`starterLeftovers`): a bracket member's only. The level-20 and level-24
 * party (the scored Deadmines groups) and the level-80 kit stage as they
 * always have.
 */
export function clearsStarterLeftovers(l: Pick<Loadout, "level">): boolean {
  return isBracketLoadout(l);
}

/** The guid the statements are rendered for: a placeholder, so the text is the same for every character. */
const NO_GUID = 0;

export type StagedMemberState = {
  /** The offline scenario write, rendered (`renderStatement`), the trainer's spells left out. */
  statements: string[];
  enchants: EnchantTarget[];
  clearsStarterLeftovers: boolean;
  /** The scenario's keys, which the leader alone is given. */
  keys: readonly number[];
};

export type StagedState = {
  group: "party" | "raid";
  /** The write after the last save, the same for every member, rendered. */
  rested: string[];
  members: StagedMemberState[];
};

/**
 * The staged state of a party of `loadouts` (in member order, the first
 * leading) on the fixture scenario `staged` at `level`, as far as the build
 * determines it. Pure; throws where the stager would refuse (a member past
 * the scenario's spots).
 */
export function stagedState(staged: string, scenario: Scenario, level: number, loadouts: readonly Loadout[]): StagedState {
  return {
    group: groupKind(staged),
    rested: buildRestedStatements(NO_GUID).map(renderStatement),
    members: loadouts.map((l, i) => ({
      statements: buildStatements(NO_GUID, partyScenario(l, [], scenario, level, i)).map(renderStatement),
      enchants: enchantTargets(l),
      clearsStarterLeftovers: clearsStarterLeftovers(l),
      keys: i === 0 ? (scenario.keys ?? []) : [],
    })),
  };
}

/** How many start spots a solo staged character may draw on a scenario: its spots, or its one position. */
export function soloSpotCount(scenario: Pick<Scenario, "partySpots">): number {
  return Math.max(1, scenario.partySpots?.length ?? 0);
}

/**
 * A creation kit's scenario at its drawn spot: the fixture as written,
 * standing on that spot, with every level-ranged skill at the level's cap as
 * a character of the level has it. Nothing else of a loadout: no gear, no
 * trainer spells, no talents. Throws for a spot the scenario does not have.
 */
export function creationScenario(base: Scenario, spot: number): Scenario {
  const { partySpots: _spots, keys: _keys, ...rest } = base;
  return { ...rest, position: partySpot(base, spot), maxSkills: true };
}
