import { memo, useEffect, useRef } from "react";
import type * as React from "react";
import {
  isTaskNodeAwaitingUserAction,
  isTaskNodeUserBlocked,
  isTaskNodeWaitingPm,
  userBlockerCardText,
  type ConversationId,
  type Message,
  type MessageId,
  type TaskGraph,
  type TaskGraphId,
  type TaskNode,
  type TaskNodeKey,
  type WorkerId,
} from "../../shared/index.ts";
import { clearDecisionDraft, gateDecisionDraftKey, useDecisionDraft } from "../decision-drafts.ts";
import { useClient } from "../device-scope.tsx";
import { errorLine, errorTitle, type ErrorLike } from "../format.ts";
import type { GraphFlow } from "../graph-flow.ts";
import { HEADER_ICON } from "../limits.ts";
import type { WorkerEntry } from "../selectors.ts";
import { X } from "../ui/icons.ts";
import { boundWorkerIdsOfNode, stepTargetOf } from "../work-panel-model.ts";
import { nodeWorkStatusOf, slotQueueTextOf, stepStatusDetailLabelOf } from "../work-status.ts";
import { UnsentDraftBanner } from "./Deliverables.tsx";
import { GateDecisionCard } from "./GateDecisionCard.tsx";
import { SandboxApprovalCard } from "./SandboxApprovalCard.tsx";
import { UserBlockerCard } from "./UserBlockerCard.tsx";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";

const NO_WORKERS: readonly WorkerEntry[] = [];

export function showStepUserCard(node: TaskNode, status: TaskGraph["status"]): boolean {
  return status !== "cancelled" && (node.gateAskPending === true || (status === "active" && isTaskNodeAwaitingUserAction(node)));
}

export function chatCardIdOf(
  node: TaskNode,
  status: TaskGraph["status"],
  asks: readonly Message[] | undefined,
  graphId: TaskGraphId,
): MessageId | null {
  if (!showStepUserCard(node, status)) return null;
  const target = stepTargetOf(node, NO_WORKERS, asks, graphId);
  return target.kind === "ask" ? target.messageId : null;
}

function SettledGateDraft({ draftKey, settledNote }: { draftKey: string; settledNote: string | null }) {
  const draft = useDecisionDraft(draftKey);
  if (draft.trim() === "" || (settledNote !== null && settledNote.trim() === draft.trim())) return null;
  return <UnsentDraftBanner draft={draft} compact onDismiss={() => clearDecisionDraft(draftKey)} />;
}

export interface GraphStepInspectorProps {
  graph: TaskGraph;
  node: TaskNode;
  flow: GraphFlow;
  workerByKey: ReadonlyMap<WorkerId, WorkerEntry>;
  asks?: readonly Message[];
  seenGateDraftKeys: Map<string, string>;
  autoFocusDecision?: boolean;
  onClose: () => void;
  onJumpToStep: (key: TaskNodeKey) => void;
  onOpenWorker: (id: ConversationId) => void;
  onOpenWorkerById?: (workerId: WorkerId) => void;
  onOpenAsk?: (id: MessageId) => void;
  onSkipStep?: (key: TaskNodeKey) => void;
  skipDisabled?: boolean;
  skipError?: ErrorLike | null;
}

export const GraphStepInspector = memo(function GraphStepInspector({
  graph,
  node,
  flow,
  workerByKey,
  asks,
  seenGateDraftKeys,
  autoFocusDecision = false,
  onClose,
  onJumpToStep,
  onOpenWorker,
  onOpenWorkerById,
  onOpenAsk,
  onSkipStep,
  skipDisabled = false,
  skipError = null,
}: GraphStepInspectorProps): React.ReactElement {
  const client = useClient();
  const decisionRef = useRef<HTMLDivElement>(null);
  const stepStatus = nodeWorkStatusOf(node, graph.status);
  const detailLabel = stepStatusDetailLabelOf(node, graph.status);
  const isWaitingCard = showStepUserCard(node, graph.status);
  const workerIds = boundWorkerIdsOfNode(node);
  const chatCardId = chatCardIdOf(node, graph.status, asks, graph.id);
  const showInlineUserCard = isWaitingCard;
  const canSkip =
    onSkipStep !== undefined &&
    graph.status === "active" &&
    (node.status === "pending" || (isTaskNodeWaitingPm(node) && node.activeWorkerId === null));

  const nodeRefKey = `${graph.id}:${node.key}`;
  const activeDraftKey = gateDecisionDraftKey(client.device, graph.id, node.key, node.gateAskMessageId);
  if (isWaitingCard && node.sandboxApproval == null && !isTaskNodeUserBlocked(node)) {
    seenGateDraftKeys.set(nodeRefKey, activeDraftKey);
  }
  const settledDraftKey =
    node.gateAskMessageId !== null ? activeDraftKey : (seenGateDraftKeys.get(nodeRefKey) ?? activeDraftKey);

  useEffect(() => {
    if (autoFocusDecision && showInlineUserCard) {
      decisionRef.current?.focus();
    }
  }, [autoFocusDecision, showInlineUserCard, node.key]);

  const flowStep = flow.byKey.get(node.key);
  const parents = flowStep?.parents ?? [];
  const children = flowStep?.children ?? [];
  const decisionLabel = node.decision?.choice ?? node.decision?.note ?? null;
  const queueText = graph.status === "active" && node.status === "pending" ? slotQueueTextOf(node) : null;
  const watchText =
    graph.status === "active" && stepStatus === "waiting_pm" && graph.deliveryWatch !== undefined
      ? `Waiting for #${graph.deliveryWatch.watchId}: ${graph.deliveryWatch.body}`
      : null;
  const summaryText = node.artifact?.summary ?? null;

  const renderJumpChips = (keys: readonly TaskNodeKey[], emptyText: string) => {
    if (keys.length === 0) return <span className="text-xs text-muted-foreground">{emptyText}</span>;
    return keys.map((k) => {
      const target = flow.byKey.get(k);
      if (target === undefined) return null;
      return (
        <button
          key={k}
          type="button"
          data-jump-step={k}
          title={target.title}
          onClick={() => onJumpToStep(k)}
          className="work-jump-chip touch-target"
        >
          <WorkStatusIcon status={target.status} />
          <span className="min-w-0 truncate">{target.title}</span>
        </button>
      );
    });
  };

  return (
    <div data-step-inspector={node.key} data-step={isWaitingCard ? "waiting" : node.status === "done" && node.skipped ? "pending" : node.status} className="work-inspector">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <WorkStatusIcon status={stepStatus} className="mt-0.5" />
          <p className="min-w-0 flex-1 text-minor font-medium wrap-anywhere text-foreground">{node.title}</p>
        </div>
        <button
          type="button"
          aria-label="Close detail"
          title="Close detail"
          onClick={onClose}
          className="work-expand-btn touch-target shrink-0"
        >
          <X {...HEADER_ICON} aria-hidden="true" />
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
        <span className="work-status-pill" data-status={stepStatus}>
          {detailLabel}
        </span>
        {workerIds.map((wid) => {
          const loaded = workerByKey.get(wid) ?? null;
          if (loaded !== null) {
            return (
              <button
                key={wid}
                type="button"
                onClick={() => onOpenWorker(loaded.conversationId)}
                className="work-inspector-link touch-target tabular-nums"
              >
                Worker #{wid}
              </button>
            );
          }
          if (onOpenWorkerById !== undefined) {
            return (
              <button
                key={wid}
                type="button"
                onClick={() => onOpenWorkerById(wid)}
                className="work-inspector-link touch-target tabular-nums"
              >
                Worker #{wid}
              </button>
            );
          }
          return (
            <span key={wid} className="text-xs text-muted-foreground tabular-nums">
              #{wid}
            </span>
          );
        })}
        {chatCardId !== null && onOpenAsk !== undefined && (
          <button
            type="button"
            onClick={() => onOpenAsk(chatCardId)}
            className="work-inspector-link touch-target"
          >
            Show in chat
          </button>
        )}
        {canSkip && (
          <button
            type="button"
            disabled={skipDisabled}
            onClick={() => onSkipStep(node.key)}
            className="work-inspector-action touch-target"
          >
            Skip step
          </button>
        )}
      </div>

      {skipError !== null && (
        <p role="alert" title={errorTitle(skipError)} className="text-xs text-danger">
          {errorLine(skipError)}
        </p>
      )}

      {showInlineUserCard && (
        <div
          ref={decisionRef}
          data-decision-key={node.key}
          tabIndex={-1}
          className="grid scroll-mt-2 grid-cols-1 gap-1.5 rounded-sm focus-visible:outline-2 focus-visible:outline-border-focus"
        >
          {node.sandboxApproval != null ? (
            <SandboxApprovalCard key={node.sandboxApproval.id} approvalId={node.sandboxApproval.id} text={node.sandboxApproval.text} />
          ) : node.userBlocker != null && isTaskNodeUserBlocked(node) ? (
            <UserBlockerCard blockerId={node.userBlocker.id} text={userBlockerCardText(node.userBlocker)} showStatus={false} />
          ) : (
            <GateDecisionCard key={node.gateAskMessageId ?? node.key} graphId={graph.id} node={node} client={client} />
          )}
        </div>
      )}

      {!isWaitingCard && decisionLabel !== null && (
        <p title={decisionLabel} className="truncate text-xs font-medium text-foreground">
          {decisionLabel}
        </p>
      )}
      {queueText !== null && <p className="text-xs break-words text-muted-foreground">{queueText}</p>}
      {watchText !== null && <p className="text-xs break-words text-muted-foreground">{watchText}</p>}
      {!isWaitingCard && summaryText !== null && <p className="text-xs wrap-anywhere text-muted-foreground">{summaryText}</p>}
      {!isWaitingCard && <SettledGateDraft draftKey={settledDraftKey} settledNote={node.decision?.note ?? null} />}

      <div className="work-inspector-deps">
        <div className="work-inspector-dep-row">
          <span className="work-inspector-dep-label">Depends on</span>
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            {renderJumpChips(parents, "Start of graph")}
          </div>
        </div>
        <div className="work-inspector-dep-row">
          <span className="work-inspector-dep-label">Unlocks</span>
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            {renderJumpChips(children, "Final step")}
          </div>
        </div>
      </div>
    </div>
  );
});
