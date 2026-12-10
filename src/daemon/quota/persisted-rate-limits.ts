import type { Db } from "../store/db.ts";
import type { RateLimitInfo, RateLimitWindow, SessionId } from "../../shared/domain.ts";
import { OBSERVED_QUOTA_CACHE_MAX, OBSERVED_QUOTA_FALLBACK_TTL_MS } from "../../shared/limits.ts";
import { isAgentVendor, resolveQuotaBucket, type AgentVendor } from "../../shared/vendors.ts";

export interface PersistedSessionRateLimit {
  readonly vendor: AgentVendor;
  readonly model?: string | null;
  readonly rateLimit: RateLimitInfo;
  readonly updatedAt: number;
}

export interface ClearPersistedRateLimitsSpec {
  readonly bucket?: string;
  readonly clearAll?: boolean;
  readonly clearedWindows?: ReadonlySet<string>;
  readonly clearUnscoped?: boolean;
  readonly beforeUpdatedAt?: number;
}

export function isValidRateLimitWindow(value: unknown): value is RateLimitWindow {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const w = value as Record<string, unknown>;
  return (
    typeof w.utilization === "number" && Number.isFinite(w.utilization) &&
    typeof w.resetsAt === "number" && Number.isFinite(w.resetsAt) &&
    typeof w.status === "string"
  );
}

export function validRateLimitWindows(info: RateLimitInfo | null | undefined): Array<[string, RateLimitWindow]> {
  if (info === null || info === undefined) return [];
  const raw = info.windows as unknown;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [];
  return Object.entries(raw as Record<string, unknown>).filter((entry): entry is [string, RateLimitWindow] =>
    isValidRateLimitWindow(entry[1]),
  );
}

// Persisted RateLimitInfo cleared by dropRateLimitRejection keeps utilization=1 with status="allowed"; respect explicit allowed status.
export function isRateLimitWindowExhausted(window: RateLimitWindow): boolean {
  if (window.status === "rejected") return true;
  if (window.status === "allowed" || window.status === "allowed_warning") return false;
  return Number.isFinite(window.utilization) && window.utilization >= 1;
}

export function isRateLimitWindowConfirmedAllowed(window: RateLimitWindow): boolean {
  return window.status !== "rejected" && Number.isFinite(window.utilization) && window.utilization < 1;
}

function isObservationTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function persistedObservedAt(observedAt: unknown, updatedAt: number): number {
  return isObservationTime(observedAt) ? Math.min(observedAt, updatedAt) : updatedAt;
}

function parsePersistedRateLimit(rawJson: string): RateLimitInfo | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.status !== "string") return null;
  if (typeof obj.windows !== "object" || obj.windows === null || Array.isArray(obj.windows)) return null;
  const windows: Record<string, RateLimitWindow> = {};
  for (const [key, value] of Object.entries(obj.windows as Record<string, unknown>)) {
    if (isValidRateLimitWindow(value)) windows[key] = value;
  }
  const resetsAt = typeof obj.resetsAt === "number" && Number.isFinite(obj.resetsAt) ? obj.resetsAt : null;
  const observedAt = isObservationTime(obj.observedAt) ? obj.observedAt : undefined;
  const bucket = typeof obj.bucket === "string" && obj.bucket.trim() !== "" ? obj.bucket.trim() : undefined;
  return {
    status: obj.status,
    resetsAt,
    windows,
    ...(observedAt === undefined ? {} : { observedAt }),
    ...(bucket === undefined ? {} : { bucket }),
  };
}

function clearPersistedRateLimitJson(
  rawJson: string,
  spec: ClearPersistedRateLimitsSpec,
): { readonly changed: boolean; readonly next: RateLimitInfo | null } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { changed: false, next: null };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { changed: false, next: null };
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.status !== "string") return { changed: false, next: null };
  if (typeof obj.windows !== "object" || obj.windows === null || Array.isArray(obj.windows)) {
    return obj.status === "rejected" && (spec.clearAll === true || spec.clearUnscoped === true)
      ? { changed: true, next: null }
      : { changed: false, next: null };
  }
  const info = parsePersistedRateLimit(rawJson);
  if (info === null) return { changed: false, next: null };
  const nextWindows: Record<string, RateLimitWindow> = { ...info.windows };
  let changed = false;
  let clearedOwnedTopReset = false;
  for (const [k, w] of Object.entries(info.windows)) {
    if (!isRateLimitWindowExhausted(w)) continue;
    if (spec.clearAll === true || spec.clearedWindows?.has(k) === true) {
      if (w.resetsAt > 0 && w.resetsAt === info.resetsAt) clearedOwnedTopReset = true;
      const { observedAt: _ignored, ...rest } = w;
      nextWindows[k] = { ...rest, status: "allowed" };
      changed = true;
    }
  }
  const remainingExhausted = Object.values(nextWindows).filter(isRateLimitWindowExhausted);
  if (remainingExhausted.length > 0) {
    if (!changed) return { changed: false, next: null };
    const resets = remainingExhausted.map((w) => w.resetsAt).filter((r) => Number.isFinite(r) && r > 0);
    return {
      changed: true,
      next: {
        ...info,
        status: "rejected",
        resetsAt: resets.length > 0 ? Math.max(...resets) : (clearedOwnedTopReset ? null : info.resetsAt),
        windows: nextWindows,
      },
    };
  }
  const clearTopLevel = changed || (info.status === "rejected" && (spec.clearAll === true || spec.clearUnscoped === true));
  if (!clearTopLevel) return { changed: false, next: null };
  return Object.keys(nextWindows).length === 0
    ? { changed: true, next: null }
    : { changed: true, next: { ...info, status: "allowed", windows: nextWindows } };
}

export function clearPersistedVendorRateLimits(db: Db, vendor: AgentVendor, spec: ClearPersistedRateLimitsSpec): number {
  const rows =
    spec.beforeUpdatedAt !== undefined
      ? db.all<{ id: number; model: string | null; rate_limit: string }>(
          "SELECT id, model, rate_limit FROM agent_sessions WHERE vendor = ? AND rate_limit IS NOT NULL AND updated_at < ?",
          vendor,
          spec.beforeUpdatedAt,
        )
      : db.all<{ id: number; model: string | null; rate_limit: string }>(
          "SELECT id, model, rate_limit FROM agent_sessions WHERE vendor = ? AND rate_limit IS NOT NULL",
          vendor,
        );
  let updated = 0;
  for (const row of rows) {
    const rowBucket = parsePersistedRateLimit(row.rate_limit)?.bucket ?? resolveQuotaBucket(vendor, row.model);
    if (spec.bucket !== undefined && rowBucket !== spec.bucket) continue;
    const result = clearPersistedRateLimitJson(row.rate_limit, spec);
    if (!result.changed) continue;
    db.run(
      "UPDATE agent_sessions SET rate_limit = ? WHERE id = ?",
      result.next === null ? null : JSON.stringify(result.next),
      row.id,
    );
    updated += 1;
  }
  return updated;
}

export function persistObservedSessionRateLimit(
  db: Db,
  sessionId: SessionId,
  vendor: AgentVendor,
  bucket: string,
  resetsAt: number | null,
  at: number,
): boolean {
  const existing = db.get<{ vendor: string; model: string | null; rate_limit: string | null; updated_at: number }>(
    "SELECT vendor, model, rate_limit, updated_at FROM agent_sessions WHERE id = ?",
    sessionId,
  );
  if (existing === undefined || existing.vendor !== vendor) return false;
  const prev = existing.rate_limit === null ? null : parsePersistedRateLimit(existing.rate_limit);
  const windows: Record<string, RateLimitWindow> = {};
  const candidateResets: number[] = [];
  if (resetsAt !== null && resetsAt * 1000 > at) candidateResets.push(resetsAt);
  if (prev !== null) {
    for (const [key, w] of Object.entries(prev.windows)) {
      if (isRateLimitWindowExhausted(w)) {
        const obsAt = persistedObservedAt(w.observedAt, existing.updated_at);
        const expired = w.resetsAt > 0 ? w.resetsAt * 1000 <= at : obsAt + OBSERVED_QUOTA_FALLBACK_TTL_MS <= at;
        if (expired) continue;
        windows[key] = w.resetsAt > 0 ? w : { ...w, observedAt: obsAt };
        if (w.resetsAt > 0) candidateResets.push(w.resetsAt);
      } else {
        windows[key] = w;
      }
    }
  }
  const mergedResetsAt = candidateResets.length > 0 ? Math.max(...candidateResets) : resetsAt;
  const defaultBucket = resolveQuotaBucket(vendor, existing.model);
  const next: RateLimitInfo = {
    status: "rejected",
    resetsAt: mergedResetsAt,
    windows,
    observedAt: at,
    ...(bucket !== defaultBucket ? { bucket } : {}),
  };
  db.run(
    "UPDATE agent_sessions SET rate_limit = ?, updated_at = ? WHERE id = ?",
    JSON.stringify(next),
    Math.max(existing.updated_at, at),
    sessionId,
  );
  return true;
}

export function loadPersistedSessionRateLimits(db: Db): PersistedSessionRateLimit[] {
  const bucketKeySql = "COALESCE(CASE WHEN json_valid(rate_limit) = 1 THEN json_extract(rate_limit, '$.bucket') END, model, '')";
  const rows = db.all<{ vendor: string; model: string | null; rate_limit: string; updated_at: number }>(
    `SELECT vendor, model, rate_limit, updated_at FROM (
      SELECT vendor, model, rate_limit, updated_at,
        ROW_NUMBER() OVER (PARTITION BY vendor, ${bucketKeySql} ORDER BY updated_at DESC, id DESC) AS rn
      FROM agent_sessions
      WHERE rate_limit IS NOT NULL
    ) WHERE rn <= 4 ORDER BY updated_at DESC LIMIT ${OBSERVED_QUOTA_CACHE_MAX * 2}`,
  );
  const out: PersistedSessionRateLimit[] = [];
  for (const row of rows) {
    if (!isAgentVendor(row.vendor)) continue;
    const rateLimit = parsePersistedRateLimit(row.rate_limit);
    if (rateLimit !== null) out.push({ vendor: row.vendor, model: row.model, rateLimit, updatedAt: row.updated_at });
  }
  return out;
}
