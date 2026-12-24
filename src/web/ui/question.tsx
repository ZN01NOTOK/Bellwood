import { useEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { ANSWERED_NOTICE_MS } from "../limits.ts";
import { useDismissGuard, usePressGuard } from "../use-press-guard.ts";
import { TargetButton, TargetIconButton } from "./button.tsx";
import { Loader } from "./loader.tsx";
import { useScrollArea } from "./scroll-area.ts";
import { Strip, type StripAction } from "./strip.tsx";
import { Check, ChevronLeft, ChevronRight, X } from "./target-icons.ts";

interface Pages {
  at: number;
  of: number;
  onGo: (at: number) => void;
}

interface FailureProps {
  /** Why the answer did not arrive. It takes the place of the question until you try again or close it. */
  error?: string | null | undefined;
  onRetry?: (() => void) | undefined;
  onDismissError?: (() => void) | undefined;
}

export interface QuestionProps extends FailureProps {
  /** A new id is a new question, even with the same answers, and starts its own half second without presses. */
  id: string;
  text: string;
  /** What stands under the question in a card: the rest of its words, its pictures and its files. */
  details?: ReactNode;
  answers: readonly string[];
  recommended?: string | null;
  onAnswer: (answer: string) => void;
  /** The answer on its way. */
  sending?: string | null;
  /** Your answer, which arrived while the card keeps its place. */
  answered?: string | null;
  /** It takes no answer now, because its computer is away or its words are not all here. */
  off?: boolean;
  /** The one thing to do about a question without answers. */
  link?: StripAction | undefined;
  /** Folds the question. It stays open in the work panel. Router questions leave it out. */
  onFold?: () => void;
  /** Someone answered it elsewhere. onGone runs when the notice is over and the pointer is away. */
  answeredElsewhere?: boolean;
  onGone?: () => void;
  pages?: Pages | undefined;
  /** edge sits on the message box. card stands alone in Router. */
  place?: "edge" | "card";
  /** You opened it yourself, so it takes the focus. One that arrives leaves the focus where you type. */
  takeFocus?: boolean;
}

export function Question(props: QuestionProps) {
  const { id, text, details, answers, recommended, onAnswer, sending = null, answered = null, off = false, link, error, onRetry, onDismissError, onFold, answeredElsewhere = false, pages, place = "edge", takeFocus = false } = props;
  const root = useRef<HTMLDivElement>(null);
  const textScroll = useScrollArea<HTMLDivElement>();
  const answersScroll = useScrollArea<HTMLDivElement>();
  const setOver = useGoneNotice(id, answeredElsewhere, props.onGone);
  const failed = error != null && error !== "";
  const still = sending !== null || answered !== null || answeredElsewhere || off;
  const chosen = sending ?? answered;
  // The answers come back under the pointer that closed the error, so that is a new subject as well.
  const subject = JSON.stringify([id, text, answers, failed]);
  const guard = usePressGuard(subject);
  const keep = useDismissGuard(subject);
  useTakenFocus(root, takeFocus);
  if (failed) return <Failure id={id} card={place === "card"} error={error} onRetry={onRetry} onDismissError={onDismissError} />;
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
        <PageTurner subject={subject} pages={pages} />
        {onFold && <TargetIconButton quiet aria-label="Not now" {...guard("fold", onFold)}><X /></TargetIconButton>}
      </div>
      {details && !answeredElsewhere && <div className="t-question-details">{details}</div>}
      <div ref={answersScroll} className="t-answers">
        {answers.map((answer, i) => (
          <button
            key={`${i}-${answer}`}
            type="button"
            className="t-answer"
            aria-disabled={still || undefined}
            data-chosen={answer === chosen || undefined}
            {...guard(`${i}`, () => onAnswer(answer), !still)}
          >
            <span className="t-answer-letter">{String.fromCharCode(65 + i)}</span>
            <span className="t-answer-name">{answer}</span>
            {answer === sending ? <span className="t-answer-end"><Loader label="Sending" /></span> : answer === answered ? <span className="t-answer-end"><Check aria-label="Your answer" /></span> : answer === recommended && <span className="t-answer-end">Recommended</span>}
          </button>
        ))}
        {link && (
          <button type="button" className="t-answer" {...guard("link", link.onClick)}>
            <span className="t-answer-name">{link.label}</span>
            <span className="t-answer-end"><ChevronRight /></span>
          </button>
        )}
      </div>
    </div>
  );
}

/** An approval that stands alone in Router. It says all that it allows, as plain lines, and then its two buttons. */
export function PermissionCard({ id, text, lines, loading = false, ended = null, sending = null, off = false, onDeny, onAllow, error, onRetry, onDismissError, pages, takeFocus = false }: FailureProps & {
  id: string;
  text: string;
  lines: readonly string[];
  /** Not all of it is here yet. */
  loading?: boolean;
  /** How it ended, while the card keeps its place. */
  ended?: string | null;
  sending?: "deny" | "allow" | null;
  off?: boolean;
  onDeny: () => void;
  /** null shows a button that takes no press yet. Leave it out when it can only be denied. */
  onAllow: (() => void) | null | undefined;
  pages?: Pages | undefined;
  takeFocus?: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  const failed = error != null && error !== "";
  const subject = JSON.stringify([id, text, lines, failed, ended]);
  const guard = usePressGuard(subject);
  useTakenFocus(root, takeFocus);
  if (failed) return <Failure id={id} card error={error} onRetry={onRetry} onDismissError={onDismissError} />;
  const isOpen = sending === null && !off;
  return (
    <div ref={root} role="group" aria-label="Permission" tabIndex={-1} className="t-question" data-card="" data-over={ended !== null || undefined}>
      <div className="t-question-head">
        <div className="t-question-text"><p>{text}</p></div>
        <PageTurner subject={subject} pages={pages} />
      </div>
      <div className="t-question-details">
        {lines.map((line, i) => <p key={i}>{line}</p>)}
        {loading && <Loader />}
      </div>
      <div className="t-question-buttons">
        {ended !== null ? <span role="status">{ended}</span> : (
          <>
            <TargetButton size="small" kind="line" busy={sending === "deny"} off={!isOpen} {...guard("deny", onDeny, isOpen)}>Deny</TargetButton>
            {onAllow !== undefined && <TargetButton size="small" kind="main" busy={sending === "allow"} off={!isOpen || onAllow === null} {...guard("allow", () => onAllow?.(), isOpen && onAllow !== null)}>Allow</TargetButton>}
          </>
        )}
      </div>
    </div>
  );
}

function Failure({ id, card, error, onRetry, onDismissError }: FailureProps & { id: string; card: boolean }) {
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (document.activeElement === document.body) strip.current?.querySelector("button")?.focus({ preventScroll: true });
  }, []);
  return (
    <div ref={strip} className="t-question-failed" data-card={card || undefined}>
      <Strip id={id} {...(onRetry ? { action: { label: "Try again", onClick: onRetry } } : {})} {...(onDismissError ? { onDismiss: onDismissError } : {})}>{error}</Strip>
    </div>
  );
}

function PageTurner({ subject, pages }: { subject: string; pages: Pages | undefined }) {
  // Where a page button goes can change while the question stays, and that must not hold up its answers.
  const page = usePressGuard(JSON.stringify([subject, pages?.at, pages?.of]));
  if (!pages || pages.of <= 1) return null;
  return (
    <span className="t-question-pages">
      <TargetIconButton quiet aria-label="Previous question" disabled={pages.at <= 1} {...page("previous", () => pages.onGo(pages.at - 1))}><ChevronLeft /></TargetIconButton>
      {`${pages.at} / ${pages.of}`}
      <TargetIconButton quiet aria-label="Next question" disabled={pages.at >= pages.of} {...page("next", () => pages.onGo(pages.at + 1))}><ChevronRight /></TargetIconButton>
    </span>
  );
}

function useTakenFocus(root: RefObject<HTMLElement | null>, takes: boolean): void {
  useEffect(() => {
    if (!takes) return;
    const opener = document.activeElement;
    const place = root.current;
    place?.focus({ preventScroll: true });
    return () => {
      const left = document.activeElement === document.body || place?.contains(document.activeElement);
      if (left && opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, [root, takes]);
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
