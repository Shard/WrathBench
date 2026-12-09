import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countingBodyStore, dirBodyStore, pushRun, tailLines } from "../body-store";

const roots: string[] = [];
afterAll(() => {
  for (const d of roots) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "body-store-"));
  roots.push(d);
  return d;
}

describe("the directory backend is today's runs tree", () => {
  const root = tmp();
  mkdirSync(join(root, "run-a", "session"), { recursive: true });
  mkdirSync(join(root, "archive", "run-old"), { recursive: true });
  const lines = Array.from({ length: 500 }, (_, i) => JSON.stringify({ t: "x", i }));
  writeFileSync(join(root, "run-a", "trajectory.jsonl"), `${lines.join("\n")}\n`);
  writeFileSync(join(root, "run-a", "session", "live.json"), "{}");
  writeFileSync(join(root, "archive", "run-old", "meta.json"), '{"runId":"run-old"}');

  test("a key is <run-id>/<path>, and an archived run keeps its key", async () => {
    const s = dirBodyStore(root);
    expect(await s.size("run-old/meta.json")).toBe(19);
    expect(new TextDecoder().decode(await s.range("run-old/meta.json", 2, 7))).toBe("runId");
    expect((await s.list("run-a/")).sort()).toEqual(["run-a/session/live.json", "run-a/trajectory.jsonl"]);
    expect(await s.size("run-a/nothing")).toBeNull();
  });

  test("a tail is a few ranged reads, not the file", async () => {
    const s = countingBodyStore(dirBodyStore(root));
    const last = await tailLines(s, "run-a/trajectory.jsonl", 3, 64);
    expect(last.map((l) => (JSON.parse(l) as { i: number }).i)).toEqual([497, 498, 499]);
    expect(s.counts.head).toBe(1);
    expect(s.counts.get).toBeLessThanOrEqual(3);
    expect(s.counts.bytes).toBeLessThan(200);
  });

  test("an ended run is pushed file by file", async () => {
    const to = countingBodyStore(dirBodyStore(tmp()));
    expect(await pushRun(join(root, "run-a"), "run-a", to)).toBe(2);
    expect(to.counts.put).toBe(2);
    expect(await to.size("run-a/session/live.json")).toBe(2);
  });
});
