import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SANDBOX_APPROVAL } from "../../test/sandbox-approval-fixture.ts";
import {
  formatSandboxApprovalCardText,
  serverInfoFor,
  type ConversationId,
  type DecideAppApprovalResponse,
  type PmId,
  type ProjectId,
  type TaskGraph,
  type TaskNode,
} from "../shared/index.ts";
import { createClient, type HubClient } from "./client.ts";
import { ActiveTab } from "./components/ActiveTab.tsx";
import { AppApprovalCard, AppApprovalCardView } from "./components/AppApprovalCard.tsx";
import { SandboxApprovalCard } from "./components/SandboxApprovalCard.tsx";
import { TaskGraphDialog } from "./components/TaskGraphDialog.tsx";
import { DeviceScope } from "./device-scope.tsx";
import { useDeviceReminders } from "./notify.ts";
import { workerOutcomesOf } from "./selectors.ts";
import { initialState, type HubState } from "./state.ts";
import { makeConversation, makeMessage, makePm, makeWorkerConversation, makeWorkerLine } from "./test-utils.ts";
import { graphDeliveryOf, graphSlotQueueOf, slotQueueTextOf } from "./work-status.ts";

const MIDDLE_DOT = "\u00b7";

function freshState(): HubState {
  return {
    ...initialState,
    phase: "ready",
    pms: [],
    conversations: {},
    pending: [],
    sessions: [],
    activeTaskGraphs: [],
  };
}

function makeNode(overrides: Partial<TaskNode> & { key: string; title: string }): TaskNode {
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
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeReadyGraph(id = 1): TaskGraph {
  return {
    id,
    conversationId: 1 as ConversationId,
    pmId: 1 as PmId,
    projectId: 1 as ProjectId,
    originMsgId: null,
    title: "Release check",
    goal: "Ship cleanly",
    status: "active",
    nodes: [
      makeNode({ key: "impl", title: "Implement", status: "done", updatedAt: 100 }),
      makeNode({ key: "review", title: "Review", status: "done", updatedAt: 250 }),
    ],
    edges: [{ fromKey: "impl", toKey: "review" }],
    createdAt: 1,
    updatedAt: 250,
    completedAt: null,
    readySince: 250,
  };
}

function makeQueuedGraph(id = 2): TaskGraph {
  return {
    id,
    conversationId: 1 as ConversationId,
    pmId: 1 as PmId,
    projectId: 1 as ProjectId,
    originMsgId: null,
    title: "Verify build",
    goal: "Verify on bench",
    status: "active",
    nodes: [
      makeNode({
        key: "bench",
        title: "Bench run",
        status: "pending",
        slot: "real-env",
        slotQueue: { position: 3, holder: { graphId: 1, nodeKey: "review-real", workerId: 8 } },
      }),
    ],
    edges: [],
    createdAt: 1,
    updatedAt: 200,
    completedAt: null,
    readySince: null,
  };
}

function wrap(ui: React.ReactElement, client: HubClient = createClient(null)) {
  return render(
    <DeviceScope client={client} server={serverInfoFor("darwin")}>
      {ui}
    </DeviceScope>,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("new behavior: Web UI renders zero U+00B7 separators (expected to fail before implementation)", () => {
  it("W1: ActiveTab separates step count and Awaiting delivery without U+00B7 and formats slot queue with a comma", () => {
    const ready = makeReadyGraph(1);
    const queued = makeQueuedGraph(2);
    const { container } = wrap(
      <ActiveTab
        work={{ graphs: [ready, queued], workers: [], count: 2 }}
        workers={[]}
        onOpenWorker={() => {}}
        onOpenAsk={() => {}}
        onExpandGraph={() => {}}
      />,
    );

    expect(container.textContent).not.toContain(MIDDLE_DOT);
    expect(screen.getByText("2/2 steps")).toBeInTheDocument();
    expect(screen.getByText("Awaiting delivery")).toBeInTheDocument();
    expect(screen.getByText("Queued for real-env, behind #1 review-real and 2 more")).toBeInTheDocument();
    expect(slotQueueTextOf(queued.nodes[0]!)).toBe("Queued for real-env, behind #1 review-real and 2 more");
  });

  it("W2: TaskGraphDialog renders ready-to-finish header, slot queue, and sandbox approval with zero U+00B7", () => {
    const graph: TaskGraph = {
      ...makeQueuedGraph(3),
      nodes: [
        makeQueuedGraph(3).nodes[0]!,
        makeNode({
          key: "cu",
          title: "Desktop check",
          status: "waiting",
          waitingFor: "user",
          sandboxApproval: { id: 4, text: formatSandboxApprovalCardText(SANDBOX_APPROVAL) },
        }),
      ],
    };
    wrap(
      <TaskGraphDialog graph={graph} open onOpenChange={() => {}} workers={[]} onOpenWorker={() => {}} />,
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).not.toContain(MIDDLE_DOT);
    expect(within(dialog).getByText("Queued for real-env, behind #1 review-real and 2 more")).toBeInTheDocument();
  });

  it("W3: reopening TaskGraphDialog after cached graph transitions from queued to ready shows zero U+00B7 in both states", () => {
    const queued = makeQueuedGraph(4);
    const ready = makeReadyGraph(4);
    const { rerender } = wrap(
      <TaskGraphDialog graph={queued} open onOpenChange={() => {}} workers={[]} onOpenWorker={() => {}} />,
    );
    expect(screen.getByRole("dialog").textContent).not.toContain(MIDDLE_DOT);

    rerender(
      <DeviceScope client={createClient(null)} server={serverInfoFor("darwin")}>
        <TaskGraphDialog graph={queued} open={false} onOpenChange={() => {}} workers={[]} onOpenWorker={() => {}} />
      </DeviceScope>,
    );

    rerender(
      <DeviceScope client={createClient(null)} server={serverInfoFor("darwin")}>
        <TaskGraphDialog graph={ready} open onOpenChange={() => {}} workers={[]} onOpenWorker={() => {}} />
      </DeviceScope>,
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).not.toContain(MIDDLE_DOT);
    expect(within(dialog).getByText("2/2 steps")).toBeInTheDocument();
    expect(within(dialog).getByText("Awaiting delivery")).toBeInTheDocument();
  });

  it("W4: AppApprovalCardView separates app name, remote computer name, Worker number, and Worker title without U+00B7", () => {
    render(
      <AppApprovalCardView
        workerId={5}
        workerTitle="Check totals"
        appId="com.apple.calculator"
        appName="Calculator"
        riskLevel="low"
        warning={null}
        status="pending"
        remainingMs={70_000}
        deviceName="Tokyo"
      />,
    );
    const card = screen.getByRole("article", { name: "Computer Use app approval" });
    expect(card.textContent).not.toContain(MIDDLE_DOT);
    expect(within(card).getByText("Let Computer Use control Calculator")).toBeInTheDocument();
    expect(within(card).getByText("Tokyo")).toBeInTheDocument();
    expect(within(card).getByText("Worker #5")).toBeInTheDocument();
    expect(within(card).getByText("Check totals")).toBeInTheDocument();
  });

  it("W5: SandboxApprovalCard renders heading with remote computer name and body without U+00B7", () => {
    wrap(
      <SandboxApprovalCard
        approvalId={4}
        deviceName="Tokyo"
        text={formatSandboxApprovalCardText(SANDBOX_APPROVAL)}
      />,
    );
    const card = screen.getByRole("article", { name: "Worker sandbox approval" });
    expect(card.textContent).not.toContain(MIDDLE_DOT);
    expect(within(card).getByText("Run without Bellwood’s outer sandbox")).toBeInTheDocument();
    expect(within(card).getByText("Tokyo")).toBeInTheDocument();
  });

  it("W6: multi-device browser notification title and test-utils report header emit zero U+00B7", async () => {
    const titles: string[] = [];
    class FakeNotification {
      static permission: NotificationPermission = "granted";
      onclick: (() => void) | null = null;
      constructor(title: string) {
        titles.push(title);
      }
      close() {}
    }
    vi.stubGlobal("Notification", FakeNotification);

    const state = freshState();
    const pm = makePm({ id: 1 as PmId, name: "阿青" });
    state.pms = [pm];
    state.conversations[1] = {
      conversation: makeConversation({ id: 1 as ConversationId, pmId: pm.id, title: "阿青" }),
      messages: [
        makeMessage({
          id: 10,
          conversationId: 1 as ConversationId,
          sender: "agent",
          text: "要发版吗？",
          meta: { needsUser: true, options: ["是", "否"], answered: false },
          status: "delivered",
          createdAt: 100,
          updatedAt: 100,
        }),
      ],
      hasMore: false,
    };

    const otherState = freshState();
    const idleState = freshState();
    function Harness({ ready }: { ready: boolean }) {
      useDeviceReminders(
        [
          { key: "local", name: "本机", state: otherState },
          { key: "tokyo", name: "东京", state: ready ? state : idleState },
        ],
        null,
        () => {},
      );
      return null;
    }

    const { rerender } = render(<Harness ready={false} />);
    rerender(<Harness ready={true} />);

    await waitFor(() => expect(titles).toEqual(["阿青 (东京): Needs You"]));
    expect(titles[0]).not.toContain(MIDDLE_DOT);

    const helperLine = makeWorkerLine({ id: 2, conversationId: 1 as ConversationId, line: { workerId: 3, title: "修 X", event: "report" } });
    expect(helperLine.text).not.toContain(MIDDLE_DOT);
  });
});

describe("regression: unchanged Web UI guarantees (expected to pass before and after implementation)", () => {
  it("WR1: graphDeliveryOf and graphSlotQueueOf preserve WeakMap reference stability for unchanged graph inputs", () => {
    const ready = makeReadyGraph(10);
    const queued = makeQueuedGraph(11);
    expect(graphDeliveryOf(ready)).toBe(graphDeliveryOf(ready));
    expect(graphSlotQueueOf(queued)).toBe(graphSlotQueueOf(queued));
  });

  it("WR2: AppApprovalCard preserves clientId idempotency and selectors unwrap legacy persisted U+00B7 report headers", () => {
    const post = vi.fn<HubClient["postDecideAppApproval"]>().mockReturnValue(new Promise<DecideAppApprovalResponse>(() => {}));
    const client = { ...createClient(null), postDecideAppApproval: post };
    wrap(
      <AppApprovalCard
        approvalId={4}
        workerId={5}
        workerTitle="Check totals"
        appId="com.apple.calculator"
        appName="Calculator"
        riskLevel="low"
        text="Let Computer Use control Calculator"
      />,
      client,
    );
    const allow = screen.getByRole("button", { name: "Allow for this run" });
    act(() => {
      fireEvent.click(allow);
      fireEvent.click(allow);
    });
    expect(post).toHaveBeenCalledTimes(1);

    const state = freshState();
    const pm = makePm({ id: 1 as PmId, name: "小林" });
    state.pms = [pm];
    state.conversations[1] = {
      conversation: makeConversation({ id: 1 as ConversationId, pmId: pm.id, title: "小林" }),
      messages: [
        makeWorkerLine({
          id: 5,
          conversationId: 1 as ConversationId,
          line: { workerId: 3, workerConversationId: 20 as ConversationId, title: "修 X", event: "report" },
          text: `【Worker #3 ${MIDDLE_DOT} 修 X 的汇报】\n\n历史汇报内容`,
        }),
      ],
      hasMore: false,
    };
    state.conversations[20] = {
      conversation: makeWorkerConversation({ id: 20 as ConversationId, pmId: pm.id, title: "修 X" }),
      messages: [],
      hasMore: false,
    };
    const outcomes = workerOutcomesOf(state, 20 as ConversationId);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.reportBody).toBe("历史汇报内容");
  });
});
