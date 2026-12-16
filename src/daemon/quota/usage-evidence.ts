import { LRUCache } from "lru-cache";
import type { RateLimitInfo, RateLimitWindow } from "../../shared/domain.ts";
import { USAGE_EVIDENCE_BUCKETS_MAX } from "../../shared/limits.ts";
import { vendorSpec, type AgentVendor } from "../../shared/vendors.ts";
import { validRateLimitWindows } from "./persisted-rate-limits.ts";

export interface LiveReading {
  readonly window: RateLimitWindow;
  readonly observedAt: number;
}

export interface UsageEvidence {
  /** Latest live reading of each window the vendor displays. */
  readonly readings: ReadonlyMap<string, LiveReading>;
  /** When a limit that named no window last contradicted every older reading. */
  readonly unscopedLimitAt: number | null;
  /** Start of the latest turn known to have succeeded. */
  readonly succeededFrom: number | null;
}

/** One bucket's evidence plus the limits that its dispatch gate still enforces. */
export interface BucketUsage extends UsageEvidence {
  readonly bucket: string;
  readonly limits: ReadonlyArray<{ readonly window: string | null; readonly resetsAt: number | null; readonly observedAt: number }>;
}

export interface UsageEvidenceStore {
  recordReadings(vendor: AgentVendor, bucket: string, info: RateLimitInfo, at: number): void;
  /** Postcondition: a live reading that the probe superseded cannot return once the probe's own reading is gone. */
  recordProbe(vendor: AgentVendor, bucket: string, windows: Iterable<readonly [string, RateLimitWindow]>, startedAt: number): void;
  recordUnscopedLimit(vendor: AgentVendor, bucket: string, at: number): void;
  recordSuccess(vendor: AgentVendor, bucket: string, startedAt: number): void;
  get(vendor: AgentVendor, bucket: string): UsageEvidence;
  buckets(vendor: AgentVendor): string[];
  clearVendor(vendor: AgentVendor): void;
}

export const NO_EVIDENCE: UsageEvidence = { readings: new Map(), unscopedLimitAt: null, succeededFrom: null };

const later = (a: number | null, b: number): number => a === null ? b : Math.max(a, b);

export const isFullWindow = (window: RateLimitWindow): boolean => window.utilization >= 1 || window.status === "rejected";

export const isResetWindow = (window: RateLimitWindow, at: number): boolean => window.resetsAt > 0 && window.resetsAt * 1000 <= at;

/** Postcondition: the later observation wins, and a full window wins a tie. */
export function supersedes(next: LiveReading, previous: LiveReading | undefined): boolean {
  if (previous === undefined || next.observedAt !== previous.observedAt) return previous === undefined || next.observedAt > previous.observedAt;
  return isFullWindow(next.window) || !isFullWindow(previous.window);
}

/** Whether later evidence contradicts the reading, which voids it for good: that evidence going stale never restores it. */
export function isContradicted(key: string, reading: LiveReading, { readings, unscopedLimitAt, succeededFrom }: UsageEvidence): boolean {
  const live = readings.get(key);
  const outranked = live !== undefined && supersedes(live, reading) && !supersedes(reading, live);
  // Only a success or a lower reading refutes a full window; a later limit or full reading agrees with it.
  if (isFullWindow(reading.window)) return (succeededFrom !== null && reading.observedAt < succeededFrom) || (outranked && !isFullWindow(live.window));
  return (unscopedLimitAt !== null && reading.observedAt <= unscopedLimitAt) || outranked;
}

export function createUsageEvidenceStore(): UsageEvidenceStore {
  const cache = new LRUCache<string, UsageEvidence>({ max: USAGE_EVIDENCE_BUCKETS_MAX });
  const keyOf = (vendor: AgentVendor, bucket: string) => `${vendor}\0${bucket}`;
  const get = (vendor: AgentVendor, bucket: string) => cache.get(keyOf(vendor, bucket)) ?? NO_EVIDENCE;
  const bucketsOf = (vendor: AgentVendor) => {
    const prefix = keyOf(vendor, "");
    return [...cache.keys()].flatMap((key) => key.startsWith(prefix) ? [key.slice(prefix.length)] : []);
  };
  const patch = (vendor: AgentVendor, bucket: string, next: Partial<UsageEvidence>) => {
    cache.set(keyOf(vendor, bucket), { ...get(vendor, bucket), ...next });
  };

  return {
    get,
    buckets: bucketsOf,
    recordReadings(vendor, bucket, info, at) {
      const shown: readonly string[] = vendorSpec(vendor).quota?.windows ?? [];
      const readings = new Map(get(vendor, bucket).readings);
      for (const [key, window] of validRateLimitWindows(info)) {
        const reading = { window, observedAt: at };
        if (shown.includes(key) && !isResetWindow(window, at) && supersedes(reading, readings.get(key))) readings.set(key, reading);
      }
      if (readings.size > 0) patch(vendor, bucket, { readings });
    },
    recordProbe(vendor, bucket, windows, startedAt) {
      const readings = new Map(get(vendor, bucket).readings);
      for (const [key, window] of windows) {
        const live = readings.get(key);
        if (live !== undefined && !supersedes(live, { window, observedAt: startedAt })) readings.delete(key);
      }
      if (readings.size < get(vendor, bucket).readings.size) patch(vendor, bucket, { readings });
    },
    recordUnscopedLimit(vendor, bucket, at) {
      patch(vendor, bucket, { unscopedLimitAt: later(get(vendor, bucket).unscopedLimitAt, at) });
    },
    recordSuccess(vendor, bucket, startedAt) {
      patch(vendor, bucket, { succeededFrom: later(get(vendor, bucket).succeededFrom, startedAt) });
    },
    clearVendor(vendor) {
      for (const bucket of bucketsOf(vendor)) cache.delete(keyOf(vendor, bucket));
    },
  };
}
