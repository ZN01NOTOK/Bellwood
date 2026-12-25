import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useState } from "react";
import { useStore } from "zustand";
import type { Message } from "../../../../shared/index.ts";
import { useAnswerPhases, useLiveRead } from "../../../data-view.ts";
import { cardShown, foldQuestions, isFolded, keptCards } from "../../../kept-cards.ts";
import type { QuestionProps } from "../../../ui/question.tsx";
import { messageIn } from "../../../waiting-state.ts";
import { wasAnswered } from "./edge-cards.ts";
import type { EdgeCard } from "./edge-cards.ts";
import { edgeItems, EMPTY_EDGE, foldEdge, LONG_REPLY_ID, nextEdge, showEdge } from "./edge.ts";
import type { EdgeCardItem, EdgeFacts, EdgeItem } from "./edge.ts";
import { sendTo } from "./send-to.ts";
import type { EdgeQuestion, Written } from "./send-to.ts";

/** What waits for the reader in one conversation. */
export interface WaitingHere {
  readonly cards: readonly EdgeCard[];
  /** False while there may be more, so that no number is shown. */
  readonly isComplete: boolean;
  /** Whether the messages that asked are in this conversation. A Worker asks in the one of its project. */
  readonly hasMessages: boolean;
}

export type OwnFacts = Omit<EdgeFacts, "cards" | "tooLong">;

export interface Edge {
  readonly shown: EdgeItem | EdgeCardItem | undefined;
  /** The question that the box belongs to now. */
  readonly question: EdgeQuestion | null;
  readonly pages: QuestionProps["pages"];
  /** Someone answered the card on the edge elsewhere. It says so for a moment. */
  readonly isOver: boolean;
  /** Which time the reader opened the card on the edge from another place, or null for one that came by itself. */
  readonly focused: number | null;
  /** Folds a sentence, or every question that was asked until now. */
  readonly fold: () => void;
  readonly leave: () => void;
  /** Several permissions wait, so each has to say whose it is. */
  readonly isOneOfMany: boolean;
}

const NOTHING: WaitingHere = { cards: [], isComplete: true, hasMessages: false };

/** The last card on the edge, once it no longer waits because of an answer that did not come from here. */
function useAnsweredCard(cards: readonly EdgeCard[], last: EdgeCard | null): EdgeCard | null {
  const own = last?.kind === "step" ? null : last?.card ?? null;
  const isAnswered = useLiveRead(own?.device ?? null, (state) => own !== null && state !== undefined && wasAnswered(messageIn(state, own)));
  const [phase] = useAnswerPhases(useMemo(() => (last === null ? [] : [last.key]), [last]));
  return isAnswered && phase !== "answered" && !cards.some(({ key }) => key === last!.key) ? last : null;
}

/** Keeps one thing on the top edge of the message box: what the reader did and did not work, or what waits for an answer. */
export function useEdge(facts: OwnFacts, { waiting: { cards, isComplete, hasMessages } = NOTHING, latest, written, turn }: {
  waiting: WaitingHere | undefined;
  /** The last message of the conversation. */
  latest: Message | undefined;
  written: Written;
  /** Leads the words to the question that the reader chose, or to none. */
  turn: (about: Written["about"]) => void;
}): Edge {
  const [edge, setEdge] = useState(EMPTY_EDGE);
  const [last, setLast] = useState<EdgeCard | null>(null);
  const [gone, setGone] = useState<string | null>(null);
  const [focused, setFocused] = useState<{ readonly key: string; readonly n: number } | null>(null);
  const folded = useStore(keptCards, (kept) => kept.folded);
  const opened = useStore(keptCards, (kept) => (hasMessages ? kept.opened : null));
  const phases = useAnswerPhases(useMemo(() => cards.map(({ key }) => key), [cards]));
  const answered = useAnsweredCard(cards, last);
  const over = answered?.key === gone ? null : answered;

  const open = cards
    .map((card, i) => ({ card, isFailed: phases[i] === "failed", isDone: phases[i] === "answered" }))
    .filter(({ card, isFailed, isDone }) => !isDone && (isFailed || card.kind !== "question" || !isFolded(folded, card.card)));
  // Words keep their question on the edge. What failed for another one waits until they are gone.
  const { about } = written;
  const isHeld = open.some(({ card }) => card.key === about);
  const waits = [...open, ...(over ? [{ card: over, isFailed: false }] : [])].map((one) => (isHeld && one.card.key !== about ? { ...one, isFailed: false } : one));
  const questionIn = (state: typeof edge): EdgeQuestion | null => {
    const card = waits.find((one) => `card:${one.card.key}` === state.card)?.card;
    return card?.kind !== "question" ? null : { card: card.card, state: card === over ? "over" : state.shown === state.card ? "shown" : "covered" };
  };
  // How much fits depends on the question, and the sentence about it may cover that question. This runs again until both agree.
  const items = edgeItems({ ...facts, tooLong: sendTo(questionIn(edge), written).tooLong, cards: waits });

  const asked = opened && items.find(({ card }) => card?.key === opened.key);
  const isNew = asked && opened.n !== focused?.n;
  const settled = nextEdge(isNew ? showEdge(edge, asked.id) : edge, items, isHeld ? `card:${about}` : null);
  if (settled !== edge) setEdge(settled);
  if (isNew) setFocused(opened);
  const shown = items.find(({ id }) => id === settled.shown);
  const card = shown?.card ?? null;
  if (card !== last) setLast(card);

  const turnToOpened = useEffectEvent(() => {
    if (focused !== null && cards.some(({ key, kind }) => key === focused.key && kind === "question")) turn(focused.key);
  });
  useLayoutEffect(() => turnToOpened(), [focused]);

  // One that is not here will not come, unless its project is still being read.
  const seen = opened && (asked || isComplete) ? opened.n : null;
  useEffect(() => {
    if (seen !== null) cardShown(seen);
  }, [seen]);

  // A failure moves an item to the front, but not its page.
  const questions = open.filter((one) => one.card.kind === "question").map((one) => one.card.key);
  const at = card ? questions.indexOf(card.key) + 1 : 0;
  const foldAll = () => foldQuestions(waits.flatMap((one) => (one.card.kind === "question" ? [one.card.card] : [])), latest);
  return {
    shown,
    question: questionIn(settled),
    pages: isComplete && at > 0 ? {
      at,
      of: questions.length,
      onGo: (to) => {
        const next = items.find((item) => item.card && item.card.key === questions[to - 1]);
        if (!next) return;
        setFocused(null);
        setEdge((now) => showEdge(now, next.id));
        turn(next.card!.key);
      },
    } : undefined,
    isOver: card !== null && card === over,
    focused: card !== null && focused?.key === card.key ? focused.n : null,
    fold: () => {
      if (card && card === over) setGone(card.key);
      if (card || shown?.id === LONG_REPLY_ID) {
        foldAll();
        turn(null);
      }
      else if (shown) setEdge((now) => foldEdge(now, shown.id));
    },
    leave: () => setGone(over?.key ?? null),
    isOneOfMany: open.filter((one) => one.card.kind === "approval").length > 1,
  };
}
