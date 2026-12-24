import { useEffect, useEffectEvent, useLayoutEffect } from "react";
import type { RouterStreamEntry } from "./router-stream.ts";
import { useStickToBottom } from "./useStickToBottom.ts";

const stampOf = (entry: RouterStreamEntry | undefined): string =>
  entry === undefined ? "empty" : `${entry.key}:${entry.kind === "turn" ? `${entry.status}:${entry.command?.updatedAt ?? 0}` : entry.report.updatedAt}`;

/** Scrolls the conversation with Router: it stays at the end while the reader is there, and reads earlier pages near the top. */
export function useRouterLog({ entries, ownCount, hasMore, isLoading, hasFailed, onLoadEarlier }: {
  entries: readonly RouterStreamEntry[];
  /** How many messages the reader has sent. One more takes them to the end. */
  ownCount: number;
  hasMore: boolean;
  isLoading: boolean;
  hasFailed: boolean;
  onLoadEarlier: () => void;
}) {
  const canLoadOlder = hasMore && !isLoading && !hasFailed;
  const headKey = entries[0]?.key ?? "empty";
  const { ref, contentRef, away, scrollToBottom, loadOlder, onScroll } = useStickToBottom({
    lastKey: stampOf(entries.at(-1)),
    ownCount,
    headKey,
    canLoadOlder,
    onLoadOlder: onLoadEarlier,
  });
  useEffect(() => {
    const log = ref.current;
    if (!log) return;
    log.addEventListener("scroll", onScroll, { passive: true });
    return () => log.removeEventListener("scroll", onScroll);
  }, [ref, onScroll]);

  // A page that does not fill the view can never be scrolled, so nothing else would ask for the one before it.
  const fill = useEffectEvent(() => {
    const log = ref.current;
    if (log && canLoadOlder && log.scrollHeight <= log.clientHeight) loadOlder();
  });
  useLayoutEffect(() => fill(), [canLoadOlder, headKey]);
  return { logRef: ref, contentRef, away, toEnd: scrollToBottom, loadEarlier: loadOlder };
}
