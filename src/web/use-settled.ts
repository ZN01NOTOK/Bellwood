import { useCallback, useLayoutEffect, useRef } from "react";
import { SETTLE_MS } from "./limits.ts";

/** Postcondition: the returned check is false until SETTLE_MS after id last changed, so a click meant for what stood there before does nothing. */
export function useSettled(id: string): () => boolean {
  const since = useRef(Number.POSITIVE_INFINITY);
  useLayoutEffect(() => {
    since.current = performance.now();
  }, [id]);
  return useCallback(() => performance.now() - since.current >= SETTLE_MS, []);
}
