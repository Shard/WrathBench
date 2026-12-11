/**
 * Where the module research loop keeps its records, held against the chart:
 * the loop writes under `<data>/module-ladder` (`researchIO`'s data
 * directory, the runs directory's parent), so the fleet pod must mount that
 * path, writable, from the data volume; and a proposer pod's brief and
 * output are subPaths of the same directory of the same volume. A pass
 * refuses, whole, when the directory is not there, not writable, or not on
 * the runs directory's volume.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Pod } from "./k8s-client";
import { ladderDirProblem, researchIO } from "./module-research";
import { MODULE_LADDER_DIR } from "./module-research-plan";
import { buildProposerPod, MODULE_LADDER_SUBPATH } from "./proposer-pod";
import { USAGE_FILE } from "../runner/src/module-propose";
import { PROPOSAL_USAGE_FILE } from "./module-research-plan";
import { tempDirs } from "./temp-dirs";

const chart = join(import.meta.dir, "chart", "wrathbench");
const helm = Bun.which("helm");
const BASE = ["--namespace", "wrathbench", "--set", "image.registry=harbor.example/wrathbench", "--set", "image.tag=harness-0.5-1-gabcdef0"];
const tempDir = tempDirs();

type Mount = { name: string; mountPath: string; subPath?: string; readOnly?: boolean };
type Doc = { kind?: string; metadata?: { name?: string }; spec?: { template?: { spec?: { containers?: { name: string; volumeMounts?: Mount[] }[] } } }; data?: Record<string, string> } | null;

function render(): Doc[] {
  const r = Bun.spawnSync([helm!, "template", "wrathbench", chart, ...BASE], { stdout: "pipe", stderr: "pipe" });
  expect(r.exitCode, r.stderr.toString()).toBe(0);
  return r.stdout.toString().split(/^---$/m).map((d) => Bun.YAML.parse(d) as Doc);
}

describe("the loop's directory", () => {
  test("is one name for the loop, the proposer pod and the usage file", () => {
    expect(MODULE_LADDER_SUBPATH).toBe(MODULE_LADDER_DIR);
    expect(PROPOSAL_USAGE_FILE).toBe(USAGE_FILE);
  });

  test("the research code's data directory is the runs directory's parent", () => {
    const runsDir = "/wrathbench/data/runs";
    const io = researchIO({ config: {} as never, facts: [], runsDir, now: 0, ledger: () => undefined, cluster: null, readSuiteTable: async () => ({ error: "unused" }) });
    expect(io.dataDir).toBe(dirname(runsDir));
  });

  test.skipIf(helm === null)(
    "the fleet pod mounts it, writable, from the data volume beside the runs; a proposer pod's brief and output are subPaths of it",
    () => {
      const docs = render();
      const fleet = docs.find((d) => d?.kind === "Deployment" && d.metadata?.name === "wrathbench-fleet")!;
      const mounts = fleet.spec!.template!.spec!.containers!.find((c) => c.name === "fleet")!.volumeMounts!;
      const runs = mounts.find((m) => m.subPath === "runs")!;
      // Where the research code writes in the fleet pod: the runs mount's parent, then the loop's directory.
      const ladder = join(dirname(runs.mountPath), MODULE_LADDER_DIR);
      const mount = mounts.find((m) => m.mountPath === ladder);
      expect(mount).toBeDefined();
      expect(mount).toMatchObject({ name: runs.name, subPath: MODULE_LADDER_DIR });
      expect(mount!.readOnly ?? false).toBe(false);
      // The proposer pod: the same volume, subPaths under the same directory.
      const cm = docs.find((d) => d?.kind === "ConfigMap" && d.metadata?.name === "wrathbench-run-pod-template")!;
      const tpl = JSON.parse(cm.data!["pod.json"]!) as Pod;
      const pod = buildProposerPod(tpl, { n: 3, suite: "ml@1", author: "p", driver: "claude-code", credentialEnv: "CLAUDE_CODE_OAUTH_TOKEN", owner: undefined, graceMs: 90_000 });
      const ladderMounts = (pod.spec.containers[0]!.volumeMounts ?? []).filter((m) => m.subPath?.startsWith(`${MODULE_LADDER_DIR}/`) === true);
      expect(ladderMounts.map((m) => [m.name, m.subPath, m.mountPath])).toEqual([
        [runs.name, `${MODULE_LADDER_DIR}/briefs/3`, join(ladder, "briefs", "3")],
        [runs.name, `${MODULE_LADDER_DIR}/proposals/3`, join(ladder, "proposals", "3")],
      ]);
      expect(pod.spec["activeDeadlineSeconds"]).toBeGreaterThan(0);
    },
    30_000,
  );

  test("a pass is refused when the directory is not there or not writable", () => {
    const data = tempDir("wb-ladder-");
    const runs = join(data, "runs");
    mkdirSync(runs, { recursive: true });
    expect(ladderDirProblem(data, runs)).toContain("is not there");
    mkdirSync(join(data, MODULE_LADDER_DIR));
    expect(ladderDirProblem(data, runs)).toBeNull();
    if (process.getuid?.() !== 0) {
      chmodSync(join(data, MODULE_LADDER_DIR), 0o500);
      expect(ladderDirProblem(data, runs)).toContain("not writable");
      chmodSync(join(data, MODULE_LADDER_DIR), 0o700);
    }
  });
});
