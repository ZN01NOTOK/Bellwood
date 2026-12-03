import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { createStore } from "zustand";
import { describe, expect, it, vi } from "vitest";
import {
  AGENT_VENDORS,
  DriverError,
  HEALTH_FAILURE_THRESHOLD,
  VENDOR_FAILURE_SIGNS,
  serverInfoFor,
  type AgentVendor,
  type Message,
  type RouterCommandRecord,
  type SessionState,
  type WorkerPick,
} from "../shared/index.ts";
import { LOCAL_ERRORS } from "../shared/errors.ts";
import { localClient } from "./client.ts";
import { ForwardReply } from "./components/ForwardReply.tsx";
import { MessageBubble, type MessageActions } from "./components/Messages.tsx";
import { Notices } from "./components/Notices.tsx";
import { RouterTurnRow } from "./components/RouterTurnRow.tsx";
import { ThreadCard } from "./components/ThreadCard.tsx";
import { WorkerConversation } from "./components/WorkerConversation.tsx";
import { DeviceScope } from "./device-scope.tsx";
import type { DeviceStoreLookup } from "./forward-reply.ts";
import type { RouterTurnDestination, RouterTurnEntry } from "./router-stream.ts";
import { failingHealthForConversation, messageVendorOf, type WorkerOutcome } from "./selectors.ts";
import { applyChange, initialState, type ConversationView, type HubState } from "./state.ts";
import { describeSystemEvent } from "./system-events.ts";
import type { DraftSlot, StagedFiles } from "./upload.ts";
import {
  healthChange,
  makeConversation,
  makeHealth,
  makeMessage,
  makePm,
  makeProject,
  makeSession,
  makeSystemMessage,
  makeToolMessage,
  makeUserMessage,
  makeWorkerConversation,
  makeWorkerLine,
  messageChange,
  sessionChange,
} from "./test-utils.ts";

function emptyDraftSlot(): DraftSlot {
  const store = createStore<string>(() => "");
  const pick = createStore<WorkerPick | null>(() => null);
  const target = createStore<string | null>(() => null);
  const focusRev = createStore<number>(() => 0);
  return {
    store,
    get: () => store.getState(),
    set: (value) => store.setState(value),
    clearIfMatch: () => {},
    subscribe: (listener) => store.subscribe(listener),
    pick,
    getPick: () => pick.getState(),
    setPick: (next) => pick.setState(next),
    clearPickIfMatch: () => {},
    target,
    getTarget: () => target.getState(),
    setTarget: (key) => target.setState(key),
    clearTargetIfMatch: () => {},
    focusRev,
    restore: () => {},
  };
}

function emptyStagedFiles(): StagedFiles {
  return {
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

function noopActions(vendorOf?: MessageActions["vendorOf"]): MessageActions {
  return {
    retry: {},
    onOpenWorker: () => {},
    onRetryMessage: () => {},
    onRevertPersona: () => Promise.resolve(),
    ...(vendorOf ? { vendorOf } : {}),
  };
}

describe("vendor error attribution and health alerts (web acceptance)", () => {
  it("renders Antigravity instead of Claude for an agy driver failure and vendor-neutral text when unattributed or corrupt", () => {
    const onManage = vi.fn();
    const { rerender } = render(
      <Notices
        health={[
          makeHealth({
            module: "driver",
            vendor: "agy",
            consecutiveFailures: 1,
            lastError: "spawn_failed: ACP process exited before initialization (code=1, signal=null)",
          }),
        ]}
        reconnecting={false}
        onManageProviders={onManage}
      />,
    );
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Antigravity 没能启动");
    expect(alert).not.toHaveTextContent("Claude");
    expect(screen.getByRole("button", { name: "Manage providers…" })).toBeInTheDocument();

    // Unattributed legacy entry (no vendor) and corrupt vendor string must never blame Claude.
    rerender(
      <Notices
        health={[
          makeHealth({ module: "driver", vendor: null, consecutiveFailures: 1, lastError: "start_timeout: 60s" }),
          makeHealth({
            module: "driver",
            vendor: "bogus" as unknown as AgentVendor,
            consecutiveFailures: 1,
            lastError: "API Error: 529 Overloaded",
          }),
        ]}
        reconnecting={false}
        onManageProviders={onManage}
      />,
    );
    const alerts = screen.getAllByRole("alert");
    expect(alerts[0]).toHaveTextContent("服务没能启动");
    expect(alerts[0]).not.toHaveTextContent("Claude");
    expect(alerts[1]).toHaveTextContent("服务繁忙，稍后重试");
    expect(alerts[1]).not.toHaveTextContent("Claude");
  });

  it("merges health.updated per (module, vendor) in state and keeps simultaneous vendor alerts independent", () => {
    let state: HubState = { ...initialState, phase: "ready", seq: 1 };
    state = applyChange(
      state,
      healthChange(2, makeHealth({ module: "driver", vendor: "agy", consecutiveFailures: 1, lastError: "spawn_failed: agy" })),
    );
    state = applyChange(
      state,
      healthChange(3, makeHealth({ module: "driver", vendor: "codex", consecutiveFailures: 3, lastError: "start_timeout: 60s" })),
    );
    expect(state.health).toHaveLength(2);

    const { rerender } = render(<Notices health={state.health.filter((h) => h.lastError !== null)} reconnecting={false} onManageProviders={() => {}} />);
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toHaveTextContent("Antigravity 没能启动");
    expect(alerts[0]).toHaveAttribute("data-severity", "warn");
    expect(alerts[1]).toHaveTextContent("Codex 没能启动");
    expect(alerts[1]).toHaveAttribute("data-severity", "error");

    // Clearing agy removes only agy while codex remains visible.
    state = applyChange(
      state,
      healthChange(4, makeHealth({ module: "driver", vendor: "agy", consecutiveFailures: 0, lastError: null })),
    );
    rerender(<Notices health={state.health.filter((h) => h.lastError !== null)} reconnecting={false} onManageProviders={() => {}} />);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveTextContent("Codex 没能启动");
  });

  it("scopes driver health alerts by conversation relevance while showing all alerts on Router", () => {
    const state: HubState = {
      ...initialState,
      phase: "ready",
      pms: [
        makePm({ id: 1, name: "项目经理geminni", vendor: "agy" }),
        makePm({ id: 2, name: "ClaudePM", vendor: "claude" }),
      ],
      conversations: {
        10: { conversation: makeConversation({ id: 10, kind: "pm", pmId: 1 }), messages: [], hasMore: false },
        20: { conversation: makeConversation({ id: 20, kind: "pm", pmId: 2 }), messages: [], hasMore: false },
        30: { conversation: makeConversation({ id: 30, kind: "worker", pmId: 2, title: "Codex Worker" }), messages: [], hasMore: false },
      },
      sessions: [
        makeSession({ sessionId: 100, conversationId: 10, pmId: 1, vendor: "agy" }),
        makeSession({ sessionId: 200, conversationId: 20, pmId: 2, vendor: "claude" }),
        makeSession({ sessionId: 300, conversationId: 30, pmId: 2, vendor: "codex", status: "running" }),
      ],
      health: [
        makeHealth({ module: "driver", vendor: "agy", consecutiveFailures: 1, lastError: "spawn_failed: agy" }),
        makeHealth({ module: "driver", vendor: "claude", consecutiveFailures: 1, lastError: "spawn_failed: claude" }),
        makeHealth({ module: "driver", vendor: "codex", consecutiveFailures: 1, lastError: "codex_not_found: spawn ENOENT" }),
        makeHealth({ module: "driver", vendor: null, consecutiveFailures: 1, lastError: "start_timeout: unknown" }),
        makeHealth({ module: "store", consecutiveFailures: 1, lastError: "disk full" }),
      ],
    };

    // agy PM sees agy + unattributed driver + store, never unrelated claude or codex.
    expect(failingHealthForConversation(state, 10).map((h) => `${h.module}:${h.vendor ?? ""}`)).toEqual([
      "driver:agy",
      "driver:",
      "store:",
    ]);

    // claude PM owns an open codex Worker -> sees claude + codex + unattributed driver + store, never unrelated agy.
    expect(failingHealthForConversation(state, 20).map((h) => `${h.module}:${h.vendor ?? ""}`)).toEqual([
      "driver:claude",
      "driver:codex",
      "driver:",
      "store:",
    ]);

    // codex Worker conversation sees codex + unattributed driver + store, never claude or agy.
    expect(failingHealthForConversation(state, 30).map((h) => `${h.module}:${h.vendor ?? ""}`)).toEqual([
      "driver:codex",
      "driver:",
      "store:",
    ]);

    // Router / device-wide view (conversationId = null) sees all failing health entries.
    expect(failingHealthForConversation(state, null)).toHaveLength(5);
  });

  it("preserves failure-time vendor provenance across vendor switches and evicted sessions", () => {
    const state: HubState = {
      ...initialState,
      phase: "ready",
      conversations: {
        1: { conversation: makeConversation({ id: 1, kind: "pm", pmId: 1 }), messages: [], hasMore: false },
      },
      sessions: [
        makeSession({ sessionId: 10, conversationId: 1, generation: 1, vendor: "agy", status: "ended" }),
        makeSession({ sessionId: 20, conversationId: 1, generation: 2, vendor: "claude", status: "idle" }),
      ],
    };

    // Session 10 is still in snapshot -> resolves to agy even though current session is claude.
    expect(messageVendorOf(state, 1, 10)).toBe("agy");
    expect(messageVendorOf(state, 1, 20)).toBe("claude");
    // Session 5 was evicted from snapshot -> must return undefined instead of attributing to newer claude session.
    expect(messageVendorOf(state, 1, 5)).toBeUndefined();

    // schedule.failed meta.vendor overrides current conversation vendor.
    const schedFailed = describeSystemEvent(
      makeSystemMessage({
        id: 1,
        text: "定时任务没跑成：巡检",
        event: {
          event: "schedule.failed",
          scheduleId: 1,
          name: "巡检",
          messageId: 9,
          rawReason: "API Error: 529 Overloaded",
          vendor: "agy",
        },
      }),
      "claude",
    );
    expect(schedFailed.text).toBe('Scheduled task "巡检" failed: Antigravity 服务繁忙，稍后重试');

    // Without meta.vendor or caller vendor, never blames Claude.
    const unknownSched = describeSystemEvent(
      makeSystemMessage({
        id: 2,
        text: "定时任务没跑成：巡检",
        event: {
          event: "schedule.failed",
          scheduleId: 1,
          name: "巡检",
          messageId: 10,
          rawReason: "API Error: 529 Overloaded",
        },
      }),
    );
    expect(unknownSched.text).toBe('Scheduled task "巡检" failed: 服务繁忙，稍后重试');
  });

  it("attributes ForwardReply failures to the target PM session vendor (and vendor-neutral when legacy peer omits vendor)", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const dest: RouterTurnDestination = {
      key: "local:c:1:0",
      deviceKey: "",
      deviceName: "MacBook",
      self: true,
      worker: false,
      conversationId: 1,
      name: "项目经理geminni",
      projectName: "agent-hub",
      pmId: 1,
      opLabel: null,
      forwardMessageId: 10,
    };
    const agyStore = createStore<HubState>(() => ({
      ...initialState,
      phase: "ready",
      connection: "open",
      sessions: [makeSession({ sessionId: 50, conversationId: 1, vendor: "agy" })],
      conversations: {
        1: {
          conversation: makeConversation({ id: 1 }),
          messages: [makeUserMessage({ id: 10, sessionId: 50, status: "failed", failureReason: "spawn_failed: exit 1" })],
          hasMore: false,
        },
      },
    }));
    const lookup: DeviceStoreLookup = (k) => (k === "" ? agyStore : null);
    const { unmount } = render(
      <QueryClientProvider client={qc}>
        <ForwardReply dest={dest} stores={lookup} client={localClient} onOpenConversation={() => {}} />
      </QueryClientProvider>,
    );
    expect(screen.getByText("Antigravity 没能启动")).toBeInTheDocument();
    expect(screen.queryByText(/Claude/)).toBeNull();
    unmount();

    // Legacy store with no session metadata -> vendor-neutral, never Claude.
    const legacyStore = createStore<HubState>(() => ({
      ...initialState,
      phase: "ready",
      connection: "open",
      sessions: [],
      conversations: {
        1: {
          conversation: makeConversation({ id: 1 }),
          messages: [makeUserMessage({ id: 10, sessionId: null, status: "failed", failureReason: "spawn_failed: exit 1" })],
          hasMore: false,
        },
      },
    }));
    render(
      <QueryClientProvider client={qc}>
        <ForwardReply dest={dest} stores={(k) => (k === "" ? legacyStore : null)} client={localClient} onOpenConversation={() => {}} />
      </QueryClientProvider>,
    );
    expect(screen.getByText("服务没能启动")).toBeInTheDocument();
    expect(screen.queryByText(/Claude/)).toBeNull();
  });

  it("attributes ThreadCard turn_failed via line.vendor even when the Worker session is absent", () => {
    render(
      <ThreadCard
        line={{
          workerId: 7,
          workerConversationId: 70,
          title: "调研任务",
          readonly: false,
          event: "turn_failed",
          status: null,
          summary: "API Error: 429 rate_limit_error",
          vendor: "kimi",
        }}
        look={{ fruit: "peach", color: "peach" }}
        open={false}
        onOpen={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: "调研任务, Error, Kimi Code 额度用完了" })).toBeInTheDocument();
  });

  it("keeps failingHealthForConversation reference-stable at one-month scale (300 Workers, 30,000 messages, 50,000 step logs)", () => {
    let id = 1;
    const conversations: Record<number, ConversationView> = {};
    const sessions: SessionState[] = [];
    const pmConvId = 1;
    const pmLines: Message[] = [];
    for (let i = 0; i < 300; i++) {
      const wConvId = 1_000 + i;
      const wSessId = 10_000 + i;
      pmLines.push(makeWorkerLine({ id: id++, conversationId: pmConvId, line: { workerId: i, workerConversationId: wConvId, title: `W${i}`, event: "report" } }));
      const messages = Array.from({ length: 100 }, (_, k) =>
        k % 2 === 0
          ? makeToolMessage({ id: id++, conversationId: wConvId, sessionId: wSessId })
          : makeMessage({ id: id++, conversationId: wConvId, sessionId: wSessId }),
      );
      conversations[wConvId] = {
        conversation: makeConversation({ id: wConvId, kind: "worker", pmId: 1, title: `W${i}` }),
        messages,
        hasMore: false,
      };
      sessions.push(makeSession({ sessionId: wSessId, conversationId: wConvId, pmId: 1, status: "ended", vendor: AGENT_VENDORS[i % AGENT_VENDORS.length] }));
    }
    conversations[pmConvId] = { conversation: makeConversation({ id: pmConvId, kind: "pm", pmId: 1 }), messages: pmLines, hasMore: true };
    sessions.push(makeSession({ sessionId: 99_999, conversationId: pmConvId, pmId: 1, vendor: "agy", status: "running", activity: "working" }));

    let state: HubState = {
      ...initialState,
      phase: "ready",
      seq: 1,
      pms: [makePm({ id: 1, name: "项目经理geminni", vendor: "agy" })],
      projects: [makeProject({ id: 1, pmId: 1, conversationId: pmConvId })],
      conversations,
      sessions,
      health: [
        makeHealth({ module: "driver", vendor: "agy", consecutiveFailures: 1, lastError: "spawn_failed: agy" }),
        makeHealth({ module: "driver", vendor: "codex", consecutiveFailures: 1, lastError: "start_timeout: codex" }),
      ],
    };

    const first = failingHealthForConversation(state, pmConvId);
    expect(first).toHaveLength(1);
    expect(first[0]?.vendor).toBe("agy");
    expect(failingHealthForConversation(state, pmConvId)).toBe(first);

    // Unrelated streaming update and message creation must keep === reference stability.
    state = applyChange(state, sessionChange(2, { ...sessions.at(-1)!, streamingText: "streaming chunk" }));
    state = applyChange(state, messageChange(3, "message.created", makeMessage({ id: 900_000, conversationId: pmConvId })));
    expect(failingHealthForConversation(state, pmConvId)).toBe(first);

    // health.updated clearing agy invalidates immediately.
    state = applyChange(state, healthChange(4, makeHealth({ module: "driver", vendor: "agy", consecutiveFailures: 0, lastError: null })));
    const cleared = failingHealthForConversation(state, pmConvId);
    expect(cleared).not.toBe(first);
    expect(cleared).toEqual([]);
  });

  it("renders all 8 registered vendors accurately in Notices", () => {
    for (const vendor of AGENT_VENDORS) {
      const { unmount } = render(
        <Notices
          health={[makeHealth({ module: "driver", vendor, consecutiveFailures: 1, lastError: "spawn_failed: exit 1" })]}
          reconnecting={false}
          onManageProviders={() => {}}
        />,
      );
      expect(screen.getByRole("alert")).toHaveTextContent(`${VENDOR_FAILURE_SIGNS[vendor].serviceName} 没能启动`);
      if (vendor !== "claude") expect(screen.getByRole("alert")).not.toHaveTextContent("Claude");
      unmount();
    }
  });

  describe("unchanged existing rules (regression baseline)", () => {
    it("shows Manage providers action for missing/start failures and omits it for store errors", () => {
      render(
        <Notices
          health={[
            makeHealth({ module: "driver", vendor: "claude", consecutiveFailures: 1, lastError: "claude_not_found: spawn claude ENOENT" }),
            makeHealth({ module: "store", consecutiveFailures: 1, lastError: "disk full" }),
          ]}
          reconnecting={false}
          onManageProviders={() => {}}
        />,
      );
      expect(screen.getAllByRole("button", { name: "Manage providers…" })).toHaveLength(1);
      expect(screen.getByText("disk full")).toBeInTheDocument();
    });

    it("escalates data-severity from warn to error at HEALTH_FAILURE_THRESHOLD", () => {
      const { rerender } = render(
        <Notices
          health={[makeHealth({ module: "store", consecutiveFailures: HEALTH_FAILURE_THRESHOLD - 1, lastError: "disk full" })]}
          reconnecting={false}
        />,
      );
      expect(screen.getByRole("alert")).toHaveAttribute("data-severity", "warn");

      rerender(
        <Notices
          health={[makeHealth({ module: "store", consecutiveFailures: HEALTH_FAILURE_THRESHOLD, lastError: "disk full" })]}
          reconnecting={false}
        />,
      );
      expect(screen.getByRole("alert")).toHaveAttribute("data-severity", "error");
    });
  });

  it("renders Windows MXC and OS sandbox errors verbatim across Notices, ForwardReply, MessageBubble, ThreadCard, WorkerConversation, RouterTurnRow, and system events", () => {
    const win32MxcMessage =
      "当前 Windows 环境缺少 MXC ProcessContainer 支持（需要 Windows 11 24H2+、Node >= 24.21.0 且启用容器支持），无法在操作系统层强制全盘只读并阻断外部凭据读取，已拒绝启动只读会话（不降级为规则兜底）。请升级到 Windows 11 24H2+ 并启用容器支持。";
    const osSandboxMessage =
      `${LOCAL_ERRORS.sandbox_unavailable.text}（Worker 需要 OS 沙箱强制限制可写与可读范围，不退回规则兜底）。${LOCAL_ERRORS.sandbox_unavailable.hint}。`;
    const mxcRaw = String(new DriverError("spawn_failed", win32MxcMessage, "agy")).replace(/^DriverError:\s*/, "");
    const osRaw = String(new DriverError("spawn_failed", osSandboxMessage, "pi")).replace(/^DriverError:\s*/, "");

    for (const vendor of AGENT_VENDORS) {
      const { rerender, unmount } = render(
        <Notices
          health={[makeHealth({ module: "driver", vendor, consecutiveFailures: 1, lastError: mxcRaw })]}
          reconnecting={false}
          onManageProviders={() => {}}
        />,
      );
      expect(screen.getByRole("alert"), vendor).toHaveTextContent(win32MxcMessage);
      expect(screen.getByRole("alert"), vendor).not.toHaveTextContent("没能启动");
      expect(screen.queryByRole("button", { name: "Manage providers…" }), vendor).toBeNull();

      rerender(
        <Notices
          health={[makeHealth({ module: "driver", vendor, consecutiveFailures: 1, lastError: osRaw })]}
          reconnecting={false}
          onManageProviders={() => {}}
        />,
      );
      expect(screen.getByRole("alert"), vendor).toHaveTextContent(osSandboxMessage);
      expect(screen.getByRole("alert"), vendor).not.toHaveTextContent("没能启动");
      expect(screen.queryByRole("button", { name: "Manage providers…" }), vendor).toBeNull();
      unmount();
    }

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const dest: RouterTurnDestination = {
      key: "local:c:1:0",
      deviceKey: "",
      deviceName: "WinPC",
      self: true,
      worker: false,
      conversationId: 1,
      name: "项目经理",
      projectName: "Repo",
      pmId: 1,
      opLabel: null,
      forwardMessageId: 10,
    };
    const mxcStore = createStore<HubState>(() => ({
      ...initialState,
      phase: "ready",
      connection: "open",
      sessions: [makeSession({ sessionId: 50, conversationId: 1, vendor: "agy" })],
      conversations: {
        1: {
          conversation: makeConversation({ id: 1 }),
          messages: [makeUserMessage({ id: 10, sessionId: 50, status: "failed", failureReason: mxcRaw })],
          hasMore: false,
        },
      },
    }));
    const fwdView = render(
      <QueryClientProvider client={qc}>
        <ForwardReply dest={dest} stores={(k) => (k === "" ? mxcStore : null)} client={localClient} onOpenConversation={() => {}} />
      </QueryClientProvider>,
    );
    expect(screen.getByText(win32MxcMessage)).toBeInTheDocument();
    expect(screen.queryByText(/没能启动/)).toBeNull();
    fwdView.unmount();

    const msgView = render(
      <MessageBubble
        message={makeUserMessage({ id: 11, conversationId: 1, sessionId: 50, status: "failed", failureReason: mxcRaw })}
        identity={{ name: "项目经理", look: { fruit: "peach", color: "peach" } }}
        head={false}
        actions={noopActions(() => "agy")}
      />,
    );
    expect(msgView.container.querySelector("[data-unsent]")?.getAttribute("title")).toContain(win32MxcMessage);
    expect(msgView.container.querySelector("[data-unsent]")?.getAttribute("title")).not.toContain("没能启动");
    msgView.unmount();

    const cardView = render(
      <ThreadCard
        line={{
          workerId: 7,
          workerConversationId: 70,
          title: "只读检查",
          readonly: true,
          event: "turn_failed",
          status: null,
          summary: mxcRaw,
          vendor: "agy",
        }}
        look={{ fruit: "peach", color: "peach" }}
        open={false}
        onOpen={() => {}}
      />,
    );
    expect(screen.getByRole("button").getAttribute("aria-label")).toContain(win32MxcMessage);
    expect(screen.getByRole("button").getAttribute("aria-label")).not.toContain("没能启动");
    cardView.unmount();

    const outcome: WorkerOutcome = {
      id: 99,
      at: 20_000,
      line: makeWorkerLine({
        id: 99,
        conversationId: 1,
        line: { workerId: 7, workerConversationId: 70, title: "只读检查", event: "turn_failed", summary: mxcRaw, vendor: "agy" },
      }).meta as WorkerOutcome["line"],
      reportBody: null,
    };
    const workerView = render(
      <DeviceScope client={localClient} server={serverInfoFor("win32")}>
        <WorkerConversation
          title="只读检查"
          phase="open"
          pm={{ name: "项目经理", look: { fruit: "peach", color: "peach" } }}
          outcomes={[outcome]}
          view={{ conversation: makeWorkerConversation({ id: 70, pmId: 1, title: "只读检查" }), messages: [], hasMore: false }}
          pending={[]}
          session={makeSession({ sessionId: 300, conversationId: 70, vendor: "agy", status: "running", activity: "idle" })}
          older={undefined}
          draft={emptyDraftSlot()}
          staging={emptyStagedFiles()}
          notices={null}
          onSend={() => {}}
          onRetry={() => {}}
          onStop={() => Promise.resolve()}
          onLoadOlder={() => {}}
          actions={noopActions()}
        />
      </DeviceScope>,
    );
    expect(workerView.container.querySelector("[data-worker-failure='turn_failed']")).toHaveTextContent(win32MxcMessage);
    expect(workerView.container.querySelector("[data-worker-failure='turn_failed']")).not.toHaveTextContent("没能启动");
    workerView.unmount();

    const routerError = `${win32MxcMessage}现在可直接用 @设备名/项目名 直通发令，或直接打开对应项目经理会话继续工作。`;
    const command: RouterCommandRecord = {
      id: 1,
      clientId: "c-mxc",
      inputText: "帮我看下项目进度",
      vendor: "agy",
      model: null,
      effort: null,
      status: "failed",
      plan: { intent: "answer", reply: "", actions: [], track: "B", errorRaw: mxcRaw },
      dispatched: null,
      error: routerError,
      durationMs: 12,
      createdAt: 1,
      updatedAt: 2,
    };
    const routerEntry: RouterTurnEntry = {
      kind: "turn",
      key: "c:1",
      clientId: "c-mxc",
      inputText: "帮我看下项目进度",
      attachments: [],
      status: "failed",
      createdAt: 1,
      live: true,
      destinations: [],
      command,
    };
    const routerView = render(
      <RouterTurnRow
        entry={routerEntry}
        multiDevice={false}
        clientForDevice={() => localClient}
        storeForDevice={() => null}
        retryPending={false}
        retryError={undefined}
        onRetryCommand={() => {}}
        onRetryUnsent={() => {}}
        onOpenConversation={() => {}}
        onOpenWorker={() => {}}
      />,
    );
    expect(screen.getByText(routerError)).toBeInTheDocument();
    routerView.unmount();

    const handoverEv = describeSystemEvent(
      makeSystemMessage({
        id: 100,
        text: "handover failed",
        meta: { event: "handover.failed", handoverId: 1, attempt: 1, rawReason: mxcRaw },
      }),
      "agy",
    );
    expect(handoverEv.text).toContain(win32MxcMessage);
    expect(handoverEv.text).not.toContain("没能启动");

    const scheduleEv = describeSystemEvent(
      makeSystemMessage({
        id: 101,
        text: "schedule failed",
        meta: { event: "schedule.failed", scheduleId: 1, name: "巡检", rawReason: mxcRaw, vendor: "agy" },
      }),
      "agy",
    );
    expect(scheduleEv.text).toContain(win32MxcMessage);
    expect(scheduleEv.text).not.toContain("没能启动");
  });
});
