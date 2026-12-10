#!/usr/bin/env bun
/**
 * `bun wb store status`: what the sqlite store file says of itself, read-only.
 * The tee's file when the collector is teeing (`WRATHBENCH_STORE_TEE_DB`), else
 * the store's (`WRATHBENCH_STORE_DB`), else `--store FILE`:
 *
 * - whether its first pass is done, and when (`filled.at`): the marker a
 *   side-by-side trial waits for before `bun wb store compare`, kept in the
 *   file itself, so it is there to read after any restart or log rotation;
 * - its layout, store id, size, writer (the lease's holder and its last beat),
 *   and its runs, series and sealed series.
 *
 *   bun infra/store-status.ts [--store FILE]      here
 *   bun infra/store-status.ts --k8s               in the collector's pod, by `kubectl exec`
 *
 * One read-only sqlite handle, nothing else: on a cluster it runs inside the
 * collector's own container, the only one that mounts the tee's directory.
 */

import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { LEASE_MS } from "../collector/src/sqlite-store";

/** The status lines of the store file at `path`, as of `now`. Pure but for the one read-only open. */
export function storeStatus(path: string, now = Date.now()): string[] {
  const out: string[] = [];
  const say = (label: string, text: string): void => void out.push(`${label.padEnd(10)} ${text}`);
  say("file", path);
  if (!existsSync(path)) {
    say("first pass", "no file yet: the collector has not started on it");
    return out;
  }
  say("size", `${(statSync(path).size / 1048576).toFixed(1)} MB`);
  const db = new Database(path, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const tables = new Set((db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name));
    const layout = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    say("layout", String(layout));
    if (!tables.has("filled")) {
      say("first pass", "not a store file yet (no tables): being laid out");
      return out;
    }
    const filled = db.query("SELECT at FROM filled WHERE id = 1").get() as { at: number } | null;
    say("first pass", filled === null ? "not done: the file is filling, and readers and the comparison refuse it" : `done at ${new Date(filled.at).toISOString()}`);
    if (tables.has("store")) {
      const s = db.query("SELECT store_id, objects FROM store WHERE id = 1").get() as { store_id: string; objects: string | null } | null;
      if (s !== null) say("store id", `${s.store_id}${s.objects === null ? "" : `, objects in ${s.objects}`}`);
    }
    if (tables.has("writer")) {
      const w = db.query("SELECT holder, beat FROM writer WHERE id = 1").get() as { holder: string; beat: number } | null;
      if (w === null) say("writer", "none");
      else {
        const age = Math.round((now - w.beat) / 1000);
        say("writer", `${w.holder}, last beat ${age}s ago${now - w.beat > LEASE_MS ? " (lapsed)" : ""}`);
      }
    }
    const n = (sql: string): number => (db.query(sql).get() as { n: number }).n;
    const sealed = tables.has("series") && (db.query("SELECT 1 FROM pragma_table_info('series') WHERE name = 'sealed_at'").get() !== null);
    say("rows", `${n("SELECT count(*) AS n FROM runs")} runs, ${n("SELECT count(*) AS n FROM series")} series${sealed ? `, ${n("SELECT count(*) AS n FROM series WHERE sealed_at IS NOT NULL")} sealed` : ""}`);
  } finally {
    db.close();
  }
  return out;
}

async function main(argv: string[]): Promise<number> {
  const env = process.env;
  if (argv.includes("--k8s")) {
    const ns = env["WRATHBENCH_K8S_NAMESPACE"] || "wrathbench";
    const release = env["WRATHBENCH_K8S_RELEASE"] || "wrathbench";
    // In the collector's own container: the one that mounts the tee's directory. A read, nothing created.
    const p = Bun.spawn(["kubectl", "-n", ns, "exec", `deploy/${release}-collector`, "-c", "collector", "--", "bun", "infra/store-status.ts", ...argv.filter((a) => a !== "--k8s")], {
      stdout: "inherit",
      stderr: "inherit",
    });
    return await p.exited;
  }
  const i = argv.indexOf("--store");
  const path = (i >= 0 ? argv[i + 1] : undefined) ?? env["WRATHBENCH_STORE_TEE_DB"] ?? env["WRATHBENCH_STORE_DB"] ?? "";
  if (path === "") {
    console.error("store-status: no sqlite store here (no WRATHBENCH_STORE_TEE_DB or WRATHBENCH_STORE_DB): --store FILE, or the collector is not teeing");
    return 2;
  }
  for (const line of storeStatus(path)) console.log(line);
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
