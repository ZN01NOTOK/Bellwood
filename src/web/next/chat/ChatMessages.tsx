import { useEffect, useMemo } from "react";
import type { ConversationId } from "../../../shared/index.ts";
import { sessionOf, visibleSessionOf } from "../../../shared/reminders.ts";
import { useChatHost } from "../../chat-host.tsx";
import { useEnsureConversation, useLiveRead } from "../../data-view.ts";
import { pendingOf } from "../../selectors.ts";
import type { PendingMessage } from "../../state.ts";
import { LoadFailed } from "../../ui/empty.tsx";
import { Loader } from "../../ui/loader.tsx";
import type { ChatTarget } from "../chat-place.ts";
import { ChatLog } from "./ChatLog.tsx";
import type { ChatLogProps } from "./ChatLog.tsx";

const NO_PENDING: readonly PendingMessage[] = [];

/** Reads one conversation and nothing else, so that work elsewhere never draws it again. */
export function useChatSource(device: string, id: ConversationId) {
  const { loadOlder, streams } = useChatHost();
  const view = useLiveRead(device, (state) => state?.conversations[id]);
  const disconnected = useLiveRead(device, state => state?.connection === "reconnecting");
  const running = useLiveRead(device, (state) => (state ? sessionOf(state, id) : null));
  const pending = useLiveRead(device, (state) => (state ? pendingOf(state, id) : NO_PENDING));
  const older = useLiveRead(device, (state) => state?.older[id]);
  const snapshotRev = useLiveRead(device, (state) => state?.snapshotRev ?? 0);
  const session = useMemo(() => {
    if (!running || !view) return null;
    const current = disconnected && running.toolActivity ? { ...running, toolActivity: undefined } : running;
    return visibleSessionOf({ sessions: [current], conversations: { [id]: view }, pending }, id);
  }, [running, view, pending, id, disconnected]);
  return useMemo(() => view && { view, session, pending, older, snapshotRev, streams, loadOlder }, [view, session, pending, older, snapshotRev, streams, loadOlder]);
}

/** The messages of one conversation, with their own scrolling and place. It fills the space that it is given. */
export function ChatMessages({ target, name = "chat", place, end, focus, onFocusDone, onOpenWorker, onOpenFile }: Omit<ChatLogProps, "device" | "source"> & {
  readonly target: ChatTarget;
  /** What it says that it cannot load. */
  readonly name?: "chat" | "Worker" | undefined;
}) {
  const { device, conversationId: id } = target;
  const source = useChatSource(device, id);
  const lookup = useLiveRead(device, (state) => state?.lookups[id]);
  const ensure = useEnsureConversation();
  const isMissing = source === undefined;
  useEffect(() => {
    if (isMissing) ensure(device, id);
  }, [isMissing, ensure, device, id]);
  if (source) return <ChatLog device={device} source={source} place={place} end={end} focus={focus} onFocusDone={onFocusDone} onOpenWorker={onOpenWorker} onOpenFile={onOpenFile} />;
  if (lookup === "error" || lookup === "missing") return <LoadFailed onRetry={() => ensure(device, id)}>Can’t load this {name}</LoadFailed>;
  return <Loader size="page" />;
}
