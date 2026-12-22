import { useRef, type KeyboardEvent } from "react";
import { POPUP_SEARCH_MAX_CHARS, POPUP_SEARCH_MS } from "./limits.ts";

function findMatch(rows: HTMLElement[], at: number, search: string) {
  const prefix = search.length > 1 && [...search].every((letter) => letter === search[0]) ? search[0]! : search;
  const start = at < 0 ? 0 : at + (prefix.length === 1 ? 1 : 0);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[(start + i) % rows.length]!;
    const name = row.querySelector(".t-menu-name")?.textContent?.trim();
    if (name?.toLowerCase().startsWith(prefix)) return row;
  }
}

// Deferred focus can leave a queued Enter on the previous action.
export function usePopupNavigation(kind: "menu" | "listbox") {
  const search = useRef({ text: "", time: 0 });
  const clear = () => { search.current.text = ""; };
  function onKeyDownCapture(event: KeyboardEvent<HTMLElement>) {
    const { currentTarget, target, key } = event;
    if (event.defaultPrevented || event.nativeEvent.isComposing || !(target instanceof Element)) return;
    if (target.closest('[role="menu"], [role="listbox"]') !== currentTarget) return;
    const loop = kind === "menu";
    const modified = event.ctrlKey || event.altKey || event.metaKey;
    const previous = event.timeStamp - search.current.time < POPUP_SEARCH_MS ? search.current.text : "";
    const typing = !modified && key.length === 1 && (key !== " " || previous !== "");
    const first = key === "Home" || (loop && key === "PageUp");
    const last = key === "End" || (loop && key === "PageDown");
    if (!typing && !first && !last && key !== "ArrowUp" && key !== "ArrowDown") return;
    if (!typing && loop && (modified || event.shiftKey)) return;

    event.preventDefault();
    const rows = [...currentTarget.querySelectorAll<HTMLElement>(':is([role="menuitem"], [role="menuitemradio"], [role="option"]):not([aria-disabled="true"])')];
    if (!rows.length) return;
    const at = rows.findIndex((row) => row === currentTarget.ownerDocument.activeElement);
    if (typing) {
      const text = (previous + key.toLowerCase()).slice(0, POPUP_SEARCH_MAX_CHARS);
      search.current = { text, time: event.timeStamp };
      findMatch(rows, at, text)?.focus();
      return;
    }
    clear();
    if (first) rows[0]!.focus();
    else if (last) rows.at(-1)!.focus();
    else {
      const next = key === "ArrowDown" ? at + 1 : (at < 0 ? rows.length : at) - 1;
      rows[loop ? (next + rows.length) % rows.length : next]?.focus();
    }
  }
  return { onKeyDownCapture, onCloseAutoFocus: clear };
}
