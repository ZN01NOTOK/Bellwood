import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { LOCAL_GATE_MAX_FILES_PER_PR, LOCAL_GATE_TARGET_MAX_MS } from "../src/shared/limits.ts";
import {
  BENCHMARK_HISTORICAL_PRS,
  evaluateGateBudget,
  formatFastExplainLines,
  loadVitestProjectSpecs,
  matchStemTestFiles,
  normalizeTestStem,
  SCOPED_SOURCE_GUARDS,
  selectFastLocalTests,
  type VitestProjectSpec,
} from "./local-gate-select.ts";
import { REPO_ROOT } from "./stage-runtime-common.ts";
import { ALWAYS_RUN_TESTS } from "./test-related.ts";

const MIDDLE_DOT = String.fromCharCode(0x00b7);

const SYNTHETIC_PROJECTS: readonly VitestProjectSpec[] = [
  {
    name: "node",
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts", "test/**/*.test.ts"],
    exclude: ["src/web/**", "src/relay/cloudflare/**"],
    setupFiles: ["test/clean-env.ts", "test/spawn-guard.ts"],
  },
  {
    name: "web",
    include: ["src/web/**/*.test.{ts,tsx}"],
    setupFiles: ["src/web/test-setup.ts"],
  },
];

const REAL_WEB_UPPER_PAIRS: readonly (readonly [string, readonly string[]])[] = [
  ["src/web/components/AgentStatus.tsx", ["src/web/agent-status.test.tsx"]],
  ["src/web/components/BrowserSessions.tsx", ["src/web/browser-sessions.test.ts", "src/web/browser-sessions.test.tsx"]],
  ["src/web/components/CapabilitiesSettings.tsx", ["src/web/capabilities-settings.test.tsx"]],
  ["src/web/components/Deliverables.tsx", ["src/web/deliverables.test.tsx"]],
  ["src/web/components/FilePreview.tsx", ["src/web/file-preview.test.tsx"]],
  ["src/web/components/ForwardReply.tsx", ["src/web/forward-reply.test.ts"]],
  ["src/web/components/GraphDeliveryRow.tsx", ["src/web/graph-delivery-row.test.tsx"]],
  ["src/web/components/Markdown.tsx", ["src/web/markdown.test.tsx"]],
  ["src/web/components/ProjectList.tsx", ["src/web/project-list.test.ts"]],
  ["src/web/components/RouterTopBar.tsx", ["src/web/router-topbar.test.tsx"]],
  ["src/web/components/RouterWorkbench.tsx", ["src/web/router-workbench.test.tsx"]],
  ["src/web/components/TurnProgress.tsx", ["src/web/turn-progress.test.ts"]],
  ["src/web/components/UpdateSettings.tsx", ["src/web/update-settings.test.tsx"]],
  ["src/web/components/WorkPanel.tsx", ["src/web/work-panel.test.tsx"]],
  ["src/web/mobile/MobileShell.tsx", ["src/web/mobile-shell.test.tsx"]],
];

const CURATED_MESSAGE_TURN_GUARDS = [
  "src/web/message-flow.test.tsx",
  "src/web/m2.test.tsx",
  "src/web/schedules.test.tsx",
  "src/web/messages-layout.test.tsx",
  "src/web/message-list-virtual.test.tsx",
  "src/web/turn-duration.test.tsx",
] as const;

function listTrackedTestFiles(): string[] {
  return execFileSync("git", ["ls-files", "-z", "--", "*.test.ts", "*.test.tsx"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => file.length > 0 && existsSync(join(REPO_ROOT, file)))
    .sort();
}

function validateReviewAndMergeSelectionDoc(reviewAndMergeMd: string): string[] {
  const problems: string[] = [];
  if (!/normalized-stem|upper-directory|top-level `src\/web\/`/iu.test(reviewAndMergeMd)) {
    problems.push("docs/review-and-merge.md must document normalized-stem and upper-directory src/web/ test matching.");
  }
  if (/selects changed tests and same-stem tests next to changed modules\./u.test(reviewAndMergeMd)) {
    problems.push("docs/review-and-merge.md still retains the stale same-directory-only selection sentence.");
  }
  return problems;
}

describe("web component local-gate mapping acceptance scenarios (expected to fail before implementation)", () => {
  it("W1: editing src/web/components/Messages.tsx selects m2, schedules, message-flow, and fast message layout/duration suites without unrelated fan-out", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = listTrackedTestFiles();

    const plan = selectFastLocalTests({
      changedFiles: ["src/web/components/Messages.tsx"],
      allTestFiles,
      projects,
      alwaysRunTests: ALWAYS_RUN_TESTS,
    });

    for (const expected of CURATED_MESSAGE_TURN_GUARDS) {
      expect(plan.testFiles, `missing ${expected}`).toContain(expected);
      expect(plan.reasons.get(expected)?.some((r) => r.kind === "scoped-guard")).toBe(true);
    }
    expect(plan.testFiles.length).toBeLessThanOrEqual(LOCAL_GATE_MAX_FILES_PER_PR);
    expect(plan.testFiles).not.toContain("src/web/router-workbench.test.tsx");
    expect(plan.testFiles).not.toContain("src/web/devices.test.tsx");
  });

  it("W2: editing src/web/components/TurnProgress.tsx selects co-located, upper-directory normalized-stem, synthetic upper PascalCase, and message-flow tests", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = listTrackedTestFiles();

    const realPlan = selectFastLocalTests({
      changedFiles: ["src/web/components/TurnProgress.tsx"],
      allTestFiles,
      projects,
      alwaysRunTests: ALWAYS_RUN_TESTS,
    });

    expect(realPlan.testFiles).toContain("src/web/components/TurnProgress.test.tsx");
    expect(realPlan.testFiles).toContain("src/web/turn-progress.test.ts");
    expect(realPlan.testFiles).toContain("src/web/message-flow.test.tsx");
    expect(realPlan.testFiles).toContain("src/web/turn-duration.test.tsx");
    expect(realPlan.reasons.get("src/web/components/TurnProgress.test.tsx")?.some((r) => r.kind === "colocated-test")).toBe(true);
    expect(realPlan.reasons.get("src/web/turn-progress.test.ts")?.some((r) => r.kind === "web-upper-test")).toBe(true);
    expect(realPlan.reasons.get("src/web/message-flow.test.tsx")?.some((r) => r.kind === "scoped-guard")).toBe(true);

    const syntheticPlan = selectFastLocalTests({
      changedFiles: ["src/web/components/TurnProgress.tsx"],
      allTestFiles: [...allTestFiles, "src/web/TurnProgress.test.tsx"],
      projects,
      alwaysRunTests: ALWAYS_RUN_TESTS,
    });
    expect(syntheticPlan.testFiles).toContain("src/web/TurnProgress.test.tsx");
    expect(syntheticPlan.reasons.get("src/web/TurnProgress.test.tsx")?.some((r) => r.kind === "web-upper-test")).toBe(true);
  });

  it("W3: normalizes stems and maps all 15 real src/web subdirectory components, case-mismatched co-located tests, and future components", async () => {
    expect(normalizeTestStem("TurnProgress")).toBe("turnprogress");
    expect(normalizeTestStem("turn-progress")).toBe("turnprogress");
    expect(normalizeTestStem("RouterTopBar")).toBe("routertopbar");
    expect(normalizeTestStem("router-topbar")).toBe("routertopbar");
    expect(normalizeTestStem("mobile_settings")).toBe("mobilesettings");

    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = listTrackedTestFiles();

    for (const [componentFile, expectedUpperTests] of REAL_WEB_UPPER_PAIRS) {
      const matches = matchStemTestFiles(componentFile, allTestFiles);
      for (const expectedTest of expectedUpperTests) {
        expect(matches, `${componentFile} -> ${expectedTest}`).toContainEqual({
          testFile: expectedTest,
          kind: "web-upper-test",
        });
      }
      const plan = selectFastLocalTests({
        changedFiles: [componentFile],
        allTestFiles,
        projects,
        alwaysRunTests: ALWAYS_RUN_TESTS,
      });
      for (const expectedTest of expectedUpperTests) {
        expect(plan.testFiles, `${componentFile} plan missing ${expectedTest}`).toContain(expectedTest);
      }
    }

    expect(matchStemTestFiles("src/web/components/Avatar.tsx", allTestFiles)).toContainEqual({
      testFile: "src/web/components/avatar.test.tsx",
      kind: "colocated-test",
    });
    expect(matchStemTestFiles("src/web/mobile/settings/MobileSettings.tsx", allTestFiles)).toContainEqual({
      testFile: "src/web/mobile/settings/mobile-settings.test.tsx",
      kind: "colocated-test",
    });

    const futurePlan = selectFastLocalTests({
      changedFiles: ["src/web/components/FutureWidget.tsx"],
      allTestFiles: [
        "src/web/future-widget.test.tsx",
        "src/web/FutureWidget.test.tsx",
        "src/guard.test.ts",
      ],
      projects: SYNTHETIC_PROJECTS,
      alwaysRunTests: ["src/guard.test.ts"],
    });
    expect(futurePlan.testFiles).toEqual([
      "src/guard.test.ts",
      "src/web/FutureWidget.test.tsx",
      "src/web/future-widget.test.tsx",
    ]);
    const explainLines = formatFastExplainLines(futurePlan);
    expect(explainLines.some((line) => line.includes("web-upper-test (src/web/components/FutureWidget.tsx)"))).toBe(true);
  });

  it("W4: never matches parent-directory tests outside src/web/, normalizes Windows separators, and ignores test or asset inputs", async () => {
    const allTestFiles = listTrackedTestFiles();

    expect(matchStemTestFiles("src/daemon/project-catalog/prompt.ts", allTestFiles)).toEqual([
      { testFile: "src/daemon/project-catalog/prompt.test.ts", kind: "colocated-test" },
    ]);
    expect(matchStemTestFiles("src/daemon/router/prompt.ts", allTestFiles)).toEqual([
      { testFile: "src/daemon/router/prompt.test.ts", kind: "colocated-test" },
    ]);
    expect(matchStemTestFiles("src/daemon/ui-server/entry.ts", allTestFiles)).toEqual([]);
    expect(matchStemTestFiles("src/daemon/watches/launch.ts", allTestFiles)).toEqual([
      { testFile: "src/daemon/watches/launch.test.ts", kind: "colocated-test" },
    ]);

    expect(matchStemTestFiles("src\\web\\components\\RouterTopBar.tsx", allTestFiles)).toContainEqual({
      testFile: "src/web/router-topbar.test.tsx",
      kind: "web-upper-test",
    });
    expect(matchStemTestFiles("src/web/components/TurnProgress.test.tsx", allTestFiles)).toEqual([]);
    expect(matchStemTestFiles("src/web/components/logo.png", allTestFiles)).toEqual([]);

    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const daemonPlan = selectFastLocalTests({
      changedFiles: [
        "src/daemon/project-catalog/prompt.ts",
        "src/daemon/router/prompt.ts",
        "src/daemon/ui-server/entry.ts",
        "src/daemon/watches/launch.ts",
      ],
      allTestFiles,
      projects,
      alwaysRunTests: ALWAYS_RUN_TESTS,
    });
    expect(daemonPlan.testFiles).not.toContain("src/daemon/prompt.test.ts");
    expect(daemonPlan.testFiles).not.toContain("src/daemon/entry.test.ts");
    expect(daemonPlan.testFiles).not.toContain("src/daemon/launch.test.ts");
  });

  it("W5: keeps all 12 historical benchmark PRs within evaluateGateBudget and catches PR #546 and PR #550 production-only regressions", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = listTrackedTestFiles();
    const historical = JSON.parse(
      readFileSync(join(REPO_ROOT, "scripts/local-gate-historical-paths.json"), "utf8"),
    ) as Record<string, string[]>;

    const samples = BENCHMARK_HISTORICAL_PRS.map((sha) => {
      const plan = selectFastLocalTests({
        changedFiles: historical[sha]!,
        allTestFiles,
        projects,
        alwaysRunTests: ALWAYS_RUN_TESTS,
      });
      return { sha, selectedFiles: plan.testFiles.length, wallMs: 70_000 };
    });

    const verdict = evaluateGateBudget(samples);
    expect(verdict.ok, verdict.violations.join("\n")).toBe(true);
    expect(verdict.maxFiles).toBeLessThanOrEqual(LOCAL_GATE_MAX_FILES_PER_PR);
    expect(verdict.medianFiles).toBeLessThanOrEqual(45);

    const pr546ProdPlan = selectFastLocalTests({
      changedFiles: ["src/web/components/Messages.tsx", "src/web/components/MessageList.tsx", "src/web/styles.css"],
      allTestFiles,
      projects,
      alwaysRunTests: ALWAYS_RUN_TESTS,
    });
    expect(pr546ProdPlan.testFiles).toContain("src/web/m2.test.tsx");
    expect(pr546ProdPlan.testFiles).toContain("src/web/schedules.test.tsx");
    expect(pr546ProdPlan.testFiles).toContain("src/web/message-flow.test.tsx");
    expect(pr546ProdPlan.testFiles.length).toBeLessThanOrEqual(45);

    const pr550ProdPlan = selectFastLocalTests({
      changedFiles: [
        "src/web/components/Messages.tsx",
        "src/web/components/TurnProgress.tsx",
        "src/web/components/ForwardReply.tsx",
        "src/web/turn-progress.ts",
      ],
      allTestFiles,
      projects,
      alwaysRunTests: ALWAYS_RUN_TESTS,
    });
    expect(pr550ProdPlan.testFiles).toContain("src/web/components/TurnProgress.test.tsx");
    expect(pr550ProdPlan.testFiles).toContain("src/web/turn-progress.test.ts");
    expect(pr550ProdPlan.testFiles).toContain("src/web/message-flow.test.tsx");
    expect(pr550ProdPlan.testFiles).toContain("src/web/forward-reply.test.ts");
    expect(pr550ProdPlan.testFiles.length).toBeLessThanOrEqual(45);

    const overBudget = evaluateGateBudget(
      samples.map((s) => (s.sha === "cfa37dfa" ? { ...s, selectedFiles: LOCAL_GATE_MAX_FILES_PER_PR + 1 } : s)),
    );
    expect(overBudget.ok).toBe(false);
  });

  it("W6: registers curated message/turn suites in SCOPED_SOURCE_GUARDS with existing files and does not trigger them on unrelated components", async () => {
    const guardByFile = new Map(SCOPED_SOURCE_GUARDS.map((g) => [g.testFile, g]));
    for (const testFile of CURATED_MESSAGE_TURN_GUARDS) {
      expect(guardByFile.has(testFile), `${testFile} missing from SCOPED_SOURCE_GUARDS`).toBe(true);
      expect(existsSync(resolve(REPO_ROOT, testFile)), `${testFile} missing on disk`).toBe(true);
    }

    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = listTrackedTestFiles();
    const unrelatedPlan = selectFastLocalTests({
      changedFiles: ["src/web/components/NewPmDialog.tsx"],
      allTestFiles,
      projects,
      alwaysRunTests: ALWAYS_RUN_TESTS,
    });
    for (const testFile of CURATED_MESSAGE_TURN_GUARDS) {
      expect(unrelatedPlan.testFiles, `unrelated NewPmDialog should not trigger ${testFile}`).not.toContain(testFile);
    }
  });

  it("W7: keeps docs/review-and-merge.md synced with the new selection rules and keeps selector code and design doc free of U+00B7", () => {
    const reviewAndMergeMd = readFileSync(resolve(REPO_ROOT, "docs/review-and-merge.md"), "utf8");
    expect(validateReviewAndMergeSelectionDoc(reviewAndMergeMd)).toEqual([]);

    const staleFixture =
      "- **Local test selection.** `pnpm test:related` selects changed tests and same-stem tests next to changed modules.";
    expect(validateReviewAndMergeSelectionDoc(staleFixture).length).toBeGreaterThanOrEqual(2);

    const selectorSource = readFileSync(resolve(REPO_ROOT, "scripts/local-gate-select.ts"), "utf8");
    const designDoc = readFileSync(resolve(REPO_ROOT, "docs/local-gate-web-component-tests-design.md"), "utf8");
    expect(selectorSource).not.toContain(MIDDLE_DOT);
    expect(designDoc).not.toContain(MIDDLE_DOT);
  });

  it("W8: preserves win32 platform exclusions while selecting upper-directory web component tests from Windows paths", async () => {
    const winProjects = await loadVitestProjectSpecs(REPO_ROOT, "win32");
    const linuxProjects = await loadVitestProjectSpecs(REPO_ROOT, "linux");
    const allTestFiles = [
      "src/web/work-panel.test.tsx",
      "test/eval/isolation.test.ts",
      "src/guard.test.ts",
    ];
    const changed = ["src\\web\\components\\WorkPanel.tsx", "test\\eval\\isolation.test.ts"];

    const winPlan = selectFastLocalTests({
      changedFiles: changed,
      allTestFiles,
      projects: winProjects,
      alwaysRunTests: ["src/guard.test.ts"],
      platform: "win32",
    });
    expect(winPlan.testFiles).toEqual(["src/guard.test.ts", "src/web/work-panel.test.tsx"]);

    const linuxPlan = selectFastLocalTests({
      changedFiles: changed,
      allTestFiles,
      projects: linuxProjects,
      alwaysRunTests: ["src/guard.test.ts"],
      platform: "linux",
    });
    expect(linuxPlan.testFiles).toEqual([
      "src/guard.test.ts",
      "src/web/work-panel.test.tsx",
      "test/eval/isolation.test.ts",
    ]);
  });
});

describe("web component local-gate unchanged regressions (expected to pass before and after implementation)", () => {
  it("R1: keeps config fallback notes, shared-limits isolation, and local gate limits unchanged", () => {
    expect(BENCHMARK_HISTORICAL_PRS).toHaveLength(12);
    expect(LOCAL_GATE_MAX_FILES_PER_PR).toBe(60);
    expect(LOCAL_GATE_TARGET_MAX_MS).toBe(120_000);

    const allTestFiles = ["src/shared/limits.test.ts", "src/daemon/unrelated.test.ts", "src/guard.test.ts"];
    const configPlan = selectFastLocalTests({
      changedFiles: ["vitest.config.ts"],
      allTestFiles,
      projects: SYNTHETIC_PROJECTS,
      alwaysRunTests: ["src/guard.test.ts"],
    });
    expect(configPlan.testFiles).toEqual(["src/guard.test.ts"]);
    expect(configPlan.cloudFallbackNotes.length).toBeGreaterThan(0);

    const limitsPlan = selectFastLocalTests({
      changedFiles: ["src/shared/limits.ts"],
      allTestFiles,
      projects: SYNTHETIC_PROJECTS,
      alwaysRunTests: ["src/guard.test.ts"],
    });
    expect(limitsPlan.testFiles).toEqual(["src/guard.test.ts", "src/shared/limits.test.ts"]);
  });

  it("R2: keeps dynamic vendor folder selection and ALWAYS_RUN_TESTS registration intact", () => {
    for (const file of ALWAYS_RUN_TESTS) {
      expect(existsSync(resolve(REPO_ROOT, file)), file).toBe(true);
    }

    const plan = selectFastLocalTests({
      changedFiles: ["src/vendors/acme/driver.ts"],
      allTestFiles: ["src/vendors/acme/acme.test.ts", "src/vendors/acme/other.test.ts", "src/guard.test.ts"],
      projects: SYNTHETIC_PROJECTS,
      alwaysRunTests: ["src/guard.test.ts"],
    });
    expect(plan.testFiles).toEqual(["src/guard.test.ts", "src/vendors/acme/acme.test.ts"]);
    expect(plan.reasons.get("src/vendors/acme/acme.test.ts")?.some((r) => r.kind === "vendor-test")).toBe(true);
  });
});
