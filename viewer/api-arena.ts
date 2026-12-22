/**
 * The arena ladder's private route, `GET /api/arena` (`api-types-arena.ts`):
 * every match row in the runs directory rated (`arena.ts`), each side's cost
 * off its own run, and the pairs the config store's pool still owes.
 *
 * Private until the operator says otherwise: a public handle answers
 * `withheld()` before anything is read and never imports this module
 * (`api.ts`), the snapshot client refuses it, and the publisher renders
 * nothing of it.
 */

import { arenaPool, ARENA_POOL_KEY } from "../runner/src/arena-pool";
import { readArenaMatches } from "../runner/src/arena-match";
import type { ApiContext } from "./api-context";
import type { ArenaResponse } from "./api-types-arena";
import { arenaView, newerSeries } from "./arena";
import { fullRosterOf } from "./models";
import { runCostReading } from "./run-cost";

export function createArenaApi(ctx: ApiContext) {
  return async function arenaResponse(): Promise<Response> {
    const base = ctx.fleetRoster();
    const doc = base.doc as Record<string, unknown> | null;
    const runs = await ctx.resultRuns();
    const byId = new Map(runs.map((r) => [r.runId, r]));
    const { matches, refused } = readArenaMatches(ctx.runsDir);
    const body: ArenaResponse = arenaView({
      now: Date.now(),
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
