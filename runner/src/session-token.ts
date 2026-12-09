/**
 * A run's module session token, as a value to strike from the copies of its
 * record that leave the runs volume: a backstop for runs recorded before the
 * token stopped reaching the record, not the fix.
 *
 * The runner keeps the token in meta.json, its one home, for `--resume`
 * (`Trajectory.writeMeta`). The trajectory is not meant to carry it: the
 * runner keeps it out of the record, and the module out of its action
 * replies. Older trajectories do carry it: in their `meta` records
 * and `config_json`, and wherever a snippet logged a module reply that echoed
 * it, recorded as the model saw it. Those files are never rewritten, and they
 * are re-ingested and re-rendered, so each copy strikes it once: the collector
 * from every text it stores (`collector/src/ingest.ts`), and the viewer's
 * public boundary from every public body that carries a run's text
 * (`publicText`, `viewer/api.ts`).
 *
 * On its own the token is not a capability (the module also wants the run's
 * lease secret or the operator's bearer, `wrath-mcp/module/src/WbManager.cpp`), but it is
 * the session's name and is treated as a secret everywhere it is written.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REDACTED } from "@wrathbench/mcp/redact";

/**
 * The minimum length of a session token the module will accept. Shorter tokens
 * are refused with `weak_token`, because a token *is* the authentication for
 * `POST /action` and `DELETE /session`: the old default — the
 * run id, a second-granularity timestamp — was enumerable, so a snippet in one
 * run could drive or tear down a concurrent one. Here rather than in
 * `config.ts`, so striking a token loads no run config.
 */
export const MIN_TOKEN_LENGTH = 32;

/**
 * The token meta.json holds for the run in `dir`, or null when there is none
 * worth striking. A run from before token hardening used its run id as its
 * token, and striking that would blank every mention of the run's own id, so
 * a token under the module's length floor, or equal to the run id, is never
 * struck.
 */
export function strikableSessionToken(dir: string, runId: string): string | null {
  let token: unknown;
  try {
    token = (JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as { config?: { token?: unknown } }).config?.token;
  } catch {
    return null;
  }
  return typeof token === "string" && token.length >= MIN_TOKEN_LENGTH && token !== runId ? token : null;
}

/**
 * The file in a fan-out run's directory that keeps each character's account
 * and session token (`runner/src/fanout-run.ts`, which writes it). Here so the
 * strike can read it without loading the fan-out machinery.
 */
export const ROSTER_FILE = "roster.json";

/**
 * Every character's session token a fan-out run's `roster.json` holds, under
 * the same floor as `strikableSessionToken`: the tokens its characters'
 * sessions ran under, which the run's own `config.token` is none of. Read only
 * to strike them and to match them by value; never served, copied, printed or
 * logged. Every string under a `token` key counts, whatever shape the file
 * has, so an older or hand-made roster is struck too. None for a run with no
 * roster or one that does not read.
 */
export function rosterSessionTokens(dir: string, runId: string): string[] {
  const path = join(dir, ROSTER_FILE);
  if (!existsSync(path)) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
  const out = new Set<string>();
  const walk = (v: unknown, depth: number): void => {
    if (depth > 6 || v === null || typeof v !== "object") return;
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (k === "token" && typeof x === "string") {
        if (x.length >= MIN_TOKEN_LENGTH && x !== runId) out.add(x);
      } else walk(x, depth + 1);
    }
  };
  walk(raw, 0);
  return [...out];
}

/**
 * Each fan-out character's strikable session token from its run's
 * `roster.json`, by the character's name: an entry that names a character and
 * carries a token at or over the floor (and not the run id). Null when the run
 * has no roster or one that does not read. What a public handle and the
 * publisher check before they publish a character at all: one whose token
 * cannot be struck is withheld, so a roster that is missing, malformed or
 * short of a token fails closed. Read for this and the strike alone.
 */
export function rosterCharacterTokens(dir: string, runId: string): Map<string, string> | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dir, ROSTER_FILE), "utf8"));
  } catch {
    return null;
  }
  const out = new Map<string, string>();
  const walk = (v: unknown, depth: number): void => {
    if (depth > 6 || v === null || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    if (typeof o["character"] === "string" && typeof o["token"] === "string") {
      if (o["token"].length >= MIN_TOKEN_LENGTH && o["token"] !== runId) out.set(o["character"], o["token"]);
      return;
    }
    for (const x of Object.values(o)) walk(x, depth + 1);
  };
  walk(raw, 0);
  return out;
}

/** Whether a fan-out run's roster holds a strikable token for `character` (`rosterCharacterTokens`). */
export function hasStrikableRosterToken(dir: string, runId: string, character: string): boolean {
  return rosterCharacterTokens(dir, runId)?.has(character) === true;
}

/**
 * Every session token a run's copies must have struck: meta.json's
 * (`strikableSessionToken`) and, on a fan-out run, each character's
 * (`rosterSessionTokens`).
 */
export function strikableSessionTokens(dir: string, runId: string): string[] {
  const own = strikableSessionToken(dir, runId);
  return [...new Set([...(own === null ? [] : [own]), ...rosterSessionTokens(dir, runId)])];
}

/**
 * `text` with every occurrence of `token` replaced by `[redacted]`; `text` as
 * it is when there is none. Safe on serialised JSON: a token is hex, so the
 * replacement never touches a quote or an escape.
 */
export function strikeSessionToken(text: string, token: string | null): string {
  return token === null ? text : text.replaceAll(token, REDACTED);
}

/** `text` with each of several runs' tokens struck: a body that is about more than one run. */
export function strikeSessionTokens(text: string, tokens: readonly string[]): string {
  let out = text;
  for (const t of tokens) out = out.replaceAll(t, REDACTED);
  return out;
}
