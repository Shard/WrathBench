/**
 * The runner's sandbox host: `@wrathbench/mcp`'s `SandboxHost`, running the
 * runner's own child entry (`entry.ts`, the stack's child plus the
 * benchmark's extension, `child-extension.ts`) and draining what that
 * extension latches: the turn's event window and the snippet delta.
 *
 * Everything about the child's lifecycle, its timeout, its confinement and
 * its environment is the stack's (`wrath-mcp/mcp/src/sandbox/host.ts`), and
 * so is the session record, which the stack's host drains from its child on
 * its own tick. This file names the runner files the confined child may read,
 * because the entry and the extension's code live here, and hands the
 * loop the death, flight and party transitions the stack recorded
 * (`../session-record.ts`), in the shapes the loop has always drained.
 */

import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  SandboxHost as StackSandboxHost,
  type EvalLink,
  type HarnessNotice as StackNotice,
  type SandboxHostOptions,
  type SandboxNoticeKind,
  type SnippetResult,
} from "@wrathbench/mcp";
import type { CallRecord } from "@wrathbench/mcp";
import type { CharacterRoster } from "@wrathbench/mcp/fanout";
import type { PartySignal } from "@wrathbench/mcp/record";
import type { SnapshotLike } from "../context";
import type { EndMet } from "../end-conditions";
import type { RecordSignals, SessionRecord } from "../session-record";
import type { ContextEvents } from "./signals";
import type { DeathCause, SnippetDelta } from "./snippet-delta";
import { ARENA_SEAT_FILE, type ArenaSeatState } from "./arena-seat";
import { PINNED_START_FILE, type PinnedStart } from "./pinned-start";

export { SANDBOX_FORWARDED_ENV, sandboxChildEnv, STATE_LOSS_RECOVERY } from "@wrathbench/mcp";
export type { ActionsFlush, EvalLink, SandboxHostOptions, SnippetResult } from "@wrathbench/mcp";

/**
 * A notice for the model, as the runner raises them: the sandbox's own kinds
 * plus the ones the runner's drivers raise about the conversation itself.
 */
export type HarnessNotice = StackNotice<
  | SandboxNoticeKind
  | "provider_truncated"
  // The fixed loop's message window dropped a block of older messages
  // (context.ts, `messageWindowCut`). Never raised by the claude-code
  // driver, which runs no window of ours.
  | "window_trimmed"
  // The turn before the block trim is expected: the harness asks for an
  // episodic status entry (METHODOLOGY, "An episodic log"). Fixed-loop only.
  | "trim_pending"
  // The CLI drivers' counterparts: a status entry asked for before the
  // CLI's own compaction, or right after one (`cli-compaction.ts`).
  | "compaction_pending"
  | "compacted"
  // A reflection window closed on its circuit breaker (`reflect.ts`).
  | "reflect_ended"
  // A round of an arena match starting or over (`arena-side.ts`).
  | "arena_round"
>;

/**
 * The child entry's source: the stack's child with the benchmark's extension.
 * The host spawns its copy of it (`childMirror`), not this file.
 */
export const RUNNER_SANDBOX_ENTRY = join(import.meta.dir, "entry.ts");

/** `runner/src`, which the child's runner modules are named relative to. */
const RUNNER_SRC = join(import.meta.dir, "..");

/**
 * The runner modules the confined child loads, relative to `runner/src`: the
 * entry, the extension and what those import inside the runner. Nothing else
 * of the runner's is the child's to read (`childMirror`).
 *
 * A new runner import in the child's graph belongs here, or the child fails
 * to start; `runner/test/sandbox-fs.test.ts` holds this list to the graph.
 */
export const SANDBOX_CHILD_MODULES: readonly string[] = [
  "sandbox/entry.ts",
  "sandbox/child-extension.ts",
  "sandbox/snippet-delta.ts",
  "sandbox/pinned-start.ts",
  "sandbox/arena-seat.ts",
  "context.ts",
  "characters.ts",
  "ambient-events.ts",
];

/** The stack packages the child's runner modules import by name. */
const CHILD_PACKAGES = ["@wrathbench/mcp", "@wrathbench/sdk"] as const;

const packageDirs = new Map<string, string>();

/** The directory holding the `package.json` of the package `name` resolves to from the runner. */
function packageDir(name: string): string {
  const known = packageDirs.get(name);
  if (known !== undefined) return known;
  let dir = dirname(realpathSync(Bun.resolveSync(name, RUNNER_SRC)));
  for (;;) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest) && (JSON.parse(readFileSync(manifest, "utf8")) as { name?: string }).name === name) {
      packageDirs.set(name, dir);
      return dir;
    }
    const up = dirname(dir);
    if (up === dir) throw new Error(`no package.json for ${name} above ${Bun.resolveSync(name, RUNNER_SRC)}`);
    dir = up;
  }
}

/**
 * Lay out what the confined child loads from the runner in `dir`, and only
 * that: copies of `SANDBOX_CHILD_MODULES` at their paths under `runner/src`,
 * a `package.json` and a `tsconfig.json` equivalent to the runner's (the
 * latter extends the root's base config, which the stack already grants), and
 * a `node_modules` holding one link per stack package they import, to the
 * packages the stack grants anyway.
 *
 * Why a copy and not a grant: Bun lists the directory of every module it
 * loads and each directory above it while it looks for `node_modules`, so the
 * child could only load its modules in place with `runner/` itself readable,
 * and a Landlock grant on a directory is a grant on everything beneath it:
 * the runner's own source, its campaign and episode definitions, and in the
 * release image the build input that is not public (`runner/src/reference/`).
 * With the copy, the child's grant is this directory,
 * and none of `runner/` is readable from a snippet.
 */
export function childMirror(dir: string): string {
  // Only this process writes here, and only its child reads: 0700, as mkdtemp makes it.
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  for (const rel of SANDBOX_CHILD_MODULES) {
    const to = join(dir, rel);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(join(RUNNER_SRC, rel), to);
  }
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "@wrathbench/runner-sandbox-child", private: true, type: "module" })}\n`);
  const base = join(RUNNER_SRC, "..", "..", "tsconfig.base.json");
  writeFileSync(join(dir, "tsconfig.json"), `${JSON.stringify({ extends: realpathSync(base), compilerOptions: { resolveJsonModule: true } })}\n`);
  for (const name of CHILD_PACKAGES) {
    const link = join(dir, "node_modules", name);
    mkdirSync(dirname(link), { recursive: true });
    rmSync(link, { force: true });
    symlinkSync(packageDir(name), link);
  }
  return join(dir, "sandbox", "entry.ts");
}

/** Whether `dir` holds everything `childMirror` lays out: the modules, both manifests, and each package link pointing where it should. */
export function childMirrorWhole(dir: string): boolean {
  if (![...SANDBOX_CHILD_MODULES, "package.json", "tsconfig.json"].every((rel) => existsSync(join(dir, rel)))) return false;
  return CHILD_PACKAGES.every((name) => {
    try {
      return readlinkSync(join(dir, "node_modules", name)) === packageDir(name);
    } catch {
      return false;
    }
  });
}

/**
 * The copies this process made and has not removed, removed as it exits: a
 * host that is never stopped (a test, a run that dies on an error) would
 * otherwise leave one in the temp directory. Only on `exit`, so a signal's
 * own handling is untouched; a process killed outright leaves its copy.
 */
const liveMirrors = new Set<string>();
process.on("exit", () => {
  for (const dir of liveMirrors) rmSync(dir, { recursive: true, force: true });
});

/** The runner's host options: the stack's, with the run's session record in place of a bare writer. */
export type RunnerSandboxHostOptions = Omit<SandboxHostOptions, "record"> & {
  /** The run's session record (`../session-record.ts`). Undefined records nothing. */
  session?: SessionRecord | undefined;
  /** The record tick, when not the stack's default. */
  recordTickMs?: number | undefined;
  /**
   * A fan-out run's drain (`../fanout-run.ts`): there is no one session
   * record, each character brings its own, and every one of them feeds these
   * signals. Given with `fanout` and without `session`.
   */
  signals?: RecordSignals | undefined;
  /**
   * A line to add to a snippet's result, from the result itself, or undefined
   * for none: the runner's failure-path note on a run whose model chooses its
   * start (`invalidStartNote`). It lands among the result's notes, which
   * every driver's `run_snippet` renders.
   */
  resultNote?: ((res: SnippetResult) => string | undefined) | undefined;
  /** One side of an arena match: the characters a side has, whose seats the harness takes in and out of each round (`arena-seat.ts`). */
  arena?: { size: number } | undefined;
};

export class SandboxHost extends StackSandboxHost {
  private readonly session: SessionRecord | undefined;
  private readonly signals: RecordSignals | undefined;
  private characters: CharacterRoster | undefined;

  private readonly resultNote: RunnerSandboxHostOptions["resultNote"];
  /** This host's copy of the child's runner modules (`childMirror`), and the one runner path its child may read. */
  private readonly mirror: string;
  /** The pin a child start finds in the mirror (`pinStart`), until a character exists (`releasePin`). */
  private pin: PinnedStart | undefined;
  private pinReleased = false;

  constructor(opts: RunnerSandboxHostOptions) {
    const { session, recordTickMs, signals, resultNote, arena, ...stack } = opts;
    const tick = recordTickMs !== undefined ? { tickMs: recordTickMs } : {};
    // Never under the runs directory: a run's directory holds its roster's tokens.
    const mirror = mkdtempSync(join(tmpdir(), "wrathbench-sandbox-child-"));
    const entry = childMirror(mirror);
    super({
      ...stack,
      entryPath: opts.entryPath ?? entry,
      readDirs: [mirror, ...(opts.readDirs ?? [])],
      // A fan-out run records too, with no writer of its own here: each seat brings its character's.
      ...(session !== undefined ? { record: { writer: session.writer, ...tick } } : signals !== undefined ? { record: { ...tick } } : {}),
    });
    this.mirror = mirror;
    liveMirrors.add(mirror);
    this.session = session;
    this.signals = session?.signals ?? signals;
    this.resultNote = resultNote;
    this.arena = arena;
    this.onHarnessNotice = opts.onNotice;
  }

  /** The runner's own notices, beside the stack's: raised here, drained with them. */
  private readonly harnessNotices: HarnessNotice[] = [];
  private readonly arena: { size: number } | undefined;
  private readonly onHarnessNotice: ((n: never) => void) | undefined;

  /** Tell the model something of the harness's at its next turn, waking it when it sleeps. */
  raiseNotice(kind: HarnessNotice["kind"], text: string): void {
    const n: HarnessNotice = { ts: Date.now(), kind, text };
    this.harnessNotices.push(n);
    this.onHarnessNotice?.(n as never);
  }

  override drainNotices(): ReturnType<StackSandboxHost["drainNotices"]> {
    return [...super.drainNotices(), ...(this.harnessNotices.splice(0) as ReturnType<StackSandboxHost["drainNotices"]>)].sort((a, b) => a.ts - b.ts);
  }

  /** One character's place in the arena, read from its seat; null while no child runs. */
  async arenaState(character: string): Promise<ArenaSeatState | null> {
    return ((await this.drain("arena_state", {}, character))?.value ?? null) as ArenaSeatState | null;
  }

  /** Start one character on its way into the round, or out of it. */
  async arenaStep(step: "enter" | "leave", character: string): Promise<void> {
    await this.rpc(step === "enter" ? "arena_enter" : "arena_leave", {}, character);
  }

  /**
   * Every child start, a respawn included, finds the mirror whole: a run
   * lasts days, and something may clear the temp directory under it. The
   * pin is laid again, or left out once released.
   */
  override async start(): Promise<void> {
    if (!childMirrorWhole(this.mirror)) childMirror(this.mirror);
    liveMirrors.add(this.mirror);
    this.layPin();
    // Only while there is none to spare: `start()` runs on nearly every sandbox call.
    const seat = join(this.mirror, "sandbox", ARENA_SEAT_FILE);
    if (this.arena !== undefined && !existsSync(seat)) writeFileSync(seat, JSON.stringify({ size: this.arena.size }));
    return super.start();
  }

  /**
   * The run's pinned race and class, on a run that has one and no character
   * yet, set before the child first starts (`run.ts`, beside the launch
   * note): laid beside the child's extension (`PINNED_START_FILE`), which
   * refuses a createSession off it (`pinned-start.ts`). Until `releasePin`,
   * every child start finds it there. A host never pinned wraps nothing.
   */
  pinStart(pin: PinnedStart): void {
    if (this.pinReleased) return;
    this.pin = { race: pin.race, class: pin.class };
    this.layPin();
  }

  /** Whether this host still holds a pin (`pinStart`, until `releasePin`): the refusal's note is said only while it does. */
  get pinHeld(): boolean {
    return this.pin !== undefined;
  }

  /**
   * The run's character exists: a child started from now on carries no
   * pinned-start guard, so a later login is exactly today's. The child
   * running now stood its own guard down when the creation went through.
   */
  releasePin(): void {
    this.pinReleased = true;
    if (this.pin === undefined) return;
    this.pin = undefined;
    this.layPin();
  }

  /**
   * The mirror's pin file as it should be. `start()` runs on nearly every
   * sandbox call, so it is written only when it is missing or differs, and
   * through a rename, so a child starting at that moment reads the whole
   * file or none of it, never a torn one it would take for no pin.
   */
  private layPin(): void {
    const path = join(this.mirror, "sandbox", PINNED_START_FILE);
    if (this.pin === undefined) {
      if (existsSync(path)) rmSync(path, { force: true });
      return;
    }
    const text = `${JSON.stringify({ race: this.pin.race, class: this.pin.class })}\n`;
    if (existsSync(path) && readFileSync(path, "utf8") === text) return;
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, text);
    renameSync(tmp, path);
  }

  override async stop(): Promise<void> {
    await super.stop();
    rmSync(this.mirror, { recursive: true, force: true });
    liveMirrors.delete(this.mirror);
  }

  override async evalSnippet(code: string, link?: EvalLink, character?: string): Promise<SnippetResult> {
    const res = await super.evalSnippet(code, link, character);
    const note = this.resultNote?.(res);
    return note === undefined ? res : { ...res, notes: [...(res.notes ?? []), note] };
  }

  /**
   * A fan-out run's roster (`../fanout-run.ts`), attached once it is built on
   * this host. Every dispatcher reads it from here, so a tool context needs
   * nothing more to serve the fan-out tools (`../tools.ts`).
   */
  attachFanout(roster: CharacterRoster): void {
    this.characters = roster;
  }

  /** The roster of a fan-out run; undefined for a run that drives one character. */
  get roster(): CharacterRoster | undefined {
    return this.characters;
  }

  /** The session record's side of a tool call, for a tool context (`CoreToolContext.record`). */
  get callRecord(): CallRecord | undefined {
    return this.characters?.calls ?? this.session?.writer;
  }

  /**
   * The turn's event window, via the child's own ring of non-ambient events:
   * the last `limit` of them (at most `CONTEXT_POLICY.EVENT_WINDOW`) and the
   * ambient count of the span they cover. See `ContextEvents`.
   */
  async contextEvents(limit: number): Promise<ContextEvents> {
    const v = ((await this.rpc("context_events", { limit })) ?? {}) as Partial<ContextEvents>;
    return { events: v.events ?? [], folded: typeof v.folded === "number" ? v.folded : 0 };
  }

  /**
   * The signals the stack recorded since the last call, after one record
   * drain so that what the child latched a moment ago is in them. A host with
   * no session record has none to give and says so by throwing, which the
   * loop reads as "no drain" and falls back to its sampled reading.
   */
  private async recorded(): Promise<NonNullable<SessionRecord["signals"]>> {
    if (this.signals === undefined) throw new Error("this host keeps no session record");
    await this.recordDrain();
    return this.signals;
  }

  /** The kills recorded since the last call (`RecordSignals`). Destructive: the loop owns the drain and hands each to the watchdogs. */
  async partySignals(): Promise<PartySignal[]> {
    return (await this.recorded()).drainKills();
  }

  /**
   * The record end the session record met (`RecordSignals.watchEnds`), once.
   * Never drains: the rows the last drain wrote (the kills' drain, on the
   * same tick) were folded as they were written, so the end is already there
   * or not. Nothing at all for a host whose run watches no record end.
   * Destructive: the loop hands it to the watchdogs.
   */
  recordEnd(): EndMet | null {
    return this.signals?.watchingEnds === true ? this.signals.drainEnd() : null;
  }

  /**
   * Drain what changed since the last drain (`snippet-delta.ts`): party
   * members' transitions, chat from others, damage taken, level and quests.
   * Destructive, and owned by one caller — the `run_snippet` result on a
   * driver whose registry entry renders it (`tools.ts`).
   *
   * Never spawns a child; null when none is running (`drain`).
   */
  async snippetDelta(): Promise<SnippetDelta | null> {
    const drained = await this.drain("snippet_delta");
    return drained === null ? null : ((drained.value ?? null) as SnippetDelta | null);
  }

  /**
   * The cause of the last death the child saw since the last call
   * (`SnippetDeltaRecorder.takeDeath`): for the program loop's death wake.
   * Destructive, and its own latch: the snippet delta's drain is untouched.
   * At fan-out, `character`'s seat's latch: each seat has its own.
   * Never spawns a child; null when none is running or nothing died.
   */
  async deathCause(character?: string): Promise<DeathCause | null> {
    const drained = await this.drain("death_cause", {}, character);
    return drained === null ? null : ((drained.value ?? null) as DeathCause | null);
  }

  /**
   * Fan-out above 1: every seat's worn items with their durability, by
   * character name (`child-extension.ts`, `worn_durability`), for a wake's
   * condition and durability lines. Never spawns a child; empty when none runs.
   */
  async wornDurabilityAll(): Promise<Record<string, SnapshotLike["inventory"]>> {
    const drained = await this.drain("worn_durability_all");
    return (drained?.value ?? {}) as Record<string, SnapshotLike["inventory"]>;
  }
}
