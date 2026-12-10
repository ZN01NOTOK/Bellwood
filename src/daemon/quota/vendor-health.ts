import { isNestedMacOsSandboxError, parseSandboxUnavailableError } from "../../shared/errors.ts";
import {
  WILDCARD_QUOTA_BUCKET,
  resolveQuotaBucket,
  vendorFailureOf,
  type AgentVendor,
  type ModelCatalog,
  type VendorAvailability,
} from "../../shared/vendors.ts";
import type { BucketQuotaObservation, ObservedQuotaStore } from "./observed-quota.ts";

export type ActiveQuotaReader = Pick<ObservedQuotaStore, "getActive">;

export interface QuotaLookupOptions {
  readonly defaultModelId?: string | null;
  readonly at?: number;
}

function nonEmptyModel(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function isObservationActive(obs: BucketQuotaObservation | null, at?: number): obs is BucketQuotaObservation {
  if (obs === null) return false;
  if (at === undefined) return true;
  if (obs.expiresAt <= at) return false;
  if (obs.kind === "limited" && obs.resetsAt !== null && obs.resetsAt * 1000 <= at) return false;
  return true;
}

export function activeQuotaObservation(
  observedQuota: ActiveQuotaReader | null | undefined,
  vendor: AgentVendor,
  model?: string | null,
  options?: QuotaLookupOptions,
): BucketQuotaObservation | null {
  if (!observedQuota) return null;
  const at = options?.at;
  const effectiveModel = nonEmptyModel(model) ?? nonEmptyModel(options?.defaultModelId);
  const wildcard = observedQuota.getActive(vendor, {
    bucket: WILDCARD_QUOTA_BUCKET,
    ...(at !== undefined ? { at } : {}),
  });
  const bucket = resolveQuotaBucket(vendor, effectiveModel);
  const scoped =
    bucket === WILDCARD_QUOTA_BUCKET
      ? null
      : observedQuota.getActive(vendor, {
          bucket,
          ...(at !== undefined ? { at } : {}),
        });
  const activeWildcard = isObservationActive(wildcard, at) ? wildcard : null;
  const activeScoped = isObservationActive(scoped, at) ? scoped : null;
  if (activeWildcard === null) return activeScoped;
  if (activeScoped === null) return activeWildcard;
  if (activeWildcard.kind !== activeScoped.kind) {
    return activeWildcard.kind === "auth_failed" ? activeWildcard : activeScoped;
  }
  const wildDeadline = activeWildcard.resetsAt !== null ? activeWildcard.resetsAt * 1000 : activeWildcard.expiresAt;
  const scopedDeadline = activeScoped.resetsAt !== null ? activeScoped.resetsAt * 1000 : activeScoped.expiresAt;
  return scopedDeadline >= wildDeadline ? activeScoped : activeWildcard;
}

export type VendorModelHealth =
  | { readonly healthy: true; readonly availability: VendorAvailability }
  | {
      readonly healthy: false;
      readonly reason: "not_installed" | "signed_out";
      readonly availability: "not_installed" | "signed_out";
    }
  | {
      readonly healthy: false;
      readonly reason: "limited" | "auth_failed";
      readonly availability: VendorAvailability;
      readonly quota: BucketQuotaObservation;
    };

export interface VendorHealthDeps {
  readonly availability: (vendor: AgentVendor) => VendorAvailability;
  readonly defaultModelId?: (vendor: AgentVendor) => string | null;
  readonly observedQuota?: ActiveQuotaReader | null;
  readonly now?: () => number;
}

export function checkVendorModelHealth(
  deps: VendorHealthDeps,
  vendor: AgentVendor,
  model?: string | null,
  at = (deps.now ?? Date.now)(),
): VendorModelHealth {
  const availability = deps.availability(vendor);
  if (availability === "not_installed" || availability === "signed_out") {
    return { healthy: false, reason: availability, availability };
  }
  const quota = activeQuotaObservation(deps.observedQuota, vendor, model, {
    defaultModelId: deps.defaultModelId?.(vendor) ?? null,
    at,
  });
  if (quota !== null) {
    return { healthy: false, reason: quota.kind, availability, quota };
  }
  return { healthy: true, availability };
}

export function createCatalogModelBlockPredicate(
  catalogs: readonly ModelCatalog[],
  observedQuota: ActiveQuotaReader | null | undefined,
  now = Date.now,
): (vendor: AgentVendor, model: string) => boolean {
  const byVendor = new Map<AgentVendor, ModelCatalog>();
  for (const c of catalogs) byVendor.set(c.vendor, c);
  return (vendor, model) =>
    !checkVendorModelHealth(
      {
        availability: (v) => byVendor.get(v)?.availability ?? "unknown",
        defaultModelId: (v) => byVendor.get(v)?.defaultModelId ?? null,
        observedQuota,
        now,
      },
      vendor,
      model,
    ).healthy;
}

export function isRetryableVendorSwitchFailure(raw: string, vendor: AgentVendor): boolean {
  if (isNestedMacOsSandboxError(raw) || parseSandboxUnavailableError(raw) !== null) return false;
  const kind = vendorFailureOf(raw, vendor)?.kind;
  return kind === "auth" || kind === "quota" || kind === "missing";
}
