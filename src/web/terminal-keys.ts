import type { KeyboardEvent } from "react";
import { isTerminalToggleShortcut } from "./terminal-model.ts";

const controlKeys: Record<string, string> = {
  Enter: "\r", Backspace: "\x7f", Tab: "\t", Escape: "\x1b",
  ArrowUp: "\x1b[A", ArrowDown: "\x1b[B", ArrowRight: "\x1b[C", ArrowLeft: "\x1b[D",
  Home: "\x1b[H", End: "\x1b[F", Delete: "\x1b[3~", Insert: "\x1b[2~", PageUp: "\x1b[5~", PageDown: "\x1b[6~",
};

/** What a key sends to a shell that has not answered yet, or undefined for a key that types text or belongs to the app. */
export function terminalKeyData(event: KeyboardEvent<HTMLElement>): string | undefined {
  if (event.nativeEvent.isComposing || event.metaKey || isTerminalToggleShortcut(event)) return undefined;
  if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === "v") return undefined;
  if (event.ctrlKey && /^[a-z@-\x5f]$/i.test(event.key)) return String.fromCharCode(event.key.toUpperCase().charCodeAt(0) & 31);
  return controlKeys[event.key];
}
