/**
 * A pinned start stays in view until a character exists, and a createSession
 * off it is refused.
 *
 * The fixed loop keeps no earlier turn's message, so a run that did not
 * create its character on its first turn used to lose the launch note's
 * sentence about the pin and guess its race and class. Every later turn now
 * carries that sentence until a character is seen, and the sandbox child
 * refuses a createSession that names another pair. A run that creates on its
 * first turn must see exactly what it saw before, on every turn: the hashes
 * below were taken from the loop before this change.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Scratchpad, snippetToolResult } from "@wrathbench/mcp";
import type { AdapterOutcome, ChatAdapter, ChatRequest } from "../src/adapter";
import type { ChatMessage } from "../src/context";
import { loadRunConfig } from "../src/config";
import { EpisodicLog } from "../src/episodic";
import { runLoop, type LoopOptions } from "../src/loop";
import { freshCharacterNote, pinnedStartSentence } from "../src/prompt";
import { chosenStartNote, pinnedStartNote, pinnedStartOf } from "../src/run";
import { SandboxHost, type HarnessNotice, type SnippetResult } from "../src/sandbox/host";
import { guardCreateSession, parsePinnedStart, PINNED_START_FILE, pinnedStartRefusal } from "../src/sandbox/pinned-start";
import { Trajectory } from "../src/trajectory";
import { Watchdogs } from "../src/watchdogs";
import { tempDirs } from "./fixtures/temp-dirs";

const tempDir = tempDirs();

const PIN = { race: 1, class: 2, raceName: "Human", className: "Paladin" };
const SENTENCE = pinnedStartSentence(PIN);
const LAUNCH: HarnessNotice = { ts: 0, kind: "session_note", text: freshCharacterNote(PIN) };

describe("the pin's sentence is the launch note's own", () => {
  test("the fresh character note is byte-identical to before it was split out", () => {
    expect(freshCharacterNote(PIN)).toBe(
      "name your character: 2-12 letters, no spaces, no three identical letters in a row — pick something you like and be creative, it is yours for the episode. " +
        "Your race and class are not yours to choose: race 1, class 2 (numeric ids: a Human Paladin) are this episode's fixed dimensions and every run is compared on them. " +
        'Create the character with `await sdk.createSession({ character: "<your name>", race: 1, class: 2 })` after `await connect()` — the name is required, so supply one. ' +
        "If the server answers `char_create_failed_code_50` the name is already in use: pick a different one and call createSession again. " +
        "The game account is assigned and bound for you by the harness — do not pass an account; createSession is issued on the correct one automatically.",
    );
    expect(freshCharacterNote(PIN)).toContain(` ${SENTENCE} `);
  });

  test("the sentence alone", () => {
    expect(SENTENCE).toBe(
      "Your race and class are not yours to choose: race 1, class 2 (numeric ids: a Human Paladin) are this episode's fixed dimensions and every run is compared on them.",
    );
    expect(pinnedStartSentence({ race: 3, class: 3 })).toContain("race 3, class 3 (numeric ids; e.g. race 1 = Human, class 2 = Paladin)");
  });
});

/** A sandbox whose character is in the world while `live()` holds; counts `releasePin`. */
function sandbox(live: () => boolean, released: { n: number }): SandboxHost {
  return {
    evalSnippet: (code: string): Promise<SnippetResult> => Promise.resolve({ ok: true, value: `ran:${code}`, logs: [], durationMs: 1 }),
    recentEvents: () => Promise.resolve([]),
    stateSnapshot: () => Promise.resolve(live() ? { self: { guid: "0x1", name: "Kestrel" }, lastSeq: -1, eventCount: 0 } : { self: {}, lastSeq: -1, eventCount: 0 }),
    totalRestarts: 0,
    consecutiveRestarts: 0,
    drainNotices: () => [],
    releasePin: () => {
      released.n++;
    },
    stop: () => Promise.resolve(),
  } as unknown as SandboxHost;
}

/**
 * The messages of each request of a fixed-loop run of `turns` requests, each
 * but the last answering with one scratchpad write. `live(turn)` says whether
 * the character is in the world when that turn's context is built.
 */
async function sent(turns: number, live: (turn: number) => boolean, pinned: boolean): Promise<{ requests: ChatMessage[][]; released: number }> {
  const dir = tempDir("wrathbench-pin-");
  const config = { ...loadRunConfig({ driver: "stub", stepIntervalMs: 0, stateIntervalMs: 1 }), runId: "run-pin", token: "run-pin" };
  const trajectory = new Trajectory(dir);
  trajectory.writeMeta({ runId: "run-pin", harnessVersion: "t", startedAt: 0, config });
  const requests: ChatMessage[][] = [];
  const adapter: ChatAdapter = {
    label: "capture",
    complete: async (req: ChatRequest): Promise<AdapterOutcome> => {
      requests.push(structuredClone(req.messages));
      const n = requests.length;
      if (n >= turns) return { kind: "stub-complete" };
      return { kind: "ok", turn: { content: "ok", toolCalls: [{ id: `c${n}`, name: "write_scratchpad", arguments: JSON.stringify({ content: `# t${n}` }) }] } };
    },
  };
  const released = { n: 0 };
  const o: LoopOptions = {
    config,
    adapter,
    sandbox: sandbox(() => live(requests.length + 1), released),
    scratchpad: new Scratchpad(join(dir, "scratchpad.md")),
    episodic: new EpisodicLog(join(dir, "episodic.jsonl")),
    trajectory,
    watchdogs: new Watchdogs(config.watchdogs),
    initialNotices: [LAUNCH],
    sleep: () => Promise.resolve(),
    ...(pinned ? { pinnedStart: SENTENCE } : {}),
  };
  await runLoop(o);
  trajectory.close();
  return { requests, released: released.n };
}

const hash = (m: ChatMessage[] | undefined): string => createHash("sha256").update(JSON.stringify(m)).digest("hex");
const fresh = (m: ChatMessage[] | undefined): string => String(m?.[m.length - 1]?.content ?? "");
const PIN_LINE = `- session_note: ${SENTENCE}`;

/** The requests of this very run on the loop before the change (system prompt, window and fresh message, as sent). */
const BEFORE = {
  turn1: "94989f673ade2da179162cf7b7420fe8c4497390b317373840fb2bda370daf91",
  turn2Created: "bb4c187df8a7926afb60eabaf3a0b3c78cbeb812a025514dc1bed2f3fe8c4a27",
  turn3Created: "596c172632c0e32e32bc3b59008c93783589cc8bdb3f2efe28d658c0485356b3",
};

describe("the fixed loop keeps the pin in view until a character exists", () => {
  test("a run that creates its character on turn 1 sends exactly the bytes it sent before, on every turn", async () => {
    const { requests, released } = await sent(3, (turn) => turn >= 2, true);
    expect(hash(requests[0])).toBe(BEFORE.turn1);
    expect(hash(requests[1])).toBe(BEFORE.turn2Created);
    expect(hash(requests[2])).toBe(BEFORE.turn3Created);
    expect(released).toBe(1);
    // And, whatever the HUD or the prompt become, exactly what an unpinned run of the same play sends.
    expect(requests).toEqual((await sent(3, (turn) => turn >= 2, false)).requests);
  });

  test("turn 1 is byte-identical whether or not a character is ever created, and carries the pin once, in the launch note", async () => {
    const { requests } = await sent(3, () => false, true);
    expect(hash(requests[0])).toBe(BEFORE.turn1);
    expect(fresh(requests[0])).not.toContain(PIN_LINE);
    expect(fresh(requests[0]).split(SENTENCE)).toHaveLength(2);
  });

  test("every later turn without a character carries the sentence, once", async () => {
    const { requests, released } = await sent(4, () => false, true);
    for (const r of requests.slice(1)) {
      expect(fresh(r)).toContain(`[harness notices]\n${PIN_LINE}`);
      expect(fresh(r).split(SENTENCE)).toHaveLength(2);
    }
    expect(released).toBe(0);
  });

  test("the line stops the turn a character is first seen, and a dropped session does not bring it back", async () => {
    // Created during turn 2, gone again by turn 4.
    const { requests } = await sent(5, (turn) => turn === 3, true);
    expect(fresh(requests[1])).toContain(PIN_LINE);
    for (const r of requests.slice(2)) expect(fresh(r)).not.toContain(SENTENCE);
  });

  test("a run with no pin (the CLI drivers' path, and every run that is not pinned) sees no line", async () => {
    const { requests } = await sent(3, () => false, false);
    expect(hash(requests[0])).toBe(BEFORE.turn1);
    for (const r of requests.slice(1)) expect(fresh(r)).not.toContain(SENTENCE);
  });
});

describe("a createSession off the pin is refused", () => {
  const pin = { race: 1, class: 2 };

  test("only a race or class that is given and differs", () => {
    expect(pinnedStartRefusal(pin, { character: "Kestrel", race: 1, class: 2 })).toBeUndefined();
    // A login of an existing character names neither.
    expect(pinnedStartRefusal(pin, { character: "Kestrel" })).toBeUndefined();
    expect(pinnedStartRefusal(pin, { character: "Kestrel", race: 1 })).toBeUndefined();
    expect(pinnedStartRefusal(pin, { character: "Kestrel", race: 3, class: 2 })).toBe(
      "pinned_start: this run's start is race 1, class 2, and createSession was given race 3, class 2; no character was created",
    );
    expect(pinnedStartRefusal(pin, { character: "Kestrel", class: 4 })).toBe(
      "pinned_start: this run's start is race 1, class 2, and createSession was given class 4; no character was created",
    );
    // A value that is no id is the SDK's to refuse (`invalid_race`, `invalid_class`): a wrong type, not a wrong start.
    expect(pinnedStartRefusal(pin, { character: "Kestrel", race: "1", class: 2 })).toBeUndefined();
    expect(pinnedStartRefusal(pin, { character: "Kestrel", race: "human", class: 2 })).toBeUndefined();
    expect(pinnedStartRefusal(pin, { character: "Kestrel", race: null, class: 2 })).toBeUndefined();
    expect(pinnedStartRefusal(pin, { character: "Kestrel", race: 0, class: 2 })).toBeUndefined();
    expect(pinnedStartRefusal(pin, { character: "Kestrel", race: 1.5, class: 2 })).toBeUndefined();
    expect(pinnedStartRefusal(pin, { character: "Kestrel", race: 3, class: "paladin" })).toBeUndefined();
  });

  test("a matching call that fails leaves the guard armed", async () => {
    const calls: unknown[] = [];
    const client = {
      state: { self: { guid: undefined as string | undefined } },
      async createSession(request: unknown): Promise<unknown> {
        calls.push(request);
        throw new Error("module rejected request: char_create_failed_code_50");
      },
    };
    guardCreateSession(client as never, pin);
    await expect(client.createSession({ character: "Taken", race: 1, class: 2 })).rejects.toThrow(/char_create_failed_code_50/);
    expect(calls).toHaveLength(1);
    await expect(client.createSession({ character: "Other", race: 3, class: 1 })).rejects.toThrow(/^pinned_start: /);
    expect(calls).toHaveLength(1);
  });

  test("the guard sends nothing for a refused call, passes a matching one, and stands down once a character exists", async () => {
    const calls: unknown[] = [];
    const client = {
      state: { self: { guid: undefined as string | undefined } },
      async createSession(request: unknown): Promise<unknown> {
        calls.push(request);
        return { ok: true };
      },
    };
    guardCreateSession(client as never, pin);
    await expect(client.createSession({ character: "Kestrel", race: 3, class: 1 })).rejects.toThrow(/^pinned_start: /);
    expect(calls).toHaveLength(0);
    await client.createSession({ character: "Kestrel", race: 1, class: 2 });
    expect(calls).toHaveLength(1);
    // Created: every later call is today's, whatever it names.
    await client.createSession({ character: "Kestrel", race: 3, class: 1 });
    expect(calls).toHaveLength(2);

    const inWorld = { state: { self: { guid: "0x1" as string | undefined } }, createSession: async (r: unknown) => (calls.push(r), { ok: true }) };
    guardCreateSession(inWorld as never, pin);
    await inWorld.createSession({ character: "Kestrel", race: 3, class: 1 });
    expect(calls).toHaveLength(3);
  });

  test("the pin file reads back, and anything else is no pin", () => {
    expect(parsePinnedStart('{"race":1,"class":2}\n')).toEqual(pin);
    expect(parsePinnedStart("{}")).toBeUndefined();
    expect(parsePinnedStart("not json")).toBeUndefined();
  });

  test("the result note repeats the pin on the refusal and nothing else; the chosen-start note does not read it", () => {
    const refused = { error: "Error: pinned_start: this run's start is race 1, class 2, and createSession was given race 3; no character was created", logs: [] };
    expect(pinnedStartNote(refused, SENTENCE)).toBe(SENTENCE);
    expect(pinnedStartNote({ value: "caught: pinned_start: …", logs: [] }, SENTENCE)).toBe(SENTENCE);
    expect(pinnedStartNote({ error: "module rejected request: char_create_failed_code_50", logs: [] }, SENTENCE)).toBeUndefined();
    expect(pinnedStartNote({ value: "ok", logs: [] }, SENTENCE)).toBeUndefined();
    expect(chosenStartNote(refused)).toBeUndefined();
  });
});

describe("the runner's host lays the pin for the child", () => {
  const hosts: SandboxHost[] = [];
  afterEach(async () => {
    await Promise.all(hosts.splice(0, hosts.length).map((h) => h.stop()));
  });
  function makeHost(resultNote?: (res: SnippetResult) => string | undefined): SandboxHost {
    const dir = tempDir("wrathbench-pin-host-");
    const host = new SandboxHost({
      // Nothing listens: a call that goes through fails on the connection, never as pinned_start.
      moduleUrl: "http://127.0.0.1:9",
      token: "pin-token",
      scratchpad: new Scratchpad(join(dir, "scratchpad.md")),
      snippetTimeoutMs: 10_000,
      pingGraceMs: 1_000,
      ...(resultNote !== undefined ? { resultNote } : {}),
    });
    hosts.push(host);
    return host;
  }
  const pinFile = (host: SandboxHost): string => join((host as unknown as { mirror: string }).mirror, "sandbox", PINNED_START_FILE);

  test("pinStart lays the file, releasePin takes it away for good, and an unpinned host never has one", () => {
    const host = makeHost();
    expect(existsSync(pinFile(host))).toBe(false);
    expect(host.pinHeld).toBe(false);
    host.pinStart({ race: 1, class: 2 });
    expect(parsePinnedStart(readFileSync(pinFile(host), "utf8"))).toEqual({ race: 1, class: 2 });
    expect(host.pinHeld).toBe(true);
    host.releasePin();
    expect(existsSync(pinFile(host))).toBe(false);
    expect(host.pinHeld).toBe(false);
    host.pinStart({ race: 1, class: 2 });
    expect(existsSync(pinFile(host))).toBe(false);
  });

  const attempt = (race: number, klass: number): string =>
    `try { await sdk.createSession({ character: "Kestrel", race: ${race}, class: ${klass} }); return "created"; } catch (e) { throw e; }`;

  test("in the real child, a pinned run's createSession off the pin is refused with the pin said again; a matching one goes out", async () => {
    const host = makeHost((res) => pinnedStartNote(res, SENTENCE));
    host.pinStart({ race: 1, class: 2 });
    const off = await host.evalSnippet(attempt(3, 1));
    expect(off.ok).toBe(false);
    expect(off.error).toContain("pinned_start: this run's start is race 1, class 2, and createSession was given race 3, class 1; no character was created");
    expect(off.notes).toContain(SENTENCE);
    // What the model reads, as every driver's run_snippet renders it.
    const rendered = (await snippetToolResult({} as never, off, {})).text.replace(/^error \(\d+ms\)/, "error (Nms)");
    expect(rendered).toBe(
      "error (Nms)\n" +
        `${SENTENCE}\n` +
        "Error: pinned_start: this run's start is race 1, class 2, and createSession was given race 3, class 1; no character was created",
    );
    const on = await host.evalSnippet(attempt(1, 2));
    expect(on.ok).toBe(false);
    expect(on.error).not.toContain("pinned_start");
    expect(on.notes ?? []).not.toContain(SENTENCE);
  }, 30_000);

  const restart = (host: SandboxHost): Promise<void> => (host as unknown as { restart: (reason: string) => Promise<void> }).restart("test");

  test("a respawned child finds the pin laid again, even after the file was taken from under the host", async () => {
    const host = makeHost();
    host.pinStart({ race: 1, class: 2 });
    expect((await host.evalSnippet(attempt(3, 1))).error).toContain("pinned_start");
    await import("node:fs").then((fs) => fs.rmSync(pinFile(host)));
    await restart(host);
    expect(existsSync(pinFile(host))).toBe(true);
    expect((await host.evalSnippet(attempt(3, 1))).error).toContain("pinned_start");
  }, 30_000);

  test("a child respawned after releasePin carries no guard", async () => {
    const host = makeHost();
    host.pinStart({ race: 1, class: 2 });
    expect((await host.evalSnippet(attempt(3, 1))).error).toContain("pinned_start");
    host.releasePin();
    await restart(host);
    const res = await host.evalSnippet(attempt(3, 1));
    expect(res.ok).toBe(false);
    expect(res.error).not.toContain("pinned_start");
  }, 30_000);

  test("the pin file is written only when it changes", () => {
    const host = makeHost();
    host.pinStart({ race: 1, class: 2 });
    const before = statSync(pinFile(host)).ino;
    host.pinStart({ race: 1, class: 2 });
    (host as unknown as { layPin: () => void }).layPin();
    expect(statSync(pinFile(host)).ino).toBe(before);
    host.pinStart({ race: 3, class: 1 });
    expect(parsePinnedStart(readFileSync(pinFile(host), "utf8"))).toEqual({ race: 3, class: 1 });
  });

  test("in the real child, an unpinned run's createSession goes out whatever it names", async () => {
    const host = makeHost();
    const res = await host.evalSnippet(attempt(3, 1));
    expect(res.ok).toBe(false);
    expect(res.error).not.toContain("pinned_start");
  }, 30_000);
});

describe("which runs are pinned: exactly those whose launch note is the fresh character note", () => {
  const base = { race: 3, class: 3 };
  const of = (o: { config?: { race?: number; class?: number; character?: string | undefined; fanout?: unknown; chooseStart?: true | undefined }; resumed?: boolean; staged?: string; continuation?: unknown }) =>
    pinnedStartOf({ config: { ...base, ...o.config } as never, resumed: o.resumed ?? false, staged: o.staged, continuation: o.continuation });

  test("a fresh launch, and a resume with no character yet", () => {
    expect(of({})).toEqual({ race: 3, class: 3 });
    expect(of({ resumed: true })).toEqual({ race: 3, class: 3 });
  });

  test("never a resume with its character, a staged character, a continuation, fan-out or a chosen start", () => {
    expect(of({ resumed: true, config: { character: "Kestrel" } })).toBeUndefined();
    expect(of({ staged: "Kestrel", config: { character: "Kestrel" } })).toBeUndefined();
    expect(of({ continuation: { from: "run-a", character: "Kestrel", race: 3, class: 3 }, config: { character: "Kestrel" } })).toBeUndefined();
    expect(of({ config: { fanout: { characters: 5 } } })).toBeUndefined();
    expect(of({ config: { chooseStart: true } })).toBeUndefined();
    expect(of({ resumed: true, config: { chooseStart: true } })).toBeUndefined();
  });

  test("a continuation whose predecessor's character is gone is pinned to the predecessor's start, as its fresh launch note already says", () => {
    // run.ts takes the predecessor's race and class and clears chooseStart when
    // the continuation loads, then, finding the character gone, clears the
    // character and the continuation and does not restore chooseStart: the run
    // launches fresh with freshCharacterNote on the predecessor's start.
    expect(of({ continuation: undefined, config: { race: 7, class: 4, character: undefined, chooseStart: undefined } })).toEqual({ race: 7, class: 4 });
  });
});
