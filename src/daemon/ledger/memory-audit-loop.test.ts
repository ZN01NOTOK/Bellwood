import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MEMORY_REMINDER_REPEAT_MS, PM_ARCHIVE_RETENTION_MS } from "../../shared/limits.ts";
import { pmMemoryIndexPath } from "../../shared/paths.ts";
import type { Db } from "../store/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { createLedger, type SqliteLedger } from "./ledger.ts";
import { startMemoryAuditLoop } from "./memory-audit-loop.ts";

interface AuditStateRow {
  owner_key: string;
  pm_id: number;
  digest: string;
  finding_count: number;
  first_seen_at: number;
  notified_at: number | null;
  notified_message_id: number | null;
  updated_at: number;
}

describe("memory audit loop and delivery suffix reminders", () => {
  let db: Db;
  let root: string;
  let dataHome: string;
  let pmMemoryDir: string;
  let now: number;
  let ledger: SqliteLedger;

  beforeEach(() => {
    db = openTestDb();
    root = mkdtempSync(join(tmpdir(), "ah-mem-audit-loop-"));
    dataHome = realpathSync.native((mkdirSync(join(root, ".agent-hub"), { recursive: true }), join(root, ".agent-hub")));
    pmMemoryDir = join(dataHome, "state", "pm-memory");
    now = new Date(2026, 11, 2, 10, 0, 0).getTime();
    ledger = createLedger(db, {
      now: () => now,
      pmHomeRoot: join(dataHome, "pm-home"),
      personasDir: join(dataHome, "state", "personas"),
      pmMemoryDir,
      dataHome,
    });
  });

  afterEach(() => {
    ledger.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
    vi.useRealTimers();
  });

  const rows = () => db.all<AuditStateRow>("SELECT * FROM memory_audit_state ORDER BY owner_key");

  const deliver = (sessionId: number, messageId: number) => {
    const suffix = ledger.deliverySuffix!(sessionId, [messageId]);
    ledger.applyDriverEvent(sessionId, {
      type: "message.delivered",
      messageIds: [messageId],
      at: now,
      ...(suffix.agenda === undefined ? {} : { agenda: { messageId, footer: suffix.agenda } }),
      ...(suffix.memoryReminder === undefined ? {} : { memoryReminder: { messageId, owners: suffix.memoryReminder } }),
    });
    return suffix;
  };

  it("tracks row lifecycle, appends one reminder line after an [until] expires, suppresses repeats until MEMORY_REMINDER_REPEAT_MS, and never rewrites memory", () => {
    const original = "- [rule] 保持简短。\n- [until 2026-12-01] 昨日到期的临时约束。";
    const { pm, conversation, sessionId } = ledger.createPm({ name: "小林", persona: original });

    expect(ledger.runMemoryAudit(now)).toBe(1);
    const initial = rows();
    expect(initial).toHaveLength(1);
    expect(initial[0]).toMatchObject({
      owner_key: `pm:${pm.id}`,
      pm_id: pm.id,
      finding_count: 1,
      first_seen_at: now,
      notified_at: null,
      notified_message_id: null,
    });

    const msg1 = ledger.postUserMessage({ conversationId: conversation.id, clientId: "m1", text: "你好" }).messageId;
    const suffix1 = deliver(sessionId, msg1);
    expect(suffix1.text).toContain("【系统】记忆体检有 1 项待整理（你的记忆 1 项），跑 hub memory show 看详情。");
    expect(rows()[0]).toMatchObject({ notified_at: now, notified_message_id: msg1 });
    expect(ledger.getPersona(pm.id).text).toBe(original);

    now += 60 * 60 * 1000;
    expect(ledger.runMemoryAudit(now)).toBe(1);
    const msg2 = ledger.postUserMessage({ conversationId: conversation.id, clientId: "m2", text: "继续" }).messageId;
    const suffix2 = deliver(sessionId, msg2);
    expect(suffix2.text).not.toContain("【系统】记忆体检");
    expect(rows()[0]?.notified_message_id).toBe(msg1);

    now += MEMORY_REMINDER_REPEAT_MS;
    const msg3 = ledger.postUserMessage({ conversationId: conversation.id, clientId: "m3", text: "一周后" }).messageId;
    const suffix3 = deliver(sessionId, msg3);
    expect(suffix3.text).toContain("【系统】记忆体检");
    expect(rows()[0]).toMatchObject({ notified_at: now, notified_message_id: msg3 });

    ledger.hubCall(sessionId, "memory.set", { text: "- [rule] 保持简短。", reason: "清理过期项" });
    expect(rows()).toEqual([]);
  });

  it("resets first_seen_at and clears notified_at when the audit digest changes", () => {
    const { pm, conversation, sessionId } = ledger.createPm({ name: "阿周", persona: "- [until 2026-12-01] 过期一" });
    ledger.runMemoryAudit(now);
    const firstSeen = now;
    const msg1 = ledger.postUserMessage({ conversationId: conversation.id, clientId: "c1", text: "hi" }).messageId;
    deliver(sessionId, msg1);
    const prevDigest = rows()[0]!.digest;
    expect(rows()[0]?.notified_at).toBe(firstSeen);

    now += 10_000;
    ledger.editPersona(pm.id, { text: "- [until 2026-11-30] 过期二\n\n一段散文" }, { kind: "user" });
    const afterEdit = rows()[0]!;
    expect(afterEdit.digest).not.toBe(prevDigest);
    expect(afterEdit.finding_count).toBe(2);
    expect(afterEdit.first_seen_at).toBe(now);
    expect(afterEdit.notified_at).toBeNull();

    const msg2 = ledger.postUserMessage({ conversationId: conversation.id, clientId: "c2", text: "next" }).messageId;
    const suffix2 = deliver(sessionId, msg2);
    expect(suffix2.text).toContain("【系统】记忆体检有 2 项待整理");
  });

  it("reconciles a hand-edited MEMORY.md on tick and records loose_text findings", () => {
    const { pm } = ledger.createPm({ name: "手改测试", persona: "- [rule] 合规规则" });
    expect(ledger.runMemoryAudit(now)).toBe(0);
    expect(rows()).toEqual([]);

    writeFileSync(pmMemoryIndexPath(pmMemoryDir, pm.id), "- [rule] 合规规则\n\n手改新增的条目外段落。");
    expect(ledger.runMemoryAudit(now)).toBe(1);
    expect(rows()).toHaveLength(1);
    expect(ledger.getPersona(pm.id).changes[0]).toMatchObject({ actor: "file" });
    expect(ledger.getPersona(pm.id).findings).toEqual([expect.objectContaining({ kind: "loose_text", line: 3 })]);
  });

  it("rolls back notified_at on message.requeued and message.cancelled, but leaves it intact when an unrelated message is reclaimed", () => {
    const { conversation, sessionId } = ledger.createPm({ name: "回滚测试", persona: "- [until 2026-12-01] 过期" });
    ledger.runMemoryAudit(now);

    const m1 = ledger.postUserMessage({ conversationId: conversation.id, clientId: "r1", text: "第一条" }).messageId;
    expect(deliver(sessionId, m1).text).toContain("【系统】记忆体检");
    expect(rows()[0]?.notified_at).toBe(now);

    ledger.applyDriverEvent(sessionId, { type: "message.requeued", messageIds: [m1], at: now });
    expect(rows()[0]?.notified_at).toBeNull();
    expect(rows()[0]?.notified_message_id).toBeNull();

    expect(deliver(sessionId, m1).text).toContain("【系统】记忆体检");
    expect(rows()[0]?.notified_at).toBe(now);

    ledger.applyDriverEvent(sessionId, { type: "message.cancelled", messageIds: [m1], reason: "stop", at: now });
    expect(rows()[0]?.notified_at).toBeNull();

    const m2 = ledger.postUserMessage({ conversationId: conversation.id, clientId: "r2", text: "第二条" }).messageId;
    expect(deliver(sessionId, m2).text).toContain("【系统】记忆体检");
    ledger.applyDriverEvent(sessionId, { type: "message.processing", messageIds: [m2], at: now });
    const m3 = ledger.postUserMessage({ conversationId: conversation.id, clientId: "r3", text: "第三条" }).messageId;
    expect(deliver(sessionId, m3).text).not.toContain("【系统】记忆体检");
    ledger.applyDriverEvent(sessionId, { type: "message.requeued", messageIds: [m3], at: now });
    expect(rows()[0]?.notified_at).toBe(now);
    expect(rows()[0]?.notified_message_id).toBe(m2);
  });

  it("rolls back notified_at on recoverAfterRestart only for untaken delivered messages", () => {
    const { conversation, sessionId } = ledger.createPm({ name: "重启恢复", persona: "- [until 2026-12-01] 过期" });
    ledger.runMemoryAudit(now);

    const m1 = ledger.postUserMessage({ conversationId: conversation.id, clientId: "rec1", text: "崩溃前送达未取走" }).messageId;
    expect(deliver(sessionId, m1).text).toContain("【系统】记忆体检");
    expect(rows()[0]).toMatchObject({ notified_at: now, notified_message_id: m1 });

    ledger.recoverAfterRestart();
    expect(rows()[0]).toMatchObject({ notified_at: null, notified_message_id: null });
    expect(deliver(sessionId, m1).text).toContain("【系统】记忆体检");

    ledger.applyDriverEvent(sessionId, { type: "message.processing", messageIds: [m1], at: now });
    ledger.recoverAfterRestart();
    expect(rows()[0]).toMatchObject({ notified_at: now, notified_message_id: m1 });
  });

  it("clears audit state on archive, skips archived PMs, re-audits after unarchive, and purges cleanly", () => {
    const { pm } = ledger.createPm({ name: "归档测试", persona: "- [until 2026-12-01] 过期" });
    expect(ledger.runMemoryAudit(now)).toBe(1);
    expect(rows()).toHaveLength(1);

    ledger.archivePm(pm.id);
    expect(rows()).toEqual([]);
    expect(ledger.runMemoryAudit(now)).toBe(0);
    expect(rows()).toEqual([]);

    ledger.unarchivePm(pm.id);
    expect(ledger.runMemoryAudit(now)).toBe(1);
    expect(rows()).toHaveLength(1);

    ledger.archivePm(pm.id);
    now += PM_ARCHIVE_RETENTION_MS + 1;
    expect(ledger.purgeExpiredArchivedPms(now)).toEqual([pm.id]);
    expect(rows()).toEqual([]);
  });

  it("startMemoryAuditLoop ticks on start and interval and stops cleanly", () => {
    vi.useFakeTimers();
    let ticks = 0;
    const loop = startMemoryAuditLoop({
      run: () => {
        ticks++;
        return 0;
      },
      tickMs: 1_000,
    });
    expect(ticks).toBe(1);
    vi.advanceTimersByTime(3_000);
    expect(ticks).toBe(4);
    loop.stop();
    vi.advanceTimersByTime(5_000);
    expect(ticks).toBe(4);
  });
});
