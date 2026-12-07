/**
 * The nine tools, defined once and dispatched from two places: the MCP
 * server (external model drives them over stdio) and the agent loop (the
 * OpenAI-compatible adapter drives them in-process).
 *
 * Five are the stack's core tools (`@wrathbench/mcp`'s `coreTools`: the
 * snippet, the event and state views, the scratchpad pair), rendered here the
 * benchmark's way — its event line, its HUD, its ambient opcodes and, on a
 * driver that asks for it, the snippet delta. Four are the benchmark's own:
 * `search_reference` over the wiki bundle, and `reflect`, `log_status` and
 * `read_log` over the episodic log. All nine go through the stack's one
 * dispatcher (`ToolSet`), in the order they are served.
 */

import { z } from "zod";
import type { Database } from "bun:sqlite";
import {
  appendPendingActionHints as appendPending,
  coreTools,
  isVerbatimTool,
  programEditScratchpad,
  programTools,
  toolCallCount,
  ToolSet,
  type CallOrigin,
  type CoreToolContext,
  type CoreToolRender,
  type ToolDef,
  type ToolProgram,
  type ToolResult,
  type ToolSpec,
} from "@wrathbench/mcp/tools";
import { fanoutTools, type FanoutSurface } from "@wrathbench/mcp/fanout";
import { WRATHBENCH_FANOUT_RENDER } from "./fanout-wording";
import { parseIdQuery, searchReference } from "@wrathbench/wiki/search";
import { bundleHasIds } from "@wrathbench/wiki/bundle";
import { formatEventLine, formatStateSummary, isAmbientEvent, type SnapshotLike } from "./context";
import {
  EPISODIC_ORDERS,
  EPISODIC_PAGE_DEFAULT,
  EPISODIC_PAGE_MAX,
  type EpisodicEntry,
  type EpisodicLog,
  type EpisodicQuery,
} from "./episodic";
import { READ_LOG_CLOSED, restingOf, taxiFlightOf, type ReflectGate } from "./reflect";
import type { SandboxHost } from "./sandbox/host";
import { renderSnippetDelta } from "./sandbox/snippet-delta";

export {
  ACTION_HINT_RENDER,
  parseToolArgsText,
  renderActionHints,
  stripTrailingCommas,
} from "@wrathbench/mcp/tools";
export type { CallOrigin, ToolDef, ToolResult } from "@wrathbench/mcp/tools";

/**
 * The one sentence of the `search_reference` description that depends on the
 * run's `wikiCoords` dimension. Model-agnostic and fixed per
 * value, so a model never searches for numbers a names-first run withholds,
 * and a coords run is told what the numbers are (reference notes, not a
 * live observation).
 */
export const WIKI_COORDS_SENTENCE = {
  withheld:
    "This run serves no coordinates: results name places, zones and NPCs but carry no map x/y, so do not search for numbers — find things by name, by asking NPCs, and by looking.",
  served:
    "Some hits carry wiki-recorded coordinates (zone plus map x/y); these are reference notes from the wiki page, not a live observation and not proof anything is at that spot now.",
} as const;

/**
 * The standing era sentence on `search_reference`, fixed for every run.
 *
 * The bundle is built from the Wrath-era revisions of a 2020 dump and drops
 * what it can identify as later, so the tool no longer warns about
 * labels in the result text — there are none. What it still cannot catch is a
 * 2010 page describing an announced expansion without naming it, which is why
 * "prefer what you can observe in game" stays.
 */
export const WIKI_ERA_SENTENCE =
  "The reference bundle is a snapshot of the wiki from the Wrath of the Lich King era (patch 3.3.5a) and describes this world, so prefer what you can observe in game.";

export interface ToolContext extends CoreToolContext {
  sandbox: SandboxHost;
  /** Wiki bundle; absent means search_reference reports unavailability. */
  wiki?: Database | undefined;
  /**
   * Whether search_reference serves wiki-recorded coordinates.
   * Absent reads as false: names-first is the default everywhere.
   */
  wikiCoords?: boolean | undefined;
  /**
   * Whether this run has `search_reference` at all (`config.wiki`). Absent
   * reads as true. False is a run configured without the reference surface, so
   * the tool is not offered and calling it answers as an unknown tool —
   * distinct from `wiki` above being undefined, which is the bundle failing to
   * load on a run that does have the tool.
   */
  wikiSearch?: boolean | undefined;
  /**
   * The episode's reflection gate. Required, not optional: every dispatcher
   * builds one context per episode, and a missing gate would leave `reflect`
   * with a silent no-gate branch that behaves differently per driver.
   */
  reflect: ReflectGate;
  /** The run's append-only episodic log (`log_status` / `read_log`). */
  episodic: EpisodicLog;
  /** Called with every episodic entry written, so the driver can log it. */
  onEpisodicEntry?: (entry: EpisodicEntry) => void;
  /**
   * The run's secret registry: the trajectory, which holds the lease secret
   * and every other value registered with it (`redact.ts`). Every result
   * `callTool` and `appendPendingActionHints` return has passed its `scrub`.
   */
  secrets: { scrub(text: string): string };
  /**
   * Whether a `run_snippet` result ends with what changed since the previous
   * one (`sandbox/snippet-delta.ts`). Set from the driver's registry entry
   * (`DriverEntry.snippetDelta`) by the scaffold adapters; absent reads as
   * false, which is the fixed loop's case: it rebuilds the HUD every turn.
   */
  snippetDelta?: boolean | undefined;
  /**
   * The model's program, on the program loop (`loop: "program"`): the
   * sandbox host's `program`, which the file and routine tools answer
   * through. Its presence is what serves the program loop's tools.
   */
  program?: ToolProgram | undefined;
  /**
   * The `yield` tool's sleep, on a program-loop run with `yield`: held open
   * until a wake or `seconds`, answering the wake block (`wake.ts`). Its
   * presence is what serves the tool.
   */
  yieldWake?: ((seconds: number) => Promise<string>) | undefined;
  /**
   * On a `wakeOnResult` arm only (`RunConfig.wakeOnResult`, a probe
   * campaign's): asked as each tool result is returned, it answers the wake
   * block of the reasons pending while the model is awake, taken as a sleep
   * takes them, or null when none is (`ProgramWake.atResult`). The block
   * goes at the result's foot, after any hint. Absent on every other run,
   * whose results are untouched.
   */
  resultWake?: ((tool?: string) => Promise<string | null>) | undefined;
  /** Called after a routine tool answered, with its text: its routine lines are the model's news of every routine's state. */
  onRoutinesShown?: ((text: string) => void) | undefined;
}

/**
 * The snippet delta block, or undefined when nothing changed. Never throws: a
 * drain that fails (the sandbox mid-restart, a child not answering in time)
 * reads as nothing changed, since the delta must never cost the model the
 * result it asked for.
 */
async function drainSnippetDelta(ctx: ToolContext): Promise<string | undefined> {
  try {
    const d = await ctx.sandbox.snippetDelta();
    return d === null ? undefined : renderSnippetDelta(d);
  } catch {
    return undefined;
  }
}

/** How the benchmark renders the core tools (docs/METHODOLOGY.md, "Context policy"). */
const RENDER: CoreToolRender<ToolContext> = {
  eventLine: formatEventLine,
  isAmbient: isAmbientEvent,
  stateSummary: (snapshot, o) => formatStateSummary(snapshot as SnapshotLike, o),
  afterSnippet: (ctx) => (ctx.snippetDelta === true ? drainSnippetDelta(ctx) : Promise.resolve(undefined)),
};

/** The core tools as the benchmark renders them. */
const CORE = coreTools<ToolContext>(RENDER);

/**
 * Per-episode memory of what has already been searched.
 *
 * laguna issued 11 searches and nemotron 13 near-identical ones inside a single
 * episode, reading the same list each time as if it were new.
 * The memo says so in the result: same query, this many tool calls ago, and
 * whether anything actually changed.
 *
 * Keyed on the ToolContext, which is constructed once per episode by the loop,
 * the claude driver and the MCP server alike — so this state lives exactly as
 * long as the episode and is never written to disk. A restarted episode starts
 * with an empty memo, which is the honest thing: the model's context restarted
 * with it. Elapsed activity is the dispatcher's own count of tool calls
 * (`toolCallCount`), every tool counted.
 */
interface SearchMemoEntry {
  /** Tool-call ordinal of the last time this query was asked. */
  at: number;
  /** How many times it has been asked this episode. */
  count: number;
  /** Top titles it returned, for the "did anything change" comparison. */
  titles: string[];
}

const SEARCHES = new WeakMap<ToolContext, Map<string, SearchMemoEntry>>();

function searchesOf(ctx: ToolContext): Map<string, SearchMemoEntry> {
  let searches = SEARCHES.get(ctx);
  if (searches === undefined) {
    searches = new Map();
    SEARCHES.set(ctx, searches);
  }
  return searches;
}

/** Case, punctuation and whitespace are not what makes two searches different. */
function normalizeSearchQuery(query: string): string {
  return query
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** How many titles the memo remembers and quotes back. */
const MEMO_TITLES = 3;

/**
 * The repeat note, or undefined the first time a query is asked. Records the
 * new result either way. A signal, not a lecture: at most two lines.
 */
function searchRepeatNote(ctx: ToolContext, query: string, titles: string[]): string | undefined {
  const searches = searchesOf(ctx);
  const calls = toolCallCount(ctx);
  const key = normalizeSearchQuery(query);
  const top = titles.slice(0, MEMO_TITLES);
  const previous = searches.get(key);
  searches.set(key, {
    at: calls,
    count: (previous?.count ?? 0) + 1,
    titles: top,
  });
  if (previous === undefined) return undefined;
  const ago = Math.max(0, calls - previous.at);
  const times = previous.count === 1 ? "" : ` (${previous.count + 1} times this episode)`;
  const head =
    `note: you already ran this search ${ago} tool call${ago === 1 ? "" : "s"} ago${times}.`;
  const same =
    previous.titles.length === top.length && previous.titles.every((t, i) => t === top[i]);
  const list = (ts: string[]): string => (ts.length === 0 ? "(no results)" : ts.join("; "));
  return same
    ? `${head} Same top results: ${list(top)}.`
    : `${head} The results changed — then: ${list(previous.titles)}; now: ${list(top)}.`;
}

const searchReferenceTool: ToolSpec<ToolContext> = {
  def: {
    name: "search_reference",
    description:
      "Full-text search over the game reference wiki (quests, NPCs, zones, items, mechanics). Query with a page title or a few keywords, not a sentence. " +
      "A quest page's result leads with what its infobox states — which NPC starts the quest and which NPC it is turned in to; these are often different NPCs, and when the page does not state an ender the line says so rather than implying the giver. " +
      WIKI_ERA_SENTENCE +
      " " +
      WIKI_COORDS_SENTENCE.withheld,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Title or keywords, e.g. 'Northshire quests'." },
        limit: { type: "integer", minimum: 1, maximum: 20, description: "Max results. Default 8." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  schema: z.strictObject({
    query: z.string().min(1),
    limit: z.coerce
      .number()
      .transform((n) => Math.min(20, Math.max(1, Math.round(n))))
      .default(8),
  }),
  help: "search_reference expects { query: string, limit?: number } — title or keywords, and max results 1-20 (default 8).",
  aliases: { q: "query" },
  // A run configured without the reference wiki (`wiki: false`, issue #61)
  // is not served the tool, and a call to it answers as an unknown tool.
  enabled: (ctx) => ctx.wikiSearch !== false,
  run: async (ctx, args) => {
    const { query, limit } = args as { query: string; limit: number };
    if (ctx.wiki === undefined) {
      return { text: "reference bundle unavailable (data/wiki/bundle.sqlite not found)", isError: true };
    }
    const hits = searchReference(ctx.wiki, query, { limit, coords: ctx.wikiCoords === true });
    const note = searchRepeatNote(ctx, query, hits.map((h) => h.title));
    const prefix = note === undefined ? "" : `${note}\n\n`;
    if (hits.length === 0) {
      // An id query the bundle cannot answer says why, rather than letting
      // the model read "no results" as "no such quest".
      const asked = parseIdQuery(query).ids;
      let why = "";
      if (asked.length > 0) {
        const named = asked
          .map((e) => `${e.kind === undefined ? "id" : `${e.kind} id`} ${e.id}`)
          .join(", ");
        why = bundleHasIds(ctx.wiki)
          ? ` (no page in the reference records ${named}; the wiki does not state an id for every entity, so this is not evidence that it does not exist)`
          : " (this reference bundle has no entity-id index — ids resolve only after it is rebuilt)";
      }
      return { text: `${prefix}no results${why}` };
    }
    return {
      text:
        prefix +
        hits
        .map((h) => {
          const via = h.redirectedFrom !== undefined ? ` (redirected from ${h.redirectedFrom})` : "";
          const coordLine =
            h.coords !== undefined && h.coords.length > 0
              ? `\nwiki coords (reference, not live): ${h.coords
                  .map((c) => `${c.zone !== undefined ? `${c.zone} ` : ""}(${c.x}, ${c.y})`)
                  .join("; ")}`
              : "";
          const idLine =
            h.matchedId !== undefined
              ? `\nmatched ${h.matchedId.kind} id ${h.matchedId.id}`
              : "";
          return `# ${h.title}${via}${idLine}\n${h.snippet}${coordLine}`;
        })
        .join("\n\n"),
    };
  },
};

const reflectTool: ToolSpec<ToolContext> = {
  def: {
    name: "reflect",
    description:
      "Spend this turn thinking instead of acting. Returns a fixed set of questions to review your own record against; " +
      "nothing is summarised for you and nothing is remembered unless you write it to the scratchpad. " +
      "Available only while your character is resting — the state summary shows `resting` when it applies — or in flight, and once per rest visit and once per flight.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  schema: z.strictObject({}).default({}),
  help: "reflect takes no parameters ({}).",
  run: async (ctx) => {
    // Sample the world first, exactly as `state_summary` does: the gate is
    // also fed by the context builder's own samples, but a model that walks
    // into an inn and reflects in the same turn should not have to wait for
    // the next tick to be believed.
    try {
      const snapshot = (await ctx.sandbox.stateSnapshot()) as SnapshotLike;
      ctx.reflect.note(restingOf(snapshot), taxiFlightOf(snapshot));
    } catch {
      // A sandbox mid-restart tells us nothing new; the gate keeps the last
      // reading it was fed, which is the honest state of the observation.
    }
    const answer = ctx.reflect.request();
    if (answer.isError === true) return answer;
    // The count only; the entries themselves come from `read_log`. Omitted
    // when the log is empty, and when this gate's window cannot open (the
    // standalone MCP server), so the line never points at a page the caller
    // would be refused.
    const n = ctx.reflect.isOpen ? ctx.episodic.count : 0;
    return n === 0
      ? answer
      : {
          text: `${answer.text}\n\n${n} status ${n === 1 ? "entry" : "entries"} in your episodic log; read them with read_log.`,
        };
  },
};

const logStatusTool: ToolSpec<ToolContext> = {
  def: {
    name: "log_status",
    description:
      "Append one short status entry — what you are doing and how it is going — to your episodic log. " +
      "The log is append-only: each entry is stamped with the turn, your level and your zone, and nothing can edit or remove it afterwards. " +
      "It is not the scratchpad. Entries are read back with read_log while reflecting.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "The entry text." },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  schema: z.strictObject({ text: z.string().min(1) }),
  help: "log_status expects { text: string } — one short status entry.",
  aliases: { content: "text", status: "text", entry: "text", note: "text" },
  run: async (ctx, args) => {
    const { text } = args as { text: string };
    const snapshot = (await ctx.sandbox.stateSnapshot().catch(() => null)) as SnapshotLike | null;
    const level = snapshot?.self?.level?.value;
    const zone = (snapshot?.self?.zone?.value as { name?: unknown } | undefined)?.name;
    // The stamps are the harness's observation, never the model's claim:
    // it supplies the text and nothing else.
    const entry = ctx.episodic.append({
      turn: ctx.turn(),
      ...(typeof level === "number" ? { level } : {}),
      ...(typeof zone === "string" ? { zone } : {}),
      text,
    });
    ctx.onEpisodicEntry?.(entry);
    return { text: `logged (entry ${ctx.episodic.count}, ${entry.text.length} chars)` };
  },
};

const readLogTool: ToolSpec<ToolContext> = {
  def: {
    name: "read_log",
    description:
      "Read your episodic log, newest first. Usable only while reflecting — see the reflect tool. " +
      'Filter by level range or zone; page with offset, or set order to "oldest" to start from the first entry. ' +
      `Returns "showing a-b of N" and one line per entry.`,
    inputSchema: {
      type: "object",
      properties: {
        order: { type: "string", enum: [...EPISODIC_ORDERS], description: "Which end to start from. Default newest." },
        offset: { type: "integer", minimum: 0, description: "Entries to skip from that end. Default 0." },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: EPISODIC_PAGE_MAX,
          description: `How many entries to return. Default ${EPISODIC_PAGE_DEFAULT}.`,
        },
        minLevel: { type: "integer", minimum: 1, description: "Only entries written at this level or above." },
        maxLevel: { type: "integer", minimum: 1, description: "Only entries written at this level or below." },
        zone: { type: "string", description: "Only entries whose zone name contains this text, ignoring case." },
      },
      additionalProperties: false,
    },
  },
  // Lenient by declaration, like `recent_events`: a clamped page is an answer,
  // and a validation error inside a reflection window costs a turn of it.
  // The order word is matched ignoring case and surrounding space, the one
  // deterministic repair; any other word is refused with the parameter help.
  // An empty zone filters nothing, so it reads as no filter.
  schema: z
    .strictObject({
      order: z
        .string()
        .transform((v) => v.trim().toLowerCase())
        .pipe(z.enum(EPISODIC_ORDERS))
        .default("newest"),
      offset: z.coerce
        .number()
        .transform((n) => Math.max(0, Math.round(n)))
        .default(0),
      limit: z.coerce
        .number()
        .transform((n) => Math.min(EPISODIC_PAGE_MAX, Math.max(1, Math.round(n))))
        .default(EPISODIC_PAGE_DEFAULT),
      minLevel: z.coerce
        .number()
        .transform((n) => Math.round(n))
        .optional(),
      maxLevel: z.coerce
        .number()
        .transform((n) => Math.round(n))
        .optional(),
      zone: z
        .string()
        .transform((v) => (v.trim().length > 0 ? v.trim() : undefined))
        .optional(),
    })
    .prefault({}),
  help:
    `read_log expects { order?: "newest" | "oldest", offset?: number, limit?: number, minLevel?: number, ` +
    `maxLevel?: number, zone?: string } — which end to start from (default newest), entries to skip from ` +
    `that end (default 0), how many to return (1-${EPISODIC_PAGE_MAX}, default ${EPISODIC_PAGE_DEFAULT}), ` +
    `an optional level range, and text the zone name must contain (ignoring case).`,
  aliases: { start: "offset", count: "limit", n: "limit" },
  run: async (ctx, args) => {
    if (!ctx.reflect.isOpen) return { text: READ_LOG_CLOSED, isError: true };
    return { text: ctx.episodic.page(args as EpisodicQuery) };
  },
};

// ------------------------------------------------------------ program loop

/** The longest a `yield` sleeps, and its default: five minutes (`WAKE_CAP_MS`). */
const YIELD_MAX_SECONDS = 300;

/**
 * `yield`: the program loop's sleep inside a turn (a `yield` arm only). The
 * call is held open until a wake or its `seconds`, and its result is the
 * wake block; the wake is the runner's, so the tool is too.
 */
const yieldTool: ToolSpec<ToolContext> = {
  def: {
    name: "yield",
    description:
      "Sleep until something wakes you: a routine ending, the first occurrence of a new error or refusal in your routines, a wake(reason) call, a death, a sandbox restart, a harness notice, or `seconds` passing (at most 300, the default). Your routines keep running while you sleep. Returns the [wake] block (why you woke and what your routines did meanwhile) and any harness notices since your last turn message.",
    inputSchema: {
      type: "object",
      properties: {
        seconds: { type: "number", minimum: 1, maximum: YIELD_MAX_SECONDS, description: `The longest to sleep, in seconds. At most ${YIELD_MAX_SECONDS}, the default.` },
      },
      additionalProperties: false,
    },
  },
  // Lenient like `recent_events`: a number out of range is clamped, not refused.
  schema: z
    .strictObject({
      seconds: z.coerce
        .number()
        .transform((n) => (Number.isFinite(n) ? Math.min(YIELD_MAX_SECONDS, Math.max(1, n)) : YIELD_MAX_SECONDS))
        .default(YIELD_MAX_SECONDS),
    })
    .prefault({}),
  help: `yield expects { seconds?: number } — the longest to sleep, 1-${YIELD_MAX_SECONDS} seconds (default ${YIELD_MAX_SECONDS}).`,
  aliases: { secs: "seconds", timeout: "seconds", maxSeconds: "seconds" },
  enabled: (ctx) => ctx.yieldWake !== undefined,
  run: async (ctx, args) => {
    if (ctx.yieldWake === undefined) return { text: "yield is not served on this run", isError: true };
    return { text: await ctx.yieldWake((args as { seconds: number }).seconds) };
  },
};

/** The program loop's context: the runner's, with the program the tools answer through. */
type ProgramContext = ToolContext & { program: ToolProgram };

/** The program loop's own tools (the stack's `programTools`), rendered the benchmark's way. */
const PROGRAM = programTools<ProgramContext>(RENDER as CoreToolRender<ProgramContext>);

/** A routine tool, telling the loop its answer showed every routine. */
function routineTool(spec: ToolSpec<ProgramContext>): ToolSpec<ProgramContext> {
  return {
    ...spec,
    run: async (ctx, args, origin) => {
      const res = await spec.run(ctx, args, origin);
      ctx.onRoutinesShown?.(res.text);
      return res;
    },
  };
}

/**
 * The program loop's tools, in the order the program prompt lists them: the
 * one-off `run_snippet`, the four file tools, the two routine tools, `yield`
 * on a `yield` arm, then the benchmark's others as the snippet loop serves
 * them. A fan-out run's list is `programFanoutToolList`.
 */
function programToolList(withYield: boolean): ToolSpec<ProgramContext>[] {
  return [
    PROGRAM.run_snippet,
    PROGRAM.read_file,
    PROGRAM.write_file,
    PROGRAM.edit_file,
    PROGRAM.delete_file,
    routineTool(PROGRAM.start_routine),
    routineTool(PROGRAM.stop_routine),
    ...(withYield ? [yieldTool as ToolSpec<ProgramContext>] : []),
    CORE.recent_events as ToolSpec<ProgramContext>,
    CORE.state_summary as ToolSpec<ProgramContext>,
    searchReferenceTool as ToolSpec<ProgramContext>,
    CORE.write_scratchpad as ToolSpec<ProgramContext>,
    // Its not-found refusal says the pad may be in an earlier message (the thread context, `PadSeen`).
    programEditScratchpad(CORE.edit_scratchpad as ToolSpec<ProgramContext>),
    reflectTool as ToolSpec<ProgramContext>,
    logStatusTool as ToolSpec<ProgramContext>,
    readLogTool as ToolSpec<ProgramContext>,
  ];
}
const RUNNER_PROGRAM_TOOLS = new ToolSet<ProgramContext>(programToolList(false));
const RUNNER_PROGRAM_YIELD_TOOLS = new ToolSet<ProgramContext>(programToolList(true));

/** Which program-loop tools a run serves; undefined on the snippet loop. */
export interface ProgramTools {
  yield: boolean;
  /** A fan-out run: one program for several characters (`programFanoutToolList`). Absent is one character. */
  characters?: boolean | undefined;
}

/** The program loop's set for `program`, or null on the snippet loop. */
function programSet(program: ProgramTools | undefined): ToolSet<ToolContext> | null {
  if (program === undefined) return null;
  if (program.characters === true) return (program.yield ? RUNNER_PROGRAM_FANOUT_YIELD_TOOLS : RUNNER_PROGRAM_FANOUT_TOOLS) as unknown as ToolSet<ToolContext>;
  return (program.yield ? RUNNER_PROGRAM_YIELD_TOOLS : RUNNER_PROGRAM_TOOLS) as unknown as ToolSet<ToolContext>;
}

/** The benchmark's nine, in the order they are served. */
const RUNNER_TOOLS = new ToolSet<ToolContext>([
  CORE.run_snippet,
  CORE.recent_events,
  CORE.state_summary,
  searchReferenceTool,
  CORE.write_scratchpad,
  CORE.edit_scratchpad,
  reflectTool,
  logStatusTool,
  readLogTool,
]);

export const TOOLS: ToolDef[] = RUNNER_TOOLS.defs;

/**
 * A tool context of a fan-out run (`fanout-run.ts`): the same context, with
 * the run's roster where the stack's fan-out tools read it.
 */
type FanoutContext = ToolContext & { fanout: FanoutSurface };

/**
 * The tools of a fan-out run: the stack's fan-out rendering of the three
 * core tools that take a `character`, with the benchmark's own event line
 * and state summary for one character and the stack's plain default wording
 * for the roll-up, the merged feed and the three roster tools
 * (Shard/wrath-mcp#29, decision 8: the benchmark's own rendering is decided
 * with its harness round). The benchmark's own four are served unchanged and
 * in their places, and the roster tools follow them.
 */
const FANOUT = fanoutTools<FanoutContext>(RENDER as CoreToolRender<FanoutContext>);
const RUNNER_FANOUT_TOOLS = new ToolSet<FanoutContext>([
  FANOUT.run_snippet,
  FANOUT.recent_events,
  FANOUT.state_summary,
  searchReferenceTool as ToolSpec<FanoutContext>,
  FANOUT.write_scratchpad,
  FANOUT.edit_scratchpad,
  reflectTool as ToolSpec<FanoutContext>,
  logStatusTool as ToolSpec<FanoutContext>,
  readLogTool as ToolSpec<FanoutContext>,
  FANOUT.login_character,
  FANOUT.logout_character,
  FANOUT.list_characters,
]);

/** A program-loop fan-out run's context: the program and the roster both. */
type ProgramFanoutContext = ProgramContext & { fanout: FanoutSurface };

/**
 * The program loop's tools at fan-out (one agent, one workspace, one program,
 * routines per character): the program loop's list in its order, with the
 * stack's fan-out `run_snippet` (the program's one-off, with a `character`),
 * routine tools that take the character a routine runs for, and the fan-out
 * `recent_events` and `state_summary`; the three roster tools follow, as on
 * the snippet loop's fan-out list.
 */
const PROGRAM_FANOUT = fanoutTools<ProgramFanoutContext>(RENDER as CoreToolRender<ProgramFanoutContext>, WRATHBENCH_FANOUT_RENDER, { program: true });
const PROGRAM_CHARACTERS = programTools<ProgramFanoutContext>(RENDER as CoreToolRender<ProgramFanoutContext>, { characters: true });
function programFanoutToolList(withYield: boolean): ToolSpec<ProgramFanoutContext>[] {
  const own = programToolList(withYield) as unknown as ToolSpec<ProgramFanoutContext>[];
  const swap: Record<string, ToolSpec<ProgramFanoutContext>> = {
    run_snippet: PROGRAM_FANOUT.run_snippet,
    start_routine: routineTool(PROGRAM_CHARACTERS.start_routine as ToolSpec<ProgramContext>) as unknown as ToolSpec<ProgramFanoutContext>,
    stop_routine: routineTool(PROGRAM_CHARACTERS.stop_routine as ToolSpec<ProgramContext>) as unknown as ToolSpec<ProgramFanoutContext>,
    recent_events: PROGRAM_FANOUT.recent_events,
    state_summary: PROGRAM_FANOUT.state_summary,
  };
  return [...own.map((t) => swap[t.def.name] ?? t), PROGRAM_FANOUT.login_character, PROGRAM_FANOUT.logout_character, PROGRAM_FANOUT.list_characters];
}
const RUNNER_PROGRAM_FANOUT_TOOLS = new ToolSet<ProgramFanoutContext>(programFanoutToolList(false));
const RUNNER_PROGRAM_FANOUT_YIELD_TOOLS = new ToolSet<ProgramFanoutContext>(programFanoutToolList(true));

/**
 * The context as the fan-out tools take it, or null for a run that drives
 * one character. The roster is the sandbox's (`SandboxHost.roster`), set on
 * the context itself the first time it is asked for, because the dispatcher
 * keys its per-episode state on the context's identity.
 */
function fanoutContext(ctx: ToolContext): FanoutContext | null {
  // A context with no sandbox at all (a dispatcher under test) drives one character.
  const roster = (ctx.sandbox as { roster?: FanoutSurface | undefined } | undefined)?.roster;
  if (roster === undefined) return null;
  const c = ctx as ToolContext & { fanout?: FanoutSurface };
  c.fanout ??= roster;
  return c as FanoutContext;
}

/** The dispatcher a context is served by: the fan-out set for a fan-out run, else the nine. */
function toolSetOf(ctx: ToolContext): { set: ToolSet<ToolContext>; ctx: ToolContext } {
  // A program-loop run's context carries its program (`ToolContext.program`), and a fan-out run's its roster.
  const fan = fanoutContext(ctx);
  const program = ctx.program !== undefined ? programSet({ yield: ctx.yieldWake !== undefined, characters: fan !== null }) : null;
  if (program !== null) return { set: program, ctx: fan ?? ctx };
  if (fan !== null) return { set: RUNNER_FANOUT_TOOLS as unknown as ToolSet<ToolContext>, ctx: fan };
  return { set: RUNNER_TOOLS, ctx };
}

/**
 * The tool list for a run: `TOOLS` with the `search_reference` description
 * stating whether coordinates are served — or, on a run configured without the
 * reference wiki, without `search_reference` at all. `TOOLS` itself is the
 * names-first, wiki-on (default) rendering.
 */
export function toolsFor(opts: {
  wikiCoords?: boolean | undefined;
  wikiSearch?: boolean | undefined;
  sandbox?: unknown;
  fanout?: unknown;
  /** A program-loop run's tools, said outright by a caller with no tool context. */
  programTools?: ProgramTools | undefined;
  /** A tool context's program and `yield` sleep (`ToolContext`): the same, read off the context. */
  program?: unknown;
  yieldWake?: unknown;
}): ToolDef[] {
  // A fan-out run is served the fan-out list: the same options, over the
  // other set. Asked either with a tool context (its sandbox holds the
  // roster) or with `fanout` said outright by a caller that has no context.
  // A program-loop run is served its own list (`program`), at fan-out its fan-out list.
  const fanout = opts.fanout !== undefined && opts.fanout !== false ? true : (opts.sandbox as { roster?: unknown } | undefined)?.roster !== undefined;
  const said = opts.programTools ?? (opts.program !== undefined ? { yield: opts.yieldWake !== undefined } : undefined);
  const program = said !== undefined && fanout ? { ...said, characters: true } : said;
  const all = programSet(program)?.defs ?? (fanout ? RUNNER_FANOUT_TOOLS.defs : TOOLS);
  // A run configured without the reference wiki (`wiki: false`, issue #61) is
  // not handed the tool at all. Absent reads as true: the reference surface is
  // a capability every run has unless the run said otherwise.
  if (opts.wikiSearch === false) return all.filter((t) => t.name !== "search_reference");
  if (opts.wikiCoords !== true) return all;
  return all.map((t) =>
    t.name === "search_reference"
      ? { ...t, description: t.description.replace(WIKI_COORDS_SENTENCE.withheld, WIKI_COORDS_SENTENCE.served) }
      : t,
  );
}

export function isKnownTool(name: string): boolean {
  return RUNNER_TOOLS.isKnown(name) || RUNNER_FANOUT_TOOLS.isKnown(name);
}

/**
 * Rename known alias keys to their canonical names. Deterministic, model-agnostic.
 * `program` is a program-loop run's tools; absent is the snippet loop's lookup, unchanged.
 */
export function normalizeToolArgs(name: string, args: unknown, program?: ProgramTools): unknown {
  return byName(name, program).normalize(name, args);
}

/** The set that knows a tool by name alone: a program-loop run's, else the nine, else the fan-out run's three more. */
function byName(name: string, program?: ProgramTools): ToolSet<ToolContext> {
  const own = programSet(program);
  if (own !== null) return own;
  return RUNNER_TOOLS.isKnown(name) || !RUNNER_FANOUT_TOOLS.isKnown(name) ? RUNNER_TOOLS : (RUNNER_FANOUT_TOOLS as unknown as ToolSet<ToolContext>);
}

/**
 * The one entry point drivers use for raw tool arguments (string or object).
 * A string is parsed leniently; the final failure message restates the tool's
 * expected parameters in prose.
 */
export function coerceToolArgs(name: string, raw: unknown, program?: ProgramTools): { ok: true; args: unknown } | { ok: false; error: string } {
  return byName(name, program).coerce(name, raw);
}

/** Nearest valid tool for a misspelled/mangled name, or undefined. */
export function nearestTool(name: string): string | undefined {
  return RUNNER_TOOLS.nearest(name);
}

/**
 * Dispatch one tool call. Never throws: errors come back as `isError` text.
 * Pending action hints ride the result, whichever tool it is; an evaluated
 * snippet's result already carries its own. Either way the result is scrubbed
 * of registered secrets.
 */
export function callTool(ctx: ToolContext, name: string, args: unknown, origin: CallOrigin = {}): Promise<ToolResult> {
  const served = toolSetOf(ctx);
  const result = served.set.call(served.ctx, name, args, origin);
  // A `yield`'s result is itself the wake, which took what was pending. A
  // verbatim tool's (`read_file`) is the file alone: the wake waits for the
  // next result, as the stack holds its hints back from it, since models
  // wrote a block at a file's foot back into the file.
  return ctx.resultWake === undefined || name === "yield" || isVerbatimTool(name) ? result : result.then((r) => withResultWake(ctx, r, name));
}

/** `result` with the pending hint block at its foot (the stack's `appendPendingActionHints`). */
export function appendPendingActionHints(ctx: ToolContext, result: ToolResult): Promise<ToolResult> {
  const hinted = appendPending(ctx, result);
  return ctx.resultWake === undefined ? hinted : hinted.then((r) => withResultWake(ctx, r));
}

/**
 * `result` with the pending wake block at its foot, on a `wakeOnResult` arm
 * (`ToolContext.resultWake`): after the tool's own text, its snippet delta
 * and any hint, whether or not the result is an error, and its `isError`
 * unchanged. Never throws: a wake that could not be built costs the model
 * the block, never the result it asked for.
 */
async function withResultWake(ctx: ToolContext, result: ToolResult, tool?: string): Promise<ToolResult> {
  try {
    const block = await ctx.resultWake?.(tool);
    return block === null || block === undefined ? result : { ...result, text: `${result.text}\n\n${block}` };
  } catch {
    return result;
  }
}

/** Whether a run's sandbox serves the fan-out tools: for a caller that lists tools with no tool context. */
export function servesFanout(sandbox: unknown): boolean {
  return (sandbox as { roster?: unknown } | undefined)?.roster !== undefined;
}
