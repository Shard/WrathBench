/**
 * The attempt record (`src/attempt.ts`): any split of seats over runs read by
 * one rule, from the file or from a run's own stamp, and held to what the runs
 * recorded. Names are invented.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionWriter } from "@wrathbench/mcp/record";
import { attemptOfConfig, attemptRuns, attemptSchema, readAttempts, recordedCharacters, seatProblems, type Attempt } from "../src/attempt";
import { fanoutConfigOf, fanoutLaunchOf, partyConfigOf, type PartyDefinition } from "../src/party";
import { readRunRow } from "../src/run-reader";
import { attachSessionStore, bareSessionId } from "../src/session-store";
import { costOf } from "../../viewer/dungeons";
import type { CostedRun } from "../../viewer/run-cost";
import { writeFanoutRun } from "./fixtures/fanout";
import { LEGACY05_RUNS, materialiseLegacy05 } from "./fixtures/legacy05";
import { tempDirs } from "./fixtures/temp-dirs";
import { openTestSession, recordDrain } from "./fixtures/v1-session";

const tempDir = tempDirs();

const letter = (i: number): string => String.fromCharCode(97 + i);
const SOLO = Array.from({ length: 5 }, (_, i) => ({ seat: `solo${i + 1}`, character: `Solo${letter(i)}`, run: `raid-solo${i + 1}` }));
const SHARED = Array.from({ length: 20 }, (_, i) => ({ seat: `shared${i + 1}`, character: `Shared${letter(i)}`, run: "raid-shared" }));
/** Five agents of a character each, and one that drives twenty. */
const MIXED: Attempt = { v: 1, id: "raid", seats: [...SOLO, ...SHARED] };

/** What each run of `a` recorded when it all went as the seats say, but for `over`. */
const recordedAs = (a: Attempt, over: Record<string, string[] | null> = {}) => (run: string) =>
  run in over ? over[run]! : a.seats.filter((s) => s.run === run).map((s) => s.character);

async function playSolo(dir: string, name: string): Promise<void> {
  const s = openTestSession(dir, 1_000);
  s.writer.ingest(recordDrain({ character: { guid: "7", name, race: 1, class: 1 } }));
  await s.writer.close();
}

describe("a mixed attempt", () => {
  test("is 25 characters on six runs, and whole off the runs' own records", async () => {
    const runs = tempDir("attempt-");
    for (const s of SOLO) await playSolo(join(runs, s.run), s.character);
    await writeFanoutRun(runs, { runId: "raid-shared", characters: SHARED.map((s, i) => ({ name: s.character, guid: String(100 + i), readings: [{ ts: 1_000, level: 1, xp: 0, map: 0, x: 1, y: 2, z: 3, money: 0 }] })), closed: true });
    writeFileSync(join(runs, "attempt-raid.json"), JSON.stringify(MIXED));
    const { attempts, refused } = readAttempts(runs);
    expect(refused).toEqual([]);
    expect(attempts).toEqual([MIXED]);
    expect(new Set(attempts[0]!.seats.map((s) => s.character)).size).toBe(25);
    expect(attemptRuns(attempts[0]!)).toEqual([...SOLO.map((s) => s.run), "raid-shared"]);
    expect(seatProblems(attempts[0]!, (run) => recordedCharacters(runs, run))).toEqual([]);
  });

  test("costs what its six runs cost, the shared one once", () => {
    const costed = { actualCost: { basis: "provider", usd: 2, asIfMetered: false }, expectedCost: null } as unknown as CostedRun;
    expect(costOf(attemptRuns(MIXED).map(() => costed))).toBe(12);
  });
});

describe("an attempt that is not whole says which seat", () => {
  test("a run that is not there, and one that never played its character", () => {
    expect(seatProblems(MIXED, recordedAs(MIXED, { "raid-solo1": null, "raid-solo2": [] }))).toEqual([
      { seat: "solo1", problem: "no-run" },
      { seat: "solo2", problem: "not-played" },
    ]);
  });

  test("naming the shared run again fills no seat it did not play", () => {
    const a: Attempt = { ...MIXED, seats: MIXED.seats.map((s) => (s.seat === "solo1" ? { ...s, run: "raid-shared" } : s)) };
    expect(seatProblems(a, recordedAs(MIXED))).toEqual([{ seat: "solo1", problem: "not-played" }]);
  });

  test("a character two of its runs recorded is a conflict", () => {
    const both = [...SHARED.map((s) => s.character), "Soloa"];
    expect(seatProblems(MIXED, recordedAs(MIXED, { "raid-shared": both }))).toEqual([{ seat: "solo1", problem: "conflict" }]);
  });
});

describe("the stamps runs already carry read as the same seats", () => {
  const def: PartyDefinition = {
    size: 2,
    members: [
      { id: "tank", role: "tank", race: 1, class: 1, character: "Aldra", objective: "x" },
      { id: "healer", role: "healer", race: 1, class: 5, character: "Bryn", objective: "x" },
    ],
  };

  test("a party is a run a seat, the same attempt from either member", () => {
    const members = def.members.map((m, i) => ({ member: m.id, role: m.role, runId: `p-${m.id}`, account: `POOL0${i + 1}`, character: m.character }));
    const of = (member: string) => attemptOfConfig(`p-${member}`, { party: partyConfigOf(def, { id: "p", member, members }) });
    expect(of("tank")).toEqual({ v: 1, id: "p", seats: [{ seat: "tank", character: "Aldra", run: "p-tank" }, { seat: "healer", character: "Bryn", run: "p-healer" }] });
    expect(of("healer")).toEqual(of("tank"));
    expect(attemptSchema.safeParse(of("tank")).success).toBe(true);
  });

  test("a fan-out run is every seat on the one run, with no account in it", () => {
    const a = attemptOfConfig("f", { fanout: fanoutConfigOf(fanoutLaunchOf(def, ["POOL01", "POOL02"])) })!;
    expect(attemptRuns(a)).toEqual(["f"]);
    expect(a.seats.map((s) => s.character)).toEqual(["Aldra", "Bryn"]);
    expect(JSON.stringify(a)).not.toContain("POOL");
  });

  test("a run with neither, or a grant that names nobody, says no seats", () => {
    expect(attemptOfConfig("r", {})).toBeNull();
    expect(attemptOfConfig("r", { fanout: { characters: 2, accounts: ["A1", "A2"] } })).toBeNull();
  });
});

describe("what a run recorded", () => {
  test("a launch that never reached the world recorded nobody, whatever its config names", () => {
    const runs = tempDir("attempt-");
    mkdirSync(join(runs, "stub"));
    writeFileSync(join(runs, "stub", "meta.json"), JSON.stringify({ runId: "stub", config: { character: "Aldra" } }));
    expect(recordedCharacters(runs, "stub")).toEqual([]);
    expect(recordedCharacters(runs, "absent")).toBeNull();
    expect(recordedCharacters(runs, "../stub")).toBeNull();
  });

  test("a 0.5 run and a standalone session each say their character", async () => {
    const runs = tempDir("attempt-");
    const store = tempDir("attempt-store-");
    materialiseLegacy05(runs);
    expect(recordedCharacters(runs, LEGACY05_RUNS[0])).toEqual([String(readRunRow(join(runs, LEGACY05_RUNS[0]), LEGACY05_RUNS[0])!["character"])]);
    const name = "a1b2c3d4e5f60718";
    const writer = new SessionWriter({ dir: join(store, name), id: name, stack: { version: "0.0.0-test" }, now: () => 1_000, log: () => {} });
    writer.open();
    writer.ingest(recordDrain({ character: { guid: "9", name: "Corin", race: 1, class: 1 } }));
    await writer.close();
    attachSessionStore(runs, store);
    expect(recordedCharacters(runs, bareSessionId(name))).toEqual(["Corin"]);
  });
});

test("a file that does not hold is refused with why, and the rest still read", () => {
  const runs = tempDir("attempt-");
  const [one, two] = [SOLO[0]!, SOLO[1]!];
  const put = (name: string, body: unknown) => writeFileSync(join(runs, `attempt-${name}.json`), typeof body === "string" ? body : JSON.stringify(body));
  put("ok", { v: 1, id: "ok", seats: [one, two] });
  put("character", { v: 1, id: "character", seats: [one, { ...two, character: one.character.toUpperCase() }] });
  put("name", { v: 1, id: "other", seats: [one] });
  put("run", { v: 1, id: "run", seats: [{ ...one, run: "../elsewhere" }] });
  put("seat", { v: 1, id: "seat", seats: [one, { ...two, seat: one.seat }] });
  put("text", "{");
  put("version", { v: 2, id: "version", seats: [one] });
  const { attempts, refused } = readAttempts(runs);
  expect(attempts.map((a) => a.id)).toEqual(["ok"]);
  expect(refused.map((r) => r.file)).toEqual(["character", "name", "run", "seat", "text", "version"].map((n) => `attempt-${n}.json`));
  expect(refused[0]!.reason).toContain("SOLOA is in two seats");
  expect(refused[1]!.reason).toBe("it holds attempt other");
  expect(refused[3]!.reason).toContain("seat solo1 is listed twice");
  expect(readAttempts(join(runs, "absent"))).toEqual({ attempts: [], refused: [] });
});
