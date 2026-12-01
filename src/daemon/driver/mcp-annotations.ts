import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { LRUCache } from "lru-cache";
import { VENDOR_DAEMONS } from "../../vendors/daemon-registry.ts";
import { probeMcpServer } from "./mcp-probe.ts";
import { configuredNpmCache, isNpxCommand } from "./npx-cache.ts";
import {
  READONLY_MCP_CATALOG_MAX_ENTRIES, READONLY_MCP_CATALOG_RETRY_MS, READONLY_MCP_CATALOG_TTL_MS,
  READONLY_MCP_MAX_TOOLS_PER_SERVER, READONLY_MCP_PROBE_TIMEOUT_MS, READONLY_MCP_PROBE_NPX_TIMEOUT_MS, type ReadonlyMcpServerCatalog,
} from "../../shared/index.ts";
import type {
  AgentVendor,
  ConnectorToolAnnotations,
  ReadonlyMcpCatalog,
  ReadonlyPolicy,
} from "../../shared/index.ts";
import type { CanonicalMcpServer, VendorSyncAdapter } from "../../vendors/daemon-types.ts";

export interface McpListedTool {
  readonly name: string;
  readonly annotations: ConnectorToolAnnotations | null;
}

export interface McpToolsListPage {
  readonly tools: readonly McpListedTool[];
  readonly nextCursor: string | null;
}

export interface ReadonlyMcpAnnotationProbeInput {
  readonly cwd?: string;
  readonly vendor: AgentVendor;
  readonly homeDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly servers: readonly string[];
  readonly policy: ReadonlyPolicy;
  readonly tmpDir?: string;
  readonly signal?: AbortSignal;
}

export type ListMcpServerTools = (
  serverName: string,
  server: CanonicalMcpServer,
  options: { readonly timeoutMs: number; readonly signal?: AbortSignal },
) => Promise<readonly McpListedTool[]>;

export interface ReadonlyMcpCatalogServiceOptions {
  readonly now?: () => number;
  readonly listTools?: ListMcpServerTools;
  readonly adapters?: Partial<Record<AgentVendor, VendorSyncAdapter>>;
}

export interface ReadonlyMcpCatalogService {
  probeForLaunch(input: ReadonlyMcpAnnotationProbeInput): Promise<ReadonlyMcpCatalog>;
  invalidate(): void;
  close(): Promise<void>;
}

export { parseMcpToolsListResult } from "./mcp-tools-list.ts";

const failed: ReadonlyMcpServerCatalog = { probed: false, tools: {} };

function configIdentity(path: string): string {
  const stat = statSync(path, { bigint: true });
  return [stat.dev, stat.ino, stat.mtimeNs, stat.size].join(":");
}

export function createReadonlyMcpCatalogService(options: ReadonlyMcpCatalogServiceOptions = {}): ReadonlyMcpCatalogService {
  const now = options.now ?? Date.now;
  const cache = new LRUCache<string, { value: ReadonlyMcpServerCatalog; expires: number }>({ max: READONLY_MCP_CATALOG_MAX_ENTRIES });
  const shutdown = new AbortController();
  const pending = new Set<Promise<ReadonlyMcpCatalog>>();
  let generation = 0;

  async function probe(input: ReadonlyMcpAnnotationProbeInput): Promise<ReadonlyMcpCatalog> {
    const names = [...new Set(input.servers)].sort();
    const results: Record<string, ReadonlyMcpServerCatalog> = Object.create(null);
    for (const name of names) results[name] = failed;
    const adapter = options.adapters?.[input.vendor] ?? VENDOR_DAEMONS[input.vendor].sync;
    if (!adapter || !names.length || shutdown.signal.aborted) return results;
    const version = generation;
    try {
      const scan = adapter.scanMcp({ userHome: input.homeDir, env: input.env });
      const stat = configIdentity(scan.configPath);
      const scope = createHash("sha256").update(JSON.stringify([input.vendor, scan.configPath, stat, input.cwd ?? input.homeDir, input.env])).digest("hex");
      for (const name of names) {
        if (!Object.hasOwn(scan.servers, name) || shutdown.signal.aborted || input.signal?.aborted) continue;
        if (input.policy.connectors.deny.some((rule) => ["*", "*/*", name, name + "/*"].includes(rule))) continue;
        const spec = scan.servers[name]!;
        const key = createHash("sha256").update(JSON.stringify([scope, name, spec])).digest("hex");
        const hit = cache.get(key);
        const npx = spec.transport === "stdio" && isNpxCommand(spec.command);
        const cacheFromNpmrc = npx && !configuredNpmCache(spec.env) && !configuredNpmCache(input.env);
        if (hit && now() < hit.expires) {
          results[name] = hit.value;
          continue;
        }
        const timeoutMs = npx ? READONLY_MCP_PROBE_NPX_TIMEOUT_MS : READONLY_MCP_PROBE_TIMEOUT_MS;
        const signals = [shutdown.signal, AbortSignal.timeout(timeoutMs)];
        if (input.signal) signals.push(input.signal);
        const signal = AbortSignal.any(signals);
        let value = failed;
        try {
          const list = options.listTools
            ? await options.listTools(name, spec, { signal, timeoutMs })
            : await probeMcpServer(spec, input, signal);
          signal.throwIfAborted();
          const entries = list.slice(0, READONLY_MCP_MAX_TOOLS_PER_SERVER).map((t) => [t.name, t.annotations] as const);
          const tools = Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)));
          if (entries.length && Object.keys(tools).length === entries.length) {
            value = { probed: true, tools, ...(list.length > entries.length && { truncated: true }) };
          }
        } catch {
          value = failed;
        }
        if (version !== generation || shutdown.signal.aborted || configIdentity(scan.configPath) !== stat) return Object.fromEntries(names.map((n) => [n, failed]));
        results[name] = value;
        // The selected npm installation can change without a change to the vendor configuration.
        if (!cacheFromNpmrc || !value.probed) cache.set(key, { value, expires: now() + (value.probed ? READONLY_MCP_CATALOG_TTL_MS : READONLY_MCP_CATALOG_RETRY_MS) });
      }
      if (configIdentity(scan.configPath) !== stat) return Object.fromEntries(names.map((n) => [n, failed]));
    } catch {
      return Object.fromEntries(names.map((n) => [n, failed]));
    }
    return results;
  }

  return {
    probeForLaunch(input) {
      const task = probe(input).finally(() => pending.delete(task));
      pending.add(task);
      return task;
    },
    invalidate() { generation++; cache.clear(); },
    async close() {
      shutdown.abort();
      await Promise.allSettled([...pending]);
      cache.clear();
    },
  };
}
