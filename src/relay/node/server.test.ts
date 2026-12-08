import { once } from "node:events";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { DEVICE_A, DEVICE_B, DEVICE_C, makeIdentity, tempDir } from "../../daemon/mesh/test-helpers.ts";
import type { MeshIdentity } from "../../daemon/mesh/identity.ts";
import { createRelayClient, registerWithRelay } from "../../daemon/mesh/relay-client.ts";
import { signTrustStatement } from "../../daemon/mesh/trust.ts";
import type { DeviceId } from "../../shared/api.ts";
import { RELAY_CHECKPOINT_PER_IP_PER_MINUTE, RELAY_CONCURRENT_SOCKETS_PER_IP, RELAY_REGISTER_PER_IP_PER_MINUTE } from "../../shared/limits.ts";
import type { AccountId } from "../../shared/mesh.ts";
import {
  RELAY_PATHS,
  RELAY_PROTOCOL_VERSION,
  encodeRelayFrame,
  newRelayToken,
  parseRelayServerFrame,
  relayControlMessage,
  relayRegisterMessage,
  type RelayRevocationEnvelope,
  type RelayServerFrame,
} from "../protocol.ts";
import { runRelayCli } from "./main.ts";
import { startNodeRelay, type RunningNodeRelay } from "./server.ts";

const USERS: Record<string, { id: number; login: string }> = { tok_alice: { id: 1, login: "alice" }, tok_bob: { id: 2, login: "bob" } };
const fakeGithub = (async (input: string | URL | Request, init?: RequestInit) => {
  const auth = (init?.headers as Record<string, string>).authorization ?? "";
  const user = USERS[auth.replace("Bearer ", "")];
  return user === undefined ? new Response("{}", { status: 401 }) : Response.json(user);
}) as typeof fetch;

const running: RunningNodeRelay[] = [];
afterEach(async () => {
  for (const relay of running.splice(0)) await relay.close();
});

async function start(dbFile = join(tempDir(), "relay.sqlite"), logs: string[] = []) {
  const relay = await startNodeRelay({ port: 0, dbFile, publicOrigin: "http://relay.test", fetch: fakeGithub, log: (l) => logs.push(l) });
  running.push(relay);
  return { relay, base: `http://127.0.0.1:${relay.port}`, ws: `ws://127.0.0.1:${relay.port}`, dbFile, logs };
}

async function register(base: string, identity: MeshIdentity, token: string) {
  const res = await fetch(`${base}/v1/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      provider: "github",
      token,
      device: { id: identity.deviceId, name: "dev", platform: "linux", certPem: identity.certPem, publicKey: identity.publicKey },
      signature: identity.sign(relayRegisterMessage({ relayOrigin: "http://relay.test", provider: "github", device: identity.deviceId, fingerprint: identity.fingerprint })),
    }),
  });
  return { status: res.status, body: (await res.json()) as { accountId: AccountId; state: string; error?: string } };
}

class ControlClient {
  readonly frames: RelayServerFrame[] = [];
  private waiters: Array<() => void> = [];
  readonly socket: WebSocket;
  constructor(socket: WebSocket) {
    this.socket = socket;
    socket.on("message", (data) => {
      const frame = parseRelayServerFrame(String(data));
      if (frame !== null) this.frames.push(frame);
      for (const w of this.waiters.splice(0)) w();
    });
  }
  async waitFor<T extends RelayServerFrame["type"]>(type: T, match: (f: Extract<RelayServerFrame, { type: T }>) => boolean = () => true): Promise<Extract<RelayServerFrame, { type: T }>> {
    for (;;) {
      const found = this.frames.find((f): f is Extract<RelayServerFrame, { type: T }> => f.type === type && match(f as Extract<RelayServerFrame, { type: T }>));
      if (found !== undefined) return found;
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }
  send(frame: Parameters<typeof encodeRelayFrame>[0]) {
    this.socket.send(encodeRelayFrame(frame));
  }
}

async function login(ws: string, identity: MeshIdentity, accountId: AccountId) {
  const socket = new WebSocket(ws + RELAY_PATHS.control(accountId));
  const client = new ControlClient(socket);
  const { nonce } = await client.waitFor("challenge");
  client.send({ type: "hello", device: identity.deviceId, version: RELAY_PROTOCOL_VERSION, signature: identity.sign(relayControlMessage({ relayOrigin: "http://relay.test", accountId, device: identity.deviceId, nonce })) });
  const welcome = await client.waitFor("welcome");
  return { client, session: welcome.session };
}

describe("startNodeRelay", () => {
  it("port 给 0 时随便挑一个空端口，返回实际端口", async () => {
    const { relay } = await start();
    expect(relay.port).toBeGreaterThan(0);
  });

  it("POST /v1/register 用假 GitHub 验过后把设备登记进账号", async () => {
    const { base } = await start();
    const a = await makeIdentity(DEVICE_A);
    const ok = await register(base, a, "tok_alice");
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ state: "active" });
    expect(ok.body.accountId).toMatch(/^acct_/);
    expect((await register(base, a, "tok_nobody")).status).toBe(401);
  });

  it("控制连接和数据通道按 RELAY_PATHS 接到对应账号的 RelayAccountRoom", async () => {
    const { base, ws } = await start();
    const a = await makeIdentity(DEVICE_A);
    const b = await makeIdentity(DEVICE_B);
    const { body } = await register(base, a, "tok_alice");
    await register(base, b, "tok_alice");
    const ca = await login(ws, a, body.accountId);
    ca.client.send({ type: "device.activate", id: DEVICE_B });
    await ca.client.waitFor("devices", (f) => f.devices.every((d) => d.state === "active"));
    const cb = await login(ws, b, body.accountId);
    const channel = newRelayToken();
    ca.client.send({ type: "dial", to: DEVICE_B, channel });
    await cb.client.waitFor("incoming");
    const endA = new WebSocket(`${ws}${RELAY_PATHS.channel(body.accountId, channel)}?device=${DEVICE_A}&session=${ca.session}`);
    const endB = new WebSocket(`${ws}${RELAY_PATHS.channel(body.accountId, channel)}?device=${DEVICE_B}&session=${cb.session}`);
    await Promise.all([once(endA, "open"), once(endB, "open")]);
    endA.send(Buffer.from([0x17, 3, 3, 0, 1, 42]));
    const [data] = await once(endB, "message");
    expect([...(data as Buffer)]).toEqual([0x17, 3, 3, 0, 1, 42]);
    endA.close();
    await once(endB, "close");
  });

  it("两个账号的设备互相看不到、拨不通", async () => {
    const { base, ws } = await start();
    const a = await makeIdentity(DEVICE_A);
    const c = await makeIdentity(DEVICE_C);
    const alice = await register(base, a, "tok_alice");
    const bob = await register(base, c, "tok_bob");
    expect(alice.body.accountId).not.toBe(bob.body.accountId);
    const ca = await login(ws, a, alice.body.accountId);
    const welcome = await ca.client.waitFor("welcome");
    expect(welcome.devices.map((d) => d.id)).toEqual([DEVICE_A]);
    const channel = newRelayToken();
    ca.client.send({ type: "dial", to: DEVICE_C, channel });
    expect((await ca.client.waitFor("dial.failed")).code).toBe("unknown_device");
    // 拿 bob 的设备登 alice 的账号：中继不认
    const socket = new WebSocket(ws + RELAY_PATHS.control(alice.body.accountId));
    const intruder = new ControlClient(socket);
    const { nonce } = await intruder.waitFor("challenge");
    intruder.send({ type: "hello", device: DEVICE_C, version: 1, signature: c.sign(relayControlMessage({ relayOrigin: "http://relay.test", accountId: alice.body.accountId, device: DEVICE_C, nonce })) });
    expect((await intruder.waitFor("error")).code).toBe("unknown_device");
  });

  it("重启后设备表和中心顺序还在，在线和租约从头来", async () => {
    const first = await start();
    const a = await makeIdentity(DEVICE_A);
    const { body } = await register(first.base, a, "tok_alice");
    const ca = await login(first.ws, a, body.accountId);
    ca.client.send({ type: "lease.claim", name: "feishu" });
    await ca.client.waitFor("lease", (f) => f.grant?.holder === DEVICE_A);
    await first.relay.close();
    running.splice(running.indexOf(first.relay), 1);
    const second = await start(first.dbFile);
    const again = await login(second.ws, a, body.accountId);
    const welcome = await again.client.waitFor("welcome");
    expect(welcome.devices.map((d) => d.id)).toEqual([DEVICE_A]);
    expect(welcome.priority).toEqual([DEVICE_A]);
    expect((await again.client.waitFor("lease")).grant).toBeNull();
    again.client.send({ type: "lease.claim", name: "feishu" });
    // epoch 接着上次的往上加
    expect((await again.client.waitFor("lease", (f) => f.grant !== null)).grant!.epoch).toBe(2);
  });

  it("close 后所有连接关掉、端口释放", async () => {
    const { relay, base, ws } = await start();
    const a = await makeIdentity(DEVICE_A);
    const { body } = await register(base, a, "tok_alice");
    const ca = await login(ws, a, body.accountId);
    const closed = once(ca.client.socket, "close");
    await relay.close();
    running.splice(0);
    await closed;
    await expect(fetch(`${base}/v1/register`, { method: "POST" })).rejects.toThrow();
  });

  it("日志里没有数据通道的内容和任何令牌", async () => {
    const logs: string[] = [];
    const { base, ws } = await start(undefined, logs);
    const a = await makeIdentity(DEVICE_A);
    const b = await makeIdentity(DEVICE_B);
    const { body } = await register(base, a, "tok_alice");
    await register(base, b, "tok_alice");
    const ca = await login(ws, a, body.accountId);
    ca.client.send({ type: "device.activate", id: DEVICE_B });
    const cb = await login(ws, b, body.accountId);
    const channel = newRelayToken();
    ca.client.send({ type: "dial", to: DEVICE_B, channel });
    await cb.client.waitFor("incoming");
    const endA = new WebSocket(`${ws}${RELAY_PATHS.channel(body.accountId, channel)}?device=${DEVICE_A}&session=${ca.session}`);
    const endB = new WebSocket(`${ws}${RELAY_PATHS.channel(body.accountId, channel)}?device=${DEVICE_B}&session=${cb.session}`);
    await Promise.all([once(endA, "open"), once(endB, "open")]);
    endA.send(Buffer.from("SECRET-PAYLOAD"));
    await once(endB, "message");
    const text = logs.join("\n");
    expect(logs.length).toBeGreaterThan(0);
    for (const secret of ["SECRET-PAYLOAD", "tok_alice", ca.session, cb.session, channel]) expect(text).not.toContain(secret);
  });

  it("同一 IP 并发 WebSocket 连接超过上限时拒绝升级，关闭后恢复可连", async () => {
    const { base, ws } = await start();
    const a = await makeIdentity(DEVICE_A);
    const { body } = await register(base, a, "tok_alice");
    const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
    const accountAt = (i: number) => `acct_${Array.from({ length: 26 }, (_, k) => alphabet[(i + k) % 32]).join("")}` as AccountId;
    const sockets: WebSocket[] = [];
    try {
      let rejectedStatus: number | null = null;
      for (let i = 0; i < 80; i++) {
        const sock = new WebSocket(ws + RELAY_PATHS.control(accountAt(i)));
        const result = await new Promise<"open" | number>((resolve, reject) => {
          sock.once("open", () => resolve("open"));
          sock.once("unexpected-response", (req, res) => {
            req.destroy();
            resolve(res.statusCode ?? 0);
          });
          sock.once("error", reject);
        });
        if (result === "open") {
          sockets.push(sock);
        } else {
          rejectedStatus = result;
          break;
        }
      }
      expect(rejectedStatus).toBe(429);
      for (const s of sockets.splice(0)) {
        const closed = once(s, "close");
        s.close();
        await closed;
      }
      const after = await login(ws, a, body.accountId);
      after.client.socket.close();
    } finally {
      for (const s of sockets) s.terminate();
    }
  });

  it("累计移除 50 台不同密钥设备后新客户端仍能连上，不抛未捕获异常且不回 HTTP 500", async () => {
    let ipSeq = 0;
    let relayClock = 1_700_000_000_000;
    const forwardedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("http://github.test")) {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        const user = USERS[auth.replace("Bearer ", "")];
        return user === undefined ? new Response("{}", { status: 401 }) : Response.json(user);
      }
      const headers = new Headers(init?.headers);
      headers.set("x-forwarded-for", `198.51.100.${(ipSeq++ % 250) + 1}`);
      return fetch(input, { ...init, headers });
    }) as typeof fetch;
    const relay = await startNodeRelay({
      port: 0,
      dbFile: join(tempDir(), "r-crash.sqlite"),
      fetch: forwardedFetch,
      githubApiOrigin: "http://github.test",
      trustProxy: true,
      now: () => relayClock,
    });
    running.push(relay);
    const url = `http://127.0.0.1:${relay.port}`;
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    const idOf = (n: number) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000` as DeviceId;
    const a = await makeIdentity(idOf(0));
    const { accountId } = await registerWithRelay({
      relayUrl: url,
      githubToken: "tok_alice",
      identity: a,
      device: { id: a.deviceId, name: "a", platform: "linux" },
      fetch: forwardedFetch,
    });
    const c1 = createRelayClient({ relayUrl: url, accountId, identity: a, candidates: () => [], log: () => {} });
    const c2 = createRelayClient({ relayUrl: url, accountId, identity: a, candidates: () => [], log: () => {} });
    try {
      c1.start();
      for (let i = 0; i < 400 && c1.state() !== "connected"; i++) await new Promise((r) => setTimeout(r, 10));
      expect(c1.state()).toBe("connected");
      for (let k = 0; k < 50; k++) {
        relayClock += 1_000;
        const x = await makeIdentity(idOf(1000 + k));
        await registerWithRelay({
          relayUrl: url,
          githubToken: "tok_alice",
          identity: x,
          device: { id: x.deviceId, name: "d", platform: "linux" },
          fetch: forwardedFetch,
        });
        expect(c1.send({ type: "device.activate", id: x.deviceId })).toBe(true);
        await new Promise((r) => setTimeout(r, 15));
        const rev = signTrustStatement({ kind: "revoke", device: x.deviceId, fingerprint: x.fingerprint, by: a.deviceId, at: relayClock + k }, a);
        expect(c1.send({ type: "device.remove", id: x.deviceId, revocation: rev as RelayRevocationEnvelope })).toBe(true);
        await new Promise((r) => setTimeout(r, 15));
      }
      await new Promise((r) => setTimeout(r, 100));
      await c1.close();

      const seenRevoked = new Set<string>();
      c2.on("revocations", (revs) => {
        for (const r of revs) seenRevoked.add(r.statement.device);
      });
      c2.start();
      for (let i = 0; i < 400 && c2.state() !== "connected"; i++) await new Promise((r) => setTimeout(r, 10));
      expect(c2.state()).toBe("connected");
      await new Promise((r) => setTimeout(r, 50));
      expect(seenRevoked.size).toBe(50);
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
      await c1.close();
      await c2.close();
    }
  }, 60_000);

  it("单条控制连接处理异步抛错时记日志并仅关闭该连接，不产生未捕获异常且不影响其他账号", async () => {
    const dbFile = join(tempDir(), "corrupt.sqlite");
    const badAccount = "acct_bbbbbbbbbbbbbbbbbbbbbbbbbb" as AccountId;
    const seedDb = new DatabaseSync(dbFile);
    seedDb.exec("CREATE TABLE IF NOT EXISTS accounts (account_id TEXT PRIMARY KEY, record TEXT NOT NULL)");
    seedDb.prepare("INSERT INTO accounts (account_id, record) VALUES (?, ?)").run(badAccount, "{broken-json");
    seedDb.close();

    const logs: string[] = [];
    const { base, ws } = await start(dbFile, logs);
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      const a = await makeIdentity(DEVICE_A);
      const badSock = new WebSocket(ws + RELAY_PATHS.control(badAccount));
      const badClient = new ControlClient(badSock);
      const ch = await badClient.waitFor("challenge");
      const closedPromise = new Promise<number>((resolve) => badSock.once("close", (code) => resolve(code)));
      badClient.send({
        type: "hello",
        device: DEVICE_A,
        version: RELAY_PROTOCOL_VERSION,
        signature: a.sign(relayControlMessage({ relayOrigin: "http://relay.test", accountId: badAccount, device: DEVICE_A, nonce: ch.nonce })),
      });
      const closeCode = await Promise.race([closedPromise, new Promise<number>((r) => setTimeout(() => r(-1), 1_000))]);
      expect(closeCode).toBe(1011);
      expect(rejections).toEqual([]);
      expect(logs.some((l) => l.includes(badAccount))).toBe(true);

      const { body } = await register(base, a, "tok_alice");
      const ok = await login(ws, a, body.accountId);
      ok.client.socket.close();
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("ignores forwarded headers by default across register, checkpoint, control, and channel routes, honoring them only when trustProxy is enabled", async () => {
    const fixedNow = () => 1_700_000_000_000;
    const spoofedHeaders = (idx: number) => ({
      "x-forwarded-for": `203.0.113.${(idx % 250) + 1}`,
      "cf-connecting-ip": `198.51.100.${(idx % 250) + 1}`,
    });
    const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
    const accountAt = (i: number) => `acct_${Array.from({ length: 26 }, (_, k) => alphabet[(i + k) % 32]).join("")}` as AccountId;
    const postSpoofedRegister = (base: string, idx: number) =>
      fetch(`${base}${RELAY_PATHS.register}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...spoofedHeaders(idx) },
        body: "{}",
      });
    const getSpoofedCheckpoint = (base: string, idx: number) =>
      fetch(`${base}${RELAY_PATHS.leaseCheckpoint(accountAt(0), "feishu")}`, { headers: spoofedHeaders(idx) });
    const attemptWs = (url: string, headers: Record<string, string>, waitMessage = false) =>
      new Promise<{ kind: "open"; sock: WebSocket } | { kind: "rejected"; status: number }>((resolve, reject) => {
        const sock = new WebSocket(url, { headers });
        sock.once(waitMessage ? "message" : "open", () => resolve({ kind: "open", sock }));
        sock.once("unexpected-response", (req, res) => {
          req.destroy();
          resolve({ kind: "rejected", status: res.statusCode ?? 0 });
        });
        sock.once("error", reject);
      });

    const defRelay = await startNodeRelay({
      port: 0,
      dbFile: join(tempDir(), "default-peer.sqlite"),
      publicOrigin: "http://relay.test",
      fetch: fakeGithub,
      now: fixedNow,
    });
    running.push(defRelay);
    const defBase = `http://127.0.0.1:${defRelay.port}`;
    const defWs = `ws://127.0.0.1:${defRelay.port}`;

    const a = await makeIdentity(DEVICE_A);
    const b = await makeIdentity(DEVICE_B);
    const { body } = await register(defBase, a, "tok_alice");
    await register(defBase, b, "tok_alice");

    const sockets: WebSocket[] = [];
    try {
      const ca = await login(defWs, a, body.accountId);
      sockets.push(ca.client.socket);
      ca.client.send({ type: "device.activate", id: DEVICE_B });
      await ca.client.waitFor("devices", (f) => f.devices.every((d) => d.state === "active"));
      const cb = await login(defWs, b, body.accountId);
      sockets.push(cb.client.socket);

      const channel = newRelayToken();
      ca.client.send({ type: "dial", to: DEVICE_B, channel });
      await cb.client.waitFor("incoming");
      const endA = new WebSocket(`${defWs}${RELAY_PATHS.channel(body.accountId, channel)}?device=${DEVICE_A}&session=${ca.session}`, {
        headers: spoofedHeaders(1),
      });
      const endB = new WebSocket(`${defWs}${RELAY_PATHS.channel(body.accountId, channel)}?device=${DEVICE_B}&session=${cb.session}`, {
        headers: spoofedHeaders(2),
      });
      sockets.push(endA, endB);
      await Promise.all([once(endA, "open"), once(endB, "open"), ca.client.waitFor("dial.connected")]);

      const remaining = RELAY_CONCURRENT_SOCKETS_PER_IP - sockets.length;
      for (let i = 0; i < remaining; i++) {
        const res = await attemptWs(defWs + RELAY_PATHS.control(accountAt(i)), spoofedHeaders(i + 10), true);
        expect(res.kind).toBe("open");
        if (res.kind === "open") sockets.push(res.sock);
      }
      expect(sockets).toHaveLength(RELAY_CONCURRENT_SOCKETS_PER_IP);

      const rejectedControl = await attemptWs(defWs + RELAY_PATHS.control(accountAt(200)), spoofedHeaders(200));
      expect(rejectedControl).toEqual({ kind: "rejected", status: 429 });

      const rejectedChannel = await attemptWs(
        `${defWs}${RELAY_PATHS.channel(body.accountId, newRelayToken())}?device=${DEVICE_A}&session=${ca.session}`,
        spoofedHeaders(201),
      );
      expect(rejectedChannel).toEqual({ kind: "rejected", status: 429 });
    } finally {
      for (const s of sockets) s.terminate();
    }

    const defRegisterStatuses: number[] = [];
    for (let i = 0; i <= RELAY_REGISTER_PER_IP_PER_MINUTE - 2; i++) {
      defRegisterStatuses.push((await postSpoofedRegister(defBase, i)).status);
    }
    expect(defRegisterStatuses.slice(0, RELAY_REGISTER_PER_IP_PER_MINUTE - 2).every((s) => s === 400)).toBe(true);
    expect(defRegisterStatuses.at(-1)).toBe(429);

    const defCheckpointStatuses: number[] = [];
    for (let i = 0; i <= RELAY_CHECKPOINT_PER_IP_PER_MINUTE; i++) {
      defCheckpointStatuses.push((await getSpoofedCheckpoint(defBase, i)).status);
    }
    expect(defCheckpointStatuses.slice(0, RELAY_CHECKPOINT_PER_IP_PER_MINUTE).every((s) => s === 401)).toBe(true);
    expect(defCheckpointStatuses[RELAY_CHECKPOINT_PER_IP_PER_MINUTE]).toBe(429);

    const trusted = await startNodeRelay({
      port: 0,
      dbFile: join(tempDir(), "trusted.sqlite"),
      publicOrigin: "http://relay.test",
      trustProxy: true,
      fetch: fakeGithub,
      now: fixedNow,
    });
    running.push(trusted);
    const trustedBase = `http://127.0.0.1:${trusted.port}`;
    const trustedRegisterStatuses: number[] = [];
    for (let i = 0; i <= RELAY_REGISTER_PER_IP_PER_MINUTE; i++) {
      trustedRegisterStatuses.push((await postSpoofedRegister(trustedBase, i)).status);
    }
    expect(trustedRegisterStatuses.every((s) => s === 400)).toBe(true);

    const trustedCheckpointStatuses: number[] = [];
    for (let i = 0; i <= RELAY_CHECKPOINT_PER_IP_PER_MINUTE; i++) {
      trustedCheckpointStatuses.push((await getSpoofedCheckpoint(trustedBase, i)).status);
    }
    expect(trustedCheckpointStatuses.every((s) => s === 401)).toBe(true);
  });

  it("closes promptly instead of hanging on keep-alive when an HTTP request is in flight", async () => {
    let enteredHandler!: () => void;
    const inFlight = new Promise<void>((resolve) => { enteredHandler = resolve; });
    let releaseHandler!: () => void;
    const gate = new Promise<void>((resolve) => { releaseHandler = resolve; });
    const slowGithub = (async (input: string | URL | Request, init?: RequestInit) => {
      enteredHandler();
      await gate;
      return fakeGithub(input, init);
    }) as typeof fetch;
    const relay = await startNodeRelay({
      port: 0,
      dbFile: join(tempDir(), "relay-close-inflight.sqlite"),
      publicOrigin: "http://relay.test",
      fetch: slowGithub,
      log: () => {},
    });
    const base = `http://127.0.0.1:${relay.port}`;
    const a = await makeIdentity(DEVICE_A);
    const pending = register(base, a, "tok_alice").catch(() => null);
    await inFlight;

    const closing = relay.close();
    // Release only after close() has stopped accepting new connections (or already completed).
    await Promise.race([
      closing,
      (async () => {
        for (;;) {
          const stopped = await fetch(`${base}${RELAY_PATHS.health}`).then(
            async (res) => { await res.body?.cancel(); return res.status === 503; },
            () => true,
          );
          if (stopped) return;
        }
      })(),
    ]);
    releaseHandler();

    const outcome = await Promise.race([
      closing.then(() => "closed" as const),
      new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 3_000)),
    ]);
    await pending;
    expect(outcome).toBe("closed");
  });
});

describe("runRelayCli", () => {
  const io = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, io: { stdout: { write: (t: string) => out.push(t) }, stderr: { write: (t: string) => err.push(t) } } };
  };

  it("缺 --port 或 --origin 时打印用法，返回 2", async () => {
    const a = io();
    expect(await runRelayCli(["--origin", "https://relay.test"], a.io)).toBe(2);
    expect(a.err.join("")).toContain("用法");
    const b = io();
    expect(await runRelayCli(["--port", "0"], b.io)).toBe(2);
    const c = io();
    expect(await runRelayCli(["--port", "0", "--origin", "not a url"], c.io)).toBe(2);
  });

  it("收到 SIGTERM 时关掉中继再退出，返回 0", async () => {
    const signals = new EventEmitter();
    const out = io();
    const done = runRelayCli(["--port", "0", "--host", "127.0.0.1", "--origin", "https://relay.test", "--db", join(tempDir(), "r.sqlite")], out.io, signals);
    while (!out.out.join("").includes("中继在听")) await new Promise((r) => setTimeout(r, 10));
    signals.emit("SIGTERM");
    expect(await done).toBe(0);
    expect(out.out.join("")).toContain("中继已关闭");
  });

  it("keeps proxy trust disabled by default in CLI mode and enables it only with --trust-proxy", async () => {
    async function probeCli(extraArgs: string[]): Promise<number[]> {
      const signals = new EventEmitter();
      let resolveListening!: (port: number) => void;
      const listening = new Promise<number>((resolve) => {
        resolveListening = resolve;
      });
      const out = io();
      const cliIo = {
        stderr: out.io.stderr,
        stdout: {
          write(text: string) {
            out.io.stdout.write(text);
            const match = /中继在听 127\.0\.0\.1:(\d+)/u.exec(out.out.join(""));
            if (match) resolveListening(Number(match[1]));
          },
        },
      };
      const done = runRelayCli(
        ["--port", "0", "--host", "127.0.0.1", "--origin", "https://relay.test", "--db", join(tempDir(), "cli.sqlite"), ...extraArgs],
        cliIo,
        signals,
      );
      try {
        const port = await listening;
        const base = `http://127.0.0.1:${port}`;
        const statuses: number[] = [];
        for (let i = 0; i <= RELAY_REGISTER_PER_IP_PER_MINUTE; i++) {
          const res = await fetch(`${base}/v1/register`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-forwarded-for": `203.0.113.${i + 1}` },
            body: "{}",
          });
          statuses.push(res.status);
        }
        return statuses;
      } finally {
        signals.emit("SIGTERM");
        expect(await done).toBe(0);
      }
    }

    const defaultStatuses = await probeCli([]);
    expect(defaultStatuses.slice(0, RELAY_REGISTER_PER_IP_PER_MINUTE).every((s) => s === 400)).toBe(true);
    expect(defaultStatuses[RELAY_REGISTER_PER_IP_PER_MINUTE]).toBe(429);

    const trustedStatuses = await probeCli(["--trust-proxy"]);
    expect(trustedStatuses.every((s) => s === 400)).toBe(true);
  });
});
