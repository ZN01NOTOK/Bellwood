import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { sandboxAllowsNestedSandbox } from "../../../test/sandbox-probes.ts";
import { TRIGGERS_RUNNING_PROCS_MAX } from "../../shared/limits.ts";
import { isAlive } from "../driver/process.ts";
import { osSandboxAvailable } from "../driver/write-scope.ts";
import * as platform from "../platform/index.ts";
import { createProcessLedger, installProcessLedger, readLedgerFile } from "../process-ledger.ts";
import { createCheckLauncher } from "./check-process.ts";
import { createCheckRunner } from "./check.ts";
import { createTriggerLauncher } from "./launch.ts";
import { createTriggerRunner, type ActiveTrigger } from "./runner.ts";
import * as sandbox from "./sandbox.ts";

const residents = Array.from({ length: TRIGGERS_RUNNING_PROCS_MAX }, (_, i): ActiveTrigger => ({
  id: i + 1, revision: 1, pmId: 1, name: "resident", body: "body", command: 'touch "$TMPDIR/ready" && exec sleep 60',
  graphId: null, workerId: null, once: false, expiresAt: null, nextFireAt: null, lastFireAt: null, maxPerHour: 12,
}));

async function exerciseCapacity(kernel: boolean) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "check-capacity-")));
  const cwd = join(root, "project");
  const dataDir = join(root, "data");
  const stateDir = join(dataDir, "state");
  mkdirSync(cwd);
  mkdirSync(stateDir, { recursive: true });
  const options: sandbox.TriggerLaunchOptions = {
    dataDir, stateDir, tagNonce: "test", homeDir: root, baseEnv: { SHELL: "/bin/sh", HOME: root, PATH: "/usr/bin:/bin" },
  };
  if (!kernel) {
    options.sandboxAvailable = () => true;
    vi.spyOn(sandbox, "triggerSandboxLaunch").mockImplementation(async (_, job) => ({ command: "/bin/sh", args: ["-c", job.command] }));
  }
  const spawned = vi.spyOn(platform, "spawnOwnedProcess");
  const dirs = () => spawned.mock.calls.map((call) => call[2]!.env!.TMPDIR!);
  const file = join(stateDir, "children.json");
  const ledger = createProcessLedger({ file });
  const uninstall = installProcessLedger(ledger);
  const old = createTriggerRunner({
    load: () => residents, commit: vi.fn(), cwdOf: () => cwd, isTargetBusy: () => false, hasPendingMessage: () => false,
    run: createTriggerLauncher(options),
  });
  const checks = createCheckRunner({
    current: () => ({ revision: 1, cwd, command: 'read -r input && touch "$TMPDIR/ready" && exec sleep 60', expiresAt: null }),
    run: createCheckLauncher(options),
  });
  const waitForCount = async (count: number) => {
    await vi.waitFor(() => {
      expect(ledger.size).toBe(count);
      expect(dirs().filter((dir) => existsSync(join(dir, "ready")))).toHaveLength(count);
    }, { timeout: 5000 });
  };
  try {
    old.start();
    await waitForCount(8);
    const original = readLedgerFile(file);
    expect(original).toHaveLength(8);
    const run = (pmId: number) => checks.enqueue({
      triggerId: 8 + pmId, revision: 1, pmId, kind: "report", sourceId: String(pmId),
    }, {
      event: { kind: "report", workerId: pmId, role: null, status: "done", messageId: pmId, groupId: null, prUrl: null, reportedCommit: null },
      history: null,
    });
    const first = run(1);
    const other = run(2);
    await waitForCount(10);
    const all = readLedgerFile(file);
    const ids = new Set([...old.runningIds(), ...checks.runningIds()]);
    expect(ids.size).toBe(10);
    expect(new Set(all.map((row) => row.purpose))).toEqual(new Set([...ids].map((id) => `trigger:${id}`)));
    expect(all.every((row) => isAlive(row.pid))).toBe(true);
    await checks.cancel((key) => key.pmId === 1);
    expect((await first).result.result).toBe("cancelled");
    await waitForCount(9);
    expect(checks.runningIds()).toEqual(new Set([10]));
    await checks.stop();
    expect((await other).result.result).toBe("cancelled");
    await waitForCount(8);
    expect(readLedgerFile(file)).toEqual(original);
    expect(original.every((row) => isAlive(row.pid))).toBe(true);
    await old.close();
    await waitForCount(0);
    expect(readLedgerFile(file)).toEqual([]);
    expect(all.some((row) => isAlive(row.pid))).toBe(false);
    expect(dirs().some((dir) => existsSync(dir))).toBe(false);
  } finally {
    await Promise.all([checks.stop(), old.close()]);
    uninstall();
    await ledger.shutdown();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  }
}

it.skipIf(process.platform === "win32")("tracks checks alongside eight resident processes until each runner stops", () => exerciseCapacity(false), 20000);

const posix = (process.platform === "darwin" && sandboxAllowsNestedSandbox()) || (process.platform === "linux" && osSandboxAvailable("linux"));
it.runIf(posix)("isolates checks alongside eight resident processes in the kernel sandbox", () => exerciseCapacity(true), 20000);
