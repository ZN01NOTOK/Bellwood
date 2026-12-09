import { PM_AGENDA_PREAMBLE_HEADING } from "../../shared/pm-agenda.ts";
import { readyNoticeSubjectOf } from "../../shared/pm-notice.ts";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Change } from "../../shared/api.ts";
import { pendingDecisionsOf } from "../../shared/decisions.ts";
import {
  askOf,
  EMPTY_TOKEN_USAGE,
  isSilentTriggerMessage,
  isTaskGraphReadyToFinish,
  type ConversationId,
  type PmId,
  type ProjectId,
  type SessionId,
} from "../../shared/domain.ts";
import {
  DELIVERY_FILES_MAX,
  DELIVERY_NOTE_MAX_CHARS,
  GRAPH_TEXT_NODE_NOTE_CHARS,
  PM_AGENDA_GRAPHS_MAX,
  PM_AGENDA_STEP_LINES_MAX,
  PM_AGENDA_LABEL_MAX_CHARS,
  MAX_NODE_KEY_CHARS,
  MAX_GRAPH_NODES,
  MAX_ACTIVE_GRAPHS_PER_PROJECT,
  PM_ARCHIVE_RETENTION_MS,
} from "../../shared/limits.ts";
import { TASK_GRAPH_CREATE_JSON_HINT, TASK_GRAPH_PATCH_JSON_HINT } from "../../shared/hub.ts";
import { REPORT_END, REPORT_START, offGraphDoneTail } from "../../shared/worker.ts";
import { openDatabase } from "../store/db.ts";
import type { Db } from "../store/index.ts";
import { migrate } from "../store/migrate.ts";
import { createResolveFolder } from "./files.ts";
import { createLedger, type LedgerOptions, type SqliteLedger } from "./index.ts";
import { taskGraphManualNote } from "../task-graph-skill.ts";

/** 步骤的状态写成一个短串好比较：等人带上等谁（waiting:pm / waiting:user），跳过的写 skipped。 */
function stateOf(graph: { nodes: ReadonlyArray<{ key: string; status: string; waitingFor: string | null; skipped: boolean }> }, key: string): string {
  const n = graph.nodes.find((x) => x.key === key);
  if (n === undefined) return "missing";
  if (n.status === "waiting") return `waiting:${n.waitingFor}`;
  return n.status === "done" && n.skipped ? "skipped" : n.status;
}

let root: string;
let dbFile: string;
let db: Db;
let ledger: SqliteLedger;
let changes: Change[];
let now: number;
let lin: { pmId: PmId; conversationId: ConversationId; sessionId: SessionId; projectId: ProjectId; folder: string };

function options(extra: Partial<LedgerOptions> = {}): LedgerOptions {
  const dataHome = join(root, ".agent-hub");
  return {
    now: () => now,
    pmHomeRoot: join(dataHome, "pm-home"),
    dataHome,
    worktreesDir: join(dataHome, "worktrees"),
    resolveFolder: createResolveFolder({ dataHome, userHome: root }),
    osSandboxed: () => true,
    ...extra,
  };
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-hub-task-graphs-")));
  dbFile = join(root, "hub.sqlite");
  now = 20_000;
  db = openDatabase(dbFile);
  migrate(db);
  ledger = createLedger(db, options());
  changes = [];
  ledger.onChange((c) => changes.push(c));

  const folder = join(root, "work", "app");
  mkdirSync(folder, { recursive: true });
  const a = ledger.createPm({ name: "小林", persona: "" });
  const realFolder = realpathSync.native(folder);
  const proj = ledger.hubCall(a.sessionId, "project.create", { folder: realFolder, name: "导出系统" }).data.project;
  lin = { pmId: a.pm.id, conversationId: a.conversation.id, sessionId: a.sessionId, projectId: proj.id, folder: realFolder };
  changes = [];
});

afterEach(() => {
  ledger.close();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

function finishWorkerTurn(
  workerId: number,
  statusText: "做完了" | "有问题" | "放弃了",
  summary = "已完成",
  commit = "abc1234",
  opts: { deviation?: string; rawText?: string } = {},
) {
  const workerSession = db.get<{ id: number; conversation_id: number }>(
    "SELECT id, conversation_id FROM agent_sessions WHERE worker_id = ? ORDER BY generation DESC LIMIT 1",
    workerId,
  )!;
  const msg = db.get<{ id: number }>(
    "SELECT id FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1",
    workerSession.conversation_id,
  )!;
  ledger.applyDriverEvent(workerSession.id, { type: "message.delivered", messageIds: [msg.id], at: now });
  ledger.applyDriverEvent(workerSession.id, { type: "message.processing", messageIds: [msg.id], at: now });
  ledger.applyDriverEvent(workerSession.id, {
    type: "agent.text",
    uuid: `u-${workerId}-${++now}`,
    text:
      opts.rawText ??
      `本轮说明\n\n${REPORT_START}\n状态: ${statusText}\n摘要: ${summary}\n提交: ${commit}\n测试: vitest 绿\n偏离: ${opts.deviation ?? "无"}\n问题: 无\n${REPORT_END}`,
    at: now,
  });
  ledger.applyDriverEvent(workerSession.id, {
    type: "turn.ended",
    ok: true,
    interrupted: false,
    messageIds: [msg.id],
    durationMs: 50,
    at: now,
  });
}

function liveAgendaSection(): string {
  const { handoverId } = ledger.renewSession(lin.pmId);
  ledger.claimHandover();
  ledger.handoverForked(handoverId, { kind: "native", ref: { forker: "claude", handle: { forkId: "fork-live" } } });
  ledger.handoverWritten(handoverId, { text: "接着做。", usage: { ...EMPTY_TOKEN_USAGE } });
  const next = db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE conversation_id = ? ORDER BY generation DESC LIMIT 1", lin.conversationId)!;
  const preamble = ledger.sessionPreamble(next.id)!;
  const heading = `${PM_AGENDA_PREAMBLE_HEADING}\n\n`;
  const at = preamble.indexOf(heading);
  expect(at).toBeGreaterThanOrEqual(0);
  // 不再接一行任务图手册路径：上一代加载过手册的，正文随“上一个会话加载过的技能”带过来（loaded-skills.ts）
  const section = preamble.slice(at + heading.length);
  expect(section).not.toContain(taskGraphManualNote(undefined, next.id));
  return section;
}

function deliveryMessagesOf(graphId: number) {
  return db.all<{ id: number }>("SELECT id FROM messages WHERE conversation_id = ? AND sender = 'system' ORDER BY id", lin.conversationId)
    .map((row) => ledger.getMessage(row.id)!)
    .filter((message) => readyNoticeSubjectOf(message)?.graphId === graphId);
}

describe("任务图（Task DAG）生命周期、同源门禁与 Worker 绑定", () => {
  it("hub graph create 校验 Kahn O(V+E) 无环并推导初始状态（轮到的手动步骤等项目经理，其余没轮到）；环路报出具体环路径", () => {
    expect(() =>
      ledger.hubCall(lin.sessionId, "graph.create", {
        specJson: JSON.stringify({
          title: "有环图",
          nodes: [
            { key: "a", title: "节点 A", deps: ["c"] },
            { key: "b", title: "节点 B", deps: ["a"] },
            { key: "c", title: "节点 C", deps: ["b"] },
          ],
        }),
      }),
    ).toThrow(/a.*b.*c|b.*c.*a|c.*a.*b/);

    const created = ledger.hubCall(lin.sessionId, "graph.create", {
      title: "实现 CSV 导出",
      specJson: JSON.stringify({
        nodes: [
          { key: "research", title: "调研数据规模" },
          { key: "gate-api", title: "拍板接口契约", deps: ["research"] },
          { key: "impl-api", title: "实现后端接口", deps: ["gate-api"] },
          { key: "impl-ui", title: "实现前端按钮", deps: ["gate-api"] },
        ],
      }),
    }).data.graph;

    expect(created.title).toBe("实现 CSV 导出");
    expect(created.status).toBe("active");
    expect(created.nodes.map((n) => [n.key, stateOf(created, n.key)])).toEqual([
      ["research", "waiting:pm"],
      ["gate-api", "pending"],
      ["impl-api", "pending"],
      ["impl-ui", "pending"],
    ]);
    // 节点类型只剩一种：返回的节点没有 kind；建图的回执写明轮到了谁、怎么派（项目经理自己的命令，不另外叫醒）
    expect(created.nodes.every((n) => !("kind" in n))).toBe(true);
    expect(ledger.snapshot().activeTaskGraphs).toHaveLength(1);
    expect(changes.some((c) => c.type === "task_graph.created")).toBe(true);
  });

  it("提示词与 hub --help 里的 graph create / patch 一行 JSON 示例照抄就能跑通（字段名与真实校验一致）", () => {
    const created = ledger.hubCall(lin.sessionId, "graph.create", { specJson: TASK_GRAPH_CREATE_JSON_HINT }).data.graph;
    expect(created.goal).toBe("…");
    expect(created.nodes.map((n) => [n.key, stateOf(created, n.key), n.review])).toEqual([
      ["step1", "running", false],
      ["step2", "pending", false],
    ]);
    // 先补上示例里要删和要跳过的未开工步骤，再原样套用 patch 示例
    ledger.hubCall(lin.sessionId, "graph.patch", {
      graphId: created.id,
      specJson: JSON.stringify({
        addSteps: [
          { key: "old", title: "旧步骤", deps: ["step2"] },
          { key: "optional", title: "可选步骤", deps: ["step2"] },
        ],
      }),
    });
    const patched = ledger.hubCall(lin.sessionId, "graph.patch", { graphId: created.id, specJson: TASK_GRAPH_PATCH_JSON_HINT }).data.graph;
    expect(patched.nodes.map((n) => n.key).toSorted()).toEqual(["optional", "step1", "step2", "step3"]);
    // 示例里的 skipSteps：跳过还没开工的步骤
    expect(stateOf(patched, "optional")).toBe("skipped");
    expect(patched.edges).toContainEqual({ fromKey: "step1", toKey: "step2" });
    expect(patched.edges).toContainEqual({ fromKey: "step2", toKey: "step3" });
  });

  it("单项目允许最多 20 张活跃图（不卡 5 张低阈值），第 21 张报 conflict", () => {
    for (let i = 1; i <= MAX_ACTIVE_GRAPHS_PER_PROJECT; i++) {
      ledger.hubCall(lin.sessionId, "graph.create", {
        specJson: JSON.stringify({
          title: `并行特性 #${i}`,
          nodes: [{ key: "n1", title: "任务 1" }],
        }),
      });
    }
    expect(ledger.snapshot().activeTaskGraphs).toHaveLength(20);
    expect(() =>
      ledger.hubCall(lin.sessionId, "graph.create", {
        specJson: JSON.stringify({
          title: "第 21 张图",
          nodes: [{ key: "n1", title: "任务 1" }],
        }),
      }),
    ).toThrow(/20/);
  });

  it("Worker --node 绑定、worker end 仅停机变等人、汇报做完了自动收工并解锁下游", () => {
    const graph = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "重构鉴权",
        nodes: [
          { key: "step-1", title: "底座改造" },
          { key: "step-2", title: "接入路由", deps: ["step-1"] },
        ],
      }),
    }).data.graph;

    // 未就绪节点不允许直接派 Worker
    expect(() =>
      ledger.hubCall(lin.sessionId, "worker.start", {
        title: "抢跑",
        task: "做 step-2",
        noWorktree: true,
        node: "step-2",
      }),
    ).toThrow();

    // 绑定 step-1 -> running
    const w1 = ledger.hubCall(lin.sessionId, "worker.start", {
      title: "底座第1棒",
      task: "做 step-1",
      noWorktree: true,
      node: "step-1",
    }).data.worker;

    let shown = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph;
    expect(shown.nodes.find((n) => n.key === "step-1")).toMatchObject({
      status: "running",
      activeWorkerId: w1.id,
      workerIds: [w1.id],
    });

    // PM 调 worker end 停掉正在干或停着的 Worker：只停机，节点变为 waiting:pm，绝不误解锁 step-2
    ledger.hubCall(lin.sessionId, "worker.end", { workerId: w1.id });

    shown = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph;
    expect(shown.nodes.find((n) => n.key === "step-1")).toMatchObject({
      status: "waiting",
      waitingFor: "pm",
      activeWorkerId: null,
      workerIds: [w1.id],
    });
    expect(shown.nodes.find((n) => n.key === "step-2")?.status).toBe("pending");

    // 派接力 Worker w2 重新绑定同一节点 step-1，历史 workerIds 完整保留 [w1.id, w2.id]
    const w2 = ledger.hubCall(lin.sessionId, "worker.start", {
      title: "底座第2棒",
      task: "接手完成 step-1",
      noWorktree: true,
      node: "step-1",
    }).data.worker;

    // 先汇报“有问题” -> 节点置为 attention
    finishWorkerTurn(w2.id, "有问题", "发现边界情况");
    shown = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph;
    expect(stateOf(shown, "step-1")).toBe("waiting:pm");

    // PM 追问后 w2 汇报“做完了” -> 后台自动把 w2 收工、step-1 标 done、step-2 解锁为 waiting:pm！
    ledger.hubCall(lin.sessionId, "worker.send", { workerId: w2.id, text: "按方案 A 处理继续做完" });
    finishWorkerTurn(w2.id, "做完了", "全部搞定");

    shown = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph;
    expect(shown.nodes.find((n) => n.key === "step-1")).toMatchObject({
      status: "done",
      activeWorkerId: null,
      workerIds: [w1.id, w2.id],
    });
    expect(stateOf(shown, "step-2")).toBe("waiting:pm");
  });

  it("hub graph done 拒绝有 Worker 在干的节点：提示先收工；收工后（节点完了或等你处理）可以放行、补记 PR", () => {
    const graph = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({ title: "导出", nodes: [{ key: "impl", title: "实现" }, { key: "qa", title: "验收", deps: ["impl"] }] }),
    }).data.graph;
    // 没人在干、等项目经理的节点可以直接放行（比如项目经理自己做完的）
    const other = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({ title: "小事", nodes: [{ key: "solo", title: "自己做" }, { key: "after", title: "之后", deps: ["solo"] }] }),
    }).data.graph;
    expect(ledger.hubCall(lin.sessionId, "graph.done", { graphId: other.id, nodeKey: "solo" }).text).toContain("轮到了：after [等你处理]");

    const w = ledger.hubCall(lin.sessionId, "worker.start", { title: "实现", task: "做 impl", noWorktree: true, node: "impl" }).data.worker;
    let error: unknown;
    try {
      ledger.hubCall(lin.sessionId, "graph.done", { graphId: graph.id, nodeKey: "impl", prUrl: "https://example.test/pr/1" });
    } catch (err) {
      error = err;
    }
    expect(error).toMatchObject({ code: "conflict" });
    const message = (error as Error).message;
    expect(message).toContain(`节点「impl」正在由 Worker #${w.id} 执行，不能直接标完成`);
    expect(message).toContain(`hub worker end ${w.id}`);
    // 没被改：还在干，下游没解锁，PR 没记上
    let shown = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph;
    expect(shown.nodes.find((n) => n.key === "impl")).toMatchObject({ status: "running", activeWorkerId: w.id, artifact: null });
    expect(shown.nodes.find((n) => n.key === "qa")?.status).toBe("pending");

    // Worker 汇报“做完了”后后台自动收工并标 done，再调 graph done 可补记 PR
    finishWorkerTurn(w.id, "做完了", "导出接口已实现");
    ledger.hubCall(lin.sessionId, "graph.done", { graphId: graph.id, nodeKey: "impl", prUrl: "https://example.test/pr/1" });
    shown = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph;
    expect(shown.nodes.find((n) => n.key === "impl")).toMatchObject({
      status: "done",
      artifact: { summary: "导出接口已实现", prUrl: "https://example.test/pr/1" },
    });

    // 等你处理（Worker 汇报有问题）的节点项目经理可以放行；最后一个节点完成时图保持待交付，提示用 hub graph finish 结束
    const w2 = ledger.hubCall(lin.sessionId, "worker.start", { title: "验收", task: "做 qa", noWorktree: true, node: "qa" }).data.worker;
    finishWorkerTurn(w2.id, "有问题", "缺测试数据");
    expect(ledger.hubCall(lin.sessionId, "graph.done", { graphId: graph.id, nodeKey: "qa" }).text).toContain(
      "图里画的步骤都做完了，验收交付后用 hub graph finish 结束任务图",
    );
  });

  it("hub worker end 只作停机：绑在未完成步骤上的变为等你处理（绝不再标 done），没绑图的不提", () => {
    const graph = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({ title: "导出", nodes: [{ key: "impl", title: "实现" }, { key: "qa", title: "验收", deps: ["impl"] }] }),
    }).data.graph;
    const start = (title: string, node?: string) =>
      ledger.hubCall(lin.sessionId, "worker.start", { title, task: `做 ${title}`, noWorktree: true, ...(node === undefined ? {} : { node }) }).data.worker;

    const w1 = start("实现第 1 棒", "impl");
    const swapped = ledger.hubCall(lin.sessionId, "worker.end", { workerId: w1.id }).text;
    expect(swapped).toContain(`Worker #${w1.id}“实现第 1 棒”已收工。`);
    expect(swapped).toContain(`它绑定的任务图 #${graph.id} 的节点「impl」变成等你处理`);
    expect(swapped).toContain("hub worker start --node impl");
    expect(swapped).toContain("hub graph done impl");
    expect(swapped).toContain("hub graph skip impl");
    expect(stateOf(ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph, "impl")).toBe("waiting:pm");

    // 汇报“有问题”后调 worker end 同样只停机保持 waiting:pm，绝不标 done
    const w2 = start("实现第 2 棒", "impl");
    finishWorkerTurn(w2.id, "有问题", "缺权限");
    const unfinished = ledger.hubCall(lin.sessionId, "worker.end", { workerId: w2.id }).text;
    expect(unfinished).toContain("节点「impl」变成等你处理");
    expect(stateOf(ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph, "impl")).toBe("waiting:pm");

    // 临时 Worker（不绑图）：回执不提任务图
    const temp = start("跑腿");
    expect(ledger.hubCall(lin.sessionId, "worker.end", { workerId: temp.id }).text).not.toContain("任务图");
  });

  it("hub graph show 和换新会话的交接摘要带上每个节点的结果：经手的 Worker、分支、提交、PR、摘要、定案；长摘要截断", () => {
    const graph = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "导出",
        nodes: [
          { key: "impl", title: "实现" },
          { key: "ok", title: "确认方案", deps: ["impl"] },
          { key: "ship", title: "发布", deps: ["ok"] },
        ],
      }),
    }).data.graph;
    const bare = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).text;
    expect(bare.split("\n").filter((line) => !line.startsWith("      厂商 "))).toEqual([
      `任务图 #${graph.id}「导出」（状态：active）`,
      "  - [等你处理] impl：实现",
      "  - [没轮到] ok：确认方案 ← [impl]",
      "  - [没轮到] ship：发布 ← [ok]",
    ]);

    const w = ledger.hubCall(lin.sessionId, "worker.start", { title: "实现", task: "做 impl", noWorktree: true, node: "impl" }).data.worker;
    expect(ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).text).toContain(`  - [在干] impl：实现，Worker #${w.id}`);
    finishWorkerTurn(w.id, "做完了", `导出接口已实现 ${"很长的说明".repeat(60)}`);
    ledger.hubCall(lin.sessionId, "worker.end", { workerId: w.id });
    ledger.hubCall(lin.sessionId, "graph.done", {
      graphId: graph.id,
      nodeKey: "impl",
      prUrl: "https://example.test/pr/7",
      commit: "abc1234",
      branch: "hub/7-导出",
    });
    ledger.hubCall(lin.sessionId, "ask", { graphId: graph.id, node: "ok", text: "按方案 A 吗？", options: ["方案 A", "方案 B"] });
    ledger.hubCall(lin.sessionId, "graph.decide", { graphId: graph.id, nodeKey: "ok", choice: "方案 A", note: "先不做分页" });

    const text = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).text;
    const lines = text.split("\n").filter((line) => !line.startsWith("      厂商 "));
    expect(lines[1]).toBe(`  - [完了] impl：实现，经手 Worker #${w.id}`);
    expect(lines[2]).toBe("      分支 hub/7-导出，提交 abc1234，PR https://example.test/pr/7");
    expect(lines[3]!.startsWith("      摘要：导出接口已实现 很长的说明")).toBe(true);
    expect([...lines[3]!.replace("      摘要：", "")]).toHaveLength(GRAPH_TEXT_NODE_NOTE_CHARS);
    expect(lines[3]!.endsWith("…")).toBe(true);
    expect(lines[4]).toBe("  - [完了] ok：确认方案 ← [impl]");
    expect(lines[5]).toBe("      定案：方案 A（先不做分页）");
    expect(lines[6]).toBe("  - [等你处理] ship：发布 ← [ok]");
    expect(lines).toHaveLength(7);

    const preamble = liveAgendaSection();
    expect(preamble).toContain(`图 #${graph.id}「导出」3 个步骤，要你处理 1 个，完了 2 个`);
    expect(preamble).toContain("ship：等你处理");
    expect(preamble).not.toContain("abc1234");
    expect(preamble).not.toContain("方案 A（先不做分页）");
  });

  it("limits the handover list to the first graphs and names the overflow", () => {
    const ids: number[] = [];
    for (let i = 0; i < MAX_ACTIVE_GRAPHS_PER_PROJECT; i++) {
      now += 10;
      const graph = ledger.hubCall(lin.sessionId, "graph.create", {
        specJson: JSON.stringify({ title: `图 ${i}`, nodes: [{ key: "a", title: "先处理" }, { key: "b", title: "继续", deps: ["a"] }] }),
      }).data.graph;
      ids.push(graph.id);
    }
    db.run(
      `INSERT INTO task_graphs (pm_id, project_id, conversation_id, title, status, created_at, updated_at)
       VALUES (?, ?, ?, '另外一张图', 'active', ?, ?)`,
      lin.pmId, lin.projectId, lin.conversationId, now, now,
    );
    const section = liveAgendaSection();
    expect([...section.matchAll(/^- 图 #(\d+)/gmu)].map((match) => Number(match[1]))).toEqual(ids.slice(0, PM_AGENDA_GRAPHS_MAX));
    expect(section).toContain(`另有 ${ids.length + 1 - PM_AGENDA_GRAPHS_MAX} 张图`);
  });

  it("keeps the handover list stable with 32 parallel steps and large result artifacts per graph", () => {
    for (let g = 0; g < MAX_ACTIVE_GRAPHS_PER_PROJECT; g++) {
      const graph = ledger.hubCall(lin.sessionId, "graph.create", {
        specJson: JSON.stringify({ title: "😀".repeat(120), nodes: Array.from({ length: MAX_GRAPH_NODES }, (_, i) => ({
          key: `n${i}`, title: "😀".repeat(80), deps: [],
        })) }),
      }).data.graph;
      db.run("UPDATE task_graph_steps SET artifact_json = ? WHERE graph_id = ?",
        JSON.stringify({ summary: "😀".repeat(500), branch: "b".repeat(160), commit: "c".repeat(160), prUrl: "p".repeat(160) }), graph.id);
    }
    const first = liveAgendaSection();
    const maxLine = 100 + MAX_NODE_KEY_CHARS + PM_AGENDA_LABEL_MAX_CHARS;
    expect([...first].length).toBeLessThanOrEqual(maxLine * (1 + PM_AGENDA_GRAPHS_MAX * (2 + PM_AGENDA_STEP_LINES_MAX)));
    expect(first.match(/^- 图 #/gmu)).toHaveLength(PM_AGENDA_GRAPHS_MAX);
    expect(first.match(/^  - n/gmu)).toHaveLength(PM_AGENDA_GRAPHS_MAX * PM_AGENDA_STEP_LINES_MAX);
    expect(first.match(new RegExp(`另有 ${MAX_GRAPH_NODES - PM_AGENDA_STEP_LINES_MAX} 个步骤`, "gu"))).toHaveLength(PM_AGENDA_GRAPHS_MAX);
    expect(liveAgendaSection()).toBe(first);
    expect(first).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
  });

  it("adds a step overflow hint only after the per-graph line limit", () => {
    const nodes = Array.from({ length: PM_AGENDA_STEP_LINES_MAX }, (_, i) => ({ key: `n${i}`, title: "步骤", deps: [] }));
    const graph = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({ title: "边界", nodes }),
    }).data.graph;
    const atLimit = liveAgendaSection();
    expect(atLimit.match(/^  - n/gmu)).toHaveLength(PM_AGENDA_STEP_LINES_MAX);
    expect(atLimit).not.toContain("另有");
    const next = db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE conversation_id = ? ORDER BY generation DESC LIMIT 1", lin.conversationId)!;
    ledger.hubCall(next.id, "graph.patch", { graphId: graph.id, specJson: JSON.stringify({ addSteps: [{ key: "extra", title: "额外步骤", deps: [] }] }) });
    const overLimit = liveAgendaSection();
    expect(overLimit.match(/^  - n/gmu)).toHaveLength(PM_AGENDA_STEP_LINES_MAX);
    expect(overLimit).toContain("另有 1 个步骤");
    expect(overLimit).not.toContain("extra：");
  });

  it("结果中的 Markdown 截断后仍是普通文本，不产生残缺链接或代码围栏", () => {
    const graph = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({ title: "显示", nodes: [{ key: "a", title: "结果" }, { key: "b", title: "继续" }] }),
    }).data.graph;
    ledger.hubCall(lin.sessionId, "graph.done", {
      graphId: graph.id, nodeKey: "a", summary: "[链接](https://example.test/" + "😀".repeat(200) + ")",
    });
    const text = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).text;
    expect(text).toContain("\\[链接\\]\\(");
    expect(text).not.toContain("[链接](");
    expect([...text].filter((c) => c === "😀")).toHaveLength(GRAPH_TEXT_NODE_NOTE_CHARS - "[链接](https://example.test/".length - 1);
  });

  it("graph step reports never carry the off-graph done tail, including a done report after the graph went inactive", () => {
    ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({ title: "Tail", nodes: [{ key: "a", title: "A" }, { key: "b", title: "B" }, { key: "c", title: "C" }] }),
    });
    const graphId = db.get<{ id: number }>("SELECT id FROM task_graphs ORDER BY id DESC LIMIT 1")!.id;
    const start = (node: string) => ledger.hubCall(lin.sessionId, "worker.start", { title: node, task: node, node, noWorktree: true }).data.worker;
    const reportText = (workerId: number) =>
      db.get<{ text: string }>("SELECT text FROM messages WHERE worker_id = ? AND kind = 'worker' AND json_extract(meta, '$.event') = 'report' ORDER BY id DESC LIMIT 1", workerId)!.text;
    const wa = start("a");
    const wb = start("b");
    const wc = start("c");
    finishWorkerTurn(wa.id, "做完了");
    finishWorkerTurn(wb.id, "有问题");
    db.run("UPDATE task_graphs SET status = 'completed' WHERE id = ?", graphId);
    finishWorkerTurn(wc.id, "做完了");
    for (const w of [wa, wb, wc]) expect(reportText(w.id)).not.toContain(offGraphDoneTail(w.id));
    expect(reportText(wb.id)).toContain("等你处理");
  });

  it("取消图后 Worker 收工不改写节点，也不冒认已跳过的节点", () => {
    const graph = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({ title: "终态", nodes: [{ key: "a", title: "实现" }, { key: "b", title: "跳过" }] }),
    }).data.graph;
    ledger.hubCall(lin.sessionId, "graph.skip", { graphId: graph.id, nodeKey: "b" });
    const w = ledger.hubCall(lin.sessionId, "worker.start", { title: "实现", task: "实现", node: "a", noWorktree: true }).data.worker;
    ledger.hubCall(lin.sessionId, "graph.cancel", { graphId: graph.id });
    // 取消整张图时后台已自动停掉在跑的 w
    expect(db.get<{ status: string }>("SELECT status FROM workers WHERE id = ?", w.id)?.status).toBe("ended");
    expect(ledger.hubCall(lin.sessionId, "worker.end", { workerId: w.id }).text).not.toContain("已标记为完了");
    const after = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph;
    expect(after.status).toBe("cancelled");
    expect(stateOf(after, "b")).toBe("skipped");
    expect(after.nodes.find((n) => n.key === "a")).toMatchObject({ status: "cancelled", activeWorkerId: null, workerIds: [w.id] });
  });

  it("最后一个 Worker 收工后图处于待交付、finish 后图变 completed，两者均可给 done 节点补记产物，但取消图不能补记", () => {
    const graph = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({ title: "完成", nodes: [{ key: "only", title: "实现" }] }),
    }).data.graph;
    const w = ledger.hubCall(lin.sessionId, "worker.start", {
      title: "实现", task: "实现", node: "only", noWorktree: true,
    }).data.worker;
    finishWorkerTurn(w.id, "做完了");
    ledger.hubCall(lin.sessionId, "worker.end", { workerId: w.id });
    const readyGraph = ledger.hubCall(lin.sessionId, "graph.done", {
      graphId: graph.id, nodeKey: "only", prUrl: "https://example.test/pr/1",
    }).data.graph;
    expect(readyGraph.status).toBe("active");
    expect(isTaskGraphReadyToFinish(readyGraph)).toBe(true);
    expect(readyGraph.nodes[0]!.artifact?.prUrl).toBe("https://example.test/pr/1");

    const finished = ledger.hubCall(lin.sessionId, "graph.finish", {
      graphId: graph.id,
      summary: "已完成并合并 PR #1",
    }).data.graph;
    expect(finished.status).toBe("completed");

    // 已 finish 的图传 --graph 仍可给已有 done 节点补记 commit
    const updatedAfterFinish = ledger.hubCall(lin.sessionId, "graph.done", {
      graphId: graph.id, nodeKey: "only", commit: "feedbeef",
    }).data.graph;
    expect(updatedAfterFinish.status).toBe("completed");
    expect(updatedAfterFinish.nodes[0]!.artifact).toMatchObject({
      prUrl: "https://example.test/pr/1",
      commit: "feedbeef",
    });

    const cancelled = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({ title: "取消", nodes: [{ key: "other", title: "取消" }] }),
    }).data.graph;
    ledger.hubCall(lin.sessionId, "graph.cancel", { graphId: cancelled.id });
    expect(() => ledger.hubCall(lin.sessionId, "graph.done", { graphId: cancelled.id, nodeKey: "other" })).toThrow(/已经结束/);
  });

  it("归档满七天清理 PM、项目与对话时，Router 与图关联记录全部安全清除", () => {
    const graph = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({ title: "待清理", nodes: [
        { key: "a", title: "实现" }, { key: "g", title: "拍板" },
      ] }),
    }).data.graph;
    const worker = ledger.hubCall(lin.sessionId, "worker.start", {
      title: "实现", task: "实现 a", noWorktree: true, node: "a",
    }).data.worker;
    ledger.hubCall(lin.sessionId, "ask", { graphId: graph.id, node: "g", text: "是否继续？", options: ["是", "否"] });
    const ask = ledger.hubCall(lin.sessionId, "ask", { text: "继续吗？", options: ["是", "否"] }).data;
    expect(db.all("SELECT project_id FROM project_catalogs")).not.toEqual([]);
    db.run("INSERT INTO router_worker_origins (worker_id, source_kind, source_id, pm_message_id, created_at) VALUES (?, 'router_resolve', ?, ?, ?)", worker.id, ask.item!.id, ask.messageId, now);
    ledger.archivePm(lin.pmId);
    expect(ledger.purgeExpiredArchivedPms(now + PM_ARCHIVE_RETENTION_MS)).toEqual([lin.pmId]);
    for (const table of ["router_items", "project_catalogs", "router_worker_origins", "task_graphs", "task_graph_steps", "task_graph_edges"]) {
      expect(db.all(`SELECT * FROM ${table}`)).toEqual([]);
    }
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("上一轮做完后被打回，新一轮未汇报就收工不能复用旧完成报告", () => {
    const graph = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({ title: "接续修复", nodes: [
        { key: "a", title: "实现" }, { key: "b", title: "验收", deps: ["a"] },
      ] }),
    }).data.graph;
    const worker = ledger.hubCall(lin.sessionId, "worker.start", {
      title: "实现", task: "实现 a", noWorktree: true, node: "a",
    }).data.worker;
    finishWorkerTurn(worker.id, "有问题", "遇到边界");
    ledger.hubCall(lin.sessionId, "worker.send", { workerId: worker.id, text: "还有漏项，继续修复" });
    ledger.hubCall(lin.sessionId, "worker.end", { workerId: worker.id });
    const shown = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph;
    expect(stateOf(shown, "a")).toBe("waiting:pm");
    expect(shown.nodes.find((n) => n.key === "b")?.status).toBe("pending");
  });

  it("已拍板的步骤在图取消后重放旧 clientId 必须拒绝且不发消息", () => {
    const graph = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({ title: "旧卡", nodes: [
        { key: "g", title: "拍板" }, { key: "a", title: "实现", deps: ["g"] },
      ] }),
    }).data.graph;
    ledger.hubCall(lin.sessionId, "ask", { graphId: graph.id, node: "g", text: "同意继续吗？" });
    ledger.decideTaskNode(graph.id, "g", { clientId: "old", note: "同意" });
    ledger.cancelTaskGraph(graph.id, {});
    changes = [];
    expect(() => ledger.decideTaskNode(graph.id, "g", { clientId: "old", note: "同意" })).toThrow(/cancelled/);
    expect(changes).toEqual([]);
  });

  it("门禁同源流转与防闲聊误冲：插队闲聊绝不冲掉 gate，POST decide 单事务解锁下游、标 AskMeta.answered、唤醒 PM 且幂等", () => {
    const graph = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "权限升级",
        nodes: [
          { key: "survey", title: "盘点现有路由" },
          { key: "gate-auth", title: "确认会话策略", deps: ["survey"] },
          { key: "impl-jwt", title: "改造中间件", deps: ["gate-auth"] },
          { key: "impl-test", title: "回归测试", deps: ["impl-jwt"] },
        ],
      }),
    }).data.graph;

    // PM 完成 survey -> gate-auth 还没有问题，是手动步骤，轮到了等项目经理（不发半成品拍板卡）
    ledger.hubCall(lin.sessionId, "graph.done", {
      nodeKey: "survey",
      summary: "共 14 个路由需要鉴权",
    });
    let g = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph;
    expect(stateOf(g, "gate-auth")).toBe("waiting:pm");

    // PM 调 hub ask --node 填入选项与调研摘要 -> gate-auth 变等用户拍板并生成带 gateRef 的 AskMeta 消息

    const asked = ledger.hubCall(lin.sessionId, "ask", {
      node: "gate-auth",
      text: "鉴权令牌存 HttpOnly Cookie 还是 Bearer Header？\n\n同域部署下 HttpOnly Cookie 天然防 XSS。",
      options: ["HttpOnly Cookie", "Bearer Header"],
      recommended: "HttpOnly Cookie",
    }).data;
    expect(asked.messageId).toBeTypeOf("number");
    expect(stateOf(asked.graph!, "gate-auth")).toBe("waiting:user");
    const gateMsgId = asked.messageId!;
    expect(askOf(ledger.getMessage(gateMsgId)!)).toEqual({
      needsUser: true,
      options: ["HttpOnly Cookie", "Bearer Header"],
      recommended: "HttpOnly Cookie",
      gateRef: { graphId: graph.id, nodeKey: "gate-auth" },
    });

    // 同时 PM 又发了一条普通的独立 hub ask
    const casualAskId = ledger.hubCall(lin.sessionId, "ask", {
      text: "顺便确认：日志级别默认用 info 可以吗？",
      options: ["可以", "改成 warn"],
    }).data.messageId;

    // 用户在聊天窗插队聊别的话题！普通 ask 和带 gateRef 的任务图门禁都不被冲掉！
    ledger.postUserMessage({
      conversationId: lin.conversationId,
      clientId: "side-chat-1",
      text: "日志用 info 就行，门禁那个我再看两分钟",
    });
    expect(askOf(ledger.getMessage(casualAskId)!)?.answered).toBeUndefined();
    expect(askOf(ledger.getMessage(gateMsgId)!)?.answered).toBeUndefined();
    ledger.answerAsk(casualAskId, { clientId: "side-card-1", choice: "可以" });
    expect(askOf(ledger.getMessage(casualAskId)!)?.answered).toBe(true);

    const snapMid = { ...ledger.snapshot(), server: { os: "darwin" as const, folderPicker: true, fileActions: true } };
    const pendingMid = pendingDecisionsOf(snapMid, "local");
    expect(pendingMid).toHaveLength(1);
    expect(pendingMid[0]).toMatchObject({
      question: "鉴权令牌存 HttpOnly Cookie 还是 Bearer Header？",
      source: {
        kind: "gate",
        graphId: graph.id,
        nodeKey: "gate-auth",
        blockedNodeCount: 2,
        nextNodeTitles: ["改造中间件"],
        recommended: "HttpOnly Cookie",
      },
    });
    // Digest 的 pendingDecisionCount 也同步计入该活跃门禁
    expect(ledger.getRouterDigest().pms.find((p) => p.pmId === lin.pmId)?.pendingDecisionCount).toBe(1);

    // 用户点拍板按钮（decideTaskNode）：步骤完了，impl-jwt 轮到了等项目经理，AskMeta.answered = true，唤醒 PM（同一条写明轮到了谁），且幂等！
    const decided = ledger.decideTaskNode(graph.id, "gate-auth", {
      clientId: "decide-btn-1",
      choice: "HttpOnly Cookie",
      note: "记得加 SameSite=Lax",
    });
    expect(decided.graph.nodes.find((n) => n.key === "gate-auth")).toMatchObject({
      status: "done",
      decision: {
        choice: "HttpOnly Cookie",
        note: "记得加 SameSite=Lax",
        decidedBy: "user",
        clientId: "decide-btn-1",
      },
    });
    expect(stateOf(decided.graph, "impl-jwt")).toBe("waiting:pm");
    expect(askOf(ledger.getMessage(gateMsgId)!)).toMatchObject({
      needsUser: true,
      answered: true,
      chosenOption: "HttpOnly Cookie",
    });
    expect(decided.messageId).toBeTypeOf("number");
    const wakeText = ledger.getMessage(decided.messageId!)!.text;
    expect(wakeText).toContain("HttpOnly Cookie");
    expect(wakeText).toContain("SameSite=Lax");
    expect(wakeText).toContain("轮到了：impl-jwt [等你处理]");
    expect(wakeText).toContain(`hub worker start --node impl-jwt --graph ${graph.id}`);

    const snapAfter = { ...ledger.snapshot(), server: { os: "darwin" as const, folderPicker: true, fileActions: true } };
    expect(pendingDecisionsOf(snapAfter, "local")).toEqual([]);
    expect(ledger.getRouterDigest().pms.find((p) => p.pmId === lin.pmId)?.pendingDecisionCount).toBe(0);

    // 重复带同一 clientId 调用幂等，不重复插唤醒消息
    changes = [];
    const replay = ledger.decideTaskNode(graph.id, "gate-auth", {
      clientId: "decide-btn-1",
      choice: "HttpOnly Cookie",
      note: "记得加 SameSite=Lax",
    });
    expect(replay.messageId).toBe(decided.messageId);
    expect(changes).toEqual([]);
  });

  it("patch 保护运行态与已完成节点、skip 只跳单个节点并解锁下游（不连带跳过下游）、finish 后归入历史分页", () => {
    const graph = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "多路构建",
        nodes: [
          { key: "base", title: "公共底座" },
          { key: "opt-branch", title: "可选实验分支", deps: ["base"] },
          { key: "opt-leaf", title: "后续子任务", deps: ["opt-branch"] },
          { key: "join-release", title: "汇总发版", deps: ["base", "opt-branch"] },
        ],
      }),
    }).data.graph;

    ledger.hubCall(lin.sessionId, "graph.done", { nodeKey: "base", commit: "111aaaa" });

    // 已 done 的节点禁止通过 patch 删除
    expect(() =>
      ledger.hubCall(lin.sessionId, "graph.patch", {
        graphId: graph.id,
        specJson: JSON.stringify({ removeNodes: ["base"] }),
      }),
    ).toThrow();

    // 用户在网页上跳过 opt-branch：只跳过它自己（跳过也算完了），不连带跳过 opt-leaf；opt-leaf 与 join-release 轮到了等项目经理，
    // 不是项目经理自己的命令，叫醒项目经理（第 3.2 节第 3、12 行）
    const skipped = ledger.skipTaskNode(graph.id, "opt-branch", { reason: "中间步骤跳过，直接进入下游" });
    const afterSkip = skipped.graph;
    expect(skipped.messageId).toBeTypeOf("number");
    const skipWake = ledger.getMessage(skipped.messageId!)!;
    expect(skipWake).toMatchObject({ sender: "system", status: "queued", meta: { event: "pm.wakeup", source: "task_graph" } });
    expect(skipWake.text).toContain("用户在网页上跳过了步骤「opt-branch（可选实验分支）」（说明：中间步骤跳过，直接进入下游）");
    expect(skipWake.text).toContain("轮到了：join-release（汇总发版）、opt-leaf（后续子任务），等你处理");
    expect(afterSkip.nodes.find((n) => n.key === "opt-branch")).toMatchObject({ status: "done", skipped: true, waitingFor: null });
    expect(stateOf(afterSkip, "opt-branch")).toBe("skipped");
    expect(stateOf(afterSkip, "opt-leaf")).toBe("waiting:pm");
    expect(stateOf(afterSkip, "join-release")).toBe("waiting:pm");

    ledger.hubCall(lin.sessionId, "graph.done", { graphId: graph.id, nodeKey: "opt-leaf" });
    const allSettled = ledger.hubCall(lin.sessionId, "graph.done", {
      graphId: graph.id,
      nodeKey: "join-release",
      prUrl: "https://github.com/org/repo/pull/200",
    }).data.graph;

    // 全部节点到达终态后图仍为 active（待交付），保留在 activeTaskGraphs 中
    expect(allSettled.status).toBe("active");
    expect(isTaskGraphReadyToFinish(allSettled)).toBe(true);
    expect(ledger.snapshot().activeTaskGraphs).toHaveLength(1);

    // 调 hub graph finish 后才变为 completed，撤出 activeTaskGraphs，进入历史分页并同步进总助
    const finished = ledger.hubCall(lin.sessionId, "graph.finish", {
      graphId: graph.id,
      summary: "多路构建已合并发布（PR #200）",
    }).data;
    expect(finished.graph.status).toBe("completed");
    expect(finished.graph.completedAt).toBe(now);
    expect(finished.reportItem).toMatchObject({ kind: "report", summary: "多路构建已合并发布（PR #200）" });
    expect(ledger.snapshot().activeTaskGraphs).toEqual([]);

    const completed = ledger.completedWork(lin.pmId, null, 20);
    expect(completed.items).toHaveLength(1);
    expect(completed.items[0]).toMatchObject({ kind: "graph", graphId: graph.id, outcome: "done" });
    expect(completed.next).toBeNull();
  });

  it("第 2 步验收场景：最后节点完成后保持待交付、自动发交付单（防重复轰炸）、支持补挂审查节点与打回重派、有 OPEN PR 时直接结束并注明（--unmerged-ok 兼容保留）", () => {
    const graph = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "鉴权改造",
        nodes: [
          { key: "gate-plan", title: "确认方案" },
          { key: "impl", title: "代码实现", deps: ["gate-plan"] },
        ],
      }),
    }).data.graph;

    ledger.hubCall(lin.sessionId, "ask", {
      graphId: graph.id,
      node: "gate-plan",
      text: "用 JWT 还是 Session？",
      options: ["Session", "JWT"],
    });
    // 还有未完成节点时调 finish 会被拒绝并列出未完成节点
    expect(() =>
      ledger.hubCall(lin.sessionId, "graph.finish", { graphId: graph.id, summary: "提前结束" }),
    ).toThrow(/还有未完成的节点.*gate-plan.*impl.*hub graph cancel/);

    ledger.hubCall(lin.sessionId, "graph.decide", {
      graphId: graph.id,
      nodeKey: "gate-plan",
      choice: "Session",
      note: "Cookie HttpOnly",
    });

    const wImpl = ledger.hubCall(
      lin.sessionId,
      "worker.start",
      {
        title: "实现 Session",
        task: "做 Session 鉴权",
        node: "impl",
      },
      { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } },
    ).data.worker;
    ledger.onWorktreeCreated(wImpl.id, "0000base");
    const implBranch = wImpl.branch!;
    finishWorkerTurn(wImpl.id, "做完了", "已完成 Session 中间件与单测");
    ledger.hubCall(lin.sessionId, "worker.end", { workerId: wImpl.id });

    // 1) 最后节点完成后图仍为 active（待交付），status 与 show 均展示待交付，且自动入队 1 条静默交付单通知
    const afterImpl = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id });
    expect(afterImpl.data.graph.status).toBe("active");
    expect(isTaskGraphReadyToFinish(afterImpl.data.graph)).toBe(true);
    expect(afterImpl.text).toContain("[等你验收交付] 交付：图里画的步骤都做完了");

    const statusInfo = ledger.hubCall(lin.sessionId, "status", {});
    expect(statusInfo.text).toContain("全部做完，等你验收交付");
    expect(statusInfo.data.role === "pm" && statusInfo.data.activeTaskGraphs?.[0]?.readyToFinish).toBe(true);

    let notes = deliveryMessagesOf(graph.id);
    expect(notes).toHaveLength(1);
    expect(isSilentTriggerMessage(notes[0]!)).toBe(true);
    expect(notes[0]!.text).toContain(`【任务图 #${graph.id}「鉴权改造」图里画的步骤都做完了，等你验收交付】`);
    expect(notes[0]!.text).toContain("已完成 Session 中间件与单测");
    expect(notes[0]!.text).toContain("拍板：「用 JWT 还是 Session？」定案 Session（Cookie HttpOnly）");
    expect(notes[0]!.text).toContain("hub graph finish");

    // 2) 待交付期间重复调 graph done 补记产物，不会重复发送第二条交付单轰炸
    ledger.hubCall(lin.sessionId, "graph.done", {
      graphId: graph.id,
      nodeKey: "impl",
      prUrl: "https://github.com/org/repo/pull/88",
    });
    expect(deliveryMessagesOf(graph.id)).toHaveLength(1);

    // 3) 待交付期间允许 hub graph patch 补挂异构审查节点！旧排队交付单自动标 stopped，审查完成后发新交付单
    const patched = ledger.hubCall(lin.sessionId, "graph.patch", {
      graphId: graph.id,
      specJson: JSON.stringify({ addNodes: [{ key: "review", title: "异构审查", deps: ["impl"] }] }),
    }).data.graph;
    expect(isTaskGraphReadyToFinish(patched)).toBe(false);
    expect(stateOf(patched, "review")).toBe("waiting:pm");
    expect(deliveryMessagesOf(graph.id)[0]!.status).toBe("stopped");

    const wReview = ledger.hubCall(lin.sessionId, "worker.start", {
      title: "审查 Session",
      task: "审查 PR #88",
      node: "review",
      noWorktree: true,
    }).data.worker;
    finishWorkerTurn(wReview.id, "做完了", "审查无高危问题");
    ledger.hubCall(lin.sessionId, "worker.end", { workerId: wReview.id });

    notes = deliveryMessagesOf(graph.id);
    expect(notes).toHaveLength(2);
    expect(notes[1]!.status).toBe("queued");
    expect(notes[1]!.text).toContain("审查无高危问题");

    // 4) 待交付期间也支持对已 done 节点重新派 Worker 打回重做
    const wRedo = ledger.hubCall(lin.sessionId, "worker.start", {
      title: "补边角用例",
      task: "补一个过期测试",
      node: "impl",
      noWorktree: true,
    }).data.worker;
    expect(ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph.nodes.find((n) => n.key === "impl")?.status).toBe("running");
    expect(deliveryMessagesOf(graph.id)[1]!.status).toBe("stopped");
    finishWorkerTurn(wRedo.id, "做完了", "已补齐过期单测");
    ledger.hubCall(lin.sessionId, "worker.end", { workerId: wRedo.id });
    notes = deliveryMessagesOf(graph.id);
    expect(notes).toHaveLength(3);
    expect(notes[2]!.status).toBe("queued");

    // 5) enrichDeliveryNoteMessage 写入改动文件名单时严格遵守 DELIVERY_FILES_MAX（60）与 DELIVERY_NOTE_MAX_CHARS（6000）
    const manyFiles = Array.from({ length: DELIVERY_FILES_MAX + 15 }, (_, idx) => ({
      file: `src/module-${idx}/index.ts`,
      added: idx + 1,
      deleted: idx % 3,
    }));
    const probeTarget = ledger.graphDeliveryProbeTarget!(notes[2]!.id);
    expect(probeTarget).toMatchObject({
      graphId: graph.id,
      repoFolder: lin.folder,
      branches: [{ branch: implBranch, cwd: lin.folder, baseCommit: "0000base" }],
    });
    ledger.enrichDeliveryNoteMessage!(notes[2]!.id, {
      files: manyFiles,
      prs: { [implBranch]: { number: 88, state: "OPEN", url: "https://github.com/org/repo/pull/88" } },
    });
    const enriched = ledger.getMessage(notes[2]!.id)!;
    expect(enriched.text).toContain(`改动文件（相对主干，共 ${DELIVERY_FILES_MAX + 15} 个）：`);
    expect(enriched.text).toContain("…另有 15 个文件省略");
    expect(enriched.text).toContain("PR #88（开着）");
    expect([...enriched.text].length).toBeLessThanOrEqual(DELIVERY_NOTE_MAX_CHARS);
    // diffProbed 置 true 后不再重复探测
    expect(ledger.graphDeliveryProbeTarget!(notes[2]!.id)).toBeNull();

    // 6) 分支上有 OPEN PR 时，hub graph finish 直接结束并同步汇报卡进总助，同时在回执中注明未合并的 PR
    expect(ledger.graphPrTargets!(lin.sessionId, graph.id)).toEqual([
      { cwd: lin.folder, branch: implBranch },
      { cwd: lin.folder, prUrl: "https://github.com/org/repo/pull/88" },
    ]);
    const finishRes = ledger.hubCall(
      lin.sessionId,
      "graph.finish",
      { graphId: graph.id, summary: "Session 鉴权改造已完成，待人工合并" },
      { graphPrs: { [implBranch]: { number: 88, state: "OPEN", url: "https://github.com/org/repo/pull/88" } } },
    );
    expect(finishRes.data.graph.status).toBe("completed");
    expect(finishRes.text).toContain("注意：以下 PR 仍处于未合并状态");
    expect(finishRes.text).toContain("https://github.com/org/repo/pull/88");
    expect(finishRes.data.reportItem).toMatchObject({
      kind: "report",
      summary: "Session 鉴权改造已完成，待人工合并",
      links: [{ label: "PR #88", target: "https://github.com/org/repo/pull/88" }],
    });
    expect(ledger.listRouterItems(undefined, 10, "report").items[0]?.id).toBe(finishRes.data.reportItem.id);

    // 7) 另建一张有 OPEN PR 的图，验证 --unmerged-ok 作为兼容 no-op 参数照常结束
    const g2 = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({ title: "对比实验", nodes: [{ key: "exp", title: "跑基准" }] }),
    }).data.graph;
    ledger.hubCall(lin.sessionId, "graph.done", { graphId: g2.id, nodeKey: "exp", branch: "hub/2-exp", summary: "基准数据已收集，不合入主干" });
    const g2Finished = ledger.hubCall(
      lin.sessionId,
      "graph.finish",
      { graphId: g2.id, unmergedOk: true, summary: "实验结论已归档，分支不合并" },
      { graphPrs: { "hub/2-exp": { number: 89, state: "OPEN", url: "https://github.com/org/repo/pull/89" } } },
    );
    expect(g2Finished.data.graph.status).toBe("completed");
    expect(g2Finished.text).toContain("https://github.com/org/repo/pull/89");
  });

  it("打回重做：已 done 节点换新 Worker 重跑收工后，节点产物与新交付单用新一轮汇报的提交号，不沿用上一轮的", () => {
    const graph = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({ title: "重做提交号", nodes: [{ key: "impl", title: "实现" }] }),
    }).data.graph;
    const w1 = ledger.hubCall(lin.sessionId, "worker.start", { title: "实现", task: "做", node: "impl", noWorktree: true }).data.worker;
    finishWorkerTurn(w1.id, "做完了", "第一版", "1111111");
    ledger.hubCall(lin.sessionId, "worker.end", { workerId: w1.id });
    expect(ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph.nodes[0]!.artifact?.commit).toBe("1111111");

    const w2 = ledger.hubCall(lin.sessionId, "worker.start", { title: "返工", task: "补", node: "impl", noWorktree: true }).data.worker;
    finishWorkerTurn(w2.id, "做完了", "第二版", "2222222");
    ledger.hubCall(lin.sessionId, "worker.end", { workerId: w2.id });

    const node = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph.nodes[0]!;
    expect(node.artifact).toMatchObject({ commit: "2222222", summary: "第二版" });
    const notes = deliveryMessagesOf(graph.id);
    expect(notes.map((m) => m.status)).toEqual(["stopped", "queued"]);
    expect(notes[1]!.text).toContain("提交 2222222");
    expect(notes[1]!.text).not.toContain("1111111");
  });

  it("hub graph done --pr 手工补记的 PR（节点上没有分支）也进 finish 的 PR 探测：开着时不拦截，在回执中注明", () => {
    const graph = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({ title: "手工补记 PR", nodes: [{ key: "doc", title: "改文档" }] }),
    }).data.graph;
    const prUrl = "https://github.com/org/repo/pull/301";
    ledger.hubCall(lin.sessionId, "graph.done", { graphId: graph.id, nodeKey: "doc", prUrl });
    // 不是 http(s) 网址的补记不交给 gh
    ledger.hubCall(lin.sessionId, "graph.done", { graphId: graph.id, nodeKey: "doc", summary: "文档已改" });

    expect(ledger.graphPrTargets!(lin.sessionId, graph.id)).toEqual([{ cwd: lin.folder, prUrl }]);
    const open = { [prUrl]: { number: 301, state: "OPEN", url: prUrl } };
    const finished = ledger.hubCall(
      lin.sessionId,
      "graph.finish",
      { graphId: graph.id, summary: "结束" },
      { graphPrs: open },
    );
    expect(finished.data.graph.status).toBe("completed");
    expect(finished.text).toContain("注意：以下 PR 仍处于未合并状态：节点「doc」补记的 PR：PR #301");
    expect(finished.text).toContain(prUrl);
  });

  it("交付单在事务外探测期间被收起（图被打回、finish 或 cancel）：探测结果不再改写已收起的消息", () => {
    const graph = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({ title: "探测竞态", nodes: [{ key: "only", title: "实现" }] }),
    }).data.graph;
    ledger.hubCall(lin.sessionId, "graph.done", { graphId: graph.id, nodeKey: "only", summary: "做完" });
    const noteId = deliveryMessagesOf(graph.id)[0]!.id;
    expect(ledger.graphDeliveryProbeTarget!(noteId)).not.toBeNull();
    const before = ledger.getMessage(noteId)!;

    // 探测进行中 PM 取消了整张图：交付单被收起
    ledger.hubCall(lin.sessionId, "graph.cancel", { graphId: graph.id });
    expect(ledger.getMessage(noteId)!.status).toBe("stopped");

    changes = [];
    ledger.enrichDeliveryNoteMessage!(noteId, { files: [{ file: "a.ts", added: 1, deleted: 0 }], prs: {} });
    const after = ledger.getMessage(noteId)!;
    expect(after.text).toBe(before.text);
    expect(after.meta).toEqual(before.meta);
    expect(changes).toEqual([]);
  });

  it("PM 会话自动/手动换代（handover）时，sessionPreamble 实时注入未完结的任务图状态，且 hub status 包含活跃任务图摘要", () => {
    const graph = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "跨代长任务",
        nodes: [
          { key: "db-mig", title: "迁移 0023" },
          { key: "api-impl", title: "实现接口", deps: ["db-mig"] },
        ],
      }),
    }).data.graph;
    ledger.hubCall(lin.sessionId, "graph.done", { nodeKey: "db-mig", commit: "deadbeef" });

    const statusRes = ledger.hubCall(lin.sessionId, "status", {});
    expect(statusRes.text).toContain("跨代长任务");
    expect(statusRes.text).toContain(`图 #${graph.id}「跨代长任务」2 个步骤，要你处理 1 个，完了 1 个`);
    expect(statusRes.text).toContain("api-impl：等你处理");
    expect(statusRes.data.role === "pm" && statusRes.data.activeTaskGraphs?.[0]).toMatchObject({
      totalNodes: 2,
      doneCount: 1,
      runningCount: 0,
      waitingPmCount: 1,
      waitingUserCount: 0,
      readyToFinish: false,
    });

    // 触发 PM 会话手动换代（写交接并切到第 2 代会话）
    const { handoverId } = ledger.renewSession(lin.pmId);
    const job = ledger.claimHandover()!;
    expect(job.handoverId).toBe(handoverId);
    ledger.handoverForked(handoverId, { kind: "native", ref: { forker: "claude", handle: { forkId: "fork-1" } } });
    ledger.handoverWritten(handoverId, { text: "已完成迁移 0023，下一步实现接口。", usage: { ...EMPTY_TOKEN_USAGE } });

    const gen2 = db.get<{ id: number }>(
      "SELECT id FROM agent_sessions WHERE conversation_id = ? AND generation = 2",
      lin.conversationId,
    )!;
    const preamble = ledger.sessionPreamble(gen2.id)!;
    expect(preamble).toContain(PM_AGENDA_PREAMBLE_HEADING);
    const agenda = preamble.split(PM_AGENDA_PREAMBLE_HEADING)[1];
    expect(agenda).toContain(`图 #${graph.id}「跨代长任务」2 个步骤，要你处理 1 个，完了 1 个`);
    expect(agenda).toContain("api-impl：等你处理");
  });

  it("Worker 未按格式输出汇报块（unformatted）时步骤转 waiting:pm：支持 PM 直接 graph done 放行，也支持 worker send 打回继续", () => {
    const graph = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "汇报未格式化兜底",
        nodes: [
          { key: "s1", title: "第一步" },
          { key: "s2", title: "第二步", deps: ["s1"] },
        ],
      }),
    }).data.graph;

    const w1 = ledger.hubCall(lin.sessionId, "worker.start", {
      title: "做 s1",
      task: "实现 s1",
      noWorktree: true,
      node: "s1",
    }).data.worker;

    const workerSession = db.get<{ id: number; conversation_id: number }>(
      "SELECT id, conversation_id FROM agent_sessions WHERE worker_id = ? ORDER BY generation DESC LIMIT 1",
      w1.id,
    )!;
    const msg = db.get<{ id: number }>(
      "SELECT id FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1",
      workerSession.conversation_id,
    )!;
    ledger.applyDriverEvent(workerSession.id, { type: "message.delivered", messageIds: [msg.id], at: now });
    ledger.applyDriverEvent(workerSession.id, { type: "message.processing", messageIds: [msg.id], at: now });
    ledger.applyDriverEvent(workerSession.id, {
      type: "agent.text",
      uuid: `u-raw-${++now}`,
      text: "我已经改好提交了，忘了贴汇报块。",
      at: now,
    });
    ledger.applyDriverEvent(workerSession.id, {
      type: "turn.ended",
      ok: true,
      interrupted: false,
      messageIds: [msg.id],
      durationMs: 12,
      at: now,
    });

    let shown = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph;
    expect(stateOf(shown, "s1")).toBe("waiting:pm");
    expect(shown.nodes.find((n) => n.key === "s1")?.activeWorkerId).toBe(w1.id);

    // PM 用 worker send 让它补汇报：步骤先回到 running；再次未按格式回复后 PM 直接用 graph done 放行
    ledger.hubCall(lin.sessionId, "worker.send", { workerId: w1.id, text: "补一下汇报" });
    shown = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph;
    expect(stateOf(shown, "s1")).toBe("running");

    const msg2 = db.get<{ id: number }>(
      "SELECT id FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1",
      workerSession.conversation_id,
    )!;
    ledger.applyDriverEvent(workerSession.id, { type: "message.delivered", messageIds: [msg2.id], at: now });
    ledger.applyDriverEvent(workerSession.id, { type: "message.processing", messageIds: [msg2.id], at: now });
    ledger.applyDriverEvent(workerSession.id, {
      type: "agent.text",
      uuid: `u-raw-${++now}`,
      text: "还是没按格式",
      at: now,
    });
    ledger.applyDriverEvent(workerSession.id, {
      type: "turn.ended",
      ok: true,
      interrupted: false,
      messageIds: [msg2.id],
      durationMs: 10,
      at: now,
    });
    expect(stateOf(ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph, "s1")).toBe("waiting:pm");

    const released = ledger.hubCall(lin.sessionId, "graph.done", {
      graphId: graph.id,
      nodeKey: "s1",
      summary: "PM 核对后手动放行",
    });
    expect(released.text).toContain("轮到了：s2 [等你处理]");
    expect(stateOf(released.data.graph, "s1")).toBe("done");
    expect(stateOf(released.data.graph, "s2")).toBe("waiting:pm");
  });

  it("preserves the step card when a dependency is added or the step is skipped", () => {
    const graph = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "动态改卡与改边",
        nodes: [{ key: "approve", title: "确认方案" }],
      }),
    }).data.graph;
    expect(stateOf(graph, "approve")).toBe("waiting:pm");

    ledger.hubCall(lin.sessionId, "ask", {
      graphId: graph.id, node: "approve", text: "用哪个存储？", options: ["SQLite", "JSON"], recommended: "SQLite",
    });
    const withCard = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph;
    expect(stateOf(withCard, "approve")).toBe("waiting:user");
    const firstMsgId = withCard.nodes[0]!.gateAskMessageId!;
    expect(firstMsgId).toBeTypeOf("number");
    expect(askOf(ledger.getMessage(firstMsgId)!)).toMatchObject({ needsUser: true });

    const withPrep = ledger.hubCall(lin.sessionId, "graph.patch", {
      graphId: graph.id,
      specJson: JSON.stringify({
        addNodes: [{ key: "prep", title: "压测对比" }],
        addEdges: [{ from: "prep", to: "approve" }],
      }),
    }).data.graph;
    expect(stateOf(withPrep, "prep")).toBe("waiting:pm");
    expect(stateOf(withPrep, "approve")).toBe("pending");
    expect(withPrep.nodes.find((n) => n.key === "approve")?.gateAskMessageId).toBe(firstMsgId);
    expect(askOf(ledger.getMessage(firstMsgId)!)?.answered).toBeUndefined();

    ledger.hubCall(lin.sessionId, "graph.done", { graphId: graph.id, nodeKey: "prep" });
    const rearmed = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph;
    expect(stateOf(rearmed, "approve")).toBe("waiting:user");
    expect(rearmed.nodes.find((n) => n.key === "approve")?.gateAskMessageId).toBe(firstMsgId);

    const allSettledPatch = ledger.hubCall(lin.sessionId, "graph.patch", {
      graphId: graph.id,
      specJson: JSON.stringify({ skipNodes: ["approve"] }),
    });
    expect(allSettledPatch.text).toContain("图里画的步骤都做完了，验收交付后用 hub graph finish 结束任务图");
    expect(isTaskGraphReadyToFinish(allSettledPatch.data.graph)).toBe(true);
    expect(askOf(ledger.getMessage(firstMsgId)!)?.answered).toBeUndefined();
    ledger.hubCall(lin.sessionId, "ask.close", { messageId: firstMsgId });
    expect(askOf(ledger.getMessage(firstMsgId)!)).toMatchObject({ answered: true, closed: true });
    expect(ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).text).not.toContain("[拍板卡]");
  });

  it("can close or replace a step card explicitly and answer a card after its step is removed", () => {
    const { graph } = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({ title: "Export", nodes: [{ key: "approve", title: "Approve" }, { key: "keep", title: "Keep" }] }),
    }).data;
    const ask = (text: string) => ledger.hubCall(lin.sessionId, "ask", { node: "approve", graphId: graph.id, text }).data.messageId;
    const old = ask("Ship on Monday?");
    const next = ask("Ship on Friday?");
    expect(askOf(ledger.getMessage(old)!)?.closed).toBe(true);
    expect(() => ledger.decideTaskNode(graph.id, "approve", { clientId: "old", askMessageId: old, note: "Yes" })).toThrow(/已经被处理/);
    expect(askOf(ledger.getMessage(next)!)?.answered).toBeUndefined();

    ledger.hubCall(lin.sessionId, "ask.close", { messageId: next });
    expect(askOf(ledger.getMessage(next)!)?.closed).toBe(true);
    expect(stateOf(ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph, "approve")).toBe("waiting:pm");
    const detached = ask("Ship this month?");
    ledger.hubCall(lin.sessionId, "graph.patch", { graphId: graph.id, specJson: JSON.stringify({ removeNodes: ["approve"] }) });
    expect(askOf(ledger.getMessage(detached)!)?.answered).toBeUndefined();
    const answered = ledger.decideTaskNode(graph.id, "approve", { clientId: "detached", askMessageId: detached, note: "Yes" });
    expect(answered.graph.nodes.map((node) => node.key)).toEqual(["keep"]);
    expect(askOf(ledger.getMessage(detached)!)?.answerNote).toBe("Yes");
  });
});

describe("防漏读任务图手册（docs/orchestration-skill-design.md 第 7 节）：只提醒、不拦", () => {
  it("hub graph create、patch 的回执带这个会话启动目录里的手册路径，出错的报错也带；没加载手册照样建得了图", () => {
    ledger.close();
    const launchDir = join(root, ".agent-hub", "state", "launch");
    ledger = createLedger(db, options({ launchDir }));
    const note = taskGraphManualNote(launchDir, lin.sessionId);
    expect(note).toContain(join(launchDir, String(lin.sessionId), "skills", "fusa-task-graph", "SKILL.md"));
    const created = ledger.hubCall(lin.sessionId, "graph.create", { specJson: JSON.stringify({ title: "导出", nodes: [{ key: "a", title: "实现" }, { key: "b", title: "审查", deps: ["a"] }] }) });
    expect(created.text.endsWith(`\n\n${note}`)).toBe(true);
    expect(created.text.split(note)).toHaveLength(2);
    const patched = ledger.hubCall(lin.sessionId, "graph.patch", { graphId: created.data.graph.id, specJson: JSON.stringify({ addNodes: [{ key: "c", title: "发布", deps: ["b"] }] }) });
    expect(patched.text.endsWith(`\n\n${note}`)).toBe(true);
    let message = "";
    try {
      ledger.hubCall(lin.sessionId, "graph.create", { specJson: JSON.stringify({ title: "环", nodes: [{ key: "x", title: "x", deps: ["y"] }, { key: "y", title: "y", deps: ["x"] }] }) });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("环");
    expect(message.endsWith(`\n${note}`)).toBe(true);
    // 别的 graph 命令不带（只在建图、改图的当下提醒）
    expect(ledger.hubCall(lin.sessionId, "graph.show", { graphId: created.data.graph.id }).text).not.toContain(note);
  });

  it("hub status：手里有活跃的图才带手册路径（换了会话、压缩丢了前文之后靠它找回来）", () => {
    ledger.close();
    const launchDir = join(root, ".agent-hub", "state", "launch");
    ledger = createLedger(db, options({ launchDir }));
    const note = taskGraphManualNote(launchDir, lin.sessionId);
    expect(ledger.hubCall(lin.sessionId, "status", {}).text).not.toContain("任务图手册");
    ledger.hubCall(lin.sessionId, "graph.create", { specJson: JSON.stringify({ title: "导出", nodes: [{ key: "a", title: "实现" }, { key: "b", title: "审查", deps: ["a"] }] }) });
    const status = ledger.hubCall(lin.sessionId, "status", {}).text;
    expect(status).toContain("任务图（1 张，要你动手的排前面）：");
    expect(status.endsWith(`\n${note}`)).toBe(true);
  });
});

describe("TaskNode.waitReason lifecycle", () => {
  function failWorkerTurn(workerId: number, interrupted: boolean) {
    const workerSession = db.get<{ id: number; conversation_id: number }>(
      "SELECT id, conversation_id FROM agent_sessions WHERE worker_id = ? ORDER BY generation DESC LIMIT 1",
      workerId,
    )!;
    const msg = db.get<{ id: number }>(
      "SELECT id FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1",
      workerSession.conversation_id,
    )!;
    ledger.applyDriverEvent(workerSession.id, { type: "message.delivered", messageIds: [msg.id], at: now });
    ledger.applyDriverEvent(workerSession.id, { type: "message.processing", messageIds: [msg.id], at: now });
    if (interrupted) ledger.requestStop(workerSession.conversation_id);
    ledger.applyDriverEvent(workerSession.id, {
      type: "turn.ended",
      ok: false,
      interrupted,
      error: {
        subtype: interrupted ? "interrupted" : "runtime_error",
        message: interrupted ? "stopped by user" : "process exited with code 1",
      },
      messageIds: [msg.id],
      durationMs: 25,
      at: ++now,
    });
  }

  it("distinguishes flagged, failed, stopped, and normal waiting_pm and clears waitReason on resume or skip", () => {
    const { graph } = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "Wait reason coverage",
        nodes: [
          { key: "impl", title: "Implement feature" },
          { key: "review", title: "Review feature", deps: ["impl"] },
        ],
      }),
    }).data;
    const nodeOf = (key: string) =>
      ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph.nodes.find((n) => n.key === key)!;

    expect(nodeOf("impl").waitReason).toBeUndefined();

    const w1 = ledger.hubCall(lin.sessionId, "worker.start", { title: "Try 1", task: "Do impl", node: "impl", noWorktree: true }).data.worker;
    finishWorkerTurn(w1.id, "有问题", "Needs PM scope call");
    expect(nodeOf("impl")).toMatchObject({ status: "waiting", waitingFor: "pm", waitReason: "flagged" });

    const w1Dev = ledger.hubCall(lin.sessionId, "worker.start", { title: "Try 1b", task: "Do impl with deviation", node: "impl", noWorktree: true }).data.worker;
    expect(nodeOf("impl").waitReason).toBeUndefined();
    finishWorkerTurn(w1Dev.id, "做完了", "Used alternative API", "abc1234", { deviation: "Switched to async endpoint" });
    expect(nodeOf("impl")).toMatchObject({ status: "waiting", waitingFor: "pm", waitReason: "flagged" });

    const w1GiveUp = ledger.hubCall(lin.sessionId, "worker.start", { title: "Try 1c", task: "Give up", node: "impl", noWorktree: true }).data.worker;
    finishWorkerTurn(w1GiveUp.id, "放弃了", "Cannot access required service");
    expect(nodeOf("impl")).toMatchObject({ status: "waiting", waitingFor: "pm", waitReason: "failed" });

    const w1BadFmt = ledger.hubCall(lin.sessionId, "worker.start", { title: "Try 1d", task: "Unformatted reply", node: "impl", noWorktree: true }).data.worker;
    finishWorkerTurn(w1BadFmt.id, "做完了", "ignored", "abc1234", { rawText: "plain reply without report block" });
    expect(nodeOf("impl")).toMatchObject({ status: "waiting", waitingFor: "pm", waitReason: "failed" });

    const w2 = ledger.hubCall(lin.sessionId, "worker.start", { title: "Try 2", task: "Retry impl", node: "impl", noWorktree: true }).data.worker;
    expect(nodeOf("impl")).toMatchObject({ status: "running", waitingFor: null });
    expect(nodeOf("impl").waitReason).toBeUndefined();

    failWorkerTurn(w2.id, true);
    expect(nodeOf("impl")).toMatchObject({ status: "waiting", waitingFor: "pm", waitReason: "stopped" });

    const w3 = ledger.hubCall(lin.sessionId, "worker.start", { title: "Try 3", task: "Retry impl again", node: "impl", noWorktree: true }).data.worker;
    failWorkerTurn(w3.id, false);
    expect(nodeOf("impl")).toMatchObject({ status: "waiting", waitingFor: "pm", waitReason: "failed" });

    const w4 = ledger.hubCall(lin.sessionId, "worker.start", { title: "Try 4", task: "Finish impl", node: "impl", noWorktree: true }).data.worker;
    finishWorkerTurn(w4.id, "做完了", "All tests green");
    expect(nodeOf("impl")).toMatchObject({ status: "done", waitingFor: null });
    expect(nodeOf("impl").waitReason).toBeUndefined();
    expect(nodeOf("review")).toMatchObject({ status: "waiting", waitingFor: "pm" });
    expect(nodeOf("review").waitReason).toBeUndefined();

    const wRev = ledger.hubCall(lin.sessionId, "worker.start", { title: "Review 1", task: "Review impl", node: "review", noWorktree: true }).data.worker;
    finishWorkerTurn(wRev.id, "有问题", "Found blocker");
    expect(nodeOf("review")).toMatchObject({ status: "waiting", waitingFor: "pm", waitReason: "flagged" });

    ledger.hubCall(lin.sessionId, "worker.end", { workerId: wRev.id });
    ledger.hubCall(lin.sessionId, "graph.skip", { graphId: graph.id, nodeKey: "review", reason: "Superseded" });
    expect(nodeOf("review")).toMatchObject({ status: "done", skipped: true });
    expect(nodeOf("review").waitReason).toBeUndefined();
  });

  it("marks forced background-interrupted turns as failed even when the draft report said problem", () => {
    const { graph } = ledger.hubCall(lin.sessionId, "graph.create", {
      specJson: JSON.stringify({ title: "Forced stop test", nodes: [{ key: "impl", title: "Run build" }] }),
    }).data;
    const w = ledger.hubCall(lin.sessionId, "worker.start", { title: "Build worker", task: "Run build", node: "impl", noWorktree: true }).data.worker;
    const workerSession = db.get<{ id: number; conversation_id: number }>(
      "SELECT id, conversation_id FROM agent_sessions WHERE worker_id = ? ORDER BY generation DESC LIMIT 1",
      w.id,
    )!;
    const msg = db.get<{ id: number }>(
      "SELECT id FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1",
      workerSession.conversation_id,
    )!;
    ledger.applyDriverEvent(workerSession.id, { type: "message.delivered", messageIds: [msg.id], at: now });
    ledger.applyDriverEvent(workerSession.id, { type: "message.processing", messageIds: [msg.id], at: now });
    ledger.applyDriverEvent(workerSession.id, {
      type: "agent.text",
      uuid: `u-bg-${++now}`,
      text: `${REPORT_START}\n状态: 有问题\n摘要: 等待后台任务\n提交: 无\n测试: 未完\n偏离: 无\n问题: 无\n${REPORT_END}`,
      at: now,
    });
    ledger.applyDriverEvent(workerSession.id, { type: "background.changed", count: 1, at: now });
    ledger.applyDriverEvent(workerSession.id, {
      type: "turn.ended",
      ok: true,
      interrupted: false,
      messageIds: [msg.id],
      durationMs: 50,
      at: now,
    });
    ledger.applyDriverEvent(workerSession.id, {
      type: "session.exited",
      reason: "idle",
      exitCode: 0,
      signal: null,
      hadResult: true,
      messageIds: [],
      at: ++now,
    });
    const node = ledger.hubCall(lin.sessionId, "graph.show", { graphId: graph.id }).data.graph.nodes[0]!;
    expect(node).toMatchObject({ status: "waiting", waitingFor: "pm", waitReason: "failed" });
  });
});
