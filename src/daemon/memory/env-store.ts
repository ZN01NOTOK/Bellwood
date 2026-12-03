import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { LedgerRequestError } from "../../shared/ledger.ts";
import { MEMORY_ENV_MAX_BYTES, MEMORY_ENV_REDACT_MIN_CHARS } from "../../shared/limits.ts";
import type { MemoryEnvEntry, MemoryOwner } from "../../shared/memory.ts";
import {
  checkMemoryEnvEntries,
  checkMemoryEnvKey,
  formatMemoryEnvFile,
  parseMemoryEnvFile,
} from "../../shared/memory-env.ts";
import { pmEnvFilePath, roleEnvFilePath } from "../../shared/paths.ts";
import { normalizePathForComparison, renameSyncWithWindowsRetry } from "../platform/index.ts";

export { checkMemoryEnvEntries, checkMemoryEnvKey, formatMemoryEnvFile, parseMemoryEnvFile };

export interface MemoryEnvStoreRoots {
  readonly pmEnvDir: string;
  readonly roleEnvDir?: string;
}

export interface MemoryEnvStore {
  filePath(owner: MemoryOwner): string;
  listKeys(owner: MemoryOwner): string[];
  readEntries(owner: MemoryOwner): MemoryEnvEntry[];
  readMap(owner: MemoryOwner): Record<string, string>;
  writeEntries(owner: MemoryOwner, entries: readonly MemoryEnvEntry[]): MemoryEnvEntry[];
  deleteOwner(owner: MemoryOwner): void;
  redact(text: string): string;
}

function isMissingError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function resolveRoleEnvDir(roots: MemoryEnvStoreRoots): string {
  return roots.roleEnvDir ?? join(dirname(roots.pmEnvDir), "role-env");
}

function ownerEnvDir(roots: MemoryEnvStoreRoots, owner: MemoryOwner): string {
  return owner.kind === "pm" ? roots.pmEnvDir : resolveRoleEnvDir(roots);
}

function ownerEnvFile(roots: MemoryEnvStoreRoots, owner: MemoryOwner): string {
  return owner.kind === "pm"
    ? pmEnvFilePath(roots.pmEnvDir, owner.pmId)
    : roleEnvFilePath(resolveRoleEnvDir(roots), owner.roleId);
}

function assertSafeDir(dirPath: string, create: boolean): string | null {
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new LedgerRequestError("invalid", "Private env directory is not a safe directory");
    }
    return realpathSync.native(dirPath);
  } catch (err) {
    if (err instanceof LedgerRequestError) throw err;
    if (!isMissingError(err)) throw err;
    if (!create) return null;
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    return realpathSync.native(dirPath);
  }
}

function readSafeEnvFile(filePath: string): MemoryEnvEntry[] {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MEMORY_ENV_MAX_BYTES) return [];
    const realFile = realpathSync.native(filePath);
    const realParent = realpathSync.native(dirname(filePath));
    if (normalizePathForComparison(dirname(realFile)) !== normalizePathForComparison(realParent)) return [];
    return parseMemoryEnvFile(readFileSync(realFile, "utf8"));
  } catch {
    return [];
  }
}

function writeSafeEnvFile(dirPath: string, fileName: string, content: string): void {
  const realDir = assertSafeDir(dirPath, true)!;
  const target = join(realDir, fileName);
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new LedgerRequestError("invalid", "Private env path is not a regular file");
    }
  } catch (err) {
    if (err instanceof LedgerRequestError) throw err;
    if (!isMissingError(err)) throw err;
  }
  const tmp = join(realDir, `.env-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSyncWithWindowsRetry(tmp, target);
    if (process.platform !== "win32") {
      try {
        chmodSync(target, 0o600);
      } catch {
      }
    }
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function scanSecretsInDir(dirPath: string, out: Set<string>): string {
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return "bad";
    const entries = readdirSync(dirPath).filter((name) => name.endsWith(".env")).sort();
    const parts = [`${st.mtimeMs}:${entries.length}`];
    for (const name of entries) {
      const full = join(dirPath, name);
      try {
        const fst = statSync(full);
        parts.push(`${name}:${fst.mtimeMs}:${fst.size}`);
      } catch {
        continue;
      }
      for (const entry of readSafeEnvFile(full)) {
        if (entry.value.length >= MEMORY_ENV_REDACT_MIN_CHARS) out.add(entry.value);
      }
    }
    return parts.join("|");
  } catch {
    return "missing";
  }
}

function dirSignature(dirPath: string): string {
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return "bad";
    const entries = readdirSync(dirPath).filter((name) => name.endsWith(".env")).sort();
    const parts = [`${st.mtimeMs}:${entries.length}`];
    for (const name of entries) {
      try {
        const fst = statSync(join(dirPath, name));
        parts.push(`${name}:${fst.mtimeMs}:${fst.size}`);
      } catch {
      }
    }
    return parts.join("|");
  } catch {
    return "missing";
  }
}

export function redactEnvSecrets(text: string, values: readonly string[]): string {
  if (text === "" || values.length === 0) return text;
  let result = text;
  for (const secret of values) {
    if (secret.length >= MEMORY_ENV_REDACT_MIN_CHARS && result.includes(secret)) {
      result = result.replaceAll(secret, "[REDACTED]");
    }
  }
  return result;
}

export function createMemoryEnvStore(roots: MemoryEnvStoreRoots): MemoryEnvStore {
  const roleEnvDir = resolveRoleEnvDir(roots);
  let cachedSignature = "";
  let cachedSecrets: string[] = [];

  const invalidateCache = () => {
    cachedSignature = "";
  };

  const currentSecrets = (): readonly string[] => {
    const sig = `${dirSignature(roots.pmEnvDir)}||${dirSignature(roleEnvDir)}`;
    if (sig === cachedSignature) return cachedSecrets;
    const values = new Set<string>();
    const s1 = scanSecretsInDir(roots.pmEnvDir, values);
    const s2 = scanSecretsInDir(roleEnvDir, values);
    cachedSignature = `${s1}||${s2}`;
    // Longest-first replacement prevents a shorter substring secret from exposing the tail of a longer token.
    cachedSecrets = [...values].sort((a, b) => b.length - a.length);
    return cachedSecrets;
  };

  return {
    filePath: (owner) => ownerEnvFile(roots, owner),
    readEntries: (owner) => readSafeEnvFile(ownerEnvFile(roots, owner)),
    listKeys: (owner) => readSafeEnvFile(ownerEnvFile(roots, owner)).map((e) => e.key),
    readMap(owner) {
      const map: Record<string, string> = {};
      for (const { key, value } of readSafeEnvFile(ownerEnvFile(roots, owner))) map[key] = value;
      return map;
    },
    writeEntries(owner, rawEntries) {
      const err = checkMemoryEnvEntries(rawEntries);
      if (err !== null) throw new LedgerRequestError("invalid", err);
      const entries = rawEntries.map(({ key, value }) => ({ key, value }));
      const file = ownerEnvFile(roots, owner);
      if (entries.length === 0) {
        try {
          const st = lstatSync(file);
          if (st.isSymbolicLink() || !st.isFile()) {
            throw new LedgerRequestError("invalid", "Private env path is not a regular file");
          }
          rmSync(file, { force: true });
        } catch (removeErr) {
          if (removeErr instanceof LedgerRequestError) throw removeErr;
          if (!isMissingError(removeErr)) throw removeErr;
        }
        invalidateCache();
        return [];
      }
      const dir = ownerEnvDir(roots, owner);
      const fileName = owner.kind === "pm" ? `${owner.pmId}.env` : `${owner.roleId}.env`;
      writeSafeEnvFile(dir, fileName, formatMemoryEnvFile(entries));
      invalidateCache();
      return entries;
    },
    deleteOwner(owner) {
      rmSync(ownerEnvFile(roots, owner), { force: true });
      invalidateCache();
    },
    redact(text) {
      return redactEnvSecrets(text, currentSecrets());
    },
  };
}
