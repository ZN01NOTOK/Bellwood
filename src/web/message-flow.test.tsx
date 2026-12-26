import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import type { Message } from "../shared/index.ts";
import { ChatActsContext, createOpened, idlePlayer } from "./next/chat/messages/chat-acts.ts";
import { Notice } from "./next/chat/messages/Notices.tsx";
import { Turn } from "./next/chat/messages/Turn.tsx";
import { LOCAL_DEVICE } from "./devices.ts";
import { AgentStatus } from "./components/AgentStatus.tsx";
import { MessageList } from "./components/MessageList.tsx";
import { displayText, type AgentIdentity, type MessageActions } from "./components/Messages.tsx";
import type { PendingMessage } from "./state.ts";
import { makeMessage, makeSession, makeSystemMessage, makeToolMessage, makeUserMessage, makeWorkerLine } from "./test-utils.ts";

import { defaultLookOf } from "../shared/slimes.ts";

const pm: AgentIdentity = { name: "小林", look: defaultLookOf(1) };
const actions = (over: Partial<MessageActions> = {}): MessageActions => ({
  retry: {},
  onOpenWorker: () => {},
  onRetryMessage: () => {},
  onRevertPersona: () => Promise.resolve(),
  ...over,
});
const running = (step: Parameters<typeof makeSession>[0] = {}) => (
  <AgentStatus session={makeSession({ status: "running", activity: "working", step: { type: "tool_use", name: "Bash", input: {} }, ...step })} />
);

function listView(
  messages: Message[],
  over: { status?: React.ReactNode; stepStartedAt?: number; pending?: PendingMessage[]; actions?: MessageActions; agentOf?: (m: Message) => AgentIdentity; hasMore?: boolean } = {},
) {
  return (
    <MessageList
      messages={messages}
      pending={over.pending ?? []}
      agentOf={over.agentOf ?? (() => pm)}
      hasMore={over.hasMore ?? false}
      older={undefined}
      onLoadOlder={() => {}}
      onRetry={() => {}}
      actions={over.actions ?? actions()}
      status={over.status ?? null}
      stepStartedAt={over.stepStartedAt}
      statusAgent={pm}
    />
  );
}

const list = (...args: Parameters<typeof listView>) => render(listView(...args));

const turns = (c: HTMLElement) => Array.from(c.querySelectorAll("[data-turn]")) as HTMLElement[];
const workLines = (c: HTMLElement) => Array.from(c.querySelectorAll("[data-work-line]")) as HTMLElement[];

/** 一轮：工具、派出 Worker、文字、工具、建触发器、文字。消息时间 = 10s + 编号 × 1s。 */
const turn = (): Message[] => [
  makeUserMessage({ id: 1, text: "派两个 Worker" }),
  makeToolMessage({ id: 2, text: "Bash: hub worker start" }),
  makeWorkerLine({ id: 3, line: { event: "started", title: "修登录页" } }),
  makeMessage({ id: 4, text: "先派了一个。" }),
  makeToolMessage({ id: 5, text: "Bash: hub trigger add" }),
  makeSystemMessage({ id: 6, text: "已建触发器：每天 09:00，日报", event: { event: "trigger.created", triggerId: 1, name: "日报" } }),
  makeMessage({ id: 7, text: "**派好了**\n\n- 修登录页" }),
];

describe("无名称头的消息轮次", () => {
  it("夹着工具调用、Worker 行、建触发器、文字：操作合成一行 Worked for，文字照常显示", () => {
    const { container } = list(turn());
    expect(turns(container)).toHaveLength(1);
    expect(container.querySelectorAll("[data-slot='avatar']")).toHaveLength(0);
    const lines = workLines(container);
    expect(lines).toHaveLength(1);
    // 用户消息 11s，最后一条 17s
    expect(lines[0]).toHaveTextContent("Worked for 6s");
    expect(container).toHaveTextContent("先派了一个。");
    expect(container).toHaveTextContent("派好了");
    // 操作、派出 Worker、建触发器默认看不见，也没有“执行了 N 个操作”
    expect(container).not.toHaveTextContent("hub worker start");
    expect(container).not.toHaveTextContent("已派出");
    expect(container).not.toHaveTextContent("已建触发器");
    expect(container).not.toHaveTextContent("执行了");
    const firstText = screen.getByText("先派了一个。");
    const lastText = screen.getByText("派好了");
    expect(turns(container)[0]!.compareDocumentPosition(firstText) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(firstText.compareDocumentPosition(lastText) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(lastText.compareDocumentPosition(lines[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("点开 Worked for 看明细：工具原样、派出的 Worker 可点开它的对话、建的触发器", async () => {
    const onOpenWorker = vi.fn();
    const { container } = list(turn(), { actions: actions({ onOpenWorker }) });
    await userEvent.click(within(workLines(container)[0]!).getByRole("button", { name: /Worked for/ }));
    expect(container).toHaveTextContent("Bash: hub worker start");
    expect(container).toHaveTextContent("Bash: hub trigger add");
    expect(container).toHaveTextContent("已建触发器：每天 09:00，日报");
    await userEvent.click(screen.getByRole("button", { name: "修登录页 Started" }));
    expect(onOpenWorker).toHaveBeenCalledWith(30);
  });

  it("回复隐藏名称头", () => {
    const { container } = list(turn(), { status: running() });
    expect(container.querySelector("[data-slot='agent-head']")).toBeNull();
    expect(container.textContent).not.toContain("·");
  });

  it("没有操作的一轮：不出 Worked for", () => {
    const { container } = list([makeUserMessage({ id: 1, text: "hi" }), makeMessage({ id: 2, text: "你好" })]);
    expect(workLines(container)).toHaveLength(0);
    expect(turns(container)).toHaveLength(1);
  });

  it("用户消息把回复分成两轮", () => {
    const { container } = list([...turn(), makeUserMessage({ id: 8, text: "再来" }), makeToolMessage({ id: 9 }), makeMessage({ id: 10, text: "好" })]);
    expect(turns(container)).toHaveLength(2);
    expect(workLines(container)).toHaveLength(2);
  });

  it("一轮中间夹着很淡的系统行（改了性格设定）：不另起一轮，系统行在原位置", () => {
    const { container } = list([
      makeUserMessage({ id: 1, text: "改改性格" }),
      makeToolMessage({ id: 2 }),
      makeSystemMessage({ id: 3, text: "项目经理改了性格设定", event: { event: "persona.changed", pmId: 1, personaChangeId: 1, revertOf: null } }),
      makeMessage({ id: 4, text: "改好了" }),
    ]);
    expect(turns(container)).toHaveLength(1);
    const notice = screen.getByText("项目经理改了性格设定").closest("[data-notice]")!;
    expect(notice.compareDocumentPosition(screen.getByText("改好了")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(notice as HTMLElement).getByRole("button", { name: "Undo" })).toBeInTheDocument();
  });
});

describe("正在跑和跑完", () => {
  it("keeps the live checklist and clock on the same turn through trailing notices", async () => {
    const messages = [
      makeUserMessage({ id: 1, status: "processing" }),
      makeMessage({ id: 2, kind: "checklist", text: "", meta: {
        checklist: [{ id: "read", title: "Read files", activeTitle: "Reading files", status: "in_progress" }],
      } }),
      makeToolMessage({ id: 3, text: "Read: probe.ts" }),
    ];
    const notices = [
      makeSystemMessage({ id: 4, text: "Persona updated", event: { event: "persona.changed", pmId: 1, personaChangeId: 1, revertOf: null } }),
      makeSystemMessage({ id: 5, text: "Folder attached", event: { event: "folder.attached", projectId: 1, folderId: 1, path: "/probe" } }),
    ];
    const live = { status: running(), stepStartedAt: Date.now() - 16_000 };
    const { container, rerender } = list(messages, live);
    const turn = screen.getByText("Reading files").closest("[data-turn]")!;
    rerender(listView([...messages, ...notices], live));
    expect(screen.getByText("Persona updated")).toBeInTheDocument();
    expect(screen.getByText("Folder attached")).toBeInTheDocument();
    expect(screen.getByText("Reading files").closest("[data-turn]")).toBe(turn);
    expect(workLines(container)).toHaveLength(1);
    expect(workLines(container)[0]).toHaveTextContent(/Running command…\d+s/);
    expect(workLines(container)[0]?.closest("[data-turn]")).toBe(turn);
    expect(screen.queryByText(/Worked for/)).not.toBeInTheDocument();
    await userEvent.click(within(workLines(container)[0]!).getByRole("button"));
    expect(screen.getByText("Read: probe.ts")).toBeInTheDocument();

    rerender(listView([...messages, ...notices]));
    expect(workLines(container)).toHaveLength(1);
    expect(screen.queryByText("Read files")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Worked for/ }));
    const step = screen.getByRole("button", { name: "Read files, In progress" });
    expect(step).toBeVisible();
    expect(step.closest("[data-checklist]")).toHaveAttribute("data-ended");
    await userEvent.click(step);
    expect(screen.getByText("Read: probe.ts")).toBeVisible();
  });

  it("keeps an unfinished step distinct from completion after the desktop turn ends", async () => {
    const turn = {
      key: "read", turnId: 1, startedAt: 1, endedAt: 16_001, durationMs: 16_000, parts: [],
      work: [makeToolMessage({ id: 3, text: "Read: probe.ts" })],
      checklists: [makeMessage({ id: 2, kind: "checklist", text: "", meta: {
        checklist: [{ id: "read", title: "Read files", activeTitle: "Reading files", status: "in_progress" }],
      } })],
    };
    render(<Turn turn={turn} summary={undefined} playing={null} live={null} hasReports={false} />);
    await userEvent.click(screen.getByRole("button", { name: /Worked for/ }));
    expect(screen.getByRole("img", { name: "Not done" })).toBeVisible();
    const step = screen.getByRole("button", { name: "Read files" });
    expect(step.closest("[aria-current=step]")).toBeNull();
    await userEvent.click(step);
    expect(step).toHaveAttribute("aria-expanded", "true");
  });

  it("正在跑：这一轮正文下方一行英文状态，可点开看明细；没有 Worked for、没有复制", async () => {
    const { container } = list(turn(), { status: running() });
    const lines = workLines(container);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toHaveTextContent("Worked for");
    const status = within(lines[0]!).getByRole("status", { name: "Status" });
    expect(status).toHaveTextContent("Running command…");
    const lastText = screen.getByText("派好了");
    expect(turns(container)[0]!.compareDocumentPosition(lastText) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(lastText.compareDocumentPosition(lines[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Copy" })).not.toBeInTheDocument();
    await userEvent.click(within(lines[0]!).getByRole("button"));
    expect(container).toHaveTextContent("Bash: hub worker start");
  });

  it("这一轮还没出东西（最后是用户消息）：底部单独显示状态", () => {
    const { container } = list([makeUserMessage({ id: 1, text: "做点事", status: "processing" })], { status: running({ step: { type: "thinking" } }) });
    expect(turns(container)).toHaveLength(1);
    const line = workLines(container)[0]!;
    expect(line).toHaveTextContent("Thinking…");
    // 没有操作可看：不是按钮
    expect(within(line).queryByRole("button")).toBeNull();
    const user = container.querySelector("article[data-side='right']")!;
    expect(user.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("最后是 Worker 的汇报：项目经理的新一轮单独显示状态", () => {
    const { container } = list([
      makeToolMessage({ id: 1 }),
      makeMessage({ id: 2, text: "派好了" }),
      makeWorkerLine({ id: 3, status: "replied", line: { event: "report", status: "done", summary: "改好了" } }),
    ], {
      status: running({ step: { type: "text" } }),
    });
    const all = turns(container);
    expect(all).toHaveLength(2);
    expect(all.at(-1)).not.toHaveTextContent("小林");
    expect(workLines(container)[0]).toHaveTextContent("Worked for");
    expect(workLines(container).at(-1)).toHaveTextContent("Writing…");
  });

  it("跑完：没有状态，正文下方显示 Worked for", () => {
    const { container } = list(turn());
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(workLines(container)[0]).toHaveTextContent("Worked for");
  });
});

describe("Worker 线程卡（ThreadCard）", () => {
  const report = (over: Parameters<typeof makeWorkerLine>[0]["line"] = {}) =>
    makeWorkerLine({ id: 5, line: { event: "report", status: "done", summary: "按钮统一成 36px，开了 PR #128", ...over } });

  it("shows a phone report on one clickable row and keeps the summary in its accessible name", async () => {
    const onOpenWorker = vi.fn();
    const { container } = list([report()], { actions: actions({ onOpenWorker }) });
    const row = container.querySelector("[data-worker-report]") as HTMLElement;
    expect(row).toHaveAttribute("data-side", "left");
    const bubble = within(row).getByRole("button", { name: "修 X, Done, 按钮统一成 36px，开了 PR #128" });
    expect(bubble).toHaveAttribute("data-bubble");
    expect(bubble.querySelector("[data-slot=avatar]")).toBeNull();
    expect(bubble).toHaveTextContent("修 X");
    expect(bubble).not.toHaveTextContent("Done");
    expect(bubble).not.toHaveTextContent("按钮统一成 36px");
    const userBubble = list([makeUserMessage({ id: 1 })]).container.querySelector("[data-bubble]") as HTMLElement;
    expect(bubble).toHaveClass("rounded-pill", "hover:bg-hover");
    expect(within(bubble).getByText("修 X").parentElement).toHaveClass("type-row");
    expect(bubble.querySelector("span.tabular-nums")).toHaveClass("text-xs", "shrink-0");
    expect(bubble.querySelector("svg")).toHaveClass("size-3");
    expect(bubble).not.toHaveClass("border", "bg-background");
    expect(userBubble).toHaveClass("rounded-bubble");
    expect(row.innerHTML).not.toContain("Piece「");
    await userEvent.click(bubble);
    expect(onOpenWorker).toHaveBeenCalledWith(30);
  });

  it("shows phone report states as dots and keeps the full accessible labels", () => {
    const { container } = list([
      report(),
      report({ status: "problem", summary: "缺一个 key" }),
      makeWorkerLine({ id: 6, line: { event: "report", status: "gave_up", summary: "做不了" } }),
      makeWorkerLine({ id: 7, line: { event: "turn_failed", summary: "error_during_execution: API Error: 529 Overloaded" } }),
      makeWorkerLine({ id: 8, line: { event: "turn_failed", summary: "被停止了" } }),
    ]);
    const rows = Array.from(container.querySelectorAll("[data-worker-report]")) as HTMLElement[];
    expect(rows.map((r) => r.getAttribute("data-tone"))).toEqual(["success", "flagged", "danger", "danger", "danger"]);
    const buttons = rows.map((r) => within(r).getByRole("button"));
    expect(buttons.map((button) => button.querySelector("[data-dot]")?.getAttribute("data-dot"))).toEqual(["success", "flagged", "danger", "danger", "danger"]);
    for (const button of buttons) expect(button.querySelector("[data-dot]")).toHaveAttribute("aria-hidden", "true");
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([
      "修 X, Done, 按钮统一成 36px，开了 PR #128",
      "修 X, Flagged, 缺一个 key",
      "修 X, Gave up, 做不了",
      "修 X, Error, 服务繁忙，稍后重试",
      "修 X, Error, 被停止了",
    ]);
    expect(rows[3]).not.toHaveTextContent("服务繁忙");
  });

  it("keeps the phone report dots and omits the neutral dot", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse") }));
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const { container } = list([report({ status: "problem" })]);
    const dot = container.querySelector("[data-dot]") as HTMLElement;
    expect(dot).toHaveAttribute("data-dot", "flagged");
    expect(dot).toHaveAttribute("aria-hidden", "true");
    expect(dot.className).toContain("bg-flagged");
    expect(dot.className).toContain("rounded-full");
    expect(dot.closest("[data-bubble]")).not.toBeNull();
    const dots = list([report(), report({ status: "gave_up" }), report({ status: "unformatted" })]).container.querySelectorAll("[data-dot]");
    expect(Array.from(dots).map((d) => d.getAttribute("data-dot"))).toEqual(["success", "danger"]);
  });

  it("names a neutral phone report by its title and first line", () => {
    const { container } = list([report({ status: "unformatted", summary: "我改完了" })]);
    const row = container.querySelector("[data-worker-report]") as HTMLElement;
    expect(row).toHaveAttribute("data-tone", "neutral");
    expect(row.querySelector("[data-dot]")).toBeNull();
    expect(within(row).getByRole("button")).toHaveAccessibleName("修 X, 我改完了");
  });

  it.each(["turn_failed", "worktree_failed"] as const)("opens the failed Worker from the desktop %s row, including after it is read", async (event) => {
    const onOpenWorker = vi.fn();
    const actions = { onOpenWorker, device: LOCAL_DEVICE, opened: createOpened(), player: idlePlayer };
    const message = report({ event, status: null, summary: "branch conflict" });
    const row = (status: Message["status"]) => <ChatActsContext.Provider value={actions}><Notice message={{ ...message, status }} /></ChatActsContext.Provider>;
    const { rerender } = render(row("queued"));
    for (const status of ["queued", "replied"] as const) {
      rerender(row(status));
      const button = screen.getByRole("button", { name: /^Error\s*修 X/ });
      expect(within(button).getByRole("img", { name: "Error" })).toBeVisible();
      expect(button).not.toHaveTextContent("branch conflict");
      await userEvent.click(button);
      expect(onOpenWorker).toHaveBeenLastCalledWith(30);
    }
    expect(onOpenWorker).toHaveBeenCalledTimes(2);
  });

  it("老数据：meta 里没有 summary、status 也能显示", () => {
    const old = makeWorkerLine({ id: 5, line: { event: "report" } });
    old.meta = { workerId: 3, workerConversationId: 30, title: "修 X", readonly: false, event: "report" };
    const { container } = list([old]);
    expect(container.querySelector("[data-worker-report]")).toHaveTextContent("修 X");
  });

  it("汇报后面项目经理的回复另起一轮", () => {
    const { container } = list([makeMessage({ id: 1, text: "派好了" }), { ...report(), status: "replied" }, makeMessage({ id: 6, text: "收到" })]);
    expect(turns(container)).toHaveLength(2);
    expect(container.querySelectorAll("[data-worker-report]")).toHaveLength(1);
  });

  it("shows Worker messages without sender headers", () => {
    const worker: AgentIdentity = { name: "修 X", look: pm.look, neutral: true };
    const { container } = list([makeMessage({ id: 1, sender: "pm", text: "任务：修 X", status: "replied" }), makeMessage({ id: 2, text: "好的" })], {
      agentOf: (m) => (m.sender === "pm" ? pm : worker),
    });
    expect(container.querySelector("[data-slot='agent-head']")).toBeNull();
    expect(container).toHaveTextContent("任务：修 X");
    expect(container).toHaveTextContent("好的");
  });


});

describe("系统行", () => {
  it("建项目、挂文件夹：结构化活动条靠左展示（小号字、透明底），不居中、没有灰气泡", () => {
    const { container } = list([makeSystemMessage({ id: 1, text: "项目已建好", event: { event: "project.created", projectId: 1 } })]);
    const notice = screen.getByText("项目已建好").closest("[data-notice]") as HTMLElement;
    expect(notice).toHaveAttribute("data-side", "left");
    expect(within(notice).getByText("Project")).toBeInTheDocument();
    expect(notice.parentElement).not.toHaveClass("bg-panel");
    expect(notice.parentElement?.className).not.toMatch(/(^|\s)border(-|\s|$)/);
    expect(notice.className).not.toContain("justify-center");
    expect(container.innerHTML).not.toContain("bg-muted");
  });

  it("连续同族系统事件合并在同一个活动条容器里，不重复画外边框", () => {
    const { container } = list([
      makeSystemMessage({ id: 1, text: "挂上了文件夹：/repo", event: { event: "folder.attached", projectId: 1, folderId: 1, path: "/repo" } }),
      makeSystemMessage({ id: 2, text: "项目经理改了性格设定", event: { event: "persona.changed", pmId: 1, personaChangeId: 1, revertOf: null } }),
    ]);
    const groups = container.querySelectorAll("[data-event-group]");
    expect(groups).toHaveLength(1);
    expect(within(groups[0] as HTMLElement).getByText("Folder")).toBeInTheDocument();
    expect(within(groups[0] as HTMLElement).getByText("Memory")).toBeInTheDocument();
    expect(within(groups[0] as HTMLElement).getByRole("button", { name: "Undo" })).toBeInTheDocument();
  });

  it("不在一轮里的派出、收工：很淡的一行，点开 Worker", async () => {
    const onOpenWorker = vi.fn();
    list([makeUserMessage({ id: 1, text: "hi" }), makeWorkerLine({ id: 2, line: { event: "ended" } })], { actions: actions({ onOpenWorker }) });
    await userEvent.click(screen.getByRole("button", { name: "修 X Ended" }));
    expect(onOpenWorker).toHaveBeenCalledWith(30);
  });

  it("你直接对 Worker 说的话：很淡的一行，不另起项目经理的回复", () => {
    const { container } = list([makeWorkerLine({ id: 1, line: { event: "user_message", summary: "顺便改 README" } })]);
    expect(screen.getByRole("button", { name: "修 X You said 顺便改 README" }).closest("[data-notice]")).not.toBeNull();
    expect(turns(container)).toHaveLength(0);
  });

  it.each([
    ["触发器", "【触发器 #1「日报」】定时提醒\n汇总昨天合并的 PR", "日报 定时提醒"],
    ["升级前留下的定时任务", "【定时任务：日报（原定 09:00）】\n汇总昨天合并的 PR", "定时任务：日报（原定 09:00）"],
  ])("%s到点：一行系统样子的标题（没有头像），点开看任务说明；项目经理的回复另起一轮", async (_label, text, title) => {
    const { container } = list([
      makeSystemMessage({
        id: 1,
        text,
        status: "replied",
        event: { event: "trigger.fire", triggerId: 1, name: "日报", firedAt: 0 },
      }),
      makeMessage({ id: 2, text: "昨日汇报" }),
    ]);
    const run = container.querySelector("[data-event='trigger.fire']") as HTMLElement;
    expect(run.querySelector("[data-slot='avatar']")).toBeNull();
    expect(screen.queryByText("汇总昨天合并的 PR")).not.toBeInTheDocument();
    await userEvent.click(within(run).getByRole("button", { name: title }));
    expect(screen.getByText("汇总昨天合并的 PR")).toBeInTheDocument();
    expect(turns(container)).toHaveLength(1);
    expect(run.compareDocumentPosition(turns(container)[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("触发器没跑成、换会话失败：很淡的一行，原因写成人话，meta.rawReason 在 [data-notice] 的 title（老数据回退到 text）", () => {
    list([
      makeSystemMessage({
        id: 1,
        text: "触发器没跑成：日报：claude_not_found: spawn claude ENOENT",
        event: { event: "trigger.failed", triggerId: 1, name: "日报", messageId: 9 },
      }),
      makeSystemMessage({
        id: 2,
        text: "触发器没跑成：巡检：Claude 服务繁忙，稍后重试",
        event: { event: "trigger.failed", triggerId: 2, name: "巡检", messageId: 10, rawReason: 'API Error: 529 {"type":"overloaded_error"}' },
      }),
      makeSystemMessage({
        id: 3,
        text: "交接没写成，没换会话：Claude 服务繁忙，稍后重试",
        event: { event: "handover.failed", handoverId: 5, attempt: 1, rawReason: 'API Error: 529 {"type":"overloaded_error"}' },
      }),
    ]);
    expect(screen.getByText("触发器没跑成：日报：claude_not_found: spawn claude ENOENT").closest("[data-notice]")).toHaveAttribute(
      "title",
      "触发器没跑成：日报：claude_not_found: spawn claude ENOENT",
    );
    expect(screen.getByText('Trigger "巡检" failed: 服务繁忙，稍后重试').closest("[data-notice]")).toHaveAttribute(
      "title",
      'API Error: 529 {"type":"overloaded_error"}',
    );
    expect(screen.getByText("Session handover failed: 服务繁忙，稍后重试").closest("[data-notice]")).toHaveAttribute(
      "title",
      'API Error: 529 {"type":"overloaded_error"}',
    );
  });

  it("一轮结束后的系统行不并进这一轮：排在复制和时间后面", () => {
    const { container } = list([makeUserMessage({ id: 1, text: "hi" }), makeMessage({ id: 2, text: "好" }), makeSystemMessage({ id: 3, text: "挂上了文件夹" })]);
    const copy = screen.getByRole("button", { name: "Copy" });
    expect(copy.compareDocumentPosition(screen.getByText("挂上了文件夹")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(turns(container)).toHaveLength(1);
  });
});

describe("消息状态（照微信）：不写字，只有没发出去左边一个红色感叹号", () => {
  const UNSENT = "Not sent. Click to resend";
  const rightArticles = (container: HTMLElement) => Array.from(container.querySelectorAll("article[data-side='right']")) as HTMLElement[];

  it("排队中、已送达、处理中、已回复、已停止、已取消：气泡下面和旁边都不写字", () => {
    const { container } = list(
      (["queued", "delivered", "processing", "replied", "stopped", "cancelled"] as const).map((status, i) => makeUserMessage({ id: i + 1, text: `第 ${i + 1} 句`, status })),
    );
    for (const article of rightArticles(container)) {
      expect(article.querySelector("[data-unsent]")).toBeNull();
      expect(article.textContent).toMatch(/^第 \d 句$/);
    }
    expect(screen.queryByText(/Queued|已停止|已取消|已回复/)).toBeNull();
  });

  it("已取消的气泡用实色 muted 底和字色，别的气泡保持用户气泡底色", () => {
    const { container } = list([makeUserMessage({ id: 1, status: "cancelled" }), makeUserMessage({ id: 2, status: "stopped" }), makeUserMessage({ id: 3, status: "queued" })]);
    const bubbles = Array.from(container.querySelectorAll("[data-bubble]"));
    expect(bubbles[0]).toHaveClass("bg-disabled", "text-muted-foreground");
    expect(bubbles[0]!.className).not.toContain("opacity-");
    for (const bubble of bubbles.slice(1)) {
      expect(bubble).toHaveClass("bg-bubble-me");
      expect(bubble).not.toHaveClass("bg-disabled");
    }
  });

  it("失败：气泡左边、垂直居中一个红色感叹号按钮，点了重发；人话和原始错误在 title，不另起一行", () => {
    const raw = "error_during_execution: API Error: 529 Overloaded";
    const onRetryMessage = vi.fn();
    const { container } = render(
      <MessageList messages={[makeUserMessage({ id: 1, text: "查一下", status: "failed", failureReason: raw })]} pending={[]} agentOf={() => pm} hasMore={false} older={undefined} onLoadOlder={() => {}} onRetry={() => {}} actions={actions({ onRetryMessage })} />,
    );
    const [article] = rightArticles(container);
    const mark = within(article!).getByRole("button", { name: UNSENT });
    expect(mark).toHaveAttribute("title", `Not sent: 服务繁忙，稍后重试. Click to resend\n${raw}`);
    expect(article).toHaveTextContent(/^!查一下$/);
    const row = mark.parentElement as HTMLElement;
    expect(row).toHaveClass("flex", "items-center", "justify-end");
    expect(row.firstElementChild).toBe(mark);
    expect(mark.querySelector("span")).toHaveClass("size-5", "rounded-full", "bg-danger-soft", "text-danger");
    expect(mark.querySelector("span")).not.toHaveClass("bg-danger");
    expect(mark.querySelector("span")).not.toHaveClass("text-white");
    fireEvent.click(mark);
    expect(onRetryMessage).toHaveBeenCalledWith(1, undefined);
  });

  it("失败没有原因（老数据）：只有感叹号，title 是“Not sent. Click to resend”", () => {
    const { container } = list([makeUserMessage({ id: 1, status: "failed", failureReason: null })]);
    expect(within(rightArticles(container)[0]!).getByRole("button", { name: UNSENT })).toHaveAttribute("title", UNSENT);
  });
});

describe("Copy", () => {
  it("每一轮回复下面：复制按钮 + 时间；复制拿到的是这一轮文字的 Markdown 原文", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    list(turn());
    const copy = screen.getByRole("button", { name: "Copy" });
    expect(copy.parentElement).toHaveTextContent(/\d{1,2}[:/]\d{1,2}/);
    fireEvent.click(copy);
    expect(writeText).toHaveBeenCalledWith("先派了一个。\n\n**派好了**\n\n- 修登录页");
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("每一轮各有一个复制", () => {
    list([...turn(), makeUserMessage({ id: 8, text: "再来" }), makeMessage({ id: 9, text: "好" })]);
    expect(screen.getAllByRole("button", { name: "Copy" })).toHaveLength(2);
  });
});

describe("老数据、空对话、字号", () => {
  it("工具消息没有 meta、消息没有时间以外的字段：照常显示", async () => {
    const tool = makeToolMessage({ id: 2, text: "Read: a.ts", meta: null });
    const { container } = list([makeUserMessage({ id: 1 }), tool, makeMessage({ id: 3, text: "看完了" })]);
    await userEvent.click(screen.getByRole("button", { name: /Worked for/ }));
    expect(container).toHaveTextContent("Read: a.ts");
  });

  it("没有 step 的会话（老服务端）：状态写 Working", () => {
    const { container } = list([makeUserMessage({ id: 1 })], { status: <AgentStatus session={makeSession({ status: "running", activity: "working" })} /> });
    expect(workLines(container)[0]).toHaveTextContent("Working…");
  });

  it("空对话：名字和“还没有消息”", () => {
    const { container } = list([]);
    const empty = container.querySelector("[data-empty]") as HTMLElement;
    expect(empty).toHaveTextContent("小林");
    expect(empty).toHaveTextContent("No messages yet");
    expect(empty.querySelector("[data-slot=avatar]")).toBeNull();
  });

  it("消息流里不用 13px（右栏那一档）", () => {
    const { container } = list([...turn(), makeUserMessage({ id: 8, status: "queued" })], { hasMore: true });
    expect(container.innerHTML).not.toMatch(/\btext-small\b/);
  });
});

describe("Worker 回复末尾的汇报块", () => {
  it("显示时去掉 === 汇报 === 标记、每项一行；复制拿到的还是原文", async () => {
    const raw = "改好了\n\n=== 汇报 ===\n状态: 做完了\n摘要: 按钮统一\n=== 汇报结束 ===";
    expect(displayText(raw)).toBe("改好了\n\n---\n\n- 状态: 做完了\n- 摘要: 按钮统一");
    expect(displayText("没有汇报块")).toBe("没有汇报块");
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { container } = list([makeMessage({ id: 1, text: raw })]);
    expect(container).not.toHaveTextContent("=== 汇报");
    expect(container.querySelectorAll(".markdown li")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith(raw);
  });
});

describe("送达与执行失败分开显示", () => {
  it("服务端确认送达后执行失败：没有红色未发送标记，仍能重试并查看错误", async () => {
    const onRetryMessage = vi.fn();
    const { container } = list([makeUserMessage({ id: 1, status: "failed", meta: { deliveryConfirmed: true }, failureReason: "error: http2: server sent GOAWAY" })], { actions: actions({ onRetryMessage }) });
    expect(container.querySelector("[data-unsent]")).toBeNull();
    const retry = screen.getByRole("button", { name: "Failed. Retry" });
    expect(retry.title).toContain("GOAWAY");
    await userEvent.click(retry);
    expect(onRetryMessage).toHaveBeenCalledWith(1, undefined);
  });
  it("服务端未送达而失败，仍显示红色发送失败标记", () => {
    const { container } = list([makeUserMessage({ id: 1, status: "failed", failureReason: "spawn_failed: rejected" })]);
    expect(container.querySelector("[data-unsent]")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Not sent. Click to resend" })).toBeInTheDocument();
  });
});

describe("system inputs and progress across turns", () => {
  const item = (id: string, status: "pending" | "in_progress" | "completed") => ({ id, title: id, activeTitle: null, status });
  const checklist = (id: number, ...items: ReturnType<typeof item>[]) =>
    makeMessage({ id, kind: "checklist", collapsed: true, meta: { checklist: items } });
  const wake = (id: number, status: Message["status"], source = "task_graph", taken?: { afterId: number; at: number; midTurn: boolean }) =>
    makeSystemMessage({ id, status, text: "【Step ready】\nDispatch the next step.", meta: { event: "pm.wakeup", source, ref: "step-ready", taken } });
  const initial = () => [
    makeUserMessage({ id: 1, createdAt: 10_000 }),
    checklist(2, item("Check current work", "in_progress")),
  ];

  it.each([false, true])("S1/S2: displays each turn's own list (unfinished work: %s)", async (unfinished) => {
    const first = [item("First check", "completed"), item("Second check", "completed"), item("Third check", unfinished ? "pending" : "completed")];
    const { container } = list([
      makeUserMessage({ id: 1 }),
      checklist(2, ...first),
      makeUserMessage({ id: 3 }),
      checklist(4, ...(unfinished ? [item("Third check", "completed")] : []), item("New check", "completed"), item("Final check", "completed")),
    ]);
    const [firstTurn, secondTurn] = Array.from(container.querySelectorAll<HTMLElement>("[data-turn]"));
    for (const turn of [firstTurn!, secondTurn!]) await userEvent.click(within(turn).getByRole("button", { name: /Worked for/ }));
    expect(firstTurn).toHaveTextContent("First check");
    expect(firstTurn).toHaveTextContent("Second check");
    expect(firstTurn).toHaveTextContent("Third check");
    expect(secondTurn).not.toHaveTextContent("First check");
    expect(secondTurn).not.toHaveTextContent("Second check");
    expect(secondTurn).toHaveTextContent("New check");
    expect(secondTurn).toHaveTextContent("Final check");
    expect(secondTurn!.textContent?.includes("Third check")).toBe(unfinished);
  });

  it.each(["Task graph", "Worker report", "Trigger fire"])("S3/S6: %s waits below the running turn without resetting its timer", async (event) => {
    vi.useFakeTimers();
    vi.setSystemTime(37_000);
    try {
      const notice = event === "Task graph" ? wake(3, "queued") : event === "Worker report"
        ? makeWorkerLine({ id: 3, status: "queued", line: { event: "report", summary: "Done" } })
        : makeSystemMessage({ id: 3, status: "queued", text: "Trigger fire", event: { event: "trigger.fire", triggerId: 1, name: "Trigger fire", firedAt: 0 } });
      const { container, rerender } = list(initial(), { status: running(), stepStartedAt: 10_000 });
      const turn = container.querySelector("[data-turn][data-running='true']")!;
      expect(turn).toHaveTextContent("27s");
      rerender(listView([...initial(), notice, makeToolMessage({ id: 4 })], { status: running(), stepStartedAt: 10_000 }));
      expect(container.querySelectorAll("[data-turn]")).toHaveLength(1);
      expect(turn).toHaveTextContent("27s");
      await act(async () => { vi.advanceTimersByTime(2_000); });
      expect(turn).toHaveTextContent("29s");
      expect(container.querySelectorAll("article[data-side='right']")).toHaveLength(1);
      expect(turn.parentElement?.nextElementSibling).toHaveTextContent(event === "Worker report" ? "修 X" : event);
      expect(container).not.toHaveTextContent("Worked for");
    } finally {
      vi.useRealTimers();
    }
  });

  it("S3: a wakeup Claude takes in the next turn separates the cards and their clocks", () => {
    const probe = resolve("test/fake-claude/late-wakeup.ts");
    const stamp = execFileSync(process.execPath, [probe], { encoding: "utf8", timeout: 10_000 }).trim();
    expect(["false", "true"]).toContain(stamp);
    const midTurn = stamp === "true";
    const { container } = list([
      ...initial(), wake(3, "replied", "task_graph", { afterId: 4, midTurn, at: 60_000 }),
      makeMessage({ id: 4, createdAt: 40_000, text: "First turn reply" }),
      makeToolMessage({ id: 5, createdAt: 64_000 }),
    ]);
    expect(turns(container)).toHaveLength(2);
    const notice = screen.getByRole("button", { name: "Step ready" });
    const [first, second] = workLines(container);
    expect(first).toHaveTextContent("Worked for 30s");
    expect(notice.compareDocumentPosition(first!) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(notice.compareDocumentPosition(second!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(second).toHaveTextContent("Worked for 4s");
    expect(container.querySelectorAll("article[data-side='right']")).toHaveLength(1);
  });

  it("S4: when read mid-turn, the event stays inside the running card even before a text reply", () => {
    const { container } = list([
      ...initial(), wake(3, "processing", "task_graph", { afterId: 4, midTurn: true, at: 30_000 }),
      makeToolMessage({ id: 4 }), makeToolMessage({ id: 5 }),
    ], { status: running(), stepStartedAt: 10_000 });
    const turn = container.querySelector<HTMLElement>("[data-turn][data-running='true']")!;
    expect(within(turn).getByRole("button", { name: "Step ready" })).toBeInTheDocument();
    expect(container.querySelectorAll("[data-turn]")).toHaveLength(1);
    expect(turn).not.toHaveTextContent("Worked for");
  });

  it.each([["task_graph", "Task graph"], ["router", "Router"]])("S5: %s history shows a collapsed event and expands its body", async (source, label) => {
    const view = list([wake(1, "replied", source), makeMessage({ id: 2, text: "Started" })]);
    expect(view.container.querySelector("article[data-side='right']")).toBeNull();
    const trigger = screen.getByRole("button", { name: "Step ready" });
    expect(trigger).toHaveTextContent(label);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Dispatch the next step.")).not.toBeInTheDocument();
    await userEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Dispatch the next step.")).toBeInTheDocument();
  });

  it.each(["Router 拍板", "RouterTools"])("keeps the phone source tag separate from %s and shows the desktop title once", async (title) => {
    const notice = makeSystemMessage({
      id: 1, status: "replied", text: `【${title}】\nDetails`,
      meta: { event: "pm.wakeup", source: "router", ref: "decision:1" },
    });
    const phone = list([notice, makeMessage({ id: 2, text: "Started" })]);
    const trigger = screen.getByRole("button", { name: title });
    expect(trigger.textContent?.match(/Router/g)).toHaveLength(2);
    await userEvent.click(trigger);
    expect(screen.getByText("Details")).toBeVisible();
    phone.unmount();
    const desktop = render(<Notice message={notice} />);
    expect(screen.getByText(title)).toBeVisible();
    expect(desktop.container.textContent).toBe(title);
  });

  it("labels the wake-up for a replaced review as a review, not as a task graph", () => {
    const notice = makeSystemMessage({
      id: 1, status: "replied", text: "【Worker #3（Audit）的审查结论已不适用】\n请重新派一次审查",
      meta: { event: "pm.wakeup", source: "worker_review", ref: "9" },
    });
    list([notice, makeMessage({ id: 2, text: "Started" })]);
    const trigger = screen.getByRole("button", { name: "Worker #3（Audit）的审查结论已不适用" });
    expect(trigger).toHaveTextContent("Review");
    expect(trigger).not.toHaveTextContent("Task graph");
  });

  it("S5: a settled watch notice from before the upgrade is labelled as a watch, not as a task graph", () => {
    const notice = makeSystemMessage({
      id: 1, status: "replied", text: "【在盯的 #1 满足了】\n明早再看",
      meta: { event: "pm.wakeup", source: "task_graph", ref: "watch-settled:1:0" },
    });
    list([notice, makeMessage({ id: 2, text: "Started" })]);
    const trigger = screen.getByRole("button", { name: "在盯的 #1 满足了" });
    expect(trigger).toHaveTextContent("Watch");
    expect(trigger).not.toHaveTextContent("Task graph");
  });

  it("S6: an overdue agenda reminder renders collapsed with a Reminder tag and expands its items", async () => {
    const notice = makeSystemMessage({
      id: 1, status: "replied", text: "【这些事等你处理超过 15 分钟了】\n- 图 #141「取消残留」1 个步骤，全部做完，等你验收交付",
      meta: {
        event: "pm.wakeup", source: "task_graph", ref: "agenda:overdue:1:1-0000000000000000",
        subject: { kind: "pm.agenda", trigger: "overdue", refs: ["graph:141:ready@1000"], round: 1 },
      },
    });
    list([notice, makeMessage({ id: 2, text: "已合并并结束。" })]);
    const trigger = screen.getByRole("button", { name: "这些事等你处理超过 15 分钟了" });
    expect(trigger).toHaveTextContent("Reminder");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/图 #141「取消残留」/)).toBeInTheDocument();
  });

  it("S7: without checklist frames, only action timing and Worked for appear", () => {
    const messages = [makeUserMessage({ id: 1 }), makeToolMessage({ id: 2 })];
    const view = list(messages, { status: running(), stepStartedAt: 10_000 });
    expect(view.container.querySelector("[data-checklist]")).toBeNull();
    expect(screen.getByRole("status", { name: "Status" })).toBeInTheDocument();
    view.rerender(listView(messages));
    expect(view.container.querySelector("[data-checklist]")).toBeNull();
    expect(screen.getByRole("button", { name: /Worked for/ })).toBeInTheDocument();
  });

  it("S9: typed text keeps its right-aligned bubble and starts a new turn", () => {
    const { container } = list([...initial(), makeUserMessage({ id: 3, text: "Continue" })], { status: running() });
    expect(screen.getByText("Continue").closest("article")).toHaveAttribute("data-side", "right");
    expect(container.querySelectorAll("[data-turn]")).toHaveLength(2);
    expect(workLines(container)[0]).toHaveTextContent("Worked for");
  });
});
