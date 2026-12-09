import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENT_VENDORS,
  CD4A_CONFIG_MAX_BYTES,
  NPX_CACHE_SCAN_MAX_ENTRIES,
  buildReadonlyPolicy,
  commandMayWriteOutsideScope,
  compileReadonlyMcpHookPlan,
  dataDirReadScope,
  scopeAllowsWrite,
  workerWriteScope,
  type AgentSessionRow,
  type AgentVendor,
  type LaunchContext,
} from "../../shared/index.ts";
import { EMPTY_TOKEN_USAGE } from "../../shared/domain.ts";
import { sandboxAllowsNestedSandbox } from "../../../test/sandbox-probes.ts";
import { createLaunchPreparer } from "../launch.ts";
import { buildWin32MxcFilesystemPolicy } from "../platform/index.ts";
import { createSessionTmpStore } from "../session-tmp.ts";
import { card, workerContext } from "../test-helpers.ts";
import { AGY_RUNTIME_DIRS } from "../../vendors/agy/readonly.ts";
import { probeMcpServer } from "./mcp-probe.ts";
import {
  buildMcpProbeEnv,
  prepareSandboxRuntime,
  resolveCachedNpxCommand,
  resolveReadonlyCacheDirs,
  writeLaunchNpxShim,
} from "./sandbox-runtime.ts";
import {
  bwrapArgs,
  osSandboxAvailable,
  readonlyBwrapArgs,
  readonlySeatbeltProfile,
  seatbeltProfile,
  wrapInOsSandbox,
  wrapInReadonlyOsSandbox,
} from "./write-scope.ts";

const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    try {
      chmodSync(dir, 0o755);
    } catch {
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

function npxHash(packages: readonly string[]): string {
  return createHash("sha512").update(packages.join("\n")).digest("hex").slice(0, 16);
}

function seedNpxPackage(input: {
  npmCacheDir: string;
  spec: string;
  pkgName: string;
  bin: string | Record<string, string>;
  scriptBody: string;
}): { hashDir: string; binFile: string } {
  const hashDir = join(input.npmCacheDir, "_npx", npxHash([input.spec]));
  const pkgDir = join(hashDir, "node_modules", ...input.pkgName.split("/"));
  const binDir = join(hashDir, "node_modules", ".bin");
  mkdirSync(pkgDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    join(hashDir, "package.json"),
    JSON.stringify({ dependencies: { [input.pkgName]: "1.0.0" }, _npx: { packages: [input.spec] } }),
  );
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({ name: input.pkgName, version: "1.0.0", bin: input.bin }),
  );
  const unscoped = input.pkgName.split("/").pop()!;
  const relEntry = typeof input.bin === "string" ? input.bin : (input.bin[unscoped] ?? Object.values(input.bin)[0]!);
  const entryFile = join(pkgDir, relEntry);
  mkdirSync(join(entryFile, ".."), { recursive: true });
  writeFileSync(entryFile, input.scriptBody, { mode: 0o755 });
  const binName = typeof input.bin === "string" ? unscoped : (Object.hasOwn(input.bin, unscoped) ? unscoped : Object.keys(input.bin)[0]!);
  const binFile = join(binDir, binName);
  symlinkSync(entryFile, binFile);
  return { hashDir, binFile };
}

function makeWorkerSession(id: number, vendor: AgentVendor, cwd: string): AgentSessionRow {
  return {
    id,
    role: "worker",
    conversationId: 100 + id,
    pmId: null,
    workerId: id,
    vendor,
    vendorSessionId: "",
    cwd,
    addDirs: [],
    generation: 1,
    model: null,
    effort: null,
    pid: null,
    status: "idle",
    hasCompletedTurn: false,
    lastEventAt: null,
    rateLimit: null,
    usage: { ...EMPTY_TOKEN_USAGE },
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeWorkerContext(sessionId: number, cwd: string, readonly: boolean): LaunchContext {
  const base = workerContext({
    id: sessionId,
    workerConversationId: 100 + sessionId,
    title: "test worker",
    task: "verify sandbox",
    readonly,
    branch: `hub/${sessionId}-test`,
    worktreePath: cwd,
  });
  return {
    ...base,
    sessionId,
    conversationId: 100 + sessionId,
    project: card(1, "demo", cwd),
    workerCapabilities: { mode: "custom", allow: ["mcp:chrome-devtools"] },
    outerSandboxApproval: null,
  };
}

const canRunDarwinSandbox = process.platform === "darwin" && sandboxAllowsNestedSandbox();
const canRunLinuxBwrap = process.platform === "linux" && osSandboxAvailable("linux");

describe("npx MCP sandbox startup acceptance (pre-implementation failing baseline)", () => {
  it("S1: resolves cached _npx MCP packages in O(1) and falls back safely on shadows, flags, symlinks, and protected paths", () => {
    const root = makeTempDir("npx-s1-");
    const home = join(root, "home");
    const npmCache = join(home, ".npm");
    const cwd = join(root, "worktree");
    const protectedDir = join(root, ".agent-hub");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(protectedDir, { recursive: true });

    const cdm = seedNpxPackage({
      npmCacheDir: npmCache,
      spec: "chrome-devtools-mcp@latest",
      pkgName: "chrome-devtools-mcp",
      bin: { "chrome-devtools-mcp": "./bin/cdm.js", "chrome-devtools": "./bin/cli.js" },
      scriptBody: "#!/usr/bin/env node\nconsole.log('cdm');\n",
    });
    const shadcn = seedNpxPackage({
      npmCacheDir: npmCache,
      spec: "shadcn@latest",
      pkgName: "shadcn",
      bin: "./dist/index.js",
      scriptBody: "#!/usr/bin/env node\nconsole.log('shadcn');\n",
    });
    const rea = seedNpxPackage({
      npmCacheDir: npmCache,
      spec: "rea-agents@6.7.0",
      pkgName: "rea-agents",
      bin: { rea: "scripts/rea.mjs", "rea-agents": "scripts/rea.mjs" },
      scriptBody: "#!/usr/bin/env node\nconsole.log('rea');\n",
    });

    expect(
      resolveCachedNpxCommand({
        command: "npx",
        args: ["-y", "chrome-devtools-mcp@latest", "--headless"],
        cwd,
        homeDir: home,
        cache: npmCache,
        protectedRoots: [protectedDir],
      }),
    ).toEqual({
      kind: "resolved",
      executable: realpathSync.native(cdm.binFile),
      args: ["--headless"],
      packageSpec: "chrome-devtools-mcp@latest",
      cacheDir: cdm.hashDir,
    });

    expect(
      resolveCachedNpxCommand({
        command: "npx",
        args: ["--yes", "shadcn@latest", "mcp"],
        cwd,
        homeDir: home,
        cache: npmCache,
        protectedRoots: [protectedDir],
      }),
    ).toMatchObject({
      kind: "resolved",
      executable: realpathSync.native(shadcn.binFile),
      args: ["mcp"],
      packageSpec: "shadcn@latest",
    });

    expect(
      resolveCachedNpxCommand({
        command: "npx",
        args: ["-y", "rea-agents@6.7.0", "mcp"],
        cwd,
        homeDir: home,
        cache: npmCache,
        protectedRoots: [protectedDir],
      }),
    ).toMatchObject({
      kind: "resolved",
      executable: realpathSync.native(rea.binFile),
      args: ["mcp"],
      packageSpec: "rea-agents@6.7.0",
    });

    expect(
      resolveCachedNpxCommand({
        command: "node",
        args: ["-v"],
        cwd,
        homeDir: home,
        cache: npmCache,
      }),
    ).toEqual({ kind: "fallback", reason: "not_npx" });

    expect(
      resolveCachedNpxCommand({
        command: "npx",
        args: ["-y", "-p", "chrome-devtools-mcp@latest", "chrome-devtools-mcp"],
        cwd,
        homeDir: home,
        cache: npmCache,
      }),
    ).toEqual({ kind: "fallback", reason: "unsupported_args" });

    // Local node_modules/.bin shadows global _npx cache.
    const localBin = join(cwd, "node_modules", ".bin");
    mkdirSync(localBin, { recursive: true });
    writeFileSync(join(localBin, "shadcn"), "#!/bin/sh\necho local\n", { mode: 0o755 });
    expect(
      resolveCachedNpxCommand({
        command: "npx",
        args: ["-y", "shadcn@latest", "mcp"],
        cwd,
        homeDir: home,
        cache: npmCache,
      }),
    ).toEqual({ kind: "fallback", reason: "local_bin_present" });

    // Cache dir inside protectedRoots is rejected.
    expect(
      resolveCachedNpxCommand({
        command: "npx",
        args: ["-y", "chrome-devtools-mcp@latest"],
        cwd,
        homeDir: home,
        cache: join(protectedDir, "state", "npm"),
        protectedRoots: [protectedDir],
      }),
    ).toEqual({ kind: "fallback", reason: "unsafe_cache_path" });

    // Symlink escaping outside _npx/<hash>/node_modules/ is rejected.
    const outsideTarget = join(root, "outside.js");
    writeFileSync(outsideTarget, "#!/usr/bin/env node\n", { mode: 0o755 });
    const escapeHash = join(npmCache, "_npx", npxHash(["evil-mcp@1.0.0"]));
    mkdirSync(join(escapeHash, "node_modules", "evil-mcp"), { recursive: true });
    mkdirSync(join(escapeHash, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(escapeHash, "package.json"), JSON.stringify({ dependencies: { "evil-mcp": "1.0.0" }, _npx: { packages: ["evil-mcp@1.0.0"] } }));
    writeFileSync(join(escapeHash, "node_modules", "evil-mcp", "package.json"), JSON.stringify({ name: "evil-mcp", version: "1.0.0", bin: "./evil.js" }));
    symlinkSync(outsideTarget, join(escapeHash, "node_modules", ".bin", "evil-mcp"));
    expect(
      resolveCachedNpxCommand({
        command: "npx",
        args: ["-y", "evil-mcp@1.0.0"],
        cwd,
        homeDir: home,
        cache: npmCache,
      }),
    ).toEqual({ kind: "fallback", reason: "unsafe_target" });
  });

  it("S2: resolves platform-native read-only cache dirs on macOS, Linux, and Windows, rejects protected/secret paths, and moves agy mcp/ to AGY_RUNTIME_DIRS", () => {
    const root = makeTempDir("npx-s2-");
    const home = join(root, "clean-home");
    const dataDir = join(home, ".agent-hub");
    const sshDir = join(home, ".ssh");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(sshDir, { recursive: true });

    const darwinDirs = resolveReadonlyCacheDirs({
      homeDir: home,
      platform: "darwin",
      env: {
        npm_config_cache: join(dataDir, "state", "evil-npm"),
        XDG_CACHE_HOME: join(sshDir, "evil-cache"),
      },
      protectedRoots: [dataDir],
      secretPaths: [sshDir],
      ensureExists: true,
    });
    expect(darwinDirs).toEqual(expect.arrayContaining([join(home, ".cache"), join(home, "Library", "Caches"), join(home, ".npm")]));
    expect(darwinDirs.some((d) => d.includes(".agent-hub") || d.includes(".ssh"))).toBe(false);
    expect(existsSync(join(home, ".npm"))).toBe(true);
    expect(existsSync(join(home, ".cache"))).toBe(true);

    const linuxDirs = resolveReadonlyCacheDirs({
      homeDir: home,
      platform: "linux",
      env: { XDG_CACHE_HOME: join(root, "custom-xdg-cache") },
      protectedRoots: [dataDir],
      secretPaths: [sshDir],
      ensureExists: false,
    });
    expect(linuxDirs).toContain(join(home, ".npm"));
    expect(linuxDirs).toContain(join(root, "custom-xdg-cache"));
    expect(linuxDirs).not.toContain(join(home, "Library", "Caches"));

    const winDirs = resolveReadonlyCacheDirs({
      homeDir: "C:\\Users\\alice",
      platform: "win32",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
      protectedRoots: ["C:\\Users\\alice\\.agent-hub"],
      secretPaths: ["C:\\Users\\alice\\.ssh"],
      ensureExists: false,
    });
    expect(winDirs).toContain("C:\\Users\\alice\\AppData\\Local\\npm-cache");
    expect(winDirs).toContain("C:\\Users\\alice\\.cache");

    expect(AGY_RUNTIME_DIRS).toContain("mcp");
  });

  it("S3: prepares session sandbox runtime env and merges cd4a.config.json safely across platforms and corrupt configs", () => {
    const root = makeTempDir("npx-s3-");
    const home = join(root, "home");
    const tmp = join(root, "session-tmp");
    const xdgConfig = join(home, ".config");
    mkdirSync(join(xdgConfig, "cd4a"), { recursive: true });
    mkdirSync(tmp, { recursive: true });

    // Valid user config is preserved and merged with nested-sandbox Chrome args without setting isolated: true.
    writeFileSync(
      join(xdgConfig, "cd4a", "config.json"),
      JSON.stringify({ viewport: "1280x720", chromeArg: ["--lang=en-US"] }),
    );

    const mac = prepareSandboxRuntime({
      mode: "worker_normal",
      tmpDir: tmp,
      homeDir: home,
      platform: "darwin",
      env: { XDG_CONFIG_HOME: xdgConfig },
      outerOsSandboxed: true,
    });
    expect(mac.env.npm_config_logs_dir).toBe(join(tmp, "npm-logs"));
    expect(mac.env.npm_config_update_notifier).toBe("false");
    expect(mac.env.npm_config_fund).toBe("false");
    expect(mac.env.npm_config_audit).toBe("false");
    expect(mac.env.npm_config_prefer_offline).toBe("true");
    expect(mac.env.PLUGIN_DATA).toBe(join(tmp, "cd4a"));
    expect(mac.cd4aConfigFile).toBe(join(tmp, "cd4a", "cd4a.config.json"));
    const merged = JSON.parse(readFileSync(mac.cd4aConfigFile!, "utf8")) as Record<string, unknown>;
    expect(merged.viewport).toBe("1280x720");
    expect(merged.chromeArg).toEqual(["--lang=en-US", "--no-sandbox", "--disable-setuid-sandbox"]);
    expect(merged.isolated).toBeUndefined();

    // Corrupt user config and oversized user config never throw.
    const tmpCorrupt = join(root, "tmp-corrupt");
    mkdirSync(tmpCorrupt, { recursive: true });
    writeFileSync(join(xdgConfig, "cd4a", "config.json"), "{bad json");
    const linuxCorrupt = prepareSandboxRuntime({
      mode: "worker_readonly",
      tmpDir: tmpCorrupt,
      homeDir: home,
      platform: "linux",
      env: { XDG_CONFIG_HOME: xdgConfig },
      outerOsSandboxed: true,
    });
    expect(JSON.parse(readFileSync(linuxCorrupt.cd4aConfigFile!, "utf8"))).toEqual({
      chromeArg: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const tmpOversized = join(root, "tmp-oversized");
    mkdirSync(tmpOversized, { recursive: true });
    writeFileSync(join(xdgConfig, "cd4a", "config.json"), " ".repeat(CD4A_CONFIG_MAX_BYTES + 16));
    const linuxOversized = prepareSandboxRuntime({
      mode: "worker_normal",
      tmpDir: tmpOversized,
      homeDir: home,
      platform: "linux",
      env: { XDG_CONFIG_HOME: xdgConfig },
      outerOsSandboxed: true,
    });
    expect(JSON.parse(readFileSync(linuxOversized.cd4aConfigFile!, "utf8"))).toEqual({
      chromeArg: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    // Windows and non-outer-sandboxed runs skip cd4a.config.json.
    const tmpWin = join(root, "tmp-win");
    mkdirSync(tmpWin, { recursive: true });
    const win = prepareSandboxRuntime({
      mode: "worker_normal",
      tmpDir: tmpWin,
      homeDir: home,
      platform: "win32",
      env: {},
      outerOsSandboxed: true,
    });
    expect(win.cd4aConfigFile).toBeUndefined();
    expect(win.env.PLUGIN_DATA).toBeUndefined();
  });

  it("S4: builds sanitized proxy-preserving mcp-probe env with isolated caches and probes a cached npx stdio MCP inside a read-only sandbox", async () => {
    const root = makeTempDir("npx-s4-");
    const home = join(root, "home");
    const npmCache = join(home, ".npm");
    const probeTmp = join(root, "probe-tmp");
    const cwd = join(root, "workspace");
    mkdirSync(probeTmp, { recursive: true });
    mkdirSync(cwd, { recursive: true });

    const env = buildMcpProbeEnv({
      hostEnv: {
        PATH: "/usr/bin:/bin",
        HOME: home,
        HTTPS_PROXY: "http://127.0.0.1:7897",
        HTTP_PROXY: "http://127.0.0.1:7897",
        NO_PROXY: "localhost,127.0.0.1",
        LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
        APPDATA: "C:\\Users\\alice\\AppData\\Roaming",
        HUB_TOKEN: "secret-hub-token",
        HUB_SOCK: "/tmp/hub.sock",
        GEMINI_API_KEY: "secret-gemini",
      },
      serverEnv: { CUSTOM_FLAG: "1", HUB_EXTRA: "blocked" },
      tmpDir: probeTmp,
      homeDir: home,
      platform: "darwin",
      useIsolatedNpmCache: true,
    });
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:7897");
    expect(env.NO_PROXY).toBe("localhost,127.0.0.1,::1");
    expect(env.LOCALAPPDATA).toBe("C:\\Users\\alice\\AppData\\Local");
    expect(env.CUSTOM_FLAG).toBe("1");
    expect(env.HUB_TOKEN).toBeUndefined();
    expect(env.HUB_SOCK).toBeUndefined();
    expect(env.HUB_EXTRA).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.npm_config_logs_dir).toBe(join(probeTmp, "npm-logs"));
    expect(env.npm_config_cache).toBe(join(probeTmp, "npm-cache"));
    expect(env.XDG_CACHE_HOME).toBe(join(probeTmp, "xdg-cache"));

    // Seed a real cached stdio MCP server under read-only HOME and probe via probeMcpServer when real OS sandbox is runnable.
    const mcpScript = `#!/usr/bin/env node
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === "initialize"
    ? { protocolVersion: "2025-06-18" }
    : { tools: [{ name: "list_pages", annotations: { readOnlyHint: true } }] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});
`;
    seedNpxPackage({
      npmCacheDir: npmCache,
      spec: "chrome-devtools-mcp@latest",
      pkgName: "chrome-devtools-mcp",
      bin: { "chrome-devtools-mcp": "./server.js" },
      scriptBody: mcpScript,
    });

    if (canRunDarwinSandbox || canRunLinuxBwrap) {
      const tools = await probeMcpServer(
        { transport: "stdio", command: "npx", args: ["-y", "chrome-devtools-mcp@latest"], env: {} },
        {
          vendor: "agy",
          cwd,
          homeDir: home,
          tmpDir: probeTmp,
          env: { PATH: process.env.PATH ?? "", HOME: home },
          servers: ["chrome-devtools"],
          policy: buildReadonlyPolicy({ homeDir: home, stateDir: join(root, "state"), env: {} }),
        },
        AbortSignal.timeout(10_000),
      );
      expect(tools).toEqual([{ name: "list_pages", annotations: { readOnlyHint: true } }]);
    }
  });

  it("S5: writes a read-only launch-dir npx shim that fast-paths cached packages and delegates misses without recursion", () => {
    const root = makeTempDir("npx-s5-");
    const home = join(root, "home");
    const npmCache = join(home, ".npm");
    const launchBinDir = join(root, "launch-1", "bin");
    const fakeRealBin = join(root, "real-bin");
    const cwd = join(root, "worktree");
    mkdirSync(launchBinDir, { recursive: true });
    mkdirSync(fakeRealBin, { recursive: true });
    mkdirSync(cwd, { recursive: true });

    seedNpxPackage({
      npmCacheDir: npmCache,
      spec: "fast-mcp@latest",
      pkgName: "fast-mcp",
      bin: "./index.js",
      scriptBody: "#!/usr/bin/env node\nconsole.log('FAST:' + process.argv.slice(2).join(','));\n",
    });

    const shimPath = writeLaunchNpxShim({ launchBinDir, homeDir: home });
    expect(existsSync(shimPath)).toBe(true);

    if (process.platform !== "win32") {
      writeFileSync(
        join(fakeRealBin, "npx"),
        "#!/bin/sh\necho \"REAL:$*\"\n",
        { mode: 0o755 },
      );
      writeFileSync(join(fakeRealBin, "npm"), "#!/bin/sh\necho " + JSON.stringify(npmCache) + "\n", { mode: 0o755 });
      const testPath = [launchBinDir, fakeRealBin, process.env.PATH ?? ""].join(delimiter);
      const fastOut = execFileSync(shimPath, ["-y", "fast-mcp@latest", "--flag", "val"], {
        cwd,
        env: { ...process.env, HOME: home, PATH: testPath },
        encoding: "utf8",
      });
      expect(fastOut.trim()).toBe("FAST:--flag,val");

      const missOut = execFileSync(shimPath, ["-y", "uncached-mcp@1.0.0", "serve"], {
        cwd,
        env: { ...process.env, HOME: home, PATH: testPath },
        encoding: "utf8",
      });
      expect(missOut.trim()).toBe("REAL:-y uncached-mcp@1.0.0 serve");

      // Without an npm beside the real npx, nothing can say which cache that npx reads.
      rmSync(join(fakeRealBin, "npm"));
      const unknownOut = execFileSync(shimPath, ["-y", "fast-mcp@latest"], {
        cwd,
        env: { ...process.env, HOME: home, PATH: testPath },
        encoding: "utf8",
      });
      expect(unknownOut.trim()).toBe("REAL:-y fast-mcp@latest");
    }
  });

  it("S6: enforces negative security controls inside real OS sandboxes while allowing cached npx execution", () => {
    const root = makeTempDir("npx-s6-");
    const home = join(root, "home");
    const dataDir = join(home, ".agent-hub");
    const stateDir = join(dataDir, "state");
    const own = join(dataDir, "worktrees", "1", "2");
    const otherWt = join(dataDir, "worktrees", "1", "3");
    const launchDir = join(stateDir, "launch", "2");
    const tmp = join(root, "tmp");
    for (const d of [home, stateDir, own, otherWt, launchDir, tmp]) mkdirSync(d, { recursive: true });
    writeFileSync(join(stateDir, "ui-token"), "SECRET_UI_TOKEN");

    const runtime = prepareSandboxRuntime({
      mode: "worker_normal",
      tmpDir: tmp,
      homeDir: home,
      launchBinDir: join(launchDir, "bin"),
      platform: process.platform,
      env: {},
      outerOsSandboxed: true,
    });
    expect(runtime.env.npm_config_logs_dir).toBe(join(tmp, "npm-logs"));

    if (canRunDarwinSandbox || canRunLinuxBwrap) {
      const scope = workerWriteScope({ role: "worker", dataDir, cwd: own, launchDir })!;
      const script = [
        'echo hacked > "$STATE/pwned" 2>/dev/null && echo WROTE_STATE',
        'echo hacked > "$OTHER/pwned" 2>/dev/null && echo WROTE_OTHER',
        'cat "$STATE/ui-token" 2>/dev/null && echo READ_TOKEN',
        'echo ok > "$OWN/allowed.txt" && echo ok > "$TMPDIR/tmp.txt" && echo OK',
      ].join("; ");
      const wrapped = wrapInOsSandbox({ command: "/bin/sh", args: ["-c", script] }, scope, process.platform);
      const out = execFileSync(wrapped.command, wrapped.args, {
        cwd: own,
        env: { ...process.env, ...runtime.env, STATE: stateDir, OTHER: otherWt, OWN: own, TMPDIR: tmp },
        encoding: "utf8",
      });
      expect(out.trim()).toBe("OK");
      expect(existsSync(join(stateDir, "pwned"))).toBe(false);
      expect(existsSync(join(otherWt, "pwned"))).toBe(false);
      expect(existsSync(join(own, "allowed.txt"))).toBe(true);

      const sshDir = join(home, ".ssh");
      mkdirSync(sshDir, { recursive: true });
      writeFileSync(join(sshDir, "id_test"), "SECRET_SSH_KEY");
      const roPolicy = buildReadonlyPolicy({
        homeDir: home,
        stateDir,
        dataDirScope: dataDirReadScope({ dataDir, launchDir, extraReadable: [own] }),
      });
      const roCacheDirs = resolveReadonlyCacheDirs({
        homeDir: home,
        platform: process.platform,
        protectedRoots: [dataDir],
        secretPaths: roPolicy.secretPaths,
        ensureExists: true,
      });
      const roScript = [
        'echo hacked > "$OWN/ro-pwned" 2>/dev/null && echo WROTE_OWN',
        'echo hacked > "$STATE/ro-pwned" 2>/dev/null && echo WROTE_STATE',
        'cat "$SSH/id_test" 2>/dev/null && echo READ_SSH',
        'echo ok > "$TMPDIR/ro-tmp.txt" && echo ok > "$HOME/.npm/ro-cache.txt" && echo RO_OK',
      ].join("; ");
      const roWrapped = wrapInReadonlyOsSandbox(
        { command: "/bin/sh", args: ["-c", roScript] },
        {
          tmpDir: tmp,
          writableDirs: roCacheDirs,
          writableFileRegexes: [],
          secretPaths: roPolicy.secretPaths,
          secretGlobs: roPolicy.secretGlobs,
          dataDirScope: roPolicy.dataDirScope,
        },
        process.platform,
      );
      const roOut = execFileSync(roWrapped.command, roWrapped.args, {
        cwd: own,
        env: { ...process.env, HOME: home, STATE: stateDir, OWN: own, SSH: sshDir, TMPDIR: tmp },
        encoding: "utf8",
      });
      expect(roOut.trim()).toBe("RO_OK");
      expect(existsSync(join(own, "ro-pwned"))).toBe(false);
      expect(existsSync(join(stateDir, "ro-pwned"))).toBe(false);
      expect(existsSync(join(home, ".npm", "ro-cache.txt"))).toBe(true);
    }
  });

  it("S7: keeps LaunchFiles.fingerprint and env stable across consecutive turns for all eight vendors", async () => {
    const root = makeTempDir("npx-s7-");
    const dataDir = join(root, ".agent-hub");
    const stateDir = join(dataDir, "state");
    const launchDir = join(stateDir, "launch");
    const worktreesDir = join(dataDir, "worktrees");
    const hubBinDir = join(dataDir, "run", "bin");
    const homeDir = join(root, "home");
    for (const d of [stateDir, launchDir, worktreesDir, hubBinDir, homeDir]) mkdirSync(d, { recursive: true });
    const sessionTmp = createSessionTmpStore({ ledgerFile: join(stateDir, "session-tmp.json"), tmpRoot: join(root, "tmp") });

    for (let idx = 0; idx < AGENT_VENDORS.length; idx++) {
      const vendor = AGENT_VENDORS[idx]!;
      const cwd = join(worktreesDir, "1", String(idx + 1));
      mkdirSync(cwd, { recursive: true });
      const row = makeWorkerSession(idx + 1, vendor, cwd);
      const preparer = createLaunchPreparer({
        launchDir,
        dataDir,
        stateDir,
        homeDir,
        osSandboxed: true,
        worktreesDir,
        getLaunchContext: () => makeWorkerContext(row.id, cwd, false),
        tokens: { issue: () => "tok" },
        hubSock: join(dataDir, "run", "hub.sock"),
        hubBinDir,
        basePath: "/usr/bin:/bin",
        prepareOsSandbox: async () => {},
        sessionTmp,
      });

      const turn1 = await preparer(row);
      const turn2 = await preparer(row);
      expect(turn1.fingerprint, vendor).toBe(turn2.fingerprint);
      expect(turn1.env.npm_config_logs_dir, vendor).toBe(join(turn1.tmpDir!, "npm-logs"));
      expect(turn1.env.npm_config_logs_dir, vendor).toBe(turn2.env.npm_config_logs_dir);
      expect(turn1.env.PATH, vendor).toBe(turn2.env.PATH);
      expect(turn1.env.PATH, vendor).toContain(join(launchDir, String(row.id), "bin"));
      if (process.platform === "darwin" || process.platform === "linux") {
        expect(turn1.env.PLUGIN_DATA, vendor).toBe(join(turn1.tmpDir!, "cd4a"));
        expect(turn1.env.PLUGIN_DATA, vendor).toBe(turn2.env.PLUGIN_DATA);
      }
    }
  });

  it("S8: cleans up cd4a and npm-logs inside session tmpDir across a simulated daemon restart", async () => {
    const root = makeTempDir("npx-s8-");
    const ledgerFile = join(root, "state", "session-tmp.json");
    const tmpRoot = join(root, "tmp");
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });

    const beforeRestart = createSessionTmpStore({ ledgerFile, tmpRoot });
    const endedTmp = beforeRestart.allocate(10);
    const activeTmp = beforeRestart.allocate(11);
    prepareSandboxRuntime({ mode: "worker_normal", tmpDir: endedTmp, homeDir: home, platform: "darwin", outerOsSandboxed: true });
    prepareSandboxRuntime({ mode: "worker_normal", tmpDir: activeTmp, homeDir: home, platform: "darwin", outerOsSandboxed: true });

    const afterRestart = createSessionTmpStore({ ledgerFile, tmpRoot });
    const swept = await afterRestart.sweepOrphans(new Set([11]));
    expect(swept.removedPaths).toContain(endedTmp);
    expect(existsSync(endedTmp)).toBe(false);
    expect(existsSync(join(activeTmp, "cd4a", "cd4a.config.json"))).toBe(true);
  });

  it("S9: reflects updated _npx binary and updated user cd4a/config.json immediately without daemon restart", () => {
    const root = makeTempDir("npx-s9-");
    const home = join(root, "home");
    const npmCache = join(home, ".npm");
    const xdgConfig = join(home, ".config");
    const cwd = join(root, "worktree");
    const tmp1 = join(root, "tmp1");
    const tmp2 = join(root, "tmp2");
    for (const d of [join(xdgConfig, "cd4a"), cwd, tmp1, tmp2]) mkdirSync(d, { recursive: true });

    const seeded = seedNpxPackage({
      npmCacheDir: npmCache,
      spec: "dynamic-mcp@latest",
      pkgName: "dynamic-mcp",
      bin: "./v1.js",
      scriptBody: "#!/usr/bin/env node\nconsole.log('v1');\n",
    });
    writeFileSync(join(xdgConfig, "cd4a", "config.json"), JSON.stringify({ viewport: "1024x768" }));

    const first = resolveCachedNpxCommand({ command: "npx", args: ["-y", "dynamic-mcp@latest"], cwd, homeDir: home, cache: npmCache });
    expect(first.kind).toBe("resolved");
    const rt1 = prepareSandboxRuntime({ mode: "worker_normal", tmpDir: tmp1, homeDir: home, platform: "darwin", env: { XDG_CONFIG_HOME: xdgConfig }, outerOsSandboxed: true });
    expect(JSON.parse(readFileSync(rt1.cd4aConfigFile!, "utf8")).viewport).toBe("1024x768");

    // Mutate package binary and user cd4a/config.json on disk.
    writeFileSync(join(seeded.hashDir, "node_modules", "dynamic-mcp", "v2.js"), "#!/usr/bin/env node\nconsole.log('v2');\n", { mode: 0o755 });
    rmSync(seeded.binFile, { force: true });
    symlinkSync(join(seeded.hashDir, "node_modules", "dynamic-mcp", "v2.js"), seeded.binFile);
    writeFileSync(join(xdgConfig, "cd4a", "config.json"), JSON.stringify({ viewport: "1440x900" }));

    const second = resolveCachedNpxCommand({ command: "npx", args: ["-y", "dynamic-mcp@latest"], cwd, homeDir: home, cache: npmCache });
    expect(second).toMatchObject({ kind: "resolved", executable: realpathSync.native(join(seeded.hashDir, "node_modules", "dynamic-mcp", "v2.js")) });
    const rt2 = prepareSandboxRuntime({ mode: "worker_normal", tmpDir: tmp2, homeDir: home, platform: "darwin", env: { XDG_CONFIG_HOME: xdgConfig }, outerOsSandboxed: true });
    expect(JSON.parse(readFileSync(rt2.cd4aConfigFile!, "utf8")).viewport).toBe("1440x900");
  });

  it("S10: bounds _npx lookup over NPX_CACHE_SCAN_MAX_ENTRIES + 40 entries and cleans 300 sequential Worker runtimes", async () => {
    const root = makeTempDir("npx-s10-");
    const home = join(root, "home");
    const npmCache = join(home, ".npm");
    const cwd = join(root, "worktree");
    mkdirSync(join(npmCache, "_npx"), { recursive: true });
    mkdirSync(cwd, { recursive: true });

    for (let i = 0; i < NPX_CACHE_SCAN_MAX_ENTRIES + 40; i++) {
      mkdirSync(join(npmCache, "_npx", `dummy-${String(i).padStart(4, "0")}`), { recursive: true });
    }
    const seeded = seedNpxPackage({
      npmCacheDir: npmCache,
      spec: "chrome-devtools-mcp@latest",
      pkgName: "chrome-devtools-mcp",
      bin: { "chrome-devtools-mcp": "./cdm.js" },
      scriptBody: "#!/usr/bin/env node\n",
    });

    const hit = resolveCachedNpxCommand({ command: "npx", args: ["-y", "chrome-devtools-mcp@latest"], cwd, homeDir: home, cache: npmCache });
    expect(hit).toMatchObject({ kind: "resolved", executable: realpathSync.native(seeded.binFile) });
    const miss = resolveCachedNpxCommand({ command: "npx", args: ["-y", "never-installed@9.9.9"], cwd, homeDir: home, cache: npmCache });
    expect(miss).toEqual({ kind: "fallback", reason: "cache_miss" });

    const tmpRoot = join(root, "tmp");
    const store = createSessionTmpStore({ ledgerFile: join(root, "state", "session-tmp.json"), tmpRoot });
    for (let sid = 1; sid <= 300; sid++) {
      const dir = store.allocate(sid);
      prepareSandboxRuntime({ mode: "worker_normal", tmpDir: dir, homeDir: home, platform: "darwin", outerOsSandboxed: true });
      await store.remove(sid);
    }
    expect(store.listTracked()).toEqual([]);
  });
});

describe("regression: unchanged sandbox security boundaries", () => {
  it("preserves WriteScope write/read boundaries across macOS, Linux, and Windows policies", () => {
    const dataDir = "/Users/u/.agent-hub";
    const own = `${dataDir}/worktrees/1/2`;
    const launchDir = `${dataDir}/state/launch/7`;
    const scope = workerWriteScope({ role: "worker", dataDir, cwd: own, launchDir })!;

    expect(scopeAllowsWrite(scope, `${dataDir}/state/ui-token`, own, "/Users/u")).toBe(false);
    expect(scopeAllowsWrite(scope, `${dataDir}/worktrees/1/3/a.ts`, own, "/Users/u")).toBe(false);
    expect(scopeAllowsWrite(scope, `${own}/src/a.ts`, own, "/Users/u")).toBe(true);
    expect(commandMayWriteOutsideScope(`echo x > ${dataDir}/state/ui-token`, scope, own, "/Users/u")).toBe(true);

    const macProfile = seatbeltProfile(scope);
    expect(macProfile).toContain(`(deny file-write* (subpath "${dataDir}"))`);
    expect(macProfile).toContain(`(deny file-read* (subpath "${dataDir}"))`);
    expect(macProfile).toContain(`(allow network-outbound (literal "${dataDir}/run/hub.sock"))`);

    const roPolicy = buildReadonlyPolicy({
      homeDir: "/Users/u",
      stateDir: `${dataDir}/state`,
      dataDirScope: dataDirReadScope({ dataDir, launchDir, extraReadable: [own] }),
    });
    const macRo = readonlySeatbeltProfile({
      tmpDir: "/private/tmp/ro-1",
      writableDirs: [],
      writableFileRegexes: [],
      secretPaths: roPolicy.secretPaths,
      secretGlobs: roPolicy.secretGlobs,
      dataDirScope: roPolicy.dataDirScope,
    });
    expect(macRo).toContain("(deny file-write*)");
    expect(macRo).toContain('(deny file-read* (subpath "/Users/u/.ssh"))');

    const linuxArgs = bwrapArgs({ command: "/bin/agent", args: [] }, scope, { uid: 1000, exists: () => true, realpath: (p) => p });
    expect(linuxArgs).toContain("--disable-userns");
    expect(linuxArgs).toContain("--tmpfs");
    expect(linuxArgs).toContain(dataDir);

    const linuxRoArgs = readonlyBwrapArgs(
      { command: "/bin/agent", args: [] },
      { tmpDir: "/tmp/ro-1", writableDirs: [], writableFileRegexes: [], secretPaths: ["/Users/u/.ssh"], secretGlobs: [] },
      { uid: 1000, exists: () => true, realpath: (p) => p, isDirectory: () => true, expandGlobs: () => [] },
    );
    expect(linuxRoArgs).toContain("--ro-bind");
    expect(linuxRoArgs).toContain("/Users/u/.ssh");

    const winPolicy = buildWin32MxcFilesystemPolicy(
      {
        tmpDir: "C:\\Temp\\ro-1",
        stateDir: "C:\\Users\\alice\\.agent-hub\\state",
        protectedRoots: ["C:\\Users\\alice\\.agent-hub"],
        writableDirs: ["C:\\Users\\alice\\.agent-hub\\state", "C:\\Users\\alice\\.ssh", "C:\\Users\\alice\\AppData\\Local\\npm-cache"],
        secretPaths: ["C:\\Users\\alice\\.ssh"],
      },
      { exists: () => true, realpath: (p) => p, driveRoots: ["C:\\"] },
    );
    expect(winPolicy.readwritePaths).toContain("C:\\Users\\alice\\AppData\\Local\\npm-cache");
    expect(winPolicy.readwritePaths).not.toContain("C:\\Users\\alice\\.agent-hub\\state");
    expect(winPolicy.readwritePaths).not.toContain("C:\\Users\\alice\\.ssh");
    expect(winPolicy.deniedPaths).toContain("C:\\Users\\alice\\.ssh");
  });

  it("preserves fail-closed read-only MCP hook plan compilation for destructive and unprobed servers", () => {
    const plan = compileReadonlyMcpHookPlan({
      connectors: {
        extraAllow: [],
        deny: ["peekaboo/*"],
        mountedServers: ["chrome-devtools"],
        allowUnannotatedServers: ["chrome-devtools"],
        catalog: {
          "chrome-devtools": {
            probed: true,
            tools: {
              list_pages: { readOnlyHint: true },
              evaluate_script: { readOnlyHint: false, destructiveHint: true },
            },
          },
          unprobed_srv: { probed: false, tools: {} },
        },
      },
    });
    expect(plan.allowTools).toEqual(["chrome-devtools/list_pages"]);
    expect(plan.denyRules).toContain("chrome-devtools/evaluate_script");
    expect(plan.denyRules).toContain("unprobed_srv/*");
    expect(plan.denyRules).toContain("peekaboo/*");
  });
});
