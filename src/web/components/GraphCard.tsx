import { memo, useCallback, useMemo, useState } from "react";
import type { Message, PendingCard, MessageId, TaskGraph, TaskGraphId, TaskNodeKey, WorkerId } from "../../shared/index.ts";
import { graphFlowOf } from "../graph-flow.ts";
import type { WorkerEntry } from "../selectors.ts";
import { pendingMessageOf } from "../work-overview-model.ts";
import { chatCardIdOf, showStepUserCard } from "../work-panel-model.ts";
import { graphDeliveryOf, graphSlotQueueOf } from "../work-status.ts";
import { resolveBoundWorker } from "./GateDecisionCard.tsx";
import { GraphMenu, StepUserActionCard } from "./GraphActions.tsx";
import { GraphCanvas } from "./GraphCanvas.tsx";
import { GraphDeliveryRow } from "./GraphDeliveryRow.tsx";
import { GraphSlotQueueRows } from "./GraphSlotQueueRows.tsx";
import { GraphStepRow } from "./GraphStepRow.tsx";
import { WorkGraphText } from "./WorkGraphText.tsx";

export interface GraphBodyProps {
  desktop: boolean;
  graph: TaskGraph;
  workerByKey: ReadonlyMap<WorkerId, WorkerEntry>;
  openCardKey: TaskNodeKey | null;
  onActivateStep: (graph: TaskGraph, key: TaskNodeKey) => void;
  onOpenWorkerById: (workerId: WorkerId) => void;
  onSkipStep?: (graphId: TaskGraphId, key: TaskNodeKey) => void;
  skipDisabled?: boolean;
}

/** The step canvas plus whatever hangs under it: the inline step card, the slot queue, and the delivery row. */
export const GraphBody = memo(function GraphBody({
  summary,
  desktop,
  graph,
  workerByKey,
  openCardKey,
  onActivateStep,
  onOpenWorkerById,
  onSkipStep,
  skipDisabled,
}: GraphBodyProps & { summary?: { title: string; menu: React.ReactNode } }) {
  const flow = useMemo(() => graphFlowOf(graph), [graph]);
  const delivery = graphDeliveryOf(graph, graph.deliveryTrigger ?? null);
  const slotQueue = graphSlotQueueOf(graph);
  const handleSelectStep = useCallback((key: TaskNodeKey) => onActivateStep(graph, key), [onActivateStep, graph]);
  const handleSkip = useCallback((key: TaskNodeKey) => onSkipStep?.(graph.id, key), [onSkipStep, graph.id]);
  const openCardNode = openCardKey === null ? undefined : graph.nodes.find((n) => n.key === openCardKey && showStepUserCard(n, graph.status));
  const single = summary && flow.steps[0];
  return (
    <>
      {single && summary ? (
        <GraphStepRow
          key={single.key}
          summary={summary}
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
      ) : <GraphCanvas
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
      />}
      {openCardNode !== undefined && <StepUserActionCard graph={graph} node={openCardNode} />}
      {single && slotQueue[0] ? (
        <WorkGraphText label={slotQueue[0].text} passive>
          <p data-work-ellipsis data-slot-queue={single.key} className="work-step-delivery type-meta" title={slotQueue[0].text}>{slotQueue[0].text}</p>
        </WorkGraphText>
      ) : slotQueue.length > 0 && <GraphSlotQueueRows rows={slotQueue} />}
      {delivery.row !== null && <GraphDeliveryRow row={delivery.row} compact={!!single} />}
      {single && delivery.status !== null && delivery.row === null && (
        <WorkGraphText label={delivery.status} passive>
          <p data-work-ellipsis className="work-step-delivery type-meta" title={delivery.status}>{delivery.status}</p>
        </WorkGraphText>
      )}
    </>
  );
});

export const GraphCard = memo(function GraphCard({ readOnly, ...body }: GraphBodyProps & { readOnly: boolean }) {
  const { graph } = body;
  const delivery = graphDeliveryOf(graph, graph.deliveryTrigger ?? null);
  const menu = graph.status === "active" && !readOnly ? <GraphMenu graph={graph} /> : null;
  const compact = body.desktop && graph.nodes.length === 1;
  return (
    <section aria-label={graph.title} className="work-graph-item">
      {!compact && <div className="work-graph-header mb-1 flex min-h-8 items-center justify-between gap-2">
        <h3 className="work-graph-title type-panel-title min-w-0 truncate" title={graph.title}>
          {graph.title}
        </h3>
        <div className="work-graph-meta type-meta flex items-center tabular-nums">
          <span>{delivery.progress}</span>
          {delivery.status && <span>{delivery.status}</span>}
          {menu}
        </div>
      </div>}
      <GraphBody {...body} {...(compact && { summary: { title: graph.title, menu } })} />
    </section>
  );
});

export interface OpenStepCard {
  graphId: TaskGraphId;
  key: TaskNodeKey;
}

/**
 * Click handling shared by every graph canvas: a step waiting on the user jumps to its chat card, or opens the inline
 * card when the chat has none; any other step opens its bound Worker.
 */
export function useGraphStepActivation({
  asks,
  cards,
  workerByKey,
  onOpenAsk,
  requestWorker,
  cancelPending,
}: {
  asks?: readonly Message[] | undefined;
  cards?: readonly PendingCard[];
  workerByKey: ReadonlyMap<WorkerId, WorkerEntry>;
  onOpenAsk: (id: MessageId) => void;
  requestWorker: (id: WorkerId) => boolean;
  cancelPending: () => void;
}): {
  openCard: OpenStepCard | null;
  activateStep: (graph: TaskGraph, key: TaskNodeKey) => void;
  toggleStepCard: (graphId: TaskGraphId, key: TaskNodeKey) => void;
  openAsk: (id: MessageId) => void;
} {
  const [openCard, setOpenCard] = useState<OpenStepCard | null>(null);
  const toggleStepCard = useCallback((graphId: TaskGraphId, key: TaskNodeKey) => {
    cancelPending();
    setOpenCard((prev) => (prev?.graphId === graphId && prev.key === key ? null : { graphId, key }));
  }, [cancelPending]);
  const openAsk = useCallback((id: MessageId) => {
    cancelPending();
    onOpenAsk(id);
  }, [cancelPending, onOpenAsk]);
  const activateStep = useCallback(
    (graph: TaskGraph, key: TaskNodeKey) => {
      const node = graph.nodes.find((n) => n.key === key);
      if (node === undefined) return;
      if (showStepUserCard(node, graph.status)) {
        const chatCardId = cards ? pendingMessageOf(cards, node) : chatCardIdOf(node, graph.status, asks, graph.id);
        if (chatCardId !== null) openAsk(chatCardId);
        else toggleStepCard(graph.id, key);
        return;
      }
      const bound = resolveBoundWorker(node, workerByKey);
      if (bound.workerId !== null && requestWorker(bound.workerId)) return;
      cancelPending();
    },
    [asks, cards, workerByKey, openAsk, requestWorker, cancelPending, toggleStepCard],
  );
  return { openCard, activateStep, toggleStepCard, openAsk };
}
