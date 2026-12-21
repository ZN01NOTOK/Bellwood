import { useLayoutEffect, useRef, useState } from "react";

export function useClippedTitle(text: string, always = false) {
  const ref = useRef<HTMLSpanElement>(null);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const label = ref.current;
    if (always || !label) return;
    const measure = () => setClipped(label.scrollWidth > label.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(label);
    return () => observer.disconnect();
  }, [text, always]);
  return { ref, title: always || clipped ? text : undefined };
}
