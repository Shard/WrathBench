/**
 * The party records (docs/proposals/GROUP-PLAY.md §6): `group`, `instance`
 * and `kill` milestones. The stack records the transitions off the packets
 * the server sends (`@wrathbench/mcp/record`, the session record's `events`
 * stream, after its write gate), the scorer and the party page read them
 * there, and the runner's host hands the loop the kills
 * (`SandboxHost.partySignals`, through `RecordSignals`) for a campaign's kill
 * end.
 *
 * The watcher over a hand-built cache is the stack's and is tested there
 * (`wrath-mcp/mcp/test/record-party-watch.test.ts`), as is the gate
 * (`record-gate.test.ts`). Here: one real child with the run's session record,
 * end to end, and the loop handing on what a fake sandbox drains to it. Frames are
 * written from wrath-mcp/module/PROTOCOL.md's tables (and, for the two the
 * module has not tapped yet, the shapes the design gives them: `instanceType`
 * on `WB_AREA`, `killerGuid`/`victimGuid` on `SMSG_PARTYKILLLOG`). Guids,
 * positions and names are invented; nothing is captured from a running game.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { SessionReader } from "@wrathbench/mcp/record";
import type { PartySignal } from "@wrathbench/mcp/record";
import { loadRunConfig } from "../src/config";
import { ContextBuilder } from "../src/loop";
import { SandboxHost } from "../src/sandbox/host";
import { openSessionRecord, RecordSignals } from "../src/session-record";
import { Scratchpad } from "@wrathbench/mcp";
import { Trajectory, readTrajectory } from "../src/trajectory";
import { Watchdogs } from "../src/watchdogs";
import { openTestSession, recordDrain } from "./fixtures/v1-session";
import { tempDirs } from "./fixtures/temp-dirs";

const tempDir = tempDirs();

// ------------------------------------------------------- the sandbox child

const hosts: SandboxHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0, hosts.length).map((h) => h.stop()));
});

/**
 * A real runner host with the run's session record, in a runs directory
 * where a sibling run's session is the character with guid "12": that member
 * is the deployment's own, the other three are foreign.
 */
let runDir = "";
async function makeHost(): Promise<SandboxHost> {
  const runsDir = tempDir("wrathbench-party-");
  runDir = join(runsDir, "run-party");
  const sibling = openTestSession(join(runsDir, "sibling-run"), Date.now());
  sibling.writer.ingest(recordDrain({ character: { guid: "12", name: "Corvin", race: 1, class: 1 } }));
  await sibling.writer.close();
  const host = new SandboxHost({
    moduleUrl: "http://worldserver:8086",
    token: "test-token",
    scratchpad: new Scratchpad(join(runsDir, "scratchpad.md")),
    snippetTimeoutMs: 5_000,
    pingGraceMs: 1_000,
    session: openSessionRecord({ runDir, runsDir, token: "test-token", scrub: (t) => t }),
  });
  hosts.push(host);
  return host;
}

/**
 * Enter the world as guid "7". `WB_SESSION_STATE` 0xFF03,
 * `SMSG_GROUP_LIST` 0x07D (PROTOCOL.md's shape), `WB_AREA` 0xFF07 with the
 * `instanceType` the module's phase-1 change adds, `SMSG_UPDATE_OBJECT`
 * 0x0A9, `SMSG_CREATURE_QUERY_RESPONSE` 0x061, and `SMSG_PARTYKILLLOG` 0x1F5
 * in the shape the design gives it (`u64 killer, u64 victim`).
 */
const PRELUDE = `
globalThis.seq = 1;
globalThis.feed = (opcode, opcodeId, data) => {
  events.ingest(JSON.stringify({ seq: seq++, opcode, opcodeId, ts: 1000 + seq, data }));
};
const member = (name, guid) => ({ name, guid, online: true, subGroup: 0, flags: 0, roles: 0 });
globalThis.groupList = (leaderGuid) => feed("SMSG_GROUP_LIST", 0x7d, {
  groupType: 0, left: false, raid: false, subGroup: 0, memberFlags: 0, roles: 0, groupGuid: "9001", counter: 1,
  members: [member("Brenna", "11"), member("Corvin", "12"), member("Dagny", "13"), member("Edrin", "14")], leaderGuid,
});
globalThis.area = (mapId, instanceType) => feed("WB_AREA", 0xff07, { mapId, instanceType, zoneId: 40, zoneName: "", areaId: 20, areaName: "" });
feed("WB_SESSION_STATE", 0xff03, {
  character: "Aldric", guid: "7", inWorld: true,
  map: 0, x: -10986, y: 1542, z: 44, o: 1.7, level: 20,
  zoneId: 40, zoneName: "", areaId: 20, areaName: "",
});
`;

describe("the run's session record holds the party records, and the host hands the loop the kills", () => {
  test("the login group list, the portal and a boss kill are in the record in order, as the gate wrote them", async () => {
    const host = await makeHost();
    expect((await host.evalSnippet(PRELUDE)).ok).toBe(true);
    await host.evalSnippet(`
      groupList("7");
      area(0, 0);
      area(36, 1);
      feed("SMSG_UPDATE_OBJECT", 0xa9, { blocks: 1, objects: [{ update: "create", guid: "4000", objectType: "unit",
        pos: { x: -80, y: -800, z: 20, o: 0 }, fields: { entry: 639, health: 0, maxHealth: 5000, level: 21 } }] });
      feed("SMSG_CREATURE_QUERY_RESPONSE", 0x061, { entry: 639, found: true, name: "Invented Boss", subname: "", type: 7, rank: 1 });
      feed("SMSG_PARTYKILLLOG", 0x1f5, { killerGuid: "12", victimGuid: "4000" });
      feed("SMSG_PARTYKILLLOG", 0x1f5, { killerGuid: "13", victimGuid: "4000" });
      "fed";
    `);
    await host.recordDrain();
    const got = new SessionReader(join(runDir, "session")).rows("events").filter((r) => r.kind === "group" || r.kind === "instance" || r.kind === "kill");
    expect(got.map((s) => s.kind)).toEqual(["group", "instance", "kill", "kill"]);
    // What the gate wrote: the sibling run's character is a member by guid,
    // the three foreign players are only counted, and the count still says five.
    expect(got[0]).toMatchObject({ event: "joined", groupGuid: "9001", leaderGuid: "7", members: ["12"], foreign: 3, count: 5 });
    expect(got[1]).toMatchObject({ event: "entered", map: 36, instanceType: 1 });
    expect(got[2]).toMatchObject({ killerGuid: "12", victimGuid: "4000", entry: 639, rank: 1, self: false, member: true });
    // A foreign member's kill: its guid is never written, while `member` stands.
    expect(got[3]).toMatchObject({ victimGuid: "4000", entry: 639, rank: 1, self: false, member: true });
    expect(got[3]).not.toHaveProperty("killerGuid");
    // The loop is handed the kills, once: a foreign killer as "".
    const kills = await host.partySignals();
    expect(kills.map((k) => [k.kind, k.kind === "kill" ? k.killerGuid : null])).toEqual([["kill", "12"], ["kill", ""]]);
    expect(await host.partySignals()).toEqual([]);
  });
});

// ------------------------------------------------------------ the loop

function fakeSandbox(queue: PartySignal[][], extra: Record<string, unknown> = {}): SandboxHost {
  const fake = {
    evalSnippet: () => Promise.resolve({ ok: true, value: "", logs: [], durationMs: 1 }),
    recentEvents: () => Promise.resolve([]),
    stateSnapshot: () => Promise.resolve({ self: { guid: "7" }, lastSeq: 1, eventCount: 1 }),
    partySignals: () => Promise.resolve(queue.shift() ?? []),
    totalRestarts: 0,
    consecutiveRestarts: 0,
    drainNotices: () => [],
    stop: () => Promise.resolve(),
    ...extra,
  };
  return fake as unknown as SandboxHost;
}

function builder(queue: PartySignal[][], o: { watchdogs?: Watchdogs; sandbox?: Record<string, unknown> } = {}) {
  const dir = tempDir("wrathbench-party-loop-");
  let clock = 1_000_000;
  const config = { ...loadRunConfig({ driver: "stub", stateIntervalMs: 60_000 }), runId: "run-test", token: "run-test" };
  const trajectory = new Trajectory(dir);
  trajectory.writeMeta({ runId: "run-test", harnessVersion: "t", startedAt: Date.now(), config });
  const ctx = new ContextBuilder({
    config,
    sandbox: fakeSandbox(queue, o.sandbox),
    scratchpad: new Scratchpad(join(dir, "scratchpad.md")),
    trajectory,
    watchdogs: o.watchdogs ?? new Watchdogs(config.watchdogs),
    now: () => clock,
  });
  return {
    dir,
    sample: async (): Promise<void> => {
      clock += 60_000;
      await ctx.sampleState();
    },
    /** A tick `ms` after the last: inside the `stateIntervalMs` gate when `ms` is under 60 s. */
    sampleAfter: async (ms: number): Promise<void> => {
      clock += ms;
      await ctx.sampleState();
    },
  };
}

const joinedSignal = (ts: number): PartySignal => ({ kind: "group", event: "joined", groupGuid: "9001", leaderGuid: "7", members: ["11", "12", "13", "14"], count: 5, ts, seq: ts });

describe("the loop hands the kills it is drained to the watchdogs", () => {
  test("a kill end is met by a member's kill the child latched, and not by a non-member's", async () => {
    const kill = (killerGuid: string, member: boolean, ts: number): PartySignal => ({
      kind: "kill",
      killerGuid,
      victimGuid: "17379390972743385188",
      entry: 639,
      rank: 1,
      self: killerGuid === "7",
      member,
      ts,
      seq: ts,
    });
    const config = loadRunConfig({ driver: "stub" });
    const outsider = new Watchdogs(config.watchdogs, Date.now, 0, { end: [{ kill: { entry: 639 } }] });
    const a = builder([[joinedSignal(4000), kill("99", false, 4100)]], { watchdogs: outsider });
    await a.sample();
    expect(outsider.check()).toBeNull();
    const ours = new Watchdogs(config.watchdogs, Date.now, 0, { end: [{ kill: { entry: 639 } }] });
    const b = builder([[joinedSignal(4000), kill("12", true, 4100)]], { watchdogs: ours });
    await b.sample();
    expect(ours.check()).toEqual({ reason: "kill-target", detail: "entry 639 killed (killer party member 12)" });
    // The record is the stack's: the loop writes none.
    expect(readTrajectory(b.dir).filter((r) => r.t === "milestone")).toEqual([]);
    // A kill the stack wrote without a foreign killer's guid still meets it as a member's.
    const foreign = new Watchdogs(config.watchdogs, Date.now, 0, { end: [{ kill: { entry: 639 } }] });
    await builder([[joinedSignal(4000), kill("", true, 4100)]], { watchdogs: foreign }).sample();
    expect(foreign.check()).toEqual({ reason: "kill-target", detail: "entry 639 killed (killer a party member)" });
  });

  test("a kill latched mid-row is read by the end check at the next tick, not the next sample", async () => {
    // A five-member run's boss kill: the packet reached every member at once,
    // but the kill was written on each member's own 60 s row phase, so the
    // members ended up to 22 s apart and the last after the roster had stopped it.
    const config = loadRunConfig({ driver: "stub" });
    const watchdogs = new Watchdogs(config.watchdogs, Date.now, 0, { end: [{ kill: { entry: 639 } }] });
    const boss: PartySignal = { kind: "kill", killerGuid: "12", victimGuid: "17379390972743385188", entry: 639, rank: 1, self: false, member: true, ts: 5_100, seq: 51 };
    const { dir, sample, sampleAfter } = builder([[joinedSignal(4000)], [boss]], { watchdogs });
    await sample(); // a state row, and the login group list
    expect(watchdogs.check()).toBeNull();
    await sampleAfter(5_000); // one tick later, well inside the row gate
    expect(watchdogs.check()).toEqual({ reason: "kill-target", detail: "entry 639 killed (killer party member 12)" });
    expect(readTrajectory(dir).filter((r) => r.t === "milestone" || r.t === "state")).toEqual([]);
  });
});

describe("a fan-out run's kill end", () => {
  test("any character's kill of the end's creature, written to its own record, reaches the one drain and ends the run as kill-target", async () => {
    const runsDir = tempDir("wrathbench-fanout-kill-");
    const dir = join(runsDir, "run-fanout");
    // One drain for every character's record, as `openFanout` opens them.
    const signals = new RecordSignals();
    const seat = (character: string, token: string) => openSessionRecord({ runDir: dir, runsDir, token, scrub: (t) => t, character, signals });
    const aldric = seat("Aldric", "seat-token-aldric");
    const brenna = seat("Brenna", "seat-token-brenna");
    const host = new SandboxHost({
      moduleUrl: "http://worldserver:8086",
      token: "f".repeat(32),
      scratchpad: new Scratchpad(join(runsDir, "scratchpad.md")),
      snippetTimeoutMs: 5_000,
      pingGraceMs: 1_000,
      fanout: { maxCharacters: 2 },
      signals,
      recordTickMs: 3_600_000,
    });
    hosts.push(host);
    const now = Date.now();
    // The second character's client is told its own kill of the boss; the first sees only a trash kill.
    aldric.writer.ingest(recordDrain({ character: { guid: "7", name: "Aldric", race: 1, class: 1 }, events: [{ ts: now, kind: "kill", killerGuid: "7", victimGuid: "4001", entry: 657, self: true, member: true } as never] }));
    brenna.writer.ingest(recordDrain({ character: { guid: "11", name: "Brenna", race: 1, class: 5 }, events: [{ ts: now + 1, kind: "kill", killerGuid: "11", victimGuid: "4000", entry: 639, rank: 1, self: true, member: true } as never] }));
    await aldric.writer.close();
    await brenna.writer.close();
    const kills = await host.partySignals();
    expect(kills.map((k) => (k.kind === "kill" ? [k.killerGuid, k.entry] : null))).toEqual([["7", 657], ["11", 639]]);
    // The run has no party and no one character: the kill is credited by the record's own `self`.
    const config = loadRunConfig({ driver: "stub", fanout: { characters: 2, accounts: ["PARTY1", "PARTY2"] } });
    const watchdogs = new Watchdogs(config.watchdogs, Date.now, 0, { end: [{ kill: { entry: 639 } }] });
    const b = builder([kills], { watchdogs });
    await b.sample();
    expect(watchdogs.check()).toEqual({ reason: "kill-target", detail: "entry 639 killed (killer this character)" });
  });
});

// ------------------------------------------------------- the record's ends

describe("a record end costs no drain of its own", () => {
  /** A real host on its own session record, with its record drains counted. */
  function countedHost(): { host: SandboxHost; signals: RecordSignals; drains: () => number; writer: ReturnType<typeof openSessionRecord>["writer"] } {
    const runsDir = tempDir("wrathbench-record-end-");
    const session = openSessionRecord({ runDir: join(runsDir, "run-ends"), runsDir, token: "test-token", scrub: (t) => t });
    const host = new SandboxHost({ moduleUrl: "http://worldserver:8086", token: "test-token", scratchpad: new Scratchpad(join(runsDir, "scratchpad.md")), snippetTimeoutMs: 5_000, pingGraceMs: 1_000, session });
    hosts.push(host);
    let n = 0;
    const drain = host.recordDrain.bind(host);
    host.recordDrain = async () => {
      n++;
      return drain();
    };
    return { host, signals: session.signals, drains: () => n, writer: session.writer };
  }

  test("a run with no record end: one drain a tick, the kills', and the end read touches nothing", async () => {
    const { host, drains } = countedHost();
    for (let tick = 1; tick <= 3; tick++) {
      await host.partySignals();
      expect(host.recordEnd()).toBeNull();
      expect(drains()).toBe(tick);
    }
  });

  test("a run with one: the end the kills' drain wrote is read without a second drain, and handed over once", async () => {
    const { host, signals, drains, writer } = countedHost();
    signals.watchEnds([{ quest: { id: 7 } }]);
    await host.partySignals();
    expect(host.recordEnd()).toBeNull();
    writer.ingest(recordDrain({ events: [{ ts: Date.now(), kind: "quest", id: 7 } as never] }));
    await host.partySignals();
    expect(host.recordEnd()).toMatchObject({ reason: "quest-target" });
    expect(host.recordEnd()).toBeNull();
    expect(drains()).toBe(2);
  });

  test("the loop's tick drains once whatever the run's ends, and hands a met end to the watchdogs", async () => {
    const config = loadRunConfig({ driver: "stub" });
    const signals = new RecordSignals();
    let partyDrains = 0;
    const sandbox = {
      partySignals: () => {
        partyDrains++;
        return Promise.resolve([]);
      },
      // The host's own reading, over these signals: never a drain.
      recordEnd: SandboxHost.prototype.recordEnd.bind({ signals } as unknown as SandboxHost),
    };
    const none = builder([], { sandbox });
    await none.sample();
    await none.sampleAfter(5_000);
    expect(partyDrains).toBe(2);

    const watchdogs = new Watchdogs(config.watchdogs, Date.now, 0, { end: [{ area: { id: 131 } }] });
    signals.watchEnds([{ area: { id: 131 } }]);
    const b = builder([], { watchdogs, sandbox });
    await b.sample();
    expect(watchdogs.check()).toBeNull();
    signals.onRows("events", [{ ts: 1, kind: "area", to: 132 } as never, { ts: 2, kind: "area", from: 132, to: 131 } as never]);
    await b.sampleAfter(5_000);
    expect(watchdogs.check()).toEqual({ reason: "area-target", detail: "area 131 entered" });
    expect(partyDrains).toBe(4);
  });
});
