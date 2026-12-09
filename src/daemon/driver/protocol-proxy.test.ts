import { describe, expect, it } from "vitest";
import { createDaemonProxy, installDaemonProxy } from "../proxy.ts";
import { buildChildEnv } from "./protocol.ts";
import { buildMcpProbeEnv } from "./sandbox-runtime.ts";

describe("buildChildEnv proxy propagation", () => {
  it("leaves env untouched without NODE_USE_ENV_PROXY when no proxy is configured", () => {
    const env = buildChildEnv({ PATH: "/usr/bin", HOME: "/h" }, { EXTRA: "1" }, "darwin");
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/h", EXTRA: "1" });
    expect(env.NODE_USE_ENV_PROXY).toBeUndefined();
  });

  it("injects HTTP_PROXY, HTTPS_PROXY, NO_PROXY, and NODE_USE_ENV_PROXY=1 from active daemon proxy", ({ onTestFinished }) => {
    const manager = createDaemonProxy({
      baseEnv: {},
      platform: "darwin",
      readMacProxy: () => [
        "HTTPEnable : 1",
        "HTTPProxy : 127.0.0.1",
        "HTTPPort : 7897",
        "HTTPSEnable : 1",
        "HTTPSProxy : 127.0.0.1",
        "HTTPSPort : 7897",
        "ExceptionsList : <array> {",
        "  0 : 127.0.0.1",
        "  1 : localhost",
        "  2 : *.local",
        "}",
      ].join("\n"),
    });
    onTestFinished(installDaemonProxy(manager));

    const env = buildChildEnv({ PATH: "/usr/bin" }, undefined, "darwin");
    expect(env.HTTP_PROXY).toBe("http://127.0.0.1:7897");
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:7897");
    expect(env.NO_PROXY).toBe("127.0.0.1,localhost,*.local,::1");
    expect(env.NODE_USE_ENV_PROXY).toBe("1");
  });

  it("prefers explicit base or extra proxy env vars over active system proxy", ({ onTestFinished }) => {
    const manager = createDaemonProxy({
      baseEnv: {},
      platform: "darwin",
      readMacProxy: () => "HTTPEnable : 1\nHTTPProxy : 127.0.0.1\nHTTPPort : 7897\nHTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 7897\n",
    });
    onTestFinished(installDaemonProxy(manager));

    const fromBase = buildChildEnv(
      { PATH: "/usr/bin", HTTPS_PROXY: "http://127.0.0.1:9999", NO_PROXY: "custom.local" },
      undefined,
      "darwin",
    );
    expect(fromBase.HTTPS_PROXY).toBe("http://127.0.0.1:9999");
    expect(fromBase.HTTP_PROXY).toBeUndefined();
    expect(fromBase.NO_PROXY).toBe("custom.local");
    expect(fromBase.NODE_USE_ENV_PROXY).toBe("1");

    // Explicit NODE_USE_ENV_PROXY=0 is preserved.
    const explicitOptOut = buildChildEnv(
      { PATH: "/usr/bin", HTTPS_PROXY: "http://127.0.0.1:9999", NODE_USE_ENV_PROXY: "0" },
      undefined,
      "darwin",
    );
    expect(explicitOptOut.NODE_USE_ENV_PROXY).toBe("0");

    // Extra overrides active proxy and avoids case duplicates on Windows.
    const winEnv = buildChildEnv(
      { Path: "C:\\bin", http_proxy: "http://127.0.0.1:1111" },
      { HTTP_PROXY: "http://127.0.0.1:2222", NO_PROXY: "localhost" },
      "win32",
    );
    expect(winEnv.HTTP_PROXY).toBe("http://127.0.0.1:2222");
    expect(winEnv.http_proxy).toBeUndefined();
    expect(winEnv.NO_PROXY).toBe("localhost");
    expect(winEnv.NODE_USE_ENV_PROXY).toBe("1");
  });

  it("propagates active system proxy and NODE_USE_ENV_PROXY=1 into buildMcpProbeEnv", ({ onTestFinished }) => {
    const manager = createDaemonProxy({
      baseEnv: {},
      platform: "darwin",
      readMacProxy: () => "HTTPEnable : 1\nHTTPProxy : 127.0.0.1\nHTTPPort : 7897\nHTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 7897\n",
    });
    onTestFinished(installDaemonProxy(manager));

    const env = buildMcpProbeEnv({
      hostEnv: { PATH: "/usr/bin", HOME: "/h" },
      tmpDir: "/tmp/mcp-probe",
      homeDir: "/h",
      platform: "darwin",
      useIsolatedNpmCache: true,
    });
    expect(env.HTTP_PROXY).toBe("http://127.0.0.1:7897");
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:7897");
    expect(env.NO_PROXY).toContain("127.0.0.1");
    expect(env.NODE_USE_ENV_PROXY).toBe("1");
  });
});
