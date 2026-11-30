import type * as React from "react";
import type { PmId, ProjectFolder, ProjectFolderId } from "../../shared/index.ts";

// Invariant: FilesEntryButton stays visually quiet at rest (hidden without bound folders) and ProjectFilesPanel renders read-only directory browsing or side-by-side preview inside WorkPanel without adding a fifth column or fourth tab.

export interface FilesEntryButtonProps {
  open: boolean;
  visible: boolean;
  onToggle: () => void;
}

/**
 * Precondition: placed in Conversation header toolbar beside WorkPanelToggle.
 * Postcondition: returns null when visible is false; otherwise renders one 32px ghost Folder icon button (`Browse project files`) with muted resting ink, warm hover fill, and crisp keyboard focus outline.
 */
export function FilesEntryButton(_props: FilesEntryButtonProps): React.ReactElement | null {
  throw new Error("Not implemented");
}

export interface ProjectFilesPanelProps {
  layout: "side" | "page";
  pmId: PmId;
  folders: readonly ProjectFolder[];
  /** Optional initial folder id when opened from Info -> Folders. */
  initialFolderId?: ProjectFolderId | null;
  onClose: () => void;
  onBack?: () => void;
  backLabel?: string;
}

/**
 * Precondition: rendered inside WorkPanel's white sheet within DeviceScope and AccentScope.
 * Postcondition: renders the on-demand read-only project file browser (folder switcher when >= 2 folders, clickable breadcrumbs, Filter files SearchField, virtualized Info-style rows, empty/loading/error states) and transitions in place to ProjectFileViewer when a file is selected.
 */
export function ProjectFilesPanel(_props: ProjectFilesPanelProps): React.ReactElement {
  throw new Error("Not implemented");
}
