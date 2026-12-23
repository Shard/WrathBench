/** Match rows for the arena tests: two mirrored sides, and rounds decided by a word each. */

import { ARENA_MATCH_VERSION, roundOf, type ArenaColour, type ArenaMatch, type ArenaMatchSide, type ArenaReading } from "../../src/arena-match";
import { ARENA_EPISODE_ID } from "../../src/episodes";

export type Outcome = "a" | "b" | "draw" | "cap" | "a-stopped" | "b-stopped";

const KIT = [
  { member: "mage", role: "damage", race: 7, class: 8, spec: "frost" },
  { member: "priest", role: "healer", race: 1, class: 5, spec: "discipline" },
  { member: "rogue", role: "damage", race: 1, class: 4, spec: "combat" },
] as const;

export const GUIDS: Record<ArenaMatchSide, string[]> = { a: ["11", "12", "13"], b: ["21", "22", "23"] };

export function reading(side: ArenaMatchSide, winner: ArenaMatchSide | null, colourOfA: ArenaColour = "gold"): ArenaReading {
  const colour = (s: ArenaMatchSide): ArenaColour => ((s === "a") === (colourOfA === "gold") ? "gold" : "green");
  return {
    colour: colour(side),
    winner: winner === null ? null : colour(winner),
    map: { id: 559, name: "Nagrand Arena" },
    scoreboard: (["a", "b"] as const).flatMap((s) => GUIDS[s].map((guid, i) => ({ guid, colour: colour(s), killingBlows: s === winner && i === 0 ? 3 : 0, damage: s === "a" ? 100 : 10, healing: i === 1 ? 50 : 0 }))),
  };
}

function round(n: number, o: Outcome): ArenaMatch["rounds"][number] {
  const seen = { startedAt: n * 1000, endedAt: n * 1000 + 500 };
  if (o === "a-stopped" || o === "b-stopped") return roundOf(n, { a: null, b: null }, { startedAt: null, endedAt: null }, { stopped: o === "a-stopped" ? "a" : "b" });
  const winner = o === "a" || o === "b" ? o : null;
  // Rooms alternate, so nothing may key a result by colour.
  const colour = n % 2 === 0 ? "green" : "gold";
  return roundOf(n, { a: reading("a", winner, colour), b: reading("b", winner, colour) }, seen, o === "cap" ? "cap" : null);
}

export interface SideSpec {
  model: string;
  effort?: string | null;
  version?: string;
  tuple?: Record<string, unknown>;
}

export function match(id: string, a: SideSpec | string, b: SideSpec | string, outcomes: Outcome[] = ["a", "a", "a"], over: Partial<ArenaMatch> = {}): ArenaMatch {
  const side = (s: ArenaMatchSide, x: SideSpec | string): ArenaMatch["sides"]["a"] => {
    const spec = typeof x === "string" ? { model: x } : x;
    return {
      runId: `${id}-${s}`,
      entrant: spec.model,
      model: spec.model,
      platform: "openrouter",
      tuple: { harnessVersion: spec.version ?? "harness-1.0-5-gabcdef0", harness: "wrathbench", effort: spec.effort ?? null, loop: "program", yield: true, ...spec.tuple },
      roster: KIT.map((k, i) => ({ ...k, character: `${s}${k.member}`, guid: GUIDS[s][i]! })),
    };
  };
  return {
    v: ARENA_MATCH_VERSION,
    id,
    episode: ARENA_EPISODE_ID,
    startedAt: 1000,
    endedAt: 9000,
    format: { size: 3, rounds: 3, prepMs: 600_000, breakMs: 120_000, roundCapMs: 300_000, mirror: true },
    staging: null,
    sides: { a: side("a", a), b: side("b", b) },
    rounds: outcomes.map((o, i) => round(i + 1, o)),
    void: null,
    ...over,
  };
}
