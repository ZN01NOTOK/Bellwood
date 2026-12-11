import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  API_PATHS,
  compareCausalStamp,
  ROUTER_CONFIG_SYNC_MAX_BYTES,
  ROUTER_SYNC_REV_MAX,
  type Change,
  type DeviceId,
  type RouterConfigSyncPayload,
} from "../../shared/index.ts";
import { createLedger, type SqliteLedger } from "../ledger/index.ts";
import { openStore, type Db } from "../store/index.ts";
import { createRouterConfigSync, routerConfigSyncPayloadSchema } from "./config-sync.ts";

const DEV_A = "00000000-0000-4000-8000-00000000000a" as DeviceId;
const DEV_B = "00000000-0000-4000-8000-00000000000b" as DeviceId;
const DEV_Z = "ffffffff-ffff-4fff-8fff-ffffffffffff" as DeviceId;

interface LedgerFixture {
  dir: string;
  db: Db;
  ledger: SqliteLedger;
  changes: Change[];
  configChangedCount: () => number;
}

const fixtures: LedgerFixture[] = [];

function makeLedger(deviceId: DeviceId, preSeed?: (db: Db) => void): LedgerFixture {
  const dir = mkdtempSync(join(tmpdir(), "router-sync-test-"));
  const { db } = openStore({ stateDir: dir, dbFile: join(dir, "hub.sqlite") });
  preSeed?.(db);
  let notifyCount = 0;
  const ledger = createLedger(db, {
    pmHomeRoot: join(dir, "pms"),
    dataHome: dir,
    deviceId,
    onRouterConfigChanged: () => {
      notifyCount += 1;
    },
  });
  const changes: Change[] = [];
  ledger.onChange((c) => changes.push(c));
  const f: LedgerFixture = { dir, db, ledger, changes, configChangedCount: () => notifyCount };
  fixtures.push(f);
  return f;
}

afterEach(() => {
  while (fixtures.length > 0) {
    const f = fixtures.pop()!;
    f.ledger.close();
    f.db.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

describe("compareCausalStamp", () => {
  it("orders by rev first, treats rev=0 as equal regardless of writer, and tie-breaks equal rev>0 by writer", () => {
    expect(compareCausalStamp({ rev: 0, writer: "" }, { rev: 0, writer: "" })).toBe(0);
    expect(compareCausalStamp({ rev: 1, writer: DEV_A }, { rev: 0, writer: "" })).toBeGreaterThan(0);
    expect(compareCausalStamp({ rev: 2, writer: DEV_A }, { rev: 1, writer: DEV_Z })).toBeGreaterThan(0);
    expect(compareCausalStamp({ rev: 1, writer: DEV_B }, { rev: 1, writer: DEV_A })).toBeGreaterThan(0);
    expect(compareCausalStamp({ rev: 1, writer: DEV_A }, { rev: 1, writer: DEV_A })).toBe(0);
  });
});

describe("ledger router causal sync", () => {
  it("backfills default/empty upgraded machines to rev=0 so a higher-UUID empty peer never overwrites a configured machine", () => {
    const configured = makeLedger(DEV_A, (db) => {
      db.run("INSERT INTO router_settings (id, vendor, model, effort, updated_at) VALUES (1, 'codex', 'gpt-5', 'high', 100)");
      db.run("INSERT INTO router_capability_overrides (item_key, enabled, updated_at) VALUES ('mcp:linear', 0, 100)");
    });
    // DEV_Z has lexicographically larger UUID AND an Auto row (vendor=NULL) with a far-future updated_at.
    const empty = makeLedger(DEV_Z, (db) => {
      db.run("INSERT INTO router_settings (id, vendor, model, effort, updated_at) VALUES (1, NULL, NULL, NULL, 9999999999)");
    });

    const configuredSnap = configured.ledger.exportRouterConfig();
    const emptySnap = empty.ledger.exportRouterConfig();
    expect(configuredSnap.settings).toEqual({ rev: 1, writer: DEV_A, vendor: "codex", model: "gpt-5", effort: "high" });
    expect(configuredSnap.capabilities.rev).toBe(1);
    expect(configuredSnap.capabilities.writer).toBe(DEV_A);
    expect(emptySnap.settings).toEqual({ rev: 0, writer: "", vendor: null, model: null, effort: null });
    expect(emptySnap.capabilities.rev).toBe(0);
    expect(emptySnap.capabilities.writer).toBe("");

    // Empty machine pushing to configured machine must NOT overwrite configured machine.
    const resOnConfigured = configured.ledger.applyRemoteRouterConfig(emptySnap);
    expect(resOnConfigured.changed).toEqual({ settings: false, capabilities: false });
    expect(configured.ledger.getRouterSettings().vendor).toBe("codex");

    // Configured machine's response backfills empty machine without re-triggering onRouterConfigChanged (no ping-pong).
    const resOnEmpty = empty.ledger.applyRemoteRouterConfig(resOnConfigured.config);
    expect(resOnEmpty.changed).toEqual({ settings: true, capabilities: true });
    expect(empty.ledger.getRouterSettings()).toMatchObject({ vendor: "codex", model: "gpt-5", effort: "high", rev: 1, writer: DEV_A });
    expect(empty.ledger.getRouterCapabilityPolicy().overrides).toEqual({ "mcp:linear": false });
    expect(empty.configChangedCount()).toBe(0);
    expect(empty.changes.some((c) => c.type === "router.settings.updated")).toBe(true);
    expect(empty.changes.some((c) => c.type === "router.capabilities.updated")).toBe(true);
  });

  it("increments rev on explicit user reset to Auto and emits router.capabilities.updated on router capability edits", () => {
    const a = makeLedger(DEV_A);
    const b = makeLedger(DEV_B);

    const first = a.ledger.updateRouterSettings({ vendor: "claude", model: "sonnet", effort: "medium" });
    expect(first.rev).toBe(1);
    expect(first.writer).toBe(DEV_A);
    expect(a.configChangedCount()).toBe(1);

    // Sync to B.
    b.ledger.applyRemoteRouterConfig(a.ledger.exportRouterConfig());
    expect(b.ledger.getRouterSettings()).toMatchObject({ vendor: "claude", rev: 1, writer: DEV_A });

    // Explicit user switch back to Auto increments rev to 2 and overwrites A.
    const reset = b.ledger.updateRouterSettings({ vendor: null, model: null, effort: null });
    expect(reset.rev).toBe(2);
    expect(reset.writer).toBe(DEV_B);
    expect(b.configChangedCount()).toBe(1);

    const applied = a.ledger.applyRemoteRouterConfig(b.ledger.exportRouterConfig());
    expect(applied.changed.settings).toBe(true);
    expect(a.ledger.getRouterSettings()).toMatchObject({ vendor: null, model: null, effort: null, rev: 2, writer: DEV_B });

    // Local router capabilities patch bumps capabilities rev, emits router.capabilities.updated, and notifies sync.
    a.ledger.patchCapabilities({ kind: "router" }, { set: { "skill:demo": true } });
    expect(a.configChangedCount()).toBe(2);
    expect(a.changes.at(-1)?.type).toBe("router.capabilities.updated");
    expect(a.ledger.exportRouterConfig().capabilities).toMatchObject({
      rev: 1,
      writer: DEV_A,
      policy: { overrides: { "skill:demo": true } },
    });
  });

  it("deterministically breaks equal-rev concurrent edits by writer UUID without wall-clock dependence", () => {
    const a = makeLedger(DEV_A);
    const b = makeLedger(DEV_B);

    a.ledger.updateRouterSettings({ vendor: "claude", model: null, effort: null });
    b.ledger.updateRouterSettings({ vendor: "codex", model: null, effort: null });

    // Both at rev=1; DEV_B > DEV_A lexicographically so both converge to DEV_B.
    const onA = a.ledger.applyRemoteRouterConfig(b.ledger.exportRouterConfig());
    const onB = b.ledger.applyRemoteRouterConfig(a.ledger.exportRouterConfig());
    expect(onA.changed.settings).toBe(true);
    expect(onB.changed.settings).toBe(false);
    expect(a.ledger.getRouterSettings()).toMatchObject({ vendor: "codex", rev: 1, writer: DEV_B });
    expect(b.ledger.getRouterSettings()).toMatchObject({ vendor: "codex", rev: 1, writer: DEV_B });
  });

  it("refuses a local edit past the rev cap after a peer sends the max accepted rev, keeping the ledger readable", () => {
    const a = makeLedger(DEV_A);
    const peer = a.ledger.exportRouterConfig();
    const maxed: RouterConfigSyncPayload = {
      settings: { ...peer.settings, rev: ROUTER_SYNC_REV_MAX, writer: DEV_B, vendor: "codex", model: null, effort: null },
      capabilities: { ...peer.capabilities, rev: ROUTER_SYNC_REV_MAX, writer: DEV_B },
    };
    expect(routerConfigSyncPayloadSchema.safeParse(maxed).success).toBe(true);
    a.ledger.applyRemoteRouterConfig(maxed);

    expect(() => a.ledger.updateRouterSettings({ vendor: "claude", model: null, effort: null })).toThrow(/上限/);
    expect(() => a.ledger.patchCapabilities({ kind: "router" }, { set: { "skill:demo": true } })).toThrow(/上限/);

    expect(a.ledger.getRouterSettings()).toMatchObject({ vendor: "codex", rev: ROUTER_SYNC_REV_MAX, writer: DEV_B });
    expect(a.ledger.exportRouterConfig().capabilities).toMatchObject({ rev: ROUTER_SYNC_REV_MAX, writer: DEV_B });
    expect(() => a.ledger.snapshot()).not.toThrow();
  });
});

describe("routerConfigSyncPayloadSchema", () => {
  it("rejects rev=0 with non-empty writer, rev>0 with invalid writer, and invalid capability keys", () => {
    const valid: RouterConfigSyncPayload = {
      settings: { rev: 0, writer: "", vendor: null, model: null, effort: null },
      capabilities: { rev: 1, writer: DEV_A, policy: { base: { skill: "all", mcp: "all", connector: "all" }, overrides: { "mcp:ok": false } } },
    };
    expect(routerConfigSyncPayloadSchema.safeParse(valid).success).toBe(true);
    expect(
      routerConfigSyncPayloadSchema.safeParse({
        ...valid,
        settings: { ...valid.settings, rev: 0, writer: DEV_A },
      }).success,
    ).toBe(false);
    expect(
      routerConfigSyncPayloadSchema.safeParse({
        ...valid,
        settings: { ...valid.settings, rev: 1, writer: "not-a-uuid" },
      }).success,
    ).toBe(false);
    expect(
      routerConfigSyncPayloadSchema.safeParse({
        ...valid,
        capabilities: {
          ...valid.capabilities,
          policy: { ...valid.capabilities.policy, overrides: { "bad key": false } },
        },
      }).success,
    ).toBe(false);
  });

  it("rejects a rev above the cap in either domain so a peer cannot push the local counter past safe integers", () => {
    const valid: RouterConfigSyncPayload = {
      settings: { rev: ROUTER_SYNC_REV_MAX, writer: DEV_A, vendor: null, model: null, effort: null },
      capabilities: { rev: ROUTER_SYNC_REV_MAX, writer: DEV_A, policy: { base: { skill: "all", mcp: "all", connector: "all" }, overrides: {} } },
    };
    expect(routerConfigSyncPayloadSchema.safeParse(valid).success).toBe(true);
    expect(
      routerConfigSyncPayloadSchema.safeParse({ ...valid, settings: { ...valid.settings, rev: Number.MAX_SAFE_INTEGER } }).success,
    ).toBe(false);
    expect(
      routerConfigSyncPayloadSchema.safeParse({ ...valid, capabilities: { ...valid.capabilities, rev: ROUTER_SYNC_REV_MAX + 1 } }).success,
    ).toBe(false);
  });
});

const trustedEntry = (id: DeviceId) => ({
  id,
  name: id,
  platform: "linux",
  fingerprint: "0".repeat(64) as never,
  certPem: "",
  approvedBy: null,
  since: 1,
});

describe("createRouterConfigSync", () => {
  it("converges bidirectionally in 1 RTT via PUT, caches 404 peers until reconnect, aborts on trust revoke, and drains on close", async () => {
    const a = makeLedger(DEV_A);
    const b = makeLedger(DEV_B);
    a.ledger.updateRouterSettings({ vendor: "claude", model: null, effort: null });
    b.ledger.patchCapabilities({ kind: "router" }, { set: { "mcp:beta": true } });

    let trusted = new Set<DeviceId>([DEV_A, DEV_B]);
    let return404 = false;
    let slowResolve: ((res: Response) => void) | null = null;
    const requests: Array<{ peerId: DeviceId; path: string; method: string; aborted: boolean }> = [];

    const ac = new AbortController();
    const sync = createRouterConfigSync({
      mesh: {
        selfId: DEV_A,
        status: () => ({
          state: "signed_in",
          login: { provider: "github", userId: "1", login: "u" },
          accountId: "acct_aaaaaaaaaaaaaaaaaaaaaaaaaa" as never,
          relayUrl: "https://relay.example",
          relay: "connected",
          devices: [],
          approvals: [],
          centerPriority: [DEV_A, DEV_B],
          feishuHolder: DEV_A,
        }),
        isOnline: (id) => trusted.has(id),
        trust: {
          list: () => [...trusted].map(trustedEntry),
          get: (id) => (trusted.has(id) ? trustedEntry(id) : undefined),
        },
        request: async (peerId, path, init) => {
          const entry = { peerId, path, method: init?.method ?? "GET", aborted: false };
          requests.push(entry);
          init?.signal?.addEventListener("abort", () => {
            entry.aborted = true;
          });
          if (slowResolve !== null) {
            return await new Promise<Response>((resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
              slowResolve = resolve;
            });
          }
          if (return404) return new Response("not found", { status: 404 });
          const body = JSON.parse(String(init?.body ?? "{}")) as RouterConfigSyncPayload;
          const { config } = b.ledger.applyRemoteRouterConfig(body);
          return Response.json({ config });
        },
      },
      exportConfig: () => a.ledger.exportRouterConfig(),
      applyRemoteConfig: (remote) => a.ledger.applyRemoteRouterConfig(remote),
      signal: ac.signal,
      log: () => {},
      retryDelayMs: () => 5,
      peerOnlineDelayMs: 0,
    });

    // 1. 1-RTT bidirectional convergence: A pushes settings rev=1, B replies with capabilities rev=1.
    sync.onPeerOnline(DEV_B);
    await vi.waitFor(() => {
      expect(b.ledger.getRouterSettings().vendor).toBe("claude");
      expect(a.ledger.getRouterCapabilityPolicy().overrides).toEqual({ "mcp:beta": true });
    });
    expect(requests.filter((r) => r.path === API_PATHS.peerRouterConfig && r.method === "PUT")).toHaveLength(1);

    // 2. 404 marks peer unsupported and suppresses follow-up local-change broadcasts until onPeerOnline clears it.
    return404 = true;
    sync.onLocalConfigChanged();
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 10));
    sync.onLocalConfigChanged();
    await new Promise((r) => setTimeout(r, 20));
    expect(requests).toHaveLength(2);

    // 3. Trust revocation aborts an in-flight request and never touches ledger afterwards.
    return404 = false;
    slowResolve = () => {};
    sync.onPeerOnline(DEV_B);
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    const applySpy = vi.spyOn(a.ledger, "applyRemoteRouterConfig");
    trusted = new Set<DeviceId>([DEV_A]);
    sync.onTrustChanged();
    expect(requests[2]!.aborted).toBe(true);
    await sync.close();
    expect(applySpy).not.toHaveBeenCalled();
  });

  it("rejects oversize peer response streams past ROUTER_CONFIG_SYNC_MAX_BYTES without touching ledger", async () => {
    const a = makeLedger(DEV_A);
    const applySpy = vi.spyOn(a.ledger, "applyRemoteRouterConfig");
    const ac = new AbortController();
    const sync = createRouterConfigSync({
      mesh: {
        selfId: DEV_A,
        status: () => ({
          state: "signed_in",
          login: { provider: "github", userId: "1", login: "u" },
          accountId: "acct_aaaaaaaaaaaaaaaaaaaaaaaaaa" as never,
          relayUrl: "https://relay.example",
          relay: "connected",
          devices: [],
          approvals: [],
          centerPriority: [DEV_A, DEV_B],
          feishuHolder: DEV_A,
        }),
        isOnline: () => true,
        trust: {
          list: () => [trustedEntry(DEV_B)],
          get: (id) => (id === DEV_B ? trustedEntry(DEV_B) : undefined),
        },
        request: async () => new Response("x".repeat(ROUTER_CONFIG_SYNC_MAX_BYTES + 128), { status: 200 }),
      },
      exportConfig: () => a.ledger.exportRouterConfig(),
      applyRemoteConfig: (remote) => a.ledger.applyRemoteRouterConfig(remote),
      signal: ac.signal,
      log: () => {},
      retryDelayMs: () => 5,
      peerOnlineDelayMs: 0,
    });

    sync.onPeerOnline(DEV_B);
    await new Promise((r) => setTimeout(r, 30));
    await sync.close();
    expect(applySpy).not.toHaveBeenCalled();
  });

  it("defers the peer-online sync so the first dial sees the peer's LAN candidates, and close() cancels the wait", async () => {
    const a = makeLedger(DEV_A);
    const requests: DeviceId[] = [];
    const make = () =>
      createRouterConfigSync({
        mesh: {
          selfId: DEV_A,
          status: () => ({
            state: "signed_in",
            login: { provider: "github", userId: "1", login: "u" },
            accountId: "acct_aaaaaaaaaaaaaaaaaaaaaaaaaa" as never,
            relayUrl: "https://relay.example",
            relay: "connected",
            devices: [],
            approvals: [],
            centerPriority: [DEV_A, DEV_B],
            feishuHolder: DEV_A,
          }),
          isOnline: () => true,
          trust: {
            list: () => [trustedEntry(DEV_B)],
            get: (id) => (id === DEV_B ? trustedEntry(DEV_B) : undefined),
          },
          request: async (peerId) => {
            requests.push(peerId);
            return Response.json({ config: a.ledger.exportRouterConfig() });
          },
        },
        exportConfig: () => a.ledger.exportRouterConfig(),
        applyRemoteConfig: (remote) => a.ledger.applyRemoteRouterConfig(remote),
        signal: new AbortController().signal,
        log: () => {},
        peerOnlineDelayMs: 40,
      });

    const deferred = make();
    deferred.onPeerOnline(DEV_B);
    await new Promise((r) => setTimeout(r, 10));
    expect(requests).toEqual([]);
    await vi.waitFor(() => expect(requests).toEqual([DEV_B]));
    await deferred.close();

    const closed = make();
    closed.onPeerOnline(DEV_B);
    await closed.close();
    await new Promise((r) => setTimeout(r, 60));
    expect(requests).toEqual([DEV_B]);
  });
});
