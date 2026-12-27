import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadVitestProjectSpecs, SCOPED_SOURCE_GUARDS, selectFastLocalTests } from "./local-gate-select.ts";
import { REPO_ROOT } from "./stage-runtime-common.ts";
import { ALWAYS_RUN_TESTS, listChangedFiles, resolveTestRelatedArgs, sandboxSkipReport } from "./test-related.ts";
import { buildAtomicWriteSnippet, waitForJsonFile } from "../test/pid-file.ts";

function scansRepoSourceTree(text: string): boolean {
  const hasRecursiveReaddirSourceRoot =
    /\breaddir(?:Sync)?\s*\(/.test(text) &&
    (/\b(?:resolve|join)\s*\(\s*(?:(?:REPO_ROOT|ROOT|process\.cwd\s*\(\s*\))\s*,\s*)?["'`](?:src|scripts|test)(?:\/|["'`])/.test(text) ||
      /\b(?:resolve|join)\s*\(\s*(?:import\.meta\.dirname|__dirname)\b/.test(text) ||
      /\bnew\s+URL\s*\(\s*["'`][^"'`]*(?:src|scripts|test)(?:\/|["'`])/.test(text));
  return (
    /execFileSync\s*\(\s*["']git["']\s*,\s*\[[^\]]*ls-files[^\]]*(?:src|scripts|test)/.test(text) ||
    /execFileSync\s*\(\s*["']git["']\s*,\s*\[[^\]]*["']ls-files["'][^\]]*\][^)]*\bcwd\s*:\s*(?:REPO_ROOT|ROOT)\b/.test(text) ||
    /\bglob(?:Sync)?\s*\([^)]*(?:src|scripts|test)/.test(text) ||
    /readdir(?:Sync)?\s*\(\s*(?:["']src\b|["']scripts\b|["']test\b|join\s*\(\s*REPO_ROOT\s*,\s*["'](?:src|scripts|test)["']|srcDir)/.test(text) ||
    hasRecursiveReaddirSourceRoot
  );
}

describe("scripts/test-related.ts", () => {
  let trackedFiles: readonly string[] | undefined;
  function trackedTestFiles() {
    return (trackedFiles ??= execFileSync("git", ["ls-files", "-z", "--", "*.test.ts", "*.test.tsx"], { cwd: REPO_ROOT, encoding: "utf8" })
      .split("\0")
      .filter(Boolean));
  }

  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function git(cwd: string, ...args: string[]): void {
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "ignore" });
  }

  it("lists branch commits, staged, unstaged, and untracked files but not changes already on the base", () => {
    const repo = mkdtempSync(join(tmpdir(), "test-related-"));
    dirs.push(repo);
    git(repo, "init", "-q", "-b", "main");
    for (const name of ["base.ts", "edited.ts", "staged.ts", "index.ts"]) writeFileSync(join(repo, name), "export {};\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "base");
    git(repo, "checkout", "-q", "-b", "feature");
    mkdirSync(join(repo, "migrations"));
    writeFileSync(join(repo, "migrations", "0001.sql"), "select 1;\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "feature");
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "base.ts"), "export const later = 1;\n");
    git(repo, "commit", "-q", "-am", "main moved on");
    git(repo, "checkout", "-q", "feature");
    writeFileSync(join(repo, "staged.ts"), "export const s = 1;\n");
    git(repo, "add", "staged.ts");
    writeFileSync(join(repo, "edited.ts"), "export const e = 1;\n");
    writeFileSync(join(repo, "new.ts"), "export {};\n");
    writeFileSync(join(repo, "index.ts"), "export const staged = true;\n");
    git(repo, "add", "index.ts");
    git(repo, "restore", "--source=HEAD", "--worktree", "index.ts");

    expect(listChangedFiles(repo, "main")).toEqual(["edited.ts", "index.ts", "migrations/0001.sql", "new.ts", "staged.ts"]);
  });

  it("pins each full-CI round across commits and falls back for stacked PRs or untrusted starts", () => {
    const repo = mkdtempSync(join(tmpdir(), "test-related-"));
    dirs.push(repo);
    git(repo, "init", "-q", "-b", "main");
    const commit = (name: string) => {
      writeFileSync(join(repo, name), "export {};\n");
      git(repo, "add", name);
      git(repo, "commit", "-q", "-m", name);
      return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    };
    const initial = commit("base.ts");
    git(repo, "update-ref", "refs/remotes/origin/main", initial);
    git(repo, "checkout", "-q", "-b", "pr");
    const takeover = commit("old.ts");
    git(repo, "checkout", "-q", "main");
    const unrelated = commit("other.ts");
    git(repo, "checkout", "-q", "pr");
    const ci = "--full-ci-base=main";
    const start = "--worker-start=" + takeover;
    const changes = (...args: string[]) => listChangedFiles(repo, resolveTestRelatedArgs(repo, args).base);
    expect(changes(ci, "--worker-start=" + initial)).toEqual(["old.ts"]);
    writeFileSync(join(repo, "first.ts"), "export {};\n");
    expect(changes(ci, start)).toEqual(["first.ts"]);
    commit("first.ts");
    commit("second.ts");
    expect(changes(ci, start)).toEqual(["first.ts", "second.ts"]);
    expect(resolveTestRelatedArgs(repo, [start, ci, "--base", "main", "--dry-run", "--reporter=dot"])).toEqual({
      base: "main", dryRun: true, explain: false, vitestArgs: ["--reporter=dot"],
    });
    for (const args of [
      [], [ci], [start], [start, "--full-ci-base=parent"], [ci, "--worker-start=HEAD"],
      [ci, "--worker-start=" + unrelated], [ci, "--worker-start=" + "0".repeat(40)],
      [ci, start, "--worker-start=" + initial], [start, ci, "--full-ci-base=parent"],
    ]) {
      expect(changes(...args), args.join(" ")).toEqual(["first.ts", "old.ts", "second.ts"]);
    }
  });

  it("lists more untracked paths than the default 1 MB child output buffer holds", () => {
    const repo = mkdtempSync(join(tmpdir(), "test-related-"));
    dirs.push(repo);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "commit", "-q", "--allow-empty", "-m", "base");
    const bulk = join(repo, "bulk");
    mkdirSync(bulk);
    const count = 6_000;
    for (let i = 0; i < count; i++) writeFileSync(join(bulk, `${String(i).padStart(5, "0")}-${"x".repeat(200)}.ts`), "");

    expect(listChangedFiles(repo, "main")).toHaveLength(count);
  });

  it("keeps a pnpm store created inside the worktree out of the change list", () => {
    expect(() => execFileSync("git", ["check-ignore", "-q", ".pnpm-store/v10/index"], { cwd: REPO_ROOT })).not.toThrow();
  });

  it("always runs guard tests that exist", () => {
    for (const file of ALWAYS_RUN_TESTS) expect(existsSync(join(REPO_ROOT, file)), file).toBe(true);
  });

  it("reports only CI coverage and the unique sandbox-skipped test files", () => {
    expect(sandboxSkipReport("")).toBeUndefined();
    const report = sandboxSkipReport("test/e2e/m3.test.ts\ntest/eval/selftest.test.ts\ntest/e2e/m3.test.ts\n");
    expect(report?.split("\n")).toEqual([
      "test:related: the sandbox refused ps or a nested sandbox, so 2 test file(s) skipped tests that CI still runs:",
      "  test/e2e/m3.test.ts",
      "  test/eval/selftest.test.ts",
    ]);
  });

  it("registers every repo directory-scanning source guard in ALWAYS_RUN_TESTS or SCOPED_SOURCE_GUARDS", () => {
    const covered = new Set<string>([
      ...ALWAYS_RUN_TESTS,
      ...SCOPED_SOURCE_GUARDS.map((g) => g.testFile),
      // Non-source scans: migrations/ and the planning suites themselves.
      "scripts/local-gate-web-component-tests.acceptance.test.ts",
      "scripts/test-related.test.ts",
      "src/daemon/store/store.test.ts",
      "test/migration.test.ts",
    ]);

    for (const guard of SCOPED_SOURCE_GUARDS) {
      expect(existsSync(resolve(REPO_ROOT, guard.testFile)), guard.testFile).toBe(true);
      for (const pattern of guard.include) {
        if (!/[*?[\]{}]/.test(pattern)) {
          expect(existsSync(resolve(REPO_ROOT, pattern)), `${guard.testFile} -> ${pattern}`).toBe(true);
        }
      }
    }

    const uncovered: string[] = [];
    const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "*.test.ts", "*.test.tsx"], {
      cwd: REPO_ROOT, encoding: "utf8",
    }).split("\0").filter(Boolean);
    for (const file of files) {
      if (!existsSync(join(REPO_ROOT, file)) || covered.has(file)) continue;
      const text = readFileSync(join(REPO_ROOT, file), "utf8");
      if (scansRepoSourceTree(text)) uncovered.push(file);
    }
    expect(
      uncovered,
      "These tests walk the repo directory tree but are not registered, so test:related can skip them and a violation would only surface in CI. Add each file to ALWAYS_RUN_TESTS in scripts/test-related.ts (or to SCOPED_SOURCE_GUARDS in scripts/local-gate-select.ts if it only reads a narrow source scope).",
    ).toEqual([]);
  });

  it("waits for the Vitest process group to exit before deleting the temp dir when SIGTERM hits Vitest directly", { timeout: 45_000 }, async () => {
    if (process.platform === "win32") return;
    const scratchTmp = mkdtempSync(join(tmpdir(), "related-direct-sigterm-"));
    dirs.push(scratchTmp);

    const readyFile = join(scratchTmp, "ready.json");
    const beforeRemoveFile = join(scratchTmp, "before-remove.json");
    const probeTest = join(scratchTmp, "direct-sigterm-probe.test.mjs");
    const vitestConfig = join(scratchTmp, "vitest.direct.config.mjs");
    const observer = join(scratchTmp, "observer.mjs");
    const driver = join(scratchTmp, "run-direct-driver.mjs");

    writeFileSync(
      vitestConfig,
      'export default { test: { pool: "forks", include: ["direct-sigterm-probe.test.mjs"], testTimeout: 30000 } };\n',
    );
    writeFileSync(
      probeTest,
      `import { it } from "vitest";
it("holds briefly on SIGTERM", () => new Promise(() => {
  let exiting = false;
  process.on("SIGTERM", () => {
    if (exiting) return;
    exiting = true;
    setTimeout(() => process.exit(0), 180);
  });
  ${buildAtomicWriteSnippet(JSON.stringify(readyFile), "JSON.stringify({ vitestPid: process.ppid, workerPid: process.pid })")}
}));
`,
    );
    writeFileSync(
      observer,
      `import fs, { existsSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const alive = (pid) => {
  try { process.kill(pid, 0); return true; }
  catch (err) { return err.code === "EPERM"; }
};
const origRmSync = fs.rmSync;
fs.rmSync = (targetPath, options) => {
  if (typeof targetPath === "string" && targetPath.startsWith(${JSON.stringify(join(scratchTmp, "test-related-"))})) {
    const info = existsSync(${JSON.stringify(readyFile)}) ? JSON.parse(readFileSync(${JSON.stringify(readyFile)}, "utf8")) : null;
    writeFileSync(
      ${JSON.stringify(beforeRemoveFile)},
      JSON.stringify({
        targetPath,
        groupAliveBeforeRemove: info ? alive(-info.vitestPid) : null,
        workerAliveBeforeRemove: info ? alive(info.workerPid) : null,
      }),
    );
  }
  return origRmSync(targetPath, options);
};
syncBuiltinESMExports();
`,
    );
    writeFileSync(
      driver,
      `import { runVitest } from ${JSON.stringify(resolve(REPO_ROOT, "scripts/test-related.ts"))};
const code = await runVitest(
  ["run", "--pool=forks", "--config", ${JSON.stringify(vitestConfig)}, ${JSON.stringify(probeTest)}],
  { cwd: ${JSON.stringify(scratchTmp)}, tmpRoot: ${JSON.stringify(scratchTmp)} },
);
process.exit(code);
`,
    );

    const child = spawn(process.execPath, ["--import", observer, driver], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let vitestPid: number | null = null;
    let workerPid: number | null = null;
    try {
      const info = await waitForJsonFile<{ vitestPid: number; workerPid: number }>(readyFile, { timeout: 20_000 });
      vitestPid = info.vitestPid;
      workerPid = info.workerPid;
      expect(vitestPid).toBeGreaterThan(1);
      expect(workerPid).toBeGreaterThan(1);
      expect(readdirSync(scratchTmp).some((name) => name.startsWith("test-related-"))).toBe(true);

      const exitPromise = new Promise<number | null>((resolveExit, rejectExit) => {
        child.once("error", rejectExit);
        child.once("close", (code) => resolveExit(code));
      });
      // Signal Vitest directly rather than runVitest so Vitest handles SIGTERM and closes with { code: 143, signal: null }.
      process.kill(vitestPid, "SIGTERM");
      const exitCode = await exitPromise;

      expect(exitCode).toBe(143);
      expect(readdirSync(scratchTmp).filter((name) => name.startsWith("test-related-"))).toEqual([]);
      expect(existsSync(beforeRemoveFile)).toBe(true);
      const snapshot = JSON.parse(readFileSync(beforeRemoveFile, "utf8")) as {
        groupAliveBeforeRemove: boolean | null;
        workerAliveBeforeRemove: boolean | null;
      };
      expect(snapshot.groupAliveBeforeRemove).toBe(false);
      expect(snapshot.workerAliveBeforeRemove).toBe(false);
    } finally {
      for (const pid of [vitestPid, workerPid]) {
        if (pid !== null && pid > 1) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already exited.
          }
        }
      }
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      }
    }
  });

  it("detects recursive readdir source scans rooted at resolve(import.meta.dirname, ...) or __dirname combined paths", () => {
    for (const sourceGuardText of [
      'const dir = resolve(import.meta.dirname, "..", "src");\nreaddirSync(dir, { recursive: true });\n',
      'const dir = resolve(import.meta.dirname, "../src/web");\nreaddirSync(dir);\n',
      'const dir = join(__dirname, "..", "..", "scripts");\nreaddirSync(dir);\n',
      'const dir = resolve(__dirname, "../test");\nreaddirSync(dir);\n',
      'const dir = resolve(import.meta.dirname);\nreaddirSync(dir, { withFileTypes: true });\n',
      'const dir = join(import.meta.dirname, "..", "components");\nreaddirSync(dir);\n',
      'execFileSync("git", ["ls-files", "-z"], { cwd: REPO_ROOT, encoding: "utf8" });\n',
    ]) {
      expect(scansRepoSourceTree(sourceGuardText), sourceGuardText).toBe(true);
    }
    for (const benignTestText of [
      'const dir = mkdtempSync(join(tmpdir(), "guard-"));\nreaddirSync(dir);\n',
      'const file = resolve(import.meta.dirname, "..", "src/foo.ts");\nreadFileSync(file, "utf8");\n',
      'execFileSync("git", ["ls-files", "--cached"], { cwd: root, encoding: "utf8" });\n',
    ]) {
      expect(scansRepoSourceTree(benignTestText), benignTestText).toBe(false);
    }
  });

  it("always selects scripts/review-stamp-gate.test.ts when tracked source files or REVIEW.md change", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = trackedTestFiles();
    for (const source of ["src/daemon/git/relay-carry.ts", "src/daemon/ledger/loaded-skills.ts", "REVIEW.md"]) {
      const plan = selectFastLocalTests({ changedFiles: [source], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS });
      expect(plan.testFiles, source).toContain("scripts/review-stamp-gate.test.ts");
    }
  });

  it("checks the selection budget when the selector changes", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = trackedTestFiles();
    const select = (file: string) => selectFastLocalTests({ changedFiles: [file], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS }).testFiles;
    const acceptance = "scripts/fast-local-gate.acceptance.test.ts";
    expect(select("scripts/local-gate-select.ts")).toEqual(expect.arrayContaining([acceptance, "scripts/test-related.test.ts"]));
    expect(select("scripts/local-gate-historical-paths.json")).toContain(acceptance);
    expect(select("scripts/staged-lockfile.ts")).not.toContain(acceptance);
  });

  it("routes group receipt checks to the delivery and ledger paths they exercise", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = trackedTestFiles();
    const driver = "src/daemon/driver/base-driver.test.ts";
    const ledger = "src/daemon/ledger/group-receipt.test.ts";
    const select = (file: string) => selectFastLocalTests({ changedFiles: [file], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS })
      .testFiles.filter(test => test === driver || test === ledger);
    for (const file of ["daemon/daemon", "daemon/driver/base-driver", "daemon/driver/driver-helpers", "daemon/driver/batch-bookkeeping",
      "daemon/ledger/handover", "vendors/claude/driver"]) {
      expect(select(`src/${file}.ts`), file).toEqual([driver]);
    }
    for (const file of ["handlers", "ledger/group-receipt-fixture", "ledger/pm-delivery", "ledger/group-status", "ledger/task-groups",
      "ledger/notice-currency", "ledger/messages", "ledger/turns", "ledger/sessions", "ledger/workers/lifecycle",
      "ledger/workers/lines", "ledger/workers/sandbox", "ledger/workers/worktree"]) {
      expect(select(`src/daemon/${file}.ts`), file).toEqual([driver, ledger]);
    }
    expect(select("src/daemon/ledger/handover-text.ts")).toEqual([]);
  });

  it("selects test/eval/fixtures.test.ts only when test/eval files change", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = trackedTestFiles();
    const select = (changedFiles: string[]) => selectFastLocalTests({ changedFiles, allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS }).testFiles;
    expect(ALWAYS_RUN_TESTS).not.toContain("test/eval/fixtures.test.ts");
    expect(select(["test/eval/replay/install/prelude.md"])).toContain("test/eval/fixtures.test.ts");
    expect(select(["README.md"])).not.toContain("test/eval/fixtures.test.ts");
  });

  it("selects src/web/ui-contract.test.ts when only test/ui-hig-guard.ts changes", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = trackedTestFiles();
    const plan = selectFastLocalTests({ changedFiles: ["test/ui-hig-guard.ts"], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS });
    expect(plan.testFiles).toContain("src/web/ui-contract.test.ts");
  });

  it("selects all scroll-follow and virtual-list suites when scroll modules change", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = trackedTestFiles();
    for (const source of ["src/web/stick-scroll.ts", "src/web/useStickToBottom.ts"]) {
      const plan = selectFastLocalTests({ changedFiles: [source], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS });
      expect(plan.testFiles, source).toContain("src/web/stick-to-bottom.test.tsx");
      expect(plan.testFiles, source).toContain("src/web/App.test.tsx");
      expect(plan.testFiles, source).toContain("src/web/streaming-rendering.acceptance.test.tsx");
      expect(plan.testFiles, source).toContain("src/web/message-list-virtual.test.tsx");
      expect(plan.testFiles, source).toContain("src/web/router-workbench.test.tsx");
    }
    const virtualPlan = selectFastLocalTests({ changedFiles: ["src/web/useVirtualRows.ts"], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS });
    expect(virtualPlan.testFiles).toContain("src/web/message-list-virtual.test.tsx");
    expect(virtualPlan.testFiles).toContain("src/web/stick-to-bottom.test.tsx");
    expect(virtualPlan.testFiles).toContain("src/web/App.test.tsx");

    const messageListPlan = selectFastLocalTests({ changedFiles: ["src/web/components/MessageList.tsx"], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS });
    expect(messageListPlan.testFiles).toContain("src/web/stick-to-bottom.test.tsx");
  });

  it("selects user-blocker, ask, and task-graph-app suites when GraphCanvas, ActiveTab, or task-card components change", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = trackedTestFiles();
    for (const source of ["src/web/components/GraphCanvas.tsx", "src/web/components/ActiveTab.tsx"]) {
      const plan = selectFastLocalTests({ changedFiles: [source], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS });
      expect(plan.testFiles, source).toContain("src/web/user-blocker.test.tsx");
      expect(plan.testFiles, source).toContain("src/web/ask.test.tsx");
      expect(plan.testFiles, source).toContain("src/web/task-graph-app.test.tsx");
    }
    const blockerPlan = selectFastLocalTests({ changedFiles: ["src/web/components/UserBlockerCard.tsx"], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS });
    expect(blockerPlan.testFiles).toContain("src/web/user-blocker.test.tsx");
    for (const source of ["src/web/components/AskCard.tsx", "src/web/components/GateDecisionCard.tsx"]) {
      const plan = selectFastLocalTests({ changedFiles: [source], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS });
      expect(plan.testFiles, source).toContain("src/web/ask.test.tsx");
    }
  });

  it("selects task-graph and user-blocker suites when graph or blocker components change without triggering on unrelated components", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = trackedTestFiles();
    for (const source of [
      "src/web/components/ActiveTab.tsx",
      "src/web/components/GraphCanvas.tsx",
    ]) {
      const plan = selectFastLocalTests({ changedFiles: [source], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS });
      expect(plan.testFiles, source).toContain("src/web/user-blocker.test.tsx");
      expect(plan.testFiles, source).toContain("src/web/task-graph-app.test.tsx");
      expect(plan.testFiles, source).toContain("src/web/work-panel.test.tsx");
    }
    const blockerCardPlan = selectFastLocalTests({
      changedFiles: ["src/web/components/UserBlockerCard.tsx"],
      allTestFiles,
      projects,
      alwaysRunTests: ALWAYS_RUN_TESTS,
    });
    expect(blockerCardPlan.testFiles).toContain("src/web/user-blocker.test.tsx");

    const graphActionsPlan = selectFastLocalTests({
      changedFiles: ["src/web/components/GraphActions.tsx"],
      allTestFiles,
      projects,
      alwaysRunTests: ALWAYS_RUN_TESTS,
    });
    expect(graphActionsPlan.testFiles).toContain("src/web/task-graph-app.test.tsx");
    expect(graphActionsPlan.testFiles).toContain("src/web/work-panel.test.tsx");

    const unrelatedPlan = selectFastLocalTests({
      changedFiles: ["src/web/components/NewPmDialog.tsx"],
      allTestFiles,
      projects,
      alwaysRunTests: ALWAYS_RUN_TESTS,
    });
    expect(unrelatedPlan.testFiles).not.toContain("src/web/user-blocker.test.tsx");
    expect(unrelatedPlan.testFiles).not.toContain("src/web/task-graph-app.test.tsx");
    expect(unrelatedPlan.testFiles).not.toContain("src/web/work-panel.test.tsx");
  });

  it("selects the driver write-scope suite for data-dir-deny without adding it to every sandbox change", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = trackedTestFiles();
    const select = (source: string) =>
      selectFastLocalTests({ changedFiles: [source], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS }).testFiles;
    const suite = "src/daemon/driver/write-scope.test.ts";
    expect(select("src/daemon/driver/data-dir-deny.ts")).toContain(suite);
    expect(select("src/daemon/driver/mcp-probe.ts")).not.toContain(suite);
  });

  it.each([
    "src/daemon/driver/write-scope.ts",
    "src/daemon/router/sandbox.ts",
    "apps/windows/crates/fusa-win-helper/src/win/job.rs",
    "src/new-platform/sandbox.ts",
    "README.md",
  ])("selects the shared write-scope test when only %s changes", async (source) => {
    const plan = selectFastLocalTests({
      changedFiles: [source],
      allTestFiles: trackedTestFiles(),
      projects: await loadVitestProjectSpecs(REPO_ROOT),
      alwaysRunTests: ALWAYS_RUN_TESTS,
    });
    expect(plan.testFiles).toContain("src/shared/write-scope.test.ts");
  });

  it("selects layout-switch.test.tsx when RouterWorkbench.tsx or RouterStream.tsx changes, and task-graph suites when usePendingWorkerNavigation.ts changes", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = trackedTestFiles();
    for (const source of ["src/web/components/RouterWorkbench.tsx", "src/web/components/RouterStream.tsx"]) {
      const plan = selectFastLocalTests({ changedFiles: [source], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS });
      expect(plan.testFiles, source).toContain("src/web/layout-switch.test.tsx");
    }
    const navPlan = selectFastLocalTests({
      changedFiles: ["src/web/usePendingWorkerNavigation.ts"],
      allTestFiles,
      projects,
      alwaysRunTests: ALWAYS_RUN_TESTS,
    });
    expect(navPlan.testFiles).toContain("src/web/task-graph-app.test.tsx");
    expect(navPlan.testFiles).toContain("src/web/work-panel.test.tsx");

    for (const source of ["src/shared/task-graph-skill.ts", "src/shared/hub.ts", "src/hub/registry.ts"]) {
      const skillPlan = selectFastLocalTests({ changedFiles: [source], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS });
      expect(skillPlan.testFiles, source).toContain("src/daemon/task-graph-skill.test.ts");
    }
    const unrelatedSkillPlan = selectFastLocalTests({
      changedFiles: ["src/web/components/NewPmDialog.tsx"],
      allTestFiles,
      projects,
      alwaysRunTests: ALWAYS_RUN_TESTS,
    });
    expect(unrelatedSkillPlan.testFiles).not.toContain("src/daemon/task-graph-skill.test.ts");
  });

  it("selects prompt-fingerprint, migration-snapshot, and shared contract tests when hub, prompt, or vendor-spec sources change", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = trackedTestFiles();
    for (const source of ["src/shared/hub.ts", "src/shared/hub-manual.ts", "src/daemon/prompt.ts", "src/shared/side-chat.ts", "src/shared/agent-seat.ts"]) {
      const plan = selectFastLocalTests({ changedFiles: [source], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS });
      expect(plan.testFiles, source).toContain("src/daemon/launch-fingerprint.test.ts");
      expect(plan.testFiles, source).toContain("src/vendors/migration-snapshot.test.ts");
      if (source === "src/shared/hub.ts") expect(plan.testFiles, source).toContain("src/shared/shared.test.ts");
    }
    for (const source of ["src/shared/task-graph-skill.ts", "src/shared/launch.ts"]) {
      const plan = selectFastLocalTests({ changedFiles: [source], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS });
      expect(plan.testFiles, source).toContain("src/daemon/launch-fingerprint.test.ts");
    }
    for (const source of ["src/shared/paths.ts", "src/shared/vendors.ts", "src/vendors/agy/spec.ts"]) {
      const plan = selectFastLocalTests({ changedFiles: [source], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS });
      expect(plan.testFiles, source).toContain("src/vendors/migration-snapshot.test.ts");
    }
    const unrelated = selectFastLocalTests({
      changedFiles: ["src/web/components/NewPmDialog.tsx"],
      allTestFiles,
      projects,
      alwaysRunTests: ALWAYS_RUN_TESTS,
    });
    expect(unrelated.testFiles).not.toContain("src/daemon/launch-fingerprint.test.ts");
    expect(unrelated.testFiles).not.toContain("src/vendors/migration-snapshot.test.ts");
    expect(unrelated.testFiles).not.toContain("src/shared/shared.test.ts");
  });

  it("selects src/web/ui-contract.test.ts for UI contract, web, and macOS topbar changes without triggering on unrelated backend files", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "*.test.ts", "*.test.tsx"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    })
      .split("\0")
      .filter(Boolean);

    for (const source of [
      "src/web/styles.css",
      "AGENTS.md",
      "docs/ui-standard.md",
      "vite.config.ts",
      "test/ui-legacy-guard.ts",
      "test/ui-graph.ts",
      "test/ui-legacy-baseline.json",
      "src/web/next/chat/screens.ts",
      "src/web/next/chat/layout.css",
      "src/web/components/NewPmDialog.tsx",
      "src/shared/ui-tokens.ts",
      "src/shared/ui-rules.ts",
      "test/css-guard.ts",
      "apps/macos/MainWindowController.swift",
    ]) {
      const plan = selectFastLocalTests({ changedFiles: [source], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS });
      expect(plan.testFiles, source).toContain("src/web/ui-contract.test.ts");
    }

    const backendPlan = selectFastLocalTests({
      changedFiles: ["src/daemon/handlers.ts"],
      allTestFiles,
      projects,
      alwaysRunTests: ALWAYS_RUN_TESTS,
    });
    expect(backendPlan.testFiles).not.toContain("src/web/ui-contract.test.ts");
    expect(ALWAYS_RUN_TESTS).not.toContain("src/web/ui-contract.test.ts");
  });

  it("selects desktop and mobile boundary tests when a check or the part registry changes", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = [...trackedTestFiles(), "test/ui-view-guard.test.ts", "scripts/ui-debt-check.test.ts"];
    const select = (source: string) => selectFastLocalTests({ changedFiles: [source], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS }).testFiles;
    for (const source of ["src/shared/ui-target.ts", "test/ui-view-guard.ts", "test/ui-graph.ts", "test/ui-module-uses.ts", "test/ui-area-css.ts", "test/ui-static-value.ts", "test/ui-heading-guard.ts", "test/ui-settings-row-guard.ts", "test/ui-legacy-guard.ts"]) {
      expect(select(source), source).toEqual(expect.arrayContaining(["src/web/ui-contract.test.ts", "src/web/web-guard.test.ts", "test/ui-view-guard.test.ts", "scripts/ui-debt-check.test.ts"]));
    }
    for (const source of ["src/web/mobile/TabBar.tsx", "src/web/next/settings/GeneralPage.tsx", "src/web/styles.css", "src/web/ui/target.css"]) {
      expect(select(source), source).toContain("src/web/ui/ui-standard.test.tsx");
    }
  });

  it("selects src/web/settings-model.test.ts when src/web/ui/button.tsx changes without widening to unrelated primitives", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = trackedTestFiles();
    const buttonPlan = selectFastLocalTests({
      changedFiles: ["src/web/ui/button.tsx"],
      allTestFiles,
      projects,
      alwaysRunTests: ALWAYS_RUN_TESTS,
    });
    expect(buttonPlan.testFiles).toContain("src/web/settings-model.test.ts");
    const switchPlan = selectFastLocalTests({
      changedFiles: ["src/web/ui/switch.tsx"],
      allTestFiles,
      projects,
      alwaysRunTests: ALWAYS_RUN_TESTS,
    });
    expect(switchPlan.testFiles).not.toContain("src/web/settings-model.test.ts");
  });

  it("selects dialog mobile, m2 memory placeholder, and memory-audit consumer tests when dialog, MemoryEditor, or memory-index-audit sources change", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = trackedTestFiles();

    const dialogPlan = selectFastLocalTests({
      changedFiles: ["src/web/ui/dialog.tsx"],
      allTestFiles,
      projects,
      alwaysRunTests: ALWAYS_RUN_TESTS,
    });
    expect(dialogPlan.testFiles).toContain("src/web/mobile/new-pm-dialog-mobile.test.tsx");

    for (const source of ["src/web/components/MemoryEditor.tsx", "src/web/memory-model.ts"]) {
      const plan = selectFastLocalTests({ changedFiles: [source], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS });
      expect(plan.testFiles, source).toContain("src/web/m2.test.tsx");
    }

    for (const source of ["src/shared/memory-index-audit.ts", "src/shared/memory-audit.ts"]) {
      const plan = selectFastLocalTests({ changedFiles: [source], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS });
      expect(plan.testFiles, source).toContain("src/shared/memory-audit.test.ts");
      expect(plan.testFiles, source).toContain("src/shared/memory-shared.test.ts");
      expect(plan.testFiles, source).toContain("src/web/selectors-cache.test.ts");
      expect(plan.testFiles, source).toContain("test/eval/checks.test.ts");
    }

    const unrelatedPlan = selectFastLocalTests({
      changedFiles: ["src/web/ui/switch.tsx"],
      allTestFiles,
      projects,
      alwaysRunTests: ALWAYS_RUN_TESTS,
    });
    expect(unrelatedPlan.testFiles).not.toContain("src/web/mobile/new-pm-dialog-mobile.test.tsx");
    expect(unrelatedPlan.testFiles).not.toContain("src/web/m2.test.tsx");
    expect(unrelatedPlan.testFiles).not.toContain("src/web/selectors-cache.test.ts");
    expect(unrelatedPlan.testFiles).not.toContain("test/eval/checks.test.ts");
  });

  it("scopes ledger-access and codex-schema-drift to their source globs instead of running them on unrelated edits", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = trackedTestFiles();

    expect(ALWAYS_RUN_TESTS).not.toContain("test/smoke/ledger-access.test.ts");
    expect(ALWAYS_RUN_TESTS).not.toContain("test/mock-llm/codex-schema-drift.acceptance.test.ts");

    for (const source of ["test/smoke/kit.ts", "src/daemon/store/open.ts"]) {
      const plan = selectFastLocalTests({ changedFiles: [source], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS });
      expect(plan.testFiles, source).toContain("test/smoke/ledger-access.test.ts");
      expect(plan.testFiles, source).not.toContain("test/mock-llm/codex-schema-drift.acceptance.test.ts");
    }

    for (const source of ["test/mock-llm/server.ts", "src/vendors/codex/protocol.ts", ".github/workflows/nightly.yml"]) {
      const plan = selectFastLocalTests({ changedFiles: [source], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS });
      expect(plan.testFiles, source).toContain("test/mock-llm/codex-schema-drift.acceptance.test.ts");
      expect(plan.testFiles, source).not.toContain("test/smoke/ledger-access.test.ts");
    }

    const unrelatedPlan = selectFastLocalTests({
      changedFiles: ["README.md"],
      allTestFiles,
      projects,
      alwaysRunTests: ALWAYS_RUN_TESTS,
    });
    expect(unrelatedPlan.testFiles).not.toContain("test/smoke/ledger-access.test.ts");
    expect(unrelatedPlan.testFiles).not.toContain("test/mock-llm/codex-schema-drift.acceptance.test.ts");
  });

});
