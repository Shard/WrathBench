/**
 * The start a run's record shows it played (`observedStartOf`), read off a
 * session record the stack's own `SessionWriter` wrote, and the one
 * comparison the campaigns page and `inspect campaign` flag a run by
 * (`offStart`): either reading off the pin, the record named first.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionWriter, type SessionCharacter } from "@wrathbench/mcp/record";
import { offStart } from "../src/campaign-def";
import { observedStartOf } from "../src/run-reader";

const root = mkdtempSync(join(tmpdir(), "wb-observed-start-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let seq = 0;
/** A run directory whose record (`session/`, or a fan-out character's `sessions/<Name>/`) saw this character; null is none in the world yet. */
async function recorded(character: SessionCharacter | null, where = "session"): Promise<string> {
  const dir = join(root, `run-${++seq}`);
  const writer = new SessionWriter({ dir: join(dir, where), id: `5e5510aa0c0ffe${String(seq).padStart(2, "0")}`, stack: { version: "test" }, now: () => 1000, log: () => {} });
  writer.open();
  writer.ingest({ trace: { rows: [], dropped: 0 }, events: { rows: [], dropped: 0 }, nearby: { rows: [], dropped: 0, through: 0 }, moves: [], character, stream: { connected: true, events: 1, seq: 1 } });
  await writer.close();
  return dir;
}

describe("observedStartOf", () => {
  test("the record's character: its race and class as the server reported them", async () => {
    expect(observedStartOf(await recorded({ guid: "7", name: "Testwick", race: 1, class: 1 }))).toEqual({ race: 1, class: 1 });
    expect(observedStartOf(await recorded({ guid: "8", name: "Testwick", race: 4, class: 4 }))).toEqual({ race: 4, class: 4 });
  });

  test("the last character the session drove, when it changed", async () => {
    const dir = join(root, "recreated");
    const writer = new SessionWriter({ dir: join(dir, "session"), id: "5e5510aa0c0ffeee", stack: { version: "test" }, now: () => 1000, log: () => {} });
    writer.open();
    const drain = (character: SessionCharacter) => ({ trace: { rows: [], dropped: 0 }, events: { rows: [], dropped: 0 }, nearby: { rows: [], dropped: 0, through: 0 }, moves: [], character, stream: { connected: true, events: 1, seq: 1 } });
    writer.ingest(drain({ guid: "7", name: "Firsty", race: 1, class: 4 }));
    writer.ingest(drain({ guid: "9", name: "Second", race: 1, class: 1 }));
    await writer.close();
    expect(observedStartOf(dir)).toEqual({ race: 1, class: 1 });
  });

  test("no observation: no character yet, neither id reported, a fan-out run, no record, a record of another format", async () => {
    expect(observedStartOf(await recorded(null))).toBeNull();
    expect(observedStartOf(await recorded({ guid: "7", name: null, race: null, class: null }))).toBeNull();
    expect(observedStartOf(await recorded({ guid: "7", name: "Alfa", race: 1, class: 1 }, "sessions/Alfa"))).toBeNull();
    const bare = join(root, "no-record");
    mkdirSync(bare, { recursive: true });
    writeFileSync(join(bare, "meta.json"), JSON.stringify({ config: { race: 1, class: 1 } }));
    expect(observedStartOf(bare)).toBeNull();
    mkdirSync(join(bare, "session"));
    writeFileSync(join(bare, "session", "session.json"), JSON.stringify({ format: "something-else", id: "x", character: { guid: "1", name: "X", race: 2, class: 1 } }));
    expect(observedStartOf(bare)).toBeNull();
  });

  test("one id reported: the other reads as unrecorded", async () => {
    expect(observedStartOf(await recorded({ guid: "7", name: "Testwick", race: 3, class: null }))).toEqual({ race: 3, class: null });
  });
});

describe("offStart", () => {
  const pin = { race: 1, class: 1 };
  test("either reading off the pin flags the run, the record named first: what was played", () => {
    expect(offStart(pin, { race: 1, class: 1 }, { race: 1, class: 1 })).toBeNull();
    expect(offStart(pin, { race: 1, class: 1 }, { race: 1, class: 4 })).toEqual({ start: { race: 1, class: 4 }, seen: "record" });
    expect(offStart(pin, { race: 1, class: 2 }, { race: 1, class: 4 })).toEqual({ start: { race: 1, class: 4 }, seen: "record" });
    // A launch off its pin is still flagged when the character matched: the model was told another start.
    expect(offStart(pin, { race: 1, class: 2 }, { race: 1, class: 1 })).toEqual({ start: { race: 1, class: 2 }, seen: "launch" });
  });

  test("with no record, the launch config, as the page read it before", () => {
    expect(offStart(pin, { race: 1, class: 1 }, null)).toBeNull();
    expect(offStart(pin, { race: 4, class: 1 }, null)).toEqual({ start: { race: 4, class: 1 }, seen: "launch" });
    expect(offStart(pin, { race: null, class: null }, null)).toBeNull();
  });

  test("no pin, no flag; an unrecorded id never disagrees", () => {
    expect(offStart(undefined, { race: 4, class: 4 }, { race: 4, class: 4 })).toBeNull();
    expect(offStart(pin, { race: 1, class: 1 }, { race: 1, class: null })).toBeNull();
  });
});
