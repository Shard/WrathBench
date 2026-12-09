/**
 * What the viewer keeps between requests, and when it lets go.
 *
 * - Entry indexes (`TrajectoryTail`) are dropped once nobody has asked for a
 *   run in `TAIL_IDLE_MS`, except while an SSE stream is reading one.
 * - A settled run's track is read from the store once and revalidated by
 *   ETag after that. A run that can still change has its track kept under
 *   the store's stamp of its rows, rebuilt when they move, never kept when
 *   it was built off the files, and never stored by a browser. A kept body is
 *   byte for byte what a handle holding nothing builds.
 */

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createApi } from "../api";
import { TAIL_IDLE_MS } from "../api-tails";
import { TRACK_SETTLE_MS } from "../api-run";
import { type RunStore, localRunStore } from "../clickhouse";
import { tempDirs } from "../../runner/test/fixtures/temp-dirs";

const tempDir = tempDirs();

function writeRun(runs: string, id: string, opts: { terminated?: boolean; ageMs?: number; states?: number } = {}): void {
  const dir = join(runs, id);
  mkdirSync(dir, { recursive: true });
  const config = { runId: id, character: "Memo", model: "m" };
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ runId: id, startedAt: 1000, config }));
  const lines: object[] = [
    { ts: 1000, t: "meta", runId: id },
    { ts: 1100, t: "request", turn: 1, promptChars: 400 },
    { ts: 1200, t: "response", turn: 1, message: { role: "assistant", content: "hi" } },
    ...(opts.terminated === true ? [{ ts: 1300, t: "termination", reason: "episode-complete" }] : []),
  ];
  writeFileSync(join(dir, "trajectory.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const db = new Database(join(dir, "run.sqlite"));
  db.run(
    `CREATE TABLE run (run_id TEXT, model TEXT, driver TEXT, shakeout TEXT, harness_version TEXT, started_at INTEGER,
       ended_at INTEGER, termination_reason TEXT, termination_detail TEXT, pause_reason TEXT, config_json TEXT)`,
  );
  db.run(`INSERT INTO run VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [
    id, "m", "openai", null, "harness-test", 1000, opts.terminated === true ? 1300 : null,
    opts.terminated === true ? "episode-complete" : null, null, null, JSON.stringify(config),
  ]);
  db.run(
    `CREATE TABLE state (run_id TEXT, ts INTEGER, level INTEGER, xp INTEGER, map INTEGER, x REAL, y REAL, z REAL,
       event_count INTEGER, last_seq INTEGER, money INTEGER, quests_completed INTEGER, items TEXT)`,
  );
  for (let i = 0; i < (opts.states ?? 3); i++) {
    db.run(`INSERT INTO state VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
      id, 1100 + i * 50, 2, 10 * i, 0, -6240 + i, 380, 385, 1, 1, 5, 0,
      JSON.stringify([{ name: "Hearthstone", count: 1, equipped: false }]),
    ]);
  }
  db.run(
    `CREATE TABLE move (run_id TEXT, ts INTEGER, move_id INTEGER, map INTEGER, x REAL, y REAL, z REAL, target TEXT, status TEXT)`,
  );
  db.run(`INSERT INTO move VALUES (?,?,?,?,?,?,?,?,?)`, [id, 1150, 1, 0, -6200, 390, 385, "Northshire Abbey", "moving"]);
  db.close();
  if (opts.ageMs !== undefined) {
    const t = (Date.now() - opts.ageMs) / 1000;
    for (const f of ["trajectory.jsonl", "run.sqlite", "meta.json"]) utimesSync(join(dir, f), t, t);
  }
}

/** One more state sample, its inventory changed: what a run still being written adds. */
function appendState(runs: string, id: string, ts: number): void {
  const db = new Database(join(runs, id, "run.sqlite"));
  db.run(`INSERT INTO state VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
    id, ts, 3, 0, 0, -6230, 381, 385, 1, 1, 7, 1,
    JSON.stringify([{ name: "Hearthstone", count: 1, equipped: false }, { name: "Linen Cloth", count: 2, equipped: false }]),
  ]);
  db.close();
}

function handleOf(runs: string, store?: RunStore): ReturnType<typeof createApi> {
  return createApi({ runsDir: runs, tilesDir: join(runs, "..", "minimap"), moduleUrl: "http://127.0.0.1:1", ...(store === undefined ? {} : { store }) });
}

/** Run `fn` with `Date.now` under the test's hand, restored whatever happens. */
async function withClock(fn: (advance: (ms: number) => void) => Promise<void>): Promise<void> {
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  try {
    await fn((ms) => {
      clock += ms;
    });
  } finally {
    Date.now = realNow;
  }
}

describe("entry index eviction", () => {
  test("a run nobody has asked for in the idle window is dropped; the one asked for stays", async () => {
    const runs = tempDir("viewer-evict-");
    writeRun(runs, "run-a");
    writeRun(runs, "run-b");
    const handle = handleOf(runs);
    await withClock(async (advance) => {
      await handle(new Request("http://x/api/run/run-a/entries"));
      await handle(new Request("http://x/api/run/run-b/entries"));
      expect(handle.cachedRuns().entries).toBe(2);
      advance(TAIL_IDLE_MS - 1);
      await handle(new Request("http://x/api/run/run-b/entries"));
      expect(handle.cachedRuns().entries).toBe(2);
      advance(2);
      // run-a is past the window, run-b was asked for a moment ago.
      await handle(new Request("http://x/api/info"));
      expect(handle.cachedRuns().entries).toBe(1);
      // An evicted run is read again on its next visit, whole.
      const page = (await (await handle(new Request("http://x/api/run/run-a/entries"))).json()) as { total: number };
      expect(page.total).toBe(3);
    });
  });

  test("a tail an open stream is reading is never dropped, and is released when the stream closes", async () => {
    const runs = tempDir("viewer-evict-pin-");
    writeRun(runs, "run-a");
    writeRun(runs, "run-b");
    const handle = handleOf(runs);
    await withClock(async (advance) => {
      const res = await handle(new Request("http://x/api/run/run-a/stream"));
      const reader = res.body!.getReader();
      await reader.read();
      advance(TAIL_IDLE_MS * 3);
      await handle(new Request("http://x/api/run/run-b/entries"));
      expect(handle.cachedRuns().entries).toBe(2);
      await reader.cancel();
      // Closing restarts its idle clock rather than dropping it on the spot.
      await handle(new Request("http://x/api/info"));
      expect(handle.cachedRuns().entries).toBe(2);
      advance(TAIL_IDLE_MS);
      await handle(new Request("http://x/api/run/run-b/entries"));
      expect(handle.cachedRuns().entries).toBe(1);
    });
  });
});

describe("the track of a settled run", () => {
  function countingStore(runs: string): { store: RunStore; reads: { items: number } } {
    const inner = localRunStore(runs);
    const reads = { items: 0 };
    return {
      reads,
      store: {
        ...inner,
        stateItemRows: (id) => {
          reads.items += 1;
          return inner.stateItemRows(id);
        },
      },
    };
  }

  test("is read from the store once, and answers a matching If-None-Match with a 304", async () => {
    const runs = tempDir("viewer-track-settled-");
    writeRun(runs, "done", { terminated: true, ageMs: TRACK_SETTLE_MS + 60_000 });
    const { store, reads } = countingStore(runs);
    const handle = handleOf(runs, store);
    const first = await handle(new Request("http://x/api/run/done/track"));
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^W\/"/);
    expect(first.headers.get("cache-control")).toBe("no-cache");
    const body = (await first.json()) as { points: unknown[]; inv?: unknown };
    expect(body.points.length).toBe(3);

    const again = await handle(new Request("http://x/api/run/done/track"));
    expect(again.headers.get("etag")).toBe(etag);
    expect(await again.json()).toEqual(body);
    expect(reads.items).toBe(1);

    const revalidated = await handle(new Request("http://x/api/run/done/track", { headers: { "if-none-match": etag! } }));
    expect(revalidated.status).toBe(304);
    expect(revalidated.headers.get("etag")).toBe(etag);
    expect(revalidated.headers.get("vary")).toContain("Accept-Encoding");
    expect(await revalidated.text()).toBe("");
    // A stale tag is a full answer, never a 304.
    const stale = await handle(new Request("http://x/api/run/done/track", { headers: { "if-none-match": 'W/"nope"' } }));
    expect(stale.status).toBe(200);
  });

  test("a live run's track, or one that ended a moment ago, carries no validator and is never stored by a browser", async () => {
    const runs = tempDir("viewer-track-live-");
    writeRun(runs, "live");
    writeRun(runs, "just-ended", { terminated: true });
    const handle = handleOf(runs);
    for (const id of ["live", "just-ended"]) {
      for (let i = 0; i < 2; i++) {
        const res = await handle(new Request(`http://x/api/run/${id}/track`));
        expect(res.status).toBe(200);
        expect(res.headers.get("etag")).toBeNull();
        expect(res.headers.get("cache-control")).toBe("no-store");
      }
    }
  });
});

describe("the track of a run that can still change", () => {
  /**
   * The local store, counting the inventory reads (one per build) and able to
   * lag: with `lag` on, it has not reached the run's states yet, so the build
   * reads them off the files.
   */
  function storeOf(runs: string): { store: RunStore; reads: { items: number; stamps: number }; lag: (on: boolean) => void } {
    const inner = localRunStore(runs);
    const reads = { items: 0, stamps: 0 };
    let lagging = false;
    return {
      reads,
      lag: (on) => void (lagging = on),
      store: {
        ...inner,
        stateRows: async (id) => (lagging ? [] : inner.stateRows(id)),
        stateItemRows: (id) => {
          reads.items += 1;
          return inner.stateItemRows(id);
        },
        seriesStamp: (id) => {
          reads.stamps += 1;
          return inner.seriesStamp(id);
        },
      },
    };
  }

  const track = async (handle: ReturnType<typeof createApi>, id: string): Promise<string> =>
    await (await handle(new Request(`http://x/api/run/${id}/track`))).text();

  test("is built once while the store's rows stand, and again as soon as they move", async () => {
    const runs = tempDir("viewer-track-paused-");
    writeRun(runs, "paused");
    const { store, reads } = storeOf(runs);
    const handle = handleOf(runs, store);

    const first = await track(handle, "paused");
    expect(await track(handle, "paused")).toBe(first);
    expect(await track(handle, "paused")).toBe(first);
    // Asked of the store every time, built once.
    expect(reads.stamps).toBe(3);
    expect(reads.items).toBe(1);
    expect(handle.cachedRuns().tracks).toBe(1);

    appendState(runs, "paused", 1300);
    const moved = await track(handle, "paused");
    expect(reads.items).toBe(2);
    expect(moved).not.toBe(first);
    expect((JSON.parse(moved) as { points: unknown[] }).points.length).toBe(4);
    expect(await track(handle, "paused")).toBe(moved);
    expect(reads.items).toBe(2);
    // And it is the body a handle holding nothing builds from the moved rows.
    expect(moved).toBe(await track(handleOf(runs), "paused"));
  });

  test("a held body is byte for byte the body a handle with nothing held builds from the same rows", async () => {
    const runs = tempDir("viewer-track-same-");
    writeRun(runs, "paused");
    writeRun(runs, "done", { terminated: true, ageMs: TRACK_SETTLE_MS + 60_000 });
    for (const publicMode of [false, true]) {
      const held = createApi({ runsDir: runs, tilesDir: join(runs, "..", "minimap"), moduleUrl: "http://127.0.0.1:1", publicMode });
      for (const id of ["paused", "done"]) {
        const built = await track(held, id);
        const again = await track(held, id);
        const fresh = createApi({ runsDir: runs, tilesDir: join(runs, "..", "minimap"), moduleUrl: "http://127.0.0.1:1", publicMode });
        expect(again).toBe(built);
        expect(again).toBe(await track(fresh, id));
      }
      // A public handle (the publisher's, which releases each run it renders) keeps a settled run's alone.
      expect(held.cachedRuns().tracks).toBe(publicMode ? 1 : 2);
    }
  });

  test("a body built off the files while the store lags is served and not held", async () => {
    const runs = tempDir("viewer-track-lag-");
    writeRun(runs, "paused");
    const { store, reads, lag } = storeOf(runs);
    const handle = handleOf(runs, store);
    const whole = await track(handle, "paused");
    lag(true);
    const handleLagging = handleOf(runs, store);
    // The files answer what the store has not reached: the same points, read from run.sqlite.
    expect(await track(handleLagging, "paused")).toBe(whole);
    expect(await track(handleLagging, "paused")).toBe(whole);
    expect(handleLagging.cachedRuns().tracks).toBe(0);
    expect(reads.items).toBe(3);
  });

  test("an empty track, store and files alike, is not held: the files may gain rows before the store does", async () => {
    const runs = tempDir("viewer-track-empty-");
    writeRun(runs, "fresh", { states: 0 });
    const inner = localRunStore(runs);
    // The collector has the run's row and none of its series yet, and its stamp stays at nothing.
    const store: RunStore = {
      ...inner,
      stateRows: async () => [],
      stateItemRows: async () => [],
      moveRows: async () => [],
      seriesStamp: async () => ({ states: 0, statesAt: 0, moves: 0, movesAt: 0 }),
    };
    const handle = handleOf(runs, store);
    expect((JSON.parse(await track(handle, "fresh")) as { points: unknown[] }).points.length).toBe(0);
    expect(handle.cachedRuns().tracks).toBe(0);
    appendState(runs, "fresh", 1500);
    appendState(runs, "fresh", 1600);
    // The stamp has not moved; the files have, and the body shows them, as a handle holding nothing does.
    const after = await track(handle, "fresh");
    expect((JSON.parse(after) as { points: unknown[] }).points.length).toBe(2);
    expect(after).toBe(await track(handleOf(runs, store), "fresh"));
  });
});

describe("the track a public handle holds", () => {
  const TOKEN_A = "a".repeat(32);
  const TOKEN_B = "b".repeat(32);

  /** The run's session token, as its meta.json carries it; the files' times kept, so the run stays settled. */
  function setToken(runs: string, id: string, token: string): void {
    const path = join(runs, id, "meta.json");
    const meta = JSON.parse(readFileSync(path, "utf8")) as { config: Record<string, unknown> };
    meta.config["token"] = token;
    const st = statSync(path);
    writeFileSync(path, JSON.stringify(meta));
    utimesSync(path, st.atime, st.mtime);
  }

  test("is keyed on the session tokens it struck, read once for the key and the strike", async () => {
    const runs = tempDir("viewer-track-token-");
    writeRun(runs, "done", { terminated: true, ageMs: TRACK_SETTLE_MS + 60_000 });
    // Two move targets that carry the two tokens, as a model that logged its token wrote one.
    const db = new Database(join(runs, "done", "run.sqlite"));
    for (const [i, t] of [TOKEN_A, TOKEN_B].entries()) {
      db.run(`INSERT INTO move VALUES (?,?,?,?,?,?,?,?,?)`, ["done", 1160 + i, 2 + i, 0, -6200, 390, 385, `walk to ${t}`, "moving"]);
    }
    db.close();
    const t = (TRACK_SETTLE_MS + 60_000) / 1000;
    for (const f of ["run.sqlite", "trajectory.jsonl"]) utimesSync(join(runs, "done", f), Date.now() / 1000 - t, Date.now() / 1000 - t);
    setToken(runs, "done", TOKEN_A);
    const { store, reads } = (() => {
      const inner = localRunStore(runs);
      const reads = { items: 0 };
      return {
        reads,
        store: { ...inner, stateItemRows: (id: string) => (reads.items++, inner.stateItemRows(id)) } as RunStore,
      };
    })();
    const handle = createApi({ runsDir: runs, tilesDir: join(runs, "..", "minimap"), moduleUrl: "http://127.0.0.1:1", publicMode: true, store });
    const first = await track(handle, "done");
    expect(first).not.toContain(TOKEN_A);
    expect(first).toContain(TOKEN_B);
    expect(await track(handle, "done")).toBe(first);
    expect(reads.items).toBe(1);
    expect(handle.cachedRuns().tracks).toBe(1);

    // Another token: the body held under the first is not served, and the new one is struck.
    setToken(runs, "done", TOKEN_B);
    const second = await track(handle, "done");
    expect(reads.items).toBe(2);
    expect(second).not.toContain(TOKEN_B);
    expect(second).toContain(TOKEN_A);
  });

  const track = async (handle: ReturnType<typeof createApi>, id: string): Promise<string> =>
    await (await handle(new Request(`http://x/api/run/${id}/track`))).text();
});
