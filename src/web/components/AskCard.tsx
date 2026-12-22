import { PencilLine } from "../ui/icons.ts";
import { memo, useContext, useMemo, useRef, useState } from "react";
import {
  CONFIRM_REJECT_OPTION,
  sentFilesOf,
  splitCardTitle,
  type ConversationId,
  type Deliverable,
  type ExtractedAskCard,
  type MessageId,
} from "../../shared/index.ts";
import { CardProject, askDecisionDraftKey, cardAnswerKey, clearDecisionDraft, getDecisionDraft, setDecisionDraft, useDecisionDraft } from "../decision-drafts.ts";
import { useClient } from "../device-scope.tsx";
import { useMobileShell } from "../shell-layout.ts";
import { errorLine, errorText, errorTitle, newClientId, type ErrorLike } from "../format.ts";
import { useReadMutation } from "../data-view.ts";
import { useHubQueryClient } from "../query-client.ts";
import { CardBody, CardNoteForm, UnsentDraftBanner } from "./Deliverables.tsx";
import { Markdown } from "./Markdown.tsx";
import type { MessageActions } from "./Messages.tsx";
import { OPTION_LIST, OptionRow } from "./OptionRow.tsx";
import { useAskPress } from "./useAskPress.ts";

export const AskCard = memo(function AskCard({
  card,
  files,
  deliverables,
  messageId,
  conversationId,
  onAnswerAsk,
}: {
  card: ExtractedAskCard;
  files: ReturnType<typeof sentFilesOf>;
  deliverables: readonly Deliverable[];
  messageId: MessageId;
  conversationId: ConversationId;
  onAnswerAsk?: MessageActions["onAnswerAsk"];
}) {
  const client = useClient();
  const mobile = useMobileShell();
  const qc = useHubQueryClient();
  const gateRef = card.gateRef;
  const draftKey = askDecisionDraftKey(client.device, messageId);
  const draft = useDecisionDraft(draftKey);
  const owner = { pmId: useContext(CardProject), conversationId };
  const hasOptions = card.options.length > 0;
  const [submitted, setSubmitted] = useState<{ chosenOption?: string; note?: string } | null>(null);
  const [err, setErr] = useState<ErrorLike | null>(null);
  const clientIdRef = useRef<string | null>(null);
  const inFlightRef = useRef(false);

  const decideMutation = useReadMutation(
    {
      reads: () => cardAnswerKey(client.device, owner),
      send: async (vars: { choice: string | null; note: string | null }) => {
        clientIdRef.current ??= newClientId();
        const body = { clientId: clientIdRef.current, choice: vars.choice, ...(vars.note !== null ? { note: vars.note } : {}) };
        if (gateRef === undefined) return onAnswerAsk?.(messageId, body);
        return client.postTaskGraphDecide(gateRef.graphId, gateRef.nodeKey, { ...body, askMessageId: messageId });
      },
      onMutate: () => setErr(null),
      onSuccess: (_data, vars) => {
        clientIdRef.current = null;
        const chosenOption = vars.choice ?? (gateRef?.checkpoint ? CONFIRM_REJECT_OPTION : null);
        setSubmitted({ ...(chosenOption !== null ? { chosenOption } : {}), ...(vars.note !== null ? { note: vars.note } : {}) });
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

  const effectiveChosen = card.chosenOption ?? submitted?.chosenOption;
  const answerNote = card.answerNote ?? submitted?.note;
  const answered = card.answered || submitted !== null;
  const disabled = answered || (gateRef === undefined && !onAnswerAsk) || decideMutation.isPending;
  const pressRef = useAskPress(mobile && !disabled, messageId, card.options.length);
  const { title: cardTitle, body: cardBody } = useMemo(() => splitCardTitle(card.question), [card.question]);
  const showUnsentDraft =
    answered &&
    !decideMutation.isPending &&
    draft.trim() !== "" &&
    (answerNote === undefined || answerNote.trim() !== draft.trim());


  return (
    <div
      className="w-full min-w-0 overflow-hidden rounded-shell bg-chat-wait px-5 pt-4 pb-2"
      ref={pressRef}
      data-ask-card
      data-unanswered={!answered ? "true" : undefined}
    >
      <div className="w-full min-w-0 leading-relaxed font-semibold text-foreground">
        <Markdown text={cardTitle} files={files} messageId={messageId} />
      </div>
      <CardBody
        text={cardBody}
        titleText={cardTitle}
        deliverables={deliverables}
        files={files}
        messageId={messageId}
        className="mt-2"
        textClassName="leading-relaxed text-foreground"
      />
      {(hasOptions || answerNote !== undefined) && (
        <div className={OPTION_LIST} role="group" aria-label="Options">
          {card.options.map((opt, i) => {
            const isChosen = effectiveChosen === opt;
            const isRecommended = card.recommended !== undefined && opt === card.recommended;
            return (
              <OptionRow
                key={i}
                index={i}
                data-ask-option
                disabled={disabled}
                chosen={isChosen}
                aria-description={!mobile && isChosen ? "Selected" : undefined}
                recommended={isRecommended}
                onClick={() => {
                  if (disabled) return;
                  submit(opt, getDecisionDraft(draftKey));
                }}
              >
                <Markdown text={opt} files={files} messageId={messageId} />
              </OptionRow>
            );
          })}
          {answerNote !== undefined && (
            <div data-ask-answer className="flex min-h-11 w-full rounded-card items-start gap-3 bg-chat-chosen px-4 py-2.5 leading-6">
              <span className="flex h-6 w-4 shrink-0 items-center text-foreground">
                <PencilLine className="size-3" aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{answerNote}</span>
            </div>
          )}
        </div>
      )}
      {card.closed && <p className="mt-2 text-minor text-muted-foreground">Closed</p>}
      {showUnsentDraft && <UnsentDraftBanner draft={draft} onDismiss={() => clearDecisionDraft(draftKey)} />}
      {err !== null && (
        <p role="alert" title={errorTitle(err)} className="my-2 text-xs text-danger">
          {errorLine(err)}
        </p>
      )}
      {!answered && (
        <CardNoteForm
          variant="row"
          value={draft}
          onChange={(next) => setDecisionDraft(draftKey, next, owner)}
          disabled={disabled}
          pending={decideMutation.isPending}
          onSubmitNote={(raw) => submit(null, raw)}
          className={err !== null || (hasOptions && !card.closed) ? undefined : "mt-3"}
        />
      )}
    </div>
  );
});
