import { useLayoutEffect, useMemo, useRef } from "react";
import type { RefObject } from "react";
import { vendorLabel } from "../../../../shared/index.ts";
import { placeOfKey, useCardAnswer, useReadMutation } from "../../../data-view.ts";
import type { StepForYou, WaitingCard } from "../../../data-view.ts";
import { recommendedIndexOf } from "../../../decision-actions.ts";
import { useClient } from "../../../device-scope.tsx";
import { stripMarkdown } from "../../../plainText.ts";
import { useHubQueryClient } from "../../../query-client.ts";
import { Question } from "../../../ui/question.tsx";
import type { QuestionProps } from "../../../ui/question.tsx";
import { PermissionStrip } from "../../../ui/strip.tsx";
import { answerProblem, answersOf, permissionAnswersOf, permissionLineOf, questionLineOf } from "./edge-cards.ts";
import type { EdgeCard } from "./edge-cards.ts";

interface CardProps extends Pick<QuestionProps, "pages"> {
  readonly computer: string;
  readonly takeFocus: boolean;
  /** Someone answered it elsewhere, so it only says so. */
  readonly isOver: boolean;
  readonly onGone: () => void;
}

/** A question of the project manager: one sentence and its options. One that no message asked has to say it all here. `onReplyAgain` sends the words that are in the message box now. */
export function AskedQuestion({ card, computer, pages, takeFocus, isOver, onFold, onGone, onReplyAgain }: CardProps & {
  card: WaitingCard;
  onFold: () => void;
  onReplyAgain?: (() => void) | undefined;
}) {
  const { phase, reply, error, unsure, needsUpload, writable, detail, submit, retry, dismiss } = useCardAnswer(card.key);
  const { question, context, options, decision, ready } = detail?.card ?? card;
  const answers = useMemo(() => answersOf(options), [options]);
  const recommended = decision === null ? null : recommendedIndexOf(decision);
  const problem = phase === "failed" ? answerProblem(error, computer, unsure) : null;
  const isUnread = !isOver && detail?.status === "error";
  const isSent = phase === "sending" || phase === "checking";
  // While the first words may still arrive, only the same ones can follow them.
  const again = !unsure && reply?.choice === null && onReplyAgain ? onReplyAgain : needsUpload ? undefined : retry;
  const onRetry = problem === null ? detail?.retry : problem.canRetry ? again : undefined;
  const onDismissError = problem === null ? onFold : unsure ? undefined : dismiss;
  return (
    <Question
      id={card.key}
      text={card.askMessageId === null ? stripMarkdown(`${question}\n\n${context ?? ""}`) : questionLineOf(question, context)}
      answers={answers}
      recommended={recommended === null ? null : answers[recommended] ?? null}
      onAnswer={(answer) => submit({ optionIndex: answers.indexOf(answer), note: "" })}
      sending={isSent ? answers[options.indexOf(reply?.choice ?? "")] ?? "" : null}
      off={!writable || !ready}
      onFold={onFold}
      answeredElsewhere={isOver}
      onGone={onGone}
      takeFocus={takeFocus}
      error={problem?.text ?? (isUnread ? "Couldn’t load this question" : null)}
      onRetry={onRetry}
      onDismissError={onDismissError}
      pages={isOver ? undefined : pages}
    />
  );
}

/** A Worker that wants to leave the sandbox or control an app. Allow waits until all that it allows is known. */
export function AskedPermission({ card, computer, takeFocus, isOver, onGone, hasMessage, isOneOfMany }: Omit<CardProps, "pages"> & { card: WaitingCard; hasMessage: boolean; isOneOfMany: boolean }) {
  const answer = useCardAnswer(card.key);
  if (isOver) return <Question id={card.key} text="" answers={[]} onAnswer={() => {}} answeredElsewhere onGone={onGone} />;
  const { phase, error, unsure, detail } = answer;
  const whole = detail?.card ?? card;
  const { app, question } = whole;
  const problem = phase === "failed" ? answerProblem(error, computer, unsure).text : null;
  const isUnread = detail?.status === "error";
  const failure = problem ?? (isUnread ? "Couldn’t load the whole request" : null);
  const worker = app ? `Worker #${app.workerId}${app.workerTitle ? ` (${app.workerTitle})` : ""}` : question.split("\n", 1)[0];
  const { deny, allow } = permissionAnswersOf(whole, whole.ready, answer);
  return (
    <PermissionStrip
      id={card.key}
      details={!hasMessage || card.askMessageId === null ? question : isOneOfMany ? worker : undefined}
      takeFocus={takeFocus}
      failed={failure !== null}
      deny={deny}
      allow={isUnread && deny ? { label: "Try again", onClick: detail.retry } : allow}
    >
      {failure ?? permissionLineOf(whole)}
    </PermissionStrip>
  );
}

/** Something to do outside of this app, such as signing in. The computer looks for itself whether it was done. */
export function StepElsewhere({ step, computer, takeFocus, canWrite }: Pick<CardProps, "computer" | "takeFocus"> & { step: StepForYou; canWrite: boolean }) {
  const client = useClient();
  const { mutate, isPending, data, error } = useReadMutation(
    { reads: () => ["waiting-detail", client.device, placeOfKey(step.key).pmId], send: (id: number) => client.postRecheckUserBlocker(id) },
    useHubQueryClient(),
  );
  // The second of two quick presses comes before the first one shows.
  const isAsking = useRef(false);
  const ask = () => {
    if (isAsking.current) return;
    isAsking.current = true;
    mutate(step.blockerId, { onSettled: () => { isAsking.current = false; } });
  };
  const stays = data && !data.resolved ? `${vendorLabel(data.blocker.vendor)} ${data.blocker.kind === "vendor_not_installed" ? "still isn’t installed" : "is still signed out"}` : null;
  const problem = isPending ? null : error ? `Couldn’t check, ${computer} didn’t answer` : stays;
  return (
    <PermissionStrip
      id={step.key}
      takeFocus={takeFocus}
      failed={problem !== null}
      allow={{ label: "Done", onClick: ask, busy: isPending || data?.resolved === true, off: !canWrite }}
    >
      {problem ?? "Tell me when you’re done"}
    </PermissionStrip>
  );
}

/** What waits for the reader, on the top edge of the message box. */
export function EdgeCardView({ card, computer, canWrite, hasMessage, isOneOfMany, takeFocus, isOver, pages, hadFocus, onFold, onGone, onReplyAgain }: CardProps & {
  card: EdgeCard;
  canWrite: boolean;
  hasMessage: boolean;
  isOneOfMany: boolean;
  /** It notes here whether it had the focus when it went away. */
  hadFocus: RefObject<boolean>;
  onFold: () => void;
  onReplyAgain?: (() => void) | undefined;
}) {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const own = root.current;
    return () => {
      if (own?.contains(document.activeElement)) hadFocus.current = true;
    };
  }, [hadFocus]);
  return (
    <div ref={root} className="contents">
      {card.kind === "step" ? <StepElsewhere step={card.step} computer={computer} takeFocus={takeFocus} canWrite={canWrite} />
        : card.kind === "question" ? <AskedQuestion card={card.card} computer={computer} pages={pages} takeFocus={takeFocus} isOver={isOver} onFold={onFold} onGone={onGone} onReplyAgain={onReplyAgain} />
        : <AskedPermission card={card.card} computer={computer} hasMessage={hasMessage} isOneOfMany={isOneOfMany} takeFocus={takeFocus} isOver={isOver} onGone={onGone} />}
    </div>
  );
}
