import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { displayText } from "./markdown-files.ts";
import { createFormulaLookout } from "./stream-formulas.ts";
import { createStreamPacer } from "./stream-pacer.ts";
import type { LiveStreamStore, LiveStreamEntry } from "./stream-store.ts";
import { splitMarkdownBlocks, stabilizeStreamingTail } from "./streaming-markdown.ts";

export interface StreamSource { id: number; store: LiveStreamStore }

export function useLiveStream(source: StreamSource): LiveStreamEntry {
  const subscribe = useCallback((fn: () => void) => source.store.subscribe(source.id, fn), [source]);
  return useSyncExternalStore(subscribe, () => source.store.getSnapshot(source.id));
}

export interface StreamedBlocks {
  /** Everything shown so far, for telling whether there is anything to show. */
  readonly source: string;
  /** Whole Markdown blocks in order. All but the last stay the same strings while the reply grows. */
  readonly blocks: readonly string[];
  /** The index of the block that is still growing and may appear softly, or -1. */
  readonly growing: number;
}

/** Paces the text of a running reply and splits it, so finished blocks never render again. The first `shownAtOnce` characters were written before the reader came. */
export function useStreamedBlocks(text: string, shownAtOnce: number): StreamedBlocks {
  const [updated, setUpdated] = useState<string | null>(null);
  const [pacer] = useState(() => createStreamPacer({ initialText: text, shownAtOnce, formulasAhead: createFormulaLookout(), onUpdate: setUpdated }));
  const visible = updated ?? pacer.currentText();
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
  const [initialLength] = useState(() => displayText(text).length);
  const completed = useRef({ prefix: "", blocks: [] as readonly string[] });
  const prior = source.startsWith(completed.current.prefix) ? completed.current : { prefix: "", blocks: [] };
  const references = /^ {0,3}\[[^\]\n]+\]:/m.test(source);
  const split = references ? { frozen: [], tail: source } : splitMarkdownBlocks(source.slice(prior.prefix.length));
  const blocks = references ? [] : split.frozen.length ? [...prior.blocks, ...split.frozen] : prior.blocks;
  const tailStart = source.length - split.tail.length;
  useLayoutEffect(() => { completed.current = { prefix: source.slice(0, tailStart), blocks }; });
  const visibleBlocks = split.tail ? [...blocks, stabilizeStreamingTail(split.tail)] : blocks;
  return { source, blocks: visibleBlocks, growing: tailStart >= initialLength && !document.hidden ? blocks.length : -1 };
}
