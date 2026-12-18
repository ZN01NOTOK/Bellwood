import { ManagedImage } from "./ManagedImage.tsx";
import { Check, Code, Copy, Eye, FileText, MoreHorizontal } from "../ui/icons.ts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { MAX_PREVIEW_CSV_ROWS, MAX_PREVIEW_TEXT_BYTES, codeLanguageOf, type PreviewKind } from "../../shared/index.ts";
import { fetchFileBytes } from "../client.ts";
import { HEADER_ICON } from "../limits.ts";
import { parseCsv } from "../csv.ts";
import { useUiTheme } from "../ui-theme.ts";
import { highlightHtml } from "../highlight.ts";
import { formatBytes } from "../upload.ts";
import { Button } from "../ui/button.tsx";
import { PanelState } from "../ui/panel.tsx";
import { createPortal } from "react-dom";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import type { PreviewFile } from "./FilePreview.tsx";
import { COPIED_RESET_MS } from "./CodeBlock.tsx";
import { previewKindOfFile, resolveInlinePreviewUrl, useFileActions } from "./FileActions.tsx";
import { ImageLightbox } from "./ImageLightbox.tsx";
import { Markdown } from "./Markdown.tsx";

const MB = 1024 * 1024;

type TextState = { status: "loading" } | { status: "error" } | { status: "ready"; text: string; truncated: boolean };

function useFileText(url: string, enabled: boolean, maxBytes: number | null): TextState {
  const [state, setState] = useState<TextState>({ status: "loading" });
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const controller = new AbortController();
    fetchFileBytes(url, maxBytes, controller.signal).then(
      ({ bytes, truncated }) => {
        if (!alive) return;
        setState({ status: "ready", text: new TextDecoder().decode(bytes), truncated });
      },
      () => alive && setState({ status: "error" }),
    );
    return () => {
      alive = false;
      controller.abort();
    };
  }, [url, enabled, maxBytes]);
  return state;
}

function CodeView({ text, language }: { text: string; language: string }) {
  const dark = useUiTheme() === "carbon";
  const [html, setHtml] = useState<string | null>(null);
  useEffect(() => {
    setHtml(null);
    if (language === "text") return;
    let alive = true;
    highlightHtml(text.endsWith("\n") ? text.slice(0, -1) : text, language, dark).then(
      (result) => alive && setHtml(result),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [text, language, dark]);
  const lines = useMemo(() => {
    const all = text.split("\n");
    return all.length > 1 && all.at(-1) === "" ? all.slice(0, -1) : all;
  }, [text]);
  if (html !== null) return <div data-preview-code className="code-view" dangerouslySetInnerHTML={{ __html: html }} />;
  return (
    <pre data-preview-code className="code-view">
      <code>
        {lines.map((line, i) => (
          <span key={i} className="line">
            {line}
            {"\n"}
          </span>
        ))}
      </code>
    </pre>
  );
}

function CsvView({ rows }: { rows: string[][] }) {
  const [head = [], ...body] = rows;
  return (
    <div data-preview-table>
      <table className="type-row min-w-full border-separate border-spacing-0 text-left">
        <thead>
          <tr>
            {head.map((cell, i) => (
              <th
                key={i}
                className={
                  i === 0
                    ? "sticky top-0 border-b border-border bg-background py-2 pr-3 pl-[var(--panel-pad-x)] font-medium whitespace-nowrap"
                    : "sticky top-0 border-b border-border bg-background px-3 py-2 font-medium whitespace-nowrap"
                }
              >
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="[&>tr:last-child>td]:border-b-0">
          {body.map((row, r) => (
            <tr key={r}>
              {row.map((cell, c) => (
                <td
                  key={c}
                  className={
                    c === 0
                      ? "border-b border-border py-2 pr-3 pl-[var(--panel-pad-x)] whitespace-nowrap tabular-nums"
                      : "border-b border-border px-3 py-2 whitespace-nowrap tabular-nums"
                  }
                >
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Centered({ children, state }: { children: React.ReactNode; state?: string }) {
  return <div data-panel-state={state} className="flex h-full items-center justify-center p-6 text-muted-foreground">{children}</div>;
}

const rowsLabel = (total: number, shown: number) => (total > shown ? `${total} rows, showing the first ${shown}` : `${total} ${total === 1 ? "row" : "rows"}`);

function usePreviewBody(file: PreviewFile, kind: PreviewKind) {
  const isText = kind === "markdown" || kind === "code";
  const isCsv = kind === "csv";
  const mayGrow = file.target?.kind === "project";
  const textLimit = mayGrow || file.size === null || file.size > MAX_PREVIEW_TEXT_BYTES ? MAX_PREVIEW_TEXT_BYTES : null;
  const state = useFileText(file.url, isText || isCsv, textLimit);
  const [source, setSource] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_RESET_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  const csv = useMemo(
    () => (isCsv && state.status === "ready" ? parseCsv(state.text, file.name.toLowerCase().endsWith(".tsv") ? "\t" : ",", MAX_PREVIEW_CSV_ROWS) : null),
    [isCsv, state, file.name],
  );
  const pending = (isText || isCsv) && state.status === "loading";
  const failed = (isText || isCsv) && state.status === "error";

  let controls: React.ReactNode = null;
  let note: string | null = null;
  let body: React.ReactNode = null;
  let reading = false;
  if (state.status === "ready" && state.text.includes("\0")) {
    body = <OtherInfo file={file} />;
  } else if (isText && state.status === "ready") {
    const { text, truncated } = state;
    const showCode = kind === "code" || source;
    reading = true;
    if (truncated) note = `Large file, showing the first ${MAX_PREVIEW_TEXT_BYTES / MB} MB`;
    const sourceLabel = source ? "Show preview" : "Show source";
    const copyLabel = copied ? "Copied" : "Copy";
    controls = (
      <>
        {kind === "markdown" && (
          <Button size="icon" variant="ghost" embedded aria-label={sourceLabel} title={sourceLabel} onClick={() => setSource((v) => !v)}>
            {source ? <Eye {...HEADER_ICON} /> : <Code {...HEADER_ICON} />}
          </Button>
        )}
        <Button
          size="icon"
          variant="ghost"
          embedded
          aria-label={copyLabel}
          title={copyLabel}
          onClick={() => {
            void navigator.clipboard?.writeText(text).then(() => setCopied(true)).catch(() => {});
          }}
        >
          {copied ? <Check {...HEADER_ICON} /> : <Copy {...HEADER_ICON} />}
        </Button>
      </>
    );
    body = showCode ? (
      <CodeView text={text} language={kind === "markdown" ? "markdown" : (codeLanguageOf(file.name) ?? "text")} />
    ) : (
      <article data-preview-markdown className="mx-auto w-full max-w-[46rem] px-[var(--panel-pad-x)] pt-6 pb-12">
        <Markdown text={text} />
      </article>
    );
  } else if (isCsv && csv !== null) {
    note = state.status === "ready" && state.truncated ? `Large file, showing the first ${MAX_PREVIEW_TEXT_BYTES / MB} MB` : rowsLabel(csv.total, MAX_PREVIEW_CSV_ROWS);
    body = <CsvView rows={csv.rows} />;
  }
  return { pending, failed, controls, note, body, reading };
}

function OtherInfo({ file }: { file: PreviewFile }) {
  return (
    <Centered state="empty">
      <div className="flex flex-col items-center gap-2">
        <FileText className="size-8" aria-hidden="true" />
        <span className="type-panel-title text-foreground">{file.name}</span>
        {file.size !== null && <span className="type-meta text-muted-foreground tabular-nums">{formatBytes(file.size)}</span>}
      </div>
    </Centered>
  );
}

interface FileViewerBodyProps {
  position?: { top: number; left: number } | undefined;
  file: PreviewFile;
  /** Header slot that receives the view toggle, Copy, and the file actions menu. */
  toolbar: HTMLElement | null;
}

export function FileViewerBody({ file, toolbar, position }: FileViewerBodyProps) {
  const [attempt, setAttempt] = useState(0);
  return <Viewer key={file.url + "/" + attempt} file={file} toolbar={toolbar} position={position} retry={() => setAttempt(n => n + 1)} />;
}

function Viewer({ file, toolbar, retry, position: saved }: FileViewerBodyProps & { retry: () => void }) {
  const kind = previewKindOfFile(file);
  const scroll = useRef<HTMLDivElement>(null);
  const position = useRef(saved ?? { top: 0, left: 0 });
  const [viewing, setViewing] = useState(false);
  const { pending, failed, controls, note, body, reading } = usePreviewBody(file, kind);
  // Detaching a hidden surface can reset its DOM scroll offset.
  useLayoutEffect(() => {
    const node = scroll.current;
    if (node && !pending && !failed) {
      node.scrollTop = position.current.top;
      node.scrollLeft = position.current.left;
    }
  }, [pending, failed]);
  const { render, resultLine } = useFileActions(file);

  const src = resolveInlinePreviewUrl(file.url);
  let content: React.ReactNode = body;
  if (pending) {
    content = <PanelState variant="loading" className="h-full" />;
  } else if (failed) {
    content = <PanelState variant="error" message="Can't read this file" onRetry={retry} className="h-full" />;
  } else if (kind === "pdf") {
    // No sandbox attribute: Chrome will not render its PDF viewer in a sandboxed iframe; the CSP sandbox header still applies.
    content = <iframe title={file.name} src={src} className="size-full border-0" />;
  } else if (kind === "html") {
    content = <iframe title={file.name} src={src} sandbox="allow-scripts" className="size-full border-0 bg-white" />;
  } else if (kind === "video") {
    content = <video src={src} aria-label={file.name} controls preload="metadata" playsInline className="size-full bg-background object-contain" />;
  } else if (kind === "audio") {
    content = (
      <Centered>
        <audio src={src} controls className="w-full max-w-140" />
      </Centered>
    );
  } else if (kind === "image") {
    content = (
      <div className="flex size-full items-center justify-center bg-background p-[var(--panel-pad-x)]">
        <ManagedImage frame="preview" src={src} alt={file.name} className="max-h-full max-w-full object-contain"
          render={image => (
            <button type="button" aria-label={`View ${file.name}`} onClick={() => setViewing(true)} className="flex max-h-full max-w-full cursor-zoom-in">
              {image}
            </button>
          )}
        />
        {viewing && <ImageLightbox file={file} open onOpenChange={setViewing} />}
      </div>
    );
  } else if (kind === "other") {
    content = <OtherInfo file={file} />;
  }

  const actions = render({ variant: "ghost", size: "sm", className: "justify-start rounded-xs px-2" });
  const status = resultLine ?? note;

  return (
    <>
      {toolbar && createPortal(
        <>
          {controls}
          <Popover>
            <PopoverTrigger asChild><Button size="icon" variant="ghost" embedded aria-label="File actions" title="File actions"><MoreHorizontal {...HEADER_ICON} /></Button></PopoverTrigger>
            <PopoverContent variant="menu" align="end" className="flex min-w-0 flex-col items-stretch p-1">{actions}</PopoverContent>
          </Popover>
        </>, toolbar)}
      {/* The live region stays mounted so an action receipt is announced, but takes no room until it has text. */}
      <div role="status" data-file-status={status ? "" : undefined} className={status ? "type-meta shrink-0 border-b border-border px-[var(--panel-pad-x)] py-2 text-muted-foreground" : "sr-only"}>{status}</div>
      {/* Only text views fade the top edge: a scrolled line must not look cut off, but CSV's sticky header must stay opaque. */}
      <div data-file-scroll ref={scroll} onScroll={({ currentTarget }) => {
        if (!pending && !failed && currentTarget.isConnected) {
          position.current.top = currentTarget.scrollTop;
          position.current.left = currentTarget.scrollLeft;
        }
      }} className={reading ? "page-fade min-h-0 flex-1 overflow-auto bg-background" : "min-h-0 flex-1 overflow-auto bg-background"}>{content}</div>
    </>
  );
}
