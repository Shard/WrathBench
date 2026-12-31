/**
 * `GET /api/attempt/<id>` (`viewer/api-attempt.ts`): a fan-out run and a mixed
 * attempt as their seats, each off its own character's record, with what keeps
 * a seat from being filled; and nothing of it from a public handle. Every value
 * is invented.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createApi } from "../api";
import type { AttemptResponse } from "../api-types";
import { CLIENT_CACHE_NAME } from "../party-marks";
import { SessionWriter, type EventRow } from "@wrathbench/mcp/record";
import { recordDrain, traceOfReading } from "../../runner/test/fixtures/v1-session";
import { tempDirs } from "../../runner/test/fixtures/temp-dirs";

const tempDir = tempDirs();
const T0 = 1_792_500_000_000;
/** Onyxia, by the registry. */
const BOSS = 10184;

async function record(dir: string, name: string, guid: string, events: EventRow[], chat: [string, string][] = []): Promise<void> {
  const clock = { now: T0 + 60_000 };
  const writer = new SessionWriter({ dir, id: `aaaaaaaaaaaaaa${guid}`, stack: { version: "0.0.0-test" }, now: () => clock.now, log: () => {} });
  writer.open();
  const t = traceOfReading({ ts: T0 + 1_000, level: 80, xp: 0, map: 249, x: 1, y: 2, z: 3, money: 5 });
  writer.ingest(recordDrain({ trace: [...t.trace, { ts: T0 + 2_000, kind: "state", data: { chat } } as never], dict: t.dict, events, character: { guid, name, race: 1, class: 1 } }));
  await writer.close();
}

function meta(runs: string, runId: string, config: Record<string, unknown>): string {
  const dir = join(runs, runId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ runId, harnessVersion: "harness-1.0-1", startedAt: T0, endedAt: T0 + 60_000, termination: { reason: "kill-target", detail: "done" }, config: { runId, model: "test/model", driver: "openai", ...config } }));
  writeFileSync(join(dir, "trajectory.jsonl"), `${JSON.stringify({ ts: T0, t: "meta", runId })}\n`);
  return dir;
}

const kill = (self: boolean): EventRow => ({ ts: T0 + 5_000, kind: "kill", victimGuid: "900", entry: BOSS, rank: 3, self, member: true });

async function fixture(): Promise<string> {
  const runs = join(tempDir("viewer-attempt-"), "runs");
  const staged = ["Tanka", "Healb"].map((character, i) => ({ character, account: `SECRETACCT${i}` }));
  const raid = meta(runs, "raid", { fanout: { characters: 2, accounts: staged.map((s) => s.account), staged }, episode: "probing", campaign: "c" });
  writeFileSync(join(raid, "campaign.json"), JSON.stringify({ definition: { party: { members: [{ character: "Tanka", role: "tank" }, { character: "Healb", role: "healer" }] } } }));
  writeFileSync(join(raid, CLIENT_CACHE_NAME), JSON.stringify({ frames: [{ opcode: "SMSG_CREATURE_QUERY_RESPONSE", data: { entry: BOSS, found: true, name: "Fixture Boss" } }] }));
  await record(join(raid, "sessions", "Tanka"), "Tanka", "11", [kill(true), { ts: T0 + 6_000, kind: "death" }], [["raid", "On me."], ["say", "not the raid's"]]);
  await record(join(raid, "sessions", "Healb"), "Healb", "12", [{ ts: T0 + 500, kind: "level", to: 80 }, { ts: T0 + 4_000, kind: "instance", event: "entered", map: 249, instanceType: 2, from: { map: 1, instanceType: 0 } }, kill(false)]);
  await record(join(meta(runs, "solo", {}), "session"), "Soloc", "13", [kill(false)]);
  const seat = (name: string, character: string, run: string) => ({ seat: name, character, run });
  writeFileSync(join(runs, "attempt-mix.json"), JSON.stringify({ v: 1, id: "mix", seats: [seat("mt", "Tanka", "raid"), seat("ot", "Soloc", "solo"), seat("h1", "Nobody", "raid"), seat("h2", "Lost", "gone")] }));
  return runs;
}

const ask = async (runs: string, id: string, publicMode = false): Promise<{ text: string; body: AttemptResponse | null }> => {
  const h = createApi({ runsDir: runs, tilesDir: join(runs, "no-tiles"), publicMode, moduleUrl: "http://127.0.0.1:1" });
  const res = await h(new Request(`http://127.0.0.1/api/attempt/${id}`));
  expect(res.status).toBe(200);
  const text = await res.text();
  return { text, body: JSON.parse(text) as AttemptResponse | null };
};

describe("an attempt's seats", () => {
  test("a fan-out run is its staged characters in order, each with its role and its own record", async () => {
    const { text, body } = await ask(await fixture(), "raid");
    expect(text).not.toContain("SECRETACCT");
    expect(body!.bosses).toEqual([BOSS]);
    const [tank, healer] = body!.seats;
    expect(body!.seats).toHaveLength(2);
    expect(tank).toMatchObject({ member: "Tanka", role: "tank", runId: "raid", character: "Tanka", trackId: "raid~Tanka", level: 80, terminationDetail: "done" });
    expect(tank!.problem).toBeUndefined();
    // Named by the run's own client cache, and without the viewer's rank.
    expect(tank!.record.kills).toEqual([{ ts: T0 + 5_000, victimGuid: "900", entry: BOSS, name: "Fixture Boss", self: true }]);
    expect(tank!.record.deaths).toEqual([T0 + 6_000]);
    expect(tank!.record.chat).toEqual([{ ts: T0 + 2_000, text: "On me." }]);
    expect(tank!.record.where).toMatchObject({ map: 249 });
    expect(healer).toMatchObject({ role: "healer", levels: [], record: { deaths: [], instances: [{ ts: T0 + 4_000, event: "entered", map: 249, from: 1 }] } });
  });

  test("a mixed attempt reads each seat from the run it names, and says which is not filled", async () => {
    const { body } = await ask(await fixture(), "mix");
    expect(body!.seats.map((s) => [s.member, s.trackId, s.problem ?? null, s.record.kills.length])).toEqual([
      ["mt", "raid~Tanka", null, 1],
      ["ot", "solo", null, 1],
      ["h1", "raid~Nobody", "not-played", 0],
      ["h2", "gone~Lost", "no-run", 0],
    ]);
  });

  test("an id that is neither is null, and a public handle has none", async () => {
    const runs = await fixture();
    for (const id of ["solo", "nobody", "..%2Fraid"]) expect((await ask(runs, id)).body).toBeNull();
    for (const id of ["raid", "mix"]) expect((await ask(runs, id, true)).body).toBeNull();
  });
});
