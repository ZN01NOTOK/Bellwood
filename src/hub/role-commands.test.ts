import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ENV_HUB_SOCK,
  ENV_HUB_TOKEN,
  HUB_EXIT,
  checkWorkerRoleName,
  checkWorkerRoleSummary,
  type FeishuOpenId,
  type SessionId,
  type SessionTokens,
} from "../shared/index.ts";
import { resolveHubPaths } from "../shared/paths.ts";
import { startAgentApi, type RunningAgentApi } from "../daemon/agent-api/server.ts";
import { createSessionTokens } from "../daemon/agent-api/tokens.ts";
import { createLedger, type SqliteLedger } from "../daemon/ledger/index.ts";
import type { Db } from "../daemon/store/index.ts";
import { openTestDb } from "../daemon/store/test-helpers.ts";
import { runHub, type HubIo } from "./cli.ts";

const VALID_ROLE_MEMORY = "- [rule] 先读规范再下结论。\n- [index] 审查清单见 checklist.md。\n";

describe("hub role, --role, task graph step role, and permissions", () => {
  let root: string;
  let projADir: string;
  let projBDir: string;
  let db: Db;
  let ledger: SqliteLedger;
  let tokens: SessionTokens;
  let api: RunningAgentApi;
  let nowMs: number;
  let pmASessionId: SessionId;
  let pmBSessionId: SessionId;
  let projectAId: number;
  let pmAId: number;

  beforeEach(async () => {
    root = mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "bw-role-hub-"));
    projADir = join(root, "proj-a");
    projBDir = join(root, "proj-b");
    const dataHome = join(root, "data");
    mkdirSync(dataHome, { recursive: true });
    mkdirSync(projADir, { recursive: true });
    mkdirSync(projBDir, { recursive: true });
    nowMs = Date.UTC(2026, 4, 15, 10, 0, 0);

    db = openTestDb();
    ledger = createLedger(db, {
      dataHome,
      pmHomeRoot: join(dataHome, "pms"),
      personasDir: join(dataHome, "personas"),
      launchDir: join(dataHome, "state", "launch"),
      userHome: root,
      now: () => nowMs,
      osSandboxed: () => true,
      readonlyKernelSandboxed: () => true,
    });
    tokens = createSessionTokens();
    const sock = process.platform === "win32" ? resolveHubPaths({}, dataHome).hubSock : join(dataHome, "run", "hub.sock");
    api = await startAgentApi({
      ledger,
      tokens,
      runDir: join(dataHome, "run"),
      hubSock: sock,
      probeWorkspace: async () => ({ kind: "ok", isRepoWithCommit: false, hasUncommittedChanges: false }),
    });

    const a = ledger.createPm({ name: "PM-A", persona: "", folder: projADir, vendor: "claude" });
    const b = ledger.createPm({ name: "PM-B", persona: "", folder: projBDir, vendor: "claude" });
    pmAId = a.pm.id;
    projectAId = a.project!.id;
    pmASessionId = db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE pm_id = ? ORDER BY id DESC LIMIT 1", a.pm.id)!.id;
    pmBSessionId = db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE pm_id = ? ORDER BY id DESC LIMIT 1", b.pm.id)!.id;
  });

  afterEach(async () => {
    await api?.close();
    ledger?.close();
    db?.close();
    rmSync(root, { recursive: true, force: true });
  });

  async function callHub(sessionId: SessionId, argv: string[], stdinText?: string) {
    let stdout = "";
    let stderr = "";
    const env: Record<string, string | undefined> = {
      [ENV_HUB_TOKEN]: tokens.issue(sessionId),
      [ENV_HUB_SOCK]: api.socketPath,
      HOME: root,
    };
    const io: HubIo = {
      argv,
      env,
      cwd: projADir,
      stdin: () => Readable.from(stdinText === undefined ? [] : [Buffer.from(stdinText, "utf8")]),
      stdout: { write: (chunk: string) => void (stdout += chunk) },
      stderr: { write: (chunk: string) => void (stderr += chunk) },
    };
    const code = await runHub(io);
    return { code, stdout, stderr };
  }

  it("supports PM role set/list/show/remove, idempotency, env key-only visibility, and cross-project isolation", async () => {
    const set1 = await callHub(
      pmASessionId,
      ["role", "set", "审查", "--summary", "独立代码审查", "--reason", "建立审查角色", "--stdin"],
      VALID_ROLE_MEMORY,
    );
    expect(set1.code, set1.stderr).toBe(HUB_EXIT.ok);
    expect(set1.stdout).toContain("审查");
    expect(set1.stdout).toContain("r1");

    // Idempotent repeat leaves revision unchanged.
    const setRepeat = await callHub(
      pmASessionId,
      ["role", "set", "审查", "--summary", "独立代码审查", "--reason", "无变化重复", "--stdin"],
      VALID_ROLE_MEMORY,
    );
    expect(setRepeat.code, setRepeat.stderr).toBe(HUB_EXIT.ok);
    expect(setRepeat.stdout).toContain("没有变化");
    expect(setRepeat.stdout).toContain("r1");

    const role = ledger.getWorkerRole(projectAId, "审查");
    ledger.putMemoryFile({ kind: "role", roleId: role.id }, "checklist.md", "# Checklist\n");
    ledger.setMemoryEnv({ kind: "role", roleId: role.id }, [
      { key: "REVIEW_TOKEN", value: "super-secret-value-999" },
      { key: "GIT_AUTHOR_EMAIL", value: "reviewer@example.test" },
    ]);

    const listA = await callHub(pmASessionId, ["role", "list"]);
    expect(listA.code, listA.stderr).toBe(HUB_EXIT.ok);
    expect(listA.stdout).toContain("审查（独立代码审查）");
    expect(listA.stdout).toContain("r1");

    const showA = await callHub(pmASessionId, ["role", "show", "审查"]);
    expect(showA.code, showA.stderr).toBe(HUB_EXIT.ok);
    expect(showA.stdout).toContain("独立代码审查");
    expect(showA.stdout).toContain("先读规范再下结论");
    expect(showA.stdout).toContain("checklist.md");
    expect(showA.stdout).toContain("REVIEW_TOKEN");
    expect(showA.stdout).toContain("GIT_AUTHOR_EMAIL");
    expect(showA.stdout).not.toContain("super-secret-value-999");
    expect(showA.stdout).not.toContain("reviewer@example.test");

    // Another PM cannot see or mutate Project A's roles.
    const listB = await callHub(pmBSessionId, ["role", "list"]);
    expect(listB.code, listB.stderr).toBe(HUB_EXIT.ok);
    expect(listB.stdout).not.toContain("审查");

    const showB = await callHub(pmBSessionId, ["role", "show", "审查"]);
    expect(showB.code).toBe(HUB_EXIT.rejected);

    const removeB = await callHub(pmBSessionId, ["role", "remove", "审查", "--reason", "越权删除"]);
    expect(removeB.code).toBe(HUB_EXIT.rejected);
    expect(ledger.listWorkerRoles(projectAId)).toHaveLength(1);

    // Rejects non-compliant memory text via agentMemoryWriteVerdict.
    const badMem = await callHub(
      pmASessionId,
      ["role", "set", "审查", "--reason", "未打标签", "--stdin"],
      "- 一条没打标签的自由文本\n",
    );
    expect(badMem.code).toBe(HUB_EXIT.rejected);

    const removeA = await callHub(pmASessionId, ["role", "remove", "审查", "--reason", "不再需要"]);
    expect(removeA.code, removeA.stderr).toBe(HUB_EXIT.ok);
    expect(ledger.listWorkerRoles(projectAId)).toHaveLength(0);
  });

  it("enforces CLI validation errors matching shared checkWorkerRoleName and checkWorkerRoleSummary", async () => {
    const badName = await callHub(
      pmASessionId,
      ["role", "set", "审查（A）", "--summary", "简介", "--reason", "测试", "--stdin"],
      VALID_ROLE_MEMORY,
    );
    expect(badName.code).toBe(HUB_EXIT.usage);
    expect(badName.stderr).toContain(checkWorkerRoleName("审查（A）")!);

    const badDash = await callHub(
      pmASessionId,
      ["role", "set", "--summary", "简介", "--reason", "测试", "--stdin", "--", "-bad"],
      VALID_ROLE_MEMORY,
    );
    expect(badDash.code).toBe(HUB_EXIT.usage);
    expect(badDash.stderr).toContain(checkWorkerRoleName("-bad")!);

    const badSummary = await callHub(
      pmASessionId,
      ["role", "set", "审查", "--summary", "带（括号）简介", "--reason", "测试", "--stdin"],
      VALID_ROLE_MEMORY,
    );
    expect(badSummary.code).toBe(HUB_EXIT.usage);
    expect(badSummary.stderr).toContain(checkWorkerRoleSummary("带（括号）简介")!);
  });

  it("enforces full permission table across Worker, side_chat, and Feishu guest turns", async () => {
    ledger.setWorkerRole({ kind: "user" }, projectAId, "审查", {
      summary: "代码审查",
      text: VALID_ROLE_MEMORY,
      reason: "init",
    });

    // Dispatch a role Worker and verify task Worker is refused on all role.* commands.
    const started = await callHub(
      pmASessionId,
      ["worker", "start", "--title", "审 PR", "--role", "审查", "--no-worktree", "--stdin"],
      "审查本次改动。",
    );
    expect(started.code, started.stderr).toBe(HUB_EXIT.ok);
    const workerRow = db.get<{ id: number; worker_conversation_id: number }>("SELECT id, worker_conversation_id FROM workers ORDER BY id DESC LIMIT 1")!;
    const workerSession = db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE conversation_id = ?", workerRow.worker_conversation_id)!;
    const beforeChanges = db.get<{ c: number }>("SELECT count(*) AS c FROM worker_role_changes")!.c;

    for (const [argv, stdin] of [
      [["role", "list"], undefined],
      [["role", "show", "审查"], undefined],
      [["role", "set", "审查", "--reason", "worker越权", "--stdin"], VALID_ROLE_MEMORY],
      [["role", "remove", "审查", "--reason", "worker越权"], undefined],
    ] as const) {
      const res = await callHub(workerSession.id, [...argv], stdin);
      expect(res.code, argv.join(" ")).toBe(HUB_EXIT.rejected);
    }
    expect(db.get<{ c: number }>("SELECT count(*) AS c FROM worker_role_changes")!.c).toBe(beforeChanges);

    // Side chat can read (list/show) but cannot mutate (set/remove).
    const sideChat = ledger.startSideChat({ pmId: pmAId, clientId: "sc-role-1", title: "侧聊" });
    const scSession = db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE conversation_id = ?", sideChat.conversationId)!;

    expect((await callHub(scSession.id, ["role", "list"])).code).toBe(HUB_EXIT.ok);
    expect((await callHub(scSession.id, ["role", "show", "审查"])).code).toBe(HUB_EXIT.ok);
    expect((await callHub(scSession.id, ["role", "set", "审查", "--reason", "侧聊越权", "--stdin"], VALID_ROLE_MEMORY)).code).toBe(HUB_EXIT.rejected);
    expect((await callHub(scSession.id, ["role", "remove", "审查", "--reason", "侧聊越权"])).code).toBe(HUB_EXIT.rejected);

    // Feishu guest turn (even collaborator) can read role.list/role.show, cannot write role.set/role.remove/memory.set.
    const pmConvId = db.get<{ conversation_id: number }>("SELECT conversation_id FROM projects WHERE id = ?", projectAId)!.conversation_id;
    db.run(
      `INSERT INTO messages (conversation_id, session_id, sender, kind, text, meta, dedupe_key, status, created_at, updated_at)
       VALUES (?, ?, 'user', 'chat', '帮我改角色', ?, 'feishu-guest-turn', 'processing', ?, ?)`,
      pmConvId,
      pmASessionId,
      JSON.stringify({
        origin: {
          kind: "feishu",
          openId: "ou_guest1" as FeishuOpenId,
          name: "访客甲",
          role: "guest",
          mode: "shared",
          guestTier: "collaborator",
          context: [],
        },
      }),
      nowMs,
      nowMs,
    );

    expect((await callHub(pmASessionId, ["role", "list"])).code).toBe(HUB_EXIT.ok);
    expect((await callHub(pmASessionId, ["role", "show", "审查"])).code).toBe(HUB_EXIT.ok);
    expect((await callHub(pmASessionId, ["role", "set", "审查", "--reason", "访客改", "--stdin"], VALID_ROLE_MEMORY)).code).toBe(HUB_EXIT.rejected);
    expect((await callHub(pmASessionId, ["role", "remove", "审查", "--reason", "访客删"])).code).toBe(HUB_EXIT.rejected);
    expect((await callHub(pmASessionId, ["memory", "set", "--reason", "访客改记忆", "--stdin"], "- [rule] x\n")).code).toBe(HUB_EXIT.rejected);
  });

  it("pins role revision on worker start --role, filters worker list --role, and prints role in worker show and role show", async () => {
    ledger.setWorkerRole({ kind: "user" }, projectAId, "审查", { summary: "独立审查", text: VALID_ROLE_MEMORY, reason: "init" });
    ledger.setWorkerRole({ kind: "user" }, projectAId, "测试", { summary: "回归测试", text: "- [rule] 先写失败测试。\n", reason: "init" });

    const unknown = await callHub(
      pmASessionId,
      ["worker", "start", "--title", "未知角色", "--role", "不存在", "--no-worktree", "--stdin"],
      "干活",
    );
    expect(unknown.code).toBe(HUB_EXIT.rejected);
    expect(unknown.stderr).toContain("审查");
    expect(unknown.stderr).toContain("测试");

    const w1 = await callHub(
      pmASessionId,
      ["worker", "start", "--title", "审前端", "--role", "审查", "--group", "界面改版", "--no-worktree", "--stdin"],
      "审查前端",
    );
    expect(w1.code, w1.stderr).toBe(HUB_EXIT.ok);
    expect(w1.stdout).toContain("角色：审查 r1");

    const w2 = await callHub(
      pmASessionId,
      ["worker", "start", "--title", "普通任务", "--no-worktree", "--stdin"],
      "无角色任务",
    );
    expect(w2.code, w2.stderr).toBe(HUB_EXIT.ok);

    // Edit role after dispatch: existing Worker stays pinned at r1.
    await callHub(
      pmASessionId,
      ["role", "set", "审查", "--reason", "升级规则", "--stdin"],
      "- [rule] 先读规范再下结论。\n- [rule] 检查边界条件。\n",
    );
    const w3 = await callHub(
      pmASessionId,
      ["worker", "start", "--title", "审后端", "--role", "审查", "--no-worktree", "--stdin"],
      "审查后端",
    );
    expect(w3.code, w3.stderr).toBe(HUB_EXIT.ok);
    expect(w3.stdout).toContain("角色：审查 r2");

    const listFiltered = await callHub(pmASessionId, ["worker", "list", "--role", "审查"]);
    expect(listFiltered.code, listFiltered.stderr).toBe(HUB_EXIT.ok);
    expect(listFiltered.stdout).toContain("审前端");
    expect(listFiltered.stdout).toContain("事项：界面改版");
    expect(listFiltered.stdout.split("\n").find((line) => line.includes("审后端"))).not.toContain("事项");
    expect((await callHub(pmBSessionId, ["worker", "list"])).stdout).not.toContain("界面改版");
    expect(listFiltered.stdout).toContain("角色：审查 r1");
    expect(listFiltered.stdout).toContain("审后端");
    expect(listFiltered.stdout).toContain("角色：审查 r2");
    expect(listFiltered.stdout).not.toContain("普通任务");

    const w1Id = db.get<{ id: number }>("SELECT id FROM workers WHERE title = '审前端'")!.id;
    const showW1 = await callHub(pmASessionId, ["worker", "show", String(w1Id)]);
    expect(showW1.code, showW1.stderr).toBe(HUB_EXIT.ok);
    expect(showW1.stdout).toContain("角色：审查 r1");
    expect(showW1.stdout).toContain("事项：界面改版");

    // Simulate a report message on w1 so hub role show prints the report state.
    const pmConvId = db.get<{ conversation_id: number }>("SELECT conversation_id FROM projects WHERE id = ?", projectAId)!.conversation_id;
    db.run(
      `INSERT INTO messages (conversation_id, worker_id, sender, kind, text, meta, dedupe_key, status, created_at, updated_at)
       VALUES (?, ?, 'system', 'worker', '报告', ?, 'report-w1', 'replied', ?, ?)`,
      pmConvId,
      w1Id,
      JSON.stringify({ event: "report", status: "做完了" }),
      nowMs,
      nowMs,
    );

    const roleShow = await callHub(pmASessionId, ["role", "show", "审查"]);
    expect(roleShow.code, roleShow.stderr).toBe(HUB_EXIT.ok);
    expect(roleShow.stdout).toContain(`#${w1Id}`);
    expect(roleShow.stdout).toContain("做完了");
  });

  it("supports task graph step role on create, patch, auto-dispatch, and fails cleanly when role is archived before dispatch", async () => {
    ledger.setWorkerRole({ kind: "user" }, projectAId, "审查", { summary: "独立审查", text: VALID_ROLE_MEMORY, reason: "init" });
    ledger.setWorkerRole({ kind: "user" }, projectAId, "实现", { summary: "写代码", text: "- [rule] 写测试。\n", reason: "init" });

    const created = await callHub(
      pmASessionId,
      ["graph", "create", "--title", "带角色的图", "--stdin"],
      JSON.stringify({
        goal: "完成实现并审查",
        steps: [
          { key: "impl", title: "实现功能", brief: "实现核心逻辑", role: "实现" },
          { key: "rev", title: "审查功能", brief: "按规范审查", role: "审查" },
        ],
      }),
    );
    expect(created.code, created.stderr).toBe(HUB_EXIT.ok);
    expect(created.stdout).toContain("角色 实现");
    expect(created.stdout).toContain("角色 审查");

    // Auto-dispatched step 1 pinned role_id & role_revision.
    const implWorker = db.get<{ id: number; role_id: number | null; role_revision: number | null }>(
      `SELECT w.id, wra.role_id, wra.role_revision
         FROM workers w LEFT JOIN worker_role_assignments wra ON wra.worker_id = w.id
        WHERE w.title = '实现功能'`,
    )!;
    const implRole = ledger.getWorkerRole(projectAId, "实现");
    expect(implWorker.role_id).toBe(implRole.id);
    expect(implWorker.role_revision).toBe(1);

    // Patch can update step 2 role and set/clear it cleanly.
    const patchClear = await callHub(
      pmASessionId,
      ["graph", "patch", "--stdin"],
      JSON.stringify({ updateSteps: [{ key: "rev", role: null }] }),
    );
    expect(patchClear.code, patchClear.stderr).toBe(HUB_EXIT.ok);
    expect(
      db.get<{ role: string | null }>(
        "SELECT sr.role FROM task_graph_steps s LEFT JOIN task_graph_step_roles sr ON sr.step_id = s.id WHERE s.node_key = 'rev'",
      )?.role,
    ).toBeNull();

    const patchRestore = await callHub(
      pmASessionId,
      ["graph", "patch", "--stdin"],
      JSON.stringify({ updateSteps: [{ key: "rev", role: "审查" }] }),
    );
    expect(patchRestore.code, patchRestore.stderr).toBe(HUB_EXIT.ok);
    expect(
      db.get<{ role: string | null }>(
        "SELECT sr.role FROM task_graph_steps s LEFT JOIN task_graph_step_roles sr ON sr.step_id = s.id WHERE s.node_key = 'rev'",
      )?.role,
    ).toBe("审查");

    // Archive role 审查 before step 2 becomes ready -> completing step 1 causes step 2 dispatch to fail cleanly to waiting_pm.
    await callHub(pmASessionId, ["role", "remove", "审查", "--reason", "归档测试"]);
    await callHub(pmASessionId, ["worker", "end", String(implWorker.id)]);
    const done = await callHub(pmASessionId, ["graph", "done", "impl"]);
    expect(done.code, done.stderr).toBe(HUB_EXIT.ok);
    expect(done.stdout).toContain("自动开工未成功");
    expect(done.stdout).toContain("实现");

    const revStep = db.get<{ status: string; waiting_for: string | null }>(
      "SELECT status, waiting_for FROM task_graph_steps WHERE node_key = 'rev'",
    )!;
    expect(revStep.status).toBe("waiting");
    expect(revStep.waiting_for).toBe("pm");
  });

  it("prints objective scorecard and bare baseline in hub role list/show without middle dots", async () => {
    await callHub(
      pmASessionId,
      ["role", "set", "实现", "--summary", "写代码", "--reason", "初始化", "--stdin"],
      VALID_ROLE_MEMORY,
    );
    await callHub(
      pmASessionId,
      ["role", "set", "实现", "--reason", "升级到 r2", "--stdin"],
      `${VALID_ROLE_MEMORY}- [rule] 跑单测\n`,
    );
    const w1 = await callHub(pmASessionId, ["worker", "start", "--title", "任务一", "--role", "实现", "--no-worktree", "--stdin"], "做一");
    expect(w1.code, w1.stderr).toBe(HUB_EXIT.ok);
    await callHub(pmASessionId, ["worker", "start", "--title", "裸任务", "--no-worktree", "--stdin"], "裸派任务");

    const listOut = await callHub(pmASessionId, ["role", "list"]);
    expect(listOut.code, listOut.stderr).toBe(HUB_EXIT.ok);
    expect(listOut.stdout).toContain("7天 1 / 14天 1");
    expect(listOut.stdout).toContain("修订 1 次");
    expect(listOut.stdout).toContain("同项目无角色裸派基线（14天）");
    expect(listOut.stdout).toContain("问题 0%（0/1）");
    expect(listOut.stdout).not.toMatch(/\bproblem\b/i);
    expect(listOut.stdout).not.toContain("\u00b7");

    // Verify hub role list performs a single scorecard worker scan instead of scanning twice.
    let scorecardWorkerScans = 0;
    const origAll = db.all.bind(db);
    db.all = ((sql, ...params) => {
      if (sql.includes("FROM workers w") && sql.includes("worker_role_assignments")) {
        scorecardWorkerScans++;
      }
      return origAll(sql, ...params);
    }) as Db["all"];
    try {
      const singleScanList = await callHub(pmASessionId, ["role", "list"]);
      expect(singleScanList.code, singleScanList.stderr).toBe(HUB_EXIT.ok);
      expect(scorecardWorkerScans).toBe(1);
    } finally {
      db.all = origAll;
    }

    const showOut = await callHub(pmASessionId, ["role", "show", "实现"]);
    expect(showOut.code, showOut.stderr).toBe(HUB_EXIT.ok);
    expect(showOut.stdout).toContain("--- 客观成绩单（近 14 天） ---");
    expect(showOut.stdout).toContain("首轮通过率：暂无样本");
    expect(showOut.stdout).toContain("下游审查判 FAIL（作为被审交付）");
    expect(showOut.stdout).toContain("下游审查判 FAIL（自身作为审查步）");
    expect(showOut.stdout).toContain("问题：0%（0/1）");
    expect(showOut.stdout).not.toMatch(/\bproblem\b/i);
    expect(showOut.stdout).toContain("同项目无角色裸派基线（14天）");
    expect(showOut.stdout).not.toContain("\u00b7");
  });

  it("appends a 1-line gentle reminder on bare dispatch at most once per PM session per day (both with roles and 0-role threshold)", async () => {
    // Project B starts with 0 roles: dispatches 1 & 2 stay silent, dispatch 3 crosses threshold (3 in 7d), dispatch 4 suppressed same day.
    const b1 = await callHub(pmBSessionId, ["worker", "start", "--title", "裸1", "--no-worktree", "--stdin"], "任务 1");
    expect(b1.code, b1.stderr).toBe(HUB_EXIT.ok);
    expect(b1.stdout).not.toContain("role set");
    expect(b1.stdout).not.toContain("本次未挂角色");

    const b2 = await callHub(pmBSessionId, ["worker", "start", "--title", "裸2", "--no-worktree", "--stdin"], "任务 2");
    expect(b2.code, b2.stderr).toBe(HUB_EXIT.ok);
    expect(b2.stdout).not.toContain("role set");

    const b3 = await callHub(pmBSessionId, ["worker", "start", "--title", "裸3", "--no-worktree", "--stdin"], "任务 3");
    expect(b3.code, b3.stderr).toBe(HUB_EXIT.ok);
    expect(b3.stdout).toContain("近 7 天裸派 3 个 Worker；反复出现的同类活可用 `hub role set` 沉淀规矩");

    // 4th bare dispatch same session same day: suppressed.
    const b4 = await callHub(pmBSessionId, ["worker", "start", "--title", "裸4", "--no-worktree", "--stdin"], "任务 4");
    expect(b4.code, b4.stderr).toBe(HUB_EXIT.ok);
    expect(b4.stdout).not.toContain("role set");

    // Project A has active roles: roled dispatch stays silent and does not consume daily quota; first bare dispatch reminds once per day.
    await callHub(pmASessionId, ["role", "set", "实现", "--summary", "实现", "--reason", "建角色", "--stdin"], VALID_ROLE_MEMORY);
    await callHub(pmASessionId, ["role", "set", "审查", "--summary", "审查", "--reason", "建角色", "--stdin"], VALID_ROLE_MEMORY);

    const aRoled = await callHub(pmASessionId, ["worker", "start", "--title", "挂角色", "--role", "实现", "--no-worktree", "--stdin"], "有角色");
    expect(aRoled.code, aRoled.stderr).toBe(HUB_EXIT.ok);
    expect(aRoled.stdout).not.toContain("本次未挂角色");

    const aBare1 = await callHub(pmASessionId, ["worker", "start", "--title", "裸派1", "--no-worktree", "--stdin"], "未挂角色 1");
    expect(aBare1.code, aBare1.stderr).toBe(HUB_EXIT.ok);
    expect(aBare1.stdout).toContain("本次未挂角色；可用：实现、审查");

    // Same session same day: graph.create dispatching a bare step is also suppressed because daily quota is shared.
    const aGraphSameDay = await callHub(
      pmASessionId,
      ["graph", "create", "--stdin"],
      JSON.stringify({ title: "同日图", steps: [{ key: "s1", title: "步1", brief: "无角色步骤" }] }),
    );
    expect(aGraphSameDay.code, aGraphSameDay.stderr).toBe(HUB_EXIT.ok);
    expect(aGraphSameDay.stdout).not.toContain("本次未挂角色");

    // Advance to next local day -> graph.create bare dispatch reminds again once.
    nowMs += 24 * 60 * 60 * 1000;
    const aGraphNextDay = await callHub(
      pmASessionId,
      ["graph", "create", "--stdin"],
      JSON.stringify({ title: "次日图", steps: [{ key: "s1", title: "步1", brief: "无角色步骤" }] }),
    );
    expect(aGraphNextDay.code, aGraphNextDay.stderr).toBe(HUB_EXIT.ok);
    expect(aGraphNextDay.stdout).toContain("本次未挂角色；可用：实现、审查");

    // Same session next day 2nd bare dispatch: suppressed again.
    const aBareNextDay2 = await callHub(pmASessionId, ["worker", "start", "--title", "次日裸2", "--no-worktree", "--stdin"], "未挂角色 2");
    expect(aBareNextDay2.code, aBareNextDay2.stderr).toBe(HUB_EXIT.ok);
    expect(aBareNextDay2.stdout).not.toContain("本次未挂角色");
  });
});
