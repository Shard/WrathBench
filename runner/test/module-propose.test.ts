/**
 * The module proposer (`module-propose.ts`) end to end against the scripted
 * fake CLI (`fixtures/fake-claude.ts`), which really connects to the
 * proposer's MCP tools over the bridge: a proposal written through the
 * tools, checked, sent back once with its report, then published and
 * assigned on the fleet's side. Synthetic throughout: invented names, a
 * placeholder prompt.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildBrief, writeBrief, type BriefInput } from "../src/module-brief";
import { titleIndexOf, type ScenarioWords } from "../src/module-checks";
import {
  claudeProposerSession,
  collectProposal,
  PROPOSAL_DIR,
  PROPOSER_TOOLS,
  propose,
  proposerToolHost,
  RESULT_FILE,
  TRANSCRIPT_FILE,
  type ModuleRegistry,
  type ProposedModule,
  type SuiteModuleEntry,
} from "../src/module-propose";
import { seedHash } from "../src/seed";
import { tempDirs } from "./fixtures/temp-dirs";

const tempDir = tempDirs();
const FAKE = join(import.meta.dir, "fixtures", "fake-claude.ts");

const SCENARIOS: ScenarioWords[] = [
  { id: "climb-amber", split: "climb", objective: "Gain as many levels as you can." },
  { id: "hidden-quartz", split: "heldout", fixture: "lantern-cove", objective: "Carry the lantern to Vexmoor." },
];
const TITLES = titleIndexOf([["Grumblethorn", "npc"]]);

const MAIN = `// A proposed module. Routines:
//   play()  forever: wait and look round.
export async function play() {
  while (!signal.aborted) await sleep(100, { wake: false });
}
`;
const MANIFEST = JSON.stringify({ routines: ["play"], entry: { routine: "play", args: {} } });

/** The calls one fake turn makes to write a proposal: its main.ts, its manifest and its rationale, then a check. */
function writes(main: string, rationale = "Waits; a test proposal."): { name: string; arguments: Record<string, unknown> }[] {
  return [
    { name: "list_files", arguments: {} },
    { name: "read_file", arguments: { path: "brief/README.md" } },
    { name: "write_file", arguments: { path: `${PROPOSAL_DIR}/files/main.ts`, content: main } },
    { name: "write_file", arguments: { path: `${PROPOSAL_DIR}/module.json`, content: MANIFEST } },
    { name: "write_file", arguments: { path: `${PROPOSAL_DIR}/RATIONALE.md`, content: rationale } },
    { name: "check", arguments: {} },
  ];
}

function brief(): string {
  const champion = { "main.ts": "// champion: play() waits.\nexport async function play() {}\n" };
  const files = Object.entries(champion).map(([path, content]) => ({ path, content }));
  const input: BriefInput = {
    champion: { ref: `champ@${seedHash(files).slice(0, 12)}`, manifest: { id: "champ", hash: seedHash(files), routines: ["play"], entry: { routine: "play", args: {} } }, files },
    suite: { ref: "tsuite@1", scenarios: SCENARIOS },
    results: [],
    evidence: [],
    reference: "# SDK reference (test)\n",
    prompt: "PLACEHOLDER INSTRUCTIONS (test).\n",
  };
  const dir = join(tempDir("wrathbench-propose-brief-"), "brief");
  writeBrief(dir, buildBrief(input));
  return dir;
}

function fakeBin(): string {
  const path = join(tempDir("wrathbench-propose-bin-"), "claude");
  writeFileSync(path, `#!/bin/sh\nexec ${process.execPath} ${FAKE} "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

async function run(turns: { name: string; arguments: Record<string, unknown> }[][]) {
  const briefDir = brief();
  const outDir = join(tempDir("wrathbench-propose-out-"), "p1");
  const recordPath = join(tempDir("wrathbench-propose-rec-"), "record.json");
  const result = await propose({
    briefDir,
    outDir,
    author: "proposer-entry",
    proposerRun: "proposal-1",
    scenarios: SCENARIOS,
    titles: TITLES,
    check: { tickMs: 200 },
    now: () => new Date("2026-12-11T00:00:00Z"),
    session: (host, onLine) =>
      claudeProposerSession({
        host,
        onLine,
        prompt: "PLACEHOLDER INSTRUCTIONS (test).",
        model: "fake-model",
        effort: "high",
        claudeBin: fakeBin(),
        env: { PATH: process.env["PATH"], CLAUDE_CODE_OAUTH_TOKEN: "oauth-test", ANTHROPIC_API_KEY: "never" },
        extraEnv: { WB_FAKE_CALLS: JSON.stringify(turns), WB_FAKE_RECORD: recordPath },
      }),
  });
  const record = JSON.parse(readFileSync(recordPath, "utf8")) as { userMessages: string[]; toolsFlag: string | null; allowedTools: string[]; mcpTools: string[]; systemPrompt: string; env: Record<string, unknown>; toolResults: { content?: { text?: string }[]; isError?: boolean }[] };
  return { result, record, outDir, briefDir };
}

/** An in-memory store: write-once modules, and the suite rows' entries. */
function memoryRegistry(): ModuleRegistry & { modules: Map<string, ProposedModule>; rows: Map<string, SuiteModuleEntry[]> } {
  const modules = new Map<string, ProposedModule>();
  const rows = new Map<string, SuiteModuleEntry[]>();
  return {
    modules,
    rows,
    nextOrdinal: async (id) => [...modules.values()].filter((m) => m.manifest.id === id).length + 2,
    publish: async (m) => {
      const ref = `${m.manifest.id}@${m.manifest.hash.slice(0, 12)}`;
      const had = modules.get(ref);
      if (had !== undefined && had.manifest.hash !== m.manifest.hash) return { ok: false, reason: "another module holds that ref" };
      modules.set(ref, m);
      return { ok: true };
    },
    assign: async (suite, entry) => {
      rows.set(suite, [...(rows.get(suite) ?? []), entry]);
      return { ok: true };
    },
  };
}

describe("a proposal", () => {
  test("refused once with its report, fixed, then checked, published and assigned", async () => {
    // Turn 1 forgets the usage comment; turn 2 adds it back.
    const { result, record, outDir } = await run([writes(MAIN.replace(/^(\/\/.*\n)+/, "")), [{ name: "write_file", arguments: { path: `${PROPOSAL_DIR}/files/main.ts`, content: MAIN } }]]);
    // What the CLI was: no built-in tool, only the proposer's six, the prompt as given, the subscription token and no API key.
    expect(record.toolsFlag).toBe("");
    expect(record.allowedTools).toEqual(PROPOSER_TOOLS.map((t) => `mcp__wrathbench__${t}`));
    expect(record.mcpTools).toEqual([...PROPOSER_TOOLS]);
    expect(record.systemPrompt).toBe("PLACEHOLDER INSTRUCTIONS (test).");
    expect(record.env["hasOauthToken"]).toBe(true);
    expect(record.env["hasAnthropicApiKey"]).toBe(false);
    // Its own check ran on the climb split only and said what failed; the retry carried the report.
    const checkText = record.toolResults[5]?.content?.[0]?.text ?? "";
    expect(checkText).toContain("FAIL usage");
    expect(record.userMessages).toHaveLength(2);
    expect(record.userMessages[0]).toContain("brief/PROMPT.md");
    expect(record.userMessages[1]).toContain("FAIL usage");
    expect(record.userMessages[1]).toContain("one retry");
    expect(result.status).toBe("proposed");
    if (result.status !== "proposed") return;
    const m = result.manifest;
    expect(m.id).toBe("champ");
    expect(m.hash).toBe(seedHash(result.files));
    expect(m.parent).toMatch(/^[0-9a-f]{64}$/);
    expect(m.provenance).toMatchObject({ kind: "proposed", author: "proposer-entry", proposerRun: "proposal-1", rationale: "Waits; a test proposal.", createdAt: "2026-12-11T00:00:00.000Z" });
    expect(m.provenance.brief).toMatch(/^[0-9a-f]{64}$/);
    expect(m.checks.passed).toBe(true);
    expect(JSON.parse(readFileSync(join(outDir, RESULT_FILE), "utf8")).status).toBe("proposed");
    // What it spent, and its transcript: every message, CLI line and tool call, beside the proposal.
    expect(result.usage).toEqual({ turns: 2, costUsd: 0 });
    const transcript = readFileSync(join(outDir, TRANSCRIPT_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { t: string; name?: string });
    expect(transcript.filter((r) => r.t === "message")).toHaveLength(2);
    expect(transcript.filter((r) => r.t === "turn_end")).toHaveLength(2);
    expect(transcript.filter((r) => r.t === "tool_call").map((r) => r.name)).toEqual(["list_files", "read_file", "write_file", "write_file", "write_file", "check", "write_file"]);
    expect(transcript.some((r) => r.t === "cli")).toBe(true);
    // The CLI's tools list nothing of it.
    expect(record.toolResults[0]?.content?.[0]?.text ?? "").not.toContain("transcript");

    // The fleet's side: checked again, its report written into the manifest, published, assigned as screening.
    const registry = memoryRegistry();
    const collected = await collectProposal({ outDir, suite: "tsuite", registry, scenarios: SCENARIOS, titles: TITLES, check: { tickMs: 200 } });
    expect(collected.status).toBe("screening");
    const ref = `champ@${m.hash.slice(0, 12)}`;
    const published = registry.modules.get(ref)!;
    expect(published.manifest.ordinal).toBe(2);
    expect(published.manifest.checks.passed).toBe(true);
    expect(published.manifest.checks.report.rules.map((r) => r.rule)).toContain("load");
    expect(published.files).toEqual(result.files);
    expect(registry.rows.get("tsuite")).toEqual([{ ref, status: "screening", reason: expect.stringContaining("screening on the climb split") }]);

    // The fleet's way: the static rules here, the load from the pod's own report; the fleet never runs the module.
    const fleet = memoryRegistry();
    const podLoad = await collectProposal({ outDir, suite: "tsuite", registry: fleet, scenarios: SCENARIOS, titles: TITLES, load: "pod" });
    expect(podLoad.status).toBe("screening");
    expect(fleet.modules.get(ref)!.manifest.checks.report.rules.find((r) => r.rule === "load")?.ok).toBe(true);
    // A pod report with no load is refused, and nothing is published.
    const verdict = JSON.parse(readFileSync(join(outDir, RESULT_FILE), "utf8")) as { manifest: { checks: { report: { rules: { rule: string }[] } } } };
    verdict.manifest.checks.report.rules = verdict.manifest.checks.report.rules.filter((r) => r.rule !== "load");
    const noLoadDir = join(tempDir("wrathbench-propose-noload-"), "p");
    mkdirSync(noLoadDir, { recursive: true });
    writeFileSync(join(noLoadDir, RESULT_FILE), JSON.stringify(verdict));
    const bare = memoryRegistry();
    expect(await collectProposal({ outDir: noLoadDir, suite: "tsuite", registry: bare, scenarios: SCENARIOS, titles: TITLES, load: "pod" })).toMatchObject({ status: "check-failed", reason: expect.stringContaining("load") });
    expect(bare.modules.size).toBe(0);
    // A module the suite row already lists (here, as its champion): nothing recorded, no status touched.
    const listed = memoryRegistry();
    expect(await collectProposal({ outDir, suite: "tsuite", registry: listed, scenarios: SCENARIOS, titles: TITLES, load: "pod", listed: (r) => (r === ref ? "the champion" : undefined) })).toMatchObject({
      status: "failed",
      reason: `${ref} is already the champion on tsuite: the same files, nothing recorded`,
    });
    expect([listed.modules.size, listed.rows.size]).toEqual([0, 0]);
  }, 60_000);

  test("a held-out scenario's word ends it at once: no report and no retry", async () => {
    const leaky = MAIN.replace("export async function play() {", 'const SPOT = "lantern-cove";\nexport async function play() {\n  void SPOT;');
    const { result, record, outDir } = await run([writes(leaky), writes(MAIN)]);
    // The CLI's own check, on the climb split, saw nothing wrong.
    expect(record.toolResults[5]?.content?.[0]?.text ?? "").toStartWith("checks v1: passed");
    expect(record.userMessages).toHaveLength(1);
    expect(result).toMatchObject({ status: "check-failed", withheld: true });
    const registry = memoryRegistry();
    const collected = await collectProposal({ outDir, suite: "tsuite", registry, scenarios: SCENARIOS, titles: TITLES });
    expect(collected.status).toBe("check-failed");
    expect(registry.modules.size).toBe(0);
    expect(registry.rows.get("tsuite")?.[0]?.status).toBe("check-failed");
  }, 60_000);

  test("refused twice ends it as check-failed, nothing published", async () => {
    const bad = MAIN.replace(/^(\/\/.*\n)+/, "");
    const { result, record, outDir } = await run([writes(bad), []]);
    expect(record.userMessages).toHaveLength(2);
    expect(result.status).toBe("check-failed");
    if (result.status === "check-failed") expect(result.reason).toContain("refused twice: usage");
    const registry = memoryRegistry();
    expect((await collectProposal({ outDir, suite: "tsuite", registry, scenarios: SCENARIOS, titles: TITLES })).status).toBe("check-failed");
    expect(registry.modules.size).toBe(0);
  }, 60_000);
});

describe("closing the CLI", () => {
  test("a CLI that ignores SIGTERM is killed after the grace: a close never waits on it for ever", async () => {
    const bin = join(tempDir("wrathbench-propose-stubborn-"), "claude");
    writeFileSync(bin, "#!/bin/sh\ntrap '' TERM\nwhile true; do sleep 1; done\n");
    chmodSync(bin, 0o755);
    const host = proposerToolHost({ briefDir: brief(), proposalDir: tempDir("wrathbench-propose-p-") }, async () => "");
    const session = await claudeProposerSession({ host, prompt: "x", claudeBin: bin, env: { PATH: process.env["PATH"] }, killGraceMs: 300 });
    const t0 = Date.now();
    await session.close();
    expect(Date.now() - t0).toBeLessThan(5_000);
  }, 20_000);
});

describe("the proposer pod's entry", () => {
  const ENTRY = join(import.meta.dir, "..", "src", "module-propose.ts");
  const launch = (args: string[]) => Bun.spawnSync([process.execPath, ENTRY, ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, WRATHBENCH_SEALED_SECRET: undefined } });

  test("refuses plainly, before any CLI starts, without its instructions or without the bundle", () => {
    const briefDir = brief();
    const out = join(tempDir("wrathbench-propose-main-"), "p");
    const base = ["--brief", briefDir, "--out", out, "--suite", "ml@1", "--author", "proposer-entry"];
    const noPrompt = launch([...base, "--prompt", join(out, "absent.md")]);
    expect(noPrompt.exitCode).toBe(2);
    expect(noPrompt.stderr.toString()).toContain("the proposer's instructions are a private build input");
    const promptPath = join(tempDir("wrathbench-propose-prompt-"), "PROMPT.md");
    writeFileSync(promptPath, "placeholder\n");
    const noBundle = launch([...base, "--prompt", promptPath, "--wiki-bundle", join(out, "absent.sqlite")]);
    expect(noBundle.exitCode).toBe(2);
    expect(noBundle.stderr.toString()).toContain("there is no reference bundle at");
    expect(existsSync(join(out, RESULT_FILE))).toBe(false);
  });
});

describe("the proposer's tools", () => {
  test("the brief is read-only, nothing outside the two roots is reachable, edits are exact", async () => {
    const briefDir = brief();
    const proposalDir = join(tempDir("wrathbench-propose-tools-"), PROPOSAL_DIR);
    mkdirSync(proposalDir, { recursive: true });
    const host = proposerToolHost({ briefDir, proposalDir }, async () => "checked");
    const call = (name: string, args: Record<string, unknown>) => host.call(name, args, {});
    expect((await call("write_file", { path: "brief/README.md", content: "x" })).isError).toBe(true);
    expect((await call("read_file", { path: "../../etc/passwd" })).isError).toBe(true);
    expect((await call("read_file", { path: "/etc/passwd" })).isError).toBe(true);
    expect((await call("write_file", { path: "proposal/../escape.ts", content: "x" })).isError).toBe(true);
    expect((await call("write_file", { path: "proposal/files/a.ts", content: "one two two" })).text).toBe("wrote proposal/files/a.ts (11 chars)");
    expect((await call("edit_file", { path: "proposal/files/a.ts", old_text: "two", new_text: "2" })).isError).toBe(true);
    expect((await call("edit_file", { path: "proposal/files/a.ts", old_text: "one", new_text: "1" })).isError).toBeUndefined();
    expect(readFileSync(join(proposalDir, "files", "a.ts"), "utf8")).toBe("1 two two");
    expect((await call("read_file", { path: "brief/README.md", offset: 1, limit: 1 })).text).toStartWith("(lines 1-1 of");
    expect((await call("list_files", {})).text).toContain("proposal/files/a.ts");
    expect((await call("check", {})).text).toBe("checked");
    expect((await call("delete_file", { path: "proposal/files/a.ts" })).isError).toBeUndefined();
    expect(existsSync(join(proposalDir, "files", "a.ts"))).toBe(false);
  });
});
