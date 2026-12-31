import { memo, useLayoutEffect, useRef } from "react";
import { displayText } from "../markdown-files.ts";
import { useLiveStream, useStreamedBlocks, type StreamSource } from "../useStreamedBlocks.ts";
import { Markdown } from "./Markdown.tsx";

export type { StreamSource } from "../useStreamedBlocks.ts";

function PacedReply({ text, shownAtOnce }: { text: string; shownAtOnce: number }) {
  const { source, blocks, growing } = useStreamedBlocks(text, shownAtOnce);
  if (source.trim() === "") return null;
  return <article data-side="left" data-streaming="true" className="w-full min-w-0 leading-relaxed">
    {blocks.map((block, i) => <Markdown key={i} text={block} reveal={i === growing} />)}
  </article>;
}

export const StreamingReply = memo(function StreamingReply({ source, legacy }: { source: StreamSource; legacy?: string | null }) {
  const entry = useLiveStream(source);
  // A reply that was already running when this came on the page is not new to the reader.
  const isNew = useRef(false);
  useLayoutEffect(() => { if (!entry.active) isNew.current = true; }, [entry.active]);
  if (entry.streamSeq > 0) return entry.active ? <PacedReply key={entry.sessionId} text={entry.text} shownAtOnce={isNew.current ? entry.replayLength ?? 0 : entry.text.length} /> : null;
  const legacyText = legacy ? displayText(legacy) : "";
  return legacyText.trim() !== "" ? <article data-side="left" data-streaming="true" className="w-full min-w-0 leading-relaxed"><Markdown text={legacyText} /></article> : null;
});
