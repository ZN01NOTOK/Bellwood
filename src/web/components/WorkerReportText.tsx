import { useConversationFilePreview } from "../file-preview-host.tsx";
import { useMemo, useState } from "react";
import type * as React from "react";
import { deliverableOriginOfFile, sentFilesOf, sentFileUrl, type Message, type SentFile } from "../../shared/index.ts";
import { useClient } from "../device-scope.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { ChevronRight, FileText } from "../ui/icons.ts";
import type { LeanReport } from "../worker-report-view.ts";
import type { PreviewFile } from "./FilePreview.tsx";
import { Markdown } from "./Markdown.tsx";

function ReportFileChip({ file, index, messageId }: { file: SentFile; index: number; messageId: number }) {
  const client = useClient();
  const { openFile, dialog } = useConversationFilePreview();

  if (file.status !== "saved" || file.id === null) {
    return (
      <span data-file-chip className="work-report-file-chip type-meta" title={file.name}>
        <FileText className="size-3 shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate">{file.name}</span>
      </span>
    );
  }

  const origin = deliverableOriginOfFile(file);
  const at = origin ?? { messageId, index };
  const preview: PreviewFile = {
    name: file.name,
    mime: file.mime,
    size: file.size,
    url: client.url(sentFileUrl({ id: file.id, name: file.name })),
    target: { kind: "sent", messageId: at.messageId, index: at.index },
  };

  return (
    <>
      <button
        type="button"
        data-file-chip
        title={file.name}
        onClick={() => openFile(preview)}
        className="work-report-file-chip work-report-file-chip-btn touch-target type-meta"
      >
        <FileText className="size-3 shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate">{file.name}</span>
      </button>
      {dialog}
    </>
  );
}

function ReportBody({ body, files, messageId }: { body: string; files: SentFile[]; messageId: number }) {
  const [open, setOpen] = useState(false);
  const [shownFor, setShownFor] = useState(messageId);
  // A reused instance collapses again whenever it starts showing another message or conversation.
  if (shownFor !== messageId) {
    setShownFor(messageId);
    setOpen(false);
  }
  return (
    <Collapsible open={open} onOpenChange={setOpen} data-worker-report-body className="mt-2">
      <CollapsibleTrigger className="info-action info-action-meta group">
        <ChevronRight className="size-4 transition-transform group-data-[state=open]:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
        Details
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-1 min-w-0">
        <Markdown text={body} files={files} messageId={messageId} />
      </CollapsibleContent>
    </Collapsible>
  );
}

/**
 * Postcondition: renders the summary as one paragraph, the question as one bold line when present, the message's
 * sent files as small file chips, and the distinct body prose behind a collapsed Details toggle; no field labels and
 * no headings. Used for Worker reports inside Worker detail only.
 */
export function WorkerReportText({ report, message }: { report: LeanReport; message: Message }): React.ReactElement {
  const files = useMemo(() => sentFilesOf(message), [message]);
  return (
    <div data-worker-report className="type-prose w-full min-w-0">
      <Markdown text={report.summary} files={files} messageId={message.id} />
      {report.question !== null && (
        <p data-worker-report-question className="mt-2 font-semibold text-foreground [overflow-wrap:anywhere]">
          {report.question}
        </p>
      )}
      {files.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-2">
          {files.map((file, index) => (
            <ReportFileChip key={`${file.href}:${index}`} file={file} index={index} messageId={message.id} />
          ))}
        </div>
      )}
      {report.body !== null && <ReportBody body={report.body} files={files} messageId={message.id} />}
    </div>
  );
}
