import { useCallback, useLayoutEffect, useRef } from "react";
import { UI_TARGET } from "../../../shared/ui-target.ts";
import type { ShellContent, ShellModel } from "../../components/WorkPanelShell.tsx";
import { FilePreviewHostProvider } from "../../file-preview-host.tsx";
import { SHELL_CHAT_MIN_REM, SHELL_LIST_REM, SHELL_PANEL_REM } from "../../limits.ts";
import { usePaneWidths } from "../../pane-widths.ts";
import { desktopPanePresentationOf, useDesktopShellFloor, useDesktopViewportFit } from "../../shell-layout.ts";
import { AreaRoot } from "../../ui/area.tsx";
import { Empty } from "../../ui/empty.tsx";
import { TargetPane, TargetPaneGroup, TargetPaneHandle } from "../../ui/resizable.tsx";
import { useTerminalShortcut } from "../../use-project-terminal.ts";
import { WorkContext } from "../../work-visit.ts";
import type { ChatPlace } from "../chat-place.ts";
import "./layout.css";
import { MainColumn } from "./MainColumn.tsx";
import { RightColumn } from "./RightColumn.tsx";
import { useRightColumn } from "./use-right-column.ts";

const { columns } = UI_TARGET.rhythmRem;

/** Keeps the keyboard on the page when a column goes away: into the right column when it covers the conversation, and to its button when it closes. */
function useColumnFocus(isCovered: boolean, isClosed: boolean) {
  const main = useRef<HTMLDivElement>(null);
  const right = useRef<HTMLDivElement>(null);
  const workButton = useRef<HTMLButtonElement>(null);
  const wasClosedHere = useRef(false);
  useLayoutEffect(() => {
    if (isCovered && main.current?.contains(document.activeElement)) right.current?.querySelector("button")?.focus({ preventScroll: true });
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
  const { content: shown, close, openMessage } = column;
  const isOpen = shown !== null;
  const { showListColumn, showChatColumn } = desktopPanePresentationOf(fit, isOpen);
  const isCovered = !showChatColumn;
  const chatRem = fit === "compact" ? 0 : SHELL_CHAT_MIN_REM;
  const panelRem = isCovered ? 0 : SHELL_PANEL_REM.min;
  const { main, right, workButton, markClosed } = useColumnFocus(isCovered, !isOpen);
  const closeColumn = useCallback(() => close(markClosed), [close, markClosed]);
  const showMessage = useCallback((id: number) => openMessage(id, isCovered), [openMessage, isCovered]);
  const isFilesShown = shown?.kind === "files";
  const isTerminal = shown?.kind === "terminal";
  const toggleTerminal = isTerminal ? closeColumn : column.openTerminal;
  const terminal = place.kind === "chat" ? column.terminal : null;
  useTerminalShortcut(toggleTerminal, !terminal?.online || !!model.navigation.nav.settings);
  return (
    <AreaRoot area="workbench">
      <FilePreviewHostProvider value={column.host}>
        <WorkContext.Provider value={column.work}>
          <TargetPaneGroup id="workbench">
            {showListColumn && (
              <TargetPane key="list" id="list" defaultRem={dragged.list ?? columns.left} minRem={SHELL_LIST_REM.min} maxRem={SHELL_LIST_REM.max} onCommit={(rem) => commit("list", rem)}>
                <nav aria-label="Projects" className="flex min-h-0 min-w-0 flex-1 flex-col"><Empty>Not ready yet</Empty></nav>
              </TargetPane>
            )}
            {showListColumn && <TargetPaneHandle key="list-handle" label="Resize project list" line={false} onReset={() => reset("list")} />}
            <TargetPane key="project" id="project" minRem={chatRem + (isOpen ? panelRem : 0)}>
              <TargetPaneGroup id="project-columns">
                <TargetPane key="chat" id="chat" minRem={chatRem} maxRem={isCovered ? 0 : undefined}>
                  <div inert={isCovered} className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
                    <div ref={main} className={isCovered ? "nw-covered flex min-h-0 flex-1 flex-col" : "flex min-h-0 min-w-0 flex-1 flex-col"}>
                      <MainColumn
                        place={place}
                        name={content.active?.name ?? null}
                        isArchived={content.active?.pm?.archivedAt != null}
                        terminal={terminal && { shown: isTerminal, online: terminal.online, toggle: toggleTerminal }}
                        isFilesShown={isFilesShown}
                        onToggleFiles={() => (isFilesShown ? close() : column.openFiles())}
                        isWorkShown={shown?.kind === "work"}
                        focus={content.focus}
                        onFocusDone={content.clearFocus}
                        onToggleWork={column.toggleWork}
                        workButton={workButton}
                      />
                    </div>
                  </div>
                </TargetPane>
                {isOpen && !isCovered && <TargetPaneHandle key="panel-handle" label="Resize side panel" onReset={() => reset("panel")} />}
                {isOpen && (
                  <TargetPane
                    key="panel"
                    id="panel"
                    defaultRem={dragged.panel ?? columns.right}
                    minRem={panelRem}
                    maxRem={isCovered ? undefined : SHELL_PANEL_REM.max}
                    onCommit={(rem) => commit("panel", rem)}
                  >
                    <div ref={right} className="flex min-h-0 min-w-0 flex-1 flex-col">
                      <RightColumn
                        content={shown}
                        model={model}
                        shell={content}
                        terminal={column.terminal}
                        files={column.files}
                        onFilesLocation={column.remember}
                        onBrowseFolder={column.openFiles}
                        onOpenWorker={column.openWorker}
                        onOpenMessage={showMessage}
                        onBack={column.canGoBack ? column.back : undefined}
                        onClose={closeColumn}
                      />
                    </div>
                  </TargetPane>
                )}
              </TargetPaneGroup>
            </TargetPane>
          </TargetPaneGroup>
        </WorkContext.Provider>
      </FilePreviewHostProvider>
    </AreaRoot>
  );
}
