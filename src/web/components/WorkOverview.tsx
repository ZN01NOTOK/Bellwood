import { useWorkAccess } from "../work-visit.ts";
import { useWorkAnchor } from "../useWorkAnchor.ts";
import { CompletedRecords, type DesktopProps } from "./WorkRecords.tsx";
import { useWorkPage } from "../useWorkPage.ts";
import { DesktopWork } from "./DesktopWork.tsx";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import type * as React from "react";
import type { ConversationId, MessageId, PmId, TaskGraph, TaskGraphId, TaskNodeKey, WorkerId } from "../../shared/index.ts";
import { errorLine, errorText, errorTitle } from "../format.ts";
import { RECENT_WORK_ROWS } from "../limits.ts";
import { boundWorkerIdsOf, workersByWorkerId, type WorkerEntry } from "../selectors.ts";
import { Button } from "../ui/button.tsx";
import { PanelBody, PanelHeader, PanelSection, PanelSectionHeader, PanelState } from "../ui/panel.tsx";
import { useCompletedWork, type CompletedWorkQuery } from "../useCompletedWork.ts";
import type { usePendingCards } from "../usePendingCards.ts";
import { usePendingWorkerNavigation, type NeedWorkersFn } from "../usePendingWorkerNavigation.ts";
import { completedKeyOf } from "../work-panel-model.ts";
import { decisionsOf, recentEntriesOf, workItemsOf, type DecisionItem, type WorkItem } from "../work-overview-model.ts";
import { CompletedGroupRow, CompletedItemRow, CompletedTab } from "./CompletedTab.tsx";
import { resolveBoundWorker } from "./GateDecisionCard.tsx";
import { useGraphStepActivation } from "./GraphCard.tsx";
import { DecisionRow, GraphRow, GroupRow, WorkerRow } from "./WorkOverviewRows.tsx";
import { useSkipStep, WorkPanel } from "./WorkPanel.tsx";

export interface WorkOverviewProps {
  layout: "side" | "sheet";
  pmId: PmId | null;
  routeKey?: string;
  graphs: readonly TaskGraph[];
  workers: readonly WorkerEntry[];
  pendingCards: ReturnType<typeof usePendingCards>;
  readOnly: boolean;
  onClose: () => void;
  onOpenWorker: (id: ConversationId) => void;
  onOpenGraphWorker?: (id: ConversationId) => void;
  onOpenAsk: (id: MessageId) => void;
  onNeedWorkers: NeedWorkersFn;
}

/** The desktop work panel: one list of what needs the user, live work, and recent deliveries, with full history one level down. */
export function WorkOverview(props: WorkOverviewProps): React.ReactElement {
  const access = useWorkAccess();
  if (access && access.pmId === props.pmId) return <DesktopWork key={access.pageId} access={access} {...props}>
    <Home access={access} {...props} />
  </DesktopWork>;
  return <LegacyWork {...props} />;
}

function Home(props: DesktopProps) {
  const list = useWorkPage(props.access, { window: "recent", limit: RECENT_WORK_ROWS });
  const history = () => props.access.open({ view: "history" });
  return <OverviewBody {...props} completed={null} onViewHistory={history} ready={!!list.first || list.failed} recentSlot={
    <PanelSection density="lg" aria-label="Recent">
      {!!list.first?.items.length && <PanelSectionHeader label="Recent" />}
      <CompletedRecords list={list} props={props} recent />
      <div data-work-row="history"><Button variant="ghost" size="sm" disabled={!props.access.online} className="work-history-link" onClick={history}>View all history</Button></div>
    </PanelSection>} />;
}

function LegacyWork(props: WorkOverviewProps) {
  const { layout, pmId } = props;
  const workers = useMemo(() => props.workers.map(w => w.taskGroup ? { ...w, taskGroup: undefined } : w), [props.workers]);
  const [view, setView] = useState<"overview" | "history">("overview");
  const onClose = () => {
    setView("overview");
    props.onClose();
  };
  const completed = useCompletedWork(pmId, true);
  const viewHistory = useCallback(() => setView("history"), []);
  const history = view === "history";
  const header = history ? (
    <PanelHeader
      variant="detail"
      title={<h2 className="type-panel-title truncate text-foreground">History</h2>}
      backLabel="Back to work"
      onBack={() => setView("overview")}
      onClose={onClose}
    />
  ) : (
    <PanelHeader variant="detail" title={<h2 className="type-panel-title truncate text-foreground">Work</h2>} onClose={onClose} />
  );
  return (
    <WorkPanel layout={layout} label="Work panel" header={header}>
      {history ? (
        <CompletedTab
          query={completed}
          workers={workers}
          {...(props.routeKey !== undefined ? { routeKey: props.routeKey } : {})}
          onOpenWorker={props.onOpenWorker}
          {...(props.onOpenGraphWorker !== undefined ? { onOpenGraphWorker: props.onOpenGraphWorker } : {})}
          onNeedWorkers={props.onNeedWorkers}
        />
      ) : (
        <OverviewBody
          graphs={props.graphs}
          workers={workers}
          pendingCards={props.pendingCards}
          readOnly={props.readOnly}
          {...(props.routeKey !== undefined ? { routeKey: props.routeKey } : {})}
          completed={completed}
          onOpenWorker={props.onOpenWorker}
          {...(props.onOpenGraphWorker !== undefined ? { onOpenGraphWorker: props.onOpenGraphWorker } : {})}
          onOpenAsk={props.onOpenAsk}
          onNeedWorkers={props.onNeedWorkers}
          onViewHistory={viewHistory}
        />
      )}
    </WorkPanel>
  );
}

export const OverviewBody = memo(function OverviewBody({
  graphs,
  workers,
  pendingCards,
  readOnly,
  routeKey,
  completed,
  onOpenWorker,
  onOpenGraphWorker,
  onOpenAsk,
  onNeedWorkers,
  onViewHistory, recentSlot, ready,
}: Omit<WorkOverviewProps, "layout" | "pmId" | "onClose"> & { completed: CompletedWorkQuery | null; ready?: boolean; recentSlot?: React.ReactNode; onViewHistory: () => void }) {
  const [skipError, setSkipError] = useState("");
  const { skip, pending: skipPending } = useSkipStep(setSkipError);
  const decisions = decisionsOf(pendingCards.cards, graphs);
  const items = workItemsOf(graphs, workers);
  const recent = completed ? recentEntriesOf(completed.days, RECENT_WORK_ROWS) : [];
  const workerByKey = useMemo(() => workersByWorkerId(workers), [workers]);

  useEffect(() => {
    if (graphs.length === 0) return;
    const missing = [...boundWorkerIdsOf(graphs)].filter((id) => !workerByKey.has(id));
    if (missing.length > 0) void onNeedWorkers(missing);
  }, [graphs, workerByKey, onNeedWorkers]);

  const { requestWorker, cancelPending } = usePendingWorkerNavigation({
    workerByKey,
    onOpenWorker: onOpenGraphWorker ?? onOpenWorker,
    onNeedWorkers,
    scopeKey: routeKey,
  });
  const openWorkerById = useCallback((workerId: WorkerId) => void requestWorker(workerId), [requestWorker]);
  const { openCard, activateStep, toggleStepCard, openAsk } = useGraphStepActivation({ cards: pendingCards.cards, workerByKey, onOpenAsk, requestWorker, cancelPending });

  const activateDecision = useCallback((item: DecisionItem) => {
    if (item.target.kind === "ask") openAsk(item.target.messageId);
    else toggleStepCard(item.target.graphId, item.target.nodeKey);
  }, [openAsk, toggleStepCard]);

  const anchor = useWorkAnchor(useWorkAccess(), ready ?? true);
  const hasHistory = !completed || completed.days.length > 0;
  if (decisions.length === 0 && items.length === 0 && recent.length === 0 && !hasHistory && !pendingCards.retry) {
    if (pendingCards.loading || completed.status === "loading") return <PanelState variant="loading" />;
    if (completed.status !== "error") return <PanelState variant="empty" message="Nothing running" />;
  }

  return (
    <PanelBody mode="scroll" className="work-list" {...anchor}>
      {skipError && <div role="alert" className="py-2 type-row text-danger">{skipError}</div>}
      {pendingCards.retry && (
        <div className="flex items-center justify-between gap-3">
          <p role="alert" className="type-row truncate text-danger">Couldn’t load pending cards</p>
          <Button type="button" variant="ghost" size="sm" onClick={pendingCards.retry}>Retry</Button>
        </div>
      )}
      {decisions.length > 0 && (
        <PanelSection density="lg" aria-label="Needs you">
          <PanelSectionHeader label="Needs you" count={decisions.length} />
          <ul className="work-item-list">
            {decisions.map((item) => (
              <DecisionRow
                key={item.key}
                item={item}
                graph={item.target.kind === "step" ? graphOf(graphs, item.target.graphId) : undefined}
                open={item.target.kind === "step" && openCard?.graphId === item.target.graphId && openCard.key === item.target.nodeKey}
                onActivate={activateDecision}
              />
            ))}
          </ul>
        </PanelSection>
      )}
      {items.length > 0 && (
        <PanelSection density="lg" aria-label="In progress">
          <PanelSectionHeader label="In progress" count={items.length} />
          <ul className="work-item-list">
            {items.map((item) => (
              <WorkItemRow
                key={item.kind === "group" ? routeKey + "/" + item.key : item.key}
                item={item}
                readOnly={readOnly}
                workerByKey={workerByKey}
                openCard={openCard}
                onActivateStep={activateStep}
                onOpenWorker={onOpenWorker}
                onOpenWorkerById={openWorkerById}
                onSkipStep={readOnly ? undefined : skip}
                skipDisabled={skipPending}
              />
            ))}
          </ul>
        </PanelSection>
      )}
      {!completed ? recentSlot : <RecentSection
        completed={completed}
        entries={recent}
        workerByKey={workerByKey}
        onOpenWorker={onOpenWorker}
        onOpenWorkerById={openWorkerById}
        onViewHistory={onViewHistory}
      />}
    </PanelBody>
  );
});

function graphOf(graphs: readonly TaskGraph[], id: TaskGraphId): TaskGraph | undefined {
  return graphs.find((g) => g.id === id);
}

function WorkItemRow({
  item,
  onOpenWorker,
  ...graphProps
}: {
  item: WorkItem;
  readOnly: boolean;
  workerByKey: ReadonlyMap<WorkerId, WorkerEntry>;
  openCard: ReturnType<typeof useGraphStepActivation>["openCard"];
  onActivateStep: (graph: TaskGraph, key: TaskNodeKey) => void;
  onOpenWorker: (id: ConversationId) => void;
  onOpenWorkerById: (workerId: WorkerId) => void;
  onSkipStep: ((graphId: TaskGraphId, key: TaskNodeKey) => void) | undefined;
  skipDisabled: boolean;
}) {
  if (item.kind === "graph") return <GraphRow item={item} {...graphProps} />;
  if (item.kind === "group") return <GroupRow item={item} onOpenWorker={onOpenWorker} />;
  return <WorkerRow worker={item.worker} onOpenWorker={onOpenWorker} />;
}

function RecentSection({
  completed,
  entries,
  workerByKey,
  onOpenWorker,
  onOpenWorkerById,
  onViewHistory,
}: {
  completed: CompletedWorkQuery;
  entries: ReturnType<typeof recentEntriesOf>;
  workerByKey: ReadonlyMap<WorkerId, WorkerEntry>;
  onOpenWorker: (id: ConversationId) => void;
  onOpenWorkerById: (workerId: WorkerId) => void;
  onViewHistory: () => void;
}) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = useCallback((key: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  const activateStep = useCallback((graph: TaskGraph, key: TaskNodeKey) => {
    const node = graph.nodes.find((n) => n.key === key);
    const workerId = node === undefined ? null : resolveBoundWorker(node, workerByKey).workerId;
    if (workerId !== null) onOpenWorkerById(workerId);
  }, [onOpenWorkerById, workerByKey]);

  if (completed.status === "error" && entries.length === 0) {
    const info = errorText(completed.error);
    return (
      <PanelSection density="lg" aria-label="Recent">
        <PanelSectionHeader label="Recent" />
        <div className="flex items-center justify-between gap-3">
          <p role="alert" title={errorTitle(info)} className="type-row min-w-0 truncate text-danger">{errorLine(info)}</p>
          <Button type="button" variant="ghost" size="sm" onClick={completed.retry} className="shrink-0">Retry</Button>
        </div>
      </PanelSection>
    );
  }
  if (entries.length === 0) {
    if (completed.days.length === 0) return null;
    return (
      <PanelSection density="lg" aria-label="Recent">
        <PanelSectionHeader label="Recent" />
        <p className="type-row text-muted-foreground">No recent deliveries</p>
        <Button type="button" variant="ghost" size="sm" className="work-history-link" onClick={onViewHistory}>
          View all history
        </Button>
      </PanelSection>
    );
  }
  return (
    <PanelSection density="lg" aria-label="Recent">
      <PanelSectionHeader label="Recent" />
      <div className="work-recent-list">
        {entries.map((entry) => {
          if (entry.kind === "item") {
            const key = completedKeyOf(entry.item);
            return (
              <CompletedItemRow
                desktop
                key={key}
                item={entry.item}
                isExpanded={expanded.has(key)}
                workerByKey={workerByKey}
                onToggleGraph={toggle}
                onOpenWorker={onOpenWorker}
                onActivateStep={activateStep}
                dayTime
              />
            );
          }
          const open = expanded.has(entry.key);
          return (
            <div key={entry.key}>
              <CompletedGroupRow desktop partial={completed.hasMore} groupKey={entry.key} name={entry.name} items={entry.items} finishedAt={entry.finishedAt} isExpanded={open} onToggle={toggle} dayTime />
              {open && entry.items.map((item) => (
                <CompletedItemRow
                  desktop
                  key={completedKeyOf(item)}
                  item={item}
                  isExpanded={false}
                  workerByKey={workerByKey}
                  onToggleGraph={toggle}
                  onOpenWorker={onOpenWorker}
                  onActivateStep={activateStep}
                  nested
                  dayTime
                />
              ))}
            </div>
          );
        })}
      </div>
      <Button type="button" variant="ghost" size="sm" className="work-history-link" onClick={onViewHistory}>
        View all history
      </Button>
    </PanelSection>
  );
}
