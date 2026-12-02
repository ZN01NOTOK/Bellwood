import { memo, useCallback, useMemo } from "react";
import type * as React from "react";
import type { ConversationId, Message, MessageId, TaskGraph, TaskNodeKey } from "../../shared/index.ts";
import { partitionActiveWorkers } from "../side-chat-selectors.ts";
import { cleanWorkerTitle } from "../format.ts";
import { graphFlowOf } from "../graph-flow.ts";
import type { WorkerEntry } from "../selectors.ts";
import { HEADER_ICON } from "../limits.ts";
import { Button } from "../ui/button.tsx";
import { ChevronRight, Maximize2, X } from "../ui/icons.ts";
import { stepTargetOf, type ActiveWork } from "../work-panel-model.ts";
import { graphDeliveryOf, graphSlotQueueOf, workerWorkStatusOf, WORK_STATUS_LABEL } from "../work-status.ts";
import { GraphDeliveryRow } from "./GraphDeliveryRow.tsx";
import { GraphSlotQueueRows } from "./GraphSlotQueueRows.tsx";
import { GraphCanvas } from "./GraphCanvas.tsx";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";

export interface ActiveTabProps {
  work: ActiveWork;
  /** Every Worker of the PM, so steps can resolve their bound Worker. */
  workers: readonly WorkerEntry[];
  /** Pending asks of the PM, so blocker/gate steps without gateAskMessageId can locate their chat card. */
  asks?: readonly Message[];
  onOpenWorker: (id: ConversationId) => void;
  onOpenAsk: (id: MessageId) => void;
  /** The expand icon on a graph section. */
  onExpandGraph: (graph: TaskGraph, decisionKey?: TaskNodeKey) => void;
  /** Inline quick-close action for open side chats in the Active list. */
  onCloseSideChat?: (id: ConversationId) => void | Promise<void>;
  /** Side-chat conversation IDs whose close request is currently in flight. */
  closingSideChatIds?: ReadonlySet<ConversationId>;
}

const GraphSection = memo(function GraphSection({
  graph,
  workers,
  asks,
  onOpenWorker,
  onOpenAsk,
  onExpandGraph,
}: {
  graph: TaskGraph;
  workers: readonly WorkerEntry[];
  asks?: readonly Message[];
  onOpenWorker: (id: ConversationId) => void;
  onOpenAsk: (id: MessageId) => void;
  onExpandGraph: (graph: TaskGraph, decisionKey?: TaskNodeKey) => void;
}) {
  const flow = useMemo(() => graphFlowOf(graph), [graph]);
  const delivery = graphDeliveryOf(graph, graph.deliveryWatch ?? null);
  const slotQueue = graphSlotQueueOf(graph);
  const targetByKey = useMemo(() => {
    const map = new Map<TaskNodeKey, ReturnType<typeof stepTargetOf>>();
    for (const node of graph.nodes) map.set(node.key, stepTargetOf(node, workers, asks, graph.id));
    return map;
  }, [graph.id, graph.nodes, workers, asks]);

  const stepInteractive = useCallback((key: TaskNodeKey) => {
    const target = targetByKey.get(key);
    return target !== undefined && target.kind !== "none";
  }, [targetByKey]);

  const handleOpenStep = useCallback(
    (key: TaskNodeKey) => {
      const target = targetByKey.get(key);
      if (target === undefined || target.kind === "none") return;
      if (target.kind === "worker") onOpenWorker(target.conversationId);
      else if (target.kind === "ask") onOpenAsk(target.messageId);
      else onExpandGraph(graph, key);
    },
    [targetByKey, onOpenWorker, onOpenAsk, onExpandGraph, graph],
  );

  const handleOpenQueued = useCallback((key: TaskNodeKey) => onExpandGraph(graph, key), [onExpandGraph, graph]);

  return (
    <section aria-label={graph.title} className="work-panel-section">
      <div className="mb-2.5 flex items-center justify-between gap-3">
        <h2 className="work-graph-title min-w-0 truncate text-minor font-medium" title={graph.title}>
          {graph.title}
        </h2>
        <div className="work-graph-meta flex shrink-0 items-center gap-2.5 text-xs tabular-nums">
          <span>{delivery.progress}</span>
          {delivery.status && <span>{delivery.status}</span>}
          <button
            type="button"
            aria-label={`Expand ${graph.title}`}
            title={`Expand ${graph.title}`}
            onClick={() => onExpandGraph(graph)}
            className="work-expand-btn touch-target"
          >
            <Maximize2 className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>
      <GraphCanvas flow={flow} orientation="auto" paper onOpenStep={handleOpenStep} stepInteractive={stepInteractive} />
      {slotQueue.length > 0 && <GraphSlotQueueRows rows={slotQueue} onOpenStep={handleOpenQueued} />}
      {delivery.row !== null && <GraphDeliveryRow row={delivery.row} />}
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
    <section aria-label={label} className="work-panel-section work-panel-section-workers">
      <div className="work-section-heading mb-2 flex items-center justify-between text-xs font-medium">
        <span>{label}</span>
        <span className="tabular-nums">{entries.length}</span>
      </div>
      <ul>
        {entries.map((worker) => {
          const title = cleanWorkerTitle(worker.title);
          const status = workerWorkStatusOf(worker);
          const closable = worker.workerKind === "side_chat" && onCloseSideChat !== undefined;
          return (
            <li key={worker.conversationId} className={closable ? "work-worker-item" : "flex min-w-0 items-center"}>
              <button
                type="button"
                aria-label={`${title}, ${WORK_STATUS_LABEL[status]}`}
                title={worker.title}
                onClick={() => onOpenWorker(worker.conversationId)}
                className="work-worker-row h-6.5 min-w-0 flex-1 pointer-coarse:min-h-11"
              >
                <WorkStatusIcon status={status} />
                <span className="min-w-0 flex-1 truncate text-left text-minor font-medium" title={worker.title}>
                  {title}
                </span>
                <ChevronRight className="work-row-chevron size-3.5 shrink-0" aria-hidden="true" />
              </button>
              {closable && (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="size-6.5 shrink-0 pointer-coarse:size-11"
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
    </section>
  );
}

export const ActiveTab = memo(function ActiveTab({
  work,
  workers,
  asks,
  onOpenWorker,
  onOpenAsk,
  onExpandGraph,
  onCloseSideChat,
  closingSideChatIds,
}: ActiveTabProps): React.ReactElement {
  const { sideChats, taskWorkers } = partitionActiveWorkers(work.workers);
  if (work.graphs.length === 0 && work.workers.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center px-5 py-8 text-minor work-panel-muted">
        Nothing running
      </div>
    );
  }

  return (
    <div className="right-rail-scroll work-panel-scroll min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain [contain:layout_style]">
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
          workers={workers}
          {...(asks !== undefined ? { asks } : {})}
          onOpenWorker={onOpenWorker}
          onOpenAsk={onOpenAsk}
          onExpandGraph={onExpandGraph}
        />
      ))}
      <WorkerListSection
        label="Workers"
        entries={taskWorkers}
        onOpenWorker={onOpenWorker}
      />
    </div>
  );
});
