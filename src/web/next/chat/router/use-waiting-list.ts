import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useState } from "react";
import { useStore } from "zustand";
import { answerKey, cardAnswers } from "../../../card-answers.ts";
import type { ListHold } from "../../../use-list-hold.ts";
import { placeOfKey } from "../../../waiting-cards.ts";
import type { WaitingCard } from "../../../waiting-cards.ts";
import { nextMoveAt, nextSlots, turnTo } from "./router-order.ts";
import type { CardSlot } from "./router-order.ts";

/** The cards that wait for an answer, one place for each project, in an order that never moves under the hand of the reader. */
export function useWaitingList(cards: readonly WaitingCard[], hold: ListHold): { readonly slots: readonly CardSlot[]; readonly turn: (cardKey: string) => void } {
  const answers = useStore(cardAnswers.store);
  const answerOf = (key: string) => answers[answerKey(placeOfKey(key))];
  const [slots, setSlots] = useState<readonly CardSlot[]>(() => nextSlots([], { cards, answerOf, hold, now: Date.now() }));
  const step = useEffectEvent(() => {
    const now = Date.now();
    setSlots((old) => nextSlots(old, { cards, answerOf, hold, now }));
  });
  useLayoutEffect(() => step(), [cards, answers, hold]);
  const moveAt = nextMoveAt(slots, hold);
  useEffect(() => {
    if (moveAt === null) return;
    // A timer can fire a moment early.
    const timer = setTimeout(() => step(), Math.max(0, moveAt - Date.now()) + 10);
    return () => clearTimeout(timer);
  }, [moveAt]);
  const turn = useCallback((cardKey: string) => setSlots((old) => turnTo(old, cardKey)), []);
  return { slots, turn };
}
