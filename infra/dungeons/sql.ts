/**
 * A reader for the pinned core's base world SQL (`deps/azerothcore/data/sql/
 * base/db_world/<table>.sql`): one mysqldump file a table, a `CREATE TABLE`
 * naming the columns and `INSERT INTO ... VALUES (...),(...);` statements
 * holding the rows. Enough of the dump grammar for those files and nothing
 * more: numbers, NULL and quoted strings (single or double, as MySQL's
 * default mode reads both) with backslash escapes.
 *
 * Offline tooling for the dungeon generator (`generate.ts`). Nothing it reads
 * is committed: the generator writes only ids, coordinates and short names.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

export type SqlValue = string | number | null;
export type SqlRow = Record<string, SqlValue>;

/** The column names of the dump's `CREATE TABLE`, in order. */
export function columnsOf(text: string, table: string): string[] {
  const start = text.indexOf(`CREATE TABLE \`${table}\``);
  if (start < 0) throw new Error(`no CREATE TABLE \`${table}\` in its dump`);
  const end = text.indexOf("\n)", start);
  const cols: string[] = [];
  for (const line of text.slice(start, end).split("\n").slice(1)) {
    const m = /^\s+`([^`]+)`\s/.exec(line);
    if (m) cols.push(m[1]!);
  }
  if (cols.length === 0) throw new Error(`\`${table}\`'s CREATE TABLE names no columns`);
  return cols;
}

/** Every tuple of every `INSERT INTO \`table\`` statement, as raw values. */
export function tuplesOf(text: string, table: string): SqlValue[][] {
  const out: SqlValue[][] = [];
  const head = `INSERT INTO \`${table}\` VALUES`;
  let at = text.indexOf(head);
  while (at >= 0) {
    let i = at + head.length;
    for (;;) {
      while (i < text.length && /\s|,/.test(text[i]!)) i++;
      if (text[i] === ";") break;
      if (text[i] !== "(") throw new Error(`\`${table}\`: expected a tuple at offset ${i}, found ${JSON.stringify(text.slice(i, i + 20))}`);
      i++;
      const row: SqlValue[] = [];
      for (;;) {
        while (text[i] === " " || text[i] === "\n") i++;
        if (text[i] === "'" || text[i] === '"') {
          const q = text[i]!;
          let s = "";
          i++;
          for (;;) {
            const c = text[i]!;
            if (c === "\\") {
              const n = text[i + 1]!;
              s += n === "n" ? "\n" : n === "r" ? "\r" : n === "t" ? "\t" : n === "0" ? "\0" : n;
              i += 2;
            } else if (c === q) {
              if (text[i + 1] === q) {
                s += q;
                i += 2;
              } else {
                i++;
                break;
              }
            } else {
              s += c;
              i++;
            }
            if (i >= text.length) throw new Error(`\`${table}\`: unterminated string`);
          }
          row.push(s);
        } else {
          let j = i;
          while (j < text.length && text[j] !== "," && text[j] !== ")") j++;
          const raw = text.slice(i, j).trim();
          if (raw === "NULL") row.push(null);
          else {
            const n = Number(raw);
            if (!Number.isFinite(n)) throw new Error(`\`${table}\`: unreadable value ${JSON.stringify(raw)}`);
            row.push(n);
          }
          i = j;
        }
        while (text[i] === " ") i++;
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === ")") {
          i++;
          break;
        }
        throw new Error(`\`${table}\`: expected , or ) at offset ${i}`);
      }
      out.push(row);
    }
    at = text.indexOf(head, i);
  }
  return out;
}

/** The rows of a dump, keyed by column name. */
export function parseDump(text: string, table: string): SqlRow[] {
  const cols = columnsOf(text, table);
  return tuplesOf(text, table).map((t, n) => {
    if (t.length !== cols.length) throw new Error(`\`${table}\` row ${n} has ${t.length} values for ${cols.length} columns`);
    return Object.fromEntries(cols.map((c, i) => [c, t[i]!]));
  });
}

/** A table of the core's base world dump, read from `<core>/data/sql/base/db_world/<table>.sql`, with its columns. */
export function readTable(core: string, table: string): { columns: string[]; rows: SqlRow[] } {
  const text = readFileSync(join(core, "data", "sql", "base", "db_world", `${table}.sql`), "utf8");
  return { columns: columnsOf(text, table), rows: parseDump(text, table) };
}

/** A numeric column, refused when it is not one. */
export function num(row: SqlRow, col: string): number {
  const v = row[col];
  if (typeof v !== "number") throw new Error(`column ${col} is ${JSON.stringify(v)}, not a number`);
  return v;
}

/** A string column, refused when it is not one. */
export function str(row: SqlRow, col: string): string {
  const v = row[col];
  if (typeof v !== "string") throw new Error(`column ${col} is ${JSON.stringify(v)}, not a string`);
  return v;
}
