import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadVitestProjectSpecs, SCOPED_SOURCE_GUARDS, selectFastLocalTests } from "./local-gate-select.ts";
import { REPO_ROOT } from "./stage-runtime-common.ts";
import { ALWAYS_RUN_TESTS, listChangedFiles, sandboxSkipReport } from "./test-related.ts";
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

// Recursive walks whose root is a variable (a constant, a path helper) that the root-name rules above cannot see; skips walks whose root is derived from a directory this file creates with mkdtemp, or a harness property such as `t.dir`.
const RECURSIVE_READDIR = /\breaddir(?:Sync)?\s*\(\s*(?!(?!import\.meta\b|process\.cwd\b)\w+\.\w)[^;]*\brecursive\s*:\s*true/;
const SELF_RECURSIVE_WALKER = /\bfunction\s+(\w+)\s*\([^)]*\)[^{]*\{(?:(?!\n\}\n)[\s\S])*?\breaddir(?:Sync)?\s*\((?:(?!\n\}\n)[\s\S])*?\b\1\s*\(/;
// The arrow form ends at the first closing brace at its own indentation, so a walker nested in a describe block does not swallow the rest of the file.
const SELF_RECURSIVE_ARROW_WALKER = /^([ \t]*)(?:export\s+)?(?:const|let|var)\s+(\w+)\s*(?::[^=\n]+)?=\s*(?:async\s+)?(?:\([^)]*\)|\w+)\s*(?::[^=\n]+)?=>\s*\{(?:(?!\n\1\})[\s\S])*?\breaddir(?:Sync)?\s*\((?:(?!\n\1\})[\s\S])*?\b\2\s*\(/m;
// A function declaration or an arrow function bound to a name; groups 1-2 are the declaration's name and params, 3-5 the arrow's name and params.
const FUNCTION_START = /\b(?:function\s+(\w+)\s*\(([^)]*)\)[^{]*|(?:const|let|var)\s+(\w+)\s*(?::[^=\n]+)?=\s*(?:async\s+)?(?:\(([^)]*)\)|(\w+))\s*(?::[^=\n]+)?=>\s*)\{/g;
const MAKES_TEMP_DIR = /\b(?:mkdtemp(?:Sync)?|tmpdir)\s*\(/;

function identifiers(expr: string): string[] {
  return expr.match(/(?<![.\w])[A-Za-z_$][\w$]*/g) ?? [];
}

// Names assigned from an expression that creates a temp directory or builds on a name that does (or on one of `seeds`).
function tempDerivedNames(text: string, seeds: string[] = []): Set<string> {
  const assignments = [...text.matchAll(/(?:\b(?:const|let|var)\s+)?\b([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=(?!=)([^\n]*)/g)].map((m) => ({ name: m[1] ?? "", expr: m[2] ?? "" }));
  const names = new Set<string>(seeds);
  for (let grew = true; grew; ) {
    grew = false;
    for (const { name, expr } of assignments) {
      if (!names.has(name) && (MAKES_TEMP_DIR.test(expr) || identifiers(expr).some((id) => names.has(id)))) {
        names.add(name);
        grew = true;
      }
    }
  }
  return names;
}

function callArguments(text: string, openParen: number): string[] {
  const args: string[] = [];
  let depth = 0;
  let start = openParen + 1;
  for (let i = openParen; i < text.length; i++) {
    const ch = text.charAt(i);
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) {
      depth--;
      if (depth === 0) {
        args.push(text.slice(start, i));
        return args;
      }
    } else if (ch === "," && depth === 1) {
      args.push(text.slice(start, i));
      start = i + 1;
    }
  }
  return args;
}

function functionBody(text: string, match: RegExpMatchArray): string {
  return callArguments(text, (match.index ?? 0) + match[0].length - 1).join(",");
}

function enclosingFunction(text: string, index: number): { name: string; params: string[]; body: string } | undefined {
  const found = [...text.slice(0, index).matchAll(FUNCTION_START)].reverse().find((m) => index <= (m.index ?? 0) + m[0].length + functionBody(text, m).length);
  if (found === undefined) return undefined;
  const params = (found[2] ?? found[4] ?? found[5] ?? "").split(",").map((p) => p.trim().split(/[\s:?=]/)[0] ?? "").filter(Boolean);
  return { name: found[1] ?? found[3] ?? "", params, body: functionBody(text, found) };
}

// True when `expr`, used at `index`, is rooted in a mkdtemp-derived name, directly or through the arguments every call of the enclosing helper passes.
function isTempRooted(text: string, expr: string, index: number, temp: Set<string>, seen = new Set<string>()): boolean {
  const fn = enclosingFunction(text, index);
  const ids = identifiers(expr);
  const params = ids.filter((id) => fn?.params.includes(id));
  if (params.length === 0) return ids.some((id) => temp.has(id));
  if (fn === undefined || seen.has(fn.name)) return false;
  const paramIndex = fn.params.indexOf(params[0] ?? "");
  const calls = [...text.matchAll(new RegExp(`(?<![.\\w])${fn.name}\\s*\\(`, "g"))].filter((m) => !/\bfunction\s+$/.test(text.slice(0, m.index)));
  const passThrough = tempDerivedNames(fn.body, fn.params);
  const outside = calls.filter((m) => !identifiers(callArguments(text, m.index + m[0].length - 1)[paramIndex] ?? "").some((id) => passThrough.has(id)));
  return outside.length > 0 && outside.every((m) => isTempRooted(text, callArguments(text, m.index + m[0].length - 1)[paramIndex] ?? "", m.index, temp, new Set([...seen, fn.name])));
}

function walksOnlyOwnTempDirs(text: string): boolean {
  const temp = tempDerivedNames(text);
  const sites = [...text.matchAll(/\breaddir(?:Sync)?\s*\(/g)];
  return sites.every((m) => isTempRooted(text, callArguments(text, m.index + m[0].length - 1)[0] ?? "", m.index, temp));
}

function scansViaRecursiveWalk(file: string, text: string): boolean {
  return /^(?:src|scripts|test)\//.test(file) && (RECURSIVE_READDIR.test(text) || SELF_RECURSIVE_WALKER.test(text) || SELF_RECURSIVE_ARROW_WALKER.test(text)) && !walksOnlyOwnTempDirs(text);
}

describe("scripts/test-related.ts", () => {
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
    for (const name of ["base.ts", "edited.ts", "staged.ts"]) writeFileSync(join(repo, name), "export {};\n");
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

    expect(listChangedFiles(repo, "main")).toEqual(["edited.ts", "migrations/0001.sql", "new.ts", "staged.ts"]);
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

  it("lists each sandbox-skipped test file once and asks to wait for CI before handoff", () => {
    expect(sandboxSkipReport("")).toBeUndefined();
    const report = sandboxSkipReport("test/e2e/m3.test.ts\ntest/eval/selftest.test.ts\ntest/e2e/m3.test.ts\n");
    expect(report?.split("\n")).toEqual([
      "test:related: the sandbox refused ps or a nested sandbox, so 2 test file(s) skipped tests that CI still runs:",
      "  test/e2e/m3.test.ts",
      "  test/eval/selftest.test.ts",
      "test:related: after you push, wait for the cloud checks with `node scripts/wait-checks.ts` before you hand off.",
    ]);
  });

  it("registers every repo directory-scanning source guard in ALWAYS_RUN_TESTS or SCOPED_SOURCE_GUARDS", () => {
    const covered = new Set<string>([
      ...ALWAYS_RUN_TESTS,
      ...SCOPED_SOURCE_GUARDS.map((g) => g.testFile),
      // Non-source scans: migrations/ and the planning suites themselves.
      "scripts/fast-local-gate.acceptance.test.ts",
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
      if (scansRepoSourceTree(text) || scansViaRecursiveWalk(file, text)) uncovered.push(file);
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
    const allTestFiles = execFileSync("git", ["ls-files", "-z", "--", "*.test.ts", "*.test.tsx"], { cwd: REPO_ROOT, encoding: "utf8" })
      .split("\0")
      .filter(Boolean);
    for (const source of ["src/daemon/git/relay-carry.ts", "src/daemon/ledger/loaded-skills.ts", "REVIEW.md"]) {
      const plan = selectFastLocalTests({ changedFiles: [source], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS });
      expect(plan.testFiles, source).toContain("scripts/review-stamp-gate.test.ts");
    }
  });

  it("selects src/web/ui-contract.test.ts when only test/ui-hig-guard.ts changes", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = execFileSync("git", ["ls-files", "-z", "--", "*.test.ts", "*.test.tsx"], { cwd: REPO_ROOT, encoding: "utf8" })
      .split("\0")
      .filter(Boolean);
    const plan = selectFastLocalTests({ changedFiles: ["test/ui-hig-guard.ts"], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS });
    expect(plan.testFiles).toContain("src/web/ui-contract.test.ts");
  });

  it("detects recursive walks whose root is a variable, and ignores temp-dir and harness-dir walks", () => {
    const guard = [
      'const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");',
      "function listFiles(dir: string) {",
      "  return readdirSync(join(ROOT, dir), { withFileTypes: true, recursive: true });",
      "}",
    ].join("\n");
    const walker = ["function walk(dir: string): string[] {", "  return readdirSync(dir).flatMap((name) => walk(join(dir, name)));", "}", ""].join("\n");
    expect(scansRepoSourceTree(guard)).toBe(false);
    expect(scansViaRecursiveWalk("src/new-guard.test.ts", guard)).toBe(true);
    expect(scansViaRecursiveWalk("src/new-guard.test.ts", walker)).toBe(true);
    const arrowWalker = ["const walk = (dir: string): string[] => {", "  return readdirSync(dir).flatMap((name) => walk(join(dir, name)));", "};", ""].join("\n");
    expect(scansViaRecursiveWalk("src/new-guard.test.ts", arrowWalker)).toBe(true);
    expect(scansViaRecursiveWalk("src/a.test.ts", `${arrowWalker}\nconst d = mkdtempSync(join(tmpdir(), "x"));\nwalk(join(d, "a"));`)).toBe(false);
    const nestedWalker = ["function count(root: string) {", "  const walk = (cur: string) => {", "    for (const name of readdirSync(cur)) {", "      const full = join(cur, name);", "      walk(full);", "    }", "  };", "  walk(root);", "}", ""].join("\n");
    expect(scansViaRecursiveWalk("src/a.test.ts", `${nestedWalker}\nconst d = mkdtempSync(join(tmpdir(), "x"));\ncount(d);`)).toBe(false);
    expect(scansViaRecursiveWalk("src/a.test.ts", `${nestedWalker}\ncount(REPO_ROOT);`)).toBe(true);
    expect(scansViaRecursiveWalk(".agents/skills/x/scripts/guard.test.ts", guard)).toBe(false);
    // Creating a temp dir somewhere in the file does not exempt a walk that is rooted elsewhere.
    expect(scansViaRecursiveWalk("src/a.test.ts", `${guard}\nconst d = mkdtempSync(join(tmpdir(), "x"));`)).toBe(true);
    expect(scansViaRecursiveWalk("src/a.test.ts", `${walker}\nconst d = mkdtempSync(join(tmpdir(), "x"));\nwalk(REPLAY_DIR);`)).toBe(true);
    expect(scansViaRecursiveWalk("src/a.test.ts", `${walker}\nconst d = mkdtempSync(join(tmpdir(), "x"));\nconst sub = join(d, "a");\nwalk(sub);`)).toBe(false);
    expect(scansViaRecursiveWalk("src/a.test.ts", 'const d = mkdtempSync(join(tmpdir(), "x"));\nreaddirSync(d, { recursive: true });')).toBe(false);
    expect(scansViaRecursiveWalk("src/a.test.ts", "readdirSync(t.dir, { recursive: true });")).toBe(false);
  });

  it("selects all scroll-follow and virtual-list suites when scroll modules change", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = execFileSync("git", ["ls-files", "-z", "--", "*.test.ts", "*.test.tsx"], { cwd: REPO_ROOT, encoding: "utf8" })
      .split("\0")
      .filter(Boolean);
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
    const allTestFiles = execFileSync("git", ["ls-files", "-z", "--", "*.test.ts", "*.test.tsx"], { cwd: REPO_ROOT, encoding: "utf8" })
      .split("\0")
      .filter(Boolean);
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
    const allTestFiles = execFileSync("git", ["ls-files", "-z", "--", "*.test.ts", "*.test.tsx"], { cwd: REPO_ROOT, encoding: "utf8" })
      .split("\0")
      .filter(Boolean);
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

    const selectorPlan = selectFastLocalTests({
      changedFiles: ["scripts/local-gate-select.ts"],
      allTestFiles,
      projects,
      alwaysRunTests: ALWAYS_RUN_TESTS,
    });
    expect(selectorPlan.testFiles).toContain("scripts/test-related.test.ts");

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

  it("selects layout-switch.test.tsx when RouterWorkbench.tsx or RouterStream.tsx changes, and task-graph suites when usePendingWorkerNavigation.ts changes", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = execFileSync("git", ["ls-files", "-z", "--", "*.test.ts", "*.test.tsx"], { cwd: REPO_ROOT, encoding: "utf8" })
      .split("\0")
      .filter(Boolean);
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
    const allTestFiles = execFileSync("git", ["ls-files", "-z", "--", "*.test.ts", "*.test.tsx"], { cwd: REPO_ROOT, encoding: "utf8" })
      .split("\0")
      .filter(Boolean);
    for (const source of ["src/shared/hub.ts", "src/shared/hub-manual.ts"]) {
      const plan = selectFastLocalTests({ changedFiles: [source], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS });
      expect(plan.testFiles, source).toContain("src/daemon/launch-fingerprint.test.ts");
      expect(plan.testFiles, source).toContain("src/vendors/migration-snapshot.test.ts");
      expect(plan.testFiles, source).toContain("src/shared/shared.test.ts");
    }
    for (const source of ["src/daemon/prompt.ts", "src/shared/side-chat.ts", "src/shared/agent-seat.ts"]) {
      const plan = selectFastLocalTests({ changedFiles: [source], allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS });
      expect(plan.testFiles, source).toContain("src/daemon/launch-fingerprint.test.ts");
      expect(plan.testFiles, source).toContain("src/vendors/migration-snapshot.test.ts");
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

  it("selects src/web/ui-contract.test.ts for UI contract, web, ui-polish, and macOS topbar changes without triggering on unrelated backend files", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "*.test.ts", "*.test.tsx"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    })
      .split("\0")
      .filter(Boolean);

    for (const source of [
      "src/web/styles.css",
      "src/web/components/NewPmDialog.tsx",
      "src/shared/ui-tokens.ts",
      "src/shared/ui-rules.ts",
      "test/css-guard.ts",
      "test/ui-polish/rubric.ts",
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

  it("selects src/web/settings-model.test.ts when src/web/ui/button.tsx changes without widening to unrelated primitives", async () => {
    const projects = await loadVitestProjectSpecs(REPO_ROOT);
    const allTestFiles = execFileSync("git", ["ls-files", "-z", "--", "*.test.ts", "*.test.tsx"], { cwd: REPO_ROOT, encoding: "utf8" })
      .split("\0")
      .filter(Boolean);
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
    const allTestFiles = execFileSync("git", ["ls-files", "-z", "--", "*.test.ts", "*.test.tsx"], { cwd: REPO_ROOT, encoding: "utf8" })
      .split("\0")
      .filter(Boolean);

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
    const allTestFiles = execFileSync("git", ["ls-files", "-z", "--", "*.test.ts", "*.test.tsx"], { cwd: REPO_ROOT, encoding: "utf8" })
      .split("\0")
      .filter(Boolean);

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
