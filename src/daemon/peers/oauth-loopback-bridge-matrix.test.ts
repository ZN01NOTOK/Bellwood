import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { Agent, createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENT_VENDORS,
  bundledModelCatalog,
  REMOTE_OAUTH_BRIDGE_INSPECT_MAX_BYTES,
  vendorSpec,
  type AgentVendor,
  type ProviderStatusItem,
  type ProvidersStatusResponse,
} from "../../shared/index.ts";
import { resolveHubPaths } from "../../shared/paths.ts";
import type { VendorSetupAdapter } from "../../vendors/daemon-types.ts";
import { createModelCatalogs, type VendorCatalogSource } from "../driver/model-catalog.ts";
import {
  createManagedProviderSecrets,
  createProviderManager,
  createVendorRuntimeResolver,
} from "../provider-manager/index.ts";
import { migrate, openDatabase } from "../store/index.ts";
import { createUiCtx } from "../ui-server/context.ts";
import { registerCatalogRoutes } from "../ui-server/routes-catalog.ts";
import {
  createRemoteOAuthLoopbackBridge,
  listenLoopbackHost,
  type RemoteOAuthLoopbackBridge,
} from "./oauth-loopback-bridge.ts";
import { peerRoutes } from "./routes.ts";

const openBridges: RemoteOAuthLoopbackBridge[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const b of openBridges.splice(0)) await b.close();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Deferred {
  readonly promise: Promise<void>;
  resolve: () => void;
}

function createDeferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function allocateFreePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (srv.address() as AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

function sendLoopback(port: number, path: string): Promise<{ status: number } | { errorCode: string }> {
  return new Promise((resolve) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        method: "GET",
        path,
        agent: false,
        headers: { host: `127.0.0.1:${port}`, connection: "close" },
      },
      (res) => {
        res.resume();
        res.once("end", () => resolve({ status: res.statusCode ?? 0 }));
      },
    );
    req.once("error", (err: NodeJS.ErrnoException) => resolve({ errorCode: err.code ?? err.message }));
    req.end();
  });
}

function makeItem(
  vendor: AgentVendor,
  authFlow: ProviderStatusItem["authFlow"],
): ProviderStatusItem {
  return {
    vendor,
    label: vendorSpec(vendor).label,
    installed: true,
    version: "1.0.0",
    availability: "signed_out",
    accountSummary: null,
    canInstall: false,
    canUpdate: false,
    canSignOut: false,
    authMethods: [],
    job: null,
    authFlow,
  };
}

function makeLoopbackFlow(
  flowId: string,
  port: number,
  state: string,
  overrides: Partial<NonNullable<ProviderStatusItem["authFlow"]>> = {},
): NonNullable<ProviderStatusItem["authFlow"]> {
  return {
    flowId,
    methodId: "browser",
    phase: "waiting_browser",
    authorizeUrl: `https://accounts.example.test/oauth?redirect_uri=${encodeURIComponent(`http://127.0.0.1:${port}/auth/callback`)}&state=${state}`,
    verificationUrl: null,
    userCode: null,
    manualInput: "code_or_callback",
    ownedByOtherClient: false,
    error: null,
    expiresAt: Date.now() + 60_000,
    ...overrides,
  };
}

function listPayload(providers: ProviderStatusItem[]): ProvidersStatusResponse {
  return {
    platform: "linux",
    gitInstalled: true,
    canInstallGit: false,
    gitJob: null,
    providers,
  };
}

function sendChunkedPost(
  port: number,
  path: string,
  chunks: readonly string[],
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        method: "POST",
        path,
        agent: false,
        headers: {
          "content-type": "application/json",
          "transfer-encoding": "chunked",
        },
      },
      (res) => {
        const out: Buffer[] = [];
        res.on("data", (c: Buffer) => out.push(c));
        res.once("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(out).toString("utf8") }));
      },
    );
    req.once("error", reject);
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

async function startProxyHarness(onUpstream: (req: IncomingMessage, res: ServerResponse) => void) {
  const upstream = createServer(onUpstream);
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
  const upPort = (upstream.address() as AddressInfo).port;
  const deviceId = randomUUID();
  const agent = new Agent({ keepAlive: false });
  const origCreateConnection = (agent as unknown as { createConnection: Function }).createConnection;
  (agent as unknown as { createConnection: Function }).createConnection = (
    opts: Record<string, unknown>,
    cb?: unknown,
  ) => origCreateConnection.call(agent, { ...opts, host: "127.0.0.1", port: upPort }, cb);

  const app = Fastify({ logger: false });
  await app.register(peerRoutes, {
    peers: {
      selfId: randomUUID() as never,
      list: () => [],
      target: (id) => (id === deviceId ? { name: "Tokyo", agent } : null),
      renameSelf: () => {
        throw new Error("unused");
      },
      receiveRenamed: () => {},
      rename: async () => {
        throw new Error("unused");
      },
      remove: async () => {},
      close: () => {},
    },
    peerOf: () => undefined,
    clientScopeOf: () => "111122223333444455556666",
    sameMachineOf: () => true,
    sessionOf: () => "sess-mac-matrix",
    isSessionActive: () => true,
    trackSocket: () => {},
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const appPort = (app.server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${appPort}`;

  return {
    deviceId,
    appPort,
    baseUrl,
    async close() {
      await app.close();
      agent.destroy();
      upstream.closeAllConnections?.();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    },
  };
}

describe("Five-operation state machine pairwise concurrency matrix", () => {
  it("handles start vs start across bidirectional arrivals and 4xx/5xx failures", async () => {
    const deviceId = randomUUID();
    const ctx = { deviceId, clientScope: "aaaa00001111000022220001", sessionId: "sess-m1" };
    const bridge = createRemoteOAuthLoopbackBridge({
      peers: { target: (id) => (id === deviceId ? { name: "Tokyo", agent: {} as never } : null) },
      forwardSubmit: async () => ({ ok: true, status: 200 }),
    });
    openBridges.push(bridge);

    for (const errStatus of [400, 404, 409, 500]) {
      const p1 = await allocateFreePort();
      const t1 = bridge.beginSync();
      const t2 = bridge.beginSync();
      await bridge.syncFromProviderResponse(
        ctx,
        { kind: "auth_action", vendor: "agy", action: "start" },
        makeItem("agy", makeLoopbackFlow(`f-s-ok-${errStatus}`, p1, `st_ok_${errStatus}`)),
        t1,
        { status: 200 },
      );
      await bridge.syncFromProviderResponse(
        ctx,
        { kind: "auth_action", vendor: "agy", action: "start" },
        { error: "failed" },
        t2,
        { status: errStatus },
      );
      expect(await sendLoopback(p1, `/auth/callback?code=c1&state=st_ok_${errStatus}`)).toEqual({ status: 200 });

      const p2 = await allocateFreePort();
      const t3 = bridge.beginSync();
      const t4 = bridge.beginSync();
      await bridge.syncFromProviderResponse(
        ctx,
        { kind: "auth_action", vendor: "agy", action: "start" },
        { error: "failed first" },
        t4,
        { status: errStatus },
      );
      await bridge.syncFromProviderResponse(
        ctx,
        { kind: "auth_action", vendor: "agy", action: "start" },
        makeItem("agy", makeLoopbackFlow(`f-s-after-err-${errStatus}`, p2, `st_ae_${errStatus}`)),
        t3,
        { status: 200 },
      );
      expect(await sendLoopback(p2, `/auth/callback?code=c2&state=st_ae_${errStatus}`)).toEqual({ status: 200 });
    }
  });

  it("isolates submit to its own flowId in both arrival orders and across 200/400/404/500", async () => {
    const deviceId = randomUUID();
    const ctx = { deviceId, clientScope: "aaaa00001111000022220002", sessionId: "sess-m2" };
    const bridge = createRemoteOAuthLoopbackBridge({
      peers: { target: (id) => (id === deviceId ? { name: "Tokyo", agent: {} as never } : null) },
      forwardSubmit: async () => ({ ok: true, status: 200 }),
    });
    openBridges.push(bridge);

    for (const variant of ["cancelled", "failed", "succeeded", "verifying", "null"] as const) {
      const p2 = await allocateFreePort();
      const tStart2 = bridge.beginSync();
      const tSubmit1 = bridge.beginSync();
      await bridge.syncFromProviderResponse(
        ctx,
        { kind: "auth_action", vendor: "agy", action: "start" },
        makeItem("agy", makeLoopbackFlow(`f2-subA-${variant}`, p2, `st_subA_${variant}`)),
        tStart2,
        { status: 200 },
      );
      const submitBody =
        variant === "null"
          ? makeItem("agy", null)
          : makeItem("agy", makeLoopbackFlow(`f1-unbridged-${variant}`, p2, "st_old", { phase: variant, authorizeUrl: null }));
      await bridge.syncFromProviderResponse(
        ctx,
        { kind: "auth_action", vendor: "agy", action: "submit" },
        submitBody,
        tSubmit1,
        { status: 200, requestFlowId: `f1-unbridged-${variant}` },
      );
      expect(await sendLoopback(p2, `/auth/callback?code=ok&state=st_subA_${variant}`)).toEqual({ status: 200 });
    }

    const p2b = await allocateFreePort();
    const tStart2b = bridge.beginSync();
    const tSubmit1b = bridge.beginSync();
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "submit" },
      makeItem("agy", makeLoopbackFlow("f1-subB", p2b, "st_old", { phase: "cancelled", authorizeUrl: null })),
      tSubmit1b,
      { status: 200, requestFlowId: "f1-subB" },
    );
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      makeItem("agy", makeLoopbackFlow("f2-subB", p2b, "st_subB")),
      tStart2b,
      { status: 200 },
    );
    expect(await sendLoopback(p2b, "/auth/callback?code=ok&state=st_subB")).toEqual({ status: 200 });

    const pSame = await allocateFreePort();
    const tStartSame = bridge.beginSync();
    const tSubmitSame = bridge.beginSync();
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "submit" },
      makeItem("agy", makeLoopbackFlow("f-same-sub", pSame, "st_same", { phase: "succeeded", authorizeUrl: null })),
      tSubmitSame,
      { status: 200, requestFlowId: "f-same-sub" },
    );
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      makeItem("agy", makeLoopbackFlow("f-same-sub", pSame, "st_same")),
      tStartSame,
      { status: 200 },
    );
    expect(await sendLoopback(pSame, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });

    const pErr = await allocateFreePort();
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      makeItem("agy", makeLoopbackFlow("f-sub-err", pErr, "st_sub_err")),
      bridge.beginSync(),
      { status: 200 },
    );
    for (const status of [400, 404, 500]) {
      await bridge.syncFromProviderResponse(
        ctx,
        { kind: "auth_action", vendor: "agy", action: "submit" },
        { error: "rejected" },
        bridge.beginSync(),
        { status, requestFlowId: "f-sub-err" },
      );
    }
    expect(await sendLoopback(pErr, "/auth/callback?code=ok&state=st_sub_err")).toEqual({ status: 200 });
  });

  it("enforces cancel semantics with and without flowId across 200/400/404/500 and both arrival orders", async () => {
    const deviceId = randomUUID();
    const ctx = { deviceId, clientScope: "aaaa00001111000022220003", sessionId: "sess-m3" };
    const bridge = createRemoteOAuthLoopbackBridge({
      peers: { target: (id) => (id === deviceId ? { name: "Tokyo", agent: {} as never } : null) },
      forwardSubmit: async () => ({ ok: true, status: 200 }),
    });
    openBridges.push(bridge);

    for (const status of [200, 400, 404, 500]) {
      const p2 = await allocateFreePort();
      const tCancel = bridge.beginSync();
      const tStart2 = bridge.beginSync();
      await bridge.syncFromProviderResponse(
        ctx,
        { kind: "auth_action", vendor: "agy", action: "start" },
        makeItem("agy", makeLoopbackFlow(`f2-c-${status}`, p2, `st_c_${status}`)),
        tStart2,
        { status: 200 },
      );
      await bridge.syncFromProviderResponse(
        ctx,
        { kind: "auth_action", vendor: "agy", action: "cancel" },
        status === 200
          ? makeItem("agy", makeLoopbackFlow(`f1-c-${status}`, p2, "st_old", { phase: "cancelled", authorizeUrl: null }))
          : { error: "not found" },
        tCancel,
        { status, requestFlowId: `f1-c-${status}` },
      );
      expect(await sendLoopback(p2, `/auth/callback?code=ok&state=st_c_${status}`)).toEqual({ status: 200 });
    }

    const pBlocked = await allocateFreePort();
    const pAllowed = await allocateFreePort();
    const tStart1 = bridge.beginSync();
    const tStart2 = bridge.beginSync();
    const tCancel1 = bridge.beginSync();
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "cancel" },
      makeItem("agy", null),
      tCancel1,
      { status: 200, requestFlowId: "f-c-target" },
    );
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      makeItem("agy", makeLoopbackFlow("f-c-target", pBlocked, "st_blocked")),
      tStart1,
      { status: 200 },
    );
    expect(await sendLoopback(pBlocked, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      makeItem("agy", makeLoopbackFlow("f-c-other", pAllowed, "st_allowed")),
      tStart2,
      { status: 200 },
    );
    expect(await sendLoopback(pAllowed, "/auth/callback?code=ok&state=st_allowed")).toEqual({ status: 200 });

    const pMatch = await allocateFreePort();
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      makeItem("agy", makeLoopbackFlow("f-c-match", pMatch, "st_match")),
      bridge.beginSync(),
      { status: 200 },
    );
    for (const status of [400, 403, 500]) {
      await bridge.syncFromProviderResponse(
        ctx,
        { kind: "auth_action", vendor: "agy", action: "cancel" },
        { error: "err" },
        bridge.beginSync(),
        { status, requestFlowId: "f-c-match" },
      );
    }
    expect(await sendLoopback(pMatch, "/favicon.ico")).toEqual({ status: 204 });
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "cancel" },
      { error: "not found" },
      bridge.beginSync(),
      { status: 404, requestFlowId: "f-c-match" },
    );
    expect(await sendLoopback(pMatch, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });

    const pNoId = await allocateFreePort();
    const tCancelOld = bridge.beginSync();
    const tStartNew = bridge.beginSync();
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      makeItem("agy", makeLoopbackFlow("f-noid-new", pNoId, "st_noid")),
      tStartNew,
      { status: 200 },
    );
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "cancel" },
      makeItem("agy", null),
      tCancelOld,
      { status: 200 },
    );
    for (const status of [400, 404, 500]) {
      await bridge.syncFromProviderResponse(
        ctx,
        { kind: "auth_action", vendor: "agy", action: "cancel" },
        { error: "err" },
        bridge.beginSync(),
        { status },
      );
    }
    expect(await sendLoopback(pNoId, "/favicon.ico")).toEqual({ status: 204 });
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "cancel" },
      makeItem("agy", null),
      bridge.beginSync(),
      { status: 200 },
    );
    expect(await sendLoopback(pNoId, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });
  });

  it("enforces vendor_reset (logout/api-key) causality against start and lazy read across 3-way interleavings", async () => {
    const deviceId = randomUUID();
    const ctx = { deviceId, clientScope: "aaaa00001111000022220004", sessionId: "sess-m4" };
    const bridge = createRemoteOAuthLoopbackBridge({
      peers: { target: (id) => (id === deviceId ? { name: "Tokyo", agent: {} as never } : null) },
      forwardSubmit: async () => ({ ok: true, status: 200 }),
    });
    openBridges.push(bridge);

    for (const action of ["logout", "api-key"] as const) {
      const pKeep = await allocateFreePort();
      const tResetOld = bridge.beginSync();
      const tStartNew = bridge.beginSync();
      await bridge.syncFromProviderResponse(
        ctx,
        { kind: "auth_action", vendor: "agy", action: "start" },
        makeItem("agy", makeLoopbackFlow(`f-vr-keep-${action}`, pKeep, `st_vrk_${action}`)),
        tStartNew,
        { status: 200 },
      );
      await bridge.syncFromProviderResponse(
        ctx,
        { kind: "auth_action", vendor: "agy", action },
        makeItem("agy", null),
        tResetOld,
        { status: 200 },
      );
      expect(await sendLoopback(pKeep, `/auth/callback?code=ok&state=st_vrk_${action}`)).toEqual({ status: 200 });

      const pBlock = await allocateFreePort();
      const tStartOld = bridge.beginSync();
      const tResetNew = bridge.beginSync();
      await bridge.syncFromProviderResponse(
        ctx,
        { kind: "auth_action", vendor: "agy", action },
        makeItem("agy", null),
        tResetNew,
        { status: 200 },
      );
      await bridge.syncFromProviderResponse(
        ctx,
        { kind: "auth_action", vendor: "agy", action: "start" },
        makeItem("agy", makeLoopbackFlow(`f-vr-blk-${action}`, pBlock, `st_vrb_${action}`)),
        tStartOld,
        { status: 200 },
      );
      expect(await sendLoopback(pBlock, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });

      const pErr = await allocateFreePort();
      await bridge.syncFromProviderResponse(
        ctx,
        { kind: "auth_action", vendor: "agy", action: "start" },
        makeItem("agy", makeLoopbackFlow(`f-vr-err-${action}`, pErr, `st_vre_${action}`)),
        bridge.beginSync(),
        { status: 200 },
      );
      for (const status of [400, 404, 409, 500]) {
        await bridge.syncFromProviderResponse(
          ctx,
          { kind: "auth_action", vendor: "agy", action },
          { error: "failed" },
          bridge.beginSync(),
          { status },
        );
      }
      expect(await sendLoopback(pErr, `/auth/callback?code=ok&state=st_vre_${action}`)).toEqual({ status: 200 });
    }

    const p3a = await allocateFreePort();
    const f3a = makeLoopbackFlow("f-3way-a", p3a, "st_3a");
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "claude", action: "start" },
      makeItem("claude", { ...f3a, phase: "starting", authorizeUrl: null }),
      bridge.beginSync(),
      { status: 200 },
    );
    const tLogout3a = bridge.beginSync();
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "status_list" },
      listPayload([makeItem("claude", f3a)]),
      bridge.beginSync(),
      { status: 200 },
    );
    expect(await sendLoopback(p3a, "/favicon.ico")).toEqual({ status: 204 });
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "claude", action: "logout" },
      makeItem("claude", null),
      tLogout3a,
      { status: 200 },
    );
    expect(await sendLoopback(p3a, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });

    const p3b = await allocateFreePort();
    const f3b = makeLoopbackFlow("f-3way-b", p3b, "st_3b");
    const tLogout3b = bridge.beginSync();
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "claude", action: "start" },
      makeItem("claude", { ...f3b, phase: "starting", authorizeUrl: null }),
      bridge.beginSync(),
      { status: 200 },
    );
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "status_list" },
      listPayload([makeItem("claude", f3b)]),
      bridge.beginSync(),
      { status: 200 },
    );
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "claude", action: "logout" },
      makeItem("claude", null),
      tLogout3b,
      { status: 200 },
    );
    expect(await sendLoopback(p3b, "/auth/callback?code=ok&state=st_3b")).toEqual({ status: 200 });

    for (const order of ["startThenLogout", "logoutThenStart"] as const) {
      const vendor: AgentVendor = order === "startThenLogout" ? "codex" : "deepseek";
      const p3c = await allocateFreePort();
      const f3c = makeLoopbackFlow(`f-3way-c-${order}`, p3c, `st_3c_${order}`);
      const tLogout = bridge.beginSync();
      const tStart = bridge.beginSync();
      await bridge.syncFromProviderResponse(
        ctx,
        { kind: "status_list" },
        listPayload([makeItem(vendor, f3c)]),
        bridge.beginSync(),
        { status: 200 },
      );
      if (order === "startThenLogout") {
        await bridge.syncFromProviderResponse(
          ctx,
          { kind: "auth_action", vendor, action: "start" },
          makeItem(vendor, f3c),
          tStart,
          { status: 200 },
        );
        await bridge.syncFromProviderResponse(
          ctx,
          { kind: "auth_action", vendor, action: "logout" },
          makeItem(vendor, null),
          tLogout,
          { status: 200 },
        );
      } else {
        await bridge.syncFromProviderResponse(
          ctx,
          { kind: "auth_action", vendor, action: "logout" },
          makeItem(vendor, null),
          tLogout,
          { status: 200 },
        );
        await bridge.syncFromProviderResponse(
          ctx,
          { kind: "auth_action", vendor, action: "start" },
          makeItem(vendor, f3c),
          tStart,
          { status: 200 },
        );
      }
      expect(await sendLoopback(p3c, `/auth/callback?code=ok&state=st_3c_${order}`)).toEqual({ status: 200 });
    }
  });

  it("handles read vs read ordering, fresh terminal non-matching isolation, surgical forward aborts, and Plane 1 preemption", async () => {
    const deviceId = randomUUID();
    const ctx = { deviceId, clientScope: "aaaa00001111000022220005", sessionId: "sess-m5" };
    const forwardGates = new Map<string, { entered: Deferred; aborted: boolean }>();
    const bridge = createRemoteOAuthLoopbackBridge({
      peers: { target: (id) => (id === deviceId ? { name: "Tokyo", agent: {} as never } : null) },
      forwardSubmit: async (_target, _vendor, _scope, body, signal) => {
        const gate = forwardGates.get(body.flowId);
        if (gate) {
          gate.entered.resolve();
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                gate.aborted = true;
                reject(new Error("aborted"));
              },
              { once: true },
            );
          });
        }
        return { ok: true, status: 200 };
      },
    });
    openBridges.push(bridge);

    const pR1 = await allocateFreePort();
    const fR1 = makeLoopbackFlow("f-r1", pR1, "st_r1");
    const tReadOld = bridge.beginSync();
    await bridge.syncFromProviderResponse(ctx, { kind: "status_list" }, listPayload([makeItem("agy", fR1)]), bridge.beginSync());
    await bridge.syncFromProviderResponse(ctx, { kind: "status_list" }, listPayload([makeItem("agy", null)]), tReadOld);
    expect(await sendLoopback(pR1, "/favicon.ico")).toEqual({ status: 204 });
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "status_list" },
      listPayload([makeItem("agy", { ...fR1, flowId: "f-other-old", phase: "failed", authorizeUrl: null })]),
      bridge.beginSync(),
    );
    expect(await sendLoopback(pR1, "/favicon.ico")).toEqual({ status: 204 });
    await bridge.syncFromProviderResponse(ctx, { kind: "status_list" }, listPayload([]), bridge.beginSync(), { status: 500 });
    expect(await sendLoopback(pR1, "/favicon.ico")).toEqual({ status: 204 });

    const tReadBeforeNull = bridge.beginSync();
    await bridge.syncFromProviderResponse(ctx, { kind: "status_list" }, listPayload([makeItem("agy", null)]), bridge.beginSync());
    expect(await sendLoopback(pR1, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "status_list" },
      listPayload([makeItem("agy", makeLoopbackFlow("f-r1-unseen", pR1, "st_r1u"))]),
      tReadBeforeNull,
    );
    expect(await sendLoopback(pR1, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });

    const pFwd = await allocateFreePort();
    const tSlowLogout = bridge.beginSync();
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      makeItem("agy", makeLoopbackFlow("f-fwd-keep", pFwd, "st_fk")),
      bridge.beginSync(),
    );
    const fwdGate = { entered: createDeferred(), aborted: false };
    forwardGates.set("f-fwd-keep", fwdGate);
    const cbReq = sendLoopback(pFwd, "/auth/callback?code=c&state=st_fk");
    await fwdGate.entered.promise;

    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "cancel" },
      makeItem("agy", null),
      bridge.beginSync(),
      { status: 200, requestFlowId: "f-different" },
    );
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "logout" },
      makeItem("agy", null),
      tSlowLogout,
      { status: 200 },
    );
    expect(fwdGate.aborted).toBe(false);

    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "cancel" },
      makeItem("agy", null),
      bridge.beginSync(),
      { status: 200, requestFlowId: "f-fwd-keep" },
    );
    await cbReq;
    expect(fwdGate.aborted).toBe(true);
  });

  it("retireAndCloseBridgeSync skips closingServers tracking when server.listening is already false", async () => {
    const deviceId = randomUUID();
    const port = await allocateFreePort();
    let capturedServer: Server | null = null;
    let closeListenersAddedAfterStop = 0;
    const ctx = { deviceId, clientScope: "aaaa00001111000022220006", sessionId: "sess-nit" };
    let sessionAlive = true;

    const bridge = createRemoteOAuthLoopbackBridge({
      peers: { target: (id) => (id === deviceId ? { name: "Tokyo", agent: {} as never } : null) },
      isSessionActive: () => sessionAlive,
      listenHost: async (host, p, onRequest) => {
        const res = await listenLoopbackHost(host, p, onRequest);
        if ("server" in res) {
          capturedServer = res.server;
          const origOnce = res.server.once.bind(res.server);
          res.server.once = ((event: string, listener: (...args: unknown[]) => void) => {
            if (event === "close" && !res.server.listening) closeListenersAddedAfterStop += 1;
            return origOnce(event, listener);
          }) as Server["once"];
        }
        return res;
      },
      forwardSubmit: async () => ({ ok: true, status: 200 }),
    });
    openBridges.push(bridge);

    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      makeItem("agy", makeLoopbackFlow("f-nit", port, "st_nit")),
      bridge.beginSync(),
    );
    expect(capturedServer).not.toBeNull();
    const srv = capturedServer!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    expect(srv.listening).toBe(false);
    sessionAlive = false;
    srv.emit(
      "request",
      { method: "GET", url: "/auth/callback?code=x&state=st_nit", headers: { host: `127.0.0.1:${port}` }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage,
      { writableEnded: false, destroyed: false, writeHead: () => {}, end: () => {} } as unknown as ServerResponse,
    );
    expect(closeListenersAddedAfterStop).toBe(0);
    await bridge.close();
  });

  it("enforces Plane 1 session and device preemption across all five operations", async () => {
    const deviceId = randomUUID();
    let sessionAlive = true;
    let peerTrusted = true;
    const bridge = createRemoteOAuthLoopbackBridge({
      peers: { target: (id) => (id === deviceId && peerTrusted ? { name: "Tokyo", agent: {} as never } : null) },
      isSessionActive: () => sessionAlive,
      forwardSubmit: async () => ({ ok: true, status: 200 }),
    });
    openBridges.push(bridge);

    const ctx = { deviceId, clientScope: "aaaa00001111000022220007", sessionId: "sess-p1" };
    const tStart = bridge.beginSync();
    const tRead = bridge.beginSync();
    await bridge.releaseForSession("sess-p1");
    const p1 = await allocateFreePort();
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      makeItem("agy", makeLoopbackFlow("f-p1-s", p1, "st_p1s")),
      tStart,
    );
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "status_list" },
      listPayload([makeItem("agy", makeLoopbackFlow("f-p1-r", p1, "st_p1r"))]),
      tRead,
    );
    expect(bridge.activeCount()).toBe(0);
    expect(await sendLoopback(p1, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });

    for (const opRoute of [
      { kind: "auth_action", vendor: "agy", action: "submit" } as const,
      { kind: "auth_action", vendor: "agy", action: "cancel" } as const,
      { kind: "auth_action", vendor: "agy", action: "logout" } as const,
      { kind: "status_list" } as const,
    ]) {
      sessionAlive = true;
      peerTrusted = true;
      const p = await allocateFreePort();
      await bridge.syncFromProviderResponse(
        ctx,
        { kind: "auth_action", vendor: "agy", action: "start" },
        makeItem("agy", makeLoopbackFlow(`f-p1-live-${opRoute.kind}-${opRoute.kind === "auth_action" ? opRoute.action : "list"}`, p, "st_p1l")),
        bridge.beginSync(),
      );
      expect(await sendLoopback(p, "/favicon.ico")).toEqual({ status: 204 });
      sessionAlive = false;
      await bridge.syncFromProviderResponse(
        ctx,
        opRoute,
        opRoute.kind === "status_list" ? listPayload([makeItem("agy", null)]) : makeItem("agy", null),
        bridge.beginSync(),
        { status: 200, requestFlowId: "unrelated-flow" },
      );
      expect(bridge.activeCount()).toBe(0);
      expect(await sendLoopback(p, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });
    }

    sessionAlive = true;
    peerTrusted = true;
    const pUntrust = await allocateFreePort();
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "claude", action: "start" },
      makeItem("claude", makeLoopbackFlow("f-p1-untrust", pUntrust, "st_p1u")),
      bridge.beginSync(),
    );
    expect(await sendLoopback(pUntrust, "/favicon.ico")).toEqual({ status: 204 });
    peerTrusted = false;
    await bridge.pruneUntrustedDevices();
    expect(bridge.activeCount()).toBe(0);
    expect(await sendLoopback(pUntrust, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });
  });
});

describe("peerRoutes E2E and real ProviderManager concurrency matrix", () => {
  it("keeps active bridge alive through slow cancel/logout/api-key, 4xx/5xx responses, chunked cancel body, and start vs submit races", async () => {
    const pCancel1 = await allocateFreePort();
    const pCancel2 = await allocateFreePort();
    const pLogout2 = await allocateFreePort();
    const pApiKey2 = await allocateFreePort();
    const pSubmit2 = await allocateFreePort();
    const pSubmit2b = await allocateFreePort();
    const pChunked = await allocateFreePort();
    const pStartErr = await allocateFreePort();

    let mode = "";
    let currentFlow: ProviderStatusItem["authFlow"] = null;
    let holdCancel: { entered: Deferred; release: Deferred; status: number; body: unknown } | null = null;
    let holdLogout: { entered: Deferred; release: Deferred; status: number } | null = null;
    let holdApiKey: { entered: Deferred; release: Deferred; status: number } | null = null;
    let holdStart: { entered: Deferred; release: Deferred; status: number; body: unknown } | null = null;
    let holdSubmit: { entered: Deferred; release: Deferred; status: number; body: unknown } | null = null;
    const seenCancelBodies: unknown[] = [];
    const submittedFlows: string[] = [];

    const harness = await startProxyHarness((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rawText = Buffer.concat(chunks).toString("utf8");
        const parsedBody = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : undefined;

        if (req.method === "GET" && req.url === "/api/providers") {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(listPayload([makeItem("agy", currentFlow)])));
          return;
        }
        if (req.method === "POST" && req.url === "/api/providers/agy/auth/start") {
          if (holdStart !== null) {
            const h = holdStart;
            holdStart = null;
            h.entered.resolve();
            void h.release.promise.then(() => {
              res.statusCode = h.status;
              res.setHeader("content-type", "application/json");
              res.end(JSON.stringify(h.body));
            });
            return;
          }
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(makeItem("agy", currentFlow)));
          return;
        }
        if (req.method === "POST" && req.url === "/api/providers/agy/auth/cancel") {
          seenCancelBodies.push(parsedBody);
          if (holdCancel !== null) {
            const h = holdCancel;
            holdCancel = null;
            h.entered.resolve();
            void h.release.promise.then(() => {
              res.statusCode = h.status;
              res.setHeader("content-type", "application/json");
              res.end(JSON.stringify(h.body));
            });
            return;
          }
          if (mode === "cancel-404") {
            res.statusCode = 404;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ error: "Active sign-in session not found" }));
            return;
          }
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(makeItem("agy", null)));
          return;
        }
        if (req.method === "POST" && req.url === "/api/providers/agy/auth/logout") {
          if (holdLogout !== null) {
            const h = holdLogout;
            holdLogout = null;
            h.entered.resolve();
            void h.release.promise.then(() => {
              res.statusCode = h.status;
              res.setHeader("content-type", "application/json");
              res.end(JSON.stringify(makeItem("agy", null)));
            });
            return;
          }
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(makeItem("agy", null)));
          return;
        }
        if (req.method === "POST" && req.url === "/api/providers/agy/auth/api-key") {
          if (holdApiKey !== null) {
            const h = holdApiKey;
            holdApiKey = null;
            h.entered.resolve();
            void h.release.promise.then(() => {
              res.statusCode = h.status;
              res.setHeader("content-type", "application/json");
              res.end(JSON.stringify(makeItem("agy", null)));
            });
            return;
          }
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(makeItem("agy", null)));
          return;
        }
        if (req.method === "POST" && req.url === "/api/providers/agy/auth/submit") {
          if (holdSubmit !== null) {
            const h = holdSubmit;
            holdSubmit = null;
            h.entered.resolve();
            void h.release.promise.then(() => {
              res.statusCode = h.status;
              res.setHeader("content-type", "application/json");
              res.end(JSON.stringify(h.body));
            });
            return;
          }
          if (typeof parsedBody?.flowId === "string") submittedFlows.push(parsedBody.flowId);
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(makeItem("agy", null)));
          return;
        }
        res.statusCode = 404;
        res.end();
      });
    });

    try {
      const { baseUrl, deviceId, appPort } = harness;

      const f1 = makeLoopbackFlow("e2e-c1", pCancel1, "st_e2e_c1");
      const f2 = makeLoopbackFlow("e2e-c2", pCancel2, "st_e2e_c2");
      currentFlow = f1;
      await fetch(`${baseUrl}/d/${deviceId}/api/providers/agy/auth/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ methodId: "browser", remoteHint: true }),
      });
      const cancelGate = {
        entered: createDeferred(),
        release: createDeferred(),
        status: 200,
        body: makeItem("agy", { ...f1, phase: "cancelled", authorizeUrl: null }),
      };
      holdCancel = cancelGate;
      const slowCancel = fetch(`${baseUrl}/d/${deviceId}/api/providers/agy/auth/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ flowId: "e2e-c1" }),
      });
      await cancelGate.entered.promise;

      currentFlow = f2;
      await fetch(`${baseUrl}/d/${deviceId}/api/providers/agy/auth/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ methodId: "browser", remoteHint: true }),
      });
      cancelGate.release.resolve();
      expect((await slowCancel).status).toBe(200);
      expect(await sendLoopback(pCancel2, "/auth/callback?code=c2&state=st_e2e_c2")).toEqual({ status: 200 });
      expect(submittedFlows.at(-1)).toBe("e2e-c2");

      for (const resetSpec of [
        { endpoint: "logout", port: pLogout2, flowId: "e2e-lo2", state: "st_lo2", body: {} },
        { endpoint: "api-key", port: pApiKey2, flowId: "e2e-ak2", state: "st_ak2", body: { apiKey: "sk-123" } },
      ] as const) {
        const gate = { entered: createDeferred(), release: createDeferred(), status: 200 };
        if (resetSpec.endpoint === "logout") holdLogout = gate;
        else holdApiKey = gate;
        const slowReset = fetch(`${baseUrl}/d/${deviceId}/api/providers/agy/auth/${resetSpec.endpoint}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(resetSpec.body),
        });
        await gate.entered.promise;

        currentFlow = makeLoopbackFlow(resetSpec.flowId, resetSpec.port, resetSpec.state);
        await fetch(`${baseUrl}/d/${deviceId}/api/providers/agy/auth/start`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ methodId: "browser", remoteHint: true }),
        });
        gate.release.resolve();
        expect((await slowReset).status).toBe(200);
        expect(await sendLoopback(resetSpec.port, `/auth/callback?code=ok&state=${resetSpec.state}`)).toEqual({ status: 200 });
        expect(submittedFlows.at(-1)).toBe(resetSpec.flowId);
      }

      const fSub2 = makeLoopbackFlow("e2e-sub-f2", pSubmit2, "st_e2e_sub2");
      const fSub1Hosted = makeLoopbackFlow("e2e-sub-f1-hosted", pSubmit2, "st_h", {
        authorizeUrl: "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=st_h",
      });
      currentFlow = fSub1Hosted;
      await fetch(`${baseUrl}/d/${deviceId}/api/providers/agy/auth/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ methodId: "browser", remoteHint: true }),
      });
      const start2Gate = { entered: createDeferred(), release: createDeferred(), status: 200, body: makeItem("agy", fSub2) };
      holdStart = start2Gate;
      const start2Req = fetch(`${baseUrl}/d/${deviceId}/api/providers/agy/auth/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ methodId: "browser", remoteHint: true }),
      });
      await start2Gate.entered.promise;

      const submit1Gate = {
        entered: createDeferred(),
        release: createDeferred(),
        status: 200,
        body: makeItem("agy", { ...fSub1Hosted, phase: "cancelled", authorizeUrl: null }),
      };
      holdSubmit = submit1Gate;
      const submit1Req = fetch(`${baseUrl}/d/${deviceId}/api/providers/agy/auth/submit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ flowId: "e2e-sub-f1-hosted", input: "code1" }),
      });
      await submit1Gate.entered.promise;

      start2Gate.release.resolve();
      expect((await start2Req).status).toBe(200);
      submit1Gate.release.resolve();
      expect((await submit1Req).status).toBe(200);
      expect(await sendLoopback(pSubmit2, "/auth/callback?code=ok&state=st_e2e_sub2")).toEqual({ status: 200 });
      expect(submittedFlows.at(-1)).toBe("e2e-sub-f2");

      const fSub2b = makeLoopbackFlow("e2e-sub-f2b", pSubmit2b, "st_e2e_sub2b");
      const start2bGate = { entered: createDeferred(), release: createDeferred(), status: 200, body: makeItem("agy", fSub2b) };
      holdStart = start2bGate;
      const start2bReq = fetch(`${baseUrl}/d/${deviceId}/api/providers/agy/auth/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ methodId: "browser", remoteHint: true }),
      });
      await start2bGate.entered.promise;

      const submitFastGate = {
        entered: createDeferred(),
        release: createDeferred(),
        status: 200,
        body: makeItem("agy", { ...fSub1Hosted, phase: "cancelled", authorizeUrl: null }),
      };
      submitFastGate.release.resolve();
      holdSubmit = submitFastGate;
      expect(
        (
          await fetch(`${baseUrl}/d/${deviceId}/api/providers/agy/auth/submit`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ flowId: "e2e-sub-f1-hosted", input: "code1" }),
          })
        ).status,
      ).toBe(200);

      start2bGate.release.resolve();
      expect((await start2bReq).status).toBe(200);
      expect(await sendLoopback(pSubmit2b, "/auth/callback?code=ok&state=st_e2e_sub2b")).toEqual({ status: 200 });
      expect(submittedFlows.at(-1)).toBe("e2e-sub-f2b");

      currentFlow = makeLoopbackFlow("e2e-chunked-f2", pChunked, "st_chunked");
      await fetch(`${baseUrl}/d/${deviceId}/api/providers/agy/auth/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ methodId: "browser", remoteHint: true }),
      });
      mode = "cancel-404";
      const chunkedRes = await sendChunkedPost(appPort, `/d/${deviceId}/api/providers/agy/auth/cancel`, [
        '{"flow',
        'Id":"e2e-chunked-stale"}',
      ]);
      expect(chunkedRes.status).toBe(404);
      expect(seenCancelBodies.at(-1)).toEqual({ flowId: "e2e-chunked-stale" });
      mode = "";
      expect(await sendLoopback(pChunked, "/auth/callback?code=ok&state=st_chunked")).toEqual({ status: 200 });
      expect(submittedFlows.at(-1)).toBe("e2e-chunked-f2");

      const fOk1 = makeLoopbackFlow("e2e-start-ok1", pStartErr, "st_start_ok1");
      const startOk1Gate = { entered: createDeferred(), release: createDeferred(), status: 200, body: makeItem("agy", fOk1) };
      holdStart = startOk1Gate;
      const startOk1Req = fetch(`${baseUrl}/d/${deviceId}/api/providers/agy/auth/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ methodId: "browser", remoteHint: true }),
      });
      await startOk1Gate.entered.promise;

      const startFail2Gate = {
        entered: createDeferred(),
        release: createDeferred(),
        status: 409,
        body: { error: "Installation is currently in progress" },
      };
      startFail2Gate.release.resolve();
      holdStart = startFail2Gate;
      expect(
        (
          await fetch(`${baseUrl}/d/${deviceId}/api/providers/agy/auth/start`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ methodId: "browser", remoteHint: true }),
          })
        ).status,
      ).toBe(409);

      startOk1Gate.release.resolve();
      expect((await startOk1Req).status).toBe(200);
      expect(await sendLoopback(pStartErr, "/auth/callback?code=ok&state=st_start_ok1")).toEqual({ status: 200 });
      expect(submittedFlows.at(-1)).toBe("e2e-start-ok1");
      const pBig = await allocateFreePort();
      currentFlow = makeLoopbackFlow("e2e-big-keep", pBig, "st_big");
      await fetch(`${baseUrl}/d/${deviceId}/api/providers/agy/auth/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ methodId: "browser", remoteHint: true }),
      });
      mode = "cancel-404";
      const bigPadding = "a".repeat(REMOTE_OAUTH_BRIDGE_INSPECT_MAX_BYTES + 1024);
      const bigRes = await sendChunkedPost(appPort, `/d/${deviceId}/api/providers/agy/auth/cancel`, [
        `{"flowId":"e2e-big-stale","pad":"`,
        bigPadding,
        `"}`,
      ]);
      expect(bigRes.status).toBe(404);
      mode = "";
      expect(await sendLoopback(pBig, "/auth/callback?code=ok&state=st_big")).toEqual({ status: 200 });
      expect(submittedFlows.at(-1)).toBe("e2e-big-keep");
    } finally {
      await harness.close();
    }
  });

  it("real peerRoutes + real ProviderManager: 404 stale cancel, 400 invalid api-key, 404 stale submit, and 200 cancel/logout/api-key all behave cleanly", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "hub-matrix-pm-")));
    tempDirs.push(dir);
    const ports = [
      await allocateFreePort(),
      await allocateFreePort(),
      await allocateFreePort(),
      await allocateFreePort(),
      await allocateFreePort(),
    ];
    let startIdx = 0;
    const forwardedUrls: string[] = [];
    const savedKeys: string[] = [];

    const fakeCli = join(dir, "fake-agy");
    writeFileSync(fakeCli, "#!/bin/sh\necho 1.0.0\n", "utf8");
    chmodSync(fakeCli, 0o755);
    const env: NodeJS.ProcessEnv = { HOME: dir, USERPROFILE: dir, PATH: "", [vendorSpec("agy").cli.envVar]: fakeCli };
    const paths = resolveHubPaths(env, dir, { home: join(dir, "hub") });
    const secrets = createManagedProviderSecrets(paths.providerSecretsFile);
    const runtime = createVendorRuntimeResolver({ paths, userHome: dir, baseEnv: env, platform: "linux", secrets });

    const adapter: VendorSetupAdapter = {
      installRecipe: () => ({ kind: "posix_script", scriptUrl: "https://example.test/install.sh", shell: "bash" }),
      updateRecipe: () => ({ kind: "cli_subcommand", args: ["update"] }),
      async inspectAuth() {
        return {
          accountSummary: null,
          canSignOut: false,
          methods: [
            { id: "browser", kind: "browser_oauth", label: "Browser", manualInput: "code_or_callback" },
            { id: "api_key", kind: "api_key", label: "API Key", placeholder: "sk-..." },
          ],
        };
      },
      async startAuthFlow(_ctx, _req, hooks, signal) {
        const idx = startIdx++;
        const port = ports[idx]!;
        hooks.onAuthorizeUrl(
          `https://accounts.google.com/o/oauth2/auth?redirect_uri=${encodeURIComponent(`http://127.0.0.1:${port}/auth/callback`)}&state=st_pm_${idx}`,
        );
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
      async saveApiKey(_ctx, req) {
        savedKeys.push(req.apiKey);
      },
      async signOut() {},
    };

    const sources = {} as Record<AgentVendor, VendorCatalogSource>;
    for (const v of AGENT_VENDORS) {
      sources[v] = {
        query: async () => (v === "agy" ? { signedIn: false } : null),
        parse: () => bundledModelCatalog(v),
        availabilityOf: () => (v === "agy" ? "signed_out" : "not_installed"),
        installed: () => v === "agy",
      };
    }
    const models = createModelCatalogs({ sources });
    const pm = createProviderManager({
      runtime,
      models,
      adapters: { agy: adapter },
      authStartWaitMs: 500,
      forwardLoopback: async (url) => {
        forwardedUrls.push(url.toString());
      },
    });

    const db = openDatabase(":memory:");
    migrate(db);
    const tokyoDeviceId = randomUUID();
    const tokyoCtx = createUiCtx({
      ledger: {} as never,
      token: "0123456789abcdef0123456789abcdef",
      db,
      uploadsDir: dir,
      sentFilesDir: dir,
      staticDir: dir,
      providers: pm,
    });
    tokyoCtx.app.setErrorHandler((err: unknown, _req, reply) => {
      const e = err as { statusCode?: number; message?: string };
      reply.code(typeof e?.statusCode === "number" ? e.statusCode : 500).send({ error: e?.message ?? String(err) });
    });
    const macPeerId = randomUUID();
    tokyoCtx.app.addHook("onRequest", async (req) => {
      tokyoCtx.contexts.set(req.raw, {
        identity: { kind: "meshDevice", peer: macPeerId as never },
        rule: { sameMachine: false },
      } as never);
    });
    registerCatalogRoutes(tokyoCtx.app, tokyoCtx);
    await tokyoCtx.app.listen({ host: "127.0.0.1", port: 0 });
    const tokyoPort = (tokyoCtx.app.server.address() as AddressInfo).port;

    const agent = new Agent({ keepAlive: false });
    const origCreateConnection = (agent as unknown as { createConnection: Function }).createConnection;
    (agent as unknown as { createConnection: Function }).createConnection = (
      opts: Record<string, unknown>,
      cb?: unknown,
    ) => origCreateConnection.call(agent, { ...opts, host: "127.0.0.1", port: tokyoPort }, cb);

    const macApp = Fastify({ logger: false });
    await macApp.register(peerRoutes, {
      peers: {
        selfId: randomUUID() as never,
        list: () => [],
        target: (id) => (id === tokyoDeviceId ? { name: "Tokyo", agent } : null),
        renameSelf: () => {
          throw new Error("unused");
        },
        receiveRenamed: () => {},
        rename: async () => {
          throw new Error("unused");
        },
        remove: async () => {},
        close: () => {},
      },
      peerOf: () => undefined,
      clientScopeOf: () => "111122223333444455556666",
      sameMachineOf: () => true,
      sessionOf: () => "sess-real-pm",
      isSessionActive: () => true,
      trackSocket: () => {},
    });
    await macApp.listen({ host: "127.0.0.1", port: 0 });
    const baseUrl = `http://127.0.0.1:${(macApp.server.address() as AddressInfo).port}`;

    try {
      const f0 = (await (
        await fetch(`${baseUrl}/d/${tokyoDeviceId}/api/providers/agy/auth/start`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ methodId: "browser", remoteHint: true }),
        })
      ).json()) as ProviderStatusItem;
      const f1 = (await (
        await fetch(`${baseUrl}/d/${tokyoDeviceId}/api/providers/agy/auth/start`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ methodId: "browser", remoteHint: true }),
        })
      ).json()) as ProviderStatusItem;
      expect(await sendLoopback(ports[0]!, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });
      expect(await sendLoopback(ports[1]!, "/favicon.ico")).toEqual({ status: 204 });

      const staleCancel = await fetch(`${baseUrl}/d/${tokyoDeviceId}/api/providers/agy/auth/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ flowId: f0.authFlow!.flowId }),
      });
      expect(staleCancel.status).toBe(404);
      const staleSubmit = await fetch(`${baseUrl}/d/${tokyoDeviceId}/api/providers/agy/auth/submit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ flowId: f0.authFlow!.flowId, input: "stale-code" }),
      });
      expect(staleSubmit.status).toBe(404);

      expect(await sendLoopback(ports[1]!, "/auth/callback?code=real1&state=st_pm_1")).toEqual({ status: 200 });
      expect(forwardedUrls).toContain(`http://127.0.0.1:${ports[1]}/auth/callback?code=real1&state=st_pm_1`);
      expect(f1.authFlow?.flowId).toBeTruthy();

      await fetch(`${baseUrl}/d/${tokyoDeviceId}/api/providers/agy/auth/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ methodId: "browser", remoteHint: true }),
      });
      expect(await sendLoopback(ports[2]!, "/favicon.ico")).toEqual({ status: 204 });
      const badKey = await fetch(`${baseUrl}/d/${tokyoDeviceId}/api/providers/agy/auth/api-key`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ apiKey: "   " }),
      });
      expect(badKey.status).toBe(400);
      expect(await sendLoopback(ports[2]!, "/favicon.ico")).toEqual({ status: 204 });
      const goodKey = await fetch(`${baseUrl}/d/${tokyoDeviceId}/api/providers/agy/auth/api-key`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ apiKey: "sk-valid-key" }),
      });
      expect(goodKey.status).toBe(200);
      expect(savedKeys).toEqual(["sk-valid-key"]);
      expect(await sendLoopback(ports[2]!, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });

      const f3 = (await (
        await fetch(`${baseUrl}/d/${tokyoDeviceId}/api/providers/agy/auth/start`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ methodId: "browser", remoteHint: true }),
        })
      ).json()) as ProviderStatusItem;
      expect(await sendLoopback(ports[3]!, "/favicon.ico")).toEqual({ status: 204 });
      const cancel3 = await fetch(`${baseUrl}/d/${tokyoDeviceId}/api/providers/agy/auth/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ flowId: f3.authFlow!.flowId }),
      });
      expect(cancel3.status).toBe(200);
      expect(await sendLoopback(ports[3]!, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });

      await fetch(`${baseUrl}/d/${tokyoDeviceId}/api/providers/agy/auth/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ methodId: "browser", remoteHint: true }),
      });
      expect(await sendLoopback(ports[4]!, "/favicon.ico")).toEqual({ status: 204 });
      const logout4 = await fetch(`${baseUrl}/d/${tokyoDeviceId}/api/providers/agy/auth/logout`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(logout4.status).toBe(200);
      expect(await sendLoopback(ports[4]!, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });
    } finally {
      await macApp.close();
      agent.destroy();
      await tokyoCtx.app.close();
      await pm.close();
      db.close();
    }
  });
});
