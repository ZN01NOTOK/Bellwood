import { useState } from "react";
import { TargetCodeBlock } from "../../../components/CodeBlock.tsx";
import type { PreviewFile } from "../../../components/FilePreview.tsx";
import { TargetIconButton } from "../../../ui/button.tsx";
import { Empty, LoadFailed } from "../../../ui/empty.tsx";
import { TargetCsv, TargetInlineFile } from "../../../ui/file-content.tsx";
import { TargetImage } from "../../../ui/image.tsx";
import { TargetLightbox } from "../../../ui/lightbox.tsx";
import { Loader } from "../../../ui/loader.tsx";
import { Menu, MenuDownload, MenuItem } from "../../../ui/menu.tsx";
import { TargetPanel } from "../../../ui/panel.tsx";
import { TargetProse } from "../../../ui/prose.tsx";
import { Strip } from "../../../ui/strip.tsx";
import { Check, Code, Copy, FileText, MoreHorizontal } from "../../../ui/target-icons.ts";
import { Toast, ToastPlace } from "../../../ui/toast.tsx";
import type { FileReading } from "../../../use-kept-scroll.ts";
import { useFileView } from "./use-file-view.ts";

/** One file under its name. Give it a new key to read the file again. */
export function FileView({ file, reading, onAgain, onBack, backLabel, onClose }: {
  file: PreviewFile;
  reading?: FileReading | undefined;
  onAgain: () => void;
  onBack?: (() => void) | undefined;
  backLabel?: string | undefined;
  onClose: () => void;
}) {
  const { bodyRef, codeRef, body, isSource, toggleSource, plugins, actions, isOpening, notice, cut, copied, copy } = useFileView(file, reading, onAgain);
  const { canDownload, reveal, open } = actions;
  const [expanded, setExpanded] = useState(false);
  const isCode = body.kind === "code" || (body.kind === "markdown" && isSource);
  return (
    <TargetPanel
      title={file.name}
      mode={isCode || body.kind === "csv" || body.kind === "inline" ? "fill" : "scroll"}
      bodyRef={bodyRef}
      onBack={onBack}
      backLabel={backLabel}
      onClose={onClose}
      actions={
        <>
          {body.kind === "markdown" && <TargetIconButton aria-label="Source" aria-pressed={isSource} onClick={toggleSource}><Code /></TargetIconButton>}
          {(body.kind === "markdown" || body.kind === "code") && <TargetIconButton aria-label={copied ? "Copied" : "Copy"} onClick={copy}>{copied ? <Check /> : <Copy />}</TargetIconButton>}
          {(canDownload || reveal || open) && (
            <Menu align="end" trigger={<TargetIconButton aria-label="More"><MoreHorizontal /></TargetIconButton>}>
              {canDownload && <MenuDownload name="Download" file={file} />}
              {reveal && <MenuItem name="Show in Finder" onSelect={reveal} />}
              {open && <MenuItem name="Open with default app" onSelect={open} />}
            </Menu>
          )}
        </>
      }
      strip={(notice || cut) && (
        <>
          {notice && (
            <div className="relative">
              <ToastPlace><Toast id={notice.id} kind={notice.kind} action={notice.action} onDismiss={notice.onDismiss}>{notice.text}</Toast></ToastPlace>
            </div>
          )}
          {cut && <Strip>{cut}</Strip>}
        </>
      )}
    >
      {body.kind === "loading" && <Loader size="page" />}
      {body.kind === "gone" && <LoadFailed>This file was moved or deleted</LoadFailed>}
      {body.kind === "failed" && <LoadFailed onRetry={onAgain}>Can’t open {file.name}</LoadFailed>}
      {body.kind === "unsupported" && <Empty icon={FileText} action={open ? { label: "Open", onClick: open, busy: isOpening } : undefined}>Can’t preview this file</Empty>}
      {body.kind === "csv" && <TargetCsv name={file.name} text={body.text} truncated={body.truncated} bodyRef={codeRef} />}
      {body.kind === "inline" && <TargetInlineFile file={file} onRetry={onAgain} />}
      {isCode && <TargetCodeBlock place="page" code={body.text} name={file.name} bodyRef={codeRef} />}
      {body.kind === "markdown" && !isSource && <div className="px-3"><TargetProse text={body.text} remarkPlugins={plugins} /></div>}
      {body.kind === "image" && (
        <div className="px-3">
          <TargetImage src={body.src} alt={file.name} onOpen={() => setExpanded(true)} />
          {expanded && <TargetLightbox file={file} src={body.src} onClose={() => setExpanded(false)} />}
        </div>
      )}
    </TargetPanel>
  );
}
