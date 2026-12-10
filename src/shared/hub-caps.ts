// Invariant: hub caps output is read-only, bounded by HUB_CAPS_LIST_MAX, and reflects the PM's effective capability policy.

import { HUB_CAPS_LIST_MAX } from "./limits.ts";
import {
  CAPABILITY_KINDS,
  capabilityItemEnabled,
  vendorSupportsCapabilityIsolation,
  type CapabilityGroup,
  type CapabilityInventory,
  type CapabilityItem,
  type CapabilityKey,
  type CapabilityKind,
  type CapabilityPolicy,
} from "./pm-capabilities.ts";
import { NO_OUTER_SANDBOX_SUPPORTED_PLATFORMS, eligibleComputerUseCapabilities } from "./sandbox-approval.ts";
import { AGENT_VENDORS, vendorSpec, type AgentVendor } from "./vendors.ts";

export interface HubCapsArgs {
  kind?: CapabilityKind;
  vendor?: AgentVendor;
  all?: boolean;
}

export interface HubCapabilityEntry {
  key: CapabilityKey;
  kind: CapabilityKind;
  name: string;
  enabled: boolean;
  controllable: boolean;
  vendors: readonly AgentVendor[];
  computerUseEligible: boolean;
}

export interface HubCapsData {
  policy: CapabilityPolicy;
  items: readonly HubCapabilityEntry[];
  totalMatched: number;
  truncated: boolean;
  foldedPluginCount: number;
  foldedPluginItemCount: number;
}

const KIND_ORDER: Readonly<Record<CapabilityKind, number>> = { mcp: 0, skill: 1, connector: 2 };

function computerUseEligibleKeys(inventory: CapabilityInventory, vendor: AgentVendor | undefined, platform: string): ReadonlySet<CapabilityKey> {
  if (!NO_OUTER_SANDBOX_SUPPORTED_PLATFORMS.some((entry) => entry === platform)) return new Set();
  const vendors = vendor !== undefined ? [vendor] : AGENT_VENDORS;
  const keys = new Set<CapabilityKey>();
  for (const v of vendors) {
    if (vendorSpec(v).capabilities.builtInSandbox?.platforms.some((entry) => entry === platform) !== true) continue;
    for (const key of eligibleComputerUseCapabilities(v, inventory)) keys.add(key);
  }
  return keys;
}

function pluginEntriesOf(
  item: CapabilityItem,
  group: CapabilityGroup | undefined,
  vendor: AgentVendor | undefined,
): Array<[AgentVendor, string]> {
  if (vendor !== undefined) {
    const pid = item.plugins?.[vendor] ?? (group?.source.kind === "plugin" && group.source.vendor === vendor ? group.source.plugin : undefined);
    return pid !== undefined ? [[vendor, pid]] : [];
  }
  if (item.plugins !== undefined) {
    const entries = (Object.entries(item.plugins) as Array<[AgentVendor, string | undefined]>).filter(
      (entry): entry is [AgentVendor, string] => entry[1] !== undefined,
    );
    if (entries.length > 0) return entries;
  }
  if (group?.source.kind === "plugin") return [[group.source.vendor, group.source.plugin]];
  return [];
}

function sourcePriorityOf(group: CapabilityGroup | undefined, isPlugin: boolean): number {
  if (group?.source.kind === "project") return 0;
  if (group?.source.kind === "global") return 1;
  if (!isPlugin && group === undefined) return 1;
  return 2;
}

export function formatHubCapabilities(
  policy: CapabilityPolicy,
  inventory: CapabilityInventory,
  args: HubCapsArgs,
  platform: string = process.platform,
): { text: string; data: HubCapsData } {
  const cuKeys = computerUseEligibleKeys(inventory, args.vendor, platform);
  const groupById = new Map(inventory.groups.map((g) => [g.id, g]));
  const foldedPlugins = new Set<string>();
  let foldedPluginItemCount = 0;

  const visible: Array<{ entry: HubCapabilityEntry; priority: number }> = [];
  for (const item of inventory.items) {
    if (args.kind !== undefined && item.kind !== args.kind) continue;
    if (args.vendor !== undefined && !item.vendors.includes(args.vendor)) continue;
    const group = groupById.get(item.groupId);
    const pluginEntries = pluginEntriesOf(item, group, args.vendor);
    const isPlugin = pluginEntries.length > 0;
    const effectiveItem =
      item.plugins === undefined && pluginEntries.length > 0
        ? { ...item, plugins: Object.fromEntries(pluginEntries) as Partial<Record<AgentVendor, string>> }
        : item;
    const relevantVendors = args.vendor === undefined ? item.vendors : [args.vendor];
    const controllable = relevantVendors.some((v) => vendorSupportsCapabilityIsolation(v, item.kind, inventory));
    const enabled = controllable ? capabilityItemEnabled(policy, effectiveItem, args.vendor) : true;

    if (args.all !== true && isPlugin && controllable && !enabled) {
      foldedPluginItemCount++;
      for (const [v, pid] of pluginEntries) foldedPlugins.add(`${v}:${pid}`);
      continue;
    }

    visible.push({
      priority: sourcePriorityOf(group, isPlugin),
      entry: {
        key: item.key,
        kind: item.kind,
        name: item.name,
        enabled,
        controllable,
        vendors: item.vendors,
        computerUseEligible: cuKeys.has(item.key),
      },
    });
  }

  visible.sort(
    (a, b) =>
      Number(b.entry.enabled) - Number(a.entry.enabled) ||
      a.priority - b.priority ||
      KIND_ORDER[a.entry.kind] - KIND_ORDER[b.entry.kind] ||
      (a.entry.key < b.entry.key ? -1 : a.entry.key > b.entry.key ? 1 : 0),
  );

  const matched = visible.map((v) => v.entry);
  const totalMatched = matched.length;
  const truncated = totalMatched > HUB_CAPS_LIST_MAX;
  const items = truncated ? matched.slice(0, HUB_CAPS_LIST_MAX) : matched;
  const foldedPluginCount = foldedPlugins.size;

  const baseSummary = CAPABILITY_KINDS.map((kind) => `${kind} ${policy.base[kind] === "all" ? "全开" : "全关"}`).join("，");
  const filters: string[] = [];
  if (args.kind !== undefined) filters.push(`类别=${args.kind}`);
  if (args.vendor !== undefined) filters.push(`厂商=${args.vendor}`);
  if (args.all === true) filters.push("含未开启插件");
  const filterNote = filters.length === 0 ? "" : `（筛选：${filters.join("，")}）`;
  const lines = [`项目外接能力策略：${baseSummary}${filterNote}`];

  if (items.length === 0) {
    if (foldedPluginItemCount > 0) {
      lines.push(`当前没有已开启的外接能力；已折叠 ${foldedPluginCount} 个未开启插件（共 ${foldedPluginItemCount} 项），加 --all 查看全部。`);
    } else {
      lines.push("当前没有匹配的外接能力。");
    }
  } else {
    for (const item of items) {
      const state = !item.controllable ? "全局常开" : item.enabled ? "开启" : "关闭";
      const cuNote = item.computerUseEligible ? " [支持 --no-outer-sandbox]" : "";
      lines.push(`  - ${item.key} [${state}]，厂商 ${item.vendors.join("/")}${cuNote}`);
    }
    if (foldedPluginItemCount > 0) {
      lines.push(`已折叠 ${foldedPluginCount} 个未开启插件（共 ${foldedPluginItemCount} 项），加 --all 查看全部。`);
    }
  }
  if (truncated) {
    lines.push(`另有 ${totalMatched - items.length} 项未列出，请用 --kind skill|mcp|connector 或 --vendor <厂商> 过滤。`);
  }
  if (inventory.truncated) {
    lines.push("注：本机发现的能力数量达到扫描上限，部分条目未纳入列表。");
  }
  return {
    text: lines.join("\n"),
    data: { policy, items, totalMatched, truncated, foldedPluginCount, foldedPluginItemCount },
  };
}
