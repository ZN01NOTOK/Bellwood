import { normalizeHealthVendor, type ConversationId, type HealthEntry, type SessionId } from "../shared/domain.ts";
import { sessionOf } from "../shared/reminders.ts";
import { isAgentVendor, type AgentVendor } from "../shared/vendors.ts";
import type { HubState } from "./state.ts";

const failing = new WeakMap<HealthEntry[], HealthEntry[]>();
const scoped = new WeakMap<HealthEntry[], Map<string, HealthEntry[]>>();

export function failingHealth(state: HubState): HealthEntry[] {
  const cached = failing.get(state.health);
  if (cached) return cached;
  const entries = state.health.filter((entry) => entry.lastError !== null);
  failing.set(state.health, entries);
  return entries;
}

export function filterHealth(entries: HealthEntry[], relevant: ReadonlySet<string>): HealthEntry[] {
  let byScope = scoped.get(entries);
  if (!byScope) {
    byScope = new Map();
    scoped.set(entries, byScope);
  }
  const key = [...relevant].filter(isAgentVendor).sort().join(",");
  const cached = byScope.get(key);
  if (cached) return cached;
  const visible = entries.filter((entry) => {
    const vendor = normalizeHealthVendor(entry.module, entry.vendor);
    return vendor === null || relevant.has(vendor);
  });
  const result = visible.length === entries.length ? entries : visible;
  byScope.set(key, result);
  return result;
}

export function messageVendorOf(state: HubState, conversationId: ConversationId, sessionId?: SessionId | null): AgentVendor | undefined {
  const session = sessionId == null ? sessionOf(state, conversationId)
    : state.sessions.find((row) => row.sessionId === sessionId && row.conversationId === conversationId);
  return isAgentVendor(session?.vendor) ? session.vendor : undefined;
}
