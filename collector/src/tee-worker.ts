/**
 * The tee's sqlite lane, in its own thread (`tee.ts`): one `runSqliteLane`,
 * started by a `start` message, stopped by a `stop` one, answered with an
 * `end` saying how it ended. Its folds and its transactions are synchronous,
 * which on the ClickHouse lane's event loop would hold that lane's inserts
 * for as long as they take; here they hold only this thread.
 */

import type { CollectorConfig } from "./config";
import { runSqliteLane, type LaneEnd } from "./sqlite-lane";
import { sealingOf } from "./sqlite-store";

declare const self: Worker;

export type TeeRequest = { type: "start"; path: string; cfg: CollectorConfig; once: boolean; replay: boolean } | { type: "stop" };
export type TeeReply = { type: "end"; end: LaneEnd } | { type: "failed"; why: string };

const controller = new AbortController();
const log = (m: string): void => console.log(m.replace(/^collector: /, "collector (sqlite tee): "));

self.onmessage = (e: MessageEvent<TeeRequest>) => {
  const msg = e.data;
  if (msg.type === "stop") {
    controller.abort();
    return;
  }
  // The tee's file is the comparison's alone: one another build laid out is filled again, not refused.
  runSqliteLane({ path: msg.path, cfg: msg.cfg, once: msg.once, replay: msg.replay, signal: controller.signal, log, rebuildOtherLayout: true, seal: sealingOf(true) }).then(
    (end) => self.postMessage({ type: "end", end } satisfies TeeReply),
    (err: unknown) => self.postMessage({ type: "failed", why: err instanceof Error ? (err.stack ?? err.message) : String(err) } satisfies TeeReply),
  );
};
