import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ENV_HOME } from "../../src/shared/index.ts";
import { MAX_UNIX_SOCKET_PATH_BYTES, assertDaemonSocketPathsFit, resolveHubPaths } from "../../src/shared/paths.ts";
import { launchIsolatedBellwood, resolveShortTempRoot, stopIsolatedBellwood } from "./isolated-app.ts";

const tempDirs: string[] = [];

function makeScratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("macOS socket path length limits, short temp root, and complete early-exit stderr (S3)", () => {
  it("falls back to /tmp on POSIX when tmpdir exceeds 40 chars and preserves win32 tmpdir unchanged", () => {
    const longMacTmp = "/var/folders/ab/123456789012345678901234567890/T";
    if (existsSync("/tmp")) {
      expect(resolveShortTempRoot({ platform: "darwin", envTmpDir: longMacTmp })).toBe("/tmp");
      expect(resolveShortTempRoot({ platform: "linux", envTmpDir: longMacTmp })).toBe("/tmp");
    }
    expect(resolveShortTempRoot({ platform: "darwin", envTmpDir: "/tmp/short" })).toBe("/tmp/short");
    expect(resolveShortTempRoot({ platform: "win32", envTmpDir: "C:\\Users\\runneradmin\\AppData\\Local\\Temp" })).toBe(
      "C:\\Users\\runneradmin\\AppData\\Local\\Temp",
    );
  });

  it("validates both hub.sock and admin.sock upfront on POSIX and skips named pipes on win32", () => {
    // 88-byte home produces hub.sock=103 (fits) and admin.sock=105 (exceeds MAX_UNIX_SOCKET_PATH_BYTES=103).
    const home88 = "/" + "a".repeat(87);
    const posixPaths = resolveHubPaths({ [ENV_HOME]: home88 }, "/tmp", { platform: "darwin" });
    expect(Buffer.byteLength(posixPaths.hubSock, "utf8")).toBe(MAX_UNIX_SOCKET_PATH_BYTES);
    expect(Buffer.byteLength(posixPaths.adminSock, "utf8")).toBe(MAX_UNIX_SOCKET_PATH_BYTES + 2);
    expect(() => assertDaemonSocketPathsFit(posixPaths, "darwin")).toThrow(/admin\.sock.*105|105.*admin\.sock/i);
    expect(() => assertDaemonSocketPathsFit(posixPaths, "darwin")).toThrow(/AGENT_HUB_HOME/);

    const shortPaths = resolveHubPaths({ [ENV_HOME]: "/tmp/bw-ok" }, "/tmp", { platform: "darwin" });
    expect(() => assertDaemonSocketPathsFit(shortPaths, "darwin")).not.toThrow();

    const winPaths = resolveHubPaths({ [ENV_HOME]: `C:\\${"a".repeat(120)}` }, "C:\\Users\\test", { platform: "win32" });
    expect(() => assertDaemonSocketPathsFit(winPaths, "win32")).not.toThrow();
  });

  it.skipIf(process.platform === "win32")(
    "surfaces the actionable admin.sock path-length cause on early daemon exit instead of truncating after the model-catalog log",
    { timeout: 30_000 },
    async () => {
      const base = makeScratch("bw-sock-");
      const targetLen = 88;
      const padLen = Math.max(1, targetLen - base.length - 1 - 9);
      const nested = join(base, "a".repeat(padLen));
      mkdirSync(nested, { recursive: true });
      const tailLen = Math.max(1, targetLen - nested.length - 1);
      const tempRoot = join(nested, "0123456789abcdef".slice(0, tailLen));
      mkdirSync(tempRoot, { recursive: true });

      let caught: Error | null = null;
      try {
        const handle = await launchIsolatedBellwood({
          tempRoot,
          appVendorMode: { kind: "fake" },
          buildWeb: false,
        });
        await stopIsolatedBellwood(handle, true);
      } catch (error) {
        caught = error instanceof Error ? error : new Error(String(error));
      }

      expect(caught).not.toBeNull();
      expect(caught!.message).toMatch(/admin\.sock|socket 路径超过系统上限|AGENT_HUB_HOME/i);
      expect(caught!.message).not.toMatch(/没问到 claude 的模型名单/);
    },
  );
});
