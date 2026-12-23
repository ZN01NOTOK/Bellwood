import { AlertCircle, ChartNetwork, Code, Maximize2 } from "../ui/icons.ts";
import { BusyIcon } from "../ui/status-glyphs.tsx";
import { memo, useLayoutEffect, useRef, useState } from "react";
import { CHART_MIN_HEIGHT, CHART_MIN_INLINE_FONT_PX, ChartLoadError } from "../charts/registry.ts";
import { chartTheme } from "../charts/theme.ts";
import { useChart } from "../charts/useChart.ts";
import { cn } from "../lib/utils.ts";
import { ChartZoomDialog } from "./ChartZoomDialog.tsx";
import { BarButton, CodeBody, CodeView, CopyCodeButton } from "./CodeBlock.tsx";

const firstLine = (message: string) => message.split("\n", 1)[0]!.trim();

function FailedChart({ language, source, message }: { language: string; source: string; message: string }) {
  return (
    <div data-chart-failed className="md-chart-failed">
      <div data-chart-error title={message} className="mb-1.5 flex items-center gap-2 text-minor text-danger">
        <AlertCircle className="size-3 shrink-0" />
        <span className="truncate">{firstLine(message)}</span>
      </div>
      <CodeView code={source} language={language} />
    </div>
  );
}

export const ChartBlock = memo(function ChartBlock({ language, source }: { language: string; source: string }) {
  const [showSource, setShowSource] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const zoomButton = useRef<HTMLButtonElement>(null);
  const shell = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const painted = useRef<string | null>(null);
  const { renderer, theme, key, entry, loading, loadFailed } = useChart(language, source, chartTheme, shell, host, painted);

  useLayoutEffect(() => {
    if (entry?.ok !== true) {
      painted.current = null;
      return;
    }
    if (host.current !== null && painted.current !== key) {
      host.current.innerHTML = entry.svg;
      painted.current = key;
    }
  });

  useLayoutEffect(() => {
    const svg = host.current?.querySelector("svg");
    const width = svg?.viewBox?.baseVal?.width ?? 0;
    if (svg && width > 0) svg.style.minWidth = `${Math.floor((width * CHART_MIN_INLINE_FONT_PX) / theme.fontSize)}px`;
  });

  if (renderer === undefined) return <CodeView code={source} language={language} />;
  if (loadFailed) return <FailedChart language={language} source={source} message={new ChartLoadError(undefined).message} />;
  if (entry?.ok === false) return <FailedChart language={language} source={source} message={entry.message} />;

  const ok = entry?.ok === true;
  const ToggleIcon = showSource ? ChartNetwork : Code;
  return (
    <>
      <div ref={shell} data-chart data-chart-language={language} className="md-code md-chart">
        <div className="md-code-bar">
          <span data-chart-lang className="md-code-lang">
            {language}
          </span>
          <BarButton aria-label="View source" aria-pressed={showSource} onClick={() => setShowSource((v) => !v)}>
            <ToggleIcon className="size-3.5" />
          </BarButton>
          {ok && !showSource && (
            <BarButton ref={zoomButton} aria-label="Zoom" aria-haspopup="dialog" onClick={() => setZoomed(true)}>
              <Maximize2 className="size-3" />
            </BarButton>
          )}
          <CopyCodeButton code={source} />
        </div>
        {showSource && (
          <div data-chart-source>
            <CodeBody code={source} language={renderer.sourceLanguage} />
          </div>
        )}
        <div
          data-chart-body
          hidden={showSource}
          onClick={ok && renderer.zoomOnClick ? () => setZoomed(true) : undefined}
          style={ok ? undefined : { minHeight: CHART_MIN_HEIGHT }}
          className={cn("md-chart-body", ok && renderer.zoomOnClick && "cursor-zoom-in")}
        >
          <div key={key} ref={host} data-chart-host />
          {loading && (
            <div data-chart-loading className="absolute inset-0 flex items-center justify-center text-muted-foreground">
              <BusyIcon className="size-5" aria-hidden="true" />
            </div>
          )}
        </div>
      </div>
      {zoomed && entry?.ok === true && <ChartZoomDialog svg={entry.svg} opener={zoomButton} onOpenChange={setZoomed} />}
    </>
  );
});
