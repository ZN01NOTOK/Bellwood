import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TerminalServerFrame, TerminalSessionSummary } from "../../../../shared/index.ts";
import { localClient } from "../../../client.ts";
import { SETTLE_MS, TERMINAL_PROJECTS_MAX } from "../../../limits.ts";
import { resetQueryClient } from "../../../query-client.ts";
import { makeFolder } from "../../../test-utils.ts";
import { AreaRoot } from "../../../ui/area.tsx";
import { TerminalPage } from "./TerminalPage.tsx";
import { TerminalHistory } from "./terminal-history.ts";

const keys = vi.hoisted(() => ({ send: (_data: string) => {} }));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options = {};
    modes = { bracketedPasteMode: false };
    output = document.createElement("div");
    open(host: HTMLElement) { host.append(this.output); }
    write(text: string, done?: () => void) { this.output.append(text); done?.(); }
    clear() { this.output.replaceChildren(); }
    onData(send: (data: string) => void) { keys.send = send; }
    onResize() { return { dispose() {} }; }
    dispose() { this.output.remove(); }
    focus() {}
    loadAddon() {}
    attachCustomKeyEventHandler() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));

const sockets: WebSocket[] = [];
const shell: TerminalSessionSummary = {
  id: "one", pmId: 1, folderId: 1, folderName: "main", cwd: "/main", status: "running",
  cols: 80, rows: 24, exitCode: null, signal: null, closeReason: null, createdAt: 1, updatedAt: 1, exitedAt: null,
};
const main = makeFolder({ path: "/main" });
const aux = makeFolder({ id: 2, path: "/aux", isMain: false });
let now = 0;
beforeEach(() => {
  sockets.length = 0;
  now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("WebSocket", class {
    static OPEN = 1;
    readyState = 1;
    send = vi.fn();
    close = vi.fn();
    constructor() { sockets.push(this as unknown as WebSocket); }
  });
  vi.spyOn(localClient, "listTerminals").mockResolvedValue({ terminals: [shell] });
  vi.spyOn(localClient, "openTerminal").mockResolvedValue({ terminal: shell, reused: false });
  vi.spyOn(localClient, "endTerminal").mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  resetQueryClient();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function page(history = new TerminalHistory(), folders = [main]) {
  const draw = (online: boolean) => (
    <AreaRoot area="workbench">
      <TerminalPage project={{ device: "", pmId: 1, folders, online, history }} onBack={vi.fn()} onClose={vi.fn()} />
    </AreaRoot>
  );
  const view = render(draw(true));
  return { ...view, history, online: (value: boolean) => view.rerender(draw(value)) };
}

async function ready(count = 1, terminal = shell) {
  await waitFor(() => expect(sockets).toHaveLength(count));
  const socket = sockets[count - 1]!;
  const frame: TerminalServerFrame = { type: "ready", terminal, replay: "previous output" };
  act(() => { socket.onmessage!(new MessageEvent("message", { data: JSON.stringify(frame) })); });
  return socket;
}
const button = (name: string) => screen.getByRole("button", { name });
function click(name: string) {
  now += SETTLE_MS;
  fireEvent.click(button(name));
}

it("separates ending a shell from opening Design and drops early Enter on attach and reconnect", async () => {
  const view = page();
  const old = await ready();
  click("Claude Design");
  click("Cancel");
  expect(localClient.endTerminal).not.toHaveBeenCalled();
  click("Claude Design");
  click("End");
  await screen.findByRole("button", { name: "Open" });
  expect(localClient.endTerminal).toHaveBeenCalledWith(shell.id);
  click("Cancel");
  expect(localClient.openTerminal).not.toHaveBeenCalled();
  expect(old.send).not.toHaveBeenCalledWith(expect.stringContaining('"input"'));
  const draft = { ...shell, id: "design", design: true } as const;
  vi.mocked(localClient.openTerminal).mockResolvedValue({ terminal: draft, reused: false });
  click("Claude Design");
  click("Open");
  await waitFor(() => expect(sockets).toHaveLength(2));
  keys.send("\r");
  const next = await ready(2, draft);
  expect(localClient.openTerminal).toHaveBeenCalledWith(1, { kind: "folder", folderId: 1 }, expect.any(String), true);
  expect(next.send).not.toHaveBeenCalledWith(expect.stringContaining('"input"'));
  keys.send("brief");
  expect(next.send).toHaveBeenCalledWith(JSON.stringify({ type: "input", data: "brief" }));
  view.online(false);
  vi.mocked(localClient.listTerminals).mockResolvedValue({ terminals: [draft] });
  view.online(true);
  await waitFor(() => expect(sockets).toHaveLength(3));
  keys.send("\r");
  const again = await ready(3, draft);
  expect(again.send).not.toHaveBeenCalledWith(expect.stringContaining('"input"'));
  expect(localClient.openTerminal).toHaveBeenCalledOnce();
});

it("withdraws confirmation offline and retries only after another explicit Open", async () => {
  const view = page();
  await ready();
  click("Claude Design");
  view.online(false);
  expect(screen.queryByRole("button", { name: "Claude Design" })).toBeNull();
  view.online(true);
  await ready(2);
  expect(screen.queryByRole("button", { name: "End" })).toBeNull();
  click("End terminal");
  await screen.findByText("The terminal closed");
  vi.mocked(localClient.openTerminal).mockRejectedValueOnce({ code: "unavailable" });
  click("Claude Design");
  click("Open");
  await screen.findByRole("button", { name: "Check terminal" });
  view.online(false);
  view.online(true);
  click("Claude Design");
  expect(localClient.openTerminal).toHaveBeenCalledOnce();
  click("Open");
  expect(localClient.openTerminal).toHaveBeenCalledTimes(2);
  await screen.findByRole("button", { name: "Check terminal" });
});

it("creates once on first use, detaches on close, and reconnects to the same shell", async () => {
  vi.mocked(localClient.listTerminals).mockResolvedValueOnce({ terminals: [] });
  const first = page();
  const socket = await ready();
  expect(localClient.openTerminal).toHaveBeenCalledOnce();
  first.unmount();
  expect(socket.close).toHaveBeenCalledOnce();
  page(first.history);
  await ready(2);
  expect(localClient.listTerminals).toHaveBeenCalledTimes(2);
  expect(localClient.openTerminal).toHaveBeenCalledOnce();
  expect(localClient.endTerminal).not.toHaveBeenCalled();
  click("Clear terminal");
  expect(screen.queryByText("previous output")).toBeNull();
  click("End terminal");
  await screen.findByText("The terminal closed");
  expect(localClient.endTerminal).toHaveBeenCalledWith("one");
  expect(first.history.last("", 1)).toBeNull();
});

it("keeps retained output on idle timeout, then waits for Restart after eviction", async () => {
  const last = { ...shell, status: "exited", closeReason: "idle_timeout" } as const;
  const history = new TerminalHistory();
  history.claim("", 1)(shell);
  vi.mocked(localClient.listTerminals).mockResolvedValueOnce({ terminals: [last] }).mockResolvedValue({ terminals: [] });
  const first = page(history);
  await ready(1, last);
  expect(screen.getByText("The terminal closed")).toHaveAttribute("title", "Terminal closed after inactivity");
  expect(screen.getByText("previous output")).toBeInTheDocument();
  first.unmount();
  page(history, []);
  await screen.findByText("The terminal closed");
  expect(screen.queryByText("previous output")).toBeNull();
  expect(localClient.openTerminal).not.toHaveBeenCalled();
  click("Restart");
  expect(localClient.openTerminal).toHaveBeenCalledWith(1, { kind: "home" }, expect.any(String));
  expect(localClient.endTerminal).not.toHaveBeenCalled();
});

it("retries the list before opening, without treating a failed read as an empty list", async () => {
  vi.mocked(localClient.listTerminals).mockRejectedValueOnce({ code: "network" });
  page();
  expect(await screen.findByText("Couldn’t open a terminal")).toHaveAttribute("title", "Computer is offline");
  expect(localClient.openTerminal).not.toHaveBeenCalled();
  click("Try again");
  await ready();
  expect(localClient.listTerminals).toHaveBeenCalledTimes(2);
  expect(localClient.openTerminal).not.toHaveBeenCalled();
});

it("leaves the output offline and never replays input when the computer returns", async () => {
  const view = page();
  const first = await ready();
  keys.send("before");
  expect(first.send).toHaveBeenCalledWith(JSON.stringify({ type: "input", data: "before" }));
  const output = screen.getByText("previous output");
  view.online(false);
  expect(screen.getByText("previous output")).toBe(output);
  expect(button("End terminal")).toBeDisabled();
  keys.send("offline");
  view.online(true);
  const second = await ready(2);
  keys.send("after");
  for (const socket of [first, second]) expect(socket.send).not.toHaveBeenCalledWith(expect.stringContaining("offline"));
  expect(second.send).not.toHaveBeenCalledWith(expect.stringContaining("before"));
  expect(second.send).toHaveBeenCalledWith(JSON.stringify({ type: "input", data: "after" }));
  expect(localClient.openTerminal).not.toHaveBeenCalled();
});

it("does not steal the terminal back after a takeover, even after network recovery", async () => {
  const view = page();
  const first = await ready();
  act(() => { first.onclose!(new CloseEvent("close", { code: 1000, reason: "Terminal opened in another view" })); });
  expect(screen.getByText("Terminal disconnected")).toBeInTheDocument();
  view.online(false);
  view.online(true);
  expect(localClient.listTerminals).toHaveBeenCalledOnce();
  expect(sockets).toHaveLength(1);
  click("Try again");
  await ready(2);
  expect(localClient.listTerminals).toHaveBeenCalledTimes(2);
});

it("drops queued keys on a broken handshake and waits for Restart when the daemon lost the shell", async () => {
  const view = page();
  await waitFor(() => expect(sockets).toHaveLength(1));
  keys.send("old");
  view.online(false);
  vi.mocked(localClient.listTerminals).mockResolvedValue({ terminals: [] });
  view.online(true);
  await screen.findByText("The terminal closed");
  expect(localClient.openTerminal).not.toHaveBeenCalled();
  click("Restart");
  const second = await ready(2);
  expect(second.send).not.toHaveBeenCalledWith(expect.stringContaining("old"));
});

it("keeps focus on the folder title, guards the first half second and ends only on confirmation", async () => {
  page(new TerminalHistory(), [main, aux]);
  vi.mocked(localClient.openTerminal).mockResolvedValue({ terminal: { ...shell, id: "two", folderId: 2, folderName: "aux" }, reused: false });
  await ready();
  const title = button("main");
  const pick = async () => {
    title.focus();
    await userEvent.keyboard("{Enter}{Home}{ArrowDown}{Enter}");
    expect(title).toHaveFocus();
    expect(screen.getByText("End this shell to switch folders?")).toBeInTheDocument();
  };
  await pick();
  fireEvent.click(button("End"));
  expect(localClient.endTerminal).not.toHaveBeenCalled();
  click("Cancel");
  expect(screen.queryByRole("group", { name: "Permission" })).toBeNull();
  await pick();
  click("End");
  await waitFor(() => expect(localClient.openTerminal).toHaveBeenCalledWith(1, { kind: "folder", folderId: 2 }, expect.any(String)));
  expect(localClient.endTerminal).toHaveBeenCalledExactlyOnceWith("one");
  expect(button("aux")).toBe(title);
});

it("bounds remembered ids, isolates computers and drops late replies after removal", () => {
  const history = new TerminalHistory();
  const old = history.claim("", 1);
  history.claim("", 1)(shell);
  old({ ...shell, id: "stale" });
  expect(history.last("", 1)?.id).toBe("one");
  expect(history.last("remote", 1)).toBeNull();
  const late = history.claim("remote", 1);
  history.removeWhere((entry) => entry.device === "remote");
  late(shell);
  expect(history.last("remote", 1)).toBeNull();
  for (let i = 2; i <= TERMINAL_PROJECTS_MAX + 1; i++) history.claim("", i)({ ...shell, pmId: i });
  expect(history.last("", 1)).toBeNull();
});

it("uses the old folder for Restart and retries a failed creation without ending a different shell", async () => {
  const history = new TerminalHistory();
  history.claim("", 1)({ ...shell, folderId: 2 });
  vi.mocked(localClient.listTerminals).mockResolvedValue({ terminals: [] });
  vi.mocked(localClient.openTerminal).mockRejectedValueOnce({ code: "busy" });
  page(history, [main, aux]);
  await screen.findByText("The terminal closed");
  click("Restart");
  expect(await screen.findByText("Couldn’t open a terminal")).toHaveAttribute("title", "Too many active terminals");
  click("Try again");
  await ready();
  expect(vi.mocked(localClient.openTerminal).mock.calls.map((call) => call[1])).toEqual([
    { kind: "folder", folderId: 2 }, { kind: "folder", folderId: 2 },
  ]);
  expect(localClient.endTerminal).not.toHaveBeenCalled();
});

it("handles expiry between the list and the socket handshake without a new shell", async () => {
  const history = new TerminalHistory();
  history.claim("", 1)(shell);
  page(history);
  await waitFor(() => expect(sockets).toHaveLength(1));
  act(() => { sockets[0]!.onclose!(new CloseEvent("close", { code: 1008, reason: "Unknown terminal" })); });
  expect(button("Restart")).toBeInTheDocument();
  expect(localClient.openTerminal).not.toHaveBeenCalled();
});

it("does not send a second request after leaving during the lookup", async () => {
  let finish!: () => void;
  const lookup = new Promise<{ terminals: TerminalSessionSummary[] }>((resolve) => { finish = () => resolve({ terminals: [] }); });
  vi.mocked(localClient.listTerminals).mockReturnValue(lookup);
  const view = page();
  expect(localClient.listTerminals).toHaveBeenCalledOnce();
  view.unmount();
  await act(async () => finish());
  expect(localClient.openTerminal).not.toHaveBeenCalled();
  expect(sockets).toHaveLength(0);
});
