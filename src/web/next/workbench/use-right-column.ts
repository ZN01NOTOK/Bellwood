import { useCallback, useLayoutEffect, useRef } from "react";
import type { ConversationId, MessageId } from "../../../shared/index.ts";
import type { ShellContent, ShellModel } from "../../components/WorkPanelShell.tsx";
import { isDeviceWritable } from "../../devices.ts";
import { activate } from "./tabs/list.ts";
import { useTabs } from "./tabs/use-tabs.ts";
import { usePanelVisits } from "../../panel-visits.ts";
import { openCard } from "../../kept-cards.ts";
import { useUnsavedGuard } from "../../unsaved-guard.tsx";
import { useSideDraft } from "./use-side-draft.ts";
import { useTerminalHistory } from "./terminal/terminal-history.ts";
import { panelContentOf } from "./panel-content.ts";
import type { PanelContent } from "./panel-content.ts";

/** Leaves out what the computer does not have yet, or no longer has. */
function availableOf(found: PanelContent | null, { state }: ShellModel, c: ShellContent, hasFiles: boolean): PanelContent | null {
  if (found === null || c.unresolvedProject) return null;
  if (found.kind === "profile" && (!c.profilePage || found.page === "model")) return null;
  if (found.kind === "reader") return found;
  if (state.phase !== "ready" || (found.kind === "files" && !hasFiles) || (found.kind === "profile" && c.profile === null)) return null;
  return found;
}


/** What the right column shows and every way to change it. Whatever leaves a page asks first when something there is not saved. */
export function useRightColumn(model: ShellModel, c: ShellContent, compact = false) {
  const { route, current } = model;
  const { railOpen, toggleRail, openWorkerConversation, openAsk } = c;
  const { guard } = useUnsavedGuard();
  const tabs = useTabs(model, c, compact);
  const { host, position, key, show } = tabs;
  const sideChat = useSideDraft(model, c, tabs);
  const { open, files, remember, work } = usePanelVisits(model, c, host, null, tabs);
  useLayoutEffect(() => {
    if ((key === "work" || key.startsWith("g:")) && work && !work.denied) position.rememberWork(work.visit);
  }, [key, work, position]);
  const content = availableOf(panelContentOf({ route, railOpen, terminal: key === "terminal", preview: host.activePreview, draft: sideChat.draft }), model, c, files !== null);
  const close = useCallback((onClosed?: () => void) => guard(() => {
    show(null);
    onClosed?.();
  }), [guard, show]);
  const toggleWork = () => tabs.open(tabs.recent() ?? "work");
  const back = useCallback(() => guard(() => work?.back()), [guard, work]);
  const pmId = c.active?.pm?.archivedAt == null ? c.active?.pm?.id : undefined;
  const history = useTerminalHistory(model.fleet.devices);
  const online = isDeviceWritable(current.status, current.state);
  const terminal = pmId === undefined || !c.active || c.unresolvedProject || c.routerActive ||
    (route?.device !== undefined && model.routedDevice?.key !== current.key) ? null : {
    device: current.key, pmId, online, history, folders: c.active.folders.filter((folder) => folder.removedAt == null),
  };
  const openTerminal = () => terminal?.online && tabs.open("terminal");
  const openFiles = (folderId?: number) => {
    if (pmId !== undefined) guard(() => folderId === undefined ? tabs.show("files") : open(pmId, folderId));
  };
  const workers = useRef(c.railWorkers);
  useLayoutEffect(() => { workers.current = c.railWorkers; }, [c.railWorkers]);
  const openWorker = useCallback((id: ConversationId) => guard(() => {
    if (key.startsWith("g:")) {
      const keys = [...tabs.list.tabs.keys()];
      let after = key;
      for (const k of keys.slice(keys.indexOf(key) + 1)) {
        if (!k.startsWith("w:") || workers.current.find(w => w.conversationId === Number(k.slice(2)))?.taskGroup?.id !== Number(key.slice(2))) break;
        after = k;
      }
      activate(tabs.list, "w:" + id, undefined, false, after);
    }
    toggleRail(true);
    openWorkerConversation(id);
  }), [guard, toggleRail, openWorkerConversation, key, tabs.list]);
  const openInChat = useCallback((id: MessageId | null, isCovered: boolean, card?: string) => guard(() => {
    if (isCovered) {
      work?.reveal?.();
      toggleRail(false);
    }
    if (id !== null) openAsk(id);
    if (card !== undefined) openCard(card);
  }), [guard, work, toggleRail, openAsk]);

  return { tabs, content, host, work, terminal, openTerminal, files, remember, sideChat, back, close, toggleWork, openFiles, openWorker, openInChat };
}

export type RightColumnState = ReturnType<typeof useRightColumn>;
