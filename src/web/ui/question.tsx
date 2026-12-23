import { useEffect, useRef, useState } from "react";
import { ANSWERED_NOTICE_MS } from "../limits.ts";
import { useDismissGuard, usePressGuard } from "../use-press-guard.ts";
import { TargetIconButton } from "./button.tsx";
import { Loader } from "./loader.tsx";
import { useScrollArea } from "./scroll-area.ts";
import { Strip } from "./strip.tsx";
import { ChevronLeft, ChevronRight, X } from "./target-icons.ts";

export interface QuestionProps {
  /** A new id is a new question, even with the same answers, and starts its own half second without presses. */
  id: string;
  text: string;
  answers: readonly string[];
  recommended?: string | null;
  onAnswer: (answer: string) => void;
  /** The answer on its way. */
  sending?: string | null;
  /** Why the answer did not arrive. It takes the place of the question until you try again or close it. */
  error?: string | null;
  onRetry?: () => void;
  onDismissError?: () => void;
  /** Folds the question. It stays open in the work panel. Router questions leave it out. */
  onFold?: () => void;
  /** Someone answered it elsewhere. onGone runs when the notice is over and the pointer is away. */
  answeredElsewhere?: boolean;
  onGone?: () => void;
  pages?: { at: number; of: number; onGo: (at: number) => void };
  /** edge sits on the message box. card stands alone in Router. */
  place?: "edge" | "card";
  /** You opened it yourself, so it takes the focus. One that arrives leaves the focus where you type. */
  takeFocus?: boolean;
}

export function Question(props: QuestionProps) {
  const { id, text, answers, recommended, onAnswer, sending = null, error, onRetry, onDismissError, onFold, answeredElsewhere = false, pages, place = "edge", takeFocus = false } = props;
  const root = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const textScroll = useScrollArea<HTMLDivElement>();
  const answersScroll = useScrollArea<HTMLDivElement>();
  const setOver = useGoneNotice(id, answeredElsewhere, props.onGone);
  const failed = error != null && error !== "";
  const still = sending !== null || answeredElsewhere;
  // The answers come back under the pointer that closed the error, so that is a new subject as well.
  const subject = JSON.stringify([id, text, answers, failed]);
  const guard = usePressGuard(subject);
  // Where a page button goes can change while the question stays, and that must not hold up its answers.
  const page = usePressGuard(JSON.stringify([subject, pages?.at, pages?.of]));
  const keep = useDismissGuard(subject);
  useEffect(() => {
    if (!takeFocus) return;
    const opener = document.activeElement;
    const place = root.current;
    place?.focus({ preventScroll: true });
    return () => {
      const left = document.activeElement === document.body || place?.contains(document.activeElement);
      if (left && opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, [takeFocus]);
  useEffect(() => {
    if (failed && document.activeElement === document.body) strip.current?.querySelector("button")?.focus({ preventScroll: true });
  }, [failed]);
  if (failed) {
    return (
      <div ref={strip} className="t-question-failed" data-card={place === "card" || undefined}>
        <Strip id={id} {...(onRetry ? { action: { label: "Try again", onClick: onRetry } } : {})} {...(onDismissError ? { onDismiss: onDismissError } : {})}>{error}</Strip>
      </div>
    );
  }
  return (
    <div
      ref={root}
      role="group"
      aria-label="Question"
      tabIndex={-1}
      className="t-question"
      data-card={place === "card" || undefined}
      data-over={answeredElsewhere || undefined}
      onPointerEnter={() => setOver(true)}
      onPointerLeave={() => setOver(false)}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !onFold) return;
        event.stopPropagation();
        keep(event.nativeEvent);
        if (!event.nativeEvent.defaultPrevented) onFold();
      }}
    >
      <div className="t-question-head">
        <div ref={textScroll} className="t-question-text"><p role={answeredElsewhere ? "status" : undefined}>{answeredElsewhere ? "Already answered" : text}</p></div>
        {pages && pages.of > 1 && (
          <span className="t-question-pages">
            <TargetIconButton quiet aria-label="Previous question" disabled={pages.at <= 1} {...page("previous", () => pages.onGo(pages.at - 1))}><ChevronLeft /></TargetIconButton>
            {`${pages.at} / ${pages.of}`}
            <TargetIconButton quiet aria-label="Next question" disabled={pages.at >= pages.of} {...page("next", () => pages.onGo(pages.at + 1))}><ChevronRight /></TargetIconButton>
          </span>
        )}
        {onFold && <TargetIconButton quiet aria-label="Not now" {...guard("fold", onFold)}><X /></TargetIconButton>}
      </div>
      <div ref={answersScroll} className="t-answers">
        {answers.map((answer, i) => (
          <button
            key={`${i}-${answer}`}
            type="button"
            className="t-answer"
            aria-disabled={still || undefined}
            data-chosen={answer === sending || undefined}
            {...guard(`${i}`, () => onAnswer(answer), !still)}
          >
            <span className="t-answer-letter">{String.fromCharCode(65 + i)}</span>
            <span className="t-answer-name">{answer}</span>
            {answer === sending ? <span className="t-answer-end"><Loader label="Sending" /></span> : answer === recommended && <span className="t-answer-end">Recommended</span>}
          </button>
        ))}
      </div>
    </div>
  );
}

function useGoneNotice(id: string, gone: boolean, onGone: (() => void) | undefined): (over: boolean) => void {
  const [over, setOver] = useState(false);
  const [shown, setShown] = useState<string | null>(null);
  const leave = useRef(onGone);
  leave.current = onGone;
  useEffect(() => {
    if (!gone) return;
    const timer = setTimeout(() => setShown(id), ANSWERED_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [gone, id]);
  useEffect(() => {
    if (gone && shown === id && !over) leave.current?.();
  }, [gone, shown, id, over]);
  return setOver;
}
