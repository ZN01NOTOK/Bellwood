import { useCallback, type KeyboardEvent } from "react";
import { isTerminalToggleShortcut } from "../terminal-model.ts";

const controlKeys: Record<string, string> = {
  Enter: "\r", Backspace: "\x7f", Tab: "\t", Escape: "\x1b",
  ArrowUp: "\x1b[A", ArrowDown: "\x1b[B", ArrowRight: "\x1b[C", ArrowLeft: "\x1b[D",
  Home: "\x1b[H", End: "\x1b[F", Delete: "\x1b[3~", Insert: "\x1b[2~", PageUp: "\x1b[5~", PageDown: "\x1b[6~",
};

export function ConnectingTerminalInput({ send, paste, onRelease, onComposing }: {
  send(data: string): void; paste(data: string): void; onRelease(focused: boolean): void; onComposing(active: boolean): void;
}) {
  const captureFocus = useCallback((node: HTMLTextAreaElement | null) => {
    if (node) return () => onRelease(node === node.ownerDocument.activeElement);
  }, [onRelease]);
  const key = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.metaKey || isTerminalToggleShortcut(event)) return;
    if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === "v") return;
    let data = controlKeys[event.key];
    if (event.ctrlKey && /^[a-z@-\x5f]$/i.test(event.key)) data = String.fromCharCode(event.key.toUpperCase().charCodeAt(0) & 31);
    if (!data) return;
    event.preventDefault();
    send(data);
  };
  return <textarea ref={captureFocus} autoFocus aria-label="Terminal input" autoCapitalize="off" autoCorrect="off" spellCheck={false}
    className="absolute inset-0 h-full w-full resize-none opacity-0" onKeyDown={key}
    onPaste={(e) => { e.preventDefault(); paste(e.clipboardData.getData("text/plain")); }}
    onCompositionStart={() => onComposing(true)} onCompositionEnd={(e) => {
      send(e.currentTarget.value);
      e.currentTarget.value = "";
      onComposing(false);
    }} onInput={(e) => {
      if ((e.nativeEvent as InputEvent).isComposing) return;
      if ((e.nativeEvent as InputEvent).inputType === "insertFromPaste") paste(e.currentTarget.value);
      else send(e.currentTarget.value.replace(/\r?\n/g, "\r"));
      e.currentTarget.value = "";
    }} />;
}
