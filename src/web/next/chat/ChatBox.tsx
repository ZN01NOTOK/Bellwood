import { useMemo } from "react";
import { useChatHost } from "../../chat-host.tsx";
import { useLiveRead, useWaiting } from "../../data-view.ts";
import { conversationKey } from "../../devices.ts";
import { workerOutcomesOf, workerPhaseOf } from "../../selectors.ts";
import type { ChatTarget } from "../chat-place.ts";
import { ChatInput } from "./box/ChatInput.tsx";
import type { ChatInputProps } from "./box/ChatInput.tsx";
import { useChatSource } from "./ChatMessages.tsx";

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
  const cards = useWaiting(device, pmId);
  // A list that may be longer gives no number to show.
  const waiting = place === "main" && cards.complete ? cards.data?.filter((card) => card.conversationId === id).length : undefined;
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
