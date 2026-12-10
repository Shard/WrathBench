/**
 * A stand-in for the tee's worker (`collector/src/tee-worker.ts`) that fails
 * the way a real lane can, chosen by the store file's name it is started on:
 * `throw.sqlite` throws out of the thread, `lost.sqlite` answers with a lease
 * taken by another collector, anything else with a failure.
 */

import { basename } from "node:path";
import type { TeeReply, TeeRequest } from "../../src/tee-worker";

declare const self: Worker;

self.onmessage = (e: MessageEvent<TeeRequest>) => {
  if (e.data.type === "stop") {
    self.postMessage({ type: "end", end: { kind: "stopped" } } satisfies TeeReply);
    return;
  }
  const how = basename(e.data.path, ".sqlite");
  if (how === "throw") throw new Error("the lane blew up");
  if (how === "lost") self.postMessage({ type: "end", end: { kind: "lost" } } satisfies TeeReply);
  else self.postMessage({ type: "failed", why: "Error: disk I/O error\n    at somewhere" } satisfies TeeReply);
};
