/**
 * A live raid on the public map (operator, 2026-12-11): the shots fixture's
 * live `onyxia-solo` attempt, ten characters of one agent, is in a publisher
 * pass's `live.json` under its characters' session ids, every window those
 * name is in the pass, the probe fan-out runs beside it are not, and site
 * verify reads the pass clean.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { renderSnapshot } from "../viewer/snapshot";
import { traceSegmentKey } from "../viewer/public-keys";
import type { PositionsResponse } from "../viewer/api-types";
import { verifyPublication } from "./publish-accept";
import { FANOUT_LIVE_RUN, FANOUT_RUN, ONYXIA_LIVE_RUN, writeFixture, type Fixture } from "./shots/fixture";
import { tempDirs } from "./temp-dirs";

const tempDir = tempDirs();
let runsDir: string;
let fixture: Fixture;

beforeAll(async () => {
  delete process.env["CLICKHOUSE_URL"];
  runsDir = tempDir("wb-live-raid-");
  fixture = writeFixture(runsDir, Date.now(), { liveRaid: true });
  await fixture.ready;
}, 60_000);

describe("a live raid eval in a publisher pass", () => {
  test("live.json carries its ten characters with only windows the pass holds, no probe's, and site verify finds nothing", async () => {
    try {
      const res = await renderSnapshot({ runsDir, fanoutPassBytes: Number.POSITIVE_INFINITY });
      const objects = new Map(res.artifacts.map((a) => [a.path, a.body]));
      const media = new Set((res.media ?? []).map((m) => m.path));
      const live = (JSON.parse(objects.get("v1/live.json")!) as { positions: PositionsResponse }).positions;
      const seats = live.positions.filter((p) => p.runId.startsWith(`${ONYXIA_LIVE_RUN}~`));
      expect(seats.map((p) => p.character).sort()).toEqual(fixture.liveRaid!.characters);
      for (const p of seats) {
        expect({ id: p.runId, map: p.map }).toEqual({ id: p.runId, map: 249 });
        for (const t0 of p.trace?.recent ?? []) expect({ id: p.runId, t0, there: objects.has(traceSegmentKey(p.runId, t0)) }).toEqual({ id: p.runId, t0, there: true });
      }
      expect(seats.some((p) => (p.trace?.recent.length ?? 0) > 0)).toBe(true);
      const text = objects.get("v1/live.json")!;
      for (const id of [FANOUT_RUN, FANOUT_LIVE_RUN]) expect({ id, named: text.includes(id) }).toEqual({ id, named: false });
      expect(text).not.toMatch(/"FIXTURE\d+"/);
      const report = await verifyPublication({ get: async (key) => objects.get(key) ?? (media.has(key) ? "" : null) });
      expect(report.findings).toEqual([]);
      expect(report.missing).toEqual([]);
    } finally {
      fixture.close();
    }
  }, 120_000);
});
