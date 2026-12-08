/**
 * The data volume's free-space floor, through the supervisor's own tick
 * (`planTick`): under it no fresh launch or resume starts, each held with the
 * reason in the HELD style `fleet status` prints, a running scored job drains
 * to its episode boundary (its live episode finishes) while a running freeplay
 * job is left alone (a drain would pause it), and a volume whose free space
 * could not be read holds nothing. And the reaped roster's exit line:
 * "(drained)" only when its last episode settled; one that ended with no
 * verdict, recorded or not, is said as what it was.
 */
import { describe, expect, test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { parseFleet, type FleetConfig } from "./run-fleet-config";
import { DATA_FREE_FLOOR_BYTES, diskHoldOf, planTick } from "./run-fleet-plan";
import { formatDiskBanner, formatHeld } from "./run-fleet-status";
import { freeSpaceReader, lastEpisodeOf, rosterExitNote, unrecordedEpisodeOf } from "./run-fleet-state";
import { snapshotOf } from "./fixtures/tick";
import { tempDirs } from "./temp-dirs";

const tempDir = tempDirs();
const NOW = Date.UTC(2026, 10, 18, 12);
const STAMP = "20261118";
const GIB = 1024 ** 3;
const ROSTER = { glm: { tier: "t1", model: "z-ai/glm-5.2:free", idle: "none" } };
const CREDENTIALS = { "or-free": { provider: "openrouter", secretEnv: "OPENROUTER_KEY", slots: 4, billing: "free", enabled: true } };

function fleet(): FleetConfig {
  return parseFleet({ _notes: ["n"], accounts: { pool: ["RUNNER4"] }, credentials: CREDENTIALS, roster: ROSTER, queue: [] }, { env: {} });
}

describe("the data volume's free-space floor", () => {
  test("under it, the pick that would launch is held with the reason, and the tick says so once per GiB", () => {
    const snap = snapshotOf(fleet(), { now: NOW, stamp: STAMP });
    const open = planTick(snap);
    expect(open.spawns.find((s) => s.name === "glm-e90")?.enabled).toBe(true);
    expect(open.diskHold).toBeUndefined();

    const plan = planTick({ ...snap, dataFreeBytes: 3.2 * GIB });
    expect(plan.spawns.find((s) => s.name === "glm-e90")?.enabled).toBe(false);
    const hold = plan.holds.find((h) => h.name === "glm-e90");
    expect(hold?.by).toBe("disk");
    expect(hold?.why).toBe("the data volume has 3.2 GiB free, under the 5.0 GiB floor");
    expect(plan.diskHold).toBe(hold!.why);
    expect(formatHeld(plan.holds)).toContain(`  glm-e90: HELD — e90 wanted, the data volume has 3.2 GiB free, under the 5.0 GiB floor`);
    const said = plan.steps.filter((s) => s.kind === "say" && s.key?.startsWith("disk-hold:"));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatchObject({ key: "disk-hold:3", record: { job: "fleet", event: "disk-hold" } });
  });

  test("a running scored job drains to its episode boundary, as the credential gate drains one: its live episode finishes, its next does not start", () => {
    const snap = snapshotOf(fleet(), { now: NOW, stamp: STAMP, running: [{ name: "glm-e90", account: "RUNNER4", refs: ["glm"] }] });
    const open = planTick(snap);
    expect(open.drainReasons.size).toBe(0);
    expect(open.spawns.find((s) => s.name === "glm-e90")?.enabled).toBe(true);
    const plan = planTick({ ...snap, dataFreeBytes: GIB });
    expect(plan.spawns.find((s) => s.name === "glm-e90")?.enabled).toBe(false);
    expect(plan.drainReasons.get("glm-e90")).toBe("the data volume has 1.0 GiB free, under the 5.0 GiB floor");
    expect(plan.holds.filter((h) => h.by === "disk")).toEqual([]);
  });

  test("a running freeplay job is left alone: a drain would pause its live run", () => {
    const cfg = parseFleet({ _notes: ["n"], accounts: { pool: ["RUNNER4"] }, credentials: CREDENTIALS, roster: { glm: { ...ROSTER.glm, idle: "unlimited" } }, queue: [] }, { env: {} });
    const name = "glm-freeplay";
    const snap = snapshotOf(cfg, { now: NOW, stamp: STAMP, running: [{ name, account: "RUNNER4", refs: ["glm"], episode: "freeplay" }] });
    const before = planTick(snap).spawns.find((s) => s.name === name);
    expect(before?.entries.some((e) => e.episode === "freeplay")).toBe(true);
    expect(before?.enabled).toBe(true);
    const plan = planTick({ ...snap, dataFreeBytes: GIB });
    expect(plan.spawns.find((s) => s.name === name)?.enabled).toBe(true);
    expect(plan.drainReasons.has(name)).toBe(false);
  });

  test("at or over the floor, or unread, it holds nothing", () => {
    expect(diskHoldOf(undefined)).toBeUndefined();
    expect(diskHoldOf(DATA_FREE_FLOOR_BYTES)).toBeUndefined();
    expect(diskHoldOf(DATA_FREE_FLOOR_BYTES - 1)).toContain("under the 5.0 GiB floor");
    const snap = snapshotOf(fleet(), { now: NOW, stamp: STAMP });
    expect(planTick({ ...snap, dataFreeBytes: 40 * GIB }).spawns.find((s) => s.name === "glm-e90")?.enabled).toBe(true);
  });

  test("a reading that fails holds nothing and is said once per stretch of failures, not every tick", () => {
    const readings: (number | undefined)[] = [undefined, undefined, undefined, 9 * GIB, undefined, undefined];
    const said: string[] = [];
    const read = freeSpaceReader(() => readings.shift(), (l) => said.push(l));
    const got = [read(), read(), read(), read(), read(), read()];
    expect(got).toEqual([undefined, undefined, undefined, 9 * GIB, undefined, undefined]);
    expect(said).toHaveLength(2);
    expect(said[0]).toContain("could not be read");
  });

  test("the status banner leads with it, and is absent otherwise", () => {
    expect(formatDiskBanner(undefined)).toEqual([]);
    expect(formatDiskBanner(10 * GIB)).toEqual([]);
    const [line] = formatDiskBanner(2 * GIB);
    expect(line).toStartWith("!! launches HELD: the data volume has 2.0 GiB free, under the 5.0 GiB floor");
    expect(line).toContain("live runs go on");
  });
});

describe("the reaped roster's exit line", () => {
  const jsonl = (records: object[]): string => {
    const path = join(tempDir("wb-roster-exit-"), "fleet-job.jsonl");
    writeFileSync(path, "");
    for (const r of records) appendFileSync(path, `${JSON.stringify(r)}\n`);
    return path;
  };
  const SPAWNED = NOW - 3_600_000;

  test("a drained roster whose last episode had no verdict says what it was, never '(drained)'", () => {
    const path = jsonl([
      { ts: NOW - 60_000, runId: "r1", model: "m", outcome: "unknown", detail: "exit 1, run row has neither termination nor pause" },
      // What follows an unknown outcome: the session freed, not an episode.
      { ts: NOW - 59_000, runId: "r1", model: "m", outcome: "session-freed", detail: "unknown outcome; freed" },
    ]);
    const last = lastEpisodeOf(path, SPAWNED);
    expect(last).toEqual({ runId: "r1", outcome: "unknown", detail: "exit 1, run row has neither termination nor pause" });
    const note = rosterExitNote(true, last);
    expect(note).not.toContain("(drained)");
    expect(note).toBe(" (last episode r1: unknown — exit 1, run row has neither termination nor pause; the job was draining)");
    expect(rosterExitNote(false, { runId: "r2", outcome: "launch-failed" })).toBe(" (last episode r2: launch-failed)");
  });

  test("a drained roster whose last episode settled is '(drained)', as before; an undrained one says nothing", () => {
    const path = jsonl([{ ts: NOW - 60_000, runId: "r1", model: "m", outcome: "done", detail: "episode-limit; turns 12" }]);
    expect(rosterExitNote(true, lastEpisodeOf(path, SPAWNED))).toBe(" (drained)");
    expect(rosterExitNote(false, lastEpisodeOf(path, SPAWNED))).toBe("");
    expect(rosterExitNote(true, undefined)).toBe(" (drained)");
  });

  test("an episode the roster could not record (its jsonl append failed with the run's) is read off the run its log last launched", () => {
    const log = join(tempDir("wb-roster-exit-"), "fleet-job.log");
    writeFileSync(log, "---- spawned 2026-11-18T11:00:00.000Z pid 7 bun infra/run-roster.ts\n[11:00:01] launch z-ai/glm-5.2:free as r1\n");
    const unsettled = { terminationReason: null, pause: null, live: false };
    const last = unrecordedEpisodeOf(log, (id) => (id === "r1" ? unsettled : null));
    expect(last).toMatchObject({ runId: "r1", outcome: "unknown" });
    expect(rosterExitNote(true, last)).toStartWith(" (last episode r1: unknown — no episode record from the roster");
    // A run with its verdict, a pause, or a live owner settled, or is not over: no note of it.
    for (const f of [{ ...unsettled, terminationReason: "episode-limit" }, { ...unsettled, live: true }]) expect(unrecordedEpisodeOf(log, () => f)).toBeUndefined();
    expect(unrecordedEpisodeOf(log, () => null)).toBeUndefined();
    expect(unrecordedEpisodeOf(join(tempDir("wb-roster-exit-"), "absent.log"), () => unsettled)).toBeUndefined();
  });

  test("a record from before this roster's spawn is not its episode, and an unreadable log is none", () => {
    const path = jsonl([{ ts: SPAWNED - 1, runId: "r0", model: "m", outcome: "unknown", detail: "exit 1" }]);
    expect(lastEpisodeOf(path, SPAWNED)).toBeUndefined();
    expect(lastEpisodeOf(join(tempDir("wb-roster-exit-"), "absent.jsonl"), SPAWNED)).toBeUndefined();
  });
});
