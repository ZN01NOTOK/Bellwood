import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMPUTER_USE, COMPUTER_USE_INVENTORY, COMPUTER_USE_PLUGIN_KEY } from "../../../../test/sandbox-approval-fixture.ts";
import type { ConversationId, Message, PmId, SessionId, WorkerId, WorkerRecord } from "../../../shared/domain.ts";
import type { HubArgs, HubCommand } from "../../../shared/hub.ts";
import type { HubCallContext, WorkspaceProbe } from "../../../shared/ledger.ts";
import { REVIEW_CHECKLIST } from "../../../shared/review.ts";
import { bundledModelCatalog } from "../../../shared/vendors.ts";
import { listActions } from "../../actions/index.ts";
import { registerWin32MxcReadonlyProvider } from "../../driver/write-scope.ts";
import { createSessionSendHandler } from "../../handlers.ts";
import { createLaunchPreparer } from "../../launch.ts";
import { createSessionStore, getAgentSession, type Db } from "../../store/index.ts";
import { openTestDb } from "../../store/test-helpers.ts";
import { createResolveFolder } from "../files.ts";
import { createLedger, type LedgerOptions, type SqliteLedger } from "../index.ts";
import { editSeedGraph, seedGraph } from "../task-graph-fixture.ts";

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
    vendor: "claude",
    persona: "",
    defaultModel: "claude-sonnet-5-5",
    effort: "low",
  });
  lin = { pmId: pm.pm.id, conversationId: pm.conversation.id, sessionId: pm.sessionId };
  ledger.patchCapabilities({ kind: "pm", pmId: lin.pmId }, { set: { [COMPUTER_USE_PLUGIN_KEY]: true } });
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

describe("worker start --node takeover of a changed step", () => {
  it("uses patched step title, brief, goal, review flag, and step count for a step with a brief", () => {
    const graph = seedGraph(db, ledger, lin.sessionId, {
      specJson: JSON.stringify({
        title: "旧图标题",
        goal: "旧图目标",
        steps: [{ key: "design", title: "旧设计标题", brief: "旧设计说明" }],
      }),
    }, { workspace: repoProbe }).data.graph;

    const w1Id = graph.nodes[0]!.activeWorkerId!;
    hub("worker.end", { workerId: w1Id });

    editSeedGraph(db, ledger, lin.sessionId, {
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
    const graph = seedGraph(db, ledger, lin.sessionId, {
      specJson: JSON.stringify({
        title: "覆盖语义",
        steps: [{ key: "impl", title: "旧实现标题", brief: "旧实现说明" }],
      }),
    }).data.graph;

    const w1Id = graph.nodes[0]!.activeWorkerId!;
    hub("worker.end", { workerId: w1Id });

    editSeedGraph(db, ledger, lin.sessionId, {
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
    editSeedGraph(db, ledger, lin.sessionId, {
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

  it("keeps predecessor title and task on a no-brief manual step, then switches once the step has a brief", () => {
    const graph = seedGraph(db, ledger, lin.sessionId, {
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
    editSeedGraph(db, ledger, lin.sessionId, {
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
    const graph = seedGraph(db, ledger, lin.sessionId, {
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

    editSeedGraph(db, ledger, lin.sessionId, {
      graphId: graph.id,
      specJson: JSON.stringify({
        updateSteps: [{ key: "s1", model: "claude-opus-5-5", effort: "high" }],
      }),
    });

    const w2 = hub("worker.start", { node: "s1", graphId: graph.id, noWorktree: true }).data.worker;
    expect(sessionOf(w2.id)).toMatchObject({ vendor: "claude", model: "claude-opus-5-5", effort: "high" });

    hub("worker.end", { workerId: w2.id });
    editSeedGraph(db, ledger, lin.sessionId, {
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
    const holderGraph = seedGraph(db, ledger, lin.sessionId, {
      specJson: JSON.stringify({
        title: "占名额图",
        steps: [{ key: "hold", title: "占位", brief: "占位", slot: "gpu" }],
      }),
    }).data.graph;

    const graph = seedGraph(db, ledger, lin.sessionId, {
      specJson: JSON.stringify({
        title: "全字段接手",
        steps: [{ key: "work", title: "旧标题", brief: "旧说明" }],
      }),
    }).data.graph;

    const w1Id = graph.nodes[0]!.activeWorkerId!;
    hub("worker.end", { workerId: w1Id });

    editSeedGraph(db, ledger, lin.sessionId, {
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
    editSeedGraph(db, ledger, lin.sessionId, {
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

    const cursorStart = hub("worker.start", {
      title: "Cursor caps test",
      task: "check caps",
      vendor: "cursor",
      caps: "none",
      noWorktree: true,
    });
    expect(cursorStart.text).toContain("Cursor 不支持按会话隔离外接能力");
    expect(cursorStart.text).toContain("--caps none 不会生效");
    expect(cursorStart.text).not.toContain("它不带外接能力");
  });

  it("stops inheriting an upstream worktree when the step switches to base: main, while still reusing the step's own worktree", () => {
    const graph = seedGraph(db, ledger, lin.sessionId, {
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

    editSeedGraph(db, ledger, lin.sessionId, {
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

    const reused = hub("worker.start", { node: "s2", graphId: graph.id }, { workspace: { ...repoProbe, hasUncommittedChanges: null } });
    expect(reused.data.worker.worktreePath).toBe(s2OwnDir);
    expect(reused.text).not.toContain("只包含已提交的内容");
  });

  it("handles review-to-normal conversion, goal patch with attached predecessor, and clearing brief to null", () => {
    const graph = seedGraph(db, ledger, lin.sessionId, {
      specJson: JSON.stringify({
        title: "状态切换",
        goal: "初版目标",
        steps: [{ key: "rev", title: "初版审查", brief: "审查说明", review: true, base: "feat/old" }],
      }),
    }, { workspace: repoProbe }).data.graph;

    const w1Id = graph.nodes[0]!.activeWorkerId!;
    hub("worker.end", { workerId: w1Id });

    editSeedGraph(db, ledger, lin.sessionId, {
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

    editSeedGraph(db, ledger, lin.sessionId, {
      graphId: graph.id,
      specJson: JSON.stringify({ goal: "挂着前任时更新的目标" }),
    });
    const w3 = hub("worker.start", { node: "rev", graphId: graph.id, noWorktree: true }).data.worker;
    expect(w3.task).toContain("挂着前任时更新的目标");
    expect(w3.task).not.toContain("初版目标");

    hub("worker.end", { workerId: w3.id });
    editSeedGraph(db, ledger, lin.sessionId, {
      graphId: graph.id,
      specJson: JSON.stringify({ updateSteps: [{ key: "rev", brief: null }] }),
    });
    const w4 = hub("worker.start", { node: "rev", graphId: graph.id, noWorktree: true }).data.worker;
    expect(w4.task).toContain("审查说明");
    expect(firstMessageText(w4).match(/## 你这一步：/g)).toHaveLength(1);
  });
});

describe("end-to-end Worker dispatch & launch.ts Section 3 boundaries", () => {
  afterEach(() => registerWin32MxcReadonlyProvider(null));

  async function deliverFirstMessage(targetDb: Db, targetLedger: SqliteLedger, worker: WorkerRecord): Promise<string> {
    const firstMsgId = targetDb
      .get<{ id: number }>("SELECT id FROM messages WHERE conversation_id = ? ORDER BY id LIMIT 1", worker.workerConversationId)!
      .id;
    const action = listActions(targetDb).find((a) => a.type === "session.send" && a.params.messageId === firstMsgId);
    if (action === undefined || action.type !== "session.send") {
      throw new Error(`expected queued session.send for worker #${worker.id}`);
    }
    const delivered: string[] = [];
    const sendDriver = vi.fn(async (sid: SessionId, opts: { messageIds: readonly number[]; text: string }) => {
      delivered.push(opts.text);
      targetLedger.applyDriverEvent(sid, { type: "message.delivered", messageIds: [...opts.messageIds], at: now });
      return { kind: "written" as const };
    });
    const sendHandler = createSessionSendHandler({
      driver: { start: vi.fn(), send: sendDriver, end: vi.fn() },
      ledger: targetLedger,
      sessions: createSessionStore(targetDb),
      tokens: { revoke: vi.fn() },
      now: () => now,
    });
    expect(await sendHandler(action)).toEqual({ kind: "done" });
    expect(sendDriver).toHaveBeenCalledTimes(1);
    return delivered[0]!;
  }

  async function launchSystemPrompt(
    targetDb: Db,
    targetLedger: SqliteLedger,
    worker: WorkerRecord,
    platform: NodeJS.Platform,
    extra: { inventory?: typeof COMPUTER_USE_INVENTORY } = {},
  ): Promise<string> {
    const sid = targetDb.get<{ id: number }>("SELECT id FROM agent_sessions WHERE worker_id = ?", worker.id)!.id;
    const session = getAgentSession(targetDb, sid)!;
    const dataDir = join(root, `launch-data-${platform}-${sid}`);
    mkdirSync(dataDir, { recursive: true });
    const prepare = createLaunchPreparer({
      launchDir: join(dataDir, "state", "launch"),
      dataDir,
      stateDir: join(dataDir, "state"),
      homeDir: root,
      osSandboxed: true,
      workerPlatform: platform,
      worktreesDir: join(root, "worktrees"),
      getLaunchContext: (id) => targetLedger.getLaunchContext(id),
      tokens: { issue: (id) => `tok-${id}` },
      hubSock: join(dataDir, "run", "hub.sock"),
      hubBinDir: join(dataDir, "run", "bin"),
      prepareOsSandbox: async () => {},
      sessionTmp: {
        allocate: (id) => {
          const tmp = join(dataDir, "tmp", String(id));
          mkdirSync(tmp, { recursive: true });
          return tmp;
        },
      },
      capabilityPolicies: targetLedger,
      ...(extra.inventory ? { capabilityInventory: { get: async () => extra.inventory! } } : {}),
    });
    const files = await prepare(session);
    return readFileSync(files.promptFile, "utf8");
  }

  function createPlatformFixture(platform: NodeJS.Platform) {
    const fxDb = openTestDb();
    const fxLedger = createLedger(fxDb, makeOptions({ workerPlatform: platform }));
    const pm = fxLedger.createPm({
      name: "平台测试",
      vendor: "claude",
      persona: "",
      defaultModel: "claude-sonnet-5-5",
      effort: "low",
    });
    fxLedger.hubCall(pm.sessionId, "project.create", { folder: mainFolder });
    return { db: fxDb, ledger: fxLedger, pmId: pm.pm.id, sessionId: pm.sessionId };
  }

  it("writes real darwin worktree write-scope (excluding unmounted otherFolders) and project-filtered custom capabilities into Section 3 without duplicating in firstMessage", async () => {
    const extraDir = join(root, "work", "extra-docs");
    mkdirSync(extraDir, { recursive: true });
    hub("project.attach", { folder: extraDir });
    ledger.patchCapabilities({ kind: "pm", pmId: lin.pmId }, { set: { "skill:disabled-one": false } });

    const worker = hub(
      "worker.start",
      {
        title: "实现边界",
        task: "Check environment boundary.",
        caps: "custom",
        allow: ["mcp:docs", "skill:disabled-one"],
      },
      { workspace: repoProbe },
    ).data.worker;
    markWorktreeReady(worker);

    const delivered = await deliverFirstMessage(db, ledger, worker);
    expect(delivered).toContain(worker.worktreePath!);
    expect(delivered).not.toContain("# 运行环境与边界");
    expect(delivered).not.toContain("sandbox-exec");

    const prompt = await launchSystemPrompt(db, ledger, worker, "darwin");
    expect(prompt).toContain("仅限在当前工作目录（路径见开工消息）与会话临时目录内写入");
    expect(prompt).not.toContain(worker.worktreePath!);
    expect(prompt).toContain("附加文件夹（未挂载为本次可写目录）");
    expect(prompt).not.toContain("附加文件夹（也能读写）");
    expect(prompt).not.toContain("、附加文件夹");
    expect(prompt).toContain("OS 沙箱禁止写入 Bellwood 数据目录");
    expect(prompt).toContain("`state/`");
    expect(prompt).toContain("`sandbox-exec`");
    expect(prompt).toContain("退出码 71");
    expect(prompt).not.toContain("`bwrap`");
    expect(prompt).toContain("仅挂载 mcp:docs；skill:disabled-one 在项目设置中未开启，未挂载");
  });

  it("writes linux and win32 normal and readonly boundaries matching vendor_native vs outer_os_sandbox in launch.ts", async () => {
    registerWin32MxcReadonlyProvider({ available: () => true, wrapReadonly: (b) => b });
    const linuxFx = createPlatformFixture("linux");
    const winFx = createPlatformFixture("win32");
    try {
      const linuxNormal = linuxFx.ledger.hubCall(
        linuxFx.sessionId,
        "worker.start",
        { title: "Linux 常规", task: "Run tests.", noWorktree: true },
      ).data.worker;
      const linuxNormalPrompt = await launchSystemPrompt(linuxFx.db, linuxFx.ledger, linuxNormal, "linux");
      expect(linuxNormalPrompt).toContain("`bwrap`");
      expect(linuxNormalPrompt).toContain("user namespace");
      expect(linuxNormalPrompt).not.toContain("`sandbox-exec`");
      expect(linuxNormalPrompt).toContain("继承当前项目启用的外部 MCP、Skill 与连接器。");

      const linuxClaudeRo = linuxFx.ledger.hubCall(
        linuxFx.sessionId,
        "worker.start",
        { title: "Linux Claude 只读", task: "Inspect files.", readonly: true, noWorktree: true, caps: "none" },
      ).data.worker;
      const linuxClaudeFirst = await deliverFirstMessage(linuxFx.db, linuxFx.ledger, linuxClaudeRo);
      expect(linuxClaudeFirst).not.toContain("附加文件夹（也能读写）");
      expect(linuxClaudeFirst).not.toContain("要不要提交按任务说明");
      expect(linuxClaudeFirst).not.toContain("# 运行环境与边界");
      const linuxClaudePrompt = await launchSystemPrompt(linuxFx.db, linuxFx.ledger, linuxClaudeRo, "linux");
      expect(linuxClaudePrompt).toContain("**只读身份**");
      expect(linuxClaudePrompt).toContain("厂商内置只读沙箱");
      expect(linuxClaudePrompt).not.toContain("`bwrap`");
      expect(linuxClaudePrompt).toContain("本次未挂载任何外部 MCP、Skill 或连接器（只读查看、只读命令与 `hub` 照常");

      const linuxAgyRo = linuxFx.ledger.hubCall(
        linuxFx.sessionId,
        "worker.start",
        { title: "Linux Agy 只读", task: "Inspect files.", vendor: "agy", readonly: true, noWorktree: true, caps: "none" },
      ).data.worker;
      const linuxAgyPrompt = await launchSystemPrompt(linuxFx.db, linuxFx.ledger, linuxAgyRo, "linux");
      expect(linuxAgyPrompt).toContain("`bwrap`");
      expect(linuxAgyPrompt).toContain("全盘只读（OS 沙箱强制）");

      const winNormal = winFx.ledger.hubCall(
        winFx.sessionId,
        "worker.start",
        { title: "Win 常规", task: "Edit code.", noWorktree: true },
      ).data.worker;
      const winNormalPrompt = await launchSystemPrompt(winFx.db, winFx.ledger, winNormal, "win32");
      expect(winNormalPrompt).toContain("Windows Restricted Token");
      expect(winNormalPrompt).not.toContain("MXC ProcessContainer");

      const winRo = winFx.ledger.hubCall(
        winFx.sessionId,
        "worker.start",
        { title: "Win 只读", task: "Audit code.", readonly: true, noWorktree: true },
      ).data.worker;
      const winRoPrompt = await launchSystemPrompt(winFx.db, winFx.ledger, winRo, "win32");
      expect(winRoPrompt).toContain("Windows MXC ProcessContainer");
      expect(winRoPrompt).toContain("全盘只读");
      expect(winRoPrompt).not.toContain("Restricted Token");
    } finally {
      linuxFx.ledger.close();
      linuxFx.db.close();
      winFx.ledger.close();
      winFx.db.close();
    }
  });

  it("writes user-approved --no-outer-sandbox boundary into launch.ts Section 3 after approval without OS sandbox limits", async () => {
    const worker = hub(
      "worker.start",
      {
        title: "桌面操作",
        task: "Inspect desktop window.",
        vendor: "codex",
        noWorktree: true,
        noOuterSandbox: true,
        caps: "custom",
        allow: [COMPUTER_USE],
      },
      { capabilityInventory: COMPUTER_USE_INVENTORY },
    ).data.worker;

    const approval = ledger.getLaunchContext(sessionOf(worker.id).id)?.outerSandboxApproval;
    expect(approval?.status).toBe("pending");
    ledger.decideSandboxApproval!(approval!.id, { decision: "approve", clientId: "approve-1" });

    const delivered = await deliverFirstMessage(db, ledger, worker);
    expect(delivered).not.toContain("# 运行环境与边界");

    const prompt = await launchSystemPrompt(db, ledger, worker, "darwin", { inventory: COMPUTER_USE_INVENTORY });
    expect(prompt).toContain("已按用户批准关闭 Bellwood 外层 OS 沙箱");
    expect(prompt).toContain(`仅挂载 ${COMPUTER_USE}`);
    expect(prompt).not.toContain("由沙箱策略禁读");
    expect(prompt).not.toContain("`sandbox-exec`");
    expect(prompt).not.toContain("`bwrap`");
  });

  it("keeps Task Graph auto-dispatched review readonly steps and step takeover free of duplicate environment notes while launch.ts renders accurate Section 3", async () => {
    const graph = seedGraph(db, ledger, lin.sessionId,
      {
        specJson: JSON.stringify({
          title: "图派发边界",
          goal: "验证任务图自动派发与接手消息边界",
          steps: [
            { key: "rev", title: "独立审查", brief: "审查改动", review: true, base: "feat/demo", readonly: true, caps: "none" },
          ],
        }),
      },
      { workspace: repoProbe },
    ).data.graph;

    const w1 = hub("worker.show", { workerId: graph.nodes[0]!.activeWorkerId! }).data.worker;
    markWorktreeReady(w1);
    const autoDelivered = await deliverFirstMessage(db, ledger, w1);
    expect(autoDelivered.split("pre-push 钩子拒绝")).toHaveLength(2);
    expect(autoDelivered).not.toContain("# 运行环境与边界");
    expect(autoDelivered).not.toContain("这次只读");
    const w1Prompt = await launchSystemPrompt(db, ledger, w1, "darwin");
    expect(w1Prompt).toContain("**只读身份**");
    expect(w1Prompt).toContain("厂商内置只读沙箱");
    expect(w1Prompt).not.toContain("`sandbox-exec`");
    expect(w1Prompt).toContain("本次未挂载任何外部 MCP、Skill 或连接器");

    hub("worker.end", { workerId: w1.id });
    db.run("UPDATE agent_sessions SET status = 'ended', pid = NULL WHERE worker_id = ?", w1.id);

    const w2 = hub("worker.start", { node: "rev", graphId: graph.id }, { workspace: repoProbe }).data.worker;
    markWorktreeReady(w2);
    const takeoverDelivered = await deliverFirstMessage(db, ledger, w2);
    expect(takeoverDelivered).toContain("【系统：接手】");
    expect(takeoverDelivered).not.toContain("# 运行环境与边界");
    expect(takeoverDelivered).not.toContain("这次只读");
    const w2Prompt = await launchSystemPrompt(db, ledger, w2, "darwin");
    expect(w2Prompt).toContain("**只读身份**");
    expect(w2Prompt).toContain("厂商内置只读沙箱");
    expect(w2Prompt).not.toContain("`sandbox-exec`");
    expect(w2Prompt).toContain("本次未挂载任何外部 MCP、Skill 或连接器");
  });
});
