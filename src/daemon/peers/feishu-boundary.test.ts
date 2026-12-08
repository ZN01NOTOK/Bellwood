import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { API_PATHS, FEISHU_CONTROL_RETRY_MS, type DeviceId, type FeishuChatView, type FeishuStatusView } from "../../shared/index.ts";
import type { FeishuPeerAppSync } from "../feishu/account-bot.ts";
import { createFeishuLease, createFeishuPeerSync } from "../feishu/mesh.ts";
import { FEISHU_GROUP_MSG_SCOPE, FEISHU_REQUIRED_SCOPES } from "../feishu/scopes.ts";
import { readFeishuSecrets } from "../feishu/secrets.ts";
import { createFeishuService, type FeishuService } from "../feishu/service.ts";
import { createFakeFeishu, type FakeFeishu } from "../feishu/test-helpers.ts";
import { createLedger, type SqliteLedger } from "../ledger/index.ts";
import type { CenterLease } from "../mesh/lease.ts";
import { approveNode, loginNode, startTestRelay, waitFor } from "../mesh/test-helpers.ts";
import { migrate, openDatabase, type Db } from "../store/index.ts";
import { startTestDevice, type TestDevice } from "./test-helpers.ts";

const SECRET = "sec_peer_boundary_secret";
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  while (cleanups.length > 0) await cleanups.pop()!();
});

function fakeLease(holding: { value: boolean }, holderId: DeviceId): CenterLease {
  const listeners = new Set<(h: DeviceId | null) => void>();
  return {
    holding: () => holding.value,
    holder: () => holderId,
    refresh: () => {},
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    close: async () => {},
  };
}

interface FeishuMeshNode {
  device: TestDevice;
  ledger: SqliteLedger;
  feishu: FeishuService;
  fake: FakeFeishu;
  holding: { value: boolean };
  pmId: number;
  secretsFile: string;
  dbFile: string;
  db: Db;
  restartFeishu(nowRef?: () => number): Promise<void>;
}

async function createFeishuMeshPair(options: { centerOn?: "a" | "b"; now?: () => number } = {}): Promise<{ a: FeishuMeshNode; b: FeishuMeshNode }> {
  const relay = await startTestRelay();
  const centerOn = options.centerOn ?? "b";
  const nowFn = options.now ?? Date.now;

  const make = async (name: string, isCenterNode: boolean): Promise<FeishuMeshNode> => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), `feishu-boundary-${name}-`)));
    const dbFile = join(root, "hub.sqlite");
    let db = openDatabase(dbFile);
    migrate(db);
    let ledger = createLedger(db, { pmHomeRoot: join(root, "pm-home"), now: nowFn });
    const pmId = ledger.createPm({ name: `${name}-pm`, persona: "" }).pm.id;
    const fake = createFakeFeishu();
    fake.granted = [...FEISHU_REQUIRED_SCOPES, FEISHU_GROUP_MSG_SCOPE];
    const holding = { value: isCenterNode };
    const secretsFile = join(root, "feishu-secrets.json");
    const shutdown = new AbortController();

    let feishu!: FeishuService;
    let device!: TestDevice;
    let peerSync!: ReturnType<typeof createFeishuPeerSync>;

    const buildFeishu = (curDb: Db, curLedger: SqliteLedger, clock: () => number) =>
      createFeishuService({
        db: curDb,
        ledger: curLedger,
        router: null,
        secretsFile,
        uploadsDir: join(root, "uploads"),
        sentFilesDir: join(root, "sent-files"),
        device: { id: device.id, name },
        lease: fakeLease(holding, device.id),
        mesh: {
          activeDevices: () => 2,
          onAppChanged: (sync) => peerSync.pushApp(sync),
          pullPeerApp: () => peerSync.pullApp(),
          onChatsSynced: (chats) => peerSync.pushChats(chats),
          approvals: () => null,
          beginApproval: async () => {},
          answerApproval: async () => {},
          onChange: () => () => {},
        },
        log: () => {},
        createTransport: () => fake,
        register: ({ handlers, signal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            handlers.onUrl({ url: `https://open.feishu.cn/qr/${name}`, expiresAt: clock() + 600_000 });
          }),
        now: clock,
      });

    device = await startTestDevice({
      relay,
      name,
      serverOptions: {
        feishu: {
          status: () => feishu.setup.status(),
          startRegistration: () => feishu.setup.startRegistration(),
          cancelRegistration: () => feishu.setup.cancelRegistration(),
          saveCredentials: (input) => feishu.setup.saveCredentials(input),
          issueBindCode: () => feishu.setup.issueBindCode(),
          consumeBindCode: (text, at) => feishu.setup.consumeBindCode(text, at),
          setChatPolicy: (input) => feishu.setup.setChatPolicy(input),
          resync: () => feishu.setup.resync(),
          disconnect: (input) => feishu.setup.disconnect(input),
        },
        feishuPeer: {
          acceptInbound: async () => null,
          learnChats: () => {},
          exportApp: () => feishu.exportPeerApp(),
          applyApp: (sync) => feishu.applyPeerApp(sync),
        },
      },
    });
    peerSync = createFeishuPeerSync({
      mesh: {
        get selfId() {
          return device.mesh.selfId;
        },
        status: () => device.mesh.status(),
        isOnline: (id) => device.mesh.isOnline(id),
        request: (id, path, init) => device.mesh.request(id, path, init),
        trust: {
          list: () => device.mesh.trust.list(),
          get: (id) => device.mesh.trust.get(id),
        },
      },
      feishu: () => feishu,
      signal: shutdown.signal,
      log: () => {},
    });
    feishu = buildFeishu(db, ledger, nowFn);
    await feishu.start();

    const node: FeishuMeshNode = {
      device,
      get ledger() {
        return ledger;
      },
      get feishu() {
        return feishu;
      },
      fake,
      holding,
      pmId,
      secretsFile,
      dbFile,
      get db() {
        return db;
      },
      async restartFeishu(clock = nowFn) {
        await feishu.close();
        ledger.close();
        db.close();
        db = openDatabase(dbFile);
        migrate(db);
        ledger = createLedger(db, { pmHomeRoot: join(root, "pm-home"), now: clock });
        feishu = buildFeishu(db, ledger, clock);
        await feishu.start();
      },
    };

    cleanups.push(async () => {
      shutdown.abort();
      await peerSync.close();
      await feishu.close();
      ledger.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    });

    return node;
  };

  const a = await make("mac", centerOn === "a");
  const b = await make("tokyo", centerOn === "b");
  await loginNode(a.device);
  await loginNode(b.device);
  await approveNode(a.device, b.device);
  await waitFor(() => a.device.mesh.isOnline(b.device.id) && b.device.mesh.isOnline(a.device.id), 10_000);
  return { a, b };
}

describe("Feishu trusted mTLS peer boundary", () => {
  it("allows 4 scoped routes, redacts registration for peers, and blocks 4 host-only routes with 403 forbidden_peer", async () => {
    const { a, b } = await createFeishuMeshPair({ centerOn: "b" });

    // Start QR registration on b: local browser sees registration URL, peer GET /api/feishu must redact registration to null.
    const started = await b.device.browser(API_PATHS.feishuRegistration, { method: "POST", body: {} });
    expect(started.status).toBe(200);
    const localReg = (await (await b.device.browser(API_PATHS.feishu)).json()) as FeishuStatusView;
    expect(localReg.state).toBe("registering");
    expect(localReg.registration).toEqual({ url: "https://open.feishu.cn/qr/tokyo", expiresAt: expect.any(Number) });

    const peerRegDirect = await a.device.mesh.request(b.device.id, API_PATHS.feishu);
    expect(peerRegDirect.status).toBe(200);
    expect((await peerRegDirect.json()) as FeishuStatusView).toMatchObject({ state: "registering", registration: null });

    const peerRegProxied = await a.device.browser(`/d/${b.device.id}${API_PATHS.feishu}`);
    expect(peerRegProxied.status).toBe(200);
    expect((await peerRegProxied.json()) as FeishuStatusView).toMatchObject({ state: "registering", registration: null });
    expect((await b.device.browser(API_PATHS.feishuRegistration, { method: "DELETE" })).status).toBe(200);

    // Save credentials on host a: bounded sync pushes to b before returning.
    const saveRes = await a.device.browser(API_PATHS.feishuCredentials, {
      method: "PUT",
      body: { brand: "feishu", appId: "cli_shared1", appSecret: SECRET },
    });
    expect(saveRes.status).toBe(200);
    expect(b.feishu.setup.status()).toMatchObject({ appId: "cli_shared1", hosting: true });
    await b.feishu.idle();

    // Non-center node a refuses bind-code; center node b issues bind-code to peer a while ownerOpenId === null.
    const nonCenterBind = await b.device.mesh.request(a.device.id, API_PATHS.feishuBindCode, { method: "POST", body: "{}" });
    expect(nonCenterBind.status).toBe(400);
    expect(JSON.stringify(await nonCenterBind.json())).toContain("中心");

    const centerBind = await a.device.browser(`/d/${b.device.id}${API_PATHS.feishuBindCode}`, { method: "POST", body: {} });
    expect(centerBind.status).toBe(200);
    const issued = (await centerBind.json()) as { code: string; expiresAt: number };
    expect(issued.code).toMatch(/^\d{6}$/);

    // Bind owner on center b via DM, then bind-code must be rejected even on center b.
    b.fake.event({
      type: "im.message.receive_v1",
      messageId: "om_bindpeer",
      chatId: "oc_routerdm",
      chatType: "p2p",
      senderOpenId: "ou_ownerpeer",
      senderType: "user",
      content: issued.code,
      mentionedBot: false,
      threadId: null,
      resources: [],
      createTime: Date.now(),
    });
    await waitFor(() => b.feishu.setup.status().ownerOpenId === "ou_ownerpeer", 5_000);
    await waitFor(() => b.feishu.setup.status().chats.some((c) => c.target.kind === "pm" && c.target.pmId === b.pmId), 5_000);

    const alreadyBound = await a.device.mesh.request(b.device.id, API_PATHS.feishuBindCode, { method: "POST", body: "{}" });
    expect(alreadyBound.status).toBe(400);
    expect(JSON.stringify(await alreadyBound.json())).toContain("已经认过主人");

    // Peer can update remote PM chat policy (valid body succeeds, invalid body fails 400) and call resync.
    const badPolicy = await a.device.browser(`/d/${b.device.id}${API_PATHS.feishuChatPolicy(b.pmId)}`, { method: "PUT", body: {} });
    expect(badPolicy.status).toBe(400);

    const okPolicy = await a.device.browser(`/d/${b.device.id}${API_PATHS.feishuChatPolicy(b.pmId)}`, {
      method: "PUT",
      body: { triggerMode: "mention_only", guestTier: "collaborator" },
    });
    expect(okPolicy.status).toBe(200);
    expect((await okPolicy.json()) as FeishuChatView).toMatchObject({ triggerMode: "mention_only", guestTier: "collaborator" });

    const resyncRes = await a.device.browser(`/d/${b.device.id}${API_PATHS.feishuResync}`, { method: "POST", body: {} });
    expect(resyncRes.status).toBe(200);
    expect((await resyncRes.json()) as FeishuStatusView).toMatchObject({ state: "connected", appId: "cli_shared1", registration: null });

    // Start a fresh QR registration while already connected: local resync exposes the QR URL, while peer resync redacts it.
    expect((await b.device.browser(API_PATHS.feishuRegistration, { method: "POST", body: {} })).status).toBe(200);
    const localActiveResync = await b.device.browser(API_PATHS.feishuResync, { method: "POST", body: {} });
    expect(localActiveResync.status).toBe(200);
    expect((await localActiveResync.json()) as FeishuStatusView).toMatchObject({
      state: "registering",
      appId: "cli_shared1",
      registration: { url: "https://open.feishu.cn/qr/tokyo", expiresAt: expect.any(Number) },
    });
    const peerActiveResync = await a.device.browser(`/d/${b.device.id}${API_PATHS.feishuResync}`, { method: "POST", body: {} });
    expect(peerActiveResync.status).toBe(200);
    expect((await peerActiveResync.json()) as FeishuStatusView).toMatchObject({
      state: "registering",
      appId: "cli_shared1",
      registration: null,
    });
    const peerDirectActiveResync = await a.device.mesh.request(b.device.id, API_PATHS.feishuResync, { method: "POST", body: "{}" });
    expect(peerDirectActiveResync.status).toBe(200);
    expect((await peerDirectActiveResync.json()) as FeishuStatusView).toMatchObject({
      state: "registering",
      appId: "cli_shared1",
      registration: null,
    });
    expect((await b.device.browser(API_PATHS.feishuRegistration, { method: "DELETE" })).status).toBe(200);

    // All 4 host-only routes stay locked at 403 forbidden_peer via direct mesh and browser proxy, leaving b unchanged.
    const forbiddenCases: Array<[string, string, unknown]> = [
      ["POST", API_PATHS.feishuRegistration, {}],
      ["DELETE", API_PATHS.feishuRegistration, undefined],
      ["PUT", API_PATHS.feishuCredentials, { brand: "feishu", appId: "cli_evil1", appSecret: "evil" }],
      ["POST", API_PATHS.feishuDisconnect, { dissolveChats: true }],
    ];
    for (const [method, path, body] of forbiddenCases) {
      const direct = await a.device.mesh.request(b.device.id, path, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      expect(direct.status, `direct ${method} ${path}`).toBe(403);
      expect((await direct.json()) as { code?: string }).toMatchObject({ code: "forbidden_peer" });

      const proxied = await a.device.browser(`/d/${b.device.id}${path}`, { method, ...(body === undefined ? {} : { body }) });
      expect(proxied.status, `proxied ${method} ${path}`).toBe(403);
      expect((await proxied.json()) as { code?: string }).toMatchObject({ code: "forbidden_peer" });
    }
    expect(b.feishu.setup.status()).toMatchObject({ state: "connected", appId: "cli_shared1" });
    expect(await readFeishuSecrets(b.secretsFile)).toMatchObject({ appId: "cli_shared1", appSecret: SECRET });
  });

  it("rejects a revoked peer with 401 peer_unauthorized on all 4 peer-accessible Feishu routes", async () => {
    const { a, b } = await createFeishuMeshPair({ centerOn: "b" });
    expect((await a.device.mesh.request(b.device.id, API_PATHS.feishu)).status).toBe(200);

    // Real-time trust check in entry.ts rejects requests on an open mTLS socket with 401 peer_unauthorized.
    const trustSpy = vi.spyOn(b.device.mesh.trust, "get").mockReturnValue(undefined);
    try {
      const cases: Array<[string, string, unknown]> = [
        ["GET", API_PATHS.feishu, undefined],
        ["PUT", API_PATHS.feishuChatPolicy(b.pmId), { triggerMode: "mention_only" }],
        ["POST", API_PATHS.feishuResync, {}],
        ["POST", API_PATHS.feishuBindCode, {}],
      ];
      for (const [method, path, body] of cases) {
        const res = await a.device.mesh.request(b.device.id, path, {
          method,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        expect(res.status, `${method} ${path}`).toBe(401);
        expect((await res.json()) as { code?: string }).toMatchObject({ code: "peer_unauthorized" });
      }
    } finally {
      trustSpy.mockRestore();
    }

    // Full revocation tears down the peer session so subsequent mesh requests cannot reach b at all.
    await b.device.mesh.removeDevice(a.device.id);
    await waitFor(() => a.device.mesh.status().state === "signed_out", 10_000);
    await expect(a.device.mesh.request(b.device.id, API_PATHS.feishu)).rejects.toThrow();
  });

  it("heals an unconfigured drifted peer via POST /api/feishu/resync without returning 400", async () => {
    const { a, b } = await createFeishuMeshPair({ centerOn: "a" });
    const peerSyncRes = await b.device.browser(API_PATHS.feishu);
    expect(((await peerSyncRes.json()) as FeishuStatusView).state).toBe("unconfigured");

    // Put a into configured state while b is offline so b misses the initial push.
    await b.device.stop();
    await waitFor(() => !a.device.mesh.isOnline(b.device.id), 10_000);
    expect((await a.device.browser(API_PATHS.feishuCredentials, {
      method: "PUT",
      body: { brand: "feishu", appId: "cli_drift1", appSecret: SECRET },
    })).status).toBe(200);

    await b.device.restart();
    await waitFor(() => a.device.mesh.isOnline(b.device.id) && b.device.mesh.isOnline(a.device.id), 10_000);
    expect(b.feishu.setup.status().state).toBe("unconfigured");

    // Calling POST /d/<b>/api/feishu/resync pulls from a and heals b without throwing 400.
    const resync = await a.device.browser(`/d/${b.device.id}${API_PATHS.feishuResync}`, { method: "POST", body: {} });
    expect(resync.status).toBe(200);
    const healed = (await resync.json()) as FeishuStatusView;
    expect(healed.appId).toBe("cli_drift1");
    expect(healed.state).toBe("awaiting_owner");
  });

  it("persists disconnect tombstone across daemon restart so an offline peer cannot resurrect stale credentials", async () => {
    let clock = 10_000;
    const { a, b } = await createFeishuMeshPair({ centerOn: "a", now: () => clock });

    expect((await a.device.browser(API_PATHS.feishuCredentials, {
      method: "PUT",
      body: { brand: "feishu", appId: "cli_ghost1", appSecret: SECRET },
    })).status).toBe(200);
    expect(b.feishu.setup.status().appId).toBe("cli_ghost1");
    const staleSync = b.feishu.exportPeerApp()!;
    expect(staleSync.kind).toBe("configured");

    // Take b offline, disconnect on a, then restart a's Feishu service from SQLite.
    await b.device.stop();
    await waitFor(() => !a.device.mesh.isOnline(b.device.id), 10_000);
    clock = 20_000;
    expect((await a.device.browser(API_PATHS.feishuDisconnect, { method: "POST", body: { dissolveChats: true } })).status).toBe(200);
    expect(a.feishu.exportPeerApp()).toEqual({ kind: "disconnected", dissolveChats: true, updatedAt: 20_000 });

    await a.restartFeishu(() => clock);
    expect(a.feishu.exportPeerApp()).toEqual({ kind: "disconnected", dissolveChats: true, updatedAt: 20_000 });

    // Even if offline peer b comes back and pushes its older credentials first, a must refuse resurrection.
    await b.device.restart();
    await waitFor(() => a.device.mesh.isOnline(b.device.id) && b.device.mesh.isOnline(a.device.id), 10_000);
    const stalePush = await b.device.mesh.request(a.device.id, API_PATHS.peerFeishuApp, {
      method: "PUT",
      body: JSON.stringify(staleSync),
    });
    expect(stalePush.status).toBe(204);
    expect(a.feishu.setup.status().state).toBe("unconfigured");
    expect(await readFeishuSecrets(a.secretsFile)).toBeNull();

    // Resync on a propagates the persisted tombstone to b, disconnecting b too.
    const resyncA = await a.device.browser(API_PATHS.feishuResync, { method: "POST", body: {} });
    expect(resyncA.status).toBe(200);
    expect(b.feishu.setup.status().state).toBe("unconfigured");
    expect(await readFeishuSecrets(b.secretsFile)).toBeNull();
  });

  it("bounds peer sync wait, keeps applyPeerApp gossip async, and aborts pending retry timers on shutdown", async () => {
    vi.useFakeTimers();
    const selfId = "11111111-1111-4111-8111-111111111111" as DeviceId;
    const fastPeer = "22222222-2222-4222-8222-222222222222" as DeviceId;
    const failPeer = "33333333-3333-4333-8333-333333333333" as DeviceId;
    const shutdown = new AbortController();
    const attempts = new Map<string, number>();
    let applyCalls = 0;

    const sync = createFeishuPeerSync({
      mesh: {
        selfId,
        status: () => ({ state: "signed_in" }) as never,
        isOnline: (id) => id === fastPeer || id === failPeer,
        trust: {
          list: () => [{ id: selfId }, { id: fastPeer }, { id: failPeer }] as never,
          get: (id) => (id === fastPeer || id === failPeer ? ({ id } as never) : undefined),
        },
        request: async (peerId, _path, init) => {
          attempts.set(peerId, (attempts.get(peerId) ?? 0) + 1);
          expect(init?.timeoutMs).toBe(500);
          if (peerId === fastPeer) return new Response(null, { status: 204 });
          return new Response("boom", { status: 500 });
        },
      },
      feishu: () => ({
        exportPeerApp: () => null,
        applyPeerApp: async () => {
          applyCalls++;
        },
        localPmChats: () => [],
      }),
      signal: shutdown.signal,
      timeoutMs: 500,
      log: () => {},
    });

    const payload: FeishuPeerAppSync = { kind: "disconnected", dissolveChats: false, updatedAt: 100 };
    await sync.pushApp(payload);
    expect(attempts.get(fastPeer)).toBe(1);
    expect(attempts.get(failPeer)).toBe(1);

    // Retry #1 fires after FEISHU_CONTROL_RETRY_MS when still alive.
    await vi.advanceTimersByTimeAsync(FEISHU_CONTROL_RETRY_MS);
    expect(attempts.get(failPeer)).toBe(2);

    // Abort before retry #2 fires: subsequent retries must never execute.
    shutdown.abort();
    await sync.close();
    await vi.advanceTimersByTimeAsync(FEISHU_CONTROL_RETRY_MS * 10);
    expect(attempts.get(failPeer)).toBe(2);
    expect(applyCalls).toBe(0);

    // Verify applyPeerApp secondary broadcast is non-blocking even when onAppChanged never resolves.
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "feishu-async-gossip-")));
    const db = openDatabase(join(root, "hub.sqlite"));
    migrate(db);
    const ledger = createLedger(db, { pmHomeRoot: join(root, "pm-home") });
    let gossipCalls = 0;
    const svc = createFeishuService({
      db,
      ledger,
      router: null,
      secretsFile: join(root, "secrets.json"),
      uploadsDir: join(root, "uploads"),
      sentFilesDir: join(root, "sent"),
      device: { id: selfId, name: "mac" },
      lease: createFeishuLease({
        status: () => ({ state: "signed_out" }) as never,
        lease: () => fakeLease({ value: true }, selfId),
        onChange: () => () => {},
      } as never, selfId, () => svc).lease,
      mesh: {
        activeDevices: () => 2,
        onAppChanged: () => {
          gossipCalls++;
          return new Promise<void>(() => {});
        },
        onChatsSynced: () => {},
        approvals: () => null,
        beginApproval: async () => {},
        answerApproval: async () => {},
        onChange: () => () => {},
      },
      createTransport: () => createFakeFeishu(),
      log: () => {},
    });
    cleanups.push(async () => {
      await svc.close();
      ledger.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    });
    await svc.start();
    await svc.applyPeerApp({
      kind: "configured",
      brand: "feishu",
      appId: "cli_gossip" as never,
      appSecret: SECRET,
      botOpenId: "ou_bot" as never,
      botName: "Bot",
      ownerOpenId: null,
      routerChatId: null,
      updatedAt: 500,
    });
    expect(gossipCalls).toBe(1);
    expect(svc.setup.status().appId).toBe("cli_gossip");
  });

  it("heals a peer holding an older disconnect tombstone via single-node resync when another node reconfigures", async () => {
    let clock = 10_000;
    const { a, b } = await createFeishuMeshPair({ centerOn: "a", now: () => clock });

    expect((await a.device.browser(API_PATHS.feishuCredentials, {
      method: "PUT",
      body: { brand: "feishu", appId: "cli_old1", appSecret: SECRET },
    })).status).toBe(200);
    expect(b.feishu.setup.status().appId).toBe("cli_old1");

    // Disconnect on a at t=20_000 so both nodes persist tombstone 20_000.
    clock = 20_000;
    expect((await a.device.browser(API_PATHS.feishuDisconnect, { method: "POST", body: { dissolveChats: false } })).status).toBe(200);
    expect(b.feishu.exportPeerApp()).toEqual({ kind: "disconnected", dissolveChats: false, updatedAt: 20_000 });

    // Take b offline while a configures a newer bot at t=30_000.
    await b.device.stop();
    await waitFor(() => !a.device.mesh.isOnline(b.device.id), 10_000);
    clock = 30_000;
    expect((await a.device.browser(API_PATHS.feishuCredentials, {
      method: "PUT",
      body: { brand: "feishu", appId: "cli_reborn1", appSecret: `${SECRET}-new` },
    })).status).toBe(200);

    await b.device.restart();
    await waitFor(() => a.device.mesh.isOnline(b.device.id) && b.device.mesh.isOnline(a.device.id), 10_000);
    expect(b.feishu.exportPeerApp()).toEqual({ kind: "disconnected", dissolveChats: false, updatedAt: 20_000 });

    // Single-node resync on b pushes its stale tombstone (ignored by a) and pulls a's newer config, healing b.
    const resyncB = await a.device.browser(`/d/${b.device.id}${API_PATHS.feishuResync}`, { method: "POST", body: {} });
    expect(resyncB.status).toBe(200);
    expect((await resyncB.json()) as FeishuStatusView).toMatchObject({ state: "awaiting_owner", appId: "cli_reborn1" });
    expect(b.db.get("SELECT * FROM feishu_app_tombstone")).toBeUndefined();
    expect(await readFeishuSecrets(b.secretsFile)).toMatchObject({ appId: "cli_reborn1", appSecret: `${SECRET}-new` });
  });

  it("prefers the configured peer carrying ownerOpenId/routerChatId on equal updatedAt and heals stale tombstones on peer online", async () => {
    const selfId = "11111111-1111-4111-8111-111111111111" as DeviceId;
    const peerNoOwner = "22222222-2222-4222-8222-222222222222" as DeviceId;
    const peerOwned = "33333333-3333-4333-8333-333333333333" as DeviceId;
    const shutdown = new AbortController();
    let localApp: FeishuPeerAppSync | null = { kind: "disconnected", dissolveChats: false, updatedAt: 10_000 };
    const applied: FeishuPeerAppSync[] = [];

    const unownedSnap: FeishuPeerAppSync = {
      kind: "configured",
      brand: "feishu",
      appId: "cli_tiepick" as never,
      appSecret: SECRET,
      botOpenId: "ou_bot" as never,
      botName: "Bot",
      ownerOpenId: null,
      routerChatId: null,
      updatedAt: 20_000,
    };
    const ownedSnap: FeishuPeerAppSync = {
      ...unownedSnap,
      ownerOpenId: "ou_ownertie" as never,
      routerChatId: "oc_routertie" as never,
    };

    const sync = createFeishuPeerSync({
      mesh: {
        selfId,
        status: () => ({ state: "signed_in" }) as never,
        isOnline: (id) => id === peerNoOwner || id === peerOwned,
        trust: {
          list: () => [{ id: selfId }, { id: peerNoOwner }, { id: peerOwned }] as never,
          get: (id) => (id === peerNoOwner || id === peerOwned ? ({ id } as never) : undefined),
        },
        request: async (peerId, _path, init) => {
          if (init?.method === "PUT") return new Response(null, { status: 204 });
          return new Response(JSON.stringify({ app: peerId === peerNoOwner ? unownedSnap : ownedSnap }), { status: 200 });
        },
      },
      feishu: () => ({
        exportPeerApp: () => localApp,
        applyPeerApp: async (next) => {
          applied.push(next);
          localApp = next;
        },
        localPmChats: () => [],
      }),
      signal: shutdown.signal,
      log: () => {},
    });
    cleanups.push(async () => {
      shutdown.abort();
      await sync.close();
    });

    await sync.pullApp();
    expect(applied).toEqual([ownedSnap]);

    // Reset local state to stale tombstone and verify onPeerOnline pushes tombstone then pulls newer config.
    localApp = { kind: "disconnected", dissolveChats: false, updatedAt: 10_000 };
    applied.length = 0;
    sync.onPeerOnline(peerOwned);
    await waitFor(() => applied.length === 1, 2_000);
    expect(applied[0]).toEqual(ownedSnap);
  });
});
