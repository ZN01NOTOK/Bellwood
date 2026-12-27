import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_VENDORS,
  API_PATHS,
  CONVERSATION_LOOKUP_MAX_IDS,
  ConversationNotFoundError,
  LEDGER_ERROR_CODES,
  LedgerRequestError,
  MAX_DESCRIPTION_CHARS,
  MAX_MESSAGE_BYTES,
  MAX_MODEL_CHARS,
  MAX_NAME_CHARS,
  MAX_PATH_BYTES,
  MAX_PERSONA_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_CONCURRENT_UPLOADS,
  MAX_REASON_CHARS,
  MAX_UPLOAD_BYTES,
  MODEL_CATALOG_HTTP_WAIT_MS,
  PM_CAPABILITY_PATCH_MAX_KEYS,
  ROUTER_COMMAND_MAX_CHARS,
  ROUTER_REPLY_MAX_CHARS,
  ROUTER_STREAM_PAGE_MAX_BYTES,
  UI_COOKIE_NAME,
  WS_HEARTBEAT_TEXT,
  uiCookieName,
  bundledModelCatalog,
  buildReadonlySandboxFallbackInfo,
  serverInfoFor,
  type Attachment,
  type CapabilityInventory,
  type Change,
  type LedgerErrorCode,
  type CapabilitiesView,
  type PostRouterCommandResponse,
  type QuotaResponse,
  type RetryRouterCommandRequest,
  vendorSpec,
  type StateSnapshot,
  type VendorSyncApplyRequest,
  type WaitingCardsPage,
  type WsServerMessage,
} from "../../shared/index.ts";
import { randomUUID } from "node:crypto";
import { encodeChangeStreamQuery } from "../../shared/change-stream.ts";
import {
  getWin32MxcSupportStatus,
  registerWin32MxcReadonlyProvider,
  resetOsSandboxCacheForTest,
} from "../driver/write-scope.ts";
import { createLedger } from "../ledger/index.ts";
import { PickFolderError, type FolderPicker } from "../pick-folder.ts";
import { openTestDb } from "../store/test-helpers.ts";
import type { Db } from "../store/index.ts";
import { FakeLedger, makeMessage } from "./fake-ledger.ts";
import { ROOT_DIR, createUiServer, startUiServer, type RunningUiServer } from "./server.ts";
import { testLogin } from "./test-login.ts";

const TOKEN = "test-token-0123456789abcdef";
const PORT = 4000;
const HOST = `127.0.0.1:${PORT}`;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const INDEX_HTML = "<!doctype html><title>agent-hub</title>";

const NEW_PM = { name: "阿周", defaultModel: "claude-haiku-5-5", persona: "# 性格\n- 简短" };

function expectedServerInfo() {
  const readonlySandbox = process.platform === "win32" ? buildReadonlySandboxFallbackInfo(getWin32MxcSupportStatus()) : undefined;
  return { ...serverInfoFor(process.platform), repoDir: ROOT_DIR, ...(readonlySandbox ? { readonlySandbox } : {}) };
}

let staticDir: string;
let uploadsDir: string;
let sentFilesDir: string;
let ledger: FakeLedger;
let app: FastifyInstance;
/** 每个测试一份库；里面有一个已登录的会话，COOKIE 是它的 cookie（浏览器访问 PORT 时带的）。几个界面服务共用同一份库就认同一个会话。 */
let db: Db;
let login: ReturnType<typeof testLogin>;
let COOKIE: string;

function makeTrustedPeer(peerId: string) {
  return {
    id: peerId,
    name: "LinuxBox",
    platform: "linux",
    certPem: "",
    fingerprint: "a".repeat(64) as never,
    approvedBy: peerId,
    since: 1,
  };
}

function makeFakeMeshOpts(peerId: string) {
  const trusted = makeTrustedPeer(peerId);
  return {
    mesh: {
      trust: {
        get: (id: string) => (id === peerId ? trusted : undefined),
      },
    } as never,
    peers: {
      list: () => [],
      proxyTarget: () => null,
      close: async () => {},
    } as never,
  };
}

async function startMeshTestBridge(ui: RunningUiServer, peerId: string): Promise<{ origin: string; close(): Promise<void> }> {
  const peer = makeTrustedPeer(peerId);
  const server = createNetServer((socket) => {
    ui.acceptMeshConnection({
      socket: socket as never,
      peer,
      link: "lan",
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

beforeEach(async () => {
  staticDir = mkdtempSync(join(tmpdir(), "hub-static-"));
  uploadsDir = join(mkdtempSync(join(tmpdir(), "hub-uploads-")), "uploads");
  sentFilesDir = join(uploadsDir, "..", "sent-files");
  writeFileSync(join(staticDir, "index.html"), INDEX_HTML);
  ledger = new FakeLedger();
  db = openTestDb();
  login = testLogin(db, PORT);
  COOKIE = login.cookie();
  app = createUiServer({ ledger: ledger.asLedger(), token: TOKEN, staticDir, uploadsDir, sentFilesDir, port: PORT, db });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  db.close();
  rmSync(staticDir, { recursive: true, force: true });
  rmSync(join(uploadsDir, ".."), { recursive: true, force: true });
});

interface ReqOpts {
  cookie?: string | null;
  host?: string;
  /** undefined：POST 带同源的 Origin、GET 不带（浏览器就是这样）；null：不带；字符串：原样带。 */
  origin?: string | null;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
}

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

async function call(method: Method, url: string, opts: ReqOpts = {}) {
  const headers: Record<string, string> = { host: opts.host ?? HOST, ...opts.headers };
  const cookie = opts.cookie === undefined ? COOKIE : opts.cookie;
  if (cookie !== null) headers.cookie = cookie;
  const origin = opts.origin === undefined ? (method !== "GET" ? ORIGIN : null) : opts.origin;
  if (origin !== null) headers.origin = origin;
  if (opts.body !== undefined || opts.rawBody !== undefined) headers["content-type"] = "application/json";
  return app.inject({
    method,
    url,
    headers,
    payload: opts.rawBody ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
  });
}

describe("只听本机", () => {
  it("startUiServer 监听 127.0.0.1，返回实际端口，Host 用它就能访问", async () => {
    const running = await startUiServer({ ledger: ledger.asLedger(), token: TOKEN, staticDir, uploadsDir, sentFilesDir, port: 0, db });
    try {
      const addr = running.app.server.address();
      expect(addr).toMatchObject({ address: "127.0.0.1", port: running.port });
      expect(running.port).toBeGreaterThan(0);
      const res = await fetch(`http://127.0.0.1:${running.port}/api/state`, { headers: { cookie: login.cookie(running.port) } });
      expect(res.status).toBe(200);
    } finally {
      await running.close();
    }
  });
});

describe("令牌格式", () => {
  it("太短的令牌（含空串）直接拒绝创建，免得空 cookie 就能登录", () => {
    for (const token of ["", "short", "has space in it 0123456789", "semi;colon-0123456789abc"]) {
      expect(() => createUiServer({ ledger: ledger.asLedger(), token, staticDir, uploadsDir, sentFilesDir })).toThrow(/token/);
    }
  });
});

describe("登录 /auth", () => {
  it("令牌对：设 HttpOnly、SameSite=Strict 的会话 cookie（名字带端口，值是随机的、不是令牌），跳到 /", async () => {
    const res = await call("GET", `/auth?token=${TOKEN}`, { cookie: null });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("/");
    const setCookie = String(res.headers["set-cookie"]);
    expect(setCookie).toContain(`${uiCookieName(HOST)}=`);
    expect(setCookie).not.toContain(TOKEN);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Strict/i);
    expect(setCookie).toMatch(/Path=\//);
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
  });

  it("拿 /auth 设的 cookie 能访问 /api/state", async () => {
    const login = await call("GET", `/auth?token=${TOKEN}`, { cookie: null });
    const cookie = String(login.headers["set-cookie"]).split(";")[0];
    const res = await call("GET", "/api/state", { cookie });
    expect(res.statusCode).toBe(200);
  });

  it("老 cookie（值就是令牌）不再有效，要重登一次", async () => {
    expect((await call("GET", "/api/state", { cookie: `${UI_COOKIE_NAME}=${TOKEN}` })).statusCode).toBe(401);
    expect((await call("GET", "/api/state", { cookie: `${uiCookieName(HOST)}=${TOKEN}` })).statusCode).toBe(401);
  });

  it.each([
    ["令牌不对", `/auth?token=wrong-token-0123456789abc`],
    ["令牌是空串", "/auth?token="],
    ["令牌带了两次", `/auth?token=${TOKEN}&token=${TOKEN}`],
    ["令牌只是前缀", `/auth?token=${TOKEN.slice(0, -1)}`],
    ["令牌多一截", `/auth?token=${TOKEN}x`],
  ])("%s：401，不设 cookie", async (_name, url) => {
    const res = await call("GET", url, { cookie: null });
    expect(res.statusCode).toBe(401);
    expect(res.headers["set-cookie"]).toBeUndefined();
  });
});

/** M2 新接口记下的调用总数。 */
const ledgerCalls = () =>
  ledger.createdPms.length +
  ledger.personaReads.length +
  ledger.personaEdits.length +
  ledger.reverted.length +
  ledger.retried.length +
  ledger.triggerCalls.length +
  ledger.renewed.length +
  ledger.archived.length +
  ledger.unarchived.length +
  ledger.capabilityReads.length +
  ledger.capabilityPatches.length +
  ledger.capabilityResets.length +
  ledger.lookCalls.length;

describe("没登录", () => {
  const apiRequests: Array<[Method, string, unknown?]> = [
    ["GET", "/api/state"],
    ["GET", "/api/conversations/1/messages?before=5"],
    ["POST", "/api/conversations/1/messages", { clientId: "c", text: "hi" }],
    ["POST", "/api/conversations/1/stop"],
    ["GET", "/api/ws"],
    ["GET", "/api/no-such-thing"],
    ["POST", "/api/pms", NEW_PM],
    ["GET", "/api/pms/1/persona"],
    ["PUT", "/api/pms/1/persona", { text: "x" }],
    ["GET", "/api/pms/1/capabilities"],
    ["PATCH", "/api/pms/1/capabilities", { set: { "skill:aws-auth": false } }],
    ["DELETE", "/api/pms/1/capabilities"],
    ["GET", "/api/defaults/capabilities"],
    ["PATCH", "/api/defaults/capabilities", { set: { "skill:aws-auth": false } }],
    ["GET", "/api/capabilities/customized"],
    ["POST", "/api/persona-changes/1/revert"],
    ["POST", "/api/pms/1/triggers", { name: "晨报", body: "x", daily: "09:00" }],
    ["PUT", "/api/triggers/1", { enabled: false }],
    ["DELETE", "/api/triggers/1"],
    ["POST", "/api/messages/1/retry"],
    ["GET", "/api/messages/1/turn-reply"],
    ["POST", "/api/pms/1/renew-session"],
  ];

  it.each(apiRequests)("没 cookie：%s %s 返回 401，不碰账本", async (method, url, body) => {
    const res = await call(method, url, { cookie: null, body, origin: ORIGIN });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ code: "unauthorized", error: "登录过期了" });
    expect(ledger.posted).toEqual([]);
    expect(ledger.stopped).toEqual([]);
    expect(ledgerCalls()).toEqual(0);
  });

  it.each([
    ["错的令牌", () => `${uiCookieName(HOST)}=wrong-token-0123456789abc`],
    ["别的 cookie 名", () => `other=${COOKIE.split("=")[1]}`],
    ["别的端口的 cookie 名", () => `${uiCookieName("127.0.0.1:4001")}=${COOKIE.split("=")[1]}`],
    ["空值", () => `${uiCookieName(HOST)}=`],
  ])("cookie 不对（%s）：401", async (_name, cookie) => {
    expect((await call("GET", "/api/state", { cookie: cookie() })).statusCode).toBe(401);
  });

  it("cookie 夹在别的 cookie 中间也认", async () => {
    const res = await call("GET", "/api/state", { cookie: `a=1; ${COOKIE}; b=2` });
    expect(res.statusCode).toBe(200);
  });

  it("WebSocket 没 cookie 连不上", async () => {
    await expect(app.injectWS("/api/ws?since=100", { headers: { host: HOST, origin: ORIGIN } })).rejects.toThrow(/401/);
    expect(ledger.listenerCount).toBe(0);
  });

  it("WebSocket cookie 不对连不上", async () => {
    await expect(
      app.injectWS("/api/ws", { headers: { host: HOST, origin: ORIGIN, cookie: `${UI_COOKIE_NAME}=wrong-token-0123456789abc` } }),
    ).rejects.toThrow(/401/);
  });
});

describe("防 DNS 重绑定", () => {
  it.each(["127.0.0.1:4000", "localhost:4000", "LOCALHOST:4000"])("Host %s 放行", async (host) => {
    expect((await call("GET", "/api/state", { host })).statusCode).toBe(200);
  });

  it.each([
    "evil.example.com",
    "evil.example.com:4000",
    "127.0.0.1",
    "127.0.0.1:4001",
    "localhost:80",
    "127.0.0.1.evil.com:4000",
    "[::1]:4000",
    "",
  ])("Host %j：403", async (host) => {
    const res = await call("GET", "/api/state", { host });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ code: "forbidden_host", error: "这个网址不能打开 Bellwood" });
  });

  it("没 cookie 又是错 Host：先 403（Host 在认证前查）", async () => {
    expect((await call("GET", "/api/state", { host: "evil.com:4000", cookie: null })).statusCode).toBe(403);
  });

  it("/auth 也要查 Host，错的不设 cookie", async () => {
    const res = await call("GET", `/auth?token=${TOKEN}`, { host: "evil.com:4000", cookie: null });
    expect(res.statusCode).toBe(403);
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  it("静态文件也要查 Host", async () => {
    expect((await call("GET", "/", { host: "evil.com:4000", cookie: null })).statusCode).toBe(403);
  });

  it("WebSocket 握手也要查 Host", async () => {
    await expect(app.injectWS("/api/ws", { headers: { host: "evil.com:4000", origin: ORIGIN, cookie: COOKIE } })).rejects.toThrow(/403/);
  });
});

describe("检查 Origin（浏览器认为 localhost 不同端口是同一个站点，SameSite=Strict 拦不住）", () => {
  const post = (origin?: string | null) =>
    call("POST", "/api/conversations/1/messages", { origin, body: { clientId: "c", text: "hi" } });
  const ws = (origin: string | null, query = "") => {
    const headers: Record<string, string> = { host: HOST, cookie: COOKIE };
    if (origin !== null) headers.origin = origin;
    return app.injectWS(`/api/ws${query}`, { headers });
  };

  it.each(["http://127.0.0.1:4000", "http://localhost:4000", "http://LOCALHOST:4000", "HTTP://127.0.0.1:4000"])("POST 带 Origin %s 放行", async (origin) => {
    expect((await post(origin)).statusCode).toBe(200);
    expect(ledger.posted).toHaveLength(1);
  });

  it.each(["http://127.0.0.1:4000", "http://localhost:4000", "http://LOCALHOST:4000"])("WebSocket 带 Origin %s 放行", async (origin) => {
    const socket = await ws(origin);
    expect(ledger.listenerCount).toBe(1);
    socket.terminate();
  });

  const badOrigins: Array<[string, string]> = [
    ["本机别的端口", "http://127.0.0.1:4001"],
    ["localhost 别的端口", "http://localhost:3000"],
    ["没写端口", "http://127.0.0.1"],
    ["别的域名", "http://evil.example.com"],
    ["别的域名同端口", "http://evil.example.com:4000"],
    ["域名里藏着 127.0.0.1", "http://127.0.0.1.evil.com:4000"],
    ["域名后缀是 localhost", "http://evil-localhost:4000"],
    ["https", "https://127.0.0.1:4000"],
    ["null（沙盒 iframe、file:// 页面）", "null"],
    ["空串", ""],
    ["末尾斜杠", "http://127.0.0.1:4000/"],
    ["带路径", "http://127.0.0.1:4000/x"],
    ["带用户名", "http://user@127.0.0.1:4000"],
    ["端口前补零", "http://127.0.0.1:04000"],
    ["前后有空白", " http://127.0.0.1:4000"],
    ["IPv6", "http://[::1]:4000"],
    ["只有主机名", "127.0.0.1:4000"],
    ["扩展来源", "chrome-extension://abcdef"],
  ];

  it.each(badOrigins)("POST 发消息：Origin 是%s → 403，不碰账本", async (_name, origin) => {
    const res = await post(origin);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ code: "forbidden_origin", error: "请求来源不对，已拦下" });
    expect(ledger.posted).toEqual([]);
  });

  it.each(badOrigins)("POST 停止：Origin 是%s → 403，不碰账本", async (_name, origin) => {
    const res = await call("POST", "/api/conversations/1/stop", { origin });
    expect(res.statusCode).toBe(403);
    expect(ledger.stopped).toEqual([]);
  });

  it.each(badOrigins)("WebSocket：Origin 是%s → 拒绝握手，不留监听者", async (_name, origin) => {
    await expect(ws(origin)).rejects.toThrow(/403/);
    expect(ledger.listenerCount).toBe(0);
  });

  it("POST 没带 Origin：403（浏览器发同源 POST 一定带）", async () => {
    const res = await post(null);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ code: "forbidden_origin", error: "请求来源不对，已拦下" });
    expect(ledger.posted).toEqual([]);
    const stop = await call("POST", "/api/conversations/1/stop", { origin: null });
    expect(stop.statusCode).toBe(403);
    expect(ledger.stopped).toEqual([]);
  });

  it("WebSocket 没带 Origin：拒绝握手，不留监听者", async () => {
    await expect(ws(null, `?since=${ledger.currentSeq}`)).rejects.toThrow(/403/);
    expect(ledger.listenerCount).toBe(0);
  });

  it("GET 不查 Origin：带别的 Origin 或不带都能读", async () => {
    expect((await call("GET", "/api/state", { origin: "http://evil.example.com" })).statusCode).toBe(200);
    expect((await call("GET", "/api/state", { origin: "null" })).statusCode).toBe(200);
    expect((await call("GET", "/api/state", { origin: null })).statusCode).toBe(200);
    expect((await call("GET", "/api/conversations/1/messages?before=3", { origin: "http://evil.example.com" })).statusCode).toBe(200);
  });

  it("Origin 对但没登录：401（Origin 不能代替 cookie）", async () => {
    expect((await call("POST", "/api/conversations/1/stop", { cookie: null })).statusCode).toBe(401);
    await expect(app.injectWS("/api/ws", { headers: { host: HOST, origin: ORIGIN } })).rejects.toThrow(/401/);
  });

  it("Origin 错又没登录：先 403（Origin 在认证前查）", async () => {
    const res = await call("POST", "/api/conversations/1/stop", { cookie: null, origin: "http://evil.example.com" });
    expect(res.statusCode).toBe(403);
  });

  it("端口跟着实际监听的走：真起服务，同源 Origin 放行，别的端口拒绝", async () => {
    const running = await startUiServer({ ledger: ledger.asLedger(), token: TOKEN, staticDir, uploadsDir, sentFilesDir, port: 0, db });
    try {
      const url = `http://127.0.0.1:${running.port}/api/conversations/1/stop`;
      const send = (origin: string) => fetch(url, { method: "POST", headers: { cookie: login.cookie(running.port), origin } });
      expect((await send(`http://127.0.0.1:${running.port}`)).status).toBe(202);
      expect((await send(`http://localhost:${running.port}`)).status).toBe(202);
      expect((await send(`http://127.0.0.1:${running.port + 1}`)).status).toBe(403);
      expect((await send(`http://127.0.0.1:${PORT}`)).status).toBe(403);
    } finally {
      await running.close();
    }
  });
});

describe("GET /api/state 和 /messages?before=", () => {
  it("/api/state 返回账本的快照", async () => {
    ledger.snapshotValue = {
      ...ledger.snapshotValue,
      seq: 0,
      pms: [
        { id: 1, name: "项目经理", vendor: "claude", defaultModel: null, effort: null, personaFile: null, createdAt: 1 },
      ],
      projects: [],
      folders: [],
      conversations: [],
      sessions: [],
      health: [],
      triggers: [],
      schedules: [],
    };
    const res = await call("GET", "/api/state");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ...ledger.snapshotValue, seq: ledger.currentSeq, server: expectedServerInfo(), bootId: expect.any(String) });
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("/api/state 仅在 Windows 无 MXC 时附加 readonlySandbox 并对远端 Mesh 透传，Win+MXC 与 macOS 省略", async () => {
    const winApp = createUiServer({
      ledger: ledger.asLedger(),
      staticDir,
      uploadsDir,
      sentFilesDir,
      token: TOKEN,
      port: PORT,
      db,
      serverInfo: serverInfoFor("win32"),
    });
    const macApp = createUiServer({
      ledger: ledger.asLedger(),
      staticDir,
      uploadsDir,
      sentFilesDir,
      token: TOKEN,
      port: PORT,
      db,
      serverInfo: serverInfoFor("darwin"),
    });
    await winApp.ready();
    await macApp.ready();
    try {
      registerWin32MxcReadonlyProvider({
        available: () => false,
        status: () => ({
          available: false,
          reason: "probe_failed",
          detail: "HCS unsupported on Win10",
          warnings: [],
          nodeVersion: "24.21.0",
          checkedAt: 1,
        }),
        wrapReadonly: () => {
          throw new Error("unused");
        },
      });
      const winRes = await winApp.inject({
        method: "GET",
        url: "/api/state",
        headers: { host: HOST, cookie: COOKIE },
      });
      expect(winRes.statusCode).toBe(200);
      expect(winRes.json().server.readonlySandbox).toEqual({
        mode: "fallback",
        reason: "probe_failed",
        label: "ProcessContainer unsupported",
        detail: "HCS unsupported on Win10",
      });

      const meshRes = await winApp.inject({
        method: "GET",
        url: "/api/state",
        remoteAddress: "10.0.0.42",
        headers: { host: HOST, cookie: COOKIE },
      });
      expect(meshRes.statusCode).toBe(200);
      expect(meshRes.json().server.readonlySandbox).toEqual({
        mode: "fallback",
        reason: "probe_failed",
        label: "ProcessContainer unsupported",
        detail: "HCS unsupported on Win10",
      });

      const macRes = await macApp.inject({
        method: "GET",
        url: "/api/state",
        headers: { host: HOST, cookie: COOKIE },
      });
      expect(macRes.statusCode).toBe(200);
      expect(macRes.json().server.readonlySandbox).toBeUndefined();

      registerWin32MxcReadonlyProvider({
        available: () => true,
        status: () => ({
          available: true,
          reason: "ok",
          warnings: [],
          nodeVersion: "24.21.0",
          checkedAt: 2,
        }),
        wrapReadonly: (base) => base,
      });
      const winMxcRes = await winApp.inject({
        method: "GET",
        url: "/api/state",
        headers: { host: HOST, cookie: COOKIE },
      });
      expect(winMxcRes.statusCode).toBe(200);
      expect(winMxcRes.json().server.readonlySandbox).toBeUndefined();
    } finally {
      resetOsSandboxCacheForTest();
      await winApp.close();
      await macApp.close();
    }
  });

  it("/api/state 带着 projects 和 folders（M2），原样转给网页", async () => {
    const created = ledger.createPm({ ...NEW_PM, folder: "/code/foo" });
    const project = created.project!;
    const mainFolder = { id: 1, projectId: project.id, path: "/code/foo", isMain: true, addedAt: 1, removedAt: null };
    ledger.snapshotValue = {
      ...ledger.snapshotValue,
      projects: [project],
      folders: [mainFolder, { ...mainFolder, id: 2, path: "/code/shared", isMain: false }],
      conversations: [{ conversation: created.conversation, messages: [], hasMore: false }],
    };
    const body = (await call("GET", "/api/state")).json();
    expect(body.projects).toEqual([project]);
    expect(body.folders).toHaveLength(2);
    expect(body).toEqual({ ...ledger.snapshotValue, seq: ledger.currentSeq, server: expectedServerInfo(), bootId: expect.any(String) });
  });

  it("?before= 把对话编号和消息编号原样交给账本，返回它给的页", async () => {
    ledger.messages = [makeMessage(1, 1), makeMessage(2, 1), makeMessage(3, 1), makeMessage(4, 2)];
    const res = await call("GET", "/api/conversations/1/messages?before=3");
    expect(res.statusCode).toBe(200);
    expect(ledger.messagesBeforeCalls).toEqual([{ conversationId: 1, before: 3 }]);
    expect(res.json()).toEqual({ messages: [ledger.messages[0], ledger.messages[1]], hasMore: false });
  });

  it.each(["", "?before=", "?before=abc", "?before=0", "?before=-1", "?before=1.5", "?before=1e3"])(
    "before 不合法（%j）：400，不调账本",
    async (query) => {
      const res = await call("GET", `/api/conversations/1/messages${query}`);
      expect(res.statusCode).toBe(400);
      expect(ledger.messagesBeforeCalls).toEqual([]);
    },
  );

  it("按需单拉对话：ids、workerIds 逗号分隔原样交给账本；不合法、超过上限 400 不调账本", async () => {
    const res = await call("GET", API_PATHS.conversationsLookup({ ids: [1, 2], workerIds: [7] }));
    expect(res.statusCode).toBe(200);
    expect(ledger.lookupCalls).toEqual([{ ids: [1, 2], workerIds: [7] }]);
    expect(res.json()).toEqual({ conversations: ledger.snapshotValue.conversations.filter((c) => c.conversation.id <= 2), sessions: [], bootId: expect.any(String), seq: ledger.currentSeq });
    const tooMany = Array.from({ length: CONVERSATION_LOOKUP_MAX_IDS + 1 }, (_, i) => i + 1);
    for (const url of ["/api/conversations/lookup?ids=abc", "/api/conversations/lookup?ids=0", `/api/conversations/lookup?ids=${tooMany.join(",")}`]) {
      expect((await call("GET", url)).statusCode).toBe(400);
    }
    expect(ledger.lookupCalls).toHaveLength(1);
  });

  it("POST /api/conversations/:id/end ends an open Worker conversation and returns 404 for unknown conversations", async () => {
    expect((await call("POST", API_PATHS.endWorker(1))).statusCode).toBe(202);
    expect(ledger.endedWorkerConversations).toEqual([1]);
    expect((await call("POST", API_PATHS.endWorker(999))).statusCode).toBe(404);
  });

  it("restricts pending cards to authenticated reads with a valid PM id", async () => {
    const path = API_PATHS.pendingCards(1);
    expect((await call("GET", path, { cookie: null })).statusCode).toBe(401);
    expect((await call("GET", API_PATHS.pendingCards(0))).statusCode).toBe(400);
    expect((await call("GET", path)).json()).toEqual([]);
  });

  it("pages waiting cards only when asked, keeps the plain array and checks access and parameters first", async () => {
    const root = mkdtempSync(join(tmpdir(), "hub-waiting-cards-"));
    const realDb = openTestDb();
    const real = createLedger(realDb, { pmHomeRoot: join(root, "pm-home"), dataHome: root });
    const [pm, other] = ["Lin", "Zhou"].map(name => real.createPm({ name, persona: "" })) as [ReturnType<typeof real.createPm>, ReturnType<typeof real.createPm>];
    for (const { sessionId } of [pm, other]) for (let i = 0; i < 26; i++) real.hubCall(sessionId, "ask", { text: `Question ${i}?`, options: ["Yes", "No"] });
    const legacy = realDb.run(`INSERT INTO messages (conversation_id, session_id, sender, kind, text, meta, dedupe_key, created_at, updated_at)
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 40)
      SELECT ?, ?, 'agent', 'text', 'Legacy', '{"needsUser":true}', 'ask:' || ? || ':old-' || i, i, i FROM n`, pm.conversation.id, pm.sessionId, String(pm.sessionId));
    expect(legacy.changes).toBe(40);
    const realApp = createUiServer({ ledger: real, token: TOKEN, staticDir, uploadsDir, sentFilesDir, port: PORT, db });
    await realApp.ready();
    try {
      const get = (url: string, headers: Record<string, string> = {}) => realApp.inject({ method: "GET", url, headers: { host: HOST, cookie: COOKIE, ...headers } });
      const waiting = API_PATHS.waitingCards(pm.pm.id);
      expect((await realApp.inject({ method: "GET", url: waiting, headers: { host: HOST } })).statusCode).toBe(401);
      const state = (await get(API_PATHS.state)).json() as StateSnapshot;
      expect(state.waitingCoverage).toMatchObject({ version: 1, decisionsTruncated: true });
      expect((await get(API_PATHS.pendingCards(pm.pm.id))).json()).toHaveLength(66);

      const first = await get(waiting, { "accept-encoding": "gzip" });
      expect(first.headers["content-encoding"]).toBe("gzip");
      const page = JSON.parse(gunzipSync(first.rawPayload).toString("utf8")) as WaitingCardsPage;
      expect(page.cards).toHaveLength(50);
      const rest = (await get(API_PATHS.waitingCards(pm.pm.id, page.next))).json() as WaitingCardsPage;
      expect(rest.cards).toHaveLength(16);
      expect(rest.next).toBeNull();
      expect((await get(API_PATHS.waitingCards(other.pm.id))).json()).toMatchObject({ next: null });

      expect((await get(API_PATHS.waitingCards(other.pm.id, page.next))).statusCode).toBe(400);
      expect((await get(API_PATHS.waitingCards(999))).statusCode).toBe(404);
      expect((await get(API_PATHS.waitingCards(0))).statusCode).toBe(400);
      for (const query of ["?view=all", "?view=", "?view=waiting&view=waiting", "?view=waiting&cursor=a&cursor=b", "?view=waiting&cursor="]) {
        expect((await get(`${API_PATHS.pendingCards(pm.pm.id)}${query}`)).statusCode, query).toBe(400);
      }
    } finally {
      await realApp.close();
      real.close();
      realDb.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("completed work feed route parses cursor and limit and returns 404 for unknown PM", async () => {
    ledger.snapshotValue = {
      ...ledger.snapshotValue,
      pms: [{ id: 1, name: "Lin", vendor: "claude", defaultModel: null, effort: null, personaFile: null, createdAt: 1, archivedAt: null }],
    };
    expect((await call("GET", API_PATHS.completedWork(1, null))).json()).toEqual({ items: [], total: 0, next: null, bootId: expect.any(String), seq: ledger.currentSeq });
    expect((await call("GET", "/api/pms/1/completed?cursor=tok1&limit=10")).statusCode).toBe(200);
    expect(ledger.completedWorkCalls).toEqual([
      { pmId: 1, cursor: null, limit: 50 },
      { pmId: 1, cursor: "tok1", limit: 10 },
    ]);
    expect((await call("GET", "/api/pms/1/completed?limit=abc")).statusCode).toBe(400);
    expect((await call("GET", API_PATHS.completedWork(99, null))).statusCode).toBe(404);
  });

  it("对话编号不是正整数：400", async () => {
    expect((await call("GET", "/api/conversations/abc/messages?before=3")).statusCode).toBe(400);
    expect((await call("GET", "/api/conversations/0/messages?before=3")).statusCode).toBe(400);
    expect(ledger.messagesBeforeCalls).toEqual([]);
  });

  it("对话不存在：404", async () => {
    const res = await call("GET", "/api/conversations/99/messages?before=3");
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ code: "not_found", error: "要找的东西不在了" });
  });

  it("翻页时对话不存在（包括老的项目群）：404", async () => {
    const res = await call("GET", "/api/conversations/99/messages?before=5");
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ code: "not_found", error: "要找的东西不在了" });
  });
});

describe("发消息 POST /api/conversations/:id/messages", () => {
  it("参数原样交给 ledger.postUserMessage，返回 messageId", async () => {
    const text = "  记住暗号：蓝鲸。\n然后介绍你自己  ";
    const res = await call("POST", "/api/conversations/1/messages", { body: { clientId: "c-1", text } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ messageId: 1 });
    expect(ledger.posted).toEqual([{ conversationId: 1, clientId: "c-1", text }]);
  });

  it("同一个 clientId 发两次：两次返回同一个 messageId（幂等靠账本，界面服务不拦也不改）", async () => {
    const body = { clientId: "dup", text: "hi" };
    const a = await call("POST", "/api/conversations/1/messages", { body });
    const b = await call("POST", "/api/conversations/1/messages", { body });
    expect(a.json()).toEqual(b.json());
    expect(ledger.posted).toHaveLength(2);
    expect(ledger.messages).toHaveLength(1);
  });

  it("不同 clientId 是不同消息", async () => {
    const a = await call("POST", "/api/conversations/1/messages", { body: { clientId: "a", text: "hi" } });
    const b = await call("POST", "/api/conversations/1/messages", { body: { clientId: "b", text: "hi" } });
    expect(a.json()).not.toEqual(b.json());
  });

  it("刚好 100 KB 放行（按 UTF-8 字节算）", async () => {
    const res = await call("POST", "/api/conversations/1/messages", {
      body: { clientId: "c", text: "a".repeat(MAX_MESSAGE_BYTES) },
    });
    expect(res.statusCode).toBe(200);
  });

  it("按字节不按字符：中文 34134 个字（102402 字节）超限", async () => {
    const text = "蓝".repeat(Math.floor(MAX_MESSAGE_BYTES / 3) + 1);
    expect(text.length).toBeLessThan(MAX_MESSAGE_BYTES);
    const res = await call("POST", "/api/conversations/1/messages", { body: { clientId: "c", text } });
    expect(res.statusCode).toBe(400);
    expect(ledger.posted).toEqual([]);
  });

  const bad: Array<[string, unknown]> = [
    ["空文本", { clientId: "c", text: "" }],
    ["只有空白", { clientId: "c", text: " \n\t " }],
    ["超过 100 KB", { clientId: "c", text: "a".repeat(MAX_MESSAGE_BYTES + 1) }],
    ["少了 clientId", { text: "hi" }],
    ["clientId 是空串", { clientId: "", text: "hi" }],
    ["clientId 太长", { clientId: "x".repeat(201), text: "hi" }],
    ["clientId 不是字符串", { clientId: 123, text: "hi" }],
    ["少了 text", { clientId: "c" }],
    ["text 不是字符串", { clientId: "c", text: 123 }],
    ["text 是 null", { clientId: "c", text: null }],
    ["body 是数组", [{ clientId: "c", text: "hi" }]],
    ["body 是 null", null],
    ["body 是字符串", "hi"],
  ];
  it.each(bad)("请求体不对（%s）：400，不调账本", async (_name, body) => {
    const res = await call("POST", "/api/conversations/1/messages", { rawBody: JSON.stringify(body) });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ code: "invalid", error: "请求内容不对" });
    expect(ledger.posted).toEqual([]);
  });

  it("整个请求体超过 1 MB：413，响应是中文 too_large，不透传 Fastify 英文原文；不调账本", async () => {
    const res = await call("POST", "/api/conversations/1/messages", {
      rawBody: JSON.stringify({ clientId: "c", text: "hi", pad: " ".repeat(1024 * 1024 + 1) }),
    });
    expect(res.statusCode).toBe(413);
    expect(res.json()).toEqual({ code: "too_large", error: "内容太大，发不出去" });
    expect(ledger.posted).toEqual([]);
  });

  it("body 不是合法 JSON：400，应答是中文且不含英文异常原文，不调账本", async () => {
    const res = await call("POST", "/api/conversations/1/messages", { rawBody: "{not json" });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ code: "invalid", error: "请求内容不对" });
    expect(res.body).not.toMatch(/JSON|Unexpected|SyntaxError/i);
    expect(ledger.posted).toEqual([]);
  });

  it("没有 body：400，不调账本", async () => {
    const res = await call("POST", "/api/conversations/1/messages", {});
    expect(res.statusCode).toBe(400);
    expect(ledger.posted).toEqual([]);
  });

  it("对话编号不是正整数：400", async () => {
    const res = await call("POST", "/api/conversations/abc/messages", { body: { clientId: "c", text: "hi" } });
    expect(res.statusCode).toBe(400);
    expect(ledger.posted).toEqual([]);
  });

  it("对话不存在（账本抛 ConversationNotFoundError）：404", async () => {
    const res = await call("POST", "/api/conversations/99/messages", { body: { clientId: "c", text: "hi" } });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ code: "not_found", error: "要找的东西不在了" });
  });

  it("账本别的错误：500，不泄露内部信息，且日志有记录", async () => {
    const errorSpy = vi.spyOn(Object.getPrototypeOf(app.log), "error");
    try {
      ledger.failWith = new Error("SQLITE_BUSY: secret internals");
      const res = await call("POST", "/api/conversations/1/messages", { body: { clientId: "c", text: "hi" } });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ code: "internal", error: "守护进程出了意外的错，已记进日志" });
      expect(res.body).not.toContain("SQLITE");
      expect(errorSpy).toHaveBeenCalledWith({ err: ledger.failWith }, "ui-server request failed");
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("Worker 的对话（M3，kind worker）：界面服务不另设接口，和别的对话走同样的几个", () => {
  it("/api/state 把 Worker 的对话、消息、会话原样转给网页", async () => {
    const workerConversation = { id: 30, kind: "worker", pmId: 1, projectId: 1, title: "修 X", createdAt: 1 } as const;
    const line = { ...makeMessage(5, 1), sender: "system", kind: "worker", workerId: 3, meta: { workerId: 3, event: "started" } } as const;
    ledger.snapshotValue = {
      ...ledger.snapshotValue,
      conversations: [{ conversation: workerConversation, messages: [{ ...makeMessage(6, 30), sender: "pm", workerId: 3 }, line], hasMore: false }],
    };
    expect((await call("GET", "/api/state")).json()).toEqual({ ...ledger.snapshotValue, seq: ledger.currentSeq, server: expectedServerInfo(), bootId: expect.any(String) });
  });

  it("按会话翻页、点停止：和项目经理的对话一样", async () => {
    ledger.conversations.add(30);
    ledger.messages = [makeMessage(1, 30), makeMessage(2, 30), makeMessage(3, 30)];
    const page = await call("GET", "/api/conversations/30/messages?before=3");
    expect(page.json()).toEqual({ messages: [ledger.messages[0], ledger.messages[1]], hasMore: false });
    expect((await call("POST", "/api/conversations/30/stop")).statusCode).toBe(202);
    expect(ledger.stopped).toEqual([30]);
  });
});

describe("停止 POST /api/conversations/:id/stop", () => {
  it("调用 ledger.requestStop，返回 202", async () => {
    const res = await call("POST", "/api/conversations/1/stop");
    expect(res.statusCode).toBe(202);
    expect(ledger.stopped).toEqual([1]);
  });

  it("对话不存在：404", async () => {
    const res = await call("POST", "/api/conversations/99/stop");
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ code: "not_found", error: "要找的东西不在了" });
    expect(ledger.stopped).toEqual([]);
  });

  it("对话编号不是正整数：400", async () => {
    expect((await call("POST", "/api/conversations/abc/stop")).statusCode).toBe(400);
    expect(ledger.stopped).toEqual([]);
  });

  it("账本出错：500", async () => {
    ledger.failWith = new Error("boom");
    expect((await call("POST", "/api/conversations/1/stop")).statusCode).toBe(500);
  });
});

// ---- M2 新接口 ----

const NEW_ENDPOINTS: Array<[string, Method, string, unknown?]> = [
  ["POST /api/pms", "POST", "/api/pms", NEW_PM],
  ["PUT persona", "PUT", "/api/pms/1/persona", { text: "新正文" }],
  ["PUT look", "PUT", "/api/pms/1/look", { fruit: "kiwi", color: null }],
  ["PUT pin", "PUT", "/api/pms/1/pin", { pinned: true }],
  ["PATCH capabilities", "PATCH", "/api/pms/1/capabilities", { set: { "skill:aws-auth": false } }],
  ["DELETE capabilities", "DELETE", "/api/pms/1/capabilities"],
  ["PATCH default capabilities", "PATCH", "/api/defaults/capabilities", { set: { "skill:aws-auth": false } }],
  ["POST revert", "POST", "/api/persona-changes/1/revert"],
  ["POST trigger", "POST", "/api/pms/1/triggers", { name: "晨报", body: "x", daily: "09:00" }],
  ["PUT trigger", "PUT", "/api/triggers/1", { enabled: false }],
  ["DELETE trigger", "DELETE", "/api/triggers/1"],
  ["POST retry", "POST", "/api/messages/1/retry"],
  ["POST renew-session", "POST", "/api/pms/1/renew-session"],
  ["POST archive", "POST", "/api/pms/1/archive"],
  ["POST unarchive", "POST", "/api/pms/1/unarchive"],
];

/** 每个新接口都被这三道检查拦：Host、Origin（会改状态的请求都查，包括 PUT）、cookie。 */
describe("新接口的 Host、Origin、cookie 检查", () => {
  it.each(NEW_ENDPOINTS)("%s：Origin 不对、没带、别的端口都是 403，不碰账本", async (_name, method, url, body) => {
    for (const origin of ["http://evil.example.com", "http://127.0.0.1:4001", "null", "", null]) {
      const res = await call(method, url, { origin, body });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ code: "forbidden_origin", error: "请求来源不对，已拦下" });
    }
    expect(ledgerCalls()).toBe(0);
  });

  it.each(NEW_ENDPOINTS)("%s：Host 不对 403，没 cookie 401，Origin 对了也不能代替 cookie", async (_name, method, url, body) => {
    expect((await call(method, url, { host: "evil.com:4000", body })).statusCode).toBe(403);
    const res = await call(method, url, { cookie: null, body });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ code: "unauthorized", error: "登录过期了" });
    expect(ledgerCalls()).toBe(0);
  });

  it("GET persona：没 cookie 401、Host 不对 403；GET 不查 Origin", async () => {
    expect((await call("GET", "/api/pms/1/persona", { cookie: null })).statusCode).toBe(401);
    expect((await call("GET", "/api/pms/1/persona", { host: "evil.com:4000" })).statusCode).toBe(403);
    expect((await call("GET", "/api/pms/1/persona", { origin: "http://evil.example.com" })).statusCode).toBe(200);
  });

  it.each([
    ["会话令牌当 Bearer", { authorization: "Bearer session-token-0123456789abcdef" }],
    ["界面令牌当 Bearer", { authorization: `Bearer ${TOKEN}` }],
  ])("%s：没有 cookie 时一律 401（会话令牌进不了界面接口）", async (_name, headers) => {
    for (const [, method, url, body] of NEW_ENDPOINTS) {
      expect((await call(method, url, { cookie: null, headers, body })).statusCode).toBe(401);
    }
    expect((await call("GET", "/api/pms/1/persona", { cookie: null, headers })).statusCode).toBe(401);
    expect((await call("GET", "/api/state", { cookie: null, headers })).statusCode).toBe(401);
    expect(ledgerCalls()).toBe(0);
  });
});

/** 账本抛 LedgerRequestError：按 LEDGER_ERROR_HTTP_STATUS 映射，error 是它的 message，code 是它的 code。 */
describe("账本拒绝请求时的 HTTP 状态", () => {
  const STATUS: Record<LedgerErrorCode, number> = { invalid: 400, not_found: 404, forbidden: 403, conflict: 409, git_failed: 409 };
  const CASES = NEW_ENDPOINTS.flatMap(([name, method, url, body]) =>
    LEDGER_ERROR_CODES.map((code) => [name, code, method, url, body] as const),
  );

  it.each(CASES)("%s：账本抛 %s", async (_name, code, method, url, body) => {
    ledger.failWith = new LedgerRequestError(code, `原因：${code}`);
    const res = await call(method, url, { body });
    expect(res.statusCode).toBe(STATUS[code]);
    expect(res.json()).toEqual({ error: `原因：${code}`, code });
  });

  it("GET persona：四种错误码也一样映射", async () => {
    for (const code of LEDGER_ERROR_CODES) {
      ledger.failWith = new LedgerRequestError(code, `原因：${code}`);
      const res = await call("GET", "/api/pms/1/persona");
      expect(res.statusCode).toBe(STATUS[code]);
      expect(res.json()).toEqual({ error: `原因：${code}`, code });
    }
  });

  it("账本别的错误：500，不泄露内部信息", async () => {
    ledger.failWith = new Error("SQLITE_BUSY: /secret/path");
    for (const [, method, url, body] of NEW_ENDPOINTS) {
      const res = await call(method, url, { body });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ code: "internal", error: "守护进程出了意外的错，已记进日志" });
    }
  });

  it("老接口抛 LedgerRequestError 也照样映射", async () => {
    ledger.failWith = new LedgerRequestError("conflict", "冲突");
    const res = await call("POST", "/api/conversations/1/messages", { body: { clientId: "c", text: "hi" } });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "冲突", code: "conflict" });
  });
});

describe("POST /api/pms 建项目经理", () => {
  it("四个字段都对：调 ledger.createPm，201 返回项目经理编号和私聊编号", async () => {
    const res = await call("POST", "/api/pms", { body: NEW_PM });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ pmId: 7, conversationId: 70 });
    expect(ledger.createdPms).toEqual([NEW_PM]);
  });

  it("主文件夹可选：给了原样交给账本（带 ~ 也不展开，账本解析）", async () => {
    const body = { ...NEW_PM, folder: "~/code/foo" };
    expect((await call("POST", "/api/pms", { body })).statusCode).toBe(201);
    expect(ledger.createdPms).toEqual([body]);
  });

  it("账本抛 invalid（比如文件夹不存在）：400，带原因，原样给用户看", async () => {
    ledger.failWith = new LedgerRequestError("invalid", "文件夹不存在，请先建好：/x");
    const res = await call("POST", "/api/pms", { body: { ...NEW_PM, folder: "/x" } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "文件夹不存在，请先建好：/x", code: "invalid" });
  });

  it("厂商、思考程度：给了原样交给账本，effort 可以是 null", async () => {
    const bodies = [
      { ...NEW_PM, vendor: "claude", effort: "low" },
      { ...NEW_PM, effort: null },
      { ...NEW_PM, capabilities: { from: "default" } },
      { ...NEW_PM, capabilities: { from: "pm", pmId: 3 } },
    ];
    for (const body of bodies) expect((await call("POST", "/api/pms", { body })).statusCode).toBe(201);
    expect(ledger.createdPms).toEqual(bodies);
  });

  it("defaultModel 不给、给 null、给空串都放行，原样交给账本", async () => {
    const { defaultModel: _omit, ...withoutModel } = NEW_PM;
    for (const body of [withoutModel, { ...NEW_PM, defaultModel: null }, { ...NEW_PM, defaultModel: "" }]) {
      expect((await call("POST", "/api/pms", { body })).statusCode).toBe(201);
    }
    expect(ledger.createdPms).toEqual([withoutModel, { ...NEW_PM, defaultModel: null }, { ...NEW_PM, defaultModel: "" }]);
  });

  it("边界刚好放行：名字 40 个字符、性格设定 32 KB（按字节）、模型名 100 个字符、路径 4096 字节", async () => {
    const body = {
      name: "名".repeat(MAX_NAME_CHARS),
      defaultModel: "m".repeat(MAX_MODEL_CHARS),
      persona: "a".repeat(MAX_PERSONA_BYTES),
      folder: "/".padEnd(MAX_PATH_BYTES, "a"),
    };
    expect((await call("POST", "/api/pms", { body })).statusCode).toBe(201);
    expect(ledger.createdPms).toHaveLength(1);
  });

  it("兼容旧客户端传入的 mode 字段并忽略它", async () => {
    const res = await call("POST", "/api/pms", { body: { ...NEW_PM, mode: "manage_only" } });
    expect(res.statusCode).toBe(201);
    expect(ledger.createdPms).toEqual([NEW_PM]);
  });

  const persona = "a".repeat(MAX_PERSONA_BYTES);
  const badBodies: Array<[string, unknown]> = [
    ["名字是空串", { ...NEW_PM, name: "" }],
    ["名字全是空白", { ...NEW_PM, name: "   " }],
    ["名字超过 40 个字符", { ...NEW_PM, name: "名".repeat(MAX_NAME_CHARS + 1) }],
    ["名字带换行", { ...NEW_PM, name: "阿\n周" }],
    ["名字带 U+2028", { ...NEW_PM, name: "阿 周" }],
    ["名字不是字符串", { ...NEW_PM, name: 5 }],
    ["没给名字", { persona: "x" }],
    ["mode 不是两种之一", { ...NEW_PM, mode: "default" }],
    ["mode 是空串", { ...NEW_PM, mode: "" }],
    ["性格设定超过 32 KB（多 1 字节）", { ...NEW_PM, persona: `${persona}a` }],
    ["性格设定按字节算：中文 10923 个字（32769 字节）", { ...NEW_PM, persona: "字".repeat(10923) }],
    ["性格设定不是字符串", { ...NEW_PM, persona: ["x"] }],
    ["没给性格设定", { name: "阿周" }],
    ["模型名超过 100 个字符", { ...NEW_PM, defaultModel: "m".repeat(MAX_MODEL_CHARS + 1) }],
    ["模型名不是字符串", { ...NEW_PM, defaultModel: 3 }],
    ["厂商不在清单里", { ...NEW_PM, vendor: "unknown" }],
    ["思考程度不是字符串", { ...NEW_PM, effort: 1 }],
    ["路径是空串", { ...NEW_PM, folder: "" }],
    ["路径全是空白", { ...NEW_PM, folder: "  " }],
    ["路径超过 4096 字节", { ...NEW_PM, folder: "/".padEnd(MAX_PATH_BYTES + 1, "a") }],
    ["路径按字节算：中文 1366 个字（4098 字节）", { ...NEW_PM, folder: "字".repeat(1366) }],
    ["路径带 NUL", { ...NEW_PM, folder: "/x\u0000y" }],
    ["路径不是字符串", { ...NEW_PM, folder: 1 }],
    ["capabilities.from 非法", { ...NEW_PM, capabilities: { from: "recent" } }],
    ["capabilities from=pm 缺 pmId", { ...NEW_PM, capabilities: { from: "pm" } }],
    ["capabilities from=pm 的 pmId 非正整数", { ...NEW_PM, capabilities: { from: "pm", pmId: 0 } }],
    ["capabilities from=all 是旧写法", { ...NEW_PM, capabilities: { from: "all" } }],
    ["capabilities from=default 带多余字段", { ...NEW_PM, capabilities: { from: "default", pmId: 1 } }],
    ["多余字段", { ...NEW_PM, avatarFile: "x.png" }],
    ["body 是数组", [NEW_PM]],
    ["body 是 null", null],
    ["body 是字符串", "hi"],
  ];

  it.each(badBodies)("请求体不对：%s → 400，code 是 invalid，不调账本", async (_name, body) => {
    const res = await call("POST", "/api/pms", { rawBody: JSON.stringify(body) });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: "invalid" });
    expect(typeof res.json().error).toBe("string");
    expect(ledger.createdPms).toEqual([]);
  });

  it("body 不是合法 JSON、没有 body：400，不调账本", async () => {
    expect((await call("POST", "/api/pms", { rawBody: "{oops" })).statusCode).toBe(400);
    expect((await call("POST", "/api/pms")).statusCode).toBe(400);
    expect(ledger.createdPms).toEqual([]);
  });
});

describe("POST /api/projects（11-03 拿掉了单独建项目的入口）", () => {
  it("登录了也是 404，不调账本", async () => {
    const res = await call("POST", "/api/projects", { body: { name: "foo", folder: "/x", pmId: 1 } });
    expect(res.statusCode).toBe(404);
    expect(ledgerCalls()).toBe(0);
  });
});

describe("性格设定 GET、PUT /api/pms/:id/persona 和 POST /api/persona-changes/:id/revert", () => {
  it("GET：把项目经理编号交给账本，原样返回 PersonaView", async () => {
    const res = await call("GET", "/api/pms/3/persona");
    expect(res.statusCode).toBe(200);
    expect(ledger.personaReads).toEqual([3]);
    expect(res.json()).toMatchObject({ pmId: 3, text: "性格设定正文", revertableChangeId: 1 });
    expect(res.json().changes).toHaveLength(1);
  });

  it.each(["abc", "0", "-1", "1.5", "01"])("GET：项目经理编号 %s 不是正整数 → 400", async (id) => {
    expect((await call("GET", `/api/pms/${id}/persona`)).statusCode).toBe(400);
    expect(ledger.personaReads).toEqual([]);
  });

  it("PUT：text、mode、reason 原样交给账本（actor 是用户），返回 { changed: true, persona }", async () => {
    const body = { text: "# 新\n- 用列表", reason: "用户要求" };
    const res = await call("PUT", "/api/pms/3/persona", { body });
    expect(res.statusCode).toBe(200);
    expect(ledger.personaEdits).toEqual([{ pmId: 3, input: body, actor: { kind: "user" } }]);
    expect(res.json()).toMatchObject({ changed: true, persona: { pmId: 3 } });
  });

  it("PUT：只给 text 或空串（清空记忆）都行", async () => {
    for (const body of [{ text: "x" }, { text: "" }]) {
      expect((await call("PUT", "/api/pms/3/persona", { body })).statusCode).toBe(200);
    }
    expect(ledger.personaEdits.map((e) => e.input)).toEqual([{ text: "x" }, { text: "" }]);
  });

  it("PUT：厂商、模型、思考程度原样交给账本；model、effort 给 null 是改回默认", async () => {
    const bodies = [{ vendor: "claude", model: "haiku", effort: "low" }, { model: null }, { effort: null }, { model: "claude-opus-5-5", effort: "max" }];
    for (const body of bodies) expect((await call("PUT", "/api/pms/3/persona", { body })).statusCode).toBe(200);
    expect(ledger.personaEdits.map((e) => e.input)).toEqual(bodies);
  });

  it("PUT：账本说值不对（比如思考程度不在清单里）→ 400，原因原样给网页", async () => {
    ledger.failWith = new LedgerRequestError("invalid", "思考程度只能是 low、medium、high、xhigh、max");
    const res = await call("PUT", "/api/pms/3/persona", { body: { effort: "low" } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "思考程度只能是 low、medium、high、xhigh、max", code: "invalid" });
  });

  it("PUT：账本说没改动（change 为 null）→ changed 是 false", async () => {
    ledger.personaChange = null;
    const res = await call("PUT", "/api/pms/3/persona", { body: { text: "一样的" } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ changed: false, persona: { pmId: 3, changes: [], revertableChangeId: null } });
  });

  it("PUT：边界刚好放行：32 KB、理由 500 个字符", async () => {
    const body = { text: "a".repeat(MAX_PERSONA_BYTES), reason: "理".repeat(MAX_REASON_CHARS) };
    expect((await call("PUT", "/api/pms/3/persona", { body })).statusCode).toBe(200);
  });

  const badPuts: Array<[string, unknown]> = [
    ["什么都没给", {}],
    ["只给了 reason", { reason: "x" }],
    ["text 超过 32 KB", { text: "a".repeat(MAX_PERSONA_BYTES + 1) }],
    ["text 不是字符串", { text: 1 }],
    ["text 是 null", { text: null }],
    ["mode 不对", { mode: "foo" }],
    ["mode 不是字符串", { mode: 1 }],
    ["vendor 不在清单里", { vendor: "unknown" }],
    ["vendor 是 null", { vendor: null }],
    ["model 超过 100 个字符", { model: "m".repeat(MAX_MODEL_CHARS + 1) }],
    ["model 不是字符串", { model: 3 }],
    ["effort 不是字符串", { effort: true }],
    ["reason 超过 500 个字符", { text: "x", reason: "理".repeat(MAX_REASON_CHARS + 1) }],
    ["reason 不是字符串", { text: "x", reason: 1 }],
    ["多余字段", { text: "x", pmId: 2 }],
    ["body 是数组", ["x"]],
  ];

  it.each(badPuts)("PUT 请求体不对：%s → 400，code 是 invalid，不调账本", async (_name, body) => {
    const res = await call("PUT", "/api/pms/3/persona", { rawBody: JSON.stringify(body) });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: "invalid" });
    expect(ledger.personaEdits).toEqual([]);
  });

  it("PUT：没有 body、不是合法 JSON、编号不对 → 400，不调账本", async () => {
    expect((await call("PUT", "/api/pms/3/persona")).statusCode).toBe(400);
    expect((await call("PUT", "/api/pms/3/persona", { rawBody: "{" })).statusCode).toBe(400);
    expect((await call("PUT", "/api/pms/abc/persona", { body: { text: "x" } })).statusCode).toBe(400);
    expect(ledger.personaEdits).toEqual([]);
  });

  it("revert：把修改记录编号交给账本，返回 { changed: true, persona }", async () => {
    const res = await call("POST", "/api/persona-changes/5/revert");
    expect(res.statusCode).toBe(200);
    expect(ledger.reverted).toEqual([5]);
    expect(res.json()).toMatchObject({ changed: true, persona: { revertableChangeId: 1 } });
  });

  it("revert：账本说没改动 → changed 是 false", async () => {
    ledger.personaChange = null;
    expect((await call("POST", "/api/persona-changes/5/revert")).json()).toMatchObject({ changed: false });
  });

  it.each(["abc", "0", "-3", "2.5"])("revert：编号 %s 不是正整数 → 400，不调账本", async (id) => {
    expect((await call("POST", `/api/persona-changes/${id}/revert`)).statusCode).toBe(400);
    expect(ledger.reverted).toEqual([]);
  });

  it("账本说不存在 → 404；不是最近一次 → 409（带原因，界面提示“只能撤销最近一次”）", async () => {
    ledger.failWith = new LedgerRequestError("not_found", "没有这条修改记录");
    expect((await call("POST", "/api/persona-changes/5/revert")).statusCode).toBe(404);
    ledger.failWith = new LedgerRequestError("conflict", "只能撤销最近一次修改");
    const res = await call("POST", "/api/persona-changes/5/revert");
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "只能撤销最近一次修改", code: "conflict" });
  });
});

describe("POST /api/messages/:id/retry 重试失败的消息", () => {
  it("调 ledger.retryMessage，202 返回消息编号", async () => {
    const res = await call("POST", "/api/messages/12/retry");
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ messageId: 12 });
    expect(ledger.retried).toEqual([12]);
  });

  it.each(["abc", "0", "-1", "1.5", "007"])("消息编号 %s 不是正整数 → 400，不调账本", async (id) => {
    const res = await call("POST", `/api/messages/${id}/retry`);
    expect(res.statusCode).toBe(400);
    expect(ledger.retried).toEqual([]);
  });

  it("消息不存在 → 404，不是失败状态 → 409，都带账本的原因", async () => {
    ledger.failWith = new LedgerRequestError("not_found", "没有这条消息");
    expect((await call("POST", "/api/messages/12/retry")).json()).toEqual({ error: "没有这条消息", code: "not_found" });
    ledger.failWith = new LedgerRequestError("conflict", "只有失败的消息能重试");
    const res = await call("POST", "/api/messages/12/retry");
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "只有失败的消息能重试", code: "conflict" });
  });
});

describe("GET /api/messages/:id/turn-reply 转交问题的正式回复", () => {
  it("账本有这条消息：回原消息和回复；回复还没有时 reply 是 null", async () => {
    const request = { ...makeMessage(12, 1, "飞书接入做到哪里了"), sender: "user" as const, status: "replied" as const, meta: { replyId: 13 } };
    const reply = makeMessage(13, 1, "做到一半");
    ledger.turnReplies.set(12, { request, reply });
    const res = await call("GET", "/api/messages/12/turn-reply");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ request, reply });
    ledger.turnReplies.set(14, { request: { ...request, id: 14, status: "processing", meta: null }, reply: null });
    expect((await call("GET", "/api/messages/14/turn-reply")).json()).toMatchObject({ request: { id: 14 }, reply: null });
  });

  it("账本里没有（不存在、不是项目经理对话里的用户消息）→ 404；编号不是正整数 → 400", async () => {
    const res = await call("GET", "/api/messages/12/turn-reply");
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: "not_found" });
    for (const id of ["abc", "0", "-1", "1.5", "007"]) expect((await call("GET", `/api/messages/${id}/turn-reply`)).statusCode).toBe(400);
  });
});

describe("POST /api/pms/:id/renew-session 开新会话", () => {
  it("调 ledger.renewSession，202 返回这次交接的编号", async () => {
    const res = await call("POST", "/api/pms/3/renew-session");
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ handoverId: 50 });
    expect(ledger.renewed).toEqual([3]);
  });

  it("项目经理不存在 → 404", async () => {
    ledger.failWith = new LedgerRequestError("not_found", "没有编号 3 的项目经理");
    const res = await call("POST", "/api/pms/3/renew-session");
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "没有编号 3 的项目经理", code: "not_found" });
  });
});

describe("POST /api/pms/:id/archive 与 /api/pms/:id/unarchive 归档与恢复项目经理", () => {
  it("archive 调 ledger.archivePm，200 返回 { pm }", async () => {
    const res = await call("POST", "/api/pms/3/archive");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ pm: { id: 3, archivedAt: 1_000 } });
    expect(ledger.archived).toEqual([3]);
  });

  it("unarchive 调 ledger.unarchivePm，200 返回 { pm }", async () => {
    const res = await call("POST", "/api/pms/3/unarchive");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ pm: { id: 3, archivedAt: null } });
    expect(ledger.unarchived).toEqual([3]);
  });

  it.each(["abc", "0", "-1", "1.5"])("编号 %s 不是正整数 → 400，不调账本", async (id) => {
    expect((await call("POST", `/api/pms/${id}/archive`)).statusCode).toBe(400);
    expect((await call("POST", `/api/pms/${id}/unarchive`)).statusCode).toBe(400);
    expect(ledger.archived).toEqual([]);
    expect(ledger.unarchived).toEqual([]);
  });

  it("项目经理不存在 → 404", async () => {
    ledger.failWith = new LedgerRequestError("not_found", "没有编号 3 的项目经理");
    expect((await call("POST", "/api/pms/3/archive")).statusCode).toBe(404);
    expect((await call("POST", "/api/pms/3/unarchive")).statusCode).toBe(404);
  });
});

describe("能力接口：Project defaults、总助、单个项目", () => {
  const seenScopes: Array<string | null> = [];
  let invalidated = 0;
  const fakeInv: CapabilityInventory = {
    scannedAt: 42_000,
    items: [{ key: "skill:aws-auth", kind: "skill", name: "aws-auth", description: "AWS auth", groupId: "skill:global", vendors: ["claude", "codex"] }],
    groups: [],
    truncated: false,
  };

  beforeEach(async () => {
    seenScopes.length = 0;
    invalidated = 0;
    ledger.pmMainFolders.set(3, "/code/proj-3");
    await app.close();
    app = createUiServer({
      ledger: ledger.asLedger(),
      token: TOKEN,
      staticDir,
      uploadsDir,
      sentFilesDir,
      port: PORT,
      db,
      capabilityInventory: {
        get: async ({ projectDir }) => {
          seenScopes.push(projectDir);
          return fakeInv;
        },
        invalidate: () => {
          invalidated++;
        },
      },
    });
    await app.ready();
  });

  const ALL_ON = { base: { skill: "all", mcp: "all", connector: "all" }, overrides: {} };

  it("GET 项目：带库存、生效选择和继承关系（Project defaults 加项目特例），看项目主文件夹；?refresh=1 先 invalidate", async () => {
    const res = await call("GET", "/api/pms/3/capabilities");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      scope: { kind: "pm", pmId: 3 },
      inventory: fakeInv,
      policy: ALL_ON,
      inheritance: { defaults: ALL_ON, layer: { base: {}, overrides: {} } },
    });
    expect(seenScopes).toEqual(["/code/proj-3"]);
    expect(invalidated).toBe(0);
    expect((await call("GET", "/api/pms/3/capabilities?refresh=1")).statusCode).toBe(200);
    expect(invalidated).toBe(1);
  });

  it("PATCH Project defaults 后项目跟着变；项目 PATCH 只钉住和默认不同的项，DELETE 一键恢复继承", async () => {
    const defaults = await call("PATCH", "/api/defaults/capabilities", { body: { set: { "mcp:codegraph": false } } });
    expect(defaults.statusCode).toBe(200);
    expect((defaults.json() as CapabilitiesView).scope).toEqual({ kind: "default" });
    expect((defaults.json() as CapabilitiesView).inheritance).toBeNull();
    expect((await call("GET", "/api/defaults/capabilities")).json()).toMatchObject({ policy: { overrides: { "mcp:codegraph": false } } });

    const patched = (await call("PATCH", "/api/pms/3/capabilities", { body: { set: { "skill:aws-auth": false, "mcp:codegraph": false } } })).json() as CapabilitiesView;
    expect(patched.policy.overrides).toEqual({ "mcp:codegraph": false, "skill:aws-auth": false });
    expect(patched.inheritance?.layer.overrides).toEqual({ "skill:aws-auth": false });
    expect((await call("GET", "/api/capabilities/customized")).json()).toEqual({ pmIds: [3] });

    const reset = await call("DELETE", "/api/pms/3/capabilities");
    expect(reset.statusCode).toBe(200);
    expect((reset.json() as CapabilitiesView).policy.overrides).toEqual({ "mcp:codegraph": false });
    expect(ledger.capabilityResets).toEqual([3]);
    expect((await call("GET", "/api/capabilities/customized")).json()).toEqual({ pmIds: [] });
    expect(ledger.capabilityPatches.map((p) => p.scope)).toEqual([{ kind: "default" }, { kind: "pm", pmId: 3 }]);
    expect(seenScopes).toEqual([null, null, "/code/proj-3", "/code/proj-3"]);
  });

  it("GET、PATCH /api/router/capabilities：总助默认三类全关，看全局清单", async () => {
    const view = (await call("GET", "/api/router/capabilities?refresh=1")).json() as CapabilitiesView;
    expect(view.scope).toEqual({ kind: "router" });
    expect(view.policy).toEqual({ base: { skill: "none", mcp: "none", connector: "none" }, overrides: {} });
    expect(invalidated).toBe(1);
    const patched = await call("PATCH", "/api/router/capabilities", { body: { set: { "mcp:codegraph": true } } });
    expect((patched.json() as CapabilitiesView).policy.overrides).toEqual({ "mcp:codegraph": true });
    expect(seenScopes).toEqual([null, null]);
  });

  it("请求体不对回 400；编号不对回 400；不存在的项目经理回 404", async () => {
    const tooManySet = Object.fromEntries(Array.from({ length: PM_CAPABILITY_PATCH_MAX_KEYS + 1 }, (_, i) => [`skill:s-${i}`, false]));
    for (const path of ["/api/pms/3/capabilities", "/api/defaults/capabilities", "/api/router/capabilities"]) {
      for (const bad of [
        {},
        { set: {} },
        { extra: 1 },
        { base: { skill: "none" } },
        { set: { "bad-key-no-colon": false } },
        { set: { "connector:claude": false } },
        { set: { "skill:aws-auth": "off" } },
        { set: tooManySet },
      ]) {
        expect((await call("PATCH", path, { body: bad })).statusCode).toBe(400);
      }
    }
    expect(ledger.capabilityPatches).toEqual([]);
    expect((await call("GET", "/api/pms/abc/capabilities")).statusCode).toBe(400);
    expect((await call("DELETE", "/api/pms/0/capabilities")).statusCode).toBe(400);
    ledger.failWith = new LedgerRequestError("not_found", "没有编号 99 的项目经理");
    expect((await call("GET", "/api/pms/99/capabilities")).statusCode).toBe(404);
    expect((await call("PATCH", "/api/pms/99/capabilities", { body: { set: { "skill:a": false } } })).statusCode).toBe(404);
    expect((await call("DELETE", "/api/pms/99/capabilities")).statusCode).toBe(404);
  });
});

describe("项目准备命令", () => {
  it("PUT /api/projects/:id/setup-command：设多行命令、传 null 清空；格式不对回 400", async () => {
    const multi = "pnpm install\npnpm build";
    const res = await call("PUT", "/api/projects/8/setup-command", { body: { command: multi } });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { project: { setupCommand: string | null } }).project.setupCommand).toBe(multi);
    expect((await call("PUT", "/api/projects/8/setup-command", { body: { command: null } })).statusCode).toBe(200);
    expect(ledger.setupCommandEdits).toEqual([
      { projectId: 8, command: multi },
      { projectId: 8, command: null },
    ]);
    for (const bad of [{}, { command: 1 }, { command: "x", extra: true }]) {
      expect((await call("PUT", "/api/projects/8/setup-command", { body: bad })).statusCode).toBe(400);
    }
    expect((await call("PUT", "/api/projects/abc/setup-command", { body: { command: null } })).statusCode).toBe(400);
  });

  it("POST /api/vendor-sync/apply 成功后触发 capabilityInventory.invalidate；确认要带身份，旧页面只带名字的确认整个拒绝", async () => {
    let invalidated = 0;
    const applied: VendorSyncApplyRequest[] = [];
    await app.close();
    app = createUiServer({
      ledger: ledger.asLedger(),
      token: TOKEN,
      staticDir,
      uploadsDir,
      sentFilesDir,
      port: PORT,
      db,
      vendorSync: {
        preview: () => ({ scannedAt: 1, mcpServers: [], skills: [], nonSyncable: [], truncated: false }),
        apply: (request) => {
          applied.push(request);
          return {
            backupId: "b1",
            syncedMcpCount: 1,
            unconfirmedMcpKeys: [],
            removedMcpCount: 0,
            linkedSkillCount: 0,
            unlinkedSkillCount: 0,
            preservedPrivateSkillCount: 0,
            updatedFiles: 1,
          };
        },
      },
      capabilityInventory: {
        get: async () => ({ scannedAt: 1, items: [], groups: [], truncated: false }),
        invalidate: () => {
          invalidated++;
        },
      },
    });
    await app.ready();

    const body = { selectedMcpKeys: ["codegraph"], removeMcpKeys: [], selectedSkillKeys: [], removeSkillKeys: [] };
    const send = async (extra: object) => (await call("POST", "/api/vendor-sync/apply", { body: { ...body, ...extra } })).statusCode;
    const confirmedHostBound = [{ key: "codegraph", boundTo: { app: "ChatGPT", vendors: ["codex"] } }];
    expect(await send({ confirmedHostBound })).toBe(200);
    expect(await send({ confirmedHostBoundMcpKeys: [] })).toBe(200);
    expect(applied).toEqual([{ ...body, confirmedHostBound }, body]);
    expect(invalidated).toBe(2);
    expect(await send({ confirmedHostBoundMcpKeys: ["codegraph"] })).toBe(409);
    expect(await send({ confirmedHostBound: [{ key: "codegraph", boundTo: { app: "ChatGPT", vendors: [] } }] })).toBe(400);
    expect(applied).toHaveLength(2);
  });
});

describe("静态文件", () => {
  it("请求 / 返回 index.html", async () => {
    const res = await call("GET", "/", { cookie: null });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toMatch(/text\/html/);
    expect(res.body).toBe(INDEX_HTML);
  });

  it("没登录也能拿到页面（页面要自己加载出来才能在 401 时提示用户）", async () => {
    expect((await call("GET", "/index.html", { cookie: null })).statusCode).toBe(200);
  });

  it("目录外的文件拿不到", async () => {
    const res = await call("GET", "/..%2f..%2fetc/passwd", { cookie: null });
    expect(res.statusCode).not.toBe(200);
  });

  it("不存在的文件：404，JSON", async () => {
    const res = await call("GET", "/nope.js", { cookie: null });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ code: "not_found", error: "要找的东西不在了" });
  });

  it("静态目录不存在：服务照常起，/ 返回 404，API 仍可用", async () => {
    const other = createUiServer({
      db,
      ledger: ledger.asLedger(),
      token: TOKEN,
      staticDir: join(staticDir, "missing"),
      uploadsDir,
      sentFilesDir,
      port: PORT,
    });
    try {
      const headers = { host: HOST, cookie: COOKIE };
      expect((await other.inject({ method: "GET", url: "/", headers })).statusCode).toBe(404);
      expect((await other.inject({ method: "GET", url: "/api/state", headers })).statusCode).toBe(200);
    } finally {
      await other.close();
    }
  });
});

describe("WebSocket /api/ws", () => {
  async function queryFor(seq: number, server = app): Promise<string> {
    const response = await server.inject({ url: API_PATHS.state, headers: { host: HOST, cookie: COOKIE } });
    expect(response.statusCode).toBe(200);
    const { bootId } = response.json<{ bootId: string }>();
    return encodeChangeStreamQuery({ bootId, seq });
  }

  it("recovers the published preview after durable catch-up and forwards its live clear", async () => {
    const since = ledger.currentSeq;
    const change = ledger.emitHealthChange("backfill");
    ledger.streams.push({ sessionId: 10, conversationId: 1, delta: "Already visible" });
    const client = await connect(since);
    ledger.streams.clear(10);
    await client.waitFor(3);
    expect(client.received).toMatchObject([
      change,
      { type: "session.stream", mode: "reset", delta: "Already visible", sessionId: 10, conversationId: 1 },
      { type: "session.stream", mode: "clear", sessionId: 10, conversationId: 1 },
    ]);
    expect(ledger.currentSeq).toBe(change.seq);
    client.ws.terminate();
  });

  it("sends resync before live changes for a previous boot even when the sequence is in the replay window", async () => {
    const seq = ledger.currentSeq;
    ledger.emitHealthChange("retained");
    const client = await connect(encodeChangeStreamQuery({ bootId: randomUUID(), seq }));
    const live = ledger.emitHealthChange("live");
    await client.waitFor(2);
    expect(client.received).toEqual([{ type: "resync" }, live]);
    expect(ledger.changesSinceCalls).toEqual([]);
    client.ws.terminate();
  });

  async function connect(since?: number | string) {
    const query = typeof since === "number" ? await queryFor(since) : since ?? "";
    const url = `${API_PATHS.ws}${query}`;
    const received: WsServerMessage[] = [];
    const waiters: Array<() => void> = [];
    const ws = await app.injectWS(
      url,
      { headers: { host: HOST, origin: ORIGIN, cookie: COOKIE } },
      {
        onInit: (socket) =>
          socket.on("message", (data: unknown) => {
            received.push(JSON.parse(String(data)) as WsServerMessage);
            for (const w of waiters.splice(0)) w();
          }),
      },
    );
    /** 等到至少收到 n 条（再多等一拍，看有没有多出来的）。 */
    const waitFor = async (n: number) => {
      while (received.length < n) await new Promise<void>((resolve) => waiters.push(resolve));
    };
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
    return { ws, received, waitFor, settle };
  }

  it("连上后账本发一条变化，收到 { seq, type, data }", async () => {
    const client = await connect(ledger.currentSeq);
    const change = ledger.emitHealthChange("claude_not_found: x");
    await client.waitFor(1);
    expect(client.received).toEqual([change]);
    expect(client.received[0]).toMatchObject({ seq: ledger.currentSeq, type: "health.updated" });
    client.ws.terminate();
  });

  it("连着就按间隔发应用层心跳（连接静默断了网页靠它发现）；变化照常推", async () => {
    const other = createUiServer({ ledger: ledger.asLedger(), token: TOKEN, staticDir, uploadsDir, sentFilesDir, port: PORT, db, wsHeartbeatMs: 30 });
    await other.ready();
    const frames: string[] = [];
    const ws = await other.injectWS(`${API_PATHS.ws}${await queryFor(ledger.currentSeq, other)}`, { headers: { host: HOST, origin: ORIGIN, cookie: COOKIE } }, {
      onInit: (socket) => {
        socket.on("message", (data: unknown) => frames.push(String(data)));
        // injectWS 造的客户端不自动回 pong（浏览器会）
        socket.on("ping", (data: Buffer) => socket.pong(data));
      },
    });
    await expect.poll(() => frames.filter((f) => f === WS_HEARTBEAT_TEXT).length).toBeGreaterThanOrEqual(2);
    ledger.emitHealthChange("x");
    await expect.poll(() => frames.some((f) => f.includes('"health.updated"'))).toBe(true);
    ws.terminate();
    await other.close();
  });

  it("每条变化只推一次，seq 递增", async () => {
    const client = await connect(ledger.currentSeq);
    ledger.emitHealthChange();
    ledger.emitHealthChange();
    ledger.emitHealthChange();
    await client.waitFor(3);
    await client.settle();
    expect(client.received.map((m) => (m as Change).seq)).toEqual([101, 102, 103]);
    client.ws.terminate();
  });

  it("断线补齐：带 since 重连，中间有 3 条变化，收到这 3 条，不多不少", async () => {
    const since = ledger.currentSeq;
    ledger.emitHealthChange("a");
    ledger.emitHealthChange("b");
    ledger.emitHealthChange("c");
    const client = await connect(since);
    await client.waitFor(3);
    await client.settle();
    expect(client.received.map((m) => (m as Change).seq)).toEqual([since + 1, since + 2, since + 3]);
    client.ws.terminate();
  });

  it("replays the retained range for the snapshot boot without duplicating live changes", async () => {
    const since = ledger.currentSeq;
    ledger.emitHealthChange("a");
    const client = await connect(since);
    ledger.emitHealthChange("b");
    await client.waitFor(2);
    await client.settle();
    expect(client.received.map((m) => (m as Change).seq)).toEqual([since + 1, since + 2]);
    client.ws.terminate();
  });

  it("since 等于当前 seq：没有补齐的，什么也不推", async () => {
    const client = await connect(ledger.currentSeq);
    await client.settle();
    expect(client.received).toEqual([]);
    client.ws.terminate();
  });

  it("requires resync for a same-boot cursor outside the retained range", async () => {
    // 缓冲区只剩最近 1000 条；since 落在被挤出的范围里
    const since = ledger.currentSeq;
    for (let i = 0; i < 1005; i++) ledger.emitHealthChange();
    const client = await connect(since);
    await client.waitFor(1);
    expect(client.received).toEqual([{ type: "resync" }]);
    client.ws.terminate();
  });

  it("requires resync for a same-boot cursor below the sequence start", async () => {
    const client = await connect(5);
    await client.waitFor(1);
    expect(client.received).toEqual([{ type: "resync" }]);
    client.ws.terminate();
  });

  it("requires resync for a same-boot cursor ahead of the stream", async () => {
    const client = await connect(ledger.currentSeq + 50);
    await client.waitFor(1);
    expect(client.received).toEqual([{ type: "resync" }]);
    client.ws.terminate();
  });

  it.each(["?since=100", "?since=", "?since=abc", "?since=100&since=100"])("sends resync for %s without consulting the ledger", async (query) => {
    const client = await connect(query);
    await client.waitFor(1);
    expect(client.received).toEqual([{ type: "resync" }]);
    expect(ledger.changesSinceCalls).toEqual([]);
    client.ws.terminate();
  });

  it("不带 since：不补齐，只推之后的新变化", async () => {
    ledger.emitHealthChange("old");
    const client = await connect();
    expect(ledger.changesSinceCalls).toEqual([]);
    const change = ledger.emitHealthChange("new");
    await client.waitFor(1);
    expect(client.received).toEqual([change]);
    client.ws.terminate();
  });

  it("多个连接各收各的", async () => {
    const a = await connect(ledger.currentSeq);
    const b = await connect(ledger.currentSeq);
    ledger.emitHealthChange();
    await a.waitFor(1);
    await b.waitFor(1);
    expect(a.received).toEqual(b.received);
    a.ws.terminate();
    b.ws.terminate();
  });

  it("连接关掉后取消订阅，不留监听者", async () => {
    const client = await connect(ledger.currentSeq);
    expect(ledger.listenerCount).toBe(1);
    client.ws.terminate();
    for (let i = 0; i < 50 && ledger.listenerCount > 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(ledger.listenerCount).toBe(0);
    expect(() => ledger.emitHealthChange()).not.toThrow();
  });

  it("补齐时账本出错：服务端关掉连接（1011）并取消订阅，不崩", async () => {
    const url = `${API_PATHS.ws}${await queryFor(ledger.currentSeq)}`;
    ledger.failWith = new Error("boom");
    const closed = new Promise<number>((resolve) => {
      void app.injectWS(url, { headers: { host: HOST, origin: ORIGIN, cookie: COOKIE } }, { onInit: (socket) => socket.on("close", resolve) });
    });
    expect(await closed).toBe(1011);
    expect(ledger.listenerCount).toBe(0);
  });

  /** M2 新增的 6 种变化，各造一条。 */
  function m2Changes(): Array<() => Change> {
    const created = ledger.createPm({ ...NEW_PM, folder: "/code/foo" });
    const { pm } = created;
    const project = created.project!;
    const mainFolder = { id: 1, projectId: project.id, path: "/code/foo", isMain: true, addedAt: 1, removedAt: null };
    const session = { sessionId: 700, conversationId: 70, pmId: 7, generation: 1, status: "idle", activity: "idle", currentTool: null, rateLimit: null, lastEventAt: null } as const;
    return [
      () => ledger.emitChange("pm.created", { pm }),
      () => ledger.emitChange("pm.updated", { pm: { ...pm } }),
      () => ledger.emitChange("project.created", { project }),
      () => ledger.emitChange("folders.updated", { projectId: project.id, folders: [mainFolder] }),
      () => ledger.emitChange("conversation.created", { conversation: created.conversation }),
      () => ledger.emitChange("session.created", { session }),
    ];
  }

  it("M2 的 6 种新变化：实时推给网页，原样 { seq, type, data }", async () => {
    const client = await connect(ledger.currentSeq);
    const emitted = m2Changes().map((emit) => emit());
    await client.waitFor(6);
    await client.settle();
    expect(client.received).toEqual(emitted);
    expect(emitted.map((c) => c.type)).toEqual([
      "pm.created",
      "pm.updated",
      "project.created",
      "folders.updated",
      "conversation.created",
      "session.created",
    ]);
    client.ws.terminate();
  });

  it("M2 的新变化断线补齐里也有：带 since 重连，不多不少", async () => {
    const since = ledger.currentSeq;
    const emitted = m2Changes().map((emit) => emit());
    const client = await connect(since);
    await client.waitFor(6);
    await client.settle();
    expect(client.received).toEqual(emitted);
    client.ws.terminate();
  });
});

// ---- 聊天框上传文件 ----

interface UploadOpts {
  cookie?: string | null;
  origin?: string | null;
  contentType?: string;
}

/** 上传一个文件：请求体是文件原样的字节，文件名放在 ?name=。 */
async function upload(name: string | null, data: Buffer, opts: UploadOpts = {}) {
  const headers: Record<string, string> = { host: HOST, "content-type": opts.contentType ?? "application/octet-stream" };
  if (opts.cookie !== null) headers.cookie = opts.cookie ?? COOKIE;
  if (opts.origin !== null) headers.origin = opts.origin ?? ORIGIN;
  return app.inject({
    method: "POST",
    url: name === null ? "/api/uploads" : `/api/uploads?name=${encodeURIComponent(name)}`,
    headers,
    payload: data,
  });
}

const uploaded = async (name: string, text = "内容") => (await upload(name, Buffer.from(text))).json() as Attachment;

describe("POST /api/uploads", () => {
  it("正常上传：200，返回 Attachment；文件落在 uploads/<编号>/<文件名>，内容原样；不需要指定接收方", async () => {
    const res = await upload("笔记.txt", Buffer.from("你好，项目经理"));
    expect(res.statusCode).toBe(200);
    const a = res.json() as Attachment;
    expect(a).toMatchObject({ name: "笔记.txt", size: Buffer.byteLength("你好，项目经理"), mime: "application/octet-stream" });
    expect(a.path).toBe(join(uploadsDir, a.id, "笔记.txt"));
    expect(readFileSync(a.path, "utf8")).toBe("你好，项目经理");
  });

  it("图片：按扩展名认类型，不管浏览器报什么 content-type", async () => {
    const res = await upload("截图.png", Buffer.from("png"), { contentType: "text/html" });
    expect(res.statusCode).toBe(200);
    expect((res.json() as Attachment).mime).toBe("image/png");
  });

  it("上传多个、同名的：各有各的目录，互不覆盖", async () => {
    const a = await uploaded("image.png", "一");
    const b = await uploaded("image.png", "二");
    expect(a.path).not.toBe(b.path);
    expect(readFileSync(a.path, "utf8")).toBe("一");
    expect(readFileSync(b.path, "utf8")).toBe("二");
    expect(readdirSync(uploadsDir)).toHaveLength(2);
  });

  it("文件名带 ../ 或绝对路径：只留最后一段，文件不会出 uploads/", async () => {
    const a = await uploaded("../../../../tmp/evil.sh");
    expect(a.name).toBe("evil.sh");
    expect(a.path.startsWith(`${uploadsDir}/`)).toBe(true);
    expect(existsSync(join(uploadsDir, "..", "evil.sh"))).toBe(false);
  });

  it("没给文件名：用默认名", async () => {
    const res = await upload(null, Buffer.from("x"));
    expect(res.statusCode).toBe(200);
    expect((res.json() as Attachment).name).toBe("文件");
  });

  it("空文件：400，中文原因，磁盘上没有东西", async () => {
    const res = await upload("空.txt", Buffer.alloc(0));
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "文件是空的，没有内容可发", code: "invalid" });
    expect(existsSync(uploadsDir) ? readdirSync(uploadsDir) : []).toEqual([]);
  });

  it("刚好 100 MB 收下；多 1 字节：413，中文原因，磁盘上没有东西", async () => {
    expect((await upload("edge.bin", Buffer.alloc(MAX_UPLOAD_BYTES))).statusCode).toBe(200);
    const before = readdirSync(uploadsDir).length;
    const res = await upload("big.bin", Buffer.alloc(MAX_UPLOAD_BYTES + 1));
    expect(res.statusCode).toBe(413);
    expect(res.json()).toEqual({ code: "too_large", error: "文件太大，单个文件最多 100 MB" });
    expect(readdirSync(uploadsDir)).toHaveLength(before);
  });

  it("Mac 录屏 .mov（38 MB，浏览器报 video/quicktime）：200，原样落盘", async () => {
    const data = Buffer.alloc(38 * 1024 * 1024, 7);
    const res = await upload("录屏 2026-11-19 14.42.03.mov", data, { contentType: "video/quicktime" });
    expect(res.statusCode).toBe(200);
    const a = res.json() as Attachment;
    expect(a.size).toBe(data.length);
    expect(readFileSync(a.path).equals(data)).toBe(true);
  });

  it("Content-Length 一看就超过上限：不读请求体直接 413，磁盘上没有东西", async () => {
    const before = existsSync(uploadsDir) ? readdirSync(uploadsDir).length : 0;
    const res = await app.inject({
      method: "POST",
      url: "/api/uploads?name=huge.mp4",
      headers: { host: HOST, cookie: COOKIE, origin: ORIGIN, "content-type": "video/mp4", "content-length": String(MAX_UPLOAD_BYTES + 1) },
      payload: Buffer.alloc(16),
    });
    expect(res.statusCode).toBe(413);
    expect(res.json()).toEqual({ code: "too_large", error: "文件太大，单个文件最多 100 MB" });
    expect(existsSync(uploadsDir) ? readdirSync(uploadsDir).length : 0).toBe(before);
  });

  it("100 MB 的上限只属于上传接口：普通消息接口超过 1 MB 照样 413", async () => {
    const res = await call("POST", "/api/conversations/1/messages", {
      rawBody: JSON.stringify({ clientId: "c", text: "hi", pad: " ".repeat(2 * 1024 * 1024) }),
    });
    expect(res.statusCode).toBe(413);
    expect(ledger.posted).toEqual([]);
  });

  it("没登录 401；没带同源 Origin 403：都不落盘", async () => {
    expect((await upload("a.txt", Buffer.from("x"), { cookie: null })).statusCode).toBe(401);
    expect((await upload("a.txt", Buffer.from("x"), { origin: null })).statusCode).toBe(403);
    expect((await upload("a.txt", Buffer.from("x"), { origin: "http://evil.example:4000" })).statusCode).toBe(403);
    expect(existsSync(uploadsDir)).toBe(false);
  });
});

describe("GET /api/uploads/:id/:name", () => {
  it("图片：内联显示（缩略图用），带 nosniff 和沙箱，不让浏览器当网页执行", async () => {
    const a = await uploaded("图.png", "png-bytes");
    const res = await call("GET", `/api/uploads/${a.id}/${encodeURIComponent(a.name)}`);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/png");
    expect(res.headers["content-disposition"]).toContain("inline");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["content-security-policy"]).toContain("sandbox");
    expect(res.body).toBe("png-bytes");
  });

  it("不是图片（含 html、svg）：一律当下载，类型是 octet-stream", async () => {
    for (const name of ["页面.html", "画.svg", "笔记.txt"]) {
      const a = await uploaded(name, "<script>alert(1)</script>");
      const res = await call("GET", `/api/uploads/${a.id}/${encodeURIComponent(a.name)}`);
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("application/octet-stream");
      expect(res.headers["content-disposition"]).toContain("attachment");
    }
  });

  it("文件名很长（101～120 字节，含中文长名）：照样取得到，地址里的名字只是给浏览器看的", async () => {
    for (const name of ["a".repeat(101) + ".png", "b".repeat(116) + ".png", "很长的中文名字".repeat(5) + ".png", "文".repeat(38) + ".png"]) {
      const a = await uploaded(name, "png");
      expect(a.name).toBe(name);
      const res = await call("GET", `/api/uploads/${a.id}/${encodeURIComponent(a.name)}`);
      expect(res.statusCode, `${name.length} 个字符`).toBe(200);
      expect(res.body).toBe("png");
    }
  });

  it("地址里的名字写什么都行（取文件只看编号）", async () => {
    const a = await uploaded("a.png", "png");
    expect((await call("GET", `/api/uploads/${a.id}/${"x".repeat(500)}`)).statusCode).toBe(200);
    expect((await call("GET", `/api/uploads/${a.id}/`)).statusCode).toBe(200);
  });

  it("没有这个编号、编号想走出 uploads/、没登录：404 / 404 / 401", async () => {
    const a = await uploaded("a.png");
    expect((await call("GET", `/api/uploads/0123456789abcdef/x.png`)).statusCode).toBe(404);
    expect((await call("GET", `/api/uploads/..%2F..%2Fetc/passwd`)).statusCode).toBe(404);
    expect((await call("GET", `/api/uploads/${a.id}/a.png`, { cookie: null })).statusCode).toBe(401);
  });
});

/** 在 sent-files/<编号>/ 放一个副本（守护进程发出时存的，见 daemon/sent-files.ts）。 */
function sentCopy(id: string, name: string, content: string | Buffer): void {
  mkdirSync(join(sentFilesDir, id), { recursive: true });
  writeFileSync(join(sentFilesDir, id, name), content);
}

describe("GET /api/sent-files/:id/:name（agent 发出的文件的副本）", () => {
  const ID = "0123456789abcdef";

  it("png：内联，带 nosniff、CSP 沙箱、Content-Length", async () => {
    sentCopy(ID, "图.png", "png-bytes");
    const res = await call("GET", `/api/sent-files/${ID}/${encodeURIComponent("图.png")}`);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/png");
    expect(res.headers["content-disposition"]).toContain("inline");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
    expect(res.headers["content-length"]).toBe("9");
    expect(res.body).toBe("png-bytes");
  });

  it("svg：当图片（image/svg+xml、内联），但有 CSP sandbox + nosniff，直接打开地址里面的脚本也不执行", async () => {
    sentCopy(ID, "画.svg", '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const res = await call("GET", `/api/sent-files/${ID}/x.svg`);
    expect(res.headers["content-type"]).toBe("image/svg+xml");
    expect(res.headers["content-disposition"]).toContain("inline");
    expect(res.headers["content-security-policy"]).toMatch(/^sandbox;/);
    expect(res.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    // 直接打开时 svg 自带的样式（<style>、style=""）要能生效，否则点开大图是黑的；脚本仍被 sandbox 和 default-src 'none' 拦着
    expect(res.headers["content-security-policy"]).toBe("sandbox; default-src 'none'; style-src 'unsafe-inline'");
  });

  it("别的类型（含 png、html）不放开 style-src", async () => {
    for (const name of ["a.png", "a.html"]) {
      rmSync(sentFilesDir, { recursive: true, force: true });
      sentCopy(ID, name, "x");
      expect((await call("GET", `/api/sent-files/${ID}/${name}`)).headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
    }
  });

  it("pdf、md、csv、html：当下载（attachment），html 这一步不预览", async () => {
    for (const [name, mime] of [
      ["报告.pdf", "application/pdf"],
      ["说明.md", "text/markdown"],
      ["数据.csv", "text/csv"],
      ["页面.html", "text/html"],
    ] as const) {
      rmSync(sentFilesDir, { recursive: true, force: true });
      sentCopy(ID, name, "x");
      const res = await call("GET", `/api/sent-files/${ID}/${encodeURIComponent(name)}`);
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe(mime);
      expect(res.headers["content-disposition"]).toBe(`attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
      expect(res.headers["content-security-policy"]).toContain("sandbox");
    }
  });

  it("Range：206 + Content-Range；bytes=-n 取最后 n 个；超出文件 416", async () => {
    sentCopy(ID, "a.pdf", "0123456789");
    const part = await call("GET", `/api/sent-files/${ID}/a.pdf`, { headers: { range: "bytes=2-5" } });
    expect(part.statusCode).toBe(206);
    expect(part.headers["content-range"]).toBe("bytes 2-5/10");
    expect(part.headers["accept-ranges"]).toBe("bytes");
    expect(part.body).toBe("2345");
    const open = await call("GET", `/api/sent-files/${ID}/a.pdf`, { headers: { range: "bytes=7-" } });
    expect(open.body).toBe("789");
    const suffix = await call("GET", `/api/sent-files/${ID}/a.pdf`, { headers: { range: "bytes=-3" } });
    expect(suffix.body).toBe("789");
    const past = await call("GET", `/api/sent-files/${ID}/a.pdf`, { headers: { range: "bytes=10-" } });
    expect(past.statusCode).toBe(416);
    expect(past.headers["content-range"]).toBe("bytes */10");
    // 末位比首位小：按 RFC 9110 这个 Range 无效、整个忽略，返回 200 全量（不是 416）
    const reversed = await call("GET", `/api/sent-files/${ID}/a.pdf`, { headers: { range: "bytes=5-2" } });
    expect(reversed.statusCode).toBe(200);
    expect(reversed.body).toBe("0123456789");
    const whole = await call("GET", `/api/sent-files/${ID}/a.pdf`, { headers: { range: "items=1-2" } });
    expect(whole.statusCode).toBe(200);
    expect(whole.body).toBe("0123456789");
  });

  it("上传的文件也支持 Range（同一套发文件的代码）", async () => {
    const a = await uploaded("a.png", "abcdef");
    const res = await call("GET", `/api/uploads/${a.id}/a.png`, { headers: { range: "bytes=1-2" } });
    expect(res.statusCode).toBe(206);
    expect(res.body).toBe("bc");
  });

  it("没有这个编号、编号想走出 sent-files/、副本是符号链接、没登录：404 / 404 / 404 / 401", async () => {
    sentCopy(ID, "a.png", "png");
    expect((await call("GET", `/api/sent-files/fedcba9876543210/a.png`)).statusCode).toBe(404);
    expect((await call("GET", `/api/sent-files/..%2F..%2Fetc/passwd`)).statusCode).toBe(404);
    mkdirSync(join(sentFilesDir, "1111111111111111"));
    symlinkSync("/etc/hosts", join(sentFilesDir, "1111111111111111", "hosts"));
    expect((await call("GET", `/api/sent-files/1111111111111111/hosts`)).statusCode).toBe(404);
    expect((await call("GET", `/api/sent-files/${ID}/a.png`, { cookie: null })).statusCode).toBe(401);
  });
});

describe("POST 消息带附件", () => {
  const post = (body: unknown) => call("POST", "/api/conversations/1/messages", { body });

  it("attachmentIds：账本拿到服务端从磁盘算出来的附件，不是客户端报的", async () => {
    const a = await uploaded("图.png", "abc");
    const res = await post({ clientId: "c1", text: "看这张", attachmentIds: [a.id] });
    expect(res.statusCode).toBe(200);
    expect(ledger.posted).toEqual([{ conversationId: 1, clientId: "c1", text: "看这张", attachments: [a] }]);
  });

  it("多个文件，同一个编号写两遍只算一个", async () => {
    const a = await uploaded("a.txt");
    const b = await uploaded("b.txt");
    await post({ clientId: "c2", text: "两个", attachmentIds: [a.id, b.id, a.id] });
    expect(ledger.posted[0]!.attachments).toEqual([a, b]);
  });

  it("只有文件没有文字：可以发（text 空串）", async () => {
    const a = await uploaded("a.txt");
    const res = await post({ clientId: "c3", text: "", attachmentIds: [a.id] });
    expect(res.statusCode).toBe(200);
    expect(ledger.posted[0]).toMatchObject({ text: "", attachments: [a] });
  });

  it("文字和文件都没有：照旧 400", async () => {
    expect((await post({ clientId: "c4", text: "  " })).statusCode).toBe(400);
    expect((await post({ clientId: "c4", text: "", attachmentIds: [] })).statusCode).toBe(400);
    expect(ledger.posted).toEqual([]);
  });

  it("workerPick：校验过的原样交给账本（和附件互不影响）；不带就没有这个字段", async () => {
    const workerPick = { vendor: "codex", model: "gpt-5.5", effort: "high" };
    const res = await post({ clientId: "w1", text: "拆三个", workerPick });
    expect(res.statusCode).toBe(200);
    expect(ledger.posted[0]).toEqual({ conversationId: 1, clientId: "w1", text: "拆三个", workerPick });
    const a = await uploaded("a.txt");
    await post({ clientId: "w2", text: "带文件", workerPick: { vendor: "claude", model: null, effort: null }, attachmentIds: [a.id] });
    expect(ledger.posted[1]).toMatchObject({ workerPick: { vendor: "claude", model: null, effort: null }, attachments: [a] });
    await post({ clientId: "w3", text: "没带" });
    expect(ledger.posted[2]).not.toHaveProperty("workerPick");
  });

  it("workerPick 形状不对（厂商不认识、模型名不合规、档位不是短字符串、缺字段、多字段、不是对象）：400，不调账本", async () => {
    for (const workerPick of [
      { vendor: "nope", model: null, effort: null },
      { vendor: "codex", model: "bad model", effort: null },
      { vendor: "codex", model: null, effort: "" },
      { vendor: "codex", model: null, effort: "x".repeat(200) },
      { vendor: "codex", model: null },
      { vendor: "codex", model: null, effort: null, extra: true },
      "codex",
      null,
    ]) {
      const res = await post({ clientId: "bad", text: "hi", workerPick });
      expect(res.statusCode, JSON.stringify(workerPick)).toBe(400);
    }
    expect(ledger.posted).toEqual([]);
  });

  it("不是项目经理的对话带 workerPick（账本说 invalid）：400 invalid；这台设备能不能用那家厂商不在这里查", async () => {
    ledger.failWith = new LedgerRequestError("invalid", "workerPick 只能用在项目经理的对话里");
    const res = await post({ clientId: "w4", text: "hi", workerPick: { vendor: "codex", model: null, effort: null } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: "invalid" });
  });

  it("没有 attachmentIds 的老请求照旧：账本拿到的输入里没有 attachments 字段", async () => {
    await post({ clientId: "c5", text: "hi" });
    expect(ledger.posted[0]).toEqual({ conversationId: 1, clientId: "c5", text: "hi" });
  });

  it("编号不存在（没传过、被清理了）：400，中文原因，不调账本", async () => {
    const res = await post({ clientId: "c6", text: "hi", attachmentIds: ["0123456789abcdef"] });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "有文件找不到了（可能已被清理），请重新添加", code: "invalid" });
    expect(ledger.posted).toEqual([]);
  });

  it("编号想走出 uploads/、不是字符串、不是数组、太多：400", async () => {
    const a = await uploaded("a.txt");
    for (const attachmentIds of [["../x"], [1], "abc", [a.id, 7], Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE + 1 }, () => a.id).map((id, i) => (i === 0 ? id : `${id}${i}`))]) {
      const res = await post({ clientId: "c7", text: "hi", attachmentIds });
      expect(res.statusCode, JSON.stringify(attachmentIds)).toBe(400);
    }
    expect(ledger.posted).toEqual([]);
  });
});

describe("同时上传的个数", () => {
  /** 真起服务，用原始连接发一个“只发了一半”的上传：占着一个名额，直到 finish()。 */
  async function startHalfUploads(port: number, n: number) {
    const { request } = await import("node:http");
    const open: Array<{ finish: () => Promise<number> }> = [];
    for (let i = 0; i < n; i++) {
      const req = request({
        host: "127.0.0.1",
        port,
        method: "POST",
        path: `/api/uploads?name=half${i}.txt`,
        headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, cookie: login.cookie(port), "content-type": "application/octet-stream", "content-length": "10" },
      });
      const done = new Promise<number>((resolve, reject) => {
        req.on("response", (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
      });
      req.write("hello");
      open.push({ finish: () => (req.end("world"), done) });
    }
    await new Promise((r) => setTimeout(r, 100));
    return open;
  }

  it(`同时收 ${MAX_CONCURRENT_UPLOADS} 个；再来第 ${MAX_CONCURRENT_UPLOADS + 1} 个回 429 和中文原因；有一个收完就又能收`, async () => {
    const running = await startUiServer({ ledger: ledger.asLedger(), token: TOKEN, staticDir, uploadsDir, sentFilesDir, port: 0, db });
    try {
      const open = await startHalfUploads(running.port, MAX_CONCURRENT_UPLOADS);
      const url = `http://127.0.0.1:${running.port}/api/uploads?name=extra.txt`;
      const headers = { origin: `http://127.0.0.1:${running.port}`, cookie: login.cookie(running.port), "content-type": "application/octet-stream" };
      const refused = await fetch(url, { method: "POST", headers, body: "x" });
      expect(refused.status).toBe(429);
      expect(await refused.json()).toEqual({ code: "busy", error: "同时上传的文件太多了，稍等一下再试" });
      expect(await open[0]!.finish()).toBe(200);
      expect((await fetch(url, { method: "POST", headers, body: "x" })).status).toBe(200);
      for (const u of open.slice(1)) expect(await u.finish()).toBe(200);
    } finally {
      await running.close();
    }
  });

  it("连接中途断掉也释放名额", async () => {
    const running = await startUiServer({ ledger: ledger.asLedger(), token: TOKEN, staticDir, uploadsDir, sentFilesDir, port: 0, db });
    try {
      const { request } = await import("node:http");
      for (let i = 0; i < MAX_CONCURRENT_UPLOADS * 2; i++) {
        const req = request({
          host: "127.0.0.1",
          port: running.port,
          method: "POST",
          path: "/api/uploads?name=abort.txt",
          headers: { host: `127.0.0.1:${running.port}`, origin: `http://127.0.0.1:${running.port}`, cookie: login.cookie(running.port), "content-type": "application/octet-stream", "content-length": "10" },
        });
        req.on("error", () => {});
        req.write("abc");
        await new Promise((r) => setTimeout(r, 30));
        req.destroy();
        await new Promise((r) => setTimeout(r, 30));
      }
      const res = await fetch(`http://127.0.0.1:${running.port}/api/uploads?name=ok.txt`, {
        method: "POST",
        headers: { origin: `http://127.0.0.1:${running.port}`, cookie: login.cookie(running.port), "content-type": "application/octet-stream" },
        body: "x",
      });
      expect(res.status).toBe(200);
    } finally {
      await running.close();
    }
  });
});

describe("GET /api/quota（额度）", () => {
  it("returns an empty answer without a source and the collector snapshot with one, refreshing only on ?refresh=1", async () => {
    expect((await call("GET", "/api/quota")).json()).toEqual({ groups: [] });
    const value: QuotaResponse = {
      groups: [{ vendor: "agy", id: "gemini", windows: { five_hour: { utilization: 0.25, resetsAt: 1, status: "allowed" } } }],
      vendors: [{ vendor: "agy", fetchedAt: 1, refreshing: false, lastAttempt: { at: 1, outcome: "ok" } }],
    };
    const requestRefresh = vi.fn(async () => {});
    const other = createUiServer({ ledger: ledger.asLedger(), token: TOKEN, staticDir, uploadsDir, sentFilesDir, port: PORT, db, quota: { snapshot: () => value, requestRefresh } });
    try {
      const res = await other.inject({ method: "GET", url: "/api/quota", headers: { host: HOST, cookie: COOKIE } });
      expect(res.json()).toEqual(value);
      expect(requestRefresh).not.toHaveBeenCalled();
      await other.inject({ method: "GET", url: "/api/quota?refresh=1", headers: { host: HOST, cookie: COOKIE } });
      expect(requestRefresh).toHaveBeenCalledTimes(1);
      const state = await other.inject({ method: "GET", url: "/api/state", headers: { host: HOST, cookie: COOKIE } });
      expect(state.json().server.currentQuota).toBe(true);
    } finally {
      await other.close();
    }
  });
});

describe("GET /api/models（模型名单）", () => {
  const vendorCatalog = {
    ...bundledModelCatalog("claude"),
    source: "vendor" as const,
    models: [{ id: "opus", label: "Opus 5.5", description: null, efforts: ["low", "high"] }],
    defaultEfforts: null,
  };

  it("没接名单来源：回打包的名单", async () => {
    const res = await call("GET", "/api/models");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ catalogs: AGENT_VENDORS.map(bundledModelCatalog) });
  });

  it("接了：原样回；?refresh=1 让它重新问；?refresh=unusable 只重问不能用的那几家", async () => {
    const calls: Array<{ refresh?: boolean | "unusable"; waitMs?: number }> = [];
    const other = createUiServer({
      db,
      ledger: ledger.asLedger(),
      token: TOKEN,
      staticDir,
      uploadsDir,
      sentFilesDir,
      port: PORT,
      models: {
        list: async (opts = {}) => {
          calls.push(opts);
          return [vendorCatalog];
        },
      },
    });
    try {
      const headers = { host: HOST, cookie: COOKIE };
      const res = await other.inject({ method: "GET", url: "/api/models", headers });
      expect(res.json()).toEqual({ catalogs: [vendorCatalog] });
      await other.inject({ method: "GET", url: "/api/models?refresh=1", headers });
      await other.inject({ method: "GET", url: "/api/models?refresh=unusable", headers });
      expect(calls).toEqual([
        { refresh: false, waitMs: MODEL_CATALOG_HTTP_WAIT_MS },
        { refresh: true, waitMs: MODEL_CATALOG_HTTP_WAIT_MS },
        { refresh: "unusable", waitMs: MODEL_CATALOG_HTTP_WAIT_MS },
      ]);
    } finally {
      await other.close();
    }
  });

  it("要登录", async () => {
    expect((await call("GET", "/api/models", { cookie: null })).statusCode).toBe(401);
  });
});

describe("GET /api/conversations/:id/commands、files（输入框的“/”“@”列表）", () => {
  const withComposer = async (fn: (get: (url: string) => ReturnType<typeof call>) => Promise<void>) => {
    const calls: unknown[][] = [];
    const other = createUiServer({
      db,
      ledger: ledger.asLedger(),
      token: TOKEN,
      staticDir,
      uploadsDir,
      sentFilesDir,
      port: PORT,
      composer: {
        commands: async (id) => {
          calls.push(["commands", id]);
          if (id === 404) throw new ConversationNotFoundError(id);
          return { commands: [{ name: "compact", description: "Free up context" }] };
        },
        files: async (id, q) => {
          calls.push(["files", id, q]);
          return { entries: [{ path: "a b.md", root: "/repo", insert: '@"a b.md"' }], truncated: false };
        },
      },
    });
    try {
      await fn((url) => other.inject({ method: "GET", url, headers: { host: HOST, cookie: COOKIE } }));
    } finally {
      await other.close();
    }
    return calls;
  };

  it("交给 composer，原样回；q 解码后传过去，没给是空串", async () => {
    const calls = await withComposer(async (get) => {
      expect((await get("/api/conversations/3/commands")).json()).toEqual({ commands: [{ name: "compact", description: "Free up context" }] });
      const files = await get("/api/conversations/3/files?q=a%20b");
      expect(files.statusCode).toBe(200);
      expect(files.json()).toEqual({ entries: [{ path: "a b.md", root: "/repo", insert: '@"a b.md"' }], truncated: false });
      await get("/api/conversations/3/files");
    });
    expect(calls).toEqual([["commands", 3], ["files", 3, "a b"], ["files", 3, ""]]);
  });

  it("对话不存在 404；编号不对 400", async () => {
    await withComposer(async (get) => {
      expect((await get("/api/conversations/404/commands")).statusCode).toBe(404);
      expect((await get("/api/conversations/abc/files?q=x")).statusCode).toBe(400);
    });
  });

  it("没接 composer：空列表；要登录", async () => {
    expect((await call("GET", "/api/conversations/1/commands")).json()).toEqual({ commands: [] });
    expect((await call("GET", "/api/conversations/1/files?q=x")).json()).toEqual({ entries: [], truncated: false });
    expect((await call("GET", "/api/conversations/1/commands", { cookie: null })).statusCode).toBe(401);
    expect((await call("GET", "/api/conversations/1/files", { cookie: null })).statusCode).toBe(401);
  });

  it("发消息被账本拦下（手打 /clear）：400，error 是原因", async () => {
    ledger.failWith = new LedgerRequestError("invalid", "/clear：会话由 agent-hub 管");
    const res = await call("POST", "/api/conversations/1/messages", { body: { clientId: "c", text: "/clear" } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "/clear：会话由 agent-hub 管", code: "invalid" });
  });
});

describe("POST /api/pick-folder（选主文件夹）", () => {
  let picked: Array<string | undefined>;
  let pickResult: () => Promise<string | null>;
  let picker: FolderPicker;
  let other: FastifyInstance;

  beforeEach(async () => {
    picked = [];
    pickResult = async () => "/Users/me/code/foo";
    picker = {
      pick: (startDir) => {
        picked.push(startDir);
        return pickResult();
      },
    };
    other = createUiServer({ ledger: ledger.asLedger(), token: TOKEN, staticDir, uploadsDir, sentFilesDir, port: PORT, db, folderPicker: picker });
    await other.ready();
  });

  afterEach(async () => {
    await other.close();
  });

  async function pick(opts: ReqOpts = {}) {
    const headers: Record<string, string> = { host: opts.host ?? HOST, "content-type": "application/json" };
    const cookie = opts.cookie === undefined ? COOKIE : opts.cookie;
    if (cookie !== null) headers.cookie = cookie;
    const origin = opts.origin === undefined ? ORIGIN : opts.origin;
    if (origin !== null) headers.origin = origin;
    return other.inject({ method: "POST", url: "/api/pick-folder", headers, payload: opts.rawBody ?? JSON.stringify(opts.body ?? {}) });
  }

  it("正常：回选中的路径，请求里的 startDir 交给选择器", async () => {
    const res = await pick({ body: { startDir: "/Users/me/code" } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ path: "/Users/me/code/foo" });
    expect(picked).toEqual(["/Users/me/code"]);
  });

  it("没带 startDir、请求体空：也行", async () => {
    expect((await pick()).json()).toEqual({ path: "/Users/me/code/foo" });
    const res = await other.inject({ method: "POST", url: "/api/pick-folder", headers: { host: HOST, cookie: COOKIE, origin: ORIGIN } });
    expect(res.statusCode).toBe(200);
    expect(picked).toEqual([undefined, undefined]);
  });

  it("取消（或超时）：200，path 是 null", async () => {
    pickResult = async () => null;
    const res = await pick();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ path: null });
  });

  it("已经有一个窗口开着：409 加原因；起不来 osascript：501 / 500 加原因", async () => {
    pickResult = async () => {
      throw new PickFolderError(409, "已经有一个窗口");
    };
    let res = await pick();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ code: "conflict", error: "已经有一个窗口" });
    pickResult = async () => {
      throw new PickFolderError(501, "没有 osascript");
    };
    res = await pick();
    expect(res.statusCode).toBe(501);
    expect(res.json()).toEqual({ code: "unavailable", error: "没有 osascript" });
    pickResult = async () => {
      throw new PickFolderError(500, "弹不出窗口：boom");
    };
    expect((await pick()).json()).toEqual({ code: "internal", error: "弹不出窗口：boom" });
  });

  it("请求体不合法：400；多余字段 400", async () => {
    expect((await pick({ body: { startDir: 5 } })).statusCode).toBe(400);
    expect((await pick({ body: { startDir: "/" + "a".repeat(MAX_PATH_BYTES) } })).statusCode).toBe(400);
    expect((await pick({ body: { other: 1 } })).statusCode).toBe(400);
    expect(picked).toEqual([]);
  });

  it("没登录 401、Origin 不对或没带 403、Host 不对 403，都不会弹窗", async () => {
    expect((await pick({ cookie: null })).statusCode).toBe(401);
    expect((await pick({ origin: null })).statusCode).toBe(403);
    expect((await pick({ origin: "http://127.0.0.1:4001" })).statusCode).toBe(403);
    expect((await pick({ host: "evil.example:4000" })).statusCode).toBe(403);
    expect(picked).toEqual([]);
  });
});

describe("触发器 POST /api/pms/:id/triggers、PUT、DELETE /api/triggers/:id", () => {
  it("POST：时间规则写成 hub clock 交给账本，201 回触发器", async () => {
    const res = await call("POST", "/api/pms/3/triggers", { origin: ORIGIN, body: { name: "晨报", body: "整理", daily: "09:00" } });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ id: 5, pmId: 3, name: "晨报" });
    expect(ledger.triggerCalls).toEqual([{ call: "add", args: [3, { name: "晨报", on: "hub clock --daily 09:00", body: "整理" }] }]);
  });

  it("POST：多余的字段、自带命令、没选或两种时间都选，一律 400", async () => {
    const post = (body: object) => call("POST", "/api/pms/3/triggers", { origin: ORIGIN, body: { name: "a", body: "b", ...body } });
    for (const extra of [{ daily: "09:00", x: 1 }, { daily: "09:00", on: "echo hi" }, { on: "echo hi" }, {}, { daily: "09:00", everyMinutes: 60 }]) {
      expect((await post(extra)).statusCode).toBe(400);
    }
    expect(ledger.triggerCalls).toEqual([]);
  });

  it("POST：账本拒绝时把中文原因原样回去", async () => {
    ledger.failWith = new LedgerRequestError("invalid", "间隔最短 15 分钟");
    const res = await call("POST", "/api/pms/3/triggers", { origin: ORIGIN, body: { name: "a", body: "b", everyMinutes: 5 } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "间隔最短 15 分钟", code: "invalid" });
  });

  it("PUT：enabled 交给账本；不是布尔 400", async () => {
    const res = await call("PUT", "/api/triggers/4", { origin: ORIGIN, body: { enabled: false } });
    expect(res.json()).toMatchObject({ id: 4, enabled: false });
    expect((await call("PUT", "/api/triggers/4", { origin: ORIGIN, body: { enabled: "no" } })).statusCode).toBe(400);
    expect(ledger.triggerCalls).toEqual([{ call: "enable", args: [4, false] }]);
  });

  it("DELETE：204", async () => {
    const res = await call("DELETE", "/api/triggers/4", { origin: ORIGIN });
    expect(res.statusCode).toBe(204);
    expect(ledger.triggerCalls).toEqual([{ call: "remove", args: [4] }]);
  });
});

describe("HTTP gzip 压缩", () => {
  it("GET /api/state：Accept-Encoding 支持 gzip 时返回 gzip 压缩体、Content-Length 和 Vary: Accept-Encoding；不支持或 q=0 时返回明文", async () => {
    const messages = Array.from({ length: 20 }, (_, i) => makeMessage(100 + i, 1, `大段历史消息内容-${i}-${"重复文本".repeat(100)}`));
    ledger.snapshotValue = {
      ...ledger.snapshotValue,
      conversations: [{ conversation: { id: 1, kind: "pm", pmId: 1, projectId: null, title: "小林", createdAt: 1 }, messages, hasMore: false }],
    };
    const plain = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: { host: HOST, cookie: COOKIE, "accept-encoding": "identity" },
    });
    expect(plain.statusCode).toBe(200);
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(plain.headers.vary).toContain("Accept-Encoding");

    const qZero = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: { host: HOST, cookie: COOKIE, "accept-encoding": "gzip;q=0, identity;q=1" },
    });
    expect(qZero.statusCode).toBe(200);
    expect(qZero.headers["content-encoding"]).toBeUndefined();

    const compressed = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: { host: HOST, cookie: COOKIE, "accept-encoding": " deflate;q=0.8, gzip;q=0.9, br " },
    });
    expect(compressed.statusCode).toBe(200);
    expect(compressed.headers["content-encoding"]).toBe("gzip");
    expect(compressed.headers.vary).toContain("Accept-Encoding");
    expect(compressed.rawPayload.length).toBeLessThan(plain.rawPayload.length / 4);
    const decoded = JSON.parse(gunzipSync(compressed.rawPayload).toString("utf8"));
    expect(decoded).toEqual(plain.json());
  });

  it("存储文件下载（含 Range 和内联预览 html/svg）：即使客户端带 Accept-Encoding: gzip 也不压缩，保留 Accept-Ranges 与原始字节长度", async () => {
    const body = "<h1>标题</h1>".repeat(50);
    const up = await app.inject({
      method: "POST",
      url: "/api/uploads?name=page.html",
      headers: { host: HOST, cookie: COOKIE, origin: ORIGIN, "content-type": "text/html" },
      payload: Buffer.from(body, "utf8"),
    });
    expect(up.statusCode).toBe(200);
    const { id } = up.json() as { id: string };

    const full = await app.inject({
      method: "GET",
      url: `/api/uploads/${id}/page.html?inline=1`,
      headers: { host: HOST, cookie: COOKIE, "accept-encoding": "gzip" },
    });
    expect(full.statusCode).toBe(200);
    expect(full.headers["content-encoding"]).toBeUndefined();
    expect(full.headers["accept-ranges"]).toBe("bytes");
    expect(Number(full.headers["content-length"])).toBe(Buffer.byteLength(body, "utf8"));
    expect(full.body).toBe(body);

    const ranged = await app.inject({
      method: "GET",
      url: `/api/uploads/${id}/page.html`,
      headers: { host: HOST, cookie: COOKIE, "accept-encoding": "gzip", range: "bytes=0-3" },
    });
    expect(ranged.statusCode).toBe(206);
    expect(ranged.headers["content-encoding"]).toBeUndefined();
    expect(ranged.rawPayload).toEqual(Buffer.from(body, "utf8").subarray(0, 4));
  });
});

describe("Router 与 TaskGraph 轨道 A 接口", () => {
  it("GET /api/router/digest 与 GET /api/router/items（兼容 cursor 与 before）转发给账本", async () => {
    const dig = await call("GET", "/api/router/digest");
    expect(dig.statusCode).toBe(200);
    expect(dig.json()).toEqual({ generatedAt: 1, pms: [] });

    const page1 = await call("GET", "/api/router/items?cursor=100:5&limit=20");
    expect(page1.statusCode).toBe(200);
    expect(page1.json()).toEqual({ items: [], nextCursor: null, hasMore: false });

    const page2 = await call("GET", "/api/router/items?before=5&limit=10");
    expect(page2.statusCode).toBe(200);

    expect(ledger.routerCalls).toEqual([
      { call: "digest", args: [] },
      { call: "listItems", args: ["100:5", 20] },
      { call: "listItems", args: ["5", 10] },
    ]);
  });

  it("GET /api/router/items?kind=report 把 kind 转给账本；不认识的 kind 拒掉", async () => {
    const res = await call("GET", "/api/router/items?kind=report&cursor=100:5&limit=30");
    expect(res.statusCode).toBe(200);
    expect(ledger.routerCalls).toEqual([{ call: "listItems", args: ["100:5", 30, "report"] }]);
    const bad = await call("GET", "/api/router/items?kind=decision");
    expect(bad.statusCode).toBe(400);
    expect(ledger.routerCalls).toHaveLength(1);
  });

  it("GET /api/router/commands 一页 30 条满长回复：未压缩不超过 ROUTER_STREAM_PAGE_MAX_BYTES，提前截页且游标接得上，走 gzip", async () => {
    const ledgerRoot = mkdtempSync(join(tmpdir(), "hub-router-page-"));
    const realDb = openTestDb();
    const real = createLedger(realDb, { pmHomeRoot: join(ledgerRoot, "pm-home"), dataHome: ledgerRoot });
    for (let i = 0; i < 30; i++) {
      const { command } = real.createRouterCommand({
        clientId: `long-${i}`,
        inputText: "问".repeat(ROUTER_COMMAND_MAX_CHARS),
        vendor: "claude",
        status: "planning",
      });
      real.updateRouterCommand(command.id, {
        status: "answered",
        plan: { intent: "answer", reply: `${i}`.padEnd(ROUTER_REPLY_MAX_CHARS, "答"), actions: [], track: "B" },
      });
    }
    const realApp = createUiServer({ ledger: real, token: TOKEN, staticDir, uploadsDir, sentFilesDir, port: PORT, db });
    await realApp.ready();
    try {
      const headers = { host: HOST, cookie: COOKIE };
      const plain = await realApp.inject({ method: "GET", url: "/api/router/commands?limit=30", headers });
      expect(plain.statusCode).toBe(200);
      const page = plain.json() as { commands: Array<{ id: number; createdAt: number }>; nextCursor: string | null; hasMore: boolean };
      expect(plain.rawPayload.length).toBeLessThanOrEqual(ROUTER_STREAM_PAGE_MAX_BYTES);
      expect(page.commands.length).toBeGreaterThanOrEqual(1);
      expect(page.commands.length).toBeLessThan(30);
      expect(page.hasMore).toBe(true);
      const last = page.commands.at(-1)!;
      expect(page.nextCursor).toBe(`${last.createdAt}:${last.id}`);

      const gz = await realApp.inject({
        method: "GET",
        url: "/api/router/commands?limit=30",
        headers: { ...headers, "accept-encoding": "gzip" },
      });
      expect(gz.headers["content-encoding"]).toBe("gzip");
      expect(JSON.parse(gunzipSync(gz.rawPayload).toString("utf8"))).toEqual(page);
      console.log(
        `[router-page-bench] commands=${page.commands.length}/30 raw=${plain.rawPayload.length}B gzip=${gz.rawPayload.length}B`,
      );

      // 接着翻：不丢不重
      const ids = page.commands.map((c) => c.id);
      let cursor = page.nextCursor;
      while (cursor !== null) {
        const next = await realApp.inject({ method: "GET", url: `/api/router/commands?limit=30&cursor=${cursor}`, headers });
        expect(next.rawPayload.length).toBeLessThanOrEqual(ROUTER_STREAM_PAGE_MAX_BYTES);
        const body = next.json() as typeof page;
        ids.push(...body.commands.map((c) => c.id));
        cursor = body.nextCursor;
      }
      expect(ids).toEqual(Array.from({ length: 30 }, (_, i) => 30 - i));
    } finally {
      await realApp.close();
      real.close();
      realDb.close();
      rmSync(ledgerRoot, { recursive: true, force: true });
    }
  });

  it("POST /api/router/items/:id/resolve、archive-all、PUT /api/router/settings 校验并转发", async () => {
    const res1 = await call("POST", "/api/router/items/12/resolve", {
      origin: ORIGIN,
      body: { clientId: "cid-1", optionIndex: 0, note: "照做" },
    });
    expect(res1.statusCode).toBe(200);
    expect(res1.json()).toMatchObject({ item: { id: 12, status: "resolved" }, messageId: 99 });

    const res2 = await call("POST", "/api/router/items/13/resolve", {
      origin: ORIGIN,
      body: { action: "archive" },
    });
    expect(res2.statusCode).toBe(200);
    expect(res2.json()).toMatchObject({ item: { id: 13, status: "archived" } });

    const badResolve = await call("POST", "/api/router/items/12/resolve", {
      origin: ORIGIN,
      body: { clientId: "", optionIndex: 0 },
    });
    expect(badResolve.statusCode).toBe(400);

    const archAll = await call("POST", "/api/router/reports/archive-all", { origin: ORIGIN, body: {} });
    expect(archAll.statusCode).toBe(200);
    expect(archAll.json()).toEqual({ archivedIds: [1], updatedAt: 2 });

    const settingsRes = await call("PUT", "/api/router/settings", {
      origin: ORIGIN,
      body: { vendor: "claude", model: "claude-sonnet-4-6", effort: "low" },
    });
    expect(settingsRes.statusCode).toBe(200);
    expect(settingsRes.json()).toMatchObject({
      settings: { vendor: "claude", model: "claude-sonnet-4-6", effort: "low" },
    });
  });

  it("TaskGraph decide、skip、cancel 与结束 Worker 校验并转发", async () => {
    const dec = await call("POST", "/api/task-graphs/7/nodes/gate.1/decide", {
      origin: ORIGIN,
      body: { clientId: "c-gate-1", choice: "方案 A", note: "加缓存" },
    });
    expect(dec.statusCode).toBe(200);
    expect(dec.json()).toMatchObject({ graph: { id: 7, status: "active" }, messageId: 101 });

    const sk = await call("POST", "/api/task-graphs/7/nodes/step_2/skip", {
      origin: ORIGIN,
      body: { reason: "暂缓" },
    });
    expect(sk.statusCode).toBe(200);
    expect(sk.json()).toMatchObject({ graph: { id: 7 }, messageId: 102 });

    const can = await call("POST", "/api/task-graphs/7/cancel", {
      origin: ORIGIN,
      body: { reason: "重拆" },
    });
    expect(can.statusCode).toBe(200);
    expect(can.json()).toMatchObject({ graph: { id: 7, status: "cancelled" }, messageId: 103 });

    expect(ledger.taskGraphCalls).toEqual([
      { call: "decideNode", args: [7, "gate.1", { clientId: "c-gate-1", choice: "方案 A", note: "加缓存" }] },
      { call: "skipNode", args: [7, "step_2", { reason: "暂缓" }] },
      { call: "cancelGraph", args: [7, { reason: "重拆" }] },
    ]);
  });

  it("GET /api/state：本机浏览器与已信任 Account Mesh peer 均保留有界 router.commands 与 commandsHasMore", async () => {
    ledger.snapshotValue = {
      ...ledger.snapshotValue,
      router: {
        ...ledger.snapshotValue.router,
        briefingsHasMore: true,
        commandsHasMore: true,
        commands: [
          {
            id: 1,
            clientId: "cmd-1",
            inputText: "看看进度",
            vendor: "claude",
            model: null,
            effort: null,
            status: "answered",
            plan: null,
            dispatched: null,
            error: null,
            durationMs: 120,
            createdAt: 1,
            updatedAt: 2,
          },
        ],
      },
    };

    const localRes = await call("GET", "/api/state");
    expect(localRes.statusCode).toBe(200);
    expect(localRes.json().router.commands).toHaveLength(1);
    expect(localRes.json().router.commandsHasMore).toBe(true);
    expect(localRes.json().router.briefingsHasMore).toBe(true);

    const peerId = "11111111-2222-3333-4444-555555555555";
    const peerUi = await startUiServer({
      ledger: ledger.asLedger(),
      token: TOKEN,
      staticDir,
      uploadsDir,
      sentFilesDir,
      port: 0,
      db,
      ...makeFakeMeshOpts(peerId),
    });
    const meshBridge = await startMeshTestBridge(peerUi, peerId);
    try {
      const peerRes = await fetch(`${meshBridge.origin}/api/state`);
      expect(peerRes.status).toBe(200);
      const body = (await peerRes.json()) as { router: { commands: unknown[]; commandsHasMore: boolean; briefingsHasMore: boolean } };
      expect(body.router.commands).toHaveLength(1);
      expect(body.router.commandsHasMore).toBe(true);
      expect(body.router.briefingsHasMore).toBe(true);
    } finally {
      await Promise.all([meshBridge.close(), peerUi.close()]);
    }
  });

  it("Router 第 2 波接口：/api/router/commands（发令、游标分页、重试，放开已信任 peer 且未认证回 401）、/items/:id/decide 与 archive、/target-ops", async () => {
    const submitted: unknown[] = [];
    const retried: Array<{ id: number; retry: RetryRouterCommandRequest }> = [];
    const targetOps: unknown[] = [];
    const peerId = "11111111-2222-3333-4444-555555555555";

    const fakeCommand = {
      id: 42,
      clientId: "cmd-42",
      inputText: "@self/agent-hub 检查状态",
      vendor: "claude" as const,
      model: null,
      effort: null,
      status: "dispatched" as const,
      plan: null,
      dispatched: [{ deviceId: "self", pmId: 1, messageId: 8, ok: true }],
      error: null,
      durationMs: 5,
      createdAt: 100,
      updatedAt: 105,
    };

    const customUi = await startUiServer({
      ledger: ledger.asLedger(),
      token: TOKEN,
      staticDir,
      uploadsDir,
      sentFilesDir,
      port: 0,
      db,
      ...makeFakeMeshOpts(peerId),
      routerDispatcher: {
        busy: () => false,
        submitCommand: async (input) => {
          submitted.push(input);
          return fakeCommand;
        },
        retryCommand: async (id, retry) => {
          retried.push({ id, retry });
          return { ...fakeCommand, id, status: "planning", plan: { intent: "dispatch", reply: "", actions: [], retryId: retry.retryId } };
        },
        handleAgentDispatch: async () => ({ text: "ok", data: {} }),
        close: async () => {},
      },
      routerLocalPort: {
        deviceId: "dev-self",
        deviceName: "MacStudio",
        isLocal: true,
        getDigest: async () => ({ online: true, digest: ledger.getRouterDigest() }),
        executeOp: async (op) => {
          targetOps.push(op);
          return {
            kind: "pm.forward",
            pmId: 1,
            pmName: "总控PM",
            projectId: 1,
            projectName: "agent-hub",
            conversationId: 1,
            messageId: 77,
          };
        },
      },
    });
    const customApp = customUi.app;
    const customHost = `127.0.0.1:${customUi.port}`;
    const customOrigin = `http://${customHost}`;
    const customCookie = login.cookie(customUi.port);
    const meshBridge = await startMeshTestBridge(customUi, peerId);
    try {
      const browserHeaders = { host: customHost, cookie: customCookie, origin: customOrigin, "content-type": "application/json" };

      // 1. Browser POST /api/router/commands -> 200（含不带 deviceId 的本机显式 target）
      const postRes = await customApp.inject({
        method: "POST",
        url: "/api/router/commands",
        headers: browserHeaders,
        payload: { clientId: "cmd-42", text: "@self/agent-hub 检查状态" },
      });
      expect(postRes.statusCode).toBe(200);
      expect(postRes.json()).toEqual({ command: fakeCommand });
      expect(submitted).toEqual([{ clientId: "cmd-42", text: "@self/agent-hub 检查状态" }]);

      const postLocalTargetRes = await customApp.inject({
        method: "POST",
        url: "/api/router/commands",
        headers: browserHeaders,
        payload: { clientId: "cmd-43", text: "直转本机", target: { pmId: 1 } },
      });
      expect(postLocalTargetRes.statusCode).toBe(200);
      expect(submitted).toContainEqual({ clientId: "cmd-43", text: "直转本机", target: { pmId: 1 } });

      const postRouterOnlyRes = await customApp.inject({
        method: "POST",
        url: "/api/router/commands",
        headers: browserHeaders,
        payload: { clientId: "cmd-44", text: "@self/agent-hub 交给总助", routerOnly: true },
      });
      expect(postRouterOnlyRes.statusCode).toBe(200);
      expect(submitted).toContainEqual({ clientId: "cmd-44", text: "@self/agent-hub 交给总助", routerOnly: true });

      // 2. Browser GET /api/router/commands?cursor=200:10&limit=15 -> 200
      const getCmdsRes = await customApp.inject({
        method: "GET",
        url: "/api/router/commands?cursor=200:10&limit=15",
        headers: { host: customHost, cookie: customCookie },
      });
      expect(getCmdsRes.statusCode).toBe(200);
      expect(ledger.routerCalls).toContainEqual({ call: "listCommands", args: ["200:10", 15] });

      // 3. Browser POST /api/router/commands/42/retry: a body without this retry's id and the run it retries never reaches the dispatcher
      for (const payload of [
        {},
        { retryId: "r-42" },
        { retryId: "", fromRetryId: null },
        { retryId: "   ", fromRetryId: null },
        { retryId: "r-42", fromRetryId: "   " },
        { retryId: "r-42", fromRetryId: null, extra: true },
      ]) {
        const rejected = await customApp.inject({ method: "POST", url: "/api/router/commands/42/retry", headers: browserHeaders, payload });
        expect(rejected.statusCode).toBe(400);
      }
      expect(retried).toEqual([]);
      const retryRes = await customApp.inject({
        method: "POST",
        url: "/api/router/commands/42/retry",
        headers: browserHeaders,
        payload: { retryId: "r-42", fromRetryId: "r-41" },
      });
      expect(retryRes.statusCode).toBe(200);
      expect(retried).toEqual([{ id: 42, retry: { retryId: "r-42", fromRetryId: "r-41" } }]);
      expect((retryRes.json() as PostRouterCommandResponse).command.plan?.retryId).toBe("r-42");

      // 4. Trusted Account Mesh peer may read, submit, and retry Router commands with the same strict schema validation
      for (const reqSpec of [
        { method: "GET" as const, url: "/api/router/commands" },
        { method: "POST" as const, url: "/api/router/commands", payload: { clientId: "p1", text: "hi" } },
        { method: "POST" as const, url: "/api/router/commands/42/retry", payload: { retryId: "p-42", fromRetryId: null } },
      ]) {
        const pRes = await fetch(`${meshBridge.origin}${reqSpec.url}`, {
          method: reqSpec.method,
          ...(reqSpec.payload ? { headers: { "content-type": "application/json" }, body: JSON.stringify(reqSpec.payload) } : {}),
        });
        expect(pRes.status).toBe(200);
      }
      // Strict schema validation still applies to peer requests
      const badPeerPost = await fetch(`${meshBridge.origin}/api/router/commands`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ clientId: "p-bad", text: "hi", unknownField: 1 }),
      });
      expect(badPeerPost.status).toBe(400);
      // Unauthenticated requests without cookie or mesh mTLS still get 401
      const unauthGet = await customApp.inject({ method: "GET", url: "/api/router/commands", headers: { host: customHost } });
      expect(unauthGet.statusCode).toBe(401);

      const decideBrowser = await customApp.inject({
        method: "POST",
        url: "/api/router/items/5/decide",
        headers: browserHeaders,
        payload: { clientId: "dec-1", choice: "A", note: "按推荐" },
      });
      expect(decideBrowser.statusCode).toBe(200);

      const archivePeer = await fetch(`${meshBridge.origin}/api/router/items/6/archive`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(archivePeer.status).toBe(200);

      const targetOpRes = await fetch(`${meshBridge.origin}/api/router/target-ops`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "pm.forward",
          clientId: "fwd-1",
          pmId: 1,
          text: "远端原样投递",
        }),
      });
      expect(targetOpRes.status).toBe(200);
      expect(((await targetOpRes.json()) as { result: unknown }).result).toMatchObject({ kind: "pm.forward", pmId: 1, messageId: 77 });
      expect(targetOps).toHaveLength(1);
    } finally {
      await Promise.all([meshBridge.close(), customUi.close()]);
    }
  });
  it("Router 发令与重试：慢规划不占着请求，立即回 planning 记录（规划多久都不会撞上网页的请求超时）", async () => {
    const planning = {
      id: 77,
      clientId: "cmd-slow",
      inputText: "慢规划",
      vendor: "claude" as const,
      model: null,
      effort: null,
      status: "planning" as const,
      plan: null,
      dispatched: null,
      error: null,
      durationMs: null,
      createdAt: 100,
      updatedAt: 100,
    };
    /** 规划要 45 秒：不要求立即返回的调用一直挂着，等同一条指令跑完。 */
    const slowDispatcher = {
      busy: () => false,
      submitCommand: (_input: unknown, options?: { background?: boolean }) =>
        options?.background === true ? Promise.resolve(planning) : new Promise<never>(() => {}),
      retryCommand: (_id: number, _retry: RetryRouterCommandRequest, options?: { background?: boolean }) =>
        options?.background === true ? Promise.resolve(planning) : new Promise<never>(() => {}),
      handleAgentDispatch: async () => ({ text: "ok", data: {} }),
      close: async () => {},
    };
    const slowApp = createUiServer({
      ledger: ledger.asLedger(),
      token: TOKEN,
      staticDir,
      uploadsDir,
      sentFilesDir,
      port: PORT,
      db,
      routerDispatcher: slowDispatcher as never,
    });
    await slowApp.ready();
    try {
      const headers = { host: HOST, cookie: COOKIE, origin: ORIGIN, "content-type": "application/json" };
      const promptly = async (p: Promise<{ statusCode: number; json: () => unknown }>) => {
        const timedOut = Symbol("timedOut");
        const res = await Promise.race([p, new Promise<symbol>((r) => setTimeout(() => r(timedOut), 1_000))]);
        if (res === timedOut) throw new Error("接口被占住等规划结束，没有立即返回");
        return res as { statusCode: number; json: () => unknown };
      };
      const post = await promptly(
        slowApp.inject({ method: "POST", url: "/api/router/commands", headers, payload: { clientId: "cmd-slow", text: "慢规划" } }),
      );
      expect(post.statusCode).toBe(200);
      expect(post.json()).toEqual({ command: planning });
      const retry = await promptly(
        slowApp.inject({ method: "POST", url: "/api/router/commands/77/retry", headers, payload: { retryId: "r-slow", fromRetryId: null } }),
      );
      expect(retry.statusCode).toBe(200);
      expect(retry.json()).toEqual({ command: planning });
    } finally {
      await slowApp.close();
    }
  });
});

describe("PUT /api/pms/:id/look（docs/slime-cohesion-design.md）", () => {
  const withPm = () => {
    ledger.snapshotValue = { ...ledger.snapshotValue, pms: [{ id: 3, name: "小林", vendor: "claude", defaultModel: null, effort: null, personaFile: null, createdAt: 1 }] };
  };

  it("两项都给（可为 null）时调 setPmLook，回 { pm }", async () => {
    withPm();
    const res = await call("PUT", "/api/pms/3/look", { body: { fruit: "persimmon", color: "sky" } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ pm: { id: 3, avatarFruit: "persimmon", avatarColor: "sky" } });
    expect((await call("PUT", "/api/pms/3/look", { body: { fruit: null, color: null } })).statusCode).toBe(200);
    expect(ledger.lookCalls).toEqual([
      { pmId: 3, look: { fruit: "persimmon", color: "sky" } },
      { pmId: 3, look: { fruit: null, color: null } },
    ]);
  });

  it.each([
    ["少一项", { fruit: "kiwi" }],
    ["多字段", { fruit: "kiwi", color: "sky", extra: 1 }],
    ["造型不在名录里", { fruit: "durian", color: null }],
    ["颜色不在名录里", { fruit: null, color: "neon" }],
    ["不是字符串", { fruit: 3, color: null }],
  ])("%s 回 400，不调 setPmLook", async (_name, body) => {
    withPm();
    expect((await call("PUT", "/api/pms/3/look", { body })).statusCode).toBe(400);
    expect(ledger.lookCalls).toEqual([]);
  });

  it("项目经理不存在回 404", async () => {
    const res = await call("PUT", "/api/pms/9/look", { body: { fruit: "kiwi", color: null } });
    expect(res.statusCode).toBe(404);
  });

  it("POST /api/pms 可以带新建弹窗里选的形象，两项都要是名录里的", async () => {
    expect((await call("POST", "/api/pms", { body: { ...NEW_PM, look: { fruit: "kiwi", color: "teal" } } })).statusCode).toBe(201);
    expect(ledger.createdPms.at(-1)).toMatchObject({ look: { fruit: "kiwi", color: "teal" } });
    expect((await call("POST", "/api/pms", { body: { ...NEW_PM, look: { fruit: "kiwi", color: null } } })).statusCode).toBe(400);
  });
});

describe("UI server shutdown", () => {
  it("closes promptly instead of hanging on keep-alive when an HTTP request is in flight", async () => {
    let enteredHandler!: () => void;
    const inFlight = new Promise<void>((resolve) => { enteredHandler = resolve; });
    let releaseHandler!: () => void;
    const gate = new Promise<void>((resolve) => { releaseHandler = resolve; });
    const ui = await startUiServer({
      ledger: ledger.asLedger(),
      token: TOKEN,
      staticDir,
      uploadsDir,
      sentFilesDir,
      port: 0,
      db,
      providers: {
        getStatus: async () => {
          enteredHandler();
          await gate;
          return { platform: process.platform, gitInstalled: true, canInstallGit: false, gitJob: null, providers: [] };
        },
      } as never,
    });
    const origin = `http://127.0.0.1:${ui.port}`;
    const login = await fetch(`${origin}/auth?token=${TOKEN}`, { redirect: "manual" });
    const cookie = login.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
    await login.body?.cancel();

    const pending = fetch(`${origin}${API_PATHS.providers}?refresh=1`, { headers: { cookie } })
      .then(async (res) => { await res.text(); return res.status; })
      .catch(() => null);
    await inFlight;

    const closing = ui.close();
    // Wait until server.close() has stopped listening (or close() already completed) before releasing the handler.
    await Promise.race([
      closing,
      (async () => {
        while (ui.app.server.listening) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      })(),
    ]);
    releaseHandler();

    const outcome = await Promise.race([
      closing.then(() => "closed" as const),
      new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 3_000)),
    ]);
    if (outcome === "timed_out") {
      ui.app.server.closeAllConnections();
      await closing;
    }
    await pending;
    expect(outcome).toBe("closed");
  });
});
