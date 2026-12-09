#!/usr/bin/env bun
/**
 * Publish the public dashboard snapshot to its bucket (any S3-compatible one).
 *
 * The wiring and nothing else: `renderSnapshot` (viewer/snapshot.ts)
 * makes the artifacts, `publishLoop` (infra/publish-core.ts) decides what to
 * PUT and in what order, and this file turns env and flags into those two
 * calls. Everything testable lives in those modules; this one is exercised by
 * running it.
 *
 *   bun infra/publish-dashboard.ts --once   # one pass, then exit (backfill, smoke)
 *   bun infra/publish-dashboard.ts --loop   # a pass every interval (the service)
 *
 * Env, matching the chart's publisher Deployment, compose's `publisher` service and docs/RUNBOOK.md
 * ("Public dashboard"):
 *   WRATHBENCH_RUNS_DIR             default data/runs
 *   WRATHBENCH_CONFIG_DB            the config store; default $WRATHBENCH_DATA/config.sqlite, else data/config.sqlite
 *   WRATHBENCH_PUBLISH_STATE        default data/publish/state.json
 *   WRATHBENCH_PUBLISH_INTERVAL_MS  default 60000
 *   WRATHBENCH_PUBLISH_BATCH        default 8; runs projected per upload flush
 *   WRATHBENCH_PUBLISH_FULL_RENDER_MS  default 21600000 (6 h); the longest a cold run goes unrendered
 *   WRATHBENCH_MODULE_URL           optional; names the worldserver build on info.json
 *   WRATHBENCH_GROUPS               the deployment's groups (viewer/groups.ts); unset is all
 *   S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_BUCKET, S3_ENDPOINT, S3_REGION
 *                                   Bun.S3Client's own names, autoloaded from .env; any
 *                                   S3-compatible bucket (infra/publish-settings.ts)
 *   WRATHBENCH_PUBLISH_VIRTUAL_HOSTED=1  a bucket-in-the-hostname endpoint
 *   WRATHBENCH_PUBLISH_DELAY_MS     default 0; how far the public view trails live play
 *   WRATHBENCH_PUBLISH_HISTORY=0    publish only the current view, not the run history
 *
 * Secret scan: every body is scanned before it is written (`SecretScanner`,
 * runner/src/secret-scan.ts), against the credentials in this process's own
 * environment, every run's session token, and the credential shapes. A body
 * with a finding is withheld (publish-core.ts): a run's new version with one
 * is held back whole, its row kept at the version already published, and the
 * pass flips without it; anything else withheld stops the flip. The log and
 * the state file's `secretScan` say which object, which run and which rule,
 * never the value.
 *
 * Cache-control: the artifact contract carries a per-object header, but Bun's
 * S3 writer cannot send Cache-Control (S3Options has `type` and encodings
 * only, as of 1.4), so objects land without it and the Cloudflare cache rule
 * sets edge and browser TTLs by path instead — 30s on `/v1/manifest.json`,
 * `/v1/live.json` and `/v1/nearby.json`, long on `/v1/snap/*` and `/v1/run/*`. The runbook's rule
 * is therefore load-bearing for freshness as well as for cost.
 */

import { existsSync } from "node:fs";
import { S3Client } from "bun";
import type { ResultRun } from "../viewer/api-types";
import { createRenderer, FULL_RENDER_MS } from "../viewer/snapshot";
import { HOME_EPISODE } from "../dashboard/src/lib/homeladder";
import { OG_KEY, renderOgPng } from "./og-render";
import { ROBOTS_KEY, ROBOTS_TXT } from "./robots";
import { publishLoop, type ObjectStore, type PassRenderer, type SnapshotArtifact, type SnapshotResult } from "./publish-core";
import { describePublishSettings, publishSettingsFromEnv } from "./publish-settings";
import { describeFindings, envSecrets, runTokenSecrets, SecretScanner } from "../runner/src/secret-scan";
import { groupsEnvValue, groupsFromEnv, type Groups } from "../viewer/groups";
import { sqliteStoreNotReady } from "../collector/src/sqlite-store";

const RUNS_DIR = Bun.env.WRATHBENCH_RUNS_DIR ?? "data/runs";
const STATE_PATH = Bun.env.WRATHBENCH_PUBLISH_STATE ?? "data/publish/state.json";
const INTERVAL_MS = Number(Bun.env.WRATHBENCH_PUBLISH_INTERVAL_MS ?? "60000");
/**
 * Runs projected before the pass flushes them to the bucket, drops the bodies
 * and releases the runs' entry indexes from the viewer handle.
 *
 * This is the pass's memory dial, and it is a real one now that the two things
 * that used to swamp it are gone (whole-file scanner reads, and an entry index
 * per run held to the end). Measured on the 1,016-run tree, peak RSS of a
 * `--once` pass: 25 runs 1.08 GB, 8 runs 0.78 GB, 1 run 0.59 GB, for 60–67s
 * either way — the batch buys memory at almost no time, because the per-run
 * work is dominated by reads the pool overlaps within a batch. Eight is the
 * default because it matches that pool's width: a batch smaller than the pool
 * leaves readers idle, and a larger one only holds more at once.
 */
const BATCH = Number(Bun.env.WRATHBENCH_PUBLISH_BATCH ?? "8");
/**
 * How long a cold run may go unrendered (`FULL_RENDER_MS`, six hours): the
 * bound on how stale an input the skip cannot see leaves its objects.
 */
const FULL_RENDER_ENV = Bun.env.WRATHBENCH_PUBLISH_FULL_RENDER_MS;
const FULL_RENDER = FULL_RENDER_ENV === undefined ? FULL_RENDER_MS : Number(FULL_RENDER_ENV);
const MODULE_URL = Bun.env.WRATHBENCH_MODULE_URL;

function fail(message: string): never {
  console.error(`publish-dashboard: ${message}`);
  process.exit(1);
}

const mode = ((): "once" | "loop" => {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--once") return "once";
  if (args.length === 1 && args[0] === "--loop") return "loop";
  fail("usage: bun infra/publish-dashboard.ts --once | --loop (env: docs/RUNBOOK.md, Public dashboard)");
})();

if (!existsSync(RUNS_DIR)) fail(`runs directory ${RUNS_DIR} does not exist`);
/*
 * The deployment's groups (viewer/groups.ts): a group that is off
 * publishes nothing of its own. The publisher is the viewer group's, so with
 * that group off there is nothing for it to do, and it says so rather than
 * publish a site the deployment says it has not got.
 */
let GROUPS: Groups;
try {
  GROUPS = groupsFromEnv(Bun.env);
} catch (e) {
  fail(e instanceof Error ? e.message : String(e));
}
if (!GROUPS.viewer) fail(`WRATHBENCH_GROUPS=${groupsEnvValue(GROUPS)} leaves the viewer group off, and the public site is that group's`);
if (!Number.isFinite(INTERVAL_MS) || INTERVAL_MS < 1000) {
  fail(`WRATHBENCH_PUBLISH_INTERVAL_MS=${Bun.env.WRATHBENCH_PUBLISH_INTERVAL_MS} is not a sane interval`);
}
if (!Number.isInteger(BATCH) || BATCH < 1) {
  fail(`WRATHBENCH_PUBLISH_BATCH=${Bun.env.WRATHBENCH_PUBLISH_BATCH} is not a whole number of runs (1 or more)`);
}
if (!Number.isFinite(FULL_RENDER) || FULL_RENDER < 0) {
  fail(`WRATHBENCH_PUBLISH_FULL_RENDER_MS=${FULL_RENDER_ENV} is not a duration in ms (0 renders every run every pass)`);
}
// Where and how (infra/publish-settings.ts): any S3-compatible bucket, a delay,
// the history or only the current view. S3Client also honours AWS_*-style
// names; this check covers the documented contract, so a half-filled .env
// fails here with the runbook's names rather than mid-pass with the SDK's.
const settingsRead = publishSettingsFromEnv(Bun.env);
if ("error" in settingsRead) fail(settingsRead.error);
const SETTINGS = settingsRead;

// The key pair, bucket, endpoint and region from the environment, as Bun reads them.
const s3 = new S3Client(SETTINGS.virtualHostedStyle ? { virtualHostedStyle: true } : {});
const store: ObjectStore = {
  put: async (path, body, opts) => {
    await s3.write(path, body, { type: opts.contentType });
  },
  delete: async (path) => {
    await s3.delete(path);
  },
};

// One renderer for the process, not one per pass. Its handle reads run rows
// and per-run totals from the derived store (CLICKHOUSE_URL, WRATHBENCH_STORE_DB, or a local one
// the collector fills in memory), so a pass no longer re-reads a trajectory to
// count what it publishes. The one memo a streaming pass does not keep is the
// per-run entry index, which it releases as each batch flushes — see
// `ApiHandle.release`.
const renderer = createRenderer({
  runsDir: RUNS_DIR,
  fullRenderMs: FULL_RENDER,
  ...(MODULE_URL !== undefined ? { moduleUrl: MODULE_URL } : {}),
  groups: GROUPS,
  history: SETTINGS.history,
  delayMs: SETTINGS.delayMs,
});

// The secret scan's known values: this process's own credentials, read once
// (the environment does not change under a running process), and every run's
// session token, read fresh each pass so a run that started since is covered.
const ownSecrets = envSecrets(Bun.env);
const scanner = new SecretScanner(ownSecrets.secrets);
const refreshScanner = (): void => {
  scanner.setKnown([...ownSecrets.secrets, ...runTokenSecrets(RUNS_DIR)]);
};

// The streaming shape: every `BATCH` runs, the artifacts just projected go
// straight to the engine's run wave and are dropped. Same objects, same order,
// same manifest — the pass simply never holds the whole tree at once.
//
// The social card rides along at the end of the pass. It is deliberately NOT
// one of the engine's artifacts: `SnapshotArtifact` is a JSON body addressed
// by a content version, and widening it to carry bytes at a mutable key would
// reach into `needsPut`, `classifyPath`, the pruning window and
// `publish-accept.ts` for one image. `publish-tiles.ts` is the precedent —
// a PUT of its own, outside the transaction.
//
// `published` is the engine's record of the trace windows already in the
// bucket, so a pass renders only the segments that closed since the last one.
const render: PassRenderer = async (sink, published) => {
  // A sqlite store not yet filled (a new deployment on it, or a rebuild) holds
  // only what the collector's first pass has reached: publishing it would
  // publish short listings. The pass is given up before anything is written.
  const notReady = sqliteStoreNotReady();
  if (notReady !== null) throw new Error(`skipping this pass, nothing published: ${notReady}`);
  refreshScanner();
  const result = await renderer(undefined, { sink, batch: BATCH }, published);
  // The card draws the ladder, which is the evals group's. With a delay it
  // waits for its pass to be shown, as the manifest does.
  if (GROUPS.evals) await publishCard(cardDue(result), cardInfoOf(result));
  await publishRobots();
  return result;
};

/**
 * robots.txt at the bucket root, once per process (`infra/robots.ts` says why
 * it exists). Same posture as the card: outside the transaction, never fails a
 * pass, and a restart costs one PUT.
 */
let robotsPublished = false;
async function publishRobots(): Promise<void> {
  if (robotsPublished) return;
  try {
    await s3.write(ROBOTS_KEY, ROBOTS_TXT, { type: "text/plain; charset=utf-8" });
    robotsPublished = true;
    log(`publish: ${ROBOTS_KEY}`);
  } catch (e) {
    log(`publish: ${ROBOTS_KEY} was not written — ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Render the card from the ladder this pass produced, and PUT it if it moved.
 *
 * Why here and not at ship time (2026-09-18): the picture used to be a static
 * asset rendered by `infra/render-og.ts` into `dashboard/public/`, so it
 * changed only when the SPA shipped while the numbers under it changed every
 * pass — the card that Discord unfurled was a week behind the site's own
 * ladder. Rendering it from `result` is what makes "the same data as the
 * snapshot it just wrote" true by construction rather than by cadence.
 *
 * The stamp is remembered in memory rather than in the publish state: an
 * unchanged card costs no PUT, a restart costs exactly one, and the state file
 * stays the engine's own business.
 *
 * Never fails a pass. A card is a nicety; the JSON is the site.
 */
let cardStamp: string | null = null;
/**
 * The ladder the card is drawn from: this pass's, or with a delay the newest
 * one at least the delay old, so the card never runs ahead of the site. Held
 * in memory only: a restart shows the next one a delay later.
 */
const cardQueue: { due: number; ladder: SnapshotArtifact | undefined }[] = [];
function cardDue(result: SnapshotResult): SnapshotArtifact | undefined | null {
  const ladder = result.artifacts.find((a) => a.path.endsWith(`/ladder-${HOME_EPISODE}.json`));
  if (SETTINGS.delayMs === 0) return ladder;
  const now = Date.now();
  cardQueue.push({ due: now + SETTINGS.delayMs, ladder });
  let due: (typeof cardQueue)[number] | undefined;
  while (cardQueue.length > 0 && cardQueue[0]!.due <= now) due = cardQueue.shift();
  return due === undefined ? null : due.ladder;
}

/**
 * What this pass's `info.json` says the card needs: the preview series, which
 * the card leaves out as the homepage's default view does (`homeLadderRuns`,
 * no series picked), and the site's name for the wordmark (`site.name`);
 * each null when it names none.
 */
function cardInfoOf(result: SnapshotResult): { preview: string | null; name: string | null } {
  const info = result.artifacts.find((a) => a.path.endsWith("/info.json"));
  if (info === undefined) return { preview: null, name: null };
  try {
    const body = JSON.parse(info.body) as { previewSeries?: unknown; site?: { name?: unknown } };
    return {
      preview: typeof body.previewSeries === "string" ? body.previewSeries : null,
      name: typeof body.site?.name === "string" ? body.site.name : null,
    };
  } catch {
    return { preview: null, name: null };
  }
}

/** `null`: nothing is due yet (a delay), so the card stays as it is. */
async function publishCard(artifact: SnapshotArtifact | undefined | null, info: { preview: string | null; name: string | null }): Promise<void> {
  if (artifact === null) return;
  try {
    if (artifact === undefined) {
      log(`publish: no ladder-${HOME_EPISODE}.json in this pass — the card is unchanged`);
      return;
    }
    // The card draws text off the ladder before the aggregate wave scans it,
    // so it is scanned here first: a ladder the scan would withhold draws no card.
    const findings = scanner.scan(artifact.body);
    if (findings.length > 0) {
      log(`publish: the card was not updated — its ladder is withheld by the secret scan (${describeFindings(findings)})`);
      return;
    }
    const runs = (JSON.parse(artifact.body) as { runs?: ResultRun[] }).runs ?? [];
    const card = renderOgPng(runs, info);
    if (card.stamp === cardStamp) return;
    await s3.write(OG_KEY, card.png, { type: "image/png" });
    cardStamp = card.stamp;
    log(`publish: card ${OG_KEY} (${card.runs} runs, ${(card.png.length / 1024).toFixed(0)} KiB, ${card.stamp})`);
  } catch (e) {
    log(`publish: the card was not updated — ${e instanceof Error ? e.message : String(e)}`);
  }
}

const abort = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    console.error(`publish-dashboard: ${signal}, finishing the pass in flight`);
    abort.abort();
  });
}

const log = (line: string): void => console.log(`${new Date().toISOString()} ${line}`);
log(`publishing ${RUNS_DIR} -> ${describePublishSettings(SETTINGS)} (${mode}, every ${INTERVAL_MS}ms, ${BATCH} runs per flush)`);
log(
  `secret scan: ${ownSecrets.secrets.length} credential(s) of this process's own and every run's session token, by value, and the credential shapes` +
    (ownSecrets.skipped.length > 0 ? `; not matched by value, too weak or not a value: ${ownSecrets.skipped.join(", ")}` : ""),
);

const summary = await publishLoop(render, store, STATE_PATH, {
  intervalMs: INTERVAL_MS,
  ...(SETTINGS.delayMs > 0 ? { delayMs: SETTINGS.delayMs } : {}),
  once: mode === "once",
  signal: abort.signal,
  log,
  scan: (body) => scanner.scan(body),
});
log(`done: ${summary.passes} passes, ${summary.published} published, ${summary.failed} failed`);
process.exit(summary.passes > 0 && summary.failed === summary.passes ? 1 : 0);
