import { LRUCache } from "lru-cache";
import {
  DriverError,
  type AgentSessionRow,
  type DriverEvent,
  type SessionId,
} from "../../shared/index.ts";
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

export interface DriverFailureInput {
  readonly sessionId?: SessionId;
  readonly vendor: AgentVendor;
  readonly model?: string | null;
  readonly message: string;
  readonly rawError?: string;
  readonly subtype?: string;
  readonly at?: number;
}

export function observeFailure(deps: Pick<DriverQuotaObserverDeps, "models" | "observedQuota">, input: DriverFailureInput): void {
  const { vendor, message, subtype, model = null, sessionId, at } = input;
  const raw = input.rawError ?? message;
  if (vendorFailureOf(raw, vendor)?.kind === "missing") {
    deps.models.report(vendor, "not_installed");
    return;
  }
  const kind = vendorFailureOf(message, vendor)?.kind;
  if (subtype === "account_blocked" || kind === "account_blocked") return;
  if (subtype === "auth_required" || kind === "auth") {
    if (vendorStatusScope(vendor).auth === "vendor") {
      deps.models.report(vendor, "signed_out");
    } else {
      deps.observedQuota.observeTurnError(vendor, message, {
        subtype: "auth_required",
        model,
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(at !== undefined ? { at } : {}),
      });
    }
    return;
  }
  if (subtype === "quota_exceeded" || kind === "quota") {
    deps.observedQuota.observeTurnError(vendor, message, {
      subtype: "quota_exceeded",
      model,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(at !== undefined ? { at } : {}),
    });
  }
}

function parseCallFailure(error: unknown, fallbackVendor: AgentVendor | null): {
  vendor: AgentVendor;
  message: string;
  rawError: string;
  subtype?: string;
} | null {
  if (error instanceof DriverError) {
    const vendor = isAgentVendor(fallbackVendor) ? fallbackVendor : isAgentVendor(error.vendor) ? error.vendor : null;
    if (vendor === null) return null;
    const prefix = `${error.code}: `;
    const detail = error.message.startsWith(prefix) ? error.message.slice(prefix.length) : error.message;
    const subtype = error.code === "quota_exceeded" ? "quota_exceeded" : error.code === "auth_failed" ? "auth_required" : undefined;
    return { vendor, message: detail, rawError: error.message, ...(subtype !== undefined ? { subtype } : {}) };
  }
  if (!isAgentVendor(fallbackVendor)) return null;
  const raw = error instanceof Error ? error.message : String(error);
  return { vendor: fallbackVendor, message: raw, rawError: raw };
}

export function observeCallError(
  deps: DriverQuotaObserverDeps,
  sessionId: SessionId,
  error: unknown,
  options?: { readonly trackedModel?: string | null; readonly at?: number },
): void {
  const session = deps.sessions.get(sessionId);
  const fallbackVendor = isAgentVendor(session?.vendor) ? session.vendor : null;
  const parsed = parseCallFailure(error, fallbackVendor);
  if (parsed === null) return;
  const model = session?.model ?? options?.trackedModel ?? deps.models.current(parsed.vendor)?.defaultModelId ?? null;
  observeFailure(deps, {
    sessionId,
    vendor: parsed.vendor,
    model,
    message: parsed.message,
    rawError: parsed.rawError,
    ...(parsed.subtype !== undefined ? { subtype: parsed.subtype } : {}),
    ...(options?.at !== undefined ? { at: options.at } : {}),
  });
}

export interface DriverQuotaObserver {
  (sessionId: SessionId, event: DriverEvent): void;
  observeCallError(sessionId: SessionId, error: unknown, at?: number): void;
}

export function createDriverQuotaObserver(deps: DriverQuotaObserverDeps): DriverQuotaObserver {
  const activeModels = new LRUCache<SessionId, string>({ max: deps.maxTrackedSessions ?? OBSERVED_SESSION_MODELS_MAX });
  const turnStarts = new LRUCache<SessionId, number>({ max: deps.maxTrackedSessions ?? OBSERVED_SESSION_MODELS_MAX });
  const onEvent = (sessionId: SessionId, event: DriverEvent): void => {
    if (event.type === "session.exited") {
      activeModels.delete(sessionId);
      turnStarts.delete(sessionId);
      return;
    }
    if ((event.type === "message.processing" || event.type === "turn.started") && !turnStarts.has(sessionId)) turnStarts.set(sessionId, event.at);
    const turnStartedAt = turnStarts.get(sessionId);
    if (event.type === "turn.ended") turnStarts.delete(sessionId);
    const session = deps.sessions.get(sessionId);
    const vendor = session?.vendor;
    if (!isAgentVendor(vendor)) return;
    if (event.type === "session.started") {
      if (event.model !== null && event.model.trim() !== "") activeModels.set(sessionId, event.model.trim());
      deps.models.report(vendor, "available");
      return;
    }
    const model = session?.model ?? activeModels.get(sessionId) ?? deps.models.current(vendor)?.defaultModelId ?? null;
    if (event.type === "turn.ended" && !event.ok && event.error) {
      observeFailure(deps, {
        sessionId,
        vendor,
        model,
        message: event.error.message,
        subtype: event.error.subtype,
        at: event.at,
      });
      return;
    }
    observeDriverQuota(deps.observedQuota, vendor, event, { model, sessionId, ...(turnStartedAt !== undefined ? { turnStartedAt } : {}) });
  };
  onEvent.observeCallError = (sessionId: SessionId, error: unknown, at?: number): void => {
    observeCallError(deps, sessionId, error, {
      trackedModel: activeModels.get(sessionId) ?? null,
      ...(at !== undefined ? { at } : {}),
    });
  };
  return onEvent;
}
