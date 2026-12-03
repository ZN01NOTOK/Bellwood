import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { Agent, createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENT_VENDORS,
  API_PATHS,
  bundledModelCatalog,
  MAX_BROWSER_SESSIONS,
  MAX_REMOTE_OAUTH_BRIDGE_FORWARDED_FLOWS,
  MAX_REMOTE_OAUTH_BRIDGE_INSTANCES,
  MAX_REMOTE_OAUTH_BRIDGE_INVALIDATIONS,
  MAX_REMOTE_OAUTH_BRIDGES,
  PEER_CLIENT_SCOPE_HEADER,
  PEER_LOOPBACK_BRIDGE_HEADER,
  uiCookieName,
  vendorSpec,
  type AgentVendor,
  type ProviderAuthRevision,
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
  listenLoopbackHost,
  parseProviderProxyRoute,
  type RemoteOAuthLoopbackBridge,
} from "./oauth-loopback-bridge.ts";
import { peerRoutes, type PeerRoutesOptions } from "./routes.ts";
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

async function allocateFreePorts(count: number, exclude?: ReadonlySet<number>): Promise<number[]> {
  const held: Server[] = [];
  const ports: number[] = [];
  try {
    const maxAttempts = count + (exclude?.size ?? 0) + 64;
    for (let attempt = 0; ports.length < count && attempt < maxAttempts; attempt++) {
      const srv = createServer();
      await new Promise<void>((resolve, reject) => {
        srv.once("error", reject);
        srv.listen(0, "127.0.0.1", () => resolve());
      });
      held.push(srv);
      const port = (srv.address() as AddressInfo).port;
      if (!exclude?.has(port)) {
        ports.push(port);
      }
    }
    if (ports.length < count) {
      throw new Error(`Failed to allocate ${count} free loopback ports`);
    }
    return ports;
  } finally {
    await Promise.all(held.map((srv) => new Promise<void>((resolve) => srv.close(() => resolve()))));
  }
}

async function allocateFreePort(exclude?: ReadonlySet<number>): Promise<number> {
  return (await allocateFreePorts(1, exclude))[0]!;
}

function urlPort(rawUrl: string): number {
  return Number(new URL(rawUrl).port);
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

function canBindPort(host: "127.0.0.1" | "::1", port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => {
      probe.close();
      resolve(false);
    });
    probe.listen(host === "::1" ? { host, port, ipv6Only: true } : { host, port }, () => {
      probe.close(() => resolve(true));
    });
  });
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
  authorizePort: number | (() => number);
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
        const authorizePort =
          typeof options.authorizePort === "function" ? options.authorizePort() : options.authorizePort;
        const url = makeLoopbackAuthorizeUrl(
          options.authorizeHost ?? "localhost",
          authorizePort,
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
    const [selfPort, busyPort, noStatePort] = await allocateFreePorts(3);
    const reserved = new Set<number>([selfPort!, busyPort!, noStatePort!]);
    await occupyPort("127.0.0.1", busyPort!);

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
    await syncUrl("claude", "f-self", makeLoopbackAuthorizeUrl("127.0.0.1", selfPort!, "/cb", "st2"));
    await syncUrl("codex", "f-nostate", makeLoopbackAuthorizeUrl("127.0.0.1", noStatePort!, "/cb", null));
    await syncUrl("deepseek", "f-hosted", "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=st3");
    await syncUrl("agy", "f-busy", makeLoopbackAuthorizeUrl("127.0.0.1", busyPort!, "/cb", "st4"));
    expect(bridge.activeCount()).toBe(0);

    // IPv6 EADDRINUSE rollback for localhost: if ::1:<P> is occupied, 127.0.0.1:<P> must not remain bound.
    if (await supportsIpv6Loopback()) {
      const v6BusyPort = await allocateFreePort(reserved);
      reserved.add(v6BusyPort);
      await occupyPort("::1", v6BusyPort);
      await syncUrl("agy", "f-v6busy", makeLoopbackAuthorizeUrl("localhost", v6BusyPort, "/cb", "st_v6"));
      expect(bridge.activeCount()).toBe(0);
      await expectPortClosed("127.0.0.1", v6BusyPort);
    }

    // Global cap MAX_REMOTE_OAUTH_BRIDGES = 8: 9th bridge is rejected silently without evicting existing active bridges.
    const allocatedPorts = await allocateFreePorts(MAX_REMOTE_OAUTH_BRIDGES + 1, reserved);
    for (let i = 0; i < MAX_REMOTE_OAUTH_BRIDGES + 1; i++) {
      await syncUrl("agy", `f-cap-${i}`, makeLoopbackAuthorizeUrl("127.0.0.1", allocatedPorts[i]!, "/cb", `st-${i}`), `scope0000000000000000000${i}`);
    }
    expect(bridge.activeCount()).toBe(MAX_REMOTE_OAUTH_BRIDGES);
    await expectPortClosed("127.0.0.1", allocatedPorts[MAX_REMOTE_OAUTH_BRIDGES]!);
  });

  it("releases bridges on expiry, releaseForSession (including concurrent bind race), releaseForDevice, and close (aborting in-flight forward)", async () => {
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
    let callbackPort = 0;
    const remotePm = createFakeRemoteProviderManager({
      authorizeHost: "localhost",
      authorizePort: () => callbackPort,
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
    callbackPort = await allocateFreePort(new Set([urlPort(relay.url), mac.port, tokyo.port]));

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
    let callbackPort = 0;
    const remotePm = createFakeRemoteProviderManager({
      authorizeHost: "127.0.0.1",
      authorizePort: () => callbackPort,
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
    callbackPort = await allocateFreePort(new Set([urlPort(relay.url), mac.port, tokyo.port]));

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
    let portA = 0;
    let portB = 0;
    const pmA = createFakeRemoteProviderManager({
      authorizeHost: "127.0.0.1",
      authorizePort: () => portA,
      authorizePath: "/cb",
      state: "st_dev_del",
      vendor: "agy",
    });
    const pmB = createFakeRemoteProviderManager({
      authorizeHost: "127.0.0.1",
      authorizePort: () => portB,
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
    [portA, portB] = await allocateFreePorts(2, new Set([urlPort(relay.url), mac.port, tokyoA.port, tokyoB.port])) as [number, number];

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
    let busyPort = 0;
    const remotePm = createFakeRemoteProviderManager({
      authorizeHost: "127.0.0.1",
      authorizePort: () => busyPort,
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
    busyPort = await allocateFreePort(new Set([urlPort(relay.url), mac.port, tokyo.port]));
    await occupyPort("127.0.0.1", busyPort);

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
    let callbackPort = 0;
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
    callbackPort = await allocateFreePort(new Set([urlPort(relay.url), entry.port]));

    const Fastify = (await import("fastify")).default;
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

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve: (value: T) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function waitingBrowserItem(
  vendor: AgentVendor,
  flowId: string,
  port: number,
  state: string,
  host: "127.0.0.1" | "localhost" = "127.0.0.1",
  authRevision?: ProviderAuthRevision,
): ProviderStatusItem {
  return makeProviderItem({
    vendor,
    ...(authRevision !== undefined ? { authRevision } : {}),
    authFlow: {
      flowId,
      methodId: "browser",
      phase: "waiting_browser",
      authorizeUrl: makeLoopbackAuthorizeUrl(host, port, "/auth/callback", state),
      verificationUrl: null,
      userCode: null,
      manualInput: "code_or_callback",
      ownedByOtherClient: false,
      error: null,
      expiresAt: Date.now() + 60_000,
    },
  });
}

describe("In-flight proxy window invalidation and liveness races", () => {
  it("Variant 4: refuses to bind a loopback port when peers.target(deviceId) is null", async () => {
    const port = await allocateFreePort();
    const deviceId = randomUUID();
    const bridge = createRemoteOAuthLoopbackBridge({
      peers: { target: () => null },
      forwardSubmit: async () => ({ ok: true, status: 200 }),
    });
    openBridges.push(bridge);

    await bridge.syncFromProviderResponse(
      { deviceId, clientScope: "aaaa1111bbbb2222cccc3333", sessionId: "sess-untrusted" },
      { kind: "auth_action", vendor: "agy", action: "start" },
      waitingBrowserItem("agy", "flow-untrusted", port, "st_untrusted"),
    );

    expect(bridge.activeCount()).toBe(0);
    await expectPortClosed("127.0.0.1", port);
  });

  it("Variant 1: session revoke during in-flight auth/start prevents binding a loopback bridge", async () => {
    let callbackPort = 0;
    const relay = await startTestRelay();
    const startEntered = createDeferred();
    const releaseStart = createDeferred();
    let forwardedSubmitCount = 0;

    const up = await startTestMeshNode(relay, randomUUID(), {
      handler: (req, res) => {
        if (req.method === "POST" && req.url === "/api/providers/agy/auth/start") {
          startEntered.resolve();
          void releaseStart.promise.then(() => {
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(waitingBrowserItem("agy", "f-v1", callbackPort, "st_v1")));
          });
          return;
        }
        if (req.method === "POST" && req.url === "/api/providers/agy/auth/submit") {
          forwardedSubmitCount += 1;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(makeProviderItem({ vendor: "agy", availability: "available" })));
          return;
        }
        res.statusCode = 404;
        res.end();
      },
    });

    const mac = await startTestDevice({ relay, name: "Mac" });
    await loginNode(mac);
    await loginNode(up);
    await approveNode(mac, up);
    await waitFor(() => mac.mesh.trust.list().length === 2, 10_000);
    callbackPort = await allocateFreePort(new Set([urlPort(relay.url), mac.port]));

    const sessionsRes = await mac.browser(API_PATHS.browserSessions);
    const sessionsBody = (await sessionsRes.json()) as { sessions: Array<{ id: string; current: boolean }> };
    const currentId = sessionsBody.sessions.find((s) => s.current)!.id;

    const startPromise = mac.browser(`/d/${up.id}/api/providers/agy/auth/start`, {
      method: "POST",
      body: { methodId: "browser", remoteHint: true },
    });
    await startEntered.promise;

    const revokeRes = await mac.browser(`/api/sessions/${currentId}`, { method: "DELETE" });
    expect(revokeRes.status).toBe(204);

    releaseStart.resolve();
    const startRes = await startPromise;
    expect(startRes.status).toBe(200);

    await expectPortClosed("127.0.0.1", callbackPort);
    expect(forwardedSubmitCount).toBe(0);
  });

  it("Variant 2: logout-all, startSession replacement, and startSession eviction during in-flight auth/start prevent binding", async () => {
    const relay = await startTestRelay();

    let nextPort = 0;
    let nextFlowId = "f-v2-logout-all";
    let startEntered = createDeferred();
    let releaseStart = createDeferred();

    const up = await startTestMeshNode(relay, randomUUID(), {
      handler: (req, res) => {
        if (req.method === "POST" && req.url === "/api/providers/agy/auth/start") {
          const capturedPort = nextPort;
          const capturedFlow = nextFlowId;
          const gate = releaseStart.promise;
          startEntered.resolve();
          void gate.then(() => {
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(waitingBrowserItem("agy", capturedFlow, capturedPort, `st_${capturedFlow}`)));
          });
          return;
        }
        res.statusCode = 404;
        res.end();
      },
    });

    const mac = await startTestDevice({ relay, name: "Mac" });
    await loginNode(mac);
    await loginNode(up);
    await approveNode(mac, up);
    await waitFor(() => mac.mesh.trust.list().length === 2, 10_000);
    const [portLogoutAll, portReplace, portEvict, portActiveReplace] = (await allocateFreePorts(
      4,
      new Set([urlPort(relay.url), mac.port]),
    )) as [number, number, number, number];
    nextPort = portLogoutAll;

    // 2a: POST /api/auth/logout-all while auth/start is in flight.
    const startLogoutAll = mac.browser(`/d/${up.id}/api/providers/agy/auth/start`, {
      method: "POST",
      body: { methodId: "browser", remoteHint: true },
    });
    await startEntered.promise;
    const logoutAllRes = await mac.browser(API_PATHS.logoutAll, { method: "POST" });
    expect(logoutAllRes.status).toBe(204);
    releaseStart.resolve();
    expect((await startLogoutAll).status).toBe(200);
    await expectPortClosed("127.0.0.1", portLogoutAll);

    // 2b: startSession replacing current cookie session while auth/start is in flight.
    const { createBrowserSessions } = await import("../ui-server/sessions.ts");
    const cookieName = uiCookieName(`127.0.0.1:${mac.port}`);
    const sessStore = createBrowserSessions(mac.db);
    const oldSession = sessStore.create({ userAgent: "replace-old", entry: `127.0.0.1:${mac.port}` });
    const oldCookie = `${cookieName}=${oldSession.token}`;
    // Obtain a fresh login link to trigger startSession via POST /api/auth without needing the rotated token.
    const linkRes = await fetch(`${mac.url}${API_PATHS.loginLinks}`, {
      method: "POST",
      headers: { cookie: oldCookie, origin: mac.url },
    });
    expect(linkRes.status).toBe(201);
    const linkCode = new URL(((await linkRes.json()) as { url: string }).url).hash.split("=")[1]!;

    nextPort = portReplace;
    nextFlowId = "f-v2-replace";
    startEntered = createDeferred();
    releaseStart = createDeferred();

    const startReplace = fetch(`${mac.url}/d/${up.id}/api/providers/agy/auth/start`, {
      method: "POST",
      headers: { cookie: oldCookie, origin: mac.url, "content-type": "application/json" },
      body: JSON.stringify({ methodId: "browser", remoteHint: true }),
    });
    await startEntered.promise;
    const replaceRes = await fetch(`${mac.url}${API_PATHS.auth}`, {
      method: "POST",
      headers: { cookie: oldCookie, origin: mac.url, "content-type": "application/json" },
      body: JSON.stringify({ link: linkCode }),
    });
    expect(replaceRes.status).toBe(204);
    releaseStart.resolve();
    expect((await startReplace).status).toBe(200);
    await expectPortClosed("127.0.0.1", portReplace);

    // 2c: startSession evicting oldest session at MAX_BROWSER_SESSIONS while its auth/start is in flight.
    const victimSession = sessStore.create({ userAgent: "evict-victim", entry: `127.0.0.1:${mac.port}` });
    const victimCookie = `${cookieName}=${victimSession.token}`;
    // Fill remaining session slots up to MAX_BROWSER_SESSIONS so one more startSession evicts victimSession.
    const existingCount = sessStore.list().length;
    for (let i = existingCount; i < MAX_BROWSER_SESSIONS; i++) {
      sessStore.create({ userAgent: `filler-${i}`, entry: `127.0.0.1:${mac.port}` });
    }
    // Ensure victimSession has the oldest last_seen_at / created_at (within SESSION_TOUCH_INTERVAL_MS so authenticate will not touch it).
    const olderAt = Date.now() - 10_000;
    mac.db.run("UPDATE browser_sessions SET created_at = ?, last_seen_at = ? WHERE id = ?", olderAt, olderAt, victimSession.id);
    const evictLinkRes = await fetch(`${mac.url}${API_PATHS.loginLinks}`, {
      method: "POST",
      headers: { cookie: victimCookie, origin: mac.url },
    });
    expect(evictLinkRes.status).toBe(201);
    const evictLinkCode = new URL(((await evictLinkRes.json()) as { url: string }).url).hash.split("=")[1]!;

    nextPort = portEvict;
    nextFlowId = "f-v2-evict";
    startEntered = createDeferred();
    releaseStart = createDeferred();

    const startEvict = fetch(`${mac.url}/d/${up.id}/api/providers/agy/auth/start`, {
      method: "POST",
      headers: { cookie: victimCookie, origin: mac.url, "content-type": "application/json" },
      body: JSON.stringify({ methodId: "browser", remoteHint: true }),
    });
    await startEntered.promise;
    // Login without victimCookie so startSession creates a new session and evicts victimSession.
    const evictAuthRes = await fetch(`${mac.url}${API_PATHS.auth}`, {
      method: "POST",
      headers: { origin: mac.url, "content-type": "application/json" },
      body: JSON.stringify({ link: evictLinkCode }),
    });
    expect(evictAuthRes.status).toBe(204);
    releaseStart.resolve();
    expect((await startEvict).status).toBe(200);
    await expectPortClosed("127.0.0.1", portEvict);

    // 2d: An already-bound bridge owned by a replaced session is closed BEFORE POST /api/auth returns.
    const activeSession = sessStore.create({ userAgent: "active-replace", entry: `127.0.0.1:${mac.port}` });
    const activeCookie = `${cookieName}=${activeSession.token}`;
    const activeLinkRes = await fetch(`${mac.url}${API_PATHS.loginLinks}`, {
      method: "POST",
      headers: { cookie: activeCookie, origin: mac.url },
    });
    expect(activeLinkRes.status).toBe(201);
    const activeLinkCode = new URL(((await activeLinkRes.json()) as { url: string }).url).hash.split("=")[1]!;

    nextPort = portActiveReplace;
    nextFlowId = "f-v2-active-replace";
    startEntered = createDeferred();
    releaseStart = createDeferred();
    releaseStart.resolve();
    const boundRes = await fetch(`${mac.url}/d/${up.id}/api/providers/agy/auth/start`, {
      method: "POST",
      headers: { cookie: activeCookie, origin: mac.url, "content-type": "application/json" },
      body: JSON.stringify({ methodId: "browser", remoteHint: true }),
    });
    expect(boundRes.status).toBe(200);
    expect((await sendRawLoopback("127.0.0.1", portActiveReplace, "/favicon.ico")).status).toBe(204);

    const activeReplaceRes = await fetch(`${mac.url}${API_PATHS.auth}`, {
      method: "POST",
      headers: { cookie: activeCookie, origin: mac.url, "content-type": "application/json" },
      body: JSON.stringify({ link: activeLinkCode }),
    });
    expect(activeReplaceRes.status).toBe(204);
    await expectPortClosed("127.0.0.1", portActiveReplace);
  });

  it("Variant 3: slow GET /api/providers racing with cancel, logout, and api-key never binds a stale bridge, while a fresh start afterward still binds", async () => {
    const relay = await startTestRelay();
    const instance = randomUUID();
    let seq = 0;
    let getEntered = createDeferred();
    let releaseGet = createDeferred();
    let getPort = 0;
    let getFlowId = "";
    let holdAction: { entered: Deferred; release: Deferred } | null = null;
    let freshStartPort = 0;

    const up = await startTestMeshNode(relay, randomUUID(), {
      handler: (req, res) => {
        if (req.method === "GET" && req.url === "/api/providers") {
          const capturedPort = getPort;
          const capturedFlow = getFlowId;
          const capturedRev: ProviderAuthRevision = { epoch: 1, instance, seq };
          const gate = releaseGet.promise;
          getEntered.resolve();
          void gate.then(() => {
            res.setHeader("content-type", "application/json");
            res.end(
              JSON.stringify({
                platform: "linux",
                gitInstalled: true,
                canInstallGit: false,
                gitJob: null,
                providers: [waitingBrowserItem("agy", capturedFlow, capturedPort, `st_${capturedFlow}`, "127.0.0.1", capturedRev)],
              } satisfies ProvidersStatusResponse),
            );
          });
          return;
        }
        if (req.method === "POST" && /^\/api\/providers\/agy\/auth\/(cancel|logout|api-key)$/.test(req.url ?? "")) {
          const activeHold = holdAction;
          if (activeHold !== null) {
            activeHold.entered.resolve();
            void activeHold.release.promise.then(() => {
              seq += 1;
              res.setHeader("content-type", "application/json");
              res.end(JSON.stringify(makeProviderItem({ vendor: "agy", authFlow: null, authRevision: { epoch: 1, instance, seq } })));
            });
            return;
          }
          seq += 1;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(makeProviderItem({ vendor: "agy", authFlow: null, authRevision: { epoch: 1, instance, seq } })));
          return;
        }
        if (req.method === "POST" && req.url === "/api/providers/agy/auth/start") {
          seq += 1;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(waitingBrowserItem("agy", "f-fresh-after-logout", freshStartPort, "st_fresh", "127.0.0.1", { epoch: 1, instance, seq })));
          return;
        }
        res.statusCode = 404;
        res.end();
      },
    });

    const mac = await startTestDevice({ relay, name: "Mac" });
    await loginNode(mac);
    await loginNode(up);
    await approveNode(mac, up);
    await waitFor(() => mac.mesh.trust.list().length === 2, 10_000);
    const boundPorts = new Set<number>([urlPort(relay.url), mac.port]);

    // 3a: Slow GET /api/providers starts BEFORE cancel / logout / api-key and resolves AFTER.
    for (const action of ["cancel", "logout", "api-key"] as const) {
      getPort = await allocateFreePort(boundPorts);
      boundPorts.add(getPort);
      getFlowId = `f-v3-${action}`;
      getEntered = createDeferred();
      releaseGet = createDeferred();

      const slowGet = mac.browser(`/d/${up.id}/api/providers`);
      await getEntered.promise;

      const body = action === "cancel" ? { flowId: getFlowId } : action === "api-key" ? { apiKey: "sk-test-123" } : {};
      const actionRes = await mac.browser(`/d/${up.id}/api/providers/agy/auth/${action}`, { method: "POST", body });
      expect(actionRes.status).toBe(200);

      releaseGet.resolve();
      expect((await slowGet).status).toBe(200);
      await expectPortClosed("127.0.0.1", getPort);
    }

    // 3b: Slow GET /api/providers starts DURING an in-flight logout and returns AFTER logout finishes.
    getPort = await allocateFreePort(boundPorts);
    boundPorts.add(getPort);
    getFlowId = "f-v3-mid-logout";
    getEntered = createDeferred();
    releaseGet = createDeferred();
    holdAction = { entered: createDeferred(), release: createDeferred() };

    const slowLogout = mac.browser(`/d/${up.id}/api/providers/agy/auth/logout`, { method: "POST", body: {} });
    await holdAction.entered.promise;

    const midLogoutGet = mac.browser(`/d/${up.id}/api/providers`);
    await getEntered.promise;

    holdAction.release.resolve();
    expect((await slowLogout).status).toBe(200);
    holdAction = null;

    releaseGet.resolve();
    expect((await midLogoutGet).status).toBe(200);
    await expectPortClosed("127.0.0.1", getPort);

    // 3c: A fresh auth/start after logout still binds cleanly.
    freshStartPort = await allocateFreePort(boundPorts);
    const freshStartRes = await mac.browser(`/d/${up.id}/api/providers/agy/auth/start`, {
      method: "POST",
      body: { methodId: "browser", remoteHint: true },
    });
    expect(freshStartRes.status).toBe(200);
    expect((await sendRawLoopback("127.0.0.1", freshStartPort, "/favicon.ico")).status).toBe(204);
  });

  it("Variant 4b: DELETE /api/devices/:id during in-flight auth/start prevents binding a loopback bridge", async () => {
    let callbackPort = 0;
    const relay = await startTestRelay();
    const startEntered = createDeferred();
    const releaseStart = createDeferred();

    const up = await startTestMeshNode(relay, randomUUID(), {
      handler: (req, res) => {
        if (req.method === "POST" && req.url === "/api/providers/agy/auth/start") {
          startEntered.resolve();
          void releaseStart.promise.then(() => {
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(waitingBrowserItem("agy", "f-v4-dev", callbackPort, "st_v4_dev")));
          });
          return;
        }
        res.statusCode = 404;
        res.end();
      },
    });

    const mac = await startTestDevice({ relay, name: "Mac" });
    await loginNode(mac);
    await loginNode(up);
    await approveNode(mac, up);
    await waitFor(() => mac.mesh.trust.list().length === 2, 10_000);
    callbackPort = await allocateFreePort(new Set([urlPort(relay.url), mac.port]));

    const startPromise = mac.browser(`/d/${up.id}/api/providers/agy/auth/start`, {
      method: "POST",
      body: { methodId: "browser", remoteHint: true },
    });
    await startEntered.promise;

    const delRes = await mac.browser(`/api/devices/${up.id}`, { method: "DELETE" });
    expect(delRes.status).toBe(204);

    releaseStart.resolve();
    await startPromise;
    await expectPortClosed("127.0.0.1", callbackPort);
  });

  it("rechecks session and device liveness post-bind and before forwarding callbacks, and aborts in-flight forwards on release", async () => {
    const deviceId = randomUUID();
    let sessionAlive = true;
    let peerTrusted = true;
    const forwarded: string[] = [];

    // 1. Post-bind liveness recheck: session becomes inactive during bindLoopbackServers -> sockets close immediately.
    const postBindSessionPort = await allocateFreePort();
    const bindEntered1 = createDeferred();
    const releaseBind1 = createDeferred();
    const bridge1 = createRemoteOAuthLoopbackBridge({
      peers: { target: (id) => (id === deviceId && peerTrusted ? { name: "Tokyo", agent: {} as never } : null) },
      isSessionActive: () => sessionAlive,
      listenHost: async (host, port, onRequest) => {
        const res = await listenLoopbackHost(host, port, onRequest);
        bindEntered1.resolve();
        await releaseBind1.promise;
        return res;
      },
      forwardSubmit: async (_target, _vendor, _scope, body) => {
        forwarded.push(body.flowId);
        return { ok: true, status: 200 };
      },
    });
    openBridges.push(bridge1);

    const sync1 = bridge1.syncFromProviderResponse(
      { deviceId, clientScope: "111100001111000011110001", sessionId: "sess-post-bind" },
      { kind: "auth_action", vendor: "agy", action: "start" },
      waitingBrowserItem("agy", "f-post-sess", postBindSessionPort, "st_post_sess"),
    );
    await bindEntered1.promise;
    sessionAlive = false;
    releaseBind1.resolve();
    await sync1;
    expect(bridge1.activeCount()).toBe(0);
    await expectPortClosed("127.0.0.1", postBindSessionPort);

    // 2. Post-bind liveness recheck: peers.target becomes null during bindLoopbackServers -> sockets close immediately.
    sessionAlive = true;
    const postBindDevicePort = await allocateFreePort();
    const bindEntered2 = createDeferred();
    const releaseBind2 = createDeferred();
    const bridge2 = createRemoteOAuthLoopbackBridge({
      peers: { target: (id) => (id === deviceId && peerTrusted ? { name: "Tokyo", agent: {} as never } : null) },
      isSessionActive: () => sessionAlive,
      listenHost: async (host, port, onRequest) => {
        const res = await listenLoopbackHost(host, port, onRequest);
        bindEntered2.resolve();
        await releaseBind2.promise;
        return res;
      },
      forwardSubmit: async (_target, _vendor, _scope, body) => {
        forwarded.push(body.flowId);
        return { ok: true, status: 200 };
      },
    });
    openBridges.push(bridge2);

    const sync2 = bridge2.syncFromProviderResponse(
      { deviceId, clientScope: "111100001111000011110002", sessionId: "sess-post-dev" },
      { kind: "auth_action", vendor: "claude", action: "start" },
      waitingBrowserItem("claude", "f-post-dev", postBindDevicePort, "st_post_dev"),
    );
    await bindEntered2.promise;
    peerTrusted = false;
    releaseBind2.resolve();
    await sync2;
    expect(bridge2.activeCount()).toBe(0);
    await expectPortClosed("127.0.0.1", postBindDevicePort);

    // 3. handleCallbackRequest rechecks isSessionActive before forwarding over Mesh mTLS.
    sessionAlive = true;
    peerTrusted = true;
    const [cbSessPort, cbDevPort, cbAbortPort] = (await allocateFreePorts(3)) as [number, number, number];
    const forwardStarted = createDeferred();
    let forwardAborted = false;

    const bridge3 = createRemoteOAuthLoopbackBridge({
      peers: { target: (id) => (id === deviceId && peerTrusted ? { name: "Tokyo", agent: {} as never } : null) },
      isSessionActive: () => sessionAlive,
      forwardSubmit: async (_target, _vendor, _scope, body, signal) => {
        forwarded.push(body.flowId);
        if (body.flowId === "f-cb-abort") {
          forwardStarted.resolve();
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
        }
        return { ok: true, status: 200 };
      },
    });
    openBridges.push(bridge3);

    await bridge3.syncFromProviderResponse(
      { deviceId, clientScope: "222200002222000022220001", sessionId: "sess-cb-dead" },
      { kind: "auth_action", vendor: "agy", action: "start" },
      waitingBrowserItem("agy", "f-cb-sess", cbSessPort, "st_cb_sess"),
    );
    expect(bridge3.activeCount()).toBe(1);
    sessionAlive = false;
    const deadSessRes = await sendRawLoopback("127.0.0.1", cbSessPort, "/auth/callback?code=c1&state=st_cb_sess");
    expect(deadSessRes.status).toBe(410);
    expect(bridge3.activeCount()).toBe(0);
    await expectPortClosed("127.0.0.1", cbSessPort);
    expect(forwarded).toEqual([]);

    // 4. handleCallbackRequest rechecks peers.target(deviceId) before forwarding over Mesh mTLS.
    sessionAlive = true;
    await bridge3.syncFromProviderResponse(
      { deviceId, clientScope: "222200002222000022220002", sessionId: "sess-cb-dev" },
      { kind: "auth_action", vendor: "codex", action: "start" },
      waitingBrowserItem("codex", "f-cb-dev", cbDevPort, "st_cb_dev"),
    );
    expect(bridge3.activeCount()).toBe(1);
    peerTrusted = false;
    const deadDevRes = await sendRawLoopback("127.0.0.1", cbDevPort, "/auth/callback?code=c2&state=st_cb_dev");
    expect(deadDevRes.status).toBe(502);
    expect(bridge3.activeCount()).toBe(0);
    await expectPortClosed("127.0.0.1", cbDevPort);
    expect(forwarded).toEqual([]);

    // 5. releaseForSession aborts an already in-flight forwardSubmit for that session.
    peerTrusted = true;
    await bridge3.syncFromProviderResponse(
      { deviceId, clientScope: "222200002222000022220003", sessionId: "sess-cb-abort" },
      { kind: "auth_action", vendor: "deepseek", action: "start" },
      waitingBrowserItem("deepseek", "f-cb-abort", cbAbortPort, "st_cb_abort"),
    );
    const reqPromise = sendRawLoopback("127.0.0.1", cbAbortPort, "/auth/callback?code=c3&state=st_cb_abort").catch(() => null);
    await forwardStarted.promise;
    await bridge3.releaseForSession("sess-cb-abort");
    await reqPromise;
    expect(forwardAborted).toBe(true);
    await expectPortClosed("127.0.0.1", cbAbortPort);

    // 6. pruneUntrustedDevices immediately closes bridges whose peers.target became null.
    const prunePort = await allocateFreePort();
    await bridge3.syncFromProviderResponse(
      { deviceId, clientScope: "222200002222000022220004", sessionId: "sess-prune" },
      { kind: "auth_action", vendor: "agy", action: "start" },
      waitingBrowserItem("agy", "f-prune", prunePort, "st_prune"),
    );
    expect(bridge3.activeCount()).toBe(1);
    peerTrusted = false;
    await bridge3.pruneUntrustedDevices();
    expect(bridge3.activeCount()).toBe(0);
    await expectPortClosed("127.0.0.1", prunePort);
  });

  it("enforces bounded invalidation epochs and per-instance revision eviction floors while keeping fresh tokens and new instances valid", async () => {
    expect(MAX_REMOTE_OAUTH_BRIDGE_INVALIDATIONS).toBe(256);
    expect(MAX_REMOTE_OAUTH_BRIDGE_INSTANCES).toBe(16);
    expect(MAX_REMOTE_OAUTH_BRIDGE_FORWARDED_FLOWS).toBe(64);
    const deviceId = randomUUID();
    const bridge = createRemoteOAuthLoopbackBridge({
      peers: { target: (id) => (id === deviceId ? { name: "Tokyo", agent: {} as never } : null) },
      maxInvalidations: 3,
      forwardSubmit: async () => ({ ok: true, status: 200 }),
    });
    openBridges.push(bridge);

    const staleToken = bridge.beginSync();
    await bridge.releaseForSession("sess-evicted-target");
    for (let i = 0; i < 5; i++) {
      await bridge.releaseForSession(`sess-other-${i}`);
    }

    const [rejectedPort, freshPort, evictedRevPort, freshRevPort, restartedInstPort] = (await allocateFreePorts(5)) as [
      number,
      number,
      number,
      number,
      number,
    ];
    await bridge.syncFromProviderResponse(
      { deviceId, clientScope: "333300003333000033330001", sessionId: "sess-evicted-target" },
      { kind: "auth_action", vendor: "agy", action: "start" },
      waitingBrowserItem("agy", "f-evicted-old", rejectedPort, "st_ev_old", "127.0.0.1", { epoch: 1, instance: "inst-ev-1", seq: 1 }),
      staleToken,
    );
    expect(bridge.activeCount()).toBe(0);
    await expectPortClosed("127.0.0.1", rejectedPort);

    const freshToken = bridge.beginSync();
    await bridge.syncFromProviderResponse(
      { deviceId, clientScope: "333300003333000033330002", sessionId: "sess-fresh-after-evict" },
      { kind: "auth_action", vendor: "agy", action: "start" },
      waitingBrowserItem("agy", "f-fresh-after-evict", freshPort, "st_ev_fresh", "127.0.0.1", { epoch: 1, instance: "inst-ev-1", seq: 2 }),
      freshToken,
    );
    expect(bridge.activeCount()).toBe(1);
    expect((await sendRawLoopback("127.0.0.1", freshPort, "/favicon.ico")).status).toBe(204);

    for (let i = 0; i < 5; i++) {
      await bridge.syncFromProviderResponse(
        { deviceId, clientScope: `33330000333300003333002${i}`, sessionId: "sess-evict-order" },
        { kind: "auth_action", vendor: "claude", action: "logout" },
        makeProviderItem({ vendor: "claude", authFlow: null, authRevision: { epoch: 1, instance: "inst-ev-1", seq: 10 + i } }),
        bridge.beginSync(),
      );
    }
    await bridge.syncFromProviderResponse(
      { deviceId, clientScope: "333300003333000033330010", sessionId: "sess-evict-order" },
      { kind: "auth_action", vendor: "claude", action: "start" },
      waitingBrowserItem("claude", "f-evict-rev-old", evictedRevPort, "st_eo_old", "127.0.0.1", { epoch: 1, instance: "inst-ev-1", seq: 9 }),
      bridge.beginSync(),
    );
    await expectPortClosed("127.0.0.1", evictedRevPort);

    await bridge.syncFromProviderResponse(
      { deviceId, clientScope: "333300003333000033330010", sessionId: "sess-evict-order" },
      { kind: "auth_action", vendor: "claude", action: "start" },
      waitingBrowserItem("claude", "f-evict-rev-fresh", freshRevPort, "st_eo_fresh", "127.0.0.1", { epoch: 1, instance: "inst-ev-1", seq: 20 }),
      bridge.beginSync(),
    );
    expect((await sendRawLoopback("127.0.0.1", freshRevPort, "/favicon.ico")).status).toBe(204);

    await bridge.syncFromProviderResponse(
      { deviceId, clientScope: "333300003333000033330099", sessionId: "sess-evict-reset" },
      { kind: "auth_action", vendor: "codex", action: "start" },
      waitingBrowserItem("codex", "f-restarted-inst", restartedInstPort, "st_er_new", "127.0.0.1", { epoch: 2, instance: "inst-ev-2", seq: 1 }),
      bridge.beginSync(),
    );
    expect((await sendRawLoopback("127.0.0.1", restartedInstPort, "/favicon.ico")).status).toBe(204);
    await expectPortClosed("127.0.0.1", freshRevPort);
  });

  it("Nit 1: responds immediately with 503 when 127.0.0.1 is hit while dual-stack localhost bind awaits ::1", async () => {
    const port = await allocateFreePort();
    const deviceId = randomUUID();
    const ipv6Entered = createDeferred();
    const releaseIpv6 = createDeferred();
    const forwarded: string[] = [];

    const bridge = createRemoteOAuthLoopbackBridge({
      peers: { target: (id) => (id === deviceId ? { name: "Tokyo", agent: {} as never } : null) },
      listenHost: async (host, p, onRequest) => {
        if (host === "::1") {
          ipv6Entered.resolve();
          await releaseIpv6.promise;
        }
        return listenLoopbackHost(host, p, onRequest);
      },
      forwardSubmit: async (_target, _vendor, _scope, body) => {
        forwarded.push(body.input);
        return { ok: true, status: 200 };
      },
    });
    openBridges.push(bridge);

    const syncPromise = bridge.syncFromProviderResponse(
      { deviceId, clientScope: "444400004444000044440001", sessionId: "sess-dual-503" },
      { kind: "auth_action", vendor: "agy", action: "start" },
      waitingBrowserItem("agy", "f-dual-503", port, "st_dual_503", "localhost"),
    );

    await ipv6Entered.promise;
    const earlyRes = await sendRawLoopback("127.0.0.1", port, "/auth/callback?code=early&state=st_dual_503", {
      hostHeader: `localhost:${port}`,
    });
    expect(earlyRes.status).toBe(503);
    expect(earlyRes.headers["cache-control"]).toBe("no-store");
    expect(earlyRes.headers["referrer-policy"]).toBe("no-referrer");
    expect(forwarded).toEqual([]);

    releaseIpv6.resolve();
    await syncPromise;
    expect(bridge.activeCount()).toBe(1);

    const finalRes = await sendRawLoopback("127.0.0.1", port, "/auth/callback?code=ok_after_bind&state=st_dual_503", {
      hostHeader: `localhost:${port}`,
    });
    expect(finalRes.status).toBe(200);
    expect(forwarded).toEqual([`http://localhost:${port}/auth/callback?code=ok_after_bind&state=st_dual_503`]);
    expect(bridge.activeCount()).toBe(0);
    await expectPortClosed("127.0.0.1", port);
  });

  it("Nit 2: pre-admission rejects concurrent binds above MAX_REMOTE_OAUTH_BRIDGES before calling listenHost", async () => {
    const deviceId = randomUUID();
    const totalRequests = MAX_REMOTE_OAUTH_BRIDGES + 4;
    const ports = await allocateFreePorts(totalRequests);

    const attemptedPorts: number[] = [];
    const capReached = createDeferred();
    const releaseBinds = createDeferred();

    const bridge = createRemoteOAuthLoopbackBridge({
      peers: { target: (id) => (id === deviceId ? { name: "Tokyo", agent: {} as never } : null) },
      listenHost: async (host, port, onRequest) => {
        const order = attemptedPorts.push(port);
        if (order === MAX_REMOTE_OAUTH_BRIDGES) capReached.resolve();
        if (order <= MAX_REMOTE_OAUTH_BRIDGES) await releaseBinds.promise;
        return listenLoopbackHost(host, port, onRequest);
      },
      forwardSubmit: async () => ({ ok: true, status: 200 }),
    });
    openBridges.push(bridge);

    const firstWave = ports.slice(0, MAX_REMOTE_OAUTH_BRIDGES).map((port, i) =>
      bridge.syncFromProviderResponse(
        { deviceId, clientScope: `55550000555500005555000${i}`, sessionId: `sess-cap-${i}` },
        { kind: "auth_action", vendor: "agy", action: "start" },
        waitingBrowserItem("agy", `f-pre-${i}`, port, `st_pre_${i}`),
      ),
    );
    await capReached.promise;

    // While all MAX_REMOTE_OAUTH_BRIDGES slots are mid-bind, overflow requests must be rejected pre-admission without calling listenHost.
    const overflowWave = ports.slice(MAX_REMOTE_OAUTH_BRIDGES).map((port, idx) => {
      const i = MAX_REMOTE_OAUTH_BRIDGES + idx;
      return bridge.syncFromProviderResponse(
        { deviceId, clientScope: `66660000666600006666000${idx}`, sessionId: `sess-over-${idx}` },
        { kind: "auth_action", vendor: "agy", action: "start" },
        waitingBrowserItem("agy", `f-pre-${i}`, port, `st_pre_${i}`),
      );
    });
    await Promise.all(overflowWave);
    expect(attemptedPorts).toHaveLength(MAX_REMOTE_OAUTH_BRIDGES);

    releaseBinds.resolve();
    await Promise.all(firstWave);
    expect(bridge.activeCount()).toBe(MAX_REMOTE_OAUTH_BRIDGES);
    expect(attemptedPorts).toHaveLength(MAX_REMOTE_OAUTH_BRIDGES);
    for (const overflowPort of ports.slice(MAX_REMOTE_OAUTH_BRIDGES)) {
      await expectPortClosed("127.0.0.1", overflowPort);
    }
  });
});

function providersListPayload(providers: ProviderStatusItem[]): ProvidersStatusResponse {
  return {
    platform: "linux",
    gitInstalled: true,
    canInstallGit: false,
    gitJob: null,
    providers,
  };
}

async function startPeerRoutesHarness(options: {
  deviceId: string;
  onUpstream: (req: IncomingMessage, res: ServerResponse) => void;
  isTrusted?: () => boolean;
  mesh?: PeerRoutesOptions["mesh"];
}) {
  const upstream = createServer(options.onUpstream);
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
  const upPort = (upstream.address() as AddressInfo).port;

  const agent = new Agent({ keepAlive: false });
  const origCreateConnection = (agent as unknown as { createConnection: Function }).createConnection;
  (agent as unknown as { createConnection: Function }).createConnection = (
    opts: Record<string, unknown>,
    cb?: unknown,
  ) => origCreateConnection.call(agent, { ...opts, host: "127.0.0.1", port: upPort }, cb);

  const Fastify = (await import("fastify")).default;
  const app = Fastify({ logger: false });
  await app.register(peerRoutes, {
    peers: {
      selfId: randomUUID() as never,
      list: () => [],
      target: (id) =>
        id === options.deviceId && (options.isTrusted ? options.isTrusted() : true)
          ? { name: "Tokyo", agent }
          : null,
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
    ...(options.mesh ? { mesh: options.mesh } : {}),
    peerOf: () => undefined,
    clientScopeOf: () => "111122223333444455556666",
    sameMachineOf: () => true,
    sessionOf: () => "sess-mac-1",
    isSessionActive: () => true,
    trackSocket: () => {},
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const appPort = (app.server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${appPort}`;
  const boundPorts = new Set<number>([upPort, appPort]);

  const close = async () => {
    await app.close();
    agent.destroy();
    upstream.closeAllConnections?.();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  };

  return { app, baseUrl, boundPorts, close };
}

describe("Symmetric stale GET, old auth/start, and auth/submit ordering races", () => {
  it("keeps newly bound bridges alive across stale GET null, ownedByOtherClient, missing vendor, starting, retired F_old, unretired F_old, and terminal F_old", async () => {
    const deviceId = randomUUID();
    const inst = "inst-sym-1";
    const rev = (seq: number): ProviderAuthRevision => ({ epoch: 1, instance: inst, seq });
    const ctx = { deviceId, clientScope: "aaaa1111bbbb2222cccc3333", sessionId: "sess-sym" };
    const forwarded: Array<{ vendor: string; flowId: string; input: string }> = [];
    const bridge = createRemoteOAuthLoopbackBridge({
      peers: { target: (id) => (id === deviceId ? { name: "Tokyo", agent: {} as never } : null) },
      forwardSubmit: async (_target, vendor, _scope, body) => {
        forwarded.push({ vendor, flowId: body.flowId, input: body.input });
        return { ok: true, status: 200 };
      },
    });
    openBridges.push(bridge);

    const portA1 = await allocateFreePort();
    const slowGetA1 = bridge.beginSync();
    const startA1 = bridge.beginSync();
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      waitingBrowserItem("agy", "flow-A1", portA1, "st_A1", "127.0.0.1", rev(2)),
      startA1,
    );
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "status_list" },
      providersListPayload([makeProviderItem({ vendor: "agy", authFlow: null, authRevision: rev(1) })]),
      slowGetA1,
    );
    expect(bridge.activeCount()).toBe(1);
    const cbA1 = await sendRawLoopback("127.0.0.1", portA1, "/auth/callback?code=cA1&state=st_A1");
    expect(cbA1.status).toBe(200);
    expect(forwarded.at(-1)?.flowId).toBe("flow-A1");

    const portA2 = await allocateFreePort();
    const slowGetA2 = bridge.beginSync();
    const startA2 = bridge.beginSync();
    const itemA2 = waitingBrowserItem("agy", "flow-A2", portA2, "st_A2", "127.0.0.1", rev(4));
    await bridge.syncFromProviderResponse(ctx, { kind: "auth_action", vendor: "agy", action: "start" }, itemA2, startA2);
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "status_list" },
      providersListPayload([
        makeProviderItem({
          vendor: "agy",
          authRevision: rev(3),
          authFlow: { ...itemA2.authFlow!, flowId: "flow-other", ownedByOtherClient: true, authorizeUrl: null },
        }),
      ]),
      slowGetA2,
    );
    expect((await sendRawLoopback("127.0.0.1", portA2, "/auth/callback?code=cA2&state=st_A2")).status).toBe(200);

    const portA3 = await allocateFreePort();
    const slowGetA3 = bridge.beginSync();
    const startA3 = bridge.beginSync();
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      waitingBrowserItem("agy", "flow-A3", portA3, "st_A3", "127.0.0.1", rev(5)),
      startA3,
    );
    await bridge.syncFromProviderResponse(ctx, { kind: "status_list" }, providersListPayload([]), slowGetA3);
    expect(bridge.activeCount()).toBe(1);
    expect((await sendRawLoopback("127.0.0.1", portA3, "/favicon.ico")).status).toBe(204);
    await bridge.syncFromProviderResponse(ctx, { kind: "status_list" }, providersListPayload([]), bridge.beginSync());
    expect(bridge.activeCount()).toBe(0);
    await expectPortClosed("127.0.0.1", portA3);

    const portB = await allocateFreePort();
    const slowGetB = bridge.beginSync();
    const startB = bridge.beginSync();
    const itemB = waitingBrowserItem("agy", "flow-B", portB, "st_B", "127.0.0.1", rev(7));
    await bridge.syncFromProviderResponse(ctx, { kind: "auth_action", vendor: "agy", action: "start" }, itemB, startB);
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "status_list" },
      providersListPayload([makeProviderItem({ vendor: "agy", authRevision: rev(6), authFlow: { ...itemB.authFlow!, phase: "starting", authorizeUrl: null } })]),
      slowGetB,
    );
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "status_list" },
      providersListPayload([makeProviderItem({ vendor: "agy", authRevision: rev(6), authFlow: { ...itemB.authFlow!, phase: "starting", authorizeUrl: null } })]),
      bridge.beginSync(),
    );
    expect(bridge.activeCount()).toBe(1);
    expect((await sendRawLoopback("127.0.0.1", portB, "/auth/callback?code=cB&state=st_B")).status).toBe(200);

    const [portB3Old, portB3New] = (await allocateFreePorts(2)) as [number, number];
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      waitingBrowserItem("agy", "flow-B3-old", portB3Old, "st_B3_old", "127.0.0.1", rev(8)),
      bridge.beginSync(),
    );
    const itemB3New = waitingBrowserItem("agy", "flow-B3-new", portB3New, "st_B3_new", "127.0.0.1", rev(10));
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      makeProviderItem({ vendor: "agy", authRevision: rev(9), authFlow: { ...itemB3New.authFlow!, phase: "starting", authorizeUrl: null } }),
      bridge.beginSync(),
    );
    await expectPortClosed("127.0.0.1", portB3Old);
    await bridge.syncFromProviderResponse(ctx, { kind: "status_list" }, providersListPayload([itemB3New]), bridge.beginSync());
    expect((await sendRawLoopback("127.0.0.1", portB3New, "/auth/callback?code=cB3&state=st_B3_new")).status).toBe(200);

    const [portCOld, portCNew] = (await allocateFreePorts(2)) as [number, number];
    const itemCOld = waitingBrowserItem("agy", "flow-C-old", portCOld, "st_C_old", "127.0.0.1", rev(11));
    const itemCNew = waitingBrowserItem("agy", "flow-C-new", portCNew, "st_C_new", "127.0.0.1", rev(12));
    await bridge.syncFromProviderResponse(ctx, { kind: "auth_action", vendor: "agy", action: "start" }, itemCOld, bridge.beginSync());
    const slowGetC = bridge.beginSync();
    await bridge.syncFromProviderResponse(ctx, { kind: "auth_action", vendor: "agy", action: "start" }, itemCNew, bridge.beginSync());
    await bridge.syncFromProviderResponse(ctx, { kind: "status_list" }, providersListPayload([itemCOld]), slowGetC);
    await bridge.syncFromProviderResponse(ctx, { kind: "status_list" }, providersListPayload([itemCOld]), bridge.beginSync());
    expect(bridge.activeCount()).toBe(1);
    await expectPortClosed("127.0.0.1", portCOld);
    expect((await sendRawLoopback("127.0.0.1", portCNew, "/auth/callback?code=cC&state=st_C_new")).status).toBe(200);

    const [portC2Old, portC2New] = (await allocateFreePorts(2)) as [number, number];
    const slowGetC2 = bridge.beginSync();
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      waitingBrowserItem("agy", "flow-C2-new", portC2New, "st_C2_new", "127.0.0.1", rev(14)),
      bridge.beginSync(),
    );
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "status_list" },
      providersListPayload([waitingBrowserItem("agy", "flow-C2-unseen-old", portC2Old, "st_C2_old", "127.0.0.1", rev(13))]),
      slowGetC2,
    );
    await expectPortClosed("127.0.0.1", portC2Old);
    expect((await sendRawLoopback("127.0.0.1", portC2New, "/auth/callback?code=cC2&state=st_C2_new")).status).toBe(200);

    const portD = await allocateFreePort();
    const slowGetD = bridge.beginSync();
    const itemD = waitingBrowserItem("agy", "flow-D-new", portD, "st_D_new", "127.0.0.1", rev(16));
    await bridge.syncFromProviderResponse(ctx, { kind: "auth_action", vendor: "agy", action: "start" }, itemD, bridge.beginSync());
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "status_list" },
      providersListPayload([
        makeProviderItem({
          vendor: "agy",
          authRevision: rev(15),
          authFlow: { ...itemD.authFlow!, flowId: "flow-D-old", phase: "failed", authorizeUrl: null, error: "old error" },
        }),
      ]),
      slowGetD,
    );
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "status_list" },
      providersListPayload([
        makeProviderItem({
          vendor: "agy",
          authRevision: rev(15),
          authFlow: { ...itemD.authFlow!, flowId: "flow-D-expired", phase: "waiting_browser", expiresAt: Date.now() - 10_000 },
        }),
      ]),
      bridge.beginSync(),
    );
    expect(bridge.activeCount()).toBe(1);
    expect((await sendRawLoopback("127.0.0.1", portD, "/favicon.ico")).status).toBe(204);
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "status_list" },
      providersListPayload([makeProviderItem({ vendor: "agy", authRevision: rev(17), authFlow: { ...itemD.authFlow!, phase: "succeeded", authorizeUrl: null } })]),
      bridge.beginSync(),
    );
    expect(bridge.activeCount()).toBe(0);
    await expectPortClosed("127.0.0.1", portD);
  });

  it("orders old POST auth/start #1 vs newer #2, protects POST auth/submit races, validates single-object vendor match, and isolates vendors in status_list", async () => {
    const deviceId = randomUUID();
    const inst = "inst-sym-2";
    const rev = (seq: number): ProviderAuthRevision => ({ epoch: 1, instance: inst, seq });
    const ctx = { deviceId, clientScope: "bbbb1111cccc2222dddd3333", sessionId: "sess-sym-2" };
    const bridge = createRemoteOAuthLoopbackBridge({
      peers: { target: (id) => (id === deviceId ? { name: "Tokyo", agent: {} as never } : null) },
      forwardSubmit: async () => ({ ok: true, status: 200 }),
    });
    openBridges.push(bridge);

    const [portE1, portE2] = (await allocateFreePorts(2)) as [number, number];
    const start1Token = bridge.beginSync();
    const start2Token = bridge.beginSync();
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      waitingBrowserItem("agy", "flow-E2", portE2, "st_E2", "127.0.0.1", rev(2)),
      start2Token,
    );
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      waitingBrowserItem("agy", "flow-E1", portE1, "st_E1", "127.0.0.1", rev(1)),
      start1Token,
    );
    await expectPortClosed("127.0.0.1", portE1);
    expect((await sendRawLoopback("127.0.0.1", portE2, "/auth/callback?code=cE2&state=st_E2")).status).toBe(200);

    const [portE3, portE4] = (await allocateFreePorts(2)) as [number, number];
    const t3 = bridge.beginSync();
    const t4 = bridge.beginSync();
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      waitingBrowserItem("agy", "flow-E3", portE3, "st_E3", "127.0.0.1", rev(3)),
      t3,
    );
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      waitingBrowserItem("agy", "flow-E4", portE4, "st_E4", "127.0.0.1", rev(4)),
      t4,
    );
    await expectPortClosed("127.0.0.1", portE3);
    expect((await sendRawLoopback("127.0.0.1", portE4, "/auth/callback?code=cE4&state=st_E4")).status).toBe(200);

    const portF1 = await allocateFreePort();
    const itemF1 = waitingBrowserItem("agy", "flow-F1", portF1, "st_F1", "127.0.0.1", rev(5));
    await bridge.syncFromProviderResponse(ctx, { kind: "auth_action", vendor: "agy", action: "start" }, itemF1, bridge.beginSync());
    const slowGetF1 = bridge.beginSync();
    const submitF1 = bridge.beginSync();
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "submit" },
      makeProviderItem({ vendor: "agy", authRevision: rev(6), authFlow: { ...itemF1.authFlow!, phase: "verifying", authorizeUrl: null } }),
      submitF1,
    );
    await expectPortClosed("127.0.0.1", portF1);
    await bridge.syncFromProviderResponse(ctx, { kind: "status_list" }, providersListPayload([itemF1]), slowGetF1);
    await expectPortClosed("127.0.0.1", portF1);

    const portF2 = await allocateFreePort();
    const slowSubmitF2 = bridge.beginSync();
    const startF2 = bridge.beginSync();
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      waitingBrowserItem("agy", "flow-F2-new", portF2, "st_F2_new", "127.0.0.1", rev(8)),
      startF2,
    );
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "submit" },
      makeProviderItem({ vendor: "agy", authRevision: rev(7), authFlow: null }),
      slowSubmitF2,
    );
    expect((await sendRawLoopback("127.0.0.1", portF2, "/auth/callback?code=cF2&state=st_F2_new")).status).toBe(200);

    const [portAgy, portClaude] = (await allocateFreePorts(2)) as [number, number];
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "claude", action: "start" },
      waitingBrowserItem("claude", "flow-claude-keep", portClaude, "st_cl_keep", "127.0.0.1", rev(9)),
      bridge.beginSync(),
    );
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      makeProviderItem({ vendor: "claude", authRevision: rev(10), authFlow: null }),
      bridge.beginSync(),
    );
    expect((await sendRawLoopback("127.0.0.1", portClaude, "/favicon.ico")).status).toBe(204);
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "claude", action: "logout" },
      makeProviderItem({ vendor: "claude", authRevision: rev(11), authFlow: null }),
      bridge.beginSync(),
    );

    const slowListMulti = bridge.beginSync();
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "auth_action", vendor: "agy", action: "start" },
      waitingBrowserItem("agy", "flow-agy-multi", portAgy, "st_agy_m", "127.0.0.1", rev(13)),
      bridge.beginSync(),
    );
    await bridge.syncFromProviderResponse(
      ctx,
      { kind: "status_list" },
      providersListPayload([
        makeProviderItem({ vendor: "agy", authRevision: rev(12), authFlow: null }),
        waitingBrowserItem("claude", "flow-claude-multi", portClaude, "st_cl_m", "127.0.0.1", rev(12)),
      ]),
      slowListMulti,
    );
    expect((await sendRawLoopback("127.0.0.1", portAgy, "/auth/callback?code=cAgyM&state=st_agy_m")).status).toBe(200);
    expect((await sendRawLoopback("127.0.0.1", portClaude, "/auth/callback?code=cClM&state=st_cl_m")).status).toBe(200);
  });

  it("peerRoutes E2E: slow GET (before and during auth/start) and stale old POST auth/start #1 never destroy the new bridge", async () => {
    const deviceId = randomUUID();
    const instance = randomUUID();
    let seq = 0;
    let getEntered = createDeferred();
    let releaseGet = createDeferred();
    let holdGet = false;
    let delayedGetPayload: ProvidersStatusResponse = providersListPayload([]);
    let currentFlow: ProviderStatusItem["authFlow"] = null;
    let startHold: { entered: Deferred; release: Deferred; flow: NonNullable<ProviderStatusItem["authFlow"]> } | null = null;
    const submittedFlows: string[] = [];

    const harness = await startPeerRoutesHarness({
      deviceId,
      onUpstream(req, res) {
        if (req.method === "GET" && req.url === "/api/providers") {
          if (holdGet) {
            holdGet = false;
            const capturedSeq = seq;
            const payload: ProvidersStatusResponse = {
              ...delayedGetPayload,
              providers: delayedGetPayload.providers.map((p) => ({ ...p, authRevision: { epoch: 1, instance, seq: capturedSeq } })),
            };
            const gate = releaseGet.promise;
            getEntered.resolve();
            void gate.then(() => {
              res.setHeader("content-type", "application/json");
              res.end(JSON.stringify(payload));
            });
            return;
          }
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(providersListPayload([makeProviderItem({ vendor: "agy", authFlow: currentFlow, authRevision: { epoch: 1, instance, seq } })])));
          return;
        }
        if (req.method === "POST" && req.url === "/api/providers/agy/auth/start") {
          const activeHold = startHold;
          if (activeHold !== null) {
            startHold = null;
            seq += 1;
            const capturedSeq = seq;
            activeHold.entered.resolve();
            void activeHold.release.promise.then(() => {
              res.setHeader("content-type", "application/json");
              res.end(JSON.stringify(makeProviderItem({ vendor: "agy", authFlow: activeHold.flow, authRevision: { epoch: 1, instance, seq: capturedSeq } })));
            });
            return;
          }
          seq += 1;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(makeProviderItem({ vendor: "agy", authFlow: currentFlow, authRevision: { epoch: 1, instance, seq } })));
          return;
        }
        if (req.method === "POST" && req.url === "/api/providers/agy/auth/submit") {
          const chunks: Buffer[] = [];
          req.on("data", (c: Buffer) => chunks.push(c));
          req.on("end", () => {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { flowId: string };
            submittedFlows.push(body.flowId);
            currentFlow = null;
            seq += 1;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(makeProviderItem({ vendor: "agy", authFlow: null, authRevision: { epoch: 1, instance, seq } })));
          });
          return;
        }
        res.statusCode = 404;
        res.end();
      },
    });

    try {
      const staleVariants: Array<{
        name: string;
        buildPayload: (newFlow: NonNullable<ProviderStatusItem["authFlow"]>) => ProvidersStatusResponse;
      }> = [
        { name: "null", buildPayload: () => providersListPayload([makeProviderItem({ vendor: "agy", authFlow: null })]) },
        {
          name: "starting",
          buildPayload: (f) =>
            providersListPayload([makeProviderItem({ vendor: "agy", authFlow: { ...f, phase: "starting", authorizeUrl: null } })]),
        },
        {
          name: "failed-old",
          buildPayload: (f) =>
            providersListPayload([
              makeProviderItem({ vendor: "agy", authFlow: { ...f, flowId: `${f.flowId}-old`, phase: "failed", authorizeUrl: null } }),
            ]),
        },
        { name: "missing-vendor", buildPayload: () => providersListPayload([]) },
      ];

      for (const variant of staleVariants) {
        const port = await allocateFreePort(harness.boundPorts);
        const flowId = `e2e-${variant.name}`;
        const newFlow = waitingBrowserItem("agy", flowId, port, `st_${variant.name}`).authFlow!;
        getEntered = createDeferred();
        releaseGet = createDeferred();
        holdGet = true;
        delayedGetPayload = variant.buildPayload(newFlow);

        const slowGet = fetch(`${harness.baseUrl}/d/${deviceId}/api/providers`);
        await getEntered.promise;

        currentFlow = newFlow;
        const startRes = await fetch(`${harness.baseUrl}/d/${deviceId}/api/providers/agy/auth/start`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ methodId: "browser", remoteHint: true }),
        });
        expect(startRes.status).toBe(200);
        expect((await sendRawLoopback("127.0.0.1", port, "/favicon.ico")).status).toBe(204);

        releaseGet.resolve();
        expect((await slowGet).status).toBe(200);
        expect((await fetch(`${harness.baseUrl}/d/${deviceId}/api/providers`)).status).toBe(200);

        const cbRes = await sendRawLoopback("127.0.0.1", port, `/auth/callback?code=ok_${variant.name}&state=st_${variant.name}`);
        expect(cbRes.status).toBe(200);
        expect(submittedFlows.at(-1)).toBe(flowId);
      }

      const portMid = await allocateFreePort(harness.boundPorts);
      const flowMid = waitingBrowserItem("agy", "e2e-mid-get", portMid, "st_mid").authFlow!;
      const startMidEntered = createDeferred();
      const releaseStartMid = createDeferred();
      startHold = { entered: startMidEntered, release: releaseStartMid, flow: flowMid };

      const startMidPromise = fetch(`${harness.baseUrl}/d/${deviceId}/api/providers/agy/auth/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ methodId: "browser", remoteHint: true }),
      });
      await startMidEntered.promise;

      getEntered = createDeferred();
      releaseGet = createDeferred();
      holdGet = true;
      delayedGetPayload = providersListPayload([makeProviderItem({ vendor: "agy", authFlow: null })]);
      const midGetPromise = fetch(`${harness.baseUrl}/d/${deviceId}/api/providers`);
      await getEntered.promise;

      seq += 1;
      currentFlow = flowMid;
      releaseStartMid.resolve();
      expect((await startMidPromise).status).toBe(200);
      await fetch(`${harness.baseUrl}/d/${deviceId}/api/providers`);
      releaseGet.resolve();
      expect((await midGetPromise).status).toBe(200);
      expect((await sendRawLoopback("127.0.0.1", portMid, "/auth/callback?code=mid&state=st_mid")).status).toBe(200);
      expect(submittedFlows.at(-1)).toBe("e2e-mid-get");

      const [portOld1, portNew2] = (await allocateFreePorts(2, harness.boundPorts)) as [number, number];
      const flowOld1 = waitingBrowserItem("agy", "e2e-start-1", portOld1, "st_s1").authFlow!;
      const flowNew2 = waitingBrowserItem("agy", "e2e-start-2", portNew2, "st_s2").authFlow!;
      const start1Entered = createDeferred();
      const releaseStart1 = createDeferred();
      startHold = { entered: start1Entered, release: releaseStart1, flow: flowOld1 };

      const start1Promise = fetch(`${harness.baseUrl}/d/${deviceId}/api/providers/agy/auth/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ methodId: "browser", remoteHint: true }),
      });
      await start1Entered.promise;

      currentFlow = flowNew2;
      const start2Res = await fetch(`${harness.baseUrl}/d/${deviceId}/api/providers/agy/auth/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ methodId: "browser", remoteHint: true }),
      });
      expect(start2Res.status).toBe(200);

      releaseStart1.resolve();
      expect((await start1Promise).status).toBe(200);
      await expectPortClosed("127.0.0.1", portOld1);
      expect((await sendRawLoopback("127.0.0.1", portNew2, "/auth/callback?code=s2&state=st_s2")).status).toBe(200);
      expect(submittedFlows.at(-1)).toBe("e2e-start-2");

      const [portOld1b, portNew2b] = (await allocateFreePorts(2, harness.boundPorts)) as [number, number];
      const flowOld1b = waitingBrowserItem("agy", "e2e-start-1b", portOld1b, "st_s1b").authFlow!;
      const flowNew2b = waitingBrowserItem("agy", "e2e-start-2b", portNew2b, "st_s2b").authFlow!;
      const s1bEntered = createDeferred();
      const s1bRelease = createDeferred();
      const s2bEntered = createDeferred();
      const s2bRelease = createDeferred();
      startHold = { entered: s1bEntered, release: s1bRelease, flow: flowOld1b };

      const s1bPromise = fetch(`${harness.baseUrl}/d/${deviceId}/api/providers/agy/auth/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ methodId: "browser", remoteHint: true }),
      });
      await s1bEntered.promise;

      startHold = { entered: s2bEntered, release: s2bRelease, flow: flowNew2b };
      const s2bPromise = fetch(`${harness.baseUrl}/d/${deviceId}/api/providers/agy/auth/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ methodId: "browser", remoteHint: true }),
      });
      await s2bEntered.promise;

      s1bRelease.resolve();
      expect((await s1bPromise).status).toBe(200);
      expect((await sendRawLoopback("127.0.0.1", portOld1b, "/favicon.ico")).status).toBe(204);

      s2bRelease.resolve();
      expect((await s2bPromise).status).toBe(200);
      await expectPortClosed("127.0.0.1", portOld1b);
      expect((await sendRawLoopback("127.0.0.1", portNew2b, "/auth/callback?code=s2b&state=st_s2b")).status).toBe(200);
      expect(submittedFlows.at(-1)).toBe("e2e-start-2b");
    } finally {
      await harness.close();
    }
  });

  it("peerRoutes E2E: 400 auth/submit keeps active bridge open and slow auth/submit for F_old never kills newer F_new", async () => {
    const deviceId = randomUUID();
    const instance = randomUUID();
    let seq = 0;
    let flow1!: NonNullable<ProviderStatusItem["authFlow"]>;
    let flow2!: NonNullable<ProviderStatusItem["authFlow"]>;
    let currentFlow: ProviderStatusItem["authFlow"] = null;
    let submitMode: "bad400" | "holdOld" | "ok" = "bad400";
    const oldSubmitEntered = createDeferred();
    const releaseOldSubmit = createDeferred();
    const submittedFlows: string[] = [];

    const harness = await startPeerRoutesHarness({
      deviceId,
      onUpstream(req, res) {
        if (req.method === "POST" && req.url === "/api/providers/agy/auth/start") {
          seq += 1;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(makeProviderItem({ vendor: "agy", authFlow: currentFlow, authRevision: { epoch: 1, instance, seq } })));
          return;
        }
        if (req.method === "POST" && req.url === "/api/providers/agy/auth/submit") {
          const chunks: Buffer[] = [];
          req.on("data", (c: Buffer) => chunks.push(c));
          req.on("end", () => {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { flowId: string };
            if (submitMode === "bad400") {
              res.statusCode = 400;
              res.setHeader("content-type", "application/json");
              res.end(JSON.stringify({ error: "invalid code" }));
              return;
            }
            if (submitMode === "holdOld") {
              submitMode = "ok";
              seq += 1;
              const capturedSeq = seq;
              oldSubmitEntered.resolve();
              void releaseOldSubmit.promise.then(() => {
                res.setHeader("content-type", "application/json");
                res.end(
                  JSON.stringify(
                    makeProviderItem({
                      vendor: "agy",
                      authRevision: { epoch: 1, instance, seq: capturedSeq },
                      authFlow: { ...flow1, phase: "cancelled", authorizeUrl: null },
                    }),
                  ),
                );
              });
              return;
            }
            submittedFlows.push(body.flowId);
            seq += 1;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(makeProviderItem({ vendor: "agy", authFlow: null, authRevision: { epoch: 1, instance, seq } })));
          });
          return;
        }
        res.statusCode = 404;
        res.end();
      },
    });
    const [port1, port2] = (await allocateFreePorts(2, harness.boundPorts)) as [number, number];
    flow1 = waitingBrowserItem("agy", "sub-f1", port1, "st_sub1").authFlow!;
    flow2 = waitingBrowserItem("agy", "sub-f2", port2, "st_sub2").authFlow!;
    currentFlow = flow1;

    try {
      expect(
        (
          await fetch(`${harness.baseUrl}/d/${deviceId}/api/providers/agy/auth/start`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ methodId: "browser", remoteHint: true }),
          })
        ).status,
      ).toBe(200);
      expect((await sendRawLoopback("127.0.0.1", port1, "/favicon.ico")).status).toBe(204);

      const badSubmitRes = await fetch(`${harness.baseUrl}/d/${deviceId}/api/providers/agy/auth/submit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ flowId: "sub-f1", input: "wrong" }),
      });
      expect(badSubmitRes.status).toBe(400);
      expect((await sendRawLoopback("127.0.0.1", port1, "/favicon.ico")).status).toBe(204);

      submitMode = "holdOld";
      const slowOldSubmit = fetch(`${harness.baseUrl}/d/${deviceId}/api/providers/agy/auth/submit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ flowId: "sub-f1", input: "stale" }),
      });
      await oldSubmitEntered.promise;

      currentFlow = flow2;
      expect(
        (
          await fetch(`${harness.baseUrl}/d/${deviceId}/api/providers/agy/auth/start`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ methodId: "browser", remoteHint: true }),
          })
        ).status,
      ).toBe(200);
      await expectPortClosed("127.0.0.1", port1);

      releaseOldSubmit.resolve();
      expect((await slowOldSubmit).status).toBe(200);
      expect((await sendRawLoopback("127.0.0.1", port2, "/auth/callback?code=ok_sub2&state=st_sub2")).status).toBe(200);
      expect(submittedFlows).toEqual(["sub-f2"]);
    } finally {
      await harness.close();
    }
  });

  it("proactively prunes bridges when mesh.trust.onChange removes a device and unsubscribes on app close", async () => {
    let portMesh = 0;
    const remotePm = createFakeRemoteProviderManager({
      authorizeHost: "127.0.0.1",
      authorizePort: () => portMesh,
      authorizePath: "/auth/callback",
      state: "st_trust_prune",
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
    await waitFor(() => mac.mesh.trust.list().length === 2, 10_000);
    portMesh = await allocateFreePort(new Set([urlPort(relay.url), mac.port, tokyo.port]));

    const startRes = await mac.browser(`/d/${tokyo.id}/api/providers/agy/auth/start`, {
      method: "POST",
      body: { methodId: "browser", remoteHint: true },
    });
    expect(startRes.status).toBe(200);
    expect((await sendRawLoopback("127.0.0.1", portMesh, "/favicon.ico")).status).toBe(204);

    mac.mesh.trust.remove(tokyo.id);
    await waitForAsync(() => canBindPort("127.0.0.1", portMesh), 3_000);
    await expectPortClosed("127.0.0.1", portMesh);
    await remotePm.manager.close();

    for (const mode of ["trust", "mesh"] as const) {
      const deviceId = randomUUID();
      let port = 0;
      let trusted = true;
      const listeners = new Set<() => void>();
      const register = (fn: () => void) => {
        listeners.add(fn);
        return () => {
          listeners.delete(fn);
        };
      };
      const baseMesh: NonNullable<PeerRoutesOptions["mesh"]> = {
        status: () => ({ state: "signed_out", lastError: null }),
        startLogin: async () => ({ state: "signed_out", lastError: null }),
        cancelLogin: () => {},
        logout: async () => ({ remoteRevokePending: false }),
        beginApproval: async () => ({ state: "signed_out", lastError: null }),
        answerApproval: async () => ({ state: "signed_out", lastError: null }),
        setCenterPriority: async () => {},
        trustStatements: () => [],
        receiveTrustStatements: () => {},
        leaseSnapshot: () => ({ relayConnected: false, holders: {} }),
      };
      const meshMock: NonNullable<PeerRoutesOptions["mesh"]> =
        mode === "trust" ? { ...baseMesh, trust: { onChange: register } } : { ...baseMesh, onChange: register };

      const harness = await startPeerRoutesHarness({
        deviceId,
        isTrusted: () => trusted,
        mesh: meshMock,
        onUpstream(req, res) {
          if (req.method === "POST" && req.url === "/api/providers/agy/auth/start") {
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(waitingBrowserItem("agy", `f-unsub-${mode}`, port, `st_unsub_${mode}`)));
            return;
          }
          res.statusCode = 404;
          res.end();
        },
      });
      port = await allocateFreePort(harness.boundPorts);

      expect(listeners.size).toBe(1);
      const res = await fetch(`${harness.baseUrl}/d/${deviceId}/api/providers/agy/auth/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ methodId: "browser", remoteHint: true }),
      });
      expect(res.status).toBe(200);
      expect((await sendRawLoopback("127.0.0.1", port, "/favicon.ico")).status).toBe(204);

      trusted = false;
      for (const fn of listeners) fn();
      await waitForAsync(() => canBindPort("127.0.0.1", port), 3_000);
      await expectPortClosed("127.0.0.1", port);

      await harness.close();
      expect(listeners.size).toBe(0);
    }
  });
});
