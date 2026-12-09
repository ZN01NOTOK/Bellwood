import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionRow, AnyActionRow } from "../../shared/actions.ts";
import type { ConversationId, MessageId, PmId, SessionId, WorkerId } from "../../shared/domain.ts";
import { HANDOFF_NAV_HEADING } from "../../shared/handoff-nav.ts";
import { REVIEW_CHECKLIST } from "../../shared/review.ts";
import { workerSetupLogPath } from "../../shared/paths.ts";
import { REPORT_END, REPORT_START } from "../../shared/worker.ts";
import { addWorktree, probeHandoffGitNav, remoteBranchHead, resolveBranchTip, resolveCommit, syncWorktreeBranch } from "../git/index.ts";
import {
  createReviewObserver,
  createReviewVerifyHandler,
  createSessionSendHandler,
  createWorktreeCreateHandler,
  createWorktreeSyncHandler,
} from "../handlers.ts";
import { createSessionStore, migrate, type Db } from "../store/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { createResolveFolder } from "./files.ts";
import { createLedger, type SqliteLedger } from "./index.ts";
import { collectUpstreamToolNav } from "./task-graphs/upstream.ts";
import { taskDedupeKey } from "./workers/text.ts";

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv, stdio: ["ignore", "pipe", "pipe"] }).trim();

function report(fields: { body?: string; summary: string; verdict?: string; sha?: string }): string {
  const lines = [
    ...(fields.body ? [fields.body, ""] : []),
    REPORT_START,
    "状态: 做完了",
    `摘要: ${fields.summary}`,
    ...(fields.verdict !== undefined ? [`结论: ${fields.verdict}`] : []),
    ...(fields.sha !== undefined ? [`验证提交: ${fields.sha}`] : []),
    REPORT_END,
  ];
  return lines.join("\n");
}

function l2PrefixOf(text: string): string {
  const idx = text.indexOf("【系统：交棒】");
  return idx >= 0 ? text.slice(0, idx) : text;
}

describe("task graph handoff nav async injection, re-review baseline, and L2 prefix stability", () => {
  let db: Db;
  let root: string;
  let repoDir: string;
  let dataHome: string;
  let now: number;
  let ledger: SqliteLedger;
  let enqueued: AnyActionRow[];
  let pm: { pmId: PmId; conversationId: ConversationId; sessionId: SessionId };

  const observeReview = createReviewObserver({
    resolveCommit: (f, r) => resolveCommit(f, r),
    remoteBranchHead: (r, b, name) => remoteBranchHead(r, b, name),
    probePr: async () => null,
  });

  beforeEach(() => {
    now = 1_720_000_000_000;
    enqueued = [];
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-hub-nav-e2e-")));
    dataHome = join(root, "data");
    repoDir = join(root, "repo");
    for (const d of ["pm-home", "worktrees", "state/launch", "state/logs/setup"]) {
      mkdirSync(join(dataHome, d), { recursive: true });
    }
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, "init", "-b", "main");
    writeFileSync(join(repoDir, "README.md"), "base\n");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-m", "initial");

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
    ledger.onActionEnqueued((action) => enqueued.push(action));
    const created = ledger.createPm({ name: "PM", persona: "PM", folder: repoDir });
    pm = { pmId: created.pm.id, conversationId: created.conversation.id, sessionId: created.sessionId };
  });

  afterEach(() => {
    ledger?.close();
    db?.close();
    rmSync(root, { recursive: true, force: true });
  });

  function workerRow(workerId: WorkerId) {
    return db.get<{ id: number; branch: string | null; worktree_path: string | null; base_commit: string | null }>(
      "SELECT id, branch, worktree_path, base_commit FROM workers WHERE id = ?",
      workerId,
    )!;
  }

  function workerSessionId(workerId: WorkerId): SessionId {
    return db.get<{ id: SessionId }>("SELECT id FROM agent_sessions WHERE worker_id = ? ORDER BY id DESC LIMIT 1", workerId)!.id;
  }

  function taskMessageRow(workerId: WorkerId): { id: MessageId; text: string; meta: string | null } {
    return db.get<{ id: MessageId; text: string; meta: string | null }>(
      "SELECT id, text, meta FROM messages WHERE dedupe_key = ?",
      taskDedupeKey(workerId),
    )!;
  }

  async function runWorktreePrep(): Promise<void> {
    const createHandler = createWorktreeCreateHandler({
      ledger,
      resolveTip: resolveBranchTip,
      probePr: async () => null,
      addWorktree,
      setup: { start: () => false },
      setupLogPath: (wid) => workerSetupLogPath(join(dataHome, "setup-logs"), wid),
    });
    const syncHandler = createWorktreeSyncHandler({
      ledger,
      syncWorktree: syncWorktreeBranch,
    });
    const pending = enqueued.splice(0);
    for (const a of pending) {
      if (a.type === "worktree.create") await createHandler(a as ActionRow<"worktree.create">);
      else if (a.type === "worktree.sync") await syncHandler(a as ActionRow<"worktree.sync">);
      else if (a.type === "review.verify") {
        await createReviewVerifyHandler({ ledger, observeReview })(a as ActionRow<"review.verify">);
      }
    }
  }

  async function deliverFirstMessage(
    workerId: WorkerId,
    opts: { probe?: typeof probeHandoffGitNav; markDelivered?: boolean } = {},
  ): Promise<{ sentTexts: string[]; probeCalls: number }> {
    const sessionId = workerSessionId(workerId);
    const msg = taskMessageRow(workerId);
    const sentTexts: string[] = [];
    let probeCalls = 0;
    const probeImpl = opts.probe ?? probeHandoffGitNav;
    const handler = createSessionSendHandler({
      driver: {
        start: async () => {},
        send: async (_sid, input) => {
          sentTexts.push(input.text);
          if (opts.markDelivered !== false) {
            db.run("UPDATE messages SET status = 'delivered' WHERE id = ?", msg.id);
          }
          return { kind: "written" };
        },
        end: async () => {},
      },
      ledger,
      sessions: createSessionStore(db),
      tokens: { revoke: () => {} },
      probeHandoffGitNav: async (repoFolder, src, options) => {
        probeCalls += 1;
        return probeImpl(repoFolder, src, options);
      },
    });
    const action: ActionRow<"session.send"> = {
      id: 1,
      type: "session.send",
      dedupeKey: `send:${msg.id}`,
      params: { sessionId, messageId: msg.id, source: "user" },
      status: "pending",
      attempts: 0,
      nextAttemptAt: now,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
    const res = await handler(action);
    expect(res.kind).toBe(opts.markDelivered === false ? "later" : "done");
    return { sentTexts, probeCalls };
  }

  async function recordToolsAndReport(
    workerId: WorkerId,
    opts: {
      reads?: string[];
      commands?: Array<{ cmd: string; durationMs?: number; done?: boolean }>;
      reply: string;
    },
  ): Promise<void> {
    const sid = workerSessionId(workerId);
    const msg = taskMessageRow(workerId);
    const cwd = db.get<{ cwd: string }>("SELECT cwd FROM agent_sessions WHERE id = ?", sid)!.cwd;
    createSessionStore(db).update(sid, { status: "running", pid: 40_000 + workerId });
    ledger.applyDriverEvent(sid, { type: "session.started", resumed: false, model: null, tools: [], at: ++now });
    ledger.applyDriverEvent(sid, { type: "message.delivered", messageIds: [msg.id], at: ++now });
    ledger.applyDriverEvent(sid, { type: "message.processing", messageIds: [msg.id], at: ++now });
    let idx = 0;
    for (const rel of opts.reads ?? []) {
      idx += 1;
      const tid = `read-${workerId}-${idx}`;
      ledger.applyDriverEvent(sid, {
        type: "agent.tool",
        uuid: tid,
        toolUseId: tid,
        name: "Read",
        input: { file_path: join(cwd, rel) },
        at: now,
      });
      now += 100;
      ledger.applyDriverEvent(sid, { type: "agent.tool_result", toolUseIds: [tid], at: now });
    }
    for (const c of opts.commands ?? []) {
      idx += 1;
      const tid = `cmd-${workerId}-${idx}`;
      ledger.applyDriverEvent(sid, {
        type: "agent.tool",
        uuid: tid,
        toolUseId: tid,
        name: "Bash",
        input: { command: c.cmd },
        at: now,
      });
      now += c.durationMs ?? 2_000;
      if (c.done !== false) {
        ledger.applyDriverEvent(sid, { type: "agent.tool_result", toolUseIds: [tid], at: now });
      }
    }
    ledger.applyDriverEvent(sid, { type: "agent.text", uuid: `reply-${workerId}`, text: opts.reply, at: ++now });
    ledger.applyDriverEvent(sid, {
      type: "turn.ended",
      ok: true,
      interrupted: false,
      messageIds: [msg.id],
      durationMs: 10,
      at: ++now,
    });
    await ledger.settleDriverEvents();
    createSessionStore(db).update(sid, { status: "ended", pid: null });
  }

  it("ignores upstream shell commands and omits handoff nav when neither git nor topReads has content", async () => {
    const plainDir = join(root, "cmd-only-project");
    mkdirSync(plainDir, { recursive: true });
    const createdPm = ledger.createPm({ name: "Cmd PM", persona: "Cmd PM", folder: plainDir });
    const plainSessionId = createdPm.sessionId;

    const created = ledger.hubCall(plainSessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "Command-only graph",
        goal: "Ensure shell commands never emit handoff nav",
        steps: [
          { key: "step1", title: "Step 1", brief: "Run commands only" },
          { key: "step2", title: "Step 2", brief: "Follow up", deps: ["step1"] },
        ],
      }),
    });
    const graphId = (created.data as { graph: { id: number } }).graph.id;
    const step1Id = (ledger.hubCall(plainSessionId, "graph.show", { graphId }).data as { graph: { nodes: Array<{ key: string; activeWorkerId: WorkerId }> } })
      .graph.nodes.find((n) => n.key === "step1")!.activeWorkerId;
    await recordToolsAndReport(step1Id, {
      commands: [
        { cmd: "run-tests unit", durationMs: 2_000 },
        { cmd: "run-build", durationMs: 1_500, done: false },
      ],
      reply: report({ summary: "Commands finished" }),
    });

    expect(collectUpstreamToolNav(db, step1Id)).toBeNull();

    const step2Id = (ledger.hubCall(plainSessionId, "graph.show", { graphId }).data as { graph: { nodes: Array<{ key: string; activeWorkerId: WorkerId }> } })
      .graph.nodes.find((n) => n.key === "step2")!.activeWorkerId;
    const delivered = await deliverFirstMessage(step2Id);
    const text = delivered.sentTexts[0]!;
    expect(text).not.toContain(HANDOFF_NAV_HEADING);
    expect(text).not.toContain("run-tests");
    expect(text).not.toContain("run-build");
    expect(JSON.parse(taskMessageRow(step2Id).meta!)).toMatchObject({ navEnriched: true });
  });

  it("injects nav on initial review, keeps L2 prefix identical, is idempotent, and uses since_last_review on re-review", async () => {
    const goal = "Implement feature X cleanly across all steps.";
    const created = ledger.hubCall(pm.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "Nav flow",
        goal,
        steps: [
          { key: "impl", title: "Implement", brief: "Write a.ts" },
          { key: "review1", title: "Review 1", brief: "Review impl", review: true, deps: ["impl"] },
        ],
      }),
    });
    const graphId = (created.data as { graph: { id: number } }).graph.id;
    await runWorktreePrep();

    const implId = (ledger.hubCall(pm.sessionId, "graph.show", { graphId }).data as { graph: { nodes: Array<{ key: string; activeWorkerId: WorkerId }> } })
      .graph.nodes.find((n) => n.key === "impl")!.activeWorkerId;
    const impl = workerRow(implId);
    writeFileSync(join(impl.worktree_path!, "a.ts"), "export const a = 1;\nexport const b = 2;\n");
    git(impl.worktree_path!, "add", "a.ts");
    git(impl.worktree_path!, "commit", "-m", "add a.ts");
    const c1 = git(impl.worktree_path!, "rev-parse", "HEAD");
    writeFileSync(join(impl.worktree_path!, "scratch.txt"), "uncommitted\n");

    await recordToolsAndReport(implId, {
      reads: ["src/hot.ts", "src/hot.ts", "src/hot.ts", "src/second.ts"],
      commands: [
        { cmd: "ls -la", durationMs: 100 },
        { cmd: "pwd", durationMs: 100 },
        { cmd: "git status", durationMs: 100 },
        { cmd: "hub status", durationMs: 100 },
        { cmd: "hub checklist done 1", durationMs: 100 },
        { cmd: "run-tests unit", durationMs: 3_000 },
        { cmd: "run-tests unit", durationMs: 4_000 },
        { cmd: "run-build", durationMs: 1_500, done: false },
      ],
      reply: report({ body: "Implemented a.ts.", summary: "Implemented a.ts" }),
    });
    await runWorktreePrep();

    expect(collectUpstreamToolNav(db, implId)).toEqual({
      topReads: [
        { path: "src/hot.ts", count: 3 },
        { path: "src/second.ts", count: 1 },
      ],
    });

    const rev1Id = (ledger.hubCall(pm.sessionId, "graph.show", { graphId }).data as { graph: { nodes: Array<{ key: string; activeWorkerId: WorkerId }> } })
      .graph.nodes.find((n) => n.key === "review1")!.activeWorkerId;

    const beforeRev1Text = taskMessageRow(rev1Id).text;
    const beforeRev1Prefix = l2PrefixOf(beforeRev1Text);
    expect(beforeRev1Prefix).toContain(goal);
    expect(beforeRev1Prefix).toContain(REVIEW_CHECKLIST);

    const firstSend = await deliverFirstMessage(rev1Id, { markDelivered: false });
    expect(firstSend.probeCalls).toBe(1);
    const enrichedRev1 = firstSend.sentTexts[0]!;
    expect(l2PrefixOf(enrichedRev1)).toBe(beforeRev1Prefix);
    expect(enrichedRev1).toContain(HANDOFF_NAV_HEADING);
    expect(enrichedRev1).toContain(`\`${impl.base_commit!.slice(0, 8)}..${c1.slice(0, 8)}\``);
    expect(enrichedRev1).toContain("`a.ts` (+2 -0)");
    expect(enrichedRev1).toContain("未提交变更 1 处");
    expect(enrichedRev1).toContain("`src/hot.ts` (×3)、`src/second.ts` (×1)");
    expect(enrichedRev1).not.toContain("run-build");
    expect(enrichedRev1).not.toContain("run-tests");
    expect(enrichedRev1).not.toContain("git status");
    expect(enrichedRev1).not.toContain("hub checklist");
    expect(enrichedRev1).not.toContain("\u00b7");

    // Idempotency: a retry on the same queued message must NOT re-probe or duplicate nav.
    const meta = JSON.parse(taskMessageRow(rev1Id).meta!) as { navEnriched?: boolean };
    expect(meta.navEnriched).toBe(true);
    expect(ledger.workerHandoffNavTarget!(taskMessageRow(rev1Id).id)).toBeNull();
    const secondSend = await deliverFirstMessage(rev1Id);
    expect(secondSend.probeCalls).toBe(0);
    expect(secondSend.sentTexts[0]).toBe(enrichedRev1);
    expect(secondSend.sentTexts[0]!.split(HANDOFF_NAV_HEADING).length - 1).toBe(1);

    // Review 1 fails on c1 -> PM patches fix + review2.
    await recordToolsAndReport(rev1Id, {
      reads: ["a.ts"],
      commands: [{ cmd: "run-lint", durationMs: 2_000 }],
      reply: report({ body: "Please add b.ts.", summary: "Needs b.ts", verdict: "FAIL", sha: c1 }),
    });
    // Mark review1 done and add fix -> review2.
    ledger.hubCall(pm.sessionId, "graph.done", { graphId, nodeKey: "review1", summary: "Review 1 recorded FAIL" });
    ledger.hubCall(pm.sessionId, "graph.patch", {
      graphId,
      specJson: JSON.stringify({
        addSteps: [
          { key: "fix", title: "Fix", brief: "Add b.ts", deps: ["review1"] },
          { key: "review2", title: "Review 2", brief: "Re-review", review: true, deps: ["fix"] },
        ],
      }),
    });
    // End impl worker so fix can inherit its worktree cleanly.
    const implSession = workerSessionId(implId);
    db.run("UPDATE workers SET status = 'ended' WHERE id = ?", implId);
    db.run("UPDATE agent_sessions SET status = 'ended', pid = NULL WHERE id = ?", implSession);
    await runWorktreePrep();

    const fixId = (ledger.hubCall(pm.sessionId, "graph.show", { graphId }).data as { graph: { nodes: Array<{ key: string; activeWorkerId: WorkerId }> } })
      .graph.nodes.find((n) => n.key === "fix")!.activeWorkerId;
    const fixSend = await deliverFirstMessage(fixId);
    const enrichedFix = fixSend.sentTexts[0]!;
    expect(enrichedFix).toContain(HANDOFF_NAV_HEADING);
    expect(enrichedFix).toContain(`\`${impl.base_commit!.slice(0, 8)}..${c1.slice(0, 8)}\``);
    expect(enrichedFix).toContain("`a.ts` (×1)");
    expect(enrichedFix).not.toContain("run-lint");

    const fix = workerRow(fixId);
    rmSync(join(fix.worktree_path!, "scratch.txt"), { force: true });
    writeFileSync(join(fix.worktree_path!, "b.ts"), "export const fixed = true;\n");
    git(fix.worktree_path!, "add", "b.ts");
    git(fix.worktree_path!, "commit", "-m", "add b.ts");
    const c2 = git(fix.worktree_path!, "rev-parse", "HEAD");

    await recordToolsAndReport(fixId, {
      reads: ["b.ts", "b.ts"],
      commands: [{ cmd: "run-tests b", durationMs: 1_000 }],
      reply: report({ body: "Added b.ts.", summary: "Fixed review1" }),
    });
    await runWorktreePrep();

    const rev2Id = (ledger.hubCall(pm.sessionId, "graph.show", { graphId }).data as { graph: { nodes: Array<{ key: string; activeWorkerId: WorkerId }> } })
      .graph.nodes.find((n) => n.key === "review2")!.activeWorkerId;
    const rev2Send = await deliverFirstMessage(rev2Id);
    const enrichedRev2 = rev2Send.sentTexts[0]!;
    expect(l2PrefixOf(enrichedRev2)).toBe(beforeRev1Prefix);
    expect(enrichedRev2).toContain(`\`${c1.slice(0, 8)}..${c2.slice(0, 8)}\``);
    expect(enrichedRev2).toContain(`自上次审查以来增量，分支基线 \`${impl.base_commit!.slice(0, 8)}\``);
    expect(enrichedRev2).toContain("`b.ts` (+1 -0)");
    expect(enrichedRev2).not.toContain("`a.ts`");
    expect(enrichedRev2).toContain("`b.ts` (×2)");
  });

  it("falls back to branch scope when force-push breaks ancestry from prevVerifiedSha", async () => {
    const created = ledger.hubCall(pm.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "Force-push re-review",
        goal: "Verify force-push fallback",
        steps: [
          { key: "impl", title: "Implement", brief: "Write a.ts" },
          { key: "review1", title: "Review 1", brief: "Review 1", review: true, deps: ["impl"] },
        ],
      }),
    });
    const graphId = (created.data as { graph: { id: number } }).graph.id;
    await runWorktreePrep();

    const implId = (ledger.hubCall(pm.sessionId, "graph.show", { graphId }).data as { graph: { nodes: Array<{ key: string; activeWorkerId: WorkerId }> } })
      .graph.nodes.find((n) => n.key === "impl")!.activeWorkerId;
    const impl = workerRow(implId);
    writeFileSync(join(impl.worktree_path!, "a.ts"), "v1\n");
    git(impl.worktree_path!, "add", "a.ts");
    git(impl.worktree_path!, "commit", "-m", "v1");
    const c1 = git(impl.worktree_path!, "rev-parse", "HEAD");
    await recordToolsAndReport(implId, { reply: report({ summary: "v1" }) });
    await runWorktreePrep();

    const rev1Id = (ledger.hubCall(pm.sessionId, "graph.show", { graphId }).data as { graph: { nodes: Array<{ key: string; activeWorkerId: WorkerId }> } })
      .graph.nodes.find((n) => n.key === "review1")!.activeWorkerId;
    await recordToolsAndReport(rev1Id, { reply: report({ summary: "FAIL v1", verdict: "FAIL", sha: c1 }) });
    ledger.hubCall(pm.sessionId, "graph.done", { graphId, nodeKey: "review1", summary: "FAIL recorded" });
    ledger.hubCall(pm.sessionId, "graph.patch", {
      graphId,
      specJson: JSON.stringify({
        addSteps: [
          { key: "fix", title: "Fix", brief: "Amend", deps: ["review1"] },
          { key: "review2", title: "Review 2", brief: "Re-review", review: true, deps: ["fix"] },
        ],
      }),
    });
    db.run("UPDATE workers SET status = 'ended' WHERE id = ?", implId);
    db.run("UPDATE agent_sessions SET status = 'ended', pid = NULL WHERE id = ?", workerSessionId(implId));
    await runWorktreePrep();

    const fixId = (ledger.hubCall(pm.sessionId, "graph.show", { graphId }).data as { graph: { nodes: Array<{ key: string; activeWorkerId: WorkerId }> } })
      .graph.nodes.find((n) => n.key === "fix")!.activeWorkerId;
    const fix = workerRow(fixId);
    writeFileSync(join(fix.worktree_path!, "a.ts"), "v2-amended\n");
    git(fix.worktree_path!, "add", "a.ts");
    git(fix.worktree_path!, "commit", "--amend", "-m", "v2 amended");
    const c2Amended = git(fix.worktree_path!, "rev-parse", "HEAD");

    await recordToolsAndReport(fixId, { reply: report({ summary: "amended" }) });
    await runWorktreePrep();

    const rev2Id = (ledger.hubCall(pm.sessionId, "graph.show", { graphId }).data as { graph: { nodes: Array<{ key: string; activeWorkerId: WorkerId }> } })
      .graph.nodes.find((n) => n.key === "review2")!.activeWorkerId;
    const rev2Send = await deliverFirstMessage(rev2Id);
    const text = rev2Send.sentTexts[0]!;
    expect(text).toContain(`\`${impl.base_commit!.slice(0, 8)}..${c2Amended.slice(0, 8)}\``);
    expect(text).not.toContain("自上次审查以来增量");
  });

  it("skips git silently in non-git projects and never blocks startup when git probe throws", async () => {
    const plainDir = join(root, "plain-project");
    mkdirSync(plainDir, { recursive: true });
    const createdPm = ledger.createPm({ name: "Plain PM", persona: "Plain PM", folder: plainDir });
    const plainSessionId = createdPm.sessionId;

    const created = ledger.hubCall(plainSessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "Plain graph",
        goal: "Non-git workflow",
        steps: [
          { key: "step1", title: "Step 1", brief: "Analyze" },
          { key: "step2", title: "Step 2", brief: "Follow up", deps: ["step1"] },
        ],
      }),
    });
    const graphId = (created.data as { graph: { id: number } }).graph.id;
    const step1Id = (ledger.hubCall(plainSessionId, "graph.show", { graphId }).data as { graph: { nodes: Array<{ key: string; activeWorkerId: WorkerId }> } })
      .graph.nodes.find((n) => n.key === "step1")!.activeWorkerId;
    await recordToolsAndReport(step1Id, {
      reads: ["notes.md", "notes.md"],
      commands: [{ cmd: "python3 check.py", durationMs: 500 }],
      reply: report({ summary: "Done step 1" }),
    });

    const step2Id = (ledger.hubCall(plainSessionId, "graph.show", { graphId }).data as { graph: { nodes: Array<{ key: string; activeWorkerId: WorkerId }> } })
      .graph.nodes.find((n) => n.key === "step2")!.activeWorkerId;

    const throwingProbe = vi.fn(async () => {
      throw new Error("git boom");
    });
    const delivered = await deliverFirstMessage(step2Id, { probe: throwingProbe });
    const text = delivered.sentTexts[0]!;
    expect(text).toContain(HANDOFF_NAV_HEADING);
    expect(text).not.toContain("变更范围");
    expect(text).toContain("`notes.md` (×2)");
    expect(text).not.toContain("python3 check.py");
    expect(JSON.parse(taskMessageRow(step2Id).meta!)).toMatchObject({ navEnriched: true });
  });

  it("orders earlier verified commits by causal review workerId rather than task_graph_steps.updated_at", async () => {
    const created = ledger.hubCall(pm.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "Causal review ordering",
        goal: "Select latest review commit by workerId, not updated_at",
        steps: [
          { key: "impl", title: "Implement", brief: "Write a.ts" },
          { key: "review1", title: "Review 1", brief: "Review 1", review: true, deps: ["impl"] },
        ],
      }),
    });
    const graphId = (created.data as { graph: { id: number } }).graph.id;
    await runWorktreePrep();

    const implId = (ledger.hubCall(pm.sessionId, "graph.show", { graphId }).data as { graph: { nodes: Array<{ key: string; activeWorkerId: WorkerId }> } })
      .graph.nodes.find((n) => n.key === "impl")!.activeWorkerId;
    const impl = workerRow(implId);
    writeFileSync(join(impl.worktree_path!, "a.ts"), "v1\n");
    git(impl.worktree_path!, "add", "a.ts");
    git(impl.worktree_path!, "commit", "-m", "v1");
    const c1 = git(impl.worktree_path!, "rev-parse", "HEAD");
    await recordToolsAndReport(implId, { reply: report({ summary: "v1" }) });
    await runWorktreePrep();

    const rev1Id = (ledger.hubCall(pm.sessionId, "graph.show", { graphId }).data as { graph: { nodes: Array<{ key: string; activeWorkerId: WorkerId }> } })
      .graph.nodes.find((n) => n.key === "review1")!.activeWorkerId;
    await recordToolsAndReport(rev1Id, { reply: report({ summary: "FAIL c1", verdict: "FAIL", sha: c1 }) });
    ledger.hubCall(pm.sessionId, "graph.done", { graphId, nodeKey: "review1", summary: "review1 FAIL" });
    ledger.hubCall(pm.sessionId, "graph.patch", {
      graphId,
      specJson: JSON.stringify({
        addSteps: [
          { key: "fix1", title: "Fix 1", brief: "Add b.ts", deps: ["review1"] },
          { key: "review2", title: "Review 2", brief: "Review 2", review: true, deps: ["fix1"] },
        ],
      }),
    });
    db.run("UPDATE workers SET status = 'ended' WHERE id = ?", implId);
    db.run("UPDATE agent_sessions SET status = 'ended', pid = NULL WHERE id = ?", workerSessionId(implId));
    await runWorktreePrep();

    const fix1Id = (ledger.hubCall(pm.sessionId, "graph.show", { graphId }).data as { graph: { nodes: Array<{ key: string; activeWorkerId: WorkerId }> } })
      .graph.nodes.find((n) => n.key === "fix1")!.activeWorkerId;
    const fix1 = workerRow(fix1Id);
    writeFileSync(join(fix1.worktree_path!, "b.ts"), "v2\n");
    git(fix1.worktree_path!, "add", "b.ts");
    git(fix1.worktree_path!, "commit", "-m", "v2");
    const c2 = git(fix1.worktree_path!, "rev-parse", "HEAD");
    await recordToolsAndReport(fix1Id, { reply: report({ summary: "v2" }) });
    await runWorktreePrep();

    const rev2Id = (ledger.hubCall(pm.sessionId, "graph.show", { graphId }).data as { graph: { nodes: Array<{ key: string; activeWorkerId: WorkerId }> } })
      .graph.nodes.find((n) => n.key === "review2")!.activeWorkerId;
    await recordToolsAndReport(rev2Id, { reply: report({ summary: "FAIL c2", verdict: "FAIL", sha: c2 }) });
    ledger.hubCall(pm.sessionId, "graph.done", { graphId, nodeKey: "review2", summary: "review2 FAIL" });
    ledger.hubCall(pm.sessionId, "graph.patch", {
      graphId,
      specJson: JSON.stringify({
        addSteps: [
          { key: "fix2", title: "Fix 2", brief: "Add c.ts", deps: ["review2"] },
          { key: "review3", title: "Review 3", brief: "Review 3", review: true, deps: ["fix2"] },
        ],
      }),
    });
    db.run("UPDATE workers SET status = 'ended' WHERE id = ?", fix1Id);
    db.run("UPDATE agent_sessions SET status = 'ended', pid = NULL WHERE id = ?", workerSessionId(fix1Id));
    await runWorktreePrep();

    const fix2Id = (ledger.hubCall(pm.sessionId, "graph.show", { graphId }).data as { graph: { nodes: Array<{ key: string; activeWorkerId: WorkerId }> } })
      .graph.nodes.find((n) => n.key === "fix2")!.activeWorkerId;
    const fix2 = workerRow(fix2Id);
    writeFileSync(join(fix2.worktree_path!, "c.ts"), "v3\n");
    git(fix2.worktree_path!, "add", "c.ts");
    git(fix2.worktree_path!, "commit", "-m", "v3");
    const c3 = git(fix2.worktree_path!, "rev-parse", "HEAD");
    await recordToolsAndReport(fix2Id, { reply: report({ summary: "v3" }) });
    await runWorktreePrep();

    // Simulate a late metadata update on the older review1 step that bumps review1.updated_at above review2.updated_at.
    db.run("UPDATE task_graph_steps SET updated_at = ? WHERE graph_id = ? AND node_key = 'review1'", now + 999_999, graphId);

    const rev3Id = (ledger.hubCall(pm.sessionId, "graph.show", { graphId }).data as { graph: { nodes: Array<{ key: string; activeWorkerId: WorkerId }> } })
      .graph.nodes.find((n) => n.key === "review3")!.activeWorkerId;
    const target = ledger.workerHandoffNavTarget!(taskMessageRow(rev3Id).id);
    expect(target?.sources[0]?.prevVerifiedSha).toBe(c2);

    const rev3Send = await deliverFirstMessage(rev3Id);
    const text = rev3Send.sentTexts[0]!;
    expect(text).toContain(`\`${c2.slice(0, 8)}..${c3.slice(0, 8)}\``);
    expect(text).toContain("`c.ts` (+1 -0)");
    expect(text).not.toContain("`b.ts`");
  });

  it("clears upstream worktreePath, baseCommit, and recordedHead when a single-upstream review step overrides step.base", async () => {
    const mainHead = git(repoDir, "rev-parse", "HEAD");
    git(repoDir, "checkout", "-b", "other-branch");
    writeFileSync(join(repoDir, "other.ts"), "export const other = 1;\n");
    git(repoDir, "add", "other.ts");
    git(repoDir, "commit", "-m", "other branch commit");
    const otherHead = git(repoDir, "rev-parse", "HEAD");
    git(repoDir, "checkout", "main");

    // Case 1: Single-upstream review step with explicit base !== upstream branch.
    const single = ledger.hubCall(pm.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "Single explicit base review",
        goal: "Verify explicit review base clears mismatched upstream worktree",
        steps: [
          { key: "prep", title: "Prep", brief: "Prep work" },
          { key: "revOther", title: "Review Other", brief: "Review other-branch", review: true, base: "other-branch", deps: ["prep"] },
        ],
      }),
    });
    const singleGraphId = (single.data as { graph: { id: number } }).graph.id;
    await runWorktreePrep();

    const prepId = (ledger.hubCall(pm.sessionId, "graph.show", { graphId: singleGraphId }).data as { graph: { nodes: Array<{ key: string; activeWorkerId: WorkerId }> } })
      .graph.nodes.find((n) => n.key === "prep")!.activeWorkerId;
    const prep = workerRow(prepId);
    writeFileSync(join(prep.worktree_path!, "prep.ts"), "export const prep = 1;\n");
    git(prep.worktree_path!, "add", "prep.ts");
    git(prep.worktree_path!, "commit", "-m", "prep commit");
    writeFileSync(join(prep.worktree_path!, "dirty-prep.txt"), "uncommitted\n");
    await recordToolsAndReport(prepId, { reply: report({ summary: "prep done" }) });
    await runWorktreePrep();

    const revOtherId = (ledger.hubCall(pm.sessionId, "graph.show", { graphId: singleGraphId }).data as { graph: { nodes: Array<{ key: string; activeWorkerId: WorkerId }> } })
      .graph.nodes.find((n) => n.key === "revOther")!.activeWorkerId;
    const singleTarget = ledger.workerHandoffNavTarget!(taskMessageRow(revOtherId).id);
    expect(singleTarget?.sources).toHaveLength(1);
    expect(singleTarget?.sources[0]).toMatchObject({
      key: "prep",
      branch: "other-branch",
      worktreePath: null,
      baseCommit: null,
      recordedHead: null,
    });

    const singleSend = await deliverFirstMessage(revOtherId);
    const singleText = singleSend.sentTexts[0]!;
    expect(singleText).toContain(`\`${mainHead.slice(0, 8)}..${otherHead.slice(0, 8)}\``);
    expect(singleText).toContain("`other.ts` (+1 -0)");
    expect(singleText).not.toContain("`prep.ts`");
    expect(singleText).not.toContain("未提交变更");
  });

  it("clears upstream worktreePath, baseCommit, and recordedHead when a multi-upstream review step overrides step.base", async () => {
    const mainHead = git(repoDir, "rev-parse", "HEAD");
    git(repoDir, "checkout", "-b", "other-branch");
    writeFileSync(join(repoDir, "other.ts"), "export const other = 1;\n");
    git(repoDir, "add", "other.ts");
    git(repoDir, "commit", "-m", "other branch commit");
    const otherHead = git(repoDir, "rev-parse", "HEAD");
    git(repoDir, "checkout", "main");

    const multi = ledger.hubCall(pm.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "Multi explicit base review",
        goal: "Verify multi-upstream explicit review base applies consistently",
        steps: [
          { key: "prepA", title: "Prep A", brief: "Prep A" },
          { key: "prepB", title: "Prep B", brief: "Prep B" },
          { key: "revMulti", title: "Review Multi", brief: "Review other-branch", review: true, base: "other-branch", deps: ["prepA", "prepB"] },
        ],
      }),
    });
    const multiGraphId = (multi.data as { graph: { id: number } }).graph.id;
    await runWorktreePrep();

    for (const key of ["prepA", "prepB"] as const) {
      await runWorktreePrep();
      const wid = (ledger.hubCall(pm.sessionId, "graph.show", { graphId: multiGraphId }).data as { graph: { nodes: Array<{ key: string; activeWorkerId: WorkerId }> } })
        .graph.nodes.find((n) => n.key === key)!.activeWorkerId;
      const w = workerRow(wid);
      writeFileSync(join(w.worktree_path!, `${key}.ts`), `export const ${key} = 1;\n`);
      git(w.worktree_path!, "add", `${key}.ts`);
      git(w.worktree_path!, "commit", "-m", `${key} commit`);
      writeFileSync(join(w.worktree_path!, `dirty-${key}.txt`), "uncommitted\n");
      await recordToolsAndReport(wid, { reply: report({ summary: `${key} done` }) });
    }
    await runWorktreePrep();

    const revMultiId = (ledger.hubCall(pm.sessionId, "graph.show", { graphId: multiGraphId }).data as { graph: { nodes: Array<{ key: string; activeWorkerId: WorkerId }> } })
      .graph.nodes.find((n) => n.key === "revMulti")!.activeWorkerId;
    const multiTarget = ledger.workerHandoffNavTarget!(taskMessageRow(revMultiId).id);
    expect(multiTarget?.sources).toHaveLength(2);
    for (const src of multiTarget!.sources) {
      expect(src).toMatchObject({
        branch: "other-branch",
        worktreePath: null,
        baseCommit: null,
        recordedHead: null,
      });
    }

    const multiSend = await deliverFirstMessage(revMultiId);
    const multiText = multiSend.sentTexts[0]!;
    expect(multiText).toContain(`\`${mainHead.slice(0, 8)}..${otherHead.slice(0, 8)}\``);
    expect(multiText).toContain("`other.ts` (+1 -0)");
    expect(multiText).not.toContain("`prepA.ts`");
    expect(multiText).not.toContain("`prepB.ts`");
    expect(multiText).not.toContain("未提交变更");
  });
});
