import { useEffect } from "react";

const MOVES_FOCUS = new Set(["Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);
const writes = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || target.matches("textarea, select, input:not([type='checkbox'], [type='radio'], [type='range'])"));

/**
 * Marks the page while the pointer is in use, so that target.css draws a focus ring only for the keyboard.
 * WebKit matches :focus-visible on whatever a script focuses, such as the row of a menu under the pointer.
 */
export function useInputKind(): void {
  useEffect(() => {
    const { dataset } = document.documentElement;
    const stop = new AbortController();
    const options = { capture: true, passive: true, signal: stop.signal };
    const onPointer = () => {
      if (dataset.input !== "pointer") dataset.input = "pointer";
    };
    onPointer();
    document.addEventListener("pointerdown", onPointer, options);
    document.addEventListener("pointermove", (event) => {
      // A menu that opens under a still pointer sends a move as well.
      if (event.movementX !== 0 || event.movementY !== 0) onPointer();
    }, options);
    document.addEventListener("keydown", (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey || !MOVES_FOCUS.has(event.key)) return;
      // Arrows move the text cursor in a field.
      if (event.key === "Tab" || !writes(event.target)) delete dataset.input;
    }, options);
    return () => {
      stop.abort();
      delete dataset.input;
    };
  }, []);
}
