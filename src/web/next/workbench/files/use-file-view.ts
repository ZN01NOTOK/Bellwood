import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MAX_PREVIEW_TEXT_BYTES } from "../../../../shared/index.ts";
import { previewKindOfFile, resolveInlinePreviewUrl } from "../../../components/FileActions.tsx";
import type { PreviewFile } from "../../../components/FilePreview.tsx";
import { useCopyFeedback } from "../../../copy-feedback.tsx";
import { useClient } from "../../../device-scope.tsx";
import { messagePlugins } from "../../../markdown-files.ts";
import { useDeviceRead } from "../../../read-view.ts";
import { useDeviceReturn } from "../../../use-device-return.ts";
import { useFileActionRun } from "../../../use-file-actions.ts";
import { isBinaryText, textLimitOf, useFileText } from "../../../use-file-text.ts";
import type { FileText } from "../../../use-file-text.ts";
import { useKeptScroll, usePanelFocus } from "../../../use-kept-scroll.ts";
import type { FileReading, ScrollPosition } from "../../../use-kept-scroll.ts";

type FileBody =
  | { readonly kind: "loading" }
  | { readonly kind: "gone" }
  | { readonly kind: "failed" }
  | { readonly kind: "markdown"; readonly text: string }
  | { readonly kind: "code"; readonly text: string }
  | { readonly kind: "image"; readonly src: string }
  | { readonly kind: "inline" }
  | { readonly kind: "csv"; readonly text: string; readonly truncated: boolean }
  /** Nothing can show it here, but a program on that computer may. */
  | { readonly kind: "unsupported" };

interface FileNotice {
  readonly id: string;
  readonly kind: "error" | "done";
  readonly text: string;
  readonly action?: { readonly label: string; readonly onClick: () => void; readonly busy: boolean };
  readonly onDismiss?: () => void;
}

const MB = 1024 * 1024;

function bodyOf(file: PreviewFile, kind: ReturnType<typeof previewKindOfFile>, read: FileText): FileBody {
  if (kind === "other") return { kind: "unsupported" };
  if (read.status === "loading") return { kind: "loading" };
  if (read.status === "error") return { kind: read.gone ? "gone" : "failed" };
  if (kind === "image") return { kind: "image", src: resolveInlinePreviewUrl(file.url) };
  if (kind === "pdf" || kind === "html" || kind === "video" || kind === "audio") return { kind: "inline" };
  if (isBinaryText(read.text)) return { kind: "unsupported" };
  if (kind === "csv") return { kind, text: read.text, truncated: read.truncated };
  return { kind, text: read.text };
}

function noticeOf({ busy, result, run, dismiss }: ReturnType<typeof useFileActionRun>, copying: { readonly hasFailed: boolean; readonly again: () => void; readonly dismiss: () => void }): FileNotice | null {
  if (result !== null && (busy === null || (busy === result.action && result.kind === "failed"))) {
    if (result.kind === "copy") return { id: "copy-used", kind: "done", text: "The original file is gone. Showing the copy saved when it was sent", onDismiss: dismiss };
    const { action } = result;
    const again = { label: "Try again", onClick: () => void run(action), busy: busy !== null };
    return { id: `${action}-failed`, kind: "error", text: action === "open" ? "Couldn’t open the file" : "Couldn’t show the file", action: again, onDismiss: dismiss };
  }
  return copying.hasFailed ? { id: "copy-failed", kind: "error", text: "Couldn’t copy", action: { label: "Try again", onClick: copying.again, busy: false }, onDismiss: copying.dismiss } : null;
}

/** The owner of a reading keeps the object itself, so it is written in place. */
const sourcePositionOf = (kept: FileReading): ScrollPosition => (kept.sourcePosition ??= { top: 0, left: 0 });
const keepSide = (kept: FileReading, isSource: boolean): void => {
  kept.isSource = isSource;
};

/** Which side of a file shows and where each of the two is scrolled. The owner's reading keeps both for the next time. */
function useSides(reading: FileReading | undefined, body: FileBody) {
  const [own] = useState((): FileReading => ({ position: { top: 0, left: 0 } }));
  const kept = reading ?? own;
  const [sourcePosition] = useState(() => sourcePositionOf(kept));
  const [isSource, setSource] = useState(kept.isSource === true);
  const toggleSource = useCallback(() => {
    keepSide(kept, !isSource);
    setSource(!isSource);
  }, [kept, isSource]);
  const bodyRef = useRef<HTMLDivElement>(null);
  const codeRef = useRef<HTMLDivElement>(null);
  const isCode = body.kind === "code" || (body.kind === "markdown" && isSource);
  useKeptScroll(isCode || body.kind === "csv" ? codeRef : bodyRef, isCode ? sourcePosition : kept.position, body);
  usePanelFocus(bodyRef);
  return { bodyRef, codeRef, isSource, toggleSource };
}

/** Copies the text as it was written. A failure stays until a later try works or the reader closes it. */
function useCopying(text: string | null) {
  const { copied, failed, copy } = useCopyFeedback(undefined, "fallback-restore-focus");
  const [hasFailed, setFailed] = useState(false);
  useEffect(() => {
    if (failed) setFailed(true);
    else if (copied) setFailed(false);
  }, [failed, copied]);
  const again = () => {
    if (text !== null) copy(text);
  };
  return { copied, hasFailed, again, dismiss: () => setFailed(false) };
}

/** One reading of a file. Its owner makes a new one to read it again. */
export function useFileView(file: PreviewFile, reading: FileReading | undefined, onAgain: () => void) {
  const client = useClient();
  const kind = previewKindOfFile(file);
  // One byte distinguishes a missing file from a lost connection before the browser takes over.
  const needsText = kind === "markdown" || kind === "code" || kind === "csv";
  const read = useFileText(file.url, kind !== "other", needsText ? textLimitOf(file) : 1);
  const body = useMemo(() => bodyOf(file, kind, read), [file, kind, read]);
  useDeviceReturn(client.device, () => {
    if (body.kind === "failed") onAgain();
  });

  const sides = useSides(reading, body);
  const plugins = useMemo(() => messagePlugins([], client.url), [client]);
  const action = useFileActionRun(file);
  const hasText = body.kind === "markdown" || body.kind === "code";
  const copying = useCopying(hasText ? body.text : null);
  const notice = noticeOf(action, copying);
  const cut = hasText && read.status === "ready" && read.truncated ? `Only the first ${MAX_PREVIEW_TEXT_BYTES / MB} MB is shown` : null;
  // What cannot work is left out: nothing for a file that is gone, and nothing on a computer that does not answer.
  const { status, writable } = useDeviceRead(client.device);
  const isThere = body.kind !== "gone" && status === "online";
  const acts = isThere && writable && action.available;
  const actions = {
    canDownload: isThere,
    reveal: acts ? () => void action.run("reveal") : null,
    open: acts && action.canOpen ? () => void action.run("open") : null,
  };
  return { ...sides, body, plugins, actions, isOpening: action.busy === "open", notice, cut, copied: copying.copied, copy: copying.again };
}
