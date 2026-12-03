// Invariant: drives the real compiled fusa-supervisor runner example with SHA-256 runtime manifests and strict graceful shutdown checks.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ENV_WIN_HELPERS } from "../../src/shared/index.ts";
import type { RunningDaemon } from "../e2e/harness.ts";
import { MOCK_LLM_CLI_TURN_TIMEOUT_MS } from "./limits.ts";
import type { SupervisorLaunchOptions } from "./types.ts";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const SUPERVISOR_RUNNER_ENV = "FUSA_SUPERVISOR_RUNNER";
export const SUPERVISOR_SHUTDOWN_BUDGET_MS = 15_000;

export interface SupervisorReadyEvent {
  readonly event: "ready";
  readonly port: number;
  readonly pid: number | null;
  readonly instanceId: string;
  readonly uiToken: string;
  readonly logPath: string;
}

export interface SupervisorStoppedEvent {
  readonly event: "stopped";
  readonly state: string;
  readonly shutdownMs: number;
}

export interface SupervisedDaemonHandle {
  readonly daemon: RunningDaemon;
  readonly ready: SupervisorReadyEvent;
  readonly lastStopped: () => SupervisorStoppedEvent | null;
}

function sha256FileHex(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export function findSupervisorRunnerBinary(explicitPath?: string): string | null {
  const exeName = process.platform === "win32" ? "supervisor-runner.exe" : "supervisor-runner";
  const candidates = [
    explicitPath,
    process.env[SUPERVISOR_RUNNER_ENV],
    join(REPO_ROOT, "apps", "windows", "target", "release", "examples", exeName),
    join(REPO_ROOT, "apps", "windows", "target", "debug", "examples", exeName),
  ];
  for (const candidate of candidates) {
    if (candidate && candidate.trim() !== "" && existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function findWinHelpersDir(explicitDir?: string): string | null {
  const fusaRunName = process.platform === "win32" ? "fusa-run.exe" : "fusa-run";
  const hubName = process.platform === "win32" ? "hub.exe" : "hub";
  const candidates = [
    explicitDir,
    process.env[ENV_WIN_HELPERS],
    join(REPO_ROOT, "apps", "windows", "target", "release"),
    join(REPO_ROOT, "apps", "windows", "target", "debug"),
  ];
  for (const candidate of candidates) {
    if (!candidate || candidate.trim() === "") continue;
    const hasHelpers =
      (existsSync(join(candidate, fusaRunName)) || existsSync(join(candidate, "fusa-run.exe"))) &&
      (existsSync(join(candidate, hubName)) || existsSync(join(candidate, "hub.exe")));
    if (hasHelpers) return candidate;
  }
  return null;
}

export function writeRuntimeManifestFile(options: {
  outputDir: string;
  nodeExePath: string;
  winHelpersDir: string;
  version?: string;
}): string {
  mkdirSync(options.outputDir, { recursive: true });
  const fusaRunPath = existsSync(join(options.winHelpersDir, "fusa-run.exe"))
    ? join(options.winHelpersDir, "fusa-run.exe")
    : join(options.winHelpersDir, "fusa-run");
  const hubPath = existsSync(join(options.winHelpersDir, "hub.exe"))
    ? join(options.winHelpersDir, "hub.exe")
    : join(options.winHelpersDir, "hub");
  const manifest = {
    version: options.version ?? "0.5.0-test",
    nodeVersion: process.version,
    nodeSha256: sha256FileHex(options.nodeExePath),
    fusaRunSha256: sha256FileHex(fusaRunPath),
    hubSha256: sha256FileHex(hubPath),
  };
  const manifestPath = join(options.outputDir, "runtime-manifest.json");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return manifestPath;
}

function readLogTail(logPath: string | null): string {
  if (!logPath || !existsSync(logPath)) return "";
  try {
    return readFileSync(logPath, "utf8");
  } catch {
    return "";
  }
}

export async function spawnSupervisedDaemon(options: {
  appDataDir: string;
  hubHomeDir: string;
  env: Record<string, string>;
  nodeExePath?: string;
  daemonRootDir?: string;
  port?: number;
  supervisor?: SupervisorLaunchOptions;
  timeoutMs?: number;
}): Promise<SupervisedDaemonHandle> {
  const runnerPath = findSupervisorRunnerBinary(options.supervisor?.runnerPath);
  if (!runnerPath) {
    throw new Error(
      `fusa-supervisor runner binary not found (checked ${SUPERVISOR_RUNNER_ENV} and apps/windows/target/*/examples/supervisor-runner)`,
    );
  }
  const winHelpersDir = findWinHelpersDir(options.supervisor?.winHelpersDir);
  if (!winHelpersDir) {
    throw new Error(
      `Windows helper directory containing fusa-run and hub not found (checked ${ENV_WIN_HELPERS} and apps/windows/target/*)`,
    );
  }
  const nodeExePath = options.nodeExePath ?? process.execPath;
  const daemonRootDir = options.daemonRootDir ?? REPO_ROOT;

  let manifestPath: string | null;
  if (options.supervisor?.manifestPath === null) {
    manifestPath = null;
  } else if (options.supervisor?.manifestPath !== undefined) {
    manifestPath = options.supervisor.manifestPath;
  } else {
    manifestPath = writeRuntimeManifestFile({
      outputDir: dirname(options.appDataDir),
      nodeExePath,
      winHelpersDir,
    });
  }

  const args: string[] = [
    "--app-data-dir",
    options.appDataDir,
    "--hub-home-dir",
    options.hubHomeDir,
    "--node-exe",
    nodeExePath,
    "--daemon-root",
    daemonRootDir,
    "--win-helpers-dir",
    winHelpersDir,
    "--port",
    String(options.port ?? 0),
  ];
  if (manifestPath !== null) {
    args.push("--manifest", manifestPath);
  }
  for (const [key, value] of Object.entries(options.supervisor?.extraEnvs ?? {})) {
    args.push("--env", `${key}=${value}`);
  }

  const childEnv: Record<string, string> = { ...options.env };
  delete childEnv[ENV_WIN_HELPERS];
  delete childEnv.AGENT_HUB_HOME;
  delete childEnv.AGENT_HUB_PORT;

  const child: ChildProcess = spawn(runnerPath, args, {
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  let stdoutAll = "";
  let stderrAll = "";
  let lineBuffer = "";
  let stoppedEvent: SupervisorStoppedEvent | null = null;
  const lineListeners = new Set<(line: string) => void>();

  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    stdoutAll += chunk;
    lineBuffer += chunk;
    for (;;) {
      const nl = lineBuffer.indexOf("\n");
      if (nl < 0) break;
      const line = lineBuffer.slice(0, nl).trim();
      lineBuffer = lineBuffer.slice(nl + 1);
      if (line === "") continue;
      try {
        const parsed = JSON.parse(line) as { event?: string; state?: string; shutdownMs?: number };
        if (parsed.event === "stopped" && typeof parsed.state === "string" && typeof parsed.shutdownMs === "number") {
          stoppedEvent = { event: "stopped", state: parsed.state, shutdownMs: parsed.shutdownMs };
        }
      } catch {
      }
      for (const listener of [...lineListeners]) listener(line);
    }
  });
  child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
    stderrAll += chunk;
  });

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });

  const timeoutMs = options.timeoutMs ?? MOCK_LLM_CLI_TURN_TIMEOUT_MS;
  const ready = await new Promise<SupervisorReadyEvent>((resolve, reject) => {
    const timer = setTimeout(() => {
      lineListeners.delete(onLine);
      reject(new Error(`Timed out waiting for supervisor-runner ready event. stderr:\n${stderrAll}`));
    }, timeoutMs);
    timer.unref?.();

    const onLine = (line: string) => {
      try {
        const parsed = JSON.parse(line) as Partial<SupervisorReadyEvent>;
        if (
          parsed.event === "ready" &&
          typeof parsed.port === "number" &&
          typeof parsed.instanceId === "string" &&
          typeof parsed.uiToken === "string" &&
          typeof parsed.logPath === "string"
        ) {
          clearTimeout(timer);
          lineListeners.delete(onLine);
          resolve({
            event: "ready",
            port: parsed.port,
            pid: typeof parsed.pid === "number" ? parsed.pid : null,
            instanceId: parsed.instanceId,
            uiToken: parsed.uiToken,
            logPath: parsed.logPath,
          });
        }
      } catch {
      }
    };

    lineListeners.add(onLine);
    void exited.then(({ code, signal }) => {
      clearTimeout(timer);
      lineListeners.delete(onLine);
      const daemonLog = readLogTail(join(options.hubHomeDir, "state", "logs", "daemon.log"));
      const daemonSection = daemonLog ? `\n--- daemon.log ---\n${daemonLog}` : "";
      reject(
        new Error(
          `supervisor-runner exited before ready (code=${String(code)}, signal=${String(signal)}). stderr:\n${stderrAll}\nstdout:\n${stdoutAll}${daemonSection}`,
        ),
      );
    });
  }).catch(async (error: unknown) => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
    throw error;
  });

  const terminate = async (): Promise<{ code: number | null; signal: NodeJS.Signals | null }> => {
    if (child.exitCode === null && child.signalCode === null) {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.write(`${JSON.stringify({ cmd: "shutdown" })}\n`);
        child.stdin.end();
      }
      const timeout = new Promise<"timeout">((resolve) =>
        setTimeout(resolve, SUPERVISOR_SHUTDOWN_BUDGET_MS, "timeout").unref(),
      );
      const outcome = await Promise.race([exited, timeout]);
      if (outcome === "timeout") {
        child.kill("SIGKILL");
        await exited;
        throw new Error(
          `supervisor-runner did not complete graceful shutdown within ${SUPERVISOR_SHUTDOWN_BUDGET_MS}ms. stderr:\n${stderrAll}\nlog:\n${readLogTail(ready.logPath)}`,
        );
      }
      if (outcome.code !== 0) {
        throw new Error(
          `supervisor-runner exited with code ${String(outcome.code)} during shutdown. stderr:\n${stderrAll}\nlog:\n${readLogTail(ready.logPath)}`,
        );
      }
      if (stoppedEvent === null || stoppedEvent.state !== "Stopped") {
        throw new Error(
          `supervisor-runner did not report Stopped event (got ${JSON.stringify(stoppedEvent)}). stderr:\n${stderrAll}`,
        );
      }
      if (stoppedEvent.shutdownMs >= SUPERVISOR_SHUTDOWN_BUDGET_MS) {
        throw new Error(
          `supervisor-runner graceful shutdown took ${stoppedEvent.shutdownMs}ms (>= ${SUPERVISOR_SHUTDOWN_BUDGET_MS}ms)`,
        );
      }
      return outcome;
    }
    return exited;
  };

  return {
    daemon: {
      child,
      port: ready.port,
      token: ready.uiToken,
      stdout: () => stdoutAll,
      stderr: () => `${stderrAll}\n${readLogTail(ready.logPath)}`,
      terminate,
      exited,
    },
    ready,
    lastStopped: () => stoppedEvent,
  };
}
