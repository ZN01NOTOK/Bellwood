import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COMPUTER_USE, COMPUTER_USE_INVENTORY } from "../../../../test/sandbox-approval-fixture.ts";
import type { ConversationId, Message, PmId, SessionId, WorkerId, WorkerRecord } from "../../../shared/domain.ts";
import type { HubArgs, HubCommand } from "../../../shared/hub.ts";
import type { HubCallContext, WorkspaceProbe } from "../../../shared/ledger.ts";
import { REVIEW_CHECKLIST } from "../../../shared/review.ts";
import { bundledModelCatalog } from "../../../shared/vendors.ts";
import type { Db } from "../../store/index.ts";
import { openTestDb } from "../../store/test-helpers.ts";
import { createResolveFolder } from "../files.ts";
import { createLedger, type LedgerOptions, type SqliteLedger } from "../index.ts";

let db: Db;
let root: string;
let dataHome: string;
let worktreesDir: string;
let mainFolder: string;
let now: number;
let ledger: SqliteLedger;
let lin: { pmId: PmId; conversationId: ConversationId; sessionId: SessionId };

const repoProbe: WorkspaceProbe = { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false };

const claudeCatalog = {
  ...bundledModelCatalog("claude"),
  source: "vendor" as const,
  models: [
    { id: "claude-sonnet-5-5", label: "Sonnet", description: null, efforts: ["low", "medium", "high"] },
    { id: "claude-opus-5-5", label: "Opus", description: null, efforts: ["low", "medium", "high"] },
  ],
};

const codexCatalog = {
  ...bundledModelCatalog("codex"),
  source: "vendor" as const,
  models: [
    { id: "gpt-5.3-codex", label: "Codex", description: null, efforts: ["low", "medium", "high"] },
  ],
};

function makeOptions(extra: Partial<LedgerOptions> = {}): LedgerOptions {
  return {
    now: () => now,
    initialSeq: 1_000,
    pmHomeRoot: join(dataHome, "pm-home"),
    dataHome,
    worktreesDir,
    resolveFolder: createResolveFolder({ dataHome, userHome: root }),
    osSandboxed: () => true,
    readonlyKernelSandboxed: () => true,
    workerPlatform: "darwin",
    models: {
      current: (vendor) => (vendor === "claude" ? claudeCatalog : vendor === "codex" ? codexCatalog : null),
      availability: () => "available",
    },
    ...extra,
  };
}

beforeEach(() => {
  db = openTestDb();
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-hub-worker-start-")));
  dataHome = join(root, ".agent-hub");
  worktreesDir = join(dataHome, "worktrees");
  mkdirSync(join(root, "work", "repo"), { recursive: true });
  mainFolder = realpathSync.native(join(root, "work", "repo"));
  now = 10_000;
  ledger = createLedger(db, makeOptions());
  const pm = ledger.createPm({
    name: "小林",
    mode: "manage_only",
    vendor: "claude",
    persona: "",
    defaultModel: "claude-sonnet-5-5",
    effort: "low",
  });
  lin = { pmId: pm.pm.id, conversationId: pm.conversation.id, sessionId: pm.sessionId };
  ledger.hubCall(lin.sessionId, "project.create", { folder: mainFolder });
});

afterEach(() => {
  ledger.close();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

function hub<C extends HubCommand>(command: C, args: HubArgs<C>, context: HubCallContext = {}) {
  return ledger.hubCall(lin.sessionId, command, args, context);
}

function messagesIn(conversationId: ConversationId): Message[] {
  return db
    .all<{ id: number }>("SELECT id FROM messages WHERE conversation_id = ? ORDER BY id", conversationId)
    .map((r) => ledger.getMessage(r.id)!);
}

const firstMessageText = (w: WorkerRecord): string => messagesIn(w.workerConversationId)[0]!.text;
const sessionOf = (workerId: WorkerId) =>
  db.get<{ id: number; vendor: string; model: string | null; effort: string | null }>(
    "SELECT id, vendor, model, effort FROM agent_sessions WHERE worker_id = ? ORDER BY generation DESC LIMIT 1",
    workerId,
  )!;

function markWorktreeReady(w: WorkerRecord, baseCommit = "base-commit-1"): string {
  ledger.onWorktreeCreated(w.id, baseCommit);
  mkdirSync(w.worktreePath!, { recursive: true });
  return w.worktreePath!;
}

describe("worker start --node takeover after graph.patch", () => {
  it("uses patched step title, brief, goal, review flag, and step count for a step with a brief", () => {
    const graph = hub("graph.create", {
      specJson: JSON.stringify({
        title: "旧图标题",
        goal: "旧图目标",
        steps: [{ key: "design", title: "旧设计标题", brief: "旧设计说明" }],
      }),
    }, { workspace: repoProbe }).data.graph;

    const w1Id = graph.nodes[0]!.activeWorkerId!;
    hub("worker.end", { workerId: w1Id });

    hub("graph.patch", {
      graphId: graph.id,
      specJson: JSON.stringify({
        title: "新图标题",
        goal: "新图目标",
        updateSteps: [{ key: "design", title: "新设计标题", brief: "新设计说明", review: true, base: "feat/target" }],
        addSteps: [{ key: "followup", title: "后续步骤", deps: ["design"] }],
      }),
    });

    const res = hub("worker.start", { node: "design", graphId: graph.id }, { workspace: repoProbe });
    const w2 = res.data.worker;
    expect(w2.title).toBe("新设计标题");
    expect(res.text).toContain("新设计标题");
    expect(w2.task).toContain("新图目标");
    expect(w2.task).toContain("## 你这一步：新设计标题（第 1/2 步）");
    expect(w2.task).toContain("新设计说明");
    expect(w2.task).toContain(REVIEW_CHECKLIST);
    expect(w2.task).not.toContain("旧图目标");
    expect(w2.task).not.toContain("旧设计标题");
    expect(w2.task).not.toContain("旧设计说明");

    const shownTask = hub("worker.show", { workerId: w2.id, task: true }).text;
    expect(shownTask).toBe(w2.task);

    const first = firstMessageText(w2);
    expect(first).toContain(`任务图 #${graph.id}「新图标题」第 1/2 步「新设计标题」。你是 Worker #${w2.id}（新设计标题）`);
    expect(first).toContain(`## 前任 Worker #${w1Id}`);
    expect(first).toContain("新图目标");
    expect(first).toContain("新设计说明");
    expect(first).toContain("feat/target");
  });

  it("preserves explicit --title and --stdin overrides on brief-step takeover and resets to step title on subsequent takeover", () => {
    const graph = hub("graph.create", {
      specJson: JSON.stringify({
        title: "覆盖语义",
        steps: [{ key: "impl", title: "旧实现标题", brief: "旧实现说明" }],
      }),
    }).data.graph;

    const w1Id = graph.nodes[0]!.activeWorkerId!;
    hub("worker.end", { workerId: w1Id });

    hub("graph.patch", {
      graphId: graph.id,
      specJson: JSON.stringify({
        updateSteps: [{ key: "impl", title: "新实现标题", brief: "新实现说明" }],
      }),
    });

    const w2 = hub("worker.start", {
      node: "impl",
      graphId: graph.id,
      title: "显式临时标题",
      task: "额外补充：先看边界",
      noWorktree: true,
    }).data.worker;

    expect(w2.title).toBe("显式临时标题");
    expect(w2.task).toContain("## 你这一步：新实现标题（第 1/1 步）");
    expect(w2.task).toContain("新实现说明");
    expect(w2.task).toContain("额外补充：先看边界");
    expect(w2.task).not.toContain("旧实现说明");

    const first2 = firstMessageText(w2);
    expect(first2).toContain("新实现说明");
    expect(first2.endsWith("## 项目经理的补充\n\n额外补充：先看边界")).toBe(true);
    expect(first2.match(/额外补充：先看边界/g)).toHaveLength(1);

    hub("worker.end", { workerId: w2.id });
    hub("graph.patch", {
      graphId: graph.id,
      specJson: JSON.stringify({
        updateSteps: [{ key: "impl", brief: "第三版实现说明" }],
      }),
    });

    const w3 = hub("worker.start", { node: "impl", graphId: graph.id, noWorktree: true }).data.worker;
    expect(w3.title).toBe("新实现标题");
    expect(w3.task).toContain("第三版实现说明");
    expect(w3.task).not.toContain("额外补充：先看边界");
    expect(w3.task).not.toContain("旧实现说明");
  });

  it("keeps predecessor title and task on a no-brief manual step, then switches once graph.patch adds a brief", () => {
    const graph = hub("graph.create", {
      specJson: JSON.stringify({
        title: "手动步骤演进",
        steps: [{ key: "manual", title: "手动节点" }],
      }),
    }).data.graph;

    const w1 = hub("worker.start", {
      node: "manual",
      graphId: graph.id,
      title: "自定义手动标题",
      task: "手动任务正文",
      noWorktree: true,
    }).data.worker;
    hub("worker.end", { workerId: w1.id });

    const w2 = hub("worker.start", { node: "manual", graphId: graph.id, noWorktree: true }).data.worker;
    expect(w2.title).toBe("自定义手动标题");
    expect(w2.task).toBe("手动任务正文");

    hub("worker.end", { workerId: w2.id });
    hub("graph.patch", {
      graphId: graph.id,
      specJson: JSON.stringify({
        updateSteps: [{ key: "manual", title: "补全说明后的标题", brief: "补全后的步骤说明" }],
      }),
    });

    const w3 = hub("worker.start", { node: "manual", graphId: graph.id, noWorktree: true }).data.worker;
    expect(w3.title).toBe("补全说明后的标题");
    expect(w3.task).toContain("## 你这一步：补全说明后的标题（第 1/1 步）");
    expect(w3.task).toContain("补全后的步骤说明");
    expect(w3.task).not.toContain("手动任务正文");
  });

  it("applies patched model and effort even when step.vendor is null, and respects explicit vendor switch", () => {
    const graph = hub("graph.create", {
      specJson: JSON.stringify({
        title: "模型配置接手",
        steps: [
          { key: "s1", title: "第一步", brief: "初版说明" },
          { key: "s2", title: "第二步", deps: ["s1"], model: "claude-opus-5-5", effort: "high" },
        ],
      }),
    }).data.graph;

    const w1Id = graph.nodes[0]!.activeWorkerId!;
    hub("worker.end", { workerId: w1Id });

    hub("graph.patch", {
      graphId: graph.id,
      specJson: JSON.stringify({
        updateSteps: [{ key: "s1", model: "claude-opus-5-5", effort: "high" }],
      }),
    });

    const w2 = hub("worker.start", { node: "s1", graphId: graph.id, noWorktree: true }).data.worker;
    expect(sessionOf(w2.id)).toMatchObject({ vendor: "claude", model: "claude-opus-5-5", effort: "high" });

    hub("worker.end", { workerId: w2.id });
    hub("graph.patch", {
      graphId: graph.id,
      specJson: JSON.stringify({
        updateSteps: [{ key: "s1", vendor: "codex", model: "gpt-5.3-codex", effort: "medium" }],
      }),
    });

    const w3 = hub("worker.start", { node: "s1", graphId: graph.id, noWorktree: true }).data.worker;
    expect(sessionOf(w3.id)).toMatchObject({ vendor: "codex", model: "gpt-5.3-codex", effort: "medium" });

    hub("worker.end", { workerId: w3.id });
    const w4 = hub("worker.start", { node: "s1", graphId: graph.id, vendor: "claude", noWorktree: true }).data.worker;
    expect(sessionOf(w4.id)).toMatchObject({ vendor: "claude", model: "claude-sonnet-5-5", effort: "low" });

    hub("worker.end", { workerId: w4.id });
    hub("graph.done", { graphId: graph.id, nodeKey: "s1" });
    const w5 = hub("worker.start", {
      node: "s2",
      graphId: graph.id,
      task: "手动启动第二步",
      noWorktree: true,
    }).data.worker;
    expect(sessionOf(w5.id)).toMatchObject({ vendor: "claude", model: "claude-opus-5-5", effort: "high" });
  });

  it("applies patched readonly, caps, maxTime, slot, and noOuterSandbox approval card title/task on takeover", () => {
    const holderGraph = hub("graph.create", {
      specJson: JSON.stringify({
        title: "占名额图",
        steps: [{ key: "hold", title: "占位", brief: "占位", slot: "gpu" }],
      }),
    }).data.graph;

    const graph = hub("graph.create", {
      specJson: JSON.stringify({
        title: "全字段接手",
        steps: [{ key: "work", title: "旧标题", brief: "旧说明" }],
      }),
    }).data.graph;

    const w1Id = graph.nodes[0]!.activeWorkerId!;
    hub("worker.end", { workerId: w1Id });

    hub("graph.patch", {
      graphId: graph.id,
      specJson: JSON.stringify({
        updateSteps: [{
          key: "work",
          title: "只读接手标题",
          brief: "只读接手说明",
          readonly: true,
          caps: "none",
          maxTime: "20m",
          slot: "gpu",
        }],
      }),
    });

    expect(() => hub("worker.start", { node: "work", graphId: graph.id, noWorktree: true })).toThrow(/gpu/);

    hub("worker.end", { workerId: holderGraph.nodes[0]!.activeWorkerId! });
    const w2 = hub("worker.start", { node: "work", graphId: graph.id, noWorktree: true }).data.worker;
    expect(w2.title).toBe("只读接手标题");
    expect(w2.readonly).toBe(true);
    expect(firstMessageText(w2)).toContain("只读");
    expect(ledger.getLaunchContext(sessionOf(w2.id).id)?.workerCapabilities).toEqual({ mode: "none" });
    const timeoutRow = db.get<{ max_time_ms: number }>("SELECT max_time_ms FROM worker_turn_timeouts WHERE worker_id = ?", w2.id);
    expect(timeoutRow?.max_time_ms).toBe(20 * 60_000);

    hub("worker.end", { workerId: w2.id });
    hub("graph.patch", {
      graphId: graph.id,
      specJson: JSON.stringify({
        updateSteps: [{
          key: "work",
          title: "沙箱审批新标题",
          brief: "沙箱审批新说明",
          vendor: "codex",
          readonly: false,
          caps: "custom",
          allow: [COMPUTER_USE],
          noOuterSandbox: true,
        }],
      }),
    }, { capabilityInventory: COMPUTER_USE_INVENTORY });

    const w3 = hub("worker.start", { node: "work", graphId: graph.id, noWorktree: true }, { capabilityInventory: COMPUTER_USE_INVENTORY }).data.worker;
    expect(w3.title).toBe("沙箱审批新标题");
    const approval = ledger.getLaunchContext(sessionOf(w3.id).id)?.outerSandboxApproval;
    expect(approval?.workerTitle).toBe("沙箱审批新标题");
    expect(approval?.taskSummary).toContain("沙箱审批新说明");
    expect(approval?.taskSummary).not.toContain("旧说明");
  });

  it("stops inheriting an upstream worktree when graph.patch switches the step to base: main, while still reusing the step's own worktree", () => {
    const graph = hub("graph.create", {
      specJson: JSON.stringify({
        title: "切换 base main",
        steps: [
          { key: "s1", title: "上游实现", brief: "上游" },
          { key: "s2", title: "下游实现", brief: "下游", deps: ["s1"] },
        ],
      }),
    }, { workspace: repoProbe }).data.graph;

    const s1Worker = hub("worker.show", { workerId: graph.nodes[0]!.activeWorkerId! }).data.worker;
    const s1Dir = markWorktreeReady(s1Worker, "base-s1");
    hub("worker.end", { workerId: s1Worker.id });
    db.run("UPDATE agent_sessions SET status = 'ended', pid = NULL WHERE worker_id = ?", s1Worker.id);
    hub("graph.done", { graphId: graph.id, nodeKey: "s1" });

    const s2Node = hub("graph.show", { graphId: graph.id }).data.graph.nodes.find((n) => n.key === "s2")!;
    const s2w1 = hub("worker.show", { workerId: s2Node.activeWorkerId! }).data.worker;
    expect(s2w1.worktreePath).toBe(s1Dir);
    ledger.onWorktreeSynced(s2w1.id, null);
    hub("worker.end", { workerId: s2w1.id });
    db.run("UPDATE agent_sessions SET status = 'ended', pid = NULL WHERE worker_id = ?", s2w1.id);

    hub("graph.patch", {
      graphId: graph.id,
      specJson: JSON.stringify({
        updateSteps: [{ key: "s2", base: "main" }],
      }),
    });

    const s2w2 = hub("worker.start", { node: "s2", graphId: graph.id }, { workspace: repoProbe }).data.worker;
    expect(s2w2.worktreePath).not.toBe(s1Dir);
    expect(firstMessageText(s2w2)).toContain("base: main");

    const s2OwnDir = markWorktreeReady(s2w2, "base-s2-main");
    hub("worker.end", { workerId: s2w2.id });
    db.run("UPDATE agent_sessions SET status = 'ended', pid = NULL WHERE worker_id = ?", s2w2.id);

    const s2w3 = hub("worker.start", { node: "s2", graphId: graph.id }, { workspace: repoProbe }).data.worker;
    expect(s2w3.worktreePath).toBe(s2OwnDir);
  });

  it("handles review-to-normal conversion, goal patch with attached predecessor, and clearing brief to null", () => {
    const graph = hub("graph.create", {
      specJson: JSON.stringify({
        title: "状态切换",
        goal: "初版目标",
        steps: [{ key: "rev", title: "初版审查", brief: "审查说明", review: true, base: "feat/old" }],
      }),
    }, { workspace: repoProbe }).data.graph;

    const w1Id = graph.nodes[0]!.activeWorkerId!;
    hub("worker.end", { workerId: w1Id });

    hub("graph.patch", {
      graphId: graph.id,
      specJson: JSON.stringify({
        updateSteps: [{ key: "rev", title: "改为实现", brief: "实现说明", review: false, base: null }],
      }),
    });

    const w2 = hub("worker.start", { node: "rev", graphId: graph.id }, { workspace: repoProbe }).data.worker;
    expect(w2.title).toBe("改为实现");
    expect(w2.review).toBeUndefined();
    expect(w2.branch).toContain("改为实现");
    expect(w2.task).toContain("实现说明");
    expect(w2.task).not.toContain(REVIEW_CHECKLIST);

    hub("graph.patch", {
      graphId: graph.id,
      specJson: JSON.stringify({ goal: "挂着前任时更新的目标" }),
    });
    const w3 = hub("worker.start", { node: "rev", graphId: graph.id, noWorktree: true }).data.worker;
    expect(w3.task).toContain("挂着前任时更新的目标");
    expect(w3.task).not.toContain("初版目标");

    hub("worker.end", { workerId: w3.id });
    hub("graph.patch", {
      graphId: graph.id,
      specJson: JSON.stringify({ updateSteps: [{ key: "rev", brief: null }] }),
    });
    const w4 = hub("worker.start", { node: "rev", graphId: graph.id, noWorktree: true }).data.worker;
    expect(w4.task).toContain("审查说明");
    expect(firstMessageText(w4).match(/## 你这一步：/g)).toHaveLength(1);
  });
});
