// 用假的传输层和假的 registerApp 跑。
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FEISHU_BIND_CODE_TTL_MS } from "../../shared/limits.ts";
import { createLedger, type SqliteLedger } from "../ledger/index.ts";
import type { Db, SqlValue } from "../store/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { FEISHU_GROUP_MSG_SCOPE, FEISHU_REQUIRED_SCOPES } from "./scopes.ts";
import type { FeishuRegistrationResult, registerFeishuApp } from "./sdk.ts";
import { FeishuRegistrationError } from "./transport.ts";
import { readFeishuSecrets } from "./secrets.ts";
import { createFeishuService, type FeishuService, type FeishuServiceMeshHooks } from "./service.ts";
import { FeishuSetupError } from "./setup.ts";
import { createFakeFeishu, type FakeFeishu } from "./test-helpers.ts";
import type { CenterLease } from "../mesh/lease.ts";

const SECRET = "very-secret-app-secret";
let root: string;
let db: Db;
let ledger: SqliteLedger;
let fake: FakeFeishu;
let svc: FeishuService;
let now: number;
let pending: { resolve: (r: FeishuRegistrationResult) => void; reject: (e: unknown) => void; signal: AbortSignal }[];
let secretsFile: string;

const register: typeof registerFeishuApp = ({ handlers, signal }) =>
  new Promise((resolve, reject) => {
    pending.push({ resolve, reject, signal });
    signal.addEventListener("abort", () => reject(new FeishuRegistrationError("abort", "aborted")));
    handlers.onUrl({ url: `https://open.feishu.cn/qr/${pending.length}`, expiresAt: now + 600_000 });
  });

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "feishu-setup-")));
  now = 1_000_000;
  db = openTestDb();
  ledger = createLedger(db, { pmHomeRoot: join(root, "pm-home"), now: () => now });
  ledger.createPm({ name: "小林", persona: "" });
  fake = createFakeFeishu();
  fake.granted = [...FEISHU_REQUIRED_SCOPES, FEISHU_GROUP_MSG_SCOPE];
  pending = [];
  secretsFile = join(root, "state", "feishu-secrets.json");
  svc = createFeishuService({
    db,
    ledger,
    router: null,
    secretsFile,
    uploadsDir: join(root, "uploads"),
    sentFilesDir: join(root, "sent-files"),
    device: { id: "11111111-2222-3333-4444-555555555555", name: "东京" },
    log: () => {},
    createTransport: () => fake,
    register,
    now: () => now,
  });
});

afterEach(async () => {
  await svc.close();
  ledger.close();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const settle = async () => {
  for (let i = 0; i < 3; i++) {
    await svc.idle();
    await new Promise((resolve) => setImmediate(resolve));
  }
};
const scan = async (scanner: string | null = "ou_owner") => {
  pending.at(-1)!.resolve({ brand: "feishu", appId: "cli_scan", appSecret: SECRET, scannerOpenId: scanner });
  await vi.waitFor(() => expect(svc.setup.status().state).not.toBe("registering"));
  await settle();
};

describe("FeishuSetupService：扫码接入", () => {
  it("startRegistration 立刻返回 registering，带确认页链接和过期时间", async () => {
    await svc.start();
    const status = await svc.setup.startRegistration();
    expect(status.state).toBe("registering");
    expect(status.registration).toEqual({ url: "https://open.feishu.cn/qr/1", expiresAt: now + 600_000 });
  });

  it("扫码确认后存凭证、扫码人成为主人、状态到 connecting，不需要绑定码", async () => {
    await svc.start();
    await svc.setup.startRegistration();
    await scan();
    const status = svc.setup.status();
    expect(status).toMatchObject({ state: "connected", appId: "cli_scan", ownerOpenId: "ou_owner", registration: null });
    expect(await readFeishuSecrets(secretsFile)).toEqual({ brand: "feishu", appId: "cli_scan", appSecret: SECRET });
    expect(() => svc.setup.issueBindCode()).toThrow(FeishuSetupError);
  });

  it("再开一次扫码会取消上一次；cancelRegistration 回到原来的状态", async () => {
    await svc.start();
    await svc.setup.startRegistration();
    const second = await svc.setup.startRegistration();
    expect(pending[0]!.signal.aborted).toBe(true);
    expect(second.registration?.url).toBe("https://open.feishu.cn/qr/2");
    expect(svc.setup.cancelRegistration().state).toBe("unconfigured");
    expect(pending[1]!.signal.aborted).toBe(true);
  });

  it("用户拒绝或过期时回到原来的状态，lastError 写原因，原有凭证不动", async () => {
    await svc.start();
    await svc.setup.startRegistration();
    await scan();
    await svc.setup.startRegistration();
    pending.at(-1)!.reject(new FeishuRegistrationError("access_denied", "denied"));
    await vi.waitFor(() => expect(svc.setup.status().state).not.toBe("registering"));
    expect(svc.setup.status()).toMatchObject({ state: "connected", appId: "cli_scan", lastError: "扫码后点了拒绝" });
    await svc.setup.startRegistration();
    pending.at(-1)!.reject(new FeishuRegistrationError("expired_token", "expired"));
    await vi.waitFor(() => expect(svc.setup.status().lastError).toContain("过期"));
    expect(await readFeishuSecrets(secretsFile)).toMatchObject({ appId: "cli_scan" });
  });
});

describe("FeishuSetupService：手动接入", () => {
  it("凭证换不到 tenant_access_token 时抛 FeishuSetupError，原有凭证和连接不动", async () => {
    await svc.start();
    await svc.setup.startRegistration();
    await scan();
    fake.failNext["bot.info"] = { code: 10014, msg: "app secret invalid" };
    await expect(svc.setup.saveCredentials({ brand: "feishu", appId: "cli_other", appSecret: "wrong" })).rejects.toThrow(FeishuSetupError);
    expect(svc.setup.status()).toMatchObject({ state: "connected", appId: "cli_scan" });
    expect(await readFeishuSecrets(secretsFile)).toMatchObject({ appId: "cli_scan" });
    await expect(svc.setup.saveCredentials({ brand: "feishu", appId: "not-an-app", appSecret: "x" })).rejects.toThrow(FeishuSetupError);
  });

  it("验过后状态是 awaiting_owner；绑定码用一次作废，过了 FEISHU_BIND_CODE_TTL_MS 失效", async () => {
    await svc.start();
    const status = await svc.setup.saveCredentials({ brand: "lark", appId: "cli_manual", appSecret: SECRET });
    await settle();
    expect(svc.setup.status().state).toBe("awaiting_owner");
    expect(status.brand).toBe("lark");
    const first = svc.setup.issueBindCode();
    expect(first.code).toMatch(/^\d{6}$/);
    const second = svc.setup.issueBindCode();
    expect(svc.setup.consumeBindCode(first.code, now)).toBe(first.code === second.code);
    expect(svc.setup.consumeBindCode(` ${second.code} `, now)).toBe(first.code !== second.code);
    expect(svc.setup.consumeBindCode(second.code, now)).toBe(false);
    const third = svc.setup.issueBindCode();
    expect(svc.setup.consumeBindCode(third.code, now + FEISHU_BIND_CODE_TTL_MS)).toBe(false);
    // 主人私聊机器人发码就认下
    const fourth = svc.setup.issueBindCode();
    fake.event({
      type: "im.message.receive_v1",
      messageId: "om_bind",
      chatId: "oc_ownerdm",
      chatType: "p2p",
      senderOpenId: "ou_me",
      senderType: "user",
      content: fourth.code,
      mentionedBot: false,
      threadId: null,
      resources: [],
      createTime: now,
    });
    await settle();
    expect(svc.setup.status()).toMatchObject({ ownerOpenId: "ou_me", state: "connected" });
  });

  it("已有主人时 issueBindCode 抛 FeishuSetupError", async () => {
    expect(() => svc.setup.issueBindCode()).toThrow(FeishuSetupError);
    await svc.start();
    await svc.setup.startRegistration();
    await scan();
    expect(() => svc.setup.issueBindCode()).toThrow(/已经认过主人/);
  });
});

describe("FeishuSetupService：设置", () => {
  it("status、startRegistration、saveCredentials 的返回值里搜不到 App Secret", async () => {
    await svc.start();
    const outputs: unknown[] = [svc.setup.status(), await svc.setup.startRegistration()];
    await scan();
    outputs.push(svc.setup.status(), await svc.setup.saveCredentials({ brand: "feishu", appId: "cli_scan", appSecret: SECRET }), await svc.setup.resync());
    for (const out of outputs) expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  it("setChatPolicy 改完后群里那张访客权限卡跟着改；没有这个群抛 FeishuSetupError", async () => {
    await svc.start();
    await svc.setup.startRegistration();
    await scan();
    const pmId = ledger.snapshot().pms[0]!.id;
    const chatId = svc.setup.status().chats.find((c) => c.target.kind === "pm")!.chatId;
    fake.chats.get(chatId)!.members.push({ member_id: "ou_guest", name: "李四" });
    fake.event({ type: "im.chat.member.user.added_v1", chatId, openIds: ["ou_guest"] });
    await settle();
    const view = await svc.setup.setChatPolicy({ pmId, guestTier: "observer" });
    expect(view).toMatchObject({ guestTier: "observer", triggerMode: "auto" });
    const update = fake.callsOf("card.update").at(-1)!;
    expect(update.card.data).toContain("只读");
    await expect(svc.setup.setChatPolicy({ pmId: 9999, guestTier: "observer" })).rejects.toThrow(FeishuSetupError);
  });

  it("缺必需权限时状态是 needs_permission，missing 列出缺的", async () => {
    fake.granted = FEISHU_REQUIRED_SCOPES.filter((s) => s !== "im:chat:create");
    await svc.start();
    await svc.setup.startRegistration();
    await scan();
    expect(svc.setup.status()).toMatchObject({ state: "needs_permission", missing: ["im:chat:create"] });
  });

  it("disconnect 删掉凭证文件和四张表；dissolveChats 为 true 时先解散项目群", async () => {
    await svc.start();
    await svc.setup.startRegistration();
    await scan();
    const chatIds = svc.setup.status().chats.filter((c) => c.target.kind === "pm").map((c) => c.chatId);
    expect(chatIds).toHaveLength(1);
    const status = await svc.setup.disconnect({ dissolveChats: true });
    expect(status.state).toBe("unconfigured");
    expect(fake.callsOf("chat.delete").map((c) => c.chat_id)).toEqual(chatIds);
    expect(existsSync(secretsFile)).toBe(false);
    for (const table of ["feishu_app", "feishu_chats", "feishu_posts", "feishu_avatars", "feishu_inbound_cursors"]) {
      expect(db.get<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)!.n).toBe(0);
    }
    expect(db.get<{ disconnected_at: number; dissolve_chats: number }>("SELECT disconnected_at, dissolve_chats FROM feishu_app_tombstone WHERE id = 1")).toEqual({
      disconnected_at: expect.any(Number),
      dissolve_chats: 1,
    });
  });

  it("非中心节点拒绝 issueBindCode；未配置且未注册时 resync 触发 pullPeerApp 且不抛 400", async () => {
    let holding = false;
    let pullCalls = 0;
    const lease: CenterLease = {
      holding: () => holding,
      holder: () => "other-device" as never,
      refresh: () => {},
      onChange: () => () => {},
      close: async () => {},
    };
    const mesh: FeishuServiceMeshHooks = {
      activeDevices: () => 2,
      onAppChanged: () => {},
      pullPeerApp: async () => {
        pullCalls++;
      },
      onChatsSynced: () => {},
      approvals: () => null,
      beginApproval: async () => {},
      answerApproval: async () => {},
      onChange: () => () => {},
    };
    await svc.close();
    svc = createFeishuService({
      db,
      ledger,
      router: null,
      secretsFile,
      uploadsDir: join(root, "uploads"),
      sentFilesDir: join(root, "sent-files"),
      device: { id: "11111111-2222-3333-4444-555555555555", name: "东京" },
      lease,
      mesh,
      log: () => {},
      createTransport: () => fake,
      register,
      now: () => now,
    });
    await svc.start();

    // Unconfigured and not registering: resync pulls from peers and returns status without throwing 400.
    const unconfiguredResync = await svc.setup.resync();
    expect(unconfiguredResync.state).toBe("unconfigured");
    expect(pullCalls).toBe(1);

    // While registering: resync still rejects so it does not disturb active registration.
    await svc.setup.startRegistration();
    await expect(svc.setup.resync()).rejects.toThrow(FeishuSetupError);
    svc.setup.cancelRegistration();

    // Manual credentials while non-center: issueBindCode must reject until holding the center lease.
    await svc.setup.saveCredentials({ brand: "feishu", appId: "cli_noncenter", appSecret: SECRET });
    expect(() => svc.setup.issueBindCode()).toThrow(FeishuSetupError);
    expect(() => svc.setup.issueBindCode()).toThrow(/中心/);

    holding = true;
    expect(svc.setup.issueBindCode().code).toMatch(/^\d{6}$/);
  });
});

function createTrackedDb(target: Db): { db: Db; startTracking(): void; accessesAfterClose(): number } {
  let tracking = false;
  let count = 0;
  const countAccess = () => {
    if (tracking) count++;
  };
  const wrapped: Db = {
    get inTransaction() {
      return target.inTransaction;
    },
    get<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]) {
      countAccess();
      return target.get<T>(sql, ...params);
    },
    all<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]) {
      countAccess();
      return target.all<T>(sql, ...params);
    },
    run(sql: string, ...params: SqlValue[]) {
      countAccess();
      return target.run(sql, ...params);
    },
    exec(sql: string) {
      countAccess();
      return target.exec(sql);
    },
    transaction<T>(fn: () => T) {
      countAccess();
      return target.transaction(fn);
    },
    close() {
      return target.close();
    },
  };
  return { db: wrapped, startTracking: () => { tracking = true; }, accessesAfterClose: () => count };
}

function makeIsolatedPeerNode(
  baseRoot: string,
  name: string,
  options: {
    holding: boolean;
    clock: () => number;
    onAppChanged?: FeishuServiceMeshHooks["onAppChanged"];
    pullPeerApp?: FeishuServiceMeshHooks["pullPeerApp"];
    createTransport?: () => FakeFeishu;
    trackDb?: boolean;
  },
) {
  const dir = join(baseRoot, name);
  const rawDb = openTestDb();
  const tracker = options.trackDb ? createTrackedDb(rawDb) : null;
  const nodeDb = tracker?.db ?? rawDb;
  const nodeLedger = createLedger(nodeDb, { pmHomeRoot: join(dir, "pm-home"), now: options.clock });
  nodeLedger.createPm({ name: `${name}-pm`, persona: "" });
  const nodeFake = createFakeFeishu();
  nodeFake.granted = [...FEISHU_REQUIRED_SCOPES, FEISHU_GROUP_MSG_SCOPE];
  const nodeSecretsFile = join(dir, "feishu-secrets.json");
  const lease: CenterLease = {
    holding: () => options.holding,
    holder: () => (options.holding ? `${name}-dev` : "other-dev") as never,
    refresh: () => {},
    onChange: () => () => {},
    close: async () => {},
  };
  const mesh: FeishuServiceMeshHooks = {
    activeDevices: () => 2,
    onAppChanged: options.onAppChanged ?? (() => {}),
    ...(options.pullPeerApp ? { pullPeerApp: options.pullPeerApp } : {}),
    onChatsSynced: () => {},
    approvals: () => null,
    beginApproval: async () => {},
    answerApproval: async () => {},
    onChange: () => () => {},
  };
  const service = createFeishuService({
    db: nodeDb,
    ledger: nodeLedger,
    router: null,
    secretsFile: nodeSecretsFile,
    uploadsDir: join(dir, "uploads"),
    sentFilesDir: join(dir, "sent-files"),
    device: { id: `${name === "center" ? "1" : "2"}1111111-2222-3333-4444-555555555555`, name },
    lease,
    mesh,
    log: () => {},
    createTransport: options.createTransport ?? (() => nodeFake),
    register,
    now: options.clock,
  });
  return {
    db: rawDb,
    tracker,
    ledger: nodeLedger,
    fake: nodeFake,
    secretsFile: nodeSecretsFile,
    service,
    cleanup: async () => {
      await service.close();
      nodeLedger.close();
      rawDb.close();
    },
  };
}

describe("FeishuSetupService：跨机版本单调性与认主同步", () => {
  it("零时钟偏移投递延迟时 applyPeerApp 不虚高 updatedAt，后续认主快照可正常生效并建群", async () => {
    let clockA = 10_000;
    let clockB = 10_600;
    const center = makeIsolatedPeerNode(root, "center", { holding: true, clock: () => clockA });
    const peer = makeIsolatedPeerNode(root, "peer", { holding: false, clock: () => clockB });
    try {
      await center.service.start();
      await peer.service.start();

      await center.service.setup.saveCredentials({ brand: "feishu", appId: "cli_delay1", appSecret: SECRET });
      const initialSnap = center.service.exportPeerApp()!;
      expect(initialSnap).toMatchObject({ kind: "configured", ownerOpenId: null, updatedAt: 10_000 });

      clockA = 10_500;
      const code = center.service.setup.issueBindCode();
      center.fake.event({
        type: "im.message.receive_v1",
        messageId: "om_binddelay",
        chatId: "oc_routerdelay",
        chatType: "p2p",
        senderOpenId: "ou_owner1",
        senderType: "user",
        content: code.code,
        mentionedBot: false,
        threadId: null,
        resources: [],
        createTime: clockA,
      });
      await center.service.idle();
      const boundSnap = center.service.exportPeerApp()!;
      expect(boundSnap).toMatchObject({ kind: "configured", ownerOpenId: "ou_owner1", updatedAt: 10_500 });

      // Peer receives the initial snapshot late at local clock 10_600, then receives the bind snapshot stamped 10_500.
      await peer.service.applyPeerApp(initialSnap);
      await peer.service.idle();
      expect(peer.service.exportPeerApp()).toMatchObject({ kind: "configured", updatedAt: 10_000 });

      await peer.service.applyPeerApp(boundSnap);
      await peer.service.idle();
      expect(peer.service.setup.status()).toMatchObject({ state: "connected", ownerOpenId: "ou_owner1" });
      expect(peer.service.localPmChats()).toHaveLength(1);
    } finally {
      await peer.cleanup();
      await center.cleanup();
    }
  });

  it("1 秒时钟偏移下非中心存凭证、中心认主及慢时钟换绑新凭证均单调递增同步", async () => {
    let tokyoClock = 10_000;
    let macClock = 11_000;
    const tokyo = makeIsolatedPeerNode(root, "center", { holding: true, clock: () => tokyoClock });
    const mac = makeIsolatedPeerNode(root, "peer", { holding: false, clock: () => macClock });
    try {
      await tokyo.service.start();
      await mac.service.start();

      // Non-center Mac (clock 11_000) saves credentials and syncs to slower center Tokyo (clock 10_000).
      await mac.service.setup.saveCredentials({ brand: "feishu", appId: "cli_skew1", appSecret: SECRET });
      await tokyo.service.applyPeerApp(mac.service.exportPeerApp()!);
      await tokyo.service.idle();
      expect(tokyo.service.exportPeerApp()).toMatchObject({ kind: "configured", updatedAt: 11_000 });

      // User binds owner on slower center Tokyo (clock 10_100); Tokyo must advance updatedAt past 11_000.
      tokyoClock = 10_100;
      const code = tokyo.service.setup.issueBindCode();
      tokyo.fake.event({
        type: "im.message.receive_v1",
        messageId: "om_bindskew",
        chatId: "oc_routerskew",
        chatType: "p2p",
        senderOpenId: "ou_owner2",
        senderType: "user",
        content: code.code,
        mentionedBot: false,
        threadId: null,
        resources: [],
        createTime: tokyoClock,
      });
      await tokyo.service.idle();
      const afterBind = tokyo.service.exportPeerApp()!;
      expect(afterBind).toMatchObject({ kind: "configured", ownerOpenId: "ou_owner2", updatedAt: 11_001 });

      await mac.service.applyPeerApp(afterBind);
      await mac.service.idle();
      expect(mac.service.setup.status()).toMatchObject({ state: "connected", ownerOpenId: "ou_owner2" });

      // Replacing credentials on slower Tokyo (clock 10_200) must also advance updatedAt past 11_001 so Mac adopts it.
      tokyoClock = 10_200;
      await tokyo.service.setup.saveCredentials({ brand: "feishu", appId: "cli_skew2", appSecret: `${SECRET}-2` });
      const replaced = tokyo.service.exportPeerApp()!;
      expect(replaced).toMatchObject({ kind: "configured", appId: "cli_skew2", updatedAt: 11_002 });

      await mac.service.applyPeerApp(replaced);
      await mac.service.idle();
      expect(mac.service.setup.status()).toMatchObject({ appId: "cli_skew2", state: "awaiting_owner" });
    } finally {
      await mac.cleanup();
      await tokyo.cleanup();
    }
  });

  it("同 appId 旧时间戳快照仅合并单调 ownerOpenId 与 routerChatId 而不倒退新密钥，不同 appId 旧快照直接拒收", async () => {
    let clock = 12_000;
    const node = makeIsolatedPeerNode(root, "peer", { holding: false, clock: () => clock });
    try {
      await node.service.start();
      await node.service.setup.saveCredentials({ brand: "feishu", appId: "cli_mono1", appSecret: "sec_newer" });
      await node.service.idle();

      // Older timestamp for same appId carries monotonic ownerOpenId + routerChatId, but older appSecret.
      await node.service.applyPeerApp({
        kind: "configured",
        brand: "feishu",
        appId: "cli_mono1" as never,
        appSecret: "sec_older",
        botOpenId: "ou_bot" as never,
        botName: "OldBot",
        ownerOpenId: "ou_ownermono" as never,
        routerChatId: "oc_routermono" as never,
        updatedAt: 11_500,
      });
      await node.service.idle();
      expect(node.service.setup.status()).toMatchObject({ state: "connected", appId: "cli_mono1", ownerOpenId: "ou_ownermono" });
      expect(await readFeishuSecrets(node.secretsFile)).toMatchObject({ appId: "cli_mono1", appSecret: "sec_newer" });
      expect(node.service.exportPeerApp()).toMatchObject({ kind: "configured", routerChatId: "oc_routermono", updatedAt: 12_001 });

      // Older timestamp for a different appId must be rejected completely.
      await node.service.applyPeerApp({
        kind: "configured",
        brand: "feishu",
        appId: "cli_otherstale" as never,
        appSecret: "sec_stale",
        botOpenId: "ou_bot2" as never,
        botName: "Stale",
        ownerOpenId: "ou_other" as never,
        routerChatId: null,
        updatedAt: 11_900,
      });
      expect(node.service.setup.status()).toMatchObject({ appId: "cli_mono1", ownerOpenId: "ou_ownermono" });
    } finally {
      await node.cleanup();
    }
  });
});

describe("FeishuSetupService：墓碑平局防复活与并发生命周期串行化", () => {
  it("同毫秒平局时旧配置不可复活已断开墓碑", async () => {
    let clock = 10_000;
    const node = makeIsolatedPeerNode(root, "center", { holding: true, clock: () => clock });
    try {
      await node.service.start();
      await node.service.setup.saveCredentials({ brand: "feishu", appId: "cli_tie1", appSecret: SECRET });
      clock = 20_000;
      await node.service.setup.disconnect({ dissolveChats: true });
      expect(node.service.exportPeerApp()).toEqual({ kind: "disconnected", dissolveChats: true, updatedAt: 20_000 });

      await node.service.applyPeerApp({
        kind: "configured",
        brand: "feishu",
        appId: "cli_tie1" as never,
        appSecret: SECRET,
        botOpenId: "ou_bot" as never,
        botName: "Bot",
        ownerOpenId: null,
        routerChatId: null,
        updatedAt: 20_000,
      });
      expect(node.service.setup.status().state).toBe("unconfigured");
      expect(await readFeishuSecrets(node.secretsFile)).toBeNull();
      expect(node.db.get("SELECT disconnected_at, dissolve_chats FROM feishu_app_tombstone WHERE id = 1")).toEqual({
        disconnected_at: 20_000,
        dissolve_chats: 1,
      });
    } finally {
      await node.cleanup();
    }
  });

  it("并发 applyPeerApp(旧) 与 disconnect(新) 串行化，不复活旧凭证也不删墓碑", async () => {
    let clock = 20_000;
    const node = makeIsolatedPeerNode(root, "center", { holding: true, clock: () => clock });
    try {
      await node.service.start();
      await Promise.all([
        node.service.applyPeerApp({
          kind: "configured",
          brand: "feishu",
          appId: "cli_stalerace" as never,
          appSecret: SECRET,
          botOpenId: "ou_bot" as never,
          botName: "Stale",
          ownerOpenId: null,
          routerChatId: null,
          updatedAt: 10_000,
        }),
        node.service.setup.disconnect({ dissolveChats: true }),
      ]);
      expect(node.service.setup.status().state).toBe("unconfigured");
      expect(await readFeishuSecrets(node.secretsFile)).toBeNull();
      expect(node.db.get("SELECT disconnected_at, dissolve_chats FROM feishu_app_tombstone WHERE id = 1")).toEqual({
        disconnected_at: 20_000,
        dissolve_chats: 1,
      });
    } finally {
      await node.cleanup();
    }
  });

  it("并发旧/新 applyPeerApp 与并发旧 applyPeerDisconnect/新 applyPeerApp 均收敛到更新版本", async () => {
    let clock = 5_000;
    const node = makeIsolatedPeerNode(root, "peer", { holding: false, clock: () => clock });
    try {
      await node.service.start();
      await Promise.all([
        node.service.applyPeerApp({
          kind: "configured",
          brand: "feishu",
          appId: "cli_oldrace" as never,
          appSecret: "sec_old",
          botOpenId: "ou_bot1" as never,
          botName: "Old",
          ownerOpenId: null,
          routerChatId: null,
          updatedAt: 10_000,
        }),
        node.service.applyPeerApp({
          kind: "configured",
          brand: "feishu",
          appId: "cli_newrace" as never,
          appSecret: "sec_new",
          botOpenId: "ou_bot2" as never,
          botName: "New",
          ownerOpenId: null,
          routerChatId: null,
          updatedAt: 20_000,
        }),
      ]);
      expect(node.service.setup.status().appId).toBe("cli_newrace");
      expect(await readFeishuSecrets(node.secretsFile)).toMatchObject({ appId: "cli_newrace", appSecret: "sec_new" });

      // Concurrent older disconnect (25_000) vs newer configured (30_000) must settle on cli_finalrace.
      await Promise.all([
        node.service.applyPeerApp({ kind: "disconnected", dissolveChats: false, updatedAt: 25_000 }),
        node.service.applyPeerApp({
          kind: "configured",
          brand: "feishu",
          appId: "cli_finalrace" as never,
          appSecret: "sec_final",
          botOpenId: "ou_bot3" as never,
          botName: "Final",
          ownerOpenId: null,
          routerChatId: null,
          updatedAt: 30_000,
        }),
      ]);
      expect(node.service.setup.status().appId).toBe("cli_finalrace");
      expect(node.db.get("SELECT * FROM feishu_app_tombstone")).toBeUndefined();
    } finally {
      await node.cleanup();
    }
  });

  it("saveCredentials 在 verify 期间遇到 disconnect 时，verify 返回后不再复活凭证", async () => {
    let clock = 10_000;
    let releaseVerify!: () => void;
    const verifyGate = new Promise<void>((resolve) => { releaseVerify = resolve; });
    let verifyEntered!: () => void;
    const verifyStarted = new Promise<void>((resolve) => { verifyEntered = resolve; });
    const node = makeIsolatedPeerNode(root, "peer", {
      holding: false,
      clock: () => clock,
      createTransport: () => {
        const inner = createFakeFeishu();
        const origCall = inner.call.bind(inner);
        inner.call = async (method, args) => {
          if (method === "bot.info") {
            verifyEntered();
            await verifyGate;
          }
          return origCall(method, args);
        };
        return inner;
      },
    });
    try {
      await node.service.start();
      const savePromise = node.service.setup.saveCredentials({ brand: "feishu", appId: "cli_verifyrace", appSecret: SECRET });
      await verifyStarted;
      clock = 20_000;
      await node.service.setup.disconnect({ dissolveChats: false });
      releaseVerify();
      const saved = await savePromise;
      expect(saved.state).toBe("unconfigured");
      expect(await readFeishuSecrets(node.secretsFile)).toBeNull();
    } finally {
      await node.cleanup();
    }
  });
});

describe("FeishuSetupService：停机后异步路径绝不触碰 SQLite", () => {
  it("disconnect 与 close()+db.close() 并发时不抛 database is not open 且停机后零读库", async () => {
    let releasePush!: () => void;
    const pushGate = new Promise<void>((resolve) => { releasePush = resolve; });
    let pushEntered!: () => void;
    const pushStarted = new Promise<void>((resolve) => { pushEntered = resolve; });
    const node = makeIsolatedPeerNode(root, "peer", {
      holding: false,
      clock: () => now,
      trackDb: true,
      onAppChanged: async (sync) => {
        if (sync.kind === "disconnected") {
          pushEntered();
          await pushGate;
        }
      },
    });
    await node.service.start();
    await node.service.setup.saveCredentials({ brand: "feishu", appId: "cli_closedisc", appSecret: SECRET });
    await node.service.idle();

    const disconnectPromise = node.service.setup.disconnect({ dissolveChats: false });
    await pushStarted;
    await node.service.close();
    node.tracker!.startTracking();
    node.ledger.close();
    node.db.close();
    releasePush();

    const result = await disconnectPromise;
    expect(result.state).toBe("unconfigured");
    expect(node.tracker!.accessesAfterClose()).toBe(0);
  });

  it("connectWith 在 verify 或 syncTransport 挂起期间停机并关库，恢复后不写密钥且零读库", async () => {
    // Subcase A: paused in verify.
    let releaseVerify!: () => void;
    const verifyGate = new Promise<void>((resolve) => { releaseVerify = resolve; });
    let verifyEntered!: () => void;
    const verifyStarted = new Promise<void>((resolve) => { verifyEntered = resolve; });
    const nodeA = makeIsolatedPeerNode(root, "close-verify", {
      holding: true,
      clock: () => now,
      trackDb: true,
      createTransport: () => {
        const inner = createFakeFeishu();
        const origCall = inner.call.bind(inner);
        inner.call = async (method, args) => {
          if (method === "bot.info") {
            verifyEntered();
            await verifyGate;
          }
          return origCall(method, args);
        };
        return inner;
      },
    });
    await nodeA.service.start();
    const saveA = nodeA.service.setup.saveCredentials({ brand: "feishu", appId: "cli_closever", appSecret: SECRET });
    await verifyStarted;
    await nodeA.service.close();
    nodeA.tracker!.startTracking();
    nodeA.ledger.close();
    nodeA.db.close();
    releaseVerify();
    await saveA;
    expect(existsSync(nodeA.secretsFile)).toBe(false);
    expect(nodeA.tracker!.accessesAfterClose()).toBe(0);

    // Subcase B: paused in syncTransport (transport.start) while not yet ready.
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => { releaseStart = resolve; });
    let startEntered!: () => void;
    const startStarted = new Promise<void>((resolve) => { startEntered = resolve; });
    const nodeB = makeIsolatedPeerNode(root, "close-sync", {
      holding: true,
      clock: () => now,
      trackDb: true,
      createTransport: () => {
        const inner = createFakeFeishu();
        const origStart = inner.start.bind(inner);
        inner.start = async (handlers) => {
          startEntered();
          await startGate;
          await origStart(handlers);
        };
        return inner;
      },
    });
    await nodeB.service.start();
    const saveB = nodeB.service.setup.saveCredentials({ brand: "feishu", appId: "cli_closesync", appSecret: SECRET });
    await startStarted;
    // Start tracking before close() so any DB read in doSyncTransport, onConnected, broadcastPeerAppNow, or status is caught.
    nodeB.tracker!.startTracking();
    const closePromise = nodeB.service.close();
    releaseStart();
    await closePromise;
    nodeB.ledger.close();
    nodeB.db.close();
    await saveB;
    expect(nodeB.tracker!.accessesAfterClose()).toBe(0);
  });

  it("resync 挂起以及停机后调用 status/exportPeerApp/localPmChats/applyPeerApp 均零读库", async () => {
    // Subcase A: unconfigured resync paused in reconcilePeerApp -> pullPeerApp.
    let releasePull!: () => void;
    const pullGate = new Promise<void>((resolve) => { releasePull = resolve; });
    let pullEntered!: () => void;
    const pullStarted = new Promise<void>((resolve) => { pullEntered = resolve; });
    const node = makeIsolatedPeerNode(root, "close-resync", {
      holding: false,
      clock: () => now,
      trackDb: true,
      pullPeerApp: async () => {
        pullEntered();
        await pullGate;
      },
    });
    await node.service.start();
    const resyncPromise = node.service.setup.resync();
    await pullStarted;
    await node.service.close();
    node.tracker!.startTracking();
    node.ledger.close();
    node.db.close();
    releasePull();

    expect((await resyncPromise).state).toBe("unconfigured");
    expect(node.service.setup.status().state).toBe("unconfigured");
    expect(node.service.exportPeerApp()).toBeNull();
    expect(node.service.localPmChats()).toEqual([]);
    await node.service.applyPeerApp({ kind: "disconnected", dissolveChats: false, updatedAt: 99_999 });
    expect(() => node.service.setup.issueBindCode()).toThrow(FeishuSetupError);
    await expect(node.service.setup.setChatPolicy({ pmId: 1, triggerMode: "auto" })).rejects.toThrow(FeishuSetupError);
    expect(node.tracker!.accessesAfterClose()).toBe(0);

    // Subcase B: configured resync paused in checkScopes when close()+db.close() runs.
    let releaseScopes!: () => void;
    const scopesGate = new Promise<void>((resolve) => { releaseScopes = resolve; });
    let scopesEntered!: () => void;
    const scopesStarted = new Promise<void>((resolve) => { scopesEntered = resolve; });
    let blockScopes = false;
    const nodeCfg = makeIsolatedPeerNode(root, "close-resync-cfg", {
      holding: false,
      clock: () => now,
      trackDb: true,
      createTransport: () => {
        const inner = createFakeFeishu();
        inner.granted = [...FEISHU_REQUIRED_SCOPES, FEISHU_GROUP_MSG_SCOPE];
        const origCall = inner.call.bind(inner);
        inner.call = async (method, args) => {
          if (method === "application.scopes" && blockScopes) {
            scopesEntered();
            await scopesGate;
          }
          return origCall(method, args);
        };
        return inner;
      },
    });
    await nodeCfg.service.start();
    await nodeCfg.service.setup.saveCredentials({ brand: "feishu", appId: "cli_closeresync", appSecret: SECRET });
    await nodeCfg.service.idle();
    blockScopes = true;
    const cfgResync = nodeCfg.service.setup.resync();
    await scopesStarted;
    await nodeCfg.service.close();
    nodeCfg.tracker!.startTracking();
    nodeCfg.ledger.close();
    nodeCfg.db.close();
    releaseScopes();
    expect((await cfgResync).state).toBe("unconfigured");
    expect(nodeCfg.tracker!.accessesAfterClose()).toBe(0);
  });
});
