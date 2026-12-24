import { useRef } from "react";
import { CURRENT_LOOK, useTerminalScreen } from "../terminal-screen.ts";
import type { TerminalScreenProps } from "../terminal-screen.ts";

export default function TerminalSurface(props: Omit<TerminalScreenProps, "look">) {
  const element = useRef<HTMLDivElement>(null);
  const onPaste = useTerminalScreen(element, { ...props, look: CURRENT_LOOK });
  return <div ref={element} className="h-full min-w-0" onPasteCapture={onPaste} />;
}
