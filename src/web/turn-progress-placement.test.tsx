import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand";
import {
  VENDOR_LIST,
  serverInfoFor,
  type ChecklistItem,
  type ChecklistStatus,
  type Message,
  type SessionState,
} from "../shared/index.ts";
import { defaultLookOf } from "../shared/slimes.ts";
import type { TurnSummary } from "../shared/turn.ts";
import { createClient, localClient } from "./client.ts";
import { AgentStatus } from "./components/AgentStatus.tsx";
import { ForwardReply } from "./components/ForwardReply.tsx";
import { MessageList } from "./components/MessageList.tsx";
import { TurnView, type MessageActions } from "./components/Messages.tsx";
import { QuotaPopover } from "./components/QuotaPopover.tsx";
import { RouterTurnRow } from "./components/RouterTurnRow.tsx";
import { TurnProgress } from "./components/TurnProgress.tsx";
import { WorkerConversation } from "./components/WorkerConversation.tsx";
import { DeviceScope, FleetDeviceScopes, FleetLooks } from "./device-scope.tsx";
import type { DeviceStoreLookup } from "./forward-reply.ts";
import { SECOND_TICK_MS } from "./limits.ts";
import type { RouterTurnEntry } from "./router-stream.ts";
import { groupMessages, type QuotaVendor, type WorkerOutcome } from "./selectors.ts";
import { applyTurnUpdate, initialState, type HubState } from "./state.ts";
import {
  makeConversation,
  makeMessage,
  makeSession,
  makeSystemMessage,
  makeToolMessage,
  makeUserMessage,
  makeWorkerConversation,
  makeWorkerLine,
} from "./test-utils.ts";
import { resolveTurnProgressView, turnProgress } from "./turn-progress.ts";
import type { DraftSlot, StagedFiles } from "./upload.ts";
import type { WorkerPick } from "../shared/index.ts";

const PM_IDENTITY = { name: "小林", look: defaultLookOf(1) };
const TEST_SERVER = serverInfoFor("darwin");

const item = (id: string, status: ChecklistStatus, title: string, activeTitle: string | null = null): ChecklistItem => ({
  id,
  title,
  activeTitle,
  status,
});

const snap = (id: number, checklist: ChecklistItem[], createdAt = 10_000 + id * 1_000): Message =>
  makeMessage({ id, kind: "checklist", text: "", meta: { checklist }, collapsed: true, createdAt, updatedAt: createdAt });

const actions = (over: Partial<MessageActions> = {}): MessageActions => ({
  retry: {},
  onOpenWorker: () => {},
  onRetryMessage: () => {},
  onRevertPersona: () => Promise.resolve(),
  ...over,
});

const isFollowing = (before: Node, after: Node): boolean => Boolean(before.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING);

function makeSummary(over: Partial<TurnSummary> & Pick<TurnSummary, "id">): TurnSummary {
  return {
    sessionId: 1,
    conversationId: 1,
    cause: "input",
    status: "ended",
    outcome: "ok",
    stopSource: null,
    failureReason: null,
    parentTurnId: null,
    startedAt: 10_000,
    endedAt: 55_000,
    durationMs: 45_000,
    firstOutputId: 2,
    lastOutputId: 6,
    inputs: [{ messageId: 1, role: "opening", afterMessageId: null }],
    background: null,
    ...over,
  };
}

function makeDraftSlot(): DraftSlot {
  const store = createStore<string>(() => "");
  const pick = createStore<WorkerPick | null>(() => null);
  const target = createStore<string | null>(() => null);
  const heldTarget = createStore(() => null);
  const focusRev = createStore<number>(() => 0);
  return {
    store,
    get: () => store.getState(),
    set: (value) => store.setState(value),
    clearIfMatch: (trimmed) => {
      if (store.getState().trim() === trimmed) store.setState("");
    },
    subscribe: (listener) => store.subscribe(listener),
    pick,
    getPick: () => pick.getState(),
    setPick: (next) => pick.setState(next),
    clearPickIfMatch: (sent) => {
      if (pick.getState() === sent) pick.setState(null);
    },
    target,
    getTarget: () => target.getState(),
    setTarget: (key) => target.setState(key),
    clearTargetIfMatch: (sent) => {
      if (target.getState() === sent) target.setState(null);
    },
    heldTarget,
    focusRev,
    restore: (text, workerPick) => {
      store.setState(text);
      pick.setState(workerPick);
    },
  };
}

function makeStagedFiles(): StagedFiles {
  return {
    owner: "o",
    files: [],
    busy: false,
    notice: null,
    add: () => {},
    remove: () => {},
    removeSent: () => {},
    dismissNotice: () => {},
    track: () => {},
  };
}

function sampleSteps(running: boolean) {
  const work = [
    makeToolMessage({ id: 2, text: "Read: src/web/components/Messages.tsx", createdAt: 12_000 }),
    makeToolMessage({ id: 4, text: "Bash: pnpm exec vitest run", createdAt: 18_000 }),
  ];
  const checklists = running
    ? [
        snap(1, [item("s1", "in_progress", "检查现有排版"), item("s2", "pending", "跑回归测试"), item("s3", "pending", "整理结论")], 11_000),
        snap(
          3,
          [
            item("s1", "completed", "检查现有排版"),
            item("s2", "in_progress", "跑回归测试", "正在跑回归测试"),
            item("s3", "pending", "整理结论"),
          ],
          16_000,
        ),
      ]
    : [
        snap(1, [item("s1", "in_progress", "检查现有排版"), item("s2", "pending", "跑回归测试"), item("s3", "pending", "整理结论")], 11_000),
        snap(
          3,
          [
            item("s1", "completed", "检查现有排版"),
            item("s2", "in_progress", "跑回归测试"),
            item("s3", "pending", "整理结论"),
          ],
          16_000,
        ),
        snap(
          5,
          [
            item("s1", "completed", "检查现有排版"),
            item("s2", "completed", "跑回归测试"),
            item("s3", "completed", "整理结论"),
          ],
          24_000,
        ),
      ];
  return { work, checklists };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("TurnProgress below reply text: new and changed behavior", () => {
  it("S2: running turn places checklist and live action status below committed and streaming text", () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const { work, checklists } = sampleSteps(true);
    const turn = {
      work,
      checklists,
      parts: [makeMessage({ id: 6, text: "我先核对一下现有消息流结构。", createdAt: 20_000 })],
      startedAt: 10_000,
      endedAt: 20_000,
      turnId: 101,
      durationMs: null,
    };
    const status = <AgentStatus session={makeSession({ status: "running", activity: "working", step: { type: "tool_use", name: "Bash", input: {} } })} />;
    const { container } = render(
      <TurnView
        turn={turn}
        identity={PM_IDENTITY}
        status={status}
        stepStartedAt={84_000}
        streamingText="正在继续核对样式和收起逻辑……"
        actions={actions()}
      />,
    );

    const head = container.querySelector("[data-turn]") as HTMLElement;
    const committed = screen.getByText("我先核对一下现有消息流结构。");
    const streaming = screen.getByText("正在继续核对样式和收起逻辑……");
    const progressEl = container.querySelector("[data-turn-progress='running']") as HTMLElement;
    const checklistEl = container.querySelector("[data-checklist]") as HTMLElement;
    const workLine = container.querySelector("[data-work-line]") as HTMLElement;

    expect(container.querySelectorAll("[data-turn-progress]")).toHaveLength(1);
    expect(isFollowing(head, committed)).toBe(true);
    expect(isFollowing(committed, streaming)).toBe(true);
    expect(isFollowing(streaming, progressEl)).toBe(true);
    expect(isFollowing(checklistEl, workLine)).toBe(true);
    expect(container.querySelector("[data-action-elapsed]")).toHaveTextContent("16s");
  });

  it("S3: multi-segment text interleaved with tools keeps one header, prose in order, and one progress block below all prose", async () => {
    const user = userEvent.setup();
    const messages: Message[] = [
      makeUserMessage({ id: 1, text: "排查并修复布局", status: "processing", createdAt: 10_000 }),
      snap(2, [item("s1", "in_progress", "读取组件"), item("s2", "pending", "运行验证")], 11_000),
      makeMessage({ id: 3, text: "第一段：已定位到进度块位置。", createdAt: 12_000 }),
      makeToolMessage({ id: 4, text: "Read: src/web/components/Messages.tsx", createdAt: 13_000 }),
      snap(5, [item("s1", "completed", "读取组件"), item("s2", "in_progress", "运行验证")], 14_000),
      makeMessage({ id: 6, text: "第二段：接下来跑验证脚本。", createdAt: 15_000 }),
      makeToolMessage({ id: 7, text: "Bash: pnpm typecheck", createdAt: 16_000 }),
    ];
    const runningSummary = makeSummary({
      id: 201,
      status: "running",
      outcome: null,
      endedAt: null,
      durationMs: null,
      firstOutputId: 2,
      lastOutputId: 7,
    });
    const status = <AgentStatus session={makeSession({ status: "running", activity: "working", step: { type: "tool_use", name: "Bash", input: {} } })} />;
    const { container } = render(
      <MessageList
        messages={messages}
        turns={[runningSummary]}
        activeTurnId={201}
        pending={[]}
        agentOf={() => PM_IDENTITY}
        hasMore={false}
        older={undefined}
        onLoadOlder={() => {}}
        onRetry={() => {}}
        actions={actions()}
        status={status}
        stepStartedAt={16_000}
        statusAgent={PM_IDENTITY}
        streamingText="第三段：类型检查即将完成。"
      />,
    );

    expect(container.querySelectorAll("[data-slot='agent-head']")).toHaveLength(0);
    const p1 = screen.getByText("第一段：已定位到进度块位置。");
    const p2 = screen.getByText("第二段：接下来跑验证脚本。");
    const p3 = screen.getByText("第三段：类型检查即将完成。");
    const progressEl = container.querySelector("[data-turn-progress='running']") as HTMLElement;
    expect(isFollowing(p1, p2)).toBe(true);
    expect(isFollowing(p2, p3)).toBe(true);
    expect(isFollowing(p3, progressEl)).toBe(true);

    const trigger = within(container.querySelector("[data-work-line]") as HTMLElement).getByRole("button");
    await user.click(trigger);
    const processEl = container.querySelector("[data-progress-process]") as HTMLElement;
    expect(isFollowing(trigger, processEl)).toBe(true);
    expect(isFollowing(p3, processEl)).toBe(true);
    expect(processEl).toHaveTextContent("Bash: pnpm typecheck");
    expect(processEl).not.toHaveTextContent("Read: src/web/components/Messages.tsx");
  });

  it("S4: ended turn collapses Worked for below reply text and above Copy + time, and expands checklist downward without moving text", async () => {
    const user = userEvent.setup();
    const { work, checklists } = sampleSteps(false);
    const turn = {
      work,
      checklists,
      parts: [makeMessage({ id: 6, text: "已整理好完整方案与验证结果。", createdAt: 171_000 })],
      startedAt: 10_000,
      endedAt: 171_000,
      turnId: 301,
      durationMs: 161_000,
    };
    const { container } = render(<TurnView turn={turn} identity={PM_IDENTITY} status={null} stepStartedAt={null} actions={actions()} />);

    const reply = screen.getByText("已整理好完整方案与验证结果。");
    const worked = screen.getByRole("button", { name: /Worked for 2m 41s/ });
    const copy = screen.getByRole("button", { name: "Copy" });

    expect(isFollowing(reply, worked)).toBe(true);
    expect(isFollowing(worked, copy)).toBe(true);
    expect(container.querySelector("[data-checklist]")).toBeNull();

    await user.click(worked);
    const list = container.querySelector("[data-checklist]") as HTMLElement;
    expect(isFollowing(reply, worked)).toBe(true);
    expect(isFollowing(worked, list)).toBe(true);
    expect(isFollowing(list, copy)).toBe(true);

    const step2 = within(container.querySelector('[data-checklist-item="s2"]') as HTMLElement).getByRole("button");
    await user.click(step2);
    expect(container).toHaveTextContent("Bash: pnpm exec vitest run");
    expect(container).not.toHaveTextContent("Read: src/web/components/Messages.tsx");
  });

  it("S5: two consecutive turns each keep their own progress block below their own reply text", () => {
    const messages: Message[] = [
      makeUserMessage({ id: 1, text: "第一问", status: "replied", createdAt: 10_000 }),
      snap(2, [item("a", "completed", "核对日志")], 12_000),
      makeToolMessage({ id: 3, text: "Read: a.log", createdAt: 14_000 }),
      makeMessage({ id: 4, text: "第一轮回复正文。", createdAt: 25_000 }),
      makeUserMessage({ id: 5, text: "第二问", status: "processing", createdAt: 40_000 }),
      snap(6, [item("b", "in_progress", "运行检查")], 42_000),
      makeMessage({ id: 7, text: "第二轮回复进行中。", createdAt: 45_000 }),
    ];
    const t1 = makeSummary({ id: 401, startedAt: 10_000, endedAt: 25_000, durationMs: 15_000, firstOutputId: 2, lastOutputId: 4 });
    const t2 = makeSummary({
      id: 402,
      status: "running",
      outcome: null,
      startedAt: 40_000,
      endedAt: null,
      durationMs: null,
      firstOutputId: 6,
      lastOutputId: 7,
      inputs: [{ messageId: 5, role: "opening", afterMessageId: 4 }],
    });
    const status = <AgentStatus session={makeSession({ status: "running", activity: "working", step: { type: "thinking" } })} />;
    const { container } = render(
      <MessageList
        messages={messages}
        turns={[t1, t2]}
        activeTurnId={402}
        pending={[]}
        agentOf={() => PM_IDENTITY}
        hasMore={false}
        older={undefined}
        onLoadOlder={() => {}}
        onRetry={() => {}}
        actions={actions()}
        status={status}
        stepStartedAt={45_000}
        statusAgent={PM_IDENTITY}
      />,
    );

    const turns = Array.from(container.querySelectorAll<HTMLElement>("[data-turn]"));
    expect(turns).toHaveLength(2);
    const firstReply = within(turns[0]!).getByText("第一轮回复正文。");
    const firstProgress = turns[0]!.querySelector("[data-turn-progress='ended']") as HTMLElement;
    expect(isFollowing(firstReply, firstProgress)).toBe(true);

    const secondReply = within(turns[1]!).getByText("第二轮回复进行中。");
    const secondProgress = turns[1]!.querySelector("[data-turn-progress='running']") as HTMLElement;
    expect(isFollowing(secondReply, secondProgress)).toBe(true);
  });

  it("S6: tracked running turn settles in place below reply text on turn.updated and ignores stale running summaries", () => {
    const messages: Message[] = [
      makeUserMessage({ id: 1, text: "继续", status: "processing", createdAt: 10_000 }),
      snap(2, [item("s1", "completed", "拉取状态")], 12_000),
      makeMessage({ id: 3, text: "状态已恢复。", createdAt: 18_000 }),
    ];
    const running = makeSummary({
      id: 501,
      status: "running",
      outcome: null,
      endedAt: null,
      durationMs: null,
      firstOutputId: 2,
      lastOutputId: 3,
    });
    const ended = makeSummary({ id: 501, status: "ended", outcome: "ok", endedAt: 32_000, durationMs: 22_000, firstOutputId: 2, lastOutputId: 3 });

    const baseState: HubState = {
      ...initialState,
      conversations: { 1: { conversation: makeConversation({ id: 1 }), messages, hasMore: false, turns: [running] } },
    };
    const settledState = applyTurnUpdate(baseState, ended);
    expect(applyTurnUpdate(settledState, running)).toBe(settledState);

    const settledTurn = groupMessages(messages, settledState.conversations[1]!.turns).items.find((entry) => entry.kind === "turn")!;
    render(<TurnView turn={settledTurn} identity={PM_IDENTITY} status={null} stepStartedAt={null} actions={actions()} />);
    const reply = screen.getByText("状态已恢复。");
    const worked = screen.getByRole("button", { name: /Worked for 22s/ });
    expect(isFollowing(reply, worked)).toBe(true);
  });

  it("S7: mid-turn wakeup renders above running TurnProgress while queued wakeup waits below the running turn", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(37_000);
    const messages: Message[] = [
      makeUserMessage({ id: 1, text: "处理发布", status: "processing", createdAt: 10_000 }),
      snap(2, [item("s1", "in_progress", "检查分支")], 11_000),
      makeMessage({ id: 3, text: "先检查当前分支。", createdAt: 14_000 }),
      makeSystemMessage({
        id: 4,
        status: "processing",
        text: "【子步骤已完成】\n继续下一步。",
        meta: { event: "pm.wakeup", source: "task_graph", ref: "mid-1", taken: { afterId: 3, at: 16_000, midTurn: true } },
        createdAt: 16_000,
      }),
      makeSystemMessage({
        id: 5,
        status: "queued",
        text: "【新任务排队】\n等本轮结束。",
        meta: { event: "pm.wakeup", source: "task_graph", ref: "queue-1" },
        createdAt: 20_000,
      }),
    ];
    const runningSummary = makeSummary({
      id: 601,
      status: "running",
      outcome: null,
      endedAt: null,
      durationMs: null,
      firstOutputId: 2,
      lastOutputId: 3,
      inputs: [
        { messageId: 1, role: "opening", afterMessageId: null },
        { messageId: 4, role: "mid_turn", afterMessageId: 3 },
      ],
    });
    const status = <AgentStatus session={makeSession({ status: "running", activity: "working", step: { type: "thinking" } })} />;
    const { container } = render(
      <MessageList
        messages={messages}
        turns={[runningSummary]}
        activeTurnId={601}
        pending={[]}
        agentOf={() => PM_IDENTITY}
        hasMore={false}
        older={undefined}
        onLoadOlder={() => {}}
        onRetry={() => {}}
        actions={actions()}
        status={status}
        stepStartedAt={10_000}
        statusAgent={PM_IDENTITY}
      />,
    );

    const midNotice = screen.getByRole("button", { name: "子步骤已完成" });
    const progressEl = container.querySelector("[data-turn-progress='running']") as HTMLElement;
    const queuedNotice = screen.getByRole("button", { name: "新任务排队" });
    expect(isFollowing(midNotice, progressEl)).toBe(true);
    expect(isFollowing(progressEl, queuedNotice)).toBe(true);
    expect(container.querySelector("[data-action-elapsed]")).toHaveTextContent("27s");
    await act(async () => {
      vi.advanceTimersByTime(2 * SECOND_TICK_MS);
    });
    expect(container.querySelector("[data-action-elapsed]")).toHaveTextContent("29s");
  });

  it("S8: error retry, rate-limit wait, interrupted checklist, WorkerFailureStrip, and QuotaPopover stay cleanly below text", async () => {
    const user = userEvent.setup();
    const partialTurn = {
      work: [makeToolMessage({ id: 2, text: "Bash: pnpm test" })],
      checklists: [
        snap(1, [
          item("a", "completed", "读取改动"),
          item("b", "in_progress", "跑集成测试"),
          item("c", "pending", "汇总汇报"),
          item("d", "cancelled", "跳过旧项"),
        ]),
      ],
      parts: [makeMessage({ id: 3, text: "已读完改动，准备跑测试。" })],
      startedAt: 10_000,
      endedAt: 35_000,
      turnId: 701,
      durationMs: null,
    };

    const retryStatus = (
      <AgentStatus
        session={makeSession({
          status: "running",
          activity: "working",
          apiRetry: { attempt: 2, maxRetries: 10, retryAt: null, errorStatus: 529, error: "overloaded" },
        })}
      />
    );
    const { container, rerender } = render(
      <TurnView turn={partialTurn} identity={PM_IDENTITY} status={retryStatus} stepStartedAt={null} actions={actions()} />,
    );
    expect(isFollowing(screen.getByText("已读完改动，准备跑测试。"), screen.getByRole("status", { name: "Status" }))).toBe(true);
    expect(screen.getByRole("status", { name: "Status" })).toHaveTextContent("Retrying 2/10");

    const quotaStatus = (
      <AgentStatus
        session={makeSession({
          status: "running",
          activity: "idle",
          rateLimit: { status: "rejected", resetsAt: 1_900_000_000, windows: {} },
        })}
      />
    );
    rerender(<TurnView turn={partialTurn} identity={PM_IDENTITY} status={quotaStatus} stepStartedAt={null} actions={actions()} />);
    const rateLimited = screen.getByRole("status", { name: "Status" });
    expect(isFollowing(screen.getByText("已读完改动，准备跑测试。"), rateLimited)).toBe(true);
    expect(rateLimited.textContent).toMatch(/^Usage limit reached, resets /);
    expect(container.querySelector("[data-action-elapsed]")).toBeNull();

    rerender(<TurnView turn={{ ...partialTurn, durationMs: 25_000 }} identity={PM_IDENTITY} status={null} stepStartedAt={null} actions={actions()} />);
    const worked = screen.getByRole("button", { name: /Worked for 25s/ });
    expect(isFollowing(screen.getByText("已读完改动，准备跑测试。"), worked)).toBe(true);
    await user.click(worked);
    expect([...container.querySelectorAll("[data-checklist-item]")].map((el) => el.getAttribute("data-status"))).toEqual([
      "completed",
      "in_progress",
      "pending",
      "cancelled",
    ]);

    const workerConv = makeWorkerConversation({ id: 30, pmId: 1, title: "检查测试" });
    const workerMessages: Message[] = [
      makeMessage({ id: 1, conversationId: 30, sender: "pm", text: "请运行回归测试" }),
      snap(2, [item("w1", "in_progress", "运行测试")], 12_000),
      makeMessage({ id: 3, conversationId: 30, text: "已启动回归测试，遇到连接中断。", createdAt: 15_000 }),
    ];
    const failureOutcome: WorkerOutcome = {
      id: 99,
      at: 20_000,
      line: makeWorkerLine({
        id: 99,
        conversationId: 1,
        line: { workerId: 3, workerConversationId: 30, title: "检查测试", event: "turn_failed", summary: "Connection error" },
      }).meta as WorkerOutcome["line"],
      reportBody: null,
    };
    const workerView = render(
      <DeviceScope client={createClient(null)} server={TEST_SERVER}>
        <WorkerConversation
          title="检查测试"
          phase="open"
          pm={PM_IDENTITY}
          outcomes={[failureOutcome]}
          view={{ conversation: workerConv, messages: workerMessages, hasMore: false }}
          pending={[]}
          session={makeSession({ sessionId: 300, conversationId: 30, status: "running", activity: "idle" })}
          older={undefined}
          draft={makeDraftSlot()}
          staging={makeStagedFiles()}
          notices={null}
          onSend={() => {}}
          onRetry={() => {}}
          onStop={() => Promise.resolve()}
          onLoadOlder={() => {}}
          actions={actions()}
        />
      </DeviceScope>,
    );
    const workerReply = within(workerView.container).getByText("已启动回归测试，遇到连接中断。");
    const workerProgress = workerView.container.querySelector("[data-turn-progress='ended']") as HTMLElement;
    const workerFailure = workerView.container.querySelector("[data-worker-failure='turn_failed']") as HTMLElement;
    expect(isFollowing(workerReply, workerProgress)).toBe(true);
    expect(isFollowing(workerProgress, workerFailure)).toBe(true);

    const quota: QuotaVendor[] = [
      {
        id: "provider-a",
        name: "Provider Alpha",
        exhausted: true,
        windows: [{ key: "five_hour", short: "5h", percent: 100, resetsAt: 1_900_000_000, warning: true }],
      },
    ];
    const quotaView = render(
      <DeviceScope client={createClient(null)} server={TEST_SERVER}>
        <QuotaPopover quota={quota} />
      </DeviceScope>,
    );
    await user.click(within(quotaView.container).getByRole("button", { name: "Usage limit reached" }));
    expect(await screen.findByRole("dialog", { name: "Usage" })).toBeVisible();
  });

  it("S9: resolveTurnProgressView resolves all four variants cleanly and prevents empty running shells or hidden active checklists", () => {
    const emptyProgress = turnProgress([], []);
    const { work, checklists } = sampleSteps(true);
    const activeProgress = turnProgress(work, checklists);
    const workOnlyProgress = turnProgress(work, []);

    expect(
      resolveTurnProgressView({
        progress: emptyProgress,
        running: true,
        hasStatus: false,
        workedForMs: null,
        showDuration: true,
      }),
    ).toEqual({ kind: "hidden" });

    const runningStepsNoStatus = resolveTurnProgressView({
      progress: activeProgress,
      running: true,
      hasStatus: false,
      workedForMs: null,
      showDuration: true,
    });
    expect(runningStepsNoStatus).toMatchObject({ kind: "running", hasStatus: false });
    if (runningStepsNoStatus.kind === "running") {
      expect(runningStepsNoStatus.steps).toHaveLength(3);
      expect(runningStepsNoStatus.activeProcess.map((m) => m.id)).toEqual([4]);
    }

    expect(
      resolveTurnProgressView({
        progress: emptyProgress,
        running: false,
        hasStatus: false,
        workedForMs: 12_000,
        showDuration: true,
      }),
    ).toEqual({ kind: "ended_summary", workedForMs: 12_000 });

    expect(
      resolveTurnProgressView({
        progress: emptyProgress,
        running: false,
        hasStatus: false,
        workedForMs: 12_000,
        showDuration: false,
      }),
    ).toEqual({ kind: "hidden" });

    expect(
      resolveTurnProgressView({
        progress: workOnlyProgress,
        running: false,
        hasStatus: false,
        workedForMs: 18_000,
        showDuration: true,
      }),
    ).toEqual({ kind: "ended_expandable", workedForMs: 18_000, steps: null, unassigned: work });

    const emptyRunningRender = render(
      <TurnView
        turn={{ work: [], checklists: [], parts: [makeMessage({ id: 1, text: "已收到。" })], startedAt: 1_000, endedAt: 1_000, turnId: 801, durationMs: null }}
        identity={PM_IDENTITY}
        status={null}
        stepStartedAt={null}
        actions={actions()}
      />,
    );
    expect(emptyRunningRender.container.querySelector("[data-turn-progress]")).toBeNull();

    const streamingChecklistRender = render(
      <TurnView
        turn={{ work, checklists, parts: [], startedAt: 1_000, endedAt: 1_000, turnId: 802, durationMs: null }}
        identity={PM_IDENTITY}
        status={null}
        stepStartedAt={null}
        streamingText="正在流式输出正文……"
        actions={actions()}
      />,
    );
    const streamNode = within(streamingChecklistRender.container).getByText("正在流式输出正文……");
    const checklistNode = streamingChecklistRender.container.querySelector("[data-checklist]") as HTMLElement;
    expect(checklistNode).not.toBeNull();
    expect(isFollowing(streamNode, checklistNode)).toBe(true);
  });

  it("S10: ForwardReply shimmers while waiting to stay consistent with PM, Worker, and Router turns", () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const store = createStore<HubState>(() => ({
      ...initialState,
      phase: "ready",
      connection: "open",
      conversations: { 1: { conversation: makeConversation({ id: 1 }), messages: [makeUserMessage({ id: 10, status: "processing" })], hasMore: false } },
    }));
    const lookup: DeviceStoreLookup = (key) => (key === "" ? store : null);
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <ForwardReply
          dest={{
            key: "local:c:1:0",
            deviceKey: "",
            deviceName: "Mac",
            self: true,
            worker: false,
            conversationId: 1,
            name: "小林",
            projectName: "agent-hub",
            pmId: 1,
            opLabel: null,
            forwardMessageId: 10,
          }}
          stores={lookup}
          client={localClient}
          onOpenConversation={() => {}}
        />
      </QueryClientProvider>,
    );
    expect(container.querySelector(".status-shimmer")).toHaveTextContent("Working…");
  });

  it("S13: every registered vendor (checklist-capable and action-only) and unknown vendor renders TurnProgress below reply text", () => {
    const vendors = [...VENDOR_LIST.map((v) => v.id), "unknown-vendor"];
    for (const vendor of vendors) {
      const spec = VENDOR_LIST.find((v) => v.id === vendor);
      const hasChecklist = Boolean(spec && spec.checklist.sources.length > 0);
      const { work, checklists } = sampleSteps(true);
      const turn = {
        work,
        checklists: hasChecklist ? checklists : [],
        parts: [makeMessage({ id: 10, text: `Reply from ${vendor}` })],
        startedAt: 10_000,
        endedAt: 15_000,
        turnId: 901,
        durationMs: null,
      };
      const session: SessionState = makeSession({
        status: "running",
        activity: "working",
        vendor: spec ? spec.id : undefined,
        step: { type: "tool_use", name: "Bash", input: {} },
      });
      const { container, unmount } = render(
        <TurnView turn={turn} identity={PM_IDENTITY} status={<AgentStatus session={session} />} stepStartedAt={12_000} actions={actions()} />,
      );
      const reply = within(container).getByText(`Reply from ${vendor}`);
      const progressEl = container.querySelector("[data-turn-progress='running']") as HTMLElement;
      expect(isFollowing(reply, progressEl), vendor).toBe(true);
      expect(Boolean(container.querySelector("[data-checklist]")), vendor).toBe(hasChecklist);
      unmount();
    }
  });
});

describe("TurnProgress below reply text: unchanged-rule regressions", () => {
  it("S1: pure thinking or tool run with no text yet renders AgentHead directly above TurnProgress with no empty prose block", () => {
    vi.useFakeTimers();
    vi.setSystemTime(25_000);
    const { work, checklists } = sampleSteps(true);
    const status = <AgentStatus session={makeSession({ status: "running", activity: "working", step: { type: "thinking" } })} />;
    const { container } = render(
      <TurnView
        turn={{ work, checklists, parts: [], startedAt: 10_000, endedAt: 10_000, turnId: 950, durationMs: null }}
        identity={PM_IDENTITY}
        status={status}
        stepStartedAt={20_000}
        actions={actions()}
      />,
    );
    const head = container.querySelector("[data-turn]") as HTMLElement;
    const progressEl = container.querySelector("[data-turn-progress='running']") as HTMLElement;
    expect(container.querySelectorAll("article")).toHaveLength(0);
    expect(isFollowing(head, progressEl)).toBe(true);
    expect(container.querySelector("[data-action-elapsed]")).toHaveTextContent("5s");
  });

  it("S10: RouterTurnRow keeps destinations and reply above Working... or failure and Copy + time at the bottom", () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const entry: RouterTurnEntry = {
      kind: "turn",
      key: "cmd:1",
      createdAt: 50_000,
      clientId: "c-1",
      inputText: "查看 CI 状态",
      attachments: [],
      status: "planning",
      live: true,
      destinations: [],
      command: {
        id: 1,
        clientId: "c-1",
        inputText: "查看 CI 状态",
        vendor: VENDOR_LIST[0]!.id,
        model: null,
        effort: null,
        status: "planning",
        plan: { intent: "answer", reply: "先给出初步结论。", actions: [], track: "B" },
        dispatched: [],
        error: null,
        durationMs: null,
        createdAt: 50_000,
        updatedAt: 50_000,
      },
    };
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <FleetDeviceScopes lookup={() => ({ client: localClient, server: TEST_SERVER })}>
          <FleetLooks lookOf={() => defaultLookOf(1)}>
            <RouterTurnRow
              entry={entry}
              multiDevice={false}
              clientForDevice={() => localClient}
              storeForDevice={() => null}
              retryPending={false}
              retryError={undefined}
              onRetryCommand={() => {}}
              onRetryUnsent={() => {}}
              onOpenConversation={() => {}}
              onOpenWorker={() => {}}
            />
          </FleetLooks>
        </FleetDeviceScopes>
      </QueryClientProvider>,
    );
    const reply = screen.getByText("先给出初步结论。");
    const working = screen.getByText("Working…");
    expect(isFollowing(reply, working)).toBe(true);
    expect(container.querySelector("[data-slot='agent-head']")).not.toBeNull();
  });

  it("S11: turnProgress keeps WeakMap reference stability across repeated calls and large histories", () => {
    const work = Array.from({ length: 120 }, (_, i) => makeToolMessage({ id: i + 2, text: `Read: file-${i}.ts` }));
    const checklists = [snap(1, [item("s1", "completed", "扫描目录"), item("s2", "completed", "汇总结果")])];
    const first = turnProgress(work, checklists);
    expect(turnProgress([...work], [...checklists])).toBe(first);
    expect(first.steps?.[0]?.process).toHaveLength(120);
  });

  it("S12: malformed or dirty data degrades cleanly and retains visible keyboard focus rings", async () => {
    const user = userEvent.setup();
    const longTitle = "x".repeat(200);
    const work = [makeToolMessage({ id: 2, text: "Read: legacy.ts", meta: null })];
    const checklists = [snap(1, [item("long", "completed", longTitle)])];
    const { container, rerender } = render(
      <TurnProgress progress={turnProgress(work, checklists)} status={null} stepStartedAt={null} workedForMs={12_000} onOpenWorker={() => {}} />,
    );
    const worked = screen.getByRole("button", { name: /Worked for 12s/ });
    expect(worked).toHaveClass("focus-visible:outline-2", "focus-visible:outline-border-focus");
    expect(worked).not.toHaveClass("outline-none");
    await user.click(worked);
    expect(container).toHaveTextContent(longTitle);
    const stepBtn = within(container.querySelector('[data-checklist-item="long"]') as HTMLElement).getByRole("button");
    expect(stepBtn).toHaveClass("focus-visible:outline-2", "focus-visible:outline-border-focus");
    expect(stepBtn).not.toHaveClass("outline-none");

    rerender(<TurnProgress progress={turnProgress(work, [snap(3, [])])} status={null} stepStartedAt={null} workedForMs={12_000} onOpenWorker={() => {}} />);
    expect(container.querySelector("[data-checklist]")).toBeNull();
    expect(container).toHaveTextContent("Read: legacy.ts");
  });
});
