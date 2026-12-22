/**
 * `sqliteStore.enabled` renders a deployment on the collector's sqlite file
 * instead of ClickHouse: no ClickHouse workload and no CLICKHOUSE_* variable
 * anywhere, the collector kept as the file's one writer, and the data
 * volume's `store` subPath mounted, writable, with WRATHBENCH_STORE_DB naming
 * the one file, on exactly the collector, the viewer, the publisher and the
 * runner pod. Off (the default), nothing of it renders at all, and the
 * collector still does, now from its own template. `sqliteStore.tee` keeps
 * ClickHouse and every reader on it, and mounts and names the file on the
 * collector alone.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const chart = join(import.meta.dir, "chart", "wrathbench");
const helm = Bun.which("helm");
const HELM_TEST_MS = 30_000;
const BASE = ["--namespace", "wrathbench", "--set", "image.registry=harbor.example/wrathbench", "--set", "image.tag=harness-0.5-1-gabcdef0"];
const KUBE_API = ["--set", "networkPolicy.kubeApi[0].cidr=10.43.0.1/32", "--set", "networkPolicy.kubeApi[0].port=443"];
const STORE_DB = "/wrathbench/data/store/store.sqlite";
const READERS_AND_WRITER = ["wrathbench-collector", "wrathbench-publisher", "wrathbench-runner", "wrathbench-viewer"];

type Mount = { name: string; mountPath: string; subPath?: string; readOnly?: boolean };
type Container = { name: string; env?: { name: string; value?: string }[]; volumeMounts?: Mount[] };
type Doc = {
  kind?: string;
  metadata?: { name?: string };
  spec?: { template?: { spec?: { containers?: Container[] } }; egress?: unknown[] };
} | null;

function run(...extra: string[]): { code: number; out: string; err: string } {
  const r = Bun.spawnSync([helm!, "template", "wrathbench", chart, ...BASE, ...extra], { stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode ?? -1, out: r.stdout.toString(), err: r.stderr.toString() };
}
function render(...extra: string[]): { docs: Doc[]; text: string } {
  const r = run(...extra);
  expect(r.code, r.err).toBe(0);
  return { text: r.out, docs: r.out.split(/^---$/m).map((d) => Bun.YAML.parse(d) as Doc) };
}

/** Workload name → its containers. */
function workloads(docs: Doc[]): Map<string, Container[]> {
  const out = new Map<string, Container[]>();
  for (const d of docs) {
    const c = d?.spec?.template?.spec?.containers;
    if (c !== undefined && d?.metadata?.name !== undefined) out.set(d.metadata.name, c);
  }
  return out;
}

describe.skipIf(helm === null)("the chart on the sqlite store", () => {
  test("on: no ClickHouse, the collector kept, and the store on exactly its writer and readers", () => {
    const { docs } = render("--set", "sqliteStore.enabled=true");
    const names = docs.map((d) => d?.metadata?.name).filter(Boolean);
    expect(names).not.toContain("wrathbench-clickhouse");
    expect(names).not.toContain("wrathbench-clickhouse-config");
    const pods = workloads(docs);
    expect(pods.has("wrathbench-collector")).toBe(true);
    const withStore: string[] = [];
    for (const [name, containers] of pods) {
      const env = containers.flatMap((c) => c.env ?? []);
      expect(env.filter((e) => e.name.startsWith("CLICKHOUSE_")), name).toEqual([]);
      const db = env.find((e) => e.name === "WRATHBENCH_STORE_DB");
      const mount = containers.flatMap((c) => c.volumeMounts ?? []).find((m) => m.subPath === "store");
      expect(db === undefined, name).toBe(mount === undefined);
      if (db === undefined || mount === undefined) continue;
      withStore.push(name);
      expect(db.value, name).toBe(STORE_DB);
      expect(mount, name).toEqual({ name: "data", mountPath: "/wrathbench/data/store", subPath: "store" });
    }
    expect(withStore.sort()).toEqual(READERS_AND_WRITER);
    // The collector's offsets are in the store file: no offset database of its own.
    const collector = pods.get("wrathbench-collector")!.flatMap((c) => c.env ?? []).map((e) => e.name);
    expect(collector).not.toContain("WRATHBENCH_COLLECTOR_DB");
  }, HELM_TEST_MS);

  test("on, beside clickhouse.enabled: the switch wins, and the collector's network policy reaches no ClickHouse", () => {
    const { docs } = render("--set", "sqliteStore.enabled=true", "--set", "clickhouse.enabled=true", "--set", "networkPolicy.enabled=true", ...KUBE_API);
    expect(docs.map((d) => d?.metadata?.name)).not.toContain("wrathbench-clickhouse");
    const policy = docs.find((d) => d?.kind === "NetworkPolicy" && d.metadata?.name === "wrathbench-collector");
    expect(policy).toBeDefined();
    expect(JSON.stringify(policy!.spec!.egress)).not.toContain("clickhouse");
    for (const name of ["wrathbench-viewer", "wrathbench-publisher"]) {
      const p = docs.find((d) => d?.kind === "NetworkPolicy" && d.metadata?.name === name);
      expect(JSON.stringify(p?.spec?.egress), name).not.toContain("clickhouse");
    }
  }, HELM_TEST_MS);

  test("a session store with the sqlite store is refused, as with ClickHouse: the collector never sees it", () => {
    const r = run("--set", "sqliteStore.enabled=true", "--set", "viewer.sessionStore.claimName=sessions");
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("viewer.sessionStore: with sqliteStore on");
  }, HELM_TEST_MS);

  test("off (the default): nothing of it renders, and the collector is its own template's", () => {
    const { text, docs } = render();
    expect(text).not.toContain("WRATHBENCH_STORE_DB");
    expect(text).not.toContain("subPath: store\n");
    expect(text).toContain("# Source: wrathbench/templates/collector.yaml");
    const collector = workloads(docs).get("wrathbench-collector")!.flatMap((c) => c.env ?? []).map((e) => e.name);
    expect(collector).toEqual(["CLICKHOUSE_URL", "CLICKHOUSE_DATABASE", "CLICKHOUSE_USER", "CLICKHOUSE_PASSWORD", "WRATHBENCH_RUNS_DIR", "WRATHBENCH_COLLECTOR_DB"]);
  }, HELM_TEST_MS);

  test("the tee: ClickHouse stays the store, and the file is mounted and named on the collector alone", () => {
    const { docs, text } = render("--set", "sqliteStore.tee=true");
    expect(docs.map((d) => d?.metadata?.name)).toContain("wrathbench-clickhouse");
    expect(text).not.toContain("WRATHBENCH_STORE_DB");
    const withStore: string[] = [];
    for (const [name, containers] of workloads(docs)) {
      const env = containers.flatMap((c) => c.env ?? []);
      const mount = containers.flatMap((c) => c.volumeMounts ?? []).find((m) => m.subPath === "store");
      const tee = env.find((e) => e.name === "WRATHBENCH_STORE_TEE_DB");
      expect(tee === undefined, name).toBe(mount === undefined);
      if (tee === undefined || mount === undefined) continue;
      withStore.push(name);
      // The file a switch to the store reads, so what the tee filled is kept.
      expect(tee.value, name).toBe(STORE_DB);
      expect(mount, name).toEqual({ name: "data", mountPath: "/wrathbench/data/store", subPath: "store" });
      // Still ClickHouse's collector, its offsets where they were.
      expect(env.map((e) => e.name), name).toEqual(expect.arrayContaining(["CLICKHOUSE_URL", "WRATHBENCH_COLLECTOR_DB"]));
    }
    expect(withStore).toEqual(["wrathbench-collector"]);
  }, HELM_TEST_MS);

  test("the comparison's own pod gets a network policy of its own with the tee, reaching ClickHouse alone; none without it", () => {
    const np = ["--set", "networkPolicy.enabled=true", ...KUBE_API];
    const on = render("--set", "sqliteStore.tee=true", ...np).docs.find((d) => d?.kind === "NetworkPolicy" && d.metadata?.name === "wrathbench-store-compare");
    expect(on).toBeDefined();
    const egress = JSON.stringify(on!.spec!.egress);
    expect(egress).toContain('"app.kubernetes.io/component":"clickhouse"');
    expect(egress).not.toContain("0.0.0.0/0");
    expect(render(...np).docs.some((d) => d?.metadata?.name === "wrathbench-store-compare")).toBe(false);
  }, HELM_TEST_MS);

  test("the tee's memory limit and the seal switch: on the collector alone, and nothing of either renders unset", () => {
    type Res = { limits?: Record<string, string>; requests?: Record<string, string> };
    const collectorOf = (docs: Doc[]): Container & { resources?: Res } => workloads(docs).get("wrathbench-collector")![0]! as Container & { resources?: Res };
    const plain = collectorOf(render("--set", "sqliteStore.tee=true").docs);
    expect(plain.resources?.limits?.["memory"]).toBe("2Gi");
    expect((plain.env ?? []).map((e) => e.name)).not.toContain("WRATHBENCH_STORE_SEAL");
    const raised = collectorOf(render("--set", "sqliteStore.tee=true", "--set", "sqliteStore.teeMemoryLimit=4Gi").docs);
    expect(raised.resources?.limits?.["memory"]).toBe("4Gi");
    expect(raised.resources?.requests).toEqual(plain.resources?.requests);
    // The tee off: the limit is the collector's own, whatever teeMemoryLimit says.
    expect(collectorOf(render("--set", "sqliteStore.teeMemoryLimit=4Gi").docs).resources?.limits?.["memory"]).toBe("2Gi");
    const sealed = render("--set", "sqliteStore.tee=true", "--set", "sqliteStore.seal=true").docs;
    expect(collectorOf(sealed).env?.find((e) => e.name === "WRATHBENCH_STORE_SEAL")?.value).toBe("1");
    expect(collectorOf(render("--set", "sqliteStore.enabled=true", "--set", "sqliteStore.seal=false").docs).env?.find((e) => e.name === "WRATHBENCH_STORE_SEAL")?.value).toBe("0");
    for (const [name, c] of workloads(sealed)) if (name !== "wrathbench-collector") expect(c.flatMap((x) => x.env ?? []).map((e) => e.name), name).not.toContain("WRATHBENCH_STORE_SEAL");
  }, HELM_TEST_MS);

  test("the tee beside the store, or without ClickHouse, is refused", () => {
    const both = run("--set", "sqliteStore.tee=true", "--set", "sqliteStore.enabled=true");
    expect(both.code).not.toBe(0);
    expect(both.err).toContain("sqliteStore.tee fills the sqlite file beside ClickHouse");
    const alone = run("--set", "sqliteStore.tee=true", "--set", "clickhouse.enabled=false");
    expect(alone.code).not.toBe(0);
    expect(alone.err).toContain("clickhouse.enabled is off");
  }, HELM_TEST_MS);

  test("the viewer group off renders neither store nor collector", () => {
    const { docs } = render("--set", "sqliteStore.enabled=true", "--set", "groups.viewer.enabled=false");
    const names = docs.map((d) => d?.metadata?.name);
    expect(names).not.toContain("wrathbench-collector");
    for (const [name, c] of workloads(docs)) expect(c.flatMap((x) => x.env ?? []).map((e) => e.name), name).not.toContain("WRATHBENCH_STORE_DB");
  }, HELM_TEST_MS);
  test("a bucket for the sealed series: its location on the store's pods, its credentials by reference on the three that read sealed series, never the publisher's names", () => {
    const S3 = [
      "--set", "sqliteStore.enabled=true",
      "--set", "sqliteStore.objects.s3.enabled=true",
      "--set", "sqliteStore.objects.s3.bucket=store-bucket",
      "--set", "sqliteStore.objects.s3.prefix=sealed",
      "--set", "sqliteStore.objects.s3.endpoint=https://objects.example.com",
      "--set", "sqliteStore.objects.s3.region=auto",
      "--set", "sqliteStore.objects.s3.secretName=store-objects",
    ];
    const { docs } = render(...S3);
    type E = { name: string; value?: string; valueFrom?: { secretKeyRef?: { name: string; key: string } } };
    const withLocation: string[] = [];
    const withCredentials: string[] = [];
    for (const [name, containers] of workloads(docs)) {
      const env = containers.flatMap((c) => c.env ?? []) as E[];
      const objects = env.find((e) => e.name === "WRATHBENCH_STORE_OBJECTS");
      if (objects !== undefined) {
        withLocation.push(name);
        expect(objects.value, name).toBe("s3://store-bucket/sealed");
      }
      // S3_* is the publisher's public bucket and nothing of this one's.
      if (name !== "wrathbench-publisher") expect(env.filter((e) => e.name.startsWith("S3_")), name).toEqual([]);
      if (env.find((e) => e.name === "WRATHBENCH_OBJECTS_S3_ACCESS_KEY_ID") === undefined) continue;
      withCredentials.push(name);
      expect(env.find((e) => e.name === "WRATHBENCH_OBJECTS_S3_ENDPOINT")?.value).toBe("https://objects.example.com");
      expect(env.find((e) => e.name === "WRATHBENCH_OBJECTS_S3_REGION")?.value).toBe("auto");
      expect(env.find((e) => e.name === "WRATHBENCH_OBJECTS_S3_VIRTUAL_HOST")?.value).toBe("0");
      expect(env.find((e) => e.name === "WRATHBENCH_OBJECTS_S3_ACCESS_KEY_ID")?.valueFrom?.secretKeyRef).toEqual({ name: "store-objects", key: "OBJECTS_ACCESS_KEY_ID" });
      expect(env.find((e) => e.name === "WRATHBENCH_OBJECTS_S3_SECRET_ACCESS_KEY")?.valueFrom?.secretKeyRef).toEqual({ name: "store-objects", key: "OBJECTS_SECRET_ACCESS_KEY" });
    }
    expect(withLocation.sort()).toEqual(READERS_AND_WRITER);
    // The runner pod reads no sealed series: the location, no credential.
    expect(withCredentials.sort()).toEqual(["wrathbench-collector", "wrathbench-publisher", "wrathbench-viewer"]);
    const collectorPolicy = (...extra: string[]): string => {
      const docs = render(...S3, "--set", "networkPolicy.enabled=true", ...KUBE_API, ...extra).docs;
      return JSON.stringify(docs.find((d) => d?.kind === "NetworkPolicy" && d.metadata?.name === "wrathbench-collector")!.spec!.egress);
    };
    // A public endpoint: the internet rule. A listed LAN endpoint: that alone, never the whole internet.
    expect(collectorPolicy()).toContain("0.0.0.0/0");
    const lan = collectorPolicy("--set", "sqliteStore.objects.s3.egress[0].cidr=192.168.1.20/32", "--set", "sqliteStore.objects.s3.egress[0].port=7070");
    expect(lan).toContain("192.168.1.20/32");
    expect(lan).not.toContain("0.0.0.0/0");
    // Without a bucket the collector reaches nothing outside.
    const none = render("--set", "sqliteStore.enabled=true", "--set", "networkPolicy.enabled=true", ...KUBE_API).docs;
    expect(JSON.stringify(none.find((d) => d?.kind === "NetworkPolicy" && d.metadata?.name === "wrathbench-collector")!.spec!.egress)).not.toContain("0.0.0.0/0");
    // The publisher's own env Secret is refused as the bucket's.
    const shared = run(...S3.slice(0, -2), "--set", "sqliteStore.objects.s3.secretName=wrathbench-env");
    expect(shared.code).not.toBe(0);
    expect(shared.err).toContain("give the store's bucket a Secret of its own");
  }, HELM_TEST_MS);

  test("a bucket without its settings is refused; off (the default), nothing of it renders", () => {
    const r = run("--set", "sqliteStore.enabled=true", "--set", "sqliteStore.objects.s3.enabled=true", "--set", "sqliteStore.objects.s3.bucket=b");
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("enabled needs bucket, endpoint and secretName");
    expect(render("--set", "sqliteStore.enabled=true").text).not.toContain("WRATHBENCH_STORE_OBJECTS");
  }, HELM_TEST_MS);
});
