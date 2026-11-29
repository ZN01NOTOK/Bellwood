import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeExecutableNodeScript } from "../../test/fake-cli-shim.ts";
import {
  MACOS_SUPERVISOR_FAST_CRASH_BACKOFF_MS,
  MACOS_SUPERVISOR_TEST_TIMEOUT_MS,
  buildSupervisorHarnessSwiftSource,
  runTrackedSupervisorHarness,
  writeFastSupervisorContract,
  type DesktopContractShape,
  type SupervisorHarnessResult,
} from "../../test/macos-supervisor-harness.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

describe("macOS supervisor harness acceptance tests (fail before implementation)", () => {
  const dirs: string[] = [];
  const makeDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "bellwood-sup-harness-acc-"));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("S1a: writeFastSupervisorContract merges fast backoff onto apps/desktop/contract.json and rejects malformed overrides", () => {
    const dir = makeDir();
    const prod = JSON.parse(readFileSync(join(REPO_ROOT, "apps/desktop/contract.json"), "utf8")) as DesktopContractShape;
    const contractPath = writeFastSupervisorContract(dir);
    expect(existsSync(contractPath)).toBe(true);

    const written = JSON.parse(readFileSync(contractPath, "utf8")) as DesktopContractShape;
    expect(written.crashBackoffMs).toEqual([...MACOS_SUPERVISOR_FAST_CRASH_BACKOFF_MS]);
    expect(written.product).toBe(prod.product);
    expect(written.protocolVersion).toBe(prod.protocolVersion);
    expect(written.maxCrashesInWindow).toBe(prod.maxCrashesInWindow);
    expect(written.crashWindowMs).toBe(prod.crashWindowMs);
    expect(written.reloadExitCode).toBe(prod.reloadExitCode);
    expect(written.supervisedEnv).toBe(prod.supervisedEnv);
    expect(written.logMaxBytes).toBe(prod.logMaxBytes);

    expect(() => writeFastSupervisorContract(dir, { crashBackoffMs: [] })).toThrow(RangeError);
    expect(() => writeFastSupervisorContract(dir, { crashBackoffMs: [100, 0] })).toThrow(RangeError);
    expect(() => writeFastSupervisorContract(dir, { crashBackoffMs: [Number.NaN] })).toThrow(RangeError);
    expect(() => writeFastSupervisorContract(dir, { pollIntervalMs: -5 })).toThrow(RangeError);
    expect(() => writeFastSupervisorContract(dir, { startupBudgetMs: 0 })).toThrow(RangeError);
  });

  it("S1b: buildSupervisorHarnessSwiftSource captures .restarting(1) menu-bar titles inside supervisor.onStateChange", () => {
    const swift = buildSupervisorHarnessSwiftSource();
    expect(swift).toContain("supervisor.onStateChange = {");
    const callbackStart = swift.indexOf("supervisor.onStateChange = {");
    const callbackEnd = swift.indexOf("var startedOk", callbackStart);
    expect(callbackStart).toBeGreaterThan(-1);
    expect(callbackEnd).toBeGreaterThan(callbackStart);
    const callbackBody = swift.slice(callbackStart, callbackEnd);
    expect(callbackBody).toContain("restartingSummaryAfterKill9");
    expect(callbackBody).toContain("crashTitleAfterKill9");
    expect(callbackBody).toContain("statusBar.currentSummaryTitle");
    expect(callbackBody).toContain("statusBar.currentLastCrashTitle");
  });

  it("S1c: runTrackedSupervisorHarness injects AGENT_HUB_DESKTOP_CONTRACT, parses JSON output, and reaps aborted children", async () => {
    const dir = makeDir();
    const contractPath = writeFastSupervisorContract(dir);
    const sample: SupervisorHarnessResult = {
      pid1: 101,
      pid2: 102,
      pid3: 103,
      crashedPids: [101, 103, 104, 105, 106, 107],
      restartingSummaryAfterKill9: "Daemon exited unexpectedly",
      crashTitleAfterKill9: "Last crash 12:00:00: signal 9 (SIGKILL)",
      runningSummaryAfterAutoRestart: "Daemon running",
      crashVisibleAfterAutoRestart: true,
      crashCountAfterManualRestart: 0,
      crashTitleAfterManualRestart: "Last crash 12:00:00: signal 9 (SIGKILL)",
      pidAfterFailed: null,
      failedSummaryTitle: "Daemon stopped after 5 crashes",
      failedButtonTitle: " !",
      failedLastCrashTitle: "Last crash 12:00:01: exit code 1 (Fatal: simulated database corruption)",
    };
    const okBin = writeExecutableNodeScript(
      join(dir, "fake-harness-ok"),
      `if (process.env.AGENT_HUB_DESKTOP_CONTRACT !== ${JSON.stringify(contractPath)}) {
        console.error("missing contract env:", process.env.AGENT_HUB_DESKTOP_CONTRACT);
        process.exit(2);
      }
      console.log("diag line");
      console.log(${JSON.stringify(JSON.stringify(sample))});`,
    );
    const cleanups: Array<() => Promise<void>> = [];
    const parsed = await runTrackedSupervisorHarness({
      binPath: okBin,
      args: ["a", "b", "c"],
      env: { PATH: process.env.PATH },
      contractPath,
      registerCleanup: (fn) => cleanups.push(fn),
    });
    expect(parsed).toEqual(sample);
    expect(cleanups).toHaveLength(1);
    await cleanups[0]!();

    const pidFile = join(dir, "hung.pid");
    const hungBin = writeExecutableNodeScript(
      join(dir, "fake-harness-hung"),
      `const fs = require("node:fs");
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      process.stdin.resume();`,
    );
    const ac = new AbortController();
    const hungPromise = runTrackedSupervisorHarness({
      binPath: hungBin,
      args: [],
      env: { PATH: process.env.PATH },
      contractPath,
      signal: ac.signal,
    });
    let childPid = 0;
    while (!existsSync(pidFile) || readFileSync(pidFile, "utf8").trim() === "") {
      await new Promise((r) => setImmediate(r));
    }
    childPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(childPid).toBeGreaterThan(0);
    ac.abort();
    await expect(hungPromise).rejects.toThrow();
    expect(() => process.kill(childPid, 0)).toThrow();
  });

  it("S1d: src/daemon/entry.test.ts wires the fast-contract tracked harness and uses MACOS_SUPERVISOR_TEST_TIMEOUT_MS", () => {
    const entryTest = readFileSync(join(REPO_ROOT, "src/daemon/entry.test.ts"), "utf8");
    expect(MACOS_SUPERVISOR_TEST_TIMEOUT_MS).toBeGreaterThanOrEqual(120_000);
    expect(entryTest).toContain("writeFastSupervisorContract");
    expect(entryTest).toContain("buildSupervisorHarnessSwiftSource");
    expect(entryTest).toContain("runTrackedSupervisorHarness");
    expect(entryTest).toContain("MACOS_SUPERVISOR_TEST_TIMEOUT_MS");
    expect(entryTest).not.toMatch(/60_000,\s*\n\s*\);\s*\n\}\);/);
  });
});

describe("Unchanged-rule regression tests for macOS supervisor contract (must pass before and after implementation)", () => {
  it("R1: apps/desktop/contract.json keeps production crash backoff and DaemonSupervisor.swift honors AGENT_HUB_DESKTOP_CONTRACT", () => {
    const prod = JSON.parse(readFileSync(join(REPO_ROOT, "apps/desktop/contract.json"), "utf8")) as DesktopContractShape;
    expect(prod.crashBackoffMs).toEqual([1000, 2000, 4000, 8000, 16000, 30000]);
    expect(prod.crashWindowMs).toBe(60_000);
    expect(prod.maxCrashesInWindow).toBe(5);
    const swift = readFileSync(join(REPO_ROOT, "apps/macos/DaemonSupervisor.swift"), "utf8");
    expect(swift).toContain('environment["AGENT_HUB_DESKTOP_CONTRACT"]');
  });
});
