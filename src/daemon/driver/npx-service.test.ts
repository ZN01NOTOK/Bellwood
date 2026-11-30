import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { fixtureSpec, installNpxFixture, runHelper } from "../../../test/npx-cache-fixture.ts";
import { sandboxAllowsNestedSandbox } from "../../../test/sandbox-probes.ts";
import { buildReadonlyPolicy } from "../../shared/index.ts";
import { resolveSpawn } from "../platform/win32/spawn-resolution.ts";
import { probeMcpServer } from "./mcp-probe.ts";
import { writeLaunchNpxShim } from "./sandbox-runtime.ts";
import { osSandboxAvailable } from "./write-scope.ts";

let root: string;
beforeEach(() => { root = realpathSync.native(mkdtempSync(join(tmpdir(), "npx-service-"))); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

function workerService(host: string, env: NodeJS.ProcessEnv) {
  const isolatedCache = join(root, "session", "npm-cache");
  const shim = writeLaunchNpxShim({ homeDir: root, lookupCache: host, isolatedCache, launchBinDir: join(root, "launch") });
  const cmd = resolveSpawn({ program: shim, args: ["-y", fixtureSpec], env });
  return execFileSync(cmd.file, cmd.args, { ...cmd.options, cwd: root, encoding: "utf8" }).trim();
}

it.each(["npm_config_cache", "NPM_CONFIG_CACHE"])("uses the server's %s before the host lookup cache", key => {
  const host = installNpxFixture(root, "host", 'console.log("host")');
  const server = installNpxFixture(root, "server", 'console.log("server")');
  const isolated = join(root, "session", "npm-cache");
  const env = process.platform === "win32" ? { ...process.env, [key]: server }
    : { ...process.env, npm_config_cache: isolated, NPM_CONFIG_CACHE: isolated, [key]: server };
  expect(workerService(host, env)).toBe("server");
});

it("reads the host package while keeping the service write cache inside the session", () => {
  const cache = installNpxFixture(root, "host", 'console.log(process.env.npm_config_cache)');
  const isolated = join(root, "session", "npm-cache");
  expect(workerService(cache, { ...process.env, npm_config_cache: isolated, NPM_CONFIG_CACHE: isolated })).toBe(isolated);
});

it("makes an npm-installed sibling command available to the cached service", () => {
  const cache = installNpxFixture(root, "service", runHelper + "\nconsole.log(label)");
  expect(workerService(cache, { ...process.env, npm_config_cache: cache })).toBe("service");
});

const sandbox = process.platform === "darwin" ? sandboxAllowsNestedSandbox() : process.platform === "linux" && osSandboxAvailable();
it.runIf(sandbox)("probes the service-specific package with its installed helper on PATH", async () => {
  const script = runHelper + `
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === "initialize" ? { protocolVersion: "2025-06-18" } : { tools: [{ name: label }] };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
});`;
  const host = installNpxFixture(root, "host", script);
  const server = installNpxFixture(root, "server", script);
  const cwd = join(root, "workspace");
  mkdirSync(cwd);
  const tools = await probeMcpServer({ transport: "stdio", command: "npx", args: ["-y", fixtureSpec], env: { NPM_CONFIG_CACHE: server } }, {
    vendor: "agy", homeDir: root, cwd, tmpDir: root, servers: ["fixture"], env: { PATH: process.env.PATH, npm_config_cache: host },
    policy: buildReadonlyPolicy({ homeDir: root, stateDir: join(root, "state"), env: {} }),
  }, AbortSignal.timeout(10_000));
  expect(tools.map(tool => tool.name)).toEqual(["server"]);
});
