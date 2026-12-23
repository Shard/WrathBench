/**
 * The read-only API surface: what it serves, and what it must never serve.
 *
 * The leak test asserts on the secret's *value*, not on the absence of a key
 * name. The bearer token reaches a client through the `meta` trajectory entry
 * (the generic summariser copies the whole run config) and through the raw
 * line, and a "no field called token" assertion would pass while the value sat
 * nested inside `config_json` or a shrunk object.
 */

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { comparabilityOf } from "../../runner/src/comparability";
import { ConfigStore } from "../../runner/src/config-store";
import { configFromArgs } from "../../runner/src/run";
import { RESULT_RUNS_BUILD_MS, RESULT_RUNS_CACHE_MS, RESULT_RUNS_STALE_MS, createApi } from "../api";
import { harnessSeriesCensus } from "../api-evals";
import { readFleet } from "../api-fleet";
import { type RunStore, localRunStore } from "../clickhouse";
import { redactRawLine, redactSecrets } from "../tail";
import { tempDirs } from "../../runner/test/fixtures/temp-dirs";
import { defsBlock, definition, seedPublished } from "../../runner/test/fixtures/campaigns";
import type { CampaignsResponse } from "../api-types-evals";

const tempDir = tempDirs();

const SENTINEL = "sentinel-bearer-2f9c1a";
const RUN_ID = "fixture-run-1";

function fixture(): string {
  const root = tempDir("viewer-api-");
  const runs = join(root, "runs");
  const dir = join(runs, RUN_ID);
  mkdirSync(dir, { recursive: true });

  const config = {
    runId: RUN_ID,
    moduleUrl: "http://worldserver:8086",
    token: SENTINEL,
    character: "Fixturely",
    account: "RUNNER",
    model: "test/model",
    apiBase: "https://openrouter.ai/api/v1",
    apiKeyEnv: "OPENROUTER_KEY",
  };
  writeFileSync(
    join(dir, "meta.json"),
    JSON.stringify({ runId: RUN_ID, harnessVersion: "harness-test", startedAt: 1000, config }),
  );
  const lines = [
    { ts: 1000, t: "meta", runId: RUN_ID, harnessVersion: "harness-test", config },
    { ts: 1100, t: "response", turn: 1, message: { role: "assistant", content: "hello" } },
    { ts: 1200, t: "snippet", turn: 1, code: "await sdk.moveTo(1, 2, 3);" },
  ];
  writeFileSync(join(dir, "trajectory.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  writeFileSync(join(dir, "scratchpad.md"), "plan: dig a hole\n");

  const db = new Database(join(dir, "run.sqlite"));
  db.run(
    `CREATE TABLE run (run_id TEXT, model TEXT, driver TEXT, shakeout TEXT,
       harness_version TEXT, started_at INTEGER, ended_at INTEGER, termination_reason TEXT,
       termination_detail TEXT, pause_reason TEXT, config_json TEXT)`,
  );
  db.run(`INSERT INTO run VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [
    RUN_ID, "test/model", "openai", null, "harness-test", 1000, null, null, null, null,
    JSON.stringify(config),
  ]);
  db.run(
    `CREATE TABLE state (run_id TEXT, ts INTEGER, level INTEGER, xp INTEGER, map INTEGER,
       x REAL, y REAL, z REAL, event_count INTEGER, last_seq INTEGER, money INTEGER,
       quests_completed INTEGER)`,
  );
  db.run(`INSERT INTO state VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, [
    RUN_ID, Date.now(), 3, 400, 0, -6240, 380, 385, 12, 99, 1234, 2,
  ]);
  db.close();
  return runs;
}

/** A results/episodes fixture covering every scoreability boundary. */
function scoreabilityFixture(): string {
  const runs = tempDir("viewer-scoreability-");
  const now = Date.now();
  const comparability = comparabilityOf(configFromArgs(["--episode", "e90", "--model", "m"]), "harness-0.5");
  const write = (id: string, responses: number, terminationReason: string | null, pauseReason: string | null): void => {
    const dir = join(runs, id);
    mkdirSync(dir, { recursive: true });
    const startedAt = now - 10_000;
    writeFileSync(
      join(dir, "meta.json"),
      JSON.stringify({ runId: id, harnessVersion: "harness-0.5", startedAt, config: { model: "m", driver: "openai" }, comparability }),
    );
    if (responses >= 0) {
      const lines = [{ ts: startedAt, t: "meta", runId: id }, ...Array.from({ length: responses }, (_, i) => ({ ts: startedAt + i + 1, t: "response", turn: i + 1 }))];
      writeFileSync(join(dir, "trajectory.jsonl"), lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
    }
    const db = new Database(join(dir, "run.sqlite"));
    db.run(`CREATE TABLE run (run_id TEXT PRIMARY KEY, model TEXT, driver TEXT, harness_version TEXT, started_at INTEGER, ended_at INTEGER, termination_reason TEXT, pause_reason TEXT, config_json TEXT)`);
    db.run(`CREATE TABLE state (run_id TEXT, ts INTEGER, level INTEGER, xp INTEGER, map INTEGER, x REAL, y REAL, z REAL, event_count INTEGER, last_seq INTEGER, turn INTEGER)`);
    db.run(`INSERT INTO run VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [id, "m", "openai", "harness-0.5", startedAt, terminationReason === null ? null : now - 1_000, terminationReason, pauseReason, null]);
    db.close();
  };
  write("paused-response", 2, null, "rate-limited");
  write("paused-zero", 0, null, "rate-limited");
  write("zero-response", 0, "episode-limit", null);
  write("unknown-response", -1, "episode-limit", null);
  write("live-response", 2, null, null);
  write("environment-defect", 2, "environment-defect", null);
  return runs;
}

/** Put two rows from the scoreability fixture on one campaign for API coverage. */
function campaignizeScoreabilityFixture(runs: string): string {
  for (const id of ["live-response", "environment-defect"]) {
    const path = join(runs, id, "meta.json");
    const meta = JSON.parse(readFileSync(path, "utf8")) as { config: Record<string, unknown> };
    writeFileSync(
      path,
      JSON.stringify({ ...meta, config: { ...meta.config, campaign: "solo", campaignVersion: 1, cell: "coldridge", arm: "base", ref: "m" } }),
    );
  }
  const fleetPath = join(runs, "config.sqlite");
  const store = new ConfigStore(fleetPath);
  seedPublished(store, {
    accounts: { pool: ["RUNNER"] },
    roster: { m: { model: "m:free", tier: "t1" } },
    "campaign-defs": defsBlock(definition({ id: "solo", cells: [{ id: "coldridge", race: 3, class: 2 }] })),
    campaigns: {
      solo: { version: 1, enabled: true, assignments: [{ model: "m", runsPerCell: 1 }] },
    },
  });
  store.close();
  return fleetPath;
}

function api(runs: string, publicMode = false, dashboardDir?: string, moduleUrl?: string): (r: Request) => Promise<Response> {
  // Tests never reach a real module: an unroutable loopback port stands in for "server down".
  return createApi({ runsDir: runs, tilesDir: join(runs, "..", "minimap"), publicMode, dashboardDir, moduleUrl: moduleUrl ?? "http://127.0.0.1:1" });
}

async function body(res: Response): Promise<string> {
  return await res.text();
}

describe("secret redaction", () => {
  test("redactSecrets replaces values at any depth, arrays included", () => {
    const out = redactSecrets({ a: { token: "x" }, b: [{ token: "y" }], apiKeyEnv: "OPENROUTER_KEY" }) as Record<
      string,
      unknown
    >;
    expect(JSON.stringify(out)).not.toContain('"x"');
    expect(JSON.stringify(out)).not.toContain('"y"');
    // The env var *name* is not a secret; the value never reaches the file.
    expect(JSON.stringify(out)).toContain("OPENROUTER_KEY");
  });

  test("an unparseable line that mentions a secret key is withheld, not forwarded", () => {
    expect(redactRawLine('{"token":"abc" truncated')).not.toContain("abc");
    expect(redactRawLine("not json at all")).toBe("not json at all");
  });
});

describe("no endpoint serves the bearer token", () => {
  test("every read route, checked against the value", async () => {
    const runs = fixture();
    const handle = api(runs);
    const paths = [
      "/api/info",
      "/api/runs",
      "/api/positions",
      "/api/fleet",
      `/api/run/${RUN_ID}`,
      `/api/run/${RUN_ID}/entries?from=0&limit=500`,
      `/api/run/${RUN_ID}/raw/0`,
      `/api/run/${RUN_ID}/raw/1`,
      `/api/run/${RUN_ID}/scratchpad`,
      `/api/run/${RUN_ID}/track`,
      "/api/results?episode=all",
    ];
    for (const p of paths) {
      const text = await body(await handle(new Request(`http://x${p}`)));
      expect(`${p}: ${text}`).not.toContain(SENTINEL);
    }
  });
});

/**
 * A runs directory holding a resumed run that ended, and one that is still
 * being driven. No sqlite: `readRun` degrades to meta + mtime, which is exactly
 * the path a live run's liveness takes.
 */
function pausedFixture(now: number): string {
  const runs = tempDir("viewer-playtime-");
  const write = (id: string, startedAt: number, lines: object[]): void => {
    const dir = join(runs, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "meta.json"), JSON.stringify({ runId: id, startedAt, config: {} }));
    writeFileSync(join(dir, "trajectory.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  };
  // Ended after two pause/resume gaps: 1s + 1s + 1s driven out of a 10s span.
  write("resumed-run", 1000, [
    { ts: 1000, t: "meta", runId: "resumed-run" },
    { ts: 2000, t: "pause", reason: "rate-limited" },
    { ts: 5000, t: "resume" },
    { ts: 6000, t: "pause", reason: "rate-limited" },
    { ts: 9000, t: "resume" },
    { ts: 10000, t: "termination", reason: "episode-limit" },
  ]);
  // Live, driving: one open segment a minute old.
  write("live-run", now - 60_000, [
    { ts: now - 60_000, t: "meta", runId: "live-run" },
    { ts: now - 1_000, t: "state", level: 2 },
  ]);
  // Live by mtime, but paused half a minute ago: the pause must not count.
  write("live-paused-run", now - 60_000, [
    { ts: now - 60_000, t: "meta", runId: "live-paused-run" },
    { ts: now - 30_000, t: "pause", reason: "rate-limited" },
  ]);
  return runs;
}

/**
 * Two runs, one of each era: a run launched since the id is stamped, and a
 * backlog run whose only record of it is inside the trajectory.
 */
function resolvedFixture(): string {
  const runs = tempDir("viewer-resolved-");
  const write = (id: string, meta: object, lines: object[]): void => {
    const dir = join(runs, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "meta.json"), JSON.stringify({ runId: id, startedAt: 1000, ...meta }));
    writeFileSync(join(dir, "trajectory.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  };
  // Stamped at write time, and the trajectory disagrees — a later segment
  // resolved elsewhere. The stamp is the run's answer and must win.
  write(
    "stamped-run",
    { config: { model: "sonnet", driver: "claude-code" }, resolved: { model: "claude-sonnet-5", cliVersion: "2.1.239" } },
    [
      { ts: 1000, t: "meta", runId: "stamped-run" },
      { ts: 1100, t: "claude_system", type: "system", subtype: "init", model: "claude-opus-5", claude_code_version: "9.9.9" },
      { ts: 1200, t: "response", turn: 1, message: { role: "assistant", content: "hi" } },
    ],
  );
  // The backlog: nothing on meta, the answer only in the trajectory.
  write("backlog-run", { config: { model: "opus", driver: "claude-code" } }, [
    { ts: 1000, t: "meta", runId: "backlog-run" },
    { ts: 1100, t: "claude_system", type: "system", subtype: "init", model: "claude-opus-5", claude_code_version: "2.1.239" },
    { ts: 1200, t: "response", turn: 1, message: { role: "assistant", content: "hi" } },
  ]);
  return runs;
}

describe("the resolved model id", () => {
  test("a stamped run keeps its own answer; a backlog run is back-filled from its trajectory", async () => {
    const runs = resolvedFixture();
    const handle = api(runs);
    const listed = (await (await handle(new Request("http://x/api/runs"))).json()) as {
      runs: { runId: string; model: string | null; resolvedModel: string | null; cliVersion: string | null }[];
    };
    const by = new Map(listed.runs.map((r) => [r.runId, r]));
    // Stamped beats derived: the trajectory's later `claude-opus-5` is ignored.
    expect(by.get("stamped-run")).toMatchObject({
      model: "sonnet",
      resolvedModel: "claude-sonnet-5",
      cliVersion: "2.1.239",
    });
    // Nothing was written back — the run directory is read differently, not rewritten.
    expect(JSON.parse(readFileSync(join(runs, "backlog-run", "meta.json"), "utf8"))["resolved"]).toBeUndefined();
    expect(by.get("backlog-run")).toMatchObject({
      model: "opus",
      resolvedModel: "claude-opus-5",
      cliVersion: "2.1.239",
    });

    // The same answer on the results surface and on the run page, off the one
    // derivation: a chart and a run page may not disagree about what ran.
    const results = (await (await handle(new Request("http://x/api/results?episode=all"))).json()) as {
      runs: { runId: string; resolvedModel?: string | null }[];
    };
    expect(new Map(results.runs.map((r) => [r.runId, r.resolvedModel])).get("backlog-run")).toBe("claude-opus-5");
    const detail = (await (await handle(new Request("http://x/api/run/backlog-run"))).json()) as {
      run: { resolvedModel: string | null; cliVersion: string | null };
    };
    expect(detail.run).toMatchObject({ resolvedModel: "claude-opus-5", cliVersion: "2.1.239" });
    rmSync(runs, { recursive: true, force: true });
  });
});

/**
 * A claude-code run whose CLI forwarded its running thinking-token estimate:
 * one `init`, several `thinking_tokens`, and the records around them.
 */
function thinkingFixture(): string {
  const runs = tempDir("viewer-thinking-");
  const dir = join(runs, "claude-run");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ runId: "claude-run", startedAt: 1000, config: { driver: "claude-code" } }));
  const lines: object[] = [
    { ts: 1000, t: "meta", runId: "claude-run" },
    { ts: 1100, t: "claude_system", turn: 1, type: "system", subtype: "init", session_id: "s-1", model: "claude-opus-5", claude_code_version: "2.1.239" },
    { ts: 1150, t: "claude_system", turn: 1, type: "system", subtype: "thinking_tokens", session_id: "s-1", estimated_tokens: 50, estimated_tokens_delta: 50 },
    { ts: 1160, t: "claude_system", turn: 1, type: "system", subtype: "thinking_tokens", session_id: "s-1", estimated_tokens: 120, estimated_tokens_delta: 70 },
    { ts: 1170, t: "claude_system", turn: 1, type: "system", subtype: "thinking_tokens", session_id: "s-1", estimated_tokens: 300, estimated_tokens_delta: 180 },
    { ts: 1200, t: "response", turn: 1, message: { role: "assistant", content: "hello from the CLI" } },
    // No `sessionId` of its own (the shape written before 2026-08-25): the
    // tally has to have taken the session from the `init` envelope.
    { ts: 1300, t: "claude_result", turn: 1, costUsd: 0.25, usageRaw: { output_tokens: 400 } },
  ];
  writeFileSync(join(dir, "trajectory.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return runs;
}

describe("the thinking-token envelopes", () => {
  test("never reach the feed, while the init envelope and the raw lines behind it do", async () => {
    const runs = thinkingFixture();
    const handle = api(runs);
    const page = (await (await handle(new Request("http://x/api/run/claude-run/entries?from=0&limit=200"))).json()) as {
      from: number;
      total: number;
      entries: { i: number; t: string; subtype?: string }[];
    };
    // Three of seven records are dropped; `total` counts what is served.
    expect(page.entries.map((e) => e.t)).toEqual(["meta", "claude_system", "response", "claude_result"]);
    expect(page.entries.filter((e) => e.subtype === "thinking_tokens")).toEqual([]);
    expect(page.entries.find((e) => e.t === "claude_system")!.subtype).toBe("init");
    expect(page.total).toBe(4);
    expect(page.entries.length).toBe(page.total);
    // The index each entry carries is the one the raw link uses, and it still
    // reads the right line for an entry sitting after three dropped ones.
    expect(page.entries.map((e) => e.i)).toEqual([0, 1, 2, 3]);
    const raw = (await (await handle(new Request("http://x/api/run/claude-run/raw/2"))).json()) as { t: string; message: { content: string } };
    expect(raw.t).toBe("response");
    expect(raw.message.content).toBe("hello from the CLI");
    const rawInit = (await (await handle(new Request("http://x/api/run/claude-run/raw/1"))).json()) as { subtype: string };
    expect(rawInit.subtype).toBe("init");

    // Nothing derived from the feed leans on the dropped envelopes: the cost
    // tally still finds its session, and the run page's totals still land.
    const detail = (await (await handle(new Request("http://x/api/run/claude-run"))).json()) as {
      total: number;
      cost: { actual: { usd: number | null } };
      tokens: { completionTokens: number };
      run: { resolvedModel: string | null; cliVersion: string | null };
    };
    expect(detail.total).toBe(4);
    expect(detail.cost.actual.usd).toBe(0.25);
    expect(detail.tokens.completionTokens).toBe(400);
    expect(detail.run).toMatchObject({ resolvedModel: "claude-opus-5", cliVersion: "2.1.239" });
    rmSync(runs, { recursive: true, force: true });
  });
});

describe("playtime", () => {
  test("the listing reports active time, not the span the trajectory covers", async () => {
    const now = Date.now();
    const runs = pausedFixture(now);
    const res = await api(runs)(new Request("http://x/api/runs"));
    const b = (await res.json()) as { runs: { runId: string; playtimeMs: number | null; live: boolean }[] };
    const by = new Map(b.runs.map((r) => [r.runId, r]));

    // Span 9000ms, of which 6000ms was spent paused.
    expect(by.get("resumed-run")!.playtimeMs).toBe(3000);

    const live = by.get("live-run")!;
    expect(live.live).toBe(true);
    expect(live.playtimeMs).toBeGreaterThanOrEqual(60_000);
    expect(live.playtimeMs).toBeLessThan(75_000);

    // Fresh files, but the run sits inside a pause: playtime stops at the pause.
    const paused = by.get("live-paused-run")!;
    expect(paused.live).toBe(true);
    expect(paused.playtimeMs).toBe(30_000);
  });
});

/**
 * A run paused and resumed in place days later, the way the fleet resumes a
 * paused freeplay run: one run id, one trajectory, a `pause` and a `resume`
 * with the gap between them, the duplicate `meta` records `run.ts` writes at
 * each, and a quest counter the resumed process starts again at zero.
 */
function resumedInPlaceFixture(): { runs: string; id: string } {
  const runs = tempDir("viewer-resumed-");
  const id = "resumed-in-place";
  const dir = join(runs, id);
  mkdirSync(dir, { recursive: true });
  const DAY = 86_400_000;
  const resume = 5_000 + 5 * DAY;
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ runId: id, startedAt: 1000, config: {} }));
  const lines = [
    { ts: 1000, t: "meta", runId: id },
    // A model reply, or the launch would be stillborn and have no character.
    { ts: 1500, t: "response", turn: 1, message: { role: "assistant", content: "hello" } },
    { ts: 2000, t: "state", level: 2 },
    { ts: 5000, t: "pause", reason: "operator-pause" },
    { ts: 5005, t: "meta", runId: id },
    { ts: resume, t: "resume", after: "operator-pause" },
    { ts: resume + 6, t: "meta", runId: id },
    { ts: resume + 3000, t: "termination", reason: "operator" },
  ];
  writeFileSync(join(dir, "trajectory.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const db = new Database(join(dir, "run.sqlite"));
  db.run(
    `CREATE TABLE run (run_id TEXT, model TEXT, driver TEXT, shakeout TEXT,
       harness_version TEXT, started_at INTEGER, ended_at INTEGER, termination_reason TEXT,
       termination_detail TEXT, pause_reason TEXT, config_json TEXT)`,
  );
  db.run(`INSERT INTO run VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [
    id, "test/model", "openai", null, "harness-test", 1000, resume + 3000, "operator", null, null, "{}",
  ]);
  db.run(
    `CREATE TABLE state (run_id TEXT, ts INTEGER, level INTEGER, xp INTEGER, map INTEGER,
       x REAL, y REAL, z REAL, event_count INTEGER, last_seq INTEGER, money INTEGER,
       quests_completed INTEGER)`,
  );
  // Three quests before the pause; the resumed process counts two of its own from zero.
  for (const [ts, q] of [[2000, 1], [4000, 3], [resume + 1000, 0], [resume + 2000, 2]] as const) {
    db.run(`INSERT INTO state VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, [id, ts, 2, 100, 0, 0, 0, 0, 1, 1, 50, q]);
  }
  db.close();
  return { runs, id };
}

describe("a run resumed in place", () => {
  test("the run page serves its two sessions, its playtime without the gap and its whole quest count", async () => {
    const { runs, id } = resumedInPlaceFixture();
    const detail = (await (await api(runs)(new Request(`http://x/api/run/${id}`))).json()) as {
      run: { questsCompleted: number | null };
      states: { questsCompleted?: number | null }[];
      sessions?: { start: number; end: number | null }[];
      playtimeMs: number | null;
    };
    expect(detail.sessions).toEqual([
      { start: 1000, end: 5000 },
      { start: 5_000 + 5 * 86_400_000, end: 5_000 + 5 * 86_400_000 + 3000 },
    ]);
    expect(detail.playtimeMs).toBe(4000 + 3000);
    expect(detail.states.map((s) => s.questsCompleted)).toEqual([1, 3, 0, 2]);
    expect(detail.run.questsCompleted).toBe(5);
  });

  test("the listing row and the character carry the same sessions and the same count", async () => {
    const { runs, id } = resumedInPlaceFixture();
    const handle = api(runs);
    const results = (await (await handle(new Request("http://x/api/results?episode=all"))).json()) as {
      runs: { runId: string; questsCompleted: number | null; sessions?: unknown[] }[];
    };
    const row = results.runs.find((r) => r.runId === id)!;
    expect(row.questsCompleted).toBe(5);
    expect(row.sessions).toHaveLength(2);

    const character = (await (await handle(new Request(`http://x/api/character/${id}`))).json()) as {
      character: { attempts: number; runs: { sessions?: unknown[] }[]; totals: { questsCompleted: number | null } };
    };
    expect(character.character.attempts).toBe(1);
    expect(character.character.runs[0]!.sessions).toHaveLength(2);
    expect(character.character.totals.questsCompleted).toBe(5);
  });
});

describe("scoreability projection", () => {
  test("results keep every invalid historical row visible but episodes exclude all tainted members", async () => {
    const runs = scoreabilityFixture();
    try {
      const handle = api(runs);
      const results = (await (await handle(new Request("http://x/api/results?episode=all"))).json()) as {
        runs: { runId: string; unscored: string | null }[];
      };
      expect(results.runs).toHaveLength(6);
      expect(Object.fromEntries(results.runs.map((r) => [r.runId, r.unscored]))).toEqual({
        "paused-response": "unscored (paused)",
        "paused-zero": "unscored (paused)",
        "zero-response": "unscored (no model responses)",
        "unknown-response": "unscored (model responses unknown)",
        "live-response": "unscored (live)",
        "environment-defect": "unscored (environment-defect)",
      });

      const episodes = (await (await handle(new Request("http://x/api/episodes"))).json()) as {
        episodes: { id: string; members: number }[];
      };
      expect(episodes.episodes.find((episode) => episode.id === "e90")!.members).toBe(0);
    } finally {
      rmSync(runs, { recursive: true, force: true });
    }
  });

  test("/api/campaigns leaves a live and environment-defect probe out of counted completion", async () => {
    const runs = scoreabilityFixture();
    try {
      const fleetPath = campaignizeScoreabilityFixture(runs);
      const handle = createApi({
        runsDir: runs,
        tilesDir: join(runs, "..", "minimap"),
        configDbPath: fleetPath,
      });
      const res = await handle(new Request("http://x/api/campaigns"));
      expect(res.status).toBe(200);
      const body = (await res.json()) as CampaignsResponse;
      const c = body.campaigns.find((x) => x.id === "solo")!;
      // The ended environment-defect run reaches the tally as counted:false
      // through the production taintOf path and so settles nothing; the live
      // run is in flight, apart from `runs`, and keeps the campaign running.
      expect(c.progress).toMatchObject({ want: 1, done: 0, live: 1 });
      expect(c.state).toBe("running");
      expect(c.grid).toHaveLength(1);
      expect(c.grid[0]!.squares[0]).toMatchObject({ column: "m/base", runs: 1, counted: 0, live: 1, settled: null });
      expect(c.grid[0]!.squares[0]!.runIds.sort()).toEqual(["environment-defect", "live-response"]);
    } finally {
      rmSync(runs, { recursive: true, force: true });
    }
  });
});

describe("routes", () => {
  test("a run id that tries to escape the runs directory is refused", async () => {
    const runs = fixture();
    const res = await api(runs)(new Request("http://x/api/run/..%2F..%2Fetc"));
    expect(res.status).toBe(404);
  });

  test("/api/info carries the site's name, theme, home and about only while one is set, the about rendered and sanitized", async () => {
    const runs = fixture();
    const db = join(runs, "site-keys-config.sqlite");
    const store = new ConfigStore(db);
    store.seed({ roster: {}, queue: [] }, { actor: "fixture" });
    const info = async (): Promise<Record<string, unknown>> =>
      (await (await createApi({ runsDir: runs, tilesDir: join(runs, "..", "minimap"), moduleUrl: "http://127.0.0.1:1", configDbPath: db })(new Request("http://x/api/info"))).json()) as Record<string, unknown>;
    expect("site" in (await info())).toBe(false);
    store.put("site", { name: "Lab", theme: { accent: "#ff8800" }, home: "off", about: "# Lab\n\n<script>x</script> [a](javascript:1)" }, { actor: "fixture" });
    expect((await info()).site).toEqual({
      name: "Lab",
      theme: { dark: { accent: "#ff8800" }, light: { accent: "#ff8800" } },
      home: "off",
      aboutHtml: "<h1>Lab</h1>\n<p>&lt;script&gt;x&lt;/script&gt; a</p>\n",
    });
    store.put("site", undefined, { actor: "fixture" });
    expect("site" in (await info())).toBe(false);
    store.close();
  });

  test("the series census counts per series and orders numerically", () => {
    expect(
      harnessSeriesCensus([
        { harnessVersion: "harness-0.4-1-gaaa" },
        { harnessVersion: "harness-0.10-2-gbbb" },
        { harnessVersion: "harness-0.4-9-gccc" },
        { harnessVersion: "harness-0.9-1-gddd" },
        { harnessVersion: "0.0.0-phase0-unversioned" },
        { harnessVersion: null },
      ]),
    ).toEqual([
      { series: "0.10", runs: 1 },
      { series: "0.9", runs: 1 },
      { series: "0.4", runs: 2 },
    ]);
  });
});

describe("public mode", () => {
  test("withholds raw entries and tiles; serves the scratchpad and the metadata", async () => {
    const runs = fixture();
    const handle = api(runs, true);
    expect((await handle(new Request(`http://x/api/run/${RUN_ID}/raw/0`))).status).toBe(403);
    // The model's own notes: published as written since 2026-08-30.
    expect((await handle(new Request(`http://x/api/run/${RUN_ID}/scratchpad`))).status).toBe(200);
    expect((await handle(new Request("http://x/tiles/0/43_31.png"))).status).toBe(403);
    expect((await handle(new Request("http://x/api/runs"))).status).toBe(200);
    expect((await handle(new Request(`http://x/api/run/${RUN_ID}/entries`))).status).toBe(200);
  });

  test("entries cross the public projection: the meta entry sheds its config", async () => {
    const runs = fixture();
    const priv = (await (await api(runs, false)(new Request(`http://x/api/run/${RUN_ID}/entries?from=0`))).json()) as {
      entries: Record<string, unknown>[];
    };
    const pub = (await (await api(runs, true)(new Request(`http://x/api/run/${RUN_ID}/entries?from=0`))).json()) as {
      entries: Record<string, unknown>[];
    };
    expect(priv.entries[0]!["t"]).toBe("meta");
    expect(priv.entries[0]!["config"]).toBeDefined();
    expect(pub.entries[0]!["t"]).toBe("meta");
    expect(pub.entries[0]!["config"]).toBeUndefined();
    expect(pub.entries).toHaveLength(priv.entries.length);
  });
});

describe("static hosting of the dashboard", () => {
  test("with a build, / serves index.html and unknown paths fall through to it", async () => {
    const runs = fixture();
    const dist = tempDir("viewer-dist-");
    mkdirSync(join(dist, "assets"), { recursive: true });
    writeFileSync(join(dist, "index.html"), "<html>spa</html>");
    writeFileSync(join(dist, "assets", "app-abc123.js"), "console.log(1)");
    const handle = api(runs, false, dist);

    expect(await body(await handle(new Request("http://x/")))).toBe("<html>spa</html>");
    // Client-side routing: a route with no file behind it is still the SPA.
    expect(await body(await handle(new Request("http://x/fleet")))).toBe("<html>spa</html>");
    const asset = await handle(new Request("http://x/assets/app-abc123.js"));
    expect(asset.headers.get("content-type")).toContain("javascript");
    expect(asset.headers.get("cache-control")).toContain("immutable");
    // And nothing under the dist root can be escaped out of.
    const esc = await handle(new Request("http://x/..%2F..%2Fetc%2Fpasswd"));
    expect(await body(esc)).toBe("<html>spa</html>");
  });
});

/** A one-job fleet-state.json on `account`. */
function jobState(runs: string, account: string, extra: Record<string, unknown> = {}): void {
  writeFileSync(
    join(runs, "fleet-state.json"),
    JSON.stringify({
      fleetPid: 7,
      startedAt: 1,
      heartbeatAt: 2,
      containerized: true,
      stamp: "20260822",
      fleetConfig: "/wrathbench/infra/fleet.json",
      configLoadedAt: 3,
      accounts: { pinned: { SHAKEOUT: "probe-freeplay" }, pool: { [account]: "job-a", PAID: null } },
      jobs: {
        "job-a": {
          ref: "a",
          episode: "e90",
          account,
          source: "policy",
          attempt: 2,
          models: ["test/model", "next/model"],
          pid: 13,
          // Repo-relative and written by a container: never forwarded.
          rosterPath: "data/runs/fleet-a.roster.json",
          jsonl: "j",
          log: "l",
          spawnedAt: 1,
          exitCode: null,
          draining: false,
          alive: true,
        },
      },
      paused: [],
      ended: [],
      ...extra,
    }),
  );
}

describe("fleet state", () => {
  test("jobs are named and sorted, classed by their account, and host paths are not forwarded", () => {
    const runs = fixture();
    jobState(runs, "RUNNER", {
      jobs: {
        "z-e90": { ref: "z", episode: "e90", account: "PAID", source: "queue", models: ["z"], pid: 1, rosterPath: "r", jsonl: "j", log: "l", spawnedAt: 1, exitCode: null, draining: false, alive: true },
        "probe-freeplay": { ref: "probe", episode: "freeplay", account: "SHAKEOUT", source: "pinned", models: ["sonnet"], pid: 2, rosterPath: "r", jsonl: "j", log: "l", spawnedAt: 1, exitCode: 0, draining: true, alive: false },
      },
    });
    const f = readFleet(runs);
    expect(f.present).toBe(true);
    expect(f.jobs.map((j) => [j.name, j.accountClass])).toEqual([["probe-freeplay", "pinned"], ["z-e90", "pool"]]);
    expect(f.jobs[0]).toMatchObject({ alive: false, draining: true, exitCode: 0, pid: 2 });
    expect(f.configLoadedAt).toBe(3);
    expect(JSON.stringify(f)).not.toContain("fleet.json");
    expect(JSON.stringify(f)).not.toContain("rosterPath");
    // Accounts: pinned first (filtered against the pool), then the pool in order.
    expect(f.accounts).toEqual([
      { account: "SHAKEOUT", class: "pinned", job: "probe-freeplay" },
      { account: "RUNNER", class: "pool", job: "job-a" },
      { account: "PAID", class: "pool", job: null },
    ]);
  });

  test("a truncated fleet-state.json degrades to absent rather than throwing", () => {
    const runs = fixture();
    writeFileSync(join(runs, "fleet-state.json"), '{"jobs": {');
    expect(readFleet(runs).present).toBe(false);
  });

  test("server-state.json is served as `server`; absent, garbage or an unknown phase is `running` with nothing to say", () => {
    const runs = fixture();
    jobState(runs, "RUNNER");
    expect(readFleet(runs).server).toMatchObject({ phase: "running", build: "", detail: "" });
    writeFileSync(
      join(runs, "server-state.json"),
      JSON.stringify({ phase: "verifying", since: 1, build: "harness-0.4-52", prevBuild: "harness-0.4-3", detail: "gate smoke x (1 of 2)", pid: 123, updatedAt: 2 }),
    );
    const s = readFleet(runs).server;
    // prevBuild was the retired compose window's rollback target: nothing writes it, and a file that still has it does not pass it on.
    expect(s).toEqual({ phase: "verifying", since: 1, build: "harness-0.4-52", detail: "gate smoke x (1 of 2)", updatedAt: 2 });
    // The script's pid is a host fact and stays behind.
    expect(JSON.stringify(s)).not.toContain("123");
    writeFileSync(join(runs, "server-state.json"), JSON.stringify({ phase: "exploding", detail: "?" }));
    expect(readFleet(runs).server.phase).toBe("running");
    // The retired compose window's phases are unknown now: nothing writes them.
    for (const phase of ["swapping", "rolled-back"]) {
      writeFileSync(join(runs, "server-state.json"), JSON.stringify({ phase, since: 1, build: "b", detail: "d", updatedAt: 2 }));
      expect(readFleet(runs).server).toMatchObject({ phase: "running", detail: "" });
    }
    writeFileSync(join(runs, "server-state.json"), "{");
    expect(readFleet(runs).server.phase).toBe("running");
    // Served even when the fleet has never run here.
    rmSync(join(runs, "fleet-state.json"));
    writeFileSync(join(runs, "server-state.json"), JSON.stringify({ phase: "draining", since: 1, build: "b", detail: "d", updatedAt: 2 }));
    expect(readFleet(runs)).toMatchObject({ present: false, server: { phase: "draining" } });
  });
});

/**
 * The release-point surface: the comparability tuple on a run, episode
 * membership on the results and ladder routes, and the character chain the
 * track and `/api/character` read.
 */
describe("comparability, /api/results and /api/run/<id>/track", () => {
  const TUPLE = {
    harnessVersion: "harness-test",
    promptHash: "sha256:0123456789abcdef",
    promptChars: 4242,
    harness: "wrathbench",
    effort: "high",
    budget: {
      maxTurns: null,
      maxToolCalls: 500,
      idleMs: 600_000,
      noXpMs: null,
      episodeMs: 21_600_000,
      maxSandboxRestarts: 3,
    },
    objective: false,
    serverBuild: { build: "harness-test-1-gdeadbee", startedAtMs: 12_345 },
  };

  function stamped(runs: string, tuple: unknown): void {
    const path = join(runs, RUN_ID, "meta.json");
    const meta = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({ ...meta, comparability: tuple }));
  }

  test("a stamped tuple reaches the run row; an unstamped run reads as null", async () => {
    const runs = fixture();
    const handle = api(runs);
    const before = (await (await handle(new Request(`http://x/api/run/${RUN_ID}`))).json()) as {
      run: { comparability: unknown };
    };
    expect(before.run.comparability).toBeNull();

    stamped(runs, TUPLE);
    const after = (await (await api(runs)(new Request(`http://x/api/run/${RUN_ID}`))).json()) as {
      run: { comparability: typeof TUPLE };
    };
    expect(after.run.comparability).toEqual(TUPLE);
  });

  test("a tuple this build cannot validate reads as not recorded, not as an error", async () => {
    const runs = fixture();
    stamped(runs, { harnessVersion: "v" });
    const res = await api(runs)(new Request(`http://x/api/run/${RUN_ID}`));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { run: { comparability: unknown } }).run.comparability).toBeNull();
  });

  test("level and death milestones cross the wire on both the results row and the run page", async () => {
    const runs = fixture();
    appendFileSync(
      join(runs, RUN_ID, "trajectory.jsonl"),
      [
        { ts: 1300, t: "milestone", kind: "level", to: 1, xp: 0, turn: 1 },
        {
          ts: 1600,
          t: "milestone",
          kind: "death",
          observedTs: 1550,
          position: { map: 0, x: 1, y: 2, z: 3, source: "death_spot" },
          zone: { id: 12 },
          area: { id: 9 },
          released: false,
          turn: 2,
        },
        { ts: 1700, t: "milestone", kind: "level", from: 1, to: 2, xp: 40, turn: 3 },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );
    const handle = api(runs);
    const results = (await (await handle(new Request("http://x/api/results?episode=all"))).json()) as {
      runs: { runId: string; leveling: { levelUps: number } | null; deaths: { deaths: number } | null }[];
    };
    const row = results.runs.find((r) => r.runId === RUN_ID)!;
    expect(row.leveling!.levelUps).toBe(1);
    expect(row.deaths!.deaths).toBe(1);
    // The run page reads the same facts off the incremental tail, so the two
    // views of one run cannot disagree.
    const detail = (await (await handle(new Request(`http://x/api/run/${RUN_ID}`))).json()) as {
      leveling: unknown;
      deaths: unknown;
    };
    expect(detail.leveling).toEqual(row.leveling);
    expect(detail.deaths).toEqual(row.deaths);
  });

  test("a run with no milestone records reads not-recorded on both, never zero", async () => {
    const runs = fixture();
    const body = (await (await api(runs)(new Request("http://x/api/results?episode=all"))).json()) as {
      runs: { runId: string; achievements: unknown; taxi: unknown; leveling: unknown; deaths: unknown }[];
    };
    const row = body.runs.find((r) => r.runId === RUN_ID)!;
    expect(row.achievements).toBeNull();
    expect(row.taxi).toBeNull();
    expect(row.leveling).toBeNull();
    expect(row.deaths).toBeNull();
  });

  test("/api/results projects each run with its level marks and scorability", async () => {
    const runs = fixture();
    stamped(runs, TUPLE);
    // `?episode=all`: the default is the e90 *group*, and this fixture's tuple
    // predates episode ids, so it is labeled at most — never a member.
    const body = (await (await api(runs)(new Request("http://x/api/results?episode=all"))).json()) as {
      runs: {
        runId: string;
        effort: string | null;
        unscored: string | null;
        maxLevel: number | null;
        levels: { level: number; playtimeMs: number | null }[];
      }[];
    };
    const row = body.runs.find((r) => r.runId === RUN_ID)!;
    expect(row.effort).toBe("high");
    expect(row.unscored).toBe("unscored (live)");
    expect(row.maxLevel).toBe(3);
    expect(row.levels).toHaveLength(1);
    // Active time is integrated over the trajectory's own segments, not wall clock.
    expect(row.levels[0]!.playtimeMs).not.toBeNull();
  });

  test("a results row carries the listing facts, and the actual cost only", async () => {
    const runs = fixture();
    const body = (await (await api(runs)(new Request("http://x/api/results?episode=all"))).json()) as {
      runs: {
        runId: string;
        character: string | null;
        playtimeMs: number | null;
        tokens: { totalTokens: number | null } | null;
        actualCost: { basis: string; note: string } | null;
        terminationReason: string | null;
        pauseReason: string | null;
      }[];
    };
    const row = body.runs.find((r) => r.runId === RUN_ID)!;
    expect(row.character).toBe("Fixturely");
    expect(row.playtimeMs).not.toBeNull();
    expect(row.tokens).not.toBeNull();
    // The actual figure is present as a figure — with a basis and a note — even
    // when there is nothing to bill; a blank cost must still say which nothing.
    expect(row.actualCost).not.toBeNull();
    expect(["reported", "none"]).toContain(row.actualCost!.basis);
    expect(row.actualCost!.note.length).toBeGreaterThan(0);
    // `expected` is deliberately absent: this row may not carry an estimate.
    expect(row.actualCost).not.toHaveProperty("expected");
  });

  test("/api/results defaults to the e90 group, and says how much it dropped", async () => {
    const runs = fixture();
    stamped(runs, TUPLE); // a six-hour tuple with no episode id: not a member
    const res = await api(runs)(new Request("http://x/api/results"));
    const body = (await res.json()) as {
      runs: { runId: string }[]; episode: string; filteredOut: number; includeOverrides: boolean;
    };
    expect(body.episode).toBe("e90");
    expect(body.includeOverrides).toBe(false);
    expect(body.runs).toHaveLength(0);
    expect(body.filteredOut).toBe(1);
  });

  test("a stamped e90 run is a member; overriding its leash takes it out until asked for", async () => {
    const runs = fixture();
    const e90 = { ...TUPLE, episode: "e90", episodeOverride: false };
    stamped(runs, e90);
    const members = (await (await api(runs)(new Request("http://x/api/results"))).json()) as {
      runs: { runId: string }[]; overridesExcluded: number;
    };
    expect(members.runs.map((r) => r.runId)).toEqual([RUN_ID]);

    stamped(runs, { ...e90, episodeOverride: true });
    const without = (await (await api(runs)(new Request("http://x/api/results"))).json()) as {
      runs: unknown[]; overridesExcluded: number;
    };
    expect(without.runs).toHaveLength(0);
    expect(without.overridesExcluded).toBe(1);
    const with_ = (await (await api(runs)(new Request("http://x/api/results?includeOverrides=1"))).json()) as {
      runs: { runId: string; episodeOverride: boolean }[];
    };
    expect(with_.runs[0]!.episodeOverride).toBe(true);
  });

  test("/api/ladder is the same projection under the same filter", async () => {
    const runs = fixture();
    stamped(runs, { ...TUPLE, episode: "e360", episodeOverride: false });
    const e360 = (await (await api(runs)(new Request("http://x/api/ladder?episode=e360"))).json()) as {
      runs: { runId: string }[]; episode: string;
    };
    expect(e360.episode).toBe("e360");
    expect(e360.runs.map((r) => r.runId)).toEqual([RUN_ID]);
    const e90 = (await (await api(runs)(new Request("http://x/api/ladder"))).json()) as { runs: unknown[] };
    expect(e90.runs).toHaveLength(0);
  });

  test("the freeplay ladder holds an overridden run: an id that pins nothing has no membership to lose", async () => {
    const runs = fixture();
    stamped(runs, { ...TUPLE, episode: "freeplay", episodeOverride: true });
    const field = (await (await api(runs)(new Request("http://x/api/ladder?episode=freeplay"))).json()) as {
      runs: { runId: string }[]; includeOverrides: boolean; overridesExcluded: number;
    };
    expect(field.runs.map((r) => r.runId)).toEqual([RUN_ID]);
    expect(field.overridesExcluded).toBe(0);
    // The scored ladders are unchanged: there, an override is a real exclusion.
    stamped(runs, { ...TUPLE, episode: "e90", episodeOverride: true });
    const e90 = (await (await api(runs)(new Request("http://x/api/ladder?episode=e90"))).json()) as {
      runs: unknown[]; overridesExcluded: number;
    };
    expect(e90.runs).toHaveLength(0);
    expect(e90.overridesExcluded).toBe(1);
  });

  test("probing has no ladder (operator, 2026-08-29), but its runs still list", async () => {
    const runs = fixture();
    stamped(runs, { ...TUPLE, episode: "probing", episodeOverride: false });
    expect((await api(runs)(new Request("http://x/api/ladder?episode=probing"))).status).toBe(400);
    // The id is untouched everywhere else: the runs are listed, not hidden.
    const listed = (await (await api(runs)(new Request("http://x/api/results?episode=probing"))).json()) as {
      runs: { runId: string }[];
    };
    expect(listed.runs.map((r) => r.runId)).toEqual([RUN_ID]);
  });

  test("harness is a tag on every results row, not a partition; ?harness= is an optional filter defaulting to all", async () => {
    const runs = fixture();
    stamped(runs, { ...TUPLE, harness: "claude-code" });

    const all = (await (await api(runs)(new Request("http://x/api/results?episode=all"))).json()) as {
      harness: string;
      runs: { runId: string; harness: string | null; unscored: string | null }[];
    };
    expect(all.harness).toBe("all");
    const row = all.runs.find((r) => r.runId === RUN_ID)!;
    expect(row.harness).toBe("claude-code");
    expect(row.unscored).toBe("unscored (live)");

    const only = (await (await api(runs)(new Request("http://x/api/results?episode=all&harness=claude-code"))).json()) as {
      harness: string; runs: { runId: string }[]; filteredOut: number;
    };
    expect(only.harness).toBe("claude-code");
    expect(only.runs.map((r) => r.runId)).toContain(RUN_ID);

    const none = (await (await api(runs)(new Request("http://x/api/results?episode=all&harness=wrathbench"))).json()) as {
      runs: { runId: string }[]; filteredOut: number;
    };
    expect(none.runs.map((r) => r.runId)).not.toContain(RUN_ID);
    expect(none.filteredOut).toBeGreaterThanOrEqual(1);

    expect((await api(runs)(new Request("http://x/api/results?harness=bogus"))).status).toBe(400);
    expect((await api(runs)(new Request("http://x/api/models?harness=bogus"))).status).toBe(400);
  });

  test("an unknown ?episode= is a 400, never a silent fallback to the default", async () => {
    const res = await api(fixture())(new Request("http://x/api/results?episode=e42"));
    expect(res.status).toBe(400);
  });

  test("/api/episodes serves the table and counts members apart from labels", async () => {
    const runs = fixture();
    stamped(runs, { ...TUPLE, episode: "e90", episodeOverride: true });
    const body = (await (await api(runs)(new Request("http://x/api/episodes"))).json()) as {
      episodes: { id: string; minutes: number | null; toolCalls: number | null; summary: string;
        members: number; overrides: number; derived: number; lapsed: number }[];
      untiered: number;
    };
    expect(body.episodes.map((e) => e.id)).toEqual(["e90", "e360", "probing", "freeplay", "deadmines-solo", "onyxia-solo", "naxxramas-solo", "deadmines", "arena", "arena-five"]);
    const e90 = body.episodes[0]!;
    expect(e90.minutes).toBe(90);
    expect(e90.toolCalls).toBe(3000);
    expect(e90.summary.length).toBeGreaterThan(80);
    // `lapsed` is the attempt-not-episode bucket: stamped with the id, never
    // a recorded episode. Nothing in the fixture ended that way, so it is
    // zero here.
    expect(e90).toMatchObject({ members: 0, overrides: 1, derived: 0, lapsed: 0 });
    expect(body.untiered).toBe(0);
  });

  /**
   * A freeplay chain a1 → a2 → a3, each attempt a run directory of its own.
   * Enough of one for the lineage walk and the episode gate: the stamped
   * episode, the predecessor, a started-at, and one state row so the track has
   * a point to serve.
   */
  function chainFixture(): string {
    const runs = tempDir("viewer-track-character-");
    const comparability = comparabilityOf(
      configFromArgs(["--episode", "freeplay", "--model", "m"]),
      "harness-0.5",
    );
    const ids = ["a1", "a2", "a3"];
    ids.forEach((id, i) => {
      const dir = join(runs, id);
      mkdirSync(dir, { recursive: true });
      const startedAt = (i + 1) * 1000;
      const config = { model: "m", driver: "openai", character: "Bromdir", ...(i === 0 ? {} : { continuedFrom: ids[i - 1] }) };
      writeFileSync(
        join(dir, "meta.json"),
        JSON.stringify({ runId: id, harnessVersion: "harness-0.5", startedAt, config, comparability }),
      );
      // One model response apiece: a launch that produced nothing is stillborn,
      // and a stillborn launch is not an attempt at the character.
      writeFileSync(
        join(dir, "trajectory.jsonl"),
        [
          JSON.stringify({ ts: startedAt, t: "meta", runId: id }),
          JSON.stringify({ ts: startedAt + 1, t: "response", turn: 1 }),
        ].join("\n") + "\n",
      );
      const db = new Database(join(dir, "run.sqlite"));
      db.run(`CREATE TABLE run (run_id TEXT PRIMARY KEY, model TEXT, driver TEXT, harness_version TEXT, started_at INTEGER, ended_at INTEGER, termination_reason TEXT, pause_reason TEXT, config_json TEXT)`);
      db.run(`INSERT INTO run VALUES (?,?,?,?,?,?,?,?,?)`, [id, "m", "openai", "harness-0.5", startedAt, startedAt + 100, "idle", null, JSON.stringify(config)]);
      db.run(`CREATE TABLE state (run_id TEXT, ts INTEGER, level INTEGER, xp INTEGER, map INTEGER, x REAL, y REAL, z REAL, event_count INTEGER, last_seq INTEGER, turn INTEGER)`);
      db.run(`INSERT INTO state VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [id, startedAt + 10, 5, 100, 0, -6240, 380, 385, 1, 1, 1]);
      db.close();
    });
    return runs;
  }

  /*
   * The map's transport steps between a character's attempts, so the
   * track carries the neighbours the run page's `character` names — not the
   * chain, not its totals, which would make a replay's fetch a run page's.
   */
  test("a freeplay attempt's track names the attempts either side of it", async () => {
    const runs = chainFixture();
    const handle = api(runs);
    const trackOf = async (id: string): Promise<Record<string, unknown> | undefined> =>
      ((await (await handle(new Request(`http://x/api/run/${id}/track`))).json()) as {
        character?: Record<string, unknown>;
      }).character;

    expect(await trackOf("a2")).toEqual({
      characterId: "a1",
      attempt: 2,
      attempts: 3,
      previous: "a1",
      next: "a3",
    });
    // The ends of the chain have one way each, and the same identity.
    expect(await trackOf("a1")).toMatchObject({ attempt: 1, previous: null, next: "a2" });
    expect(await trackOf("a3")).toMatchObject({ attempt: 3, previous: "a2", next: null });
  });

  /*
   * `/api/character/<id>` is the whole chain — the view every
   * attempt's page carries a card of, plus the level and XP series across all
   * of it, each sample told from the attempt it came from so a chart can mark
   * the session boundaries.
   */
  test("/api/character/<id> serves the whole chain and its stitched series", async () => {
    const runs = chainFixture();
    const body = (await (await api(runs)(new Request("http://x/api/character/a1"))).json()) as {
      character: { characterId: string; attempts: number; runs: { runId: string }[] };
      states: { runId: string; attempt: number; ts: number; level: number | null }[];
    };
    expect(body.character.characterId).toBe("a1");
    expect(body.character.attempts).toBe(3);
    expect(body.character.runs.map((r) => r.runId)).toEqual(["a1", "a2", "a3"]);
    // One state row per attempt in the fixture, in attempt order, each naming
    // its own run: that pairing is the only thing that marks a seam.
    expect(body.states.map((p) => [p.runId, p.attempt])).toEqual([
      ["a1", 1],
      ["a2", 2],
      ["a3", 3],
    ]);
    expect(body.states.every((p) => p.level === 5)).toBe(true);
  });
});

/**
 * The whole-fleet listing, and the two per-run routes that ask for it.
 *
 * `/api/run/<id>` and its `/track` build the character view from the listing
 * on a freeplay run, and the publisher fetches both for every run with eight
 * parallel workers. Unmemoised that was a fleet-wide store query per run —
 * hundreds in a few seconds, which is what ran ClickHouse out of memory. The
 * two facts pinned here are the ones the fix rests on: a burst shares one
 * build, and the window does expire.
 */
describe("the listing is built once per window", () => {
  const FREE_RUN = "freeplay-run-1";

  /** One freeplay run, which is what makes the per-run routes read the listing. */
  function freeplayFixture(): string {
    const runs = tempDir("viewer-listing-");
    const dir = join(runs, FREE_RUN);
    mkdirSync(dir, { recursive: true });
    const startedAt = Date.now() - 10_000;
    const comparability = comparabilityOf(
      configFromArgs(["--episode", "freeplay", "--model", "m"]),
      "harness-test",
    );
    writeFileSync(
      join(dir, "meta.json"),
      JSON.stringify({
        runId: FREE_RUN,
        harnessVersion: "harness-test",
        startedAt,
        config: { model: "m", driver: "openai", character: "Freely" },
        comparability,
      }),
    );
    writeFileSync(
      join(dir, "trajectory.jsonl"),
      [
        { ts: startedAt, t: "meta", runId: FREE_RUN, harnessVersion: "harness-test" },
        { ts: startedAt + 1, t: "response", turn: 1, message: { role: "assistant", content: "hi" } },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );
    const db = new Database(join(dir, "run.sqlite"));
    db.run(
      `CREATE TABLE run (run_id TEXT PRIMARY KEY, model TEXT, driver TEXT, harness_version TEXT,
         started_at INTEGER, ended_at INTEGER, termination_reason TEXT, pause_reason TEXT, config_json TEXT)`,
    );
    db.run(`INSERT INTO run VALUES (?,?,?,?,?,?,?,?,?)`, [
      FREE_RUN, "m", "openai", "harness-test", startedAt, startedAt + 5_000, "episode-limit", null, null,
    ]);
    db.close();
    return runs;
  }

  /**
   * The real local store, counting the two fleet-wide reads a build makes.
   *
   * `tick` is how long the build is made to appear to take: the fixture builds
   * in a millisecond, so without it a window stamped when the build *starts*
   * and one stamped when it *settles* are indistinguishable, and the second is
   * what the fleet needs.
   */
  function countingStore(
    runsDir: string,
    onRead: () => void = () => {},
  ): { store: RunStore; counts: { runRows: number; latestReadings: number } } {
    const inner = localRunStore(runsDir);
    const counts = { runRows: 0, latestReadings: 0 };
    const store: RunStore = {
      ...inner,
      runRows: () => {
        counts.runRows += 1;
        onRead();
        return inner.runRows();
      },
      latestReadings: () => {
        counts.latestReadings += 1;
        return inner.latestReadings();
      },
    };
    return { store, counts };
  }

  test("a burst of run pages pays for one build, and a later one rebuilds", async () => {
    const runs = freeplayFixture();
    const { store, counts } = countingStore(runs);
    const handle = createApi({
      runsDir: runs,
      tilesDir: join(runs, "..", "minimap"),
      moduleUrl: "http://127.0.0.1:1",
      store,
    });
    // `createApi` has no clock of its own to inject, and the window is measured
    // in seconds a test must not spend. The global clock is the injection
    // point, restored whatever happens.
    const realNow = Date.now;
    let clock = realNow();
    Date.now = () => clock;
    try {
      const burst = await Promise.all(
        Array.from({ length: 16 }, () => handle(new Request(`http://x/api/run/${FREE_RUN}`))),
      );
      expect(burst.map((r) => r.status)).toEqual(Array.from({ length: 16 }, () => 200));
      expect(counts.runRows).toBe(1);
      expect(counts.latestReadings).toBe(1);

      // Back-to-back inside the window, and the other route that reads it.
      await handle(new Request(`http://x/api/run/${FREE_RUN}`));
      await handle(new Request(`http://x/api/run/${FREE_RUN}/track`));
      expect(counts.runRows).toBe(1);

      clock += RESULT_RUNS_CACHE_MS;
      await handle(new Request(`http://x/api/run/${FREE_RUN}`));
      expect(counts.runRows).toBe(2);
      expect(counts.latestReadings).toBe(2);
    } finally {
      Date.now = realNow;
      rmSync(runs, { recursive: true, force: true });
    }
  });

  test("the window starts when the build finishes, not when it starts", async () => {
    const runs = freeplayFixture();
    // A build that takes the whole window: stamped at its start, the rows it
    // produced would already be stale the moment they existed.
    const { store, counts } = countingStore(runs, () => {
      clock += RESULT_RUNS_CACHE_MS;
    });
    const handle = createApi({
      runsDir: runs,
      tilesDir: join(runs, "..", "minimap"),
      moduleUrl: "http://127.0.0.1:1",
      store,
    });
    const realNow = Date.now;
    let clock = realNow();
    Date.now = () => clock;
    try {
      await handle(new Request(`http://x/api/run/${FREE_RUN}`));
      await handle(new Request(`http://x/api/run/${FREE_RUN}`));
      expect(counts.runRows).toBe(1);
    } finally {
      Date.now = realNow;
      rmSync(runs, { recursive: true, force: true });
    }
  });

  /**
   * The local store with each listing build's one corpus-wide series read
   * (`stateRowsByRun`, which nothing else reads) counted and held at a gate
   * the test opens, so a build can be caught in flight; and failing on
   * demand.
   */
  function gatedStore(runsDir: string): {
    store: RunStore;
    builds: () => number;
    /** How many builds' series reads have returned. */
    read: () => number;
    hold: () => () => void;
    fail: (on: boolean) => void;
  } {
    const inner = localRunStore(runsDir);
    let builds = 0;
    let read = 0;
    let gate: Promise<void> | null = null;
    let failing = false;
    const store: RunStore = {
      ...inner,
      stateRowsByRun: async (ids) => {
        builds += 1;
        if (gate !== null) await gate;
        if (failing) throw new Error("store unreachable");
        const out = await inner.stateRowsByRun(ids);
        read += 1;
        return out;
      },
    };
    return {
      store,
      builds: () => builds,
      read: () => read,
      hold: () => {
        let open = () => {};
        gate = new Promise<void>((resolve) => (open = resolve));
        return () => {
          gate = null;
          open();
        };
      },
      fail: (on) => void (failing = on),
    };
  }

  /** Let every settled promise's callbacks run. */
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  /** Wait for a build behind an answer to reach its series read: it starts with the store's other reads. */
  async function until(done: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(done()).toBe(true);
  }

  test("past the window the held listing is served at once, and one build runs behind it for every caller", async () => {
    const runs = freeplayFixture();
    const { store, builds, read, hold } = gatedStore(runs);
    const handle = createApi({ runsDir: runs, tilesDir: join(runs, "..", "minimap"), moduleUrl: "http://127.0.0.1:1", store });
    const realNow = Date.now;
    let clock = realNow();
    Date.now = () => clock;
    try {
      // The first request after a start waits for the build: there is nothing to serve.
      const first = await (await handle(new Request("http://x/api/results?episode=all"))).text();
      expect(builds()).toBe(1);

      clock += RESULT_RUNS_CACHE_MS;
      const open = hold();
      // Answered while the next build is held at the gate: none of these waited on it.
      const during = await Promise.all(
        Array.from({ length: 8 }, () => handle(new Request("http://x/api/results?episode=all")).then((r) => r.text())),
      );
      await until(() => builds() === 2);
      // The same listing as before: `now` is the request's, and the clock has not moved since.
      const before = await (await handle(new Request("http://x/api/results?episode=all"))).text();
      for (const body of during) expect(body).toBe(before);
      expect(JSON.parse(before).runs).toEqual(JSON.parse(first).runs);
      expect(builds()).toBe(2);

      open();
      await until(() => read() === 2);
      await settle();
      // The finished build is the listing now, its window stamped when it settled: inside it, no build.
      clock += RESULT_RUNS_CACHE_MS - 1;
      await handle(new Request("http://x/api/results?episode=all"));
      await settle();
      expect(builds()).toBe(2);
    } finally {
      Date.now = realNow;
    }
  });

  test("a listing older than RESULT_RUNS_STALE_MS is not served: the caller waits for the build", async () => {
    const runs = freeplayFixture();
    const { store, builds, hold } = gatedStore(runs);
    const handle = createApi({ runsDir: runs, tilesDir: join(runs, "..", "minimap"), moduleUrl: "http://127.0.0.1:1", store });
    const realNow = Date.now;
    let clock = realNow();
    Date.now = () => clock;
    try {
      await handle(new Request("http://x/api/results"));
      clock += RESULT_RUNS_STALE_MS;
      const open = hold();
      let answered = false;
      const waiting = handle(new Request("http://x/api/results")).then((r) => {
        answered = true;
        return r;
      });
      await until(() => builds() === 2);
      expect(answered).toBe(false);
      open();
      expect((await waiting).status).toBe(200);
      // Just inside the cap it would have been served at once.
      clock += RESULT_RUNS_STALE_MS - 1;
      const closed = hold();
      expect((await handle(new Request("http://x/api/results"))).status).toBe(200);
      await until(() => builds() === 3);
      closed();
    } finally {
      Date.now = realNow;
    }
  });

  test("a build that fails behind a stale answer replaces nothing, and the next caller starts another", async () => {
    const runs = freeplayFixture();
    const { store, builds, fail } = gatedStore(runs);
    const handle = createApi({ runsDir: runs, tilesDir: join(runs, "..", "minimap"), moduleUrl: "http://127.0.0.1:1", store });
    const realNow = Date.now;
    let clock = realNow();
    Date.now = () => clock;
    try {
      const first = (await (await handle(new Request("http://x/api/results"))).json()) as { runs: unknown[] };
      clock += RESULT_RUNS_CACHE_MS;
      fail(true);
      const stale = await handle(new Request("http://x/api/results"));
      expect(stale.status).toBe(200);
      expect(((await stale.json()) as { runs: unknown[] }).runs).toEqual(first.runs);
      await until(() => builds() === 2);
      await settle();
      fail(false);
      // The failure is not the listing: the held one is served again, and the next build starts.
      const again = await handle(new Request("http://x/api/results"));
      expect(((await again.json()) as { runs: unknown[] }).runs).toEqual(first.runs);
      await until(() => builds() === 3);
    } finally {
      Date.now = realNow;
    }
  });

  /** The local store whose listing builds are held, build by build, until `release(n)` (1-based) lets the n-th go. */
  function hangingStore(runsDir: string): { store: RunStore; builds: () => number; read: () => number; hang: (n: number) => void; release: (n: number) => void } {
    const inner = localRunStore(runsDir);
    let builds = 0;
    let read = 0;
    const gates = new Map<number, { wait: Promise<void>; open: () => void }>();
    const store: RunStore = {
      ...inner,
      stateRowsByRun: async (ids) => {
        const n = ++builds;
        const gate = gates.get(n);
        if (gate !== undefined) await gate.wait;
        const out = await inner.stateRowsByRun(ids);
        read += 1;
        return out;
      },
    };
    return {
      store,
      builds: () => builds,
      read: () => read,
      hang: (n) => {
        let open = () => {};
        const wait = new Promise<void>((resolve) => (open = resolve));
        gates.set(n, { wait, open });
      },
      release: (n) => gates.get(n)?.open(),
    };
  }

  test("a build that never settles holds no one for good: past RESULT_RUNS_BUILD_MS the next caller starts another", async () => {
    const runs = freeplayFixture();
    const { store, builds, hang } = hangingStore(runs);
    const handle = createApi({ runsDir: runs, tilesDir: join(runs, "..", "minimap"), moduleUrl: "http://127.0.0.1:1", store });
    const realNow = Date.now;
    let clock = realNow();
    Date.now = () => clock;
    try {
      await handle(new Request("http://x/api/results"));
      // The store stops answering: the build started behind the next stale answer never settles.
      hang(2);
      clock += RESULT_RUNS_CACHE_MS;
      expect((await handle(new Request("http://x/api/results"))).status).toBe(200);
      await until(() => builds() === 2);
      // The held listing is now too old to serve, and the hung build is past its ceiling: a caller is answered off a new build.
      clock += RESULT_RUNS_STALE_MS;
      const res = await Promise.race([
        handle(new Request("http://x/api/results")),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_000)),
      ]);
      expect(res?.status).toBe(200);
      expect(builds()).toBe(3);
    } finally {
      Date.now = realNow;
    }
  });

  test("an abandoned build that settles late does not replace a listing built after it", async () => {
    const runs = freeplayFixture();
    const { store, builds, read, hang, release } = hangingStore(runs);
    const handle = createApi({ runsDir: runs, tilesDir: join(runs, "..", "minimap"), moduleUrl: "http://127.0.0.1:1", store });
    const realNow = Date.now;
    let clock = realNow();
    Date.now = () => clock;
    try {
      await handle(new Request("http://x/api/results"));
      hang(2);
      clock += RESULT_RUNS_CACHE_MS;
      await handle(new Request("http://x/api/results"));
      await until(() => builds() === 2);
      // Build 2 is past its ceiling: build 3 starts behind the stale answer, and settles.
      clock += RESULT_RUNS_BUILD_MS;
      await handle(new Request("http://x/api/results"));
      await until(() => read() === 2);
      await settle();
      // Build 2 settles at the end of build 3's window. Had it replaced build 3's
      // listing, its window would run on past the next ask and no build would start.
      clock += RESULT_RUNS_CACHE_MS - 1;
      release(2);
      await until(() => read() === 3);
      await settle();
      clock += 2;
      await handle(new Request("http://x/api/results"));
      await until(() => builds() === 4);
    } finally {
      Date.now = realNow;
    }
  });

  test("staleListing makes the next caller wait for a build started after it, inside the window too", async () => {
    const runs = freeplayFixture();
    const { store, builds, hang, release } = hangingStore(runs);
    const handle = createApi({ runsDir: runs, tilesDir: join(runs, "..", "minimap"), moduleUrl: "http://127.0.0.1:1", store });
    await handle(new Request("http://x/api/results"));
    expect(builds()).toBe(1);
    handle.staleListing();
    hang(2);
    let answered = false;
    const waiting = handle(new Request("http://x/api/results")).then((r) => {
      answered = true;
      return r;
    });
    await until(() => builds() === 2);
    expect(answered).toBe(false);
    release(2);
    expect((await waiting).status).toBe(200);
    // And that build is the listing: inside its window, no other starts.
    await handle(new Request("http://x/api/results"));
    expect(builds()).toBe(2);
  });
});
