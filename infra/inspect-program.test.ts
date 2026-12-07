/**
 * `bun wb inspect program` over workspaces written by the stack's own
 * `Workspace` and recorded by the runner's own `factRecord`: a seeded run that
 * loads its seed, starts, fails, edits, fails a load and saves a file nothing
 * imports; an unseeded run; a seeded run whose model saved before the seed
 * first loaded; and a snippet-loop run with no workspace. What is pinned is
 * how the record's saves, loads and starts land on the versions, and that the
 * seed is read and checked the way a launch checks it.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { MEMORY_PATH, Workspace } from "@wrathbench/mcp/workspace";
import { loadRunConfig, type RunConfig } from "../runner/src/config";
import { seedHash, SEED_MODULES_DIR, SEED_MODULES_ENV as RUNNER_SEED_ENV, seedProgramFiles } from "../runner/src/seed";
import { Trajectory } from "../runner/src/trajectory";
import { factRecord, PROGRAM_DIR as RUNNER_PROGRAM_DIR } from "../runner/src/wake";
import {
  DEFAULT_WIDTH,
  type DiffOp,
  lineDiff,
  main,
  PROGRAM_DIFF_LINES,
  PROGRAM_DIR,
  PROGRAM_FILE_LINES,
  PROGRAM_MEMORY_PATH,
  REDACTED,
  SEED_MODULES_DEFAULT,
  SEED_MODULES_ENV,
  seedHashOf,
  type InspectStore,
} from "./inspect-run";
import { memoryStore } from "./inspect-memory-store";
import { tempDirs } from "./temp-dirs";

const tmp = tempDirs();
const NOW = Date.UTC(2030, 0, 2, 12, 0, 0);
const T0 = NOW - 3_600_000;
const TOKEN = "ef56".repeat(16);
const REPO = join(import.meta.dir, "..");

/** An invented two-file seed: a loop and the step it awaits. */
const SEED_FILES = [
  { path: "main.ts", content: '// play() loops for ever over step().\nimport { step } from "./lib/step";\n\nexport async function play() {\n  for (;;) await step();\n}\n' },
  { path: "lib/step.ts", content: "export async function step() {\n  await new Promise((r) => setTimeout(r, 1000));\n}\n" },
];
const SEED_HASH = seedHash(SEED_FILES);
const SEED = { id: "starter", hash: SEED_HASH, files: SEED_FILES.map((f) => f.path).sort() };

/** One run's program, written as the stack writes it and recorded as the runner records it. */
class ProgramRun {
  clock = T0;
  turn = 0;
  readonly traj: Trajectory;
  readonly ws: Workspace;

  constructor(
    readonly dir: string,
    readonly runId: string,
    extra: Partial<RunConfig>,
  ) {
    mkdirSync(dir, { recursive: true });
    this.traj = new Trajectory(dir, { now: () => this.clock });
    const config = { ...loadRunConfig({ driver: "stub" }), runId, token: TOKEN, character: "Testwick", model: "test/model", loop: "program", ...extra } as RunConfig;
    void this.traj.writeMeta({ runId, harnessVersion: "harness-test", startedAt: T0, config });
    this.ws = new Workspace(join(dir, PROGRAM_DIR));
  }

  tick(ms = 1_000): number {
    return (this.clock += ms);
  }

  fact(f: Parameters<typeof factRecord>[0]): void {
    this.traj.append(factRecord(f));
  }

  tool(name: string, args: Record<string, unknown>, text: string, isError = false): void {
    this.tick();
    this.turn++;
    this.traj.append({ t: "tool_call", turn: this.turn, name, args, dispatchTs: this.clock });
    this.traj.append({ t: "tool_result", turn: this.turn, name, isError, text });
  }

  /** A save as `ProgramHost.save` makes it: the file op, a new version, the load when it touched the program, then the result. */
  save(name: "write_file" | "edit_file" | "delete_file", args: Record<string, unknown>, load: { routines: string[] } | { error: string; running: number | null } | null): number {
    this.tick();
    const res = name === "write_file" ? this.ws.write(args["path"], args["content"]) : name === "edit_file" ? this.ws.edit(args["path"], args["old"], args["new"]) : this.ws.delete(args["path"]);
    if (!res.ok) throw new Error(res.error);
    const n = this.ws.snapshot();
    let text = res.text;
    let isError = false;
    if (load !== null && "routines" in load) {
      this.fact({ kind: "loaded", ts: this.clock, deploy: n, routines: load.routines, restarted: [], dropped: [], by: "save" });
      text += `\nloaded: deploy ${n} · routines: ${load.routines.join(", ")}`;
    } else if (load !== null) {
      this.fact({ kind: "load_failed", ts: this.clock, error: load.error, running: load.running, by: "save" });
      text += `\nload failed, ${load.running === null ? "nothing is loaded" : `deploy ${load.running} keeps running`}: ${load.error}`;
      isError = true;
    }
    this.tool(name, args, text, isError);
    return n;
  }

  /** `ProgramHost.loadCarried`: the files a harness put there kept as a version and loaded, nothing started. */
  carry(routines: string[]): number {
    this.tick();
    const n = this.ws.snapshot();
    this.fact({ kind: "loaded", ts: this.clock, deploy: n, routines, restarted: [], dropped: [], by: "carried" });
    return n;
  }

  registry(file: Record<string, unknown>): void {
    writeFileSync(join(this.dir, PROGRAM_DIR, "registry.json"), `${JSON.stringify(file, null, 2)}\n`);
  }
}

const RUNS = tmp("inspect-program-");
const MODULES = tmp("inspect-program-modules-");

/** The seed, laid out as a build lays it (`runner/src/modules/<id>/<hash12>/`). */
{
  const root = join(MODULES, SEED.id, SEED_HASH.slice(0, 12));
  for (const f of SEED_FILES) {
    mkdirSync(join(root, "files", ...f.path.split("/").slice(0, -1)), { recursive: true });
    writeFileSync(join(root, "files", ...f.path.split("/")), f.content);
  }
  writeFileSync(join(root, "module.json"), JSON.stringify({ id: SEED.id, hash: SEED_HASH }));
}

const marks: Record<string, number> = {};

// A seeded run: its seed loads as v1 and a routine on it fails, an edit loads as v2, a broken save is v3, a note nothing imports is v4.
{
  const r = new ProgramRun(join(RUNS, "run-seeded"), "run-seeded", { episode: "probing", seed: SEED } as Partial<RunConfig>);
  seedProgramFiles(r.dir, PROGRAM_DIR, { seed: SEED, files: SEED_FILES, memory: null, entry: null });
  r.carry(["play"]);
  r.tool("start_routine", { name: "play" }, "started play on deploy 1\nroutines:\n  play running");
  const startedAt = r.clock;
  const error = { name: "TypeError", text: "TypeError: step is not a function\n    at play (main.ts:5:18)", frames: [], signature: "TypeError|play" };
  for (let i = 0; i < 2; i++) r.fact({ kind: "error", ts: r.tick(), routine: "play", deploy: 1, error, fresh: true });
  r.fact({ kind: "ended", ts: r.tick(), routine: { name: "play", deploy: 1, startedAt, state: "threw", endedAt: r.clock, error }, fresh: true });
  r.save("edit_file", { path: "main.ts", old: "export async function play() {", new: "export async function rest() {}\n\nexport async function play() {" }, { routines: ["play", "rest"] });
  marks["broken"] = r.save("write_file", { path: "main.ts", content: "export async function play( {\n" }, { error: "SyntaxError: Expected ')' but found '{'\n    at main.ts:1:28", running: 2 });
  r.save("write_file", { path: "notes.md", content: "nothing here yet\n" }, null);
  r.tool("start_routine", { name: "rest" }, "started rest on deploy 2\nroutines:\n  rest running");
  r.tool("start_routine", { name: "grind" }, "main.ts exports no routine grind; it exports play, rest\nroutines:\n  rest running", true);
  r.tool("start_routine", { name: "play", character: "Alfa" }, "started play (Alfa) on deploy 2\nroutines:\n  play (Alfa) running");
  r.fact({ kind: "restart", ts: r.tick(), blamed: true, restarted: [], interrupted: [{ name: "rest", deploy: 2, startedAt: r.clock - 5_000, state: "interrupted" }] });
  r.fact({ kind: "loaded", ts: r.tick(), deploy: 2, routines: ["play", "rest"], restarted: [], dropped: [], by: "restart" });
  r.ws.writeMemory(JSON.stringify({ phase: "rest" }));
  r.registry({
    deploy: 2,
    attempted: 3,
    routines: [
      { name: "play", deploy: 1, startedAt, state: "threw", endedAt: startedAt + 3_000, error },
      { name: "rest", deploy: 2, startedAt: r.clock, state: "running" },
    ],
  });
}

// An unseeded run: the model's first save is v1, a long file is v2; one file quotes the token.
{
  const r = new ProgramRun(join(RUNS, "run-plain"), "run-plain", {});
  r.save("write_file", { path: "main.ts", content: `// key ${TOKEN}\nexport async function walk() {}\n` }, { routines: ["walk"] });
  r.save("write_file", { path: "lib/long.ts", content: Array.from({ length: 120 }, (_, i) => `export const n${i} = ${i};`).join("\n") + "\n" }, null);
  r.tool("start_routine", { name: "walk" }, "started walk on deploy 1\nroutines:\n  walk running");
  // A save whose result is written well after its load, as a CLI driver writes a turn's records at its end.
  r.tick();
  r.ws.edit("main.ts", "walk() {}", "walk() {\n  return;\n}");
  marks["keptAt"] = r.clock;
  const n = r.ws.snapshot();
  r.fact({ kind: "loaded", ts: r.clock, deploy: n, routines: ["walk"], restarted: [], dropped: [], by: "save" });
  r.tick(90_000);
  r.tool("edit_file", { path: "main.ts", old: "walk() {}", new: "walk() {\n  return;\n}" }, `edited main.ts (1 replacement) (60 chars)\nloaded: deploy ${n} · routines: walk`);
  const ended = Array.from({ length: 9 }, (_, i) => ({ name: `job${i}`, deploy: 1, startedAt: T0 + i, endedAt: T0 + 10 + i, state: "returned" }));
  r.registry({ deploy: 3, attempted: 3, routines: [...ended, { name: "walk", deploy: 3, startedAt: r.clock, state: "running" }] });
  // A save the trajectory has not reached yet: a live run read a moment behind.
  r.ws.write("lib/later.ts", "export const later = 1;\n");
  r.ws.snapshot();
}

// A seeded run whose model saved before the seed first loaded: v1 holds the seed and the edit, and no carried load happened.
{
  const r = new ProgramRun(join(RUNS, "run-early"), "run-early", { episode: "probing", seed: SEED } as Partial<RunConfig>);
  seedProgramFiles(r.dir, PROGRAM_DIR, { seed: SEED, files: SEED_FILES, memory: null, entry: null });
  r.save("edit_file", { path: "lib/step.ts", old: "1000", new: "500" }, { routines: ["play"] });
}

// Versions the record does not hold (a trajectory lost, or a copy without it): the directories' times stand in.
{
  const r = new ProgramRun(join(RUNS, "run-unrecorded"), "run-unrecorded", {});
  r.ws.write("main.ts", "export async function a() {}\n");
  r.ws.snapshot();
  r.ws.write("main.ts", "export async function b() {}\n");
  r.ws.snapshot();
}

// A record whose saves do not line up with the versions: a load names a version the count did not reach.
{
  const r = new ProgramRun(join(RUNS, "run-skewed"), "run-skewed", {});
  r.ws.write("main.ts", "export async function a() {}\n");
  r.ws.snapshot();
  r.ws.write("main.ts", "export async function b() {}\n");
  r.ws.snapshot();
  r.tool("write_file", { path: "main.ts", content: "export async function b() {}\n" }, "wrote main.ts (29 chars)\nloaded: deploy 2 · routines: b");
}

// A snippet-loop run: no workspace at all.
{
  const dir = join(RUNS, "run-snippet");
  mkdirSync(dir, { recursive: true });
  const t = new Trajectory(dir, { now: () => T0 });
  void t.writeMeta({ runId: "run-snippet", harnessVersion: "harness-test", startedAt: T0, config: { ...loadRunConfig({ driver: "stub" }), runId: "run-snippet", token: TOKEN, loop: "snippet" } as RunConfig });
  t.append({ t: "snippet", turn: 1, code: "1" });
}

const STORE = await memoryStore(RUNS);

async function inspect(argv: string[], opts: { store?: InspectStore; env?: Record<string, string> } = {}): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main([...argv, "--runs-dir", RUNS], opts.env ?? {}, (l) => out.push(l), (l) => err.push(l), NOW, opts.store === undefined ? {} : { store: opts.store });
  return { code, out, err };
}

const line = (out: string[], label: string): string => out.find((l) => l.startsWith(label)) ?? "";
/** The seed line and the indented lines under it. */
const seedLines = (out: string[]): string[] => {
  const i = out.findIndex((l) => l.startsWith("seed "));
  const rest = out.slice(i + 1);
  const j = rest.findIndex((l) => !l.startsWith("          "));
  return [out[i]!, ...rest.slice(0, j < 0 ? rest.length : j)];
};
/** The two lines of version n in the history. */
const versionRows = (out: string[], n: number): string[] => {
  const i = out.findIndex((l) => l.startsWith(`  v${n} `));
  if (i < 0) return [];
  return out[i + 1]?.startsWith("          ") ? [out[i]!, out[i + 1]!] : [out[i]!];
};

describe("the constants it shares with the runner and the stack", () => {
  test("the workspace's directory, the memory file, the seed's hash and where a build keeps seeds", () => {
    expect(PROGRAM_DIR).toBe(RUNNER_PROGRAM_DIR);
    expect(PROGRAM_MEMORY_PATH).toBe(MEMORY_PATH);
    expect(SEED_MODULES_ENV).toBe(RUNNER_SEED_ENV);
    expect(SEED_MODULES_DEFAULT).toBe(relative(REPO, SEED_MODULES_DIR));
    const files = [{ path: "b.ts", content: "b\r\n" }, ...SEED_FILES];
    expect(seedHashOf(files)).toBe(seedHash(files));
    expect(seedHashOf(files, { b: [1, { d: 2, c: 3 }], a: "x" })).toBe(seedHash(files, { b: [1, { d: 2, c: 3 }], a: "x" }));
  });
});

describe("a line diff", () => {
  const apply = (a: string[], b: string[], ops: DiffOp[]): { a: string[]; b: string[] } => {
    const outA: string[] = [];
    const outB: string[] = [];
    let i = 0;
    let j = 0;
    for (const op of ops) {
      if (op === "=") {
        expect(a[i]).toBe(b[j]!);
        outA.push(a[i++]!);
        outB.push(b[j++]!);
      } else if (op === "-") outA.push(a[i++]!);
      else outB.push(b[j++]!);
    }
    return { a: outA, b: outB };
  };
  const lcs = (a: string[], b: string[]): number => {
    const d = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i]![j] = a[i - 1] === b[j - 1] ? d[i - 1]![j - 1]! + 1 : Math.max(d[i - 1]![j]!, d[i]![j - 1]!);
    return d[a.length]![b.length]!;
  };
  test("rebuilds both sides and is a shortest edit, over random pairs", () => {
    let seed = 7;
    const rand = (n: number): number => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % n;
    for (let t = 0; t < 300; t++) {
      const a = Array.from({ length: rand(14) }, () => "abcd"[rand(4)]!);
      const b = Array.from({ length: rand(14) }, () => "abcd"[rand(4)]!);
      const ops = lineDiff(a, b)!;
      expect(apply(a, b, ops)).toEqual({ a, b });
      expect(ops.filter((o) => o === "=").length).toBe(lcs(a, b));
    }
  });
  test("past its limit it gives up rather than run long", () => {
    expect(lineDiff(["a", "b", "c"], ["x", "y", "z"], 2)).toBeNull();
  });
});

describe("inspect program", () => {
  test("the history: each version's save or carried load, what changed, what loaded and failed, what started, ended and erred", async () => {
    const r = await inspect(["program", "run-seeded"]);
    expect(r.code).toBe(0);
    expect(seedLines(r.out)).toEqual([`seed      starter@${SEED_HASH.slice(0, 12)}, 2 file(s): lib/step.ts, main.ts`, "          read from v1, the version it loaded as: its files hash to the seed"]);
    expect(line(r.out, "files")).toContain("program/files: 3 file(s)");
    expect(line(r.out, "files")).toContain("memory.json 16 chars (the program's memory; no version keeps it)");
    expect(line(r.out, "now")).toContain("loaded v2 · last tried v3, which failed to load");
    expect(line(r.out, "now")).toMatch(/ · running: rest on v2 since \d\d-\d\d \d\d:\d\d:\d\d$/);
    expect(r.out[r.out.findIndex((l) => l.startsWith("now")) + 1]).toMatch(/^ {10}ended, newest first: play threw on v1 at .+ \(TypeError: step is not a function\)$/);
    expect(line(r.out, "history")).toBe("history   4 version(s) · 2 load(s), 1 version(s) failed to load · 3 routine start(s) · 1 sandbox restart(s), 1 blamed on the program");
    expect(line(r.out, "written")).toBe("written   at each save's load (its result, when it loaded nothing), or at the carried load");
    const v1 = versionRows(r.out, 1);
    expect(v1[0]).toMatch(/v1 +\S+ \S+ +seeded +\d+ +lib\/step\.ts \d+ · main\.ts \d+/);
    expect(v1[1]).toContain("loaded (carried): play · started play · ended threw · 2 error(s) · last error play: TypeError: step is not a function");
    const v2 = versionRows(r.out, 2);
    expect(v2[0]).toMatch(/edit_file main\.ts +\d+ +~main\.ts \d+→\d+$/);
    // A reload after a sandbox restart is counted apart from the save's load.
    expect(v2[1]).toStartWith("          loaded: play, rest · reloaded after a sandbox restart ×1");
    expect(v2[1]).toContain("started rest, play (Alfa)");
    expect(v2[1]).toContain("start refused ×1: grind: main.ts exports no routine grind; it exports play, rest");
    const v3 = versionRows(r.out, 3);
    expect(v3[0]).toMatch(/write_file main\.ts/);
    expect(v3[1]).toBe("          LOAD FAILED: SyntaxError: Expected ')' but found '{'");
    // A save nothing imports is a version too, and loads nothing.
    expect(versionRows(r.out, 4)).toHaveLength(1);
    expect(versionRows(r.out, 4)[0]).toMatch(/write_file notes\.md +\d+ +\+notes\.md \d+$/);
    for (const l of r.out) expect(l.length).toBeLessThanOrEqual(DEFAULT_WIDTH);
  });

  test("a version is kept when its save loaded it, not when the result was written; exports are named where they change", async () => {
    const r = await inspect(["program", "run-plain"]);
    expect(versionRows(r.out, 1)[1]).toBe("          loaded: walk · started walk");
    expect(versionRows(r.out, 2)).toHaveLength(1);
    const v3 = versionRows(r.out, 3);
    expect(v3[0]).toContain(`  ${new Date(marks["keptAt"]!).toISOString().slice(5, 19).replace("T", " ")}  edit_file main.ts`);
    expect(v3[1]).toBe("          loaded");
  });

  test("what is running leads the now line, whatever ended before it, newest first", async () => {
    const r = await inspect(["program", "run-plain"]);
    expect(line(r.out, "now")).toMatch(/^now {7}loaded v3 · running: walk on v3 since /);
    const ended = r.out[r.out.findIndex((l) => l.startsWith("now")) + 1]!;
    expect(ended).toStartWith("          ended, newest first: job8 returned on v1 at ");
    expect(ended).toEndWith(" · +5 more");
  });

  test("versions past the record's end are timed by their directories; the ones before keep what made them", async () => {
    const r = await inspect(["program", "run-plain"]);
    expect(line(r.out, "written")).toBe(
      "written   at each save's load (its result, when it loaded nothing), or at the carried load; the last 1 at the directory's time, not on the record (yet, on a live run)",
    );
    expect(versionRows(r.out, 2)[0]).toContain("write_file lib/long.ts");
    expect(versionRows(r.out, 4)).toEqual([expect.stringMatching(/^ {2}v4 +\d\d-\d\d \d\d:\d\d:\d\d {2}not on the record +[\d.]+k? +\+lib\/later\.ts \d+$/)]);
  });

  test("--last bounds the history and says so", async () => {
    const r = await inspect(["program", "run-seeded", "--last", "2"]);
    expect(r.out.some((l) => l.includes("the last 2; --last N shows more"))).toBe(true);
    expect(versionRows(r.out, 2)).toHaveLength(0);
    expect(versionRows(r.out, 3)[0]).toContain("~main.ts");
  });

  test("--version prints one version's row and its source, bounded per file, whole with --full", async () => {
    const r = await inspect(["program", "run-seeded", "--version", "2"]);
    expect(r.code).toBe(0);
    expect(versionRows(r.out, 2)[1]).toContain("loaded: play, rest");
    expect(r.out).toContain("export async function rest() {}");
    expect(r.out.some((l) => l.startsWith("--- v2/lib/step.ts"))).toBe(true);
    expect(r.out.some((l) => l.startsWith("history"))).toBe(false);

    const long = await inspect(["program", "run-plain", "--version", "2"]);
    expect(long.out).toContain(`… ${120 - PROGRAM_FILE_LINES} more line(s); --full prints every file whole`);
    const full = await inspect(["program", "run-plain", "--version", "2", "--full"]);
    expect(full.out).toContain("export const n119 = 119;");
    expect(full.out.some((l) => l.startsWith("…"))).toBe(false);

    const missing = await inspect(["program", "run-seeded", "--version", "9"]);
    expect(missing.code).toBe(1);
    expect(missing.out.at(-1)).toBe("no version 9: the versions are v1–v4");
    expect((await inspect(["program", "run-seeded", "--version", "x"])).code).toBe(2);
  });

  test("--diff-seed: the newest version against a verified seed, the loaded version named", async () => {
    const r = await inspect(["program", "run-seeded", "--diff-seed"]);
    expect(r.code).toBe(0);
    expect(line(r.out, "diff")).toBe("diff      v4, the newest; v2 is the loaded version, against the seed: - the seed's lines, + v4's");
    expect(line(r.out, "  lib/step.ts")).toMatch(/same$/);
    expect(line(r.out, "  main.ts")).toMatch(/\+1 -6$/);
    expect(line(r.out, "  notes.md")).toMatch(/added \+1$/);
    expect(r.out).toContain("--- seed/main.ts");
    expect(r.out).toContain("+++ v4/main.ts");
    expect(r.out).toContain("-export async function play() {");
    expect(r.out).toContain("+export async function play( {");
    expect(r.out).toContain("+++ v4/notes.md");
    expect(r.out.some((l) => l.includes("v4/lib/step.ts"))).toBe(false);

    const at = await inspect(["program", "run-seeded", "--diff-seed", "--version", "2"]);
    expect(line(at.out, "diff")).toContain("v2, the loaded version, against the seed");
    expect(at.out).toContain("+export async function rest() {}");
    expect(at.out.length).toBeLessThan(PROGRAM_DIFF_LINES);
  });

  test("--diff-seed with no seed says so plainly", async () => {
    const r = await inspect(["program", "run-plain", "--diff-seed"]);
    expect(r.code).toBe(0);
    expect(line(r.out, "seed")).toBe("seed      none: the workspace started empty");
    expect(r.out.some((l) => l.startsWith("diff") || l.startsWith("---"))).toBe(false);
  });

  test("a seed the model edited before it loaded: v1 is not the seed, so the build's copy is read, or the view says it has none", async () => {
    const without = await inspect(["program", "run-early", "--diff-seed"]);
    expect(without.code).toBe(1);
    expect(seedLines(without.out)[1]).toMatch(
      /^ {10}not here: v1 hashes to [0-9a-f]{12}…, not the seed: the model saved before it first loaded; no build of it at runner\/src\/modules\/starter\/[0-9a-f]{12}$/,
    );
    const built = await inspect(["program", "run-early", "--diff-seed"], { env: { [SEED_MODULES_ENV]: MODULES } });
    expect(built.code).toBe(0);
    expect(seedLines(built.out)[1]).toBe(`          read from the build's copy, ${join(MODULES, SEED.id, SEED_HASH.slice(0, 12))}: its files hash to the seed`);
    expect(seedLines(built.out)[2]).toContain("v1 hashes to");
    expect(line(built.out, "  lib/step.ts")).toMatch(/\+1 -1$/);
    expect(built.out).toContain("+  await new Promise((r) => setTimeout(r, 500));");
    expect(line(built.out, "  main.ts")).toMatch(/same$/);
  });

  test("versions the record does not hold at all are timed by their directories", async () => {
    const r = await inspect(["program", "run-unrecorded"]);
    expect(r.code).toBe(0);
    expect(line(r.out, "written")).toEndWith("; the last 2 at the directory's time, not on the record (yet, on a live run)");
    expect(versionRows(r.out, 2)).toEqual([expect.stringMatching(/^ {2}v2 +\d\d-\d\d \d\d:\d\d:\d\d {2}not on the record +\d+ +~main\.ts \d+→\d+$/)]);
  });

  test("a record that does not line up with the versions: the directories' times stand in, and nothing is guessed about what made each", async () => {
    const r = await inspect(["program", "run-skewed"]);
    expect(r.code).toBe(0);
    expect(line(r.out, "written")).toBe(
      "written   at each version directory's time: the record's 1 save(s) and carried load(s) do not line up with 2 version(s), so what made each is not shown",
    );
    expect(versionRows(r.out, 1)[0]).toMatch(/^ {2}v1 +\d\d-\d\d \d\d:\d\d:\d\d +\d+ +main\.ts \d+$/);
  });

  test("a run with no workspace, and one not there", async () => {
    const r = await inspect(["program", "run-snippet"]);
    expect(r.code).toBe(1);
    expect(r.out).toEqual(["run-snippet has no program/: a snippet-loop run keeps no program"]);
    expect((await inspect(["program", "run-nope"])).out[0]).toContain("no run run-nope");
  });

  test("the token is struck from every line, the source and the --full source included", async () => {
    for (const argv of [["program", "run-plain"], ["program", "run-plain", "--version", "1"], ["program", "run-plain", "--version", "1", "--full"]]) {
      const all = (await inspect(argv)).out.join("\n");
      expect(all).not.toContain(TOKEN);
    }
    expect((await inspect(["program", "run-plain", "--version", "1"])).out).toContain(`// key ${REDACTED}`);
  });

  test("ClickHouse and the files give the same view", async () => {
    const without = (out: string[]): string[] => out.filter((l) => !l.startsWith("source"));
    for (const argv of [["program", "run-seeded"], ["program", "run-seeded", "--version", "1"], ["program", "run-seeded", "--diff-seed"], ["program", "run-plain"]]) {
      const files = await inspect(argv);
      const store = await inspect(argv, { store: STORE });
      expect({ argv, code: store.code }).toEqual({ argv, code: files.code });
      expect({ argv, lines: without(store.out) }).toEqual({ argv, lines: without(files.out) });
      expect(line(store.out, "source")).toContain("ClickHouse through");
    }
  });
});
