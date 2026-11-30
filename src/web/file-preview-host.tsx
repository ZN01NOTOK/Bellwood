// Invariant: inside the workbench, clicking any staged image or chat file routes to one pure-white right-hand WorkPanel preview.
import type * as React from "react";
import type { PreviewFile } from "./components/FilePreview.tsx";

export type WorkPanelPreview =
  | {
      origin: "staged";
      file: PreviewFile;
      stagedKey: string;
      conversationKey: string;
      returnLabel: string | null;
    }
  | {
      origin: "conversation";
      file: PreviewFile;
      returnLabel: string | null;
    };

export interface FilePreviewHostApi {
  activePreview: WorkPanelPreview | null;
  openPreview: (preview: WorkPanelPreview) => void;
  closePreview: () => void;
}

/**
 * Precondition: value provides stable openPreview and closePreview callbacks owned by the workbench shell.
 * Postcondition: descendant FileCard, Deliverables, Markdown, WorkerReportText, and Composer triggers open files in the right-hand pure-white WorkPanel.
 */
export function FilePreviewHostProvider(_props: { value: FilePreviewHostApi; children: React.ReactNode }): React.ReactElement {
  throw new Error("Not implemented");
}

/**
 * Postcondition: returns the active workbench FilePreviewHostApi when mounted inside FilePreviewHostProvider, or null for standalone modal fallback.
 */
export function useFilePreviewHost(): FilePreviewHostApi | null {
  throw new Error("Not implemented");
}
