import { endsAccess, useStepsForYou, useWaiting } from "../../../data-view.ts";
import type { ReadView } from "../../../data-view.ts";
import { useClient } from "../../../device-scope.tsx";
import type { RefreshSource } from "./refresh-notice.ts";

export interface QuestionLinks {
  openQuestion: (key: string) => void;
  openRouterCard: (key: string) => void;
}

export interface Need {
  key: string;
  name: string;
  open: (() => void) | undefined;
}

export function useNeedsYou(pmId: number, links?: QuestionLinks) {
  const { device } = useClient();
  const cards = useWaiting(device, pmId);
  const steps = useStepsForYou(device, pmId);
  const denied = endsAccess(cards.error?.cause) || endsAccess(steps.error?.cause);
  const lines: Need[] = [];
  const online = cards.status === "online";
  const actions = online && !denied ? links : undefined;
  for (const card of cards.data ?? []) {
    const open = card.askMessageId === null ? actions?.openRouterCard : actions?.openQuestion;
    lines.push({ key: card.key, name: card.question, open: open && (() => open(card.key)) });
  }
  for (const step of steps.data ?? []) {
    lines.push({ key: step.key, name: step.text, open: actions && (() => actions.openQuestion(step.key)) });
  }
  const count = cards.complete && cards.error === null ? cards.data?.length : undefined;
  const sources: ReadView<unknown>[] = [cards, steps];
  const refresh: RefreshSource[] = [];
  for (const view of sources) {
    if (!view.error || !view.retry || (view === steps && view.error.cause === cards.error?.cause)) continue;
    refresh.push({ failure: "check", view, restart: view.retry, checking: false });
  }
  return { lines, count, denied, online, refresh, loading: sources.some((source) => source.firstRead),
    unread: cards.data === undefined && steps.data === undefined };
}
