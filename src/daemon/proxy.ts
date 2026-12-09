import {
  Agent as HttpAgent,
  request as httpRequest,
  type AgentOptions as HttpAgentOptions,
  type ClientRequest,
  type ClientRequestArgs,
  type IncomingMessage,
} from "node:http";
import {
  Agent as HttpsAgent,
  request as httpsRequest,
  type AgentOptions as HttpsAgentOptions,
} from "node:https";
import { Readable, type Duplex } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import {
  PROXY_FETCH_MAX_REDIRECTS,
  SYSTEM_PROXY_CACHE_TTL_MS,
  SYSTEM_PROXY_RETRY_MS,
} from "../shared/limits.ts";
import {
  proxyEnvVarsForConfig,
  proxyUrlForTarget,
  resolveSystemProxy,
  type ResolvedProxyConfig,
  type SystemProxyReadOptions,
} from "./platform/index.ts";

type HttpAgentWithProxyEnv = HttpAgentOptions & { proxyEnv?: Record<string, string | undefined> };
type HttpsAgentWithProxyEnv = HttpsAgentOptions & { proxyEnv?: Record<string, string | undefined> };

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

export interface DaemonProxyOptions extends SystemProxyReadOptions {
  baseEnv: Readonly<Record<string, string | undefined>>;
  baseFetch?: typeof fetch;
  now?: () => number;
  cacheTtlMs?: number;
  retryMs?: number;
}

export interface DaemonProxyManager {
  getConfig(opts?: { force?: boolean }): ResolvedProxyConfig;
  proxyUrlFor(target: string | URL, opts?: { force?: boolean }): string | null;
  agentFor(target: string | URL, opts?: { force?: boolean }): HttpAgent | HttpsAgent | undefined;
  wsAgentFor(target: string | URL, opts?: { force?: boolean }): HttpAgent | HttpsAgent | undefined;
  createWebSocketAgent(opts?: { refreshOnConnect?: boolean }): HttpAgent;
  fetch: typeof fetch;
  childProxyEnv(): Record<string, string>;
  formatSummary(): string | null;
  close(): void;
}

function proxyAuthHeader(proxy: URL): string | undefined {
  if (!proxy.username && !proxy.password) return undefined;
  const user = decodeURIComponent(proxy.username);
  const pass = decodeURIComponent(proxy.password);
  return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
}

/** Tunnels plain ws:// WebSockets through an HTTP CONNECT proxy while keeping relative request paths intact. */
class HttpConnectAgent extends HttpAgent {
  readonly #proxy: URL;
  readonly #authHeader: string | undefined;

  constructor(proxyUrl: string) {
    super({ keepAlive: false });
    this.#proxy = new URL(proxyUrl);
    this.#authHeader = proxyAuthHeader(this.#proxy);
  }

  override createConnection(
    options: ClientRequestArgs,
    callback?: (error: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const rawHost = options.hostname ?? options.host ?? "localhost";
    const host = rawHost.includes(":") && !rawHost.startsWith("[") ? `[${rawHost}]` : rawHost;
    const port = options.port ?? 80;
    const authority = `${host}:${port}`;
    const headers: Record<string, string> = { host: authority };
    if (this.#authHeader) headers["proxy-authorization"] = this.#authHeader;
    const reqFn = this.#proxy.protocol === "https:" ? httpsRequest : httpRequest;
    const req = reqFn({
      hostname: this.#proxy.hostname.replace(/^\[|\]$/gu, ""),
      port: this.#proxy.port || (this.#proxy.protocol === "https:" ? 443 : 80),
      method: "CONNECT",
      path: authority,
      headers,
      agent: false,
    });
    let settled = false;
    const done = (error: Error | null, socket?: Duplex) => {
      if (settled) return;
      settled = true;
      callback?.(error, socket as Duplex);
    };
    req.once("connect", (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        done(new Error(`Proxy CONNECT ${authority} failed with HTTP ${res.statusCode ?? 0}`));
        return;
      }
      if (head.length > 0) socket.unshift(head);
      done(null, socket);
    });
    req.once("error", (error) => done(error));
    req.end();
    return undefined;
  }
}

const DIRECT_WS_HTTP_AGENT = new HttpAgent({ keepAlive: false });
const DIRECT_WS_HTTPS_AGENT = new HttpsAgent({ keepAlive: false });

/** Protocol-agnostic Agent that re-evaluates the current proxy config on every WebSocket connect/reconnect. */
class DynamicProxyAgent extends HttpAgent {
  readonly #resolve: (url: string) => HttpAgent | HttpsAgent | undefined;

  constructor(resolve: (url: string) => HttpAgent | HttpsAgent | undefined) {
    super({ keepAlive: false });
    // Clearing protocol lets Node's ClientRequest pass both http: (ws:) and https: (wss:) requests through this agent.
    (this as unknown as { protocol: string | undefined }).protocol = undefined;
    this.#resolve = resolve;
  }

  addRequest(req: ClientRequest, options: { protocol?: string; hostname?: string; host?: string; port?: number | string }): void {
    const protocol = options.protocol ?? req.protocol ?? "http:";
    const rawHost = options.hostname ?? options.host ?? "localhost";
    const host = rawHost.includes(":") && !rawHost.startsWith("[") ? `[${rawHost}]` : rawHost;
    const port = options.port ? `:${options.port}` : "";
    const url = `${protocol}//${host}${port}${req.path || "/"}`;
    // WebSocket upgrades never return sockets to an HTTP pool, so direct fallback must not reuse keep-alive HTTP sockets.
    const delegate = this.#resolve(url) ?? (protocol === "https:" ? DIRECT_WS_HTTPS_AGENT : DIRECT_WS_HTTP_AGENT);
    (delegate as unknown as { addRequest(r: ClientRequest, o: unknown): void }).addRequest(req, options);
  }
}

function extractRawUrl(input: string | URL | Request): string | URL {
  if (typeof input === "string" || input instanceof URL) return input;
  return input.url;
}

function responseHeadersOf(raw: IncomingMessage["headers"], stripEncoding: boolean): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (stripEncoding && (lower === "content-encoding" || lower === "content-length")) continue;
    if (typeof value === "string") headers.set(key, value);
    else for (const item of value) headers.append(key, item);
  }
  return headers;
}

function wrapDecodedStream(res: IncomingMessage): { stream: Readable; decoded: boolean } {
  const encoding = (res.headers["content-encoding"] ?? "").split(",")[0]?.trim().toLowerCase();
  if (encoding === "gzip" || encoding === "x-gzip") return { stream: res.pipe(createGunzip()), decoded: true };
  if (encoding === "deflate") return { stream: res.pipe(createInflate()), decoded: true };
  if (encoding === "br") return { stream: res.pipe(createBrotliDecompress()), decoded: true };
  return { stream: res, decoded: false };
}

async function prepareBody(
  body: RequestInit["body"] | null | undefined,
  headers: Headers,
): Promise<Uint8Array | Readable | null> {
  if (body === undefined || body === null) return null;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof URLSearchParams) {
    if (!headers.has("content-type")) headers.set("content-type", "application/x-www-form-urlencoded;charset=UTF-8");
    return Buffer.from(body.toString(), "utf8");
  }
  if (body instanceof ReadableStream) return Readable.fromWeb(body as NodeReadableStream);
  const encoded = new Response(body);
  const contentType = encoded.headers.get("content-type");
  if (contentType && !headers.has("content-type")) headers.set("content-type", contentType);
  return new Uint8Array(await encoded.arrayBuffer());
}

function sendViaAgent(
  url: URL,
  agent: HttpAgent | HttpsAgent,
  method: string,
  headers: Headers,
  body: Uint8Array | Readable | null,
  signal: AbortSignal | undefined,
): Promise<IncomingMessage> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise<IncomingMessage>((resolve, reject) => {
    let settled = false;
    let req: ClientRequest | undefined;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      finish();
    };
    const onAbort = () => {
      req?.destroy();
      settle(() => reject(signal!.reason));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const headerRecord: Record<string, string> = {};
    for (const [k, v] of headers.entries()) headerRecord[k] = v;
    if (body instanceof Uint8Array && !headers.has("content-length")) {
      headerRecord["content-length"] = String(body.byteLength);
    }
    const reqFn = url.protocol === "https:" ? httpsRequest : httpRequest;
    req = reqFn(url, { method, headers: headerRecord, agent, ...(signal ? { signal } : {}) }, (res) => {
      settle(() => resolve(res));
    });
    req.on("error", (error) => settle(() => reject(error)));
    if (body === null) {
      req.end();
    } else if (body instanceof Uint8Array) {
      req.end(body);
    } else {
      body.on("error", (error) => req!.destroy(error));
      body.pipe(req);
    }
  });
}

function createProxyFetch(
  agentFor: (target: string | URL) => HttpAgent | HttpsAgent | undefined,
  baseFetch: typeof fetch,
): typeof fetch {
  return async function proxyFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const firstUrl = extractRawUrl(input);
    const firstAgent = agentFor(firstUrl);
    if (firstAgent === undefined) return baseFetch(input, init);

    const request = input instanceof Request ? input : null;
    let currentUrl = new URL(typeof firstUrl === "string" ? firstUrl : firstUrl.href);
    let method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    const headers = new Headers(request?.headers);
    if (init?.headers) {
      for (const [k, v] of new Headers(init.headers).entries()) headers.set(k, v);
    }
    const redirectMode: NonNullable<RequestInit["redirect"]> = init?.redirect ?? request?.redirect ?? "follow";
    const signal = init?.signal ?? request?.signal ?? undefined;
    let bodyPayload = await prepareBody(init?.body !== undefined ? init.body : request?.body, headers);

    for (let redirects = 0; ; redirects++) {
      const agent = redirects === 0 ? firstAgent : agentFor(currentUrl);
      if (agent === undefined) {
        const directInit: RequestInit = { method, headers, redirect: redirectMode, ...(signal ? { signal } : {}) };
        if (bodyPayload instanceof Uint8Array) directInit.body = Buffer.from(bodyPayload);
        return baseFetch(currentUrl, directInit);
      }
      const res = await sendViaAgent(currentUrl, agent, method, headers, bodyPayload, signal);
      const status = res.statusCode ?? 502;
      const location = res.headers.location;
      if (REDIRECT_STATUSES.has(status) && typeof location === "string" && location !== "") {
        if (redirectMode === "error") {
          res.resume();
          throw new TypeError("redirect mode is set to error");
        }
        if (redirectMode === "manual") {
          res.resume();
          return new Response(null, { status, statusText: res.statusMessage ?? "", headers: responseHeadersOf(res.headers, false) });
        }
        res.resume();
        if (redirects >= PROXY_FETCH_MAX_REDIRECTS) throw new TypeError("redirect count exceeded");
        const nextUrl = new URL(location, currentUrl);
        if (nextUrl.origin !== currentUrl.origin) {
          headers.delete("authorization");
          headers.delete("cookie");
        }
        if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
          method = "GET";
          bodyPayload = null;
          headers.delete("content-length");
          headers.delete("content-type");
        }
        currentUrl = nextUrl;
        continue;
      }
      if (NULL_BODY_STATUSES.has(status) || method === "HEAD") {
        res.resume();
        return new Response(null, { status, statusText: res.statusMessage ?? "", headers: responseHeadersOf(res.headers, false) });
      }
      const { stream, decoded } = wrapDecodedStream(res);
      return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
        status,
        statusText: res.statusMessage ?? "",
        headers: responseHeadersOf(res.headers, decoded),
      });
    }
  };
}

function redactProxyHost(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return rawUrl;
  }
}

export function createDaemonProxy(options: DaemonProxyOptions): DaemonProxyManager {
  const now = options.now ?? Date.now;
  const cacheTtlMs = options.cacheTtlMs ?? SYSTEM_PROXY_CACHE_TTL_MS;
  const retryMs = options.retryMs ?? SYSTEM_PROXY_RETRY_MS;
  const baseFetch = options.baseFetch ?? savedBaseFetch ?? globalThis.fetch;
  const readOpts: SystemProxyReadOptions = {
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.readMacProxy !== undefined ? { readMacProxy: options.readMacProxy } : {}),
    ...(options.readWinProxy !== undefined ? { readWinProxy: options.readWinProxy } : {}),
  };

  let cached: { config: ResolvedProxyConfig; expiresAt: number } | null = null;
  let cachedHttp: { url: string; agent: HttpAgent } | null = null;
  let cachedHttps: { url: string; agent: HttpsAgent } | null = null;
  let cachedWsHttps: { url: string; agent: HttpsAgent } | null = null;
  let cachedWsConnect: { url: string; agent: HttpConnectAgent } | null = null;
  const dynamicAgents = new Set<DynamicProxyAgent>();

  const dropStaleAgents = (next: ResolvedProxyConfig) => {
    if (cachedHttp && cachedHttp.url !== next.httpProxy) {
      cachedHttp.agent.destroy();
      cachedHttp = null;
    }
    if (cachedHttps && cachedHttps.url !== next.httpsProxy) {
      cachedHttps.agent.destroy();
      cachedHttps = null;
    }
    if (cachedWsHttps && cachedWsHttps.url !== next.httpsProxy) {
      cachedWsHttps.agent.destroy();
      cachedWsHttps = null;
    }
    if (cachedWsConnect && cachedWsConnect.url !== next.httpProxy) {
      cachedWsConnect.agent.destroy();
      cachedWsConnect = null;
    }
  };

  const getConfig = (opts?: { force?: boolean }): ResolvedProxyConfig => {
    const t = now();
    if (!opts?.force && cached !== null && t < cached.expiresAt) return cached.config;
    const { config, probeFailed } = resolveSystemProxy(options.baseEnv, readOpts);
    dropStaleAgents(config);
    cached = {
      config,
      expiresAt: t + (probeFailed ? retryMs : cacheTtlMs),
    };
    return config;
  };

  const proxyUrlFor = (target: string | URL, opts?: { force?: boolean }): string | null =>
    proxyUrlForTarget(target, getConfig(opts));

  const httpAgentForUrl = (proxyUrl: string): HttpAgent => {
    if (cachedHttp?.url === proxyUrl) return cachedHttp.agent;
    cachedHttp?.agent.destroy();
    const agent = new HttpAgent({ keepAlive: true, proxyEnv: { HTTP_PROXY: proxyUrl } } as HttpAgentWithProxyEnv);
    cachedHttp = { url: proxyUrl, agent };
    return agent;
  };

  const httpsAgentForUrl = (proxyUrl: string): HttpsAgent => {
    if (cachedHttps?.url === proxyUrl) return cachedHttps.agent;
    cachedHttps?.agent.destroy();
    const agent = new HttpsAgent({ keepAlive: true, proxyEnv: { HTTPS_PROXY: proxyUrl } } as HttpsAgentWithProxyEnv);
    cachedHttps = { url: proxyUrl, agent };
    return agent;
  };

  const wsHttpsAgentForUrl = (proxyUrl: string): HttpsAgent => {
    if (cachedWsHttps?.url === proxyUrl) return cachedWsHttps.agent;
    cachedWsHttps?.agent.destroy();
    const agent = new HttpsAgent({ keepAlive: false, proxyEnv: { HTTPS_PROXY: proxyUrl } } as HttpsAgentWithProxyEnv);
    cachedWsHttps = { url: proxyUrl, agent };
    return agent;
  };

  const wsConnectAgentForUrl = (proxyUrl: string): HttpConnectAgent => {
    if (cachedWsConnect?.url === proxyUrl) return cachedWsConnect.agent;
    cachedWsConnect?.agent.destroy();
    const agent = new HttpConnectAgent(proxyUrl);
    cachedWsConnect = { url: proxyUrl, agent };
    return agent;
  };

  const resolveProtocol = (target: string | URL): "http:" | "https:" | null => {
    try {
      const protocol = (target instanceof URL ? target : new URL(target)).protocol;
      if (protocol === "https:" || protocol === "wss:") return "https:";
      if (protocol === "http:" || protocol === "ws:") return "http:";
      return null;
    } catch {
      return null;
    }
  };

  const agentFor = (target: string | URL, opts?: { force?: boolean }): HttpAgent | HttpsAgent | undefined => {
    const proxyUrl = proxyUrlFor(target, opts);
    if (proxyUrl === null) return undefined;
    const proto = resolveProtocol(target);
    if (proto === "https:") return httpsAgentForUrl(proxyUrl);
    if (proto === "http:") return httpAgentForUrl(proxyUrl);
    return undefined;
  };

  const wsAgentFor = (target: string | URL, opts?: { force?: boolean }): HttpAgent | HttpsAgent | undefined => {
    const proxyUrl = proxyUrlFor(target, opts);
    if (proxyUrl === null) return undefined;
    const proto = resolveProtocol(target);
    if (proto === "https:") return wsHttpsAgentForUrl(proxyUrl);
    if (proto === "http:") return wsConnectAgentForUrl(proxyUrl);
    return undefined;
  };

  const proxyFetch = createProxyFetch((target) => agentFor(target), baseFetch);

  return {
    getConfig,
    proxyUrlFor,
    agentFor,
    wsAgentFor,
    createWebSocketAgent(opts) {
      const agent = new DynamicProxyAgent((url) => wsAgentFor(url, { force: opts?.refreshOnConnect === true }));
      dynamicAgents.add(agent);
      return agent;
    },
    fetch: proxyFetch,
    childProxyEnv: () => proxyEnvVarsForConfig(getConfig()),
    formatSummary() {
      const cfg = getConfig();
      if (cfg.source === "none") return null;
      const parts: string[] = [];
      if (cfg.httpsProxy) parts.push(`HTTPS=${redactProxyHost(cfg.httpsProxy)}`);
      if (cfg.httpProxy && cfg.httpProxy !== cfg.httpsProxy) parts.push(`HTTP=${redactProxyHost(cfg.httpProxy)}`);
      return parts.length > 0 ? `${cfg.source === "env" ? "env" : "system"} (${parts.join(", ")})` : null;
    },
    close() {
      cached = null;
      cachedHttp?.agent.destroy();
      cachedHttp = null;
      cachedHttps?.agent.destroy();
      cachedHttps = null;
      cachedWsHttps?.agent.destroy();
      cachedWsHttps = null;
      cachedWsConnect?.agent.destroy();
      cachedWsConnect = null;
      for (const agent of dynamicAgents) agent.destroy();
      dynamicAgents.clear();
    },
  };
}

const activeStack: DaemonProxyManager[] = [];
let savedBaseFetch: typeof fetch | null = null;

export function getActiveDaemonProxy(): DaemonProxyManager | null {
  return activeStack.length > 0 ? activeStack[activeStack.length - 1]! : null;
}

export function getActiveProxyAgent(
  target: string | URL,
  opts?: { force?: boolean },
): HttpAgent | HttpsAgent | undefined {
  return getActiveDaemonProxy()?.agentFor(target, opts);
}

export function getActiveWebSocketProxyAgent(
  target: string | URL,
  opts?: { force?: boolean },
): HttpAgent | HttpsAgent | undefined {
  return getActiveDaemonProxy()?.wsAgentFor(target, opts);
}

export function createActiveWebSocketAgent(opts?: { refreshOnConnect?: boolean }): HttpAgent {
  return new DynamicProxyAgent((url) => getActiveWebSocketProxyAgent(url, { force: opts?.refreshOnConnect === true }));
}

export function getActiveChildProxyEnv(): Record<string, string> {
  return getActiveDaemonProxy()?.childProxyEnv() ?? {};
}

export function installDaemonProxy(manager: DaemonProxyManager): () => void {
  if (activeStack.length === 0) {
    savedBaseFetch = globalThis.fetch;
    globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
      const current = getActiveDaemonProxy();
      return current ? current.fetch(input, init) : savedBaseFetch!(input, init);
    };
  }
  activeStack.push(manager);
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    const idx = activeStack.lastIndexOf(manager);
    if (idx !== -1) activeStack.splice(idx, 1);
    manager.close();
    if (activeStack.length === 0 && savedBaseFetch !== null) {
      globalThis.fetch = savedBaseFetch;
      savedBaseFetch = null;
    }
  };
}
