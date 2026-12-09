import { useState } from "react";
import type { PreviewKind } from "../../shared/index.ts";
import type { FileActionTarget } from "../client.ts";
import { cn } from "../lib/utils.ts";
import { Dialog, DialogContent, ZOOM_DIALOG } from "../ui/dialog.tsx";
import { previewKindOfFile } from "./FileActions.tsx";
import { FileViewerBody } from "./FileViewerBody.tsx";
export { resolveInlinePreviewUrl as inlineUrl } from "./FileActions.tsx";

export interface PreviewFile {
  name: string;
  mime: string;
  size: number | null;
  url: string;
  target: FileActionTarget | null;
}

const FILLS_WINDOW: ReadonlySet<PreviewKind> = new Set(["pdf", "html", "video", "image"]);
const READING_DIALOG = "h-[90vh] w-[min(92vw,60rem)] max-w-none";

function dialogSize(kind: PreviewKind): string {
  if (FILLS_WINDOW.has(kind)) return "h-[90vh] w-[90vw] max-w-none";
  return kind === "markdown" ? READING_DIALOG : ZOOM_DIALOG;
}

export function FilePreview({ file, open, onOpenChange }: { file: PreviewFile; open: boolean; onOpenChange: (open: boolean) => void }) {
  const kind = previewKindOfFile(file);
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title={file.name} titleClassName="truncate border-b border-border py-5 pr-36 pl-5" className={cn(dialogSize(kind), "gap-0 overflow-hidden p-0")}>
        {/* Sits beside the dialog's own Close, which is pinned at top-4 right-3. */}
        <div ref={setToolbar} data-file-toolbar className="absolute top-4 right-12 flex items-center gap-1" />
        <FileViewerBody file={file} toolbar={toolbar} />
      </DialogContent>
    </Dialog>
  );
}
