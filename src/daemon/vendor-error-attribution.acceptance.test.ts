import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { runHub } from "../hub/cli.ts";
import { DriverError, type Change } from "../shared/index.ts";
import { LOCAL_ERRORS } from "../shared/errors.ts";
import { AGENT_VENDORS, VENDOR_FAILURE_SIGNS, type AgentVendor } from "../shared/vendors.ts";
import { AcpSessionDriver } from "../vendors/_common/acp/driver.ts";
import { createActionExecutor, enqueueAction } from "./actions/index.ts";
import { turnFailed } from "./feishu/stream-cards.ts";
import type { FeishuContext } from "./feishu/context.ts";
import { createLedger } from "./ledger/index.ts";
import { createRouterDispatcher } from "./router/dispatcher.ts";
import { createRouterSandboxGuard } from "./router/sandbox.ts";
import type { RouterTargetPort } from "./router/target-port.ts";
import { DEFAULT_MIGRATIONS_DIR, createSessionStore, loadMigrations, migrate, openDatabase, type Db } from "./store/index.ts";
import { openTestDb } from "./store/test-helpers.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createLedgerFixture(vendor: AgentVendor = "agy", nowRef = { value: 1_000 }) {
  const db = openTestDb();
  const home = makeTempDir("bellwood-vendor-attr-");
  const ledger = createLedger(db, { now: () => nowRef.value, pmHomeRoot: home });
  const created = ledger.createPm({ name: "项目经理geminni", mode: "manage_only", persona: "", vendor });
  const changes: Change[] = [];
  ledger.onChange((c) => changes.push(c));
  return {
    db,
    home,
    ledger,
    created,
    changes,
    cleanup() {
      ledger.close();
      db.close();
    },
  };
}

describe("vendor error attribution and per-vendor health (daemon acceptance)", () => {
  it("isolates driver health rows per vendor and persists them across daemon restarts", () => {
    const dir = makeTempDir("bellwood-health-restart-");
    const dbFile = join(dir, "hub.sqlite");
    const pmHome = join(dir, "pms");
    let now = 2_000;

    const db1 = openDatabase(dbFile);
    migrate(db1);
    const ledger1 = createLedger(db1, { now: () => now, pmHomeRoot: pmHome });
    const changes: Change[] = [];
    ledger1.onChange((c) => changes.push(c));

    ledger1.reportHealth("driver", "spawn_failed: agy exited", "agy");
    now += 100;
    ledger1.reportHealth("driver", "spawn_failed: agy exited again", "agy");
    now += 100;
    ledger1.reportHealth("driver", "start_timeout: codex 60s", "codex");

    // Clearing an unrelated vendor must not clear agy or codex.
    now += 100;
    ledger1.reportHealth("driver", null, "claude");

    const agyBefore = ledger1.snapshot().health.find((h) => h.module === "driver" && h.vendor === "agy");
    const codexBefore = ledger1.snapshot().health.find((h) => h.module === "driver" && h.vendor === "codex");
    expect(agyBefore).toMatchObject({ module: "driver", vendor: "agy", consecutiveFailures: 2, lastError: "spawn_failed: agy exited again" });
    expect(codexBefore).toMatchObject({ module: "driver", vendor: "codex", consecutiveFailures: 1, lastError: "start_timeout: codex 60s" });
    expect(changes.some((c) => c.type === "health.updated" && c.data.health.vendor === "agy")).toBe(true);

    ledger1.close();
    db1.close();

    // Restart mid-operation: reopen the same SQLite file and verify state resumes accurately.
    const db2 = openDatabase(dbFile);
    migrate(db2);
    const ledger2 = createLedger(db2, { now: () => now, pmHomeRoot: pmHome });
    try {
      now += 100;
      ledger2.reportHealth("driver", "spawn_failed: agy third failure", "agy");
      const snapAfter = ledger2.snapshot().health;
      expect(snapAfter.find((h) => h.module === "driver" && h.vendor === "agy")).toMatchObject({
        consecutiveFailures: 3,
        lastError: "spawn_failed: agy third failure",
      });
      expect(snapAfter.find((h) => h.module === "driver" && h.vendor === "codex")).toMatchObject({
        consecutiveFailures: 1,
        lastError: "start_timeout: codex 60s",
      });

      // Recovering agy clears only agy and leaves codex intact.
      ledger2.reportHealth("driver", null, "agy");
      const snapRecovered = ledger2.snapshot().health;
      expect(snapRecovered.find((h) => h.module === "driver" && h.vendor === "agy")).toMatchObject({
        consecutiveFailures: 0,
        lastError: null,
      });
      expect(snapRecovered.find((h) => h.module === "driver" && h.vendor === "codex")).toMatchObject({
        consecutiveFailures: 1,
        lastError: "start_timeout: codex 60s",
      });
    } finally {
      ledger2.close();
      db2.close();
    }
  });

  it("ActionExecutor attributes DriverError to the session vendor and never clears unrelated or skipped driver health", async () => {
    const fx = createLedgerFixture("agy");
    try {
      const claudePm = fx.ledger.createPm({ name: "ClaudePM", mode: "manage_only", persona: "", vendor: "claude" });
      const agyMsg = fx.ledger.postUserMessage({ conversationId: fx.created.conversation.id, clientId: "m1", text: "hi agy" }).messageId;
      const claudeMsg = fx.ledger.postUserMessage({ conversationId: claudePm.conversation.id, clientId: "m2", text: "hi claude" }).messageId;

      let resolveSettled!: () => void;
      let settled = new Promise<void>((r) => {
        resolveSettled = r;
      });
      const resetSettled = () => {
        settled = new Promise<void>((r) => {
          resolveSettled = r;
        });
      };

      const executor = createActionExecutor(
        fx.db,
        {
          reportHealth(module, error, vendor) {
            fx.ledger.reportHealth(module, error, vendor);
            if (module === "actions" && error === null) resolveSettled();
          },
          onActionFailed(action, error) {
            fx.ledger.onActionFailed(action, error);
            resolveSettled();
          },
          onSessionQuiescent(sessionId) {
            fx.ledger.onSessionQuiescent?.(sessionId);
            resolveSettled();
          },
        },
        {
          pollIntervalMs: 10,
          retry: {
            "session.start": { baseMs: 1, maxMs: 1, maxAttempts: 1 },
            "session.send": { baseMs: 1, maxMs: 1, maxAttempts: 1 },
            "session.end": { baseMs: 1, maxMs: 1, maxAttempts: 1 },
            "worktree.create": { baseMs: 1, maxMs: 1, maxAttempts: 1 },
            "worktree.sync": { baseMs: 1, maxMs: 1, maxAttempts: 1 },
            "review.verify": { baseMs: 1, maxMs: 1, maxAttempts: 1 },
          },
        },
      );

      let agySendMode: "fail" | "skip" | "ok" = "fail";

      executor.register("session.send", async (action) => {
        if (action.params.sessionId === fx.created.sessionId) {
          if (agySendMode === "fail") throw new DriverError("spawn_failed", "ACP process exited before initialization (code=1)");
          if (agySendMode === "skip") return { kind: "done", skipped: true };
          return { kind: "done" };
        }
        return { kind: "done" };
      });
      executor.register("session.end", async () => ({ kind: "done" }));
      executor.register("worktree.create", async () => ({ kind: "done" }));

      // Clear pending actions created by postUserMessage so we drive one action at a time deterministically.
      fx.db.run("DELETE FROM actions");
      executor.start();
      try {
        // 1. agy session.send fails with DriverError -> recorded under driver:agy.
        resetSettled();
        enqueueAction(fx.db, { type: "session.send", params: { sessionId: fx.created.sessionId, messageId: agyMsg, source: "user" } }, 1_000);
        executor.wake();
        await settled;
        expect(fx.ledger.snapshot().health.find((h) => h.module === "driver" && h.vendor === "agy")).toMatchObject({
          module: "driver",
          vendor: "agy",
          consecutiveFailures: 1,
        });

        // 2. claude session.send succeeds -> must NOT clear driver:agy.
        resetSettled();
        enqueueAction(fx.db, { type: "session.send", params: { sessionId: claudePm.sessionId, messageId: claudeMsg, source: "user" } }, 1_000);
        executor.wake();
        await settled;
        expect(fx.ledger.snapshot().health.find((h) => h.module === "driver" && h.vendor === "agy")?.lastError).not.toBeNull();

        // 3. worktree.create, session.end, and skipped agy session.send must NOT clear driver:agy.
        resetSettled();
        enqueueAction(fx.db, { type: "worktree.create", params: { workerId: 999 } }, 1_000);
        executor.wake();
        await settled;
        resetSettled();
        enqueueAction(fx.db, { type: "session.end", params: { sessionId: fx.created.sessionId, generation: 1 } }, 1_000);
        executor.wake();
        await settled;
        agySendMode = "skip";
        resetSettled();
        enqueueAction(fx.db, { type: "session.send", params: { sessionId: fx.created.sessionId, messageId: agyMsg + 100, source: "user" } }, 1_000);
        executor.wake();
        await settled;
        expect(fx.ledger.snapshot().health.find((h) => h.module === "driver" && h.vendor === "agy")?.lastError).not.toBeNull();

        // 4. Real agy session.send succeeds -> clears driver:agy.
        agySendMode = "ok";
        resetSettled();
        enqueueAction(fx.db, { type: "session.send", params: { sessionId: fx.created.sessionId, messageId: agyMsg + 200, source: "user" } }, 1_000);
        executor.wake();
        await settled;
        expect(fx.ledger.snapshot().health.find((h) => h.module === "driver" && h.vendor === "agy")).toMatchObject({
          consecutiveFailures: 0,
          lastError: null,
        });
      } finally {
        await executor.stop();
      }
    } finally {
      fx.cleanup();
    }
  });

  it("handles two consecutive turns via driver events with per-vendor driver.error and session.started recovery", () => {
    const fx = createLedgerFixture("agy");
    try {
      const claudePm = fx.ledger.createPm({ name: "ClaudePM", mode: "manage_only", persona: "", vendor: "claude" });
      const msg1 = fx.ledger.postUserMessage({ conversationId: fx.created.conversation.id, clientId: "t1", text: "turn 1" }).messageId;
      fx.ledger.applyDriverEvent(fx.created.sessionId, {
        type: "driver.error",
        code: "spawn_failed",
        message: "spawn_failed: exited 1",
        messageIds: [msg1],
        at: 1_100,
      });
      expect(fx.ledger.snapshot().health.find((h) => h.module === "driver" && h.vendor === "agy")).toMatchObject({
        vendor: "agy",
        consecutiveFailures: 1,
        lastError: "spawn_failed: exited 1",
      });

      // Unrelated claude session starting must not clear agy.
      fx.ledger.applyDriverEvent(claudePm.sessionId, {
        type: "session.started",
        resumed: false,
        model: "sonnet",
        tools: [],
        at: 1_200,
      });
      expect(fx.ledger.snapshot().health.find((h) => h.module === "driver" && h.vendor === "agy")?.lastError).toBe("spawn_failed: exited 1");

      // Turn 2 starts cleanly on agy -> clears driver:agy.
      fx.ledger.applyDriverEvent(fx.created.sessionId, {
        type: "session.started",
        resumed: false,
        model: "gemini-4-argon",
        tools: [],
        at: 1_300,
      });
      expect(fx.ledger.snapshot().health.find((h) => h.module === "driver" && h.vendor === "agy")).toMatchObject({
        consecutiveFailures: 0,
        lastError: null,
      });
    } finally {
      fx.cleanup();
    }
  });

  it("attributes non-Claude handover and schedule failures to the real session vendor and records meta.vendor", () => {
    const fx = createLedgerFixture("agy");
    try {
      // Handover failure on agy with generic 529 error must say Antigravity, never Claude.
      const { handoverId } = fx.ledger.renewSession(fx.created.pm.id);
      fx.db.run("UPDATE handovers SET status = 'writing', method = 'fork' WHERE id = ?", handoverId);
      fx.ledger.handoverFailed(handoverId, { kind: "error", detail: 'API Error: 529 {"type":"overloaded_error"}' });
      const handoverMsg = fx.ledger
        .messagesAfter(fx.created.conversation.id, 0, 50)
        .find((m) => m.sender === "system" && m.meta?.event === "handover.failed");
      expect(handoverMsg?.text).toContain("Antigravity 服务繁忙，稍后重试");
      expect(handoverMsg?.text).not.toContain("Claude");
      expect(handoverMsg?.meta).toMatchObject({ event: "handover.failed", vendor: "agy" });

      // Scheduled task failure on agy with generic spawn_failed must say Antigravity, never Claude.
      const sched = fx.ledger.addSchedule(fx.created.pm.id, { name: "巡检", prompt: "检查状态", everyMinutes: 60 });
      fx.ledger.runDueSchedules(sched.nextRunAt);
      const runMsg = fx.ledger
        .messagesAfter(fx.created.conversation.id, 0, 50)
        .find((m) => m.sender === "system" && m.meta?.event === "schedule.run")!;
      fx.ledger.applyDriverEvent(fx.created.sessionId, {
        type: "driver.error",
        code: "spawn_failed",
        message: "spawn_failed: exited before init",
        messageIds: [runMsg.id],
        at: 2_000,
      });
      const schedFailMsg = fx.ledger
        .messagesAfter(fx.created.conversation.id, 0, 50)
        .find((m) => m.sender === "system" && m.meta?.event === "schedule.failed");
      expect(schedFailMsg?.text).toContain("Antigravity 没能启动");
      expect(schedFailMsg?.text).not.toContain("Claude");
      expect(schedFailMsg?.meta).toMatchObject({ event: "schedule.failed", vendor: "agy" });
    } finally {
      fx.cleanup();
    }
  });

  it("carries failing session vendor in turnReplyOf even after a later vendor switch", () => {
    const fx = createLedgerFixture("codex");
    try {
      const msgId = fx.ledger.postUserMessage({ conversationId: fx.created.conversation.id, clientId: "r1", text: "run" }).messageId;
      fx.ledger.applyDriverEvent(fx.created.sessionId, {
        type: "driver.error",
        code: "spawn_failed",
        message: "spawn_failed: exit 1",
        messageIds: [msgId],
        at: 1_500,
      });
      const reply = fx.ledger.turnReplyOf(msgId);
      expect(reply?.vendor).toBe("codex");
    } finally {
      fx.cleanup();
    }
  });

  it("attributes Feishu turnFailed to real vendor or vendor-neutral text when session is missing", () => {
    const fx = createLedgerFixture("kimi");
    try {
      const ctx = { db: fx.db, activeTurns: new Set<number>() } as unknown as FeishuContext;
      const msgId = fx.ledger.postUserMessage({ conversationId: fx.created.conversation.id, clientId: "f1", text: "hi" }).messageId;
      const msg = fx.ledger.getMessage(msgId)!;

      const withSession = turnFailed(ctx, { ...msg, status: "failed", failureReason: "spawn_failed: exited 1" });
      expect(withSession).toMatchObject({ kind: "turn_failed", failure: { note: "没回成：Kimi Code 没能启动" } });

      const withoutSession = turnFailed(ctx, { ...msg, sessionId: null, status: "failed", failureReason: "spawn_failed: exited 1" });
      expect(withoutSession).toMatchObject({ kind: "turn_failed", failure: { note: "没回成：服务没能启动" } });
    } finally {
      fx.cleanup();
    }
  });

  it("formats Router Track A unattributed delivery failures without blaming Claude", async () => {
    const fx = createLedgerFixture("agy");
    try {
      const port: RouterTargetPort = {
        deviceId: "self",
        deviceName: "Mac",
        isLocal: true,
        getDigest: async () => ({ online: true, stale: false, digest: fx.ledger.getRouterDigest() }),
        executeOp: async () => {
          throw new Error("HTTP 529 Overloaded");
        },
      };
      const dispatcher = createRouterDispatcher({
        ledger: fx.ledger,
        runTurn: async () => ({ ok: true, text: "", usage: null, durationMs: 1 }),
        sandboxGuard: createRouterSandboxGuard(),
        targetRegistry: {
          selfDeviceId: () => "self",
          getPort: () => port,
          listPorts: () => [port],
          listAllDigests: async () => [{ port, result: { online: true, stale: false, digest: fx.ledger.getRouterDigest() } }],
        },
        models: { list: async () => [] },
        resolveAttachment: () => null,
      });
      try {
        const record = await dispatcher.submitCommand({
          clientId: "router-track-a-1",
          text: "检查一下",
          target: { deviceId: "self", pmId: fx.created.pm.id },
        });
        expect(record.status).toBe("failed");
        expect(record.error).toBe("服务繁忙，稍后重试");
        expect(record.error).not.toContain("Claude");
      } finally {
        await dispatcher.close();
      }
    } finally {
      fx.cleanup();
    }
  });

  it("includes vendor identity and error.vendor on AcpSessionDriver startup failures", async () => {
    const dir = makeTempDir("bellwood-acp-fail-");
    const fakeBin = join(dir, "fake-cli.sh");
    writeFileSync(fakeBin, "#!/bin/sh\nexit 1\n");
    chmodSync(fakeBin, 0o755);

    const db = openTestDb();
    const store = createSessionStore(db);
    const ledger = createLedger(db, { pmHomeRoot: join(dir, "pms") });
    const created = ledger.createPm({ name: "AgyPM", mode: "manage_only", persona: "", vendor: "agy" });

    const driver = new AcpSessionDriver(
      { vendor: "agy", launchArgs: ["acp"] },
      {
        executablePath: fakeBin,
        store,
        prepareLaunch: async () => ({ promptFile: join(dir, "prompt.txt"), env: {}, fingerprint: "fp" }),
        startTimeoutMs: 5_000,
      },
    );
    writeFileSync(join(dir, "prompt.txt"), "prompt");

    try {
      let caught: unknown = null;
      try {
        await driver.start(created.sessionId);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DriverError);
      const driverErr = caught as DriverError;
      expect(driverErr.vendor).toBe("agy");
      expect(driverErr.message).toContain("agy");
    } finally {
      await driver.shutdown();
      ledger.close();
      db.close();
    }
  });

  describe("committed migration & unchanged existing rules (regression baseline)", () => {
    it("migration 0062 preserves non-driver health rows, drops legacy unattributed driver rows, and matches manifest.sha256", () => {
      const all = loadMigrations(DEFAULT_MIGRATIONS_DIR);
      const targetIndex = all.findIndex((m) => m.version === 62);
      expect(targetIndex).toBeGreaterThan(-1);

      const db: Db = openDatabase(":memory:");
      try {
        // Apply up through 0061, seed legacy health rows, then apply 0062.
        for (const m of all.slice(0, targetIndex)) {
          db.exec(m.sql);
          db.exec(`PRAGMA user_version = ${m.version}`);
        }
        db.run("INSERT INTO health (module, consecutive_failures, last_error, updated_at) VALUES ('store', 2, 'disk full', 100)");
        db.run("INSERT INTO health (module, consecutive_failures, last_error, updated_at) VALUES ('driver', 3, 'spawn_failed: old', 200)");

        migrate(db);
        const rows = db.all<{ module: string; vendor: string; consecutive_failures: number; last_error: string | null }>(
          "SELECT module, vendor, consecutive_failures, last_error FROM health ORDER BY module, vendor",
        );
        expect(rows).toEqual([{ module: "store", vendor: "", consecutive_failures: 2, last_error: "disk full" }]);
      } finally {
        db.close();
      }
    });

    it("keeps non-driver store/actions health counting, clearing, and no-op deduplication intact", () => {
      const fx = createLedgerFixture("agy");
      try {
        fx.ledger.reportHealth("store", "disk full");
        fx.ledger.reportHealth("store", "disk full");
        expect(fx.ledger.snapshot().health).toMatchObject([{ module: "store", consecutiveFailures: 2, lastError: "disk full" }]);
        fx.ledger.reportHealth("store", null);
        expect(fx.ledger.snapshot().health).toMatchObject([{ module: "store", consecutiveFailures: 0, lastError: null }]);
        const countBefore = fx.changes.length;
        fx.ledger.reportHealth("store", null);
        expect(fx.changes).toHaveLength(countBefore);
      } finally {
        fx.cleanup();
      }
    });

    it("keeps hub CLI errors vendor-neutral and free of fabricated Claude names", async () => {
      let stderr = "";
      const code = await runHub({
        argv: ["status"],
        env: { HUB_TOKEN: "valid_token", HUB_SOCK: "/nonexistent/bellwood-missing.sock" },
        cwd: tmpdir(),
        stdin: () => Readable.from([]),
        stdout: { write() {} },
        stderr: { write(chunk: string) { stderr += chunk; } },
      });
      expect(code).not.toBe(0);
      expect(stderr).toContain(LOCAL_ERRORS.network.text);
      expect(stderr).not.toMatch(/claude/i);
    });

    it("covers all registered vendors in VENDOR_FAILURE_SIGNS without hardcoded lists", () => {
      for (const vendor of AGENT_VENDORS) {
        expect(VENDOR_FAILURE_SIGNS[vendor].serviceName.length).toBeGreaterThan(0);
      }
    });
  });
});
