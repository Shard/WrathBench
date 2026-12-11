/**
 * The server's own reading of a run's characters, beside the record's.
 *
 * The scorer reads level, xp and money off the run's session record
 * (docs/METHODOLOGY.md, "Scoring"). A world per eval holds the same
 * characters in a database of its own, `acore_characters_w<id>`, which the
 * game server writes and which is dropped at the world's end. So the fleet,
 * which ends the world and already holds the database, reads each run's
 * characters there first, after the world's pod is gone and before the
 * schema is dropped, and writes what it found beside the record:
 * `<run>/server-check.json`. Nothing reads it to count, order or end a run;
 * it is an annotation, shown by `bun wb inspect run` (its `server` line).
 *
 * Each character gets one of three readings:
 *
 * - `agree`: the server's (level, xp) is at least the record's best, and its
 *   money at least the record's last. Level and xp only rise, so a row saved
 *   after the record's best holds at least as much.
 * - `disagree`: the record claims more than the server holds, and the
 *   server's row is final: saved at a logout (`online` 0) during the world's
 *   last boot. AzerothCore writes level, xp, money and `online` in the one
 *   statement a logout saves with (`Player::SaveToDB`); a boot clears
 *   `online` for every row without saving one, which is what the boot bound
 *   rules out.
 * - `unverified`: anything else. A row saved on the timer and never at a
 *   logout trails the record through no fault of the run, so it can say
 *   neither. So can a run with no record or no row on its accounts, or a
 *   world re-booted after the record's best was reached.
 *
 * The identity is the server's: a character is found on the run's own
 * accounts (`config.account`, a fan-out run's `config.fanout.accounts`), by
 * the name its record carries, and a single-character run whose account holds
 * one character is checked against that one whatever the record names it.
 *
 * What it covers: a run on a world of its own. Freeplay plays on the shared
 * world, and a deployment with worlds off has no world to end, so neither is
 * read here. Neither are boss kills: the schema's `instance` rows carry an
 * encounter mask, which nothing here reads yet.
 */

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readSessionFile } from "@wrathbench/mcp/record";
import { runDirOf } from "../runner/src/classify";
import { characterSamplesOf, fanoutCharacters, isFanoutRunDir, isV1RunDir, traceSamplesOf } from "../runner/src/run-reader";
import type { StateSample } from "../runner/src/trace-samples";

export const SERVER_CHECK_FILE = "server-check.json";

/** A character's row as the world's characters database holds it, with the account it is on. */
export interface ServerCharacterRow {
  account: string;
  name: string;
  level: number;
  xp: number;
  money: number;
  online: boolean;
  /** `characters.logout_time`: when the row was last saved, in seconds. */
  savedAt: number;
}

/** What the record claims for one character: its best (level, xp), and its last money. */
export interface RecordReading {
  level: number;
  xp: number | null;
  /** When the best (level, xp) was first read. */
  ts: number;
  money: number | null;
}

export type ServerVerdict = "agree" | "disagree" | "unverified";

export interface CharacterCheck {
  character: string;
  account: string | null;
  verdict: ServerVerdict;
  /** What disagreed, or why the check could not say. */
  reason?: string;
  record: RecordReading | null;
  server: Omit<ServerCharacterRow, "account" | "name"> | null;
}

export interface ServerCheck {
  checkedAt: number;
  world: string;
  /** `disagree` if any character does, else `unverified` if any is, else `agree`. */
  verdict: ServerVerdict;
  characters: CharacterCheck[];
}

/** The record's claim over a character's samples: null when none carries a level. */
export function recordReadingOf(samples: readonly StateSample[]): RecordReading | null {
  let best: RecordReading | null = null;
  let money: number | null = null;
  for (const s of samples) {
    if (s.money !== null) money = s.money;
    if (s.level === null || s.level <= 0) continue;
    if (best === null || comparePair(s.level, s.xp, best.level, best.xp) > 0) best = { level: s.level, xp: s.xp, ts: s.ts, money: null };
  }
  return best === null ? null : { ...best, money };
}

/** (level, xp) in order; an unread xp is below every read one. */
function comparePair(levelA: number, xpA: number | null, levelB: number, xpB: number | null): number {
  if (levelA !== levelB) return levelA - levelB;
  return (xpA ?? -1) - (xpB ?? -1);
}

/**
 * One character's reading (the header's three). `lastBootAt` is when the
 * world's last boot began, `boots` how many it had.
 */
export function judgeCharacter(record: RecordReading | null, row: ServerCharacterRow | undefined, world: { lastBootAt: number; boots: number }): Pick<CharacterCheck, "verdict" | "reason"> {
  if (record === null) return { verdict: "unverified", reason: "the record carries no level" };
  if (row === undefined) return { verdict: "unverified", reason: "no character of that name on the run's accounts" };
  const over: string[] = [];
  if (comparePair(record.level, record.xp, row.level, row.xp) > 0) over.push(`level/xp ${record.level}/${record.xp ?? "?"} over ${row.level}/${row.xp}`);
  if (record.money !== null && record.money > row.money) over.push(`money ${record.money} over ${row.money}`);
  if (over.length === 0) return { verdict: "agree" };
  const final = !row.online && row.savedAt * 1000 >= world.lastBootAt;
  if (!final) return { verdict: "unverified", reason: `${over.join(", ")}, and the row was not saved at a logout in the world's last boot` };
  if (world.boots > 1 && record.ts < world.lastBootAt) return { verdict: "unverified", reason: `${over.join(", ")}, reached before the world's last boot` };
  return { verdict: "disagree", reason: over.join(", ") };
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** The accounts a run holds, upper-cased as the auth database spells them: a fan-out run's grant, else its one. */
export function runAccounts(meta: Record<string, unknown> | null): string[] {
  const config = (meta?.["config"] ?? {}) as Record<string, unknown>;
  const fanout = config["fanout"] as { accounts?: unknown } | null | undefined;
  const list = Array.isArray(fanout?.accounts) ? fanout.accounts.map(str) : [str(config["account"])];
  return [...new Set(list.filter((a): a is string => a !== null).map((a) => a.toUpperCase()))];
}

function readMeta(dir: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Each character's record claim in a run directory: a fan-out run's by name, a single run's under the name its record carries. */
export function runRecordReadings(dir: string): { character: string | null; reading: RecordReading | null }[] {
  if (isFanoutRunDir(dir)) return fanoutCharacters(dir).map((c) => ({ character: c, reading: recordReadingOf(characterSamplesOf(dir, c)) }));
  if (!isV1RunDir(dir)) return [];
  const name = str(readSessionFile(join(dir, "session"))?.character?.name);
  return [{ character: name, reading: recordReadingOf(traceSamplesOf(dir)) }];
}

/** One run's check against the rows its accounts hold on the world. */
export function checkRun(dir: string, rows: readonly ServerCharacterRow[], world: { id: string; lastBootAt: number; boots: number }, now: number): ServerCheck {
  const fanout = isFanoutRunDir(dir);
  const characters: CharacterCheck[] = [];
  for (const { character, reading } of runRecordReadings(dir)) {
    const named = character === null ? undefined : rows.find((r) => r.name.toLowerCase() === character.toLowerCase());
    // One character on a single run's one account is the run's, whatever its record names it.
    const row = named ?? (!fanout && rows.length === 1 ? rows[0] : undefined);
    const judged = judgeCharacter(reading, row, world);
    const renamed = row !== undefined && character !== null && row.name.toLowerCase() !== character.toLowerCase();
    const reason = [judged.reason, renamed ? `the record names ${character}, the account's character is ${row.name}` : undefined].filter((r) => r !== undefined).join("; ");
    characters.push({
      character: character ?? row?.name ?? "?",
      account: row?.account ?? null,
      verdict: judged.verdict,
      ...(reason !== "" ? { reason } : {}),
      record: reading,
      server: row === undefined ? null : { level: row.level, xp: row.xp, money: row.money, online: row.online, savedAt: row.savedAt },
    });
  }
  if (characters.length === 0) characters.push({ character: "?", account: null, verdict: "unverified", reason: "no character in the run's record", record: null, server: null });
  const verdict: ServerVerdict = characters.some((c) => c.verdict === "disagree") ? "disagree" : characters.some((c) => c.verdict === "unverified") ? "unverified" : "agree";
  return { checkedAt: now, world: world.id, verdict, characters };
}

export function writeServerCheck(dir: string, check: ServerCheck): void {
  const path = join(dir, SERVER_CHECK_FILE);
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(check, null, 2)}\n`);
  renameSync(tmp, path);
}

export function readServerCheck(dir: string): ServerCheck | null {
  try {
    const raw = JSON.parse(readFileSync(join(dir, SERVER_CHECK_FILE), "utf8")) as ServerCheck;
    return typeof raw === "object" && raw !== null && typeof raw.verdict === "string" && Array.isArray(raw.characters) ? raw : null;
  } catch {
    return null;
  }
}

/** The fleet's log line for a check that did not agree; `bun wb inspect run` prints the same (`serverCheckLine` there). */
export function serverCheckSummary(c: ServerCheck): string {
  const off = c.characters.filter((x) => x.verdict !== "agree");
  const detail = off.map((x) => `${x.character} ${x.verdict}${x.reason !== undefined ? ` (${x.reason})` : ""}`).join("; ");
  return `${c.verdict} with world ${c.world}'s characters database${detail !== "" ? `: ${detail}` : ""}`;
}

/**
 * Check every run a world held, before its schema goes. Never throws: a
 * check that cannot be made costs its file, never the world's end.
 */
export async function recordServerChecks(o: {
  world: { id: string; schema: string; runIds: readonly string[]; boots: readonly { at: number }[] };
  runsDir: string;
  rows: (schema: string, accounts: readonly string[]) => Promise<ServerCharacterRow[]>;
  now: () => number;
  log: (line: string) => void;
}): Promise<void> {
  const lastBootAt = o.world.boots[o.world.boots.length - 1]?.at ?? 0;
  for (const runId of o.world.runIds) {
    try {
      const dir = runDirOf(o.runsDir, runId);
      if (dir === null) continue;
      const accounts = runAccounts(readMeta(dir));
      const rows = accounts.length === 0 ? [] : await o.rows(o.world.schema, accounts);
      const check = checkRun(dir, rows, { id: o.world.id, lastBootAt, boots: o.world.boots.length }, o.now());
      writeServerCheck(dir, check);
      if (check.verdict !== "agree") o.log(`world ${o.world.id}: run ${runId} ${serverCheckSummary(check)}`);
    } catch (e) {
      o.log(`world ${o.world.id}: run ${runId}: no server check (${e instanceof Error ? e.message : String(e)})`);
    }
  }
}
