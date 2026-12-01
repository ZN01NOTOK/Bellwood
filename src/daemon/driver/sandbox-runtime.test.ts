import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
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
