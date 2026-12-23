/**
 * The arena ladder's private route, `GET /api/arena` (`api-types-arena.ts`):
 * every match row in the runs directory rated (`arena.ts`), each side's cost
 * off its own run, the pairs the config store's pool still owes, and the
 * matches being played.
 *
 * Private until the operator says otherwise: a public handle answers
 * `withheld()` before anything is read and never imports this module
 * (`api.ts`), the snapshot client refuses it, and the publisher renders
 * nothing of it.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ARENA_BEAT_STALE_MS, arenaStateFile } from "../infra/arena-record";
import { arenaPool, ARENA_POOL_KEY } from "../runner/src/arena-pool";
import { arenaMatchSchema, readArenaMatches, type ArenaMatch } from "../runner/src/arena-match";
import { readArenaSide } from "../runner/src/arena-side";
import type { ApiContext } from "./api-context";
import type { ArenaResponse } from "./api-types-arena";
import { arenaView, newerSeries, type ArenaPlaying } from "./arena";
import { fullRosterOf } from "./models";
import { runCostReading } from "./run-cost";

const STATE_ID = /^arena-state-(.+)\.json$/;

/**
 * The matches being played, off the state file each one's job keeps
 * (`infra/arena-record.ts`) and what its two runs say of the round they are in.
 * A file that is stale, does not read, or whose match has its row already is
 * no match being played; none of them is this route's to report.
 */
export function readArenaPlaying(runsDir: string, matches: readonly ArenaMatch[], now: number): ArenaPlaying[] {
  let names: string[];
  try {
    names = readdirSync(runsDir);
  } catch {
    return [];
  }
  return names.flatMap((file): ArenaPlaying[] => {
    const id = STATE_ID.exec(file)?.[1];
    if (id === undefined || file !== arenaStateFile(id) || matches.some((m) => m.id === id)) return [];
    try {
      if (now - statSync(join(runsDir, file)).mtimeMs >= ARENA_BEAT_STALE_MS) return [];
      const row = arenaMatchSchema.parse(JSON.parse(readFileSync(join(runsDir, file), "utf8")));
      if (row.id !== id) return [];
      const seen = (s: "a" | "b") => readArenaSide(join(runsDir, row.sides[s].runId));
      return [{ row, seen: { a: seen("a"), b: seen("b") } }];
    } catch {
      return [];
    }
  });
}

export function createArenaApi(ctx: ApiContext) {
  return async function arenaResponse(): Promise<Response> {
    const base = ctx.fleetRoster();
    const doc = base.doc as Record<string, unknown> | null;
    const runs = await ctx.resultRuns();
    const byId = new Map(runs.map((r) => [r.runId, r]));
    const { matches, refused } = readArenaMatches(ctx.runsDir);
    const now = Date.now();
    const body: ArenaResponse = arenaView({
      now,
      playing: readArenaPlaying(ctx.runsDir, matches, now),
      matches,
      refused,
      pool: arenaPool(doc?.[ARENA_POOL_KEY], fullRosterOf(base).models),
      series: runs.map((r) => r.harnessSeries).sort(newerSeries)[0] ?? null,
      costOf: (id) => {
        const run = byId.get(id);
        return run === undefined ? null : runCostReading(run);
      },
    });
    return ctx.pub(body, neverProjected);
  };
}

/** The route is never mounted on a public handle, so nothing of it has a public form. */
function neverProjected(): never {
  throw new Error("the arena ladder has no public form");
}
