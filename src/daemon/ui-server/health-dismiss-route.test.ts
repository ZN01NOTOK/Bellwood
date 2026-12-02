import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGENT_VENDORS, API_PATHS, ENTRY_ONLY_API_PREFIXES, HEALTH_MODULES, type Change } from "../../shared/index.ts";
import { createLedger } from "../ledger/index.ts";
import { startTestAccount, type TestDevice } from "../peers/test-helpers.ts";
import { openTestDb } from "../store/test-helpers.ts";
import type { Db } from "../store/index.ts";
import { FakeLedger } from "./fake-ledger.ts";
import { createUiServer } from "./server.ts";
import { testLogin } from "./test-login.ts";

const TOKEN = "test-token-0123456789abcdef";
const PORT = 4000;
const HOST = `127.0.0.1:${PORT}`;
const ORIGIN = `http://127.0.0.1:${PORT}`;

let staticDir: string;
let uploadsDir: string;
let sentFilesDir: string;
let ledger: FakeLedger;
let db: Db;
let app: FastifyInstance;
let cookie: string;

beforeEach(async () => {
  staticDir = mkdtempSync(join(tmpdir(), "hub-health-static-"));
  uploadsDir = join(mkdtempSync(join(tmpdir(), "hub-health-uploads-")), "uploads");
  sentFilesDir = join(uploadsDir, "..", "sent-files");
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>agent-hub</title>");
  ledger = new FakeLedger();
  db = openTestDb();
  cookie = testLogin(db, PORT).cookie();
  app = createUiServer({ ledger: ledger.asLedger(), token: TOKEN, staticDir, uploadsDir, sentFilesDir, port: PORT, db });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  db.close();
  rmSync(staticDir, { recursive: true, force: true });
  rmSync(join(uploadsDir, ".."), { recursive: true, force: true });
});

function call(body: unknown, headers?: Record<string, string>) {
  return app.inject({
    method: "POST",
    url: API_PATHS.dismissHealth,
    headers: { host: HOST, origin: ORIGIN, cookie, "content-type": "application/json", ...headers },
    payload: JSON.stringify(body),
  });
}

describe("POST /api/state/health/dismiss", () => {
  it("stays in device scope while /api/health remains entry-only", () => {
    expect(ENTRY_ONLY_API_PREFIXES.some((prefix) => API_PATHS.health.startsWith(prefix))).toBe(true);
    expect(ENTRY_ONLY_API_PREFIXES.some((prefix) => API_PATHS.dismissHealth.startsWith(prefix))).toBe(false);
  });

  it("clears failing driver vendors and non-driver modules, broadcasts health.updated, and is idempotent", async () => {
    const changes: Change[] = [];
    const off = ledger.onChange((change) => changes.push(change));
    const api = ledger.asLedger();
    for (const vendor of AGENT_VENDORS) api.reportHealth("driver", `spawn_failed: ${vendor}`, vendor);
    api.reportHealth("driver", "start_timeout: 60s", null);
    for (const module of HEALTH_MODULES) {
      if (module !== "driver") api.reportHealth(module, `${module} failure`);
    }
    changes.length = 0;

    for (const vendor of AGENT_VENDORS) {
      const res = await call({ module: "driver", vendor });
      expect(res.statusCode).toBe(204);
    }
    expect((await call({ module: "driver", vendor: null })).statusCode).toBe(204);
    for (const module of HEALTH_MODULES) {
      if (module !== "driver") expect((await call({ module })).statusCode).toBe(204);
    }

    expect(changes).toHaveLength(AGENT_VENDORS.length + HEALTH_MODULES.length);
    for (const change of changes) {
      expect(change.type).toBe("health.updated");
      if (change.type === "health.updated") {
        expect(change.data.health.consecutiveFailures).toBe(0);
        expect(change.data.health.lastError).toBeNull();
      }
    }

    changes.length = 0;
    expect((await call({ module: "driver", vendor: "pi" })).statusCode).toBe(204);
    expect((await call({ module: "store" })).statusCode).toBe(204);
    expect(changes).toEqual([]);
    off();
  });

  it.each([
    ["missing module", {}],
    ["unknown module", { module: "feishu" }],
    ["unknown vendor", { module: "driver", vendor: "bogus" }],
    ["vendor on non-driver module", { module: "store", vendor: "claude" }],
    ["extra field", { module: "store", extra: true }],
  ])("rejects invalid body (%s) with 400 and does not call reportHealth", async (_label, body) => {
    const res = await call(body);
    expect(res.statusCode).toBe(400);
    expect(ledger.healthCalls).toEqual([]);
  });

  it("enforces cookie auth and matching origin", async () => {
    const unauth = await app.inject({
      method: "POST",
      url: API_PATHS.dismissHealth,
      headers: { host: HOST, origin: ORIGIN, "content-type": "application/json" },
      payload: JSON.stringify({ module: "driver", vendor: "pi" }),
    });
    expect(unauth.statusCode).toBe(401);

    const badOrigin = await call({ module: "driver", vendor: "pi" }, { origin: "http://127.0.0.1:9999" });
    expect(badOrigin.statusCode).toBe(403);
    expect(ledger.healthCalls).toEqual([]);
  });

  it("persists dismissal in SQLite across snapshots and allows later failures on the same (module, vendor) to reappear", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hub-health-sqlite-"));
    const realDb = openTestDb();
    let t = 1_000;
    const realLedger = createLedger(realDb, {
      dataHome: tmp,
      userHome: tmp,
      pmHomeRoot: join(tmp, "pms"),
      worktreesDir: join(tmp, "worktrees"),
      now: () => (t += 100),
    });
    const realCookie = testLogin(realDb, PORT).cookie();
    const realApp = createUiServer({ ledger: realLedger, token: TOKEN, staticDir, uploadsDir, sentFilesDir, port: PORT, db: realDb });
    await realApp.ready();
    try {
      realLedger.reportHealth("driver", "spawn_failed: pi exited", "pi");
      realLedger.reportHealth("driver", "spawn_failed: codex exited", "codex");
      realLedger.reportHealth("store", "disk full");

      const changes: Change[] = [];
      const off = realLedger.onChange((change) => changes.push(change));

      const dismissPi = await realApp.inject({
        method: "POST",
        url: API_PATHS.dismissHealth,
        headers: { host: HOST, origin: ORIGIN, cookie: realCookie, "content-type": "application/json" },
        payload: JSON.stringify({ module: "driver", vendor: "pi" }),
      });
      expect(dismissPi.statusCode).toBe(204);

      expect(changes).toHaveLength(1);
      expect(changes[0]).toMatchObject({
        type: "health.updated",
        data: { health: { module: "driver", vendor: "pi", consecutiveFailures: 0, lastError: null } },
      });

      const afterDismiss = realLedger.snapshot().health;
      expect(afterDismiss.find((h) => h.module === "driver" && h.vendor === "pi")).toMatchObject({
        consecutiveFailures: 0,
        lastError: null,
      });
      expect(afterDismiss.find((h) => h.module === "driver" && h.vendor === "codex")?.lastError).toBe("spawn_failed: codex exited");
      expect(afterDismiss.find((h) => h.module === "store")?.lastError).toBe("disk full");

      realLedger.reportHealth("driver", "spawn_failed: pi crashed again", "pi");
      expect(realLedger.snapshot().health.find((h) => h.module === "driver" && h.vendor === "pi")).toMatchObject({
        consecutiveFailures: 1,
        lastError: "spawn_failed: pi crashed again",
      });
      off();
    } finally {
      await realApp.close();
      realDb.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("clears remote device health through the mesh device proxy and broadcasts health.updated on the peer", async () => {
    const { devices } = await startTestAccount(2);
    const [a, b] = devices as [TestDevice, TestDevice];
    b.ledger.asLedger().reportHealth("driver", "spawn_failed: pi exited", "pi");
    b.ledger.asLedger().reportHealth("store", "disk full");

    const peerChanges: Change[] = [];
    const off = b.ledger.onChange((change) => peerChanges.push(change));

    const res = await a.browser(`/d/${b.id}${API_PATHS.dismissHealth}`, {
      method: "POST",
      body: { module: "driver", vendor: "pi" },
    });
    expect(res.status).toBe(204);
    expect(b.ledger.snapshotValue.health.find((h) => h.module === "driver" && h.vendor === "pi")).toMatchObject({
      consecutiveFailures: 0,
      lastError: null,
    });
    expect(b.ledger.snapshotValue.health.find((h) => h.module === "store")?.lastError).toBe("disk full");
    expect(peerChanges).toContainEqual(
      expect.objectContaining({
        type: "health.updated",
        data: { health: expect.objectContaining({ module: "driver", vendor: "pi", consecutiveFailures: 0, lastError: null }) },
      }),
    );

    const invalidPeer = await a.browser(`/d/${b.id}${API_PATHS.dismissHealth}`, {
      method: "POST",
      body: { module: "store", vendor: "pi" },
    });
    expect(invalidPeer.status).toBe(400);
    off();
  });
});
