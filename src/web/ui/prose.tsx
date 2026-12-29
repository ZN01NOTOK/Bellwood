import { createContext, isValidElement, memo, useContext, useMemo } from "react";
import type * as React from "react";
import ReactMarkdown, { type Options } from "react-markdown";
import { CHART_CLOSED_ATTR } from "../charts/remark-chart-blocks.ts";
import { codeSource, languageOf, TargetCodeBlock } from "../components/CodeBlock.tsx";
import { cn } from "../lib/utils.ts";
import { SENT_FILE_ATTR } from "../markdown-files.ts";
import { TargetImage } from "./image.tsx";

export interface ProseFence {
  language: string;
  code: string;
  sourceRange?: string | undefined;
  /** False while the reply is still writing it. */
  closed: boolean;
}

export interface ProseTarget {
  kind: "link" | "image";
  /** Set by the message plugin only for a file attached to this reply. */
  sentIndex?: number;
  url: string;
  /** The alternative text of a picture. */
  alt: string;
}

interface ProseHandlers {
  /** Draws a fenced block its own way, such as a chart. Null leaves it a code block. */
  fence?: ((block: ProseFence) => React.ReactNode) | undefined;
  /** Opens a link or a picture inside the app. Without an answer a link opens in a new tab. */
  opens?: ((target: ProseTarget) => (() => void) | undefined) | undefined;
}

const ProseContext = createContext<ProseHandlers>({});
const LinkRetries = createContext<Map<HTMLElement, () => void> | null>(null);

type SourceProps = { "data-source"?: string };

type SentProps = SourceProps & { [SENT_FILE_ATTR]?: string };

const sentTarget = (index: string | undefined) => typeof index === "string" && /^\d+$/.test(index) ? { sentIndex: Number(index) } : {};

function ProseLink({ href = "", children, [SENT_FILE_ATTR]: index, "data-source": range }: React.ComponentProps<"a"> & SentProps) {
  const open = useContext(ProseContext).opens?.({ kind: "link", url: href, alt: "", ...sentTarget(index) });
  const retries = useMemo(() => new Map<HTMLElement, () => void>(), []);
  // A file that is gone and an address that is not safe both arrive empty, and only their words are left.
  if (!open && href === "") return range ? <span data-source={range}>{children}</span> : <>{children}</>;
  const activate = (event: React.MouseEvent<HTMLElement>) => {
    for (const [frame, retry] of retries) {
      // Keyboard activation targets the link itself, while a pointer may hit one of several images.
      if ((event.detail === 0 && event.target === event.currentTarget) || frame.contains(event.target as Node)) {
        event.preventDefault();
        return retry();
      }
    }
    open?.();
  };
  const label = <LinkRetries value={retries}>{children}</LinkRetries>;
  if (open) return <button type="button" className="t-link" data-source={range} onClick={activate}>{label}</button>;
  return <a className="t-link" data-source={range} href={href} target="_blank" rel="noopener noreferrer" onClick={activate}>{label}</a>;
}

function ProseImage({ src, alt = "", [SENT_FILE_ATTR]: index, "data-size": size, "data-source": range }: React.ComponentProps<"img"> & SentProps & { "data-size"?: "small" }) {
  const url = typeof src === "string" ? src : "";
  const retries = useContext(LinkRetries);
  const { opens } = useContext(ProseContext);
  const open = retries ? undefined : opens?.({ kind: "image", url, alt, ...sentTarget(index) });
  if (url === "") return range ? <span data-source={range}>{alt}</span> : <>{alt}</>;
  return <TargetImage src={url} alt={alt} sourceRange={range} linkRetries={retries} {...(size ? { size } : {})} {...(open ? { onOpen: open } : {})} />;
}

function ProseTable({ children, "data-source": range }: React.ComponentProps<"table"> & SourceProps) {
  return <div className="t-table" data-source={range}><table>{children}</table></div>;
}

function ProsePre({ children }: React.ComponentProps<"pre">) {
  const { fence } = useContext(ProseContext);
  const props = isValidElement<{ className?: string; children?: React.ReactNode; [CHART_CLOSED_ATTR]?: string; "data-source"?: string }>(children) ? children.props : {};
  const language = languageOf(props.className);
  const code = codeSource(props.children);
  const sourceRange = props["data-source"];
  return fence?.({ language, code, sourceRange, closed: props[CHART_CLOSED_ATTR] === "true" }) ?? <TargetCodeBlock code={code} language={language} sourceRange={sourceRange} />;
}

// These stay the same objects, so that a reply that grows keeps its pictures and charts.
const PARTS = { a: ProseLink, img: ProseImage, table: ProseTable, pre: ProsePre };

/** Markdown in the message text. Headings keep their level and have the size of the text. */
export const TargetProse = memo(function TargetProse({ text, remarkPlugins, fence, opens }: ProseHandlers & {
  text: string;
  /** How the owner reads Markdown. Keep the list itself between renders. */
  remarkPlugins?: Options["remarkPlugins"];
}) {
  const handlers = useMemo(() => ({ fence, opens }), [fence, opens]);
  const content = useMemo(() => <ReactMarkdown remarkPlugins={remarkPlugins} components={PARTS}>{text}</ReactMarkdown>, [text, remarkPlugins]);
  return <ProseContext value={handlers}><div className="t-prose">{content}</div></ProseContext>;
});

/** All that was said in one piece of work, with its TargetReplyFoot. The buttons in there show while the pointer is anywhere over it. */
export function TargetReply({ children }: { children: React.ReactNode }) {
  return <div className="t-reply">{children}</div>;
}

/** The one line right under a reply: what runs now, and in its place the quiet icon buttons of the whole reply once it is done. It keeps its height while they are hidden. */
export function TargetReplyFoot({ children }: { children: React.ReactNode }) {
  return <div className="t-message-foot">{children}</div>;
}

/** What you wrote, at the end of the line in its own gray. While it waits to be sent it has only an outline. */
export function TargetOwnMessage({ children, waiting = false, className }: { children: React.ReactNode; waiting?: boolean; className?: string }) {
  return <div className={cn("t-own", className)} data-waiting={waiting || undefined}>{children}</div>;
}
