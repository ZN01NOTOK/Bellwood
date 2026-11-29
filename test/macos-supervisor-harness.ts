// Invariant: fast test contracts derive from apps/desktop/contract.json without relaxing non-timing invariants, and every spawned harness child is terminated before cleanup.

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

/**
 * Precondition: dir exists and any provided overrides contain positive finite numbers (and a non-empty crashBackoffMs array).
 * Postcondition: writes test-contract.json in dir merging overrides onto apps/desktop/contract.json and returns its path.
 * Throws RangeError when an override is empty, non-finite, or non-positive.
 */
export function writeFastSupervisorContract(dir: string, overrides?: SupervisorContractOverrides): string {
  void dir;
  void overrides;
  throw new Error("Not implemented");
}

/**
 * Precondition: compiled alongside apps/macos/DaemonSupervisor.swift and apps/macos/StatusBarController.swift.
 * Postcondition: returns Swift source that captures .restarting(attempt: 1) menu-bar titles directly inside supervisor.onStateChange and prints one JSON result line.
 */
export function buildSupervisorHarnessSwiftSource(): string {
  throw new Error("Not implemented");
}

/**
 * Precondition: options.binPath is an executable compiled from buildSupervisorHarnessSwiftSource() and options.contractPath exists.
 * Postcondition: spawns the harness with AGENT_HUB_DESKTOP_CONTRACT set, terminates its process tree on abort or registered cleanup before resolving, and parses the JSON output line on exit 0.
 */
export function runTrackedSupervisorHarness(options: SupervisorHarnessRunOptions): Promise<SupervisorHarnessResult> {
  void options;
  throw new Error("Not implemented");
}
