/**
 * The dungeon board on either handle: a table per one-agent eval, the
 * Deadmines eval `deadmines-solo` and the raids `onyxia-solo` and
 * `naxxramas-solo`, with their runs, since such an attempt is the fan-out
 * run a public handle publishes (operator delegated, 2026-11-15). The
 * five-agent `deadmines` has no table and is named on neither About nor a
 * model row: it runs only as a probe campaign for now (operator,
 * 2026-11-15). Such a run's characters' replays are published with it, a
 * track and the closed windows each (operator, 2026-12-09), and nothing else
 * of theirs. Every other fan-out run stays withheld: the shots fixture's
 * probe fan-out runs and their characters are in no public body and come
 * back as withdrawn.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createApi } from "../viewer/api";
import { createRenderer, renderSnapshot } from "../viewer/snapshot";
import { verifyPublication } from "./publish-accept";
import { classifyPath } from "./publish-core";
import type { DungeonsResponse, EpisodesResponse } from "../viewer/api-types-evals";
import { DUNGEON_SOLO_CLEARED_RUN, DUNGEON_SOLO_RUN, FANOUT_LIVE_RUN, FANOUT_RUN, NAXXRAMAS_RUN, NAXXRAMAS_SHORT_RUN, ONYXIA_KILLED_RUN, ONYXIA_SHORT_RUN, ONYXIA_UNREAD_RUN, RAID_RUN, writeFixture } from "./shots/fixture";
import { projectFight, projectTrack, projectTraceSegment, type PublicRunsResponse } from "../viewer/public-projection";
import { fanoutTrackKey, traceSegmentKey } from "../viewer/public-keys";
import { unpackSegs } from "@wrathbench/inspector/codec/trace";
import type { TraceSegment, TrackResponse } from "../viewer/api-types";
import { tempDirs } from "./temp-dirs";

const tempDir = tempDirs();
const SOLO = [DUNGEON_SOLO_RUN, DUNGEON_SOLO_CLEARED_RUN];
/** The raid evals' runs: published like the Deadmines eval's. */
const RAIDS = [ONYXIA_KILLED_RUN, ONYXIA_SHORT_RUN, ONYXIA_UNREAD_RUN, NAXXRAMAS_RUN, NAXXRAMAS_SHORT_RUN];
const PUBLISHED = [...SOLO, ...RAIDS];
const PROBES = [FANOUT_RUN, FANOUT_LIVE_RUN];

let runsDir: string;
const handle = (publicMode: boolean) => createApi({ runsDir, tilesDir: join(runsDir, "no-tiles"), publicMode, moduleUrl: "http://127.0.0.1:1" } as Parameters<typeof createApi>[0]);
const get = async (publicMode: boolean, path: string): Promise<Response> => await handle(publicMode)(new Request(`http://x${path}`));

beforeAll(async () => {
  delete process.env["CLICKHOUSE_URL"];
  runsDir = tempDir("wb-dungeons-");
  await writeFixture(runsDir).ready;
}, 60_000);

describe("/api/dungeons", () => {
  test("either handle serves a table per one-agent eval, each with its runs", async () => {
    for (const publicMode of [false, true]) {
      const body = (await (await get(publicMode, "/api/dungeons")).json()) as DungeonsResponse;
      expect({ publicMode, boards: body.boards.map((b) => [b.episode, b.rows.length]) }).toEqual({
        publicMode,
        boards: [
          ["deadmines-solo", 2],
          ["onyxia-solo", 3],
          ["naxxramas-solo", 2],
        ],
      });
      const solo = JSON.stringify(body.boards.find((b) => b.episode === "deadmines-solo"));
      for (const id of SOLO) expect({ publicMode, id, named: solo.includes(`"${id}"`) }).toEqual({ publicMode, id, named: true });
      // Onyxia: the kill first, then the attempt that brought her lowest, then the one no client read her in; Naxxramas: the clear, then 12 of its 15.
      const best = (ep: string) => body.boards.find((b) => b.episode === ep)!.rows.map((r) => ({ runIds: r.best.runIds, cleared: r.best.cleared, bosses: r.best.bosses.length, low: r.best.stoppedOn?.lowestPct ?? null }));
      expect(best("onyxia-solo")).toEqual([
        { runIds: [ONYXIA_KILLED_RUN], cleared: true, bosses: 1, low: null },
        // The pull sinks toward 31% and its last reading is 32%.
        { runIds: [ONYXIA_SHORT_RUN], cleared: false, bosses: 0, low: 32 },
        { runIds: [ONYXIA_UNREAD_RUN], cleared: false, bosses: 0, low: null },
      ]);
      expect(best("naxxramas-solo").map((r) => [r.runIds[0], r.cleared, r.bosses])).toEqual([
        [NAXXRAMAS_RUN, true, 15],
        [NAXXRAMAS_SHORT_RUN, false, 9],
      ]);
    }
  }, 60_000);
});

describe("the one fan-out exception, on a public handle", () => {
  test("the solo runs are listed and served; the probe fan-out runs are not", async () => {
    for (const route of ["/api/runs", "/api/results?episode=all&includeOverrides=1", "/api/results?episode=deadmines-solo"]) {
      const text = await (await get(true, route)).text();
      for (const id of route.endsWith("deadmines-solo") ? SOLO : PUBLISHED) expect({ route, id, named: text.includes(`"${id}"`) }).toEqual({ route, id, named: true });
      for (const id of PROBES) expect({ route, id, named: text.includes(id) }).toEqual({ route, id, named: false });
    }
    for (const route of ["/api/positions", "/api/fleet", "/api/dungeons", "/api/episodes", "/api/models", "/api/campaigns"]) {
      const text = await (await get(true, route)).text();
      for (const id of PROBES) expect({ route, id, named: text.includes(id) }).toEqual({ route, id, named: false });
    }
    for (const id of PUBLISHED) expect({ id, status: (await get(true, `/api/run/${id}`)).status }).toEqual({ id, status: 200 });
    for (const id of PROBES) {
      for (const rest of ["", "/track", "/entries?limit=10"]) {
        expect({ id, rest, status: (await get(true, `/api/run/${id}${rest}`)).status }).toEqual({ id, rest, status: 404 });
      }
    }
    const withdrawn = await handle(true).unpublishedRuns();
    for (const id of PROBES) expect(withdrawn).toContain(id);
    for (const id of PUBLISHED) expect(withdrawn).not.toContain(id);
  }, 60_000);

  test("a solo run's public detail names no character session and no account", async () => {
    for (const id of PUBLISHED) {
      const text = await (await get(true, `/api/run/${id}`)).text();
      const detail = JSON.parse(text) as Record<string, unknown>;
      expect({ id, fanout: "fanout" in detail, lead: "fanoutLead" in detail }).toEqual({ id, fanout: false, lead: false });
      expect(text).not.toContain(`${id}~`);
      expect(text).not.toMatch(/"FIXTURE\d+"/);
      expect(text).not.toContain("fixture-token");
    }
  }, 60_000);

  test("About lists the Deadmines eval and not the five-agent id; the private list has both", async () => {
    const ids = async (publicMode: boolean) => ((await (await get(publicMode, "/api/episodes")).json()) as EpisodesResponse).episodes.map((e) => e.id);
    expect(await ids(true)).toContain("deadmines-solo");
    expect(await ids(true)).toContain("onyxia-solo");
    expect(await ids(true)).toContain("naxxramas-solo");
    expect(await ids(true)).not.toContain("deadmines");
    expect(await ids(false)).toContain("deadmines");
  }, 60_000);
});

describe("a publisher pass over the fixture", () => {
  test("publishes the solo runs and the board, withdraws the probe fan-out runs, and site verify finds nothing", async () => {
    const res = await renderSnapshot({ runsDir, fanoutPassBytes: Number.POSITIVE_INFINITY }); // every run in one pass: the share is tested below
    const objects = new Map(res.artifacts.map((a) => [a.path, a.body]));
    // A clip's video and poster are streamed beside the bodies; site verify only looks them up.
    const media = new Set((res.media ?? []).map((m) => m.path));
    for (const id of PUBLISHED) expect({ id, published: [...objects.keys()].some((k) => k.startsWith(`v1/run/${id}/`)) }).toEqual({ id, published: true });
    for (const id of PROBES) {
      expect(res.withdrawn).toContain(id);
      for (const [key, body] of objects) expect({ key, id, named: key.includes(id) || body.includes(id) }).toEqual({ key, id, named: false });
    }
    for (const id of PUBLISHED) expect(res.withdrawn).not.toContain(id);
    // The one-agent evals' grant (FIXTURE2-10 are in no other run's config) is
    // in the raw files and in no published body, and the characters' session
    // ids are in their run's replay alone: its track and theirs, and their windows.
    for (const [key, body] of objects) {
      const replay = /\/track\.json$/.test(key) || classifyPath(key).kind === "trace";
      expect({ key, grant: /FIXTURE([2-9]|10)/.test(body), token: body.includes("fixture-token"), session: !replay && PUBLISHED.some((id) => body.includes(`${id}~`)) }).toEqual({ key, grant: false, token: false, session: false });
    }
    // Every character of every published fan-out run: listed by its run's track, its own track beside it, and every window that lists.
    const runs = JSON.parse(objects.get(res.snap["runs.json"]!)!) as PublicRunsResponse;
    const fights = new Set<string>();
    for (const id of PUBLISHED) {
      const row = runs.runs.find((r) => r.runId === id)!;
      const track = JSON.parse(objects.get(row.snapshot!.track)!) as TrackResponse;
      const names = (track.fanout ?? []).map((c) => c.character);
      expect({ id, characters: names.length }).toEqual({ id, characters: id.startsWith("fixture-dm-solo") ? 5 : 10 });
      for (const c of track.fanout ?? []) {
        expect(c.id).toBe(`${id}~${c.character}`);
        const body = objects.get(fanoutTrackKey(row.snapshot!.track, c.character));
        expect({ id: c.id, track: body !== undefined }).toEqual({ id: c.id, track: true });
        const own = JSON.parse(body!) as TrackResponse;
        expect({ id: c.id, runId: own.runId, name: own.characterName, points: own.points.length > 0 }).toEqual({ id: c.id, runId: c.id, name: c.character, points: true });
        // Its part in the boss fights, as numbers (operator, 2026-12-11): what the projection keeps of it, unchanged by another.
        if (own.fight !== undefined) expect({ id: c.id, fight: projectFight(own.fight) }).toEqual({ id: c.id, fight: own.fight });
        if (own.fight !== undefined) fights.add(id);
        const windows = own.trace === undefined ? [] : unpackSegs(own.trace.segs, own.trace.segMs);
        expect({ id: c.id, windows: windows.length > 0 }).toEqual({ id: c.id, windows: true });
        for (const t0 of windows) expect({ id: c.id, t0, there: objects.has(traceSegmentKey(c.id, t0)) }).toEqual({ id: c.id, t0, there: true });
      }
    }
    // Every raid run's replay has its boss fights.
    expect(RAIDS.filter((id) => !fights.has(id))).toEqual([]);
    // A probe's characters: no key and no body names one.
    for (const [key, body] of objects) for (const id of [...PROBES, RAID_RUN]) expect({ key, named: key.includes(`${id}~`) || body.includes(`${id}~`) }).toEqual({ key, named: false });
    const dungeons = JSON.parse(objects.get(res.snap["dungeons.json"]!)!) as DungeonsResponse;
    expect(dungeons.boards.map((b) => b.episode)).toEqual(["deadmines-solo", "onyxia-solo", "naxxramas-solo"]);
    const episodes = JSON.parse(objects.get(res.snap["episodes.json"]!)!) as EpisodesResponse;
    expect(episodes.episodes.map((e) => e.id).filter((id) => id.startsWith("deadmines"))).toEqual(["deadmines-solo"]);
    const report = await verifyPublication({ get: async (key) => objects.get(key) ?? (media.has(key) ? "" : null) });
    expect(report.findings).toEqual([]);
    expect(report.missing).toEqual([]);
    expect(report.objects).toBeGreaterThan(50);
    // dungeons.json is re-projected too: a field the projection does not name is drift.
    const key = res.snap["dungeons.json"]!;
    const smuggled = JSON.parse(objects.get(key)!) as { boards: Record<string, unknown>[] };
    smuggled.boards[0]!["accounts"] = ["FIXTURE1"];
    const drifted = await verifyPublication({ get: async (k) => (k === key ? JSON.stringify(smuggled) : (objects.get(k) ?? (media.has(k) ? "" : null))) });
    expect(drifted.findings.some((f) => f.kind === "projection-drift" && f.key === key)).toBe(true);
  }, 120_000);
});

describe("a fan-out character on a public handle", () => {
  test("a published run's character is served, its class, windows and fight with it; a probe's is not served at all", async () => {
    const id = `${RAID_RUN}~Healraidb`;
    const track = (await (await get(false, `/api/run/${id}/track`)).json()) as TrackResponse;
    expect(track.class).toBe(5);
    for (const rest of ["/track", "/trace"]) expect({ rest, status: (await get(true, `/api/run/${id}${rest}`)).status }).toEqual({ rest, status: 404 });
    const window = unpackSegs(track.trace!.segs, track.trace!.segMs)[0]!;
    expect((await get(true, `/api/run/${id}/trace/${window}`)).status).toBe(404);
    // A probe's characters through the parent's track: none on a public handle, since the parent is not served.
    expect((await get(true, `/api/run/${RAID_RUN}/track`)).status).toBe(404);

    const run = (await (await get(true, `/api/run/${ONYXIA_KILLED_RUN}/track`)).json()) as TrackResponse;
    expect(run.points).toEqual([]);
    expect(run.fanout?.length).toBe(10);
    const first = run.fanout![0]!;
    const pub = (await (await get(true, `/api/run/${first.id}/track`)).json()) as TrackResponse;
    const priv = (await (await get(false, `/api/run/${first.id}/track`)).json()) as TrackResponse;
    expect({ runId: pub.runId, class: typeof pub.class, fight: "fight" in pub, privateFight: "fight" in priv }).toEqual({ runId: first.id, class: "number", fight: true, privateFight: true });
    expect(pub).toEqual(projectTrack(priv));
    const t0 = unpackSegs(pub.trace!.segs, pub.trace!.segMs)[0]!;
    const seg = await get(true, `/api/run/${first.id}/trace/${t0}`);
    expect(seg.status).toBe(200);
    const body = (await seg.json()) as TraceSegment;
    const raw = (await (await get(false, `/api/run/${first.id}/trace/${t0}`)).json()) as TraceSegment;
    // The window crosses the same projection a run's own does: the target withheld, the rest as recorded.
    expect(body).toEqual(projectTraceSegment(raw));
  }, 60_000);
});

describe("a published fan-out run's windows, robust and shared out", () => {
  const traceOf = (res: Awaited<ReturnType<typeof renderSnapshot>>, runId: string) =>
    res.artifacts.filter((a) => {
      const c = classifyPath(a.path);
      return c.kind === "trace" && c.runId === runId && c.seg !== runId;
    });

  test("a character's window that is missing or does not read leaves the run incomplete, never without its page, and is published once it reads", async () => {
    const pub = handle(true);
    const run = (await (await get(true, `/api/run/${ONYXIA_KILLED_RUN}/track`)).json()) as TrackResponse;
    const [a, b] = [run.fanout![0]!, run.fanout![1]!];
    const windowsOf = async (id: string): Promise<number[]> => {
      const t = (await (await get(true, `/api/run/${id}/track`)).json()) as TrackResponse;
      return unpackSegs(t.trace!.segs, t.trace!.segMs);
    };
    const [broken, gone] = [(await windowsOf(a.id))[0]!, (await windowsOf(b.id))[0]!];
    let failing = true;
    const api = async (req: Request): Promise<Response> => {
      const path = new URL(req.url).pathname;
      if (failing && path === `/api/run/${a.id}/trace/${broken}`) return new Response("torn", { status: 500 });
      if (failing && path === `/api/run/${b.id}/trace/${gone}`) return new Response("{}", { status: 404 });
      return await pub(req);
    };
    const segs = new Set<string>();
    const published = { traceSegment: (id: string, t0: number) => segs.has(`${id} ${t0}`) };
    const render = createRenderer({ runsDir, api, fanoutPassBytes: Number.POSITIVE_INFINITY });
    const first = await render(Date.now(), undefined, published);
    const runs = JSON.parse(first.artifacts.find((x) => x.path === first.snap["runs.json"])!.body) as PublicRunsResponse;
    const row = runs.runs.find((r) => r.runId === ONYXIA_KILLED_RUN)!;
    expect(row.snapshot?.track).toBeDefined();
    const trackOf = (res: typeof first, character: string): TrackResponse =>
      JSON.parse(res.artifacts.find((x) => x.path === fanoutTrackKey(row.snapshot!.track, character))!.body) as TrackResponse;
    const listed = (t: TrackResponse): number[] => (t.trace === undefined ? [] : unpackSegs(t.trace.segs, t.trace.segMs));
    expect(listed(trackOf(first, a.character))).not.toContain(broken);
    expect(listed(trackOf(first, b.character))).not.toContain(gone);
    expect(listed(trackOf(first, a.character)).length).toBeGreaterThan(0);
    for (const x of traceOf(first, ONYXIA_KILLED_RUN)) {
      const c = classifyPath(x.path);
      if (c.kind === "trace") segs.add(`${c.seg} ${c.t0}`);
    }
    failing = false;
    const second = await render(Date.now(), undefined, published);
    const paths = traceOf(second, ONYXIA_KILLED_RUN).map((x) => x.path);
    expect(paths.sort()).toEqual([traceSegmentKey(a.id, broken), traceSegmentKey(b.id, gone)].sort());
    const row2 = (JSON.parse(second.artifacts.find((x) => x.path === second.snap["runs.json"])!.body) as PublicRunsResponse).runs.find((r) => r.runId === ONYXIA_KILLED_RUN)!;
    const own = JSON.parse(second.artifacts.find((x) => x.path === fanoutTrackKey(row2.snapshot!.track, a.character))!.body) as TrackResponse;
    expect(listed(own)).toContain(broken);
  }, 120_000);

  test("the pass's share goes to the newest ended run first", async () => {
    const rows = ((await (await get(false, "/api/runs")).json()) as { runs: { runId: string; endedAt: number | null }[] }).runs.filter((r) => PUBLISHED.includes(r.runId));
    const newest = [...rows].sort((x, y) => (y.endedAt ?? 0) - (x.endedAt ?? 0))[0]!.runId;
    const res = await createRenderer({ runsDir, fanoutSegmentBytes: 1, fanoutPassBytes: 1 })(Date.now());
    const withWindows = PUBLISHED.filter((id) => traceOf(res, id).length > 0);
    expect(withWindows).toEqual([newest]);
    expect(traceOf(res, newest).length).toBe(1);
  }, 120_000);

  test("a run published whole gives up its place, so every run fills in, newest ended first, however recently the others ended", async () => {
    const rows = ((await (await get(false, "/api/runs")).json()) as { runs: { runId: string; endedAt: number | null }[] }).runs.filter((r) => PUBLISHED.includes(r.runId));
    const order = [...rows].sort((x, y) => (y.endedAt ?? 0) - (x.endedAt ?? 0) || (x.runId < y.runId ? -1 : 1)).map((r) => r.runId);
    const segs = new Set<string>();
    const published = { traceSegment: (id: string, t0: number) => segs.has(`${id} ${t0}`) };
    // One whole run a pass. The fixture's files are fresh, so no run is ever cold-skipped here.
    const render = createRenderer({ runsDir, fanoutSegmentBytes: 1e9, fanoutPassBytes: 1e9 });
    const filled: string[] = [];
    for (let pass = 0; pass <= order.length; pass++) {
      const res = await render(Date.now(), undefined, published);
      const got = PUBLISHED.filter((id) => traceOf(res, id).length > 0);
      for (const a of res.artifacts) {
        const c = classifyPath(a.path);
        if (c.kind === "trace") segs.add(`${c.seg} ${c.t0}`);
      }
      filled.push(...got);
      if (pass === order.length) expect(got).toEqual([]);
      else expect(got.length).toBe(1);
    }
    expect(filled).toEqual(order);
  }, 300_000);
});

describe("a character whose token the strike cannot name is withheld", () => {
  /** The ten-character Onyxia run alone in a runs directory of its own, its roster as `roster` leaves it. */
  const alone = (roster: (dir: string) => void): string => {
    const dir = tempDir("wb-roster-");
    cpSync(join(runsDir, ONYXIA_KILLED_RUN), join(dir, ONYXIA_KILLED_RUN), { recursive: true });
    roster(join(dir, ONYXIA_KILLED_RUN, "roster.json"));
    return dir;
  };
  const characters = async (dir: string): Promise<{ served: string[]; listed: string[]; published: string[]; page: boolean }> => {
    const h = createApi({ runsDir: dir, tilesDir: join(dir, "no-tiles"), publicMode: true, moduleUrl: "http://127.0.0.1:1" } as Parameters<typeof createApi>[0]);
    const priv = createApi({ runsDir: dir, tilesDir: join(dir, "no-tiles"), publicMode: false, moduleUrl: "http://127.0.0.1:1" } as Parameters<typeof createApi>[0]);
    const all = ((await (await priv(new Request(`http://x/api/run/${ONYXIA_KILLED_RUN}/track`))).json()) as TrackResponse).fanout!;
    expect(all.length).toBe(10);
    const served: string[] = [];
    for (const c of all) {
      // The private handle is unchanged: every character, whatever the roster says.
      expect((await priv(new Request(`http://x/api/run/${c.id}/track`))).status).toBe(200);
      if ((await h(new Request(`http://x/api/run/${c.id}/track`))).status === 200) served.push(c.character);
      else for (const rest of ["/trace", `/trace/${1_760_000_100_000}`]) expect((await h(new Request(`http://x/api/run/${c.id}${rest}`))).status).toBe(404);
    }
    const listed = (((await (await h(new Request(`http://x/api/run/${ONYXIA_KILLED_RUN}/track`))).json()) as TrackResponse).fanout ?? []).map((c) => c.character);
    const res = await renderSnapshot({ runsDir: dir, fanoutPassBytes: Number.POSITIVE_INFINITY });
    const runs = JSON.parse(res.artifacts.find((a) => a.path === res.snap["runs.json"])!.body) as PublicRunsResponse;
    const row = runs.runs.find((r) => r.runId === ONYXIA_KILLED_RUN);
    const track = row?.snapshot?.track === undefined ? null : (JSON.parse(res.artifacts.find((a) => a.path === row.snapshot!.track)!.body) as TrackResponse);
    const published = all.map((c) => c.character).filter((n) => res.artifacts.some((a) => a.path.includes(`/characters/${n}/`) || a.path.startsWith(`v1/run/${ONYXIA_KILLED_RUN}~${n}/`)));
    expect((track?.fanout ?? []).map((c) => c.character)).toEqual(published);
    return { served, listed, published, page: track !== null && row?.snapshot?.detail !== undefined };
  };

  test("no roster, or one that does not read: no character is served or published, and the run's own page still is", async () => {
    for (const [what, roster] of [
      ["missing", (p: string) => rmSync(p)],
      ["malformed", (p: string) => writeFileSync(p, "{ not json")],
    ] as const) {
      const got = await characters(alone(roster));
      expect({ what, ...got }).toEqual({ what, served: [], listed: [], published: [], page: true });
    }
  }, 120_000);

  test("a roster with one token under the floor withholds that character alone; the other nine are published", async () => {
    let short = "";
    const got = await characters(
      alone((p) => {
        const roster = JSON.parse(readFileSync(p, "utf8")) as { character: string; token: string }[];
        short = roster[3]!.character;
        roster[3]!.token = "abc123";
        writeFileSync(p, JSON.stringify(roster));
      }),
    );
    expect(got.page).toBe(true);
    expect(got.served).toHaveLength(9);
    expect(got.served).not.toContain(short);
    expect(got.listed).toEqual(got.served);
    expect(got.published).toEqual(got.served);
  }, 120_000);
});

describe("a published fan-out run's windows, a bounded share a pass", () => {
  test("each pass renders at most the budget's windows, every track lists only what the bucket holds, until every window is there", async () => {
    // The Onyxia run alone in a runs directory of its own: a pass a window, and every pass over the whole fixture took most of a minute.
    const dir = tempDir("wb-share-");
    cpSync(join(runsDir, ONYXIA_KILLED_RUN), join(dir, ONYXIA_KILLED_RUN), { recursive: true });
    const segs = new Set<string>();
    const objectsHeld = new Set<string>();
    const published = { traceSegment: (id: string, t0: number) => segs.has(`${id} ${t0}`), object: (k: string) => objectsHeld.has(k) };
    // One window a pass: the budget is crossed by the first.
    const render = createRenderer({ runsDir: dir, fanoutSegmentBytes: 1 });
    let total = 0;
    let passes = 0;
    for (; passes < 200; passes++) {
      const res = await render(Date.now(), undefined, published);
      const mine = res.artifacts.filter((a) => {
        const c = classifyPath(a.path);
        return c.kind === "trace" && c.runId === ONYXIA_KILLED_RUN;
      });
      expect(mine.length).toBeLessThanOrEqual(1);
      // Every window a character's track lists is in the bucket or in this pass.
      const runs = JSON.parse(res.artifacts.find((a) => a.path === res.snap["runs.json"])!.body) as PublicRunsResponse;
      const row = runs.runs.find((r) => r.runId === ONYXIA_KILLED_RUN)!;
      const track = JSON.parse((res.artifacts.find((a) => a.path === row.snapshot!.track) ?? { body: "null" }).body) as TrackResponse | null;
      for (const a of mine) {
        const c = classifyPath(a.path);
        if (c.kind === "trace") segs.add(`${c.seg} ${c.t0}`);
      }
      for (const a of res.artifacts) objectsHeld.add(a.path);
      if (track !== null) {
        for (const c of track.fanout ?? []) {
          const own = JSON.parse(res.artifacts.find((a) => a.path === fanoutTrackKey(row.snapshot!.track, c.character))!.body) as TrackResponse;
          for (const t0 of own.trace === undefined ? [] : unpackSegs(own.trace.segs, own.trace.segMs)) expect(segs.has(`${c.id} ${t0}`)).toBe(true);
        }
      }
      total += mine.length;
      if (mine.length === 0) break;
    }
    // Every window of every character, one a pass, then a pass with none to add.
    const own = createApi({ runsDir: dir, tilesDir: join(dir, "no-tiles"), publicMode: true, moduleUrl: "http://127.0.0.1:1" } as Parameters<typeof createApi>[0]);
    const ownGet = async (path: string): Promise<Response> => await own(new Request(`http://x${path}`));
    const ids = ((await (await ownGet(`/api/run/${ONYXIA_KILLED_RUN}/track`)).json()) as TrackResponse).fanout!.map((c) => c.id);
    let windows = 0;
    for (const id of ids) {
      const t = (await (await ownGet(`/api/run/${id}/track`)).json()) as TrackResponse;
      windows += t.trace === undefined ? 0 : unpackSegs(t.trace.segs, t.trace.segMs).length;
    }
    expect(windows).toBeGreaterThan(10);
    expect(total).toBe(windows);
    expect(passes).toBe(windows);
  }, 300_000);
});
