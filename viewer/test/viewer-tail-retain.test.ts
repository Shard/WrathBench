/**
 * The trajectory index holds only its newest `ENTRY_RETAIN` entries whole
 * (`viewer/tail.ts`): every older trajectory line is its skeleton, and
 * `window` summarises it again off the file. Held whole, a long freeplay
 * run's index was every summary at once, over a gigabyte for a 544 MB
 * trajectory, built while the public publisher rendered that run's track.
 * What it serves must not move: every window, the token and speed figures and
 * the raw lines are the ones an index of everything gives, a line that will
 * not parse included, and the cache's own scan holds nothing back.
 */

import { describe, expect, test } from "bun:test";
import { appendFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTailCache } from "../api-tails";
import { ENTRY_RETAIN, TrajectoryTail } from "../tail";
import { materialiseV1p1 } from "../../runner/test/fixtures/v1p1";
import { tempDirs } from "../../runner/test/fixtures/temp-dirs";

const tempDir = tempDirs();
const RETAIN = 6;
const SKELETON_KEYS = new Set(["i", "t", "ts", "start", "end", "turn"]);

/** Turns of a model's request, reply, snippet and result, with the state, actions and events between them, and one torn line. */
function lines(turns: number, from = 0): string[] {
  const out: string[] = [];
  for (let k = from; k < from + turns; k++) {
    const ts = 1_800_000_000_000 + k * 10_000;
    out.push(JSON.stringify({ t: "request", ts, turn: k, adapter: "openai", messages: [{ role: "user", content: `turn ${k}` }] }));
    out.push(JSON.stringify({ t: "response", ts: ts + 1000, turn: k, message: { content: `reply ${k} `.repeat(50) }, usage: { prompt_tokens: 100 + k, completion_tokens: 20 + k } }));
    out.push(JSON.stringify({ t: "snippet", ts: ts + 1100, turn: k, code: `await moveTo(${k});`.repeat(40) }));
    out.push(JSON.stringify({ t: "actions", ts: ts + 1200, turn: k, actions: [{ op: "move", n: k }], dropped: { notes: k } }));
    out.push(JSON.stringify({ t: "snippet_result", ts: ts + 2000, turn: k, name: "run", isError: k % 5 === 0, text: `ok ${k} `.repeat(300) }));
    out.push(JSON.stringify({ t: "state", ts: ts + 3000, level: 1 + (k >> 2), xp: k * 10, map: 0, x: k, y: -k }));
    out.push(JSON.stringify({ t: "events_served", ts: ts + 3500, via: "wake", events: [{ opcode: "SMSG_ATTACKSTART" }, { opcode: "SMSG_MONSTER_MOVE" }] }));
    if (k === 3) out.push('{"t":"state","ts":17');
  }
  return out;
}

function fixture(turns: number): string {
  const path = join(tempDir("wrathbench-tail-retain-"), "trajectory.jsonl");
  writeFileSync(path, `${lines(turns).join("\n")}\n`);
  return path;
}

describe("the trajectory index keeps its newest entries whole", () => {
  test("older lines are skeletons, so what it holds whole does not grow with the file", async () => {
    const tail = new TrajectoryTail(fixture(20), undefined, RETAIN);
    await tail.scan();
    const whole = tail.entries.filter((e) => Object.keys(e).some((k) => !SKELETON_KEYS.has(k)) && e.t !== "request" && e.t !== "response" && e.t !== "unparseable-line");
    expect(tail.entries.length).toBeGreaterThan(100);
    expect(whole.length).toBeLessThanOrEqual(RETAIN);
    expect(ENTRY_RETAIN).toBeGreaterThanOrEqual(1000);
  });

  test("every window, raw line and figure is the one an index of everything gives", async () => {
    const path = fixture(20);
    const all = new TrajectoryTail(path, undefined, Number.MAX_SAFE_INTEGER);
    const kept = new TrajectoryTail(path, 97, RETAIN);
    await all.scan();
    await kept.scan();
    const n = all.entries.length;
    expect(kept.entries.length).toBe(n);
    expect(kept.window(0, n)).toEqual(all.entries);
    expect(kept.window(10, 40)).toEqual(all.entries.slice(10, 40));
    expect(kept.window(n - 3, n + 5)).toEqual(all.entries.slice(n - 3));
    expect(kept.entries.some((e) => e.t === "unparseable-line")).toBe(true);
    expect(kept.tokens).toEqual(all.tokens);
    expect(kept.tps).toEqual(all.tps);
    expect(kept.reportedCostUsd).toEqual(all.reportedCostUsd);
    for (const i of [0, 5, 31, n - 1]) expect(await kept.raw(i)).toBe(await all.raw(i));
  });

  test("a file that grows past the window keeps the same feed", async () => {
    const path = fixture(4);
    const all = new TrajectoryTail(path, undefined, Number.MAX_SAFE_INTEGER);
    const kept = new TrajectoryTail(path, undefined, RETAIN);
    await all.scan();
    await kept.scan();
    appendFileSync(path, `${lines(6, 4).join("\n")}\n`);
    const added = await kept.scan();
    await all.scan();
    expect(added.length).toBeGreaterThan(RETAIN);
    expect(kept.window(0, kept.entries.length)).toEqual(all.entries);
  });

  test("the shared cache's scan hands nothing back to hold", async () => {
    const path = fixture(3);
    const cache = createTailCache();
    const tail = cache.tailFor("run", join(path, ".."));
    expect(await cache.scan("run", tail)).toBeUndefined();
    expect(tail.entries.length).toBeGreaterThan(0);
  });

  test("multi-byte text, CRLF lines and a torn last line read the same across windows as the file grows", async () => {
    const path = join(tempDir("wrathbench-tail-retain-"), "trajectory.jsonl");
    const line = (k: number): string => JSON.stringify({ t: "snippet_result", ts: 1e12 + k, turn: k, name: "run", text: `héllo 世界 🐉 ${k} `.repeat((k % 7) + 1) });
    let body = "";
    for (let k = 0; k < 50; k++) body += line(k) + (k % 3 === 0 ? "\r\n" : "\n");
    writeFileSync(path, body + line(50).slice(0, 20));
    const all = new TrajectoryTail(path, 13, Number.MAX_SAFE_INTEGER);
    const kept = new TrajectoryTail(path, 13, 3);
    await all.scan();
    await kept.scan();
    expect(kept.entries).toHaveLength(50);
    expect(kept.window(0, 50)).toEqual(all.entries);
    appendFileSync(path, `${line(50).slice(20)}\n${line(51)}\n`);
    await all.scan();
    await kept.scan();
    expect(kept.entries).toHaveLength(52);
    expect(kept.window(0, 52)).toEqual(all.entries);
    expect(kept.window(0, 52).some((e) => e.t === "unparseable-line")).toBe(false);
  });

  /** A tail over `path` with skeletons, read, and the file then changed by `change`: it must read as a fresh tail of the new file does. */
  async function afterChange(path: string, change: () => void): Promise<void> {
    const kept = new TrajectoryTail(path, undefined, RETAIN);
    await kept.scan();
    const gen = kept.generation;
    change();
    await kept.scan();
    const fresh = new TrajectoryTail(path, undefined, Number.MAX_SAFE_INTEGER);
    await fresh.scan();
    expect(kept.generation).toBe(gen + 1);
    expect(kept.window(0, kept.entries.length)).toEqual(fresh.entries);
    expect(kept.tokens).toEqual(fresh.tokens);
  }

  test("a file replaced by another at the path (a new inode), as large or larger, is re-read whole", async () => {
    const path = fixture(10);
    await afterChange(path, () => {
      const next = `${path}.next`;
      writeFileSync(next, `${lines(14, 100).join("\n")}\n`);
      renameSync(next, path);
    });
  });

  test("a file rewritten in place under what was read, larger, is re-read whole", async () => {
    const path = fixture(10);
    // The same inode: the bytes moved by five leading newlines, so every range read would name the wrong line.
    await afterChange(path, () => writeFileSync(path, `${"\n".repeat(5)}${lines(12).join("\n")}\n`));
  });

  test("a file that shrank is re-read whole", async () => {
    const path = fixture(10);
    await afterChange(path, () => writeFileSync(path, `${lines(3, 50).join("\n")}\n`));
  });

  test("a v1 run's session record rows stay whole beside the trajectory's skeletons", async () => {
    const dir = materialiseV1p1(tempDir("wrathbench-tail-retain-v1-"));
    const path = join(dir, "trajectory.jsonl");
    const all = new TrajectoryTail(path, undefined, Number.MAX_SAFE_INTEGER);
    const kept = new TrajectoryTail(path, undefined, 4);
    await all.scan();
    await kept.scan();
    const n = all.entries.length;
    // Both kinds are in the feed, and the old trajectory lines are skeletons.
    expect(all.entries.some((e) => e.start < 0)).toBe(true);
    expect(kept.entries.slice(0, n - 4).some((e) => e.start >= 0 && e.t === "state" && Object.keys(e).length <= 6)).toBe(true);
    expect(kept.window(0, n)).toEqual(all.entries);
    expect(kept.leveling).toEqual(all.leveling);
    for (const i of [0, Math.floor(n / 2), n - 1]) expect(await kept.raw(i)).toBe(await all.raw(i));
  });
});
