import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  LOCAL_GATE_MAX_FILES_PER_PR,
  LOCAL_GATE_TARGET_MAX_MS,
  TEST_RELATED_LOCAL_MAX_WORKERS,
} from "../src/shared/limits.ts";
import {
  BENCHMARK_HISTORICAL_PRS,
  ENV_TEST_MAX_WORKERS,
  evaluateGateBudget,
  formatFastExplainLines,
  loadVitestProjectSpecs,
  parseTestRelatedArgs,
  resolveLocalConcurrency,
  SCOPED_SOURCE_GUARDS,
  selectFastLocalTests,
  toRepoPosixPath,
  type VitestProjectSpec,
} from "./local-gate-select.ts";
import { REPO_ROOT } from "./stage-runtime-common.ts";
import { ALWAYS_RUN_TESTS, canonicalizeVitestInvocation, sandboxSkipReport } from "./test-related.ts";

const SYNTHETIC_PROJECTS: readonly VitestProjectSpec[] = [
  {
    name: "node",
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts", "test/**/*.test.ts"],
    exclude: ["src/web/**", "src/relay/cloudflare/**"],
    setupFiles: ["test/clean-env.ts", "test/spawn-guard.ts"],
  },
  {
    name: "cloudflare",
    include: ["src/relay/cloudflare/**/*.test.ts"],
    setupFiles: ["test/clean-env.ts"],
  },
  {
    name: "web",
    include: ["src/web/**/*.test.{ts,tsx}"],
    setupFiles: ["src/web/test-setup.ts"],
  },
];

function listTrackedTestFiles(): string[] {
  return execFileSync("git", ["ls-files", "-z", "--", "*.test.ts", "*.test.tsx"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => file.length > 0 && existsSync(join(REPO_ROOT, file)))
    .sort();
}

function diffFilesForCommit(sha: string): string[] {
  const fixture = JSON.parse(readFileSync(join(REPO_ROOT, "scripts/local-gate-historical-paths.json"), "utf8")) as Record<string, string[]>;
  const paths = fixture[sha];
  if (!paths) throw new Error(`Missing historical paths for ${sha}`);
  const parent = spawnSync("git", ["cat-file", "-e", `${sha}^`], { cwd: REPO_ROOT });
  if (parent.error) throw parent.error;
  if (parent.status !== 0 && execFileSync("git", ["rev-parse", "--is-shallow-repository"], { cwd: REPO_ROOT, encoding: "utf8" }).trim() === "true") {
    return paths;
  }
  const changed = execFileSync("git", ["diff", "--name-only", "-z", `${sha}^`, sha], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);
  expect(changed, sha).toEqual(paths);
  return changed;
}

function medianOf(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function validateFastGatePolicyDocs(input: {
  agentsMd: string;
  reviewAndMergeMd: string;
  contributingMd: string;
}): string[] {
  const problems: string[] = [];
  const { agentsMd, reviewAndMergeMd, contributingMd } = input;

  if (/related-graph\.ts|oxc-parser.*static impact graph|symbol-level static impact graph/iu.test(reviewAndMergeMd)) {
    problems.push("docs/review-and-merge.md still references the deleted transitive related-graph.ts AST selector.");
  }
  if (/local load-induced failure[\s\S]{0,120}passing full rerun/iu.test(agentsMd)) {
    problems.push("AGENTS.md still mandates a forced local full rerun after a local load-induced failure.");
  }
  if (/Flaky tests and local load failures|full `pnpm test:related` rerun/iu.test(reviewAndMergeMd)) {
    problems.push("docs/review-and-merge.md still mandates a forced full local pnpm test:related rerun on local load failures.");
  }
  if (!/Never use `gh run rerun` to hide (?:a )?flaky tests?/u.test(reviewAndMergeMd)) {
    problems.push("docs/review-and-merge.md must keep forbidding `gh run rerun` to hide flaky tests.");
  }
  if (!/check \(ubuntu 1\/4\)|4-shard|four-shard|4 parallel/iu.test(agentsMd) || !/check \(ubuntu 1\/4\)/u.test(reviewAndMergeMd)) {
    problems.push("AGENTS.md and docs/review-and-merge.md must document the cloud 4-shard full-suite fallback.");
  }
  if (/every test affected by your branch, not only the tests next to the files you changed|unless `pnpm test:related` decides to/iu.test(contributingMd)) {
    problems.push("CONTRIBUTING.md still describes pnpm test:related as a local transitive or full-suite selector.");
  }
  return problems;
}

describe("fast local gate acceptance scenarios (new and changed behavior)", () => {
  it("S1: keeps all 12 real historical PR samples bounded under LOCAL_GATE_MAX_FILES_PER_PR with median <= 45 and zero full-suite expansion", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = listTrackedTestFiles();
    const existingTestSet = new Set(allTestFiles);
    const selectedCounts: number[] = [];

    expect(BENCHMARK_HISTORICAL_PRS).toHaveLength(12);
    expect(BENCHMARK_HISTORICAL_PRS).toContain("5cb98a8c");
    expect(BENCHMARK_HISTORICAL_PRS).toContain("33fb616e");

    for (const sha of BENCHMARK_HISTORICAL_PRS) {
      const changedFiles = diffFilesForCommit(sha);
      const plan = selectFastLocalTests({
        changedFiles,
        allTestFiles,
        projects,
        alwaysRunTests: ALWAYS_RUN_TESTS,
      });

      selectedCounts.push(plan.testFiles.length);
      expect(plan.totalTestFiles, sha).toBeGreaterThanOrEqual(600);
      expect(plan.testFiles.length, `${sha} selected ${plan.testFiles.length} files`).toBeLessThanOrEqual(LOCAL_GATE_MAX_FILES_PER_PR);
      if (sha === "5cb98a8c") {
        expect(plan.testFiles.length).toBeLessThanOrEqual(45);
      }
      if (sha === "33fb616e") {
        expect(plan.cloudFallbackNotes.length).toBeGreaterThan(0);
      }
      for (const file of changedFiles) {
        if (existingTestSet.has(file)) {
          expect(plan.testFiles, `${sha} missing directly changed test ${file}`).toContain(file);
        }
      }
      for (const guard of ALWAYS_RUN_TESTS) {
        expect(plan.testFiles, `${sha} missing guard ${guard}`).toContain(guard);
      }
    }

    expect(medianOf(selectedCounts)).toBeLessThanOrEqual(45);
  });

  it("S2: selects direct changed tests, co-located tests, dynamic vendor tests, scoped guards, and ALWAYS_RUN_TESTS without shared-hub fan-out", () => {
    const migrationTests = ["src/daemon/store/migrate.test.ts", "test/migration.test.ts"];
    const allTestFiles = [
      "src/shared/limits.test.ts",
      "src/daemon/unrelated-consumer.test.ts",
      "src/daemon/feishu/cards.test.ts",
      "src/daemon/platform/win32.test.ts",
      ...migrationTests,
      "scripts/staged-lockfile.test.ts",
      "src/vendors/acme/acme.test.ts",
      "src/vendors/acme/driver.test.ts",
      "src/web/components/NewPmDialog.test.tsx",
      "src/web/card-corners.test.tsx",
      "src/web/info-style.test.tsx",
      "src/web/lib/palette.test.ts",
      "src/web/ui/icons.test.ts",
      "src/web/ui-scale.test.tsx",
      "src/web/ui/ui-standard.test.tsx",
      "src/guard.test.ts",
    ];

    const plan = selectFastLocalTests({
      changedFiles: [
        "src/shared/limits.ts",
        "src/daemon/feishu/cards.test.ts",
        "src/vendors/acme/spec.ts",
        "src/web/components/NewPmDialog.tsx",
        "migrations/0062_health_vendor.sql",
        "pnpm-lock.yaml",
      ],
      allTestFiles,
      projects: SYNTHETIC_PROJECTS,
      alwaysRunTests: ["src/guard.test.ts"],
      scopedGuards: SCOPED_SOURCE_GUARDS,
    });

    expect(plan.testFiles).toContain("src/shared/limits.test.ts");
    expect(plan.testFiles).toContain("src/daemon/feishu/cards.test.ts");
    expect(plan.testFiles).toContain("src/vendors/acme/acme.test.ts");
    expect(plan.testFiles).toContain("src/web/components/NewPmDialog.test.tsx");
    expect(plan.testFiles).toContain("src/daemon/platform/win32.test.ts");
    expect(plan.testFiles).toContain("src/web/card-corners.test.tsx");
    expect(plan.testFiles).toContain("src/web/ui/ui-standard.test.tsx");
    expect(plan.testFiles).toEqual(expect.arrayContaining(migrationTests));
    expect(plan.testFiles).toContain("scripts/staged-lockfile.test.ts");
    expect(plan.testFiles).toContain("src/guard.test.ts");
    expect(plan.testFiles).not.toContain("src/daemon/unrelated-consumer.test.ts");
    expect(plan.testFiles).not.toContain("src/vendors/acme/driver.test.ts");

    const selected = (file: string) => selectFastLocalTests({
      changedFiles: [file], allTestFiles: migrationTests, projects: SYNTHETIC_PROJECTS, alwaysRunTests: ALWAYS_RUN_TESTS,
    }).testFiles;
    expect(selected("migrations/0062_health_vendor.sql")).toEqual(migrationTests);
    expect(selected("migrations/manifest.sha256")).toEqual(migrationTests);
    expect(selected("src/shared/limits.ts")).toEqual([]);
  });

  it("S3: never expands config, manifest, or setupFiles edits into a local full-suite sweep and emits cloudFallbackNotes", () => {
    const allTestFiles = [
      "src/a.test.ts",
      "src/b.test.ts",
      "src/web/c.test.tsx",
      "src/guard.test.ts",
    ];
    for (const trigger of [
      "vitest.config.ts",
      "vite.config.ts",
      "tsconfig.json",
      "package.json",
      "pnpm-lock.yaml",
      "test/clean-env.ts",
      "test/spawn-guard.ts",
      "src/web/test-setup.ts",
    ]) {
      const plan = selectFastLocalTests({
        changedFiles: [trigger],
        allTestFiles,
        projects: SYNTHETIC_PROJECTS,
        alwaysRunTests: ["src/guard.test.ts"],
      });
      expect(plan.testFiles, trigger).toEqual(["src/guard.test.ts"]);
      expect(plan.cloudFallbackNotes.length, trigger).toBeGreaterThan(0);
      expect(plan.cloudFallbackNotes.join(" "), trigger).toMatch(/cloud|CI|shard/iu);
    }
  });

  it("S4: handles deleted paths, Windows separators, duplicates, invalid env workers, and missing --base ref safely", () => {
    expect(toRepoPosixPath(".\\src\\shared\\limits.ts")).toBe("src/shared/limits.ts");

    const plan = selectFastLocalTests({
      changedFiles: [
        "src\\deleted.test.ts",
        "./src/missing-source.ts",
        "src\\existing.test.ts",
        "src/existing.test.ts",
      ],
      allTestFiles: ["src/existing.test.ts", "src/guard.test.ts"],
      projects: SYNTHETIC_PROJECTS,
      alwaysRunTests: ["src/guard.test.ts"],
    });
    expect(plan.testFiles).toEqual(["src/existing.test.ts", "src/guard.test.ts"]);

    for (const bad of ["0", "abc", "-2", "1.5"]) {
      expect(
        () =>
          resolveLocalConcurrency({
            vitestArgs: [],
            env: { [ENV_TEST_MAX_WORKERS]: bad },
            cpuCount: 10,
            testFileCount: 20,
            maxWorkersCap: TEST_RELATED_LOCAL_MAX_WORKERS,
          }),
        bad,
      ).toThrow(RangeError);
    }

    expect(() => parseTestRelatedArgs(["--base"])).toThrow();
    expect(() => parseTestRelatedArgs(["--base="])).toThrow();
  });

  it("S5: bounds local concurrency with CLI > env > CI > local-default precedence and formats --explain lines", () => {
    expect(
      resolveLocalConcurrency({
        vitestArgs: [],
        env: {},
        cpuCount: 10,
        testFileCount: 20,
        maxWorkersCap: TEST_RELATED_LOCAL_MAX_WORKERS,
      }),
    ).toEqual({ maxWorkers: 4, source: "local-default", extraArgs: ["--maxWorkers", "4"] });

    expect(
      resolveLocalConcurrency({
        vitestArgs: [],
        env: {},
        cpuCount: 4,
        testFileCount: 20,
        maxWorkersCap: TEST_RELATED_LOCAL_MAX_WORKERS,
      }),
    ).toEqual({ maxWorkers: 2, source: "local-default", extraArgs: ["--maxWorkers", "2"] });

    expect(
      resolveLocalConcurrency({
        vitestArgs: [],
        env: {},
        cpuCount: 10,
        testFileCount: 2,
        maxWorkersCap: TEST_RELATED_LOCAL_MAX_WORKERS,
      }),
    ).toEqual({ maxWorkers: 2, source: "local-default", extraArgs: ["--maxWorkers", "2"] });

    expect(
      resolveLocalConcurrency({
        vitestArgs: ["--maxWorkers=6"],
        env: { [ENV_TEST_MAX_WORKERS]: "2" },
        cpuCount: 10,
        testFileCount: 20,
        maxWorkersCap: TEST_RELATED_LOCAL_MAX_WORKERS,
      }),
    ).toEqual({ maxWorkers: undefined, source: "cli", extraArgs: [] });

    expect(
      resolveLocalConcurrency({
        vitestArgs: [],
        env: { [ENV_TEST_MAX_WORKERS]: "3" },
        cpuCount: 10,
        testFileCount: 20,
        maxWorkersCap: TEST_RELATED_LOCAL_MAX_WORKERS,
      }),
    ).toEqual({ maxWorkers: 3, source: "env", extraArgs: ["--maxWorkers", "3"] });

    expect(
      resolveLocalConcurrency({
        vitestArgs: [],
        env: { CI: "true" },
        cpuCount: 4,
        testFileCount: 20,
        maxWorkersCap: TEST_RELATED_LOCAL_MAX_WORKERS,
      }),
    ).toEqual({ maxWorkers: undefined, source: "ci", extraArgs: [] });

    expect(parseTestRelatedArgs(["--base", "main", "--dry-run", "--explain", "--reporter=dot"])).toEqual({
      base: "main",
      dryRun: true,
      explain: true,
      vitestArgs: ["--reporter=dot"],
    });

    const lines = formatFastExplainLines({
      testFiles: ["src/a.test.ts", "src/guard.test.ts"],
      totalTestFiles: 2,
      reasons: new Map([
        ["src/a.test.ts", [{ kind: "colocated-test", triggerFile: "src/a.ts" }]],
        ["src/guard.test.ts", [{ kind: "always-run-guard" }]],
      ]),
      cloudFallbackNotes: [],
    });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("src/a.test.ts");
    expect(lines[0]).toContain("src/a.ts");
    expect(lines[1]).toContain("src/guard.test.ts");
  });

  it("S6: evaluates real vitest.config.ts platform exclusions so win32 omits Windows-excluded eval specs", async () => {
    const winProjects = await loadVitestProjectSpecs(REPO_ROOT, "win32");
    const darwinProjects = await loadVitestProjectSpecs(REPO_ROOT, "darwin");
    const allTestFiles = [
      "test/eval/isolation.test.ts",
      "test/eval/cli.test.ts",
      "test/eval/selftest.test.ts",
      "test/eval/selftest-memory.test.ts",
      "test/eval/fakes.test.ts",
      "test/eval/checks.test.ts",
      "src/guard.test.ts",
    ];
    const changed = [
      "test\\eval\\isolation.test.ts",
      "test\\eval\\cli.test.ts",
      "test\\eval\\checks.test.ts",
      "test\\eval\\selftest-suite.ts",
    ];

    const winPlan = selectFastLocalTests({
      changedFiles: changed,
      allTestFiles,
      projects: winProjects,
      alwaysRunTests: ["src/guard.test.ts"],
      platform: "win32",
    });
    expect(winPlan.testFiles).toEqual(["src/guard.test.ts", "test/eval/checks.test.ts"]);

    const darwinPlan = selectFastLocalTests({
      changedFiles: changed,
      allTestFiles,
      projects: darwinProjects,
      alwaysRunTests: ["src/guard.test.ts"],
      platform: "darwin",
    });
    expect(darwinPlan.testFiles).toEqual([
      "src/guard.test.ts",
      "test/eval/checks.test.ts",
      "test/eval/cli.test.ts",
      "test/eval/isolation.test.ts",
      "test/eval/selftest-memory.test.ts",
      "test/eval/selftest.test.ts",
    ]);
  });

  it("S7: evaluates 12-PR gate budgets and rejects missing historical PR samples or over-budget durations/counts", () => {
    const passingSamples = BENCHMARK_HISTORICAL_PRS.map((sha, index) => ({
      sha,
      selectedFiles: 27 + (index % 15),
      wallMs: 50_000 + index * 3_500,
    }));
    const okVerdict = evaluateGateBudget(passingSamples);
    expect(okVerdict.ok).toBe(true);
    expect(okVerdict.violations).toEqual([]);
    expect(okVerdict.maxFiles).toBeLessThanOrEqual(LOCAL_GATE_MAX_FILES_PER_PR);
    expect(okVerdict.maxWallMs).toBeLessThanOrEqual(LOCAL_GATE_TARGET_MAX_MS);

    // Negative control: single synthetic PR sample missing the 12 historical PRs must fail.
    const toyVerdict = evaluateGateBudget([{ sha: "single-constant-edit", selectedFiles: 35, wallMs: 45_000 }]);
    expect(toyVerdict.ok).toBe(false);
    expect(toyVerdict.violations.join("\n")).toContain("5cb98a8c");

    // Negative control: exceeding 120s wall clock or 60 files on a real PR must fail.
    const slowSamples = passingSamples.map((s) =>
      s.sha === "5cb98a8c" ? { ...s, selectedFiles: LOCAL_GATE_MAX_FILES_PER_PR + 1, wallMs: LOCAL_GATE_TARGET_MAX_MS + 1_000 } : s,
    );
    const failVerdict = evaluateGateBudget(slowSamples);
    expect(failVerdict.ok).toBe(false);
    expect(failVerdict.violations.join("\n")).toContain("5cb98a8c");
  });

  it("S8: deletes superseded related-graph files, tests, and design doc and wires scripts/test-related.ts to local-gate-select.ts", () => {
    for (const removed of [
      "scripts/related-graph.ts",
      "scripts/related-graph-ast.ts",
      "scripts/related-graph-paths.ts",
      "scripts/related-graph.test.ts",
      "scripts/related-graph-followups.test.ts",
      "scripts/related-graph-query-suffix.test.ts",
      "docs/test-related-fanout-design.md",
    ]) {
      expect(existsSync(resolve(REPO_ROOT, removed)), `${removed} should be deleted`).toBe(false);
    }

    const runnerSource = readFileSync(resolve(REPO_ROOT, "scripts/test-related.ts"), "utf8");
    expect(runnerSource).toContain("./local-gate-select.ts");
    expect(runnerSource).not.toContain("./related-graph.ts");
  });

  it("S9: updates AGENTS.md, docs/review-and-merge.md, and CONTRIBUTING.md to drop forced local load reruns and transitive graph rules", () => {
    const problems = validateFastGatePolicyDocs({
      agentsMd: readFileSync(resolve(REPO_ROOT, "AGENTS.md"), "utf8"),
      reviewAndMergeMd: readFileSync(resolve(REPO_ROOT, "docs/review-and-merge.md"), "utf8"),
      contributingMd: readFileSync(resolve(REPO_ROOT, "CONTRIBUTING.md"), "utf8"),
    });
    expect(problems).toEqual([]);

    // Negative control: validator must catch the old forced local full-rerun wording and missing gh run rerun ban.
    const regressed = validateFastGatePolicyDocs({
      agentsMd:
        "Never dismiss a local load-induced failure without recording both an isolated rerun result and a passing full rerun or cloud CI result. Cloud 4-shard check (ubuntu 1/4).",
      reviewAndMergeMd:
        "Flaky tests and local load failures. Confirm a full `pnpm test:related` rerun. `check (ubuntu 1/4)`.",
      contributingMd: "pnpm test:related # every test affected by your branch, not only the tests next to the files you changed",
    });
    expect(regressed.length).toBeGreaterThanOrEqual(4);
  });
});

describe("fast local gate unchanged-rule regressions (expected to pass before and after implementation)", () => {
  it("R1: check.yml runs 4-shard full pnpm test:ci unconditionally on every PR and macos.yml runs 4 shards", () => {
    const checkWf = parse(readFileSync(resolve(REPO_ROOT, ".github/workflows/check.yml"), "utf8")) as {
      on: { pull_request?: { branches?: string[]; paths?: string[]; "paths-ignore"?: string[] } };
      jobs: Record<string, { strategy?: { matrix?: { shard?: string[] } }; steps?: Array<{ run?: string }> }>;
    };
    expect(checkWf.on.pull_request?.branches).toEqual(["main"]);
    expect(checkWf.on.pull_request?.paths).toBeUndefined();
    expect(checkWf.on.pull_request?.["paths-ignore"]).toBeUndefined();
    expect(checkWf.jobs.check?.strategy?.matrix?.shard).toEqual(["1/4", "2/4", "3/4", "4/4"]);
    const checkRuns = (checkWf.jobs.check?.steps ?? []).map((s) => s.run ?? "").join("\n");
    expect(checkRuns).toContain("pnpm lint");
    expect(checkRuns).toContain("pnpm typecheck");
    expect(checkRuns).toContain("pnpm test:ci --shard=${{ matrix.shard }}");
    expect(checkRuns).toContain("pnpm build");
    expect(checkWf.jobs["verify-smoke"]).toBeDefined();

    const macosWf = parse(readFileSync(resolve(REPO_ROOT, ".github/workflows/macos.yml"), "utf8")) as {
      jobs: Record<string, { strategy?: { matrix?: { shard?: string[] } }; steps?: Array<{ run?: string }> }>;
    };
    expect(macosWf.jobs.macos?.strategy?.matrix?.shard).toEqual(["1/4", "2/4", "3/4", "4/4"]);
    const macRuns = (macosWf.jobs.macos?.steps ?? []).map((s) => s.run ?? "").join("\n");
    expect(macRuns).toContain("pnpm test:ci --shard=${{ matrix.shard }}");
  });

  it("R2: ALWAYS_RUN_TESTS exist, sandboxSkipReport and canonicalizeVitestInvocation work, and vitest/vite configs stay decoupled from limits.ts", () => {
    expect(ALWAYS_RUN_TESTS.length).toBeGreaterThanOrEqual(18);
    for (const file of ALWAYS_RUN_TESTS) {
      expect(existsSync(resolve(REPO_ROOT, file)), file).toBe(true);
    }

    const report = sandboxSkipReport("test/e2e/m3.test.ts\ntest/e2e/m3.test.ts\n");
    expect(report).toContain("1 test file(s)");
    expect(report).toContain("CI still runs");
    expect(report).not.toContain("wait-checks.ts");

    const canon = canonicalizeVitestInvocation(["run", "--passWithNoTests", "src/a.test.ts"], REPO_ROOT);
    expect(canon.args).toEqual(["run", "--passWithNoTests", "src/a.test.ts"]);

    const limitsImport = /^\s*(?:import|export)\b.*shared\/limits/mu;
    expect(readFileSync(resolve(REPO_ROOT, "vitest.config.ts"), "utf8")).not.toMatch(limitsImport);
    expect(readFileSync(resolve(REPO_ROOT, "vite.config.ts"), "utf8")).not.toMatch(limitsImport);
  });
});
