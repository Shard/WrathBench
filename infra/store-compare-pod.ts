#!/usr/bin/env bun
/**
 * `bun wb store compare` on a cluster: `infra/store-compare.ts` in a pod of
 * its own, never inside the collector's container. The comparison's peak is
 * the viewer building the largest track it compares, which can be gigabytes;
 * inside the collector's container that shared the collector's limit, and an
 * OOM there takes ingestion down with it. Here it gets its own limit
 * (`--memory`, default 4Gi), and the worst it can do is fail itself.
 *
 *   bun infra/store-compare-pod.ts [--memory 4Gi] [compare args…]
 *
 * The pod is built from the collector's own Deployment, so it runs the
 * collector's image (the viewer group's tag) with its ClickHouse coordinates
 * (the password by the same Secret reference) and the tee's file:
 *
 * - on the collector's node, the data volume being RWO;
 * - the runs tree, the store and the config store mounted read-only (the
 *   listings that name a roster or the fleet read the config store; without
 *   it they have nothing to compare);
 * - labelled `app.kubernetes.io/component: store-compare`, so no
 *   ReplicaSet's selector adopts it and its own network policy applies;
 * - `restartPolicy: Never`, deleted when it ends, however it ends.
 *
 * Namespace and release from WRATHBENCH_K8S_NAMESPACE / WRATHBENCH_K8S_RELEASE,
 * as every wb host command takes them.
 */

import { randomBytes } from "node:crypto";

export const STORE_COMPARE_COMPONENT = "store-compare";
export const DEFAULT_MEMORY = "4Gi";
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

/** The comparison's pod: the collector's image, env and data volume, read-only, its own memory, on `node`. */
export function comparePod(o: { deployment: CollectorDeployment; release: string; node: string; name: string; memory: string; args: readonly string[] }): unknown {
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
      name: o.name,
      labels: { "app.kubernetes.io/instance": o.release, "app.kubernetes.io/component": STORE_COMPARE_COMPONENT },
    },
    spec: {
      nodeName: o.node,
      restartPolicy: "Never",
      automountServiceAccountToken: false,
      ...(spec.securityContext !== undefined ? { securityContext: spec.securityContext } : {}),
      ...(spec.imagePullSecrets !== undefined ? { imagePullSecrets: spec.imagePullSecrets } : {}),
      ...(spec.priorityClassName !== undefined ? { priorityClassName: spec.priorityClassName } : {}),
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
          resources: { requests: { cpu: "100m", memory: "512Mi" }, limits: { memory: o.memory } },
          volumeMounts: [
            { ...runs, readOnly: true },
            { ...store, readOnly: true },
            { name: runs.name, mountPath: "/wrathbench/data/config", subPath: "config", readOnly: true },
          ],
        },
      ],
    },
  };
}

function kubectl(args: string[], input?: string): { code: number; out: string; err: string } {
  const r = Bun.spawnSync(["kubectl", ...args], { stdin: input === undefined ? "ignore" : new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

async function main(argv: string[]): Promise<number> {
  const ns = process.env["WRATHBENCH_K8S_NAMESPACE"] || "wrathbench";
  const release = process.env["WRATHBENCH_K8S_RELEASE"] || "wrathbench";
  let memory = DEFAULT_MEMORY;
  const args: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--memory") memory = argv[++i] ?? DEFAULT_MEMORY;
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
  const name = `${release}-store-compare-${randomBytes(3).toString("hex")}`;
  let pod: unknown;
  try {
    pod = comparePod({ deployment: JSON.parse(dep.out) as CollectorDeployment, release, node, name, memory, args });
  } catch (e) {
    console.error(`store-compare: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  const created = kubectl(["-n", ns, "create", "-f", "-"], JSON.stringify(pod));
  if (created.code !== 0) {
    console.error(`store-compare: could not create the pod: ${created.err.trim()}`);
    return 2;
  }
  const remove = (): void => void kubectl(["-n", ns, "delete", "pod", name, "--wait=false", "--ignore-not-found"]);
  for (const sig of ["SIGINT", "SIGTERM"] as const)
    process.on(sig, () => {
      remove();
      process.exit(130);
    });
  try {
    console.error(`store-compare: pod ${name} on ${node}, memory limit ${memory}`);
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
