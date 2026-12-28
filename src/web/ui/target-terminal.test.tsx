import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ITheme } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UI_TARGET } from "../../shared/ui-target.ts";
import TerminalSurface from "../components/TerminalSurface.tsx";
import { contrastRatio } from "../lib/palette.ts";
import { TerminalInputBuffer } from "../terminal-input.ts";
import { terminalThemeOf } from "../terminal-model.ts";
import { UI_SCALE_ROOT_PX, UI_SCALES } from "../ui-scale.ts";
import { useResolvedTheme } from "../ui-theme.ts";
import { TargetTerminal } from "./terminal.tsx";

interface FakeTerminal {
  options: { minimumContrastRatio: number; theme: ITheme; fontSize: number; lineHeight?: number; disableStdin?: boolean };
  written: string[];
  lineHeights: number[];
  type: (text: string) => void;
}

/** Draws rows as xterm does: a glyph 1.2 times the text size, in whole device pixels, times lineHeight and rounded down. */
const fake = vi.hoisted(() => ({ terminals: [] as unknown[], resize: () => {} }));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options: Record<string, unknown>;
    written: string[] = [];
    lineHeights: number[] = [];
    type = (_text: string) => {};
    modes = { bracketedPasteMode: true };
    rows = 24;
    cols = 80;
    field = document.createElement("textarea");
    row = document.createElement("div");
    constructor(options: Record<string, unknown>) {
      const values = { ...options };
      this.options = new Proxy(values, {
        set: (target, name: string, value) => {
          target[name] = value;
          if (name === "lineHeight") this.lineHeights.push(value as number);
          this.draw(target);
          return true;
        },
      });
      this.draw(values);
      fake.terminals.push(this);
    }
    draw(options: Record<string, unknown>) {
      const glyph = Math.ceil((options.fontSize as number) * 1.2);
      this.row.style.height = `${Math.floor(glyph * ((options.lineHeight as number | undefined) ?? 1))}px`;
    }
    open(host: HTMLElement) {
      const rows = document.createElement("div");
      rows.className = "xterm-rows";
      rows.append(this.row);
      this.field.setAttribute("aria-label", "Shell");
      host.append(rows, this.field);
    }
    focus() { this.field.focus(); }
    clear() {}
    loadAddon() {}
    attachCustomKeyEventHandler() {}
    onData(write: (text: string) => void) { this.type = write; }
    onResize() { return { dispose() {} }; }
    paste(text: string) { this.type(`<${text}>`); }
    write(data: string, parsed?: () => void) { this.written.push(data); parsed?.(); }
    dispose() { this.row.parentElement?.remove(); this.field.remove(); }
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));

const terminals = fake.terminals as FakeTerminal[];
const last = () => terminals.at(-1)!;
const rowHeight = () => document.querySelector<HTMLElement>(".xterm-rows > div")!.style.height;

let socket: { onmessage: ((event: MessageEvent<string>) => void) | null; send: ReturnType<typeof vi.fn> };
beforeEach(() => {
  terminals.length = 0;
  useResolvedTheme.setState("light", true);
  vi.stubGlobal("WebSocket", class {
    static OPEN = 1;
    readyState = 1;
    onmessage = null;
    onclose = null;
    send = vi.fn();
    close() {}
    constructor() { socket = this as unknown as typeof socket; }
  });
  vi.stubGlobal("ResizeObserver", class {
    constructor(changed: () => void) { fake.resize = changed; }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.documentElement.style.fontSize = "";
  useResolvedTheme.setState("light", true);
});

const setup = (props: Partial<Parameters<typeof TargetTerminal>[0]> = {}) => {
  const all = { id: "example", buffer: new TerminalInputBuffer(vi.fn()), requestSeq: 1, opening: true, onInputReady: vi.fn(), dispatch: vi.fn(), ...props };
  const view = render(<TargetTerminal {...all} />);
  return { ...all, view, change: (next: Partial<typeof all>) => view.rerender(<TargetTerminal {...all} {...next} />) };
};
const drawn = () => screen.findByRole("textbox", { name: "Shell" });
const answer = (replay = "") => act(() => socket.onmessage!(new MessageEvent("message", { data: JSON.stringify({ type: "ready", terminal: { id: "example", status: "running" }, replay }) })));
const sent = () => socket.send.mock.calls.map(([data]) => JSON.parse(data as string) as { type: string; data?: string }).filter((frame) => frame.type === "input").map((frame) => frame.data).join("");

describe("target terminal look", () => {
  it.each(["light", "dark"] as const)("draws the page and ink of the %s theme and keeps every color readable", async (name) => {
    useResolvedTheme.setState(name, true);
    setup();
    await drawn();
    const { theme } = last().options;
    expect(last().options.minimumContrastRatio).toBe(7);
    const { base, ink, selected } = UI_TARGET.colors[name];
    expect(theme).toMatchObject({ background: base, foreground: ink, cursor: ink, cursorAccent: base, selectionBackground: selected });
    const words = Object.entries(theme).filter(([key]) => !["background", "selectionBackground", "cursorAccent"].includes(key));
    expect(words).toHaveLength(18);
    for (const [key, color] of words) expect(contrastRatio(color as string, base), key).toBeGreaterThanOrEqual(4.5);
  });

  it("changes the colors of an open terminal and keeps its output", async () => {
    setup();
    await drawn();
    answer("hello");
    act(() => useResolvedTheme.setState("dark", true));
    expect(terminals).toHaveLength(1);
    expect(last().written).toEqual(["hello"]);
    expect(last().options.theme.background).toBe(UI_TARGET.colors.dark.base);
  });

  it("uses code text and its row height at every interface scale", async () => {
    setup();
    await drawn();
    const seen = UI_SCALES.map((scale) => {
      document.documentElement.style.fontSize = `${UI_SCALE_ROOT_PX[scale]}px`;
      fake.resize();
      return [last().options.fontSize, rowHeight()];
    });
    const { size, line } = UI_TARGET.typeRem.code;
    expect(seen).toEqual(UI_SCALES.map((scale) => [Math.round(UI_SCALE_ROOT_PX[scale] * size), `${Math.round(UI_SCALE_ROOT_PX[scale] * line)}px`]));
    expect(terminals).toHaveLength(1);
  });

  it("does not work out the row height again while only the width changes", async () => {
    setup();
    await drawn();
    fake.resize();
    const before = last().lineHeights.length;
    expect(before).toBeGreaterThan(0);
    fake.resize();
    fake.resize();
    expect(last().lineHeights).toHaveLength(before);
  });

  it("leaves the terminal of the current desktop and the phone as it was", () => {
    render(<TerminalSurface id="example" buffer={new TerminalInputBuffer(vi.fn())} requestSeq={1} onInputReady={vi.fn()} dispatch={vi.fn()} />);
    fake.resize();
    expect(last().options).toMatchObject({ theme: terminalThemeOf("light"), minimumContrastRatio: 4.5, fontSize: 13 });
    expect(last().options.theme).not.toHaveProperty("cursorAccent");
    expect(last().lineHeights).toEqual([]);
  });
});

describe("target terminal input", () => {
  it("keeps the order of what is typed and pasted before the shell answers", async () => {
    setup();
    const waiting = screen.getByRole("textbox", { name: "Terminal input" });
    fireEvent.input(waiting, { target: { value: "ls " }, inputType: "insertText" });
    fireEvent.paste(waiting, { clipboardData: { getData: () => "docs" } });
    await drawn();
    fireEvent.paste(screen.getByRole("textbox", { name: "Shell" }), { clipboardData: { getData: () => "/a" } });
    last().type("\r");
    expect(socket.send).not.toHaveBeenCalled();
    answer();
    expect(sent()).toBe("ls <docs></a>\r");
  });

  it("waits for an unfinished composition before it draws the screen", async () => {
    setup();
    const waiting = screen.getByRole("textbox", { name: "Terminal input" });
    fireEvent.compositionStart(waiting);
    await act(async () => { await import("../terminal-screen.ts"); });
    expect(terminals).toHaveLength(0);
    expect(waiting).toBeInTheDocument();
    fireEvent.change(waiting, { target: { value: "你好" } });
    fireEvent.compositionEnd(waiting, { data: "你好" });
    await drawn();
    answer();
    expect(sent()).toBe("你好");
  });

  it("moves the focus to the screen only when it was waiting there", async () => {
    const { view } = setup();
    expect(screen.getByRole("textbox", { name: "Terminal input" })).toHaveFocus();
    expect(await drawn()).toHaveFocus();
    view.unmount();

    const other = render(<button type="button">Elsewhere</button>);
    setup({ requestSeq: 2 });
    screen.getByRole("button", { name: "Elsewhere" }).focus();
    expect(await drawn()).not.toHaveFocus();
    other.unmount();
  });

  it("shows a shell that is gone without the loader and without taking the focus", async () => {
    setup({ id: null, opening: false });
    expect(screen.queryByRole("textbox", { name: "Terminal input" })).not.toBeInTheDocument();
    expect(await drawn()).not.toHaveFocus();
    expect(screen.queryByRole("img", { name: "Loading" })).not.toBeInTheDocument();
  });

  it("moves the loader while a shell is on its way, and starts a new request on an empty screen", async () => {
    const { change } = setup();
    await drawn();
    expect(screen.getByRole("img", { name: "Loading" })).toBeInTheDocument();
    change({ opening: false });
    expect(screen.queryByRole("img", { name: "Loading" })).not.toBeInTheDocument();
    expect(terminals).toHaveLength(1);
    change({ id: null, requestSeq: 2 });
    await waitFor(() => expect(terminals).toHaveLength(2));
    expect(last().written).toEqual([]);
    expect(document.querySelectorAll(".xterm-rows")).toHaveLength(1);
  });
});
