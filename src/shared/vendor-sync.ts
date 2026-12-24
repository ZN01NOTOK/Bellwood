import type { AgentVendor } from "./vendors.ts";

export type McpTransportKind = "stdio" | "http" | "sse";

export type VendorSyncItemVendorStatus =
  | "present"
  | "will_add"
  | "kept"
  | "mcp_remote"
  | "native"
  | "symlink"
  | "will_link"
  | "conflict";

export interface VendorSyncVendorBadge {
  vendor: AgentVendor;
  label: string;
  status: VendorSyncItemVendorStatus;
}

export interface VendorSyncHostBound {
  app?: string;
  sources: Array<{ vendor: AgentVendor; label: string }>;
  reason: string;
}

export interface VendorSyncMcpPreviewItem {
  key: string;
  name: string;
  transport: McpTransportKind;
  maskedTarget: string;
  maskedAuth: string[];
  usesMcpRemoteBridge: boolean;
  hostBound?: VendorSyncHostBound;
  vendors: VendorSyncVendorBadge[];
}

export interface VendorSyncSkillPreviewItem {
  key: string;
  name: string;
  scope: "global" | "project";
  projectLabel?: string;
  sourcePath: string;
  vendors: VendorSyncVendorBadge[];
}

export interface VendorSyncNonSyncableItem {
  key: string;
  name: string;
  vendor: AgentVendor;
  vendorLabel: string;
  kind: "cloud_connector" | "oauth_mcp";
  reason: string;
}

/** The app and the providers that an app's connector came from when the user turned it on. */
export interface VendorSyncBinding {
  app?: string;
  vendors: AgentVendor[];
}

export interface VendorSyncChoice {
  kind: "mcp" | "skill";
  key: string;
  choice: "sync" | "skip";
  /** Only with "sync" for an item that is host-bound. Without it, the choice confirms no such item. */
  boundTo?: VendorSyncBinding;
}

export const bindingOf = ({ app, sources }: VendorSyncHostBound): VendorSyncBinding => ({ ...(app !== undefined && { app }), vendors: sources.map(({ vendor }) => vendor) });

/** Whether a confirmation counts for the item that now has its key. Sync itself copies a connector to further providers, so only a source that is gone makes it another one. */
export function bindingHolds(boundTo: VendorSyncBinding | undefined, hostBound: Pick<VendorSyncHostBound, "app" | "sources"> | undefined): boolean {
  if (hostBound === undefined) return true;
  return boundTo !== undefined && boundTo.app === hostBound.app && boundTo.vendors.every((vendor) => hostBound.sources.some((source) => source.vendor === vendor));
}

export const choiceHolds = ({ choice, boundTo }: VendorSyncChoice, hostBound: VendorSyncHostBound | undefined): boolean => choice === "skip" || bindingHolds(boundTo, hostBound);

export interface VendorSyncPreviewResponse {
  scannedAt: number;
  mcpServers: VendorSyncMcpPreviewItem[];
  skills: VendorSyncSkillPreviewItem[];
  nonSyncable: VendorSyncNonSyncableItem[];
  truncated: boolean;
  /** The computer takes confirmations by key alone. Current ones say so too, so that an older page sends them and is told why they do not count. */
  hostBoundConfirmSupported?: boolean;
  /** The computer checks what a confirmation was for. Without it, no app's connector may be sent. */
  hostBoundIdentitySupported?: boolean;
  choices?: VendorSyncChoice[];
}

export interface VendorSyncConfirmation {
  key: string;
  boundTo: VendorSyncBinding;
}

export interface VendorSyncApplyRequest {
  selectedMcpKeys: string[];
  removeMcpKeys: string[];
  selectedSkillKeys: string[];
  removeSkillKeys: string[];
  confirmedHostBound?: VendorSyncConfirmation[];
  /** Only for older computers, always empty: it keeps them from copying a connector that became part of an app since the preview. */
  confirmedHostBoundMcpKeys?: string[];
}

export interface VendorSyncApplyResponse {
  backupId: string | null;
  syncedMcpCount: number;
  /** Selected, but part of an app that was not confirmed as it is now, so not copied. Older computers do not say. */
  unconfirmedMcpKeys?: string[];
  removedMcpCount: number;
  linkedSkillCount: number;
  unlinkedSkillCount: number;
  preservedPrivateSkillCount: number;
  updatedFiles: number;
}
