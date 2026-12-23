import type { ShellContent, ShellModel } from "../../components/WorkPanelShell.tsx";
import { Empty } from "../../ui/empty.tsx";
import { TargetPanel } from "../../ui/panel.tsx";
import { FilesPage } from "./files/FilesPage.tsx";
import { ReaderPage } from "./files/ReaderPage.tsx";
import type { PanelContent } from "./panel-content.ts";
import { ProfilePage } from "./ProfilePage.tsx";
import type { RightColumnState } from "./use-right-column.ts";

function titleOf(content: PanelContent, c: ShellContent): string {
  switch (content.kind) {
    case "reader": return content.preview.file.name;
    case "side-chat-draft": return "New side chat";
    case "files": return "Files";
    case "worker": return c.workerView?.conversation.title ?? c.workerLine?.title ?? "Worker";
    case "profile": return c.profile?.name ?? "Profile";
    case "terminal": return "Terminal";
    case "work": return "Work";
  }
}

/** One page of the right column. Each finished page takes over its kind and draws its own header. */
export function RightColumn({ content, model, shell, files, onFilesLocation, onBrowseFolder, onBack, onClose }: {
  content: PanelContent;
  model: ShellModel;
  shell: ShellContent;
  /** The visit to the files of this project, while the address names one. */
  files: RightColumnState["files"];
  onFilesLocation: RightColumnState["remember"];
  onBrowseFolder: (folderId: number) => void;
  /** Left out where there is nothing to go back to. */
  onBack: (() => void) | undefined;
  onClose: () => void;
}) {
  if (content.kind === "profile" && shell.profile !== null) {
    return <ProfilePage model={model} shell={shell} pm={shell.profile} page={content.page} onBrowseFolder={onBrowseFolder} onClose={onClose} />;
  }
  if (content.kind === "reader") return <ReaderPage preview={content.preview} onBack={onBack} onClose={onClose} />;
  if (content.kind === "files" && files !== null) {
    return <FilesPage key={files.key} deviceKey={model.current.key} files={files} onLocationChange={onFilesLocation} onBack={onBack} onClose={onClose} />;
  }
  return (
    <TargetPanel title={titleOf(content, shell)} mode="fill" onBack={onBack} onClose={onClose}>
      <Empty>Not ready yet</Empty>
    </TargetPanel>
  );
}
