import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { Pm, OpenTerminalResponse } from "../shared/index.ts";
import { localClient } from "./client.ts";
import { ConversationTerminal, ConversationTerminalSlot } from "./components/ConversationTerminal.tsx";

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options = {};
    textarea = document.createElement("textarea");
    open(host: HTMLElement) { host.append(this.textarea); }
    focus() { this.textarea.focus(); }
    loadAddon() {}
    attachCustomKeyEventHandler() {}
    onData(write: (text: string) => void) {
      this.textarea.onkeydown = (e) => write(({ Enter: "\r", Escape: "\x1b" } as Record<string, string>)[e.key] ?? e.key);
    }
    onResize() { return { dispose() {} }; }
    modes = { bracketedPasteMode: false };
    write(_data: string, parsed?: () => void) { parsed?.(); }
    dispose() { this.textarea.remove(); }
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function openPane(mobile: boolean) {
  let resolveOpen!: (response: OpenTerminalResponse) => void;
  const opening = new Promise<OpenTerminalResponse>((resolve) => { resolveOpen = resolve; });
  vi.spyOn(localClient, "openTerminal").mockReturnValue(opening);
  vi.spyOn(localClient, "listTerminals").mockResolvedValue({ terminals: [] });
  const input: string[] = [];
  let socket: WebSocket | undefined;
  vi.stubGlobal("WebSocket", class {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this as unknown as WebSocket; }
    send(raw: string) {
      const frame = JSON.parse(raw);
      if (frame.type === "input") input.push(frame.data);
    }
    close() {}
  });
  const terminal = { id: "first", pmId: 1, folderId: 2, status: "running" } as OpenTerminalResponse["terminal"];
  render(<ConversationTerminal pm={{ id: 1 } as Pm} folders={[{ id: 2, projectId: 3, path: "/project", isMain: true, addedAt: 0, removedAt: null }]}
    readOnly={false} mobile={mobile}><ConversationTerminalSlot slot="trigger" /><ConversationTerminalSlot slot="pane" /></ConversationTerminal>);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Open terminal" }));
  await screen.findByText("Connecting…");
  return { user, input, async deliverHttp() {
    await act(async () => resolveOpen({ terminal, reused: false }));
    await waitFor(() => expect(socket?.onmessage).toBeTypeOf("function"));
  }, async ready() {
    await act(() => socket!.onmessage!(new MessageEvent("message", { data: JSON.stringify({ type: "ready", terminal, replay: "" }) })));
  } };
}

it.each([false, true])("delivers input across HTTP creation and socket readiness in order (mobile=%s)", async (mobile) => {
  const pane = await openPane(mobile);
  if (mobile) fireEvent.click(screen.getByRole("button", { name: "Tab" }));
  await pane.user.keyboard("p");
  await pane.deliverHttp();
  await pane.user.keyboard("w");
  expect(pane.input).toEqual([]);
  await pane.ready();
  await pane.user.keyboard("d{Enter}");
  expect(pane.input.join("")).toBe((mobile ? "\t" : "") + "pwd\r");
});

it("keeps physical Escape in the focused touch terminal while attaching", async () => {
  const pane = await openPane(true);
  await pane.deliverHttp();
  await pane.user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeInTheDocument();
  await pane.ready();
  expect(pane.input.join("")).toBe("\x1b");
});

it("discards the hidden pane's buffered input when its HTTP response arrives after reopening", async () => {
  const pane = await openPane(false);
  await pane.user.keyboard("old command{Enter}");
  await pane.user.click(screen.getAllByRole("button", { name: "Hide terminal" })[0]!);
  await pane.user.click(screen.getByRole("button", { name: "Open terminal" }));
  await pane.user.keyboard("pwd");
  await pane.deliverHttp();
  await pane.ready();
  await pane.user.keyboard("{Enter}");
  expect(pane.input.join("")).toBe("pwd\r");
});

it("rejects the whole pending batch when the shell cannot protect a multiline paste and retries without ending it", async () => {
  const pane = await openPane(false);
  const end = vi.spyOn(localClient, "endTerminal");
  await pane.deliverHttp();
  await pane.user.keyboard("p");
  await pane.user.paste("wd\n");
  await pane.user.keyboard("{Enter}");
  await pane.ready();
  expect(pane.input).toEqual([]);
  await pane.user.click(await screen.findByRole("button", { name: "Retry" }));
  expect(end).not.toHaveBeenCalled();
  await pane.deliverHttp();
  await pane.ready();
  await pane.user.keyboard("pwd{Enter}");
  expect(pane.input.join("")).toBe("pwd\r");
});
