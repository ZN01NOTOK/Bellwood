// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MAX_OPEN_SIDE_CHATS_PER_PM, defaultLookOf, type WorkerMessageMeta } from "../shared/index.ts";
import { WorkerDetailHeader } from "./components/WorkerDetail.tsx";
import { ActiveTab } from "./components/ActiveTab.tsx";
import { BUBBLE, MessageBubble, PendingBubble } from "./components/Messages.tsx";
import { SideChatReturnPanel } from "./components/SideChatActionBar.tsx";
import { BusyDraftSideChatButton, SideChatHeaderButton } from "./components/SideChatTriggers.tsx";
import { ThreadCard } from "./components/ThreadCard.tsx";
import { canMoveDraftToSideChat, openSideChatsOfPm, partitionActiveWorkers } from "./side-chat-selectors.ts";
import { initialState, type HubState } from "./state.ts";
import { makeConversation, makePm, makeSession, makeUserMessage } from "./test-utils.ts";
import { activeWorkOf } from "./work-panel-model.ts";
import type { WorkerEntry } from "./selectors.ts";

const LOOK = defaultLookOf(1);

function workerEntry(over: Partial<WorkerEntry> & { conversationId: number; title: string }): WorkerEntry {
  return {
    activity: "idle",
    ended: false,
    usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, context: 0 },
    tone: "neutral",
    ...over,
  };
}

describe("side chat web unchanged regression rules", () => {
  it("renders standard task Worker ThreadCard and empty ActiveTab unchanged", () => {
    const line: WorkerMessageMeta = {
      workerId: 7,
      workerConversationId: 70,
      title: "Fix lint",
      readonly: false,
      event: "report",
      status: "done",
      summary: "All checks green",
    };
    const onOpen = vi.fn();
    render(<ThreadCard line={line} look={LOOK} open={false} createdAt={1_700_000_000_000} onOpen={onOpen} />);
    expect(screen.getByRole("button", { name: /Fix lint/ })).toBeTruthy();

    const emptyWork = activeWorkOf([], []);
    render(
      <ActiveTab
        work={emptyWork}
        workers={[]}
        onOpenWorker={vi.fn()}
        onOpenAsk={vi.fn()}
        onExpandGraph={vi.fn()}
      />,
    );
    expect(screen.getByText("Nothing running")).toBeTruthy();
  });
});

describe("side chat web acceptance scenarios (pre-implementation failing)", () => {
  it("S8: partitions active side chats from task Workers with stable WeakMap references", () => {
    const list: WorkerEntry[] = [
      workerEntry({ workerKind: "side_chat", conversationId: 101, title: "Side chat 1" }),
      workerEntry({ workerKind: "task", conversationId: 102, title: "Task Worker 1" }),
    ];
    const first = partitionActiveWorkers(list);
    expect(partitionActiveWorkers(list)).toBe(first);
    expect(first.sideChats).toEqual([list[0]]);
    expect(first.taskWorkers).toEqual([list[1]]);
    expect(first.sideChats.length + first.taskWorkers.length).toBe(2);

    const state: HubState = {
      ...initialState,
      phase: "ready",
      seq: 1,
      pms: [makePm({ id: 1, name: "Lin" })],
      conversations: {
        101: {
          conversation: makeConversation({ id: 101, kind: "worker", pmId: 1, title: "Side chat 1" }),
          messages: [],
          hasMore: false,
          workerKind: "side_chat",
        },
      },
      sessions: [makeSession({ sessionId: 101, conversationId: 101, status: "idle", activity: "idle" })],
    };
    const open = openSideChatsOfPm(state, 1);
    expect(openSideChatsOfPm(state, 1)).toBe(open);
    expect(open).toHaveLength(1);
  });

  it("S1/S12: gates busy-composer draft handoff on PM busy state, draft content, archive/read-only state, and open cap without requiring a project", () => {
    expect(
      canMoveDraftToSideChat({
        pmBusy: true,
        hasDraft: true,
        archived: false,
        readOnly: false,
        openSideChatCount: 0,
      }),
    ).toBe(true);
    expect(
      canMoveDraftToSideChat({
        pmBusy: false,
        hasDraft: true,
        archived: false,
        readOnly: false,
        openSideChatCount: 0,
      }),
    ).toBe(false);
    expect(
      canMoveDraftToSideChat({
        pmBusy: true,
        hasDraft: true,
        archived: true,
        readOnly: false,
        openSideChatCount: 0,
      }),
    ).toBe(false);
    expect(
      canMoveDraftToSideChat({
        pmBusy: true,
        hasDraft: true,
        archived: false,
        readOnly: false,
        openSideChatCount: MAX_OPEN_SIDE_CHATS_PER_PM,
      }),
    ).toBe(false);
  });

  it("S1/S3/S4/S9: renders header trigger, busy draft trigger, and SideChatReturnPanel without explanatory subtext", () => {
    const onStart = vi.fn();
    const onMove = vi.fn();
    const onSubmit = vi.fn(async () => {});

    render(
      <>
        <SideChatHeaderButton disabled={false} onStartSideChat={onStart} />
        <BusyDraftSideChatButton visible onMoveDraftToSideChat={onMove} />
        <SideChatReturnPanel
          pmName="Lin"
          conversationId={101}
          initialSummary="结论：按 WorkerKind 扩展复用。"
          onCancel={vi.fn()}
          onSubmit={onSubmit}
        />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Side chat" }));
    expect(onStart).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("S12: renders user message bubbles with rounded-sm (8px) corners matching the approved prototypes", () => {
    expect(BUBBLE).toContain("rounded-sm");
    const { container } = render(
      <>
        <MessageBubble
          message={makeUserMessage({ id: 2, text: "顺手把聊天框改成圆角" })}
          identity={{ name: "Lin", look: LOOK }}
          head
          actions={{
            onOpenWorker: vi.fn(),
            retry: {},
            onRetryMessage: vi.fn(),
            onRevertPersona: vi.fn(async () => {}),
          }}
        />
        <PendingBubble
          pending={{
            clientId: "c-1",
            conversationId: 1,
            text: "发送中气泡",
            attachments: [],
            phase: "sending",
            createdAt: 1_700_000_000_000,
          }}
          onRetry={vi.fn()}
        />
      </>,
    );
    const bubbles = Array.from(container.querySelectorAll<HTMLElement>("[data-bubble]"));
    expect(bubbles).toHaveLength(2);
    for (const bubble of bubbles) {
      expect(bubble.className).toContain("rounded-sm");
    }
  });
});

it("marks an invalid summary and clears the error when editing", () => {
  render(<SideChatReturnPanel conversationId={1} pmName="Lin" onCancel={vi.fn()} onSubmit={vi.fn()} />);
  const field = screen.getByRole("textbox", { name: "Summary" });
  fireEvent.change(field, { target: { value: "A".repeat(8001) } });
  fireEvent.click(screen.getByRole("button", { name: "Send to PM & close" }));
  expect(screen.getByRole("alert")).toHaveTextContent("Summary is too long");
  expect(field).toHaveAttribute("aria-invalid", "true");
  fireEvent.change(field, { target: { value: "Ready" } });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(field).toHaveClass("focus:field-focus");
  expect(screen.getByRole("button", { name: "Cancel" })).toHaveClass("h-8");
});

it("edits a side chat title in the work panel", async () => {
  render(<WorkerDetailHeader title="Layout" sideChat renameConversationId={101} status="done"
    backLabel="Back" facts={{ model: null, duration: null, branch: null, readonly: true }}
    onBack={vi.fn()} onEnd={null} onStop={null} />);
  fireEvent.click(screen.getByRole("button", { name: "More worker actions" }));
  fireEvent.click(await screen.findByRole("button", { name: "Rename" }));
  expect(screen.getByRole("textbox", { name: "Side chat title" })).toHaveValue("Layout");
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("textbox", { name: "Side chat title" })).toBeNull();
});
