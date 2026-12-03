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
  type ProviderAuthRevision,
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
  type ProviderManager,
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
  authRevision?: ProviderAuthRevision,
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
    ...(authRevision !== undefined ? { authRevision } : {}),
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

function createRealRemotePm(options: {
  dir: string;
  ports: readonly number[];
  authStartWaitMs?: number;
  delayUrlEmit?: () => { promise: Promise<void> } | null;
  onInspectAuth?: () => Promise<void>;
  shouldFailForward?: () => boolean;
  onForward?: (url: string) => void;
  onSaveApiKey?: (apiKey: string) => void;
}) {
  let startIdx = 0;
  const fakeCli = join(options.dir, "fake-agy");
  writeFileSync(fakeCli, "#!/bin/sh\necho 1.0.0\n", "utf8");
  chmodSync(fakeCli, 0o755);
  const env: NodeJS.ProcessEnv = {
    HOME: options.dir,
    USERPROFILE: options.dir,
    PATH: "",
    [vendorSpec("agy").cli.envVar]: fakeCli,
  };
  const paths = resolveHubPaths(env, options.dir, { home: join(options.dir, `hub-${randomUUID().slice(0, 8)}`) });
  const secrets = createManagedProviderSecrets(paths.providerSecretsFile);
  const runtime = createVendorRuntimeResolver({
    paths,
    userHome: options.dir,
    baseEnv: env,
    platform: "linux",
    secrets,
  });

  const adapter: VendorSetupAdapter = {
    installRecipe: () => ({ kind: "posix_script", scriptUrl: "https://example.test/install.sh", shell: "bash" }),
    updateRecipe: () => ({ kind: "cli_subcommand", args: ["update"] }),
    async inspectAuth() {
      if (options.onInspectAuth) await options.onInspectAuth();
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
      const port = options.ports[idx]!;
      const url = `https://accounts.google.com/o/oauth2/auth?redirect_uri=${encodeURIComponent(`http://127.0.0.1:${port}/auth/callback`)}&state=st_pm_${idx}`;
      const delayed = options.delayUrlEmit?.();
      if (delayed) {
        void delayed.promise.then(() => {
          if (!signal.aborted) hooks.onAuthorizeUrl(url);
        });
      } else {
        hooks.onAuthorizeUrl(url);
      }
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
    async saveApiKey(_ctx, req) {
      options.onSaveApiKey?.(req.apiKey);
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
    authStartWaitMs: options.authStartWaitMs ?? 500,
    forwardLoopback: async (url) => {
      if (options.shouldFailForward?.()) throw new Error("forward failed");
      options.onForward?.(url.toString());
    },
  });
  return { pm, models };
}

interface ResponseGate {
  match: (req: IncomingMessage) => boolean;
  entered: Deferred;
  release: Deferred;
}

async function startRealPmProxyHarness(options: {
  pm: ProviderManager;
  dir: string;
}) {
  const db = openDatabase(":memory:");
  migrate(db);
  let activePm = options.pm;
  const tokyoDeviceId = randomUUID();
  const tokyoCtx = createUiCtx({
    ledger: {} as never,
    token: "0123456789abcdef0123456789abcdef",
    db,
    uploadsDir: options.dir,
    sentFilesDir: options.dir,
    staticDir: options.dir,
    providers: {
      getStatus: (opts) => activePm.getStatus(opts),
      install: (v, o) => activePm.install(v, o),
      update: (v, o) => activePm.update(v, o),
      cancelJob: (v, r, o) => activePm.cancelJob(v, r, o),
      installGit: (o) => activePm.installGit(o),
      startAuth: (v, r, o, so) => activePm.startAuth(v, r, o, so),
      submitAuth: (v, r, o) => activePm.submitAuth(v, r, o),
      cancelAuth: (v, r, o) => activePm.cancelAuth(v, r, o),
      saveApiKey: (v, r, o) => activePm.saveApiKey(v, r, o),
      logout: (v, r, o) => activePm.logout(v, r, o),
      close: () => activePm.close(),
    },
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

  const responseGates: ResponseGate[] = [];
  const delayRelay = createServer((req, res) => {
    const gateIdx = responseGates.findIndex((g) => g.match(req));
    const gate = gateIdx >= 0 ? responseGates.splice(gateIdx, 1)[0]! : null;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const upstreamReq = httpRequest(
        {
          hostname: "127.0.0.1",
          port: tokyoPort,
          method: req.method,
          path: req.url,
          headers: req.headers,
          agent: false,
        },
        (upRes) => {
          const outChunks: Buffer[] = [];
          upRes.on("data", (c: Buffer) => outChunks.push(c));
          upRes.once("end", () => {
            const payload = Buffer.concat(outChunks);
            const sendNow = () => {
              res.writeHead(upRes.statusCode ?? 500, upRes.headers);
              res.end(payload);
            };
            if (gate !== null) {
              gate.entered.resolve();
              void gate.release.promise.then(sendNow);
            } else {
              sendNow();
            }
          });
        },
      );
      upstreamReq.on("error", () => {
        res.statusCode = 502;
        res.end();
      });
      if (body.length > 0) upstreamReq.write(body);
      upstreamReq.end();
    });
  });
  await new Promise<void>((resolve) => delayRelay.listen(0, "127.0.0.1", () => resolve()));
  const relayPort = (delayRelay.address() as AddressInfo).port;

  const agent = new Agent({ keepAlive: false });
  const origCreateConnection = (agent as unknown as { createConnection: Function }).createConnection;
  (agent as unknown as { createConnection: Function }).createConnection = (
    opts: Record<string, unknown>,
    cb?: unknown,
  ) => origCreateConnection.call(agent, { ...opts, host: "127.0.0.1", port: relayPort }, cb);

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

  return {
    deviceId: tokyoDeviceId,
    baseUrl,
    swapProviderManager(next: ProviderManager) {
      activePm = next;
    },
    holdNextResponse(match: (req: IncomingMessage) => boolean): { entered: Deferred; release: Deferred } {
      const gate: ResponseGate = { match, entered: createDeferred(), release: createDeferred() };
      responseGates.push(gate);
      return { entered: gate.entered, release: gate.release };
    },
    async close() {
      await macApp.close();
      agent.destroy();
      delayRelay.closeAllConnections?.();
      await new Promise<void>((resolve) => delayRelay.close(() => resolve()));
      await tokyoCtx.app.close();
      db.close();
    },
  };
}

describe("Authoritative authRevision reconciler unit matrix", () => {
  it("eliminates R4-1A, R4-1B, R4-1C, R4-2, and non-2xx disruption via monotonic authRevision", async () => {
    const deviceId = randomUUID();
    const inst = "inst-r4";
    const rev = (seq: number): ProviderAuthRevision => ({ instance: inst, seq });
    const ctx = { deviceId, clientScope: "aaaa00001111000022220001", sessionId: "sess-r4" };
    const forwarded: string[] = [];
    const bridge = createRemoteOAuthLoopbackBridge({
      peers: { target: (id) => (id === deviceId ? { name: "Tokyo", agent: {} as never } : null) },
      forwardSubmit: async (_target, _vendor, _scope, body) => {
        forwarded.push(body.flowId);
        return { ok: true, status: 200 };
      },
    });
    openBridges.push(bridge);

    const pA0 = await allocateFreePort();
    const pA1 = await allocateFreePort();
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      makeItem("agy", makeLoopbackFlow("fA-0", pA0, "st_A0"), rev(2)),
      bridge.beginSync(),
    );
    expect(await sendLoopback(pA0, "/auth/callback?code=c0&state=st_A0")).toEqual({ status: 200 });

    const fA1 = makeLoopbackFlow("fA-1", pA1, "st_A1");
    await bridge.syncFromProviderResponse(ctx, { kind: "status_list" }, listPayload([makeItem("agy", fA1, rev(5))]), bridge.beginSync());
    await bridge.syncFromProviderResponse(ctx, { kind: "auth_action", vendor: "agy", action: "logout" }, makeItem("agy", null, rev(3)), bridge.beginSync());
    await bridge.syncFromProviderResponse(ctx, { kind: "auth_action", vendor: "agy", action: "start" }, makeItem("agy", fA1, rev(5)), bridge.beginSync());
    expect(await sendLoopback(pA1, "/auth/callback?code=c1&state=st_A1")).toEqual({ status: 200 });
    expect(forwarded).toEqual(["fA-0", "fA-1"]);

    const pB1 = await allocateFreePort();
    const fB1 = makeLoopbackFlow("fB-1", pB1, "st_B1");
    await bridge.syncFromProviderResponse(ctx, { kind: "status_list" }, listPayload([makeItem("agy", fB1, rev(8))]), bridge.beginSync());
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      makeItem("agy", { ...fB1, phase: "starting", authorizeUrl: null }, rev(7)),
      bridge.beginSync(),
    );
    await bridge.syncFromProviderResponse(ctx, { kind: "auth_action", vendor: "agy", action: "logout" }, makeItem("agy", null, rev(6)), bridge.beginSync());
    expect(await sendLoopback(pB1, "/auth/callback?code=cB&state=st_B1")).toEqual({ status: 200 });

    let seqBase = 10;
    for (const f1Phase of ["waiting_browser", "starting", "cancelled"] as const) {
      const p1 = await allocateFreePort();
      const p2 = await allocateFreePort();
      const f1 = makeLoopbackFlow(`fC1-${f1Phase}`, p1, `st_c1_${f1Phase}`, f1Phase === "waiting_browser" ? {} : { phase: f1Phase, authorizeUrl: null });
      const f2 = makeLoopbackFlow(`fC2-${f1Phase}`, p2, `st_c2_${f1Phase}`);
      await bridge.syncFromProviderResponse(ctx, { kind: "status_list" }, listPayload([makeItem("agy", f2, rev(seqBase + 2))]), bridge.beginSync());
      await bridge.syncFromProviderResponse(ctx, { kind: "auth_action", vendor: "agy", action: "start" }, makeItem("agy", f1, rev(seqBase)), bridge.beginSync());
      await bridge.syncFromProviderResponse(ctx, { kind: "auth_action", vendor: "agy", action: "start" }, makeItem("agy", f2, rev(seqBase + 2)), bridge.beginSync());
      expect(await sendLoopback(p1, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });
      expect(await sendLoopback(p2, `/auth/callback?code=ok&state=st_c2_${f1Phase}`)).toEqual({ status: 200 });
      seqBase += 5;
    }

    const pD1 = await allocateFreePort();
    const fD1 = makeLoopbackFlow("fD-1", pD1, "st_D1");
    await bridge.syncFromProviderResponse(ctx, { kind: "status_list" }, listPayload([makeItem("claude", null, rev(32))]), bridge.beginSync());
    await bridge.syncFromProviderResponse(ctx, { kind: "status_list" }, listPayload([makeItem("claude", fD1, rev(31))]), bridge.beginSync());
    expect(await sendLoopback(pD1, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });

    const pErr = await allocateFreePort();
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "codex", action: "start" },
      makeItem("codex", makeLoopbackFlow("f-err-keep", pErr, "st_err"), rev(40)),
      bridge.beginSync(),
    );
    for (const status of [400, 403, 404, 409, 500, 502]) {
      for (const action of ["start", "submit", "cancel", "logout", "api-key"] as const) {
        await bridge.syncFromProviderResponse(
          ctx,
          { kind: "auth_action", vendor: "codex", action },
          makeItem("codex", null, rev(99)),
          bridge.beginSync(),
          { status },
        );
      }
      await bridge.syncFromProviderResponse(
        ctx,
        { kind: "status_list" },
        listPayload([makeItem("codex", null, rev(99))]),
        bridge.beginSync(),
        { status },
      );
    }
    expect(await sendLoopback(pErr, "/auth/callback?code=ok&state=st_err")).toEqual({ status: 200 });
  });

  it("preempts in-flight async bind when a higher seq or new instance arrives, and rebinds same port cleanly (Codex 1455)", async () => {
    const deviceId = randomUUID();
    const ctx = { deviceId, clientScope: "aaaa00001111000022220002", sessionId: "sess-async-bind" };
    const gatesByPort = new Map<number, { entered: Deferred; release: Deferred }>();
    const bridge = createRemoteOAuthLoopbackBridge({
      peers: { target: (id) => (id === deviceId ? { name: "Tokyo", agent: {} as never } : null) },
      listenHost: async (host, port, onRequest) => {
        const res = await listenLoopbackHost(host, port, onRequest);
        const gate = gatesByPort.get(port);
        if (gate) {
          gatesByPort.delete(port);
          gate.entered.resolve();
          await gate.release.promise;
        }
        return res;
      },
      forwardSubmit: async () => ({ ok: true, status: 200 }),
    });
    openBridges.push(bridge);

    const p1 = await allocateFreePort();
    const g1 = { entered: createDeferred(), release: createDeferred() };
    gatesByPort.set(p1, g1);
    const bind1 = bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      makeItem("agy", makeLoopbackFlow("f-ab-1", p1, "st_ab1"), { instance: "i1", seq: 2 }),
      bridge.beginSync(),
    );
    await g1.entered.promise;
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "cancel" },
      makeItem("agy", null, { instance: "i1", seq: 3 }),
      bridge.beginSync(),
    );
    g1.release.resolve();
    await bind1;
    expect(bridge.activeCount()).toBe(0);
    expect(await sendLoopback(p1, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });

    const p2Old = await allocateFreePort();
    const p2New = await allocateFreePort();
    const g2 = { entered: createDeferred(), release: createDeferred() };
    gatesByPort.set(p2Old, g2);
    const bindOld = bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      makeItem("agy", makeLoopbackFlow("f-ab-2old", p2Old, "st_ab2o"), { instance: "i1", seq: 4 }),
      bridge.beginSync(),
    );
    await g2.entered.promise;
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      makeItem("agy", makeLoopbackFlow("f-ab-2new", p2New, "st_ab2n"), { instance: "i1", seq: 5 }),
      bridge.beginSync(),
    );
    g2.release.resolve();
    await bindOld;
    expect(await sendLoopback(p2Old, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });
    expect(await sendLoopback(p2New, "/auth/callback?code=ok&state=st_ab2n")).toEqual({ status: 200 });

    const pSame = await allocateFreePort();
    const g3 = { entered: createDeferred(), release: createDeferred() };
    gatesByPort.set(pSame, g3);
    const bindSameOld = bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "codex", action: "start" },
      makeItem("codex", makeLoopbackFlow("f-same-old", pSame, "st_same_old"), { instance: "i1", seq: 6 }),
      bridge.beginSync(),
    );
    await g3.entered.promise;
    const bindSameNew = bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "codex", action: "start" },
      makeItem("codex", makeLoopbackFlow("f-same-new", pSame, "st_same_new"), { instance: "i1", seq: 7 }),
      bridge.beginSync(),
    );
    g3.release.resolve();
    await Promise.all([bindSameOld, bindSameNew]);
    expect(await sendLoopback(pSame, "/auth/callback?code=ok&state=st_same_old")).toEqual({ status: 400 });
    expect(await sendLoopback(pSame, "/auth/callback?code=ok&state=st_same_new")).toEqual({ status: 200 });

    const pInst = await allocateFreePort();
    const g4 = { entered: createDeferred(), release: createDeferred() };
    gatesByPort.set(pInst, g4);
    const bindI1 = bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "claude", action: "start" },
      makeItem("claude", makeLoopbackFlow("f-inst-i1", pInst, "st_ii1"), { instance: "i1", seq: 8 }),
      bridge.beginSync(),
    );
    await g4.entered.promise;
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "logout" },
      makeItem("agy", null, { instance: "i2", seq: 1 }),
      bridge.beginSync(),
    );
    g4.release.resolve();
    await bindI1;
    expect(bridge.activeCount()).toBe(0);
    expect(await sendLoopback(pInst, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });
  });

  it("handles remote instance switches, retired instances, surgical forward aborts, unforwarded rebinds, s.listening guard, Plane 1, and legacy fallback", async () => {
    const deviceId = randomUUID();
    const ctx = { deviceId, clientScope: "aaaa00001111000022220003", sessionId: "sess-misc" };
    const forwardGates = new Map<string, { entered: Deferred; release: Deferred; aborted: boolean }>();
    const bridge = createRemoteOAuthLoopbackBridge({
      peers: { target: (id) => (id === deviceId ? { name: "Tokyo", agent: {} as never } : null) },
      forwardSubmit: async (_target, _vendor, _scope, body, signal) => {
        const gate = forwardGates.get(body.flowId);
        if (gate) {
          gate.entered.resolve();
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              gate.aborted = true;
              reject(new Error("aborted"));
            };
            signal.addEventListener("abort", onAbort, { once: true });
            void gate.release.promise.then(() => {
              signal.removeEventListener("abort", onAbort);
              resolve();
            });
          });
        }
        return { ok: true, status: 200 };
      },
    });
    openBridges.push(bridge);

    const pOldAgy = await allocateFreePort();
    const pOldClaude = await allocateFreePort();
    const pNewAgy = await allocateFreePort();
    const pDelayedI1 = await allocateFreePort();
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      makeItem("agy", makeLoopbackFlow("f-i1-agy", pOldAgy, "st_i1a"), { instance: "inst-1", seq: 50 }),
      bridge.beginSync(),
    );
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "claude", action: "start" },
      makeItem("claude", makeLoopbackFlow("f-i1-claude", pOldClaude, "st_i1c"), { instance: "inst-1", seq: 51 }),
      bridge.beginSync(),
    );
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      makeItem("agy", makeLoopbackFlow("f-i2-agy", pNewAgy, "st_i2a"), { instance: "inst-2", seq: 1 }),
      bridge.beginSync(),
    );
    expect(await sendLoopback(pOldAgy, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });
    expect(await sendLoopback(pOldClaude, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "claude", action: "start" },
      makeItem("claude", makeLoopbackFlow("f-i1-late", pDelayedI1, "st_i1l"), { instance: "inst-1", seq: 99 }),
      bridge.beginSync(),
    );
    expect(await sendLoopback(pDelayedI1, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });
    expect(await sendLoopback(pNewAgy, "/auth/callback?code=ok&state=st_i2a")).toEqual({ status: 200 });

    const pRebind = await allocateFreePort();
    const fRebind = makeLoopbackFlow("f-rebind", pRebind, "st_rb");
    await bridge.syncFromProviderResponse(ctx, { kind: "auth_action", vendor: "agy", action: "start" }, makeItem("agy", fRebind, { instance: "inst-2", seq: 2 }), bridge.beginSync());
    await bridge.syncFromProviderResponse(ctx, { kind: "status_list" }, listPayload([makeItem("agy", { ...fRebind, phase: "verifying", authorizeUrl: null }, { instance: "inst-2", seq: 3 })]), bridge.beginSync());
    expect(await sendLoopback(pRebind, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });
    await bridge.syncFromProviderResponse(ctx, { kind: "status_list" }, listPayload([makeItem("agy", fRebind, { instance: "inst-2", seq: 4 })]), bridge.beginSync());
    expect(await sendLoopback(pRebind, "/auth/callback?code=ok&state=st_rb")).toEqual({ status: 200 });

    const pFwd = await allocateFreePort();
    const fFwd = makeLoopbackFlow("f-fwd", pFwd, "st_fwd");
    await bridge.syncFromProviderResponse(ctx, { kind: "auth_action", vendor: "deepseek", action: "start" }, makeItem("deepseek", fFwd, { instance: "inst-2", seq: 10 }), bridge.beginSync());
    const fwdGate = { entered: createDeferred(), release: createDeferred(), aborted: false };
    forwardGates.set("f-fwd", fwdGate);
    const cbReq = sendLoopback(pFwd, "/auth/callback?code=c&state=st_fwd");
    await fwdGate.entered.promise;

    await bridge.syncFromProviderResponse(ctx, { kind: "status_list" }, listPayload([makeItem("deepseek", { ...fFwd, phase: "verifying", authorizeUrl: null }, { instance: "inst-2", seq: 11 })]), bridge.beginSync());
    await bridge.syncFromProviderResponse(ctx, { kind: "auth_action", vendor: "deepseek", action: "logout" }, makeItem("deepseek", null, { instance: "inst-2", seq: 9 }), bridge.beginSync());
    expect(fwdGate.aborted).toBe(false);

    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "deepseek", action: "cancel" },
      makeItem("deepseek", { ...fFwd, phase: "cancelled", authorizeUrl: null }, { instance: "inst-2", seq: 12 }),
      bridge.beginSync(),
    );
    await cbReq;
    expect(fwdGate.aborted).toBe(true);

    const pLeg1 = await allocateFreePort();
    const fLeg1 = makeLoopbackFlow("f-leg-1", pLeg1, "st_leg1");
    await bridge.syncFromProviderResponse(ctx, { kind: "auth_action", vendor: "pi", action: "start" }, makeItem("pi", fLeg1), bridge.beginSync());
    await bridge.syncFromProviderResponse(ctx, { kind: "auth_action", vendor: "pi", action: "cancel" }, makeItem("pi", makeLoopbackFlow("f-leg-other", pLeg1, "st_other", { phase: "cancelled", authorizeUrl: null })), bridge.beginSync());
    await bridge.syncFromProviderResponse(ctx, { kind: "status_list" }, listPayload([makeItem("pi", { ...fLeg1, phase: "starting", authorizeUrl: null })]), bridge.beginSync());
    expect(await sendLoopback(pLeg1, "/favicon.ico")).toEqual({ status: 204 });
    await bridge.syncFromProviderResponse(ctx, { kind: "auth_action", vendor: "pi", action: "logout" }, makeItem("pi", null), bridge.beginSync());
    expect(await sendLoopback(pLeg1, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });
    await bridge.syncFromProviderResponse(ctx, { kind: "auth_action", vendor: "pi", action: "start" }, makeItem("pi", fLeg1), bridge.beginSync());
    expect(await sendLoopback(pLeg1, "/auth/callback?code=ok&state=st_leg1")).toEqual({ status: 200 });
    await bridge.syncFromProviderResponse(ctx, { kind: "status_list" }, listPayload([makeItem("pi", fLeg1)]), bridge.beginSync());
    expect(await sendLoopback(pLeg1, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });
  });

  it("closeBridgeSync skips closingServers tracking when server.listening is already false and Plane 1 preempts all operations", async () => {
    const deviceId = randomUUID();
    const port = await allocateFreePort();
    let capturedServer: Server | null = null;
    let closeListenersAddedAfterStop = 0;
    const ctx = { deviceId, clientScope: "aaaa00001111000022220006", sessionId: "sess-nit" };
    let sessionAlive = true;
    let peerTrusted = true;

    const bridge = createRemoteOAuthLoopbackBridge({
      peers: { target: (id) => (id === deviceId && peerTrusted ? { name: "Tokyo", agent: {} as never } : null) },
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
      makeItem("agy", makeLoopbackFlow("f-nit", port, "st_nit"), { instance: "i-nit", seq: 1 }),
      bridge.beginSync(),
    );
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

    sessionAlive = true;
    const pP1 = await allocateFreePort();
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      makeItem("agy", makeLoopbackFlow("f-p1", pP1, "st_p1"), { instance: "i-nit", seq: 2 }),
      bridge.beginSync(),
    );
    expect(await sendLoopback(pP1, "/favicon.ico")).toEqual({ status: 204 });
    peerTrusted = false;
    await bridge.pruneUntrustedDevices();
    expect(bridge.activeCount()).toBe(0);
    expect(await sendLoopback(pP1, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });
  });
});

describe("Real ProviderManager + registerCatalogRoutes + peerRoutes + proxyHttp E2E matrix", () => {
  it("handles R4-1A, R4-1B, R4-1C, R4-2, R4-3 (oversized cancel body), remote PM restart, failed submit rebind, and 4xx/200 lifecycle end-to-end", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "hub-e2e-authrev-")));
    tempDirs.push(dir);
    const ports: number[] = [];
    for (let i = 0; i < 12; i++) ports.push(await allocateFreePort());

    const forwardedUrls: string[] = [];
    const savedKeys: string[] = [];
    let nextUrlGate: Deferred | null = null;
    let holdNextInspect: { entered: Deferred; release: Deferred } | null = null;
    let failNextForward = false;

    const pm1Bundle = createRealRemotePm({
      dir,
      ports,
      authStartWaitMs: 200,
      delayUrlEmit: () => {
        const g = nextUrlGate;
        nextUrlGate = null;
        return g ? { promise: g.promise } : null;
      },
      onInspectAuth: async () => {
        if (holdNextInspect !== null) {
          const g = holdNextInspect;
          holdNextInspect = null;
          g.entered.resolve();
          await g.release.promise;
        }
      },
      shouldFailForward: () => {
        if (!failNextForward) return false;
        failNextForward = false;
        return true;
      },
      onForward: (url) => forwardedUrls.push(url),
      onSaveApiKey: (k) => savedKeys.push(k),
    });

    const harness = await startRealPmProxyHarness({ pm: pm1Bundle.pm, dir });
    const { baseUrl, deviceId } = harness;
    const post = (path: string, body: unknown) =>
      fetch(`${baseUrl}/d/${deviceId}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    try {
      const f0 = (await (await post("/api/providers/agy/auth/start", { methodId: "browser", remoteHint: true })).json()) as ProviderStatusItem;
      expect(f0.authRevision).toBeDefined();
      expect(await sendLoopback(ports[0]!, "/auth/callback?code=r41a0&state=st_pm_0")).toEqual({ status: 200 });

      const logoutGate = harness.holdNextResponse((req) => req.method === "POST" && req.url === "/api/providers/agy/auth/logout");
      const logoutReq = post("/api/providers/agy/auth/logout", {});
      await logoutGate.entered.promise;

      const start1Gate = harness.holdNextResponse((req) => req.method === "POST" && req.url === "/api/providers/agy/auth/start");
      const start1Req = post("/api/providers/agy/auth/start", { methodId: "browser", remoteHint: true });
      await start1Gate.entered.promise;

      await fetch(`${baseUrl}/d/${deviceId}/api/providers`);
      expect(await sendLoopback(ports[1]!, "/favicon.ico")).toEqual({ status: 204 });

      logoutGate.release.resolve();
      expect((await logoutReq).status).toBe(200);
      start1Gate.release.resolve();
      expect((await start1Req).status).toBe(200);
      expect(await sendLoopback(ports[1]!, "/auth/callback?code=r41a1&state=st_pm_1")).toEqual({ status: 200 });
      expect(forwardedUrls).toContain(`http://127.0.0.1:${ports[1]}/auth/callback?code=r41a1&state=st_pm_1`);

      const logoutGateB = harness.holdNextResponse((req) => req.method === "POST" && req.url === "/api/providers/agy/auth/logout");
      const logoutReqB = post("/api/providers/agy/auth/logout", {});
      await logoutGateB.entered.promise;

      const emitB = createDeferred();
      nextUrlGate = emitB;
      const startGateB = harness.holdNextResponse((req) => req.method === "POST" && req.url === "/api/providers/agy/auth/start");
      const startReqB = post("/api/providers/agy/auth/start", { methodId: "browser", remoteHint: true });
      await startGateB.entered.promise;

      emitB.resolve();
      await fetch(`${baseUrl}/d/${deviceId}/api/providers`);
      expect(await sendLoopback(ports[2]!, "/favicon.ico")).toEqual({ status: 204 });

      startGateB.release.resolve();
      const startResB = (await (await startReqB).json()) as ProviderStatusItem;
      expect(startResB.authFlow?.phase).toBe("starting");
      logoutGateB.release.resolve();
      expect((await logoutReqB).status).toBe(200);
      expect(await sendLoopback(ports[2]!, "/auth/callback?code=r41b&state=st_pm_2")).toEqual({ status: 200 });

      const start3Gate = harness.holdNextResponse((req) => req.method === "POST" && req.url === "/api/providers/agy/auth/start");
      const start3Req = post("/api/providers/agy/auth/start", { methodId: "browser", remoteHint: true });
      await start3Gate.entered.promise;

      const start4Gate = harness.holdNextResponse((req) => req.method === "POST" && req.url === "/api/providers/agy/auth/start");
      const start4Req = post("/api/providers/agy/auth/start", { methodId: "browser", remoteHint: true });
      await start4Gate.entered.promise;

      await fetch(`${baseUrl}/d/${deviceId}/api/providers`);
      expect(await sendLoopback(ports[4]!, "/favicon.ico")).toEqual({ status: 204 });

      start3Gate.release.resolve();
      expect((await start3Req).status).toBe(200);
      start4Gate.release.resolve();
      expect((await start4Req).status).toBe(200);
      expect(await sendLoopback(ports[3]!, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });
      expect(await sendLoopback(ports[4]!, "/auth/callback?code=r41c&state=st_pm_4")).toEqual({ status: 200 });

      const emitR42 = createDeferred();
      nextUrlGate = emitR42;
      const startR42 = (await (await post("/api/providers/agy/auth/start", { methodId: "browser", remoteHint: true })).json()) as ProviderStatusItem;
      expect(startR42.authFlow?.phase).toBe("starting");
      expect(await sendLoopback(ports[5]!, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });

      emitR42.resolve();
      const oldGetGate = harness.holdNextResponse((req) => req.method === "GET" && req.url === "/api/providers");
      const oldGetReq = fetch(`${baseUrl}/d/${deviceId}/api/providers`);
      await oldGetGate.entered.promise;

      expect((await post("/api/providers/agy/auth/logout", {})).status).toBe(200);
      expect((await fetch(`${baseUrl}/d/${deviceId}/api/providers`)).status).toBe(200);

      oldGetGate.release.resolve();
      expect((await oldGetReq).status).toBe(200);
      expect(await sendLoopback(ports[5]!, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });

      const f6 = (await (await post("/api/providers/agy/auth/start", { methodId: "browser", remoteHint: true })).json()) as ProviderStatusItem;
      holdNextInspect = { entered: createDeferred(), release: createDeferred() };
      const inspectGate = holdNextInspect;
      const paddedCancelBody = " ".repeat(REMOTE_OAUTH_BRIDGE_INSPECT_MAX_BYTES + 64) + JSON.stringify({ flowId: f6.authFlow!.flowId });
      const cancelReq = fetch(`${baseUrl}/d/${deviceId}/api/providers/agy/auth/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: paddedCancelBody,
      });
      await inspectGate.entered.promise;

      const f7 = (await (await post("/api/providers/agy/auth/start", { methodId: "browser", remoteHint: true })).json()) as ProviderStatusItem;
      expect(await sendLoopback(ports[7]!, "/favicon.ico")).toEqual({ status: 204 });

      inspectGate.release.resolve();
      const cancelRes = await cancelReq;
      expect(cancelRes.status).toBe(200);
      const cancelBody = (await cancelRes.json()) as ProviderStatusItem;
      expect(cancelBody.authFlow?.flowId).toBe(f7.authFlow?.flowId);
      expect(cancelBody.authRevision).toEqual(f7.authRevision);
      expect(await sendLoopback(ports[7]!, "/auth/callback?code=r43&state=st_pm_7")).toEqual({ status: 200 });

      const f8 = (await (await post("/api/providers/agy/auth/start", { methodId: "browser", remoteHint: true })).json()) as ProviderStatusItem;
      expect(await sendLoopback(ports[8]!, "/favicon.ico")).toEqual({ status: 204 });
      expect((await post("/api/providers/agy/auth/cancel", { flowId: f6.authFlow!.flowId })).status).toBe(404);
      expect((await post("/api/providers/agy/auth/submit", { flowId: f6.authFlow!.flowId, input: "bad" })).status).toBe(404);
      expect((await post("/api/providers/agy/auth/api-key", { apiKey: "   " })).status).toBe(400);
      failNextForward = true;
      expect(
        (
          await post("/api/providers/agy/auth/submit", {
            flowId: f8.authFlow!.flowId,
            input: `http://127.0.0.1:${ports[8]}/auth/callback?code=retry&state=st_pm_8`,
          })
        ).status,
      ).toBe(400);
      expect((await fetch(`${baseUrl}/d/${deviceId}/api/providers`)).status).toBe(200);
      expect(await sendLoopback(ports[8]!, "/favicon.ico")).toEqual({ status: 204 });
      expect((await post("/api/providers/agy/auth/api-key", { apiKey: "sk-real-key" })).status).toBe(200);
      expect(savedKeys).toEqual(["sk-real-key"]);
      expect(await sendLoopback(ports[8]!, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });

      const fOldInst = (await (await post("/api/providers/agy/auth/start", { methodId: "browser", remoteHint: true })).json()) as ProviderStatusItem;
      expect(await sendLoopback(ports[9]!, "/favicon.ico")).toEqual({ status: 204 });
      const oldInstGetGate = harness.holdNextResponse((req) => req.method === "GET" && req.url === "/api/providers");
      const oldInstGetReq = fetch(`${baseUrl}/d/${deviceId}/api/providers`);
      await oldInstGetGate.entered.promise;

      const pm2Bundle = createRealRemotePm({
        dir,
        ports: [ports[10]!, ports[11]!],
        authStartWaitMs: 200,
        onForward: (url) => forwardedUrls.push(url),
      });
      try {
        harness.swapProviderManager(pm2Bundle.pm);
        const fNewInst = (await (await post("/api/providers/agy/auth/start", { methodId: "browser", remoteHint: true })).json()) as ProviderStatusItem;
        expect(fNewInst.authRevision!.instance).not.toBe(fOldInst.authRevision!.instance);
        expect(fNewInst.authRevision!.seq).toBeLessThan(fOldInst.authRevision!.seq);
        expect(await sendLoopback(ports[9]!, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });
        expect(await sendLoopback(ports[10]!, "/favicon.ico")).toEqual({ status: 204 });

        oldInstGetGate.release.resolve();
        expect((await oldInstGetReq).status).toBe(200);
        expect(await sendLoopback(ports[9]!, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });
        expect(await sendLoopback(ports[10]!, "/auth/callback?code=newinst&state=st_pm_0")).toEqual({ status: 200 });
      } finally {
        await pm2Bundle.pm.close();
        await pm2Bundle.models.close();
      }
    } finally {
      await harness.close();
      await pm1Bundle.pm.close();
      await pm1Bundle.models.close();
    }
  });

  it("legacy remote peer without authRevision still bridges one-shot callbacks and never blacklists unforwarded flows", async () => {
    const port = await allocateFreePort();
    const submitted: string[] = [];
    const flow = makeLoopbackFlow("legacy-e2e-1", port, "st_leg_e2e");
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.method === "POST" && req.url === "/api/providers/agy/auth/start") {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(makeItem("agy", flow)));
          return;
        }
        if (req.method === "POST" && req.url === "/api/providers/agy/auth/cancel") {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(makeItem("agy", makeLoopbackFlow("legacy-other", port, "st_other", { phase: "cancelled", authorizeUrl: null }))));
          return;
        }
        if (req.method === "POST" && req.url === "/api/providers/agy/auth/submit") {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { flowId: string };
          submitted.push(body.flowId);
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(makeItem("agy", null)));
          return;
        }
        if (req.method === "GET" && req.url === "/api/providers") {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(listPayload([makeItem("agy", flow)])));
          return;
        }
        res.statusCode = 404;
        res.end();
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const upPort = (upstream.address() as AddressInfo).port;
    const deviceId = randomUUID();
    const agent = new Agent({ keepAlive: false });
    const origCreateConnection = (agent as unknown as { createConnection: Function }).createConnection;
    (agent as unknown as { createConnection: Function }).createConnection = (opts: Record<string, unknown>, cb?: unknown) =>
      origCreateConnection.call(agent, { ...opts, host: "127.0.0.1", port: upPort }, cb);

    const app = Fastify({ logger: false });
    await app.register(peerRoutes, {
      peers: {
        selfId: randomUUID() as never,
        list: () => [],
        target: (id) => (id === deviceId ? { name: "LegacyTokyo", agent } : null),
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
      sessionOf: () => "sess-legacy",
      isSessionActive: () => true,
      trackSocket: () => {},
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;

    try {
      expect(
        (
          await fetch(`${baseUrl}/d/${deviceId}/api/providers/agy/auth/start`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ methodId: "browser", remoteHint: true }),
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(`${baseUrl}/d/${deviceId}/api/providers/agy/auth/cancel`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ flowId: "legacy-other" }),
          })
        ).status,
      ).toBe(200);
      expect(await sendLoopback(port, "/auth/callback?code=leg_ok&state=st_leg_e2e")).toEqual({ status: 200 });
      expect(submitted).toEqual(["legacy-e2e-1"]);
      expect((await fetch(`${baseUrl}/d/${deviceId}/api/providers`)).status).toBe(200);
      expect(await sendLoopback(port, "/favicon.ico")).toMatchObject({ errorCode: "ECONNREFUSED" });
    } finally {
      await app.close();
      agent.destroy();
      upstream.closeAllConnections?.();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});
