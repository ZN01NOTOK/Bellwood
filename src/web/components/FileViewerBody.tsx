// Invariant: FileViewerBody is the single multi-format file renderer across right-hand WorkPanel previews, project file reading, and expanded FilePreview dialogs, always on pure white bg-background.
import type * as React from "react";
import type { PreviewKind } from "../../shared/index.ts";
import type { PreviewFile } from "./FilePreview.tsx";

export interface FileViewerHeaderState {
  kind: PreviewKind;
  note: string | null;
  controls: React.ReactNode;
}

export interface FileViewerBodyProps {
  file: PreviewFile;
  /** Surfaces format-specific header controls (Preview/Source, Copy) and status note (truncation, row count, image size) to the host chrome. */
  onHeaderStateChange?: (state: FileViewerHeaderState) => void;
  /** Retry callback shown on readable fetch failures inside side-panel mode. */
  onRetry?: () => void;
}

/**
 * Precondition: url is an HTTP API URL, blob: URL, or data: URL.
 * Postcondition: returns url unchanged for blob: and data: URLs, or appends inline=1 cleanly (preserving existing query params) for HTTP URLs.
 */
export function resolveInlinePreviewUrl(_url: string): string {
  throw new Error("Not implemented");
}

/**
 * Precondition: file describes a staged, sent, uploaded, or project file to render.
 * Postcondition: renders Markdown (72ch), Shiki code, sticky CSV (1000-row cap), PDF, sandboxed HTML, video, audio, pure-white image stage with onError fallback, or binary info.
 */
export function FileViewerBody(_props: FileViewerBodyProps): React.ReactElement {
  throw new Error("Not implemented");
}
