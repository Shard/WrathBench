/**
 * `bun wb inspect encounters <run-id>`: a run's boss encounters as the run
 * view derives them (`viewer/encounters.ts`): each pull of a registered boss,
 * how it ended and the lowest health the boss was read at, then each party
 * wipe no encounter ends on. One character's for a single-character run,
 * every character's together for a fan-out run.
 *
 * Read-only: the session records' trace and events, through the same handles
 * the viewer reads them by. The runs directory is `--runs-dir`, else
 * WRATHBENCH_RUNS_DIR, else `data/runs`. `--json` prints the encounters as
 * one JSON array, without their health series.
 */

import { join } from "node:path";
import { bossName } from "../runner/src/dungeons";
import { encountersOf, healthRead, partyWipesOf, type Encounter, type FightTrack } from "../viewer/encounters";
import { fightTrackOf } from "../viewer/fight-read";
import { fanoutSession, fanoutSessions, isFanoutRun, runSession } from "../viewer/runs-source";
import { bossLessWipes } from "../viewer/timeline-marks";

const REPO_ROOT = join(import.meta.dir, "..");

function clock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h > 0 ? `${h}h` : ""}${String(m).padStart(h > 0 ? 2 : 1, "0")}m${String(s % 60).padStart(2, "0")}s`;
}

const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 19) + "Z";

/** One encounter, one line; a kill nobody's target read says its pull is the party's combat. */
export function formatEncounter(e: Encounter): string {
  const name = bossName(e.entry) ?? `entry ${e.entry}`;
  const how = e.outcome === null ? "open" : e.outcome === "kill" ? "kill" : `${e.outcome} at ${e.low}%`;
  const took = e.end === null ? "" : `  ${clock(e.end - e.pull)}`;
  const unread = healthRead(e) ? "" : e.pull === e.end ? "  no health read, no combat seen" : "  no health read, pull from combat";
  return `${iso(e.pull)}  ${name.padEnd(22)} pull ${String(e.attempt).padStart(2)}  ${how.padEnd(13)}${took}${e.outcome === null || e.outcome === "kill" ? "" : `  ${e.down}/${e.members} down`}${unread}`;
}

/** A run's fight tracks, one per character with a record. */
export async function fightTracksOfRun(runsDir: string, runId: string): Promise<{ character: string; fight: FightTrack | null }[]> {
  if (!isFanoutRun(runsDir, runId)) return [{ character: runId, fight: await fightTrackOf(`${runsDir}\0${runId}`, runSession(runsDir, runId), false) }];
  const out: { character: string; fight: FightTrack | null }[] = [];
  for (const s of fanoutSessions(runsDir, runId)) {
    const h = fanoutSession(runsDir, s.id);
    out.push({ character: s.character, fight: h === null ? null : await fightTrackOf(`${runsDir}\0${s.id}`, h, false) });
  }
  return out;
}

export async function main(argv: string[] = Bun.argv.slice(2)): Promise<number> {
  const flag = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i === -1 ? undefined : argv[i + 1];
  };
  const runId = argv.find((a, i) => !a.startsWith("--") && argv[i - 1] !== "--runs-dir");
  if (runId === undefined) {
    console.error("usage: bun wb inspect encounters <run-id> [--json] [--runs-dir DIR]");
    return 2;
  }
  const runsDir = flag("--runs-dir") ?? process.env["WRATHBENCH_RUNS_DIR"] ?? join(REPO_ROOT, "data/runs");
  const tracks = await fightTracksOfRun(runsDir, runId);
  const encounters = encountersOf(tracks.map((t) => t.fight));
  if (argv.includes("--json")) {
    console.log(JSON.stringify(encounters.map((e) => { const { hp: _hp, ...rest } = e; return { ...rest, name: bossName(e.entry), healthRead: healthRead(e) }; })));
    return 0;
  }
  const withFight = tracks.filter((t) => t.fight !== null).length;
  console.log(`${runId}: ${tracks.length} character(s), ${withFight} that met a boss`);
  console.log("source    the files: the session records' trace and events");
  const by = new Map<number, Encounter[]>();
  for (const e of encounters) by.set(e.entry, [...(by.get(e.entry) ?? []), e]);
  for (const [entry, list] of by) {
    const count = (o: Encounter["outcome"]): number => list.filter((e) => e.outcome === o).length;
    const best = Math.min(...list.map((e) => e.low));
    console.log(`${(bossName(entry) ?? `entry ${entry}`).padEnd(22)} ${list.length} pull(s): ${count("kill")} kill, ${count("wipe")} wipe, ${count("reset")} reset, ${count(null)} open · lowest ${best}%`);
  }
  if (encounters.length === 0) console.log("no boss encounter");
  for (const e of encounters) console.log(formatEncounter(e));
  // A wipe at a boss nobody targeted is no encounter: the record says the party fell, not to whom.
  for (const ts of bossLessWipes(encounters, partyWipesOf(tracks.map((t) => t.fight)))) console.log(`${iso(ts)}  party wipe             no boss read: trash, or a boss nobody targeted`);
  return 0;
}

if (import.meta.main) process.exit(await main());
