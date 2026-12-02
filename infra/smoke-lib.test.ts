/**
 * The shared smoke helpers (infra/smoke/lib/report.ts, events.ts, module.ts)
 * print what the smokes printed before they shared them: the log prefixes,
 * the failure messages and the verdict totals are read by the suite and by
 * whoever tails a smoke, so their spelling is pinned here. The event stream
 * and the request helpers run against a local stand-in for the module. The
 * party smokes' members (party.ts) are what a `--scenario` stages and checks.
 */
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { LOADOUTS, loadoutAt, partySpot, type LOADOUT_IDS } from "./fixtures/loadouts";
import { BRACKET_LOADOUTS } from "./fixtures/bracket-loadouts";
import { isBracketLevel } from "./fixtures/brackets";
import { RAID_LOADOUTS, type RaidLoadoutId } from "./fixtures/raid-loadouts";
import { SCENARIOS, type Scenario } from "./fixtures/scenarios";
import { openEventStream, waitForEvent } from "./smoke/lib/events";
import { moduleAction, moduleRequest, moduleSession } from "./smoke/lib/module";
import { PARTY_DUNGEONS, membersOf, notRested, partyDungeon, partySmokeArgs, ridingProblems, smokeRequest, walkOut } from "./smoke/lib/party";
import { checks, stampedLog, taggedLog } from "./smoke/lib/report";
import type { WrathClient } from "@wrathbench/sdk";

let printed: string[] = [];
let spy: ReturnType<typeof spyOn>;
beforeEach(() => {
  printed = [];
  spy = spyOn(console, "log").mockImplementation((...a: unknown[]) => void printed.push(a.join(" ")));
});
afterEach(() => spy.mockRestore());

const failWith = (msg: string): never => {
  throw new Error(`failed: ${msg}`);
};

describe("the log prefixes", () => {
  test("tagged and stamped, the stamp padded to the width given", () => {
    taggedLog("probe")("in world");
    const started = Date.now() - 2_345;
    stampedLog("bank", started)("open");
    stampedLog("swim", started, 6)("dive");
    expect(printed[0]).toBe("[probe] in world");
    expect(printed[1]).toMatch(/^\[bank \+  2\.\ds\] open$/);
    expect(printed[2]).toMatch(/^\[swim \+   2\.\ds\] dive$/);
  });
});

describe("checks", () => {
  test("each verdict logged as it lands, a throw is that check's FAIL, the totals repeat each FAIL", async () => {
    const c = checks(taggedLog("t"));
    await c.check("a", () => ["PASS", "fine"]);
    await c.check("b", async () => {
      throw new Error("boom");
    });
    c.report("SKIP", "c", "not here");
    expect(c.totals()).toBe(true);
    expect(printed).toEqual(["[t] PASS a: fine", "[t] FAIL b: boom", "[t] SKIP c: not here", "totals: 1 pass, 1 fail, 1 skip, 0 info", "  FAIL b: boom"]);
  });
});

describe("waitForEvent", () => {
  test("the first match from `from`, polled until it arrives", async () => {
    const buf: any[] = [{ n: 1 }, { n: 2 }];
    setTimeout(() => buf.push({ n: 3 }), 30);
    expect(await waitForEvent(buf, (e) => e.n >= 1, 1_000, "any", failWith, { from: 1 })).toEqual({ n: 2 });
    expect(await waitForEvent(buf, (e) => e.n === 3, 1_000, "three", failWith, { pollMs: 10 })).toEqual({ n: 3 });
  });

  test("the smoke's own fail on timeout, with the smokes' words", async () => {
    await expect(waitForEvent([], () => true, 20, "SMSG_NOTHING", failWith, { pollMs: 5 })).rejects.toThrow("failed: timed out waiting for SMSG_NOTHING");
  });
});

describe("against a stand-in module", () => {
  const seen: { method: string; path: string; body: any }[] = [];
  const server = Bun.serve<string | null>({
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/events") return srv.upgrade(req, { data: url.searchParams.get("token") }) ? undefined : new Response("no", { status: 400 });
      const body: any = req.method === "GET" ? undefined : await req.json().catch(() => undefined);
      seen.push({ method: req.method, path: url.pathname, body });
      if (url.pathname === "/text") return new Response("not json");
      if (url.pathname === "/action") return Response.json(body?.action === "stop" ? { ok: true, stopped: true } : { ok: false, error: "rooted" }, { status: body?.action === "stop" ? 200 : 409 });
      if (url.pathname === "/session" && req.method === "POST") return Response.json({ ok: true, inWorld: body?.class === 1 });
      if (url.pathname === "/session") return Response.json({ ok: false, error: "no_session" }, { status: 404 });
      return Response.json({ ok: true });
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ opcode: "A", token: ws.data }));
        ws.send("{torn");
        ws.send(JSON.stringify({ opcode: "THROWS" }));
        ws.send(JSON.stringify({ opcode: "B" }));
      },
      message() {},
    },
  });
  afterAll(() => server.stop(true));
  const base = `http://127.0.0.1:${server.port}`;

  test("the request helper: status and JSON, undefined for a body that is not JSON", async () => {
    const req = moduleRequest(base);
    expect(await req("POST", "/x", { a: 1 })).toEqual({ status: 200, json: { ok: true } });
    expect(await req("GET", "/text")).toEqual({ status: 200, json: undefined });
    expect(seen.at(-2)).toEqual({ method: "POST", path: "/x", body: { a: 1 } });
  });

  test("POST /action under the token, the smoke's fail on anything but 200 ok", async () => {
    const action = moduleAction(moduleRequest(base), "tok", failWith);
    expect(await action("stop")).toEqual({ ok: true, stopped: true });
    expect(seen.at(-1)?.body).toEqual({ token: "tok", action: "stop" });
    await expect(action("move_to", { x: 1 })).rejects.toThrow('failed: action move_to failed: 409 {"ok":false,"error":"rooted"}');
  });

  test("the raw session: in world or fail, and its delete", async () => {
    const who = { token: "tok", account: "SMOKE2", character: "Smokekc", race: 1 };
    expect(await moduleSession(moduleRequest(base), { ...who, class: 1 }, failWith).create()).toEqual({ ok: true, inWorld: true });
    expect(seen.at(-1)?.body).toEqual({ ...who, class: 1 });
    const offline = moduleSession(moduleRequest(base), { ...who, class: 2 }, failWith);
    await expect(offline.create()).rejects.toThrow('failed: session failed: {"ok":true,"inWorld":false}');
    await expect(offline.end()).rejects.toThrow('failed: session delete failed: {"ok":false,"error":"no_session"}');
  });

  test("the event stream: each frame to the handler; a torn frame or a throwing handler to the other, or dropped", async () => {
    const got: string[] = [];
    const bad: string[] = [];
    const onEvent = (e: any) => {
      if (e.opcode === "THROWS") throw new Error("handler");
      got.push(e.opcode === "A" ? `A:${e.token}` : e.opcode);
    };
    const ws = await openEventStream(base.replace(/^http/, "ws"), "tok en", onEvent, (raw) => bad.push(raw));
    const quiet = await openEventStream(base.replace(/^http/, "ws"), "t2", onEvent);
    await waitForEvent(got, (x) => x === "B", 2_000, "B", failWith, { pollMs: 5 });
    await Bun.sleep(50);
    ws.close();
    quiet.close();
    expect(got.filter((x) => x.startsWith("A:")).sort()).toEqual(["A:t2", "A:tok en"]);
    expect(bad).toEqual(["{torn", '{"opcode":"THROWS"}']);
  });

  test("an event stream that cannot open rejects with the smokes' words", async () => {
    await expect(openEventStream("ws://127.0.0.1:9", "tok", () => {})).rejects.toThrow(/^ws error: /);
  });
});

describe("the party smokes' members", () => {
  test("by default the Deadmines' party at 20, each loadout the shipped level-20 object itself", () => {
    const party = membersOf(smokeRequest("party-staging", {}));
    expect(party).toHaveLength(5);
    for (const [i, m] of party.entries()) {
      expect([m.character, m.level]).toEqual([m.character, 20]);
      expect(m.loadout).toBe(LOADOUTS[m.loadout.id as (typeof LOADOUT_IDS)[number]]);
      expect(m.spot).toEqual(partySpot(SCENARIOS["moonbrook-mine"] as Scenario, i));
    }
  });

  for (const d of Object.values(PARTY_DUNGEONS)) {
    test(`--scenario ${d.scenario}: every member at ${d.level}, on its own spot, with the loadout at that level`, () => {
      const party = membersOf(smokeRequest("party-staging", {}, partyDungeon(d.scenario)));
      expect(party).toHaveLength(d.raid ? 10 : 5);
      for (const [i, m] of party.entries()) {
        expect(m.level).toBe(d.level);
        const member = m.member as (typeof LOADOUT_IDS)[number];
        const want = d.level === 80 ? RAID_LOADOUTS[m.loadout.id as RaidLoadoutId] : isBracketLevel(d.level) ? BRACKET_LOADOUTS[d.level][member] : loadoutAt(LOADOUTS[member], d.level);
        expect(m.loadout).toEqual(want);
        expect(m.spot).toEqual(partySpot(SCENARIOS[d.scenario] as Scenario, i));
      }
    });
  }

  test("the arguments: the smoke's switches and --scenario, the Deadmines' when none is named, anything else refused with the usage", () => {
    const none = partySmokeArgs("party-staging", [], ["--keep", "--recheck"]);
    expect([[...none.switches], none.scenario, none.dungeon]).toEqual([[], undefined, partyDungeon()]);
    const some = partySmokeArgs("party-staging", ["--keep", "--scenario", "stormwind-stockade"], ["--keep", "--recheck"]);
    expect([[...some.switches], some.scenario, some.dungeon.level]).toEqual([["--keep"], "stormwind-stockade", 24]);
    expect(() => partySmokeArgs("party-entry", ["--recheck"], ["--staged", "--keep"])).toThrow(
      "unknown argument --recheck; usage: party-entry [--staged] [--keep] [--scenario <name>]",
    );
    expect(() => partySmokeArgs("party-staging", ["--scenario"], ["--keep"])).toThrow(/^--scenario needs a name; usage: party-staging/);
    expect(() => partySmokeArgs("party-staging", ["--scenario", "--keep"], ["--keep"])).toThrow(/^--scenario needs a name/);
    expect(() => partySmokeArgs("party-staging", ["--scenario", "nowhere"], ["--keep"])).toThrow(/no party dungeon for scenario 'nowhere'/);
  });

  test("a raid's smoke party is its ten on EVAL01..EVAL10, or ten named accounts, and never five", () => {
    const raid = partyDungeon("dustwallow-lair");
    const req = smokeRequest("party-staging", {}, raid);
    expect(req.members.map((m) => m.account)).toEqual(Array.from({ length: 10 }, (_, i) => `EVAL${String(i + 1).padStart(2, "0")}`));
    expect(req.members.every((m) => m.spec !== undefined)).toBe(true);
    expect(() => smokeRequest("party-staging", { MODULE_PARTY_ACCOUNTS: "PARTY1,PARTY2,PARTY3,PARTY4,PARTY5" }, raid)).toThrow(/names 5 accounts; a raid is 10/);
    expect([raid.instanceMap, raid.entrance.map, raid.raid]).toEqual([249, 1, true]);
  });
});

describe("a staged member at rest at login", () => {
  const hp = (current: number, max = 18324) => ({ current, max });
  test("full health and mana or energy, no rage or runic power, is rested", () => {
    expect(notRested(hp(18324), { current: 9000, max: 9000 }, 0)).toEqual([]);
    expect(notRested(hp(18324), { current: 100, max: 100 }, 3)).toEqual([]);
    expect(notRested(hp(18324), { current: 0, max: 1000 }, 1)).toEqual([]);
    expect(notRested(hp(18324), { current: 0, max: 1000 }, 6)).toEqual([]);
  });

  test("names every gauge off its resting value, with both numbers", () => {
    expect(notRested(hp(10934), { current: 4000, max: 9000 }, 0)).toEqual(["health 10934/18324", "mana 4000/9000"]);
    expect(notRested(hp(18324), { current: 60, max: 100 }, 3)).toEqual(["energy 60/100"]);
    expect(notRested(hp(12742, 33551), { current: 950, max: 1000 }, 1)).toEqual(["health 12742/33551", "rage 950/1000, expected 0"]);
    expect(notRested(hp(18324), { current: 300, max: 1000 }, 6)).toEqual(["runic power 300/1000, expected 0"]);
  });
});

describe("a staged member's riding at login", () => {
  const skills = (value: number, max = value) => (id: number) => (id === 762 ? { value, max } : undefined);
  test("at 80: riding 300 and the top rank, Cold Weather Flying and both mounts in the spellbook; the lower ranks are not asked for", () => {
    const tank = RAID_LOADOUTS.protwarrior;
    expect(ridingProblems(tank, skills(300), new Set([34091, 54197, 23229, 32242]))).toEqual([]);
    expect(ridingProblems(tank, skills(150, 300), new Set([34091, 23229, 32242]))).toEqual(["riding (skill 762) is 150/300, expected 300/300", "spells 54197 are not in the spellbook"]);
    expect(ridingProblems(tank, () => undefined, new Set())).toEqual(["riding (skill 762) is missing, expected 300/300", "spells 34091, 54197, 23229, 32242 are not in the spellbook"]);
  });

  test("at 70 riding 225 with no Cold Weather Flying, and nothing at all below 70 or at 20", () => {
    expect(ridingProblems(BRACKET_LOADOUTS[70].paladin, skills(225), new Set([34090, 23238, 32235]))).toEqual([]);
    expect(ridingProblems(BRACKET_LOADOUTS[65].paladin, () => undefined, new Set())).toEqual([]);
    expect(ridingProblems(LOADOUTS.tank, () => undefined, new Set())).toEqual([]);
  });
});

describe("the walk out of a party smoke's dungeon", () => {
  type P = { x: number; y: number; z: number };
  /** A client whose moves answer in turn from `answers`, standing at `at`, recording each point it is asked to move to. */
  function client(at: P, answers: Record<string, unknown>[]) {
    const asked: P[] = [];
    const c = {
      state: { self: { position: { value: at } } },
      moveTo: async (p: P) => {
        asked.push(p);
        return answers.shift()!;
      },
    } as unknown as WrathClient;
    return { c, asked };
  }
  const here = { x: 2592.6, y: 1107.5, z: 51.3 };
  const exit = { id: 444, x: 2593.9, y: 1124.6, z: 56.2 };
  const reached = { x: 2593.9, y: 1119.2, z: 50.3 };

  test("a centre the mesh does not reach: one more move, of where it got, which the trigger transfers", async () => {
    const { c, asked } = client(here, [
      { ok: false, status: "path_incomplete", reachedPos: reached },
      { ok: true, status: "transferred", to: { map: 1, x: -4658, y: -2526, z: 81 } },
    ]);
    const lines: string[] = [];
    const r = await walkOut(c, exit, (l) => lines.push(l));
    expect(asked).toEqual([exit, reached]);
    expect(r).toMatchObject({ ok: true, status: "transferred", to: { map: 1 } });
    expect(lines.at(-1)).toContain("then to where the mesh got, (2593.9, 1119.2, 50.3): transferred to map 1");
  });

  test("the follow-up's own verdict when it does not transfer, and no follow-up for any other verdict", async () => {
    const short = client(here, [
      { ok: false, status: "path_incomplete", reachedPos: reached },
      { ok: true, status: "arrived" },
    ]);
    expect(await walkOut(short.c, exit, () => {})).toMatchObject({ status: "arrived" });
    const off = client(here, [{ ok: false, status: "target_off_mesh", nearest: null }]);
    expect(await walkOut(off.c, exit, () => {})).toMatchObject({ status: "target_off_mesh" });
    expect(off.asked).toEqual([exit]);
    const bare = client(here, [{ ok: false, status: "path_incomplete" }]);
    expect(await walkOut(bare.c, exit, () => {})).toMatchObject({ status: "path_incomplete" });
    expect(bare.asked).toHaveLength(1);
    const through = client(here, [{ ok: true, status: "transferred", to: { map: 1 } }]);
    expect(await walkOut(through.c, exit, () => {})).toMatchObject({ status: "transferred" });
    expect(through.asked).toHaveLength(1);
  });
});
