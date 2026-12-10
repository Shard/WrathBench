/**
 * The publish engine behind the public dashboard's push loop.
 *
 * A renderer produces a full artifact set per pass (every object the public
 * bucket should hold right now); this file decides what to actually
 * PUT, in what order, and what to delete afterwards. It holds no CLI, no
 * credentials and no S3 SDK: the store is an interface and the state is a plain
 * object, so everything here is exercised against a fake bucket in memory.
 *
 * Three ideas carry the whole design.
 *
 * **Ordering is the point.** Readers resolve `manifest.json` and then follow it
 * to the content-addressed objects it names. So the manifest is written LAST,
 * after every object the new manifest can name is already in the bucket, and a
 * failure anywhere earlier aborts before the flip. A reader then sees either
 * the whole old set or the whole new one — never a torn mix. Waves are
 * barriers: per-run objects, then aggregates, then the mutable files. That
 * ordering did not change when aggregates gained their own content versions
 * (2026-09-04): a pass now rewrites only the aggregates that moved, but it
 * still writes every one of them before the manifest that names them.
 *
 * **Diffing is by key first, body hash second.** The renderer is free to
 * re-render everything every minute; almost none of it should cost a PUT. A
 * `v1/run/<id>/<ver>/` or `v1/snap/<ver>/` key is immutable by construction —
 * the key embeds the content version — so a key the bucket already holds is
 * skipped outright, whatever its body hashes to. That distinction is not
 * pedantry: every artifact carries a fresh `generatedAt` envelope, so bodies
 * differ on every pass and a hash-only diff would re-upload the entire corpus
 * every minute (hundreds of runs × 1,440 passes a day, straight through R2's
 * free Class A tier). Only the mutable keys, and anything unrecognized, are
 * diffed by hash. `uploaded` is the memory of all this, and it is the reason
 * pruning must also *forget* a key it deletes — a key still remembered would
 * never be re-uploaded after the object behind it was removed.
 *
 * **Pruning is bounded and best-effort.** Immutable objects accumulate forever
 * otherwise. We keep the last few versions of each aggregate and the last
 * couple of versions per run, or just the current one for a run that has not
 * moved since the previous flip (`settleRun`); a delete that fails is retried
 * next pass and never fails a publish,
 * because a leaked object costs a fraction of a cent and a failed publish costs
 * a minute of staleness.
 *
 * **A body that fails the secret scan is never written.** When the caller
 * passes `scan`, every body is scanned on its way to `put` (only the ones a
 * pass actually writes: an immutable key the bucket holds was scanned when it
 * was written). A streamed run's new version is scanned whole before any of
 * it is written, and one with a finding is held back: none of its objects,
 * windows or clips are written, the sink tells the renderer, whose row then
 * points at the version the bucket last advertised for the run (or at nothing,
 * for a run never published), and the rest of the pass flips as usual. Any
 * other body with a finding is withheld exactly like a failed upload: the
 * manifest is not flipped, so the public site stays on the last generation
 * that passed. What was withheld, by path, rule and count — never the matched
 * text — is in the log and in the state file's `secretScan`, until a pass
 * comes through clean.
 *
 * `docs/PUBLIC-DASHBOARD.md` is the design this implements.
 */

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
// The codec's window arithmetic, pure and import-free: the state below records
// published trace windows in the same packed runs a track lists them in.
import { segRunsAdd, segRunsHas, unpackSegs, type TraceSegRuns } from "@wrathbench/inspector/codec/trace";
import { describeFindings, type ScanFinding } from "../runner/src/secret-scan";
import { CLIP_MEDIA_KEY, PUBLIC_NEARBY_KEY } from "../viewer/public-keys";

// ------------------------------------------------------------------ contracts

/**
 * One object to write to the bucket. Structurally identical to the renderer's
 * own type (`viewer/snapshot.ts`); declared here so the engine and its
 * tests stand alone, and exported so the CLI that imports both can
 * `satisfies`-check that they still agree.
 */
export interface SnapshotArtifact {
  /** Bucket key, e.g. `v1/snap/<ver>/runs.json`. No leading slash. */
  path: string;
  /** Serialized JSON. */
  body: string;
  contentType: "application/json";
  cacheControl: string;
}

/**
 * A camera clip's video or poster: a file on disk, not a body. Its key is
 * content-addressed (`clipMediaKey`, `v1/run/<id>/clip/<name>-<hash12>.<ext>`)
 * and `hash` is the file's whole SHA-256 as the renderer read it, so the
 * engine decides by the key alone and never reads the file to diff it. The
 * upload streams the file and refuses one whose size or mtime moved since it
 * was hashed. Not scanned for secrets: it is H.264 or JPEG, and the text a
 * clip carries (its caption) is in the run's `clips.json`, which is.
 */
export interface MediaArtifact {
  path: string;
  /** Absolute path of the file to upload. */
  file: string;
  hash: string;
  size: number;
  mtimeMs: number;
  contentType: string;
  cacheControl: string;
}

/** One rendered pass: the manifest's identity, the aggregate index, and every object it consists of. */
export interface SnapshotResult {
  /**
   * The manifest's own identity — the hash of the aggregate name/version pairs
   * (`viewer/snapshot.ts`). Since 2026-09-04 it addresses nothing: it is
   * only what decides whether the flip is worth a PUT.
   */
  gen: string;
  /** Aggregate name -> its bucket key this pass. Exactly what the manifest names. */
  snap: Record<string, string>;
  artifacts: SnapshotArtifact[];
  /**
   * Runs that are never published (a driver that is not a model; operator,
   * 2026-10-20): everything the state remembers publishing for them is deleted
   * once this pass has flipped (`planWithdraw`). Absent is none.
   */
  withdrawn?: readonly string[];
  /**
   * Runs the renderer could not render this pass (a store read that failed):
   * each kept the version the bucket shows (`PublishedView.version`), named
   * in `reused` so the flip keeps it, or was left out. Logged, one line a run.
   */
  failedRuns?: readonly { runId: string; why: string; kept: string | null }[];
  /**
   * Camera clips this pass names that a stream did not already hand over:
   * uploaded in the run wave, before anything that names them. Absent is none.
   */
  media?: readonly MediaArtifact[];
  /**
   * Per-run object and clip keys the pass names without handing them over: a
   * run the renderer skipped as unchanged, whose objects an earlier pass
   * wrote. Registered with the flip like what was streamed, since the keep
   * windows are all that keeps the prune off them, and every one must be in
   * the bucket by the engine's record or the pass does not flip. Absent is none.
   */
  reused?: readonly string[];
}

/**
 * The bucket, reduced to what publishing needs. Production wires this to
 * `Bun.S3Client` against R2; tests wire it to a recording fake. Deliberately
 * without a list operation: the engine's state is the inventory, so a pass
 * costs zero LIST requests and works the same against a fake.
 */
export interface ObjectStore {
  /** A JSON body as a string; a clip as the file (`Bun.file`), streamed rather than read whole. */
  put(path: string, body: string | Blob, opts: { contentType: string; cacheControl: string }): Promise<void>;
  delete(path: string): Promise<void>;
}

// --------------------------------------------------------------------- layout

export const MANIFEST_PATH = "v1/manifest.json";
export const LIVE_PATH = "v1/live.json";
/** The units around the live runs, which `live.json` names (`@wrathbench/inspector/codec/nearby`). */
export const NEARBY_PATH = PUBLIC_NEARBY_KEY;
export const RUN_PREFIX = "v1/run/";
export const SNAP_PREFIX = "v1/snap/";

/**
 * Versions kept per aggregate, newest first. Older ones are pruned.
 *
 * Named for what it used to keep — whole generations — because it is still the
 * same grace window measured the same way: five passes' worth of superseded
 * aggregates, so a reader that resolved a manifest five cadences ago can still
 * follow it. Five rather than the runs' two because the aggregates are what a
 * stale manifest points at, and they are small.
 */
const DEFAULT_KEEP_GENS = 5;
/**
 * Content versions kept per run while it is changing. See `planPrune` for why
 * two is enough, and `settleRun` for the one a run that stopped changing keeps.
 */
const DEFAULT_KEEP_RUN_VERSIONS = 2;
/** In-flight PUTs (or deletes) per wave. Waves themselves are barriers. */
export const DEFAULT_CONCURRENCY = 8;
/**
 * Deletes that keep failing are retried every pass; past this many the oldest
 * are dropped so a permanently unreachable object cannot grow the state file
 * without bound. Dropping one leaks the object, which is cheaper than the
 * alternative and is reported when it happens.
 */
export const PENDING_DELETE_CAP = 1000;

/** What a bucket key is, which decides both its wave and its prunability. */
export type PathKind =
  | { kind: "run"; runId: string; version: string }
  /**
   * A closed trace window. `runId` is the run it belongs to, and `seg` the id
   * its key files it under: the run's own, or one of a published fan-out run's
   * characters (`<run-id>~<Character>`, `publicFanoutId`), whose windows are
   * held back, withdrawn and kept with their run's.
   */
  | { kind: "trace"; runId: string; seg: string; t0: number }
  /** A camera clip's video or poster; `slot` is `<name>.<ext>`, `version` the content hash. */
  | { kind: "clip"; runId: string; slot: string; version: string }
  | { kind: "snap"; name: string; version: string }
  | { kind: "mutable" }
  | { kind: "other" };

/**
 * A trace segment: `v1/run/<id>/trace/<t0>.json`, one closed five-minute window
 * (`@wrathbench/inspector/codec/trace`). Under the run's prefix, so the zone's `/v1/run/`
 * rules cover it, but not a content version: the window is the address, since a
 * closed window never changes. A published fan-out character's windows are
 * filed under its id, the run's id and `~<Character>`, letters only.
 */
const TRACE_SEGMENT = /^v1\/run\/(([A-Za-z0-9._-]+)(?:~[A-Za-z]+)?)\/trace\/(\d+)\.json$/;

/** A trace segment's bucket key. */
export function traceSegmentPath(runId: string, t0: number): string {
  return `${RUN_PREFIX}${runId}/trace/${t0}.json`;
}

/**
 * Classify a bucket key. Only `run` and `snap` keys are ever prunable — anything
 * unrecognized is left alone rather than guessed at, so a layout change cannot
 * cause the engine to delete objects it does not understand.
 *
 * A trace segment is checked first, because its key would otherwise read as a
 * run object at a version called `trace` — one the keep window never names, so
 * the pruner would delete every segment the pass after it was written, and the
 * sink would spend a run's keep-window slot on it.
 */
export function classifyPath(path: string): PathKind {
  if (path === MANIFEST_PATH || path === LIVE_PATH || path === NEARBY_PATH) return { kind: "mutable" };
  const trace = TRACE_SEGMENT.exec(path);
  if (trace !== null) {
    const t0 = Number(trace[3]);
    return Number.isSafeInteger(t0) ? { kind: "trace", runId: trace[2]!, seg: trace[1]!, t0 } : { kind: "other" };
  }
  // Before the run branch, for the trace segment's reason: as a run object it
  // would be at a version called `clip`, which the pruner deletes on sight.
  const clip = CLIP_MEDIA_KEY.exec(path);
  if (clip !== null) return { kind: "clip", runId: clip[1]!, slot: `${clip[2]!}.${clip[4]!}`, version: clip[3]! };
  if (path.startsWith(RUN_PREFIX)) {
    // Any other shape under a run's `trace/` or `clip/` is not a version of the run.
    const second = path.slice(RUN_PREFIX.length).split("/")[1];
    if (second === "trace" || second === "clip") return { kind: "other" };
    const [runId, version, ...rest] = path.slice(RUN_PREFIX.length).split("/");
    if (runId !== undefined && runId !== "" && version !== undefined && version !== "" && rest.length > 0) {
      return { kind: "run", runId, version };
    }
    return { kind: "other" };
  }
  if (path.startsWith(SNAP_PREFIX)) {
    // `v1/snap/<version>/<name>`. Before 2026-09-04 the segment was one
    // generation stamp shared by every aggregate; it is now that aggregate's
    // own content version, and the classification is the same either way —
    // which is what lets the pruner treat the leftovers of the old layout as
    // ordinary surplus versions of the names they carry.
    const [version, ...rest] = path.slice(SNAP_PREFIX.length).split("/");
    const name = rest.length === 1 ? rest[0] : undefined;
    if (version !== undefined && version !== "" && name !== undefined && name !== "") {
      return { kind: "snap", name, version };
    }
    return { kind: "other" };
  }
  return { kind: "other" };
}

/** The three upload waves, in order. Named for the errors and the logs. */
export const WAVES = ["run", "aggregate", "mutable"] as const;
export type WaveName = (typeof WAVES)[number];

/**
 * Which wave a key belongs to. Anything unrecognized rides with the aggregates
 * — i.e. before the flip — because being written early is always safe and being
 * written after the manifest never is.
 *
 * A trace segment rides with its run: before the aggregates and the mutable
 * files, so `live.json` and the manifest that reaches the run's `track.json`
 * never name a segment that is not there yet. The track it shares the wave with
 * is reachable only through that manifest, so their order inside it is free.
 */
function waveOf(path: string): WaveName {
  const c = classifyPath(path);
  if (c.kind === "run" || c.kind === "trace" || c.kind === "clip") return "run";
  if (c.kind === "mutable") return "mutable";
  return "aggregate";
}

/**
 * Order inside the mutable wave: `nearby.json`, then `live.json`, then
 * `manifest.json` strictly last. `live.json` names `nearby.json` and flags the
 * runs it holds windows for, so it follows it, the way a track follows the
 * trace windows it lists; the wave halts on a failure, so a pass whose
 * `nearby.json` did not land writes no `live.json` either. `live.json` is
 * outside the generation chain (freshness beats consistency for the fleet
 * pips) but still precedes the flip, so a pass that advertises a generation
 * has already written everything a reader on that manifest will ask for.
 */
function mutableRank(path: string): number {
  return path === MANIFEST_PATH ? 2 : path === LIVE_PATH ? 1 : 0;
}

// ---------------------------------------------------------------------- state

/**
 * Everything a pass needs to remember, and nothing else. Plain JSON: the CLI
 * persists it with `saveState`, the engine never reads a file.
 */
export interface PublishState {
  version: 1;
  /** Bucket key -> sha256 of the body we believe is behind it. */
  uploaded: Record<string, string>;
  /** Manifest identities whose flip completed, oldest first. Operational history only. */
  gens: string[];
  /** Aggregate name -> content versions, most recently current last. */
  snapVersions: Record<string, string[]>;
  /** Run id -> content versions, most recently current last. */
  runVersions: Record<string, string[]>;
  /** Prune deletes that failed, retried best-effort on later passes. */
  pendingDeletes: string[];
  /**
   * Run id -> the trace windows already in the bucket, as packed runs of
   * consecutive windows (`[firstT0, count]`). The record behind a trace
   * segment's key, in place of an `uploaded` entry each: a character live
   * around the clock closes 288 windows a day, and a hash per segment would
   * grow this file by that much again every day. Segments are never pruned, so
   * nothing here is ever removed but by throwing the file away.
   */
  traceSegs: Record<string, TraceSegRuns>;
  /**
   * `<run id>/<clip slot>` -> the content versions of that clip's video or
   * poster a flip has named, most recently current last: the keep window a
   * re-rendered clip's old file is pruned by. Absent until a pass names a
   * clip, so a tree with no camera keeps the file it had.
   */
  clipVersions?: Record<string, string[]>;
  /** The generation the bucket's manifest last advertised. */
  lastGen?: string;
  /** Epoch ms of that flip. Operational breadcrumb; nothing reads it. */
  lastFlipAt?: number;
  /**
   * The last pass's secret scan, when the publisher scans: when it ran, how
   * many bodies it scanned, and every object it withheld with the rules that
   * matched. Status for the operator, rewritten every pass; never read back.
   */
  secretScan?: SecretScanStatus;
  /**
   * Passes rendered but not yet shown, oldest first, while the publisher runs
   * with a delay (`PublishOptions.delayMs`). Absent when there are none, which
   * is always without a delay, so the file is what it was.
   */
  held?: HeldPass[];
}

/**
 * One pass held back by the delay: what it will write when it is due — its
 * mutable files and its trace windows, the two kinds of key a reader can find
 * without the manifest — and what its flip records. Its content-addressed
 * objects are already in the bucket, named by nothing a reader has yet.
 */
export interface HeldPass {
  /** When the pass was rendered: what its `generatedAt` says. */
  renderedAt: number;
  /** When it may be shown: `renderedAt` plus the delay. */
  due: number;
  gen: string;
  /** `live.json`, `nearby.json` and the manifest, in that order. */
  mutable: SnapshotArtifact[];
  /** Trace windows this pass rendered, guessable keys, so they wait too. */
  traces: SnapshotArtifact[];
  /** Every `(run, version)` its runs.json names, for the flip's keep window. */
  runPairs: [string, string][];
  /** Every aggregate key its manifest names. */
  snap: string[];
  /** Runs its renderer said are never published. */
  withdrawn: string[];
  /** The camera clip keys it names, registered at its flip. Absent is none. */
  media?: string[];
}

export interface SecretScanStatus {
  at: number;
  scanned: number;
  withheld: { path: string; findings: ScanFinding[] }[];
  /**
   * Runs whose new version this pass held back (`HeldBackRun`): the version
   * withheld and the one the manifest kept, null for a run never published.
   */
  heldBack: { runId: string; version: string; kept: string | null }[];
}

export function emptyState(): PublishState {
  return { version: 1, uploaded: {}, gens: [], snapVersions: {}, runVersions: {}, pendingDeletes: [], traceSegs: {} };
}

/** Whether the bucket already holds a run's segment for the window at `t0`. */
export function hasTraceSegment(state: PublishState, runId: string, t0: number): boolean {
  const runs = state.traceSegs[runId];
  return runs !== undefined && segRunsHas(runs, t0);
}

/** sha256 of a body, hex. The only thing diffing compares. */
export function hashBody(body: string): string {
  return new Bun.CryptoHasher("sha256").update(body).digest("hex");
}

const asStringArray = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/**
 * Coerce whatever is on disk into a usable state. Lenient on purpose: a state
 * file is a cache, not a source of truth. A field we cannot read costs at worst
 * some redundant PUTs and some un-pruned objects, which is a far better failure
 * than a publisher that refuses to start.
 */
export function parseState(json: string): PublishState {
  const raw = JSON.parse(json) as Record<string, unknown>;
  const state = emptyState();
  const uploaded = raw["uploaded"];
  if (uploaded !== null && typeof uploaded === "object") {
    for (const [k, v] of Object.entries(uploaded as Record<string, unknown>)) if (typeof v === "string") state.uploaded[k] = v;
  }
  state.gens = asStringArray(raw["gens"]);
  for (const field of ["snapVersions", "runVersions"] as const) {
    const raws = raw[field];
    if (raws === null || typeof raws !== "object") continue;
    for (const [k, v] of Object.entries(raws as Record<string, unknown>)) {
      const versions = asStringArray(v);
      if (versions.length > 0) state[field][k] = versions;
    }
  }
  state.pendingDeletes = asStringArray(raw["pendingDeletes"]);
  const traceSegs = raw["traceSegs"];
  if (traceSegs !== null && typeof traceSegs === "object" && !Array.isArray(traceSegs)) {
    for (const [runId, v] of Object.entries(traceSegs as Record<string, unknown>)) {
      if (!Array.isArray(v)) continue;
      // A pair that does not read is a window this pass re-uploads, which is
      // the state file's failure mode everywhere: redundant PUTs, never a gap.
      const runs = v.filter(
        (r): r is [number, number] =>
          Array.isArray(r) && r.length === 2 && Number.isSafeInteger(r[0]) && Number.isSafeInteger(r[1]) && (r[1] as number) > 0,
      );
      if (runs.length > 0) state.traceSegs[runId] = runs.map(([t0, n]): [number, number] => [t0, n]);
    }
  }
  const clipVersions = raw["clipVersions"];
  if (clipVersions !== null && typeof clipVersions === "object" && !Array.isArray(clipVersions)) {
    for (const [k, v] of Object.entries(clipVersions as Record<string, unknown>)) {
      const versions = asStringArray(v);
      if (versions.length > 0) (state.clipVersions ??= {})[k] = versions;
    }
  }
  const held = parseHeld(raw["held"]);
  if (held.length > 0) state.held = held;
  if (typeof raw["lastGen"] === "string") state.lastGen = raw["lastGen"];
  if (typeof raw["lastFlipAt"] === "number") state.lastFlipAt = raw["lastFlipAt"];
  return state;
}

/** The held passes as written, each kept only whole: a torn one is a pass the next render replaces. */
function parseHeld(v: unknown): HeldPass[] {
  if (!Array.isArray(v)) return [];
  const artifactsOf = (x: unknown): SnapshotArtifact[] | null => {
    if (!Array.isArray(x)) return null;
    const out: SnapshotArtifact[] = [];
    for (const a of x) {
      const o = a as Partial<SnapshotArtifact> | null;
      if (o === null || typeof o !== "object" || typeof o.path !== "string" || typeof o.body !== "string" || typeof o.cacheControl !== "string") return null;
      out.push({ path: o.path, body: o.body, contentType: "application/json", cacheControl: o.cacheControl });
    }
    return out;
  };
  const out: HeldPass[] = [];
  for (const h of v) {
    const o = h as Record<string, unknown> | null;
    if (o === null || typeof o !== "object") continue;
    const mutable = artifactsOf(o["mutable"]);
    const traces = artifactsOf(o["traces"]);
    const pairs = Array.isArray(o["runPairs"])
      ? (o["runPairs"] as unknown[]).filter((p): p is [string, string] => Array.isArray(p) && p.length === 2 && typeof p[0] === "string" && typeof p[1] === "string")
      : null;
    if (typeof o["renderedAt"] !== "number" || typeof o["due"] !== "number" || typeof o["gen"] !== "string" || mutable === null || traces === null || pairs === null) continue;
    out.push({
      renderedAt: o["renderedAt"],
      due: o["due"],
      gen: o["gen"],
      mutable,
      traces,
      runPairs: pairs.map(([a, b]): [string, string] => [a, b]),
      snap: asStringArray(o["snap"]),
      withdrawn: asStringArray(o["withdrawn"]),
      ...(Array.isArray(o["media"]) ? { media: asStringArray(o["media"]) } : {}),
    });
  }
  return out;
}

export function serializeState(state: PublishState): string {
  return `${JSON.stringify(state, null, 2)}\n`;
}

/**
 * Read the state file. A missing or unreadable one starts empty — the next pass
 * simply re-PUTs everything, which is correct, just wasteful once.
 */
export function loadState(path: string, log: (line: string) => void = () => {}): PublishState {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return emptyState();
  }
  try {
    return parseState(text);
  } catch (e) {
    log(`publish: ${path} is unreadable (${errorText(e)}) — starting from an empty state, this pass re-uploads everything`);
    return emptyState();
  }
}

/** Written tmp+rename: a pass killed mid-write must not leave a torn state file. */
export function saveState(path: string, state: PublishState): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, serializeState(state));
  renameSync(tmp, path);
}

/**
 * Record a content version as the current one, newest last.
 *
 * A version already in the list is moved to the end rather than left where it
 * was: the keep window is "the last N that were current", and an artifact that
 * reverts to an earlier body (a ladder losing a row and regaining it) would
 * otherwise sit at a stale position and could be pruned while the live manifest
 * still names it.
 */
function registerVersion(index: Record<string, string[]>, key: string, version: string): void {
  const versions = (index[key] ??= []);
  const at = versions.indexOf(version);
  if (at !== -1) versions.splice(at, 1);
  versions.push(version);
}

/**
 * Record a run's content version as the current one, and let a run that has
 * stopped changing shed the versions it no longer needs.
 *
 * The keep window of two exists for one reader: the one still holding the
 * previous manifest, which names the run's previous version. When the previous
 * flip already named THIS version, that manifest names it too, so no manifest
 * the window protects names an older one and the history collapses to the
 * current version; the pruner then deletes the rest as ordinary surplus. A run
 * whose version moves every pass never reaches this and keeps two, as before.
 *
 * Without it a finished run keeps its superseded version for good, because a
 * version only leaves the window when a newer one arrives. That is one stale
 * set per run that ever changed, and a full second copy of the corpus the day
 * something a version covers (the track, once it joined the hash) re-keys every
 * run at once.
 *
 * Call it once per (run, version) a flip names: its own look at the last
 * entry is what a second call for the same pair would misread as "already
 * named".
 */
function settleRun(state: PublishState, runId: string, version: string): void {
  const alreadyNamed = state.runVersions[runId]?.at(-1) === version;
  registerVersion(state.runVersions, runId, version);
  if (alreadyNamed) state.runVersions[runId] = [version];
}

/**
 * Record a clip file a flip names as its slot's current version, shedding the
 * older ones once a second flip names the same file: `settleRun`'s rule, for
 * the same reader. A clip re-rendered under its name (the open part, grown)
 * keeps the previous file for one more flip and then loses it to the prune.
 */
function settleClip(state: PublishState, path: string): void {
  const c = classifyPath(path);
  if (c.kind !== "clip") return;
  const index = (state.clipVersions ??= {});
  const slot = `${c.runId}/${c.slot}`;
  const alreadyNamed = index[slot]?.at(-1) === c.version;
  registerVersion(index, slot, c.version);
  if (alreadyNamed) index[slot] = [c.version];
}

/** Record a completed flip. Re-publishing the same manifest is not history. */
function recordGen(state: PublishState, gen: string, at: number): void {
  const without = state.gens.filter((g) => g !== gen);
  without.push(gen);
  state.gens = without;
  state.lastGen = gen;
  state.lastFlipAt = at;
}

// ------------------------------------------------------------------ execution

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * A body the secret scan refused: it was not written. The message names the
 * rules and their counts, never what they matched.
 */
export class SecretScanHit extends Error {
  readonly findings: ScanFinding[];

  constructor(findings: ScanFinding[]) {
    super(`withheld by the secret scan (${describeFindings(findings)})`);
    this.name = "SecretScanHit";
    this.findings = findings;
  }
}

/** A PUT wave that did not complete. Carries every failure, not just the first. */
export class PublishError extends Error {
  readonly wave: WaveName;
  readonly failures: { path: string; error: unknown }[];

  constructor(wave: WaveName, failures: { path: string; error: unknown }[]) {
    const first = failures[0];
    super(
      `publish: ${failures.length} of the ${wave} wave's uploads failed (${first?.path ?? "?"}: ${errorText(first?.error)})` +
        ` — the manifest was not flipped, the previous generation is still whole`,
    );
    this.name = "PublishError";
    this.wave = wave;
    this.failures = failures;
  }
}

/**
 * Run `fn` over `items` with at most `limit` in flight, settling all of them.
 *
 * By default a failure does not cancel its siblings: every object that *can*
 * land this pass should land, because the recorded successes are what make the
 * next pass cheap. `halt` inverts that for the mutable wave, where the point is
 * that `manifest.json` must not be written when the write before it failed.
 * Start order follows `items`, so a fake store sees a stable sequence.
 */
async function pooled<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>,
  halt = false,
): Promise<{ ok: T[]; failed: { item: T; error: unknown }[] }> {
  const ok: T[] = [];
  const failed: { item: T; error: unknown }[] = [];
  let next = 0;
  let stop = false;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (stop) return;
      const i = next++;
      const item = items[i];
      if (item === undefined) return;
      try {
        await fn(item);
        ok.push(item);
      } catch (error) {
        failed.push({ item, error });
        if (halt) stop = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return { ok, failed };
}

// ---------------------------------------------------------------------- prune

export interface PruneLimits {
  /** Versions kept per aggregate. Still spelled `keepGens`: same window, per artifact now. */
  keepGens?: number;
  keepRunVersions?: number;
}

/**
 * Which remembered objects are now surplus. Pure over the state, so the policy
 * is testable without a bucket.
 *
 * One rule, applied to two indexes: keep the newest `keep` versions of each
 * name, drop the rest. It subsumes the "never touch what the live manifest
 * points at" guarantee, because a pass produces at most one version per name —
 * so the version the previous manifest named is at most one behind the current
 * one, and any keep count above one keeps both by construction.
 *
 * The leftovers of the pre-2026-09-04 layout need no special case. Their keys
 * are `v1/snap/<oldgen>/<name>`, which classify as ordinary versions of those
 * names; the first flip after the change finds them outside every keep window
 * and deletes them. That is a one-off burst of deletes (`keepGens` × the
 * aggregate count at most), and deletes are free.
 */
export function planPrune(state: PublishState, limits: PruneLimits = {}): string[] {
  const keepSnapVersions = Math.max(1, limits.keepGens ?? DEFAULT_KEEP_GENS);
  const keepRunVersions = Math.max(1, limits.keepRunVersions ?? DEFAULT_KEEP_RUN_VERSIONS);

  const live = (index: Record<string, string[]>, keep: number): Map<string, Set<string>> =>
    new Map(Object.entries(index).map(([key, versions]) => [key, new Set(versions.slice(-keep))]));
  const liveSnap = live(state.snapVersions, keepSnapVersions);
  const liveRuns = live(state.runVersions, keepRunVersions);
  const liveClips = live(state.clipVersions ?? {}, keepRunVersions);

  const surplus: string[] = [];
  for (const path of Object.keys(state.uploaded)) {
    const c = classifyPath(path);
    if (c.kind === "snap") {
      if (liveSnap.get(c.name)?.has(c.version) !== true) surplus.push(path);
    } else if (c.kind === "run") {
      if (liveRuns.get(c.runId)?.has(c.version) !== true) surplus.push(path);
    } else if (c.kind === "clip") {
      if (liveClips.get(`${c.runId}/${c.slot}`)?.has(c.version) !== true) surplus.push(path);
    }
    // `mutable` and `other` are never prunable — see classifyPath.
  }
  return surplus.sort();
}

/**
 * Every object the state remembers publishing for runs that are never
 * published, and the state's own memory of them forgotten.
 *
 * Pruning alone never reaches such a run: its current version stays in its
 * keep window for good, because no newer one ever arrives, and trace windows
 * are not prunable at all (a closed window is immutable, and a live run's
 * track lists every one). So a withdrawn run's keys are named outright — its
 * versions' objects from `uploaded`, its windows from `traceSegs` — and its
 * index entries are dropped whether or not the deletes then succeed: a delete
 * that fails is retried from `pendingDeletes` like any other, and the run must
 * not read as published meanwhile.
 *
 * Only ever an explicit list from the renderer, never "whatever this pass did
 * not render": a pass over an empty or half-read listing would otherwise
 * delete the bucket.
 */
export function planWithdraw(state: PublishState, runIds: readonly string[]): string[] {
  const ids = new Set(runIds);
  if (ids.size === 0) return [];
  const targets: string[] = [];
  for (const path of Object.keys(state.uploaded)) {
    const c = classifyPath(path);
    if ((c.kind === "run" || c.kind === "trace" || c.kind === "clip") && ids.has(c.runId)) targets.push(path);
  }
  for (const id of ids) {
    // The run's own windows, and each of its characters' where it is a fan-out run.
    for (const seg of Object.keys(state.traceSegs)) {
      if (seg !== id && !seg.startsWith(`${id}~`)) continue;
      for (const t0 of unpackSegs(state.traceSegs[seg] ?? [])) targets.push(traceSegmentPath(seg, t0));
      delete state.traceSegs[seg];
    }
    delete state.runVersions[id];
    if (state.clipVersions !== undefined) {
      for (const k of Object.keys(state.clipVersions)) if (k.startsWith(`${id}/`)) delete state.clipVersions[k];
    }
  }
  return [...new Set(targets)].sort();
}

/** Drop the history the prune just acted on, so the lists stay bounded too. */
function trimHistory(state: PublishState, limits: PruneLimits): void {
  const keepSnapVersions = Math.max(1, limits.keepGens ?? DEFAULT_KEEP_GENS);
  const keepRunVersions = Math.max(1, limits.keepRunVersions ?? DEFAULT_KEEP_RUN_VERSIONS);
  if (state.gens.length > keepSnapVersions) state.gens = state.gens.slice(-keepSnapVersions);
  const trim = (index: Record<string, string[]>, keep: number): void => {
    for (const [key, versions] of Object.entries(index)) if (versions.length > keep) index[key] = versions.slice(-keep);
  };
  trim(state.snapVersions, keepSnapVersions);
  trim(state.runVersions, keepRunVersions);
  if (state.clipVersions !== undefined) trim(state.clipVersions, keepRunVersions);
}

// -------------------------------------------------------------------- publish

export interface PublishOptions extends PruneLimits {
  /** In-flight PUTs per wave. The mutable wave is always sequential. */
  concurrency?: number;
  /** Skip pruning entirely (backfill, or a first pass you want to inspect). */
  prune?: boolean;
  /** Where the engine's few narrative lines go. Silent by default. */
  log?: (line: string) => void;
  now?: () => number;
  /**
   * The secret scan every body passes before it is written: the findings, or
   * none for a clean body (`SecretScanner.scan`, runner/src/secret-scan.ts).
   * Absent writes without scanning, as tests of the engine alone do.
   */
  scan?: (body: string) => readonly ScanFinding[];
  /**
   * How far the public view trails the render, in ms; 0 or absent shows each
   * pass as it is rendered, as the publisher always has. Above 0 a pass's
   * content-addressed objects go up at once — nothing names them until its
   * manifest does — while the keys a reader can reach without the manifest
   * are held (`PublishState.held`): `live.json`, `nearby.json`, the manifest
   * itself, and the trace windows, whose keys are their windows. A held pass
   * is written once it is `delayMs` old, its flip recorded and the prune run
   * then, so the keep windows count what readers were shown and nothing a held
   * pass names is pruned before it.
   */
  delayMs?: number;
}

export interface PublishReport {
  gen: string;
  /** Keys PUT this pass, in the order they were written. */
  put: string[];
  /** Artifacts the bucket already held — by immutable key, or by body hash. */
  unchanged: number;
  /** Bytes uploaded — what the pass actually cost. */
  bytes: number;
  /** Keys deleted by pruning. */
  deleted: string[];
  /** Prune deletes that failed and will be retried next pass. */
  deleteFailures: string[];
  /** Whether the bucket's manifest now advertises `gen`. */
  flipped: boolean;
  /** Bodies the secret scan read this pass, when there is one. */
  scanned?: number;
  /** With a delay: the passes still held after this one, its own included. */
  held?: number;
  /** Runs whose new version the secret scan held back this pass (`HeldBackRun`). */
  heldBack?: string[];
}

/**
 * Whether an artifact has to be written at all, given what the bucket already
 * holds. The whole cost model of the publisher lives in this function.
 *
 * Three regimes, and which one a key falls into is decided by `classifyPath`:
 *
 * - **Immutable keys** (`v1/run/<id>/<ver>/…`, `v1/snap/<ver>/…`) are
 *   *path-addressed*: the key names the content version, so the same key means
 *   the same logical content and first write wins. Present in the bucket ⇒
 *   never rewritten. This is what makes an idle fleet cost nothing: the bodies
 *   still differ every pass, because each carries a fresh `generatedAt`
 *   envelope, and honouring that difference would re-PUT the whole corpus every
 *   minute for a timestamp nobody reads off an immutable object. A trace
 *   segment (`v1/run/<id>/trace/<t0>.json`) is one too, addressed by its closed
 *   window, and its presence is read off `traceSegs` rather than `uploaded`.
 * - **The manifest** is the flip, and `gen` is the manifest's own content.
 *   Re-writing it for a manifest the bucket already advertises buys nothing and
 *   costs a PUT every pass forever, so an unchanged `gen` skips it — which is
 *   what makes a genuinely idle pass cost exactly one PUT (`live.json`) now
 *   that an idle pass also re-addresses every aggregate to the key it already
 *   had. (Guarded on the key actually being in state: if we have no record of
 *   ever writing the manifest, write it.)
 * - **Everything else** — `live.json`, `nearby.json`, and any key the layout
 *   does not recognize — is diffed by body hash. `live.json` genuinely changes
 *   every pass: it carries the fleet clock the client reads staleness from, and
 *   it is deliberately outside the generation chain. `nearby.json` changes
 *   while a run has units and carries no clock when none has, so an idle pass
 *   still costs the one PUT. An unrecognized key has no immutability guarantee
 *   to lean on, so it gets the conservative treatment.
 *
 * First write wins on an immutable key, which means a bad body written to one
 * is never repaired by a later pass. The repair is to delete the state file: an
 * empty state remembers no keys, so the next pass re-uploads everything. That
 * is the only recovery path, and it is why the state file is a cache the
 * operator may throw away rather than a record they must keep.
 *
 * `bodyHash` is a thunk because two of those three regimes never consult it,
 * and they are the two that cover almost every key in a pass. Hashing the whole
 * run and snap corpus to decide nothing is exactly the cost this function
 * exists to avoid, so the caller hands over the means to hash rather than a
 * hash.
 */
function needsPut(path: string, bodyHash: () => string, state: PublishState, gen: string): boolean {
  const c = classifyPath(path);
  // A closed window never changes, so a segment is immutable by its key too;
  // its record is the packed window list rather than `uploaded`.
  if (c.kind === "trace") return !hasTraceSegment(state, c.seg, c.t0);
  if (c.kind === "run" || c.kind === "snap" || c.kind === "clip") return state.uploaded[path] === undefined;
  if (path === MANIFEST_PATH && gen === state.lastGen && state.uploaded[path] !== undefined) return false;
  return state.uploaded[path] !== bodyHash();
}

/**
 * Validate a batch of artifacts before a byte of it moves: a key must be a key,
 * and no two artifacts may claim one — two on a key make the winner arbitrary.
 * `seen` spans the whole pass, streamed batches included, so the second check
 * holds across a stream as it did across one array.
 */
function assertArtifacts(artifacts: readonly SnapshotArtifact[], seen: Set<string>): void {
  for (const a of artifacts) {
    if (a.path === "" || a.path.startsWith("/")) throw new Error(`publish: ${JSON.stringify(a.path)} is not a bucket key (non-empty, no leading slash)`);
    if (seen.has(a.path)) throw new Error(`publish: two artifacts claim the key ${a.path}`);
    seen.add(a.path);
  }
}

/**
 * Validate the rendered result before the aggregate wave moves. Beyond the
 * per-batch checks: an aggregate key the manifest does not name — or a manifest
 * entry no artifact backs — is a torn generation waiting for the flip. That is
 * what the old "every `v1/snap/` key belongs to this pass's generation" rule
 * became when the generation stopped being a key prefix: `result.snap` is the
 * manifest's index as data, so the engine can hold the pass to it without
 * parsing anyone's JSON.
 *
 * A streaming pass has already uploaded its per-run objects by the time this
 * runs, so "before a single byte moves" is no longer literally true of the
 * whole set. Nothing rests on it: those objects are immutable, content-
 * addressed and named only by rows the manifest carries, so a pass that dies
 * here leaves orphans for the pruner rather than a torn generation. The flip is
 * still last and still gated on every check below.
 */
function assertResult(result: SnapshotResult, seen: Set<string>): void {
  if (result.gen === "") throw new Error("publish: the rendered result has no generation stamp");
  assertArtifacts(result.artifacts, seen);
  const named = new Set(Object.values(result.snap));
  for (const [name, path] of Object.entries(result.snap)) {
    if (!seen.has(path)) throw new Error(`publish: the manifest names ${path} for ${name} but the pass renders no such artifact`);
  }
  for (const a of result.artifacts) {
    if (classifyPath(a.path).kind === "snap" && !named.has(a.path)) {
      throw new Error(`publish: ${a.path} is an aggregate the manifest does not name`);
    }
  }
}

/**
 * Where a streaming renderer hands the engine its per-run artifacts.
 *
 * The engine uploads the batch and keeps nothing of it but keys and hashes, so
 * the renderer may drop the bodies the moment this resolves. It rejects only on
 * a programming error (a key that is not a run key, a duplicate); an upload
 * failure is remembered and raised once the stream is closed, so a pass against
 * a broken bucket still attempts everything it would have, exactly as one array
 * of artifacts always did.
 */
export type RunSink = (artifacts: readonly SnapshotArtifact[], media?: readonly MediaArtifact[]) => Promise<readonly HeldBackRun[]>;

/**
 * A run of a streamed batch whose new version the secret scan held back: none
 * of that version's objects, trace windows or clips was written. The renderer
 * points the run's row at `previous`, the version the bucket last advertised
 * for it (which the engine keeps), or at nothing when it has none, and the
 * pass flips with the run where it was. The engine refuses the flip if an
 * aggregate or mutable body still names the held-back version.
 */
export interface HeldBackRun {
  runId: string;
  /** The version withheld this pass. */
  version: string;
  /** The version the manifest keeps naming; null for a run never published. */
  previous: string | null;
}

/**
 * What the bucket already holds, as far as a renderer needs to know before it
 * renders: which trace windows are published. A run's segments are the one
 * artifact a renderer must not re-make every pass — a character live for a
 * week has two thousand, each a sqlite read and an encode — so it asks here and
 * renders only the new ones. Read-only over the engine's state.
 */
export interface PublishedView {
  traceSegment(runId: string, t0: number): boolean;
  /**
   * Whether the bucket holds an immutable key, by the engine's record. A
   * renderer may skip a run whose inputs have not moved only when every object
   * its row points at is still here: a PUT that failed, or a prune that took
   * the version, puts it back in the render.
   */
  object(path: string): boolean;
  /** The version of a run the bucket shows (`previousVersion`): what a run that fails to render keeps. */
  version(runId: string): string | null;
}

/**
 * A pass, rendered. Given a sink it may stream its per-run artifacts out as it
 * makes them and leave them out of the result; a renderer that ignores the sink
 * simply returns everything, which is what `publish` and every test do.
 */
export type PassRenderer = (sink: RunSink, published: PublishedView) => Promise<SnapshotResult>;

/**
 * Publish one rendered pass.
 *
 * `state` is updated **in place** as objects land, including on the failure
 * path: when a wave throws, the successes before it are already recorded, so
 * the caller can persist the state and the next pass re-PUTs only what is
 * still missing. Callers that want the old state back should copy it first.
 */
export async function publish(result: SnapshotResult, store: ObjectStore, state: PublishState, opts: PublishOptions = {}): Promise<PublishReport> {
  return await publishPass(async () => result, store, state, opts);
}

/**
 * Publish one pass, letting the renderer stream its per-run artifacts.
 *
 * Same engine, same order, same state: the run wave simply happens in pieces as
 * the renderer produces them rather than in one array at the end. What the pass
 * retains then stops growing with the runs tree — the artifacts it has already
 * published, and the renderer's own memos for those runs, which together were
 * most of a pass's peak.
 * Streamed batches are uploaded before the result exists, which is safe for the
 * reason `assertResult` explains, and the two things the flip needs from them —
 * the keys' hashes for `uploaded`, the `(run, version)` pairs for the keep
 * window — are strings, so nothing of a batch outlives it.
 */
export async function publishPass(render: PassRenderer, store: ObjectStore, state: PublishState, opts: PublishOptions = {}): Promise<PublishReport> {
  const concurrency = Math.max(1, opts.concurrency ?? DEFAULT_CONCURRENCY);
  const log = opts.log ?? ((): void => {});
  const now = opts.now ?? Date.now;

  // Bodies are hashed on demand and at most once each: most keys are immutable
  // and decided by presence alone, so hashing the corpus up front would spend
  // the pass's real work on answers nobody asks for. The one hash a key does
  // need is shared between its diff and its `uploaded` record. Keyed by path
  // rather than by artifact, so a streamed batch's bodies are not held open.
  const hashes = new Map<string, string>();
  const hashOf = (a: SnapshotArtifact): string => {
    let hash = hashes.get(a.path);
    if (hash === undefined) {
      hash = hashBody(a.body);
      hashes.set(a.path, hash);
    }
    return hash;
  };

  const report: PublishReport = { gen: "", put: [], unchanged: 0, bytes: 0, deleted: [], deleteFailures: [], flipped: false };
  const delayMs = Math.max(0, opts.delayMs ?? 0);
  const holding = delayMs > 0;
  // This pass's trace windows, when they wait with it.
  const heldTraces: SnapshotArtifact[] = [];
  // Rewritten every pass the scan runs, failed passes included: the loop
  // saves the state either way, so this is what the operator reads.
  const scan = opts.scan;
  let scanStatus: SecretScanStatus | undefined;
  if (scan !== undefined) {
    scanStatus = { at: now(), scanned: 0, withheld: [], heldBack: [] };
    state.secretScan = scanStatus;
    report.scanned = 0;
  }

  // Bodies a run's hold-back check already scanned clean this pass: not read twice.
  const cleared = new Set<string>();
  /** Scan one body, counting it; its findings, empty when clean. */
  const scanBody = (a: SnapshotArtifact): ScanFinding[] => {
    if (scan === undefined || scanStatus === undefined) return [];
    const findings = [...scan(a.body)];
    scanStatus.scanned++;
    report.scanned = scanStatus.scanned;
    if (findings.length > 0) scanStatus.withheld.push({ path: a.path, findings });
    else cleared.add(a.path);
    return findings;
  };

  /**
   * Upload what of `inWave` the bucket does not already hold, counting the
   * rest. `gen` is only consulted for the manifest, which never reaches here
   * through a stream, so a streamed batch can be uploaded before the pass's
   * generation is known.
   */
  const uploadWave = async (
    inWave: SnapshotArtifact[],
    wave: WaveName,
    gen: string,
  ): Promise<{ path: string; error: unknown }[]> => {
    // Stable start order: by path, except the mutable wave whose order is the
    // whole safety property (live.json, then manifest.json).
    inWave.sort((x, y) => (wave === "mutable" ? mutableRank(x.path) - mutableRank(y.path) : x.path < y.path ? -1 : x.path > y.path ? 1 : 0));

    const todo = inWave.filter((a) => needsPut(a.path, () => hashOf(a), state, gen));
    report.unchanged += inWave.length - todo.length;

    const { failed } = await pooled(
      todo,
      wave === "mutable" ? 1 : concurrency,
      async (a) => {
        if (!cleared.has(a.path)) {
          const findings = scanBody(a);
          if (findings.length > 0) {
            log(`publish: ${a.path} ${new SecretScanHit(findings).message}`);
            throw new SecretScanHit(findings);
          }
        }
        await store.put(a.path, a.body, { contentType: a.contentType, cacheControl: a.cacheControl });
        const c = classifyPath(a.path);
        if (c.kind === "trace") {
          state.traceSegs[c.seg] = segRunsAdd(state.traceSegs[c.seg] ?? [], c.t0);
          report.put.push(a.path);
          report.bytes += Buffer.byteLength(a.body, "utf8");
          return;
        }
        state.uploaded[a.path] = hashOf(a);
        // A content-addressed key comes back whenever its content does, so a
        // key we just wrote may still be queued from a delete that failed
        // passes ago. That retry would now delete a live object out from under
        // the manifest this pass is about to flip: having re-PUT it, we want it.
        const queued = state.pendingDeletes.indexOf(a.path);
        if (queued !== -1) state.pendingDeletes.splice(queued, 1);
        report.put.push(a.path);
        report.bytes += Buffer.byteLength(a.body, "utf8");
      },
      wave === "mutable",
    );
    return failed.map(({ item, error }) => ({ path: item.path, error }));
  };

  /**
   * Upload the clip files the bucket does not hold yet, by key alone (the key
   * carries the file's hash). Each is streamed from disk, and refused when its
   * size or mtime moved since the renderer hashed it: the object would not be
   * what its key says, and the next pass hashes it again.
   */
  const uploadMedia = async (media: readonly MediaArtifact[]): Promise<{ path: string; error: unknown }[]> => {
    const todo = [...media].sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0)).filter((m) => needsPut(m.path, () => m.hash, state, ""));
    report.unchanged += media.length - todo.length;
    const same = (m: MediaArtifact): void => {
      const st = statSync(m.file);
      if (st.size !== m.size || st.mtimeMs !== m.mtimeMs) throw new Error(`${m.file} changed since it was hashed`);
    };
    const { failed } = await pooled(todo, concurrency, async (m) => {
      same(m);
      await store.put(m.path, Bun.file(m.file), { contentType: m.contentType, cacheControl: m.cacheControl });
      same(m);
      state.uploaded[m.path] = m.hash;
      const queued = state.pendingDeletes.indexOf(m.path);
      if (queued !== -1) state.pendingDeletes.splice(queued, 1);
      report.put.push(m.path);
      report.bytes += m.size;
    });
    return failed.map(({ item, error }) => ({ path: item.path, error }));
  };
  /** Every clip key this pass names, streamed or returned, in order: registered with the flip. */
  const passMedia: string[] = [];
  /** Validate clip keys and claim them; a held-back run's are claimed but not named (`passMedia`). */
  const claimMedia = (media: readonly MediaArtifact[], name = true): void => {
    for (const m of media) {
      if (classifyPath(m.path).kind !== "clip") throw new Error(`publish: ${m.path} was handed over as a clip but is not a clip key`);
      if (seen.has(m.path)) throw new Error(`publish: two artifacts claim the key ${m.path}`);
      seen.add(m.path);
      if (name) passMedia.push(m.path);
    }
  };

  // Every key the pass has claimed, streamed or returned: the duplicate check
  // spans both halves. Keys only — the bodies behind them are long gone.
  const seen = new Set<string>();
  // `(runId, version)` pairs seen in the stream, in order and deduplicated;
  // registered with the flip alongside the result's own, if it flips.
  const streamedRuns: [string, string][] = [];
  const streamedRunKeys = new Set<string>();
  // Failures are collected rather than thrown, so a batch that could not be
  // uploaded does not stop the rest of the tree from being attempted — which is
  // what the single-array run wave has always done.
  const streamedFailures: { path: string; error: unknown }[] = [];

  /** Every run version held back this pass, as `v1/run/<id>/<version>/`: no body the flip writes may name one. */
  const heldBackPrefixes: string[] = [];
  const takePair = (runId: string, version: string): void => {
    const pair = `${runId} ${version}`;
    if (streamedRunKeys.has(pair)) return;
    streamedRunKeys.add(pair);
    streamedRuns.push([runId, version]);
  };

  /**
   * Scan each run's new objects in the batch before any is written, and hold
   * back every run with a finding (`HeldBackRun`). Only what the pass would
   * write is read, as everywhere: an object an earlier pass wrote was scanned
   * then. A held-back run's other objects are not written either, so a run
   * that keeps tripping the scan costs a re-render and a re-scan each pass and
   * no PUT, and what an earlier failed pass did write of that version is
   * surplus to the next flip's prune.
   */
  const holdBack = (artifacts: readonly SnapshotArtifact[], versions: ReadonlyMap<string, string>): HeldBackRun[] => {
    if (scan === undefined || scanStatus === undefined) return [];
    const hits = new Map<string, { path: string; findings: ScanFinding[] }[]>();
    for (const a of artifacts) {
      const c = classifyPath(a.path);
      if ((c.kind !== "run" && c.kind !== "trace") || !needsPut(a.path, () => hashOf(a), state, "")) continue;
      const findings = scanBody(a);
      if (findings.length > 0) hits.set(c.runId, [...(hits.get(c.runId) ?? []), { path: a.path, findings }]);
    }
    const out: HeldBackRun[] = [];
    for (const [runId, withheld] of hits) {
      const version = versions.get(runId) ?? "(trace windows only)";
      const previous = previousVersion(state, runId);
      out.push({ runId, version, previous });
      scanStatus.heldBack.push({ runId, version, kept: previous });
      (report.heldBack ??= []).push(runId);
      // The version kept is in the bucket, and may well be named.
      if (version !== previous) heldBackPrefixes.push(`${RUN_PREFIX}${runId}/${version}/`);
      const what = withheld.map((w) => `${w.path.slice(w.path.lastIndexOf("/") + 1)}: ${describeFindings(w.findings)}`).join("; ");
      log(
        `publish: run ${runId} held back at ${previous ?? "nothing (never published)"} — its new version ${version} is withheld by the secret scan (${what}); the rest of the pass goes on`,
      );
    }
    return out;
  };

  const sink: RunSink = async (batch, media = []) => {
    const artifacts = [...batch];
    // Each run's new version in the batch, by run.
    const versions = new Map<string, string>();
    for (const a of artifacts) {
      const c = classifyPath(a.path);
      // A run's trace segments stream with it, and are no version of it.
      if (c.kind === "trace") continue;
      // Anything else in the stream would be written before the flip decided it
      // should be — an aggregate out of its wave, or the manifest itself.
      if (c.kind !== "run") throw new Error(`publish: ${a.path} was streamed as a per-run artifact but is not one`);
      versions.set(c.runId, c.version);
    }
    const media0 = [...media];
    claimMedia(media0, false);
    assertArtifacts(artifacts, seen);
    const held = holdBack(artifacts, versions);
    const heldIds = new Set(held.map((h) => h.runId));
    const kept = (path: string): boolean => {
      const c = classifyPath(path);
      return !((c.kind === "run" || c.kind === "trace" || c.kind === "clip") && heldIds.has(c.runId));
    };
    // The clips first: the run objects beside them (its `clips.json`) name them.
    const keptMedia = media0.filter((m) => kept(m.path));
    passMedia.push(...keptMedia.map((m) => m.path));
    streamedFailures.push(...(await uploadMedia(keptMedia)));
    for (const [runId, version] of versions) {
      if (!heldIds.has(runId)) takePair(runId, version);
    }
    // The version the manifest keeps naming, for the keep window: kept, and
    // its history collapsed to it once the flip names it twice (`settleRun`).
    for (const h of held) if (h.previous !== null) takePair(h.runId, h.previous);
    const keptArtifacts = artifacts.filter((a) => kept(a.path));
    // With a delay, a window waits with its pass (`delayMs`): its key is its window.
    if (holding) heldTraces.push(...keptArtifacts.filter((a) => classifyPath(a.path).kind === "trace"));
    const upload = holding ? keptArtifacts.filter((a) => classifyPath(a.path).kind !== "trace") : keptArtifacts;
    streamedFailures.push(...(await uploadWave(upload, "run", "")));
    return held;
  };

  /**
   * Record a flip the bucket now shows: the generation, the versions it names
   * for the keep windows, the withdrawals and the prune. Without a delay, this
   * pass's own, straight after its mutable wave; with one, each held pass's
   * as it is written, with what the passes still held name kept from the prune.
   */
  const flip = async (
    gen: string,
    runPairs: readonly [string, string][],
    snap: readonly string[],
    withdrawn: readonly string[],
    media: readonly string[],
    stillHeld: readonly HeldPass[] = [],
  ): Promise<void> => {
    report.flipped = true;
    recordGen(state, gen, now());
    for (const path of media) settleClip(state, path);
    for (const path of snap) {
      const c = classifyPath(path);
      if (c.kind === "snap") registerVersion(state.snapVersions, c.name, c.version);
    }
    for (const [runId, version] of runPairs) settleRun(state, runId, version);
    // After the flip, like the prune: the manifest now in the bucket names none
    // of these runs, so nothing a current reader follows is deleted. Not gated on
    // `prune`, which skips the housekeeping; this is what keeps them unpublished.
    const withdrawals = planWithdraw(state, withdrawn);
    if (withdrawals.length > 0) log(`publish: withdrawing ${withdrawals.length} object(s) of ${withdrawn.length} run(s) that are never published`);
    await runPrune(
      store,
      state,
      report,
      { keepGens: opts.keepGens, keepRunVersions: opts.keepRunVersions },
      concurrency,
      log,
      withdrawals,
      opts.prune !== false,
      heldNames(stillHeld),
    );
  };

  /**
   * Write every held pass due by `until`, oldest first: its trace windows,
   * then its mutable files (live.json, nearby.json, the manifest last), then
   * its flip. A failure leaves it held, and what did land is recorded, so the
   * next pass retries only the rest.
   */
  const release = async (until: number): Promise<void> => {
    while (state.held !== undefined && state.held.length > 0 && state.held[0]!.due <= until) {
      const h = state.held[0]!;
      // Each held pass carries its own body under a shared key: hashed afresh.
      for (const a of [...h.traces, ...h.mutable]) hashes.delete(a.path);
      const traceFailed = await uploadWave([...h.traces], "run", h.gen);
      if (traceFailed.length > 0) throw new PublishError("run", traceFailed);
      const mutableFailed = await uploadWave([...h.mutable], "mutable", h.gen);
      // And forgotten again: the next body under the key is another pass's.
      for (const a of [...h.traces, ...h.mutable]) hashes.delete(a.path);
      if (mutableFailed.length > 0) throw new PublishError("mutable", mutableFailed);
      state.held.shift();
      const rest = state.held;
      if (rest.length === 0) delete state.held;
      await flip(h.gen, h.runPairs, h.snap, h.withdrawn, h.media ?? [], rest);
    }
  };

  // Passes a delay held, when the delay has since been turned off: shown now,
  // oldest first, so this pass's newer flip lands after them.
  if (!holding && state.held !== undefined) await release(Number.POSITIVE_INFINITY);

  const result = await render(sink, {
    traceSegment: (runId, t0) => hasTraceSegment(state, runId, t0) || heldTrace(state, runId, t0),
    object: (path) => state.uploaded[path] !== undefined,
    version: (runId) => previousVersion(state, runId),
  });
  report.gen = result.gen;
  for (const f of result.failedRuns ?? []) {
    log(`publish: run ${f.runId} failed to render (${f.why}) — ${f.kept === null ? "left out: nothing of it was published before" : `kept at its published version ${f.kept}`}; the rest of the pass goes on`);
  }
  assertResult(result, seen);
  claimMedia(result.media ?? []);
  streamedFailures.push(...(await uploadMedia(result.media ?? [])));
  if (streamedFailures.length > 0) throw new PublishError("run", streamedFailures);
  /*
   * What a skipped run's row names is this flip's as much as what streamed.
   * An earlier pass may have written it and then failed before its flip, so
   * nothing in the keep windows covers it yet: left out here, the flip would
   * name it and its own prune would delete it as surplus.
   */
  const missing: { path: string; error: unknown }[] = [];
  const namedMedia = new Set(passMedia);
  for (const key of result.reused ?? []) {
    const c = classifyPath(key);
    if ((c.kind !== "run" && c.kind !== "clip") || state.uploaded[key] === undefined) {
      missing.push({ path: key, error: new Error("a skipped run names it, and the bucket does not hold it") });
    } else if (c.kind === "run") takePair(c.runId, c.version);
    else if (!namedMedia.has(key)) {
      namedMedia.add(key);
      passMedia.push(key);
    }
  }
  if (missing.length > 0) throw new PublishError("run", missing);
  // Fail closed on a renderer that did not re-point a held-back run's row:
  // nothing this pass flips may name a version that was never written.
  if (heldBackPrefixes.length > 0) {
    const naming = result.artifacts.filter((a) => waveOf(a.path) !== "run" && heldBackPrefixes.some((p) => a.body.includes(p)));
    if (naming.length > 0) {
      throw new PublishError(
        waveOf(naming[0]!.path),
        naming.map((a) => ({ path: a.path, error: new Error("names a run version the secret scan held back") })),
      );
    }
  }

  let heldMutable: SnapshotArtifact[] = [];
  for (const wave of WAVES) {
    let inWave = result.artifacts.filter((a) => waveOf(a.path) === wave);
    if (holding && wave === "run") {
      heldTraces.push(...inWave.filter((a) => classifyPath(a.path).kind === "trace"));
      inWave = inWave.filter((a) => classifyPath(a.path).kind !== "trace");
    }
    if (holding && wave === "mutable") {
      heldMutable = inWave;
      continue;
    }
    const failed = await uploadWave(inWave, wave, result.gen);
    if (failed.length > 0) throw new PublishError(wave, failed);
  }

  // The flip happened if the bucket's manifest now advertises this generation —
  // whether we wrote it this pass, or skipped it because it already did. The
  // skip is not a lesser outcome: pruning still proceeds, because the objects
  // the live manifest names are exactly the ones this pass just guaranteed.
  const manifest = result.artifacts.find((a) => a.path === MANIFEST_PATH);
  if (manifest === undefined) {
    log(`publish: gen ${result.gen} rendered no ${MANIFEST_PATH} — nothing was flipped and nothing was pruned`);
    return report;
  }
  // Registered with the flip, and for the same reason: history is
  // what flipped, not what was attempted. A pass that died before the flip must
  // not spend one of the `keepRunVersions` slots, or a run of failures would
  // push the version the live manifest still names out of the keep window and
  // the next prune would delete it. The accepted consequence is that objects a
  // never-flipped pass uploaded stay in `state.uploaded` — skipped rather than
  // re-PUT — while nothing indexes them as live, so the next flip's prune
  // treats them as surplus unless that flip names them. Bounded either way, and
  // deliberately not indexed: an inventory of unflipped uploads would be a
  // second history to keep correct for no gain.
  const runPairs = [...streamedRuns];
  const runPairSeen = new Set(streamedRunKeys);
  const snap: string[] = [];
  for (const a of result.artifacts) {
    const c = classifyPath(a.path);
    if (c.kind === "run") {
      // A run is four objects on one version, and this loop sees them one at
      // a time: the pair is taken once, or `settleRun` would read the second
      // object of a version as proof that the version had already been named.
      if (!runPairSeen.has(`${c.runId} ${c.version}`)) {
        runPairSeen.add(`${c.runId} ${c.version}`);
        runPairs.push([c.runId, c.version]);
      }
    } else if (c.kind === "snap") snap.push(a.path);
  }
  const withdrawn = [...(result.withdrawn ?? [])];
  if (!holding) {
    await flip(result.gen, runPairs, snap, withdrawn, passMedia);
    return report;
  }
  // Held: shown once it is `delayMs` old, by this pass or a later one.
  const at = now();
  state.held = [
    ...(state.held ?? []),
    {
      renderedAt: at,
      due: at + delayMs,
      gen: result.gen,
      mutable: heldMutable,
      traces: heldTraces,
      runPairs,
      snap,
      withdrawn,
      ...(passMedia.length > 0 ? { media: passMedia } : {}),
    },
  ];
  await release(at);
  report.held = state.held?.length ?? 0;
  return report;
}

/**
 * The version of a run the bucket shows, or will once the held passes are
 * out: the newest held pass's, else the last flip's. Null when there is none,
 * or when the state no longer holds its objects.
 */
function previousVersion(state: PublishState, runId: string): string | null {
  let version: string | undefined;
  for (const h of [...(state.held ?? [])].reverse()) {
    version = h.runPairs.find(([id]) => id === runId)?.[1];
    if (version !== undefined) break;
  }
  version ??= state.runVersions[runId]?.at(-1);
  if (version === undefined) return null;
  return state.uploaded[`${RUN_PREFIX}${runId}/${version}/detail.json`] === undefined ? null : version;
}

/** Whether a held pass carries a run's trace window, which the renderer then need not make again. */
function heldTrace(state: PublishState, runId: string, t0: number): boolean {
  if (state.held === undefined) return false;
  const path = traceSegmentPath(runId, t0);
  return state.held.some((h) => h.traces.some((a) => a.path === path));
}

/** What the passes still held name: kept from the prune until they are shown. */
interface HeldNames {
  snap: ReadonlySet<string>;
  /** `<run id> <version>`. */
  runs: ReadonlySet<string>;
  /** Clip keys. */
  media: ReadonlySet<string>;
}

function heldNames(held: readonly HeldPass[]): HeldNames | undefined {
  if (held.length === 0) return undefined;
  return {
    snap: new Set(held.flatMap((h) => h.snap)),
    runs: new Set(held.flatMap((h) => h.runPairs.map(([id, v]) => `${id} ${v}`))),
    media: new Set(held.flatMap((h) => h.media ?? [])),
  };
}

/**
 * Delete surplus objects, plus whatever failed to delete on an earlier pass,
 * plus `withdrawals` (`planWithdraw`). Never throws: the manifest is already
 * flipped, the public site is already correct, and a delete that fails is a
 * retry, not an incident. With `surplus` off (`prune: false`) only the
 * withdrawals and the retries are deleted.
 */
async function runPrune(
  store: ObjectStore,
  state: PublishState,
  report: PublishReport,
  limits: PruneLimits,
  concurrency: number,
  log: (line: string) => void,
  withdrawals: readonly string[] = [],
  surplus = true,
  held?: HeldNames,
): Promise<void> {
  /*
   * A pending delete that names a key this pass re-uploaded is dropped rather
   * than retried: the key is current again (`uploaded` is the record of that),
   * and retrying the delete would remove an object the manifest just
   * advertised. Rare — it needs a delete to have failed and the same content
   * to come back under the same key — but the failure mode is a torn
   * generation, so it is worth the one filter.
   */
  // With `surplus` off the housekeeping is left exactly as it was — no retry,
  // no trim — and only the withdrawals are deleted.
  const retries = surplus ? state.pendingDeletes.filter((p) => state.uploaded[p] === undefined) : [];
  const carried = surplus ? [] : state.pendingDeletes;
  if (surplus) state.pendingDeletes = retries;
  // Surplus by the keep windows, less what a held pass will name when it is shown.
  const keptForHeld = (path: string): boolean => {
    if (held === undefined) return false;
    const c = classifyPath(path);
    if (c.kind === "clip") return held.media.has(path);
    return c.kind === "snap" ? held.snap.has(path) : c.kind === "run" ? held.runs.has(`${c.runId} ${c.version}`) : false;
  };
  const surplusKeys = surplus ? planPrune(state, limits).filter((p) => !keptForHeld(p)) : [];
  const targets = [...new Set([...retries, ...withdrawals, ...surplusKeys])].sort();
  if (targets.length === 0) {
    if (surplus) trimHistory(state, limits);
    return;
  }

  const stillPending = new Set([...retries, ...carried]);
  const { ok, failed } = await pooled(targets, concurrency, async (path) => {
    await store.delete(path);
  });

  for (const path of ok) {
    delete state.uploaded[path];
    stillPending.delete(path);
    report.deleted.push(path);
  }
  for (const { item: path, error } of failed) {
    // Forgotten as uploaded either way: we no longer believe it is current.
    delete state.uploaded[path];
    stillPending.add(path);
    report.deleteFailures.push(path);
    log(`publish: could not delete ${path} (${errorText(error)}) — retrying next pass`);
  }

  let pending = [...stillPending].sort();
  if (pending.length > PENDING_DELETE_CAP) {
    const dropped = pending.length - PENDING_DELETE_CAP;
    pending = pending.slice(-PENDING_DELETE_CAP);
    log(`publish: ${dropped} object(s) have failed to delete for too long and are being forgotten — they stay in the bucket`);
  }
  state.pendingDeletes = pending;
  report.deleted.sort();
  report.deleteFailures.sort();
  if (surplus) trimHistory(state, limits);
}

/** The one line a pass is worth in a log. */
export function describeReport(report: PublishReport): string {
  const parts = [`${report.put.length} put`, `${(report.bytes / 1024).toFixed(1)} KiB`, `${report.unchanged} unchanged`];
  if (report.scanned !== undefined && report.heldBack !== undefined) {
    parts.push(`${report.scanned} scanned, ${report.heldBack.length} run(s) held back by the secret scan`);
  } else if (report.scanned !== undefined) parts.push(`${report.scanned} scanned clean`);
  if (report.deleted.length > 0) parts.push(`${report.deleted.length} pruned`);
  if (report.deleteFailures.length > 0) parts.push(`${report.deleteFailures.length} deletes deferred`);
  parts.push(report.flipped ? "manifest flipped" : "no flip");
  if (report.held !== undefined) parts.push(`${report.held} held`);
  return `publish: gen ${report.gen} — ${parts.join(", ")}`;
}

// ----------------------------------------------------------------------- loop

/** How the loop reaches its state file. Swapped for memory in tests. */
export interface StateIo {
  load(path: string, log: (line: string) => void): PublishState;
  save(path: string, state: PublishState): void;
}

export const fsStateIo: StateIo = { load: loadState, save: saveState };

export interface PublishLoopOptions extends PublishOptions {
  intervalMs?: number;
  /** One pass and return — backfill, smoke tests, cron-shaped invocations. */
  once?: boolean;
  signal?: AbortSignal;
  /** Injectable so tests do not wait on wall-clock time. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  io?: StateIo;
}

export interface PublishLoopSummary {
  passes: number;
  published: number;
  failed: number;
  lastGen?: string;
}

/** A sleep that a shutdown can cut short. */
function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted === true || ms <= 0) return resolve();
    let timer: ReturnType<typeof setTimeout>;
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * Render → publish → sleep, forever.
 *
 * A pass that throws is logged and the loop continues: transient S3 and network
 * errors are the expected weather for a publisher, and the design already makes
 * a failed pass harmless (the previous generation stays whole, and the next
 * pass re-PUTs only what is missing). The state is persisted after every pass,
 * failures included, because that partial progress is what makes the retry
 * cheap. Only an abort ends the loop.
 */
export async function publishLoop(
  render: PassRenderer,
  store: ObjectStore,
  statePath: string,
  opts: PublishLoopOptions = {},
): Promise<PublishLoopSummary> {
  const { intervalMs = 60_000, once = false, signal, io = fsStateIo, sleep = sleepMs, ...publishOpts } = opts;
  const log = opts.log ?? ((line: string): void => console.log(line));

  const state = io.load(statePath, log);
  const summary: PublishLoopSummary = { passes: 0, published: 0, failed: 0 };

  while (signal?.aborted !== true) {
    summary.passes++;
    try {
      const report = await publishPass(render, store, state, { ...publishOpts, log });
      summary.published++;
      summary.lastGen = report.gen;
      log(describeReport(report));
    } catch (e) {
      summary.failed++;
      log(`publish: pass ${summary.passes} failed — ${errorText(e)}`);
    }
    try {
      io.save(statePath, state);
    } catch (e) {
      // Losing the state costs redundant uploads next pass, not correctness.
      log(`publish: could not write ${statePath} (${errorText(e)}) — the next pass will re-upload more than it needs to`);
    }
    if (once) break;
    await sleep(intervalMs, signal);
  }
  return summary;
}
