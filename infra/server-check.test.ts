import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeFanoutRun } from "../runner/test/fixtures/fanout";
import { writeReadings } from "../runner/test/fixtures/v1-session";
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
  const rec = { level: 5, xp: 900, ts: BOOT + 60_000, money: 250 };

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
    expect(judgeCharacter({ ...rec, money: 251 }, row(), one)).toEqual({ verdict: "disagree", reason: "money 251 over 250" });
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
    expect(recordReadingOf([s(1, 2, 50, 10), s(2, 3, 0, 30), s(3, 3, 0, 20), s(4, null, null, null)])).toEqual({ level: 3, xp: 0, ts: 2, money: 20 });
    expect(recordReadingOf([s(1, null, null, 5)])).toBeNull();
  });

  test("a run's accounts: a fan-out grant, else its one, upper-cased", () => {
    expect(runAccounts({ config: { account: "eval1" } })).toEqual(["EVAL1"]);
    expect(runAccounts({ config: { account: "FANA", fanout: { accounts: ["FANA", "fanb"] } } })).toEqual(["FANA", "FANB"]);
    expect(runAccounts(null)).toEqual([]);
  });
});

function singleRun(runsDir: string, id: string, level: number): string {
  const dir = join(runsDir, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ runId: id, config: { runId: id, account: "EVAL1" } }));
  writeReadings(dir, [
    { ts: BOOT + 60_000, level: 4, xp: 100, money: 100 },
    { ts: BOOT + 120_000, level, xp: 900, money: 250 },
  ]);
  return dir;
}

describe("checkRun", () => {
  test("a single run against its account's character", () => {
    const dir = singleRun(tempDir("wb-sc-"), "r1", 5);
    const c = checkRun(dir, [row()], { id: WORLD, ...one }, 7);
    expect(c).toMatchObject({ checkedAt: 7, world: WORLD, verdict: "agree" });
    expect(c.characters).toEqual([
      { character: "Testwick", account: "EVAL1", verdict: "agree", record: { level: 5, xp: 900, ts: BOOT + 120_000, money: 250 }, server: { level: 5, xp: 900, money: 250, online: false, savedAt: AFTER } },
    ]);
  });

  test("a single run's account holds one character: it is the run's whatever the record names it", () => {
    const dir = singleRun(tempDir("wb-sc-"), "r1", 9);
    const c = checkRun(dir, [row({ name: "Other" })], { id: WORLD, ...one }, 7);
    expect(c.verdict).toBe("disagree");
    expect(c.characters[0]!.reason).toBe("level/xp 9/900 over 5/900; the record names Testwick, the account's character is Other");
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
