import { use, useMemo } from "react";
import type { ReactNode, Ref } from "react";
import { TargetIconButton } from "../../ui/button.tsx";
import { LoadFailed } from "../../ui/empty.tsx";
import { Loader } from "../../ui/loader.tsx";
import { PanelNotice, TargetPanel } from "../../ui/panel.tsx";
import { Folder, MessageSquare, PanelRight, Terminal } from "../../ui/target-icons.ts";
import type { ChatPlace } from "../chat-place.ts";
import { ProjectChat } from "../chat/index.tsx";
import type { SideChats } from "./worker/side-chats.ts";
import { useChatFile } from "./worker/use-chat-file.ts";

/** Router, or the conversation that the address names, under the name of its project. */
export function MainColumn({ place, autoFocus, router, routerActions, name, projects, titlePopup, pmId, sideChats, onOpenWorker, terminal, hasFiles, isFilesShown, onToggleFiles, isWorkShown, focus, onFocusDone, onToggleWork, workButton }: {
  projects: ReactNode;
  titlePopup: ((trigger: ReactNode) => ReactNode) | undefined;
  place: ChatPlace;
  autoFocus: boolean;
  /** What stands here while the address names no project. */
  router: ReactNode;
  routerActions: ReactNode;
  name: string | null;
  pmId: number | null;
  sideChats: SideChats;
  onOpenWorker: (id: number) => void;
  hasFiles: boolean;
  terminal: { shown: boolean; online: boolean; toggle: () => void } | null;
  isFilesShown: boolean;
  onToggleFiles: () => void;
  isWorkShown: boolean;
  /** The message to show and mark, counted so that the same one can be asked for again. */
  focus: { readonly id: number; readonly n: number } | null;
  onFocusDone: () => void;
  onToggleWork: () => void;
  workButton: Ref<HTMLButtonElement>;
}) {
  const asked = useMemo(() => focus && { messageId: focus.id, n: focus.n }, [focus]);
  const openFile = useChatFile(pmId, place.kind === "chat" ? place.target.conversationId : null);
  if (place.kind === "none") return <TargetPanel place="chat" mode="fill" title="Router" actions={<>{projects}{routerActions}</>}>{router}</TargetPanel>;
  if (place.kind !== "chat" || name === null) {
    const body = place.kind === "failed" ? <LoadFailed>{place.text}</LoadFailed> : <Loader size="page" />;
    const fallback = use(PanelNotice);
    return projects ? <TargetPanel place="chat" mode="fill" title="Projects" actions={projects}>{body}</TargetPanel> : <>{!fallback?.side && fallback?.notice}{body}</>;
  }
  return (
    <TargetPanel
      place="chat"
      mode="fill"
      title={name}
      titlePopup={titlePopup}
      actions={
        <>
          {projects}
          {sideChats.available && (
            <TargetIconButton ref={sideChats.header} aria-label="Side chat" aria-pressed={sideChats.isShown} disabled={sideChats.isOff} onClick={sideChats.toggle}>
              <MessageSquare />
            </TargetIconButton>
          )}
          {terminal && <TargetIconButton aria-label="Terminal" aria-pressed={terminal.shown} disabled={!terminal.online} onClick={terminal.toggle}><Terminal /></TargetIconButton>}
          {hasFiles && <TargetIconButton aria-label="Files" aria-pressed={isFilesShown} onClick={onToggleFiles}><Folder /></TargetIconButton>}
          {!isWorkShown && <TargetIconButton ref={workButton} aria-label="Show side panel" onClick={onToggleWork}><PanelRight /></TargetIconButton>}
        </>
      }
    >
      <ProjectChat target={place.target} autoFocus={autoFocus} focus={asked} onFocusDone={onFocusDone} onOpenWorker={onOpenWorker} onOpenFile={openFile} />
    </TargetPanel>
  );
}
