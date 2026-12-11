/**
 * What a proposer's brief is built from, read off the module ladder's
 * derivation (`viewer/module-ladder.ts`, the table `bun wb inspect modules`
 * prints): each scenario's cells as the brief's results, and the champion's
 * worst runs on each scenario as its evidence (`runner/src/module-evidence.ts`).
 *
 * Both splits go in. The brief keeps the climb split and withholds the rest
 * itself (`buildBrief`), so what decides what a proposer sees is in one place.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CellResult, RunEvidence } from "../runner/src/module-brief";
import { readRunEvidence } from "../runner/src/module-evidence";
import type { ArmCell, ModuleTable } from "../viewer/module-ladder";

/** The champion's runs a brief excerpts on each scenario: its worst. */
export const BRIEF_WORST_RUNS = 3;

/** A run's directory under the runs directory, live or archived; null when neither holds it. */
export function runDirIn(runsDir: string): (runId: string) => string | null {
  return (runId) => {
    for (const dir of [join(runsDir, runId), join(runsDir, "archive", runId)]) if (existsSync(join(dir, "meta.json"))) return dir;
    return null;
  };
}

const cellResult = (scenario: string, subject: string, arm: CellResult["arm"], c: ArmCell | undefined): CellResult[] =>
  c === undefined || c.mean === null ? [] : [{ scenario, subject, arm, mean: c.mean, n: c.n, sd: c.sd }];

/**
 * The results and the evidence for a brief on `champion` (`<id>@<hash12>`):
 * per scenario and subject the champion's, the control's and the module
 * alone's means; and on each scenario the champion's `worst` lowest-scoring
 * runs across subjects, read off their directories. A run whose directory is
 * gone is skipped.
 */
export function briefMaterialOf(
  table: ModuleTable,
  champion: string,
  runDirOf: (runId: string) => string | null,
  o: { routines?: readonly string[]; worst?: number } = {},
): { results: CellResult[]; evidence: RunEvidence[] } {
  const results: CellResult[] = [];
  const evidence: RunEvidence[] = [];
  for (const s of table.scenarios) {
    const id = s.scenario.id;
    const seeded = s.modules[champion] ?? {};
    const alone = s.alone[champion];
    for (const subject of table.subjects) {
      results.push(...cellResult(id, subject, "champion", seeded[subject]), ...cellResult(id, subject, "control", s.control[subject]));
      // The module alone has no subject: the same cell beside each subject's row.
      results.push(...cellResult(id, subject, "alone", alone));
    }
    const runs = Object.entries(seeded).flatMap(([subject, c]) => c.runIds.map((runId, k) => ({ runId, subject, score: c.scores[k]! })));
    runs.sort((a, b) => a.score - b.score || (a.runId < b.runId ? -1 : 1));
    for (const r of runs.slice(0, o.worst ?? BRIEF_WORST_RUNS)) {
      const dir = runDirOf(r.runId);
      if (dir === null) continue;
      evidence.push(readRunEvidence(dir, { scenario: id, subject: r.subject, score: r.score, ...(o.routines !== undefined ? { routines: o.routines } : {}) }));
    }
  }
  return { results, evidence };
}
