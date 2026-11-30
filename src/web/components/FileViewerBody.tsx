import type * as React from "react";
import type { PreviewKind } from "../../shared/index.ts";
import type { PreviewFile } from "./FilePreview.tsx";

// Invariant: one shared FileViewerBody renders every previewable format (Markdown, code, CSV/TSV, image, PDF, HTML, video, audio, and binary fallback) for both the modal FilePreview dialog and the side-by-side ProjectFileViewer.

export interface FileViewerBodyProps {
  file: PreviewFile;
  kind: PreviewKind;
  /** Controls Markdown Source vs rendered Preview mode when kind === "markdown". */
  showSource?: boolean;
  /** Optional callback receiving the loaded text (for Copy button) and truncation notice. */
  onTextStateChange?: (state: { text: string | null; truncated: boolean; note: string | null }) => void;
  /** Layout variant: "dialog" keeps full-window framing; "panel" removes redundant outer box borders inside WorkPanel. */
  surface?: "dialog" | "panel";
  /** Retry handler when reading a live project file fails. */
  onRetry?: () => void;
}

/**
 * Precondition: file carries a reachable same-origin or Mesh-proxied URL and kind comes from previewKindOf.
 * Postcondition: renders the file content with MAX_PREVIEW_TEXT_BYTES ranged truncation, MAX_PREVIEW_CSV_ROWS capping, sandboxed HTML iframe, un-sandboxed PDF iframe (relying on response CSP), and clean loading/error/binary fallbacks.
 */
export function FileViewerBody(_props: FileViewerBodyProps): React.ReactElement {
  throw new Error("Not implemented");
}
