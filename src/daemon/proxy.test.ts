import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect as netConnect, type AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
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
});
