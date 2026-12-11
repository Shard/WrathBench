/**
 * The snippet child's filesystem confinement: the child is exec'd under a
 * Landlock ruleset by `wrath-mcp/mcp/src/sandbox/confine.ts`, so a snippet cannot
 * read `.env` — or anything else outside the interpreter, the stack's
 * packages and `node_modules/`, and the host's copy of the child's own runner
 * modules (`childMirror`) — by any path or API. None of `runner/` is readable:
 * not its source, and not the private build inputs a release image carries
 * there. Against the real child process, no
 * game stack. The network, exec and scope halves of the same ruleset are in
 * sandbox-net.test.ts; the ruleset itself is pinned in sandbox-confine.test.ts.
 *
 * Positive controls first: the child came up, can import its SDK, and can read
 * a file the allowlist admits, so an `EACCES` below is the ruleset and not a
 * broken sandbox. The repo-root `.env` need not exist on a bare clone, so a
 * tracked file at the root (`LICENSE`) stands in as the always-present
 * negative control, and `.env` is asserted refused whichever error the kernel
 * gives (`EACCES` when present, `ENOENT` when absent — never a read).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { childMirror, childMirrorWhole, SANDBOX_CHILD_MODULES, SandboxHost, sandboxChildEnv } from "../src/sandbox/host";
import { Scratchpad, Workspace } from "@wrathbench/mcp";
import { API_MD_PATH } from "@wrathbench/sdk";
import { tempDirs } from "./fixtures/temp-dirs";

const tempDir = tempDirs();

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const hosts: SandboxHost[] = [];

function makeHost(opts: Partial<ConstructorParameters<typeof SandboxHost>[0]> = {}): SandboxHost {
  const dir = tempDir("wrathbench-sbxfs-");
  const host = new SandboxHost({
    moduleUrl: "http://worldserver:8086",
    token: "test-token",
    scratchpad: new Scratchpad(join(dir, "scratchpad.md")),
    snippetTimeoutMs: 5_000,
    pingGraceMs: 1_000,
    ...opts,
  });
  hosts.push(host);
  return host;
}

afterEach(async () => {
  await Promise.all(hosts.splice(0, hosts.length).map((h) => h.stop()));
});

/**
 * `readFileSync(path)` in the child; the value is the error code, or "READ"
 * on success. Snippets have no static import, but `node:fs` is one dynamic
 * import away — which is exactly why an in-process guard could never be the
 * boundary here.
 */
const readCode = (path: string): string =>
  `try { (await import("node:fs")).readFileSync(${JSON.stringify(path)}, "utf8"); return "READ"; } catch (e) { return e.code ?? String(e); }`;

describe("sandbox filesystem confinement", () => {
  test("the child runs confined: allowlisted reads work, everything else is EACCES", async () => {
    const host = makeHost();
    // Positive controls: the SDK imported (the child is up) and an allowlisted
    // file reads — the ruleset admits sdk/, so a refusal below is not "all
    // reads fail".
    expect((await host.evalSnippet("typeof sdk.createSession")).value).toBe('"function"');
    expect((await host.evalSnippet(readCode(API_MD_PATH))).value).toBe('"READ"');

    // Repo root: tracked file present on every clone, outside the allowlist.
    expect((await host.evalSnippet(readCode(join(REPO_ROOT, "LICENSE")))).value).toBe('"EACCES"');
    // The item's own case, both spellings.
    const absEnv = (await host.evalSnippet(readCode(join(REPO_ROOT, ".env")))).value ?? "";
    expect(["\"EACCES\"", "\"ENOENT\""]).toContain(absEnv);
    expect(absEnv).not.toBe('"READ"');
    const relEnv = (await host.evalSnippet(readCode("../../.env"))).value ?? "";
    expect(["\"EACCES\"", "\"ENOENT\""]).toContain(relEnv);
    expect(relEnv).not.toBe('"READ"');
    // Home and /tmp are not the child's either.
    const home = process.env["HOME"];
    if (home !== undefined) {
      expect((await host.evalSnippet(readCode(home))).value).toBe('"EACCES"');
    }
    expect((await host.evalSnippet(readCode("/tmp"))).value).toBe('"EACCES"');
  });

  test("the refusal is the kernel's, not the module's: Bun.file hits it, and a `cat` cannot even start", async () => {
    const host = makeHost();
    const bunFile = await host.evalSnippet(
      `try { await Bun.file(${JSON.stringify(join(REPO_ROOT, "LICENSE"))}).text(); return "READ"; } catch (e) { return e.code ?? String(e); }`,
    );
    expect(bunFile.value).toBe('"EACCES"');
    // No binary but bun itself is executable under the ruleset
    // (sandbox-net.test.ts has the exec cases), so the spawn is refused before
    // `cat` could try the read.
    const cat = await host.evalSnippet(
      `try { Bun.spawn(["cat", ${JSON.stringify(join(REPO_ROOT, "LICENSE"))}], { stdout: "pipe", stderr: "pipe" }); return "SPAWNED"; } catch (e) { return e.code ?? String(e); }`,
    );
    expect(cat.value).toBe('"EACCES"');
  });

  test("the child's environment carries the leased session secret and never the port secret", async () => {
    const prev = process.env["WRATHBENCH_MODULE_SECRET"];
    process.env["WRATHBENCH_MODULE_SECRET"] = "port-secret-must-not-cross";
    try {
      // The allowlist itself, on the parent side.
      const env = sandboxChildEnv(process.env, { WRATHBENCH_SECRET: "leased" });
      expect(env["WRATHBENCH_MODULE_SECRET"]).toBeUndefined();
      expect(env["WRATHBENCH_SECRET"]).toBe("leased");
      // And the child as actually spawned: the leased secret crosses into the
      // spawn env (the client reads it once) but entry.ts strikes it before any
      // snippet runs, so a snippet reads neither it nor the port secret
      // (#74; operator, 2026-10-19).
      const host = makeHost({ secret: "leased-session-secret" });
      const res = await host.evalSnippet(
        'JSON.stringify({ s: process.env.WRATHBENCH_SECRET ?? null, m: process.env.WRATHBENCH_MODULE_SECRET ?? null })',
      );
      expect(res.ok).toBe(true);
      expect(JSON.parse(JSON.parse(res.value ?? '""') as string)).toEqual({ s: null, m: null });
      // The session still works: the client kept the secret before it was struck.
      expect((await host.evalSnippet("typeof sdk.createSession")).value).toBe('"function"');
    } finally {
      if (prev === undefined) delete process.env["WRATHBENCH_MODULE_SECRET"];
      else process.env["WRATHBENCH_MODULE_SECRET"] = prev;
    }
  });
});

/**
 * The runner's side of the grant. The child reads its runner modules from the
 * host's copy (`childMirror`), so nothing under `runner/` is the child's: not
 * the runner's own source, and not the private build inputs a release image
 * lays in `runner/src/reference/`, nor `runner/src/modules/`, where private
 * modules once lay; both gitignored:
 * a probe file is planted in each, and only what was planted is removed.
 */
describe("the runner's grant: the child's own modules and nothing else of runner/", () => {
  const RUNNER_SRC = join(REPO_ROOT, "runner", "src");

  /** Every runner file the entry's import graph reaches, relative to runner/src. */
  const RUNNER_DIR = join(REPO_ROOT, "runner");

  /**
   * Each call to import() or require() whose argument does not open with a
   * quote: a variable or template specifier. Over the transpiled output, which
   * keeps no comments and no type-only code.
   */
  function unscannableCalls(transpiler: Bun.Transpiler, source: string): string[] {
    return [...transpiler.transformSync(source).matchAll(/\b(?:import|require)\s*\(\s*([^\s)])/g)].filter((m) => !["'", '"'].includes(m[1]!)).map((m) => m[0]);
  }

  test("the scan for a specifier only known at run time finds one", () => {
    const t = new Bun.Transpiler({ loader: "ts" });
    expect(unscannableCalls(t, "export async function f(name: string) { return await import(name); }")).toHaveLength(1);
    expect(unscannableCalls(t, "export async function f(n: string) { return await import(`./${n}`); }")).toHaveLength(1);
    expect(unscannableCalls(t, "export const g = (p: string) => require(p);")).toHaveLength(1);
    expect(unscannableCalls(t, 'export async function f() { return await import("./x"); } // import(name)')).toHaveLength(0);
  });

  /**
   * Every runner file the entry's import graph reaches, relative to runner/src,
   * with what the copy could not serve: an import that lands in runner/ outside
   * src/ (`../package.json`, `runner/campaigns/…`), and a dynamic import or
   * require whose specifier is not a string literal, which no scan can follow.
   */
  function childImportGraph(): { modules: string[]; outsideSrc: string[]; unscannable: string[] } {
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const seen = new Set<string>();
    const outsideSrc: string[] = [];
    const unscannable: string[] = [];
    const queue = [join(RUNNER_SRC, "sandbox", "entry.ts")];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      const source = readFileSync(file, "utf8");
      for (const call of unscannableCalls(transpiler, source)) unscannable.push(`${relative(RUNNER_SRC, file)}: ${call}`);
      for (const im of transpiler.scanImports(source)) {
        const to = Bun.resolveSync(im.path, dirname(file));
        if (to.includes(`${sep}node_modules${sep}`) || !to.startsWith(RUNNER_DIR + sep)) continue;
        if (to.startsWith(RUNNER_SRC + sep)) queue.push(to);
        else outsideSrc.push(`${relative(RUNNER_SRC, file)} -> ${relative(RUNNER_DIR, to)}`);
      }
    }
    return { modules: [...seen].map((f) => relative(RUNNER_SRC, f)).sort(), outsideSrc, unscannable };
  }

  test("the copied modules are exactly the child's import graph inside runner/, and none is private", () => {
    const graph = childImportGraph();
    expect([...SANDBOX_CHILD_MODULES].sort()).toEqual(graph.modules);
    for (const rel of SANDBOX_CHILD_MODULES) expect(rel).not.toMatch(/^(reference|modules)\//);
    // The copy lays out runner/src's modules only; a file elsewhere in runner/
    // would not be there, and the child would fail to start.
    expect(graph.outsideSrc).toEqual([]);
    // A specifier only known at run time could reach a module the copy lacks.
    expect(graph.unscannable).toEqual([]);
  });

  /** Plant `rel` under runner/src unless it is there already; the cleanup removes only what was planted. */
  function plant(rel: string): { path: string; cleanup: () => void } {
    const path = join(RUNNER_SRC, rel);
    if (existsSync(path)) return { path, cleanup: () => {} };
    let top = path;
    while (!existsSync(dirname(top))) top = dirname(top);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "export const planted = true;\n");
    return { path, cleanup: () => rmSync(top, { recursive: true, force: true }) };
  }

  test("a snippet imports the SDK and reads what it is meant to; runner/ source and private inputs are EACCES", async () => {
    // A probe file of its own, never `index.ts`: a stub left by a crashed run
    // must not pass for the program a release build checks for.
    const reference = plant(join("reference", `sandbox-fs-test-${process.pid}.ts`));
    const seed = plant(join("modules", `sandbox-fs-test-${process.pid}`, "0123456789ab", "main.ts"));
    try {
      const host = makeHost();
      expect((await host.evalSnippet("typeof sdk.createSession")).value).toBe('"function"');
      expect((await host.evalSnippet(readCode(API_MD_PATH))).value).toBe('"READ"');
      for (const path of [
        reference.path,
        seed.path,
        join(RUNNER_SRC, "run.ts"),
        join(RUNNER_SRC, "sandbox", "host.ts"),
        // The child's own modules, at their real paths: the child reads its copy.
        join(RUNNER_SRC, "context.ts"),
        join(REPO_ROOT, "runner", "package.json"),
      ]) {
        expect({ path, read: (await host.evalSnippet(readCode(path))).value }).toEqual({ path, read: '"EACCES"' });
      }
      // Not even a listing: the names under runner/src/ are not the child's either.
      const list = await host.evalSnippet(
        `try { (await import("node:fs")).readdirSync(${JSON.stringify(RUNNER_SRC)}); return "LISTED"; } catch (e) { return e.code ?? String(e); }`,
      );
      expect(list.value).toBe('"EACCES"');
    } finally {
      reference.cleanup();
      seed.cleanup();
    }
  });

  test("the program loop's snippet still reads its workspace's deployed versions", async () => {
    const workspace = new Workspace(join(tempDir("wrathbench-sbxfs-ws-"), "program"));
    expect(workspace.write("main.ts", "export async function idle() {}\n").ok).toBe(true);
    const version = workspace.snapshot();
    const host = makeHost({ program: { workspace, onFact: () => {} } });
    expect((await host.evalSnippet(readCode(join(workspace.versionDir(version), "main.ts")))).value).toBe('"READ"');
    expect((await host.evalSnippet(readCode(join(RUNNER_SRC, "run.ts")))).value).toBe('"EACCES"');
  });

  test("a child started again finds the copy whole, even after it was removed under the host", async () => {
    const host = makeHost();
    expect((await host.evalSnippet("typeof sdk.createSession")).value).toBe('"function"');
    const mirror = (host as unknown as { mirror: string }).mirror;
    await host.stop();
    expect(existsSync(mirror)).toBe(false);
    expect((await host.evalSnippet("typeof sdk.createSession")).value).toBe('"function"');
    // Made again as mkdtemp made it: readable by this user alone.
    expect(statSync(mirror).mode & 0o777).toBe(0o700);
  });

  test("a copy missing a manifest or with a package link gone or repointed is laid out again before the child starts", async () => {
    const host = makeHost();
    const mirror = (host as unknown as { mirror: string }).mirror;
    expect(childMirrorWhole(mirror)).toBe(true);
    const link = join(mirror, "node_modules", "@wrathbench", "sdk");
    const breakings: (() => void)[] = [
      () => rmSync(join(mirror, "package.json")),
      () => rmSync(join(mirror, "tsconfig.json")),
      () => rmSync(link),
      () => {
        rmSync(link);
        symlinkSync(RUNNER_SRC, link);
      },
    ];
    for (const breakIt of breakings) {
      await host.stop();
      childMirror(mirror);
      breakIt();
      expect(childMirrorWhole(mirror)).toBe(false);
      expect((await host.evalSnippet("typeof sdk.createSession")).value).toBe('"function"');
      expect(childMirrorWhole(mirror)).toBe(true);
    }
  });
});
