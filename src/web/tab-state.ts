import { createContext, use, useLayoutEffect, useState } from "react";
import type { Place } from "./next/workbench/tabs/list.ts";

export const TabPlace = createContext<Place | null>(null);

export function useTabState<T>(key: string, initial: T) {
  const place = use(TabPlace);
  const [value, set] = useState<T>(() => place?.values.has(key) ? place.values.get(key) as T : initial);
  useLayoutEffect(() => {
    if (place) place.values.set(key, value);
  }, [place, key, value]);
  return [value, set] as const;
}
