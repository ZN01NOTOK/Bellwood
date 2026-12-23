import { memo } from "react";
import { displayText } from "../markdown-files.ts";
import { useLiveStream, useStreamedBlocks, type StreamSource } from "../useStreamedBlocks.ts";
import { Markdown } from "./Markdown.tsx";

export type { StreamSource } from "../useStreamedBlocks.ts";

function PacedReply({ text }: { text: string }) {
  const { source, blocks, growing } = useStreamedBlocks(text);
  if (source.trim() === "") return null;
  return <article data-side="left" data-streaming="true" className="w-full min-w-0 leading-relaxed">
    {blocks.map((block, i) => <Markdown key={i} text={block} reveal={i === growing} />)}
  </article>;
}

export const StreamingReply = memo(function StreamingReply({ source, legacy }: { source: StreamSource; legacy?: string | null }) {
  const entry = useLiveStream(source);
  if (entry.streamSeq > 0) return entry.active ? <PacedReply key={entry.sessionId} text={entry.text} /> : null;
  const legacyText = legacy ? displayText(legacy) : "";
  return legacyText.trim() !== "" ? <article data-side="left" data-streaming="true" className="w-full min-w-0 leading-relaxed"><Markdown text={legacyText} /></article> : null;
});
