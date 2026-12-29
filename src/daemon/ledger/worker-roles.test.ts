import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PM_ARCHIVE_RETENTION_MS,
  ROLE_BARE_DISPATCH_REMIND_THRESHOLD,
  ROLE_BARE_DISPATCH_REMIND_WINDOW_MS,
  ROLE_DISPATCH_REMINDER_SESSIONS_MAX,
  ROLE_RECENT_WORKERS,
  WORKER_ROLES_MAX_PER_PROJECT,
  WORKER_ROLE_CHANGES_LIMIT,
} from "../../shared/limits.ts";
import { roleMemoryIndexPath } from "../../shared/paths.ts";
import type { Db } from "../store/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { createLedger, type SqliteLedger } from "./ledger.ts";

describe("worker roles ledger, memory audit, and retention", () => {
  let db: Db;
  let root: string;
  let dataHome: string;
  let pmMemoryDir: string;
  let roleMemoryDir: string;
  let repoA: string;
  let repoB: string;
  let now: number;
  let ledger: SqliteLedger;

  beforeEach(() => {
    db = openTestDb();
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "ah-worker-roles-")));
    dataHome = join(root, ".agent-hub");
    pmMemoryDir = join(dataHome, "state", "pm-memory");
    roleMemoryDir = join(dataHome, "state", "role-memory");
    repoA = join(root, "repo-a");
    repoB = join(root, "repo-b");
    for (const d of [dataHome, pmMemoryDir, roleMemoryDir, repoA, repoB]) {
      mkdirSync(d, { recursive: true });
    }
    now = new Date(2026, 11, 2, 10, 0, 0).getTime();
    ledger = createLedger(db, {
      now: () => now,
      pmHomeRoot: join(dataHome, "pm-home"),
      personasDir: join(dataHome, "state", "personas"),
      pmMemoryDir,
      roleMemoryDir,
      dataHome,
      userHome: root,
      osSandboxed: () => true,
    });
  });

  afterEach(() => {
    ledger.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  function makePmWithProject(name: string, folder: string) {
    const created = ledger.createPm({ name, persona: "- [rule] 保持简短", folder });
    return { pm: created.pm, project: created.project!, conversation: created.conversation, sessionId: created.sessionId };
  }

  it("supports idempotent set, revision history, NFC normalization, archive, restore, and active role cap", () => {
    const { project } = makePmWithProject("小林", repoA);

    const created = ledger.setWorkerRole(
      { kind: "user" },
      project.id,
      "cafe\u0301",
      { summary: "只读审查分支", text: "- [rule] 结论第一行写 PASS 或 FAIL", reason: "建角色" },
    );
    expect(created.created).toBe(true);
    expect(created.change).not.toBeNull();
    expect(created.role).toMatchObject({
      name: "caf\u00e9",
      summary: "只读审查分支",
      revision: 1,
      archivedAt: null,
    });
    expect(readFileSync(roleMemoryIndexPath(roleMemoryDir, created.role.id), "utf8")).toBe("- [rule] 结论第一行写 PASS 或 FAIL");

    // Idempotent set with NFC-equivalent name produces no new revision or change row.
    const same = ledger.setWorkerRole(
      { kind: "user" },
      project.id,
      "caf\u00e9",
      { summary: "只读审查分支", text: "- [rule] 结论第一行写 PASS 或 FAIL", reason: "重复" },
    );
    expect(same.created).toBe(false);
    expect(same.change).toBeNull();
    expect(same.role.revision).toBe(1);
    expect(same.role.changes).toHaveLength(1);

    // Real edit increments revision and writes updated MEMORY.md.
    now += 1000;
    const updated = ledger.setWorkerRole(
      { kind: "user" },
      project.id,
      "caf\u00e9",
      { text: "- [rule] 结论第一行写 PASS 或 FAIL\n- [rule] 附带提交号", reason: "补提交号要求" },
    );
    expect(updated.change).toMatchObject({ revision: 2, reason: "补提交号要求" });
    expect(updated.role.revision).toBe(2);
    expect(updated.role.summary).toBe("只读审查分支");
    expect(readFileSync(roleMemoryIndexPath(roleMemoryDir, created.role.id), "utf8")).toContain("附带提交号");

    // Archiving keeps the directory on disk and hides the role from active list / dispatch.
    const archived = ledger.removeWorkerRole({ kind: "user" }, project.id, "caf\u00e9", "暂不用");
    expect(archived.roleId).toBe(created.role.id);
    expect(existsSync(roleMemoryIndexPath(roleMemoryDir, created.role.id))).toBe(true);
    expect(ledger.listWorkerRoles(project.id)).toEqual([]);
    expect(ledger.listWorkerRoles(project.id, { includeArchived: true })).toHaveLength(1);
    expect(() => ledger.resolveWorkerRoleForDispatch(project.id, "caf\u00e9")).toThrow(/没有活跃角色/);

    // Restoring brings the archived role back with its directory intact.
    const restored = ledger.restoreWorkerRole({ kind: "user" }, project.id, created.role.id, "重新启用");
    expect(restored.archivedAt).toBeNull();
    expect(ledger.listWorkerRoles(project.id).map((r) => r.name)).toEqual(["caf\u00e9"]);

    // Enforces WORKER_ROLES_MAX_PER_PROJECT active cap.
    for (let i = 2; i <= WORKER_ROLES_MAX_PER_PROJECT; i++) {
      ledger.setWorkerRole({ kind: "user" }, project.id, `role-${i}`, { summary: `角色 ${i}`, text: "- [rule] ok" });
    }
    expect(() =>
      ledger.setWorkerRole({ kind: "user" }, project.id, "overflow", { summary: "超限", text: "- [rule] no" }),
    ).toThrow(/最多/);
  });

  it("enforces agentMemoryWriteVerdict for PM edits and appends a system message to PM conversation on user edits", () => {
    const { project, conversation, sessionId } = makePmWithProject("阿周", repoA);

    expect(() =>
      ledger.setWorkerRole(
        { kind: "session", sessionId },
        project.id,
        "审查",
        { summary: "只读审查", text: "一段没有标签的散文", reason: "试写" },
      ),
    ).toThrow(/记忆没有保存/);

    const ok = ledger.setWorkerRole(
      { kind: "session", sessionId },
      project.id,
      "审查",
      { summary: "只读审查", text: "- [rule] 查完必须给提交号", reason: "建审查角色" },
    );
    expect(ok.role.revision).toBe(1);

    // User web edit appends a system message to the PM conversation.
    ledger.setWorkerRole(
      { kind: "user" },
      project.id,
      "审查",
      { text: "- [rule] 查完必须给提交号\n- [rule] 跑真实命令验证", reason: "用户补充" },
    );
    const sysMessages = ledger
      .messagesAfter(conversation.id, 0, 50)
      .filter((m) => m.sender === "system" && m.meta?.event === "worker_role.changed");
    expect(sysMessages.some((m) => m.text.includes("你改了角色“审查”"))).toBe(true);
  });

  it("isolates roles across projects and rejects cross-project PM access", () => {
    const a = makePmWithProject("PM-A", repoA);
    const b = makePmWithProject("PM-B", repoB);

    const roleA = ledger.setWorkerRole({ kind: "user" }, a.project.id, "审查", { summary: "A 审查", text: "- [rule] A" }).role;
    expect(ledger.listWorkerRoles(b.project.id)).toEqual([]);
    expect(() => ledger.getWorkerRoleById(b.project.id, roleA.id)).toThrow();
    expect(() =>
      ledger.setWorkerRole({ kind: "session", sessionId: b.sessionId }, a.project.id, "审查", {
        summary: "篡改",
        text: "- [rule] B",
        reason: "越权",
      }),
    ).toThrow();
  });

  it("supports role memory file CRUD via MemoryOwner and audits active project roles in memory-audit-loop", () => {
    const { pm, project, conversation, sessionId } = makePmWithProject("巡检PM", repoA);
    const role = ledger.setWorkerRole(
      { kind: "user" },
      project.id,
      "审查",
      { summary: "只读审查", text: "- [until 2026-12-01] 过期规则" },
    ).role;

    const owner = { kind: "role" as const, roleId: role.id };
    ledger.putMemoryFile(owner, "checks/security.md", "check auth");
    expect(ledger.listMemoryTree(owner).map((f) => f.path)).toContain("checks/security.md");
    expect(ledger.getMemoryFile(owner, "checks/security.md").content).toBe("check auth");

    expect(ledger.runMemoryAudit(now)).toBe(1);
    const msgId = ledger.postUserMessage({ conversationId: conversation.id, clientId: "m1", text: "你好" }).messageId;
    const suffix = ledger.deliverySuffix!(sessionId, [msgId]);
    expect(suffix.text).toContain("角色“审查” 1 项");
    expect(suffix.text).toContain("hub role show");

    // Reconciles hand-edited role MEMORY.md on audit tick.
    writeFileSync(roleMemoryIndexPath(roleMemoryDir, role.id), "- [rule] 合规\n- [index] checks/security.md — 安全检查\n");
    expect(ledger.runMemoryAudit(now)).toBe(0);
    const refreshed = ledger.getWorkerRole(project.id, "审查");
    expect(refreshed.revision).toBe(2);
    expect(refreshed.changes[0]).toMatchObject({ actor: "file", revision: 2 });

    // Archiving the role clears its memory_audit_state row; purging archived PM deletes role rows & dir.
    ledger.setWorkerRole({ kind: "user" }, project.id, "审查", { text: "- [until 2026-12-01] 再加一个过期" });
    expect(ledger.runMemoryAudit(now)).toBe(1);
    ledger.removeWorkerRole({ kind: "user" }, project.id, "审查", "归档");
    expect(db.all("SELECT * FROM memory_audit_state")).toEqual([]);

    ledger.archivePm(pm.id);
    now += PM_ARCHIVE_RETENTION_MS + 1;
    expect(ledger.purgeExpiredArchivedPms(now)).toEqual([pm.id]);
    expect(db.all("SELECT * FROM worker_roles")).toEqual([]);
    expect(existsSync(roleMemoryIndexPath(roleMemoryDir, role.id))).toBe(false);
  });

  it("never prunes worker_role_changes revisions referenced by an open Worker, and shows recent ROLE_RECENT_WORKERS with report states", () => {
    const { pm, project, conversation } = makePmWithProject("留存PM", repoA);
    const role = ledger.setWorkerRole({ kind: "user" }, project.id, "审查", { summary: "审", text: "- [rule] v1" }).role;

    // Insert an open Worker pinned at revision 1.
    const wConv = db.get<{ id: number }>(
      "INSERT INTO conversations (kind, pm_id, title, created_at) VALUES ('worker', ?, 'W1', ?) RETURNING id",
      pm.id,
      now,
    )!.id;
    const openWorkerId = db.get<{ id: number }>(
      `INSERT INTO workers (project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, workspace, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'open-rev1', 't', 'main', 'open', ?, ?) RETURNING id`,
      project.id,
      pm.id,
      conversation.id,
      wConv,
      now,
      now,
    )!.id;
    db.run("INSERT INTO worker_role_assignments (worker_id, role_id, role_revision) VALUES (?, ?, 1)", openWorkerId, role.id);

    // Create WORKER_ROLE_CHANGES_LIMIT + 5 edits so revision 1 falls outside the normal limit window.
    for (let i = 2; i <= WORKER_ROLE_CHANGES_LIMIT + 6; i++) {
      now += 100;
      ledger.setWorkerRole({ kind: "user" }, project.id, "审查", { text: `- [rule] v${i}` });
    }

    ledger.purgeGrowingTables(now, 500);
    // Revision 1 MUST still exist because openWorkerId references it.
    const rev1 = db.get<{ text_after: string }>(
      "SELECT text_after FROM worker_role_changes WHERE role_id = ? AND revision = 1",
      role.id,
    );
    expect(rev1?.text_after).toBe("- [rule] v1");
    expect(ledger.resolveWorkerRoleForSession(role.id, 1)?.resident).toBe("- [rule] v1");

    // Once the Worker ends, retention may prune revision 1.
    db.run("UPDATE workers SET status = 'ended' WHERE id = ?", openWorkerId);
    ledger.purgeGrowingTables(now, 500);
    const rev1AfterEnd = db.get<{ text_after: string }>(
      "SELECT text_after FROM worker_role_changes WHERE role_id = ? AND revision = 1",
      role.id,
    );
    expect(rev1AfterEnd).toBeUndefined();

    // Add 6 more Workers with report lines to verify recentWorkers caps at ROLE_RECENT_WORKERS.
    for (let i = 0; i < ROLE_RECENT_WORKERS + 1; i++) {
      now += 100;
      const wc = db.get<{ id: number }>(
        "INSERT INTO conversations (kind, pm_id, title, created_at) VALUES ('worker', ?, ?, ?) RETURNING id",
        pm.id,
        `W-${i}`,
        now,
      )!.id;
      const wid = db.get<{ id: number }>(
        `INSERT INTO workers (project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, workspace, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 't', 'main', 'ended', ?, ?) RETURNING id`,
        project.id,
        pm.id,
        conversation.id,
        wc,
        `审查任务 ${i}`,
        now,
        now,
      )!.id;
      db.run("INSERT INTO worker_role_assignments (worker_id, role_id, role_revision) VALUES (?, ?, 2)", wid, role.id);
      db.run(
        `INSERT INTO messages (conversation_id, worker_id, sender, kind, text, meta, dedupe_key, created_at, updated_at)
         VALUES (?, ?, 'system', 'worker', 'done', ?, ?, ?, ?)`,
        conversation.id,
        wid,
        JSON.stringify({ event: "report", workerId: wid, workerConversationId: wc, title: `审查任务 ${i}`, readonly: false, status: i % 2 === 0 ? "done" : "problem", summary: "ok" }),
        `worker:${wid}:report:${i}`,
        now,
        now,
      );
    }

    const detail = ledger.getWorkerRole(project.id, "审查");
    expect(detail.recentWorkers).toHaveLength(ROLE_RECENT_WORKERS);
    expect(detail.recentWorkers[0]).toMatchObject({ title: `审查任务 ${ROLE_RECENT_WORKERS}`, reportStatus: "problem" });
    expect(detail.recentWorkers[1]).toMatchObject({ title: `审查任务 ${ROLE_RECENT_WORKERS - 1}`, reportStatus: "done" });
  });

  it("excludes expired bare dispatches from the reminder threshold", () => {
    const { pm, project, conversation, sessionId } = makePmWithProject("提醒PM", repoA);

    const addTaskWorker = (title: string, createdAt: number) => {
      const wc = db.get<{ id: number }>(
        "INSERT INTO conversations (kind, pm_id, project_id, title, created_at) VALUES ('worker', ?, ?, ?, ?) RETURNING id",
        pm.id,
        project.id,
        title,
        createdAt,
      )!.id;
      db.run(
        `INSERT INTO workers (project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, workspace, status, created_at, updated_at, kind)
         VALUES (?, ?, ?, ?, ?, 't', 'main', 'ended', ?, ?, 'task')`,
        project.id,
        pm.id,
        conversation.id,
        wc,
        title,
        createdAt,
        createdAt,
      );
    };

    for (let i = 0; i < ROLE_BARE_DISPATCH_REMIND_THRESHOLD; i++) {
      addTaskWorker(`expired-bare-${i}`, now - ROLE_BARE_DISPATCH_REMIND_WINDOW_MS - 60_000);
    }
    const res = ledger.hubCall(
      sessionId,
      "worker.start",
      { title: "fresh-bare", task: "do work", noWorktree: true },
    );
    expect(res.text).not.toContain("role set");
    expect(ROLE_DISPATCH_REMINDER_SESSIONS_MAX).toBeGreaterThan(0);
  });
});
