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

const ANSWER_BUTTON = "[data-ask-option], [data-card-reply] button";

function trackAnswers(card: HTMLElement) {
  const buttons = card.querySelectorAll<HTMLButtonElement>(ANSWER_BUTTON);
  const positions = new Map<Element, { rect: DOMRect; movedAt: number }>();
  const sample = () => {
    const now = performance.now();
    for (const button of buttons) {
      const rect = button.getBoundingClientRect();
      const last = positions.get(button)?.rect;
      if (rect.top !== last?.top || rect.left !== last.left || rect.width !== last.width || rect.height !== last.height) {
        positions.set(button, { rect, movedAt: now });
      }
    }
  };
  const stop = trackPosition(card, sample);
  return { sample, stop, positions };
}

export function useAskPress(enabled: boolean, messageId: number, optionCount: number) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const card = ref.current;
    if (!card || !enabled) return;
    const { sample, stop, positions } = trackAnswers(card);
    let press: { button: Element; at: number } | undefined;
    const cancel = () => { press = undefined; };
    const down = (event: PointerEvent) => {
      if (event.pointerType === "touch" && !event.isPrimary) return cancel();
      const button = event.target instanceof Element && event.target.closest(ANSWER_BUTTON);
      if (!button) return cancel();
      sample();
      press = { button, at: Math.min(event.timeStamp, performance.now()) };
    };
    const click = (event: MouseEvent) => {
      if (event.detail === 0 || !(event.target instanceof Element)) return;
      const button = event.target.closest(ANSWER_BUTTON);
      if (!button) return;
      sample();
      const position = positions.get(button);
      if (!position || press?.button !== button || press.at - position.movedAt < MOBILE_ASK_SETTLE_MS) {
        event.preventDefault();
        event.stopPropagation();
      }
      cancel();
    };
    card.addEventListener("pointerdown", down, true);
    card.addEventListener("pointercancel", cancel, true);
    card.addEventListener("click", click, true);
    return () => {
      stop();
      card.removeEventListener("pointerdown", down, true);
      card.removeEventListener("pointercancel", cancel, true);
      card.removeEventListener("click", click, true);
    };
  }, [enabled, messageId, optionCount]);
  return ref;
}
