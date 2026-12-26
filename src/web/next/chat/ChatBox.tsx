import { useCallback, useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { visibleSessionOf } from "../../../shared/reminders.ts";
import { useChatHost } from "../../chat-host.tsx";
import { conversationName } from "../../conversation-list.ts";
import { useLiveRead, useStepsForYou, useWaiting } from "../../data-view.ts";
import type { PmId } from "../../../shared/index.ts";
import { conversationKey } from "../../devices.ts";
import type { DeviceKey } from "../../devices.ts";
import { pendingOf, workerOutcomesOf, workerPhaseOf } from "../../selectors.ts";
import type { ConversationView } from "../../state.ts";
import type { ChatTarget } from "../chat-place.ts";
import { ChatInput } from "./box/ChatInput.tsx";
import type { ChatInputProps } from "./box/ChatInput.tsx";
import { cardsOfWorker, edgeCardsOf } from "./box/edge-cards.ts";
import type { WaitingHere } from "./box/use-edge.ts";

/** All that a project waits for in its own conversation, and in the one of a Worker only the permissions it asked for. */
function useWaitingHere(device: DeviceKey, pmId: PmId | null, view: ConversationView | null): WaitingHere {
  const isWorker = view?.conversation.kind === "worker";
  const workerId = view?.workerId;
  const { data: cards, complete: isComplete } = useWaiting(device, pmId);
  const { data: steps } = useStepsForYou(device, isWorker ? null : pmId);
  return useMemo(() => ({
    cards: edgeCardsOf(isWorker ? cardsOfWorker(cards ?? [], workerId) : cards ?? [], (!isWorker && steps) || []), isComplete, hasMessages: !isWorker,
  }), [cards, steps, isComplete, isWorker, workerId]);
}

/** The message box of one conversation, with the drafts, files and commands of the shell. Its computer must be the one that is open. */
export function ChatBox({ target, place = "main", autoFocus = false, dropZone, notice, onOpenReports }: Pick<ChatInputProps, "place" | "autoFocus" | "dropZone" | "notice" | "onOpenReports"> & { readonly target: ChatTarget }) {
  const { device, conversationId: id } = target;
  const { drafts, staging, send, actions, stop, rewind, retrySend, openManageProviders, computer } = useChatHost();
  const view = useLiveRead(device, state => state?.conversations[id]);
  const pending = useLiveRead(device, state => state && pendingOf(state, id));
  const session = useLiveRead(device, useShallow(state => {
    const visible = state && visibleSessionOf(state, id);
    if (!visible) return null;
    const { activity, conversationId, sessionId, activeTurnId, stopId, settledStopId } = visible;
    return { activity, conversationId, sessionId, activeTurnId, stopId, settledStopId };
  }));
  const pmId = view?.conversation.pmId ?? null;
  const pm = useLiveRead(device, (state) => state?.pms.find((one) => one.id === pmId) ?? null);
  const personaRev = useLiveRead(device, (state) => (pmId === null ? 0 : state?.personaRev[pmId] ?? 0));
  const phase = useLiveRead(device, (state) => (state ? workerPhaseOf(state, id) : "open"));
  const outcome = useLiveRead(device, (state) => (state && workerOutcomesOf(state, id).at(-1)) ?? null);
  const waiting = useWaitingHere(device, pmId, view ?? null);
  const commands = useMemo(() => ({ send, actions, stop, rewind, retrySend }), [send, actions, stop, rewind, retrySend]);
  const manage = useCallback(() => openManageProviders(device), [openManageProviders, device]);
  const source = useMemo(() => view && pending && ({
    view, session, pending, pm, personaRev, project: conversationName(pm, view.conversation), computer, waiting,
    worker: view.conversation.kind === "worker" ? { phase, outcome } : null,
  }), [view, session, pending, pm, personaRev, computer, waiting, phase, outcome]);
  if (!source) return null;
  const key = conversationKey(device, id);
  return (
    <ChatInput
      device={device}
      source={source}
      commands={commands}
      draft={drafts.of(key)}
      staging={staging.of(key)}
      place={place}
      autoFocus={autoFocus}
      dropZone={dropZone}
      onManageProviders={manage}
      notice={notice}
      onOpenReports={onOpenReports}
    />
  );
}
