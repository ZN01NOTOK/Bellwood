import { TOUCH_CLICK_TIMEOUT_MS } from "./limits.ts";

// A compatibility mouse sequence after a tap can give click a different pointer id.
export function trackTouchClick(down: PointerEvent, match: (click: MouseEvent) => void): () => void {
  const controller = new AbortController();
  const options = { capture: true, passive: true, signal: controller.signal };
  let timer: number | undefined;
  const stop = () => {
    window.clearTimeout(timer);
    controller.abort();
  };
  const here = (point: MouseEvent | Touch) => point.target === down.target && point.clientX === down.clientX && point.clientY === down.clientY;
  let finger: number | undefined;
  let next = "touchstart";
  for (const type of ["pointerdown", "pointercancel", "touchmove", "touchcancel", "scroll", "keydown", "contextmenu", "visibilitychange"]) {
    document.addEventListener(type, stop, options);
  }
  document.addEventListener("touchstart", (event) => {
    const touch = event.changedTouches[0];
    if (!event.isTrusted || next !== event.type || event.touches.length !== 1 || event.changedTouches.length !== 1 || !touch || !here(touch)) return stop();
    finger = touch.identifier;
    next = "pointerup";
  }, options);
  document.addEventListener("pointerup", (event) => {
    if (!event.isTrusted || next !== event.type || event.pointerId !== down.pointerId || event.pointerType !== "touch" || !here(event)) return stop();
    timer = window.setTimeout(stop, TOUCH_CLICK_TIMEOUT_MS);
    next = "touchend";
  }, options);
  document.addEventListener("touchend", (event) => {
    const touch = event.changedTouches[0];
    if (!event.isTrusted || next !== event.type || event.touches.length !== 0 || event.changedTouches.length !== 1 || !touch || touch.identifier !== finger || !here(touch)) return stop();
    next = "mousedown";
  }, options);
  // The tap produces a mousedown with no button held and no intervening pointerdown.
  for (const type of ["mousedown", "mouseup", "click"] as const) {
    document.addEventListener(type, (event) => {
      if (!event.isTrusted || next !== event.type || !here(event) || event.button !== 0 || event.buttons !== 0 || event.detail !== 1) return stop();
      if (type === "click") {
        stop();
        if ("pointerType" in event && event.pointerType === "mouse" && "isPrimary" in event && event.isPrimary) match(event);
      } else next = type === "mousedown" ? "mouseup" : "click";
    }, options);
  }
  return stop;
}
