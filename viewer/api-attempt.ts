/**
 * An attempt as its seats, `GET /api/attempt/<id>` (`AttemptResponse`): what
 * the party page and the map read for a group whose runs are not one a
 * character. A fan-out run by its run id, or an attempt a record names
 * (`runner/src/attempt.ts`), so a raid of one agent, a party and any mix of the
 * two are one page. A party of a run a member needs none of this: the page
 * reads its members' own runs, as the public site can.
 *
 * Private: a character's kills, chat and place are more than the site
 * publishes of a fan-out run, so a public handle answers null before anything
 * is read (`api.ts`).
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { traceChat, type SessionHandle } from "@wrathbench/inspector";
import { attemptOfConfig, attemptRuns, readAttempts, recordedCharacters, seatProblems, type Attempt } from "../runner/src/attempt";
import type { RunConfig } from "../runner/src/config";
import { BOSS_ENTRIES } from "../runner/src/dungeons";
import { runDir } from "../runner/src/run-list";
import { fanoutReadings, fanoutSessionId, latestReading, milestoneOfEvent } from "../runner/src/run-reader";
import type { ApiContext } from "./api-context";
import type { AttemptResponse, AttemptSeatView, PartyKillMark, SeatRecordView } from "./api-types";
import { json } from "./http";
import { creatureNamesOf } from "./party-marks";
import { groupMarkOf, instanceMarkOf, killMarkOf } from "./run-marks";
import { fanoutSession, fanoutSessions, isFanoutRun, runSession } from "./runs-source";
import { isBossKill } from "./timeline-marks";

function readJson(path: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The attempt `id` names, a record's first; a fan-out run nobody was staged for has the characters it recorded. */
function attemptNamed(runsDir: string, id: string): Attempt | null {
  const recorded = readAttempts(runsDir).attempts.find((a) => a.id === id);
  if (recorded !== undefined) return recorded;
  const dir = runDir(runsDir, id);
  if (dir === null || !isFanoutRun(runsDir, id)) return null;
  const config = (readJson(join(dir, "meta.json"))?.["config"] ?? {}) as Pick<RunConfig, "party" | "fanout">;
  return attemptOfConfig(id, config) ?? { v: 1, id, seats: fanoutSessions(runsDir, id).map((s) => ({ seat: s.character, character: s.character, run: id })) };
}

/** Each character's role, off the definition its run was launched on (`campaign.json`, a probe's and a task episode's alike). */
function rolesOf(dir: string): Map<string, string> {
  const def = readJson(join(dir, "campaign.json"))?.["definition"] as { party?: { members?: { character?: unknown; role?: unknown }[] } } | undefined;
  return new Map((def?.party?.members ?? []).flatMap((m) => (typeof m.character === "string" && typeof m.role === "string" ? [[m.character, m.role] as const] : [])));
}

const KINDS = ["level", "death", "group", "instance", "kill"] as const;

type Marks = Omit<SeatRecordView, "where"> & { levels: { ts: number; to: number }[] };

/** A session's marks off its events and its party and raid lines; kills are not yet named. */
async function marksOf(h: SessionHandle): Promise<Marks> {
  const out: Marks = { instances: [], kills: [], chat: [], groups: [], deaths: [], levels: [] };
  for (const rows of await h.read("events", await h.segments("events"), { kinds: KINDS })) {
    for (const row of rows) {
      if (row.kind === "death") out.deaths.push(row.ts);
      // The first level a session reads is where the character stood, not one it gained.
      else if (row.kind === "level" && row.from !== undefined && row.to > row.from) out.levels.push({ ts: row.ts, to: row.to });
      const rec = milestoneOfEvent(row, null);
      if (rec === null) continue;
      const [instance, kill, group] = [instanceMarkOf(rec), killMarkOf(rec), groupMarkOf(rec)];
      if (instance !== null) out.instances.push(instance);
      if (kill !== null) out.kills.push(kill);
      if (group !== null) out.groups.push(group);
    }
  }
  out.chat = [...(await traceChat(h, "party")), ...(await traceChat(h, "raid"))].sort((a, b) => a.ts - b.ts);
  return out;
}

/** Ended sessions' marks, which no longer change: at most this many, the oldest dropped. */
const KEPT_MAX = 256;
const kept = new Map<string, Marks>();

async function marksRead(key: string, h: SessionHandle, settled: boolean): Promise<Marks> {
  const held = settled ? kept.get(key) : undefined;
  if (held !== undefined) return held;
  try {
    const marks = await marksOf(h);
    if (settled) {
      kept.set(key, marks);
      if (kept.size > KEPT_MAX) kept.delete(kept.keys().next().value!);
    }
    return marks;
  } catch {
    // A segment mid-rotation: this answer is without it, and the next asks again.
    return { instances: [], kills: [], chat: [], groups: [], deaths: [], levels: [] };
  }
}

export function createAttemptApi(ctx: ApiContext) {
  const { runsDir } = ctx;

  /** What a seat's run gives every seat it drives. */
  async function runOf(runId: string) {
    const dir = runDir(runsDir, runId);
    if (dir === null) return null;
    const row = await ctx.runRowOne(runId, Date.now(), false);
    const tail = ctx.tails.tailFor(runId, dir);
    await ctx.tails.scan(runId, tail);
    const sessions = isFanoutRun(runsDir, runId) ? fanoutSessions(runsDir, runId) : null;
    // By character on a run that drives several, by nothing on one that does not.
    const readings = new Map<string | null, { level: number | null; xp: number | null } | null>(sessions === null ? [[null, latestReading(dir, runId)]] : fanoutReadings(dir).map((r) => [r.character, r]));
    return { dir, row, tail, roles: rolesOf(dir), sessions, readings };
  }

  return async function attemptResponse(id: string): Promise<Response> {
    const attempt = attemptNamed(runsDir, id);
    if (attempt === null) return json(null);
    const runs = new Map(await Promise.all(attemptRuns(attempt).map(async (r) => [r, await runOf(r)] as const)));
    const problems = new Map(seatProblems(attempt, (run) => recordedCharacters(runsDir, run)).map((p) => [p.seat, p.problem]));
    const bosses = new Set<number>();

    const seats = await Promise.all(
      attempt.seats.map(async ({ seat, character, run: runId }): Promise<AttemptSeatView> => {
        const run = runs.get(runId) ?? null;
        const own = run?.sessions?.find((s) => s.character.toLowerCase() === character.toLowerCase());
        const trackId = run !== null && run.sessions === null ? runId : (own?.id ?? fanoutSessionId(runId, character));
        const problem = problems.get(seat);
        const h = run === null || problem === "not-played" ? null : run.sessions === null ? runSession(runsDir, runId) : fanoutSession(runsDir, trackId);
        const reading = h === null ? null : (run!.readings.get(own?.character ?? null) ?? null);
        const live = h === null ? null : await h.live().catch(() => null);
        const { levels, ...marks } = h === null ? { instances: [], kills: [], chat: [], groups: [], deaths: [], levels: [] } : await marksRead(`${runsDir}\0${trackId}`, h, run!.row.terminationReason !== null);
        for (const k of marks.kills) if (k.entry !== null && isBossKill(k, BOSS_ENTRIES)) bosses.add(k.entry);
        const names = run === null ? new Map<number, string>() : creatureNamesOf(run.dir, new Set(marks.kills.flatMap((k) => (k.entry === null ? [] : [k.entry]))));
        const kills = marks.kills.map(({ rank: _rank, ...k }): PartyKillMark => ({ ...k, name: k.entry === null ? null : (names.get(k.entry) ?? null) }));
        return {
          member: seat,
          role: run?.roles.get(character) ?? "",
          runId,
          character,
          trackId,
          ...(problem === undefined ? {} : { problem }),
          level: reading?.level ?? null,
          xp: reading?.xp ?? null,
          levels,
          terminationDetail: run?.row.terminationDetail ?? null,
          record: {
            ...marks,
            kills,
            where:
              live === null || live.map === null
                ? null
                : {
                    ts: live.observed ?? live.ts,
                    map: live.map,
                    zone: live.zone,
                    zoneName: live.zone === null ? null : run!.tail.zoneName(live.zone),
                    area: live.area,
                    areaName: live.area === null ? null : run!.tail.areaName(live.area),
                  },
          },
        };
      }),
    );
    const body: AttemptResponse = { id: attempt.id, seats, bosses: [...bosses].sort((a, b) => a - b) };
    return ctx.pub(body, neverProjected);
  };
}

/** A public handle is answered before this module loads (`api.ts`), so its projection is reached by a mistake alone. */
function neverProjected(): never {
  throw new Error("/api/attempt is private: a public handle must not serve it");
}
