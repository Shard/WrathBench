/**
 * `bun wb inspect encounters <run-id>`: a run's boss encounters as the run
 * view derives them (`viewer/encounters.ts`): each pull of a registered boss,
 * how it ended and the lowest health the boss was read at, then each party
 * wipe no encounter ends on, then a line per dungeon met with its progress as
 * the dungeon board reads an attempt's (`progressOf`): the route bosses done,
 * an encounter of several creatures counted once when all of them died, and
 * the boss it stopped on. A pull is one creature's, so a member of such an
 * encounter is named as itself. One character's for a single-character run,
 * every character's together for a fan-out run. `--until` reads the record
 * as it stood at a moment: where a run was before a later kill.
 *
 * Read-only: the session records' trace and events, through the same handles
 * the viewer reads them by. The runs directory is `--runs-dir`, else
 * WRATHBENCH_RUNS_DIR, else `data/runs`. `--json` prints the encounters as
 * one JSON array, without their health series.
 */

import { join } from "node:path";
import { bossName, creatureName, creaturesOf, DUNGEONS, ENCOUNTER_SETS, routeOf, type Dungeon } from "../runner/src/dungeons";
import { dungeonMarksOf } from "../viewer/dungeon-marks";
import { progressOf, type CharacterMarks } from "../viewer/dungeons";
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
  const name = creatureName(e.entry) ?? `entry ${e.entry}`;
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
  const runId = argv.find((a, i) => !a.startsWith("--") && argv[i - 1] !== "--runs-dir" && argv[i - 1] !== "--until");
  const untilArg = flag("--until");
  const until = untilArg === undefined ? null : /^\d+$/.test(untilArg) ? Number(untilArg) : Date.parse(untilArg);
  if (runId === undefined || (until !== null && !Number.isFinite(until))) {
    console.error("usage: bun wb inspect encounters <run-id> [--json] [--until ISO|epoch-ms] [--runs-dir DIR]");
    return 2;
  }
  const runsDir = flag("--runs-dir") ?? process.env["WRATHBENCH_RUNS_DIR"] ?? join(REPO_ROOT, "data/runs");
  const tracks = (await fightTracksOfRun(runsDir, runId)).map((t) => ({ ...t, fight: until === null ? t.fight : fightUntil(t.fight, until) }));
  const encounters = encountersOf(tracks.map((t) => t.fight));
  if (argv.includes("--json")) {
    console.log(JSON.stringify(encounters.map((e) => { const { hp: _hp, ...rest } = e; return { ...rest, name: creatureName(e.entry), healthRead: healthRead(e) }; })));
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
    console.log(`${(creatureName(entry) ?? `entry ${entry}`).padEnd(22)} ${list.length} pull(s): ${count("kill")} kill, ${count("wipe")} wipe, ${count("reset")} reset, ${count(null)} open · lowest ${best}%`);
  }
  if (encounters.length === 0) console.log("no boss encounter");
  for (const e of encounters) console.log(formatEncounter(e));
  // A wipe at a boss nobody targeted is no encounter: the record says the party fell, not to whom.
  for (const ts of bossLessWipes(encounters, partyWipesOf(tracks.map((t) => t.fight)))) console.log(`${iso(ts)}  party wipe             no boss read: trash, or a boss nobody targeted`);
  for (const d of dungeonsMet(encounters)) console.log(await progressLine(runsDir, runId, d, until));
  return 0;
}

/** A fight track as it stood at `until`: what was recorded by then. */
export function fightUntil(t: FightTrack | null, until: number): FightTrack | null {
  if (t === null) return null;
  return { sights: t.sights.filter((s) => s[0] <= until), flags: t.flags.filter((f) => f[0] <= until), kills: t.kills.filter((k) => k[0] <= until) };
}

/** A character's marks as they stood at `until`. */
function marksUntil(m: CharacterMarks, until: number): CharacterMarks {
  return {
    character: m.character,
    kills: m.kills.filter((k) => k.ts <= until),
    deaths: m.deaths.filter((ts) => ts <= until),
    resurrects: m.resurrects.filter((ts) => ts <= until),
    entered: m.entered !== null && m.entered <= until ? m.entered : null,
    fight: fightUntil(m.fight ?? null, until),
  };
}

/** The registry's dungeons whose boss creatures the run's encounters name, in registry order. */
function dungeonsMet(encounters: readonly Encounter[]): Dungeon[] {
  const met = new Set(encounters.map((e) => e.entry));
  return DUNGEONS.filter((d) => d.bosses.some((b) => creaturesOf(b).some((e) => met.has(e))));
}

/**
 * The run's progress in one dungeon as the dungeon board derives an
 * attempt's (`progressOf`, off the same marks the board reads): the route
 * bosses done of the route's, an encounter of several when it was done, and
 * the route boss it stopped on with the lowest health read at it. The whole
 * run, whatever its verdict: whether it counts or cleared is the board's;
 * with `until`, the run as it stood then.
 */
export async function progressLine(runsDir: string, runId: string, d: Dungeon, until: number | null = null): Promise<string> {
  const read = await dungeonMarksOf(runsDir, runId, { ended: false, character: null, map: d.map });
  const marks = until === null ? read : read.map((m) => marksUntil(m, until));
  const p = progressOf(d, marks, Math.max(marks.length, 1));
  const name = (entry: number): string => bossName(entry) ?? `entry ${entry}`;
  const sets = [...p.credited].filter(([k]) => ENCOUNTER_SETS.has(k)).map(([k, ts]) => ` · ${name(k)} done ${iso(ts)}`);
  const end = p.endTs === null ? `${name(d.end)} not killed` : `${name(d.end)} killed ${iso(p.endTs)}`;
  const stop = p.stoppedOn === null ? "" : ` · stopped on ${name(p.stoppedOn.entry)}, lowest ${p.stoppedOn.lowestPct === null ? "not read" : `${p.stoppedOn.lowestPct}%`}`;
  return `${d.id.padEnd(22)} ${p.bosses.length} of ${routeOf(d).length} route bosses · ${end}${sets.join("")}${stop}`;
}

if (import.meta.main) process.exit(await main());
