import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Change } from "../../shared/api.ts";
import type { ConversationId, PmId, SessionId, TaskGraph, TaskNode, WorkerId } from "../../shared/domain.ts";
import { HUB_EXIT } from "../../shared/hub.ts";
import { launchFingerprint } from "../../shared/launch.ts";
import { MAX_GRAPH_NODES, MAX_STEP_BRIEF_CHARS, TASK_GRAPH_SKILL_MAX_BYTES } from "../../shared/limits.ts";
import { taskGraphSkillBody, taskGraphSkillCatalogEntry, taskGraphSkillMarkdown } from "../../shared/task-graph-skill.ts";
import { AGENT_VENDORS } from "../../shared/vendors.ts";
import { runHub } from "../../hub/cli.ts";
import { parseCommand } from "../../hub/parse.ts";
import { buildFingerprintPrompt } from "../prompt.ts";
import { openDatabase } from "../store/db.ts";
import { migrate, type Db } from "../store/index.ts";
import { projectContext } from "../test-helpers.ts";
import { createResolveFolder } from "./files.ts";
import { createLedger, type SqliteLedger } from "./index.ts";
import { formatUpdatedWaitingPmHint } from "./task-graphs/patch.ts";

function stateOf(node: Pick<TaskNode, "status" | "waitingFor" | "skipped">): string {
  if (node.status === "waiting") return `waiting:${node.waitingFor}`;
  return node.status === "done" && node.skipped ? "skipped" : node.status;
}

async function invokeHub(argv: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await runHub({
    argv,
    env: {},
    cwd: "/work/demo",
    stdin: () => Readable.from([]),
    stdout: { write: (chunk: string) => { stdout += chunk; } },
    stderr: { write: (chunk: string) => { stderr += chunk; } },
  });
  return { code, stdout, stderr };
}

interface PatchTestFixture {
  root: string;
  dbFile: string;
  db: Db;
  ledger: SqliteLedger;
  lin: { pmId: PmId; conversationId: ConversationId; sessionId: SessionId; folder: string };
  changes: Change[];
  setOsSandboxed: (value: boolean) => void;
  firstWorkerMessage: (workerId: WorkerId) => string;
  showGraph: (graphId: number) => TaskGraph;
  reopenLedger: () => SqliteLedger;
  close: () => void;
}

function createPatchTestFixture(): PatchTestFixture {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-hub-patch-split-")));
  const dbFile = join(root, "hub.sqlite");
  const dataHome = join(root, ".agent-hub");
  const folder = join(root, "work", "app");
  mkdirSync(folder, { recursive: true });
  const realFolder = realpathSync.native(folder);

  let now = 50_000;
  let osSandboxed = true;
  const db = openDatabase(dbFile);
  migrate(db);

  const changes: Change[] = [];
  const makeLedger = (targetDb: Db): SqliteLedger => {
    const instance = createLedger(targetDb, {
      now: () => ++now,
      pmHomeRoot: join(dataHome, "pm-home"),
      dataHome,
      worktreesDir: join(dataHome, "worktrees"),
      launchDir: join(dataHome, "state", "launch"),
      setupLogsDir: join(dataHome, "state", "logs", "setup"),
      userHome: root,
      resolveFolder: createResolveFolder({ dataHome, userHome: root }),
      osSandboxed: () => osSandboxed,
    });
    instance.onChange((c) => changes.push(c));
    return instance;
  };

  let ledger = makeLedger(db);
  const created = ledger.createPm({ name: "小林", mode: "manage_only", persona: "", folder: realFolder });
  const lin = {
    pmId: created.pm.id,
    conversationId: created.conversation.id,
    sessionId: created.sessionId,
    folder: realFolder,
  };
  changes.length = 0;

  let activeDb = db;
  return {
    root,
    dbFile,
    get db() {
      return activeDb;
    },
    get ledger() {
      return ledger;
    },
    lin,
    changes,
    setOsSandboxed: (value) => {
      osSandboxed = value;
    },
    firstWorkerMessage: (workerId) => {
      const sess = activeDb.get<{ conversation_id: number }>(
        "SELECT conversation_id FROM agent_sessions WHERE worker_id = ? ORDER BY generation DESC LIMIT 1",
        workerId,
      )!;
      return activeDb.get<{ text: string }>(
        "SELECT text FROM messages WHERE conversation_id = ? ORDER BY id ASC LIMIT 1",
        sess.conversation_id,
      )!.text;
    },
    showGraph: (graphId) => ledger.hubCall(lin.sessionId, "graph.show", { graphId }).data.graph,
    reopenLedger: () => {
      ledger.close();
      activeDb.close();
      activeDb = openDatabase(dbFile);
      migrate(activeDb);
      ledger = makeLedger(activeDb);
      ledger.recoverAfterRestart();
      return ledger;
    },
    close: () => {
      ledger.close();
      activeDb.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("new behavior: separate graph.patch updateSteps from Worker dispatch (expected to fail before implementation)", () => {
  let f: PatchTestFixture;

  beforeEach(() => {
    f = createPatchTestFixture();
  });

  afterEach(() => {
    f.close();
  });

  it("S1a & S5: updateSteps adding brief to a waiting:pm step with empty workerIds keeps waiting:pm, updates snapshot, prints start hint, then worker start --node launches with that brief", () => {
    const graph = f.ledger.hubCall(f.lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "补说明再手动启动",
        goal: "整张图共享目标：先补清步骤说明，再显式启动。",
        steps: [{ key: "s1", title: "第一步" }],
      }),
    }).data.graph;
    expect(stateOf(graph.nodes[0]!)).toBe("waiting:pm");
    expect(graph.nodes[0]!.workerIds).toEqual([]);

    f.changes.length = 0;
    const patched = f.ledger.hubCall(f.lin.sessionId, "graph.patch", {
      graphId: graph.id,
      specJson: JSON.stringify({
        updateSteps: [{ key: "s1", brief: "按新补充的步骤说明执行。" }],
      }),
    });

    const nodeAfterPatch = patched.data.graph.nodes[0]!;
    expect(stateOf(nodeAfterPatch)).toBe("waiting:pm");
    expect(nodeAfterPatch.activeWorkerId).toBeNull();
    expect(nodeAfterPatch.workerIds).toEqual([]);
    expect(nodeAfterPatch.brief).toBe("按新补充的步骤说明执行。");

    // S5: fresh snapshot and task_graph.updated change event reflect waiting:pm with no active worker.
    const snapNode = f.ledger.snapshot().activeTaskGraphs.find((g) => g.id === graph.id)!.nodes[0]!;
    expect(stateOf(snapNode)).toBe("waiting:pm");
    expect(snapNode.activeWorkerId).toBeNull();
    const graphEvents = f.changes.filter(
      (c): c is Extract<Change, { type: "task_graph.updated" }> =>
        c.type === "task_graph.updated" && c.data.graph.id === graph.id,
    );
    expect(graphEvents.length).toBeGreaterThan(0);
    expect(stateOf(graphEvents.at(-1)!.data.graph.nodes[0]!)).toBe("waiting:pm");

    // Receipt explicitly states updateSteps does not auto-start and points to hub worker start --node.
    expect(patched.text).not.toContain("已自动开工");
    expect(patched.text).toContain("updateSteps");
    expect(patched.text).toContain(`hub worker start --node s1 --graph ${graph.id}`);

    // Turn 2: explicit hub worker start --node without title or task launches with the stored brief and goal.
    const started = f.ledger.hubCall(f.lin.sessionId, "worker.start", {
      node: "s1",
      graphId: graph.id,
      noWorktree: true,
    }).data.worker;
    const nodeAfterStart = f.showGraph(graph.id).nodes[0]!;
    expect(stateOf(nodeAfterStart)).toBe("running");
    expect(nodeAfterStart.activeWorkerId).toBe(started.id);
    const firstMsg = f.firstWorkerMessage(started.id);
    expect(firstMsg).toContain("整张图共享目标：先补清步骤说明，再显式启动。");
    expect(firstMsg).toContain("按新补充的步骤说明执行。");
  });

  it("S1b: updateSteps editing title or vendor on a waiting:pm step that already has a brief never retries auto-dispatch", () => {
    f.setOsSandboxed(false);
    const graph = f.ledger.hubCall(f.lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "失败后改配置不误重派",
        steps: [{ key: "s1", title: "旧标题", brief: "已有说明" }],
      }),
    }).data.graph;
    expect(stateOf(graph.nodes[0]!)).toBe("waiting:pm");
    expect(graph.nodes[0]!.workerIds).toEqual([]);

    f.setOsSandboxed(true);
    const patched = f.ledger.hubCall(f.lin.sessionId, "graph.patch", {
      graphId: graph.id,
      specJson: JSON.stringify({
        updateSteps: [{ key: "s1", title: "新标题", vendor: "codex" }],
      }),
    });

    expect(stateOf(patched.data.graph.nodes[0]!)).toBe("waiting:pm");
    expect(patched.data.graph.nodes[0]!.activeWorkerId).toBeNull();
    expect(patched.data.graph.nodes[0]!.title).toBe("新标题");
    expect(patched.data.graph.nodes[0]!.vendor).toBe("codex");
    expect(patched.text).not.toContain("已自动开工");
  });

  it("S2: daemon restart after updateSteps preserves waiting:pm and updated brief without auto-dispatching", () => {
    const graph = f.ledger.hubCall(f.lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "重启中断测试",
        goal: "跨重启保持 waiting:pm。",
        steps: [{ key: "s1", title: "等待步骤" }],
      }),
    }).data.graph;

    f.ledger.hubCall(f.lin.sessionId, "graph.patch", {
      graphId: graph.id,
      specJson: JSON.stringify({
        updateSteps: [{ key: "s1", brief: "重启后显式开工的说明。" }],
      }),
    });
    expect(stateOf(f.showGraph(graph.id).nodes[0]!)).toBe("waiting:pm");

    f.reopenLedger();

    const afterRestart = f.showGraph(graph.id).nodes[0]!;
    expect(stateOf(afterRestart)).toBe("waiting:pm");
    expect(afterRestart.activeWorkerId).toBeNull();
    expect(afterRestart.brief).toBe("重启后显式开工的说明。");

    const started = f.ledger.hubCall(f.lin.sessionId, "worker.start", {
      node: "s1",
      graphId: graph.id,
      noWorktree: true,
    }).data.worker;
    expect(stateOf(f.showGraph(graph.id).nodes[0]!)).toBe("running");
    expect(f.firstWorkerMessage(started.id)).toContain("重启后显式开工的说明。");
  });

  it("S3a: updateSteps on a waiting:pm slotted step does not auto-queue it; explicit worker start --node queues it behind pending waiters", () => {
    const graphB = f.ledger.hubCall(f.lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "图乙（先停在 waiting:pm）",
        steps: [{ key: "run", title: "待补说明", slot: "real-env" }],
      }),
    }).data.graph;
    expect(stateOf(graphB.nodes[0]!)).toBe("waiting:pm");

    const graphA = f.ledger.hubCall(f.lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "图甲（占名额）",
        steps: [{ key: "run", title: "持有名额", brief: "先跑", slot: "real-env" }],
      }),
    }).data.graph;
    const holderId = graphA.nodes[0]!.activeWorkerId!;
    expect(stateOf(graphA.nodes[0]!)).toBe("running");

    const graphC = f.ledger.hubCall(f.lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "图丙（pending 排第 1 位）",
        steps: [{ key: "run", title: "排队步骤", brief: "初始排队说明", slot: "real-env" }],
      }),
    }).data.graph;
    expect(graphC.nodes[0]).toMatchObject({ status: "pending", slotQueue: { position: 1 } });

    // Patching graph B (waiting:pm) must keep waiting:pm and NOT enqueue into slot real-env.
    f.ledger.hubCall(f.lin.sessionId, "graph.patch", {
      graphId: graphB.id,
      specJson: JSON.stringify({
        updateSteps: [{ key: "run", brief: "补说明后再手动排队" }],
      }),
    });
    const bAfterPatch = f.showGraph(graphB.id).nodes[0]!;
    expect(stateOf(bAfterPatch)).toBe("waiting:pm");
    expect(bAfterPatch.slotQueue).toBeUndefined();

    // Patching graph C (pending queued) keeps position 1 and updates brief for when slot frees.
    f.ledger.hubCall(f.lin.sessionId, "graph.patch", {
      graphId: graphC.id,
      specJson: JSON.stringify({
        updateSteps: [{ key: "run", brief: "排队中更新后的说明" }],
      }),
    });
    expect(f.showGraph(graphC.id).nodes[0]).toMatchObject({ status: "pending", slotQueue: { position: 1 } });

    // Explicit worker start --node on graph B queues it at position 2.
    const queuedRes = f.ledger.hubCall(f.lin.sessionId, "worker.start", {
      node: "run",
      graphId: graphB.id,
    });
    expect(queuedRes.text).toContain("排在第 2 位");
    expect(f.showGraph(graphB.id).nodes[0]).toMatchObject({ status: "pending", slotQueue: { position: 2 } });

    // Ending graph A dispatches graph C with its updated brief; ending graph C dispatches graph B with its updated brief.
    f.ledger.hubCall(f.lin.sessionId, "worker.end", { workerId: holderId });
    const cRunning = f.showGraph(graphC.id).nodes[0]!;
    expect(stateOf(cRunning)).toBe("running");
    expect(f.firstWorkerMessage(cRunning.activeWorkerId!)).toContain("排队中更新后的说明");
    expect(f.showGraph(graphB.id).nodes[0]).toMatchObject({ status: "pending", slotQueue: { position: 1 } });

    f.ledger.hubCall(f.lin.sessionId, "worker.end", { workerId: cRunning.activeWorkerId! });
    const bRunning = f.showGraph(graphB.id).nodes[0]!;
    expect(stateOf(bRunning)).toBe("running");
    expect(f.firstWorkerMessage(bRunning.activeWorkerId!)).toContain("补说明后再手动排队");
  });

  it("S6 & S7: formatUpdatedWaitingPmHint contract, 32-step volume patch, and dirty SQLite rows keep waiting without dispatching", () => {
    const steps = Array.from({ length: MAX_GRAPH_NODES }, (_, idx) => ({
      key: `s${idx + 1}`,
      title: `步骤 ${idx + 1}`,
      deps: [] as string[],
    }));
    const fullGraph = f.ledger.hubCall(f.lin.sessionId, "graph.create", {
      specJson: JSON.stringify({ title: "满载 32 步", steps }),
    }).data.graph;

    expect(formatUpdatedWaitingPmHint(fullGraph, new Set())).toBe("");
    const singleHint = formatUpdatedWaitingPmHint(fullGraph, new Set(["s1"]));
    expect(singleHint).toContain("s1");
    expect(singleHint).toContain(`hub worker start --node s1 --graph ${fullGraph.id}`);
    expect(singleHint).not.toContain("\u00b7");

    const patchedFull = f.ledger.hubCall(f.lin.sessionId, "graph.patch", {
      graphId: fullGraph.id,
      specJson: JSON.stringify({
        updateSteps: steps.map((s) => ({ key: s.key, brief: `说明 ${s.key}` })),
      }),
    });
    expect(patchedFull.data.graph.nodes.every((n) => stateOf(n) === "waiting:pm" && n.activeWorkerId === null)).toBe(true);
    expect(patchedFull.text).toContain(`hub worker start --node s1 --graph ${fullGraph.id}`);

    // S7: dirty legacy SQLite row (corrupt worker_ids_json and null waiting_for on waiting status).
    const dirtyGraph = f.ledger.hubCall(f.lin.sessionId, "graph.create", {
      specJson: JSON.stringify({ title: "脏数据行", steps: [{ key: "dirty", title: "脏步骤" }] }),
    }).data.graph;
    f.db.exec("PRAGMA ignore_check_constraints = ON");
    try {
      f.db.run(
        "UPDATE task_graph_steps SET worker_ids_json = 'not-json', waiting_for = NULL WHERE graph_id = ? AND node_key = 'dirty'",
        dirtyGraph.id,
      );
    } finally {
      f.db.exec("PRAGMA ignore_check_constraints = OFF");
    }
    const patchedDirty = f.ledger.hubCall(f.lin.sessionId, "graph.patch", {
      graphId: dirtyGraph.id,
      specJson: JSON.stringify({ updateSteps: [{ key: "dirty", brief: "修补后的说明" }] }),
    }).data.graph;
    expect(patchedDirty.nodes[0]!.status).toBe("waiting");
    expect(patchedDirty.nodes[0]!.activeWorkerId).toBeNull();
    expect(patchedDirty.nodes[0]!.brief).toBe("修补后的说明");
  });

  it("S8, S9, S10: Task Graph manual and hub CLI help clearly separate updateSteps from dispatch within byte budgets", async () => {
    const body = taskGraphSkillBody();
    const md = taskGraphSkillMarkdown();
    expect(Buffer.byteLength(md, "utf8")).toBeLessThanOrEqual(TASK_GRAPH_SKILL_MAX_BYTES);

    // Manual must explicitly state updateSteps does not auto-start waiting steps, while addSteps/doneSteps/skipSteps auto-advance.
    expect(body).toMatch(/updateSteps[^。\n]*不会自动(?:开工|启动)/u);
    expect(body).toMatch(/addSteps[^。\n]*doneSteps[^。\n]*skipSteps|doneSteps[^。\n]*skipSteps[^。\n]*自动推进/u);
    expect(body).toMatch(/worker start --node[^。\n]*(?:已有\s*`?brief`?|brief)/u);

    const patchHelp = await invokeHub(["help", "graph", "patch"]);
    expect(patchHelp.code).toBe(HUB_EXIT.ok);
    expect(patchHelp.stdout).toMatch(/updateSteps[^。\n]*不会自动(?:开工|启动)/u);
    expect(patchHelp.stdout).toContain("worker start --node");
    expect(patchHelp.stdout).toMatch(/addSteps[^。\n]*(?:自动开工|自动推进)/u);

    const startHelp = await invokeHub(["help", "worker", "start"]);
    expect(startHelp.code).toBe(HUB_EXIT.ok);
    expect(startHelp.stdout).toMatch(/已有\s*brief[^。\n]*--title/u);

    const indexHelp = await invokeHub(["help"]);
    expect(indexHelp.code).toBe(HUB_EXIT.ok);
    expect(Buffer.byteLength(indexHelp.stdout, "utf8")).toBeLessThan(4_096);
  });
});

describe("regression: unchanged graph.patch, slot, worker.start, and prompt-cache behavior (must pass before and after implementation)", () => {
  let f: PatchTestFixture;

  beforeEach(() => {
    f = createPatchTestFixture();
  });

  afterEach(() => {
    f.close();
  });

  it("R1: waiting:pm step with prior workerIds stays waiting:pm on updateSteps and worker start --node takes over with the updated brief", () => {
    const graph = f.ledger.hubCall(f.lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "前任收工后改说明再换人",
        goal: "共享目标。",
        steps: [{ key: "impl", title: "实现", brief: "初版说明" }],
      }),
    }).data.graph;
    const w1 = graph.nodes[0]!.activeWorkerId!;
    f.ledger.hubCall(f.lin.sessionId, "worker.end", { workerId: w1 });
    expect(stateOf(f.showGraph(graph.id).nodes[0]!)).toBe("waiting:pm");

    const patched = f.ledger.hubCall(f.lin.sessionId, "graph.patch", {
      graphId: graph.id,
      specJson: JSON.stringify({ updateSteps: [{ key: "impl", brief: "修订后的接手说明" }] }),
    }).data.graph;
    expect(stateOf(patched.nodes[0]!)).toBe("waiting:pm");
    expect(patched.nodes[0]!.activeWorkerId).toBeNull();
    expect(patched.nodes[0]!.workerIds).toEqual([w1]);

    const w2 = f.ledger.hubCall(f.lin.sessionId, "worker.start", {
      node: "impl",
      graphId: graph.id,
      noWorktree: true,
    }).data.worker;
    expect(w2.id).not.toBe(w1);
    expect(f.firstWorkerMessage(w2.id)).toContain("修订后的接手说明");
  });

  it("R2: pending step updated via updateSteps stays pending until upstream finishes, then auto-dispatches with updated brief", () => {
    const graph = f.ledger.hubCall(f.lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "未轮到步骤改说明",
        steps: [
          { key: "up", title: "上游" },
          { key: "down", title: "下游", deps: ["up"] },
        ],
      }),
    }).data.graph;
    expect(stateOf(graph.nodes[1]!)).toBe("pending");

    const afterEdit = f.ledger.hubCall(f.lin.sessionId, "graph.patch", {
      graphId: graph.id,
      specJson: JSON.stringify({ updateSteps: [{ key: "down", brief: "等上游完后自动开工的说明" }] }),
    }).data.graph;
    expect(stateOf(afterEdit.nodes[1]!)).toBe("pending");
    expect(afterEdit.nodes[1]!.activeWorkerId).toBeNull();

    f.ledger.hubCall(f.lin.sessionId, "graph.done", { graphId: graph.id, nodeKey: "up" });
    const afterDone = f.showGraph(graph.id).nodes.find((n) => n.key === "down")!;
    expect(stateOf(afterDone)).toBe("running");
    expect(f.firstWorkerMessage(afterDone.activeWorkerId!)).toContain("等上游完后自动开工的说明");
  });

  it("R3: addSteps, doneSteps, skipSteps, waiting:user preservation, addEdges retraction, slot:null dequeue, and atomic limit rejection keep existing semantics", () => {
    const graph = f.ledger.hubCall(f.lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "综合不变式",
        steps: [
          { key: "a", title: "步骤 A" },
          { key: "b", title: "步骤 B", brief: "B 说明", deps: ["a"] },
          { key: "c", title: "步骤 C", deps: [] },
          { key: "d", title: "步骤 D", brief: "D 说明", deps: ["c"] },
          { key: "ask-step", title: "拍板步", deps: [] },
        ],
      }),
    }).data.graph;

    // waiting:user ask card preserved on updateSteps.
    f.ledger.hubCall(f.lin.sessionId, "ask", { graphId: graph.id, node: "ask-step", text: "选哪个？", options: ["甲", "乙"] });
    const askUpdated = f.ledger.hubCall(f.lin.sessionId, "graph.patch", {
      graphId: graph.id,
      specJson: JSON.stringify({ updateSteps: [{ key: "ask-step", title: "拍板步（改标题）" }] }),
    }).data.graph;
    expect(stateOf(askUpdated.nodes.find((n) => n.key === "ask-step")!)).toBe("waiting:user");

    // addSteps ready brief step + doneSteps + skipSteps auto-advance downstream.
    const advanced = f.ledger.hubCall(f.lin.sessionId, "graph.patch", {
      graphId: graph.id,
      specJson: JSON.stringify({
        addSteps: [{ key: "fresh", title: "新增就绪", brief: "立即自动开工", deps: [] }],
        doneSteps: ["a"],
        skipSteps: ["c"],
      }),
    }).data.graph;
    expect(stateOf(advanced.nodes.find((n) => n.key === "fresh")!)).toBe("running");
    expect(stateOf(advanced.nodes.find((n) => n.key === "b")!)).toBe("running");
    expect(stateOf(advanced.nodes.find((n) => n.key === "d")!)).toBe("running");

    // addEdges with incomplete upstream retracts a never-worked waiting:pm step to pending.
    const gRetract = f.ledger.hubCall(f.lin.sessionId, "graph.create", {
      specJson: JSON.stringify({ title: "回退 pending", steps: [{ key: "target", title: "目标" }] }),
    }).data.graph;
    expect(stateOf(gRetract.nodes[0]!)).toBe("waiting:pm");
    const retracted = f.ledger.hubCall(f.lin.sessionId, "graph.patch", {
      graphId: gRetract.id,
      specJson: JSON.stringify({
        addSteps: [{ key: "prep", title: "前置" }],
        addEdges: [{ from: "prep", to: "target" }],
      }),
    }).data.graph;
    expect(stateOf(retracted.nodes.find((n) => n.key === "target")!)).toBe("pending");

    // Clearing slot: null on a pending slot-queued step starts it immediately.
    const gSlot1 = f.ledger.hubCall(f.lin.sessionId, "graph.create", {
      specJson: JSON.stringify({ title: "占槽", steps: [{ key: "x", title: "占", brief: "占", slot: "s-only" }] }),
    }).data.graph;
    const gSlot2 = f.ledger.hubCall(f.lin.sessionId, "graph.create", {
      specJson: JSON.stringify({ title: "等槽", steps: [{ key: "x", title: "等", brief: "等", slot: "s-only" }] }),
    }).data.graph;
    expect(gSlot2.nodes[0]).toMatchObject({ status: "pending", slotQueue: { position: 1, holder: { graphId: gSlot1.id } } });
    f.ledger.hubCall(f.lin.sessionId, "graph.patch", {
      graphId: gSlot2.id,
      specJson: JSON.stringify({ updateSteps: [{ key: "x", slot: null }] }),
    });
    expect(stateOf(f.showGraph(gSlot2.id).nodes[0]!)).toBe("running");

    // Malformed / over-limit patch fails atomically without mutating state.
    expect(() =>
      f.ledger.hubCall(f.lin.sessionId, "graph.patch", {
        graphId: gRetract.id,
        specJson: JSON.stringify({ updateSteps: [{ key: "prep", brief: "超".repeat(MAX_STEP_BRIEF_CHARS + 1) }] }),
      }),
    ).toThrow(/这次改图没有生效/);
    expect(f.showGraph(gRetract.id).nodes.find((n) => n.key === "prep")?.brief).toBeNull();
  });

  it("R4: CLI parser and ledger worker.start --node accept omitting --title and --stdin when step already has a brief", () => {
    const parsed = parseCommand(["worker", "start", "--node", "s1"], {}, "/work/demo");
    expect(parsed).toMatchObject({ command: "worker.start", body: { node: "s1" }, textSource: null, textOptional: true });

    f.setOsSandboxed(false);
    const graph = f.ledger.hubCall(f.lin.sessionId, "graph.create", {
      specJson: JSON.stringify({
        title: "免重传正文开工",
        goal: "总目标。",
        steps: [{ key: "s1", title: "已有简述", brief: "预设步骤说明。" }],
      }),
    }).data.graph;
    expect(stateOf(graph.nodes[0]!)).toBe("waiting:pm");

    f.setOsSandboxed(true);
    const w = f.ledger.hubCall(f.lin.sessionId, "worker.start", {
      node: "s1",
      graphId: graph.id,
      noWorktree: true,
      task: "额外补充一句",
    }).data.worker;
    const msg = f.firstWorkerMessage(w.id);
    expect(msg).toContain("预设步骤说明。");
    expect(msg).toContain("额外补充一句");
  });

  it("R5: launch fingerprints stay invariant across all registered vendors", () => {
    const skillEntry = taskGraphSkillCatalogEntry();
    for (const vendor of AGENT_VENDORS) {
      const ctx = projectContext({ pm: { ...projectContext().pm, vendor } });
      const fp1 = launchFingerprint({ prompt: buildFingerprintPrompt(ctx, "/work/app"), settings: "", skills: skillEntry });
      const fp2 = launchFingerprint({ prompt: buildFingerprintPrompt(ctx, "/work/app"), settings: "", skills: skillEntry });
      expect(fp1, vendor).toBe(fp2);
    }
  });
});
