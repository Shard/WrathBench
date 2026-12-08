/**
 * The dungeon board on either handle: a table per one-agent eval, the
 * Deadmines eval `deadmines-solo` and the raids `onyxia-solo` and
 * `naxxramas-solo`, with their runs, since such an attempt is the fan-out
 * run a public handle publishes (operator delegated, 2026-11-15). The
 * five-agent `deadmines` has no table and is named on neither About nor a
 * model row: it runs only as a probe campaign for now (operator,
 * 2026-11-15). Every other fan-out run stays withheld: the shots fixture's
 * two probe fan-out runs are in no public body and come back as withdrawn.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createApi } from "../viewer/api";
import { renderSnapshot } from "../viewer/snapshot";
import { verifyPublication } from "./publish-accept";
import type { DungeonsResponse, EpisodesResponse } from "../viewer/api-types-evals";
import { DUNGEON_SOLO_CLEARED_RUN, DUNGEON_SOLO_RUN, FANOUT_LIVE_RUN, FANOUT_RUN, NAXXRAMAS_RUN, NAXXRAMAS_SHORT_RUN, ONYXIA_KILLED_RUN, ONYXIA_SHORT_RUN, ONYXIA_UNREAD_RUN, RAID_RUN, writeFixture } from "./shots/fixture";
import { projectTrack } from "../viewer/public-projection";
import type { TrackResponse } from "../viewer/api-types";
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
    const res = await renderSnapshot({ runsDir });
    const objects = new Map(res.artifacts.map((a) => [a.path, a.body]));
    // A clip's video and poster are streamed beside the bodies; site verify only looks them up.
    const media = new Set((res.media ?? []).map((m) => m.path));
    for (const id of PUBLISHED) expect({ id, published: [...objects.keys()].some((k) => k.startsWith(`v1/run/${id}/`)) }).toEqual({ id, published: true });
    for (const id of PROBES) {
      expect(res.withdrawn).toContain(id);
      for (const [key, body] of objects) expect({ key, id, named: key.includes(id) || body.includes(id) }).toEqual({ key, id, named: false });
    }
    for (const id of PUBLISHED) expect(res.withdrawn).not.toContain(id);
    // The one-agent evals' grant (FIXTURE2-10 are in no other run's config) and
    // the characters' session ids are in the raw files, and in no published body.
    for (const [key, body] of objects) {
      expect({ key, grant: /FIXTURE([2-9]|10)/.test(body), token: body.includes("fixture-token"), session: PUBLISHED.some((id) => body.includes(`${id}~`)) }).toEqual({ key, grant: false, token: false, session: false });
    }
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

describe("a fan-out character's class", () => {
  test("rides its own track on the private handle, and no public body", async () => {
    const id = `${RAID_RUN}~Healraidb`;
    const track = (await (await get(false, `/api/run/${id}/track`)).json()) as TrackResponse;
    expect(track.class).toBe(5);
    expect((await get(true, `/api/run/${id}/track`)).status).toBe(404);
    expect("class" in projectTrack(track)).toBe(false);
  }, 60_000);
});
