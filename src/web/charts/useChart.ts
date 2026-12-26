import { useEffect, useMemo, useReducer, useState, type RefObject } from "react";
import { useResolvedTheme } from "../ui-theme.ts";
import { chartCache, chartCacheKey, type ChartCacheEntry } from "./cache.ts";
import { CHART_MAX_SOURCE_CHARS, CHART_VIEWPORT_MARGIN, ChartLoadError, chartRendererOf, renderChart, type ChartRendered, type ChartTheme } from "./registry.ts";

const TOO_LONG_TEXT = `Chart source is too long (over ${CHART_MAX_SOURCE_CHARS.toLocaleString("en-US")} characters), not rendered`;

function useNearViewport(ref: { current: Element | null }, enabled: boolean): boolean {
  const [near, setNear] = useState(typeof IntersectionObserver === "undefined");
  useEffect(() => {
    const el = ref.current;
    if (near || !enabled || el === null) return;
    const observer = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setNear(true), { rootMargin: `${CHART_VIEWPORT_MARGIN}px` });
    observer.observe(el);
    return () => observer.disconnect();
  }, [near, enabled, ref]);
  return near;
}

export interface ChartDrawing {
  readonly renderer: ReturnType<typeof chartRendererOf>;
  readonly theme: ChartTheme;
  /** Names the drawing: its language, its source and the theme. */
  readonly key: string;
  readonly entry: ChartCacheEntry | undefined;
  readonly loading: boolean;
  /** The engine itself could not load, which says nothing about the source. */
  readonly loadFailed: boolean;
}

/** Draws one chart near the viewport into `host`, once for each source and theme. Keep `readTheme` itself between renders. `paintedRef` learns the key that the engine drew there itself. */
export function useChart(language: string, source: string, readTheme: () => ChartTheme, shell: RefObject<Element | null>, host: RefObject<HTMLElement | null>, paintedRef?: RefObject<string | null>): ChartDrawing {
  const renderer = chartRendererOf(language);
  const tooLong = source.length > CHART_MAX_SOURCE_CHARS;
  const uiTheme = useResolvedTheme();
  const theme = useMemo(readTheme, [readTheme, uiTheme]);
  const key = chartCacheKey(language, source, theme.version);
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const [loadFailed, setLoadFailed] = useState(false);
  const entry: ChartCacheEntry | undefined = tooLong ? { ok: false, message: TOO_LONG_TEXT } : chartCache.get(key);
  const near = useNearViewport(shell, entry === undefined && !loadFailed);

  useEffect(() => {
    if (renderer === undefined || tooLong || !near || entry !== undefined || host.current === null) return;
    let cancelled = false;
    let dispose: ChartRendered["dispose"];
    renderChart(renderer, source, theme, host.current).then(
      (result) => {
        chartCache.set(key, { ok: true, svg: result.svg });
        if (cancelled) {
          result.dispose?.();
          return;
        }
        dispose = result.dispose;
        if (paintedRef) paintedRef.current = key;
        refresh();
      },
      (error: unknown) => {
        if (error instanceof ChartLoadError) {
          if (!cancelled) setLoadFailed(true);
          return;
        }
        chartCache.set(key, { ok: false, message: error instanceof Error ? error.message : String(error) });
        if (!cancelled) refresh();
      },
    );
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, [near, key]);

  return { renderer, theme, key, entry, loading: near && entry === undefined && !loadFailed, loadFailed };
}
