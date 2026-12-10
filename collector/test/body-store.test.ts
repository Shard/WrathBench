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
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
  // Listed by string prefix, as S3 lists; deleted, and a delete of nothing is no error.
  await store.write("a/one.jsonl", chunks("y"));
  await store.write("ab/two.json", chunks("z"));
  expect((await listAll(store, "")).sort()).toEqual(["a/one.json", "a/one.jsonl", "ab/two.json", "b/big.bin"]);
  expect((await listAll(store, "a/")).sort()).toEqual(["a/one.json", "a/one.jsonl"]);
  expect((await listAll(store, "a")).sort()).toEqual(["a/one.json", "a/one.jsonl", "ab/two.json"]);
  expect((await listAll(store, "a/one.json")).sort()).toEqual(["a/one.json", "a/one.jsonl"]);
  expect(await listAll(store, "c/")).toEqual([]);
  await store.delete("a/one.json");
  expect(await store.open("a/one.json")).toBeNull();
  await store.delete("a/one.json");
  await store.delete("never/was");
  expect((await listAll(store, "a/")).sort()).toEqual(["a/one.jsonl"]);
  // No key leaves its root.
  await expect(store.write("../escape", chunks("x"))).rejects.toThrow(/not a key/);
  await expect(store.open("/abs")).rejects.toThrow(/not a key/);
  await expect(store.delete("a/../../x")).rejects.toThrow(/not a key/);
  await expect(listAll(store, "../")).rejects.toThrow(/not a prefix/);
}
async function listAll(store: BodyStore, prefix: string): Promise<string[]> {
  const out: string[] = [];
  for await (const k of store.list(prefix)) out.push(k);
  return out;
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
    // A rename that fails (the key is a directory with something in it) takes its temporary file with it.
    mkdirSync(join(root, "k/d/x"), { recursive: true });
    await expect(store.write("k/d", chunks("v"))).rejects.toThrow();
    expect(readdirSync(join(root, "k")).sort()).toEqual(["d", "v.bin"]);
  });

  test("list leaves out a temporary file a crash left behind, and an empty or absent root lists nothing", async () => {
    const root = tmp();
    const store = dirBodyStore(root);
    expect(await listAll(dirBodyStore(join(root, "absent")), "")).toEqual([]);
    expect(await listAll(store, "")).toEqual([]);
    await store.write("r/one.bin", chunks("1"));
    writeFileSync(join(root, "r/two.bin.tmp-123-abc9z"), "half");
    expect(await listAll(store, "")).toEqual(["r/one.bin"]);
    await expect(store.delete("r")).rejects.toBeInstanceOf(ObjectStoreUnavailable);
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

describe("an S3 write streams its parts, each part within its own timeout, and a write that fails leaves no upload behind", () => {
  const PART = 64 * 1024;
  /** `n` bytes in `size` chunks, recording after each how far the source is ahead of the part bytes the bucket has taken in. */
  function source(n: number, size: number, received: () => number, ahead: number[] = []): AsyncGenerator<Uint8Array> {
    return (async function* () {
      let given = 0;
      while (given < n) {
        const c = new Uint8Array(Math.min(size, n - given)).fill(given % 251);
        given += c.length;
        yield c;
        ahead.push(given - received());
      }
    })();
  }
  const uploadsCalled = (s3: ReturnType<typeof fakeS3>): string[] => s3.seen.filter((r) => r.path.includes("uploadId=") || r.path.includes("uploads")).map((r) => `${r.method} ${r.path.replace(/^\/wb\/[^?]*/, "")}`);

  test("parts that each answer inside the timeout make an upload that takes longer than it; one part that hangs times out and the upload is aborted", async () => {
    const s3 = fakeS3("wb");
    try {
      const store = s3Of(s3.url, { timeoutMs: 300, partBytes: PART });
      s3.state.partDelayMs = 120;
      const t0 = performance.now();
      const w = await store.write("slow.bin", source(6 * PART, 16 * 1024, () => 0));
      expect(performance.now() - t0).toBeGreaterThan(600);
      expect(w.bytes).toBe(6 * PART);
      expect(s3.objects.get("slow.bin")?.length).toBe(6 * PART);
      s3.state.partDelayMs = 0;
      s3.state.inject = (r) => (r.method === "PUT" && r.params.get("partNumber") === "3" ? "hang" : undefined);
      const t1 = performance.now();
      await expect(store.write("hung.bin", source(6 * PART, 16 * 1024, () => 0))).rejects.toThrow(/writing hung\.bin \(part 3\): no answer in 300 ms/);
      expect(performance.now() - t1).toBeLessThan(2_000);
      expect(s3.uploads.size).toBe(0);
      expect(s3.objects.has("hung.bin")).toBe(false);
      expect(uploadsCalled(s3).slice(-5)).toEqual(["POST ?uploads=", "PUT ?partNumber=1&uploadId=u2", "PUT ?partNumber=2&uploadId=u2", "PUT ?partNumber=3&uploadId=u2", "DELETE ?uploadId=u2"]);
    } finally {
      s3.stop();
    }
  });

  test("a part that fails, a completion that fails, a source that fails: each aborts the upload, and the error says so when the abort cannot land", async () => {
    const s3 = fakeS3("wb");
    try {
      const store = s3Of(s3.url, { timeoutMs: 300, partBytes: PART });
      s3.state.inject = (r) => (r.method === "PUT" && r.params.get("partNumber") === "2" ? "fail" : undefined);
      await expect(store.write("k", source(3 * PART, PART, () => 0))).rejects.toThrow(/part 2\): 500 InternalError/);
      expect(s3.uploads.size).toBe(0);
      s3.state.inject = (r) => (r.method === "POST" && r.params.has("uploadId") ? "fail" : undefined);
      await expect(store.write("k", source(3 * PART, PART, () => 0))).rejects.toThrow(/completing k: 500 InternalError/);
      expect(s3.uploads.size).toBe(0);
      s3.state.inject = undefined;
      const failing = (async function* () {
        yield new Uint8Array(PART);
        yield new Uint8Array(PART);
        throw new Error("the source failed");
      })();
      await expect(store.write("k", failing)).rejects.toThrow(/the source failed/);
      expect(s3.uploads.size).toBe(0);
      expect(s3.objects.has("k")).toBe(false);
      // The abort itself hangs: the upload is left, and the error names it.
      s3.state.inject = (r) => (r.params.get("partNumber") === "2" ? "fail" : r.method === "DELETE" ? "hang" : undefined);
      await expect(store.write("k", source(3 * PART, PART, () => 0))).rejects.toThrow(/500 InternalError; and the upload was not aborted \(.*no answer in 300 ms\)/);
      expect(s3.uploads.size).toBe(1);
    } finally {
      s3.stop();
    }
  });

  test("never more than one part (and the chunk in hand) ahead of what the bucket has taken in, however slow the bucket", async () => {
    const s3 = fakeS3("wb");
    try {
      s3.state.partDelayMs = 20;
      const ahead: number[] = [];
      const src = source(10 * PART + 123, 8 * 1024, () => s3.state.receivedPartBytes, ahead);
      const w = await s3Of(s3.url, { partBytes: PART }).write("big.bin", src);
      expect(w.bytes).toBe(10 * PART + 123);
      expect(sha256(s3.objects.get("big.bin")!)).toBe(w.sha256);
      expect(Math.max(...ahead)).toBeLessThanOrEqual(PART + 8 * 1024);
      expect(s3.seen.filter((r) => r.path.includes("partNumber=")).length).toBe(11);
    } finally {
      s3.stop();
    }
  });

  test("one part or less is a single PUT; an exact multiple of the part sends no empty part", async () => {
    const s3 = fakeS3("wb");
    try {
      const store = s3Of(s3.url, { partBytes: PART });
      await store.write("one", source(PART, 1000, () => 0));
      await store.write("none", chunks());
      expect(uploadsCalled(s3)).toEqual([]);
      expect(s3.objects.get("one")?.length).toBe(PART);
      expect(s3.objects.get("none")?.length).toBe(0);
      await store.write("two", source(2 * PART, PART, () => 0));
      expect(uploadsCalled(s3)).toEqual(["POST ?uploads=", "PUT ?partNumber=1&uploadId=u1", "PUT ?partNumber=2&uploadId=u1", "POST ?uploadId=u1"]);
      expect(s3.objects.get("two")?.length).toBe(2 * PART);
    } finally {
      s3.stop();
    }
  });

  test("list pages through a bucket that answers a few keys at a time, under the store's prefix only; delete and list keep the timeout", async () => {
    const s3 = fakeS3("wb");
    try {
      const store = s3Of(s3.url, { prefix: "p/", timeoutMs: 300 });
      for (let i = 0; i < 7; i++) await store.write(`runs/r${i}/moves`, chunks(`${i}`));
      s3.objects.set("p-other/runs/x", bytes("not ours"));
      s3.objects.set("q/runs/y", bytes("not ours"));
      s3.state.pageKeys = 2;
      expect(await listAll(store, "runs/")).toEqual([0, 1, 2, 3, 4, 5, 6].map((i) => `runs/r${i}/moves`));
      expect(s3.seen.filter((r) => r.method === "GET" && r.path.includes("list-type=2")).length).toBe(4);
      await store.delete("runs/r3/moves");
      expect(s3.objects.has("p/runs/r3/moves")).toBe(false);
      await store.delete("runs/r3/moves");
      await expect(s3Of(s3.url, { bucket: "other" }).delete("k")).rejects.toBeInstanceOf(ObjectStoreUnavailable);
      s3.state.blackhole = true;
      await expect(store.delete("runs/r4/moves")).rejects.toThrow(/deleting runs\/r4\/moves: no answer in 300 ms/);
      await expect(listAll(store, "runs/")).rejects.toThrow(/listing runs\/: no answer in 300 ms/);
    } finally {
      s3.stop();
    }
  });
});

describe("which objects store a sqlite store uses", () => {
  test("beside the file by default; a named directory; a bucket by s3://, never a credential in the label or the identity", () => {
    const beside = objectsStoreFor("/data/store/store.sqlite", {});
    // Named after the file: two store files in one directory never share one.
    expect(beside.label).toBe("/data/store/store.sqlite.objects");
    expect(objectsStoreFor("/data/store/tee.sqlite", {}).label).toBe("/data/store/tee.sqlite.objects");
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
