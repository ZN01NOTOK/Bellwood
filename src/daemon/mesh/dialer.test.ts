import { once } from "node:events";
import { Agent, createServer as createHttpServer, request as httpRequest, type RequestListener, type ServerResponse } from "node:http";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import type { NetworkInterfaceInfo } from "node:os";
import type { Duplex } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeviceId } from "../../shared/api.ts";
import { MESH_CANDIDATES_MAX } from "../../shared/limits.ts";
import type { MeshCandidate } from "../../shared/mesh.ts";
import { encodeRelayFrame, parseRelayClientFrame } from "../../relay/protocol.ts";
import { createMeshDialer, isAllowedDirectHost, localCandidates, MESH_ALPN, startMeshListener, type MeshConnection, type MeshDialer, type MeshListener } from "./dialer.ts";
import { createDaemonProxy, installDaemonProxy } from "../proxy.ts";
import { agentFetch } from "./agent-fetch.ts";
import { createMeshHttpServer } from "./http-server.ts";
import type { MeshIdentity } from "./identity.ts";
import { createRelayClient, type RelayClient } from "./relay-client.ts";
import { DEVICE_A, DEVICE_B, DEVICE_C, DEVICE_D, makeIdentity, startTestRelay, tempDir, waitFor } from "./test-helpers.ts";
import { openMeshTrust, type MeshTrust } from "./trust.ts";
import { join } from "node:path";

const iface = (address: string, family: "IPv4" | "IPv6", internal = false): NetworkInterfaceInfo =>
  ({ address, family, internal, netmask: "", mac: "00:00:00:00:00:00", cidr: null, ...(family === "IPv6" ? { scopeid: 0 } : {}) }) as NetworkInterfaceInfo;

describe("localCandidates", () => {
  it("只收私有 IPv4 和 IPv6 ULA，跳过 fe80:: 链路本地、回环、内部网卡和公网地址", () => {
    const result = localCandidates(
      {
        lo0: [iface("127.0.0.1", "IPv4", true), iface("::1", "IPv6", true)],
        en0: [iface("192.168.1.5", "IPv4"), iface("fe80::1c2d:3e4f", "IPv6"), iface("2001:db8::1", "IPv6"), iface("fd12:3456::9", "IPv6")],
        en1: [iface("8.8.8.8", "IPv4"), iface("10.0.0.2", "IPv4"), iface("172.16.5.5", "IPv4"), iface("172.32.0.1", "IPv4")],
      },
      4320,
    );
    expect(result).toEqual([
      { host: "192.168.1.5", port: 4320 },
      { host: "10.0.0.2", port: 4320 },
      { host: "172.16.5.5", port: 4320 },
      { host: "fd12:3456::9", port: 4320 },
    ]);
  });

  it("去重后最多 MESH_CANDIDATES_MAX 个，IPv4 在前，顺序稳定", () => {
    const many = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`en${String(i).padStart(2, "0")}`, [iface(`fd00::${i + 1}`, "IPv6"), iface(`10.0.0.${i + 1}`, "IPv4"), iface("10.0.0.1", "IPv4")]]));
    const result = localCandidates(many, 1);
    expect(result).toHaveLength(MESH_CANDIDATES_MAX);
    expect(result.every((c) => c.host.startsWith("10."))).toBe(true);
    expect(new Set(result.map((c) => c.host)).size).toBe(result.length);
    expect(localCandidates(many, 1)).toEqual(result);
  });

  it.each(["以太网", "vEthernet (WSL)", "Ethernet 2"])("Windows 网卡「%s」生成的候选能通过中继 presence 校验", (name) => {
    const ll6 = (address: string, scopeid: number): NetworkInterfaceInfo => ({
      address,
      netmask: "ffff:ffff:ffff:ffff::",
      family: "IPv6",
      mac: "00:00:00:00:00:00",
      internal: false,
      cidr: `${address}/64`,
      scopeid,
    });
    const withScope = localCandidates({ [name]: [iface("192.168.1.20", "IPv4"), ll6("fe80::1c2d:3e4f:5a6b:7c8d", 12)] }, 4320);
    expect(withScope.some((c) => c.host.startsWith("fe80:"))).toBe(false);
    expect(parseRelayClientFrame(encodeRelayFrame({ type: "presence", candidates: withScope }))).not.toBeNull();
    const zeroScope = localCandidates({ [name]: [iface("192.168.1.20", "IPv4"), ll6("fe80::1c2d:3e4f:5a6b:7c8d", 0)] }, 4320);
    expect(zeroScope.some((c) => c.host.startsWith("fe80:"))).toBe(false);
    expect(parseRelayClientFrame(encodeRelayFrame({ type: "presence", candidates: zeroScope }))).not.toBeNull();
  });

  it("isAllowedDirectHost 生产默认禁连 127/8 与 ::1 回环，仅放行私网、ULA 与合法链路本地地址", () => {
    for (const ok of ["10.0.0.1", "172.16.0.1", "172.31.255.254", "192.168.1.20", "fd00::1", "fe80::1%12", "fe80::1%en0"]) {
      expect(isAllowedDirectHost(ok), ok).toBe(true);
    }
    for (const loopback of ["127.0.0.1", "127.0.0.2", "::1", "0:0:0:0:0:0:0:1"]) {
      expect(isAllowedDirectHost(loopback, { allowLoopback: true }), loopback).toBe(true);
    }
    for (const bad of [
      "127.0.0.1",
      "127.0.0.2",
      "::1",
      "0:0:0:0:0:0:0:1",
      "8.8.8.8",
      "172.15.0.1",
      "172.32.0.1",
      "169.254.169.254",
      "0.0.0.0",
      "2001:db8::1",
      "::ffff:192.168.1.1",
      "fe80::1%以太网",
      "10.0.0.1%en0",
      "localhost",
    ]) {
      expect(isAllowedDirectHost(bad), bad).toBe(false);
    }
  });
});

interface Node {
  serve: RequestListener;
  identity: MeshIdentity;
  trust: MeshTrust;
  relay: RelayClient;
  listener: MeshListener;
  dialer: MeshDialer;
  connections: MeshConnection[];
  candidates: MeshCandidate[] | null;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** 起一个中继和几台互相信任、都 active 的设备，每台都开组网入口（只听回环）。 */
async function mesh(names: DeviceId[], options: { trustAll?: boolean; serveHttp?: boolean; legacy?: boolean } = {}) {
  const relay = await startTestRelay();
  const identities = await Promise.all(names.map((id) => makeIdentity(id)));
  let accountId = "" as Awaited<ReturnType<typeof relay.register>>["accountId"];
  for (const identity of identities) accountId = (await relay.register(identity)).accountId;
  const nodes: Node[] = [];
  for (const identity of identities) {
    const trust = openMeshTrust(join(tempDir(), "peers.json"), identity, { name: identity.deviceId.slice(0, 4), platform: "linux" });
    for (const other of identities) {
      if (other !== identity && options.trustAll !== false) trust.add({ id: other.deviceId, name: other.deviceId.slice(0, 4), platform: "linux", certPem: other.certPem, approvedBy: null });
    }
    const relayClient = createRelayClient({ relayUrl: relay.url, accountId, identity, candidates: () => [], log: () => {} });
    const node = { identity, trust, relay: relayClient, connections: [] as MeshConnection[], candidates: null as MeshCandidate[] | null } as Node;
    node.serve = (req, res) => res.end(`hello from ${identity.deviceId.slice(0, 4)} ${req.url}`);
    const route: RequestListener = (req, res) => node.serve(req, res);
    const http = createMeshHttpServer(route, (_req, socket) => socket.destroy());
    const legacy = options.legacy ? createHttpServer(route) : null;
    node.listener = await startMeshListener({
      identity,
      trust,
      relay: relayClient,
      port: 0,
      host: "127.0.0.1",
      onConnection: (connection) => {
        node.connections.push(connection);
        if (options.serveHttp === false) return;
        if (legacy) legacy.emit("connection", connection.socket);
        else http.accept(connection);
      },
      log: () => {},
    });
    node.dialer = createMeshDialer({
      identity,
      trust,
      relay: relayClient,
      candidatesOf: (id) => node.candidates ?? [{ host: "127.0.0.1", port: nodes.find((n) => n.identity.deviceId === id)?.listener.port ?? 1 }],
      allowLoopback: true,
      log: () => {},
    });
    cleanups.push(async () => {
      node.dialer.close();
      await node.listener.close();
      await relayClient.close();
      http.close();
      legacy?.close();
    });
    nodes.push(node);
  }
  nodes[0]!.relay.start();
  await waitFor(() => nodes[0]!.relay.state() === "connected");
  for (const node of nodes.slice(1)) nodes[0]!.relay.send({ type: "device.activate", id: node.identity.deviceId });
  for (const node of nodes.slice(1)) node.relay.start();
  await waitFor(() => nodes.every((n) => n.relay.state() === "connected"));
  return { relay, nodes };
}

const get = (agent: Agent, path: string) =>
  new Promise<string>((resolve, reject) => {
    const req = httpRequest({ agent, host: "mesh", path }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (body += chunk));
      res.on("end", () => resolve(body));
    });
    req.on("error", reject);
    req.end();
  });

async function closedPortServer(): Promise<{ server: NetServer; port: number; hits: () => number }> {
  let hits = 0;
  const server = createNetServer((socket) => {
    hits++;
    socket.destroy();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { server, port: (server.address() as { port: number }).port, hits: () => hits };
}

describe("createMeshDialer + startMeshListener", () => {
  it("两台可信设备直连握手成功，linkOf 回 lan", async () => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B]);
    const [a, b] = nodes as [Node, Node];
    const connection = await a.dialer.dial(DEVICE_B);
    expect(connection.link).toBe("lan");
    expect(connection.peer.id).toBe(DEVICE_B);
    expect(a.dialer.linkOf(DEVICE_B)).toBe("lan");
    await waitFor(() => b.connections.length === 1);
    expect(b.connections[0]).toMatchObject({ link: "lan", peer: { id: DEVICE_A } });
    connection.socket.destroy();
  });

  it("启用系统代理时两台可信设备的 mTLS 直连仍走 lan 不走代理", async ({ onTestFinished }) => {
    const proxy = createDaemonProxy({
      baseEnv: { HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1" },
    });
    onTestFinished(installDaemonProxy(proxy));
    const { nodes } = await mesh([DEVICE_A, DEVICE_B]);
    const [a, b] = nodes as [Node, Node];
    const connection = await a.dialer.dial(DEVICE_B);
    expect(connection.link).toBe("lan");
    expect(a.dialer.linkOf(DEVICE_B)).toBe("lan");
    expect(await get(a.dialer.agentFor(DEVICE_B), "/direct")).toContain("hello from 2222 /direct");
    await waitFor(() => b.connections.some((c) => c.link === "lan" && c.peer.id === DEVICE_A));
    connection.socket.destroy();
  });

  it("直连地址不通时经中继连上，linkOf 回 relay", async () => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B]);
    const [a, b] = nodes as [Node, Node];
    const dead = await closedPortServer();
    a.candidates = [{ host: "127.0.0.1", port: dead.port }];
    const connection = await a.dialer.dial(DEVICE_B);
    expect(connection.link).toBe("relay");
    expect(a.dialer.linkOf(DEVICE_B)).toBe("relay");
    await waitFor(() => b.connections.some((c) => c.link === "relay" && c.peer.id === DEVICE_A));
    expect(await get(a.dialer.agentFor(DEVICE_B), "/x")).toContain("hello from 2222 /x");
  });

  it("直连和中继都通时直连胜出，中继那条被关掉", async () => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B]);
    const [a, b] = nodes as [Node, Node];
    const openChannel = vi.spyOn(a.relay, "openChannel");
    const connection = await a.dialer.dial(DEVICE_B);
    expect(connection.link).toBe("lan");
    await new Promise((r) => setTimeout(r, 400));
    // 直连在先跑的 250 毫秒里就成了：中继那条没开，或者开了也被关掉
    for (const c of b.connections.filter((x) => x.link === "relay")) expect(c.socket.destroyed).toBe(true);
    expect(openChannel.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("直连失败后 MESH_DIRECT_RETRY_MS 内不再试直连，networkChanged 后立刻再试", async () => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B]);
    const [a] = nodes as [Node, Node];
    const dead = await closedPortServer();
    a.candidates = [{ host: "127.0.0.1", port: dead.port }];
    (await a.dialer.dial(DEVICE_B)).socket.destroy();
    expect(dead.hits()).toBe(1);
    (await a.dialer.dial(DEVICE_B)).socket.destroy();
    expect(dead.hits()).toBe(1);
    a.dialer.networkChanged();
    (await a.dialer.dial(DEVICE_B)).socket.destroy();
    expect(dead.hits()).toBe(2);
  });

  it("对方证书不在信任表里时握手失败，不调 onConnection", async () => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B]);
    const [, b] = nodes as [Node, Node];
    const stranger = await makeIdentity(DEVICE_C);
    const socket = tlsConnect({ host: "127.0.0.1", port: b.listener.port, key: stranger.keyPem, cert: stranger.certPem, rejectUnauthorized: false, ALPNProtocols: [MESH_ALPN], minVersion: "TLSv1.3" });
    socket.on("error", () => {});
    await new Promise((resolve) => socket.once("close", resolve));
    expect(b.connections).toEqual([]);
  });

  it("对方出示的是另一台可信设备的证书时拨号失败（防冒名接听）", async () => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B, DEVICE_C]);
    const [a, b, c] = nodes as [Node, Node, Node];
    // B 的候选地址其实是 C 在听；同时 B 不在线，中继那条也走不通
    await b.relay.close();
    a.candidates = [{ host: "127.0.0.1", port: c.listener.port }];
    await expect(a.dialer.dial(DEVICE_B)).rejects.toThrow();
  });

  it("没出示证书或 ALPN 不对时握手失败", async () => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B]);
    const [a, b] = nodes as [Node, Node];
    const noCert = tlsConnect({ host: "127.0.0.1", port: b.listener.port, rejectUnauthorized: false, ALPNProtocols: [MESH_ALPN], minVersion: "TLSv1.3" });
    noCert.on("error", () => {});
    noCert.resume();
    await new Promise((resolve) => noCert.once("close", resolve));
    const wrongAlpn = tlsConnect({ host: "127.0.0.1", port: b.listener.port, key: a.identity.keyPem, cert: a.identity.certPem, rejectUnauthorized: false, ALPNProtocols: ["h2"], minVersion: "TLSv1.3" });
    wrongAlpn.on("error", () => {});
    wrongAlpn.resume();
    await new Promise((resolve) => wrongAlpn.once("close", resolve));
    expect(b.connections).toEqual([]);
  });

  it("拨不在信任表里的设备直接抛错，不发任何网络请求", async () => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B], { trustAll: false });
    const [a] = nodes as [Node, Node];
    const openChannel = vi.spyOn(a.relay, "openChannel");
    let asked = false;
    a.candidates = null;
    const dialer = createMeshDialer({ identity: a.identity, trust: a.trust, relay: a.relay, candidatesOf: () => ((asked = true), []), log: () => {} });
    await expect(dialer.dial(DEVICE_B)).rejects.toThrow("不是这个账号里的可信设备");
    expect(asked).toBe(false);
    expect(openChannel).not.toHaveBeenCalled();
  });

  it("agentFor 同一台设备复用 keep-alive 连接，forget 后关掉", async () => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B]);
    const [a, b] = nodes as [Node, Node];
    const agent = a.dialer.agentFor(DEVICE_B);
    expect(a.dialer.agentFor(DEVICE_B)).toBe(agent);
    expect(await get(agent, "/one")).toContain("/one");
    expect(await get(agent, "/two")).toContain("/two");
    expect(b.connections).toHaveLength(1);
    a.dialer.forget(DEVICE_B);
    await waitFor(() => b.connections[0]!.socket.destroyed);
    expect(a.dialer.agentFor(DEVICE_B)).not.toBe(agent);
  });

  it("expires idle TLS sockets before old peers and drops them on a network change", async () => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B], { legacy: true });
    const [a, b] = nodes as [Node, Node];
    const agent = a.dialer.agentFor(DEVICE_B);
    const free = once(agent, "free");
    await (await agentFetch(agent, "/api/state")).text();
    const [socket] = await free;
    expect(socket.timeout).toBe(4000);
    a.dialer.networkChanged();
    expect(socket.destroyed).toBe(true);
    await (await agentFetch(agent, "/api/state")).text();
    expect(b.connections).toHaveLength(2);
  });

  it("中继上看到的数据帧都是 TLS 记录，没有明文", async () => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B]);
    const [a] = nodes as [Node, Node];
    const seen: Buffer[] = [];
    const tap = (stream: Duplex): Duplex => {
      const originalWrite = stream.write.bind(stream);
      stream.write = ((chunk: Buffer, ...rest: unknown[]) => {
        seen.push(Buffer.from(chunk));
        return (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof stream.write;
      stream.on("data", (chunk: Buffer) => seen.push(Buffer.from(chunk)));
      return stream;
    };
    const original = a.relay.openChannel.bind(a.relay);
    vi.spyOn(a.relay, "openChannel").mockImplementation(async (to) => tap(await original(to)));
    a.candidates = [];
    expect(await get(a.dialer.agentFor(DEVICE_B), "/SECRET-PATH")).toContain("SECRET-PATH");
    expect(seen.length).toBeGreaterThan(0);
    const all = Buffer.concat(seen);
    expect(all.includes("SECRET-PATH")).toBe(false);
    expect(all.includes("hello from")).toBe(false);
    for (const chunk of seen) expect([0x14, 0x15, 0x16, 0x17]).toContain(chunk[0]);
  });

  it("直连候选只尝试私网与回环地址，忽略公网、链路本地 IPv4 与 IPv4 映射地址", async () => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B]);
    const [a] = nodes as [Node, Node];
    const bad = await closedPortServer();
    const openChannel = vi.spyOn(a.relay, "openChannel");
    a.candidates = [
      { host: "8.8.8.8", port: bad.port },
      { host: "169.254.169.254", port: bad.port },
      { host: "2001:db8::1", port: bad.port },
      { host: "::ffff:127.0.0.1", port: bad.port },
    ];
    const conn = await a.dialer.dial(DEVICE_B);
    expect(conn.link).toBe("relay");
    expect(bad.hits()).toBe(0);
    expect(openChannel).toHaveBeenCalledTimes(1);
    conn.socket.destroy();
  });

  it("默认 createMeshDialer 禁连 127.0.0.0/8 与 ::1 候选（防恶意中继探测本机回环服务）", async () => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B]);
    const [a] = nodes as [Node, Node];
    const loopbackProbe = await closedPortServer();
    const prodDialer = createMeshDialer({
      identity: a.identity,
      trust: a.trust,
      relay: a.relay,
      candidatesOf: () => [
        { host: "127.0.0.1", port: loopbackProbe.port },
        { host: "::1", port: loopbackProbe.port },
      ],
      log: () => {},
    });
    cleanups.push(() => prodDialer.close());
    const conn = await prodDialer.dial(DEVICE_B);
    expect(conn.link).toBe("relay");
    expect(loopbackProbe.hits()).toBe(0);
    conn.socket.destroy();
  });
});

const read = async (agent: Agent) => (await agentFetch(agent, "/api/state")).text();
const idleSockets = (agent: Agent) => Object.values(agent.freeSockets).flatMap((list) => list ?? []).filter((socket) => !socket.destroyed);

describe("mesh HTTP idle budgets", () => {
  it("uses long hints only on LAN, and caps relay sockets even with a long hint", async () => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B]);
    const [a, b] = nodes as [Node, Node];
    const agent = a.dialer.agentFor(DEVICE_B);
    const check = async (hint: string | null, timeout: number) => {
      const free = once(agent, "free");
      const res = await agentFetch(agent, "/api/state");
      expect(res.headers.get("keep-alive")).toBe(hint);
      await res.text();
      expect((await free)[0].timeout).toBe(timeout);
    };
    await check("timeout=120", 119000);
    b.serve = (_req, res) => res.setHeader("Keep-Alive", "invalid").end();
    await check("invalid", 4000);
    b.serve = (_req, res) => res.setHeader("Connection", "keep-alive").end();
    await check(null, 4000);
    expect(b.connections).toHaveLength(1);
    a.dialer.networkChanged();
    a.candidates = [];
    b.serve = (_req, res) => res.end();
    await check("timeout=5", 4000);
    expect(a.dialer.linkOf(DEVICE_B)).toBe("relay");
    b.serve = (_req, res) => res.setHeader("Keep-Alive", "timeout=120").end();
    await check("timeout=120", 4000);
    await Promise.all([read(agent), read(agent), read(agent)]);
    expect(idleSockets(agent)).toHaveLength(1);
    expect(b.connections.filter((c) => c.link === "relay")).toHaveLength(3);
  });

  it("honors reordered and mixed-case short Keep-Alive hints", async () => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B]);
    const [a, b] = nodes as [Node, Node];
    const agent = a.dialer.agentFor(DEVICE_B);
    for (const hint of ["max=100, timeout=2", "Timeout=2, max=100", "MAX=100, TIMEOUT = 2"]) {
      b.serve = (_req, res) => res.setHeader("Keep-Alive", hint).end();
      await read(agent);
      expect(idleSockets(agent)[0]?.timeout, hint).toBe(1000);
    }
    b.serve = (_req, res) => res.setHeader("Keep-Alive", "max=100, Timeout=1").end();
    await read(agent);
    expect(idleSockets(agent)).toHaveLength(0);
  });

  it("checks out two healthy sockets before an evicted relay emits close", async () => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B]);
    const [a, b] = nodes as [Node, Node];
    const agent = a.dialer.agentFor(DEVICE_B);
    const delayed: ServerResponse[] = [];
    b.serve = (_req, res) => { delayed.push(res); };
    a.candidates = [];
    const replies = Promise.all([read(agent), read(agent)]);
    await waitFor(() => delayed.length === 2);
    a.candidates = null;
    const hits: string[] = [];
    b.serve = (req, res) => {
      hits.push(req.url!);
      res.end(req.url);
    };
    await read(agent);
    const [direct] = idleSockets(agent);
    const first = once(agent, "free");
    delayed[0]!.end();
    const [evicted] = await first;
    let closed = false;
    evicted.once("close", () => { closed = true; });
    const next = once(agent, "free");
    delayed[1]!.end();
    await next;
    expect(evicted.destroyed).toBe(true);
    expect(closed).toBe(false);
    expect(direct?.destroyed).toBe(false);
    const paths = ["/api/files/a", "/api/files/b"];
    const reads = await Promise.all(paths.map(async (path) => (await agentFetch(agent, path)).text()));
    expect(reads).toEqual(paths);
    expect(hits.slice(1).sort()).toEqual(paths);
    expect(b.connections).toHaveLength(3);
    await replies;
    expect(idleSockets(agent)).toHaveLength(2);
    expect(idleSockets(agent).map((socket) => socket.timeout)).toEqual(expect.arrayContaining([4000, 119000]));
  });

  it("skips a destroyed tail before close and dials again after invalidation", async () => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B]);
    const [a, b] = nodes as [Node, Node];
    const agent = a.dialer.agentFor(DEVICE_B);
    await Promise.all([read(agent), read(agent)]);
    const [first, last] = idleSockets(agent);
    last!.destroy();
    const check = async () => (await agentFetch(agent, "/api/files/only-once")).text();
    expect(await check()).toContain("only-once");
    expect(b.connections).toHaveLength(2);
    agent.invalidateIdle();
    expect(first!.destroyed).toBe(true);
    expect(await check()).toContain("only-once");
    expect(b.connections).toHaveLength(3);
  });

  it("keeps an old viewer working with a new server", async () => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B]);
    const [a, b] = nodes as [Node, Node];
    const old = new Agent({ keepAlive: true });
    old.createConnection = a.dialer.agentFor(DEVICE_B).createConnection.bind(a.dialer.agentFor(DEVICE_B));
    cleanups.push(() => old.destroy());
    await read(old);
    await read(old);
    expect(b.connections).toHaveLength(1);
    expect(idleSockets(old)[0]?.timeout).toBe(0);
  });

  it("opens a new relay channel after losing idle data while control remains connected", async () => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B]);
    const [a, b] = nodes as [Node, Node];
    a.candidates = [];
    const agent = a.dialer.agentFor(DEVICE_B);
    const open = vi.spyOn(a.relay, "openChannel");
    await read(agent);
    const [socket] = idleSockets(agent);
    expect(socket?.destroyed).toBe(false);
    (await open.mock.results[0]!.value).destroy();
    await waitFor(() => socket!.destroyed);
    expect(a.relay.state()).toBe("connected");
    expect(b.relay.state()).toBe("connected");
    expect(await read(agent)).toContain("/api/state");
    expect(open).toHaveBeenCalledTimes(2);
    expect(a.dialer.linkOf(DEVICE_B)).toBe("relay");
  });

  it("retires one generation without cutting a download or clearing another peer", async () => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B, DEVICE_C]);
    const [a, b] = nodes as [Node, Node];
    const agent = a.dialer.agentFor(DEVICE_B);
    const other = a.dialer.agentFor(DEVICE_C);
    await Promise.all([read(agent), read(agent), read(other)]);
    const [first, reused] = idleSockets(agent);
    const [unrelated] = idleSockets(other);
    let download!: ServerResponse;
    b.serve = (_req, res) => {
      download = res;
      res.write("start");
    };
    const stream = await agentFetch(agent, "/download");
    expect(reused?.timeout).toBe(0);
    const invalidate = agent.invalidateIdle;
    invalidate();
    expect(first?.destroyed).toBe(true);
    expect(reused?.destroyed).toBe(false);
    b.serve = (_req, res) => res.end("new");
    expect(await read(agent)).toBe("new");
    invalidate();
    download.end("done");
    expect(await stream.text()).toBe("startdone");
    await waitFor(() => reused?.destroyed);
    expect(idleSockets(agent)).toHaveLength(1);
    expect(unrelated?.destroyed).toBe(false);
    a.dialer.networkChanged();
    expect(unrelated?.destroyed).toBe(true);
    expect(idleSockets(agent)).toHaveLength(0);
  });

  it("evicts the oldest idle connections per peer and across targets and viewers", async () => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B, DEVICE_C, DEVICE_D]);
    const [a, b, c, d] = nodes as [Node, Node, Node, Node];
    const fill = (from: Node, to: Node, n: number) => Promise.all(Array.from({ length: n }, () => read(from.dialer.agentFor(to.identity.deviceId))));
    const count = (to: Node) => idleSockets(a.dialer.agentFor(to.identity.deviceId)).length;
    await fill(a, b, 5);
    expect(count(b)).toBe(4);
    const oldest = idleSockets(a.dialer.agentFor(DEVICE_B))[0]!;
    await fill(a, c, 4);
    expect(oldest.destroyed).toBe(false);
    await fill(a, d, 1);
    expect(oldest.destroyed).toBe(true);
    expect([count(b), count(c), count(d)]).toEqual([3, 4, 1]);
    await fill(c, b, 4);
    await fill(d, b, 4);
    await waitFor(() => count(b) === 0);
    expect(b.connections.filter(({ socket }) => !socket.destroyed)).toHaveLength(8);
  });

  it.each(["idle", "streaming", "same packet"])("protects fragmented headers under inbound pressure (%s)", async (phase) => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B]);
    const [a, b] = nodes as [Node, Node];
    let previous!: ServerResponse;
    const paths: string[] = [];
    b.serve = (req, res) => {
      paths.push(req.url!);
      if (req.url === "/first") {
        previous = res;
        res.write("started");
        if (phase === "idle") res.end("finished");
      } else res.end(req.url);
    };
    const get = (path: string) => "GET /" + path + " HTTP/1.1\r\nHost: mesh\r\n\r\n";
    const partial = get("second").slice(0, -2);
    const { socket } = await a.dialer.dial(DEVICE_B);
    let received = "";
    socket.on("data", (chunk) => { received += chunk; });
    socket.write(get("first") + (phase === "same packet" ? partial : ""));
    await waitFor(() => received.includes("started"));
    const peer = b.connections[0]!.socket;
    if (phase !== "same packet") {
      const data = once(peer, "data");
      socket.write(partial);
      await data;
    }
    if (phase !== "idle") previous.end("finished");
    await waitFor(() => received.includes("finished"));
    expect(paths).toEqual(["/first"]);
    for (let i = 0; i < 9; i++) {
      const idle = await a.dialer.dial(DEVICE_B);
      const response = once(idle.socket, "data");
      idle.socket.write(get("idle"));
      await response;
    }
    expect(b.connections[1]!.socket.destroyed).toBe(true);
    expect(peer.destroyed).toBe(false);
    socket.write("\r\n");
    await waitFor(() => received.includes("/second"));
    expect(paths.filter((path) => path === "/second")).toHaveLength(1);
    socket.destroy();
  });

  it("does not evict a pipeline, partial upload or streaming response under inbound pressure", async () => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B]);
    const [a, b] = nodes as [Node, Node];
    let download!: ServerResponse;
    let uploadStarted = false;
    b.serve = (req, res) => {
      if (req.url === "/stream") {
        download = res;
        res.write("start");
      } else if (req.url === "/upload") {
        uploadStarted = true;
        req.resume();
        req.on("end", () => res.end("uploaded"));
      } else res.end("ok");
    };
    const send = async (request: string) => {
      const { socket } = await a.dialer.dial(DEVICE_B);
      const chunks: Buffer[] = [];
      socket.on("data", (chunk) => chunks.push(chunk));
      socket.write(request);
      return { socket, received: (text: string) => Buffer.concat(chunks).includes(text) };
    };
    const get = "GET / HTTP/1.1\r\nHost: mesh\r\n\r\n";
    const pipeline = await send(get + get.replace("/", "/stream"));
    const upload = await send("POST /upload HTTP/1.1\r\nHost: mesh\r\nContent-Length: 2\r\n\r\na");
    await waitFor(() => pipeline.received("start") && uploadStarted);
    const idle: Awaited<ReturnType<typeof send>>[] = [];
    for (let i = 0; i < 9; i++) {
      const client = await send(get);
      await waitFor(() => client.received("200 OK"));
      idle.push(client);
    }
    await waitFor(() => idle[0]!.socket.destroyed);
    expect(idle.filter(({ socket }) => !socket.destroyed)).toHaveLength(8);
    download.end("done");
    upload.socket.write("b");
    await waitFor(() => pipeline.received("done") && upload.received("uploaded"));
    for (const client of [pipeline, upload, ...idle]) client.socket.destroy();
  });

  it("cancels a silent reused request without replay and closes the peer on revocation", async () => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B]);
    const [a, b] = nodes as [Node, Node];
    const agent = a.dialer.agentFor(DEVICE_B);
    await Promise.all([read(agent), read(agent)]);
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const stale = vi.fn();
    let hits = 0;
    b.serve = () => {
      hits++;
      controller.abort(reason);
    };
    await expect(agentFetch(agent, "/api/state", { signal: controller.signal, onStaleSocket: stale })).rejects.toBe(reason);
    expect(hits).toBe(1);
    expect(stale).not.toHaveBeenCalled();
    const [remaining] = idleSockets(agent);
    expect(remaining?.destroyed).toBe(false);
    a.trust.remove(DEVICE_B);
    expect(remaining?.destroyed).toBe(true);
    await expect(read(agent)).rejects.toThrow("closed");
  });

  it("drops sibling idle sockets on a reused read deadline without replay", async () => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B]);
    const [a, b] = nodes as [Node, Node];
    const agent = a.dialer.agentFor(DEVICE_B);
    await Promise.all([read(agent), read(agent)]);
    const [sibling] = idleSockets(agent);
    const controller = new AbortController();
    const timeout = new DOMException("No response", "TimeoutError");
    b.serve = () => controller.abort(timeout);
    const stale = vi.fn();
    await expect(agentFetch(agent, "/api/state", { signal: controller.signal, onStaleSocket: stale })).rejects.toBe(timeout);
    expect(sibling?.destroyed).toBe(true);
    expect(stale).not.toHaveBeenCalled();
    b.serve = (_req, res) => res.end("awake");
    expect(await read(agent)).toBe("awake");
    expect(b.connections).toHaveLength(3);
  });

  it.each(["forget", "close"] as const)("discards a late relay dial after %s", async (action) => {
    const { nodes } = await mesh([DEVICE_A, DEVICE_B]);
    const [a] = nodes as [Node, Node];
    a.candidates = [];
    const open = a.relay.openChannel.bind(a.relay);
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const dial = vi.spyOn(a.relay, "openChannel").mockImplementation(async (id) => {
      await hold;
      return open(id);
    });
    const agent = a.dialer.agentFor(DEVICE_B);
    const result = read(agent);
    await waitFor(() => dial.mock.calls.length);
    a.dialer[action](DEVICE_B);
    release();
    await expect(result).rejects.toThrow("retired");
    expect(a.dialer.linkOf(DEVICE_B)).toBeNull();
    await expect(read(agent)).rejects.toThrow("closed");
    expect(dial).toHaveBeenCalledTimes(1);
  });
});
