import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { connect as netConnect, type AddressInfo } from "node:net";
import { createBrotliCompress, createDeflate, createGzip, gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { SYSTEM_PROXY_CACHE_TTL_MS, SYSTEM_PROXY_RETRY_MS } from "../shared/limits.ts";
import {
  createDaemonProxy,
  getActiveDaemonProxy,
  installDaemonProxy,
} from "./proxy.ts";

type Cleanup = (fn: () => Promise<void> | void) => void;

async function startHttpServer(
  cleanup: Cleanup,
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ port: number; server: ReturnType<typeof createServer> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  return { port: (server.address() as AddressInfo).port, server };
}

async function startConnectProxy(
  cleanup: Cleanup,
  targetPortOf: (authority: string) => number,
): Promise<{ port: number; httpUrls: string[]; connects: string[] }> {
  const httpUrls: string[] = [];
  const connects: string[] = [];
  const server = createServer((req, res) => {
    httpUrls.push(req.url ?? "");
    const targetUrl = new URL(req.url ?? "http://example.invalid/");
    if (targetUrl.pathname === "/redirect") {
      res.writeHead(302, { location: "http://external.test/final" });
      res.end();
      return;
    }
    if (targetUrl.pathname === "/gzip") {
      res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
      res.end(gzipSync(Buffer.from("compressed-payload")));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ proxied: true, path: targetUrl.pathname }));
  });
  server.on("connect", (req, clientSocket, head) => {
    const authority = req.url ?? "";
    connects.push(authority);
    const upstream = netConnect(targetPortOf(authority), "127.0.0.1", () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  return { port: (server.address() as AddressInfo).port, httpUrls, connects };
}

describe("createDaemonProxy caching and invalidation", () => {
  it("caches resolved system proxy for TTL and refreshes after expiry or force", () => {
    let nowMs = 1_000;
    let port = 7897;
    const readMacProxy = vi.fn(() => `HTTPEnable : 1\nHTTPProxy : 127.0.0.1\nHTTPPort : ${port}\nHTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : ${port}\n`);
    const manager = createDaemonProxy({
      baseEnv: {},
      platform: "darwin",
      readMacProxy,
      now: () => nowMs,
    });
    try {
      expect(manager.getConfig().httpsProxy).toBe("http://127.0.0.1:7897");
      expect(readMacProxy).toHaveBeenCalledTimes(1);

      // Inside TTL: cached.
      nowMs += SYSTEM_PROXY_CACHE_TTL_MS - 1;
      port = 7898;
      expect(manager.getConfig().httpsProxy).toBe("http://127.0.0.1:7897");
      expect(readMacProxy).toHaveBeenCalledTimes(1);

      // Force refresh picks up port change immediately even inside TTL.
      expect(manager.getConfig({ force: true }).httpsProxy).toBe("http://127.0.0.1:7898");
      expect(readMacProxy).toHaveBeenCalledTimes(2);

      // After TTL expires, picks up proxy disable.
      readMacProxy.mockReturnValue("HTTPEnable : 0\nHTTPSEnable : 0\n");
      nowMs += SYSTEM_PROXY_CACHE_TTL_MS;
      expect(manager.getConfig()).toEqual({ source: "none" });
      expect(readMacProxy).toHaveBeenCalledTimes(3);
    } finally {
      manager.close();
    }
  });

  it("uses short retry backoff when OS proxy probe fails", () => {
    let nowMs = 10_000;
    const readMacProxy = vi
      .fn<() => string | null>()
      .mockReturnValueOnce(null)
      .mockReturnValueOnce("HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 7897\n");
    const manager = createDaemonProxy({
      baseEnv: {},
      platform: "darwin",
      readMacProxy,
      now: () => nowMs,
    });
    try {
      expect(manager.getConfig()).toEqual({ source: "none" });
      expect(readMacProxy).toHaveBeenCalledTimes(1);

      nowMs += SYSTEM_PROXY_RETRY_MS - 1;
      expect(manager.getConfig()).toEqual({ source: "none" });
      expect(readMacProxy).toHaveBeenCalledTimes(1);

      nowMs += 1;
      expect(manager.getConfig().httpsProxy).toBe("http://127.0.0.1:7897");
      expect(readMacProxy).toHaveBeenCalledTimes(2);
    } finally {
      manager.close();
    }
  });
});

describe("createDaemonProxy fetch and WebSocket routing", () => {
  it("routes external HTTP fetch via proxy (including redirects and gzip) while bypassing loopback", async ({ onTestFinished }) => {
    const directHits: string[] = [];
    const direct = await startHttpServer(onTestFinished, (req, res) => {
      directHits.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("direct-ok");
    });
    const proxy = await startConnectProxy(onTestFinished, () => direct.port);
    const manager = createDaemonProxy({
      baseEnv: { HTTP_PROXY: `http://127.0.0.1:${proxy.port}`, HTTPS_PROXY: `http://127.0.0.1:${proxy.port}` },
    });
    onTestFinished(() => manager.close());

    // Loopback bypasses proxy.
    const localRes = await manager.fetch(`http://127.0.0.1:${direct.port}/local`);
    expect(await localRes.text()).toBe("direct-ok");
    expect(directHits).toEqual(["/local"]);
    expect(proxy.httpUrls).toEqual([]);

    // External goes through proxy.
    const extRes = await manager.fetch("http://external.test/hello");
    expect(await extRes.json()).toEqual({ proxied: true, path: "/hello" });
    expect(proxy.httpUrls).toContain("http://external.test/hello");

    // Redirect follow, manual, and error.
    const followed = await manager.fetch("http://external.test/redirect");
    expect(await followed.json()).toEqual({ proxied: true, path: "/final" });
    const manual = await manager.fetch("http://external.test/redirect", { redirect: "manual" });
    expect(manual.status).toBe(302);
    await expect(manager.fetch("http://external.test/redirect", { redirect: "error" })).rejects.toThrow();

    // Gzip response is decompressed transparently.
    const gz = await manager.fetch("http://external.test/gzip");
    expect(await gz.text()).toBe("compressed-payload");
  });

  it("tunnels ws:// through CONNECT proxy, bypasses loopback, and follows proxy port updates", async ({ onTestFinished }) => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    wss.on("connection", (socket) => {
      socket.send("ws-ok");
      socket.close();
    });
    onTestFinished(() => {
      for (const s of wss.clients) s.terminate();
      wss.close();
    });
    const wsPort = (wss.address() as AddressInfo).port;
    const proxyA = await startConnectProxy(onTestFinished, () => wsPort);
    const proxyB = await startConnectProxy(onTestFinished, () => wsPort);

    let activePort = proxyA.port;
    const manager = createDaemonProxy({
      baseEnv: {},
      platform: "darwin",
      readMacProxy: () => `HTTPEnable : 1\nHTTPProxy : 127.0.0.1\nHTTPPort : ${activePort}\n`,
    });
    onTestFinished(() => manager.close());

    const agent = manager.createWebSocketAgent({ refreshOnConnect: true });
    const openAndRead = (url: string) =>
      new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(url, { agent, handshakeTimeout: 3_000 });
        ws.once("message", (d) => resolve(d.toString("utf8")));
        ws.once("error", reject);
      });

    // External ws:// goes through proxyA via CONNECT.
    expect(await openAndRead("ws://relay.test:80/v1/control")).toBe("ws-ok");
    expect(proxyA.connects).toEqual(["relay.test:80"]);

    // Loopback ws:// bypasses proxy completely.
    expect(await openAndRead(`ws://127.0.0.1:${wsPort}/v1/control`)).toBe("ws-ok");
    expect(proxyA.connects).toHaveLength(1);

    // After switching system proxy port, the next WebSocket connect uses proxyB.
    activePort = proxyB.port;
    expect(await openAndRead("ws://relay.test:80/v1/control")).toBe("ws-ok");
    expect(proxyB.connects).toEqual(["relay.test:80"]);
  });

  it("installDaemonProxy stacks cleanly and restores globalThis.fetch on out-of-order uninstall", () => {
    const origFetch = globalThis.fetch;
    const a = createDaemonProxy({ baseEnv: {}, platform: "linux" });
    const b = createDaemonProxy({ baseEnv: {}, platform: "linux" });
    const offA = installDaemonProxy(a);
    const offB = installDaemonProxy(b);
    try {
      expect(getActiveDaemonProxy()).toBe(b);
      expect(globalThis.fetch).not.toBe(origFetch);

      // Uninstalling A first keeps B active.
      offA();
      expect(getActiveDaemonProxy()).toBe(b);
      expect(globalThis.fetch).not.toBe(origFetch);

      // Uninstalling B restores original fetch.
      offB();
      expect(getActiveDaemonProxy()).toBeNull();
      expect(globalThis.fetch).toBe(origFetch);
    } finally {
      offA();
      offB();
    }
  });

  it("propagates upstream drop, AbortSignal, and body.cancel() on compressed proxied fetch responses", async ({ onTestFinished }) => {
    let slowStreamClosed = false;
    const proxy = await startHttpServer(onTestFinished, (req, res) => {
      const targetUrl = new URL(req.url ?? "http://example.invalid/");
      if (targetUrl.pathname === "/gzip-drop" || targetUrl.pathname === "/deflate-drop" || targetUrl.pathname === "/br-drop") {
        const enc = targetUrl.pathname === "/gzip-drop" ? "gzip" : targetUrl.pathname === "/deflate-drop" ? "deflate" : "br";
        res.writeHead(200, { "content-type": "text/plain", "content-encoding": enc });
        res.flushHeaders();
        const comp = enc === "gzip" ? createGzip() : enc === "deflate" ? createDeflate() : createBrotliCompress();
        comp.pipe(res);
        comp.write("partial-compressed-data");
        comp.flush(() => {
          setTimeout(() => res.socket?.destroy(), 20);
        });
        return;
      }
      if (targetUrl.pathname === "/gzip-slow") {
        slowStreamClosed = false;
        res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
        const comp = createGzip();
        comp.pipe(res);
        comp.write("first-chunk");
        comp.flush();
        res.on("close", () => {
          slowStreamClosed = true;
          comp.destroy();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const manager = createDaemonProxy({
      baseEnv: { HTTP_PROXY: `http://127.0.0.1:${proxy.port}` },
    });
    onTestFinished(() => manager.close());

    const withTimeout = <T,>(p: Promise<T>, label: string): Promise<T> =>
      Promise.race([
        p,
        new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 1_500)),
      ]);

    // Mid-stream upstream disconnect rejects promptly for gzip, deflate, and br (never hangs).
    for (const path of ["/gzip-drop", "/deflate-drop", "/br-drop"]) {
      const res = await manager.fetch(`http://external.test${path}`);
      await expect(withTimeout(res.text(), path)).rejects.toThrow(/^(?!Timed out)/);
    }

    // AbortSignal mid-gzip body rejects promptly.
    const ac = new AbortController();
    const abortRes = await manager.fetch("http://external.test/gzip-slow", { signal: ac.signal });
    const abortReader = abortRes.body!.getReader();
    const first = await withTimeout(abortReader.read(), "first gzip chunk");
    expect(Buffer.from(first.value!).toString("utf8")).toBe("first-chunk");
    ac.abort(new DOMException("aborted-mid-gzip", "AbortError"));
    await expect(withTimeout(abortReader.read(), "aborted gzip read")).rejects.toThrow(/^(?!Timed out)/);

    // Downstream body.cancel() closes upstream response promptly.
    const cancelRes = await manager.fetch("http://external.test/gzip-slow");
    const cancelReader = cancelRes.body!.getReader();
    await withTimeout(cancelReader.read(), "cancel first chunk");
    await withTimeout(cancelReader.cancel(), "gzip body.cancel");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(slowStreamClosed).toBe(true);
  });

  it("drains in-flight proxied requests across proxy switches and preserves active agents on transient probe failure", async ({ onTestFinished }) => {
    let releaseSlow!: () => void;
    const slowStarted = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let finishSlowResponse!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      finishSlowResponse = resolve;
    });

    const proxyA = await startHttpServer(onTestFinished, (req, res) => {
      const targetUrl = new URL(req.url ?? "http://example.invalid/");
      if (targetUrl.pathname === "/slow") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("part1-");
        releaseSlow();
        void slowGate.then(() => res.end("part2"));
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("from-proxy-A");
    });
    const proxyB = await startHttpServer(onTestFinished, (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("from-proxy-B");
    });

    let nowMs = 50_000;
    let probeOutput: string | null = `HTTPEnable : 1\nHTTPProxy : 127.0.0.1\nHTTPPort : ${proxyA.port}\n`;
    const manager = createDaemonProxy({
      baseEnv: {},
      platform: "darwin",
      readMacProxy: () => probeOutput,
      now: () => nowMs,
    });
    onTestFinished(() => manager.close());

    // Warm an active agent on proxyA.
    expect(await (await manager.fetch("http://external.test/warm")).text()).toBe("from-proxy-A");
    const agentBefore = manager.agentFor("http://external.test/warm");
    expect(agentBefore).toBeDefined();

    // Start an in-flight slow request on proxyA.
    const slowPromise = manager.fetch("http://external.test/slow").then((r) => r.text());
    await slowStarted;

    // 1. Transient OS probe failure (returns null) must keep current config & agent and not abort in-flight request.
    probeOutput = null;
    expect(manager.getConfig({ force: true }).httpProxy).toBe(`http://127.0.0.1:${proxyA.port}`);
    expect(manager.agentFor("http://external.test/warm")).toBe(agentBefore);

    // 2. Proxy port switches to proxyB after retry backoff: new requests use proxyB while in-flight on proxyA finishes cleanly.
    nowMs += SYSTEM_PROXY_RETRY_MS;
    probeOutput = `HTTPEnable : 1\nHTTPProxy : 127.0.0.1\nHTTPPort : ${proxyB.port}\n`;
    expect(manager.getConfig().httpProxy).toBe(`http://127.0.0.1:${proxyB.port}`);
    expect(await (await manager.fetch("http://external.test/new")).text()).toBe("from-proxy-B");

    finishSlowResponse();
    expect(await slowPromise).toBe("part1-part2");
  });

  it("parses host:port without bracketing when hostname is omitted and aborts pending CONNECT requests", async ({ onTestFinished }) => {
    const seenAuthorities: string[] = [];
    let hangingClosed = 0;
    const hangingProxy = createServer();
    hangingProxy.on("connect", (req, socket) => {
      seenAuthorities.push(req.url ?? "");
      socket.resume();
      socket.on("end", () => {
        hangingClosed += 1;
        socket.destroy();
      });
    });
    await new Promise<void>((resolve) => hangingProxy.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => new Promise<void>((resolve) => {
      hangingProxy.closeAllConnections();
      hangingProxy.close(() => resolve());
    }));
    const proxyPort = (hangingProxy.address() as AddressInfo).port;

    const manager = createDaemonProxy({
      baseEnv: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` },
    });
    onTestFinished(() => manager.close());

    const wsAgent = manager.createWebSocketAgent();

    // 1. Omitted options.hostname with host="relay.test:8443" must not bracket host:port into [relay.test:8443]:80,
    //    and AbortSignal mid-CONNECT must tear down the upstream CONNECT socket.
    const ac = new AbortController();
    const abortedPromise = new Promise<void>((resolve) => {
      const req = httpRequest({ host: "relay.test:8443", path: "/v1", agent: wsAgent, signal: ac.signal });
      req.on("error", () => resolve());
      req.end();
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(seenAuthorities[0]).toBe("relay.test:8443");
    ac.abort(new DOMException("cancel-connect", "AbortError"));
    await abortedPromise;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(hangingClosed).toBe(1);

    // 2. WebSocket handshakeTimeout against a hanging CONNECT proxy rejects and closes the pending CONNECT socket.
    await new Promise<void>((resolve) => {
      const ws = new WebSocket("ws://relay.test:80/v1/control", { agent: wsAgent, handshakeTimeout: 80 });
      ws.once("error", () => resolve());
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(hangingClosed).toBe(2);
  });
});
