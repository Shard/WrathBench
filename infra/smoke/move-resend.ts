/**
 * Steering by re-sending: a `move_to` that supersedes a running one goes on
 * from where the character is, so a walk re-sent at any rate covers what a
 * single one does, and never more (wrath-mcp/module/PROTOCOL.md, `move_to`).
 *
 * It used to start again from the server's last heartbeat, up to 500ms
 * behind: re-sent every 100 to 350ms a character never left the spot. From
 * the human start in Northshire toward a point about 40 yards off, for
 * WINDOW_MS each:
 *   1. one move, the measure for the rest;
 *   2. the same move re-sent every 100, 250, 350 and 600ms: each covers at
 *      least COVERED of it;
 *   3. moves alternating between two points every 200ms, the way a chase is
 *      steered: the run is not lost at a turn either;
 *   4. a move refused mid-walk: its `pos` is where the character had got to.
 * And in all of them the server's position never gets ahead of run speed.
 * The distances are the server's, read once the character has stopped.
 *
 * On demand, about two minutes; no dependencies, one account.
 *
 *   bun wb smoke move-resend
 *   bun wb --local smoke move-resend   # the quickstart
 *
 * MODULE_HOST / MODULE_PORT name the module, MODULE_ACCOUNT the account
 * (default PROBE).
 */

import { moduleBase, moduleWsBase, moduleRequest } from "./lib/module";
import { smokeToken } from "./lib/session";
import { checks, failAndExit as fail, taggedLog } from "./lib/report";
import { openEventStream, waitForEvent } from "./lib/events";
import { deletePreviousThroughLinger } from "./lib/character";
import { dist2d } from "./lib/geo";

type Point = { x: number; y: number; z: number };

const TOKEN = smokeToken("move-resend");
const CHARACTER = "Smokesteer";
const ACCOUNT = process.env.MODULE_ACCOUNT ?? "PROBE";
const HOME: Point = { x: -8949.95, y: -132.49, z: 83.53 };
const FAR: Point = { x: -8908.5, y: -137.9, z: 80.9 };
/** The chase's two marks, either side of the way to FAR. */
const MARKS: readonly Point[] = [{ x: -8911, y: -128, z: 81.5 }, { x: -8911, y: -146, z: 81.5 }];
const RUN = 7;
const WINDOW_MS = 4000;
/** The share of a single move a re-sent one covers at least: a world tick or two is lost at the ends. */
const COVERED = 0.93;
/** How far a reading may sit over run speed times its time: the HTTP round trip the window is timed over. */
const AHEAD_YARDS = 1;

const log = taggedLog("resend");
const req = moduleRequest(moduleBase());
const events: any[] = [];
const { check, totals } = checks(log);

async function act(body: Record<string, unknown>): Promise<any> {
  const r = await req("POST", "/action", { token: TOKEN, ...body });
  if (r.status !== 200 || !r.json?.ok) fail(`${JSON.stringify(body)}: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
}
const verdict = (moveId: number, ms = 30_000) =>
  waitForEvent(events, (e) => e.opcode === "WB_MOVE_RESULT" && e.data?.moveId === moveId, ms, `the verdict of move ${moveId}`, fail, { pollMs: 20 });
/** Where the module says the character is: a move past the reach is refused with it. */
async function where(): Promise<Point> {
  const r = await verdict((await act({ action: "move_to", x: HOME.x + 1000, y: HOME.y, z: HOME.z })).moveId);
  if (r.data.status !== "too_far") fail(`a 1000y move answered ${r.data.status}`);
  return r.data.pos;
}
async function goHome(): Promise<Point> {
  for (let i = 0; i < 2; ++i) {
    const r = await verdict((await act({ action: "move_to", ...HOME })).moveId);
    if (r.data.status !== "arrived") fail(`the walk home ended ${JSON.stringify(r.data)}`);
  }
  await Bun.sleep(300);
  return where();
}

/** Run for WINDOW_MS, re-sending every `everyMs` (0: never); how far the server has the character, along its way and from the start. */
async function run(everyMs: number, target: (i: number) => Point): Promise<{ run: number; ms: number; sent: number; over: number }> {
  const from = await goHome();
  const mark = events.length;
  const t0 = performance.now();
  const sends = everyMs ? Math.ceil(WINDOW_MS / everyMs) : 1;
  for (let i = 0; i < sends; ++i) {
    await Bun.sleep(Math.max(0, t0 + i * everyMs - performance.now()));
    await act({ action: "move_to", ...target(i) });
  }
  await Bun.sleep(Math.max(0, t0 + WINDOW_MS - performance.now()));
  await act({ action: "stop" });
  const ms = performance.now() - t0;
  await Bun.sleep(400);
  const end = await where();
  // The server's position at each verdict since: the way it went, and its worst lead on run speed.
  const seen = events.slice(mark).filter((e) => e.opcode === "WB_MOVE_RESULT" && (e.data.status === "superseded" || e.data.status === "stopped"));
  let way = 0;
  let at: Point = from;
  let over = -Infinity;
  const first = seen[0]?.ts as number | undefined;
  for (const e of seen) {
    way += dist2d(at, e.data.pos);
    at = e.data.pos;
    if (first !== undefined && everyMs) over = Math.max(over, way - (RUN * (e.ts - first + everyMs)) / 1000);
  }
  way += dist2d(at, end);
  over = Math.max(over, way - (RUN * ms) / 1000);
  return { run: way, ms, sent: sends, over };
}

const line = (r: Awaited<ReturnType<typeof run>>) =>
  `${r.run.toFixed(1)}y in ${(r.ms / 1000).toFixed(2)}s, ${r.sent} moves, ${((r.run * 1000) / r.ms).toFixed(2)} y/s, at most ${r.over.toFixed(2)}y ahead of run speed`;

await deletePreviousThroughLinger({ token: TOKEN, account: ACCOUNT, character: CHARACTER, log, fail, request: req });
const ws = await openEventStream(moduleWsBase(), TOKEN, (e) => events.push(e));
await Bun.sleep(200);
const session = await req("POST", "/session", { token: TOKEN, account: ACCOUNT, character: CHARACTER, race: 1, class: 1 });
if (session.status !== 200 || !session.json?.inWorld) fail(`session: ${session.status} ${JSON.stringify(session.json)}`);
await Bun.sleep(2000);

let single = 0;
await check("one move", async () => {
  const r = await run(0, () => FAR);
  single = r.run;
  return [single > RUN * (WINDOW_MS / 1000) * COVERED && r.over <= AHEAD_YARDS ? "PASS" : "FAIL", line(r)];
});
for (const every of [100, 250, 350, 600])
  await check(`re-sent every ${every}ms`, async () => {
    const r = await run(every, () => FAR);
    return [r.run >= single * COVERED && r.over <= AHEAD_YARDS ? "PASS" : "FAIL", `${line(r)}, ${((100 * r.run) / single).toFixed(0)}% of one move`];
  });
await check("two marks in turn every 200ms", async () => {
  const r = await run(200, (i) => MARKS[i % 2]!);
  return [r.run >= single * COVERED && r.over <= AHEAD_YARDS ? "PASS" : "FAIL", `${line(r)}, ${((100 * r.run) / single).toFixed(0)}% of one move`];
});
await check("a move refused mid-walk", async () => {
  const from = await goHome();
  const t0 = performance.now();
  await act({ action: "move_to", ...FAR });
  await Bun.sleep(2400); // between heartbeats
  const at = dist2d(from, await where());
  const ran = (RUN * (performance.now() - t0)) / 1000;
  await Bun.sleep(400);
  const settled = dist2d(from, await where());
  const ok = at > ran - 1.5 && at <= ran + AHEAD_YARDS && Math.abs(settled - at) < 0.5;
  return [ok ? "PASS" : "FAIL", `its pos is ${at.toFixed(1)}y along of ${ran.toFixed(1)}y run, and the character stands at ${settled.toFixed(1)}y`];
});

const failed = totals();
await req("DELETE", "/session", { token: TOKEN });
ws.close();
console.log(failed ? "[resend] FAIL" : "PASS: move-resend");
process.exit(failed ? 1 : 0);
