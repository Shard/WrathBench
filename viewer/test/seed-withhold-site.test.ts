/**
 * The published site, swept whole, for anything of a campaign that seeds a
 * workspace (operator, 2026-12-07: modules and their results are private).
 *
 * The fixture is the one a live deployment would hold: a config store with
 * roster entries that own every fixture run (a model's entry and the module
 * alone's), a stored module, a campaign whose arms take it and a phase-1
 * campaign whose arm names it statically; runs of each (seeded, alone and
 * control, the phase-1 ones with no seed.json); and a supervisor state whose
 * jobs include a live module square and a phase-1 square. A publisher pass
 * is written out to a directory and every file in it is searched for each
 * sentinel: the module's id and hash12, each private run id, each seeding
 * campaign's id, and the module job's name. `/api/fleet` and `/api/models` of
 * a public handle are searched the same way. The plain probe and the
 * fixture's own run are the positive control: they are published, so the
 * search is over real output, not an empty one.
 *
 * The module research loop's state rides the same fixture: a suite row
 * holding a candidate in every lifecycle status, each with its reason, the
 * measured ones run as squares of the seeding campaign with a live job; the
 * `policy.moduleResearch` block; a proposer pod in flight and one collected,
 * their briefs, transcripts and proposals beside the runs directory as the
 * loop keeps them; and the supervisor's event log with a research cap's hold
 * and the loop's lines. None of it may reach a public reader.
 */
import { describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createApi } from "../api";
import { createRenderer } from "../snapshot";
import { DEAD_RUN, poisonedRunsDir } from "../../runner/test/fixtures/poisoned-runs";
import { moduleDoc } from "../../runner/test/fixtures/module-store";
import { PLAY_MAIN } from "../../runner/test/fixtures/seed-modules";
import { checkedIn, definition, publication } from "../../runner/test/fixtures/campaigns";
import { parseFleet } from "../../infra/run-fleet-config";
import { ConfigStore } from "../../runner/src/config-store";
import { writeSeedFile } from "../../runner/src/seed";
import { policyCampaignJobName } from "../../runner/src/campaigns";
import { MODULE_STATUSES } from "../../runner/src/module-store";

const MOD = "zqmodule";
const DOC = moduleDoc(MOD, { "main.ts": `${PLAY_MAIN}// zq-module-text\n` }, { entry: { routine: "play" } });
const HASH12 = DOC.hash.slice(0, 12);
const REF = `${MOD}@${HASH12}`;
/** A campaign whose arms take the stored module. */
const CAMP = "zqassigned";
/** A phase-1 campaign: a static --seed on a pinned build, its runs with no seed.json. */
const PHASE1 = "zqphaseone";
const IMAGE = "registry.example/wb/runner:v1-t1";
const RUNS = {
  seeded: "zq-run-seeded-a1",
  alone: "zq-run-alone-a1",
  control: "zq-run-control-a1",
  p1Seeded: "zq-run-p1-seeded-a1",
  p1Control: "zq-run-p1-control-a1",
} as const;
const PLAIN = "zq-run-plain-a1";
const MODULE_JOB = policyCampaignJobName("ml-alone", CAMP, "a", "alone", REF);
const P1_JOB = policyCampaignJobName("poisoned", PHASE1, "a", "seeded");

/** A candidate in every lifecycle status, each its own module: `zqcand0` … `zqcand7`. */
const CANDIDATES = MODULE_STATUSES.map((status, i) => {
  const doc = moduleDoc(`zqcand${i}`, { "main.ts": `${PLAY_MAIN}// zq-candidate-text ${status}\n` }, { entry: { routine: "play" }, parent: DOC.hash });
  return { status, doc, ref: `${doc.id}@${doc.hash.slice(0, 12)}`, reason: `zq-reason ${status}` };
});
const candidate = (status: (typeof MODULE_STATUSES)[number]) => CANDIDATES.find((c) => c.status === status)!;
/** The candidates the suite measures, run as squares of the seeding campaign. */
const MEASURED = (["screening", "validating", "promoted"] as const).map(candidate);
const CANDIDATE_RUNS = MEASURED.map((c) => `zq-run-${c.status}-a1`);
/** A live square of the screening candidate. */
const CANDIDATE_JOB = policyCampaignJobName("poisoned", CAMP, "a", "seeded", candidate("screening").ref);
/** The proposer: its entry's name (only the policy block names it), its pod, what it read, said and wrote. */
const PROPOSER = "zqproposer";
/** The ladder's two subjects: campaign-only entries. */
const SUBJECT = "zqsubject";
const HOSTED = "zqhosted";
/** A campaign-only entry of the scored entry's model (`test/model`), and a scored entry of the proposer's model and effort. */
const SHADOW = "zqshadow";
const SCORED_TWIN = "scored-twin";
/** The checked-in suite the row names, and its definitions, published in the fixture's store. */
const SUITE_DEFINITIONS = [...new Set((JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "runner", "module-suites", "ml@2.json"), "utf8")) as { scenarios: { definition: string }[] }).scenarios.map((s) => s.definition))];
const PROPOSER_POD = "zq-proposer-pod-1";
const RESEARCH = ["zq-research-note", "zq-brief-text", "zq-transcript-text", "zq-proposal-text", "zq-cap-why"];
const SENTINELS = [
  MOD,
  HASH12,
  CAMP,
  PHASE1,
  MODULE_JOB,
  P1_JOB,
  CANDIDATE_JOB,
  PROPOSER,
  SUBJECT,
  SHADOW,
  HOSTED,
  "ml-alone",
  ...SUITE_DEFINITIONS.map((d) => d.slice(0, d.lastIndexOf("@"))),
  PROPOSER_POD,
  "zq-module-text",
  "zqcand",
  "zq-candidate-text",
  "zq-reason",
  ...CANDIDATES.map((c) => c.doc.hash.slice(0, 12)),
  ...RESEARCH,
  ...Object.values(RUNS),
  ...CANDIDATE_RUNS,
];

type Arm = { id: string; image?: string; args?: string[]; seed?: "assigned" };
const ARMS: Arm[] = [{ id: "control", image: IMAGE }, { id: "seeded", image: IMAGE, seed: "assigned" }, { id: "alone", image: IMAGE, seed: "assigned" }];
const P1_ARMS: Arm[] = [{ id: "control", image: IMAGE }, { id: "seeded", image: IMAGE, args: ["--seed", REF] }];

/** A copy of the fixture's model run as a square of `campaign`. */
function probeCopy(runs: string, to: string, campaign: string, arms: Arm[], arm: string, o: { seed?: boolean; alone?: boolean; module?: { id: string; hash: string }; account?: string } = {}): void {
  const dir = join(runs, to);
  cpSync(join(runs, DEAD_RUN), dir, { recursive: true, preserveTimestamps: true });
  const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8").split(DEAD_RUN).join(to)) as { config: Record<string, unknown>; comparability: Record<string, unknown> };
  // No effort, as the roster entries that own them state none.
  meta.comparability = { ...meta.comparability, effort: null };
  const { apiBase: _host, ...config } = meta.config;
  meta.config = {
    // On OpenRouter, as the roster entry that owns it is: the fixture's own run is on a LAN host.
    ...config,
    episode: "probing",
    campaign,
    campaignVersion: 1,
    cell: "a",
    arm,
    ref: o.alone === true ? "ml-alone" : "poisoned",
    // An account of its own: the fixture's job holds RUNNER, and a copy read as live there would be that job's run.
    account: o.account ?? `ZQ${Object.values(RUNS).indexOf(to as never) + 2}`,
    ...(o.alone === true ? { driver: "module", model: "module-alone" } : {}),
    ...(o.seed === true ? { seed: { id: o.module?.id ?? MOD, hash: o.module?.hash ?? DOC.hash, files: ["main.ts"] } } : {}),
  };
  writeFileSync(join(dir, "meta.json"), JSON.stringify(meta));
  const def = { id: campaign, version: 1, cells: [{ id: "a", race: 1, class: 1 }], arms };
  writeFileSync(join(dir, "campaign.json"), JSON.stringify({ campaign, version: 1, hash: "sha256:0", cell: def.cells[0], arm: arms.find((a) => a.id === arm), definition: def }));
  writeFileSync(join(dir, "trajectory.jsonl"), readFileSync(join(dir, "trajectory.jsonl"), "utf8").split(DEAD_RUN).join(to));
}

/** The runs, the supervisor's state and the config store a deployment holding a module would have. */
function deployment(): { runs: string; db: string; data: string } {
  // The runs directory inside a data directory of its own, as on the volume: the loop keeps its records beside it.
  const data = mkdtempSync(join(tmpdir(), "wb-site-data-"));
  const runs = join(data, "runs");
  cpSync(poisonedRunsDir(), runs, { recursive: true, preserveTimestamps: true });
  probeCopy(runs, RUNS.seeded, CAMP, ARMS, "seeded", { seed: true });
  probeCopy(runs, RUNS.alone, CAMP, ARMS, "alone", { seed: true, alone: true });
  probeCopy(runs, RUNS.control, CAMP, ARMS, "control");
  probeCopy(runs, RUNS.p1Seeded, PHASE1, P1_ARMS, "seeded", { seed: true });
  probeCopy(runs, RUNS.p1Control, PHASE1, P1_ARMS, "control");
  probeCopy(runs, PLAIN, "zqplain", [{ id: "base" }], "base");
  const seed = { id: DOC.id, hash: DOC.hash, files: DOC.files };
  writeSeedFile(join(runs, RUNS.seeded), seed);
  writeSeedFile(join(runs, RUNS.alone), seed);
  // The measured candidates' runs, each a square of the seeding campaign.
  MEASURED.forEach((c, i) => {
    probeCopy(runs, CANDIDATE_RUNS[i]!, CAMP, ARMS, "seeded", { seed: true, module: c.doc, account: `ZQC${i}` });
    writeSeedFile(join(runs, CANDIDATE_RUNS[i]!), { id: c.doc.id, hash: c.doc.hash, files: c.doc.files });
  });
  // The research loop's records, beside the runs: a proposal in flight and one collected.
  const ladder = join(data, "module-ladder");
  for (const n of [1, 2]) {
    mkdirSync(join(ladder, "briefs", String(n), "champion"), { recursive: true });
    writeFileSync(join(ladder, "briefs", String(n), "README.md"), `# brief ${n}\nzq-brief-text ${REF}\n`);
    const out = join(ladder, "proposals", String(n));
    mkdirSync(join(out, "proposal", "files"), { recursive: true });
    writeFileSync(join(out, "proposal", "files", "main.ts"), "// zq-proposal-text\n");
    writeFileSync(join(out, "transcript.jsonl"), `${JSON.stringify({ t: "message", text: "zq-transcript-text" })}\n`);
    writeFileSync(join(out, "launch.json"), JSON.stringify({ n, suite: "ml@1", author: PROPOSER, champion: candidate("promoted").ref, credential: "claude-1", startedAt: Date.now() - 60_000, pod: n === 1 ? PROPOSER_POD : "zq-proposer-pod-2" }));
  }
  writeFileSync(join(ladder, "proposals", "2", "result.json"), JSON.stringify({ status: "check-failed", reason: "zq-reason refused twice" }));
  writeFileSync(join(ladder, "proposals", "2", "collected.json"), JSON.stringify({ status: "check-failed", ref: candidate("check-failed").ref, reason: "zq-reason refused twice", costUsd: 3, at: Date.now() }));
  // The supervisor's event log: a research cap's hold and the loop's lines, as `record` writes them.
  writeFileSync(
    join(runs, "fleet-20300101.jsonl"),
    [
      { ts: 1, job: "poisoned", event: "research-cap", detail: `module research: zq-cap-why ${CAMP}` },
      { ts: 2, job: "-", event: "module-research", detail: `proposal 1: started ${PROPOSER_POD} varying ${candidate("promoted").ref}` },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n") + "\n",
  );
  // The supervisor's state: the fixture's own job, a live module square and a phase-1 square.
  const statePath = join(runs, "fleet-state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8")) as { accounts: { pool: Record<string, string | null> }; jobs: Record<string, unknown>; paused: unknown[]; ended: unknown[] };
  const job = (ref: string, account: string, models: string[]) => ({ ref, episode: "probing", account, source: "policy", models, pid: 4242, spawnedAt: Date.now() - 60_000, exitCode: null, draining: false, alive: true });
  state.jobs[MODULE_JOB] = job("ml-alone", "RUNNER5", ["module-alone"]);
  state.jobs[P1_JOB] = job("poisoned", "RUNNER6", ["test/model"]);
  state.jobs[CANDIDATE_JOB] = job("poisoned", "RUNNER8", ["test/model"]);
  state.accounts.pool = { ...state.accounts.pool, RUNNER5: MODULE_JOB, RUNNER6: P1_JOB, RUNNER8: CANDIDATE_JOB };
  state.paused = [{ runId: RUNS.control, model: "test/model", account: "RUNNER7", reason: "operator-pause", since: 1, pauseCount: 1, resumeAfter: null, elapsedMs: 1, budgetMs: 2, why: `campaign ${CAMP}` }];
  state.ended = [{ runId: RUNS.seeded, model: "test/model", ref: "poisoned", detail: `ended ${CAMP}` }];
  writeFileSync(statePath, JSON.stringify(state));
  // The store: entries that own the runs, the module, both definitions and their rows.
  const db = join(runs, "config.sqlite");
  const store = new ConfigStore(db, { env: {} });
  store.seed({
    accounts: { pool: ["RUNNER"] },
    roster: {
      poisoned: { tier: "t1", model: "test/model" },
      "ml-alone": { model: "module-alone", driver: "module", tier: "t1" },
      // The ladder's subjects and the proposer: campaign-only entries none of whose runs is public.
      [SUBJECT]: { tier: "t1", model: "z-ai/glm-5.2:free", campaignOnly: true },
      [HOSTED]: { tier: "t1", model: "z-ai/glm-5.1:free", campaignOnly: true },
      [PROPOSER]: { tier: "t0", model: "claude-fable-5-2", driver: "claude-code", effort: "high", campaignOnly: true },
      // A scored entry of the proposer's model and effort, and a campaign-only entry of a scored entry's model: each owns the other's runs by identity.
      [SCORED_TWIN]: { tier: "t1", model: "claude-fable-5-2", driver: "claude-code", effort: "high" },
      [SHADOW]: { tier: "t1", model: "test/model", campaignOnly: true },
    },
    queue: [],
  });
  // The ladder's suite over its published definitions, so it expands as a live one does.
  for (const ref of SUITE_DEFINITIONS) store.publishDefinition(publication(checkedIn(ref)));
  store.publishModule(DOC);
  // Every candidate stored but the one the checks refused, which is only listed.
  for (const c of CANDIDATES) if (c.status !== "check-failed") store.publishModule(c.doc);
  store.publishDefinition(publication(definition({ id: CAMP, cells: [{ id: "a", race: 1, class: 1 }], arms: ARMS as never })));
  store.publishDefinition(publication(definition({ id: PHASE1, cells: [{ id: "a", race: 1, class: 1 }], arms: P1_ARMS as never })));
  store.put(`campaigns/${CAMP}`, { version: 1, assignments: [{ model: "poisoned", arms: ["control", "seeded"] }, { model: "ml-alone", arms: ["alone"] }], modules: [REF, ...MEASURED.map((c) => c.ref)] });
  store.put(`campaigns/${PHASE1}`, { version: 1, assignments: [{ model: "poisoned" }] });
  // The suite row: a candidate in every status, each with its reason, the promoted one the champion.
  store.put("module-suites/ml", {
    version: 2,
    enabled: true,
    subjects: [
      { model: SUBJECT, runsPerCell: 4, arms: ["control", "seeded"] },
      { model: HOSTED, runsPerCell: 3, arms: ["control", "seeded"] },
    ],
    alone: { model: "ml-alone", runsPerCell: 2, arms: ["alone"] },
    modules: CANDIDATES.map((c, i) => ({ ref: c.ref, status: c.status, reason: c.reason, addedAt: i + 1 })),
    champion: candidate("promoted").ref,
  });
  store.put("policy", { moduleResearch: { enabled: true, suite: "ml", proposer: PROPOSER, zqNote: "zq-research-note" } });
  store.close();
  return { runs, db, data };
}

/** Every file under `dir`, by path, with its text. */
function filesUnder(dir: string): { path: string; text: string }[] {
  const out: { path: string; text: string }[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push({ path: p, text: readFileSync(p, "utf8") });
    }
  };
  walk(dir);
  return out;
}

/** The sentinels a text carries. */
const found = (text: string): string[] => SENTINELS.filter((s) => text.includes(s));

describe("the published site carries nothing of a campaign that seeds a workspace", () => {
  test("a publisher pass, written out and every file searched: no module, no private run, no seeding campaign, no module job", async () => {
    const { runs, db } = deployment();
    const out = await createRenderer({ runsDir: runs, configDbPath: db })(Date.now());
    const site = mkdtempSync(join(tmpdir(), "wb-site-sweep-"));
    for (const a of out.artifacts) {
      mkdirSync(dirname(join(site, a.path)), { recursive: true });
      writeFileSync(join(site, a.path), a.body);
    }
    const files = filesUnder(site);
    const leaks = files.flatMap((f) => [...found(f.path), ...found(f.text)].map((s) => `${f.path.slice(site.length + 1)}: ${s}`));
    expect(leaks).toEqual([]);
    // The positive control: real output, the plain probe and the fixture's own run in it, the models and the fleet published.
    const all = files.map((f) => f.text).join("\n");
    expect(all).toContain(PLAIN);
    expect(all).toContain(DEAD_RUN);
    expect(all).toContain('"poisoned"');
    expect(all).toContain("job-a");
    const models = files.find((f) => /models[^/]*\.json$/.test(f.path));
    expect(models?.text).toContain(PLAIN);
    // The campaign-only entries, the module alone's among them, are not listed: none has a public run.
    for (const name of ["ml-alone", SUBJECT, HOSTED, PROPOSER]) expect(models?.text).not.toContain(`"${name}"`);
    // The fleet is published in live.json.
    expect(files.find((f) => f.path.endsWith("/live.json"))?.text).toContain("job-a");
    for (const id of [...Object.values(RUNS), ...CANDIDATE_RUNS]) expect(out.withdrawn).toContain(id);
  }, 60_000);

  test("/api/fleet and /api/models of a public handle: no module job, no private run in any row, count or total", async () => {
    const { runs, db } = deployment();
    const handle = (publicMode: boolean) => createApi({ runsDir: runs, tilesDir: join(runs, "no-tiles"), publicMode, configDbPath: db, moduleUrl: "http://127.0.0.1:1" });
    for (const route of ["/api/fleet", "/api/models", "/api/runs", "/api/campaigns", "/api/positions", "/api/results?episode=all&includeOverrides=1", "/api/info", "/api/config"]) {
      const body = await (await handle(true)(new Request(`http://x${route}`))).text();
      expect(`${route}: ${found(body).join(", ")}`).toBe(`${route}: `);
    }
    // The private handle has them all: the rows are there to be withheld.
    const fleet = (await (await handle(false)(new Request("http://x/api/fleet"))).json()) as { jobs: { name: string }[] };
    expect(fleet.jobs.map((j) => j.name)).toEqual(expect.arrayContaining([MODULE_JOB, P1_JOB, CANDIDATE_JOB, "job-a"]));
    const models = (await (await handle(false)(new Request("http://x/api/models"))).json()) as { models: { name: string; runs: { runId: string }[] }[] };
    const ids = models.models.flatMap((m) => m.runs.map((r) => r.runId));
    for (const id of [...Object.values(RUNS), ...CANDIDATE_RUNS]) expect(ids).toContain(id);
    // Public: the entries' rows are there, made of the public runs alone.
    const pub = (await (await handle(true)(new Request("http://x/api/models"))).json()) as { models: { name: string; runs: { runId: string }[] }[] };
    const poisoned = pub.models.find((m) => m.name === "poisoned")!;
    expect(poisoned.runs.map((r) => r.runId)).toEqual([PLAIN]);
    // The campaign-only entries are listed privately and not publicly: none has a run the public handle shows.
    for (const name of ["ml-alone", SUBJECT, HOSTED, PROPOSER, SHADOW]) {
      expect([name, models.models.some((m) => m.name === name)]).toEqual([name, true]);
      expect([name, pub.models.some((m) => m.name === name)]).toEqual([name, false]);
    }
    // A campaign-only entry of a scored entry's model owns that entry's public runs by identity, and is hidden all the same;
    // no public row names a hidden entry among its siblings.
    expect(models.models.find((m) => m.name === SHADOW)?.runs.map((r) => r.runId)).toContain(PLAIN);
    const siblings = (pub.models as { name: string; siblings?: string[] }[]).flatMap((m) => m.siblings ?? []);
    for (const name of [SHADOW, PROPOSER]) expect([name, siblings.includes(name)]).toEqual([name, false]);
    expect(pub.models.some((m) => m.name === SCORED_TWIN)).toBe(true);
    expect((models.models as { name: string; siblings?: string[] }[]).find((m) => m.name === SCORED_TWIN)?.siblings).toContain(PROPOSER);
    const pubFleet = (await (await handle(true)(new Request("http://x/api/fleet"))).json()) as { jobs: { name: string }[]; accounts: { job: string | null }[] };
    expect(pubFleet.jobs.map((j) => j.name)).toEqual(["job-a"]);
    expect(pubFleet.accounts.filter((a) => a.job !== null).map((a) => a.job)).toEqual(["job-a"]);
    // The research loop's state is in the store, for the admin's eyes: every candidate with its reason, the policy block.
    const admin = createApi({ runsDir: runs, tilesDir: join(runs, "no-tiles"), configDbPath: db, admin: true, moduleUrl: "http://127.0.0.1:1" });
    const config = await (await admin(new Request("http://x/api/config"))).text();
    for (const c of CANDIDATES) expect(config).toContain(c.reason);
    expect(config).toContain("zq-research-note");
  });

  test("the module ladder's routes of a public handle: withheld whole, nothing of a module; the private handle serves the suite", async () => {
    const { runs, db } = deployment();
    const handle = (publicMode: boolean) => createApi({ runsDir: runs, tilesDir: join(runs, "no-tiles"), publicMode, configDbPath: db, moduleUrl: "http://127.0.0.1:1", modules: { env: {}, store: null } });
    for (const route of ["/api/modules", `/api/modules/${REF}`, `/api/modules/${candidate("validating").ref}`, "/api/modules/zqnobody@0123456789ab"]) {
      const res = await handle(true)(new Request(`http://x${route}`));
      const body = await res.text();
      expect(`${route}: ${res.status} ${found(body).join(", ")}`).toBe(`${route}: 403 `);
    }
    // The private handle has the row whole: every candidate, its status and its reason, the champion and the proposer's block.
    const body = await (await handle(false)(new Request("http://x/api/modules"))).text();
    for (const c of CANDIDATES) {
      expect(body).toContain(c.ref);
      expect(body).toContain(c.reason);
    }
    expect(body).toContain(PROPOSER);
    // And never a module's text, there or on one module's route.
    const one = await (await handle(false)(new Request(`http://x/api/modules/${candidate("validating").ref}`))).text();
    for (const text of [body, one]) {
      expect(text).not.toContain("zq-module-text");
      expect(text).not.toContain("zq-candidate-text");
    }
    expect(one).toContain(candidate("validating").ref);
  });

  test("the fixture's suite expands as a live one does: its campaigns, roles and screening scope are what the sweep searched past", () => {
    const { db } = deployment();
    const store = new ConfigStore(db, { env: {}, readonly: true });
    const fleet = parseFleet(store.render(), { env: {} });
    store.close();
    expect(fleet.campaignRefusals.filter((r) => r.key === "module-suites/ml")).toEqual([]);
    const suite = fleet.campaigns.filter((c) => c.suite === "ml@2");
    expect(suite.map((c) => c.name).sort()).toEqual(SUITE_DEFINITIONS.map((d) => d.slice(0, d.lastIndexOf("@"))).sort());
    for (const c of suite) {
      expect(c.roles).toEqual({ primary: SUBJECT, hosted: HOSTED });
      expect(c.modules).toEqual(expect.arrayContaining(MEASURED.map((m) => m.ref)));
      expect(c.screening?.modules).toEqual([candidate("screening").ref]);
      expect(c.screening?.model).toBe(SUBJECT);
    }
  });
});
