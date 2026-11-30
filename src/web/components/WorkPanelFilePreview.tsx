// Invariant: WorkPanelFilePreview renders staged composer images and conversation files side by side in the right-hand WorkPanel on pure white bg-background with on-demand Expand to modal FilePreview.
import type * as React from "react";
import type { WorkPanelPreview } from "../file-preview-host.tsx";

export interface WorkPanelFilePreviewProps {
  layout: "side" | "page";
  preview: WorkPanelPreview;
  onBack?: () => void;
  onClose: () => void;
}

/**
 * Precondition: preview is an active staged or conversation preview opened from the workbench.
 * Postcondition: renders WorkPanel on pure white bg-background with WorkPanelDetailHeader controls (optional Back, filename, format toggles, Expand, overflow actions, Close) and shared FileViewerBody.
 */
export function WorkPanelFilePreview(_props: WorkPanelFilePreviewProps): React.ReactElement {
  throw new Error("Not implemented");
}
