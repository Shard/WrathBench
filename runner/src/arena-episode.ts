/**
 * What the `arena` episode is beyond its pinned definition
 * (`runner/episodes/arena.json`): the match's format, and the two sides'
 * names.
 *
 * Both sides are one definition, so one hash and one staging hash, and yet
 * two characters of one name cannot stand on one world. The definition names
 * side A's; side B's are here, member by member, and `sideDefinition` is the
 * one place they are put in, in the party and in the directive alike.
 */

import { z } from "zod";
import type { ArenaFormat, ArenaMatchSide } from "./arena-match";
import type { CampaignDefinition } from "./campaign-def";

/** Defaults the operator may change; a change is a new episode id once a match has counted. */
export const ARENA_FORMAT: ArenaFormat = {
  size: 3,
  rounds: 3,
  prepMs: 10 * 60_000,
  breakMs: 2 * 60_000,
  roundCapMs: 5 * 60_000,
  mirror: true,
};

/**
 * An arena run's half of its match: which match, which side of it, and the
 * other side's characters, whom this run's record counts as the deployment's
 * own from its first row, as a party's members count each other.
 */
export const arenaLaunchSchema = z
  .object({
    match: z.string().min(1).max(160),
    side: z.enum(["a", "b"]),
    /** The maps the match's world may draw a round on (`arena.maps`). */
    maps: z.array(z.number().int().positive()).min(1).optional(),
    /** The side sent in first, and so gold, in round one (`ArenaPair.first`); side a when unsaid. */
    first: z.enum(["a", "b"]).optional(),
    opponents: z.array(z.string().regex(/^[1-9][0-9]{0,9}$/)).optional(),
  })
  .strict();
export type ArenaLaunch = z.infer<typeof arenaLaunchSchema>;

/** Side B's name for each of side A's. */
export const ARENA_SIDE_NAMES: Readonly<Record<string, string>> = { Magealda: "Magebryn", Priestalda: "Priestbryn", Roguealda: "Roguebryn" };

/** The arena definition as one side plays it. Any other definition, and side A's, is itself. */
export function sideDefinition(def: CampaignDefinition, side: ArenaMatchSide | undefined): CampaignDefinition {
  if (side !== "b" || def.party === undefined) return def;
  const renamed = (text: string): string => Object.entries(ARENA_SIDE_NAMES).reduce((t, [a, b]) => t.replaceAll(a, b), text);
  return {
    ...def,
    objective: def.objective === null || def.objective === undefined ? def.objective : renamed(def.objective),
    party: { ...def.party, members: def.party.members.map((m) => ({ ...m, character: renamed(m.character) })) },
  };
}
