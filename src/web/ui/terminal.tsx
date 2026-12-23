import { useCallback, useEffect, useRef, useState } from "react";
import { UI_TARGET } from "../../shared/ui-target.ts";
import { ConnectingTerminalInput } from "../components/ConnectingTerminalInput.tsx";
import type TerminalSurface from "../components/TerminalSurface.tsx";
import type { TerminalInput, TerminalLook } from "../components/TerminalSurface.tsx";
import type { TerminalInputBuffer } from "../terminal-input.ts";
import { terminalThemeOf, type TerminalUiEvent } from "../terminal-model.ts";
import { Loader } from "./loader.tsx";

const LOOK: TerminalLook = {
  // Programs in the shell pick from the sixteen colors, so those keep their meaning.
  themeOf: (theme) => {
    const { base, ink, selected } = UI_TARGET.colors[theme];
    return { ...terminalThemeOf(theme), background: base, foreground: ink, cursor: ink, cursorAccent: base, selectionBackground: selected };
  },
  sizeRem: UI_TARGET.typeRem.code.size,
  lineRem: UI_TARGET.typeRem.code.line,
};

interface TargetTerminalProps {
  /** The shell to show. Null while one is on its way, or when it is gone. */
  id: string | null;
  /** Takes what is typed before the shell answers. Each request has its own. */
  buffer: TerminalInputBuffer;
  /** A new number starts again with an empty screen. */
  requestSeq: number;
  /** A shell is on its way: the loader moves and typing is kept for it. */
  opening: boolean;
  /** Receives focus and clear while the screen is there. Keep it stable, as a new function draws the screen again. */
  onInputReady: (input: TerminalInput | null) => void;
  /** Hears that the shell opened, ended, was cut off or could not be shown. Keep it stable. */
  dispatch: (event: TerminalUiEvent) => void;
}

function TerminalScreen({ Surface, opening, onInputReady, ...props }: TargetTerminalProps & { Surface: typeof TerminalSurface | null }) {
  const { buffer } = props;
  const [composing, setComposing] = useState(false);
  const takesFocus = useRef(opening);
  const release = useCallback((focused: boolean) => { takesFocus.current = focused; }, []);
  const ready = useCallback((input: TerminalInput | null) => {
    onInputReady(input);
    if (takesFocus.current) input?.focus();
  }, [onInputReady]);
  // Swapping the field in the middle of a composition would lose the unfinished word.
  if (Surface && !composing) return <Surface {...props} onInputReady={ready} look={LOOK} />;
  return opening
    ? <ConnectingTerminalInput send={(data) => buffer.send(data)} paste={(text) => { buffer.queuePaste(text); }} onRelease={release} onComposing={setComposing} />
    : null;
}

/** The screen of a terminal. It fills a panel in fill mode. What the shell needs from you stands outside it. */
export function TargetTerminal(props: TargetTerminalProps) {
  const { requestSeq, opening, dispatch } = props;
  const [Surface, setSurface] = useState<typeof TerminalSurface | null>(null);
  useEffect(() => {
    if (Surface) return;
    let current = true;
    void import("../components/TerminalSurface.tsx").then(
      (module) => { if (current) setSurface(() => module.default); },
      () => { if (current) dispatch({ type: "open_failed", requestSeq, message: "Could not load terminal" }); },
    );
    return () => { current = false; };
  }, [Surface, dispatch, requestSeq]);
  return (
    <div className="t-terminal" data-terminal-surface="" aria-busy={opening || undefined}>
      <TerminalScreen key={requestSeq} {...props} Surface={Surface} />
      {opening && <div className="t-terminal-wait"><Loader size="page" /></div>}
    </div>
  );
}
