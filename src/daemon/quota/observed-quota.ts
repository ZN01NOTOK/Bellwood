import { LRUCache } from "lru-cache";
import { redactSecrets } from "../ledger/redact.ts";
import type { Db } from "../store/db.ts";
import type { QuotaResponse } from "../../shared/api.ts";
import { isQuotaExhausted, truncateChars, type RateLimitInfo, type RateLimitWindow, type SessionId } from "../../shared/domain.ts";
import type { DriverEvent } from "../../shared/driver.ts";
import type { HubBucketQuota, HubModelQuota, HubVendorQuota } from "../../shared/hub.ts";
import {
  MAX_QUOTA_REASON_CHARS,
  OBSERVED_AUTH_FALLBACK_TTL_MS,
  OBSERVED_QUOTA_CACHE_MAX,
  OBSERVED_QUOTA_FALLBACK_TTL_MS,
} from "../../shared/limits.ts";
import {
  QUOTA_WINDOWS,
  WILDCARD_QUOTA_BUCKET,
  fetchedGroupBucket,
  isAgentVendor,
  resolveQuotaBucket,
  vendorFailureOf,
  vendorSpec,
  vendorStatusScope,
  type AgentVendor,
  type VendorAvailability,
} from "../../shared/vendors.ts";
import {
  clearPersistedVendorRateLimits,
  isRateLimitWindowConfirmedAllowed,
  isRateLimitWindowExhausted,
  isValidRateLimitWindow,
  loadPersistedSessionRateLimits,
  persistObservedSessionRateLimit,
  persistedObservedAt,
  validRateLimitWindows,
  type PersistedSessionRateLimit,
} from "./persisted-rate-limits.ts";
import { futureSeconds, parseQuotaResetAt } from "./reset-time.ts";
import { createUsageEvidenceStore, isContradicted, isFullWindow, isResetWindow, type BucketUsage, type UsageEvidence } from "./usage-evidence.ts";

export { loadPersistedSessionRateLimits, parseQuotaResetAt, type PersistedSessionRateLimit };

export type BucketObservationKind = "limited" | "auth_failed";

export interface BucketQuotaObservation {
  vendor: AgentVendor;
  bucket: string;
  kind: BucketObservationKind;
  source: "observed" | "fetched" | "rate_limit";
  resetsAt: number | null;
  observedAt: number;
  expiresAt: number;
  reason: string | null;
  /** Independent rejected window keys so partial allowed probes never supersede an unconfirmed window. */
  rejectedWindows?: readonly string[];
}

export type QuotaReconcileOutcome = "recorded" | "cleared" | "unchanged";

export interface ObservedQuotaStoreOptions {
  now?: () => number;
  fallbackTtlMs?: number;
  authFallbackTtlMs?: number;
  maxEntries?: number;
  db?: Db;
}

export interface ObserveRateLimitOptions {
  readonly model?: string | null;
  readonly at?: number;
}

export interface ObserveTurnErrorOptions {
  readonly subtype?: string;
  readonly model?: string | null;
  readonly sessionId?: SessionId;
  readonly at?: number;
}

export interface ObserveTurnSuccessOptions {
  readonly model?: string | null;
  /** Unknown starts leave earlier full readings on display. */
  readonly startedAt?: number;
}

export interface ActiveBucketOptions {
  readonly bucket?: string;
  readonly at?: number;
}

export interface ObservedQuotaStore {
  observeRateLimit(vendor: AgentVendor, info: RateLimitInfo, options?: ObserveRateLimitOptions): void;
  observeTurnError(vendor: AgentVendor, errorMessage: string, options?: ObserveTurnErrorOptions): BucketQuotaObservation | null;
  observeTurnSuccess(vendor: AgentVendor, options?: ObserveTurnSuccessOptions): void;
  reconcileFetched(vendor: AgentVendor, fetched: QuotaResponse | null, probedAt: number, at?: number): QuotaReconcileOutcome;
  /** The vendor's probe windows, each one that later evidence contradicts replaced by its live reading or dropped. */
  currentFetched(vendor: AgentVendor, fetched: QuotaResponse, probedAt: number, at?: number): QuotaResponse;
  hydrateFromRateLimits(entries: readonly PersistedSessionRateLimit[], at?: number): number;
  clearVendor(vendor: AgentVendor): void;
  clearVendorAuth(vendor: AgentVendor): void;
  getActiveBuckets(vendor: AgentVendor, at?: number): BucketQuotaObservation[];
  getActive(vendor: AgentVendor, options?: ActiveBucketOptions): BucketQuotaObservation | null;
  /** What sessions reported per bucket, for display only; dispatch reads getActive. */
  usageEvidence(vendor: AgentVendor, at?: number): BucketUsage[];
  snapshot(at?: number): Partial<Record<AgentVendor, BucketQuotaObservation[]>>;
}

const bucketKey = (vendor: AgentVendor, bucket: string): string => `${vendor}\0${bucket}`;

interface ActiveFetchedWindow {
  readonly id: string;
  readonly bucket: string;
  readonly windowKey: string;
  readonly window: RateLimitWindow;
  readonly label: string;
  readonly utilization: number;
  readonly resetsAt: number | null;
  readonly exhausted: boolean;
}

function activeFetchedWindows(vendor: AgentVendor, fetched: QuotaResponse | null, at: number): ActiveFetchedWindow[] {
  return (fetched?.groups ?? []).filter((group) => group.vendor === vendor).flatMap(({ id, windows }) => {
    if (typeof windows !== "object" || windows === null || Array.isArray(windows)) return [];
    const bucket = fetchedGroupBucket(vendor, id);
    return Object.entries(windows).flatMap(([key, window]) => {
      if (!isValidRateLimitWindow(window) || (window.resetsAt > 0 && window.resetsAt * 1000 <= at)) return [];
      const label = Object.entries(QUOTA_WINDOWS).find(([name]) => name === key)?.[1].short ?? key;
      return [{
        id: `${id}:${key}`,
        bucket,
        windowKey: key,
        window,
        label,
        utilization: window.utilization,
        resetsAt: window.resetsAt > 0 ? window.resetsAt : null,
        exhausted: isFullWindow(window),
      }];
    });
  });
}

interface WindowLimitRecord {
  readonly source: "fetched" | "rate_limit";
  readonly resetsAt: number | null;
  readonly observedAt: number;
  readonly expiresAt: number;
}

interface UnscopedLimitRecord {
  readonly source: BucketQuotaObservation["source"];
  readonly resetsAt: number | null;
  readonly observedAt: number;
  readonly expiresAt: number;
  readonly reason: string | null;
}

interface AuthFailureRecord {
  readonly source: "observed";
  readonly observedAt: number;
  readonly expiresAt: number;
  readonly reason: string | null;
}

interface BucketLimitState {
  readonly vendor: AgentVendor;
  readonly bucket: string;
  windows: Map<string, WindowLimitRecord>;
  unscoped: UnscopedLimitRecord | null;
  auth: AuthFailureRecord | null;
}

function pruneBucketState(state: BucketLimitState, at: number): boolean {
  for (const [key, rec] of state.windows) {
    if (rec.expiresAt <= at) state.windows.delete(key);
  }
  if (state.unscoped !== null && state.unscoped.expiresAt <= at) state.unscoped = null;
  if (state.auth !== null && state.auth.expiresAt <= at) state.auth = null;
  return state.windows.size > 0 || state.unscoped !== null || state.auth !== null;
}

function maxWindowReset(windows: ReadonlyMap<string, WindowLimitRecord>): number | null {
  let max: number | null = null;
  for (const rec of windows.values()) {
    if (rec.resetsAt !== null && (max === null || rec.resetsAt > max)) max = rec.resetsAt;
  }
  return max;
}

function latestQuotaObservedAt(state: BucketLimitState): number | null {
  let latest = state.unscoped?.observedAt ?? null;
  for (const rec of state.windows.values()) {
    if (latest === null || rec.observedAt > latest) latest = rec.observedAt;
  }
  return latest;
}

function projectObservation(state: BucketLimitState): BucketQuotaObservation {
  if (state.auth !== null) {
    return {
      vendor: state.vendor,
      bucket: state.bucket,
      kind: "auth_failed",
      source: state.auth.source,
      resetsAt: null,
      observedAt: state.auth.observedAt,
      expiresAt: state.auth.expiresAt,
      reason: state.auth.reason,
    };
  }
  const allRecords: Array<{ source: BucketQuotaObservation["source"]; resetsAt: number | null; observedAt: number; expiresAt: number }> = [
    ...state.windows.values(),
    ...(state.unscoped === null ? [] : [state.unscoped]),
  ];
  let latest = allRecords[0]!;
  for (const rec of allRecords.slice(1)) {
    if (rec.observedAt >= latest.observedAt) latest = rec;
  }
  const resets = allRecords.flatMap((rec) => (rec.resetsAt === null ? [] : [rec.resetsAt]));
  const rejectedWindows = [...state.windows.keys()];
  return {
    vendor: state.vendor,
    bucket: state.bucket,
    kind: "limited",
    source: latest.source,
    resetsAt: resets.length > 0 ? Math.max(...resets) : null,
    observedAt: Math.max(...allRecords.map((rec) => rec.observedAt)),
    expiresAt: Math.max(...allRecords.map((rec) => rec.expiresAt)),
    reason: state.unscoped?.reason ?? null,
    ...(rejectedWindows.length > 0 ? { rejectedWindows } : {}),
  };
}

function mergeBucketEntry(
  bucket: string,
  obs: BucketQuotaObservation | null,
  bWindows: readonly ActiveFetchedWindow[],
  at: number,
  fetchedProbedAt?: number,
): HubBucketQuota | null {
  const details = bWindows.map(({ id, label, utilization, resetsAt }) => ({ id, label, utilization, resetsAt }));
  const exhausted = bWindows.filter((window) => window.exhausted);
  const confirmedAllowed = (key: string) =>
    bWindows.some((w) => !w.exhausted && w.windowKey === key) &&
    !exhausted.some((w) => w.windowKey === key);
  const allRejectedConfirmed =
    obs?.rejectedWindows === undefined ||
    obs.rejectedWindows.length === 0 ||
    obs.rejectedWindows.every(confirmedAllowed);
  const fetchedSupersedesObserved =
    obs !== null &&
    obs.kind !== "auth_failed" &&
    fetchedProbedAt !== undefined &&
    fetchedProbedAt > obs.observedAt &&
    bWindows.length > 0 &&
    exhausted.length === 0 &&
    allRejectedConfirmed;
  if (obs !== null && obs.expiresAt > at && !fetchedSupersedesObserved) {
    return {
      bucket,
      status: obs.kind,
      source: obs.source,
      resetsAt: obs.resetsAt,
      observedAt: obs.observedAt,
      reason: obs.reason,
      ...(details.length > 0 ? { windows: details } : {}),
    };
  }
  if (bWindows.length === 0) return null;
  const resetTimes = exhausted.flatMap((window) => (window.resetsAt === null ? [] : [window.resetsAt]));
  return {
    bucket,
    status: exhausted.length > 0 ? "limited" : "ok",
    source: "fetched",
    resetsAt: resetTimes.length > 0 ? Math.max(...resetTimes) : null,
    observedAt: fetchedProbedAt ?? at,
    reason: null,
    windows: details,
  };
}

function aggregateVendorStatus(vendor: AgentVendor, buckets: readonly HubBucketQuota[]): HubVendorQuota["status"] {
  const unhealthy = buckets.filter((b) => b.status !== "ok");
  if (unhealthy.length === 0) return "ok";
  const wildcard = unhealthy.find((b) => b.bucket === WILDCARD_QUOTA_BUCKET);
  if (wildcard !== undefined) return wildcard.status;
  if (vendorStatusScope(vendor).quota === "groups") {
    const declared = vendorSpec(vendor).quota?.fetched?.groups.map((g) => g.key) ?? [];
    const healthy = buckets.filter((b) => b.status === "ok");
    if (healthy.length === 0 && declared.length > 0 && declared.every((key) => unhealthy.some((u) => u.bucket === key))) {
      const allAuth = unhealthy.every((u) => u.status === "auth_failed");
      const allLimited = unhealthy.every((u) => u.status === "limited");
      return allAuth ? "auth_failed" : allLimited ? "limited" : "partial";
    }
  }
  return "partial";
}

export function mergeVendorQuota(
  vendor: AgentVendor,
  observed: readonly BucketQuotaObservation[] | null,
  fetched: QuotaResponse | null,
  at = Date.now(),
  fetchedProbedAt?: number,
): HubVendorQuota | undefined {
  const windows = activeFetchedWindows(vendor, fetched, at);
  const allDetails = windows.map(({ id, label, utilization, resetsAt }) => ({ id, label, utilization, resetsAt }));
  const fetchedByBucket = new Map<string, ActiveFetchedWindow[]>();
  for (const w of windows) {
    const list = fetchedByBucket.get(w.bucket) ?? [];
    list.push(w);
    fetchedByBucket.set(w.bucket, list);
  }
  const observedByBucket = new Map<string, BucketQuotaObservation>();
  for (const obs of observed ?? []) {
    if (obs.expiresAt > at) observedByBucket.set(obs.bucket, obs);
  }
  const wildcardObs = observedByBucket.get(WILDCARD_QUOTA_BUCKET);
  if (
    wildcardObs !== undefined &&
    wildcardObs.kind !== "auth_failed" &&
    fetchedByBucket.size > 0 &&
    !fetchedByBucket.has(WILDCARD_QUOTA_BUCKET) &&
    fetchedProbedAt !== undefined &&
    fetchedProbedAt > wildcardObs.observedAt
  ) {
    const rejectedCleared =
      wildcardObs.rejectedWindows === undefined ||
      wildcardObs.rejectedWindows.every(
        (key) => windows.some((w) => !w.exhausted && w.windowKey === key) && !windows.some((w) => w.exhausted && w.windowKey === key),
      );
    if (rejectedCleared) observedByBucket.delete(WILDCARD_QUOTA_BUCKET);
  }

  const buckets: HubBucketQuota[] = [];
  for (const bucket of new Set([...fetchedByBucket.keys(), ...observedByBucket.keys()])) {
    const entry = mergeBucketEntry(bucket, observedByBucket.get(bucket) ?? null, fetchedByBucket.get(bucket) ?? [], at, fetchedProbedAt);
    if (entry !== null) buckets.push(entry);
  }
  if (buckets.length === 0) return undefined;

  const status = aggregateVendorStatus(vendor, buckets);
  const unhealthy = buckets.filter((b) => b.status !== "ok");
  if (unhealthy.length === 0) {
    return {
      status: "ok",
      source: "fetched",
      resetsAt: null,
      observedAt: Math.max(...buckets.map((b) => b.observedAt)),
      reason: null,
      ...(allDetails.length > 0 ? { windows: allDetails } : {}),
      buckets,
    };
  }
  let latest = unhealthy[0]!;
  for (const b of unhealthy.slice(1)) {
    if (b.observedAt >= latest.observedAt) latest = b;
  }
  const resets = unhealthy.flatMap((b) => (b.resetsAt === null ? [] : [b.resetsAt]));
  return {
    status,
    source: latest.source,
    resetsAt: resets.length > 0 ? Math.max(...resets) : null,
    observedAt: Math.max(...unhealthy.map((b) => b.observedAt)),
    reason: latest.reason ?? unhealthy.find((b) => b.reason !== null)?.reason ?? null,
    ...(allDetails.length > 0 ? { windows: allDetails } : {}),
    buckets,
  };
}

export function formatModelQuotaStatus(quota: HubModelQuota, nowMs: number): string | null {
  if (quota.status === "auth_failed") {
    return quota.reason === null ? "鉴权失败" : `鉴权失败（${quota.reason}）`;
  }
  if (quota.resetsAt !== null && quota.resetsAt * 1000 <= nowMs) return null;
  if (quota.resetsAt !== null) return `限额已用完（重置：${new Date(quota.resetsAt * 1000).toISOString()}）`;
  return quota.reason === null ? "限额已用完" : `限额已用完（${quota.reason}）`;
}

export function formatVendorQuotaStatus(availability: VendorAvailability, quota: HubVendorQuota | undefined, nowMs: number): string {
  if (availability === "signed_out") return "未登录";
  if (availability === "not_installed") return "未安装";
  if (quota === undefined || quota.status === "ok") return "可用";
  if (quota.status === "partial") {
    if (quota.buckets !== undefined) {
      const anyActive = quota.buckets.some(
        (b) => b.status === "auth_failed" || (b.status === "limited" && (b.resetsAt === null || b.resetsAt * 1000 > nowMs)),
      );
      if (!anyActive) return "可用";
    }
    return "部分受限";
  }
  if (quota.status === "auth_failed") {
    return quota.reason === null ? "鉴权失败" : `鉴权失败（${quota.reason}）`;
  }
  if (quota.resetsAt !== null && quota.resetsAt * 1000 <= nowMs) return "可用";
  if (quota.resetsAt !== null) return `限额已用完（重置：${new Date(quota.resetsAt * 1000).toISOString()}）`;
  return quota.reason === null ? "限额已用完" : `限额已用完（${quota.reason}）`;
}

function applyRateLimitToBucket(
  state: BucketLimitState,
  info: RateLimitInfo,
  at: number,
  fallbackTtlMs: number,
): { clearedWindows: Set<string>; clearedUnscoped: boolean } {
  const valid = validRateLimitWindows(info);
  const activeWindows = valid.filter(([, w]) => w.resetsAt <= 0 || w.resetsAt * 1000 > at);
  let sawExhaustedWindow = false;
  const clearedWindows = new Set<string>();
  for (const [key, w] of activeWindows) {
    if (isRateLimitWindowExhausted(w)) {
      sawExhaustedWindow = true;
      const existing = state.windows.get(key);
      if (existing !== undefined && existing.observedAt > at) continue;
      const resetsAt = futureSeconds(w.resetsAt, at);
      state.windows.set(key, {
        source: "rate_limit",
        resetsAt,
        observedAt: at,
        expiresAt: resetsAt === null ? at + fallbackTtlMs : resetsAt * 1000,
      });
    } else if (isRateLimitWindowConfirmedAllowed(w)) {
      const existing = state.windows.get(key);
      if (existing !== undefined && at > existing.observedAt) {
        state.windows.delete(key);
        clearedWindows.add(key);
      }
    }
  }
  if (sawExhaustedWindow) return { clearedWindows, clearedUnscoped: false };
  if (!valid.some(([, w]) => isRateLimitWindowExhausted(w)) && isQuotaExhausted(info, at)) {
    const resetsAt = info.resetsAt === null ? null : futureSeconds(info.resetsAt, at);
    if (state.unscoped === null || at >= state.unscoped.observedAt) {
      state.unscoped = {
        source: "rate_limit",
        reason: null,
        resetsAt,
        observedAt: at,
        expiresAt: resetsAt === null ? at + fallbackTtlMs : resetsAt * 1000,
      };
    }
    return { clearedWindows, clearedUnscoped: false };
  }
  let clearedUnscoped = false;
  if (state.windows.size === 0 && state.unscoped !== null && at > state.unscoped.observedAt) {
    state.unscoped = null;
    clearedUnscoped = true;
  }
  return { clearedWindows, clearedUnscoped };
}

function reconcileBucketWindows(
  state: BucketLimitState,
  bucketWindows: readonly ActiveFetchedWindow[],
  evidence: UsageEvidence,
  probedAt: number,
  at: number,
  fallbackTtlMs: number,
): { recordedAny: boolean; clearedInMemory: boolean; confirmedAllowed: Set<string>; allQuotaClear: boolean } {
  const exhausted = bucketWindows.filter((window) => window.exhausted);
  let recordedAny = false;
  for (const w of exhausted) {
    if (isContradicted(w.windowKey, { window: w.window, observedAt: probedAt }, evidence)) continue;
    const existingWin = state.windows.get(w.windowKey);
    if (existingWin !== undefined && probedAt < existingWin.observedAt) continue;
    if (existingWin === undefined && state.unscoped !== null && probedAt < state.unscoped.observedAt) continue;
    state.windows.set(w.windowKey, {
      source: "fetched",
      resetsAt: w.resetsAt,
      observedAt: probedAt,
      expiresAt: w.resetsAt === null ? at + fallbackTtlMs : w.resetsAt * 1000,
    });
    recordedAny = true;
  }
  let clearedInMemory = false;
  const confirmedAllowed = new Set<string>();
  for (const w of bucketWindows) {
    if (w.exhausted) continue;
    const existing = state.windows.get(w.windowKey);
    if (existing !== undefined && probedAt > existing.observedAt) {
      state.windows.delete(w.windowKey);
      clearedInMemory = true;
    }
    if (!state.windows.has(w.windowKey)) confirmedAllowed.add(w.windowKey);
  }
  if (exhausted.length === 0 && state.windows.size === 0 && state.unscoped !== null && probedAt > state.unscoped.observedAt) {
    state.unscoped = null;
    clearedInMemory = true;
  }
  const allQuotaClear = exhausted.length === 0 && state.windows.size === 0 && state.unscoped === null;
  return { recordedAny, clearedInMemory, confirmedAllowed, allQuotaClear };
}

function reconcileWildcardFallback(
  wildcard: BucketLimitState,
  allWindows: readonly ActiveFetchedWindow[],
  probedAt: number,
): { clearedInMemory: boolean; confirmedAllowed: Set<string>; clearUnscoped: boolean } {
  let clearedInMemory = false;
  const confirmedAllowed = new Set<string>();
  for (const [key, rec] of [...wildcard.windows.entries()]) {
    const anyAllowed = allWindows.some((w) => !w.exhausted && w.windowKey === key);
    const anyExhausted = allWindows.some((w) => w.exhausted && w.windowKey === key);
    if (anyAllowed && !anyExhausted && probedAt > rec.observedAt) {
      wildcard.windows.delete(key);
      confirmedAllowed.add(key);
      clearedInMemory = true;
    }
  }
  let clearUnscoped = false;
  if (wildcard.windows.size === 0 && wildcard.unscoped !== null && probedAt > wildcard.unscoped.observedAt) {
    wildcard.unscoped = null;
    clearUnscoped = true;
    clearedInMemory = true;
  }
  return { clearedInMemory, confirmedAllowed, clearUnscoped };
}

const entryBucket = (entry: PersistedSessionRateLimit): string =>
  entry.rateLimit.bucket ?? resolveQuotaBucket(entry.vendor, entry.model);

function hydrateRateLimitEntries(
  entries: readonly PersistedSessionRateLimit[],
  at: number,
  fallbackTtlMs: number,
  ensureState: (vendor: AgentVendor, bucket: string, nowMs: number) => BucketLimitState,
  commitState: (state: BucketLimitState) => void,
): number {
  const latestAllowedByBucket = new Map<string, Map<string, number>>();
  for (const entry of entries) {
    const key = bucketKey(entry.vendor, entryBucket(entry));
    for (const [winKey, w] of validRateLimitWindows(entry.rateLimit)) {
      if ((w.resetsAt > 0 && w.resetsAt * 1000 <= at) || !isRateLimitWindowConfirmedAllowed(w)) continue;
      let byWin = latestAllowedByBucket.get(key);
      if (byWin === undefined) {
        byWin = new Map();
        latestAllowedByBucket.set(key, byWin);
      }
      if (entry.updatedAt > (byWin.get(winKey) ?? -Infinity)) byWin.set(winKey, entry.updatedAt);
    }
  }
  const hydrated = new Set<string>();
  for (const entry of entries) {
    const bucket = entryBucket(entry);
    const key = bucketKey(entry.vendor, bucket);
    const exhaustedWindows = validRateLimitWindows(entry.rateLimit).filter(([, w]) => isRateLimitWindowExhausted(w));
    let maxWinReset: number | null = null;
    if (exhaustedWindows.length > 0) {
      const state = ensureState(entry.vendor, bucket, at);
      const allowedMap = latestAllowedByBucket.get(key);
      let changed = false;
      for (const [winKey, w] of exhaustedWindows) {
        if (w.resetsAt > 0 && (maxWinReset === null || w.resetsAt > maxWinReset)) maxWinReset = w.resetsAt;
        const observedAt = persistedObservedAt(w.observedAt, entry.updatedAt);
        if ((allowedMap?.get(winKey) ?? -Infinity) > observedAt) continue;
        const resetsAt = w.resetsAt > 0 ? w.resetsAt : null;
        const expiresAt = resetsAt === null ? observedAt + fallbackTtlMs : resetsAt * 1000;
        if (expiresAt <= at) continue;
        const existing = state.windows.get(winKey);
        if (existing !== undefined && existing.observedAt >= observedAt) continue;
        state.windows.set(winKey, { source: "rate_limit", resetsAt, observedAt, expiresAt });
        changed = true;
      }
      if (changed) {
        commitState(state);
        hydrated.add(key);
      }
      const hasIndependentUnscoped =
        isQuotaExhausted(entry.rateLimit, at) &&
        entry.rateLimit.resetsAt !== null &&
        (maxWinReset === null || entry.rateLimit.resetsAt > maxWinReset);
      if (!hasIndependentUnscoped) continue;
    }
    if (!isQuotaExhausted(entry.rateLimit, at)) continue;
    const resetsAt = entry.rateLimit.resetsAt;
    const observedAt = persistedObservedAt(entry.rateLimit.observedAt, entry.updatedAt);
    const expiresAt = resetsAt === null ? observedAt + fallbackTtlMs : resetsAt * 1000;
    if (expiresAt <= at) continue;
    const state = ensureState(entry.vendor, bucket, at);
    if (state.unscoped !== null && state.unscoped.observedAt >= observedAt) continue;
    state.unscoped = { source: "rate_limit", reason: null, resetsAt, observedAt, expiresAt };
    commitState(state);
    hydrated.add(key);
  }
  return hydrated.size;
}

function classifyTurnFailureKind(vendor: AgentVendor, errorMessage: string, subtype?: string): "quota" | "auth" | null {
  if (subtype === "account_blocked") return null;
  if (subtype === "quota_exceeded") return "quota";
  if (subtype === "auth_required") return "auth";
  const kind = vendorFailureOf(errorMessage, vendor)?.kind ?? null;
  return kind === "quota" || kind === "auth" ? kind : null;
}

export function createObservedQuotaStore({
  now = Date.now,
  fallbackTtlMs = OBSERVED_QUOTA_FALLBACK_TTL_MS,
  authFallbackTtlMs = OBSERVED_AUTH_FALLBACK_TTL_MS,
  maxEntries = OBSERVED_QUOTA_CACHE_MAX,
  db,
}: ObservedQuotaStoreOptions = {}): ObservedQuotaStore {
  const cache = new LRUCache<string, BucketLimitState>({ max: maxEntries });
  const evidence = createUsageEvidenceStore();
  const activeStateOf = (vendor: AgentVendor, bucket: string, at: number): BucketLimitState | null => {
    const key = bucketKey(vendor, bucket);
    const state = cache.get(key);
    if (state === undefined) return null;
    if (pruneBucketState(state, at)) return state;
    cache.delete(key);
    return null;
  };
  const ensureState = (vendor: AgentVendor, bucket: string, at: number): BucketLimitState =>
    activeStateOf(vendor, bucket, at) ?? { vendor, bucket, windows: new Map(), unscoped: null, auth: null };
  const commitState = (state: BucketLimitState): void => {
    const key = bucketKey(state.vendor, state.bucket);
    if (state.windows.size === 0 && state.unscoped === null && state.auth === null) cache.delete(key);
    else cache.set(key, state);
  };
  const recordUnscopedLimit = (state: BucketLimitState, at: number): void => {
    if (state.windows.size === 0 && state.unscoped?.observedAt === at) evidence.recordUnscopedLimit(state.vendor, state.bucket, at);
  };
  const vendorBucketsAt = (vendor: AgentVendor, at: number): BucketLimitState[] => {
    const prefix = `${vendor}\0`;
    const out: BucketLimitState[] = [];
    for (const key of [...cache.keys()]) {
      if (!key.startsWith(prefix)) continue;
      const state = activeStateOf(vendor, key.slice(prefix.length), at);
      if (state !== null) out.push(state);
    }
    return out;
  };
  const getActive = (vendor: AgentVendor, options: ActiveBucketOptions = {}): BucketQuotaObservation | null => {
    const state = activeStateOf(vendor, options.bucket ?? WILDCARD_QUOTA_BUCKET, options.at ?? now());
    return state === null ? null : projectObservation(state);
  };
  const getActiveBuckets = (vendor: AgentVendor, at = now()): BucketQuotaObservation[] =>
    vendorBucketsAt(vendor, at).map(projectObservation);

  return {
    observeRateLimit(vendor, info, options = {}) {
      const at = options.at ?? now();
      const bucket = resolveQuotaBucket(vendor, options.model);
      const state = ensureState(vendor, bucket, at);
      if (state.auth !== null && at >= state.auth.observedAt) state.auth = null;
      const { clearedWindows, clearedUnscoped } = applyRateLimitToBucket(state, info, at, fallbackTtlMs);
      commitState(state);
      evidence.recordReadings(vendor, bucket, info, at);
      recordUnscopedLimit(state, at);
      if (db !== undefined && (clearedWindows.size > 0 || clearedUnscoped)) {
        clearPersistedVendorRateLimits(db, vendor, { bucket, clearedWindows, clearUnscoped: clearedUnscoped });
      }
    },
    observeTurnError(vendor, errorMessage, options = {}) {
      const at = options.at ?? now();
      const failureKind = classifyTurnFailureKind(vendor, errorMessage, options.subtype);
      if (failureKind === null) return null;
      const reason = truncateChars(redactSecrets(errorMessage).trim().replace(/\s+/g, " "), MAX_QUOTA_REASON_CHARS);
      if (failureKind === "auth") {
        if (vendorStatusScope(vendor).auth !== "bucket") return null;
        const state = ensureState(vendor, resolveQuotaBucket(vendor, options.model, errorMessage), at);
        const latestQuotaAt = latestQuotaObservedAt(state);
        if ((state.auth !== null && at < state.auth.observedAt) || (latestQuotaAt !== null && at < latestQuotaAt)) {
          return projectObservation(state);
        }
        state.auth = { source: "observed", observedAt: at, expiresAt: at + authFallbackTtlMs, reason };
        commitState(state);
        return projectObservation(state);
      }
      const bucket = resolveQuotaBucket(vendor, options.model, errorMessage);
      const state = ensureState(vendor, bucket, at);
      if (state.auth !== null && at >= state.auth.observedAt) state.auth = null;
      const inheritedReset = state.unscoped?.resetsAt ?? maxWindowReset(state.windows);
      const reset = parseQuotaResetAt(errorMessage, at) ?? inheritedReset;
      if (state.unscoped === null || at >= state.unscoped.observedAt) {
        state.unscoped = {
          source: "observed",
          reason,
          resetsAt: reset,
          observedAt: at,
          expiresAt: reset === null ? at + fallbackTtlMs : reset * 1000,
        };
        recordUnscopedLimit(state, at);
        if (db !== undefined && options.sessionId !== undefined) {
          persistObservedSessionRateLimit(db, options.sessionId, vendor, bucket, reset, at);
        }
      }
      commitState(state);
      return projectObservation(state);
    },
    observeTurnSuccess(vendor, options = {}) {
      const bucket = resolveQuotaBucket(vendor, options.model);
      const key = bucketKey(vendor, bucket);
      const hadActive = cache.has(key);
      cache.delete(key);
      if (options.startedAt !== undefined) evidence.recordSuccess(vendor, bucket, options.startedAt);
      if (db !== undefined && hadActive) clearPersistedVendorRateLimits(db, vendor, { bucket, clearAll: true });
    },
    reconcileFetched(vendor, fetched, probedAt, at = now()) {
      const windows = activeFetchedWindows(vendor, fetched, at);
      if (windows.length === 0) return "unchanged";
      const hadActive = vendorBucketsAt(vendor, at).length > 0;
      const windowsByBucket = new Map<string, ActiveFetchedWindow[]>();
      for (const w of windows) {
        const list = windowsByBucket.get(w.bucket) ?? [];
        list.push(w);
        windowsByBucket.set(w.bucket, list);
      }
      let recordedAny = false;
      for (const [bucket, bucketWindows] of windowsByBucket) {
        const state = ensureState(vendor, bucket, at);
        const res = reconcileBucketWindows(state, bucketWindows, evidence.get(vendor, bucket), probedAt, at, fallbackTtlMs);
        commitState(state);
        evidence.recordProbe(vendor, bucket, bucketWindows.map((w) => [w.windowKey, w.window] as const), probedAt);
        if (res.recordedAny) recordedAny = true;
        if (db !== undefined && (res.clearedInMemory || res.confirmedAllowed.size > 0 || res.allQuotaClear)) {
          clearPersistedVendorRateLimits(db, vendor, {
            bucket,
            clearedWindows: res.confirmedAllowed,
            clearUnscoped: res.allQuotaClear,
            ...(res.clearedInMemory ? {} : { beforeUpdatedAt: probedAt }),
          });
        }
      }
      if (!windowsByBucket.has(WILDCARD_QUOTA_BUCKET)) {
        const wildcard = activeStateOf(vendor, WILDCARD_QUOTA_BUCKET, at);
        if (wildcard !== null) {
          const res = reconcileWildcardFallback(wildcard, windows, probedAt);
          commitState(wildcard);
          if (db !== undefined && (res.clearedInMemory || res.confirmedAllowed.size > 0 || res.clearUnscoped)) {
            clearPersistedVendorRateLimits(db, vendor, {
              bucket: WILDCARD_QUOTA_BUCKET,
              clearedWindows: res.confirmedAllowed,
              clearUnscoped: res.clearUnscoped,
              ...(res.clearedInMemory ? {} : { beforeUpdatedAt: probedAt }),
            });
          }
        }
      }
      if (vendorBucketsAt(vendor, at).length === 0) return hadActive ? "cleared" : "unchanged";
      return recordedAny ? "recorded" : "unchanged";
    },
    currentFetched(vendor, fetched, probedAt, at = now()) {
      return { groups: fetched.groups.filter((group) => group.vendor === vendor).map((group) => {
        const known = evidence.get(vendor, fetchedGroupBucket(vendor, group.id));
        return { ...group, windows: Object.fromEntries(Object.entries(group.windows).flatMap(([key, window]) => {
          if (!isContradicted(key, { window, observedAt: probedAt }, known)) return [[key, window]];
          const live = known.readings.get(key);
          return live === undefined || isFullWindow(live.window) || isResetWindow(live.window, at) || isContradicted(key, live, known) ? [] : [[key, live.window]];
        })) };
      }) };
    },
    hydrateFromRateLimits(entries, at = now()) {
      return hydrateRateLimitEntries(entries, at, fallbackTtlMs, ensureState, commitState);
    },
    clearVendor(vendor) {
      evidence.clearVendor(vendor);
      const prefix = `${vendor}\0`;
      for (const key of [...cache.keys()]) {
        if (key.startsWith(prefix)) cache.delete(key);
      }
      if (db !== undefined) clearPersistedVendorRateLimits(db, vendor, { clearAll: true });
    },
    clearVendorAuth(vendor) {
      const prefix = `${vendor}\0`;
      for (const key of [...cache.keys()]) {
        if (!key.startsWith(prefix)) continue;
        const state = cache.get(key);
        if (state === undefined || state.auth === null) continue;
        state.auth = null;
        commitState(state);
      }
    },
    getActiveBuckets,
    getActive,
    usageEvidence(vendor, at = now()) {
      const gates = new Map(vendorBucketsAt(vendor, at).map((state) => [state.bucket, state]));
      return [...new Set([...evidence.buckets(vendor), ...gates.keys()])].map((bucket) => {
        const gate = gates.get(bucket);
        return {
          ...evidence.get(vendor, bucket),
          bucket,
          limits: [
            ...[...gate?.windows ?? []].map(([window, { resetsAt, observedAt }]) => ({ window, resetsAt, observedAt })),
            ...(gate?.unscoped ? [{ window: null, resetsAt: gate.unscoped.resetsAt, observedAt: gate.unscoped.observedAt }] : []),
          ],
        };
      });
    },
    snapshot(at = now()) {
      const out: Partial<Record<AgentVendor, BucketQuotaObservation[]>> = {};
      for (const key of [...cache.keys()]) {
        const sep = key.indexOf("\0");
        if (sep <= 0) continue;
        const vendor = key.slice(0, sep);
        if (!isAgentVendor(vendor)) continue;
        const state = activeStateOf(vendor, key.slice(sep + 1), at);
        if (state === null) continue;
        const list = out[vendor] ?? [];
        list.push(projectObservation(state));
        out[vendor] = list;
      }
      return out;
    },
  };
}

export function observeDriverQuota(
  store: ObservedQuotaStore,
  vendor: AgentVendor,
  event: DriverEvent,
  options?: { readonly model?: string | null; readonly sessionId?: SessionId; readonly turnStartedAt?: number },
): void {
  const model = options?.model;
  const sessionId = options?.sessionId;
  if (event.type === "rate_limit") store.observeRateLimit(vendor, event.info, { model, at: event.at });
  if (event.type !== "turn.ended") return;
  if (event.ok && !event.interrupted) store.observeTurnSuccess(vendor, { model, ...(options?.turnStartedAt !== undefined ? { startedAt: options.turnStartedAt } : {}) });
  else if (event.error) {
    store.observeTurnError(vendor, event.error.message, {
      subtype: event.error.subtype,
      model,
      ...(sessionId !== undefined ? { sessionId } : {}),
      at: event.at,
    });
  }
}
