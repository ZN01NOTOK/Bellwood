import { execFileSync, spawnSync } from "node:child_process";
import { isIP } from "node:net";
import { SYSTEM_PROXY_PROBE_TIMEOUT_MS } from "../../shared/limits.ts";

type ProxySource = "env" | "system" | "none";

export interface ResolvedProxyConfig {
  readonly httpProxy?: string;
  readonly httpsProxy?: string;
  readonly noProxy?: string;
  readonly source: ProxySource;
}

export interface SystemProxyReadOptions {
  platform?: NodeJS.Platform;
  readMacProxy?: () => string | null;
  readWinProxy?: () => string | null;
}

interface SystemProxyResolution {
  readonly config: ResolvedProxyConfig;
  readonly probeFailed: boolean;
}

const DEFAULT_LOCAL_BYPASS = ["localhost", "127.0.0.1", "::1"] as const;
const WIN_INTERNET_SETTINGS_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";

function normalizeProxyUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//u.exec(trimmed);
  if (schemeMatch !== null) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (scheme !== "http" && scheme !== "https") return undefined;
  }
  const candidate = schemeMatch !== null ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) return undefined;
    return parsed.pathname === "/" && !parsed.search && !parsed.hash ? parsed.href.slice(0, -1) : parsed.href;
  } catch {
    return undefined;
  }
}

function formatHostPortProxy(hostRaw: string | undefined, portRaw: string | undefined): string | undefined {
  const host = hostRaw?.trim();
  if (!host) return undefined;
  if (/^https?:\/\//iu.test(host)) return normalizeProxyUrl(host);
  const portNum = portRaw !== undefined && portRaw.trim() !== "" ? Number(portRaw.trim()) : undefined;
  if (portNum !== undefined && (!Number.isInteger(portNum) || portNum < 1 || portNum > 65_535)) return undefined;
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return normalizeProxyUrl(portNum === undefined ? formattedHost : `${formattedHost}:${portNum}`);
}

function joinUniqueEntries(entries: readonly string[]): string | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of entries) {
    const entry = raw.trim();
    if (!entry) continue;
    const key = entry.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out.length > 0 ? out.join(",") : undefined;
}

function lookupEnv(
  env: Readonly<Record<string, string | undefined>>,
  names: readonly string[],
  caseInsensitive: boolean,
): string | undefined {
  for (const name of names) {
    const direct = env[name];
    if (direct !== undefined && direct.trim() !== "") return direct.trim();
  }
  if (!caseInsensitive) return undefined;
  const lowerNames = new Set(names.map((n) => n.toLowerCase()));
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && value.trim() !== "" && lowerNames.has(key.toLowerCase())) return value.trim();
  }
  return undefined;
}

export function parseMacScutilProxy(stdout: string): Omit<ResolvedProxyConfig, "source"> | null {
  const scalars = new Map<string, string>();
  const exceptions: string[] = [];
  let inExceptions = false;

  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (inExceptions) {
      if (line === "}") {
        inExceptions = false;
        continue;
      }
      const item = /^\d+\s*:\s*(.+)$/u.exec(line);
      if (item?.[1]) exceptions.push(item[1].trim());
      continue;
    }
    if (/^ExceptionsList\s*:\s*<array>\s*\{$/u.test(line)) {
      inExceptions = true;
      continue;
    }
    const kv = /^([A-Za-z0-9_]+)\s*:\s*(.+)$/u.exec(line);
    if (kv?.[1] && kv[2] && !kv[2].startsWith("<")) {
      scalars.set(kv[1], kv[2].trim());
    }
  }

  const httpProxy = scalars.get("HTTPEnable") === "1"
    ? formatHostPortProxy(scalars.get("HTTPProxy"), scalars.get("HTTPPort"))
    : undefined;
  const httpsProxy = scalars.get("HTTPSEnable") === "1"
    ? formatHostPortProxy(scalars.get("HTTPSProxy"), scalars.get("HTTPSPort"))
    : undefined;
  if (!httpProxy && !httpsProxy) return null;

  if (scalars.get("ExcludeSimpleHostnames") === "1") exceptions.push("<local>");
  const noProxy = joinUniqueEntries(exceptions);
  return {
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
    ...(noProxy ? { noProxy } : {}),
  };
}

export function parseWindowsInternetSettings(stdout: string): Omit<ResolvedProxyConfig, "source"> | null {
  let enabled = false;
  let proxyServer: string | undefined;
  let proxyOverride: string | undefined;

  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    const enableMatch = /^ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)$/iu.exec(line);
    if (enableMatch?.[1]) {
      const value = enableMatch[1].toLowerCase().startsWith("0x")
        ? Number.parseInt(enableMatch[1], 16)
        : Number.parseInt(enableMatch[1], 10);
      enabled = value === 1;
      continue;
    }
    const serverMatch = /^ProxyServer\s+REG_(?:EXPAND_)?SZ\s+(.+)$/iu.exec(line);
    if (serverMatch?.[1]) {
      proxyServer = serverMatch[1].trim();
      continue;
    }
    const overrideMatch = /^ProxyOverride\s+REG_(?:EXPAND_)?SZ\s+(.+)$/iu.exec(line);
    if (overrideMatch?.[1]) {
      proxyOverride = overrideMatch[1].trim();
    }
  }

  if (!enabled || !proxyServer) return null;

  let httpProxy: string | undefined;
  let httpsProxy: string | undefined;
  if (proxyServer.includes("=")) {
    for (const part of proxyServer.split(";")) {
      const idx = part.indexOf("=");
      if (idx <= 0) continue;
      const scheme = part.slice(0, idx).trim().toLowerCase();
      const target = normalizeProxyUrl(part.slice(idx + 1).trim());
      if (!target) continue;
      if (scheme === "http") httpProxy = target;
      else if (scheme === "https") httpsProxy = target;
    }
  } else {
    const shared = normalizeProxyUrl(proxyServer);
    if (shared) {
      httpProxy = shared;
      httpsProxy = shared;
    }
  }
  if (!httpProxy && !httpsProxy) return null;

  const noProxy = proxyOverride ? joinUniqueEntries(proxyOverride.split(/[;,]/u)) : undefined;
  return {
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
    ...(noProxy ? { noProxy } : {}),
  };
}

export function resolveProxyFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): ResolvedProxyConfig | null {
  const ci = platform === "win32";
  const rawHttp = lookupEnv(env, ["HTTP_PROXY", "http_proxy"], ci);
  const rawHttps = lookupEnv(env, ["HTTPS_PROXY", "https_proxy"], ci);
  const rawAll = lookupEnv(env, ["ALL_PROXY", "all_proxy"], ci);
  if (!rawHttp && !rawHttps && !rawAll) return null;

  const fallback = normalizeProxyUrl(rawAll);
  const httpProxy = normalizeProxyUrl(rawHttp) ?? (rawHttp ? undefined : fallback);
  const httpsProxy = normalizeProxyUrl(rawHttps) ?? (rawHttps ? undefined : fallback);
  const noProxy = lookupEnv(env, ["NO_PROXY", "no_proxy"], ci);
  return {
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
    ...(noProxy ? { noProxy } : {}),
    source: "env",
  };
}

function defaultReadMacProxy(): string | null {
  try {
    return execFileSync("/usr/sbin/scutil", ["--proxy"], {
      encoding: "utf8",
      timeout: SYSTEM_PROXY_PROBE_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

function defaultReadWinProxy(): string | null {
  try {
    const res = spawnSync("reg.exe", ["query", WIN_INTERNET_SETTINGS_KEY], {
      encoding: "utf8",
      timeout: SYSTEM_PROXY_PROBE_TIMEOUT_MS,
      windowsHide: true,
      shell: false,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return res.status === 0 && typeof res.stdout === "string" ? res.stdout : null;
  } catch {
    return null;
  }
}

export function resolveSystemProxy(
  env: Readonly<Record<string, string | undefined>>,
  options: SystemProxyReadOptions = {},
): SystemProxyResolution {
  const platform = options.platform ?? process.platform;
  const fromEnv = resolveProxyFromEnv(env, platform);
  if (fromEnv !== null) return { config: fromEnv, probeFailed: false };

  const envNoProxy = lookupEnv(env, ["NO_PROXY", "no_proxy"], platform === "win32");
  const none: ResolvedProxyConfig = { ...(envNoProxy ? { noProxy: envNoProxy } : {}), source: "none" };
  if (platform !== "darwin" && platform !== "win32") return { config: none, probeFailed: false };

  const raw = platform === "darwin"
    ? (options.readMacProxy ?? defaultReadMacProxy)()
    : (options.readWinProxy ?? defaultReadWinProxy)();
  if (raw === null) return { config: none, probeFailed: true };

  const parsed = platform === "darwin" ? parseMacScutilProxy(raw) : parseWindowsInternetSettings(raw);
  if (parsed === null) return { config: none, probeFailed: false };

  const noProxy = envNoProxy ?? joinUniqueEntries([
    ...(parsed.noProxy ? parsed.noProxy.split(",") : []),
    ...DEFAULT_LOCAL_BYPASS,
  ]);
  return {
    config: {
      ...(parsed.httpProxy ? { httpProxy: parsed.httpProxy } : {}),
      ...(parsed.httpsProxy ? { httpsProxy: parsed.httpsProxy } : {}),
      ...(noProxy ? { noProxy } : {}),
      source: "system",
    },
    probeFailed: false,
  };
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

function ipv6ToBigInt(raw: string): bigint | null {
  let addr = raw.toLowerCase();
  if (addr.includes(".")) {
    const lastColon = addr.lastIndexOf(":");
    if (lastColon === -1) return null;
    const v4 = ipv4ToInt(addr.slice(lastColon + 1));
    if (v4 === null) return null;
    addr = `${addr.slice(0, lastColon)}:${((v4 >>> 16) & 0xffff).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  let result = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/u.test(g)) return null;
    result = (result << 16n) | BigInt(Number.parseInt(g, 16));
  }
  return result;
}

function isAlwaysDirectHost(host: string): boolean {
  const normalized = host.endsWith(".") ? host.slice(0, -1) : host;
  if (normalized === "localhost" || normalized.endsWith(".localhost")) return true;
  const bare = normalized.split("%", 1)[0]!;
  const family = isIP(bare);
  if (family === 4) {
    const v4 = ipv4ToInt(bare);
    if (v4 === null) return false;
    const a = (v4 >>> 24) & 0xff;
    const b = (v4 >>> 16) & 0xff;
    return a === 0 || a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (family === 6) {
    const v6 = ipv6ToBigInt(bare);
    if (v6 === null) return false;
    if (v6 === 0n || v6 === 1n) return true;
    // IPv4-mapped IPv6 (::ffff:0:0/96) follows IPv4 local/private rules.
    if ((v6 >> 32n) === 0xffffn) {
      const v4 = Number(v6 & 0xffffffffn);
      const a = (v4 >>> 24) & 0xff;
      const b = (v4 >>> 16) & 0xff;
      return a === 0 || a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
    }
    const top16 = Number((v6 >> 112n) & 0xffffn);
    return (top16 & 0xfe00) === 0xfc00 || (top16 & 0xffc0) === 0xfe80;
  }
  return false;
}

function matchCidr(host: string, pattern: string): boolean {
  const slash = pattern.indexOf("/");
  if (slash <= 0) return false;
  const net = pattern.slice(0, slash);
  const bits = Number(pattern.slice(slash + 1));
  if (!Number.isInteger(bits) || bits < 0) return false;
  const hostBare = host.split("%", 1)[0]!;
  const netFamily = isIP(net);
  if (netFamily === 4 && isIP(hostBare) === 4 && bits <= 32) {
    const h = ipv4ToInt(hostBare);
    const n = ipv4ToInt(net);
    if (h === null || n === null) return false;
    if (bits === 0) return true;
    const mask = (0xffffffff << (32 - bits)) >>> 0;
    return ((h & mask) >>> 0) === ((n & mask) >>> 0);
  }
  if (netFamily === 6 && isIP(hostBare) === 6 && bits <= 128) {
    const h = ipv6ToBigInt(hostBare);
    const n = ipv6ToBigInt(net);
    if (h === null || n === null) return false;
    if (bits === 0) return true;
    const shift = BigInt(128 - bits);
    return (h >> shift) === (n >> shift);
  }
  return false;
}

function splitRuleHostPort(rule: string): { host: string; port?: string } {
  if (rule.startsWith("[")) {
    const close = rule.indexOf("]");
    if (close !== -1) {
      const host = rule.slice(1, close);
      const rest = rule.slice(close + 1);
      return rest.startsWith(":") ? { host, port: rest.slice(1) } : { host };
    }
  }
  const firstColon = rule.indexOf(":");
  const lastColon = rule.lastIndexOf(":");
  if (firstColon !== -1 && firstColon === lastColon && /^\d+$/u.test(rule.slice(lastColon + 1))) {
    return { host: rule.slice(0, lastColon), port: rule.slice(lastColon + 1) };
  }
  return { host: rule };
}

function matchesNoProxyRule(host: string, port: string, rawRule: string): boolean {
  const rule = rawRule.trim().toLowerCase();
  if (!rule) return false;
  if (rule === "*") return true;
  if (rule === "<local>") return !host.includes(".") && isIP(host.split("%", 1)[0]!) !== 6;
  if (rule.includes("/")) return matchCidr(host, rule);

  const { host: ruleHost, port: rulePort } = splitRuleHostPort(rule);
  if (rulePort !== undefined && rulePort !== port) return false;
  if (!ruleHost) return false;

  if (ruleHost.endsWith(".*")) {
    const prefix = ruleHost.slice(0, -1);
    return host.startsWith(prefix);
  }
  if (ruleHost.startsWith("*.")) {
    const suffix = ruleHost.slice(2);
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  if (ruleHost.startsWith(".")) {
    const suffix = ruleHost.slice(1);
    return host === suffix || host.endsWith(ruleHost);
  }
  return host === ruleHost || host.endsWith(`.${ruleHost}`);
}

export function shouldBypassProxy(target: string | URL, noProxy?: string): boolean {
  let parsed: URL;
  try {
    parsed = target instanceof URL ? target : new URL(target);
  } catch {
    return true;
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, "").replace(/\.$/u, "");
  if (!host || isAlwaysDirectHost(host)) return true;
  if (!noProxy) return false;
  const defaultPort = parsed.protocol === "https:" || parsed.protocol === "wss:" ? "443" : "80";
  const port = parsed.port || defaultPort;
  for (const rawRule of noProxy.split(/[;,]/u)) {
    if (matchesNoProxyRule(host, port, rawRule)) return true;
  }
  return false;
}

export function proxyUrlForTarget(target: string | URL, config: ResolvedProxyConfig): string | null {
  if (config.source === "none") return null;
  let parsed: URL;
  try {
    parsed = target instanceof URL ? target : new URL(target);
  } catch {
    return null;
  }
  if (shouldBypassProxy(parsed, config.noProxy)) return null;
  if (parsed.protocol === "https:" || parsed.protocol === "wss:") return config.httpsProxy ?? null;
  if (parsed.protocol === "http:" || parsed.protocol === "ws:") return config.httpProxy ?? null;
  return null;
}

export function ensureLoopbackNoProxy(noProxy: string | undefined): string {
  const existing = noProxy ? noProxy.split(/[;,]/u) : [];
  return joinUniqueEntries([...existing, ...DEFAULT_LOCAL_BYPASS])!;
}

export function proxyEnvVarsForConfig(config: ResolvedProxyConfig): Record<string, string> {
  if (config.source === "none") return {};
  const out: Record<string, string> = {};
  if (config.httpProxy) out.HTTP_PROXY = config.httpProxy;
  if (config.httpsProxy) out.HTTPS_PROXY = config.httpsProxy;
  if (config.httpProxy || config.httpsProxy) out.NO_PROXY = ensureLoopbackNoProxy(config.noProxy);
  return out;
}
