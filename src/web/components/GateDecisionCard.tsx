import { memo, useRef, useState } from "react";
import type { PmId, TaskGraphId, TaskNode, WorkerId } from "../../shared/index.ts";
import type { HubClient } from "../client.ts";
import { ContentOwner } from "../device-scope.tsx";
import { cardAnswerKey, clearDecisionDraft, gateDecisionDraftKey, getDecisionDraft, setDecisionDraft, useDecisionDraft } from "../decision-drafts.ts";
import { errorLine, errorText, errorTitle, type ErrorLike } from "../format.ts";
import { useReadMutation } from "../data-view.ts";
import { useHubQueryClient } from "../query-client.ts";
import type { WorkerEntry } from "../selectors.ts";
import { CardBody, CardNoteForm } from "./Deliverables.tsx";
import { OPTION_LIST, OptionRow } from "./OptionRow.tsx";

function makeClientId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `gate-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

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
  node,
  client,
}: {
  graphId: TaskGraphId;
  pmId: PmId;
  node: TaskNode;
  client: HubClient;
}) {
  const qc = useHubQueryClient();
  const draftKey = gateDecisionDraftKey(client.device, graphId, node.key, node.gateAskMessageId);
  const draft = useDecisionDraft(draftKey);
  const hasOptions = node.gateOptions.length > 0;
  const [err, setErr] = useState<ErrorLike | null>(null);
  const clientIdRef = useRef<string | null>(null);
  const inFlightRef = useRef(false);

  const decideMutation = useReadMutation(
    {
      reads: () => cardAnswerKey(client.device, { pmId }),
      send: async (vars: { choice: string | null; note: string | null }) => {
        clientIdRef.current ??= makeClientId();
        return client.postTaskGraphDecide(graphId, node.key, {
          clientId: clientIdRef.current,
          ...(node.gateAskMessageId !== null ? { askMessageId: node.gateAskMessageId } : {}),
          choice: vars.choice,
          ...(vars.note !== null ? { note: vars.note } : {}),
        });
      },
      onMutate: () => setErr(null),
      onSuccess: () => {
        clientIdRef.current = null;
        clearDecisionDraft(draftKey);
      },
      onError: (error) => {
        setErr(errorText(error));
      },
      onSettled: () => {
        inFlightRef.current = false;
      },
    },
    qc,
  );

  const submit = (choice: string | null, rawNote: string) => {
    if (inFlightRef.current) return;
    const trimmed = rawNote.trim();
    if (choice === null && trimmed === "") return;
    inFlightRef.current = true;
    decideMutation.mutate({ choice, note: trimmed === "" ? null : trimmed });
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
                disabled={decideMutation.isPending}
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
        disabled={decideMutation.isPending}
        pending={decideMutation.isPending}
        onSubmitNote={(raw) => submit(null, raw)}
        buttonSize="sm"
      />
    </div>
  );
});
