import { memo, useCallback, useEffect, useMemo, useState } from "react";
import type * as React from "react";
import type { ConversationId, Message, MessageId, TaskGraph, TaskGraphId, TaskNodeKey, WorkerId } from "../../shared/index.ts";
import { cleanWorkerTitle } from "../format.ts";
import { graphFlowOf } from "../graph-flow.ts";
import { HEADER_ICON } from "../limits.ts";
import { boundWorkerIdsOf, workersByWorkerId, type WorkerEntry } from "../selectors.ts";
import { useMobileShell } from "../shell-layout.ts";
import { partitionActiveWorkers } from "../side-chat-selectors.ts";
import { Button } from "../ui/button.tsx";
import { ChevronRight, X } from "../ui/icons.ts";
import { PanelBody, PanelRow, PanelSection, PanelSectionHeader, PanelState } from "../ui/panel.tsx";
import { usePendingWorkerNavigation, type NeedWorkersFn } from "../usePendingWorkerNavigation.ts";
import { chatCardIdOf, showStepUserCard, type ActiveWork } from "../work-panel-model.ts";
import { graphDeliveryOf, graphSlotQueueOf, workerWorkStatusOf, WORK_STATUS_LABEL } from "../work-status.ts";
import { resolveBoundWorker } from "./GateDecisionCard.tsx";
import { GraphMenu, StepUserActionCard } from "./GraphActions.tsx";
import { GraphCanvas } from "./GraphCanvas.tsx";
import { GraphDeliveryRow } from "./GraphDeliveryRow.tsx";
import { GraphStepRow } from "./GraphStepRow.tsx";
import { GraphSlotQueueRows } from "./GraphSlotQueueRows.tsx";
import { WorkGraphText } from "./WorkGraphText.tsx";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";

export interface ActiveTabProps {
  work: ActiveWork;
  workers: readonly WorkerEntry[];
  asks?: readonly Message[];
  onOpenWorker: (id: ConversationId) => void;
  onOpenGraphWorker?: (id: ConversationId) => void;
  onOpenAsk: (id: MessageId) => void;
  onNeedWorkers?: NeedWorkersFn;
  routeKey?: string;
  onCloseSideChat?: (id: ConversationId) => void | Promise<void>;
  closingSideChatIds?: ReadonlySet<ConversationId>;
  onSkipStep?: (graphId: TaskGraphId, key: TaskNodeKey) => void;
  skipDisabled?: boolean;
  readOnly?: boolean;
}

const GraphCard = memo(function GraphCard({
  desktop,
  graph,
  workerByKey,
  openCardKey,
  readOnly,
  onActivateStep,
  onOpenWorkerById,
  onSkipStep,
  skipDisabled,
}: {
  desktop: boolean;
  graph: TaskGraph;
  workerByKey: ReadonlyMap<WorkerId, WorkerEntry>;
  openCardKey: TaskNodeKey | null;
  readOnly: boolean;
  onActivateStep: (graph: TaskGraph, key: TaskNodeKey) => void;
  onOpenWorkerById: (workerId: WorkerId) => void;
  onSkipStep?: (graphId: TaskGraphId, key: TaskNodeKey) => void;
  skipDisabled?: boolean;
}) {
  const flow = useMemo(() => graphFlowOf(graph), [graph]);
  const delivery = graphDeliveryOf(graph, graph.deliveryTrigger ?? null);
  const slotQueue = graphSlotQueueOf(graph);
  const handleSelectStep = useCallback((key: TaskNodeKey) => onActivateStep(graph, key), [onActivateStep, graph]);
  const handleSkip = useCallback(
    (key: TaskNodeKey) => onSkipStep?.(graph.id, key),
    [onSkipStep, graph.id],
  );
  const openCardNode = openCardKey === null ? undefined : graph.nodes.find((n) => n.key === openCardKey && showStepUserCard(n, graph.status));

  const single = desktop && flow.steps.length === 1 ? flow.steps[0] : undefined;
  const menu = graph.status === "active" && !readOnly ? <GraphMenu graph={graph} /> : undefined;
  return (
    <section aria-label={graph.title} className="work-graph-item">
      {single !== undefined ? (
        <GraphStepRow
          key={single.key}
          summary={{ title: graph.title, menu }}
          step={single}
          node={graph.nodes[0]!}
          graphStatus={graph.status}
          workerByKey={workerByKey}
          triggerWait={single.status === "waiting_pm" ? graph.deliveryTrigger ?? null : null}
          selected={openCardNode?.key === single.key}
          onActivateStep={handleSelectStep}
          onOpenWorkerById={onOpenWorkerById}
          skipDisabled={false}
        />
      ) : (
        <>
          <div className="work-graph-header mb-1 flex min-h-8 items-center justify-between gap-2">
            <h3 className="work-graph-title type-panel-title min-w-0 truncate" title={graph.title}>
              {graph.title}
            </h3>
            <div className="work-graph-meta type-meta flex items-center tabular-nums">
              <span>{delivery.progress}</span>
              {delivery.status && <span>{delivery.status}</span>}
              {menu}
            </div>
          </div>
          <GraphCanvas
            desktop={desktop}
            flow={flow}
            graph={graph}
            workerByKey={workerByKey}
            selectedKey={openCardNode?.key ?? null}
            hasDeliveryRow={delivery.row !== null}
            onSelectStep={handleSelectStep}
            onOpenWorkerById={onOpenWorkerById}
            onSkipStep={onSkipStep !== undefined ? handleSkip : undefined}
            skipDisabled={skipDisabled}
          />
        </>
      )}
      {openCardNode !== undefined && <StepUserActionCard graph={graph} node={openCardNode} />}
      {single !== undefined && slotQueue[0] !== undefined ? (
        <WorkGraphText label={slotQueue[0].text} passive>
          <p data-work-ellipsis data-slot-queue={single.key} className="work-step-delivery type-meta" title={slotQueue[0].text}>{slotQueue[0].text}</p>
        </WorkGraphText>
      ) : slotQueue.length > 0 && <GraphSlotQueueRows rows={slotQueue} />}
      {delivery.row !== null && <GraphDeliveryRow row={delivery.row} compact={single !== undefined} />}
      {single !== undefined && delivery.status !== null && delivery.row === null && (
        <WorkGraphText label={delivery.status} passive>
          <p data-work-ellipsis className="work-step-delivery type-meta" title={delivery.status}>{delivery.status}</p>
        </WorkGraphText>
      )}
    </section>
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
  onNeedWorkers,
  routeKey,
  onCloseSideChat,
  closingSideChatIds,
  onSkipStep,
  skipDisabled,
  readOnly = false,
}: ActiveTabProps): React.ReactElement {
  const desktop = !useMobileShell();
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

  const [openCard, setOpenCard] = useState<{ graphId: TaskGraphId; key: TaskNodeKey } | null>(null);
  const handleActivateStep = useCallback(
    (graph: TaskGraph, key: TaskNodeKey) => {
      const node = graph.nodes.find((n) => n.key === key);
      if (node === undefined) return;
      if (showStepUserCard(node, graph.status)) {
        cancelPending();
        const chatCardId = chatCardIdOf(node, graph.status, asks, graph.id);
        if (chatCardId !== null) onOpenAsk(chatCardId);
        else setOpenCard((prev) => (prev?.graphId === graph.id && prev.key === key ? null : { graphId: graph.id, key }));
        return;
      }
      const bound = resolveBoundWorker(node, workerByKey);
      if (bound.workerId !== null && requestWorker(bound.workerId)) {
        return;
      }
      cancelPending();
    },
    [asks, workerByKey, onOpenAsk, requestWorker, cancelPending],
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
      {work.graphs.length > 0 && (
        <PanelSection density="lg" aria-label="Task graphs" className="work-graphs-section">
          <PanelSectionHeader label="Task graphs" count={work.graphs.length} className="mb-1" />
          <div className="work-graph-list">
            {work.graphs.map((graph) => (
              <GraphCard
                key={graph.id}
                desktop={desktop}
                graph={graph}
                workerByKey={workerByKey}
                openCardKey={openCard?.graphId === graph.id ? openCard.key : null}
                readOnly={readOnly}
                onActivateStep={handleActivateStep}
                onOpenWorkerById={handleOpenWorkerById}
                {...(!desktop && onSkipStep !== undefined ? { onSkipStep } : {})}
                {...(!desktop && skipDisabled !== undefined ? { skipDisabled } : {})}
              />
            ))}
          </div>
        </PanelSection>
      )}
      <WorkerListSection
        label="Workers"
        entries={taskWorkers}
        onOpenWorker={onOpenWorker}
      />
    </PanelBody>
  );
});
