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

export function FilePreview({ file, open, onOpenChange }: { file: PreviewFile; open: boolean; onOpenChange: (open: boolean) => void }) {
  const kind = previewKindOfFile(file);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title={file.name} className={cn(FILLS_WINDOW.has(kind) ? "h-[90vh] w-[90vw] max-w-none" : ZOOM_DIALOG, "gap-3 overflow-hidden")}>
        <FileViewerBody file={file} />
      </DialogContent>
    </Dialog>
  );
}
