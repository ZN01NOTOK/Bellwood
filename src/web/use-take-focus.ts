import { useEffect, type RefObject } from "react";

/** For what the reader opened: it takes the focus, and gives it back when it goes while it still has it. */
export function useTakeFocus(root: RefObject<HTMLElement | null>, takeFocus: boolean): void {
  useEffect(() => {
    if (!takeFocus) return;
    const opener = document.activeElement;
    const place = root.current;
    place?.focus({ preventScroll: true });
    return () => {
      const left = document.activeElement === document.body || place?.contains(document.activeElement);
      if (left && opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, [root, takeFocus]);
}
