import { isOneOf, type PmId } from "./domain.ts";
import { checkHubLimit, checkHubLimitAmount, formatHubLimitViolations } from "./hub-limits.ts";
import { CAPABILITY_KEY_MAX_CODE_UNITS } from "./limits.ts";
import { vendorSpec, type AgentVendor } from "./vendors.ts";

export const CAPABILITY_KINDS = ["skill", "mcp", "connector"] as const;
export type CapabilityKind = (typeof CAPABILITY_KINDS)[number];

export type CapabilityBase = "all" | "none";

export type CapabilityKey = string;

export type CapabilitySource =
  | { kind: "global" }
  | { kind: "project"; projectLabel: string }
  | { kind: "plugin"; vendor: AgentVendor; plugin: string }
  | { kind: "vendor_bundled"; vendor: AgentVendor }
  | { kind: "account"; vendor: AgentVendor };

export interface CapabilityItem {
  key: CapabilityKey;
  kind: CapabilityKind;
  name: string;
  description: string | null;
  groupId: string;
  vendors: readonly AgentVendor[];
  dir?: string;
  skillDirs?: Readonly<Partial<Record<AgentVendor, string>>>;
  plugins?: Readonly<Partial<Record<AgentVendor, string>>>;
}

export interface CapabilityGroup {
  id: string;
  kind: CapabilityKind;
  label: string;
  source: CapabilitySource;
  itemKeys: readonly CapabilityKey[];
}

export interface CapabilityInventory {
  scannedAt: number;
  items: readonly CapabilityItem[];
  groups: readonly CapabilityGroup[];
  truncated: boolean;
  /** Runtime per-vendor isolation derived from each vendor's capabilityLaunch + spec.isolation. */
  vendorIsolation?: Readonly<Partial<Record<AgentVendor, CapabilityIsolationMap>>>;
}

type CapabilityBaseMap = Readonly<Record<CapabilityKind, CapabilityBase>>;

const ALL_CAPABILITIES_BASE: CapabilityBaseMap = { skill: "all", mcp: "all", connector: "all" };
const NO_CAPABILITIES_BASE: CapabilityBaseMap = { skill: "none", mcp: "none", connector: "none" };

export interface CapabilityPolicy {
  base: CapabilityBaseMap;
  overrides: Readonly<Record<CapabilityKey, boolean>>;
  /** Set for projects that existed before vendor plugins became opt-in: unset plugins keep following their kind bases. */
  legacyPlugins?: true;
}

export type CapabilityScope = { kind: "default" } | { kind: "router" } | { kind: "pm"; pmId: PmId };

// A project's own choices on top of Project defaults: a pinned kind base replaces the defaults for that kind.
export interface CapabilityLayer {
  base: Readonly<Partial<Record<CapabilityKind, CapabilityBase>>>;
  overrides: Readonly<Record<CapabilityKey, boolean>>;
}

export const EMPTY_CAPABILITY_LAYER: CapabilityLayer = { base: {}, overrides: {} };

export interface CapabilityInheritance {
  defaults: CapabilityPolicy;
  layer: CapabilityLayer;
}

export interface ScopeCapabilities {
  policy: CapabilityPolicy;
  inheritance: CapabilityInheritance | null;
}

export const WORKER_CAPABILITY_MODES = ["inherit", "none", "custom"] as const;
export type WorkerCapabilityMode = (typeof WORKER_CAPABILITY_MODES)[number];

export type WorkerCapabilities =
  | { mode: "inherit" }
  | { mode: "none" }
  | { mode: "custom"; allow: readonly CapabilityKey[] };

export interface SkillRef {
  name: string;
  dir: string;
}

export interface SessionCapabilities {
  deny: {
    skills: readonly string[];
    mcp: readonly string[];
    connectors: readonly string[];
    plugins: readonly string[];
    pluginOf: { skills: Readonly<Record<string, string>>; mcp: Readonly<Record<string, string>> };
  };
  allow: { skills: readonly SkillRef[]; mcp: readonly string[] };
}

export type CapabilityIsolation = "session" | "tool_deny" | "shared";

export type CapabilityIsolationMap = Readonly<Record<CapabilityKind, CapabilityIsolation>>;

export function effectiveCapabilityIsolation(
  vendor: AgentVendor,
  kind: CapabilityKind,
  inventory?: Pick<CapabilityInventory, "vendorIsolation">,
): CapabilityIsolation {
  return inventory?.vendorIsolation?.[vendor]?.[kind] ?? vendorSpec(vendor).capabilities.isolation[kind];
}

export function vendorSupportsCapabilityIsolation(
  vendor: AgentVendor,
  kind: CapabilityKind,
  inventory?: Pick<CapabilityInventory, "vendorIsolation">,
): boolean {
  return effectiveCapabilityIsolation(vendor, kind, inventory) !== "shared";
}

export function vendorSupportsAnyCapabilityIsolation(
  vendor: AgentVendor,
  inventory?: Pick<CapabilityInventory, "vendorIsolation">,
): boolean {
  return CAPABILITY_KINDS.some((kind) => vendorSupportsCapabilityIsolation(vendor, kind, inventory));
}

export type PmCapabilitiesStart = { from: "default" } | { from: "pm"; pmId: PmId };

export interface CapabilitiesView extends ScopeCapabilities {
  scope: CapabilityScope;
  inventory: CapabilityInventory;
}

export interface CapabilitiesPatch {
  set: Readonly<Record<CapabilityKey, boolean | null>>;
}

export interface CustomizedCapabilitiesResponse {
  pmIds: PmId[];
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortedRecord(map: ReadonlyMap<string, string>): Record<string, string> {
  return Object.fromEntries([...map.entries()].sort(([a], [b]) => cmpStr(a, b)));
}

function kindOfCapabilityKey(key: CapabilityKey): CapabilityKind | "plugin" {
  if (key.startsWith("skill:") && key.length > 6) return "skill";
  if (key.startsWith("mcp:") && key.length > 4) return "mcp";
  if (key.startsWith("connector:")) {
    const rest = key.slice("connector:".length);
    const sep = rest.indexOf(":");
    if (sep > 0 && sep + 1 < rest.length) return "connector";
  }
  if (key.startsWith("plugin:")) {
    const rest = key.slice("plugin:".length);
    const sep = rest.indexOf(":");
    if (sep > 0 && sep + 1 < rest.length) return "plugin";
  }
  throw new RangeError(`invalid capability key: ${key}`);
}

export function isPluginCapabilityKey(key: string): boolean {
  if (!key.startsWith("plugin:")) return false;
  const rest = key.slice("plugin:".length);
  const sep = rest.indexOf(":");
  return sep > 0 && sep + 1 < rest.length;
}

export function pluginCapabilityKey(vendor: AgentVendor, pluginId: string): CapabilityKey {
  return `plugin:${vendor}:${pluginId}`;
}

export function isValidCapabilityKey(key: string): boolean {
  if (key.length === 0 || key.length > CAPABILITY_KEY_MAX_CODE_UNITS || /[\u0000-\u001f]/.test(key)) return false;
  try {
    kindOfCapabilityKey(key);
    return true;
  } catch {
    return false;
  }
}

// The Router starts with no external capabilities so single dispatch turns stay fast and cheap.
export function defaultCapabilityPolicy(scope: CapabilityScope["kind"]): CapabilityPolicy {
  return { base: scope === "router" ? NO_CAPABILITIES_BASE : ALL_CAPABILITIES_BASE, overrides: {} };
}

function baseDefaultOf(policy: CapabilityPolicy, key: CapabilityKey): boolean {
  const kind = kindOfCapabilityKey(key);
  if (kind !== "plugin") return policy.base[kind] === "all";
  // Installed vendor plugins are opt-in by default, except in projects that predate that default.
  return policy.legacyPlugins === true && (policy.base.skill === "all" || policy.base.mcp === "all");
}

export function capabilityEnabled(policy: CapabilityPolicy, key: CapabilityKey): boolean {
  if (Object.hasOwn(policy.overrides, key)) {
    return policy.overrides[key]!;
  }
  return baseDefaultOf(policy, key);
}

// A legacy project's unset plugin behaves exactly as before: each item follows its own kind base.
function pluginItemEnabled(policy: CapabilityPolicy, item: Pick<CapabilityItem, "key">, vendor: AgentVendor, pluginId: string): boolean {
  const pluginKey = pluginCapabilityKey(vendor, pluginId);
  if (policy.legacyPlugins === true && !Object.hasOwn(policy.overrides, pluginKey)) return capabilityEnabled(policy, item.key);
  return capabilityEnabled(policy, pluginKey);
}

export function capabilityItemEnabled(
  policy: CapabilityPolicy,
  item: Pick<CapabilityItem, "key" | "plugins">,
  vendor?: AgentVendor,
): boolean {
  if (Object.hasOwn(policy.overrides, item.key)) {
    return policy.overrides[item.key]!;
  }
  if (vendor !== undefined) {
    const pluginId = item.plugins?.[vendor];
    if (pluginId !== undefined) return pluginItemEnabled(policy, item, vendor, pluginId);
    return capabilityEnabled(policy, item.key);
  }
  if (item.plugins !== undefined) {
    const entries = (Object.entries(item.plugins) as Array<[AgentVendor, string | undefined]>).filter(
      (entry): entry is [AgentVendor, string] => entry[1] !== undefined,
    );
    if (entries.length > 0) {
      return entries.some(([v, pluginId]) => pluginItemEnabled(policy, item, v, pluginId));
    }
  }
  return capabilityEnabled(policy, item.key);
}

export function capabilityKey(kind: CapabilityKind, name: string, vendor?: AgentVendor): CapabilityKey {
  if (kind === "connector") {
    if (!vendor) throw new RangeError("connector capabilityKey requires vendor");
    return `connector:${vendor}:${name}`;
  }
  return `${kind}:${name}`;
}

function hasEnabledPluginOverride(overrides: ReadonlyMap<CapabilityKey, boolean>): boolean {
  for (const [key, on] of overrides) {
    if (on && isPluginCapabilityKey(key)) return true;
  }
  return false;
}

function withoutRedundant(
  base: CapabilityBaseMap,
  overrides: ReadonlyMap<CapabilityKey, boolean>,
  legacyPlugins?: true,
): CapabilityPolicy {
  const keepFalseUnderNone = hasEnabledPluginOverride(overrides);
  const kept: Record<CapabilityKey, boolean> = {};
  for (const key of [...overrides.keys()].sort(cmpStr)) {
    const on = overrides.get(key)!;
    const kind = kindOfCapabilityKey(key);
    if (kind === "plugin") {
      if (on || legacyPlugins === true) kept[key] = on;
    } else if (on !== (base[kind] === "all") || (!on && keepFalseUnderNone)) {
      kept[key] = on;
    }
  }
  return legacyPlugins === true ? { base, overrides: kept, legacyPlugins } : { base, overrides: kept };
}

export function applyCapabilitiesPatch(policy: CapabilityPolicy, patch: CapabilitiesPatch): CapabilityPolicy {
  const overrides = new Map<CapabilityKey, boolean>(Object.entries(policy.overrides));
  for (const [key, value] of Object.entries(patch.set)) {
    if (value === null) overrides.delete(key);
    else overrides.set(key, value);
  }
  return withoutRedundant(policy.base, overrides, policy.legacyPlugins);
}

export function capabilityLayerEmpty(layer: CapabilityLayer): boolean {
  return Object.keys(layer.base).length === 0 && Object.keys(layer.overrides).length === 0;
}

export function capabilityPinned(layer: CapabilityLayer, key: CapabilityKey): boolean {
  if (Object.hasOwn(layer.overrides, key)) return true;
  const kind = kindOfCapabilityKey(key);
  return kind !== "plugin" && layer.base[kind] !== undefined;
}

function layeredBase(defaults: CapabilityPolicy, layer: CapabilityLayer): CapabilityBaseMap {
  return {
    skill: layer.base.skill ?? defaults.base.skill,
    mcp: layer.base.mcp ?? defaults.base.mcp,
    connector: layer.base.connector ?? defaults.base.connector,
  };
}

function inheritedEnabled(defaults: CapabilityPolicy, layer: CapabilityLayer, key: CapabilityKey): boolean {
  const kind = kindOfCapabilityKey(key);
  if (kind === "plugin") return capabilityEnabled({ ...defaults, base: layeredBase(defaults, layer) }, key);
  const pinned = layer.base[kind];
  return pinned === undefined ? capabilityEnabled(defaults, key) : pinned === "all";
}

export function layerCapabilityPolicy(defaults: CapabilityPolicy, layer: CapabilityLayer): CapabilityPolicy {
  const base = layeredBase(defaults, layer);
  const overrides = new Map<CapabilityKey, boolean>();
  for (const [key, on] of Object.entries(defaults.overrides)) {
    const kind = kindOfCapabilityKey(key);
    if (kind === "plugin" || layer.base[kind] === undefined) overrides.set(key, on);
  }
  for (const [key, on] of Object.entries(layer.overrides)) overrides.set(key, on);
  return withoutRedundant(base, overrides, defaults.legacyPlugins);
}

// A choice that matches what the project would inherit drops its pin, so the item follows Project defaults again.
export function applyCapabilityLayerPatch(defaults: CapabilityPolicy, layer: CapabilityLayer, patch: CapabilitiesPatch): CapabilityLayer {
  const overrides = new Map<CapabilityKey, boolean>(Object.entries(layer.overrides));
  for (const [key, value] of Object.entries(patch.set)) {
    if (value === null || value === inheritedEnabled(defaults, layer, key)) overrides.delete(key);
    else overrides.set(key, value);
  }
  return { base: layer.base, overrides: Object.fromEntries([...overrides].sort(([a], [b]) => cmpStr(a, b))) };
}

export function resolveSessionCapabilities(
  policy: CapabilityPolicy,
  inventory: CapabilityInventory,
  vendor: AgentVendor,
): SessionCapabilities | null {
  if (!vendorSupportsAnyCapabilityIsolation(vendor, inventory)) return null;
  const connectorPrefix = `connector:${vendor}:`;
  const visibleItems = inventory.items.filter((item) => {
    if (!item.vendors.includes(vendor)) return false;
    if (!vendorSupportsCapabilityIsolation(vendor, item.kind, inventory)) return false;
    if (item.kind === "connector") return item.key.startsWith(connectorPrefix);
    return true;
  });
  const denySkills = new Set<string>();
  const denyMcp = new Set<string>();
  const denyConnectors = new Set<string>();
  const pluginSkills = new Map<string, string>();
  const pluginMcp = new Map<string, string>();
  const allowSkillsByName = new Map<string, SkillRef>();
  const allowMcp = new Set<string>();
  const pluginAllOff = new Map<string, boolean>();
  let anyDisabled = false;

  for (const item of visibleItems) {
    const enabled = capabilityItemEnabled(policy, item, vendor);
    const pluginId = item.plugins?.[vendor];
    if (pluginId !== undefined) pluginAllOff.set(pluginId, (pluginAllOff.get(pluginId) ?? true) && !enabled);
    if (!enabled) {
      anyDisabled = true;
      if (item.kind === "skill") {
        denySkills.add(item.name);
        if (pluginId !== undefined) pluginSkills.set(item.name, pluginId);
      } else if (item.kind === "mcp") {
        denyMcp.add(item.name);
        if (pluginId !== undefined) pluginMcp.set(item.name, pluginId);
      } else if (item.kind === "connector") denyConnectors.add(item.key.slice(connectorPrefix.length));
    } else {
      if (item.kind === "skill") {
        const dir = item.skillDirs?.[vendor] ?? item.dir;
        if (dir !== undefined && !allowSkillsByName.has(item.name)) {
          allowSkillsByName.set(item.name, { name: item.name, dir });
        }
      } else if (item.kind === "mcp") {
        allowMcp.add(item.name);
      }
    }
  }

  if (
    !anyDisabled &&
    (CAPABILITY_KINDS.every((kind) => !vendorSupportsCapabilityIsolation(vendor, kind, inventory) || policy.base[kind] === "all") ||
      (allowSkillsByName.size === 0 && allowMcp.size === 0))
  ) {
    return null;
  }

  return {
    deny: {
      skills: [...denySkills].sort(cmpStr),
      mcp: [...denyMcp].sort(cmpStr),
      connectors: [...denyConnectors].sort(cmpStr),
      plugins: [...pluginAllOff].filter(([, allOff]) => allOff).map(([id]) => id).sort(cmpStr),
      pluginOf: { skills: sortedRecord(pluginSkills), mcp: sortedRecord(pluginMcp) },
    },
    allow: {
      skills: [...allowSkillsByName.keys()].sort(cmpStr).map((name) => allowSkillsByName.get(name)!),
      mcp: [...allowMcp].sort(cmpStr),
    },
  };
}

export function mcpPluginOwners(inventory: CapabilityInventory, vendor: AgentVendor): Record<string, string> {
  const owners: Record<string, string> = {};
  for (const item of inventory.items) {
    const pluginId = item.kind === "mcp" && item.vendors.includes(vendor) ? item.plugins?.[vendor] : undefined;
    if (pluginId !== undefined) owners[item.name] = pluginId;
  }
  return owners;
}

export const INHERIT_WORKER_CAPABILITIES: WorkerCapabilities = { mode: "inherit" };

const CAPABILITY_KEY_HINT = "写成 skill:<名>、mcp:<名> 或 connector:<厂商>:<编号>";

export function workerCapabilitiesOf(mode: unknown, allow: unknown): WorkerCapabilities | { error: string } {
  const allowGiven = allow !== undefined && allow !== null;
  if (mode === undefined || mode === null) {
    return allowGiven ? { error: "allow 要配合 caps custom 一起用" } : INHERIT_WORKER_CAPABILITIES;
  }
  if (!isOneOf(WORKER_CAPABILITY_MODES, mode)) return { error: `caps 只能是 ${WORKER_CAPABILITY_MODES.join("、")}` };
  if (mode !== "custom") return allowGiven ? { error: "只有 caps custom 才能用 allow 点名能力" } : { mode };
  if (!Array.isArray(allow) || allow.length === 0) {
    return { error: `caps custom 至少点名一项（${CAPABILITY_KEY_HINT}）；什么都不带用 caps none` };
  }
  const keys = [...new Set(allow)];
  const count = checkHubLimit("worker.allow", keys);
  if (count !== null) return { error: formatHubLimitViolations([count]) };
  for (const key of keys) {
    if (typeof key === "string") {
      const violation = checkHubLimitAmount("worker.allowKey", key.length);
      if (violation !== null) return { error: formatHubLimitViolations([violation]) };
    }
    if (typeof key !== "string" || !isValidCapabilityKey(key) || isPluginCapabilityKey(key)) return { error: `不认识的能力 ${String(key)}：${CAPABILITY_KEY_HINT}` };
  }
  return { mode: "custom", allow: (keys as string[]).sort(cmpStr) };
}

export function workerCapabilitiesJson(caps: WorkerCapabilities): string | null {
  return caps.mode === "inherit" ? null : JSON.stringify(caps);
}

export function parseWorkerCapabilitiesJson(raw: string | null): WorkerCapabilities {
  if (raw === null) return INHERIT_WORKER_CAPABILITIES;
  let obj: { mode?: unknown; allow?: unknown } | null;
  try {
    obj = JSON.parse(raw) as { mode?: unknown; allow?: unknown } | null;
  } catch {
    obj = null;
  }
  const caps = workerCapabilitiesOf(obj?.mode ?? "none", obj?.allow);
  // An unreadable row must never widen a Worker's reach, so it loads nothing external.
  return "error" in caps ? { mode: "none" } : caps;
}

export function workerCapabilityPolicy(
  project: CapabilityPolicy,
  worker: WorkerCapabilities,
  inventory?: CapabilityInventory,
  vendor?: AgentVendor,
): CapabilityPolicy {
  if (worker.mode === "inherit") return project;
  const itemsByKey = inventory ? new Map(inventory.items.map((item) => [item.key, item])) : null;
  const allow =
    worker.mode === "custom"
      ? worker.allow.filter((key) => {
          const item = itemsByKey?.get(key);
          return item !== undefined ? capabilityItemEnabled(project, item, vendor) : capabilityEnabled(project, key);
        })
      : [];
  return { base: NO_CAPABILITIES_BASE, overrides: Object.fromEntries(allow.map((key) => [key, true])) };
}

export function blockedWorkerCapabilities(
  project: CapabilityPolicy,
  worker: WorkerCapabilities,
  inventory?: CapabilityInventory,
  vendor?: AgentVendor,
): CapabilityKey[] {
  if (worker.mode !== "custom") return [];
  const itemsByKey = inventory ? new Map(inventory.items.map((item) => [item.key, item])) : null;
  return worker.allow.filter((key) => {
    const item = itemsByKey?.get(key);
    return !(item !== undefined ? capabilityItemEnabled(project, item, vendor) : capabilityEnabled(project, key));
  });
}
