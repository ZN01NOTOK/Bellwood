import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { sandboxAllowsNestedSandbox } from "../../../test/sandbox-probes.ts";
import { buildReadonlyPolicy } from "../../shared/index.ts";
import { piReadonlySandboxInput } from "../../vendors/pi/readonly.ts";
import { prepareSandboxRuntime } from "./sandbox-runtime.ts";
import { osSandboxAvailable, wrapInReadonlyOsSandbox } from "./write-scope.ts";

it("keeps custom cache directories read-only while tools can write session caches", () => {
  const homeDir = realpathSync(mkdtempSync(join(tmpdir(), "cache-policy-")));
  try {
    const privateDir = join(homeDir, "personal");
    const tmp = join(homeDir, "session");
    mkdirSync(privateDir);
    mkdirSync(tmp);
    const overrides = { npm_config_cache: privateDir, XDG_CACHE_HOME: privateDir, UV_CACHE_DIR: privateDir };
    const runtime = prepareSandboxRuntime({ mode: "worker_readonly", tmpDir: tmp, homeDir, env: overrides, outerOsSandboxed: true });
    const policy = buildReadonlyPolicy({ homeDir, stateDir: join(homeDir, "state") });
    const sandbox = piReadonlySandboxInput({ homeDir, tmpDir: tmp, policy, env: overrides });
    expect(sandbox.writableDirs).not.toContain(privateDir);
    expect(runtime.env.npm_config_cache).toBe(join(tmp, "npm-cache"));
    expect(runtime.env.XDG_CACHE_HOME).toBe(join(tmp, "xdg-cache"));
    expect(runtime.env.UV_CACHE_DIR).toBe(join(tmp, "uv-cache"));
    if (process.platform === "darwin" ? sandboxAllowsNestedSandbox() : process.platform === "linux" && osSandboxAvailable()) {
      const cmd = wrapInReadonlyOsSandbox({
        command: "/bin/sh", args: ["-c", 'if echo bad > "$1/file"; then exit 1; fi; mkdir -p "$2" && echo ok > "$2/file"', "sh", privateDir, join(tmp, "xdg-cache")],
      }, sandbox);
      expect(cmd.osSandboxed).toBe(true);
      expect(spawnSync(cmd.command, cmd.args).status).toBe(0);
      expect(existsSync(join(privateDir, "file"))).toBe(false);
      expect(existsSync(join(tmp, "xdg-cache", "file"))).toBe(true);
    }
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")("allows OS-style symlinked ancestor paths while rejecting symlinks at tmpDir, launchBinDir, or cd4a", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-runtime-sym-")));
  try {
    const realBase = join(root, "real");
    const aliasBase = join(root, "alias");
    const homeDir = join(root, "home");
    const victim = join(root, "victim");
    mkdirSync(realBase, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(victim, { recursive: true });
    symlinkSync(realBase, aliasBase, "dir");

    const aliasedTmp = join(aliasBase, "session-tmp");
    const aliasedBin = join(aliasBase, "launch-bin");
    const withBin = prepareSandboxRuntime({
      mode: "worker_normal",
      tmpDir: aliasedTmp,
      launchBinDir: aliasedBin,
      homeDir,
      platform: "darwin",
      outerOsSandboxed: true,
    });
    expect(withBin.env.PLUGIN_DATA).toBe(join(aliasedTmp, "cd4a"));
    expect(JSON.parse(readFileSync(withBin.cd4aConfigFile!, "utf8"))).toMatchObject({
      chromeArg: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const aliasedDirectTmp = join(aliasBase, "direct-tmp");
    const withoutBin = prepareSandboxRuntime({
      mode: "worker_normal",
      tmpDir: aliasedDirectTmp,
      homeDir,
      platform: "darwin",
      outerOsSandboxed: true,
    });
    expect(withoutBin.env.PLUGIN_DATA).toBe(join(aliasedDirectTmp, "cd4a"));
    expect(JSON.parse(readFileSync(withoutBin.cd4aConfigFile!, "utf8"))).toMatchObject({
      chromeArg: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const symlinkTmp = join(root, "sym-tmp");
    symlinkSync(victim, symlinkTmp, "dir");
    expect(() =>
      prepareSandboxRuntime({
        mode: "worker_normal",
        tmpDir: symlinkTmp,
        launchBinDir: join(root, "real-bin"),
        homeDir,
        platform: "darwin",
        outerOsSandboxed: true,
      }),
    ).toThrow("Unexpected symlink in session tmpDir");
    expect(() =>
      prepareSandboxRuntime({
        mode: "worker_normal",
        tmpDir: symlinkTmp,
        homeDir,
        platform: "darwin",
        outerOsSandboxed: true,
      }),
    ).toThrow("Unexpected symlink in session tmpDir");

    const symlinkBin = join(root, "sym-bin");
    symlinkSync(victim, symlinkBin, "dir");
    expect(() =>
      prepareSandboxRuntime({
        mode: "worker_normal",
        tmpDir: join(root, "good-tmp-1"),
        launchBinDir: symlinkBin,
        homeDir,
        platform: "darwin",
        outerOsSandboxed: true,
      }),
    ).toThrow("Unexpected symlink in Chrome runtime directory");

    const binWithSymlinkCd4a = join(root, "bin-sym-cd4a");
    mkdirSync(binWithSymlinkCd4a, { recursive: true });
    symlinkSync(victim, join(binWithSymlinkCd4a, "cd4a"), "dir");
    expect(() =>
      prepareSandboxRuntime({
        mode: "worker_normal",
        tmpDir: join(root, "good-tmp-2"),
        launchBinDir: binWithSymlinkCd4a,
        homeDir,
        platform: "darwin",
        outerOsSandboxed: true,
      }),
    ).toThrow("Unexpected symlink in Chrome runtime directory");

    const tmpWithSymlinkCd4a = join(root, "tmp-sym-cd4a");
    mkdirSync(tmpWithSymlinkCd4a, { recursive: true });
    symlinkSync(victim, join(tmpWithSymlinkCd4a, "cd4a"), "dir");
    expect(() =>
      prepareSandboxRuntime({
        mode: "worker_normal",
        tmpDir: tmpWithSymlinkCd4a,
        homeDir,
        platform: "darwin",
        outerOsSandboxed: true,
      }),
    ).toThrow("Unexpected symlink in Chrome runtime directory");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
