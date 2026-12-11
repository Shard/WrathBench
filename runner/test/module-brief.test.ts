/**
 * The proposer's brief (`module-brief.ts`): the climb split only, every
 * held-out id, fixture, objective and number kept out however it arrives,
 * and the size cap held. Synthetic throughout.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { API_MD_PATH } from "@wrathbench/sdk";
import {
  BRIEF_FILES,
  BRIEF_MAX_TOKENS,
  briefDir,
  buildBrief,
  contractText,
  heldOutMarks,
  readProposerPrompt,
  WITHHELD,
  writeBrief,
  type BriefInput,
  type CellResult,
  type RunEvidence,
} from "../src/module-brief";
import { MODULE_CAPS, MODULE_RULES } from "../src/module-checks";
import { estimateTokens } from "../src/run-totals";
import { tempDirs } from "./fixtures/temp-dirs";

const tempDir = tempDirs();

/** Held-out marks, each distinctive enough that finding it anywhere means it leaked. */
const HELD = {
  id: "zephyr-quartz-ridge",
  fixture: "obsidian-lantern-cove",
  objective: "Carry the lantern to Vexmoor Hollow before the clock runs out.",
  /** Scores no climb cell carries. */
  numbers: ["0.4375", "0.8125", "0.0625"],
};

const SHARED_OBJECTIVE = "Gain as many levels as you can before the clock runs out.";

const SUITE: BriefInput["suite"] = {
  id: "tsuite",
  version: 1,
  scenarios: [
    { id: "climb-amber", split: "climb", objective: SHARED_OBJECTIVE },
    { id: "fetch-kettle", split: "climb", objective: "Bring the kettle to Pellow Farm.", fixture: "kettle-yard" },
    { id: HELD.id, split: "heldout", objective: HELD.objective, fixture: HELD.fixture },
    { id: "climb-held-twin", split: "heldout", objective: SHARED_OBJECTIVE },
  ],
};

const cells = (scenario: string, champion: number, control: number, alone: number): CellResult[] =>
  (["subject-a", "subject-b"] as const).flatMap((subject) => [
    { scenario, subject, arm: "champion" as const, mean: champion, n: 4, sd: 0.25 },
    { scenario, subject, arm: "control" as const, mean: control, n: 4, sd: 0.3 },
    { scenario, subject, arm: "alone" as const, mean: alone, n: 2, sd: 0.1 },
  ]);

const run = (scenario: string, runId: string, score: number, extra: Partial<RunEvidence> = {}): RunEvidence => ({
  scenario,
  subject: "subject-a",
  runId,
  score,
  termination: "clock",
  deaths: ["killed by an invented beast, 120 damage"],
  signatures: [{ signature: "play|TypeError|lib/fight.ts:12", count: 3 }],
  console: ["loop: nothing in view"],
  starts: ["0:30 play started", "5:10 play stopped"],
  seedDiff: "--- main.ts\n+++ main.ts\n@@ -1 +1 @@\n-const R = 60;\n+const R = 40;\n",
  ...extra,
});

function input(o: Partial<BriefInput> = {}): BriefInput {
  return {
    champion: {
      ref: "tester@0123456789ab",
      manifest: { id: "tester", hash: "0123456789ab".padEnd(64, "0"), routines: ["play"], entry: { routine: "play", args: {} } },
      files: [
        { path: "main.ts", content: "// play() loops.\nexport async function play() {}\n" },
        { path: "lib/walk.ts", content: "export const walk = 1;\n" },
      ],
    },
    suite: SUITE,
    results: [...cells("climb-amber", 0.6, 0.4, 0.3), ...cells("fetch-kettle", 0.55, 0.5, 0.2), ...cells(HELD.id, 0.4375, 0.8125, 0.0625), ...cells("climb-held-twin", 0.4375, 0.0625, 0.8125)],
    evidence: [
      run("climb-amber", "run-amber-1", 0.1),
      run("climb-amber", "run-amber-2", 0.2),
      run("climb-amber", "run-amber-3", 0.3),
      run("climb-amber", "run-amber-4", 0.9),
      // A climb run whose console happened to name the held-out places: redacted, not dropped.
      run("fetch-kettle", "run-kettle-1", 0.05, { console: [`walk: toward Vexmoor Hollow by ${HELD.fixture}`, `note ${HELD.id}`] }),
      run(HELD.id, "run-held-1", 0.0625, { console: ["held-out only line"] }),
      run("climb-held-twin", "run-twin-1", 0.0625),
    ],
    heldOutGate: "failed",
    reference: "# SDK reference\n\n`castSpell(spellId)`: cast.\n",
    prompt: "PLACEHOLDER INSTRUCTIONS (test).\n",
    ...o,
  };
}

const allText = (files: { path: string; content: string }[]): string => files.map((f) => `${f.path}\n${f.content}`).join("\n");

describe("what a brief holds", () => {
  test("the champion, the climb results, the worst climb runs, the contract, the reference and the instructions", () => {
    const b = buildBrief(input());
    const paths = b.files.map((f) => f.path);
    expect(paths).toEqual([
      BRIEF_FILES.prompt,
      BRIEF_FILES.readme,
      BRIEF_FILES.contract,
      "champion/module.json",
      "champion/files/lib/walk.ts",
      "champion/files/main.ts",
      BRIEF_FILES.results,
      BRIEF_FILES.reference,
      "evidence/climb-amber.md",
      "evidence/fetch-kettle.md",
    ]);
    const text = (p: string): string => b.files.find((f) => f.path === p)!.content;
    expect(text(BRIEF_FILES.prompt)).toBe("PLACEHOLDER INSTRUCTIONS (test).\n");
    expect(text("champion/files/main.ts")).toBe("// play() loops.\nexport async function play() {}\n");
    // The results: both subjects of both climbs, with n, sd and the lift over control.
    expect(text(BRIEF_FILES.results)).toContain("| climb-amber | subject-a | 0.600 (4, 0.250) | 0.400 (4, 0.300) | 0.300 (2, 0.100) | +0.200 |");
    expect(text(BRIEF_FILES.results)).toContain("| fetch-kettle | subject-b | 0.550 (4, 0.250) | 0.500 (4, 0.300) | 0.200 (2, 0.100) | +0.050 |");
    expect(text(BRIEF_FILES.results)).toContain("did not hold up on the held-out scenarios");
    // The three worst climb-amber runs, worst first; the best is left out.
    const amber = text("evidence/climb-amber.md");
    expect([...amber.matchAll(/run (run-amber-\d)/g)].map((m) => m[1])).toEqual(["run-amber-1", "run-amber-2", "run-amber-3"]);
    expect(amber).not.toContain("run-amber-4");
    expect(amber).toContain("- ×3 play|TypeError|lib/fight.ts:12");
    expect(amber).toContain("+const R = 40;");
    // The contract is the checks' own caps.
    expect(text(BRIEF_FILES.contract)).toBe(contractText());
    expect(contractText()).toContain(`${MODULE_CAPS.totalChars} in all`);
    expect(contractText()).toContain(MODULE_RULES.join(", "));
    expect(b.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(b.step).toBe(0);
  });

  test("no held-out id, fixture, objective or number appears anywhere, however it arrived", () => {
    const b = buildBrief(input());
    const text = allText(b.files);
    for (const mark of [HELD.id, HELD.fixture, HELD.objective, "Vexmoor", "climb-held-twin", "run-held-1", "run-twin-1", "held-out only line", ...HELD.numbers]) {
      expect(text.toLowerCase()).not.toContain(mark.toLowerCase());
    }
    // The climb run's console that named them is kept, the names withheld.
    expect(b.files.find((f) => f.path === "evidence/fetch-kettle.md")!.content).toContain(`walk: toward ${WITHHELD} ${WITHHELD} by ${WITHHELD}\nnote ${WITHHELD}`);
    expect(b.redactions).toBe(4);
    // An objective a climb shares is no mark: the climb's own objective stays.
    expect(heldOutMarks(SUITE.scenarios)).not.toContain(SHARED_OBJECTIVE);
    expect(text).toContain(SHARED_OBJECTIVE);
  });

  test("a held-out word in the champion's own text is withheld too", () => {
    const b = buildBrief(input({ champion: { ...input().champion, files: [{ path: "main.ts", content: `// tried ${HELD.fixture} once\nexport async function play() {}\n` }] } }));
    expect(allText(b.files)).not.toContain(HELD.fixture);
  });
});

describe("the size cap", () => {
  const big = (): BriefInput => {
    const long = Array.from({ length: 400 }, (_, k) => `+line ${k} ${"x".repeat(60)}`).join("\n");
    const lines = Array.from({ length: 200 }, (_, k) => `console line ${k} ${"y".repeat(40)}`);
    const evidence = ["climb-amber", "fetch-kettle"].flatMap((s) => Array.from({ length: 5 }, (_, k) => run(s, `run-${s}-${k}`, k / 10, { seedDiff: long, console: lines })));
    return input({ evidence });
  };

  test("the default cap holds, and the excerpts shrink to fit a smaller one", () => {
    const full = buildBrief(big());
    expect(full.tokens).toBeLessThanOrEqual(BRIEF_MAX_TOKENS);
    expect(full.step).toBe(0);
    const cap = Math.floor(full.tokens / 2);
    const small = buildBrief({ ...big(), maxTokens: cap });
    expect(small.step).toBeGreaterThan(0);
    expect(small.tokens).toBeLessThanOrEqual(cap);
    expect(estimateTokens(small.files.reduce((n, f) => n + f.path.length + f.content.length, 0))).toBe(small.tokens);
  });

  test("with the pinned SDK's own reference, a brief of long runs still fits the default cap", () => {
    const b = buildBrief({ ...big(), reference: readFileSync(API_MD_PATH, "utf8") });
    expect(b.tokens).toBeLessThanOrEqual(BRIEF_MAX_TOKENS);
  });

  test("a brief that cannot fit at the least detail is refused", () => {
    expect(() => buildBrief({ ...big(), maxTokens: 50 })).toThrow("does not fit 50 tokens");
  });
});

describe("where a brief lives and what it is given", () => {
  test("written once into its own directory", () => {
    const data = tempDir("wrathbench-brief-");
    const dir = briefDir(data, 3);
    expect(dir).toBe(join(data, "module-ladder", "briefs", "3"));
    const b = buildBrief(input());
    writeBrief(dir, b);
    expect(readFileSync(join(dir, "champion", "files", "lib", "walk.ts"), "utf8")).toBe("export const walk = 1;\n");
    expect(existsSync(join(dir, BRIEF_FILES.reference))).toBe(true);
    expect(() => writeBrief(dir, b)).toThrow("written once");
  });

  test("the instructions are read from the build's private place; absent is a plain answer", () => {
    const dir = tempDir("wrathbench-brief-prompt-");
    const missing = readProposerPrompt(join(dir, "PROMPT.md"));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toContain("private build input");
    writeFileSync(join(dir, "PROMPT.md"), "test instructions\n");
    expect(readProposerPrompt(join(dir, "PROMPT.md"))).toEqual({ ok: true, text: "test instructions\n" });
  });
});
