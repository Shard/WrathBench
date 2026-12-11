/**
 * A TypeScript token stream for the module checks (`module-checks.ts`): what
 * the generality rules read a module's files through.
 *
 * The checks ask lexical questions (a literal, and the tokens beside it), so
 * a tokenizer is enough, and the pinned TypeScript ships no in-process
 * compiler API to parse with. It knows what a rule would otherwise misread:
 * comments, strings, template literals with `${…}` in them (to any depth), and
 * a `/` that opens a regular expression rather than dividing, told apart by
 * the token before it. A source it cannot read (an unterminated string, say)
 * still yields its tokens up to there; the load check is what refuses code
 * that does not compile.
 */

export type TokenKind =
  /** A name or keyword. */
  | "ident"
  /** A numeric literal; `value` is its number. */
  | "num"
  /** A quoted string, or a template literal with no `${…}`; `value` is its text. */
  | "str"
  /** A template literal's text between its substitutions; `value` is that text. */
  | "tpl"
  | "regex"
  | "punct";

export interface Token {
  kind: TokenKind;
  /** The source text of the token. */
  text: string;
  /** A string's or a template part's cooked text, or a number's value. */
  value?: string | number;
  /** 1-based line of the token's start. */
  line: number;
}

/** Keywords after which a `/` opens a regular expression. */
const REGEX_AFTER_WORD = new Set(["return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "instanceof", "yield", "await"]);

/** Punctuators, longest first, so `===` is read before `==` and `=`. */
const PUNCTUATORS = [
  ">>>=", "...", "===", "!==", "**=", "<<=", ">>=", ">>>", "&&=", "||=", "??=",
  "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "**", "<<", ">>",
  "{", "}", "(", ")", "[", "]", ";", ",", "<", ">", "+", "-", "*", "/", "%", "&", "|", "^", "!", "~", "?", ":", "=", ".", "@", "#",
];

const IDENT_START = /[A-Za-z_$À-￿]/;
const IDENT_PART = /[A-Za-z0-9_$À-￿]/;

/** The escape at `src[i]` (just past a backslash) read as a string does; returns the text and where it ends. */
function readEscape(src: string, i: number): { text: string; end: number } {
  const c = src[i];
  if (c === undefined) return { text: "", end: i };
  const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0" };
  if (c in simple && !(c === "0" && /[0-9]/.test(src[i + 1] ?? ""))) return { text: simple[c]!, end: i + 1 };
  if (c === "x") {
    const hex = src.slice(i + 1, i + 3);
    if (/^[0-9a-fA-F]{2}$/.test(hex)) return { text: String.fromCharCode(parseInt(hex, 16)), end: i + 3 };
  }
  if (c === "u") {
    if (src[i + 1] === "{") {
      const close = src.indexOf("}", i + 2);
      const hex = close < 0 ? "" : src.slice(i + 2, close);
      if (/^[0-9a-fA-F]{1,6}$/.test(hex)) return { text: String.fromCodePoint(parseInt(hex, 16)), end: close + 1 };
    }
    const hex = src.slice(i + 1, i + 5);
    if (/^[0-9a-fA-F]{4}$/.test(hex)) return { text: String.fromCharCode(parseInt(hex, 16)), end: i + 5 };
  }
  if (c === "\r") return { text: "", end: src[i + 1] === "\n" ? i + 2 : i + 1 };
  if (c === "\n") return { text: "", end: i + 1 };
  return { text: c, end: i + 1 };
}

/** Whether a `/` after `prev` opens a regular expression rather than dividing. */
function regexAllowed(prev: Token | undefined): boolean {
  if (prev === undefined) return true;
  if (prev.kind === "num" || prev.kind === "str" || prev.kind === "regex") return false;
  if (prev.kind === "tpl") return !prev.text.endsWith("`");
  if (prev.kind === "ident") return REGEX_AFTER_WORD.has(prev.text);
  return !(prev.text === ")" || prev.text === "]" || prev.text === "}" || prev.text === "++" || prev.text === "--");
}

/** The tokens of a TypeScript source, comments and whitespace left out. */
export function lex(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  let line = 1;
  /** For each open `${`, the brace depth at which its `}` resumes the template. */
  const templates: number[] = [];
  let depth = 0;

  const countLines = (from: number, to: number): void => {
    for (let k = from; k < to; k++) if (src[k] === "\n") line++;
  };

  /** Read template text from `i` (just past a backtick or a closing `}`) to the next `${` or backtick. */
  const templatePart = (start: number, opener: string): void => {
    const startLine = line;
    let cooked = "";
    let k = i;
    let closed = false;
    for (;;) {
      const c = src[k];
      if (c === undefined) break;
      if (c === "`") {
        k++;
        closed = true;
        break;
      }
      if (c === "$" && src[k + 1] === "{") {
        k += 2;
        templates.push(depth);
        depth++;
        break;
      }
      if (c === "\\") {
        const e = readEscape(src, k + 1);
        cooked += e.text;
        k = e.end;
        continue;
      }
      cooked += c;
      k++;
    }
    const text = src.slice(start, k);
    countLines(i, k);
    i = k;
    out.push({ kind: opener === "`" && closed ? "str" : "tpl", text, value: cooked, line: startLine });
  };

  while (i < src.length) {
    const c = src[i]!;
    if (c === "\n") {
      line++;
      i++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r" || c === "\f" || c === "\v" || c === "﻿" || c === " ") {
      i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? src.length : end + 2;
      countLines(i, stop);
      i = stop;
      continue;
    }
    if (c === "'" || c === '"') {
      const startLine = line;
      let k = i + 1;
      let cooked = "";
      while (k < src.length && src[k] !== c && src[k] !== "\n") {
        if (src[k] === "\\") {
          const e = readEscape(src, k + 1);
          cooked += e.text;
          k = e.end;
          continue;
        }
        cooked += src[k];
        k++;
      }
      if (src[k] === c) k++;
      out.push({ kind: "str", text: src.slice(i, k), value: cooked, line: startLine });
      countLines(i, k);
      i = k;
      continue;
    }
    if (c === "`") {
      const start = i;
      i++;
      templatePart(start, "`");
      continue;
    }
    if (c === "}" && templates.length > 0 && templates[templates.length - 1] === depth - 1) {
      templates.pop();
      depth--;
      const start = i;
      i++;
      templatePart(start, "}");
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      const m = /^(?:0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|(?:[0-9][0-9_]*)?\.?[0-9_]*(?:[eE][+-]?[0-9_]+)?)n?/.exec(src.slice(i));
      const text = m !== null && m[0].length > 0 ? m[0] : c;
      const clean = text.replace(/_/g, "").replace(/n$/, "");
      out.push({ kind: "num", text, value: Number(clean), line });
      i += text.length;
      continue;
    }
    if (IDENT_START.test(c)) {
      let k = i + 1;
      while (k < src.length && IDENT_PART.test(src[k]!)) k++;
      out.push({ kind: "ident", text: src.slice(i, k), line });
      i = k;
      continue;
    }
    if (c === "/" && regexAllowed(out[out.length - 1])) {
      let k = i + 1;
      let inClass = false;
      while (k < src.length && src[k] !== "\n") {
        const d = src[k]!;
        if (d === "\\") {
          k += 2;
          continue;
        }
        if (d === "[") inClass = true;
        else if (d === "]") inClass = false;
        else if (d === "/" && !inClass) break;
        k++;
      }
      k++;
      while (k < src.length && IDENT_PART.test(src[k]!)) k++;
      out.push({ kind: "regex", text: src.slice(i, k), line });
      i = k;
      continue;
    }
    const p = PUNCTUATORS.find((q) => src.startsWith(q, i)) ?? c;
    if (p === "{") depth++;
    else if (p === "}") depth = Math.max(0, depth - 1);
    out.push({ kind: "punct", text: p, line });
    i += p.length;
  }
  return out;
}

/**
 * The comment a source opens with: its leading `//` lines and `/* … *\/`
 * blocks, whitespace between them allowed, as written. Empty when the first
 * thing in the file is code.
 */
export function leadingComment(src: string): string {
  let i = 0;
  let end = 0;
  for (;;) {
    while (i < src.length && /\s/.test(src[i]!)) i++;
    if (src.startsWith("//", i)) {
      const nl = src.indexOf("\n", i);
      i = nl < 0 ? src.length : nl;
      end = i;
      continue;
    }
    if (src.startsWith("/*", i)) {
      const close = src.indexOf("*/", i + 2);
      i = close < 0 ? src.length : close + 2;
      end = i;
      continue;
    }
    break;
  }
  return src.slice(0, end).trim();
}
