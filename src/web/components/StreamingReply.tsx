import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { LiveStreamStore } from "../stream-store.ts";
import { createStreamPacer } from "../stream-pacer.ts";
import { splitMarkdownBlocks, stabilizeStreamingTail } from "../streaming-markdown.ts";
import { displayText, Markdown } from "./Markdown.tsx";

export interface StreamSource { id: number; store: LiveStreamStore }

function PacedReply({ text }: { text: string }) {
  const [visible, setVisible] = useState(text);
  const [pacer] = useState(() => createStreamPacer({ initialText: text, onUpdate: setVisible }));
  useLayoutEffect(() => { pacer.setTarget(text); }, [text, pacer]);
  useEffect(() => {
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    function snap() { if (document.hidden || media?.matches) pacer.flush(); }
    document.addEventListener("visibilitychange", snap);
    media?.addEventListener?.("change", snap);
    return () => {
      document.removeEventListener("visibilitychange", snap);
      media?.removeEventListener?.("change", snap);
      pacer.dispose();
    };
  }, [pacer]);
  const source = displayText(visible);
  const initialLength = useRef(source.length).current;
  const completed = useRef({ prefix: "", blocks: [] as readonly string[] });
  const prior = source.startsWith(completed.current.prefix) ? completed.current : { prefix: "", blocks: [] };
  const references = /^ {0,3}\[[^\]\n]+\]:/m.test(source);
  const split = references ? { frozen: [], tail: source } : splitMarkdownBlocks(source.slice(prior.prefix.length));
  const blocks = references ? [] : split.frozen.length ? [...prior.blocks, ...split.frozen] : prior.blocks;
  const tailStart = source.length - split.tail.length;
  useLayoutEffect(() => { completed.current = { prefix: source.slice(0, tailStart), blocks }; });
  const visibleBlocks = split.tail ? [...blocks, stabilizeStreamingTail(split.tail)] : blocks;
  if (source.trim() === "") return null;
  return <article data-side="left" data-streaming="true" className="w-full min-w-0 leading-relaxed">
    {visibleBlocks.map((block, i) => <Markdown key={i} text={block} reveal={i === blocks.length && tailStart >= initialLength && !document.hidden} />)}
  </article>;
}

export const StreamingReply = memo(function StreamingReply({ source, legacy }: { source: StreamSource; legacy?: string | null }) {
  const subscribe = useCallback((fn: () => void) => source.store.subscribe(source.id, fn), [source]);
  const entry = useSyncExternalStore(subscribe, () => source.store.getSnapshot(source.id));
  if (entry.streamSeq > 0) return entry.active ? <PacedReply key={entry.sessionId} text={entry.text} /> : null;
  const legacyText = legacy ? displayText(legacy) : "";
  return legacyText.trim() !== "" ? <article data-side="left" data-streaming="true" className="w-full min-w-0 leading-relaxed"><Markdown text={legacyText} /></article> : null;
});
