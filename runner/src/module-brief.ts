/**
 * The brief a module proposer reads: what it is given to improve the current
 * champion module, and nothing it must not see.
 *
 * A proposer is a strong model asked for a variant of the champion that a
 * weak model does better with. It is shown the champion, how the champion
 * did on the suite's climb scenarios against the unseeded control and the
 * module alone, excerpts of the champion's worst climb runs, the SDK
 * reference and the module contract the checks hold it to
 * (`module-checks.ts`). It is never shown a held-out scenario: not its id,
 * its fixture, its objective nor any number of its, only whether the last
 * candidate held up there. That is what keeps the held-out split a test of
 * generality rather than one more thing to fit. `buildBrief` takes the whole
 * suite and every result and does the filtering itself, then redacts any
 * held-out word that reached the text another way (a console line, a
 * comment), so no caller's care is what keeps it out.
 *
 * The brief is a directory of files (`BRIEF_FILES`), held to a size cap in
 * estimated tokens: when it is over, the run excerpts shrink step by step
 * (fewer runs a scenario, shorter diffs and console tails) until it fits.
 * Its hash, over its files, is what a proposed module's manifest cites.
 *
 * The proposer's instructions are private operator content, laid into the
 * operator's runner image at `PROPOSER_PROMPT_PATH` (gitignored, as the
 * seeds are): the brief carries them as an input, and this repository holds
 * no copy of their text.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { distinctiveWords, MODULE_CAPS, MODULE_CHECKS_VERSION, MODULE_RULES } from "./module-checks";
import { estimateTokens } from "./run-totals";
import { seedHash } from "./seed";

/** Where the operator's build lays the proposer's instructions: private, never committed. */
export const PROPOSER_PROMPT_PATH = join(import.meta.dir, "module-proposer", "PROMPT.md");

/** The brief's size cap, in estimated tokens (`estimateTokens`). */
export const BRIEF_MAX_TOKENS = 60_000;

/** A brief's directory under the runner's data directory: `<data>/module-ladder/briefs/<n>/`. */
export function briefDir(dataDir: string, n: number): string {
  return join(dataDir, "module-ladder", "briefs", String(n));
}

/** The text a brief puts in place of a held-out word that reached an excerpt. */
export const WITHHELD = "[withheld]";

/**
 * A suite scenario as the brief reads it. A minimal local shape until the
 * suite file's own schema is shared; `split` says whether a proposer may see
 * it (`climb`) or never (`heldout`).
 */
export interface BriefScenario {
  id: string;
  split: "climb" | "heldout";
  objective?: string | undefined;
  fixture?: string | undefined;
}

/** Which arm a cell's runs were: the champion seeded, the unseeded control, or the champion with no model. */
export type BriefArm = "champion" | "control" | "alone";

/** One cell of the suite's results: a scenario, a subject model and an arm, as the derivation scores them. */
export interface CellResult {
  scenario: string;
  subject: string;
  arm: BriefArm;
  /** The mean per-run score, in [0, 1]. */
  mean: number;
  n: number;
  /** The per-run scores' standard deviation, or null under two runs. */
  sd: number | null;
}

/** What one of the champion's runs says about where the module failed its model: excerpts, already read off the run. */
export interface RunEvidence {
  scenario: string;
  subject: string;
  runId: string;
  score: number;
  /** How the run ended. */
  termination: string;
  /** One line per death: what killed it and how hard. */
  deaths: string[];
  /** The seeded routines' error and refusal signatures, with how often each came. */
  signatures: { signature: string; count: number }[];
  /** The routines' last console lines. */
  console: string[];
  /** When which routine started and ended. */
  starts: string[];
  /** The diff the model made to the seeded files, unified; null when it changed nothing. */
  seedDiff: string | null;
}

export interface BriefInput {
  /** The champion: its ref (`<id>@<hash12>`), its manifest and its files. */
  champion: { ref: string; manifest: Record<string, unknown>; files: { path: string; content: string }[] };
  /** The suite: its name and version, and every scenario in it, both splits. */
  suite: { id: string; version: number | string; scenarios: BriefScenario[] };
  /** Every cell's result, both splits: the brief keeps the climb split's. */
  results: CellResult[];
  /** Excerpts of the champion's runs, both splits: the brief keeps the worst climb runs'. */
  evidence: RunEvidence[];
  /** Whether the last candidate held up on the held-out split: the one thing of it a proposer is told. */
  heldOutGate?: "passed" | "failed" | null;
  /** The SDK reference a model reads (`API.md`). */
  reference: string;
  /** The proposer's instructions (`readProposerPrompt`). */
  prompt: string;
  /** The cap, in estimated tokens. Default `BRIEF_MAX_TOKENS`. */
  maxTokens?: number;
}

export interface Brief {
  files: { path: string; content: string }[];
  /** sha256 over the files: what a proposed module's provenance cites. */
  hash: string;
  /** The brief's size in estimated tokens. */
  tokens: number;
  /** How much the run excerpts were cut to fit: the detail step taken (0 is all of it). */
  step: number;
  /** How many held-out words were redacted from the text. */
  redactions: number;
}

/** The brief's files, by role. */
export const BRIEF_FILES = {
  prompt: "PROMPT.md",
  readme: "README.md",
  contract: "CONTRACT.md",
  results: "RESULTS.md",
  reference: "API.md",
  champion: "champion",
  evidence: "evidence",
} as const;

/** Each step trades run detail for size: runs a scenario, diff lines, console lines, signatures. */
const DETAIL_STEPS = [
  { runs: 3, diffLines: 160, console: 20, signatures: 12, starts: 20, deaths: 10 },
  { runs: 2, diffLines: 100, console: 12, signatures: 8, starts: 12, deaths: 6 },
  { runs: 2, diffLines: 50, console: 8, signatures: 6, starts: 8, deaths: 4 },
  { runs: 1, diffLines: 30, console: 5, signatures: 4, starts: 5, deaths: 3 },
  { runs: 1, diffLines: 0, console: 3, signatures: 3, starts: 3, deaths: 2 },
] as const;
type Detail = (typeof DETAIL_STEPS)[number];

/** The proposer's instructions, from where the operator's build lays them; absent is an answer, not a throw. */
export function readProposerPrompt(path: string = PROPOSER_PROMPT_PATH): { ok: true; text: string } | { ok: false; reason: string } {
  if (!existsSync(path)) return { ok: false, reason: `the proposer's instructions are a private build input, laid into the operator's runner image at ${path}; this build has none, so it cannot brief a proposer` };
  const text = readFileSync(path, "utf8");
  return text.trim() === "" ? { ok: false, reason: `${path} is empty` } : { ok: true, text };
}

const fmt = (x: number | null): string => (x === null || !Number.isFinite(x) ? "-" : x.toFixed(3));

/** The contract a module is held to, from the checks' own caps: what the proposer must stay within. */
export function contractText(): string {
  return [
    "# The module contract",
    "",
    `A module is TypeScript for a run's workspace: \`main.ts\` and at most ${MODULE_CAPS.files - 1} more files it imports by relative path. A weak model starts its routines, reads them and may change them; nothing starts by itself.`,
    "",
    "## Size",
    "",
    `- At most ${MODULE_CAPS.files} files, ${MODULE_CAPS.fileChars} characters a file and ${MODULE_CAPS.totalChars} in all; the target is ${MODULE_CAPS.targetChars} or fewer.`,
    `- \`main.ts\` opens with a comment of at most ${MODULE_CAPS.usageChars} characters saying what each routine does and takes.`,
    "",
    "## Entry",
    "",
    "- `main.ts` exports exactly the manifest's routines, each an async function, and nothing else.",
    "- The manifest's `entry` names one of them and its argument: what the module runs by itself, with no model.",
    "- With no game behind it, the entry routine must start and keep running (or return) without throwing.",
    "",
    "## Generality",
    "",
    "- Imports: only the module's own files. The SDK (`sdk`, `state`, `sleep`, `signal`, `memory`) is ambient.",
    "- Never `eval`, `Function`, a dynamic `import()`, `process`, `Bun`, `fetch`, `require`, or a write to `globalThis`.",
    `- At most ${MODULE_CAPS.idLiterals} integer literals where an id goes (a spell, quest, item, map, zone, area or entry id).`,
    "- No coordinates: no object literal with numeric x and y, no array of three or more float literals.",
    "- No branch on where the character is: no map, zone or area compared with a literal.",
    `- No creature, NPC, quest or zone name; at most ${MODULE_CAPS.nameBudget} other literals that are a title in the reference, spell names and the SDK's own words aside.`,
    "- No literal carrying a scenario's id, its fixture or a word of its objective, and no character name.",
    "",
    `The checks (version ${MODULE_CHECKS_VERSION}) run these rules, in order: ${MODULE_RULES.join(", ")}. Each failure says what it found and where.`,
    "",
  ].join("\n");
}

/**
 * A held-out scenario's words: what must not appear anywhere in a brief. Its
 * id, its fixture, its objective whole and the objective's proper nouns;
 * less any a climb scenario shares, which tell nothing (two climbs in
 * different zones share one objective).
 */
export function heldOutMarks(scenarios: readonly BriefScenario[]): string[] {
  const out = new Set<string>();
  for (const s of scenarios) {
    if (s.split !== "heldout") continue;
    out.add(s.id);
    if (s.fixture !== undefined && s.fixture !== "") out.add(s.fixture);
    if (s.objective !== undefined && s.objective.trim() !== "") {
      out.add(s.objective.trim());
      for (const w of distinctiveWords(s.objective)) out.add(w);
    }
  }
  const shown = scenarios
    .filter((s) => s.split === "climb")
    .map((s) => [s.id, s.fixture ?? "", s.objective ?? ""].join("\n").toLowerCase())
    .join("\n");
  return [...out].filter((m) => !wordIn(shown, m)).sort((a, b) => b.length - a.length);
}

/** A mark as a whole word or phrase: never the inside of a longer word. */
const markRe = (m: string, flags: string): RegExp => new RegExp(`(?<![\\p{L}\\p{N}_-])${m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_-])`, flags);
const wordIn = (text: string, m: string): boolean => markRe(m, "iu").test(text);

/** `text` with every mark replaced, case-insensitively; and how many were. */
function redact(text: string, marks: readonly string[]): { text: string; count: number } {
  let count = 0;
  let out = text;
  for (const m of marks) {
    const re = markRe(m, "giu");
    out = out.replace(re, () => {
      count++;
      return WITHHELD;
    });
  }
  return { text: out, count };
}

function resultsText(input: BriefInput, climb: readonly BriefScenario[]): string {
  const ids = new Set(climb.map((s) => s.id));
  const rows = input.results.filter((r) => ids.has(r.scenario));
  const subjects = [...new Set(rows.map((r) => r.subject))].sort();
  const lines = [
    "# Climb results",
    "",
    `The champion ${input.champion.ref} on the climb scenarios: the mean per-run score (0 to 1; a pass scores at least 0.5) for each subject, seeded with the champion, unseeded (control), and the champion run with no model (alone). Δ is champion minus control.`,
    "",
    "| scenario | subject | champion (n, sd) | control (n, sd) | alone (n, sd) | Δ |",
    "|---|---|---|---|---|---|",
  ];
  const cell = (r: CellResult | undefined): string => (r === undefined ? "-" : `${fmt(r.mean)} (${r.n}, ${fmt(r.sd)})`);
  for (const s of climb) {
    for (const subject of subjects) {
      const of = (arm: BriefArm): CellResult | undefined => rows.find((r) => r.scenario === s.id && r.subject === subject && r.arm === arm);
      const champ = of("champion");
      const control = of("control");
      const alone = of("alone");
      if (champ === undefined && control === undefined && alone === undefined) continue;
      const delta = champ !== undefined && control !== undefined ? champ.mean - control.mean : null;
      lines.push(`| ${s.id} | ${subject} | ${cell(champ)} | ${cell(control)} | ${cell(alone)} | ${delta === null ? "-" : `${delta >= 0 ? "+" : ""}${fmt(delta)}`} |`);
    }
  }
  if (input.heldOutGate !== undefined && input.heldOutGate !== null) {
    lines.push("", `The last candidate ${input.heldOutGate === "passed" ? "held up" : "did not hold up"} on the held-out scenarios. Nothing else of them is shown.`);
  }
  lines.push("");
  return lines.join("\n");
}

const tail = <T>(xs: readonly T[], n: number): T[] => (n <= 0 ? [] : xs.slice(Math.max(0, xs.length - n)));

function diffText(diff: string | null, lines: number): string[] {
  if (diff === null || diff.trim() === "") return ["The model left the seeded files as they were."];
  const all = diff.replace(/\n$/, "").split("\n");
  if (lines <= 0) return [`The model changed the seeded files (${all.length} diff lines, left out for size).`];
  const shown = all.slice(0, lines);
  return ["```diff", ...shown, "```", ...(all.length > lines ? [`(${all.length - lines} more diff lines)`] : [])];
}

function evidenceText(s: BriefScenario, runs: readonly RunEvidence[], d: Detail): string {
  const lines = [`# ${s.id}`, ""];
  if (s.objective !== undefined && s.objective.trim() !== "") lines.push(`Objective: ${s.objective.trim()}`, "");
  if (runs.length === 0) lines.push("No champion runs to show.", "");
  for (const r of runs) {
    lines.push(`## ${r.subject}, run ${r.runId}: score ${fmt(r.score)}`, "", `Ended: ${r.termination}`, "");
    if (r.deaths.length > 0) lines.push("Deaths:", ...tail(r.deaths, d.deaths).map((x) => `- ${x}`), ...(r.deaths.length > d.deaths ? [`- (${r.deaths.length - d.deaths} earlier)`] : []), "");
    const sigs = [...r.signatures].sort((a, b) => b.count - a.count || (a.signature < b.signature ? -1 : 1));
    if (sigs.length > 0) lines.push("Errors and refusals in the seeded routines:", ...sigs.slice(0, d.signatures).map((x) => `- ×${x.count} ${x.signature}`), ...(sigs.length > d.signatures ? [`- (${sigs.length - d.signatures} more)`] : []), "");
    if (r.starts.length > 0) lines.push("Routine starts:", ...tail(r.starts, d.starts).map((x) => `- ${x}`), "");
    if (r.console.length > 0) lines.push("Last console lines:", "```", ...tail(r.console, d.console), "```", "");
    lines.push("The model's changes to the seeded files:", "", ...diffText(r.seedDiff, d.diffLines), "");
  }
  return lines.join("\n");
}

function readmeText(input: BriefInput, climb: readonly BriefScenario[], evidence: readonly string[]): string {
  return [
    "# Module brief",
    "",
    `Champion: ${input.champion.ref}. Suite: ${input.suite.id}@${input.suite.version}.`,
    "",
    "Files:",
    `- ${BRIEF_FILES.prompt}: what is asked.`,
    `- ${BRIEF_FILES.contract}: what a module must be; the checks hold it to this.`,
    `- ${BRIEF_FILES.champion}/: the champion's manifest and files.`,
    `- ${BRIEF_FILES.results}: how the champion did on the climb scenarios.`,
    `- ${BRIEF_FILES.evidence}/: excerpts of the champion's worst run on each climb scenario.`,
    `- ${BRIEF_FILES.reference}: the SDK reference the weak model reads.`,
    "",
    `Climb scenarios (${climb.length}): ${climb.map((s) => s.id).join(", ")}.`,
    `Evidence files: ${evidence.length > 0 ? evidence.join(", ") : "none"}.`,
    "",
  ].join("\n");
}

/** The brief at one level of run detail, before redaction. */
function assemble(input: BriefInput, climb: readonly BriefScenario[], d: Detail): { path: string; content: string }[] {
  const ids = new Set(climb.map((s) => s.id));
  const files: { path: string; content: string }[] = [];
  const evidencePaths: string[] = [];
  for (const s of climb) {
    const worst = input.evidence
      .filter((r) => r.scenario === s.id && ids.has(r.scenario))
      .sort((a, b) => a.score - b.score || (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0))
      .slice(0, d.runs);
    const path = `${BRIEF_FILES.evidence}/${s.id}.md`;
    evidencePaths.push(path);
    files.push({ path, content: evidenceText(s, worst, d) });
  }
  files.unshift(
    { path: BRIEF_FILES.prompt, content: input.prompt },
    { path: BRIEF_FILES.readme, content: readmeText(input, climb, evidencePaths) },
    { path: BRIEF_FILES.contract, content: contractText() },
    { path: `${BRIEF_FILES.champion}/module.json`, content: `${JSON.stringify(input.champion.manifest, null, 2)}\n` },
    ...[...input.champion.files].sort((a, b) => (a.path < b.path ? -1 : 1)).map((f) => ({ path: `${BRIEF_FILES.champion}/files/${f.path}`, content: f.content })),
    { path: BRIEF_FILES.results, content: resultsText(input, climb) },
    { path: BRIEF_FILES.reference, content: input.reference },
  );
  return files;
}

/**
 * Build the brief: the climb split only, the worst runs' excerpts at the most
 * detail that fits the cap, every held-out word redacted. Throws when even
 * the least detail does not fit: the champion, the reference and the
 * instructions alone are over the cap.
 */
export function buildBrief(input: BriefInput): Brief {
  const max = input.maxTokens ?? BRIEF_MAX_TOKENS;
  const climb = input.suite.scenarios.filter((s) => s.split === "climb");
  const marks = heldOutMarks(input.suite.scenarios);
  for (let step = 0; step < DETAIL_STEPS.length; step++) {
    let redactions = 0;
    const files = assemble(input, climb, DETAIL_STEPS[step]!).map((f) => {
      // The instructions are the operator's own, and named for no scenario.
      if (f.path === BRIEF_FILES.prompt) return f;
      const r = redact(f.content, marks);
      redactions += r.count;
      return { path: f.path, content: r.text };
    });
    const tokens = estimateTokens(files.reduce((n, f) => n + f.path.length + f.content.length, 0));
    if (tokens <= max) return { files, hash: seedHash(files), tokens, step, redactions };
  }
  throw new Error(`the brief does not fit ${max} tokens even with the least run detail: the champion, the SDK reference and the instructions alone are too large`);
}

/** Write a brief into its own new directory; a brief is written once and never changed. */
export function writeBrief(dir: string, brief: Brief): void {
  if (existsSync(dir)) throw new Error(`${dir} already exists: a brief is written once`);
  for (const f of brief.files) {
    const p = join(dir, ...f.path.split("/"));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, f.content);
  }
}
