/**
 * The live feed by run: a fan-out run's characters (`<run-id>~<Character>`)
 * are one entry wherever the live map or the homepage counts or lists what is
 * live, so a ten-character raid is one agent, not ten.
 */

import { describe, expect, test } from "bun:test";
import { createRoot, createSignal } from "solid-js";
import type { AgentPosition, TrackResponse } from "../../viewer/api-types";
import { isSeatId, liveGroups, liveRunCount, liveRunMapCounts, runIdOf } from "../src/lib/livegroups";
import { createMapState, replayHrefFor } from "../src/lib/mapstate";

const at = (runId: string, character: string | null, level: number | null, map = 0): AgentPosition => ({
  runId,
  character,
  model: "test/model",
  map,
  x: 0,
  y: 0,
  ts: 1,
  level,
  xp: null,
  money: null,
  questsCompleted: null,
  harnessVersion: null,
});

const RAID = ["Tankraidb", "Healraidd", "Mageraidg", "Rogueraidi", "Priestraidk", "Healraide", "Healraidf", "Mageraidh", "Palaraidj", "Tankraidc"];
const raid = (map = 249): AgentPosition[] => RAID.map((n) => at(`raid-1~${n}`, n, 80, map));
const FEED = [at("solo-1", "Fixturewick", 7), ...raid(), at("solo-2", "Quillara", 12, 1)];

describe("liveGroups", () => {
  test("a fan-out run's characters are one group under the run's id, a run of one its own", () => {
    expect(runIdOf("raid-1~Healraidd")).toBe("raid-1");
    expect(runIdOf("solo-1")).toBe("solo-1");
    expect(isSeatId("raid-1~Healraidd")).toBe(true);
    expect(isSeatId("solo-1")).toBe(false);
    const groups = liveGroups(FEED);
    expect(groups.map((g) => [g.runId, g.seats.length])).toEqual([
      ["raid-1", 10],
      ["solo-2", 1],
      ["solo-1", 1],
    ]);
    // The lead is the list's first: the highest level, then the name.
    expect(groups[0]!.lead.character).toBe("Healraidd");
    expect(groups[0]!.seats.map((p) => p.character)).toEqual([...RAID].sort());
    expect(groups[1]!.lead.runId).toBe("solo-2");
  });

  test("counts are runs: a raid counts once, on each map a character of it stands on", () => {
    expect(liveRunCount(FEED)).toBe(3);
    expect(liveRunMapCounts(FEED)).toEqual([
      [0, 1],
      [1, 1],
      [249, 1],
    ]);
    // Half the raid still outside: once on each map.
    const split = [...raid().slice(0, 5), ...raid(0).slice(5), at("solo-1", "Fixturewick", 7)];
    expect(liveRunMapCounts(split)).toEqual([
      [0, 2],
      [249, 1],
    ]);
  });
});

describe("the live map's state over a raid", () => {
  test("the chips and the pill count runs live, and a replay still counts its pips", () =>
    createRoot((dispose) => {
      const [feed] = createSignal<readonly AgentPosition[]>(FEED);
      const [track] = createSignal<TrackResponse | undefined>(undefined);
      const state = createMapState({ feed, track, pinned: () => null, selectedId: () => null });
      expect(state.count()).toBe(3);
      expect(state.maps()).toEqual([
        [0, 1],
        [1, 1],
        [249, 1],
      ]);
      const [replayFeed] = createSignal<readonly AgentPosition[]>(raid());
      const [group] = createSignal<readonly TrackResponse[] | undefined>([]);
      const replay = createMapState({ feed: replayFeed, track: () => undefined, group, pinned: () => null, selectedId: () => null });
      expect(replay.count()).toBe(10);
      dispose();
    }));

  test("a live character of a fan-out run leads to its run's replay, every character on one clock", () => {
    expect(replayHrefFor(undefined, at("raid-1~Healraidd", "Healraidd", 80))).toBe("/map?run=raid-1");
    expect(replayHrefFor(undefined, at("solo-1", "Fixturewick", 7))).toBe("/map?run=solo-1");
  });
});
