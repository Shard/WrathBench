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
 * Then the same for a campaign whose arm takes an assigned module from the
 * store: its seeded run, its control run, and a launch the roster wrote a
 * `seed.json` for that never ran, through the public handle, the publisher
 * and the campaigns page; and the store's modules reach no public route at
 * all.
 */
import { describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createApi } from "../api";
import { createRenderer } from "../snapshot";
import { isWithheldSeededRun } from "../runs-source";
import type { CampaignsResponse } from "../api-types-evals";
import { DEAD_RUN, poisonedRunsDir } from "../../runner/test/fixtures/poisoned-runs";
import { moduleDoc } from "../../runner/test/fixtures/module-store";
import { definition, publication } from "../../runner/test/fixtures/campaigns";
import { PLAY_MAIN } from "../../runner/test/fixtures/seed-modules";
import { ConfigStore } from "../../runner/src/config-store";
import { SEED_FILE, writeSeedFile } from "../../runner/src/seed";

const SENTINEL = "sentinel-seeded-file-5e02";
const SEEDED = "probe-seeded-a1";
const CONTROL = "probe-control-a1";
const PLAIN = "probe-plain-a1";
const HASH = "0123456789ab".padEnd(64, "c");

/** A copy of the fixture's model run as a probe square of `campaign`, its arms as given, and `seed` in its config when set. */
function probeCopy(runs: string, to: string, campaign: string, arms: { id: string; args?: string[]; seed?: "assigned" }[], arm: string, seed: boolean): void {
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
  lines.splice(2, 0, JSON.stringify({ ts: 1220, t: "snippet_result", turn: 1, call: 9, name: "read_file", isError: false, text: `// ${campaign === "plain-probe" ? "plain" : SENTINEL}` }));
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

// ------------------------------------------------------------ assigned modules

const ASSIGNED = "probe-assigned-a1";
const ASSIGNED_CONTROL = "probe-assigned-control-a1";
const STUB = "probe-assigned-stub-a1";
/** A sentinel in a stored module's file: no public route may ever carry it. */
const MODULE_SENTINEL = "sentinel-stored-module-91c4";

function assignedFixture(): string {
  const runs = fixture();
  const arms = [{ id: "control" }, { id: "seeded", seed: "assigned" as const }];
  probeCopy(runs, ASSIGNED, "assigned-probe", arms, "seeded", true);
  probeCopy(runs, ASSIGNED_CONTROL, "assigned-probe", arms, "control", false);
  // The module the roster wrote beside the seeded run before it launched.
  const doc = moduleDoc("starter", { "main.ts": `${PLAY_MAIN}// ${MODULE_SENTINEL}\n` });
  writeSeedFile(join(runs, ASSIGNED), { id: doc.id, hash: doc.hash, files: doc.files });
  // A launch that never ran: its directory holds the launch files and nothing else.
  mkdirSync(join(runs, STUB), { recursive: true });
  writeFileSync(join(runs, STUB, "campaign.json"), readFileSync(join(runs, ASSIGNED, "campaign.json")));
  writeSeedFile(join(runs, STUB), { id: doc.id, hash: doc.hash, files: doc.files });
  return runs;
}

/** A store holding a module, a definition whose arm takes it, its row, and a plain campaign beside it. */
function storeWithModule(runs: string): string {
  const path = join(runs, "config.sqlite");
  const store = new ConfigStore(path, { env: {} });
  store.seed({ accounts: { pool: ["RUNNER"] }, roster: { glm: { tier: "t1", model: "z-ai/glm-5.2:free" } }, queue: [] });
  const { ref } = store.publishModule(moduleDoc("starter", { "main.ts": `${PLAY_MAIN}// ${MODULE_SENTINEL}\n` }));
  const image = "registry.example/wb/runner:v1-t1";
  store.publishDefinition(publication(definition({ id: "assigned-probe", arms: [{ id: "control", image }, { id: "seeded", image, seed: "assigned" }] })));
  store.publishDefinition(publication(definition({ id: "plain" })));
  store.put("campaigns/assigned-probe", { version: 1, assignments: [{ model: "glm" }], modules: [ref] });
  store.put("campaigns/plain", { version: 1, assignments: [{ model: "glm" }] });
  store.close();
  return path;
}

describe("a campaign whose arm takes an assigned module is withheld whole, and the store's modules reach no public route", () => {
  test("read off the run's directory: an assigned arm in its campaign file, or a seed.json beside it", () => {
    const runs = assignedFixture();
    expect(isWithheldSeededRun(runs, ASSIGNED, "assigned-probe")).toBe(true);
    expect(isWithheldSeededRun(runs, ASSIGNED_CONTROL, "assigned-probe")).toBe(true);
    // A seed.json alone is enough: the roster writes it before there is any run.
    writeFileSync(join(runs, PLAIN, SEED_FILE), readFileSync(join(runs, ASSIGNED, SEED_FILE)));
    expect(isWithheldSeededRun(runs, PLAIN, "plain-probe")).toBe(true);
  });

  test("the public handle and a publisher pass carry none of its runs, nor the module's text (the run export: infra/run-export-seeded.test.ts)", async () => {
    const runs = assignedFixture();
    const pub = handleFor(runs, true);
    for (const id of [ASSIGNED, ASSIGNED_CONTROL, STUB]) {
      const res = await pub(new Request(`http://x/api/run/${id}`));
      expect(`${id} ${res.status}`).toBe(`${id} 404`);
    }
    for (const route of ["/api/runs", "/api/results?episode=all&includeOverrides=1", "/api/campaigns", "/api/positions"]) {
      const body = await (await pub(new Request(`http://x${route}`))).text();
      for (const id of [ASSIGNED, ASSIGNED_CONTROL, STUB]) expect(`${route}: ${body.includes(id)}`).toBe(`${route}: false`);
      expect(body).not.toContain(MODULE_SENTINEL);
      expect(body).not.toContain(SENTINEL);
    }
    const out = await createRenderer({ runsDir: runs })(Date.now());
    for (const a of out.artifacts) {
      for (const id of [ASSIGNED, ASSIGNED_CONTROL, STUB]) expect(a.path).not.toContain(id);
      expect(a.body).not.toContain(MODULE_SENTINEL);
      expect(a.body).not.toContain(SENTINEL);
    }
    expect(out.withdrawn).toContain(ASSIGNED);
    expect(out.withdrawn).toContain(ASSIGNED_CONTROL);
  }, 60_000);

  test("the public campaigns page has no campaign whose arms seed; the private one keeps it", async () => {
    const runs = assignedFixture();
    const path = storeWithModule(runs);
    const handle = (publicMode: boolean) => createApi({ runsDir: runs, tilesDir: join(runs, "no-tiles"), publicMode, configDbPath: path, moduleUrl: "http://127.0.0.1:1" });
    const ids = async (publicMode: boolean): Promise<string[]> =>
      ((await (await handle(publicMode)(new Request("http://x/api/campaigns"))).json()) as CampaignsResponse).campaigns.map((c) => c.id);
    expect(await ids(false)).toEqual(expect.arrayContaining(["assigned-probe", "plain"]));
    expect(await ids(true)).toContain("plain");
    expect(await ids(true)).not.toContain("assigned-probe");
    const body = await (await handle(true)(new Request("http://x/api/campaigns"))).text();
    expect(body).not.toContain('"seeds"');
    expect(body).not.toContain(MODULE_SENTINEL);
  });

  test("a public handle over a store holding modules serves no config route, and no route carries a module", async () => {
    const runs = assignedFixture();
    const path = storeWithModule(runs);
    // Asked for the admin switch too: public mode never mounts it.
    const pub = createApi({ runsDir: runs, tilesDir: join(runs, "no-tiles"), publicMode: true, admin: true, configDbPath: path, moduleUrl: "http://127.0.0.1:1" });
    for (const route of ["/api/config", "/api/config/module-defs", "/api/config/export"]) {
      const res = await pub(new Request(`http://x${route}`));
      expect(`${route} ${res.status === 200}`).toBe(`${route} false`);
      expect(await res.text()).not.toContain(MODULE_SENTINEL);
    }
    for (const route of ["/api/runs", "/api/campaigns", "/api/models", "/api/fleet", "/api/info", "/api/results?episode=all"]) {
      const body = await (await pub(new Request(`http://x${route}`))).text();
      expect(`${route}: ${body.includes(MODULE_SENTINEL)}`).toBe(`${route}: false`);
    }
  });

  test("no refusal of a module, a module suite or a withheld campaign reaches the public campaigns page; the private page keeps them", async () => {
    const runs = assignedFixture();
    const path = storeWithModule(runs);
    const store = new ConfigStore(path, { env: {} });
    // Rows written past the store, as a hand edit or an older schema would leave them: a module
    // that no longer checks out, and a suite naming a module the store does not hold.
    const broken = moduleDoc("starter", { "main.ts": `${PLAY_MAIN}// broken\n` });
    store.db.run("INSERT INTO config (key, ord, json, updated_at) VALUES (?, 9, ?, 0)", [
      `module-defs/starter@${broken.hash.slice(0, 12)}`,
      JSON.stringify({ ...broken, files: [{ path: "main.ts", content: `${MODULE_SENTINEL}-changed` }] }),
    ]);
    store.db.run("INSERT INTO config (key, ord, json, updated_at) VALUES (?, 9, ?, 0)", [
      "module-suites/secret-suite",
      JSON.stringify({ version: 1, modules: [{ ref: "hidden@0123456789ab", status: "screening", addedAt: 1 }] }),
    ]);
    // A pair of the withheld campaign the planner parks: the module alone on its control arm, which has no module.
    store.put("roster/alone", { model: "module-alone", driver: "module", tier: "t1" });
    const row = store.get("campaigns/assigned-probe") as { assignments: unknown[] };
    store.put("campaigns/assigned-probe", { ...row, assignments: [...row.assignments, { model: "alone" }] });
    store.close();
    const handle = (publicMode: boolean) => createApi({ runsDir: runs, tilesDir: join(runs, "no-tiles"), publicMode, configDbPath: path, moduleUrl: "http://127.0.0.1:1" });
    const refused = async (publicMode: boolean): Promise<string[]> =>
      ((await (await handle(publicMode)(new Request("http://x/api/campaigns"))).json()) as CampaignsResponse).refused.map((r) => r.key);
    const priv = await refused(false);
    expect(priv.some((k) => k.startsWith("module-defs/"))).toBe(true);
    expect(priv).toContain("module-suites/secret-suite");
    expect(priv.some((k) => k.startsWith("assigned-probe@1:"))).toBe(true);
    const body = await (await handle(true)(new Request("http://x/api/campaigns"))).text();
    for (const needle of [MODULE_SENTINEL, "module-defs", "module-suites", "secret-suite", "hidden@", "assigned-probe"]) expect(`${needle}: ${body.includes(needle)}`).toBe(`${needle}: false`);
  });
});
