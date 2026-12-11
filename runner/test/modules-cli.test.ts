/**
 * `bun wb modules` (`runner/src/modules.ts`) over a local store: a module
 * directory publishes once and refuses one whose files changed; `assign`
 * writes a suite row or a campaign row and refuses a module not published;
 * `status` prints refs, rows and what a suite expands to, never a file; and
 * `export` writes the layout `publish` reads, so a module round-trips.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigStore } from "../src/config-store";
import { main, moduleOfDir, writeModuleDir } from "../src/modules";
import { publication, definition } from "./fixtures/campaigns";
import { moduleDoc } from "./fixtures/module-store";
import { PLAY_MAIN, WAIT_LIB } from "./fixtures/seed-modules";
import { tempDirs } from "./fixtures/temp-dirs";

const tempDir = tempDirs();
const SENTINEL = "sentinel-cli-module-4b77";
const FILES = { "main.ts": `${PLAY_MAIN}// ${SENTINEL}\n`, "lib/wait.ts": WAIT_LIB };

async function run(argv: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out, err };
}

function setup(): { db: string; dir: string; ref: string; hash: string } {
  const db = join(tempDir("wb-modules-cli-"), "config.sqlite");
  const s = new ConfigStore(db, { env: {} });
  s.seed({ accounts: { pool: ["RUNNER"] }, roster: { glm: { tier: "t1", model: "z-ai/glm-5.2:free" } }, queue: [] });
  const image = "registry.example/wb/runner:v1-t1";
  s.publishDefinition(publication(definition({ id: "climb", arms: [{ id: "control", image }, { id: "seeded", image, seed: "assigned" }] })));
  s.put("campaigns/climb", { version: 1, enabled: false, assignments: [{ model: "glm" }] });
  s.close();
  const doc = moduleDoc("starter", FILES, { entry: { routine: "play" } });
  const dir = writeModuleDir(tempDir("wb-modules-src-"), doc);
  return { db, dir, ref: `starter@${doc.hash.slice(0, 12)}`, hash: doc.hash };
}

describe("bun wb modules", () => {
  test("publish reads a module directory, checks it, and writes it once; a dry run writes nothing", async () => {
    const { db, dir, ref, hash } = setup();
    expect(moduleOfDir(dir).hash).toBe(hash);
    const dry = await run(["publish", dir, "--dry-run", "--db", db]);
    expect(dry.code).toBe(0);
    expect(dry.err[0]).toStartWith(`${ref}  ${hash}  2 file(s)`);
    expect(new ConfigStore(db, { readonly: true }).get(`module-defs/${ref}`)).toBeUndefined();
    const first = await run(["publish", dir, "--db", db, "--actor", "op"]);
    expect([first.code, first.err.at(-1)]).toEqual([0, `published module-defs/${ref}`]);
    const again = await run(["publish", dir, "--db", db]);
    expect(again.err.at(-1)).toContain("already in the store with this hash");
  });

  test("publish refuses a directory whose files changed after its manifest named them", async () => {
    const { db, dir } = setup();
    writeFileSync(join(dir, "files", "main.ts"), `${readFileSync(join(dir, "files", "main.ts"), "utf8")}// edited\n`);
    const r = await run(["publish", dir, "--db", db]);
    expect(r.code).toBe(2);
    expect(r.err.join("\n")).toContain("the files changed after it was named");
    const bare = tempDir("wb-modules-bare-");
    mkdirSync(join(bare, "files"));
    expect((await run(["publish", bare, "--db", db])).err.join("\n")).toContain("needs module.json and files/");
  });

  test("assign puts a published module on a suite row or a campaign row; status prints refs and rows, never a file", async () => {
    const { db, dir, ref } = setup();
    expect((await run(["assign", "ml", ref, "--db", db])).err.join("\n")).toContain("publish it first");
    await run(["publish", dir, "--db", db]);
    expect((await run(["assign", "ml", ref, "--db", db])).err.join("\n")).toContain("there is no module-suites/ml row");
    const s = new ConfigStore(db, { env: {} });
    s.put("module-suites/ml", { version: 1, subjects: [{ model: "glm", runsPerCell: 2 }] });
    s.close();
    // A plain hand assign measures the module on every square, and says so; the screen's scope only when asked for.
    const plain = await run(["assign", "ml", ref, "--db", db]);
    expect(plain.code).toBe(0);
    expect(plain.out.join("\n")).toContain(`${ref}: validating — measured on every square`);
    const screen = await run(["assign", "ml", ref, "--status", "screening", "--db", db]);
    expect(screen.out.join("\n")).toContain(`${ref}: screening — screened: only the primary subject (glm) on the climb split`);
    expect((await run(["assign", "ml", ref, "--champion", "--db", db, "--actor", "op"])).code).toBe(0);
    expect((await run(["assign", "ml", ref, "--status", "held", "--db", db])).code).toBe(0);
    expect((await run(["assign", "ml", ref, "--status", "nonsense", "--db", db])).code).toBe(2);
    expect((await run(["assign", "--campaign", "climb", ref, "--db", db])).code).toBe(0);
    const after = new ConfigStore(db, { readonly: true });
    expect(after.get("module-suites/ml")).toMatchObject({ champion: ref, modules: [{ ref, status: "held" }] });
    expect(after.get("campaigns/climb")).toMatchObject({ modules: [ref] });
    after.close();
    const status = await run(["status", "--db", db]);
    expect(status.code).toBe(0);
    const text = status.out.join("\n");
    expect(text).toContain(`  ${ref}  2 file(s)`);
    expect(text).toContain(`campaigns/climb: modules ${ref}`);
    expect(text).toContain("module-suites/ml: ml@1, disabled, champion");
    expect(text).toContain(`  ${ref}  held (champion), measured`);
    expect(text).not.toContain(SENTINEL);
  });

  test("export writes the layout publish reads: a module round-trips, and with no ref it writes the promoted ones", async () => {
    const { db, dir, ref, hash } = setup();
    await run(["publish", dir, "--db", db]);
    const out = tempDir("wb-modules-out-");
    const named = await run(["export", out, ref, "--db", db]);
    expect(named.code).toBe(0);
    const copy = join(out, "starter", hash.slice(0, 12));
    expect(moduleOfDir(copy).hash).toBe(hash);
    expect(readFileSync(join(copy, "files", "main.ts"), "utf8")).toBe(FILES["main.ts"]);
    expect(JSON.parse(readFileSync(join(copy, "module.json"), "utf8"))).toMatchObject({ id: "starter", hash, entry: { routine: "play" } });
    const none = await run(["export", tempDir("wb-modules-out-"), "--db", db]);
    expect(none.err.join("\n")).toContain("no module to export");
    const s = new ConfigStore(db, { env: {} });
    s.put("module-suites/ml", { version: 1, modules: [{ ref, status: "promoted", addedAt: 1 }], champion: null });
    s.close();
    const promoted = tempDir("wb-modules-out-");
    expect((await run(["export", promoted, "--db", db])).code).toBe(0);
    expect(moduleOfDir(join(promoted, "starter", hash.slice(0, 12))).hash).toBe(hash);
  });

  test("assign on an enabled row says what it starts and writes only with --yes; --dry-run shows the same and writes nothing", async () => {
    const { db, dir, ref } = setup();
    await run(["publish", dir, "--db", db]);
    const s = new ConfigStore(db, { env: {} });
    s.patch("campaigns/climb", { enabled: true });
    s.close();
    const rowOf = () => new ConfigStore(db, { readonly: true }).get("campaigns/climb") as { modules?: string[] };
    // The definition's two cells, the one assignment on its two arms: the control squares come on with the module's.
    const plan = "climb@1: +4 square(s), 2 of " + ref + " = 2 cell(s) × 2 assignment arm(s); 4 run(s) wanted, at most 12 launch(es)";
    const dry = await run(["assign", "--campaign", "climb", ref, "--dry-run", "--db", db]);
    expect([dry.code, dry.out]).toEqual([0, [plan]]);
    expect(dry.err.join("\n")).toContain("this would launch at once");
    expect(rowOf().modules).toBeUndefined();
    const held = await run(["assign", "--campaign", "climb", ref, "--db", db]);
    expect([held.code, held.out]).toEqual([2, [plan]]);
    expect(held.err.join("\n")).toContain("pass --yes");
    expect(rowOf().modules).toBeUndefined();
    const yes = await run(["assign", "--campaign", "climb", ref, "--yes", "--db", db]);
    expect(yes.code).toBe(0);
    expect(rowOf().modules).toEqual([ref]);
    // Assigned already: nothing more launches, and no --yes is asked for.
    const again = await run(["assign", "--campaign", "climb", ref, "--db", db]);
    expect([again.code, again.out]).toEqual([0, [`${ref}: no square added — nothing more launches for it`]]);
  });
});
