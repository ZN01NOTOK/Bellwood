import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SANDBOX_APPROVAL } from "../../test/sandbox-approval-fixture.ts";
import type { DeviceInfo, StateSnapshot, TaskGraph, TaskNode } from "../shared/index.ts";
import { App } from "./App.tsx";
import * as ActiveTabMod from "./components/ActiveTab.tsx";
import { WORK_CAPABILITIES, type WorkQuery } from "../shared/task-groups.ts";
import { WorkWindowServer } from "./test-work-window.ts";
import { SETTLE_MS } from "./limits.ts";
import { pointerClick } from "./test-pointer.ts";
import * as Home from "./next/workbench/work/WorkHome.tsx";
import { StepUserActionCard } from "./components/GraphActions.tsx";
import { GraphSlotQueueRows } from "./components/GraphSlotQueueRows.tsx";
import {
  FakeApi,
  changeOf,
  FakeWebSocket,
  installFakeWebSocket,
  makeConvSnapshot,
  makeMessage,
  makePm,
  makeProject,
  makeSession,
  makeSnapshot,
  makeUserMessage,
  makeWorkerConversation,
  makeWorkerLine,
  messageChange,
  sessionChange,
} from "./test-utils.ts";
import { showStepUserCard } from "./work-panel-model.ts";
import { graphSlotQueueOf, WORK_STATUS_META } from "./work-status.ts";

const GRAPH_ID = 7;
const DECIDE_PATH = new RegExp(`^/api/task-graphs/${GRAPH_ID}/nodes/gate/decide$`);
const CANCEL_PATH = new RegExp(`^/api/task-graphs/${GRAPH_ID}/cancel$`);

function makeNode(over: Partial<TaskNode> & Pick<TaskNode, "key" | "title">): TaskNode {
  return {
    status: "pending",
    waitingFor: null,
    skipped: false,
    sortOrder: 0,
    activeWorkerId: null,
    workerIds: [],
    artifact: null,
    gateQuestion: null,
    gateOptions: [],
    gateSummaryMd: null,
    gateRecommended: null,
    gateAskMessageId: null,
    decision: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...over,
  };
}

function graph(): TaskGraph {
  return {
    id: GRAPH_ID,
    projectId: 1,
    pmId: 1,
    conversationId: 1,
    title: "发布流水线",
    status: "active",
    originMsgId: null,
    nodes: [
      makeNode({ key: "build", title: "构建产物", status: "running", sortOrder: 0, activeWorkerId: 3, workerIds: [3] }),
      makeNode({
        key: "gate",
        title: "确认上线",
        status: "waiting",
        waitingFor: "user",
        skipped: false,
        sortOrder: 1,
        gateQuestion: "现在上线吗？",
        gateOptions: ["上线", "再等等"],
        gateRecommended: "上线",
        gateAskMessageId: 99,
      }),
    ],
    edges: [{ fromKey: "build", toKey: "gate" }],
    createdAt: 1_000,
    updatedAt: 1_000,
    completedAt: null,
    readySince: null,
  };
}

/** 项目经理 1（项目 1）：Worker #3（对话 30）绑在任务图节点上，Worker #4（对话 31）是零散的；一条门禁提问、一条独立提问。 */
function graphSnapshot(name = "小林"): StateSnapshot {
  return makeSnapshot({
    pms: [makePm({ id: 1, name })],
    projects: [makeProject({ id: 1, pmId: 1, conversationId: 1 })],
    conversations: [
      makeConvSnapshot(
        [
          makeUserMessage({ id: 1, conversationId: 1, text: "开始吧", createdAt: 5_000 }),
          makeWorkerLine({ id: 10, line: { workerId: 3, workerConversationId: 30, title: "绑图的活" } }),
          makeWorkerLine({ id: 11, line: { workerId: 4, workerConversationId: 31, title: "零散的活" } }),
          makeMessage({ id: 98, text: "独立提问：要不要加日志？", meta: { needsUser: true }, dedupeKey: "ask:1:98" }),
          makeMessage({
            id: 99,
            text: "门禁提问：现在上线吗？",
            meta: { needsUser: true, gateRef: { graphId: GRAPH_ID, nodeKey: "gate" } },
            dedupeKey: "ask:1:99",
          }),
        ],
        { conversation: { id: 1, pmId: 1, title: name } },
      ),
      makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 30, title: "绑图的活" }) }),
      makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 31, title: "零散的活" }) }),
    ],
    sessions: [makeSession({ sessionId: 10, conversationId: 1, pmId: 1, status: "running", activity: "working", step: { type: "text" } })],
    activeTaskGraphs: [graph()],
  });
}

function plainSnapshot(name: string): StateSnapshot {
  return makeSnapshot({
    pms: [makePm({ id: 1, name })],
    conversations: [makeConvSnapshot([makeUserMessage({ id: 1, conversationId: 1, text: `${name}你好` })], { conversation: { id: 1, pmId: 1, title: name } })],
  });
}

function closeChatGateCard(ws: FakeWebSocket, snapshot: StateSnapshot) {
  const closed = snapshot.conversations[0]?.messages.find((item) => item.id === 99);
  if (closed === undefined) throw new Error("Missing gate message");
  snapshot.conversations[0]!.messages = snapshot.conversations[0]!.messages.filter(item => item.id !== 99);
  act(() => ws.push(messageChange(11, "message.updated", { ...closed, meta: { ...closed.meta, answered: true } })));
}

const sidePanel = () => screen.getByRole("complementary", { name: "Work panel" });

beforeAll(async () => { await import("./next/index.tsx"); });

const work = () => screen.getByRole("region", { name: "Work" });
const graphCard = (name = "发布流水线") => within(sidePanel()).getByRole("region", { name });

function desktopWidth(value: number) {
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value });
}

function mobileViewport() {
  desktopWidth(390);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("coarse"), addEventListener() {}, removeEventListener() {},
  }));
}

async function openMobilePanel() {
  await pointerClick(await screen.findByRole("button", { name: /Show work panel/ }));
  expect(await waitFor(sidePanel)).toHaveAttribute("data-layout", "page");
}

async function openMobileGraph(snapshot: StateSnapshot, configure?: (api: FakeApi) => void) {
  mobileViewport();
  const result = await bootSingle(snapshot, configure);
  await openMobilePanel();
  return result;
}

function workServer(server: WorkWindowServer) {
  const answer = fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), location.origin);
    if (!url.pathname.endsWith("/task-groups")) return answer(input, init);
    const query = Object.fromEntries(url.searchParams);
    return server.answer({ ...query, limit: Number(query.limit) || undefined } as WorkQuery).then(page => Response.json(page));
  });
}

async function desktop(snapshot = graphSnapshot(), server = new WorkWindowServer()) {
  const result = await bootSingle({ ...snapshot, workCapabilities: { ...WORK_CAPABILITIES, windows: true } }, () => workServer(server));
  const toggle = await screen.findByRole("button", { name: "Work" });
  if (!screen.queryByRole("region", { name: "Work" })) await pointerClick(toggle);
  await waitFor(work);
  return { ...result, server };
}

beforeEach(() => {
  desktopWidth(1280);
  localStorage.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  Reflect.deleteProperty(document.documentElement, "clientWidth");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function bootSingle(snapshot: StateSnapshot, configure?: (api: FakeApi) => void) {
  window.history.replaceState(null, "", "/#/c/1");
  const api = new FakeApi(snapshot);
  api.install();
  configure?.(api);
  installFakeWebSocket();
  await act(async () => render(<App />));
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  act(() => FakeWebSocket.last.open());
  return { api, ws: FakeWebSocket.last };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("Desktop Work and conversation decisions", () => {
  it("lists each decision and Worker once and opens a bound Worker directly", async () => {
    await desktop();
    const needs = await within(work()).findByRole("region", { name: "Needs you" });
    expect(within(needs).getAllByRole("button")).toHaveLength(2);
    expect(needs).toHaveTextContent("要不要加日志");
    expect(needs).toHaveTextContent("现在上线");
    const progress = within(work()).getByRole("region", { name: "In progress" });
    expect(within(progress).getAllByRole("button", { name: /绑图的活|零散的活/ })).toHaveLength(2);
    expect(within(progress).getAllByRole("button")).toHaveLength(4);
    expect(progress).toHaveTextContent("零散的活");
    await pointerClick(within(progress).getByRole("button", { name: /绑图的活/ }));
    expect(location.hash).toBe("#/w/30");
  });

  it.each([580, 1280])("reveals the conversation decision before opening its bound Worker at %i px", async width => {
    desktopWidth(width);
    const snapshot = graphSnapshot();
    const gate = snapshot.activeTaskGraphs[0]!.nodes[1]!;
    Object.assign(gate, { activeWorkerId: 3, workerIds: [3], gateAskPending: true });
    const { api } = await desktop(snapshot);
    await pointerClick(await within(work()).findByRole("button", { name: /现在上线/ }));
    const question = await screen.findByRole("group", { name: "Question" });
    await waitFor(() => expect(question).toHaveFocus());
    expect(question).toHaveTextContent("现在上线");
    expect(screen.queryByRole("region", { name: "Work" }) !== null).toBe(width === 1280);
    expect(location.hash).toBe("#/c/1");
    expect(api.callsTo("POST", DECIDE_PATH)).toHaveLength(0);
    await act(() => new Promise(resolve => setTimeout(resolve, SETTLE_MS)));
    await pointerClick(within(question).getByRole("button", { name: /再等等/ }));
    await waitFor(() => expect(api.callsTo("POST", DECIDE_PATH)).toHaveLength(1));
    expect(api.callsTo("POST", DECIDE_PATH)[0]!.body).toMatchObject({ choice: "再等等", askMessageId: 99 });
  });

  it("opens a profile instead of Work and returns to the conversation on close", async () => {
    await desktop();
    const chat = screen.getByRole("log").closest("section")!;
    await pointerClick(within(chat).getByRole("heading").querySelector("button")!);
    expect(location.hash).toBe("#/pm/1");
    expect(screen.queryByRole("region", { name: "Work" })).toBeNull();
    await pointerClick((await screen.findByRole("button", { name: /^Memory/ })).closest("section")!.querySelector('[aria-label="Close"]')!);
    expect(location.hash).toBe("#/c/1");
  });

  it("retries cancellation of the active graph only after confirmation", async () => {
    const user = userEvent.setup();
    const { api, ws } = await desktop();
    const cancel = api.cancelTaskGraph;
    api.cancelTaskGraph = () => ({ status: 503, body: { error: "Busy" } });
    const trigger = within(work()).getByRole("button", { name: "More actions for 发布流水线" });
    await user.click(trigger);
    await user.click(await screen.findByRole("menuitem", { name: /Cancel graph/ }));
    const confirm = await screen.findByRole("alertdialog", { name: "Cancel graph" });
    expect(confirm).toHaveTextContent("发布流水线");
    expect(api.callsTo("POST", CANCEL_PATH)).toHaveLength(0);
    await pointerClick(within(confirm).getByRole("button", { name: "Cancel graph" }));
    await within(confirm).findByRole("alert");
    expect(api.callsTo("POST", CANCEL_PATH)).toHaveLength(1);
    api.cancelTaskGraph = cancel;
    await pointerClick(within(confirm).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(confirm).not.toBeInTheDocument());
    expect(api.callsTo("POST", CANCEL_PATH)).toHaveLength(2);
    act(() => ws.push(changeOf(11, "task_graph.updated", { graph: { ...graph(), status: "cancelled", completedAt: 4_000 } })));
    await waitFor(() => expect(trigger).not.toBeInTheDocument());
  });

  it("withdraws graph cancellation while the computer cannot take writes", async () => {
    const { ws, api } = await desktop();
    const menu = () => screen.queryByRole("button", { name: "More actions for 发布流水线" });
    await pointerClick(menu()!);
    await pointerClick(await screen.findByRole("menuitem", { name: /Cancel graph/ }));
    await screen.findByRole("alertdialog");
    act(() => ws.drop());
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(menu()).toBeNull();
    expect(api.callsTo("POST", CANCEL_PATH)).toHaveLength(0);
  });

  it("returns focus to Work when the last graph ends during confirmation", async () => {
    const { ws } = await desktop({ ...plainSnapshot("Billing"), projects: graphSnapshot().projects, activeTaskGraphs: [graph()] });
    const button = screen.getByRole("button", { name: "Work" });
    await pointerClick(within(work()).getByRole("button", { name: "More actions for 发布流水线" }));
    await pointerClick(await screen.findByRole("menuitem", { name: /Cancel graph/ }));
    await screen.findByRole("alertdialog");
    act(() => ws.push(changeOf(11, "task_graph.updated", { graph: { ...graph(), status: "cancelled", completedAt: 4_000 } })));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await waitFor(() => expect(button).toHaveFocus());
  });

  it.each([true, false])("leaves closed side chats out of recent work but lists them in Done (idle %s)", async idle => {
    const server = new WorkWindowServer();
    server.before = query => {
      server.completed = query.window === "completed" ? [{
        kind: "worker", workerKind: "side_chat", workerId: 41, conversationId: 41, title: "Quick side question", outcome: "done", finishedAt: Date.now(), prUrl: null,
      }] : [];
    };
    await desktop(idle ? plainSnapshot("Billing") : graphSnapshot(), server);
    await within(work()).findByText(idle ? "Nothing running" : "Nothing finished yet");
    expect(server.asked("recent")).toHaveLength(1);
    expect(server.asked("completed")).toHaveLength(0);
    expect(within(work()).queryByText(/Quick side question/)).toBeNull();
    await pointerClick(within(work()).getByRole("button", { name: "Done" }));
    expect(await screen.findByRole("button", { name: /Quick side question/ })).toBeInTheDocument();
    expect(server.asked("completed")).toHaveLength(1);
  });

  it.each(["task", "side_chat"] as const)("refreshes Work when a %s finishes during the first read", async kind => {
    const server = new WorkWindowServer();
    const first = deferred();
    const snapshot = graphSnapshot();
    snapshot.conversations[2]!.workerKind = kind;
    const answer = server.answer.bind(server);
    const feed = kind === "task" ? "recent" : "completed";
    let held = false;
    vi.spyOn(server, "answer").mockImplementation(async query => {
      if (query.window !== feed || held) return answer(query);
      held = true;
      const stale = await answer(query);
      await first.promise;
      return stale;
    });
    const { ws } = await desktop(snapshot, server);
    if (feed === "completed") await pointerClick(within(work()).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(server.asked(feed)).toHaveLength(1));
    server.change(() => {
      server.completed = [{ kind: "worker", workerId: 4, workerKind: kind, conversationId: 31, title: "零散的活", outcome: "done", finishedAt: Date.now(), prUrl: null }];
    });
    act(() => ws.push(kind === "side_chat" ? sessionChange(11, makeSession({ conversationId: 31, sessionId: 31, status: "ended" })) : messageChange(11, "message.created", makeWorkerLine({
      id: 101, line: { workerId: 4, workerConversationId: 31, title: "零散的活", event: "ended" },
    }))));
    const done = screen.getByRole("region", { name: "Done" });
    await act(async () => first.resolve());
    await pointerClick(await within(done).findByRole("button", { name: /零散的活/ }));
    expect(server.asked(feed).length).toBeGreaterThan(1);
    expect(location.hash).toBe("#/w/31");
  });

  it("returns an ended Worker to Done without keeping it in progress", async () => {
    const { api, server, ws } = await desktop();
    await waitFor(() => expect(server.asked("recent")).toHaveLength(1));
    const done = () => within(work()).getByRole("region", { name: "Done" });
    expect(within(done()).queryByText(/零散的活/)).toBeNull();
    await pointerClick(within(work()).getByRole("button", { name: /零散的活/ }));
    const worker = await screen.findByRole("region", { name: /零散的活/ });
    await pointerClick(within(worker).getByRole("button", { name: "More" }));
    await pointerClick(await screen.findByRole("menuitem", { name: "End" }));
    expect(api.callsTo("POST", /^\/api\/conversations\/31\/end$/)).toHaveLength(1);
    server.change(() => {
      server.completed = [{ kind: "worker", workerId: 4, conversationId: 31, title: "零散的活", outcome: "done", finishedAt: Date.now(), prUrl: null }];
    });
    act(() => ws.push(messageChange(11, "message.created", makeWorkerLine({
      id: 101, line: { workerId: 4, workerConversationId: 31, title: "零散的活", event: "ended" },
    }))));
    await pointerClick(within(worker).getByRole("button", { name: "Back" }));
    expect(await within(done()).findByRole("button", { name: /零散的活/ })).toBeInTheDocument();
    expect(within(within(work()).getByRole("region", { name: "In progress" })).queryByRole("button", { name: /零散的活/ })).toBeNull();
    expect(server.asked("recent")).toHaveLength(2);
  });

  it.each(["wait", "close", "chat", "another Worker"] as const)("respects a later choice while opening a historical step: %s", async choice => {
    const server = new WorkWindowServer();
    server.completed = [{
      kind: "graph", graphId: 40, title: "Cleanup", outcome: "done", finishedAt: Date.now(), prUrl: null,
      steps: [{ key: "step", title: "Clean artifacts", skipped: false, done: true, workerIds: [204] }], edges: [],
    }];
    const snapshot = graphSnapshot();
    snapshot.conversations[0]!.messages.push(makeWorkerLine({
      id: 100, line: { workerId: 4, workerConversationId: 31, title: "零散的活", event: "report", status: "done" },
    }));
    const { api } = await desktop(snapshot, server);
    const gate = deferred();
    api.lookup = async () => {
      await gate.promise;
      return { status: 200, body: {
        conversations: [makeConvSnapshot([], { workerId: 204, workerEnded: true, conversation: makeWorkerConversation({ id: 504, title: "Historical worker" }) })],
        sessions: [],
      } };
    };
    await pointerClick(await within(work()).findByRole("button", { name: /Cleanup/ }));
    const history = await screen.findByRole("region", { name: "Cleanup" });
    await pointerClick(within(history).getByRole("button", { name: /Clean artifacts/ }));
    expect(api.callsTo("GET", /^\/api\/conversations\/lookup$/).length).toBeGreaterThan(0);
    if (choice === "close") await pointerClick(within(history).getByRole("button", { name: "Close" }));
    if (choice === "chat") await pointerClick(screen.getByRole("textbox"));
    if (choice === "another Worker") await pointerClick(within(screen.getByRole("log")).getByRole("button", { name: /零散的活/ }));
    await act(async () => gate.resolve());
    const expected = choice === "wait" ? "#/w/504" : choice === "another Worker" ? "#/w/31" : "#/c/1";
    await waitFor(() => expect(location.hash).toBe(expected));
    if (choice === "another Worker") {
      await pointerClick(within(await screen.findByRole("region", { name: /零散的活/ })).getByRole("button", { name: "Back" }));
      expect(await screen.findByRole("region", { name: "Cleanup" })).toBeInTheDocument();
    }
  });

  it("sends checkpoint feedback without passing the step or posting a chat message", async () => {
    const user = userEvent.setup();
    const checkpointGraph: TaskGraph = {
      id: GRAPH_ID,
      projectId: 1,
      pmId: 1,
      conversationId: 1,
      title: "自定义 Send 检查点",
      status: "active",
      originMsgId: null,
      nodes: [
        makeNode({
          key: "gate",
          title: "方案检查点",
          status: "waiting",
          waitingFor: "user",
          sortOrder: 0,
          activeWorkerId: 3,
          workerIds: [3],
          gateQuestion: "请确认步骤「方案检查点」的结果",
          gateOptions: ["通过", "打回"],
          gateRecommended: "通过",
          gateSummaryMd: "**摘要**：已完成初稿",
          gateAskMessageId: 106,
          gateCheckpoint: true,
        }),
      ],
      edges: [],
      createdAt: 1_000,
      updatedAt: 2_000,
      completedAt: null,
      readySince: null,
    };
    const snap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 1, pmId: 1, conversationId: 1 })],
      conversations: [
        makeConvSnapshot(
          [
            makeMessage({
              id: 106,
              text: "请确认步骤「方案检查点」的结果\n\n**摘要**：已完成初稿",
              meta: {
                needsUser: true,
                options: ["通过", "打回"],
                recommended: "通过",
                gateRef: { graphId: GRAPH_ID, nodeKey: "gate", checkpoint: true },
              },
              dedupeKey: "ask:1:106",
            }),
          ],
          { conversation: { id: 1, pmId: 1, title: "小林" } },
        ),
      ],
      sessions: [makeSession({ sessionId: 10, conversationId: 1, pmId: 1 })],
      activeTaskGraphs: [checkpointGraph],
    });

    const { api } = await bootSingle(snap);

    await screen.findByRole("group", { name: "Question" });
    await user.type(screen.getByRole("textbox"), "补充上限常量到 limits.ts");
    await act(() => new Promise(resolve => setTimeout(resolve, SETTLE_MS)));
    await pointerClick(screen.getByRole("button", { name: "Send back" }));
    expect(api.callsTo("POST", /^\/api\/conversations\/1\/messages$/)).toHaveLength(0);
    await waitFor(() => expect(api.callsTo("POST", DECIDE_PATH)).toHaveLength(1));
    expect(api.callsTo("POST", DECIDE_PATH)[0]!.body).toMatchObject({
      askMessageId: 106, choice: null,
      note: "补充上限常量到 limits.ts",
    });

    expect(checkpointGraph.nodes.some((node) => showStepUserCard(node, "cancelled"))).toBe(false);
  });

  it("keeps Work still during eight stream events with an active graph", async () => {
    const draw = vi.spyOn(Home, "ProjectWorkHome");
    const { ws } = await desktop();
    await within(work()).findByRole("region", { name: "Needs you" });
    expect(draw).toHaveBeenCalled();
    draw.mockClear();
    for (let i = 1; i <= 8; i++) {
      act(() => ws.push({ type: "session.stream", conversationId: 1, sessionId: 10, streamSeq: i, mode: i === 1 ? "reset" : "append", delta: "live " }));
    }
    expect(await screen.findByText("live ".repeat(8).trim())).toBeInTheDocument();
    expect(draw).not.toHaveBeenCalled();
  });
});

describe("Mobile graph card actions", () => {
  it("closes the Cancel graph confirmation and drops the graph card when another window cancels the graph", async () => {
    const user = userEvent.setup();
    const { ws } = await openMobileGraph(graphSnapshot());
    await waitFor(() => graphCard("发布流水线"));
    expect(screen.queryByRole("button", { name: /^Expand / })).toBeNull();

    await user.click(within(sidePanel()).getByRole("button", { name: "More actions for 发布流水线" }));
    await user.click(await screen.findByRole("button", { name: "Cancel graph…" }));
    expect(screen.getByRole("dialog", { name: "Cancel this task graph?" })).toBeInTheDocument();
    act(() => ws.push(changeOf(11, "task_graph.updated", { graph: { ...graph(), status: "cancelled", completedAt: 4_000 } })));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Cancel this task graph?" })).not.toBeInTheDocument());
    expect(within(sidePanel()).queryByRole("region", { name: "发布流水线" })).toBeNull();
  });

  it("点右栏里等你拍板的步骤：对话滚到那张拍板卡并高亮且右栏不重复画拍板卡，不发请求；对话卡收起后在任务图卡片里点选项才 POST /decide", async () => {
    const user = userEvent.setup();
    const scrolled: Element[] = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
      scrolled.push(this);
    });
    const snapshot = graphSnapshot();
    const { api, ws } = await openMobileGraph(snapshot);
    const step = await waitFor(() => within(graphCard()).getByRole("button", { name: "确认上线, waiting on you" }));
    await user.click(step);
    const target = document.querySelector('[data-message-id="99"]')!;
    await waitFor(() => expect(target).toHaveAttribute("data-highlighted", "true"));
    expect(target).toHaveClass("rounded-sm");
    expect(scrolled).toEqual([target]);
    expect(screen.queryByTestId("peel-gate-card")).toBeNull();
    expect(api.callsTo("POST", DECIDE_PATH)).toHaveLength(0);

    closeChatGateCard(ws, snapshot);
    await openMobilePanel();
    await user.click(within(graphCard()).getByRole("button", { name: "确认上线, waiting on you" }));
    await user.click(within(within(graphCard()).getByTestId("peel-gate-card")).getByRole("button", { name: /再等等/ }));
    await waitFor(() => expect(api.callsTo("POST", DECIDE_PATH)).toHaveLength(1));
    expect(api.callsTo("POST", DECIDE_PATH)[0]!.body).toMatchObject({ choice: "再等等" });
  });

  it.each(["打回", "Send"])("sends checkpoint feedback via %s and highlights only the rejection", async action => {
    const user = userEvent.setup();
    const checkpointGraph: TaskGraph = {
      id: GRAPH_ID,
      projectId: 1,
      pmId: 1,
      conversationId: 1,
      title: "检查点验收流水线",
      status: "active",
      originMsgId: null,
      nodes: [
        makeNode({
          key: "gate",
          title: "方案检查点",
          status: "running",
          sortOrder: 0,
          activeWorkerId: 3,
          workerIds: [3],
          gateQuestion: "请确认步骤「方案检查点」的结果",
          gateOptions: ["通过", "打回"],
          gateRecommended: "通过",
          gateSummaryMd: "**摘要**：已完成方案初稿\n\n**交棒要点**：\n见 `docs/plan.md`",
          gateAskMessageId: 105,
          gateAskPending: true,
          gateCheckpoint: true,
        }),
      ],
      edges: [],
      createdAt: 1_000,
      updatedAt: 2_000,
      completedAt: null,
      readySince: null,
    };
    const snap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 1, pmId: 1, conversationId: 1 })],
      conversations: [
        makeConvSnapshot(
          [
            makeMessage({
              id: 105,
              text: "请确认步骤「方案检查点」的结果\n\n**摘要**：已完成方案初稿\n\n**交棒要点**：\n见 `docs/plan.md`",
              meta: {
                needsUser: true,
                options: ["通过", "打回"],
                recommended: "通过",
                gateRef: { graphId: GRAPH_ID, nodeKey: "gate", checkpoint: true },
              },
              dedupeKey: "ask:1:105",
            }),
          ],
          { conversation: { id: 1, pmId: 1, title: "小林" } },
        ),
      ],
      sessions: [makeSession({ sessionId: 10, conversationId: 1, pmId: 1 })],
      activeTaskGraphs: [checkpointGraph],
    });

    mobileViewport();
    const { api } = await bootSingle(snap);

    await screen.findByRole("button", { name: /Show work panel/ });
    const chatArticle = document.querySelector('[data-message-id="105"]') as HTMLElement;
    const chatCard = chatArticle.querySelector("[data-ask-card]") as HTMLElement;
    expect(within(chatCard).getByText("Recommended")).toBeInTheDocument();
    const noteInput = within(chatCard).getByLabelText("Your reply");
    await user.type(noteInput, "把缓存淘汰改成 lru-cache");
    await act(() => new Promise(resolve => setTimeout(resolve, SETTLE_MS)));
    await user.click(within(chatCard).getByRole("button", { name: action === "Send" ? "Send" : /打回/ }));

    await waitFor(() => expect(api.callsTo("POST", DECIDE_PATH)).toHaveLength(1));
    expect(api.callsTo("POST", DECIDE_PATH)[0]!.body).toMatchObject({
      askMessageId: 105,
      choice: action === "Send" ? null : "打回",
      note: "把缓存淘汰改成 lru-cache",
    });
    expect(within(chatCard).getByRole("button", { name: /打回/ })).toHaveAttribute("data-chosen");
    expect(within(chatCard).getByRole("button", { name: /通过/ })).not.toHaveAttribute("data-chosen");
    expect(api.callsTo("POST", /^\/api\/conversations\/1\/messages$/)).toHaveLength(0);
  });

  it("Cancel graph 要二次确认：从卡片右上角菜单进入，点一下只弹确认，Keep going 不发请求；确认后才 POST", async () => {
    const user = userEvent.setup();
    const { api } = await openMobileGraph(graphSnapshot());
    const card = await waitFor(() => graphCard("发布流水线"));
    expect(card.querySelector('[data-live-step="build"]')).toHaveTextContent("构建产物");
    expect(screen.queryByRole("dialog")).toBeNull();

    const openConfirm = async () => {
      await user.click(within(sidePanel()).getByRole("button", { name: "More actions for 发布流水线" }));
      await user.click(await screen.findByRole("button", { name: "Cancel graph…" }));
      return screen.findByRole("dialog", { name: "Cancel this task graph?" });
    };
    const confirm = await openConfirm();
    expect(confirm).toHaveClass("max-w-110");
    expect(within(confirm).getByRole("button", { name: "Keep going" })).toHaveFocus();
    expect(api.callsTo("POST", CANCEL_PATH)).toHaveLength(0);

    await user.click(within(confirm).getByRole("button", { name: "Keep going" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Cancel this task graph?" })).toBeNull());
    expect(within(sidePanel()).getByRole("button", { name: "More actions for 发布流水线" })).toBeEnabled();
    expect(graphCard()).toBeInTheDocument();
    expect(api.callsTo("POST", CANCEL_PATH)).toHaveLength(0);

    const again = await openConfirm();
    await user.click(within(again).getByRole("button", { name: "Cancel graph" }));
    await waitFor(() => expect(api.callsTo("POST", CANCEL_PATH)).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("Cancel graph 失败：确认弹窗保持打开并显示错误", async () => {
    const user = userEvent.setup();
    const { api } = await openMobileGraph(graphSnapshot());
    api.cancelTaskGraph = () => ({ status: 409, body: { error: "任务图已经全部完成，无需取消", code: "conflict" } });
    await user.click(within(sidePanel()).getByRole("button", { name: "More actions for 发布流水线" }));
    await user.click(await screen.findByRole("button", { name: "Cancel graph…" }));
    const dialog = await screen.findByRole("dialog", { name: "Cancel this task graph?" });
    await user.click(within(dialog).getByRole("button", { name: "Cancel graph" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("任务图已经全部完成，无需取消");
    expect(api.callsTo("POST", CANCEL_PATH)).toHaveLength(1);
  });

});

describe("手机整页工作面板：同一份 ActiveTab", () => {
  it.each([
    ["a running step still has a pending card", makeNode({ key: "gate", title: "Confirm", status: "running", gateAskMessageId: 99, gateAskPending: true })],
    ["a step awaits sandbox approval after its gate closes", makeNode({
      key: "inspect", title: "Inspect Calculator", status: "waiting", waitingFor: "user",
      gateAskMessageId: 99, gateAskPending: false,
      sandboxApproval: { id: 8, text: "Inspect Calculator in this run." },
    })],
  ] as const)("marks Work panel as needing attention when %s", async (_case, node) => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("coarse"),
      addEventListener() {},
      removeEventListener() {},
    }));
    const active = graph();
    active.nodes = [node];
    active.edges = [];
    await bootSingle(makeSnapshot({
      pms: [makePm({ id: 1 })],
      projects: [makeProject({ id: 1, pmId: 1, conversationId: 1 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1 } })],
      activeTaskGraphs: [active],
      ...(node.sandboxApproval && { pendingSandboxApprovals: [{ ...SANDBOX_APPROVAL, id: node.sandboxApproval.id, pmId: 1, conversationId: 1, messageId: null, status: "pending" }] }),
    }));
    const toggle = await screen.findByRole("button", { name: "Show work panel (needs you)" });
    fireEvent.click(toggle);
    const panel = await screen.findByRole("complementary", { name: "Work panel" });
    const step = within(panel).getByRole("button", { name: `${node.title} Waiting on you` });
    expect(step).toBeInTheDocument();
    expect(panel.querySelector('[data-overview-step][data-status="waiting"]')).not.toBeNull();
    if (node.sandboxApproval !== undefined) {
      fireEvent.click(step);
      const pane = await waitFor(() => within(panel).getByRole("region", { name: "发布流水线" }));
      const card = await within(pane).findByRole("article", { name: "Worker sandbox approval" });
      expect(card).toHaveTextContent(node.sandboxApproval.text);
      expect(within(card).getByRole("button", { name: "Approve this run" })).toBeEnabled();
      expect(within(pane).queryByTestId("peel-gate-card")).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();
    }
  });

  it("手机打开整页 WorkPanel，绑图 Worker 不重复列出；点下方运行白卡 1 次直进 Worker", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("coarse"),
      addEventListener() {},
      removeEventListener() {},
    }));
    await bootSingle(graphSnapshot());
    const toggle = await screen.findByRole("button", { name: "Show work panel (needs you)" });
    fireEvent.click(toggle);
    const panel = await screen.findByRole("complementary", { name: "Work panel" });
    expect(panel).toHaveAttribute("data-layout", "page");
    const graphs = within(panel).getByRole("region", { name: "发布流水线" });
    expect(within(graphs).getByText("发布流水线")).toBeInTheDocument();
    expect(within(panel).queryByText(/门禁提问/)).toBeNull();
    expect(within(panel).queryByRole("button", { name: /绑图的活/ })).toBeNull();
    const running = within(graphs).getByRole("button", { name: /^构建产物\s*Working$/ });
    expect(running).toHaveAttribute("title", "构建产物 Working");
    expect(running.closest("[data-live-step]")?.querySelector(".work-status-pill, .pixel-loader")).toBeNull();
    const overview = graphs.querySelector('[data-overview-step][data-status="running"]');
    expect(overview).toBeEmptyDOMElement();
    expect(overview).toHaveStyle({ backgroundColor: `var(${WORK_STATUS_META.running.minimapToken})` });
    fireEvent.click(running);
    await waitFor(() => expect(window.location.hash).toBe("#/w/30"));
    expect(screen.queryByRole("complementary", { name: "Work panel" })).toBeNull();
  });
});

describe("手机整页工作面板：流式帧", () => {
  it("手机面板开着时连续 8 帧流式输出，ActiveTab 零重画", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("coarse"),
      addEventListener() {},
      removeEventListener() {},
    }));
    type MemoTarget = { type: (...args: unknown[]) => unknown };
    const tabSpy = vi.spyOn(ActiveTabMod.ActiveTab as unknown as MemoTarget, "type");
    const { ws } = await bootSingle(graphSnapshot());
    fireEvent.click(await screen.findByRole("button", { name: "Show work panel (needs you)" }));
    await screen.findByRole("complementary", { name: "Work panel" });
    tabSpy.mockClear();
    for (let i = 1; i <= 8; i++) {
      act(() =>
        ws.push(
          sessionChange(
            20 + i,
            makeSession({ sessionId: 10, conversationId: 1, pmId: 1, status: "running", activity: "working", step: { type: "text" }, streamingText: "流式片段".repeat(i) }),
          ),
        ),
      );
    }
    expect(tabSpy).toHaveBeenCalledTimes(0);
  });
});

function historyFixture(status: "completed" | "cancelled") {
  const message = makeMessage({
    id: 99,
    text: "Keep the notes?",
    dedupeKey: "ask:1:99",
    meta: { needsUser: true, options: ["Keep", "Discard"], gateRef: { graphId: GRAPH_ID, nodeKey: "gate" } },
  });
  const gate = makeNode({
    key: "gate", title: "Review notes", status: status === "completed" ? "done" : "waiting",
    waitingFor: status === "completed" ? null : "user", gateAskPending: true, gateAskMessageId: message.id,
    gateOptions: ["Keep", "Discard"],
  });
  const pending: TaskGraph = { ...graph(), title: "Release history", status, completedAt: 2_000, nodes: [gate], edges: [] };
  const settled: TaskGraph = {
    ...pending,
    nodes: [{ ...gate, waitingFor: status === "completed" ? null : "pm", gateAskPending: false }],
  };
  const snapshot = makeSnapshot({
    pms: [makePm()],
    projects: [makeProject({ conversationId: 1 })],
    conversations: [
      makeConvSnapshot([makeUserMessage({ id: 1 }), makeWorkerLine({ id: 10, line: { event: "ended" } }), message]),
      makeConvSnapshot([], { conversation: makeWorkerConversation() }),
    ],
  });
  return { pending, settled, snapshot, message };
}

function completedPageFor(title: string, outcome: "done" | "cancelled") {
  return {
    status: 200,
    body: {
      items: [
        {
          kind: "graph" as const,
          graphId: GRAPH_ID,
          title,
          outcome,
          finishedAt: 2_000,
          prUrl: null,
          steps: [{ key: "gate", title: "Review notes", skipped: false, done: outcome === "done" }],
          edges: [],
        },
      ],
      total: 1,
      next: null,
    },
  };
}

describe("Slot queue text", () => {
  it("wraps the full queue text in the work panel instead of truncating the position", () => {
    const holder = { graphId: 1, nodeKey: "review-real", workerId: 4 };
    const queued = { ...graph(), nodes: [makeNode({ key: "bench", title: "Real-environment review", slot: "real-env", slotQueue: { position: 3, holder } })] };
    render(<GraphSlotQueueRows rows={graphSlotQueueOf(queued)} />);
    const row = screen.getByText("Queued for real-env, behind #1 review-real and 2 more");
    expect(row.className).not.toMatch(/\btruncate\b/u);
  });
});

describe("Settling a card in task graph history", () => {
  it("sends askMessageId when a pending step card on a completed graph is decided", async () => {
    const user = userEvent.setup();
    const { pending, message } = historyFixture("completed");
    const api = new FakeApi(makeSnapshot());
    api.install();
    render(<StepUserActionCard graph={pending} node={pending.nodes[0]!} />);
    await user.click(screen.getByRole("button", { name: /Keep/ }));
    await waitFor(() => expect(api.callsTo("POST", DECIDE_PATH)[0]?.body).toMatchObject({ askMessageId: message.id, choice: "Keep" }));
  });

  it("refreshes the Completed feed when a graph settles after an in-flight first read", async () => {
    const user = userEvent.setup();
    const { settled, snapshot, message } = historyFixture("cancelled");
    mobileViewport();
    const { api, ws } = await bootSingle(snapshot);
    const firstRead = deferred();
    api.completedWork = vi
      .fn<FakeApi["completedWork"]>(() => completedPageFor("Release history settled", "cancelled"))
      .mockImplementationOnce(async () => {
        await firstRead.promise;
        return completedPageFor("Release history stale", "cancelled");
      });

    await openMobilePanel();
    await user.click(within(sidePanel()).getByRole("tab", { name: /Completed/ }));
    await waitFor(() => expect(api.callsTo("GET", /\/completed$/)).toHaveLength(1));
    act(() => {
      ws.push(messageChange(30, "message.updated", { ...message, meta: { ...message.meta, closed: true } }));
      ws.push({ seq: 31, type: "task_graph.updated", data: { graph: settled } });
    });
    await act(async () => firstRead.resolve());
    expect(await within(sidePanel()).findByRole("button", { name: /^Release history settled/ })).toBeInTheDocument();
  });
});

describe("跨设备：右栏的请求走当前设备的接口", () => {
  const MAC = "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d";
  const TOKYO = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";
  const devices: DeviceInfo[] = [
    { id: MAC, name: "Mac", platform: "darwin", self: true, online: true, link: "local", fingerprint: null },
    { id: TOKYO, name: "东京", platform: "linux", self: false, online: true, link: "relay", fingerprint: null },
  ];

  async function bootFleet(remoteSnapshot = graphSnapshot("东京经理")) {
    mobileViewport();
    const local = new FakeApi(plainSnapshot("本机经理"));
    const remote = new FakeApi(remoteSnapshot);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:1");
        if (url.pathname === "/api/devices") return Response.json({ devices });
        const proxied = /^\/d\/([^/]+)(\/.*)$/.exec(url.pathname);
        if (proxied) return proxied[1] === TOKYO ? remote.fetch(`${proxied[2]}${url.search}`, init) : Response.json({ error: "not found" }, { status: 404 });
        return local.fetch(input, init);
      }),
    );
    installFakeWebSocket();
    window.history.replaceState(null, "", `/#/d/${TOKYO}/c/1`);
    await act(async () => render(<App />));
    const sockets = (tokyo: boolean) => FakeWebSocket.instances.filter((ws) => ws.url.includes(`/d/${TOKYO}/`) === tokyo);
    await waitFor(() => expect(sockets(false)).toHaveLength(1));
    act(() => sockets(false)[0]!.open());
    await waitFor(() => expect(sockets(true)).toHaveLength(1));
    act(() => sockets(true)[0]!.open());
    return { local, remote, ws: sockets(true)[0]! };
  }

  it("refreshes the Completed feed on the remote device when its PM closes a graph card", async () => {
    const user = userEvent.setup();
    const { settled, snapshot, message } = historyFixture("cancelled");
    const { local, remote, ws } = await bootFleet(snapshot);
    let title = "Release history";
    remote.completedWork = () => completedPageFor(title, "cancelled");
    await openMobilePanel();
    await user.click(within(sidePanel()).getByRole("tab", { name: /Completed/ }));
    expect(await within(sidePanel()).findByRole("button", { name: /^Release history,/ })).toBeInTheDocument();

    title = "Release history updated";
    act(() => {
      ws.push(messageChange(30, "message.updated", { ...message, meta: { ...message.meta, closed: true } }));
      ws.push({ seq: 31, type: "task_graph.updated", data: { graph: settled } });
    });

    expect(await within(sidePanel()).findByRole("button", { name: /^Release history updated,/ })).toBeInTheDocument();
    expect(local.callsTo("GET", /\/completed$/)).toHaveLength(0);
  });

  it("看东京的项目经理：门禁拍板、Cancel graph 都发到东京（/d/<东京>/...），本机一条都不收", async () => {
    const user = userEvent.setup();
    const snapshot = graphSnapshot("东京经理");
    const { local, remote, ws } = await bootFleet(snapshot);
    await openMobilePanel();
    const step = await waitFor(() => within(graphCard()).getByRole("button", { name: "确认上线, waiting on you" }));
    closeChatGateCard(ws, snapshot);
    await user.click(step);
    await user.click(within(within(graphCard()).getByTestId("peel-gate-card")).getByRole("button", { name: /上线/ }));
    await waitFor(() => expect(remote.callsTo("POST", DECIDE_PATH)).toHaveLength(1));
    expect(local.callsTo("POST", DECIDE_PATH)).toHaveLength(0);

    await user.click(within(sidePanel()).getByRole("button", { name: "More actions for 发布流水线" }));
    await user.click(await screen.findByRole("button", { name: "Cancel graph…" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Cancel this task graph?" })).getByRole("button", { name: "Cancel graph" }));
    await waitFor(() => expect(remote.callsTo("POST", CANCEL_PATH)).toHaveLength(1));
    expect(local.callsTo("POST", CANCEL_PATH)).toHaveLength(0);
  });

  it("点东京任务图的 Overview 色块：1 次直进东京那台的 Worker 对话（网址带设备）", async () => {
    const user = userEvent.setup();
    await bootFleet();
    await openMobilePanel();
    await waitFor(sidePanel);
    await user.click(within(graphCard()).getByRole("button", { name: "构建产物, running" }));
    await waitFor(() => expect(window.location.hash).toBe(`#/d/${TOKYO}/w/30`));
  });
});

describe("Task Graph delivery row", () => {
  it("shows delivery in the work panel until a new step is added", async () => {
    const { ws } = await openMobileGraph(graphSnapshot());
    const rail = await waitFor(sidePanel);
    expect(graphCard()).toHaveTextContent(/0\/2/);
    expect(graphCard()).toBeInTheDocument();

    act(() =>
      ws.push({
        seq: 30,
        type: "task_graph.updated",
        data: {
          graph: {
            ...graph(),
            readySince: 2_000,
            nodes: [
              makeNode({ key: "build", title: "构建产物", status: "done", sortOrder: 0, workerIds: [3] }),
              makeNode({ key: "gate", title: "确认上线", status: "done", waitingFor: null, skipped: true, sortOrder: 1 }),
            ],
          },
        },
      }),
    );

    expect(graphCard()).toHaveTextContent(/2\/2/);
    expect(graphCard()).toHaveTextContent("Awaiting delivery");
    expect(within(graphCard()).getByText("Waiting for the PM")).toBeInTheDocument();

    act(() => ws.push({
      seq: 31,
      type: "task_graph.updated",
      data: { graph: { ...graph(), nodes: [
        makeNode({ key: "build", title: "构建产物", status: "done", sortOrder: 0 }),
        makeNode({ key: "gate", title: "确认上线", status: "done", sortOrder: 1 }),
        makeNode({ key: "review", title: "回归审查", status: "pending", sortOrder: 2 }),
      ] } },
    }));
    expect(graphCard()).toHaveTextContent(/2\/3/);
    expect(graphCard()).toBeInTheDocument();
    expect(within(rail).queryByText("Waiting for the PM")).not.toBeInTheDocument();
  });

  it("names the trigger the delivery waits for in the work panel", async () => {
    const { ws } = await openMobileGraph(graphSnapshot());
    await waitFor(sidePanel);
    act(() => ws.push({
      seq: 30,
      type: "task_graph.updated",
      data: { graph: { ...graph(), readySince: 2_000, deliveryTrigger: { triggerId: 3, name: "检查通过后交付" }, nodes: [
        makeNode({ key: "build", title: "构建产物", status: "done", sortOrder: 0 }),
        makeNode({ key: "gate", title: "确认上线", status: "done", sortOrder: 1 }),
      ] } },
    }));
    expect(await within(graphCard()).findByText("Waiting for trigger #3: 检查通过后交付")).toHaveAttribute("title", "Waiting for trigger #3: 检查通过后交付");
  });

  it("任务图卡片里的门禁卡草稿：收起再展开仍在", async () => {
    const user = userEvent.setup();
    const snapshot = graphSnapshot();
    const { ws } = await openMobileGraph(snapshot);
    closeChatGateCard(ws, snapshot);
    const step = () => within(graphCard()).getByRole("button", { name: "确认上线, waiting on you" });

    await user.click(await waitFor(step));
    const gateCard = within(graphCard()).getByTestId("peel-gate-card");
    await user.type(within(gateCard).getByLabelText("Your reply"), "补充回滚方案");
    await user.click(step());
    expect(within(graphCard()).queryByTestId("peel-gate-card")).toBeNull();
    await user.click(step());
    const reopened = within(graphCard()).getByTestId("peel-gate-card");
    expect((within(reopened).getByLabelText("Your reply") as HTMLTextAreaElement).value).toBe("补充回滚方案");
  });
});

describe("P0-1 & P1-3: ended Worker entry across all graph surfaces + back context restoration", () => {
  it("opens ended Workers (with 0 messages and no PM worker line) from mini-graph, frontier strip, earlier-Worker popover, and Completed historical graph", async () => {
    const user = userEvent.setup();
    const endedGraph: TaskGraph = {
      id: 41,
      projectId: 1,
      pmId: 1,
      conversationId: 1,
      title: "历史收工验收",
      status: "active",
      originMsgId: null,
      nodes: [
        makeNode({ key: "done_step", title: "已完成步骤", status: "done", sortOrder: 0, workerIds: [201] }),
        makeNode({
          key: "fail_step",
          title: "审查打回",
          status: "waiting",
          waitingFor: "pm",
          waitReason: "review_failed",
          sortOrder: 1,
          workerIds: [202, 203],
        }),
      ],
      edges: [{ fromKey: "done_step", toKey: "fail_step" }],
      createdAt: 1_000,
      updatedAt: 2_000,
      completedAt: null,
      readySince: null,
    };
    const snap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 1, pmId: 1, conversationId: 1 })],
      conversations: [
        makeConvSnapshot([makeUserMessage({ id: 1, conversationId: 1, text: "开工" })], { conversation: { id: 1, pmId: 1, title: "小林" } }),
        makeConvSnapshot([], { workerId: 201, workerEnded: true, hasMore: true, conversation: makeWorkerConversation({ id: 501, title: "Done worker" }) }),
        makeConvSnapshot([], { workerId: 203, workerEnded: true, hasMore: true, conversation: makeWorkerConversation({ id: 503, title: "Retry worker" }) }),
        makeConvSnapshot([], { workerId: 209, workerEnded: true, hasMore: true, conversation: makeWorkerConversation({ id: 509, title: "Ended historical standalone" }) }),
      ],
      activeTaskGraphs: [endedGraph],
    });
    const { api } = await openMobileGraph(snap, (fakeApi) => {
      fakeApi.lookup = (query) => {
        const wids = (query.get("workerIds") ?? "").split(",").filter(Boolean).map(Number);
        const list = [];
        if (wids.includes(202)) {
          list.push(makeConvSnapshot([], { workerId: 202, workerEnded: true, hasMore: true, conversation: makeWorkerConversation({ id: 502, title: "Earlier attempt" }) }));
        }
        if (wids.includes(204)) {
          list.push(makeConvSnapshot([], { workerId: 204, workerEnded: true, hasMore: true, conversation: makeWorkerConversation({ id: 504, title: "Historical worker" }) }));
        }
        return { status: 200, body: { conversations: list, sessions: [] } };
      };
      fakeApi.completedWork = () => ({
        status: 200,
        body: {
          items: [
            {
              kind: "graph",
              graphId: 40,
              title: "昨日已完成图",
              outcome: "done",
              finishedAt: Date.now() - 10_000,
              prUrl: null,
              steps: [
                { key: "h1", title: "归档清理", skipped: false, done: true, workerIds: [204], summary: "Cleaned 4 stale artifacts" },
              ],
              edges: [],
            },
          ],
          total: 1,
          next: null,
        },
      });
    });

    const rail = await waitFor(sidePanel);
    // Ended workers without PM lines or sessions must never leak into Active -> Workers.
    expect(within(rail).queryByRole("region", { name: "Workers" })).toBeNull();
    // 1) Mini-graph ended done node
    await user.click(within(graphCard("历史收工验收")).getByRole("button", { name: "已完成步骤, done" }));
    await waitFor(() => expect(window.location.hash).toBe("#/w/501"));
    await user.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(window.location.hash).toBe("#/c/1"));

    // 2) Frontier strip ended failed row
    const failRow = within(sidePanel()).getByRole("button", { name: "审查打回 Failed" });
    expect(failRow).toHaveAttribute("title", "审查打回 Failed");
    await user.click(failRow);
    await waitFor(() => expect(window.location.hash).toBe("#/w/503"));
    await user.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(window.location.hash).toBe("#/c/1"));

    // 3) Earlier Worker popover on the graph card
    const card = graphCard("历史收工验收");
    expect(card.querySelector("[data-step-inspector]")).toBeNull();
    expect(within(card).queryByRole("button", { name: "Open Worker #203" })).toBeNull();
    await user.click(within(card).getByRole("button", { name: "Show 1 earlier Worker" }));
    const earlierBtn = await screen.findByRole("button", { name: /^Open Worker #202/ });
    expect(earlierBtn).toHaveTextContent("Earlier attempt");
    await user.click(earlierBtn);
    await waitFor(() => expect(window.location.hash).toBe("#/w/502"));
    await user.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(window.location.hash).toBe("#/c/1"));

    // 4) Completed historical graph, expanded inline
    await user.click(within(sidePanel()).getByRole("tab", { name: /Completed/ }));
    await user.click(await within(sidePanel()).findByRole("button", { name: "昨日已完成图, done" }));
    await user.click(await within(sidePanel()).findByRole("button", { name: "归档清理, done" }));
    await waitFor(() => expect(window.location.hash).toBe("#/w/504"));
    expect(api.callsTo("GET", /^\/api\/conversations\/lookup$/).length).toBeGreaterThanOrEqual(1);
  });

  it("restores the mobile Work Panel when tapping Back from a Worker opened from a graph card", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("coarse"),
      addEventListener() {},
      removeEventListener() {},
    }));
    const user = userEvent.setup();
    await bootSingle(graphSnapshot());

    await user.click(await screen.findByRole("button", { name: /Show work panel/ }));
    const panel = await screen.findByRole("complementary", { name: "Work panel" });
    const card = within(panel).getByRole("region", { name: "发布流水线" });
    await user.click(card.querySelector<HTMLElement>('[data-live-step="build"] button.work-live-card-main')!);
    await waitFor(() => expect(window.location.hash).toBe("#/w/30"));
    await user.click(await screen.findByRole("button", { name: "Back" }));
    await waitFor(() => expect(window.location.hash).toBe("#/c/1"));
    const restoredPanel = await waitFor(sidePanel);
    await user.click(within(restoredPanel).getByRole("button", { name: "Back to conversation" }));
    expect(screen.queryByRole("complementary", { name: "Work panel" })).toBeNull();
  });

  it("cancels pending uncached Worker lookup when the panel hides or the user opens another Worker via chat ThreadCard", async () => {
    const user = userEvent.setup();
    const lookupGate = deferred();
    const pendingGraph: TaskGraph = {
      ...graph(),
      id: 77,
      title: "Deferred lookup graph",
      nodes: [
        makeNode({ key: "late", title: "Deferred worker step", status: "waiting", waitingFor: "pm", workerIds: [101], sortOrder: 0 }),
      ],
      edges: [],
    };
    const snap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 1, pmId: 1, conversationId: 1 })],
      conversations: [
        makeConvSnapshot(
          [
            makeUserMessage({ id: 1, conversationId: 1, text: "Check workers", createdAt: 5_000 }),
            makeWorkerLine({ id: 11, createdAt: 6_000, line: { workerId: 4, workerConversationId: 31, title: "Chat worker", event: "report", status: "done", summary: "Ready for review" } }),
          ],
          { conversation: { id: 1, pmId: 1, title: "小林" } },
        ),
        makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 31, title: "Chat worker" }) }),
      ],
      sessions: [makeSession({ sessionId: 10, conversationId: 1, pmId: 1 })],
      activeTaskGraphs: [pendingGraph],
    });
    await openMobileGraph(snap, (api) => {
      api.lookup = async () => {
        await lookupGate.promise;
        return {
          status: 200,
          body: {
            conversations: [
              makeConvSnapshot([], {
                workerId: 101,
                workerEnded: true,
                hasMore: true,
                conversation: makeWorkerConversation({ id: 1010, title: "Deferred worker" }),
              }),
            ],
            sessions: [],
          },
        };
      };
    });

    const rail = await waitFor(sidePanel);
    await user.click(within(graphCard("Deferred lookup graph")).getByRole("button", { name: "Deferred worker step, waiting on PM" }));
    await user.click(within(rail).getByRole("button", { name: "Back to conversation" }));
    expect(screen.queryByRole("complementary", { name: "Work panel" })).toBeNull();

    await act(async () => { lookupGate.resolve(); });
    await user.click(screen.getByRole("button", { name: "Show work panel" }));
    await waitFor(sidePanel);
    expect(window.location.hash).toBe("#/c/1");
  });

  it("cancels a pending mobile Worker jump when a step opens its decision", async () => {
    const user = userEvent.setup();
    const lookupGate = deferred();
    const raceGraph: TaskGraph = {
      ...graph(),
      id: 79,
      title: "Decision race graph",
      nodes: [
        makeNode({ key: "late", title: "Deferred worker step", status: "waiting", waitingFor: "pm", workerIds: [101], sortOrder: 0 }),
        makeNode({ key: "gate", title: "确认上线", status: "waiting", waitingFor: "user", sortOrder: 1, gateQuestion: "现在上线吗？", gateOptions: ["上线", "再等等"] }),
      ],
      edges: [],
    };
    const snap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 1, pmId: 1, conversationId: 1 })],
      conversations: [
        makeConvSnapshot(
          [
            makeUserMessage({ id: 1, conversationId: 1, text: "Check workers", createdAt: 5_000 }),
            makeMessage({ id: 98, text: "加日志吗？", createdAt: 5_500, meta: { needsUser: true }, dedupeKey: "ask:1:98" }),
          ],
          { conversation: { id: 1, pmId: 1, title: "小林" } },
        ),
      ],
      sessions: [makeSession({ sessionId: 10, conversationId: 1, pmId: 1 })],
      activeTaskGraphs: [raceGraph],
    });
    await openMobileGraph(snap, (api) => {
      api.lookup = async () => {
        await lookupGate.promise;
        return {
          status: 200,
          body: { conversations: [makeConvSnapshot([], { workerId: 101, conversation: makeWorkerConversation({ id: 1010, title: "Deferred worker" }) })], sessions: [] },
        };
      };
    });

    const rail = await waitFor(sidePanel);
    await user.click(within(graphCard("Decision race graph")).getByRole("button", { name: "Deferred worker step, waiting on PM" }));

    fireEvent.click(within(graphCard("Decision race graph")).getByRole("button", { name: "确认上线, waiting on you" }));
    expect(await within(rail).findByTestId("peel-gate-card")).toBeInTheDocument();
    await act(async () => { lookupGate.resolve(); });
    await act(async () => {});
    expect(window.location.hash).toBe("#/c/1");
    expect(screen.queryByRole("complementary", { name: "Deferred worker" })).toBeNull();
    expect(within(sidePanel()).getByTestId("peel-gate-card")).toBeInTheDocument();
  });

  it("still opens the graph Worker when its lookup returns and the user chose nothing else", async () => {
    const user = userEvent.setup();
    const lookupGate = deferred();
    const raceGraph: TaskGraph = {
      ...graph(),
      id: 80,
      title: "Lookup control graph",
      nodes: [makeNode({ key: "late", title: "Deferred worker step", status: "waiting", waitingFor: "pm", workerIds: [101], sortOrder: 0 })],
      edges: [],
    };
    const snap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 1, pmId: 1, conversationId: 1 })],
      conversations: [makeConvSnapshot([makeUserMessage({ id: 1, conversationId: 1, text: "Check workers", createdAt: 5_000 })], { conversation: { id: 1, pmId: 1, title: "小林" } })],
      sessions: [makeSession({ sessionId: 10, conversationId: 1, pmId: 1 })],
      activeTaskGraphs: [raceGraph],
    });
    await openMobileGraph(snap, (api) => {
      api.lookup = async () => {
        await lookupGate.promise;
        return {
          status: 200,
          body: { conversations: [makeConvSnapshot([], { workerId: 101, conversation: makeWorkerConversation({ id: 1010, title: "Deferred worker" }) })], sessions: [] },
        };
      };
    });
    await waitFor(sidePanel);
    await user.click(within(graphCard("Lookup control graph")).getByRole("button", { name: "Deferred worker step, waiting on PM" }));
    await act(async () => { lookupGate.resolve(); });
    await waitFor(() => expect(window.location.hash).toBe("#/w/1010"));
  });

});
