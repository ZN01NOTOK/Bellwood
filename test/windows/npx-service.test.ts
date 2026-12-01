import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writableStandardCaches, writeLaunchNpxShim } from "../../src/daemon/driver/sandbox-runtime.ts";
import { prepareOsSandboxForLaunch, wrapInOsSandbox } from "../../src/daemon/driver/write-scope.ts";
import {
  allowWin32WorkerWorktreeAcl, buildWin32MxcFilesystemPolicy, ensureWin32ProtectedRootAcl,
  hardenWin32PrivateDirAcl, probeWin32MxcSupport, removeTreeWithRetry,
} from "../../src/daemon/platform/index.ts";
import { resolveNpmCliJsPath } from "../../src/daemon/provider-manager/recipes.ts";
import { buildReadonlyPolicy, workerWriteScope } from "../../src/shared/index.ts";
import { fixtureSpec, installNpxFixture, runHelper } from "../npx-cache-fixture.ts";

describe.runIf(process.platform === "win32")("native Windows npx", () => {
  let root: string;
  beforeEach(() => { root = realpathSync.native(mkdtempSync(join(tmpdir(), "bellwood npx-"))); });
  afterEach(async () => { await removeTreeWithRetry(root); });

  it("keeps native npm and uv caches outside MXC readwritePaths", () => {
    const home = join(root, "home");
    const tmp = join(root, "session");
    mkdirSync(tmp);
    const policy = buildReadonlyPolicy({ homeDir: home, stateDir: join(root, "data", "state"), env: {} });
    const nativeCaches = ["npm-cache", "uv"].map(d => join(home, "AppData", "Local", d));
    const dirs = () => writableStandardCaches(home, policy);
    dirs();
    expect(nativeCaches.map(d => existsSync(d))).toEqual([false, false]);
    for (const d of nativeCaches) mkdirSync(d, { recursive: true });
    const fs = buildWin32MxcFilesystemPolicy({
      tmpDir: tmp, writableDirs: dirs(), stateDir: policy.stateDir, secretPaths: policy.secretPaths,
    });
    expect(fs.readwritePaths).toContain(tmp);
    for (const cache of nativeCaches) expect(fs.readwritePaths).not.toContain(cache);
    const probe = probeWin32MxcSupport();
    console.info(`[npx] MXC available=${probe.available} reason=${probe.reason}`);
  });

  it("runs npx.cmd cache hit and fallback with argv inside the restricted-token sandbox", { timeout: 45_000 }, async () => {
    const dataDir = join(root, "data");
    const stateDir = join(dataDir, "state");
    const launchDir = join(stateDir, "launch", "72");
    const own = join(dataDir, "worktrees", "1", "72");
    const other = join(dataDir, "worktrees", "1", "73");
    for (const d of [launchDir, own, other]) mkdirSync(d, { recursive: true });
    const marker = join(stateDir, "marker.txt");
    writeFileSync(marker, "fixture");
    const cache = installNpxFixture(root, "cached", runHelper + `
const fs = require("node:fs");
const [marker, peer, allowed, ...args] = process.argv.slice(2);
function denied(fn) { try { fn(); return false; } catch (e) { return ["EACCES","EPERM"].includes(e.code); } }
const blocked = [denied(() => fs.readFileSync(marker)), denied(() => fs.writeFileSync(marker, "changed")), denied(() => fs.writeFileSync(peer, "changed"))];
fs.writeFileSync(allowed, "ok");
console.log(JSON.stringify({label, blocked, args}));`);
    const bin = join(launchDir, "bin");
    const shim = writeLaunchNpxShim({ launchBinDir: bin, homeDir: root });
    const realBin = join(root, "fallback");
    mkdirSync(realBin);
    writeFileSync(join(realBin, "echo.cjs"), "console.log(JSON.stringify(process.argv.slice(2)))");
    writeFileSync(join(realBin, "npx.cmd"), '@echo off\r\n"' + process.execPath + '" "%~dp0echo.cjs" %*\r\n');
    const npm = resolveNpmCliJsPath()!;
    // The launcher asks the npm beside the npx on PATH which cache that npx reads.
    writeFileSync(join(realBin, "npm.cmd"), '@echo off\r\n"' + process.execPath + '" "' + npm + '" %*\r\n');
    await ensureWin32ProtectedRootAcl(stateDir, dataDir);
    hardenWin32PrivateDirAcl(stateDir, stateDir);
    await allowWin32WorkerWorktreeAcl(stateDir, "72", own);
    await allowWin32WorkerWorktreeAcl(stateDir, "73", other);
    const scope = workerWriteScope({ role: "worker", dataDir, cwd: own, launchDir })!;
    await prepareOsSandboxForLaunch({ dataDir, stateDir, writeScope: scope, readonly: undefined }, "win32");
    const driver = join(root, "invoke.mjs");
    const resolver = new URL("../../src/daemon/platform/win32/spawn-resolution.ts", import.meta.url).href;
    writeFileSync(driver, `import { spawnSync } from "node:child_process";
import { resolveSpawn } from ${JSON.stringify(resolver)};
const cmd = resolveSpawn({program: process.argv[2], args: process.argv.slice(3)});
const child = spawnSync(cmd.file, cmd.args, {...cmd.options, stdio: "inherit"});
process.exitCode = child.status ?? 1;`);
    const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "npm_config_cache"));
    const env = { ...base, Npm_Config_Cache: cache, PATH: [bin, realBin, process.env.PATH].join(delimiter) };
    function invoke(args: string[], path = env.PATH) {
      const cmd = wrapInOsSandbox({ command: process.execPath, args: [driver, shim, ...args] }, scope, "win32", { stateDir });
      expect(cmd.osSandboxed).toBe(true);
      const child = spawnSync(cmd.command, cmd.args, { cwd: own, env: { ...env, PATH: path }, encoding: "utf8", timeout: 10_000 });
      expect(child.status, child.error?.message ?? child.stderr).toBe(0);
      return child.stdout.trim();
    }
    const args = ["two words", "", "a&b"];
    const allowed = join(own, "written");
    expect(JSON.parse(invoke(["-y", fixtureSpec, marker, join(other, "blocked"), allowed, ...args]))).toEqual({
      label: "cached", blocked: [true, true, true], args,
    });
    expect(readFileSync(allowed, "utf8")).toBe("ok");
    expect(readFileSync(marker, "utf8")).toBe("fixture");
    expect(existsSync(join(other, "blocked"))).toBe(false);
    const miss = ["-y", "bellwood-missing@1", ...args];
    expect(JSON.parse(invoke(miss))).toEqual(miss);
    const version = spawnSync(process.execPath, [npm, "--version"], { encoding: "utf8" });
    expect(version.status, version.stderr).toBe(0);
    expect(invoke(["--version"], [bin, process.env.PATH].join(delimiter))).toBe(version.stdout.trim());
  });
});
