import { HEADER_TOOL_CLASS } from "../limits.ts";
import { PanelLeftOpen } from "../ui/icons.ts";
import { useMutation } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useState } from "react";
import type * as React from "react";
import type { ConversationId, Message, MessageId, PmId, TaskGraph, TaskGraphId, TaskNodeKey } from "../../shared/index.ts";
import { useHubQueryClient } from "../query-client.ts";
import type { WorkerEntry } from "../selectors.ts";
import { Button } from "../ui/button.tsx";
import { PanelHeader } from "../ui/panel.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs.tsx";
import { useCompletedWork } from "../useCompletedWork.ts";
import type { NeedWorkersFn } from "../usePendingWorkerNavigation.ts";
import type { WorkWaiting } from "../work-overview-model.ts";
import { activeWorkOf, type WorkPanelTab } from "../work-panel-model.ts";
import { errorText } from "../format.ts";
import { useClient } from "../device-scope.tsx";
import { ActiveTab } from "./ActiveTab.tsx";
import { CompletedTab } from "./CompletedTab.tsx";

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
        <TabsList aria-label="Work panel tabs" className="flex h-full items-center gap-1">
          <TabsTrigger value="active" aria-label={`Active ${activeCount}`} className="work-panel-tab touch-target">
            <span className="work-panel-tab-label">
              <span>Active</span>
              <span className="work-panel-tab-count tabular-nums">{activeCount}</span>
            </span>
          </TabsTrigger>
          <TabsTrigger value="completed" aria-label={completedCount === null ? "Completed" : `Completed ${completedCount}`} className="work-panel-tab touch-target">
            <span className="work-panel-tab-label">
              <span>Completed</span>
              {completedCount !== null && <span className="work-panel-tab-count tabular-nums">{completedCount}</span>}
            </span>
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
  onToggle,
}: {
  open: boolean;
  attention: boolean;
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
      className={`relative ${HEADER_TOOL_CLASS}`}
    >
      <PanelLeftOpen aria-hidden="true" />
      {attention && !open && (
        <span
          aria-hidden="true"
          data-testid="work-panel-attention"
          className="absolute top-1 right-1 size-2 rounded-full bg-status-active in-[[data-shell=desktop]]:bg-attention shadow-[0_0_0_2px_var(--background)]"
        />
      )}
    </Button>
  );
}

/** Skips a task step once at a time; failures land in `setError`, which is cleared when a new skip starts. */
export function useSkipStep(setError: (message: string) => void): {
  skip: (graphId: TaskGraphId, key: TaskNodeKey) => void;
  pending: boolean;
} {
  const client = useClient();
  const qc = useHubQueryClient();
  const inFlightRef = useRef(false);
  const { mutate, isPending } = useMutation(
    {
      mutationFn: async (vars: { graphId: TaskGraphId; key: TaskNodeKey }) => {
        await client.postTaskGraphSkip(vars.graphId, vars.key);
      },
      onMutate: () => setError(""),
      onError: (cause) => setError(errorText(cause).text),
      onSettled: () => {
        inFlightRef.current = false;
      },
    },
    qc,
  );
  const skip = useCallback(
    (graphId: TaskGraphId, key: TaskNodeKey) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      mutate({ graphId, key });
    },
    [mutate],
  );
  return { skip, pending: isPending };
}

export function WorkPanelTabsSheet({
  layout,
  tab,
  pmId,
  routeKey,
  graphs,
  workers,
  asks,
  waiting,
  onSelectTab,
  onClose,
  onBack,
  backLabel,
  onOpenWorker,
  onOpenGraphWorker,
  onOpenAsk,
  onOpenRouter,
  onNeedWorkers,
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
  waiting?: WorkWaiting;
  onSelectTab: (tab: WorkPanelTab) => void;
  onClose: () => void;
  onBack?: () => void;
  backLabel?: string;
  onOpenWorker: (id: ConversationId) => void;
  onOpenGraphWorker?: (id: ConversationId) => void;
  onOpenAsk: (id: MessageId) => void;
  onOpenRouter?: (card: string) => void;
  onNeedWorkers: NeedWorkersFn;
  readOnly?: boolean;
  info?: { label: string; body: React.ReactNode; detailHeader?: React.ReactNode } | undefined;
}): React.ReactElement {
  const client = useClient();
  const [closing, setClosing] = useState<ReadonlySet<number>>(new Set());
  const [closeError, setCloseError] = useState("");
  const { skip: handleSkipStep, pending: skipPending } = useSkipStep(setCloseError);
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
        {closeError && <div role="alert" className="panel-col-pad py-2 type-row text-danger">{closeError}</div>}
        <ActiveTab
          onCloseSideChat={readOnly ? undefined : closeSideChat}
          closingSideChatIds={closing}
          onSkipStep={readOnly ? undefined : handleSkipStep}
          skipDisabled={skipPending}
          work={activeWork}
          workers={workers}
          {...(asks !== undefined ? { asks } : {})}
          waiting={waiting}
          onOpenRouter={onOpenRouter}
          {...(routeKey !== undefined ? { routeKey } : {})}
          onOpenWorker={onOpenWorker}
          onOpenGraphWorker={openGraphWorker}
          onOpenAsk={onOpenAsk}
          onNeedWorkers={onNeedWorkers}
          readOnly={readOnly === true}
        />
      </TabsContent>
      <TabsContent value="completed" className="min-h-0 flex-1 flex-col data-[state=active]:flex">
        <CompletedTab
          query={completedQuery}
          workers={workers}
          {...(routeKey !== undefined ? { routeKey } : {})}
          onOpenWorker={onOpenWorker}
          onOpenGraphWorker={openGraphWorker}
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
