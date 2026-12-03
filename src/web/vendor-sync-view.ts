import type {
  VendorSyncItemVendorStatus,
  VendorSyncMcpPreviewItem,
  VendorSyncPreviewResponse,
  VendorSyncSkillPreviewItem,
  VendorSyncVendorBadge,
} from "../shared/index.ts";

const VENDOR_STATUS_LABELS: Readonly<Record<VendorSyncItemVendorStatus, string>> = {
  present: "Synced",
  will_add: "Add",
  kept: "Kept existing",
  mcp_remote: "mcp-remote",
  native: "Native",
  symlink: "Linked",
  will_link: "Link",
  conflict: "Private preserved",
};

export interface VendorSyncDisplayBadge {
  readonly vendor: VendorSyncVendorBadge["vendor"];
  readonly label: string;
  readonly statusText: string;
  readonly tone: "neutral" | "danger";
}

export interface VendorSyncRemovalSummary {
  readonly mcpCount: number;
  readonly skillCount: number;
  readonly total: number;
}

const uncheckedHostBoundBadgesCache = new WeakMap<readonly VendorSyncVendorBadge[], readonly VendorSyncVendorBadge[]>();
const checkedDisplayBadgesCache = new WeakMap<readonly VendorSyncVendorBadge[], readonly VendorSyncDisplayBadge[]>();
const uncheckedHostBoundDisplayCache = new WeakMap<readonly VendorSyncVendorBadge[], readonly VendorSyncDisplayBadge[]>();
const uncheckedRemoveMcpDisplayCache = new WeakMap<readonly VendorSyncVendorBadge[], readonly VendorSyncDisplayBadge[]>();
const uncheckedSkillDisplayCache = new WeakMap<readonly VendorSyncVendorBadge[], readonly VendorSyncDisplayBadge[]>();

export function visibleMcpVendorBadges(
  item: VendorSyncMcpPreviewItem,
  checked: boolean,
): readonly VendorSyncVendorBadge[] {
  if (!item.hostBound || checked) return item.vendors;
  const cached = uncheckedHostBoundBadgesCache.get(item.vendors);
  if (cached !== undefined) return cached;
  const filtered = item.vendors.filter((badge) => badge.status !== "will_add" && badge.status !== "mcp_remote");
  uncheckedHostBoundBadgesCache.set(item.vendors, filtered);
  return filtered;
}

function toNeutralDisplayBadges(badges: readonly VendorSyncVendorBadge[]): readonly VendorSyncDisplayBadge[] {
  const cached = checkedDisplayBadgesCache.get(badges);
  if (cached !== undefined) return cached;
  const computed: VendorSyncDisplayBadge[] = badges.map((badge) => ({
    vendor: badge.vendor,
    label: badge.label,
    statusText: VENDOR_STATUS_LABELS[badge.status],
    tone: "neutral",
  }));
  checkedDisplayBadgesCache.set(badges, computed);
  return computed;
}

export function mcpSyncDisplayBadges(
  item: VendorSyncMcpPreviewItem,
  checked: boolean,
): readonly VendorSyncDisplayBadge[] {
  if (checked) return toNeutralDisplayBadges(item.vendors);
  if (item.hostBound) {
    const cached = uncheckedHostBoundDisplayCache.get(item.vendors);
    if (cached !== undefined) return cached;
    const computed: VendorSyncDisplayBadge[] = visibleMcpVendorBadges(item, false).map((badge) => ({
      vendor: badge.vendor,
      label: badge.label,
      statusText: VENDOR_STATUS_LABELS[badge.status],
      tone: "neutral",
    }));
    uncheckedHostBoundDisplayCache.set(item.vendors, computed);
    return computed;
  }
  const cached = uncheckedRemoveMcpDisplayCache.get(item.vendors);
  if (cached !== undefined) return cached;
  const computed: VendorSyncDisplayBadge[] = [];
  for (const badge of item.vendors) {
    if (badge.status === "present" || badge.status === "kept") {
      computed.push({ vendor: badge.vendor, label: badge.label, statusText: "Remove", tone: "danger" });
    }
  }
  uncheckedRemoveMcpDisplayCache.set(item.vendors, computed);
  return computed;
}

export function skillWillBeRemovedOnSync(item: VendorSyncSkillPreviewItem): boolean {
  return item.vendors.some((badge) => badge.status === "symlink");
}

export function skillSyncDisplayBadges(
  item: VendorSyncSkillPreviewItem,
  checked: boolean,
): readonly VendorSyncDisplayBadge[] {
  if (checked) return toNeutralDisplayBadges(item.vendors);
  const cached = uncheckedSkillDisplayCache.get(item.vendors);
  if (cached !== undefined) return cached;
  const computed: VendorSyncDisplayBadge[] = [];
  for (const badge of item.vendors) {
    if (badge.status === "will_link") continue;
    if (badge.status === "symlink") {
      computed.push({ vendor: badge.vendor, label: badge.label, statusText: "Remove", tone: "danger" });
      continue;
    }
    computed.push({
      vendor: badge.vendor,
      label: badge.label,
      statusText: VENDOR_STATUS_LABELS[badge.status],
      tone: "neutral",
    });
  }
  uncheckedSkillDisplayCache.set(item.vendors, computed);
  return computed;
}

export function vendorSyncRemovalSummary(
  preview: VendorSyncPreviewResponse | null,
  checkedMcp: ReadonlySet<string>,
  checkedSkills: ReadonlySet<string>,
): VendorSyncRemovalSummary {
  if (preview === null) return { mcpCount: 0, skillCount: 0, total: 0 };
  let mcpCount = 0;
  for (const item of preview.mcpServers) {
    if (!item.hostBound && !checkedMcp.has(item.key)) mcpCount += 1;
  }
  let skillCount = 0;
  for (const item of preview.skills) {
    if (!checkedSkills.has(item.key) && skillWillBeRemovedOnSync(item)) skillCount += 1;
  }
  return { mcpCount, skillCount, total: mcpCount + skillCount };
}

export function formatVendorSyncRemovalConfirm(summary: VendorSyncRemovalSummary): string {
  const parts: string[] = [];
  if (summary.mcpCount > 0) {
    parts.push(`${summary.mcpCount} ${summary.mcpCount === 1 ? "MCP server" : "MCP servers"}`);
  }
  if (summary.skillCount > 0) {
    parts.push(`${summary.skillCount} ${summary.skillCount === 1 ? "skill" : "skills"}`);
  }
  if (parts.length === 0) return "Sync changes?";
  return `Remove ${parts.join(" and ")} from provider configs?`;
}
