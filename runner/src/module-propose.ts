#!/usr/bin/env bun
/**
 * The module proposer: a strong model, given a brief (`module-brief.ts`),
 * writes a variant of the champion module; the checks (`module-checks.ts`)
 * screen it before any run is spent on it; a variant that passes is
 * published and assigned to its suite for the weak-model runs to judge.
 *
 * Two halves, on two sides of a pod boundary:
 *
 *  - `propose` runs in the proposer pod (`infra/proposer-pod.ts`): the brief
 *    mounted read-only, an output directory read-write, the reference bundle
 *    read-only, and the one credential its CLI bills. The CLI runs headless
 *    with no built-in tool at all (`--tools ""`): it reads the brief, writes
 *    its proposal and runs the checks only through this file's tools, served
 *    over the same loopback MCP bridge the claude-code driver uses. It is
 *    shown the climb split's scenarios only, so its own `check` can never
 *    name a held-out one. When its turn ends the checks run again here over
 *    the whole suite. A failure goes back to it once, with the report, and a
 *    second ends the proposal as `check-failed`; a failure on a word only a
 *    held-out scenario has ends it at once, with no report and no retry
 *    (operator, 2026-12-11): the report itself would tell the proposer which
 *    of its words is in a scenario it is never shown. The verdict, and on a
 *    pass the module's manifest, is written to `result.json`.
 *
 *  - `collectProposal` runs on the fleet, which holds the store: it reads
 *    the pod's verdict, runs the checks a last time, the authoritative ones,
 *    writes their report into the manifest, publishes the module and assigns
 *    it to the suite as `screening`, or records it as `check-failed`.
 *
 * The proposer's instructions are private operator content laid into the
 * image (`readProposerPrompt`); the pod refuses plainly without them, and
 * without the reference bundle the name rules read.
 *
 *   bun runner/src/module-propose.ts --brief <dir> --out <dir> --suite <id>@<v>
 *        --author <roster name> [--model <id>] [--effort <level>]
 *        [--credential-env <VAR>] [--wiki-bundle <path>] [--prompt <path>]
 *        [--claude-bin <path>] [--turn-timeout-ms <ms>] [--credential <id>]
 */

import type { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { McpServer as StackMcpServer, type ToolDef, type ToolHost, type ToolResult } from "@wrathbench/mcp";
import { MCP_BRIDGE_PATH } from "@wrathbench/mcp/paths";
import { childEnv, claudeArgs, claudeRateLimitWindows, MCP_SERVER_NAME, thinkingEnv } from "./adapter-claude";
import type { SubscriptionUsage } from "./subscription-usage";
import { readDefinitionFile } from "./campaign-publish";
import { checkModule, renderReport, scenarioWordsOf, titleIndexFromBundle, type CheckContext, type ModuleCandidate, type ModuleCheckReport, type RuleResult, type ScenarioWords, type TitleIndex } from "./module-checks";
import { BRIEF_FILES, readProposerPrompt } from "./module-brief";
import { moduleRefOf, type ModuleStatus } from "./module-store";
import { readModuleSuite } from "./module-suite";
import { seedEntrySchema, seedHash } from "./seed";
import { unsealLaunchSecret } from "./store-secrets";
import { openWikiBundle } from "./wiki";

// ------------------------------------------------------------------ layout

/** Where a proposal's files go, inside the output directory: what the CLI writes. */
export const PROPOSAL_DIR = "proposal";
/** The module's files, under the proposal. */
export const PROPOSAL_FILES = "files";
/** What the proposal says of its files: `{ routines, entry }`. */
export const PROPOSAL_MANIFEST = "module.json";
/** Why it is shaped as it is. */
export const PROPOSAL_RATIONALE = "RATIONALE.md";
/** The rationale's cap, in characters. */
export const RATIONALE_MAX_CHARS = 2_000;
/** The pod's verdict, beside the proposal. */
export const RESULT_FILE = "result.json";
/** Everything the proposal's CLI was sent and wrote, and every tool call, beside the proposal. */
export const TRANSCRIPT_FILE = "transcript.jsonl";
/**
 * The lane's newest usage reading, beside the proposal: the CLI's
 * `rate_limit_event` windows as a run records them (`claudeRateLimitWindows`),
 * keyed by the credential the pod bills. The fleet's usage gate reads it with
 * the runs' (`proposerUsageIn`), so a proposal's own use holds the lane.
 */
export const USAGE_FILE = "usage.json";

/** A usage reading off one line the CLI wrote, or undefined when it is no `rate_limit_event` with a window. */
export function usageOfLine(line: string, credential: string, now: number): SubscriptionUsage | undefined {
  if (!line.includes("rate_limit_event")) return undefined;
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (msg["type"] !== "rate_limit_event") return undefined;
  const windows = claudeRateLimitWindows(msg["rate_limit_info"]);
  return windows === undefined ? undefined : { credential, observedAt: now, windows };
}

/** Write the newest reading beside the proposal, whole or not at all. */
export function writeUsage(outDir: string, reading: SubscriptionUsage): void {
  const path = join(outDir, USAGE_FILE);
  try {
    writeFileSync(`${path}.tmp`, `${JSON.stringify(reading)}\n`);
    renameSync(`${path}.tmp`, path);
  } catch {
    // A reading that could not be written is the next one's to carry.
  }
}

/**
 * A proposal's last known cost off its transcript: the newest `turn_end`'s
 * figure, the CLI's running total for the session. For a proposal that
 * ended with no verdict, which never wrote its usage; null when no turn
 * reported one.
 */
export function lastKnownCost(outDir: string): number | null {
  let cost: number | null = null;
  try {
    for (const line of readFileSync(join(outDir, TRANSCRIPT_FILE), "utf8").split("\n")) {
      if (!line.includes('"turn_end"')) continue;
      try {
        const r = JSON.parse(line) as { t?: unknown; costUsd?: unknown };
        if (r.t === "turn_end" && typeof r.costUsd === "number") cost = Math.max(cost ?? 0, r.costUsd);
      } catch {
        // a torn last line
      }
    }
  } catch {
    return null;
  }
  return cost;
}

/** The checked-in campaign definitions a suite's scenarios name. */
export const CAMPAIGN_DEFINITIONS_DIR = join(import.meta.dir, "..", "campaigns");

/** How long one proposer turn may run before it is ended. */
export const PROPOSER_TURN_TIMEOUT_MS = 45 * 60_000;

/** How long the CLI is given to stop on SIGTERM before it is killed. */
export const PROPOSER_KILL_GRACE_MS = 10_000;

// ------------------------------------------------------------------- tools

/** The two roots the proposer's tools see: the brief, read-only, and its proposal. */
export interface ProposerArea {
  briefDir: string;
  proposalDir: string;
}

export const PROPOSER_TOOLS = ["list_files", "read_file", "write_file", "edit_file", "delete_file", "check"] as const;

const BRIEF_ROOT = "brief";

const PATH_SCHEMA = { type: "string", description: `A path under ${BRIEF_ROOT}/ (read-only) or ${PROPOSAL_DIR}/ (yours to write), e.g. ${PROPOSAL_DIR}/${PROPOSAL_FILES}/main.ts.` };

const TOOL_DEFS: Record<(typeof PROPOSER_TOOLS)[number], ToolDef> = {
  list_files: { name: "list_files", description: `List the files under ${BRIEF_ROOT}/ and ${PROPOSAL_DIR}/.`, inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  read_file: {
    name: "read_file",
    description: "Read a file, whole or a range of its lines.",
    inputSchema: { type: "object", properties: { path: PATH_SCHEMA, offset: { type: "integer", minimum: 1 }, limit: { type: "integer", minimum: 1 } }, required: ["path"], additionalProperties: false },
  },
  write_file: {
    name: "write_file",
    description: `Write a file under ${PROPOSAL_DIR}/, replacing it whole.`,
    inputSchema: { type: "object", properties: { path: PATH_SCHEMA, content: { type: "string" } }, required: ["path", "content"], additionalProperties: false },
  },
  edit_file: {
    name: "edit_file",
    description: `Replace one occurrence of old_text with new_text in a file under ${PROPOSAL_DIR}/.`,
    inputSchema: { type: "object", properties: { path: PATH_SCHEMA, old_text: { type: "string" }, new_text: { type: "string" } }, required: ["path", "old_text", "new_text"], additionalProperties: false },
  },
  delete_file: { name: "delete_file", description: `Delete a file under ${PROPOSAL_DIR}/.`, inputSchema: { type: "object", properties: { path: PATH_SCHEMA }, required: ["path"], additionalProperties: false } },
  check: {
    name: "check",
    description: `Run the module checks on ${PROPOSAL_DIR}/ as it stands: every rule in ${BRIEF_ROOT}/${BRIEF_FILES.contract}, the load included.`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
};

/** Every file under `dir`, as `/`-separated relative paths, sorted. */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p).split(sep).join("/"));
    }
  };
  walk(dir);
  return out;
}

/** A tool path resolved into one of the two roots, or why not. */
function resolveIn(area: ProposerArea, raw: unknown, write: boolean): { abs: string; rel: string } | { error: string } {
  if (typeof raw !== "string" || raw.trim() === "") return { error: "path must be a non-empty string" };
  const p = posix.normalize(raw.trim().replace(/\\/g, "/"));
  if (p.startsWith("/") || p === ".." || p.startsWith("../")) return { error: `${raw} is outside ${BRIEF_ROOT}/ and ${PROPOSAL_DIR}/` };
  const [root, ...rest] = p.split("/");
  const inner = rest.join("/");
  if (root === BRIEF_ROOT) {
    if (write) return { error: `${BRIEF_ROOT}/ is read-only: write under ${PROPOSAL_DIR}/` };
    return { abs: join(area.briefDir, ...rest), rel: p };
  }
  if (root === PROPOSAL_DIR && inner !== "") return { abs: join(area.proposalDir, ...rest), rel: p };
  return { error: `${raw} is not under ${BRIEF_ROOT}/ or ${PROPOSAL_DIR}/` };
}

const ok = (text: string): ToolResult => ({ text });
const err = (text: string): ToolResult => ({ text, isError: true });

/**
 * The proposer's tools over its two roots: the brief read-only, the proposal
 * read-write, nothing else on the filesystem, and `check`, which `runCheck`
 * answers. What the CLI's MCP server serves (`StackMcpServer`).
 */
export function proposerToolHost(area: ProposerArea, runCheck: () => Promise<string>): ToolHost {
  const call = async (name: string, args: unknown): Promise<ToolResult> => {
    const a = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
    switch (name) {
      case "list_files": {
        const lines = [...filesUnder(area.briefDir).map((p) => `${BRIEF_ROOT}/${p}`), ...filesUnder(area.proposalDir).map((p) => `${PROPOSAL_DIR}/${p}`)];
        return ok(lines.length > 0 ? lines.join("\n") : "no files");
      }
      case "read_file": {
        const r = resolveIn(area, a["path"], false);
        if ("error" in r) return err(r.error);
        if (!existsSync(r.abs) || statSync(r.abs).isDirectory()) return err(`${r.rel} does not exist`);
        const lines = readFileSync(r.abs, "utf8").split("\n");
        const from = typeof a["offset"] === "number" ? Math.max(1, Math.floor(a["offset"])) : 1;
        const count = typeof a["limit"] === "number" ? Math.max(1, Math.floor(a["limit"])) : lines.length;
        if (from === 1 && count >= lines.length) return ok(lines.join("\n"));
        const part = lines.slice(from - 1, from - 1 + count);
        return ok(`(lines ${from}-${from + part.length - 1} of ${lines.length})\n${part.join("\n")}`);
      }
      case "write_file": {
        const r = resolveIn(area, a["path"], true);
        if ("error" in r) return err(r.error);
        if (typeof a["content"] !== "string") return err("content must be a string");
        mkdirSync(dirname(r.abs), { recursive: true });
        writeFileSync(r.abs, a["content"]);
        return ok(`wrote ${r.rel} (${a["content"].length} chars)`);
      }
      case "edit_file": {
        const r = resolveIn(area, a["path"], true);
        if ("error" in r) return err(r.error);
        if (!existsSync(r.abs)) return err(`${r.rel} does not exist`);
        const before = readFileSync(r.abs, "utf8");
        const oldText = a["old_text"];
        const newText = a["new_text"];
        if (typeof oldText !== "string" || oldText === "" || typeof newText !== "string") return err("old_text (non-empty) and new_text must be strings");
        const at = before.indexOf(oldText);
        if (at < 0) return err(`old_text is not in ${r.rel}`);
        if (before.indexOf(oldText, at + 1) >= 0) return err(`old_text occurs more than once in ${r.rel}: give more of the text around it`);
        const after = before.slice(0, at) + newText + before.slice(at + oldText.length);
        writeFileSync(r.abs, after);
        return ok(`edited ${r.rel} (${after.length} chars)`);
      }
      case "delete_file": {
        const r = resolveIn(area, a["path"], true);
        if ("error" in r) return err(r.error);
        if (!existsSync(r.abs) || statSync(r.abs).isDirectory()) return err(`${r.rel} does not exist`);
        unlinkSync(r.abs);
        return ok(`deleted ${r.rel}`);
      }
      case "check":
        try {
          return ok(await runCheck());
        } catch (e) {
          return err(`the checks failed to run: ${e instanceof Error ? e.message : String(e)}`);
        }
      default:
        return err(`unknown tool ${name}`);
    }
  };
  return {
    list: () => PROPOSER_TOOLS.map((n) => TOOL_DEFS[n]),
    coerce: (name, raw) => {
      if (!(PROPOSER_TOOLS as readonly string[]).includes(name)) return { ok: false, error: `unknown tool ${name}` };
      if (typeof raw === "string") {
        try {
          return { ok: true, args: JSON.parse(raw) as unknown };
        } catch {
          return { ok: false, error: "arguments are not JSON" };
        }
      }
      return { ok: true, args: raw };
    },
    call: (name, args) => call(name, args),
    appendPending: async (r) => r,
  };
}

// ---------------------------------------------------------------- proposal

/** What a proposal holds, read back: the module as the checks take it, and its rationale. */
export type ReadProposal = { ok: true; candidate: ModuleCandidate; rationale: string } | { ok: false; reason: string };

/** Read the proposal the CLI wrote: its files, its `module.json` (routines and entry) and its rationale. */
export function readProposal(proposalDir: string): ReadProposal {
  const filesDir = join(proposalDir, PROPOSAL_FILES);
  const paths = filesUnder(filesDir);
  if (paths.length === 0) return { ok: false, reason: `there are no files under ${PROPOSAL_DIR}/${PROPOSAL_FILES}/` };
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(readFileSync(join(proposalDir, PROPOSAL_MANIFEST), "utf8")) as Record<string, unknown>;
  } catch (e) {
    return { ok: false, reason: `${PROPOSAL_DIR}/${PROPOSAL_MANIFEST} is missing or not JSON (${e instanceof Error ? e.message.split("\n")[0] : String(e)}); it is { "routines": [...], "entry": { "routine": ..., "args": ... } }` };
  }
  const routines = Array.isArray(manifest["routines"]) && manifest["routines"].every((r) => typeof r === "string") ? (manifest["routines"] as string[]) : null;
  if (routines === null) return { ok: false, reason: `${PROPOSAL_DIR}/${PROPOSAL_MANIFEST} has no routines list` };
  const entry = seedEntrySchema.safeParse(manifest["entry"]);
  const rationalePath = join(proposalDir, PROPOSAL_RATIONALE);
  const rationale = existsSync(rationalePath) ? readFileSync(rationalePath, "utf8").trim() : "";
  if (rationale === "") return { ok: false, reason: `${PROPOSAL_DIR}/${PROPOSAL_RATIONALE} is missing or empty` };
  if (rationale.length > RATIONALE_MAX_CHARS) return { ok: false, reason: `${PROPOSAL_DIR}/${PROPOSAL_RATIONALE} holds ${rationale.length} characters, more than ${RATIONALE_MAX_CHARS}` };
  return {
    ok: true,
    rationale,
    candidate: {
      files: paths.map((path) => ({ path, content: readFileSync(join(filesDir, ...path.split("/")), "utf8") })),
      routines,
      entry: entry.success ? entry.data : null,
    },
  };
}

/** The champion as the brief carries it: its family, identity and place in the lineage. */
export function championOf(briefDir: string): { id: string; hash: string } {
  const m = JSON.parse(readFileSync(join(briefDir, BRIEF_FILES.champion, "module.json"), "utf8")) as Record<string, unknown>;
  if (typeof m["id"] !== "string" || typeof m["hash"] !== "string") throw new Error(`the brief's champion manifest names no id and hash`);
  return { id: m["id"], hash: m["hash"] };
}

/** The brief's identity: sha256 over its files, as `buildBrief` hashed them. */
export function briefHashOf(briefDir: string): string {
  return seedHash(filesUnder(briefDir).map((path) => ({ path, content: readFileSync(join(briefDir, ...path.split("/")), "utf8") })));
}

/** A proposed module's manifest, as it is published: the identity, the lineage, where it came from, and what the checks said. */
export interface ProposedManifest {
  id: string;
  hash: string;
  ordinal: number | null;
  parent: string;
  entry: { routine: string; args?: unknown };
  routines: string[];
  memory: null;
  provenance: {
    kind: "proposed";
    author: string;
    proposerRun: string | null;
    sources: string[];
    brief: string;
    rationale: string;
    createdAt: string;
  };
  checks: { version: number; passed: boolean; report: ModuleCheckReport };
}

/** The pod's verdict on one proposal (`result.json`). */
export type ProposalResult = (
  | { status: "proposed"; manifest: ProposedManifest; files: { path: string; content: string }[] }
  | {
      status: "check-failed";
      /** Why, for the operator; never sent to the proposer when `withheld`. */
      reason: string;
      /** The last report, when there was a module to check. */
      report?: ModuleCheckReport;
      /** Ended at once on a held-out scenario's word: no report went back. */
      withheld?: true;
      /** The files, when there were any: what was checked, its hash, and the family it was proposed in. */
      files?: { path: string; content: string }[];
      hash?: string;
      family?: string;
    }
  | { status: "failed"; reason: string }
) & {
  /** What the proposal spent: the CLI's turns, and its cost as the CLI reported it (as-if-metered on a subscription). */
  usage?: ProposalUsage;
};

export interface ProposalUsage {
  turns: number;
  costUsd: number | null;
}

// ------------------------------------------------------------------ session

/** One turn's end. */
export interface TurnEnd {
  ok: boolean;
  /** The CLI's closing text, or why the turn failed. */
  detail: string;
  costUsd: number | null;
}

/** A proposer CLI with its tools: a turn per message, the same conversation across turns. */
export interface ProposerSession {
  turn(message: string): Promise<TurnEnd>;
  close(): Promise<void>;
}

export interface ClaudeProposerOptions {
  /** The tools the CLI is granted, and nothing else. */
  host: ToolHost;
  /** The proposer's instructions: its system prompt. */
  prompt: string;
  model?: string | undefined;
  effort?: string | undefined;
  /** The variable holding the lane's OAuth token; the CLI sees it under the one name it knows. */
  credentialEnv?: string | undefined;
  claudeBin?: string | undefined;
  turnTimeoutMs?: number | undefined;
  /** The parent environment the CLI's is drawn from (`childEnv`). */
  env?: Record<string, string | undefined>;
  /** Handed every line the CLI writes to its stdout, for the transcript. */
  onLine?: (line: string) => void;
  /** How long the CLI is given on SIGTERM before SIGKILL (`PROPOSER_KILL_GRACE_MS`). */
  killGraceMs?: number;
  /** Test seam: plain variables added to the CLI's environment. */
  extraEnv?: Record<string, string>;
}

/**
 * The Claude Code CLI as a proposer: headless, stream-json, no built-in tool
 * (`--tools ""`), only `host`'s tools over a loopback MCP server and the
 * stack's bridge, as the claude-code driver runs it (`claudeArgs`,
 * `childEnv`). Its cwd and config directory are a fresh temp directory
 * outside any checkout, removed on close.
 */
export async function claudeProposerSession(o: ClaudeProposerOptions): Promise<ProposerSession> {
  const server = new StackMcpServer(o.host, { serverName: "wrathbench-proposer" });
  const listener = Bun.listen<{ buf: string; chain: Promise<void> }>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        socket.data = { buf: "", chain: Promise.resolve() };
      },
      data(socket, data) {
        const conn = socket.data;
        conn.buf += new TextDecoder().decode(data);
        let idx: number;
        while ((idx = conn.buf.indexOf("\n")) >= 0) {
          const line = conn.buf.slice(0, idx);
          conn.buf = conn.buf.slice(idx + 1);
          if (line.trim() === "") continue;
          conn.chain = conn.chain.then(async () => {
            const response = await server.handleLine(line);
            if (response !== null) socket.write(`${response}\n`);
          });
        }
      },
    },
    data: { buf: "", chain: Promise.resolve() },
  });
  const work = mkdtempSync(join(tmpdir(), "wrathbench-proposer-"));
  const configDir = join(work, "claude-config");
  mkdirSync(configDir, { recursive: true });
  const cwd = join(work, "cwd");
  mkdirSync(cwd, { recursive: true });
  const mcpConfigPath = join(work, "mcp.json");
  writeFileSync(mcpConfigPath, `${JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: { command: process.execPath, args: [MCP_BRIDGE_PATH, String(listener.port)] } } }, null, 2)}\n`);
  const args = claudeArgs({ mcpConfigPath, systemPrompt: o.prompt, model: o.model, effort: o.effort, grant: PROPOSER_TOOLS });
  const env = childEnv(o.env ?? process.env, { configDir, ...(o.credentialEnv !== undefined ? { credentialEnv: o.credentialEnv } : {}), extra: { ...thinkingEnv(o.effort), ...(o.extraEnv ?? {}) } });
  const proc = Bun.spawn({ cmd: [o.claudeBin ?? "claude", ...args], cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const stderr: string[] = [];
  void (async () => {
    for await (const chunk of proc.stderr) stderr.push(new TextDecoder().decode(chunk));
  })();
  const reader = proc.stdout.getReader();
  let buf = "";
  const nextLine = async (): Promise<string | null> => {
    for (;;) {
      const idx = buf.indexOf("\n");
      if (idx >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        return line;
      }
      const { value, done } = await reader.read();
      if (done) return null;
      buf += new TextDecoder().decode(value);
    }
  };
  const closed = async (): Promise<void> => {
    try {
      proc.kill("SIGTERM");
    } catch {
      // already gone
    }
    // A CLI that ignores SIGTERM is killed after the grace: a close never waits on it for ever.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const graced = await Promise.race([
      proc.exited.then(() => true).catch(() => true),
      new Promise<false>((r) => {
        timer = setTimeout(() => r(false), o.killGraceMs ?? PROPOSER_KILL_GRACE_MS);
      }),
    ]);
    clearTimeout(timer);
    if (!graced) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // already gone
      }
      await proc.exited.catch(() => undefined);
    }
    listener.stop(true);
    rmSync(work, { recursive: true, force: true });
  };
  return {
    async turn(message: string): Promise<TurnEnd> {
      try {
        proc.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: message }] } })}\n`);
        proc.stdin.flush();
      } catch (e) {
        return { ok: false, detail: `the CLI's input closed: ${e instanceof Error ? e.message : String(e)}${stderr.length > 0 ? ` (${stderr.join("").trim().slice(-300)})` : ""}`, costUsd: null };
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<TurnEnd>((r) => {
        timer = setTimeout(() => r({ ok: false, detail: `the turn ran past ${Math.round((o.turnTimeoutMs ?? PROPOSER_TURN_TIMEOUT_MS) / 60_000)} minutes`, costUsd: null }), o.turnTimeoutMs ?? PROPOSER_TURN_TIMEOUT_MS);
      });
      const read = (async (): Promise<TurnEnd> => {
        for (;;) {
          const line = await nextLine();
          if (line === null) return { ok: false, detail: `the CLI exited mid-turn${stderr.length > 0 ? `: ${stderr.join("").trim().slice(-300)}` : ""}`, costUsd: null };
          o.onLine?.(line);
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (msg["type"] !== "result") continue;
          return { ok: msg["is_error"] !== true, detail: typeof msg["result"] === "string" ? msg["result"] : "", costUsd: typeof msg["total_cost_usd"] === "number" ? msg["total_cost_usd"] : null };
        }
      })();
      const end = await Promise.race([read, timeout]);
      clearTimeout(timer);
      if (!end.ok && end.detail.startsWith("the turn ran past")) await closed();
      return end;
    },
    close: closed,
  };
}

// ---------------------------------------------------------------- propose

export interface ProposeOptions {
  /** The brief, as mounted: read-only. */
  briefDir: string;
  /** The output directory: the proposal and `result.json` go here. */
  outDir: string;
  /** The roster name of the proposer (the manifest's author). */
  author: string;
  /** The proposer pod's own id, when it has one. */
  proposerRun?: string | null;
  /** The whole suite's words: the authoritative checks'. */
  scenarios: readonly ScenarioWords[];
  /** The reference bundle's titles. */
  titles: TitleIndex | null;
  /** Starts the CLI with these tools; `onLine` is handed each line the CLI writes, for the transcript. */
  session: (host: ToolHost, onLine: (line: string) => void) => Promise<ProposerSession>;
  /** Check options a test narrows (`tickMs`). */
  check?: Pick<CheckContext, "tickMs" | "sdk">;
  now?: () => Date;
}

/** The first message: the brief's index, and where the proposal goes. */
export function firstMessage(briefDir: string): string {
  const readme = readFileSync(join(briefDir, BRIEF_FILES.readme), "utf8");
  return [
    readme.trimEnd(),
    "",
    `The brief is under ${BRIEF_ROOT}/; start with ${BRIEF_ROOT}/${BRIEF_FILES.prompt}. Your proposal goes under ${PROPOSAL_DIR}/: the module's files in ${PROPOSAL_DIR}/${PROPOSAL_FILES}/, ${PROPOSAL_DIR}/${PROPOSAL_MANIFEST} as { "routines": [...], "entry": { "routine": ..., "args": ... } }, and ${PROPOSAL_DIR}/${PROPOSAL_RATIONALE} (at most ${RATIONALE_MAX_CHARS} characters). The check tool runs the module checks on it.`,
  ].join("\n");
}

/** The message a failed proposal goes back with: the report, once. */
export function retryMessage(report: ModuleCheckReport | null, reason: string): string {
  return [`The checks refused the proposal${report === null ? `: ${reason}` : ":"}`, ...(report !== null ? [renderReport(report)] : []), "", `Fix it under ${PROPOSAL_DIR}/ and end your turn. This is the one retry.`].join("\n");
}

function writeResult(outDir: string, result: ProposalResult): ProposalResult {
  mkdirSync(outDir, { recursive: true });
  const path = join(outDir, RESULT_FILE);
  writeFileSync(`${path}.tmp`, `${JSON.stringify(result, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
  return result;
}

/**
 * A wrapper over the tools that writes each call and its result to the
 * proposal's transcript, beside the proposal and outside both of the CLI's
 * roots, so it never reads its own record.
 */
function recorded(host: ToolHost, log: (rec: Record<string, unknown>) => void): ToolHost {
  return {
    ...host,
    call: async (name, args, origin) => {
      log({ t: "tool_call", name, args });
      const result = await host.call(name, args, origin);
      log({ t: "tool_result", name, isError: result.isError ?? false, text: result.text });
      return result;
    },
  };
}

/**
 * One proposal, start to verdict, in the proposer pod: the CLI's turn, the
 * checks over the whole suite, one retry with the report, and the verdict in
 * `result.json`.
 */
export async function propose(o: ProposeOptions): Promise<ProposalResult> {
  const proposalDir = join(o.outDir, PROPOSAL_DIR);
  mkdirSync(join(proposalDir, PROPOSAL_FILES), { recursive: true });
  const area: ProposerArea = { briefDir: o.briefDir, proposalDir };
  const champion = championOf(o.briefDir);
  const brief = briefHashOf(o.briefDir);
  const shown = o.scenarios.filter((s) => s.split === "climb");
  const checkWith = async (scenarios: readonly ScenarioWords[]): Promise<{ read: ReadProposal; report: ModuleCheckReport | null }> => {
    const read = readProposal(proposalDir);
    if (!read.ok) return { read, report: null };
    return { read, report: await checkModule(read.candidate, { titles: o.titles, scenarios, ...(o.check ?? {}) }) };
  };
  // Every message, stream line, tool call and turn's end, for the operator: the CLI cannot read it.
  const transcript = join(o.outDir, TRANSCRIPT_FILE);
  const log = (rec: Record<string, unknown>): void => appendFileSync(transcript, `${JSON.stringify({ ts: Date.now(), ...rec })}\n`);
  const usage: ProposalUsage = { turns: 0, costUsd: null };
  const done = (r: ProposalResult): ProposalResult => writeResult(o.outDir, { ...r, usage });
  // The CLI's own check sees the climb split only: it can never name a held-out scenario.
  const host = recorded(
    proposerToolHost(area, async () => {
      const { read, report } = await checkWith(shown);
      return report === null ? `not checked: ${(read as { reason: string }).reason}` : renderReport(report);
    }),
    log,
  );
  let session: ProposerSession;
  try {
    session = await o.session(host, (line) => log({ t: "cli", line }));
  } catch (e) {
    return done({ status: "failed", reason: `the proposer CLI did not start: ${e instanceof Error ? e.message : String(e)}` });
  }
  try {
    let message = firstMessage(o.briefDir);
    for (let attempt = 1; ; attempt++) {
      log({ t: "message", turn: attempt, text: message });
      const end = await session.turn(message);
      usage.turns++;
      // The CLI's total_cost_usd is the session's running total, not the turn's: kept, never added.
      if (end.costUsd !== null) usage.costUsd = Math.max(usage.costUsd ?? 0, end.costUsd);
      log({ t: "turn_end", turn: attempt, ...end });
      if (!end.ok) return done({ status: "failed", reason: `the proposer's turn failed: ${end.detail}` });
      const { read, report } = await checkWith(o.scenarios);
      const files = read.ok ? read.candidate.files : undefined;
      const hash = files !== undefined ? seedHash(files) : undefined;
      if (report !== null && report.passed && read.ok) {
        const c = read.candidate;
        const manifest: ProposedManifest = {
          id: champion.id,
          hash: hash!,
          ordinal: null,
          parent: champion.hash,
          entry: c.entry!,
          routines: [...c.routines],
          memory: null,
          provenance: { kind: "proposed", author: o.author, proposerRun: o.proposerRun ?? null, sources: [], brief, rationale: read.rationale, createdAt: (o.now?.() ?? new Date()).toISOString() },
          checks: { version: report.version, passed: true, report },
        };
        return done({ status: "proposed", manifest, files: c.files });
      }
      const reason = report === null ? (read as { reason: string }).reason : report.rules.filter((r) => !r.ok).map((r) => r.rule).join(", ");
      const keep = { ...(report !== null ? { report } : {}), ...(files !== undefined ? { files, hash: hash!, family: champion.id } : {}) };
      // A word only a held-out scenario has: ended at once, and nothing of it goes back.
      if (report?.withheld === true) return done({ status: "check-failed", reason: `refused on a held-out scenario's word (${reason}); not returned to the proposer`, withheld: true, ...keep });
      if (attempt >= 2) return done({ status: "check-failed", reason: `refused twice: ${reason}`, ...keep });
      message = retryMessage(report, reason);
    }
  } finally {
    await session.close();
  }
}

// ---------------------------------------------------------------- collect

/** A module as a proposal hands it to the store: its manifest and its files. */
export interface ProposedModule {
  manifest: ProposedManifest;
  files: { path: string; content: string }[];
}

/** A module's place in its suite's row: its ref, its status in the loop, and why. */
export interface SuiteModuleEntry {
  ref: string;
  status: ModuleStatus;
  reason: string;
}

/**
 * What collecting a proposal needs of the private store: the next ordinal
 * in a family, a write-once publish of a module (the same ref with another
 * hash refused, nothing ever deleted), and a module's entry in its suite's
 * row. `module-registry.ts` implements it over the config store's module
 * keys. `suite` is always the suite's ref, `<id>@<version>`.
 */
export interface ModuleRegistry {
  nextOrdinal(id: string): Promise<number>;
  publish(module: ProposedModule): Promise<{ ok: true } | { ok: false; reason: string }>;
  assign(suite: string, entry: SuiteModuleEntry): Promise<{ ok: true } | { ok: false; reason: string }>;
}

export type CollectOutcome = (
  | { status: "screening" | "proposed"; ref: string; manifest: ProposedManifest }
  | { status: "check-failed"; ref: string | null; reason: string }
  | { status: "failed"; reason: string }
) & {
  /** What the proposal spent, as its verdict says; absent with no verdict. */
  usage?: ProposalUsage;
};

/**
 * On the fleet: take the pod's verdict, run the checks a last time (the
 * authoritative ones, over the whole suite), write their report into the
 * manifest, and publish the module and assign it to `suite` as `screening`,
 * or as `proposed` to wait for the operator when `approve` is `operator`;
 * or record it as `check-failed`, unpublished. A pod that failed outright
 * (no turn, no proposal) is reported and records nothing; so is a proposal
 * whose module the suite row already lists (`listed`: the champion's own
 * files, a rejected or a retired module), whose status is never touched.
 *
 * `load: "pod"` (the fleet's choice) runs every static rule here and takes
 * the load from the pod's own report, which ran it in the pod's sandbox:
 * the fleet never executes a proposed module. A pod report with no passing
 * load is refused.
 */
export async function collectProposal(o: {
  outDir: string;
  suite: string;
  registry: ModuleRegistry;
  scenarios: readonly ScenarioWords[];
  titles: TitleIndex | null;
  approve?: "auto" | "operator";
  check?: Pick<CheckContext, "tickMs" | "sdk">;
  /** The status the suite row lists a ref under, or undefined when it does not list it. */
  listed?: (ref: string) => string | undefined;
  /** Where the load runs: here (the default, a test's), or in the pod alone. */
  load?: "here" | "pod";
}): Promise<CollectOutcome> {
  let result: ProposalResult;
  try {
    result = JSON.parse(readFileSync(join(o.outDir, RESULT_FILE), "utf8")) as ProposalResult;
  } catch (e) {
    return { status: "failed", reason: `no verdict at ${join(o.outDir, RESULT_FILE)} (${e instanceof Error ? e.message.split("\n")[0] : String(e)})` };
  }
  const usage = result.usage !== undefined ? { usage: result.usage } : {};
  if (result.status === "failed") return { status: "failed", reason: result.reason, ...usage };
  const already = (ref: string): CollectOutcome | null => {
    const was = o.listed?.(ref);
    return was === undefined ? null : { status: "failed", reason: `${ref} is already ${was} on ${o.suite}: the same files, nothing recorded`, ...usage };
  };
  const record = async (ref: string | null, reason: string): Promise<CollectOutcome> => {
    if (ref !== null) {
      const dup = already(ref);
      if (dup !== null) return dup;
      const r = await o.registry.assign(o.suite, { ref, status: "check-failed", reason });
      if (!r.ok) return { status: "failed", reason: `${reason}; and its status was not recorded: ${r.reason}`, ...usage };
    }
    return { status: "check-failed", ref, reason, ...usage };
  };
  if (result.status === "check-failed") {
    const ref = result.hash !== undefined && result.family !== undefined ? moduleRefOf({ id: result.family, hash: result.hash }) : null;
    return record(ref, result.reason);
  }
  const m = result.manifest;
  const ref = moduleRefOf(m);
  const dup = already(ref);
  if (dup !== null) return dup;
  const candidate: ModuleCandidate = { files: result.files, routines: m.routines, entry: m.entry, hash: m.hash };
  let report = await checkModule(candidate, { titles: o.titles, scenarios: o.scenarios, ...(o.check ?? {}), ...(o.load === "pod" ? { skipLoad: true } : {}) });
  if (o.load === "pod") {
    const podLoad = m.checks?.report?.rules?.find((r) => r.rule === "load");
    const load: RuleResult = podLoad !== undefined ? podLoad : { rule: "load", ok: false, reason: "the pod's report carries no load check", findings: [] };
    const rules = [...report.rules, load];
    report = { ...report, rules, passed: rules.every((r) => r.ok) };
  }
  if (!report.passed) return record(ref, `the authoritative checks refused it: ${report.rules.filter((r) => !r.ok).map((r) => r.rule).join(", ")}`);
  const manifest: ProposedManifest = { ...m, ordinal: await o.registry.nextOrdinal(m.id), checks: { version: report.version, passed: true, report } };
  const published = await o.registry.publish({ manifest, files: result.files });
  if (!published.ok) return { status: "failed", reason: `${ref} was not published: ${published.reason}`, ...usage };
  const status = o.approve === "operator" ? "proposed" : "screening";
  const reason =
    status === "proposed"
      ? `checks v${report.version} passed; waits for the operator to assign it as screening (policy.moduleResearch.approve)`
      : `checks v${report.version} passed; screening on the climb split, primary subject`;
  const assigned = await o.registry.assign(o.suite, { ref, status, reason });
  if (!assigned.ok) return { status: "failed", reason: `${ref} was published but not assigned to ${o.suite}: ${assigned.reason}`, ...usage };
  return { status, ref, manifest, ...usage };
}

// -------------------------------------------------------------------- main

/** A suite's scenario words from the checked-in suite and definitions. */
export function suiteWords(ref: string, definitionsDir: string = CAMPAIGN_DEFINITIONS_DIR): ScenarioWords[] | { error: string } {
  const r = readModuleSuite(ref);
  if ("error" in r) return r;
  return scenarioWordsOf(r.suite, (def) => {
    try {
      return readDefinitionFile(join(definitionsDir, `${def}.json`));
    } catch {
      return undefined;
    }
  });
}

/** The reference bundle's titles, or why there are none. */
export function bundleTitles(path: string): { titles: TitleIndex } | { error: string } {
  let db: Database | undefined;
  try {
    db = openWikiBundle(path);
  } catch (e) {
    return { error: `the reference bundle at ${path} cannot be read: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}` };
  }
  if (db === undefined) return { error: `there is no reference bundle at ${path}, and the name rules read its titles; mount it or pass --wiki-bundle` };
  try {
    return { titles: titleIndexFromBundle(db) };
  } finally {
    db.close();
  }
}

async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      brief: { type: "string" },
      out: { type: "string" },
      suite: { type: "string" },
      author: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      "credential-env": { type: "string" },
      "wiki-bundle": { type: "string", default: "data/wiki/bundle.sqlite" },
      prompt: { type: "string" },
      "claude-bin": { type: "string" },
      "turn-timeout-ms": { type: "string" },
      "run-id": { type: "string" },
      credential: { type: "string" },
    },
    strict: true,
  });
  const refuse = (why: string): number => {
    console.error(`module-propose: ${why}`);
    return 2;
  };
  if (values.brief === undefined || values.out === undefined || values.suite === undefined || values.author === undefined) return refuse("--brief, --out, --suite and --author are required");
  // A lane token the store holds is handed over sealed, as to a run pod; opened here, the store key dropped.
  try {
    unsealLaunchSecret(process.env);
  } catch (e) {
    return refuse(e instanceof Error ? e.message : String(e));
  }
  if (!existsSync(join(values.brief, BRIEF_FILES.readme))) return refuse(`${values.brief} holds no brief (no ${BRIEF_FILES.readme})`);
  if (existsSync(join(values.out, RESULT_FILE))) return refuse(`${values.out} already holds a verdict: a proposal is made once`);
  const prompt = readProposerPrompt(values.prompt);
  if (!prompt.ok) return refuse(prompt.reason);
  const bundle = bundleTitles(values["wiki-bundle"]!);
  if ("error" in bundle) return refuse(bundle.error);
  const scenarios = suiteWords(values.suite);
  if ("error" in scenarios) return refuse(scenarios.error);
  const result = await propose({
    briefDir: resolve(values.brief),
    outDir: resolve(values.out),
    author: values.author,
    proposerRun: values["run-id"] ?? null,
    scenarios,
    titles: bundle.titles,
    session: (host, onLine) =>
      claudeProposerSession({
        host,
        // Each line to the transcript, and the lane's usage windows to `usage.json` for the fleet's usage gate.
        onLine: (line) => {
          onLine(line);
          const reading = values.credential === undefined ? undefined : usageOfLine(line, values.credential, Date.now());
          if (reading !== undefined) writeUsage(resolve(values.out!), reading);
        },
        prompt: prompt.text,
        model: values.model,
        effort: values.effort,
        credentialEnv: values["credential-env"],
        claudeBin: values["claude-bin"],
        ...(values["turn-timeout-ms"] !== undefined ? { turnTimeoutMs: Number(values["turn-timeout-ms"]) } : {}),
      }),
  });
  console.log(`module-propose: ${result.status}${result.status === "proposed" ? ` ${moduleRefOf(result.manifest)}` : `: ${result.reason}`}`);
  return result.status === "proposed" ? 0 : 1;
}

if (import.meta.main) process.exit(await main(Bun.argv.slice(2)));
