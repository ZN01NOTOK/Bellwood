import { useLayoutEffect, useRef, type Ref } from "react";
import { hideOwnTitle } from "../charts/own-title.ts";
import { sanitizeSvg } from "../charts/sanitize-svg.ts";
import { CHART_MIN_HEIGHT, CHART_MIN_INLINE_FONT_PX } from "../charts/registry.ts";
import { TargetButton, TargetIconButton } from "./button.tsx";
import { Loader } from "./loader.tsx";
import { useScrollArea } from "./scroll-area.ts";
import { Code, Maximize2 } from "./target-icons.ts";
import { TruncatedText } from "./truncated-text.tsx";

interface TargetChartProps {
  /** Which drawing this is: its language, its source and the theme. A new one starts with an empty place. */
  id: string;
  title: string;
  /** loading keeps its place, and failed says so with a way to the source. */
  state: "loading" | "ready" | "failed";
  /** The finished drawing. It is cleaned again before it goes into the page, and left out when the engine has drawn in hostRef itself. */
  svg?: string | null;
  /** The text size that the chart was drawn with. A wide chart scrolls before its text gets too small. */
  fontSize: number;
  /** Where an engine draws, and what a lazy loader watches. */
  hostRef?: Ref<HTMLDivElement>;
  onSource: () => void;
  onZoom?: () => void;
}

/** A chart in a card. It never widens the message. */
export function TargetChart({ id, title, state, svg = null, fontSize, hostRef, onSource, onZoom }: TargetChartProps) {
  const card = useRef<HTMLElement>(null);
  const scroll = useScrollArea<HTMLDivElement>();
  useLayoutEffect(() => {
    const host = card.current?.querySelector(".t-chart-host");
    if (!host || state !== "ready") return;
    if (svg !== null && host.childElementCount === 0) host.innerHTML = sanitizeSvg(svg);
    const drawn = host.querySelector("svg");
    if (drawn) hideOwnTitle(drawn, title);
    const width = drawn?.viewBox?.baseVal?.width ?? 0;
    if (drawn && width > 0) drawn.style.minWidth = `${Math.floor((width * CHART_MIN_INLINE_FONT_PX) / fontSize)}px`;
  }, [id, title, state, svg, fontSize]);
  if (state === "failed") {
    return (
      <div className="t-chart" data-failed="" role="group" aria-label={title}>
        <TruncatedText className="t-chart-title">Couldn’t draw this chart</TruncatedText>
        <TargetButton size="small" onClick={onSource}>View source</TargetButton>
      </div>
    );
  }
  return (
    <figure ref={card} className="t-chart" aria-label={title}>
      <figcaption className="t-chart-head">
        <TruncatedText className="t-chart-title">{title}</TruncatedText>
        <TargetIconButton quiet aria-label="View source" onClick={onSource}><Code /></TargetIconButton>
        {onZoom && state === "ready" && <TargetIconButton quiet aria-label="Zoom in" onClick={onZoom}><Maximize2 /></TargetIconButton>}
      </figcaption>
      <div ref={scroll} className="t-chart-body" style={state === "loading" ? { minHeight: CHART_MIN_HEIGHT } : undefined}>
        <div key={id} ref={hostRef} className="t-chart-host" />
        {state === "loading" && <span className="t-chart-wait"><Loader size="page" /></span>}
      </div>
    </figure>
  );
}
