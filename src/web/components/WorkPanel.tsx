import { useMutation } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type * as React from "react";
import type { ConversationId, Message, MessageId, PmId, TaskGraph, TaskGraphId, TaskNodeKey } from "../../shared/index.ts";
import type { SlimeLook } from "../../shared/slimes.ts";
import { useHubQueryClient } from "../query-client.ts";
import { boundWorkerIdsOf, workersByWorkerId, type WorkerEntry } from "../selectors.ts";
import { Button } from "../ui/button.tsx";
import { PanelHeader } from "../ui/panel.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs.tsx";
import { useCompletedWork } from "../useCompletedWork.ts";
import type { NeedWorkersFn } from "../usePendingWorkerNavigation.ts";
import { activeWorkOf, type WorkPanelTab } from "../work-panel-model.ts";
import { errorText } from "../format.ts";
import { useClient } from "../device-scope.tsx";
import { ActiveTab } from "./ActiveTab.tsx";
import { Avatar } from "./Avatar.tsx";
import { CompletedTab } from "./CompletedTab.tsx";
import { TaskGraphExpandedPane } from "./TaskGraphExpandedPane.tsx";

export interface WorkPanelHeaderProps {
  activeCount: number;
  /** null hides the count while the first Completed page loads. */
  completedCount: number | null;
  onClose: () => void;
  /** Shown on phone full-page panels in place of Close. */
  onBack?: () => void;
  backLabel?: string;
}

export function WorkPanelHeader({
  activeCount,
  completedCount,
  onClose,
  onBack,
  backLabel = "Back",
}: WorkPanelHeaderProps): React.ReactElement {
  return (
    <PanelHeader
      variant="tabs"
      onClose={onClose}
      onBack={onBack}
      backLabel={backLabel}
      leading={
        <TabsList aria-label="Work panel tabs" className="flex h-full items-stretch gap-5">
          <TabsTrigger value="active" aria-label={`Active ${activeCount}`} className="work-panel-tab touch-target">
            <span>Active</span>
            <span className="work-panel-tab-count tabular-nums">{activeCount}</span>
          </TabsTrigger>
          <TabsTrigger value="completed" aria-label={completedCount === null ? "Completed" : `Completed ${completedCount}`} className="work-panel-tab touch-target">
            <span>Completed</span>
            {completedCount !== null && <span className="work-panel-tab-count tabular-nums">{completedCount}</span>}
          </TabsTrigger>
          <TabsTrigger value="info" className="work-panel-tab touch-target">
            <span>Info</span>
          </TabsTrigger>
        </TabsList>
      }
    />
  );
}

export interface WorkPanelDetailHeaderProps {
  title: React.ReactNode;
  closeLabel?: string;
  backLabel: string;
  onBack?: () => void;
  /** Omitted on full-screen phone pages where Back is the sole exit. */
  onClose?: () => void;
  /** Extra controls before Close, such as the Worker `⋯` menu. */
  actions?: React.ReactNode;
}

export function WorkPanelDetailHeader({
  title,
  backLabel,
  onBack,
  onClose,
  actions,
  closeLabel = "Close work panel",
}: WorkPanelDetailHeaderProps): React.ReactElement {
  return (
    <PanelHeader
      variant="detail"
      title={title}
      backLabel={backLabel}
      onBack={onBack}
      onClose={onClose}
      closeLabel={closeLabel}
      actions={actions}
    />
  );
}

export interface WorkPanelProps {
  layout: "side" | "sheet" | "page";
  label: string;
  header: React.ReactNode;
  children: React.ReactNode;
  tabs?: { value: WorkPanelTab; onSelect: (tab: WorkPanelTab) => void };
}

export function WorkPanel({ layout, label, header, children, tabs }: WorkPanelProps): React.ReactElement {
  const panel = (
    <aside
      aria-label={label}
      data-layout={layout}
      className="work-panel flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background text-foreground"
    >
      {header}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{children}</div>
    </aside>
  );
  return tabs === undefined ? panel : (
    <Tabs asChild value={tabs.value} onValueChange={(value) => {
      if (value === "active" || value === "completed" || value === "info") tabs.onSelect(value);
    }}>
      {panel}
    </Tabs>
  );
}

export function WorkPanelToggle({
  open,
  attention,
  look,
  onToggle,
}: {
  open: boolean;
  attention: boolean;
  look: SlimeLook;
  onToggle: () => void;
}): React.ReactElement {
  const label = open ? "Hide work panel" : attention ? "Show work panel (needs you)" : "Show work panel";
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={label}
      aria-expanded={open}
      title={label}
      onClick={onToggle}
      className="relative shrink-0"
    >
      <Avatar look={look} size={24} neutral />
      {attention && !open && (
        <span
          aria-hidden="true"
          data-testid="work-panel-attention"
          className="absolute top-1 right-1 size-2 rounded-full bg-status-active shadow-[0_0_0_2px_var(--background)]"
        />
      )}
    </Button>
  );
}

export function WorkPanelTabsSheet({
  layout,
  tab,
  pmId,
  routeKey,
  graphs,
  workers,
  asks,
  onSelectTab,
  onClose,
  onBack,
  backLabel,
  onOpenWorker,
  onOpenGraphWorker,
  onOpenAsk,
  onNeedWorkers,
  onExpand,
  onExpandedGraphChange,
  resetExpandedNonce,
  subscribeTaskGraphs,
  readOnly,
  info,
}: {
  layout: "side" | "sheet" | "page";
  tab: WorkPanelTab;
  pmId: PmId | null;
  routeKey?: string;
  graphs: readonly TaskGraph[];
  workers: readonly WorkerEntry[];
  asks?: readonly Message[];
  onSelectTab: (tab: WorkPanelTab) => void;
  onClose: () => void;
  onBack?: () => void;
  backLabel?: string;
  onOpenWorker: (id: ConversationId) => void;
  onOpenGraphWorker?: (id: ConversationId) => void;
  onOpenAsk: (id: MessageId) => void;
  onNeedWorkers: NeedWorkersFn;
  onExpand?: () => void;
  onExpandedGraphChange?: (expanded: boolean) => void;
  resetExpandedNonce?: number;
  subscribeTaskGraphs: (listener: (graph: TaskGraph) => void) => () => void;
  readOnly?: boolean;
  info?: { label: string; body: React.ReactNode; detailHeader?: React.ReactNode } | undefined;
}): React.ReactElement {
  const client = useClient();
  const qc = useHubQueryClient();
  const [closing, setClosing] = useState<ReadonlySet<number>>(new Set());
  const [closeError, setCloseError] = useState("");
  const skipInFlightRef = useRef(false);
  const skipMutation = useMutation(
    {
      mutationFn: async (vars: { graphId: TaskGraphId; key: TaskNodeKey }) => {
        await client.postTaskGraphSkip(vars.graphId, vars.key);
      },
      onMutate: () => setCloseError(""),
      onError: (cause) => setCloseError(errorText(cause).text),
      onSettled: () => {
        skipInFlightRef.current = false;
      },
    },
    qc,
  );
  const { mutate: skipStep, isPending: skipPending } = skipMutation;
  const handleSkipStep = useCallback(
    (graphId: TaskGraphId, key: TaskNodeKey) => {
      if (skipInFlightRef.current) return;
      skipInFlightRef.current = true;
      skipStep({ graphId, key });
    },
    [skipStep],
  );
  const closeSideChat = useCallback(async (id: number) => {
    setClosing(ids => new Set(ids).add(id));
    setCloseError("");
    try {
      await client.postEndWorker(id);
    } catch (cause) {
      setCloseError(errorText(cause).text);
    } finally {
      setClosing(ids => {
        const next = new Set(ids);
        next.delete(id);
        return next;
      });
    }
  }, [client]);
  const activeWork = useMemo(() => activeWorkOf(graphs, workers), [graphs, workers]);
  const completedQuery = useCompletedWork(pmId, info?.detailHeader === undefined);
  const openGraphWorker = onOpenGraphWorker ?? onOpenWorker;
  const [expanded, setExpanded] = useState<{
    id: TaskGraphId;
    title: string;
    terminal: TaskGraph | null;
    sourceTab: "active" | "completed";
    stepKey?: TaskNodeKey;
  } | null>(null);
  const expandGraph = useCallback((graph: TaskGraph, stepKey?: TaskNodeKey) => {
    onExpand?.();
    setExpanded({
      id: graph.id,
      title: graph.title,
      terminal: graph.status === "active" ? null : graph,
      sourceTab: tab === "completed" ? "completed" : "active",
      ...(stepKey !== undefined ? { stepKey } : {}),
    });
  }, [onExpand, tab]);
  const returnToTabs = useCallback(() => setExpanded(null), []);
  useEffect(() => {
    if (expanded !== null && tab !== expanded.sourceTab) setExpanded(null);
  }, [tab, expanded]);
  useEffect(() => {
    if (resetExpandedNonce !== undefined && resetExpandedNonce > 0) setExpanded(null);
  }, [resetExpandedNonce]);
  useEffect(() => {
    onExpandedGraphChange?.(expanded !== null);
  }, [expanded, onExpandedGraphChange]);
  useEffect(() => () => {
    onExpandedGraphChange?.(false);
  }, [onExpandedGraphChange]);
  useEffect(() => subscribeTaskGraphs((graph) => {
    setExpanded((current) => current?.id === graph.id
      ? { ...current, terminal: graph.status === "active" ? null : graph }
      : current);
  }), [subscribeTaskGraphs]);
  const expandedGraph = expanded === null ? null : graphs.find((g) => g.id === expanded.id) ?? expanded.terminal;
  const dismissedGraph = expandedGraph === null ? expanded : null;
  const outcome = dismissedGraph === null ? undefined : completedQuery.days
    .flatMap((day) => day.items)
    .find((item) => item.kind === "graph" && item.graphId === dismissedGraph.id)?.outcome;
  useEffect(() => {
    if (expandedGraph === null) return;
    const have = workersByWorkerId(workers);
    const missing = [...boundWorkerIdsOf([expandedGraph])].filter((id) => !have.has(id));
    if (missing.length > 0) void onNeedWorkers(missing);
  }, [expandedGraph, workers, onNeedWorkers]);

  if (expanded !== null) {
    return (
      <TaskGraphExpandedPane
        layout={layout}
        graph={expandedGraph}
        workers={workers}
        {...(asks !== undefined ? { asks } : {})}
        initialStepKey={expanded.stepKey}
        terminal={dismissedGraph === null ? undefined : { title: dismissedGraph.title, outcome }}
        {...(routeKey !== undefined ? { routeKey } : {})}
        onReturn={returnToTabs}
        onOpenWorker={openGraphWorker}
        onOpenAsk={onOpenAsk}
        onNeedWorkers={onNeedWorkers}
        {...(readOnly !== undefined ? { readOnly } : {})}
      />
    );
  }

  const infoDetail = info?.detailHeader !== undefined;
  const header = info?.detailHeader ?? (
    <WorkPanelHeader
      activeCount={activeWork.count}
      completedCount={completedQuery.total}
      onClose={onClose}
      {...(onBack !== undefined ? { onBack } : {})}
      {...(backLabel !== undefined ? { backLabel } : {})}
    />
  );

  return (
    <WorkPanel
      layout={layout}
      label={info?.label ?? "Work panel"}
      header={header}
      tabs={{ value: tab, onSelect: onSelectTab }}
    >
      <TabsContent value="active" className="min-h-0 flex-1 flex-col data-[state=active]:flex">
        {closeError && <div role="alert" className="px-[var(--panel-pad-x)] py-2 type-row text-danger">{closeError}</div>}
        <ActiveTab
          onCloseSideChat={readOnly ? undefined : closeSideChat}
          closingSideChatIds={closing}
          onSkipStep={readOnly ? undefined : handleSkipStep}
          skipDisabled={skipPending}
          work={activeWork}
          workers={workers}
          {...(asks !== undefined ? { asks } : {})}
          {...(routeKey !== undefined ? { routeKey } : {})}
          onOpenWorker={onOpenWorker}
          onOpenGraphWorker={openGraphWorker}
          onOpenAsk={onOpenAsk}
          onExpandGraph={expandGraph}
          onNeedWorkers={onNeedWorkers}
        />
      </TabsContent>
      <TabsContent value="completed" className="min-h-0 flex-1 flex-col data-[state=active]:flex">
        <CompletedTab
          query={completedQuery}
          workers={workers}
          {...(routeKey !== undefined ? { routeKey } : {})}
          onOpenWorker={onOpenWorker}
          onOpenGraphWorker={openGraphWorker}
          onExpandGraph={expandGraph}
          onNeedWorkers={onNeedWorkers}
        />
      </TabsContent>
      <TabsContent
        value="info"
        className="min-h-0 flex-1 flex-col data-[state=active]:flex"
        {...(infoDetail && { role: "presentation", "aria-labelledby": undefined, tabIndex: undefined })}
      >
        {info?.body}
      </TabsContent>
    </WorkPanel>
  );
}
