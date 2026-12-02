import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";

const SHORT_TMP_MAX_BYTES = 40;
const OWNER_ID_HEX_CHARS = 10;

export function realpathOrSelf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/** Returns a realpath-resolved temp root short enough for macOS Unix socket path limits. */
export function shortOsTmpRoot(options?: { platform?: NodeJS.Platform; osTmpDir?: string }): string {
  const platform = options?.platform ?? process.platform;
  const raw = options?.osTmpDir ?? tmpdir();
  if (platform === "win32") return realpathOrSelf(raw);
  if (Buffer.byteLength(raw) > SHORT_TMP_MAX_BYTES && existsSync("/tmp")) {
    return realpathOrSelf("/tmp");
  }
  return realpathOrSelf(raw);
}

/** Returns a short stable id derived from the state directory's real path so restarts keep the same prefix. */
export function dataDirOwnerId(stateDir: string): string {
  return createHash("sha256").update(realpathOrSelf(stateDir)).digest("hex").slice(0, OWNER_ID_HEX_CHARS);
}
