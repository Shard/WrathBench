#!/usr/bin/env bun
/**
 * `bun wb inspect audit <run-id>`: one run's module audit log, as counts or as
 * its last few matching records, without a token or a file name ever printed.
 *
 *   bun infra/inspect-audit.ts [--k8s] <run-id>                  counts per kind, op or opcode, and status
 *   bun infra/inspect-audit.ts [--k8s] <run-id> --op X[,Y…] [--status S] [--last N]
 *                                                               the newest matching records
 *   bun infra/inspect-audit.ts [--k8s] <run-id> --summary --op X[,Y…]
 *                                                               the counts of those ops alone: verdicts by op
 *   bun infra/inspect-audit.ts [--k8s] <run-id>~<Name> …         a fan-out run's one character (or --character Name)
 *   common: [--since D] [--until D] [--top N] [--width N]
 *   offline: --audit-dir DIR [--runs-dir DIR]                    a copy here, no container
 *   bun infra/inspect-audit.ts [--k8s] --smoke <name> …          a smoke's sessions instead of a run's
 *                                                               (every smoke names them smokeToken's way, infra/smoke/lib/session.ts)
 *
 * The module names a session's files by a fingerprint of its token
 * (`tokenFingerprint`; wrath-mcp/module/PROTOCOL.md, "Audit log"), and names
 * them by the token itself before that. The token lives in the run's
 * meta.json on the runs volume, while the files live in the worldserver's
 * logs. So the token is read here from meta.json (the runner pod's on the
 * cluster, `data/runs/` under compose), never printed, and handed on stdin,
 * with its fingerprint, to `infra/inspect-audit.pl` running where the files
 * are: `kubectl exec` into the worldserver with `--k8s` (wb passes it on the
 * cluster), `docker compose exec` into compose's otherwise. The script reduces
 * the log there and prints no name; what comes back is struck again here
 * before it is shown.
 *
 * A fan-out run (one agent, several characters, `sessions/<Character>/`)
 * has a session per character, each with its own token, and its meta.json's
 * `config.token` names none of them: the tokens are in the run directory's
 * `roster.json` (runner/src/fanout-run.ts). So a run with a roster is read
 * from it instead, every character's sessions at once the way a smoke's are
 * (`M`), each record naming its character, or one character's alone. The
 * default read is every byte of every character's files, reduced in the
 * worldserver container: what crosses the wire is counts, or `--last` records
 * of at most `--width`x4 bytes each.
 *
 * A smoke has no meta.json: `smokeToken` records each session it mints, by
 * fingerprint, in the smoke-session ledger on the same runs volume
 * (`infra/smoke/lib/session.ts`), and `--smoke` reads the ledger for the
 * smoke's fingerprints, plus the smoke's token prefix for files from before
 * fingerprints.
 *
 * When a session has no files, the oldest day file left in the directory
 * (anyone's, as the reducer reports it) tells retention from absence:
 * retention deletes oldest first (infra/chart/wrathbench/files/log-retention.pl),
 * so a directory that still holds a day from before the run began has had
 * nothing of the run's deleted, and its files were never written.
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tokenFingerprint } from "@wrathbench/mcp/module-auth";
import { cap, fmtBytes, iso, MIN_TOKEN_LENGTH, parseRunArg, parseSince, REDACTED } from "./inspect-run";
import { SMOKE_SESSION_NAME, SMOKE_SESSIONS_NAME, smokeFingerprints } from "./smoke/lib/session";

const REPO_ROOT = resolve(import.meta.dir, "..");
const SCRIPT = join(import.meta.dir, "inspect-audit.pl");
const COMPOSE_FILE = join(REPO_ROOT, "infra", "compose.yml");
const DEFAULT_TOP = 40;
const DEFAULT_WIDTH = 200;
/** runner/src/fanout-run.ts `ROSTER_FILE`: a fan-out run's characters and their tokens, never printed. */
export const ROSTER_FILE = "roster.json";
/** inspect-run.ts's `CHARACTER_NAME`: a fan-out character's name as its `sessions/` directory spells it. */
const CHARACTER_NAME = /^[A-Za-z]+$/;
const RETENTION = "infra/chart/wrathbench/files/log-retention.pl";

export const USAGE = `usage: bun infra/inspect-audit.ts [--k8s] <run-id>[~<Name>] [--character Name] | --smoke <name> [--op X[,Y…] [--status S] [--last N | --summary]] [--since D] [--until D] [--top N] [--width N]
       offline: --audit-dir DIR [--runs-dir DIR]
D is 90s, 30m, 2h, 1d, epoch ms or ISO; with no --op, or with --summary, it prints counts
a fan-out run reads every character's sessions (their tokens from its roster.json), or one's with <run-id>~<Name> or --character Name
--smoke <name> reads the sessions of bun wb smoke <name> (from the smoke-session ledger), not a run's (no meta.json; --since narrows to one run);
  a smoke with several sessions is read one session name at a time (group-a, group-b, mail-r, party-entry-party1, death-recovery-priest)`;

export interface AuditArgs {
  /** The run, or for --smoke the label `smoke-<name>`, as printed. */
  runId: string;
  /** --smoke: the smoke's name (and role), as in the tokens `smokeToken` gives its sessions, `smoke-<name>-<uuid>`. */
  smoke: string | null;
  /** A fan-out run's one character (`<run-id>~<Name>` or --character), or null for all of them. */
  character: string | null;
  target: "k8s" | "compose" | "dir";
  op: string | null;
  status: string | null;
  /** Counts rather than records, of the --op filter's matches. */
  summary: boolean;
  since: number | null;
  until: number | null;
  last: number;
  top: number;
  width: number;
  auditDir: string | null;
  runsDir: string;
}

export function parseArgs(argv: readonly string[], now: number): AuditArgs | { error: string } {
  let target: AuditArgs["target"] = "compose";
  const positional: string[] = [];
  const v = new Map<string, string>();
  const valued = new Set(["--op", "--status", "--since", "--until", "--last", "--top", "--width", "--audit-dir", "--runs-dir", "--smoke", "--character"]);
  let summary = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--k8s") target = "k8s";
    else if (a === "--summary") summary = true;
    else if (valued.has(a)) {
      const val = argv[++i];
      if (val === undefined) return { error: `${a} needs a value` };
      v.set(a, val);
    } else if (a.startsWith("-")) return { error: `unknown flag ${a}` };
    else positional.push(a);
  }
  const smoke = v.get("--smoke") ?? null;
  let runId: string | null = null;
  let character = v.get("--character") ?? null;
  if (character !== null && !CHARACTER_NAME.test(character)) return { error: "--character is a fan-out character's name, letters only (Alfa)" };
  if (smoke !== null) {
    if (!SMOKE_SESSION_NAME.test(smoke)) return { error: "--smoke is a smoke's name, as bun wb smoke takes it (edge-drop, quest-accept-status), or a name and role (group-a)" };
    if (positional.length > 0) return { error: "--smoke reads a smoke's sessions, not a run's: no run id with it" };
    if (character !== null) return { error: "--character narrows a fan-out run, not a smoke" };
  } else {
    // A run id, or a fan-out character's session id, `<run-id>~<Name>`.
    const parsed = positional.length === 1 ? parseRunArg(positional[0]!) : null;
    if (parsed === null) return { error: positional.length === 0 ? "a run id is needed" : `not one run id: ${positional.join(" ")}` };
    if (parsed.character !== null && character !== null && parsed.character !== character) return { error: `${positional[0]} names ${parsed.character}, --character ${character}` };
    runId = parsed.runId;
    character = parsed.character ?? character;
  }
  const num = (flag: string, dflt: number, min: number, max: number): number | null => {
    const raw = v.get(flag);
    if (raw === undefined) return dflt;
    const n = Number(raw);
    return Number.isInteger(n) && n >= min && n <= max ? n : null;
  };
  const last = num("--last", 20, 1, 1000);
  const top = num("--top", DEFAULT_TOP, 1, 10_000);
  const width = num("--width", DEFAULT_WIDTH, 80, 100_000);
  if (last === null || top === null || width === null) return { error: "--last is 1..1000, --top 1..10000, --width 80 or more" };
  const op = v.get("--op");
  if (op !== undefined && !/^[A-Za-z0-9_]+(,[A-Za-z0-9_]+)*$/.test(op)) return { error: "--op is a name like move_to or WB_MOVE_RESULT, or several joined by commas" };
  const st = v.get("--status");
  if (st !== undefined && !/^[A-Za-z0-9_]+$/.test(st)) return { error: "--status is a bare name like arrived" };
  if (st !== undefined && op === undefined) return { error: "--status filters the records of an --op" };
  let since: number | null = null;
  let until: number | null = null;
  try {
    if (v.has("--since")) since = parseSince(v.get("--since")!, now);
    if (v.has("--until")) until = parseSince(v.get("--until")!, now);
  } catch (e) {
    return { error: (e as Error).message.replace("--since", v.has("--until") ? "--since/--until" : "--since") };
  }
  const auditDir = v.get("--audit-dir") ?? null;
  if (auditDir !== null) target = "dir";
  return {
    runId: smoke !== null ? `smoke-${smoke}` : runId!,
    smoke,
    character,
    target,
    op: op ?? null,
    status: st ?? null,
    summary: summary || op === undefined,
    since,
    until,
    last,
    top,
    width,
    auditDir,
    runsDir: v.get("--runs-dir") ?? join(REPO_ROOT, "data", "runs"),
  };
}

/** What `inspect-audit.pl` printed, parsed. */
export interface Reduced {
  files: number;
  bytes: number;
  records: number;
  first: number | null;
  last: number | null;
  counts: { kind: string; name: string; status: string; n: number }[];
  matched: number | null;
  lines: string[];
  /** Per F line on the reducer's stdin, in that order: its files and their bytes. */
  stems: { files: number; bytes: number }[];
  /** The oldest day any day file in the audit directory is dated (`YYYY-MM-DD`), whoever's; null when it has none. */
  oldestDay: string | null;
}

function parseReduced(text: string): Reduced {
  const r: Reduced = { files: 0, bytes: 0, records: 0, first: null, last: null, counts: [], matched: null, lines: [], stems: [], oldestDay: null };
  const num = (s: string | undefined): number | null => (s === undefined || s === "-" ? null : Number(s));
  for (const line of text.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const tag = line.slice(0, tab);
    const rest = line.slice(tab + 1);
    const f = rest.split("\t");
    if (tag === "F") {
      r.files = num(f[0]) ?? 0;
      r.bytes = num(f[1]) ?? 0;
    } else if (tag === "R") {
      r.records = num(f[0]) ?? 0;
      r.first = num(f[1]);
      r.last = num(f[2]);
    } else if (tag === "C" && f.length === 4) r.counts.push({ kind: f[0]!, name: f[1]!, status: f[2]!, n: Number(f[3]) });
    else if (tag === "M") r.matched = num(f[0]);
    else if (tag === "L") r.lines.push(rest);
    else if (tag === "S" && f.length === 3) r.stems[Number(f[0])] = { files: num(f[1]) ?? 0, bytes: num(f[2]) ?? 0 };
    else if (tag === "O" && /^\d{4}-\d\d-\d\d$/.test(f[0] ?? "")) r.oldestDay = f[0]!;
  }
  return r;
}

/** Strike the token (when there is one worth striking; for --smoke, every one of the smoke's) and any session field, whatever came back. */
export function scrubAudit(text: string, token: string | RegExp | null): string {
  const struck = token === null ? text : text.replaceAll(token, REDACTED);
  return struck.replace(/"session":"[^"]*"/g, `"session":"${REDACTED}"`);
}

function clockMs(ts: number): string {
  return new Date(ts).toISOString().slice(5, 23).replace("T", " ");
}

function span(r: Reduced): string {
  if (r.first === null || r.last === null) return "no records";
  return `${r.records} records, ${clockMs(r.first)} → ${clockMs(r.last)} UTC`;
}

const RECORD = /^\{"ts":(\d+),"session":"[^"]*","kind":"([^"]*)","payload":(.*)$/;

/** What the host asked the reducer for, beyond the arguments: a fan-out run's characters, each with its F lines' indexes, and when the run began and ended (meta.json's). */
export interface Asked {
  characters: { name: string; stems: number[] }[] | null;
  startedAt: number | null;
  endedAt: number | null;
}

const NOTHING_ASKED: Asked = { characters: null, startedAt: null, endedAt: null };

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Why a session has no audit files, as far as the directory can tell.
 * Retention deletes oldest first, by age and then under a size budget, and
 * only ever a file a rule proves closed, which every past day's is; a day
 * file is written only on its day. So the oldest day file left in the
 * directory, anyone's, is how far back retention has reached: one dated
 * before the run's first day means it took none of the run's, which were
 * never written; a run that ended before that day had all of its taken. In
 * between (the run began before it and went on past it, or is still going)
 * nothing is proven: it may have written only on days retention took, or
 * never. Offline, the directory is the copy, and so is its oldest day.
 */
export function absence(a: AuditArgs, oldestDay: string | null, times: Pick<Asked, "startedAt" | "endedAt">): string {
  const policy = `retention deletes oldest first under a size budget, ${RETENTION}`;
  const where = a.target === "dir" ? "the copied audit directory" : "the audit directory";
  if (oldestDay === null) return `not present (${where} holds no day file at all; ${policy}), or never written`;
  const firstDay = times.startedAt === null ? null : utcDay(Math.max(times.startedAt, a.since ?? 0));
  const inWindow = a.since !== null || a.until !== null ? " in this window" : "";
  if (firstDay !== null && oldestDay < firstDay) {
    return `never written${inWindow}: ${where} still holds a day file from ${oldestDay}, before ${firstDay}, and ${policy}`;
  }
  if (times.endedAt !== null && utcDay(times.endedAt) < oldestDay) {
    return `not present: deleted by retention (${policy}): ${where} holds no day file from before ${oldestDay}, and this run ended ${utcDay(times.endedAt)}`;
  }
  const dates = firstDay === null ? "" : `; this run began ${firstDay}`;
  return `not present: ${where} holds no day file from before ${oldestDay}${dates}, so retention took whatever it wrote before then (${policy}), or it never wrote`;
}

/** A fan-out run's line per character: its files and their bytes, or why it has none. */
function characterLines(a: AuditArgs, r: Reduced, asked: Asked, onlyAbsent: boolean): string[] {
  if (asked.characters === null) return [];
  const width = Math.max(...asked.characters.map((c) => c.name.length));
  const lines: string[] = [];
  for (const c of asked.characters) {
    const files = c.stems.reduce((n, i) => n + (r.stems[i]?.files ?? 0), 0);
    const bytes = c.stems.reduce((n, i) => n + (r.stems[i]?.bytes ?? 0), 0);
    if (files > 0 && !onlyAbsent) lines.push(`  ${c.name.padEnd(width)}  ${files} file(s), ${fmtBytes(bytes)}`);
    else if (files === 0) lines.push(`  ${c.name.padEnd(width)}  no files: ${absence(a, r.oldestDay, asked)}`);
  }
  return lines;
}

/** The line for a read that found no files at all, one session's or a smoke's. */
function noFilesLine(a: AuditArgs, r: Reduced, asked: Asked): string {
  if (a.smoke !== null) return `  no audit files for this smoke's sessions: none in the smoke-session ledger, or ${absence(a, r.oldestDay, NOTHING_ASKED)}`;
  return `  no audit files for this ${asked.characters !== null ? "character's" : "run's"} session: ${absence(a, r.oldestDay, asked)}`;
}

/** Retention's reach into a run that has files: the days before the oldest one left are gone. */
function retentionNote(a: AuditArgs, r: Reduced, asked: Asked): string[] {
  if (asked.startedAt === null || r.oldestDay === null || a.since !== null) return [];
  const began = utcDay(asked.startedAt);
  return r.oldestDay > began ? [`  retention has left no day file from before ${r.oldestDay}; this run began ${began}, so any of its days before that are gone`] : [];
}

export function formatReduced(a: AuditArgs, r: Reduced, token: string | RegExp | null, asked: Asked = NOTHING_ASKED): string[] {
  const out: string[] = [];
  const window = `${a.since === null ? "" : ` since ${iso(a.since)}`}${a.until === null ? "" : ` until ${iso(a.until)}`}`;
  const filter = a.op === null ? "" : `op ${a.op}${a.status !== null ? `, status ${a.status}` : ""}`;
  const label = a.character !== null ? `${a.runId}~${a.character}` : a.runId;
  const who = asked.characters === null ? "" : asked.characters.length === 1 ? "" : ` (${asked.characters.length} characters)`;
  // A record's session, as the reducer names it when it read several: the index of its F line, so its character.
  const characterOf = new Map<number, string>();
  const nameWidth = Math.max(0, ...(asked.characters ?? []).map((c) => c.name.length));
  for (const c of asked.characters ?? []) for (const i of c.stems) characterOf.set(i, c.name.padEnd(nameWidth));
  if (a.summary) {
    const matches = a.op === null ? "" : ` · ${r.matched ?? 0} match ${filter}`;
    out.push(`audit ${label}${who}${window}: ${r.files} file(s), ${fmtBytes(r.bytes)}, ${span(r)}${matches}`);
    if (r.files === 0) {
      out.push(...(asked.characters !== null && asked.characters.length > 1 ? characterLines(a, r, asked, false) : [noFilesLine(a, r, asked)]));
      return out;
    }
    if (asked.characters !== null && asked.characters.length > 1) out.push(...characterLines(a, r, asked, false));
    out.push(...retentionNote(a, r, asked));
    const rows = [...r.counts].sort((x, y) => y.n - x.n || x.kind.localeCompare(y.kind) || x.name.localeCompare(y.name));
    out.push(`  ${"count".padStart(10)}  ${"kind".padEnd(7)} ${"op / opcode".padEnd(32)} status`);
    for (const c of rows.slice(0, a.top)) out.push(cap(`  ${String(c.n).padStart(10)}  ${c.kind.padEnd(7)} ${c.name.padEnd(32)} ${c.status}`, a.width));
    if (rows.length > a.top) out.push(`  (${a.top} of ${rows.length} rows; --top N for more)`);
    // The header names only what was asked for (a run id, or a smoke's label, which the smoke strike would hit).
    return [out[0]!, ...out.slice(1).map((l) => scrubAudit(l, token))];
  }
  out.push(`audit ${label}${who}${window}: ${r.matched ?? 0} record(s) match ${filter}, of ${r.records} in ${r.files} file(s); the last ${r.lines.length}, oldest first, UTC`);
  if (asked.characters !== null && asked.characters.length > 1) out.push(...characterLines(a, r, asked, true));
  else if (r.files === 0) out.push(noFilesLine(a, r, asked));
  for (const raw of r.lines) {
    const at = /^\{"ts":\d+,"session":"\[s(\d+)\]"/.exec(raw);
    const character = at === null ? undefined : characterOf.get(Number(at[1]));
    const line = scrubAudit(raw, token);
    const m = RECORD.exec(line);
    if (m === null) {
      out.push(cap(line, a.width));
      continue;
    }
    const payload = m[3]!.endsWith("}}") ? m[3]!.slice(0, -1) : m[3]!;
    const st = /"status":"([A-Za-z0-9_]+)"/.exec(payload.slice(0, 400))?.[1] ?? "-";
    const name = /"(?:op|opcode)":"([A-Za-z0-9_]+)"/.exec(payload.slice(0, 200))?.[1] ?? "?";
    out.push(cap(`${clockMs(Number(m[1]))}  ${character !== undefined ? `${character}  ` : ""}${m[2]}  ${name}  ${st}  ${payload}`, a.width));
  }
  return out;
}

/** The token from a meta.json document, or why there is none. */
export function tokenOf(metaText: string): string | { error: string } {
  let meta: unknown;
  try {
    meta = JSON.parse(metaText);
  } catch {
    return { error: "its meta.json does not parse" };
  }
  const config = (meta as { config?: { token?: unknown; fanout?: unknown } } | null)?.config;
  // A fan-out run's config.token names no session (runner/src/fanout-run.ts): only its roster's do.
  if (typeof config?.fanout === "object" && config.fanout !== null) return { error: `no session token found for this run: it is a fan-out run, whose characters' tokens are in its ${ROSTER_FILE}, and that is missing or names none` };
  const token = config?.token;
  if (typeof token !== "string" || token === "") return { error: "no session token found for this run: its meta.json names none" };
  return token;
}

/** When a meta.json says the run began and, once it has a verdict, ended; null for what it does not say. */
export function runTimes(metaText: string | null): { startedAt: number | null; endedAt: number | null } {
  if (metaText === null) return { startedAt: null, endedAt: null };
  const ms = (t: unknown): number | null => (typeof t === "number" && Number.isFinite(t) ? t : null);
  try {
    const meta = JSON.parse(metaText) as { startedAt?: unknown; endedAt?: unknown } | null;
    return { startedAt: ms(meta?.startedAt), endedAt: ms(meta?.endedAt) };
  } catch {
    return { startedAt: null, endedAt: null };
  }
}

/** meta.json's `config.token` when it holds one, to strike: at fan-out it names no session, but it is still a secret. */
function metaToken(metaText: string | null): string | null {
  if (metaText === null) return null;
  try {
    const t = (JSON.parse(metaText) as { config?: { token?: unknown } } | null)?.config?.token;
    return typeof t === "string" && t !== "" ? t : null;
  } catch {
    return null;
  }
}

/** A fan-out run's characters and their tokens, from its roster.json's text (runner/src/fanout-run.ts `readRoster`); none when it does not read. Never printed. */
export function rosterOf(text: string): { character: string; token: string }[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: { character: string; token: string }[] = [];
  for (const e of raw as unknown[]) {
    const { character, token } = (e ?? {}) as { character?: unknown; token?: unknown };
    if (typeof character === "string" && CHARACTER_NAME.test(character) && typeof token === "string" && token !== "" && !out.some((o) => o.character === character)) out.push({ character, token });
  }
  return out;
}

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
  env: Readonly<Record<string, string | undefined>>;
}

function k8s(env: Io["env"]): { ns: string; release: string } {
  const pick = (k: string): string => (env[k] !== undefined && env[k] !== "" ? env[k]! : "wrathbench");
  return { ns: pick("WRATHBENCH_K8S_NAMESPACE"), release: pick("WRATHBENCH_K8S_RELEASE") };
}

/** A file of the run directory (meta.json, roster.json), from wherever the run lives; never printed. */
async function readRunFile(a: AuditArgs, io: Io, name: "meta.json" | typeof ROSTER_FILE): Promise<string | null> {
  if (a.target !== "k8s") {
    for (const dir of [join(a.runsDir, a.runId), join(a.runsDir, "archive", a.runId)]) {
      const path = join(dir, name);
      if (existsSync(path)) return readFileSync(path, "utf8");
    }
    return null;
  }
  const { ns, release } = k8s(io.env);
  const p = Bun.spawn(
    [
      "kubectl", "-n", ns, "exec", `deploy/${release}-runner`, "--",
      "sh", "-c", 'cat "data/runs/$1/$2" 2>/dev/null || cat "data/runs/archive/$1/$2" 2>/dev/null', "sh", a.runId, name,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [text, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  return code === 0 && text !== "" ? text : null;
}

/** The smoke-session ledger's text, from the runs volume wherever it is; empty when there is none. */
async function readSmokeLedger(a: AuditArgs, io: Io): Promise<string> {
  if (a.target !== "k8s") {
    const path = join(a.runsDir, SMOKE_SESSIONS_NAME);
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  }
  const { ns, release } = k8s(io.env);
  const p = Bun.spawn(
    ["kubectl", "-n", ns, "exec", `deploy/${release}-runner`, "--", "sh", "-c", `cat "data/runs/${SMOKE_SESSIONS_NAME}" 2>/dev/null || true`],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [text] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  return text;
}

/**
 * What the reducer reads on stdin for one run's session: its token, to strike
 * and for its token-named files from before fingerprints, then its
 * fingerprint. The token-named stem goes first, so on the day of the upgrade
 * its older file is read before the newer.
 */
export function runStdin(token: string): string[] {
  return [`T ${token}`, `F ${token.replace(/[^A-Za-z0-9_-]/g, "_")}`, `F ${tokenFingerprint(token)}`];
}

/**
 * What the reducer reads on stdin for a fan-out run's characters: several
 * sessions, every token the run holds to strike (a narrowed read's record can
 * name a sibling's), and the fingerprints of the characters read, in their
 * order, so the reducer's per-line counts and its records' `[s<n>]` name
 * them. Fan-out came after fingerprints, so there are no token-named files.
 */
export function fanoutStdin(entries: readonly { token: string }[], strike: readonly string[]): string[] {
  return ["M", ...strike.map((t) => `T ${t}`), ...entries.map((e) => `F ${tokenFingerprint(e.token)}`)];
}

/** What the reducer reads on stdin for a smoke's sessions: several, its ledger's fingerprints, and its token prefix from before them. */
export function smokeStdin(smoke: string, ledger: string): string[] {
  return ["M", `P smoke-${smoke}-`, ...smokeFingerprints(ledger, smoke).map((f) => `F ${f}`)];
}

function reducerArgv(a: AuditArgs, io: Io): { argv: string[]; env?: Record<string, string> } {
  const script = readFileSync(SCRIPT, "utf8");
  const args = [a.summary ? "summary" : "records", a.op ?? "-", a.status ?? "-", a.since === null ? "-" : String(Math.floor(a.since)), a.until === null ? "-" : String(Math.floor(a.until)), String(a.last), String(Math.max(600, a.width * 4))];
  if (a.target === "dir") return { argv: ["perl", "-e", script, ...args], env: { WB_AUDIT_DIR: resolve(a.auditDir!) } };
  if (a.target === "k8s") {
    const { ns, release } = k8s(io.env);
    return { argv: ["kubectl", "-n", ns, "exec", "-i", `deploy/${release}-worldserver`, "-c", "worldserver", "--", "perl", "-e", script, ...args] };
  }
  return { argv: ["docker", "compose", "-f", COMPOSE_FILE, "exec", "-T", "worldserver", "perl", "-e", script, ...args] };
}

export async function run(argv: readonly string[], io: Io, now = Date.now()): Promise<number> {
  if (argv.includes("-h") || argv.includes("--help")) {
    io.out(USAGE);
    return 0;
  }
  const a = parseArgs(argv, now);
  if ("error" in a) {
    io.err(`inspect audit: ${a.error}\n${USAGE}`);
    return 2;
  }
  // A smoke's sessions: the reducer gets their fingerprints from the ledger
  // and the tokens' fixed prefix for older files. A record can name a sibling
  // session's token, so every smoke token is struck, not only this smoke's.
  if (a.smoke !== null) return reduce(a, io, smokeStdin(a.smoke, await readSmokeLedger(a, io)), /smoke-[A-Za-z0-9_-]+/g);
  const where = a.target === "k8s" ? " in the runner pod" : ` under ${a.runsDir}`;
  const [metaText, rosterText] = await Promise.all([readRunFile(a, io, "meta.json"), readRunFile(a, io, ROSTER_FILE)]);
  const times = runTimes(metaText);
  // A fan-out run: every character's session, or the one asked for, from the roster.
  const roster = rosterText === null ? [] : rosterOf(rosterText);
  if (roster.length > 0) {
    const entries = a.character === null ? roster : roster.filter((e) => e.character === a.character);
    if (entries.length === 0) {
      io.err(`inspect audit: ${a.runId} has no character ${a.character}; its ${ROSTER_FILE} names ${roster.map((e) => e.character).join(", ")}`);
      return 1;
    }
    // Every token the run holds is struck, the narrowed-away characters' and
    // meta.json's unleased one included: a record can name a sibling's.
    const secrets = [...roster.map((e) => e.token), metaToken(metaText)].filter((t): t is string => t !== null && t.length >= MIN_TOKEN_LENGTH && t !== a.runId);
    const asked: Asked = { characters: entries.map((e, i) => ({ name: e.character, stems: [i] })), ...times };
    return reduce(a, io, fanoutStdin(entries, secrets), tokenPattern(secrets), asked);
  }
  if (a.character !== null) {
    io.err(`inspect audit: ${a.runId}~${a.character}: no session token found for this character: ${rosterText === null ? `the run has no ${ROSTER_FILE}${where} (not a fan-out run, or not one any more)` : `its ${ROSTER_FILE} names no character with a token`}`);
    return 1;
  }
  if (metaText === null) {
    io.err(`inspect audit: no meta.json for ${a.runId}${where}`);
    return 1;
  }
  const token = tokenOf(metaText);
  if (typeof token !== "string") {
    io.err(`inspect audit: ${a.runId}: ${token.error}`);
    return 1;
  }
  // What to strike from the output: the token, unless it is a pre-hardening run id the output names anyway.
  const strikable = token.length >= MIN_TOKEN_LENGTH && token !== a.runId ? token : null;
  return reduce(a, io, runStdin(token), strikable, { characters: null, ...times });
}

/** One pattern that strikes every one of these tokens, or null for none. */
function tokenPattern(tokens: readonly string[]): RegExp | null {
  if (tokens.length === 0) return null;
  return new RegExp(tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
}

/** The reducer, with the sessions to read (and the token to strike) on its stdin, and what it found, struck. */
async function reduce(a: AuditArgs, io: Io, stdin: readonly string[], strikable: string | RegExp | null, asked: Asked = NOTHING_ASKED): Promise<number> {
  const plan = reducerArgv(a, io);
  const p = Bun.spawn(plan.argv, {
    stdin: new TextEncoder().encode(`${stdin.join("\n")}\n`),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...io.env, ...(plan.env ?? {}) },
  });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  for (const line of stderr.split("\n").filter((l) => l !== "")) io.err(cap(scrubAudit(line, strikable), 400));
  if (code !== 0) {
    io.err(`inspect audit: the reducer exited ${code}`);
    return code;
  }
  for (const line of formatReduced(a, parseReduced(stdout), strikable, asked)) io.out(line);
  return 0;
}

if (import.meta.main) {
  process.exit(await run(Bun.argv.slice(2), { out: (l) => console.log(l), err: (l) => console.error(l), env: process.env }));
}
