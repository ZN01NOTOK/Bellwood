import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const WIN_RENAME_RETRY_DELAYS_MS = [5, 15, 35, 75, 150] as const;
const TRANSIENT_FS_CODES = new Set(["ENOENT", "EPERM", "EACCES", "EBUSY"]);
const STRICT_POSITIVE_INT = /^[1-9]\d*$/;

export interface WriteAtomicOptions {
  platform?: NodeJS.Platform;
  delaysMs?: readonly number[];
  renameImpl?: (src: string, dst: string) => void;
}

export interface WaitForPidFileOptions {
  timeout?: number;
  interval?: number;
  excludePid?: number;
}

export interface WaitForJsonFileOptions {
  timeout?: number;
  interval?: number;
}

function isRetryableRenameCode(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

function isTransientReadError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && TRANSIENT_FS_CODES.has(code);
}

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function parseValidPid(raw: string): number | null {
  const trimmed = raw.trim();
  if (!STRICT_POSITIVE_INT.test(trimmed)) return null;
  const pid = Number(trimmed);
  return Number.isSafeInteger(pid) && pid > 1 ? pid : null;
}

export function writeFileAtomicSync(targetPath: string, content: string, options?: WriteAtomicOptions): void {
  const platform = options?.platform ?? process.platform;
  const delays = platform === "win32" ? (options?.delaysMs ?? WIN_RENAME_RETRY_DELAYS_MS) : [];
  const doRename = options?.renameImpl ?? renameSync;
  const tmpPath = join(
    dirname(targetPath),
    `.${basename(targetPath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  writeFileSync(tmpPath, content, "utf8");
  for (let attempt = 0; ; attempt += 1) {
    try {
      doRename(tmpPath, targetPath);
      return;
    } catch (error) {
      if (attempt >= delays.length || !isRetryableRenameCode(error)) {
        try {
          unlinkSync(tmpPath);
        } catch {
        }
        throw error;
      }
      sleepSyncMs(delays[attempt]!);
    }
  }
}

export function writePidFileSync(pidFile: string, pid: number = process.pid, options?: WriteAtomicOptions): void {
  writeFileAtomicSync(pidFile, `${pid}\n`, options);
}

// Uses getBuiltinModule so the snippet runs unchanged in both CJS and ESM child scripts without altering fake-cli-shim's require() detection.
export function buildAtomicWriteSnippet(targetExpr: string, contentExpr: string): string {
  return `(() => {
  const _fs = process.getBuiltinModule("node:fs");
  const _path = process.getBuiltinModule("node:path");
  const _crypto = process.getBuiltinModule("node:crypto");
  const _target = ${targetExpr};
  const _tmp = _path.join(_path.dirname(_target), "." + _path.basename(_target) + "." + process.pid + "." + _crypto.randomBytes(6).toString("hex") + ".tmp");
  _fs.writeFileSync(_tmp, ${contentExpr}, "utf8");
  const _delays = process.platform === "win32" ? [5, 15, 35, 75, 150] : [];
  for (let _i = 0; ; _i += 1) {
    try {
      _fs.renameSync(_tmp, _target);
      break;
    } catch (_err) {
      const _code = _err && _err.code;
      if (_i >= _delays.length || (_code !== "EPERM" && _code !== "EACCES" && _code !== "EBUSY")) {
        try { _fs.unlinkSync(_tmp); } catch {}
        throw _err;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, _delays[_i]);
    }
  }
})();`;
}

export function buildWritePidFileSnippet(pidFile: string, pidExpr = "process.pid"): string {
  return buildAtomicWriteSnippet(JSON.stringify(pidFile), `\`\${${pidExpr}}\\n\``);
}

export function tryReadPidFile(pidFile: string): number | null {
  try {
    return parseValidPid(readFileSync(pidFile, "utf8"));
  } catch (error) {
    if (isTransientReadError(error)) return null;
    throw error;
  }
}

export function readPidFile(pidFile: string): number {
  const raw = readFileSync(pidFile, "utf8").trim();
  const pid = parseValidPid(raw);
  if (pid === null) {
    throw new Error(`Expected valid PID in ${pidFile}, got ${JSON.stringify(raw)}`);
  }
  return pid;
}

function describeObservedFile(filePath: string): string {
  try {
    return JSON.stringify(readFileSync(filePath, "utf8"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code ? `<${code}>` : `<${String(error)}>`;
  }
}

export async function waitForPidFile(pidFile: string, options?: WaitForPidFileOptions): Promise<number> {
  const timeout = options?.timeout ?? 10_000;
  const interval = options?.interval ?? 15;
  const deadline = performance.now() + timeout;
  for (;;) {
    const pid = tryReadPidFile(pidFile);
    if (pid !== null && (options?.excludePid === undefined || pid !== options.excludePid)) {
      return pid;
    }
    if (performance.now() >= deadline) {
      throw new Error(
        `Timed out after ${timeout}ms waiting for valid PID in ${pidFile} (observed ${describeObservedFile(pidFile)})`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

export async function waitForJsonFile<T>(filePath: string, options?: WaitForJsonFileOptions): Promise<T> {
  const timeout = options?.timeout ?? 10_000;
  const interval = options?.interval ?? 15;
  const deadline = performance.now() + timeout;
  for (;;) {
    try {
      const raw = readFileSync(filePath, "utf8").trim();
      if (raw !== "") {
        return JSON.parse(raw) as T;
      }
    } catch (error) {
      if (!(error instanceof SyntaxError) && !isTransientReadError(error)) {
        throw error;
      }
    }
    if (performance.now() >= deadline) {
      throw new Error(
        `Timed out after ${timeout}ms waiting for valid JSON in ${filePath} (observed ${describeObservedFile(filePath)})`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}
