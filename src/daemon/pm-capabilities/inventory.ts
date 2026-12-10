import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { LRUCache } from "lru-cache";
import {
  MAX_VENDOR_SYNC_SKILL_ITEMS,
  PM_CAPABILITY_INVENTORY_MAX_ITEMS,
  PM_CAPABILITY_INVENTORY_RETRY_MS,
  PM_CAPABILITY_INVENTORY_SCOPE_CACHE_MAX,
  PM_CAPABILITY_INVENTORY_TTL_MS,
} from "../../shared/limits.ts";
import {
  capabilityKey,
  type CapabilityGroup,
  type CapabilityInventory,
  type CapabilityIsolationMap,
  type CapabilityItem,
  type CapabilityKind,
  type CapabilityKey,
  type CapabilitySource,
} from "../../shared/pm-capabilities.ts";
import { AGENT_VENDORS, vendorSpec, type AgentVendor } from "../../shared/vendors.ts";
import { VENDOR_DAEMONS } from "../../vendors/daemon-registry.ts";
import type { VendorCapabilityScan, VendorSyncAdapter, VendorSyncContext } from "../../vendors/daemon-types.ts";
import {
  inspectSkillTargetEntry,
  listCanonicalSkillNames,
  readSkillDescription,
  safeRealpath,
} from "../../vendors/_common/sync/skills.ts";

export interface CapabilityInventoryOptions {
  ctx: VendorSyncContext;
  now?: () => number;
  adapters?: Partial<Record<AgentVendor, VendorSyncAdapter>>;
}

export interface CapabilityInventoryService {
  get(scope: { projectDir: string | null }): Promise<CapabilityInventory>;
  invalidate(): void;
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface CachedInventoryEntry {
  inventory: CapabilityInventory;
  cachedAt: number;
  ttlMs: number;
  stamp: string;
  watchPaths: WatchPaths;
}

interface WatchPaths {
  paths: string[];
  skillRoots: string[];
}

function singlePathStamp(target: string): string {
  try {
    const st = statSync(target);
    if (st.isDirectory()) {
      let count = 0;
      try {
        count = readdirSync(target).length;
      } catch {
        count = -1;
      }
      return `d:${st.mtimeMs}:${count}`;
    }
    return `f:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
}

function skillRootStamp(root: string): ReadonlyArray<readonly [string, string]> {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()))
      .map((entry) => entry.name)
      .sort(cmpStr)
      .slice(0, MAX_VENDOR_SYNC_SKILL_ITEMS)
      .map((name) => [name, singlePathStamp(join(root, name, "SKILL.md"))]);
  } catch {
    return [];
  }
}

function computeStamp({ paths, skillRoots }: WatchPaths): string {
  return JSON.stringify([paths.map(singlePathStamp), skillRoots.map(skillRootStamp)]);
}

function groupIdFor(kind: CapabilityKind, source: CapabilitySource): string {
  switch (source.kind) {
    case "global":
      return `${kind}:global`;
    case "project":
      return `${kind}:project:${source.projectLabel}`;
    case "plugin":
      return `${kind}:plugin:${source.vendor}:${source.plugin}`;
    case "vendor_bundled":
      return `${kind}:bundled:${source.vendor}`;
    case "account":
      return `${kind}:account:${source.vendor}`;
  }
}

function groupLabelFor(source: CapabilitySource, pluginLabels: ReadonlyMap<string, string>): string {
  switch (source.kind) {
    case "global":
      return "Global";
    case "project":
      return source.projectLabel;
    case "plugin":
      return pluginLabels.get(`${source.vendor}:${source.plugin}`) ?? source.plugin;
    case "vendor_bundled":
      return `${vendorSpec(source.vendor).label} bundled`;
    case "account":
      return vendorSpec(source.vendor).label;
  }
}

const ALL_SHARED_ISOLATION: CapabilityIsolationMap = { skill: "shared", mcp: "shared", connector: "shared" };

function buildVendorIsolationMap(): Readonly<Partial<Record<AgentVendor, CapabilityIsolationMap>>> {
  const map: Partial<Record<AgentVendor, CapabilityIsolationMap>> = {};
  for (const vendor of AGENT_VENDORS) {
    map[vendor] = VENDOR_DAEMONS[vendor].capabilityLaunch
      ? vendorSpec(vendor).capabilities.isolation
      : ALL_SHARED_ISOLATION;
  }
  return map;
}

interface MutableItem {
  key: CapabilityKey;
  kind: CapabilityKind;
  name: string;
  description: string | null;
  groupId: string;
  source: CapabilitySource;
  vendors: Set<AgentVendor>;
  dir?: string;
  skillDirs: Partial<Record<AgentVendor, string>>;
  plugins: Partial<Record<AgentVendor, string>>;
}

function listSubdirs(parent: string, max: number): string[] {
  try {
    return readdirSync(parent, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()))
      .map((entry) => entry.name)
      .sort(cmpStr)
      .slice(0, max);
  } catch {
    return [];
  }
}

function collectWatchPaths(
  ctx: VendorSyncContext,
  adapters: ReadonlyArray<{ vendor: AgentVendor; adapter: VendorSyncAdapter }>,
  projectDir: string | null,
): WatchPaths {
  const set = new Set<string>();
  const claudeDir = ctx.env.CLAUDE_CONFIG_DIR?.trim() || join(ctx.userHome, ".claude");
  const codexDir = ctx.env.CODEX_HOME?.trim() || join(ctx.userHome, ".codex");
  const skillRoots = new Set([join(ctx.userHome, ".agents", "skills"), join(codexDir, "skills", ".system")]);
  set.add(join(claudeDir, "settings.json"));
  set.add(join(claudeDir, "plugins", "installed_plugins.json"));
  const claudeSyncedPluginsDir = join(claudeDir, "plugins", "synced");
  set.add(claudeSyncedPluginsDir);
  for (const acc of listSubdirs(claudeSyncedPluginsDir, 16)) {
    const accDir = join(claudeSyncedPluginsDir, acc);
    set.add(accDir);
    set.add(join(accDir, "manifest.json"));
  }
  const claudeSyncedSkillsDir = join(claudeDir, "skills", "synced");
  set.add(claudeSyncedSkillsDir);
  for (const acc of listSubdirs(claudeSyncedSkillsDir, 16)) {
    skillRoots.add(join(claudeSyncedSkillsDir, acc));
  }
  const codexPluginsCacheDir = join(codexDir, "plugins", "cache");
  set.add(codexPluginsCacheDir);
  for (const marketplace of listSubdirs(codexPluginsCacheDir, 16)) {
    const mpDir = join(codexPluginsCacheDir, marketplace);
    set.add(mpDir);
    for (const plugin of listSubdirs(mpDir, 64)) {
      set.add(join(mpDir, plugin));
    }
  }
  const codexAppsToolsDir = join(codexDir, "cache", "codex_apps_tools");
  set.add(codexAppsToolsDir);
  try {
    for (const f of readdirSync(codexAppsToolsDir).filter((n) => n.endsWith(".json")).slice(0, 4)) {
      set.add(join(codexAppsToolsDir, f));
    }
  } catch {}

  for (const { adapter } of adapters) {
    try {
      const paths = adapter.mcpConfigPaths?.(ctx) ?? [adapter.scanMcp(ctx).configPath];
      for (const path of paths) if (path) set.add(path);
    } catch {}
    const globalTarget = adapter.skillTarget(ctx, { kind: "global" });
    if (globalTarget.mode === "symlink") skillRoots.add(globalTarget.targetDir);
    if (projectDir !== null) {
      const projTarget = adapter.skillTarget(ctx, { kind: "project", projectDir });
      if (projTarget.mode === "symlink") skillRoots.add(projTarget.targetDir);
    }
  }
  if (projectDir !== null) {
    skillRoots.add(join(projectDir, ".agents", "skills"));
  }
  return { paths: [...set].sort(cmpStr), skillRoots: [...skillRoots].sort(cmpStr) };
}

export function createCapabilityInventory(options: CapabilityInventoryOptions): CapabilityInventoryService {
  const { ctx } = options;
  const now = options.now ?? Date.now;
  const cache = new LRUCache<string, CachedInventoryEntry>({ max: PM_CAPABILITY_INVENTORY_SCOPE_CACHE_MAX });
  const inflight = new Map<string, Promise<CapabilityInventory>>();
  let generation = 0;

  function resolveAdapters(): Array<{ vendor: AgentVendor; adapter: VendorSyncAdapter }> {
    const list: Array<{ vendor: AgentVendor; adapter: VendorSyncAdapter }> = [];
    for (const vendor of AGENT_VENDORS) {
      const adapter = options.adapters?.[vendor] ?? VENDOR_DAEMONS[vendor].sync;
      if (adapter) list.push({ vendor, adapter });
    }
    return list;
  }

  async function buildInventory(projectDir: string | null, adapters: ReturnType<typeof resolveAdapters>): Promise<{
    inventory: CapabilityInventory;
    hadError: boolean;
  }> {
    const scannedAt = now();
    let hadError = false;
    let truncated = false;

    const itemsMap = new Map<CapabilityKey, MutableItem>();
    const pluginLabels = new Map<string, string>();

    const upsertItem = (input: {
      key: CapabilityKey;
      kind: CapabilityKind;
      name: string;
      description: string | null;
      source: CapabilitySource;
      vendor: AgentVendor;
      dir?: string;
    }) => {
      const pluginId =
        input.source.kind === "plugin" && input.source.vendor === input.vendor ? input.source.plugin : undefined;
      let existing = itemsMap.get(input.key);
      if (!existing) {
        const groupId = groupIdFor(input.kind, input.source);
        existing = {
          key: input.key,
          kind: input.kind,
          name: input.name,
          description: input.description,
          groupId,
          source: input.source,
          vendors: new Set([input.vendor]),
          ...(input.dir !== undefined ? { dir: input.dir } : {}),
          skillDirs: input.dir !== undefined ? { [input.vendor]: input.dir } : {},
          plugins: pluginId !== undefined ? { [input.vendor]: pluginId } : {},
        };
        itemsMap.set(input.key, existing);
      } else {
        existing.vendors.add(input.vendor);
        if (existing.description === null && input.description !== null) {
          existing.description = input.description;
        }
        if (input.dir !== undefined) {
          existing.dir ??= input.dir;
          existing.skillDirs[input.vendor] ??= input.dir;
        }
        if (pluginId !== undefined) existing.plugins[input.vendor] ??= pluginId;
      }
    };

    const scanSkillsScope = (
      canonicalDir: string,
      scopeArg: { kind: "global" } | { kind: "project"; projectDir: string },
      source: CapabilitySource,
    ) => {
      const canonicalScan = listCanonicalSkillNames(canonicalDir);
      if (canonicalScan.truncated) truncated = true;
      for (const name of canonicalScan.names) {
        const skillDir = join(canonicalDir, name);
        const desc = readSkillDescription(skillDir);
        const key = capabilityKey("skill", name);
        for (const { vendor, adapter } of adapters) {
          const target = adapter.skillTarget(ctx, scopeArg);
          if (target.mode === "native") {
            upsertItem({ key, kind: "skill", name, description: desc, source, vendor, dir: skillDir });
          } else {
            const state = inspectSkillTargetEntry(target.targetDir, canonicalDir, name);
            if (state === "whole_dir_symlink" || state === "linked" || state === "managed_copy") {
              upsertItem({
                key,
                kind: "skill",
                name,
                description: desc,
                source,
                vendor,
                dir: join(target.targetDir, name),
              });
            }
          }
        }
      }

      for (const { vendor, adapter } of adapters) {
        const target = adapter.skillTarget(ctx, scopeArg);
        if (target.mode !== "symlink" || !existsSync(target.targetDir)) continue;
        const privateScan = listCanonicalSkillNames(target.targetDir);
        if (privateScan.truncated) truncated = true;
        for (const name of privateScan.names) {
          const key = capabilityKey("skill", name);
          const dir = join(target.targetDir, name);
          const desc = readSkillDescription(dir);
          upsertItem({ key, kind: "skill", name, description: desc, source, vendor, dir });
        }
      }
    };

    scanSkillsScope(join(ctx.userHome, ".agents", "skills"), { kind: "global" }, { kind: "global" });
    if (projectDir !== null && projectDir.trim() !== "") {
      const realProj = safeRealpath(projectDir);
      if (realProj !== safeRealpath(ctx.userHome)) {
        const projectLabel = basename(projectDir.replace(/[/\\]+$/, "")) || projectDir;
        scanSkillsScope(
          join(projectDir, ".agents", "skills"),
          { kind: "project", projectDir },
          { kind: "project", projectLabel },
        );
      }
    }

    for (const { vendor, adapter } of adapters) {
      try {
        const mcpRes = adapter.scanMcp(ctx);
        for (const serverName of Object.keys(mcpRes.servers)) {
          upsertItem({
            key: capabilityKey("mcp", serverName),
            kind: "mcp",
            name: serverName,
            description: null,
            source: { kind: "global" },
            vendor,
          });
        }
      } catch {
        hadError = true;
      }
    }

    const extraScans = await Promise.allSettled(
      adapters.map(async ({ vendor, adapter }) => {
        if (!adapter.scanCapabilities) return { vendor, scan: null as VendorCapabilityScan | null };
        const scan = await adapter.scanCapabilities(ctx, { projectDir });
        return { vendor, scan };
      }),
    );

    for (const res of extraScans) {
      if (res.status === "rejected") {
        hadError = true;
        continue;
      }
      const { vendor, scan } = res.value;
      if (!scan) continue;
      for (const p of scan.plugins) {
        pluginLabels.set(`${vendor}:${p.id}`, p.label);
      }
      for (const s of scan.skills) {
        upsertItem({
          key: capabilityKey("skill", s.name),
          kind: "skill",
          name: s.name,
          description: s.description,
          source: s.source,
          vendor,
          dir: s.dir,
        });
      }
      for (const m of scan.mcp) {
        upsertItem({
          key: capabilityKey("mcp", m.name),
          kind: "mcp",
          name: m.name,
          description: null,
          source: m.source,
          vendor,
        });
      }
      for (const c of scan.connectors) {
        upsertItem({
          key: capabilityKey("connector", c.id, vendor),
          kind: "connector",
          name: c.name,
          description: null,
          source: { kind: "account", vendor },
          vendor,
        });
      }
    }

    const orderedKeys = [...itemsMap.keys()].sort(cmpStr);
    if (orderedKeys.length > PM_CAPABILITY_INVENTORY_MAX_ITEMS) {
      truncated = true;
    }
    const keptKeys = orderedKeys.slice(0, PM_CAPABILITY_INVENTORY_MAX_ITEMS);
    const items: CapabilityItem[] = [];
    const groupsById = new Map<
      string,
      { id: string; kind: CapabilityKind; label: string; source: CapabilitySource; itemKeys: CapabilityKey[] }
    >();

    for (const key of keptKeys) {
      const m = itemsMap.get(key)!;
      const sortedVendors = AGENT_VENDORS.filter((v) => m.vendors.has(v));
      const hasMultiDirs = Object.keys(m.skillDirs).length > 1;
      items.push({
        key: m.key,
        kind: m.kind,
        name: m.name,
        description: m.description,
        groupId: m.groupId,
        vendors: sortedVendors,
        ...(m.dir !== undefined ? { dir: m.dir } : {}),
        ...(hasMultiDirs ? { skillDirs: m.skillDirs } : {}),
        ...(Object.keys(m.plugins).length > 0 ? { plugins: m.plugins } : {}),
      });
      let group = groupsById.get(m.groupId);
      if (!group) {
        group = {
          id: m.groupId,
          kind: m.kind,
          label: groupLabelFor(m.source, pluginLabels),
          source: m.source,
          itemKeys: [],
        };
        groupsById.set(m.groupId, group);
      }
      group.itemKeys.push(m.key);
    }

    const groups: CapabilityGroup[] = [...groupsById.values()].sort((a, b) => cmpStr(a.id, b.id));
    return {
      inventory: { scannedAt, items, groups, truncated, vendorIsolation: buildVendorIsolationMap() },
      hadError,
    };
  }

  async function scanAndCache(cacheKey: string, projectDir: string | null, retry: boolean): Promise<CapabilityInventory> {
    const genAtStart = generation;
    const adapters = resolveAdapters();
    const watchPaths = collectWatchPaths(ctx, adapters, projectDir);
    const stamp = computeStamp(watchPaths);
    const { inventory, hadError } = await buildInventory(projectDir, adapters);
    if (generation !== genAtStart || computeStamp(watchPaths) !== stamp) {
      return retry ? scanAndCache(cacheKey, projectDir, false) : inventory;
    }
    cache.set(cacheKey, {
      inventory,
      cachedAt: now(),
      ttlMs: hadError ? PM_CAPABILITY_INVENTORY_RETRY_MS : PM_CAPABILITY_INVENTORY_TTL_MS,
      stamp,
      watchPaths,
    });
    return inventory;
  }

  return {
    async get(scope) {
      const normalizedProject =
        scope.projectDir !== null && scope.projectDir.trim() !== "" ? safeRealpath(scope.projectDir.trim()) : null;
      const cacheKey = normalizedProject ?? "";
      const currentNow = now();
      const cached = cache.get(cacheKey);
      if (cached !== undefined && currentNow - cached.cachedAt < cached.ttlMs) {
        const latestStamp = computeStamp(cached.watchPaths);
        if (latestStamp === cached.stamp) {
          return cached.inventory;
        }
      }

      const existingPromise = inflight.get(cacheKey);
      if (existingPromise !== undefined) return existingPromise;

      const promise = scanAndCache(cacheKey, normalizedProject, true).finally(() => {
        inflight.delete(cacheKey);
      });
      inflight.set(cacheKey, promise);
      return promise;
    },

    invalidate() {
      generation++;
      cache.clear();
    },
  };
}
