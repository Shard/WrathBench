/**
 * The same `Client` the pages consume, served out of a bucket of published
 * JSON instead of a viewer's live API (docs/PUBLIC-DASHBOARD.md).
 *
 * The public site is push-based: the lab renders the viewer's own projections
 * on a timer and PUTs them to R2, and no public request ever reaches the lab.
 * So everything here is a GET of a static object, and the only cleverness is
 * where the live API had a query string:
 *
 * - **A manifest, resolved once.** `manifest.json` names a bucket key per
 *   aggregate; each is addressed by its own content and is immutable, so a
 *   pass rewrites only the aggregates that moved. Upload order is per-run →
 *   aggregates → manifest last, so an old manifest points at a complete old
 *   set and a reader can never observe a torn generation.
 * - **Filters move to the client.** `/api/results?episode=…&harness=…` is one
 *   published artifact — the `episode=all&includeOverrides=1` projection —
 *   filtered here by `projectResults`, which reproduces the server's rules
 *   including the bookkeeping counts a page shows.
 * - **A ~30s memo on the mutable objects, and a keyed cache for the rest.**
 *   Every page states its own poll interval (`lib/poll.ts`); ticks between
 *   snapshot refreshes resolve from memory rather than becoming a request per
 *   tick. The manifest, `live.json` and `nearby.json` are re-read once the
 *   window passes; a content-addressed object is held until a newer version
 *   of it, or the bound, displaces it, so a tick that finds the manifest
 *   unchanged costs one small request and no re-parse.
 *
 * - **One entries window per run.** The publisher renders the feed's tail
 *   (the last `ENTRIES_WINDOW` entries, `@viewer/public-keys`, projected and
 *   prose-redacted — docs/DATA-AND-LEGAL.md, "Trajectory logs") as one artifact; `from`/`limit` are accepted and
 *   ignored, so "load earlier" has nothing to walk into and the page hides it.
 *
 * What a bucket cannot serve is withheld rather than faked: raw bodies answer
 * 403 the way `WRATHBENCH_VIEWER_PUBLIC=1` does, an entries window a snapshot
 * predating 2026-08-30 never published answers 404, and there is no stream URL.
 */

import { PUBLIC_ATTRIBUTION } from "../lib/attribution";
import type { ApiInfoResponse, AttemptResponse, ClipsResponse, HighlightResponse, CharacterResponse, CharacterStatePoint, EntriesResponse, EpisodeIdView, HarnessView, PositionsResponse, ResultsResponse, RunDetailResponse, ScratchpadResponse, SnapshotEnvelope, TraceIndexResponse, TraceSegment, LiveNearby, NearbyWindow, TrackResponse } from "@viewer/api-types";
import type { CampaignsResponse, DungeonsResponse, EpisodesResponse } from "@viewer/api-types-evals";
import type { ArenaResponse } from "@viewer/api-types-arena";
import type { ModuleDetailResponse, ModulesResponse } from "@viewer/api-types-modules";
import type { ToolsResponse, FleetResponse, ModelsResponse } from "@viewer/api-types-runner";
import type { PublicFleetResponse, PublicRunsResponse } from "@viewer/public-projection";
import { characterViewOf } from "@viewer/character";
/*
 * The trace and nearby codecs are imported where they are used, not here: only
 * the map reaches those three methods, and held statically they rode in the
 * chunk every page preloads. Destructured at each site, so the bundler still
 * drops the exports nothing names.
 */
import { ApiError, getJson, sweepExpired, traceWindow, type Client } from "./client";
import { fmtAge } from "../lib/format";

/**
 * How long a fetched mutable object (`manifest.json`, `live.json`,
 * `nearby.json`) is served from memory.
 *
 * Matched to the 30 s the edge holds the mutable objects for: a shorter window
 * would spend requests on an edge that would answer from cache anyway, and a
 * longer one would add staleness the CDN is not adding. Every other object is
 * addressed by its content or its closed window and never changes under its
 * key, so it is held by key instead (`SNAPSHOT_KEYED_MAX`), not on a clock.
 */
export const SNAPSHOT_TTL_MS = 30_000;

/**
 * How many keyed objects the client holds at once, least recently used out
 * first. A newer version of an object already held — the next `runs.json`, a
 * live run's next `detail.json` — takes the older one's place (`keyedSlot`),
 * so a tab left open all day holds each aggregate once rather than once per
 * publish; the bound is for what a reader opens, chiefly trace windows on a
 * long replay and the tracks of a character with many attempts.
 */
export const SNAPSHOT_KEYED_MAX = 256;

/**
 * Tracks in flight at once when a character page is assembled. One at a time
 * a 45-attempt character took about 4.8 s against about 0.2 s overlapped; six
 * keeps one reader's burst small beside the zone's rate limit on `/v1/run/`
 * (60 requests per 10 s per IP, `infra/cloudflare/README.md`).
 */
const CHARACTER_TRACK_CONCURRENCY = 6;

/**
 * Past this age the banner turns warning-coloured.
 *
 * Three clocks exist — the supervisor's heartbeat (30–60s), the publisher's
 * push (the publish cadence, 5 minutes) and the edge TTL
 * (≤60s) — and this one is about the publisher only. Two cadences, not one:
 * a snapshot is on average half a cadence old the moment it is fetched and a
 * whole cadence old just before the next push lands, so a threshold equal to
 * the cadence read a healthy publisher as stale for part of every cycle. Past
 * two with nothing new, a push has actually been missed.
 */
export const SNAPSHOT_STALE_MS = 600_000;

/**
 * How often a new `live.json` lands: the publisher sleeps its interval
 * (`WRATHBENCH_PUBLISH_INTERVAL_MS`, five minutes) between passes and a pass
 * takes one to two, so about seven. The live map's delay starts from this and
 * then learns the real period from the horizons it sees (`createLiveClock`),
 * so a change of cadence costs a few passes of holding, not a broken map.
 */
const SNAPSHOT_RENDER_MS = 420_000;

/** The edge's TTL on the mutable objects, which the client memo sits behind. */
const SNAPSHOT_EDGE_TTL_MS = 30_000;

/** The server's own `?episode=` default, reproduced client-side. */
const DEFAULT_EPISODE: EpisodeIdView = "e90";

/** What the withheld routes say, in the shape the viewer's public mode says it. */
const WITHHELD = "withheld in snapshot mode";

export interface SnapshotClientOptions {
  /** Injected in tests; defaults to the ambient one. */
  fetch?: typeof globalThis.fetch;
  /** Injected in tests. The memoisation window is measured on this clock. */
  now?: () => number;
  /** The mutable objects' memoisation window; `SNAPSHOT_TTL_MS` by default. */
  ttlMs?: number;
  /** How many keyed objects are held; `SNAPSHOT_KEYED_MAX` by default. */
  keyedMax?: number;
}

/**
 * `v1/manifest.json`: where each immutable aggregate is.
 *
 * `artifacts` maps an aggregate name to its bucket key, the way a run row's
 * `snapshot` pointers already do — so the reader follows keys and never
 * reconstructs one, and the publisher can move the layout without a reader
 * change. `gen` is the manifest's own identity; nothing is addressed by it.
 *
 * `artifacts` is optional for the manifests written before 2026-09-04, where
 * one `gen` prefixed every aggregate. A reader that meets one falls back to
 * that layout, which is what lets the dashboard deploy ahead of the publisher.
 */
interface Manifest {
  gen: string;
  artifacts?: Record<string, string>;
  generatedAt: number;
}

/**
 * `v1/live.json`: the fast lane, deliberately outside the generation chain.
 * For the fleet pips and the map, freshness beats consistency. The fleet half
 * is the *published* shape — the projection strips the jobs' process facts —
 * so it is typed as what the publisher writes, not as the live API's response.
 */
interface LiveArtifact {
  generatedAt: number;
  attribution?: string;
  fleet: PublicFleetResponse;
  positions: PositionsResponse;
  /**
   * Where the units around the live runs are this pass: the bucket key of
   * `nearby.json` (`PUBLIC_NEARBY_KEY`), present whenever the publisher wrote
   * it. Absent from a `live.json` written before the split (operator,
   * 2026-10-24), which carries the windows inline instead (`nearby`).
   */
  nearbyKey?: string;
  /**
   * The windows inline, as a publisher before the split wrote them; read only
   * when there is no `nearbyKey`, so a site deployed ahead of its publisher
   * still draws units.
   */
  nearby?: LiveNearby;
}

/** `v1/nearby.json`: the units around each live run, apart from `live.json` because only the zoomed-in map draws them. */
interface NearbyArtifact {
  generatedAt?: number;
  attribution?: string;
  nearby: LiveNearby;
}

/** How fresh the data is, and whose reconstruction it came off. */
export interface SnapshotState {
  /** The freshest `generatedAt` any artifact has carried; null before the first. */
  generatedAt: number | null;
  /**
   * How far the publisher holds the public view back on purpose (`live.json`'s
   * `delayMs`, present only when there is one): data that old is on time, not
   * stale. Absent is none.
   */
  delayMs?: number;
  /** The attribution statement: the build's own from the start, and whatever the artifacts carry after. */
  attribution: string;
}

/** The shell's window onto the above: a value now, and a callback on change. */
export interface SnapshotSource {
  state: () => SnapshotState;
  /** Returns the unsubscribe. */
  subscribe: (fn: (state: SnapshotState) => void) => () => void;
}

export interface SnapshotClient extends Client {
  readonly snapshot: SnapshotSource;
}

export interface SnapshotBanner {
  text: string;
  tone: "dim" | "warn";
}

/**
 * The shell's "data as of" line. Before the first artifact has answered the
 * age is unknown, and the line still says this is a snapshot — the fact is a
 * property of the build, not of a fetch that may have failed.
 *
 * This is the one place a server timestamp is aged against the *browser*
 * clock, and it has to be: the question is how long ago the publisher pushed,
 * and every clock inside the artifact was read at the moment it was rendered.
 * A viewer whose clock is wrong reads the age wrong, which is a far smaller
 * lie than the fleet verdict this rule exists to keep off the browser clock
 * (see `supervisorAlive`).
 */
export function snapshotBanner(state: SnapshotState, now: number): SnapshotBanner {
  const at = state.generatedAt;
  if (at === null) return { text: "public snapshot · data age unknown", tone: "dim" };
  const age = Math.max(0, now - at);
  return {
    text: `public snapshot · data as of ${fmtAge(age)}`,
    tone: age >= SNAPSHOT_STALE_MS + (state.delayMs ?? 0) ? "warn" : "dim",
  };
}

/**
 * `/api/results`' filter, reproduced over the published projection.
 *
 * The artifact is the `episode=all&includeOverrides=1` projection at
 * `harness=all`, so its rows ARE the server's `everything` and the three
 * filters compose here exactly as they do in `viewer/api-results.ts`:
 * the harness narrows first (it is a tag on the row, not a partition), then
 * the tier — filtering to a tier means filtering to its *members*, stamped
 * with the id and not overridden, which `includeOverrides` widens.
 *
 * The two counts travel with the rows for the reason the wire type says they
 * do: a chart that silently drops rows is a lie of omission. `filteredOut` is
 * measured against every row the artifact holds (both filters together, as the
 * server measures it), and `overridesExcluded` against the harness-filtered
 * set, which is the set the tier filter actually ran over.
 */
export function projectResults(
  source: ResultsResponse,
  episode: EpisodeIdView | "all",
  includeOverrides: boolean,
  harness: HarnessView | "all",
): ResultsResponse {
  const everything = source.runs;
  const all = harness === "all" ? everything : everything.filter((r) => r.harness === harness);
  const runs =
    episode === "all"
      ? all
      : all.filter(
          (r) =>
            r.episode === episode &&
            r.episodeSource === "stamped" &&
            (includeOverrides || !r.episodeOverride),
        );
  return {
    runs,
    episode,
    harness,
    includeOverrides,
    filteredOut: everything.length - runs.length,
    overridesExcluded:
      episode === "all" || includeOverrides
        ? 0
        : all.filter((r) => r.episode === episode && r.episodeSource === "stamped" && r.episodeOverride)
            .length,
    /*
     * The generation's own clock, not the browser's: `now` is what the runs in
     * this body were read against, and re-stamping it here would claim a
     * freshness the snapshot does not have.
     */
    now: source.now,
  };
}

/** One memoised in-flight or settled fetch. */
interface CacheEntry {
  at: number;
  value: Promise<unknown>;
}

/**
 * The slot a keyed object occupies in the cache, from its bucket key: one per
 * aggregate name and one per run and file, whatever the version, so a newer
 * version replaces the one before it rather than sitting beside it. A trace
 * window is its own slot (its window is its identity), and so is anything the
 * layout does not name.
 */
function keyedSlot(key: string): string {
  const snap = /^v1\/snap\/[^/]+\/([^/]+)$/.exec(key);
  if (snap !== null) return `snap:${snap[1]}`;
  const run = /^v1\/run\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(key);
  if (run !== null && run[2] !== "trace") return `run:${run[1]}/${run[3]}`;
  return key;
}

/**
 * `fn` over `items` with at most `limit` in flight, results in the items'
 * order whatever order they settle in. The character page's track walk, so a
 * curve is stitched in attempt order however the network answers.
 */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]!, i);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

export function createSnapshotClient(base: string, opts: SnapshotClientOptions = {}): SnapshotClient {
  const f = opts.fetch ?? globalThis.fetch;
  const clock = opts.now ?? ((): number => Date.now());
  const ttl = opts.ttlMs ?? SNAPSHOT_TTL_MS;
  const keyedMax = Math.max(1, opts.keyedMax ?? SNAPSHOT_KEYED_MAX);
  const root = base.replace(/\/+$/, "");
  const cache = new Map<string, CacheEntry>();

  let generatedAt: number | null = null;
  let delayMs = 0;
  // The build's own copy until an artifact says otherwise: the footer is
  // required of the page, not of a successful fetch.
  let attribution: string = PUBLIC_ATTRIBUTION;
  const watchers = new Set<(state: SnapshotState) => void>();
  const state = (): SnapshotState => ({ generatedAt, attribution, ...(delayMs > 0 ? { delayMs } : {}) });

  /**
   * Record what an artifact says about itself. The freshest stamp wins across
   * artifacts, because the fast lane and the aggregates are pushed on
   * different cadences and the shell reports the newest thing it holds.
   */
  function saw(body: unknown): void {
    if (typeof body !== "object" || body === null) return;
    const env = body as { generatedAt?: unknown; attribution?: unknown; delayMs?: unknown };
    let changed = false;
    // Only `live.json` carries it, and only with a delay; it never goes back to none mid-session.
    if (typeof env.delayMs === "number" && env.delayMs > 0 && env.delayMs !== delayMs) {
      delayMs = env.delayMs;
      changed = true;
    }
    if (typeof env.generatedAt === "number" && (generatedAt === null || env.generatedAt > generatedAt)) {
      generatedAt = env.generatedAt;
      changed = true;
    }
    if (typeof env.attribution === "string" && env.attribution !== "" && env.attribution !== attribution) {
      attribution = env.attribution;
      changed = true;
    }
    if (!changed) return;
    const next = state();
    for (const w of watchers) w(next);
  }

  async function fetchJson<T>(url: string): Promise<T> {
    const body = await getJson<T>(url, f);
    saw(body);
    return body;
  }

  /**
   * The memo for the mutable objects. Promises rather than values, so the
   * burst of pollers that starts on a page load shares one request; a
   * rejection is forgotten immediately, because the next poll is the retry and
   * a remembered failure would make a blip last the whole window. Expired
   * entries are swept on the way past, though with only the mutable objects
   * here there are never more than three.
   */
  function memo<T>(url: string): Promise<T> {
    const at = clock();
    sweepExpired(cache, at, ttl);
    const hit = cache.get(url);
    if (hit !== undefined && at - hit.at < ttl) return hit.value as Promise<T>;
    const value = fetchJson<T>(url);
    cache.set(url, { at, value });
    void value.catch(() => {
      if (cache.get(url)?.value === value) cache.delete(url);
    });
    return value;
  }

  /** Keyed objects by slot (`keyedSlot`), in least-recently-used order: a Map iterates in insertion order. */
  const keyed = new Map<string, { url: string; value: Promise<unknown> }>();

  /**
   * An object that never changes under its key: held until a newer version
   * takes its slot or the bound pushes it out, with no clock. A rejection is
   * forgotten at once, as in `memo`.
   */
  function held<T>(key: string): Promise<T> {
    const url = artifactUrl(key);
    const slot = keyedSlot(key);
    const hit = keyed.get(slot);
    keyed.delete(slot);
    if (hit !== undefined && hit.url === url) {
      keyed.set(slot, hit);
      return hit.value as Promise<T>;
    }
    const value = fetchJson<T>(url);
    keyed.set(slot, { url, value });
    while (keyed.size > keyedMax) keyed.delete(keyed.keys().next().value!);
    void value.catch(() => {
      if (keyed.get(slot)?.value === value) keyed.delete(slot);
    });
    return value;
  }

  const manifest = (): Promise<Manifest> => memo<Manifest>(`${root}/v1/manifest.json`);
  const live = (): Promise<LiveArtifact> => memo<LiveArtifact>(`${root}/v1/live.json`);

  /**
   * The windows of the units around the live runs, wherever this pass's
   * `live.json` says they are: in `nearby.json` when it names the key, inline
   * from a publisher before the split when it does not. The object is only
   * ever asked for once a `live.json` has named it, never guessed, so a site
   * deployed ahead of its publisher does not request a key that is not there
   * yet (an edge would hold that 404).
   */
  async function nearbyWindows(): Promise<{ windows: LiveNearby; generatedAt: number }> {
    const l = await live();
    if (typeof l.nearbyKey !== "string" || l.nearbyKey === "") return { windows: l.nearby ?? {}, generatedAt: l.generatedAt };
    const body = await memo<NearbyArtifact>(artifactUrl(l.nearbyKey));
    return { windows: body.nearby ?? {}, generatedAt: body.generatedAt ?? l.generatedAt };
  }

  /** One content-addressed aggregate, at the key the manifest names for it. */
  async function snap<T>(name: string): Promise<T> {
    const m = await manifest();
    const pointed = m.artifacts?.[name];
    if (m.artifacts !== undefined && (pointed === undefined || pointed === "")) {
      // A manifest of the current shape is the whole index: a name it does not
      // carry has no object, and guessing a key would turn that into a
      // confusing 404 from the bucket instead of a clear one from here.
      throw new ApiError(404, `no published ${name} in this snapshot`);
    }
    // Pre-2026-09-04 manifests name no keys; every aggregate sat under the one
    // generation prefix.
    return await held<T>(pointed !== undefined ? pointed : `v1/snap/${encodeURIComponent(m.gen)}/${name}`);
  }

  /*
   * A pointer out of `runs.json` is always a bucket key relative to the root —
   * the publisher rejects leading slashes — so the join is a plain join.
   */
  const artifactUrl = (path: string): string => `${root}/${path}`;

  /**
   * A run's per-run artifact, found through the listing.
   *
   * Per-run bodies are addressed by a content version rather than the
   * generation — they change when the run changes, not when the set does — so
   * the listing is the index, and a run it does not name is a 404 in the same
   * words the viewer uses.
   */
  async function pointer(id: string, which: "detail" | "track" | "entries" | "scratchpad" | "clips"): Promise<string> {
    const artifact = await snap<PublicRunsResponse>("runs.json");
    const row = artifact.runs.find((r) => r.runId === id);
    if (row === undefined) throw new ApiError(404, `no such run: ${id}`);
    const path = row.snapshot?.[which];
    if (path === undefined || path === "") {
      throw new ApiError(404, `no published ${which} for run: ${id}`);
    }
    return path;
  }

  /** Carry the envelope onto a body split out of a larger artifact. */
  function withEnvelope<T>(body: T, env: SnapshotEnvelope): T {
    const extra: Record<string, unknown> = {};
    if (env.generatedAt !== undefined) extra["generatedAt"] = env.generatedAt;
    if (env.attribution !== undefined) extra["attribution"] = env.attribution;
    if (Object.keys(extra).length === 0) return body;
    return { ...body, ...extra } as T;
  }

  const client: Client = {
    info: (): Promise<ApiInfoResponse> => snap<ApiInfoResponse>("info.json"),
    runs: (): Promise<PublicRunsResponse> => snap<PublicRunsResponse>("runs.json"),
    /*
     * Both halves of the fast lane ride in one object, so the map's pips and
     * the fleet table cannot show two different moments.
     */
    positions: async (): Promise<PositionsResponse> => {
      const l = await live();
      return withEnvelope(l.positions, l);
    },
    fleet: async (): Promise<FleetResponse> => {
      const l = await live();
      /*
       * The one deliberate widening in this file. `Client.fleet()` promises the
       * live shape, but the published fleet's job rows omit the process facts
       * (pid, spawn time, exit code, source — `PublicFleetJobView`). No page
       * reads those fields, so the pages render the projection unchanged; the
       * cast records that the gap is known here rather than hiding it behind a
       * response typed as something the bucket never serves.
       */
      return withEnvelope(l.fleet as FleetResponse, l);
    },
    /*
     * The harness filter is a row predicate the projection already carries, so
     * it reproduces exactly; the roster, policy and ladder halves of the body
     * are harness-independent and pass through untouched.
     */
    models: async (harness: HarnessView | "all" = "all"): Promise<ModelsResponse> => {
      const body = await snap<ModelsResponse>("models.json");
      if (harness === "all") return body;
      return { ...body, models: body.models.filter((m) => m.harness === harness), harness };
    },
    episodes: (): Promise<EpisodesResponse> => snap<EpisodesResponse>("episodes.json"),
    campaigns: (): Promise<CampaignsResponse> => snap<CampaignsResponse>("campaigns.json"),
    /*
     * The module ladder is private (`viewer/api-modules.ts`): nothing of it
     * is published, and nothing here asks the bucket for it.
     */
    modules: async (): Promise<ModulesResponse> => {
      throw new ApiError(403, `modules: ${WITHHELD}`);
    },
    module: async (_ref: string): Promise<ModuleDetailResponse> => {
      throw new ApiError(403, `modules: ${WITHHELD}`);
    },
    /* Private too (`viewer/api-arena.ts`). */
    arena: async (): Promise<ArenaResponse> => {
      throw new ApiError(403, `arena: ${WITHHELD}`);
    },
    /* Private too (`viewer/api-attempt.ts`), and asked for any id that is no published party's, so it answers rather than throws. */
    attempt: async (_id: string): Promise<AttemptResponse | null> => null,
    dungeons: (): Promise<DungeonsResponse> => snap<DungeonsResponse>("dungeons.json"),
    tools: (): Promise<ToolsResponse> => snap<ToolsResponse>("tools.json"),
    results: async (
      episode?: EpisodeIdView | "all",
      includeOverrides = false,
      harness: HarnessView | "all" = "all",
    ): Promise<ResultsResponse> => {
      const source = await snap<ResultsResponse>("results.json");
      // `undefined` is the caller declining to choose, which the server answers
      // with e90 — the one default, kept in one place by reproducing it here.
      return withEnvelope(projectResults(source, episode ?? DEFAULT_EPISODE, includeOverrides, harness), source);
    },
    /*
     * The ladder is published per tier rather than filtered here: it offers
     * neither `all` nor overridden runs, so one file per tier is the whole
     * surface and there is nothing left to narrow.
     */
    ladder: (episode: EpisodeIdView): Promise<ResultsResponse> =>
      snap<ResultsResponse>(`ladder-${encodeURIComponent(episode)}.json`),
    /*
     * A published fan-out run's character (`<run-id>~<Character>`) has no row
     * of its own: its track sits beside its run's (`fanoutTrackKey`), so it is
     * found from the run's row. Only an id the run's track lists is asked for.
     */
    track: async (id: string): Promise<TrackResponse> => {
      const { fanoutTrackKey, publicFanoutId } = await import("@viewer/public-keys");
      const named = publicFanoutId(id);
      if (named === null) return await held<TrackResponse>(await pointer(id, "track"));
      return await held<TrackResponse>(fanoutTrackKey(await pointer(named.runId, "track"), named.character));
    },
    /*
     * A closed trace window is immutable and keyed by its window rather than
     * by a content version, so its key is built, not looked up — which is
     * safe only because the player asks for a `t0` solely once `live.json`'s
     * `recent` or a published track's `segs` has listed it. An unlisted key is
     * a 404 the edge then caches for a day.
     */
    traceSegment: async (id: string, t0: number): Promise<TraceSegment> => {
      const { traceSegmentKey } = await import("@viewer/public-keys");
      return await held<TraceSegment>(traceSegmentKey(id, Number(traceWindow(t0))));
    },
    /*
     * There is no published index: a live run's is its position in the fast
     * lane, whose `recent` windows are in the bucket and whose tail rides
     * inline. A run not in it is not live, and its track's `segs` are the
     * whole of its trace — an index with no windows and no tail adds nothing.
     */
    traceIndex: async (id: string): Promise<TraceIndexResponse> => {
      const { SEG_MS, packSegs } = await import("@wrathbench/inspector/codec/trace");
      const l = await live();
      const trace = l.positions.positions.find((p) => p.runId === id)?.trace;
      return {
        segMs: trace?.segMs ?? SEG_MS,
        segs: packSegs(trace?.recent ?? [], trace?.segMs ?? SEG_MS),
        tail: trace?.tail ?? null,
        now: l.generatedAt,
      };
    },
    /*
     * The units around a live run, in an object of their own beside the fast
     * lane (`nearbyWindows`): one window per pass, already projected, reaching
     * back as far as the public map plays (`PUBLIC_NEARBY_SPAN_MS`), whatever
     * span was asked for. Only the zoomed-in map asks, so only it pays for
     * them. A run the object carries no window for (not live, or no units
     * recorded) answers an empty one, which the map draws as no units.
     */
    nearby: async (id: string): Promise<NearbyWindow> => {
      const { emptyNearbyWindow } = await import("@wrathbench/inspector/codec/nearby");
      const { windows, generatedAt: at } = await nearbyWindows();
      return windows[id] ?? emptyNearbyWindow(id, at);
    },
    feedCadence: { renderMs: SNAPSHOT_RENDER_MS, cacheMs: ttl + SNAPSHOT_EDGE_TTL_MS },
    /*
     * A character is assembled here rather than published as an artifact of its
     * own, because every part of it is already in the bucket: the chain and its
     * totals come off the runs the results aggregate carries, through the same
     * `characterViewOf` the viewer serves `/api/character/<id>` from, and the
     * state series is each attempt's published track. One derivation, two
     * transports — which is the rule this whole file is written to.
     *
     * The walk runs against the UNFILTERED results, never a tier or series
     * view: a character is durable across tiers, one begun before characters
     * stopped carrying across series may span two, and resolving it against a
     * filtered set would silently shorten the history rather than say it is
     * short. The ladder's freeplay tab cuts by series; this page does not.
     */
    character: async (id: string): Promise<CharacterResponse> => {
      const source = await snap<ResultsResponse>("results.json");
      const view = characterViewOf(id, source.runs);
      if (view === null) throw new ApiError(404, `no such character: ${id}`);
      // An attempt the snapshot published no track for contributes nothing
      // and does not fail the page: a character is legible with a session
      // missing from the curve, and the attempt list still names it. The
      // tracks are fetched a few at a time and stitched in attempt order.
      const tracks = await mapLimit(view.runs, CHARACTER_TRACK_CONCURRENCY, (attempt) =>
        client.track(attempt.runId).catch(() => null),
      );
      const states: CharacterStatePoint[] = [];
      for (const [i, attempt] of view.runs.entries()) {
        const t = tracks[i];
        if (t === null || t === undefined) continue;
        for (const pt of t.points) {
          states.push({
            ts: pt.ts,
            level: pt.level,
            xp: pt.xp,
            map: pt.map,
            x: pt.x,
            y: pt.y,
            // A track point carries no z, no event count and no sequence: it is
            // the replay's shape, not the sampler's. Null is "not published
            // here", which is what every reader of a state sample already
            // expects it to mean.
            z: null,
            eventCount: null,
            lastSeq: null,
            turn: pt.turn,
            health: pt.health ?? null,
            maxHealth: pt.maxHealth ?? null,
            power: pt.power ?? null,
            maxPower: pt.maxPower ?? null,
            powerType: pt.powerType ?? null,
            nextLevelXp: pt.nextLevelXp ?? null,
            runId: attempt.runId,
            attempt: i + 1,
          });
        }
      }
      return withEnvelope({ character: view, states }, source);
    },
    run: async (id: string): Promise<RunDetailResponse> =>
      await held<RunDetailResponse>(await pointer(id, "detail")),
    /*
     * The published tail window, whatever `from`/`limit` asked for: the
     * publisher renders exactly one window per run (see the module comment),
     * so the page's first load is the whole surface and its "load earlier"
     * never shows. A run whose row names no window (an older snapshot) is a
     * 404 from `pointer`, which the page shows as the feed being unpublished.
     */
    entries: async (id: string): Promise<EntriesResponse> =>
      await held<EntriesResponse>(await pointer(id, "entries")),
    /** The same one window, whatever the time: the page clamps a jump to what it holds. */
    entriesAt: async (id: string): Promise<EntriesResponse> =>
      await held<EntriesResponse>(await pointer(id, "entries")),
    /*
     * The scratchpad the listing names for the run's current version, and only
     * that one. A row with no pointer — a run that never wrote a pad, or a
     * snapshot from before pads were published — is a 404 from `pointer`
     * before anything is requested: a guessed key would be a 404 the edge then
     * caches for a day.
     */
    scratchpad: async (id: string): Promise<ScratchpadResponse> =>
      await held<ScratchpadResponse>(await pointer(id, "scratchpad")),
    /*
     * The video the listing names for the run's current version; a run with
     * none has no pointer and is a 404 before anything is requested.
     */
    clips: async (id: string): Promise<ClipsResponse | null> => await held<ClipsResponse>(await pointer(id, "clips")),
    /*
     * Published only when some run has a video: a manifest without it is none,
     * and nothing is asked of the bucket for it.
     */
    highlight: async (): Promise<HighlightResponse> => {
      const m = await manifest();
      if (m.artifacts?.["highlight.json"] === undefined) return { highlight: null };
      return await snap<HighlightResponse>("highlight.json");
    },
    /** A part's video or poster is a bucket key, like every pointer. */
    mediaUrl: (ref: string): string => artifactUrl(ref),
    /*
     * Raw trajectory lines are the unprojected record — the run config, the
     * whole message array, every packet — and stay in the lab.
     */
    raw: async (): Promise<string> => {
      throw new ApiError(403, `raw: ${WITHHELD}`);
    },
    /*
     * Camera frames are never published, and nothing on the public site is a
     * live view of the world: there is no frame, and nothing is asked for one.
     */
    cameraLatest: async (): Promise<null> => null,
    cameraFrameUrl: (): string => "",
    /** There is no stream behind a bucket; the call site guards on the mode. */
    streamUrl: (): string => "",
  };

  return {
    ...client,
    snapshot: {
      state,
      subscribe: (fn: (next: SnapshotState) => void): (() => void) => {
        watchers.add(fn);
        return () => watchers.delete(fn);
      },
    },
  };
}
