/**
 * `BodyStore` (collector/src/body-store.ts): the directory backend over a
 * plain directory and over a runs tree (an archived run by the same key), and
 * the S3 backend through Bun's own client against a stand-in server that
 * speaks the few calls it makes (PUT, GET with a Range, HEAD, ListObjectsV2),
 * path-style. Both answer a missing object as missing and every other failure
 * as an error, read ranges exactly, and write whole objects only; the S3
 * backend's label never carries a credential.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dirBodyStore, objectsStoreFor, s3BodyStore, type BodyStore } from "../src/body-store";
import { fakeS3 } from "./fixtures/fake-s3";

const roots: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "body-store-"));
  roots.push(d);
  return d;
};
afterAll(() => {
  for (const d of roots) rmSync(d, { recursive: true, force: true });
});

const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
const text = (b: Uint8Array | null): string | null => (b === null ? null : new TextDecoder().decode(b));

/** What every backend must do, the same way. */
async function contract(store: BodyStore): Promise<void> {
  expect(await store.size("a/missing.json")).toBeNull();
  expect(await store.read("a/missing.json")).toBeNull();
  await store.put("a/one.json", bytes("0123456789"));
  await store.put("a/b/two.json", "two");
  await store.put("c/three.json", bytes("3"));
  expect(await store.size("a/one.json")).toBe(10);
  expect(text(await store.read("a/one.json"))).toBe("0123456789");
  // Ranged: exact, and short only at the end.
  expect(text(await store.range("a/one.json", 2, 5))).toBe("234");
  expect(text(await store.range("a/one.json", 8, 20))).toBe("89");
  expect(text(await store.range("a/one.json", 0, 10))).toBe("0123456789");
  expect(await new Response(store.stream("a/b/two.json")).text()).toBe("two");
  expect(await store.list("a/")).toEqual(["a/b/two.json", "a/one.json"]);
  expect(await store.list("c/")).toEqual(["c/three.json"]);
  // A rewrite replaces the whole object.
  await store.put("a/one.json", "x");
  expect(text(await store.read("a/one.json"))).toBe("x");
  // No key leaves its root.
  expect(store.put("../escape", "x")).rejects.toThrow(/not a key/);
  expect(store.read("/abs")).rejects.toThrow(/not a key/);
}

describe("the directory backend", () => {
  test("keeps the contract", async () => {
    await contract(dirBodyStore(tmp()));
  });

  test("a write is whole or absent: no temporary file is left beside the object", async () => {
    const root = tmp();
    const store = dirBodyStore(root);
    await store.put("k/v.bin", new Uint8Array(1 << 20));
    expect(readdirSync(join(root, "k"))).toEqual(["v.bin"]);
  });

  test("over a runs tree: a run's files by `<run-id>/<path>`, an archived run's by the same key, nothing copied", async () => {
    const runs = tmp();
    mkdirSync(join(runs, "live-run", "session"), { recursive: true });
    writeFileSync(join(runs, "live-run", "meta.json"), "{}");
    mkdirSync(join(runs, "archive", "old-run"), { recursive: true });
    writeFileSync(join(runs, "archive", "old-run", "trajectory.jsonl"), "line\n");
    const store = dirBodyStore(runs);
    expect(text(await store.read("live-run/meta.json"))).toBe("{}");
    expect(text(await store.read("old-run/trajectory.jsonl"))).toBe("line\n");
    expect(await store.list("old-run/")).toEqual(["old-run/trajectory.jsonl"]);
    expect(existsSync(join(runs, "old-run"))).toBe(false);
  });
});

const SECRET = "s3cr3t-key-never-in-a-log";

describe("the S3 backend, path-style, against a stand-in server", () => {
  test("keeps the contract, under its prefix", async () => {
    const s3 = fakeS3("wb");
    try {
      const store = s3BodyStore({ bucket: "wb", prefix: "derived/", endpoint: s3.url, region: "auto", accessKeyId: "id", secretAccessKey: SECRET });
      await contract(store);
      expect([...s3.objects.keys()].every((k) => k.startsWith("derived/"))).toBe(true);
      // Path-style: the bucket in the path, the endpoint's host as the host.
      expect(s3.seen.every((r) => r.path.startsWith("/wb/") || r.path.startsWith("/wb?"))).toBe(true);
      expect(s3.seen.every((r) => r.host === new URL(s3.url).host)).toBe(true);
      expect(s3.seen.some((r) => r.auth.startsWith("AWS4-HMAC-SHA256"))).toBe(true);
    } finally {
      s3.stop();
    }
  });

  test("a failure that is not a missing object is an error, never a null", async () => {
    const s3 = fakeS3("wb");
    try {
      const store = s3BodyStore({ bucket: "wb", endpoint: s3.url, region: "auto", accessKeyId: "id", secretAccessKey: SECRET });
      await store.put("k", "v");
      s3.fail.add("k");
      expect(store.read("k")).rejects.toThrow();
      expect(store.size("k")).rejects.toThrow();
    } finally {
      s3.stop();
    }
  });
});

describe("the S3 backend, virtual-hosted, against a stand-in server", () => {
  /*
   * Bun's client, virtual-hosted with an endpoint, takes the endpoint for the
   * bucket's own host (`https://<bucket>.<service host>`) and sends the key as
   * the whole path: what was measured, so the variable's doc says to name the
   * bucket's host there. The stand-in plays that host.
   */
  test("keeps the contract, the key as the whole path at the bucket's own host", async () => {
    const s3 = fakeS3("wb", { virtual: true });
    try {
      const store = s3BodyStore({ bucket: "wb", endpoint: s3.url, region: "auto", accessKeyId: "id", secretAccessKey: SECRET, virtualHostedStyle: true });
      await contract(store);
      expect(s3.seen.length).toBeGreaterThan(0);
      expect(s3.seen.some((r) => r.path.startsWith("/wb/"))).toBe(false);
      expect(s3.seen.some((r) => r.path.startsWith("/a/one.json"))).toBe(true);
    } finally {
      s3.stop();
    }
  });
});

describe("which objects store a sqlite store uses", () => {
  test("a directory beside the file by default; a named directory; a bucket by s3:// with its own credentials, never in the label", () => {
    expect(objectsStoreFor("/data/store/store.sqlite", {}).label).toBe("/data/store/objects");
    expect(objectsStoreFor("/data/store/store.sqlite", { WRATHBENCH_STORE_OBJECTS: "/elsewhere" }).label).toBe("/elsewhere");
    const s3 = objectsStoreFor("/data/store/store.sqlite", {
      WRATHBENCH_STORE_OBJECTS: "s3://bucket/some/prefix",
      WRATHBENCH_OBJECTS_S3_ENDPOINT: "https://objects.example.com",
      WRATHBENCH_OBJECTS_S3_ACCESS_KEY_ID: "AKIAEXAMPLE",
      WRATHBENCH_OBJECTS_S3_SECRET_ACCESS_KEY: SECRET,
    });
    expect(s3.label).toBe("s3://bucket/some/prefix/ @ https://objects.example.com");
    expect(s3.label).not.toContain(SECRET);
    expect(s3.label).not.toContain("AKIAEXAMPLE");
    expect(() => objectsStoreFor("/x/s.sqlite", { WRATHBENCH_STORE_OBJECTS: "s3://" })).toThrow(/names no bucket/);
  });

  test("never another bucket's settings: S3_* and AWS_* (the publisher's public bucket, on its pod) are not read, and a missing setting is refused", () => {
    const publisher = { S3_ENDPOINT: "https://public.example.com", S3_ACCESS_KEY_ID: "PUBLIC", S3_SECRET_ACCESS_KEY: "public-secret", AWS_ACCESS_KEY_ID: "AWS" };
    expect(() => objectsStoreFor("/x/s.sqlite", { ...publisher, WRATHBENCH_STORE_OBJECTS: "s3://store-bucket" })).toThrow(/WRATHBENCH_OBJECTS_S3_ENDPOINT is not set/);
    expect(() =>
      objectsStoreFor("/x/s.sqlite", { ...publisher, WRATHBENCH_STORE_OBJECTS: "s3://store-bucket", WRATHBENCH_OBJECTS_S3_ENDPOINT: "https://objects.example.com" }),
    ).toThrow(/WRATHBENCH_OBJECTS_S3_ACCESS_KEY_ID is not set/);
  });

  test("through the environment the chart renders, against the stand-in: the store's own credentials signed", async () => {
    const s3 = fakeS3("store-bucket");
    try {
      const store = objectsStoreFor("/x/s.sqlite", {
        S3_ACCESS_KEY_ID: "PUBLIC",
        WRATHBENCH_STORE_OBJECTS: "s3://store-bucket/p",
        WRATHBENCH_OBJECTS_S3_ENDPOINT: s3.url,
        WRATHBENCH_OBJECTS_S3_REGION: "auto",
        WRATHBENCH_OBJECTS_S3_ACCESS_KEY_ID: "STOREKEY",
        WRATHBENCH_OBJECTS_S3_SECRET_ACCESS_KEY: SECRET,
      });
      await store.put("k", "v");
      expect([...s3.objects.keys()]).toEqual(["p/k"]);
      expect(s3.seen.every((r) => r.auth.includes("Credential=STOREKEY/") && r.auth.includes("/auto/s3/"))).toBe(true);
    } finally {
      s3.stop();
    }
  });
});
