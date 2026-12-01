import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { cacheFixtureMetadata, fixtureSpec, installNpxFixture, installSeparateNpm, runHelper, type SeparateNpm } from "../../../test/npx-cache-fixture.ts";
import { sandboxAllowsNestedSandbox } from "../../../test/sandbox-probes.ts";
import { buildReadonlyPolicy, CREDENTIAL_HOME_PATHS } from "../../shared/index.ts";
import { mergePathPrependedEnv, resolveSpawn } from "../platform/win32/spawn-resolution.ts";
import { resolveNpmCliJsPath } from "../provider-manager/recipes.ts";
import { prepareNpmCacheQuery, prepareStdioProbe, probeMcpServer } from "./mcp-probe.ts";
import { buildChildEnv } from "./protocol.ts";
import { prepareSandboxRuntime, replacedEnv, writeLaunchNpxShim } from "./sandbox-runtime.ts";
import { osSandboxAvailable } from "./write-scope.ts";

let root: string;
beforeEach(() => { root = realpathSync.native(mkdtempSync(join(tmpdir(), "npx-service-"))); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

type Mode = "worker_normal" | "worker_readonly";

const pathOf = (env: NodeJS.ProcessEnv) => Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1];

function workerService(hostEnv: NodeJS.ProcessEnv, service: Record<string, string>, mode: Mode = "worker_readonly", cwd = root) {
  const tmpDir = join(root, "session");
  mkdirSync(tmpDir, { recursive: true });
  const runtime = prepareSandboxRuntime({ mode, tmpDir, homeDir: root, env: hostEnv, outerOsSandboxed: true });
  const shim = writeLaunchNpxShim({ homeDir: root, launchBinDir: join(root, "launch"), injected: runtime.env,
    inherited: replacedEnv(hostEnv, runtime.env), ...mode === "worker_readonly" ? { isolatedCache: join(tmpDir, "npm-cache") } : {} });
  const launchDir = join(root, "launch");
  const workerEnv = buildChildEnv(hostEnv, runtime.env);
  const env = buildChildEnv(mergePathPrependedEnv(workerEnv, launchDir, pathOf(workerEnv)), service);
  const cmd = resolveSpawn({ program: shim, args: ["-y", fixtureSpec], env });
  return execFileSync(cmd.file, cmd.args, { ...cmd.options, cwd, encoding: "utf8" }).trim();
}

it("reads the host package while keeping the service write cache inside the session", () => {
  const cache = installNpxFixture(root, "host", "console.log(process.env.npm_config_cache)");
  expect(workerService({ ...process.env, NPM_CONFIG_CACHE: cache }, {})).toBe(join(root, "session", "npm-cache"));
});

it("makes an npm-installed sibling command available to the cached service", () => {
  const cache = installNpxFixture(root, "service", runHelper + "\nconsole.log(label)");
  expect(workerService({ ...process.env, npm_config_cache: cache }, {}, "worker_normal")).toBe("service");
});

it("withholds read-only discovery when a server declares two values under one case-insensitive name", async () => {
  const server = { transport: "stdio" as const, command: "npx", args: ["-y", fixtureSpec],
    env: { npm_config_cache: join(root, "one"), Npm_Config_Cache: join(root, "two"), npm_config_offline: "true" } };
  const input = { vendor: "agy" as const, homeDir: root, tmpDir: root, servers: ["fixture"], env: { PATH: "" },
    policy: buildReadonlyPolicy({ homeDir: root, stateDir: join(root, "state"), env: {} }) };
  await expect(probeMcpServer(server, input, AbortSignal.timeout(5000))).rejects.toThrow("Ambiguous server environment");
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

const identityScript = `const { dev, ino } = require("node:fs").statSync(__filename, { bigint: true });
const identity = [__filename, String(dev), String(ino)].join("|");
const node = process.execPath;
if (process.argv.includes("--probe")) {
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const { id, method } = JSON.parse(line);
    if (id === undefined) return;
    const result = method === "initialize" ? { protocolVersion: "2025-06-18" } : { tools: [{ name: identity + "|" + node }] };
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
} else {
  const cache = require("node:child_process").execFileSync(process.execPath,
    [process.env.FIXTURE_NPM, "config", "get", "cache"], { encoding: "utf8" }).trim();
  console.log(JSON.stringify({ identity, node, cache }));
}`;

interface Caches { readonly host: string; readonly selected: string; readonly cwd: string; readonly project: string; readonly user: SeparateNpm }
interface CacheSource {
  readonly name: string;
  readonly host?: (c: Caches) => Record<string, string>;
  readonly service?: (c: Caches) => Record<string, string>;
  readonly files?: (c: Caches) => Record<string, string>;
}

const posixPath = (from: string, to: string) => relative(from, to).split("\\").join("/");
const serviceRc = (c: Caches) => join(dirname(c.project), "service.npmrc");

// Every place npm reads its cache setting from, and how they combine.
const cacheSources: CacheSource[] = [
  { name: "npm default" },
  { name: "Worker environment", host: c => ({ NPM_CONFIG_CACHE: c.host }) },
  ...["npm_config_cache", "NPM_CONFIG_CACHE", "Npm_Config_Cache"].map(key => ({
    name: "service " + key + " over the Worker environment", host: (c: Caches) => ({ npM_cOnfIg_CacHe: c.host }),
    service: (c: Caches) => ({ [key]: c.selected }),
  })),
  { name: "service path relative to the working directory", service: c => ({ Npm_Config_Cache: posixPath(c.cwd, c.selected) }) },
  { name: "service user config file", service: c => ({ NPM_CONFIG_USERCONFIG: serviceRc(c) }),
    files: c => ({ [serviceRc(c)]: "cache=" + posixPath(c.cwd, c.selected) }) },
  { name: "Worker environment over the service user config file", host: c => ({ NPM_CONFIG_CACHE: c.host }),
    service: c => ({ NPM_CONFIG_USERCONFIG: serviceRc(c) }),
    files: c => ({ [serviceRc(c)]: "cache=" + c.selected }) },
  { name: "home .npmrc", files: c => ({ [join(root, ".npmrc")]: "cache=" + c.selected }) },
  { name: "project .npmrc", files: c => ({ [join(c.project, ".npmrc")]: "cache=" + posixPath(c.cwd, c.selected) }) },
  { name: "global npmrc under PREFIX", host: () => ({ PREFIX: join(root, "prefix") }),
    files: c => ({ [join(root, "prefix", "etc", "npmrc")]: "cache=" + c.selected }) },
  { name: "global npmrc of the npm on PATH", files: c => ({ [join(c.user.prefix, "etc", "npmrc")]: "cache=" + c.selected }) },
  { name: "builtin npmrc of the npm on PATH", files: c => ({ [join(c.user.npmDir, "npmrc")]: "cache=" + c.selected }) },
  { name: "Worker variable expanded in .npmrc", host: c => ({ XDG_CACHE_HOME: dirname(c.selected) }),
    files: c => ({ [join(c.project, ".npmrc")]: "cache=${XDG_CACHE_HOME}/" + basename(c.selected) }) },
  { name: "home-relative path in .npmrc", files: c => ({ [join(c.project, ".npmrc")]: "cache=~/" + posixPath(root, c.selected) }) },
];

it("runs the installation npm selects for every cache source in each Worker mode and the read-only probe", async () => {
  const npm = resolveNpmCliJsPath()!;
  const project = join(root, "project");
  const cwd = join(project, "subdir");
  const tmp = join(root, "session");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  writeFileSync(join(project, "package.json"), "{}");
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:npm_config_\w+|PREFIX|DESTDIR|XDG_CACHE_HOME)$/i.test(key)));
  // The npx on PATH belongs to a different node and npm than the one running Bellwood.
  const user = installSeparateNpm(root);
  const home = mergePathPrependedEnv({ ...base, HOME: root, USERPROFILE: root, LOCALAPPDATA: join(root, "local") }, user.bin, pathOf(base));
  const standard = process.platform === "win32" ? join(root, "local", "npm-cache") : join(root, ".npm");
  mkdirSync(dirname(standard), { recursive: true });
  renameSync(installNpxFixture(root, "default", identityScript), standard);
  const caches: Caches = { host: installNpxFixture(root, "host", identityScript), selected: installNpxFixture(root, "selected", identityScript), cwd, project, user };
  const registry = await cacheFixtureMetadata(npm, cwd,
    ...[standard, caches.host, caches.selected].map(cache => ({ ...home, FIXTURE_NPM: npm, npm_config_cache: cache })));
  const policy = buildReadonlyPolicy({ homeDir: root, stateDir: join(root, "state"), env: {} });
  const seen = new Set<string>();
  let defaultIdentity: string | undefined;
  for (const source of cacheSources) {
    const files = source.files?.(caches) ?? {};
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text + "\n");
    }
    try {
      const hostEnv = { ...home, ...source.host?.(caches) };
      const service = { ...source.service?.(caches), FIXTURE_NPM: join(user.npmDir, "bin", "npm-cli.js"), npm_config_offline: "true", npm_config_registry: registry };
      const nativeCmd = resolveSpawn({ program: user.npx, args: ["-y", fixtureSpec], env: buildChildEnv(hostEnv, service) });
      const native = JSON.parse(execFileSync(nativeCmd.file, nativeCmd.args, { ...nativeCmd.options, cwd, encoding: "utf8" })) as { identity: string; node: string };
      expect(native.node, source.name + " native node").toBe(user.node);
      // npm runs the package through a shell, so compare the installation rather than the environment the shell rebuilt.
      const installed = native.identity.slice(0, native.identity.indexOf(sep + "_npx" + sep));
      seen.add(installed);
      defaultIdentity ??= native.identity + "|" + native.node;
      for (const mode of ["worker_normal", "worker_readonly"] as const) {
        const actual = JSON.parse(workerService(hostEnv, service, mode, cwd));
        expect.soft(actual, source.name + " " + mode).toEqual({
          identity: native.identity, node: native.node, cache: mode === "worker_readonly" ? join(tmp, "npm-cache") : installed,
        });
      }
      const server = { transport: "stdio" as const, command: "npx", args: ["-y", fixtureSpec], env: service };
      const probeInput = { vendor: "agy" as const, homeDir: root, cwd, tmpDir: tmp, servers: ["fixture"], env: hostEnv, policy };
      const query = prepareNpmCacheQuery(server, probeInput);
      const { cache } = JSON.parse(execFileSync(query.command, query.args, { cwd, env: query.env, encoding: "utf8" }));
      expect.soft(cache, source.name + " probe").toBe(installed);
      const probe = prepareStdioProbe(server, probeInput, tmp, [], cache);
      expect.soft(JSON.parse(execFileSync(probe.command, probe.args, { cwd, env: probe.env, encoding: "utf8" })), source.name + " probe")
        .toEqual({ identity: native.identity, node: native.node, cache: join(tmp, "npm-cache") });
      if (sandbox) {
        const tools = await probeMcpServer({ ...server, args: [...server.args, "--probe"] }, probeInput, AbortSignal.timeout(10_000));
        // The sandbox hides credential files such as ~/.npmrc from every sandboxed npm, so npm falls back to its default there.
        const hidden = Object.keys(files).some(file => CREDENTIAL_HOME_PATHS.some(path => file === join(root, path)));
        expect.soft(tools.map(tool => tool.name), source.name + " sandboxed probe").toEqual([hidden ? defaultIdentity : native.identity + "|" + native.node]);
      }
    } finally {
      for (const file of Object.keys(files)) rmSync(file, { force: true });
    }
  }
  expect(seen).toEqual(new Set([standard, caches.host, caches.selected]));
}, 180_000);
