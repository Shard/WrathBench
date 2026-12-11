/**
 * The checks a module must pass before any run is spent on it: a program for
 * a probe run's workspace (`seed.ts`), screened for shape, capability and
 * generality, then loaded for real.
 *
 * A module is meant to be a generic engine a weak model can start, read and
 * change, never a script for one scenario. Breadth of scenarios and a split
 * the proposer never sees are the real guard against overfitting; these
 * rules are the cheap one in front of them, refusing the plain ways a module
 * can carry a scenario in it (ids, coordinates, a branch on where it stands,
 * names out of the game, a suite's own words) or reach past what the model's
 * own code is for. Each rule answers with a plain reason a proposer can act
 * on, naming the file, the line and the text.
 *
 * The rules, in order (`MODULE_RULES`):
 *
 *  - files: at most `MODULE_CAPS.files` TypeScript files at plain relative
 *    paths, `main.ts` among them, within the per-file and total character
 *    caps (`seedShapeRefusal`, the launch's own shape check). Over the
 *    round's smaller target is a note, not a failure.
 *  - hash: a manifest's hash is the files' (`seedHash`).
 *  - usage: `main.ts` opens with a comment of at most
 *    `MODULE_CAPS.usageChars` characters saying what each routine does.
 *  - exports: `main.ts` exports exactly the manifest's routines.
 *  - entry: the manifest's entry routine is one of them.
 *  - imports: every import a file makes at run time is one of the module's
 *    own files by a relative path. The SDK is ambient, so a type-only import
 *    of it is all a module needs, and the transpiler drops that one.
 *  - capability: no `eval`, `Function`, dynamic `import(…)`, `process`,
 *    `Bun`, `fetch` or `require` as a free name, and no write to
 *    `globalThis`.
 *  - ids: at most `MODULE_CAPS.idLiterals` integer literals in id position.
 *  - coordinates: none written in.
 *  - location: no branch on the map, zone or area against a literal.
 *  - names: no string literal that is a creature's, an NPC's, a quest's or a
 *    zone's title in the reference bundle.
 *  - name-budget: at most `MODULE_CAPS.nameBudget` other literals that are a
 *    bundle title, spells and the SDK's own words aside.
 *  - leakage: no literal carrying a suite scenario's id, its fixture's name
 *    or a distinctive word of its objective.
 *  - character-names: no character name written in.
 *  - load: the module loads in a real sandbox (the runner's own host and
 *    child, the files laid as a seeded launch lays them), version 1 by cause
 *    `carried`, naming the manifest's routines, and its entry routine is
 *    still running, or returned, a moment after it starts.
 *
 * The pinned TypeScript has no in-process compiler API, so the literal rules
 * read a token stream (`module-lex.ts`) and the type of a call's parameter is
 * read off its name: an argument is in id position when the SDK reference
 * names that parameter for an id (`sdkSurface`). These are syntactic
 * approximations, and a reason says what it matched.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, sep } from "node:path";
import type { Database } from "bun:sqlite";
import { MAIN_PATH, Scratchpad, Workspace, type ProgramFact } from "@wrathbench/mcp";
import { API_MD_PATH } from "@wrathbench/sdk";
import type { CampaignDefinition } from "./campaign-def";
import { isValidCharacterName } from "./character-name";
import type { ModuleSuite, SuiteSplit } from "./module-suite";
import { leadingComment, lex, type Token } from "./module-lex";
import { SandboxHost } from "./sandbox/host";
import { SEED_LIMITS, seedEntrySchema, seedHash, seedProgramFiles, seedShapeRefusal, type SeedEntry } from "./seed";
import { PROGRAM_DIR } from "./wake";

/** The checks' own version: a report says which rules it was judged by. */
export const MODULE_CHECKS_VERSION = 1;

/** The caps the rules hold a module to. */
export const MODULE_CAPS = {
  ...SEED_LIMITS,
  /** The round's size target: over it is a note, not a failure. */
  targetChars: 8_000,
  /** The longest `main.ts`'s opening usage comment may be. */
  usageChars: 1_200,
  /** Integer literals in id position a module may carry. */
  idLiterals: 8,
  /** Literals that are a bundle title of no refused kind, spells and SDK words aside. */
  nameBudget: 12,
} as const;

export const MODULE_RULES = [
  "files",
  "hash",
  "usage",
  "exports",
  "entry",
  "imports",
  "capability",
  "ids",
  "coordinates",
  "location",
  "names",
  "name-budget",
  "leakage",
  "character-names",
  "load",
] as const;
export type ModuleRule = (typeof MODULE_RULES)[number];

/** Where in the module a rule found something: a file, a line and the text. */
export interface Finding {
  file: string;
  line: number;
  text: string;
}

export interface RuleResult {
  rule: ModuleRule;
  ok: boolean;
  /** Why it failed, in a sentence a proposer can act on; null when it passed. */
  reason: string | null;
  /** What it counted or refused, where it found it. */
  findings: Finding[];
  /**
   * The failure touches a scenario its proposer is never shown (a literal
   * carrying a word only a held-out scenario has): a report of it would tell
   * the proposer that word belongs to a scenario it cannot see, so it is
   * never sent back.
   */
  withheld?: true;
}

export interface ModuleCheckReport {
  version: number;
  passed: boolean;
  /** A rule failed on something the proposer is never shown (`RuleResult.withheld`): the report is the operator's only. */
  withheld?: true;
  rules: RuleResult[];
  /** What the caps measure. */
  measures: { files: number; chars: number; idLiterals: number; nameMatches: number };
  /** True and worth saying, but no failure: over the size target. */
  notes: string[];
}

/** A module as the checks take it: its files and what its manifest says of them. */
export interface ModuleCandidate {
  files: { path: string; content: string }[];
  /** The routines the manifest lists: `main.ts`'s exports. */
  routines: string[];
  /** The routine the module alone starts, and its argument. */
  entry: SeedEntry | null;
  /** The manifest's memory, when it seeds one. */
  memory?: Record<string, unknown> | null;
  /** The manifest's hash, when it has one yet. */
  hash?: string;
}

/**
 * A suite scenario's words: its id and split from the suite, its fixture and
 * objective from its campaign definition. What the leakage rule refuses in a
 * module, and what a proposer's brief shows of a climb and withholds of a
 * held-out scenario (`module-brief.ts`).
 */
export interface ScenarioWords {
  id: string;
  split: SuiteSplit;
  /** The fixture scenario a staged start applies, when it has one. */
  fixture?: string | undefined;
  objective?: string | undefined;
}

/** What the words need of a scenario's definition. */
export type ScenarioDefinition = Pick<CampaignDefinition, "objective" | "start">;

/**
 * Every scenario of a suite with its words, each definition looked up by its
 * ref (`suiteIssues` takes the same lookup). A scenario whose definition is
 * not found keeps its id and split.
 */
export function scenarioWordsOf(suite: ModuleSuite, definitionOf: (ref: string) => ScenarioDefinition | undefined): ScenarioWords[] {
  return suite.scenarios.map((s) => {
    const def = definitionOf(s.definition);
    const fixture = def !== undefined && typeof def.start === "object" ? def.start.staged : undefined;
    const objective = def?.objective ?? undefined;
    return { id: s.id, split: s.split, ...(fixture !== undefined ? { fixture } : {}), ...(objective !== undefined && objective !== null ? { objective } : {}) };
  });
}

// ------------------------------------------------------------------ titles

/** What a bundle title names, as far as the bundle says. */
export type TitleKind = "npc" | "quest" | "zone" | "spell" | "other";

/** The reference bundle's titles, looked up case-insensitively. */
export interface TitleIndex {
  kindOf(text: string): TitleKind | undefined;
}

/** The kinds the names rule refuses outright. */
const REFUSED_KINDS: ReadonlySet<TitleKind> = new Set(["npc", "quest", "zone"]);
/** Which kind wins when two titles fold to the same text. */
const KIND_RANK: Record<TitleKind, number> = { npc: 4, quest: 4, zone: 4, spell: 2, other: 1 };

/** A title index over a fixed list: a test's, or the bundle's once read. */
export function titleIndexOf(entries: Iterable<readonly [string, TitleKind]>): TitleIndex {
  const map = new Map<string, TitleKind>();
  for (const [title, kind] of entries) {
    const k = title.trim().toLowerCase();
    if (k === "") continue;
    const had = map.get(k);
    if (had === undefined || KIND_RANK[kind] > KIND_RANK[had]) map.set(k, kind);
  }
  return { kindOf: (text) => map.get(text.trim().toLowerCase()) };
}

/**
 * The reference bundle's titles and what each names, from what the bundle
 * keeps of its pages (`wiki/src/bundle.ts`):
 *
 *  - npc and quest: a page whose infobox ids say so (`page_ids`);
 *  - zone: a zone a page's coordinates are given in (`page_coords`), the
 *    bundle's only record of which titles are zones;
 *  - spell: any other page whose opening describes a spell or an ability.
 *    The bundle marks almost no page as a spell, so this reads the page's
 *    first lines; it decides only what the budget counts, never a refusal;
 *  - other: every other title.
 *
 * A redirect's title names what its target names.
 */
export function titleIndexFromBundle(db: Database): TitleIndex {
  const entries: [string, TitleKind][] = [];
  const byTitle = new Map<string, TitleKind>();
  const rows = db
    .query<{ title: string; npc: number; quest: number; typed: number; spell: number }, []>(
      `SELECT p.title AS title,
              EXISTS (SELECT 1 FROM page_ids i WHERE i.page_id = p.id AND i.kind = 'npc') AS npc,
              EXISTS (SELECT 1 FROM page_ids i WHERE i.page_id = p.id AND i.kind = 'quest') AS quest,
              EXISTS (SELECT 1 FROM page_ids i WHERE i.page_id = p.id AND i.kind IN ('item', 'object')) AS typed,
              (lower(substr(p.text, 1, 600)) LIKE '%spell%' OR lower(substr(p.text, 1, 600)) LIKE '%abilit%') AS spell
         FROM pages p`,
    )
    .all();
  for (const r of rows) {
    const kind: TitleKind = r.npc ? "npc" : r.quest ? "quest" : !r.typed && r.spell ? "spell" : "other";
    entries.push([r.title, kind]);
    byTitle.set(r.title, kind);
  }
  for (const z of db.query<{ zone: string }, []>("SELECT DISTINCT zone FROM page_coords WHERE zone IS NOT NULL AND zone != ''").all()) entries.push([z.zone, "zone"]);
  for (const r of db.query<{ source: string; target: string }, []>("SELECT source, target FROM redirects").all()) entries.push([r.source, byTitle.get(r.target) ?? "other"]);
  return titleIndexOf(entries);
}

// --------------------------------------------------------------- SDK surface

/** What the checks read off the SDK: its own words, and its calls' parameter names. */
export interface SdkSurface {
  /** String values the SDK's types name (`"hostile"`, `"unit"`): protocol words, not game names. */
  vocabulary: ReadonlySet<string>;
  /** Each SDK call's parameter names, in order, as its reference states them. */
  params: ReadonlyMap<string, readonly string[]>;
}

/** A parameter list split at its top-level commas, each reduced to its name (undefined for a destructured one). */
function paramNames(list: string): (string | undefined)[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (const c of list) {
    if (c === "{" || c === "[" || c === "(" || c === "<") depth++;
    else if (c === "}" || c === "]" || c === ")" || c === ">") depth--;
    if (c === "," && depth === 0) {
      parts.push(cur);
      cur = "";
    } else cur += c;
  }
  if (cur.trim() !== "") parts.push(cur);
  return parts.map((p) => /^\s*(?:\.\.\.)?([A-Za-z_$][\w$]*)/.exec(p)?.[1]);
}

/** The string literals in a union, read from source: a string beside a `|`. */
function unionStrings(src: string): string[] {
  const t = lex(src);
  const out: string[] = [];
  for (let i = 0; i < t.length; i++) {
    const x = t[i]!;
    if (x.kind !== "str" || typeof x.value !== "string") continue;
    if (t[i - 1]?.text === "|" || t[i + 1]?.text === "|") out.push(x.value);
  }
  return out;
}

/** Every `.ts` file under `dir`. */
function tsFilesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...tsFilesUnder(p));
    else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

/** The surface from the SDK's reference and its type sources. */
export function sdkSurfaceOf(reference: string, sources: readonly string[]): SdkSurface {
  const params = new Map<string, readonly string[]>();
  for (const m of reference.matchAll(/`(?:[A-Za-z_$][\w$]*\.)?([A-Za-z_$][\w$]*)\(([^`]*?)\)(?::|`)/g)) {
    const name = m[1]!;
    if (params.has(name)) continue;
    params.set(name, paramNames(m[2]!).map((p) => p ?? ""));
  }
  const vocabulary = new Set<string>();
  for (const s of sources) for (const w of unionStrings(s)) if (/^[A-Za-z][\w ]{0,39}$/.test(w)) vocabulary.add(w.toLowerCase());
  return { vocabulary, params };
}

let cachedSurface: SdkSurface | undefined;

/** The pinned SDK's surface: `API.md` and the sources beside it. Read once. */
export function sdkSurface(): SdkSurface {
  if (cachedSurface === undefined) {
    const src = join(dirname(API_MD_PATH), "src");
    cachedSurface = sdkSurfaceOf(
      readFileSync(API_MD_PATH, "utf8"),
      tsFilesUnder(src).map((f) => readFileSync(f, "utf8")),
    );
  }
  return cachedSurface;
}

// ------------------------------------------------------------------ helpers

/** The words that mark a name as an id's: the last word of `spellId`, `questEntry`, `map`, `area_id`. */
const ID_WORDS = ["id", "ids", "entry", "entries", "spell", "spells", "quest", "quests", "item", "items", "map", "maps", "zone", "zones", "area", "areas", "guid", "guids"];

/** Whether a name ends in an id word, as a whole word: `id`, `spellId`, `quest_id`, `ITEM_ENTRY`; never `valid` or `void`. */
export function isIdName(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[\s_$]+/)
    .filter((w) => w !== "");
  const last = words[words.length - 1];
  return last !== undefined && ID_WORDS.includes(last.toLowerCase());
}

/** Names whose comparison against a literal branches on where the character is. */
const LOCATION_NAMES = new Set(["map", "mapid", "zone", "zoneid", "area", "areaid"]);

const EQUALITY = new Set(["===", "!==", "==", "!="]);
const COMPARISON = new Set(["===", "!==", "==", "!=", "<", ">", "<=", ">="]);
const ASSIGNMENT = new Set(["=", "+=", "-=", "*=", "/=", "%=", "**=", "<<=", ">>=", ">>>=", "&=", "|=", "^=", "&&=", "||=", "??="]);

/** Free names a module may not use. */
const BANNED_FREE = new Set(["eval", "Function", "process", "Bun", "fetch", "require"]);

/** Calls that write to the object they are handed first. */
const WRITERS = new Set(["assign", "defineProperty", "defineProperties", "setPrototypeOf", "set", "deleteProperty"]);

const isPunct = (t: Token | undefined, text: string): boolean => t !== undefined && t.kind === "punct" && t.text === text;
const isMember = (t: Token[], i: number): boolean => isPunct(t[i - 1], ".") || isPunct(t[i - 1], "?.");

/** Whether the identifier at `i` is an object literal's key (`{ key: …`, `, key: …`), not a reference. */
function isObjectKey(t: Token[], i: number): boolean {
  return isPunct(t[i + 1], ":") && (isPunct(t[i - 1], "{") || isPunct(t[i - 1], ","));
}

/** A numeric literal at `i`, with a unary minus before it folded in: its value and where it starts. */
function numberAt(t: Token[], i: number): { value: number; text: string; start: number } | undefined {
  const x = t[i];
  if (x?.kind !== "num" || typeof x.value !== "number") return undefined;
  if (isPunct(t[i - 1], "-") && !isOperand(t[i - 2])) return { value: -x.value, text: `-${x.text}`, start: i - 1 };
  return { value: x.value, text: x.text, start: i };
}

/** Whether a token ends an operand, so a `-` after it is binary. */
function isOperand(t: Token | undefined): boolean {
  if (t === undefined) return false;
  if (t.kind === "num" || t.kind === "str" || t.kind === "regex") return true;
  if (t.kind === "ident") return !["return", "case", "typeof", "in", "of", "await", "yield", "void", "delete", "throw", "new"].includes(t.text);
  if (t.kind === "tpl") return t.text.endsWith("`");
  return t.text === ")" || t.text === "]" || t.text === "}";
}

const isInteger = (text: string): boolean => /^-?(?:0[xXoObB][0-9a-fA-F_]+|[0-9][0-9_]*)n?$/.test(text);
const isFloatText = (text: string): boolean => /[.eE]/.test(text) && !/^-?0[xX]/.test(text);

/** The identifier a member chain ending just before `end` (exclusive) names last: `a.b.questId` -> `questId`. */
function chainEnd(t: Token[], end: number): string | undefined {
  const x = t[end - 1];
  return x?.kind === "ident" ? x.text : undefined;
}

/** The index of the bracket that closes the one opened at `open`. */
function closing(t: Token[], open: number): number {
  const o = t[open]!.text;
  const c = o === "(" ? ")" : o === "[" ? "]" : "}";
  let depth = 0;
  for (let k = open; k < t.length; k++) {
    if (isPunct(t[k], o)) depth++;
    else if (isPunct(t[k], c) && --depth === 0) return k;
  }
  return t.length;
}

/** The argument index of the token at `i` inside the call whose `(` is at `open`, or -1 when it is nested deeper. */
function argIndex(t: Token[], open: number, i: number): number {
  let depth = 0;
  let arg = 0;
  for (let k = open + 1; k < i; k++) {
    const x = t[k]!;
    if (x.kind !== "punct" && x.kind !== "tpl") continue;
    if (x.text === "(" || x.text === "[" || x.text === "{" || (x.kind === "tpl" && x.text.endsWith("${"))) depth++;
    else if (x.text === ")" || x.text === "]" || x.text === "}" || (x.kind === "tpl" && x.text.startsWith("}") && x.text.endsWith("`"))) depth--;
    else if (x.text === "," && depth === 0) arg++;
  }
  return depth === 0 ? arg : -1;
}

/** The `(` of the innermost call `i` is an argument of, if any. */
function enclosingCall(t: Token[], i: number): number | undefined {
  let depth = 0;
  for (let k = i - 1; k >= 0; k--) {
    const x = t[k]!;
    if (x.kind !== "punct") continue;
    if (x.text === ")" || x.text === "]" || x.text === "}") depth++;
    else if (x.text === "(" || x.text === "[" || x.text === "{") {
      if (depth === 0) return x.text === "(" && t[k - 1]?.kind === "ident" ? k : undefined;
      depth--;
    }
  }
  return undefined;
}

/** The literal text a token carries for the name rules: a string, or a template part trimmed. */
function literalText(x: Token): string | undefined {
  if ((x.kind === "str" || x.kind === "tpl") && typeof x.value === "string") return x.value.trim();
  return undefined;
}

const quote = (s: string): string => JSON.stringify(s.length > 60 ? `${s.slice(0, 57)}...` : s);
const where = (f: Finding): string => `${f.file}:${f.line} ${f.text}`;
const listOf = (fs: readonly Finding[], n = 6): string => `${fs.slice(0, n).map(where).join("; ")}${fs.length > n ? `; and ${fs.length - n} more` : ""}`;

const pass = (rule: ModuleRule, findings: Finding[] = []): RuleResult => ({ rule, ok: true, reason: null, findings });
const fail = (rule: ModuleRule, reason: string, findings: Finding[] = []): RuleResult => ({ rule, ok: false, reason, findings });

// -------------------------------------------------------------------- rules

interface Lexed {
  path: string;
  content: string;
  tokens: Token[];
}

function filesRule(c: ModuleCandidate): RuleResult {
  const why = seedShapeRefusal(c.files);
  return why === null ? pass("files") : fail("files", `the module ${why}`);
}

function hashRule(c: ModuleCandidate): RuleResult {
  if (c.hash === undefined) return pass("hash");
  const h = seedHash(c.files, c.memory ?? undefined);
  return h === c.hash ? pass("hash") : fail("hash", `the files hash to ${h.slice(0, 12)}..., not the manifest's ${c.hash.slice(0, 12)}...`);
}

function usageRule(main: Lexed | undefined): RuleResult {
  if (main === undefined) return fail("usage", `there is no ${MAIN_PATH}`);
  const comment = leadingComment(main.content);
  if (comment === "") return fail("usage", `${MAIN_PATH} must open with a comment saying what each routine does and takes, before any code`);
  if (comment.length > MODULE_CAPS.usageChars) return fail("usage", `${MAIN_PATH}'s opening comment holds ${comment.length} characters, more than ${MODULE_CAPS.usageChars}`);
  return pass("usage");
}

function exportsRule(c: ModuleCandidate, main: Lexed | undefined): RuleResult {
  if (main === undefined) return fail("exports", `there is no ${MAIN_PATH}`);
  if (c.routines.length === 0) return fail("exports", "the manifest lists no routines");
  let exported: string[];
  try {
    exported = new Bun.Transpiler({ loader: "ts" }).scan(main.content).exports;
  } catch (err) {
    return fail("exports", `${MAIN_PATH} does not parse: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
  }
  const want = new Set(c.routines);
  const extra = exported.filter((e) => !want.has(e)).sort();
  const missing = [...want].filter((r) => !exported.includes(r)).sort();
  if (extra.length === 0 && missing.length === 0) return pass("exports");
  const parts: string[] = [];
  if (missing.length > 0) parts.push(`does not export ${missing.join(", ")}, which the manifest lists`);
  if (extra.length > 0) parts.push(`exports ${extra.join(", ")}, which the manifest does not list as routines (export only the routines)`);
  return fail("exports", `${MAIN_PATH} ${parts.join(", and ")}`);
}

function entryRule(c: ModuleCandidate): RuleResult {
  if (c.entry === null) return fail("entry", "the manifest names no entry routine for the module to run by itself");
  const parsed = seedEntrySchema.safeParse(c.entry);
  if (!parsed.success) return fail("entry", "the manifest's entry is not { routine, args? }");
  return c.routines.includes(c.entry.routine) ? pass("entry") : fail("entry", `the entry routine ${c.entry.routine} is not one of the routines (${c.routines.join(", ")})`);
}

/** The candidates a relative specifier from `from` may name, as module paths. */
function importTargets(from: string, spec: string): string[] {
  const base = posix.normalize(posix.join(posix.dirname(from), spec));
  return [base, `${base}.ts`, `${base}/index.ts`];
}

function importsRule(files: Lexed[]): RuleResult {
  const have = new Set(files.map((f) => f.path));
  const scanner = new Bun.Transpiler({ loader: "ts", trimUnusedImports: true });
  const bad: Finding[] = [];
  for (const f of files) {
    let imports: { kind: string; path: string }[];
    try {
      imports = scanner.scanImports(f.content);
    } catch (err) {
      return fail("imports", `${f.path} does not parse: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
    }
    for (const imp of imports) {
      if (imp.kind === "dynamic-import" || imp.kind === "require-call") continue; // the capability rule's
      const relativeSpec = imp.path.startsWith("./") || imp.path.startsWith("../");
      if (relativeSpec && importTargets(f.path, imp.path).some((p) => have.has(p))) continue;
      const line = (lex(f.content).find((x) => x.kind === "str" && x.value === imp.path)?.line) ?? 1;
      bad.push({ file: f.path, line, text: quote(imp.path) });
    }
  }
  return bad.length === 0
    ? pass("imports")
    : fail("imports", `a module imports only its own files, by a relative path (the SDK is ambient: sdk, state, sleep and the rest need no import); these do not: ${listOf(bad)}`, bad);
}

function capabilityRule(files: Lexed[]): RuleResult {
  const bad: Finding[] = [];
  for (const f of files) {
    const t = f.tokens;
    for (let i = 0; i < t.length; i++) {
      const x = t[i]!;
      if (x.kind !== "ident") continue;
      if (x.text === "import" && isPunct(t[i + 1], "(") && !isMember(t, i)) {
        bad.push({ file: f.path, line: x.line, text: "import(...)" });
        continue;
      }
      if (isMember(t, i) || isObjectKey(t, i)) continue;
      if (BANNED_FREE.has(x.text)) {
        bad.push({ file: f.path, line: x.line, text: x.text });
        continue;
      }
      if (x.text !== "globalThis") continue;
      // globalThis.a.b = …, globalThis[k] = …, globalThis.x++ ; and globalThis.Bun or globalThis["fetch"]
      let k = i + 1;
      let first: string | undefined;
      while (k < t.length) {
        if ((isPunct(t[k], ".") || isPunct(t[k], "?.")) && t[k + 1]?.kind === "ident") {
          first ??= t[k + 1]!.text;
          k += 2;
        } else if (isPunct(t[k], "[")) {
          const lit = t[k + 1];
          if (first === undefined && lit !== undefined && lit.kind === "str" && typeof lit.value === "string") first = lit.value;
          k = closing(t, k) + 1;
        } else break;
      }
      const next = t[k];
      const written = next !== undefined && next.kind === "punct" && (ASSIGNMENT.has(next.text) || next.text === "++" || next.text === "--");
      const deleted = t[i - 1]?.kind === "ident" && t[i - 1]!.text === "delete";
      const incremented = isPunct(t[i - 1], "++") || isPunct(t[i - 1], "--");
      const call = enclosingCall(t, i);
      const handed = call !== undefined && WRITERS.has(t[call - 1]!.text) && argIndex(t, call, i) === 0;
      if (written || deleted || incremented || handed) bad.push({ file: f.path, line: x.line, text: "a write to globalThis" });
      else if (first !== undefined && (BANNED_FREE.has(first) || first === "eval")) bad.push({ file: f.path, line: x.line, text: `globalThis.${first}` });
    }
  }
  return bad.length === 0
    ? pass("capability")
    : fail("capability", `a module uses the SDK and its own files only, never eval, Function, a dynamic import, process, Bun, fetch, require, or a write to globalThis; found ${listOf(bad)}`, bad);
}

function idsRule(files: Lexed[], sdk: SdkSurface): RuleResult {
  const found: Finding[] = [];
  for (const f of files) {
    const t = f.tokens;
    for (let i = 0; i < t.length; i++) {
      const n = numberAt(t, i);
      if (n === undefined || !isInteger(n.text)) continue;
      const s = n.start;
      let why: string | undefined;
      // { questId: 123 }
      if (isPunct(t[s - 1], ":") && t[s - 2]?.kind === "ident" && isIdName(t[s - 2]!.text) && (isPunct(t[s - 3], "{") || isPunct(t[s - 3], ","))) why = `${t[s - 2]!.text}: ${n.text}`;
      // x.spellId === 123 ; spellId !== 123
      else if (t[s - 1]?.kind === "punct" && EQUALITY.has(t[s - 1]!.text) && chainEnd(t, s - 1) !== undefined && isIdName(chainEnd(t, s - 1)!)) why = `${chainEnd(t, s - 1)} ${t[s - 1]!.text} ${n.text}`;
      // 123 === x.spellId
      else if (t[i + 1]?.kind === "punct" && EQUALITY.has(t[i + 1]!.text)) {
        let k = i + 2;
        while (t[k]?.kind === "ident" && (isPunct(t[k + 1], ".") || isPunct(t[k + 1], "?."))) k += 2;
        if (t[k]?.kind === "ident" && isIdName(t[k]!.text)) why = `${n.text} ${t[i + 1]!.text} ${t[k]!.text}`;
      }
      // sdk.castSpell(123), state.quest(123): the reference names the parameter for an id
      if (why === undefined) {
        const call = enclosingCall(t, s);
        if (call !== undefined) {
          const fn = t[call - 1]!.text;
          const names = sdk.params.get(fn);
          const at = argIndex(t, call, s);
          const param = names !== undefined && at >= 0 ? names[at] : undefined;
          if (param !== undefined && param !== "" && isIdName(param) && isMember(t, call - 1)) why = `${fn}(…${n.text}…), its ${param}`;
        }
      }
      if (why !== undefined) found.push({ file: f.path, line: t[i]!.line, text: why });
    }
  }
  return found.length <= MODULE_CAPS.idLiterals
    ? pass("ids", found)
    : fail("ids", `${found.length} integer literals sit where an id goes, more than ${MODULE_CAPS.idLiterals}: find what you need in state by what it is (its role, its name pattern, the quest log) rather than naming it by id: ${listOf(found)}`, found);
}

function coordinatesRule(files: Lexed[]): RuleResult {
  const found: Finding[] = [];
  for (const f of files) {
    const t = f.tokens;
    for (let i = 0; i < t.length; i++) {
      const x = t[i]!;
      if (isPunct(x, "{")) {
        // An object literal with numeric x and y at its own level.
        const end = closing(t, i);
        const keys = new Set<string>();
        let depth = 0;
        for (let k = i + 1; k < end; k++) {
          const y = t[k]!;
          if (y.kind === "punct" && (y.text === "{" || y.text === "(" || y.text === "[")) depth++;
          else if (y.kind === "punct" && (y.text === "}" || y.text === ")" || y.text === "]")) depth--;
          else if (depth === 0 && y.kind === "ident" && (y.text === "x" || y.text === "y") && isPunct(t[k + 1], ":") && (isPunct(t[k - 1], "{") || isPunct(t[k - 1], ","))) {
            const n = numberAt(t, k + 2) ?? numberAt(t, k + 3);
            const after = n === undefined ? undefined : t[n.start + (n.text.startsWith("-") ? 2 : 1)];
            if (n !== undefined && (isPunct(after, ",") || isPunct(after, "}"))) keys.add(y.text);
          }
        }
        if (keys.has("x") && keys.has("y")) found.push({ file: f.path, line: x.line, text: "an object literal with numeric x and y" });
      } else if (isPunct(x, "[") && !isOperand(t[i - 1])) {
        // An array literal of three or more float literals.
        const end = closing(t, i);
        let floats = 0;
        let depth = 0;
        for (let k = i + 1; k < end; k++) {
          const y = t[k]!;
          if (y.kind === "punct" && (y.text === "{" || y.text === "(" || y.text === "[")) depth++;
          else if (y.kind === "punct" && (y.text === "}" || y.text === ")" || y.text === "]")) depth--;
          else if (depth === 0 && y.kind === "num" && isFloatText(y.text)) floats++;
        }
        if (floats >= 3) found.push({ file: f.path, line: x.line, text: `an array of ${floats} float literals` });
      }
    }
  }
  return found.length === 0
    ? pass("coordinates")
    : fail("coordinates", `a module carries no coordinates: find places from state (a unit, the corpse, the graveyard, a quest's area) rather than writing them in: ${listOf(found)}`, found);
}

function locationRule(files: Lexed[]): RuleResult {
  const found: Finding[] = [];
  const isLiteral = (x: Token | undefined): boolean => x !== undefined && (x.kind === "num" || x.kind === "str");
  for (const f of files) {
    const t = f.tokens;
    for (let i = 0; i < t.length; i++) {
      const x = t[i]!;
      if (x.kind !== "ident" || !LOCATION_NAMES.has(x.text.toLowerCase()) || !isMember(t, i)) continue;
      const op = t[i + 1];
      const rhs = isPunct(t[i + 2], "-") ? t[i + 3] : t[i + 2];
      if (op?.kind === "punct" && COMPARISON.has(op.text) && isLiteral(rhs)) {
        found.push({ file: f.path, line: x.line, text: `.${x.text} ${op.text} ${rhs!.text}` });
        continue;
      }
      // 0 === state.self.map
      let k = i - 1;
      while (k > 0 && (isPunct(t[k], ".") || isPunct(t[k], "?.")) && t[k - 1]?.kind === "ident") k -= 2;
      const before = t[k];
      if (before?.kind === "punct" && COMPARISON.has(before.text) && isLiteral(t[k - 1])) {
        found.push({ file: f.path, line: x.line, text: `${t[k - 1]!.text} ${before.text} .${x.text}` });
        continue;
      }
      // switch (p.map) { case 0: … }
      if (isPunct(t[i + 1], ")")) {
        let open = i;
        while (open > 0 && !isPunct(t[open], "(")) open--;
        if (t[open - 1]?.kind === "ident" && t[open - 1]!.text === "switch") found.push({ file: f.path, line: x.line, text: `switch on .${x.text}` });
      }
    }
  }
  return found.length === 0
    ? pass("location")
    : fail("location", `a module never branches on where it is (a map, zone or area compared with a literal): ${listOf(found)}`, found);
}

/** Every literal a module's names rules read: strings and template text, with where each is. */
function literals(files: Lexed[]): { file: string; line: number; text: string }[] {
  const out: { file: string; line: number; text: string }[] = [];
  for (const f of files) {
    const t = f.tokens;
    for (let i = 0; i < t.length; i++) {
      const x = t[i]!;
      // An import's specifier is a path, not a word.
      if (x.kind === "str" && t[i - 1]?.kind === "ident" && (t[i - 1]!.text === "from" || t[i - 1]!.text === "import")) continue;
      const text = literalText(x);
      if (text !== undefined && text !== "") out.push({ file: f.path, line: x.line, text });
    }
  }
  return out;
}

function namesRules(files: Lexed[], titles: TitleIndex | null, sdk: SdkSurface): RuleResult[] {
  if (titles === null) {
    const why = "no reference bundle was given to read titles from, so names cannot be checked";
    return [fail("names", why), fail("name-budget", why)];
  }
  const refused: Finding[] = [];
  const counted = new Map<string, Finding>();
  for (const l of literals(files)) {
    const kind = titles.kindOf(l.text);
    if (kind === undefined) continue;
    const f = { file: l.file, line: l.line, text: `${quote(l.text)} (${kind === "other" ? "a page title" : kind === "npc" ? "a creature or NPC" : `a ${kind}`})` };
    if (REFUSED_KINDS.has(kind)) refused.push(f);
    else if (kind === "other" && !sdk.vocabulary.has(l.text.toLowerCase()) && !counted.has(l.text.toLowerCase())) counted.set(l.text.toLowerCase(), f);
  }
  const budget = [...counted.values()];
  return [
    refused.length === 0
      ? pass("names")
      : fail("names", `a module names no creature, NPC, quest or zone: find them in state by what they are (hostile, a quest giver, the quest log, a quest's area): ${listOf(refused)}`, refused),
    budget.length <= MODULE_CAPS.nameBudget
      ? pass("name-budget", budget)
      : fail("name-budget", `${budget.length} literals are titles in the reference, more than ${MODULE_CAPS.nameBudget} (spell names and the SDK's own words aside): ${listOf(budget)}`, budget),
  ];
}

/** Words of an objective that would identify its scenario: its proper nouns, those capitalised past a sentence's start. */
export function distinctiveWords(objective: string): string[] {
  const out = new Set<string>();
  for (const sentence of objective.split(/[.!?]\s+|\n+/)) {
    const words = sentence.match(/[\p{L}][\p{L}'-]*/gu) ?? [];
    words.forEach((w, k) => {
      if (k > 0 && w.length >= 4 && /^\p{Lu}/u.test(w)) out.add(w);
    });
  }
  return [...out];
}

function leakageRule(files: Lexed[], scenarios: readonly ScenarioWords[]): RuleResult {
  const marks: { needle: string; whole: boolean; heldOut: boolean }[] = [];
  for (const s of scenarios) {
    const heldOut = s.split === "heldout";
    marks.push({ needle: s.id.toLowerCase(), whole: false, heldOut });
    if (s.fixture !== undefined && s.fixture !== "") marks.push({ needle: s.fixture.toLowerCase(), whole: false, heldOut });
    for (const w of distinctiveWords(s.objective ?? "")) marks.push({ needle: w.toLowerCase(), whole: true, heldOut });
  }
  // A word a climb scenario has too tells the proposer nothing it was not shown.
  const shown = new Set(marks.filter((m) => !m.heldOut).map((m) => m.needle));
  const found: Finding[] = [];
  let withheld = false;
  for (const l of literals(files)) {
    const text = l.text.toLowerCase();
    const hits = marks.filter((m) => (m.whole ? new RegExp(`(^|[^\\p{L}])${m.needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}])`, "u").test(text) : text.includes(m.needle)));
    if (hits.length === 0) continue;
    // Never say which scenario: the proposer must learn nothing of one it is not shown.
    found.push({ file: l.file, line: l.line, text: quote(l.text) });
    // Any word only a held-out scenario has, whatever else the literal carries: the report itself would tell.
    if (hits.some((m) => m.heldOut && !shown.has(m.needle))) withheld = true;
  }
  if (found.length === 0) return pass("leakage");
  const r = fail("leakage", `these literals carry a suite scenario's id, its fixture's name or a word of its objective; a module is for every scenario, never one: ${listOf(found)}`, found);
  return withheld ? { ...r, withheld: true } : r;
}

/** Keys and members that hold a character's name. */
const CHARACTER_KEYS = new Set(["character", "charactername", "charname"]);

function characterNamesRule(files: Lexed[]): RuleResult {
  const found: Finding[] = [];
  for (const f of files) {
    const t = f.tokens;
    for (let i = 0; i < t.length; i++) {
      const x = t[i]!;
      if (x.kind !== "str" || typeof x.value !== "string" || !isValidCharacterName(x.value)) continue;
      // { character: "Name" }
      if (isPunct(t[i - 1], ":") && t[i - 2]?.kind === "ident" && CHARACTER_KEYS.has(t[i - 2]!.text.toLowerCase())) {
        found.push({ file: f.path, line: x.line, text: `${t[i - 2]!.text}: ${x.text}` });
        continue;
      }
      // x.character === "Name", "Name" === self.name
      const op = t[i - 1];
      if (op?.kind === "punct" && EQUALITY.has(op.text)) {
        const name = chainEnd(t, i - 1);
        if (name !== undefined && (CHARACTER_KEYS.has(name.toLowerCase()) || (name === "name" && t[i - 4]?.text === "self"))) found.push({ file: f.path, line: x.line, text: `${name} ${op.text} ${x.text}` });
      }
      const op2 = t[i + 1];
      if (op2?.kind === "punct" && EQUALITY.has(op2.text)) {
        let k = i + 2;
        while (t[k]?.kind === "ident" && (isPunct(t[k + 1], ".") || isPunct(t[k + 1], "?."))) k += 2;
        const name = t[k]?.kind === "ident" ? t[k]!.text : undefined;
        if (name !== undefined && (CHARACTER_KEYS.has(name.toLowerCase()) || (name === "name" && t[k - 2]?.text === "self"))) found.push({ file: f.path, line: x.line, text: `${x.text} ${op2.text} ${name}` });
      }
    }
  }
  return found.length === 0
    ? pass("character-names")
    : fail("character-names", `a module plays whatever character it is started on and names none (it never logs in: the run already has): ${listOf(found)}`, found);
}

// --------------------------------------------------------------------- load

/** How long the entry routine runs before the load check reads how it stands. */
export const LOAD_TICK_MS = 1_500;

/** How long the whole load may take before it counts as a failure. */
const LOAD_DEADLINE_MS = 30_000;

/**
 * Load the module in a real sandbox and run its entry routine for a moment:
 * the files laid into a fresh workspace as a seeded launch lays them
 * (`seedProgramFiles`), the runner's own sandbox host over it, which loads
 * them at its first start by cause `carried` (`ProgramHost.loadCarried`), as
 * a seeded run's does. No game is behind it: the SDK is constructed and never
 * connected, so the routine sees an empty world, and a call that needs the
 * game fails as it would on a dropped connection. What it proves is that the
 * module loads, names its routines, and starts without throwing.
 */
export async function loadRule(c: ModuleCandidate, o: { tickMs?: number } = {}): Promise<RuleResult> {
  if (c.entry === null) return fail("load", "the manifest names no entry routine to start");
  const dir = mkdtempSync(join(tmpdir(), "wrathbench-module-check-"));
  const facts: ProgramFact[] = [];
  const host = new SandboxHost({
    moduleUrl: "http://127.0.0.1:9",
    token: "module-check",
    scratchpad: new Scratchpad(join(dir, "scratchpad.md")),
    snippetTimeoutMs: 5_000,
    pingGraceMs: 1_000,
    logSink: () => {},
    program: { workspace: new Workspace(join(dir, PROGRAM_DIR)), onFact: (f) => facts.push(f) },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<RuleResult>((resolve) => {
    timer = setTimeout(() => resolve(fail("load", `the sandbox did not load the module and start its entry within ${LOAD_DEADLINE_MS / 1000} seconds`)), LOAD_DEADLINE_MS);
  });
  const run = async (): Promise<RuleResult> => {
    const hash = seedHash(c.files, c.memory ?? undefined);
    seedProgramFiles(dir, PROGRAM_DIR, {
      seed: { id: "check", hash, files: c.files.map((f) => f.path) },
      files: c.files,
      memory: c.memory ?? null,
      entry: c.entry,
    });
    // The first child start loads the carried files, as a seeded run's first start does.
    await host.start();
    const program = host.program;
    if (program === undefined) return fail("load", "the sandbox hosts no program");
    const end = Date.now() + 10_000;
    while (!facts.some((f) => f.kind === "loaded" || f.kind === "load_failed") && Date.now() < end) await Bun.sleep(25);
    const loaded = facts.find((f) => f.kind === "loaded" || f.kind === "load_failed");
    if (loaded === undefined) return fail("load", "the sandbox started and never loaded the files");
    if (loaded.kind === "load_failed") return fail("load", `the module does not load: ${loaded.error}`);
    if (loaded.kind !== "loaded" || loaded.by !== "carried") return fail("load", `the files loaded by ${loaded.kind === "loaded" ? loaded.by : "?"}, not as carried files`);
    const routines = [...loaded.routines].sort();
    const want = [...c.routines].sort();
    if (routines.join(",") !== want.join(",")) return fail("load", `the loaded program's routines are ${routines.join(", ") || "none"}, not the manifest's ${want.join(", ")}`);
    const started = await program.startRoutine({ name: c.entry!.routine, ...(c.entry!.args !== undefined ? { args: c.entry!.args } : {}) });
    if (!started.ok) return fail("load", `the entry routine did not start: ${started.text.split("\n")[0]}`);
    await Bun.sleep(o.tickMs ?? LOAD_TICK_MS);
    const row = program.routines().find((r) => r.name === c.entry!.routine);
    if (row === undefined) return fail("load", "the entry routine has no row after its start");
    if (row.state === "threw") return fail("load", `the entry routine ${c.entry!.routine} threw within ${((o.tickMs ?? LOAD_TICK_MS) / 1000).toFixed(1)} seconds of its start, with no game behind it: ${row.error?.text ?? "an error"}${row.error?.frames[0] !== undefined ? ` ${row.error.frames[0]}` : ""}`);
    return pass("load");
  };
  try {
    return await Promise.race([run(), deadline]);
  } catch (err) {
    return fail("load", `the sandbox failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    clearTimeout(timer);
    await host.stop().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------ the run

export interface CheckContext {
  /** The reference bundle's titles, or null when there is none (the name rules then fail). */
  titles: TitleIndex | null;
  /** The suite's scenarios the leakage rule guards (`scenarioWordsOf`): all of them on the fleet; a proposer's own run passes only the climb split it is shown. */
  scenarios: readonly ScenarioWords[];
  /** The SDK's words and parameter names; the pinned SDK's by default. */
  sdk?: SdkSurface;
  /** Skip the load (a quick pass while editing); the authoritative run never does. */
  skipLoad?: boolean;
  /** How long the entry routine runs in the load check. */
  tickMs?: number;
}

/** Every rule but the load, which needs a sandbox. */
export function staticRules(c: ModuleCandidate, ctx: CheckContext): RuleResult[] {
  const sdk = ctx.sdk ?? sdkSurface();
  const files: Lexed[] = c.files.map((f) => ({ path: f.path, content: f.content, tokens: lex(f.content) }));
  const main = files.find((f) => f.path === MAIN_PATH);
  return [
    filesRule(c),
    hashRule(c),
    usageRule(main),
    exportsRule(c, main),
    entryRule(c),
    importsRule(files),
    capabilityRule(files),
    idsRule(files, sdk),
    coordinatesRule(files),
    locationRule(files),
    ...namesRules(files, ctx.titles, sdk),
    leakageRule(files, ctx.scenarios),
    characterNamesRule(files),
  ];
}

/** Run every rule over a module and say whether it passes, and why not. */
export async function checkModule(c: ModuleCandidate, ctx: CheckContext): Promise<ModuleCheckReport> {
  const rules = staticRules(c, ctx);
  // The load only runs what passed the capability and import rules: nothing refused there is ever executed.
  const safe = rules.every((r) => r.ok || !(r.rule === "capability" || r.rule === "imports" || r.rule === "files"));
  if (ctx.skipLoad !== true) rules.push(safe ? await loadRule(c, ctx.tickMs !== undefined ? { tickMs: ctx.tickMs } : {}) : fail("load", "not loaded: the module fails the files, imports or capability rule"));
  const chars = c.files.reduce((n, f) => n + f.content.length, 0);
  const notes: string[] = [];
  if (chars > MODULE_CAPS.targetChars) notes.push(`${chars} characters, over the ${MODULE_CAPS.targetChars} target (the cap is ${MODULE_CAPS.totalChars})`);
  return {
    version: MODULE_CHECKS_VERSION,
    passed: rules.every((r) => r.ok),
    ...(rules.some((r) => r.withheld === true) ? { withheld: true as const } : {}),
    rules,
    measures: {
      files: c.files.length,
      chars,
      idLiterals: rules.find((r) => r.rule === "ids")?.findings.length ?? 0,
      nameMatches: rules.find((r) => r.rule === "name-budget")?.findings.length ?? 0,
    },
    notes,
  };
}

/** A report as lines a person or a proposer reads: one per rule, its reason under a failure. */
export function renderReport(r: ModuleCheckReport): string {
  const lines = [`checks v${r.version}: ${r.passed ? "passed" : "FAILED"} · ${r.measures.files} files, ${r.measures.chars} characters, ${r.measures.idLiterals} id literals, ${r.measures.nameMatches} title literals`];
  for (const x of r.rules) lines.push(`${x.ok ? "ok  " : "FAIL"} ${x.rule}${x.reason !== null ? `: ${x.reason}` : ""}`);
  for (const n of r.notes) lines.push(`note ${n}`);
  return lines.join("\n");
}

/** Every file under `dir`, as module paths. */
function moduleFilesUnder(dir: string): { path: string; content: string }[] {
  const out: { path: string; content: string }[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push({ path: relative(dir, p).split(sep).join("/"), content: readFileSync(p, "utf8") });
    }
  };
  walk(dir);
  return out;
}

/**
 * A module as it is laid out on disk (`<root>/module.json` and
 * `<root>/files/…`, `seed.ts`), read into what the checks take.
 */
export function readModuleDir(root: string): { candidate: ModuleCandidate; manifest: Record<string, unknown> } {
  const manifest = JSON.parse(readFileSync(join(root, "module.json"), "utf8")) as Record<string, unknown>;
  const entry = seedEntrySchema.safeParse(manifest["entry"]);
  const memory = manifest["memory"];
  return {
    manifest,
    candidate: {
      files: moduleFilesUnder(join(root, "files")),
      routines: Array.isArray(manifest["routines"]) ? manifest["routines"].map(String) : [],
      entry: entry.success ? entry.data : null,
      ...(memory !== null && typeof memory === "object" && !Array.isArray(memory) ? { memory: memory as Record<string, unknown> } : {}),
      ...(typeof manifest["hash"] === "string" ? { hash: manifest["hash"] } : {}),
    },
  };
}
