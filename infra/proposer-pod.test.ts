/**
 * The module proposer's pod (`proposer-pod.ts`): built from the run-pod
 * template, the one lane token and nothing else secret, its brief read-only
 * and its own output in place of the runs mount, the reference bundle kept;
 * and the chart's own rendering of the template when helm is on PATH.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Pod, PodEnvVar } from "./k8s-client";
import { buildProposerPod, PROPOSER_POD_COMPONENT, proposalDirs, stageProposal, startProposerPod } from "./proposer-pod";
import { SEALED_SECRET_ENV, STORE_KEY_ENV } from "../runner/src/store-secrets";
import { tempDirs } from "./temp-dirs";

const tempDir = tempDirs();
const RELEASE = "harbor.example/library/wrathbench-runner:harness-0.5-934-ge0ca125f";
const secretRef = (name: string, optional = true): PodEnvVar => ({ name, valueFrom: { secretKeyRef: { name: "wrathbench-env", key: name, optional } } });

/** The template the chart renders, in miniature, as `run-pod.test.ts` has it. */
function template(): Pod {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { generateName: "wrathbench-run-", labels: { "app.kubernetes.io/name": "wrathbench", "app.kubernetes.io/component": "run" } },
    spec: {
      restartPolicy: "Never",
      automountServiceAccountToken: false,
      containers: [
        {
          name: "run",
          image: RELEASE,
          command: ["/usr/bin/tini", "--"],
          env: [
            { name: "WRATHBENCH_IN_CONTAINER", value: "1" },
            { name: "WRATHBENCH_MODULE_URL", value: "http://worldserver:8086" },
            { name: "WRATHBENCH_RUNS_DIR", value: "/wrathbench/data/runs" },
            secretRef("WRATHBENCH_MODULE_SECRET", false),
            secretRef("CLAUDE_CODE_OAUTH_TOKEN"),
            secretRef("CLAUDE_CODE_OAUTH_TOKEN_2"),
            secretRef("OPENROUTER_KEY"),
            secretRef(STORE_KEY_ENV),
            { name: "CODEX_HOME", value: "/home/bun/.codex" },
          ],
          volumeMounts: [
            { name: "data", mountPath: "/wrathbench/data/runs", subPath: "runs" },
            { name: "data", mountPath: "/wrathbench/data/wiki", subPath: "wiki", readOnly: true },
            { name: "codex-home", mountPath: "/home/bun/.codex" },
            { name: "tmp", mountPath: "/tmp" },
          ],
        },
      ],
      volumes: [{ name: "data", persistentVolumeClaim: { claimName: "wrathbench-data" } }, { name: "codex-home", persistentVolumeClaim: { claimName: "wrathbench-codex-home" } }, { name: "tmp", emptyDir: {} }],
    },
  };
}

const OPTS = { n: 4, suite: "ml@1", author: "proposer-entry", model: "a-model", effort: "high", driver: "claude-code" as const, credentialEnv: "CLAUDE_CODE_OAUTH_TOKEN_2", owner: { name: "fleet", uid: "u1" }, graceMs: 90_000 };

const secretsOf = (pod: Pod): string[] => (pod.spec.containers[0]!.env ?? []).filter((e) => e.valueFrom !== undefined).map((e) => e.name).sort();

describe("the proposer pod", () => {
  test("one lane token, its brief read-only, its output, the bundle; no runs, no module secret, no lane volume", () => {
    const pod = buildProposerPod(template(), OPTS);
    const c = pod.spec.containers[0]!;
    expect(pod.metadata.labels!["app.kubernetes.io/component"]).toBe(PROPOSER_POD_COMPONENT);
    expect(pod.metadata.generateName).toBe("wrathbench-proposer-");
    expect(pod.metadata.ownerReferences).toEqual([{ apiVersion: "v1", kind: "Pod", name: "fleet", uid: "u1" }]);
    expect(c.command).toEqual(["/usr/bin/tini", "--", "bun", "runner/src/module-propose.ts"]);
    expect(c.args).toEqual([
      "--brief",
      "/wrathbench/data/module-ladder/briefs/4",
      "--out",
      "/wrathbench/data/module-ladder/proposals/4",
      "--suite",
      "ml@1",
      "--author",
      "proposer-entry",
      "--credential-env",
      "CLAUDE_CODE_OAUTH_TOKEN_2",
      "--wiki-bundle",
      "/wrathbench/data/wiki/bundle.sqlite",
      "--model",
      "a-model",
      "--effort",
      "high",
    ]);
    expect(secretsOf(pod)).toEqual(["CLAUDE_CODE_OAUTH_TOKEN_2"]);
    expect(c.env!.map((e) => e.name)).not.toContain("CODEX_HOME");
    expect(c.env!.map((e) => e.name)).not.toContain("WRATHBENCH_RUNS_DIR");
    expect(c.volumeMounts).toEqual([
      { name: "data", mountPath: "/wrathbench/data/wiki", subPath: "wiki", readOnly: true },
      { name: "tmp", mountPath: "/tmp" },
      { name: "data", mountPath: "/wrathbench/data/module-ladder/briefs/4", subPath: "module-ladder/briefs/4", readOnly: true },
      { name: "data", mountPath: "/wrathbench/data/module-ladder/proposals/4", subPath: "module-ladder/proposals/4" },
    ]);
    expect(pod.spec.volumes!.map((v) => v.name)).toEqual(["data", "tmp"]);
  });

  test("a token the store holds goes sealed, with the store key to open it", () => {
    const pod = buildProposerPod(template(), { ...OPTS, sealed: { name: "CLAUDE_CODE_OAUTH_TOKEN_2", sealed: "v1.a.b.c.d" } });
    expect(secretsOf(pod)).toEqual([STORE_KEY_ENV]);
    expect(pod.spec.containers[0]!.env!.find((e) => e.name === SEALED_SECRET_ENV)).toEqual({ name: SEALED_SECRET_ENV, value: "CLAUDE_CODE_OAUTH_TOKEN_2:v1.a.b.c.d" });
  });

  test("refused: a token the template does not carry, an ANTHROPIC_* variable, a template with no bundle", async () => {
    expect(() => buildProposerPod(template(), { ...OPTS, credentialEnv: "CLAUDE_CODE_OAUTH_TOKEN_9" })).toThrow("carries no CLAUDE_CODE_OAUTH_TOKEN_9");
    expect(() => buildProposerPod(template(), { ...OPTS, driver: "codex" })).toThrow("driver codex is not that");
    const anthropic = template();
    anthropic.spec.containers[0]!.env!.push(secretRef("ANTHROPIC_API_KEY"));
    expect(() => buildProposerPod(anthropic, OPTS)).toThrow("ANTHROPIC_API_KEY");
    const noWiki = template();
    noWiki.spec.containers[0]!.volumeMounts = noWiki.spec.containers[0]!.volumeMounts!.filter((m) => m.subPath !== "wiki");
    expect(() => buildProposerPod(noWiki, OPTS)).toThrow("reference bundle");
    const created: Pod[] = [];
    const client = { createPod: async (p: Pod) => (created.push(p), { ...p, metadata: { ...p.metadata, name: "wrathbench-proposer-x" } }) };
    expect(await startProposerPod(client, noWiki, OPTS)).toMatchObject({ refused: expect.stringContaining("reference bundle") });
    expect(created).toEqual([]);
    expect(await startProposerPod(client, template(), OPTS)).toEqual({ name: "wrathbench-proposer-x" });
  });

  test("staging: the output directory made before the pod, refused with no brief or with a verdict already there", () => {
    const data = tempDir("wrathbench-proposer-data-");
    expect(stageProposal(data, 2)).toMatchObject({ refused: expect.stringContaining("no brief") });
    const dirs = proposalDirs(data, 2);
    mkdirSync(dirs.brief, { recursive: true });
    writeFileSync(join(dirs.brief, "README.md"), "# brief\n");
    expect(stageProposal(data, 2)).toEqual(dirs);
    expect(existsSync(dirs.out)).toBe(true);
    writeFileSync(join(dirs.out, "result.json"), "{}");
    expect(stageProposal(data, 2)).toMatchObject({ refused: expect.stringContaining("already holds a verdict") });
    expect(() => proposalDirs(data, 0)).toThrow();
  });

  const helm = Bun.which("helm");
  test.skipIf(helm === null)(
    "rendered, the chart's template builds a proposer pod with the lane token its only Secret reference",
    () => {
      const chart = join(import.meta.dir, "chart", "wrathbench");
      const r = Bun.spawnSync([helm!, "template", "wrathbench", chart, "--namespace", "wrathbench", "--set", "image.registry=harbor.example/library", "--set", "image.tag=harness-0.5-934-ge0ca125f"], { stdout: "pipe", stderr: "pipe" });
      expect(r.exitCode).toBe(0);
      const cm = r.stdout.toString().split(/^---$/m).find((d) => d.includes("name: wrathbench-run-pod-template"))!;
      const podJson = cm.slice(cm.indexOf("pod.json: |") + "pod.json: |".length, cm.indexOf("launcher.json: |"));
      const tpl = JSON.parse(podJson.split("\n").map((l) => l.replace(/^ {4}/, "")).join("\n")) as Pod;
      const pod = buildProposerPod(tpl, { ...OPTS, credentialEnv: "CLAUDE_CODE_OAUTH_TOKEN" });
      expect(secretsOf(pod)).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]);
      expect(pod.spec.containers[0]!.volumeMounts!.some((m) => m.subPath === "runs")).toBe(false);
      expect(pod.spec.containers[0]!.volumeMounts!.find((m) => m.subPath === "wiki")?.readOnly).toBe(true);
    },
    30_000,
  );
});
