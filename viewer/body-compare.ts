/**
 * Comparing two API bodies for what the store decides: the one normalisation
 * the store-equivalence tests and `bun wb store compare` both apply, so the
 * two cannot disagree about what counts as the same body, and the first path
 * at which two bodies part, for a report.
 */

/**
 * A body with what each request stamps for itself set aside: the clock it was
 * served at (`now`), a live run's playtime, which runs to that clock, and the
 * game server's state as `/api/fleet` reads it when nothing has written one,
 * stamped at the request. Nothing here depends on which store answered.
 */
export function normalizeBody(text: string): string {
  return text
    .replace(/"now":\d+/g, '"now":0')
    .replace(/"playtimeMs":\d+/g, '"playtimeMs":0')
    .replace(/"server":\{[^}]*\}/g, (s) => s.replace(/"(since|updatedAt)":\d+/g, '"$1":0'));
}

/** Where two bodies first part: a JSONPath-ish location and each side's value there, cut short. */
export interface Difference {
  path: string;
  a: string;
  b: string;
  /**
   * Two numbers a few units in the last place apart: the same reading parsed
   * by two float parsers. ClickHouse's default (`precise_float_parsing = 0`)
   * is not correctly rounded, where the files and sqlite hold the bytes
   * written; said, because it is a different body all the same.
   */
  lastDigit?: true;
}

/** Whether two numbers are within a few units in the last place of each other. */
function lastDigitApart(a: unknown, b: unknown): boolean {
  if (typeof a !== "number" || typeof b !== "number" || a === b) return false;
  return Math.abs(a - b) <= 4 * Number.EPSILON * Math.max(Math.abs(a), Math.abs(b));
}

const MAX_SHOWN = 160;
function shown(v: unknown): string {
  const s = v === undefined ? "(absent)" : JSON.stringify(v);
  return s.length > MAX_SHOWN ? `${s.slice(0, MAX_SHOWN)}…` : s;
}

/**
 * The first place two parsed bodies differ, depth first in key order of the
 * first, then any key only the second has; null when they are equal. Two
 * texts that are not JSON are compared as text, and the first differing
 * character offset is the path.
 */
export function firstDifference(a: unknown, b: unknown, path = "$"): Difference | null {
  if (a === b) return null;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") {
    if (Number.isNaN(a) && Number.isNaN(b)) return null;
    return { path, a: shown(a), b: shown(b), ...(lastDigitApart(a, b) ? { lastDigit: true as const } : {}) };
  }
  if (Array.isArray(a) !== Array.isArray(b)) return { path, a: shown(a), b: shown(b) };
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    const n = Math.min(a.length, bb.length);
    for (let i = 0; i < n; i++) {
      const d = firstDifference(a[i], bb[i], `${path}[${i}]`);
      if (d !== null) return d;
    }
    return a.length === bb.length ? null : { path: `${path}.length`, a: String(a.length), b: String(bb.length) };
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const ak = Object.keys(ao);
  const bk = Object.keys(bo);
  for (const k of ak) {
    const d = firstDifference(ao[k], bo[k], `${path}.${k}`);
    if (d !== null) return d;
  }
  for (const k of bk) if (!(k in ao)) return { path: `${path}.${k}`, a: shown(undefined), b: shown(bo[k]) };
  // Same keys, same values, another order: the serialisation differs, which a byte comparison sees.
  for (let i = 0; i < ak.length; i++) if (ak[i] !== bk[i]) return { path: `${path} (key order)`, a: shown(ak), b: shown(bk) };
  return null;
}

/** `firstDifference` over two body texts: parsed when both are JSON, otherwise the first differing character. */
export function firstTextDifference(a: string, b: string): Difference | null {
  if (a === b) return null;
  let pa: unknown;
  let pb: unknown;
  try {
    pa = JSON.parse(a);
    pb = JSON.parse(b);
  } catch {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    return { path: `@${i}`, a: shown(a.slice(i, i + 80)), b: shown(b.slice(i, i + 80)) };
  }
  return firstDifference(pa, pb) ?? { path: "(whitespace or number spelling)", a: shown(a.slice(0, 80)), b: shown(b.slice(0, 80)) };
}
