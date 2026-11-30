import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { API_PATHS, type TerminalClientFrame, type TerminalServerFrame } from "../../shared/index.ts";
import { useClient } from "../device-scope.tsx";
import { TERMINAL_XTERM_SCROLLBACK_LINES } from "../limits.ts";
import { readRootRemPx } from "../shell-layout.ts";
import { isTerminalToggleShortcut, terminalWarmTheme, type TerminalUiEvent } from "../terminal-model.ts";

export interface TerminalInput {
  send(data: string): void;
  clear(): void;
}

export default function TerminalSurface({ id, onInputReady, dispatch }: {
  id: string; onInputReady: (handle: TerminalInput | null) => void; dispatch: (event: TerminalUiEvent) => void;
}) {
  const element = useRef<HTMLDivElement>(null);
  const client = useClient();
  useEffect(() => {
    const host = element.current;
    if (!host) return;
    const terminal = new Terminal({
      theme: terminalWarmTheme(), minimumContrastRatio: 4.5, scrollback: TERMINAL_XTERM_SCROLLBACK_LINES,
      fontFamily: "ui-monospace, SFMono-Regular, Consolas, monospace", fontSize: Math.round(readRootRemPx() * 0.8),
      cursorBlink: true, allowProposedApi: false,
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(host);
    terminal.focus();
    terminal.attachCustomKeyEventHandler((event) => !isTerminalToggleShortcut(event));
    const url = new URL(client.url(API_PATHS.terminalWs(id)), location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url);
    let exited = false;
    let ready = false;
    let disposed = false;
    const send = (frame: TerminalClientFrame) => {
      if (ws.readyState === WebSocket.OPEN && ready && !exited) ws.send(JSON.stringify(frame));
    };
    const sendInput = (data: string) => send({ type: "input", data });
    onInputReady({ send: (data) => { sendInput(data); terminal.focus(); }, clear: () => { terminal.clear(); terminal.focus(); } });
    terminal.onData(sendInput);
    terminal.onResize(({ rows, cols }) => send({ type: "resize", rows, cols }));
    const measure = () => {
      terminal.options.fontSize = Math.round(readRootRemPx() * 0.8);
      fit.fit();
    };
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    ws.onmessage = (event: MessageEvent<string>) => {
      const frame = JSON.parse(event.data) as TerminalServerFrame;
      if (frame.type === "ready") {
        ready = true;
        exited = frame.terminal.status === "exited";
        terminal.write(frame.replay);
        measure();
        send({ type: "resize", rows: terminal.rows, cols: terminal.cols });
        if (exited) dispatch({ type: "exited", terminalId: id, exitCode: frame.terminal.exitCode, signal: frame.terminal.signal, reason: frame.terminal.closeReason ?? "process_exited" });
      } else if (frame.type === "output") terminal.write(frame.data);
      else if (frame.type === "exited") {
        exited = true;
        terminal.options.disableStdin = true;
        dispatch(frame);
      } else if (frame.type === "error") {
        dispatch({ type: "disconnected", terminalId: id, message: frame.message });
        ws.close();
      }
    };
    ws.onclose = () => {
      if (!exited && !disposed) dispatch({ type: "disconnected", terminalId: id, message: "Terminal disconnected" });
    };
    return () => {
      disposed = true;
      observer.disconnect();
      onInputReady(null);
      ws.onmessage = null;
      ws.close();
      terminal.dispose();
    };
  }, [client, dispatch, id, onInputReady]);
  return <div ref={element} className="h-full min-w-0" />;
}
