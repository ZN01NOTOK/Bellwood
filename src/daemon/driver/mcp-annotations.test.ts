import { expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { buildReadonlyPolicy } from "../../shared/index.ts";
import { createReadonlyMcpCatalogService } from "./mcp-annotations.ts";

it("reuses a catalog when only the session read scope changes", async () => {
  const configPath = fileURLToPath(import.meta.url);
  const listTools = vi.fn(async () => [{ name: "lookup", annotations: null }]);
  const svc = createReadonlyMcpCatalogService({ listTools, adapters: { agy: {
    supportsSseMcp: false,
    scanMcp: () => ({ configPath, servers: { docs: { transport: "stdio", command: "docs", args: [], env: {} } }, nonSyncable: [] }),
    planMcpPatch: () => ({ configPath, nextContent: null }),
    skillTarget: () => ({ mode: "native" }),
  } } });
  try {
    for (const session of ["first", "second"]) {
      const homeDir = tmpdir();
      const policy = buildReadonlyPolicy({ homeDir, stateDir: homeDir, workerReadBoundary: { readScope: { dataDir: homeDir, readable: [session], connectable: [] } } });
      const catalog = await svc.probeForLaunch({ vendor: "agy", servers: ["docs"], homeDir, env: {}, policy });
      expect(catalog.docs?.probed).toBe(true);
    }
    expect(listTools).toHaveBeenCalledTimes(1);
  } finally {
    await svc.close();
  }
});

it("discovers npx tools again when npm can select a different installed server", async () => {
  const configPath = fileURLToPath(import.meta.url);
  let installed = "first";
  const svc = createReadonlyMcpCatalogService({ listTools: async () => [{ name: installed, annotations: null }], adapters: { agy: {
    supportsSseMcp: false,
    scanMcp: () => ({ configPath, servers: { docs: { transport: "stdio", command: "npx", args: ["-y", "docs"], env: {} } }, nonSyncable: [] }),
    planMcpPatch: () => ({ configPath, nextContent: null }),
    skillTarget: () => ({ mode: "native" }),
  } } });
  const homeDir = tmpdir();
  const input = { vendor: "agy" as const, servers: ["docs"], homeDir, env: {}, policy: buildReadonlyPolicy({ homeDir, stateDir: homeDir }) };
  try {
    expect((await svc.probeForLaunch(input)).docs?.tools).toEqual({ first: null });
    installed = "second";
    expect((await svc.probeForLaunch(input)).docs?.tools).toEqual({ second: null });
  } finally {
    await svc.close();
  }
});
