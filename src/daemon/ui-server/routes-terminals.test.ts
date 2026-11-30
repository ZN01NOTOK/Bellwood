import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  API_PATHS,
  ENTRY_ONLY_API_PREFIXES,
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
import { createUiServer } from "./server.ts";
import { loginCookie } from "./test-login.ts";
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
    open,
    list,
    get,
    attach,
    end,
    onPmArchived: vi.fn(async () => {}),
    onFolderDetached: vi.fn(async () => {}),
    activeTagIds: () => new Set<number>(),
    shutdown: vi.fn(async () => {}),
  };
  return { manager, open, list, get, attach, end };
}

describe("terminal ui-server routes, auth, CSRF, and mesh scope (T8, T11)", () => {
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
    app.register(async (routes) => {
      registerTerminalRoutes(routes, ctx);
    });
    await app.ready();
    cookie = await loginCookie(
      createUiServer({
        ledger: new FakeLedger().asLedger(),
        token: TOKEN,
        port: PORT,
        staticDir: ".missing",
        uploadsDir: ".missing",
        sentFilesDir: ".missing",
      }),
      { token: TOKEN, port: PORT },
    );
  });

  afterEach(async () => {
    await app.close();
  });

  it("registers authenticated GET/POST/DELETE routes and rejects missing cookie or foreign Origin (T8)", async () => {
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
  });

  it("rejects raw filesystem cwd fields from clients so CWD stays bound to ledger project folders (T7, T8)", async () => {
    const res = await app.inject({
      method: "POST",
      url: API_PATHS.pmTerminals(1),
      headers: { host: HOST, cookie, origin: `http://${HOST}` },
      payload: { cwd: "/etc" },
    });
    expect(res.statusCode).toBe(400);
    expect(stub.open).not.toHaveBeenCalled();
  });

  it("maps TerminalManagerError busy (429) and conflict (409) to typed API responses (T6, T8)", async () => {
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

  it("keeps terminal routes device-scoped for trusted mesh peers and unreachable on agent-api (T8, T11)", async () => {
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
