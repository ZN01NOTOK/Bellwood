import { useLayoutEffect, useRef, useState } from "react";

export function isClipped(label: HTMLElement) {
  if (label.scrollWidth > label.clientWidth) return true;
  // Integer widths can still agree when a fraction of a pixel triggers an ellipsis.
  const width = label.getBoundingClientRect().width;
  if (width === 0) return false;
  const range = document.createRange();
  if (typeof range.getBoundingClientRect !== "function") return false;
  range.selectNodeContents(label);
  return range.getBoundingClientRect().width > width;
}

export function useClippedTitle(text: string, always = false) {
  const ref = useRef<HTMLSpanElement>(null);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const label = ref.current;
    if (always || !label) return;
    const measure = () => setClipped(isClipped(label));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(label);
    return () => observer.disconnect();
  }, [text, always]);
  return { ref, title: always || clipped ? text : undefined };
}
