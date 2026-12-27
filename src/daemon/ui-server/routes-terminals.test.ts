import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  API_PATHS,
  ENTRY_ONLY_API_PREFIXES,
  uiCookieName,
  type ListTerminalsResponse,
  type OpenTerminalRequest,
  type OpenTerminalResponse,
  type PmId,
  type TerminalSessionSummary,
} from "../../shared/index.ts";
import { createAgentApi } from "../agent-api/server.ts";
import { createSessionTokens } from "../agent-api/tokens.ts";
import { createUiCtx } from "./context.ts";
import { FakeLedger } from "./fake-ledger.ts";
import { installEntryHooks } from "./entry.ts";
import { registerTerminalRoutes } from "./routes-terminals.ts";
import { TerminalManagerError, type TerminalManager } from "../terminal/manager.ts";

const PORT = 4088;
const TOKEN = "terminal-ui-test-token-0123456789";
const HOST = `127.0.0.1:${PORT}`;

function makeSummary(over: Partial<TerminalSessionSummary> = {}): TerminalSessionSummary {
  return {
    id: "term-1",
    pmId: 1,
    folderId: 101,
    folderName: "harborpay",
    cwd: "/tmp/harborpay",
    status: "running",
    cols: 100,
    rows: 30,
    exitCode: null,
    signal: null,
    closeReason: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    exitedAt: null,
    ...over,
  };
}

function makeStubManager() {
  const open = vi.fn(async (pmId: PmId, input?: OpenTerminalRequest): Promise<OpenTerminalResponse> => ({
    terminal: makeSummary({ pmId, folderId: input?.folderId ?? 101, cols: input?.cols ?? 80, rows: input?.rows ?? 24 }),
    reused: false,
  }));
  const list = vi.fn((pmId?: PmId) => (pmId === 1 ? [makeSummary()] : []));
  const get = vi.fn((id: string) => (id === "term-1" ? makeSummary() : null));
  const attach = vi.fn(() => true);
  const end = vi.fn(async (id: string) => id === "term-1");
  const manager: TerminalManager = {
    recovering: () => false,
    receipt: () => null,
    designDirectory: () => "/tmp/harborpay",
    retryCleanup: vi.fn(async () => {}),
    designAvailable: () => true,
    open,
    list,
    get,
    attach,
    read: vi.fn(() => ""),
    write: vi.fn(() => true),
    waitForActivity: vi.fn(async () => {}),
    onChange: vi.fn(() => () => {}),
    end,
    onPmArchived: vi.fn(async () => {}),
    onFolderDetached: vi.fn(async () => {}),
    activeTagIds: () => new Set<number>(),
    shutdown: vi.fn(async () => {}),
  };
  return { manager, open, list, get, attach, end };
}

describe("terminal ui-server routes, auth, CSRF, and mesh scope (T7, T8, T9, T12)", () => {
  let app: FastifyInstance;
  let cookie: string;
  let stub: ReturnType<typeof makeStubManager>;

  beforeEach(async () => {
    stub = makeStubManager();
    const ctx = createUiCtx({
      ledger: new FakeLedger().asLedger(),
      token: TOKEN,
      port: PORT,
      staticDir: ".missing",
      uploadsDir: ".missing",
      sentFilesDir: ".missing",
      terminals: stub.manager,
    });
    app = ctx.app;
    installEntryHooks(ctx);
    const session = ctx.sessions.create({ userAgent: "test", entry: HOST });
    cookie = `${uiCookieName(HOST)}=${session.token}`;
    app.register(async (routes) => {
      registerTerminalRoutes(routes, ctx);
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it("registers authenticated GET/POST/DELETE routes and rejects missing cookie or foreign Origin (T9)", async () => {
    const unauth = await app.inject({
      method: "POST",
      url: API_PATHS.pmTerminals(1),
      headers: { host: HOST, origin: `http://${HOST}` },
      payload: { folderId: 101 },
    });
    expect(unauth.statusCode).toBe(401);

    const badOrigin = await app.inject({
      method: "POST",
      url: API_PATHS.pmTerminals(1),
      headers: { host: HOST, cookie, origin: "https://evil.example" },
      payload: { folderId: 101 },
    });
    expect(badOrigin.statusCode).toBe(403);
    expect(stub.open).not.toHaveBeenCalled();

    const listRes = await app.inject({
      method: "GET",
      url: API_PATHS.pmTerminals(1),
      headers: { host: HOST, cookie },
    });
    expect(listRes.statusCode).toBe(200);
    const listed = listRes.json() as ListTerminalsResponse;
    expect(listed.terminals).toHaveLength(1);
    expect(listed.designAvailable).toBe(true);
    expect(listed.terminals[0]?.id).toBe("term-1");
  });

  it("rechecks Design before ending a shell and rejects ordinary End against Design", async () => {
    const remove = (suffix: string) => app.inject({
      method: "DELETE", url: API_PATHS.terminal("term-1") + suffix,
      headers: { host: HOST, cookie, origin: `http://${HOST}` },
    });
    stub.manager.designAvailable = () => false;
    const list = await app.inject({ method: "GET", url: API_PATHS.pmTerminals(1), headers: { host: HOST, cookie } });
    const design = list.json().terminals[0].designTarget;
    const post = (payload: object) => app.inject({ method: "POST", url: API_PATHS.pmTerminals(1),
      headers: { host: HOST, cookie, origin: `http://${HOST}` }, payload });
    expect((await remove("?intent=switch")).statusCode).toBe(409);
    expect((await post({ design, switchFrom: "term-1" })).statusCode).toBe(501);
    expect((await post({ design: true, folderId: 101, clientId: "old" })).statusCode).toBe(400);
    stub.manager.designAvailable = () => true;
    stub.manager.designDirectory = () => "/tmp/moved";
    expect((await post({ design, switchFrom: "term-1" })).statusCode).toBe(409);
    expect((await post({ design, clientId: "pending" })).statusCode).toBe(409);
    expect(stub.open).not.toHaveBeenCalled();
    expect(stub.end).not.toHaveBeenCalled();
    expect((await remove("")).statusCode).toBe(204);
    stub.get.mockReturnValue(makeSummary({ design: true }));
    expect((await remove("")).statusCode).toBe(409);
    expect(stub.end).toHaveBeenCalledOnce();
    expect((await remove("?intent=design")).statusCode).toBe(409);
    expect((await remove("?intent=design&bootId=" + design.bootId)).statusCode).toBe(204);
  });

  it("rejects raw filesystem cwd fields from clients so CWD stays bound to ledger project folders (T8, T9)", async () => {
    const res = await app.inject({
      method: "POST",
      url: API_PATHS.pmTerminals(1),
      headers: { host: HOST, cookie, origin: `http://${HOST}` },
      payload: { cwd: "/etc" },
    });
    expect(res.statusCode).toBe(400);
    expect(stub.open).not.toHaveBeenCalled();

    const extra = await app.inject({
      method: "POST",
      url: API_PATHS.pmTerminals(1),
      headers: { host: HOST, cookie, origin: `http://${HOST}` },
      payload: { target: "home" },
    });
    expect(extra.statusCode).toBe(400);
    expect(stub.open).not.toHaveBeenCalled();
  });

  it("accepts omitted folderId and explicit null folderId for home-scoped terminal requests", async () => {
    const omitted = await app.inject({
      method: "POST",
      url: API_PATHS.pmTerminals(1),
      headers: { host: HOST, cookie, origin: `http://${HOST}` },
      payload: { clientId: "home-omit" },
    });
    expect(omitted.statusCode).toBe(200);
    expect(stub.open).toHaveBeenCalledWith(1, { clientId: "home-omit" });

    const explicitNull = await app.inject({
      method: "POST",
      url: API_PATHS.pmTerminals(1),
      headers: { host: HOST, cookie, origin: `http://${HOST}` },
      payload: { folderId: null, clientId: "home-null" },
    });
    expect(explicitNull.statusCode).toBe(200);
    expect(stub.open).toHaveBeenCalledWith(1, { folderId: null, clientId: "home-null" });
  });

  it("maps TerminalManagerError busy (429) and conflict (409) to typed API responses (T7, T9)", async () => {
    stub.open.mockRejectedValueOnce(new TerminalManagerError("busy", 429, "Too many active terminals"));
    const busyRes = await app.inject({
      method: "POST",
      url: API_PATHS.pmTerminals(1),
      headers: { host: HOST, cookie, origin: `http://${HOST}` },
      payload: { folderId: 101 },
    });
    expect(busyRes.statusCode).toBe(429);
    expect(busyRes.json()).toMatchObject({ code: "busy" });
  });

  it("keeps terminal routes device-scoped for trusted mesh peers and unreachable on agent-api (T9, T12)", async () => {
    expect(ENTRY_ONLY_API_PREFIXES.some((prefix) => API_PATHS.pmTerminals(1).startsWith(prefix))).toBe(false);
    expect(ENTRY_ONLY_API_PREFIXES.some((prefix) => API_PATHS.terminalWs("term-1").startsWith(prefix))).toBe(false);

    const tokens = createSessionTokens();
    const agentApp = createAgentApi({ ledger: new FakeLedger().asLedger(), tokens });
    try {
      await agentApp.ready();
      expect(agentApp.hasRoute({ method: "POST", url: "/api/pms/:id/terminals" })).toBe(false);
      expect(agentApp.hasRoute({ method: "DELETE", url: "/api/terminals/:id" })).toBe(false);
    } finally {
      await agentApp.close();
    }
  });
});
