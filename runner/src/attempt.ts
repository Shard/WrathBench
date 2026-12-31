/**
 * An attempt as its seats: which run drives which character. The one fact
 * several runs cannot say alone, and all this record holds, as
 * `attempt-<id>.json` in the runs directory, written by whatever launched it.
 *
 * It names no kind of attempt. Five agents of a character each, one agent
 * driving ten, or five beside one that drives twenty are the same list, so a
 * new split is a new list and never a new format. The rest is read off it:
 * the size is its seats, the controllers its distinct runs (`attemptRuns`),
 * and a cost is summed over those, so a run that drives twenty seats is paid
 * for once. The model, the client and what a run cost are the run's own, and
 * a result is derived, so none of them is here.
 *
 * One file and not a stamp on each run, because copies can disagree and a
 * standalone wrath-mcp session (`session-store.ts`) has no config to stamp;
 * such a session is named by its viewer id. A party's and a fan-out run's own
 * stamps already say their seats, so they need no file (`attemptOfConfig`).
 *
 * Read-only evidence: the scheduler, the ladders and the public site read
 * none of it. A seat that passes to another run midway is not described.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { readSessionFile } from "@wrathbench/mcp/record/read";
import type { RunConfig } from "./config";
import { isValidRunId, runDir } from "./run-list";
import { fanoutCharacters, fanoutSessionDir, isFanoutRunDir, isV1RunDir, latestReading, readRunRow, sessionDirOfRun } from "./run-reader";

/** The record's version. A reader refuses one it does not know. */
export const ATTEMPT_VERSION = 1;

const seatSchema = z
  .object({
    /** The place in the group, by whatever name its launcher gave it: `tank`, `heal1`. */
    seat: z.string().min(1).max(64),
    character: z.string().min(1).max(64),
    /** The run that drives it: a run id, or a standalone session's viewer id. */
    run: z.string().refine(isValidRunId, "not a run id"),
  })
  .strict();
export type AttemptSeat = z.infer<typeof seatSchema>;

const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

export const attemptSchema = z
  .object({
    v: z.literal(ATTEMPT_VERSION),
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/, "an attempt id is 1-160 letters, digits, dots, dashes and underscores"),
    seats: z.array(seatSchema).min(1),
  })
  .strict()
  .superRefine((a, ctx) => {
    for (const [i, s] of a.seats.entries()) {
      const before = a.seats.slice(0, i);
      if (before.some((b) => b.seat === s.seat)) ctx.addIssue({ code: "custom", path: ["seats", i], message: `seat ${s.seat} is listed twice` });
      if (before.some((b) => sameName(b.character, s.character))) ctx.addIssue({ code: "custom", path: ["seats", i], message: `${s.character} is in two seats` });
    }
  });
export type Attempt = z.infer<typeof attemptSchema>;

/** The runs that drive an attempt, each once, in seat order. */
export function attemptRuns(a: Pick<Attempt, "seats">): string[] {
  return [...new Set(a.seats.map((s) => s.run))];
}

/**
 * The attempt a run's own stamp describes: a party member's whole party, or a
 * fan-out run's staged characters. Null for any other run, and for a fan-out
 * run with nobody staged, whose grant says how many characters and not whom.
 */
export function attemptOfConfig(runId: string, config: Pick<RunConfig, "party" | "fanout">): Attempt | null {
  const { party, fanout } = config;
  if (party !== undefined) return { v: ATTEMPT_VERSION, id: party.id, seats: party.members.map((m) => ({ seat: m.member, character: m.character, run: m.runId })) };
  if (fanout?.staged === undefined) return null;
  return { v: ATTEMPT_VERSION, id: runId, seats: fanout.staged.map((s) => ({ seat: s.character, character: s.character, run: runId })) };
}

/**
 * The characters a run's records say it had in the world, or null when there
 * is no such run. Never the launch's word: a run that was to play a character
 * and never logged it in recorded none.
 */
export function recordedCharacters(runsDir: string, run: string): string[] | null {
  const dir = runDir(runsDir, run);
  if (dir === null) return null;
  const nameIn = (session: string): string[] => {
    const name = readSessionFile(session)?.character?.name;
    return typeof name === "string" && name !== "" ? [name] : [];
  };
  if (isFanoutRunDir(dir)) return fanoutCharacters(dir).flatMap((c) => nameIn(fanoutSessionDir(dir, c)!));
  if (isV1RunDir(dir)) return nameIn(sessionDirOfRun(dir));
  // A 0.5 run has no session record: its row's character, once it was sampled in the world.
  const name = latestReading(dir, run) === null ? null : readRunRow(dir, run)?.["character"];
  return typeof name === "string" && name !== "" ? [name] : [];
}

export interface SeatProblem {
  seat: string;
  /**
   * - `no-run`: the run it names is not there;
   * - `not-played`: that run never recorded the character;
   * - `conflict`: another of the attempt's runs recorded it.
   */
  problem: "no-run" | "not-played" | "conflict";
}

/**
 * What stands between an attempt and a whole one, in seat order: empty when
 * every seat's character was played by the run it names and by no other of
 * the attempt's. Asked per seat, so one run's record never fills a seat it did
 * not play. Whether a whole attempt counts is `partyAttempt`'s question.
 */
export function seatProblems(a: Pick<Attempt, "seats">, recorded: (run: string) => readonly string[] | null): SeatProblem[] {
  const played = new Map(attemptRuns(a).map((run) => [run, recorded(run)] as const));
  const has = (run: string, character: string): boolean => played.get(run)?.some((c) => sameName(c, character)) === true;
  return a.seats.flatMap(({ seat, character, run }): SeatProblem[] => {
    if ([...played.keys()].some((other) => other !== run && has(other, character))) return [{ seat, problem: "conflict" }];
    if (played.get(run) === null) return [{ seat, problem: "no-run" }];
    return has(run, character) ? [] : [{ seat, problem: "not-played" }];
  });
}

export interface Attempts {
  /** By id. */
  attempts: Attempt[];
  /** Files that do not read, each with why; never dropped in silence. */
  refused: { file: string; reason: string }[];
}

/** Every attempt record in a runs directory. */
export function readAttempts(runsDir: string): Attempts {
  const out: Attempts = { attempts: [], refused: [] };
  let files: string[];
  try {
    files = readdirSync(runsDir).filter((f) => /^attempt-.+\.json$/.test(f)).sort();
  } catch {
    return out;
  }
  for (const file of files) {
    try {
      const parsed = attemptSchema.safeParse(JSON.parse(readFileSync(join(runsDir, file), "utf8")));
      if (!parsed.success) out.refused.push({ file, reason: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
      else if (file !== `attempt-${parsed.data.id}.json`) out.refused.push({ file, reason: `it holds attempt ${parsed.data.id}` });
      else out.attempts.push(parsed.data);
    } catch (e) {
      out.refused.push({ file, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}
