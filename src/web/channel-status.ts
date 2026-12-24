import type { FeishuConnectionState } from "../shared/feishu.ts";
import type { HubOrderRow } from "./channels-model.ts";

export const LABELS: Record<FeishuConnectionState, string> = {
  unconfigured: "Not connected",
  registering: "Waiting for scan",
  connecting: "Connecting…",
  awaiting_owner: "Waiting for owner",
  connected: "Connected",
  needs_permission: "Missing permissions",
  auth_failed: "Authentication failed",
  disabled: "Disabled",
};

// Mirrors daemon FeishuService.eligibleForLease(): only ready, synced, enabled, non-auth-failed nodes can take the lease.
const LEASE_ELIGIBLE_STATES: ReadonlySet<FeishuConnectionState> = new Set([
  "connecting",
  "awaiting_owner",
  "needs_permission",
  "connected",
]);

export function canHost(row: HubOrderRow, feishuConfigured: boolean): boolean {
  const node = row.node;
  if (node === null || node.phase !== "ready") return false;
  if (!feishuConfigured) return true;
  if (node.status === null || node.sync === "unconfigured") return false;
  return LEASE_ELIGIBLE_STATES.has(node.status.state);
}
