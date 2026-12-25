import { createStore } from "zustand";
import type { StoreApi } from "zustand";
import type { WorkerPick } from "../../../../shared/index.ts";
import type { DraftSlot } from "../../../upload.ts";
import type { Written } from "./send-to.ts";

export interface DraftUse {
  readonly about: Written["about"];
  /** Whether the words were begun as an answer. Only these can be turned to another question. */
  readonly isAnswer: boolean;
  /** The question that the words were last sent to. They stay in the box until they have arrived there. */
  readonly askedBy: string | null;
}

const MESSAGE = { about: null, isAnswer: false } as const;

// Outlives the message box, and goes with the draft.
const uses = new WeakMap<DraftSlot, StoreApi<DraftUse>>();

export function draftUse(draft: DraftSlot): StoreApi<DraftUse> {
  let use = uses.get(draft);
  if (!use) uses.set(draft, (use = createStore<DraftUse>(() => ({ ...MESSAGE, askedBy: null }))));
  return use;
}

/** Notes what the words that are begun now are about. */
export const begin = (draft: DraftSlot, about: Written["about"]): void => draftUse(draft).setState(about === null ? MESSAGE : { about, isAnswer: true });

/** Turns an answer to the question that the reader chose, or to none: from then on it is a message, until the reader chooses one. */
export const turnTo = (draft: DraftSlot, about: Written["about"]): void => draftUse(draft).setState(({ isAnswer }) => (isAnswer ? { about } : {}));

/** Puts a message that was not sent back into the box, where it stays a message. */
export function giveBack(draft: DraftSlot, text: string, pick: WorkerPick | null): void {
  begin(draft, null);
  draft.restore(text, pick);
}
