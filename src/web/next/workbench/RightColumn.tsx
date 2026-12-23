import type { ShellContent } from "../../components/WorkPanelShell.tsx";
import { Empty } from "../../ui/empty.tsx";
import { TargetPanel } from "../../ui/panel.tsx";
import type { PanelContent } from "./panel-content.ts";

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
export function RightColumn({ content, shell, onBack, onClose }: {
  content: PanelContent;
  shell: ShellContent;
  /** Left out where there is nothing to go back to. */
  onBack: (() => void) | undefined;
  onClose: () => void;
}) {
  return (
    <TargetPanel title={titleOf(content, shell)} mode="fill" onBack={onBack} onClose={onClose}>
      <Empty>Not ready yet</Empty>
    </TargetPanel>
  );
}
