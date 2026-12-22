import { useLayoutEffect, useRef } from "react";
import { MOBILE_ASK_SETTLE_MS } from "../limits.ts";

function trackPosition(card: HTMLElement, sample: () => void) {
  let frame = 0;
  const tick = () => {
    sample();
    frame = requestAnimationFrame(tick);
  };
  const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver((entries) => {
    cancelAnimationFrame(frame);
    if (entries.at(-1)?.isIntersecting) tick();
  });
  if (observer) {
    sample();
    observer.observe(card);
  } else tick();
  return () => {
    observer?.takeRecords();
    observer?.disconnect();
    cancelAnimationFrame(frame);
  };
}

export function useAskPress(enabled: boolean, messageId: number) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const card = ref.current;
    if (!card || !enabled) return;
    let position: DOMRect | undefined;
    let movedAt = 0;
    let pressedAt = -Infinity;
    const sample = () => {
      const rect = card.getBoundingClientRect();
      if (rect.top !== position?.top || rect.left !== position.left) {
        position = rect;
        movedAt = performance.now();
      }
    };
    const cancel = () => { pressedAt = -Infinity; };
    const down = (event: PointerEvent) => {
      if (event.pointerType === "touch" && !event.isPrimary) return cancel();
      sample();
      pressedAt = Math.min(event.timeStamp, performance.now());
    };
    const click = (event: MouseEvent) => {
      if (event.detail === 0 || !(event.target instanceof Element)) return;
      if (!event.target.closest("[data-ask-option], [data-card-reply] button")) return;
      sample();
      if (pressedAt - movedAt < MOBILE_ASK_SETTLE_MS) {
        event.preventDefault();
        event.stopPropagation();
      }
      cancel();
    };
    const stop = trackPosition(card, sample);
    card.addEventListener("pointerdown", down, true);
    card.addEventListener("pointercancel", cancel, true);
    card.addEventListener("click", click, true);
    return () => {
      stop();
      card.removeEventListener("pointerdown", down, true);
      card.removeEventListener("pointercancel", cancel, true);
      card.removeEventListener("click", click, true);
    };
  }, [enabled, messageId]);
  return ref;
}
