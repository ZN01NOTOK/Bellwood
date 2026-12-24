import { readFileSync } from "node:fs";
import { Activity } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COMPLETED_WORK_PAGE_SIZE,
  EMPTY_TOKEN_USAGE,
  serverInfoFor,
  type AgentVendor,
  type CompletedWorkItem,
  type TaskGraph,
  type TaskNode,
} from "../shared/index.ts";
import { ApiError, createClient, localClient, type HubClient } from "./client.ts";
import { ActiveTab } from "./components/ActiveTab.tsx";
import { CompletedTab } from "./components/CompletedTab.tsx";
import { GateDecisionCard } from "./components/GateDecisionCard.tsx";
import { InfoTab, type InfoTabProps } from "./components/InfoTab.tsx";
import { WorkerDetailHeader, readonlyFallbackNoticeOf } from "./components/WorkerDetail.tsx";
import { WorkerFacts } from "./components/WorkerEvidence.tsx";
import { SideChatDraftPane } from "./components/SideChatDraftPane.tsx";
import { WorkerReportText } from "./components/WorkerReportText.tsx";
import { useResolvedTheme } from "./ui-theme.ts";
import { WorkGraphText } from "./components/WorkGraphText.tsx";
import { WorkStatusIcon } from "./components/WorkStatusIcon.tsx";
import { WorkPanel, WorkPanelHeader } from "./components/WorkPanel.tsx";
import { DeviceScope } from "./device-scope.tsx";
import { Tabs } from "./ui/tabs.tsx";
import { cleanWorkerTitle } from "./format.ts";
import { COMPLETED_WORK_MAX_PAGES } from "./limits.ts";
import { ModelCatalogProvider } from "./models.tsx";
import type { WorkerEntry } from "./selectors.ts";
import { sideChatDraftKey } from "./side-chat-draft.ts";
import { useDraftStore, useStagingStore } from "./upload.ts";
import { workPanelExitsOf, workPanelOf } from "./side-panel.ts";
import {
  makeCapabilitiesView,
  makeFolder,
  makeMessage,
  makePersonaChange,
  makePersonaView,
  makePm,
  makeProject,
} from "./test-utils.ts";
import type { CompletedWorkQuery } from "./useCompletedWork.ts";
import { activeWorkOf, completedDaysOf } from "./work-panel-model.ts";
import { leanReportOf } from "./worker-report-view.ts";
import { statusIconSyncHits, type StatusSyncSample } from "../../test/ui-polish/structure-checks.ts";

function makeNode(overrides: Partial<TaskNode> & { key: string }): TaskNode {
  return {
    title: overrides.key,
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

function makeGraph(id: number, title: string, nodes: TaskNode[], edges: TaskGraph["edges"] = []): TaskGraph {
  return {
    id,
    projectId: 1,
    pmId: 1,
    conversationId: 1,
    title,
    status: "active",
    originMsgId: null,
    nodes,
    edges,
    createdAt: 1000,
    updatedAt: 1000 + id,
    completedAt: null,
    readySince: null,
  };
}

function makeWorker(overrides: Partial<WorkerEntry> & { conversationId: number }): WorkerEntry {
  return {
    title: `Worker ${overrides.conversationId}`,
    activity: "working",
    ended: false,
    usage: EMPTY_TOKEN_USAGE,
    tone: "neutral",
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Card #752 Overview mineral bar and filtered live white cards", () => {
  it("renders mineral Overview without Focus active, Start, or lens, shows only running and attention white cards below, and lets completed Overview blocks open Workers", async () => {
    const onOpenWorker = vi.fn();
    const g = makeGraph(
      752,
      "Overview live filter",
      [
        makeNode({ key: "done_step", title: "Merged base", status: "done", workerIds: [301], sortOrder: 0 }),
        makeNode({ key: "skip_step", title: "Skipped lint", status: "done", skipped: true, sortOrder: 1 }),
        makeNode({ key: "run_step", title: "Build UI", status: "running", activeWorkerId: 302, workerIds: [302], sortOrder: 2 }),
        makeNode({ key: "flag_step", title: "Flagged audit", status: "waiting", waitingFor: "pm", waitReason: "flagged", workerIds: [303, 304], sortOrder: 3 }),
        makeNode({ key: "fail_step", title: "Failed check", status: "waiting", waitingFor: "pm", waitReason: "failed", workerIds: [305], sortOrder: 4 }),
        makeNode({ key: "wait_step", title: "Approve ship", status: "waiting", waitingFor: "user", sortOrder: 5 }),
        makeNode({ key: "pm_step", title: "Hold for CI", status: "waiting", waitingFor: "pm", sortOrder: 6 }),
        makeNode({ key: "pend_step", title: "Upcoming deploy", status: "pending", sortOrder: 7 }),
      ],
      [
        { fromKey: "done_step", toKey: "run_step" },
        { fromKey: "run_step", toKey: "pend_step" },
      ],
    );
    const workers = [
      makeWorker({ conversationId: 901, workerId: 301, title: "Merged base worker", ended: true }),
      makeWorker({ conversationId: 902, workerId: 302, title: "Build UI worker", ended: false }),
      makeWorker({ conversationId: 903, workerId: 303, title: "Initial audit run", ended: true }),
      makeWorker({ conversationId: 904, workerId: 304, title: "Retry audit run", ended: false, activity: "idle", tone: "flagged" }),
    ];
    const { container } = render(
      <ActiveTab
        work={activeWorkOf([g], [])}
        workers={workers}
        onOpenWorker={onOpenWorker}
        onOpenAsk={vi.fn()}
      />,
    );

    expect(container.querySelector("[data-minimap-bar]")).not.toBeNull();
    expect(screen.getByRole("group", { name: "Overview" })).toBeInTheDocument();
    expect(screen.queryByText("Overview")).toBeNull();
    expect(screen.queryByRole("button", { name: "Focus active" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
    expect(container.querySelector("[data-minimap-lens]")).toBeNull();
    expect(container.querySelector(".sticky-note-btn")).toBeNull();

    const flagBlock = container.querySelector<HTMLElement>('[data-overview-step="flag_step"]')!;
    expect(flagBlock).not.toBeNull();
    expect(flagBlock.style.backgroundColor).toBe("var(--graph-flagged-ink)");

    const liveKeys = [...container.querySelectorAll<HTMLElement>("[data-live-step]")].map((el) => el.dataset.liveStep);
    expect(liveKeys).toEqual(["wait_step", "fail_step", "flag_step", "run_step", "pm_step"]);
    expect(liveKeys).not.toContain("done_step");
    expect(liveKeys).not.toContain("skip_step");
    expect(liveKeys).not.toContain("pend_step");

    fireEvent.pointerEnter(container.querySelector<HTMLElement>('[data-overview-step="done_step"]')!, { pointerType: "mouse" });
    expect(document.body.querySelector('[data-overview-tooltip="done_step"]')).toHaveTextContent("Merged base");

    fireEvent.click(container.querySelector<HTMLElement>('[data-overview-step="done_step"]')!);
    expect(onOpenWorker).toHaveBeenCalledExactlyOnceWith(901);

    fireEvent.click(screen.getByRole("button", { name: "Show 1 earlier Worker" }));
    const earlierOption = await screen.findByRole("button", { name: /Open Worker #303/ });
    expect(earlierOption).toHaveTextContent("Initial audit run");
    expect(earlierOption).toHaveTextContent("Ended");
    expect(earlierOption.querySelector("svg")).toBeNull();
  });
});

describe("WorkPanelHeader", () => {
  it("shows Active N, Completed N, and Info as tabs and moves between them with arrow keys", async () => {
    const user = userEvent.setup();
    const onSelectTab = vi.fn();
    const onClose = vi.fn();
    render(
      <Tabs value="active" onValueChange={onSelectTab}>
        <WorkPanelHeader activeCount={4} completedCount={12} onClose={onClose} />
      </Tabs>,
    );

    const activeTab = screen.getByRole("tab", { name: /Active\s*4/ });
    const completedTab = screen.getByRole("tab", { name: /Completed\s*12/ });
    const infoTab = screen.getByRole("tab", { name: "Info" });
    expect(activeTab).toHaveAttribute("aria-selected", "true");
    expect(completedTab).toHaveAttribute("aria-selected", "false");
    expect(infoTab).toHaveAttribute("aria-selected", "false");

    activeTab.focus();
    await user.keyboard("{ArrowRight}");
    expect(completedTab).toHaveFocus();
    expect(onSelectTab).toHaveBeenCalledWith("completed");

    await user.keyboard("{ArrowRight}");
    expect(infoTab).toHaveFocus();
    expect(onSelectTab).toHaveBeenCalledWith("info");
  });

  it("never shows the word Pieces anywhere in the panel", () => {
    const graph = makeGraph(1, "Ship wide panel", [makeNode({ key: "a", title: "Build", status: "running" })]);
    const workers = [makeWorker({ conversationId: 10, workerId: 10, title: "Investigate timeout" })];
    const work = activeWorkOf([graph], workers);
    const { container } = render(
      <WorkPanel
        layout="side"
        label="Work panel"
        tabs={{ value: "active", onSelect: vi.fn() }}
        header={
          <WorkPanelHeader
            activeCount={work.count}
            completedCount={null}
            onClose={vi.fn()}
          />
        }
      >
        <ActiveTab
          work={work}
          workers={workers}
          onOpenWorker={vi.fn()}
          onOpenAsk={vi.fn()}
        />
      </WorkPanel>,
    );
    expect(container.textContent).not.toMatch(/\bPieces?\b/i);
    expect(container.innerHTML).not.toMatch(/\bPieces?\b/i);
  });

  it("fills the active tab without a separate underline", () => {
    const css = readFileSync("src/web/styles.css", "utf8");
    expect(css).toContain('.work-panel-tab[data-state="active"],');
    expect(css).not.toContain('.work-panel-tab[data-state="active"]::before');
    expect(css).not.toContain('.work-panel-tab[data-state="active"]::after');
  });
});

describe("workPanelOf", () => {
  it("gives the Worker for a worker route and Info with its page for a profile route", () => {
    expect(workPanelOf({ route: { view: "worker", id: 42 }, open: false, tab: "active" })).toEqual({
      kind: "worker",
      workerId: 42,
    });
    expect(workPanelOf({ route: { view: "profile", pmId: 3 }, open: false, tab: "active" })).toEqual({
      kind: "info",
      pmId: 3,
      page: null,
    });
    expect(workPanelOf({ route: { view: "profile", pmId: 3, page: "persona" }, open: false, tab: "active" })).toEqual({
      kind: "info",
      pmId: 3,
      page: "persona",
    });
  });

  it("gives the remembered tab on an open conversation route and null when closed", () => {
    expect(workPanelOf({ route: { view: "conversation", id: 7 }, open: true, tab: "active" })).toEqual({
      kind: "tab",
      tab: "active",
    });
    expect(workPanelOf({ route: { view: "conversation", id: 7 }, open: true, tab: "completed" })).toEqual({
      kind: "tab",
      tab: "completed",
    });
    expect(workPanelOf({ route: { view: "conversation", id: 7 }, open: false, tab: "completed" })).toBeNull();
  });

  it("gives null on the Router and settings routes", () => {
    expect(workPanelOf({ route: { view: "router" }, open: true, tab: "active" })).toBeNull();
    expect(workPanelOf({ route: { view: "settings" }, open: true, tab: "active" })).toBeNull();
    expect(workPanelOf({ route: null, open: true, tab: "active" })).toBeNull();
  });
});

describe("workPanelExitsOf", () => {
  const conv = { view: "conversation" as const, id: 7 };

  it("sends an Info page back to the Info summary", () => {
    expect(workPanelExitsOf({ kind: "info", pmId: 3, page: "memory" }, conv)).toEqual({
      close: conv,
      back: { view: "profile", pmId: 3 },
    });
  });
});

describe("ActiveTab", () => {
  it("renders one entry per active graph under a counted Task graphs section with no Expand control", () => {
    const g1 = makeGraph(
      1,
      "Redesign right panel",
      [
        makeNode({ key: "a", title: "Plan", status: "done", sortOrder: 0 }),
        makeNode({ key: "b", title: "Build", status: "running", sortOrder: 1 }),
      ],
      [{ fromKey: "a", toKey: "b" }],
    );
    const g2 = makeGraph(2, "Migrate relay", [makeNode({ key: "x", title: "DNS", status: "pending" })]);
    render(<ActiveTab work={activeWorkOf([g1, g2], [])} workers={[]} onOpenWorker={vi.fn()} onOpenAsk={vi.fn()} />);
    const section = screen.getByRole("region", { name: "Task graphs" });
    expect(within(section).getByText("Task graphs")).toBeInTheDocument();
    expect(within(section).getByText("2")).toBeInTheDocument();
    const s1 = within(section).getByRole("region", { name: "Redesign right panel" });
    expect(within(s1).getByText("1/2 steps")).toBeInTheDocument();
    const s2 = within(section).getByRole("region", { name: "Migrate relay" });
    expect(within(s2).getByText("Not started")).toBeVisible();
    expect(within(s2).getByText("DNS")).toBeVisible();
    expect(within(s2).queryByRole("group", { name: "Overview" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Expand / })).toBeNull();
  });

  it("keeps the same desktop step target through live updates with no inline Skip action", () => {
    const onSkip = vi.fn();
    const onOpen = vi.fn();
    const workers = [makeWorker({ conversationId: 123, workerId: 7, title: "Write notes" })];
    const tree = (state: Partial<TaskNode>, readySince: number | null = null) => {
      const graph = { ...makeGraph(23, "Notes", [makeNode({ key: "draft", title: "Write notes", ...state })]), readySince };
      return <ActiveTab work={activeWorkOf([graph], [])} workers={workers} onOpenWorker={onOpen} onOpenAsk={vi.fn()} onSkipStep={onSkip} />;
    };
    const waiting = { status: "waiting", waitingFor: "pm" } as const;
    const view = render(tree(waiting));
    const target = view.container.querySelector("[data-single-step] .work-live-card-main")!;
    expect(view.container.querySelector(".work-live-skip")).toBeNull();
    expect(screen.getByText("Waiting on PM")).toBeVisible();
    view.rerender(tree({ status: "running", activeWorkerId: 7, workerIds: [7] }));
    expect(view.container.querySelector("[data-single-step] .work-live-card-main")).toBe(target);
    expect(screen.getByText("Working")).toBeVisible();
    expect(view.container.querySelector(".work-live-skip")).toBeNull();
    fireEvent.click(target);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(123);
    view.rerender(tree(waiting));
    expect(view.container.querySelector(".work-live-skip")).toBeNull();
    expect(onSkip).not.toHaveBeenCalled();
    view.rerender(tree({ status: "done", workerIds: [7] }, Date.now()));
    expect(screen.getByText("Done")).toBeVisible();
    expect(screen.getByText("Waiting for the PM")).toBeVisible();
    expect(screen.getByText("Delivery")).toBeVisible();
    expect(view.container.querySelector("[data-minimap-stage]")).toBeNull();
    expect(screen.getByRole("button", { name: "More actions for Notes" })).toBeVisible();
    view.rerender(tree({ status: "done" }));
    expect(screen.getByText("Awaiting delivery")).toBeVisible();
    expect(view.container.querySelector("[data-graph-delivery]")).toBeNull();
  });

  it("keeps the full desktop task, status, and trigger text available in a compact row", () => {
    const title = "RunSupportedExecutionModesAndValidateTheResultAcrossEveryEnvironment";
    const stepTitle = "ReviewAllSavedReportsWithAnIndependentWorker";
    const triggerName = "CrossPlatformCheckCompletionNotification";
    const triggerLabel = `Waiting for trigger #4: ${triggerName}`;
    const graph = {
      ...makeGraph(17, title, [makeNode({ key: "check", title: stepTitle, status: "waiting", waitingFor: "pm" })]),
      deliveryTrigger: { triggerId: 4, name: triggerName },
    };
    render(<ActiveTab work={activeWorkOf([graph], [])} workers={[]} onOpenWorker={vi.fn()} onOpenAsk={vi.fn()} />);
    const row = screen.getByRole("button", { name: `${title}, ${stepTitle}, Waiting on PM, ${triggerLabel}` });
    expect(row).toBeDisabled();
    expect(within(row).getByText(stepTitle)).toHaveAttribute("title", stepTitle);
    expect(within(row).getByText("Waiting on PM")).toHaveAttribute("title", "Waiting on PM");
    expect(within(row).getByText(triggerLabel)).toHaveAttribute("title", triggerLabel);
    expect(screen.getByRole("button", { name: `More actions for ${title}` })).toBeVisible();
  });

  it("reveals clipped passive graph text with Tab without making its disabled action callable", async () => {
    const user = userEvent.setup();
    const onOpenWorker = vi.fn();
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-work-ellipsis") ? 300 : 0;
    });
    const title = "CrossPlatformReleaseVerification";
    const stepTitle = "InspectTheSelectedRelease";
    const graph = {
      ...makeGraph(18, title, [makeNode({ key: "check", title: stepTitle, status: "waiting", waitingFor: "pm" })]),
      deliveryTrigger: { triggerId: 5, name: "Read pending results" },
    };
    const label = `${title}, ${stepTitle}, Waiting on PM, Waiting for trigger #5: Read pending results`;
    render(
      <>
        <button type="button">Before Work</button>
        <ActiveTab work={activeWorkOf([graph], [])} workers={[]} onOpenWorker={onOpenWorker} onOpenAsk={vi.fn()} />
      </>,
    );

    const fullTextTarget = screen.getByRole("group", { name: label });
    const scrollBody = fullTextTarget.closest('[data-panel-body="scroll"]')!;
    vi.spyOn(scrollBody, "getBoundingClientRect").mockReturnValue(new DOMRect(600, 0, 350, 560));
    vi.spyOn(fullTextTarget, "getBoundingClientRect").mockReturnValue(new DOMRect(610, 100, 300, 48));
    await user.tab();
    expect(screen.getByRole("button", { name: "Before Work" })).toHaveFocus();
    await user.tab();
    expect(fullTextTarget).toHaveFocus();
    expect(screen.getByRole("tooltip")).toHaveTextContent(label);
    expect(screen.getByRole("button", { name: label })).toBeDisabled();
    await user.keyboard("{Enter} ");
    expect(onOpenWorker).not.toHaveBeenCalled();

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    expect(fullTextTarget).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: `More actions for ${title}` })).toHaveFocus();
  });

  it("hides the Completed caption when its focused virtual row scrolls out of view", async () => {
    const user = userEvent.setup();
    const label = "Completed task with a clipped title";
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-work-ellipsis") ? 300 : 0;
    });
    const { container } = render(
      <div data-panel-body="virtual">
        <WorkGraphText label={label} passive>
          <span data-work-ellipsis>{label}</span>
        </WorkGraphText>
      </div>,
    );
    const rail = container.querySelector('[data-panel-body="virtual"]')!;
    const anchor = screen.getByRole("group", { name: label });
    vi.spyOn(rail, "getBoundingClientRect").mockReturnValue(new DOMRect(600, 80, 350, 400));
    const box = vi.spyOn(anchor, "getBoundingClientRect").mockReturnValue(new DOMRect(610, 88, 300, 48));
    await user.tab();
    expect(anchor).toHaveFocus();
    expect(screen.getByRole("tooltip")).toHaveTextContent(label);

    box.mockReturnValue(new DOMRect(610, 24, 300, 48));
    fireEvent.scroll(rail);
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(anchor).toHaveFocus();

    box.mockReturnValue(new DOMRect(610, 88, 300, 48));
    fireEvent.scroll(rail);
    expect(screen.getByRole("tooltip")).toHaveTextContent(label);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(anchor).toHaveFocus();
  });

  it("shows small active graphs in step order with visible reasons and stable status semantics", () => {
    const branching = makeGraph(
      2,
      "Multi-branch workflow",
      [
        makeNode({ key: "a", title: "Root", status: "done", sortOrder: 0 }),
        makeNode({ key: "b", title: "Branch One", status: "running", activeWorkerId: 7, workerIds: [7], sortOrder: 1 }),
        makeNode({ key: "c", title: "Branch Two", status: "waiting", waitingFor: "pm", waitReason: "flagged", workerIds: [8], sortOrder: 2 }),
        makeNode({ key: "d", title: "Branch Three", status: "waiting", waitingFor: "pm", waitReason: "review_failed", workerIds: [9], sortOrder: 3 }),
        makeNode({ key: "e", title: "Merge", status: "pending", sortOrder: 4 }),
      ],
      [
        { fromKey: "a", toKey: "b" },
        { fromKey: "a", toKey: "c" },
        { fromKey: "a", toKey: "d" },
        { fromKey: "b", toKey: "e" },
        { fromKey: "c", toKey: "e" },
        { fromKey: "d", toKey: "e" },
      ],
    );
    const { container } = render(
      <ActiveTab
        work={activeWorkOf([branching], [])}
        workers={[]}
        onOpenWorker={vi.fn()}
        onOpenAsk={vi.fn()}
      />,
    );
    expect(container.querySelector("[data-graph-canvas]")).not.toBeNull();
    expect(container.querySelector("[data-minimap-bar]")).not.toBeNull();
    expect(screen.getByRole("group", { name: "Overview" })).toBeInTheDocument();
    expect(screen.queryByText("Overview")).toBeNull();
    expect(screen.queryByRole("button", { name: "Focus active" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
    expect(container.querySelector("[data-minimap-lens]")).toBeNull();
    expect(container.querySelector("[data-step-inspector]")).toBeNull();

    expect(container.querySelector('[data-overview-step="c"]')).toHaveAttribute("data-status", "flagged");
    expect(container.querySelector('[data-overview-step="d"]')).toHaveAttribute("data-status", "failed");

    const liveCards = [...container.querySelectorAll<HTMLElement>("[data-live-step]")];
    expect(liveCards.map((el) => el.dataset.liveStep)).toEqual(["a", "b", "c", "d", "e"]);
    for (const [index, label] of ["Done", "Working", "Flagged", "Review failed", "Not started"].entries()) {
      const card = liveCards[index]!;
      if (index < 2) expect(card).not.toHaveTextContent(label);
      else expect(card).toHaveTextContent(label);
      expect(within(card).getByRole("button", { name: new RegExp(label) })).toHaveAttribute("title", expect.stringContaining(label));
      expect(card.querySelector(".work-status-icon") !== null).toBe(label !== "Flagged");
    }
    expect(liveCards[0]!.querySelector("svg[data-status=done]")).toHaveAttribute("stroke", "var(--graph-done-ink)");
    expect(liveCards[1]!.querySelector("svg[data-status=running].loading-ring path")).not.toBeNull();
    expect(liveCards[2]!.querySelector("svg[data-status=flagged]")).toBeNull();
    expect(liveCards[2]).toHaveAttribute("data-status", "flagged");
    expect(liveCards[2]).toHaveTextContent("Flagged");
    expect(liveCards[3]!.querySelector(".work-live-card-main svg[data-status=failed]")).toHaveAttribute("stroke", "var(--graph-failed-ink)");
    expect(liveCards[4]!.querySelector("svg[data-status=pending]")).toHaveAttribute("stroke", "var(--muted-foreground)");
    expect(container.querySelector('[data-live-step="a"] .work-live-card-main')).toBeDisabled();
    expect(container.querySelector('[data-live-step="e"] .work-live-card-main')).toBeDisabled();
  });

  it("shows graph-level deliveryTrigger inside the waiting_pm white card and opens no user card for a PM-side wait", () => {
    const g: TaskGraph = {
      ...makeGraph(
        3,
        "Trigger wait graph",
        [
          makeNode({ key: "s1", title: "Done step", status: "done", sortOrder: 0 }),
          makeNode({
            key: "s2",
            title: "Wait CI",
            status: "waiting",
            waitingFor: "pm",
            artifact: { summary: "Pushed patch, awaiting Windows shard" },
            sortOrder: 1,
          }),
          makeNode({ key: "s3", title: "Merge", status: "pending", sortOrder: 2 }),
        ],
        [
          { fromKey: "s1", toKey: "s2" },
          { fromKey: "s2", toKey: "s3" },
        ],
      ),
      deliveryTrigger: { triggerId: 19, name: "PR #592 cloud checks" },
    };
    const onOpenWorker = vi.fn();
    const onOpenAsk = vi.fn();
    const { container } = render(
      <ActiveTab work={activeWorkOf([g], [])} workers={[]} onOpenWorker={onOpenWorker} onOpenAsk={onOpenAsk} />,
    );
    const triggerEl = container.querySelector<HTMLElement>('[data-frontier-trigger="19"]')!;
    expect(triggerEl).not.toBeNull();
    expect(triggerEl).toHaveTextContent("Waiting for trigger #19: PR #592 cloud checks");
    expect(container.querySelector('svg[data-status="waiting_pm"]')).toHaveAttribute("stroke", "var(--graph-pm-ink)");
    expect(screen.getByRole("button", { name: "Wait CI Waiting on PM" })).toBeInTheDocument();
    expect(container.querySelector('[data-live-step="s1"] .work-live-card-main')).toBeDisabled();
    expect(container.querySelector('[data-live-step="s3"] .work-live-card-main')).toBeDisabled();

    fireEvent.pointerEnter(screen.getByRole("button", { name: "Wait CI, waiting on PM" }), { pointerType: "mouse" });
    expect(document.body.querySelector<HTMLElement>('[data-overview-tooltip="s2"]')).toHaveTextContent("Wait CI");

    fireEvent.click(container.querySelector<HTMLElement>('[data-live-step="s2"] button.work-live-card-main')!);
    expect(container.querySelector("[data-decision-key]")).toBeNull();
    expect(onOpenWorker).not.toHaveBeenCalled();
    expect(onOpenAsk).not.toHaveBeenCalled();
  });

  it("keeps the same status glyph markup in dark mode because inks come from theme tokens", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse") }));
    const statuses = ["done", "skipped", "running", "waiting", "flagged", "waiting_pm", "failed", "pending", "cancelled"] as const;
    const { container } = render(<>{statuses.map(status => <WorkStatusIcon key={status} status={status} />)}</>);
    const light = container.innerHTML;
    try {
      act(() => useResolvedTheme.setState("dark"));
      expect(container.innerHTML).toBe(light);
      expect(container.querySelector("svg > g")).toBeNull();
    } finally {
      act(() => useResolvedTheme.setState("light"));
    }
  });

  it("draws the eight status glyphs with the shared ink on phone and renders nothing for flagged", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse") }));
    const statuses = ["done", "skipped", "running", "waiting", "flagged", "waiting_pm", "failed", "pending", "cancelled"] as const;
    const { container } = render(
      <div>
        {statuses.map((status) => <WorkStatusIcon key={status} status={status} />)}
      </div>,
    );
    for (const status of statuses.filter((status) => status !== "flagged")) {
      const svg = container.querySelector<SVGSVGElement>(`svg[data-status="${status}"]`)!;
      expect(svg.getAttribute("viewBox"), status).toBe("0 0 16 16");
      expect(svg.getAttribute("fill"), status).toBe("none");
      expect(svg.getAttribute("stroke-width"), status).toBe("1.25");
    }
    expect(container.querySelector('[data-status="flagged"]')).toBeNull();
    expect(container.querySelector('svg[data-status="failed"]')).toHaveAttribute("stroke", "var(--graph-failed-ink)");
    expect(container.querySelector('svg[data-status="waiting_pm"]')).toHaveAttribute("stroke", "var(--graph-pm-ink)");
    expect(container.querySelector('svg[data-status="pending"]')).toHaveAttribute("stroke", "var(--muted-foreground)");
  });

  it("hides the white card list when all steps are done and awaiting delivery, leaving only Overview and delivery row", () => {
    const g: TaskGraph = {
      ...makeGraph(
        17,
        "All done graph",
        [
          makeNode({ key: "a", title: "Audit tokens", status: "done", workerIds: [1], sortOrder: 0 }),
          makeNode({ key: "b", title: "Skipped migration", status: "done", skipped: true, sortOrder: 1 }),
        ],
        [{ fromKey: "a", toKey: "b" }],
      ),
      readySince: 2_000,
    };
    const { container } = render(
      <ActiveTab
        work={activeWorkOf([g], [])}
        workers={[]}
        onOpenWorker={vi.fn()}
        onOpenAsk={vi.fn()}
      />,
    );
    expect(container.querySelector("[data-minimap-bar]")).not.toBeNull();
    expect(container.querySelector("[data-live-list]")).toBeNull();
    expect(screen.getByRole("button", { name: "Audit tokens, done" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Skipped migration, skipped" })).toBeInTheDocument();
    expect(screen.getByText("Awaiting delivery")).toBeInTheDocument();
  });

  it("shows neutral skipped blocks, context rows and a distinct user decision clock", () => {
    const g = makeGraph(
      11,
      "Skip and wait graph",
      [
        makeNode({ key: "a", title: "Done step", status: "done", sortOrder: 0 }),
        makeNode({ key: "b", title: "Skipped migration", status: "done", skipped: true, sortOrder: 1 }),
        makeNode({ key: "c", title: "User gate", status: "waiting", waitingFor: "user", sortOrder: 2 }),
      ],
      [
        { fromKey: "a", toKey: "b" },
        { fromKey: "b", toKey: "c" },
      ],
    );
    const { container } = render(
      <ActiveTab
        work={activeWorkOf([g], [])}
        workers={[]}
        onOpenWorker={vi.fn()}
        onOpenAsk={vi.fn()}
      />,
    );
    const skippedBtn = screen.getByRole("button", { name: "Skipped migration, skipped" });
    expect(skippedBtn).toHaveAttribute("data-status", "skipped");
    expect(skippedBtn).toHaveAttribute("aria-disabled", "true");
    expect(skippedBtn).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "User gate, waiting on you" })).not.toHaveAttribute("aria-disabled");
    expect(skippedBtn.style.backgroundColor).toBe("var(--overview-skipped)");
    expect(container.querySelector('[data-overview-step="a"]')).toHaveAttribute("aria-label", "Done step, done");
    expect(container.querySelector('[data-overview-step="c"]')).toHaveAttribute("aria-label", "User gate, waiting on you");
    expect([...container.querySelectorAll<HTMLElement>("[data-live-step]")].map((el) => el.dataset.liveStep)).toEqual(["a", "b", "c"]);
    expect(container.querySelector('svg[data-status="waiting"]')).toHaveAttribute("stroke", "var(--attention)");
    expect(screen.getByRole("button", { name: "User gate Waiting on you" })).toBeInTheDocument();
  });

  it("shows every running and needs-attention step as its own white card without collapsing behind a frontier +N cap", () => {
    const g: TaskGraph = {
      ...makeGraph(
        12,
        "All live cards graph",
        [
          makeNode({ key: "w", title: "Gate", status: "waiting", waitingFor: "user", sortOrder: 0 }),
          makeNode({ key: "r", title: "Build", status: "running", sortOrder: 1 }),
          makeNode({ key: "pm1", title: "Await CI", status: "waiting", waitingFor: "pm", sortOrder: 2 }),
          makeNode({ key: "pm2", title: "Await merge", status: "waiting", waitingFor: "pm", sortOrder: 3 }),
        ],
      ),
      deliveryTrigger: { triggerId: 7, name: "CI checks" },
    };
    const { container } = render(
      <ActiveTab
        work={activeWorkOf([g], [])}
        workers={[]}
        onOpenWorker={vi.fn()}
        onOpenAsk={vi.fn()}
      />,
    );
    const keys = [...container.querySelectorAll<HTMLElement>("[data-live-step]")].map((el) => el.dataset.liveStep);
    expect(keys).toEqual(["w", "r", "pm1", "pm2"]);
    expect(container.querySelectorAll('[data-frontier-trigger="7"]')).toHaveLength(1);
    expect(container.querySelector('[data-live-step="pm1"] [data-frontier-trigger="7"]')).toHaveTextContent(
      "Waiting for trigger #7: CI checks",
    );
  });

  it("keeps Overview blocks and live white cards directly clickable on touch shells without a cover trigger", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("coarse"),
      addEventListener() {},
      removeEventListener() {},
    }));
    const onOpenWorker = vi.fn();
    const g = makeGraph(13, "Mobile Overview graph", [
      makeNode({ key: "a", title: "Step A", status: "done", workerIds: [1], sortOrder: 0 }),
      makeNode({ key: "b", title: "Step B", status: "running", activeWorkerId: 2, workerIds: [2], sortOrder: 1 }),
    ]);
    const workers = [
      makeWorker({ conversationId: 101, workerId: 1, title: "Worker A", ended: true }),
      makeWorker({ conversationId: 102, workerId: 2, title: "Worker B" }),
    ];
    const { container } = render(
      <ActiveTab
        work={activeWorkOf([g], workers)}
        workers={workers}
        onOpenWorker={onOpenWorker}
        onOpenAsk={vi.fn()}
      />,
    );
    expect(container.querySelector(".sticky-stage-touch-trigger")).toBeNull();
    fireEvent.click(container.querySelector<HTMLElement>('[data-overview-step="a"]')!);
    expect(onOpenWorker).toHaveBeenCalledWith(101);
    fireEvent.click(container.querySelector<HTMLElement>('[data-live-step="b"] button.work-live-card-main')!);
    expect(onOpenWorker).toHaveBeenLastCalledWith(102);
    vi.unstubAllGlobals();
  });

  it("places OverviewTooltip below the Overview stage so it never occludes blocks or the Overview label, flips above bar near bottom, and clears on pointerdown", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse") }));
    const g = makeGraph(14, "Header guard graph", [
      makeNode({ key: "a", title: "Top step", status: "running", workerIds: [7], sortOrder: 0 }),
    ]);
    const { container } = render(
      <aside className="work-panel">
        <ActiveTab
          work={activeWorkOf([g], [])}
          workers={[]}
          onOpenWorker={vi.fn()}
          onOpenAsk={vi.fn()}
        />
      </aside>,
    );
    const panel = container.querySelector<HTMLElement>("aside.work-panel")!;
    const bar = container.querySelector<HTMLElement>("[data-minimap-bar]")!;
    const stage = container.querySelector<HTMLElement>("[data-minimap-stage]")!;
    const block = container.querySelector<HTMLElement>('[data-overview-step="a"]')!;
    vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(new DOMRect(600, 0, 320, 700));
    vi.spyOn(bar, "getBoundingClientRect").mockReturnValue(new DOMRect(610, 120, 300, 80));
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue(new DOMRect(610, 150, 300, 48));
    vi.spyOn(block, "getBoundingClientRect").mockReturnValue(new DOMRect(640, 160, 40, 16));

    fireEvent.pointerEnter(block, { pointerType: "mouse" });
    const tip = document.body.querySelector<HTMLElement>('[data-overview-tooltip="a"]')!;
    expect(tip).not.toBeNull();
    expect(tip).toHaveTextContent("Top step");
    // Even with space above stage (150), tooltip stays below stage.bottom (198) so it never covers "Overview".
    expect(Number.parseFloat(tip.style.top)).toBeGreaterThanOrEqual(198);

    fireEvent.pointerDown(document.body);
    expect(document.body.querySelector("[data-overview-tooltip]")).toBeNull();
  });

  it("opens bound Workers and earlier Workers from desktop graph rows without offering Skip", async () => {
    const onOpenWorker = vi.fn();
    const onNeedWorkers = vi.fn();
    const onSkipStep = vi.fn();
    const reviewNode = makeNode({
      key: "review",
      title: "Independent review",
      status: "waiting",
      waitingFor: "pm",
      waitReason: "flagged",
      workerIds: [202, 203],
      sortOrder: 0,
    });
    const deployNode = makeNode({
      key: "deploy",
      title: "Deploy release",
      status: "pending",
      sortOrder: 1,
    });
    const g = makeGraph(15, "Expanded direct graph", [reviewNode, deployNode], [{ fromKey: "review", toKey: "deploy" }]);
    const loadedRetry = makeWorker({ conversationId: 903, workerId: 203, title: "Retry review", ended: true });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <DeviceScope client={localClient} server={serverInfoFor("darwin")}>
          <ActiveTab
            work={activeWorkOf([g], [])}
            workers={[loadedRetry]}
            onOpenWorker={onOpenWorker}
            onOpenAsk={vi.fn()}
            onNeedWorkers={onNeedWorkers}
            onSkipStep={onSkipStep}
          />
        </DeviceScope>
      </QueryClientProvider>,
    );

    expect(container.querySelector("[data-step-inspector]")).toBeNull();
    expect(screen.queryByText("Depends on")).toBeNull();
    expect(screen.queryByText("Unlocks")).toBeNull();
    expect(container.querySelector('[data-live-step="deploy"] .work-live-card-main')).toBeDisabled();
    expect(container.querySelector('[data-live-step="deploy"] .work-live-skip')).toBeNull();

    fireEvent.click(container.querySelector<HTMLElement>('[data-live-step="review"] button.work-live-card-main')!);
    expect(onOpenWorker).toHaveBeenCalledExactlyOnceWith(903);
    expect(container.querySelector("[data-step-inspector]")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show 1 earlier Worker" }));
    fireEvent.click(await screen.findByRole("button", { name: /^Open Worker #202/ }));
    expect(onNeedWorkers).toHaveBeenCalledWith([202]);

    expect(screen.queryByRole("button", { name: "Skip Independent review" })).toBeNull();
    expect(container.querySelector(".work-live-skip")).toBeNull();
    expect(onSkipStep).not.toHaveBeenCalled();

    fireEvent.click(container.querySelector<HTMLElement>('[data-overview-step="deploy"]')!);
    expect(container.querySelector("[data-step-inspector]")).toBeNull();
    expect(screen.queryByText("Depends on")).toBeNull();
  });

  it("on mobile, opens earlier Workers and retains two-click inline Skip confirmation", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("coarse"),
      addEventListener() {},
      removeEventListener() {},
    }));
    const onOpenWorker = vi.fn();
    const onNeedWorkers = vi.fn();
    const postTaskGraphSkip = vi.fn();
    const flaggedNode = makeNode({
      key: "audit",
      title: "Audit contrast",
      status: "waiting",
      waitingFor: "pm",
      waitReason: "flagged",
      workerIds: [2507, 2535, 2549],
      sortOrder: 0,
    });
    const failedNode = makeNode({
      key: "retry",
      title: "Verify matrix",
      status: "waiting",
      waitingFor: "pm",
      waitReason: "review_failed",
      workerIds: [12001, 12002, 12003, 12004, 12005],
      sortOrder: 1,
    });
    const pmNode = makeNode({
      key: "pm_idle",
      title: "Wait PM decision",
      status: "waiting",
      waitingFor: "pm",
      workerIds: [2511],
      sortOrder: 2,
    });
    const pendingNode = makeNode({
      key: "ship",
      title: "Ship release",
      status: "pending",
      sortOrder: 3,
    });
    const g = makeGraph(
      31,
      "Multi-worker skip safety",
      [flaggedNode, failedNode, pmNode, pendingNode],
      [
        { fromKey: "audit", toKey: "retry" },
        { fromKey: "retry", toKey: "pm_idle" },
        { fromKey: "pm_idle", toKey: "ship" },
      ],
    );
    const workers = [
      makeWorker({ conversationId: 9549, workerId: 2549, title: "Latest audit", ended: true }),
      makeWorker({ conversationId: 9507, workerId: 2507, title: "First audit", ended: true }),
      makeWorker({ conversationId: 19005, workerId: 12005, title: "Latest verify", ended: true }),
      makeWorker({ conversationId: 9511, workerId: 2511, title: "Idle pm worker", ended: true }),
    ];
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <DeviceScope client={localClient} server={serverInfoFor("darwin")}>
          <ActiveTab
            work={activeWorkOf([g], [])}
            workers={workers}
            onOpenWorker={onOpenWorker}
            onOpenAsk={vi.fn()}
            onNeedWorkers={onNeedWorkers}
            onSkipStep={postTaskGraphSkip}
          />
        </DeviceScope>
      </QueryClientProvider>,
    );

    const liveList = container.querySelector<HTMLElement>("[data-live-list]")!;
    expect(liveList).toHaveClass("work-live-list");
    expect(liveList).not.toHaveClass("work-live-grid");

    const auditCard = container.querySelector<HTMLElement>('[data-live-step="audit"]')!;
    const retryCard = container.querySelector<HTMLElement>('[data-live-step="retry"]')!;
    const pmCard = container.querySelector<HTMLElement>('[data-live-step="pm_idle"]')!;
    expect(container.querySelector('[data-live-step="ship"] .work-live-card-main')).toBeDisabled();
    expect(container.querySelector('[data-live-step="ship"] .work-live-skip')).toBeNull();
    expect(auditCard.querySelector(".work-live-card-top")).toBeNull();
    expect(auditCard.querySelector(".work-live-card-foot")).toBeNull();
    expect(auditCard.querySelector(".work-live-worker-tag")).toBeNull();

    expect(within(auditCard).queryByRole("button", { name: /^Open Worker #/ })).toBeNull();
    expect(within(auditCard).getByRole("button", { name: "Show 2 earlier Workers" })).toHaveTextContent("+2");

    expect(within(retryCard).queryByRole("button", { name: /^Open Worker #/ })).toBeNull();
    expect(within(retryCard).getByRole("button", { name: "Show 4 earlier Workers" })).toHaveTextContent("+4");

    expect(within(pmCard).queryByRole("button", { name: /^Open Worker #/ })).toBeNull();
    expect(within(pmCard).queryByRole("button", { name: /earlier Worker/ })).toBeNull();

    fireEvent.click(within(auditCard).getByRole("button", { name: "Audit contrast Flagged for PM" }));
    expect(onOpenWorker).toHaveBeenCalledExactlyOnceWith(9549);
    onOpenWorker.mockClear();

    fireEvent.click(within(auditCard).getByRole("button", { name: "Show 2 earlier Workers" }));
    expect(onOpenWorker).not.toHaveBeenCalled();
    const firstBtn = await screen.findByRole("button", { name: /^Open Worker #2507/ });
    expect(firstBtn).toHaveTextContent("First audit");
    expect(firstBtn.querySelector('[data-status="done"]')).not.toBeNull();
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Open Worker #2507/ })).toBeNull());

    fireEvent.click(within(auditCard).getByRole("button", { name: "Show 2 earlier Workers" }));
    const olderBtn = await screen.findByRole("button", { name: /^Open Worker #2507/ });
    expect(screen.getByRole("button", { name: /^Open Worker #2535/ })).toBeInTheDocument();
    fireEvent.click(olderBtn);
    expect(onOpenWorker).toHaveBeenCalledExactlyOnceWith(9507);

    const skipBtn = within(auditCard).getByRole("button", { name: "Skip Audit contrast" });
    fireEvent.click(skipBtn);
    expect(postTaskGraphSkip).not.toHaveBeenCalled();
    expect(onOpenWorker).toHaveBeenCalledTimes(1);
    const confirmBtn = within(auditCard).getByRole("button", { name: "Confirm skip Audit contrast" });
    expect(confirmBtn).toHaveTextContent("Skip?");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(within(auditCard).getByRole("button", { name: "Skip Audit contrast" })).toHaveTextContent("Skip");
    expect(postTaskGraphSkip).not.toHaveBeenCalled();

    fireEvent.click(within(auditCard).getByRole("button", { name: "Skip Audit contrast" }));
    expect(within(auditCard).getByRole("button", { name: "Confirm skip Audit contrast" })).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(within(auditCard).getByRole("button", { name: "Skip Audit contrast" })).toBeInTheDocument();

    fireEvent.click(within(auditCard).getByRole("button", { name: "Skip Audit contrast" }));
    fireEvent.click(within(auditCard).getByRole("button", { name: "Confirm skip Audit contrast" }));
    expect(postTaskGraphSkip).toHaveBeenCalledWith(31, "audit");

    fireEvent.click(within(retryCard).getByRole("button", { name: "Skip Verify matrix" }));
    expect(postTaskGraphSkip).toHaveBeenCalledTimes(1);
    fireEvent.click(within(retryCard).getByRole("button", { name: "Confirm skip Verify matrix" }));
    expect(postTaskGraphSkip).toHaveBeenCalledWith(31, "retry");
  });

  it("keeps 16-layer mobile Overview SVG coordinate space aligned without preserveAspectRatio='none'", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("coarse"),
      addEventListener() {},
      removeEventListener() {},
    }));
    const nodes = Array.from({ length: 16 }, (_, idx) =>
      makeNode({ key: `s${idx}`, title: `Step ${idx + 1}`, status: idx < 10 ? "done" : "pending", sortOrder: idx }),
    );
    const edges = Array.from({ length: 15 }, (_, idx) => ({ fromKey: `s${idx}`, toKey: `s${idx + 1}` }));
    const g = makeGraph(32, "Deep mobile chain", nodes, edges);
    const { container } = render(
      <ActiveTab
        work={activeWorkOf([g], [])}
        workers={[]}
        onOpenWorker={vi.fn()}
        onOpenAsk={vi.fn()}
      />,
    );
    const svg = container.querySelector<SVGSVGElement>(".work-minimap-svg")!;
    expect(svg).not.toBeNull();
    expect(svg.getAttribute("preserveAspectRatio")).not.toBe("none");
    expect(container.querySelectorAll("[data-overview-step]")).toHaveLength(16);
    vi.unstubAllGlobals();
  });

  it("clears pending uncached Worker navigation on <Activity mode='hidden'>, route change, and empty lookup across ActiveTab and CompletedTab", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const activeGraph = makeGraph(41, "Pending active", [
      makeNode({ key: "s1", title: "Step 101", status: "waiting", waitingFor: "pm", workerIds: [101], sortOrder: 0 }),
    ]);
    const completedItem: CompletedWorkItem = {
      kind: "graph",
      graphId: 42,
      title: "Pending completed",
      outcome: "done",
      finishedAt: Date.now(),
      prUrl: null,
      steps: [{ key: "c1", title: "Done 101", skipped: false, done: true, workerIds: [101] }],
      edges: [],
    };
    const completedDays = completedDaysOf([{ items: [completedItem], total: 1, next: null }]);
    const loaded101 = makeWorker({ conversationId: 1010, workerId: 101, title: "Loaded 101", ended: true });

    for (const surface of ["active", "completed"] as const) {
      {
        window.history.replaceState(null, "", "/#/c/1");
        const onOpenWorker = vi.fn();
        let resolveLookup!: () => void;
        const onNeedWorkers = vi.fn(() => new Promise<void>((r) => { resolveLookup = r; }));
        const renderTree = (mode: "visible" | "hidden", workers: readonly WorkerEntry[]) => (
          <QueryClientProvider client={qc}>
            <DeviceScope client={localClient} server={serverInfoFor("darwin")}>
              <Activity mode={mode}>
                {surface === "active" ? (
                  <ActiveTab
                    work={activeWorkOf([activeGraph], workers)}
                    workers={workers}
                    onOpenWorker={onOpenWorker}
                    onOpenAsk={vi.fn()}
                    onNeedWorkers={onNeedWorkers}
                  />
                ) : (
                  <CompletedTab
                    query={{ status: "ready", days: completedDays, total: 1, hasMore: false, loadingMore: false, error: null, loadMore: vi.fn(), retry: vi.fn() }}
                    workers={workers}
                    onOpenWorker={onOpenWorker}
                    onNeedWorkers={onNeedWorkers}
                  />
                )}
              </Activity>
            </DeviceScope>
          </QueryClientProvider>
        );
        const view = render(renderTree("visible", []));
        if (surface === "completed") {
          fireEvent.click(within(view.container).getByRole("button", { name: "Pending completed, done" }));
        }
        fireEvent.click(view.container.querySelector<HTMLElement>(surface === "completed" ? '[data-live-step="c1"] .work-live-card-main' : '[data-live-step="s1"] .work-live-card-main')!);
        expect(onNeedWorkers).toHaveBeenCalledWith([101]);

        view.rerender(renderTree("hidden", []));
        await act(async () => { resolveLookup(); });
        view.rerender(renderTree("visible", [loaded101]));
        expect(onOpenWorker, `${surface}: hidden Activity must not hijack on reopen`).not.toHaveBeenCalled();
        view.unmount();
      }

      {
        window.history.replaceState(null, "", "/#/c/1");
        const onOpenWorker = vi.fn();
        let resolveLookup!: () => void;
        const onNeedWorkers = vi.fn(() => new Promise<void>((r) => { resolveLookup = r; }));
        const renderTree = (workers: readonly WorkerEntry[]) => (
          <QueryClientProvider client={qc}>
            <DeviceScope client={localClient} server={serverInfoFor("darwin")}>
              {surface === "active" ? (
                <ActiveTab
                  work={activeWorkOf([activeGraph], workers)}
                  workers={workers}
                  onOpenWorker={onOpenWorker}
                  onOpenAsk={vi.fn()}
                  onNeedWorkers={onNeedWorkers}
                />
              ) : (
                <CompletedTab
                  query={{ status: "ready", days: completedDays, total: 1, hasMore: false, loadingMore: false, error: null, loadMore: vi.fn(), retry: vi.fn() }}
                  workers={workers}
                  onOpenWorker={onOpenWorker}
                  onNeedWorkers={onNeedWorkers}
                />
              )}
            </DeviceScope>
          </QueryClientProvider>
        );
        const view = render(renderTree([]));
        if (surface === "completed") {
          fireEvent.click(within(view.container).getByRole("button", { name: "Pending completed, done" }));
        }
        fireEvent.click(view.container.querySelector<HTMLElement>(surface === "completed" ? '[data-live-step="c1"] .work-live-card-main' : '[data-live-step="s1"] .work-live-card-main')!);
        window.history.pushState(null, "", "/#/w/2020");
        window.dispatchEvent(new HashChangeEvent("hashchange"));
        await act(async () => { resolveLookup(); });
        view.rerender(renderTree([loaded101]));
        expect(onOpenWorker, `${surface}: route change must cancel pending navigation`).not.toHaveBeenCalled();
        view.unmount();
      }

      {
        window.history.replaceState(null, "", "/#/c/1");
        const onOpenWorker = vi.fn();
        let resolveLookup!: () => void;
        const onNeedWorkers = vi.fn(() => new Promise<void>((r) => { resolveLookup = r; }));
        const renderTree = (workers: readonly WorkerEntry[]) => (
          <QueryClientProvider client={qc}>
            <DeviceScope client={localClient} server={serverInfoFor("darwin")}>
              {surface === "active" ? (
                <ActiveTab
                  work={activeWorkOf([activeGraph], workers)}
                  workers={workers}
                  onOpenWorker={onOpenWorker}
                  onOpenAsk={vi.fn()}
                  onNeedWorkers={onNeedWorkers}
                />
              ) : (
                <CompletedTab
                  query={{ status: "ready", days: completedDays, total: 1, hasMore: false, loadingMore: false, error: null, loadMore: vi.fn(), retry: vi.fn() }}
                  workers={workers}
                  onOpenWorker={onOpenWorker}
                  onNeedWorkers={onNeedWorkers}
                />
              )}
            </DeviceScope>
          </QueryClientProvider>
        );
        const view = render(renderTree([]));
        if (surface === "completed") {
          fireEvent.click(within(view.container).getByRole("button", { name: "Pending completed, done" }));
        }
        fireEvent.click(view.container.querySelector<HTMLElement>(surface === "completed" ? '[data-live-step="c1"] .work-live-card-main' : '[data-live-step="s1"] .work-live-card-main')!);
        await act(async () => { resolveLookup(); });
        view.rerender(renderTree([loaded101]));
        expect(onOpenWorker, `${surface}: unmatched lookup must clear pending state`).not.toHaveBeenCalled();
        view.unmount();
      }
    }
  });

  it("renders GateDecisionCard options with A/B letters and inline Recommended badge matching AskCard", () => {
    const node = makeNode({
      key: "gate",
      title: "Approve rollout",
      status: "waiting",
      waitingFor: "user",
      gateQuestion: "Ship to staging?",
      gateOptions: ["Ship now", "Hold for soak"],
      gateRecommended: "Ship now",
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <GateDecisionCard graphId={16} pmId={1} conversationId={1} node={node} client={localClient} />
      </QueryClientProvider>,
    );
    const optA = screen.getByRole("button", { name: /Ship now/ });
    const optB = screen.getByRole("button", { name: /Hold for soak/ });
    expect(within(optA).getByText("A")).toBeInTheDocument();
    expect(within(optB).getByText("B")).toBeInTheDocument();
    const rec = within(optA).getByText("Recommended");
    expect(rec.parentElement!.className).toContain("flex-wrap");
    expect(rec.previousElementSibling).toHaveTextContent("Ship now");
  });

  it("lists standalone Workers under Workers as 26px rows", () => {
    const onOpenWorker = vi.fn();
    const workers = [
      makeWorker({ conversationId: 10, workerId: 10, title: "Investigate readonly timeout", activity: "working" }),
    ];
    render(
      <ActiveTab
        work={activeWorkOf([], workers)}
        workers={workers}
        onOpenWorker={onOpenWorker}
        onOpenAsk={vi.fn()}
      />,
    );
    const section = screen.getByRole("region", { name: "Workers" });
    const row = within(section).getByRole("button", { name: "Investigate readonly timeout, running" });
    expect(row.className).toContain("h-8");
    fireEvent.click(row);
    expect(onOpenWorker).toHaveBeenCalledWith(10);
  });

  it("opens bound Workers in one click, prefetches missing bound workers, and jumps waiting-on-you steps to chat", () => {
    const onOpenWorker = vi.fn();
    const onOpenAsk = vi.fn();
    const onNeedWorkers = vi.fn();
    const cachedWorker = makeWorker({ conversationId: 501, workerId: 5, title: "Impl" });
    const g = makeGraph(
      1,
      "Pipeline",
      [
        makeNode({ key: "impl", title: "Implement", status: "running", activeWorkerId: 5, workerIds: [5], sortOrder: 0 }),
        makeNode({ key: "flag", title: "Confirm lease", status: "waiting", waitingFor: "pm", waitReason: "flagged", workerIds: [6], sortOrder: 1 }),
        makeNode({ key: "gate", title: "Choose strategy", status: "waiting", waitingFor: "user", gateAskMessageId: 88, sortOrder: 2 }),
        makeNode({ key: "ship", title: "Ship release", status: "pending", sortOrder: 3 }),
      ],
      [
        { fromKey: "impl", toKey: "flag" },
        { fromKey: "flag", toKey: "gate" },
        { fromKey: "gate", toKey: "ship" },
      ],
    );
    const { container, rerender } = render(
      <ActiveTab
        work={activeWorkOf([g], [cachedWorker])}
        workers={[cachedWorker]}
        asks={[makeMessage({ id: 88, meta: { needsUser: true } })]}
        onOpenWorker={onOpenWorker}
        onOpenAsk={onOpenAsk}
        onNeedWorkers={onNeedWorkers}
      />,
    );
    expect(onNeedWorkers).toHaveBeenCalledWith([6]);

    fireEvent.click(screen.getByRole("button", { name: "Implement, running" }));
    expect(onOpenWorker).toHaveBeenCalledExactlyOnceWith(501);
    expect(container.querySelector("[data-step-inspector]")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Choose strategy, waiting on you" }));
    expect(onOpenAsk).toHaveBeenCalledExactlyOnceWith(88);

    fireEvent.click(screen.getByRole("button", { name: "Ship release, not started" }));
    expect(onOpenWorker).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[data-decision-key]")).toBeNull();

    onNeedWorkers.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Confirm lease, flagged for PM" }));
    expect(onNeedWorkers).toHaveBeenCalledWith([6]);
    expect(onOpenWorker).toHaveBeenCalledTimes(1);

    const lateWorker = makeWorker({ conversationId: 602, workerId: 6, title: "Confirm lease", activity: "idle", tone: "flagged" });
    rerender(
      <ActiveTab
        work={activeWorkOf([g], [cachedWorker, lateWorker])}
        workers={[cachedWorker, lateWorker]}
        asks={[makeMessage({ id: 88, meta: { needsUser: true } })]}
        onOpenWorker={onOpenWorker}
        onOpenAsk={onOpenAsk}
        onNeedWorkers={onNeedWorkers}
      />,
    );
    expect(onOpenWorker).toHaveBeenLastCalledWith(602);
  });

  it("shows desktop hover details below the diagram in normal flow and spotlights causal links with solid opaque strokes", () => {
    const g = makeGraph(
      9,
      "Causal portal",
      [
        makeNode({ key: "a", title: "Step A", status: "done", workerIds: [2], sortOrder: 0 }),
        makeNode({
          key: "b",
          title: "Step B",
          status: "waiting",
          waitingFor: "pm",
          waitReason: "flagged",
          workerIds: [4],
          artifact: { summary: "Needs lease grace confirmation" },
          sortOrder: 1,
        }),
        makeNode({ key: "c", title: "Step C", status: "pending", sortOrder: 2 }),
        makeNode({ key: "side", title: "Unrelated branch", status: "running", sortOrder: 3 }),
        makeNode({ key: "side-tail", title: "Unrelated follow-up", status: "pending", sortOrder: 4 }),
      ],
      [
        { fromKey: "a", toKey: "b" },
        { fromKey: "b", toKey: "c" },
        { fromKey: "side", toKey: "side-tail" },
      ],
    );
    const { container } = render(
      <ActiveTab
        work={activeWorkOf([g], [])}
        workers={[]}
        onOpenWorker={vi.fn()}
        onOpenAsk={vi.fn()}
      />,
    );
    const sideEdge = container.querySelector('[data-edge-from="side"]');
    expect(sideEdge).toHaveAttribute("stroke", "var(--graph-edge)");
    const blockB = screen.getByRole("button", { name: "Step B, flagged for PM" });
    fireEvent.pointerEnter(blockB, { pointerType: "touch" });
    expect(document.body.querySelector("[data-overview-tooltip]")).toBeNull();

    fireEvent.pointerEnter(blockB, { pointerType: "mouse" });
    const tip = document.body.querySelector<HTMLElement>('[data-overview-tooltip="b"]')!;
    expect(tip).not.toBeNull();
    expect(tip.previousElementSibling).toBe(container.querySelector("[data-minimap-stage]"));
    expect(tip).toHaveTextContent("Step B");

    expect(container.querySelector('[data-overview-step="b"]')).toHaveAttribute("data-causal", "focus");
    expect(container.querySelector('[data-overview-step="a"]')).toHaveAttribute("data-causal", "path");
    expect(container.querySelector('[data-overview-step="c"]')).toHaveAttribute("data-causal", "path");
    expect(container.querySelector('[data-overview-step="side"]')).not.toHaveAttribute("data-dimmed");
    expect(container.querySelector('[data-overview-step="side"]')).not.toHaveAttribute("data-causal");
    expect(container.querySelector(".work-minimap-svg path[data-causal=path]")).toHaveAttribute("stroke", "var(--graph-edge-path)");
    expect(sideEdge).toHaveAttribute("stroke", "var(--graph-edge-context)");
    for (const edge of container.querySelectorAll(".work-minimap-svg path")) {
      expect(edge).not.toHaveAttribute("opacity");
      expect(edge).not.toHaveAttribute("data-dimmed");
    }

    fireEvent.pointerLeave(blockB);
    expect(sideEdge).toHaveAttribute("stroke", "var(--graph-edge)");
    expect(document.body.querySelector("[data-overview-tooltip]")).toBeNull();
  });

  it.each(["overview", "live card"])("inspects and activates the keyboard target with the pointer still over another %s", async (pointerSource) => {
    const user = userEvent.setup();
    const onOpenWorker = vi.fn();
    const graph = makeGraph(9, "Switch targets", [
      makeNode({ key: "a", title: "First step", status: "done", workerIds: [2], sortOrder: 0 }),
      makeNode({ key: "b", title: "Second step", status: "running", sortOrder: 1 }),
    ]);
    const { container } = render(
      <ActiveTab
        work={activeWorkOf([graph], [])}
        workers={[makeWorker({ conversationId: 201, workerId: 2, ended: true })]}
        onOpenWorker={onOpenWorker}
        onOpenAsk={vi.fn()}
      />,
    );
    const first = screen.getByRole("button", { name: "First step, done" });
    const second = screen.getByRole("button", { name: "Second step, running" });
    const hovered = pointerSource === "overview" ? second : container.querySelector('[data-live-step="b"]')!;
    act(() => screen.getByRole("button", { name: "More actions for Switch targets" }).focus());
    fireEvent.pointerEnter(hovered, { pointerType: "mouse" });
    expect(second).toHaveAttribute("data-causal", "focus");
    if (pointerSource === "overview") expect(screen.getByRole("tooltip")).toHaveTextContent("Second step");

    await user.tab();
    expect(first).toHaveFocus();
    expect(screen.getByRole("tooltip")).toHaveTextContent("First step");
    expect(first).toHaveAttribute("data-causal", "focus");
    expect(second).not.toHaveAttribute("data-causal", "focus");

    await user.keyboard("{Enter}");
    expect(onOpenWorker).toHaveBeenCalledExactlyOnceWith(201);
  });

  it("clamps OverviewTooltip horizontally inside a narrow right rail so it never overflows panel bounds", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse") }));
    const g = makeGraph(10, "Narrow panel tooltip", [
      makeNode({ key: "a", title: "Step A", status: "running", workerIds: [7], sortOrder: 0 }),
    ]);
    const { container } = render(
      <aside className="work-panel">
        <ActiveTab
          work={activeWorkOf([g], [])}
          workers={[]}
          onOpenWorker={vi.fn()}
          onOpenAsk={vi.fn()}
        />
      </aside>,
    );
    const panel = container.querySelector<HTMLElement>("aside.work-panel")!;
    const stage = container.querySelector<HTMLElement>("[data-minimap-stage]")!;
    vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(new DOMRect(600, 0, 250, 700));
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue(new DOMRect(610, 120, 230, 48));
    const block = container.querySelector<HTMLElement>('[data-overview-step="a"]')!;
    vi.spyOn(block, "getBoundingClientRect").mockReturnValue(new DOMRect(790, 130, 48, 16));

    fireEvent.pointerEnter(block, { pointerType: "mouse" });
    const tip = document.body.querySelector<HTMLElement>('[data-overview-tooltip="a"]')!;
    expect(tip).not.toBeNull();
    const left = Number.parseFloat(tip.style.left);
    expect(left).toBeGreaterThanOrEqual(610);
    expect(left).toBeLessThanOrEqual(850 - 10);
  });

  it("jumps straight to a live sandbox approval chat card without an inspector, and opens it under the graph when absent", () => {
    const onOpenAsk = vi.fn();
    const graph = makeGraph(7, "Desktop check", [makeNode({
      key: "inspect", title: "Inspect Calculator", status: "waiting", waitingFor: "user",
      gateAskMessageId: 99, gateAskPending: false,
      sandboxApproval: { id: 8, text: "Inspect Calculator in this run." },
    })]);
    const { container, rerender } = render(
      <ActiveTab
        work={activeWorkOf([graph], [])}
        workers={[]}
        asks={[
          makeMessage({ id: 99, meta: { needsUser: true } }),
          makeMessage({ id: 11, meta: { needsUser: true, sandboxApprovalRef: { approvalId: 8, workerId: 3 } } }),
        ]}
        onOpenWorker={vi.fn()}
        onOpenAsk={onOpenAsk}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Inspect Calculator, Waiting on you$/ }));
    expect(onOpenAsk).toHaveBeenCalledExactlyOnceWith(11);
    expect(container.querySelector("[data-decision-key]")).toBeNull();
    expect(container.querySelector("[data-step-inspector]")).toBeNull();

    rerender(
      <ActiveTab
        work={activeWorkOf([graph], [])}
        workers={[]}
        asks={[makeMessage({ id: 99, meta: { needsUser: true } })]}
        onOpenWorker={vi.fn()}
        onOpenAsk={onOpenAsk}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Inspect Calculator, Waiting on you$/ }));
    expect(onOpenAsk).toHaveBeenCalledOnce();
    expect(container.querySelector('[data-decision-key="inspect"]')).not.toBeNull();
  });

  it("places Side chats at the very top of Active above active graphs and standalone Workers", () => {
    const g = makeGraph(1, "Ship release", [makeNode({ key: "a", title: "Build", status: "running", sortOrder: 0 })]);
    const workers = [
      makeWorker({ conversationId: 201, workerId: 201, workerKind: "side_chat", title: "Check deploy timing", activity: "working" }),
      makeWorker({ conversationId: 202, workerId: 202, workerKind: "task", title: "Fix flaky test", activity: "working" }),
    ];
    const { container } = render(
      <ActiveTab
        work={activeWorkOf([g], workers)}
        workers={workers}
        onOpenWorker={vi.fn()}
        onOpenAsk={vi.fn()}
        onCloseSideChat={vi.fn()}
      />,
    );
    const sections = Array.from(container.querySelectorAll("section[aria-label]"), (el) => el.getAttribute("aria-label"));
    expect(sections).toEqual(["Side chats", "Task graphs", "Ship release", "Workers"]);
  });

  it("shows the empty state when nothing is running", () => {
    render(
      <ActiveTab
        work={activeWorkOf([], [])}
        workers={[]}
        onOpenWorker={vi.fn()}
        onOpenAsk={vi.fn()}
      />,
    );
    expect(screen.getByText("Nothing running")).toBeInTheDocument();
  });
});

describe("CompletedTab", () => {
  const localTs = (year: number, month: number, day: number, hour: number, minute: number) =>
    new Date(year, month - 1, day, hour, minute, 0, 0).getTime();

  const makeQuery = (overrides: Partial<CompletedWorkQuery> = {}): CompletedWorkQuery => ({
    days: [],
    total: 0,
    status: "ready",
    error: null,
    hasMore: false,
    loadingMore: false,
    loadMore: vi.fn(),
    retry: vi.fn(),
    ...overrides,
  });

  it("groups rows by day with a count per day", () => {
    const now = localTs(2026, 11, 25, 16, 0);
    const items: CompletedWorkItem[] = [
      { kind: "worker", conversationId: 1, workerId: 1, title: "Task A", outcome: "done", finishedAt: localTs(2026, 11, 25, 14, 52), prUrl: null },
      { kind: "worker", conversationId: 2, workerId: 2, title: "Task B", outcome: "done", finishedAt: localTs(2026, 11, 25, 11, 5), prUrl: null },
      { kind: "worker", conversationId: 3, workerId: 3, title: "Task C", outcome: "done", finishedAt: localTs(2026, 11, 24, 22, 47), prUrl: null },
    ];
    const days = completedDaysOf([{ items, total: 3, next: null }]);
    vi.useFakeTimers({ now, toFake: ["Date"] });
    render(<CompletedTab query={makeQuery({ days, total: 3 })} onOpenWorker={vi.fn()} />);
    vi.useRealTimers();

    expect(screen.getByText("Today")).toBeInTheDocument();
    expect(screen.getByText("Yesterday")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(screen.getByText("1")).toBeInTheDocument();
  });

  it("shows the PR label as a link without the finish time", () => {
    const items: CompletedWorkItem[] = [
      {
        kind: "worker",
        conversationId: 10,
        workerId: 10,
        title: "Daily review",
        outcome: "done",
        finishedAt: localTs(2026, 11, 25, 13, 40),
        prUrl: "https://github.com/org/repo/pull/438",
      },
    ];
    const days = completedDaysOf([{ items, total: 1, next: null }]);
    const onOpenWorker = vi.fn();
    render(<CompletedTab query={makeQuery({ days, total: 1 })} onOpenWorker={onOpenWorker} />);

    const link = screen.getByRole("link", { name: "#438" });
    expect(link).toHaveAttribute("href", "https://github.com/org/repo/pull/438");
    expect(screen.queryByText("13:40")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Daily review, done" }));
    expect(onOpenWorker).toHaveBeenCalledWith(10);
  });

  it("keeps the finish time on phone rows for Workers and side chats", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse") }));
    const items: CompletedWorkItem[] = [
      { kind: "worker", conversationId: 10, workerId: 10, title: "Daily review", outcome: "done", finishedAt: localTs(2026, 11, 25, 13, 40), prUrl: null },
      { kind: "worker", conversationId: 11, workerId: 11, workerKind: "side_chat", title: "Check deploy", outcome: "done", finishedAt: localTs(2026, 11, 25, 9, 5), prUrl: null },
    ];
    const days = completedDaysOf([{ items, total: 2, next: null }]);
    render(<CompletedTab query={makeQuery({ days, total: 2 })} onOpenWorker={vi.fn()} />);
    expect(screen.getByText("13:40")).toBeInTheDocument();
    expect(screen.getByText("09:05")).toBeInTheDocument();
  });

  it("expands a completed graph row into a read-only Overview mineral bar with hover tooltips and zero live cards", () => {
    const items: CompletedWorkItem[] = [
      {
        kind: "graph",
        graphId: 5,
        title: "Composer layout fix",
        outcome: "done",
        finishedAt: localTs(2026, 11, 25, 12, 18),
        prUrl: "https://github.com/org/repo/pull/436",
        steps: [
          { key: "s1", title: "Find hotspot", skipped: false, done: true },
          { key: "s2", title: "Implement and benchmark", skipped: false, done: true },
          { key: "s3", title: "Independent review", skipped: false, done: true },
        ],
        edges: [
          { fromKey: "s1", toKey: "s2" },
          { fromKey: "s2", toKey: "s3" },
        ],
      },
    ];
    const days = completedDaysOf([{ items, total: 1, next: null }]);
    const { container } = render(<CompletedTab query={makeQuery({ days, total: 1 })} onOpenWorker={vi.fn()} />);

    const trigger = screen.getByRole("button", { name: "Composer layout fix, done" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(container.querySelector('[data-overview-step="s1"]')).toBeNull();
    const disclosure = container.querySelector('[data-completed-key="graph:5"] [data-completed-disclosure]');
    expect(disclosure).not.toBeNull();
    expect(disclosure).not.toHaveClass("rotate-180");
    expect(screen.getByRole("link", { name: "#436" })).toHaveClass("work-completed-pr");

    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(disclosure).toHaveClass("rotate-180");
    const step1 = container.querySelector<HTMLElement>('[data-overview-step="s1"]')!;
    expect(step1).toHaveAttribute("aria-label", "Find hotspot, done");
    expect(container.querySelector('[data-overview-step="s2"]')).toHaveAttribute("aria-label", "Implement and benchmark, done");
    expect(container.querySelector('[data-overview-step="s3"]')).toHaveAttribute("aria-label", "Independent review, done");
    expect(container.querySelector("[data-minimap-bar]")).not.toBeNull();
    expect(container.querySelector("[data-live-list]")).toBeNull();

    fireEvent.pointerEnter(step1, { pointerType: "mouse" });
    expect(document.body.querySelector('[data-overview-tooltip="s1"]')).toHaveTextContent("Find hotspot");
    fireEvent.pointerLeave(step1);

    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(container.querySelector('[data-overview-step="s1"]')).toBeNull();
  });

  it("shows no Expand button on completed historical graphs and preserves skipped steps and worker entry", () => {
    const onOpenWorker = vi.fn();
    const items: CompletedWorkItem[] = [
      {
        kind: "graph",
        graphId: 55,
        title: "Historical rollout",
        outcome: "done",
        finishedAt: localTs(2026, 11, 25, 12, 18),
        prUrl: null,
        steps: [
          { key: "s1", title: "Audit", skipped: false, done: true, workerIds: [81, 82], summary: "Fixed on retry" },
          { key: "s2", title: "Legacy step", skipped: true, done: true },
        ],
        edges: [{ fromKey: "s1", toKey: "s2" }],
      },
    ];
    const days = completedDaysOf([{ items, total: 1, next: null }]);
    const w82 = makeWorker({ conversationId: 820, workerId: 82, title: "Audit retry", ended: true });
    render(
      <CompletedTab
        query={makeQuery({ days, total: 1 })}
        workers={[w82]}
        onOpenWorker={onOpenWorker}
      />,
    );

    expect(screen.queryByRole("button", { name: /^Expand / })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Historical rollout, done" }));
    expect(screen.getByRole("button", { name: "Legacy step, skipped" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Audit, done" }));
    expect(onOpenWorker).toHaveBeenCalledExactlyOnceWith(820);
  });

  it("greys out a cancelled row with the slashed ring", () => {
    const items: CompletedWorkItem[] = [
      {
        kind: "worker",
        conversationId: 20,
        workerId: 20,
        title: "Cancelled audit",
        outcome: "cancelled",
        finishedAt: localTs(2026, 11, 25, 15, 11),
        prUrl: null,
      },
    ];
    const days = completedDaysOf([{ items, total: 1, next: null }]);
    const { container } = render(<CompletedTab query={makeQuery({ days, total: 1 })} onOpenWorker={vi.fn()} />);

    const row = container.querySelector('[data-completed-key="worker:20"]')!;
    expect(row).toHaveAttribute("data-cancelled", "true");
    expect(row.querySelector('[data-status="cancelled"]')).not.toBeNull();
    expect(screen.getByText("Cancelled audit").className).toContain("work-completed-title-cancelled");
  });

  it("loads the next page at the end and stops after COMPLETED_WORK_MAX_PAGES", () => {
    const now = localTs(2026, 11, 25, 16, 0);
    const items: CompletedWorkItem[] = [
      { kind: "worker", conversationId: 1, workerId: 1, title: "Item 1", outcome: "done", finishedAt: now - 1000, prUrl: null },
    ];
    const days = completedDaysOf([{ items, total: COMPLETED_WORK_MAX_PAGES * COMPLETED_WORK_PAGE_SIZE, next: null }]);
    const loadMore = vi.fn();
    const { rerender } = render(
      <CompletedTab query={makeQuery({ days, total: 400, hasMore: true, loadMore })} onOpenWorker={vi.fn()} />,
    );
    expect(loadMore).toHaveBeenCalledTimes(1);

    loadMore.mockClear();
    rerender(<CompletedTab query={makeQuery({ days, total: 400, hasMore: false, loadMore })} onOpenWorker={vi.fn()} />);
    expect(loadMore).not.toHaveBeenCalled();
  });

  it("shows loading, empty, error with Retry, and an inline retry row for a failed next page", () => {
    const retry = vi.fn();
    const { rerender } = render(<CompletedTab query={makeQuery({ status: "loading", total: null })} onOpenWorker={vi.fn()} />);
    expect(screen.getByText("Loading…")).toBeInTheDocument();

    rerender(<CompletedTab query={makeQuery({ status: "ready", days: [] })} onOpenWorker={vi.fn()} />);
    expect(screen.getByText("Nothing completed yet")).toBeInTheDocument();

    rerender(<CompletedTab query={makeQuery({ status: "error", error: new Error("boom"), retry })} onOpenWorker={vi.fn()} />);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalledTimes(1);

    const now = localTs(2026, 11, 25, 16, 0);
    const days = completedDaysOf(
      [{ items: [{ kind: "worker", conversationId: 1, workerId: 1, title: "First page item", outcome: "done", finishedAt: now, prUrl: null }], total: 2, next: null }],
    );
    retry.mockClear();
    rerender(
      <CompletedTab
        query={makeQuery({ status: "ready", days, total: 2, error: new Error("next page failed"), hasMore: true, retry })}
        onOpenWorker={vi.fn()}
      />,
    );
    expect(screen.getByText("First page item")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });
});

describe("InfoTab", () => {
  const TEST_SERVER = serverInfoFor("darwin");
  const PM = makePm({ id: 3, name: "API Helper", pinnedAt: 500 });
  const PROJECT = makeProject({ id: 10, pmId: 3, conversationId: 30, name: "payments-api", setupCommand: "pnpm install" });
  const FOLDERS = [makeFolder({ id: 1, projectId: 10, path: "/Users/me/code/payments-api", isMain: true })];
  const PERSONA = makePersonaView({ pmId: 3, text: "Keep endpoints small.", memoryFileCount: 1, vendor: "claude", model: "sonnet", effort: "high" });

  function makeInfoClient(overrides: Partial<HubClient> = {}): HubClient {
    return {
      ...createClient(null),
      fetchPersona: vi.fn().mockResolvedValue(PERSONA),
      fetchCapabilities: vi.fn().mockResolvedValue(makeCapabilitiesView({ kind: "pm", pmId: 3 })),
      fetchMemoryTree: vi.fn().mockResolvedValue({
        items: [{ path: "notes.md", bytes: 120, isDir: false, updatedAt: 1 }],
        totalBytes: 120,
      }),
      ...overrides,
    };
  }

  function renderInfo(overrides: Partial<InfoTabProps> = {}, clientOverrides: Partial<HubClient> = {}) {
    const client = makeInfoClient(clientOverrides);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const props: InfoTabProps = {
      pm: PM,
      project: PROJECT,
      folders: FOLDERS,
      triggers: [],
      rev: 0,
      renewing: false,
      page: null,
      readOnly: false,
      onNavigate: vi.fn(),
      onArchived: vi.fn(),
      onTogglePin: vi.fn(),
      ...overrides,
    };
    const wrap = (next: InfoTabProps) => (
      <QueryClientProvider client={qc}>
        <DeviceScope client={client} server={TEST_SERVER}>
          <ModelCatalogProvider>
            <InfoTab {...next} />
          </ModelCatalogProvider>
        </DeviceScope>
      </QueryClientProvider>
    );
    const rendered = render(wrap(props));
    return {
      client,
      props,
      ...rendered,
      rerenderInfo: (next: Partial<InfoTabProps>) => rendered.rerender(wrap({ ...props, ...next })),
    };
  }

  it("omits the subtitle only for an exact match of the original names", async () => {
    const { container, rerenderInfo } = renderInfo({ project: { ...PROJECT, name: PM.name } });
    await screen.findByRole("button", { name: /^Model\b/ });
    expect(container.querySelector(".info-id p")).toBeNull();
    rerenderInfo({ project: { ...PROJECT, name: PM.name + " " } });
    expect(container.querySelector(".info-id p")).toHaveAttribute("title", PM.name + " ");
  });

  it("shows name, project, and the two row groups", async () => {
    const { client } = renderInfo();
    expect(screen.queryByRole("button", { name: "Change look" })).toBeNull();
    expect(screen.getByRole("heading", { name: "API Helper" })).toBeInTheDocument();
    expect(screen.getByText("payments-api")).toBeInTheDocument();

    const modelBtn = await screen.findByRole("button", { name: /^Model\b/ });
    expect(modelBtn).toHaveTextContent("Sonnet High");
    expect(screen.queryByRole("button", { name: /^Mode\b/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^Folders\b/ })).toHaveTextContent("payments-api");
    expect(screen.getByRole("button", { name: /^Triggers\b/ })).toHaveTextContent("0");
    expect(screen.getByRole("button", { name: /^Memory\b/ })).toHaveTextContent("21 B, 1 file");
    expect(screen.queryByRole("button", { name: /^Memory files\b/ })).toBeNull();
    expect(client.fetchMemoryTree).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /^Worktree setup\b/ })).toHaveTextContent("Configured");
    expect(screen.getByRole("button", { name: /^History\b/ })).toBeInTheDocument();
  });


  it("opens each row's existing editor with a back arrow", async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    const { rerenderInfo } = renderInfo({ onNavigate });
    await screen.findByRole("button", { name: /^Model\b/ });

    for (const [pattern, expected] of [
      [/^Model\b/, "model"],
      [/^Folders\b/, "folders"],
      [/^Triggers\b/, "triggers"],
      [/^Capabilities\b/, "capabilities"],
      [/^Memory\b/, "memory"],
      [/^Worker roles\b/, "roles"],
      [/^Environment\b/, "environment"],
      [/^Worktree setup\b/, "worktree"],
      [/^History\b/, "history"],
    ] as const) {
      await user.click(screen.getByRole("button", { name: pattern }));
      expect(onNavigate).toHaveBeenLastCalledWith(expected);
    }

    rerenderInfo({ page: "persona" });
    expect(await screen.findByRole("textbox", { name: "Memory" })).toBeInTheDocument();
  });

  async function confirmNewSession(user: ReturnType<typeof userEvent.setup>) {
    const opener = screen.getByRole("button", { name: "New session" });
    opener.focus();
    await user.keyboard("{Enter}");
    const dialog = screen.getByRole("dialog", { name: "Start a new session?" });
    within(dialog).getByRole("button", { name: "New session" }).focus();
    await user.keyboard("{Enter}");
    return opener;
  }

  it.each([false, true])("keeps focus during handoff and respects focus moved before failure (move=%s)", async (move) => {
    let reject!: (error: Error) => void;
    const postRenewSession = vi.fn<HubClient["postRenewSession"]>(() => new Promise((_, fail) => { reject = fail; }));
    const user = userEvent.setup();
    renderInfo({}, { postRenewSession });
    const opener = await confirmNewSession(user);
    expect(postRenewSession).toHaveBeenCalledTimes(1);
    expect(opener).toBeDisabled();
    const group = screen.getByRole("group", { name: "New session" });
    await waitFor(() => expect(group).toHaveFocus());
    const other = screen.getByRole("button", { name: "Archive" });
    if (move) {
      await user.tab();
      expect(other).toHaveFocus();
    }
    reject(new ApiError(503, { code: "unavailable", text: "Handoff unavailable", raw: "" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Handoff unavailable");
    expect(opener).toBeEnabled();
    expect(move ? other : opener).toHaveFocus();
  });

  it("retains focus when the handoff starts after the request succeeds", async () => {
    const { rerenderInfo } = renderInfo({}, { postRenewSession: async () => ({ handoverId: 30 }) });
    const opener = await confirmNewSession(userEvent.setup());
    await waitFor(() => expect(opener).toHaveFocus());
    rerenderInfo({ renewing: true });
    expect(opener).toBeDisabled();
    expect(screen.getByRole("group", { name: "New session" })).toHaveFocus();
    rerenderInfo({ renewing: false });
    expect(opener).toHaveFocus();
  });

  it("shows New session and a red Archive, and the archive status group for an archived PM", async () => {
    const { rerenderInfo } = renderInfo();
    await screen.findByRole("button", { name: /Model/ });
    expect(screen.getByRole("button", { name: "New session" })).toBeInTheDocument();
    const archiveBtn = screen.getByRole("button", { name: "Archive" });
    expect(archiveBtn).toHaveClass("info-action-danger");

    rerenderInfo({ pm: { ...PM, archivedAt: Date.now() - 10_000 } });
    expect(screen.queryByRole("button", { name: "New session" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Archive" })).toBeNull();
    expect(screen.getByRole("region", { name: "Archive status" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Restore" })).toBeInTheDocument();
  });

  it("handles unknown vendor names in History and disables editing when readOnly", async () => {
    const user = userEvent.setup();
    const futureVendor = "future-vendor" as AgentVendor;
    const persona = makePersonaView({
      pmId: 3,
      vendor: futureVendor,
      changes: [
        makePersonaChange({ id: 5, vendorAfter: futureVendor, textBefore: "Old rules", textAfter: "New rules", reason: "Shorten" }),
      ],
    });
    const { rerenderInfo } = renderInfo({ page: "history" }, { fetchPersona: vi.fn().mockResolvedValue(persona) });
    const history = await screen.findByRole("region", { name: "History" });
    await user.click(within(history).getByRole("button", { name: "View changes" }));
    expect(within(history).getByText("Old rules")).toBeInTheDocument();
    expect(within(history).getByText("New rules")).toBeInTheDocument();

    const capsSpy = vi.spyOn(localClient, "fetchCapabilities").mockResolvedValue(makeCapabilitiesView({ kind: "pm", pmId: 3 }));
    rerenderInfo({ page: "persona", readOnly: true });
    expect(await screen.findByRole("textbox", { name: "Memory" })).toBeDisabled();
    capsSpy.mockRestore();
  });

  it("keeps Info subpages and wide panel scroll/virtual bodies on the header keyline instead of a centered column", async () => {
    const { container } = renderInfo({ page: "triggers" });
    await screen.findByRole("region", { name: "Triggers" });
    const list = container.querySelector<HTMLElement>(".info-list");
    expect(list).not.toBeNull();
    expect(list).toHaveClass("w-full");
    expect(list).not.toHaveClass("mx-auto");
    expect(list).not.toHaveClass("max-w-160");

    const css = readFileSync("src/web/styles.css", "utf8");
    expect(css).not.toContain("--panel-col-max");
    expect(css).toMatch(/\.panel-col-pad,\s*\[data-panel-body="scroll"\]\s*\{\s*padding-inline:\s*var\(--panel-pad-x\);\s*\}/);
    expect(css).toMatch(/\.work-panel-scroll-virtual\s*\{[^}]*padding-inline:\s*calc\(var\(--panel-pad-x\) - var\(--row-bleed-x\)\);/);
    expect(css).toMatch(/:root\s*\{[^}]*--panel-pad-x:\s*1\.25rem;[^}]*--header-pad-start:\s*1\.25rem;/);
  });
});

describe("WorkerDetailHeader", () => {
  it("shows back, status icon, title, the ⋯ menu, and Close with no meta line", () => {
    const onBack = vi.fn();
    const onClose = vi.fn();
    const { container } = render(
      <WorkerDetailHeader
        title="Investigate readonly timeout"
        status="running"
        facts={{ model: "Opus 5.5 Max", duration: { startedAt: 0, endedAt: 12 * 60_000 }, branch: "hub/fix-timeout" }}
        onStop={vi.fn()}
        onEnd={vi.fn()}
        onBack={onBack}
        backLabel="Back to Lin"
        onClose={onClose}
      />,
    );
    expect(screen.getByRole("button", { name: "Back to Lin" })).toBeInTheDocument();
    expect(container.querySelector('[data-status="running"]')).not.toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "Investigate readonly timeout" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "More worker actions" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close work panel" })).toBeInTheDocument();
    expect(screen.queryByTestId("piece-meta")).toBeNull();
    expect(screen.queryByText("Opus 5.5 Max")).toBeNull();
    expect(screen.queryByText("hub/fix-timeout")).toBeNull();
  });

  it("lists model and effort, duration, branch, Stop, and End inside the ⋯ menu", async () => {
    const user = userEvent.setup();
    const onStop = vi.fn();
    const onEnd = vi.fn();
    render(
      <WorkerDetailHeader
        title="Investigate readonly timeout"
        status="waiting"
        facts={{ model: "GPT-6.2 Sol Extra high", duration: { startedAt: 0, endedAt: 4 * 60_000 }, branch: "hub/1002-timeout" }}
        onStop={onStop}
        onEnd={onEnd}
        onBack={vi.fn()}
        backLabel="Back"
        onClose={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "More worker actions" }));
    expect(await screen.findByText("GPT-6.2 Sol Extra high")).toBeInTheDocument();
    expect(screen.getByText("4m")).toBeInTheDocument();
    expect(screen.getByText("hub/1002-timeout")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Stop" }));
    expect(onStop).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "More worker actions" }));
    await user.click(await screen.findByRole("button", { name: "End" }));
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("hides Stop when nothing runs and End when the Worker already ended", async () => {
    const user = userEvent.setup();
    render(
      <WorkerDetailHeader
        title="Completed fix"
        status="done"
        facts={{ model: "Sonnet High", duration: { startedAt: 0, endedAt: 8 * 60_000 }, branch: null }}
        onStop={null}
        onEnd={null}
        onBack={vi.fn()}
        backLabel="Back"
        onClose={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "More worker actions" }));
    expect(await screen.findByText("Sonnet High")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(screen.queryByRole("button", { name: "End" })).toBeNull();
  });

  it.each([false, true])("shows the ended word as plain text on desktop when the Worker ended without a reportable result (side chat: %s)", (sideChat) => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
    const { container } = render(
      <WorkerDetailHeader
        title="Finished without a report"
        status="done"
        sideChat={sideChat}
        endedWithoutStep
        facts={{ model: null, duration: null, branch: null }}
        onStop={null}
        onEnd={null}
        onBack={vi.fn()}
        backLabel="Back"
        onClose={vi.fn()}
      />,
    );
    // (a) the word is visible on desktop
    const word = screen.getByText(sideChat ? "Side chat ended" : "Worker ended");
    expect(word.className).not.toContain("sr-only");
    // (b) no status marker or done attribute: the word is not a verified completion
    expect(container.querySelector("[data-work-status]")).toBeNull();
    expect(container.querySelector('[data-status="done"]')).toBeNull();
    // (c) no mark span holds the place of an icon
    expect(container.querySelector(".work-status-icon")).toBeNull();
  });

  it("draws the done mark only when the Worker has a verified done result", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
    const verified = { status: "ended", latestReport: { status: "done", reportedVerdict: null, reportedCommit: null } } as unknown as NonNullable<React.ContextType<typeof WorkerFacts>>;
    const header = (value: NonNullable<React.ContextType<typeof WorkerFacts>> | null) => (
      <WorkerFacts.Provider value={value}>
        <WorkerDetailHeader
          title="Finished"
          status="done"
          endedWithoutStep
          facts={{ model: null, duration: null, branch: null }}
          onStop={null}
          onEnd={null}
          onBack={vi.fn()}
          backLabel="Back"
          onClose={vi.fn()}
        />
      </WorkerFacts.Provider>
    );
    const withResult = render(header(verified));
    expect(withResult.container.querySelector('[data-work-status="done"]')).not.toBeNull();
    withResult.unmount();
    const withoutResult = render(header(null));
    expect(withoutResult.container.querySelector("[data-work-status]")).toBeNull();
    expect(withoutResult.container.querySelector(".work-status-icon")).toBeNull();
  });

  it("shows honest borderless solid pill and Isolation popover row only on Windows fallback, with zero change on macOS/Linux/Win+MXC", async () => {
    const user = userEvent.setup();
    const fallback = {
      mode: "fallback" as const,
      reason: "probe_failed" as const,
      label: "ProcessContainer unsupported",
      detail: "Win10 build 19045",
    };

    expect(readonlyFallbackNoticeOf(undefined, "worktree")).toBeNull();
    expect(readonlyFallbackNoticeOf(undefined, "main")).toBeNull();
    expect(readonlyFallbackNoticeOf(fallback, undefined)).toBeNull();

    const wtNotice = readonlyFallbackNoticeOf(fallback, "worktree")!;
    expect(wtNotice.pill).toBe("Worktree RO");
    expect(wtNotice.isolation).toBe("Worktree + tool guard");
    expect(wtNotice.title).toContain("ProcessContainer unsupported");
    expect(wtNotice.title).toContain("Win10 build 19045");

    const mainNotice = readonlyFallbackNoticeOf(fallback, "main")!;
    expect(mainNotice.pill).toBe("Tool-level RO");
    expect(mainNotice.isolation).toBe("Tool guard only");

    const { rerender } = render(
      <WorkerDetailHeader
        title="Audit code"
        status="running"
        facts={{ model: "GPT-6", duration: null, branch: null, readonly: true }}
        onStop={null}
        onEnd={null}
        onBack={vi.fn()}
        backLabel="Back"
        onClose={vi.fn()}
      />,
    );
    expect(screen.queryByText("Worktree RO")).toBeNull();
    expect(screen.queryByText("Tool-level RO")).toBeNull();
    await user.click(screen.getByRole("button", { name: "More worker actions" }));
    expect(await screen.findByText("Read-only")).toBeInTheDocument();
    expect(screen.queryByText("Isolation")).toBeNull();
    await user.keyboard("{Escape}");

    rerender(
      <WorkerDetailHeader
        title="Audit code"
        status="running"
        facts={{ model: "GPT-6", duration: null, branch: null, readonly: true, isolation: wtNotice }}
        onStop={null}
        onEnd={null}
        onBack={vi.fn()}
        backLabel="Back"
        onClose={vi.fn()}
      />,
    );
    const pill = screen.getByText("Worktree RO");
    expect(pill).toHaveAttribute("title", wtNotice.title);
    expect(pill.className).toContain("bg-warn");
    expect(pill.className).toContain("text-warn-foreground");
    expect(pill.className).not.toMatch(/border|bg-warn\//);

    await user.click(screen.getByRole("button", { name: "More worker actions" }));
    expect(await screen.findByText("Read-only")).toBeInTheDocument();
    expect(screen.getByText("Isolation")).toBeInTheDocument();
    const isoValue = screen.getByText("Worktree + tool guard");
    expect(isoValue).toHaveAttribute("title", wtNotice.title);
  });

  it("shows Tool-level RO pill in SideChatDraftPane header on Windows fallback and omits it otherwise", () => {
    const fallbackServer = {
      ...serverInfoFor("win32"),
      readonlySandbox: {
        mode: "fallback" as const,
        reason: "probe_failed" as const,
        label: "ProcessContainer unsupported",
      },
    };
    function DraftHost() {
      const drafts = useDraftStore<string>(false);
      const staging = useStagingStore<string>();
      const key = sideChatDraftKey("", 1);
      return (
        <SideChatDraftPane
          pmName="Alex"
          draft={drafts.of(key)}
          staging={staging.of(key)}
          layout="side"
          backLabel="Back"
          onBack={vi.fn()}
          onClose={vi.fn()}
          onSend={vi.fn()}
        />
      );
    }
    const { rerender } = render(
      <DeviceScope client={createClient(null)} server={serverInfoFor("darwin")}>
        <DraftHost />
      </DeviceScope>,
    );
    expect(screen.queryByText("Tool-level RO")).toBeNull();

    rerender(
      <DeviceScope client={createClient(null)} server={fallbackServer}>
        <DraftHost />
      </DeviceScope>,
    );
    const pill = screen.getByText("Tool-level RO");
    expect(pill).toHaveAttribute("title", expect.stringContaining("ProcessContainer unsupported"));
    expect(pill.className).toContain("bg-warn");
    expect(pill.className).toContain("text-warn-foreground");
  });
});

describe("WorkerReportText", () => {
  it("renders the summary, a bold question, and file chips with no field labels", () => {
    const raw = [
      "=== 汇报 ===",
      "状态: 有问题",
      "摘要: Failed handshake responses were cached for 10 minutes.",
      "测试: 14 passed",
      "偏离: 无",
      "文件: [repro.log](/tmp/repro.log)",
      "问题: Cache failed lookups for 60s or 5m?",
      "=== 汇报结束 ===",
    ].join("\n");
    const report = leanReportOf(raw)!;
    const message = makeMessage({
      id: 42,
      conversationId: 30,
      text: raw,
      meta: {
        files: [
          {
            id: "f1",
            name: "repro.log",
            href: "/tmp/repro.log",
            path: "/tmp/repro.log",
            mime: "text/plain",
            size: 128,
            status: "saved",
          },
        ],
      },
    });
    const { container } = render(
      <DeviceScope client={createClient(null)} server={serverInfoFor("darwin")}>
        <WorkerReportText report={report} message={message} />
      </DeviceScope>,
    );
    expect(screen.getByText(/Failed handshake responses were cached/)).toBeInTheDocument();
    const question = container.querySelector("[data-worker-report-question]")!;
    expect(question).toHaveTextContent("Cache failed lookups for 60s or 5m?");
    expect(question).toHaveClass("font-semibold");
    expect(screen.getByRole("button", { name: "repro.log" })).toHaveAttribute("data-file-chip");
    expect(container.textContent).not.toMatch(/摘要|问题|测试|Needs your call|Question|Files/);
    expect(container.querySelector("[data-worker-report-body]")).toBeNull();
  });

  const bodyReport = (summary: string, body: string): string =>
    [body, "", "=== 汇报 ===", "状态: 做完了", `摘要: ${summary}`, "=== 汇报结束 ==="].join("\n");

  function renderReport(message: ReturnType<typeof makeMessage>) {
    const tree = (m: typeof message) => (
      <DeviceScope client={createClient(null)} server={serverInfoFor("darwin")}>
        <WorkerReportText report={leanReportOf(m.text)!} message={m} />
      </DeviceScope>
    );
    const view = render(tree(message));
    return { ...view, rerenderWith: (next: typeof message) => view.rerender(tree(next)) };
  }

  it("keeps the body behind a collapsed Details toggle that expands into Markdown", async () => {
    const raw = bodyReport("Moved thresholds into vendor specs.", "Changed **three files**:\n\n- src/a.ts\n- src/b.ts");
    const { container } = renderReport(makeMessage({ id: 51, conversationId: 31, text: raw }));
    const toggle = screen.getByRole("button", { name: "Details" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(container.textContent).not.toContain("three files");
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(within(container.querySelector("[data-worker-report-body]")!).getByText("three files").tagName).toBe("STRONG");
    expect(screen.getByText("src/b.ts")).toBeInTheDocument();
  });

  it("hides Details when the body only repeats the summary", () => {
    const raw = bodyReport("Moved thresholds into vendor specs.", "Moved  thresholds into\nvendor specs.");
    const { container } = renderReport(makeMessage({ id: 52, conversationId: 31, text: raw }));
    expect(container.querySelector("[data-worker-report-body]")).toBeNull();
    expect(screen.queryByRole("button", { name: "Details" })).toBeNull();
  });

  it("collapses Details again when the same instance shows another conversation's report", async () => {
    const first = makeMessage({ id: 61, conversationId: 41, text: bodyReport("First summary.", "First body prose.") });
    const second = makeMessage({ id: 62, conversationId: 42, text: bodyReport("Second summary.", "Second body prose.") });
    const view = renderReport(first);
    await userEvent.click(screen.getByRole("button", { name: "Details" }));
    expect(screen.getByText("First body prose.")).toBeInTheDocument();
    view.rerenderWith(second);
    expect(screen.getByRole("button", { name: "Details" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Second body prose.")).toBeNull();
    view.rerenderWith(first);
    expect(screen.getByRole("button", { name: "Details" })).toHaveAttribute("aria-expanded", "false");
  });

  it("strips category prefixes via cleanWorkerTitle", () => {
    expect(cleanWorkerTitle("修复：Fix timeout")).toBe("Fix timeout");
    expect(cleanWorkerTitle("Fix timeout")).toBe("Fix timeout");
  });

  it("aligns the topology strip and row icons to the graph title without an inset or divider", () => {
    const css = readFileSync("src/web/styles.css", "utf8");
    expect(css).not.toMatch(/\.work-minimap-(?:bar|head)\s*\{/);
    expect(css).toMatch(/\.work-minimap-stage\s*\{[^}]*border-radius: var\(--radius-panel\);/);
    expect(css).toMatch(/\.work-live-list\s*\{[^}]*padding-top: 0\.25rem;/);
    expect(css).toMatch(/\.work-live-card-main\s*\{[^}]*padding: 0 0\.25rem 0 var\(--row-bleed-x\);/);
  });
});

describe("status-icon-sync DOM attributes", () => {
  it("emits data-worker-id, data-work-status, and data-worker-status-source across GraphCanvas, ActiveTab, the inline step card, WorkerDetailHeader, and CompletedTab so status-icon-sync collects real samples with zero drift", () => {
    const graph = makeGraph(41, "Release flow", [
      makeNode({ key: "build", title: "Build step", status: "waiting", waitingFor: "user", activeWorkerId: 302, workerIds: [301, 302], sortOrder: 0 }),
    ]);
    const workers: WorkerEntry[] = [
      makeWorker({ conversationId: 1301, workerId: 301, title: "Earlier build", ended: true, activity: "idle", tone: "success" }),
      makeWorker({ conversationId: 1302, workerId: 302, title: "Active build", ended: false, activity: "idle", tone: "flagged" }),
      makeWorker({ conversationId: 1401, workerId: 401, title: "Standalone audit", ended: false, activity: "working", tone: "neutral" }),
    ];
    const completedItems: CompletedWorkItem[] = [
      { kind: "worker", conversationId: 1501, workerId: 501, title: "Finished task", outcome: "done", finishedAt: Date.UTC(2026, 10, 25, 16, 0), prUrl: null },
    ];
    const completedQuery: CompletedWorkQuery = {
      status: "ready",
      days: completedDaysOf([{ items: completedItems, total: 1, next: null }]),
      total: 1,
      hasMore: false,
      loadingMore: false,
      error: null,
      loadMore: vi.fn(),
      retry: vi.fn(),
    };
    const work = activeWorkOf([graph], workers);
    const qc = new QueryClient();
    const { container } = render(
      <QueryClientProvider client={qc}>
        <DeviceScope client={createClient(null)} server={serverInfoFor("darwin")}>
          <div>
            <ActiveTab work={work} workers={workers} onOpenWorker={vi.fn()} onOpenAsk={vi.fn()} />
            <WorkerDetailHeader
              workerId={302}
              title="Active build"
              status="waiting"
              facts={{ model: null, duration: null, branch: null }}
              onStop={null}
              onEnd={null}
              onBack={vi.fn()}
              backLabel="Back"
            />
            <CompletedTab query={completedQuery} onOpenWorker={vi.fn()} />
          </div>
        </DeviceScope>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Build step, Waiting on you$/ }));

    const samples: StatusSyncSample[] = [];
    for (const el of container.querySelectorAll("[data-work-status][data-worker-id], .work-status-icon[data-status]")) {
      const status = el.getAttribute("data-work-status") ?? el.getAttribute("data-status");
      const host = el.closest("[data-worker-id]");
      const workerId = el.getAttribute("data-worker-id") ?? host?.getAttribute("data-worker-id");
      if (!status || !workerId) continue;
      const source =
        el.getAttribute("data-worker-status-source") ??
        host?.getAttribute("data-worker-status-source") ??
        (el.closest("header") !== null ? "header" : "card");
      samples.push({ workerId, source, status, label: el.tagName.toLowerCase(), rect: { x: 0, y: 0, w: 16, h: 16 } });
    }

    expect(samples.map((s) => `${s.workerId}:${s.source}:${s.status}`)).toEqual(
      expect.arrayContaining([
        "302:card:waiting",
        "401:row:running",
        "302:user-action:waiting",
        "302:header:waiting",
        "501:completed-row:done",
      ]),
    );
    expect(statusIconSyncHits(samples)).toEqual([]);
  });
});
