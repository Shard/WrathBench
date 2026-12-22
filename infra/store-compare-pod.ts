#!/usr/bin/env bun
/**
 * `bun wb store compare` on a cluster: `infra/store-compare.ts` in a pod of
 * its own, never inside the collector's container. The comparison's peak is
 * the viewer building the largest track it compares, which can be gigabytes;
 * inside the collector's container that shared the collector's limit, and an
 * OOM there takes ingestion down with it. Here it gets its own limit
 * (`--memory`, default 4Gi), and the worst it can do is fail itself.
 *
 *   bun infra/store-compare-pod.ts [--memory 4Gi] [--cpu 1] [--deadline 7200] [compare args…]
 *
 * It is not read-only in what it does to the cluster: it creates one pod and
 * deletes it. What that pod touches:
 *
 * - the collector's image (the viewer group's tag), its ClickHouse
 *   coordinates (the password by the same Secret reference) and the tee's
 *   file, taken from the collector's own Deployment;
 * - required node affinity to the collector's node (`matchFields` on
 *   `metadata.name`), because the data volume is ReadWriteOnce and attached
 *   there; affinity rather than `nodeName`, so the scheduler still checks
 *   the pod fits that node's memory and CPU;
 * - the runs tree mounted read-only; the store's and the config store's
 *   directories writable, as the viewer mounts them, because a read-only
 *   sqlite handle on a WAL file maps the -shm beside it and cannot open one
 *   whose -wal has no -shm on a read-only mount. In code every sqlite handle
 *   it opens is read-only (`storeReadiness`, `sqliteRunStore`, the config
 *   reads), and every ClickHouse request carries `readonly=1`;
 * - memory requested at its limit (`--memory`, default 4Gi), so the node
 *   reserves it, and a CPU limit (`--cpu`, default 1): 1 CPU and 4Gi held on
 *   the data volume's node while it runs;
 * - no priority class, the collector's or any: at the default priority it
 *   can never preempt the live pods on that node, and a node without room
 *   leaves it Pending rather than evicting anything;
 * - `activeDeadlineSeconds` (`--deadline`, default two hours), so a pod
 *   whose CLI was killed outright, before it could delete it, ends by itself
 *   and gives its reservation back;
 * - labelled `app.kubernetes.io/component: store-compare` (no ReplicaSet's
 *   selector adopts it; its own network policy: DNS and ClickHouse) and with
 *   a label of this invocation's own, by which it is deleted: on exit, on
 *   Ctrl-C, SIGTERM or SIGHUP, and on a signal that lands during its
 *   creation. Its name is the API server's (`generateName`), so a clash can
 *   never make it delete a pod it did not create.
 *
 * Namespace and release from WRATHBENCH_K8S_NAMESPACE / WRATHBENCH_K8S_RELEASE,
 * as every wb host command takes them.
 */

import { randomBytes } from "node:crypto";

export const STORE_COMPARE_COMPONENT = "store-compare";
export const DEFAULT_MEMORY = "4Gi";
export const DEFAULT_CPU = "1";
/** Seconds the pod may run before Kubernetes ends it, whether or not its CLI is still there. */
export const DEFAULT_DEADLINE_S = 2 * 3600;
/** The label that names one invocation's pod: what it is deleted by. */
export const RUN_LABEL = "wrathbench.io/store-compare-run";
const CONFIG_DB = "/wrathbench/data/config/config.sqlite";

type Env = { name: string; value?: string; valueFrom?: unknown };
type Mount = { name: string; mountPath: string; subPath?: string; readOnly?: boolean };
interface Container {
  name: string;
  image: string;
  imagePullPolicy?: string;
  securityContext?: unknown;
  env?: Env[];
  volumeMounts?: Mount[];
}
export interface CollectorDeployment {
  spec: {
    template: {
      spec: {
        containers: Container[];
        volumes?: unknown[];
        securityContext?: unknown;
        imagePullSecrets?: unknown[];
        priorityClassName?: string;
      };
    };
  };
}

/** The variables the comparison reads, off the collector's container: ClickHouse's coordinates, the tee's file, the runs tree. */
const KEEP_ENV = /^(CLICKHOUSE_[A-Z_]+|WRATHBENCH_STORE_TEE_DB|WRATHBENCH_RUNS_DIR)$/;

/** The comparison's pod: the collector's image, env and data volume, its own memory and CPU, on `node`'s volume. */
export function comparePod(o: { deployment: CollectorDeployment; release: string; node: string; nonce: string; memory: string; cpu: string; deadlineSeconds?: number; args: readonly string[] }): unknown {
  const spec = o.deployment.spec.template.spec;
  const c = spec.containers.find((x) => x.name === "collector") ?? spec.containers[0];
  if (c === undefined) throw new Error("the collector Deployment has no container");
  const env = (c.env ?? []).filter((e) => KEEP_ENV.test(e.name));
  if (!env.some((e) => e.name === "WRATHBENCH_STORE_TEE_DB")) {
    throw new Error("the collector is not teeing (no WRATHBENCH_STORE_TEE_DB): turn sqliteStore.tee on, release, and let its first pass finish");
  }
  const mountOf = (subPath: string): Mount | undefined => (c.volumeMounts ?? []).find((m) => m.subPath === subPath);
  const runs = mountOf("runs");
  const store = mountOf("store");
  if (runs === undefined || store === undefined) throw new Error("the collector mounts no runs or store subPath");
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      generateName: `${o.release}-store-compare-`,
      labels: { "app.kubernetes.io/instance": o.release, "app.kubernetes.io/component": STORE_COMPARE_COMPONENT, [RUN_LABEL]: o.nonce },
    },
    spec: {
      // The data volume is ReadWriteOnce and attached to the collector's node: the pod has to run there.
      affinity: {
        nodeAffinity: {
          requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchFields: [{ key: "metadata.name", operator: "In", values: [o.node] }] }] },
        },
      },
      restartPolicy: "Never",
      activeDeadlineSeconds: o.deadlineSeconds ?? DEFAULT_DEADLINE_S,
      automountServiceAccountToken: false,
      ...(spec.securityContext !== undefined ? { securityContext: spec.securityContext } : {}),
      ...(spec.imagePullSecrets !== undefined ? { imagePullSecrets: spec.imagePullSecrets } : {}),
      volumes: spec.volumes ?? [],
      containers: [
        {
          name: STORE_COMPARE_COMPONENT,
          image: c.image,
          ...(c.imagePullPolicy !== undefined ? { imagePullPolicy: c.imagePullPolicy } : {}),
          ...(c.securityContext !== undefined ? { securityContext: c.securityContext } : {}),
          workingDir: "/wrathbench",
          command: ["bun", "infra/store-compare.ts", ...o.args],
          env: [...env, { name: "WRATHBENCH_CONFIG_DB", value: CONFIG_DB }],
          resources: { requests: { cpu: o.cpu, memory: o.memory }, limits: { cpu: o.cpu, memory: o.memory } },
          volumeMounts: [
            { ...runs, readOnly: true },
            // Writable, as the viewer's are: a read-only handle on a WAL file maps its -shm (see above).
            { name: store.name, mountPath: store.mountPath, subPath: "store" },
            { name: runs.name, mountPath: "/wrathbench/data/config", subPath: "config" },
          ],
        },
      ],
    },
  };
}

function kubectl(args: string[], input?: string): { code: number; out: string; err: string } {
  const r = Bun.spawnSync(["kubectl", ...args], { stdin: input === undefined ? "ignore" : new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode ?? -1, out: r.stdout.toString(), err: r.stderr.toString() };
}

async function main(argv: string[]): Promise<number> {
  const ns = process.env["WRATHBENCH_K8S_NAMESPACE"] || "wrathbench";
  const release = process.env["WRATHBENCH_K8S_RELEASE"] || "wrathbench";
  let memory = DEFAULT_MEMORY;
  let cpu = DEFAULT_CPU;
  let deadlineSeconds = DEFAULT_DEADLINE_S;
  const args: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--memory") memory = argv[++i] ?? DEFAULT_MEMORY;
    else if (argv[i] === "--cpu") cpu = argv[++i] ?? DEFAULT_CPU;
    else if (argv[i] === "--deadline") deadlineSeconds = Number(argv[++i] ?? DEFAULT_DEADLINE_S);
    else args.push(argv[i]!);
  }
  const dep = kubectl(["-n", ns, "get", `deploy/${release}-collector`, "-o", "json"]);
  if (dep.code !== 0) {
    console.error(`store-compare: no collector Deployment ${release}-collector in ${ns}: ${dep.err.trim()}`);
    return 2;
  }
  const node = kubectl(["-n", ns, "get", "pods", "-l", `app.kubernetes.io/instance=${release},app.kubernetes.io/component=collector`, "-o", "jsonpath={.items[0].spec.nodeName}"]).out.trim();
  if (node === "") {
    console.error("store-compare: the collector pod is not scheduled; its node is where the data volume is");
    return 2;
  }
  const nonce = randomBytes(6).toString("hex");
  let pod: unknown;
  try {
    if (!Number.isInteger(deadlineSeconds) || deadlineSeconds <= 0) throw new Error("--deadline takes a whole number of seconds");
    pod = comparePod({ deployment: JSON.parse(dep.out) as CollectorDeployment, release, node, nonce, memory, cpu, deadlineSeconds, args });
  } catch (e) {
    console.error(`store-compare: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  // Everything this invocation made, by its own label: never a pod it did not create, and one whose create was cut short too.
  const remove = (): void => void kubectl(["-n", ns, "delete", "pod", "-l", `${RUN_LABEL}=${nonce}`, "--wait=false", "--ignore-not-found"]);
  for (const [sig, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const)
    process.on(sig, () => {
      remove();
      process.exit(code);
    });
  try {
    const created = kubectl(["-n", ns, "create", "-f", "-", "-o", "jsonpath={.metadata.name}"], JSON.stringify(pod));
    const name = created.out.trim();
    if (created.code !== 0 || name === "") {
      console.error(`store-compare: could not create the pod: ${created.err.trim()}`);
      return 2;
    }
    console.error(`store-compare: pod ${name} on ${node}, memory ${memory}, cpu ${cpu}`);
    // Running or already done, then its log followed to the end.
    for (let i = 0; i < 300; i++) {
      const phase = kubectl(["-n", ns, "get", "pod", name, "-o", "jsonpath={.status.phase}"]).out.trim();
      if (phase === "Running" || phase === "Succeeded" || phase === "Failed") break;
      await Bun.sleep(1_000);
    }
    const logs = Bun.spawn(["kubectl", "-n", ns, "logs", "-f", `pod/${name}`], { stdout: "inherit", stderr: "inherit" });
    await logs.exited;
    for (let i = 0; i < 60; i++) {
      const code = kubectl(["-n", ns, "get", "pod", name, "-o", "jsonpath={.status.containerStatuses[0].state.terminated.exitCode}"]).out.trim();
      if (code !== "") {
        const reason = kubectl(["-n", ns, "get", "pod", name, "-o", "jsonpath={.status.containerStatuses[0].state.terminated.reason}"]).out.trim();
        if (reason === "OOMKilled") console.error(`store-compare: the comparison ran out of its ${memory}; --memory raises it, or leave the longest runs out of --runs`);
        return Number(code);
      }
      await Bun.sleep(1_000);
    }
    console.error("store-compare: the pod did not report an exit");
    return 2;
  } finally {
    remove();
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
