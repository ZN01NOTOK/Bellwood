import type * as React from "react";
import type { PmId, ProjectFileEntry, ProjectFolderId } from "../../shared/index.ts";

// Invariant: ProjectFileViewer renders a single read-only project file inside WorkPanel using FileViewerBody, with Back to directory, optional Expand to full FilePreview modal, and secondary actions tucked cleanly in a compact menu.

export interface ProjectFileViewerProps {
  layout: "side" | "page";
  pmId: PmId;
  folderId: ProjectFolderId;
  entry: ProjectFileEntry;
  onBack: () => void;
  onClose?: () => void;
}

/**
 * Precondition: entry.kind === "file" and belongs to folderId under pmId; rendered inside DeviceScope.
 * Postcondition: displays WorkPanelDetailHeader (Back arrow, filename, Source/Preview for Markdown, Copy for text, Expand to modal FilePreview, overflow menu with Download and local-only Show in Finder / Open, and Close) above FileViewerBody.
 */
export function ProjectFileViewer(_props: ProjectFileViewerProps): React.ReactElement {
  throw new Error("Not implemented");
}
