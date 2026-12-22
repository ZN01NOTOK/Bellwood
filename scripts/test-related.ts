import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { GIT_MAX_BUFFER_BYTES, KILL_WAIT_MS, TEST_RELATED_LOCAL_MAX_WORKERS } from "../src/shared/limits.ts";
import { SANDBOX_SKIP_LOG_ENV } from "../test/sandbox-probes.ts";
import { collectChangedFiles } from "./changed-files.ts";
import {
  formatFastExplainLines,
  loadVitestProjectSpecs,
  parseTestRelatedArgs,
  resolveLocalConcurrency,
  selectFastLocalTests,
} from "./local-gate-select.ts";
import { REPO_ROOT } from "./stage-runtime-common.ts";

export const ALWAYS_RUN_TESTS = [
  "scripts/ci-friction.test.ts",
  "scripts/ci-workflows.test.ts",
  "scripts/review-stamp-gate.test.ts",
  "scripts/verification-matrix.test.ts",
  "src/code-hygiene.test.ts",
  "src/daemon/platform/executable-write-guard.test.ts",
  "src/daemon/resources/registry.test.ts",
  "src/direct-dependencies.test.ts",
  "src/docs-guard.test.ts",
  "src/hub-limits-guard.test.ts",
  "src/hub/help-only-commands.test.ts",
  "src/hub/registry.test.ts",
  "src/no-middle-dot-separator.acceptance.test.ts",
  "src/prompt-portability.test.ts",
  "src/shared/errors-guard.test.ts",
  "src/shared/vendor-guard.test.ts",
  "src/shared/write-scope.test.ts",
  "src/user-docs-consistency.test.ts",
  "src/vendors/contract.test.ts",
  "src/wall-clock-guard.test.ts",
  "src/web/components/status-icon-guard.test.ts",
  "src/web/query-write-guard.test.ts",
  "src/web/web-guard.test.ts",
  "test/ast-guard.test.ts",
  "test/sandbox-probes.test.ts",
] as const;

function gitLines(cwd: string, args: string[]): string[] {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER_BYTES }).split("\0").filter(Boolean);
}

/** Files changed since the merge base with `base`, plus staged, unstaged, and untracked files, as repo-relative POSIX paths. */
export function listChangedFiles(cwd: string, base: string): string[] {
  return collectChangedFiles((args) => gitLines(cwd, args), base, "both-paths", { includeIndex: true }).sort();
}

export function resolveTestRelatedArgs(cwd: string, argv: readonly string[]) {
  const starts = argv.filter(arg => arg.startsWith("--worker-start="));
  const targets = argv.filter(arg => arg.startsWith("--full-ci-base="));
  const args = argv.filter(arg => !starts.includes(arg) && !targets.includes(arg));
  if (targets.length !== 1 || targets[0] !== "--full-ci-base=main") return parseTestRelatedArgs(args);
  const start = starts[0]?.slice("--worker-start=".length);
  if (starts.length !== 1 || !start || !/^[a-f0-9]{40}$/.test(start)) return parseTestRelatedArgs(args);
  const mergeBase = spawnSync("git", ["merge-base", start, "HEAD"], { cwd, encoding: "utf8" });
  return parseTestRelatedArgs(args, mergeBase.status === 0 && mergeBase.stdout.trim() === start ? start : undefined);
}

/** The closing note when the sandbox made tests skip: CI still runs them, so this run cannot vouch for them. */
export function sandboxSkipReport(logText: string): string | undefined {
  const files = [...new Set(logText.split("\n").filter(Boolean))].sort();
  if (files.length === 0) return undefined;
  return [
    `test:related: the sandbox refused ps or a nested sandbox, so ${files.length} test file(s) skipped tests that CI still runs:`,
    ...files.map((file) => `  ${file}`),
  ].join("\n");
}

const PROCESS_POLL_MS = 25;

function isProcessGroupAlive(pgid: number): boolean {
  if (process.platform === "win32" || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function signalProcessGroup(pgid: number, signal: NodeJS.Signals): void {
  if (pgid <= 1) return;
  try {
    process.kill(-pgid, signal);
  } catch {
    // Process group already exited.
  }
}

async function waitForProcessGroupExit(pgid: number, graceMs: number, signal: NodeJS.Signals): Promise<void> {
  if (process.platform === "win32" || pgid <= 1 || !isProcessGroupAlive(pgid)) return;
  // Re-signal once in case a Vitest worker forked just before the CLI process exited.
  signalProcessGroup(pgid, signal);
  const deadline = performance.now() + graceMs;
  while (isProcessGroupAlive(pgid)) {
    if (performance.now() >= deadline) {
      signalProcessGroup(pgid, "SIGKILL");
      const killDeadline = performance.now() + graceMs;
      while (isProcessGroupAlive(pgid) && performance.now() < killDeadline) {
        await new Promise((resolveWait) => setTimeout(resolveWait, PROCESS_POLL_MS));
      }
      return;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, PROCESS_POLL_MS));
  }
}

function killWindowsProcessTree(pid: number): Promise<void> {
  if (pid <= 1) return Promise.resolve();
  return new Promise((resolveKill) => {
    const sysRoot = process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows";
    const taskkill = join(sysRoot, "System32", "taskkill.exe");
    const killer = spawn(taskkill, ["/pid", String(pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
    killer.once("error", () => {
      try {
        process.kill(pid);
      } catch {
        // Already exited.
      }
      resolveKill();
    });
    killer.once("close", () => resolveKill());
  });
}

/**
 * Precondition: args are Vitest CLI arguments and cwd is the working directory where Vitest will run.
 * Postcondition: canonicalizes cwd via realpathSync.native when it exists and rewrites absolute path arguments inside cwd (or sharing its symlinked prefix) to canonical paths so Vitest's realpath project root matches CLI test filters and config paths on symlinked temp directories.
 */
export function canonicalizeVitestInvocation(
  args: readonly string[],
  cwd: string,
): { readonly cwd: string; readonly args: readonly string[] } {
  const root = existsSync(cwd) ? realpathSync.native(cwd) : cwd;
  return {
    cwd: root,
    args: args.map(arg => {
      if (!isAbsolute(arg)) return arg;
      const suffix = relative(cwd, arg);
      return suffix === ".." || suffix.startsWith(".." + sep) || isAbsolute(suffix) ? arg : join(root, suffix);
    }),
  };
}

export async function runVitest(
  args: readonly string[],
  options?: { readonly scriptPath?: string; readonly cwd?: string; readonly tmpRoot?: string },
): Promise<number> {
  const vitest = options?.scriptPath ?? join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs");
  const invocation = canonicalizeVitestInvocation(args, options?.cwd ?? REPO_ROOT);
  const dir = mkdtempSync(join(options?.tmpRoot ?? tmpdir(), "test-related-"));
  const log = join(dir, "sandbox-skips.txt");
  const useProcessGroup = process.platform !== "win32";
  const child = spawn(process.execPath, [vitest, ...invocation.args], {
    cwd: invocation.cwd,
    stdio: "inherit",
    detached: useProcessGroup,
    env: { ...process.env, [SANDBOX_SKIP_LOG_ENV]: log },
  });
  let receivedSignal: NodeJS.Signals | null = null;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let escalateTimer: ReturnType<typeof setTimeout> | undefined;
  let win32KillPromise: Promise<void> | undefined;
  let childrenSettled = false;
  const settleChildren = async (): Promise<void> => {
    if (childrenSettled) return;
    childrenSettled = true;
    const pid = child.pid;
    if (pid === undefined) return;
    if (useProcessGroup) {
      // Check the process group unconditionally so direct SIGTERM to Vitest ({ code: 143, signal: null }) still waits for forks workers before removing dir.
      const stopSignal: NodeJS.Signals = receivedSignal ?? exitSignal ?? (exitCode === 130 ? "SIGINT" : "SIGTERM");
      await waitForProcessGroupExit(pid, KILL_WAIT_MS, stopSignal);
    } else if (receivedSignal !== null || exitSignal !== null || win32KillPromise !== undefined || exitCode === 130 || exitCode === 143) {
      await (win32KillPromise ?? killWindowsProcessTree(pid));
    }
  };
  const forwardSignal = (sig: NodeJS.Signals): void => {
    receivedSignal = sig;
    const pid = child.pid;
    if (pid === undefined) return;
    if (useProcessGroup) {
      signalProcessGroup(pid, sig);
      if (escalateTimer === undefined) {
        escalateTimer = setTimeout(() => signalProcessGroup(pid, "SIGKILL"), KILL_WAIT_MS);
        escalateTimer.unref();
      }
    } else {
      win32KillPromise ??= killWindowsProcessTree(pid);
    }
  };
  const onSigInt = (): void => forwardSignal("SIGINT");
  const onSigTerm = (): void => forwardSignal("SIGTERM");
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);
  try {
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit, rejectExit) => {
      child.once("error", rejectExit);
      child.once("close", (code, signal) => resolveExit({ code, signal }));
    });
    exitCode = exit.code;
    exitSignal = exit.signal;
    if (escalateTimer !== undefined) {
      clearTimeout(escalateTimer);
      escalateTimer = undefined;
    }
    await settleChildren();
    const report = sandboxSkipReport(existsSync(log) ? readFileSync(log, "utf8") : "");
    if (report) console.log(report);
    if (receivedSignal === "SIGINT") return 130;
    if (receivedSignal === "SIGTERM") return 143;
    if (exit.code !== null) return exit.code;
    if (exit.signal === "SIGINT") return 130;
    if (exit.signal === "SIGTERM") return 143;
    return 1;
  } finally {
    if (escalateTimer !== undefined) clearTimeout(escalateTimer);
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    await settleChildren();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main(argv: string[]): Promise<number> {
  const { base, dryRun, explain, vitestArgs } = resolveTestRelatedArgs(REPO_ROOT, argv);
  let changed: string[];
  try {
    changed = listChangedFiles(REPO_ROOT, base);
  } catch (error) {
    console.error(`test:related: cannot diff against ${base} (run 'git fetch origin main' or pass --base <ref>): ${String(error)}`);
    return 2;
  }
  if (changed.length === 0) {
    console.log(`test:related: no changes since ${base}`);
    return 0;
  }

  const projects = await loadVitestProjectSpecs(REPO_ROOT);
  const allTestFiles = gitLines(REPO_ROOT, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "*.test.ts", "*.test.tsx"])
    .filter((file) => existsSync(join(REPO_ROOT, file)));
  const result = selectFastLocalTests({ changedFiles: changed, allTestFiles, projects, alwaysRunTests: ALWAYS_RUN_TESTS });

  const concurrency = resolveLocalConcurrency({
    vitestArgs,
    env: process.env,
    cpuCount: availableParallelism(),
    testFileCount: result.testFiles.length,
    maxWorkersCap: TEST_RELATED_LOCAL_MAX_WORKERS,
  });

  const workerNote =
    concurrency.maxWorkers !== undefined
      ? `maxWorkers=${concurrency.maxWorkers} (${concurrency.source})`
      : `workers=${concurrency.source}`;

  console.log(`test:related: ${changed.length} changed since ${base}, ${result.testFiles.length}/${result.totalTestFiles} test files, ${workerNote}`);
  for (const note of result.cloudFallbackNotes) console.log(note);

  if (explain) {
    for (const line of formatFastExplainLines(result)) console.log(line);
  } else if (dryRun) {
    for (const file of result.testFiles) console.log(`  ${file}`);
  }

  if (dryRun) return 0;
  if (result.testFiles.length === 0) return 0;

  return await runVitest(["run", "--passWithNoTests", ...concurrency.extraArgs, ...vitestArgs, ...result.testFiles]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
