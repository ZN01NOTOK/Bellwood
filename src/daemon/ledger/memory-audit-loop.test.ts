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

  it("exempts PM shared/ files referenced by active roles, restores file_not_indexed on archive, and flags broken role shared: links on PM delete", () => {
    const repo = join(root, "repo-shared");
    mkdirSync(repo, { recursive: true });
    const { pm, project } = ledger.createPm({ name: "阿青", persona: "- [rule] 保持简短。", folder: repo });
    ledger.putMemoryFile({ kind: "pm", pmId: pm.id }, "shared/ui-guide.md", "# UI Guide");

    // Unreferenced shared/ui-guide.md is flagged as file_not_indexed on PM.
    expect(ledger.getPersona(pm.id).findings).toEqual([{ kind: "file_not_indexed", path: "shared/ui-guide.md" }]);
    expect(rows().find((r) => r.owner_key === `pm:${pm.id}`)?.finding_count).toBe(1);

    // An active role citing shared:ui-guide.md immediately clears PM's file_not_indexed.
    const role = ledger.setWorkerRole({ kind: "user" }, project!.id, "frontend", {
      summary: "处理前端改动",
      text: "- [index] 仅在改前端样式时读 shared:ui-guide.md（后端不读）",
    }).role;
    expect(role.findings).toEqual([]);
    expect(ledger.getPersona(pm.id).findings).toEqual([]);
    expect(rows().find((r) => r.owner_key === `pm:${pm.id}`)).toBeUndefined();

    // Archiving the role immediately restores PM's file_not_indexed.
    ledger.archiveWorkerRoleById({ kind: "user" }, project!.id, role.id, "暂不使用");
    expect(ledger.getPersona(pm.id).findings).toEqual([{ kind: "file_not_indexed", path: "shared/ui-guide.md" }]);
    expect(rows().find((r) => r.owner_key === `pm:${pm.id}`)?.finding_count).toBe(1);

    // Restoring the role clears PM's file_not_indexed again.
    ledger.restoreWorkerRole({ kind: "user" }, project!.id, role.id, "继续使用");
    expect(ledger.getPersona(pm.id).findings).toEqual([]);
    expect(rows().find((r) => r.owner_key === `pm:${pm.id}`)).toBeUndefined();

    // Deleting PM shared/ui-guide.md immediately flags index_missing_file on the role.
    ledger.deleteMemoryFile({ kind: "pm", pmId: pm.id }, "shared/ui-guide.md");
    const roleDetail = ledger.getWorkerRoleById(project!.id, role.id);
    expect(roleDetail.findings).toEqual([{ kind: "index_missing_file", line: 1, path: "shared:ui-guide.md" }]);
    expect(roleDetail.findingCount).toBe(1);
    expect(ledger.listWorkerRoles(project!.id)[0]?.findingCount).toBe(1);
    expect(rows().find((r) => r.owner_key === `role:${role.id}`)?.finding_count).toBe(1);
  });

  it("detects cross-owner shared_file_drift (diverged and >= 4 KB duplicates), ignores < 4 KB or single-owner duplicates, and reuses PM 7-day reminder throttling", () => {
    const repo = join(root, "repo-drift");
    mkdirSync(repo, { recursive: true });
    const { pm, project, conversation, sessionId } = ledger.createPm({
      name: "阿青",
      folder: repo,
      persona: [
        "- [index] 仅在改样式时读 shared/style.md（日常不读）",
        "- [index] 仅在发版时读 notes.md（日常不读）",
        "- [index] 仅在排查时读 tiny.md（日常不读）",
      ].join("\n"),
    });
    const roleA = ledger.setWorkerRole({ kind: "user" }, project!.id, "builder", {
      summary: "实现功能",
      text: [
        "- [index] 仅在改样式时读 style.md（日常不读）",
        "- [index] 仅在发版时读 notes.md（日常不读）",
        "- [index] 仅在排查时读 tiny.md（日常不读）",
        "- [index] 仅在核对清单时读 big-a.md（日常不读）",
        "- [index] 仅在备份核对时读 big-a-copy.md（日常不读）",
      ].join("\n"),
    }).role;
    const roleB = ledger.setWorkerRole({ kind: "user" }, project!.id, "reviewer", {
      summary: "独立审查",
      text: "- [index] 仅在核对清单时读 big-b.md（日常不读）",
    }).role;

    const largeBody = "D".repeat(5 * 1024);
    // 1. Diverged: PM shared/style.md vs roleA style.md; PM notes.md vs roleA notes.md.
    ledger.putMemoryFile({ kind: "pm", pmId: pm.id }, "shared/style.md", "STYLE_PM");
    ledger.putMemoryFile({ kind: "role", roleId: roleA.id }, "style.md", "STYLE_ROLE_A");
    ledger.putMemoryFile({ kind: "pm", pmId: pm.id }, "notes.md", "NOTES_PM");
    ledger.putMemoryFile({ kind: "role", roleId: roleA.id }, "notes.md", "NOTES_ROLE_A");

    // 2. Same content < 4 KB across owners does NOT trigger duplicate drift.
    ledger.putMemoryFile({ kind: "pm", pmId: pm.id }, "tiny.md", "TINY_SAME");
    ledger.putMemoryFile({ kind: "role", roleId: roleA.id }, "tiny.md", "TINY_SAME");

    // 3. Single-owner duplicate >= 4 KB does NOT trigger cross-owner drift.
    ledger.putMemoryFile({ kind: "role", roleId: roleA.id }, "big-a.md", largeBody);
    ledger.putMemoryFile({ kind: "role", roleId: roleA.id }, "big-a-copy.md", largeBody);
    expect((ledger.getPersona(pm.id).findings ?? []).filter((f) => f.kind === "shared_file_drift")).toEqual([
      { kind: "shared_file_drift", path: "notes.md", reason: "diverged", owners: ["PM", "builder"], bytes: 12 },
      { kind: "shared_file_drift", path: "style.md", reason: "diverged", owners: ["PM", "builder"], bytes: 12 },
    ]);

    // 4. Adding same >= 4 KB content to roleB triggers cross-owner duplicate drift.
    ledger.putMemoryFile({ kind: "role", roleId: roleB.id }, "big-b.md", largeBody);
    const pmFindings = ledger.getPersona(pm.id).findings;
    expect(pmFindings).toEqual([
      { kind: "shared_file_drift", path: "big-a.md", reason: "duplicate", owners: ["builder", "reviewer"], bytes: 5 * 1024 },
      { kind: "shared_file_drift", path: "notes.md", reason: "diverged", owners: ["PM", "builder"], bytes: 12 },
      { kind: "shared_file_drift", path: "style.md", reason: "diverged", owners: ["PM", "builder"], bytes: 12 },
    ]);
    // hub memory show matches getPersona findings.
    const shown = ledger.hubCall(sessionId, "memory.show", {});
    expect(shown.data.findings).toEqual(pmFindings);

    // Written under pm:<pmId> in memory_audit_state and reuses 7-day reminder throttling.
    expect(ledger.runMemoryAudit(now)).toBe(1);
    expect(rows().find((r) => r.owner_key === `pm:${pm.id}`)?.finding_count).toBe(3);
    const msg1 = ledger.postUserMessage({ conversationId: conversation.id, clientId: "d1", text: "hi" }).messageId;
    const suffix1 = deliver(sessionId, msg1);
    expect(suffix1.text).toContain("【系统】记忆体检有 3 项待整理");

    now += 60 * 60 * 1000;
    const msg2 = ledger.postUserMessage({ conversationId: conversation.id, clientId: "d2", text: "next" }).messageId;
    expect(deliver(sessionId, msg2).text).not.toContain("【系统】记忆体检");

    now += MEMORY_REMINDER_REPEAT_MS;
    const msg3 = ledger.postUserMessage({ conversationId: conversation.id, clientId: "d3", text: "week later" }).messageId;
    expect(deliver(sessionId, msg3).text).toContain("【系统】记忆体检有 3 项待整理");

    // Archiving roleB excludes it from drift immediately.
    ledger.archiveWorkerRoleById({ kind: "user" }, project!.id, roleB.id, "归档审查角色");
    expect(ledger.getPersona(pm.id).findings).toEqual([
      { kind: "shared_file_drift", path: "notes.md", reason: "diverged", owners: ["PM", "builder"], bytes: 12 },
      { kind: "shared_file_drift", path: "style.md", reason: "diverged", owners: ["PM", "builder"], bytes: 12 },
    ]);
  });
});
