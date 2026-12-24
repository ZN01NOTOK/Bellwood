import { useMemo } from "react";
import { useChatHost } from "../../chat-host.tsx";
import { useLiveRead, useStepsForYou, useWaiting } from "../../data-view.ts";
import type { PmId } from "../../../shared/index.ts";
import { conversationKey } from "../../devices.ts";
import type { DeviceKey } from "../../devices.ts";
import { workerOutcomesOf, workerPhaseOf } from "../../selectors.ts";
import type { ConversationView } from "../../state.ts";
import type { ChatTarget } from "../chat-place.ts";
import { ChatInput } from "./box/ChatInput.tsx";
import type { ChatInputProps } from "./box/ChatInput.tsx";
import { cardsOfWorker, edgeCardsOf } from "./box/edge-cards.ts";
import type { WaitingHere } from "./box/use-edge.ts";
import { useChatSource } from "./ChatMessages.tsx";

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
  const source = useChatSource(device, id);
  const pmId = source?.view.conversation.pmId ?? null;
  const pm = useLiveRead(device, (state) => state?.pms.find((one) => one.id === pmId) ?? null);
  const name = useLiveRead(device, (state) => state?.projects.find((one) => one.pmId === pmId)?.name);
  const personaRev = useLiveRead(device, (state) => (pmId === null ? 0 : state?.personaRev[pmId] ?? 0));
  const phase = useLiveRead(device, (state) => (state ? workerPhaseOf(state, id) : "open"));
  const outcome = useLiveRead(device, (state) => (state && workerOutcomesOf(state, id).at(-1)) ?? null);
  const waiting = useWaitingHere(device, pmId, source?.view ?? null);
  const commands = useMemo(() => ({ send, actions, stop, rewind, retrySend }), [send, actions, stop, rewind, retrySend]);
  if (!source) return null;
  const { view, session, pending } = source;
  const key = conversationKey(device, id);
  const worker = view.conversation.kind === "worker" ? { phase, outcome } : null;
  return (
    <ChatInput
      device={device}
      source={{ view, session, pending, pm, personaRev, project: name ?? pm?.name ?? view.conversation.title, computer, worker, waiting }}
      commands={commands}
      draft={drafts.of(key)}
      staging={staging.of(key)}
      place={place}
      autoFocus={autoFocus}
      dropZone={dropZone}
      onManageProviders={() => openManageProviders(device)}
      notice={notice}
      onOpenReports={onOpenReports}
    />
  );
}
