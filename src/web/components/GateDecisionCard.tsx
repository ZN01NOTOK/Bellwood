import { memo } from "react";
import type { ConversationId, PmId, TaskGraphId, TaskNode, WorkerId } from "../../shared/index.ts";
import { stepCardId } from "../card-answers.ts";
import type { HubClient } from "../client.ts";
import { ContentOwner } from "../device-scope.tsx";
import { gateDecisionDraftKey, getDecisionDraft, setDecisionDraft, useDecisionDraft } from "../decision-drafts.ts";
import { gateRequest } from "../decision-actions.ts";
import { errorLine, errorText, errorTitle } from "../format.ts";
import type { WorkerEntry } from "../selectors.ts";
import { useMessageAnswer } from "../use-card-answer.ts";
import { CardBody, CardNoteForm } from "./Deliverables.tsx";
import { OPTION_LIST, OptionRow } from "./OptionRow.tsx";

export function resolveBoundWorker(
  node: TaskNode,
  workerByKey: ReadonlyMap<WorkerId, WorkerEntry>,
): { workerId: WorkerId | null; worker: WorkerEntry | null } {
  const wid = node.activeWorkerId ?? node.workerIds.at(-1) ?? null;
  if (wid === null) return { workerId: null, worker: null };
  return { workerId: wid, worker: workerByKey.get(wid) ?? null };
}

export const GateDecisionCard = memo(function GateDecisionCard({
  graphId,
  pmId,
  conversationId,
  node,
  client,
}: {
  graphId: TaskGraphId;
  pmId: PmId;
  conversationId: ConversationId;
  node: TaskNode;
  client: HubClient;
}) {
  const draftKey = gateDecisionDraftKey(client.device, graphId, node.key, node.gateAskMessageId);
  const draft = useDecisionDraft(draftKey);
  const hasOptions = node.gateOptions.length > 0;
  const id = stepCardId(graphId, node.key, node.gateAskMessageId);
  const { state, isLocked, submit: send } = useMessageAnswer({ id, pmId, conversationId, askMessageId: node.gateAskMessageId, draftKey }, client);
  const err = state?.phase === "failed" ? errorText(state.error) : null;
  const submit = (choice: string | null, note: string) => {
    if (choice === null && note.trim() === "") return;
    send(gateRequest(client, { graphId, nodeKey: node.key, askMessageId: node.gateAskMessageId, checkpoint: node.gateCheckpoint === true }, choice, note));
  };

  const showQuestion = node.gateQuestion !== null && node.gateQuestion.trim() !== "" && node.gateQuestion !== node.title;

  return (
    <div
      data-testid="peel-gate-card"
      className="overflow-hidden rounded-shell bg-chat-wait px-5 pt-4 pb-2 [contain:layout_style]"
    >
      {showQuestion && <p className="type-panel-title mb-1 wrap-anywhere text-foreground">{node.gateQuestion}</p>}
      <ContentOwner pmId={pmId}>
        <CardBody
          text={node.gateSummaryMd ?? ""}
          titleText={node.gateQuestion ?? ""}
          deliverables={node.artifact?.deliverables}
          className="mb-3"
          textClassName="type-prose text-foreground"
        />
      </ContentOwner>
      {hasOptions && (
        <div className={OPTION_LIST}>
          {node.gateOptions.map((opt, idx) => {
            const isRec = node.gateRecommended !== null && opt === node.gateRecommended;
            return (
              <OptionRow
                key={opt}
                index={idx}
                recommended={isRec}
                compact
                disabled={isLocked}
                onClick={() => submit(opt, getDecisionDraft(draftKey))}
              >
                {opt}
              </OptionRow>
            );
          })}
        </div>
      )}
      {err !== null && (
        <p role="alert" title={errorTitle(err)} className="type-meta-wrap my-2 text-danger">
          {errorLine(err)}
        </p>
      )}
      <CardNoteForm
        key={draftKey}
        variant="row"
        value={draft}
        onChange={(next) => setDecisionDraft(draftKey, next, { pmId })}
        disabled={isLocked}
        pending={isLocked}
        onSubmitNote={(raw) => submit(null, raw)}
        buttonSize="sm"
      />
    </div>
  );
});
