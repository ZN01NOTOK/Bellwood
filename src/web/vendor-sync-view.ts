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

export interface VendorSyncConclusion {
  readonly text: string;
  readonly tone: "muted" | "danger";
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
const checkedMcpConclusionCache = new WeakMap<VendorSyncMcpPreviewItem, VendorSyncConclusion>();
const uncheckedMcpConclusionCache = new WeakMap<VendorSyncMcpPreviewItem, VendorSyncConclusion>();
const checkedSkillConclusionCache = new WeakMap<VendorSyncSkillPreviewItem, VendorSyncConclusion>();
const uncheckedSkillConclusionCache = new WeakMap<VendorSyncSkillPreviewItem, VendorSyncConclusion>();

function formatProviderTargets(labels: readonly string[]): string {
  if (labels.length === 1) return labels[0]!;
  if (labels.length === 2) return `${labels[0]!}, ${labels[1]!}`;
  return `${labels.length} providers`;
}

export function mcpSyncConclusion(item: VendorSyncMcpPreviewItem, checked: boolean): VendorSyncConclusion {
  const cache = checked ? checkedMcpConclusionCache : uncheckedMcpConclusionCache;
  const cached = cache.get(item);
  if (cached !== undefined) return cached;
  let computed: VendorSyncConclusion;
  if (checked) {
    const adding = item.vendors.filter((v) => v.status === "will_add" || v.status === "mcp_remote");
    computed = {
      text: adding.length > 0 ? `Add to ${formatProviderTargets(adding.map((v) => v.label))}` : "All synced",
      tone: "muted",
    };
  } else if (item.hostBound) {
    const scope = item.hostBound.app
      ? ` (${item.hostBound.app} app)`
      : item.hostBound.sources.length > 0
        ? ` (from ${formatProviderTargets(item.hostBound.sources.map((s) => s.label))})`
        : "";
    computed = { text: `Not synced${scope}`, tone: "muted" };
  } else {
    const removing = item.vendors.filter((v) => v.status === "present" || v.status === "kept");
    computed = {
      text: removing.length > 0 ? `Remove from ${formatProviderTargets(removing.map((v) => v.label))}` : "Remove on sync",
      tone: "danger",
    };
  }
  cache.set(item, computed);
  return computed;
}

export function skillSyncConclusion(item: VendorSyncSkillPreviewItem, checked: boolean): VendorSyncConclusion {
  const cache = checked ? checkedSkillConclusionCache : uncheckedSkillConclusionCache;
  const cached = cache.get(item);
  if (cached !== undefined) return cached;
  let computed: VendorSyncConclusion;
  if (checked) {
    const linking = item.vendors.filter((v) => v.status === "will_link");
    if (linking.length > 0) {
      computed = { text: `Add to ${formatProviderTargets(linking.map((v) => v.label))}`, tone: "muted" };
    } else {
      const conflicts = item.vendors.filter((v) => v.status === "conflict").length;
      computed = {
        text: conflicts > 0 ? `All synced, ${conflicts} private preserved` : "All synced",
        tone: "muted",
      };
    }
  } else {
    const removing = item.vendors.filter((v) => v.status === "symlink");
    computed =
      removing.length > 0
        ? { text: `Remove from ${formatProviderTargets(removing.map((v) => v.label))}`, tone: "danger" }
        : { text: "Not synced", tone: "muted" };
  }
  cache.set(item, computed);
  return computed;
}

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

export function hasVendorSyncChanges(
  preview: VendorSyncPreviewResponse | null,
  checkedMcp: ReadonlySet<string>,
  checkedSkills: ReadonlySet<string>,
): boolean {
  if (preview === null) return false;
  for (const item of preview.mcpServers) {
    if (checkedMcp.has(item.key)) {
      if (item.vendors.some((v) => v.status === "will_add" || v.status === "mcp_remote")) return true;
    } else if (!item.hostBound) {
      return true;
    }
  }
  for (const item of preview.skills) {
    if (checkedSkills.has(item.key)) {
      if (item.vendors.some((v) => v.status === "will_link")) return true;
    } else if (skillWillBeRemovedOnSync(item)) {
      return true;
    }
  }
  return false;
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
