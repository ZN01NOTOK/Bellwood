import { describe, expect, it, vi } from "vitest";
import {
  parseMacScutilProxy,
  parseWindowsInternetSettings,
  proxyEnvVarsForConfig,
  proxyUrlForTarget,
  resolveProxyFromEnv,
  resolveSystemProxy,
  shouldBypassProxy,
} from "./system-proxy.ts";

describe("parseMacScutilProxy", () => {
  it("parses enabled HTTP/HTTPS proxy and ExceptionsList from scutil --proxy", () => {
    const sample = `
<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : 192.168.0.0/16
    2 : 10.0.0.0/8
    3 : 172.16.0.0/12
    4 : localhost
    5 : *.local
    6 : *.example.org
    7 : <local>
  }
  FTPPassive : 1
  HTTPEnable : 1
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7897
  HTTPSProxy : 127.0.0.1
  ProxyAutoConfigEnable : 0
  SOCKSEnable : 1
  SOCKSPort : 7897
  SOCKSProxy : 127.0.0.1
}
`;
    expect(parseMacScutilProxy(sample)).toEqual({
      httpProxy: "http://127.0.0.1:7897",
      httpsProxy: "http://127.0.0.1:7897",
      noProxy: "127.0.0.1,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,localhost,*.local,*.example.org,<local>",
    });
  });

  it("handles HTTPS-only proxy, IPv6 host, and ExcludeSimpleHostnames", () => {
    const sample = `
<dictionary> {
  ExcludeSimpleHostnames : 1
  HTTPEnable : 0
  HTTPPort : 8080
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 8443
  HTTPSProxy : ::1
}
`;
    expect(parseMacScutilProxy(sample)).toEqual({
      httpsProxy: "http://[::1]:8443",
      noProxy: "<local>",
    });
  });

  it("returns null when both HTTP and HTTPS proxies are disabled", () => {
    const sample = `
<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 0
  SOCKSEnable : 1
  SOCKSProxy : 127.0.0.1
  SOCKSPort : 1080
}
`;
    expect(parseMacScutilProxy(sample)).toBeNull();
  });
});

describe("parseWindowsInternetSettings", () => {
  it("parses single ProxyServer and semicolon ProxyOverride when ProxyEnable is 0x1", () => {
    const sample = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7897
    ProxyOverride    REG_SZ    localhost;127.*;10.*;192.168.*;<local>
`;
    expect(parseWindowsInternetSettings(sample)).toEqual({
      httpProxy: "http://127.0.0.1:7897",
      httpsProxy: "http://127.0.0.1:7897",
      noProxy: "localhost,127.*,10.*,192.168.*,<local>",
    });
  });

  it("parses per-protocol ProxyServer mappings and ignores non-HTTP schemes", () => {
    const sample = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:8080;https=127.0.0.1:8443;socks=127.0.0.1:1080
    ProxyOverride    REG_SZ    *.corp.local;172.16.*
`;
    expect(parseWindowsInternetSettings(sample)).toEqual({
      httpProxy: "http://127.0.0.1:8080",
      httpsProxy: "http://127.0.0.1:8443",
      noProxy: "*.corp.local,172.16.*",
    });
  });

  it("returns null when ProxyEnable is 0x0 or missing", () => {
    const disabled = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:7897
`;
    expect(parseWindowsInternetSettings(disabled)).toBeNull();
    expect(parseWindowsInternetSettings("")).toBeNull();
  });
});

describe("resolveProxyFromEnv and resolveSystemProxy", () => {
  it("prefers explicit environment variables over OS proxy settings", () => {
    const readMac = vi.fn(() => "HTTPEnable : 1\nHTTPProxy : 127.0.0.1\nHTTPPort : 9999\n");
    const result = resolveSystemProxy(
      { HTTPS_PROXY: "http://127.0.0.1:8888", NO_PROXY: "internal.test" },
      { platform: "darwin", readMacProxy: readMac },
    );
    expect(readMac).not.toHaveBeenCalled();
    expect(result).toEqual({
      config: { httpsProxy: "http://127.0.0.1:8888", noProxy: "internal.test", source: "env" },
      probeFailed: false,
    });
  });

  it("matches case-insensitive proxy env vars on Windows", () => {
    const resolved = resolveProxyFromEnv(
      { Http_Proxy: "127.0.0.1:8080", Https_Proxy: "http://127.0.0.1:8443", No_Proxy: "localhost" },
      "win32",
    );
    expect(resolved).toEqual({
      httpProxy: "http://127.0.0.1:8080",
      httpsProxy: "http://127.0.0.1:8443",
      noProxy: "localhost",
      source: "env",
    });
  });

  it("reads macOS scutil proxy when env has no proxy, preserving explicit env NO_PROXY", () => {
    const macOutput = "HTTPEnable : 1\nHTTPProxy : 127.0.0.1\nHTTPPort : 7897\nHTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 7897\n";
    const withoutNoProxy = resolveSystemProxy({}, { platform: "darwin", readMacProxy: () => macOutput });
    expect(withoutNoProxy.probeFailed).toBe(false);
    expect(withoutNoProxy.config.source).toBe("system");
    expect(withoutNoProxy.config.httpsProxy).toBe("http://127.0.0.1:7897");
    expect(withoutNoProxy.config.noProxy).toContain("127.0.0.1");
    expect(withoutNoProxy.config.noProxy).toContain("localhost");
    expect(withoutNoProxy.config.noProxy).toContain("::1");

    const withEnvNoProxy = resolveSystemProxy({ NO_PROXY: "custom.only" }, { platform: "darwin", readMacProxy: () => macOutput });
    expect(withEnvNoProxy.config.noProxy).toBe("custom.only");
  });

  it("reads Windows registry proxy when env has no proxy", () => {
    const winOutput = "ProxyEnable    REG_DWORD    0x1\nProxyServer    REG_SZ    127.0.0.1:7897\nProxyOverride    REG_SZ    *.corp;<local>\n";
    const result = resolveSystemProxy({}, { platform: "win32", readWinProxy: () => winOutput });
    expect(result.probeFailed).toBe(false);
    expect(result.config.source).toBe("system");
    expect(result.config.httpProxy).toBe("http://127.0.0.1:7897");
    expect(result.config.httpsProxy).toBe("http://127.0.0.1:7897");
    expect(result.config.noProxy).toContain("*.corp");
    expect(result.config.noProxy).toContain("127.0.0.1");
  });

  it("uses env only on Linux without running OS probes", () => {
    const readMac = vi.fn(() => null);
    const readWin = vi.fn(() => null);
    const result = resolveSystemProxy({}, { platform: "linux", readMacProxy: readMac, readWinProxy: readWin });
    expect(readMac).not.toHaveBeenCalled();
    expect(readWin).not.toHaveBeenCalled();
    expect(result).toEqual({ config: { source: "none" }, probeFailed: false });
  });

  it("reports probeFailed=true when OS reader returns null", () => {
    const result = resolveSystemProxy({}, { platform: "darwin", readMacProxy: () => null });
    expect(result).toEqual({ config: { source: "none" }, probeFailed: true });
  });
});

describe("shouldBypassProxy and proxyUrlForTarget", () => {
  it("always bypasses loopback and private LAN addresses even without NO_PROXY", () => {
    for (const url of [
      "http://localhost:4317/api/health",
      "http://localhost.:4317/api/health",
      "http://sub.localhost:4317/",
      "http://sub.localhost.:4317/",
      "http://127.0.0.1:4317/",
      "ws://127.0.0.1:9000/control",
      "http://[::1]:4317/",
      "https://10.0.0.5:4318/",
      "https://172.16.10.2:4318/",
      "https://172.31.255.1:4318/",
      "https://192.168.1.42:4318/",
      "http://169.254.10.1/",
      "https://[fd12:3456:789a::1]:4318/",
      "https://[fe80::1]:4318/",
    ]) {
      expect(shouldBypassProxy(url), url).toBe(true);
    }
    expect(shouldBypassProxy("https://172.32.0.1/")).toBe(false);
    expect(shouldBypassProxy("wss://relay.example.com/v1/control")).toBe(false);
  });

  it("matches NO_PROXY CIDR, wildcard domains, wildcard IPs, <local>, and host:port", () => {
    const noProxy = "*.local,.corp.example,100.64.0.0/10,203.0.113.*,api.skip.test:8443,<local>";
    expect(shouldBypassProxy("https://printer.local/status", noProxy)).toBe(true);
    expect(shouldBypassProxy("https://git.corp.example/repo", noProxy)).toBe(true);
    expect(shouldBypassProxy("https://corp.example/", noProxy)).toBe(true);
    expect(shouldBypassProxy("https://evilcorp.example/", noProxy)).toBe(false);
    expect(shouldBypassProxy("https://100.100.1.2/", noProxy)).toBe(true);
    expect(shouldBypassProxy("https://203.0.113.42/", noProxy)).toBe(true);
    expect(shouldBypassProxy("https://203.0.114.42/", noProxy)).toBe(false);
    expect(shouldBypassProxy("https://api.skip.test:8443/v1", noProxy)).toBe(true);
    expect(shouldBypassProxy("https://api.skip.test:443/v1", noProxy)).toBe(false);
    expect(shouldBypassProxy("http://intranet/dashboard", noProxy)).toBe(true);
    expect(shouldBypassProxy("https://open.feishu.cn/open-apis/bot/v3/info", noProxy)).toBe(false);
  });

  it("selects protocol-matched proxy URL and builds child env vars", () => {
    const config = {
      httpProxy: "http://127.0.0.1:8080",
      httpsProxy: "http://127.0.0.1:8443",
      noProxy: "localhost,127.0.0.1,::1,*.local",
      source: "system" as const,
    };
    expect(proxyUrlForTarget("http://example.com/a", config)).toBe("http://127.0.0.1:8080");
    expect(proxyUrlForTarget("ws://example.com/ws", config)).toBe("http://127.0.0.1:8080");
    expect(proxyUrlForTarget("https://example.com/a", config)).toBe("http://127.0.0.1:8443");
    expect(proxyUrlForTarget("wss://example.com/ws", config)).toBe("http://127.0.0.1:8443");
    expect(proxyUrlForTarget("wss://127.0.0.1:9000/ws", config)).toBeNull();
    expect(proxyUrlForTarget("https://foo.local/", config)).toBeNull();
    expect(proxyEnvVarsForConfig(config)).toEqual({
      HTTP_PROXY: "http://127.0.0.1:8080",
      HTTPS_PROXY: "http://127.0.0.1:8443",
      NO_PROXY: "localhost,127.0.0.1,::1,*.local",
    });
    expect(proxyEnvVarsForConfig({ httpProxy: "http://127.0.0.1:8080", source: "env" })).toEqual({
      HTTP_PROXY: "http://127.0.0.1:8080",
      NO_PROXY: "localhost,127.0.0.1,::1",
    });
    expect(proxyEnvVarsForConfig({ httpsProxy: "http://127.0.0.1:8443", noProxy: "corp.internal", source: "system" })).toEqual({
      HTTPS_PROXY: "http://127.0.0.1:8443",
      NO_PROXY: "corp.internal,localhost,127.0.0.1,::1",
    });
  });
});
