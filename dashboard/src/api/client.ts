/**
 * The typed client over the viewer's read-only API.
 *
 * Every shape here comes from `viewer/api-types.ts` and the group files beside
 * it (`api-types-runner.ts`, `api-types-evals.ts`), which the viewer
 * itself imports — the two sides share one declaration rather than each keeping
 * a copy that drifts. Nothing in this file writes: there is no method that
 * sends a body, because there is no route that takes one.
 *
 * Paths are root-relative, so the same code runs behind Vite's dev proxy and
 * same-origin off the Bun viewer. That is why there is no CORS anywhere.
 */

import type { ApiInfoResponse, AttemptResponse, CharacterResponse, ClipsResponse, HighlightResponse, LatestFrameResponse, EntriesResponse, EpisodeIdView, ResultsResponse, HarnessView, PositionsResponse, RunDetailResponse, NearbyWindow, ScratchpadResponse, TraceIndexResponse, TraceSegment, TrackResponse } from "@viewer/api-types";
import type { EpisodesResponse, CampaignsResponse, DungeonsResponse } from "@viewer/api-types-evals";
import type { ArenaResponse } from "@viewer/api-types-arena";
import type { ModuleDetailResponse, ModulesResponse } from "@viewer/api-types-modules";
import type { ToolsResponse, FleetResponse, ModelsResponse } from "@viewer/api-types-runner";
import type { FeedCadence } from "@wrathbench/inspector/views/traceplayer";
import { ENTRIES_WINDOW } from "@viewer/public-keys";
import { createSnapshotClient, type SnapshotSource } from "./snapshot-client";

export type {
  AgentPosition,
  ApiInfoResponse,
  ChapterView,
  ClipsResponse,
  VideoPartView,
  HighlightResponse,
  LatestFrameResponse,
  ComparabilityView,
  CostBreakdown,
  CostView,
  HarnessView,
  EntriesResponse,
  EventsServedEntry,
  EpisodeIdView,
  ResultsResponse,
  ResultRun,
  RunCondition,
  LevelMark,
  TrackPoint,
  TrackResponse,
  FeedEntry,
  PositionsResponse,
  RunDetailResponse,
  RunListRow,
  RunRow,
  RunsResponse,
  StatePoint,
  CharacterAttempt,
  CharacterResponse,
  CharacterStatePoint,
  CharacterCost,
  CharacterTotals,
  CharacterView,
  TokenTotals,
  TpsFacts,
} from "@viewer/api-types";
export type {
  ToolsResponse,
  ToolView,
  FleetResponse,
  ModelEpisodeView,
  ModelLastErrorView,
  ModelRowView,
  ModelRunView,
  ModelStatusView,
  ModelsResponse,
} from "@viewer/api-types-runner";
export type {
  EpisodeTierView,
  EpisodesResponse,
  ArmSummary,
  CampaignsResponse,
  DungeonsResponse,
  DungeonRowView,
  DungeonAttemptView,
  DungeonBoardView,
  DungeonBossView,
  CampaignView,
  Square,
} from "@viewer/api-types-evals";
import type { PublicRunsResponse } from "@viewer/public-projection";

/** Thrown for any non-2xx. Carries the status so a page can tell 404 from 500. */
export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/** Path of one entry's raw JSONL line — shared by the fetcher and page hrefs. */
export function rawPath(id: string, i: number): string {
  return `/api/run/${encodeURIComponent(id)}/raw/${i}`;
}

export interface ClientOptions {
  /** Injected in tests; defaults to the ambient one. */
  fetch?: typeof globalThis.fetch;
  /** Prefix for every path. Empty in the browser — the API is same-origin. */
  base?: string;
  /** Injected in tests. The memoisation window is measured on this clock. */
  now?: () => number;
  /** The memoisation window; `LIVE_TTL_MS` by default. */
  ttlMs?: number;
}

/**
 * How long a fetched body is served from memory on the live path.
 *
 * Below the shortest interval any page polls at (5s — the fleet strip and the
 * map's positions, `dashboard/src/lib/poll.ts` states them at their call
 * sites), so no feed's cadence is reduced by this: a tick that comes due always
 * finds its entry expired. Above a page flip, which is what it is for. Flipping
 * between the runs table, the ladder and the fleet page refetches the same
 * ~1MB listing on every mount, and the several feeds a page mounts at once all
 * start their first request in the same tick.
 *
 * Deliberately shorter than `SNAPSHOT_TTL_MS`: that window is matched to the
 * `max-age=30` a CDN is already applying, and there is no edge cache here — a
 * longer window would be staleness this path invents rather than staleness it
 * inherits.
 */
const LIVE_TTL_MS = 4_000;

/** The live API's positions, as the map's delay reads them (`liveCadence`). */
const LIVE_FEED_CADENCE: FeedCadence = { renderMs: 0, cacheMs: LIVE_TTL_MS };

/** One memoised in-flight or settled fetch. */
interface CacheEntry {
  at: number;
  value: Promise<unknown>;
}

/**
 * Drop every entry whose window has passed. Run on each memo lookup — the only
 * moment the map is touched — because expiry alone does not bound the cache:
 * a URL carries an episode, a harness and a run id, so a session's worth of
 * navigation mints keys that are never asked for again and an
 * overwrite-on-reuse map would keep every one of them. Exported for its test,
 * and shared with the snapshot client, whose generation-addressed URLs make
 * the same argument more sharply.
 */
export function sweepExpired(cache: Map<string, { at: number }>, now: number, ttlMs: number): void {
  for (const [url, entry] of cache) {
    if (now - entry.at >= ttlMs) cache.delete(url);
  }
}

/**
 * The one JSON GET both clients share (the snapshot client wraps it to record
 * each body's envelope). Exported so the bucket-backed client does not keep a
 * near-verbatim copy that drifts.
 */
export async function getJson<T>(url: string, f: typeof globalThis.fetch = globalThis.fetch): Promise<T> {
  const res = await f(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw await errorOf(url, res);
  return (await res.json()) as T;
}

/**
 * The same GET for the one route that answers in text: the scratchpad, which
 * the viewer serves as the file's own `text/plain`. Its errors are the API's
 * JSON `{ error }` like any other route's.
 */
export async function getText(url: string, f: typeof globalThis.fetch = globalThis.fetch): Promise<string> {
  const res = await f(url, { headers: { accept: "text/plain" } });
  if (!res.ok) throw await errorOf(url, res);
  return await res.text();
}

async function errorOf(url: string, res: Response): Promise<ApiError> {
  // The API answers errors as `{ error }`; a proxy or a bucket in the way may not.
  let detail = `${res.status}`;
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body.error === "string") detail = body.error;
  } catch {
    /* a non-JSON error body is still an error */
  }
  return new ApiError(res.status, `${url}: ${detail}`);
}

/**
 * A trace window's `t0`, as a path segment, or a rejection. The player only
 * asks for windows a feed listed (`@wrathbench/inspector/views/traceplayer`), so anything that is
 * not a whole epoch millisecond here is a bug upstream, and a URL built from
 * it would be a request for something that cannot exist.
 */
export function traceWindow(t0: number): string {
  if (!Number.isSafeInteger(t0) || t0 < 0) throw new ApiError(400, `not a trace window: ${String(t0)}`);
  return String(t0);
}

/** The shared `?episode=`/`?includeOverrides=`/`?harness=` query. */
function resultsQuery(
  episode: EpisodeIdView | "all" | undefined,
  includeOverrides: boolean,
  harness: HarnessView | "all" = "all",
): string {
  const q = new URLSearchParams();
  if (episode !== undefined) q.set("episode", episode);
  if (includeOverrides) q.set("includeOverrides", "1");
  // `all` is the server default (harness is a tag, not a partition).
  if (harness !== "all") q.set("harness", harness);
  const s = q.toString();
  return s === "" ? "" : `?${s}`;
}

export function createClient(opts: ClientOptions = {}) {
  const f = opts.fetch ?? globalThis.fetch;
  const clock = opts.now ?? ((): number => Date.now());
  const ttl = opts.ttlMs ?? LIVE_TTL_MS;
  const cache = new Map<string, CacheEntry>();

  /**
   * The memo, the same one `snapshot-client.ts` runs and for the same two
   * reasons. Promises rather than values, so the burst of feeds a page mounts
   * shares one request per URL; a rejection is forgotten immediately, because
   * the next poll is the retry and a remembered failure would make a blip last
   * the whole window.
   *
   * Every route here is a GET with no body and no side effect, so two callers
   * within the window genuinely want the same answer. `poll()`'s `refresh()`
   * rides on it too: the two call sites that use it either change the URL
   * (the ladder's episode) or sit on a 5s feed, so neither can be served
   * anything older than the page's own cadence already allows.
   */
  function get<T>(path: string, read: (url: string, f: typeof globalThis.fetch) => Promise<T> = getJson): Promise<T> {
    const url = `${opts.base ?? ""}${path}`;
    const at = clock();
    sweepExpired(cache, at, ttl);
    const hit = cache.get(url);
    if (hit !== undefined && at - hit.at < ttl) return hit.value as Promise<T>;
    const value = read(url, f);
    cache.set(url, { at, value });
    void value.catch(() => {
      if (cache.get(url)?.value === value) cache.delete(url);
    });
    return value;
  }

  return {
    info: (): Promise<ApiInfoResponse> => get<ApiInfoResponse>("/api/info"),
    /**
     * The run listing: every run on disk. A launch that produced no model
     * response is archived by the runner as it terminates, so there is nothing
     * to filter here.
     */
    runs: (): Promise<PublicRunsResponse> => get<PublicRunsResponse>("/api/runs"),
    positions: (): Promise<PositionsResponse> => get<PositionsResponse>("/api/positions"),
    fleet: (): Promise<FleetResponse> => get<FleetResponse>("/api/fleet"),
    /**
     * The roster's models with the scheduler's verdict on each.
     * The projection is the supervisor's own, so this page and `--status`
     * cannot disagree about why a model is not running.
     */
    models: (harness: HarnessView | "all" = "all"): Promise<ModelsResponse> =>
      get<ModelsResponse>(`/api/models${harness === "all" ? "" : `?harness=${harness}`}`),
    /** The episode tiers and how many runs sit against each. */
    episodes: (): Promise<EpisodesResponse> => get<EpisodesResponse>("/api/episodes"),
    campaigns: (): Promise<CampaignsResponse> => get<CampaignsResponse>("/api/campaigns"),
    /** The module ladder: private, so a public viewer and the snapshot client refuse it (`viewer/api-modules.ts`). */
    modules: (): Promise<ModulesResponse> => get<ModulesResponse>("/api/modules"),
    module: (ref: string): Promise<ModuleDetailResponse> => get<ModuleDetailResponse>(`/api/modules/${encodeURIComponent(ref)}`),
    /** The arena ladder: private, refused like the module ladder (`viewer/api-arena.ts`). */
    arena: (): Promise<ArenaResponse> => get<ArenaResponse>("/api/arena"),
    /** A raid or a mixed attempt as its seats, or null; private, so the snapshot client has none (`viewer/api-attempt.ts`). */
    attempt: (id: string): Promise<AttemptResponse | null> => get<AttemptResponse | null>(`/api/attempt/${encodeURIComponent(id)}`),
    /** The dungeon board: both Deadmines ids, a row per model condition. */
    dungeons: (): Promise<DungeonsResponse> => get<DungeonsResponse>("/api/dungeons"),
    /** The model-facing tool list, read off the runner at request time (the homepage inspector). */
    tools: (): Promise<ToolsResponse> => get<ToolsResponse>("/api/tools"),
    /**
     * Every run projected onto the results surface: level marks and comparability.
     *
     * `episode` defaults to `e90` server-side, and a tier filter means that
     * tier's *members* — stamped, un-overridden runs. `"all"` lifts the filter;
     * `includeOverrides` widens it to tier runs whose leash was overridden.
     */
    results: (
      episode?: EpisodeIdView | "all",
      includeOverrides = false,
      harness: HarnessView | "all" = "all",
    ): Promise<ResultsResponse> =>
      get<ResultsResponse>(`/api/results${resultsQuery(episode, includeOverrides, harness)}`),
    /**
     * The same projection the ladder reads; its order and the milestone rules stay client-side.
     * One tier's members only: the ladder offers neither `all` nor overridden
     * runs, because a row is a claim about one comparability group.
     */
    ladder: (episode: EpisodeIdView): Promise<ResultsResponse> =>
      get<ResultsResponse>(`/api/ladder${resultsQuery(episode, false)}`),
    /** One run's recorded track, for map replay. */
    track: (id: string): Promise<TrackResponse> =>
      get<TrackResponse>(`/api/run/${encodeURIComponent(id)}/track`),
    /**
     * One closed trace window. Only ever a `t0` a position's `recent` or a
     * track's `segs` listed — the player enforces that, not this.
     */
    traceSegment: async (id: string, t0: number): Promise<TraceSegment> =>
      await get<TraceSegment>(`/api/run/${encodeURIComponent(id)}/trace/${traceWindow(t0)}`),
    /**
     * A run's trace index: its closed windows and its open tail. What a replay
     * of a run still going reads its newest minutes from.
     */
    traceIndex: (id: string): Promise<TraceIndexResponse> =>
      get<TraceIndexResponse>(`/api/run/${encodeURIComponent(id)}/trace`),
    /**
     * The units around a live character over the last `spanMs`, one window
     * (`@wrathbench/inspector/codec/nearby`). Asked only for a position the feed flagged `nearby`,
     * on the map's own poll.
     */
    nearby: (id: string, spanMs: number): Promise<NearbyWindow> =>
      get<NearbyWindow>(`/api/run/${encodeURIComponent(id)}/nearby?span=${Math.max(0, Math.round(spanMs))}`),
    /**
     * How `positions()` is made, for the live map's delay: rendered on request,
     * so a reading is as fresh as the poll that fetched it, behind a memo
     * shorter than any poll.
     */
    feedCadence: LIVE_FEED_CADENCE,
    run: (id: string): Promise<RunDetailResponse> =>
      get<RunDetailResponse>(`/api/run/${encodeURIComponent(id)}`),
    /**
     * One character, whole: the aggregate across every attempt plus the state
     * series over all of them. `id` is any run in the chain — the
     * server resolves it and answers with the canonical `characterId`.
     */
    character: (id: string): Promise<CharacterResponse> =>
      get<CharacterResponse>(`/api/character/${encodeURIComponent(id)}`),
    entries: (id: string, from?: number, limit = ENTRIES_WINDOW): Promise<EntriesResponse> => {
      const q = new URLSearchParams({ limit: String(limit) });
      if (from !== undefined) q.set("from", String(from));
      return get<EntriesResponse>(`/api/run/${encodeURIComponent(id)}/entries?${q.toString()}`);
    },
    /**
     * The feed window that holds the moment `at` (run time, epoch ms): the
     * timeline's jump to a time the page has not loaded. The viewer finds the
     * window (`entriesWindowAt`); a snapshot has one window per run and
     * answers with it whatever the time.
     */
    entriesAt: (id: string, at: number, limit = ENTRIES_WINDOW): Promise<EntriesResponse> =>
      get<EntriesResponse>(`/api/run/${encodeURIComponent(id)}/entries?${new URLSearchParams({ limit: String(limit), at: String(Math.round(at)) }).toString()}`),
    /**
     * The run's scratchpad, the model's own notes as it last wrote them. A run
     * that never wrote one is a 404.
     */
    scratchpad: async (id: string): Promise<ScratchpadResponse> => ({
      text: await get(`/api/run/${encodeURIComponent(id)}/scratchpad`, getText),
    }),
    /**
     * The run's camera video, or null for a run with none (the private viewer
     * answers `null`; the public build's missing artifact is a 404). Each
     * part's `video` and `poster` are refs for `mediaUrl`.
     */
    clips: (id: string): Promise<ClipsResponse | null> => get<ClipsResponse | null>(`/api/run/${encodeURIComponent(id)}/clips`),
    /** The home page's excerpt of a recent run's video, or none. */
    highlight: (): Promise<HighlightResponse> => get<HighlightResponse>("/api/highlight"),
    /** A part's video or poster ref as a URL: the viewer's own route, same-origin. */
    mediaUrl: (ref: string): string => `${opts.base ?? ""}${ref}`,
    /**
     * The run's newest camera frame, `{seq, t}`, or null when it has none: the
     * private viewer's live still. Not memoised, since every poll wants the
     * frame taken since the last.
     */
    cameraLatest: async (id: string): Promise<LatestFrameResponse | null> => {
      try {
        return await getJson<LatestFrameResponse | null>(`${opts.base ?? ""}/api/run/${encodeURIComponent(id)}/camera/latest`, f);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return null;
        throw e;
      }
    },
    /** The newest frame's picture; `seq` only tells the browser it is a new one. */
    cameraFrameUrl: (id: string, seq: number): string =>
      `${opts.base ?? ""}/api/run/${encodeURIComponent(id)}/camera/latest.jpg?seq=${seq}`,
    /** The raw JSONL line for one entry, secrets already stripped server-side. */
    raw: async (id: string, i: number): Promise<string> => {
      // Not memoised: one raw line is fetched when a reader opens it, never polled.
      const res = await f(`${opts.base ?? ""}${rawPath(id, i)}`);
      if (!res.ok) throw new ApiError(res.status, `raw ${i}: ${res.status}`);
      return await res.text();
    },
    /**
     * The SSE URL for a run's live tail. Opening it is the caller's business.
     * `from` is the index of the first entry the caller does not hold yet, so
     * the stream sends anything written since the caller's `/entries` read
     * before it goes live; absent, the stream starts at the tail's end. A
     * reconnect needs nothing from here: the browser resends the last frame's
     * id as `Last-Event-ID`, which the server prefers.
     */
    streamUrl: (id: string, from?: number): string =>
      `${opts.base ?? ""}/api/run/${encodeURIComponent(id)}/stream${from === undefined ? "" : `?from=${from}`}`,
  };
}

export type Client = ReturnType<typeof createClient>;

/**
 * The bucket the public build reads, or "" for the private one.
 *
 * A build-time Vite env rather than a runtime probe: one flag produces the
 * public bundle, and the private build keeps its same-origin, CORS-free
 * posture with the snapshot path dead-code-eliminated behind a constant.
 */
const snapshotBase = ((): string => {
  const configured: unknown = import.meta.env.VITE_WRATHBENCH_SNAPSHOT_BASE;
  return typeof configured === "string" ? configured.trim() : "";
})();

/**
 * True in the public build. The guards that read it are the ones a bucket
 * cannot answer: the SSE tail, and the same-origin `/tiles` path, which only a
 * viewer serves (`lib/tiles.ts` names the public host instead).
 */
export const SNAPSHOT_MODE: boolean = snapshotBase !== "";

const snapshot = SNAPSHOT_MODE ? createSnapshotClient(snapshotBase) : null;

/**
 * How fresh the published data is, for the shell's banner. Null in the
 * private build, where the API is the live one and there is nothing to age.
 */
export const snapshotSource: SnapshotSource | null = snapshot?.snapshot ?? null;

/** The one the pages use. */
export const api: Client = snapshot ?? createClient();
