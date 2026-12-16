/**
 * The runs as the inspector reads them: WrathBench's implementation of the
 * inspector's `SessionSource` (`@wrathbench/inspector`), over the runs
 * directory. Everything that reads a run's session side (the trace, the ring
 * of nearby units, the movement intentions) asks this, and the inspector's
 * readout does the rest, so the codecs and the API are the same for a run as
 * for a session in a bare store.
 *
 * - A **v1** run keeps its session record in `<run>/session/`, written by the
 *   stack (`wrath-mcp/docs/SESSION-FORMAT.md`): read with the inspector's
 *   own store reader, under the run's id.
 * - A **0.5** run has none: its trace and moves are tables of `run.sqlite`
 *   and its ring is one-minute files in `<run>/nearby/`. `legacy05-source.ts`
 *   reads those and presents them as the v1 record's rows. Nothing on disk is
 *   converted; a 0.5 run stays readable, not comparable.
 *
 * - A **bare** session, one a standalone wrath-mcp recorded into the store
 *   read beside the runs (`WRATHBENCH_SESSION_STORE`,
 *   `runner/src/session-store.ts`), has no run around it: read like a v1
 *   run's record, under its viewer id (`mcp-…`), never its directory's name.
 *
 * - A **fan-out** run, one agent driving several characters, keeps one
 *   record per character in `<run>/sessions/<Character>/` and has no
 *   `session/`: each is a session of its own, under `<run-id>~<Character>`.
 *
 * A single-character run's session id is its run's id, which is also what
 * every packed window carries as `run`. A fan-out character's is the run id,
 * `~` and the character's name, and its windows carry that: `~` never occurs
 * in a run id (`isValidRunId` in `run-list.ts` allows letters, digits, `.`, `_`
 * and `-`), so the split is unambiguous, and it needs no escaping in a URL
 * path (`FANOUT_SEP`, `run-reader.ts`). A fan-out run's own id opens
 * nothing, since no one character is the run, and its sessions are listed
 * with the run id as their `group`; the API's replay routes open a character
 * by its id (`fanoutSession`).
 *
 * Every v1 record's `session.json` is presented with its `id` replaced by the
 * session's id as defined here, so the listing and the detail agree with the
 * handle: the record's own `id` is the session token's fingerprint, the stem
 * of the module's audit files, and no response of the viewer (which has no
 * login) names one. The stack's own bin keys a bare store by that id and
 * stays as it is. The viewer serves its handle as the operator; nothing it
 * serves is scoped to a user.
 *
 * The last of four run readers: `runner/src/run-reader.ts` and
 * `runner/src/run-list.ts` read a run's own records and a runs directory for
 * every reader, and `runs.ts` a run's series for the viewer's routes; this one
 * is a run read as a session, which only the inspector's API and the views it
 * serves ask for, so it is the viewer's.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { StoredSessionHandle, inScope, type SessionEntry, type SessionHandle, type SessionScope, type SessionSource } from "@wrathbench/inspector";
import type { SessionFile } from "@wrathbench/mcp/record";
import { FANOUT_SEP, fanoutCharacters, fanoutSessionDir, fanoutSessionId, isFanoutRunDir, isV1RunDir, parseFanoutSessionId, sessionDirOfRun } from "../runner/src/run-reader";
import { listBareSessions, sessionStoreOf, type BareSession } from "../runner/src/session-store";
import { legacy05Session } from "./legacy05-source";
import { runDir } from "../runner/src/run-list";
import { SEED_FILE } from "../runner/src/launch-files";
import { hasBoard } from "../runner/src/episodes";

/** The session record's directory inside a run directory (`runner/src/session-record.ts`). */
export const SESSION_DIR = "session";

/** Whether a run directory holds a single-character v1 session record; a bare session's id is one (`session-store.ts`). */
export function isV1Run(runsDir: string, runId: string): boolean {
  const dir = runDir(runsDir, runId);
  return dir !== null && isV1RunDir(dir);
}

/** Whether a run is a fan-out run (`isFanoutRunDir`): several characters, a record each. */
export function isFanoutRun(runsDir: string, runId: string): boolean {
  return isFanoutRunDir(join(runsDir, runId));
}

/**
 * Whether a public handle withholds a run for being fan-out: every fan-out
 * run but one stamped, in its meta.json (the file `isFanoutRunDir` reads),
 * with a task id that has a table on the dungeon board (`hasBoard`):
 * `deadmines-solo`, one agent driving the staged party, whose table and runs
 * went public at the v1 cutover (operator delegated, 2026-11-15), and the raid
 * evals `onyxia-solo` and `naxxramas-solo`, one agent driving ten. By the
 * board, not by agent count, so another one-agent task id is withheld until
 * it is given a table, the one list a public handle names task ids from. A
 * probe's fan-out square is stamped `probing`, so it stays withheld.
 *
 * A launch of a one-agent arm that never wrote its characters' records (a
 * `launch-failed` stub, `writeLaunchFailure`, or one in its first seconds) has
 * no session directory for `isFanoutRunDir` to find, and is withheld all the
 * same, by its `campaign.json` (`isOneAgentLaunch`): its campaign is on no
 * public page either (operator, 2026-12-16).
 */
export function isWithheldFanoutRun(runsDir: string, runId: string): boolean {
  if (!isFanoutRun(runsDir, runId)) return isOneAgentLaunch(join(runsDir, runId));
  try {
    const meta = JSON.parse(readFileSync(join(runsDir, runId, "meta.json"), "utf8")) as { config?: { episode?: unknown } } | null;
    const episode = meta?.config?.episode;
    return !(typeof episode === "string" && hasBoard(episode));
  } catch {
    return true;
  }
}

/**
 * Whether a run directory's `campaign.json` names a one-agent arm of a party
 * definition (`isOneAgentArm`), other than a board's task episode, whose
 * attempts are published: a fan-out launch, read off the file the fleet
 * writes before it spawns anything. False with no file, or one that does not
 * parse: a solo or per-member party square, or a run that is no campaign's.
 */
export function isOneAgentLaunch(dir: string): boolean {
  let file: { episode?: unknown; arm?: { agents?: unknown } | null; definition?: { party?: unknown } | null } | null;
  try {
    file = JSON.parse(readFileSync(join(dir, "campaign.json"), "utf8")) as typeof file;
  } catch {
    return false;
  }
  if (file === null || typeof file !== "object") return false;
  if (typeof file.episode === "string" && hasBoard(file.episode)) return false;
  // `isOneAgentArm`'s test, written out: `campaign-def.ts` and its schema
  // are the runner's, which a viewer-only process never loads.
  return file.definition != null && typeof file.definition === "object" && file.definition.party !== undefined && file.arm?.agents === 1;
}

/**
 * Whether a public handle withholds a run for its seeded workspace
 * (`runner/src/seed.ts`): a run whose workspace started with files it did not
 * write, whose trace would carry them in its `read_file` results, and every
 * other run of a campaign that seeds an arm, its control included, since a
 * seeded arm's results are read against them (operator, 2026-12-07: seeds and
 * their results are private for now). A directory holding the module the
 * fleet wrote beside a run (`seed.json`) is withheld whatever its row says,
 * since a launch that never ran has no stamp. Otherwise a seeded run is a
 * probe, so a run with no campaign is never one; the rest is read off the
 * run's directory, its `campaign.json` (any arm carrying `--seed` or taking
 * an assigned module) and its meta.json (`config.seed`, which a launch by
 * hand may set without its campaign's arms saying so).
 */
export function isWithheldSeededRun(runsDir: string, runId: string, campaign: string | null | undefined): boolean {
  const dir = join(runsDir, runId);
  // First, whatever the row says: a launch that never ran has no stamp yet.
  if (existsSync(join(dir, SEED_FILE))) return true;
  if (campaign === null || campaign === undefined) return false;
  const read = (name: string): unknown => {
    try {
      return JSON.parse(readFileSync(join(dir, name), "utf8")) as unknown;
    } catch {
      return null;
    }
  };
  const file = read("campaign.json") as { arm?: { args?: unknown; seed?: unknown }; definition?: { arms?: { args?: unknown; seed?: unknown }[] } } | null;
  const arms = [...(file?.definition?.arms ?? []), ...(file?.arm !== undefined ? [file.arm] : [])];
  if (arms.some((a) => (Array.isArray(a.args) && a.args.includes("--seed")) || a.seed !== undefined)) return true;
  const meta = read("meta.json") as { config?: { seed?: unknown; seedRef?: unknown } } | null;
  // A launch-failed stub names the module it could not get by its ref alone (`seedRef`).
  return (meta?.config?.seed !== undefined && meta.config.seed !== null) || (meta?.config?.seedRef !== undefined && meta.config.seedRef !== null);
}

/**
 * The bare sessions read beside a runs directory (`session-store.ts`), each
 * under its viewer id: none when no store is, and never one whose id a run
 * directory also has, since `runDir` opens the run for that id.
 */
export function bareSessionsOf(runsDir: string): BareSession[] {
  const store = sessionStoreOf(runsDir);
  if (store === null) return [];
  return listBareSessions(store).filter((s) => statSync(join(runsDir, s.id), { throwIfNoEntry: false })?.isDirectory() !== true);
}

/** A fan-out run's sessions, one per character with a record, in name order; empty for any other run. */
export function fanoutSessions(runsDir: string, runId: string): { id: string; character: string }[] {
  return fanoutCharacters(join(runsDir, runId)).map((character) => ({ id: fanoutSessionId(runId, character), character }));
}

/**
 * A v1 session record, a single-character run's or a fan-out character's,
 * read as the stack wrote it but for `session.json`'s `id`, which reads as the
 * handle's id (the run id, or `<run-id>~<Character>`): the session's id as
 * WrathBench defines it, never the token's fingerprint.
 */
class RunSessionHandle extends StoredSessionHandle {
  override async session(): Promise<SessionFile | null> {
    const s = await super.session();
    return s === null ? null : { ...s, id: this.id };
  }
}

/**
 * A run's session, opened by its id, whatever it recorded: its record when it
 * has one, else the 0.5 readers. A run with nothing reads as having recorded
 * nothing, never as an error, and so does a fan-out run, whose run id is no
 * one character's: its routes that read "the run's session" answer empty.
 */
export function runSession(runsDir: string, runId: string): SessionHandle {
  const dir = runDir(runsDir, runId);
  return dir !== null && isV1RunDir(dir) ? new RunSessionHandle(runId, sessionDirOfRun(dir)) : legacy05Session(runsDir, runId);
}

/**
 * One fan-out character's session, by its id (`<run-id>~<Character>`), or
 * null when the id is not one: a run that is not a fan-out run, a name that
 * is not letters only, or a character with no record there.
 */
export function fanoutSession(runsDir: string, id: string): SessionHandle | null {
  const named = parseFanoutSessionId(id);
  if (named === null) return null;
  const dir = runDir(runsDir, named.runId);
  if (dir === null || !isFanoutRunDir(dir)) return null;
  const sessionDir = fanoutSessionDir(dir, named.character);
  if (sessionDir === null || !existsSync(join(sessionDir, "session.json"))) return null;
  return new RunSessionHandle(id, sessionDir);
}

/**
 * The runs directory as a source: a session per run that has a v1 record and
 * one per character of a fan-out run, listed newest opened first, and every
 * run, 0.5 ones included, opened by its id. A 0.5 run is never listed,
 * because it has no `session.json` to list it by; it still opens. A fan-out
 * run's id opens nothing; its characters' ids do.
 */
export function runsSource(runsDir: string): SessionSource {
  return {
    async list(scope: SessionScope): Promise<SessionEntry[]> {
      let names: string[];
      try {
        names = readdirSync(runsDir);
      } catch {
        return [];
      }
      const out: SessionEntry[] = [];
      for (const name of names) {
        if (runDir(runsDir, name) === null) continue;
        if (isV1Run(runsDir, name)) {
          const h = runSession(runsDir, name);
          const session = await h.session();
          if (session === null || !inScope(session, scope)) continue;
          out.push({ id: name, session, live: await h.live() });
          continue;
        }
        if (!isFanoutRun(runsDir, name)) continue;
        for (const { id } of fanoutSessions(runsDir, name)) {
          const h = fanoutSession(runsDir, id);
          const session = h === null ? null : await h.session();
          if (h === null || session === null || !inScope(session, scope)) continue;
          out.push({ id, session, live: await h.live(), group: name });
        }
      }
      // A bare session in the store read beside the runs, under its viewer id; a run of that name shadows it.
      for (const { id } of bareSessionsOf(runsDir)) {
        const h = runSession(runsDir, id);
        const session = await h.session();
        if (session === null || !inScope(session, scope)) continue;
        out.push({ id, session, live: await h.live() });
      }
      return out.sort((a, b) => b.session.opened - a.session.opened);
    },
    async open(id: string, scope: SessionScope): Promise<SessionHandle | null> {
      let h: SessionHandle | null;
      if (id.includes(FANOUT_SEP)) h = fanoutSession(runsDir, id);
      else if (runDir(runsDir, id) === null || isFanoutRun(runsDir, id)) h = null;
      else h = runSession(runsDir, id);
      if (h === null) return null;
      // A 0.5 run has no `session.json` and is the operator's; a v1 run or a fan-out character is whoever its record names.
      if (scope.kind !== "operator" && !inScope(await h.session(), scope)) return null;
      return h;
    },
  };
}
