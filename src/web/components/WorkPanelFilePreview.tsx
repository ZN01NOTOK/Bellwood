import { memo, useState } from "react";
import { DeviceScope } from "../device-scope.tsx";
import type { WorkPanelPreview } from "../file-preview-host.tsx";
import { PanelBody } from "../ui/panel.tsx";
import type { PreviewFile } from "./FilePreview.tsx";
import { FileViewerBody } from "./FileViewerBody.tsx";
import { WorkPanel, WorkPanelDetailHeader } from "./WorkPanel.tsx";

interface ReaderProps {
  position?: { top: number; left: number };
  layout: "page";
  file: PreviewFile;
  onBack?: () => void;
  backLabel?: string;
  onClose: () => void;
}

export function WorkPanelReader({ layout, file, onBack, backLabel, onClose, position }: ReaderProps) {
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  return (
    <WorkPanel layout={layout} label={file.name} header={
      <WorkPanelDetailHeader title={<h1 title={file.name} className="type-panel-title truncate text-foreground">{file.name}</h1>}
        onBack={onBack ?? onClose} backLabel={backLabel ?? "Back"}
        actions={<div ref={setToolbar} data-file-toolbar className="flex shrink-0 items-center gap-1" />} />
    }>
      <PanelBody mode="edge">
        <FileViewerBody file={file} toolbar={toolbar} position={position} />
      </PanelBody>
    </WorkPanel>
  );
}

export const WorkPanelFilePreview = memo(function WorkPanelFilePreview({ preview, ...props }: Omit<ReaderProps, "file"> & { preview: WorkPanelPreview }) {
  const reader = <WorkPanelReader key={preview.file.url} {...props} file={preview.file} backLabel={preview.returnLabel ?? "Back"} />;
  return preview.origin === "conversation" && preview.scope ? <DeviceScope {...preview.scope}>{reader}</DeviceScope> : reader;
});
