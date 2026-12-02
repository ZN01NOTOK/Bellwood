import { LRUCache } from "lru-cache";
import type { AgentSessionRow, DriverEvent, SessionId } from "../../shared/index.ts";
import { OBSERVED_SESSION_MODELS_MAX } from "../../shared/limits.ts";
import {
  isAgentVendor,
  vendorFailureOf,
  vendorStatusScope,
  type AgentVendor,
  type ModelCatalog,
  type VendorAvailability,
} from "../../shared/vendors.ts";
import { observeDriverQuota, type ObservedQuotaStore } from "./observed-quota.ts";

export interface DriverQuotaObserverDeps {
  readonly sessions: { get(sessionId: SessionId): Pick<AgentSessionRow, "vendor" | "model"> | null | undefined };
  readonly models: {
    current(vendor: AgentVendor): Pick<ModelCatalog, "defaultModelId"> | null;
    report(vendor: AgentVendor, availability: VendorAvailability): void;
  };
  readonly observedQuota: ObservedQuotaStore;
  readonly maxTrackedSessions?: number;
}

export function createDriverQuotaObserver(deps: DriverQuotaObserverDeps): (sessionId: SessionId, event: DriverEvent) => void {
  const activeModels = new LRUCache<SessionId, string>({ max: deps.maxTrackedSessions ?? OBSERVED_SESSION_MODELS_MAX });
  return (sessionId, event) => {
    if (event.type === "session.exited") {
      activeModels.delete(sessionId);
      return;
    }
    const session = deps.sessions.get(sessionId);
    const vendor = session?.vendor;
    if (!isAgentVendor(vendor)) return;
    if (event.type === "session.started") {
      if (event.model !== null && event.model.trim() !== "") activeModels.set(sessionId, event.model.trim());
      deps.models.report(vendor, "available");
      return;
    }
    const model = session?.model ?? activeModels.get(sessionId) ?? deps.models.current(vendor)?.defaultModelId ?? null;
    observeDriverQuota(deps.observedQuota, vendor, event, { model });
    if (event.type === "turn.ended" && !event.ok && event.error && vendorStatusScope(vendor).auth === "vendor") {
      const isAuth =
        event.error.subtype !== "account_blocked" &&
        (event.error.subtype === "auth_required" || vendorFailureOf(event.error.message, vendor)?.kind === "auth");
      if (isAuth) deps.models.report(vendor, "signed_out");
    }
  };
}
