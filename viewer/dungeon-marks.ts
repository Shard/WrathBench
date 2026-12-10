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
import { fightTrackOf } from "./fight-read";
import { fanoutSession, fanoutSessions, isFanoutRun, runSession } from "./runs-source";

const KINDS = ["kill", "death", "resurrect", "instance"] as const;

/** One session's marks; `map` is the instance whose first entry counts, `key` names its fight track in the memo it shares with the run view (`fightTrackOf`). */
async function marksOf(handle: SessionHandle, character: string, map: number, key: string, settled: boolean): Promise<CharacterMarks> {
  const out: CharacterMarks = { character, kills: [], deaths: [], resurrects: [], entered: null, fight: await fightTrackOf(key, handle, settled) };
  let segments;
  try {
    segments = await handle.segments("events");
  } catch {
    return out;
  }
  const batches = await handle.read("events", segments, { kinds: KINDS }).catch(() => []);
  for (const rows of batches) {
    for (const row of rows as { kind: string; ts: number; victimGuid?: string; entry?: number; event?: string; map?: number }[]) {
      if (row.kind === "kill" && typeof row.victimGuid === "string") out.kills.push({ ts: row.ts, victimGuid: row.victimGuid, entry: typeof row.entry === "number" ? row.entry : null });
      else if (row.kind === "death") out.deaths.push(row.ts);
      else if (row.kind === "resurrect") out.resurrects.push(row.ts);
      else if (row.kind === "instance" && row.event === "entered" && row.map === map && (out.entered === null || row.ts < out.entered)) out.entered = row.ts;
    }
  }
  return out;
}

const ended = new Map<string, CharacterMarks[]>();

/** A run's characters' marks in the instance on `map`: one for a single-character run, one per character for a fan-out run. */
export async function dungeonMarksOf(runsDir: string, runId: string, o: { ended: boolean; character: string | null; map: number }): Promise<CharacterMarks[]> {
  // Keyed by everything the marks are made from, and served only to a caller that also takes the run as ended: two handles that read the run's row off different stores (`bun wb store compare`) never share an answer one of them would not have built.
  const key = [join(runsDir, runId), o.character ?? "", o.map].join("\0");
  const kept = o.ended ? ended.get(key) : undefined;
  if (kept !== undefined) return kept;
  let marks: CharacterMarks[];
  if (isFanoutRun(runsDir, runId)) {
    marks = [];
    for (const s of fanoutSessions(runsDir, runId)) {
      const h = fanoutSession(runsDir, s.id);
      if (h !== null) marks.push(await marksOf(h, s.character, o.map, `${runsDir}\0${s.id}`, o.ended));
    }
  } else {
    marks = [await marksOf(runSession(runsDir, runId), o.character ?? runId, o.map, `${runsDir}\0${runId}`, o.ended)];
  }
  if (o.ended) ended.set(key, marks);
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
