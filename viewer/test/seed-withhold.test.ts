/**
 * A seeded workspace's run is never published, and neither is any other run
 * of a campaign that seeds an arm (`isWithheldSeededRun`; operator,
 * 2026-12-07: seeds and their results are private for now). A seeded run's
 * trace carries its files in `read_file` results, and its control runs are
 * what its results are read against.
 *
 * Over the poisoned fixture plus three probe copies of a model's run (a
 * seeded square, its campaign's control square, and a square of a campaign
 * that seeds nothing), the first two with a sentinel in a file read: the public
 * handle withholds the first two from every listing and route and hands them
 * back as unpublished, and publishes the third; the private handle serves all.
 */
import { describe, expect, test } from "bun:test";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createApi } from "../api";
import { createRenderer } from "../snapshot";
import { isWithheldSeededRun } from "../runs-source";
import { DEAD_RUN, poisonedRunsDir } from "../../runner/test/fixtures/poisoned-runs";

const SENTINEL = "sentinel-seeded-file-5e02";
const SEEDED = "probe-seeded-a1";
const CONTROL = "probe-control-a1";
const PLAIN = "probe-plain-a1";
const HASH = "0123456789ab".padEnd(64, "c");

/** A copy of the fixture's model run as a probe square of `campaign`, its arms as given, and `seed` in its config when set. */
function probeCopy(runs: string, to: string, campaign: string, arms: { id: string; args?: string[] }[], arm: string, seed: boolean): void {
  const dir = join(runs, to);
  cpSync(join(runs, DEAD_RUN), dir, { recursive: true, preserveTimestamps: true });
  const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8").split(DEAD_RUN).join(to)) as { config: Record<string, unknown> };
  meta.config = {
    ...meta.config,
    episode: "probing",
    campaign,
    campaignVersion: 1,
    cell: "a",
    arm,
    ...(seed ? { seed: { id: "starter", hash: HASH, files: ["main.ts"] } } : {}),
  };
  writeFileSync(join(dir, "meta.json"), JSON.stringify(meta));
  const definition = { id: campaign, version: 1, cells: [{ id: "a", race: 1, class: 1 }], arms };
  writeFileSync(join(dir, "campaign.json"), JSON.stringify({ campaign, version: 1, hash: "sha256:0", cell: definition.cells[0], arm: arms.find((a) => a.id === arm), definition }));
  const lines = readFileSync(join(dir, "trajectory.jsonl"), "utf8").split(DEAD_RUN).join(to).trimEnd().split("\n");
  lines.splice(2, 0, JSON.stringify({ ts: 1220, t: "snippet_result", turn: 1, call: 9, name: "read_file", isError: false, text: `// ${campaign === "seeded-probe" ? SENTINEL : "plain"}` }));
  writeFileSync(join(dir, "trajectory.jsonl"), `${lines.join("\n")}\n`);
}

function fixture(): string {
  const runs = poisonedRunsDir();
  const seededArms = [{ id: "control" }, { id: "seeded", args: ["--seed", `starter@${HASH.slice(0, 12)}`] }];
  probeCopy(runs, SEEDED, "seeded-probe", seededArms, "seeded", true);
  probeCopy(runs, CONTROL, "seeded-probe", seededArms, "control", false);
  probeCopy(runs, PLAIN, "plain-probe", [{ id: "base" }], "base", false);
  return runs;
}

const handleFor = (runs: string, publicMode: boolean) => createApi({ runsDir: runs, tilesDir: join(runs, "no-tiles"), publicMode, moduleUrl: "http://127.0.0.1:1" });

describe("a public handle withholds every run of a campaign that seeds a workspace", () => {
  test("read off the run's directory: a seeded arm in its campaign file, or a seed in its config", () => {
    const runs = fixture();
    expect(isWithheldSeededRun(runs, SEEDED, "seeded-probe")).toBe(true);
    expect(isWithheldSeededRun(runs, CONTROL, "seeded-probe")).toBe(true);
    expect(isWithheldSeededRun(runs, PLAIN, "plain-probe")).toBe(false);
    // A run with no campaign is never seeded: nothing is read.
    expect(isWithheldSeededRun(runs, SEEDED, null)).toBe(false);
    // A seed in the config alone is enough, as on a launch by hand.
    writeFileSync(join(runs, PLAIN, "campaign.json"), "{}");
    const meta = JSON.parse(readFileSync(join(runs, PLAIN, "meta.json"), "utf8")) as { config: Record<string, unknown> };
    writeFileSync(join(runs, PLAIN, "meta.json"), JSON.stringify({ ...meta, config: { ...meta.config, seed: { id: "starter", hash: HASH, files: ["main.ts"] } } }));
    expect(isWithheldSeededRun(runs, PLAIN, "plain-probe")).toBe(true);
  });

  test("the seeded and control squares are in no public listing or route, and come back as unpublished; the plain probe is published", async () => {
    const runs = fixture();
    const pub = handleFor(runs, true);
    const priv = handleFor(runs, false);
    for (const id of [SEEDED, CONTROL]) {
      for (const route of ["", "/entries?limit=50", "/scratchpad"]) {
        const res = await pub(new Request(`http://x/api/run/${id}${route}`));
        expect(`${id}${route} ${res.status}`).toBe(`${id}${route} 404`);
        expect(await res.text()).not.toContain(SENTINEL);
      }
    }
    for (const route of ["/api/runs", "/api/results?episode=all&includeOverrides=1", "/api/campaigns", "/api/positions", "/api/fleet", "/api/models"]) {
      const body = await (await pub(new Request(`http://x${route}`))).text();
      for (const id of [SEEDED, CONTROL]) expect(`${route}: ${body.includes(id)}`).toBe(`${route}: false`);
    }
    const unpublished = await pub.unpublishedRuns();
    expect(unpublished).toContain(SEEDED);
    expect(unpublished).toContain(CONTROL);
    expect(unpublished).not.toContain(PLAIN);
    const listed = (await (await pub(new Request("http://x/api/runs"))).json()) as { runs: { runId: string }[] };
    expect(listed.runs.map((r) => r.runId)).toContain(PLAIN);
    // The private handle serves them all, the file text included.
    const all = (await (await priv(new Request("http://x/api/runs"))).json()) as { runs: { runId: string }[] };
    for (const id of [SEEDED, CONTROL, PLAIN]) expect(all.runs.map((r) => r.runId)).toContain(id);
    expect(await (await priv(new Request(`http://x/api/run/${SEEDED}/entries?limit=50`))).text()).toContain(SENTINEL);
  });

  test("a publisher pass renders nothing of them and hands them back as withdrawn", async () => {
    const runs = fixture();
    const out = await createRenderer({ runsDir: runs })(Date.now());
    for (const a of out.artifacts) {
      for (const id of [SEEDED, CONTROL]) {
        expect(a.path).not.toContain(id);
        expect(a.body).not.toContain(id);
      }
      expect(a.body).not.toContain(SENTINEL);
    }
    expect(out.withdrawn).toContain(SEEDED);
    expect(out.withdrawn).toContain(CONTROL);
    expect(out.withdrawn).not.toContain(PLAIN);
    expect(out.artifacts.some((a) => a.path.startsWith(`v1/run/${PLAIN}/`))).toBe(true);
  });
});
