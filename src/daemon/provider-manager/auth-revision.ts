import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ProviderAuthRevision } from "../../shared/index.ts";
import { writeFileAtomicSyncWithRetry } from "../platform/index.ts";

interface PersistedAuthEpoch {
  version: 1;
  epoch: number;
}

export interface AuthRevisionTracker {
  touch(): void;
  current(): ProviderAuthRevision;
}

export interface AuthRevisionTrackerOptions {
  epochFile?: string;
  now?: () => number;
  log?: (line: string) => void;
}

let processLastEpoch = 0;

function isNativeAbsolutePath(filePath: string, hostPlatform: NodeJS.Platform = process.platform): boolean {
  return hostPlatform === "win32" ? /^[A-Za-z]:[\\/]|^\\\\/u.test(filePath) : filePath.startsWith("/");
}

function readPersistedEpoch(epochFile: string): number {
  try {
    const raw = readFileSync(epochFile, "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedAuthEpoch>;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.epoch === "number" &&
      Number.isSafeInteger(parsed.epoch) &&
      parsed.epoch > 0 &&
      parsed.epoch < Number.MAX_SAFE_INTEGER
    ) {
      return parsed.epoch;
    }
  } catch {
  }
  return 0;
}

function persistEpoch(epochFile: string, epoch: number, log?: (line: string) => void): void {
  try {
    mkdirSync(dirname(epochFile), { recursive: true, mode: 0o700 });
    writeFileAtomicSyncWithRetry(
      epochFile,
      `${JSON.stringify({ version: 1, epoch } satisfies PersistedAuthEpoch)}\n`,
      { mode: 0o600, fsync: true },
    );
    if (process.platform !== "win32" && existsSync(epochFile)) {
      try {
        chmodSync(epochFile, 0o600);
      } catch {
      }
    }
  } catch (err) {
    log?.(`[providers] Failed to persist auth revision epoch: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function createAuthRevisionTracker(options: AuthRevisionTrackerOptions = {}): AuthRevisionTracker {
  const now = options.now ?? Date.now;
  const rawEpochFile = options.epochFile?.trim();
  const epochFile = rawEpochFile && isNativeAbsolutePath(rawEpochFile) ? rawEpochFile : undefined;
  const persistedEpoch = epochFile ? readPersistedEpoch(epochFile) : 0;
  const rawNow = now();
  const safeNow = Number.isFinite(rawNow) ? Math.trunc(rawNow) : 0;
  const safeClock = safeNow > 0 && safeNow <= Number.MAX_SAFE_INTEGER ? safeNow : 0;
  const nextPersisted = persistedEpoch > 0 && persistedEpoch < Number.MAX_SAFE_INTEGER ? persistedEpoch + 1 : 1;
  const nextProcess = processLastEpoch > 0 && processLastEpoch < Number.MAX_SAFE_INTEGER ? processLastEpoch + 1 : 1;
  const epoch = Math.max(1, safeClock, nextPersisted, nextProcess);
  processLastEpoch = epoch;
  if (epochFile) {
    persistEpoch(epochFile, epoch, options.log);
  }

  const instance = randomUUID();
  let seq = 0;
  return {
    touch() {
      seq += 1;
    },
    current() {
      return { epoch, instance, seq };
    },
  };
}
