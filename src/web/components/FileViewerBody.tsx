import { Check, Copy, Download, ExternalLink, FileText, FolderSearch, MoreHorizontal } from "../ui/icons.ts";
import { useEffect, useMemo, useState } from "react";
import {
  FALLBACK_MIME,
  MAX_PREVIEW_CSV_ROWS,
  MAX_PREVIEW_TEXT_BYTES,
  canOpenWithDefault,
  codeLanguageOf,
  previewKindOf,
  sentFileMime,
  type FileAction,
  type PreviewKind,
} from "../../shared/index.ts";
import { fetchFileBytes } from "../client.ts";
import { useClient } from "../device-scope.tsx";
import { HEADER_ICON } from "../limits.ts";
import { parseCsv } from "../csv.ts";
import { useServerInfo } from "../server-info.tsx";
import { highlightHtml } from "../highlight.ts";
import { errorLine, errorText, errorTitle, type ErrorLike } from "../format.ts";
import { formatBytes } from "../upload.ts";
import { Button } from "../ui/button.tsx";
import { PanelState } from "../ui/panel.tsx";
import { createPortal } from "react-dom";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import type { PreviewFile } from "./FilePreview.tsx";

import { COPIED_RESET_MS } from "./CodeBlock.tsx";
import { Markdown } from "./Markdown.tsx";

export function resolveInlinePreviewUrl(url: string): string {
  if (/^(?:blob|data):/i.test(url)) return url;
  const [path, fragment] = url.split("#", 2);
  return path + (path!.includes("?") ? "&" : "?") + "inline=1" + (fragment === undefined ? "" : "#" + fragment);
}

const OPEN_BLOCKED_TITLE = "This file type may run when opened, so it can only be shown in Finder";
const COPY_NOTICE = "The original file is gone. Showing the copy saved when it was sent";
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
  const [html, setHtml] = useState<string | null>(null);
  useEffect(() => {
    setHtml(null);
    if (language === "text") return;
    let alive = true;
    highlightHtml(text.endsWith("\n") ? text.slice(0, -1) : text, language).then(
      (result) => alive && setHtml(result),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [text, language]);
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
  if (state.status === "ready" && state.text.includes("\0")) {
    body = <OtherInfo file={file} />;
  } else if (isText && state.status === "ready") {
    const { text, truncated } = state;
    const showCode = kind === "code" || source;
    if (truncated) note = `Large file, showing the first ${MAX_PREVIEW_TEXT_BYTES / MB} MB`;
    controls = (
      <>
        {kind === "markdown" && (
          <Button size="sm" variant="ghost" className="-ml-3" onClick={() => setSource((v) => !v)}>
            {source ? "Preview" : "Source"}
          </Button>
        )}
        {showCode && (
          <Button
            size="sm"
            variant="ghost"
            className={kind !== "markdown" ? "-ml-3" : undefined}
            onClick={() => {
              void navigator.clipboard?.writeText(text).then(() => setCopied(true)).catch(() => {});
            }}
          >
            {copied ? <Check /> : <Copy />}
            {copied ? "Copied" : "Copy"}
          </Button>
        )}
      </>
    );
    body = showCode ? (
      <CodeView text={text} language={kind === "markdown" ? "markdown" : (codeLanguageOf(file.name) ?? "text")} />
    ) : (
      <div data-preview-markdown className="max-w-[72ch] px-[var(--panel-pad-x)] py-4">
        <Markdown text={text} />
      </div>
    );
  } else if (isCsv && csv !== null) {
    note = state.status === "ready" && state.truncated ? `Large file, showing the first ${MAX_PREVIEW_TEXT_BYTES / MB} MB` : rowsLabel(csv.total, MAX_PREVIEW_CSV_ROWS);
    body = <CsvView rows={csv.rows} />;
  }
  return { pending, failed, controls, note, body };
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

export function FileViewerBody({ file, toolbar }: { file: PreviewFile; toolbar?: HTMLElement | null }) {
  const [attempt, setAttempt] = useState(0);
  return <Viewer key={file.url + "/" + attempt} file={file} toolbar={toolbar} retry={() => setAttempt(n => n + 1)} />;
}

function Viewer({ file, toolbar, retry }: { file: PreviewFile; toolbar: HTMLElement | null | undefined; retry: () => void }) {
  const kind = previewKindOf(file.name, file.mime === FALLBACK_MIME ? sentFileMime(file.name) : file.mime);
  const [imageFailed, setImageFailed] = useState(false);
  const client = useClient();
  const { pending, failed, controls, note, body } = usePreviewBody(file, kind);
  const [busy, setBusy] = useState<FileAction | null>(null);
  const [result, setResult] = useState<{ text: ErrorLike; error: boolean } | null>(null);
  const openAllowed = canOpenWithDefault(file.name);
  const fileActions = useServerInfo().fileActions;

  const run = async (action: FileAction) => {
    if (file.target === null) return;
    setBusy(action);
    setResult(null);
    try {
      const response = await client.postFileAction(file.target, action);
      if (response.target === "copy" && file.target.kind === "sent") setResult({ text: COPY_NOTICE, error: false });
    } catch (error) {
      setResult({ text: errorText(error), error: true });
    } finally {
      setBusy(null);
    }
  };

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
        {imageFailed ? <span className="type-row text-muted-foreground">Can't preview this image</span> :
          <img src={src} alt={file.name} className="max-h-full max-w-full object-contain" onError={() => setImageFailed(true)} />}
      </div>
    );
  } else if (kind === "other") {
    content = <OtherInfo file={file} />;
  }

  const actionStyle = toolbar === undefined
    ? { variant: "outline" as const, size: "sm" as const }
    : { variant: "ghost" as const, size: "sm" as const, className: "justify-start rounded-xs px-2" };
  const actions = (
    <>
      <Button asChild {...actionStyle}>
        <a href={file.url} download={file.name}><Download />Download</a>
      </Button>
      {file.target !== null && fileActions && (
        <>
          <Button {...actionStyle} disabled={busy !== null} onClick={() => void run("reveal")}>
            <FolderSearch />Show in Finder
          </Button>
          <Button {...actionStyle} disabled={busy !== null || !openAllowed}
            title={openAllowed ? undefined : OPEN_BLOCKED_TITLE} onClick={() => void run("open")}>
            <ExternalLink />Open
          </Button>
        </>
      )}
    </>
  );
  const status = result !== null ? <span className={result.error ? "text-danger" : undefined} title={errorTitle(result.text)}>{errorLine(result.text)}</span> : note ?? (kind === "image" && file.size !== null ? formatBytes(file.size) : null);

  return (
    <>
      {toolbar === undefined ? (
        <div className="flex flex-wrap items-center gap-2">{actions}{controls}<span role="status" className="ml-auto text-minor text-muted-foreground">{status}</span></div>
      ) : <>
        {toolbar && createPortal(
          <Popover>
            <PopoverTrigger asChild><Button size="icon" variant="ghost" embedded aria-label="File actions" title="File actions"><MoreHorizontal {...HEADER_ICON} /></Button></PopoverTrigger>
            <PopoverContent variant="menu" align="end" className="flex min-w-0 flex-col items-stretch p-1">{actions}</PopoverContent>
          </Popover>, toolbar)}
        {(controls || status) && (
          <div data-file-subbar className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-[var(--panel-pad-x)] py-2">
            {controls && <div className="flex items-center gap-1">{controls}</div>}
            {status && <span role="status" className={controls ? "type-meta ml-auto text-muted-foreground tabular-nums" : "type-meta text-muted-foreground tabular-nums"}>{status}</span>}
          </div>
        )}
      </>}
      <div className="min-h-0 flex-1 overflow-auto bg-background">{content}</div>
    </>
  );
}
