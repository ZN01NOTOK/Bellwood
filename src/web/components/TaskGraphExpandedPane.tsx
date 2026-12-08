import { useMutation } from "@tanstack/react-query";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type * as React from "react";
import {
  isTaskNodeUserBlocked,
  userBlockerCardText,
  type ConversationId,
  type Message,
  type MessageId,
  type TaskGraph,
  type TaskNode,
  type TaskNodeKey,
  type WorkerId,
} from "../../shared/index.ts";
import { clearDecisionDraft, gateDecisionDraftKey, useDecisionDraft } from "../decision-drafts.ts";
import { useClient } from "../device-scope.tsx";
import { errorLine, errorText, errorTitle, type ErrorLike } from "../format.ts";
import { graphFlowOf } from "../graph-flow.ts";
import { HEADER_ICON } from "../limits.ts";
import { useHubQueryClient } from "../query-client.ts";
import { boundWorkerIdsOf, workersByWorkerId, type WorkerEntry } from "../selectors.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "../ui/dialog.tsx";
import { Loader2, Minimize2 } from "../ui/icons.ts";
import { usePendingWorkerNavigation, type NeedWorkersFn } from "../usePendingWorkerNavigation.ts";
import { chatCardIdOf, expandedStepActionOf, showStepUserCard } from "../work-panel-model.ts";
import { graphDeliveryOf, graphSlotQueueOf } from "../work-status.ts";
import { UnsentDraftBanner } from "./Deliverables.tsx";
import { GateDecisionCard } from "./GateDecisionCard.tsx";
import { GraphCanvas } from "./GraphCanvas.tsx";
import { GraphDeliveryRow } from "./GraphDeliveryRow.tsx";
import { GraphSlotQueueRows } from "./GraphSlotQueueRows.tsx";
import { SandboxApprovalCard } from "./SandboxApprovalCard.tsx";
import { UserBlockerCard } from "./UserBlockerCard.tsx";
import { WorkPanel, WorkPanelDetailHeader } from "./WorkPanel.tsx";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";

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
  onNeedWorkers?: NeedWorkersFn;
  routeKey?: string;
  readOnly?: boolean;
}

function initialSelection(target: TaskGraph | null, key: TaskNodeKey | undefined): TaskNodeKey | null {
  if (target === null || key === undefined) return null;
  return target.nodes.some((n) => n.key === key) ? key : null;
}

function SettledGateDraft({ draftKey, settledNote }: { draftKey: string; settledNote: string | null }) {
  const draft = useDecisionDraft(draftKey);
  if (draft.trim() === "" || (settledNote !== null && settledNote.trim() === draft.trim())) return null;
  return <UnsentDraftBanner draft={draft} compact onDismiss={() => clearDecisionDraft(draftKey)} />;
}

function StepUserActionCard({
  graph,
  node,
  asks,
  onOpenAsk,
}: {
  graph: TaskGraph;
  node: TaskNode;
  asks?: readonly Message[];
  onOpenAsk: (id: MessageId) => void;
}): React.ReactElement {
  const client = useClient();
  const chatCardId = chatCardIdOf(node, graph.status, asks, graph.id);
  const boundWorkerId = node.activeWorkerId ?? node.workerIds.at(-1) ?? null;
  return (
    <div
      data-decision-key={node.key}
      data-worker-id={boundWorkerId != null ? String(boundWorkerId) : undefined}
      data-worker-status-source={boundWorkerId != null ? "user-action" : undefined}
      tabIndex={-1}
      className="grid scroll-mt-2 grid-cols-1 gap-1.5 rounded-sm focus-visible:outline-2 focus-visible:outline-border-focus"
    >
      <div className="flex flex-wrap items-center gap-2">
        <WorkStatusIcon status="waiting" workerId={boundWorkerId} statusSource="user-action" />
        <span className="min-w-0 truncate text-minor font-medium text-foreground">{node.title}</span>
        <span className="work-status-pill" data-status="waiting">
          Waiting on you
        </span>
        {chatCardId !== null && (
          <button
            type="button"
            onClick={() => onOpenAsk(chatCardId)}
            className="info-action touch-target ml-auto text-xs font-medium"
          >
            Show in chat
          </button>
        )}
      </div>
      {node.sandboxApproval != null ? (
        <SandboxApprovalCard key={node.sandboxApproval.id} approvalId={node.sandboxApproval.id} text={node.sandboxApproval.text} />
      ) : node.userBlocker != null && isTaskNodeUserBlocked(node) ? (
        <UserBlockerCard blockerId={node.userBlocker.id} text={userBlockerCardText(node.userBlocker)} showStatus={false} />
      ) : (
        <GateDecisionCard key={node.gateAskMessageId ?? node.key} graphId={graph.id} node={node} client={client} />
      )}
    </div>
  );
}

function collectSettledDraftEntries(
  graph: TaskGraph,
  device: string | null,
  seenGateDraftKeys: Map<string, string>,
): { key: TaskNodeKey; draftKey: string; settledNote: string | null }[] {
  const entries: { key: TaskNodeKey; draftKey: string; settledNote: string | null }[] = [];
  for (const node of graph.nodes) {
    const refKey = `${graph.id}:${node.key}`;
    const activeDraftKey = gateDecisionDraftKey(device, graph.id, node.key, node.gateAskMessageId);
    if (showStepUserCard(node, graph.status)) {
      if (node.sandboxApproval == null && !isTaskNodeUserBlocked(node)) {
        seenGateDraftKeys.set(refKey, activeDraftKey);
      }
    } else {
      const remembered = seenGateDraftKeys.get(refKey);
      const draftKey = node.gateAskMessageId !== null ? activeDraftKey : remembered;
      if (draftKey !== undefined) {
        entries.push({ key: node.key, draftKey, settledNote: node.decision?.note ?? null });
      }
    }
  }
  return entries;
}

function useEscapeReturn(
  paneRef: React.RefObject<HTMLDivElement | null>,
  blocked: boolean,
  onReturn: () => void,
): void {
  useEffect(() => {
    // Track whether a Radix dialog/popover/listbox was open before bubble-phase dismissal consumes Escape.
    let overlayOpenOnEscape = false;
    const hasOverlay = () =>
      document.querySelector("[role='dialog'], [role='listbox'], [data-slot='popover-content']") !== null;
    const onCapture = (event: KeyboardEvent) => {
      if (event.key === "Escape") overlayOpenOnEscape = hasOverlay();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || blocked) return;
      if (overlayOpenOnEscape) {
        overlayOpenOnEscape = false;
        return;
      }
      const pane = paneRef.current;
      if (pane === null || !pane.isConnected) return;
      if (hasOverlay()) return;
      const target = event.target as HTMLElement | null;
      const insidePane = target !== null && pane.contains(target);
      if (!insidePane && target !== null && (target.tagName === "TEXTAREA" || target.tagName === "INPUT" || target.isContentEditable)) return;
      event.preventDefault();
      onReturn();
    };
    window.addEventListener("keydown", onCapture, { capture: true });
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onCapture, { capture: true });
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [paneRef, blocked, onReturn]);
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
  routeKey,
  readOnly = false,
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
  const prevInitRef = useRef<{ graphId: number | null; initialStepKey: TaskNodeKey | undefined }>({
    graphId: graph?.id ?? null,
    initialStepKey,
  });

  useEffect(() => {
    const graphId = graph?.id ?? null;
    if (prevInitRef.current.graphId === graphId && prevInitRef.current.initialStepKey === initialStepKey) return;
    prevInitRef.current = { graphId, initialStepKey };
    setSelectedKey(initialSelection(graph, initialStepKey));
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

  useEscapeReturn(paneRef, confirmingCancel, onReturn);

  const workerByKey = useMemo(() => workersByWorkerId(workers), [workers]);
  const flow = useMemo(() => (graph === null ? null : graphFlowOf(graph)), [graph]);
  const nodeByKey = useMemo(() => new Map((graph?.nodes ?? []).map((n) => [n.key, n])), [graph]);

  useEffect(() => {
    if (onNeedWorkers === undefined || graph === null) return;
    const missing = [...boundWorkerIdsOf([graph])].filter((id) => !workerByKey.has(id));
    if (missing.length > 0) void onNeedWorkers(missing);
  }, [graph, workerByKey, onNeedWorkers]);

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

  const { requestWorker, cancelPending } = usePendingWorkerNavigation({
    workerByKey,
    onOpenWorker,
    onNeedWorkers,
    scopeKey: `${routeKey ?? ""}:${graph?.id ?? ""}`,
  });

  const handleOpenWorkerById = useCallback(
    (workerId: WorkerId) => {
      requestWorker(workerId);
    },
    [requestWorker],
  );

  const handleActivateStep = useCallback(
    (key: TaskNodeKey) => {
      if (graph === null) return;
      const node = nodeByKey.get(key);
      if (node === undefined) return;
      const action = expandedStepActionOf(node, graph.status);
      if (action.kind === "open_worker") {
        handleOpenWorkerById(action.workerId);
        return;
      }
      cancelPending();
      if (action.kind === "focus_user_card") {
        setSelectedKey(action.key);
        const cardEl = paneRef.current?.querySelector<HTMLElement>(`[data-decision-key="${CSS.escape(action.key)}"]`);
        cardEl?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
        cardEl?.focus();
        return;
      }
      setSelectedKey((prev) => (prev === action.key ? null : action.key));
    },
    [graph, nodeByKey, handleOpenWorkerById, cancelPending],
  );

  const handleJumpToStep = useCallback((key: TaskNodeKey) => {
    setSelectedKey(key);
  }, []);

  const { mutate: skipStep, isPending: skipPending } = skipMutation;

  const handleSkipStep = useCallback(
    (key: TaskNodeKey) => {
      runExclusive(() => skipStep(key));
    },
    [runExclusive, skipStep],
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
            size="icon"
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
  const userActionNodes = graph.nodes.filter((n) => showStepUserCard(n, graph.status));
  const settledDraftEntries = collectSettledDraftEntries(graph, client.device, seenGateDraftKeysRef.current);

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
            {graph.status === "active" && !readOnly && (
              <button
                type="button"
                disabled={cancelMutation.isPending || skipPending}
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
          selectedKey={selectedKey}
          hasDeliveryRow={delivery.row !== null}
          onSelectStep={handleActivateStep}
          onOpenWorkerById={handleOpenWorkerById}
          onSkipStep={graph.status === "active" && !readOnly ? handleSkipStep : undefined}
          skipDisabled={skipPending || cancelMutation.isPending}
        />

        {userActionNodes.map((node) => (
          <StepUserActionCard
            key={node.key}
            graph={graph}
            node={node}
            {...(asks !== undefined ? { asks } : {})}
            onOpenAsk={onOpenAsk}
          />
        ))}

        {settledDraftEntries.map((entry) => (
          <SettledGateDraft key={entry.key} draftKey={entry.draftKey} settledNote={entry.settledNote} />
        ))}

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
