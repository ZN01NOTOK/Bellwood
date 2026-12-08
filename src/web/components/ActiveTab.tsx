import { memo, useCallback, useEffect, useMemo } from "react";
import type * as React from "react";
import type { ConversationId, Message, MessageId, TaskGraph, TaskGraphId, TaskNodeKey, WorkerId } from "../../shared/index.ts";
import { cleanWorkerTitle } from "../format.ts";
import { graphFlowOf } from "../graph-flow.ts";
import { HEADER_ICON } from "../limits.ts";
import { boundWorkerIdsOf, workersByWorkerId, type WorkerEntry } from "../selectors.ts";
import { partitionActiveWorkers } from "../side-chat-selectors.ts";
import { Button } from "../ui/button.tsx";
import { ChevronRight, Maximize2, X } from "../ui/icons.ts";
import { PanelBody, PanelRow, PanelSection, PanelSectionHeader, PanelState } from "../ui/panel.tsx";
import { usePendingWorkerNavigation, type NeedWorkersFn } from "../usePendingWorkerNavigation.ts";
import { chatCardIdOf, showStepUserCard, type ActiveWork } from "../work-panel-model.ts";
import { graphDeliveryOf, graphSlotQueueOf, workerWorkStatusOf, WORK_STATUS_LABEL } from "../work-status.ts";
import { resolveBoundWorker } from "./GateDecisionCard.tsx";
import { GraphCanvas } from "./GraphCanvas.tsx";
import { GraphDeliveryRow } from "./GraphDeliveryRow.tsx";
import { GraphSlotQueueRows } from "./GraphSlotQueueRows.tsx";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";

export interface ActiveTabProps {
  work: ActiveWork;
  workers: readonly WorkerEntry[];
  asks?: readonly Message[];
  onOpenWorker: (id: ConversationId) => void;
  onOpenGraphWorker?: (id: ConversationId) => void;
  onOpenAsk: (id: MessageId) => void;
  onExpandGraph: (graph: TaskGraph, decisionKey?: TaskNodeKey) => void;
  onNeedWorkers?: NeedWorkersFn;
  routeKey?: string;
  onCloseSideChat?: (id: ConversationId) => void | Promise<void>;
  closingSideChatIds?: ReadonlySet<ConversationId>;
  onSkipStep?: (graphId: TaskGraphId, key: TaskNodeKey) => void;
  skipDisabled?: boolean;
}

const GraphSection = memo(function GraphSection({
  graph,
  workerByKey,
  onActivateStep,
  onOpenWorkerById,
  onSkipStep,
  skipDisabled,
  onExpandGraph,
}: {
  graph: TaskGraph;
  workerByKey: ReadonlyMap<WorkerId, WorkerEntry>;
  onActivateStep: (graph: TaskGraph, key: TaskNodeKey) => void;
  onOpenWorkerById: (workerId: WorkerId) => void;
  onSkipStep?: (graphId: TaskGraphId, key: TaskNodeKey) => void;
  skipDisabled?: boolean;
  onExpandGraph: (graph: TaskGraph, decisionKey?: TaskNodeKey) => void;
}) {
  const flow = useMemo(() => graphFlowOf(graph), [graph]);
  const delivery = graphDeliveryOf(graph, graph.deliveryWatch ?? null);
  const slotQueue = graphSlotQueueOf(graph);
  const handleSelectStep = useCallback((key: TaskNodeKey) => onActivateStep(graph, key), [onActivateStep, graph]);
  const handleSkip = useCallback(
    (key: TaskNodeKey) => onSkipStep?.(graph.id, key),
    [onSkipStep, graph.id],
  );
  const handleOpenQueuedStep = useCallback((key: TaskNodeKey) => onExpandGraph(graph, key), [onExpandGraph, graph]);

  return (
    <PanelSection density="lg" aria-label={graph.title}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="work-graph-title type-panel-title min-w-0 truncate" title={graph.title}>
          {graph.title}
        </h2>
        <div className="work-graph-meta type-meta flex shrink-0 items-center gap-2 tabular-nums">
          <span>{delivery.progress}</span>
          {delivery.status && <span>{delivery.status}</span>}
          <Button
            variant="ghost"
            size="icon"
            aria-label={`Expand ${graph.title}`}
            title={`Expand ${graph.title}`}
            onClick={() => onExpandGraph(graph)}
            className="-mr-2 shrink-0"
          >
            <Maximize2 {...HEADER_ICON} aria-hidden="true" />
          </Button>
        </div>
      </div>
      <GraphCanvas
        flow={flow}
        graph={graph}
        workerByKey={workerByKey}
        hasDeliveryRow={delivery.row !== null}
        onSelectStep={handleSelectStep}
        onOpenWorkerById={onOpenWorkerById}
        onSkipStep={onSkipStep !== undefined ? handleSkip : undefined}
        skipDisabled={skipDisabled}
      />
      {slotQueue.length > 0 && <GraphSlotQueueRows rows={slotQueue} onOpenStep={handleOpenQueuedStep} />}
      {delivery.row !== null && <GraphDeliveryRow row={delivery.row} />}
    </PanelSection>
  );
});

function WorkerListSection({
  label,
  entries,
  onOpenWorker,
  onCloseSideChat,
  closingSideChatIds,
}: {
  label: "Side chats" | "Workers";
  entries: readonly WorkerEntry[];
  onOpenWorker: (id: ConversationId) => void;
  onCloseSideChat?: (id: ConversationId) => void | Promise<void>;
  closingSideChatIds?: ReadonlySet<ConversationId>;
}): React.ReactElement | null {
  if (entries.length === 0) return null;
  return (
    <PanelSection density="lg" aria-label={label}>
      <PanelSectionHeader label={label} count={entries.length} />
      <ul>
        {entries.map((worker) => {
          const title = cleanWorkerTitle(worker.title);
          const status = workerWorkStatusOf(worker);
          const closable = worker.workerKind === "side_chat" && onCloseSideChat !== undefined;
          return (
            <li
              key={worker.conversationId}
              data-worker-id={worker.workerId != null ? String(worker.workerId) : undefined}
              data-worker-status-source={worker.workerId != null ? "row" : undefined}
              className={closable ? "work-worker-item" : "flex min-w-0 items-center"}
            >
              <PanelRow
                density="standard"
                bleed={closable ? "none" : "flow"}
                aria-label={`${title}, ${WORK_STATUS_LABEL[status]}`}
                title={worker.title}
                onClick={() => onOpenWorker(worker.conversationId)}
                className="min-w-0 flex-1"
              >
                <WorkStatusIcon status={status} workerId={worker.workerId} statusSource="row" />
                <span className="min-w-0 flex-1 truncate text-left" title={worker.title}>
                  {title}
                </span>
                <ChevronRight className="work-row-chevron size-4 shrink-0" aria-hidden="true" />
              </PanelRow>
              {closable && (
                <Button
                  variant="ghost"
                  size="icon"
                  className="shrink-0 pointer-coarse:size-11"
                  title="Close side chat"
                  aria-label={`Close side chat ${title}`}
                  disabled={closingSideChatIds?.has(worker.conversationId)}
                  onClick={() => void onCloseSideChat(worker.conversationId)}
                >
                  <X {...HEADER_ICON} aria-hidden="true" />
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </PanelSection>
  );
}

export const ActiveTab = memo(function ActiveTab({
  work,
  workers,
  asks,
  onOpenWorker,
  onOpenGraphWorker,
  onOpenAsk,
  onExpandGraph,
  onNeedWorkers,
  routeKey,
  onCloseSideChat,
  closingSideChatIds,
  onSkipStep,
  skipDisabled,
}: ActiveTabProps): React.ReactElement {
  const { sideChats, taskWorkers } = partitionActiveWorkers(work.workers);
  const workerByKey = useMemo(() => workersByWorkerId(workers), [workers]);

  useEffect(() => {
    if (onNeedWorkers === undefined || work.graphs.length === 0) return;
    const missing = [...boundWorkerIdsOf(work.graphs)].filter((id) => !workerByKey.has(id));
    if (missing.length > 0) void onNeedWorkers(missing);
  }, [work.graphs, workerByKey, onNeedWorkers]);

  const openGraphWorker = onOpenGraphWorker ?? onOpenWorker;
  const { requestWorker, cancelPending } = usePendingWorkerNavigation({
    workerByKey,
    onOpenWorker: openGraphWorker,
    onNeedWorkers,
    scopeKey: routeKey,
  });

  const handleOpenWorkerById = useCallback(
    (workerId: WorkerId) => {
      requestWorker(workerId);
    },
    [requestWorker],
  );

  const handleActivateStep = useCallback(
    (graph: TaskGraph, key: TaskNodeKey) => {
      const node = graph.nodes.find((n) => n.key === key);
      if (node === undefined) return;
      if (showStepUserCard(node, graph.status)) {
        cancelPending();
        const chatCardId = chatCardIdOf(node, graph.status, asks, graph.id);
        if (chatCardId !== null) onOpenAsk(chatCardId);
        else onExpandGraph(graph, key);
        return;
      }
      const bound = resolveBoundWorker(node, workerByKey);
      if (bound.workerId !== null && requestWorker(bound.workerId)) {
        return;
      }
      cancelPending();
      onExpandGraph(graph, key);
    },
    [asks, workerByKey, onOpenAsk, onExpandGraph, requestWorker, cancelPending],
  );

  if (work.graphs.length === 0 && work.workers.length === 0) {
    return <PanelState variant="empty" message="Nothing running" />;
  }

  return (
    <PanelBody mode="scroll">
      <WorkerListSection
        label="Side chats"
        entries={sideChats}
        onOpenWorker={onOpenWorker}
        onCloseSideChat={onCloseSideChat}
        closingSideChatIds={closingSideChatIds}
      />
      {work.graphs.map((graph) => (
        <GraphSection
          key={graph.id}
          graph={graph}
          workerByKey={workerByKey}
          onActivateStep={handleActivateStep}
          onOpenWorkerById={handleOpenWorkerById}
          {...(onSkipStep !== undefined ? { onSkipStep } : {})}
          {...(skipDisabled !== undefined ? { skipDisabled } : {})}
          onExpandGraph={onExpandGraph}
        />
      ))}
      <WorkerListSection
        label="Workers"
        entries={taskWorkers}
        onOpenWorker={onOpenWorker}
      />
    </PanelBody>
  );
});
