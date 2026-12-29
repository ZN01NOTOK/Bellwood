import * as Viewer from "./next/workbench/files/FileView.tsx";
import * as Chat from "./next/chat/ChatMessages.tsx";
import { Turn, type TurnProps } from "./next/chat/messages/Turn.tsx";
import { fireEvent, act, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { StateSnapshot, WsServerMessage } from "../shared/index.ts";
import * as Input from "./next/chat/box/InputEditor.tsx";
import * as Projects from "./next/workbench/left/ProjectList.tsx";
import * as Work from "./next/workbench/work/WorkHome.tsx";
import { App } from "./App.tsx";

import { applyChange, initialState, reducer, type HubState } from "./state.ts";
import {
  FakeApi,
  FakeWebSocket,
  installFakeWebSocket,
  makeConvSnapshot,
  makeMessage,
  makePm,
  makeProject,
  makeSession,
  makeSnapshot,
  makeToolMessage,
  makeUserMessage,
  makeWorkerConversation,
  makeWorkerLine,
  messageChange,
  openFirstConversation,
  sessionChange,
} from "./test-utils.ts";

beforeAll(async () => { await import("./next/index.tsx"); });
beforeEach(() => {
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: 1280 });
  localStorage.clear();
});
afterEach(() => {
  Reflect.deleteProperty(document.documentElement, "clientWidth");
  vi.restoreAllMocks();
});

function watchPanels() {
  const composer = vi.spyOn(Input, "InputEditor");
  const sidebar = vi.spyOn(Projects, "ProjectList");
  const work = vi.spyOn(Work, "ProjectWorkHome");
  return [composer, sidebar, work] as const;
}

async function bootApp(snapshot: StateSnapshot) {
  openFirstConversation(snapshot);
  const api = new FakeApi(snapshot);
  api.install();
  installFakeWebSocket();
  const view = await act(async () => render(<App />));
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  act(() => FakeWebSocket.last.open());
  await screen.findByRole("log");
  return { ws: FakeWebSocket.last, ...view };
}

function push(ws: FakeWebSocket, msg: WsServerMessage) {
  act(() => ws.push(msg));
}

describe("网页流式文字渲染与无重影衔接", () => {
  it("applyChange：收到 agent 的 message.created 时即使下一拍 session.status 还没到，也立即清掉该会话的 streamingText", () => {
    const s1 = makeSession({
      sessionId: 10,
      conversationId: 1,
      status: "running",
      activity: "working",
      step: { type: "text" },
      streamingText: "正在生成的完整段落",
    });
    let state: HubState = {
      ...initialState,
      phase: "ready",
      seq: 1,
      conversations: { 1: makeConvSnapshot([makeUserMessage({ id: 1, conversationId: 1 })], { conversation: { id: 1 } }) },
      sessions: [s1],
    };

    state = applyChange(
      state,
      messageChange(2, "message.created", makeMessage({ id: 2, conversationId: 1, sessionId: 10, text: "正在生成的完整段落" })),
    );
    expect(state.sessions[0]?.streamingText).toBeUndefined();
    expect(state.conversations[1]?.messages.at(-1)?.text).toBe("正在生成的完整段落");
  });

  it("乐观 rewind 在停止状态帧到达前立即清掉本对话流式预览", () => {
    const state: HubState = {
      ...initialState,
      phase: "ready",
      conversations: { 1: makeConvSnapshot([makeUserMessage({ id: 1, conversationId: 1, status: "processing" })], { conversation: { id: 1 } }) },
      sessions: [makeSession({ sessionId: 10, conversationId: 1, activity: "working", streamingText: "旧回复草稿" })],
      pending: [{ clientId: "pending-1", conversationId: 1, pmId: 1, text: "待发问题", attachments: [], phase: "sending", createdAt: 1 }],
    };
    expect(reducer(state, { type: "messageRewind", conversationId: 1, messageId: 1 }).sessions[0]?.streamingText).toBeUndefined();
    expect(reducer(state, { type: "pendingRewind", clientId: "pending-1" }).sessions[0]?.streamingText).toBeUndefined();
  });

  it.each(["session.stream", "session.status"])("streams Markdown once via %s and resumes in the same turn after tool use", async source => {
    const snapshot = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      conversations: [
        makeConvSnapshot(
          [
            makeUserMessage({ id: 1, conversationId: 1, text: "以前的问题" }),
            makeMessage({ id: 2, conversationId: 1, sessionId: 10, text: "以前的回答" }),
            makeUserMessage({ id: 3, conversationId: 1, text: "帮我查一下流式输出" }),
          ],
          { conversation: { id: 1, pmId: 1, title: "小林" } },
        ),
        makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 30, pmId: 1, title: "并行任务" }) }),
      ],
      sessions: [
        makeSession({ sessionId: 10, conversationId: 1, pmId: 1, status: "running", activity: "working", step: { type: "thinking" } }),
        makeSession({ sessionId: 300, conversationId: 30, status: "running", activity: "working" }),
      ],
    });
    // 加一条未收工 Worker 行使右栏展开在屏上
    snapshot.conversations[0]!.messages.splice(
      2,
      0,
      makeWorkerLine({ id: 25, conversationId: 1, line: { workerId: 3, workerConversationId: 30, title: "并行任务", event: "started" } }),
    );

    const { ws, container } = await bootApp(snapshot);

    const stream = (seq: number, streamSeq: number, delta: string, previous = "") => {
      push(ws, source === "session.stream"
        ? { type: "session.stream", sessionId: 10, conversationId: 1, streamSeq, mode: previous ? "append" : "reset", delta }
        : sessionChange(seq, makeSession({ ...snapshot.sessions[0]!, step: { type: "text" }, streamingText: previous + delta })));
    };
    stream(11, 1, "我先看看 ");
    expect((await screen.findByText("我先看看")).closest(".nc-playing")).not.toBeNull();
    stream(12, 2, "**驱动层**代码。", "我先看看 ");
    expect((await screen.findByText("驱动层")).tagName).toBe("STRONG");

    push(ws, messageChange(13, "message.created", makeMessage({
      id: 4,
      conversationId: 1,
      sessionId: 10,
      text: "我先看看 **驱动层**代码。",
    })));
    expect(screen.getAllByText("驱动层").filter(node => !node.closest('[style*="display: none"]'))).toHaveLength(1);
    await act(async () => {});
    expect(screen.getAllByText("驱动层")).toHaveLength(1);
    await waitFor(() => expect(container.querySelector(".nc-playing")).toBeNull());
    expect(screen.getAllByText("驱动层")).toHaveLength(1);
    expect(container.querySelector(".message-enter")).toBeNull();

    push(ws, messageChange(14, "message.created", makeToolMessage({
      id: 5,
      conversationId: 1,
      sessionId: 10,
      text: "Read: src/vendors/agy/driver.ts",
    })));
    stream(15, 3, "查清楚了，根因在流式增量没有透出。 ");
    const next = await screen.findByText("查清楚了，根因在流式增量没有透出。");
    expect(next.closest(".nc-parts")).toContainElement(screen.getByText("驱动层"));
  });

  it.each(["session.stream", "session.status"])("keeps historical turns and both columns still during eight %s events", async source => {
    const snapshot = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ pmId: 1, conversationId: 1 })],
      conversations: [
        makeConvSnapshot(
          [
            makeUserMessage({ id: 1, conversationId: 1, text: "第一问" }),
            makeMessage({ id: 2, conversationId: 1, sessionId: 10, text: "第一答" }),
            makeWorkerLine({ id: 3, conversationId: 1, line: { workerId: 3, workerConversationId: 30, title: "并行活", event: "started" } }),
            makeUserMessage({ id: 4, conversationId: 1, text: "第二问" }),
          ],
          { conversation: { id: 1, pmId: 1, projectId: 1, title: "小林" } },
        ),
        makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 30, pmId: 1, title: "并行活" }) }),
      ],
      sessions: [
        makeSession({ sessionId: 10, conversationId: 1, pmId: 1, status: "running", activity: "working", step: { type: "text" } }),
        makeSession({ sessionId: 300, conversationId: 30, status: "running", activity: "working" }),
      ],
    });

    const panels = watchPanels();
    const turnSpy = vi.spyOn(Turn as unknown as { type: (props: TurnProps) => unknown }, "type");

    const { ws } = await bootApp(snapshot);
    expect(screen.getByRole("button", { name: "Side chat" })).toBeInTheDocument();
    for (const draw of panels) {
      expect(draw).toHaveBeenCalled();
      draw.mockClear();
    }

    const drawsHistory = () => turnSpy.mock.calls.filter(([props]) => props.turn.parts.some(message => message.id === 2));
    expect(drawsHistory().length).toBeGreaterThan(0);
    turnSpy.mockClear();
    const sidebarEl = screen.getByRole("navigation", { name: "Projects" });
    const work = screen.getByRole("region", { name: "Work" });
    expect(within(work).getByRole("button", { name: /并行活/ })).toBeInTheDocument();
    expect(within(work).getByLabelText("Working")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
    const columnMutations = vi.fn();
    const obs = new MutationObserver(columnMutations);
    obs.observe(sidebarEl, { subtree: true, childList: true, attributes: true, characterData: true });
    obs.observe(work, { subtree: true, childList: true, attributes: true, characterData: true });

    for (let i = 1; i <= 8; i++) {
      push(ws, source === "session.stream"
        ? { type: "session.stream", sessionId: 10, conversationId: 1, streamSeq: i, mode: i === 1 ? "reset" : "append", delta: "流式片段 " }
        : sessionChange(20 + i, makeSession({ ...snapshot.sessions[0]!, streamingText: "流式片段 ".repeat(i) })));
    }
    expect(await screen.findByText("流式片段 ".repeat(8).trim())).toBeInTheDocument();
    for (const draw of panels) expect.soft(draw.mock.calls.length, draw.getMockName()).toBe(0);
    expect.soft(drawsHistory()).toHaveLength(0);
    expect(columnMutations).toHaveBeenCalledTimes(0);

    push(ws, sessionChange(29, makeSession({ sessionId: 10, conversationId: 1, pmId: 1, activity: "idle" })));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull());
    expect(panels[0]).toHaveBeenCalled();
    expect(panels[1]).toHaveBeenCalled();
    await waitFor(() => expect(columnMutations).toHaveBeenCalled());
    columnMutations.mockClear();
    push(ws, sessionChange(30, makeSession({ sessionId: 300, conversationId: 30, status: "running", activity: "idle" })));
    await waitFor(() => expect(within(work).queryByLabelText("Working")).toBeNull());
    expect(panels[2]).toHaveBeenCalled();
    expect(columnMutations).toHaveBeenCalled();
    obs.disconnect();
    push(ws, messageChange(31, "message.updated", makeMessage({ id: 2, conversationId: 1, sessionId: 10, text: "Corrected answer" })));
    expect(await screen.findByText("Corrected answer")).toBeInTheDocument();
    expect(drawsHistory().length).toBeGreaterThan(0);
    turnSpy.mockRestore();
  });

  it.each(["active", "preview"])("preserves the composer, sidebar and %s panel during background Worker status updates", async (panel) => {
    const snapshot = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      conversations: [
        makeConvSnapshot([makeUserMessage({ id: 1, conversationId: 1, text: "在吗", meta: { attachments: [{ id: "0000000000000001", name: "notes.md", path: "/tmp/notes.md", size: 12, mime: "text/markdown" }] } }), makeMessage({ id: 2, conversationId: 1, sessionId: 10, text: "在的" })], {
          conversation: { id: 1, pmId: 1, title: "小林" },
        }),
        makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 30, pmId: 1, title: "后台活" }) }),
      ],
      sessions: [
        makeSession({ sessionId: 10, conversationId: 1, pmId: 1, status: "running", activity: "idle" }),
        makeSession({ sessionId: 300, conversationId: 30, pmId: 1, status: "running", activity: "working" }),
      ],
    });

    const panels = watchPanels();
    const convSpy = vi.spyOn(Chat, "ChatMessages");
    const viewerSpy = vi.spyOn(Viewer, "FileView");
    const { ws } = await bootApp(snapshot);
    if (!screen.queryByRole("region", { name: "Work" })) fireEvent.click(screen.getByRole("button", { name: /^(Show|Hide) side panel$/ }));
    if (panel === "preview") {
      fireEvent.click(screen.getByRole("button", { name: /notes\.md/ }));
      await screen.findByRole("region", { name: "notes.md" });
      expect(viewerSpy).toHaveBeenCalled();
      viewerSpy.mockClear();
    }
    for (const draw of [...panels, convSpy]) {
      expect(draw).toHaveBeenCalled();
      draw.mockClear();
    }

    const sidebarEl = screen.getByRole("navigation", { name: "Projects" });
    const sidebarMutations = vi.fn();
    const obs = new MutationObserver(sidebarMutations);
    obs.observe(sidebarEl, { subtree: true, childList: true, attributes: true, characterData: true });

    for (let i = 1; i <= 6; i++) {
      push(
        ws,
        sessionChange(
          20 + i,
          makeSession({
            sessionId: 300,
            conversationId: 30,
            pmId: 1,
            status: "running",
            activity: "working",
            currentTool: `step-${i}`,
            lastEventAt: 10_000 + i,
          }),
        ),
      );
    }
    await act(async () => {});
    obs.disconnect();

    for (const draw of [...panels, convSpy, viewerSpy, sidebarMutations]) expect.soft(draw.mock.calls.length, draw.getMockName()).toBe(0);
  });
});
