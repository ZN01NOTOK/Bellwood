import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { UPDATE_RELEASE_REPO } from "../src/shared/limits.ts";
import { AGENT_VENDORS } from "../src/shared/vendors.ts";
import { REPO_ROOT } from "./stage-runtime-common.ts";
import { VERIFICATION_PLATFORMS, type VerificationMatrix } from "./verification-matrix-model.ts";
import {
  countWorkflowPlatformJobs,
  readRequiredOfflineJobs,
  readWorkflowShardJobs,
  verifyRecordedRunsOnline,
  type GitHubWorkflowRunMetadata,
} from "./verification-matrix-runs.ts";

const WORKFLOWS_DIR = join(REPO_ROOT, ".github", "workflows");
const GITHUB_FREE_MACOS_CONCURRENCY_LIMIT = 5;

interface MacosWorkflowShape {
  jobs: {
    macos: {
      name: string;
      "runs-on": string;
      strategy: { matrix: { shard: string[] } };
      steps: Array<{ uses?: string; run?: string; with?: Record<string, string> }>;
    };
  };
}

function makeMacosMatrix(commit: string): VerificationMatrix {
  return {
    schemaVersion: 1,
    releaseVersion: "0.4.0",
    commit,
    recordedAt: "2026-11-29",
    surfaces: [
      {
        id: "macos-ci",
        label: "macOS CI test suite",
        platform: "macos",
        cliKind: "fake",
        modelBackend: "fake",
        workflowOrCommand: ".github/workflows/macos.yml",
        scope: "Full pnpm test:ci on macos-15.",
      },
    ],
    recordedRuns: [
      {
        id: "gh-run:999001",
        source: "macos.yml",
        platform: "macos",
        kind: "fake_cli_offline",
        commit,
        urlOrRef: `https://github.com/${UPDATE_RELEASE_REPO}/actions/runs/999001`,
        completedAt: "2026-11-29",
      },
    ],
    cells: AGENT_VENDORS.flatMap((vendor) =>
      VERIFICATION_PLATFORMS.map((platform) => ({
        vendor,
        platform,
        tier: "unverified" as const,
        gapReason: "Fixture cell.",
        fallbackTests: [],
      })),
    ),
  };
}

function makeFourShardMacosMetadata(commit: string): GitHubWorkflowRunMetadata {
  return {
    id: 999001,
    head_sha: commit,
    path: ".github/workflows/macos.yml",
    status: "completed",
    conclusion: "success",
    jobs: ["1/4", "2/4", "3/4", "4/4"].map((shard, idx) => ({
      id: 1000 + idx,
      name: `macos (${shard})`,
      status: "completed",
      conclusion: "success",
      labels: ["macos-15"],
      steps: [{ name: `Run pnpm test:ci --shard=${shard}`, status: "completed", conclusion: "success" }],
    })),
  };
}

describe("macOS 4-shard workflow and YAML-derived verification acceptance tests (fail before implementation)", () => {
  const dirs: string[] = [];
  const copyWorkflowsTmp = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "bellwood-macos-shards-"));
    dirs.push(dir);
    cpSync(WORKFLOWS_DIR, dir, { recursive: true });
    return dir;
  };

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("S3a: .github/workflows/macos.yml declares 4 shards (1/4..4/4) with per-shard test command and unique failure artifacts", () => {
    const wf = parseYaml(readFileSync(join(WORKFLOWS_DIR, "macos.yml"), "utf8")) as MacosWorkflowShape;
    expect(wf.jobs.macos.strategy.matrix.shard).toEqual(["1/4", "2/4", "3/4", "4/4"]);
    expect(wf.jobs.macos.name).toBe("macos (${{ matrix.shard }})");
    expect(wf.jobs.macos["runs-on"]).toBe("macos-15");
    expect(wf.jobs.macos.steps.some((step) => step.run === "pnpm test:ci --shard=${{ matrix.shard }}")).toBe(true);
    expect(
      wf.jobs.macos.steps.some(
        (step) =>
          step.uses?.startsWith("actions/upload-artifact@") &&
          step.with?.name === "vitest-junit-macos-${{ strategy.job-index }}",
      ),
    ).toBe(true);
  });

  it("S3b: readWorkflowShardJobs and readRequiredOfflineJobs derive 4 shards from YAML and fail closed on non-contiguous shards", () => {
    expect(readWorkflowShardJobs(WORKFLOWS_DIR, "macos.yml")).toEqual([
      { name: "macos (1/4)", steps: ["Run pnpm test:ci --shard=1/4"] },
      { name: "macos (2/4)", steps: ["Run pnpm test:ci --shard=2/4"] },
      { name: "macos (3/4)", steps: ["Run pnpm test:ci --shard=3/4"] },
      { name: "macos (4/4)", steps: ["Run pnpm test:ci --shard=4/4"] },
    ]);

    const offline = readRequiredOfflineJobs(WORKFLOWS_DIR);
    expect(offline["macos.yml"]).toEqual(readWorkflowShardJobs(WORKFLOWS_DIR, "macos.yml"));
    expect(offline["check.yml"]).toEqual([
      ...readWorkflowShardJobs(WORKFLOWS_DIR, "check.yml", "check"),
      { name: "verify-smoke (ubuntu)", steps: ["Run pnpm verify"] },
    ]);

    const tmpWfDir = copyWorkflowsTmp();
    writeFileSync(
      join(tmpWfDir, "macos.yml"),
      readFileSync(join(WORKFLOWS_DIR, "macos.yml"), "utf8").replace(/shard:\s*\[[^\]]+\]/, "shard: [1/3, 3/3]"),
    );
    expect(() => readWorkflowShardJobs(tmpWfDir, "macos.yml")).toThrow(/shard/i);
  });

  it("S3c: countWorkflowPlatformJobs enforces the 5-job GitHub Free macOS cap across release.yml and rejects 16-shard or cyclic workflows", () => {
    expect(countWorkflowPlatformJobs(WORKFLOWS_DIR, "macos.yml", "macos")).toBe(4);
    expect(countWorkflowPlatformJobs(WORKFLOWS_DIR, "mac-desktop.yml", "macos")).toBe(1);
    expect(countWorkflowPlatformJobs(WORKFLOWS_DIR, "nightly.yml", "macos")).toBe(4);
    const releaseMacJobs = countWorkflowPlatformJobs(WORKFLOWS_DIR, "release.yml", "macos");
    expect(releaseMacJobs).toBe(5);
    expect(releaseMacJobs).toBeLessThanOrEqual(GITHUB_FREE_MACOS_CONCURRENCY_LIMIT);

    const tmpWfDir = copyWorkflowsTmp();
    const sixteen = Array.from({ length: 16 }, (_, i) => `${i + 1}/16`).join(", ");
    writeFileSync(
      join(tmpWfDir, "macos.yml"),
      readFileSync(join(WORKFLOWS_DIR, "macos.yml"), "utf8").replace(/shard:\s*\[[^\]]+\]/, `shard: [${sixteen}]`),
    );
    expect(countWorkflowPlatformJobs(tmpWfDir, "macos.yml", "macos")).toBe(16);
    expect(countWorkflowPlatformJobs(tmpWfDir, "release.yml", "macos")).toBe(17);
    expect(countWorkflowPlatformJobs(tmpWfDir, "release.yml", "macos")).toBeGreaterThan(GITHUB_FREE_MACOS_CONCURRENCY_LIMIT);

    writeFileSync(
      join(tmpWfDir, "cycle-a.yml"),
      "name: a\non: workflow_call\njobs:\n  b:\n    uses: ./.github/workflows/cycle-b.yml\n",
    );
    writeFileSync(
      join(tmpWfDir, "cycle-b.yml"),
      "name: b\non: workflow_call\njobs:\n  a:\n    uses: ./.github/workflows/cycle-a.yml\n",
    );
    expect(() => countWorkflowPlatformJobs(tmpWfDir, "cycle-a.yml", "macos")).toThrow(/cycle/i);
  });

  it("S3d: verifyRecordedRunsOnline accepts a passing 4-shard macos.yml run and rejects a missing or skipped shard", async () => {
    const commit = "a".repeat(40);
    const matrix = makeMacosMatrix(commit);
    const allPassing = makeFourShardMacosMetadata(commit);

    expect(
      await verifyRecordedRunsOnline(matrix, { fetcher: async () => allPassing, workflowsDir: WORKFLOWS_DIR }),
    ).toEqual([]);

    const missingShard3: GitHubWorkflowRunMetadata = {
      ...allPassing,
      jobs: allPassing.jobs.filter((job) => job.name !== "macos (3/4)"),
    };
    expect(
      await verifyRecordedRunsOnline(matrix, { fetcher: async () => missingShard3, workflowsDir: WORKFLOWS_DIR }),
    ).toEqual([
      expect.objectContaining({
        code: "unverified_run_evidence",
        message: expect.stringContaining('missing passing test job "macos (3/4)"'),
      }),
    ]);

    const skippedShard3: GitHubWorkflowRunMetadata = {
      ...allPassing,
      jobs: allPassing.jobs.map((job) =>
        job.name === "macos (3/4)"
          ? { ...job, steps: [{ name: "Run pnpm test:ci --shard=3/4", status: "completed", conclusion: "skipped" }] }
          : job,
      ),
    };
    expect(
      await verifyRecordedRunsOnline(matrix, { fetcher: async () => skippedShard3, workflowsDir: WORKFLOWS_DIR }),
    ).toEqual([
      expect.objectContaining({
        code: "unverified_run_evidence",
        message: expect.stringContaining("conclusion=skipped"),
      }),
    ]);
  });
});

describe("Unchanged-rule regression tests for macOS workflow wiring (must pass before and after implementation)", () => {
  it("R3: nightly.yml and release.yml reuse macos.yml and release.yml watches macos.yml on pull requests", () => {
    const nightly = parseYaml(readFileSync(join(WORKFLOWS_DIR, "nightly.yml"), "utf8")) as {
      jobs: { macos?: { uses?: string } };
    };
    const release = parseYaml(readFileSync(join(WORKFLOWS_DIR, "release.yml"), "utf8")) as {
      on: { pull_request?: { paths?: string[] } };
      jobs: { macos?: { uses?: string }; "mac-build"?: { uses?: string } };
    };
    expect(nightly.jobs.macos?.uses).toBe("./.github/workflows/macos.yml");
    expect(release.jobs.macos?.uses).toBe("./.github/workflows/macos.yml");
    expect(release.jobs["mac-build"]?.uses).toBe("./.github/workflows/mac-desktop.yml");
    expect(release.on.pull_request?.paths).toContain(".github/workflows/macos.yml");
  });
});
