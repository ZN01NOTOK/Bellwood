// 编排简化第 5a 步端到端账本测试（docs/orchestration-simplify-design.md 第 4.1～4.6、6、9.3、9.4、13 节）：
// - 两步单线图（impl -> followup）自动开工、汇报“做完了”自动收工、同线续同一个 worktree 与分支、PM 中途 0 次被叫醒、末步发交付单；
// - 三路/四路并行探索再汇总（a, b, c -> sum）多路交棒拼装与 12,000 字上限截断落盘 launch/<sessionId>/upstream/<stepKey>.md；
// - 汇报填写“偏离”自动踩刹车停在 waiting:pm 叫醒 PM；“做完了”但“问题”非无时交棒照走并抄送 PM；
// - 分叉步骤 addWorktree 指定 base 为上游分支、base: "main" 从主干开、跳过中间步骤向上追溯最近未跳过上游交棒与目录；
// - 自动拉起时厂商没登录置为 waiting:user 挂卡并告诉 PM，PM 也可以调 worker start --node 换人自动复用任务与交棒并写回新 vendor/model/effort；
// - hub graph cancel / 网页取消自动停掉所有在跑 Worker；hub worker end 仅作停机不再标步骤 done。
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AnyActionRow } from "../../shared/actions.ts";
import { isTaskGraphReadyToFinish, type ConversationId, type PmId, type SessionId, type TaskNode, type WorkerId } from "../../shared/domain.ts";
import {
  HANDOFF_NOTE_MAX_CHARS,
  HANDOFF_REPORT_FILE_MAX_CHARS,
  HANDOFF_REPORT_TOTAL_MAX_CHARS,
  HANDOFF_TOTAL_MAX_CHARS,
} from "../../shared/limits.ts";
import { removeSessionLaunchDir, sessionLaunchDir, workerSetupLogPath } from "../../shared/paths.ts";
import { buildReadonlyPolicy } from "../../shared/readonly-policy.ts";
import type { AgentVendor, VendorAvailability } from "../../shared/vendors.ts";
import { REVIEW_CHECKLIST } from "../../shared/review.ts";
import { REPORT_END, REPORT_START } from "../../shared/worker.ts";
import { scopeAllowsWrite, workerWriteScope } from "../../shared/write-scope.ts";
import { addWorktree, resolveBranchTip } from "../git/index.ts";
import { createWorktreeCreateHandler } from "../handlers.ts";
import { systemPromptOf } from "../test-helpers.ts";
import { createSessionStore, migrate, type Db } from "../store/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { createResolveFolder } from "./files.ts";
import { createLedger, type SqliteLedger } from "./index.ts";
import { buildStepFirstMessage, refreshHandoffBranch, upstreamReportFilePath } from "./task-graph-handoff.ts";
import { createObservedQuotaStore, type ObservedQuotaStore } from "../quota/observed-quota.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

const stateOf = (n: Pick<TaskNode, "status" | "waitingFor" | "skipped">): string => {
  if (n.status === "waiting") return `waiting:${n.waitingFor}`;
  return n.status === "done" && n.skipped ? "skipped" : n.status;
};

function buildReportBlock(fields: {
  status: "做完了" | "有问题" | "放弃了";
  summary: string;
  commit?: string;
  pr?: string;
  tests?: string;
  deviation?: string;
  handoff?: string;
  questions?: string;
}): string {
  const lines = [
    REPORT_START,
    `状态: ${fields.status}`,
    `摘要: ${fields.summary}`,
    `提交: ${fields.commit ?? "无"}`,
    `PR: ${fields.pr ?? "无"}`,
    `测试: ${fields.tests ?? "pnpm test 通过"}`,
    `偏离: ${fields.deviation ?? "无"}`,
    ...(fields.handoff !== undefined ? [`交棒: ${fields.handoff}`] : []),
    `问题: ${fields.questions ?? "无"}`,
    REPORT_END,
  ];
  return lines.join("\n");
}

describe("编排简化第 5a 步：自动开工、同线续目录、多路交棒落盘、偏离刹车与取消停机", () => {
  let db: Db;
  let root: string;
  let dataHome: string;
  let pmHomeRoot: string;
  let worktreesDir: string;
  let launchDir: string;
  let setupLogsDir: string;
  let repoDir: string;
  let now: number;
  let ledger: SqliteLedger;
  let observedQuota: ObservedQuotaStore;
  let enqueued: AnyActionRow[];
  let availabilityByVendor: Partial<Record<AgentVendor, VendorAvailability>>;
  let lin: { pmId: PmId; conversationId: ConversationId; sessionId: SessionId };
  let setupRuns: WorkerId[];

  beforeEach(() => {
    now = 1_710_000_000_000;
    enqueued = [];
    availabilityByVendor = {};
    setupRuns = [];
    root = realpathSync(mkdtempSync(join(tmpdir(), "agent-hub-s5a-")));
    dataHome = join(root, "data");
    pmHomeRoot = join(dataHome, "pm-home");
    worktreesDir = join(dataHome, "worktrees");
    launchDir = join(dataHome, "state", "launch");
    setupLogsDir = join(dataHome, "state", "logs", "setup");
    repoDir = join(root, "repo");
    mkdirSync(pmHomeRoot, { recursive: true });
    mkdirSync(worktreesDir, { recursive: true });
    mkdirSync(launchDir, { recursive: true });
    mkdirSync(setupLogsDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    git(repoDir, "init", "-b", "main");
    writeFileSync(join(repoDir, "README.md"), "# repo\n");
    git(repoDir, "add", "README.md");
    git(repoDir, "commit", "-m", "initial commit");

    db = openTestDb();
    migrate(db);
    observedQuota = createObservedQuotaStore({ db, now: () => now });
    ledger = createLedger(db, {
      now: () => now,
      pmHomeRoot,
      dataHome,
      worktreesDir,
      launchDir,
      setupLogsDir,
      userHome: root,
      osSandboxed: () => true,
      observedQuota,
      models: { current: () => null, availability: (vendor) => availabilityByVendor[vendor] ?? "available" },
      resolveFolder: createResolveFolder({ dataHome, userHome: root }),
    });
    ledger.onActionEnqueued((a) => enqueued.push(a));

    const created = ledger.createPm({ name: "林经理", persona: "严谨", folder: repoDir });
    lin = {
      pmId: created.pm.id,
      conversationId: created.conversation.id,
      sessionId: created.sessionId,
    };
    enqueued.length = 0;
  });

  afterEach(() => {
    ledger.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const runWorktreeCreate = async (workerId: WorkerId) => {
    const handler = createWorktreeCreateHandler({
      ledger,
      resolveTip: resolveBranchTip,
      probePr: async () => null,
      addWorktree,
      setup: {
        start: (req) => {
          setupRuns.push(req.workerId);
          req.onDone({
            kind: "ok",
            command: req.command,
            exitCode: 0,
            signal: null,
            error: null,
            timeoutMs: 60_000,
            durationMs: 120,
            tail: "done",
            logPath: req.logPath,
            logError: null,
          });
          return true;
        },
      },
      setupLogPath: (id) => workerSetupLogPath(setupLogsDir, id),
    });
    await handler({
      id: ++now,
      type: "worktree.create",
      dedupeKey: String(workerId),
      params: { workerId },
      status: "running",
      attempts: 1,
      nextAttemptAt: now,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    });
  };

  const workerSessionOf = (workerId: WorkerId) =>
    db.get<{ id: number; conversation_id: number; vendor: string; model: string | null; effort: string | null; cwd: string }>(
      "SELECT id, conversation_id, vendor, model, effort, cwd FROM agent_sessions WHERE worker_id = ? ORDER BY generation DESC LIMIT 1",
      workerId,
    )!;

  const firstWorkerMessageOf = (workerId: WorkerId) => {
    const s = workerSessionOf(workerId);
    return db.get<{ id: number; text: string }>(
      "SELECT id, text FROM messages WHERE conversation_id = ? ORDER BY id ASC LIMIT 1",
      s.conversation_id,
    )!;
  };

  const runWorkerReportTurn = (workerId: WorkerId, replyText: string, opts?: { keepProcessAlive?: boolean }) => {
    const s = workerSessionOf(workerId);
    const inputMsg = db.get<{ id: number }>(
      "SELECT id FROM messages WHERE conversation_id = ? AND sender IN ('pm', 'user') ORDER BY id DESC LIMIT 1",
      s.conversation_id,
    )!;
    const store = createSessionStore(db);
    store.update(s.id, { status: "running", pid: 40_000 + workerId });
    ledger.applyDriverEvent(s.id, { type: "message.delivered", messageIds: [inputMsg.id], at: ++now });
    ledger.applyDriverEvent(s.id, { type: "message.processing", messageIds: [inputMsg.id], at: ++now });
    ledger.applyDriverEvent(s.id, { type: "agent.text", uuid: `u-${workerId}-${++now}`, text: replyText, at: now });
    ledger.applyDriverEvent(s.id, {
      type: "turn.ended",
      ok: true,
      interrupted: false,
      messageIds: [inputMsg.id],
      durationMs: 25,
      at: ++now,
    });
    if (!opts?.keepProcessAlive) {
      store.update(s.id, { status: "ended", pid: null });
    }
  };

  const pmSendActions = () =>
    enqueued.filter(
      (a): a is Extract<AnyActionRow, { type: "session.send" }> =>
        a.type === "session.send" && a.params.sessionId === lin.sessionId,
    );

  it("单线两步图（impl -> followup）：建图即开工、同线接手同一个 worktree 与分支（不重跑 setup、等上游退出才启动）、Worker hub status，且 PM 中途 0 次被叫醒直到交付单", async () => {
    ledger.hubCall(lin.sessionId, "project.setup", { command: "echo setup-ok" });
    enqueued.length = 0;

    const createRes = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "修复时间流翻页乱序",
        goal: "修复总助时间流翻页游标乱序，补回归测试。",
        steps: [
          {
            key: "impl",
            title: "实现并提 PR",
            brief: "修好翻页游标比较逻辑并提 PR。",
            maxTime: "45m",
          },
          {
            // 未写 deps：steps 默认串接在 impl 后面
            key: "followup",
            title: "补边界用例",
            brief: "重点核查游标边界与空页退化。",
            vendor: "codex",
            model: "gpt-5",
            effort: "high",
          },
        ],
      }),
    });

    const g0 = createRes.data.graph;
    expect(g0.goal).toBe("修复总助时间流翻页游标乱序，补回归测试。");
    expect(g0.edges).toEqual([{ fromKey: "impl", toKey: "followup" }]);
    expect(g0.nodes.map((n) => [n.key, stateOf(n)])).toEqual([
      ["impl", "running"],
      ["followup", "pending"],
    ]);
    // 全量快照瘦身：不带 goal 和 brief 正文
    const snapGraph = ledger.snapshot().activeTaskGraphs[0]!;
    expect(snapGraph.goal).toBeUndefined();
    expect(snapGraph.nodes[0]!.brief).toBeUndefined();

    const w1Id = g0.nodes[0]!.activeWorkerId!;
    expect(w1Id).toBeTypeOf("number");
    expect(pmSendActions()).toHaveLength(0);

    // 建出真实 git worktree 并跑一次 setup
    await runWorktreeCreate(w1Id);
    expect(setupRuns).toEqual([w1Id]);
    const w1Row = db.get<{ worktree_path: string; branch: string; task: string }>(
      "SELECT worktree_path, branch, task FROM workers WHERE id = ?",
      w1Id,
    )!;
    expect(w1Row.task).toContain("## 目标（整张图共用，每一步看到的都一样）");
    expect(w1Row.task).toContain("## 你这一步：实现并提 PR（第 1/2 步）");
    expect(firstWorkerMessageOf(w1Id).text).toContain("【系统：开工】");
    expect(firstWorkerMessageOf(w1Id).text).toContain(`Worker #${w1Id}（实现并提 PR）`);
    expect(firstWorkerMessageOf(w1Id).text).toContain(w1Row.worktree_path);
    expect(firstWorkerMessageOf(w1Id).text).toContain(w1Row.branch);
    expect(firstWorkerMessageOf(w1Id).text).toContain("修复总助时间流翻页游标乱序，补回归测试。");
    expect(firstWorkerMessageOf(w1Id).text).toContain("修好翻页游标比较逻辑并提 PR。");
    expect(systemPromptOf(ledger.getLaunchContext(workerSessionOf(w1Id).id), w1Row.worktree_path)).not.toContain(
      "修好翻页游标比较逻辑并提 PR。",
    );

    // 在 w1 的 worktree 提交代码，并留一个未提交的现场文件
    writeFileSync(join(w1Row.worktree_path, "cursor.ts"), "export const fix = 1;\n");
    git(w1Row.worktree_path, "add", "cursor.ts");
    git(w1Row.worktree_path, "commit", "-m", "fix cursor");
    const commit1 = git(w1Row.worktree_path, "rev-parse", "--short", "HEAD");
    writeFileSync(join(w1Row.worktree_path, "scratch.log"), "local repro notes\n");

    // 第 1 步汇报“做完了”（先保持 w1 进程还未退 pid != null，验证 w2 等待锁）
    enqueued.length = 0;
    runWorkerReportTurn(
      w1Id,
      `已完成实现。\n\n${buildReportBlock({
        status: "做完了",
        summary: "修好翻页游标并补了单测",
        commit: commit1,
        pr: "https://github.com/ZN01NOTOK/Bellwood/pull/315",
        tests: "pnpm vitest run router.test.ts 全绿",
        deviation: "无",
        handoff: "改动在 cursor.ts，临时复现日志在 scratch.log，最担心相同时刻同 id 边界。",
        questions: "无",
      })}`,
      { keepProcessAlive: true },
    );

    // PM 中途 0 次被叫醒！
    expect(pmSendActions()).toHaveLength(0);

    const g1 = ledger.hubCall(lin.sessionId, "graph.show", { graphId: g0.id }).data.graph;
    expect(g1.nodes.map((n) => [n.key, stateOf(n)])).toEqual([
      ["impl", "done"],
      ["followup", "running"],
    ]);
    expect(g1.nodes[0]!.artifact).toMatchObject({
      branch: w1Row.branch,
      commit: commit1,
      prUrl: "https://github.com/ZN01NOTOK/Bellwood/pull/315",
      summary: "修好翻页游标并补了单测",
    });
    expect(db.get<{ status: string }>("SELECT status FROM workers WHERE id = ?", w1Id)?.status).toBe("ended");

    const w2Id = g1.nodes[1]!.activeWorkerId!;
    const w2Row = db.get<{ worktree_path: string; branch: string; task: string }>(
      "SELECT worktree_path, branch, task FROM workers WHERE id = ?",
      w2Id,
    )!;
    // 接手同一个 worktreePath 与同一条分支，且绝不重新登记 worktree.create / 不重跑 setup
    expect(w2Row.worktree_path).toBe(w1Row.worktree_path);
    expect(w2Row.branch).toBe(w1Row.branch);
    expect(enqueued.filter((a) => a.type === "worktree.create")).toHaveLength(0);
    expect(setupRuns).toEqual([w1Id]);

    const w2Sess = workerSessionOf(w2Id);
    expect(w2Sess).toMatchObject({ vendor: "codex", model: "gpt-5", effort: "high", cwd: w1Row.worktree_path });

    // 沙箱可写目录自动包含接手的 worktree
    const scope = workerWriteScope({ role: "worker", dataDir: dataHome, cwd: w2Sess.cwd })!;
    expect(scope.writableDirs).toEqual([w1Row.worktree_path]);
    expect(scopeAllowsWrite(scope, join(w1Row.worktree_path, "cursor.ts"))).toBe(true);

    // 在上游会话彻底退出前，worktree.sync 不动目录、下游首轮也不发，避免双写；上游退出并同步完才放行
    const w2FirstMsg = firstWorkerMessageOf(w2Id);
    expect(ledger.waitsForFirstTurn(w2Sess.id, w2FirstMsg.id)).toBe(true);
    expect(ledger.getWorktreeSyncTask(w2Id)).toEqual({ kind: "wait" });
    createSessionStore(db).update(workerSessionOf(w1Id).id, { status: "ended", pid: null });
    expect(ledger.waitsForFirstTurn(w2Sess.id, w2FirstMsg.id)).toBe(true);
    ledger.onWorktreeSynced(w2Id, null);
    expect(ledger.waitsForFirstTurn(w2Sess.id, w2FirstMsg.id)).toBe(false);

    // 上游提交与未提交文件都在同一个目录里
    expect(readFileSync(join(w2Row.worktree_path, "scratch.log"), "utf8")).toBe("local repro notes\n");

    // 动态目标/职责/目录与上游交棒统一在第一条消息里各出现一次（静态系统提示词不重复带）
    expect(w2Row.task).toContain("重点核查游标边界与空页退化。");
    expect(w2Row.task).not.toContain(REVIEW_CHECKLIST);
    const w2SysPrompt = systemPromptOf(ledger.getLaunchContext(w2Sess.id), w2Row.worktree_path);
    expect(w2SysPrompt).not.toContain("重点核查游标边界与空页退化。");
    expect(w2FirstMsg.text).toContain("【系统：交棒】");
    expect(w2FirstMsg.text).toContain(`Worker #${w2Id}（补边界用例）`);
    expect(w2FirstMsg.text).toContain(`这是上一步（Worker #${w1Id}）用过的工作目录和分支`);
    expect(w2FirstMsg.text).toContain("重点核查游标边界与空页退化。");
    expect(w2FirstMsg.text).toContain("改动在 cursor.ts，临时复现日志在 scratch.log");
    expect(w2FirstMsg.text).toContain("PR：https://github.com/ZN01NOTOK/Bellwood/pull/315");
    expect(w2FirstMsg.text).toContain(`分支：${w1Row.branch}（你已经在这个工作目录和分支上）`);

    // Worker 角色调 hub status：返回 Worker 编号、图目标、本步职责、上游交棒摘要与工作目录
    const workerStatus = ledger.hubCall(w2Sess.id, "status", {});
    expect(workerStatus.text).toContain(`Worker #${w2Id}`);
    expect(workerStatus.text).toContain("修复总助时间流翻页游标乱序");
    expect(workerStatus.text).toContain("重点核查游标边界与空页退化");
    expect(workerStatus.text).toContain("修好翻页游标并补了单测");
    expect(workerStatus.text).toContain(w1Row.worktree_path);
    expect(workerStatus.data).toMatchObject({
      role: "worker",
      taskGraph: {
        id: g0.id,
        stepKey: "followup",
        stepIndex: 2,
        totalSteps: 2,
        goal: "修复总助时间流翻页游标乱序，补回归测试。",
        upstream: [
          expect.objectContaining({
            key: "impl",
            prUrl: "https://github.com/ZN01NOTOK/Bellwood/pull/315",
          }),
        ],
      },
    });

    // 图仍 active 且下游在用目录时，worktree 清理严格禁止回收
    expect(ledger.isWorkerCleanable(w1Id)).toBe(false);
    expect(ledger.isWorkerCleanable(w2Id)).toBe(false);

    // 第 2 步在同一分支补提交并汇报“做完了” -> 发交付单叫醒 PM（全程唯一次叫醒 PM）
    writeFileSync(join(w2Row.worktree_path, "cursor.ts"), "export const fix = 2;\n");
    git(w2Row.worktree_path, "add", "cursor.ts");
    git(w2Row.worktree_path, "commit", "-m", "edge cases");
    const commit2 = git(w2Row.worktree_path, "rev-parse", "--short", "HEAD");

    enqueued.length = 0;
    runWorkerReportTurn(
      w2Id,
      buildReportBlock({
        status: "做完了",
        summary: "补了同 id 排序稳定性用例",
        commit: commit2,
        tests: "pnpm vitest run 全绿",
        deviation: "无",
        handoff: "核查并通过 cursor.ts:1，补了同 id 断言。",
        questions: "无",
      }),
    );

    const g2 = ledger.hubCall(lin.sessionId, "graph.show", { graphId: g0.id }).data.graph;
    expect(isTaskGraphReadyToFinish(g2)).toBe(true);
    expect(db.get<{ status: string }>("SELECT status FROM workers WHERE id = ?", w2Id)?.status).toBe("ended");

    // PM 此时才收到唯一 1 条交付单消息
    const pmSends = pmSendActions();
    expect(pmSends).toHaveLength(1);
    const deliveryMsg = ledger.getMessage(pmSends[0]!.params.messageId)!;
    expect(deliveryMsg.text).toContain("图里画的步骤都做完了，等你验收交付");
    expect(deliveryMsg.text).toContain("https://github.com/ZN01NOTOK/Bellwood/pull/315");
    expect(deliveryMsg.text).toContain("核查并通过 cursor.ts:1，补了同 id 断言。");

    // 步骤都做完、没有下游会再接手这个目录：图还没 finish 也不挡清理（是否已合并、保留期由清理器再判断）
    expect(ledger.isWorkerCleanable(w1Id)).toBe(true);
    ledger.hubCall(lin.sessionId, "graph.finish", { graphId: g0.id, summary: "PR #315 已合并" });
    expect(ledger.isWorkerCleanable(w1Id)).toBe(true);
  });

  it("三路与四路并行探索再汇总（a, b, c -> sum）：多路交棒拼装、12,000 字总上限均分截断并落盘 launch/<sessionId>/upstream/<stepKey>.md，沙箱可读且随启动目录清理", async () => {
    // 1) 三路并行 a, b, c -> sum：每路写 5,000 字（超单路 4,000 上限，三路共 15,000 超 12,000 总上限）
    const g3 = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "三路探索汇总",
        goal: "对比三种索引结构并给出汇总方案。",
        steps: [
          { key: "a", title: "探索 BTree", brief: "测 BTree", readonly: true, deps: [] },
          { key: "b", title: "探索 LSM", brief: "测 LSM", readonly: true, deps: [] },
          { key: "c", title: "探索 Hash", brief: "测 Hash", readonly: true, deps: [] },
          { key: "sum", title: "汇总结论", brief: "整合三路报告", readonly: true, deps: ["a", "b", "c"] },
        ],
      }),
    }).data.graph;

    expect(g3.nodes.map((n) => [n.key, stateOf(n)])).toEqual([
      ["a", "running"],
      ["b", "running"],
      ["c", "running"],
      ["sum", "pending"],
    ]);
    for (const k of ["a", "b", "c"]) {
      const wid = g3.nodes.find((n) => n.key === k)!.activeWorkerId!;
      await runWorktreeCreate(wid);
    }
    enqueued.length = 0;

    for (const [idx, k] of (["a", "b", "c"] as const).entries()) {
      const wid = g3.nodes.find((n) => n.key === k)!.activeWorkerId!;
      const longHandoff = `${k.toUpperCase()}-结论-` + "详".repeat(5_000);
      runWorkerReportTurn(
        wid,
        buildReportBlock({
          status: "做完了",
          summary: `${k} 探索完成`,
          handoff: longHandoff,
        }),
      );
      const snap = ledger.hubCall(lin.sessionId, "graph.show", { graphId: g3.id }).data.graph;
      if (idx < 2) {
        expect(stateOf(snap.nodes.find((n) => n.key === "sum")!)).toBe("pending");
      } else {
        expect(stateOf(snap.nodes.find((n) => n.key === "sum")!)).toBe("running");
      }
    }
    expect(pmSendActions()).toHaveLength(0);

    const g3After = ledger.hubCall(lin.sessionId, "graph.show", { graphId: g3.id }).data.graph;
    const sumWid = g3After.nodes.find((n) => n.key === "sum")!.activeWorkerId!;
    const sumSess = workerSessionOf(sumWid);
    const sumMsg = firstWorkerMessageOf(sumWid).text;

    expect(sumMsg).toContain("【系统：交棒】");
    expect(sumMsg).toContain("「探索 BTree」（a");
    expect(sumMsg).toContain("「探索 LSM」（b");
    expect(sumMsg).toContain("「探索 Hash」（c");
    // 三路合计“详”字被严格限制在 12,000 字以内（每路 <= 4,000 字）
    const xiangCount = [...sumMsg.matchAll(/详/g)].length;
    expect(xiangCount).toBeLessThanOrEqual(HANDOFF_TOTAL_MAX_CHARS);
    expect(xiangCount).toBeGreaterThan(HANDOFF_TOTAL_MAX_CHARS - 100);

    // 完整未截断汇报已落盘到 launch/<sessionId>/upstream/<stepKey>.md
    const readonlyPolicy = buildReadonlyPolicy({ homeDir: root, stateDir: join(dataHome, "state") });
    const sumScope = workerWriteScope({ role: "worker", dataDir: dataHome, cwd: sumSess.cwd })!;
    for (const k of ["a", "b", "c"]) {
      const expectedFile = join(sessionLaunchDir(launchDir, sumSess.id), "upstream", `${k}.md`);
      expect(sumMsg).toContain(`完整汇报：${expectedFile}`);
      expect(existsSync(expectedFile)).toBe(true);
      const diskContent = readFileSync(expectedFile, "utf8");
      expect([...diskContent.matchAll(/详/g)].length).toBe(5_000);
      // 确认只读沙箱不禁读该路径，且写沙箱禁止篡改 state/launch/
      expect(readonlyPolicy.secretPaths.some((sec) => expectedFile.startsWith(sec))).toBe(false);
      expect(scopeAllowsWrite(sumScope, expectedFile)).toBe(false);
    }

    // Worker 调 hub status 也能拿到全部三路 reportFile
    const sumStatus = ledger.hubCall(sumSess.id, "status", {});
    expect(sumStatus.data).toMatchObject({
      role: "worker",
      taskGraph: {
        stepKey: "sum",
        upstream: [
          expect.objectContaining({ key: "a", reportFile: join(sessionLaunchDir(launchDir, sumSess.id), "upstream", "a.md") }),
          expect.objectContaining({ key: "b", reportFile: join(sessionLaunchDir(launchDir, sumSess.id), "upstream", "b.md") }),
          expect.objectContaining({ key: "c", reportFile: join(sessionLaunchDir(launchDir, sumSess.id), "upstream", "c.md") }),
        ],
      },
    });

    // 启动目录清理时 upstream/ 随会话启动目录一并删除
    removeSessionLaunchDir(launchDir, sumSess.id);
    expect(existsSync(join(sessionLaunchDir(launchDir, sumSess.id), "upstream"))).toBe(false);

    // 2) 四路并行 d1..d4 -> merge：每路 3,600 字（单路未超 HANDOFF_NOTE_MAX_CHARS=4000，但 4 路合计 14,400 超 12,000 -> 每路均分 3,000 字截断落盘）
    const g4 = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "四路均分截断",
        steps: [
          { key: "d1", title: "方向 1", brief: "探 1", deps: [] },
          { key: "d2", title: "方向 2", brief: "探 2", deps: [] },
          { key: "d3", title: "方向 3", brief: "探 3", deps: [] },
          { key: "d4", title: "方向 4", brief: "探 4", deps: [] },
          { key: "merge", title: "四路汇总", brief: "汇总", deps: ["d1", "d2", "d3", "d4"] },
        ],
      }),
    }).data.graph;
    for (const k of ["d1", "d2", "d3", "d4"]) {
      const wid = g4.nodes.find((n) => n.key === k)!.activeWorkerId!;
      await runWorktreeCreate(wid);
      runWorkerReportTurn(
        wid,
        buildReportBlock({
          status: "做完了",
          summary: `${k} 完成`,
          handoff: "均".repeat(3_600),
        }),
      );
    }
    expect(HANDOFF_NOTE_MAX_CHARS).toBe(4_000);
    const mergeWid = ledger
      .hubCall(lin.sessionId, "graph.show", { graphId: g4.id })
      .data.graph.nodes.find((n) => n.key === "merge")!.activeWorkerId!;
    const mergeMsg = firstWorkerMessageOf(mergeWid).text;
    const junCount = [...mergeMsg.matchAll(/均/g)].length;
    expect(junCount).toBeLessThanOrEqual(HANDOFF_TOTAL_MAX_CHARS);
    expect(junCount).toBeGreaterThan(HANDOFF_TOTAL_MAX_CHARS - 20);
    for (const k of ["d1", "d2", "d3", "d4"]) {
      expect(existsSync(join(sessionLaunchDir(launchDir, workerSessionOf(mergeWid).id), "upstream", `${k}.md`))).toBe(true);
    }
  });

  it("偏离踩刹车与放行补充、做完了留问题抄送 PM、自动拉起厂商不可用回退 waiting:pm 与换人写回模型", async () => {
    availabilityByVendor.cursor = "signed_out";
    const graph = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "迁移与审查",
        goal: "平滑迁移配置表。",
        steps: [
          { key: "impl", title: "实现迁移", brief: "迁移旧表" },
          { key: "mid", title: "核对数据", brief: "校验行数" },
          { key: "rev", title: "异构审查", brief: "独立审查", vendor: "cursor", review: true },
        ],
      }),
    }).data.graph;

    const wImpl = graph.nodes[0]!.activeWorkerId!;
    await runWorktreeCreate(wImpl);
    enqueued.length = 0;

    // 1) 汇报“做完了”但填写了“偏离” -> 踩刹车停在 waiting:pm，Worker 不收工，按第 9.4 节格式叫醒 PM
    runWorkerReportTurn(
      wImpl,
      buildReportBlock({
        status: "做完了",
        summary: "改用新建映射表实现",
        pr: "https://github.com/org/repo/pull/401",
        deviation: "旧表被外键锁死无法原地删除，改为保留旧表视图兼容",
        handoff: "映射逻辑在 compat.ts",
      }),
      { keepProcessAlive: true },
    );

    let cur = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph;
    expect(stateOf(cur.nodes[0]!)).toBe("waiting:pm");
    expect(cur.nodes[0]!.activeWorkerId).toBe(wImpl);
    expect(cur.nodes[0]!.artifact?.prUrl).toBe("https://github.com/org/repo/pull/401");
    expect(db.get<{ status: string }>("SELECT status FROM workers WHERE id = ?", wImpl)?.status).toBe("open");
    expect(stateOf(cur.nodes[1]!)).toBe("pending");

    expect(pmSendActions()).toHaveLength(1);
    const brakeMsg = ledger.getMessage(pmSendActions()[0]!.params.messageId)!.text;
    expect(brakeMsg).toContain(`【任务图 #${graph.id}「迁移与审查」第 1/3 步「实现迁移」等你处理】Worker #${wImpl}：报告偏离`);
    expect(brakeMsg).toContain("旧表被外键锁死无法原地删除");
    expect(brakeMsg).toContain(`hub worker send ${wImpl} --stdin`);
    expect(brakeMsg).toContain("hub graph done impl");

    // PM 认可偏离，用 hub graph done impl --stdin 放行并附补充说明 -> mid 自动开工并收到放行补充！
    enqueued.length = 0;
    createSessionStore(db).update(workerSessionOf(wImpl).id, { status: "ended", pid: null });
    ledger.hubCall(lin.sessionId, "graph.done", {
      graphId: graph.id,
      nodeKey: "impl",
      note: "认可保留兼容视图，核对步骤请额外查一下视图查询计划。",
    });
    cur = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph;
    expect(stateOf(cur.nodes[0]!)).toBe("done");
    expect(stateOf(cur.nodes[1]!)).toBe("running");
    const wMid = cur.nodes[1]!.activeWorkerId!;
    ledger.onWorktreeSynced(wMid, null);
    expect(firstWorkerMessageOf(wMid).text).toContain("映射逻辑在 compat.ts");
    expect(firstWorkerMessageOf(wMid).text).toContain("认可保留兼容视图，核对步骤请额外查一下视图查询计划。");

    // 2) mid 汇报“做完了”、无偏离，但“问题”栏有话；且下游 rev 指定的 cursor 未登录不可用：
    //    - mid 照常标 done 并收工，且其汇报抄送唤醒 PM；
    //    - 下游 rev 自动拉起失败：要用户登录，置为 waiting:user、挂卡，并告诉 PM 已挂卡（docs/user-blockers-design.md）
    enqueued.length = 0;
    runWorkerReportTurn(
      wMid,
      buildReportBlock({
        status: "做完了",
        summary: "行数与视图查询计划核对无误",
        deviation: "无",
        handoff: "校验脚本在 verify.sql",
        questions: "建议在后续版本移除历史兼容视图，需用户拍板窗口期",
      }),
    );
    cur = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph;
    expect(stateOf(cur.nodes[1]!)).toBe("done");
    expect(stateOf(cur.nodes[2]!)).toBe("waiting:user");
    expect(cur.nodes[2]!.userBlocker).toMatchObject({ kind: "vendor_signed_out", vendor: "cursor" });
    // 两条唤醒 PM 的消息：1 条是 mid 留问题的汇报抄送，1 条是 rev 等用户登录的说明
    expect(pmSendActions()).toHaveLength(2);
    const pmTexts = pmSendActions().map((a) => ledger.getMessage(a.params.messageId)!.text);
    expect(pmTexts.some((t) => t.includes("建议在后续版本移除历史兼容视图"))).toBe(true);
    expect(pmTexts.some((t) => t.includes("第 3/3 步「异构审查」等用户动手】") && t.includes("已挂卡等用户"))).toBe(true);

    // 3) PM 用 hub worker start --node rev --vendor codex --model gpt-5 --effort medium 换一家：
    //    无需重传 title 和 task，自动继承职责、审查清单、上游交棒，新开 detached 在实现分支上的审查目录，且新的 vendor/model/effort 写回步骤！
    const replaced = ledger.hubCall(lin.sessionId, "worker.start", {
      node: "rev",
      graphId: graph.id,
      vendor: "codex",
      model: "gpt-5",
      effort: "medium",
    }).data.worker;
    cur = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph;
    expect(cur.nodes[2]).toMatchObject({
      status: "running",
      activeWorkerId: replaced.id,
      userBlocker: null,
      vendor: "codex",
      model: "gpt-5",
      effort: "medium",
    });
    const implRow = db.get<{ worktree_path: string; branch: string }>("SELECT worktree_path, branch FROM workers WHERE id = ?", wImpl)!;
    expect(replaced.worktreePath).not.toBe(implRow.worktree_path);
    expect(replaced.branch).toBeNull();
    expect(replaced.review).toEqual({ branch: implRow.branch, snapshot: null });
    expect(firstWorkerMessageOf(replaced.id).text).toContain(`Worker #${replaced.id}（异构审查）`);
    expect(firstWorkerMessageOf(replaced.id).text).toContain(REVIEW_CHECKLIST);
    expect(firstWorkerMessageOf(replaced.id).text).toContain("独立审查");
    expect(firstWorkerMessageOf(replaced.id).text).toContain("校验脚本在 verify.sql");
  });

  it("分叉指定 base 为上游分支、base: main 从主干新开、跳过中间步骤追溯上游交棒与目录、取消整张图自动停在跑 Worker、校验与 patch 守卫", async () => {
    // 1) 建图与改图参数立即校验：非法厂商 / 模型 / maxTime 当场报错
    expect(() =>
      ledger.hubCall(lin.sessionId, "graph.create", {
        specJson: JSON.stringify({ title: "坏厂商", steps: [{ key: "s1", title: "步", brief: "做", vendor: "bogus" }] }),
      }),
    ).toThrow();
    expect(() =>
      ledger.hubCall(lin.sessionId, "graph.create", {
        specJson: JSON.stringify({ title: "坏时长", steps: [{ key: "s1", title: "步", brief: "做", maxTime: "abc" }] }),
      }),
    ).toThrow(/maxTime/);

    // 2) 分叉与 base: "main"：root -> [fork1, fork2, fresh(base: "main")]
    const forkGraph = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "分叉实验",
        steps: [
          { key: "root", title: "公共底座", brief: "写 base.txt", deps: [] },
          { key: "fork1", title: "分支一", brief: "方案 1", deps: ["root"] },
          { key: "fork2", title: "分支二", brief: "方案 2", deps: ["root"] },
          { key: "fresh", title: "主干对照", brief: "从主干开", deps: ["root"], base: "main" },
        ],
      }),
    }).data.graph;

    const wRoot = forkGraph.nodes[0]!.activeWorkerId!;
    await runWorktreeCreate(wRoot);
    const rootWt = db.get<{ worktree_path: string; branch: string }>(
      "SELECT worktree_path, branch FROM workers WHERE id = ?",
      wRoot,
    )!;
    writeFileSync(join(rootWt.worktree_path, "from-root.txt"), "root base content\n");
    git(rootWt.worktree_path, "add", "from-root.txt");
    git(rootWt.worktree_path, "commit", "-m", "add from-root");
    runWorkerReportTurn(wRoot, buildReportBlock({ status: "做完了", summary: "底座就绪", handoff: "见 from-root.txt" }));

    const afterRoot = ledger.hubCall(lin.sessionId, "graph.show", { graphId: forkGraph.id }).data.graph;
    const wFork1 = afterRoot.nodes.find((n) => n.key === "fork1")!.activeWorkerId!;
    const wFork2 = afterRoot.nodes.find((n) => n.key === "fork2")!.activeWorkerId!;
    const wFresh = afterRoot.nodes.find((n) => n.key === "fresh")!.activeWorkerId!;
    expect(ledger.getWorktreeTask(wFork1)?.checkout).toMatchObject({ kind: "branch", base: rootWt.branch });
    expect(ledger.getWorktreeTask(wFork2)?.checkout).toMatchObject({ kind: "branch", base: rootWt.branch });
    expect(ledger.getWorktreeTask(wFresh)?.checkout).not.toHaveProperty("base");

    await runWorktreeCreate(wFork1);
    await runWorktreeCreate(wFork2);
    await runWorktreeCreate(wFresh);
    const fork1Path = db.get<{ worktree_path: string }>("SELECT worktree_path FROM workers WHERE id = ?", wFork1)!.worktree_path;
    const fork2Path = db.get<{ worktree_path: string }>("SELECT worktree_path FROM workers WHERE id = ?", wFork2)!.worktree_path;
    const freshPath = db.get<{ worktree_path: string }>("SELECT worktree_path FROM workers WHERE id = ?", wFresh)!.worktree_path;
    expect(fork1Path).not.toBe(rootWt.worktree_path);
    expect(fork1Path).not.toBe(fork2Path);
    // 分叉出来的两个 worktree 都继承了上游分支的提交，而 base: "main" 从主干开没有该文件
    expect(existsSync(join(fork1Path, "from-root.txt"))).toBe(true);
    expect(existsSync(join(fork2Path, "from-root.txt"))).toBe(true);
    expect(existsSync(join(freshPath, "from-root.txt"))).toBe(false);

    // updateSteps 禁止修改 running 或 done 的步骤
    expect(() =>
      ledger.hubCall(lin.sessionId, "graph.patch", {
        graphId: forkGraph.id,
        specJson: JSON.stringify({ updateSteps: [{ key: "root", title: "改已完成" }] }),
      }),
    ).toThrow(/不允许通过 patch 修改/);
    expect(() =>
      ledger.hubCall(lin.sessionId, "graph.patch", {
        graphId: forkGraph.id,
        specJson: JSON.stringify({ updateSteps: [{ key: "fork1", brief: "改正在跑的" }] }),
      }),
    ).toThrow(/不允许通过 patch 修改/);

    // 3) 网页取消整张图自动停掉所有在跑的 Worker（fork1, fork2, fresh）
    for (const wid of [wFork1, wFork2, wFresh]) {
      createSessionStore(db).update(workerSessionOf(wid).id, { status: "running", pid: 50_000 + wid });
    }
    ledger.cancelTaskGraph(forkGraph.id, { reason: "方向调整" });
    for (const wid of [wFork1, wFork2, wFresh]) {
      expect(db.get<{ status: string }>("SELECT status FROM workers WHERE id = ?", wid)?.status).toBe("ended");
      expect(
        enqueued.some((a) => a.type === "session.end" && a.params.sessionId === workerSessionOf(wid).id),
      ).toBe(true);
    }

    // 4) 跳过中间步骤追溯最近未跳过上游交棒并延续单线目录：s1 -> s2 (手动跳过) -> s3
    const skipChain = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "跳过穿透链",
        steps: [
          { key: "s1", title: "写实现", brief: "实现 s1" },
          { key: "s2", title: "可选人工卡点" },
          { key: "s3", title: "收尾验证", brief: "验证 s1 产物" },
        ],
      }),
    }).data.graph;
    const ws1 = skipChain.nodes[0]!.activeWorkerId!;
    await runWorktreeCreate(ws1);
    const ws1Path = db.get<{ worktree_path: string }>("SELECT worktree_path FROM workers WHERE id = ?", ws1)!.worktree_path;
    runWorkerReportTurn(ws1, buildReportBlock({ status: "做完了", summary: "s1 已就绪", handoff: "s1 关键交棒线索在 mod.ts" }));

    // s2 无 brief 停在 waiting:pm，PM 执行 hub graph skip s2 --reason "小改动免卡点" -> s3 自动开工并接手 ws1 目录和交棒！
    ledger.hubCall(lin.sessionId, "graph.skip", { graphId: skipChain.id, nodeKey: "s2", reason: "小改动免卡点" });
    const afterSkip = ledger.hubCall(lin.sessionId, "graph.show", { graphId: skipChain.id }).data.graph;
    expect(stateOf(afterSkip.nodes[2]!)).toBe("running");
    const ws3 = afterSkip.nodes[2]!.activeWorkerId!;
    expect(db.get<{ worktree_path: string }>("SELECT worktree_path FROM workers WHERE id = ?", ws3)!.worktree_path).toBe(ws1Path);
    const s3First = firstWorkerMessageOf(ws3).text;
    expect(s3First).toContain("小改动免卡点");
    expect(s3First).toContain("s1 关键交棒线索在 mod.ts");
  });

  it("下游已接手步骤禁止回退重开抢占同线 worktree、removeEdges 禁改在跑/已完节点，且 graph.done 收工停在确认中的 Worker", async () => {
    // 1) 单线 s1 -> s2：s1 完成后 s2 已自动开工并接手同一 worktree，此时禁止对 s1 调 worker.start --node 抢目录
    const g = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "防越权回退双写",
        goal: "确保同线 worktree 严格串行传递不双写。",
        steps: [
          { key: "s1", title: "第一步", brief: "写 s1" },
          { key: "s2", title: "第二步", brief: "接手 s1 目录继续写" },
        ],
      }),
    }).data.graph;
    const w1 = g.nodes[0]!.activeWorkerId!;
    await runWorktreeCreate(w1);
    runWorkerReportTurn(w1, buildReportBlock({ status: "做完了", summary: "s1 完成", handoff: "见 s1" }));

    const afterS1 = ledger.hubCall(lin.sessionId, "graph.show", { graphId: g.id }).data.graph;
    expect(stateOf(afterS1.nodes[1]!)).toBe("running");
    expect(() =>
      ledger.hubCall(lin.sessionId, "worker.start", { graphId: g.id, node: "s1", task: "试图强行重开 s1" }),
    ).toThrow(/下游步骤「s2」正在执行/);
    expect(() =>
      ledger.hubCall(lin.sessionId, "graph.patch", {
        graphId: g.id,
        specJson: JSON.stringify({ removeEdges: [{ from: "s1", to: "s2" }] }),
      }),
    ).toThrow(/不能移除其前置依赖/);

    const w2 = afterS1.nodes[1]!.activeWorkerId!;
    runWorkerReportTurn(
      w2,
      buildReportBlock({ status: "做完了", summary: "s2 改了方案", deviation: "微调了参数名", handoff: "s2 交棒" }),
    );
    enqueued.length = 0;
    ledger.hubCall(lin.sessionId, "graph.done", { graphId: g.id, nodeKey: "s2", note: "认可微调" });
    expect(db.get<{ status: string }>("SELECT status FROM workers WHERE id = ?", w2)?.status).toBe("ended");
    expect(
      enqueued.some((a) => a.type === "session.end" && a.params.sessionId === workerSessionOf(w2).id),
    ).toBe(true);
    createSessionStore(db).update(workerSessionOf(w2).id, { status: "ended", pid: null });
    ledger.hubCall(lin.sessionId, "graph.finish", { graphId: g.id, summary: "Delivered" });
    expect(ledger.isWorkerCleanable(w1)).toBe(true);

    const gFork = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "防 send 倒挂重开",
        steps: [
          { key: "p", title: "上游", brief: "做 p" },
          { key: "f1", title: "下游", brief: "做 f1", deps: ["p"], base: "main" },
        ],
      }),
    }).data.graph;
    const wp = gFork.nodes[0]!.activeWorkerId!;
    await runWorktreeCreate(wp);
    runWorkerReportTurn(wp, buildReportBlock({ status: "有问题", summary: "p 待确认", questions: "是否继续？" }));
    ledger.hubCall(lin.sessionId, "graph.done", { graphId: gFork.id, nodeKey: "p", note: "直接放行" });
    expect(() =>
      ledger.hubCall(lin.sessionId, "worker.send", { workerId: wp, text: "回退重做 p" }),
    ).toThrow(/已经收工/);
  });

  it("upstream/ 落盘防路径穿越与单文件/总体积上限保护", () => {
    for (const evilKey of ["../prompt", "..\\settings", "a/b", "a\\b", "..", ".hidden", ""]) {
      expect(() => upstreamReportFilePath(launchDir, 777, evilKey), evilKey).toThrow(/unsafe upstream step key/);
      expect(() =>
        buildStepFirstMessage({
          graph: { id: 1, title: "安全检查" },
          step: { key: "sum", title: "汇总", index: 2, total: 2, decision: null, gateQuestion: null },
          directUpstreams: [
            {
              kind: "active",
              source: {
                key: evilKey,
                title: "脏节点",
                workerId: 1,
                summary: "s",
                commit: null,
                pr: null,
                branch: null,
                body: "x".repeat(HANDOFF_NOTE_MAX_CHARS + 100),
                pmNote: null,
                fullReportMarkdown: "pwned",
                decision: null,
                gateQuestion: null,
              },
            },
          ],
          inheritedFromWorkerId: null,
          sessionId: 777,
          launchDir,
        }),
      ).toThrow(/unsafe upstream step key/);
    }
    expect(existsSync(join(sessionLaunchDir(launchDir, 777), "prompt.md"))).toBe(false);

    // 5 路超大汇报合流：每路落盘文件受 HANDOFF_REPORT_TOTAL_MAX_CHARS / 5 与 HANDOFF_REPORT_FILE_MAX_CHARS 封顶
    const upKeys = ["u1", "u2", "u3", "u4", "u5"];
    const hugeFull = `# 超大汇报\n\n${"数".repeat(HANDOFF_REPORT_FILE_MAX_CHARS + 20_000)}\n`;
    buildStepFirstMessage({
      graph: { id: 2, title: "落盘上限" },
      step: { key: "merge", title: "汇总", index: 6, total: 6, decision: null, gateQuestion: null },
      directUpstreams: upKeys.map((k, i) => ({
        kind: "active" as const,
        source: {
          key: k,
          title: `路 ${i + 1}`,
          workerId: i + 1,
          summary: "摘要",
          commit: null,
          pr: null,
          branch: null,
          body: "交".repeat(HANDOFF_NOTE_MAX_CHARS + 50),
          pmNote: null,
          fullReportMarkdown: hugeFull,
          decision: null,
          gateQuestion: null,
        },
      })),
      inheritedFromWorkerId: null,
      sessionId: 778,
      launchDir,
    });
    let totalWrittenChars = 0;
    const perFileCap = Math.floor(HANDOFF_REPORT_TOTAL_MAX_CHARS / upKeys.length);
    for (const k of upKeys) {
      const content = readFileSync(upstreamReportFilePath(launchDir, 778, k), "utf8");
      const len = [...content.trimEnd()].length;
      expect(len).toBeLessThanOrEqual(perFileCap);
      totalWrittenChars += len;
    }
    expect(totalWrittenChars).toBeLessThanOrEqual(HANDOFF_REPORT_TOTAL_MAX_CHARS);
  });

  it("preparing 阶段取消整张图绝不死灰复燃，且手动审查步骤换人接力完整保留 goal、审查清单与审查目录说明", async () => {
    ledger.hubCall(lin.sessionId, "project.setup", { command: "echo slow-setup" });
    // 1) 自动拉起的 Worker 正在跑 setup（preparing）时取消整张图：setup 随后回调 onWorktreeCreated 绝不补发首轮启动
    const gCancel = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "准备中取消",
        steps: [{ key: "s1", title: "建目录中", brief: "测试取消" }],
      }),
    }).data.graph;
    const wPrep = gCancel.nodes[0]!.activeWorkerId!;
    const wtTask = ledger.getWorktreeTask(wPrep)!;
    if (wtTask.checkout.kind !== "branch") throw new Error("expected a branch checkout");
    const added = await addWorktree({ repoFolder: wtTask.repo, worktreePath: wtTask.worktreePath, branch: wtTask.checkout.branch });
    expect(ledger.onSetupStarted(wPrep)).toBe(true);

    ledger.hubCall(lin.sessionId, "graph.cancel", { graphId: gCancel.id, reason: "不再需要" });
    enqueued.length = 0;
    ledger.onWorktreeCreated(wPrep, added.baseCommit, {
      kind: "stopped",
      command: "echo slow-setup",
      exitCode: null,
      signal: "SIGTERM",
      durationMs: 50,
      timeoutMs: 60_000,
      tail: "",
      logPath: workerSetupLogPath(join(dataHome, "state", "logs", "setup"), wPrep),
      error: null,
      logError: null,
    });
    expect(enqueued.filter((a) => a.type === "session.start" || a.type === "session.send")).toEqual([]);
    expect(ledger.getMessage(firstWorkerMessageOf(wPrep).id)?.status).toBe("stopped");

    // 2) 图含 goal + 手动步骤（无预设 brief）标 review: true：
    //    s1 建成 worktree 完成后，s2 手动派 --no-worktree 直接拒绝；派出的第一个审查 Worker 没做完，再换人接力时：
    //    接手的新 Worker 新开 detached 在实现分支上的审查目录，首条接手消息完整包含 goal、第 2/2 步、REVIEW_CHECKLIST、上游交棒与审查目录说明，无重复拼接！
    const gManual = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "手动审查换人",
        goal: "整张图共享目标：零回归合并。",
        steps: [
          { key: "impl", title: "实现", brief: "实现逻辑" },
          { key: "rev", title: "手动独立审查", review: true },
        ],
      }),
    }).data.graph;
    const wImpl = gManual.nodes[0]!.activeWorkerId!;
    await runWorktreeCreate(wImpl);
    const implRow = db.get<{ worktree_path: string; branch: string }>("SELECT worktree_path, branch FROM workers WHERE id = ?", wImpl)!;
    runWorkerReportTurn(wImpl, buildReportBlock({ status: "做完了", summary: "实现完毕", handoff: "重点看 auth.ts" }));

    expect(() =>
      ledger.hubCall(lin.sessionId, "worker.start", { graphId: gManual.id, node: "rev", noWorktree: true, task: "核查鉴权绕过边界" }),
    ).toThrow(/不能用 --no-worktree/);
    const wRev1 = ledger.hubCall(lin.sessionId, "worker.start", {
      graphId: gManual.id,
      node: "rev",
      task: "核查鉴权绕过边界",
    }).data.worker;
    runWorkerReportTurn(wRev1.id, buildReportBlock({ status: "有问题", summary: "网络中断", questions: "需重试" }));

    const wRev2 = ledger.hubCall(lin.sessionId, "worker.start", {
      graphId: gManual.id,
      node: "rev",
      task: "补跑边界用例",
    }).data.worker;
    expect(wRev2.worktreePath).not.toBe(implRow.worktree_path);
    expect(wRev2.review).toEqual({ branch: implRow.branch, snapshot: null });
    const takeoverMsg = firstWorkerMessageOf(wRev2.id).text;
    expect(takeoverMsg).toContain("整张图共享目标：零回归合并。");
    expect(takeoverMsg).toContain("## 你这一步：手动独立审查（第 2/2 步）");
    expect(takeoverMsg).toContain(REVIEW_CHECKLIST);
    expect(takeoverMsg).toContain("核查鉴权绕过边界");
    expect(takeoverMsg).toContain("重点看 auth.ts");
    expect(takeoverMsg).toContain(`你在新开的审查目录 ${wRev2.worktreePath} 里，detached 在被审分支 ${implRow.branch} 上`);
    expect(takeoverMsg.split("整张图共享目标：零回归合并。")).toHaveLength(2);
    expect(takeoverMsg.split("补跑边界用例")).toHaveLength(2);
  });

  it("同图相邻步骤 User Msg 1 的 L2 共享前缀字节一致（审查步共享 Goal + REVIEW_CHECKLIST），动态尾区（setupNote / workspaceCheckoutNote / snapshotDir）落末尾", async () => {
    const sharedGoal = "整张图统一目标：保留共享前缀以最大化跨步缓存命中。";
    const graph = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "前缀重排验证",
        goal: sharedGoal,
        steps: [
          { key: "impl", title: "实现", brief: "完成第一步改动" },
          { key: "verify", title: "验证", brief: "跑第二步验证" },
          { key: "rev1", title: "初审", review: true, brief: "核查首轮改动" },
          { key: "rev2", title: "复审", review: true, deps: ["impl"], brief: "核查复审增量" },
        ],
      }),
    }).data.graph;

    const w1Id = graph.nodes[0]!.activeWorkerId!;
    ledger.noteWorkspaceCheckout(w1Id, { branch: "main", commit: "1111222233334444", findings: [{ kind: "no_remote" }] });
    ledger.onWorktreeCreated(w1Id, "1111222233334444", {
      kind: "ok",
      command: "echo ok",
      exitCode: 0,
      signal: null,
      durationMs: 4_000,
      timeoutMs: 60_000,
      tail: "",
      logPath: workerSetupLogPath(join(dataHome, "state", "logs", "setup"), w1Id),
      error: null,
      logError: null,
    });
    const w1Msg = firstWorkerMessageOf(w1Id).text;
    const expectedL2Normal = `## 目标（整张图共用，每一步看到的都一样）\n\n${sharedGoal}\n\n`;
    expect(w1Msg.startsWith(expectedL2Normal)).toBe(true);
    expect(w1Msg.indexOf("【系统：开工】")).toBeGreaterThanOrEqual(expectedL2Normal.length);
    expect(w1Msg.indexOf("# 在哪干活")).toBeGreaterThan(w1Msg.indexOf("【系统：开工】"));
    expect(w1Msg.indexOf("## 你这一步：实现")).toBeGreaterThan(w1Msg.indexOf("# 在哪干活"));
    expect(w1Msg.indexOf("【系统】开工前核对了分支")).toBeGreaterThan(w1Msg.indexOf("## 你这一步：实现"));
    expect(w1Msg.indexOf("【系统】已经在这个 worktree 里跑过项目的准备命令")).toBeGreaterThan(w1Msg.indexOf("【系统】开工前核对了分支"));

    runWorkerReportTurn(w1Id, buildReportBlock({ status: "做完了", summary: "实现完成", handoff: "已提交实现" }));
    const gAfterW1 = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph;
    const w2Id = gAfterW1.nodes.find((n) => n.key === "verify")!.activeWorkerId!;
    const wRev2Id = gAfterW1.nodes.find((n) => n.key === "rev2")!.activeWorkerId!;
    ledger.onWorktreeSynced(w2Id, { branch: "hub/1-实现", commit: "1111222233334444", findings: [{ kind: "no_remote" }] });
    const w2Msg = firstWorkerMessageOf(w2Id).text;
    expect(w2Msg.startsWith(expectedL2Normal)).toBe(true);
    expect(w1Msg.slice(0, expectedL2Normal.length)).toBe(w2Msg.slice(0, expectedL2Normal.length));
    expect(w2Msg.indexOf("## 上一步交给你的话")).toBeGreaterThan(w2Msg.indexOf("## 你这一步：验证"));
    expect(w2Msg.indexOf("【系统】开工前核对了分支")).toBeGreaterThan(w2Msg.indexOf("## 上一步交给你的话"));

    runWorkerReportTurn(w2Id, buildReportBlock({ status: "做完了", summary: "验证完成", handoff: "全部通过" }));
    const gAfterW2 = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph;
    const wRev1Id = gAfterW2.nodes.find((n) => n.key === "rev1")!.activeWorkerId!;
    const rev1Msg = firstWorkerMessageOf(wRev1Id).text;
    const rev2Msg = firstWorkerMessageOf(wRev2Id).text;
    const expectedL2Review = `${expectedL2Normal}${REVIEW_CHECKLIST}\n\n`;
    expect(rev1Msg.startsWith(expectedL2Review)).toBe(true);
    expect(rev2Msg.startsWith(expectedL2Review)).toBe(true);
    expect(rev1Msg.slice(0, expectedL2Review.length)).toBe(rev2Msg.slice(0, expectedL2Review.length));
    expect(rev1Msg.indexOf("【系统：交棒】")).toBeGreaterThanOrEqual(expectedL2Review.length);
    expect(rev1Msg.indexOf("项目经理点名要看的：\n核查首轮改动")).toBeGreaterThan(rev1Msg.indexOf("# 在哪干活"));

    // refreshHandoffBranch remains intact even when a trailing 【系统】 note is appended.
    const withTrailingSystemNote = `${rev1Msg}\n\n【系统】开工前核对了分支 feat/a，现在在提交 abcdef123456：\n- 仓库没有配远端，用的是本地分支。`;
    const verifyBranch = db.get<{ branch: string }>("SELECT branch FROM workers WHERE id = ?", w2Id)!.branch;
    const refreshed = refreshHandoffBranch(withTrailingSystemNote, verifyBranch, "hub/renamed-branch");
    expect(refreshed).toContain("- 分支：hub/renamed-branch");
  });

  it("自动派单命中 limited 或桶级 auth_failed 时 SAVEPOINT 无痕回滚、置 waiting:pm(failed) 并唤醒 PM（带恢复时间与健康厂商），手动 worker start 不被 15m TTL 锁死", async () => {
    availabilityByVendor = {
      claude: "available",
      codex: "available",
      cursor: "available",
      pi: "available",
      agy: "signed_out",
      kimi: "not_installed",
      deepseek: "not_installed",
      opencode: "not_installed",
    };
    const cursorResetSec = Math.floor(now / 1000) + 1800;
    const cursorResetIso = new Date(cursorResetSec * 1000).toISOString();
    observedQuota.observeTurnError("cursor", `429 usage limit reached, reset_at: ${cursorResetSec}`, {
      model: "gpt-5",
      at: now,
    });

    const created = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "限额容灾自动交棒",
        steps: [
          { key: "impl", title: "主线实现", brief: "完成主线实现" },
          { key: "rev", title: "Cursor 审查", vendor: "cursor", model: "gpt-5", review: true, brief: "做独立审查" },
        ],
      }),
    });
    const graphId = created.data.graph.id;
    const wImpl = created.data.graph.nodes[0]!.activeWorkerId!;
    await runWorktreeCreate(wImpl);

    const workersBeforeHandoff = db.get<{ n: number }>("SELECT count(*) AS n FROM workers")!.n;
    enqueued.length = 0;

    // Upstream finishes -> downstream cursor/gpt-5 is limited -> SAVEPOINT rolls back (0 new workers, 0 worktree.create), step waiting:pm(failed), PM woken with reset time & healthy vendors.
    runWorkerReportTurn(wImpl, buildReportBlock({ status: "做完了", summary: "实现完毕", handoff: "看 src/a.ts" }));

    const workersAfterHandoff = db.get<{ n: number }>("SELECT count(*) AS n FROM workers")!.n;
    expect(workersAfterHandoff).toBe(workersBeforeHandoff);
    expect(enqueued.filter((a) => a.type === "worktree.create")).toHaveLength(0);

    const afterHandoff = ledger.hubCall(lin.sessionId, "graph.show", { graphId }).data.graph;
    const revNode = afterHandoff.nodes[1]!;
    expect(revNode).toMatchObject({
      key: "rev",
      status: "waiting",
      waitingFor: "pm",
      waitReason: "failed",
      activeWorkerId: null,
      workerIds: [],
      userBlocker: null,
    });

    const pmWakeTexts = enqueued
      .filter((a): a is Extract<AnyActionRow, { type: "session.send" }> => a.type === "session.send" && a.params.sessionId === lin.sessionId)
      .map((a) => ledger.getMessage(a.params.messageId)!.text);
    expect(pmWakeTexts).toHaveLength(1);
    expect(pmWakeTexts[0]).toContain("自动开工未成功");
    expect(pmWakeTexts[0]).toContain(cursorResetIso);
    expect(pmWakeTexts[0]).toContain("codex");
    expect(pmWakeTexts[0]).not.toContain("agy（Antigravity）");

    // Manual hub worker start on a vendor with an active 15m fallback TTL is NOT hard-locked.
    observedQuota.observeTurnError("cursor", "429 usage limit without reset timestamp", {
      model: "auto",
      at: now + 1_000,
    });
    const manual = ledger.hubCall(lin.sessionId, "worker.start", {
      node: "rev",
      graphId,
      vendor: "cursor",
      model: "auto",
    });
    expect(manual.data.worker.id).toBeGreaterThan(wImpl);

    // Bucket-scoped auth_failed on pi blocks only the failing provider bucket while sibling provider bucket auto-dispatches cleanly.
    observedQuota.observeTurnError("pi", "401 invalid_api_key", {
      subtype: "auth_required",
      model: "anthropic/claude-sonnet-5-5",
      at: now + 2_000,
    });
    ledger.hubCall(lin.sessionId, "graph.cancel", { graphId });
    enqueued.length = 0;
    const workersBeforePi = db.get<{ n: number }>("SELECT count(*) AS n FROM workers")!.n;
    const piGraphRes = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "分桶鉴权隔离",
        nodes: [
          { key: "bad", title: "坏桶", vendor: "pi", model: "anthropic/claude-sonnet-5-5", brief: "会拦下" },
          { key: "good", title: "好桶", vendor: "pi", model: "openai/gpt-5", readonly: true, brief: "照常派" },
        ],
      }),
    });
    expect(piGraphRes.text).toContain("自动开工未成功");
    expect(piGraphRes.text).toContain("鉴权失败");
    const piNodes = piGraphRes.data.graph.nodes;
    expect(piNodes.find((n) => n.key === "bad")).toMatchObject({
      status: "waiting",
      waitingFor: "pm",
      waitReason: "failed",
      activeWorkerId: null,
    });
    expect(piNodes.find((n) => n.key === "good")?.status).toBe("running");
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM workers")!.n).toBe(workersBeforePi + 1);
  });
});
