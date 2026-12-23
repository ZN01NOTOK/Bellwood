import { useCallback, type KeyboardEvent } from "react";
import { terminalKeyData } from "../terminal-keys.ts";

export function ConnectingTerminalInput({ send, paste, onRelease, onComposing }: {
  send(data: string): void; paste(data: string): void; onRelease(focused: boolean): void; onComposing(active: boolean): void;
}) {
  const captureFocus = useCallback((node: HTMLTextAreaElement | null) => {
    if (node) return () => onRelease(node === node.ownerDocument.activeElement);
  }, [onRelease]);
  const key = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const data = terminalKeyData(event);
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
