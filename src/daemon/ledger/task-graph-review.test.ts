// 审查步骤只查不修的账本测试（docs/review-verify-only-design.md 第 3、7 节），用真 git 和一个本地 bare 远端：
// - 审查步骤拿到独立的 detached 审查目录，不挂分支，开审时记下被审分支；
// - 判 FAIL、没写结论、提交号对不上：停在 waiting:pm；
// - 判 PASS：先核对被审分支，没变才完成、下游照常开工；变了或核对没跑成：停在 waiting:pm；
// - 审查后面的修复步骤接手实现的 worktree 和分支；审查目录收工就能清理。
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { wrapScriptAsPlatformCli } from "../../../test/fake-cli-shim.ts";
import type { DriverEvent } from "../../shared/driver.ts";
import { createAgyDriver } from "../../vendors/agy/driver.ts";
import type { FakeAcpTurnScript } from "../../vendors/_common/acp/fixtures/fake-acp-agent.ts";
import type { ActionRow, AnyActionRow } from "../../shared/actions.ts";
import type { ConversationId, PmId, SessionId, TaskNode, WorkerId } from "../../shared/domain.ts";
import { workerSetupLogPath } from "../../shared/paths.ts";
import { pendingDecisionsOf } from "../../shared/decisions.ts";
import { askOf } from "../../shared/domain.ts";
import { REVIEW_CHECKLIST, parseReviewTarget } from "../../shared/review.ts";
import { REPORT_END, REPORT_START } from "../../shared/worker.ts";
import { addWorktree, remoteBranchHead, resolveBranchTip, resolveCommit, syncWorktreeBranch } from "../git/index.ts";
import { createReviewObserver, createReviewVerifyHandler, createWorktreeCreateHandler, createWorktreeSyncHandler } from "../handlers.ts";
import { createSessionStore, migrate, type Db } from "../store/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { createResolveFolder } from "./files.ts";
import { createLedger, type SqliteLedger } from "./index.ts";
import { pmAgendaOf } from "./pm-agenda.ts";
import { agendaLinesOf } from "../../shared/pm-agenda.ts";

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv, stdio: ["ignore", "pipe", "pipe"] }).trim();

const stateOf = (n: Pick<TaskNode, "status" | "waitingFor" | "skipped">): string =>
  n.status === "waiting" ? `waiting:${n.waitingFor}` : n.status === "done" && n.skipped ? "skipped" : n.status;

function report(fields: { status?: string; summary: string; verdict?: string; sha?: string; questions?: string; files?: string }): string {
  return [
    REPORT_START,
    `状态: ${fields.status ?? "做完了"}`,
    `摘要: ${fields.summary}`,
    ...(fields.verdict !== undefined ? [`结论: ${fields.verdict}`] : []),
    ...(fields.sha !== undefined ? [`验证提交: ${fields.sha}`] : []),
    "PR: 无",
    "提交: 无",
    "测试: pnpm test 通过",
    "偏离: 无",
    "交棒: 查了 a.ts:1",
    `文件: ${fields.files ?? "无"}`,
    `问题: ${fields.questions ?? "无"}`,
    REPORT_END,
  ].join("\n");
}

describe("审查步骤只查不修", () => {
  let db: Db;
  let root: string;
  let repoDir: string;
  let now: number;
  let ledger: SqliteLedger;
  let enqueued: AnyActionRow[];
  let lin: { pmId: PmId; conversationId: ConversationId; sessionId: SessionId };
  const observeReview = createReviewObserver({
    resolveCommit: (f, r) => resolveCommit(f, r),
    remoteBranchHead: (r, b, name) => remoteBranchHead(r, b, name),
    probePr: async () => null,
  });

  beforeEach(() => {
    now = 1_720_000_000_000;
    enqueued = [];
    root = realpathSync(mkdtempSync(join(tmpdir(), "agent-hub-review-")));
    const dataHome = join(root, "data");
    repoDir = join(root, "repo");
    for (const d of ["pm-home", "worktrees", "state/launch", "state/logs/setup"]) mkdirSync(join(dataHome, d), { recursive: true });
    mkdirSync(repoDir);
    git(root, "init", "--bare", "-b", "main", join(root, "origin.git"));
    git(repoDir, "init", "-b", "main");
    writeFileSync(join(repoDir, "a.ts"), "export const a = 1;\n");
    git(repoDir, "add", "a.ts");
    git(repoDir, "commit", "-m", "init");
    git(repoDir, "remote", "add", "origin", join(root, "origin.git"));
    git(repoDir, "push", "origin", "main");

    db = openTestDb();
    migrate(db);
    ledger = createLedger(db, {
      now: () => now,
      pmHomeRoot: join(dataHome, "pm-home"),
      dataHome,
      worktreesDir: join(dataHome, "worktrees"),
      launchDir: join(dataHome, "state", "launch"),
      setupLogsDir: join(dataHome, "state", "logs", "setup"),
      userHome: root,
      osSandboxed: () => true,
      models: { current: () => null, availability: () => "available" },
      resolveFolder: createResolveFolder({ dataHome, userHome: root }),
    });
    ledger.onActionEnqueued((a) => enqueued.push(a));
    const created = ledger.createPm({ name: "林经理", persona: "严谨", folder: repoDir });
    lin = { pmId: created.pm.id, conversationId: created.conversation.id, sessionId: created.sessionId };
  });

  afterEach(() => {
    ledger.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const actionOf = <T extends AnyActionRow["type"]>(type: T, params: ActionRow<T>["params"]): ActionRow<T> =>
    ({ id: ++now, type, dedupeKey: "x", params, status: "running", attempts: 1, nextAttemptAt: now, lastError: null, createdAt: now, updatedAt: now }) as ActionRow<T>;

  const runWorktreeCreate = (workerId: WorkerId) =>
    createWorktreeCreateHandler({
      ledger,
      resolveTip: resolveBranchTip,
      probePr: async () => null,
      addWorktree,
      setup: { start: () => true },
      setupLogPath: (id) => workerSetupLogPath(join(root, "logs"), id),
    })(actionOf("worktree.create", { workerId }));

  const runWorktreeSync = (workerId: WorkerId) =>
    createWorktreeSyncHandler({ ledger, syncWorktree: syncWorktreeBranch })(actionOf("worktree.sync", { workerId }));

  const runVerify = async () => {
    const verify = enqueued.filter((a): a is ActionRow<"review.verify"> => a.type === "review.verify");
    expect(verify).toHaveLength(1);
    enqueued.length = 0;
    await createReviewVerifyHandler({ ledger, observeReview })(verify[0]!);
  };

  const sessionOf = (workerId: WorkerId) =>
    db.get<{ id: number; conversation_id: number }>("SELECT id, conversation_id FROM agent_sessions WHERE worker_id = ? ORDER BY generation DESC LIMIT 1", workerId)!;

  /** Worker 交一轮汇报；等账本把这几条事件落完（汇报里的文件要先存副本）。 */
  const reportTurn = async (workerId: WorkerId, text: string) => {
    const s = sessionOf(workerId);
    const input = db.get<{ id: number }>("SELECT id FROM messages WHERE conversation_id = ? AND sender IN ('pm', 'user') ORDER BY id DESC LIMIT 1", s.conversation_id)!;
    createSessionStore(db).update(s.id, { status: "running", pid: 40_000 + workerId });
    ledger.applyDriverEvent(s.id, { type: "message.delivered", messageIds: [input.id], at: ++now });
    ledger.applyDriverEvent(s.id, { type: "message.processing", messageIds: [input.id], at: ++now });
    ledger.applyDriverEvent(s.id, { type: "agent.text", uuid: `u-${workerId}-${++now}`, text, at: now });
    ledger.applyDriverEvent(s.id, { type: "turn.ended", ok: true, interrupted: false, messageIds: [input.id], durationMs: 5, at: ++now });
    await ledger.settleDriverEvents();
    createSessionStore(db).update(s.id, { status: "ended", pid: null });
  };

  const graphNow = (graphId: number) => ledger.hubCall(lin.sessionId, "graph.show", { graphId }).data.graph;
  const pmTexts = () =>
    enqueued
      .filter((a): a is ActionRow<"session.send"> => a.type === "session.send" && a.params.sessionId === lin.sessionId)
      .map((a) => ledger.getMessage(a.params.messageId)!.text);
  const workerRow = (id: WorkerId) =>
    db.get<{ branch: string | null; worktree_path: string; base_commit: string | null; review_json: string | null; status: string }>(
      "SELECT branch, worktree_path, base_commit, review_json, status FROM workers WHERE id = ?",
      id,
    )!;

  /** impl -> review -> docs：impl 提交并推到 origin、汇报做完了，审查目录建好。返回各步的 Worker 和被审提交。 */
  const startReview = async (reviewStep: { confirm?: boolean; vendor?: "agy" } = {}) => {
    const graph = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "修翻页",
        goal: "修好翻页并通过独立审查。",
        steps: [
          { key: "impl", title: "实现", brief: "修好翻页" },
          { key: "review", title: "独立审查", brief: "重点看游标边界", review: true, vendor: "codex", ...reviewStep },
          { key: "docs", title: "补文档", brief: "写进 README" },
        ],
      }),
    }).data.graph;
    const wImpl = graph.nodes[0]!.activeWorkerId!;
    await runWorktreeCreate(wImpl);
    const impl = workerRow(wImpl);
    writeFileSync(join(impl.worktree_path, "a.ts"), "export const a = 2;\n");
    git(impl.worktree_path, "commit", "-am", "fix");
    git(impl.worktree_path, "push", "origin", impl.branch!);
    const sha = git(impl.worktree_path, "rev-parse", "HEAD");
    await reportTurn(wImpl, report({ summary: "修好了" }));
    const wReview = graphNow(graph.id).nodes[1]!.activeWorkerId!;
    await runWorktreeCreate(wReview);
    enqueued.length = 0;
    return { graph, wImpl, wReview, impl, sha };
  };

  const quotaNotice = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 64h54m38s.";
  type TurnEnded = Extract<DriverEvent, { type: "turn.ended" }>;
  const agendaText = () => agendaLinesOf(pmAgendaOf(db, lin.pmId, now)).map((line) => line.text).join("\n");

  async function runAgyReview(
    wReview: WorkerId,
    turns: FakeAcpTurnScript[],
    inspect?: (index: number, event: TurnEnded) => void,
  ) {
    const session = sessionOf(wReview);
    const scriptFile = join(root, "turns.json");
    const promptFile = join(root, "prompt.md");
    const stateDir = join(root, "fake-acp-state");
    rmSync(stateDir, { recursive: true, force: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(scriptFile, JSON.stringify({ globalTurnCounter: true, turns }));
    writeFileSync(promptFile, "Review the change.");
    const fixture = fileURLToPath(new URL("../../vendors/_common/acp/fixtures/fake-acp-agent.ts", import.meta.url));
    const driver = createAgyDriver({
      executablePath: wrapScriptAsPlatformCli(fixture, root, "fake-acp"),
      homeDir: root,
      store: createSessionStore(db),
      prepareLaunch: async () => ({
        promptFile,
        fingerprint: "review",
        env: { FAKE_ACP_SCRIPT: scriptFile, FAKE_ACP_STATE: stateDir, PATH: process.env.PATH ?? "" },
      }),
      log: () => {},
    });
    driver.onEvent((id, event) => ledger.applyDriverEvent(id, event));
    try {
      for (const index of turns.keys()) {
        const input = db.get<{ id: number; text: string }>(
          "SELECT id, text FROM messages WHERE session_id = ? AND sender = 'pm' ORDER BY id DESC LIMIT 1", session.id,
        )!;
        const ended = new Promise<TurnEnded>((resolve) => {
          const off = driver.onEvent((id, event) => {
            if (id === session.id && event.type === "turn.ended" && event.messageIds.includes(input.id)) {
              off();
              resolve(event);
            }
          });
        });
        await driver.send(session.id, { messageIds: [input.id], text: input.text, source: "user" });
        const event = await ended;
        await ledger.settleDriverEvents();
        inspect?.(index, event);
      }
    } finally {
      await driver.shutdown();
    }
  }

  const toolStart = { sessionUpdate: "tool_call", payload: { toolCallId: "read", title: "Read file", kind: "read", status: "in_progress" } };
  const toolDone = { sessionUpdate: "tool_call_update", payload: { toolCallId: "read", status: "completed" } };
  const textChunk = (text: string, messageId?: string) => ({
    sessionUpdate: "agent_message_chunk", payload: { messageId, content: { type: "text", text } },
  });
  const sentenceEnd = quotaNotice.indexOf(".") + 1;
  const countdown = quotaNotice.indexOf("54m");
  const splitQuotaTurn = (split: number, stopReason: "end_turn" | "max_tokens", placement: "between" | "after"): FakeAcpTurnScript => {
    const first = textChunk(quotaNotice.slice(0, split), "reply-1");
    const second = textChunk(quotaNotice.slice(split), "reply-1");
    return { customUpdates: [toolStart, first, ...(placement === "between" ? [toolDone, second] : [second, toolDone])], stopReason };
  };

  it.each([
    ["quota-only reply", { textChunks: [quotaNotice.slice(0, 8), quotaNotice.slice(8)], stopReason: "end_turn" }],
    ["quota RPC error", { throwRpcError: { code: -32001, message: quotaNotice } }],
    ["quota reply followed by tool completion", {
      customUpdates: [
        toolStart,
        textChunk(quotaNotice.slice(0, 8)),
        textChunk(quotaNotice.slice(8)),
        toolDone,
      ],
      stopReason: "end_turn",
    }],
    ...(["end_turn", "max_tokens"] as const).flatMap((reason) => [sentenceEnd, countdown].flatMap((split) =>
      (["between", "after"] as const).map((placement): [string, FakeAcpTurnScript] => [
        `quota reply split at ${split} with tool completion ${placement} chunks and ${reason}`,
        splitQuotaTurn(split, reason, placement),
      ]),
    )),
    ["quota reply ending with max_tokens", { textChunks: [quotaNotice], stopReason: "max_tokens" }],
  ] satisfies [string, FakeAcpTurnScript][])("records a %s as failed and lets the same reviewer retry", async (_label, firstTurn) => {
    const { graph, wReview, sha } = await startReview({ vendor: "agy" });
    const session = sessionOf(wReview);
    const target = workerRow(wReview).review_json;
    const validReport = report({ summary: "Reviewed the change", verdict: "PASS", sha });
    await runAgyReview(wReview, [
      firstTurn,
      { textChunks: [validReport] },
    ], (index, event) => {
      if (index !== 0) return;
      expect(db.get("SELECT outcome FROM turns WHERE session_id = ? ORDER BY id DESC LIMIT 1", session.id)).toEqual({ outcome: "failed" });
      expect(event).toMatchObject({ ok: false, interrupted: false, error: { subtype: "quota_exceeded", message: expect.stringContaining(quotaNotice) } });
      expect(db.all(
        "SELECT meta ->> '$.event' AS event FROM messages WHERE worker_id = ? AND kind = 'worker' AND meta ->> '$.event' IN ('report', 'turn_failed')",
        wReview,
      )).toEqual([{ event: "turn_failed" }]);
      const node = graphNow(graph.id).nodes[1]!;
      expect(graphNow(graph.id).nodes.map(stateOf)).toEqual(["done", "waiting:pm", "pending"]);
      expect(agendaText()).toMatch(/等你处理，.*Individual quota reached/);
      expect(node.activeWorkerId).toBe(wReview);
      expect(node.artifact?.reviewVerdict).toBeUndefined();
      expect(node.artifact?.verifiedCommit).toBeUndefined();
      expect(workerRow(wReview)).toMatchObject({ review_json: target, status: "open" });
      expect(enqueued.some((action) => action.type === "review.verify")).toBe(false);
      expect(pmTexts().join("\n")).toContain(quotaNotice);
      expect(pmTexts().join("\n")).not.toMatch(/没按格式|审查判 FAIL/);
      ledger.hubCall(lin.sessionId, "worker.send", { workerId: wReview, text: "Resume the review" });
    });
    expect(graphNow(graph.id).nodes.map(stateOf)).toEqual(["done", "running", "pending"]);
    expect(graphNow(graph.id).nodes[1]!.activeWorkerId).toBe(wReview);
    await runVerify();
    expect(graphNow(graph.id).nodes.map(stateOf)).toEqual(["done", "done", "running"]);
    expect(graphNow(graph.id).nodes[1]!.artifact).toMatchObject({ reviewVerdict: "PASS", verifiedCommit: sha });
  });

  it.each([
    ["different IDs", textChunk(quotaNotice.slice(0, sentenceEnd), "reply-1"), textChunk(quotaNotice.slice(sentenceEnd), "reply-2")],
    ["missing IDs", textChunk(quotaNotice.slice(0, sentenceEnd)), textChunk(quotaNotice.slice(sentenceEnd))],
    ["a quote with a later explanation", textChunk(quotaNotice, "reply-1"), textChunk(" This was yesterday's error.", "reply-1")],
  ] as const)("keeps text with %s across a tool completion as ordinary output", async (_label, first, second) => {
    const { wReview } = await startReview({ vendor: "agy" });
    await runAgyReview(wReview, [{ customUpdates: [toolStart, first, toolDone, second] }], (_index, event) => {
      expect(event).toMatchObject({ ok: true, interrupted: false });
      expect(agendaText()).toContain("等你处理，汇报没按格式");
    });
  });

  it("keeps ordinary max_tokens output as a successful reply", async () => {
    const { wReview } = await startReview({ vendor: "agy" });
    await runAgyReview(wReview, [{ textChunks: ["Review in progress"], stopReason: "max_tokens" }], (_index, event) => {
      expect(event).toMatchObject({ ok: true, interrupted: false });
      expect(agendaText()).toContain("等你处理，汇报没按格式");
    });
  });

  it("handles a quota notice quoted in a separate message as an ordinary unformatted reply", async () => {
    const { graph, wReview } = await startReview({ vendor: "agy" });
    await runAgyReview(wReview, [{ textChunks: [
      { messageId: "explanation", text: "The user saw the following error:" },
      { messageId: "quotation", text: quotaNotice },
    ] }], (_index, event) => {
      expect(event).toMatchObject({ ok: true, interrupted: false });
      expect(agendaText()).toContain("等你处理，汇报没按格式");
      expect(pmTexts().join("\n")).toContain("没按格式");
    });
    expect(graphNow(graph.id).nodes.map(stateOf)).toEqual(["done", "waiting:pm", "pending"]);
  });

  it("preserves prose that starts with a quota notice and then discusses it", async () => {
    const { wReview } = await startReview({ vendor: "agy" });
    await runAgyReview(wReview, [{ textChunks: [quotaNotice, "\nThis was the error in yesterday's log."] }], (_index, event) => {
      expect(event.ok).toBe(true);
      expect(agendaText()).toContain("等你处理，汇报没按格式");
    });
  });

  it("clears a flushed quota notice when a second assistant message explains it", async () => {
    const { wReview } = await startReview({ vendor: "agy" });
    await runAgyReview(wReview, [{ textChunks: [
      { messageId: "quotation", text: quotaNotice },
      { messageId: "explanation", text: "This was the error in yesterday's log." },
    ] }], (_index, event) => {
      expect(event).toMatchObject({ ok: true, interrupted: false });
      expect(agendaText()).toContain("等你处理，汇报没按格式");
    });
  });

  it("keeps cancellation authoritative even with a quota notice in the output", async () => {
    const { wReview } = await startReview({ vendor: "agy" });
    await runAgyReview(wReview, [{ textChunks: [quotaNotice], stopReason: "cancelled" }], (_index, event) => {
      expect(event).toMatchObject({ ok: false, interrupted: true });
      expect(event.error).toBeUndefined();
    });
  });

  it("verifies a genuine review that quotes the provider notice", async () => {
    const { graph, wReview, sha } = await startReview({ vendor: "agy" });
    const validReport = report({ summary: quotaNotice, verdict: "PASS", sha });
    await runAgyReview(wReview, [{ textChunks: [validReport] }]);
    await runVerify();
    expect(graphNow(graph.id).nodes.map(stateOf)).toEqual(["done", "done", "running"]);
  });

  it("审查步骤拿到 detached 在实现分支上的独立目录，不挂分支，开审时记下本地和 origin 上的被审提交", async () => {
    const { graph, wImpl, wReview, impl, sha } = await startReview();
    expect(workerRow(wImpl).status).toBe("ended");
    const row = workerRow(wReview);
    expect(row.branch).toBeNull();
    expect(row.worktree_path).not.toBe(impl.worktree_path);
    expect(row.base_commit).toBe(sha);
    expect(parseReviewTarget(row.review_json)).toEqual({ branch: impl.branch, snapshot: { sha, local: sha, remote: { name: "origin", sha }, pr: null } });
    expect(git(row.worktree_path, "rev-parse", "HEAD")).toBe(sha);
    expect(stateOf(graphNow(graph.id).nodes[1]!)).toBe("running");
    const first = db.get<{ text: string }>("SELECT text FROM messages WHERE conversation_id = ? ORDER BY id LIMIT 1", sessionOf(wReview).conversation_id)!.text;
    expect(first).toContain(REVIEW_CHECKLIST);
    expect(first).toContain(`detached 在被审分支 ${impl.branch} 的提交上`);
    expect(first).not.toContain("你已经在这个工作目录和分支上");
  });

  it("判 FAIL：停在 waiting:pm，复现原样交给项目经理，审查 Worker 不收工、下游不开工", async () => {
    const { graph, wReview, sha } = await startReview();
    await reportTurn(wReview, report({ status: "有问题", summary: "游标越界", verdict: "FAIL", sha, questions: "复现：pnpm vitest run a.test.ts，第 2 页重复" }));
    const g = graphNow(graph.id);
    expect(g.nodes.map(stateOf)).toEqual(["done", "waiting:pm", "pending"]);
    expect(g.nodes[1]!.waitReason).toBe("review_failed");
    expect(enqueued.some((a) => a.type === "review.verify")).toBe(false);
    expect(workerRow(wReview).status).toBe("open");
    const [msg] = pmTexts();
    expect(msg).toContain(`Worker #${wReview}：审查判 FAIL`);
    expect(msg).toContain("复现：pnpm vitest run a.test.ts，第 2 页重复");
  });

  it("ends the parked reviewer when the PM releases a FAIL verdict", async () => {
    const { graph, wReview, sha } = await startReview();
    await reportTurn(wReview, report({ status: "有问题", summary: "Cursor error", verdict: "FAIL", sha, questions: "What next?" }));
    const review = graphNow(graph.id).nodes[1]!;
    expect(stateOf(review)).toBe("waiting:pm");
    expect(review.waitReason).toBe("review_failed");
    ledger.hubCall(lin.sessionId, "graph.done", { graphId: graph.id, nodeKey: review.key, note: "Release approved" });
    const released = graphNow(graph.id);
    expect(released.nodes.map(stateOf)).toEqual(["done", "done", "running"]);
    expect(released.nodes[1]!.waitReason).toBeUndefined();
    expect(workerRow(wReview).status).toBe("ended");
    expect(ledger.isWorkerCleanable(wReview)).toBe(true);
    expect(db.get("SELECT pm_note FROM task_graph_steps WHERE graph_id = ? AND node_key = ?", graph.id, review.key)).toEqual({ pm_note: "Release approved" });
  });

  it("判 PASS：先登记收尾核对，步骤保持在干；被审分支没变才完成，下游接手实现的目录和分支", async () => {
    const { graph, wReview, impl, sha } = await startReview();
    await reportTurn(wReview, report({ summary: "可以合", verdict: "PASS", sha }));
    expect(graphNow(graph.id).nodes.map(stateOf)).toEqual(["done", "running", "pending"]);
    expect(workerRow(wReview).status).toBe("open");
    await runVerify();
    const g = graphNow(graph.id);
    expect(g.nodes.map(stateOf)).toEqual(["done", "done", "running"]);
    expect(workerRow(wReview).status).toBe("ended");
    expect(pmTexts()).toEqual([]);
    const docs = workerRow(g.nodes[2]!.activeWorkerId!);
    expect(docs.worktree_path).toBe(impl.worktree_path);
    expect(docs.branch).toBe(impl.branch);
    // 审查目录一次性用：收工就能清理，不等任务图结束
    expect(ledger.isWorkerCleanable(wReview)).toBe(true);
    expect(ledger.listEndedWorktreeWorkers().find((c) => c.workerId === wReview)).toMatchObject({ review: true, branch: null });
  });

  it.each(["chat", "report"] as const)("settles a pending review after a newer direct %s", async (kind) => {
    const { graph, wReview, sha } = await startReview();
    await reportTurn(wReview, report({ summary: "Pass", verdict: "PASS", sha }));
    ledger.postUserMessage({ conversationId: sessionOf(wReview).conversation_id, clientId: "direct", text: "What did you find?" });
    const reply = kind === "chat"
      ? "The cursor is consistent."
      : report({ status: "有问题", summary: "Found a regression", verdict: "FAIL", sha, questions: "Please reopen the implementation step" });
    await reportTurn(wReview, reply);
    await runVerify();
    expect(graphNow(graph.id).nodes.map(stateOf))
      .toEqual(kind === "chat" ? ["done", "done", "running"] : ["done", "waiting:pm", "pending"]);
  });

  it("判 PASS 带非阻塞意见：核对通过后完成，意见抄送项目经理；新汇报写 PASS+NOTES 按无效结论停下", async () => {
    const { graph, wReview, sha } = await startReview();
    await reportTurn(wReview, report({ summary: "可以合", verdict: "PASS+NOTES", sha: sha.slice(0, 8), questions: "a.ts 的命名可以再统一" }));
    expect(graphNow(graph.id).nodes.map(stateOf)).toEqual(["done", "waiting:pm", "pending"]);
    expect(pmTexts()[0]).toContain("只能是 PASS、FAIL");
    enqueued.length = 0;
    ledger.hubCall(lin.sessionId, "worker.send", { workerId: wReview, text: "改成 PASS" });
    await reportTurn(wReview, report({ summary: "可以合", verdict: "pass", sha: sha.slice(0, 8), questions: "a.ts 的命名可以再统一" }));
    await runVerify();
    expect(graphNow(graph.id).nodes.map(stateOf)).toEqual(["done", "done", "running"]);
    expect(pmTexts().some((t) => t.includes("a.ts 的命名可以再统一"))).toBe(true);
  });

  it("旧库 artifact_json 里留存的 PASS+NOTES 和 reviewStamp 字段可只读兼容展示，不崩溃且不输出旧盖章文案", async () => {
    const { graph, wReview, sha } = await startReview();
    await reportTurn(wReview, report({ summary: "可以合", verdict: "PASS", sha }));
    await runVerify();
    db.run(
      "UPDATE task_graph_steps SET artifact_json = ? WHERE graph_id = ? AND node_key = 'review'",
      JSON.stringify({
        summary: "可以合",
        reviewVerdict: "PASS+NOTES",
        verifiedCommit: sha.slice(0, 8),
        reviewStamp: { kind: "posted", sha, state: "success", account: "octo", at: now },
      }),
      graph.id,
    );
    const shown = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id });
    expect(shown.data.graph.nodes[1]!.artifact).toEqual({
      summary: "可以合",
      reviewVerdict: "PASS+NOTES",
      verifiedCommit: sha.slice(0, 8),
    });
    expect(shown.text).toContain(`审查 PASS+NOTES，验证提交 ${sha.slice(0, 8)}`);
    expect(shown.text).not.toContain("提交状态");
  });

  it("没写结论、验证提交对不上：停在 waiting:pm，不核对", async () => {
    const { graph, wReview, sha } = await startReview();
    await reportTurn(wReview, report({ summary: "看完了" }));
    expect(graphNow(graph.id).nodes.map(stateOf)).toEqual(["done", "waiting:pm", "pending"]);
    expect(pmTexts()[0]).toContain("审查没写“结论”或写错了");
    enqueued.length = 0;
    ledger.hubCall(lin.sessionId, "worker.send", { workerId: wReview, text: "补上结论" });
    await reportTurn(wReview, report({ summary: "可以合", verdict: "PASS", sha: "deadbeef" }));
    expect(stateOf(graphNow(graph.id).nodes[1]!)).toBe("waiting:pm");
    expect(enqueued.some((a) => a.type === "review.verify")).toBe(false);
    expect(pmTexts().at(-1)).toContain(`“验证提交”写的是 deadbeef，被审的是分支`);
    expect(pmTexts().at(-1)).toContain(sha);
  });

  it("审查期间被审分支被推了新提交：核对作废结论，停在 waiting:pm，写明哪里变了", async () => {
    const { graph, wReview, impl, sha } = await startReview();
    const reviewDir = workerRow(wReview).worktree_path;
    writeFileSync(join(reviewDir, "a.ts"), "export const a = 3;\n");
    git(reviewDir, "commit", "-am", "reviewer fix");
    git(reviewDir, "push", "--no-verify", "origin", `HEAD:refs/heads/${impl.branch}`);
    const pushed = git(reviewDir, "rev-parse", "HEAD");
    await reportTurn(wReview, report({ summary: "可以合", verdict: "PASS", sha }));
    await runVerify();
    expect(graphNow(graph.id).nodes.map(stateOf)).toEqual(["done", "waiting:pm", "pending"]);
    expect(workerRow(wReview).status).toBe("open");
    const [msg] = pmTexts();
    expect(msg).toContain("被审分支在审查期间被动过");
    expect(msg).toContain(`origin 上的分支 ${impl.branch} 从 ${sha.slice(0, 12)} 变成了 ${pushed.slice(0, 12)}`);
  });

  it("收尾核对重试用完还没跑成：当成核对失败，停在 waiting:pm", async () => {
    const { graph, wReview, sha } = await startReview();
    await reportTurn(wReview, report({ summary: "可以合", verdict: "PASS", sha }));
    const verify = enqueued.find((a) => a.type === "review.verify")!;
    enqueued.length = 0;
    ledger.onActionFailed(verify, "git ls-remote 失败：Could not resolve host");
    expect(stateOf(graphNow(graph.id).nodes[1]!)).toBe("waiting:pm");
    expect(pmTexts()[0]).toContain("收尾核对没跑成：git ls-remote 失败：Could not resolve host");
  });

  const createGraph = (steps: unknown[]) =>
    ledger.hubCall(lin.sessionId, "graph.create", { specJson: JSON.stringify({ title: "审查", goal: "只查不修", steps }) }).data.graph;

  it("审查步骤找不到被审分支（没有上一步、多路合流、base 写 main）：建图、改图直接拒绝，不降级成普通 Worker", () => {
    const solo = { key: "review", title: "独立审查", brief: "审查 hub/target-pr", review: true };
    expect(() => createGraph([solo])).toThrow(/被审分支/);
    expect(() =>
      createGraph([
        { key: "a", title: "A", brief: "做 A", deps: [] },
        { key: "b", title: "B", brief: "做 B", deps: [] },
        { ...solo, deps: ["a", "b"] },
      ]),
    ).toThrow(/被审分支/);
    expect(() => createGraph([{ key: "impl", title: "实现", brief: "做" }, { ...solo, base: "main" }])).toThrow(/被审分支/);
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM workers")).toEqual({ n: 0 });

    const graph = createGraph([{ key: "impl", title: "实现" }]);
    expect(() =>
      ledger.hubCall(lin.sessionId, "graph.patch", { graphId: graph.id, specJson: JSON.stringify({ addSteps: [{ ...solo, deps: [] }] }) }),
    ).toThrow(/被审分支/);
  });

  it("补建的单步审查图：base 写被审分支，审查目录 detached 在它上面、不挂分支；汇报不写验证提交就停下", async () => {
    git(repoDir, "checkout", "-b", "hub/target-pr");
    writeFileSync(join(repoDir, "a.ts"), "export const a = 9;\n");
    git(repoDir, "commit", "-am", "target");
    git(repoDir, "push", "origin", "hub/target-pr");
    const sha = git(repoDir, "rev-parse", "HEAD");
    git(repoDir, "checkout", "main");

    const graph = createGraph([{ key: "review", title: "独立审查", brief: "审查 hub/target-pr", review: true, base: "hub/target-pr" }]);
    const w = graph.nodes[0]!.activeWorkerId!;
    await runWorktreeCreate(w);
    const row = workerRow(w);
    expect(row.branch).toBeNull();
    expect(parseReviewTarget(row.review_json)).toEqual({ branch: "hub/target-pr", snapshot: { sha, local: sha, remote: { name: "origin", sha }, pr: null } });
    expect(git(row.worktree_path, "rev-parse", "HEAD")).toBe(sha);
    enqueued.length = 0;

    await reportTurn(w, report({ summary: "可以合", verdict: "PASS" }));
    expect(stateOf(graphNow(graph.id).nodes[0]!)).toBe("waiting:pm");
    expect(enqueued.some((a) => a.type === "review.verify")).toBe(false);
    expect(pmTexts()[0]).toContain("“验证提交”写的是 （没写）");
  });

  it("上一步在主文件夹里干活：审查步骤不开工，停在 waiting:pm 并写明找不到被审分支", async () => {
    const graph = createGraph([
      { key: "impl", title: "实现" },
      { key: "review", title: "独立审查", brief: "重点看边界", review: true },
    ]);
    const wImpl = ledger.hubCall(lin.sessionId, "worker.start", { node: "impl", graphId: graph.id, task: "修好翻页", noWorktree: true }).data.worker.id;
    enqueued.length = 0;
    await reportTurn(wImpl, report({ summary: "修好了" }));
    const g = graphNow(graph.id);
    expect(g.nodes.map(stateOf)).toEqual(["done", "waiting:pm"]);
    expect(g.nodes[1]!.workerIds).toEqual([]);
    expect(pmTexts().some((t) => t.includes("找不到被审分支"))).toBe(true);
  });

  it("审查步骤用 --no-worktree 派活直接拒绝", async () => {
    const { graph, wReview, sha } = await startReview();
    await reportTurn(wReview, report({ status: "有问题", summary: "游标越界", verdict: "FAIL", sha }));
    expect(() => ledger.hubCall(lin.sessionId, "worker.start", { node: "review", graphId: graph.id, noWorktree: true })).toThrow(/审查/);
    expect(workerRow(wReview).status).toBe("open");
  });

  it("验证提交写成行内代码、带句号也认；步骤产物记下结论和验证的提交号", async () => {
    const { graph, wReview, sha } = await startReview();
    await reportTurn(wReview, report({ summary: "可以合", verdict: "PASS", sha: `\`${sha.slice(0, 8)}\`。` }));
    await runVerify();
    const node = graphNow(graph.id).nodes[1]!;
    expect(stateOf(node)).toBe("done");
    expect(node.artifact).toMatchObject({ reviewVerdict: "PASS", verifiedCommit: sha.slice(0, 8) });
    expect(ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).text).toContain(`审查 PASS，验证提交 ${sha.slice(0, 8)}`);
  });

  it("审查结论文件写进“文件”栏：核对通过后挂到步骤上，标了 confirm 的审查步骤的检查点卡和总助拍板卡都带它", async () => {
    const { graph, wReview, sha } = await startReview({ confirm: true });
    const verdictPath = join(workerRow(wReview).worktree_path, "verdict.md");
    writeFileSync(verdictPath, "# 审查结论\nPASS\n");
    await reportTurn(wReview, report({ summary: "可以合", verdict: "PASS", sha, files: `\n- [审查结论](${verdictPath})` }));
    expect(stateOf(graphNow(graph.id).nodes[1]!)).toBe("running");
    await runVerify();
    const node = graphNow(graph.id).nodes[1]!;
    expect(stateOf(node)).toBe("waiting:pm");
    expect(node.artifact).toMatchObject({ reviewVerdict: "PASS", verifiedCommit: sha });
    expect(node.artifact?.deliverables?.map((d) => [d.label, d.mime])).toEqual([["审查结论", "text/markdown"]]);
    const { messageId } = ledger.hubCall(lin.sessionId, "ask", { graphId: graph.id, node: node.key, text: "采纳审查结论吗？" }).data;
    expect(askOf(ledger.getMessage(messageId)!)?.deliverables?.map((d) => d.label)).toEqual(["审查结论"]);
    expect(pendingDecisionsOf(ledger.snapshot())[0]!.deliverables?.map((d) => d.label)).toEqual(["审查结论"]);
  });

  it("判 FAIL 后项目经理在审查后面加修复步骤：修复步骤接手实现的 worktree 和分支，不接审查目录", async () => {
    const { graph, wReview, impl, sha } = await startReview();
    await reportTurn(wReview, report({ status: "有问题", summary: "游标越界", verdict: "FAIL", sha, questions: "复现见上" }));
    ledger.hubCall(lin.sessionId, "worker.end", { workerId: wReview });
    ledger.hubCall(lin.sessionId, "graph.done", { graphId: graph.id, nodeKey: "review" });
    const g = graphNow(graph.id);
    const docs = workerRow(g.nodes[2]!.activeWorkerId!);
    expect(docs.worktree_path).toBe(impl.worktree_path);
    expect(docs.branch).toBe(impl.branch);
    expect(docs.review_json).toBeNull();
  });

  it("审查正常完成判 FAIL 写状态=做完了：停在 waiting:pm 并标 review_failed，正文缺陷直接交棒给后续修复步骤", async () => {
    const { graph, wReview, sha } = await startReview();
    const slimFailReport = [
      "发现 1 个阻塞缺陷：",
      "- `a.ts:1` 游标翻页在最后一页重复返回上一条。",
      "",
      REPORT_START,
      "状态: 做完了",
      "摘要: 审查发现 1 个阻塞缺陷",
      "结论: FAIL",
      `验证提交: ${sha}`,
      REPORT_END,
    ].join("\n");
    await reportTurn(wReview, slimFailReport);
    const g = graphNow(graph.id);
    expect(g.nodes.map(stateOf)).toEqual(["done", "waiting:pm", "pending"]);
    expect(g.nodes[1]!.waitReason).toBe("review_failed");
    expect(pmTexts()[0]).toContain(`Worker #${wReview}：审查判 FAIL`);

    // 放行审查后，下游步骤首消息直接收到审查正文（不再依赖旧“交棒:”栏）
    ledger.hubCall(lin.sessionId, "graph.done", { graphId: graph.id, nodeKey: "review" });
    const docsWorkerId = graphNow(graph.id).nodes[2]!.activeWorkerId!;
    const firstDocsMsg = db.get<{ text: string }>(
      "SELECT text FROM messages WHERE conversation_id = ? ORDER BY id LIMIT 1",
      sessionOf(docsWorkerId).conversation_id,
    )!.text;
    expect(firstDocsMsg).toContain("`a.ts:1` 游标翻页在最后一页重复返回上一条。");
  });

  it("审查因环境/分支异常无法完成时写状态=有问题且省略结论：按汇报有问题停下，不误报缺少结论", async () => {
    const { graph, wReview } = await startReview();
    const blockedReview = [
      "无法运行测试环境，缺少本地依赖。",
      "",
      REPORT_START,
      "状态: 有问题",
      "摘要: 环境损坏无法完成审查",
      "问题: 请确认是否补装依赖后重审",
      REPORT_END,
    ].join("\n");
    await reportTurn(wReview, blockedReview);
    const g = graphNow(graph.id);
    expect(g.nodes.map(stateOf)).toEqual(["done", "waiting:pm", "pending"]);
    expect(g.nodes[1]!.waitReason).toBe("flagged");
    expect(pmTexts()[0]).toContain(`Worker #${wReview}：汇报有问题`);
    expect(pmTexts()[0]).not.toContain("审查没写“结论”");
  });

  it("build 扇出并行 accept + review（accept 字母序在前）时：review 不误杀同 worktree 的兄弟 accept Worker，换人重派 review 也不伤兄弟", async () => {
    const graph = createGraph([
      { key: "build", title: "实现", brief: "完成功能开发", deps: [] },
      { key: "accept", title: "真实浏览验收", brief: "跑浏览器验收", deps: ["build"] },
      { key: "review", title: "独立审查", brief: "静态代码审查", review: true, vendor: "codex", deps: ["build"] },
    ]);
    const wBuild = graph.nodes.find((n) => n.key === "build")!.activeWorkerId!;
    await runWorktreeCreate(wBuild);
    const buildRow = workerRow(wBuild);
    writeFileSync(join(buildRow.worktree_path, "a.ts"), "export const a = 11;\n");
    git(buildRow.worktree_path, "commit", "-am", "build feature");
    git(buildRow.worktree_path, "push", "origin", buildRow.branch!);
    const sha = git(buildRow.worktree_path, "rev-parse", "HEAD");

    await reportTurn(wBuild, report({ summary: "功能已实现" }));

    const afterBuild = graphNow(graph.id);
    const acceptNode = afterBuild.nodes.find((n) => n.key === "accept")!;
    const reviewNode = afterBuild.nodes.find((n) => n.key === "review")!;
    expect(stateOf(acceptNode)).toBe("running");
    expect(stateOf(reviewNode)).toBe("running");
    const wAccept = acceptNode.activeWorkerId!;
    const wReview = reviewNode.activeWorkerId!;

    expect(workerRow(wAccept)).toMatchObject({
      status: "open",
      worktree_path: buildRow.worktree_path,
      branch: buildRow.branch,
      review_json: null,
    });
    expect(workerRow(wReview)).toMatchObject({
      status: "open",
      branch: null,
    });
    expect(workerRow(wReview).worktree_path).not.toBe(buildRow.worktree_path);

    await runWorktreeSync(wAccept);
    await runWorktreeCreate(wReview);
    const acceptFirstMsg = db.get<{ id: number }>(
      "SELECT id FROM messages WHERE conversation_id = ? ORDER BY id LIMIT 1",
      sessionOf(wAccept).conversation_id,
    )!;
    expect(ledger.waitsForFirstTurn(sessionOf(wAccept).id, acceptFirstMsg.id)).toBe(false);

    const wReview2 = ledger.hubCall(lin.sessionId, "worker.start", {
      graphId: graph.id,
      node: "review",
      task: "换人继续审",
    }).data.worker.id;
    expect(workerRow(wReview).status).toBe("ended");
    expect(workerRow(wAccept).status).toBe("open");
    expect(stateOf(graphNow(graph.id).nodes.find((n) => n.key === "accept")!)).toBe("running");

    await runWorktreeCreate(wReview2);
    await reportTurn(wAccept, report({ summary: "真实浏览验收通过" }));
    await reportTurn(wReview2, report({ summary: "审查通过", verdict: "PASS", sha }));
    await runVerify();
    expect(graphNow(graph.id).nodes.map(stateOf)).toEqual(["done", "done", "done"]);
  });

  it("反向顺序（review 先启动、verify 后启动）且上游遗留未收工祖先 Worker 时：只收工上游遗留祖先，并行两步正常并发开工", async () => {
    const graph = createGraph([
      { key: "build", title: "实现", brief: "完成功能开发", deps: [] },
      { key: "review", title: "独立审查", brief: "静态代码审查", review: true, vendor: "codex", deps: ["build"] },
      { key: "verify", title: "验收回归", brief: "在原 worktree 上跑验收", deps: ["build"] },
    ]);
    const wBuild1 = graph.nodes.find((n) => n.key === "build")!.activeWorkerId!;
    await runWorktreeCreate(wBuild1);
    const buildRow = workerRow(wBuild1);
    const wBuild2 = ledger.hubCall(lin.sessionId, "worker.start", {
      graphId: graph.id,
      node: "build",
      task: "继续完成开发",
    }).data.worker.id;
    createSessionStore(db).update(sessionOf(wBuild1).id, { status: "ended", pid: null });
    await runWorktreeSync(wBuild2);
    writeFileSync(join(buildRow.worktree_path, "a.ts"), "export const a = 22;\n");
    git(buildRow.worktree_path, "commit", "-am", "build v2");
    git(buildRow.worktree_path, "push", "origin", buildRow.branch!);
    const sha = git(buildRow.worktree_path, "rev-parse", "HEAD");
    db.run("UPDATE workers SET status = 'open' WHERE id = ?", wBuild1);

    await reportTurn(wBuild2, report({ summary: "开发完成" }));

    const afterBuild = graphNow(graph.id);
    const wReview = afterBuild.nodes.find((n) => n.key === "review")!.activeWorkerId!;
    const wVerify = afterBuild.nodes.find((n) => n.key === "verify")!.activeWorkerId!;
    expect(workerRow(wBuild1).status).toBe("ended");
    expect(workerRow(wBuild2).status).toBe("ended");
    expect(workerRow(wReview).status).toBe("open");
    expect(workerRow(wVerify)).toMatchObject({
      status: "open",
      worktree_path: buildRow.worktree_path,
      branch: buildRow.branch,
    });

    await runWorktreeCreate(wReview);
    await runWorktreeSync(wVerify);
    const verifyFirstMsg = db.get<{ id: number }>(
      "SELECT id FROM messages WHERE conversation_id = ? ORDER BY id LIMIT 1",
      sessionOf(wVerify).conversation_id,
    )!;
    expect(ledger.waitsForFirstTurn(sessionOf(wVerify).id, verifyFirstMsg.id)).toBe(false);
    await reportTurn(wReview, report({ summary: "审查通过", verdict: "PASS", sha }));
    await runVerify();
    expect(workerRow(wVerify).status).toBe("open");
    await reportTurn(wVerify, report({ summary: "验收通过" }));
    expect(graphNow(graph.id).nodes.map(stateOf)).toEqual(["done", "done", "done"]);
  });

  it("accept 已接手 worktree 在跑时通过 graph.patch 动态补并行 review（自动派活与手动 worker.start）：绝不误杀在跑的 accept Worker", async () => {
    const graph = createGraph([
      { key: "build", title: "实现", brief: "完成开发", deps: [] },
      { key: "accept", title: "真实浏览验收", brief: "正在验收", deps: ["build"] },
    ]);
    const wBuild = graph.nodes.find((n) => n.key === "build")!.activeWorkerId!;
    await runWorktreeCreate(wBuild);
    const buildRow = workerRow(wBuild);
    writeFileSync(join(buildRow.worktree_path, "a.ts"), "export const a = 33;\n");
    git(buildRow.worktree_path, "commit", "-am", "build for patch");
    git(buildRow.worktree_path, "push", "origin", buildRow.branch!);
    const sha = git(buildRow.worktree_path, "rev-parse", "HEAD");
    await reportTurn(wBuild, report({ summary: "实现完成" }));

    const wAccept = graphNow(graph.id).nodes.find((n) => n.key === "accept")!.activeWorkerId!;
    await runWorktreeSync(wAccept);
    expect(workerRow(wAccept)).toMatchObject({ status: "open", worktree_path: buildRow.worktree_path });

    ledger.hubCall(lin.sessionId, "graph.patch", {
      graphId: graph.id,
      specJson: JSON.stringify({
        addSteps: [
          { key: "review-auto", title: "自动补审", brief: "核查代码", review: true, vendor: "codex", deps: ["build"] },
          { key: "review-manual", title: "手动补审", review: true, vendor: "codex", deps: ["build"] },
        ],
      }),
    });

    const afterPatch = graphNow(graph.id);
    const wRevAuto = afterPatch.nodes.find((n) => n.key === "review-auto")!.activeWorkerId!;
    expect(stateOf(afterPatch.nodes.find((n) => n.key === "accept")!)).toBe("running");
    expect(workerRow(wAccept).status).toBe("open");
    expect(workerRow(wRevAuto).status).toBe("open");
    expect(stateOf(afterPatch.nodes.find((n) => n.key === "review-manual")!)).toBe("waiting:pm");

    const wRevManual = ledger.hubCall(lin.sessionId, "worker.start", {
      graphId: graph.id,
      node: "review-manual",
      task: "手动拉起补审",
    }).data.worker.id;
    expect(workerRow(wAccept).status).toBe("open");
    expect(workerRow(wRevManual).status).toBe("open");

    await runWorktreeCreate(wRevAuto);
    await runWorktreeCreate(wRevManual);
    await reportTurn(wAccept, report({ summary: "验收完成" }));
    await reportTurn(wRevAuto, report({ summary: "自动补审通过", verdict: "PASS", sha }));
    await runVerify();
    await reportTurn(wRevManual, report({ summary: "手动补审通过", verdict: "PASS", sha }));
    await runVerify();
    expect(graphNow(graph.id).nodes.map(stateOf)).toEqual(["done", "done", "done", "done"]);
  });

  it("双重守卫各自独立生效：既不收工无 active_worker_id 绑定的非祖先兄弟 open Worker，也不收工回退重开正在跑的上游祖先 active Worker", async () => {
    const gSibling = createGraph([
      { key: "build", title: "实现", brief: "完成开发", deps: [] },
      { key: "accept", title: "验收", brief: "跑验收", deps: ["build"] },
    ]);
    const wBuildA = gSibling.nodes.find((n) => n.key === "build")!.activeWorkerId!;
    await runWorktreeCreate(wBuildA);
    const buildRowA = workerRow(wBuildA);
    writeFileSync(join(buildRowA.worktree_path, "a.ts"), "export const a = 44;\n");
    git(buildRowA.worktree_path, "commit", "-am", "build sibling guard");
    git(buildRowA.worktree_path, "push", "origin", buildRowA.branch!);
    await reportTurn(wBuildA, report({ summary: "实现完成" }));

    const wAccept = graphNow(gSibling.id).nodes.find((n) => n.key === "accept")!.activeWorkerId!;
    await runWorktreeSync(wAccept);
    db.run("UPDATE task_graph_steps SET status = 'waiting', waiting_for = 'pm', active_worker_id = NULL WHERE graph_id = ? AND node_key = 'accept'", gSibling.id);
    ledger.hubCall(lin.sessionId, "graph.patch", {
      graphId: gSibling.id,
      specJson: JSON.stringify({
        addSteps: [{ key: "review", title: "补审", brief: "只查不修", review: true, vendor: "codex", deps: ["build"] }],
      }),
    });
    expect(workerRow(wAccept).status).toBe("open");

    const { graph: gReopen, wReview, impl, sha } = await startReview();
    await reportTurn(wReview, report({ status: "有问题", summary: "需返工", verdict: "FAIL", sha }));
    ledger.hubCall(lin.sessionId, "worker.end", { workerId: wReview });

    const wBuildReopened = ledger.hubCall(lin.sessionId, "worker.start", {
      graphId: gReopen.id,
      node: "impl",
      task: "回退修补实现",
    }).data.worker.id;
    await runWorktreeSync(wBuildReopened);
    expect(workerRow(wBuildReopened)).toMatchObject({ status: "open", worktree_path: impl.worktree_path });
    expect(stateOf(graphNow(gReopen.id).nodes[0]!)).toBe("running");

    const wReviewRetry = ledger.hubCall(lin.sessionId, "worker.start", {
      graphId: gReopen.id,
      node: "review",
      task: "重审",
    }).data.worker.id;
    expect(workerRow(wBuildReopened).status).toBe("open");
    expect(stateOf(graphNow(gReopen.id).nodes[0]!)).toBe("running");
    expect(graphNow(gReopen.id).nodes[0]!.activeWorkerId).toBe(wBuildReopened);
    expect(workerRow(wReviewRetry).status).toBe("open");
  });

  it("build 与 accept 共用 worktree 后在同步前依次重开 build 和 accept：accept 分配独立 fork 目录不产生双向等待，detached review 照常工作", async () => {
    const graph = createGraph([
      { key: "build", title: "实现", brief: "完成开发", deps: [] },
      { key: "accept", title: "验收", brief: "跑验收", deps: ["build"] },
      { key: "review", title: "独立审查", brief: "静态代码审查", review: true, vendor: "codex", deps: ["build"] },
    ]);
    const wBuild1 = graph.nodes.find((n) => n.key === "build")!.activeWorkerId!;
    await runWorktreeCreate(wBuild1);
    const buildRow = workerRow(wBuild1);
    writeFileSync(join(buildRow.worktree_path, "a.ts"), "export const a = 55;\n");
    git(buildRow.worktree_path, "commit", "-am", "build v1");
    git(buildRow.worktree_path, "push", "origin", buildRow.branch!);
    const sha1 = git(buildRow.worktree_path, "rev-parse", "HEAD");
    await reportTurn(wBuild1, report({ summary: "初版完成" }));

    const wAccept1 = graphNow(graph.id).nodes.find((n) => n.key === "accept")!.activeWorkerId!;
    const wReview1 = graphNow(graph.id).nodes.find((n) => n.key === "review")!.activeWorkerId!;
    await runWorktreeSync(wAccept1);
    await runWorktreeCreate(wReview1);
    expect(workerRow(wAccept1).worktree_path).toBe(buildRow.worktree_path);

    ledger.hubCall(lin.sessionId, "worker.end", { workerId: wAccept1 });
    ledger.hubCall(lin.sessionId, "worker.end", { workerId: wReview1 });
    createSessionStore(db).update(sessionOf(wAccept1).id, { status: "ended", pid: null });
    createSessionStore(db).update(sessionOf(wReview1).id, { status: "ended", pid: null });
    expect(stateOf(graphNow(graph.id).nodes.find((n) => n.key === "accept")!)).toBe("waiting:pm");

    const wBuild2 = ledger.hubCall(lin.sessionId, "worker.start", {
      graphId: graph.id,
      node: "build",
      task: "重开上游补修",
    }).data.worker.id;
    const wAccept2 = ledger.hubCall(lin.sessionId, "worker.start", {
      graphId: graph.id,
      node: "accept",
      task: "重开下游验收",
    }).data.worker.id;
    const wReview2 = ledger.hubCall(lin.sessionId, "worker.start", {
      graphId: graph.id,
      node: "review",
      task: "重开独立审查",
    }).data.worker.id;

    expect(workerRow(wBuild2)).toMatchObject({ status: "open", worktree_path: buildRow.worktree_path, branch: buildRow.branch });
    expect(workerRow(wAccept2).status).toBe("open");
    expect(workerRow(wAccept2).worktree_path).not.toBe(buildRow.worktree_path);
    expect(workerRow(wAccept2).branch).not.toBe(buildRow.branch);
    expect(workerRow(wReview2)).toMatchObject({ status: "open", branch: null });
    expect(workerRow(wReview2).worktree_path).not.toBe(buildRow.worktree_path);

    expect(ledger.getWorktreeSyncTask(wBuild2)).toMatchObject({ kind: "sync", worktreePath: buildRow.worktree_path });
    await runWorktreeSync(wBuild2);
    await runWorktreeCreate(wAccept2);
    await runWorktreeCreate(wReview2);

    const firstMsgId = (wid: WorkerId) =>
      db.get<{ id: number }>("SELECT id FROM messages WHERE conversation_id = ? ORDER BY id LIMIT 1", sessionOf(wid).conversation_id)!.id;
    expect(ledger.waitsForFirstTurn(sessionOf(wBuild2).id, firstMsgId(wBuild2))).toBe(false);
    expect(ledger.waitsForFirstTurn(sessionOf(wAccept2).id, firstMsgId(wAccept2))).toBe(false);
    expect(ledger.waitsForFirstTurn(sessionOf(wReview2).id, firstMsgId(wReview2))).toBe(false);
    expect(git(workerRow(wAccept2).worktree_path, "rev-parse", "HEAD")).toBe(sha1);

    const g2 = createGraph([
      { key: "build", title: "实现", brief: "完成开发", deps: [] },
      { key: "accept", title: "验收", brief: "跑验收", deps: ["build"] },
    ]);
    const wB1 = g2.nodes.find((n) => n.key === "build")!.activeWorkerId!;
    await runWorktreeCreate(wB1);
    const b1Row = workerRow(wB1);
    writeFileSync(join(b1Row.worktree_path, "a.ts"), "export const a = 66;\n");
    git(b1Row.worktree_path, "commit", "-am", "g2 v1");
    git(b1Row.worktree_path, "push", "origin", b1Row.branch!);
    await reportTurn(wB1, report({ summary: "初版完成" }));

    const wA1 = graphNow(g2.id).nodes.find((n) => n.key === "accept")!.activeWorkerId!;
    expect(workerRow(wA1).base_commit).toBeNull();
    ledger.hubCall(lin.sessionId, "worker.end", { workerId: wA1 });
    createSessionStore(db).update(sessionOf(wA1).id, { status: "ended", pid: null });

    const wB2 = ledger.hubCall(lin.sessionId, "worker.start", { graphId: g2.id, node: "build", task: "继续修" }).data.worker.id;
    const wA2 = ledger.hubCall(lin.sessionId, "worker.start", { graphId: g2.id, node: "accept", task: "重派验收" }).data.worker.id;
    expect(workerRow(wA2).worktree_path).not.toBe(b1Row.worktree_path);
    expect(ledger.getWorktreeSyncTask(wB2)).toMatchObject({ kind: "sync", worktreePath: b1Row.worktree_path });

    await runWorktreeSync(wB2);
    writeFileSync(join(b1Row.worktree_path, "a.ts"), "export const a = 77;\n");
    git(b1Row.worktree_path, "commit", "-am", "g2 v2");
    git(b1Row.worktree_path, "push", "origin", b1Row.branch!);
    const sha2 = git(b1Row.worktree_path, "rev-parse", "HEAD");
    await reportTurn(wB2, report({ summary: "补修完成" }));
    createSessionStore(db).update(sessionOf(wB2).id, { status: "ended", pid: null });

    await runWorktreeCreate(wA2);
    expect(git(workerRow(wA2).worktree_path, "rev-parse", "HEAD")).toBe(sha2);
    expect(ledger.waitsForFirstTurn(sessionOf(wA2).id, firstMsgId(wA2))).toBe(false);
  });
});
