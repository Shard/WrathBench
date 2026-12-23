/**
 * An arena match's row, from what the match job holds and what its runs
 * stamped, and the word it leaves for a match nobody lives to finish.
 *
 * While a match is played, `arena-state-<id>.json` in the runs directory is
 * the row as it would stand were the match cut off now: void, for a harness
 * fault, with the rounds ruled so far. The job writes the real row at the end
 * and removes it, and touches it while it lives (`ARENA_BEAT_MS`). A job killed
 * before that leaves it to go stale, and the supervisor then writes it as the row
 * (`settleInterrupted`): the match is on the
 * tab as void, and its pair owes it again. A match is never resumed.
 */

import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ARENA_MATCH_VERSION, ARENA_SIDES, arenaMatchFile, arenaMatchSchema, writeArenaMatch, type ArenaFormat, type ArenaMatch, type ArenaMatchSide, type ArenaRound, type ArenaSideRow } from "../runner/src/arena-match";
import type { CampaignFile } from "../runner/src/campaign-file";
import { launchedDefinition } from "../runner/src/campaign-file";
import { writeEndRequest, END_REQUEST_FILE } from "../runner/src/end-request";
import { ARENA_EPISODE_ID } from "../runner/src/episodes";
import { platformOf } from "../runner/src/platform";

const STATE = /^arena-state-(.+)\.json$/;
export const arenaStateFile = (id: string): string => `arena-state-${id}.json`;

/** A side as its run stamped itself, or null before the run has written its meta.json (or never came up). */
export function sideRowOf(runDir: string, o: { runId: string; entrant: string; file: CampaignFile }): ArenaSideRow | null {
  let meta: { config?: { model?: unknown; apiBase?: string; driver?: string }; comparability?: Record<string, unknown>; termination?: { reason?: unknown } };
  try {
    meta = JSON.parse(readFileSync(join(runDir, "meta.json"), "utf8")) as typeof meta;
  } catch {
    return null;
  }
  const { config, comparability: tuple } = meta;
  // A launch that failed leaves a stub, whose tuple says nothing of how it would have played.
  if (typeof config?.model !== "string" || typeof tuple?.["harness"] !== "string") return null;
  const def = launchedDefinition(o.file).party!;
  return {
    runId: o.runId,
    entrant: o.entrant,
    model: config.model,
    platform: platformOf(config.apiBase, config.driver),
    tuple: tuple as ArenaSideRow["tuple"],
    roster: def.members.map((m, i) => ({ member: m.id, role: m.role, character: m.character, guid: o.file.fanout?.members[i]?.guid ?? null, race: m.race, class: m.class, spec: m.spec ?? null })),
  };
}

export function matchRowOf(o: {
  id: string;
  startedAt: number;
  endedAt: number;
  format: ArenaFormat;
  arenas: readonly number[];
  staging: string | null;
  sides: Record<ArenaMatchSide, ArenaSideRow>;
  rounds: readonly ArenaRound[];
  void: ArenaMatch["void"];
}): ArenaMatch {
  return { v: ARENA_MATCH_VERSION, id: o.id, episode: ARENA_EPISODE_ID, startedAt: o.startedAt, endedAt: o.endedAt, format: o.format, arenas: [...o.arenas], staging: o.staging, sides: o.sides, rounds: [...o.rounds], void: o.void };
}

/** How often a match's job says it lives, and the silence after which it does not: by the file's time, since a pid says nothing of another pod or of a container that came back. */
export const ARENA_BEAT_MS = 20_000;
export const ARENA_BEAT_STALE_MS = 120_000;

export function beatArenaState(runsDir: string, id: string, now = Date.now()): void {
  try {
    utimesSync(join(runsDir, arenaStateFile(id)), now / 1000, now / 1000);
  } catch {
    // Not written yet: neither run is up.
  }
}

export function writeArenaState(runsDir: string, row: ArenaMatch): void {
  const path = join(runsDir, arenaStateFile(row.id));
  const tmp = join(runsDir, `.${arenaStateFile(row.id)}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(row)}\n`);
  renameSync(tmp, path);
}

export function dropArenaState(runsDir: string, id: string): void {
  rmSync(join(runsDir, arenaStateFile(id)), { force: true });
}

/**
 * Settle every match whose job is gone: ask what still plays of it to end, and
 * once nothing does, write its row as it was left. Never touches a match whose
 * job lives, a hand-run roster's included. Says what it did.
 */
export function settleInterrupted(runsDir: string, o: { live: (runId: string) => boolean; now: number; say: (line: string) => void }): void {
  let names: string[];
  try {
    names = readdirSync(runsDir);
  } catch {
    return;
  }
  for (const file of names) {
    const id = STATE.exec(file)?.[1];
    if (id === undefined) continue;
    try {
      if (o.now - statSync(join(runsDir, file)).mtimeMs < ARENA_BEAT_STALE_MS) continue;
      if (existsSync(join(runsDir, arenaMatchFile(id)))) {
        dropArenaState(runsDir, id);
        continue;
      }
      const row = arenaMatchSchema.parse(JSON.parse(readFileSync(join(runsDir, file), "utf8")));
      const playing = ARENA_SIDES.map((s) => row.sides[s].runId).filter((r) => o.live(r));
      for (const r of playing) {
        if (existsSync(join(runsDir, r, END_REQUEST_FILE))) continue;
        writeEndRequest(join(runsDir, r), { reason: "match-over", detail: "the match's job is gone, so the match is void" });
        o.say(`arena match ${id}: its job is gone and ${r} still plays — asked to end`);
      }
      if (playing.length > 0) continue;
      writeArenaMatch(runsDir, { ...row, endedAt: Math.max(row.endedAt, o.now) });
      dropArenaState(runsDir, id);
      o.say(`arena match ${id}: its job is gone — recorded void, and the pair owes it again`);
    } catch (e) {
      o.say(`arena match ${id}: its state could not be settled — ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
