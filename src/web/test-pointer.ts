import { userEvent } from "@testing-library/user-event";

/**
 * Runs one user-event input with the click a browser would send: numbered and typed like the pointer whose release caused it.
 * user-event sends every click as pointer 0 without a type. Clicks that name their own type stay as written, and nothing outlives the call.
 */
export async function withPointerClicks<T>(input: () => Promise<T>): Promise<T> {
  let released: PointerEvent | null = null;
  const onRelease = (event: PointerEvent) => {
    released = event;
  };
  const onClick = (event: MouseEvent) => {
    if (!released || event.detail === 0 || !("pointerType" in event) || event.pointerType !== "") return;
    const { pointerId, pointerType, isPrimary } = released;
    const { detail, button, buttons, clientX, clientY, altKey, ctrlKey, metaKey, shiftKey } = event;
    released = null;
    event.stopImmediatePropagation();
    event.preventDefault();
    event.target!.dispatchEvent(new PointerEvent("click", {
      bubbles: true, cancelable: true, composed: true, pointerId, pointerType, isPrimary, detail, button, buttons, clientX, clientY, altKey, ctrlKey, metaKey, shiftKey,
    }));
  };
  window.addEventListener("pointerup", onRelease, true);
  window.addEventListener("click", onClick, true);
  try {
    return await input();
  } finally {
    window.removeEventListener("pointerup", onRelease, true);
    window.removeEventListener("click", onClick, true);
  }
}

/** For controls behind the press guard, which drops a click whose pointer never went down on them. */
export const pointerClick = (element: Element) => withPointerClicks(() => userEvent.click(element));
export const pointerType = (element: Element, text: string) => withPointerClicks(() => userEvent.type(element, text));
