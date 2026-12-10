// dsh has no global MCP config; mcp.json is injected through ACP session.mcpServers, and dsh-acp supports http but not sse.
import { join } from "node:path";
import type { McpServer } from "@agentclientprotocol/sdk/unstable";
import type { CanonicalMcpServer, ScannedCloudConnector, VendorSyncAdapter, VendorSyncContext } from "../daemon-types.ts";
import { isPlainObject, patchJsoncMapEntries, readJsoncObjectFile } from "../_common/sync/jsonc.ts";
import {
  collectProtectedJsonMcpNames,
  materializeMcpForVendor,
  parseCommonJsonMcpEntry,
  serializeCommonJsonMcpEntry,
} from "../_common/sync/mcp.ts";
import { resolveDeepSeekHome } from "./paths.ts";

export function resolveDeepSeekMcpConfigPath(ctx: VendorSyncContext): string {
  return join(resolveDeepSeekHome(ctx.userHome, ctx.env), "mcp.json");
}

export function canonicalToAcpMcpServer(
  name: string,
  server: CanonicalMcpServer,
  env: Readonly<Record<string, string | undefined>> = process.env,
): McpServer {
  const materialized = materializeMcpForVendor(server, false);
  if (materialized.transport === "stdio") {
    return {
      name,
      command: materialized.command,
      args: [...materialized.args],
      env: Object.entries(materialized.env).map(([k, v]) => ({ name: k, value: v })),
    };
  }
  const headers = Object.entries(materialized.headers).map(([k, v]) => ({ name: k, value: v }));
  if (
    materialized.transport === "http" &&
    materialized.bearerTokenEnvVar &&
    !headers.some((h) => h.name.toLowerCase() === "authorization") &&
    !/^HUB_/i.test(materialized.bearerTokenEnvVar)
  ) {
    const token = env[materialized.bearerTokenEnvVar];
    if (token) headers.push({ name: "Authorization", value: `Bearer ${token}` });
  }
  return {
    type: "http",
    name,
    url: materialized.url,
    headers,
  };
}

export function loadDeepSeekAcpMcpServers(
  dshHome: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): McpServer[] {
  const configPath = join(dshHome, "mcp.json");
  let doc: ReturnType<typeof readJsoncObjectFile>;
  try {
    doc = readJsoncObjectFile(configPath);
  } catch {
    return [];
  }
  if (!doc.exists || !isPlainObject(doc.data.mcpServers)) return [];
  const out: McpServer[] = [];
  for (const [name, rawEntry] of Object.entries(doc.data.mcpServers)) {
    const parsed = parseCommonJsonMcpEntry(name, rawEntry);
    if (parsed.server) {
      out.push(canonicalToAcpMcpServer(name, parsed.server, env));
    }
  }
  return out;
}

export const deepseekSyncAdapter: VendorSyncAdapter = {
  supportsSseMcp: false,

  scanMcp(ctx) {
    const configPath = resolveDeepSeekMcpConfigPath(ctx);
    const doc = readJsoncObjectFile(configPath);
    const servers: Record<string, CanonicalMcpServer> = {};
    const nonSyncable: ScannedCloudConnector[] = [];

    if (isPlainObject(doc.data.mcpServers)) {
      for (const [name, rawEntry] of Object.entries(doc.data.mcpServers)) {
        const parsed = parseCommonJsonMcpEntry(name, rawEntry);
        if (parsed.nonSyncable) {
          nonSyncable.push(parsed.nonSyncable);
        } else if (parsed.server) {
          servers[name] = parsed.server;
        }
      }
    }

    return { configPath, servers, nonSyncable };
  },

  planMcpPatch(ctx, { upsert, removeNames, isProtectedServer }) {
    const configPath = resolveDeepSeekMcpConfigPath(ctx);
    const doc = readJsoncObjectFile(configPath);
    const existingMcp = isPlainObject(doc.data.mcpServers) ? doc.data.mcpServers : {};
    const { skipUpsert, skipRemove } = collectProtectedJsonMcpNames(existingMcp, isProtectedServer);

    const serializedUpsert: Record<string, Record<string, unknown>> = {};
    for (const [name, spec] of Object.entries(upsert)) {
      if (skipUpsert.has(name)) continue;
      serializedUpsert[name] = serializeCommonJsonMcpEntry(spec, {
        supportsSseMcp: false,
        explicitType: false,
      });
    }

    const safeRemove = new Set<string>();
    for (const name of removeNames) {
      if (!skipRemove.has(name)) safeRemove.add(name);
    }

    const nextContent = patchJsoncMapEntries({
      doc,
      mapKey: "mcpServers",
      upsert: serializedUpsert,
      removeNames: safeRemove,
    });
    return { configPath, nextContent, mode: 0o600 };
  },

  skillTarget() {
    return { mode: "native" };
  },
};
