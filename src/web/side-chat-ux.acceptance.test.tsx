// @vitest-environment jsdom
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  MAX_OPEN_SIDE_CHATS_PER_PM,
  buildSideChatIntroMessage,
  defaultLookOf,
  type StartSideChatRequest,
  type StartSideChatResponse,
} from "../shared/index.ts";
import { ActiveTab } from "./components/ActiveTab.tsx";
import { SideChatActionBar, SideChatReturnPanel } from "./components/SideChatActionBar.tsx";
import { SideChatDraftPane, SideChatIntroMessage } from "./components/SideChatDraftPane.tsx";
import { SideChatHeaderButton } from "./components/SideChatTriggers.tsx";
import { MAX_SIDE_CHAT_RETURN_TARGETS } from "./limits.ts";
import type { WorkerEntry } from "./selectors.ts";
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
  it("U1: renders a visibly labeled Side chat header button with hover/focus explanation before clicking", () => {
    const onStart = vi.fn();
    render(
      <SideChatHeaderButton
        openCount={1}
        disabled={false}
        pmName="Lin"
        pmBusy
        active={false}
        onStartSideChat={onStart}
      />,
    );
    const button = screen.getByRole("button", { name: /Side chat/i });
    expect(button.textContent).toContain("Side chat");
    expect(button.textContent).toContain("1");
    expect(button.textContent).not.toContain("\u00b7");
    expect(within(button).getByText("Side chat")).toHaveClass("@max-[32rem]/chat:hidden");

    fireEvent.mouseEnter(button);
    const tip = screen.getByRole("tooltip");
    expect(tip.textContent).toMatch(/read-only/i);
    expect(tip.textContent).toMatch(/interrupt/i);
    expect(onStart).not.toHaveBeenCalled();

    fireEvent.mouseLeave(button);
    expect(screen.queryByRole("tooltip")).toBeNull();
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
    expect(fromClosed).toEqual({ kind: "tab", tab: "completed" });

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
      tab: "completed",
      keepPanelOpen: true,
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
        onExpandGraph={vi.fn()}
        onCloseSideChat={closeSideChat}
      />,
    );
    const quickClose = screen.getByRole("button", { name: /Close side chat 讨论缓存方案/i });
    fireEvent.click(quickClose);
    expect(closeSideChat).toHaveBeenCalledWith(201);
    expect(openWorker).not.toHaveBeenCalled();
  });
});
