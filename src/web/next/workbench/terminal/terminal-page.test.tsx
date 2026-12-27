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

const keys = vi.hoisted(() => ({ send: (_data: string) => {}, accept: (_event: KeyboardEvent) => true }));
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
    attachCustomKeyEventHandler(accept: typeof keys.accept) { keys.accept = accept; }
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));

const sockets: WebSocket[] = [];
const designTarget = { bootId: "a", pmId: 1, folderId: 1, key: "binding" };
const shell: TerminalSessionSummary = {
  designTarget,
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
  vi.spyOn(localClient, "listTerminals").mockResolvedValue({ terminals: [shell], bootId: "a", designAvailable: true });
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
      <TerminalPage project={{ device: "", deviceName: "Test Mac", bootId: "a", pmId: 1, folders, online, history }} onBack={vi.fn()} onClose={vi.fn()} />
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

function enter(repeat: boolean) {
  const event = new KeyboardEvent("keydown", { key: "Enter", repeat, cancelable: true });
  if (keys.accept(event)) keys.send("\r");
  return event.defaultPrevented;
}

it("keeps ordinary Enter repeats but stops them in Design after ready until a fresh press", async () => {
  const view = page();
  const old = await ready();
  const frame = JSON.stringify({ type: "input", data: "\r" });
  enter(true);
  expect(old.send).toHaveBeenCalledWith(frame);
  const draft = { ...shell, id: "draft", design: true } as const;
  vi.mocked(localClient.listTerminals).mockResolvedValue({ terminals: [draft], bootId: "a", designAvailable: true });
  view.unmount();
  const designView = page();
  await ready(2, draft);
  for (const count of [3, 4]) {
    designView.online(false);
    designView.online(true);
    const socket = await ready(count, draft);
    expect(enter(true)).toBe(true);
    expect(socket.send).not.toHaveBeenCalledWith(frame);
    enter(false);
    expect(socket.send).toHaveBeenCalledWith(frame);
  }
});

it("keeps the known Design ID across a failed lookup and never adopts a replacement", async () => {
  const draft = { ...shell, design: true } as const;
  vi.mocked(localClient.listTerminals).mockResolvedValue({ terminals: [draft], bootId: "a" });
  const view = page();
  await ready(1, draft);
  vi.mocked(localClient.listTerminals).mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({ terminals: [{ ...draft, id: "replacement" }], bootId: "a" });
  view.online(false);
  view.online(true);
  await screen.findByRole("button", { name: "Check terminal" });
  click("Check terminal");
  await screen.findByRole("button", { name: "Open shell" });
  expect(sockets).toHaveLength(1);
  expect(localClient.openTerminal).not.toHaveBeenCalled();
});

it("waits for End after an early exit and keeps a failed cleanup visible until retry succeeds", async () => {
  const view = page();
  const socket = await ready();
  let fail!: (error: Error) => void;
  vi.mocked(localClient.endTerminal).mockReturnValueOnce(new Promise<void>((_, reject) => { fail = reject; }));
  click("Claude Design");
  click("End");
  const frame: TerminalServerFrame = { type: "exited", terminalId: shell.id, exitCode: 0, signal: null, reason: "user_ended" };
  await act(() => socket.onmessage!(new MessageEvent("message", { data: JSON.stringify(frame) })));
  expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Restart" })).toBeNull();
  await act(async () => fail(new Error("reap failed")));
  expect(screen.getByText("Couldn’t end terminal")).toBeInTheDocument();
  view.online(false);
  view.online(true);
  expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
  click("Retry end");
  await screen.findByText("The terminal closed");
  expect(localClient.endTerminal).toHaveBeenCalledTimes(2);
  expect(vi.mocked(localClient.endTerminal).mock.calls[1]).toEqual(vi.mocked(localClient.endTerminal).mock.calls[0]);
  expect(localClient.openTerminal).not.toHaveBeenCalled();
});

it("restores natural exit replay while cleanup retries without converting it to End", async () => {
  const failed = { ...shell, status: "exited", closeReason: "process_exited", cleanupPending: true, cleanupFailed: true } as const;
  vi.mocked(localClient.listTerminals).mockResolvedValue({ terminals: [failed], bootId: "a", designAvailable: true });
  const view = page();
  await ready(1, failed);
  await screen.findByText(/Retrying automatically/);
  view.unmount();
  page();
  await ready(2, failed);
  await screen.findByText(/Retrying automatically/);
  expect(screen.queryByRole("button", { name: "Claude Design" })).toBeNull();
  expect(screen.getByText("previous output")).toBeInTheDocument();
  expect(localClient.openTerminal).not.toHaveBeenCalled();
  expect(localClient.endTerminal).not.toHaveBeenCalled();
});

it("does not treat a missing retry target as success while the service still lists it", async () => {
  page();
  await ready();
  vi.mocked(localClient.endTerminal).mockRejectedValueOnce({ code: "network" }).mockRejectedValue({ status: 404 });
  click("Claude Design");
  click("End");
  await screen.findByRole("button", { name: "Retry end" });
  click("Retry end");
  await screen.findByRole("button", { name: "Retry end" });
  expect(localClient.listTerminals).toHaveBeenCalledTimes(2);
  vi.mocked(localClient.listTerminals).mockResolvedValue({ terminals: [], bootId: "a" });
  click("Retry end");
  await screen.findByText("The terminal closed");
  expect(button("Claude Design")).toHaveAttribute("aria-disabled", "true");
  expect(localClient.openTerminal).not.toHaveBeenCalled();
});

it("requires support from the connected terminal service before offering to end a shell", async () => {
  const view = page();
  await ready();
  click("Claude Design");
  expect(button("End")).toBeInTheDocument();
  for (const list of [{ terminals: [shell] }, { terminals: [shell], designAvailable: true }, { terminals: [shell], designAvailable: false }]) {
    view.online(false);
    vi.mocked(localClient.listTerminals).mockResolvedValue(list);
    view.online(true);
    await ready(sockets.length + 1);
    expect(button("Claude Design")).toHaveAttribute("aria-disabled", "true");
    click("Claude Design");
    expect(screen.queryByRole("button", { name: "End" })).toBeNull();
  }
  expect(localClient.endTerminal).not.toHaveBeenCalled();
});

it("checks the exact client receipt after remount and ignores an unrelated live Design", async () => {
  const first = page();
  await ready();
  click("End terminal");
  await screen.findByText("The terminal closed");
  vi.mocked(localClient.openTerminal).mockRejectedValueOnce({ code: "network" });
  click("Claude Design");
  click("Open");
  await screen.findByRole("button", { name: "Check terminal" });
  const clientId = vi.mocked(localClient.openTerminal).mock.calls[0]![2];
  first.unmount();
  const draft = { ...shell, id: "another", design: true } as const;
  vi.mocked(localClient.listTerminals).mockResolvedValue({ terminals: [draft], bootId: "a", receiptId: null });
  page(first.history);
  await screen.findByRole("button", { name: "Open shell" });
  expect(localClient.listTerminals).toHaveBeenLastCalledWith(1, clientId);
  expect(sockets).toHaveLength(1);
  expect(localClient.openTerminal).toHaveBeenCalledOnce();
});

it("checks a failed launch without creating a replacement shell", async () => {
  page();
  await ready();
  click("End terminal");
  await screen.findByText("The terminal closed");
  vi.mocked(localClient.openTerminal).mockRejectedValueOnce({ code: "unavailable" });
  click("Claude Design");
  click("Open");
  await screen.findByRole("button", { name: "Check terminal" });
  vi.mocked(localClient.listTerminals).mockResolvedValue({ terminals: [], bootId: "a" });
  click("Check terminal");
  await screen.findByRole("button", { name: "Open shell" });
  expect(button("Claude Design")).toHaveAttribute("aria-disabled", "true");
  expect(localClient.openTerminal).toHaveBeenCalledOnce();
});

it("separates ending a shell from opening Design and drops early Enter on attach and reconnect", async () => {
  const view = page();
  const old = await ready();
  click("Claude Design");
  click("Cancel");
  expect(localClient.endTerminal).not.toHaveBeenCalled();
  click("Claude Design");
  click("End");
  await screen.findByRole("button", { name: "Open" });
  expect(localClient.endTerminal).toHaveBeenCalledWith(shell.id, designTarget);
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
  expect(localClient.openTerminal).toHaveBeenCalledWith(1, { kind: "folder", folderId: 1 }, expect.any(String), designTarget);
  expect(next.send).not.toHaveBeenCalledWith(expect.stringContaining('"input"'));
  keys.send("brief");
  expect(next.send).toHaveBeenCalledWith(JSON.stringify({ type: "input", data: "brief" }));
  view.online(false);
  vi.mocked(localClient.listTerminals).mockResolvedValue({ terminals: [draft], bootId: "a" });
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
  await waitFor(() => expect(button("Claude Design")).not.toHaveAttribute("aria-disabled", "true"));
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
