/**
 * `bun wb store status` (infra/store-status.ts): the store file's own account,
 * its first-pass marker above all, read back from the file whatever the logs
 * kept; and the read writes nothing.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEASE_MS, markFilled, openStoreForWrite, WriterLease } from "../collector/src/sqlite-store";
import { storeStatus } from "./store-status";

const roots: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "store-status-"));
  roots.push(d);
  return d;
};
afterAll(() => {
  for (const d of roots) rmSync(d, { recursive: true, force: true });
});

const line = (lines: string[], label: string): string => lines.find((l) => l.startsWith(`${label} `)) ?? "";

describe("the store's status", () => {
  test("no file, a file filling, a file filled: the first pass read from the file itself", () => {
    const path = join(tmp(), "store.sqlite");
    expect(line(storeStatus(path), "first pass")).toContain("no file yet");
    const db = openStoreForWrite(path);
    const lease = new WriterLease(db);
    lease.tryAcquire();
    const now = Date.now();
    expect(line(storeStatus(path, now), "first pass")).toContain("not done: the file is filling");
    expect(line(storeStatus(path, now), "writer")).toContain(lease.holder);
    expect(line(storeStatus(path, now), "store id")).toMatch(/[0-9a-f]{16}/);
    markFilled(db, Date.UTC(2030, 0, 2, 3, 4, 5));
    expect(line(storeStatus(path, now), "first pass")).toBe("first pass done at 2030-01-02T03:04:05.000Z");
    expect(line(storeStatus(path, now), "rows")).toBe("rows       0 runs, 0 series, 0 sealed");
    // A writer gone quiet past the lease reads as lapsed.
    expect(line(storeStatus(path, now + LEASE_MS + 60_000), "writer")).toContain("(lapsed)");
    lease.release();
    expect(line(storeStatus(path, now), "writer")).toBe("writer     none");
    db.close();
  });

  test("the read writes nothing to the file", () => {
    const path = join(tmp(), "store.sqlite");
    const db = openStoreForWrite(path);
    markFilled(db, 1);
    db.close();
    const before = readFileSync(path);
    storeStatus(path);
    expect(Buffer.compare(readFileSync(path), before)).toBe(0);
  });
});
