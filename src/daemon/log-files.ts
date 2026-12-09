import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { LOG_DIR_MODE, LOG_FILE_MODE } from "../shared/index.ts";

const SCAN_CHUNK_BYTES = 64 * 1024;

/** Creates the logs tree owner-only and repairs files, rotations, and directories older builds left world-readable; every log writer goes through here. Returns per-path failures. */
export function restrictLogsToOwner(logsDir: string, platform: NodeJS.Platform = process.platform): string[] {
  try {
    mkdirSync(logsDir, { recursive: true, mode: LOG_DIR_MODE });
  } catch (error) {
    return [`${logsDir}: ${errorText(error)}`];
  }
  // Windows log files inherit the protected state-dir ACL instead of POSIX modes.
  if (platform === "win32") return [];
  const failures: string[] = [];
  restrictTree(logsDir, failures);
  return failures;
}

function restrictTree(dir: string, failures: string[]): void {
  try {
    // chmod follows links, so a symlinked logs root would retarget the mode change at whatever it points to.
    if (lstatSync(dir).isSymbolicLink()) {
      failures.push(`${dir}: symlink, left unchanged`);
      return;
    }
    tighten(dir, LOG_DIR_MODE);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) restrictTree(path, failures);
      else if (entry.isFile()) {
        try {
          tighten(path, LOG_FILE_MODE);
        } catch (error) {
          failures.push(`${path}: ${errorText(error)}`);
        }
      }
    }
  } catch (error) {
    failures.push(`${dir}: ${errorText(error)}`);
  }
}

function tighten(path: string, mode: number): void {
  if ((lstatSync(path).mode & 0o777) !== mode) chmodSync(path, mode);
}

/** True when a top-level log file (including rotations) holds the secret, such as a login link an older build printed to stdout. */
export function logsContainSecret(logsDir: string, secret: string): boolean {
  const needle = Buffer.from(secret, "utf8");
  if (needle.length === 0) return false;
  let entries;
  try {
    entries = readdirSync(logsDir, { withFileTypes: true });
  } catch {
    return false;
  }
  return entries.some((entry) => entry.isFile() && fileContains(join(logsDir, entry.name), needle));
}

function fileContains(file: string, needle: Buffer): boolean {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return false;
  }
  try {
    const overlap = needle.length - 1;
    const buf = Buffer.alloc(SCAN_CHUNK_BYTES + overlap);
    let carried = 0;
    for (;;) {
      const read = readSync(fd, buf, carried, SCAN_CHUNK_BYTES, null);
      if (read === 0) return false;
      const filled = carried + read;
      if (buf.subarray(0, filled).includes(needle)) return true;
      carried = Math.min(overlap, filled);
      buf.copy(buf, 0, filled - carried, filled);
    }
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
