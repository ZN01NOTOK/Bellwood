import type { QuotaResponse } from "../../shared/api.ts";
import type { RateLimitWindow } from "../../shared/domain.ts";
import { QUOTA_FRESH_TTL_MS } from "../../shared/limits.ts";
import { WILDCARD_QUOTA_BUCKET, fetchedGroupBucket, vendorSpec, type AgentVendor } from "../../shared/vendors.ts";
import { isFullWindow, isResetWindow, supersedes, type BucketUsage, type LiveReading } from "./usage-evidence.ts";

type QuotaGroup = QuotaResponse["groups"][number];

export interface ProbeReading {
  readonly groups: QuotaResponse["groups"];
  readonly startedAt: number;
  readonly settledAt: number;
}

export interface UsageProjection {
  readonly groups: QuotaResponse["groups"];
  /** Receipt time of the oldest displayed reading, or the projection time when only enforced limits remain. */
  readonly fetchedAt: number | null;
  /** Whether the probe is fresh and no later evidence took one of its windows off the display. */
  readonly probeCurrent: boolean;
}

interface Candidate extends LiveReading {
  readonly receivedAt: number;
}

const isFresh = (receivedAt: number, at: number) => at - receivedAt < QUOTA_FRESH_TTL_MS;

const limitWindow = (resetsAt: number | null): RateLimitWindow => ({ utilization: 1, status: "rejected", resetsAt: resetsAt ?? 0 });

function latestReading(probe: Candidate | undefined, live: LiveReading | undefined, at: number): Candidate | undefined {
  const current = live && { ...live, receivedAt: live.observedAt };
  if (!current || (!isFullWindow(current.window) && !isFresh(current.receivedAt, at))) return probe;
  // An expired full reading still contradicts a probe that started before it.
  return probe === undefined || supersedes(current, probe) ? current : probe;
}

function projectGroup(
  vendor: AgentVendor,
  id: string,
  probe: ProbeReading | null,
  own: BucketUsage | undefined,
  wildcard: BucketUsage | undefined,
  at: number,
): { windows: QuotaGroup["windows"]; receivedAt: number[] } {
  const windows: QuotaGroup["windows"] = {};
  const receivedAt: number[] = [];
  const keys = vendorSpec(vendor).quota?.windows ?? [];
  const limits = [...own?.limits ?? [], ...wildcard?.limits ?? []];
  const shownLimits = keys.filter((key) => limits.some((limit) => limit.window === key));
  const unscoped = shownLimits.length > 0 ? [] : limits.filter((limit) => !keys.some((key) => key === limit.window));
  const limitedSince = Math.max(own?.unscopedLimitAt ?? -Infinity, wildcard?.unscopedLimitAt ?? -Infinity);
  const probed = probe?.groups.find((group) => group.id === id)?.windows;
  for (const key of keys) {
    if (shownLimits.includes(key)) {
      const resets = limits.flatMap((limit) => limit.window === key && limit.resetsAt !== null ? [limit.resetsAt] : []);
      windows[key] = limitWindow(resets.length > 0 ? Math.max(...resets) : null);
      continue;
    }
    if (unscoped.some((limit) => limit.window === null)) continue;
    const window = probed?.[key];
    const reading = latestReading(window && { window, observedAt: probe!.startedAt, receivedAt: probe!.settledAt }, own?.readings.get(key), at);
    if (!reading || isResetWindow(reading.window, at) || !isFresh(reading.receivedAt, at) || reading.observedAt <= limitedSince) continue;
    const full = isFullWindow(reading.window);
    if (full && own?.succeededFrom != null && reading.observedAt < own.succeededFrom) continue;
    windows[key] = full ? limitWindow(reading.window.resetsAt) : reading.window;
    receivedAt.push(reading.receivedAt);
  }
  if (unscoped.length > 0) windows.unscoped = limitWindow(unscoped.reduce<number | null>((max, { resetsAt }) => resetsAt === null ? max : Math.max(max ?? 0, resetsAt), null));
  return { windows, receivedAt };
}

/** Combines the last probe, live session readings and the dispatch gate into what Usage displays at `at`. */
export function projectUsage(vendor: AgentVendor, probe: ProbeReading | null, usage: readonly BucketUsage[], at: number): UsageProjection {
  const bucketUsage = (bucket: string) => usage.find((entry) => entry.bucket === bucket);
  const ids = vendorSpec(vendor).quota?.fetched?.groups.map((group) => group.key) ?? [vendor];
  const groups: QuotaGroup[] = [];
  const receivedAt: number[] = [];
  for (const id of ids) {
    const bucket = fetchedGroupBucket(vendor, id);
    const projected = projectGroup(vendor, id, probe, bucketUsage(bucket), bucket === WILDCARD_QUOTA_BUCKET ? undefined : bucketUsage(WILDCARD_QUOTA_BUCKET), at);
    if (Object.keys(projected.windows).length === 0) continue;
    groups.push({ vendor, id, windows: projected.windows });
    receivedAt.push(...projected.receivedAt);
  }
  return {
    groups,
    fetchedAt: groups.length === 0 ? null : receivedAt.length > 0 ? Math.min(...receivedAt) : at,
    probeCurrent: probe !== null && isFresh(probe.settledAt, at) && probe.groups.every((group) => {
      const shown = groups.find((candidate) => candidate.id === group.id)?.windows;
      return Object.keys(group.windows).every((key) => shown?.[key as keyof typeof shown] !== undefined);
    }),
  };
}
