import { render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TerminalInputBuffer } from "./terminal-input.ts";
import TerminalSurface from "./components/TerminalSurface.tsx";

const keyboard = vi.hoisted(() => ({ type: (_text: string) => {} }));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options = {};
    open() {}
    focus() {}
    loadAddon() {}
    attachCustomKeyEventHandler() {}
    onData(write: (text: string) => void) { keyboard.type = write; }
    onResize() { return { dispose() {} }; }
    modes = { bracketedPasteMode: false };
    write(_data: string, parsed?: () => void) { parsed?.(); }
    dispose() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
afterEach(() => vi.unstubAllGlobals());

it("delivers a command typed across the ready frame once and in order", () => {
  const send = vi.fn();
  let socket!: WebSocket;
  vi.stubGlobal("WebSocket", class {
    static OPEN = 1;
    readyState = 1;
    send = send;
    close() {}
    constructor() { socket = this as unknown as WebSocket; }
  });
  const view = render(<TerminalSurface buffer={new TerminalInputBuffer(vi.fn())} id="example" requestSeq={1} onInputReady={vi.fn()} dispatch={vi.fn()} />);
  keyboard.type("pwd");
  expect(send).not.toHaveBeenCalled();
  socket.onmessage!(new MessageEvent("message", { data: JSON.stringify({ type: "ready", terminal: { id: "example", status: "running" }, replay: "" }) }));
  keyboard.type("\r");
  const frames = send.mock.calls.map(([data]) => JSON.parse(data));
  expect(frames.filter((f) => f.type === "input").map((f) => f.data).join("")).toBe("pwd\r");
  view.unmount();
});
