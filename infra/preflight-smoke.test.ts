import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveSmoke, smokeName } from "./preflight-smoke";
import { parseFleet } from "./run-fleet-config";
import { spawnSmoke } from "./run-fleet";
import { ConfigRejected, ConfigStore } from "../runner/src/config-store";
import { tempDirs } from "./temp-dirs";

const tempDir = tempDirs();

/** A tree with an `infra/smoke/` of its own, and a file outside it a bad entry might name. */
function tree(): { root: string; outside: string; marker: string } {
  const root = tempDir("preflight-smoke-");
  const smoke = join(root, "infra", "smoke");
  mkdirSync(join(smoke, "lib"), { recursive: true });
  writeFileSync(join(smoke, "ok.ts"), "process.exit(0);\n");
  writeFileSync(join(smoke, "lib", "helper.ts"), "process.exit(0);\n");
  const marker = join(root, "ran");
  const outside = join(root, "elsewhere.ts");
  writeFileSync(outside, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");\n`);
  symlinkSync(outside, join(smoke, "linked.ts"));
  return { root, outside, marker };
}

function fleet(smokes: unknown[]): unknown {
  return { _notes: ["n"], accounts: { pool: ["RUNNER"] }, roster: {}, queue: [], preflight: { enabled: true, account: "SMOKE", smokes } };
}

describe("a preflight smoke is named, never a path", () => {
  test("the two accepted forms name the same smoke", () => {
    expect(smokeName("preflight")).toBe("preflight");
    expect(smokeName("infra/smoke/preflight.ts")).toBe("preflight");
  });

  test.each([
    "/tmp/x.ts",
    "/wrathbench/infra/smoke/preflight.ts",
    "../preflight",
    "infra/smoke/../smoke/preflight.ts",
    "infra/smoke/lib/suite.ts",
    "runner/src/x.ts",
    "./infra/smoke/preflight.ts",
    "preflight.ts",
    "infra/smoke/preflight",
    "pre flight",
    "",
  ])("%p is not a smoke name", (script) => {
    expect(smokeName(script)).toBeUndefined();
  });

  test("the stored row's form resolves to the shipped gate smoke", () => {
    const r = resolveSmoke("infra/smoke/preflight.ts");
    expect(r).toEqual({ ok: true, name: "preflight", path: join(import.meta.dir, "smoke", "preflight.ts") });
    expect(resolveSmoke("preflight")).toEqual(r);
  });

  test("only a regular file directly under infra/smoke/ resolves", () => {
    const { root } = tree();
    expect(resolveSmoke("ok", root)).toEqual({ ok: true, name: "ok", path: join(root, "infra", "smoke", "ok.ts") });
    expect(resolveSmoke("missing", root)).toMatchObject({ ok: false, reason: expect.stringContaining("no smoke named missing") });
    expect(resolveSmoke("linked", root)).toMatchObject({ ok: false });
    expect(resolveSmoke("infra/smoke/lib/helper.ts", root)).toMatchObject({ ok: false, reason: expect.stringContaining("is not a smoke name") });
  });
});

describe("refused at the write", () => {
  test("the parser refuses a path, in either entry form and in deploySmokes", () => {
    expect(() => parseFleet(fleet(["/tmp/x.ts"]))).toThrow(/preflight: smokes entry "\/tmp\/x.ts" is not a smoke name/);
    expect(() => parseFleet(fleet([{ script: "../../tmp/x.ts", account: "SMOKE" }]))).toThrow(/is not a smoke name/);
    expect(() =>
      parseFleet({ ...(fleet(["preflight"]) as object), preflight: { enabled: true, account: "SMOKE", smokes: ["preflight"], deploySmokes: ["/x.ts"] } }),
    ).toThrow(/preflight: deploySmokes entry "\/x.ts" is not a smoke name/);
    expect(parseFleet(fleet(["preflight", { script: "infra/smoke/preflight.ts", account: "SMOKE" }])).preflight.smokes.map((s) => s.script)).toEqual([
      "preflight",
      "infra/smoke/preflight.ts",
    ]);
  });

  test("the store refuses a path and a smoke that does not ship, and takes one that does", () => {
    const store = new ConfigStore(join(tempDir("preflight-store-"), "config.sqlite"));
    store.seed(fleet(["preflight"]) as Record<string, unknown>);
    const row = (script: string) => ({ enabled: true, account: "SMOKE", smokes: [{ script, account: "SMOKE" }] });
    expect(() => store.put("preflight", row("/runs/x/workspace/a.ts"), { actor: "test" })).toThrow(ConfigRejected);
    expect(() => store.put("preflight", row("no-such-smoke"), { actor: "test" })).toThrow(/no smoke named no-such-smoke under infra\/smoke\//);
    store.put("preflight", row("infra/smoke/preflight.ts"), { actor: "test" });
    expect(store.get("preflight")).toEqual(row("infra/smoke/preflight.ts"));
    store.close();
  });
});

describe("refused again at the run", () => {
  const far = () => Date.now() + 30_000;

  test("a stored path fails the gate closed and runs nothing", async () => {
    const { root, outside, marker } = tree();
    for (const script of [outside, "../elsewhere.ts", "infra/smoke/linked.ts", "linked", "infra/smoke/lib/helper.ts"]) {
      const r = await spawnSmoke({ script, account: "SMOKE" }, far(), root);
      expect(r.ok).toBe(false);
      expect(r.ms).toBe(0);
      expect(r.tail).toStartWith("refused, not run: ");
    }
    expect(existsSync(marker)).toBe(false);
  });

  test("a named smoke that ships runs", async () => {
    const { root } = tree();
    const r = await spawnSmoke({ script: "ok", account: "SMOKE" }, far(), root);
    expect(r.ok).toBe(true);
    expect((await spawnSmoke({ script: "infra/smoke/ok.ts", account: "SMOKE" }, far(), root)).ok).toBe(true);
  });
});
