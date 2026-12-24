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
import { answerProblem, answersOf, questionLineOf } from "./edge-cards.ts";
import type { EdgeCard } from "./edge-cards.ts";

interface CardProps extends Pick<QuestionProps, "pages"> {
  readonly computer: string;
  readonly takeFocus: boolean;
  /** Someone answered it elsewhere, so it only says so. */
  readonly isOver: boolean;
  readonly onGone: () => void;
}

/** A question of the project manager: one sentence and its options. One that no message asked has to say it all here. */
export function AskedQuestion({ card, computer, pages, takeFocus, isOver, onFold, onGone }: CardProps & { card: WaitingCard; onFold: () => void }) {
  const { phase, reply, error, unsure, writable, detail, submit, retry, dismiss } = useCardAnswer(card.key);
  const { question, context, options, decision, ready } = detail?.card ?? card;
  const answers = useMemo(() => answersOf(options), [options]);
  const recommended = decision === null ? null : recommendedIndexOf(decision);
  const problem = phase === "failed" ? answerProblem(error, computer, unsure) : null;
  const isUnread = !isOver && detail?.status === "error";
  const isSent = phase === "sending" || phase === "checking";
  const failure = problem ? { error: problem.text, ...(problem.canRetry && { onRetry: retry }), ...(!unsure && { onDismissError: dismiss }) }
    : isUnread ? { error: "Couldn’t load this question", onRetry: detail.retry, onDismissError: onFold } : {};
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
      {...failure}
      {...(pages && !isOver && { pages })}
    />
  );
}

/** A Worker that wants to leave the sandbox or control an app. Allow waits until all that it allows is known. */
export function AskedPermission({ card, computer, takeFocus, isOver, onGone, hasMessage, isOneOfMany }: Omit<CardProps, "pages"> & { card: WaitingCard; hasMessage: boolean; isOneOfMany: boolean }) {
  const { phase, reply, error, unsure, writable, detail, submit } = useCardAnswer(card.key);
  if (isOver) return <Question id={card.key} text="" answers={[]} onAnswer={() => {}} answeredElsewhere onGone={onGone} />;
  const { app, ready, question } = detail?.card ?? card;
  const isSent = phase === "sending" || phase === "checking";
  const isAllowing = reply?.choice === "allow" || reply?.choice === "approve";
  const problem = phase === "failed" ? answerProblem(error, computer, unsure).text : null;
  const isUnread = detail?.status === "error";
  const sentence = problem ?? (isUnread ? "Couldn’t load the whole request" : app ? `Let it control ${app.appName} for this run?` : "Run this without the sandbox?");
  const worker = app ? `Worker #${app.workerId}${app.workerTitle ? ` (${app.workerTitle})` : ""}` : question.split("\n", 1)[0];
  // While the first answer may still arrive, only the same one can follow it.
  const button = (label: string, allow: boolean, isKnown: boolean) => ({
    label, onClick: () => void submit({ allow }), busy: isSent && isAllowing === allow, off: !writable || !isKnown || (unsure && isAllowing !== allow),
  });
  const deny = button("Deny", false, true);
  const allow = isUnread ? { label: "Try again", onClick: detail.retry } : button("Allow", true, ready);
  return (
    <PermissionStrip
      id={card.key}
      details={!hasMessage || card.askMessageId === null ? question : isOneOfMany ? worker : undefined}
      takeFocus={takeFocus}
      {...(app && !app.decisions.includes("allow") ? { allow: deny } : { deny, allow })}
    >
      {problem === null && !isUnread ? sentence : <span role="alert">{sentence}</span>}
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
      allow={{ label: "Done", onClick: ask, busy: isPending || data?.resolved === true, off: !canWrite }}
    >
      {problem === null ? "Tell me when you’re done" : <span role="alert">{problem}</span>}
    </PermissionStrip>
  );
}

/** What waits for the reader, on the top edge of the message box. */
export function EdgeCardView({ card, canWrite, hasMessage, isOneOfMany, hadFocus, onFold, ...props }: CardProps & {
  card: EdgeCard;
  canWrite: boolean;
  hasMessage: boolean;
  isOneOfMany: boolean;
  /** It notes here whether it had the focus when it went away. */
  hadFocus: RefObject<boolean>;
  onFold: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const own = root.current;
    return () => {
      if (own?.contains(document.activeElement)) hadFocus.current = true;
    };
  }, [hadFocus]);
  const { pages, ...rest } = props;
  return (
    <div ref={root} className="contents">
      {card.kind === "step" ? <StepElsewhere step={card.step} computer={props.computer} takeFocus={props.takeFocus} canWrite={canWrite} />
        : card.kind === "question" ? <AskedQuestion card={card.card} pages={pages} onFold={onFold} {...rest} />
        : <AskedPermission card={card.card} hasMessage={hasMessage} isOneOfMany={isOneOfMany} {...rest} />}
    </div>
  );
}
