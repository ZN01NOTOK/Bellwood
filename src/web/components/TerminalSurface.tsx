import { useLayoutEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { API_PATHS, type TerminalClientFrame, type TerminalServerFrame } from "../../shared/index.ts";
import { FONT_STACKS } from "../../shared/ui-tokens.ts";
import { useClient } from "../device-scope.tsx";
import { TERMINAL_XTERM_SCROLLBACK_LINES } from "../limits.ts";
import type { TerminalInputBuffer } from "../terminal-input.ts";
import { readRootRemPx } from "../shell-layout.ts";
import { isTerminalToggleShortcut, terminalThemeOf, type TerminalUiEvent } from "../terminal-model.ts";
import { useResolvedTheme } from "../ui-theme.ts";

export interface TerminalInput {
  focus(): void;
  clear(): void;
}

export default function TerminalSurface({ id, buffer, requestSeq, onInputReady, dispatch }: {
  id: string | null; buffer: TerminalInputBuffer; requestSeq: number; onInputReady: (handle: TerminalInput | null) => void; dispatch: (event: TerminalUiEvent) => void;
}) {
  const element = useRef<HTMLDivElement>(null);
  const client = useClient();
  const view = useRef<{ terminal: Terminal; measure(): void } | null>(null);
  useLayoutEffect(() => {
    const host = element.current;
    if (!host) return;
    const terminal = new Terminal({
      theme: terminalThemeOf(useResolvedTheme.getState()), minimumContrastRatio: 4.5, scrollback: TERMINAL_XTERM_SCROLLBACK_LINES,
      fontFamily: FONT_STACKS.code, fontSize: Math.round(readRootRemPx() * 0.8),
      cursorBlink: true, allowProposedApi: false,
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(host);
    const unsubscribe = useResolvedTheme.subscribe((theme) => { terminal.options.theme = terminalThemeOf(theme); });
    terminal.attachCustomKeyEventHandler((event) => !isTerminalToggleShortcut(event));
    onInputReady({ focus: () => terminal.focus(), clear: () => { terminal.clear(); terminal.focus(); } });
    terminal.onData((data) => buffer.send(data));
    const measure = () => {
      terminal.options.fontSize = Math.round(readRootRemPx() * 0.8);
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
  }, [buffer, onInputReady]);

  useLayoutEffect(() => {
    if (!id || !view.current) return;
    const { terminal, measure } = view.current;
    const url = new URL(client.url(API_PATHS.terminalWs(id)), location.href);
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
        ready = true;
        exited = frame.terminal.status === "exited";
        terminal.write(frame.replay, () => {
          if (disposed || exited || ws.readyState !== WebSocket.OPEN) return;
          dispatch({ type: "opened", terminal: frame.terminal, requestSeq });
          buffer.connect((data) => send({ type: "input", data }), (text) => terminal.paste(text), terminal.modes.bracketedPasteMode);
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
    ws.onclose = () => {
      if (disposed) return;
      buffer.close();
      if (!exited) dispatch({ type: "disconnected", terminalId: id, message: "Terminal disconnected" });
    };
    return () => {
      disposed = true;
      buffer.disconnect();
      resize.dispose();
      ws.onmessage = null;
      ws.close();
    };
  }, [buffer, client, dispatch, id, requestSeq]);
  return <div ref={element} className="h-full min-w-0" onPasteCapture={(event) => {
    if (buffer.queuePaste(event.clipboardData.getData("text/plain"))) {
      event.preventDefault();
      event.stopPropagation();
    }
  }} />;
}
