// Process shell for the daemon. Fatal errors still attempt a bounded graceful shutdown so Worker children are not orphaned, then exit 1 for the supervisor to restart.
import { createDesktopWindowBridge } from "./desktop-window.ts";
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import { LOCAL_ERRORS } from "../shared/errors.ts";
import {
  DAEMON_LOG_MAX_BYTES,
  FATAL_ERROR_LOG_MAX,
  FATAL_SHUTDOWN_MS,
  LOG_DIR_MODE,
  LOG_FILE_MODE,
  LOG_PREFIX,
  PRODUCT_NAME,
  SHUTDOWN_TOTAL_MS,
} from "../shared/index.ts";
import { resolveHubPaths, type HubPaths } from "../shared/paths.ts";
import { startDaemon, type DaemonOptions, type RunningDaemon } from "./daemon.ts";
import {
  DESKTOP_DIALOG_TOKEN_ENV,
  DESKTOP_DIALOG_URL_ENV,
  createDesktopBridgeFolderPicker,
} from "./pick-folder.ts";
import { stopWithinLimit } from "./shutdown.ts";
import { StartupError } from "./startup-error.ts";
import { DaemonAlreadyRunningError } from "./store/index.ts";
import { loginUrl } from "./ui-server/index.ts";

const DAEMON_LOG_FILE = "daemon.log";

const BROKEN_STDIO_ERROR_CODES = new Set([
  "EPIPE",
  "ECONNRESET",
  "EOF",
  "EBADF",
  "EIO",
  "ENXIO",
  "ERR_STREAM_DESTROYED",
  "ERR_STREAM_WRITE_AFTER_END",
]);

function isBrokenStdioError(error: unknown): boolean {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && BROKEN_STDIO_ERROR_CODES.has(code);
}

const guardedStdioStreams = new WeakMap<object, Set<(error: unknown) => void>>();

function guardStdioStream(
  stream: Pick<NodeJS.WriteStream, "on">,
  onError: (error: unknown) => void,
): () => void {
  let subscribers = guardedStdioStreams.get(stream);
  if (subscribers === undefined) {
    subscribers = new Set();
    // Attach one error listener per process stdio stream so async write EPIPE cannot escalate into uncaughtException.
    stream.on("error", (error: unknown) => {
      for (const notify of subscribers!) notify(error);
    });
    guardedStdioStreams.set(stream, subscribers);
  }
  subscribers.add(onError);
  return () => {
    subscribers.delete(onError);
  };
}

interface ReloadContract {
  reloadExitCode: number;
  supervisedEnv: string;
}

export const DESKTOP_CONTRACT: ReloadContract = JSON.parse(
  readFileSync(new URL("../../apps/desktop/contract.json", import.meta.url), "utf8"),
) as ReloadContract;

const SYSTEMD_INVOCATION_ENV = "INVOCATION_ID";

export function isSupervised(env: Record<string, string | undefined>): boolean {
  return (env[DESKTOP_CONTRACT.supervisedEnv] ?? "") !== "" || (env[SYSTEMD_INVOCATION_ENV] ?? "") !== "";
}

export type FatalErrorOrigin = "uncaughtException" | "unhandledRejection";

function rotateIfTooBig(file: string): void {
  try {
    if (statSync(file).size > DAEMON_LOG_MAX_BYTES) renameSync(file, `${file}.1`);
  } catch {
  }
}

function writeDaemonLog(heading: string, error: unknown, paths: HubPaths): string | null {
  const file = join(paths.logsDir, DAEMON_LOG_FILE);
  try {
    mkdirSync(paths.logsDir, { recursive: true, mode: LOG_DIR_MODE });
    rotateIfTooBig(file);
    const body = typeof error === "string" ? error : inspect(error, { depth: 6 });
    appendFileSync(file, `${new Date().toISOString()} ${LOG_PREFIX} ${heading}：\n${body}\n`, { mode: LOG_FILE_MODE });
    return file;
  } catch {
    return null;
  }
}

export function reportStartupFailure(error: unknown, paths: HubPaths, write: (line: string) => void = (line) => console.error(line)): void {
  if (error instanceof DaemonAlreadyRunningError) {
    write(`${LOG_PREFIX} ${error.message}，不再启动第二个。`);
    return;
  }
  if (error instanceof StartupError) {
    const entry: { text: string; hint?: string } = LOCAL_ERRORS[error.code];
    if (error.cause !== undefined) writeDaemonLog("启动失败", error, paths);
    write(`${LOG_PREFIX} ${entry.text}${error.detail === "" ? "" : `（${error.detail}）`}${entry.hint === undefined ? "" : `。${entry.hint}`}`);
    return;
  }
  const logPath = writeDaemonLog("启动失败", error, paths);
  write(`${LOG_PREFIX} 启动失败了，出了意外的错${logPath === null ? "，日志也没写成。" : `。详情在 ${logPath}`}`);
}

function summarizeError(error: unknown): string {
  try {
    const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    const line = text.split("\n")[0] ?? "";
    return line.length > 200 ? `${line.slice(0, 200)}…` : line;
  } catch {
    return "（错误对象转不成文字）";
  }
}

export function reportFatalError(
  error: unknown,
  origin: FatalErrorOrigin,
  paths: HubPaths,
  write: (line: string) => void = (line) => console.error(line),
): void {
  const heading = origin === "unhandledRejection" ? "未处理的 Promise 拒绝 (unhandledRejection)" : "未捕获异常 (uncaughtException)";
  const logPath = writeDaemonLog(heading, error, paths);
  const detail = inspect(error, { depth: 6 });
  write(`${LOG_PREFIX} ${heading}${logPath === null ? "，日志也没写成" : `（详情在 ${logPath}）`}：\n${detail}`);
}

/** Only an interactive terminal sees the token: redirected stdout lands in log files (desktop shells, service managers, nohup). */
export function startupLoginLine(daemon: Pick<RunningDaemon, "port" | "url" | "paths">, interactive: boolean): string {
  return interactive
    ? `在浏览器里打开：${daemon.url}`
    : `在浏览器里打开：${loginUrl(daemon.port, "<令牌>")}，令牌在 ${daemon.paths.uiTokenFile}`;
}

export async function runDaemonProcess(options: DaemonOptions): Promise<void> {
  const paths = resolveHubPaths(options.env ?? process.env, options.userHome);
  let daemon: RunningDaemon | undefined;
  let stopping = false;
  let fatalSummary: string | undefined; // The fatal line is printed last because the Mac app uses the final stderr line as the crash reason.
  let stderrBroken = false;
  let stdoutBroken = false;
  const unsubscribeStderr = guardStdioStream(process.stderr, (error) => {
    if (isBrokenStdioError(error)) stderrBroken = true;
  });
  const unsubscribeStdout = guardStdioStream(process.stdout, (error) => {
    if (isBrokenStdioError(error)) stdoutBroken = true;
  });
  const safeStderr = (line: string) => {
    if (stderrBroken) return;
    try {
      console.error(line);
    } catch (error) {
      if (isBrokenStdioError(error)) stderrBroken = true;
    }
  };
  const safeStdout = (line: string) => {
    if (stdoutBroken) return;
    try {
      console.log(line);
    } catch (error) {
      if (isBrokenStdioError(error)) stdoutBroken = true;
    }
  };

  const stopThenExit = (limitMs: number, reload = false) => {
    stopping = true;
    void stopWithinLimit(() => daemon!.stop(), limitMs, safeStderr).then((code) => {
      try {
        if (fatalSummary !== undefined) safeStderr(fatalSummary);
        else if (code === 0) safeStderr(`${LOG_PREFIX} ${reload ? "已关闭，交给外壳热重启。" : "已关闭。"}`);
      } finally {
        // A self-reload exits with the reload code even if shutdown fails, so the supervisor restarts immediately instead of treating it as a crash.
        process.exit(fatalSummary !== undefined ? 1 : reload ? DESKTOP_CONTRACT.reloadExitCode : code);
      }
    });
  };
  const launchEnv = options.env ?? process.env;
  const supervised = isSupervised(launchEnv);
  const dialogUrl = launchEnv[DESKTOP_DIALOG_URL_ENV]?.trim() ?? "";
  const dialogToken = launchEnv[DESKTOP_DIALOG_TOKEN_ENV]?.trim() ?? "";
  // Removed right away so daemons started inside Worker shells do not think they are supervised.
  for (const key of [
    DESKTOP_CONTRACT.supervisedEnv,
    SYSTEMD_INVOCATION_ENV,
    DESKTOP_DIALOG_URL_ENV,
    DESKTOP_DIALOG_TOKEN_ENV,
  ]) {
    delete process.env[key];
    if (options.env !== undefined && options.env !== process.env) delete options.env[key];
  }
  const desktopFolderPicker =
    dialogUrl !== "" && dialogToken !== ""
      ? createDesktopBridgeFolderPicker({
          bridgeUrl: dialogUrl,
          bridgeToken: dialogToken,
          homeDir: options.userHome,
        })
      : undefined;
  const onSelfReload = () => {
    if (stopping) return;
    safeStderr(`${LOG_PREFIX} 正在关闭并热重启……`);
    stopThenExit(SHUTDOWN_TOTAL_MS, true);
  };
  let fatalReports = 0;
  let inFatalReport = false;
  const handleFatal = (error: unknown, origin: FatalErrorOrigin) => {
    fatalSummary ??= `${LOG_PREFIX} 因 ${origin} 退出：${summarizeError(error)}`;
    if (!inFatalReport) {
      inFatalReport = true;
      try {
        if (fatalReports < FATAL_ERROR_LOG_MAX) {
          fatalReports++;
          reportFatalError(error, origin, paths, safeStderr);
        } else if (fatalReports === FATAL_ERROR_LOG_MAX) {
          fatalReports++;
          const notice = `关机期间重复致命错误已超过 ${FATAL_ERROR_LOG_MAX} 条，后续不再写入日志。`;
          writeDaemonLog("致命错误日志已截断", notice, paths);
          safeStderr(`${LOG_PREFIX} ${notice}`);
        }
      } catch {
        // Fatal reporting failures must not block bounded shutdown or exit.
      } finally {
        inFatalReport = false;
      }
    }
    if (stopping) return; // Let the bounded shutdown finish instead of exiting mid-way and leaving child processes.
    if (daemon === undefined) {
      safeStderr(fatalSummary);
      process.exit(1);
    }
    safeStderr(`${LOG_PREFIX} 先正常关机再退出（最多 ${FATAL_SHUTDOWN_MS / 1000} 秒）。`);
    stopThenExit(FATAL_SHUTDOWN_MS);
  };
  const onUncaughtException = (error: unknown) => handleFatal(error, "uncaughtException");
  const onUnhandledRejection = (reason: unknown) => handleFatal(reason, "unhandledRejection");
  process.on("uncaughtException", onUncaughtException);
  process.on("unhandledRejection", onUnhandledRejection);

  let signals = 0;
  const onSignal = (signal: NodeJS.Signals) => {
    signals++;
    if (signals > 1) {
      safeStderr(`${LOG_PREFIX} 又收到 ${signal}，不等了，直接退出。`);
      process.exit(1);
    }
    if (stopping) {
      safeStderr(`${LOG_PREFIX} 收到 ${signal}，已经在关机了，等它关完。`);
      return;
    }
    safeStderr(`${LOG_PREFIX} 收到 ${signal}，正在关闭……`);
    stopThenExit(SHUTDOWN_TOTAL_MS);
  };

  try {
    daemon = await startDaemon({
      ...options,
      ...(options.log === undefined ? { log: safeStderr } : {}),
      ...(supervised && options.onSelfReload === undefined ? { onSelfReload } : {}),
      ...(options.onExternalShutdown === undefined ? { onExternalShutdown: () => onSignal("SIGTERM") } : {}),
      desktopWindow: options.desktopWindow ?? createDesktopWindowBridge({ dialogUrl, bridgeToken: dialogToken }),
      ...(desktopFolderPicker !== undefined && options.folderPicker === undefined ? { folderPicker: desktopFolderPicker } : {}),
    });
  } catch (error) {
    process.off("uncaughtException", onUncaughtException);
    process.off("unhandledRejection", onUnhandledRejection);
    reportStartupFailure(error, paths, safeStderr);
    unsubscribeStderr();
    unsubscribeStdout();
    process.exitCode = 1;
    return;
  }
  // Callers treat the login link as readiness and may signal right away; without a listener Node's default action kills the process.
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  safeStdout(`${PRODUCT_NAME} 已启动，数据目录 ${daemon.paths.home}`);
  safeStdout(startupLoginLine(daemon, process.stdout.isTTY === true));
}
