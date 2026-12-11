/**
 * The module proposer's pod: one proposal (`runner/src/module-propose.ts`)
 * as one Kubernetes pod, built from the run-pod template the chart renders
 * (`run-pod.ts`), so it gets every guarantee a run pod has and fewer things
 * still.
 *
 * What it carries and why:
 *
 *  - The one credential its CLI bills: the lane's OAuth token, by reference
 *    (or sealed, as a run pod's), through the run pod's own env builder
 *    (`runPodEnv`), so no `ANTHROPIC_*`, SOAP or STAGER variable can reach
 *    it. It plays no game, so not the module secret either.
 *  - Its brief, read-only, and its own output directory, read-write, in place
 *    of the runs mount: `data/module-ladder/briefs/<n>/` and
 *    `data/module-ladder/proposals/<n>/`. No run's records, no other brief,
 *    no other proposal.
 *  - The reference bundle, read-only, at the template's own wiki mount: the
 *    name rules read its titles, and the proposer refuses without it.
 *  - The release image, which carries the proposer's private instructions
 *    (`build-images.sh`); without them the proposer refuses in one line.
 *
 * The fleet makes the output directory before the pod exists
 * (`stageProposal`), as it does a run directory, and reads the verdict the
 * pod leaves there (`collectProposal`).
 */

import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { BRIEF_FILES } from "../runner/src/module-brief";
import { RESULT_FILE } from "../runner/src/module-propose";
import { DEFAULT_CLAUDE_TOKEN_ENV, DRIVER_POD_VOLUMES, entryOf, type RosterDriver } from "../runner/src/drivers";
import type { K8sClient, Pod } from "./k8s-client";
import { runPodEnv } from "./run-pod";
import { MODULE_LADDER_DIR, PROPOSER_ACTIVE_DEADLINE_MS } from "./module-research-plan";

/** The pods a proposal runs in: `app.kubernetes.io/component=module-proposer`. */
export const PROPOSER_POD_COMPONENT = "module-proposer";
/** The annotation a proposer pod carries its proposal's number in. */
export const PROPOSAL_ANNOTATION = "wrathbench.shard.page/proposal";
/** The proposer's entry, after the template's entrypoint prefix. */
export const PROPOSER_COMMAND = ["bun", "runner/src/module-propose.ts"];
/** Where a proposal's brief and output live under the data volume. */
export const MODULE_LADDER_SUBPATH = MODULE_LADDER_DIR;
const MODULE_SECRET_ENV = "WRATHBENCH_MODULE_SECRET";

type VolumeMount = NonNullable<Pod["spec"]["containers"][number]["volumeMounts"]>[number];

export interface ProposerPodOptions {
  /** The proposal's number: its brief's and its output's directory. */
  n: number;
  /** The suite it proposes for, `<id>@<version>`. */
  suite: string;
  /** The proposer's roster name: the module's author. */
  author: string;
  model?: string | undefined;
  effort?: string | undefined;
  /** The proposer's roster entry's driver: its CLI, and which credential its pod may carry. */
  driver: RosterDriver;
  /** The lane's token variable (its credential's `secretEnv`). */
  credentialEnv: string;
  /** The credential's id, under which the pod writes the lane's usage readings for the fleet's gate. */
  credential?: string;
  /** The token as the config store holds it, sealed, when it is stored there. */
  sealed?: { name: string; sealed: string };
  /** The image; the template's (the release's) by default. */
  image?: string;
  owner: { name: string; uid: string } | undefined;
  graceMs: number;
}

/** The data volume's root as the template mounts it, from its runs mount. */
function dataRoot(mounts: readonly VolumeMount[]): { name: string; root: string } {
  const runs = mounts.find((m) => m.subPath === "runs");
  if (runs === undefined || !runs.mountPath.endsWith("/runs")) throw new Error("run pod template mounts no runs directory to find the data volume by");
  return { name: runs.name, root: runs.mountPath.slice(0, -"/runs".length) };
}

/** A proposal's directories under the data directory. */
export function proposalDirs(dataDir: string, n: number): { brief: string; out: string } {
  if (!Number.isInteger(n) || n < 1) throw new Error(`proposal number ${n} is not a positive integer`);
  return { brief: join(dataDir, MODULE_LADDER_SUBPATH, "briefs", String(n)), out: join(dataDir, MODULE_LADDER_SUBPATH, "proposals", String(n)) };
}

/**
 * Make proposal `n`'s output directory before its pod exists, as the user
 * both pods run as (the kubelet's subPath directory would be root's). Refused
 * when its brief is not there, or the directory already holds a verdict: a
 * proposal is made once.
 */
export function stageProposal(dataDir: string, n: number): { brief: string; out: string } | { refused: string } {
  const dirs = proposalDirs(dataDir, n);
  if (!existsSync(join(dirs.brief, BRIEF_FILES.readme))) return { refused: `proposal ${n}: there is no brief at ${dirs.brief}` };
  if (existsSync(join(dirs.out, RESULT_FILE))) return { refused: `proposal ${n}: ${dirs.out} already holds a verdict` };
  mkdirSync(dirs.out, { recursive: true });
  return dirs;
}

/** The run-pod template with proposal `n` filled in. */
export function buildProposerPod(template: Pod, o: ProposerPodOptions): Pod {
  const pod = structuredClone(template);
  pod.apiVersion = "v1";
  pod.kind = "Pod";
  const container = pod.spec.containers[0];
  if (container === undefined) throw new Error("run pod template has no container");
  // The proposer drives the Claude Code CLI (`claudeProposerSession`): an entry whose lane is its token.
  if (entryOf(o.driver).credential?.defaultEnv !== DEFAULT_CLAUDE_TOKEN_ENV) throw new Error(`a proposer runs the Claude Code CLI on a subscription token; driver ${o.driver} is not that`);
  const mounts = container.volumeMounts ?? [];
  const data = dataRoot(mounts);
  const wiki = mounts.find((m) => m.subPath === "wiki");
  if (wiki === undefined) throw new Error("run pod template mounts no reference bundle (subPath wiki); the proposer's name rules read it");
  const dirs = proposalDirs(data.root, o.n);
  pod.metadata.generateName = `${(pod.metadata.generateName ?? "wrathbench-run-").replace(/run-$/, "")}proposer-`;
  pod.metadata.labels = { ...(pod.metadata.labels ?? {}), "app.kubernetes.io/component": PROPOSER_POD_COMPONENT };
  pod.metadata.annotations = { ...(pod.metadata.annotations ?? {}), [PROPOSAL_ANNOTATION]: String(o.n) };
  if (o.owner !== undefined) pod.metadata.ownerReferences = [{ apiVersion: "v1", kind: "Pod", name: o.owner.name, uid: o.owner.uid }];
  pod.spec.terminationGracePeriodSeconds = Math.ceil(o.graceMs / 1000);
  // A proposal never outlives its deadline: the kubelet ends a pod that has run this long, Pending time aside, which the fleet's own age limit covers (`PROPOSAL_MAX_AGE_MS`).
  pod.spec.activeDeadlineSeconds = Math.ceil(PROPOSER_ACTIVE_DEADLINE_MS / 1000);
  if (o.image !== undefined) container.image = o.image;
  container.command = [...(container.command ?? []), ...PROPOSER_COMMAND];
  container.args = [
    "--brief",
    dirs.brief,
    "--out",
    dirs.out,
    "--suite",
    o.suite,
    "--author",
    o.author,
    "--credential-env",
    o.credentialEnv,
    ...(o.credential !== undefined ? ["--credential", o.credential] : []),
    "--wiki-bundle",
    join(wiki.mountPath, "bundle.sqlite"),
    ...(o.model !== undefined ? ["--model", o.model] : []),
    ...(o.effort !== undefined ? ["--effort", o.effort] : []),
  ];
  // The run pod's env builder, as for an episode of the proposer's own driver, less the module secret: a proposer plays no game.
  const env = runPodEnv(container.env ?? [], { driver: o.driver, credentialEnv: o.credentialEnv, apiKeyEnv: o.credentialEnv, stamps: {}, ...(o.sealed !== undefined ? { sealed: o.sealed } : {}) });
  if (o.sealed === undefined && !env.some((e) => e.name === o.credentialEnv && e.valueFrom?.secretKeyRef !== undefined)) throw new Error(`the run pod template carries no ${o.credentialEnv} to bill`);
  container.env = env.filter((e) => e.name !== MODULE_SECRET_ENV && !e.name.startsWith("WRATHBENCH_RUNS"));
  // Its brief read-only and its output in place of the runs mount; no lane volume.
  container.volumeMounts = [
    ...mounts.filter((m) => m.subPath !== "runs" && !DRIVER_POD_VOLUMES.includes(m.name)),
    { name: data.name, mountPath: dirs.brief, subPath: `${MODULE_LADDER_SUBPATH}/briefs/${o.n}`, readOnly: true },
    { name: data.name, mountPath: dirs.out, subPath: `${MODULE_LADDER_SUBPATH}/proposals/${o.n}` },
  ];
  pod.spec.volumes = (pod.spec.volumes ?? []).filter((v) => !DRIVER_POD_VOLUMES.includes(v.name));
  return pod;
}

/** Create proposal `n`'s pod; its name, or why it was refused. */
export async function startProposerPod(client: Pick<K8sClient, "createPod">, template: Pod, o: ProposerPodOptions): Promise<{ name: string } | { refused: string }> {
  let body: Pod;
  try {
    body = buildProposerPod(template, o);
  } catch (e) {
    return { refused: `proposer pod for proposal ${o.n} refused: ${e instanceof Error ? e.message : String(e)}` };
  }
  try {
    const created = await client.createPod(body);
    return { name: created.metadata.name ?? body.metadata.generateName ?? "?" };
  } catch (e) {
    return { refused: `proposer pod create refused: ${e instanceof Error ? e.message : String(e)}` };
  }
}
