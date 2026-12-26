import { useCallback, useLayoutEffect, useRef } from "react";
import { UI_TARGET } from "../../../shared/ui-target.ts";
import type { ShellContent, ShellModel } from "../../components/WorkPanelShell.tsx";
import { FilePreviewHostProvider } from "../../file-preview-host.tsx";
import { SHELL_CHAT_MIN_REM, SHELL_LIST_REM, SHELL_PANEL_REM } from "../../limits.ts";
import { usePaneWidths } from "../../pane-widths.ts";
import { desktopPanePresentationOf, useDesktopShellFloor, useDesktopViewportFit } from "../../shell-layout.ts";
import { AreaRoot } from "../../ui/area.tsx";
import { TargetIconButton } from "../../ui/button.tsx";
import { Popover, PopoverTrigger, TargetPopoverContent } from "../../ui/popover.tsx";
import { PanelActions } from "../../ui/panel.tsx";
import { PanelLeftOpen } from "../../ui/target-icons.ts";
import { TargetPane, TargetPaneGroup, TargetPaneHandle } from "../../ui/panes.tsx";
import { useTerminalShortcut } from "../../use-project-terminal.ts";
import { WorkContext } from "../../work-visit.ts";
import type { ChatPlace } from "../chat-place.ts";
import { RouterPage } from "../chat/index.tsx";
import "./layout.css";
import { NewProject } from "./create/NewProject.tsx";
import { ProjectList } from "./left/ProjectList.tsx";
import { ProjectNotice } from "./left/ProjectNotice.tsx";
import { useProjectNavigation } from "./left/use-project-navigation.ts";
import { MainColumn } from "./MainColumn.tsx";
import { RightColumn } from "./RightColumn.tsx";
import { RouterCapabilities } from "./RouterCapabilities.tsx";
import { useRightColumn } from "./use-right-column.ts";
import { useSideChats } from "./worker/side-chats.ts";

const { columns } = UI_TARGET.rhythmRem;

/** Keeps the keyboard on the page when a column goes away: into the right column when it covers the conversation, and to its button when it closes. */
function useColumnFocus(isCovered: boolean, isClosed: boolean) {
  const main = useRef<HTMLDivElement>(null);
  const right = useRef<HTMLDivElement>(null);
  const workButton = useRef<HTMLButtonElement>(null);
  const wasClosedHere = useRef(false);
  useLayoutEffect(() => {
    if (isCovered && main.current?.contains(document.activeElement)) right.current?.querySelector<HTMLElement>('button:not([aria-haspopup="dialog"])')?.focus({ preventScroll: true });
  }, [isCovered]);
  useLayoutEffect(() => {
    if (!isClosed || !wasClosedHere.current) return;
    wasClosedHere.current = false;
    workButton.current?.focus({ preventScroll: true });
  }, [isClosed]);
  const markClosed = useCallback(() => {
    wasClosedHere.current = true;
  }, []);
  return { main, right, workButton, markClosed };
}

/** The main window of the new desktop: projects, the conversation and one page beside it. Widths change around the last two, which stay mounted. */
export function Workbench({ model, content, place }: { model: ShellModel; content: ShellContent; place: ChatPlace }) {
  const { dragged, commit, reset } = usePaneWidths((store) => store);
  const { remPx } = useDesktopShellFloor("chat-panel");
  const fit = useDesktopViewportFit(remPx);
  const column = useRightColumn(model, content);
  const sideChats = useSideChats(model, content, column);
  const { content: shown, close, openInChat } = column;
  const isOpen = shown !== null;
  const { showListColumn, showChatColumn } = desktopPanePresentationOf(fit, isOpen);
  const isCovered = !showChatColumn;
  const chatRem = fit === "compact" ? 0 : SHELL_CHAT_MIN_REM;
  const panelRem = isCovered ? 0 : SHELL_PANEL_REM.min;
  const { main, right, workButton, markClosed } = useColumnFocus(isCovered, !isOpen);
  const closeColumn = useCallback(() => close(markClosed), [close, markClosed]);
  const showMessage = useCallback((id: number) => openInChat(id, isCovered), [openInChat, isCovered]);
  const showCard = useCallback((key: string, id: number | null) => openInChat(id, isCovered, key), [openInChat, isCovered]);
  const isFilesShown = shown?.kind === "files";
  const isTerminal = shown?.kind === "terminal";
  const toggleTerminal = isTerminal ? closeColumn : column.openTerminal;
  const terminal = place.kind === "chat" ? column.terminal : null;
  useTerminalShortcut(toggleTerminal, !terminal?.online || !!model.navigation.nav.settings);
  const floating = !showListColumn;
  const list = useProjectNavigation(model, content, column.uncover, floating);
  const pm = content.active?.pm;
  const projects = <ProjectList model={model} shell={content} actions={list.actions} floating={floating} routerRef={list.routerRef} />;
  const toggle = floating && (
    <Popover open={list.open} onOpenChange={list.setOpen}>
      <PopoverTrigger asChild>
        <TargetIconButton ref={list.trigger} aria-label="Open projects"><PanelLeftOpen /></TargetIconButton>
      </PopoverTrigger>
      <TargetPopoverContent
        align="start"
        aria-label="Projects"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (document.activeElement?.closest('[role="dialog"], [role="alertdialog"]')) return;
          (list.trigger.current ?? list.routerRef.current ?? right.current?.querySelector("button"))?.focus({ preventScroll: true });
        }}
      >
        <div className="nw-projects flex flex-col">{projects}</div>
      </TargetPopoverContent>
    </Popover>
  );
  return (
    <AreaRoot area="workbench">
      <FilePreviewHostProvider value={column.host}>
        <WorkContext.Provider value={column.work}>
          <TargetPaneGroup id="workbench">
            {showListColumn && (
              <TargetPane key="list" id="list" surface="side" defaultRem={dragged.list ?? columns.left} minRem={SHELL_LIST_REM.min} maxRem={SHELL_LIST_REM.max} onCommit={(rem) => commit("list", rem)}>
                {projects}
              </TargetPane>
            )}
            {showListColumn && <TargetPaneHandle key="list-handle" label="Resize project list" line={false} onReset={() => reset("list")} />}
            <TargetPane key="project" id="project" minRem={chatRem + (isOpen ? panelRem : 0)}>
              <TargetPaneGroup id="project-columns">
                <TargetPane key="chat" id="chat" leads={floating && !isCovered} headless={place.kind !== "none" && (place.kind !== "chat" || !content.active)} minRem={chatRem} maxRem={isCovered ? 0 : undefined}>
                  <div inert={isCovered} className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
                    <div ref={main} className={isCovered ? "nw-covered flex min-h-0 flex-1 flex-col" : "relative flex min-h-0 min-w-0 flex-1 flex-col"}>
                      <MainColumn
                        place={place}
                        router={<RouterPage content={content} devices={model.fleet.devices} selfId={model.fleet.selfId} />}
                        routerActions={<RouterCapabilities key={content.routerHost.key} host={content.routerHost} client={content.clientForDevice(content.routerHost.key)} onOpenSettings={() => content.openSettingsSection("capabilities", content.routerHost.key, "router")} />}
                        pmId={pm?.id ?? null}
                        sideChats={sideChats}
                        onOpenWorker={column.openWorker}
                        projects={!isCovered && toggle}
                        onTitle={pm ? () => list.actions.info(model.current.key, pm.id) : undefined}
                        name={content.active?.name ?? null}
                        hasFiles={!!pm && pm.archivedAt == null && !!content.active?.folders.some(folder => folder.removedAt == null)}
                        terminal={terminal && { shown: isTerminal, online: terminal.online, toggle: toggleTerminal }}
                        isFilesShown={isFilesShown}
                        onToggleFiles={() => (isFilesShown ? close() : column.openFiles())}
                        isWorkShown={shown?.kind === "work"}
                        focus={content.focus}
                        onFocusDone={content.clearFocus}
                        onToggleWork={column.toggleWork}
                        workButton={workButton}
                      />
                      {!list.open && !isCovered && <ProjectNotice shell={content} />}
                    </div>
                  </div>
                </TargetPane>
                {isOpen && !isCovered && <TargetPaneHandle key="panel-handle" label="Resize side panel" onReset={() => reset("panel")} />}
                {isOpen && (
                  <TargetPane
                    key="panel"
                    id="panel"
                    leads={isCovered}
                    defaultRem={dragged.panel ?? columns.right}
                    minRem={panelRem}
                    maxRem={isCovered ? undefined : SHELL_PANEL_REM.max}
                    onCommit={(rem) => commit("panel", rem)}
                  >
                    <div ref={right} className="flex min-h-0 min-w-0 flex-1 flex-col">
                      <PanelActions value={isCovered && toggle}>
                        <RightColumn
                          content={shown}
                          sideChats={sideChats}
                          start={column.sideChat.start}
                          model={model}
                          shell={content}
                          terminal={column.terminal}
                          files={column.files}
                          onFilesLocation={column.remember}
                          onBrowseFolder={column.openFiles}
                          onOpenWorker={column.openWorker}
                          onOpenMessage={showMessage}
                          onOpenCard={showCard}
                          onBack={column.canGoBack ? column.back : undefined}
                          onClose={closeColumn}
                        />
                      </PanelActions>
                    </div>
                  </TargetPane>
                )}
              </TargetPaneGroup>
            </TargetPane>
          </TargetPaneGroup>
          {content.creating && (
            <NewProject key={content.creationDevice} devices={content.newPmDevices} defaultDevice={content.creationDevice}
              visible={model.navigation.nav.settings === null}
              onCreated={list.created}
              onClose={list.closeCreation}
              onProviders={device => content.openSettingsSection("providers", device)} />
          )}
        </WorkContext.Provider>
      </FilePreviewHostProvider>
    </AreaRoot>
  );
}
