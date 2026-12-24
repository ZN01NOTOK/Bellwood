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

/** Whether a kept choice still counts for the item that now has its key. Sync itself copies a connector to further providers, so only a source that is gone makes it another one. */
export function choiceHolds({ choice, boundTo }: VendorSyncChoice, hostBound: VendorSyncHostBound | undefined): boolean {
  if (choice === "skip" || hostBound === undefined) return true;
  return boundTo !== undefined && boundTo.app === hostBound.app && boundTo.vendors.every((vendor) => hostBound.sources.some((source) => source.vendor === vendor));
}

export interface VendorSyncPreviewResponse {
  scannedAt: number;
  mcpServers: VendorSyncMcpPreviewItem[];
  skills: VendorSyncSkillPreviewItem[];
  nonSyncable: VendorSyncNonSyncableItem[];
  truncated: boolean;
  hostBoundConfirmSupported?: boolean;
  choices?: VendorSyncChoice[];
}

export interface VendorSyncApplyRequest {
  selectedMcpKeys: string[];
  removeMcpKeys: string[];
  selectedSkillKeys: string[];
  removeSkillKeys: string[];
  confirmedHostBoundMcpKeys?: string[];
}

export interface VendorSyncApplyResponse {
  backupId: string | null;
  syncedMcpCount: number;
  removedMcpCount: number;
  linkedSkillCount: number;
  unlinkedSkillCount: number;
  preservedPrivateSkillCount: number;
  updatedFiles: number;
}
