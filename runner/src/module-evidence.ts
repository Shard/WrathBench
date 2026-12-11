/**
 * What one seeded run says about where its module failed the model driving
 * it: the excerpts a module proposer's brief carries (`module-brief.ts`,
 * `RunEvidence`), read off the run's directory.
 *
 * Everything here is what the run already recorded, read as the model read
 * it where it could have:
 *
 *  - how the run ended: `meta.json`'s termination;
 *  - each death's line, as a wake showed it (`last death: killed by …`);
 *  - the routines' error and refusal signatures, with how often each came
 *    (`program_error` records: one per fresh error or refusal, and a
 *    `repeat` row per wake for the ones that came again);
 *  - the routines' last console lines, as the last wake that had any showed
 *    them;
 *  - when which routine started, and how each run of one ended;
 *  - the diff the model made to the seeded files: the version the seed
 *    loaded as (`program/deploys/1`, checked against the seed's hash) against
 *    the files the run ended with.
 *
 * Read-only, and imported by both the runner (the proposer's brief) and the
 * operator's inspect commands. A run that recorded nothing of a kind gives
 * nothing of it, never an error.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import type { RunEvidence } from "./module-brief";
import { seedHash } from "./seed";
import { readTrajectory, type TrajectoryRecord } from "./trajectory";
import { PROGRAM_DIR } from "./wake";

/** The workspace's memory, which no version keeps and no diff shows. */
const MEMORY_FILE = "memory.json";

/** Diff context lines around a change. */
const DIFF_CONTEXT = 2;
/** Past this many line pairs a file's diff is summarised by size, not computed. */
const DIFF_MAX_CELLS = 4_000_000;

/** What the reader is told about the run that the run does not say of itself. */
export interface EvidenceOptions {
  /** The suite scenario the run was a square of. */
  scenario: string;
  /** The subject model's roster name. */
  subject: string;
  /** The run's score in the suite's derivation. */
  score: number;
  /** The module's routines: when given, only their signatures are kept. */
  routines?: readonly string[];
}

const obj = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

function readJson(path: string): Record<string, unknown> {
  try {
    return obj(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return {};
  }
}

/** `m:ss` from the run's start. */
function clock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

const firstLine = (text: string): string => text.split("\n").find((l) => l.trim() !== "")?.trim() ?? "";

/** How the run ended, from its meta. */
export function terminationOf(meta: Record<string, unknown>): string {
  const t = obj(meta["termination"]);
  const reason = str(t["reason"]);
  if (reason === undefined) return str(meta["pauseReason"]) !== undefined ? `paused: ${String(meta["pauseReason"])}` : "no verdict recorded";
  const detail = str(t["detail"]);
  return detail === undefined ? reason : `${reason}: ${firstLine(detail)}`;
}

/** Each death's line as the wakes showed it, oldest first, each once. */
export function deathLines(records: readonly TrajectoryRecord[]): string[] {
  const seen = new Set<string>();
  for (const r of records) {
    if (r.t !== "wake" || typeof r["block"] !== "string") continue;
    const lines = r["block"].split("\n");
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]!;
      const own = /^\s*last death: (.+)$/.exec(l);
      if (own !== null) {
        seen.add(own[1]!.trim());
        continue;
      }
      // A fan-out wake's `deaths:` list, one character a line.
      if (l.trim() === "deaths:") {
        for (let k = i + 1; k < lines.length && /^\s{2,}\S/.test(lines[k]!); k++) seen.add(lines[k]!.trim());
      }
    }
  }
  return [...seen];
}

/** The routines' error and refusal signatures with their counts, most frequent first. */
export function signatureCounts(records: readonly TrajectoryRecord[], routines?: readonly string[]): { signature: string; count: number }[] {
  const counts = new Map<string, number>();
  const keep = (signature: string, name: string | undefined): boolean => {
    if (routines === undefined) return true;
    const routine = name ?? signature.split("|")[0] ?? "";
    return routines.includes(routine);
  };
  for (const r of records) {
    if (r.t !== "program_error") continue;
    const signature = str(r["signature"]);
    if (signature === undefined || !keep(signature, str(r["name"]))) continue;
    const n = r["kind"] === "repeat" ? (typeof r["count"] === "number" ? r["count"] : 0) : r["kind"] === "error" || r["kind"] === "refusal" ? 1 : 0;
    if (n > 0) counts.set(signature, (counts.get(signature) ?? 0) + n);
  }
  return [...counts].map(([signature, count]) => ({ signature, count })).sort((a, b) => b.count - a.count || (a.signature < b.signature ? -1 : 1));
}

/** The console lines the last wake that had any showed, oldest first. */
export function lastConsole(records: readonly TrajectoryRecord[]): string[] {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i]!;
    if (r.t !== "wake" || typeof r["block"] !== "string") continue;
    const lines = r["block"].split("\n");
    const at = lines.findIndex((l) => l.startsWith("program console:"));
    if (at < 0) continue;
    const out: string[] = [];
    for (let k = at + 1; k < lines.length && lines[k]!.startsWith("  ["); k++) out.push(lines[k]!.trim());
    return out;
  }
  return [];
}

/** When each routine was started (by a `start_routine` the record answered) and how each run of one ended, from the run's start. */
export function routineTimeline(records: readonly TrajectoryRecord[]): string[] {
  const t0 = records.find((r) => typeof r.ts === "number" && r.ts > 0)?.ts ?? 0;
  const out: string[] = [];
  for (const r of records) {
    const at = typeof r["at"] === "number" ? r["at"] : r.ts;
    if (r.t === "tool_result" && r["name"] === "start_routine" && typeof r["text"] === "string") {
      const m = /^started (.+) on deploy (\d+)$/.exec(r["text"].split("\n")[0] ?? "");
      if (m !== null) out.push(`${clock(at - t0)} started ${m[1]} on deploy ${m[2]}`);
      continue;
    }
    if (r.t === "routine" && r["event"] === "ended") {
      const name = str(r["name"]) ?? "?";
      const who = str(r["character"]) !== undefined ? `${name} (${String(r["character"])})` : name;
      const error = str(r["error"]);
      out.push(`${clock(at - t0)} ${who} ${str(r["state"]) ?? "ended"}${error !== undefined ? `: ${firstLine(error)}` : ""}`);
    }
  }
  return out;
}

/** Every file under `dir`, as relative paths; empty when there is none. */
function filesUnder(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(dir)) return out;
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.set(relative(dir, p).split(sep).join("/"), readFileSync(p, "utf8"));
    }
  };
  walk(dir);
  return out;
}

/** A unified diff of one file, `null` when it did not change. */
export function unifiedDiff(path: string, before: string | undefined, after: string | undefined): string | null {
  if (before === after) return null;
  const a = before === undefined ? [] : before.replace(/\n$/, "").split("\n");
  const b = after === undefined ? [] : after.replace(/\n$/, "").split("\n");
  const head = [`--- ${before === undefined ? "/dev/null" : path}`, `+++ ${after === undefined ? "/dev/null" : path}`];
  if (a.length * b.length > DIFF_MAX_CELLS) return [...head, `@@ ${a.length} lines -> ${b.length} lines, too large to diff @@`].join("\n");
  // Longest common subsequence, then a walk that emits each line once as kept, removed or added.
  const lcs: Uint32Array[] = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const ops: { op: " " | "-" | "+"; text: string; ai: number; bi: number }[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) ops.push({ op: " ", text: a[i]!, ai: i++, bi: j++ });
    else if (j < b.length && (i >= a.length || lcs[i]![j + 1]! > lcs[i + 1]![j]!)) ops.push({ op: "+", text: b[j]!, ai: i, bi: j++ });
    else ops.push({ op: "-", text: a[i]!, ai: i++, bi: j });
  }
  // Hunks: each change with its context, adjacent ones merged.
  const out = [...head];
  let k = 0;
  while (k < ops.length) {
    if (ops[k]!.op === " ") {
      k++;
      continue;
    }
    const start = Math.max(0, k - DIFF_CONTEXT);
    let end = k;
    for (;;) {
      while (end < ops.length && ops[end]!.op !== " ") end++;
      let gap = end;
      while (gap < ops.length && ops[gap]!.op === " ") gap++;
      if (gap < ops.length && gap - end <= DIFF_CONTEXT * 2) {
        end = gap;
        continue;
      }
      end = Math.min(ops.length, end + DIFF_CONTEXT);
      break;
    }
    const hunk = ops.slice(start, end);
    const aLen = hunk.filter((o) => o.op !== "+").length;
    const bLen = hunk.filter((o) => o.op !== "-").length;
    out.push(`@@ -${hunk[0]!.ai + (aLen > 0 ? 1 : 0)},${aLen} +${hunk[0]!.bi + (bLen > 0 ? 1 : 0)},${bLen} @@`, ...hunk.map((o) => `${o.op}${o.text}`));
    k = end;
  }
  return out.join("\n");
}

/**
 * The diff the model made to the seeded files: the version the seed loaded as
 * against the files the run ended with. Null when the run was not seeded or
 * changed nothing. The base is the run's first version, and is said to be
 * unverified when it does not hash to the seed (the model saved before the
 * seed first loaded).
 */
export function seedDiffOf(runDir: string, seed: { hash: string } | undefined): string | null {
  if (seed === undefined) return null;
  const program = join(runDir, PROGRAM_DIR);
  const base = filesUnder(join(program, "deploys", "1"));
  const now = filesUnder(join(program, "files"));
  now.delete(MEMORY_FILE);
  if (base.size === 0) return null;
  const verified = seedHash([...base].map(([path, content]) => ({ path, content }))) === seed.hash;
  const paths = [...new Set([...base.keys(), ...now.keys()])].sort();
  const parts = paths.map((p) => unifiedDiff(p, base.get(p), now.get(p))).filter((d): d is string => d !== null);
  if (parts.length === 0) return null;
  return [...(verified ? [] : ["(the run's first version does not hash to the seed: the model saved before the seed loaded, so this is against that version)"]), ...parts].join("\n");
}

/** One run's evidence, read off its directory. */
export function readRunEvidence(runDir: string, o: EvidenceOptions): RunEvidence {
  const meta = readJson(join(runDir, "meta.json"));
  const config = obj(meta["config"]);
  const seed = obj(config["seed"]);
  const records = readTrajectory(runDir);
  return {
    scenario: o.scenario,
    subject: o.subject,
    runId: str(config["runId"]) ?? basename(runDir),
    score: o.score,
    termination: terminationOf(meta),
    deaths: deathLines(records),
    signatures: signatureCounts(records, o.routines),
    console: lastConsole(records),
    starts: routineTimeline(records),
    seedDiff: seedDiffOf(runDir, typeof seed["hash"] === "string" ? { hash: seed["hash"] } : undefined),
  };
}
