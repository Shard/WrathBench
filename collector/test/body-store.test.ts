/**
 * `BodyStore` (collector/src/body-store.ts): the directory backend and the S3
 * backend through Bun's own client against a stand-in server (path-style and
 * virtual-hosted, multipart included). Both write whole objects from chunks
 * and stream them back; a missing object is `null` and nothing else is
 * (`ObjectStoreUnavailable`, a missing bucket included); every bucket call
 * has a timeout; no ambient credential or token ever reaches the endpoint;
 * the label carries no credential; an objects directory inside the runs tree
 * is refused.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BESIDE_THE_FILE, dirBodyStore, ObjectStoreUnavailable, objectsStoreFor, redactEndpoint, s3BodyStore, type BodyStore } from "../src/body-store";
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
async function* chunks(...parts: (string | Uint8Array)[]): AsyncGenerator<Uint8Array> {
  for (const p of parts) yield typeof p === "string" ? bytes(p) : p;
}
async function readAll(store: BodyStore, key: string): Promise<Uint8Array | null> {
  const s = await store.open(key);
  if (s === null) return null;
  const parts: Uint8Array[] = [];
  for await (const c of s) parts.push(c);
  return new Uint8Array(Buffer.concat(parts));
}
const sha256 = (b: Uint8Array): string => new Bun.CryptoHasher("sha256").update(b).digest("hex");

/** What every backend must do, the same way. */
async function contract(store: BodyStore): Promise<void> {
  expect(await store.open("a/missing.json")).toBeNull();
  const w = await store.write("a/one.json", chunks("0123", "456789"));
  expect(w).toEqual({ bytes: 10, sha256: sha256(bytes("0123456789")) });
  expect(new TextDecoder().decode((await readAll(store, "a/one.json"))!)).toBe("0123456789");
  // A rewrite replaces the whole object.
  await store.write("a/one.json", chunks("x"));
  expect(new TextDecoder().decode((await readAll(store, "a/one.json"))!)).toBe("x");
  // Nine megabytes in chunks: past one multipart part.
  const big = new Uint8Array(9 * 1024 * 1024);
  for (let i = 0; i < big.length; i += 4096) big[i] = i % 251;
  const wrote = await store.write("b/big.bin", (async function* () {
    for (let i = 0; i < big.length; i += 1024 * 1024) yield big.subarray(i, i + 1024 * 1024);
  })());
  expect(wrote).toEqual({ bytes: big.length, sha256: sha256(big) });
  expect(sha256((await readAll(store, "b/big.bin"))!)).toBe(sha256(big));
  // No key leaves its root.
  await expect(store.write("../escape", chunks("x"))).rejects.toThrow(/not a key/);
  await expect(store.open("/abs")).rejects.toThrow(/not a key/);
}

describe("the directory backend", () => {
  test("keeps the contract", async () => {
    await contract(dirBodyStore(tmp()));
  });

  test("a write that fails leaves nothing, and one that succeeds leaves no temporary file", async () => {
    const root = tmp();
    const store = dirBodyStore(root);
    await store.write("k/v.bin", chunks(new Uint8Array(1 << 20)));
    expect(readdirSync(join(root, "k"))).toEqual(["v.bin"]);
    const failing = (async function* () {
      yield bytes("part");
      throw new Error("the source failed");
    })();
    await expect(store.write("k/w.bin", failing)).rejects.toThrow(/the source failed/);
    expect(readdirSync(join(root, "k"))).toEqual(["v.bin"]);
  });
});

const SECRET = "s3cr3t-key-never-in-a-log";
const s3Of = (url: string, o: Partial<Parameters<typeof s3BodyStore>[0]> = {}) =>
  s3BodyStore({ bucket: "wb", endpoint: url, region: "auto", accessKeyId: "id", secretAccessKey: SECRET, ...o });

describe("the S3 backend against a stand-in server", () => {
  test("path-style: keeps the contract, under its prefix, signed with its own key and no session token", async () => {
    const s3 = fakeS3("wb");
    try {
      await contract(s3Of(s3.url, { prefix: "derived/" }));
      expect([...s3.objects.keys()].every((k) => k.startsWith("derived/"))).toBe(true);
      expect(s3.seen.every((r) => r.path.startsWith("/wb/") || r.path.startsWith("/wb?"))).toBe(true);
      expect(s3.seen.some((r) => r.path.includes("uploads"))).toBe(true);
      expect(s3.seen.every((r) => r.auth.startsWith("AWS4-HMAC-SHA256 Credential=id/"))).toBe(true);
      expect(s3.seen.every((r) => r.headers["x-amz-security-token"] === undefined)).toBe(true);
    } finally {
      s3.stop();
    }
  });

  /*
   * Bun's client, virtual-hosted with an endpoint, takes the endpoint for the
   * bucket's own host (`https://<bucket>.<service host>`) and sends the key as
   * the whole path: what was measured against a real server too.
   */
  test("virtual-hosted: the key as the whole path at the bucket's own host", async () => {
    const s3 = fakeS3("wb", { virtual: true });
    try {
      await contract(s3Of(s3.url, { virtualHostedStyle: true }));
      expect(s3.seen.some((r) => r.path.startsWith("/wb/"))).toBe(false);
      expect(s3.seen.some((r) => r.path.startsWith("/a/one.json"))).toBe(true);
    } finally {
      s3.stop();
    }
  });

  test("a missing bucket, a server error, a server that never answers: errors, never a missing object", async () => {
    const s3 = fakeS3("wb");
    try {
      const store = s3Of(s3.url, { timeoutMs: 300 });
      await store.write("k", chunks("v"));
      await expect(s3Of(s3.url, { bucket: "other" }).open("k")).rejects.toBeInstanceOf(ObjectStoreUnavailable);
      s3.fail.add("k");
      await expect(store.open("k")).rejects.toBeInstanceOf(ObjectStoreUnavailable);
      s3.fail.clear();
      s3.hang.add("k");
      const t0 = performance.now();
      await expect(store.open("k")).rejects.toThrow(/no answer in 300 ms/);
      await expect(store.write("k", chunks("w"))).rejects.toThrow(/no answer in 300 ms/);
      expect(performance.now() - t0).toBeLessThan(5_000);
    } finally {
      s3.stop();
    }
  });
});

describe("which objects store a sqlite store uses", () => {
  test("beside the file by default; a named directory; a bucket by s3://, never a credential in the label or the identity", () => {
    const beside = objectsStoreFor("/data/store/store.sqlite", {});
    expect(beside.label).toBe("/data/store/objects");
    expect(beside.identity).toBe(BESIDE_THE_FILE);
    expect(objectsStoreFor("/data/store/store.sqlite", { WRATHBENCH_STORE_OBJECTS: "/elsewhere" }).identity).toBe("dir:/elsewhere");
    const s3 = objectsStoreFor("/data/store/store.sqlite", {
      WRATHBENCH_STORE_OBJECTS: "s3://bucket/some/prefix",
      WRATHBENCH_OBJECTS_S3_ENDPOINT: "https://user:pw@objects.example.com",
      WRATHBENCH_OBJECTS_S3_ACCESS_KEY_ID: "AKIAEXAMPLE",
      WRATHBENCH_OBJECTS_S3_SECRET_ACCESS_KEY: SECRET,
    });
    expect(s3.label).toBe("s3://bucket/some/prefix/ @ https://objects.example.com");
    expect(s3.identity).toBe("s3:https://objects.example.com/bucket/some/prefix/");
    for (const shown of [s3.label, s3.identity]) for (const secret of [SECRET, "AKIAEXAMPLE", "pw"]) expect(shown).not.toContain(secret);
    expect(redactEndpoint("https://a:b@h:9000/x")).toBe("https://h:9000/x");
    expect(() => objectsStoreFor("/x/s.sqlite", { WRATHBENCH_STORE_OBJECTS: "s3://" })).toThrow(/names no bucket/);
  });

  test("never another bucket's settings: S3_* and AWS_* are not read, a missing setting is refused, an ambient session token is refused", () => {
    const publisher = { S3_ENDPOINT: "https://public.example.com", S3_ACCESS_KEY_ID: "PUBLIC", S3_SECRET_ACCESS_KEY: "public-secret", AWS_ACCESS_KEY_ID: "AWS" };
    expect(() => objectsStoreFor("/x/s.sqlite", { ...publisher, WRATHBENCH_STORE_OBJECTS: "s3://store-bucket" })).toThrow(/WRATHBENCH_OBJECTS_S3_ENDPOINT is not set/);
    const whole = {
      WRATHBENCH_STORE_OBJECTS: "s3://store-bucket",
      WRATHBENCH_OBJECTS_S3_ENDPOINT: "https://objects.example.com",
      WRATHBENCH_OBJECTS_S3_ACCESS_KEY_ID: "k",
      WRATHBENCH_OBJECTS_S3_SECRET_ACCESS_KEY: "s",
    };
    for (const token of ["S3_SESSION_TOKEN", "AWS_SESSION_TOKEN"]) {
      expect(() => objectsStoreFor("/x/s.sqlite", { ...whole, [token]: "ambient" })).toThrow(new RegExp(`${token} is set`));
    }
  });

  test("through the environment the chart renders, against the stand-in: only the store's own key signs, and no session token is sent", async () => {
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
      await store.write("k", chunks("v"));
      expect([...s3.objects.keys()]).toEqual(["p/k"]);
      expect(s3.seen.every((r) => r.auth.includes("Credential=STOREKEY/") && r.auth.includes("/auto/s3/"))).toBe(true);
      expect(s3.seen.every((r) => r.headers["x-amz-security-token"] === undefined)).toBe(true);
    } finally {
      s3.stop();
    }
  });

  test("an objects directory inside the runs tree is refused", () => {
    expect(() => objectsStoreFor("/d/store/s.sqlite", { WRATHBENCH_STORE_OBJECTS: "/d/runs/objects", WRATHBENCH_RUNS_DIR: "/d/runs" })).toThrow(/inside the runs tree/);
    expect(() => objectsStoreFor("/d/store/s.sqlite", { WRATHBENCH_STORE_OBJECTS: "/d/runs", WRATHBENCH_DATA: "/d" })).toThrow(/inside the runs tree/);
    expect(objectsStoreFor("/d/store/s.sqlite", { WRATHBENCH_STORE_OBJECTS: "/d/objects", WRATHBENCH_RUNS_DIR: "/d/runs" }).label).toBe("/d/objects");
  });
});
