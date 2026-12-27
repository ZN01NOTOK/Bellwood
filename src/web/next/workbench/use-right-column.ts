import { useCallback, useEffect, useRef } from "react";
import type { ConversationId, MessageId } from "../../../shared/index.ts";
import type { ShellContent, ShellModel } from "../../components/WorkPanelShell.tsx";
import { isDeviceWritable, routeDeviceOf } from "../../devices.ts";
import { useWorkPanelPreview } from "../../file-preview-host.tsx";
import { usePanelVisits } from "../../panel-visits.ts";
import { openCard } from "../../kept-cards.ts";
import { routeHash } from "../../route.ts";
import { useUnsavedGuard } from "../../unsaved-guard.tsx";
import { useSideChatNavigation } from "../../use-side-chat.ts";
import type { SideChatNavigation } from "../../use-side-chat.ts";
import { useWorkReference } from "../../use-work-reference.ts";
import { useTerminalHistory } from "./terminal/terminal-history.ts";
import { panelContentOf } from "./panel-content.ts";
import type { PanelContent } from "./panel-content.ts";

/** Leaves out what the computer does not have yet, or no longer has. */
function availableOf(found: PanelContent | null, { state }: ShellModel, c: ShellContent, hasFiles: boolean): PanelContent | null {
  if (found === null || c.unresolvedProject) return null;
  if (found.kind === "reader") return found;
  if (state.phase !== "ready" || (found.kind === "files" && !hasFiles) || (found.kind === "profile" && c.profile === null)) return null;
  return found;
}

function useDraftNavigation(navigation: SideChatNavigation) {
  const { open, draft, discard } = navigation;
  const header = useRef<HTMLButtonElement>(null);
  const title = useRef<HTMLButtonElement>(null);
  const origin = useRef<"header" | "title">("header");
  const returning = useRef(false);
  const start = useCallback((from: "header" | "title") => {
    origin.current = from;
    open();
  }, [open]);
  const back = useCallback(() => {
    returning.current = true;
    discard();
  }, [discard]);
  useEffect(() => {
    if (draft || !returning.current) return;
    returning.current = false;
    const trigger = origin.current === "header" ? header.current : title.current;
    // Let the discard dialog unmount before restoring focus.
    queueMicrotask(() => trigger?.focus({ preventScroll: true }));
  }, [draft]);
  return { ...navigation, header, title, open: start, back };
}

/** What the right column shows and every way to change it. Whatever leaves a page asks first when something there is not saved. */
export function useRightColumn(model: ShellModel, c: ShellContent) {
  const { route, current, navigation, navigate } = model;
  const { repairPage } = navigation;
  const { activeId, railOpen, toggleRail, openWorkerConversation, openAsk } = c;
  const { guard } = useUnsavedGuard();
  const under = panelContentOf({ route, railOpen });
  const opened = useWorkPanelPreview(`${navigation.nav.pageId}/${route ? routeHash(route) : ""}/${current.key}/${activeId}`, under && "Back");
  const sideChat = useDraftNavigation(useSideChatNavigation(model, c, railOpen, opened));
  const { draft, draftPreview, discard, back: leaveDraft } = sideChat;
  const host = draft || draftPreview.activePreview ? draftPreview : opened;
  const { open, files, remember, work, openGroup, terminal: { shown, open: showTerminal, clear: clearTerminal } } = usePanelVisits(model, c, opened, null, true);
  const content = availableOf(panelContentOf({ route, railOpen, terminal: shown, preview: host.activePreview, draft }), model, c, files !== null);

  const { closePreview } = opened;
  const uncover = useCallback(() => {
    closePreview();
    discard();
  }, [closePreview, discard]);
  const toConversation = useCallback(() => {
    if (route === null || route.view === "conversation") return;
    if (activeId === null) {
      if (route.view === "worker") repairPage({ view: "router" });
      return;
    }
    navigate({ view: "conversation", id: activeId, ...routeDeviceOf(current.key) });
  }, [activeId, route, current.key, navigate, repairPage]);
  const showWork = useCallback(() => guard(() => {
    uncover();
    clearTerminal();
    if (activeId !== null) toggleRail(true);
    toConversation();
  }), [guard, uncover, clearTerminal, activeId, toggleRail, toConversation]);

  const isWork = content?.kind === "work";
  const reference = useWorkReference(model, to => {
    if (to.device === current.key) {
      if (to.kind === "worker" && content?.kind === "worker" && content.conversationId === to.conversationId) return;
      const target = work?.visit.target;
      if (to.kind === "group" && isWork && work?.pmId === to.pmId && target?.view === "group" && target.groupId === to.first.group.id) return;
    }
    uncover();
    if (to.kind === "group") openGroup(to);
    else c.openDeviceWorker(to.device, to.conversationId);
  }, sideChat.start, content?.kind);
  /** Closes the whole column and keeps it closed. Router has only the reader to close. */
  const close = useCallback((onClosed?: () => void) => guard(() => {
    uncover();
    clearTerminal();
    if (isWork) work?.reset();
    if (activeId !== null) toggleRail(false);
    toConversation();
    onClosed?.();
  }), [guard, uncover, clearTerminal, isWork, work, activeId, toggleRail, toConversation]);

  const toggleWork = useCallback(() => {
    if (!isWork) return showWork();
    guard(() => {
      work?.reset();
      toggleRail(false);
    });
  }, [isWork, showWork, guard, work, toggleRail]);

  const { closePreview: closeReader, activePreview } = host;
  const { backToPreviousPage } = navigation;
  const back = useCallback(() => {
    if (activePreview) closeReader();
    else guard(() => {
      if (draft) leaveDraft();
      else if (isWork) work?.back();
      else if (!backToPreviousPage()) showWork();
    });
  }, [activePreview, closeReader, guard, draft, leaveDraft, isWork, work, backToPreviousPage, showWork]);

  const pmId = c.active?.pm?.archivedAt == null ? c.active?.pm?.id : undefined;
  const history = useTerminalHistory(model.fleet.devices);
  const online = isDeviceWritable(current.status, current.state);
  const terminal = pmId === undefined || !c.active || c.unresolvedProject || c.routerActive ||
    (route?.device !== undefined && model.routedDevice?.key !== current.key) ? null : {
    device: current.key, pmId, online, history, folders: c.active.folders.filter((folder) => folder.removedAt == null),
  };
  const openTerminal = () => {
    if (!terminal?.online) return;
    guard(() => {
      uncover();
      showTerminal();
    });
  };
  const openFiles = useCallback((folderId?: number) => {
    if (pmId === undefined) return;
    guard(() => {
      discard();
      open(pmId, folderId);
    });
  }, [pmId, guard, discard, open]);
  const openWorker = useCallback((id: ConversationId) => guard(() => {
    uncover();
    toggleRail(true);
    openWorkerConversation(id);
  }), [guard, uncover, toggleRail, openWorkerConversation]);

  /** Shows a message in the conversation, or a card on its message box. A column that covers it closes, and Back in the browser returns to the page that was open. */
  const openInChat = useCallback((id: MessageId | null, isCovered: boolean, card?: string) => guard(() => {
    if (isCovered) {
      work?.reveal?.();
      toggleRail(false);
    }
    if (id !== null) openAsk(id);
    if (card !== undefined) openCard(card);
  }), [guard, work, toggleRail, openAsk]);

  const canGoBack = content?.kind === "terminal" || (isWork && work !== null && work.visit.target.view !== "overview") || content?.kind === "worker" || content?.kind === "side-chat-draft" ||
    (content?.kind === "reader" && (shown || under !== null || draft !== null || (host !== opened && opened.activePreview !== null)));
  return { content, host, work, terminal, openTerminal, files, remember, sideChat, reference, canGoBack, back, close, uncover, toggleWork, openFiles, openWorker, openInChat };
}

export type RightColumnState = ReturnType<typeof useRightColumn>;
