/**
 * The live feed by run. A fan-out run (one agent driving a party or a raid)
 * puts each of its characters in the feed under its session id,
 * `<run-id>~<Character>` (`viewer/runs-source.ts`), so a ten-character raid
 * is ten positions; everything that counts or lists what is live counts and
 * lists runs, and reaches the characters from the run's one entry.
 */

import type { AgentPosition } from "@viewer/api-types";
import { liveListOrder } from "./mapview";

/** The run a feed id belongs to: a fan-out character's run, any other id itself. */
export function runIdOf(id: string): string {
  const at = id.indexOf("~");
  return at <= 0 ? id : id.slice(0, at);
}

/** Whether a feed id is a fan-out character's. */
export function isSeatId(id: string): boolean {
  return runIdOf(id) !== id;
}

/** One live run: its characters in the list's order (level, then name), the first of them its lead. */
export interface LiveGroup<T> {
  runId: string;
  seats: T[];
  lead: T;
}

/**
 * The feed grouped by run, in the list's order of each run's lead: a
 * single-character run is a group of one under its own id, a fan-out run's
 * characters one group under the run's.
 */
export function liveGroups<T extends Pick<AgentPosition, "runId" | "character" | "model" | "level"> & { effort?: string | null }>(list: readonly T[]): LiveGroup<T>[] {
  const by = new Map<string, T[]>();
  for (const p of liveListOrder(list)) {
    const id = runIdOf(p.runId);
    const seats = by.get(id);
    if (seats === undefined) by.set(id, [p]);
    else seats.push(p);
  }
  return [...by.entries()].map(([runId, seats]) => ({ runId, seats, lead: seats[0]! }));
}

/** How many runs the feed holds: a fan-out run's characters count once. */
export function liveRunCount(list: readonly Pick<AgentPosition, "runId">[]): number {
  return new Set(list.map((p) => runIdOf(p.runId))).size;
}

/** The chips' counts by run: each map with how many runs have a character on it, busiest first (`mapCounts`'s order). */
export function liveRunMapCounts(list: readonly Pick<AgentPosition, "runId" | "map">[]): [number, number][] {
  const runs = new Map<number, Set<string>>();
  for (const p of list) {
    const on = runs.get(p.map) ?? new Set<string>();
    on.add(runIdOf(p.runId));
    runs.set(p.map, on);
  }
  return [...runs.entries()].map(([m, s]): [number, number] => [m, s.size]).sort((a, b) => b[1] - a[1] || a[0] - b[0]);
}
