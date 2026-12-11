/**
 * Render the viewer API into a set of static public JSON artifacts.
 *
 * The renderer calls the viewer's own `createApi` handler in-process — the
 * same routes, the same derivations — and then passes every parsed body
 * through `public-projection.ts` before it is serialized. That order is the
 * point: the public numbers cannot drift from the private viewer because they
 * ARE the private viewer's, and nothing reaches an artifact without crossing
 * the projection. Entries cross it twice — the public handle already projects
 * and redacts its `/entries` window, and the renderer projects the parsed body
 * again — because the invariant is "every body crosses the projection HERE",
 * not "the handle was public". Raw lines and tiles are never requested, so no
 * artifact exists for them. Tiles are the emphatic case: `WRATHBENCH_VIEWER_TILES_PUBLIC`
 * can open that route on a live viewer, and it reaches nothing here — the
 * renderer's own handle never sets `tilesPublic`, and no pass asks for a tile.
 *
 * Per run, one entries window is published: the tail (`ENTRIES_WINDOW`
 * entries, `public-keys.ts`), the window the run page's private path loads first. No
 * "load earlier" publicly — a static set would otherwise have to carry every
 * window of every run.
 *
 * Layout (a publisher pushes these to a bucket; a static dashboard reads them):
 * - `v1/manifest.json`, `v1/live.json` and `v1/nearby.json` are the mutable
 *   keys, cached briefly — the manifest names the key of every aggregate,
 *   live is the fleet/positions poll, nearby the units around the live runs.
 * - `v1/snap/<ver>/<name>` and `v1/run/<id>/<ver>/…` are content-addressed and
 *   immutable: a re-render of unchanged input lands on the same keys, so a
 *   client may cache them forever.
 * - `nearby.json` (`PUBLIC_NEARBY_KEY`) carries, for each run whose units are
 *   being recorded, its public nearby window (`projectLiveNearby`): the last
 *   `PUBLIC_NEARBY_SPAN_MS`, rewritten every pass and gone with the run's
 *   position. `live.json` names it (`nearbyKey`) and flags the positions it
 *   holds a window for. Units have no other key and no history in the bucket.
 *   It was inline in `live.json` until the windows were 93% of that file's
 *   bytes, which every page's shell fetched while only the zoomed-in map
 *   draws units (operator, 2026-10-24).
 * - `v1/run/<id>/trace/<t0>.json` is one closed trace window
 *   (`@wrathbench/inspector/codec/trace`), immutable because a closed window never
 *   changes. The run's track lists them and `live.json` names the newest; both
 *   are written after them, and each is rendered once — the publisher passes
 *   in which windows the bucket already holds.
 *
 * Each aggregate carries its OWN `<ver>` (operator, 2026-09-04, GitHub issue
 * #38). One hash over the whole set meant a single live run taking a turn
 * moved `runs.json`, `results.json`, every `ladder-*.json` and `models.json`,
 * and the pass then rewrote all ten aggregates under a fresh prefix — three of
 * seven compared were byte-identical. Per-artifact versions make a pass rewrite
 * only what changed, and the manifest names a key per artifact rather than one
 * generation. `gen` survives as the manifest's own identity — the hash of the
 * name/version pairs — which is what tells the publisher whether the flip is
 * worth a PUT, and the wave ordering still writes the manifest last.
 *
 * Every `<ver>` is hashed over the PROJECTED payloads before the envelope goes
 * on: the envelope carries `generatedAt`, and a timestamp in the hashed content
 * would make every render a new version even when nothing changed.
 *
 * A run whose driver is not a model — the scripted stub, the scripted
 * reference — is never published (operator, 2026-10-20): the reference plays a
 * private program, and its snippets carry that program's text. The rule is the
 * scheduler's own (`isNotAModelRun`, by driver or by stamp), and the public
 * handle applies it at its source (`createApi`, `runRows`, `resultRuns`,
 * `withheldRun`): no row of `runs.json`, `results.json` or a ladder, no
 * per-run object, no trace window, no position, no nearby window and no fleet
 * row names one. The renderer holds every body to the same set again, as it
 * projects every body again. The ids come back from the handle in-process
 * (`unpublishedRuns`) and go out as `withdrawn`, so the publisher deletes
 * whatever an earlier pass published for them (`infra/publish-core.ts`,
 * `planWithdraw`). A fan-out run, one agent driving several characters, is
 * withheld the same way: an unscored probe with no public form.
 */

import { ObjectStoreUnavailable } from "../collector/src/body-store";
import { SealedSeriesUnreadable } from "../collector/src/sealed";
import { ObjectsElsewhere } from "../collector/src/sqlite-store";
import { statSync } from "node:fs";
import { clipMedia, CLIP_CONTENT_TYPE, pickHighlight, readClips, type ClipMediaKind } from "./camera";
import { join } from "node:path";
import { createApi, type ApiHandle } from "./api";
import { withoutRuns } from "./api-fleet";
import { lineageIndex } from "./lineage";
import { EPISODE_IDS, isTaskEpisode } from "../runner/src/episodes";
import type { ClipsResponse, VideoPartView, HighlightResponse, ApiInfoResponse, EntriesResponse, LiveNearby, NearbyWindow, PositionsResponse, ResultsResponse, ResultRun, RunDetailResponse, RunListRow, RunsResponse, TraceSegment, TrackResponse } from "./api-types";
import type { CampaignsResponse, DungeonsResponse, EpisodesResponse } from "./api-types-evals";
import type { ToolsResponse, FleetResponse, ModelsResponse } from "./api-types-runner";
import { packSegs, unpackSegs } from "@wrathbench/inspector/codec/trace";
import { clipMediaKey, fanoutTrackKey, traceSegmentKey, ENTRIES_WINDOW, PUBLIC_NEARBY_KEY, PUBLIC_NEARBY_SPAN_MS } from "./public-keys";
import {
  PUBLIC_ATTRIBUTION,
  projectCampaigns,
  projectClips,
  projectEntries,
  projectHighlight,
  projectTools,
  projectDungeons,
  projectEpisodes,
  projectFleet,
  projectInfo,
  projectLiveNearby,
  projectModels,
  projectPositions,
  projectResults,
  projectRunDetail,
  projectRuns,
  projectTrack,
  projectTraceSegment,
} from "./public-projection";
import { scrubPathsText } from "./scrub-paths";
import { isNotAModelRun } from "../runner/src/drivers";
import { parseFanoutSessionId } from "../runner/src/run-reader";
import { ALL_GROUPS, type Groups } from "./groups";

/** The mutable keys are polled; everything else is content-addressed. */
export const MUTABLE_CACHE = "public, max-age=30";
export const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";

export interface SnapshotArtifact {
  /** Bucket key, no leading slash, e.g. `v1/snap/<ver>/runs.json`. */
  path: string;
  /** Serialized JSON. */
  body: string;
  contentType: "application/json";
  cacheControl: string;
}

/**
 * A camera clip's video or poster: a file the publisher streams to the bucket
 * as it is, at a key addressed by its own hash (`clipMediaKey`). Never a body
 * this process holds: a video part is megabytes.
 */
export interface MediaArtifact {
  path: string;
  /** Absolute path of the file. */
  file: string;
  /** The file's SHA-256, hex; the key carries its first twelve characters. */
  hash: string;
  /** The size and mtime it was hashed at; the upload refuses a file that has moved since. */
  size: number;
  mtimeMs: number;
  contentType: string;
  cacheControl: string;
}

export interface SnapshotResult {
  /** Runs this pass could not render: each kept its published version, or was left out. Absent is none. */
  failedRuns?: FailedRun[];
  /**
   * The manifest's identity: the hash of the aggregate name/version pairs. It
   * moves when the manifest's content moves and not otherwise, which is
   * exactly the question the publisher asks before spending a PUT on the flip.
   * It is no longer a key prefix — nothing is addressed by it.
   */
  gen: string;
  /**
   * Aggregate name (`runs.json`, `ladder-e90.json`, …) -> its bucket key this
   * pass. The manifest's `artifacts` map, handed to the publisher as data so
   * the engine can check that the pass uploads exactly what the manifest names
   * without parsing anyone's JSON.
   */
  snap: Record<string, string>;
  artifacts: SnapshotArtifact[];
  /**
   * Runs the listing holds that are never published, because their driver is
   * not a model (`isNotAModelRun`) or they are fan-out runs other than a
   * `deadmines-solo` attempt (`isWithheldFanoutRun`).
   * The publisher deletes what it remembers
   * publishing for them; sorted, so a pass's result is deterministic.
   */
  withdrawn: string[];
  /**
   * The camera clip files the pass names (every run's that it rendered),
   * when the caller did not take them through a `RunStream`. Absent is none.
   */
  media?: MediaArtifact[];
  /**
   * Every per-run object and clip key a row of this pass names without the
   * pass having rendered it: a cold run skipped whole (`coldFingerprint`),
   * whose objects an earlier pass wrote. The publisher registers them with the
   * flip as it does what was streamed — the keep windows are what stop the
   * prune deleting them — and refuses to flip if one is not in the bucket.
   * Sorted. Absent is none.
   */
  reused?: string[];
}


/**
 * First 12 hex of SHA-256: enough to address content, short enough for keys.
 *
 * Exported for the addressing test, which pins the digest against a reference
 * SHA-256 — these twelve characters are bucket keys a client may cache
 * forever, so the hasher underneath them is not free to change.
 */
export function hash12(body: string): string {
  return new Bun.CryptoHasher("sha256").update(body, "utf8").digest("hex").slice(0, 12);
}

/**
 * Serialize a projected payload for ADDRESSING (each artifact's `<ver>`), with
 * the two wall-clock-driven fields zeroed.
 *
 * Several responses stamp a top-level `now` (results, ladder, episodes,
 * campaigns, models, info) that moves with wall clock, not with data; hashed
 * as-is it would make every render a new version, and the publisher would
 * re-upload the whole aggregate set every pass of an idle fleet. So the hash
 * sees a copy with `now: 0` while the EMITTED body keeps the real value.
 *
 * `playtimeMs` is zeroed for the same reason, wherever it appears (operator,
 * 2026-09-04, GitHub issue #38 — this reverses the earlier "nothing else is
 * normalized" rule). A live run's active time advances with the clock on every
 * pass, so hashing it made a run's detail — and every row of `runs.json` and
 * `results.json` that carries the figure — churn on passes where nothing had
 * happened. What that gives up is the two cases where the field moves without
 * anything beside it moving: a `LevelMark.playtimeMs` revised by a pause
 * recorded after the fact, and the live figure itself between turns. Both then
 * publish on the next real change rather than immediately, which is the trade
 * the issue asked for.
 *
 * Nothing else is normalized: `lastTs` and the `live` flag are data, and a
 * changed version is then correct. The same holds for the scheduler's
 * clock-crossings in models.json — a cooldown expiring or a pause going stale
 * flips a status the models page shows, so the version moving on those (rare,
 * boundary) events is deliberate. The invariant is "no data change and no
 * state-visible clock crossing ⇒ same version", not "idle wall clock ⇒ same
 * version".
 * (The spread below builds a hash-only local copy of an already-projected
 * payload, never anything emitted — the projection's no-spread rule is about
 * what ships; the replacer likewise touches only what is hashed.)
 */
function addressable(payload: object): string {
  const o = payload as Record<string, unknown>;
  return JSON.stringify(typeof o["now"] === "number" ? { ...o, now: 0 } : o, (key, value) =>
    key === "playtimeMs" && typeof value === "number" ? 0 : (value as unknown),
  );
}

export interface RendererOptions {
  runsDir: string;
  /** The config store the roster is read from; the data volume's by default. */
  configDbPath?: string;
  moduleUrl?: string;
  /**
   * The viewer handle to render from. Built from the options above when
   * omitted; injected by the tests that need to disturb the runs directory
   * partway through a pass. A handle without `release` simply keeps its memos,
   * which is what a plain function injected by a test is.
   */
  api?: ((req: Request) => Promise<Response>) | ApiHandle;
  /** A published fan-out run's window bytes a pass renders (`FANOUT_SEGMENT_BYTES` by default); a test's knob. */
  fanoutSegmentBytes?: number;
  /** All published fan-out runs' window bytes a pass renders (`FANOUT_PASS_BYTES` by default); a test's knob. */
  fanoutPassBytes?: number;
  /**
   * The longest a cold run goes without being rendered in full
   * (`FULL_RENDER_MS` by default). The bound on how stale an input the cold
   * fingerprint cannot see may leave a run's objects.
   */
  fullRenderMs?: number;
  /** The wall clock cold runs are judged on; `Date.now` but in tests. */
  clock?: () => number;
  /**
   * The deployment's groups (`groups.ts`). A group that is off publishes
   * nothing of its own: with evals off no ladder, `campaigns.json` or
   * `episodes.json`; with runner off no `models.json` and no fleet in
   * `live.json`. Absent is every group, today's set of objects exactly.
   */
  groups?: Groups;
  /**
   * Whether the public site carries the run history (true, the default) or
   * only the current view: false publishes the runs that have not ended —
   * live, or paused and coming back — and every aggregate over those alone,
   * and withdraws whatever an earlier pass published for a run that has
   * ended (`withdrawn`, which the engine deletes). The map, the fleet and the
   * live runs' pages stay; a finished run's page, trace and ladder row go.
   */
  history?: boolean;
  /**
   * The publisher's delay (`infra/publish-settings.ts`), carried on `live.json`
   * when it is above zero so the public shell reads data that old as on time
   * rather than stale. Absent or 0, `live.json` is what it always was.
   */
  delayMs?: number;
}

/**
 * Every run is rendered in full at least this often, skipped or not. The keys
 * are content-addressed, so a full render that finds nothing changed uploads
 * nothing; one that finds a change the fingerprint missed publishes it.
 */
export const FULL_RENDER_MS = 6 * 60 * 60_000;

/**
 * How many runs are in flight at once in the per-run pass.
 *
 * The two per-run routes are file reads, so the pass is latency-bound rather
 * than CPU-bound and overlapping them is most of the win; the bound is there
 * because a runs directory holds hundreds of runs and the viewer serialises
 * its scans per run, not globally.
 */
const RUN_CONCURRENCY = 8;

/**
 * How many bytes of a published fan-out run's characters' trace windows one
 * pass renders, per run (`renderFanout`). A raid's windows run to about 100 KB
 * each, so a ten-character six-hour raid is some 65 MB of them, whole on the
 * site within three passes.
 */
export const FANOUT_SEGMENT_BYTES = 24 * 1024 * 1024;

/**
 * How many bytes of trace windows one pass renders across every published
 * fan-out run (`fanoutShare`): four runs' worth, some 900 windows to encode and
 * PUT beside the pass's other work, and the most a batch can hold of them
 * whatever runs it carries. A backlog (every board run after a restart, or
 * the first release that publishes them) fills in newest first over passes
 * rather than in one pass long enough to let the live data go stale.
 */
export const FANOUT_PASS_BYTES = 4 * FANOUT_SEGMENT_BYTES;

/**
 * Where a streaming pass hands off each batch of per-run artifacts.
 *
 * The batch is the caller's the moment it arrives: the renderer drops its own
 * reference to those bodies as soon as the sink resolves, which is the whole
 * point of the shape.
 */
export type RunSink = (artifacts: SnapshotArtifact[], media: MediaArtifact[]) => Promise<readonly HeldBackRun[] | void>;

/**
 * A run whose new version the sink did not write: the publisher's secret scan
 * held it back (`infra/publish-core.ts`, `HeldBackRun`). Its row points at
 * `previous`, the version the bucket already holds, or at nothing.
 */
export interface HeldBackRun {
  runId: string;
  version: string;
  previous: string | null;
}

/**
 * Render the per-run artifacts in bounded groups and hand each to `sink`,
 * instead of returning them all at once.
 *
 * A pass over the whole runs tree otherwise holds every projected detail,
 * track, entries window and scratchpad until the last one is made, so what it
 * retains grows with the tree: the artifacts themselves, and — through the
 * handle — one entry index per run, which is far the larger of the two.
 * Streaming bounds both at `batch` runs' worth, which with the scanners reading
 * in windows is what took a pass over the 1,016-run tree from 4.4 GB peak RSS
 * to 0.78 GB (2026-09-08).
 *
 * Nothing about WHAT is rendered changes: the same runs, in the same listing
 * order, on the same keys, with the same bodies. Only the moment the bodies
 * are let go of does.
 *
 * `batch` is runs per group, not artifacts. The groups are barriers, so the
 * read pool is `min(RUN_CONCURRENCY, batch)` wide — a batch of 1 serializes
 * the pass, which is a legitimate (slow) setting and the sharpest test of the
 * invariant that batching changes nothing but memory.
 */
export interface RunStream {
  sink: RunSink;
  batch: number;
  /**
   * Whether to forget each run's viewer memos once its batch has flushed
   * (`ApiHandle.release`). Default true, because a streaming caller is by
   * definition walking the tree once and the memos are otherwise a live set
   * that grows with it — the largest single piece of a pass's memory
   *. The cost is that the next pass reads those
   * runs from disk again. Set false to keep a `--loop` publisher's passes cheap
   * on a tree small enough that its memos fit.
   */
  release?: boolean;
}

/**
 * What the bucket already holds (`infra/publish-core.ts`, `PublishedView`).
 * A trace segment the bucket has is neither fetched nor rendered again, and a
 * cold run whose objects it holds may be skipped whole (`coldFingerprint`).
 * Without a view, everything is rendered: the shape of a first pass, a
 * `--once` backfill and every test that does not pass one.
 */
export interface PublishedTrace {
  traceSegment(runId: string, t0: number): boolean;
  /** Whether the bucket holds this key. Optional: a view without it skips no run. */
  object?(path: string): boolean;
  /** The version of a run the bucket shows, or null: what a run that fails to render keeps. Optional: without it such a run is left out. */
  version?(runId: string): string | null;
}

/** A failure that is one sealed series' (`collector/src/sealed.ts`), not the viewer's: what a pass survives by keeping that run's published version. */
function isOneSeriesFailure(e: unknown): boolean {
  return e instanceof SealedSeriesUnreadable || e instanceof ObjectStoreUnavailable || e instanceof ObjectsElsewhere;
}

/** A run a pass could not render, and the version it kept (null: left out, never published). */
export interface FailedRun {
  runId: string;
  why: string;
  kept: string | null;
}

/**
 * How long all of a run's files must have been still before a pass may skip
 * it. Past every clock a run's objects read: the listing's live window (two
 * minutes), a trace window's settling (its end plus a minute), and the
 * collector's poll that brings the store level with the files.
 */
export const COLD_MS = 15 * 60_000;

/**
 * The files the per-run routes read. A run's derived-store rows are derived
 * from these. `run.sqlite-wal` with them: a 0.5 run's commits land there
 * until a checkpoint (runner/src/rundb.ts), and it is absent at rest. A v1
 * run's session record moves `live.json` on every write and `manifest.json`
 * when it closes, so those two stand for its segments.
 */
const RUN_INPUT_FILES = [
  "meta.json",
  "trajectory.jsonl",
  "run.sqlite",
  "run.sqlite-wal",
  "scratchpad.md",
  "session/live.json",
  "session/manifest.json",
  // A director writes clips after the fact, often once the run has gone cold;
  // the list is the one file it rewrites when a clip lands.
  "camera/clips.json",
] as const;

/**
 * Everything a cold run's four objects are a function of, hashed, or null when
 * the run is not cold.
 *
 * - **Its files**, by size and mtime. Every per-run route reads a run's own
 *   files or the store rows the collector derives from them.
 * - **Its listing row** as the viewer served it, not as it is published (the
 *   published row is the few fleet-table fields, `FleetRunFacts`): the store's view of
 *   the run, so a collector still catching up moves it, and the cost the detail
 *   repeats.
 * - **Its character's rows**, for a run in a chain of attempts. A freeplay
 *   attempt's detail and track name its neighbours and carry the chain's
 *   totals, so a successor appearing or a live attempt progressing changes a
 *   finished attempt's objects without touching its files.
 *
 * **Not watched**, and bounded instead by a full render every
 * `FULL_RENDER_MS`. Code is the main one: the projection, the redaction and
 * path-scrub lists, the codec, `model-cost`. So is the OpenRouter price table,
 * read once at start, which `bun wb data prices` rewrites. A new process brings in
 * both, and it starts with nothing remembered. Beyond those: a store row the
 * listing row does not reflect (a re-ingest that changes a run's state series
 * but not its totals), and lineage as the viewer's own fifteen-second listing
 * sees it, where it differs from the projected results the chain rows come
 * from. Cold is judged on the wall clock, never the render's `now`, which only
 * stamps `generatedAt`.
 */
function coldFingerprint(runsDir: string, row: { runId: string }, character: string, wall: number): string | null {
  const parts = [JSON.stringify(row), character];
  for (const name of RUN_INPUT_FILES) {
    let st: { size: number; mtimeMs: number };
    try {
      st = statSync(join(runsDir, row.runId, name));
    } catch {
      // A 0.5 run has no session record, and most runs no camera; their hash stays what it was.
      if (!name.startsWith("session/") && !name.startsWith("camera/")) parts.push(`${name} -`);
      continue;
    }
    if (st.mtimeMs > wall - COLD_MS) return null;
    parts.push(`${name} ${st.size} ${st.mtimeMs}`);
  }
  return hash12(parts.join("\n"));
}

/**
 * Build a renderer that can run pass after pass over one viewer handle.
 *
 * The handle is the reason this exists. `createApi` keeps its trajectory
 * memos — the (size, mtime) totals cache and the per-run fact cache — in its
 * own closure, so a publisher that built a fresh handle every pass would
 * re-read every trajectory in the runs directory once a minute, forever. One
 * handle across passes means a finished run is read once per process and a
 * live one only as it grows, which is exactly what those caches were for.
 *
 * `render(now)` is otherwise self-contained: nothing but the handle survives a
 * pass, so two renders of unchanged input still land on the same addresses.
 * `render(now, stream)` additionally streams the per-run artifacts out as they
 * are made — see `RunStream` — and then leaves them out of the result it
 * returns, which is otherwise identical.
 */
export function createRenderer(
  opts: RendererOptions,
): (now?: number, stream?: RunStream, published?: PublishedTrace) => Promise<SnapshotResult> {
  const handle =
    opts.api ??
    createApi({
      runsDir: opts.runsDir,
      // Never read: the renderer requests no tile, and this handle is built
      // public with `tilesPublic` left off — so `/tiles/` is withheld here
      // regardless of what the live viewer's env says. A directory that need
      // not exist.
      tilesDir: join(opts.runsDir, "tiles-unused"),
      publicMode: true,
      // An unroutable loopback port by default, so a render on a machine with no
      // worldserver reports `worldserver: null` quickly instead of hanging.
      moduleUrl: opts.moduleUrl ?? "http://127.0.0.1:1",
      ...(opts.configDbPath !== undefined ? { configDbPath: opts.configDbPath } : {}),
      ...(opts.groups !== undefined ? { groups: opts.groups } : {}),
    });
  const groups = opts.groups ?? ALL_GROUPS;

  /**
   * The handle's own eviction, when it has one. A test may inject a bare
   * function; then a streamed pass simply keeps what it read, as before.
   */
  const releaseRun: ((runId: string) => void) | undefined =
    typeof (handle as Partial<ApiHandle>).release === "function"
      ? (runId): void => (handle as ApiHandle).release(runId)
      : undefined;
  const unpublishedRuns: (() => Promise<string[]>) | undefined =
    typeof (handle as Partial<ApiHandle>).unpublishedRuns === "function" ? () => (handle as ApiHandle).unpublishedRuns() : undefined;

  /**
   * What each cold run rendered to, by run: the fingerprint of its inputs, the
   * keys its row pointed at, and the trace windows its track listed.
   *
   * A pass used to render every run in the listing — four routes each, every
   * trajectory re-scanned (the streamed pass releases them) and a handful of
   * store queries apiece — to land almost all of them on keys the bucket
   * already held. Measured on the fleet, that was ~5,000 store queries and
   * ~16 GB of reads a pass for some 580 runs, nearly all of them long
   * finished. A run whose fingerprint is the one it rendered under, and whose
   * objects the bucket still holds, is now published by pointing its row at
   * them again. That is what a render would have produced, by the
   * fingerprint's own argument, without making it.
   *
   * Per process, like the handle: a restart, which is also the only way the
   * code a render runs can change, starts empty and renders everything once.
   * And an entry stands for at most `fullRenderMs`, so every run is rendered
   * in full that often whatever its fingerprint says.
   */
  /**
   * Whether each published fan-out run's last render published every window
   * its characters have (`renderFanout`'s `complete`), whatever its cold
   * fingerprint: what orders the pass's share (`fanoutShare`). Per process,
   * a boolean per run.
   */
  const fanoutWhole = new Map<string, boolean>();
  const coldRuns = new Map<
    string,
    {
      fingerprint: string;
      snapshot: NonNullable<RunListRow["snapshot"]>;
      trace: number[] | null;
      /**
       * A published fan-out run's characters: each one's windows its track
       * lists, and whether those are every closed window it has. A run whose
       * characters' windows are still being published (`FANOUT_SEGMENT_BYTES`)
       * is never skipped: the next pass publishes more of them.
       */
      fanout: { complete: boolean; trace: [string, number[]][] } | null;
      renderedAt: number;
      /** The clip keys its `clips.json` names, and that body, for the home page's clip. */
      media: string[];
      clips: ClipsResponse | null;
    }
  >();
  /**
   * Each clip file's hash by path, at the size, mtime and inode it was read
   * at: a video part is hashed once per process, not once per pass.
   */
  const fileHashes = new Map<string, { size: number; mtimeMs: number; ino: number; hash: string }>();
  const hashFile = async (file: string, st: { size: number; mtimeMs: number; ino: number }): Promise<string> => {
    const hit = fileHashes.get(file);
    if (hit !== undefined && hit.size === st.size && hit.mtimeMs === st.mtimeMs && hit.ino === st.ino) return hit.hash;
    const hasher = new Bun.CryptoHasher("sha256");
    for await (const chunk of Bun.file(file).stream()) hasher.update(chunk);
    const hash = hasher.digest("hex");
    fileHashes.set(file, { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, hash });
    return hash;
  };

  /**
   * A run's video as published: the handle's projected body with each part's
   * video and poster named by its bucket key, and the files behind those keys.
   * The parts stop at the first whose video is gone by now, a poster that is
   * gone is null, and a video left with no part is none. A closed part is
   * never encoded again, so its bytes, hash and key stay what they were; only
   * the open part's key moves as it grows.
   */
  const publishClips = async (runId: string, body: ClipsResponse): Promise<{ clips: ClipsResponse; media: MediaArtifact[] } | null> => {
    const media: MediaArtifact[] = [];
    const listed = readClips(opts.runsDir, runId);
    const keyOf = async (name: string, kind: ClipMediaKind): Promise<string | null> => {
      const hit = clipMedia(opts.runsDir, runId, name, kind, listed);
      if (hit === null) return null;
      const hash = await hashFile(hit.file, hit.stat);
      const path = clipMediaKey(runId, name, hash.slice(0, 12), kind);
      media.push({
        path,
        file: hit.file,
        hash,
        size: hit.stat.size,
        mtimeMs: hit.stat.mtimeMs,
        contentType: CLIP_CONTENT_TYPE[kind],
        cacheControl: IMMUTABLE_CACHE,
      });
      return path;
    };
    const parts: VideoPartView[] = [];
    for (const p of body.parts) {
      const video = await keyOf(p.name, "mp4");
      if (video === null) break;
      const poster = p.poster === null ? null : await keyOf(p.name, "jpg");
      parts.push({ ...p, video, poster });
    }
    if (parts.length === 0) return null;
    return { clips: projectClips({ ...body, runId, parts }), media };
  };
  const fullRenderMs = opts.fullRenderMs ?? FULL_RENDER_MS;
  const clock = opts.clock ?? Date.now;

  /** A route that must answer, or the pass is not a snapshot. */
  const get = async <T>(path: string): Promise<T> => {
    const res = await handle(new Request(`http://snapshot.local${path}`));
    if (res.status !== 200) throw new Error(`snapshot render: ${path} answered ${res.status}`);
    return (await res.json()) as T;
  };

  /**
   * A per-run route, where a 404 is a fact about the world rather than a fault.
   *
   * The runner archives a finished run by moving its directory out of the runs
   * directory, and a run listed at the top of a pass may be gone by the time
   * this pass asks about it. That must cost the run's two artifacts and
   * nothing else: throwing here would drop `live.json` too, so an archive
   * would blind the whole dashboard for an interval. Any other status is still
   * a fault and still throws.
   */
  const getIfPresent = async <T>(path: string): Promise<T | null> => {
    const res = await handle(new Request(`http://snapshot.local${path}`));
    if (res.status === 404) return null;
    if (res.status !== 200) throw new Error(`snapshot render: ${path} answered ${res.status}`);
    return (await res.json()) as T;
  };

  /**
   * A per-run text route, with the same 404 rule as `getIfPresent`.
   *
   * The scrub is applied here as well as on the handle, for the same reason
   * every JSON body crosses the projection here even though the handle is
   * public: the invariant is "nothing reaches an artifact unscrubbed", not
   * "the handle was public". A text route has no projector to carry it, so it
   * says so itself. The scrub is idempotent, so doing it twice is doing it
   * once.
   */
  const getTextIfPresent = async (path: string): Promise<string | null> => {
    const res = await handle(new Request(`http://snapshot.local${path}`));
    if (res.status === 404) return null;
    if (res.status !== 200) throw new Error(`snapshot render: ${path} answered ${res.status}`);
    return scrubPathsText(await res.text());
  };

  return async function render(nowArg?: number, stream?: RunStream, published?: PublishedTrace): Promise<SnapshotResult> {
    const now = nowArg ?? Date.now();
    // A pass renders off a listing built for it, never one the handle has held since the last pass.
    if (typeof (handle as Partial<ApiHandle>).staleListing === "function") (handle as ApiHandle).staleListing();
    /*
     * Every trace window a run's published track lists, by run: the ones the
     * bucket held before this pass and the ones this pass renders into the run
     * wave. `live.json` is written after that wave, and its `recent` windows
     * are cut to these, so it can never name a segment the bucket does not
     * hold — a reader that followed one would cache the 404 at the edge for a
     * day.
     */
    const traceListed = new Map<string, ReadonlySet<number>>();

    // Everything below is projected the moment it is parsed, so no unprojected
    // body exists past this block for a later step to serialize by mistake.
    const info = projectInfo(await get<ApiInfoResponse>("/api/info"));
    // The runs that are never published. A handle that cannot say (a bare
    // function a test injects) withholds none beyond what it serves.
    const withdrawn = unpublishedRuns === undefined ? [] : [...(await unpublishedRuns())];
    const withheld = new Set(withdrawn);
    const fullListing = await get<RunsResponse>("/api/runs");
    /*
     * Without the history, a run that has ended is withheld like a run that is
     * never published, and withdrawn with them, so its objects leave the
     * bucket as it ends. Ended is the results row's verdict, which the public
     * handle keeps where its listing row does not; a run with no row there
     * stays. With the history (the default) none of this runs.
     */
    if (opts.history === false) {
      const verdicts = await get<ResultsResponse>("/api/results?episode=all&includeOverrides=1");
      for (const r of verdicts.runs) {
        if (r.terminationReason !== null && !withheld.has(r.runId)) {
          withheld.add(r.runId);
          withdrawn.push(r.runId);
        }
      }
    }
    const listing: RunsResponse = { ...fullListing, runs: fullListing.runs.filter((r) => !withheld.has(r.runId)) };
    /**
     * The runs that may be published: listed, and not withheld. Positions
     * keep only these, so a run the listing does not vouch for is left out
     * rather than guessed at.
     */
    const publishable = new Set(listing.runs.map((r) => r.runId));
    const keepResults = (r: ResultsResponse): ResultsResponse => ({
      ...r,
      runs: r.runs.filter((row) => !withheld.has(row.runId) && !isNotAModelRun(row)),
    });
    const runs = projectRuns(listing);
    // The listing as the viewer served it, by run, for the cold fingerprint: the
    // published row is only the fleet-table fields (`FleetRunFacts`), and a store row moving
    // a field it no longer carries (a termination, a pause) must still move it.
    const served = new Map(listing.runs.map((r) => [r.runId, r]));
    const results = projectResults(keepResults(await get<ResultsResponse>("/api/results?episode=all&includeOverrides=1")));
    const ladders: [string, ResultsResponse][] = [];
    // `probing` has no ladder (operator, 2026-08-29; the reason is at
    // `LADDER_EPISODES` in api-results.ts), so no `ladder-probing.json` is published.
    // None at all with the evals group off, nor its other two aggregates.
    if (groups.evals) {
      for (const ep of EPISODE_IDS.filter((id) => id !== "probing" && !isTaskEpisode(id))) {
        ladders.push([ep, projectResults(keepResults(await get<ResultsResponse>(`/api/ladder?episode=${ep}`)))]);
      }
    }
    const episodes = groups.evals ? projectEpisodes(await get<EpisodesResponse>("/api/episodes")) : null;
    // The dungeon board: an eval aggregate like the ladders.
    const dungeons = groups.evals ? projectDungeons(await get<DungeonsResponse>("/api/dungeons")) : null;
    // The runner group's two: the scheduler's verdict per model, and the fleet.
    const models = groups.runner ? projectModels(await get<ModelsResponse>("/api/models")) : null;
    const campaigns = groups.evals ? projectCampaigns(await get<CampaignsResponse>("/api/campaigns")) : null;
    const tools = groups.runner ? projectTools(await get<ToolsResponse>("/api/tools")) : null;
    const fleet = groups.runner ? projectFleet(withoutRuns(await get<FleetResponse>("/api/fleet"), withheld)) : null;
    const allPositions = await get<PositionsResponse>("/api/positions");
    // A fan-out character's position (`<run-id>~<Character>`) is its run's to publish: the public handle kept it only for a board's attempt.
    const positions = projectPositions({ ...allPositions, positions: allPositions.positions.filter((p) => publishable.has(parseFanoutSessionId(p.runId)?.runId ?? p.runId)) });
    /*
     * The units around each live run, read straight after the feed that
     * flagged it: the window reaches back from now, and read after the run
     * wave it would start a pass's length later than the public map's
     * playhead stands. A run gone mid-pass answers 404 and loses its flag in
     * `livePositions`.
     */
    const windows: Record<string, NearbyWindow> = {};
    for (const p of positions.positions) {
      if (p.nearby !== true) continue;
      const w = await getIfPresent<NearbyWindow>(`/api/run/${encodeURIComponent(p.runId)}/nearby?span=${PUBLIC_NEARBY_SPAN_MS}`);
      if (w !== null) windows[p.runId] = w;
    }
    const nearby = projectLiveNearby(windows, positions);

    /** Envelope and serialize one projected payload. */
    const envelope = (payload: object): string =>
      JSON.stringify({ generatedAt: now, attribution: PUBLIC_ATTRIBUTION, ...payload });

    /**
     * A published fan-out run's characters (operator, 2026-12-09: a board's runs'
     * characters are published): each one's track off the public handle, which
     * answers a character of a run it publishes and of no other, and its
     * closed windows the bucket does not hold yet, as the run's own are.
     *
     * Bounded twice a pass, in bytes as written: `FANOUT_SEGMENT_BYTES` a run
     * and `FANOUT_PASS_BYTES` across them (`budget`, the run's share of the
     * pass, settled before the runs are rendered). Ten characters' six hours
     * are hundreds of windows of a raid's fights, far more than one batch
     * should hold. The windows are taken oldest first across the characters,
     * so the replay fills in from the start for all of them together, and each
     * character's published track lists only the windows the bucket holds or
     * this pass writes, as a track must; `complete` says whether that is every
     * one, and a run that is not is rendered again next pass. The characters
     * are read one at a time. One whose track does not read is left out of the
     * run's list this pass, and a window that is missing or does not read is
     * not listed this pass: either leaves the run incomplete, to be tried
     * again, and neither costs the run its page. The one exception is a
     * character whose sealed series cannot be read (`isOneSeriesFailure`):
     * that fails the run, which keeps its published version whole and is
     * reported, rather than publishing a list with a character quietly gone.
     */
    const renderFanout = async (
      list: readonly { id: string; character: string }[],
      published: PublishedTrace | undefined,
      budget: number,
    ): Promise<{ characters: { id: string; character: string; track: TrackResponse }[]; segments: SnapshotArtifact[]; complete: boolean }> => {
      const characters: { id: string; character: string; track: TrackResponse; listed: number[] }[] = [];
      let complete = true;
      for (const c of list) {
        const t = await getIfPresent<TrackResponse>(`/api/run/${encodeURIComponent(c.id)}/track`).catch((e: unknown) => {
          if (isOneSeriesFailure(e)) throw e;
          return null;
        });
        if (t === null) {
          complete = false;
          continue;
        }
        const track = projectTrack(t);
        characters.push({ id: c.id, character: c.character, track, listed: track.trace === undefined ? [] : unpackSegs(track.trace.segs, track.trace.segMs) });
      }
      const has = (sid: string, t0: number): boolean => published?.traceSegment(sid, t0) === true;
      const todo = characters
        .flatMap((c) => c.listed.filter((t0) => !has(c.id, t0)).map((t0) => ({ c, t0 })))
        .sort((a, b) => a.t0 - b.t0 || (a.c.id < b.c.id ? -1 : a.c.id > b.c.id ? 1 : 0));
      const segments: SnapshotArtifact[] = [];
      const written = new Set<string>();
      let bytes = 0;
      for (const { c, t0 } of todo) {
        if (bytes >= budget) break;
        const seg = await getIfPresent<TraceSegment>(`/api/run/${encodeURIComponent(c.id)}/trace/${t0}`).catch(() => null);
        if (seg === null) continue;
        const body = envelope(projectTraceSegment(seg));
        bytes += Buffer.byteLength(body, "utf8");
        segments.push({ path: traceSegmentKey(c.id, t0), body, contentType: "application/json", cacheControl: IMMUTABLE_CACHE });
        written.add(`${c.id} ${t0}`);
      }
      const out = characters.map((c) => {
        const kept = c.listed.filter((t0) => has(c.id, t0) || written.has(`${c.id} ${t0}`));
        if (kept.length < c.listed.length) complete = false;
        if (c.track.trace === undefined || kept.length === c.listed.length) return { id: c.id, character: c.character, track: c.track };
        const { trace: _whole, ...rest } = c.track;
        const track: TrackResponse = kept.length === 0 ? rest : { ...rest, trace: { segMs: c.track.trace.segMs, segs: packSegs(kept, c.track.trace.segMs) } };
        return { id: c.id, character: c.character, track: projectTrack(track) };
      });
      return { characters: out, segments, complete };
    };

    /*
     * Per-run artifacts first: `runs.json` rows carry the resulting paths, so
     * the run addressing has to settle before the snap bodies are hashed. `ver`
     * is a hash over the projected detail, track, entries window and
     * scratchpad — a finished run re-renders to the same key, a changed one (a
     * live run that grew) claims a new one, and the row is what tells a client
     * which is current.
     *
     * The pool overlaps the file reads; the results are parked by listing
     * position so the artifact order is the listing's, not the order the pool
     * happened to finish in. A run whose two artifacts are missing leaves its
     * slot empty and its row pointerless, which is what the snapshot client
     * already reads as "no published detail for this run".
     *
     * A group at a time when the caller streams: the rows (small, and needed
     * for `runs.json` either way) survive the pass, the bodies do not.
     */
    const rows = runs.runs;
    // Clamped, and finite: a `NaN` batch would slice one empty group and leave
    // every row without its snapshot pointers on a manifest that still flipped.
    const groupSize =
      stream === undefined || !Number.isFinite(stream.batch) ? Math.max(1, rows.length) : Math.max(1, Math.floor(stream.batch));
    const artifacts: SnapshotArtifact[] = [];
    const media: MediaArtifact[] = [];
    /** Keys a cold row names that this pass did not render (`SnapshotResult.reused`). */
    const reused: string[] = [];
    /** Runs this pass could not render (`SnapshotResult.failedRuns`). */
    const failedRuns: FailedRun[] = [];
    /** Each run's published clips this pass, rendered or cold: the home page's clip is picked from them. */
    const clipsOf = new Map<string, ClipsResponse>();
    /*
     * Each run's character, as the rows of all its attempts: part of a chained
     * run's cold fingerprint, built once a pass off the results already in hand
     * (the same rows the public character page derives the chain from). A run
     * of one attempt has none.
     */
    const lineage = lineageIndex(results.runs);
    const attemptsOf = new Map<string, ResultRun[]>();
    for (const r of results.runs) {
      const l = lineage.get(r.runId);
      if (l === undefined || l.attempts < 2) continue;
      const list = attemptsOf.get(l.characterId) ?? [];
      list.push(r);
      attemptsOf.set(l.characterId, list);
    }
    const characterText = new Map<string, string>();
    const characterOf = (runId: string): string => {
      const id = lineage.get(runId)?.characterId;
      const list = id === undefined ? undefined : attemptsOf.get(id);
      if (id === undefined || list === undefined) return "";
      let text = characterText.get(id);
      if (text === undefined) {
        text = JSON.stringify([...list].sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0)));
        characterText.set(id, text);
      }
      return text;
    };
    // Only a pass that can see the bucket may skip: it must know the objects are still there.
    const holds = published?.object?.bind(published);
    const wall = clock();
    /*
     * Each published fan-out run's share of this pass's character windows
     * (`renderFanout`), each up to `FANOUT_SEGMENT_BYTES` until
     * `FANOUT_PASS_BYTES` is shared out: first the runs whose last render left
     * windows out (or that this process has not rendered yet), then the ones
     * it published whole, which a live run's newly closed windows can need;
     * within each, the newest ended first and a live one first of all.
     * Settled before the runs are rendered, so the pool's order cannot decide
     * it. A share a run does not spend is not handed on this pass, so a run
     * published whole costs an older one its share only when there is share
     * left over for it anyway. After a restart every such run is unrendered
     * once, which can cost the older ones a pass.
     */
    const fanoutShare = new Map<string, number>();
    {
      const perRun = opts.fanoutSegmentBytes ?? FANOUT_SEGMENT_BYTES;
      let left = opts.fanoutPassBytes ?? FANOUT_PASS_BYTES;
      // Off the results rows, which keep a run's end and liveness where the public listing row does not.
      const ends = new Map(results.runs.map((r) => [r.runId, r.live ? Number.MAX_SAFE_INTEGER : (r.endedAt ?? r.startedAt ?? 0)]));
      const endOf = (id: string): number => ends.get(id) ?? 0;
      const tier = (id: string): number => (fanoutWhole.get(id) === true ? 1 : 0);
      const candidates = rows
        .map((r) => r.runId)
        .filter((id) => statSync(join(opts.runsDir, id, "sessions"), { throwIfNoEntry: false })?.isDirectory() === true)
        .sort((a, b) => tier(a) - tier(b) || endOf(b) - endOf(a) || (a < b ? -1 : a > b ? 1 : 0));
      for (const id of candidates) {
        if (left <= 0) break;
        const share = Math.min(perRun, left);
        fanoutShare.set(id, share);
        left -= share;
      }
    }
    for (let start = 0; start < rows.length; start += groupSize) {
      const group = rows.slice(start, start + groupSize);
      const perRun: (SnapshotArtifact[] | undefined)[] = new Array(group.length);
      const perRunMedia: (MediaArtifact[] | undefined)[] = new Array(group.length);
      let next = 0;
      const worker = async (): Promise<void> => {
        for (let i = next++; i < group.length; i = next++) {
          const row = group[i]!;
          const id = encodeURIComponent(row.runId);
          // The listing's own row, as served, not the published one.
          const fingerprint =
            holds === undefined ? null : coldFingerprint(opts.runsDir, served.get(row.runId) ?? row, characterOf(row.runId), wall);
          const cold = fingerprint === null ? undefined : coldRuns.get(row.runId);
          if (
            cold !== undefined &&
            cold.fingerprint === fingerprint &&
            // The safety net under everything the fingerprint cannot see.
            wall - cold.renderedAt < fullRenderMs &&
            Object.values(cold.snapshot).every((key) => holds!(key)) &&
            cold.media.every((key) => holds!(key)) &&
            (cold.trace ?? []).every((t0) => published!.traceSegment(row.runId, t0)) &&
            (cold.fanout === null ||
              (cold.fanout.complete && cold.fanout.trace.every(([sid, t0s]) => t0s.every((t0) => published!.traceSegment(sid, t0)))))
          ) {
            row.snapshot = cold.snapshot;
            reused.push(...Object.values(cold.snapshot), ...cold.media);
            if (cold.trace !== null) traceListed.set(row.runId, new Set(cold.trace));
            // Its characters' windows, under their own ids, for their live positions (`livePositions`).
            for (const [sid, t0s] of cold.fanout?.trace ?? []) traceListed.set(sid, new Set(t0s));
            if (cold.clips !== null) clipsOf.set(row.runId, cold.clips);
            continue;
          }
          try {
            const [detail, track, entries, scratchpad] = await Promise.all([
              getIfPresent<RunDetailResponse>(`/api/run/${id}`).then((b) => (b === null ? null : projectRunDetail(b))),
              getIfPresent<TrackResponse>(`/api/run/${id}/track`).then((b) => (b === null ? null : projectTrack(b))),
              getIfPresent<EntriesResponse>(`/api/run/${id}/entries?limit=${ENTRIES_WINDOW}`).then((b) =>
                b === null ? null : projectEntries(b),
              ),
              // A run with no scratchpad.md is a 404 here and simply has no artifact.
              getTextIfPresent(`/api/run/${id}/scratchpad`),
            ]);
            // Any of the three JSON halves missing means the run went away
            // mid-pass; a row must never point at part of a set, so all are
            // dropped together.
            if (detail === null || track === null || entries === null) continue;
            // The camera's clips, on a run that has any: a 404 is a run without.
            const clipsBody = await getIfPresent<ClipsResponse>(`/api/run/${id}/clips`);
            const camera = clipsBody === null ? null : await publishClips(row.runId, projectClips(clipsBody));
            /*
             * The run's closed trace windows the bucket does not hold yet, each its
             * own immutable object. Only listed windows are asked for, so a 404 is
             * the run going away mid-pass, and the run is dropped like any other
             * half going missing: its track lists these, and must not land
             * without them. A run with no trace lists none and costs nothing here.
             */
            const segments: SnapshotArtifact[] = [];
            let segmentMissing = false;
            for (const t0 of track.trace === undefined ? [] : unpackSegs(track.trace.segs, track.trace.segMs)) {
              if (published?.traceSegment(row.runId, t0) === true) continue;
              const seg = await getIfPresent<TraceSegment>(`/api/run/${id}/trace/${t0}`);
              if (seg === null) {
                segmentMissing = true;
                break;
              }
              segments.push({
                path: traceSegmentKey(row.runId, t0),
                body: envelope(projectTraceSegment(seg)),
                contentType: "application/json",
                cacheControl: IMMUTABLE_CACHE,
              });
            }
            if (segmentMissing) continue;
            // A published fan-out run's characters, their tracks and their windows (`renderFanout`).
            const fan = track.fanout === undefined || track.fanout.length === 0 ? null : await renderFanout(track.fanout, published, fanoutShare.get(row.runId) ?? 0);
            if (fan !== null) fanoutWhole.set(row.runId, fan.complete);
            const runTrack: TrackResponse = fan === null ? track : { ...track, fanout: fan.characters.map((c) => ({ id: c.id, character: c.character })) };
            if (track.trace !== undefined) traceListed.set(row.runId, new Set(unpackSegs(track.trace.segs, track.trace.segMs)));
            // Each character's windows as its published track lists them: what its live position may name.
            for (const c of fan?.characters ?? []) traceListed.set(c.id, new Set(c.track.trace === undefined ? [] : unpackSegs(c.track.trace.segs, c.track.trace.segMs)));
            // The version covers everything the row points at, so a window that
            // grew, a scratchpad rewritten, or a track that gained a field
            // (`travel`) between two identical details still lands on a new key
            // rather than mutating an immutable one. The track used to be left
            // out because a successor attempt moves the detail's `character`
            // with it; that covers nothing else, and a key the edge caches for
            // a year cannot be corrected in place.
            // The clips join the hash only where there are any, so a run without
            // keeps the key it always had.
            // A fan-out run's characters' tracks join it only where there are any, so every other run keeps its key.
            const ver = hash12(
              [
                addressable(detail),
                addressable(runTrack),
                addressable(entries),
                scratchpad ?? "",
                ...(camera === null ? [] : [addressable(camera.clips)]),
                ...(fan === null ? [] : fan.characters.map((c) => `${c.character}\n${addressable(c.track)}`)),
              ].join("\n"),
            );
            // Run ids are `isValidRunId`-safe (`[A-Za-z0-9._-]+`), so they are bucket
            // keys as-is; anything else never got a run directory to be listed from.
            const base = `v1/run/${row.runId}/${ver}`;
            const paths: NonNullable<typeof row.snapshot> = {
              detail: `${base}/detail.json`,
              track: `${base}/track.json`,
              entries: `${base}/entries.json`,
              ...(scratchpad === null ? {} : { scratchpad: `${base}/scratchpad.json` }),
              ...(camera === null ? {} : { clips: `${base}/clips.json` }),
            };
            const immutable = (path: string, body: string): SnapshotArtifact => ({
              path,
              body,
              contentType: "application/json",
              cacheControl: IMMUTABLE_CACHE,
            });
            perRun[i] = [
              immutable(paths.detail, envelope(detail)),
              immutable(paths.track, envelope(runTrack)),
              immutable(paths.entries!, envelope(entries)),
              ...(paths.scratchpad === undefined ? [] : [immutable(paths.scratchpad, envelope({ text: scratchpad }))]),
              ...(paths.clips === undefined || camera === null ? [] : [immutable(paths.clips, envelope(camera.clips))]),
              // Beside the run's own track, under its version: found from the run's row (`fanoutTrackKey`).
              ...(fan === null ? [] : fan.characters.map((c) => immutable(fanoutTrackKey(paths.track, c.character), envelope(c.track)))),
              // In the same batch, so in the same run wave as the track listing them.
              ...segments,
              ...(fan === null ? [] : fan.segments),
            ];
            row.snapshot = paths;
            perRunMedia[i] = camera?.media ?? [];
            if (camera !== null) clipsOf.set(row.runId, camera.clips);
            // Remembered whatever this pass's upload does: a later pass skips
            // only once the bucket holds every key, so a failed PUT renders again.
            if (fingerprint !== null) {
              coldRuns.set(row.runId, {
                fingerprint,
                snapshot: paths,
                trace: track.trace === undefined ? null : unpackSegs(track.trace.segs, track.trace.segMs),
                fanout:
                  fan === null
                    ? null
                    : {
                        complete: fan.complete,
                        trace: fan.characters.map((c): [string, number[]] => [c.id, c.track.trace === undefined ? [] : unpackSegs(c.track.trace.segs, c.track.trace.segMs)]),
                      },
                renderedAt: wall,
                media: (camera?.media ?? []).map((m) => m.path),
                clips: camera?.clips ?? null,
              });
            } else coldRuns.delete(row.runId);
          } catch (e) {
            /*
             * One run whose sealed series cannot be read (its object gone or not
             * the one sealed, an objects store that does not answer or is not
             * the one the store recorded), its own or a fan-out character's, is
             * that run's alone: it keeps the version the bucket already shows,
             * or is left out when it never had one, and the pass goes on,
             * reported (`failedRuns`). Anything else (a route answering 500, a
             * broken viewer) still fails the pass, as it always has: a snapshot
             * that quietly kept old versions would hide it.
             */
            if (!isOneSeriesFailure(e)) throw e;
            const kept = published?.version?.(row.runId) ?? null;
            failedRuns.push({ runId: row.runId, why: e instanceof Error ? e.message : String(e), kept });
            perRun[i] = undefined;
            perRunMedia[i] = undefined;
            clipsOf.delete(row.runId);
            coldRuns.delete(row.runId);
            fanoutWhole.delete(row.runId);
            cutToPublished(traceListed, row.runId, published);
            if (kept === null) {
              delete row.snapshot;
              continue;
            }
            const base = `v1/run/${row.runId}/${kept}`;
            const has = (path: string): boolean => holds?.(path) === true;
            row.snapshot = {
              detail: `${base}/detail.json`,
              track: `${base}/track.json`,
              entries: `${base}/entries.json`,
              ...(has(`${base}/scratchpad.json`) ? { scratchpad: `${base}/scratchpad.json` } : {}),
              ...(has(`${base}/clips.json`) ? { clips: `${base}/clips.json` } : {}),
            };
            // Named by this flip as a skipped run's are, so the version is kept and not pruned.
            reused.push(row.snapshot.detail);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(RUN_CONCURRENCY, group.length) }, worker));

      const made = perRun.flatMap((a) => a ?? []);
      const madeMedia = perRunMedia.flatMap((m) => m ?? []);
      if (stream === undefined) {
        artifacts.push(...made);
        media.push(...madeMedia);
      } else {
        const held = await stream.sink(made, madeMedia);
        /*
         * A run the sink held back keeps the version the bucket already has:
         * its row points there (only at what the bucket holds of it), or at
         * nothing for a run never published, which reads as "no published
         * detail". Its new trace windows and clips were not written, so
         * `live.json` and the highlight name none of them.
         */
        for (const h of held ?? []) {
          const row = group.find((r) => r.runId === h.runId);
          if (row === undefined) continue;
          clipsOf.delete(h.runId);
          coldRuns.delete(h.runId);
          cutToPublished(traceListed, h.runId, published);
          if (h.previous === null) {
            delete row.snapshot;
            continue;
          }
          const base = `v1/run/${h.runId}/${h.previous}`;
          const has = (path: string): boolean => holds?.(path) === true;
          row.snapshot = {
            detail: `${base}/detail.json`,
            track: `${base}/track.json`,
            entries: `${base}/entries.json`,
            ...(has(`${base}/scratchpad.json`) ? { scratchpad: `${base}/scratchpad.json` } : {}),
            ...(has(`${base}/clips.json`) ? { clips: `${base}/clips.json` } : {}),
          };
        }
        // Only after the sink has taken them: until it returns, this pass may
        // still need the run it is holding.
        if (stream.release !== false && releaseRun !== undefined) {
          for (const row of group) releaseRun(row.runId);
        }
      }
    }

    /*
     * The home page's one clip, picked from the clips this pass published,
     * so it names only keys the run wave has written. The model is the run's
     * own, a public fact on every row.
     */
    const modelOf = new Map(results.runs.map((r) => [r.runId, r.model]));
    const highlight: HighlightResponse = projectHighlight({
      highlight: pickHighlight(
        rows.flatMap((r) => {
          const clips = clipsOf.get(r.runId);
          return clips === undefined ? [] : [{ runId: r.runId, model: modelOf.get(r.runId) ?? null, clips }];
        }),
      ),
    });

    /*
     * The snap set, in a fixed order. Each aggregate is addressed by its own
     * payload, so an unchanged one lands on the key it already had and costs
     * the publisher nothing; `gen` is then the hash of the name/version pairs,
     * which is the manifest's content and nothing else. The order is part of
     * `gen`, so it must not depend on iteration luck — and the name is part of
     * each key, so two aggregates that happen to serialize identically (two
     * empty ladders) still get their own object.
     */
    const snap: [string, object][] = [
      ["info.json", info],
      ["runs.json", runs],
      ["results.json", results],
      ...ladders.map(([ep, body]): [string, object] => [`ladder-${ep}.json`, body]),
      ...(episodes === null ? [] : [["episodes.json", episodes] as [string, object]]),
      ...(dungeons === null ? [] : [["dungeons.json", dungeons] as [string, object]]),
      ...(models === null ? [] : [["models.json", models] as [string, object]]),
      ...(campaigns === null ? [] : [["campaigns.json", campaigns] as [string, object]]),
      ...(tools === null ? [] : [["tools.json", tools] as [string, object]]),
      // Only when a published run has a clip, so a tree without a camera
      // publishes the set it always did.
      ...(highlight.highlight === null ? [] : [["highlight.json", highlight] as [string, object]]),
    ];
    const versions = snap.map(([name, payload]): [string, object, string] => [name, payload, hash12(addressable(payload))]);
    const paths: Record<string, string> = {};
    for (const [name, , ver] of versions) paths[name] = `v1/snap/${ver}/${name}`;
    const gen = hash12(versions.map(([name, , ver]) => `${name} ${ver}`).join("\n"));

    const out: SnapshotArtifact[] = [
      {
        path: "v1/manifest.json",
        // The envelope's fields plus the one fact the manifest exists for:
        // where each aggregate is this pass. `gen` rides along as the set's
        // identity — a reader may use it to tell two manifests apart, but it
        // addresses nothing.
        body: JSON.stringify({ gen, artifacts: paths, generatedAt: now, attribution: PUBLIC_ATTRIBUTION }),
        contentType: "application/json",
        cacheControl: MUTABLE_CACHE,
      },
      /*
       * Written every pass, empty or not: the key is world-readable whether or
       * not anything names it, so a pass with no units overwrites the last
       * windows rather than leaving them there. Empty, it carries no clock, so
       * its bytes are the same every idle pass and the publisher's body-hash
       * diff spends no PUT on it. The engine writes it before `live.json`,
       * which names it.
       */
      {
        path: PUBLIC_NEARBY_KEY,
        body: JSON.stringify(
          Object.keys(nearby).length === 0
            ? { attribution: PUBLIC_ATTRIBUTION, nearby }
            : { generatedAt: now, attribution: PUBLIC_ATTRIBUTION, nearby },
        ),
        contentType: "application/json",
        cacheControl: MUTABLE_CACHE,
      },
      {
        path: "v1/live.json",
        body: JSON.stringify({
          generatedAt: now,
          attribution: PUBLIC_ATTRIBUTION,
          // Absent, not null, with the runner group off: there is no fleet.
          ...(fleet === null ? {} : { fleet }),
          positions: livePositions(positions, traceListed, nearby),
          // Where this pass's units are. Its presence is also what tells a
          // reader the windows are no longer inline here.
          nearbyKey: PUBLIC_NEARBY_KEY,
          ...(opts.delayMs !== undefined && opts.delayMs > 0 ? { delayMs: opts.delayMs } : {}),
        }),
        contentType: "application/json",
        cacheControl: MUTABLE_CACHE,
      },
      ...versions.map(
        ([name, payload]): SnapshotArtifact => ({
          path: paths[name]!,
          body: envelope(payload),
          contentType: "application/json",
          cacheControl: IMMUTABLE_CACHE,
        }),
      ),
      // Empty when the caller took the per-run artifacts through a `RunStream`:
      // they are already gone, and holding them here is what the peak was.
      ...artifacts,
    ];

    return { gen, snap: paths, artifacts: out, withdrawn, media, ...(reused.length > 0 ? { reused: reused.sort() } : {}), ...(failedRuns.length > 0 ? { failedRuns } : {}) };
  };
}

/**
 * A run's listed windows, and its fan-out characters' (`<run-id>~<Character>`),
 * cut to the ones the bucket already holds: for a run whose new version this
 * pass did not land, so `live.json` names none of the windows it did not write.
 */
function cutToPublished(listed: Map<string, ReadonlySet<number>>, runId: string, published: PublishedTrace | undefined): void {
  for (const [id, t0s] of listed) {
    if (id !== runId && parseFanoutSessionId(id)?.runId !== runId) continue;
    listed.set(id, new Set([...t0s].filter((t0) => published?.traceSegment(id, t0) === true)));
  }
}

/**
 * The projected position feed as `live.json` carries it: each position's
 * `recent` trace windows cut to the ones its run's published track lists, and
 * its `nearby` flag kept only where `nearby.json` carries the run's window.
 *
 * The feed is read at the top of a pass and the tracks after it, and a window
 * only ever closes, so in practice the cut removes nothing; it is what makes
 * "`live.json` names only segments in the bucket" a property of the code rather
 * than of the timing — a run whose track was dropped mid-pass names none. The
 * copy is of an already-projected position, and the trace is rebuilt field by
 * field rather than spread.
 */
function livePositions(
  positions: PositionsResponse,
  listed: ReadonlyMap<string, ReadonlySet<number>>,
  nearby: Readonly<LiveNearby>,
): PositionsResponse {
  return {
    positions: positions.positions.map((p) => {
      const { nearby: flag, ...rest } = p;
      const cue = flag === true && Object.hasOwn(nearby, p.runId) ? { nearby: true as const } : {};
      if (p.trace === undefined) return { ...rest, ...cue };
      const known = listed.get(p.runId);
      /*
       * A fan-out character's open window is left out. The public map plays a
       * publish cadence and its edge cache behind `generatedAt` (about seven
       * minutes), further back than any open window reaches, so a tail is
       * never at its playhead; and a raid's ten in a fight are some 700 KB of
       * a file every reader polls.
       */
      const tail = parseFanoutSessionId(p.runId) === null ? p.trace.tail : null;
      return {
        ...rest,
        trace: { segMs: p.trace.segMs, recent: p.trace.recent.filter((t0) => known?.has(t0) === true), tail },
        ...cue,
      };
    }),
  };
}

/**
 * One pass, one handle: the `--once` shape, and what every existing caller of
 * the renderer wants. A publisher looping every minute should build the
 * renderer once instead — see `createRenderer` for why the handle is worth
 * keeping.
 */
export async function renderSnapshot(
  opts: RendererOptions & {
    /** Injectable clock for tests; stamps `generatedAt` only. Default `Date.now()`. */
    now?: number;
  },
): Promise<SnapshotResult> {
  return await createRenderer(opts)(opts.now);
}
