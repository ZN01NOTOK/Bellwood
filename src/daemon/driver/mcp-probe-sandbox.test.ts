import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { buildReadonlyPolicy } from "../../shared/index.ts";
import { probeMcpServer } from "./mcp-probe.ts";
import { scanSecretGlobs, wrapInReadonlyOsSandbox } from "./write-scope.ts";

vi.mock("./write-scope.ts", () => ({
  readonlySandboxNeedsSecretScan: (os: NodeJS.Platform = process.platform) => os !== "darwin",
  scanSecretGlobs: vi.fn(),
  wrapInReadonlyOsSandbox: vi.fn(),
}));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.resetAllMocks();
});

it.each(["linux", "win32"])("protects scanned secrets before launching a %s probe", async (os) => {
  const homeDir = tmpdir();
  const cwd = join(homeDir, "workspace");
  const policy = buildReadonlyPolicy({ homeDir, stateDir: homeDir });
  const env = { PATH: "probe-path" };
  const secret = join(cwd, ".env");
  const spec = { transport: "stdio", command: "test", args: [], env: {} } as const;
  const input = { vendor: "agy", cwd, homeDir, env, servers: ["test"], policy } as const;
  Object.defineProperty(process, "platform", { ...platform, value: os });
  vi.mocked(wrapInReadonlyOsSandbox).mockReturnValue({ command: "test", args: [], osSandboxed: false });
  vi.mocked(scanSecretGlobs).mockRejectedValueOnce(new Error("scan limit")).mockResolvedValue([secret]);
  await expect(probeMcpServer(spec, input, new AbortController().signal)).rejects.toThrow("scan limit");
  expect(wrapInReadonlyOsSandbox).not.toHaveBeenCalled();
  await expect(probeMcpServer(spec, input, new AbortController().signal)).rejects.toThrow("sandbox unavailable");
  expect(scanSecretGlobs).toHaveBeenCalledWith([cwd], policy.secretGlobs);
  expect(wrapInReadonlyOsSandbox).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    secretPaths: expect.arrayContaining([...policy.secretPaths, secret]),
  }), os, { env });
});

it("skips scanSecretGlobs on darwin because Seatbelt enforces secretGlobs natively", async () => {
  const homeDir = tmpdir();
  const cwd = join(homeDir, "workspace");
  const policy = buildReadonlyPolicy({ homeDir, stateDir: homeDir });
  const env = { PATH: "probe-path" };
  const spec = { transport: "stdio", command: "test", args: [], env: {} } as const;
  const input = { vendor: "agy", cwd, homeDir, env, servers: ["test"], policy } as const;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  vi.mocked(wrapInReadonlyOsSandbox).mockReturnValue({ command: "test", args: [], osSandboxed: false });
  await expect(probeMcpServer(spec, input, new AbortController().signal)).rejects.toThrow("sandbox unavailable");
  expect(scanSecretGlobs).not.toHaveBeenCalled();
});

it("keeps a regular Worker's data directory and memory read isolation for the probe", async () => {
  const homeDir = tmpdir();
  const dataDir = join(homeDir, ".agent-hub");
  const readScope = { dataDir, readable: [join(dataDir, "tools")], connectable: [join(dataDir, "run", "hub.sock")] };
  const policy = buildReadonlyPolicy({ homeDir, stateDir: join(dataDir, "state"), workerReadBoundary: { readScope, isolatedReadDir: { root: "/tmp/scmem", allow: "/tmp/scmem/1" } } });
  const spec = { transport: "stdio", command: "test", args: [], env: {} } as const;
  const input = { vendor: "agy", cwd: homeDir, homeDir, env: {}, servers: ["test"], policy } as const;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  vi.mocked(wrapInReadonlyOsSandbox).mockReturnValue({ command: "test", args: [], osSandboxed: false });
  await expect(probeMcpServer(spec, input, new AbortController().signal)).rejects.toThrow("sandbox unavailable");
  expect(wrapInReadonlyOsSandbox).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    dataDirScope: { ...readScope, connectable: [] },
    isolatedReadDir: { root: "/tmp/scmem" },
    secretPaths: expect.arrayContaining(policy.secretPaths),
    secretGlobs: policy.secretGlobs,
  }), "darwin", { env: {} });
});
