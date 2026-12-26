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
  const { content, openWorker, close, back, sideChat: { open, header, title, isCurrent, draft } } = column;
  const pm = active?.pm;
  const available = !!pm && pm.archivedAt == null;
  const chats = available ? openSideChatsOfPm(state, pm.id) : NO_CHATS;
  const isShown = content?.kind === "side-chat-draft" ||
    (content?.kind === "worker" && state.conversations[content.conversationId]?.workerKind === "side_chat");
  const blocked = !available ? "Unavailable" : !writable ? (status === "offline" ? "Offline" : "Unavailable") :
    chats.length >= MAX_OPEN_SIDE_CHATS_PER_PM ? `${chats.length} open` : null;
  const start = useCallback((from: "header" | "title") => {
    if (blocked === null) guard(() => open(from));
  }, [guard, open, blocked]);
  const toggle = useCallback(() => {
    if (draft && content?.kind === "reader") back();
    else if (isShown) close();
    else if (chats.length > 0) openWorker(Math.max(...chats.map(({ conversationId }) => conversationId)));
    else start("header");
  }, [draft, content, back, isShown, close, chats, openWorker, start]);
  return { chats, blocked, start, header, title, isShown, toggle, isCurrent, available, isOff: !draft && !isShown && chats.length === 0 && blocked !== null };
}

export type SideChats = ReturnType<typeof useSideChats>;
