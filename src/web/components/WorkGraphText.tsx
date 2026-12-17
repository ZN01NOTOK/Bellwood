import { useLayoutEffect, useRef, useState } from "react";
import type * as React from "react";
import { createPortal } from "react-dom";
import { OVERVIEW_TOOLTIP_GAP_PX as gap, OVERVIEW_TOOLTIP_PAD_PX as padding } from "../limits.ts";

function WorkGraphTextCaption({ anchor, label }: { anchor: HTMLElement; label: string }): React.ReactElement {
  const caption = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = caption.current;
    if (el === null) return;
    const place = () => {
      const { left, top, bottom } = anchor.getBoundingClientRect();
      const { width, height } = document.documentElement.getBoundingClientRect();
      const clip = anchor.closest('[data-panel-body="scroll"], [data-panel-body="virtual"]')?.getBoundingClientRect();
      el.style.visibility = clip !== undefined && (bottom <= clip.top || top >= clip.bottom) ? "hidden" : "visible";
      const alongside = left - el.offsetWidth - gap;
      const below = bottom + gap;
      const x = alongside >= padding ? alongside : Math.max(padding, Math.min(left, width - el.offsetWidth - padding));
      const y = alongside >= padding ? Math.max(padding, Math.min(top, height - el.offsetHeight - padding))
        : below + el.offsetHeight <= height - padding ? below : Math.max(padding, top - el.offsetHeight - gap);
      el.style.left = `${x}px`;
      el.style.top = `${y}px`;
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, { capture: true, passive: true });
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, { capture: true });
    };
  }, [anchor, label]);

  return createPortal(
    <div ref={caption} role="tooltip" className="work-graph-full-text">{label}</div>,
    document.body,
  );
}

/** Reveal clipped desktop graph text to the keyboard without adding a row or changing its action. */
export function WorkGraphText({
  label,
  passive,
  children,
}: {
  label: string;
  passive: boolean;
  children: React.ReactNode;
}): React.ReactElement {
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const [clipped, setClipped] = useState(false);
  const [focused, setFocused] = useState(false);

  useLayoutEffect(() => {
    if (anchor === null) return;
    const text = [...anchor.querySelectorAll<HTMLElement>("[data-work-ellipsis]")];
    const measure = () => setClipped(text.some((part) => part.scrollWidth > part.clientWidth));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const resize = new ResizeObserver(measure);
    for (const part of text) resize.observe(part);
    const fonts = anchor.ownerDocument.fonts;
    fonts?.addEventListener("loadingdone", measure);
    return () => {
      resize.disconnect();
      fonts?.removeEventListener("loadingdone", measure);
    };
  }, [anchor, label]);

  const readOnlyTarget = passive && clipped;
  const open = clipped && focused && anchor !== null;

  return (
    <div
      ref={setAnchor}
      className="work-graph-text"
      role={readOnlyTarget ? "group" : undefined}
      aria-label={readOnlyTarget ? label : undefined}
      tabIndex={readOnlyTarget ? 0 : undefined}
      onFocus={(event) => setFocused(event.target.matches(":focus-visible"))}
      onBlur={() => setFocused(false)}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        event.stopPropagation();
        event.preventDefault();
        setFocused(false);
      }}
    >
      {children}
      {open && <WorkGraphTextCaption anchor={anchor} label={label} />}
    </div>
  );
}
