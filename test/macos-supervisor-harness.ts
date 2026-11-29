import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { forceKill } from "../src/daemon/driver/process.ts";
import { spawnOwnedProcess } from "../src/daemon/platform/index.ts";

export const MACOS_SUPERVISOR_TEST_TIMEOUT_MS = 120_000;
export const MACOS_SUPERVISOR_FAST_CRASH_BACKOFF_MS = [100, 200, 400, 800, 200, 200] as const;

export interface DesktopContractShape {
  product: string;
  protocolVersion: number;
  defaultPort: number;
  statusPath: string;
  healthPath: string;
  shutdownTransport: string;
  shutdownPath: string;
  daemonEntryRelativePath: string;
  probeTimeoutMs: number;
  pollIntervalMs: number;
  startupBudgetMs: number;
  stopGraceMs: number;
  crashBackoffMs: number[];
  crashWindowMs: number;
  maxCrashesInWindow: number;
  reloadExitCode: number;
  supervisedEnv: string;
  logRelativePath: string;
  logMaxBytes: number;
  logRotatedFiles: number;
  stderrTailMaxBytes: number;
  stderrSummaryMaxLines: number;
  menuReasonMaxChars: number;
  menuActions: string[];
}

export interface SupervisorContractOverrides {
  crashBackoffMs?: readonly number[];
  pollIntervalMs?: number;
  startupBudgetMs?: number;
}

export interface SupervisorHarnessResult {
  pid1: number;
  pid2: number;
  pid3: number;
  crashedPids: number[];
  restartingSummaryAfterKill9: string;
  crashTitleAfterKill9: string;
  runningSummaryAfterAutoRestart: string;
  crashVisibleAfterAutoRestart: boolean;
  crashCountAfterManualRestart: number;
  crashTitleAfterManualRestart: string;
  pidAfterFailed: number | null;
  failedSummaryTitle: string;
  failedButtonTitle: string;
  failedLastCrashTitle: string;
}

export interface SupervisorHarnessRunOptions {
  binPath: string;
  args: readonly string[];
  env: Record<string, string | undefined>;
  contractPath: string;
  signal?: AbortSignal;
  registerCleanup?: (cleanup: () => Promise<void>) => void;
}

export function writeFastSupervisorContract(dir: string, overrides: SupervisorContractOverrides = {}): string {
  const contract: DesktopContractShape = JSON.parse(readFileSync(new URL("../apps/desktop/contract.json", import.meta.url), "utf8"));
  const { crashBackoffMs = MACOS_SUPERVISOR_FAST_CRASH_BACKOFF_MS, pollIntervalMs = contract.pollIntervalMs,
    startupBudgetMs = contract.startupBudgetMs } = overrides;
  if (!crashBackoffMs.length || [...crashBackoffMs, pollIntervalMs, startupBudgetMs].some(ms => !Number.isFinite(ms) || ms <= 0)) {
    throw new RangeError("Supervisor timing overrides must contain positive finite durations");
  }
  const file = join(dir, "test-contract.json");
  writeFileSync(file, JSON.stringify({ ...contract, crashBackoffMs, pollIntervalMs, startupBudgetMs }));
  return file;
}

export function buildSupervisorHarnessSwiftSource(): string {
  return readFileSync(new URL("./macos-supervisor-main.swift", import.meta.url), "utf8");
}

export async function runTrackedSupervisorHarness(options: SupervisorHarnessRunOptions): Promise<SupervisorHarnessResult> {
  const { signal } = options;
  signal?.throwIfAborted();
  const { child } = spawnOwnedProcess(options.binPath, options.args, {
    env: { ...options.env, AGENT_HUB_DESKTOP_CONTRACT: options.contractPath },
    stdio: ["pipe", "pipe", "pipe"],
    allowMissingHelperFallback: true,
  });
  let output = "";
  let diagnostic = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { diagnostic += chunk; });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const abort = () => { void forceKill(child); };
  signal?.addEventListener("abort", abort, { once: true });
  options.registerCleanup?.(async () => {
    await forceKill(child);
    await closed.catch(() => {});
  });
  try {
    const code = await closed;
    signal?.throwIfAborted();
    if (code !== 0) throw new Error(`Supervisor harness exited ${code}: ${diagnostic}`);
    const json = output.split("\n").find(line => line.startsWith("{"));
    if (!json) throw new Error(`Supervisor harness returned no result: ${diagnostic}`);
    return JSON.parse(json) as SupervisorHarnessResult;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}
