import type { ShellContent, ShellModel } from "../../components/WorkPanelShell.tsx";
import { projectDeviceLabel } from "../../devices.ts";
import { Empty } from "../../ui/empty.tsx";
import { TargetPanel } from "../../ui/panel.tsx";
import { NewSideChat, SideChat, WorkerChat } from "../chat/index.tsx";
import { FilesPage } from "./files/FilesPage.tsx";
import { ReaderPage } from "./files/ReaderPage.tsx";
import type { PanelContent } from "./panel-content.ts";
import { ProfilePage } from "./ProfilePage.tsx";
import type { RightColumnState } from "./use-right-column.ts";
import { TerminalPage } from "./terminal/TerminalPage.tsx";
import type { OpenCard } from "./work/needs-you.ts";
import { WorkPage } from "./work/WorkPage.tsx";
import type { SideChats } from "./worker/side-chats.ts";
import { useChatFile } from "./worker/use-chat-file.ts";
import { WorkerPage } from "./worker/WorkerPage.tsx";

/** One page of the right column. Each finished page takes over its kind and draws its own header. */
export function RightColumn({ content, model, shell, sideChats, start, terminal, files, onFilesLocation, onBrowseFolder, onOpenWorker, onOpenMessage, onOpenCard, onBack, onClose }: {
  content: PanelContent;
  sideChats: SideChats;
  start: RightColumnState["sideChat"]["start"];
  model: ShellModel;
  shell: ShellContent;
  terminal: RightColumnState["terminal"];
  /** The visit to the files of this project, while the address names one. */
  files: RightColumnState["files"];
  onFilesLocation: RightColumnState["remember"];
  onBrowseFolder: (folderId: number) => void;
  onOpenWorker: (conversationId: number) => void;
  onOpenMessage: (messageId: number) => void;
  onOpenCard: OpenCard;
  /** Left out where there is nothing to go back to. */
  onBack: (() => void) | undefined;
  onClose: () => void;
}) {
  const openFile = useChatFile(shell.workerView?.conversation.pmId ?? null, content.kind === "worker" ? content.conversationId : null);
  if (content.kind === "worker" || content.kind === "side-chat-draft") {
    return (
      <WorkerPage
        key={model.current.key}
        content={content}
        model={model}
        shell={shell}
        sideChats={sideChats}
        onOpenWorker={onOpenWorker}
        onBack={onBack}
        onClose={onClose}
        chat={(source, notice) => {
          if (source.kind === "draft") return start && <NewSideChat start={start} />;
          if (source.kind === "side-chat") {
            return <SideChat target={source.target} notice={notice} onOpenWorker={onOpenWorker} onOpenFile={openFile} />;
          }
          return <WorkerChat target={source.target} notice={notice} onOpenReports={source.onOpenReports} onOpenWorker={onOpenWorker} onOpenFile={openFile} />;
        }}
      />
    );
  }
  if (content.kind === "profile" && shell.profile !== null) {
    return <ProfilePage model={model} shell={shell} pm={shell.profile} page={content.page} onBrowseFolder={onBrowseFolder} onClose={onClose} />;
  }
  if (content.kind === "terminal" && terminal) {
    return <TerminalPage key={`${terminal.device}:${terminal.pmId}`} project={terminal} onBack={onBack} onClose={onClose} />;
  }
  if (content.kind === "work") {
    const { current, fleet } = model;
    return (
      <WorkPage
        key={`${current.key}/${shell.activeId}`}
        workers={shell.railWorkers}
        graphs={shell.active?.pm?.archivedAt == null ? shell.railGraphs : []}
        pmId={shell.active?.pm?.id}
        onNeedWorkers={shell.ensureWorkers}
        deviceName={projectDeviceLabel(current, fleet.devices)}
        onBack={onBack}
        onClose={onClose}
        onOpenWorker={onOpenWorker}
        onOpenMessage={onOpenMessage}
        onOpenCard={onOpenCard}
      />
    );
  }
  if (content.kind === "reader") return <ReaderPage preview={content.preview} onBack={onBack} onClose={onClose} />;
  if (content.kind === "files" && files !== null) {
    return <FilesPage key={files.key} deviceKey={model.current.key} files={files} onLocationChange={onFilesLocation} onBack={onBack} onClose={onClose} />;
  }
  return (
    <TargetPanel title={content.kind === "terminal" ? "Terminal" : content.kind === "files" ? "Files" : "Profile"} mode="fill" onBack={onBack} onClose={onClose}>
      <Empty>{content.kind === "terminal" ? "Terminal unavailable" : content.kind === "files" ? "No folders" : "Project unavailable"}</Empty>
    </TargetPanel>
  );
}
