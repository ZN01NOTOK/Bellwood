import type {
  VendorSyncItemVendorStatus,
  VendorSyncMcpPreviewItem,
  VendorSyncPreviewResponse,
  VendorSyncSkillPreviewItem,
  VendorSyncVendorBadge,
} from "../shared/index.ts";

export const VENDOR_STATUS_LABELS: Readonly<Record<VendorSyncItemVendorStatus, string>> = {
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

const uncheckedHostBoundBadgesCache = new WeakMap<readonly VendorSyncVendorBadge[], readonly VendorSyncVendorBadge[]>();
const checkedDisplayBadgesCache = new WeakMap<readonly VendorSyncVendorBadge[], readonly VendorSyncDisplayBadge[]>();
const checkedMcpConclusionCache = new WeakMap<VendorSyncMcpPreviewItem, VendorSyncConclusion>();
const uncheckedMcpConclusionCache = new WeakMap<VendorSyncMcpPreviewItem, VendorSyncConclusion>();
const checkedSkillConclusionCache = new WeakMap<VendorSyncSkillPreviewItem, VendorSyncConclusion>();
const uncheckedSkillConclusionCache = new WeakMap<VendorSyncSkillPreviewItem, VendorSyncConclusion>();

function formatProviderTargets(labels: readonly string[]): string {
  if (labels.length === 1) return labels[0]!;
  if (labels.length === 2) return `${labels[0]!}, ${labels[1]!}`;
  return `${labels.length} providers`;
}

/** `changed` is no longer what was confirmed. `outdated` belongs to an app, and the computer is too old to check which one. */
export function notSyncedText(changed: readonly string[], outdated: readonly string[]): string | null {
  const names = outdated.length > 0 ? outdated : changed;
  if (names.length === 0) return null;
  const [many, subject] = [names.length > 1, names.length > 2 ? `${names.length} connectors` : names.join(" and ")];
  if (outdated.length > 0) return `${subject} ${many ? "weren’t" : "wasn’t"} synced. Update Bellwood on that computer to sync connectors that belong to an app.`;
  return `${subject} changed and ${many ? "weren’t synced. Check them, then turn them" : "wasn’t synced. Check it, then turn it"} on again.`;
}

export function isSyncAddition(kind: "mcp" | "skill", status: VendorSyncItemVendorStatus): boolean {
  return kind === "skill" ? status === "will_link" : status === "will_add" || status === "mcp_remote";
}

export function mcpSyncConclusion(item: VendorSyncMcpPreviewItem, checked: boolean): VendorSyncConclusion {
  const cache = checked ? checkedMcpConclusionCache : uncheckedMcpConclusionCache;
  const cached = cache.get(item);
  if (cached !== undefined) return cached;
  let computed: VendorSyncConclusion;
  if (checked) {
    const adding = item.vendors.filter((v) => isSyncAddition("mcp", v.status));
    const different = item.vendors.filter(v => v.status === "kept").map(v => v.label);
    computed = {
      text: adding.length > 0 ? `Add to ${formatProviderTargets(adding.map((v) => v.label))}` : different.length ? "Different in " + formatProviderTargets(different) : "All synced",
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
    computed = { text: "Not synced", tone: "muted" };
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
    const linking = item.vendors.filter((v) => isSyncAddition("skill", v.status));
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
    computed = { text: "Not synced", tone: "muted" };
  }
  cache.set(item, computed);
  return computed;
}

export function visibleMcpVendorBadges(
  item: VendorSyncMcpPreviewItem,
  checked: boolean,
): readonly VendorSyncVendorBadge[] {
  if (checked) return item.vendors;
  const cached = uncheckedHostBoundBadgesCache.get(item.vendors);
  if (cached !== undefined) return cached;
  const filtered = item.vendors.filter((badge) => !isSyncAddition("mcp", badge.status));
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


export function mcpSyncDisplayBadges(item: VendorSyncMcpPreviewItem, checked: boolean): readonly VendorSyncDisplayBadge[] {
  return toNeutralDisplayBadges(visibleMcpVendorBadges(item, checked));
}

const linkedBadges = new WeakMap<VendorSyncSkillPreviewItem, readonly VendorSyncDisplayBadge[]>();

export function skillSyncDisplayBadges(item: VendorSyncSkillPreviewItem, checked: boolean): readonly VendorSyncDisplayBadge[] {
  if (checked) return toNeutralDisplayBadges(item.vendors);
  const cached = linkedBadges.get(item);
  if (cached) return cached;
  const badges = toNeutralDisplayBadges(item.vendors.filter(v => !isSyncAddition("skill", v.status)));
  linkedBadges.set(item, badges);
  return badges;
}

export function syncChangeCount(preview: VendorSyncPreviewResponse | null, mcp: ReadonlySet<string>, skills: ReadonlySet<string>): number {
  if (!preview) return 0;
  return preview.mcpServers.filter(item => mcp.has(item.key) && item.vendors.some(v => isSyncAddition("mcp", v.status))).length
    + preview.skills.filter(item => skills.has(item.key) && item.vendors.some(v => isSyncAddition("skill", v.status))).length;
}
