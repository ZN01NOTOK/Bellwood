import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONFIRM_PASS_OPTION, CONFIRM_REJECT_OPTION, type WorkerId } from "../../shared/domain.ts";
import {
  PM_ARCHIVE_RETENTION_MS,
  ROLE_BARE_DISPATCH_REMIND_THRESHOLD,
  ROLE_BARE_DISPATCH_REMIND_WINDOW_MS,
  ROLE_DISPATCH_REMINDER_SESSIONS_MAX,
  ROLE_RECENT_WORKERS,
  ROLE_SCORECARD_LONG_WINDOW_DAYS,
  ROLE_SCORECARD_LONG_WINDOW_MS,
  ROLE_SCORECARD_REVISIONS_MAX,
  ROLE_SCORECARD_SCAN_MAX_WORKERS,
  ROLE_SCORECARD_SHORT_WINDOW_MS,
  WORKER_RETENTION_DAYS,
  WORKER_ROLES_MAX_PER_PROJECT,
  WORKER_ROLE_CHANGES_LIMIT,
} from "../../shared/limits.ts";
import { roleMemoryIndexPath } from "../../shared/paths.ts";
import { REPORT_END, REPORT_START } from "../../shared/worker.ts";
import { createSessionStore, type Db } from "../store/index.ts";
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

    // Both expired [until] and unindexed checks/security.md should be flagged by audit.
    expect(ledger.runMemoryAudit(now)).toBe(1);
    const msgId = ledger.postUserMessage({ conversationId: conversation.id, clientId: "m1", text: "你好" }).messageId;
    const suffix = ledger.deliverySuffix!(sessionId, [msgId]);
    expect(suffix.text).toContain("角色“审查” 2 项");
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

  it("computes objective 7d/14d scorecard, both review FAIL perspectives, rework/timeout/problem, revision delta, and bare baseline without trusting self-reported done", () => {
    const a = makePmWithProject("成绩单PM", repoA);
    const b = makePmWithProject("他项PM", repoB);

    const builderV1 = ledger.setWorkerRole({ kind: "user" }, a.project.id, "builder", {
      summary: "代码实现",
      text: "- [rule] v1",
    }).role;
    const reviewer = ledger.setWorkerRole({ kind: "user" }, a.project.id, "reviewer", {
      summary: "独立审查",
      text: "- [rule] 严审",
    }).role;
    now += 1_000;
    ledger.setWorkerRole({ kind: "user" }, a.project.id, "builder", {
      text: "- [rule] v2",
      reason: "补回归测试要求",
    });

    const insertWorker = (opts: {
      projectId: number;
      pmId: number;
      pmConvId: number;
      title: string;
      createdAt: number;
      status?: "open" | "ended";
      kind?: "task" | "side_chat";
      roleId?: number | null;
      roleRevision?: number | null;
      reviewJson?: string | null;
    }) => {
      const wc = db.get<{ id: number }>(
        "INSERT INTO conversations (kind, pm_id, project_id, title, created_at) VALUES ('worker', ?, ?, ?, ?) RETURNING id",
        opts.pmId,
        opts.projectId,
        opts.title,
        opts.createdAt,
      )!.id;
      const wid = db.get<{ id: number }>(
        `INSERT INTO workers (project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, readonly, workspace, worktree_path, status, review_json, created_at, updated_at, kind)
         VALUES (?, ?, ?, ?, ?, 'task', ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        opts.projectId,
        opts.pmId,
        opts.pmConvId,
        wc,
        opts.title,
        opts.kind === "side_chat" ? 1 : 0,
        opts.reviewJson ? "worktree" : "main",
        opts.reviewJson ? "/tmp/rev" : null,
        opts.status ?? "ended",
        opts.reviewJson ?? null,
        opts.createdAt,
        opts.createdAt,
        opts.kind ?? "task",
      )!.id;
      if (opts.roleId != null && opts.roleRevision != null) {
        db.run(
          "INSERT INTO worker_role_assignments (worker_id, role_id, role_revision) VALUES (?, ?, ?)",
          wid,
          opts.roleId,
          opts.roleRevision,
        );
      }
      // Initial task message from PM (should NOT count as rework).
      db.run(
        `INSERT INTO messages (conversation_id, worker_id, sender, kind, text, dedupe_key, status, created_at, updated_at)
         VALUES (?, ?, 'pm', 'text', 'initial task', ?, 'replied', ?, ?)`,
        wc,
        wid,
        `pm:worker:${wid}:task`,
        opts.createdAt,
        opts.createdAt,
      );
      return { id: wid, convId: wc };
    };

    const insertReport = (
      pmConvId: number,
      wid: number,
      wc: number,
      status: string,
      createdAt: number,
      text = "done",
      suffix = "1",
    ) => {
      db.run(
        `INSERT INTO messages (conversation_id, worker_id, sender, kind, text, meta, dedupe_key, created_at, updated_at)
         VALUES (?, ?, 'system', 'worker', ?, ?, ?, ?, ?)`,
        pmConvId,
        wid,
        text,
        JSON.stringify({ event: "report", workerId: wid, workerConversationId: wc, title: "w", readonly: false, status, summary: "s" }),
        `worker:${wid}:report:${suffix}`,
        createdAt,
        createdAt,
      );
    };

    const reviewJson = JSON.stringify({ branch: "feat", headCommit: "abc", originCommit: null, pr: null });

    // 1. Old (>14d) builder run: excluded from 14d counts, but older than newer runs.
    expect(ROLE_SCORECARD_LONG_WINDOW_DAYS).toBe(WORKER_RETENTION_DAYS);
    const oldW = insertWorker({
      projectId: a.project.id,
      pmId: a.pm.id,
      pmConvId: a.conversation.id,
      title: "old-builder",
      createdAt: now - ROLE_SCORECARD_LONG_WINDOW_MS - 10_000,
      roleId: builderV1.id,
      roleRevision: 1,
    });
    insertReport(a.conversation.id, oldW.id, oldW.convId, "done", now - ROLE_SCORECARD_LONG_WINDOW_MS - 5_000);

    // 2. r1 builder (10d ago): self-reported done, BUT downstream reviewer judged FAIL -> NOT first-pass!
    const t10d = now - ROLE_SCORECARD_SHORT_WINDOW_MS - 3 * 24 * 60 * 60 * 1000;
    const bR1Fail = insertWorker({
      projectId: a.project.id,
      pmId: a.pm.id,
      pmConvId: a.conversation.id,
      title: "r1-fail-by-review",
      createdAt: t10d,
      roleId: builderV1.id,
      roleRevision: 1,
    });
    insertReport(a.conversation.id, bR1Fail.id, bR1Fail.convId, "done", t10d + 100);

    const revFailW = insertWorker({
      projectId: a.project.id,
      pmId: a.pm.id,
      pmConvId: a.conversation.id,
      title: "rev-judged-fail",
      createdAt: t10d + 200,
      roleId: reviewer.id,
      roleRevision: 1,
      reviewJson,
    });
    insertReport(
      a.conversation.id,
      revFailW.id,
      revFailW.convId,
      "done",
      t10d + 300,
      "=== 汇报 ===\n状态: 做完了\n结论: FAIL\n摘要: 发现缺测\n=== 汇报结束 ===",
    );

    const g1 = db.get<{ id: number }>(
      `INSERT INTO task_graphs (project_id, pm_id, conversation_id, title, status, created_at, updated_at)
       VALUES (?, ?, ?, 'G1', 'completed', ?, ?) RETURNING id`,
      a.project.id,
      a.pm.id,
      a.conversation.id,
      t10d,
      t10d + 400,
    )!.id;
    db.run(
      `INSERT INTO task_graph_steps (graph_id, node_key, title, status, review, worker_ids_json, created_at, updated_at)
       VALUES (?, 'impl', 'Impl', 'done', 0, ?, ?, ?)`,
      g1,
      JSON.stringify([bR1Fail.id]),
      t10d,
      t10d + 150,
    );
    db.run(
      `INSERT INTO task_graph_steps (graph_id, node_key, title, status, waiting_for, review, worker_ids_json, artifact_json, created_at, updated_at)
       VALUES (?, 'rev', 'Rev', 'waiting', 'pm', 1, ?, ?, ?, ?)`,
      g1,
      JSON.stringify([revFailW.id]),
      JSON.stringify({ reviewVerdict: "FAIL" }),
      t10d + 200,
      t10d + 350,
    );
    db.run("INSERT INTO task_graph_edges (graph_id, from_key, to_key) VALUES (?, 'impl', 'rev')", g1);

    // 3. r1 builder (8d ago): confirmed checkpoint step with gate-decide & user-blocker-resumed (negative controls: neither counts as rework).
    const t8d = now - ROLE_SCORECARD_SHORT_WINDOW_MS - 24 * 60 * 60 * 1000;
    const bR1Pass = insertWorker({
      projectId: a.project.id,
      pmId: a.pm.id,
      pmConvId: a.conversation.id,
      title: "r1-pass",
      createdAt: t8d,
      roleId: builderV1.id,
      roleRevision: 1,
    });
    db.run(
      `INSERT INTO messages (conversation_id, worker_id, sender, kind, text, dedupe_key, status, created_at, updated_at)
       VALUES (?, ?, 'pm', 'text', 'gate answer', ?, 'replied', ?, ?)`,
      bR1Pass.convId,
      bR1Pass.id,
      `pm:worker:${bR1Pass.id}:gate-decide:1:s1:c1`,
      t8d + 50,
      t8d + 50,
    );
    db.run(
      `INSERT INTO messages (conversation_id, worker_id, sender, kind, text, dedupe_key, status, created_at, updated_at)
       VALUES (?, ?, 'pm', 'text', 'resumed', ?, 'replied', ?, ?)`,
      bR1Pass.convId,
      bR1Pass.id,
      `user-blocker-resumed:9:${bR1Pass.id}`,
      t8d + 60,
      t8d + 60,
    );
    insertReport(a.conversation.id, bR1Pass.id, bR1Pass.convId, "done", t8d + 100);
    const gR1Pass = db.get<{ id: number }>(
      `INSERT INTO task_graphs (project_id, pm_id, conversation_id, title, status, created_at, updated_at)
       VALUES (?, ?, ?, 'GR1Pass', 'completed', ?, ?) RETURNING id`,
      a.project.id,
      a.pm.id,
      a.conversation.id,
      t8d,
      t8d + 120,
    )!.id;
    db.run(
      `INSERT INTO task_graph_steps (graph_id, node_key, title, status, confirm, review, worker_ids_json, created_at, updated_at)
       VALUES (?, 'impl', 'Impl', 'done', 1, 0, ?, ?, ?)`,
      gR1Pass,
      JSON.stringify([bR1Pass.id]),
      t8d,
      t8d + 120,
    );

    // 4. r2 builder (2d ago): clean pass + downstream review PASS.
    const t2d = now - 2 * 24 * 60 * 60 * 1000;
    const bR2Pass = insertWorker({
      projectId: a.project.id,
      pmId: a.pm.id,
      pmConvId: a.conversation.id,
      title: "r2-pass",
      createdAt: t2d,
      roleId: builderV1.id,
      roleRevision: 2,
    });
    insertReport(a.conversation.id, bR2Pass.id, bR2Pass.convId, "done", t2d + 100);
    const revPassW = insertWorker({
      projectId: a.project.id,
      pmId: a.pm.id,
      pmConvId: a.conversation.id,
      title: "rev-pass",
      createdAt: t2d + 200,
      roleId: reviewer.id,
      roleRevision: 1,
      reviewJson,
    });
    insertReport(
      a.conversation.id,
      revPassW.id,
      revPassW.convId,
      "done",
      t2d + 300,
      "=== 汇报 ===\n状态: 做完了\n结论: PASS\n摘要: 全部通过\n=== 汇报结束 ===",
    );
    const g2 = db.get<{ id: number }>(
      `INSERT INTO task_graphs (project_id, pm_id, conversation_id, title, status, created_at, updated_at)
       VALUES (?, ?, ?, 'G2', 'completed', ?, ?) RETURNING id`,
      a.project.id,
      a.pm.id,
      a.conversation.id,
      t2d,
      t2d + 400,
    )!.id;
    db.run(
      `INSERT INTO task_graph_steps (graph_id, node_key, title, status, review, worker_ids_json, created_at, updated_at)
       VALUES (?, 'impl', 'Impl', 'done', 0, ?, ?, ?)`,
      g2,
      JSON.stringify([bR2Pass.id]),
      t2d,
      t2d + 150,
    );
    db.run(
      `INSERT INTO task_graph_steps (graph_id, node_key, title, status, review, worker_ids_json, artifact_json, created_at, updated_at)
       VALUES (?, 'rev', 'Rev', 'done', 1, ?, ?, ?, ?)`,
      g2,
      JSON.stringify([revPassW.id]),
      JSON.stringify({ reviewVerdict: "PASS" }),
      t2d + 200,
      t2d + 350,
    );
    db.run("INSERT INTO task_graph_edges (graph_id, from_key, to_key) VALUES (?, 'impl', 'rev')", g2);

    // 5. r2 builder (1d ago): completed graph step AFTER PM bounce-back rework + timeout + problem (settled, NOT first-pass).
    const t1d = now - 24 * 60 * 60 * 1000;
    const bR2Rough = insertWorker({
      projectId: a.project.id,
      pmId: a.pm.id,
      pmConvId: a.conversation.id,
      title: "r2-rework-timeout-problem",
      createdAt: t1d,
      roleId: builderV1.id,
      roleRevision: 2,
    });
    db.run(
      `INSERT INTO messages (conversation_id, worker_id, sender, kind, text, dedupe_key, status, created_at, updated_at)
       VALUES (?, ?, 'pm', 'text', 'rework please', ?, 'replied', ?, ?)`,
      bR2Rough.convId,
      bR2Rough.id,
      `pm:worker:${bR2Rough.id}:uuid-followup`,
      t1d + 50,
      t1d + 50,
    );
    db.run(
      `INSERT INTO messages (conversation_id, worker_id, sender, kind, text, meta, dedupe_key, created_at, updated_at)
       VALUES (?, ?, 'system', 'text', 'timeout', ?, ?, ?, ?)`,
      a.conversation.id,
      bR2Rough.id,
      JSON.stringify({ event: "worker.max_time_exceeded", workerId: bR2Rough.id, workerConversationId: bR2Rough.convId, maxTimeMs: 60_000 }),
      `sys:timeout:${bR2Rough.id}`,
      t1d + 80,
      t1d + 80,
    );
    insertReport(a.conversation.id, bR2Rough.id, bR2Rough.convId, "problem", t1d + 100, "stuck", "1");
    insertReport(a.conversation.id, bR2Rough.id, bR2Rough.convId, "done", t1d + 200, "fixed", "2");
    const gR2Rough = db.get<{ id: number }>(
      `INSERT INTO task_graphs (project_id, pm_id, conversation_id, title, status, created_at, updated_at)
       VALUES (?, ?, ?, 'GR2Rough', 'completed', ?, ?) RETURNING id`,
      a.project.id,
      a.pm.id,
      a.conversation.id,
      t1d,
      t1d + 220,
    )!.id;
    db.run(
      `INSERT INTO task_graph_steps (graph_id, node_key, title, status, confirm, review, worker_ids_json, created_at, updated_at)
       VALUES (?, 'impl', 'Impl', 'done', 1, 0, ?, ?, ?)`,
      gR2Rough,
      JSON.stringify([bR2Rough.id]),
      t1d,
      t1d + 220,
    );

    // 5b. Negative controls:
    // - off-graph r2 builder that ONLY self-reported done must NOT enter First-pass denominator or numerator;
    // - in-graph r2 builder on a plain step (confirm=0, no downstream review) that self-reported done must ALSO NOT enter First-pass.
    const bR2OffGraphDone = insertWorker({
      projectId: a.project.id,
      pmId: a.pm.id,
      pmConvId: a.conversation.id,
      title: "r2-off-graph-self-done",
      createdAt: t1d + 300,
      roleId: builderV1.id,
      roleRevision: 2,
    });
    insertReport(a.conversation.id, bR2OffGraphDone.id, bR2OffGraphDone.convId, "done", t1d + 350);

    const bR2UnverifiedStep = insertWorker({
      projectId: a.project.id,
      pmId: a.pm.id,
      pmConvId: a.conversation.id,
      title: "r2-in-graph-unverified-done",
      createdAt: t1d + 400,
      roleId: builderV1.id,
      roleRevision: 2,
    });
    insertReport(a.conversation.id, bR2UnverifiedStep.id, bR2UnverifiedStep.convId, "done", t1d + 450);
    const gUnverified = db.get<{ id: number }>(
      `INSERT INTO task_graphs (project_id, pm_id, conversation_id, title, status, created_at, updated_at)
       VALUES (?, ?, ?, 'GUnverified', 'completed', ?, ?) RETURNING id`,
      a.project.id,
      a.pm.id,
      a.conversation.id,
      t1d + 400,
      t1d + 460,
    )!.id;
    db.run(
      `INSERT INTO task_graph_steps (graph_id, node_key, title, status, confirm, review, worker_ids_json, created_at, updated_at)
       VALUES (?, 'plain', 'Plain', 'done', 0, 0, ?, ?, ?)`,
      gUnverified,
      JSON.stringify([bR2UnverifiedStep.id]),
      t1d + 400,
      t1d + 460,
    );

    // 6. r2 builder still open & running (counts in uses7d/uses14d, NOT in settled14d).
    const tNow = now - 10_000;
    insertWorker({
      projectId: a.project.id,
      pmId: a.pm.id,
      pmConvId: a.conversation.id,
      title: "r2-open",
      status: "open",
      createdAt: tNow,
      roleId: builderV1.id,
      roleRevision: 2,
    });

    // 7. Bare task workers in project A (1 clean pass, 1 problem) + side_chat (must be excluded) + project B bare worker (must be isolated).
    const bareOk = insertWorker({
      projectId: a.project.id,
      pmId: a.pm.id,
      pmConvId: a.conversation.id,
      title: "bare-ok",
      createdAt: t2d,
    });
    insertReport(a.conversation.id, bareOk.id, bareOk.convId, "done", t2d + 50);
    // Manual user stop on bareOk? No, keep bareOk clean; add turn_failed(被停止了) negative control on a second clean bare worker.
    const bareStopped = insertWorker({
      projectId: a.project.id,
      pmId: a.pm.id,
      pmConvId: a.conversation.id,
      title: "bare-problem",
      createdAt: t1d,
    });
    insertReport(a.conversation.id, bareStopped.id, bareStopped.convId, "gave_up", t1d + 50);
    // Side-chat worker (must be ignored by bare baseline).
    insertWorker({
      projectId: a.project.id,
      pmId: a.pm.id,
      pmConvId: a.conversation.id,
      title: "side-chat-ignored",
      kind: "side_chat",
      createdAt: t1d,
    });
    // Project B bare worker (must not leak into Project A baseline).
    insertWorker({
      projectId: b.project.id,
      pmId: b.pm.id,
      pmConvId: b.conversation.id,
      title: "other-project-bare",
      createdAt: t1d,
    });

    const builderDetail = ledger.getWorkerRole(a.project.id, "builder");
    expect(builderDetail.scorecard).toMatchObject({
      uses7d: 5, // bR2Pass, bR2Rough, bR2OffGraphDone, bR2UnverifiedStep, r2-open
      uses14d: 7, // + bR1Fail, bR1Pass (oldW excluded)
      lastUsedAt: tNow,
      revisionCount: 1,
      settled14d: 4, // bR2OffGraphDone, bR2UnverifiedStep & r2-open excluded (no objective downstream verification)
      firstPass14d: 2, // bR1Pass + bR2Pass (bR1Fail failed downstream review, bR2Rough reworked/timed out/problem)
      deliveredReviewFail: { count: 1, total: 2 },
      asReviewerFail: { count: 0, total: 0 },
      rework: { count: 1, total: 7 },
      timeout: { count: 1, total: 7 },
      problem: { count: 1, total: 7 },
      revisionComparison: {
        beforeRevisionMax: 1,
        currentRevision: 2,
        before: { count: 1, total: 2 },
        after: { count: 1, total: 2 },
      },
    });
    expect(builderDetail.scorecard.byRevision).toEqual([
      { revision: 2, uses: 5, settled: 2, firstPass: 1, rework: 1, deliveredReviewFail: 0, deliveredReviewTotal: 1 },
      { revision: 1, uses: 2, settled: 2, firstPass: 1, rework: 0, deliveredReviewFail: 1, deliveredReviewTotal: 1 },
    ]);

    const reviewerDetail = ledger.getWorkerRole(a.project.id, "reviewer");
    expect(reviewerDetail.scorecard).toMatchObject({
      uses7d: 1,
      uses14d: 2,
      settled14d: 2,
      firstPass14d: 2, // Reviewer judging FAIL is doing its job, not a failure of the reviewer!
      deliveredReviewFail: { count: 0, total: 0 },
      asReviewerFail: { count: 1, total: 2 },
      revisionComparison: null,
    });

    // Standalone off-graph bare workers have no downstream verification: excluded from First-pass denominator, counted in Runs & Problem.
    expect(builderDetail.bareBaseline).toMatchObject({
      uses7d: 2,
      uses14d: 2,
      settled14d: 0,
      firstPass14d: 0,
      problem: { count: 1, total: 2 },
    });
    expect(ledger.getWorkerRoleBareBaseline(a.project.id)).toEqual(builderDetail.bareBaseline);

    // Cap check: byRevision never exceeds ROLE_SCORECARD_REVISIONS_MAX.
    const manyRole = ledger.setWorkerRole({ kind: "user" }, b.project.id, "many-revs", { summary: "多版本", text: "- [rule] r1" }).role;
    for (let rev = 1; rev <= ROLE_SCORECARD_REVISIONS_MAX + 3; rev++) {
      insertWorker({
        projectId: b.project.id,
        pmId: b.pm.id,
        pmConvId: b.conversation.id,
        title: `rev-${rev}`,
        createdAt: now - 1_000,
        roleId: manyRole.id,
        roleRevision: rev,
      });
    }
    expect(ledger.getWorkerRole(b.project.id, "many-revs").scorecard.byRevision).toHaveLength(ROLE_SCORECARD_REVISIONS_MAX);
  });

  it("counts step takeover as rework, distinguishes start_timeout from manual stop, and bounds 7d bare-dispatch reminders", () => {
    const { pm, project, conversation, sessionId } = makePmWithProject("返工PM", repoA);
    const role = ledger.setWorkerRole({ kind: "user" }, project.id, "impl", { summary: "实现", text: "- [rule] ok" }).role;

    const addTaskWorker = (title: string, createdAt: number, withRole: boolean) => {
      const wc = db.get<{ id: number }>(
        "INSERT INTO conversations (kind, pm_id, project_id, title, created_at) VALUES ('worker', ?, ?, ?, ?) RETURNING id",
        pm.id,
        project.id,
        title,
        createdAt,
      )!.id;
      const wid = db.get<{ id: number }>(
        `INSERT INTO workers (project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, workspace, status, created_at, updated_at, kind)
         VALUES (?, ?, ?, ?, ?, 't', 'main', 'ended', ?, ?, 'task') RETURNING id`,
        project.id,
        pm.id,
        conversation.id,
        wc,
        title,
        createdAt,
        createdAt,
      )!.id;
      if (withRole) {
        db.run("INSERT INTO worker_role_assignments (worker_id, role_id, role_revision) VALUES (?, ?, 1)", wid, role.id);
      }
      return { id: wid, convId: wc };
    };

    const wTakeoverOld = addTaskWorker("old-attempt", now - 2_000, true);
    const wTakeoverNew = addTaskWorker("new-attempt", now - 1_000, true);
    const gId = db.get<{ id: number }>(
      `INSERT INTO task_graphs (project_id, pm_id, conversation_id, title, status, created_at, updated_at)
       VALUES (?, ?, ?, 'TakeoverGraph', 'completed', ?, ?) RETURNING id`,
      project.id,
      pm.id,
      conversation.id,
      now - 2_000,
      now - 500,
    )!.id;
    db.run(
      `INSERT INTO task_graph_steps (graph_id, node_key, title, status, confirm, review, worker_ids_json, created_at, updated_at)
       VALUES (?, 's1', 'Step 1', 'done', 1, 0, ?, ?, ?)`,
      gId,
      JSON.stringify([wTakeoverOld.id, wTakeoverNew.id]),
      now - 2_000,
      now - 500,
    );
    // Old attempt hit start_timeout -> counts as timeout + problem + rework.
    db.run(
      `INSERT INTO messages (conversation_id, worker_id, sender, kind, text, meta, dedupe_key, created_at, updated_at)
       VALUES (?, ?, 'system', 'worker', 'failed', ?, ?, ?, ?)`,
      conversation.id,
      wTakeoverOld.id,
      JSON.stringify({ event: "turn_failed", workerId: wTakeoverOld.id, workerConversationId: wTakeoverOld.convId, title: "old", readonly: false, status: null, summary: "start_timeout: 60s" }),
      `worker:${wTakeoverOld.id}:turn_failed:1`,
      now - 1_500,
      now - 1_500,
    );
    // New attempt succeeded, plus a separate worker manually stopped by user (negative control: not counted as role problem).
    const wUserStopped = addTaskWorker("manual-stop", now - 800, true);
    db.run(
      `INSERT INTO messages (conversation_id, worker_id, sender, kind, text, meta, dedupe_key, created_at, updated_at)
       VALUES (?, ?, 'system', 'worker', 'stopped', ?, ?, ?, ?)`,
      conversation.id,
      wUserStopped.id,
      JSON.stringify({ event: "turn_failed", workerId: wUserStopped.id, workerConversationId: wUserStopped.convId, title: "stop", readonly: false, status: null, summary: "被停止了" }),
      `worker:${wUserStopped.id}:turn_failed:2`,
      now - 700,
      now - 700,
    );

    const sc = ledger.getWorkerRole(project.id, "impl").scorecard;
    expect(sc.rework).toEqual({ count: 1, total: 3 });
    expect(sc.timeout).toEqual({ count: 1, total: 3 });
    expect(sc.problem).toEqual({ count: 1, total: 3 }); // wTakeoverOld only; wUserStopped excluded
    expect(sc.settled14d).toBe(2); // wTakeoverOld (replaced) + wTakeoverNew (completed); wUserStopped excluded
    expect(sc.firstPass14d).toBe(1); // wTakeoverNew completed step cleanly

    // Negative control: bare workers older than 7 days do not trigger the 0-role threshold.
    ledger.removeWorkerRole({ kind: "user" }, project.id, "impl", "清理角色测零角色阈值");
    for (let i = 0; i < ROLE_BARE_DISPATCH_REMIND_THRESHOLD; i++) {
      addTaskWorker(`expired-bare-${i}`, now - ROLE_BARE_DISPATCH_REMIND_WINDOW_MS - 60_000, false);
    }
    const res = ledger.hubCall(
      sessionId,
      "worker.start",
      { title: "fresh-bare", task: "do work", noWorktree: true },
    );
    expect(res.text).not.toContain("role set");
    expect(ROLE_DISPATCH_REMINDER_SESSIONS_MAX).toBeGreaterThan(0);
  });

  it("excludes purged conversations from message-dependent denominators while preserving Runs, and bounds lastUsedAt scan", () => {
    const { pm, project, conversation } = makePmWithProject("留存边界PM", repoA);
    const builder = ledger.setWorkerRole({ kind: "user" }, project.id, "builder", { summary: "实现", text: "- [rule] ok" }).role;
    const purgedOnly = ledger.setWorkerRole({ kind: "user" }, project.id, "purged-only", { summary: "仅清理", text: "- [rule] ok" }).role;
    const legacy = ledger.setWorkerRole({ kind: "user" }, project.id, "legacy", { summary: "远古", text: "- [rule] ok" }).role;
    const withinCap = ledger.setWorkerRole({ kind: "user" }, project.id, "within-cap", { summary: "界内", text: "- [rule] ok" }).role;

    const seedWorker = (title: string, createdAt: number, roleId: number | null) => {
      const wc = db.get<{ id: number }>(
        "INSERT INTO conversations (kind, pm_id, project_id, title, created_at) VALUES ('worker', ?, ?, ?, ?) RETURNING id",
        pm.id,
        project.id,
        title,
        createdAt,
      )!.id;
      const wid = db.get<{ id: number }>(
        `INSERT INTO workers (project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, workspace, status, created_at, updated_at, kind)
         VALUES (?, ?, ?, ?, ?, 't', 'main', 'ended', ?, ?, 'task') RETURNING id`,
        project.id,
        pm.id,
        conversation.id,
        wc,
        title,
        createdAt,
        createdAt,
      )!.id;
      if (roleId !== null) {
        db.run("INSERT INTO worker_role_assignments (worker_id, role_id, role_revision) VALUES (?, ?, 1)", wid, roleId);
      }
      return { id: wid, convId: wc };
    };

    const completeStepFor = (title: string, wid: number, at: number) => {
      const gid = db.get<{ id: number }>(
        `INSERT INTO task_graphs (project_id, pm_id, conversation_id, title, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'completed', ?, ?) RETURNING id`,
        project.id,
        pm.id,
        conversation.id,
        title,
        at,
        at + 50,
      )!.id;
      db.run(
        `INSERT INTO task_graph_steps (graph_id, node_key, title, status, confirm, review, worker_ids_json, created_at, updated_at)
         VALUES (?, 's1', 'Step', 'done', 1, 0, ?, ?, ?)`,
        gid,
        JSON.stringify([wid]),
        at,
        at + 50,
      );
    };

    // Two reworked graph runs inside 14d; one will be purged like worker-retention (>300 ended workers), one stays unpurged.
    const t2d = now - 2 * 24 * 60 * 60 * 1000;
    const wPurged = seedWorker("purged-run", t2d, builder.id);
    const wAlive = seedWorker("alive-run", t2d + 1_000, builder.id);
    completeStepFor("G-purged", wPurged.id, t2d);
    completeStepFor("G-alive", wAlive.id, t2d + 1_000);
    for (const w of [wPurged, wAlive]) {
      db.run(
        `INSERT INTO messages (conversation_id, worker_id, sender, kind, text, dedupe_key, status, created_at, updated_at)
         VALUES (?, ?, 'pm', 'text', 'followup rework', ?, 'replied', ?, ?)`,
        w.convId,
        w.id,
        `pm:worker:${w.id}:rework`,
        t2d + 10,
        t2d + 10,
      );
    }
    db.run(
      `INSERT INTO messages (conversation_id, worker_id, sender, kind, text, meta, dedupe_key, status, created_at, updated_at)
       VALUES (?, ?, 'system', 'worker', 'err', ?, ?, 'replied', ?, ?)`,
      conversation.id,
      wPurged.id,
      JSON.stringify({ event: "report", status: "problem" }),
      `worker:${wPurged.id}:report:1`,
      t2d + 20,
      t2d + 20,
    );

    // Before purge: both workers contribute to rework (2/2), problem (1/2), settled (2), firstPass (0).
    expect(ledger.getWorkerRole(project.id, "builder").scorecard).toMatchObject({
      uses7d: 2,
      uses14d: 2,
      settled14d: 2,
      firstPass14d: 0,
      rework: { count: 2, total: 2 },
      problem: { count: 1, total: 2 },
    });

    // Simulate worker-retention purge on wPurged and a single-run purged-only role.
    const wPurgedOnly = seedWorker("purged-only-run", t2d + 2_000, purgedOnly.id);
    completeStepFor("G-purged-only", wPurgedOnly.id, t2d + 2_000);
    for (const convId of [wPurged.convId, wPurgedOnly.convId]) {
      db.run("DELETE FROM messages WHERE conversation_id = ?", convId);
      db.run("INSERT INTO conversation_purges (conversation_id, purged_at) VALUES (?, ?)", convId, now - 1_000);
    }

    // After purge: wPurged stays in Runs (uses14d=2) and byRevision.uses=2, but leaves message-dependent denominators so rates do not distort.
    const afterPurge = ledger.getWorkerRole(project.id, "builder").scorecard;
    expect(afterPurge).toMatchObject({
      uses7d: 2,
      uses14d: 2,
      settled14d: 1,
      firstPass14d: 0,
      rework: { count: 1, total: 1 },
      timeout: { count: 0, total: 1 },
      problem: { count: 0, total: 1 },
    });
    expect(afterPurge.byRevision).toEqual([
      { revision: 1, uses: 2, settled: 1, firstPass: 0, rework: 1, deliveredReviewFail: 0, deliveredReviewTotal: 0 },
    ]);
    expect(ledger.getWorkerRole(project.id, "purged-only").scorecard).toMatchObject({
      uses7d: 1,
      uses14d: 1,
      lastUsedAt: t2d + 2_000,
      settled14d: 0,
      firstPass14d: 0,
      rework: { count: 0, total: 0 },
      timeout: { count: 0, total: 0 },
      problem: { count: 0, total: 0 },
    });

    // Bounded lastUsedAt scan: a role older than ROLE_SCORECARD_SCAN_MAX_WORKERS recent project workers is bounded out, while one inside the cap is kept.
    const tOld = now - ROLE_SCORECARD_LONG_WINDOW_MS - 60_000;
    db.transaction(() => {
      seedWorker("legacy-ancient", tOld - 1_000, legacy.id);
      seedWorker("within-cap-old", tOld, withinCap.id);
      for (let i = 0; i < ROLE_SCORECARD_SCAN_MAX_WORKERS - 1; i++) {
        seedWorker(`pad-${i}`, tOld - 5_000, null);
      }
    });
    expect(ledger.getWorkerRole(project.id, "legacy").scorecard.lastUsedAt).toBeNull();
    expect(ledger.getWorkerRole(project.id, "within-cap").scorecard).toMatchObject({
      uses14d: 0,
      lastUsedAt: tOld,
    });
  });

  it("counts explicit confirm rejection as settled rework (not first-pass) and ignores non-canonical Chinese meta.status", () => {
    const { pm, project, conversation } = makePmWithProject("核验口径PM", repoA);
    const role = ledger.setWorkerRole({ kind: "user" }, project.id, "impl", { summary: "实现", text: "- [rule] ok" }).role;

    const seed = (title: string, at: number) => {
      const wc = db.get<{ id: number }>(
        "INSERT INTO conversations (kind, pm_id, project_id, title, created_at) VALUES ('worker', ?, ?, ?, ?) RETURNING id",
        pm.id,
        project.id,
        title,
        at,
      )!.id;
      const wid = db.get<{ id: number }>(
        `INSERT INTO workers (project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, workspace, status, created_at, updated_at, kind)
         VALUES (?, ?, ?, ?, ?, 't', 'main', 'ended', ?, ?, 'task') RETURNING id`,
        project.id,
        pm.id,
        conversation.id,
        wc,
        title,
        at,
        at,
      )!.id;
      db.run("INSERT INTO worker_role_assignments (worker_id, role_id, role_revision) VALUES (?, ?, 1)", wid, role.id);
      return { id: wid, convId: wc };
    };

    // 1. Confirm checkpoint rejected via resumed gate-decide message -> settled, reworked, NOT first-pass.
    const wRejected = seed("checkpoint-rejected", now - 2_000);
    const gRej = db.get<{ id: number }>(
      `INSERT INTO task_graphs (project_id, pm_id, conversation_id, title, status, created_at, updated_at)
       VALUES (?, ?, ?, 'GRej', 'active', ?, ?) RETURNING id`,
      project.id,
      pm.id,
      conversation.id,
      now - 2_000,
      now - 1_500,
    )!.id;
    db.run(
      `INSERT INTO task_graph_steps (graph_id, node_key, title, status, confirm, review, worker_ids_json, created_at, updated_at)
       VALUES (?, 's1', 'Step', 'done', 1, 0, ?, ?, ?)`,
      gRej,
      JSON.stringify([wRejected.id]),
      now - 2_000,
      now - 1_500,
    );
    db.run(
      `INSERT INTO messages (conversation_id, worker_id, sender, kind, text, dedupe_key, status, created_at, updated_at)
       VALUES (?, ?, 'pm', 'text', '【用户检查点打回】步骤「Step」未通过用户检查点确认', ?, 'replied', ?, ?)`,
      wRejected.convId,
      wRejected.id,
      `pm:worker:${wRejected.id}:gate-decide:${gRej}:s1:rej1`,
      now - 1_800,
      now - 1_800,
    );

    // 2. Non-canonical Chinese meta.status ("有问题") is dead data never emitted by insertReport -> not counted as problem.
    const wBogusMeta = seed("non-canonical-meta", now - 1_000);
    db.run(
      `INSERT INTO messages (conversation_id, worker_id, sender, kind, text, meta, dedupe_key, status, created_at, updated_at)
       VALUES (?, ?, 'system', 'worker', 'report', ?, ?, 'replied', ?, ?)`,
      conversation.id,
      wBogusMeta.id,
      JSON.stringify({ event: "report", status: "有问题" }),
      `worker:${wBogusMeta.id}:report:1`,
      now - 900,
      now - 900,
    );

    const sc = ledger.getWorkerRole(project.id, "impl").scorecard;
    expect(sc.settled14d).toBe(1);
    expect(sc.firstPass14d).toBe(0);
    expect(sc.rework).toEqual({ count: 1, total: 2 });
    expect(sc.problem).toEqual({ count: 0, total: 2 });
  });

  it("attributes confirm=1 checkpoint rejections from settled ask messages across takeover, PM decide, external graph done, and closed-card controls", () => {
    const { project, sessionId } = makePmWithProject("检查点归因PM", repoA);
    for (const name of ["first-worker", "takeover-worker", "pm-decide-role", "done-after-reject", "closed-then-pass"]) {
      ledger.setWorkerRole({ kind: "user" }, project.id, name, { summary: name, text: "- [rule] ok" });
    }

    const reportDone = (workerId: WorkerId, summary: string) => {
      const s = db.get<{ id: number; conversation_id: number }>(
        "SELECT id, conversation_id FROM agent_sessions WHERE worker_id = ? ORDER BY generation DESC LIMIT 1",
        workerId,
      )!;
      const input = db.get<{ id: number }>(
        "SELECT id FROM messages WHERE conversation_id = ? AND sender IN ('pm', 'user') ORDER BY id DESC LIMIT 1",
        s.conversation_id,
      )!;
      const store = createSessionStore(db);
      store.update(s.id, { status: "running", pid: 40_000 + workerId });
      ledger.applyDriverEvent(s.id, { type: "message.delivered", messageIds: [input.id], at: ++now });
      ledger.applyDriverEvent(s.id, { type: "message.processing", messageIds: [input.id], at: ++now });
      ledger.applyDriverEvent(s.id, {
        type: "agent.text",
        uuid: `chk-${workerId}-${++now}`,
        text: `${REPORT_START}\n状态: 做完了\n摘要: ${summary}\n${REPORT_END}`,
        at: now,
      });
      ledger.applyDriverEvent(s.id, {
        type: "turn.ended",
        ok: true,
        interrupted: false,
        messageIds: [input.id],
        durationMs: 20,
        at: ++now,
      });
      store.update(s.id, { status: "ended", pid: null });
    };

    const startConfirmStep = (title: string, role: string) => {
      now += 1_000;
      const { graph } = ledger.hubCall(sessionId, "graph.create", {
        specJson: JSON.stringify({
          title,
          steps: [{ key: "design", title: "方案", brief: "写方案", confirm: true, readonly: true, role }],
        }),
      }).data;
      const workerId = graph.nodes[0]!.activeWorkerId!;
      now += 1_000;
      reportDone(workerId, "初稿完成");
      now += 1_000;
      ledger.hubCall(sessionId, "worker.end", { workerId });
      now += 1_000;
      const asked = ledger.hubCall(sessionId, "ask", { graphId: graph.id, node: "design", text: "请确认方案" }).data;
      return { graphId: graph.id, workerId, askMessageId: asked.messageId };
    };

    // 1. Ended W1 rejected by user, then new W2 takes over -> W1 gets rejection, W2 is NOT blamed even if graph cancels.
    const gTakeover = startConfirmStep("G-Takeover", "first-worker");
    now += 1_000;
    ledger.decideTaskNode(gTakeover.graphId, "design", {
      clientId: "rej-takeover-1",
      choice: CONFIRM_REJECT_OPTION,
      note: "补齐边界条件",
    });
    now += 1_000;
    ledger.hubCall(sessionId, "worker.start", {
      graphId: gTakeover.graphId,
      node: "design",
      title: "接手改方案",
      task: "按打回意见修改",
      role: "takeover-worker",
      noWorktree: true,
    });
    expect(ledger.getWorkerRole(project.id, "first-worker").scorecard).toMatchObject({
      uses14d: 1,
      settled14d: 1,
      firstPass14d: 0,
      rework: { count: 1, total: 1 },
    });
    expect(ledger.getWorkerRole(project.id, "takeover-worker").scorecard).toMatchObject({
      uses14d: 1,
      settled14d: 0,
      firstPass14d: 0,
      rework: { count: 0, total: 1 },
    });
    now += 1_000;
    ledger.hubCall(sessionId, "graph.cancel", { graphId: gTakeover.graphId });
    expect(ledger.getWorkerRole(project.id, "takeover-worker").scorecard).toMatchObject({
      uses14d: 1,
      settled14d: 0,
      firstPass14d: 0,
      rework: { count: 0, total: 1 },
    });

    // 2. Ended W1 rejected via PM `hub graph decide --choice 打回` -> must NOT be lost.
    const gPmDecide = startConfirmStep("G-PmDecide", "pm-decide-role");
    now += 1_000;
    ledger.hubCall(sessionId, "graph.decide", {
      graphId: gPmDecide.graphId,
      nodeKey: "design",
      choice: CONFIRM_REJECT_OPTION,
      note: "口头打回",
    });
    expect(ledger.getWorkerRole(project.id, "pm-decide-role").scorecard).toMatchObject({
      uses14d: 1,
      settled14d: 1,
      firstPass14d: 0,
      rework: { count: 1, total: 1 },
    });

    // 3. Ended W1 rejected by user, then PM finishes externally via `hub graph done` -> must NOT become 100% first-pass.
    const gDoneAfterRej = startConfirmStep("G-DoneAfterRej", "done-after-reject");
    now += 1_000;
    ledger.decideTaskNode(gDoneAfterRej.graphId, "design", {
      clientId: "rej-then-done-1",
      choice: CONFIRM_REJECT_OPTION,
      note: "漏掉说明",
    });
    now += 1_000;
    ledger.hubCall(sessionId, "graph.done", { graphId: gDoneAfterRej.graphId, nodeKey: "design", summary: "PM 外部补齐" });
    expect(ledger.getWorkerRole(project.id, "done-after-reject").scorecard).toMatchObject({
      uses14d: 1,
      settled14d: 1,
      firstPass14d: 0,
      rework: { count: 1, total: 1 },
    });

    // 4. Negative control: closing/replacing a checkpoint card and then passing it must stay clean first-pass.
    const gClosed = startConfirmStep("G-ClosedPass", "closed-then-pass");
    now += 1_000;
    ledger.hubCall(sessionId, "ask.close", { messageId: gClosed.askMessageId });
    now += 1_000;
    ledger.hubCall(sessionId, "ask", { graphId: gClosed.graphId, node: "design", text: "重新确认方案" });
    now += 1_000;
    ledger.decideTaskNode(gClosed.graphId, "design", {
      clientId: "pass-after-close-1",
      choice: CONFIRM_PASS_OPTION,
    });
    expect(ledger.getWorkerRole(project.id, "closed-then-pass").scorecard).toMatchObject({
      uses14d: 1,
      settled14d: 1,
      firstPass14d: 1,
      rework: { count: 0, total: 1 },
    });
  });

  it("keeps First-pass denominator symmetric on plain-step takeovers while counting anchored downstream-review step takeovers", () => {
    const { pm, project, conversation } = makePmWithProject("换人对称PM", repoA);
    const plainRole = ledger.setWorkerRole({ kind: "user" }, project.id, "plain-step", { summary: "普通步骤", text: "- [rule] ok" }).role;
    const reviewedRole = ledger.setWorkerRole({ kind: "user" }, project.id, "reviewed-step", { summary: "带审步骤", text: "- [rule] ok" }).role;

    const seed = (title: string, at: number, roleId: number) => {
      const wc = db.get<{ id: number }>(
        "INSERT INTO conversations (kind, pm_id, project_id, title, created_at) VALUES ('worker', ?, ?, ?, ?) RETURNING id",
        pm.id,
        project.id,
        title,
        at,
      )!.id;
      const wid = db.get<{ id: number }>(
        `INSERT INTO workers (project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, workspace, status, created_at, updated_at, kind)
         VALUES (?, ?, ?, ?, ?, 't', 'main', 'ended', ?, ?, 'task') RETURNING id`,
        project.id,
        pm.id,
        conversation.id,
        wc,
        title,
        at,
        at,
      )!.id;
      db.run("INSERT INTO worker_role_assignments (worker_id, role_id, role_revision) VALUES (?, ?, 1)", wid, roleId);
      return wid;
    };

    // 1. Plain step (confirm=0, no downstream review): W1 replaced by W2 -> rework counts, settled14d stays 0 (no 0/1 lock-in).
    const wp1 = seed("plain-w1", now - 4_000, plainRole.id);
    const wp2 = seed("plain-w2", now - 3_000, plainRole.id);
    const gPlain = db.get<{ id: number }>(
      `INSERT INTO task_graphs (project_id, pm_id, conversation_id, title, status, created_at, updated_at)
       VALUES (?, ?, ?, 'GPlainTakeover', 'completed', ?, ?) RETURNING id`,
      project.id,
      pm.id,
      conversation.id,
      now - 4_000,
      now - 2_500,
    )!.id;
    db.run(
      `INSERT INTO task_graph_steps (graph_id, node_key, title, status, confirm, review, worker_ids_json, created_at, updated_at)
       VALUES (?, 'plain', 'Plain', 'done', 0, 0, ?, ?, ?)`,
      gPlain,
      JSON.stringify([wp1, wp2]),
      now - 4_000,
      now - 2_500,
    );

    expect(ledger.getWorkerRole(project.id, "plain-step").scorecard).toMatchObject({
      uses14d: 2,
      settled14d: 0,
      firstPass14d: 0,
      rework: { count: 1, total: 2 },
    });

    // 2. Positive control: step with confirm=0 BUT outgoing edge to a review=1 step -> replaced W1 still enters settled14d.
    const wr1 = seed("reviewed-w1", now - 2_000, reviewedRole.id);
    const wr2 = seed("reviewed-w2", now - 1_000, reviewedRole.id);
    const gReviewed = db.get<{ id: number }>(
      `INSERT INTO task_graphs (project_id, pm_id, conversation_id, title, status, created_at, updated_at)
       VALUES (?, ?, ?, 'GReviewedTakeover', 'active', ?, ?) RETURNING id`,
      project.id,
      pm.id,
      conversation.id,
      now - 2_000,
      now - 500,
    )!.id;
    db.run(
      `INSERT INTO task_graph_steps (graph_id, node_key, title, status, confirm, review, worker_ids_json, created_at, updated_at)
       VALUES (?, 'impl', 'Impl', 'running', 0, 0, ?, ?, ?)`,
      gReviewed,
      JSON.stringify([wr1, wr2]),
      now - 2_000,
      now - 500,
    );
    db.run(
      `INSERT INTO task_graph_steps (graph_id, node_key, title, status, confirm, review, worker_ids_json, created_at, updated_at)
       VALUES (?, 'rev', 'Rev', 'pending', 0, 1, '[]', ?, ?)`,
      gReviewed,
      now - 2_000,
      now - 2_000,
    );
    db.run("INSERT INTO task_graph_edges (graph_id, from_key, to_key) VALUES (?, 'impl', 'rev')", gReviewed);

    expect(ledger.getWorkerRole(project.id, "reviewed-step").scorecard).toMatchObject({
      uses14d: 2,
      settled14d: 1,
      firstPass14d: 0,
      rework: { count: 1, total: 2 },
    });
  });
});
