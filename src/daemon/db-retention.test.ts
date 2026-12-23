// 账本定期清理的调度（db-retention.ts）：分批、批间让出、一轮上限、出错只记日志、关机后不再开始新的一批。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ROUTER_AUDIT_LOG_MAX_ROWS,
  ROUTER_AUDIT_LOG_RETENTION_MS,
  ROUTER_COMMANDS_RETENTION_MAX,
  ROUTER_COMMANDS_RETENTION_MS,
  ROUTER_ITEMS_TERMINAL_MAX_ROWS,
  ROUTER_ITEM_RETENTION_MS,
  WORKER_PURGE_BATCH_ROWS,
  WORKER_PURGE_ROUND_MAX_ROWS,
  WORKER_RETENTION_INTERVAL_MS,
} from "../shared/limits.ts";
import { runRetentionRound, startWorkerRetention } from "./db-retention.ts";
import { createLedger } from "./ledger/index.ts";
import type { WorkerPurgeBatch } from "./ledger/worker-retention.ts";
import { openDatabase } from "./store/index.ts";
import { openTestDb } from "./store/test-helpers.ts";

afterEach(() => {
  vi.useRealTimers();
});

const db = openDatabase(":memory:");

function fakeLedger(batches: WorkerPurgeBatch[]) {
  const calls: Array<{ now: number | undefined; maxRows: number | undefined }> = [];
  let i = 0;
  return {
    calls,
    ledger: {
      purgeExpiredWorkerConversations: (now?: number, maxRows?: number): WorkerPurgeBatch => {
        calls.push({ now, maxRows });
        return batches[Math.min(i++, batches.length - 1)]!;
      },
    },
  };
}

describe("runRetentionRound", () => {
  it("一批一批清到没有为止：批与批之间让出一次事件循环，每批最多 WORKER_PURGE_BATCH_ROWS 行，汇总写一行日志", async () => {
    const { ledger, calls } = fakeLedger([
      { rows: 500, purged: [1], more: true },
      { rows: 500, purged: [], more: true },
      { rows: 120, purged: [2, 3], more: false },
    ]);
    const log: string[] = [];
    let yields = 0;
    const round = await runRetentionRound({ ledger, db, log: (l) => log.push(l), now: () => 42, yieldToLoop: async () => void yields++ });
    expect(round).toMatchObject({ workers: 3, rows: 1_120, batches: 3, pages: 0 });
    expect(round.batchMs).toHaveLength(3);
    expect(yields).toBe(2);
    expect(calls.map((c) => c.now)).toEqual([42, 42, 42]);
    expect(calls.every((c) => c.maxRows! <= WORKER_PURGE_BATCH_ROWS)).toBe(true);
    expect(log).toHaveLength(1);
    expect(log[0]).toContain("清了 3 个的对话（1120 行，3 批）");
  });

  it("一轮最多 WORKER_PURGE_ROUND_MAX_ROWS 行：没清完的留给下一轮，最后一批只要剩下的额度", async () => {
    const { ledger, calls } = fakeLedger([{ rows: WORKER_PURGE_BATCH_ROWS, purged: [], more: true }]);
    const round = await runRetentionRound({ ledger, db, log: () => {}, yieldToLoop: async () => {} });
    expect(round.rows).toBe(WORKER_PURGE_ROUND_MAX_ROWS);
    expect(round.batches).toBe(WORKER_PURGE_ROUND_MAX_ROWS / WORKER_PURGE_BATCH_ROWS);
    expect(calls.at(-1)!.maxRows).toBe(WORKER_PURGE_BATCH_ROWS);
  });

  it("没有要清的：不写日志", async () => {
    const { ledger } = fakeLedger([{ rows: 0, purged: [], more: false }]);
    const log: string[] = [];
    expect(await runRetentionRound({ ledger, db, log: (l) => log.push(l) })).toMatchObject({ rows: 0, batches: 1 });
    expect(log).toEqual([]);
  });

  it("出错只记日志不抛；已经做完的部分算数", async () => {
    let n = 0;
    const ledger = {
      purgeExpiredWorkerConversations: (): WorkerPurgeBatch => {
        if (++n === 2) throw new Error("database is locked");
        return { rows: 10, purged: [], more: true };
      },
    };
    const log: string[] = [];
    const round = await runRetentionRound({ ledger, db, log: (l) => log.push(l), yieldToLoop: async () => {} });
    expect(round.rows).toBe(10);
    expect(log.some((l) => l.includes("清理已收工 Worker 的对话出错：database is locked"))).toBe(true);
  });

  it("关机了：不再开始新的一批", async () => {
    const { ledger, calls } = fakeLedger([{ rows: 1, purged: [], more: true }]);
    let stopped = false;
    const round = await runRetentionRound({ ledger, db, log: () => {}, yieldToLoop: async () => void (stopped = true), isStopped: () => stopped });
    expect(calls).toHaveLength(1);
    expect(round.batches).toBe(1);
  });
});

describe("startWorkerRetention", () => {
  it("启动时先来一轮，之后每 WORKER_RETENTION_INTERVAL_MS 一轮；上一轮没完不叠；停止后不再来", async () => {
    vi.useFakeTimers();
    const { ledger, calls } = fakeLedger([{ rows: 0, purged: [], more: false }]);
    const stop = startWorkerRetention({ ledger, db, log: () => {} });
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(WORKER_RETENTION_INTERVAL_MS);
    expect(calls).toHaveLength(2);
    stop();
    await vi.advanceTimersByTimeAsync(WORKER_RETENTION_INTERVAL_MS * 3);
    expect(calls).toHaveLength(2);
  });
});

describe("Router 的到期清理，任务图历史随项目保留", () => {
  it("按保留期分批清理已决 router_items、超限 router_commands / router_audit_log；第 91 天已完成的任务图和步骤仍可查", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-hub-retention-rg-"));
    const realDb = openTestDb();
    const realLedger = createLedger(realDb, { pmHomeRoot: join(root, "pm-home"), dataHome: root });
    try {
      const { pm, conversation, sessionId } = realLedger.createPm({ name: "小林", persona: "" });
      const nowMs = 200 * 24 * 60 * 60 * 1000;
      const oldRouterAt = nowMs - ROUTER_ITEM_RETENTION_MS - 1_000;
      const freshRouterAt = nowMs - 1_000;
      const oldGraphAt = nowMs - 91 * 24 * 60 * 60 * 1000;

      const projectId = Number(
        realDb.run(
          "INSERT INTO projects (name, pm_id, conversation_id, created_at, updated_at) VALUES ('foo', ?, ?, 100, 100)",
          pm.id,
          conversation.id,
        ).lastInsertRowid,
      );

      // 过期已归档汇报（应被清） vs 过期但仍 pending 的拍板（绝不能清！） vs 未到期已归档（保留）
      realDb.run(
        `INSERT INTO router_items (pm_id, project_id, conversation_id, kind, status, summary, created_at, updated_at)
         VALUES (?, ?, ?, 'report', 'archived', '旧汇报', ?, ?)`,
        pm.id,
        projectId,
        conversation.id,
        oldRouterAt,
        oldRouterAt,
      );
      realDb.run(
        `INSERT INTO router_items (pm_id, project_id, conversation_id, kind, status, question, options_json, created_at, updated_at)
         VALUES (?, ?, ?, 'decision', 'pending', '一直未答的拍板', '["A","B"]', ?, ?)`,
        pm.id,
        projectId,
        conversation.id,
        oldRouterAt,
        oldRouterAt,
      );
      realDb.run(
        `INSERT INTO router_items (pm_id, project_id, conversation_id, kind, status, summary, created_at, updated_at)
         VALUES (?, ?, ?, 'report', 'archived', '近期汇报', ?, ?)`,
        pm.id,
        projectId,
        conversation.id,
        freshRouterAt,
        freshRouterAt,
      );

      // 520 条指令与 530 条审计日志 -> 收缩至 <= 500
      realDb.exec("BEGIN");
      for (let i = 1; i <= 520; i++) {
        realDb.run(
          `INSERT INTO router_commands (client_id, input_text, vendor, status, created_at, updated_at)
           VALUES (?, 'cmd', 'claude', 'dispatched', ?, ?)`,
          `c-${i}`,
          freshRouterAt + i,
          freshRouterAt + i,
        );
      }
      for (let i = 1; i <= 530; i++) {
        realDb.run("INSERT INTO router_audit_log (actor, action, created_at) VALUES ('pm', 'router.report', ?)", freshRouterAt + i);
      }
      realDb.exec("COMMIT");

      // 结束 91 天的任务图和一直没动的活跃图都要留着
      const oldGid = Number(
        realDb.run(
          `INSERT INTO task_graphs (project_id, pm_id, conversation_id, title, status, created_at, updated_at, completed_at)
           VALUES (?, ?, ?, '老图', 'completed', ?, ?, ?)`,
          projectId,
          pm.id,
          conversation.id,
          oldGraphAt,
          oldGraphAt,
          oldGraphAt,
        ).lastInsertRowid,
      );
      realDb.run(
        "INSERT INTO task_graph_steps (graph_id, node_key, title, status, created_at, updated_at) VALUES (?, 'a', 'A', 'done', ?, ?)",
        oldGid,
        oldGraphAt,
        oldGraphAt,
      );
      realDb.run(
        `INSERT INTO task_graphs (project_id, pm_id, conversation_id, title, status, created_at, updated_at)
         VALUES (?, ?, ?, '活跃老图', 'active', ?, ?)`,
        projectId,
        pm.id,
        conversation.id,
        oldGraphAt,
        oldGraphAt,
      );
      const graphRows = () => ["task_graphs", "task_graph_steps", "task_graph_step_states"].map((table) => realDb.all(`SELECT * FROM ${table}`));
      const graphsBefore = graphRows();

      await runRetentionRound({ ledger: realLedger, db: realDb, log: () => {}, now: () => nowMs, yieldToLoop: async () => {} });

      const remainingItems = realDb.all<{ status: string }>("SELECT status FROM router_items ORDER BY id");
      expect(remainingItems.map((r) => r.status)).toEqual(["pending", "archived"]);
      expect(realDb.get<{ n: number }>("SELECT count(*) AS n FROM router_commands")!.n).toBe(ROUTER_COMMANDS_RETENTION_MAX);
      expect(realDb.get<{ n: number }>("SELECT count(*) AS n FROM router_audit_log")!.n).toBe(ROUTER_AUDIT_LOG_MAX_ROWS);
      expect(graphRows()).toEqual(graphsBefore);
      expect(realLedger.hubCall(sessionId, "graph.show", { graphId: oldGid }).data.graph).toMatchObject({ title: "老图", status: "completed", nodes: [{ key: "a", status: "done" }] });
    } finally {
      realLedger.close();
      realDb.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the 301st ended graph while capping terminal router_items and expiring router_commands and router_audit_log", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-hub-retention-caps-"));
    const realDb = openTestDb();
    const realLedger = createLedger(realDb, { pmHomeRoot: join(root, "pm-home"), dataHome: root });
    try {
      const { pm, conversation } = realLedger.createPm({ name: "小林", persona: "" });
      const nowMs = 300 * 24 * 60 * 60 * 1000;
      const fresh = nowMs - 1_000;
      const projectId = Number(
        realDb.run(
          "INSERT INTO projects (name, pm_id, conversation_id, created_at, updated_at) VALUES ('foo', ?, ?, 100, 100)",
          pm.id,
          conversation.id,
        ).lastInsertRowid,
      );

      realDb.transaction(() => {
        for (let i = 0; i < 301; i++) {
          realDb.run(
            `INSERT INTO task_graphs (project_id, pm_id, conversation_id, title, status, created_at, updated_at, completed_at)
             VALUES (?, ?, ?, ?, ${i % 2 === 0 ? "'completed'" : "'cancelled'"}, ?, ?, ?)`,
            projectId,
            pm.id,
            conversation.id,
            `g-${i}`,
            fresh + i,
            fresh + i,
            fresh + i,
          );
        }
        for (let i = 0; i < ROUTER_ITEMS_TERMINAL_MAX_ROWS + 6; i++) {
          realDb.run(
            `INSERT INTO router_items (pm_id, project_id, conversation_id, kind, status, summary, created_at, updated_at)
             VALUES (?, ?, ?, 'report', 'archived', ?, ?, ?)`,
            pm.id,
            projectId,
            conversation.id,
            `r-${i}`,
            fresh + i,
            fresh + i,
          );
        }
        // Expired router_commands and router_audit_log below row cap must still be deleted by TTL.
        realDb.run(
          `INSERT INTO router_commands (client_id, input_text, vendor, status, created_at, updated_at)
           VALUES ('expired-cmd', 'cmd', 'claude', 'dispatched', ?, ?)`,
          nowMs - ROUTER_COMMANDS_RETENTION_MS - 1_000,
          nowMs - ROUTER_COMMANDS_RETENTION_MS - 1_000,
        );
        realDb.run(
          `INSERT INTO router_commands (client_id, input_text, vendor, status, created_at, updated_at)
           VALUES ('fresh-cmd', 'cmd', 'claude', 'dispatched', ?, ?)`,
          fresh,
          fresh,
        );
        realDb.run(
          "INSERT INTO router_audit_log (actor, action, created_at) VALUES ('pm', 'old', ?)",
          nowMs - ROUTER_AUDIT_LOG_RETENTION_MS - 1_000,
        );
        realDb.run("INSERT INTO router_audit_log (actor, action, created_at) VALUES ('pm', 'fresh', ?)", fresh);
      });

      await runRetentionRound({ ledger: realLedger, db: realDb, log: () => {}, now: () => nowMs, yieldToLoop: async () => {} });

      expect(realDb.get<{ n: number }>("SELECT count(*) AS n FROM task_graphs WHERE status != 'active'")!.n).toBe(301);
      expect(realDb.get<{ n: number }>("SELECT count(*) AS n FROM router_items WHERE status != 'pending'")!.n).toBe(ROUTER_ITEMS_TERMINAL_MAX_ROWS);
      expect(realDb.all<{ client_id: string }>("SELECT client_id FROM router_commands")).toEqual([{ client_id: "fresh-cmd" }]);
      expect(realDb.all<{ action: string }>("SELECT action FROM router_audit_log")).toEqual([{ action: "fresh" }]);
    } finally {
      realLedger.close();
      realDb.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
