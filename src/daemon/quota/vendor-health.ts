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
  if (wildcard === null) return scoped;
  if (scoped === null) return wildcard;
  if (wildcard.kind !== scoped.kind) {
    return wildcard.kind === "auth_failed" ? wildcard : scoped;
  }
  const wildDeadline = wildcard.resetsAt !== null ? wildcard.resetsAt * 1000 : wildcard.expiresAt;
  const scopedDeadline = scoped.resetsAt !== null ? scoped.resetsAt * 1000 : scoped.expiresAt;
  return scopedDeadline >= wildDeadline ? scoped : wildcard;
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
  const kind = vendorFailureOf(raw, vendor)?.kind;
  return kind === "auth" || kind === "quota" || kind === "missing";
}
