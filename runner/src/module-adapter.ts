/**
 * The `module` driver's transport: a seeded workspace played with no model
 * behind it, so a module's own floor is measured beside the runs a model
 * drives with it (a probe campaign's arm; docs/METHODOLOGY.md, "Scoring", the
 * module ladder).
 *
 * It stands where a model's adapter stands, on the fixed loop's program loop
 * with `yield`, and scripts the turns a model would play to let the seed run
 * by itself, through the same tools:
 *
 *  1. log in: one `run_snippet` that runs `connect()` and `createSession`, on
 *     a name derived from the run id for a fresh character, or on the
 *     character the run already has (a staged start, a resume);
 *  2. on a fresh launch, `start_routine` with the seed's entry routine and its
 *     argument (the manifest's `entry`, `seed.ts`), once;
 *  3. then `yield` for five minutes at a time, to the episode's clock or its
 *     end. It never edits, stops or restarts anything: what the seed does
 *     from there is the measurement.
 *
 * A login that fails is retried after a thirty-second `yield`, on the next
 * derived names, until the clock or a watchdog ends the run; the verdict is
 * the episode's, as for a model. A resume logs in again and starts nothing,
 * since the host restarts the routines that were running; a sandbox restart
 * needs no login at all, since the game session outlives it and the host
 * restarts the routines itself.
 *
 * What it reads is the latest tool result in the messages the loop hands it,
 * the text a model reads, and only after a login: no SDK of its own, no fetch,
 * no run directory. Nothing it sends is a model request: the run is billed
 * nothing and stamped as no model's (`MODULE_STAMP`).
 */

import { createHash } from "node:crypto";
import type { AdapterOutcome, ChatAdapter, ChatRequest, ToolCall } from "./adapter";
import { isValidCharacterName } from "./character-name";
import type { ChatMessage } from "./context";
import type { SeedEntry } from "./seed";

/** The console line a login snippet reports on. */
export const MODULE_REPORT_PREFIX = "MODULE ";

/** How many derived names one login snippet tries when the server refuses a create. */
export const NAMES_PER_LOGIN = 4;

/** How long a failed login waits before the next one, in seconds. */
export const LOGIN_RETRY_SECONDS = 30;

/** One `yield`: the longest the tool sleeps. */
export const YIELD_SECONDS = 300;

/** What a login snippet says back, on one console line. */
type LoginReport = { v: 1; session: string } | { v: 1; failed: string };

const LETTERS = "abcdefghijklmnopqrstuvwxyz";

/**
 * A character name for a fresh module-alone run, derived from its run id and
 * an index: 10 letters, capitalised, never three alike in a row, so it always
 * passes the game's rules (`isValidCharacterName`). Deterministic, so a
 * retried login walks the same list; the harness invents it because no model
 * is there to.
 */
export function moduleCharacterName(runId: string, index: number): string {
  const bytes = createHash("sha256").update(`${runId}\0${index}`).digest();
  let name = "";
  for (let i = 0; name.length < 10; i++) {
    let c = LETTERS[bytes[i % bytes.length]! % LETTERS.length]!;
    if (name.length >= 2 && name[name.length - 1]!.toLowerCase() === c && name[name.length - 2]!.toLowerCase() === c) {
      c = LETTERS[(LETTERS.indexOf(c) + 1) % LETTERS.length]!;
    }
    name += name.length === 0 ? c.toUpperCase() : c;
  }
  if (!isValidCharacterName(name)) throw new Error(`derived character name ${name} breaks the game's naming rules`);
  return name;
}

/** The latest tool result in the window, or undefined when the newest turn is the assistant's. */
function lastToolResult(messages: readonly ChatMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "assistant") return undefined;
    if (m.role === "tool") return m.content ?? "";
  }
  return undefined;
}

/** The login's report out of a snippet result's console, or undefined when it made none (the snippet threw). */
export function parseLoginReport(text: string | undefined): LoginReport | undefined {
  if (text === undefined) return undefined;
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const at = lines[i]!.indexOf(`${MODULE_REPORT_PREFIX}{`);
    if (at < 0) continue;
    try {
      const o = JSON.parse(lines[i]!.slice(at + MODULE_REPORT_PREFIX.length).trim()) as { v?: unknown; session?: unknown; failed?: unknown };
      if (o.v === 1 && (typeof o.session === "string" || typeof o.failed === "string")) return o as LoginReport;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export interface ModuleAloneAdapterOptions {
  /** The seed's ref (`<id>@<hash12>`), for the turns' labels. */
  seed: string;
  /** The routine to start once logged in, or null to start nothing (a resume: the host restarts what was running). */
  start: SeedEntry | null;
  /** The run id the fresh character's name is derived from. */
  runId: string;
  race: number;
  class: number;
  /** The character the run already has (a staged start, a resume); absent for a fresh one, which gets a derived name. */
  character?: string | undefined;
}

type Phase = "login" | "start" | "yield";

export class ModuleAloneAdapter implements ChatAdapter {
  readonly label = "module";
  private phase: Phase = "login";
  /** The turn sent last was a login, whose result the next turn reads. */
  private awaitingLogin = false;
  /** Logins tried, which number the names a fresh character's login tries. */
  private logins = 0;
  private turn = 0;
  /** Every tool call sent, in order: what a test reads. */
  readonly sent: { name: string; arguments: unknown }[] = [];

  constructor(private readonly opts: ModuleAloneAdapterOptions) {}

  complete(req: ChatRequest): Promise<AdapterOutcome> {
    this.turn++;
    if (this.awaitingLogin) {
      this.awaitingLogin = false;
      const report = parseLoginReport(lastToolResult(req.messages));
      if (report !== undefined && "session" in report) {
        this.phase = this.opts.start !== null ? "start" : "yield";
      } else {
        // Not in the world: wait, then log in again on the next names.
        return this.reply(`module ${this.opts.seed}: login failed, waiting ${LOGIN_RETRY_SECONDS}s`, "yield", { seconds: LOGIN_RETRY_SECONDS });
      }
    }
    if (this.phase === "login") {
      this.awaitingLogin = true;
      this.logins++;
      return this.reply(`module ${this.opts.seed}: logging in`, "run_snippet", { code: this.loginSnippet() });
    }
    if (this.phase === "start") {
      this.phase = "yield";
      const entry = this.opts.start!;
      return this.reply(`module ${this.opts.seed}: starting ${entry.routine}`, "start_routine", { name: entry.routine, ...(entry.args !== undefined ? { args: entry.args } : {}) });
    }
    return this.reply(`module ${this.opts.seed}: yielding`, "yield", { seconds: YIELD_SECONDS });
  }

  private reply(content: string, name: string, args: unknown): Promise<AdapterOutcome> {
    this.sent.push({ name, arguments: args });
    const call: ToolCall = { id: `module-${this.turn}`, name, arguments: JSON.stringify(args) };
    return Promise.resolve({ kind: "ok", turn: { content, toolCalls: [call] } });
  }

  /** The names this login tries: the run's own character, or the next derived ones. */
  private names(): string[] {
    if (this.opts.character !== undefined) return [this.opts.character];
    const from = (this.logins - 1) * NAMES_PER_LOGIN;
    return Array.from({ length: NAMES_PER_LOGIN }, (_, i) => moduleCharacterName(this.opts.runId, from + i));
  }

  /**
   * `connect()`, then `createSession` on each name until one is in the world.
   * A create the server refuses (a name in use) moves to the next name; a
   * session still alive (`token_in_use`, a resume) is in the world already;
   * anything else ends the snippet's attempt. One console line says which.
   */
  private loginSnippet(): string {
    const p = JSON.stringify(MODULE_REPORT_PREFIX);
    return [
      `// module ${this.opts.seed}: logging in`,
      `await connect();`,
      `let __wbIn = null;`,
      `let __wbLast = "no name tried";`,
      `for (const name of ${JSON.stringify(this.names())}) {`,
      `  try {`,
      `    await sdk.createSession({ character: name, race: ${this.opts.race}, class: ${this.opts.class} });`,
      `    __wbIn = name;`,
      `    break;`,
      `  } catch (e) {`,
      `    __wbLast = String(e instanceof Error ? e.message : e);`,
      `    if (/token_in_use/.test(__wbLast)) { __wbIn = name; break; }`,
      `    if (!/char_create_failed/.test(__wbLast)) break;`,
      `  }`,
      `}`,
      `console.log(${p} + JSON.stringify(__wbIn !== null ? { v: 1, session: __wbIn } : { v: 1, failed: __wbLast }));`,
    ].join("\n");
  }
}
