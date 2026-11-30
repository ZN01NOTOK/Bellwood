// Invariant: ProjectFilesPanel is an on-demand, strictly read-only directory browser and pure-white side-by-side file reader hosted inside WorkPanel.
import type * as React from "react";
import type { PmId, ProjectFolder, ProjectFolderId } from "../../shared/index.ts";
import type { DeviceKey } from "../devices.ts";

export interface ProjectFilesPanelProps {
  layout: "side" | "page";
  deviceKey: DeviceKey;
  pmId: PmId;
  folders: readonly ProjectFolder[];
  initialFolderId?: ProjectFolderId | null;
  onClose: () => void;
  onBack?: () => void;
}

/**
 * Precondition: rendered inside QueryClientProvider and DeviceScope for a PM with zero or more bound folders.
 * Postcondition: renders the read-only folder browser (folder picker, breadcrumbs, SearchField, virtualized list) and pure-white side-by-side FileViewerBody reader with Expand and zero write controls.
 */
export function ProjectFilesPanel(_props: ProjectFilesPanelProps): React.ReactElement {
  throw new Error("Not implemented");
}
