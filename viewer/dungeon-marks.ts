/**
 * A dungeon run's characters' milestones, for the dungeon board
 * (`dungeons.ts`): each character's kills, deaths, resurrections and first
 * entry into the dungeon's instance map, off its own session record's `events` stream,
 * and its fight track (`fight-read.ts`, the trace's boss readings) for the
 * lowest boss health an attempt reached. A
 * single-character run has one record (`session/`); a fan-out run one per
 * character (`sessions/<Character>/`), which the run tail does not read, so
 * this goes through the runs source's handles for both.
 *
 * Read-only like the rest of the viewer. An ended run's marks never change,
 * so they are kept once read; a live one is read again each time.
 */

import { join } from "node:path";
import type { SessionHandle } from "@wrathbench/inspector";
import type { ResultRun } from "./api-types";
import type { TaskEpisodeId } from "../runner/src/episodes";
import { boardDungeon, type CharacterMarks, type DungeonRun } from "./dungeons";
import { fightTrackRead } from "./fight-read";
import { fanoutSession, fanoutSessions, isFanoutRun, runSession } from "./runs-source";

const KINDS = ["kill", "death", "resurrect", "instance"] as const;

/**
 * One session's marks; `map` is the instance whose first entry counts, `key` names its fight track in the memo it shares with the run view (`fightTrackRead`).
 * `ok` is false where a read failed, so what was served is never kept as an ended run's.
 */
async function marksOf(handle: SessionHandle, character: string, map: number, key: string, settled: boolean): Promise<{ marks: CharacterMarks; ok: boolean }> {
  const fight = await fightTrackRead(key, handle, settled);
  const out: CharacterMarks = { character, kills: [], deaths: [], resurrects: [], entered: null, fight: fight.fight };
  let batches: unknown[][];
  try {
    batches = (await handle.read("events", await handle.segments("events"), { kinds: KINDS })) as unknown[][];
  } catch {
    return { marks: out, ok: false };
  }
  for (const rows of batches) {
    for (const row of rows as { kind: string; ts: number; victimGuid?: string; entry?: number; event?: string; map?: number }[]) {
      if (row.kind === "kill" && typeof row.victimGuid === "string") out.kills.push({ ts: row.ts, victimGuid: row.victimGuid, entry: typeof row.entry === "number" ? row.entry : null });
      else if (row.kind === "death") out.deaths.push(row.ts);
      else if (row.kind === "resurrect") out.resurrects.push(row.ts);
      else if (row.kind === "instance" && row.event === "entered" && row.map === map && (out.entered === null || row.ts < out.entered)) out.entered = row.ts;
    }
  }
  return { marks: out, ok: fight.ok };
}

const ended = new Map<string, CharacterMarks[]>();

/** A run's sessions as the marks read them: each character's name, its record's handle and the key its fight is kept by. */
export type RunSessions = (runsDir: string, runId: string, character: string | null) => { character: string; handle: SessionHandle; key: string }[];

/** The runs source's: one for a single-character run, one per character for a fan-out run. */
const runSessions: RunSessions = (runsDir, runId, character) => {
  if (!isFanoutRun(runsDir, runId)) return [{ character: character ?? runId, handle: runSession(runsDir, runId), key: `${runsDir}\0${runId}` }];
  return fanoutSessions(runsDir, runId).flatMap((s) => {
    const handle = fanoutSession(runsDir, s.id);
    return handle === null ? [] : [{ character: s.character, handle, key: `${runsDir}\0${s.id}` }];
  });
};

/** A run's characters' marks in the instance on `map`: one for a single-character run, one per character for a fan-out run. `sessions` is a test's seam. */
export async function dungeonMarksOf(runsDir: string, runId: string, o: { ended: boolean; character: string | null; map: number }, sessions: RunSessions = runSessions): Promise<CharacterMarks[]> {
  // Keyed by everything the marks are made from, and served only to a caller that also takes the run as ended: two handles that read the run's row off different stores (`bun wb store compare`) never share an answer one of them would not have built.
  const key = [join(runsDir, runId), o.character ?? "", o.map].join("\0");
  const kept = o.ended ? ended.get(key) : undefined;
  if (kept !== undefined) return kept;
  const read: { marks: CharacterMarks; ok: boolean }[] = [];
  for (const s of sessions(runsDir, runId, o.character)) read.push(await marksOf(s.handle, s.character, o.map, s.key, o.ended));
  const marks = read.map((r) => r.marks);
  // A read that failed (a transient error, a segment mid-rotation) is served and never kept: the next ask reads again.
  if (o.ended && read.every((r) => r.ok)) ended.set(key, marks);
  return marks;
}

/**
 * Task-episode result rows with their characters' marks, in their episode's
 * dungeon: what the board derives its attempts from (`attemptsOf`,
 * `attemptOf`). The board's route and the run export (`infra/run-export.ts`)
 * both read through this, so an exported row's attempt is the board's.
 */
export async function dungeonRunsOf(runsDir: string, runs: readonly (ResultRun & { episode: TaskEpisodeId })[]): Promise<DungeonRun[]> {
  return await Promise.all(
    runs.map(async (run) => ({
      run,
      characters: await dungeonMarksOf(runsDir, run.runId, { ended: run.terminationReason !== null, character: run.character, map: boardDungeon(run.episode).map }),
    })),
  );
}
