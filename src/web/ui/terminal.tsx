import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { UI_TARGET } from "../../shared/ui-target.ts";
import type { TerminalInputBuffer } from "../terminal-input.ts";
import { terminalKeyData } from "../terminal-keys.ts";
import { terminalThemeOf, type TerminalUiEvent } from "../terminal-model.ts";
import type { TerminalInput, TerminalLook, TerminalScreenProps, useTerminalScreen } from "../terminal-screen.ts";
import { Loader } from "./loader.tsx";

const LOOK: TerminalLook = {
  minimumContrastRatio: 7,
  // Programs in the shell pick from the sixteen colors, so those keep their meaning.
  themeOf: (theme) => {
    const { base, ink, selected } = UI_TARGET.colors[theme];
    return { ...terminalThemeOf(theme), background: base, foreground: ink, cursor: ink, cursorAccent: base, selectionBackground: selected };
  },
  sizeRem: UI_TARGET.typeRem.code.size,
  lineRem: UI_TARGET.typeRem.code.line,
  weight: UI_TARGET.typeRem.code.weight,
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

/** Takes the focus and what is typed while the shell is on its way. */
function WaitingInput({ buffer, onRelease, onComposing }: { buffer: TerminalInputBuffer; onRelease: (focused: boolean) => void; onComposing: (active: boolean) => void }) {
  const field = useCallback((node: HTMLTextAreaElement | null) => {
    if (node) return () => onRelease(node === node.ownerDocument.activeElement);
  }, [onRelease]);
  const take = (event: FormEvent<HTMLTextAreaElement>) => {
    const { isComposing, inputType } = event.nativeEvent as InputEvent;
    if (isComposing) return;
    const { value } = event.currentTarget;
    if (inputType === "insertFromPaste") buffer.queuePaste(value);
    else buffer.send(value.replace(/\r?\n/g, "\r"));
    event.currentTarget.value = "";
  };
  return (
    <textarea
      ref={field}
      autoFocus
      aria-label="Terminal input"
      autoCapitalize="off"
      autoCorrect="off"
      spellCheck={false}
      className="t-terminal-input"
      onKeyDown={(event) => {
        const data = terminalKeyData(event);
        if (!data) return;
        event.preventDefault();
        buffer.send(data);
      }}
      onPaste={(event) => {
        event.preventDefault();
        buffer.queuePaste(event.clipboardData.getData("text/plain"));
      }}
      onCompositionStart={() => onComposing(true)}
      onCompositionEnd={(event) => {
        buffer.send(event.currentTarget.value);
        event.currentTarget.value = "";
        onComposing(false);
      }}
      onInput={take}
    />
  );
}

type UseScreen = typeof useTerminalScreen;

/** The hook is loaded on demand and stays the same one while this is on the page. */
function Shell({ useScreen, ...props }: TerminalScreenProps & { useScreen: UseScreen }) {
  const element = useRef<HTMLDivElement>(null);
  return <div ref={element} className="t-terminal-shell" onPasteCapture={useScreen(element, props)} />;
}

function TerminalScreen({ useScreen, opening, onInputReady, ...props }: TargetTerminalProps & { useScreen: UseScreen | null }) {
  const [composing, setComposing] = useState(false);
  const takesFocus = useRef(opening);
  const release = useCallback((focused: boolean) => { takesFocus.current = focused; }, []);
  const ready = useCallback((input: TerminalInput | null) => {
    onInputReady(input);
    if (takesFocus.current) input?.focus();
  }, [onInputReady]);
  // Swapping the field in the middle of a composition would lose the unfinished word.
  if (useScreen && !composing) return <Shell {...props} useScreen={useScreen} onInputReady={ready} look={LOOK} />;
  return opening ? <WaitingInput buffer={props.buffer} onRelease={release} onComposing={setComposing} /> : null;
}

/** The screen of a terminal. It fills a panel in fill mode. What the shell needs from you stands outside it. */
export function TargetTerminal(props: TargetTerminalProps) {
  const { requestSeq, opening, dispatch } = props;
  const [useScreen, setUseScreen] = useState<UseScreen | null>(null);
  const isLoaded = useScreen !== null;
  useEffect(() => {
    if (isLoaded) return;
    let current = true;
    void import("../terminal-screen.ts").then(
      (module) => { if (current) setUseScreen(() => module.useTerminalScreen); },
      () => { if (current) dispatch({ type: "open_failed", requestSeq, message: "Could not load terminal" }); },
    );
    return () => { current = false; };
  }, [isLoaded, dispatch, requestSeq]);
  return (
    <div className="t-terminal" data-terminal-surface="" aria-busy={opening || undefined}>
      <TerminalScreen key={requestSeq} {...props} useScreen={useScreen} />
      {opening && <div className="t-terminal-wait"><Loader size="page" /></div>}
    </div>
  );
}
