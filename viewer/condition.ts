/**
 * The condition a run was played under, and the one key that names it.
 *
 * A ladder row is one condition (operator, 2026-11-14): the harness series,
 * the episode, the harness, the reasoning effort, whether the reference wiki
 * was served, the compaction window, the agent loop and its `yield` tool; and
 * what is being tested, its subject kind and a local build's `serving`
 * (operator, 2026-11-14, `runner/src/serving.ts`); and the files a probe
 * run's workspace started with, its `seed`. Two runs that differ in any
 * of these are two rows, never one. The prompt hash is deliberately not in the
 * key: every in-series prompt patch moves it, the series already absorbs
 * those, and a fix commit does not restart evidence (docs/METHODOLOGY.md,
 * "Fixed harness, frozen per version"). Nor is the requested routing: it is
 * stamped on every run and keys the tuple, but runs on any provider share a
 * row and a chart (operator, 2026-11-16), so a model is one entry per effort
 * and window however it was routed.
 *
 * The key is read off the stamped tuple and never recomputed: an absent field
 * reads as its default, which is what an absent field has always meant on the
 * tuple (`runner/src/comparability.ts` keeps every default absent so old
 * tuples stay byte-identical): the snippet loop, no `yield`, the wiki served
 * and the CLI's own window.
 *
 * A *chart group* is coarser: the dimensions on which METHODOLOGY says runs do
 * not share a chart at all. Effort and the compaction window are comparable
 * rows on one chart ("`opus at low` and `opus at high` are two comparable
 * rows", "a recorded run dimension like effort"), and so is the harness, a
 * tag on every row; routing does not even separate rows (above). The loop
 * and the wiki are the boundaries.
 *
 * Import-free on purpose, like `lineage.ts`: the dashboard derives a row's
 * condition with these same functions when a viewer predates the field.
 */

/** What a reader labels a run's condition with, beside the key. Public. */
export interface RunCondition {
  /**
   * Equal ids are one condition. Opaque: the private viewer's id spells the
   * whole key, and the public projection renumbers it per response.
   */
  id: string;
  /** The agent loop: the program loop, or the persistent-snippet loop it replaced. */
  loop: "program" | "snippet";
  /** Whether the program loop offered its `yield` tool. */
  yield: boolean;
  /**
   * False only when the request let the aggregator fall back to any backend
   * (`routing.allowFallbacks`), as an OpenCode Go run always does. A run with
   * no routing to state (a CLI, a direct provider) is served by one backend.
   * A fact about the run, not part of the key: runs of either routing share
   * an id, a row and a chart (operator, 2026-11-16).
   */
  pinned: boolean;
  /** False when the run had no reference wiki (`wiki: false`). */
  wiki: boolean;
  /**
   * What is being tested: `hosted`, `local` or `external`. Stamped since
   * the field existed; derived from the platform for a run before it, at
   * read time and never written back.
   */
  subject: "hosted" | "local" | "external";
  /** A local build's weights, quantisation and runtime, as stamped; absent on any other run. */
  serving?: { weights: string; quant: string; runtime: string };
  /** The agent an external run declared, as stamped; absent on every run of ours. */
  agent?: { name: string | null; version: string | null };
  /** The files a probe run's workspace started with, by id and the head of their hash; absent on every run that started empty. */
  seed?: { id: string; hash12: string };
}

/** The stamped tuple, as far as the key reads it. Every field as it is stored. */
export interface ConditionTuple {
  effort?: string | null;
  routing?: { allowFallbacks?: boolean } & Record<string, unknown>;
  wiki?: boolean;
  compactWindow?: string | null;
  loop?: string;
  yield?: boolean;
  serving?: { weights: string; quant: string; runtime: string };
  subject?: string;
  agent?: { name: string | null; version: string | null };
  seed?: { id: string; hash: string };
}

/** A run's facts the key is made of: its tuple, and the four the reader already holds apart from it. */
export interface ConditionFacts {
  series: string | null;
  episode: string | null;
  harness: string | null;
  tuple: ConditionTuple | null;
  /** The run's platform (`platform.ts`), for the subject of a run stamped before the field: `local` is a local build. */
  platform?: string | null;
}

/** The subject kind: the stamp, else `local` off a local platform, else `hosted`. */
function subjectOf(f: ConditionFacts): RunCondition["subject"] {
  const stamped = f.tuple?.subject;
  if (stamped === "local" || stamped === "external" || stamped === "hosted") return stamped;
  if (f.harness === "external") return "external";
  return f.platform === "local" ? "local" : "hosted";
}

/** Keys sorted at every depth, so two equal blocks spell one string. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** The condition key: one string per condition, equal exactly when every dimension is. */
export function conditionKey(f: ConditionFacts): string {
  const t = f.tuple ?? {};
  return canonical({
    series: f.series,
    episode: f.episode,
    harness: f.harness,
    effort: t.effort ?? null,
    wiki: t.wiki !== false,
    compactWindow: t.compactWindow ?? null,
    loop: t.loop === "program" ? "program" : "snippet",
    yield: t.yield === true,
    subject: subjectOf(f),
    serving: t.serving ?? null,
    agent: t.agent ?? null,
    // Absent, not null, on a run that started empty: the key of every such run stays as it was.
    seed: t.seed !== undefined ? { id: t.seed.id, hash: t.seed.hash } : undefined,
  });
}

/** A run's condition, with the key as its id. */
export function conditionOf(f: ConditionFacts): RunCondition {
  const t = f.tuple ?? {};
  return {
    id: conditionKey(f),
    loop: t.loop === "program" ? "program" : "snippet",
    yield: t.yield === true,
    pinned: t.routing?.allowFallbacks !== true,
    wiki: t.wiki !== false,
    subject: subjectOf(f),
    ...(t.serving !== undefined ? { serving: { weights: t.serving.weights, quant: t.serving.quant, runtime: t.serving.runtime } } : {}),
    ...(t.agent !== undefined ? { agent: { name: t.agent.name, version: t.agent.version } } : {}),
    ...(t.seed !== undefined ? { seed: { id: t.seed.id, hash12: t.seed.hash.slice(0, 12) } } : {}),
  };
}

/** One set of conditions that may share a chart. */
export interface ChartGroup {
  /** Stable and URL-safe: `snippet`, `program`, `snippet-nowiki`, `external`. */
  id: string;
  /** What the page prints for it. */
  label: string;
}

/**
 * The chart a condition belongs on. An external agent's runs are a group of
 * their own whatever their other dimensions: their conditions are declared and
 * partial, and they are never ranked with ours (operator, 2026-11-14).
 */
export function chartGroupOf(c: Pick<RunCondition, "loop" | "wiki"> & Partial<Pick<RunCondition, "subject">>): ChartGroup {
  if (c.subject === "external") return { id: "external", label: "external agents" };
  const id = [c.loop, ...(c.wiki ? [] : ["nowiki"])].join("-");
  const label = [`${c.loop} loop`, ...(c.wiki ? [] : ["no wiki"])].join(" · ");
  return { id, label };
}

/**
 * The chart group an id names today. Routing was a chart boundary until
 * 2026-11-16, so a link may still carry `snippet-unpinned` or
 * `program-unpinned-nowiki`: it names the same loop and wiki without the
 * routing.
 */
export function currentChartGroupId(id: string): string {
  return id
    .split("-")
    .filter((part) => part !== "unpinned")
    .join("-");
}
