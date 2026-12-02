/**
 * A record kind the viewer does not serve (`UNSERVED_KINDS`, viewer/tail.ts)
 * is read past as though it were not in the file: a run with a
 * `model_silence` record publishes exactly what the same run without it does,
 * page for page and byte for byte, and the private pages do not show it
 * either. Whether the public site carries the record is the operator's to
 * decide; until then it carries nothing of it.
 */

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { loadRunConfig } from "../../runner/src/config";
import { Trajectory } from "../../runner/src/trajectory";
import { createApi } from "../api";
import { UNSERVED_KINDS } from "../tail";
import { tempDirs } from "../../runner/test/fixtures/temp-dirs";

const tempDir = tempDirs();
const RUN = "run-silence-public";
const T0 = Date.UTC(2030, 0, 2, 9, 0, 0);

const SILENCE = {
  t: "model_silence",
  turn: 2,
  start: T0 + 70_000,
  end: T0 + 473_000,
  durationMs: 403_000,
  after: "tool_result:run_snippet",
  endedBy: { kind: "tool_call", name: "run_snippet", call: 3 },
  retries: 0,
  rollout: { counts: 1, firstCountMs: 301_000, resent: 1, resentAtMs: [301_000], compactions: 0, outputTokens: 640, reasoningTokens: 512, cliTools: {} },
};

/** One run in a runs directory of its own, with or without a silence mid-run and one more after its end (a codex read settled at shutdown). */
async function runsDir(silent: boolean): Promise<string> {
  const runs = tempDir("viewer-unserved-");
  let clock = T0;
  const traj = new Trajectory(join(runs, RUN), { now: () => clock });
  traj.writeMeta({ runId: RUN, harnessVersion: "harness-test", startedAt: T0, config: { ...loadRunConfig({ driver: "openai", model: "test/model" }), runId: RUN, token: "ab12".repeat(16), character: "Testwick" } });
  for (let n = 1; n <= 3; n++) {
    clock = T0 + n * 60_000;
    traj.append({ t: "request", turn: n, adapter: "stub", messages: [{ role: "user", content: `turn ${n}` }] });
    traj.append({ t: "tool_call", turn: n, call: n, name: "run_snippet", args: { code: `return ${n}` }, dispatchTs: clock });
    traj.append({ t: "snippet", turn: n, call: n, code: `return ${n}` });
    traj.append({ t: "snippet_result", turn: n, call: n, name: "run_snippet", isError: false, text: `ok (5ms)\n=> ${n}` });
    traj.append({ t: "response", turn: n, message: { role: "assistant", content: `done ${n}` }, usage: { prompt_tokens: 100, completion_tokens: 10 } });
    if (silent && n === 2) traj.append(SILENCE);
  }
  clock = T0 + 10 * 60_000;
  await traj.setTermination(RUN, "turn-limit", "3 turns");
  if (silent) {
    clock += 5_000;
    traj.append({ ...SILENCE, turn: 3 });
  }
  traj.close();
  return runs;
}

const PAGES = ["", "/entries", "/entries?limit=4", "/entries?from=2&limit=5", "/track"];

async function pages(runs: string, publicMode: boolean): Promise<string[]> {
  const handle = createApi({ runsDir: runs, tilesDir: join(runs, "tiles"), moduleUrl: "http://127.0.0.1:1", publicMode });
  const out: string[] = [];
  for (const p of PAGES) {
    const res = await handle(new Request(`http://x/api/run/${RUN}${p}`));
    out.push(`${p} ${res.status} ${await res.text()}`);
  }
  return out;
}

describe("a kind the viewer does not serve", () => {
  test("model_silence is one, until the operator decides otherwise", () => {
    expect([...UNSERVED_KINDS]).toEqual(["model_silence"]);
  });

  test("the public pages of a run with a silence are the same bytes as without", async () => {
    const [silent, quiet] = [await runsDir(true), await runsDir(false)];
    const a = await pages(silent, true);
    const b = await pages(quiet, true);
    // Not vacuous: the pages served, and the entries are there.
    expect(a.every((p) => / 200 /.test(p))).toBe(true);
    expect(a[1]).toContain('"snippet_result"');
    expect(a).toEqual(b);
    expect(a.join("\n")).not.toContain("model_silence");
  });

  test("the private pages do not show it either: the same but for the file's own bytes and time", async () => {
    // A private page carries each entry's byte range in the file, and the file's size and mtime, which the record moves.
    const fileFacts = (p: string): string => p.replace(/"(start|end|mtime|bytes)":[0-9.]+/g, `"$1":_`);
    const a = await pages(await runsDir(true), false);
    expect(a.every((p) => / 200 /.test(p))).toBe(true);
    expect(a.join("\n")).not.toContain("model_silence");
    expect(a.map(fileFacts)).toEqual((await pages(await runsDir(false), false)).map(fileFacts));
  });
});
