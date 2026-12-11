/**
 * A seeded run's evidence for a proposer's brief (`module-evidence.ts`), read
 * off a synthetic run directory: invented names, no game text.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readRunEvidence, unifiedDiff } from "../src/module-evidence";
import { seedHash } from "../src/seed";
import { tempDirs } from "./fixtures/temp-dirs";

const tempDir = tempDirs();

const SEED = {
  "main.ts": "// play() loops.\nimport { R } from \"./lib/r\";\nexport async function play() {\n  while (!signal.aborted) await sleep(R);\n}\n",
  "lib/r.ts": "export const R = 100;\n",
};

function write(root: string, files: Record<string, string>): void {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), c);
  }
}

function runDir(o: { seeded?: boolean; edited?: Record<string, string>; firstVersion?: Record<string, string> } = {}): string {
  const dir = join(tempDir("wrathbench-evidence-"), "run-e1");
  mkdirSync(dir, { recursive: true });
  const hash = seedHash(Object.entries(SEED).map(([path, content]) => ({ path, content })));
  writeFileSync(
    join(dir, "meta.json"),
    JSON.stringify({ config: { runId: "run-e1", ...(o.seeded !== false ? { seed: { id: "tester", hash, files: Object.keys(SEED).sort() } } : {}) }, termination: { reason: "clock", detail: "the episode's 30 minutes ran out\nmore" } }),
  );
  write(join(dir, "program", "deploys", "1"), o.firstVersion ?? SEED);
  write(join(dir, "program", "files"), { ...SEED, ...(o.edited ?? {}), "memory.json": "{}" });
  const t0 = 1_000_000;
  const rec = (ts: number, r: Record<string, unknown>) => JSON.stringify({ ts: t0 + ts, ...r });
  const lines = [
    rec(0, { t: "harness", kind: "start" }),
    rec(1_000, { t: "tool_call", name: "start_routine", args: { name: "play" } }),
    rec(2_000, { t: "tool_result", name: "start_routine", text: "started play on deploy 1\nplay running 0s" }),
    rec(5_000, { t: "program_error", kind: "error", signature: "play|TypeError|lib/r.ts:3", name: "play", error: "x is undefined", deploy: 1, at: t0 + 5_000 }),
    rec(6_000, { t: "program_error", kind: "refusal", signature: "play||moveTo|too_far", name: "play", deploy: 1, at: t0 + 6_000 }),
    rec(7_000, { t: "program_error", kind: "error", signature: "helper|Error|main.ts:9", name: "helper", deploy: 1, at: t0 + 7_000 }),
    rec(60_000, { t: "wake", block: "routines: play running\nlast death: killed by an invented beast, took 120 in the 10s before: 3 hits\nprogram console: 2 lines, last 2 shown, repeats folded\n  [play] first\n  [play] second", n: 1 }),
    rec(61_000, { t: "program_error", kind: "repeat", signature: "play|TypeError|lib/r.ts:3", count: 4, since: t0, at: t0 + 61_000 }),
    rec(90_000, { t: "routine", event: "ended", name: "play", state: "threw", deploy: 1, startedAt: t0 + 2_000, error: "x is undefined\n  at lib/r.ts:3", at: t0 + 90_000 }),
    rec(120_000, { t: "wake", block: "routines: none running\nlast death: killed by an invented beast, took 120 in the 10s before: 3 hits\nlast death: fell, took 300", n: 2 }),
  ];
  writeFileSync(join(dir, "trajectory.jsonl"), `${lines.join("\n")}\n`);
  return dir;
}

describe("a run's evidence", () => {
  test("ending, deaths, signatures, console, timeline and the diff from the seed", () => {
    const e = readRunEvidence(runDir({ edited: { "lib/r.ts": "export const R = 250;\n" } }), { scenario: "climb-a", subject: "subject-a", score: 0.125, routines: ["play"] });
    expect(e).toEqual({
      scenario: "climb-a",
      subject: "subject-a",
      runId: "run-e1",
      score: 0.125,
      termination: "clock: the episode's 30 minutes ran out",
      deaths: ["killed by an invented beast, took 120 in the 10s before: 3 hits", "fell, took 300"],
      // The helper's error is not a routine's of the module, and is left out.
      signatures: [
        { signature: "play|TypeError|lib/r.ts:3", count: 5 },
        { signature: "play||moveTo|too_far", count: 1 },
      ],
      console: ["[play] first", "[play] second"],
      starts: ["0:02 started play on deploy 1", "1:30 play threw: x is undefined"],
      seedDiff: "--- lib/r.ts\n+++ lib/r.ts\n@@ -1,1 +1,1 @@\n-export const R = 100;\n+export const R = 250;",
    });
  });

  test("a run that changed nothing, a run not seeded, and a first version that is not the seed's", () => {
    expect(readRunEvidence(runDir(), { scenario: "s", subject: "x", score: 0 }).seedDiff).toBeNull();
    expect(readRunEvidence(runDir({ seeded: false, edited: { "lib/r.ts": "x\n" } }), { scenario: "s", subject: "x", score: 0 }).seedDiff).toBeNull();
    const off = readRunEvidence(runDir({ firstVersion: { ...SEED, "lib/r.ts": "export const R = 1;\n" } }), { scenario: "s", subject: "x", score: 0 }).seedDiff!;
    expect(off).toStartWith("(the run's first version does not hash to the seed");
    expect(off).toContain("-export const R = 1;");
  });

  test("an empty directory gives nothing of each kind, never an error", () => {
    const dir = tempDir("wrathbench-evidence-empty-");
    expect(readRunEvidence(dir, { scenario: "s", subject: "x", score: 0 })).toMatchObject({ termination: "no verdict recorded", deaths: [], signatures: [], console: [], starts: [], seedDiff: null });
  });
});

describe("the line diff", () => {
  test("hunks with context, merged when close, new and deleted files", () => {
    const a = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].join("\n");
    const b = ["a", "B", "c", "d", "e", "f", "g", "h", "I", "j"].join("\n");
    expect(unifiedDiff("f.ts", a, b)).toBe(["--- f.ts", "+++ f.ts", "@@ -1,4 +1,4 @@", " a", "-b", "+B", " c", " d", "@@ -7,4 +7,4 @@", " g", " h", "-i", "+I", " j"].join("\n"));
    expect(unifiedDiff("n.ts", undefined, "x\n")).toBe("--- /dev/null\n+++ n.ts\n@@ -0,0 +1,1 @@\n+x");
    expect(unifiedDiff("d.ts", "x\n", undefined)).toBe("--- d.ts\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-x");
    expect(unifiedDiff("s.ts", "x\n", "x\n")).toBeNull();
  });
});
