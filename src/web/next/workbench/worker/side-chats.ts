import { useCallback } from "react";
import { MAX_OPEN_SIDE_CHATS_PER_PM } from "../../../../shared/index.ts";
import type { ShellContent, ShellModel } from "../../../components/WorkPanelShell.tsx";
import { useDeviceRead } from "../../../data-view.ts";
import type { WorkerEntry } from "../../../selectors.ts";
import { openSideChatsOfPm } from "../../../side-chat-selectors.ts";
import { useUnsavedGuard } from "../../../unsaved-guard.tsx";
import type { RightColumnState } from "../use-right-column.ts";

const NO_CHATS: readonly WorkerEntry[] = [];

export function useSideChats({ state, current }: ShellModel, { active }: ShellContent, column: RightColumnState) {
  const { guard } = useUnsavedGuard();
  const { status, writable } = useDeviceRead(current.key);
  const { content, openWorker, close, sideChat: { open, header, title, hasDraft } } = column;
  const pm = active?.pm;
  const available = !!pm && pm.archivedAt == null;
  const chats = available ? openSideChatsOfPm(state, pm.id) : NO_CHATS;
  const isShown = content?.kind === "side-chat-draft" ||
    (content?.kind === "worker" && state.conversations[content.conversationId]?.workerKind === "side_chat");
  const blocked = !available ? "Unavailable" : !writable ? (status === "offline" ? "Offline" : "Unavailable") :
    chats.length >= MAX_OPEN_SIDE_CHATS_PER_PM ? `${chats.length} open` : null;
  const start = useCallback((_from: "header" | "title") => {
    if (blocked === null) guard(() => open());
  }, [guard, open, blocked]);
  const toggle = useCallback(() => {
    if (isShown) close();
    else if (hasDraft) open();
    else if (chats.length > 0) openWorker(Math.max(...chats.map(({ conversationId }) => conversationId)));
    else start("header");
  }, [hasDraft, open, isShown, close, chats, openWorker, start]);
  return { chats, blocked, start, header, title, isShown, toggle, finished: (id: number) => column.tabs.close("w:" + id), available, isOff: !hasDraft && !isShown && chats.length === 0 && blocked !== null };
}

export type SideChats = ReturnType<typeof useSideChats>;
