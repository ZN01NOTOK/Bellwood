import { useLayoutEffect, useRef } from "react";
import type { ClipboardEvent, RefObject } from "react";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { API_PATHS, type TerminalClientFrame, type TerminalServerFrame } from "../shared/index.ts";
import { FONT_STACKS, type ResolvedTheme } from "../shared/ui-tokens.ts";
import { useClient } from "./device-scope.tsx";
import { TERMINAL_XTERM_SCROLLBACK_LINES } from "./limits.ts";
import { TERMINAL_MISSING, TERMINAL_TAKEN_OVER, type TerminalInputBuffer } from "./terminal-input.ts";
import { readRootRemPx } from "./shell-layout.ts";
import { isTerminalToggleShortcut, terminalThemeOf, type TerminalUiEvent } from "./terminal-model.ts";
import { useResolvedTheme } from "./ui-theme.ts";

export interface TerminalInput {
  focus(): void;
  clear(): void;
}

export interface TerminalLook {
  readonly themeOf: (theme: ResolvedTheme) => ITheme;
  readonly sizeRem: number;
  /** The height of a row. Without it the font decides. */
  readonly lineRem?: number;
  /** The weight of plain output. Without it the terminal decides. */
  readonly weight?: number;
}

/** The look of today's desktop and the phone. */
export const CURRENT_LOOK: TerminalLook = { themeOf: terminalThemeOf, sizeRem: 0.8 };

export interface TerminalScreenProps {
  design?: true;
  id: string | null;
  buffer: TerminalInputBuffer;
  requestSeq: number;
  onInputReady: (handle: TerminalInput | null) => void;
  dispatch: (event: TerminalUiEvent) => void;
  /** Keep the same object while the terminal is shown. A new one draws it again without its output. */
  look: TerminalLook;
}

// xterm multiplies the glyph height, a whole number of device pixels, and rounds the row down.
function setRowHeight(terminal: Terminal, host: HTMLElement, px: number): boolean {
  terminal.options.lineHeight = 1;
  const glyph = Number.parseFloat(host.querySelector<HTMLElement>(".xterm-rows > div")?.style.height ?? "");
  if (!(glyph > 0)) return false;
  terminal.options.lineHeight = Math.max(1, (px + 0.5 / window.devicePixelRatio) / glyph);
  return true;
}

/** Draws a shell into an element that the caller owns. Returns what the element does with a paste that comes before the shell answers. */
export function useTerminalScreen(element: RefObject<HTMLDivElement | null>, { id, buffer, requestSeq, onInputReady, dispatch, look, design }: TerminalScreenProps): (event: ClipboardEvent<HTMLElement>) => void {
  const client = useClient();
  const view = useRef<{ terminal: Terminal; measure(): void } | null>(null);
  useLayoutEffect(() => {
    const host = element.current;
    if (!host) return;
    const terminal = new Terminal({
      theme: look.themeOf(useResolvedTheme.getState()), minimumContrastRatio: 4.5, scrollback: TERMINAL_XTERM_SCROLLBACK_LINES,
      fontFamily: FONT_STACKS.code, fontSize: Math.round(readRootRemPx() * look.sizeRem),
      ...(look.weight === undefined ? {} : { fontWeight: look.weight }), cursorBlink: true, allowProposedApi: false,
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(host);
    const unsubscribe = useResolvedTheme.subscribe((theme) => { terminal.options.theme = look.themeOf(theme); });
    terminal.attachCustomKeyEventHandler((event) => !isTerminalToggleShortcut(event) && buffer.acceptsKey(event));
    onInputReady({ focus: () => terminal.focus(), clear: () => { terminal.clear(); terminal.focus(); } });
    terminal.onData((data) => buffer.send(data));
    let sizedFor = "";
    const measure = () => {
      const rem = readRootRemPx();
      terminal.options.fontSize = Math.round(rem * look.sizeRem);
      const size = `${rem} ${window.devicePixelRatio}`;
      if (look.lineRem !== undefined && size !== sizedFor && setRowHeight(terminal, host, rem * look.lineRem)) sizedFor = size;
      fit.fit();
    };
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    view.current = { terminal, measure };
    return () => {
      view.current = null;
      unsubscribe();
      observer.disconnect();
      onInputReady(null);
      terminal.dispose();
    };
  }, [element, buffer, look, onInputReady]);

  useLayoutEffect(() => {
    if (!id || !view.current) return;
    const { terminal, measure } = view.current;
    const url = new URL(client.url(API_PATHS.terminalWs(id)), location.href);
    if (design) url.searchParams.set("intent", "design");
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url);
    let exited = false;
    let ready = false;
    let disposed = false;
    const send = (frame: TerminalClientFrame) => {
      if (ws.readyState === WebSocket.OPEN && ready && !exited) ws.send(JSON.stringify(frame));
    };
    const resize = terminal.onResize(({ rows, cols }) => send({ type: "resize", rows, cols }));
    ws.onmessage = (event: MessageEvent<string>) => {
      const frame = JSON.parse(event.data) as TerminalServerFrame;
      if (frame.type === "ready") {
        if (ready || exited || disposed || frame.terminal.id !== id) return;
        if (!!frame.terminal.design !== !!design) {
          buffer.close();
          ws.close();
          return;
        }
        ready = true;
        exited = frame.terminal.status === "exited";
        terminal.write(frame.replay, () => {
          if (disposed || exited || ws.readyState !== WebSocket.OPEN) return;
          dispatch({ type: "opened", terminal: frame.terminal, requestSeq });
          buffer.connect((data) => send({ type: "input", data }), (text) => terminal.paste(text), terminal.modes.bracketedPasteMode, frame.terminal.design);
          measure();
          send({ type: "resize", rows: terminal.rows, cols: terminal.cols });
        });
        if (exited) {
          buffer.close();
          dispatch({ type: "exited", terminalId: id, exitCode: frame.terminal.exitCode, signal: frame.terminal.signal, reason: frame.terminal.closeReason ?? "process_exited" });
        }
      } else if (frame.type === "output") terminal.write(frame.data);
      else if (frame.type === "exited") {
        exited = true;
        buffer.close();
        terminal.options.disableStdin = true;
        dispatch(frame);
      } else if (frame.type === "error") {
        dispatch({ type: "disconnected", terminalId: id, message: frame.message });
        buffer.close();
        ws.close();
      }
    };
    ws.onclose = (event) => {
      if (disposed) return;
      buffer.close();
      const reason = look === CURRENT_LOOK ? undefined : event?.reason;
      const message = reason === TERMINAL_TAKEN_OVER || reason === TERMINAL_MISSING ? reason : "Terminal disconnected";
      if (!exited) dispatch({ type: "disconnected", terminalId: id, message });
    };
    return () => {
      disposed = true;
      buffer.disconnect();
      resize.dispose();
      ws.onmessage = null;
      ws.close();
    };
  }, [buffer, client, design, dispatch, id, look, requestSeq]);
  return (event) => {
    if (buffer.queuePaste(event.clipboardData.getData("text/plain"))) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
}
