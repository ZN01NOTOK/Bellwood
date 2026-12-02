import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENT_VENDORS,
  API_PATHS,
  bundledModelCatalog,
  MAX_REMOTE_OAUTH_BRIDGES,
  PEER_CLIENT_SCOPE_HEADER,
  PEER_LOOPBACK_BRIDGE_HEADER,
  vendorSpec,
  type AgentVendor,
  type ProviderStatusItem,
  type ProvidersStatusResponse,
} from "../../shared/index.ts";
import { resolveHubPaths } from "../../shared/paths.ts";
import type { VendorSetupAdapter } from "../../vendors/daemon-types.ts";
import { parseLoopbackCallbackTarget } from "../../vendors/_common/setup/loopback-callback.ts";
import { createModelCatalogs, type VendorCatalogSource } from "../driver/model-catalog.ts";
import { approveNode, loginNode, startTestMeshNode, startTestRelay, waitFor } from "../mesh/test-helpers.ts";
import {
  createManagedProviderSecrets,
  createProviderManager,
  createVendorRuntimeResolver,
  type ProviderManager,
} from "../provider-manager/index.ts";
import {
  createRemoteOAuthLoopbackBridge,
  parseProviderProxyRoute,
  type RemoteOAuthLoopbackBridge,
} from "./oauth-loopback-bridge.ts";
import { startTestDevice } from "./test-helpers.ts";

const openServers: Server[] = [];
const openBridges: RemoteOAuthLoopbackBridge[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const b of openBridges.splice(0)) await b.close();
  await Promise.all(
    openServers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections?.();
          s.close(() => resolve());
        }),
    ),
  );
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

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

async function occupyPort(host: "127.0.0.1" | "::1", port: number): Promise<Server> {
  const srv = createServer((_req, res) => {
    res.statusCode = 200;
    res.end("occupied");
  });
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(host === "::1" ? { host, port, ipv6Only: true } : { host, port }, () => resolve());
  });
  openServers.push(srv);
  return srv;
}

async function supportsIpv6Loopback(): Promise<boolean> {
  const srv = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen({ host: "::1", port: 0, ipv6Only: true }, () => resolve());
    });
    return true;
  } catch {
    return false;
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}

interface RawHttpResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function sendRawLoopback(
  host: "127.0.0.1" | "::1",
  port: number,
  path: string,
  options: { method?: string; hostHeader?: string } = {},
): Promise<RawHttpResult> {
  const callerError = new Error(`sendRawLoopback(${host}:${port}${path}) failed`);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: host,
        port,
        method: options.method ?? "GET",
        path,
        agent: false,
        headers: {
          host: options.hostHeader ?? (host === "::1" ? `[::1]:${port}` : `127.0.0.1:${port}`),
          connection: "close",
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.once("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.once("error", (err) => {
      callerError.message = `${callerError.message}: ${err.message}`;
      reject(callerError);
    });
    req.end();
  });
}

async function waitForAsync(check: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`waitForAsync timed out after ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function expectPortClosed(host: "127.0.0.1" | "::1", port: number): Promise<void> {
  await expect(sendRawLoopback(host, port, "/")).rejects.toThrow();
}

function makeProviderItem(overrides: Partial<ProviderStatusItem> = {}): ProviderStatusItem {
  return {
    vendor: "agy",
    label: "Antigravity",
    installed: true,
    version: "1.0.0",
    availability: "signed_out",
    accountSummary: null,
    canInstall: false,
    canUpdate: true,
    canSignOut: false,
    authMethods: [],
    job: null,
    authFlow: null,
    ...overrides,
  };
}

function makeLoopbackAuthorizeUrl(
  host: "127.0.0.1" | "localhost",
  port: number,
  pathname = "/auth/callback",
  state: string | null = "st_bridge_123",
): string {
  const redirect = `http://${host}:${port}${pathname}`;
  const statePart = state === null ? "" : `&state=${encodeURIComponent(state)}`;
  return `https://accounts.example.test/oauth/authorize?client_id=test&redirect_uri=${encodeURIComponent(redirect)}${statePart}`;
}

function createFakeRemoteProviderManager(options: {
  authorizeHost?: "127.0.0.1" | "localhost";
  authorizePort: number;
  authorizePath?: string;
  state?: string;
  delayAuthorizeMs?: number;
  vendor?: AgentVendor;
}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "hub-remote-pm-")));
  tempDirs.push(dir);
  const vendor = options.vendor ?? "agy";
  const fakeCli = join(dir, `fake-${vendor}`);
  writeFileSync(fakeCli, "#!/bin/sh\necho 1.0.0\n", "utf8");
  chmodSync(fakeCli, 0o755);

  const env: NodeJS.ProcessEnv = {
    HOME: dir,
    USERPROFILE: dir,
    PATH: "",
    [vendorSpec(vendor).cli.envVar]: fakeCli,
  };
  const paths = resolveHubPaths(env, dir, { home: join(dir, "hub") });
  const secrets = createManagedProviderSecrets(paths.providerSecretsFile);
  const runtime = createVendorRuntimeResolver({
    paths,
    userHome: dir,
    baseEnv: env,
    platform: "linux",
    secrets,
  });

  let signedIn = false;
  const seenInputs: Array<{ remoteHint?: boolean; loopbackBridge?: boolean }> = [];
  const forwardedUrls: string[] = [];
  let releaseFlow!: () => void;
  let failFlow: ((err: Error) => void) | null = null;

  const adapter: VendorSetupAdapter = {
    installRecipe: () => ({ kind: "posix_script", scriptUrl: "https://example.test/install.sh", shell: "bash" }),
    updateRecipe: () => ({ kind: "cli_subcommand", args: ["update"] }),
    async inspectAuth() {
      return {
        accountSummary: signedIn ? "alice@example.test" : null,
        canSignOut: signedIn,
        methods: [
          {
            id: "browser",
            kind: "browser_oauth",
            label: "Browser",
            manualInput: "code_or_callback",
          },
        ],
      };
    },
    async startAuthFlow(_ctx, input, hooks, signal) {
      seenInputs.push({ remoteHint: input.remoteHint, loopbackBridge: input.loopbackBridge });
      const emit = () => {
        const url = makeLoopbackAuthorizeUrl(
          options.authorizeHost ?? "localhost",
          options.authorizePort,
          options.authorizePath ?? "/auth/callback",
          options.state ?? "st_remote_1",
        );
        hooks.onAuthorizeUrl(url);
      };
      if (options.delayAuthorizeMs && options.delayAuthorizeMs > 0) {
        setTimeout(() => {
          if (!signal.aborted) emit();
        }, options.delayAuthorizeMs);
      } else {
        emit();
      }
      await new Promise<void>((resolve, reject) => {
        releaseFlow = () => {
          signedIn = true;
          resolve();
        };
        failFlow = (err) => reject(err);
        signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
      });
    },
    async signOut() {
      signedIn = false;
    },
  };

  const sources = {} as Record<AgentVendor, VendorCatalogSource>;
  for (const v of AGENT_VENDORS) {
    sources[v] = {
      query: async () => (v === vendor ? { signedIn } : null),
      parse: () => bundledModelCatalog(v),
      availabilityOf: () => (v === vendor ? (signedIn ? "available" : "signed_out") : "not_installed"),
      installed: () => v === vendor,
    };
  }

  const models = createModelCatalogs({ sources });
  const manager: ProviderManager = createProviderManager({
    runtime,
    models,
    adapters: { [vendor]: adapter },
    authStartWaitMs: options.delayAuthorizeMs ? 10 : 500,
    forwardLoopback: async (url) => {
      forwardedUrls.push(url.toString());
      releaseFlow();
    },
  });

  return {
    manager,
    seenInputs,
    forwardedUrls,
    isSignedIn: () => signedIn,
    abortFlow: () => failFlow?.(new Error("aborted by test")),
  };
}

describe("parseProviderProxyRoute and parseLoopbackCallbackTarget", () => {
  it("recognizes GET /api/providers and POST vendor auth actions and rejects wrong methods or unrelated routes", () => {
    expect(parseProviderProxyRoute("GET", "/api/providers")).toEqual({ kind: "status_list" });
    expect(parseProviderProxyRoute("GET", "/api/providers?refresh=1")).toEqual({ kind: "status_list" });
    expect(parseProviderProxyRoute("POST", "/api/providers")).toBeNull();
    expect(parseProviderProxyRoute("POST", "/api/providers/agy/auth/start")).toEqual({
      kind: "auth_action",
      vendor: "agy",
      action: "start",
    });
    expect(parseProviderProxyRoute("POST", "/api/providers/codex/auth/cancel")).toEqual({
      kind: "auth_action",
      vendor: "codex",
      action: "cancel",
    });
    expect(parseProviderProxyRoute("POST", "/api/providers/claude/auth/logout")).toEqual({
      kind: "auth_action",
      vendor: "claude",
      action: "logout",
    });
    expect(parseProviderProxyRoute("GET", "/api/providers/agy/auth/cancel")).toBeNull();
    expect(parseProviderProxyRoute("GET", "/api/providers/agy/auth/start")).toBeNull();
    expect(parseProviderProxyRoute("POST", "/api/providers/unknown/auth/start")).toBeNull();
    expect(parseProviderProxyRoute("GET", "/api/state")).toBeNull();
    expect(parseProviderProxyRoute("POST", "/api/providers/agy/install")).toBeNull();
  });

  it("extracts loopback hostname, port, path, and state accurately", () => {
    expect(parseLoopbackCallbackTarget(makeLoopbackAuthorizeUrl("localhost", 1455, "/auth/callback", "st_1"))).toEqual({
      hostname: "localhost",
      port: 1455,
      pathname: "/auth/callback",
      expectedState: "st_1",
    });
    expect(parseLoopbackCallbackTarget(makeLoopbackAuthorizeUrl("127.0.0.1", 51234, "/oauth/callback", "st_2"))).toEqual({
      hostname: "127.0.0.1",
      port: 51234,
      pathname: "/oauth/callback",
      expectedState: "st_2",
    });
    expect(
      parseLoopbackCallbackTarget("https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=s"),
    ).toBeNull();
    expect(parseLoopbackCallbackTarget("https://accounts.example.test/auth?redirect_uri=http%3A%2F%2F127.0.0.1%2Fcb&state=s")).toBeNull();
  });
});

describe("RemoteOAuthLoopbackBridge unit behavior", () => {
  it("binds 127.0.0.1 and [::1] for localhost, ignores /favicon.ico and invalid probes, validates pathname+state+code, closes immediately (one-shot), and returns clean headers", async () => {
    const port = await allocateFreePort();
    const forwarded: Array<{ vendor: string; clientScope: string; body: { flowId: string; input: string } }> = [];
    const deviceId = randomUUID();
    const bridge = createRemoteOAuthLoopbackBridge({
      peers: { target: (id) => (id === deviceId ? { name: "Tokyo", agent: {} as never } : null) },
      forwardSubmit: async (_target, vendor, clientScope, body) => {
        forwarded.push({ vendor, clientScope, body });
        return { ok: true, status: 200 };
      },
    });
    openBridges.push(bridge);

    const ctx = { deviceId, clientScope: "aaaa1111bbbb2222cccc3333", sessionId: "sess-1" };
    const authUrl = makeLoopbackAuthorizeUrl("localhost", port, "/oauth-callback", "st_secret_99");
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      makeProviderItem({
        vendor: "agy",
        authFlow: {
          flowId: "flow-1",
          methodId: "browser",
          phase: "waiting_browser",
          authorizeUrl: authUrl,
          verificationUrl: null,
          userCode: null,
          manualInput: "code_or_callback",
          ownedByOtherClient: false,
          error: null,
          expiresAt: Date.now() + 60_000,
        },
      }),
    );

    expect(bridge.activeCount()).toBe(1);

    // /favicon.ico is ignored (204) and keeps the listener open.
    const fav = await sendRawLoopback("127.0.0.1", port, "/favicon.ico", { hostHeader: `localhost:${port}` });
    expect(fav.status).toBe(204);
    expect(fav.headers["cache-control"]).toBe("no-store");
    expect(fav.headers["referrer-policy"]).toBe("no-referrer");
    expect(bridge.activeCount()).toBe(1);

    // Non-GET, DNS-rebinding Host, wrong path, dot-segment path traversal, wrong/missing state, missing/empty/duplicate code, error-without-code all fail without closing listener or forwarding.
    expect((await sendRawLoopback("127.0.0.1", port, "/oauth-callback?code=c1&state=st_secret_99", { method: "POST", hostHeader: `localhost:${port}` })).status).toBe(405);
    expect((await sendRawLoopback("127.0.0.1", port, "/oauth-callback?code=c1&state=st_secret_99", { hostHeader: `evil.example:${port}` })).status).toBe(403);
    expect((await sendRawLoopback("127.0.0.1", port, "/wrong-path?code=c1&state=st_secret_99", { hostHeader: `localhost:${port}` })).status).toBe(404);
    expect((await sendRawLoopback("127.0.0.1", port, "/x/../oauth-callback?code=c1&state=st_secret_99", { hostHeader: `localhost:${port}` })).status).toBe(404);
    expect((await sendRawLoopback("127.0.0.1", port, "/oauth-callback?code=c1&state=wrong", { hostHeader: `localhost:${port}` })).status).toBe(400);
    expect((await sendRawLoopback("127.0.0.1", port, "/oauth-callback?code=c1", { hostHeader: `localhost:${port}` })).status).toBe(400);
    expect((await sendRawLoopback("127.0.0.1", port, "/oauth-callback?state=st_secret_99", { hostHeader: `localhost:${port}` })).status).toBe(400);
    expect((await sendRawLoopback("127.0.0.1", port, "/oauth-callback?code=&state=st_secret_99", { hostHeader: `localhost:${port}` })).status).toBe(400);
    expect((await sendRawLoopback("127.0.0.1", port, "/oauth-callback?code=a&code=b&state=st_secret_99", { hostHeader: `localhost:${port}` })).status).toBe(400);
    expect((await sendRawLoopback("127.0.0.1", port, "/oauth-callback?error=access_denied&state=st_secret_99", { hostHeader: `localhost:${port}` })).status).toBe(400);
    expect(forwarded).toHaveLength(0);
    expect(bridge.activeCount()).toBe(1);

    // Valid callback on IPv6 ::1 when available (otherwise 127.0.0.1) succeeds, closes listener immediately, and returns safe HTML without leaking code/state.
    const hitHost: "127.0.0.1" | "::1" = (await supportsIpv6Loopback()) ? "::1" : "127.0.0.1";
    const ok = await sendRawLoopback(hitHost, port, "/oauth-callback?code=real_code_777&state=st_secret_99", {
      hostHeader: `localhost:${port}`,
    });
    expect(ok.status).toBe(200);
    expect(ok.headers["content-type"]).toContain("text/html");
    expect(ok.headers["cache-control"]).toBe("no-store");
    expect(ok.headers["referrer-policy"]).toBe("no-referrer");
    expect(ok.headers["x-content-type-options"]).toBe("nosniff");
    expect(ok.body).toContain("Sign-in complete");
    expect(ok.body).not.toContain("real_code_777");
    expect(ok.body).not.toContain("st_secret_99");

    // Forwarded body only contains { flowId, input } (callback URL), never access/refresh tokens or PKCE verifier.
    expect(forwarded).toEqual([
      {
        vendor: "agy",
        clientScope: "aaaa1111bbbb2222cccc3333",
        body: {
          flowId: "flow-1",
          input: `http://localhost:${port}/oauth-callback?code=real_code_777&state=st_secret_99`,
        },
      },
    ]);
    expect(Object.keys(forwarded[0]!.body).sort()).toEqual(["flowId", "input"]);
    expect(bridge.activeCount()).toBe(0);
    await expectPortClosed("127.0.0.1", port);

    // A stale GET /api/providers poll carrying the already-consumed flowId must NOT reopen the closed bridge.
    await bridge.syncFromProviderResponse(ctx, { kind: "status_list" }, {
      platform: "linux",
      gitInstalled: true,
      canInstallGit: false,
      gitJob: null,
      providers: [
        makeProviderItem({
          vendor: "agy",
          authFlow: {
            flowId: "flow-1",
            methodId: "browser",
            phase: "waiting_browser",
            authorizeUrl: authUrl,
            verificationUrl: null,
            userCode: null,
            manualInput: "code_or_callback",
            ownedByOtherClient: false,
            error: null,
            expiresAt: Date.now() + 60_000,
          },
        }),
      ],
    } satisfies ProvidersStatusResponse);
    expect(bridge.activeCount()).toBe(0);
    await expectPortClosed("127.0.0.1", port);
  });

  it("refuses ports < 1024, selfPort, missing state, EADDRINUSE conflicts, and enforces MAX_REMOTE_OAUTH_BRIDGES", async () => {
    expect(MAX_REMOTE_OAUTH_BRIDGES).toBe(8);
    const selfPort = await allocateFreePort();
    const busyPort = await allocateFreePort();
    await occupyPort("127.0.0.1", busyPort);

    const deviceId = randomUUID();
    const bridge = createRemoteOAuthLoopbackBridge({
      peers: { target: (id) => (id === deviceId ? { name: "Tokyo", agent: {} as never } : null) },
      selfPort: () => selfPort,
      forwardSubmit: async () => ({ ok: true, status: 200 }),
    });
    openBridges.push(bridge);

    const ctx = { deviceId, clientScope: "111122223333444455556666", sessionId: "sess-guard" };
    const syncUrl = (vendor: AgentVendor, flowId: string, authorizeUrl: string, scope = ctx.clientScope) =>
      bridge.syncFromProviderResponse(
        { ...ctx, clientScope: scope },
        { kind: "auth_action", vendor, action: "start" },
        makeProviderItem({
          vendor,
          authFlow: {
            flowId,
            methodId: "browser",
            phase: "waiting_browser",
            authorizeUrl,
            verificationUrl: null,
            userCode: null,
            manualInput: "code_or_callback",
            ownedByOtherClient: false,
            error: null,
            expiresAt: Date.now() + 60_000,
          },
        }),
      );

    // Privileged port (<1024), own UI port, missing state, hosted non-loopback URL, and occupied port all degrade silently.
    await syncUrl("agy", "f-priv", makeLoopbackAuthorizeUrl("127.0.0.1", 808, "/cb", "st1"));
    await syncUrl("claude", "f-self", makeLoopbackAuthorizeUrl("127.0.0.1", selfPort, "/cb", "st2"));
    await syncUrl("codex", "f-nostate", makeLoopbackAuthorizeUrl("127.0.0.1", await allocateFreePort(), "/cb", null));
    await syncUrl("deepseek", "f-hosted", "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=st3");
    await syncUrl("agy", "f-busy", makeLoopbackAuthorizeUrl("127.0.0.1", busyPort, "/cb", "st4"));
    expect(bridge.activeCount()).toBe(0);

    // IPv6 EADDRINUSE rollback for localhost: if ::1:<P> is occupied, 127.0.0.1:<P> must not remain bound.
    if (await supportsIpv6Loopback()) {
      const v6BusyPort = await allocateFreePort();
      await occupyPort("::1", v6BusyPort);
      await syncUrl("agy", "f-v6busy", makeLoopbackAuthorizeUrl("localhost", v6BusyPort, "/cb", "st_v6"));
      expect(bridge.activeCount()).toBe(0);
      await expectPortClosed("127.0.0.1", v6BusyPort);
    }

    // Global cap MAX_REMOTE_OAUTH_BRIDGES = 8: 9th bridge is rejected silently without evicting existing active bridges.
    const allocatedPorts: number[] = [];
    for (let i = 0; i < MAX_REMOTE_OAUTH_BRIDGES + 1; i++) {
      const p = await allocateFreePort();
      allocatedPorts.push(p);
      await syncUrl("agy", `f-cap-${i}`, makeLoopbackAuthorizeUrl("127.0.0.1", p, "/cb", `st-${i}`), `scope0000000000000000000${i}`);
    }
    expect(bridge.activeCount()).toBe(MAX_REMOTE_OAUTH_BRIDGES);
    await expectPortClosed("127.0.0.1", allocatedPorts[MAX_REMOTE_OAUTH_BRIDGES]!);
  });

  it("releases bridges on expiry, releaseForVendor, releaseForSession (including concurrent bind race), releaseForDevice, and close (aborting in-flight forward)", async () => {
    const deviceId = randomUUID();
    let forwardAborted = false;
    let forwardStartedResolve!: () => void;
    const forwardStarted = new Promise<void>((resolve) => {
      forwardStartedResolve = resolve;
    });

    const bridge = createRemoteOAuthLoopbackBridge({
      peers: { target: (id) => (id === deviceId ? { name: "Tokyo", agent: {} as never } : null) },
      forwardSubmit: async (_target, _vendor, _scope, _body, signal) => {
        forwardStartedResolve();
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              forwardAborted = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
        return { ok: true, status: 200 };
      },
    });
    openBridges.push(bridge);

    const pExpire = await allocateFreePort();
    await bridge.syncFromProviderResponse(
      { deviceId, clientScope: "aaaa00000000000000000001", sessionId: "s-exp" },
      { kind: "auth_action", vendor: "agy", action: "start" },
      makeProviderItem({
        vendor: "agy",
        authFlow: {
          flowId: "f-exp",
          methodId: "browser",
          phase: "waiting_browser",
          authorizeUrl: makeLoopbackAuthorizeUrl("127.0.0.1", pExpire, "/cb", "st_exp"),
          verificationUrl: null,
          userCode: null,
          manualInput: "code_or_callback",
          ownedByOtherClient: false,
          error: null,
          expiresAt: Date.now() + 50,
        },
      }),
    );
    expect(bridge.activeCount()).toBe(1);
    await waitFor(() => bridge.activeCount() === 0, 2_000);
    await expectPortClosed("127.0.0.1", pExpire);

    // Concurrent releaseForSession racing with syncFromProviderResponse must never leak a bound listener.
    const pRace = await allocateFreePort();
    const syncPromise = bridge.syncFromProviderResponse(
      { deviceId, clientScope: "aaaa00000000000000000002", sessionId: "s-race" },
      { kind: "auth_action", vendor: "claude", action: "start" },
      makeProviderItem({
        vendor: "claude",
        authFlow: {
          flowId: "f-race",
          methodId: "browser",
          phase: "waiting_browser",
          authorizeUrl: makeLoopbackAuthorizeUrl("127.0.0.1", pRace, "/cb", "st_race"),
          verificationUrl: null,
          userCode: null,
          manualInput: "code_or_callback",
          ownedByOtherClient: false,
          error: null,
          expiresAt: Date.now() + 60_000,
        },
      }),
    );
    const releasePromise = bridge.releaseForSession("s-race");
    await Promise.all([syncPromise, releasePromise]);
    expect(bridge.activeCount()).toBe(0);
    await expectPortClosed("127.0.0.1", pRace);

    // close() aborts an in-flight forwardSubmit and waits until its server sockets are fully closed.
    const pAbort = await allocateFreePort();
    await bridge.syncFromProviderResponse(
      { deviceId, clientScope: "aaaa00000000000000000003", sessionId: "s-close" },
      { kind: "auth_action", vendor: "codex", action: "start" },
      makeProviderItem({
        vendor: "codex",
        authFlow: {
          flowId: "f-close",
          methodId: "browser",
          phase: "waiting_browser",
          authorizeUrl: makeLoopbackAuthorizeUrl("127.0.0.1", pAbort, "/cb", "st_close"),
          verificationUrl: null,
          userCode: null,
          manualInput: "callback_url",
          ownedByOtherClient: false,
          error: null,
          expiresAt: Date.now() + 60_000,
        },
      }),
    );
    const reqPromise = sendRawLoopback("127.0.0.1", pAbort, "/cb?code=c_close&state=st_close").catch(() => null);
    await forwardStarted;
    await bridge.close();
    await reqPromise;
    expect(forwardAborted).toBe(true);
    expect(bridge.activeCount()).toBe(0);
    await expectPortClosed("127.0.0.1", pAbort);
  });
});

describe("End-to-end two-device Mesh mTLS remote OAuth loopback bridge", () => {
  it("completes one-click remote sign-in over Mesh mTLS, sets bridge header only from entry, forwards clientScope+flowId, and rejects direct header spoofing", async () => {
    const callbackPort = await allocateFreePort();
    const remotePm = createFakeRemoteProviderManager({
      authorizeHost: "localhost",
      authorizePort: callbackPort,
      authorizePath: "/auth/callback",
      state: "st_e2e_mesh_1",
      vendor: "agy",
    });

    const relay = await startTestRelay();
    const mac = await startTestDevice({ relay, name: "Mac" });
    const tokyo = await startTestDevice({
      relay,
      name: "Tokyo",
      serverOptions: { providers: remotePm.manager },
    });
    await loginNode(mac);
    await loginNode(tokyo);
    await approveNode(mac, tokyo);
    await waitFor(() => mac.mesh.trust.list().length === 2 && tokyo.mesh.trust.list().length === 2, 10_000);

    // 1. Mac browser starts remote auth on Tokyo -> Mac sets x-agent-hub-loopback-bridge: 1 and binds localhost:<callbackPort> BEFORE returning 200.
    const startRes = await mac.browser(`/d/${tokyo.id}/api/providers/agy/auth/start`, {
      method: "POST",
      body: { methodId: "browser", remoteHint: true },
    });
    expect(startRes.status).toBe(200);
    const startItem = (await startRes.json()) as ProviderStatusItem;
    expect(startItem.authFlow?.phase).toBe("waiting_browser");
    expect(startItem.authFlow?.authorizeUrl).toContain(`localhost%3A${callbackPort}`);
    expect(remotePm.seenInputs).toEqual([{ remoteHint: true, loopbackBridge: true }]);

    // 2. Mac browser lands on http://localhost:<callbackPort>/auth/callback?code=...&state=... -> bridge forwards over Mesh mTLS -> Tokyo finishes login.
    const cbRes = await sendRawLoopback("127.0.0.1", callbackPort, "/auth/callback?code=oauth_code_live&state=st_e2e_mesh_1", {
      hostHeader: `localhost:${callbackPort}`,
    });
    expect(cbRes.status).toBe(200);
    expect(cbRes.headers["cache-control"]).toBe("no-store");
    expect(cbRes.headers["referrer-policy"]).toBe("no-referrer");
    expect(cbRes.body).toContain("Sign-in complete");

    expect(remotePm.forwardedUrls).toEqual([
      `http://localhost:${callbackPort}/auth/callback?code=oauth_code_live&state=st_e2e_mesh_1`,
    ]);
    await expectPortClosed("127.0.0.1", callbackPort);

    // 3. Subsequent poll on Mac sees succeeded / available without reopening any listener.
    const statusRes = await mac.browser(`/d/${tokyo.id}/api/providers`);
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as ProvidersStatusResponse;
    const agyItem = statusBody.providers.find((p) => p.vendor === "agy");
    expect(agyItem?.availability).toBe("available");
    expect(agyItem?.accountSummary).toBe("alice@example.test");
    expect(agyItem?.authFlow?.phase).toBe("succeeded");

    // 4. Direct browser header spoofing on local daemon is ignored (only meshDevice mTLS peers may assert loopbackBridge).
    const spoofRes = await tokyo.browser("/api/providers/agy/auth/start", {
      method: "POST",
      headers: { [PEER_LOOPBACK_BRIDGE_HEADER]: "1" },
      body: { methodId: "browser", remoteHint: true },
    });
    expect(spoofRes.status).toBe(200);
    expect(remotePm.seenInputs[1]).toEqual({ remoteHint: true, loopbackBridge: false });
    await remotePm.manager.close();
  });

  it("binds bridge from gzipped lazy GET /d/:id/api/providers and releases on cancel, logout, session revoke, logout-all, and daemon close", async () => {
    const callbackPort = await allocateFreePort();
    const remotePm = createFakeRemoteProviderManager({
      authorizeHost: "127.0.0.1",
      authorizePort: callbackPort,
      authorizePath: "/oauth/callback",
      state: "st_lazy_1",
      delayAuthorizeMs: 80,
      vendor: "deepseek",
    });

    const relay = await startTestRelay();
    const mac = await startTestDevice({ relay, name: "Mac" });
    const tokyo = await startTestDevice({
      relay,
      name: "Tokyo",
      serverOptions: { providers: remotePm.manager },
    });
    await loginNode(mac);
    await loginNode(tokyo);
    await approveNode(mac, tokyo);
    await waitFor(() => mac.mesh.trust.list().length === 2, 10_000);

    const waitUntilBound = async (cookieHeader?: string): Promise<string> => {
      let flowId = "";
      let sawGzip = false;
      await waitForAsync(async () => {
        const res = cookieHeader
          ? await fetch(`${mac.url}/d/${tokyo.id}/api/providers`, {
              headers: { cookie: cookieHeader, "accept-encoding": "gzip" },
            })
          : await mac.browser(`/d/${tokyo.id}/api/providers`, {
              headers: { "accept-encoding": "gzip" },
            });
        if (res.headers.get("content-encoding") === "gzip") sawGzip = true;
        const body = (await res.json()) as ProvidersStatusResponse;
        const item = body.providers.find((p) => p.vendor === "deepseek");
        if (item?.authFlow?.phase === "waiting_browser" && !item.authFlow.ownedByOtherClient && item.authFlow.authorizeUrl) {
          flowId = item.authFlow.flowId;
          return true;
        }
        return false;
      }, 3_000);
      expect(sawGzip).toBe(true);
      expect((await sendRawLoopback("127.0.0.1", callbackPort, "/favicon.ico")).status).toBe(204);
      return flowId;
    };

    const loginFreshCookie = async (token = "test-token-0123456789abcdef"): Promise<string> => {
      const loginRes = await fetch(`${mac.url}${API_PATHS.auth}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: mac.url },
        body: JSON.stringify({ token }),
      });
      expect(loginRes.status).toBe(204);
      return loginRes.headers.get("set-cookie")!.split(";", 1)[0]!;
    };

    // 1. auth/start returns starting first; lazy gzipped GET /providers binds the bridge; cancel releases it.
    const startRes = await mac.browser(`/d/${tokyo.id}/api/providers/deepseek/auth/start`, {
      method: "POST",
      body: { methodId: "browser", remoteHint: true },
    });
    expect(startRes.status).toBe(200);
    expect(((await startRes.json()) as ProviderStatusItem).authFlow?.phase).toBe("starting");
    const flowId = await waitUntilBound();

    const cancelRes = await mac.browser(`/d/${tokyo.id}/api/providers/deepseek/auth/cancel`, {
      method: "POST",
      body: { flowId },
    });
    expect(cancelRes.status).toBe(200);
    await expectPortClosed("127.0.0.1", callbackPort);

    // 2. Vendor logout releases the active bridge immediately.
    await mac.browser(`/d/${tokyo.id}/api/providers/deepseek/auth/start`, {
      method: "POST",
      body: { methodId: "browser", remoteHint: true },
    });
    await waitUntilBound();
    const logoutRes = await mac.browser(`/d/${tokyo.id}/api/providers/deepseek/auth/logout`, {
      method: "POST",
      body: {},
    });
    expect(logoutRes.status).toBe(200);
    await expectPortClosed("127.0.0.1", callbackPort);

    // 3. Session revoke (DELETE /api/sessions/:id) immediately closes the bridge; a new session sees ownedByOtherClient and cannot hijack or bind the bridge.
    await mac.browser(`/d/${tokyo.id}/api/providers/deepseek/auth/start`, {
      method: "POST",
      body: { methodId: "browser", remoteHint: true },
    });
    const session3FlowId = await waitUntilBound();

    const sessionsRes = await mac.browser("/api/sessions");
    const sessionsBody = (await sessionsRes.json()) as { sessions: Array<{ id: string; current: boolean }> };
    const currentId = sessionsBody.sessions.find((s) => s.current)!.id;
    const revokeRes = await mac.browser(`/api/sessions/${currentId}`, { method: "DELETE" });
    expect(revokeRes.status).toBe(204);
    await expectPortClosed("127.0.0.1", callbackPort);

    const freshCookie = await loginFreshCookie();
    const otherClientPoll = await fetch(`${mac.url}/d/${tokyo.id}/api/providers`, {
      headers: { cookie: freshCookie },
    });
    expect(otherClientPoll.status).toBe(200);
    const otherClientItem = ((await otherClientPoll.json()) as ProvidersStatusResponse).providers.find(
      (p) => p.vendor === "deepseek",
    );
    expect(otherClientItem?.authFlow?.flowId).toBe(session3FlowId);
    expect(otherClientItem?.authFlow?.ownedByOtherClient).toBe(true);
    expect(otherClientItem?.authFlow?.authorizeUrl).toBeNull();
    await expectPortClosed("127.0.0.1", callbackPort);

    // 4. After clearing the orphaned remote flow, fresh session binds; POST /api/auth/logout-all releases it.
    remotePm.abortFlow();
    await waitForAsync(async () => {
      const res = await fetch(`${mac.url}/d/${tokyo.id}/api/providers`, { headers: { cookie: freshCookie } });
      const body = (await res.json()) as ProvidersStatusResponse;
      return body.providers.find((p) => p.vendor === "deepseek")?.authFlow?.phase === "failed";
    }, 3_000);
    const restartRes = await fetch(`${mac.url}/d/${tokyo.id}/api/providers/deepseek/auth/start`, {
      method: "POST",
      headers: { cookie: freshCookie, origin: mac.url, "content-type": "application/json" },
      body: JSON.stringify({ methodId: "browser", remoteHint: true }),
    });
    expect(restartRes.status).toBe(200);
    await waitUntilBound(freshCookie);

    const logoutAllRes = await fetch(`${mac.url}${API_PATHS.logoutAll}`, {
      method: "POST",
      headers: { cookie: freshCookie, origin: mac.url },
    });
    expect(logoutAllRes.status).toBe(204);
    await expectPortClosed("127.0.0.1", callbackPort);

    // 5. Daemon exit (mac.stop()) tears down active bridges cleanly.
    const { createBrowserSessions } = await import("../ui-server/sessions.ts");
    const { uiCookieName } = await import("../../shared/index.ts");
    const postRotateSession = createBrowserSessions(mac.db).create({ userAgent: "test-2", entry: `127.0.0.1:${mac.port}` });
    const postRotateCookie = `${uiCookieName(`127.0.0.1:${mac.port}`)}=${postRotateSession.token}`;
    remotePm.abortFlow();
    await waitForAsync(async () => {
      const res = await fetch(`${mac.url}/d/${tokyo.id}/api/providers`, { headers: { cookie: postRotateCookie } });
      const body = (await res.json()) as ProvidersStatusResponse;
      return body.providers.find((p) => p.vendor === "deepseek")?.authFlow?.phase === "failed";
    }, 3_000);
    const finalStartRes = await fetch(`${mac.url}/d/${tokyo.id}/api/providers/deepseek/auth/start`, {
      method: "POST",
      headers: { cookie: postRotateCookie, origin: mac.url, "content-type": "application/json" },
      body: JSON.stringify({ methodId: "browser", remoteHint: true }),
    });
    expect(finalStartRes.status).toBe(200);
    await waitUntilBound(postRotateCookie);

    await mac.stop();
    await expectPortClosed("127.0.0.1", callbackPort);
    await remotePm.manager.close();
  });

  it("releases active bridges immediately on DELETE /api/devices/:id and POST /api/account/logout", async () => {
    const portA = await allocateFreePort();
    const portB = await allocateFreePort();
    const pmA = createFakeRemoteProviderManager({
      authorizeHost: "127.0.0.1",
      authorizePort: portA,
      authorizePath: "/cb",
      state: "st_dev_del",
      vendor: "agy",
    });
    const pmB = createFakeRemoteProviderManager({
      authorizeHost: "127.0.0.1",
      authorizePort: portB,
      authorizePath: "/cb",
      state: "st_acct_out",
      vendor: "claude",
    });

    const relay = await startTestRelay();
    const mac = await startTestDevice({ relay, name: "Mac" });
    const tokyoA = await startTestDevice({ relay, name: "TokyoA", serverOptions: { providers: pmA.manager } });
    const tokyoB = await startTestDevice({ relay, name: "TokyoB", serverOptions: { providers: pmB.manager } });
    await loginNode(mac);
    await loginNode(tokyoA);
    await approveNode(mac, tokyoA);
    await loginNode(tokyoB);
    await approveNode(mac, tokyoB);
    await waitFor(() => mac.mesh.trust.list().length === 3, 10_000);

    expect(
      (await mac.browser(`/d/${tokyoA.id}/api/providers/agy/auth/start`, {
        method: "POST",
        body: { methodId: "browser", remoteHint: true },
      })).status,
    ).toBe(200);
    expect(
      (await mac.browser(`/d/${tokyoB.id}/api/providers/claude/auth/start`, {
        method: "POST",
        body: { methodId: "browser", remoteHint: true },
      })).status,
    ).toBe(200);
    expect((await sendRawLoopback("127.0.0.1", portA, "/favicon.ico")).status).toBe(204);
    expect((await sendRawLoopback("127.0.0.1", portB, "/favicon.ico")).status).toBe(204);

    // Deleting TokyoA closes ONLY TokyoA's bridge; TokyoB's bridge remains active.
    expect((await mac.browser(`/api/devices/${tokyoA.id}`, { method: "DELETE" })).status).toBe(204);
    await expectPortClosed("127.0.0.1", portA);
    expect((await sendRawLoopback("127.0.0.1", portB, "/favicon.ico")).status).toBe(204);

    // Account logout closes all remaining bridges.
    expect((await mac.browser(API_PATHS.accountLogout, { method: "POST" })).status).toBe(200);
    await expectPortClosed("127.0.0.1", portB);

    await pmA.manager.close();
    await pmB.manager.close();
  });

  it("degrades silently on EADDRINUSE so manual callback submission still completes remote sign-in", async () => {
    const busyPort = await allocateFreePort();
    await occupyPort("127.0.0.1", busyPort);

    const remotePm = createFakeRemoteProviderManager({
      authorizeHost: "127.0.0.1",
      authorizePort: busyPort,
      authorizePath: "/oauth/callback",
      state: "st_eaddrinuse",
      vendor: "codex",
    });

    const relay = await startTestRelay();
    const mac = await startTestDevice({ relay, name: "Mac" });
    const tokyo = await startTestDevice({
      relay,
      name: "Tokyo",
      serverOptions: { providers: remotePm.manager },
    });
    await loginNode(mac);
    await loginNode(tokyo);
    await approveNode(mac, tokyo);
    await waitFor(() => mac.mesh.trust.list().length === 2, 10_000);

    const startRes = await mac.browser(`/d/${tokyo.id}/api/providers/codex/auth/start`, {
      method: "POST",
      body: { methodId: "browser", remoteHint: true },
    });
    expect(startRes.status).toBe(200);
    const item = (await startRes.json()) as ProviderStatusItem;
    expect(item.authFlow?.phase).toBe("waiting_browser");

    // Existing port owner stays untouched.
    const existingOwner = await sendRawLoopback("127.0.0.1", busyPort, "/");
    expect(existingOwner.body).toBe("occupied");

    // Manual submit fallback completes sign-in cleanly.
    const submitRes = await mac.browser(`/d/${tokyo.id}/api/providers/codex/auth/submit`, {
      method: "POST",
      body: {
        flowId: item.authFlow!.flowId,
        input: `http://127.0.0.1:${busyPort}/oauth/callback?code=manual_ok&state=st_eaddrinuse`,
      },
    });
    expect(submitRes.status).toBe(200);
    expect(remotePm.isSignedIn()).toBe(true);
    await remotePm.manager.close();
  });

  it("does not enable loopback bridge or send bridge header when sameMachine is false (non-local browser)", async () => {
    const callbackPort = await allocateFreePort();
    const relay = await startTestRelay();
    const seenHeaders: Array<Record<string, string | string[] | undefined>> = [];
    const up = await startTestMeshNode(relay, randomUUID(), {
      handler: (req, res) => {
        seenHeaders.push(req.headers);
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify(
            makeProviderItem({
              vendor: "agy",
              authFlow: {
                flowId: "f-nonlocal",
                methodId: "browser",
                phase: "waiting_browser",
                authorizeUrl: makeLoopbackAuthorizeUrl("127.0.0.1", callbackPort, "/cb", "st_nl"),
                verificationUrl: null,
                userCode: null,
                manualInput: "code_or_callback",
                ownedByOtherClient: false,
                error: null,
                expiresAt: Date.now() + 60_000,
              },
            }),
          ),
        );
      },
    });

    const entry = await startTestDevice({ relay, name: "Entry" });
    await loginNode(entry);
    await loginNode(up);
    await approveNode(entry, up);
    await waitFor(() => entry.mesh.trust.list().length === 2, 10_000);

    const Fastify = (await import("fastify")).default;
    const { peerRoutes } = await import("./routes.ts");
    const app = Fastify();
    await app.register(peerRoutes, {
      peers: entry.peers,
      peerOf: () => undefined,
      clientScopeOf: () => "deadbeefdeadbeefdeadbeef",
      sameMachineOf: () => false,
      sessionOf: () => "sess-phone",
      trackSocket: () => {},
    });
    const res = await app.inject({
      method: "POST",
      url: `/d/${up.id}/api/providers/agy/auth/start`,
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ methodId: "browser", remoteHint: true }),
    });
    expect(res.statusCode).toBe(200);
    expect(seenHeaders).toHaveLength(1);
    expect(seenHeaders[0]![PEER_CLIENT_SCOPE_HEADER]).toBe("deadbeefdeadbeefdeadbeef");
    expect(seenHeaders[0]![PEER_LOOPBACK_BRIDGE_HEADER]).toBeUndefined();
    await expectPortClosed("127.0.0.1", callbackPort);
    await app.close();
  });
});
