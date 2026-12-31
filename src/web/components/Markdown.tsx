import { ManagedImage } from "./ManagedImage.tsx";
import { useConversationFilePreview } from "../file-preview-host.tsx";
import { createContext, memo, useContext, useMemo, type ComponentProps, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import { deliverableOriginOfFile, isSentImage, FILE_EXPIRED_TEXT, sentFileUrl, type SentFile } from "../../shared/index.ts";
import { isChartLanguage } from "../charts/registry.ts";
import { CHART_CLOSED_ATTR } from "../charts/remark-chart-blocks.ts";
import { messagePlugins, SENT_FILE_ATTR } from "../markdown-files.ts";
import { MarkdownMath } from "../ui/formula.tsx";
import { FileCard } from "./Attachments.tsx";
import { ChartBlock } from "./ChartBlock.tsx";
import { codeElementOf, codeSource, CodeBlock, languageOf } from "./CodeBlock.tsx";
import type { PreviewFile } from "./FilePreview.tsx";
import { useClient } from "../device-scope.tsx";

const SentFilesContext = createContext<{ files: SentFile[]; messageId: number | undefined }>({ files: [], messageId: undefined });

function useSentFile(props: object): { file: SentFile; index: number; messageId: number | undefined } | undefined {
  const { files, messageId } = useContext(SentFilesContext);
  const raw = (props as Record<string, unknown>)[SENT_FILE_ATTR];
  const index = typeof raw === "string" ? Number(raw) : -1;
  const file = files[index];
  return file === undefined ? undefined : { file, index, messageId };
}

function previewOf(file: SentFile, url: string, index: number, messageId: number | undefined): PreviewFile {
  const origin = deliverableOriginOfFile(file);
  const at = origin !== undefined ? origin : messageId === undefined ? null : { messageId, index };
  return { name: file.name, mime: file.mime, size: file.size, url, target: at === null ? null : { kind: "sent", messageId: at.messageId, index: at.index } };
}

function InlineSentImage({ alt, file, preview }: { alt: string; file: SentFile; preview: PreviewFile }) {
  const { openFile, dialog } = useConversationFilePreview();
  return (
    <>
      <ManagedImage frame="inline" src={preview.url} alt={alt} loading="lazy"
        className="block h-60 w-auto max-w-xs rounded-sm border border-border object-contain object-left"
        expiredCard={<FileCard name={file.name} mime={file.mime} detail={FILE_EXPIRED_TEXT} className="my-1.5 w-fit max-w-full" />}
        render={image => (
          <button type="button" onClick={() => openFile(preview)} data-sent-image className="my-2 block w-fit max-w-full cursor-zoom-in">
            {image}
          </button>
        )}
      />
      {dialog}
    </>
  );
}

function SentFileLink({ preview, children }: { preview: PreviewFile; children: ReactNode }) {
  const { openFile, dialog } = useConversationFilePreview();
  return (
    <>
      <button type="button" data-file-link onClick={() => openFile(preview)}>
        {children}
      </button>
      {dialog}
    </>
  );
}

function SentFileView({ sent, inline, alt, children }: { sent: NonNullable<ReturnType<typeof useSentFile>>; inline: boolean; alt?: string; children?: ReactNode }) {
  const { file, index, messageId } = sent;
  const client = useClient();
  const label = inline ? alt || file.name : children;
  if (file.status === "saved" && file.id !== null) {
    const url = client.url(sentFileUrl({ id: file.id, name: file.name }));
    const preview = previewOf(file, url, index, messageId);
    if (inline && isSentImage(file)) return <InlineSentImage alt={alt || file.name} file={file} preview={preview} />;
    return <SentFileLink preview={preview}>{label}</SentFileLink>;
  }
  return <>{label}</>;
}

function withoutNode<T extends object>(props: T): Omit<T, "node"> {
  const { node: _node, ...rest } = props as T & { node?: unknown };
  return rest;
}

function Link(props: ComponentProps<"a">) {
  const sent = useSentFile(props);
  if (sent !== undefined) {
    return (
      <SentFileView sent={sent} inline={false}>
        {props.children}
      </SentFileView>
    );
  }
  return <a {...withoutNode(props)} target="_blank" rel="noopener noreferrer" />;
}

function Image(props: ComponentProps<"img">) {
  const sent = useSentFile(props);
  if (sent !== undefined) return <SentFileView sent={sent} inline alt={props.alt} />;
  return <img {...withoutNode(props)} />;
}

function Table(props: ComponentProps<"table">) {
  return (
    <div data-md-table>
      <table {...withoutNode(props)} className="tabular-nums" />
    </div>
  );
}

function Pre(props: ComponentProps<"pre">) {
  const child = codeElementOf(props);
  const language = languageOf(child?.props.className);
  if (isChartLanguage(language) && (child?.props as Record<string, unknown> | undefined)?.[CHART_CLOSED_ATTR] === "true") {
    return <ChartBlock language={language.toLowerCase()} source={codeSource(child?.props.children)} />;
  }
  return <CodeBlock {...props} />;
}

// Module-level so parent rerenders do not remount inline images and cards.
const COMPONENTS = { a: Link, img: Image, pre: Pre, table: Table, math: MarkdownMath };
const NO_FILES: SentFile[] = [];

export const Markdown = memo(function Markdown({ text, files = NO_FILES, messageId, reveal }: { text: string; files?: SentFile[]; messageId?: number; reveal?: boolean }) {
  const client = useClient();
  const remarkPlugins = useMemo(
    () => messagePlugins(files, client.url),
    [files, client],
  );
  const context = useMemo(() => ({ files, messageId }), [files, messageId]);
  const rendered = useMemo(
    () => reveal !== undefined && !/^(?: {4}|\t)/.test(text) && /^[\p{L}\p{N} ,，。！？；：]+$/u.test(text) ? <p>{text}</p> : (
      <ReactMarkdown remarkPlugins={remarkPlugins} components={COMPONENTS}>
        {text}
      </ReactMarkdown>
    ),
    [text, remarkPlugins, reveal],
  );
  return (
    <SentFilesContext value={context}>
      <div className={reveal === undefined ? "markdown" : reveal ? "markdown stream-block stream-tail" : "markdown stream-block"}>{rendered}</div>
    </SentFilesContext>
  );
});

