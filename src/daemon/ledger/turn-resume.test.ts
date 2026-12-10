import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AnyActionRow } from "../../shared/actions.ts";
import { LedgerRequestError } from "../../shared/ledger.ts";
import { TURN_CONTINUED_TOOLS_MAX } from "../../shared/limits.ts";
import type { AgentVendor, VendorAvailability } from "../../shared/vendors.ts";
import { listActions } from "../actions/index.ts";
import { createObservedQuotaStore, type ObservedQuotaStore } from "../quota/observed-quota.ts";
import { openTestDb } from "../store/test-helpers.ts";
import type { Db } from "../store/index.ts";
import { createLedger, type SqliteLedger } from "./index.ts";

let db: Db;
let home: string;
let ledger: SqliteLedger;
let now: number;
let availability: Partial<Record<AgentVendor, VendorAvailability>>;
let observedQuota: ObservedQuotaStore;
let pmId: number;
let convId: number;
let sessionId: number;

function setupLedger() {
  db = openTestDb();
  home = mkdtempSync(join(tmpdir(), "agent-hub-turn-resume-"));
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
  const created = ledger.createPm({ name: "小林", vendor: "claude", defaultModel: "claude-sonnet-4-6", effort: "high", persona: "" });
  pmId = created.pm.id;
  convId = created.conversation.id;
  sessionId = created.sessionId;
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

function latestTurn() {
  const conv = ledger.snapshot().conversations.find((c) => c.conversation.id === convId);
  return conv?.turns?.at(-1);
}

beforeEach(setupLedger);

afterEach(() => {
  ledger.close();
  db.close();
  rmSync(home, { recursive: true, force: true });
});

const QUOTA_ERR = { subtype: "quota_exceeded", message: "API Error: 429 rate_limit_error" };
const turnEnded = (messageIds: number[], over: { ok: true } | { ok: false; error: { subtype: string; message: string } }) => ({
  type: "turn.ended" as const,
  messageIds,
  interrupted: false,
  durationMs: 100,
  at: ++now,
  ...over,
});

describe("TurnSummary.failureReason", () => {
  it("exposes failureReason even when partial text marked the user message as replied", async () => {
    const { messageId } = ledger.postUserMessage({ conversationId: convId, clientId: "c1", text: "帮我检查日志" });
    await apply(sessionId, { type: "message.delivered", messageIds: [messageId], at: ++now });
    await apply(sessionId, { type: "message.processing", messageIds: [messageId], at: ++now });
    await apply(sessionId, { type: "agent.text", uuid: "u1", text: "我先看了前半段", at: ++now });
    await apply(sessionId, turnEnded([messageId], { ok: false, error: QUOTA_ERR }));

    expect(ledger.getMessage(messageId)?.status).toBe("replied");
    const turn = latestTurn();
    expect(turn).toMatchObject({
      status: "ended",
      outcome: "failed",
      failureReason: "quota_exceeded: API Error: 429 rate_limit_error",
    });
  });
});

describe("retryMessage with vendor switch (zero side effects)", () => {
  it("re-queues before switching vendor so FIFO ordering holds ahead of later queued messages, and records an undoable persona change", async () => {
    const m1 = ledger.postUserMessage({ conversationId: convId, clientId: "m1", text: "第一条" }).messageId;
    await apply(sessionId, { type: "message.delivered", messageIds: [m1], at: ++now });
    await apply(sessionId, { type: "message.processing", messageIds: [m1], at: ++now });
    await apply(sessionId, turnEnded([m1], { ok: false, error: QUOTA_ERR }));

    const m2 = ledger.postUserMessage({ conversationId: convId, clientId: "m2", text: "第二条" }).messageId;
    expect(ledger.getMessage(m1)?.status).toBe("failed");
    expect(ledger.getMessage(m2)?.status).toBe("queued");

    const res = ledger.retryMessage(m1, "codex");
    expect(res).toEqual({ messageId: m1 });

    const pm = ledger.snapshot().pms.find((p) => p.id === pmId)!;
    expect(pm.vendor).toBe("codex");
    expect(pm.defaultModel).toBeNull();
    expect(pm.effort).toBeNull();

    const nextSessionId = ledger.getMessage(m1)!.sessionId!;
    expect(nextSessionId).not.toBe(sessionId);
    expect(pendingSendsOf(sessionId)).toHaveLength(0);
    expect(pendingSendsOf(nextSessionId).map((a) => a.params.messageId)).toEqual([m1, m2]);

    const persona = ledger.getPersona(pmId);
    expect(persona.changes[0]).toMatchObject({ actor: "user", vendorBefore: "claude", vendorAfter: "codex" });
    expect(persona.revertableChangeId).toBe(persona.changes[0]!.id);
  });

  it("rejects cross-vendor retry with 409 when the turn had tool side effects or unhealthy target vendor", async () => {
    const m1 = ledger.postUserMessage({ conversationId: convId, clientId: "m1", text: "跑个工具" }).messageId;
    await apply(sessionId, { type: "message.delivered", messageIds: [m1], at: ++now });
    await apply(sessionId, { type: "message.processing", messageIds: [m1], at: ++now });
    await apply(sessionId, { type: "agent.tool", uuid: "t1", toolUseId: "call-1", name: "Bash", input: { command: "echo hi" }, at: ++now });
    await apply(sessionId, turnEnded([m1], { ok: false, error: QUOTA_ERR }));

    expect(() => ledger.retryMessage(m1, "codex")).toThrowError(LedgerRequestError);
    try {
      ledger.retryMessage(m1, "codex");
    } catch (err) {
      expect((err as LedgerRequestError).code).toBe("conflict");
    }

    // Same-vendor retry remains unchanged.
    expect(ledger.retryMessage(m1)).toEqual({ messageId: m1 });

    // Unhealthy target vendor or same vendor rejected.
    const m2 = ledger.postUserMessage({ conversationId: convId, clientId: "m2", text: "零副作用" }).messageId;
    await apply(sessionId, { type: "message.delivered", messageIds: [m2], at: ++now });
    await apply(sessionId, turnEnded([m2], { ok: false, error: QUOTA_ERR }));

    expect(() => ledger.retryMessage(m2, "claude")).toThrowError(LedgerRequestError);
    observedQuota.observeRateLimit(
      "codex",
      { status: "rejected", resetsAt: Math.floor((now + 60_000) / 1000), windows: {} },
      { at: now },
    );
    expect(() => ledger.retryMessage(m2, "codex")).toThrowError(LedgerRequestError);
  });
});

describe("continueTurn (side-effect turns, ordering, and anti-deadlock)", () => {
  it("injects turn.continued with separated done and unconfirmed tools, caps lines, and places it first on switchIn", async () => {
    const m1 = ledger.postUserMessage({ conversationId: convId, clientId: "m1", text: "改几个文件" }).messageId;
    await apply(sessionId, { type: "message.delivered", messageIds: [m1], at: ++now });
    await apply(sessionId, { type: "message.processing", messageIds: [m1], at: ++now });
    for (let i = 1; i <= TURN_CONTINUED_TOOLS_MAX + 4; i++) {
      await apply(sessionId, { type: "agent.tool", uuid: `d${i}`, toolUseId: `done-${i}`, name: "Bash", input: { command: `cmd-${i}` }, at: ++now });
      await apply(sessionId, { type: "agent.tool_result", toolUseIds: [`done-${i}`], at: ++now });
    }
    await apply(sessionId, { type: "agent.tool", uuid: "u1", toolUseId: "open-1", name: "Bash", input: { command: "pending-cmd" }, at: ++now });
    await apply(sessionId, { type: "agent.text", uuid: "a1", text: "改了一半", at: ++now });
    await apply(sessionId, turnEnded([m1], { ok: false, error: QUOTA_ERR }));

    // Queue an earlier user/system message before continuing, to verify switchIn puts turn.continued first.
    const earlierQueued = ledger.postUserMessage({ conversationId: convId, clientId: "m2", text: "顺便看看这个" }).messageId;
    const t1 = latestTurn()!;
    expect(t1.outcome).toBe("failed");

    const { messageId: contId } = ledger.continueTurn(t1.id, "codex");
    const contMsg = ledger.getMessage(contId)!;
    expect(contMsg.sender).toBe("system");
    expect(contMsg.meta).toMatchObject({ event: "turn.continued", turnId: t1.id });
    expect(contMsg.text).toContain("已完成工具：");
    expect(contMsg.text).toContain("状态未确认工具");
    expect(contMsg.text).toContain("pending-cmd");
    expect(contMsg.text).toContain("已省略");
    const bulletLines = contMsg.text.split("\n").filter((l) => l.startsWith("- ") && !l.includes("已省略"));
    expect(bulletLines.length).toBeLessThanOrEqual(TURN_CONTINUED_TOOLS_MAX);

    // switchIn must place turn.continued BEFORE earlierQueued on the new session.
    const nextSessionId = contMsg.sessionId!;
    expect(nextSessionId).not.toBe(sessionId);
    expect(pendingSendsOf(nextSessionId).map((a) => a.params.messageId)).toEqual([contId, earlierQueued]);

    // Double-click while queued is rejected with 409.
    expect(() => ledger.continueTurn(t1.id, "agy")).toThrowError(LedgerRequestError);
  });

  it("re-queues failed turn.continued in place after handshake failure or zero-side-effect T2 failure (no 409 deadlock)", async () => {
    const m1 = ledger.postUserMessage({ conversationId: convId, clientId: "m1", text: "跑任务" }).messageId;
    await apply(sessionId, { type: "message.delivered", messageIds: [m1], at: ++now });
    await apply(sessionId, { type: "message.processing", messageIds: [m1], at: ++now });
    await apply(sessionId, { type: "agent.text", uuid: "a1", text: "先输出一半", at: ++now });
    await apply(sessionId, turnEnded([m1], { ok: false, error: QUOTA_ERR }));

    const t1 = latestTurn()!;
    // Mark session rate-limited first so we also verify same-vendor continue clears it.
    await apply(sessionId, { type: "rate_limit", info: { status: "rejected", resetsAt: Math.floor((now + 60_000) / 1000), windows: {} }, at: ++now });
    expect(ledger.snapshot().sessions.find((s) => s.sessionId === sessionId)?.rateLimit?.status).toBe("rejected");

    const { messageId: contId } = ledger.continueTurn(t1.id);
    expect(ledger.snapshot().sessions.find((s) => s.sessionId === sessionId)?.rateLimit?.status).not.toBe("rejected");

    // Case A: turn.continued fails in handshake (onActionFailed, no new turn opened).
    const action = pendingSendsOf(sessionId).find((a) => a.params.messageId === contId)!;
    ledger.onActionFailed(action, "API Error: 429 rate_limit_error");
    expect(ledger.getMessage(contId)?.status).toBe("failed");

    const retryAfterHandshake = ledger.continueTurn(t1.id);
    expect(retryAfterHandshake.messageId).toBe(contId);
    expect(ledger.getMessage(contId)?.status).toBe("queued");

    // Case B: turn.continued opens T2 which fails with ZERO side effects.
    await apply(sessionId, { type: "message.delivered", messageIds: [contId], at: ++now });
    await apply(sessionId, { type: "message.processing", messageIds: [contId], at: ++now });
    await apply(sessionId, turnEnded([contId], { ok: false, error: QUOTA_ERR }));

    const t2 = latestTurn()!;
    expect(t2.id).toBeGreaterThan(t1.id);
    expect(t2.firstOutputId).toBeNull();
    expect(ledger.getMessage(contId)?.status).toBe("failed");

    // The anchor stays T1 (last turn with output): re-queue the same notice in place and switch vendor.
    expect(() => ledger.continueTurn(t2.id)).toThrowError(LedgerRequestError);
    const retryAfterT2 = ledger.continueTurn(t1.id, "codex");
    expect(retryAfterT2.messageId).toBe(contId);
    expect(ledger.getMessage(contId)?.status).toBe("queued");
    expect(ledger.snapshot().pms.find((p) => p.id === pmId)?.vendor).toBe("codex");
  });

  async function halfFailedTurn() {
    const m1 = ledger.postUserMessage({ conversationId: convId, clientId: "m1", text: "跑任务" }).messageId;
    await apply(sessionId, { type: "message.delivered", messageIds: [m1], at: ++now });
    await apply(sessionId, { type: "message.processing", messageIds: [m1], at: ++now });
    await apply(sessionId, { type: "agent.text", uuid: "a1", text: "先输出一半", at: ++now });
    await apply(sessionId, turnEnded([m1], { ok: false, error: QUOTA_ERR }));
    const t1 = latestTurn()!;
    const { messageId: contId } = ledger.continueTurn(t1.id);
    return { t1, contId };
  }

  it("re-queues the notice on T1 after the continuation fails before the vendor took it (delivered, no processing)", async () => {
    const { t1, contId } = await halfFailedTurn();
    await apply(sessionId, { type: "message.delivered", messageIds: [contId], at: ++now });
    await apply(sessionId, turnEnded([contId], { ok: false, error: QUOTA_ERR }));
    expect(latestTurn()!.id).toBeGreaterThan(t1.id);
    expect(ledger.getMessage(contId)?.status).toBe("failed");

    expect(ledger.continueTurn(t1.id).messageId).toBe(contId);
    expect(ledger.getMessage(contId)?.status).toBe("queued");
  });

  it("re-queues the notice on T1 after the continuation hits startup_failed", async () => {
    const { t1, contId } = await halfFailedTurn();
    await apply(sessionId, { type: "session.exited", reason: "startup_failed", exitCode: 1, signal: null, hadResult: false, messageIds: [contId], at: ++now });
    expect(latestTurn()!.id).toBeGreaterThan(t1.id);
    expect(ledger.getMessage(contId)?.status).toBe("failed");

    expect(ledger.continueTurn(t1.id).messageId).toBe(contId);
    expect(ledger.getMessage(contId)?.status).toBe("queued");
  });

  it("moves the anchor to the continuation turn once it produced output and failed again", async () => {
    const { t1, contId } = await halfFailedTurn();
    await apply(sessionId, { type: "message.delivered", messageIds: [contId], at: ++now });
    await apply(sessionId, { type: "message.processing", messageIds: [contId], at: ++now });
    await apply(sessionId, { type: "agent.text", uuid: "a2", text: "又输出一半", at: ++now });
    await apply(sessionId, turnEnded([contId], { ok: false, error: QUOTA_ERR }));
    const t2 = latestTurn()!;
    expect(t2.firstOutputId).not.toBeNull();

    expect(() => ledger.continueTurn(t1.id)).toThrowError(LedgerRequestError);
    const next = ledger.continueTurn(t2.id).messageId;
    expect(next).not.toBe(contId);
    expect(ledger.getMessage(next)?.meta).toMatchObject({ event: "turn.continued", turnId: t2.id });
  });

  it("rejects continueTurn on a zero-side-effect user turn or non-latest turn with 409", async () => {
    const m1 = ledger.postUserMessage({ conversationId: convId, clientId: "m1", text: "第一轮" }).messageId;
    await apply(sessionId, { type: "message.delivered", messageIds: [m1], at: ++now });
    await apply(sessionId, { type: "message.processing", messageIds: [m1], at: ++now });
    await apply(sessionId, turnEnded([m1], { ok: false, error: QUOTA_ERR }));

    const t1 = latestTurn()!;
    expect(() => ledger.continueTurn(t1.id)).toThrowError(LedgerRequestError);

    // Side-effect turn followed by another turn -> t2 is no longer latest -> 409.
    const m2 = ledger.postUserMessage({ conversationId: convId, clientId: "m2", text: "第二轮" }).messageId;
    await apply(sessionId, { type: "message.delivered", messageIds: [m2], at: ++now });
    await apply(sessionId, { type: "message.processing", messageIds: [m2], at: ++now });
    await apply(sessionId, { type: "agent.text", uuid: "a2", text: "半截", at: ++now });
    await apply(sessionId, turnEnded([m2], { ok: false, error: QUOTA_ERR }));
    const t2 = latestTurn()!;

    const m3 = ledger.postUserMessage({ conversationId: convId, clientId: "m3", text: "第三轮" }).messageId;
    await apply(sessionId, { type: "message.delivered", messageIds: [m3], at: ++now });
    await apply(sessionId, { type: "message.processing", messageIds: [m3], at: ++now });
    await apply(sessionId, turnEnded([m3], { ok: true }));

    expect(() => ledger.continueTurn(t2.id)).toThrowError(LedgerRequestError);
  });

  it("rejects continueTurn with 409 when T1 failed without Continue and a new user message T2 fails with zero output", async () => {
    const m1 = ledger.postUserMessage({ conversationId: convId, clientId: "m1", text: "任务 A" }).messageId;
    await apply(sessionId, { type: "message.delivered", messageIds: [m1], at: ++now });
    await apply(sessionId, { type: "message.processing", messageIds: [m1], at: ++now });
    await apply(sessionId, { type: "agent.text", uuid: "a1", text: "先做了一半", at: ++now });
    await apply(sessionId, turnEnded([m1], { ok: false, error: QUOTA_ERR }));
    const t1 = latestTurn()!;

    const m2 = ledger.postUserMessage({ conversationId: convId, clientId: "m2", text: "换任务 B" }).messageId;
    await apply(sessionId, { type: "message.delivered", messageIds: [m2], at: ++now });
    await apply(sessionId, { type: "message.processing", messageIds: [m2], at: ++now });
    await apply(sessionId, turnEnded([m2], { ok: false, error: QUOTA_ERR }));
    expect(latestTurn()!.id).toBeGreaterThan(t1.id);
    expect(latestTurn()!.firstOutputId).toBeNull();

    expect(() => ledger.continueTurn(t1.id)).toThrowError(LedgerRequestError);
    try {
      ledger.continueTurn(t1.id, "codex");
    } catch (err) {
      expect((err as LedgerRequestError).code).toBe("conflict");
    }
  });

  it("rejects continueTurn with 409 after a failed Continue once a newer user message opens a zero-output failed turn", async () => {
    const { t1, contId } = await halfFailedTurn();
    await apply(sessionId, { type: "message.delivered", messageIds: [contId], at: ++now });
    await apply(sessionId, { type: "message.processing", messageIds: [contId], at: ++now });
    await apply(sessionId, turnEnded([contId], { ok: false, error: QUOTA_ERR }));
    expect(ledger.getMessage(contId)?.status).toBe("failed");

    const m2 = ledger.postUserMessage({ conversationId: convId, clientId: "m2", text: "别续了，做新任务" }).messageId;
    await apply(sessionId, { type: "message.delivered", messageIds: [m2], at: ++now });
    await apply(sessionId, { type: "message.processing", messageIds: [m2], at: ++now });
    await apply(sessionId, turnEnded([m2], { ok: false, error: QUOTA_ERR }));

    expect(() => ledger.continueTurn(t1.id)).toThrowError(LedgerRequestError);
    try {
      ledger.continueTurn(t1.id, "codex");
    } catch (err) {
      expect((err as LedgerRequestError).code).toBe("conflict");
    }
  });

  it("rejects continueTurn with 409 when an intermediate turn after T1 was stopped before a later zero-output failure", async () => {
    const { t1, contId } = await halfFailedTurn();
    await apply(sessionId, { type: "message.delivered", messageIds: [contId], at: ++now });
    await apply(sessionId, { type: "message.processing", messageIds: [contId], at: ++now });
    await apply(sessionId, turnEnded([contId], { ok: false, error: QUOTA_ERR }));
    expect(ledger.getMessage(contId)?.status).toBe("failed");

    await apply(sessionId, { type: "turn.started", at: ++now });
    await apply(sessionId, { type: "turn.ended", messageIds: [], interrupted: true, ok: false, durationMs: 10, at: ++now });
    await apply(sessionId, { type: "turn.started", at: ++now });
    await apply(sessionId, turnEnded([], { ok: false, error: QUOTA_ERR }));
    const outcomes = db.all<{ outcome: string | null }>("SELECT outcome FROM turns WHERE conversation_id = ? ORDER BY id", convId).map((r) => r.outcome);
    expect(outcomes).toEqual(["failed", "failed", "interrupted", "failed"]);

    expect(() => ledger.continueTurn(t1.id)).toThrowError(LedgerRequestError);
    try {
      ledger.continueTurn(t1.id, "codex");
    } catch (err) {
      expect((err as LedgerRequestError).code).toBe("conflict");
    }
  });
});
