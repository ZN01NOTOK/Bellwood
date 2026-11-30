import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { cacheFixtureMetadata, fixtureSpec, installNpxFixture, runHelper } from "../../../test/npx-cache-fixture.ts";
import { sandboxAllowsNestedSandbox } from "../../../test/sandbox-probes.ts";
import { buildReadonlyPolicy } from "../../shared/index.ts";
import { resolveSpawn } from "../platform/win32/spawn-resolution.ts";
import { resolveNpmCliJsPath } from "../provider-manager/recipes.ts";
import { probeMcpServer } from "./mcp-probe.ts";
import { buildChildEnv } from "./protocol.ts";
import { prepareSandboxRuntime, resolveCachedNpxCommand, writeLaunchNpxShim } from "./sandbox-runtime.ts";
import { osSandboxAvailable } from "./write-scope.ts";

let root: string;
beforeEach(() => { root = realpathSync.native(mkdtempSync(join(tmpdir(), "npx-service-"))); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

function workerService(host: string, env: NodeJS.ProcessEnv, readonly = true) {
  const isolatedCache = readonly ? join(root, "session", "npm-cache") : undefined;
  const shim = writeLaunchNpxShim({ homeDir: root, lookupCache: host, isolatedCache, launchBinDir: join(root, "launch") });
  const cmd = resolveSpawn({ program: shim, args: ["-y", fixtureSpec], env });
  return execFileSync(cmd.file, cmd.args, { ...cmd.options, cwd: root, encoding: "utf8" }).trim();
}

const cacheKeys = ["npm_config_cache", "NPM_CONFIG_CACHE", "Npm_Config_Cache"];

it.each(["worker_normal", "worker_readonly"] as const)("matches npm's cache and installed file for %s", async mode => {
  const npm = resolveNpmCliJsPath()!;
  const tmp = join(root, "session");
  mkdirSync(tmp);
  const script = `const { execFileSync } = require("node:child_process");
const cache = execFileSync(process.execPath, [process.env.FIXTURE_NPM, "config", "get", "cache"], { encoding: "utf8" }).trim();
console.log(JSON.stringify({ file: __filename, cache }));`;
  const host = installNpxFixture(root, "host", script);
  const server = installNpxFixture(root, "server", script);
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_config_/i.test(k)));
  const registry = await cacheFixtureMetadata(npm, root, { ...base, npm_config_cache: server, FIXTURE_NPM: npm });
  const hostEnv = { ...base, npM_cOnfIg_CacHe: host, npm_config_offline: "true", npm_config_registry: registry, FIXTURE_NPM: npm };
  const runtime = prepareSandboxRuntime({ mode, tmpDir: tmp, homeDir: root, env: hostEnv, outerOsSandboxed: true });
  const workerEnv = buildChildEnv(hostEnv, runtime.env);
  const readonly = mode === "worker_readonly";
  for (const key of cacheKeys) {
    const serviceEnv = { [key]: server };
    const env = { ...workerEnv, ...serviceEnv };
    const nativeEnv = buildChildEnv(hostEnv, serviceEnv);
    const cache = execFileSync(process.execPath, [npm, "config", "get", "cache"], {
      cwd: root, env: nativeEnv, encoding: "utf8",
    }).trim();
    expect(cache).toBe(server);
    const installed = JSON.parse(execFileSync(process.execPath, [npm, "exec", "--offline", "--", fixtureSpec], {
      cwd: root, env: nativeEnv, encoding: "utf8",
    }));
    const probe = resolveCachedNpxCommand({ command: "npx", args: ["-y", fixtureSpec], cwd: root, homeDir: root,
      env: serviceEnv, lookupCache: host, isolatedCache: readonly ? join(tmp, "npm-cache") : undefined });
    expect(probe, key).toMatchObject({ kind: "resolved", executable: installed.file });
    expect(JSON.parse(workerService(host, env, readonly)), key).toEqual({
      file: installed.file, cache: readonly ? join(tmp, "npm-cache") : cache,
    });
  }
}, 45_000);

it("reads the host package while keeping the service write cache inside the session", () => {
  const cache = installNpxFixture(root, "host", 'console.log(process.env.npm_config_cache)');
  const isolated = join(root, "session", "npm-cache");
  const env = { ...process.env, npm_config_cache: isolated, NPM_CONFIG_CACHE: isolated };
  expect(resolveCachedNpxCommand({ command: "npx", args: ["-y", fixtureSpec], cwd: root, homeDir: root,
    env, lookupCache: cache, isolatedCache: isolated })).toMatchObject({ kind: "resolved" });
  expect(workerService(cache, env)).toBe(isolated);
});

it("makes an npm-installed sibling command available to the cached service", () => {
  const cache = installNpxFixture(root, "service", runHelper + "\nconsole.log(label)");
  expect(workerService(cache, { ...process.env, npm_config_cache: cache })).toBe("service");
});

it("withholds read-only discovery when a server declares two different cache directories", async () => {
  const server = { transport: "stdio" as const, command: "npx", args: ["-y", fixtureSpec],
    env: { npm_config_cache: join(root, "one"), Npm_Config_Cache: join(root, "two"), npm_config_offline: "true" } };
  const input = { vendor: "agy" as const, homeDir: root, tmpDir: root, servers: ["fixture"], env: { PATH: "" },
    policy: buildReadonlyPolicy({ homeDir: root, stateDir: join(root, "state"), env: {} }) };
  await expect(probeMcpServer(server, input, AbortSignal.timeout(5000))).rejects.toThrow("Conflicting npm cache settings");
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
  const tools = await probeMcpServer({ transport: "stdio", command: "npx", args: ["-y", fixtureSpec], env: { Npm_Config_Cache: server } }, {
    vendor: "agy", homeDir: root, cwd, tmpDir: root, servers: ["fixture"], env: { PATH: process.env.PATH, npm_config_cache: host },
    policy: buildReadonlyPolicy({ homeDir: root, stateDir: join(root, "state"), env: {} }),
  }, AbortSignal.timeout(10_000));
  expect(tools.map(tool => tool.name)).toEqual(["server"]);
});
