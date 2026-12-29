import { useCallback, useEffectEvent, useLayoutEffect, useRef, type RefObject } from "react";
import { ROUTER_CARD_TOP_PX } from "./limits.ts";
import type { RouterStreamEntry } from "./router-stream.ts";
import { readableHeight, whenSettled } from "./scroll-ends.ts";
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
  const { ref, contentRef, away, disengage, scrollToBottom, loadOlder } = useStickToBottom({
    lastKey: stampOf(entries.at(-1)),
    ownCount,
    headKey,
    canLoadOlder,
    onLoadOlder: onLoadEarlier,
  });

  // A page that does not fill the view can never be scrolled, so nothing else would ask for the one before it.
  const fill = useEffectEvent(() => {
    const log = ref.current;
    if (log && canLoadOlder && log.scrollHeight <= log.clientHeight) loadOlder();
  });
  useLayoutEffect(() => fill(), [canLoadOlder, headKey]);
  /** Stops at the top of one part, and new words no longer take the reader from there. */
  const show = useCallback((part: Element) => {
    const log = ref.current;
    if (!log) return;
    disengage();
    whenSettled(log, () => {
      // A part can go away before the bounce is over, and then it has no place to go to.
      if (!part.isConnected) return;
      log.scrollTop += part.getBoundingClientRect().top - log.getBoundingClientRect().top - ROUTER_CARD_TOP_PX;
    });
  }, [ref, disengage]);
  return { logRef: ref, contentRef, away, toEnd: scrollToBottom, loadEarlier: loadOlder, show };
}

/** Opens the page at the first card when all of them do not fit, and at the card that a notification was about. */
export function useShownCards({ logRef, show }: Pick<ReturnType<typeof useRouterLog>, "logRef" | "show">, list: RefObject<HTMLElement | null>, { hasCards, wanted, partOf, onShown }: {
  hasCards: boolean;
  /** The card to show, or null. */
  wanted: string | null;
  /** The id of the part that shows this card now, or null while it is not in the list. */
  partOf: (card: string) => string | null;
  onShown: () => void;
}): void {
  const isPlaced = useRef(false);
  useLayoutEffect(() => {
    if (isPlaced.current || !hasCards || !list.current || !logRef.current) return;
    isPlaced.current = true;
    if (list.current.offsetHeight > readableHeight(logRef.current)) show(list.current);
  }, [hasCards, list, logRef, show]);
  const place = wanted === null ? null : partOf(wanted);
  const goTo = useEffectEvent((id: string) => {
    const part = document.getElementById(id);
    if (!part) return;
    show(part);
    onShown();
  });
  useLayoutEffect(() => {
    if (place !== null) goTo(place);
  }, [place]);
}
