/**
 * Where an API response's time went, said in its `Server-Timing` header: the
 * whole request, the derived store's share of it and the encoding's
 * (`compress.ts`). So a slow page explains itself in the browser's network
 * panel, without a `query_log` dig. Nothing is logged and nothing is kept: the
 * figures live for one request.
 *
 * The store's share is the time this request spent waiting on store reads,
 * each read timed from the request's own side and summed. Reads a route makes
 * in parallel overlap, so the sum can exceed the request's own time; a read
 * another request started and this one shares (`sharedStore`) counts for both,
 * as both waited on it. A listing served while its next build runs behind it
 * (`allResultRuns`) shows no store time at all, which is the point of it: the
 * build is on no request's clock. A request that waits on a build another
 * started shows that wait in its total and not as store time.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { RunStore } from "./clickhouse";

/** One request's store reads so far. */
export interface StoreClock {
  ms: number;
  reads: number;
}

const current = new AsyncLocalStorage<StoreClock>();

/** Run `fn` with a fresh store clock, which every store read under it adds to. */
export function withStoreClock<T>(fn: () => Promise<T>): { clock: StoreClock; result: Promise<T> } {
  const clock: StoreClock = { ms: 0, reads: 0 };
  return { clock, result: current.run(clock, fn) };
}

/** Run `fn` on no request's clock: work a request starts and does not wait for, such as a listing built behind it. */
export function outsideStoreClock<T>(fn: () => T): T {
  return current.exit(fn);
}

/** The store, every read timed onto the clock of the request that made it, if any. */
export function timedStore(store: RunStore): RunStore {
  const timed = <A extends unknown[], T>(read: (...args: A) => Promise<T>) =>
    (...args: A): Promise<T> => {
      const clock = current.getStore();
      if (clock === undefined) return read(...args);
      const t0 = performance.now();
      return read(...args).finally(() => {
        clock.ms += performance.now() - t0;
        clock.reads += 1;
      });
    };
  const out = {} as Record<string, unknown>;
  for (const [name, read] of Object.entries(store)) out[name] = typeof read === "function" ? timed((read as (...a: unknown[]) => Promise<unknown>).bind(store)) : read;
  return out as unknown as RunStore;
}

/** The header's value: `total`, `store` with its read count, and `encode`, in milliseconds. */
export function serverTimingOf(total: number, clock: StoreClock, encode: number): string {
  const ms = (n: number): string => n.toFixed(1);
  return `total;dur=${ms(total)}, store;dur=${ms(clock.ms)};desc="${clock.reads} reads", encode;dur=${ms(encode)}`;
}
