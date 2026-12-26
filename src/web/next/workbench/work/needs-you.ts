import type { MessageId, TaskNode } from "../../../../shared/index.ts";
import { endsAccess, useStepsForYou, useWaiting } from "../../../data-view.ts";
import type { ReadView } from "../../../data-view.ts";
import { useClient } from "../../../device-scope.tsx";
import { waitingRowOf } from "../../../work-overview-model.ts";
import { showStepUserCard } from "../../../work-panel-model.ts";
import type { RefreshSource } from "./refresh-notice.ts";

/** Opens a card on the message box of its project, and the message that asked when there is one. */
export type OpenCard = (key: string, messageId: MessageId | null) => void;

export interface Need {
  key: string;
  name: string;
  open: (() => void) | undefined;
}

export function useNeedsYou(pmId: number, openCard?: OpenCard) {
  const { device } = useClient();
  const cards = useWaiting(device, pmId);
  const steps = useStepsForYou(device, pmId);
  const denied = endsAccess(cards.error?.cause) || endsAccess(steps.error?.cause);
  const lines: Need[] = [];
  const online = cards.status === "online";
  const open = online && !denied ? openCard : undefined;
  for (const card of cards.data ?? []) {
    lines.push({ key: card.key, name: card.question, open: open && (() => open(card.key, card.askMessageId)) });
  }
  for (const step of steps.data ?? []) {
    lines.push({ key: step.key, name: step.text, open: open && (() => open(step.key, step.askMessageId)) });
  }
  const count = cards.complete && cards.error === null ? cards.data?.length : undefined;
  const sources: ReadView<unknown>[] = [cards, steps];
  const refresh: RefreshSource[] = [];
  for (const view of sources) {
    if (!view.error || !view.retry || (view === steps && view.error.cause === cards.error?.cause)) continue;
    refresh.push({ failure: "check", view, restart: view.retry, checking: false });
  }
  /** What a step of a running graph waits for you to answer or do. */
  const lineOf = (node: TaskNode): Need | undefined => {
    const row = showStepUserCard(node, "active") ? waitingRowOf({ cards: cards.data ?? [], steps: steps.data ?? [] }, node) : undefined;
    return row && lines.find(({ key }) => key === row.key);
  };
  return { lines, lineOf, count, denied, online, refresh, loading: sources.some((source) => source.firstRead),
    unread: cards.data === undefined && steps.data === undefined };
}
