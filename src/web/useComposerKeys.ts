import { useEffect, useEffectEvent, type RefObject } from "react";

const OPEN_WINDOW = ['[role="dialog"]', '[role="alertdialog"]'].map((role) => `${role}:not([data-state="closed"])`).join(", ");
const NOT_TEXT = new Set(["button", "checkbox", "radio", "file", "submit", "reset"]);

const matches = (query: string, fallback: boolean): boolean => (typeof window.matchMedia === "function" ? window.matchMedia(query).matches : fallback);
export const isTouch = (): boolean => matches("(pointer: coarse)", false);

/** Whether someone is typing in a field other than this one. */
function isTypingElsewhere(at: EventTarget | null, own: HTMLElement | null): boolean {
  if (!(at instanceof HTMLElement) || at === own) return false;
  if (at.isContentEditable || at.tagName === "TEXTAREA" || at.tagName === "SELECT") return true;
  return at instanceof HTMLInputElement && !NOT_TEXT.has(at.type);
}

/** Whether a message box may take the focus by itself: never on touch, from another field or from under an open window. */
export function mayTakeFocus(own: HTMLElement): boolean {
  if (!matches("(pointer: fine)", true) || isTypingElsewhere(document.activeElement, own) || own.closest("[hidden], [inert]")) return false;
  const open = document.querySelector(OPEN_WINDOW);
  return !open || open.contains(own);
}

/** Whether this key belongs to an input method. Enter can confirm a candidate even when WebKit says that nothing is composing. */
export const isComposingKey = (event: { readonly isComposing: boolean; readonly keyCode: number }): boolean => event.isComposing || event.keyCode === 229;

/** Runs on Escape anywhere in the window that nothing nearer has a use for. `run` says whether it did something. */
export function useComposerEscape(field: RefObject<HTMLElement | null>, run: () => boolean): void {
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.repeat || isComposingKey(event)) return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.target instanceof Node && !document.contains(event.target)) return;
    if (document.activeElement?.closest("[data-terminal-pane]") || document.querySelector(OPEN_WINDOW)) return;
    if (isTypingElsewhere(event.target, field.current) || field.current?.closest("[hidden], [inert]")) return;
    if (run()) event.preventDefault();
  });
  useEffect(() => {
    const controller = new AbortController();
    window.addEventListener("keydown", (event) => onKeyDown(event), { signal: controller.signal });
    return () => controller.abort();
  }, []);
}
