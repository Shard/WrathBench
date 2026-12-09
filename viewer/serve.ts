#!/usr/bin/env bun
/**
 * Operator-facing viewer for run trajectories, live and past.
 *
 *   bun viewer/serve.ts            # from the repo root, on the host
 *
 * This file is only the bind: environment in, `createApi` out. The routes and
 * everything they are allowed to serve live in `api.ts` and the route
 * modules it mounts (`api-*.ts`).
 *
 * Loopback by default. Trajectory content carries game-derived text; the
 * DATA-AND-LEGAL.md posture is no public endpoint and no distribution, so a
 * non-loopback bind is a startup failure unless the operator explicitly opts
 * a trusted private network in with WRATHBENCH_VIEWER_LAN=1. The module stays
 * loopback regardless — LAN viewers can read pages, not reach the server.
 *
 * Everything here reads, unless the admin switch is on (WRATHBENCH_ADMIN=1),
 * which mounts the config API. The runs directory is never written to, and
 * each run.sqlite is opened readonly so a live writer is untouched.
 */

import { existsSync, mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createApi } from "./api";
import { writeHoldFromEnv } from "./write-hold";
import { json } from "./http";
import { SESSION_STORE_ENV, sessionStoreFromEnv } from "../runner/src/session-store";
import { clickhouseConfigFromEnv } from "./clickhouse";
import { storeDbPath } from "../collector/src/sqlite-store";
import { allowedHostsFromEnv } from "./host-guard";
import { adminFromEnv, groupsEnvValue, groupsFromEnv, type Groups } from "./groups";

const REQUIRED_HOST = "127.0.0.1";
const lanOptIn = process.env["WRATHBENCH_VIEWER_LAN"] === "1";
const host = process.env["WRATHBENCH_VIEWER_HOST"] ?? (lanOptIn ? "0.0.0.0" : REQUIRED_HOST);
if (host !== REQUIRED_HOST && !lanOptIn) {
  console.error(
    `refusing to start: WRATHBENCH_VIEWER_HOST=${host}. The viewer serves game-derived ` +
      `trajectory text and binds ${REQUIRED_HOST} unless WRATHBENCH_VIEWER_LAN=1 ` +
      `explicitly opts a trusted private network in (docs/DATA-AND-LEGAL.md).`,
  );
  process.exit(1);
}

/*
 * The names the viewer answers to beyond localhost and IP addresses
 * (`host-guard.ts`, the DNS-rebinding guard): WRATHBENCH_VIEWER_ALLOWED_HOSTS,
 * else the host of WRATHBENCH_VIEWER_URL. A name that is not a host is a
 * startup failure, not a viewer that refuses its own operator.
 */
let allowedHosts: string[];
try {
  allowedHosts = allowedHostsFromEnv(process.env);
} catch (err) {
  console.error(`refusing to start: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

/*
 * What this deployment is made of (`groups.ts`): WRATHBENCH_GROUPS, unset for
 * every group. A group that is off has no pages or routes here. The viewer is
 * itself the viewer group, so a viewer told that group is off refuses to start
 * rather than serve a deployment that says it has none.
 *
 * The admin switch, WRATHBENCH_ADMIN=1, mounts the config API and the admin
 * pages; without it this process has no write route. Never with public mode:
 * the read-only public site never gains a write surface.
 */
let groups: Groups;
try {
  groups = groupsFromEnv(process.env);
} catch (err) {
  console.error(`refusing to start: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
if (!groups.viewer) {
  console.error(`refusing to start: WRATHBENCH_GROUPS=${groupsEnvValue(groups)} leaves the viewer group off, and this is the viewer.`);
  process.exit(1);
}
const admin = adminFromEnv(process.env);
if (admin && process.env["WRATHBENCH_VIEWER_PUBLIC"] === "1") {
  console.error(
    "refusing to start: WRATHBENCH_ADMIN=1 with WRATHBENCH_VIEWER_PUBLIC=1. The admin interface is private only; a public handle never mounts it.",
  );
  process.exit(1);
}

/*
 * A bare session store read beside the runs (`runner/src/session-store.ts`):
 * the directory a standalone wrath-mcp records into (`--record-dir`). Its
 * sessions list and open as runs. Absolute, so the same value means the same
 * directory to the viewer and to a collector beside it. Never with public
 * mode: no launch says what drove such a session, and a public handle would
 * withhold every one anyway.
 */
const sessionStore = sessionStoreFromEnv(process.env);
if (sessionStore !== null && !isAbsolute(sessionStore)) {
  console.error(`refusing to start: ${SESSION_STORE_ENV}=${sessionStore} is not an absolute path.`);
  process.exit(1);
}
if (sessionStore !== null && process.env["WRATHBENCH_VIEWER_PUBLIC"] === "1") {
  console.error(`refusing to start: ${SESSION_STORE_ENV} with WRATHBENCH_VIEWER_PUBLIC=1. A stored session is never published.`);
  process.exit(1);
}

const port = Number(process.env["WRATHBENCH_VIEWER_PORT"] ?? 8090);
const runsDir = process.env["WRATHBENCH_RUNS_DIR"] ?? "data/runs";
/*
 * Minimap tiles, written by the extraction in `minimap/`. Its absence is a
 * normal state, not a startup failure: the map draws a labelled grid where a
 * tile is missing, so it works on a machine that has never run the extraction.
 */
const tilesDir = process.env["WRATHBENCH_MINIMAP_DIR"] ?? "data/minimap";
/*
 * The built SPA, and the only UI there is. Its absence is not a
 * startup failure: the API keeps serving, and every page route answers with the
 * notice that says how to build it.
 */
const dashboardDir = process.env["WRATHBENCH_DASHBOARD_DIR"] ?? "dashboard/dist";
/*
 * The derived store (docs/ARCHITECTURE.md, "The derived store"). Configured,
 * the viewer answers every listing route from ClickHouse; unconfigured, it
 * builds the same rows in memory from the runs directory with the collector's
 * own code, which is what a laptop and a bare clone get. The choice is printed
 * at startup, because "why is this slow" and "why is this empty" have
 * different answers on the two.
 */
const clickhouse = clickhouseConfigFromEnv();
const publicMode = process.env["WRATHBENCH_VIEWER_PUBLIC"] === "1";
/*
 * Public mode withholds minimap tiles, the only Blizzard-derived bytes the
 * viewer serves. This opts one deployment back in — off by default, and a
 * no-op without WRATHBENCH_VIEWER_PUBLIC=1, since a private viewer serves
 * tiles anyway. It reaches the live viewer only: the static public snapshot
 * contains no tile whatever this says.
 */
const tilesPublic = process.env["WRATHBENCH_VIEWER_TILES_PUBLIC"] === "1";
/**
 * Module /health for the worldserver build on /api/info and the admin page's
 * wrath-mcp status; unreachable is fine (null). Unset is tried at the
 * module's loopback default (`createApi`), and read there as not configured.
 */
const moduleUrl = process.env["WRATHBENCH_MODULE_URL"] || undefined;
/*
 * The fleet config `/api/models` reads its roster from is the config store
 * (`WRATHBENCH_CONFIG_DB`, else `$WRATHBENCH_DATA/config.sqlite`), the same
 * one the supervisor runs and `/api/config` edits. An empty store is a
 * labelled empty state on the page rather than a startup failure — the viewer
 * runs on machines that have no fleet at all.
 *
 * An absent runs directory is a bare clone, not a startup failure — the same
 * posture as the tiles, the SPA and the config store: the viewer only
 * ever lists and reads it, so an empty one serves labelled empty states.
 */
if (!existsSync(runsDir)) mkdirSync(runsDir, { recursive: true });

const built = existsSync(join(dashboardDir, "index.html"));
/*
 * Admin writes are held while this image's build is not the fleet's tag, as
 * after a viewer release (`write-hold.ts`); reads are served either way.
 */
const writeHold = admin ? writeHoldFromEnv(process.env) : null;
const handle = createApi({
  runsDir,
  tilesDir,
  dashboardDir: built ? dashboardDir : undefined,
  publicMode,
  tilesPublic,
  ...(moduleUrl !== undefined ? { moduleUrl } : {}),
  allowedHosts,
  groups,
  admin,
  sessionStore,
  writeHold,
});

const server = Bun.serve({
  hostname: host,
  port,
  idleTimeout: 0,
  fetch: (req) =>
    handle(req).catch((err: unknown) =>
      json({ error: err instanceof Error ? err.message : String(err) }, 500),
    ),
});

console.log(
  `wrathbench viewer: http://${host}:${server.port}  (runs: ${runsDir}${sessionStore === null ? "" : `, sessions: ${sessionStore}`}, store:${clickhouse !== null ? clickhouse.url : existsSync(storeDbPath(runsDir)) ? `sqlite ${storeDbPath(runsDir)}` : "local (no CLICKHOUSE_URL, no sqlite store)"})` +
    `  (hosts: localhost, any IP${allowedHosts.map((h) => `, ${h}`).join("")})` +
    `  (groups: ${groupsEnvValue(groups)}${admin ? `; admin on${writeHold !== null ? `, writes held: viewer ${writeHold.viewer}, fleet ${writeHold.fleet}` : ""}` : ""})` +
    (built ? "" : "  [dashboard not built — run `bun run --cwd dashboard build`]") +
    (publicMode
      ? tilesPublic
        ? "  [public mode: raw and scratchpads withheld; tiles served]"
        : "  [public mode: raw, scratchpads and tiles withheld]"
      : ""),
);
