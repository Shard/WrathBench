import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveSmoke, smokeName } from "./preflight-smoke";
import { smokeEnv, withheldFromSmoke } from "./preflight-smoke-run";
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

  test("the parser refuses an account that is not an account name, as the default and on an entry, and says how to fix the row", () => {
    const smuggled = "SMOKE\nsmoke\t/tmp/x.ts\tSMOKE";
    const pf = (o: Record<string, unknown>) => ({ ...(fleet(["preflight"]) as object), preflight: { enabled: true, account: "SMOKE", smokes: ["preflight"], ...o } });
    for (const bad of [smuggled, "SMOKE\tX", "SMOKE X", "1SMOKE", "A".repeat(17), "SMO-KE"]) {
      expect(() => parseFleet(pf({ account: bad }))).toThrow(/preflight: account: .* is not an account name/);
      expect(() => parseFleet(pf({ smokes: [{ script: "preflight", account: bad }] }))).toThrow(/preflight: smokes preflight: .* is not an account name/);
      expect(() => parseFleet(pf({ deploySmokes: [{ script: "preflight", account: bad }] }))).toThrow(/is not an account name/);
    }
    expect(() => parseFleet(pf({ account: smuggled }))).toThrow(/bun wb config set preflight/);
    // The names in use pass: the gate's, the smoke and probe accounts, either case.
    for (const ok of ["SMOKE", "SMOKE2", "PROBE", "Shakeout", "A".repeat(16)]) expect(parseFleet(pf({ account: ok })).preflight.account).toBe(ok);
  });

  test("the suite and the local-model probe are not preflight smokes", () => {
    expect(() => parseFleet(fleet(["suite"]))).toThrow(/suite is not a preflight smoke/);
    expect(() => parseFleet(fleet(["infra/smoke/local-model.ts"]))).toThrow(/local-model is not a preflight smoke/);
    expect(resolveSmoke("suite")).toMatchObject({ ok: false });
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

describe("a bad row stored before the rule", () => {
  test("is refused at read with the key and the fix, and a `set preflight` of a good row clears it", () => {
    const path = join(tempDir("preflight-recover-"), "config.sqlite");
    const store = new ConfigStore(path);
    store.seed(fleet(["preflight"]) as Record<string, unknown>);
    store.close();
    const db = new Database(path);
    db.run("UPDATE config SET json = ? WHERE key = 'preflight'", [JSON.stringify({ enabled: true, account: "SMOKE", smokes: ["/tmp/x.ts"] })]);
    db.close();
    const again = new ConfigStore(path);
    expect(() => parseFleet(again.render())).toThrow(/^preflight: smokes entry "\/tmp\/x.ts" is not a smoke name: .*bun wb config set preflight/);
    again.put("preflight", { enabled: true, account: "SMOKE", smokes: [{ script: "preflight", account: "SMOKE" }] }, { actor: "test" });
    expect(parseFleet(again.render()).preflight.smokes).toEqual([{ script: "preflight", account: "SMOKE" }]);
    again.close();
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

  test("a stored account that is not an account name fails the gate and runs nothing", async () => {
    const { root, marker } = tree();
    writeFileSync(join(root, "infra", "smoke", "mark.ts"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");\n`);
    for (const account of ["SMOKE\nsmoke\t/tmp/x.ts\tSMOKE", "SMOKE X", "", "SMOKE;id"]) {
      const r = await spawnSmoke({ script: "mark", account }, far(), root);
      expect(r).toMatchObject({ ok: false, ms: 0 });
      expect(r.tail).toContain("is not an account name");
    }
    expect(existsSync(marker)).toBe(false);
  });

  test("the smoke runs without the model credentials or the store key, and with what smokes read", async () => {
    const { root } = tree();
    const out = join(root, "env.json");
    writeFileSync(join(root, "infra", "smoke", "env.ts"), `await Bun.write(process.env.SMOKE_ENV_OUT!, JSON.stringify(process.env));\n`);
    const planted: Record<string, string> = {
      SMOKE_ENV_OUT: out,
      OPENROUTER_KEY: "k",
      DEEPSEEK_KEY_2: "k",
      CLAUDE_CODE_OAUTH_TOKEN: "t",
      CLAUDE_CODE_OAUTH_TOKEN_2: "t",
      CODEX_HOME: "/h",
      ANTHROPIC_API_KEY: "k",
      WRATHBENCH_STORE_KEY: "s",
      WRATHBENCH_SEALED_SECRET: "s",
      WRATHBENCH_MODULE_SECRET: "m",
      WRATHBENCH_MODULE_URL: "http://worldserver:8086",
      WRATHBENCH_DB_HOST: "db",
      WRATHBENCH_DB_PASSWORD: "p",
    };
    const saved = Object.fromEntries(Object.keys(planted).map((k) => [k, process.env[k]]));
    Object.assign(process.env, planted);
    try {
      expect((await spawnSmoke({ script: "env", account: "SMOKE" }, far(), root)).ok).toBe(true);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    const seen = JSON.parse(readFileSync(out, "utf8")) as Record<string, string>;
    for (const k of ["OPENROUTER_KEY", "DEEPSEEK_KEY_2", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_2", "CODEX_HOME", "ANTHROPIC_API_KEY", "WRATHBENCH_STORE_KEY", "WRATHBENCH_SEALED_SECRET"]) {
      expect({ k, v: seen[k] }).toEqual({ k, v: undefined });
    }
    expect(seen).toMatchObject({ MODULE_ACCOUNT: "SMOKE", WRATHBENCH_MODULE_SECRET: "m", WRATHBENCH_MODULE_URL: "http://worldserver:8086", WRATHBENCH_DB_HOST: "db", WRATHBENCH_DB_PASSWORD: "p" });
    expect(seen["PATH"]).toBe(process.env["PATH"]);
  });
});

describe("the deploy window's runner", () => {
  const RUNNER = join(import.meta.dir, "preflight-smoke-run.ts");
  const runner = (args: string[], account = "SMOKE") =>
    Bun.spawnSync(["bun", RUNNER, ...args], { cwd: join(import.meta.dir, ".."), env: { ...process.env, MODULE_ACCOUNT: account }, stdout: "pipe", stderr: "pipe" });

  test("refuses a path, the suite and a bad account before running anything", () => {
    for (const [args, account] of [[["/tmp/x.ts"], "SMOKE"], [["../x"], "SMOKE"], [["suite"], "SMOKE"], [["preflight"], "SMOKE\nX"], [["preflight"], ""]] as const) {
      const r = runner([...args], account);
      expect(r.exitCode).toBe(2);
      expect(r.stderr.toString()).toContain("refused, not run:");
    }
    expect(runner([]).exitCode).toBe(64);
  });

  test("hands a smoke none of the model credentials", () => {
    expect(withheldFromSmoke("OPENROUTER_KEY")).toBe(true);
    expect(withheldFromSmoke("CLAUDE_CODE_OAUTH_TOKEN_2")).toBe(true);
    expect(withheldFromSmoke("CODEX_HOME")).toBe(true);
    expect(withheldFromSmoke("WRATHBENCH_STORE_KEY")).toBe(true);
    for (const kept of ["WRATHBENCH_MODULE_SECRET", "WRATHBENCH_DB_ROOT_PASSWORD", "MYSQL_PWD", "WRATHBENCH_STAGER_PASSWORD", "MODULE_ACCOUNT", "PATH", "HOME"]) {
      expect({ kept, withheld: withheldFromSmoke(kept) }).toEqual({ kept, withheld: false });
    }
    expect(smokeEnv({ OPENROUTER_KEY: "k", PATH: "/bin" }, { MODULE_ACCOUNT: "SMOKE" })).toEqual({ PATH: "/bin", MODULE_ACCOUNT: "SMOKE" });
  });
});
