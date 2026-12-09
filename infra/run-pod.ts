/**
 * The pod launcher: one episode as one Kubernetes pod, created from the
 * chart's template and watched until it ends: a probe's while `policy.runPods`
 * is `probes`, and every codex episode's (`episodeRunsInPod`).
 *
 * The chart renders the template (ConfigMap `<release>-run-pod-template`,
 * mounted into the fleet pod): volumes, nodeSelector, security context,
 * tini, the enumerated secret references, the harness env, the resources.
 * Cluster specifics stay in the chart; this file fills in only what differs
 * per episode — image, command, args, env stamps, labels — and strips what the
 * episode's driver does not use. Two of those strips are the point of running
 * a pod rather than a child of the fleet process, whose environment every run
 * inherits whole: a run pod carries the module secret and the one model key or
 * lane token its driver bills, and nothing else; and no `ANTHROPIC_*` variable
 * can reach it at all (claude-code is subscription-only), nor any SOAP or
 * STAGER one (the party stager's admin console and credential), which
 * `runPodEnv` enforces by throwing rather than filtering. Of the runs tree it
 * mounts only its own run directory (`runPodRunsMounts`), and what run.ts
 * would read from the other runs the launcher reads for it and hands over in
 * its env (`stageRunDir`).
 *
 * Images are refused unless their repository is in the chart's allow-list
 * (`runPods.allowedImages`; the release runner by default, GHCR's copy of it on
 * the cluster), tagged or digest-pinned, never `:latest` — so a store write
 * cannot run an arbitrary image with the fleet's tokens. Every run records the
 * digest it actually ran (`runs/<id>/image.json`) and a resume relaunches that
 * digest whatever its arm says now, because harness drift between builds is as
 * large as model differences and a resumed run is still one run.
 *
 * Waits are bounded. A pod that will not pull, cannot be scheduled, or is
 * evicted ends the attempt as a launch failure with the reason, never as a
 * hang the roster waits out all night.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { archiveIfStillborn } from "../runner/src/archive";
import { holdsOnlyLaunchFiles } from "../runner/src/launch-files";
import { buildLaunchContext, encodeLaunchContext, hygieneAccountsOf, LAUNCH_CONTEXT_ENV } from "../runner/src/launch-context";
import { fanoutAccountsOf } from "../runner/src/party";
import { runWorldOf, SHARED_WORLD } from "../runner/src/session-record";
import { ARCHIVE_DIR } from "../runner/src/archive-dir";
import { DRIVER_POD_VOLUMES, entryOf, HOME_CREDENTIAL_ENVS, RUN_POD_STAMP_ENV, type RosterDriver } from "../runner/src/drivers";
import type { EpisodeExit, EpisodeHandle, EpisodeLaunch, EpisodeLauncher, LaunchSecretReader } from "./episode-launcher";
import { EPISODE_TERM_GRACE_MS, episodeSecretEnv, refusedEpisode } from "./episode-launcher";
import { launchSecret, SEALED_SECRET_ENV, STORE_KEY_ENV } from "../runner/src/store-secrets";
import { digestOf, K8sClient, K8sError, type Pod, type PodEnvVar } from "./k8s-client";
import { runPodsOf, type RunPodsSetting } from "./run-fleet-credentials";

// ------------------------------------------------------------------ names

/** The port secret's variable, which every run reads (`@wrathbench/mcp/module-auth`). */
const MODULE_SECRET_ENV = "WRATHBENCH_MODULE_SECRET";

/** The pods a drain and the deploy scripts select on: `app.kubernetes.io/component=run`. */
export const RUN_POD_COMPONENT = "run";
const LABEL_PREFIX = "wrathbench.shard.page/";
/** A run id can exceed 63 characters, so the label is its hash and the id is an annotation. */
const RUN_HASH_LABEL = `${LABEL_PREFIX}run`;
/** The roster process that owns the pod, so the fleet's drain can ask "does this roster have an episode in flight". */
export const ROSTER_PID_LABEL = `${LABEL_PREFIX}roster-pid`;
const RUN_ID_ANNOTATION = `${LABEL_PREFIX}run-id`;
/** The image as the arm (or the release) named it, before digest resolution. */
export const IMAGE_ANNOTATION = `${LABEL_PREFIX}image`;
/** This repository's runner, when an arm names no command. */
export const DEFAULT_RUN_COMMAND = ["bun", "runner/src/run.ts"];
/** Where the chart mounts the rendered template and the launcher's own settings into the fleet pod. */
const RUN_POD_TEMPLATE_ENV = "WRATHBENCH_RUN_POD_TEMPLATE";
export const RUN_POD_LAUNCHER_ENV = "WRATHBENCH_RUN_POD_LAUNCHER";
export const DEFAULT_RUN_POD_TEMPLATE = "/etc/wrathbench/run-pod/pod.json";
export const DEFAULT_RUN_POD_LAUNCHER = "/etc/wrathbench/run-pod/launcher.json";
export const IMAGE_RECORD_FILE = "image.json";

function runHashLabel(runId: string): string {
  return new Bun.CryptoHasher("sha256").update(runId).digest("hex").slice(0, 16);
}

// ------------------------------------------------------------------ images

export interface ImageRef {
  /** The whole reference as given. */
  ref: string;
  /** Registry, project and name — everything before the tag or digest. */
  repo: string;
  tag: string | undefined;
  digest: string | undefined;
}

/** Split an OCI reference. Returns a reason when it is not one. */
export function parseImageRef(ref: string): ImageRef | { error: string } {
  if (typeof ref !== "string" || ref.trim().length !== ref.length || ref.length === 0) return { error: `not an image reference: ${JSON.stringify(ref)}` };
  let rest = ref;
  let digest: string | undefined;
  const at = rest.indexOf("@");
  if (at >= 0) {
    digest = rest.slice(at + 1);
    rest = rest.slice(0, at);
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) return { error: `${ref}: the digest must be sha256:<64 hex>` };
  }
  let tag: string | undefined;
  const slash = rest.lastIndexOf("/");
  const colon = rest.lastIndexOf(":");
  if (colon > slash) {
    tag = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(tag)) return { error: `${ref}: ${JSON.stringify(tag)} is not a tag` };
  }
  if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:(?::[0-9]+)?\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/.test(rest)) {
    return { error: `${ref}: ${JSON.stringify(rest)} is not a repository path` };
  }
  return { ref, repo: rest, tag, digest };
}

/**
 * Why an image may not be launched, or undefined when it may. `allowedImages`
 * are repositories: a reference matches when its repository IS one of them or
 * sits under one (`ghcr.io/shard` admits `ghcr.io/shard/wrathbench-runner`),
 * never on a bare string prefix, so `…/wrathbench-runner-x` is not admitted by
 * `…/wrathbench-runner`. A tag or a digest is required and `latest` is refused:
 * a run must be able to say which build it ran.
 */
export function imageRefusal(ref: string, allowedImages: readonly string[]): string | undefined {
  const parsed = parseImageRef(ref);
  if ("error" in parsed) return parsed.error;
  if (parsed.tag === undefined && parsed.digest === undefined) return `${ref} is untagged — pin a tag or a digest`;
  if (parsed.tag === "latest") return `${ref}: a mutable tag is not a build; pin the tag or the digest`;
  const admitted = allowedImages.some((a) => parsed.repo === a || parsed.repo.startsWith(`${a.replace(/\/$/, "")}/`));
  if (!admitted) {
    return `${ref} is outside the allowed repositories (${allowedImages.join(", ") || "none configured"}) — chart value runPods.allowedImages`;
  }
  return undefined;
}

/**
 * The harness stamp a pinned image gives its runs: its tag, which for an image
 * built by `infra/build-images.sh` or the PR workflow is the `git describe` of
 * its source (`harness-0.5-940-gabc1234`, `…-pr12`) and therefore still names a
 * series. A digest-only reference has no tag to say which build it was, so the
 * stamp is `<repository basename>@sha256:<12 hex>`; that stamp names no series,
 * and such a run is grouped by its campaign and arm alone.
 */
export function harnessStampOf(image: ImageRef): string {
  if (image.tag !== undefined) return image.tag;
  const base = image.repo.slice(image.repo.lastIndexOf("/") + 1);
  return `${base}@${image.digest!.slice(0, "sha256:".length + 12)}`;
}

// -------------------------------------------------------------- image.json

export interface ImageRecord {
  /** The reference the pod was created with (the arm's, or the release's). */
  ref: string;
  /** `sha256:…` as the node resolved it, from the container's `imageID`. */
  digest: string;
  pod: string;
  node: string;
  startedAt: number;
}

export function readImageRecord(runDir: string): ImageRecord | undefined {
  const path = join(runDir, IMAGE_RECORD_FILE);
  if (!existsSync(path)) return undefined;
  try {
    const r = JSON.parse(readFileSync(path, "utf8")) as Partial<ImageRecord>;
    if (typeof r.ref !== "string" || typeof r.digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(r.digest)) return undefined;
    return { ref: r.ref, digest: r.digest, pod: typeof r.pod === "string" ? r.pod : "", node: typeof r.node === "string" ? r.node : "", startedAt: typeof r.startedAt === "number" ? r.startedAt : 0 };
  } catch {
    return undefined;
  }
}

function writeImageRecord(runDir: string, record: ImageRecord): void {
  mkdirSync(runDir, { recursive: true });
  const path = join(runDir, IMAGE_RECORD_FILE);
  writeFileSync(`${path}.tmp`, JSON.stringify(record, null, 2) + "\n");
  renameSync(`${path}.tmp`, path);
}

// ------------------------------------------------------------- env builder

export interface RunPodEnvOptions {
  driver: RosterDriver;
  /** The CLI driver's credential variable (its credential's `secretEnv`); undefined is the driver's default. */
  credentialEnv: string | undefined;
  apiKeyEnv: string;
  /** Plain values set last, over the template's. */
  stamps: Record<string, string>;
  /**
   * The env Secret key the module secret is read from, when not the
   * template's: an eval world's own (`LauncherSettings.worldsSecretKey`). The
   * reference is rewritten, so the pod spec still never holds the value.
   */
  moduleSecretKey?: string;
  /**
   * The episode's secret as the config store holds it, sealed: it replaces
   * the template's reference to that variable, and the pod opens it with the
   * store key (`unsealLaunchSecret`). Absent: the template's reference stands.
   */
  sealed?: { name: string; sealed: string };
}

/**
 * The template's env with every credential the driver does not bill removed,
 * then the stamps. A `secretKeyRef` survives only as the module secret or the
 * one key this driver reads: claude-code its credential's OAuth token, openai
 * its `apiKeyEnv`, codex nothing (its credential is the mounted home
 * directory, named by a plain variable that survives only for codex). Anything `ANTHROPIC_*` is
 * refused outright, template or stamp: there is no run that may carry one.
 *
 * A secret the config store holds for that one variable wins over the
 * template's reference (`sealed`): the reference is dropped, and the pod gets
 * the row's ciphertext in `WRATHBENCH_SEALED_SECRET` beside the store key's
 * own reference, which it keeps only then. The pod spec, and so the API
 * server, never holds the value.
 */
export function runPodEnv(template: readonly PodEnvVar[], opts: RunPodEnvOptions): PodEnvVar[] {
  const driver = entryOf(opts.driver);
  const token = driver.credential?.holds === "token" ? opts.credentialEnv ?? driver.credential.defaultEnv : undefined;
  const home = driver.credential?.holds === "home" ? opts.credentialEnv ?? driver.credential.defaultEnv : undefined;
  const keep = new Set<string>([MODULE_SECRET_ENV]);
  if (token !== undefined) keep.add(token);
  if (driver.endpoint) keep.add(opts.apiKeyEnv);
  if (opts.sealed !== undefined) {
    if (!keep.has(opts.sealed.name)) throw new Error(`run pod env: a sealed ${opts.sealed.name} is not the variable this driver bills`);
    keep.delete(opts.sealed.name);
    keep.add(STORE_KEY_ENV);
  }
  // Checked on the inputs, not the output: a template that carries one is
  // wrong for every driver, and must fail before a single pod is built from it.
  for (const name of [...template.map((e) => e.name), ...Object.keys(opts.stamps)]) {
    if (name.startsWith("ANTHROPIC_")) throw new Error(`run pod env: ${name} may never reach a run pod (claude-code is subscription-only)`);
    if (name === SEALED_SECRET_ENV) throw new Error(`run pod env: ${name} is the launcher's to set, never a template's or a stamp`);
    // The party stager's SOAP console and its admin credential are the
    // fleet's and the runner's, never an episode's (docs/proposals/GROUP-PLAY.md §3).
    if (name === "WRATHBENCH_WORLDS_MODULE_SECRET") throw new Error(`run pod env: ${name} is the fleet's; an episode on a world gets it as WRATHBENCH_MODULE_SECRET, by reference`);
    if (/SOAP|STAGER/.test(name)) throw new Error(`run pod env: ${name} may never reach a run pod (SOAP and the STAGER credential are the stager's alone)`);
  }
  if (STORE_KEY_ENV in opts.stamps || template.some((e) => e.name === STORE_KEY_ENV && e.valueFrom?.secretKeyRef === undefined)) {
    throw new Error(`run pod env: ${STORE_KEY_ENV} comes only from the Secret, by reference`);
  }
  if (opts.moduleSecretKey !== undefined) {
    if (opts.moduleSecretKey === MODULE_SECRET_ENV || !/^[A-Za-z0-9_.-]+$/.test(opts.moduleSecretKey)) throw new Error(`run pod env: ${opts.moduleSecretKey} is not an eval world's own secret key`);
    if (!template.some((e) => e.name === MODULE_SECRET_ENV && e.valueFrom?.secretKeyRef !== undefined)) throw new Error(`run pod env: the template carries no ${MODULE_SECRET_ENV} reference to point at ${opts.moduleSecretKey}`);
  }
  const out: PodEnvVar[] = [];
  for (const e of template) {
    if (e.valueFrom?.secretKeyRef !== undefined && !keep.has(e.name)) continue;
    if (e.name === MODULE_SECRET_ENV && opts.moduleSecretKey !== undefined && e.valueFrom?.secretKeyRef !== undefined) {
      out.push({ name: e.name, valueFrom: { secretKeyRef: { ...e.valueFrom.secretKeyRef, key: opts.moduleSecretKey, optional: false } } });
      continue;
    }
    // The codex home's directory is a plain value; it is still a credential's
    // address and goes only to the driver that reads it.
    if (HOME_CREDENTIAL_ENVS.includes(e.name) && home === undefined) continue;
    if (e.name in opts.stamps) continue;
    out.push(structuredClone(e));
  }
  for (const [name, value] of Object.entries(opts.stamps)) out.push({ name, value });
  if (opts.sealed !== undefined) {
    if (!out.some((e) => e.name === STORE_KEY_ENV)) throw new Error(`run pod env: ${opts.sealed.name} is stored sealed, and the template carries no ${STORE_KEY_ENV} to open it`);
    out.push({ name: SEALED_SECRET_ENV, value: `${opts.sealed.name}:${opts.sealed.sealed}` });
  }
  return out;
}

// -------------------------------------------------------------- pod builder

export interface BuildRunPodOptions {
  runId: string;
  /** The reference the container runs: the arm's, the release's, or `repo@digest` on a resume. */
  image: string;
  /** The reference as requested, for the annotation and `WRATHBENCH_RUN_IMAGE`. */
  requestedRef: string;
  command: string[] | null;
  args: string[];
  env: RunPodEnvOptions;
  /** The fleet pod, so a fleet stop or crash takes its run pods with it. */
  owner: { name: string; uid: string } | undefined;
  rosterPid: number;
  graceMs: number;
  extraPullSecrets?: readonly string[];
  /**
   * A freeplay continuation's predecessor, relative to the runs directory
   * (`<id>`, or `archive/<id>` once archived): the one other run directory
   * the pod mounts, read-only (`runPodRunsMounts`).
   */
  predecessor?: string;
}

type VolumeMount = NonNullable<Pod["spec"]["containers"][number]["volumeMounts"]>[number];

/** The template's mount of the whole runs directory, which no run pod keeps. */
const RUNS_SUBPATH = "runs";
const RUN_ID_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * The run pod's view of the runs tree: its own run directory read-write, at
 * the path it has in the fleet pod, and a continuation's predecessor
 * read-only. Never the runs directory itself: a codex model's own runtime can
 * read every file in its pod, and the other runs' records are not its to
 * read. What run.ts reads from the other runs, the launcher reads for it
 * (`runner/src/launch-context.ts`).
 */
export function runPodRunsMounts(mounts: readonly VolumeMount[], runId: string, predecessor: string | undefined): VolumeMount[] {
  if (!RUN_ID_SEGMENT.test(runId)) throw new Error(`run id ${JSON.stringify(runId)} is not one path segment`);
  if (predecessor !== undefined) {
    const id = predecessor.startsWith(`${ARCHIVE_DIR}/`) ? predecessor.slice(ARCHIVE_DIR.length + 1) : predecessor;
    if (!RUN_ID_SEGMENT.test(id) || id === runId) throw new Error(`predecessor ${JSON.stringify(predecessor)} is not another run's directory`);
  }
  const at = mounts.findIndex((m) => m.subPath === RUNS_SUBPATH);
  const runs = mounts[at];
  if (runs === undefined) throw new Error(`run pod template mounts no runs directory (subPath ${RUNS_SUBPATH})`);
  const own = { name: runs.name, mountPath: `${runs.mountPath}/${runId}`, subPath: `${RUNS_SUBPATH}/${runId}` };
  const pred = predecessor === undefined ? [] : [{ name: runs.name, mountPath: `${runs.mountPath}/${predecessor}`, subPath: `${RUNS_SUBPATH}/${predecessor}`, readOnly: true }];
  return [...mounts.slice(0, at), own, ...pred, ...mounts.slice(at + 1)];
}

/**
 * The template with this episode filled in. A custom `command` replaces the
 * template's whole command (tini included): a foreign image owns its own
 * pid 1 and may not have tini where this one does. The template's command is
 * the entrypoint prefix for this repository's runner only.
 */
export function buildRunPod(template: Pod, opts: BuildRunPodOptions): Pod {
  const pod = structuredClone(template);
  pod.apiVersion = "v1";
  pod.kind = "Pod";
  const container = pod.spec.containers[0];
  if (container === undefined) throw new Error("run pod template has no container");
  pod.metadata.labels = {
    ...(pod.metadata.labels ?? {}),
    "app.kubernetes.io/component": RUN_POD_COMPONENT,
    [RUN_HASH_LABEL]: runHashLabel(opts.runId),
    [ROSTER_PID_LABEL]: String(opts.rosterPid),
  };
  pod.metadata.annotations = { ...(pod.metadata.annotations ?? {}), [RUN_ID_ANNOTATION]: opts.runId, [IMAGE_ANNOTATION]: opts.requestedRef };
  if (opts.owner !== undefined) {
    pod.metadata.ownerReferences = [{ apiVersion: "v1", kind: "Pod", name: opts.owner.name, uid: opts.owner.uid }];
  }
  pod.spec.terminationGracePeriodSeconds = Math.ceil(opts.graceMs / 1000);
  container.image = opts.image;
  container.command = opts.command ?? [...(container.command ?? []), ...DEFAULT_RUN_COMMAND];
  container.args = [...opts.args];
  // The stamp run.ts reads to know it is in a run pod (`inProcessRunPodRefusal`), set last so nothing overrides it.
  container.env = [...runPodEnv(container.env ?? [], opts.env).filter((e) => e.name !== RUN_POD_STAMP_ENV), { name: RUN_POD_STAMP_ENV, value: "1" }];
  container.volumeMounts = runPodRunsMounts(container.volumeMounts ?? [], opts.runId, opts.predecessor);
  // A lane volume (the Codex home) is mounted only on its own driver's pod.
  const unused = DRIVER_POD_VOLUMES.filter((v) => !entryOf(opts.env.driver).podVolumes.includes(v));
  if (unused.length > 0) {
    container.volumeMounts = (container.volumeMounts ?? []).filter((m) => !unused.includes(m.name));
    pod.spec.volumes = (pod.spec.volumes ?? []).filter((v) => !unused.includes(v.name));
  }
  if (opts.extraPullSecrets !== undefined && opts.extraPullSecrets.length > 0) {
    const have = ((pod.spec["imagePullSecrets"] as { name: string }[] | undefined) ?? []).map((s) => s.name);
    pod.spec["imagePullSecrets"] = [...have, ...opts.extraPullSecrets.filter((n) => !have.includes(n))].map((name) => ({ name }));
  }
  return pod;
}

// ----------------------------------------------------------------- launcher

/** Waiting reasons that will not clear on their own; the attempt ends at once. */
const FATAL_WAITING = new Set(["ImagePullBackOff", "InvalidImageName", "ErrImageNeverPull", "CreateContainerConfigError", "CreateContainerError"]);

export interface PodLauncherOptions {
  client: K8sClient;
  template: Pod;
  allowedImages: readonly string[];
  owner: { name: string; uid: string } | undefined;
  rosterPid: number;
  /** Pull Secrets the chart adds for run pods on top of the template's. */
  imagePullSecrets?: readonly string[];
  /** The eval worlds' own secret key (`LauncherSettings.worldsSecretKey`), for an episode on one. */
  worldsSecretKey?: string;
  /** Reads the episode's stored secret at launch (`launchSecret`); a test injects its own. */
  secrets?: LaunchSecretReader;
  pollMs?: number;
  /** A pod still Pending this long is a launch failure. */
  pendingMaxMs?: number;
  /** `Unschedulable` this long is a launch failure (a node may free up; a wrong selector never does). */
  unschedulableMaxMs?: number;
  /** The API unreachable this long ends the attempt as unknown. */
  apiErrorMaxMs?: number;
  /** Where the pod's log goes; the roster's stdout by default. */
  sink?: (chunk: Uint8Array) => void;
  now?: () => number;
}

export class PodLauncher implements EpisodeLauncher {
  readonly kind = "pod" as const;
  constructor(readonly opts: PodLauncherOptions) {}

  /**
   * The image this launch runs, or why it may not. The release image is the
   * template's. A probe's resume with an `image.json` relaunches that digest,
   * whatever the arm says now; the allow-list applies to it the same way. Any
   * other episode in a pod (a `runPod` driver's, with no `launch`) resumes on
   * the release image, as a child process would: its `image.json` is a record
   * of where it ran, never a pin.
   */
  resolveImage(launch: EpisodeLaunch): { image: string; requested: ImageRef; stamp: string } | { refused: string } {
    const templateImage = this.opts.template.spec.containers[0]?.image;
    if (templateImage === undefined) return { refused: "run pod template has no container image" };
    const requestedRef = launch.spec.launch?.image ?? templateImage;
    const requested = parseImageRef(requestedRef);
    if ("error" in requested) return { refused: requested.error };
    let image = requestedRef;
    if (launch.resume && launch.spec.launch !== undefined) {
      const record = readImageRecord(launch.runDir);
      if (record !== undefined) {
        const recorded = parseImageRef(record.ref);
        if ("error" in recorded) return { refused: `${IMAGE_RECORD_FILE} of ${launch.spec.runId} names ${record.ref}: ${recorded.error}` };
        const pinned = `${recorded.repo}@${record.digest}`;
        const refusal = imageRefusal(pinned, this.opts.allowedImages);
        if (refusal !== undefined) return { refused: `resume of ${launch.spec.runId}: ${refusal}` };
        if (launch.spec.launch?.image !== null && launch.spec.launch?.image !== undefined && launch.spec.launch.image !== record.ref) {
          launch.log(`resume ${launch.spec.runId}: relaunching the digest it first ran (${record.ref}) rather than the arm's current ${launch.spec.launch.image}`);
        }
        return { image: pinned, requested: recorded, stamp: harnessStampOf(recorded) };
      }
    }
    const refusal = imageRefusal(image, this.opts.allowedImages);
    if (refusal !== undefined) return { refused: refusal };
    // The release image keeps the fleet's own stamp (the roster's env); an
    // explicit image is stamped as itself, never as master.
    const stamp = launch.spec.launch?.image === null || launch.spec.launch === undefined ? launch.env["WRATHBENCH_HARNESS_VERSION"] ?? harnessStampOf(requested) : harnessStampOf(requested);
    return { image, requested, stamp };
  }

  async start(launch: EpisodeLaunch): Promise<EpisodeHandle> {
    const resolved = this.resolveImage(launch);
    if ("refused" in resolved) return refusedEpisode(resolved.refused);
    // The stored secret, read at this launch and checked here with the fleet's
    // key: one that does not open refuses the launch before a pod exists.
    const secretName = episodeSecretEnv(launch.spec);
    const stored = secretName === undefined ? undefined : (this.opts.secrets ?? ((n) => launchSecret(n)))(secretName);
    if (stored?.source === "refused") return refusedEpisode(`${launch.spec.runId}: ${stored.why}`);
    const staged = stageRunDir(launch);
    if ("refused" in staged) return refusedEpisode(staged.refused);
    let body: Pod;
    try {
      body = buildRunPod(this.opts.template, {
      runId: launch.spec.runId,
      image: resolved.image,
      requestedRef: resolved.requested.ref,
      command: launch.spec.launch?.command ?? null,
      args: launch.args,
      env: {
        driver: launch.spec.driver,
        credentialEnv: launch.spec.placedOn?.env,
        apiKeyEnv: launch.spec.apiKeyEnv,
        // The run names the image only when a probe's arm chose it: any other
        // pod runs the release image, as a child process would, and is stamped
        // as one.
        stamps: { ...launch.env, WRATHBENCH_HARNESS_VERSION: resolved.stamp, ...(launch.spec.launch !== undefined ? { WRATHBENCH_RUN_IMAGE: resolved.requested.ref } : {}), [LAUNCH_CONTEXT_ENV]: staged.context },
        ...(launch.onWorld === true && this.opts.worldsSecretKey !== undefined ? { moduleSecretKey: this.opts.worldsSecretKey } : {}),
        ...(stored?.source === "store" && secretName !== undefined ? { sealed: { name: secretName, sealed: stored.sealed } } : {}),
      },
      owner: this.opts.owner,
      rosterPid: this.opts.rosterPid,
      graceMs: EPISODE_TERM_GRACE_MS,
      ...(this.opts.imagePullSecrets !== undefined ? { extraPullSecrets: this.opts.imagePullSecrets } : {}),
      ...(staged.predecessor !== undefined ? { predecessor: staged.predecessor } : {}),
      });
    } catch (e) {
      return refusedEpisode(`run pod for ${launch.spec.runId} refused: ${e instanceof Error ? e.message : String(e)}`);
    }
    let created: Pod;
    try {
      created = await this.opts.client.createPod(body);
    } catch (e) {
      const why = `run pod create refused: ${e instanceof Error ? e.message : String(e)}`;
      return refusedEpisode(why, isQuotaRefusal(e) ? { noCapacity: true } : {});
    }
    const name = created.metadata.name ?? body.metadata.generateName ?? "?";
    launch.log(`run pod ${name} created for ${launch.spec.runId}: image ${resolved.image}, harness stamp ${resolved.stamp}`);
    return new PodHandle(this.opts, name, resolved.image, resolved.requested.ref, launch);
  }
}

/**
 * The run directory as the pod will see it, made here before the pod exists,
 * and what run.ts would have read from the other runs, which the pod cannot
 * see. The fleet pod makes the directory, as the user both pods run as,
 * rather than the kubelet, whose subPath directory would be root's. It reads
 * hygiene's owners, the credential's newest usage and the deployment's own
 * guids on the run's world into the context the pod is handed
 * (`launch-context.ts`). A fresh launch is checked against the archive here,
 * the half of `assertRunDirFree` the pod cannot make, and a continuation's
 * predecessor is found where it is, live or archived, so the pod mounts that
 * directory and no other. One found nowhere is not mounted at all (the kubelet
 * would make an empty one): the runner then starts fresh and records the drop,
 * as it always has.
 */
export function stageRunDir(launch: Pick<EpisodeLaunch, "spec" | "resume" | "runDir" | "args">): { context: string; predecessor?: string } | { refused: string } {
  const runId = launch.spec.runId;
  const runsDir = dirname(launch.runDir);
  try {
    if (!launch.resume && !holdsOnlyLaunchFiles(join(runsDir, ARCHIVE_DIR, runId))) {
      return { refused: `run id already on disk: ${join(runsDir, ARCHIVE_DIR, runId)} — an archived run answers to ${runId}` };
    }
    mkdirSync(launch.runDir, { recursive: true });
    const placed = launch.spec.placedOn;
    const context = encodeLaunchContext(
      buildLaunchContext({
        runsDir,
        runId,
        resume: launch.resume,
        // The flags' accounts, and a one-agent arm's whole party, which its
        // argv does not name: the runner checks owners on every one.
        accounts: hygieneAccountsOf({ ...flagOf(launch.args, "account"), ...flagOf(launch.args, "accounts") }, fanoutAccountsOf(launch.spec.campaignFile?.fanout)),
        credentials: placed === undefined ? null : [placed.id, `env:${placed.env}`],
        world: runWorldOf(launch.runDir) ?? SHARED_WORLD,
      }),
    );
    const from = launch.resume ? undefined : flagOf(launch.args, "continue-from")["continue-from"];
    if (from === undefined) return { context };
    for (const rel of [from, `${ARCHIVE_DIR}/${from}`]) {
      if (existsSync(join(runsDir, rel, "meta.json"))) return { context, predecessor: rel };
    }
    return { context };
  } catch (e) {
    return { refused: `run pod for ${runId}: its run directory could not be staged (${e instanceof Error ? e.message : String(e)})` };
  }
}

/**
 * A supervisor flag's value from run.ts's args, the first time it is given:
 * the supervisor's own come before an arm's, and an arm on its own image may
 * carry flags run.ts's parser would refuse, so this never parses the rest.
 */
function flagOf(args: readonly string[], name: string): Record<string, string> {
  const at = args.indexOf(`--${name}`);
  const value = at < 0 ? undefined : args[at + 1];
  return value === undefined || value.startsWith("--") ? {} : { [name]: value };
}

/**
 * A pod create the namespace's ResourceQuota refused: `403 Forbidden … exceeded
 * quota: <name>, requested: …, used: …, limited: …`. Quota admission rejects
 * at creation, so no pod ever exists and nothing ran: the namespace is full
 * now and will have room once a run ends. Only that: every other refusal at
 * creation (an invalid spec, a policy webhook, RBAC) would refuse the same
 * pod every time, and stays a counted `launch-failed` so its square settles
 * as capped instead of being picked again every tick.
 */
export function isQuotaRefusal(e: unknown): boolean {
  return e instanceof K8sError && e.status === 403 && /\bexceeded quota\b/.test(e.message);
}

class PodHandle implements EpisodeHandle {
  readonly exited: Promise<EpisodeExit>;
  private stopping = false;
  /** The watch ended with the API silent, so the pod may still be running. */
  private apiLost = false;
  private node: string | undefined;
  private readonly now: () => number;
  private readonly sink: (chunk: Uint8Array) => void;
  private readonly logAbort = new AbortController();
  private logTask: Promise<void> | undefined;

  constructor(
    private readonly opts: PodLauncherOptions,
    private readonly name: string,
    private readonly image: string,
    private readonly requestedRef: string,
    private readonly launch: EpisodeLaunch,
  ) {
    this.now = opts.now ?? Date.now;
    this.sink = opts.sink ?? ((chunk) => process.stdout.write(chunk));
    this.exited = this.watch().then((exit) => this.settle(exit));
  }

  /**
   * A run that terminated with no model response goes to the archive, as
   * run.ts does it in a process (`archiveIfNoResponses`): the pod cannot see
   * the archive, so its launcher moves it, once the pod is gone and before the
   * roster reads the exit. Not when the API stopped answering, which leaves
   * the pod possibly still running.
   */
  private settle(exit: EpisodeExit): EpisodeExit {
    if (this.apiLost) return exit;
    try {
      const moved = archiveIfStillborn(dirname(this.launch.runDir), this.launch.spec.runId);
      if (moved !== null) this.launch.log(`${this.launch.spec.runId}: no model response — archived to ${moved}`);
    } catch (e) {
      this.launch.log(`${this.launch.spec.runId}: could not archive: ${e instanceof Error ? e.message : String(e)}`);
    }
    return exit;
  }

  describe(): string {
    return `pod ${this.name}${this.node !== undefined ? ` on ${this.node}` : ""} (${this.image})`;
  }

  async stop(graceMs: number): Promise<void> {
    this.stopping = true;
    try {
      await this.opts.client.deletePod(this.name, Math.ceil(graceMs / 1000));
    } catch (e) {
      this.launch.log(`run pod ${this.name}: delete failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    // The kubelet kills at the grace; the object lingers a little longer.
    await Promise.race([this.exited, Bun.sleep(graceMs + 30_000)]);
  }

  private async watch(): Promise<EpisodeExit> {
    const pollMs = this.opts.pollMs ?? 2_000;
    const pendingMax = this.opts.pendingMaxMs ?? 15 * 60_000;
    const unschedulableMax = this.opts.unschedulableMaxMs ?? 5 * 60_000;
    const apiErrorMax = this.opts.apiErrorMaxMs ?? 10 * 60_000;
    const createdAt = this.now();
    let running = false;
    let unschedulableSince: number | undefined;
    let apiErrorSince: number | undefined;
    for (let first = true; ; first = false) {
      if (!first) await Bun.sleep(pollMs);
      let pod: Pod | null;
      try {
        pod = await this.opts.client.getPod(this.name);
        apiErrorSince = undefined;
      } catch (e) {
        apiErrorSince ??= this.now();
        if (this.now() - apiErrorSince > apiErrorMax) {
          this.apiLost = true;
          return { code: 1, failure: `the Kubernetes API has not answered for ${Math.round(apiErrorMax / 60_000)}m (${e instanceof Error ? e.message : String(e)}); pod ${this.name} may still be running` };
        }
        continue;
      }
      if (pod === null) {
        await this.drainLog();
        // Gone without reporting an exit: the garbage collector after a fleet
        // restart, or an operator's delete. run.ts had its SIGTERM either way.
        return this.stopping ? { code: 130 } : { code: 1, failure: `pod ${this.name} disappeared before it reported an exit` };
      }
      this.node = pod.spec.nodeName ?? this.node;
      const status = pod.status ?? {};
      const cs = status.containerStatuses?.[0];
      if (!running && cs?.state?.running !== undefined) {
        running = true;
        const digest = digestOf(cs.imageID);
        if (digest !== undefined) {
          writeImageRecord(this.launch.runDir, { ref: this.requestedRef, digest, pod: this.name, node: this.node ?? "", startedAt: this.now() });
        }
        this.launch.log(`run pod ${this.name} running on ${this.node ?? "?"}: ${digest !== undefined ? `${this.image} is ${digest}` : `${this.image} (digest not reported)`}`);
        this.followLog();
      }
      if (cs?.state?.terminated !== undefined) {
        const t = cs.state.terminated;
        await this.drainLog();
        await this.remove();
        const code = t.exitCode ?? 1;
        const failure = t.reason !== undefined && t.reason !== "Completed" && t.reason !== "Error" ? `container ${t.reason}${t.message !== undefined ? `: ${t.message}` : ""}` : undefined;
        return failure !== undefined ? { code, failure } : { code };
      }
      if (status.phase === "Failed" || status.phase === "Succeeded") {
        // A phase without a container verdict: evicted, or preempted before start.
        await this.drainLog();
        await this.remove();
        return { code: 1, failure: `pod ${status.phase}${status.reason !== undefined ? ` (${status.reason})` : ""}${status.message !== undefined ? `: ${status.message}` : ""}` };
      }
      if (running || this.stopping) continue;
      const waiting = cs?.state?.waiting;
      if (waiting?.reason !== undefined && FATAL_WAITING.has(waiting.reason)) {
        await this.remove();
        return { code: 1, failure: `image ${this.image} will not start: ${waiting.reason}${waiting.message !== undefined ? ` — ${waiting.message}` : ""}` };
      }
      const scheduled = status.conditions?.find((c) => c.type === "PodScheduled");
      if (scheduled?.status === "False" && scheduled.reason === "Unschedulable") {
        unschedulableSince ??= this.now();
        if (this.now() - unschedulableSince > unschedulableMax) {
          await this.remove();
          return { code: 1, failure: `pod unschedulable for ${Math.round(unschedulableMax / 60_000)}m: ${scheduled.message ?? "no message"}` };
        }
      } else {
        unschedulableSince = undefined;
      }
      if (this.now() - createdAt > pendingMax) {
        await this.remove();
        return { code: 1, failure: `pod still ${status.phase ?? "Pending"} after ${Math.round(pendingMax / 60_000)}m${waiting?.reason !== undefined ? ` (${waiting.reason})` : ""}` };
      }
    }
  }

  /** Follow the container's log into the sink; retried on the next poll when the API is not ready to serve it. */
  private followLog(): void {
    if (this.logTask !== undefined) return;
    const container = this.opts.template.spec.containers[0]?.name;
    this.logTask = (async () => {
      let stream: ReadableStream<Uint8Array> | null = null;
      for (let attempt = 0; attempt < 5 && stream === null; attempt++) {
        if (attempt > 0) await Bun.sleep(1_000);
        try {
          stream = await this.opts.client.podLog(this.name, { follow: true, ...(container !== undefined ? { container } : {}), signal: this.logAbort.signal });
        } catch {
          stream = null;
        }
      }
      if (stream === null) {
        this.launch.log(`run pod ${this.name}: its log could not be followed; read it with kubectl logs ${this.name}`);
        return;
      }
      const reader = stream.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value !== undefined) this.sink(value);
        }
      } catch {
        // aborted, or the pod went away under the stream
      }
    })();
  }

  /** Let the follow finish once the container has, bounded so a stuck stream never holds the roster. */
  private async drainLog(): Promise<void> {
    if (this.logTask === undefined) return;
    await Promise.race([this.logTask, Bun.sleep(10_000)]);
    this.logAbort.abort();
  }

  private async remove(): Promise<void> {
    try {
      await this.opts.client.deletePod(this.name, 0);
    } catch (e) {
      this.launch.log(`run pod ${this.name}: could not be deleted after it ended: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

// ------------------------------------------------------------------ loading

export interface LauncherSettings {
  allowedImages: string[];
  imagePullSecrets: string[];
  /**
   * How many run pods may be in flight at once (the chart's `runPods.maxPods`),
   * or undefined for no cap. The supervisor plans under it (`SlotBook`'s
   * run-pod key), so it never launches a pod the namespace has no room for.
   */
  maxPods?: number;
  /** How many worlds may exist at once (the chart's `worlds.max`), or undefined for no cap. */
  maxWorlds?: number;
  /**
   * With hosted mode on, the env Secret key holding the eval worlds' own port
   * secret (`hosted.worldsSecretKey`): a run pod on a world gets a reference
   * to it as its WRATHBENCH_MODULE_SECRET. Undefined: worlds share the module secret.
   */
  worldsSecretKey?: string;
}

export function parseLauncherSettings(raw: unknown): LauncherSettings {
  if (typeof raw !== "object" || raw === null) throw new Error("launcher settings must be an object");
  const o = raw as { allowedImages?: unknown; imagePullSecrets?: unknown; maxPods?: unknown; maxWorlds?: unknown; worldsSecretKey?: unknown };
  const list = (v: unknown, what: string): string[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && x.length > 0)) throw new Error(`${what} must be an array of non-empty strings`);
    return v as string[];
  };
  if (o.maxPods !== undefined && o.maxPods !== null && !(typeof o.maxPods === "number" && Number.isInteger(o.maxPods) && o.maxPods > 0)) {
    throw new Error("maxPods must be a positive integer, or null for no cap");
  }
  if (o.maxWorlds !== undefined && o.maxWorlds !== null && !(typeof o.maxWorlds === "number" && Number.isInteger(o.maxWorlds) && o.maxWorlds > 0)) {
    throw new Error("maxWorlds must be a positive integer, or null for no cap");
  }
  if (o.worldsSecretKey !== undefined && !(typeof o.worldsSecretKey === "string" && /^[A-Za-z0-9_.-]+$/.test(o.worldsSecretKey) && o.worldsSecretKey !== MODULE_SECRET_ENV)) {
    throw new Error("worldsSecretKey must name a key of its own in the env Secret, not WRATHBENCH_MODULE_SECRET");
  }
  return {
    allowedImages: list(o.allowedImages, "allowedImages"),
    imagePullSecrets: list(o.imagePullSecrets, "imagePullSecrets"),
    ...(typeof o.maxPods === "number" ? { maxPods: o.maxPods } : {}),
    ...(typeof o.maxWorlds === "number" ? { maxWorlds: o.maxWorlds } : {}),
    ...(typeof o.worldsSecretKey === "string" ? { worldsSecretKey: o.worldsSecretKey } : {}),
  };
}

/** The launcher settings the chart mounts into the fleet pod, or why they could not be read. */
export function readLauncherSettings(env: Record<string, string | undefined> = process.env): LauncherSettings | { error: string } {
  const settingsPath = env[RUN_POD_LAUNCHER_ENV] ?? DEFAULT_RUN_POD_LAUNCHER;
  try {
    return parseLauncherSettings(JSON.parse(readFileSync(settingsPath, "utf8")));
  } catch (e) {
    return { error: `run pod launcher settings ${settingsPath} could not be read (${e instanceof Error ? e.message : String(e)})` };
  }
}

/**
 * The launcher for this fleet pod, from what the chart mounted and projected:
 * the template, the allow-list, the downward-API pod identity for the owner
 * reference, and the in-cluster client. A string is why there is none.
 */
export function loadPodLauncher(opts: { rosterPid: number; env?: Record<string, string | undefined>; client?: K8sClient | null }): PodLauncher | { error: string } {
  const env = opts.env ?? process.env;
  const client = opts.client === undefined ? K8sClient.inCluster(undefined, env) : opts.client;
  if (client === null) return { error: "no Kubernetes ServiceAccount token is mounted — this process is not a fleet pod" };
  const templatePath = env[RUN_POD_TEMPLATE_ENV] ?? DEFAULT_RUN_POD_TEMPLATE;
  let template: Pod;
  try {
    template = JSON.parse(readFileSync(templatePath, "utf8")) as Pod;
    if (template.spec?.containers?.[0]?.image === undefined) return { error: `${templatePath} is not a pod template with a container` };
  } catch (e) {
    return { error: `run pod template ${templatePath} could not be read (${e instanceof Error ? e.message : String(e)}) — the chart mounts it; is the deployed chart older than run pods?` };
  }
  const settings = readLauncherSettings(env);
  if ("error" in settings) return settings;
  const name = env["POD_NAME"];
  const uid = env["POD_UID"];
  const owner = name !== undefined && name.length > 0 && uid !== undefined && uid.length > 0 ? { name, uid } : undefined;
  return new PodLauncher({
    client,
    template,
    allowedImages: settings.allowedImages,
    imagePullSecrets: settings.imagePullSecrets,
    ...(settings.worldsSecretKey !== undefined ? { worldsSecretKey: settings.worldsSecretKey } : {}),
    owner,
    rosterPid: opts.rosterPid,
  });
}

/**
 * The book's run-pod setting where this process runs (`runPodsOf`): pods only
 * on the cluster, under the chart's cap when the mounted settings name one.
 * For a report; the supervisor reads the same settings on its tick.
 */
export function runPodsHere(mode: string, env: Record<string, string | undefined> = process.env): RunPodsSetting | undefined {
  const onCluster = env["WRATHBENCH_IN_CONTAINER"] === "1" && K8sClient.inCluster(undefined, env) !== null;
  if (!onCluster) return runPodsOf(mode, false, undefined);
  const settings = readLauncherSettings(env);
  return runPodsOf(mode, true, "error" in settings ? undefined : settings.maxPods);
}

/** How long the drain waits for the pod list on a tick: one roster's answer must not stall the others. */
export const DRAIN_POD_QUERY_TIMEOUT_MS = 5_000;

/**
 * Whether a roster process still has an episode running as a pod — the
 * supervisor's drain asks this beside its /proc scan, because a roster between
 * episodes and a roster whose episode is a pod both have no child process.
 *
 * For the drain a 403 or a 404 is a definite no: an API that will not let this
 * fleet list pods, or has no such resource, is one this fleet could not have
 * created a run pod through. With `strict` (the reap's question for the
 * dead-run settle, where a wrong "no" ends a run that is still playing) only
 * a listing is an answer, and a 403 or 404 throws like everything else that
 * is not one — a timeout, a 5xx, a refused connection — which each caller
 * reads as a pod that may be left.
 */
export async function rosterHasRunPod(client: K8sClient, rosterPid: number, opts: { timeoutMs?: number; strict?: boolean } = {}): Promise<boolean> {
  let pods: Pod[];
  try {
    pods = await client.listPods(`app.kubernetes.io/component=${RUN_POD_COMPONENT},${ROSTER_PID_LABEL}=${rosterPid}`, opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {});
  } catch (e) {
    if (opts.strict !== true && e instanceof K8sError && (e.status === 403 || e.status === 404)) return false;
    throw e;
  }
  return pods.some((p) => p.status?.phase !== "Succeeded" && p.status?.phase !== "Failed");
}
