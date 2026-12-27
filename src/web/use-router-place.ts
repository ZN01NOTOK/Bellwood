import { LRUCache } from "lru-cache";
import { useLayoutEffect, useRef } from "react";
import { CHAT_PLACES_MAX } from "./limits.ts";
import { onReadScopeRemoved } from "./data-view.ts";
import type { RouterStreamEntry } from "./router-stream.ts";
import type { useRouterLog } from "./use-router-log.ts";

export const ROUTER_ENTRY_ID = "router-entry:";

interface Place { key: string; offset: number; createdAt: number }
const places = new LRUCache<string, Place>({ max: CHAT_PLACES_MAX });
onReadScopeRemoved(() => places.clear());

function rows(log: HTMLElement) {
  return Array.from(log.querySelectorAll<HTMLElement>(`[id^="${ROUTER_ENTRY_ID}"]`));
}

export function useRouterPlace(pageId: string | undefined, { logRef, disengage }: ReturnType<typeof useRouterLog>,
  entries: readonly RouterStreamEntry[], earlier: (() => void) | null, wanted: string | null) {
  const current = useRef(entries);
  const restoring = useRef<Place | undefined>(undefined);
  useLayoutEffect(() => { current.current = entries; }, [entries]);
  useLayoutEffect(() => {
    const log = logRef.current;
    if (!log || !pageId) return;
    restoring.current = places.get(pageId);
    const cancel = () => { restoring.current = undefined; };
    log.addEventListener("wheel", cancel, { passive: true });
    log.addEventListener("pointerdown", cancel);
    log.addEventListener("keydown", cancel);
    return () => {
      log.removeEventListener("wheel", cancel);
      log.removeEventListener("pointerdown", cancel);
      log.removeEventListener("keydown", cancel);
      places.delete(pageId);
      const top = log.getBoundingClientRect().top;
      const row = rows(log).find(item => item.getBoundingClientRect().bottom > top);
      const entry = current.current.find(item => ROUTER_ENTRY_ID + item.key === row?.id);
      if (row && entry) places.set(pageId, { key: entry.key, offset: row.getBoundingClientRect().top - top, createdAt: entry.createdAt });
    };
  }, [logRef, pageId]);
  useLayoutEffect(() => {
    const log = logRef.current;
    if (wanted !== null) restoring.current = undefined;
    const place = restoring.current;
    if (!log || !place) return;
    const row = rows(log).find(item => item.id === ROUTER_ENTRY_ID + place.key);
    if (!row) {
      if (entries[0] && entries[0].createdAt > place.createdAt) earlier?.();
      return;
    }
    restoring.current = undefined;
    disengage();
    log.scrollTop += row.getBoundingClientRect().top - log.getBoundingClientRect().top - place.offset;
  }, [entries, logRef, disengage, earlier, wanted, pageId]);
}
