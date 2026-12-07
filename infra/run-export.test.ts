/**
 * The run export over the dashboard shots' fixture runs tree: the rows the
 * public site's handle serves, in the contract's shape (docs/RUN-EXPORT.md),
 * the dungeon fields the board's own, and nothing the public site withholds.
 *
 * No network, no `data/`, no credentials, no config store.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createApi } from "../viewer/api";
import type { ResultsResponse } from "../viewer/api-types";
import type { DungeonsResponse } from "../viewer/api-types-evals";
import { DUNGEON_SOLO_CLEARED_RUN, DUNGEON_SOLO_RUN, E90_RUN, FANOUT_LIVE_RUN, FANOUT_RUN, FREEPLAY_RUN, LIVE_RUN, REFERENCE_RUN, writeFixture } from "./shots/fixture";
import { exportRuns, exportSeries, parseArgs, parseWhen, RUN_SCHEMA, scanRows, SERIES_SCHEMA, type RunExportRow, type ExportSource } from "./run-export";
import { tempDirs } from "./temp-dirs";

const tempDir = tempDirs();
let src: ExportSource;
let rows: RunExportRow[];

beforeAll(async () => {
  delete process.env["CLICKHOUSE_URL"];
  const runsDir = tempDir("wb-run-export-");
  await writeFixture(runsDir).ready;
  // A store that does not exist: the roster entry is null, as on a fresh clone.
  src = { runsDir, configDbPath: join(runsDir, "no-config.sqlite") };
  rows = await exportRuns(src);
}, 60_000);

/** The keys of an object, nested ones as dotted paths, down to the contract's leaves. */
function keysOf(v: unknown, prefix = ""): string[] {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return [prefix];
  return Object.entries(v as Record<string, unknown>).flatMap(([k, x]) => {
    const p = prefix === "" ? k : `${prefix}.${k}`;
    // The nullable blocks are leaves when null; their shape is checked where they are set.
    if (x === null && ["campaign", "cost", "tokens", "score.dungeon"].includes(p)) return [p];
    return keysOf(x, p);
  });
}

describe("export runs", () => {
  test("every row has the schema and the same keys, levelling and dungeon alike", () => {
    expect(rows.length).toBeGreaterThan(10);
    const shape = (r: RunExportRow): string[] => keysOf({ ...r, campaign: null, cost: null, tokens: null, score: { ...r.score, dungeon: null } }).sort();
    const first = shape(rows[0]!);
    for (const r of rows) {
      expect(r.schema).toBe(RUN_SCHEMA);
      expect({ runId: r.runId, keys: shape(r) }).toEqual({ runId: r.runId, keys: first });
    }
    expect(first).toEqual(
      [
        "schema", "runId",
        "model.id", "model.canonical", "model.served", "model.roster", "model.effort", "model.compactWindow", "model.driver", "model.billing",
        "harness.tag", "harness.series", "harness.build", "harness.loop", "harness.yield", "harness.wiki",
        "episode.id", "episode.source", "episode.override",
        "campaign", "extra", "startedAt", "endedAt", "durationMs", "activeMs", "status", "verdict",
        "counted", "uncountedReason", "unscored",
        "score.kind", "score.level", "score.xp", "score.money", "score.dungeon",
        "cost", "tokens", "turns", "modelResponses", "toolCalls",
      ].sort(),
    );
  });

  test("rows are the public listing: no scripted reference, no probe fan-out run", () => {
    const ids = rows.map((r) => r.runId);
    for (const id of [E90_RUN, FREEPLAY_RUN, DUNGEON_SOLO_RUN, DUNGEON_SOLO_CLEARED_RUN, LIVE_RUN]) expect(ids).toContain(id);
    for (const id of [REFERENCE_RUN, FANOUT_RUN, FANOUT_LIVE_RUN]) expect(ids).not.toContain(id);
  });

  test("the tree it is pointed at, whatever CLICKHOUSE_URL says", async () => {
    process.env["CLICKHOUSE_URL"] = "http://127.0.0.1:1";
    try {
      // A live run's active time moves with the clock; everything else is the same row.
      const steady = (rs: RunExportRow[]) => rs.map((r) => (r.status === "live" ? { ...r, activeMs: null } : r));
      expect(steady(await exportRuns(src))).toEqual(steady(rows));
    } finally {
      delete process.env["CLICKHOUSE_URL"];
    }
  }, 60_000);

  test("oldest first, run id breaking a tie", () => {
    const started = rows.map((r) => (r.startedAt === null ? Number.POSITIVE_INFINITY : Date.parse(r.startedAt)));
    for (let i = 1; i < started.length; i++) expect(started[i]! >= started[i - 1]!).toBe(true);
  });

  test("no character name, race, class or map reaches a row, though the private rows carry them", async () => {
    const api = createApi({ runsDir: src.runsDir, tilesDir: join(src.runsDir, "no-tiles"), moduleUrl: "http://127.0.0.1:1", configDbPath: src.configDbPath! });
    const priv = (await (await api(new Request("http://x/api/results?episode=all&includeOverrides=1"))).json()) as ResultsResponse;
    const names = [...new Set(priv.runs.map((r) => r.character).filter((c): c is string => typeof c === "string" && c.length > 0))];
    expect(names.length).toBeGreaterThan(0);
    const text = rows.map((r) => JSON.stringify(r)).join("\n");
    for (const name of names) expect({ name, named: text.includes(`"${name}"`) }).toEqual({ name, named: false });
    for (const key of ['"character"', '"race"', '"class"', '"maps"', '"characterLabel"']) expect(text).not.toContain(key);
  }, 60_000);

  test("a levelling run reads level, xp and money; a freeplay run is not counted, with the viewer's reason", () => {
    const e90 = rows.find((r) => r.runId === E90_RUN)!;
    expect(e90.score.kind).toBe("level");
    expect(e90.score.dungeon).toBeNull();
    expect(e90.counted).toBe(true);
    expect(e90.uncountedReason).toBeNull();
    expect(typeof e90.score.level).toBe("number");
    const free = rows.find((r) => r.runId === FREEPLAY_RUN)!;
    expect(free.counted).toBe(false);
    expect(free.uncountedReason).toBe(free.unscored);
    expect(free.uncountedReason).toContain("freeplay");
    const live = rows.find((r) => r.runId === LIVE_RUN)!;
    expect(live.status).toBe("live");
    expect(live.durationMs).toBeNull();
    expect(live.counted).toBe(false);
  });

  test("a dungeon run carries its attempt, and the board's best attempt agrees with it", async () => {
    const cleared = rows.find((r) => r.runId === DUNGEON_SOLO_CLEARED_RUN)!;
    const failed = rows.find((r) => r.runId === DUNGEON_SOLO_RUN)!;
    expect(cleared.score.kind).toBe("dungeon");
    expect(cleared.score.dungeon!.cleared).toBe(true);
    expect(cleared.score.dungeon!.bosses).toBe(cleared.score.dungeon!.routeBosses);
    expect(typeof cleared.score.dungeon!.timeToClearMs).toBe("number");
    expect(failed.score.dungeon!.cleared).toBe(false);
    expect(failed.score.dungeon!.timeToClearMs).toBeNull();
    const api = createApi({ runsDir: src.runsDir, tilesDir: join(src.runsDir, "no-tiles"), publicMode: true, moduleUrl: "http://127.0.0.1:1", configDbPath: src.configDbPath! });
    const board = (await (await api(new Request("http://x/api/dungeons"))).json()) as DungeonsResponse;
    for (const row of board.boards.find((b) => b.episode === "deadmines-solo")!.rows) {
      for (const id of row.best.runIds) {
        const d = rows.find((r) => r.runId === id)!.score.dungeon!;
        expect({ id, cleared: d.cleared, bosses: d.bossEntries, clear: d.timeToClearMs, last: d.lastBossMs, stop: d.stoppedOnEntry, low: d.stoppedOnLowestPct, deaths: d.deaths, wipes: d.wipes, counted: d.attemptCounted }).toEqual({
          id,
          cleared: row.best.cleared,
          bosses: row.best.bosses,
          clear: row.best.timeToClearMs,
          last: row.best.lastBossMs,
          stop: row.best.stoppedOn?.entry ?? null,
          low: row.best.stoppedOn?.lowestPct ?? null,
          deaths: row.best.deaths,
          wipes: row.best.wipes,
          counted: row.best.counted,
        });
      }
    }
  }, 60_000);

  test("a party's members share one attempt, and the five-agent id, with no table, counts none of them", () => {
    const party = rows.filter((r) => r.score.dungeon?.party != null);
    expect(party.length).toBeGreaterThan(1);
    for (const r of party) {
      expect({ runId: r.runId, episode: r.episode.id, counted: r.counted, reason: r.uncountedReason }).toEqual({
        runId: r.runId,
        episode: "deadmines",
        counted: false,
        reason: "no board for this episode",
      });
    }
    // The attempt is still derived, so its own verdict stays readable.
    expect(party.every((r) => typeof r.score.dungeon!.attemptCounted === "boolean")).toBe(true);
    const ids = party[0]!.score.dungeon!.attemptRunIds;
    for (const r of party.filter((x) => x.score.dungeon!.party === party[0]!.score.dungeon!.party)) {
      expect(r.score.dungeon!.attemptRunIds).toEqual(ids);
      expect(ids).toContain(r.runId);
    }
  });

  test("filters: model, episode, series and the start window", async () => {
    const e90 = rows.find((r) => r.runId === E90_RUN)!;
    const byModel = await exportRuns(src, { model: e90.model.id!.toUpperCase() });
    expect(byModel.length).toBeGreaterThan(0);
    for (const r of byModel) expect([r.model.id, r.model.canonical]).toContain(e90.model.id);
    const byEpisode = await exportRuns(src, { episode: "deadmines-solo" });
    expect(byEpisode.map((r) => r.episode.id)).toEqual(byEpisode.map(() => "deadmines-solo"));
    expect(byEpisode.length).toBe(rows.filter((r) => r.episode.id === "deadmines-solo").length);
    const series = e90.harness.series!;
    const bySeries = await exportRuns(src, { series });
    expect(bySeries.every((r) => r.harness.series === series)).toBe(true);
    const at = Date.parse(e90.startedAt!);
    const since = await exportRuns(src, { since: at });
    const until = await exportRuns(src, { until: at });
    expect(since.every((r) => Date.parse(r.startedAt!) >= at)).toBe(true);
    expect(until.every((r) => Date.parse(r.startedAt!) < at)).toBe(true);
    expect(since.length + until.length).toBe(rows.filter((r) => r.startedAt !== null).length);
  }, 60_000);
});

describe("export series", () => {
  test("level and xp at each change, on the wall clock and the active clock", async () => {
    const points = (await exportSeries(src, E90_RUN))!;
    expect(points.length).toBeGreaterThan(1);
    for (const p of points) {
      expect(p.schema).toBe(SERIES_SCHEMA);
      expect(p.runId).toBe(E90_RUN);
      expect(Object.keys(p).sort()).toEqual(["activeMs", "elapsedMs", "level", "runId", "schema", "ts", "xp"]);
    }
    for (let i = 1; i < points.length; i++) {
      expect(points[i]!.elapsedMs! >= points[i - 1]!.elapsedMs!).toBe(true);
      expect([points[i]!.level, points[i]!.xp]).not.toEqual([points[i - 1]!.level, points[i - 1]!.xp]);
    }
    const last = points[points.length - 1]!;
    expect(last.level).toBe(rows.find((r) => r.runId === E90_RUN)!.score.level);
  }, 60_000);

  test("a run the public site withholds has no series", async () => {
    expect(await exportSeries(src, REFERENCE_RUN)).toBeNull();
    expect(await exportSeries(src, FANOUT_RUN)).toBeNull();
  }, 60_000);
});

describe("the CLI", () => {
  test("arguments", () => {
    const env = { WRATHBENCH_RUNS_DIR: "/runs" };
    expect(parseArgs(["runs", "--episode", "e90", "--series", "0.5", "--since", "2026-11-01", "--model", "m"], env)).toMatchObject({
      command: "runs",
      runsDir: "/runs",
      filter: { episode: "e90", series: "0.5", since: Date.parse("2026-11-01"), model: "m" },
    });
    expect(parseArgs(["series", "a", "b"], env)).toMatchObject({ command: "series", runIds: ["a", "b"] });
    expect(parseArgs([], env)).toHaveProperty("error");
    expect(parseArgs(["runs", "--episode", "e45"], env)).toHaveProperty("error");
    expect(parseArgs(["runs", "--series", "0"], env)).toHaveProperty("error");
    expect(parseArgs(["runs", "--since", "yesterday"], env)).toHaveProperty("error");
    expect(parseArgs(["runs", "stray"], env)).toHaveProperty("error");
    expect(parseArgs(["series"], env)).toHaveProperty("error");
    expect(parseArgs(["series", "a", "--episode", "e90"], env)).toHaveProperty("error");
    expect(parseWhen("1790000000000")).toBe(1_790_000_000_000);
  });

  test("the scan refuses a row carrying a path or this process's credential", () => {
    expect(scanRows(rows, {})).toEqual([]);
    expect(scanRows([{ ...rows[0]!, verdict: "/home/someone/data/runs/x" }], {}).length).toBeGreaterThan(0);
    // Built at run time, as eee-export.test.ts builds its own: a literal of the shape trips push protection.
    const secret = "sk-or-v1-" + "a".repeat(64);
    expect(scanRows([{ ...rows[0]!, verdict: secret }], { OPENROUTER_API_KEY: secret }).length).toBeGreaterThan(0);
  });
});
