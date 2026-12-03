/**
 * The core's world updates over its base dump: `data/sql/updates/db_world/`
 * and `pending_db_world/`, applied in file-name order as the core's updater
 * applies them. The generator reads a few tables, and an update to one of
 * them changes what the running world holds (Gundrak's north entrance moved
 * in one), so the base dump alone is not the world.
 *
 * Only the statement shapes these files use on those tables are understood:
 * DELETE and UPDATE with a WHERE of ANDed `col` = value or `col` IN (...)
 * terms, and INSERT or REPLACE with or without a column list. A statement on a
 * read table that is anything else fails the generator loudly, unless it is
 * an UPDATE that sets none of the columns the generator uses (most of
 * creature_template's are AI and flag changes).
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tuplesOf, type SqlRow, type SqlValue } from "./sql";

/** Split a file into statements at top-level semicolons, skipping comments, quotes respected. */
export function statementsOf(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "-" && text[i + 1] === "-") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (c === "#") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === "\\") j += 2;
        else if (text[j] === c && text[j + 1] === c) j += 2;
        else if (text[j] === c) break;
        else j++;
      }
      cur += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === ";") {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      i++;
      continue;
    }
    cur += c;
    i++;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

type Term = { col: string; values: SqlValue[] };

/** A literal: a number, NULL or a quoted string. */
function literal(raw: string): { ok: true; v: SqlValue } | { ok: false } {
  const s = raw.trim();
  if (/^NULL$/i.test(s)) return { ok: true, v: null };
  if (/^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(s)) return { ok: true, v: Number(s) };
  const q = /^'((?:[^'\\]|\\.|'')*)'$/.exec(s);
  if (q) return { ok: true, v: q[1]!.replace(/''/g, "'").replace(/\\(.)/g, "$1") };
  const dq = /^"((?:[^"\\]|\\.|"")*)"$/.exec(s);
  if (dq) return { ok: true, v: dq[1]!.replace(/""/g, '"').replace(/\\(.)/g, "$1") };
  return { ok: false };
}

/** Split at top-level commas (outside quotes and parentheses). */
function splitTop(s: string, sep: RegExp): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < s.length) {
        if (s[j] === "\\" || (s[j] === c && s[j + 1] === c)) j += 2;
        else if (s[j] === c) break;
        else j++;
      }
      cur += s.slice(i, j + 1);
      i = j;
      continue;
    }
    if (c === "(") depth++;
    if (c === ")") depth--;
    if (depth === 0) {
      const m = sep.exec(s.slice(i));
      if (m && m.index === 0) {
        out.push(cur);
        cur = "";
        i += m[0].length - 1;
        continue;
      }
    }
    cur += c;
  }
  out.push(cur);
  return out;
}

/** A WHERE of ANDed equality and IN terms, or null when it is anything else. */
export function whereOf(raw: string): Term[] | null {
  const terms: Term[] = [];
  for (let part of splitTop(raw.trim(), /^\s+AND\s+/i)) {
    part = part.trim();
    while (part.startsWith("(") && part.endsWith(")") && splitTop(part.slice(1, -1), /^\s+OR\s+/i).length === 1) part = part.slice(1, -1).trim();
    const eq = /^`?(\w+)`?\s*=\s*(.+)$/s.exec(part);
    if (eq) {
      const v = literal(eq[2]!);
      if (!v.ok) return null;
      terms.push({ col: eq[1]!, values: [v.v] });
      continue;
    }
    const inn = /^`?(\w+)`?\s+IN\s*\((.*)\)$/is.exec(part);
    if (inn) {
      const vs = splitTop(inn[2]!, /^,/).map(literal);
      if (vs.some((v) => !v.ok)) return null;
      terms.push({ col: inn[1]!, values: vs.map((v) => (v as { v: SqlValue }).v) });
      continue;
    }
    return null;
  }
  return terms;
}

const matches = (row: SqlRow, where: Term[]) => where.every((t) => t.values.some((v) => row[t.col] === v || (typeof v === "string" && typeof row[t.col] === "string" && (row[t.col] as string).toLowerCase() === v.toLowerCase())));

/** What the generator reads of each table it reads: an UPDATE that sets none of these is skipped. */
export type UsedColumns = Readonly<Record<string, readonly string[] | "all">>;

/**
 * Apply one statement to the tables it touches, in place. Returns false when
 * the statement is on no table in `tables`; throws when it is on one and its
 * shape is not understood (or it sets a used column to an expression).
 */
export function applyStatement(stmt: string, tables: Record<string, { columns: string[]; rows: SqlRow[] }>, used: UsedColumns, where: string): boolean {
  const head = /^(INSERT\s+INTO|REPLACE\s+INTO|DELETE\s+FROM|UPDATE)\s+`?(\w+)`?/i.exec(stmt);
  if (!head) return false;
  const table = tables[head[2]!];
  if (!table) return false;
  const verb = head[1]!.toUpperCase().replace(/\s+/g, " ");
  const fail = (why: string): never => {
    throw new Error(`${where}: cannot apply this ${verb} on ${head[2]} (${why}): ${stmt.slice(0, 200)}`);
  };
  if (verb === "DELETE FROM") {
    const m = /^DELETE\s+FROM\s+`?\w+`?\s+WHERE\s+(.+)$/is.exec(stmt);
    if (!m) fail("no WHERE");
    const w = whereOf(m![1]!);
    if (!w) fail("a WHERE of other than ANDed = and IN terms");
    table.rows = table.rows.filter((r) => !matches(r, w!));
    return true;
  }
  if (verb === "UPDATE") {
    // The WHERE is optional: an UPDATE without one sets every row.
    const m = /^UPDATE\s+`?\w+`?\s+SET\s+(.+?)(?:\s+WHERE\s+(.+))?$/is.exec(stmt);
    const cols = used[head[2]!] ?? [];
    const sets = m ? splitTop(m[1]!, /^,/).map((a) => /^\s*`?(\w+)`?\s*=\s*(.+?)\s*$/s.exec(a)) : [];
    const touches = (c: string) => cols === "all" || cols.includes(c);
    const touched = m === null || sets.some((s) => s === null || touches(s[1]!));
    if (!touched) return true;
    if (!m) fail("not UPDATE ... SET ...");
    const w = m![2] === undefined ? [] : whereOf(m![2]!);
    if (!w) fail("a WHERE of other than ANDed = and IN terms");
    const assigns: [string, SqlValue][] = [];
    for (const s of sets) {
      if (!s) fail("an assignment it cannot read");
      if (!touches(s![1]!)) continue;
      const v = literal(s![2]!);
      if (!v.ok) fail(`${s![1]} set to an expression`);
      assigns.push([s![1]!, (v as { v: SqlValue }).v]);
    }
    for (const r of table.rows) if (matches(r, w!)) for (const [c, v] of assigns) r[c] = v;
    return true;
  }
  // INSERT / REPLACE, with or without a column list.
  const m = /^(?:INSERT|REPLACE)\s+INTO\s+`?\w+`?\s*(\(([^)]*)\))?\s*VALUES\s*(.+)$/is.exec(stmt);
  if (!m) fail("not INSERT ... VALUES");
  const cols = m![2] ? m![2]!.split(",").map((c) => c.trim().replace(/`/g, "")) : table.columns;
  const name = head[2]!;
  const tuples = tuplesOf(`INSERT INTO \`${name}\` VALUES ${m![3]!};`, name);
  for (const t of tuples) {
    if (t.length !== cols.length) fail(`a tuple of ${t.length} values for ${cols.length} columns`);
    const row: SqlRow = Object.fromEntries(table.columns.map((c) => [c, null]));
    cols.forEach((c, i) => (row[c] = t[i]!));
    if (verb === "REPLACE INTO") {
      const key = table.columns[0]!;
      table.rows = table.rows.filter((r) => r[key] !== row[key]);
    }
    table.rows.push(row);
  }
  return true;
}

/** Every update file, in the order the core applies them: db_world's by name, then pending_db_world's. */
export function updateFiles(core: string): string[] {
  const out: string[] = [];
  for (const dir of ["db_world", "pending_db_world"]) {
    const at = join(core, "data", "sql", "updates", dir);
    let names: string[] = [];
    try {
      names = readdirSync(at).filter((f) => f.endsWith(".sql")).sort();
    } catch {
      continue;
    }
    out.push(...names.map((f) => join(at, f)));
  }
  return out;
}

/**
 * Apply every update to the tables, returning how many statements touched them.
 * With `skipped`, a statement on one of the tables whose shape is not
 * understood is counted there and passed over instead of failing: for the
 * spawn tables the hostile-spawn check reads (`spawns.ts`), whose updates
 * use session variables, ranges and bit arithmetic the generator's own
 * tables never do.
 */
export function applyUpdates(core: string, tables: Record<string, { columns: string[]; rows: SqlRow[] }>, used: UsedColumns, skipped?: { count: number }): number {
  let n = 0;
  for (const file of updateFiles(core)) {
    for (const stmt of statementsOf(readFileSync(file, "utf8"))) {
      try {
        if (applyStatement(stmt, tables, used, file)) n++;
      } catch (e) {
        if (!skipped) throw e;
        skipped.count++;
      }
    }
  }
  return n;
}
