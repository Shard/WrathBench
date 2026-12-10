/**
 * A fresh stub launch of `run.ts` as a subprocess, against a fake module that
 * answers only the character listing: hygiene reads an empty account, and the
 * stub's turns run with no game behind them. For tests that need what a run's
 * first request carried, which only a whole launch assembles.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StubTurn } from "../../src/adapter";
import { readTrajectory } from "../../src/trajectory";

const RUN_TS = join(import.meta.dir, "..", "..", "src", "run.ts");

export interface StubLaunch {
  code: number;
  stderr: string;
  runDir: string;
  /** The first request's turn message and system hash, or null when no request was made. */
  first: { user: string; systemHash: string } | null;
}

/**
 * Launch `run-x` under `runsDir` with the stub driver for one turn; `extra` is
 * appended to the argv. `driver` replaces the stub's own flags, for a launch
 * on another driver that needs no endpoint (the module alone). `turns` is the
 * stub's script in place of one plain reply, for a launch whose turn calls a
 * tool.
 */
export async function stubLaunch(
  runsDir: string,
  extra: string[],
  env: Record<string, string | undefined> = {},
  driver?: string[],
  turns: StubTurn[] = [{ content: "hello", toolCalls: [] }],
): Promise<StubLaunch> {
  mkdirSync(runsDir, { recursive: true });
  const server = Bun.serve({
    port: 0,
    fetch: (req) =>
      new URL(req.url).pathname === "/characters" ? Response.json({ ok: true, enum: { count: 0, characters: [] } }) : new Response("not found", { status: 404 }),
  });
  const url = `http://127.0.0.1:${server.port}`;
  const script = join(runsDir, "stub.json");
  writeFileSync(script, JSON.stringify(turns));
  try {
    const proc = Bun.spawn({
      cmd: [
        process.execPath,
        RUN_TS,
        ...(driver ?? ["--driver", "stub", "--stub", script]),
        "--runs-dir",
        runsDir,
        "--module-url",
        url,
        "--account",
        "RUNNER2",
        "--step-interval-ms",
        "0",
        "--max-turns",
        "1",
        "--run-id",
        "run-x",
        "--token",
        "0123456789abcdef0123456789abcdef",
        ...extra,
      ],
      cwd: runsDir,
      // The repository's .env may carry the real module secret; the fake module issues no lease.
      env: { ...process.env, WRATHBENCH_MODULE_URL: url, WRATHBENCH_MODULE_SECRET: undefined, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const stderr = await new Response(proc.stderr).text();
    const code = await proc.exited;
    const runDir = join(runsDir, "run-x");
    let first: StubLaunch["first"] = null;
    try {
      const req = readTrajectory(runDir).find((r) => r.t === "request") as { user?: string; systemHash?: string } | undefined;
      if (req !== undefined) first = { user: req.user ?? "", systemHash: req.systemHash ?? "" };
    } catch {
      // No trajectory: the launch was refused before writing one.
    }
    return { code, stderr, runDir, first };
  } finally {
    server.stop(true);
  }
}

/** The `[harness notices]` section of a turn message, as rendered. */
export function noticesOf(user: string): string {
  const m = /\[harness notices\]\n(?:- .*(?:\n|$))*/.exec(user);
  return m === null ? "" : m[0].trimEnd();
}
