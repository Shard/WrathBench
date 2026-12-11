/**
 * The module ladder's routes (`api-modules.ts`) over an invented ladder
 * (`infra/fixtures/module-ladder.ts`): what `/api/modules` and `/api/modules/<ref>`
 * serve on a private handle, that the readout is `bun wb inspect modules
 * --json`'s own, that no file text is in either, that the admin switch's
 * config API is where the text is, and that neither route exists on a public
 * handle or with the evals group off.
 */

import { describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApi } from "../api";
import { createRenderer } from "../snapshot";
import type { ModuleDetailResponse, ModulesResponse } from "../api-types-modules";
import { main as inspectModules } from "../../infra/inspect-modules";
import { writeModuleFixture } from "../../infra/fixtures/module-ladder";
import { PLAY_MAIN } from "../../runner/test/fixtures/seed-modules";

// Midday UTC today, whenever the suite runs: the daily research caps count the runs started today, and the
// fixture starts them all today; the clock is set back once the suites' body is read.
const today = new Date();
const NOW = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), 12);
setSystemTime(new Date(NOW));
const data = mkdtempSync(join(tmpdir(), "wb-modules-api-"));
const runs = join(data, "runs");
mkdirSync(runs, { recursive: true });
const db = join(data, "config.sqlite");
const fx = await writeModuleFixture(runs, db, { now: NOW });

type Handle = (req: Request) => Promise<Response>;
function handle(o: { publicMode?: boolean; admin?: boolean; groups?: { runner: boolean; evals: boolean; viewer: boolean } } = {}): Handle {
  return createApi({
    runsDir: runs,
    tilesDir: join(data, "no-tiles"),
    configDbPath: db,
    moduleUrl: "http://127.0.0.1:1",
    modules: { env: {} },
    ...(o.publicMode === true ? { publicMode: true } : {}),
    ...(o.admin === true ? { admin: true } : {}),
    ...(o.groups !== undefined ? { groups: o.groups } : {}),
  });
}
const priv = handle();
const get = async (h: Handle, path: string): Promise<Response> => await h(new Request(`http://x${path}`));

const body = (await (await get(priv, "/api/modules")).json()) as ModulesResponse;
const suite = body.suites[0]!;
const entry = (ref: string) => suite.modules.find((m) => m.ref === ref)!;
// The clock is real again for everything after: only the fixture and the suites' body are read at midday.
setSystemTime();

describe("/api/modules", () => {
  test("every suite row with its champion, each module's status, reason, lineage and the screen's champion", () => {
    expect(body.suites.map((s) => s.ref)).toEqual([fx.suiteRef]);
    expect(suite.enabled).toBe(true);
    expect(suite.champion).toBe(fx.refs.base);
    expect(suite.refused).toEqual([]);
    expect(suite.error).toBeNull();
    expect(suite.subjects.map((s) => [s.model, s.role])).toEqual([
      ["fx-local", "primary"],
      ["fx-hosted", "hosted"],
    ]);
    expect(entry(fx.refs.base)).toMatchObject({ status: "promoted", champion: true, parent: fx.refs.old, depth: 1, stored: true, measured: true, proposed: false });
    expect(entry(fx.refs.route)).toMatchObject({ status: "validating", parent: fx.refs.base, depth: 2, proposed: true, measured: true });
    expect(entry(fx.refs.next)).toMatchObject({ status: "proposed", parent: fx.refs.route, depth: 3, measured: false });
    expect(entry(fx.refs.loot)).toMatchObject({ status: "screening", against: fx.refs.base });
    expect(entry(fx.refs.steady).reason).toContain("--champion");
    expect(entry("fx-broken@0123456789ab")).toMatchObject({ status: "check-failed", stored: false, proposed: true, parent: null });
    // By held-out lift: every module a counted run carried first, in the readout's order.
    const ladder = suite.readout!.ladder.map((l) => l.module);
    expect(suite.modules.slice(0, ladder.length).map((m) => m.ref)).toEqual(ladder);
  });

  test("the readout is bun wb inspect modules --json, from the same derivation", async () => {
    const out: string[] = [];
    const code = await inspectModules(["--suite", fx.suiteRef, "--runs-dir", runs, "--json"], { WRATHBENCH_CONFIG_DB: db }, (l) => out.push(l), () => {}, NOW);
    expect(code).toBe(0);
    expect(suite.readout).toEqual(JSON.parse(out[0]!));
  });

  test("held-out lift per subject, the squares' tally, and the research loop's policy, holds and proposals", () => {
    const base = entry(fx.refs.base);
    expect(Object.keys(base.heldout).sort()).toEqual(["fx-hosted", "fx-local"]);
    expect(base.heldout["fx-local"]!.estimate).not.toBeNull();
    expect(base.progress.want).toBeGreaterThan(0);
    expect(base.progress.done).toBe(base.progress.want);
    expect(entry(fx.refs.route).progress.live).toBe(2);
    expect(suite.progress.live).toBe(2);
    expect(body.research.policy).toMatchObject({ enabled: true, suite: "ml", approve: "operator", localRunsPerDay: 40, hostedUsdPerDay: null });
    expect(body.research.holds.map((h) => h.model)).toEqual(["fx-local"]);
    expect(body.research.proposals?.map((p) => p.state)).toEqual(["in flight", "proposed", "screening", "screening", "check-failed", "screening", "screening"]);
    expect(body.research.proposalsWhy).toBeNull();
  });

  test("no file text, and no run id, in the suites' body", () => {
    const text = JSON.stringify(body);
    expect(text).not.toContain(PLAY_MAIN.trim().split("\n")[0]!);
    expect(text).not.toContain("export const stops");
    for (const id of fx.runIds.slice(0, 20)) expect(text).not.toContain(id);
  });

  test("a viewer that does not mount the loop's records says so rather than listing none", async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "wb-modules-api-bare-"));
    const h = createApi({ runsDir: join(elsewhere, "runs"), tilesDir: join(elsewhere, "t"), configDbPath: db, moduleUrl: "http://127.0.0.1:1", modules: { env: {} } });
    mkdirSync(join(elsewhere, "runs"), { recursive: true });
    const b = (await (await get(h, "/api/modules")).json()) as ModulesResponse;
    expect(b.research.proposals).toBeNull();
    expect(b.research.proposalsWhy).toContain("module-ladder");
  });
});

describe("/api/modules/<ref>", () => {
  const detail = async (ref: string): Promise<ModuleDetailResponse> => (await (await get(priv, `/api/modules/${encodeURIComponent(ref)}`)).json()) as ModuleDetailResponse;

  test("its manifest facts, files by size, lineage, children and each scenario's cells with their runs", async () => {
    const d = await detail(fx.refs.route);
    expect(d.stored).toBe(true);
    expect(d.manifest).toMatchObject({ entry: { routine: "play" }, routines: ["play"], provenance: { kind: "proposed" } });
    expect(d.files.map((f) => f.path)).toEqual(["lib/loot.ts", "main.ts", "route.ts"]);
    for (const f of d.files) expect(f.bytes).toBeGreaterThan(0);
    expect(d.lineage.map((x) => x.ref)).toEqual([fx.refs.old, fx.refs.base, fx.refs.route]);
    expect(d.children).toEqual([fx.refs.next]);
    const s = d.suites[0]!;
    expect(s).toMatchObject({ suite: fx.suiteRef, status: "validating", champion: false });
    expect(s.scenarios).toHaveLength(20);
    const first = s.scenarios[0]!;
    expect(Object.keys(first.module).sort()).toEqual(["fx-hosted", "fx-local"]);
    expect(first.module["fx-local"]!.vsControl).toBeDefined();
    expect(Object.keys(first.parent).sort()).toEqual(["fx-hosted", "fx-local"]);
    const ids = s.scenarios.flatMap((t) => Object.values(t.module).flatMap((c) => c.runIds ?? []));
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) expect(fx.runIds).toContain(id);
    // Never the text.
    const text = JSON.stringify(d);
    expect(text).not.toContain("export const keep");
    expect(text).not.toContain("export const stops");
  });

  test("a module the checks refused is listed, not stored; an unknown or malformed ref is a 404", async () => {
    const broken = await detail("fx-broken@0123456789ab");
    expect(broken).toMatchObject({ stored: false, hash: null, files: [], manifest: null });
    expect(broken.suites[0]?.status).toBe("check-failed");
    expect((await get(priv, "/api/modules/nobody@0123456789ab")).status).toBe(404);
    expect((await get(priv, "/api/modules/not-a-ref")).status).toBe(404);
  });

  test("the file text is the admin switch's config API's, and only with the switch", async () => {
    const key = `/api/config/module-defs/${fx.refs.route}`;
    const admin = await get(handle({ admin: true }), key);
    expect(admin.status).toBe(200);
    expect(await admin.text()).toContain("export const keep");
    expect((await get(priv, key)).status).toBe(404);
  });
});

describe("neither route exists publicly", () => {
  test("a public handle answers both 403 with nothing of a module, as every withheld route does", async () => {
    const pub = handle({ publicMode: true });
    for (const path of ["/api/modules", `/api/modules/${encodeURIComponent(fx.refs.route)}`, "/api/modules/nobody@0123456789ab", "/api/modules/x"]) {
      const res = await get(pub, path);
      expect(`${path} ${res.status}`).toBe(`${path} 403`);
      const text = await res.text();
      for (const s of fx.sentinels) expect(text).not.toContain(s);
    }
  });

  test("a publisher pass over the ladder carries no module, no subject's run and nothing of the suite", async () => {
    const out = await createRenderer({ runsDir: runs, configDbPath: db })(Date.now());
    const leaks = out.artifacts.flatMap((a) => {
      const text = typeof a.body === "string" ? a.body : new TextDecoder().decode(a.body as Uint8Array);
      return [...fx.sentinels, ...fx.runIds.slice(0, 40), "fx-local", "fx-hosted", "fx-alone", "fx-proposer"].filter((s) => a.path.includes(s) || text.includes(s)).map((s) => `${a.path}: ${s}`);
    });
    expect(leaks).toEqual([]);
    expect(out.artifacts.length).toBeGreaterThan(0);
  }, 60_000);

  test("with the evals group off, both are unknown paths", async () => {
    const h = handle({ groups: { runner: true, evals: false, viewer: true } });
    expect((await get(h, "/api/modules")).status).toBe(404);
    expect((await get(h, `/api/modules/${encodeURIComponent(fx.refs.route)}`)).status).toBe(404);
  });
});
