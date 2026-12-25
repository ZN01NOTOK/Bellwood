import { createStore } from "zustand";
import type { Message } from "../../../../shared/index.ts";
import { onReadScopeRemoved, placeOfKey, scopeCovers } from "../../../data-view.ts";
import type { WaitingCard } from "../../../data-view.ts";
import { FOLDED_PROJECTS_MAX } from "../../../limits.ts";

/** The reader closed every question of a project that was asked until then, also those that were not read yet. They still wait, and Work can open them again. */
interface Fold {
  /** The latest message at that time. Its number does not depend on any clock. */
  readonly messageId: number;
  /** For a question that no message asked, on the clock of its computer. */
  readonly at: number;
  /** The one that was opened again since. */
  readonly reopened: string | null;
}

interface KeptCards {
  readonly folded: Readonly<Record<string, Fold>>;
  /** The card that the reader asked for elsewhere. It goes once its message box has shown it. */
  readonly opened: { readonly key: string; readonly n: number } | null;
}

/** Outlives the message box, which is another one after every change of conversation. */
export const keptCards = createStore<KeptCards>(() => ({ folded: {}, opened: null }));

let asked = 0;

const projectOf = (key: string): string => key.split("/", 3).join("/");

export function isFolded(folded: KeptCards["folded"], { key, askMessageId, createdAt }: Pick<WaitingCard, "key" | "askMessageId" | "createdAt">): boolean {
  const fold = folded[projectOf(key)];
  if (!fold || fold.reopened === key) return false;
  return askMessageId === null ? createdAt <= fold.at : askMessageId <= fold.messageId;
}

/** Closes these questions of one project and every earlier one. `latest` is the last message of their conversation. */
export function foldQuestions(cards: readonly WaitingCard[], latest: Pick<Message, "id" | "createdAt"> | undefined): void {
  const [first] = cards;
  if (!first) return;
  const project = projectOf(first.key);
  keptCards.setState(({ folded }) => {
    const { [project]: before, ...others } = folded;
    const fold: Fold = {
      messageId: Math.max(before?.messageId ?? 0, latest?.id ?? 0, ...cards.map(({ askMessageId }) => askMessageId ?? 0)),
      at: Math.max(before?.at ?? 0, latest?.createdAt ?? 0, ...cards.map(({ createdAt }) => createdAt)),
      reopened: null,
    };
    return { folded: Object.fromEntries([...Object.entries(others), [project, fold]].slice(-FOLDED_PROJECTS_MAX)) };
  });
}

/** Brings a card to the message box of its conversation and gives it the focus. The others that were closed stay closed. */
export const openCard = (key: string): void =>
  keptCards.setState(({ folded }) => {
    const project = projectOf(key);
    const fold = folded[project];
    return { ...(fold ? { folded: { ...folded, [project]: { ...fold, reopened: key } } } : {}), opened: { key, n: ++asked } };
  });

export const cardShown = (n: number): void => keptCards.setState(({ opened }) => (opened?.n === n ? { opened: null } : {}));

onReadScopeRemoved((scope) => {
  const isGone = (key: string) => scopeCovers(scope, placeOfKey(key));
  keptCards.setState(({ folded, opened }) => ({ folded: Object.fromEntries(Object.entries(folded).filter(([project]) => !isGone(project))), opened: opened && isGone(opened.key) ? null : opened }));
});
