/**
 * Comparing two API bodies for what the store decides: the one normalisation
 * the store-equivalence tests and `bun wb store compare` both apply, so the
 * two cannot disagree about what counts as the same body, and the whole-body
 * comparison `bun wb store compare` reports from.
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

/** Where two bodies part: a JSONPath-ish location and each side's value there, cut short. */
export interface Difference {
  path: string;
  a: string;
  b: string;
}

/**
 * Two bodies compared whole. A pair of numbers a few units in the last place
 * apart is the same reading parsed by two float parsers: ClickHouse's default
 * (`precise_float_parsing = 0`) is not correctly rounded, where the files and
 * sqlite hold the bytes written. Those are tolerated and counted, and the
 * walk goes on past them, so a real difference later in the body is never
 * hidden behind one. Counts and the first of each, never a list: a body can
 * be a large track.
 */
export interface Comparison {
  /** The first difference that is not a last-digit float, in walk order; null when there is none. */
  first: Difference | null;
  /** Every difference that is not a last-digit float, the first included. */
  real: number;
  /** Number pairs a few units in the last place apart, tolerated. */
  lastDigits: number;
  /** The first of those, as a sample for a report. */
  firstLastDigit: Difference | null;
}

/**
 * Whether two values are one finite non-integer reading parsed two ways: two
 * finite numbers, not both integers, within a few units in the last place of
 * each other (4 to 8, by the relative bound). Never a number against
 * anything else, never an infinity, never 1.0 against 1.1.
 */
export function lastDigitApart(a: unknown, b: unknown): boolean {
  if (typeof a !== "number" || typeof b !== "number" || a === b) return false;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  // Two different integers are two different counts, however large.
  if (Number.isSafeInteger(a) && Number.isSafeInteger(b)) return false;
  return Math.abs(a - b) <= 4 * Number.EPSILON * Math.max(Math.abs(a), Math.abs(b));
}

const MAX_SHOWN = 160;
function shown(v: unknown): string {
  const s = v === undefined ? "(absent)" : JSON.stringify(v);
  return s.length > MAX_SHOWN ? `${s.slice(0, MAX_SHOWN)}…` : s;
}

/**
 * Two parsed bodies compared whole, depth first in key order of the first,
 * then any key only the second has, then the key order itself. A type
 * difference, an array of another length, a missing key and another key order
 * are each a real difference.
 */
export function compareValues(a: unknown, b: unknown): Comparison {
  const c: Comparison = { first: null, real: 0, lastDigits: 0, firstLastDigit: null };
  // Values shown only for the first: past it a difference is counted, never serialised.
  const real = (path: string, x: unknown, y: unknown): void => {
    c.real++;
    if (c.first === null) c.first = { path, a: shown(x), b: shown(y) };
  };
  const walk = (a: unknown, b: unknown, path: string): void => {
    if (a === b) return;
    if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") {
      if (Number.isNaN(a) && Number.isNaN(b)) return;
      if (lastDigitApart(a, b)) {
        c.lastDigits++;
        if (c.firstLastDigit === null) c.firstLastDigit = { path, a: shown(a), b: shown(b) };
        return;
      }
      return real(path, a, b);
    }
    if (Array.isArray(a) !== Array.isArray(b)) return real(path, a, b);
    if (Array.isArray(a)) {
      const bb = b as unknown[];
      const n = Math.min(a.length, bb.length);
      for (let i = 0; i < n; i++) walk(a[i], bb[i], `${path}[${i}]`);
      if (a.length !== bb.length) real(`${path}.length`, a.length, bb.length);
      return;
    }
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const ak = Object.keys(ao);
    const bk = Object.keys(bo);
    for (const k of ak) walk(ao[k], bo[k], `${path}.${k}`);
    let extra = false;
    for (const k of bk) {
      if (!(k in ao)) {
        extra = true;
        real(`${path}.${k}`, undefined, bo[k]);
      }
    }
    // Same keys, another order: the serialisation differs, which a byte comparison sees.
    if (!extra && ak.length === bk.length && ak.some((k, i) => k !== bk[i])) real(`${path} (key order)`, ak, bk);
  };
  walk(a, b, "$");
  return c;
}

/**
 * `compareValues` over two body texts: parsed when both are JSON, otherwise
 * one real difference at the first differing character. Two texts that parse
 * alike with no last-digit float between them differ in spelling or
 * whitespace, which is real too.
 */
export function compareTexts(a: string, b: string): Comparison {
  const none: Comparison = { first: null, real: 0, lastDigits: 0, firstLastDigit: null };
  if (a === b) return none;
  let pa: unknown;
  let pb: unknown;
  try {
    pa = JSON.parse(a);
    pb = JSON.parse(b);
  } catch {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    return { ...none, real: 1, first: { path: `@${i}`, a: shown(a.slice(i, i + 80)), b: shown(b.slice(i, i + 80)) } };
  }
  const c = compareValues(pa, pb);
  if (c.real === 0 && c.lastDigits === 0) return { ...none, real: 1, first: { path: "(whitespace or number spelling)", a: shown(a.slice(0, 80)), b: shown(b.slice(0, 80)) } };
  return c;
}
