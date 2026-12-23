import type * as React from "react";
import { FALLBACK_MIME, previewKindOf, sentFileMime, type PreviewKind } from "../../shared/index.ts";
import { errorLine, errorTitle } from "../format.ts";
import { Button } from "../ui/button.tsx";
import { Download, ExternalLink, FolderSearch } from "../ui/icons.ts";
import { useFileActionRun } from "../use-file-actions.ts";
import type { PreviewFile } from "./FilePreview.tsx";

const OPEN_BLOCKED_TITLE = "This file type may run when opened, so it can only be shown in Finder";
const COPY_NOTICE = "The original file is gone. Showing the copy saved when it was sent";

export function resolveInlinePreviewUrl(url: string): string {
  if (/^(?:blob|data):/i.test(url)) return url;
  const [path, fragment] = url.split("#", 2);
  return path + (path!.includes("?") ? "&" : "?") + "inline=1" + (fragment === undefined ? "" : "#" + fragment);
}

export function previewKindOfFile(file: Pick<PreviewFile, "name" | "mime">): PreviewKind {
  return previewKindOf(file.name, file.mime === FALLBACK_MIME ? sentFileMime(file.name) : file.mime);
}

export interface FileActionStyle {
  variant: "outline" | "ghost";
  size: "sm";
  className?: string;
}

/** Download, Show in Finder, and Open for a previewed file, plus the line that reports how the last action went. */
export function useFileActions(file: PreviewFile): { render: (style: FileActionStyle) => React.ReactNode; resultLine: React.ReactNode } {
  const { available, canOpen, busy, result: ended, run } = useFileActionRun(file);

  const render = (style: FileActionStyle) => (
    <>
      <Button asChild {...style}>
        <a href={file.url} download={file.name} title="Download"><Download /><span className="file-action-label">Download</span></a>
      </Button>
      {available && (
        <>
          <Button {...style} disabled={busy !== null} title="Show in Finder" onClick={() => void run("reveal")}>
            <FolderSearch /><span className="file-action-label">Show in Finder</span>
          </Button>
          <Button {...style} disabled={busy !== null || !canOpen} title={canOpen ? "Open" : OPEN_BLOCKED_TITLE} onClick={() => void run("open")}>
            <ExternalLink /><span className="file-action-label">Open</span>
          </Button>
        </>
      )}
    </>
  );
  const result = ended === null || busy !== null ? null : ended.kind === "failed" ? { text: ended.text, error: true } : { text: COPY_NOTICE, error: false };
  const resultLine = result === null ? null : (
    <span className={result.error ? "text-danger" : undefined} title={errorTitle(result.text)}>{errorLine(result.text)}</span>
  );
  return { render, resultLine };
}
