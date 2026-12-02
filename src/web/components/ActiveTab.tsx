import { useMutation } from "@tanstack/react-query";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type * as React from "react";
import type { ConversationId, Message, MessageId, TaskGraph, TaskNodeKey, WorkerId } from "../../shared/index.ts";
import { useClient } from "../device-scope.tsx";
import { cleanWorkerTitle, errorText, type ErrorLike } from "../format.ts";
import { graphFlowOf } from "../graph-flow.ts";
import { HEADER_ICON } from "../limits.ts";
import { useHubQueryClient } from "../query-client.ts";
import { workersByWorkerId, type WorkerEntry } from "../selectors.ts";
import { partitionActiveWorkers } from "../side-chat-selectors.ts";
import { Button } from "../ui/button.tsx";
import { ChevronRight, Maximize2, X } from "../ui/icons.ts";
import type { ActiveWork } from "../work-panel-model.ts";
import { graphDeliveryOf, graphSlotQueueOf, workerWorkStatusOf, WORK_STATUS_LABEL } from "../work-status.ts";
import { resolveBoundWorker } from "./GateDecisionCard.tsx";
import { GraphCanvas } from "./GraphCanvas.tsx";
import { GraphDeliveryRow } from "./GraphDeliveryRow.tsx";
import { GraphSlotQueueRows } from "./GraphSlotQueueRows.tsx";
import { chatCardIdOf, GraphStepInspector } from "./GraphStepInspector.tsx";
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
  /** Fetch bound Workers for a selected step if not yet in state. */
  onNeedWorkers?: (ids: WorkerId[]) => void;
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
  onNeedWorkers,
}: {
  graph: TaskGraph;
  workers: readonly WorkerEntry[];
  asks?: readonly Message[];
  onOpenWorker: (id: ConversationId) => void;
  onOpenAsk: (id: MessageId) => void;
  onExpandGraph: (graph: TaskGraph, decisionKey?: TaskNodeKey) => void;
  onNeedWorkers?: (ids: WorkerId[]) => void;
}) {
  const client = useClient();
  const qc = useHubQueryClient();
  const [selectedKey, setSelectedKey] = useState<TaskNodeKey | null>(null);
  const [scrollToSelectedNonce, setScrollToSelectedNonce] = useState(0);
  const [skipError, setSkipError] = useState<ErrorLike | null>(null);
  const seenGateDraftKeysRef = useRef(new Map<string, string>());
  const inFlightRef = useRef(false);

  const flow = useMemo(() => graphFlowOf(graph), [graph]);
  const nodeByKey = useMemo(() => new Map(graph.nodes.map((n) => [n.key, n])), [graph.nodes]);
  const workerByKey = useMemo(() => workersByWorkerId(workers), [workers]);
  const delivery = graphDeliveryOf(graph, graph.deliveryWatch ?? null);
  const slotQueue = graphSlotQueueOf(graph);
  const selectedNode = selectedKey === null ? null : (nodeByKey.get(selectedKey) ?? null);

  useEffect(() => {
    if (selectedKey !== null && !nodeByKey.has(selectedKey)) {
      setSelectedKey(null);
    }
  }, [nodeByKey, selectedKey]);

  useEffect(() => {
    if (selectedNode === null || onNeedWorkers === undefined) return;
    const { workerId, worker } = resolveBoundWorker(selectedNode, workerByKey);
    if (workerId !== null && worker === null) onNeedWorkers([workerId]);
  }, [selectedNode, workerByKey, onNeedWorkers]);

  const skipMutation = useMutation(
    {
      mutationFn: async (nodeKey: string) => {
        await client.postTaskGraphSkip(graph.id, nodeKey);
      },
      onMutate: () => setSkipError(null),
      onError: (err) => setSkipError(errorText(err)),
      onSettled: () => {
        inFlightRef.current = false;
      },
    },
    qc,
  );

  const handleSelectStep = useCallback(
    (key: TaskNodeKey) => {
      setSkipError(null);
      const node = nodeByKey.get(key);
      const chatCardId = node !== undefined ? chatCardIdOf(node, graph.status, asks, graph.id) : null;
      if (chatCardId !== null) {
        onOpenAsk(chatCardId);
        setSelectedKey(key);
        return;
      }
      setSelectedKey((prev) => (prev === key ? null : key));
    },
    [nodeByKey, graph.status, asks, graph.id, onOpenAsk],
  );

  const handleJumpToStep = useCallback((key: TaskNodeKey) => {
    setSkipError(null);
    setSelectedKey(key);
    setScrollToSelectedNonce((n) => n + 1);
  }, []);

  const handleSkipStep = useCallback(
    (key: TaskNodeKey) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      skipMutation.mutate(key);
    },
    [skipMutation],
  );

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
            onClick={() => (selectedKey === null ? onExpandGraph(graph) : onExpandGraph(graph, selectedKey))}
            className="work-expand-btn touch-target"
          >
            <Maximize2 className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>
      <GraphCanvas
        flow={flow}
        selectedKey={selectedKey}
        scrollToSelectedNonce={scrollToSelectedNonce}
        onSelectStep={handleSelectStep}
      />
      {selectedNode !== null && (
        <GraphStepInspector
          graph={graph}
          node={selectedNode}
          flow={flow}
          workerByKey={workerByKey}
          {...(asks !== undefined ? { asks } : {})}
          seenGateDraftKeys={seenGateDraftKeysRef.current}
          preferChatCard
          onClose={() => setSelectedKey(null)}
          onJumpToStep={handleJumpToStep}
          onOpenWorker={onOpenWorker}
          onOpenAsk={onOpenAsk}
          onSkipStep={handleSkipStep}
          skipDisabled={skipMutation.isPending}
          skipError={skipError}
        />
      )}
      {slotQueue.length > 0 && <GraphSlotQueueRows rows={slotQueue} onOpenStep={handleJumpToStep} />}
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
  onNeedWorkers,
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
          {...(onNeedWorkers !== undefined ? { onNeedWorkers } : {})}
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
