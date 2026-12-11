/**
 * The run's session record: where the stack writes what the character did
 * (`wrath-mcp/docs/SESSION-FORMAT.md`), and what the runner still takes from
 * it while its own readers catch up.
 *
 * The stack records; the runner hands it a place. A run is its own evidence,
 * so the place is inside the run directory, `data/runs/<id>/session/`, and
 * the record is written there as it happens: there is no copy step, and no
 * moment at which the evidence exists only in a store someone else prunes. A
 * run directory with `session/session.json` is a v1 run; one without is a
 * 0.5 run, read through `viewer/legacy05-source.ts`.
 *
 * The run's readers take everything game-side from here
 * (`run-reader.ts`, `viewer/runs-source.ts`); the trajectory keeps the
 * model side only. The one thing the runner takes from the record while the
 * run plays is the kills: `RecordSignals` hands the loop each `kill` row the
 * stack wrote (after its write gate, so exactly what is on disk), and the
 * watchdogs end a campaign on the one it targets. Nothing here records
 * anything of its own.
 */

import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { SDK_VERSION } from "@wrathbench/sdk";
import { tokenFingerprint } from "@wrathbench/mcp/module-auth";
import {
  SessionReader,
  SessionWriter,
  ownGuidIndex,
  readSessionFile,
  type EventRow,
  type OwnGuid,
  type PartySignal,
  type SessionFile,
  type StreamName,
  type StreamRows,
} from "@wrathbench/mcp/record";
import { endFromRecord, hasRecordEnds, recordEndSignal, RecordEndReader, type EndCondition, type EndMet } from "./end-conditions";
import { fanoutSessionDir, SESSIONS_DIR } from "./run-reader";
import { stackCommit } from "./version";

/** The session record's directory inside a run directory. */
export const SESSION_DIR = "session";

export function sessionDirOf(runDir: string): string {
  return join(runDir, SESSION_DIR);
}

export function characterSessionDir(runDir: string, character: string): string {
  // A name is letters only; anything else never becomes a path (`run-reader.ts` owns the rule its readers resolve by).
  const dir = fanoutSessionDir(runDir, character);
  if (dir === null) throw new Error(`not a character name: ${JSON.stringify(character)}`);
  return dir;
}

/** A fan-out run's session directories, one per character; none for a single-character run. */
export function characterSessionDirs(runDir: string): string[] {
  try {
    return readdirSync(join(runDir, SESSIONS_DIR)).map((name) => join(runDir, SESSIONS_DIR, name));
  } catch {
    return [];
  }
}

/**
 * Remove a run's ring of nearby units, whatever is in it. The writer removes
 * it when the session closes; this is for the exits that never reach that (a
 * backstop `process.exit`) and for the archiver. Never throws.
 */
export function removeSessionRing(runDir: string): void {
  for (const dir of [sessionDirOf(runDir), ...characterSessionDirs(runDir)]) {
    try {
      rmSync(join(dir, "nearby"), { recursive: true, force: true });
    } catch {
      /* already gone, or a read-only disk the writer could not have used either */
    }
  }
}

/** Keep the newest this many undrained; a loop that stops draining loses the oldest. */
const SIGNAL_CAP = 256;

/**
 * The kills the stack recorded since the loop last asked, as the loop drains
 * them. Fed by `SessionWriter.onRows`, so it holds what was written and
 * nothing else: a foreign killer has no guid.
 */
export class RecordSignals {
  private readonly kills: PartySignal[] = [];
  /** Deaths and quests completed, counted as written: what a program-loop wake says changed while the model slept. */
  private deaths = 0;
  private quests = 0;
  /** Told of each death as it is written, with a fan-out run's character: a death wakes a sleeping model on the program loop (`wake.ts`). */
  onDeath: ((ts: number, character?: string) => void) | undefined;

  /** Deaths and quests completed written so far (`ProgramWake`). */
  counts(): { deaths: number; quests: number } {
    return { deaths: this.deaths, quests: this.quests };
  }

  /** `SessionWriter.onRows`. */
  readonly onRows = <S extends StreamName>(stream: S, rows: StreamRows[S][]): void => this.take(stream, rows, undefined);

  /** `SessionWriter.onRows` for one of several records sharing this drain: a fan-out run's `character`. */
  onRowsOf(character: string): <S extends StreamName>(stream: S, rows: StreamRows[S][]) => void {
    return (stream, rows) => this.take(stream, rows, character);
  }

  /**
   * Watch the record for a definition's record ends (`RecordEndReader`):
   * every row written from here on is folded as it is written, so a crossing
   * between two of the loop's drains is never missed. A run whose ends name
   * none of them never calls it.
   */
  watchEnds(ends: readonly EndCondition[]): void {
    if (hasRecordEnds(ends)) this.ends = new RecordEndReader(ends);
  }

  private ends: RecordEndReader | undefined;
  private endTold = false;

  /** Whether the run watches any record end (`watchEnds`). */
  get watchingEnds(): boolean {
    return this.ends !== undefined;
  }

  /** The record end met since the run began, once: null before it is met and after it was handed over. */
  drainEnd(): EndMet | null {
    const met = this.ends?.reached ?? null;
    if (met === null || this.endTold) return null;
    this.endTold = true;
    return met;
  }

  private take<S extends StreamName>(stream: S, rows: StreamRows[S][], character: string | undefined): void {
    if (this.ends !== undefined && this.ends.reached === null) {
      for (const row of rows) {
        const s = recordEndSignal(stream, row);
        if (s !== null && this.ends.note(s) !== null) break;
      }
    }
    if (stream !== "events") return;
    for (const row of rows as EventRow[]) {
      if (row.kind === "death") {
        this.deaths++;
        if (character === undefined) this.onDeath?.(row.ts);
        else this.onDeath?.(row.ts, character);
        continue;
      }
      if (row.kind === "quest") {
        this.quests++;
        continue;
      }
      if (row.kind !== "kill") continue;
      this.kills.push({
        kind: "kill",
        // A foreign killer's guid is never written; `self` and `member` still say whose kill it was.
        killerGuid: row.killerGuid ?? "",
        victimGuid: row.victimGuid,
        ...(row.entry !== undefined ? { entry: row.entry } : {}),
        ...(row.rank !== undefined ? { rank: row.rank } : {}),
        self: row.self,
        member: row.member,
        ts: row.ts,
        seq: row.seq ?? -1,
      });
      // A loop that stops draining loses the oldest.
      if (this.kills.length > SIGNAL_CAP) this.kills.splice(0, this.kills.length - SIGNAL_CAP);
    }
  }

  drainKills(): PartySignal[] {
    return this.kills.splice(0, this.kills.length);
  }
}

/**
 * Whether a recorded session met a definition's ends, read after the fact
 * the way the live run read it (`endFromRecord`): its events and trace rows
 * in the order of their own times, an events row first on a tie.
 */
export function endFromSession(ends: readonly EndCondition[], dir: string): EndMet | null {
  const reader = new SessionReader(dir);
  const rows = [
    ...reader.rows("events").map((row) => ({ stream: "events", row, ts: row.ts })),
    ...reader.rows("trace").map((row) => ({ stream: "trace", row, ts: row.ts })),
  ].sort((a, b) => a.ts - b.ts || (a.stream === b.stream ? 0 : a.stream === "events" ? -1 : 1));
  return endFromRecord(ends, rows);
}

/** The world a run that names none plays on: the deployment's one long-lived world. */
export const SHARED_WORLD = "shared";

/** The pointer a fleet launcher leaves in a run directory before the run exists (`infra/world.ts`). */
const WORLD_POINTER_FILE = "world.json";
const WORLD_ID_RE = /^w[a-z2-7]{10}$/;

/** The world a run directory's pointer names, or undefined when it has none. */
export function worldPointerOf(runDir: string): string | undefined {
  try {
    const id = (JSON.parse(readFileSync(join(runDir, WORLD_POINTER_FILE), "utf8")) as { id?: unknown } | null)?.id;
    return typeof id === "string" && WORLD_ID_RE.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The world a run directory's run played on: the pointer its launcher left
 * (`world.json`), else its meta.json's `config.world`, or undefined while
 * that cannot be said yet: no meta.json, or one that does not parse (a launch
 * still writing it). A meta that names no world is a shared-world run. Read
 * as plain JSON, not through the run config's schema, so a sibling written by
 * any version reads the same.
 */
export function runWorldOf(runDir: string): string | undefined {
  const pointer = worldPointerOf(runDir);
  if (pointer !== undefined) return pointer;
  let meta: unknown;
  try {
    meta = JSON.parse(readFileSync(join(runDir, "meta.json"), "utf8"));
  } catch {
    return undefined;
  }
  const world = (meta as { config?: { world?: unknown } } | null)?.config?.world;
  return typeof world === "string" && world.length > 0 ? world : SHARED_WORLD;
}

/**
 * The session directories of the runs in `runsDir` that play on `world`: the
 * ones whose characters can share it with this run's. Guids are per characters
 * database, so with a world of its own per attempt the same guid names a
 * different player on another world, and only a sibling on the same world may
 * make one own. A run's world never changes, so a definite answer is kept per
 * run directory for the life of the index; a run whose meta.json cannot be
 * read yet counts as shared for this pass and is asked again on the next.
 */
export function sameWorldSessionDirs(runsDir: string, world: string, known: Map<string, string>): string[] {
  let runs: string[];
  try {
    runs = readdirSync(runsDir);
  } catch {
    return [];
  }
  return runs.flatMap((run) => {
    const runDir = join(runsDir, run);
    let runWorld = known.get(runDir);
    if (runWorld === undefined) {
      const read = runWorldOf(runDir);
      if (read !== undefined) known.set(runDir, read);
      runWorld = read ?? SHARED_WORLD;
    }
    // Every run's one record, and every character's of a fan-out run.
    return runWorld === world ? [join(runDir, SESSION_DIR), ...characterSessionDirs(runDir)] : [];
  });
}

/**
 * The character guids the records of the other runs on `world` name now: what
 * the index would find, read once by a launcher for a run that cannot list
 * the runs directory itself (a run pod mounts only its own run directory,
 * `infra/run-pod.ts`). A sibling that records its character later is not in
 * it, and reads as foreign, the side the gate already errs on.
 */
export function deploymentOwnGuids(runsDir: string, world: string, exceptRunId: string): string[] {
  const out = new Set<string>();
  for (const dir of sameWorldSessionDirs(runsDir, world, new Map())) {
    if (dir.startsWith(join(runsDir, exceptRunId) + "/")) continue;
    const g = readSessionFile(dir)?.character?.guid;
    if (typeof g === "string" && g !== "") out.add(g);
  }
  return [...out].sort();
}

/** The gate's own set: the seeded guids first, then whatever the index finds. */
function seededOwn(seed: readonly string[], index: OwnGuid): OwnGuid {
  if (seed.length === 0) return index;
  const known = new Set(seed);
  return (guid) => known.has(guid) || index(guid);
}

/** The run's session record, opened: the writer the stack records through, and the bridge's signals. */
export interface SessionRecord {
  writer: SessionWriter;
  signals: RecordSignals;
}

export interface OpenSessionRecordOptions {
  runDir: string;
  /** The directory every run of this deployment lives in: its sessions on this run's world are the own ones. */
  runsDir: string;
  /**
   * The world this run plays on (`config.world`); absent, the pointer its
   * launcher left in the run directory, else `"shared"`. Only the runs in
   * `runsDir` on the same world can make a character own.
   */
  world?: string;
  /**
   * Character guids that are the deployment's own before any record names
   * them: a party's members, which the stager created and the launch carries
   * (`partyOwnGuids(config.party)`). Read from the run's config, so a resume
   * has them too.
   */
  ownGuids?: readonly string[];
  token: string;
  /** The run's secret scrub, applied to every line written. */
  scrub: (text: string) => string;
  module?: SessionFile["module"];
  /**
   * A fan-out run's character: its record goes in `sessions/<character>/`
   * rather than `session/`, and `token` is that character's own.
   */
  character?: string;
  /** The signals to feed, when several records share one drain (a fan-out run's characters). */
  signals?: RecordSignals;
}

/**
 * Open the run's session record in `<runDir>/session/`. The session id is the
 * token's fingerprint, the name the module's audit files use; the token
 * itself is never written. The deployment's own characters are the ones the
 * other runs' records on the same world name, which is what lets a party's
 * members be written in each other's group rows.
 */
export function openSessionRecord(o: OpenSessionRecordOptions): SessionRecord {
  const signals = o.signals ?? new RecordSignals();
  const commit = stackCommit();
  // A launcher's pointer says it before the run's config can: the run's own world either way.
  const world = o.world ?? worldPointerOf(o.runDir) ?? SHARED_WORLD;
  const worlds = new Map<string, string>();
  const writer = new SessionWriter({
    dir: o.character !== undefined ? characterSessionDir(o.runDir, o.character) : sessionDirOf(o.runDir),
    id: tokenFingerprint(o.token),
    stack: { version: SDK_VERSION, ...(commit !== undefined ? { commit } : {}) },
    ...(o.module !== undefined ? { module: o.module } : {}),
    // The session's world on its session.json, for a reader matching characters across sessions; absent on the shared one.
    ...(world !== SHARED_WORLD ? { world } : {}),
    own: seededOwn(
      o.ownGuids ?? [],
      ownGuidIndex(() => sameWorldSessionDirs(o.runsDir, world, worlds)),
    ),
    scrub: o.scrub,
    // Struck by the writer itself: a snippet can print `sdk.token`, and the record must not hold it.
    token: o.token,
    onRows: o.character !== undefined ? signals.onRowsOf(o.character) : signals.onRows,
  });
  writer.open();
  return { writer, signals };
}
