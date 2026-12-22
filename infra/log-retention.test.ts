/**
 * The server log retention pass (chart/wrathbench/files/log-retention.pl),
 * run against a fixture directory with a fake module behind it, and the chart
 * that schedules it. What is pinned is the rule set the pass is allowed to
 * act on: a day file dated before today (UTC) and quiet for the window is
 * deleted whatever the server's start, with the date read from the end of the
 * name because a token may carry dots; today's day file and a legacy undated
 * file are deleted only when quiet for the window and older than the server
 * process, emptied in place and never unlinked when younger; a file the
 * server holds open is never touched; with no server start known only past
 * days are deleted; a disabled window changes nothing; a world's server log,
 * saved at its teardown, goes by age alone; and no output ever carries a file
 * name, because the names are session tokens.
 *
 * And the byte budget: over it, files proven closed go oldest first until it
 * is under — a past day's, an ended world's (placed through the world's record
 * and its runs' session records, the fan-out ones included, and only when the
 * session names that world and was last written by its end), and, with no
 * worlds per eval, one last written before the server started — while a live
 * or parked world's, an unplaced one's under worlds, a held one and one
 * written after its world's end are never touched; and the server-start rule
 * never deletes a live world's file. No fingerprint or world id is printed.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "./temp-dirs";

const tempDir = tempDirs();
const SCRIPT = join(import.meta.dir, "chart", "wrathbench", "files", "log-retention.pl");
const CHART = join(import.meta.dir, "chart", "wrathbench");
const perl = Bun.which("perl");
const helm = Bun.which("helm");

const DAY = 86_400;
const SECRET = "port-secret-for-the-test-0123456789abcdef";
/** Session tokens as the module names them: 32 hex characters. */
const token = () => Array.from({ length: 32 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
/** The module's day-file date: YYYY-MM-DD in UTC, for a unix time. */
const utcDate = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

/** The fake module: GET /health with the port secret answers startedAtMs; anything else 401. */
let server: ReturnType<typeof Bun.serve> | undefined;
let startedAtMs = 0;
let hits = 0;
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      hits++;
      if (req.headers.get("authorization") !== `Bearer ${SECRET}`) return new Response('{"ok":false,"error":"unauthorized"}', { status: 401 });
      return Response.json({ ok: true, module: "mod-wrathbench", sessions: 1, startedAtMs, build: "test" });
    },
  });
});
afterAll(() => server?.stop(true));

interface Fixture {
  dir: string;
  /** name → path, by role. */
  files: Record<string, string>;
}

/**
 * now - 4 d: the server started. Seven files, one per rule — four legacy
 * undated ones, as the module named them before day files, and three day
 * files — plus a directory and a symlink the pass must step over.
 */
function fixture(now: number): Fixture {
  const dir = tempDir("wb-log-retention-");
  startedAtMs = (now - 4 * DAY) * 1000;
  const mk = (name: string, ageDays: number, bytes: number): string => {
    const path = join(dir, name);
    writeFileSync(path, "x".repeat(bytes));
    utimesSync(path, now - ageDays * DAY, now - ageDays * DAY);
    return path;
  };
  const files = {
    fresh: mk(`${token()}.jsonl`, 0.5, 100), // within the window
    closedBeforeStart: mk(`${token()}.jsonl`, 5, 1000), // quiet, older than the process: deleted
    quietSinceStart: mk(`${token()}.jsonl`, 3.5, 500), // quiet, younger than the process: truncated
    emptySinceStart: mk(`${token()}.jsonl`, 3.5, 0), // already empty: waits for a restart
    // A past day's file, quiet for the window though younger than the process: deleted, the writer never reopens a past date.
    pastDay: mk(`${token()}.${utcDate(now - 2 * DAY)}.jsonl`, 3.5, 700),
    // The same, for a token that carries dots and a date-shaped part of its own: only the end of the name is the date.
    pastDayDottedToken: mk(`2099-12-31.${token()}.${utcDate(now - 2 * DAY)}.jsonl`, 3.5, 300),
    todayDated: mk(`${token()}.${utcDate(now)}.jsonl`, 0.5, 200), // today's day file: within the window
  };
  mkdirSync(join(dir, "a-directory"));
  symlinkSync(files.closedBeforeStart, join(dir, `${token()}.jsonl`));
  return { dir, files };
}

/** Async on purpose: a sync spawn would block this process, and with it the fake module the pass asks. */
async function run(dir: string, env: Record<string, string>): Promise<{ code: number; out: string; err: string }> {
  const r = Bun.spawn([perl!, SCRIPT], {
    env: {
      PATH: process.env["PATH"] ?? "",
      WRATHBENCH_AUDIT_DIR: dir,
      WRATHBENCH_LOG_RETENTION_DAYS: "3",
      WRATHBENCH_MODULE_HOST: `127.0.0.1:${server!.port}`,
      WRATHBENCH_MODULE_SECRET: SECRET,
      // Never the server beside the test: the holder is named per test.
      WRATHBENCH_RETENTION_HOLDER_PID: "0",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(r.stdout).text(), new Response(r.stderr).text(), r.exited]);
  return { code, out, err };
}

const line = (out: string, label: string): string => out.split("\n").find((l) => l.trim().startsWith(`${label}:`)) ?? "";
const count = (out: string, label: string): number => Number(/(\d+) files/.exec(line(out, label))?.[1] ?? NaN);
const size = (path: string) => statSync(path).size;

/** No fixture name, in any form, reaches stdout or stderr. */
function expectNoNames(f: Fixture, r: { out: string; err: string }): void {
  for (const path of Object.values(f.files)) {
    const name = path.slice(path.lastIndexOf("/") + 1);
    expect(r.out + r.err).not.toContain(name.slice(0, 32));
  }
  expect(r.out + r.err).not.toContain(f.dir);
}

describe.skipIf(perl === null)("the retention pass", () => {
  test("deletes past days and what is quiet and older than the server, empties what is quiet but younger, keeps the rest", async () => {
    const now = Math.floor(Date.now() / 1000);
    const f = fixture(now);
    const r = await run(f.dir, {});
    expect(r.code, r.err).toBe(0);
    expect(existsSync(f.files.closedBeforeStart!)).toBe(false);
    expect(existsSync(f.files.pastDay!)).toBe(false);
    expect(existsSync(f.files.pastDayDottedToken!)).toBe(false);
    expect(existsSync(f.files.quietSinceStart!)).toBe(true);
    expect(size(f.files.quietSinceStart!)).toBe(0);
    expect(size(f.files.fresh!)).toBe(100);
    expect(size(f.files.todayDated!)).toBe(200);
    expect(existsSync(f.files.emptySinceStart!)).toBe(true);
    expect(existsSync(join(f.dir, "a-directory"))).toBe(true);
    expect(count(r.out, "deleted")).toBe(3);
    expect(line(r.out, "deleted")).toContain("2 past day file(s)");
    expect(line(r.out, "deleted")).toContain("0.00 GB");
    expect(count(r.out, "truncated")).toBe(1);
    expect(count(r.out, "kept")).toBe(2);
    expect(count(r.out, "empty")).toBe(1);
    expect(r.out).toContain("1 live session(s)");
    expect(r.out).not.toContain("dry run");
    expectNoNames(f, r);
  });

  test("a dry run reports the same counts and changes nothing", async () => {
    const now = Math.floor(Date.now() / 1000);
    const f = fixture(now);
    const r = await run(f.dir, { DRY_RUN: "1" });
    expect(r.code, r.err).toBe(0);
    expect(count(r.out, "deleted")).toBe(3);
    expect(count(r.out, "truncated")).toBe(1);
    expect(r.out).toContain("dry run: nothing was changed");
    expect(size(f.files.closedBeforeStart!)).toBe(1000);
    expect(size(f.files.pastDay!)).toBe(700);
    expect(size(f.files.quietSinceStart!)).toBe(500);
    expectNoNames(f, r);
  });

  test("a file the named process holds open is never touched, whatever its age or date", async () => {
    const now = Math.floor(Date.now() / 1000);
    const f = fixture(now);
    const fds = [openSync(f.files.closedBeforeStart!, "a"), openSync(f.files.pastDay!, "a")];
    try {
      const r = await run(f.dir, { WRATHBENCH_RETENTION_HOLDER_PID: String(process.pid) });
      expect(r.code, r.err).toBe(0);
      expect(existsSync(f.files.closedBeforeStart!)).toBe(true);
      expect(size(f.files.closedBeforeStart!)).toBe(1000);
      expect(size(f.files.pastDay!)).toBe(700);
      expect(count(r.out, "held")).toBe(2);
      expect(count(r.out, "deleted")).toBe(1);
      expect(existsSync(f.files.pastDayDottedToken!)).toBe(false);
      expect(count(r.out, "truncated")).toBe(1);
      expectNoNames(f, r);
    } finally {
      for (const fd of fds) closeSync(fd);
    }
  });

  test("with the server start unknown only past days are deleted; the rest is emptied", async () => {
    const now = Math.floor(Date.now() / 1000);
    const cases: Record<string, string>[] = [{ WRATHBENCH_MODULE_HOST: "127.0.0.1:1" }, { WRATHBENCH_MODULE_SECRET: "wrong" }, { WRATHBENCH_MODULE_SECRET: "" }];
    for (const env of cases) {
      const f = fixture(now);
      const r = await run(f.dir, env);
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("server start unknown");
      expect(count(r.out, "deleted")).toBe(2);
      expect(line(r.out, "deleted")).toContain("2 past day file(s)");
      expect(existsSync(f.files.pastDay!)).toBe(false);
      expect(count(r.out, "truncated")).toBe(2);
      expect(existsSync(f.files.closedBeforeStart!)).toBe(true);
      expect(size(f.files.closedBeforeStart!)).toBe(0);
      expect(size(f.files.fresh!)).toBe(100);
      expect(size(f.files.todayDated!)).toBe(200);
      expectNoNames(f, r);
    }
    expect(line((await run(fixture(now).dir, { WRATHBENCH_MODULE_SECRET: "wrong" })).out, "log retention")).toContain("401");
  });

  test("a window of 0 or nothing disables the pass and touches no file", async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const days of ["0", "", "three"]) {
      const f = fixture(now);
      const before = hits;
      const r = await run(f.dir, { WRATHBENCH_LOG_RETENTION_DAYS: days });
      expect(r.code).toBe(0);
      expect(r.out).toContain("disabled");
      expect(hits).toBe(before);
      expect(size(f.files.closedBeforeStart!)).toBe(1000);
      expectNoNames(f, r);
    }
  });

  test("today's day file follows the undated rules: quiet for a short window but younger than the server, it is emptied, not deleted", async () => {
    const now = Math.floor(Date.now() / 1000);
    const f = fixture(now);
    const r = await run(f.dir, { WRATHBENCH_LOG_RETENTION_DAYS: "0.25" });
    expect(r.code, r.err).toBe(0);
    expect(existsSync(f.files.todayDated!)).toBe(true);
    expect(size(f.files.todayDated!)).toBe(0);
    expect(existsSync(f.files.pastDay!)).toBe(false);
    expect(count(r.out, "deleted")).toBe(3);
    expect(count(r.out, "truncated")).toBe(3);
    expectNoNames(f, r);
  });

  test("a world's saved server log is deleted once quiet for the window; its record, a fresh log and a linked directory are kept", async () => {
    const now = Math.floor(Date.now() / 1000);
    const f = fixture(now);
    const worlds = tempDir("wb-log-retention-worlds-");
    const world = (id: string, ageDays: number): { log: string; record: string } => {
      mkdirSync(join(worlds, id));
      const log = join(worlds, id, "server.log");
      const record = join(worlds, id, "world.json");
      for (const [p, bytes] of [[log, 900], [record, 50]] as const) {
        writeFileSync(p, "x".repeat(bytes));
        utimesSync(p, now - ageDays * DAY, now - ageDays * DAY);
      }
      return { log, record };
    };
    const ended = world("w0abcdefghj", 5);
    const recent = world("w1klmnopqrs", 1);
    symlinkSync(join(worlds, "w0abcdefghj"), join(worlds, "w2linkedtoit"));
    writeFileSync(join(worlds, "stray-file"), "x");

    const dry = await run(f.dir, { WRATHBENCH_WORLDS_DIR: worlds, DRY_RUN: "1" });
    expect(dry.code, dry.err).toBe(0);
    expect(line(dry.out, "worlds")).toContain("1 server logs deleted");
    expect(existsSync(ended.log)).toBe(true);

    const r = await run(f.dir, { WRATHBENCH_WORLDS_DIR: worlds });
    expect(r.code, r.err).toBe(0);
    expect(existsSync(ended.log)).toBe(false);
    expect(existsSync(ended.record)).toBe(true);
    expect(existsSync(recent.log)).toBe(true);
    expect(existsSync(recent.record)).toBe(true);
    expect(line(r.out, "worlds")).toContain("1 server logs deleted");
    expect(line(r.out, "worlds")).toContain("1 kept");
    // The audit pass is the same with or without it.
    expect(count(r.out, "deleted")).toBe(3);
    expect(r.out + r.err).not.toContain("w0abcdefghj");
    // Without the variable there is no worlds pass, and an unreadable worlds dir is a failure.
    expect(line((await run(fixture(now).dir, {})).out, "worlds")).toBe("");
    expect((await run(fixture(now).dir, { WRATHBENCH_WORLDS_DIR: join(worlds, "absent") })).code).toBe(1);
  });
});

/** A fingerprint as the module names files by it: 16 hex characters. */
const fingerprint = () => token().slice(0, 16);
/** A world id as infra/world.ts mints them. */
const worldId = () => `w${Array.from({ length: 10 }, () => "abcdefghijklmnopqrstuvwxyz234567"[Math.floor(Math.random() * 32)]).join("")}`;

interface Budgeted {
  dir: string;
  worlds: string;
  runs: string;
  /** Audit file paths, by role. */
  files: Record<string, string>;
  /** Every fingerprint and world id the fixture holds, none of which may be printed. */
  secrets: string[];
}

/**
 * The budget's fixture, all of it today's and within the window, so the age
 * pass touches nothing: the shared server started two hours ago; one world
 * ended an hour ago, a fan-out run of two characters on it; one world is up
 * and one parked. Each audit file is 1000 bytes.
 */
function budgeted(now: number): Budgeted {
  const dir = tempDir("wb-log-budget-");
  const worlds = tempDir("wb-log-budget-worlds-");
  const runs = tempDir("wb-log-budget-runs-");
  startedAtMs = (now - 2 * 3600) * 1000;
  const today = utcDate(now);
  const secrets: string[] = [];
  const world = (state: string, runIds: string[], endedAt?: number): string => {
    const id = worldId();
    secrets.push(id);
    mkdirSync(join(worlds, id));
    // The shape WorldStore.write gives it: JSON.stringify(…, null, 2).
    const rec = { id, realmId: 3, schema: `acore_characters_${id}`, accounts: ["POOL01"], runIds, owner: { rosterPid: 1, fleetPod: null }, createdAt: (now - 4 * 3600) * 1000, images: {}, boots: [], state, ...(endedAt !== undefined ? { endedAt: endedAt * 1000 } : {}) };
    writeFileSync(join(worlds, id, "world.json"), `${JSON.stringify(rec, null, 2)}\n`);
    return id;
  };
  /** A session record as the stack writes it, at `session/` or a fan-out character's `sessions/<name>/`. */
  const session = (run: string, sub: string, world: string | undefined): string => {
    const fp = fingerprint();
    secrets.push(fp);
    mkdirSync(join(runs, run, sub), { recursive: true });
    const rec = { format: "wrath-session/1", id: fp, character: { guid: "1", name: "Someone", race: 1, class: 1 }, stack: { version: "0" }, ...(world !== undefined ? { world } : {}), started: 1, opened: 1, ended: null };
    writeFileSync(join(runs, run, sub, "session.json"), `${JSON.stringify(rec, null, 2)}\n`);
    return fp;
  };
  const audit = (fp: string, mtime: number): string => {
    const path = join(dir, `${fp}.${today}.jsonl`);
    writeFileSync(path, "x".repeat(1000));
    utimesSync(path, mtime, mtime);
    return path;
  };
  const endedAt = now - 3600;
  const ended = world("ended", ["raid-run", "solo-run"], endedAt);
  const up = world("up", ["live-run"]);
  const parked = world("parked", ["parked-run"]);
  const tank = session("raid-run", "sessions/Tank", ended);
  const healer = session("raid-run", "sessions/Healer", ended);
  const solo = session("solo-run", "session", ended);
  // A session in the ended world's run that says it played elsewhere: not this world's to close.
  const elsewhere = session("solo-run", "sessions/Stray", "wsomewhereels");
  const live = session("live-run", "session", up);
  const resting = session("parked-run", "session", parked);
  // The ended world's own session, but written after the world's end: some other writer, never closed.
  const late = session("raid-run", "sessions/Late", ended);
  const unplaced = fingerprint();
  secrets.push(unplaced);
  const files = {
    tank: audit(tank, now - 3 * 3600), // the oldest closed: first to go
    healer: audit(healer, now - 2.5 * 3600),
    solo: audit(solo, now - 1.5 * 3600),
    afterEnd: audit(late, endedAt + 600),
    elsewhere: audit(elsewhere, now - 4 * 3600),
    live: audit(live, now - 5 * 3600),
    parked: audit(resting, now - 5 * 3600),
    unplaced: audit(unplaced, now - 5 * 3600), // older than the shared start, but worlds are on
  };
  return { dir, worlds, runs, files, secrets };
}

const GB_PER_FILE = 1000 / 1e9;
const budgetEnv = (b: Budgeted, files: number): Record<string, string> => ({ WRATHBENCH_WORLDS_DIR: b.worlds, WRATHBENCH_RUNS_DIR: b.runs, WRATHBENCH_AUDIT_MAX_GB: String(files * GB_PER_FILE) });

function expectNoSecrets(b: Budgeted, r: { out: string; err: string }): void {
  for (const s of b.secrets) expect(r.out + r.err).not.toContain(s);
  expect(r.out + r.err).not.toContain(b.dir);
}

describe.skipIf(perl === null)("the byte budget", () => {
  test("over it, an ended world's files go oldest first until it is under; a live, parked, stray, late or unplaced file never does", async () => {
    const now = Math.floor(Date.now() / 1000);
    const b = budgeted(now);
    // Eight files of 1000 bytes; a budget of six: the two oldest closed ones go.
    const r = await run(b.dir, budgetEnv(b, 6));
    expect(r.code, r.err).toBe(0);
    expect(existsSync(b.files.tank!)).toBe(false);
    expect(existsSync(b.files.healer!)).toBe(false);
    expect(existsSync(b.files.solo!)).toBe(true);
    for (const k of ["afterEnd", "elsewhere", "live", "parked", "unplaced"]) expect([k, existsSync(b.files[k]!)]).toEqual([k, true]);
    expect(count(r.out, "budget")).toBe(2);
    expect(line(r.out, "budget")).toContain("0 past day, 2 of ended worlds");
    expect(line(r.out, "over")).toBe("");
    expect(line(r.out, "sessions")).toContain("4 of an ended world placed, from 1 ended world(s); 2 of 2 live world(s)");
    // The age pass is untouched by it: everything was written within the window.
    expect(count(r.out, "kept")).toBe(8);
    expect(count(r.out, "deleted")).toBe(0);
    expectNoSecrets(b, r);
  });

  test("a budget it cannot reach deletes every closed file and says what is still over", async () => {
    const now = Math.floor(Date.now() / 1000);
    const b = budgeted(now);
    const r = await run(b.dir, budgetEnv(b, 1));
    expect(r.code, r.err).toBe(0);
    expect(count(r.out, "budget")).toBe(3);
    for (const k of ["tank", "healer", "solo"]) expect([k, existsSync(b.files[k]!)]).toEqual([k, false]);
    for (const k of ["afterEnd", "elsewhere", "live", "parked", "unplaced"]) expect([k, existsSync(b.files[k]!)]).toEqual([k, true]);
    expect(line(r.out, "over")).toContain("0.00 GB past the budget still");
    expectNoSecrets(b, r);
  });

  test("under it, or with none set, nothing more is deleted; a dry run counts the same and changes nothing", async () => {
    const now = Math.floor(Date.now() / 1000);
    const b = budgeted(now);
    const under = await run(b.dir, budgetEnv(b, 8));
    expect(under.code, under.err).toBe(0);
    expect(count(under.out, "budget")).toBe(0);
    const none = await run(b.dir, { WRATHBENCH_WORLDS_DIR: b.worlds, WRATHBENCH_RUNS_DIR: b.runs });
    expect(line(none.out, "budget")).toBe("");
    const dry = await run(b.dir, { ...budgetEnv(b, 6), DRY_RUN: "1" });
    expect(count(dry.out, "budget")).toBe(2);
    for (const path of Object.values(b.files)) expect(size(path)).toBe(1000);
    expectNoSecrets(b, dry);
  });

  test("a held file is never deleted by it, closed or not", async () => {
    const now = Math.floor(Date.now() / 1000);
    const b = budgeted(now);
    const fd = openSync(b.files.tank!, "a");
    try {
      const r = await run(b.dir, { ...budgetEnv(b, 6), WRATHBENCH_RETENTION_HOLDER_PID: String(process.pid) });
      expect(r.code, r.err).toBe(0);
      expect(existsSync(b.files.tank!)).toBe(true);
      expect(existsSync(b.files.healer!)).toBe(false);
      expect(existsSync(b.files.solo!)).toBe(false);
    } finally {
      closeSync(fd);
    }
  });

  test("where worlds are on but not visible (the dry run in the worldserver), past days count and nothing is placed by the server's start", async () => {
    const now = Math.floor(Date.now() / 1000);
    const b = budgeted(now);
    const r = await run(b.dir, { WRATHBENCH_AUDIT_MAX_GB: String(GB_PER_FILE), WRATHBENCH_WORLDS_ON: "1", DRY_RUN: "1" });
    expect(r.code, r.err).toBe(0);
    expect(count(r.out, "budget")).toBe(0);
    expect(line(r.out, "sessions")).toContain("not visible here");
    expect(line(r.out, "over")).toContain("worlds per eval are not visible here");
  });

  test("without worlds per eval, a today's file last written before the server started is closed; one since is not", async () => {
    const now = Math.floor(Date.now() / 1000);
    const f = fixture(now);
    startedAtMs = (now - 2 * 3600) * 1000;
    const today = utcDate(now);
    const mk = (mtime: number): string => {
      const path = join(f.dir, `${fingerprint()}.${today}.jsonl`);
      writeFileSync(path, "x".repeat(1000));
      utimesSync(path, mtime, mtime);
      return path;
    };
    const before = mk(now - 3 * 3600);
    const since = mk(now - 3600);
    // After the age pass, with the server two hours old: fresh (100 bytes) and
    // todayDated (200), both written 12 hours ago, then before and since.
    const r = await run(f.dir, { WRATHBENCH_AUDIT_MAX_GB: String(1500 / 1e9) });
    expect(r.code, r.err).toBe(0);
    expect(existsSync(f.files.fresh!)).toBe(false);
    expect(existsSync(f.files.todayDated!)).toBe(false);
    expect(existsSync(before)).toBe(false);
    expect(existsSync(since)).toBe(true);
    expect(count(r.out, "budget")).toBe(3);
    expect(line(r.out, "budget")).toContain("0 past day, 3 last written before the server started");
    expect(line(r.out, "over")).toBe("");
  });

  test("the server-start rule never deletes a live world's file: emptied in place instead", async () => {
    const now = Math.floor(Date.now() / 1000);
    const b = budgeted(now);
    // Quiet for a 0.1-day window and older than the shared start: the second rule would delete it.
    const r = await run(b.dir, { WRATHBENCH_WORLDS_DIR: b.worlds, WRATHBENCH_RUNS_DIR: b.runs, WRATHBENCH_LOG_RETENTION_DAYS: "0.1" });
    expect(r.code, r.err).toBe(0);
    expect(existsSync(b.files.live!)).toBe(true);
    expect(size(b.files.live!)).toBe(0);
    expect(size(b.files.parked!)).toBe(0);
    // Not a live world's: the second rule's to delete, as before.
    expect(existsSync(b.files.unplaced!)).toBe(false);
    expect(existsSync(b.files.elsewhere!)).toBe(false);
    expectNoSecrets(b, r);
  });
});

describe.skipIf(perl === null)("the byte budget fails closed", () => {
  /** A world record as WorldStore writes it, or raw text in its place. */
  const worldRecord = (b: Budgeted, rec: Record<string, unknown> | string): string => {
    const id = worldId();
    b.secrets.push(id);
    mkdirSync(join(b.worlds, id));
    writeFileSync(join(b.worlds, id, "world.json"), typeof rec === "string" ? rec : `${JSON.stringify({ id, ...rec }, null, 2)}\n`);
    return id;
  };
  const sessionRecord = (b: Budgeted, run: string, fp: string, world: string): void => {
    mkdirSync(join(b.runs, run, "session"), { recursive: true });
    writeFileSync(join(b.runs, run, "session", "session.json"), `${JSON.stringify({ format: "wrath-session/1", id: fp, world, started: 1 }, null, 2)}\n`);
  };
  const auditFile = (b: Budgeted, fp: string, mtime: number, date: string): string => {
    const path = join(b.dir, `${fp}.${date}.jsonl`);
    writeFileSync(path, "x".repeat(1000));
    utimesSync(path, mtime, mtime);
    return path;
  };

  test("a fingerprint a live world also names, an ended world with no end, and an unreadable record or session place nothing", async () => {
    const now = Math.floor(Date.now() / 1000);
    const b = budgeted(now);
    const today = utcDate(now);
    const fresh = (): string => {
      const fp = fingerprint();
      b.secrets.push(fp);
      return fp;
    };
    // One session named by an ended world's run and a live world's: the live one wins.
    const both = fresh();
    const endedHere = worldRecord(b, { state: "ended", endedAt: (now - 3600) * 1000, runIds: ["both-a"] });
    sessionRecord(b, "both-a", both, endedHere);
    const upHere = worldRecord(b, { state: "up", runIds: ["both-b"] });
    sessionRecord(b, "both-b", both, upHere);
    // Ended, but with no endedAt: no end to compare a last write with.
    const noEnd = fresh();
    sessionRecord(b, "no-end", noEnd, worldRecord(b, { state: "ended", runIds: ["no-end"] }));
    // A record that does not parse, and one that is a directory.
    worldRecord(b, "{ not json");
    const dirRecord = worldId();
    b.secrets.push(dirRecord);
    mkdirSync(join(b.worlds, dirRecord, "world.json"), { recursive: true });
    // An ended world whose run's session record does not read.
    const badSession = fresh();
    worldRecord(b, { state: "ended", endedAt: (now - 3600) * 1000, runIds: ["bad-session"] });
    mkdirSync(join(b.runs, "bad-session", "session"), { recursive: true });
    writeFileSync(join(b.runs, "bad-session", "session", "session.json"), `{ "id": "${badSession}" `);
    const files = { both: auditFile(b, both, now - 6 * 3600, today), noEnd: auditFile(b, noEnd, now - 6 * 3600, today), badSession: auditFile(b, badSession, now - 6 * 3600, today) };

    const r = await run(b.dir, budgetEnv(b, 1));
    expect(r.code, r.err).toBe(0);
    for (const [k, path] of Object.entries(files)) expect([k, existsSync(path)]).toEqual([k, true]);
    // The fixture's own ended-world files are still the ones that go.
    for (const k of ["tank", "healer", "solo"]) expect([k, existsSync(b.files[k]!)]).toEqual([k, false]);
    expect(count(r.out, "budget")).toBe(3);
    // The one that does not parse, the directory, and the ended one with no end.
    expect(line(r.out, "sessions")).toContain("3 world record(s) unreadable");
    expectNoSecrets(b, r);
  });

  test("an unreadable worlds dir does not stop the pass: past days still go under the budget, no ended world's file does", async () => {
    const now = Math.floor(Date.now() / 1000);
    const b = budgeted(now);
    const yesterday = auditFile(b, fingerprint(), now - 3600, utcDate(now - DAY));
    const r = await run(b.dir, { ...budgetEnv(b, 1), WRATHBENCH_WORLDS_DIR: join(b.worlds, "absent") });
    expect(r.err).toContain("no ended world's files are placed this run");
    expect(existsSync(yesterday)).toBe(false);
    for (const k of ["tank", "healer", "solo", "live", "unplaced"]) expect([k, existsSync(b.files[k]!)]).toEqual([k, true]);
    expect(line(r.out, "budget")).toContain("1 past day, 0 of ended worlds");
    expect(line(r.out, "sessions")).toContain("not visible here");
    // The saved console logs' pass cannot run either, and the job says so by its exit.
    expect(r.code).toBe(1);
    expectNoSecrets(b, r);
  });

  test("a file written between its proof and its unlink is skipped as changed", async () => {
    const now = Math.floor(Date.now() / 1000);
    const b = budgeted(now);
    const gate = tempDir("wb-log-budget-gate-");
    for (const fifo of ["ready", "go"]) expect(Bun.spawnSync(["mkfifo", join(gate, fifo)]).exitCode).toBe(0);
    // No secret, so no /health: this process blocks on the FIFOs below and could not answer it.
    const pending = run(b.dir, { ...budgetEnv(b, 6), WRATHBENCH_MODULE_SECRET: "", WRATHBENCH_RETENTION_TEST_GATE: gate });
    // Blocks until the pass has read every proof and reached the budget. Read to
    // its end: closed before the pass writes, the FIFO kills it with SIGPIPE.
    expect(readFileSync(join(gate, "ready"), "utf8")).toBe("ready\n");
    appendFileSync(b.files.tank!, "y");
    const go = openSync(join(gate, "go"), "w");
    writeFileSync(go, "go\n");
    closeSync(go);
    const r = await pending;
    expect(r.code, r.err).toBe(0);
    expect(size(b.files.tank!)).toBe(1001);
    expect(existsSync(b.files.healer!)).toBe(false);
    expect(existsSync(b.files.solo!)).toBe(false);
    expect(count(r.out, "changed")).toBe(1);
    expectNoSecrets(b, r);
  });
});

describe.skipIf(helm === null)("the chart's log-retention CronJob", () => {
  const BASE = ["template", "wrathbench", CHART, "--namespace", "wrathbench", "--set", "image.registry=reg.example/wrathbench", "--set", "image.tag=harness-0.5-1-gabcdef0"];
  type Doc = { kind?: string; metadata?: { name?: string }; data?: Record<string, string>; spec?: Record<string, unknown> } | null;
  const render = (extra: string[]): Doc[] => {
    const r = Bun.spawnSync([helm!, ...BASE, ...extra], { stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    return r.stdout.toString().split(/^---$/m).map((d) => Bun.YAML.parse(d) as Doc);
  };
  const byKind = (docs: Doc[], kind: string) => docs.filter((d) => d?.kind === kind && d.metadata?.name === "wrathbench-log-retention");

  test("renders by default with a three-day window, the script as shipped, and names no file", () => {
    const docs = render([]);
    const [cm] = byKind(docs, "ConfigMap");
    expect(cm?.data?.["log-retention.pl"]).toBe(readFileSync(SCRIPT, "utf8"));
    const [cj] = byKind(docs, "CronJob");
    expect(cj).toBeDefined();
    const spec = cj!.spec as { schedule: string; concurrencyPolicy: string; jobTemplate: { spec: { template: { spec: { containers: { command: string[]; env: { name: string; value?: string }[]; image: string }[]; automountServiceAccountToken: boolean } } } } };
    expect(spec.schedule).toBe("17 * * * *");
    expect(spec.concurrencyPolicy).toBe("Forbid");
    const pod = spec.jobTemplate.spec.template.spec;
    expect(pod.automountServiceAccountToken).toBe(false);
    const [c] = pod.containers;
    expect(c!.image).toBe("reg.example/wrathbench/wrathbench-worldserver:harness-0.5-1-gabcdef0");
    expect(c!.command.at(-1)).toBe("/opt/wrathbench/log-retention.pl");
    expect(c!.command.join(" ")).not.toContain("jsonl");
    expect(c!.env.find((e) => e.name === "WRATHBENCH_LOG_RETENTION_DAYS")?.value).toBe("3");
    expect(c!.env.find((e) => e.name === "WRATHBENCH_MODULE_SECRET")).not.toHaveProperty("value");
    expect(c!.env.find((e) => e.name === "WRATHBENCH_AUDIT_MAX_GB")?.value).toBe("50");
    expect(c!.env.find((e) => e.name === "WRATHBENCH_RUNS_DIR")).toBeUndefined();
  }, 30_000);

  test("with worlds on it reads the world records and the runs, the runs read-only", () => {
    const docs = render(["--set", "worlds.enabled=true"]);
    const [cj] = byKind(docs, "CronJob");
    type Mount = { mountPath: string; subPath?: string; readOnly?: boolean };
    const c = (cj!.spec as { jobTemplate: { spec: { template: { spec: { containers: { env: { name: string; value?: string }[]; volumeMounts: Mount[] }[] } } } } }).jobTemplate.spec.template.spec.containers[0]!;
    const env = Object.fromEntries(c.env.map((e) => [e.name, e.value]));
    expect(env["WRATHBENCH_WORLDS_DIR"]).toBe("/azerothcore/env/dist/worlds");
    expect(env["WRATHBENCH_RUNS_DIR"]).toBe("/azerothcore/env/dist/runs");
    expect(c.volumeMounts.find((m) => m.mountPath === "/azerothcore/env/dist/runs")).toEqual({ name: "data", mountPath: "/azerothcore/env/dist/runs", subPath: "runs", readOnly: true } as Mount);
    expect(c.volumeMounts.find((m) => m.subPath === "logs")?.readOnly).toBeUndefined();
    const none = byKind(render(["--set", "worldserver.logRetention.maxGB=0"]), "CronJob")[0]!;
    expect(JSON.stringify(none)).toContain('"name":"WRATHBENCH_AUDIT_MAX_GB","value":"0"');
  }, 30_000);

  test("a window of 0 renders neither the CronJob nor its ConfigMap, and the worldserver is unchanged either way", () => {
    const off = render(["--set", "worldserver.logRetention.days=0"]);
    expect(byKind(off, "CronJob")).toHaveLength(0);
    expect(byKind(off, "ConfigMap")).toHaveLength(0);
    // A changed worldserver spec would roll it, and every live session with it.
    const ws = (docs: Doc[]) => docs.find((d) => d?.kind === "Deployment" && d.metadata?.name === "wrathbench-worldserver");
    expect(ws(off)).toEqual(ws(render([])));
  }, 30_000);
});
