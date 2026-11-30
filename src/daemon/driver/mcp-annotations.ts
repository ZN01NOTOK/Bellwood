// Invariant: stdio MCP probes run inside the read-only OS sandbox without HUB_* env vars, and failed probes cache only for READONLY_MCP_CATALOG_RETRY_MS.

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
  readonly vendor: AgentVendor;
  readonly homeDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly servers: readonly string[];
  readonly policy: ReadonlyPolicy;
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

/**
 * Precondition: result is the raw JSON-RPC result payload from an MCP tools/list response.
 * Postcondition: returns valid tools with normalized boolean readOnlyHint and destructiveHint annotations (or null when omitted) plus nextCursor, skipping malformed entries without throwing.
 */
export function parseMcpToolsListResult(_result: unknown): McpToolsListPage {
  throw new Error("Not implemented");
}

/**
 * Precondition: options optionally inject clock, custom listTools transport, or vendor sync adapters.
 * Postcondition: returns a bounded LRU-backed service keyed on vendor, server config, and config file stat identity that probes only requested non-denied servers, truncates at READONLY_MCP_MAX_TOOLS_PER_SERVER, caches failures only for READONLY_MCP_CATALOG_RETRY_MS, and aborts in-flight probes on close().
 */
export function createReadonlyMcpCatalogService(_options?: ReadonlyMcpCatalogServiceOptions): ReadonlyMcpCatalogService {
  throw new Error("Not implemented");
}
