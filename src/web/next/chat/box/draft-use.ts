import { createStore } from "zustand";
import type { StoreApi } from "zustand";
import type { WorkerPick } from "../../../../shared/index.ts";
import type { DraftSlot } from "../../../upload.ts";
import type { BegunAs } from "./send-to.ts";

export interface DraftUse {
  readonly begunAs: BegunAs | null;
  /** The question that the words were last sent to. They stay in the box until they have arrived there. */
  readonly askedBy: string | null;
}

// Outlives the message box, and goes with the draft.
const uses = new WeakMap<DraftSlot, StoreApi<DraftUse>>();

export function draftUse(draft: DraftSlot): StoreApi<DraftUse> {
  let use = uses.get(draft);
  if (!use) uses.set(draft, (use = createStore<DraftUse>(() => ({ begunAs: null, askedBy: null }))));
  return use;
}

/** Puts a message that was not sent back into the box, where it stays a message. */
export function giveBack(draft: DraftSlot, text: string, pick: WorkerPick | null): void {
  draftUse(draft).setState({ begunAs: "message" });
  draft.restore(text, pick);
}
