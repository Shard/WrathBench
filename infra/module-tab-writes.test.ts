/**
 * The modules page's admin controls (`dashboard/src/lib/modules.ts`) write
 * what the store's own writers write: approve, reject and retire a status set
 * as `withModuleStatuses` sets one, and make champion what `bun wb modules
 * assign <suite> <ref> --champion --yes` writes, the command the research
 * loop's held-promotion reason names under `approve: "operator"`. Here rather
 * than beside the page's other tests: the dashboard's compiler settings do not
 * take the runner's writers.
 */

import { describe, expect, test } from "bun:test";
import { withChampion, withStatus } from "../dashboard/src/lib/modules";
import { withModuleStatuses } from "../runner/src/module-store";
import { assignToSuite } from "../runner/src/modules";

const row = {
  version: 2,
  enabled: true,
  subjects: [{ model: "p", runsPerCell: 2 }],
  modules: [
    { ref: "base@000000000001", status: "promoted", addedAt: 1 },
    { ref: "cand@000000000002", status: "proposed", reason: "waiting", addedAt: 2, against: "base@000000000001" },
  ],
  champion: "base@000000000001",
};

describe("the modules page's writes are the store's own", () => {
  test("approve, reject and retire set a status as withModuleStatuses does", () => {
    for (const status of ["screening", "rejected", "retired", "proposed"] as const) {
      const theirs = withModuleStatuses(row, [{ ref: "cand@000000000002", status, ...(status === "proposed" ? { reason: "waiting" } : {}) }], { now: 99 });
      expect(theirs.ok).toBe(true);
      expect(withStatus(row, "cand@000000000002", status)).toEqual((theirs as { row: Record<string, unknown> }).row);
    }
  });

  test("make champion on a held row writes what the held-promotion reason's command writes", () => {
    const held = { ...row, modules: [row.modules[0]!, { ref: "cand@000000000002", status: "held", reason: "validation: promote: …; waits for the operator to make it the champion", addedAt: 2 }] };
    expect(withChampion(held, "cand@000000000002")).toEqual(assignToSuite(held, "ml", "cand@000000000002", { champion: true, now: 99 }) as Record<string, unknown>);
  });
});
