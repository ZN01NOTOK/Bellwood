import { createStore } from "zustand";
import type { StoreApi } from "zustand";
import type { WorkerPick } from "../../../../shared/index.ts";
import type { DraftSlot, IncomingFiles, StagedFile } from "../../../upload.ts";
import type { Written } from "./send-to.ts";

export interface DraftUse {
  readonly about: Written["about"];
  /** Whether the words or files were begun as an answer. Only these can be turned to another question. */
  readonly isAnswer: boolean;
  /** The question that the words were last sent to. They stay in the box until they have arrived there. */
  readonly askedBy: string | null;
  /** How many folders are still being read for it. */
  readonly reads: number;
}

const MESSAGE = { about: null, isAnswer: false } as const;

// Outlives the message box, and goes with the draft. A draft without words ends with the box, and then its files still know.
const uses = new WeakMap<DraftSlot | File, StoreApi<DraftUse>>();

export function draftUse(draft: DraftSlot, files: readonly StagedFile[] = []): StoreApi<DraftUse> {
  const keys = [draft, ...files.map(({ file }) => file)];
  const use = keys.map((key) => uses.get(key)).find(Boolean) ?? createStore<DraftUse>(() => ({ ...MESSAGE, askedBy: null, reads: 0 }));
  for (const key of keys) uses.set(key, use);
  return use;
}

/** Notes what the words or files that are begun now are about. */
export const begin = (draft: DraftSlot, about: Written["about"]): void => draftUse(draft).setState(about === null ? MESSAGE : { about, isAnswer: true });

/** Keeps the draft while a folder is read for it, and tells the files what they are about, also when the box is gone by then. */
export function holdFor(draft: DraftSlot, incoming: IncomingFiles): void {
  if (Array.isArray(incoming)) return;
  const use = draftUse(draft);
  const count = (by: number) => use.setState(({ reads }) => ({ reads: reads + by }));
  const release = draft.subscribe(() => {});
  count(1);
  void incoming.then(({ files }) => files.forEach((file) => uses.set(file, use)), () => {}).then(() => { count(-1); release(); });
}

/** Turns an answer to the question that the reader chose, or to none: from then on it is a message, until the reader chooses one. */
export const turnTo = (draft: DraftSlot, about: Written["about"]): void => draftUse(draft).setState(({ isAnswer }) => (isAnswer ? { about } : {}));

/** Puts a message that was not sent back into the box, where it stays a message. */
export function giveBack(draft: DraftSlot, text: string, pick: WorkerPick | null): void {
  begin(draft, null);
  draft.restore(text, pick);
}
