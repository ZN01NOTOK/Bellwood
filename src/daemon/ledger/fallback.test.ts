import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AnyActionRow } from "../../shared/actions.ts";
import type { Change } from "../../shared/api.ts";
import { LedgerRequestError } from "../../shared/ledger.ts";
import { PM_ARCHIVE_RETENTION_MS, QUEUED_RECHECK_MS } from "../../shared/limits.ts";
import type { AgentVendor, VendorAvailability } from "../../shared/vendors.ts";
import { createActionExecutor, listActions } from "../actions/index.ts";
import { createSessionSendHandler } from "../handlers.ts";
import { createObservedQuotaStore, type ObservedQuotaStore } from "../quota/observed-quota.ts";
import { createSessionStore } from "../store/session-store.ts";
import { openTestDb } from "../store/test-helpers.ts";
import type { Db } from "../store/index.ts";
import { createLedger, type SqliteLedger } from "./index.ts";
import { fireDueTriggers } from "./trigger-fixture.ts";

let db: Db;
let home: string;
let ledger: SqliteLedger;
let now: number;
let availability: Partial<Record<AgentVendor, VendorAvailability>>;
let observedQuota: ObservedQuotaStore;
let pmId: number;
let convId: number;
let sessionId: number;
let changes: Change[];

function setupLedger() {
  db = openTestDb();
  home = mkdtempSync(join(tmpdir(), "agent-hub-fallback-"));
  now = 10_000;
  availability = { claude: "available", codex: "available", agy: "available" };
  observedQuota = createObservedQuotaStore({ now: () => now });
  ledger = createLedger(db, {
    now: () => now,
    pmHomeRoot: home,
    models: {
      current: () => null,
      availability: (v) => availability[v] ?? "not_installed",
    },
    observedQuota,
  });
  const created = ledger.createPm({ name: "小林", vendor: "claude", persona: "" });
  pmId = created.pm.id;
  convId = created.conversation.id;
  sessionId = created.sessionId;
  changes = [];
  ledger.onChange((c) => changes.push(c));
}

async function apply(sid: number, event: Parameters<SqliteLedger["applyDriverEvent"]>[1]) {
  ledger.applyDriverEvent(sid, event);
  await ledger.settleDriverEvents();
}

function pendingSendsOf(sid: number): Array<Extract<AnyActionRow, { type: "session.send" }>> {
  return listActions(db).filter(
    (a): a is Extract<AnyActionRow, { type: "session.send" }> =>
      a.type === "session.send" && a.status === "pending" && a.params.sessionId === sid,
  );
}

beforeEach(setupLedger);

afterEach(() => {
  ledger.close();
  db.close();
  rmSync(home, { recursive: true, force: true });
});

const QUOTA_ERR = { subtype: "quota_exceeded", message: "API Error: 429 rate_limit_error" };
const BLOCKED_ERR = { subtype: "account_blocked", message: "account_blocked: org disabled" };
const turnEnded = (messageIds: number[], error: { subtype: string; message: string }) => ({
  type: "turn.ended" as const,
  messageIds,
  ok: false as const,
  interrupted: false,
  durationMs: 100,
  error,
  at: ++now,
});

describe("Fallback storage & snapshot contract", () => {
  it("defaults to off globally and default per PM, persists updates, emits WS changes only on change, and cascades on PM purge", () => {
    expect(ledger.snapshot().fallback).toBe("off");
    expect(ledger.snapshot().pms.find((p) => p.id === pmId)?.fallback).toBe("default");

    expect(ledger.setDefaultFallback("codex")).toBe("codex");
    expect(ledger.snapshot().fallback).toBe("codex");
    expect(changes).toEqual([expect.objectContaining({ type: "fallback.updated", data: { vendor: "codex" } })]);

    changes = [];
    expect(ledger.setDefaultFallback("codex")).toBe("codex");
    expect(changes).toEqual([]);

    const pmOff = ledger.setPmFallback(pmId, "off");
    expect(pmOff.fallback).toBe("off");
    expect(changes).toEqual([expect.objectContaining({ type: "pm.updated", data: { pm: expect.objectContaining({ id: pmId, fallback: "off" }) } })]);

    changes = [];
    expect(ledger.setPmFallback(pmId, "agy").fallback).toBe("agy");
    expect(ledger.setPmFallback(pmId, "agy").fallback).toBe("agy");
    expect(changes).toHaveLength(1);

    expect(ledger.setDefaultFallback("off")).toBe("off");
    expect(db.get("SELECT 1 FROM fallback_default")).toBeUndefined();

    // Archived PM cannot change fallback; purge cascades pm_fallbacks.
    ledger.archivePm(pmId);
    expect(() => ledger.setPmFallback(pmId, "default")).toThrowError(LedgerRequestError);
    expect(db.get("SELECT 1 FROM pm_fallbacks WHERE pm_id = ?", pmId)).toBeDefined();
    ledger.purgeExpiredArchivedPms(now + PM_ARCHIVE_RETENTION_MS + 1);
    expect(db.get("SELECT 1 FROM pm_fallbacks WHERE pm_id = ?", pmId)).toBeUndefined();
  });
});

describe("Automatic fallback triggers 1-4 and guards G1-G6", () => {
  it("Trigger 1 (turn.ended): switches PM on zero-side-effect quota failure, preserves FIFO, and marks actor=fallback", async () => {
    ledger.setDefaultFallback("codex");
    const m1 = ledger.postUserMessage({ conversationId: convId, clientId: "m1", text: "检查一下" }).messageId;
    await apply(sessionId, { type: "message.delivered", messageIds: [m1], at: ++now });
    await apply(sessionId, { type: "message.processing", messageIds: [m1], at: ++now });
    const m2 = ledger.postUserMessage({ conversationId: convId, clientId: "m2", text: "补充一句" }).messageId;
    await apply(sessionId, turnEnded([m1], QUOTA_ERR));

    expect(ledger.snapshot().pms.find((p) => p.id === pmId)?.vendor).toBe("codex");
    const nextSessionId = ledger.getMessage(m1)!.sessionId!;
    expect(nextSessionId).not.toBe(sessionId);
    expect(ledger.getMessage(m1)?.status).toBe("queued");
    expect(pendingSendsOf(nextSessionId).map((a) => a.params.messageId)).toEqual([m1, m2]);

    const persona = ledger.getPersona(pmId);
    expect(persona.changes[0]).toMatchObject({ actor: "fallback", vendorBefore: "claude", vendorAfter: "codex" });
    const sysMessages = (ledger.snapshot().conversations.find((c) => c.conversation.id === convId)?.messages ?? []).filter((m) => m.sender === "system");
    expect(sysMessages.some((m) => (m.meta as { event?: string } | null)?.event === "persona.changed" && m.text.includes("自动切换了"))).toBe(true);

    const undo = ledger.revertPersonaChange(persona.changes[0]!.id).change!;
    const revertRows = (ledger.snapshot().conversations.find((c) => c.conversation.id === convId)?.messages ?? []).filter(
      (m) => (m.meta as { revertOf?: number | null } | null)?.revertOf === persona.changes[0]!.id,
    );
    expect(revertRows).toHaveLength(1);
    expect(revertRows[0]!.meta).toMatchObject({ event: "persona.changed", personaChangeId: undo.id });
  });

  it("Trigger 1 + G4: never auto-switches when the failed turn produced text or ran a tool", async () => {
    ledger.setDefaultFallback("codex");
    const m1 = ledger.postUserMessage({ conversationId: convId, clientId: "m1", text: "做点事" }).messageId;
    await apply(sessionId, { type: "message.delivered", messageIds: [m1], at: ++now });
    await apply(sessionId, { type: "message.processing", messageIds: [m1], at: ++now });
    await apply(sessionId, { type: "agent.tool", uuid: "t1", toolUseId: "c1", name: "Bash", input: { command: "ls" }, at: ++now });
    await apply(sessionId, turnEnded([m1], QUOTA_ERR));

    expect(ledger.snapshot().pms.find((p) => p.id === pmId)?.vendor).toBe("claude");
    expect(ledger.getMessage(m1)?.status).toBe("failed");
  });

  it("Trigger 2 (driver.error) and Trigger 3 (onActionFailed handshake 401): auto-switch on auth/quota", async () => {
    ledger.setDefaultFallback("codex");
    const m1 = ledger.postUserMessage({ conversationId: convId, clientId: "m1", text: "握手失败" }).messageId;
    const action = pendingSendsOf(sessionId).find((a) => a.params.messageId === m1)!;
    ledger.onActionFailed(action, "HTTP 401 unauthorized");

    expect(ledger.snapshot().pms.find((p) => p.id === pmId)?.vendor).toBe("codex");
    expect(ledger.getMessage(m1)?.status).toBe("queued");

    // Second PM tests Trigger 2 (driver.error without a running turn; completes switch on session.exited quiescence).
    const pm2 = ledger.createPm({ name: "阿周", vendor: "claude", persona: "" });
    const m2 = ledger.postUserMessage({ conversationId: pm2.conversation.id, clientId: "m2", text: "驱动报错" }).messageId;
    await apply(pm2.sessionId, { type: "message.delivered", messageIds: [m2], at: ++now });
    await apply(pm2.sessionId, { type: "driver.error", code: "quota_exceeded", messageIds: [m2], message: "API Error: 429 rate_limit_error", at: ++now });

    expect(ledger.getPersona(pm2.pm.id).switchingToVendor).toBe("codex");
    expect(ledger.getMessage(m2)?.status).toBe("queued");
    await apply(pm2.sessionId, { type: "session.exited", reason: "crash", exitCode: 1, signal: null, hadResult: false, messageIds: [], at: ++now });
    expect(ledger.snapshot().pms.find((p) => p.id === pm2.pm.id)?.vendor).toBe("codex");
    expect(ledger.getMessage(m2)?.sessionId).not.toBe(pm2.sessionId);
  });

  it("Trigger 4 (handlers.ts fallbackOnHold): returns handover deferral and completes switchIn on executor quiescence", async () => {
    ledger.setDefaultFallback("codex");
    // Seed a queued system message (schedule run) and an active observed quota block on claude.
    ledger.addTrigger(pmId, { name: "巡检", on: "hub clock --every 30m", body: "看看状态" });
    fireDueTriggers(ledger, now + 31 * 60_000);
    const sysAction = pendingSendsOf(sessionId)[0]!;
    expect(sysAction.params.source).toBe("system");

    observedQuota.observeRateLimit(
      "claude",
      { status: "rejected", resetsAt: Math.floor((now + 120_000) / 1000), windows: {} },
      { at: now },
    );

    const sessions = createSessionStore(db);
    const results: Array<{ sessionId: number; kind: string; reason?: string; delayMs?: number }> = [];
    const sendHandler = createSessionSendHandler({
      driver: {
        start: async () => {},
        send: async () => ({ kind: "written" as const }),
        end: async () => {},
        isBusy: () => false,
      },
      ledger,
      sessions,
      observedQuota,
      tokens: { revoke: () => {} },
      now: () => now,
    });

    const executor = createActionExecutor(db, ledger, { now: () => now, pollIntervalMs: 60_000 });
    let switchedDone!: () => void;
    const switched = new Promise<void>((resolve) => {
      switchedDone = resolve;
    });
    executor.register("session.start", async () => ({ kind: "done" }));
    executor.register("session.end", async () => ({ kind: "done" }));
    executor.register("session.send", async (row) => {
      if (row.params.sessionId !== sessionId) {
        switchedDone();
        return { kind: "done" };
      }
      const res = await sendHandler(row);
      results.push({ sessionId: row.params.sessionId, ...res });
      return res;
    });
    executor.start();
    await switched;
    await executor.stop();

    expect(results).toEqual([{ sessionId, kind: "later", delayMs: QUEUED_RECHECK_MS, reason: "handover" }]);
    expect(ledger.snapshot().pms.find((p) => p.id === pmId)?.vendor).toBe("codex");
    expect(ledger.getMessage(sysAction.params.messageId)?.sessionId).not.toBe(sessionId);
  });

  it("G3 & G2: ignores non-quota/auth failures (e.g. account_blocked, network) and respects per-PM off override", async () => {
    ledger.setDefaultFallback("codex");

    const m1 = ledger.postUserMessage({ conversationId: convId, clientId: "m1", text: "账号受限" }).messageId;
    await apply(sessionId, { type: "message.delivered", messageIds: [m1], at: ++now });
    await apply(sessionId, turnEnded([m1], BLOCKED_ERR));
    expect(ledger.snapshot().pms.find((p) => p.id === pmId)?.vendor).toBe("claude");

    ledger.setPmFallback(pmId, "off");
    const m2 = ledger.postUserMessage({ conversationId: convId, clientId: "m2", text: "本PM关了" }).messageId;
    await apply(sessionId, { type: "message.delivered", messageIds: [m2], at: ++now });
    await apply(sessionId, turnEnded([m2], QUOTA_ERR));
    expect(ledger.snapshot().pms.find((p) => p.id === pmId)?.vendor).toBe("claude");
  });

  it("G6: enforces 1-hop limit, ignores memory-only edits, never overrides fallback Undo, and resets after manual switch", async () => {
    ledger.setDefaultFallback("codex");
    const m1 = ledger.postUserMessage({ conversationId: convId, clientId: "m1", text: "第一跳" }).messageId;
    await apply(sessionId, { type: "message.delivered", messageIds: [m1], at: ++now });
    await apply(sessionId, turnEnded([m1], QUOTA_ERR));

    expect(ledger.snapshot().pms.find((p) => p.id === pmId)?.vendor).toBe("codex");
    const s2 = ledger.getMessage(m1)!.sessionId!;

    // Memory-only edit does not reset G6; changing global fallback to agy still does not allow hop #2.
    ledger.editPersona(pmId, { text: "记住一件事" }, { kind: "user" });
    ledger.setDefaultFallback("agy");
    await apply(s2, { type: "message.delivered", messageIds: [m1], at: ++now });
    await apply(s2, turnEnded([m1], QUOTA_ERR));
    expect(ledger.snapshot().pms.find((p) => p.id === pmId)?.vendor).toBe("codex");

    // Undo the fallback switch back to claude (first create fresh pm to test direct Undo cleanly).
    const pm2 = ledger.createPm({ name: "阿明", vendor: "claude", persona: "" });
    ledger.setPmFallback(pm2.pm.id, "codex");
    const u1 = ledger.postUserMessage({ conversationId: pm2.conversation.id, clientId: "u1", text: "触发" }).messageId;
    await apply(pm2.sessionId, { type: "message.delivered", messageIds: [u1], at: ++now });
    await apply(pm2.sessionId, turnEnded([u1], QUOTA_ERR));
    const fbChangeId = ledger.getPersona(pm2.pm.id).revertableChangeId!;
    ledger.revertPersonaChange(fbChangeId);
    expect(ledger.snapshot().pms.find((p) => p.id === pm2.pm.id)?.vendor).toBe("claude");

    // Failing again after Undo must NOT override the user's Undo.
    const u2 = ledger.postUserMessage({ conversationId: pm2.conversation.id, clientId: "u2", text: "撤销后再败" }).messageId;
    const sAfterUndo = ledger.getMessage(u2)!.sessionId!;
    await apply(sAfterUndo, { type: "message.delivered", messageIds: [u2], at: ++now });
    await apply(sAfterUndo, turnEnded([u2], QUOTA_ERR));
    expect(ledger.snapshot().pms.find((p) => p.id === pm2.pm.id)?.vendor).toBe("claude");

    // Explicit manual vendor switch resets the 1-hop budget.
    ledger.editPersona(pm2.pm.id, { vendor: "agy" }, { kind: "user" });
    const u3 = ledger.postUserMessage({ conversationId: pm2.conversation.id, clientId: "u3", text: "手切后限额" }).messageId;
    const sAgy = ledger.getMessage(u3)!.sessionId!;
    await apply(sAgy, { type: "message.delivered", messageIds: [u3], at: ++now });
    await apply(sAgy, turnEnded([u3], QUOTA_ERR));
    expect(ledger.snapshot().pms.find((p) => p.id === pm2.pm.id)?.vendor).toBe("codex");
  });

  it("G1: never auto-switches a side-chat or worker session", async () => {
    ledger.setDefaultFallback("codex");
    const side = ledger.startSideChat({ pmId, clientId: "sc1", title: "聊聊", initialText: "hi" });
    const sideMsgId = side.initialMessageId!;
    const sideSession = ledger.getMessage(sideMsgId)!.sessionId!;
    await apply(sideSession, { type: "message.delivered", messageIds: [sideMsgId], at: ++now });
    await apply(sideSession, turnEnded([sideMsgId], QUOTA_ERR));

    expect(ledger.snapshot().pms.find((p) => p.id === pmId)?.vendor).toBe("claude");
    expect(ledger.getMessage(sideMsgId)?.status).toBe("failed");
  });
});
