import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyPath,
  describeReport,
  emptyState,
  errorText,
  hashBody,
  LIVE_PATH,
  loadState,
  MANIFEST_PATH,
  planPrune,
  publish,
  publishLoop,
  publishPass,
  PublishError,
  saveState,
  SecretScanHit,
  type ObjectStore,
  type PassRenderer,
  type PublishReport,
  type PublishState,
  type SnapshotArtifact,
  type SnapshotResult,
  type StateIo,
  traceSegmentPath,
} from "./publish-core";
import { SEG_MS } from "@wrathbench/inspector/codec/trace";
import { SecretScanner } from "../runner/src/secret-scan";

/**
 * The engine's whole job is ordering, diffing and pruning, and all three are
 * invisible until something goes wrong in production — a torn generation, a
 * bucket that costs a PUT per object per minute, a bucket that grows forever.
 * So the bucket is a fake that records every call in order, and these tests
 * assert against that transcript. No network, no `data/`, no credentials.
 */

// ------------------------------------------------------------- the fake bucket

interface Call {
  op: "put" | "delete";
  path: string;
  body?: string;
  contentType?: string;
  cacheControl?: string;
}

class FakeStore implements ObjectStore {
  readonly calls: Call[] = [];
  readonly objects = new Map<string, string>();
  /** Keys whose PUT rejects, simulating a transient S3 failure. */
  failPuts = new Set<string>();
  /** Keys whose DELETE rejects. */
  failDeletes = new Set<string>();

  async put(path: string, blob: string | Blob, opts: { contentType: string; cacheControl: string }): Promise<void> {
    // A clip arrives as the file; held as its bytes' text so a test can compare it.
    const body = typeof blob === "string" ? blob : await blob.text();
    this.calls.push({ op: "put", path, body, contentType: opts.contentType, cacheControl: opts.cacheControl });
    if (this.failPuts.has(path)) throw new Error(`fake S3: PUT ${path} refused`);
    this.objects.set(path, body);
  }

  async delete(path: string): Promise<void> {
    this.calls.push({ op: "delete", path });
    if (this.failDeletes.has(path)) throw new Error(`fake S3: DELETE ${path} refused`);
    this.objects.delete(path);
  }

  puts(): string[] {
    return this.calls.filter((c) => c.op === "put").map((c) => c.path);
  }

  deletes(): string[] {
    return this.calls.filter((c) => c.op === "delete").map((c) => c.path);
  }

  reset(): void {
    this.calls.length = 0;
  }
}

// ------------------------------------------------------------------- fixtures

const IMMUTABLE = "public, max-age=31536000, immutable";
const MUTABLE = "public, max-age=30";

function json(path: string, body: unknown, cacheControl = IMMUTABLE): SnapshotArtifact {
  return { path, body: JSON.stringify(body), contentType: "application/json", cacheControl };
}

interface RunSpec {
  id: string;
  ver: string;
  /** Anything that changes the body; defaults to the version stamp. */
  payload?: unknown;
}

/** Per-aggregate content versions. Defaulting both to `gen` is the pre-#38 layout. */
interface AggVersions {
  "runs.json"?: string;
  "ladder.json"?: string;
}

/**
 * A full artifact set: two aggregates, a detail and a track per run, plus the
 * two mutable files. Shaped like the layout in `docs/PUBLIC-DASHBOARD.md`.
 *
 * Each aggregate sits at `v1/snap/<its own version>/<name>` and the manifest
 * indexes them (`result.snap`). `vers` defaults both to `gen`, which is exactly
 * the pre-2026-09-04 shape where one stamp prefixed the whole set — so a test
 * that does not care about per-artifact addressing reads the same as before.
 *
 * Every body carries a `generatedAt` envelope, exactly as the renderer's do —
 * which is the whole reason key-addressed diffing exists. Pass `stamp` to
 * re-render the same logical snapshot a minute later: same versions, same run
 * versions, every body different.
 */
function snapshot(gen: string, runs: RunSpec[], aggregate: unknown = "aggregate", stamp: string = gen, vers: AggVersions = {}): SnapshotResult {
  const env = { generatedAt: stamp };
  const artifacts: SnapshotArtifact[] = [];
  for (const r of runs) {
    artifacts.push(json(`v1/run/${r.id}/${r.ver}/detail.json`, { ...env, body: r.payload ?? r.ver }));
    artifacts.push(json(`v1/run/${r.id}/${r.ver}/track.json`, { ...env, body: r.payload ?? r.ver }));
  }
  const snap: Record<string, string> = {
    "runs.json": `v1/snap/${vers["runs.json"] ?? gen}/runs.json`,
    "ladder.json": `v1/snap/${vers["ladder.json"] ?? gen}/ladder.json`,
  };
  artifacts.push(json(snap["runs.json"]!, { ...env, gen, aggregate, runs: runs.map((r) => r.id) }));
  artifacts.push(json(snap["ladder.json"]!, { ...env, gen, aggregate }));
  artifacts.push(json(LIVE_PATH, { ...env, gen }, MUTABLE));
  artifacts.push(json(MANIFEST_PATH, { ...env, gen, artifacts: snap }, MUTABLE));
  return { gen, snap, artifacts };
}

/** Index of a key in a call transcript; -1 when it never happened. */
const at = (paths: string[], path: string): number => paths.indexOf(path);

// ---------------------------------------------------------------------- layout

describe("classifyPath", () => {
  test("a malformed or unknown key is `other`, never a guess", () => {
    // `other` is the kind pruning refuses to touch, so misreading a key here is
    // the one classification mistake that could delete something live.
    expect(classifyPath("v1/run/only-an-id/detail.json").kind).toBe("other");
    expect(classifyPath("v1/snap/20260825T120000Z").kind).toBe("other");
    expect(classifyPath("v1/attribution.json").kind).toBe("other");
    expect(classifyPath("").kind).toBe("other");
  });
});

// --------------------------------------------------------------------- ordering

describe("upload ordering", () => {
  test("every run object precedes every aggregate, live precedes the manifest, and the manifest is strictly last", async () => {
    const store = new FakeStore();
    const state = emptyState();
    const result = snapshot("gen1", [
      { id: "runA", ver: "v1" },
      { id: "runB", ver: "v1" },
    ]);

    await publish(result, store, state);
    const puts = store.puts();

    const lastRun = Math.max(...puts.filter((p) => p.startsWith("v1/run/")).map((p) => at(puts, p)));
    const firstSnap = Math.min(...puts.filter((p) => p.startsWith("v1/snap/")).map((p) => at(puts, p)));
    expect(lastRun).toBeLessThan(firstSnap);
    expect(firstSnap).toBeLessThan(at(puts, LIVE_PATH));
    expect(at(puts, LIVE_PATH)).toBeLessThan(at(puts, MANIFEST_PATH));
    expect(at(puts, MANIFEST_PATH)).toBe(puts.length - 1);
    expect(puts).toHaveLength(result.artifacts.length);
  });

  test("a result renders no manifest: nothing flips and nothing is pruned", async () => {
    const store = new FakeStore();
    const state = emptyState();
    const result = snapshot("gen1", [{ id: "runA", ver: "v1" }]);
    result.artifacts = result.artifacts.filter((a) => a.path !== MANIFEST_PATH);

    const report = await publish(result, store, state);
    expect(report.flipped).toBe(false);
    expect(state.gens).toEqual([]);
    expect(store.deletes()).toEqual([]);
  });
});

describe("rendered results are validated before anything is written", () => {
  test("a manifest entry no artifact backs is refused — the flip would point at nothing", async () => {
    const store = new FakeStore();
    const result = snapshot("gen2", []);
    result.snap["models.json"] = "v1/snap/deadbeef/models.json";
    await expect(publish(result, store, emptyState())).rejects.toThrow(
      /the manifest names v1\/snap\/deadbeef\/models\.json for models\.json but the pass renders no such artifact/,
    );
    expect(store.calls).toEqual([]);
  });

  test("two artifacts on one key are refused", async () => {
    const store = new FakeStore();
    const result = snapshot("gen1", []);
    result.artifacts.push(json(`v1/snap/gen1/runs.json`, { other: true }));
    await expect(publish(result, store, emptyState())).rejects.toThrow(/two artifacts claim the key/);
    expect(store.calls).toEqual([]);
  });
});

// ---------------------------------------------------------------------- diffing

describe("diffing", () => {
  test("re-publishing an identical result costs zero PUTs", async () => {
    const store = new FakeStore();
    const state = emptyState();
    const result = snapshot("gen1", [{ id: "runA", ver: "v1" }]);

    const first = await publish(result, store, state);
    expect(first.put).toHaveLength(result.artifacts.length);
    expect(first.unchanged).toBe(0);

    store.reset();
    const second = await publish(result, store, state);
    expect(second.put).toEqual([]);
    expect(second.unchanged).toBe(result.artifacts.length);
    expect(store.puts()).toEqual([]);
    // The flip is still true: the bucket's manifest already IS this one.
    expect(second.flipped).toBe(true);
  });

  test("only the aggregate that moved is rewritten — the rest keep their keys and cost nothing", async () => {
    // The whole of GitHub issue #38. One hash over the set meant a live run
    // taking a turn rewrote every aggregate under a fresh prefix; per-artifact
    // versions make the pass cost the artifacts that actually changed.
    const store = new FakeStore();
    const state = emptyState();
    const before = snapshot("gen1", [{ id: "runA", ver: "v1" }], "aggregate", "gen1", { "runs.json": "r1", "ladder.json": "l1" });
    await publish(before, store, state);
    const first = store.puts().length;

    store.reset();
    // A live run took a turn: `runs.json` moved, the ladder did not.
    const after = snapshot("gen2", [{ id: "runA", ver: "v2" }], "aggregate", "gen2", { "runs.json": "r2", "ladder.json": "l1" });
    await publish(after, store, state);

    const puts = store.puts();
    expect(puts).toEqual([
      "v1/run/runA/v2/detail.json",
      "v1/run/runA/v2/track.json",
      "v1/snap/r2/runs.json",
      LIVE_PATH,
      MANIFEST_PATH,
    ]);
    // Named by the manifest, still in the bucket, and not paid for again.
    expect(puts).not.toContain("v1/snap/l1/ladder.json");
    expect(store.objects.has("v1/snap/l1/ladder.json")).toBe(true);
    expect(first).toBeGreaterThan(puts.length);
    // The flip is still last, and the previous aggregate is still there for a
    // reader holding the previous manifest.
    expect(at(puts, MANIFEST_PATH)).toBe(puts.length - 1);
    expect(store.objects.has("v1/snap/r1/runs.json")).toBe(true);
  });
});

// ------------------------------------------------------- path-addressed skipping

describe("immutable keys are addressed by path, not by body", () => {
  test("an idle fleet costs exactly one PUT per pass — live.json and nothing else", async () => {
    const store = new FakeStore();
    const state = emptyState();
    const runs = [{ id: "runA", ver: "v1" }, { id: "runB", ver: "v2" }];
    await publish(snapshot("gen1", runs, "agg", "t0"), store, state);

    store.reset();
    for (let pass = 1; pass <= 10; pass++) await publish(snapshot("gen1", runs, "agg", `t${pass}`), store, state);
    expect(store.puts()).toEqual(Array.from({ length: 10 }, () => LIVE_PATH));
  });

  test("a manifest whose PUT failed is retried on the next pass at the same generation", async () => {
    const store = new FakeStore();
    const state = emptyState();
    store.failPuts.add(MANIFEST_PATH);
    await expect(publish(snapshot("gen1", []), store, state)).rejects.toThrow(PublishError);
    expect(state.lastGen).toBeUndefined();

    store.failPuts.clear();
    store.reset();
    await publish(snapshot("gen1", [], "agg", "later"), store, state);
    // Not skipped: nothing ever recorded a manifest for gen1.
    expect(store.puts()).toContain(MANIFEST_PATH);
    expect(state.lastGen).toBe("gen1");
  });

  test("an immutable key that pruning deleted is uploaded again if it comes back", async () => {
    const store = new FakeStore();
    const state = emptyState();
    for (let i = 1; i <= 7; i++) await publish(snapshot(`gen${i}`, [{ id: "runA", ver: `v${i}` }], `agg${i}`), store, state);
    expect(store.objects.has("v1/run/runA/v1/detail.json")).toBe(false);

    store.reset();
    await publish(snapshot("gen8", [{ id: "runA", ver: "v1" }], "agg8"), store, state);
    expect(store.puts()).toContain("v1/run/runA/v1/detail.json");
  });
});

// ---------------------------------------------------------------- torn-read safety

describe("a failed wave aborts before the flip", () => {
  test("a per-run PUT failure leaves the manifest untouched and records the successes", async () => {
    const store = new FakeStore();
    const state = emptyState();
    store.failPuts.add("v1/run/runB/v1/detail.json");
    const result = snapshot("gen1", [
      { id: "runA", ver: "v1" },
      { id: "runB", ver: "v1" },
    ]);

    await expect(publish(result, store, state)).rejects.toThrow(PublishError);

    const puts = store.puts();
    expect(puts).not.toContain(MANIFEST_PATH);
    expect(puts).not.toContain(LIVE_PATH);
    expect(puts.some((p) => p.startsWith("v1/snap/"))).toBe(false);
    // Partial progress is kept: the siblings that landed are remembered, the
    // one that failed is not.
    expect(state.uploaded["v1/run/runA/v1/detail.json"]).toBeDefined();
    expect(state.uploaded["v1/run/runB/v1/track.json"]).toBeDefined();
    expect(state.uploaded["v1/run/runB/v1/detail.json"]).toBeUndefined();
    expect(state.gens).toEqual([]);
    expect(state.lastGen).toBeUndefined();
  });

  test("an aggregate PUT failure also stops short of the flip, keeping the previous generation whole", async () => {
    const store = new FakeStore();
    const state = emptyState();
    await publish(snapshot("gen1", [{ id: "runA", ver: "v1" }]), store, state);

    store.failPuts.add("v1/snap/gen2/ladder.json");
    store.reset();
    const err = await publish(snapshot("gen2", [{ id: "runA", ver: "v1" }], "next"), store, state).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PublishError);
    expect((err as PublishError).wave).toBe("aggregate");
    expect((err as PublishError).failures.map((f) => f.path)).toEqual(["v1/snap/gen2/ladder.json"]);
    expect(store.puts()).not.toContain(MANIFEST_PATH);
    // The bucket still advertises the old, complete generation.
    expect(store.objects.get(MANIFEST_PATH)).toContain("gen1");
    expect(state.lastGen).toBe("gen1");
  });
});

// ----------------------------------------------------------------- secret scan

describe("a body the secret scan refuses is never written", () => {
  /** A secret-shaped value assembled from parts, so this file holds none. */
  const LEAK = ["sk", "or", "v1", "0123456789abcdef".repeat(4)].join("-");
  const scanner = new SecretScanner();
  const scan = (body: string): ReturnType<SecretScanner["scan"]> => scanner.scan(body);

  test("a per-run body with a finding is withheld, its siblings land, and the manifest does not flip", async () => {
    const store = new FakeStore();
    const state = emptyState();
    const result = snapshot("gen1", [
      { id: "runA", ver: "v1" },
      { id: "runB", ver: "v1", payload: `the model printed ${LEAK}` },
    ]);
    const err = await publish(result, store, state, { scan }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PublishError);
    expect((err as PublishError).failures.map((f) => f.path).sort()).toEqual(["v1/run/runB/v1/detail.json", "v1/run/runB/v1/track.json"]);
    expect((err as PublishError).failures[0]?.error).toBeInstanceOf(SecretScanHit);
    // Nothing carrying the value reached the bucket, and no flip happened.
    for (const body of store.objects.values()) expect(body.includes(LEAK)).toBe(false);
    expect(store.puts()).not.toContain("v1/run/runB/v1/detail.json");
    expect(store.puts()).not.toContain(MANIFEST_PATH);
    expect(state.uploaded["v1/run/runA/v1/detail.json"]).toBeDefined();
    expect(state.uploaded["v1/run/runB/v1/detail.json"]).toBeUndefined();
    // The status names the object and the rule, never the value.
    expect(state.secretScan?.withheld).toEqual([
      { path: "v1/run/runB/v1/detail.json", findings: [{ rule: "openrouter-key", count: 1 }] },
      { path: "v1/run/runB/v1/track.json", findings: [{ rule: "openrouter-key", count: 1 }] },
    ]);
    expect(JSON.stringify(state).includes(LEAK)).toBe(false);
    expect(errorText(err).includes(LEAK)).toBe(false);
    expect(errorText(err)).toContain("withheld by the secret scan (openrouter-key ×1)");
  });

  test("an aggregate or live.json with a finding stops the flip, and the bucket keeps the last clean generation", async () => {
    const store = new FakeStore();
    const state = emptyState();
    await publish(snapshot("gen1", [{ id: "runA", ver: "v1" }]), store, state, { scan });

    store.reset();
    const err = await publish(snapshot("gen2", [{ id: "runA", ver: "v1" }], `aggregate with ${LEAK}`), store, state, { scan }).catch((e: unknown) => e);
    expect((err as PublishError).wave).toBe("aggregate");
    expect(store.puts()).not.toContain(MANIFEST_PATH);
    expect(store.objects.get(MANIFEST_PATH)).toContain("gen1");
    expect(state.lastGen).toBe("gen1");
  });
});

// ------------------------------------------------- secret scan: a held-back run

describe("a streamed run the secret scan refuses is held back, and the rest of the pass flips", () => {
  const LEAK = ["sk", "or", "v1", "0123456789abcdef".repeat(4)].join("-");
  const scanner = new SecretScanner();
  const scan = (body: string): ReturnType<SecretScanner["scan"]> => scanner.scan(body);

  interface Spec {
    id: string;
    ver: string;
    /** The entries body's text: a leak here is what trips the scan. */
    entries?: string;
  }

  /**
   * A renderer shaped like the real one: each run's detail, track and entries
   * stream through the sink one run at a time, and `runs.json` is built after
   * the stream, naming each run's objects by key, from what the sink answered.
   * `ignore` makes it a renderer that does not listen.
   */
  function renderer(runs: Spec[], ignore = false): PassRenderer {
    return async (sink) => {
      const rows: { runId: string; entries: string | null }[] = [];
      for (const r of runs) {
        const base = `v1/run/${r.id}/${r.ver}`;
        const held = await sink([
          json(`${base}/detail.json`, { detail: r.ver }),
          json(`${base}/track.json`, { track: r.ver }),
          json(`${base}/entries.json`, { entries: r.entries ?? r.ver }),
        ]);
        const h = ignore ? undefined : held.find((x) => x.runId === r.id);
        const ver = h === undefined ? r.ver : h.previous;
        rows.push({ runId: r.id, entries: ver === null ? null : `v1/run/${r.id}/${ver}/entries.json` });
      }
      const runsBody = JSON.stringify({ runs: rows });
      const runsKey = `v1/snap/${hashBody(runsBody).slice(0, 12)}/runs.json`;
      const gen = hashBody(runsKey).slice(0, 12);
      return {
        gen,
        snap: { "runs.json": runsKey },
        artifacts: [
          { path: runsKey, body: runsBody, contentType: "application/json", cacheControl: IMMUTABLE },
          json(LIVE_PATH, { gen }, MUTABLE),
          json(MANIFEST_PATH, { gen, artifacts: { "runs.json": runsKey } }, MUTABLE),
        ],
      };
    };
  }

  /** What the bucket's manifest says each run points at. */
  const named = (store: FakeStore): Record<string, string | null> => {
    const manifest = JSON.parse(store.objects.get(MANIFEST_PATH)!) as { artifacts: Record<string, string> };
    const rows = (JSON.parse(store.objects.get(manifest.artifacts["runs.json"]!)!) as { runs: { runId: string; entries: string | null }[] }).runs;
    return Object.fromEntries(rows.map((r) => [r.runId, r.entries]));
  };
  const under = (store: FakeStore, prefix: string): string[] => [...store.objects.keys()].filter((k) => k.startsWith(prefix)).sort();

  test("a run with a published version whose new entries body is withheld stays at that version; the others advance", async () => {
    const store = new FakeStore();
    const state = emptyState();
    await publishPass(renderer([{ id: "runA", ver: "v1" }, { id: "runB", ver: "v1" }]), store, state, { scan });

    const lines: string[] = [];
    const report = await publishPass(
      renderer([
        { id: "runA", ver: "v2" },
        { id: "runB", ver: "v2", entries: `the model printed ${LEAK}` },
        { id: "runC", ver: "v1" },
      ]),
      store,
      state,
      { scan, log: (l) => lines.push(l) },
    );

    expect(report.flipped).toBe(true);
    expect(report.heldBack).toEqual(["runB"]);
    expect(named(store)).toEqual({
      runA: "v1/run/runA/v2/entries.json",
      runB: "v1/run/runB/v1/entries.json",
      runC: "v1/run/runC/v1/entries.json",
    });
    // None of runB's new version was written, not even its clean objects; the published one is whole.
    expect(under(store, "v1/run/runB/")).toEqual(["v1/run/runB/v1/detail.json", "v1/run/runB/v1/entries.json", "v1/run/runB/v1/track.json"]);
    expect(Object.keys(state.uploaded).filter((k) => k.startsWith("v1/run/runB/v2/"))).toEqual([]);
    expect(state.runVersions["runB"]).toEqual(["v1"]);
    for (const body of store.objects.values()) expect(body.includes(LEAK)).toBe(false);
    // One line for the run, naming the object and the rule, never the value.
    expect(lines).toContain(
      "publish: run runB held back at v1 — its new version v2 is withheld by the secret scan (entries.json: openrouter-key ×1); the rest of the pass goes on",
    );
    expect(lines.join("\n").includes(LEAK)).toBe(false);
    expect(state.secretScan?.heldBack).toEqual([{ runId: "runB", version: "v2", kept: "v1" }]);
    expect(state.secretScan?.withheld).toEqual([{ path: "v1/run/runB/v2/entries.json", findings: [{ rule: "openrouter-key", count: 1 }] }]);
    expect(JSON.stringify(state).includes(LEAK)).toBe(false);
    expect(describeReport(report)).toContain("1 run(s) held back by the secret scan");
  });

  test("a run never published comes out pointerless", async () => {
    const store = new FakeStore();
    const state = emptyState();
    const report = await publishPass(renderer([{ id: "runA", ver: "v1" }, { id: "runD", ver: "v1", entries: LEAK }]), store, state, { scan });
    expect(report.flipped).toBe(true);
    expect(named(store)).toEqual({ runA: "v1/run/runA/v1/entries.json", runD: null });
    expect(under(store, "v1/run/runD/")).toEqual([]);
    expect(state.runVersions["runD"]).toBeUndefined();
    expect(state.secretScan?.heldBack).toEqual([{ runId: "runD", version: "v1", kept: null }]);
  });

  test("a renderer that still names the held-back version does not flip", async () => {
    const store = new FakeStore();
    const state = emptyState();
    await publishPass(renderer([{ id: "runB", ver: "v1" }]), store, state, { scan });
    const err = await publishPass(renderer([{ id: "runB", ver: "v2", entries: LEAK }], true), store, state, { scan }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PublishError);
    expect(errorText(err)).toContain("names a run version the secret scan held back");
    expect(named(store)["runB"]).toBe("v1/run/runB/v1/entries.json");
    expect(under(store, "v1/run/runB/v2/")).toEqual([]);
  });

  test("with a delay, the held-back run keeps the version its held pass names", async () => {
    const store = new FakeStore();
    const state = emptyState();
    const DELAY = 10;
    await publishPass(renderer([{ id: "runB", ver: "v1" }]), store, state, { scan, delayMs: DELAY, now: () => 0 });
    // Rendered while the first pass is still held: runB's kept version is that pass's.
    const report = await publishPass(renderer([{ id: "runB", ver: "v2", entries: LEAK }]), store, state, { scan, delayMs: DELAY, now: () => 20 });
    expect(report.heldBack).toEqual(["runB"]);
    expect(state.secretScan?.heldBack).toEqual([{ runId: "runB", version: "v2", kept: "v1" }]);
    await publishPass(renderer([{ id: "runB", ver: "v2", entries: LEAK }]), store, state, { scan, delayMs: DELAY, now: () => 40 });
    expect(named(store)["runB"]).toBe("v1/run/runB/v1/entries.json");
    expect(under(store, "v1/run/runB/")).toEqual(["v1/run/runB/v1/detail.json", "v1/run/runB/v1/entries.json", "v1/run/runB/v1/track.json"]);
  });
});

// ------------------------------------------- a skipped run after a failed pass

describe("what a skipped run names is the flip's, whatever passes failed before it", () => {
  /** A pass that streams `streamed` and names `reused` without handing it over, as a cold skip does. */
  function pass(gen: string, streamed: RunSpec[], reused: string[] = []): PassRenderer {
    const full = snapshot(gen, streamed);
    return async (sink) => {
      await sink(full.artifacts.filter((a) => classifyPath(a.path).kind === "run"));
      return { ...full, artifacts: full.artifacts.filter((a) => classifyPath(a.path).kind !== "run"), ...(reused.length > 0 ? { reused } : {}) };
    };
  }
  const objectsOf = (id: string, ver: string): string[] => [`v1/run/${id}/${ver}/detail.json`, `v1/run/${id}/${ver}/track.json`];

  test("a version a failed pass wrote and the next pass names without re-sending survives that flip's prune", async () => {
    const store = new FakeStore();
    const state = emptyState();
    await publishPass(pass("gen1", [{ id: "runA", ver: "v1" }, { id: "runB", ver: "v1" }]), store, state);

    // Every run re-keys; runB's PUT fails, so the pass does not flip, and runA/v2 is written but in no keep window.
    store.failPuts.add("v1/run/runB/v2/detail.json");
    await expect(publishPass(pass("gen2", [{ id: "runA", ver: "v2" }, { id: "runB", ver: "v2" }]), store, state)).rejects.toThrow(PublishError);
    expect(state.uploaded["v1/run/runA/v2/detail.json"]).toBeDefined();
    expect(state.runVersions["runA"]).toEqual(["v1"]);

    // The next pass skips runA (its keys are in the bucket) and names v2 all the same.
    store.failPuts.clear();
    store.reset();
    const report = await publishPass(pass("gen3", [{ id: "runB", ver: "v2" }], objectsOf("runA", "v2")), store, state);
    expect(report.flipped).toBe(true);
    for (const key of objectsOf("runA", "v2")) expect(store.objects.has(key)).toBe(true);
    expect(store.deletes()).not.toContain("v1/run/runA/v2/detail.json");
    expect(state.runVersions["runA"]).toEqual(["v1", "v2"]);
    // Named again, v2 is all runA keeps.
    await publishPass(pass("gen4", [{ id: "runB", ver: "v2" }], objectsOf("runA", "v2")), store, state);
    expect(state.runVersions["runA"]).toEqual(["v2"]);
    expect(under(store, "v1/run/runA/")).toEqual(objectsOf("runA", "v2").sort());
  });

  test("a run the renderer could not render keeps its published version through the flip, and the pass log says so", async () => {
    const store = new FakeStore();
    const state = emptyState();
    await publishPass(pass("gen1", [{ id: "runA", ver: "v1" }, { id: "runB", ver: "v1" }]), store, state);
    const failing: PassRenderer = async (sink, published) => {
      // The renderer asks the engine what the bucket shows, to keep it.
      expect(published?.version("runA")).toBe("v1");
      const out = await pass("gen2", [{ id: "runB", ver: "v2" }], objectsOf("runA", "v1"))(sink, published);
      return { ...out, failedRuns: [{ runId: "runA", why: "the sealed moves of runA cannot be read (gone)", kept: "v1" }] };
    };
    const lines: string[] = [];
    const report = await publishPass(failing, store, state, { log: (l) => lines.push(l) });
    expect(report.flipped).toBe(true);
    expect(lines).toContain("publish: run runA failed to render (the sealed moves of runA cannot be read (gone)) — kept at its published version v1; the rest of the pass goes on");
    for (const key of objectsOf("runA", "v1")) expect(store.objects.has(key)).toBe(true);
    expect(store.deletes()).not.toContain("v1/run/runA/v1/detail.json");
  });

  test("a pass that names a skipped key the bucket does not hold does not flip", async () => {
    const store = new FakeStore();
    const state = emptyState();
    const err = await publishPass(pass("gen1", [], objectsOf("runA", "v9")), store, state).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PublishError);
    expect(errorText(err)).toContain("the bucket does not hold it");
    expect(store.puts()).not.toContain(MANIFEST_PATH);
  });

  const under = (store: FakeStore, prefix: string): string[] => [...store.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
});

// ----------------------------------------------------------------------- pruning

describe("planPrune", () => {
  /** `versions` are the versions of the one aggregate `runs.json`, oldest first. */
  function stateWith(versions: string[], runVersions: Record<string, string[]>): PublishState {
    const state = emptyState();
    state.gens = versions;
    if (versions.length > 0) state.snapVersions["runs.json"] = versions;
    state.runVersions = runVersions;
    for (const g of versions) state.uploaded[`v1/snap/${g}/runs.json`] = "h";
    for (const [id, versions] of Object.entries(runVersions)) for (const v of versions) state.uploaded[`v1/run/${id}/${v}/detail.json`] = "h";
    state.uploaded[MANIFEST_PATH] = "h";
    state.uploaded[LIVE_PATH] = "h";
    return state;
  }

  test("the mutable files and unrecognized keys are never prunable", () => {
    const state = stateWith(["g1", "g2", "g3", "g4", "g5", "g6"], {});
    state.uploaded["v1/attribution.json"] = "h";
    const plan = planPrune(state);
    expect(plan).not.toContain(MANIFEST_PATH);
    expect(plan).not.toContain(LIVE_PATH);
    expect(plan).not.toContain("v1/attribution.json");
  });

  test("nothing the current or previous manifest names is ever planned", () => {
    // A pass renders at most one version per name, so the version the previous
    // manifest named is at most one behind the current one — which is exactly
    // what a keep count above one protects.
    const state = stateWith(["g1", "g2", "g3", "g4", "g5", "g6"], { runA: ["v1", "v2", "v3"] });
    const plan = planPrune(state);
    expect(plan).not.toContain("v1/snap/g6/runs.json");
    expect(plan).not.toContain("v1/snap/g5/runs.json");
    expect(plan).not.toContain("v1/run/runA/v3/detail.json");
    expect(plan).not.toContain("v1/run/runA/v2/detail.json");
  });

  test("limits below one are clamped rather than pruning what the manifest names", () => {
    const state = stateWith(["g1", "g2"], { runA: ["v1", "v2"] });
    expect(planPrune(state, { keepGens: 0, keepRunVersions: 0 })).toEqual(["v1/run/runA/v1/detail.json", "v1/snap/g1/runs.json"]);
  });
});

describe("pruning against the bucket", () => {
  test("after enough passes the old generations and old run versions are deleted, and the live ones are not", async () => {
    const store = new FakeStore();
    const state = emptyState();
    for (let i = 1; i <= 7; i++) {
      await publish(snapshot(`gen${i}`, [{ id: "runA", ver: `v${i}` }], `agg${i}`), store, state);
    }

    const remaining = [...store.objects.keys()].sort();
    expect(remaining).toEqual([
      LIVE_PATH,
      MANIFEST_PATH,
      "v1/run/runA/v6/detail.json",
      "v1/run/runA/v6/track.json",
      "v1/run/runA/v7/detail.json",
      "v1/run/runA/v7/track.json",
      "v1/snap/gen3/ladder.json",
      "v1/snap/gen3/runs.json",
      "v1/snap/gen4/ladder.json",
      "v1/snap/gen4/runs.json",
      "v1/snap/gen5/ladder.json",
      "v1/snap/gen5/runs.json",
      "v1/snap/gen6/ladder.json",
      "v1/snap/gen6/runs.json",
      "v1/snap/gen7/ladder.json",
      "v1/snap/gen7/runs.json",
    ]);
    // The state forgets what it deleted, or the object could never come back.
    expect(Object.keys(state.uploaded).sort()).toEqual(remaining);
    expect(state.gens).toEqual(["gen3", "gen4", "gen5", "gen6", "gen7"]);
    expect(state.runVersions["runA"]).toEqual(["v6", "v7"]);
  });

  test("pruning only runs after the flip: a failed pass deletes nothing", async () => {
    const store = new FakeStore();
    const state = emptyState();
    for (let i = 1; i <= 6; i++) await publish(snapshot(`gen${i}`, [{ id: "runA", ver: `v${i}` }], `agg${i}`), store, state);

    store.failPuts.add("v1/snap/gen7/runs.json");
    store.reset();
    await expect(publish(snapshot("gen7", [{ id: "runA", ver: "v7" }], "agg7"), store, state)).rejects.toThrow(PublishError);
    expect(store.deletes()).toEqual([]);
  });

  test("versions a pass never flipped cannot crowd the live one out of the keep window", async () => {
    // History is what flipped. If a failed pass could still spend one of the
    // two slots a run keeps, a run of failures would push the version the live
    // manifest still names out of the window, and the next flip's prune would
    // delete an object readers on that manifest are still asking for.
    const store = new FakeStore();
    const state = emptyState();
    await publish(snapshot("gen1", [{ id: "runA", ver: "v1" }]), store, state);
    expect(store.objects.get(MANIFEST_PATH)).toContain("gen1");

    for (const ver of ["v2", "v3"]) {
      store.failPuts.add(`v1/snap/${ver}gen/ladder.json`);
      await expect(publish(snapshot(`${ver}gen`, [{ id: "runA", ver }]), store, state)).rejects.toThrow(PublishError);
      store.failPuts.clear();
    }
    // Nothing flipped, so the bucket still serves gen1 — which names runA v1.
    expect(state.lastGen).toBe("gen1");
    expect(state.runVersions["runA"]).toEqual(["v1"]);

    // The content settles back to what gen1 rendered: this pass flips (on a
    // manifest that already advertises gen1) and therefore prunes.
    store.reset();
    const report = await publish(snapshot("gen1", [{ id: "runA", ver: "v1" }], "aggregate", "later"), store, state);

    expect(report.flipped).toBe(true);
    expect(report.deleted).not.toContain("v1/run/runA/v1/detail.json");
    expect(store.objects.has("v1/run/runA/v1/detail.json")).toBe(true);
    expect(store.objects.has("v1/run/runA/v1/track.json")).toBe(true);
    // The never-flipped versions are surplus instead, and are swept here.
    expect(report.deleted).toContain("v1/run/runA/v2/detail.json");
    expect(state.runVersions["runA"]).toEqual(["v1"]);
  });
});

/*
 * The keep window of two protects the reader on the previous manifest. A run
 * that has not moved since the previous flip needs only its current version,
 * and without letting it go a finished run would keep the version it was
 * published under before the last thing that changed it, indefinitely.
 */
describe("a run that stopped changing", () => {
  const runObjects = (store: FakeStore, id: string): string[] => [...store.objects.keys()].filter((k) => k.startsWith(`v1/run/${id}/`)).sort();

  test("sheds its superseded version on the second flip that names the current one", async () => {
    const run = (r: SnapshotResult, s: FakeStore, st: PublishState) => publish(r, s, st);
    const store = new FakeStore();
    const state = emptyState();
    await run(snapshot("gen1", [{ id: "runA", ver: "v1" }, { id: "runB", ver: "v1" }]), store, state);

    // runA's content moves; runB's does not.
    await run(snapshot("gen2", [{ id: "runA", ver: "v2" }, { id: "runB", ver: "v1" }]), store, state);
    // The previous manifest still names runA v1, so it must still be there.
    expect(state.runVersions["runA"]).toEqual(["v1", "v2"]);
    expect(runObjects(store, "runA")).toEqual([
      "v1/run/runA/v1/detail.json",
      "v1/run/runA/v1/track.json",
      "v1/run/runA/v2/detail.json",
      "v1/run/runA/v2/track.json",
    ]);

    // Nothing about runA moved this time: the previous manifest names v2 as well.
    store.reset();
    const report = await run(snapshot("gen3", [{ id: "runA", ver: "v2" }, { id: "runB", ver: "v1" }]), store, state);
    expect(report.deleted).toEqual(["v1/run/runA/v1/detail.json", "v1/run/runA/v1/track.json"]);
    expect(runObjects(store, "runA")).toEqual(["v1/run/runA/v2/detail.json", "v1/run/runA/v2/track.json"]);
    expect(state.runVersions["runA"]).toEqual(["v2"]);
    // The run that never moved was never holding anything back.
    expect(state.runVersions["runB"]).toEqual(["v1"]);
    expect(runObjects(store, "runB")).toHaveLength(2);
    // The state forgets what was deleted, or the key could never come back.
    expect(Object.keys(state.uploaded).filter((k) => k.startsWith("v1/run/runA/v1/"))).toEqual([]);
  });

  test("never deletes a version the previous manifest named, in any pass", async () => {
    const store = new FakeStore();
    const state = emptyState();
    // runA moves on every pass but the ones marked, runB on none: the previous
    // manifest's run versions must survive every delete the engine plans.
    const versions = ["v1", "v2", "v2", "v3", "v3", "v3", "v4"];
    let previous: string | undefined;
    for (const [i, ver] of versions.entries()) {
      store.reset();
      await publish(snapshot(`gen${i + 1}`, [{ id: "runA", ver }, { id: "runB", ver: "v1" }], `agg${i + 1}`), store, state);
      for (const path of store.deletes()) {
        expect(path).not.toContain(`/runA/${ver}/`);
        if (previous !== undefined) expect(path).not.toContain(`/runA/${previous}/`);
        expect(path).not.toContain("/runB/v1/");
      }
      previous = ver;
    }
    expect(runObjects(store, "runA").every((p) => p.includes("/v4/") || p.includes("/v3/"))).toBe(true);
  });

  test("a run missing from a pass is left as it was", async () => {
    // A run the render skipped (archived, or its files mid-move) names nothing
    // this flip, so there is no second sighting to settle it on.
    const store = new FakeStore();
    const state = emptyState();
    await publish(snapshot("gen1", [{ id: "runA", ver: "v1" }]), store, state);
    await publish(snapshot("gen2", [{ id: "runA", ver: "v2" }]), store, state);
    await publish(snapshot("gen3", []), store, state);
    await publish(snapshot("gen4", []), store, state);
    expect(state.runVersions["runA"]).toEqual(["v1", "v2"]);
    expect(runObjects(store, "runA")).toHaveLength(4);
  });
});

describe("a delete that fails", () => {
  test("does not fail the pass, and is retried on the next one", async () => {
    const store = new FakeStore();
    const state = emptyState();
    store.failDeletes.add("v1/snap/gen1/runs.json");

    for (let i = 1; i <= 6; i++) await publish(snapshot(`gen${i}`, []), store, state);

    // gen1 was due for pruning on pass 6 and refused.
    expect(state.pendingDeletes).toContain("v1/snap/gen1/runs.json");
    expect(state.lastGen).toBe("gen6");
    expect(state.uploaded["v1/snap/gen1/runs.json"]).toBeUndefined();

    store.failDeletes.clear();
    store.reset();
    const report = await publish(snapshot("gen7", []), store, state);
    expect(store.deletes()).toContain("v1/snap/gen1/runs.json");
    expect(state.pendingDeletes).toEqual([]);
    expect(report.flipped).toBe(true);
  });

  test("is dropped, not retried, once the key it names has been written again", async () => {
    // Keys are content-addressed, so a key comes back whenever its content
    // does. A retry queued against the version we just re-PUT would delete a
    // live object out from under the manifest this very pass flipped.
    const store = new FakeStore();
    const state = emptyState();
    const detail = "v1/run/runA/v1/detail.json";
    store.failDeletes.add(detail);
    for (const [gen, ver] of [["gen1", "v1"], ["gen2", "v2"], ["gen3", "v3"]] as const) {
      await publish(snapshot(gen, [{ id: "runA", ver }], gen), store, state);
    }
    // v1 fell out of the keep window on the third pass and refused to delete.
    expect(state.pendingDeletes).toEqual([detail]);
    expect(store.objects.has(detail)).toBe(true);

    // The run's content reverts to what v1 addressed, so v1 is offered again.
    store.failDeletes.clear();
    store.reset();
    const report = await publish(snapshot("gen4", [{ id: "runA", ver: "v1" }], "agg4"), store, state);

    expect(report.put).toContain(detail);
    expect(store.deletes()).not.toContain(detail);
    expect(store.objects.get(detail)).toBe(store.calls.find((c) => c.op === "put" && c.path === detail)?.body);
    expect(state.pendingDeletes).toEqual([]);
    expect(state.uploaded[detail]).toBeDefined();
  });
});

// ------------------------------------------------------------------- state file

describe("state persistence", () => {
  test("round-trips through a file", () => {
    const dir = mkdtempSync(join(tmpdir(), "wb-publish-"));
    try {
      const path = join(dir, "nested", "publish-state.json");
      const state = emptyState();
      state.uploaded[MANIFEST_PATH] = "abc";
      state.gens = ["gen1", "gen2"];
      state.runVersions["runA"] = ["v1"];
      state.pendingDeletes = ["v1/snap/gen0/runs.json"];
      state.lastGen = "gen2";
      state.lastFlipAt = 1_700_000_000_000;

      saveState(path, state);
      expect(loadState(path)).toEqual(state);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a missing file starts empty rather than throwing", () => {
    expect(loadState(join(tmpdir(), "wb-publish-does-not-exist", "state.json"))).toEqual(emptyState());
  });

  test("a corrupt file starts empty, loudly", () => {
    const dir = mkdtempSync(join(tmpdir(), "wb-publish-"));
    try {
      const path = join(dir, "state.json");
      writeFileSync(path, "{not json");
      const lines: string[] = [];
      expect(loadState(path, (l) => lines.push(l))).toEqual(emptyState());
      expect(lines.join("\n")).toContain("re-uploads everything");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a state written by a previous pass resumes the diff — no re-uploads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wb-publish-"));
    try {
      const path = join(dir, "state.json");
      const store = new FakeStore();
      const result = snapshot("gen1", [{ id: "runA", ver: "v1" }]);
      const first = emptyState();
      await publish(result, store, first);
      saveState(path, first);

      store.reset();
      const resumed = loadState(path);
      const report = await publish(result, store, resumed);
      expect(report.put).toEqual([]);
      expect(store.calls).toEqual([]);
      expect(readFileSync(path, "utf8")).toContain("gen1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// -------------------------------------------------------------------- the loop

/** A state io that never touches disk, so the loop's tests do not either. */
function memoryIo(initial: PublishState = emptyState()): StateIo & { saved: number; state: PublishState } {
  const held = { state: initial, saved: 0 };
  return {
    saved: 0,
    state: initial,
    load(): PublishState {
      return held.state;
    },
    save(_path: string, state: PublishState): void {
      held.state = state;
      this.saved++;
      this.state = state;
    },
  };
}

describe("publishLoop", () => {
  test("`once` runs exactly one pass and does not sleep", async () => {
    const store = new FakeStore();
    const io = memoryIo();
    const sleeps: number[] = [];
    let rendered = 0;

    const summary = await publishLoop(
      async () => {
        rendered++;
        return snapshot("gen1", []);
      },
      store,
      "state.json",
      { once: true, io, log: () => {}, sleep: async (ms) => void sleeps.push(ms) },
    );

    expect(rendered).toBe(1);
    expect(sleeps).toEqual([]);
    expect(summary).toEqual({ passes: 1, published: 1, failed: 0, lastGen: "gen1" });
    expect(io.saved).toBe(1);
  });

  test("a failing pass is logged and the loop carries on — and the retry is cheap", async () => {
    const store = new FakeStore();
    const io = memoryIo();
    const controller = new AbortController();
    const lines: string[] = [];
    let pass = 0;

    store.failPuts.add("v1/run/runA/v1/track.json");
    await publishLoop(
      async () => {
        pass++;
        if (pass === 2) store.failPuts.clear();
        return snapshot("gen1", [{ id: "runA", ver: "v1" }]);
      },
      store,
      "state.json",
      {
        intervalMs: 1,
        signal: controller.signal,
        io,
        log: (l) => lines.push(l),
        sleep: async () => {
          if (pass >= 2) controller.abort();
        },
      },
    );

    expect(pass).toBe(2);
    expect(lines.some((l) => l.includes("pass 1 failed"))).toBe(true);
    expect(lines.some((l) => l.includes("manifest flipped"))).toBe(true);
    // The second pass re-PUT only the object the first one could not write,
    // plus the aggregates and mutable files it never reached.
    expect(store.puts().filter((p) => p === "v1/run/runA/v1/detail.json")).toHaveLength(1);
    // State is persisted after the failed pass too — that is what makes it cheap.
    expect(io.saved).toBe(2);
  });

  test("a render that throws is a failed pass, not a crashed publisher", async () => {
    const controller = new AbortController();
    let calls = 0;
    const summary = await publishLoop(
      async () => {
        if (++calls >= 2) controller.abort();
        throw new Error("the viewer is not up yet");
      },
      new FakeStore(),
      "state.json",
      { signal: controller.signal, intervalMs: 1, io: memoryIo(), log: () => {}, sleep: async () => {} },
    );
    expect(summary.failed).toBe(2);
    expect(summary.published).toBe(0);
  });

  test("a state file it cannot write does not stop the loop", async () => {
    const lines: string[] = [];
    const io: StateIo = {
      load: () => emptyState(),
      save: () => {
        throw new Error("read-only filesystem");
      },
    };
    const summary = await publishLoop(async () => snapshot("gen1", []), new FakeStore(), "state.json", { once: true, io, log: (l) => lines.push(l) });
    expect(summary.published).toBe(1);
    expect(lines.some((l) => l.includes("read-only filesystem"))).toBe(true);
  });
});

// ------------------------------------------------------- streaming the run wave

/**
 * A renderer that hands its per-run artifacts to the sink `batch` runs at a
 * time and returns the rest — what `createRenderer(…)(now, stream)` does over a
 * real runs tree, reduced to the fixture. `trace` records projections and PUTs
 * on one timeline, which is the only way to see that a batch is uploaded before
 * the next one is projected rather than after all of them are.
 */
function streamingRenderer(result: SnapshotResult, batch: number, trace: string[] = []): PassRenderer {
  const byRun = new Map<string, SnapshotArtifact[]>();
  const rest: SnapshotArtifact[] = [];
  for (const a of result.artifacts) {
    const c = classifyPath(a.path);
    if (c.kind === "run") byRun.set(c.runId, [...(byRun.get(c.runId) ?? []), a]);
    else rest.push(a);
  }
  const ids = [...byRun.keys()];
  return async (sink) => {
    for (let i = 0; i < ids.length; i += batch) {
      const group = ids.slice(i, i + batch);
      for (const id of group) trace.push(`project ${id}`);
      await sink(group.flatMap((id) => byRun.get(id) ?? []));
    }
    return { gen: result.gen, snap: result.snap, artifacts: rest };
  };
}

/** The fake bucket, with every PUT and DELETE also landing on a shared timeline. */
function tracing(store: FakeStore, trace: string[]): ObjectStore {
  return {
    put: async (path, body, opts) => {
      trace.push(`put ${path}`);
      await store.put(path, body, opts);
    },
    delete: async (path) => {
      trace.push(`delete ${path}`);
      await store.delete(path);
    },
  };
}

const RUNS: RunSpec[] = [
  { id: "runA", ver: "v1" },
  { id: "runB", ver: "v1" },
  { id: "runC", ver: "v1" },
  { id: "runD", ver: "v1" },
  { id: "runE", ver: "v1" },
];

describe("a streamed run wave", () => {
  test("uploads each batch before the next one is projected", async () => {
    // The whole memory fix: a pass must not hold the tree. If every `put` came
    // after every `project`, the bodies were all alive at once and the peak is
    // still there.
    const store = new FakeStore();
    const trace: string[] = [];
    await publishPass(streamingRenderer(snapshot("gen1", RUNS), 2, trace), tracing(store, trace), emptyState());

    expect(trace.indexOf("put v1/run/runA/v1/detail.json")).toBeLessThan(trace.indexOf("project runC"));
    expect(trace.indexOf("put v1/run/runC/v1/detail.json")).toBeLessThan(trace.indexOf("project runE"));
    // And the wave barrier survives: every run object still precedes every
    // aggregate, and the manifest is still strictly last.
    const puts = store.puts();
    const firstAggregate = puts.findIndex((p) => p.startsWith("v1/snap/"));
    expect(puts.filter((p) => p.startsWith("v1/run/")).every((p) => at(puts, p) < firstAggregate)).toBe(true);
    expect(puts[puts.length - 1]).toBe(MANIFEST_PATH);
  });

  test("batch size changes nothing: same keys, same bytes, same manifest, same state", async () => {
    const rendered = snapshot("gen1", RUNS);
    const run = async (batch: number): Promise<{ store: FakeStore; state: PublishState; report: PublishReport }> => {
      const store = new FakeStore();
      const state = emptyState();
      const report = await publishPass(streamingRenderer(rendered, batch), store, state, { now: () => 5 });
      return { store, state, report };
    };
    const one = await run(1);
    const wide = await run(1000);
    // ...and the unbatched engine, which is the code every other test exercises.
    const whole = { store: new FakeStore(), state: emptyState() };
    const wholeReport = await publish(rendered, whole.store, whole.state, { now: () => 5 });

    for (const other of [wide, { store: whole.store, state: whole.state, report: wholeReport }]) {
      expect([...one.store.objects.entries()].sort()).toEqual([...other.store.objects.entries()].sort());
      expect(one.store.puts().sort()).toEqual(other.store.puts().sort());
      expect(one.report.bytes).toBe(other.report.bytes);
      expect(one.report.unchanged).toBe(other.report.unchanged);
      expect(one.report.flipped).toBe(other.report.flipped);
      expect(one.state).toEqual(other.state);
    }
    expect(one.store.objects.get(MANIFEST_PATH)).toBe(whole.store.objects.get(MANIFEST_PATH));
  });

  test("a failed upload does not stop the tree from being attempted, and stops the flip", async () => {
    // Today's run wave attempts every object and raises one error carrying all
    // the failures; batching must not turn that into "abort on the first bad
    // batch", or a bucket that is briefly unreachable costs the whole pass's
    // progress instead of one object's.
    const store = new FakeStore();
    store.failPuts.add("v1/run/runA/v1/detail.json");
    store.failPuts.add("v1/run/runE/v1/track.json");
    const state = emptyState();
    const trace: string[] = [];

    await expect(publishPass(streamingRenderer(snapshot("gen1", RUNS), 1, trace), tracing(store, trace), state)).rejects.toThrow(
      PublishError,
    );

    expect(trace.filter((t) => t.startsWith("project "))).toHaveLength(RUNS.length);
    expect(store.objects.has(MANIFEST_PATH)).toBe(false);
    expect(store.objects.has(LIVE_PATH)).toBe(false);
    // The successes are recorded, so the retry is cheap; the two failures are not.
    expect(state.uploaded["v1/run/runA/v1/track.json"]).toBeDefined();
    expect(state.uploaded["v1/run/runA/v1/detail.json"]).toBeUndefined();
    expect(state.uploaded["v1/run/runE/v1/track.json"]).toBeUndefined();
    // Nothing was registered as live, because nothing flipped.
    expect(state.runVersions).toEqual({});

    store.failPuts.clear();
    store.reset();
    await publishPass(streamingRenderer(snapshot("gen1", RUNS), 1), store, state);
    expect(store.puts().filter((p) => p.startsWith("v1/run/"))).toEqual([
      "v1/run/runA/v1/detail.json",
      "v1/run/runE/v1/track.json",
    ]);
    expect(store.objects.has(MANIFEST_PATH)).toBe(true);
  });

  test("refuses a streamed key that is not a per-run one — that would outrun the flip", async () => {
    const store = new FakeStore();
    const bad: PassRenderer = async (sink) => {
      await sink([json(MANIFEST_PATH, { gen: "gen1" }, MUTABLE)]);
      return snapshot("gen1", []);
    };
    await expect(publishPass(bad, store, emptyState())).rejects.toThrow(/streamed as a per-run artifact but is not one/);
    expect(store.puts()).toEqual([]);
  });
});

// --------------------------------------------------------------- trace segments

describe("trace segments", () => {
  const T0 = 1_760_000_100_000;
  const SEG = 300_000;
  const segKey = (run: string, t0: number): string => `v1/run/${run}/trace/${t0}.json`;
  /** A pass that streams one run's objects and the given segments with them, as the renderer does. */
  const withSegments = (result: SnapshotResult, segs: [string, number][]): PassRenderer => async (sink) => {
    const run = result.artifacts.filter((a) => classifyPath(a.path).kind === "run");
    await sink([...run, ...segs.map(([id, t0]) => json(segKey(id, t0), { t0 }))]);
    return { ...result, artifacts: result.artifacts.filter((a) => classifyPath(a.path).kind !== "run") };
  };

  test("a segment is written once, recorded as a window rather than a hash, and the renderer is told", async () => {
    const store = new FakeStore();
    const state = emptyState();
    const seen: boolean[] = [];
    const render = (segs: [string, number][]): PassRenderer => async (sink, published) => {
      seen.push(published.traceSegment("runA", T0));
      return await withSegments(snapshot("gen1", [{ id: "runA", ver: "v1" }]), segs)(sink, published);
    };
    await publishPass(render([["runA", T0], ["runA", T0 + SEG]]), store, state);
    expect(store.puts()).toContain(segKey("runA", T0));
    expect(state.traceSegs).toEqual({ runA: [[T0, 2]] });
    expect(Object.keys(state.uploaded).some((k) => k.includes("/trace/"))).toBe(false);
    // The run's keep window saw one version, not a version called "trace".
    expect(state.runVersions).toEqual({ runA: ["v1"] });

    store.reset();
    // The next pass re-offers both and adds a third: only the third is PUT.
    await publishPass(render([["runA", T0], ["runA", T0 + SEG], ["runA", T0 + 2 * SEG]]), store, state);
    expect(store.puts().filter((p) => p.includes("/trace/"))).toEqual([segKey("runA", T0 + 2 * SEG)]);
    expect(state.traceSegs).toEqual({ runA: [[T0, 3]] });
    expect(seen).toEqual([false, true]);
  });

  test("segments are never pruned, however many passes move the run on", async () => {
    const store = new FakeStore();
    const state = emptyState();
    for (let i = 0; i < 6; i++) {
      await publishPass(withSegments(snapshot(`gen${i}`, [{ id: "runA", ver: `v${i}` }]), [["runA", T0 + i * SEG]]), store, state);
    }
    expect(store.deletes().some((p) => p.includes("/trace/"))).toBe(false);
    for (let i = 0; i < 6; i++) expect(store.objects.has(segKey("runA", T0 + i * SEG))).toBe(true);
    expect(planPrune(state).some((p) => p.includes("/trace/"))).toBe(false);
  });

  test("a segment whose PUT failed is not recorded, so the pass does not flip and the next one writes it", async () => {
    const store = new FakeStore();
    const state = emptyState();
    store.failPuts.add(segKey("runA", T0));
    const pass = withSegments(snapshot("gen1", [{ id: "runA", ver: "v1" }]), [["runA", T0]]);
    await expect(publishPass(pass, store, state)).rejects.toThrow(PublishError);
    // Nothing that could list it was written.
    expect(store.objects.has(LIVE_PATH)).toBe(false);
    expect(store.objects.has(MANIFEST_PATH)).toBe(false);
    expect(state.traceSegs).toEqual({});
    store.failPuts.clear();
    await publishPass(pass, store, state);
    expect(store.objects.has(segKey("runA", T0))).toBe(true);
    expect(state.traceSegs).toEqual({ runA: [[T0, 1]] });
  });

  test("a published fan-out run's character's windows are its run's, filed under the character's id", async () => {
    expect(classifyPath(segKey("runA~Healer", T0))).toEqual({ kind: "trace", runId: "runA", seg: "runA~Healer", t0: T0 });
    expect(classifyPath(segKey("runA", T0))).toEqual({ kind: "trace", runId: "runA", seg: "runA", t0: T0 });
    // Not a character's name: letters only. Never a version of the run either.
    expect(classifyPath(segKey("runA~Heal3r", T0)).kind).toBe("other");
    expect(classifyPath(segKey("runA~", T0)).kind).toBe("other");
    const store = new FakeStore();
    const state = emptyState();
    const render = withSegments(snapshot("gen1", [{ id: "runA", ver: "v1" }]), [["runA~Healer", T0], ["runA~Tank", T0], ["runA~Tank", T0 + SEG]]);
    await publishPass(render, store, state);
    expect(state.traceSegs).toEqual({ "runA~Healer": [[T0, 1]], "runA~Tank": [[T0, 2]] });
    expect(state.runVersions).toEqual({ runA: ["v1"] });
    store.reset();
    await publishPass(render, store, state);
    expect(store.puts().filter((p) => p.includes("/trace/"))).toEqual([]);
  });

  test("a character's window the secret scan refuses holds its whole run back", async () => {
    const store = new FakeStore();
    const state = emptyState();
    const leak = `key=${"ab".repeat(20)}`;
    const scanner = new SecretScanner();
    let held: readonly { runId: string }[] = [];
    const pass: PassRenderer = async (sink) => {
      const a = snapshot("gen0", [{ id: "runA", ver: "v1" }]).artifacts.filter((x) => classifyPath(x.path).kind === "run");
      held = (await sink([...a, json(segKey("runA~Healer", T0), { chat: leak })])) ?? [];
      // The renderer re-points a held-back run's row: never published, so no row names it.
      const result = snapshot("gen1", [{ id: "runB", ver: "v1" }]);
      await sink(result.artifacts.filter((x) => classifyPath(x.path).kind === "run"));
      return { ...result, artifacts: result.artifacts.filter((x) => classifyPath(x.path).kind !== "run") };
    };
    const report = await publishPass(pass, store, state, { scan: (body) => scanner.scan(body) });
    expect(held.map((h) => h.runId)).toEqual(["runA"]);
    expect(report.heldBack).toEqual(["runA"]);
    expect(store.objects.has(segKey("runA~Healer", T0))).toBe(false);
    expect(store.objects.has("v1/run/runA/v1/detail.json")).toBe(false);
    expect(store.objects.has("v1/run/runB/v1/detail.json")).toBe(true);
  });
});

// ------------------------------------------------------------- withdrawn runs

describe("a run that is never published is withdrawn", () => {
  const REF = "run-ref";
  const T0 = 1_760_000_000_000 - (1_760_000_000_000 % SEG_MS);
  const WINDOWS = Array.from({ length: 14 }, (_, i) => T0 + i * SEG_MS);
  const segment = (t0: number): SnapshotArtifact => json(traceSegmentPath(REF, t0), { t0 }, IMMUTABLE);
  /** A pass that still published the run: its two objects at a version, and fourteen trace windows. */
  const before = (): SnapshotResult => {
    const r = snapshot("g1", [{ id: "run-model", ver: "m1" }, { id: REF, ver: "r1" }]);
    return { ...r, artifacts: [...r.artifacts, ...WINDOWS.map(segment)] };
  };
  /** The pass after: the run gone from everything, and named as withdrawn. */
  const after = (gen: string, withdrawn: readonly string[] = [REF]): SnapshotResult => ({ ...snapshot(gen, [{ id: "run-model", ver: "m1" }]), withdrawn });
  const refKeys = [`v1/run/${REF}/r1/detail.json`, `v1/run/${REF}/r1/track.json`, ...WINDOWS.map((t0) => traceSegmentPath(REF, t0))].sort();

  test("the first pass after deletes every object and window it published for the run, after the flip, and forgets them", async () => {
    const store = new FakeStore();
    const state = emptyState();
    await publish(before(), store, state);
    expect(state.traceSegs[REF]).toBeDefined();
    store.reset();

    const report = await publish(after("g2"), store, state);
    expect(report.flipped).toBe(true);
    expect([...report.deleted].filter((p) => p.includes(REF))).toEqual(refKeys);
    const calls = store.calls.map((c) => `${c.op} ${c.path}`);
    const flip = calls.indexOf(`put ${MANIFEST_PATH}`);
    for (const k of refKeys) expect(calls.indexOf(`delete ${k}`)).toBeGreaterThan(flip);
    for (const k of refKeys) expect(store.objects.has(k)).toBe(false);
    expect(Object.keys(state.uploaded).some((k) => k.includes(REF))).toBe(false);
    expect(state.traceSegs[REF]).toBeUndefined();
    expect(state.runVersions[REF]).toBeUndefined();
    // The model run beside it is untouched.
    expect(store.objects.has("v1/run/run-model/m1/detail.json")).toBe(true);

    store.reset();
    const next = await publish(after("g3"), store, state);
    expect(next.deleted.filter((p) => p.includes(REF))).toEqual([]);
    expect(store.calls.some((c) => c.path.includes(REF))).toBe(false);
  });

  test("a delete that fails is retried on the next pass, trace windows included", async () => {
    const store = new FakeStore();
    const state = emptyState();
    await publish(before(), store, state);
    const stuck = [traceSegmentPath(REF, WINDOWS[3]!), `v1/run/${REF}/r1/track.json`];
    for (const k of stuck) store.failDeletes.add(k);
    const report = await publish(after("g2"), store, state);
    expect(report.deleteFailures).toEqual([...stuck].sort());
    expect(state.pendingDeletes).toEqual([...stuck].sort());
    // Still not a published run meanwhile: the window reads as absent.
    expect(state.traceSegs[REF]).toBeUndefined();

    store.failDeletes.clear();
    store.reset();
    const retry = await publish(after("g3", []), store, state);
    expect(retry.deleted).toEqual([...stuck].sort());
    expect(state.pendingDeletes).toEqual([]);
    for (const k of refKeys) expect(store.objects.has(k)).toBe(false);
  });

  test("a withdrawn fan-out run takes its characters' windows with it, and no other run's", async () => {
    const store = new FakeStore();
    const state = emptyState();
    const chars = [`${REF}~Healer`, `${REF}~Tank`];
    const r = snapshot("g1", [{ id: "run-model", ver: "m1" }, { id: REF, ver: "r1" }]);
    const charKeys = chars.flatMap((id) => WINDOWS.slice(0, 2).map((t0) => traceSegmentPath(id, t0)));
    // A run whose id only begins like this one's is not its character.
    const other = traceSegmentPath(`${REF}x~Tank`, WINDOWS[0]!);
    await publish({ ...r, artifacts: [...r.artifacts, ...charKeys.map((k) => json(k, { k }, IMMUTABLE)), json(other, { other }, IMMUTABLE)] }, store, state);
    expect(Object.keys(state.traceSegs).sort()).toEqual([`${REF}x~Tank`, ...chars].sort());
    store.reset();
    const report = await publish(after("g2"), store, state);
    expect([...report.deleted].filter((p) => p.includes("~")).sort()).toEqual([...charKeys].sort());
    for (const k of charKeys) expect(store.objects.has(k)).toBe(false);
    expect(store.objects.has(other)).toBe(true);
    expect(Object.keys(state.traceSegs)).toEqual([`${REF}x~Tank`]);
  });

  test("prune: false skips the housekeeping, never the withdrawal", async () => {
    const store = new FakeStore();
    const state = emptyState();
    await publish(before(), store, state);
    state.pendingDeletes = ["v1/run/elsewhere/old/detail.json"];
    store.reset();
    const report = await publish(after("g2"), store, state, { prune: false });
    expect(report.deleted).toEqual(refKeys);
    // Nothing else was touched: the queued delete waits for a pass that prunes.
    expect(state.pendingDeletes).toEqual(["v1/run/elsewhere/old/detail.json"]);
  });
});

/**
 * A delay (`delayMs`): the public view trails the render. A pass's
 * content-addressed objects go up at once and nothing names them; the keys a
 * reader can reach without the manifest — the mutable files and the trace
 * windows — wait until the pass is `delayMs` old, and its flip is recorded
 * then. Without a delay the engine is what it was, which every test above is.
 */
describe("a delayed pass", () => {
  const DELAY = 10 * 60_000;
  const T0 = 1_700_000_000_000 - (1_700_000_000_000 % SEG_MS);
  const withTrace = (gen: string, runs: RunSpec[], t0s: number[]): SnapshotResult => {
    const r = snapshot(gen, runs);
    for (const t0 of t0s) r.artifacts.push(json(traceSegmentPath(runs[0]!.id, t0), { t0 }, IMMUTABLE));
    return r;
  };
  const clock = (start: number): { now: () => number; set: (t: number) => void } => {
    let t = start;
    return { now: () => t, set: (v) => (t = v) };
  };

  test("is held: its objects go up, its mutable files and trace windows do not, and nothing flips", async () => {
    const store = new FakeStore();
    const state = emptyState();
    const c = clock(1_000_000);
    const report = await publish(withTrace("g1", [{ id: "a", ver: "1" }], [T0]), store, state, { delayMs: DELAY, now: c.now });
    expect(store.puts()).toContain("v1/run/a/1/detail.json");
    expect(store.puts()).toContain("v1/snap/g1/runs.json");
    for (const k of [MANIFEST_PATH, LIVE_PATH, traceSegmentPath("a", T0)]) expect(store.puts()).not.toContain(k);
    expect(report.flipped).toBe(false);
    expect(report.held).toBe(1);
    expect(state.held?.[0]).toMatchObject({ gen: "g1", renderedAt: 1_000_000, due: 1_000_000 + DELAY });
    expect(state.lastGen).toBeUndefined();
    expect(describeReport(report)).toContain("1 held");
  });

  test("is shown once it is old enough: windows, then live.json, then the manifest, then its flip", async () => {
    const store = new FakeStore();
    const state = emptyState();
    const c = clock(1_000_000);
    await publish(withTrace("g1", [{ id: "a", ver: "1" }], [T0]), store, state, { delayMs: DELAY, now: c.now });
    // A pass before it is due shows nothing yet, and holds a second.
    c.set(1_000_000 + DELAY / 2);
    await publish(withTrace("g2", [{ id: "a", ver: "2" }], [T0, T0 + SEG_MS]), store, state, { delayMs: DELAY, now: c.now });
    expect(store.puts()).not.toContain(MANIFEST_PATH);
    expect(state.held?.map((h) => h.gen)).toEqual(["g1", "g2"]);
    store.reset();
    c.set(1_000_000 + DELAY);
    const report = await publish(withTrace("g3", [{ id: "a", ver: "3" }], [T0, T0 + SEG_MS]), store, state, { delayMs: DELAY, now: c.now });
    const puts = store.puts();
    // g1 is due: its window, its live.json and its manifest, in that order.
    expect(at(puts, traceSegmentPath("a", T0))).toBeLessThan(at(puts, LIVE_PATH));
    expect(at(puts, LIVE_PATH)).toBeLessThan(at(puts, MANIFEST_PATH));
    expect(JSON.parse(store.objects.get(MANIFEST_PATH)!).gen).toBe("g1");
    // g2's second window is still held, and not written by g1's release.
    expect(puts).not.toContain(traceSegmentPath("a", T0 + SEG_MS));
    expect(report.flipped).toBe(true);
    expect(state.lastGen).toBe("g1");
    expect(state.held?.map((h) => h.gen)).toEqual(["g2", "g3"]);
    // Nothing a held pass names was pruned: g2's and g3's objects are all there.
    for (const v of ["2", "3"]) expect(store.objects.has(`v1/run/a/${v}/detail.json`)).toBe(true);
    expect(store.objects.has("v1/snap/g2/runs.json")).toBe(true);
  });

  test("a failed write leaves the pass held, and the next pass writes only what did not land", async () => {
    const store = new FakeStore();
    const state = emptyState();
    await publish(snapshot("g1", [{ id: "a", ver: "1" }]), store, state, { delayMs: DELAY, now: () => 0 });
    store.failPuts.add(MANIFEST_PATH);
    await expect(publish(snapshot("g2", [{ id: "a", ver: "2" }]), store, state, { delayMs: DELAY, now: () => DELAY })).rejects.toBeInstanceOf(PublishError);
    expect(state.held?.map((h) => h.gen)).toEqual(["g1", "g2"]);
    store.failPuts.clear();
    store.reset();
    await publish(snapshot("g3", [{ id: "a", ver: "3" }]), store, state, { delayMs: DELAY, now: () => DELAY + 1 });
    // live.json landed last time; only the manifest is left of g1.
    expect(store.puts().filter((p) => p === LIVE_PATH || p === MANIFEST_PATH)).toEqual([MANIFEST_PATH]);
    expect(state.lastGen).toBe("g1");
  });
});
