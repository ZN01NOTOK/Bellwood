import { useMutation } from "@tanstack/react-query";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type * as React from "react";
import type { ConversationId, Message, MessageId, TaskGraph, TaskNodeKey, WorkerId } from "../../shared/index.ts";
import { useClient } from "../device-scope.tsx";
import { errorLine, errorText, errorTitle, type ErrorLike } from "../format.ts";
import { graphFlowOf } from "../graph-flow.ts";
import { HEADER_ICON } from "../limits.ts";
import { useHubQueryClient } from "../query-client.ts";
import { workersByWorkerId, type WorkerEntry } from "../selectors.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "../ui/dialog.tsx";
import { Loader2, Minimize2 } from "../ui/icons.ts";
import { graphDeliveryOf, graphSlotQueueOf } from "../work-status.ts";
import { GraphCanvas } from "./GraphCanvas.tsx";
import { GraphDeliveryRow } from "./GraphDeliveryRow.tsx";
import { GraphSlotQueueRows } from "./GraphSlotQueueRows.tsx";
import { GraphStepInspector, showStepUserCard } from "./GraphStepInspector.tsx";
import { WorkPanel, WorkPanelDetailHeader } from "./WorkPanel.tsx";

export interface TaskGraphExpandedPaneProps {
  layout: "side" | "sheet" | "page";
  graph: TaskGraph | null;
  workers: readonly WorkerEntry[];
  asks?: readonly Message[];
  initialStepKey?: TaskNodeKey | undefined;
  terminal?: { title: string; outcome: "done" | "cancelled" | undefined } | undefined;
  onReturn: () => void;
  onOpenWorker: (id: ConversationId) => void;
  onOpenAsk: (id: MessageId) => void;
  onNeedWorkers?: (ids: WorkerId[]) => void;
}

function initialSelection(target: TaskGraph | null, key: TaskNodeKey | undefined): TaskNodeKey | null {
  if (target === null) return null;
  if (key !== undefined && target.nodes.some((n) => n.key === key)) return key;
  return target.nodes.find((n) => showStepUserCard(n, target.status))?.key ?? null;
}

function CancelGraphDialog({
  open,
  title,
  pending,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  title: string;
  pending: boolean;
  onOpenChange: (next: boolean) => void;
  onConfirm: () => void;
}): React.ReactElement {
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!pending) onOpenChange(next); }}>
      <DialogContent title="Cancel this task graph?" className="max-w-110">
        <p className="text-minor">
          Unfinished steps in “{title}” won't run. The project manager is told to wrap up any Workers still working. This can't be undone.
        </p>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="ghost" size="sm" disabled={pending}>
              Keep going
            </Button>
          </DialogClose>
          <Button variant="destructive" size="sm" disabled={pending} onClick={onConfirm}>
            {pending && <Loader2 aria-hidden="true" />}
            Cancel graph
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export const TaskGraphExpandedPane = memo(function TaskGraphExpandedPane({
  layout,
  graph,
  workers,
  asks,
  initialStepKey,
  terminal,
  onReturn,
  onOpenWorker,
  onOpenAsk,
  onNeedWorkers,
}: TaskGraphExpandedPaneProps): React.ReactElement {
  const client = useClient();
  const qc = useHubQueryClient();
  const [actionError, setActionError] = useState<ErrorLike | null>(null);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const seenGateDraftKeysRef = useRef(new Map<string, string>());
  const paneRef = useRef<HTMLDivElement>(null);
  const inFlightRef = useRef(false);
  const releaseLock = () => {
    inFlightRef.current = false;
  };

  const [selectedKey, setSelectedKey] = useState<TaskNodeKey | null>(() => initialSelection(graph, initialStepKey));
  const [scrollToSelectedNonce, setScrollToSelectedNonce] = useState(() =>
    initialSelection(graph, initialStepKey) !== null ? 1 : 0,
  );
  const [autoFocusDecision, setAutoFocusDecision] = useState(initialStepKey !== undefined);
  const [pendingWorkerId, setPendingWorkerId] = useState<WorkerId | null>(null);
  const prevInitRef = useRef<{ graphId: number | null; initialStepKey: TaskNodeKey | undefined }>({
    graphId: graph?.id ?? null,
    initialStepKey,
  });

  useEffect(() => {
    const graphId = graph?.id ?? null;
    if (prevInitRef.current.graphId === graphId && prevInitRef.current.initialStepKey === initialStepKey) return;
    prevInitRef.current = { graphId, initialStepKey };
    const next = initialSelection(graph, initialStepKey);
    setSelectedKey(next);
    if (next !== null) setScrollToSelectedNonce((n) => n + 1);
    setAutoFocusDecision(initialStepKey !== undefined);
  }, [graph, initialStepKey]);

  useEffect(() => {
    if (graph !== null && selectedKey !== null && !graph.nodes.some((n) => n.key === selectedKey)) {
      setSelectedKey(null);
    }
  }, [graph, selectedKey]);

  useEffect(() => {
    if (graph?.status !== "active" && confirmingCancel) {
      setConfirmingCancel(false);
    }
  }, [graph?.status, confirmingCancel]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || confirmingCancel) return;
      const pane = paneRef.current;
      if (pane === null || !pane.isConnected) return;
      if (document.querySelector("[role='dialog'], [role='listbox']") !== null) return;
      const target = event.target as HTMLElement | null;
      const insidePane = target !== null && pane.contains(target);
      if (!insidePane && target !== null && (target.tagName === "TEXTAREA" || target.tagName === "INPUT" || target.isContentEditable)) return;
      event.preventDefault();
      onReturn();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [confirmingCancel, onReturn]);

  const workerByKey = useMemo(() => workersByWorkerId(workers), [workers]);
  const flow = useMemo(() => (graph === null ? null : graphFlowOf(graph)), [graph]);
  const nodeByKey = useMemo(() => new Map((graph?.nodes ?? []).map((n) => [n.key, n])), [graph]);

  const skipMutation = useMutation(
    {
      mutationFn: async (nodeKey: string) => {
        if (graph === null) return;
        await client.postTaskGraphSkip(graph.id, nodeKey);
      },
      onMutate: () => setActionError(null),
      onError: (err) => setActionError(errorText(err)),
      onSettled: releaseLock,
    },
    qc,
  );

  const cancelMutation = useMutation(
    {
      mutationFn: async () => {
        if (graph === null) return;
        await client.postTaskGraphCancel(graph.id);
      },
      onMutate: () => setActionError(null),
      onSuccess: () => {
        void qc.invalidateQueries({ queryKey: ["completed-work"] });
        setConfirmingCancel(false);
        onReturn();
      },
      onError: (err) => {
        setConfirmingCancel(false);
        setActionError(errorText(err));
      },
      onSettled: releaseLock,
    },
    qc,
  );

  const runExclusive = useCallback((run: () => void) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    run();
  }, []);

  const handleSelectStep = useCallback((key: TaskNodeKey) => {
    setAutoFocusDecision(false);
    setSelectedKey((prev) => (prev === key ? null : key));
  }, []);

  const handleJumpToStep = useCallback((key: TaskNodeKey) => {
    setAutoFocusDecision(false);
    setSelectedKey(key);
    setScrollToSelectedNonce((n) => n + 1);
  }, []);

  const handleOpenWorker = useCallback(
    (id: ConversationId) => {
      setPendingWorkerId(null);
      onOpenWorker(id);
    },
    [onOpenWorker],
  );

  useEffect(() => {
    if (pendingWorkerId === null) return;
    const loaded = workerByKey.get(pendingWorkerId);
    if (loaded !== undefined) {
      setPendingWorkerId(null);
      onOpenWorker(loaded.conversationId);
    }
  }, [pendingWorkerId, workerByKey, onOpenWorker]);

  const handleOpenWorkerById = useCallback(
    (workerId: WorkerId) => {
      const loaded = workerByKey.get(workerId);
      if (loaded !== undefined) {
        handleOpenWorker(loaded.conversationId);
        return;
      }
      if (onNeedWorkers !== undefined) {
        setPendingWorkerId(workerId);
        onNeedWorkers([workerId]);
      }
    },
    [workerByKey, handleOpenWorker, onNeedWorkers],
  );

  const mobile = layout === "page";
  const header = (
    <WorkPanelDetailHeader
      title={<h1 className="truncate px-1 text-minor font-semibold text-foreground">Task Graph</h1>}
      backLabel="Return to side panel"
      {...(mobile ? { onBack: onReturn } : {})}
      actions={
        !mobile ? (
          <Button
            variant="ghost"
            size="icon-sm"
            className="work-panel-close shrink-0"
            aria-label="Return to side panel"
            title="Return to side panel"
            onClick={onReturn}
          >
            <Minimize2 {...HEADER_ICON} aria-hidden="true" />
          </Button>
        ) : undefined
      }
    />
  );

  if (graph === null || flow === null) {
    return (
      <WorkPanel layout={layout} label={terminal?.title ?? "Task Graph"} header={header}>
        <div data-expanded-graph className="flex flex-1 flex-col gap-2 px-5 py-4">
          {terminal !== undefined && <h2 className="text-minor font-medium text-foreground">{terminal.title}</h2>}
          <p role="status" className="text-minor text-muted-foreground">
            {terminal?.outcome === "cancelled"
              ? "Cancelled"
              : terminal?.outcome === "done"
                ? "Completed"
                : "This task graph is no longer active."}
          </p>
        </div>
      </WorkPanel>
    );
  }

  const delivery = graphDeliveryOf(graph, graph.deliveryWatch ?? null);
  const slotQueue = graphSlotQueueOf(graph);
  const graphStateLabel = graph.status === "completed" ? "Completed" : graph.status === "cancelled" ? "Cancelled" : delivery.status;
  const selectedNode = selectedKey === null ? null : (nodeByKey.get(selectedKey) ?? null);

  return (
    <WorkPanel layout={layout} label={graph.title} header={header}>
      <div
        ref={paneRef}
        data-expanded-graph={graph.id}
        className="right-rail-scroll work-panel-scroll flex min-h-0 flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto overscroll-y-contain pt-4 [contain:layout_style]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="work-graph-title min-w-0 flex-1 truncate text-minor font-medium" title={graph.title}>
            {graph.title}
          </h2>
          <div className="work-graph-meta flex shrink-0 items-center gap-2.5 text-xs tabular-nums">
            <span>{delivery.progress}</span>
            {graphStateLabel !== null && <span>{graphStateLabel}</span>}
            {graph.status === "active" && (
              <button
                type="button"
                disabled={cancelMutation.isPending || skipMutation.isPending}
                onClick={() => setConfirmingCancel(true)}
                className="info-action-danger touch-target text-xs font-medium"
              >
                Cancel graph
              </button>
            )}
          </div>
        </div>

        {actionError !== null && (
          <p role="alert" title={errorTitle(actionError)} className="shrink-0 text-minor text-danger">
            {errorLine(actionError)}
          </p>
        )}

        <GraphCanvas
          flow={flow}
          wide
          graph={graph}
          workerByKey={workerByKey}
          {...(asks !== undefined ? { asks } : {})}
          selectedKey={selectedKey}
          scrollToSelectedNonce={scrollToSelectedNonce}
          onSelectStep={handleSelectStep}
          onOpenWorkerById={handleOpenWorkerById}
        />

        {selectedNode !== null && (
          <GraphStepInspector
            graph={graph}
            node={selectedNode}
            flow={flow}
            workerByKey={workerByKey}
            {...(asks !== undefined ? { asks } : {})}
            seenGateDraftKeys={seenGateDraftKeysRef.current}
            autoFocusDecision={autoFocusDecision}
            onClose={() => setSelectedKey(null)}
            onJumpToStep={handleJumpToStep}
            onOpenWorker={handleOpenWorker}
            onOpenWorkerById={handleOpenWorkerById}
            onOpenAsk={onOpenAsk}
            onSkipStep={(key) => runExclusive(() => skipMutation.mutate(key))}
            skipDisabled={skipMutation.isPending || cancelMutation.isPending}
          />
        )}

        {slotQueue.length > 0 && <GraphSlotQueueRows rows={slotQueue} onOpenStep={handleJumpToStep} />}
        {delivery.row !== null && <GraphDeliveryRow row={delivery.row} detail />}

        <CancelGraphDialog
          open={graph.status === "active" && confirmingCancel}
          title={graph.title}
          pending={cancelMutation.isPending}
          onOpenChange={setConfirmingCancel}
          onConfirm={() => runExclusive(() => cancelMutation.mutate())}
        />
      </div>
    </WorkPanel>
  );
});
