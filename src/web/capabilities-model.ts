import { useQuery, type Query, type QueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import {
  AGENT_VENDORS,
  EMPTY_CAPABILITY_LAYER,
  PM_CAPABILITY_PATCH_MAX_KEYS,
  applyCapabilitiesPatch,
  applyCapabilityLayerPatch,
  capabilityEnabled,
  capabilityLayerEmpty,
  capabilityPinned,
  layerCapabilityPolicy,
  pluginCapabilityKey,
  vendorLabel,
  vendorSupportsCapabilityIsolation,
  type AgentVendor,
  type CapabilitiesPatch,
  type CapabilitiesView,
  type CapabilityGroup,
  type CapabilityInventory,
  type CapabilityItem,
  type CapabilityKey,
  type CapabilityKind,
  type CapabilityScope,
  type Pm,
  type PmId,
} from "../shared/index.ts";
import { resolvePmLook, type SlimeLook } from "../shared/slimes.ts";
import type { HubClient } from "./client.ts";
import { sendForRead, useReadMutation } from "./data-view.ts";
import { useClient } from "./device-scope.tsx";
import { LOCAL_DEVICE, type DeviceKey } from "./devices.ts";
import { errorText, type ErrorInfo } from "./format.ts";
import { DEFAULT_QUERY_STALE_TIME_MS, advanceQueryGenerationsWithPrefix, guardedQueryFn, queryGenerationOf, useHubQueryClient } from "./query-client.ts";
import { retainedRead } from "./read-cache.ts";

export type CapabilityScopeKey = "default" | "router" | `pm:${PmId}`;

export function capabilityScopeKey(scope: CapabilityScope): CapabilityScopeKey {
  return scope.kind === "pm" ? `pm:${scope.pmId}` : scope.kind;
}

export interface CapabilityProjectOption {
  pmId: PmId;
  label: string;
  look: SlimeLook;
  vendor: AgentVendor;
}

const projectOptionsCache = new WeakMap<readonly Pm[], readonly CapabilityProjectOption[]>();

export function capabilityProjectOptions(pms: readonly Pm[]): readonly CapabilityProjectOption[] {
  const hit = projectOptionsCache.get(pms);
  if (hit !== undefined) return hit;
  const options = pms.filter((pm) => pm.archivedAt == null).map((pm) => ({ pmId: pm.id, label: pm.name, look: resolvePmLook(pm), vendor: pm.vendor }));
  projectOptionsCache.set(pms, options);
  return options;
}

export const CAPABILITY_KIND_TAGS: Readonly<Record<CapabilityKind, string>> = { mcp: "MCP", skill: "Skill", connector: "Connector" };

const LIST_LABELS: Readonly<Record<CapabilityKind, string>> = { mcp: "MCP servers", skill: "Skills", connector: "Connectors" };

const KIND_ORDER: Readonly<Record<CapabilityKind, number>> = { mcp: 0, skill: 1, connector: 2 };

export interface CapabilityRow {
  key: CapabilityKey;
  kind: CapabilityKind;
  name: string;
  description: string | null;
  enabled: boolean;
  pinned: boolean;
  controllable: boolean;
  sharedVendors: readonly AgentVendor[];
  audience: readonly AgentVendor[] | null;
}

export interface CapabilityUnit {
  id: string;
  label: string;
  single: boolean;
  pluginKey: CapabilityKey | null;
  pluginPinned: boolean;
  controllable: boolean;
  controllableTotal: number;
  audience: readonly AgentVendor[] | null;
  sharedVendors: readonly AgentVendor[];
  rows: readonly CapabilityRow[];
  enabled: number;
  pinned: number;
}

type CapabilitySectionId = "project" | "shared" | `vendor:${AgentVendor}`;

export interface CapabilitySection {
  id: CapabilitySectionId;
  label: string;
  secondary: boolean;
  controllable: boolean;
  units: readonly CapabilityUnit[];
  total: number;
  controllableTotal: number;
  enabled: number;
  pinned: number;
}

interface RowShape {
  item: CapabilityItem;
  name: string;
  controllable: boolean;
  sharedVendors: readonly AgentVendor[];
  audience: readonly AgentVendor[] | null;
}

interface UnitShape {
  id: string;
  label: string;
  single: boolean;
  pluginKey: CapabilityKey | null;
  order: number;
  audience: readonly AgentVendor[] | null;
  sharedVendors: readonly AgentVendor[];
  rows: RowShape[];
}

interface SectionShape {
  id: CapabilitySectionId;
  label: string;
  secondary: boolean;
  units: UnitShape[];
}

const sameVendors = (a: readonly AgentVendor[], b: readonly AgentVendor[]) => a.length === b.length && a.every((v, i) => v === b[i]);

function sectionOf(item: CapabilityItem, group: CapabilityGroup): CapabilitySectionId {
  if (group.source.kind === "project") return "project";
  return item.vendors.length === 1 ? `vendor:${item.vendors[0]!}` : "shared";
}

// A plugin's MCP servers and skills share one row; standalone MCP servers stay visible as their own rows.
function unitOf(item: CapabilityItem, group: CapabilityGroup): Pick<UnitShape, "id" | "label" | "single" | "pluginKey" | "order"> {
  const { source } = group;
  if (source.kind === "plugin") {
    const key = pluginCapabilityKey(source.vendor, source.plugin);
    return { id: key, label: group.label, single: false, pluginKey: key, order: 2 };
  }
  if (source.kind === "vendor_bundled") return { id: `bundled:${source.vendor}`, label: "Built-in", single: false, pluginKey: null, order: 3 };
  if (source.kind === "account") return { id: `account:${source.vendor}`, label: LIST_LABELS.connector, single: false, pluginKey: null, order: 4 };
  if (item.kind === "mcp") return { id: `item:${item.key}`, label: item.name, single: true, pluginKey: null, order: 0 };
  return { id: `${source.kind}:${item.kind}`, label: LIST_LABELS[item.kind], single: false, pluginKey: null, order: 1 };
}

// Claude namespaces plugin MCP servers as plugin:<plugin>:<server> and plugin skills as <plugin>:<skill>; the unit row names the plugin.
function rowName(item: CapabilityItem, group: CapabilityGroup): string {
  if (group.source.kind !== "plugin") return item.name;
  if (item.kind === "mcp") return item.name.replace(/^plugin:[^:]+:/, "");
  const prefix = `${group.label}:`;
  return item.name.length > prefix.length && item.name.startsWith(prefix) ? item.name.slice(prefix.length) : item.name;
}

function unionVendors(rows: readonly RowShape[]): readonly AgentVendor[] {
  const seen = new Set(rows.flatMap((r) => r.item.vendors));
  return AGENT_VENDORS.filter((v) => seen.has(v));
}

function finishUnit(unit: UnitShape, showsAudience: boolean): void {
  unit.rows.sort((a, b) => KIND_ORDER[a.item.kind] - KIND_ORDER[b.item.kind] || a.name.localeCompare(b.name) || a.item.key.localeCompare(b.item.key));
  const sharedSet = new Set(unit.rows.flatMap((r) => r.sharedVendors));
  unit.sharedVendors = AGENT_VENDORS.filter((v) => sharedSet.has(v));
  if (!showsAudience) return;
  const union = unionVendors(unit.rows);
  unit.audience = union.length < AGENT_VENDORS.length ? union : null;
  for (const row of unit.rows) row.audience = sameVendors(row.item.vendors, union) ? null : row.item.vendors;
}

function sectionRank(id: CapabilitySectionId, lead: AgentVendor | null): number {
  if (id === "project") return 0;
  if (id === "shared") return 1;
  const vendor = id.slice("vendor:".length) as AgentVendor;
  return vendor === lead ? 2 : 3 + AGENT_VENDORS.indexOf(vendor);
}

function sectionLabel(id: CapabilitySectionId): string {
  if (id === "project") return "This project";
  if (id === "shared") return "Shared";
  return vendorLabel(id.slice("vendor:".length));
}

function computeLayout(inventory: CapabilityInventory, lead: AgentVendor | null): readonly SectionShape[] {
  const items = new Map(inventory.items.map((item) => [item.key, item]));
  const sections = new Map<CapabilitySectionId, Map<string, UnitShape>>();
  for (const group of inventory.groups) {
    for (const key of group.itemKeys) {
      const item = items.get(key);
      if (item === undefined || item.vendors.length === 0) continue;
      const sectionId = sectionOf(item, group);
      const units = sections.get(sectionId) ?? new Map<string, UnitShape>();
      sections.set(sectionId, units);
      const shape = unitOf(item, group);
      const unit = units.get(shape.id) ?? { ...shape, audience: null, sharedVendors: [], rows: [] };
      units.set(shape.id, unit);
      const sharedVendors = item.vendors.filter((v) => !vendorSupportsCapabilityIsolation(v, item.kind, inventory));
      unit.rows.push({
        item,
        name: rowName(item, group),
        controllable: item.vendors.length > sharedVendors.length,
        sharedVendors,
        audience: null,
      });
    }
  }
  return [...sections]
    .sort(([a], [b]) => sectionRank(a, lead) - sectionRank(b, lead))
    .map(([id, units]) => {
      const list = [...units.values()];
      for (const unit of list) finishUnit(unit, id === "shared" || id === "project");
      list.sort((a, b) => a.order - b.order || a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
      return { id, label: sectionLabel(id), secondary: lead !== null && sectionRank(id, lead) > 2, units: list };
    });
}

const layoutCache = new WeakMap<CapabilityInventory, Map<string, readonly SectionShape[]>>();

function capabilityLayout(inventory: CapabilityInventory, lead: AgentVendor | null): readonly SectionShape[] {
  let byLead = layoutCache.get(inventory);
  if (byLead === undefined) {
    byLead = new Map();
    layoutCache.set(inventory, byLead);
  }
  const hit = byLead.get(lead ?? "");
  if (hit !== undefined) return hit;
  const layout = computeLayout(inventory, lead);
  byLead.set(lead ?? "", layout);
  return layout;
}

type ViewState = Pick<CapabilitiesView, "inventory" | "policy" | "inheritance">;

function computeSections(view: ViewState, lead: AgentVendor | null): readonly CapabilitySection[] {
  const layer = view.inheritance?.layer ?? null;
  return capabilityLayout(view.inventory, lead).map((section) => {
    const units = section.units.map((unit): CapabilityUnit => {
      const pluginEnabled = unit.pluginKey !== null ? capabilityEnabled(view.policy, unit.pluginKey) : null;
      const rows = unit.rows.map(({ item, name, controllable, sharedVendors, audience }): CapabilityRow => {
        const enabled = !controllable
          ? true
          : Object.hasOwn(view.policy.overrides, item.key)
            ? view.policy.overrides[item.key]!
            : pluginEnabled !== null
              ? pluginEnabled
              : capabilityEnabled(view.policy, item.key);
        return {
          key: item.key,
          kind: item.kind,
          name,
          description: item.description,
          enabled,
          pinned: controllable && layer !== null && capabilityPinned(layer, item.key),
          controllable,
          sharedVendors,
          audience,
        };
      });
      const counts = countRows(rows);
      const pluginPinned = unit.pluginKey !== null && counts.controllableTotal > 0 && layer !== null && capabilityPinned(layer, unit.pluginKey);
      return {
        id: unit.id,
        label: unit.label,
        single: unit.single,
        pluginKey: unit.pluginKey,
        pluginPinned,
        controllable: counts.controllableTotal > 0,
        audience: unit.audience,
        sharedVendors: unit.sharedVendors,
        rows,
        ...counts,
      };
    });
    const counts = sumUnits(units);
    return {
      id: section.id,
      label: section.label,
      secondary: section.secondary,
      controllable: counts.controllableTotal > 0,
      units,
      ...counts,
    };
  });
}

function countRows(rows: readonly CapabilityRow[]): { enabled: number; pinned: number; controllableTotal: number } {
  let enabled = 0;
  let pinned = 0;
  let controllableTotal = 0;
  for (const row of rows) {
    if (!row.controllable) continue;
    controllableTotal++;
    if (row.enabled) enabled++;
    if (row.pinned) pinned++;
  }
  return { enabled, pinned, controllableTotal };
}

function sumUnits(units: readonly CapabilityUnit[]): { total: number; controllableTotal: number; enabled: number; pinned: number } {
  return units.reduce(
    (sum, u) => ({
      total: sum.total + u.rows.length,
      controllableTotal: sum.controllableTotal + u.controllableTotal,
      enabled: sum.enabled + u.enabled,
      pinned: sum.pinned + Math.max(u.pinned, u.pluginPinned ? 1 : 0),
    }),
    { total: 0, controllableTotal: 0, enabled: 0, pinned: 0 },
  );
}

const sectionsCache = new WeakMap<ViewState, Map<string, readonly CapabilitySection[]>>();

export function capabilitySections(view: ViewState, lead: AgentVendor | null = null): readonly CapabilitySection[] {
  let byLead = sectionsCache.get(view);
  if (byLead === undefined) {
    byLead = new Map();
    sectionsCache.set(view, byLead);
  }
  const hit = byLead.get(lead ?? "");
  if (hit !== undefined) return hit;
  const sections = computeSections(view, lead);
  byLead.set(lead ?? "", sections);
  return sections;
}

const rowMatches = (row: CapabilityRow, needle: string) =>
  row.name.toLowerCase().includes(needle) || row.key.toLowerCase().includes(needle) || (row.description?.toLowerCase().includes(needle) ?? false);

export function filterCapabilitySections(sections: readonly CapabilitySection[], query: string): readonly CapabilitySection[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return sections;
  return sections.flatMap((section) => {
    const units = section.units.flatMap((unit): CapabilityUnit[] => {
      const rows = unit.label.toLowerCase().includes(needle) ? unit.rows : unit.rows.filter((row) => rowMatches(row, needle));
      if (rows.length === 0) return [];
      if (rows === unit.rows) return [unit];
      const counts = countRows(rows);
      return [{ ...unit, rows, controllable: counts.controllableTotal > 0, ...counts }];
    });
    if (units.length === 0) return [];
    const counts = sumUnits(units);
    return [{ ...section, units, controllable: counts.controllableTotal > 0, ...counts }];
  });
}

export function capabilityTotals(sections: readonly CapabilitySection[]): { enabled: number; total: number; pinned: number } {
  const { enabled, controllableTotal, pinned } = sumUnits(sections.flatMap((s) => s.units));
  return { enabled, total: controllableTotal, pinned };
}

function chunkPatchEntries(entries: ReadonlyArray<readonly [CapabilityKey, boolean | null]>): CapabilitiesPatch[] {
  const patches: CapabilitiesPatch[] = [];
  for (let i = 0; i < entries.length; i += PM_CAPABILITY_PATCH_MAX_KEYS) {
    patches.push({ set: Object.fromEntries(entries.slice(i, i + PM_CAPABILITY_PATCH_MAX_KEYS)) });
  }
  return patches;
}

export function rowsPatches(rows: readonly CapabilityRow[], on: boolean): CapabilitiesPatch[] {
  const keys = rows.filter((row) => row.controllable && row.enabled !== on).map((row) => row.key);
  return chunkPatchEntries(keys.map((key) => [key, on] as const));
}

function hasExplicitOverride(view: ViewState, key: CapabilityKey): boolean {
  return Object.hasOwn(view.policy.overrides, key) || (view.inheritance !== null && Object.hasOwn(view.inheritance.layer.overrides, key));
}

export function unitPatches(unit: CapabilityUnit, on: boolean, view: ViewState): CapabilitiesPatch[] {
  if (unit.pluginKey === null) return rowsPatches(unit.rows, on);
  const entries: Array<readonly [CapabilityKey, boolean | null]> = [[unit.pluginKey, on]];
  for (const row of unit.rows) {
    if (!row.controllable) continue;
    if (hasExplicitOverride(view, row.key)) entries.push([row.key, null]);
  }
  return chunkPatchEntries(entries);
}

export function rowPatches(unit: CapabilityUnit, row: CapabilityRow, on: boolean, view: ViewState): CapabilitiesPatch[] {
  if (unit.pluginKey === null) return [{ set: { [row.key]: on } }];
  const pluginOn = capabilityEnabled(view.policy, unit.pluginKey);
  if (on) {
    const remainingOff = unit.rows.filter((r) => r.controllable && r.key !== row.key && !r.enabled);
    if (!pluginOn && remainingOff.length === 0) return unitPatches(unit, true, view);
    if (pluginOn) {
      if (view.inheritance === null && view.policy.base[row.kind] === "none") return [{ set: { [row.key]: null } }];
      return [{ set: { [row.key]: true } }];
    }
    if (view.inheritance === null && view.policy.base[row.kind] === "none") return [{ set: { [row.key]: true } }];
    const entries: Array<readonly [CapabilityKey, boolean | null]> = [[unit.pluginKey, true]];
    if (hasExplicitOverride(view, row.key)) entries.push([row.key, null]);
    for (const sibling of remainingOff) entries.push([sibling.key, false]);
    return chunkPatchEntries(entries);
  }
  const remainingOn = unit.rows.filter((r) => r.controllable && r.key !== row.key && r.enabled);
  if (remainingOn.length === 0) return unitPatches(unit, false, view);
  if (!pluginOn) return [{ set: { [row.key]: null } }];
  return [{ set: { [row.key]: false } }];
}

export function patchedView(view: CapabilitiesView, patch: CapabilitiesPatch): CapabilitiesView {
  if (view.inheritance === null) return { ...view, policy: applyCapabilitiesPatch(view.policy, patch) };
  const { defaults } = view.inheritance;
  const layer = applyCapabilityLayerPatch(defaults, view.inheritance.layer, patch);
  return { ...view, policy: layerCapabilityPolicy(defaults, layer), inheritance: { defaults, layer } };
}

export function resetView(view: CapabilitiesView): CapabilitiesView {
  if (view.inheritance === null) return view;
  const { defaults } = view.inheritance;
  return { ...view, policy: layerCapabilityPolicy(defaults, EMPTY_CAPABILITY_LAYER), inheritance: { defaults, layer: EMPTY_CAPABILITY_LAYER } };
}

export const capabilityCustomized = (view: Pick<CapabilitiesView, "inheritance">): boolean =>
  view.inheritance !== null && !capabilityLayerEmpty(view.inheritance.layer);

export const capabilitiesQueryKey = (deviceKey: DeviceKey, scope: CapabilityScope) => ["capabilities", deviceKey, capabilityScopeKey(scope)] as const;

export function invalidateDeviceCapabilities(qc: QueryClient, deviceKey: DeviceKey): void {
  advanceQueryGenerationsWithPrefix(qc, `capabilities:${deviceKey}:`);
  void qc.invalidateQueries({ queryKey: ["capabilities", deviceKey] });
}

const customizedCapabilitiesQueryKey = (deviceKey: DeviceKey) => ["capabilities", deviceKey, "customized"] as const;

const generationId = (deviceKey: DeviceKey, scopeKey: CapabilityScopeKey) => `capabilities:${deviceKey}:${scopeKey}`;

const isScopeView = (query: Query, deviceKey: DeviceKey, except: CapabilityScopeKey | null, onlyProjects: boolean) => {
  const [root, device, key] = query.queryKey;
  if (root !== "capabilities" || device !== deviceKey || typeof key !== "string" || key === "customized" || key === except) return false;
  return !onlyProjects || key.startsWith("pm:");
};

function invalidateOtherViews(qc: QueryClient, deviceKey: DeviceKey, except: CapabilityScopeKey, onlyProjects: boolean): void {
  void qc.invalidateQueries({ predicate: (query) => isScopeView(query, deviceKey, except, onlyProjects) });
}

/** Without an explicit client the hooks follow the surrounding DeviceScope, so a remote project's page reads its own computer. */
function useCapabilityClient(explicit: HubClient | undefined): { client: HubClient; deviceKey: DeviceKey } {
  const contextClient = useClient();
  const client = explicit ?? contextClient;
  return { client, deviceKey: client.device ?? LOCAL_DEVICE };
}

export function useCapabilitiesView(scope: CapabilityScope, enabled = true, explicitClient?: HubClient) {
  const qc = useHubQueryClient();
  const { client, deviceKey } = useCapabilityClient(explicitClient);
  const queryKey = capabilitiesQueryKey(deviceKey, scope);
  return useQuery(
    {
      queryKey,
      queryFn: guardedQueryFn(qc, generationId(deviceKey, capabilityScopeKey(scope)), queryKey, () => client.fetchCapabilities(scope)),
      enabled,
      ...retainedRead(),
      staleTime: DEFAULT_QUERY_STALE_TIME_MS,
    },
    qc,
  );
}

export function useCustomizedCapabilityPms(explicitClient?: HubClient): readonly PmId[] | undefined {
  const qc = useHubQueryClient();
  const { client, deviceKey } = useCapabilityClient(explicitClient);
  return useQuery({ queryKey: customizedCapabilitiesQueryKey(deviceKey), queryFn: () => client.fetchCustomizedCapabilities(), select: (r) => r.pmIds }, qc).data;
}

type CapabilityEdit = { kind: "patch"; patch: CapabilitiesPatch } | { kind: "reset" };

function sendEdit(client: HubClient, scope: CapabilityScope, edit: CapabilityEdit): Promise<CapabilitiesView> {
  if (edit.kind === "patch") return client.patchCapabilities(scope, edit.patch);
  if (scope.kind !== "pm") throw new RangeError("only a project can reset to Project defaults");
  return client.resetPmCapabilities(scope.pmId);
}

export function useCapabilityEditor(scope: CapabilityScope, explicitClient?: HubClient) {
  const qc = useHubQueryClient();
  const { client, deviceKey } = useCapabilityClient(explicitClient);
  const queryKey = capabilitiesQueryKey(deviceKey, scope);
  const scopeKey = capabilityScopeKey(scope);
  const [error, setError] = useState<ErrorInfo | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const state = queryGenerationOf(qc, generationId(deviceKey, scopeKey));
  const { mutate } = useReadMutation(
    {
      reads: () => queryKey,
      mutationKey: queryKey,
      // One queue per scope keeps edits ordered, so the last response carries every toggle.
      scope: { id: queryKey.join(":") },
      send: (edit: CapabilityEdit) => sendEdit(client, scope, edit),
      store: () => (view) => {
        state.gen++;
        if (qc.isMutating({ mutationKey: queryKey }) <= 1) qc.setQueryData(queryKey, view);
      },
      onMutate: async (edit: CapabilityEdit) => {
        state.gen++;
        setError(null);
        await qc.cancelQueries({ queryKey });
        qc.setQueryData<CapabilitiesView>(queryKey, (view) => view && (edit.kind === "patch" ? patchedView(view, edit.patch) : resetView(view)));
      },
      onSuccess: () => {
        if (scope.kind === "default") invalidateOtherViews(qc, deviceKey, scopeKey, true);
        if (scope.kind === "pm") void qc.invalidateQueries({ queryKey: customizedCapabilitiesQueryKey(deviceKey) });
      },
      onError: (err: unknown) => {
        setError(errorText(err));
        void qc.invalidateQueries({ queryKey });
      },
    },
    qc,
  );
  const apply = useCallback((patches: readonly CapabilitiesPatch[]) => patches.forEach((patch) => mutate({ kind: "patch", patch })), [mutate]);
  const reset = useCallback(() => mutate({ kind: "reset" }), [mutate]);
  const refresh = async () => {
    state.gen++;
    const refreshId = state.gen;
    state.latest = refreshId;
    setRefreshing(true);
    setError(null);
    try {
      const store = (view: CapabilitiesView) => {
        // A newer rescan owns the write; a toggle made meanwhile is newer than this response, so refetch instead of writing it.
        if (state.latest !== refreshId) return;
        if (state.gen === refreshId && qc.isMutating({ mutationKey: queryKey }) === 0) {
          state.gen++;
          qc.setQueryData(queryKey, view);
        } else void qc.invalidateQueries({ queryKey });
        invalidateOtherViews(qc, deviceKey, scopeKey, false);
      };
      await sendForRead(qc, { queryKey }, () => client.fetchCapabilities(scope, { refresh: true }), store, { rereads: true });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setRefreshing(false);
    }
  };
  return { apply, reset, error, refreshing, refresh };
}
