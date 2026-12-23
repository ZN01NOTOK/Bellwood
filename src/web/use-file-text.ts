import { useEffect, useState } from "react";
import { MAX_PREVIEW_TEXT_BYTES } from "../shared/index.ts";
import { ApiError, fetchFileBytes } from "./client.ts";
import type { PreviewFile } from "./components/FilePreview.tsx";
import { holdRead, onReadScopeRemoved, readTargetOfPath } from "./read-scope.ts";

export type FileText =
  | { status: "loading" }
  /** gone: the computer answered that there is no such file, so asking again does not help. */
  | { status: "error"; gone: boolean }
  | { status: "ready"; text: string; truncated: boolean };

/** How much of a file to ask for, or null for all of it. A project file can have grown since it was listed. */
export const textLimitOf = (file: PreviewFile): number | null =>
  file.target?.kind === "project" || file.size === null || file.size > MAX_PREVIEW_TEXT_BYTES ? MAX_PREVIEW_TEXT_BYTES : null;

/** The text says that this is not a text file after all. */
export const isBinaryText = (text: string): boolean => text.includes("\0");

/** Reads a file once for each address. Give its owner a new key to read it again. */
export function useFileText(url: string, enabled: boolean, maxBytes: number | null): FileText {
  const [state, setState] = useState<FileText>({ status: "loading" });
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const controller = new AbortController();
    const held = holdRead(readTargetOfPath(url));
    const offScope = onReadScopeRemoved(() => {
      if (!held()) setState({ status: "error", gone: false });
    });
    fetchFileBytes(url, maxBytes, controller.signal).then(
      ({ bytes, truncated }) => {
        if (alive && held()) setState({ status: "ready", text: new TextDecoder().decode(bytes), truncated });
      },
      (error: unknown) => {
        if (alive) setState({ status: "error", gone: error instanceof ApiError && error.status === 404 });
      },
    );
    return () => {
      alive = false;
      offScope();
      controller.abort();
    };
  }, [url, enabled, maxBytes]);
  return state;
}
