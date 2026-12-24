import { createStore } from "zustand";
import { onReadScopeRemoved, placeOfKey, scopeCovers } from "../../../data-view.ts";
import { FOLDED_CARDS_MAX } from "../../../limits.ts";

interface KeptCards {
  /** Questions that the reader closed. They still wait, and Work can open them again. */
  readonly folded: readonly string[];
  /** The card that the reader asked for elsewhere. It goes once its message box has shown it. */
  readonly opened: { readonly key: string; readonly n: number } | null;
}

/** Outlives the message box, which is another one after every change of conversation. */
export const keptCards = createStore<KeptCards>(() => ({ folded: [], opened: null }));

let asked = 0;

export const foldCard = (key: string): void =>
  keptCards.setState(({ folded }) => (folded.includes(key) ? {} : { folded: [...folded, key].slice(-FOLDED_CARDS_MAX) }));

/** Brings a card to the message box of its conversation and gives it the focus. */
export const openCard = (key: string): void =>
  keptCards.setState(({ folded }) => ({ folded: folded.filter((one) => one !== key), opened: { key, n: ++asked } }));

export const cardShown = (n: number): void => keptCards.setState(({ opened }) => (opened?.n === n ? { opened: null } : {}));

onReadScopeRemoved((scope) => {
  const isGone = (key: string) => scopeCovers(scope, placeOfKey(key));
  keptCards.setState(({ folded, opened }) => ({ folded: folded.filter((key) => !isGone(key)), opened: opened && isGone(opened.key) ? null : opened }));
});
