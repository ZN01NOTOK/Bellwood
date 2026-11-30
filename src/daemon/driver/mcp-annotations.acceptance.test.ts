import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  READONLY_MCP_CATALOG_MAX_ENTRIES,
  READONLY_MCP_CATALOG_RETRY_MS,
  READONLY_MCP_CATALOG_TTL_MS,
  READONLY_MCP_MAX_TOOLS_PER_SERVER,
  buildReadonlyPolicy,
} from "../../shared/index.ts";
import type { CanonicalMcpServer, VendorSyncAdapter } from "../../vendors/daemon-types.ts";
import {
  createReadonlyMcpCatalogService,
  parseMcpToolsListResult,
  type ListMcpServerTools,
  type McpListedTool,
} from "./mcp-annotations.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function fakeAdapter(configPath: string, servers: () => Record<string, CanonicalMcpServer>): VendorSyncAdapter {
  return {
    supportsSseMcp: false,
    scanMcp: () => ({ configPath, servers: servers(), nonSyncable: [] }),
    planMcpPatch: () => ({ configPath, nextContent: null }),
    skillTarget: () => ({ mode: "native" }),
  };
}

describe("readonly MCP annotation catalog (acceptance: probing, stat invalidation, bounds, and shutdown)", () => {
  it("S7: parseMcpToolsListResult normalizes valid annotations, preserves null for omitted annotations, and skips malformed entries", () => {
    const page = parseMcpToolsListResult({
      tools: [
        { name: "codegraph_explore" },
        { name: "get_build", annotations: { readOnlyHint: true, destructiveHint: false } },
        { name: "bad_types", annotations: { readOnlyHint: "yes", destructiveHint: 1 } },
        { name: "" },
        null,
        42,
      ],
      nextCursor: "page-2",
    });
    expect(page).toEqual({
      tools: [
        { name: "codegraph_explore", annotations: null },
        { name: "get_build", annotations: { readOnlyHint: true, destructiveHint: false } },
        { name: "bad_types", annotations: {} },
      ],
      nextCursor: "page-2",
    });
    expect(parseMcpToolsListResult("not-an-object")).toEqual({ tools: [], nextCursor: null });
  });

  it("S1/S3/S4: probes only requested servers, caches by config stat identity for TTL, and retries failures after short backoff", async () => {
    const dir = makeTempDir("mcp-ann-cache-");
    const configPath = join(dir, "mcp_config.json");
    writeFileSync(configPath, '{"mcpServers":{}}\n', "utf8");

    let clock = 10_000;
    let shouldFail = true;
    const probed: string[] = [];
    const listTools: ListMcpServerTools = async (serverName) => {
      probed.push(serverName);
      if (serverName === "flaky" && shouldFail) throw new Error("connection refused");
      if (serverName === "codegraph") return [{ name: "codegraph_explore", annotations: null }];
      return [{ name: "get_build", annotations: { readOnlyHint: true } }];
    };

    const servers: Record<string, CanonicalMcpServer> = {
      codegraph: { transport: "stdio", command: "codegraph-mcp", args: [], env: {} },
      flaky: { transport: "stdio", command: "flaky-mcp", args: [], env: {} },
      unmounted: { transport: "stdio", command: "danger-mcp", args: [], env: {} },
    };
    const svc = createReadonlyMcpCatalogService({
      now: () => clock,
      listTools,
      adapters: { agy: fakeAdapter(configPath, () => servers) },
    });
    const policy = buildReadonlyPolicy({ homeDir: dir, stateDir: join(dir, "state"), env: {} });

    const first = await svc.probeForLaunch({
      vendor: "agy",
      homeDir: dir,
      env: {},
      servers: ["codegraph", "flaky"],
      policy,
    });
    expect(probed).toEqual(["codegraph", "flaky"]);
    expect(first.codegraph).toEqual({ probed: true, tools: { codegraph_explore: null } });
    expect(first.flaky).toEqual({ probed: false, tools: {} });
    expect(first.unmounted).toBeUndefined();

    // Within retry backoff: both hit cache.
    clock += READONLY_MCP_CATALOG_RETRY_MS - 1;
    await svc.probeForLaunch({ vendor: "agy", homeDir: dir, env: {}, servers: ["codegraph", "flaky"], policy });
    expect(probed).toEqual(["codegraph", "flaky"]);

    // After short retry backoff: only failed server re-probes and recovers.
    shouldFail = false;
    clock += 2;
    const recovered = await svc.probeForLaunch({
      vendor: "agy",
      homeDir: dir,
      env: {},
      servers: ["codegraph", "flaky"],
      policy,
    });
    expect(probed).toEqual(["codegraph", "flaky", "flaky"]);
    expect(recovered.flaky?.probed).toBe(true);

    // Editing config file on disk changes stat identity and invalidates cache immediately even within TTL.
    writeFileSync(configPath, '{"mcpServers":{"codegraph":{},"updated":true}}\n', "utf8");
    utimesSync(configPath, new Date(clock + 5_000), new Date(clock + 5_000));
    await svc.probeForLaunch({ vendor: "agy", homeDir: dir, env: {}, servers: ["codegraph"], policy });
    expect(probed).toEqual(["codegraph", "flaky", "flaky", "codegraph"]);

    // TTL expiry also triggers refresh.
    clock += READONLY_MCP_CATALOG_TTL_MS + 1;
    await svc.probeForLaunch({ vendor: "agy", homeDir: dir, env: {}, servers: ["codegraph"], policy });
    expect(probed).toEqual(["codegraph", "flaky", "flaky", "codegraph", "codegraph"]);

    await svc.close();
  });

  it("S6: enforces READONLY_MCP_MAX_TOOLS_PER_SERVER truncation and READONLY_MCP_CATALOG_MAX_ENTRIES LRU eviction", async () => {
    const dir = makeTempDir("mcp-ann-bounds-");
    const configPath = join(dir, "mcp_config.json");
    writeFileSync(configPath, "{}\n", "utf8");

    const hugeTools: McpListedTool[] = Array.from({ length: READONLY_MCP_MAX_TOOLS_PER_SERVER + 88 }, (_, i) => ({
      name: `tool_${String(i).padStart(4, "0")}`,
      annotations: { readOnlyHint: true },
    }));
    const listTools = vi.fn<ListMcpServerTools>(async (serverName) => {
      if (serverName === "huge") return hugeTools;
      return [{ name: "ping", annotations: { readOnlyHint: true } }];
    });

    const allServers: Record<string, CanonicalMcpServer> = {
      huge: { transport: "stdio", command: "huge-mcp", args: [], env: {} },
    };
    for (let i = 0; i < READONLY_MCP_CATALOG_MAX_ENTRIES + 16; i++) {
      allServers[`srv_${i}`] = { transport: "stdio", command: `srv-${i}`, args: [], env: {} };
    }

    const svc = createReadonlyMcpCatalogService({
      now: () => 1_000,
      listTools,
      adapters: { agy: fakeAdapter(configPath, () => allServers) },
    });
    const policy = buildReadonlyPolicy({ homeDir: dir, stateDir: join(dir, "state"), env: {} });

    const hugeRes = await svc.probeForLaunch({ vendor: "agy", homeDir: dir, env: {}, servers: ["huge"], policy });
    expect(hugeRes.huge?.probed).toBe(true);
    expect(hugeRes.huge?.truncated).toBe(true);
    expect(Object.keys(hugeRes.huge?.tools ?? {})).toHaveLength(READONLY_MCP_MAX_TOOLS_PER_SERVER);

    // Cycle more than READONLY_MCP_CATALOG_MAX_ENTRIES servers so oldest entry ("huge") is evicted from LRU.
    const churnNames = Object.keys(allServers).filter((n) => n !== "huge");
    await svc.probeForLaunch({ vendor: "agy", homeDir: dir, env: {}, servers: churnNames, policy });
    const callsBeforeReprobe = listTools.mock.calls.length;
    await svc.probeForLaunch({ vendor: "agy", homeDir: dir, env: {}, servers: ["huge"], policy });
    expect(listTools.mock.calls.length).toBe(callsBeforeReprobe + 1);

    await svc.close();
  });

  it("S2/S4: close() aborts in-flight probes cleanly without hanging", async () => {
    const dir = makeTempDir("mcp-ann-close-");
    const configPath = join(dir, "mcp_config.json");
    writeFileSync(configPath, "{}\n", "utf8");

    let aborted = false;
    let probeStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      probeStarted = resolve;
    });
    const listTools: ListMcpServerTools = async (_name, _server, opts) =>
      new Promise<readonly McpListedTool[]>((_resolve, reject) => {
        probeStarted();
        opts.signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });

    const svc = createReadonlyMcpCatalogService({
      listTools,
      adapters: {
        agy: fakeAdapter(configPath, () => ({
          slow: { transport: "stdio", command: "slow-mcp", args: [], env: {} },
        })),
      },
    });
    const policy = buildReadonlyPolicy({ homeDir: dir, stateDir: join(dir, "state"), env: {} });

    const inflight = svc.probeForLaunch({ vendor: "agy", homeDir: dir, env: {}, servers: ["slow"], policy });
    await started;
    await svc.close();
    const result = await inflight;
    expect(aborted).toBe(true);
    expect(result.slow).toEqual({ probed: false, tools: {} });
  });
});
