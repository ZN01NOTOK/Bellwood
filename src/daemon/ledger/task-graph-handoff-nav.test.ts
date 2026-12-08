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
import { collectUpstreamToolNav, isNavigationNoiseCommand } from "./task-graphs/upstream.ts";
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

  it("filters navigation noise commands and aggregates top reads and deduplicated commands", () => {
    expect(isNavigationNoiseCommand("ls")).toBe(true);
    expect(isNavigationNoiseCommand("ls -la src")).toBe(true);
    expect(isNavigationNoiseCommand("pwd")).toBe(true);
    expect(isNavigationNoiseCommand("git status")).toBe(true);
    expect(isNavigationNoiseCommand("git status --short")).toBe(true);
    expect(isNavigationNoiseCommand("hub status")).toBe(true);
    expect(isNavigationNoiseCommand("hub checklist set a b")).toBe(true);
    expect(isNavigationNoiseCommand("git diff HEAD~1")).toBe(false);
    expect(isNavigationNoiseCommand("ls && run-tests")).toBe(false);
    expect(isNavigationNoiseCommand("cargo test")).toBe(false);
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
      commands: [
        { cmd: "run-build", status: "unconfirmed", durationSec: 1.5 },
        { cmd: "run-tests unit", status: "done", durationSec: 4 },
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
    expect(enrichedRev1).toContain("`run-build` (unconfirmed, 1.5s)；`run-tests unit` (done, 4s)");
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
    expect(enrichedFix).toContain("`run-lint` (done, 2s)");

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
    expect(text).toContain("`python3 check.py` (done, 0.5s)");
    expect(JSON.parse(taskMessageRow(step2Id).meta!)).toMatchObject({ navEnriched: true });
  });
});
