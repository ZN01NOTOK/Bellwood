// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  MAX_OPEN_SIDE_CHATS_PER_PM,
  buildSideChatIntroMessage,
  defaultLookOf,
  serverInfoFor,
  type CompletedWorkPage,
  type StartSideChatRequest,
  type StartSideChatResponse,
} from "../shared/index.ts";
import { useStore } from "zustand";
import { ActiveTab } from "./components/ActiveTab.tsx";
import { SideChatActionBar, SideChatReturnPanel } from "./components/SideChatActionBar.tsx";
import { SideChatDraftPane, SideChatIntroMessage } from "./components/SideChatDraftPane.tsx";
import { SideChatHeaderButton } from "./components/SideChatTriggers.tsx";
import { WorkPanelTabsSheet } from "./components/WorkPanel.tsx";
import { createClient } from "./client.ts";
import { DeviceHub } from "./device-hub.ts";
import { DeviceScope } from "./device-scope.tsx";
import { LOCAL_DEVICE } from "./devices.ts";
import { MAX_SIDE_CHAT_RETURN_TARGETS } from "./limits.ts";
import { workersOf, type WorkerEntry } from "./selectors.ts";
import {
  FakeWebSocket,
  changeOf,
  installFakeWebSocket,
  makeConvSnapshot,
  makePm,
  makeSession,
  makeSnapshot,
  makeWorkerConversation,
} from "./test-utils.ts";
import {
  activeSideChatDraftFor,
  createReturnTargetStore,
  sideChatDraftKey,
  submitSideChatDraft,
} from "./side-chat-draft.ts";
import {
  captureSideChatReturnTarget,
  resolveSideChatExit,
  workPanelExitsOf,
  workPanelOf,
  type SideChatDraftView,
} from "./side-panel.ts";
import { useDraftStore, useStagingStore } from "./upload.ts";
import { activeWorkOf } from "./work-panel-model.ts";

const LOOK = defaultLookOf(1);
const TOKYO_DEVICE = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";

function workerEntry(over: Partial<WorkerEntry> & { conversationId: number; title: string }): WorkerEntry {
  return {
    activity: "idle",
    ended: false,
    usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, context: 0 },
    tone: "neutral",
    ...over,
  };
}

function DraftPaneHarness({
  pmName,
  layout,
  onBack,
  onSend,
}: {
  pmName: string;
  layout?: "side" | "sheet" | "page";
  onBack: () => void;
  onSend: (text: string, files: File[]) => void;
}) {
  const drafts = useDraftStore<string>();
  const staging = useStagingStore<string>();
  const key = sideChatDraftKey("", 1);
  return (
    <SideChatDraftPane
      pmName={pmName}
      look={LOOK}
      draft={drafts.of(key)}
      staging={staging.of(key)}
      layout={layout}
      backLabel="Back to Worker"
      onBack={onBack}
      onClose={vi.fn()}
      onSend={onSend}
    />
  );
}

describe("side chat UX web unchanged regression rules", () => {
  it("U6: preserves existing workPanelOf and workPanelExitsOf behavior for tab, info, and task worker routes", () => {
    const conv = { view: "conversation", id: 12 } as const;
    expect(workPanelOf({ route: { view: "worker", id: 30 }, open: false, tab: "active" })).toEqual({ kind: "worker", workerId: 30 });
    expect(workPanelOf({ route: conv, open: true, tab: "completed" })).toEqual({ kind: "tab", tab: "completed" });
    expect(workPanelExitsOf({ kind: "info", pmId: 5, page: "memory" }, conv)).toEqual({
      close: conv,
      back: { view: "profile", pmId: 5 },
    });
  });
});

describe("side chat UX web acceptance scenarios (pre-implementation failing)", () => {
  it("U1: renders an icon-only resting Side chat header button with zero count numeral, zero hover tooltip popover, and expandable Side chat label", () => {
    const onStart = vi.fn();
    render(
      <SideChatHeaderButton
        disabled={false}
        active={false}
        onStartSideChat={onStart}
      />,
    );
    const button = screen.getByRole("button", { name: "Side chat" });
    expect(button).toHaveClass("side-chat-trigger");
    expect(button).not.toHaveAttribute("title");
    expect(button.textContent).toBe("Side chat");
    expect(button.textContent).not.toMatch(/\d/);
    expect(button.textContent).not.toContain("\u00b7");
    expect(within(button).getByText("Side chat").parentElement).toHaveClass("side-chat-trigger-label");

    fireEvent.mouseEnter(button);
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(onStart).not.toHaveBeenCalled();

    fireEvent.click(button);
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it("U2/U3: renders SideChatDraftPane with client-only PM intro message and exits cleanly without sending", () => {
    const onBack = vi.fn();
    const onSend = vi.fn();
    render(<DraftPaneHarness pmName="Lin" onBack={onBack} onSend={onSend} />);
    expect(screen.getByText(/Lin/)).toBeTruthy();
    expect(screen.getByText(/不会打断|不打断/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Back to Worker" }));
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("U2: draft pane follows the compact sheet layout instead of forcing the side layout", () => {
    const { container } = render(<DraftPaneHarness pmName="Lin" layout="sheet" onBack={vi.fn()} onSend={vi.fn()} />);
    expect(container.querySelector("[data-layout='sheet']")).not.toBeNull();
    expect(container.querySelector("[data-layout='side']")).toBeNull();
  });

  it("U3: renders SideChatIntroMessage directly with the PM slime avatar and intro text", () => {
    const { container } = render(<SideChatIntroMessage pmName="Lin" look={LOOK} />);
    expect(container.querySelector("[data-slot='avatar']")).not.toHaveAttribute("data-neutral");
    expect(container.textContent).toContain(buildSideChatIntroMessage("Lin"));
  });

  it("U4/U5/U9/U10: blocks empty or over-cap draft submits, creates lazily with clientId, isolates PM/device/refresh, and caps returnTarget store", async () => {
    const draftA: SideChatDraftView = {
      deviceKey: "",
      pmId: 1,
      pmConversationId: 10,
      returnTarget: { kind: "worker", workerId: 42 },
    };

    expect(sideChatDraftKey("", 1)).not.toBe(sideChatDraftKey("", 2));
    expect(sideChatDraftKey("", 1)).not.toBe(sideChatDraftKey(TOKYO_DEVICE, 1));
    expect(activeSideChatDraftFor(draftA, { deviceKey: "", pmId: 1, pmConversationId: 10 })).toBe(draftA);
    expect(activeSideChatDraftFor(draftA, { deviceKey: "", pmId: 2, pmConversationId: 20 })).toBeNull();
    expect(activeSideChatDraftFor(draftA, { deviceKey: TOKYO_DEVICE, pmId: 1, pmConversationId: 10 })).toBeNull();
    expect(activeSideChatDraftFor(null, { deviceKey: "", pmId: 1, pmConversationId: 10 })).toBeNull();

    const startSideChat = vi.fn(
      async (_pmId: number, _body: StartSideChatRequest): Promise<StartSideChatResponse> => ({
        workerId: 77,
        conversationId: 770,
        initialMessageId: 901,
      }),
    );
    const returnTargets = createReturnTargetStore(MAX_SIDE_CHAT_RETURN_TARGETS);

    await expect(
      submitSideChatDraft({
        draft: draftA,
        text: "   \n ",
        files: [],
        clientId: "blank-1",
        openSideChatCount: 0,
        upload: async () => [],
        startSideChat,
        returnTargets,
      }),
    ).rejects.toThrow();
    expect(startSideChat).not.toHaveBeenCalled();

    await expect(
      submitSideChatDraft({
        draft: draftA,
        text: "上限检查",
        files: [],
        clientId: "cap-1",
        openSideChatCount: MAX_OPEN_SIDE_CHATS_PER_PM,
        upload: async () => [],
        startSideChat,
        returnTargets,
      }),
    ).rejects.toThrow(/End an open side chat/i);
    expect(startSideChat).not.toHaveBeenCalled();

    const created = await submitSideChatDraft({
      draft: draftA,
      text: "帮我拆解侧聊状态机",
      files: [],
      clientId: "first-real-msg",
      openSideChatCount: 0,
      upload: async () => [],
      startSideChat,
      returnTargets,
    });
    expect(created.conversationId).toBe(770);
    expect(startSideChat).toHaveBeenCalledWith(1, {
      clientId: "first-real-msg",
      initialText: "帮我拆解侧聊状态机",
      attachmentIds: [],
    });
    expect(returnTargets.get(770)).toEqual({ kind: "worker", workerId: 42 });

    const bounded = createReturnTargetStore(MAX_SIDE_CHAT_RETURN_TARGETS);
    for (let i = 1; i <= MAX_SIDE_CHAT_RETURN_TARGETS + 5; i++) {
      bounded.set(i, { kind: "worker", workerId: 1000 + i });
    }
    expect(bounded.size).toBe(MAX_SIDE_CHAT_RETURN_TARGETS);
    expect(bounded.get(1)).toBeNull();
    expect(bounded.take(MAX_SIDE_CHAT_RETURN_TARGETS + 5)).toEqual({
      kind: "worker",
      workerId: 1000 + MAX_SIDE_CHAT_RETURN_TARGETS + 5,
    });
    expect(bounded.get(MAX_SIDE_CHAT_RETURN_TARGETS + 5)).toBeNull();
  });

  it("U6: maps sideChatDraft in workPanelOf and restores prior Worker or open list tab on exit", () => {
    const conv = { view: "conversation", id: 10 } as const;
    const fromWorker = captureSideChatReturnTarget({ kind: "worker", workerId: 42 }, "active");
    expect(fromWorker).toEqual({ kind: "worker", workerId: 42 });

    const fromClosed = captureSideChatReturnTarget(null, "completed");
    // A side chat started with the work panel closed leaves it closed on exit.
    expect(fromClosed).toEqual({ kind: "conversation" });

    const draft: SideChatDraftView = {
      deviceKey: "",
      pmId: 1,
      pmConversationId: 10,
      returnTarget: fromWorker,
    };
    expect(workPanelOf({ route: { view: "worker", id: 42 }, open: true, tab: "active", sideChatDraft: draft })).toEqual({
      kind: "side_chat_draft",
      draft,
    });

    expect(
      resolveSideChatExit({
        returnTarget: fromWorker,
        conversation: conv,
        fallbackTab: "active",
        closingWorkerId: 99,
        hasWorker: (id) => id === 42,
      }),
    ).toEqual({
      route: { view: "worker", id: 42 },
      keepPanelOpen: true,
    });

    expect(
      resolveSideChatExit({
        returnTarget: fromWorker,
        conversation: conv,
        fallbackTab: "active",
        closingWorkerId: 99,
        hasWorker: () => false,
      }),
    ).toEqual({
      route: conv,
      tab: "active",
      keepPanelOpen: true,
    });

    expect(
      resolveSideChatExit({
        returnTarget: fromClosed,
        conversation: conv,
        fallbackTab: "active",
      }),
    ).toEqual({
      route: conv,
      keepPanelOpen: false,
    });
  });

  it("U7: collocates Send to PM and Close without sending in SideChatActionBar, expands SideChatReturnPanel inline with zero role=dialog modal, and adds inline quick-close in ActiveTab", () => {
    const onCloseWithoutSending = vi.fn();
    render(
      <SideChatActionBar
        conversationId={101}
        pmName="Lin"
        onCloseWithoutSending={onCloseWithoutSending}
        onExited={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: /Send to PM/i })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Close without sending/i }));
    expect(onCloseWithoutSending).toHaveBeenCalledTimes(1);

    const onCancel = vi.fn();
    render(
      <SideChatReturnPanel
        pmName="Lin"
        conversationId={101}
        initialSummary="结论：惰性创建侧聊并在右栏内联发送摘要。"
        onCancel={onCancel}
        onSubmit={vi.fn(async () => {})}
      />,
    );
    // Inline return editor must never render a centered modal dialog or scrim.
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull();

    const field = screen.getByRole("textbox", { name: /Summary/i });
    expect(screen.getByText(/Close side chat after sending/i)).toBeTruthy();
    const primarySubmit = screen.getByRole("button", { name: /Send to PM & close|Send side chat summary/i });
    expect(primarySubmit.textContent).toContain("Send to PM & close");
    fireEvent.click(screen.getByRole("switch"));
    expect(primarySubmit.textContent).toBe("Send to PM");

    fireEvent.change(field, { target: { value: "A".repeat(8001) } });
    fireEvent.click(primarySubmit);
    expect(screen.getByRole("alert")).toHaveTextContent(/Summary is too long/i);
    expect(field).toHaveAttribute("aria-invalid", "true");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);

    const openWorker = vi.fn();
    const closeSideChat = vi.fn();
    const workers: WorkerEntry[] = [
      workerEntry({ workerKind: "side_chat", conversationId: 201, title: "讨论缓存方案" }),
      workerEntry({ workerKind: "task", conversationId: 202, title: "修单测" }),
    ];
    render(
      <ActiveTab
        work={activeWorkOf([], workers)}
        workers={workers}
        onOpenWorker={openWorker}
        onOpenAsk={vi.fn()}
        onCloseSideChat={closeSideChat}
      />,
    );
    const quickClose = screen.getByRole("button", { name: /Close side chat 讨论缓存方案/i });
    fireEvent.click(quickClose);
    expect(closeSideChat).toHaveBeenCalledWith(201);
    expect(openWorker).not.toHaveBeenCalled();
  });

  it("removes a closed side chat from Active and refreshes Completed immediately on worker.ended before session.end completes, staying consistent across snapshot reload", async () => {
    installFakeWebSocket();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const pm = makePm({ id: 1, name: "Lin" });
    const sideChatConv = makeWorkerConversation({ id: 201, pmId: 1, title: "慢关闭复现" });
    const runningSession = makeSession({ sessionId: 901, conversationId: 201, pmId: 1, status: "running", activity: "working" });
    let endedInDb = false;

    const snapshotNow = (seq: number) =>
      makeSnapshot({
        seq,
        pms: [pm],
        conversations: [
          makeConvSnapshot([], { conversation: { id: 1, pmId: 1, title: "Lin" } }),
          {
            ...makeConvSnapshot([], { workerId: 88, workerEnded: endedInDb, conversation: sideChatConv }),
            workerKind: "side_chat" as const,
          },
        ],
        // Session remains running until async session.end finishes.
        sessions: [runningSession],
      });

    const completedPage = (): CompletedWorkPage =>
      endedInDb
        ? {
            items: [{ kind: "worker", conversationId: 201, workerId: 88, workerKind: "side_chat", title: "慢关闭复现", outcome: "done", finishedAt: 50_000, prUrl: null }],
            total: 1,
            next: null,
          }
        : { items: [], total: 0, next: null };

    const client = {
      ...createClient(null),
      fetchState: vi.fn(async () => snapshotNow(endedInDb ? 11 : 10)),
      fetchCompletedWork: vi.fn(async () => completedPage()),
      postEndWorker: vi.fn(async () => {
        endedInDb = true;
        // Transactional worker.ended arrives immediately while session.end has not finished.
        FakeWebSocket.last.push(changeOf(11, "worker.ended", { conversationId: 201, workerId: 88, pmId: 1, endedAt: 50_000 }));
      }),
    };

    const hub = new DeviceHub(LOCAL_DEVICE, client, () => {}, qc);
    hub.start();
    try {
      await waitFor(() => expect(hub.state.phase).toBe("ready"));
      FakeWebSocket.last.open();

      function LiveWorkPanel() {
        const state = useStore(hub.store);
        const [tab, setTab] = useState<"active" | "completed" | "info">("active");
        return (
          <WorkPanelTabsSheet
            layout="side"
            tab={tab}
            pmId={1}
            graphs={[]}
            workers={workersOf(state, 1)}
            onSelectTab={setTab}
            onClose={vi.fn()}
            onOpenWorker={vi.fn()}
            onOpenAsk={vi.fn()}
            onNeedWorkers={vi.fn(async () => {})}
          />
        );
      }

      render(
        <QueryClientProvider client={qc}>
          <DeviceScope client={client} server={serverInfoFor("darwin")}>
            <LiveWorkPanel />
          </DeviceScope>
        </QueryClientProvider>,
      );

      await waitFor(() => expect(screen.getByRole("tab", { name: "Completed 0" })).toBeTruthy());
      expect(screen.getByRole("tab", { name: "Active 1" })).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: /Close side chat 慢关闭复现/i }));

      await waitFor(() => expect(screen.getByRole("tab", { name: "Active 0" })).toBeTruthy());
      expect(screen.getByText("Nothing running")).toBeTruthy();
      await waitFor(() => expect(screen.getByRole("tab", { name: "Completed 1" })).toBeTruthy());

      // Even after a snapshot reload while session.end is still running, state remains consistent.
      await hub.reload();
      expect(screen.getByRole("tab", { name: "Active 0" })).toBeTruthy();
      expect(screen.getByRole("tab", { name: "Completed 1" })).toBeTruthy();
    } finally {
      hub.dispose();
      qc.clear();
    }
  });
});
