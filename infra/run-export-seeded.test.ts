/**
 * The run export (`run-export.ts`) carries no run of a campaign that seeds a
 * workspace: a run that took an assigned module, its campaign's control run,
 * and a launch the roster wrote a `seed.json` for that never ran are in no
 * row, and no row carries a module's text. It reads the public handle, so
 * this pins that the handle's withheld rule (`isWithheldSeededRun`) reaches it.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeSeedFile } from "../runner/src/seed";
import { moduleDoc } from "../runner/test/fixtures/module-store";
import { DEAD_RUN, poisonedRunsDir } from "../runner/test/fixtures/poisoned-runs";
import { PLAY_MAIN } from "../runner/test/fixtures/seed-modules";
import { exportRuns, type RunExportRow } from "./run-export";

const SENTINEL = "sentinel-exported-module-0d2b";
const SEEDED = "probe-assigned-a1";
const CONTROL = "probe-assigned-control-a1";
const STUB = "probe-assigned-stub-a1";
const PLAIN = "probe-plain-a1";

/** A copy of the fixture's model run as a probe square of `campaign`, its arms as given. */
function probeCopy(runs: string, to: string, campaign: string, arms: { id: string; seed?: "assigned" }[], arm: string): void {
  const dir = join(runs, to);
  cpSync(join(runs, DEAD_RUN), dir, { recursive: true, preserveTimestamps: true });
  const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8").split(DEAD_RUN).join(to)) as { config: Record<string, unknown> };
  meta.config = { ...meta.config, episode: "probing", campaign, campaignVersion: 1, cell: "a", arm };
  writeFileSync(join(dir, "meta.json"), JSON.stringify(meta));
  const definition = { id: campaign, version: 1, cells: [{ id: "a", race: 1, class: 1 }], arms };
  writeFileSync(join(dir, "campaign.json"), JSON.stringify({ campaign, version: 1, hash: "sha256:0", cell: definition.cells[0], arm: arms.find((a) => a.id === arm), definition }));
  const traj = readFileSync(join(dir, "trajectory.jsonl"), "utf8").split(DEAD_RUN).join(to);
  writeFileSync(join(dir, "trajectory.jsonl"), traj);
}

let rows: RunExportRow[];

beforeAll(async () => {
  delete process.env["CLICKHOUSE_URL"];
  const runs = poisonedRunsDir();
  const arms = [{ id: "control" }, { id: "seeded", seed: "assigned" as const }];
  probeCopy(runs, SEEDED, "assigned-probe", arms, "seeded");
  probeCopy(runs, CONTROL, "assigned-probe", arms, "control");
  probeCopy(runs, PLAIN, "plain-probe", [{ id: "base" }], "base");
  const doc = moduleDoc("starter", { "main.ts": `${PLAY_MAIN}// ${SENTINEL}\n` });
  const file = { id: doc.id, hash: doc.hash, files: doc.files };
  writeSeedFile(join(runs, SEEDED), file);
  mkdirSync(join(runs, STUB), { recursive: true });
  writeFileSync(join(runs, STUB, "campaign.json"), readFileSync(join(runs, SEEDED, "campaign.json")));
  writeSeedFile(join(runs, STUB), file);
  rows = await exportRuns({ runsDir: runs, configDbPath: join(runs, "no-config.sqlite") });
}, 60_000);

describe("the run export and seeded workspaces", () => {
  test("no row for a run of a campaign whose arm takes an assigned module, nor for its launch files; the plain probe is exported", () => {
    const text = JSON.stringify(rows);
    for (const id of [SEEDED, CONTROL, STUB]) expect(`${id}: ${text.includes(id)}`).toBe(`${id}: false`);
    expect(rows.some((r) => r.runId === PLAIN)).toBe(true);
    expect(text).not.toContain(SENTINEL);
  });
});
