// 入口转发 /d/<设备>/api/*（docs/account-mesh-design.md「连法」）：经组网（回环当局域网直连，或本机自建中继）转到同账号的别的设备。
// HTTP 用一个假的上游设备（组网入口后面是个记请求的 HTTP 服务）；WebSocket 用两台真的设备（假账本推变化）。
import { createHash, randomUUID } from "node:crypto";
import { request, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import {
  API_PATHS,
  DEVICE_OFFLINE_REASON,
  DEVICE_OFFLINE_WS_CLOSE_CODE,
  STREAMING_DELTA_MAX_CHARS_PER_FRAME,
  WS_CLIENT_MESSAGE_MAX_CHARS,
  WS_HEARTBEAT_TEXT,
  WS_UPSTREAM_OPEN_TEXT,
  type DeviceId,
  type ReplayProbeMessage,
  type StateSnapshot,
} from "../../shared/index.ts";
import { encodeChangeStreamQuery, type ChangeCursor } from "../../shared/change-stream.ts";
import { createStreamChannel } from "../ledger/stream-channel.ts";
import { FakeLedger } from "../ui-server/fake-ledger.ts";
import { MESH_HTTP_HOST } from "../mesh/agent-fetch.ts";
import { approveNode, loginNode, startTestMeshNode, startTestRelay, waitFor, type TestMeshNode } from "../mesh/test-helpers.ts";
import { acceptsGzip, splitProxyUrl } from "./proxy.ts";
import { sleep, startTestAccount, startTestDevice, type TestDevice, type TestDeviceOptions } from "./test-helpers.ts";

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
  from: DeviceId;
}

/** 入口 a 和一台假的上游设备（同账号、已批准）：上游记下每个请求，按 respond 回。 */
async function entryAndUpstream(respond: (seen: Seen, res: ServerResponse) => void = (_s, res) => res.end("{}"), entry: Omit<TestDeviceOptions, "relay"> = {}) {
  const relay = await startTestRelay();
  const a = await startTestDevice({ ...entry, relay });
  await loginNode(a);
  const seen: Seen[] = [];
  const up = await startTestMeshNode(relay, randomUUID(), {
    handler: (req, res, from) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const s = { method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks), from };
        seen.push(s);
        respond(s, res);
      });
    },
  });
  await loginNode(up);
  await approveNode(a, up);
  return { a, up, seen, relay };
}

/** 假上游的 WebSocket：挂在组网入口后面的 HTTP 服务上。 */
function upstreamWebSocket(up: TestMeshNode, options: { autoPong?: boolean } = {}) {
  const wss = new WebSocketServer({ noServer: true, ...(options.autoPong === false ? { autoPong: false } : {}) });
  up.http.on("upgrade", (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req)));
  return wss;
}

/** 原样发一个路径（fetch 会把 ../ 先规范化掉，这里不让它动）。 */
function rawGet(d: TestDevice, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: d.port, path, headers: { cookie: d.cookie } }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    });
    req.on("error", reject);
    req.end();
  });
}

describe("splitProxyUrl", () => {
  const id = randomUUID();
  it.each([
    [`/d/${id}/api/state`, `/api/state`],
    [`/d/${id}/api/conversations/7/messages?before=3`, `/api/conversations/7/messages?before=3`],
    [`/d/${id}/api/uploads/u1/%E6%96%87%E4%BB%B6.png`, `/api/uploads/u1/%E6%96%87%E4%BB%B6.png`],
  ])("%s → %s", (url, rest) => expect(splitProxyUrl(url)).toEqual({ device: id, rest }));

  it.each([`/d/${id}`, `/d/${id}/`, `/d/${id}/auth`, `/d/${id}/api/../auth`, `/d/${id}/api/%2e%2e/auth`, `/d/${id}/api/.%2E/auth`, `/d/${id}/api/x/..`, `/d/${id}/api\\..\\auth`, `/d/${id}/x/../api/state`])(
    "拒绝 %s",
    (url) => expect(splitProxyUrl(url)).toBeNull(),
  );
});

describe("HTTP 转发", () => {
  it("方法、路径、查询串、请求体、状态码、响应体原样转", async () => {
    const { a, up, seen } = await entryAndUpstream((_s, res) => {
      res.statusCode = 409;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "冲突", code: "conflict" }));
    });
    const res = await a.browser(`/d/${up.id}/api/pms/3/persona?x=1`, { method: "PUT", body: { text: "你好" } });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "冲突", code: "conflict" });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.method).toBe("PUT");
    expect(seen[0]!.url).toBe("/api/pms/3/persona?x=1");
    expect(JSON.parse(seen[0]!.body.toString())).toEqual({ text: "你好" });
    expect(seen[0]!.headers["content-type"]).toBe("application/json");
  });

  it("去掉浏览器的 cookie、Origin、Referer、Authorization 等头；对方按 TLS 证书认出是入口这台", async () => {
    const { a, up, seen } = await entryAndUpstream();
    const res = await a.browser(`/d/${up.id}/api/conversations/1/stop`, {
      method: "POST",
      headers: { referer: `${a.url}/`, authorization: "Bearer stolen", "x-forwarded-for": "1.2.3.4", "user-agent": "Safari" },
    });
    expect(res.status, await res.text()).toBe(200);
    const h = seen[0]!.headers;
    expect(seen[0]!.from).toBe(a.id);
    for (const name of ["cookie", "origin", "referer", "authorization", "x-forwarded-for"]) expect(h[name], name).toBeUndefined();
    expect(h["user-agent"]).not.toBe("Safari");
    expect(h.host).toBe(MESH_HTTP_HOST);
  });

  it("响应头只放白名单：不放 Set-Cookie、Location；一律加沙箱 CSP 和 nosniff（html 只许不透明来源里跑脚本）", async () => {
    let type = "text/html";
    const { a, up } = await entryAndUpstream((_s, res) => {
      res.setHeader("content-type", type);
      res.setHeader("set-cookie", "agent_hub_ui=evil; Path=/");
      res.setHeader("location", "/auth?token=x");
      res.setHeader("content-security-policy", "default-src *");
      res.setHeader("content-disposition", "inline; filename=a.html");
      res.statusCode = 200;
      res.end("<script>fetch('/api/state')</script>");
    });
    const html = await a.browser(`/d/${up.id}/api/uploads/u1/a.html?inline=1`);
    expect(html.headers.get("set-cookie")).toBeNull();
    expect(html.headers.get("location")).toBeNull();
    expect(html.headers.get("content-security-policy")).toBe("sandbox allow-scripts");
    expect(html.headers.get("x-content-type-options")).toBe("nosniff");
    expect(html.headers.get("content-disposition")).toBe("inline; filename=a.html");
    type = "image/svg+xml";
    expect((await a.browser(`/d/${up.id}/api/uploads/u1/a.svg`)).headers.get("content-security-policy")).toBe("sandbox; default-src 'none'; style-src 'unsafe-inline'");
    type = "application/json";
    expect((await a.browser(`/d/${up.id}/api/state`)).headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
  });

  it("上传 20 MB 原样转过去；Range 下载原样转回来", async () => {
    const { a, up } = await entryAndUpstream((s, res) => {
      if (s.method === "GET") {
        res.statusCode = 206;
        res.setHeader("content-range", `bytes 0-3/10`);
        res.setHeader("content-type", "video/mp4");
        res.end(`got ${s.headers.range}`);
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ size: s.body.length, sha: createHash("sha256").update(s.body).digest("hex") }));
    });
    const file = Buffer.alloc(20 * 1024 * 1024, 7);
    file.write("头", 0);
    const res = await fetch(`${a.url}/d/${up.id}/api/uploads?name=big.bin`, {
      method: "POST",
      headers: { cookie: a.cookie, origin: a.url, "content-type": "application/octet-stream" },
      body: file,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ size: file.length, sha: createHash("sha256").update(file).digest("hex") });

    const ranged = await fetch(`${a.url}/d/${up.id}/api/uploads/u1/v.mp4`, { headers: { cookie: a.cookie, range: "bytes=0-3" } });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("content-range")).toBe("bytes 0-3/10");
    expect(await ranged.text()).toBe("got bytes=0-3");
  });

  it("对方连不上：502 device_offline", async () => {
    const { a, up } = await entryAndUpstream();
    await up.close();
    await waitFor(() => !a.mesh.isOnline(up.id));
    const res = await a.browser(`/d/${up.id}/api/state`);
    expect(res.status).toBe(502);
    expect(((await res.json()) as { code: string }).code).toBe("device_offline");
  });

  it("未知设备、不合规的编号、../ 之类的路径：404，不发出去", async () => {
    const { a, up, seen } = await entryAndUpstream();
    for (const path of [
      `/d/${randomUUID()}/api/state`,
      `/d/${up.id.toUpperCase()}/api/state`,
      `/d/..%2f${up.id}/api/state`,
      `/d/${up.id}/api/../auth?token=x`,
      `/d/${up.id}/api/%2e%2e/auth`,
      `/d/${up.id}/auth`,
      `/d/http:%2f%2fevil.com/api/state`,
    ]) {
      expect(await rawGet(a, path), path).toBe(404);
    }
    expect(seen.filter((x) => x.url !== API_PATHS.peerTrust)).toEqual([]);
  });

  it("只转给信任表里的设备：登录了、还没批准的不转", async () => {
    const { a, relay } = await entryAndUpstream();
    const pending = await startTestMeshNode(relay, randomUUID());
    await loginNode(pending);
    expect(pending.mesh.status().state).toBe("awaiting_approval");
    expect((await a.browser(`/d/${pending.id}/api/state`)).status).toBe(404);
    expect(pending.requests).toEqual([]);
  });

  it("要浏览器登录；改状态的请求 Origin 要同源", async () => {
    const { a, up, seen } = await entryAndUpstream();
    expect((await fetch(`${a.url}/d/${up.id}/api/state`)).status).toBe(401);
    const cross = await fetch(`${a.url}/d/${up.id}/api/conversations/1/stop`, { method: "POST", headers: { cookie: a.cookie, origin: "http://evil.com" } });
    expect(cross.status).toBe(403);
    expect(seen).toEqual([]);
  });

  it("acceptsGzip：识别 gzip、x-gzip、q 权重与 * 通配", () => {
    expect(acceptsGzip(undefined)).toBe(false);
    expect(acceptsGzip("identity")).toBe(false);
    expect(acceptsGzip("deflate, br")).toBe(false);
    expect(acceptsGzip("gzip, deflate, br")).toBe(true);
    expect(acceptsGzip("x-gzip;q=0.5")).toBe(true);
    expect(acceptsGzip("gzip;q=0, identity;q=1")).toBe(false);
    expect(acceptsGzip("gzip;q=0, *;q=1")).toBe(false);
    expect(acceptsGzip("*;q=0.8")).toBe(true);
    expect(acceptsGzip("*;q=0")).toBe(false);
  });

  it("跨设备转发支持 gzip：客户端支持 gzip 时向上游传 accept-encoding: gzip，下游收到 gzip 压缩流与沙箱头", async () => {
    const bigPayload = JSON.stringify({ seq: 42, text: "跨设备状态快照压缩测试-".repeat(500) });
    const { a, up, seen } = await entryAndUpstream((s, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json; charset=utf-8");
      if (s.headers["accept-encoding"] === "gzip") {
        const gz = gzipSync(Buffer.from(bigPayload, "utf8"));
        res.setHeader("content-encoding", "gzip");
        res.setHeader("content-length", String(gz.length));
        res.end(gz);
      } else {
        res.end(bigPayload);
      }
    });
    const rawWire = await new Promise<{ statusCode: number; headers: IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port: a.port,
          path: `/d/${up.id}/api/state`,
          headers: { host: `127.0.0.1:${a.port}`, cookie: a.cookie, "accept-encoding": "gzip" },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve({ statusCode: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(seen[0]!.headers["accept-encoding"]).toBe("gzip");
    expect(rawWire.statusCode).toBe(200);
    expect(rawWire.headers["content-encoding"]).toBe("gzip");
    expect(rawWire.headers.vary).toContain("Accept-Encoding");
    expect(rawWire.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
    expect(rawWire.headers["x-content-type-options"]).toBe("nosniff");
    expect(rawWire.body.length).toBeLessThan(Buffer.byteLength(bigPayload, "utf8") / 5);
    expect(gunzipSync(rawWire.body).toString("utf8")).toBe(bigPayload);
  });
});

describe("转发到真的设备", () => {
  it("没有请求体的 POST、DELETE，带 JSON 的 POST：对方照常处理", async () => {
    const { devices } = await startTestAccount(2);
    const [a, b] = devices as [TestDevice, TestDevice];
    expect((await a.browser(`/d/${b.id}${API_PATHS.stop(1)}`, { method: "POST" })).status).toBe(202);
    expect(b.ledger.stopped).toEqual([1]);
    const posted = await a.browser(`/d/${b.id}${API_PATHS.messages(1)}`, { method: "POST", body: { clientId: "c1", text: "你好" } });
    expect(posted.status).toBe(200);
    expect(b.ledger.posted.map((p) => p.text)).toEqual(["你好"]);
    expect((await a.browser(`/d/${b.id}/api/triggers/9`, { method: "DELETE" })).status).toBe(204);
    expect(b.ledger.triggerCalls).toEqual([{ call: "remove", args: [9] }]);
  });
});

describe("WebSocket 转发", () => {
  async function snapshotCursor(entry: TestDevice, prefix = ""): Promise<ChangeCursor> {
    const response = await entry.browser(`${prefix}${API_PATHS.state}`);
    expect(response.status).toBe(200);
    const { bootId, seq } = (await response.json()) as ChangeCursor;
    return { bootId, seq };
  }

  it("forwards input and output on a trusted device's terminal socket", async () => {
    const { a, up } = await entryAndUpstream();
    const path = API_PATHS.terminalWs(randomUUID());
    const paths: string[] = [];
    upstreamWebSocket(up).on("connection", (socket, req) => {
      paths.push(req.url!);
      socket.on("message", () => socket.send(JSON.stringify({ type: "output", data: "ready" })));
    });
    const ws = open(a, `/d/${up.id}${path}`);
    try {
      await ws.opened;
      ws.socket.send(JSON.stringify({ type: "input", data: "\r" }));
      await expect.poll(() => ws.messages).toContainEqual({ type: "output", data: "ready" });
      expect(paths).toEqual([path]);
      expect(ws.frames).not.toContain(WS_UPSTREAM_OPEN_TEXT);
    } finally {
      ws.socket.close();
    }
  });

  it("uses the target boot and forwards its resync when the entry boot is used instead", async () => {
    const [entry, target] = await paired();
    const prefix = `/d/${target.id}`;
    const [entryCursor, targetCursor] = await Promise.all([snapshotCursor(entry), snapshotCursor(entry, prefix)]);
    expect(entryCursor.bootId).not.toBe(targetCursor.bootId);
    target.ledger.emitHealthChange("retained");
    const ws = open(entry, `${prefix}${API_PATHS.ws}${encodeChangeStreamQuery({ ...targetCursor, bootId: entryCursor.bootId })}`);
    try {
      await ws.opened;
      await expect.poll(() => ws.messages).toEqual([{ type: "resync" }]);
      expect(target.ledger.changesSinceCalls).toEqual([]);
      const live = target.ledger.emitHealthChange("live");
      await expect.poll(() => ws.messages).toEqual([{ type: "resync" }, live]);
    } finally {
      ws.socket.close();
    }
  });

  it("forwards the compound query unchanged and relays a legacy target's resync before live changes", async () => {
    const { a, up } = await entryAndUpstream();
    const query = encodeChangeStreamQuery({ bootId: randomUUID(), seq: 100 });
    const live = a.ledger.emitHealthChange("legacy live");
    const paths: string[] = [];
    upstreamWebSocket(up).on("connection", (socket, req) => {
      paths.push(req.url!);
      const since = new URL(req.url!, "http://localhost").searchParams.get("since");
      if (since !== null && !/^(0|[1-9]\d*)$/.test(since)) socket.send(JSON.stringify({ type: "resync" }));
      socket.send(JSON.stringify(live));
    });
    const ws = open(a, `/d/${up.id}${API_PATHS.ws}${query}`);
    try {
      await ws.opened;
      await expect.poll(() => ws.messages).toEqual([{ type: "resync" }, live]);
      expect(paths).toEqual([`${API_PATHS.ws}${query}`]);
    } finally {
      ws.socket.close();
    }
  });

  async function paired(): Promise<[TestDevice, TestDevice]> {
    const { devices } = await startTestAccount(2, { serverOptions: { peerProxy: { pingMs: 200 } } });
    return devices as [TestDevice, TestDevice];
  }

  function open(a: TestDevice, path: string, origin = a.url) {
    const socket = new WebSocket(`ws://127.0.0.1:${a.port}${path}`, { headers: { cookie: a.cookie, origin } });
    const messages: unknown[] = [];
    const frames: string[] = [];
    socket.on("message", (data) => {
      const text = String(data);
      frames.push(text);
      if (text !== WS_UPSTREAM_OPEN_TEXT) messages.push(JSON.parse(text));
    });
    const closed = new Promise<{ code: number; reason: string }>((resolve) => socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() })));
    const opened = new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
      socket.once("unexpected-response", (req, res) => {
        req.destroy();
        reject(new Error(`HTTP ${res.statusCode}`));
      });
    });
    return { socket, messages, frames, closed, opened };
  }

  const probe = (id: number) => JSON.stringify({ type: "replay.probe", id } satisfies ReplayProbeMessage);

  it("sends a coalescing tail before ready only to the probing socket", async () => {
    const channel = createStreamChannel({ coalesceMs: 60_000 });
    const ledger = { ...new FakeLedger().asLedger(), onStream: channel.subscribe };
    const entry = await startTestDevice({ relay: await startTestRelay(), serverOptions: { ledger } });
    const input = { sessionId: 10, conversationId: 1 };
    channel.push({ ...input, delta: "first" });
    channel.push({ ...input, delta: "pending" });
    const ws = open(entry, API_PATHS.ws);
    const legacy = open(entry, API_PATHS.ws);
    try {
      await Promise.all([ws.opened, legacy.opened]);
      legacy.socket.send(probe(-1));
      ws.socket.send(probe(7));
      ws.socket.send(probe(7));
      ws.socket.send(probe(8));
      await expect.poll(() => ws.messages.at(-1)).toEqual({ type: "replay.ready", id: 8 });
      channel.clear(10);
      const clear = { type: "session.stream", ...input, mode: "clear" };
      const first = { type: "session.stream", ...input, mode: "reset", delta: "first" };
      await expect.poll(() => legacy.messages.at(-1)).toMatchObject(clear);
      await expect.poll(() => ws.messages.at(-1)).toMatchObject(clear);
      expect(legacy.messages).toMatchObject([first, clear]);
      expect(ws.messages).toMatchObject([
        first,
        { type: "session.stream", ...input, mode: "append", delta: "pending" },
        { type: "replay.ready", id: 7 },
        { type: "replay.ready", id: 7 },
        { type: "replay.ready", id: 8 },
        clear,
      ]);
    } finally {
      channel.close();
      ws.socket.close();
      legacy.socket.close();
    }
  });

  it.each(["local", "LAN", "relay"])("orders replay probes after history and every stream frame via %s", async (route) => {
    const { devices } = await startTestAccount(route === "local" ? 1 : 2, { lan: route !== "relay" });
    const entry = devices[0]!;
    const target = devices.at(-1)!;
    const prefix = entry === target ? "" : `/d/${target.id}`;
    const cursor = await snapshotCursor(entry, prefix);
    const first = target.ledger.emitHealthChange("one");
    const second = target.ledger.emitHealthChange("two");
    const input = { sessionId: 10, conversationId: 1 };
    const chunk = "a".repeat(STREAMING_DELTA_MAX_CHARS_PER_FRAME);
    target.ledger.streams.push({ ...input, delta: chunk + "tail" });
    const ws = open(entry, `${prefix}${API_PATHS.ws}${encodeChangeStreamQuery(cursor)}`);
    try {
      await ws.opened;
      ws.socket.send(probe(7));
      await expect.poll(() => ws.messages.length).toBe(5);
      expect(ws.messages).toMatchObject([
        first,
        second,
        { type: "session.stream", ...input, mode: "reset", delta: chunk },
        { type: "session.stream", ...input, mode: "append", delta: "tail" },
        { type: "replay.ready", id: 7 },
      ]);
      expect(target.ledger.currentSeq).toBe(second.seq);
      const live = target.ledger.emitHealthChange(null);
      ws.socket.send(probe(8));
      await expect.poll(() => ws.messages.slice(5)).toEqual([live, { type: "replay.ready", id: 8 }]);
    } finally {
      ws.socket.close();
    }
  });

  it("ignores malformed probes and replies only to the requesting socket", async () => {
    const entry = await startTestDevice({ relay: await startTestRelay() });
    const ws = open(entry, API_PATHS.ws);
    const legacy = open(entry, API_PATHS.ws);
    try {
      await Promise.all([ws.opened, legacy.opened]);
      ws.socket.send(Buffer.from(probe(1)));
      for (const id of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "2", null, true, [], {}, undefined]) {
        ws.socket.send(JSON.stringify({ type: "replay.probe", id }));
      }
      for (const text of ["{", "null", "[]", " ".repeat(WS_CLIENT_MESSAGE_MAX_CHARS) + probe(3), '{"type":"replay.ready","id":4}']) ws.socket.send(text);
      ws.socket.send(probe(Number.MAX_SAFE_INTEGER));
      ws.socket.send(probe(1));
      await expect.poll(() => ws.messages).toEqual([{ type: "replay.ready", id: Number.MAX_SAFE_INTEGER }, { type: "replay.ready", id: 1 }]);
      const live = entry.ledger.emitHealthChange("after probes");
      await expect.poll(() => legacy.messages).toEqual([live]);
    } finally {
      ws.socket.close();
      legacy.socket.close();
    }
  });

  it("forwards a replay probe to a legacy target without answering on its behalf", async () => {
    const change = { type: "resync" };
    const { a, peer } = await silentUpstream({}, (socket) => {
      socket.on("message", (data) => {
        if (String(data) === probe(9)) socket.send(JSON.stringify(change));
      });
    });
    const ws = open(a, `/d/${peer.id}${API_PATHS.ws}`);
    try {
      await ws.opened;
      ws.socket.send(probe(9));
      await expect.poll(() => ws.frames).toEqual([WS_UPSTREAM_OPEN_TEXT, JSON.stringify(change)]);
    } finally {
      ws.socket.close();
    }
  });

  it("带 since 转发：先补齐，再收新变化；浏览器关了，对方那条也关", async () => {
    const [a, b] = await paired();
    const cursor = await snapshotCursor(a, `/d/${b.id}`);
    const first = b.ledger.emitHealthChange("x");
    const ws = open(a, `/d/${b.id}${API_PATHS.ws}${encodeChangeStreamQuery(cursor)}`);
    await ws.opened;
    await expect.poll(() => ws.messages.map((m) => (m as { seq?: number }).seq)).toEqual([first.seq]);
    const second = b.ledger.emitHealthChange(null);
    await expect.poll(() => ws.messages.map((m) => (m as { seq?: number }).seq)).toEqual([first.seq, second.seq]);
    expect(b.ledger.listenerCount).toBe(1);
    ws.socket.close(1000);
    await ws.closed;
    await expect.poll(() => b.ledger.listenerCount).toBe(0);
  });

  it("relays stream resets, appends and clears without advancing either durable cursor", async () => {
    const [entry, target] = await paired();
    const prefix = `/d/${target.id}`;
    const cursor = await snapshotCursor(entry, prefix);
    const original = entry.ledger.currentSeq;
    const input = { sessionId: 10, conversationId: 1 };
    target.ledger.streams.push({ ...input, delta: "First" });
    const ws = open(entry, `${prefix}${API_PATHS.ws}${encodeChangeStreamQuery(cursor)}`);
    try {
      await ws.opened;
      await expect.poll(() => ws.messages).toHaveLength(1);
      target.ledger.streams.push({ ...input, delta: " line" });
      await expect.poll(() => ws.messages).toHaveLength(2);
      target.ledger.streams.clear(input.sessionId);
      await expect.poll(() => ws.messages).toMatchObject([
        { type: "session.stream", ...input, mode: "reset", delta: "First" },
        { type: "session.stream", ...input, mode: "append", delta: " line" },
        { type: "session.stream", ...input, mode: "clear" },
      ]);
      expect(target.ledger.currentSeq).toBe(cursor.seq);
      expect(entry.ledger.currentSeq).toBe(original);
    } finally {
      ws.socket.close();
    }
  });

  it("对方关了：浏览器那条也关", async () => {
    const [a, b] = await paired();
    const ws = open(a, `/d/${b.id}${API_PATHS.ws}`);
    await ws.opened;
    await expect.poll(() => b.ledger.listenerCount).toBe(1);
    await b.stop();
    await ws.closed;
  });

  it("对方连不上：握手后马上用 4502 device_offline 关", async () => {
    const [a, b] = await paired();
    await b.stop();
    await waitFor(() => !a.mesh.isOnline(b.id));
    const ws = open(a, `/d/${b.id}${API_PATHS.ws}`);
    expect(await ws.closed).toEqual({ code: DEVICE_OFFLINE_WS_CLOSE_CODE, reason: DEVICE_OFFLINE_REASON });
    expect(ws.frames).toEqual([]);
  });

  it("only retires the pool for an abnormal upstream change-stream close", async () => {
    const { a, up } = await entryAndUpstream();
    const wss = upstreamWebSocket(up);
    const prefix = `/d/${up.id}`;
    const agent = a.mesh.dialer.agentFor(up.id);
    await (await a.browser(`${prefix}/api/state`)).text();
    const generation = agent.invalidateIdle;
    for (const path of [API_PATHS.terminalWs(randomUUID()), API_PATHS.ws]) {
      const ws = open(a, prefix + path);
      await ws.opened;
      const client = await waitFor(() => [...wss.clients][0]);
      if (path === API_PATHS.ws) ws.socket.close();
      else client.terminate();
      await ws.closed;
      await waitFor(() => wss.clients.size === 0);
      expect(agent.invalidateIdle).toBe(generation);
    }
    const ws = open(a, prefix + API_PATHS.ws);
    await ws.opened;
    (await waitFor(() => [...wss.clients][0])).terminate();
    await ws.closed;
    expect(agent.invalidateIdle).not.toBe(generation);
    await waitFor(() => Object.keys(agent.freeSockets).length === 0);
  });

  it("keeps upgraded sockets through idle eviction and closes both when the device is forgotten", async () => {
    const { a, up } = await entryAndUpstream();
    const wss = upstreamWebSocket(up);
    const streams = [API_PATHS.ws, API_PATHS.terminalWs(randomUUID())].map((path) => open(a, `/d/${up.id}${path}`));
    await Promise.all(streams.map((ws) => ws.opened));
    await waitFor(() => wss.clients.size === 2);
    a.mesh.dialer.networkChanged();
    for (const client of wss.clients) client.send(JSON.stringify({ type: "output", data: "active" }));
    await waitFor(() => streams.every((ws) => ws.messages.length === 1));
    a.mesh.dialer.forget(up.id);
    await Promise.all(streams.map((ws) => ws.closed));
    await waitFor(() => wss.clients.size === 0);
  });

  it("对方不回心跳（断网、睡着）：4502 device_offline", async () => {
    // 假上游：握手成功，但不回 pong
    const { a, up } = await entryAndUpstream(undefined, { serverOptions: { peerProxy: { pingMs: 100 } } });
    const wss = upstreamWebSocket(up, { autoPong: false });
    const agent = a.mesh.dialer.agentFor(up.id);
    const generation = agent.invalidateIdle;
    const ws = open(a, `/d/${up.id}${API_PATHS.ws}`);
    await ws.opened;
    expect(await ws.closed).toEqual({ code: DEVICE_OFFLINE_WS_CLOSE_CODE, reason: DEVICE_OFFLINE_REASON });
    expect(agent.invalidateIdle).not.toBe(generation);
    for (const client of wss.clients) client.terminate();
  });

  /** 假上游：握手成功；连上时 onConnection 决定发什么。 */
  async function silentUpstream(entry: Omit<TestDeviceOptions, "relay">, onConnection: (socket: WebSocket) => void = () => {}) {
    const { a, up } = await entryAndUpstream(undefined, entry);
    upstreamWebSocket(up).on("connection", onConnection);
    return { a, peer: up };
  }

  it("confirms only after the device accepts the stream, once and ahead of its first frame", async () => {
    const { a, up } = await entryAndUpstream(undefined, { serverOptions: { peerProxy: { heartbeatMs: 20 } } });
    const change = { seq: 1, type: "health.updated", data: { health: { key: "x", problem: null } } };
    const wss = new WebSocketServer({ noServer: true });
    let accept: (() => void) | undefined;
    up.http.on("upgrade", (req, socket, head) => {
      accept = () => wss.handleUpgrade(req, socket, head, (ws) => ws.send(JSON.stringify(change)));
    });
    const ws = open(a, `/d/${up.id}${API_PATHS.ws}`);
    try {
      await ws.opened;
      await expect.poll(() => accept !== undefined && ws.frames.length >= 3).toBe(true);
      expect(new Set(ws.frames)).toEqual(new Set([WS_HEARTBEAT_TEXT]));
      accept!();
      await expect.poll(() => ws.frames).toContain(JSON.stringify(change));
      await sleep(50);
      expect(ws.frames.filter((f) => f !== WS_HEARTBEAT_TEXT)).toEqual([WS_UPSTREAM_OPEN_TEXT, JSON.stringify(change)]);
    } finally {
      ws.socket.close();
    }
  });

  it("announces in its own snapshot that it confirms devices", async () => {
    const [entry] = await paired();
    expect(((await (await entry.browser(API_PATHS.state)).json()) as StateSnapshot).server.confirmsUpstream).toBe(true);
  });

  it("入口自己给浏览器那条发心跳：对方什么都不发（老版本、没变化）也一样", async () => {
    const { a, peer } = await silentUpstream({ serverOptions: { peerProxy: { heartbeatMs: 40 } } });
    const ws = open(a, `/d/${peer.id}${API_PATHS.ws}`);
    await ws.opened;
    await expect.poll(() => ws.messages.length).toBeGreaterThanOrEqual(2);
    expect(ws.frames.filter((f) => f !== WS_HEARTBEAT_TEXT)).toEqual([WS_UPSTREAM_OPEN_TEXT]);
    ws.socket.close();
  });

  it("对方发来的心跳不转（一跳一份），别的照转", async () => {
    const change = { seq: 1, type: "health.updated", data: { health: { key: "x", problem: null } } };
    const { a, peer } = await silentUpstream({ serverOptions: { peerProxy: { heartbeatMs: 60_000 } } }, (socket) => {
      socket.send(WS_HEARTBEAT_TEXT);
      socket.send(JSON.stringify(change));
    });
    const ws = open(a, `/d/${peer.id}${API_PATHS.ws}`);
    await ws.opened;
    await expect.poll(() => ws.frames.length).toBe(2);
    await sleep(50);
    expect(ws.frames).toEqual([WS_UPSTREAM_OPEN_TEXT, JSON.stringify(change)]);
    ws.socket.close();
  });

  it("握手 Origin 不同源：403（防跨站劫持 WebSocket）；未知设备 404 不升级", async () => {
    const [a, b] = await paired();
    const cross = open(a, `/d/${b.id}${API_PATHS.ws}`, "http://evil.com");
    await expect(cross.opened).rejects.toThrow("HTTP 403");
    const unknown = open(a, `/d/${randomUUID()}${API_PATHS.ws}`);
    await expect(unknown.opened).rejects.toThrow("HTTP 404");
    // 本机的 /api/ws 也一样；被拒的握手连接要断掉（不然关机时一直等它，afterEach 会超时）
    const local = open(a, API_PATHS.ws, "http://evil.com");
    await expect(local.opened).rejects.toThrow("HTTP 403");
  });

  it("退出登录：经入口转发的 WebSocket 也当场关", async () => {
    const [a, b] = await paired();
    const ws = open(a, `/d/${b.id}${API_PATHS.ws}`);
    await ws.opened;
    await sleep(20);
    expect((await a.browser(API_PATHS.logoutAll, { method: "POST" })).status).toBe(204);
    expect((await ws.closed).code).toBe(1008);
  });
});

describe("peer HTTP recovery", () => {
  it("redials a stale read once before headers and never replays other requests", async () => {
    let resets = 0;
    const { a, up, seen } = await entryAndUpstream(({ url }, res) => {
      if (resets > 0) {
        resets--;
        res.socket!.destroy();
      } else if (url.endsWith("?partial")) {
        res.writeHead(200, { "content-type": "application/json" }).write("{", () => res.destroy());
      } else {
        res.writeHead(url.endsWith("?error") ? 503 : 200).end("{}");
      }
    });
    const request = (path: string, init?: Parameters<typeof a.browser>[1]) => a.browser(`/d/${up.id}/api/${path}`, init);
    const warm = async () => {
      resets = 0;
      expect(await (await request("state")).text()).toBe("{}");
      seen.length = 0;
    };
    for (const path of ["state", "pms/1/pending-cards", "pms/1/pending-cards?view=waiting&cursor=1.0.5.50.mac", "pms/2/task-groups", "pms/1/completed", "conversations/3/messages?before=5"]) {
      await warm();
      resets = 1;
      expect((await request(path)).status, path).toBe(200);
      expect(seen.map((s) => s.url)).toEqual([`/api/${path}`, `/api/${path}`]);
    }
    await warm();
    resets = 3;
    expect((await request("state")).status).toBe(502);
    expect(seen).toHaveLength(2);
    expect((await request("state")).status).toBe(502);
    expect(seen).toHaveLength(3);

    for (const path of ["state?partial", "state?error", "providers/test/auth/start", "state/other", "uploads/file", "state"]) {
      await warm();
      if (!path.includes("?")) resets = 1;
      const res = await request(path, path === "state" ? { headers: { range: "bytes=0-3" } } : {});
      expect(res.status, path).toBe(path === "state?error" ? 503 : 502);
      expect(seen, path).toHaveLength(1);
    }
  });

  it("dials fresh for writes and leaves each lost response for reconciliation", async () => {
    const sockets: ServerResponse["socket"][] = [];
    const { a, up, seen } = await entryAndUpstream(({ method }, res) => {
      sockets.push(res.socket);
      if (method === "GET") res.end("{}");
      else res.socket!.destroy();
    });
    const prefix = `/d/${up.id}/api`;
    await (await a.browser(`${prefix}/state`)).text();
    for (const path of ["conversations/1/messages", "providers/test/auth/submit", "uploads", "state"]) {
      const res = await a.browser(`${prefix}/${path}`, { method: "POST", body: { id: path } });
      expect(res.status).toBe(502);
      expect(seen.filter((s) => s.method === "POST" && s.url === `/api/${path}`)).toHaveLength(1);
    }
    expect(new Set(sockets).size).toBe(5);
    await (await a.browser(`${prefix}/state`)).text();
    expect(sockets.at(-1)).toBe(sockets[0]);
  });
});
