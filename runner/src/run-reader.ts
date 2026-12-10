/**
 * What a run directory recorded, for every reader that is not the viewer's
 * session source: the run's own row, its state samples, its milestones and the
 * turn in flight at an instant. One module, so the scorer, the collector,
 * `bun wb inspect` and the fleet read a v1 run and a 0.5 run the same way.
 *
 * - A **v1** run (`<run>/session/session.json`) is read from its session record
 *   (`wrath-mcp/docs/SESSION-FORMAT.md`): samples are folded from the trace
 *   (`trace-samples.ts`) and milestones are the `events` stream's rows, each
 *   given the turn in flight by timestamp. Its trajectory is model-side and
 *   is read here only for that turn.
 * - A **0.5** run is read where 0.5 wrote it: run.sqlite's `state` table and
 *   the trajectory's `milestone` records. Nothing on disk is converted; a 0.5
 *   run stays readable, not comparable.
 * - A **fan-out** run (`<run>/sessions/<Character>/`, one record per
 *   character) has its run row and its trajectory read here, and each
 *   character's samples and reading off its own record
 *   (`characterSamplesOf`, `fanoutReadings`), under its session id
 *   `<run-id>~<Character>` (`fanoutSessionId`). The run-level readers keep
 *   answering for one character: `readStateSamples` and `latestReading` read
 *   empty and null, because no one character's curve or money is the run's,
 *   and `latestReading` is what a resume tells the model it was last seen
 *   at. Where a reader needs one figure for the run (the listing's level, the
 *   scheduler's best level) it takes the roll-up (`fanoutLead`): the
 *   character with the highest level, its xp beside it, the higher xp then
 *   the name breaking a tie. `bestLevelOf` is the highest level any
 *   character reached, which is the lead's.
 *
 * The run row is meta.json's (`runRowOfMeta`), except in a run directory that
 * has a run.sqlite: there the `run` table holds it, as 0.5 (and the first v1
 * builds) wrote it.
 *
 * Read-only throughout: a database opens read-only through `openRunDb`, and a
 * busy or missing file reads as nothing recorded, never as an error.
 *
 * The first of four run readers, each over the one before: this, one run's own
 * records; `run-list.ts`, a runs directory; `viewer/runs.ts`, a run's series
 * as the viewer's routes serve them; and `viewer/runs-source.ts`, the
 * inspector's `SessionSource`. This and the listing are the runner's because
 * the scorer, the collector and the scheduler read them and never import the
 * viewer; the other two are the viewer's because they return its wire shapes.
 */

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseLines, readSegmentBytes, readSessionFile, SessionReader, type CallRow, type EventRow, type StreamCursor, type TraceRow } from "@wrathbench/mcp/record";
import { platformOf } from "./platform";
import { openRunDb, RUN_DB_FILE } from "./rundb";
import { isBareSessionDir } from "./session-store";
import { TraceSampler, TurnIndex, type StateSample } from "./trace-samples";
import { num } from "./values";

/** The session record's directory inside a run directory (`session-record.ts`). */
const SESSION_DIR = "session";

/**
 * Where a fan-out run keeps its records: one session directory per character,
 * `sessions/<Character>/`, and no `session/`. A run has one layout or the
 * other, never both.
 */
export const SESSIONS_DIR = "sessions";

/** A character's directory name in a fan-out run: the name as the server spells it, letters only. */
const CHARACTER_NAME = /^[A-Za-z]+$/;

/**
 * What joins a fan-out run's id to one of its characters' names in a session
 * id. `~` never occurs in a run id (`isValidRunId` in `run-list.ts`), so
 * the split is unambiguous, and it needs no escaping in a URL path.
 */
export const FANOUT_SEP = "~";

/** A fan-out character's session id: the viewer's, and the collector's key for its rows. */
export function fanoutSessionId(runId: string, character: string): string {
  return `${runId}${FANOUT_SEP}${character}`;
}

/** The run id and character a fan-out session id names, or null for an id that is not one. */
export function parseFanoutSessionId(id: string): { runId: string; character: string } | null {
  const at = id.indexOf(FANOUT_SEP);
  if (at <= 0) return null;
  const character = id.slice(at + FANOUT_SEP.length);
  return isFanoutCharacterName(character) ? { runId: id.slice(0, at), character } : null;
}

/**
 * Whether a run directory holds a single-character v1 session record. A
 * fan-out run is not one. A bare session (`session-store.ts`), a session
 * record with no run around it, reads as one whose record is itself.
 */
export function isV1RunDir(dir: string): boolean {
  return existsSync(join(dir, SESSION_DIR, "session.json")) || isBareSessionDir(dir);
}

/**
 * Whether a run directory is a fan-out run: one agent driving several
 * characters. Its meta.json's `config.fanout` says so from the launch, before
 * any character's record exists; `sessions/` says so for a run whose
 * meta.json cannot be read.
 */
export function isFanoutRunDir(dir: string): boolean {
  if (isV1RunDir(dir)) return false;
  const config = readJson(join(dir, "meta.json"))?.["config"];
  if (typeof config === "object" && config !== null && typeof (config as Record<string, unknown>)["fanout"] === "object" && (config as Record<string, unknown>)["fanout"] !== null) return true;
  try {
    return statSync(join(dir, SESSIONS_DIR)).isDirectory();
  } catch {
    return false;
  }
}

/** Whether a string is a fan-out character's directory name; the only names `fanoutSessionDir` resolves. */
export function isFanoutCharacterName(name: string): boolean {
  return CHARACTER_NAME.test(name);
}

/**
 * A fan-out run's characters with a session record (`sessions/<Character>/session.json`),
 * in name order. Empty for any other run, and for a fan-out run whose
 * characters have not logged in yet.
 */
export function fanoutCharacters(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(join(dir, SESSIONS_DIR));
  } catch {
    return [];
  }
  return names.filter((n) => isFanoutCharacterName(n) && existsSync(join(dir, SESSIONS_DIR, n, "session.json"))).sort();
}

/** One fan-out character's session directory, or null for a name that is not one. Never a path outside `sessions/`. */
export function fanoutSessionDir(dir: string, character: string): string | null {
  return isFanoutCharacterName(character) ? join(dir, SESSIONS_DIR, character) : null;
}

/**
 * The race and class of the character a single-character run's record says
 * it played (`session/session.json`'s `character`), as the server reported
 * them: the observation beside the launch config's pin, which says only what
 * the model was told to create. The record holds the session's last
 * character, so a run that recreated its character reads as the one it ended
 * on. Null where there is no observation: no record (a 0.5 run, a launch that
 * never opened one), no character in the world yet, neither id reported, and
 * a fan-out run, whose records are per character and none of them the run's.
 */
export function observedStartOf(dir: string): { race: number | null; class: number | null } | null {
  const c = readSessionFile(join(dir, SESSION_DIR))?.character ?? null;
  if (c === null) return null;
  const race = typeof c.race === "number" ? c.race : null;
  const klass = typeof c.class === "number" ? c.class : null;
  return race === null && klass === null ? null : { race, class: klass };
}

/** A run's session directory: a bare session's is its own. */
export function sessionDirOfRun(dir: string): string {
  return isBareSessionDir(dir) ? dir : join(dir, SESSION_DIR);
}

// --------------------------------------------------------------- the run row

/**
 * The run row, in run.sqlite's column names, so a reader that used to say
 * `SELECT * FROM run` reads the same keys.
 */
export interface RunRowRecord {
  run_id: string;
  harness_version: string | null;
  started_at: number | null;
  ended_at: number | null;
  driver: string | null;
  shakeout: string | null;
  model: string | null;
  objective: string | null;
  character: string | null;
  platform: string | null;
  resolved_model: string | null;
  resolved_cli_version: string | null;
  resolved_provider: string | null;
  continued_from: string | null;
  termination_reason: string | null;
  termination_detail: string | null;
  pause_reason: string | null;
  reflecting_since: number | null;
  config_json: string | null;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

function readJson(path: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The run row as meta.json holds it: the launch's identity and config, the
 * provider's answer, and the verdict the runner keeps beside them
 * (`RunMeta.termination`, `endedAt`, `pauseReason`, `reflectingSince`). The
 * config is stored without its session token, as every copy but meta.json is.
 */
export function runRowOfMeta(runId: string, meta: Record<string, unknown>): RunRowRecord {
  const config = (typeof meta["config"] === "object" && meta["config"] !== null ? meta["config"] : {}) as Record<string, unknown>;
  const resolved = (typeof meta["resolved"] === "object" && meta["resolved"] !== null ? meta["resolved"] : {}) as Record<string, unknown>;
  const termination = (typeof meta["termination"] === "object" && meta["termination"] !== null ? meta["termination"] : {}) as Record<string, unknown>;
  const { token: _token, ...safeConfig } = config;
  return {
    run_id: runId,
    harness_version: str(meta["harnessVersion"]),
    started_at: num(meta["startedAt"]),
    ended_at: num(meta["endedAt"]),
    driver: str(config["driver"]),
    shakeout: str(meta["shakeout"]),
    model: str(config["model"]),
    objective: str(config["objective"]),
    character: str(config["character"]),
    platform: platformOf(str(config["apiBase"]) ?? undefined, str(config["driver"]) ?? undefined),
    resolved_model: str(resolved["model"]),
    resolved_cli_version: str(resolved["cliVersion"]),
    resolved_provider: str(resolved["provider"]),
    continued_from: str(config["continuedFrom"]),
    termination_reason: str(termination["reason"]),
    termination_detail: str(termination["detail"]),
    pause_reason: str(meta["pauseReason"]),
    reflecting_since: num(meta["reflectingSince"]),
    config_json: Object.keys(config).length > 0 ? JSON.stringify(safeConfig) : null,
  };
}

/**
 * A bare session's row (`session-store.ts`), off its `session.json`: when it
 * started and ended, and the character, its race and class carried in the
 * config the way a launch's are, so a listing reads them alike. Everything a
 * launch would have said (the model, the driver, the harness) is unknown and
 * stays null. The record's `id`, the token's fingerprint, is never copied.
 */
export function runRowOfBareSession(runId: string, session: Record<string, unknown> | null): Record<string, unknown> | null {
  if (session === null) return null;
  const ch = (typeof session["character"] === "object" && session["character"] !== null ? session["character"] : {}) as Record<string, unknown>;
  const config: Record<string, unknown> = {};
  if (str(ch["name"]) !== null) config["character"] = ch["name"];
  if (num(ch["race"]) !== null) config["race"] = ch["race"];
  if (num(ch["class"]) !== null) config["class"] = ch["class"];
  if (str(session["world"]) !== null) config["world"] = session["world"];
  const row: RunRowRecord = {
    run_id: runId,
    harness_version: null,
    started_at: num(session["started"]),
    ended_at: num(session["ended"]),
    driver: null,
    shakeout: null,
    model: null,
    objective: null,
    character: str(ch["name"]),
    platform: null,
    resolved_model: null,
    resolved_cli_version: null,
    resolved_provider: null,
    continued_from: null,
    termination_reason: null,
    termination_detail: null,
    pause_reason: null,
    reflecting_since: null,
    config_json: Object.keys(config).length > 0 ? JSON.stringify(config) : null,
  };
  return row as unknown as Record<string, unknown>;
}

/** A run directory's run.sqlite `run` row, or null when it has no such file or row. */
function sqliteRunRow(dir: string, runId: string): Record<string, unknown> | null {
  const path = join(dir, RUN_DB_FILE);
  if (!existsSync(path)) return null;
  let db: ReturnType<typeof openRunDb> | null = null;
  try {
    db = openRunDb(path, { readonly: true });
    return (db.query(`SELECT * FROM run WHERE run_id = ?`).get(runId) as Record<string, unknown> | null) ?? null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/**
 * The run's row.
 *
 * - A v1 run's is meta.json's. A first-build v1 run also has a run.sqlite,
 *   which only its own builds wrote: a verdict recorded there and never in
 *   meta.json is taken from it (a termination never reverts), and nothing
 *   else is, because a later build pauses, resumes and ends it in meta.json.
 * - A 0.5 run's is run.sqlite's `run` table, else meta.json's.
 *
 * Null when neither says anything about the run.
 */
export function readRunRow(dir: string, runId: string): Record<string, unknown> | null {
  if (isBareSessionDir(dir)) return runRowOfBareSession(runId, readJson(join(dir, "session.json")));
  const meta = readJson(join(dir, "meta.json"));
  const hasDb = existsSync(join(dir, RUN_DB_FILE));
  // A fan-out run's launch names a character, and no one character is the run (the header).
  if (meta !== null && isFanoutRunDir(dir)) return { ...runRowOfMeta(runId, meta), character: null } as unknown as Record<string, unknown>;
  if (isV1RunDir(dir) && meta !== null) {
    const row = runRowOfMeta(runId, meta);
    if (row.termination_reason === null && hasDb) {
      const old = sqliteRunRow(dir, runId);
      if (typeof old?.["termination_reason"] === "string" && old["termination_reason"] !== "") {
        row.termination_reason = old["termination_reason"];
        row.termination_detail = str(old["termination_detail"]);
        row.ended_at = num(old["ended_at"]);
        row.pause_reason = null;
      }
    }
    return row as unknown as Record<string, unknown>;
  }
  if (hasDb) {
    const row = sqliteRunRow(dir, runId);
    if (row !== null) return row;
  }
  return meta === null ? null : (runRowOfMeta(runId, meta) as unknown as Record<string, unknown>);
}

// ------------------------------------------------------------- turn in flight

interface KeptTurns {
  ino: number;
  size: number;
  index: TurnIndex;
  pending: string;
}
const turnMemo = new Map<string, KeptTurns>();
const TURN_MEMO_MAX = 256;
const CHUNK = 1 << 20;

/**
 * The run's turn index, read off its trajectory: only `request` and `resume`
 * lines are parsed, and a file read before is read on from where it was left.
 */
export function turnIndexOf(dir: string): TurnIndex {
  const path = join(dir, "trajectory.jsonl");
  const st = statSync(path, { throwIfNoEntry: false });
  if (st === undefined) return new TurnIndex();
  let kept = turnMemo.get(path);
  if (kept === undefined || kept.ino !== st.ino || kept.size > st.size) {
    kept = { ino: st.ino, size: 0, index: new TurnIndex(), pending: "" };
  }
  turnMemo.delete(path);
  turnMemo.set(path, kept);
  if (turnMemo.size > TURN_MEMO_MAX) turnMemo.delete(turnMemo.keys().next().value as string);
  if (kept.size === st.size) return kept.index;
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(CHUNK);
    const decoder = new TextDecoder();
    while (kept.size < st.size) {
      const n = readSync(fd, buf, 0, Math.min(CHUNK, st.size - kept.size), kept.size);
      if (n <= 0) break;
      kept.size += n;
      const text = kept.pending + decoder.decode(buf.subarray(0, n), { stream: true });
      const lines = text.split("\n");
      kept.pending = lines.pop() ?? "";
      for (const line of lines) noteTurnLine(kept.index, line);
    }
  } finally {
    closeSync(fd);
  }
  return kept.index;
}

/** Feed one trajectory line to a turn index, parsing only the two kinds it reads. */
export function noteTurnLine(index: TurnIndex, line: string): void {
  if (!line.includes('"t":"request"') && !line.includes('"t":"resume"')) return;
  try {
    index.note(JSON.parse(line) as Record<string, unknown>);
  } catch {
    /* a torn line */
  }
}

/**
 * How many wakes the run has had: its `wake` records, one per wake block the
 * model was handed. Where a resumed run's wake count continues from — the
 * count, not the highest `n`, which a resume before this restarted at 1.
 */
export function wakeCountOf(dir: string): number {
  const path = join(dir, "trajectory.jsonl");
  const st = statSync(path, { throwIfNoEntry: false });
  if (st === undefined) return 0;
  let count = 0;
  let pending = "";
  const note = (line: string): void => {
    if (!line.includes('"t":"wake"')) return;
    try {
      if ((JSON.parse(line) as Record<string, unknown>)["t"] === "wake") count++;
    } catch {
      /* a torn line */
    }
  };
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(CHUNK);
    const decoder = new TextDecoder();
    for (let at = 0; at < st.size; ) {
      const n = readSync(fd, buf, 0, Math.min(CHUNK, st.size - at), at);
      if (n <= 0) break;
      at += n;
      const lines = (pending + decoder.decode(buf.subarray(0, n), { stream: true })).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) note(line);
    }
  } finally {
    closeSync(fd);
  }
  note(pending);
  return count;
}

// ------------------------------------------------------------- state samples

interface KeptSampler {
  sampler: TraceSampler;
  cursor: StreamCursor | undefined;
  samples: StateSample[];
  /** The stream's shape when last read: its segment count and newest segment's size. */
  stat: string;
}
const samplerMemo = new Map<string, KeptSampler>();
/**
 * The most characters a fan-out run drives: the stack's ceiling on
 * `--max-characters` (`MAX_CHARACTERS_LIMIT`, `@wrathbench/mcp/fanout`, which
 * a test holds this to; not imported, since that module brings the stack's
 * tool surface with it).
 */
const FANOUT_CHARACTERS_MAX = 40;
/**
 * How many session records keep their folded samples, least recently read
 * evicted first. Every poll of a fan-out run reads each of its characters in
 * turn, and a cycle through more records than the memo holds evicts each one
 * just before it is read again, refolding every trace from scratch every
 * poll. So the memo holds the largest fan-out run whole, beside the sixteen
 * single runs it held before. Bounded, because a long run's samples are a few
 * MB with their inventories: a few hundred MB at the worst, never the corpus.
 * Two fan-out runs at the ceiling read in the same poll would still cycle.
 */
export const SAMPLER_MEMO_MAX = FANOUT_CHARACTERS_MAX + 16;

/** The trace's shape (`traceStatOf`), and the newest segment it names; null with no segment. */
function streamShape(reader: SessionReader): { stat: string; newest: string | null } {
  const segs = reader.segments("trace");
  const newest = segs[segs.length - 1];
  if (newest === undefined) return { stat: "0", newest: null };
  const st = statSync(newest.path, { throwIfNoEntry: false });
  return { stat: `${segs.length}:${newest.stem}:${st?.size ?? 0}`, newest: newest.stem };
}
function streamStat(reader: SessionReader): string {
  return streamShape(reader).stat;
}

/**
 * A session record's trace as `sessionSamplesOf` keys its fold: the segment
 * count and the newest segment's name and size. Equal shapes fold to the
 * same samples, so a caller that kept the shape it last folded (the
 * collector, across a restart) can tell it has nothing to read without
 * folding. Null when the record cannot be read.
 */
export function traceStatOf(sessionDir: string): string | null {
  try {
    return streamStat(new SessionReader(sessionDir));
  } catch {
    return null;
  }
}

/**
 * Every sample a v1 run's trace yields, oldest first, each with the turn in
 * flight. Kept per session and read on from where it was left, so a live run
 * polled every few seconds folds only what is new.
 */
export function traceSamplesOf(dir: string): StateSample[] {
  return sessionSamplesOf(sessionDirOfRun(dir), dir);
}

/**
 * One fan-out character's samples, off its own record, each with the run's
 * turn in flight (one agent, one trajectory); empty for a name that is not
 * one of the run's.
 */
export function characterSamplesOf(dir: string, character: string): StateSample[] {
  const sessionDir = fanoutSessionDir(dir, character);
  return sessionDir === null ? [] : sessionSamplesOf(sessionDir, dir);
}

/** The samples a session record's trace yields, the turns read off the run's trajectory in `dir`. */
export function sessionSamplesOf(sessionDir: string, dir: string): StateSample[] {
  return sessionSamplesRead(sessionDir, dir).samples;
}

/**
 * `sessionSamplesOf`, and whether the samples cover the whole trace as it
 * stood (`stat`, its shape when read). A tail stops without an error at a
 * segment it cannot read (one being compressed or renamed, say), so a read
 * is whole only when it reached the newest segment the shape names. A short
 * read keeps its samples, a prefix of the fold, but not the shape: the next
 * call reads on from where it stopped, and the collector keeps no mark of a
 * shape it did not read whole.
 */
export function sessionSamplesRead(sessionDir: string, dir: string): { samples: StateSample[]; stat: string | null; complete: boolean } {
  const reader = new SessionReader(sessionDir);
  let shape: { stat: string; newest: string | null };
  try {
    shape = streamShape(reader);
  } catch {
    return { samples: [], stat: null, complete: false };
  }
  const turns = turnIndexOf(dir);
  let kept = samplerMemo.get(sessionDir);
  if (kept === undefined) kept = { sampler: new TraceSampler((ts) => turns.at(ts)), cursor: undefined, samples: [], stat: "" };
  samplerMemo.delete(sessionDir);
  samplerMemo.set(sessionDir, kept);
  if (samplerMemo.size > SAMPLER_MEMO_MAX) samplerMemo.delete(samplerMemo.keys().next().value as string);
  if (kept.stat === shape.stat) return { samples: kept.samples, stat: shape.stat, complete: true };
  let complete = false;
  try {
    const { rows, cursor } = reader.tail("trace", kept.cursor);
    kept.samples.push(...kept.sampler.push(rows));
    kept.cursor = cursor;
    // Segment stems sort by time: a cursor at (or past) the newest one read everything the shape names.
    complete = shape.newest === null || (cursor !== undefined && cursor.segment >= shape.newest);
    if (complete) kept.stat = shape.stat;
  } catch {
    /* a segment mid-rename: the next read picks it up */
  }
  return { samples: kept.samples, stat: shape.stat, complete };
}

/**
 * A stream's rows past `cursor`, one segment's at a time: `SessionReader.tail`
 * read on the same rule (a cursor's segment from its offset, every later one
 * whole, a segment gone from the ring skipped to the next), but yielding each
 * segment's rows and the cursor after them instead of gathering the whole
 * stream. What the collector reads a long record with: a trace of thousands
 * of segments parsed at once is a gigabyte of rows, one segment a few hundred
 * kilobytes. The return value says whether the read reached the stream's
 * newest segment; a segment it could not read ends it short, as `tail` does.
 */
export function* tailBySegment<S extends "trace" | "events" | "calls">(
  reader: SessionReader,
  stream: S,
  cursor: StreamCursor | undefined,
): Generator<{ rows: StreamRowOf<S>[]; cursor: StreamCursor }, { cursor: StreamCursor | undefined; complete: boolean }> {
  const segs = reader.segments(stream);
  if (segs.length === 0) return { cursor, complete: true };
  let i = cursor === undefined ? 0 : segs.findIndex((s) => s.stem === cursor.segment);
  let offset = cursor?.offset ?? 0;
  if (i < 0) {
    i = segs.findIndex((s) => s.stem > cursor!.segment);
    offset = 0;
    if (i < 0) return { cursor, complete: true };
  }
  let at: StreamCursor = { segment: segs[i]!.stem, offset };
  for (; i < segs.length; i++) {
    const seg = segs[i]!;
    let bytes: Uint8Array;
    try {
      bytes = readSegmentBytes(seg.path);
    } catch {
      return { cursor: at, complete: false };
    }
    const parsed = parseLines<StreamRowOf<S>>(bytes, seg.stem === at.segment ? at.offset : 0);
    at = { segment: seg.stem, offset: parsed.consumed };
    yield { rows: parsed.rows, cursor: at };
  }
  return { cursor: at, complete: true };
}
type StreamRowOf<S extends "trace" | "events" | "calls"> = S extends "trace" ? TraceRow : S extends "events" ? EventRow : CallRow;

/**
 * A trace's fold carried between reads without its samples: the sampler (its
 * running state), where it read to, and how many samples it has yielded.
 * What the collector keeps per series, where `sessionSamplesRead`'s memo
 * keeps every sample too, for a viewer that serves them.
 */
export interface SampleFold {
  sampler: TraceSampler;
  cursor: StreamCursor | undefined;
  /** Samples yielded so far; the next one's `seq` is this plus one. */
  count: number;
}

/**
 * A session record's samples past `fold` (from the first, without one), one
 * trace segment's at a time, the same samples in the same order with the same
 * `seq` as `sessionSamplesRead` makes. The return value is the fold to carry
 * on from, the trace's shape when the read began (`traceStatOf`) and whether
 * the read reached the newest segment that shape names: a short read's mark
 * must not be kept (`sessionSamplesRead`).
 */
export function* foldSessionSamples(
  sessionDir: string,
  dir: string,
  fold?: SampleFold,
): Generator<StateSample[], { fold: SampleFold; stat: string | null; complete: boolean }> {
  const reader = new SessionReader(sessionDir);
  const turns = turnIndexOf(dir);
  const kept: SampleFold = fold ?? { sampler: new TraceSampler((ts) => turns.at(ts)), cursor: undefined, count: 0 };
  let shape: { stat: string; newest: string | null };
  try {
    shape = streamShape(reader);
  } catch {
    return { fold: kept, stat: null, complete: false };
  }
  const read = tailBySegment(reader, "trace", kept.cursor);
  for (;;) {
    const step = read.next();
    if (step.done === true) {
      const cursor = step.value.cursor;
      const complete = step.value.complete && (shape.newest === null || (cursor !== undefined && cursor.segment >= shape.newest));
      return { fold: kept, stat: shape.stat, complete };
    }
    const samples = kept.sampler.push(step.value.rows);
    kept.cursor = step.value.cursor;
    kept.count += samples.length;
    if (samples.length > 0) yield samples;
  }
}

/** A 0.5 run's `state` rows, oldest first, as stored; empty when it has none. */
function sqliteStateRows(dir: string, runId: string): Record<string, unknown>[] {
  const path = join(dir, RUN_DB_FILE);
  if (!existsSync(path)) return [];
  let db: ReturnType<typeof openRunDb> | null = null;
  try {
    db = openRunDb(path, { readonly: true });
    return db.query(`SELECT rowid AS seq, * FROM state WHERE run_id = ? ORDER BY ts, rowid`).all(runId) as Record<string, unknown>[];
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

/**
 * The run's state samples in the `state` table's columns, oldest first, with
 * `seq` the store's tiebreaker: a v1 run's folded from its trace, a 0.5 run's
 * as its run.sqlite holds them (`seq` its rowid).
 */
export function readStateSamples(dir: string, runId: string): Record<string, unknown>[] {
  if (isV1RunDir(dir)) return traceSamplesOf(dir) as unknown as Record<string, unknown>[];
  // Several characters, none of them the run (the header).
  if (isFanoutRunDir(dir)) return [];
  return sqliteStateRows(dir, runId);
}

/**
 * The newest sample's reading of each column, or null when the run recorded
 * none. A column is the newest sample that carried it (a sample with no level
 * does not hide the level before it), so `level` and `xp` are read as a pair.
 */
export function latestReading(dir: string, runId: string): LatestReading | null {
  return readingOfSamples(readStateSamples(dir, runId));
}

/** A run's or one fan-out character's newest reading of each column (`latestReading`). */
export interface LatestReading {
  level: number | null;
  xp: number | null;
  money: number | null;
  questsCompleted: number | null;
  items: string | null;
  map: number | null;
  zone: number | null;
  area: number | null;
  ts: number | null;
}

/**
 * `latestReading` over samples in hand, oldest first: a fan-out character's
 * (`characterSamplesOf`) as well as a run's. Null when there are none.
 */
export function readingOfSamples(rows: readonly Record<string, unknown>[] | readonly StateSample[]): LatestReading | null {
  if (rows.length === 0) return null;
  const out = { level: null as number | null, xp: null as number | null, money: null as number | null, questsCompleted: null as number | null, items: null as string | null, map: null as number | null, zone: null as number | null, area: null as number | null, ts: null as number | null };
  let pairSeen = false;
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]! as Record<string, unknown>;
    out.ts ??= num(r["ts"]);
    if (!pairSeen && typeof r["level"] === "number" && r["level"] > 0) {
      out.level = r["level"];
      out.xp = num(r["xp"]);
      pairSeen = true;
    }
    out.money ??= num(r["money"]);
    out.questsCompleted ??= num(r["quests_completed"]);
    if (out.items === null && typeof r["items"] === "string" && r["items"].length > 0) out.items = r["items"];
    if (out.map === null && typeof r["map"] === "number") {
      out.map = r["map"];
      out.zone = num(r["zone"]);
      out.area = num(r["area"]);
    }
  }
  return out;
}

/** The newest level and xp a run of samples carried, read as a pair; null when none carried a level. */
function levelXpOf(samples: readonly StateSample[]): { level: number; xp: number | null; ts: number } | null {
  for (let i = samples.length - 1; i >= 0; i--) {
    const r = samples[i]!;
    if (r.level !== null && r.level > 0) return { level: r.level, xp: r.xp, ts: r.ts };
  }
  return null;
}

/** One fan-out character's newest level and xp, and when it was read. */
export interface FanoutReading {
  character: string;
  level: number | null;
  xp: number | null;
  ts: number | null;
}

/**
 * Each fan-out character's newest level and xp, off its own record, in name
 * order; a character whose trace carried no level yet reads nulls. Empty for
 * any other run.
 */
export function fanoutReadings(dir: string): FanoutReading[] {
  return fanoutCharacters(dir).map((character) => {
    const r = levelXpOf(characterSamplesOf(dir, character));
    return { character, level: r?.level ?? null, xp: r?.xp ?? null, ts: r?.ts ?? null };
  });
}

/**
 * The one figure a fan-out run is summed up by where a reader needs one (the
 * listing's level, the scheduler's best level): the character with the
 * highest level, then the higher xp, then the first by name. Null when no
 * character carries a level. The same rule over the store's rows
 * (`viewer/clickhouse.ts`) and the files, so the two cannot disagree.
 */
export function fanoutLead<T extends { character: string; level: number | null; xp: number | null }>(readings: readonly T[]): T | null {
  let lead: T | null = null;
  for (const r of readings) {
    if (r.level === null || r.level <= 0) continue;
    if (lead === null || r.level > lead.level! || (r.level === lead.level && (r.xp ?? -1) > (lead.xp ?? -1)) || (r.level === lead.level && r.xp === lead.xp && r.character < lead.character)) lead = r;
  }
  return lead;
}

/** The highest level a run's samples reached, or null when none carried one: `MAX(level)` over the samples. A fan-out run's is its lead's (`fanoutLead`). */
export function bestLevelOf(dir: string, runId: string): number | null {
  if (isFanoutRunDir(dir)) return fanoutLead(fanoutReadings(dir))?.level ?? null;
  if (!isV1RunDir(dir)) {
    const path = join(dir, RUN_DB_FILE);
    if (!existsSync(path)) return null;
    let db: ReturnType<typeof openRunDb> | null = null;
    try {
      db = openRunDb(path, { readonly: true });
      const r = db.query(`SELECT MAX(level) AS v FROM state WHERE run_id = ? AND level > 0`).get(runId) as { v?: unknown } | null;
      return num(r?.v);
    } catch {
      return null;
    } finally {
      db?.close();
    }
  }
  let best: number | null = null;
  for (const r of traceSamplesOf(dir)) if (r.level !== null && r.level > 0 && (best === null || r.level > best)) best = r.level;
  return best;
}

// ---------------------------------------------------------------- milestones

/**
 * One `events` row as the trajectory's `milestone` record carried the same
 * transition (`MilestoneLine` in trajectory.ts), so the derivations that read
 * those (`run-totals.ts`) read both. Ids stay as the stack wrote them; the
 * zone and area become `{ id }` and a flight's area `{ areaId }`, the record's
 * spellings. `observedTs` is the row's own instant, which on a v1 row is the
 * event's. Null for a row that is not a milestone (`key`, `quest`).
 */
export function milestoneOfEvent(row: EventRow, turn: number | null): Record<string, unknown> | null {
  const base = { t: "milestone", ts: row.ts, observedTs: row.ts, ...(turn !== null ? { turn } : {}) };
  const ids = (v: number | undefined): { id: number } | undefined => (v === undefined ? undefined : { id: v });
  switch (row.kind) {
    case "key":
    case "quest":
    // A creature's health in view is a reading at each change, not a milestone: a fight writes thousands.
    case "health":
      return null;
    case "zone":
    case "area":
      return { ...base, kind: row.kind, ...(row.from !== undefined ? { from: { id: row.from } } : {}), to: { id: row.to } };
    case "level":
      return { ...base, kind: "level", ...(row.from !== undefined ? { from: row.from } : {}), to: row.to, ...(row.xp !== undefined ? { xp: row.xp } : {}) };
    case "death":
      return {
        ...base,
        kind: "death",
        ...(row.position !== undefined ? { position: row.position } : {}),
        ...(row.zone !== undefined ? { zone: ids(row.zone) } : {}),
        ...(row.area !== undefined ? { area: ids(row.area) } : {}),
        ...(row.released !== undefined ? { released: row.released } : {}),
      };
    case "taxi":
      return { ...base, kind: "taxi", ...(row.position !== undefined ? { position: row.position } : {}), ...(row.area !== undefined ? { from: { areaId: row.area } } : {}) };
    case "taxi_landed":
      return { ...base, kind: "taxi_landed", ...(row.position !== undefined ? { position: row.position } : {}), ...(row.area !== undefined ? { to: { areaId: row.area } } : {}) };
    case "group": {
      const { ts: _ts, seq: _seq, kind, ...rest } = row;
      return { ...base, kind, ...rest };
    }
    default: {
      const { ts: _ts, seq: _seq, ...rest } = row as EventRow & { seq?: number };
      return { ...base, ...rest };
    }
  }
}

/**
 * How many events a v1 run's tool calls served, off its session record's
 * `calls` stream (`events` rows); 0 for a 0.5 run, whose served batches are
 * all trajectory records.
 */
export function calledEventCountOf(dir: string): number {
  if (!isV1RunDir(dir)) return 0;
  let n = 0;
  try {
    for (const row of new SessionReader(sessionDirOfRun(dir)).rows("calls")) if (row.kind === "events") n += row.count;
  } catch {
    /* an unreadable segment counts nothing */
  }
  return n;
}
