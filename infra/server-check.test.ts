import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeFanoutRun } from "../runner/test/fixtures/fanout";
import { writeReadings, type TraceReading } from "../runner/test/fixtures/v1-session";
import { SERVER_CHECK_FILE as INSPECT_SERVER_CHECK_FILE, serverCheckLine } from "./inspect-run";
import { checkRun, judgeCharacter, readServerCheck, recordReadingOf, recordServerChecks, runAccounts, SERVER_CHECK_FILE, serverCheckSummary, type ServerCharacterRow } from "./server-check";
import { tempDirs } from "./temp-dirs";
import { endWorld, WorldStore, type WorldDb, type WorldK8s, type WorldRecord } from "./world";

const tempDir = tempDirs();
const WORLD = "waaaaaaaaaa";
const SCHEMA = `acore_characters_${WORLD}`;
const BOOT = 1_800_000_000_000;
const AFTER = BOOT / 1000 + 3600;

function row(o: Partial<ServerCharacterRow> = {}): ServerCharacterRow {
  return { account: "EVAL1", name: "Testwick", level: 5, xp: 900, money: 250, online: false, savedAt: AFTER, ...o };
}

const one = { lastBootAt: BOOT, boots: 1 };

describe("judgeCharacter", () => {
  const rec = { level: 5, xp: 900, ts: BOOT + 60_000, money: 250, levelFell: false };

  test("a server row at or past the record's claim agrees, whatever its save", () => {
    expect(judgeCharacter(rec, row(), one).verdict).toBe("agree");
    expect(judgeCharacter(rec, row({ level: 6, xp: 10, money: 900 }), one).verdict).toBe("agree");
    expect(judgeCharacter(rec, row({ xp: 950, online: true, savedAt: 0 }), one).verdict).toBe("agree");
  });

  test("a record over a row saved at a logout in the last boot disagrees, naming what", () => {
    const j = judgeCharacter({ ...rec, level: 80 }, row(), one);
    expect(j.verdict).toBe("disagree");
    expect(j.reason).toBe("level/xp 80/900 over 5/900");
    expect(judgeCharacter({ ...rec, xp: 901 }, row(), one).verdict).toBe("disagree");
    expect(judgeCharacter({ ...rec, xp: 901, money: 251 }, row(), one)).toEqual({ verdict: "disagree", reason: "level/xp 5/901 over 5/900, money 251 over 250" });
  });

  test("money alone over a final row is unverified: money falls, and a purchase after the record's last sample is not the record's", () => {
    expect(judgeCharacter({ ...rec, money: 251 }, row(), one)).toEqual({ verdict: "unverified", reason: "money 251 over 250: money falls as well as rises" });
  });

  test("a row the server never saved at a logout, or saved before the last boot, says neither", () => {
    const high = { ...rec, level: 6 };
    expect(judgeCharacter(high, row({ online: true }), one).verdict).toBe("unverified");
    // A boot clears `online` without saving: a row last saved before it is the timer's, not a logout's.
    const stale = judgeCharacter(high, row({ savedAt: BOOT / 1000 - 1 }), one);
    expect(stale.verdict).toBe("unverified");
    expect(stale.reason).toContain("not saved at a logout");
  });

  test("on a re-booted world, a best reached before the last boot is unverified; one after it still disagrees", () => {
    const twice = { lastBootAt: BOOT, boots: 2 };
    expect(judgeCharacter({ ...rec, level: 6, ts: BOOT - 1 }, row(), twice).verdict).toBe("unverified");
    expect(judgeCharacter({ ...rec, level: 6, ts: BOOT + 1 }, row(), twice).verdict).toBe("disagree");
  });

  test("no record, or no row, is unverified", () => {
    expect(judgeCharacter(null, row(), one).verdict).toBe("unverified");
    expect(judgeCharacter(rec, undefined, one).verdict).toBe("unverified");
  });
});

describe("the record's claim", () => {
  test("the best (level, xp) with when it was first read, and the last money", () => {
    const s = (ts: number, level: number | null, xp: number | null, money: number | null) => ({ ts, level, xp, money }) as Parameters<typeof recordReadingOf>[0][number];
    expect(recordReadingOf([s(1, 2, 50, 10), s(2, 3, 0, 30), s(3, 3, 0, 20), s(4, null, null, null)])).toEqual({ level: 3, xp: 0, ts: 2, money: 20, levelFell: false });
    expect(recordReadingOf([s(1, null, null, 5)])).toBeNull();
    // A character deleted at 5 and another made at 1: the best is the first one's.
    expect(recordReadingOf([s(1, 5, 10, 10), s(2, 1, 0, 0), s(3, 3, 0, 5)])).toEqual({ level: 5, xp: 10, ts: 1, money: 5, levelFell: true });
  });

  test("a run's accounts: a fan-out grant, else its one, upper-cased", () => {
    expect(runAccounts({ config: { account: "eval1" } })).toEqual(["EVAL1"]);
    expect(runAccounts({ config: { account: "FANA", fanout: { accounts: ["FANA", "fanb"] } } })).toEqual(["FANA", "FANB"]);
    expect(runAccounts(null)).toEqual([]);
  });
});

function singleRun(runsDir: string, id: string, level: number, readings?: TraceReading[]): string {
  const dir = join(runsDir, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ runId: id, config: { runId: id, account: "EVAL1" } }));
  writeReadings(
    dir,
    readings ?? [
      { ts: BOOT + 60_000, level: 4, xp: 100, money: 100 },
      { ts: BOOT + 120_000, level, xp: 900, money: 250 },
    ],
  );
  return dir;
}

describe("checkRun", () => {
  test("a single run against its account's character", () => {
    const dir = singleRun(tempDir("wb-sc-"), "r1", 5);
    const c = checkRun(dir, [row()], { id: WORLD, ...one }, 7);
    expect(c).toMatchObject({ checkedAt: 7, world: WORLD, verdict: "agree" });
    expect(c.characters).toEqual([
      { character: "Testwick", account: "EVAL1", verdict: "agree", record: { level: 5, xp: 900, ts: BOOT + 120_000, money: 250, levelFell: false }, server: { level: 5, xp: 900, money: 250, online: false, savedAt: AFTER } },
    ]);
  });

  test("a single run's account holds one character of another name: read against it, never more than unverified", () => {
    const dir = singleRun(tempDir("wb-sc-"), "r1", 9);
    const c = checkRun(dir, [row({ name: "Other" })], { id: WORLD, ...one }, 7);
    expect(c.verdict).toBe("unverified");
    expect(c.characters[0]).toMatchObject({ verdict: "unverified", account: "EVAL1", reason: "level/xp 9/900 over 5/900; the record names Testwick, the account's character is Other" });
    // Under the server it agrees whatever the name: the server holds at least the claim.
    expect(checkRun(dir, [row({ name: "Other", level: 9 })], { id: WORLD, ...one }, 7).verdict).toBe("agree");
  });

  test("a recreated character: played to 5, deleted, the next played to 3 under the same name; the server's 3 is unverified, never disagree", () => {
    const dir = singleRun(tempDir("wb-sc-"), "r1", 0, [
      { ts: BOOT + 60_000, level: 5, xp: 300, money: 100 },
      { ts: BOOT + 120_000, level: 1, xp: 0, money: 0 },
      { ts: BOOT + 180_000, level: 3, xp: 40, money: 20 },
    ]);
    const c = checkRun(dir, [row({ level: 3, xp: 40, money: 20 })], { id: WORLD, ...one }, 7);
    expect(c.verdict).toBe("unverified");
    expect(c.characters[0]!.reason).toBe("level/xp 5/300 over 3/40; the record's level fell: more than one character");
  });

  test("a purchase the record missed (its last money over the server's) is unverified", () => {
    const dir = singleRun(tempDir("wb-sc-"), "r1", 5);
    const c = checkRun(dir, [row({ money: 200 })], { id: WORLD, ...one }, 7);
    expect(c.characters[0]).toMatchObject({ verdict: "unverified", reason: "money 250 over 200: money falls as well as rises" });
  });

  test("a run directory with no record has nothing to check", () => {
    const dir = join(tempDir("wb-sc-"), "r1");
    mkdirSync(dir);
    writeFileSync(join(dir, "meta.json"), JSON.stringify({ runId: "r1", config: { account: "EVAL1" } }));
    expect(checkRun(dir, [row()], { id: WORLD, ...one }, 7)).toEqual({
      checkedAt: 7,
      world: WORLD,
      verdict: "unverified",
      characters: [{ character: "?", account: null, verdict: "unverified", reason: "no character in the run's record", record: null, server: null }],
    });
  });

  test("a fan-out run, each character by name on the grant's accounts; one missing is unverified", async () => {
    const dir = await writeFanoutRun(tempDir("wb-sc-"), { closed: true });
    const rows = [row({ account: "FANA", name: "Bravo", level: 3, xp: 120, money: 40 }), row({ account: "FANB", name: "Alfa", level: 5, xp: 900, money: 250 })];
    expect(checkRun(dir, rows, { id: WORLD, ...one }, 1).verdict).toBe("agree");
    const less = checkRun(dir, [rows[0]!, { ...rows[1]!, level: 4 }], { id: WORLD, ...one }, 1);
    expect(less.verdict).toBe("disagree");
    expect(less.characters.find((c) => c.character === "Alfa")).toMatchObject({ verdict: "disagree", account: "FANB" });
    const missing = checkRun(dir, [rows[0]!], { id: WORLD, ...one }, 1);
    expect(missing.verdict).toBe("unverified");
    expect(missing.characters.find((c) => c.character === "Alfa")).toMatchObject({ verdict: "unverified", server: null });
  });

  test("written beside the record, read back, and inspect's line says the same as the fleet's", () => {
    expect(INSPECT_SERVER_CHECK_FILE).toBe(SERVER_CHECK_FILE);
    const dir = singleRun(tempDir("wb-sc-"), "r1", 6);
    const c = checkRun(dir, [row()], { id: WORLD, ...one }, 7);
    writeFileSync(join(dir, SERVER_CHECK_FILE), JSON.stringify(c));
    expect(readServerCheck(dir)).toEqual(c);
    expect(serverCheckLine(dir)).toBe(serverCheckSummary(c));
    expect(serverCheckLine(dir)).toBe(`disagree with world ${WORLD}'s characters database: Testwick disagree (level/xp 6/900 over 5/900)`);
    expect(serverCheckLine(tempDir("wb-sc-"))).toBeNull();
  });
});

// ------------------------------------------------------------- at the world's end

class Db implements WorldDb {
  constructor(
    readonly calls: string[],
    readonly rows: (accounts: readonly string[]) => ServerCharacterRow[],
  ) {}
  async realmIds() {
    return [];
  }
  async schemas() {
    return [];
  }
  async putRealm() {}
  async deleteRealm(realmId: number) {
    this.calls.push(`deleteRealm ${realmId}`);
  }
  async dropSchema(schema: string) {
    this.calls.push(`dropSchema ${schema}`);
  }
  async characterRows(schema: string, accounts: readonly string[]) {
    this.calls.push(`characterRows ${schema} ${accounts.join(",")}`);
    return this.rows(accounts);
  }
  async close() {}
}

const k8s: WorldK8s = {
  createPod: async (p: unknown) => p,
  getPod: async () => null,
  listPods: async () => [],
  deletePod: async () => {},
  podLog: async () => null,
} as unknown as WorldK8s;

function world(runIds: string[]): { store: WorldStore; rec: WorldRecord } {
  const store = new WorldStore(tempDir("wb-sc-worlds-"));
  const rec: WorldRecord = {
    id: WORLD,
    realmId: 2,
    schema: SCHEMA,
    accounts: ["EVAL1"],
    runIds,
    owner: { rosterPid: 1, fleetPod: null },
    createdAt: BOOT,
    images: {},
    boots: [{ pod: `wrathbench-world-${WORLD}`, at: BOOT }],
    state: "up",
  };
  store.write(rec);
  return { store, rec };
}

describe("endWorld", () => {
  test("checks each run before the schema is dropped, and writes the file beside its record", async () => {
    const runsDir = tempDir("wb-sc-runs-");
    const dir = singleRun(runsDir, "r1", 5);
    const { store } = world(["r1", "gone"]);
    const calls: string[] = [];
    const log: string[] = [];
    await endWorld({ client: k8s, db: async () => new Db(calls, () => [row()]), store, podName: `wrathbench-world-${WORLD}`, log: (l) => log.push(l), runsDir, now: () => 42 }, WORLD, "verdict");
    expect(calls).toEqual([`characterRows ${SCHEMA} EVAL1`, `dropSchema ${SCHEMA}`, "deleteRealm 2"]);
    expect(readServerCheck(dir)).toMatchObject({ checkedAt: 42, verdict: "agree" });
    expect(store.read(WORLD)!.state).toBe("ended");
    expect(log.filter((l) => l.includes("server") || l.includes("characters database"))).toEqual([]);
  });

  test("a check that fails costs its file and a log line, never the drop", async () => {
    const runsDir = tempDir("wb-sc-runs-");
    const dir = singleRun(runsDir, "r1", 5);
    const { store } = world(["r1"]);
    const calls: string[] = [];
    const log: string[] = [];
    const db = new Db(calls, () => {
      throw new Error("Unknown column 'logout_time'");
    });
    await endWorld({ client: k8s, db: async () => db, store, podName: `wrathbench-world-${WORLD}`, log: (l) => log.push(l), runsDir }, WORLD, "verdict");
    expect(calls).toContain(`dropSchema ${SCHEMA}`);
    expect(existsSync(join(dir, SERVER_CHECK_FILE))).toBe(false);
    expect(log).toContain(`world ${WORLD}: run r1: no server check (Unknown column 'logout_time')`);
    expect(store.read(WORLD)!.state).toBe("ended");
  });

  test("a run directory it cannot write to, or a read that hangs, costs that run's file and never the drop", async () => {
    const runsDir = tempDir("wb-sc-runs-");
    const dir = singleRun(runsDir, "r1", 5);
    singleRun(runsDir, "r2", 5);
    chmodSync(dir, 0o555);
    try {
      const log: string[] = [];
      const reads: string[] = [];
      await recordServerChecks({
        world: world(["r1", "r2"]).rec,
        runsDir,
        rows: async () => [row()],
        now: () => 1,
        log: (l) => log.push(l),
      });
      expect(existsSync(join(dir, SERVER_CHECK_FILE))).toBe(false);
      expect(log.length).toBe(1);
      expect(log[0]).toStartWith(`world ${WORLD}: run r1: no server check (`);
      expect(readServerCheck(join(runsDir, "r2"))?.verdict).toBe("agree");
      // A read that never answers is given up on, and the next run is still read.
      log.length = 0;
      await recordServerChecks({
        world: world(["r2", "r2"]).rec,
        runsDir,
        rows: (_s, a) => {
          reads.push(a.join(","));
          return reads.length === 1 ? new Promise<never>(() => {}) : Promise.resolve([row()]);
        },
        now: () => 2,
        log: (l) => log.push(l),
        readMs: 20,
      });
      expect(log).toEqual([`world ${WORLD}: run r2: no server check (the read took over 20 ms)`]);
      expect(reads).toEqual(["EVAL1", "EVAL1"]);
      expect(readServerCheck(join(runsDir, "r2"))?.checkedAt).toBe(2);
    } finally {
      chmodSync(dir, 0o755);
    }
  });

  test("a disagreement is logged by the fleet; without a runs directory nothing is read", async () => {
    const runsDir = tempDir("wb-sc-runs-");
    singleRun(runsDir, "r1", 7);
    const log: string[] = [];
    await recordServerChecks({ world: world(["r1"]).rec, runsDir, rows: async () => [row()], now: () => 1, log: (l) => log.push(l) });
    expect(log).toEqual([`world ${WORLD}: run r1 disagree with world ${WORLD}'s characters database: Testwick disagree (level/xp 7/900 over 5/900)`]);
    const calls: string[] = [];
    await endWorld({ client: k8s, db: async () => new Db(calls, () => [row()]), store: world(["r1"]).store, podName: "p", log: () => {} }, WORLD, "verdict");
    expect(calls).toEqual([`dropSchema ${SCHEMA}`, "deleteRealm 2"]);
    expect(JSON.parse(readFileSync(join(runsDir, "r1", "meta.json"), "utf8")).runId).toBe("r1");
  });
});
