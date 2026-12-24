import { useEffect, useMemo, useState } from "react";
import { useStore } from "zustand";
import { useAnswerPhases, useLiveRead } from "../../../data-view.ts";
import type { QuestionProps } from "../../../ui/question.tsx";
import { messageIn } from "../../../waiting-state.ts";
import { wasAnswered } from "./edge-cards.ts";
import type { EdgeCard } from "./edge-cards.ts";
import { edgeItems, EMPTY_EDGE, foldEdge, nextEdge, showEdge } from "./edge.ts";
import type { EdgeCardItem, EdgeFacts, EdgeItem } from "./edge.ts";
import { cardShown, foldCard, keptCards } from "./kept-cards.ts";

/** What waits for the reader in one conversation. */
export interface WaitingHere {
  readonly cards: readonly EdgeCard[];
  /** False while there may be more, so that no number is shown. */
  readonly isComplete: boolean;
  /** Whether the messages that asked are in this conversation. A Worker asks in the one of its project. */
  readonly hasMessages: boolean;
}

export type OwnFacts = Omit<EdgeFacts, "cards">;

export interface Edge {
  readonly shown: EdgeItem | EdgeCardItem | undefined;
  readonly pages: QuestionProps["pages"];
  /** Someone answered the card on the edge elsewhere. It says so for a moment. */
  readonly isOver: boolean;
  /** Which time the reader opened the card on the edge from another place, or null for one that came by itself. */
  readonly focused: number | null;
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
export function useEdge(facts: OwnFacts, { cards, isComplete, hasMessages }: WaitingHere = NOTHING): Edge {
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
    .filter(({ card, isFailed, isDone }) => !isDone && (isFailed || !folded.includes(card.key)));
  const items = edgeItems({ ...facts, cards: over ? [...open, { card: over, isFailed: false }] : open });

  const asked = opened && items.find(({ card }) => card?.key === opened.key);
  const isNew = asked && opened.n !== focused?.n;
  const settled = nextEdge(isNew ? showEdge(edge, asked.id) : edge, items);
  if (settled !== edge) setEdge(settled);
  if (isNew) setFocused(opened);
  const shown = items.find(({ id }) => id === settled.shown);
  const card = shown?.card ?? null;
  if (card !== last) setLast(card);

  // One that is not here will not come, unless its project is still being read.
  const seen = opened && (asked || isComplete) ? opened.n : null;
  useEffect(() => {
    if (seen !== null) cardShown(seen);
  }, [seen]);

  // A failure moves an item to the front, but not its page.
  const questions = open.filter((one) => one.card.kind === "question").map((one) => one.card.key);
  const at = card ? questions.indexOf(card.key) + 1 : 0;
  return {
    shown,
    pages: isComplete && at > 0 ? {
      at,
      of: questions.length,
      onGo: (to) => {
        const next = items.find((item) => item.card && item.card.key === questions[to - 1]);
        if (!next) return;
        setFocused(null);
        setEdge((now) => showEdge(now, next.id));
      },
    } : undefined,
    isOver: card !== null && card === over,
    focused: card !== null && focused?.key === card.key ? focused.n : null,
    fold: () => {
      if (card && card === over) setGone(card.key);
      else if (card) foldCard(card.key);
      else if (shown) setEdge((now) => foldEdge(now, shown.id));
    },
    leave: () => setGone(over?.key ?? null),
    isOneOfMany: open.filter((one) => one.card.kind === "approval").length > 1,
  };
}
