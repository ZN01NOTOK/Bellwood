import { PencilLine } from "../ui/icons.ts";
import { memo, useMemo } from "react";
import {
  CONFIRM_REJECT_OPTION,
  sentFilesOf,
  splitCardTitle,
  type ConversationId,
  type Deliverable,
  type ExtractedAskCard,
  type MessageId,
} from "../../shared/index.ts";
import { askDecisionDraftKey, clearDecisionDraft, getDecisionDraft, setDecisionDraft, useDecisionDraft } from "../decision-drafts.ts";
import { useClient, useContentOwner } from "../device-scope.tsx";
import { useMobileShell } from "../shell-layout.ts";
import { errorLine, errorText, errorTitle } from "../format.ts";
import { CardBody, CardNoteForm, UnsentDraftBanner } from "./Deliverables.tsx";
import { Markdown } from "./Markdown.tsx";
import { OPTION_LIST, OptionRow } from "./OptionRow.tsx";
import { askRequest } from "../decision-actions.ts";
import { useMessageAnswer } from "../use-card-answer.ts";
import { messageCardId } from "../waiting-state.ts";
import { useAskPress } from "./useAskPress.ts";

export const AskCard = memo(function AskCard({
  card,
  files,
  deliverables,
  messageId,
  conversationId,
  canAnswer,
}: {
  card: ExtractedAskCard;
  files: ReturnType<typeof sentFilesOf>;
  deliverables: readonly Deliverable[];
  messageId: MessageId;
  conversationId: ConversationId;
  canAnswer: boolean;
}) {
  const client = useClient();
  const mobile = useMobileShell();
  const gateRef = card.gateRef;
  const draftKey = askDecisionDraftKey(client.device, messageId);
  const draft = useDecisionDraft(draftKey);
  const owner = { pmId: useContentOwner().pmId, conversationId };
  const hasOptions = card.options.length > 0;
  const { state, isLocked, submit: send } = useMessageAnswer({ ...owner, id: messageCardId(messageId), askMessageId: messageId, draftKey }, client);
  const err = state?.phase === "failed" ? errorText(state.error) : null;
  const isPending = state?.phase === "sending" || state?.phase === "checking";

  const submit = (choice: string | null, note: string) => {
    if (choice !== null || note.trim() !== "") send(askRequest(client, { messageId, gateRef }, choice, note));
  };

  const arrived = state?.phase === "answered" ? state.reply : null;
  const effectiveChosen = card.chosenOption ?? arrived?.choice ?? (arrived && gateRef?.checkpoint ? CONFIRM_REJECT_OPTION : undefined);
  const answerNote = card.answerNote ?? (arrived?.note || undefined);
  const answered = card.answered || arrived !== null;
  const disabled = answered || (gateRef === undefined && !canAnswer) || isLocked;
  const pressRef = useAskPress(mobile && !disabled, messageId, card.options.length);
  const { title: cardTitle, body: cardBody } = useMemo(() => splitCardTitle(card.question), [card.question]);
  const showUnsentDraft =
    answered &&
    !isPending &&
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
          pending={isPending}
          onSubmitNote={(raw) => submit(null, raw)}
          className={err !== null || (hasOptions && !card.closed) ? undefined : "mt-3"}
        />
      )}
    </div>
  );
});
