import { QueryClient } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { Pm, OpenTerminalResponse, ProjectFolder } from "../shared/index.ts";
import { ApiError, localClient } from "./client.ts";
import { ConversationTerminal, ConversationTerminalSlot } from "./components/ConversationTerminal.tsx";
import { TerminalPage } from "./next/workbench/terminal/TerminalPage.tsx";
import { TerminalHistory } from "./next/workbench/terminal/terminal-history.ts";
import { AreaRoot } from "./ui/area.tsx";
import { DeviceHub } from "./device-hub.ts";
import { queryGenerationOf, resetQueryClient } from "./query-client.ts";
import { projectTerminalGenId, projectTerminalKey } from "./terminal-model.ts";
import { changeOf, FakeApi, FakeWebSocket, installFakeWebSocket, makeConvSnapshot, makeFolder, makePm, makeProject, makeSnapshot } from "./test-utils.ts";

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
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); resetQueryClient(); });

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
  const terminal = { id: "first", pmId: 1, folderId: 2, folderName: "project", cwd: "/project", status: "running" } as OpenTerminalResponse["terminal"];
  const folders = [makeFolder({ id: 2, projectId: 3, path: "/project" })];
  const user = userEvent.setup();
  const history = new TerminalHistory();
  const desktop = () => {
    const view = render(<AreaRoot area="workbench">
      <TerminalPage project={{ device: "", pmId: 1, folders, online: true, history }} onBack={undefined} onClose={() => view.unmount()} />
    </AreaRoot>);
  };
  if (mobile) {
    render(renderTerminal(folders));
    await user.click(screen.getByRole("button", { name: "Open terminal" }));
    await screen.findByText("Connecting…");
  } else {
    desktop();
    await waitFor(() => expect(localClient.openTerminal).toHaveBeenCalledOnce());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "End terminal" })).toBeDisabled();
  }
  await waitFor(() => expect(screen.getByRole("textbox")).toHaveFocus());
  return { user, input, async reopen() {
    await user.click(screen.getByRole("button", { name: mobile ? "Hide terminal" : "Close" }));
    expect(screen.queryByRole("textbox")).toBeNull();
    if (mobile) await user.click(screen.getByRole("button", { name: "Open terminal" }));
    else desktop();
    await waitFor(() => expect(localClient.openTerminal).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole("textbox")).toHaveFocus());
  }, async retry() {
    const previous = socket;
    vi.mocked(localClient.listTerminals).mockResolvedValue({ terminals: [terminal] });
    await user.click(await screen.findByRole("button", { name: mobile ? "Retry" : "Try again" }));
    await waitFor(() => expect(socket).not.toBe(previous));
    await waitFor(() => expect(socket?.onmessage).toBeTypeOf("function"));
  }, async deliverHttp() {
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

it.each([false, true])("discards the hidden pane's buffered input when HTTP finishes after reopening (mobile=%s)", async (mobile) => {
  const pane = await openPane(mobile);
  await pane.user.keyboard("old command{Enter}");
  await pane.reopen();
  await pane.user.keyboard("pwd");
  await pane.deliverHttp();
  await pane.ready();
  await pane.user.keyboard("{Enter}");
  expect(pane.input.join("")).toBe("pwd\r");
});

it.each([false, true])("rejects unsafe multiline paste and retries without ending the shell (mobile=%s)", async (mobile) => {
  const pane = await openPane(mobile);
  const end = vi.spyOn(localClient, "endTerminal");
  await pane.deliverHttp();
  await pane.user.keyboard("p");
  await pane.user.paste("wd\n");
  await pane.user.keyboard("{Enter}");
  await pane.ready();
  expect(pane.input).toEqual([]);
  await pane.retry();
  expect(end).not.toHaveBeenCalled();
  expect(localClient.openTerminal).toHaveBeenCalledOnce();
  await pane.ready();
  await pane.user.keyboard("pwd{Enter}");
  expect(pane.input.join("")).toBe("pwd\r");
});

it("omits folderId on the wire when opening a home terminal for mTLS backwards compatibility", async () => {
  const fetchSpy = vi.fn(async (_url: string, _init?: RequestInit) =>
    new Response(
      JSON.stringify({
        terminal: { id: "home-1", pmId: 1, folderId: null, folderName: "~", cwd: "/Users/dev", status: "running" },
        reused: false,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );
  vi.stubGlobal("fetch", fetchSpy);
  await localClient.openTerminal(1, { kind: "home" }, "cid-home");
  const homeBody = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body));
  expect(homeBody).toEqual({ clientId: "cid-home" });
  expect("folderId" in homeBody).toBe(false);

  await localClient.openTerminal(1, { kind: "folder", folderId: 9 }, "cid-folder");
  const folderBody = JSON.parse(String(fetchSpy.mock.calls[1]?.[1]?.body));
  expect(folderBody).toEqual({ folderId: 9, clientId: "cid-folder" });
});

it("opens ~ for a folderless PM, switches to a hot-bound folder via End and switch, and falls back to ~ after full detach", async () => {
  let socket: WebSocket | undefined;
  vi.stubGlobal("WebSocket", class {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this as unknown as WebSocket; }
    send() {}
    close() {}
  });
  const homeTerm = {
    id: "t-home", pmId: 1, folderId: null, folderName: "~", cwd: "/Users/dev", status: "running",
    cols: 80, rows: 24, exitCode: null, signal: null, closeReason: null, createdAt: 1, updatedAt: 1, exitedAt: null,
  } as OpenTerminalResponse["terminal"];
  const folderTerm = {
    id: "t-folder", pmId: 1, folderId: 7, folderName: "app", cwd: "/work/app", status: "running",
    cols: 80, rows: 24, exitCode: null, signal: null, closeReason: null, createdAt: 2, updatedAt: 2, exitedAt: null,
  } as OpenTerminalResponse["terminal"];
  const openSpy = vi.spyOn(localClient, "openTerminal")
    .mockResolvedValueOnce({ terminal: homeTerm, reused: false })
    .mockResolvedValueOnce({ terminal: folderTerm, reused: false })
    .mockResolvedValueOnce({ terminal: { ...homeTerm, id: "t-home-2" }, reused: false });
  const endSpy = vi.spyOn(localClient, "endTerminal").mockResolvedValue(undefined);
  vi.spyOn(localClient, "listTerminals").mockResolvedValue({ terminals: [] });

  const ui = (folders: ProjectFolder[]) => (
    <ConversationTerminal pm={{ id: 1 } as Pm} folders={folders} readOnly={false}>
      <ConversationTerminalSlot slot="trigger" />
      <ConversationTerminalSlot slot="pane" />
    </ConversationTerminal>
  );
  const { rerender } = render(ui([]));
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Open terminal" }));
  await waitFor(() => expect(socket?.onmessage).toBeTypeOf("function"));
  await act(() => socket!.onmessage!(new MessageEvent("message", { data: JSON.stringify({ type: "ready", terminal: homeTerm, replay: "" }) })));
  expect(openSpy).toHaveBeenNthCalledWith(1, 1, { kind: "home" }, expect.any(String));
  expect(screen.getByText("~")).toHaveAttribute("title", "/Users/dev");
  expect(screen.queryByRole("combobox", { name: "Project folder" })).toBeNull();

  const bound: ProjectFolder = { id: 7, projectId: 2, path: "/work/app", isMain: true, addedAt: 1, removedAt: null };
  rerender(ui([bound]));
  const trigger = screen.getByRole("combobox", { name: "Project folder" });
  expect(trigger).toHaveTextContent("~");
  await user.click(trigger);
  await user.click(await screen.findByRole("option", { name: "app" }));
  expect(screen.getByText("End this shell to switch folders?")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "End and switch" }));
  await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(2));
  expect(endSpy).toHaveBeenCalledWith("t-home");
  expect(openSpy).toHaveBeenNthCalledWith(2, 1, { kind: "folder", folderId: 7 }, expect.any(String));
  await waitFor(() => expect(socket?.onmessage).toBeTypeOf("function"));
  await act(() => socket!.onmessage!(new MessageEvent("message", { data: JSON.stringify({ type: "ready", terminal: folderTerm, replay: "" }) })));

  rerender(ui([]));
  await act(() => socket!.onmessage!(new MessageEvent("message", {
    data: JSON.stringify({ type: "exited", terminalId: "t-folder", exitCode: null, signal: "SIGTERM", reason: "folder_detached" }),
  })));
  expect(screen.getByText("app")).toHaveAttribute("title", "/work/app");
  expect(screen.getByText("Project folder was detached")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Restart" }));
  await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(3));
  expect(openSpy).toHaveBeenNthCalledWith(3, 1, { kind: "home" }, expect.any(String));
});

it("shows Home directory unavailable on 404 when opening ~ for a folderless PM", async () => {
  vi.spyOn(localClient, "listTerminals").mockResolvedValue({ terminals: [] });
  vi.spyOn(localClient, "openTerminal").mockRejectedValue(new ApiError(404, { code: "not_found", text: "missing", raw: "" }));
  render(
    <ConversationTerminal pm={{ id: 1 } as Pm} folders={[]} readOnly={false}>
      <ConversationTerminalSlot slot="trigger" />
      <ConversationTerminalSlot slot="pane" />
    </ConversationTerminal>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Open terminal" }));
  expect(await screen.findByText("Home directory unavailable")).toBeInTheDocument();
});

function makeSummary(overrides: Partial<OpenTerminalResponse["terminal"]>): OpenTerminalResponse["terminal"] {
  return {
    id: "t-1", pmId: 1, folderId: 10, folderName: "main", cwd: "/work/main", status: "running",
    cols: 80, rows: 24, exitCode: null, signal: null, closeReason: null, createdAt: 1, updatedAt: 1, exitedAt: null,
    ...overrides,
  };
}

function stubSocket() {
  let socket: WebSocket | undefined;
  vi.stubGlobal("WebSocket", class {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this as unknown as WebSocket; }
    send() {}
    close() {}
  });
  return {
    async ready(terminal: OpenTerminalResponse["terminal"]) {
      await waitFor(() => expect(socket?.onmessage).toBeTypeOf("function"));
      await act(() => socket!.onmessage!(new MessageEvent("message", { data: JSON.stringify({ type: "ready", terminal, replay: "" }) })));
    },
  };
}

it("keeps a desktop Design session out of the mobile trigger and keyboard shortcut", async () => {
  const draft = makeSummary({ design: true });
  const list = vi.spyOn(localClient, "listTerminals").mockResolvedValue({ terminals: [draft] });
  const open = vi.spyOn(localClient, "openTerminal");
  const sockets = vi.fn();
  vi.stubGlobal("WebSocket", sockets);
  render(renderTerminal([makeFolder({ id: 10 })]));
  await waitFor(() => expect(screen.getByRole("button", { name: /Open terminal/ })).toBeDisabled());
  fireEvent.keyDown(window, { key: "`", code: "Backquote", ctrlKey: true });
  expect(list).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
  expect(sockets).not.toHaveBeenCalled();
});

function renderTerminal(folders: ProjectFolder[]) {
  return (
    <ConversationTerminal pm={{ id: 1 } as Pm} folders={folders} readOnly={false}>
      <ConversationTerminalSlot slot="trigger" />
      <ConversationTerminalSlot slot="pane" />
    </ConversationTerminal>
  );
}

it("reopens in the remaining main folder when a hidden auxiliary folder terminal is detached and gone", async () => {
  const sock = stubSocket();
  const mainFolder: ProjectFolder = { id: 10, projectId: 2, path: "/work/main", isMain: true, addedAt: 1, removedAt: null };
  const extraFolder: ProjectFolder = { id: 11, projectId: 2, path: "/work/extra", isMain: false, addedAt: 2, removedAt: null };
  const mainTerm = makeSummary({ id: "t-main", folderId: 10, folderName: "main", cwd: "/work/main" });
  const extraTerm = makeSummary({ id: "t-extra", folderId: 11, folderName: "extra", cwd: "/work/extra" });
  const reopenedMain = makeSummary({ id: "t-main-2", folderId: 10, folderName: "main", cwd: "/work/main" });
  const openSpy = vi.spyOn(localClient, "openTerminal")
    .mockResolvedValueOnce({ terminal: mainTerm, reused: false })
    .mockResolvedValueOnce({ terminal: extraTerm, reused: false })
    .mockResolvedValueOnce({ terminal: reopenedMain, reused: false });
  vi.spyOn(localClient, "endTerminal").mockResolvedValue(undefined);
  vi.spyOn(localClient, "listTerminals").mockResolvedValue({ terminals: [] });

  const { rerender } = render(renderTerminal([mainFolder, extraFolder]));
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Open terminal" }));
  await sock.ready(mainTerm);

  await user.click(screen.getByRole("combobox", { name: "Project folder" }));
  await user.click(await screen.findByRole("option", { name: "extra" }));
  await user.click(screen.getByRole("button", { name: "End and switch" }));
  await sock.ready(extraTerm);

  await user.click(screen.getAllByRole("button", { name: "Hide terminal" })[0]!);
  rerender(renderTerminal([mainFolder]));
  await user.click(screen.getByRole("button", { name: "Open terminal" }));
  await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(3));
  expect(openSpy).toHaveBeenNthCalledWith(3, 1, { kind: "folder", folderId: 10 }, expect.any(String));
  await sock.ready(reopenedMain);
  expect(screen.getByText("main")).toHaveAttribute("title", "/work/main");
});

it("falls back to ~ when a hidden single-folder terminal is detached and gone", async () => {
  const sock = stubSocket();
  const mainFolder: ProjectFolder = { id: 10, projectId: 2, path: "/work/main", isMain: true, addedAt: 1, removedAt: null };
  const mainTerm = makeSummary({ id: "t-main", folderId: 10, folderName: "main", cwd: "/work/main" });
  const homeTerm = makeSummary({ id: "t-home", folderId: null, folderName: "~", cwd: "/Users/dev" });
  const openSpy = vi.spyOn(localClient, "openTerminal")
    .mockResolvedValueOnce({ terminal: mainTerm, reused: false })
    .mockResolvedValueOnce({ terminal: homeTerm, reused: false });
  vi.spyOn(localClient, "listTerminals").mockResolvedValue({ terminals: [] });

  const { rerender } = render(renderTerminal([mainFolder]));
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Open terminal" }));
  await sock.ready(mainTerm);

  await user.click(screen.getAllByRole("button", { name: "Hide terminal" })[0]!);
  rerender(renderTerminal([]));
  await user.click(screen.getByRole("button", { name: "Open terminal" }));
  await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(2));
  expect(openSpy).toHaveBeenNthCalledWith(2, 1, { kind: "home" }, expect.any(String));
  await sock.ready(homeTerm);
  expect(screen.getByText("~")).toHaveAttribute("title", "/Users/dev");
});

it("translates 404 as Project folder not found after a hidden ~ terminal expires and a missing folder is hot-bound", async () => {
  const sock = stubSocket();
  const homeTerm = makeSummary({ id: "t-home", folderId: null, folderName: "~", cwd: "/Users/dev" });
  const missingFolder: ProjectFolder = { id: 7, projectId: 2, path: "/work/missing", isMain: true, addedAt: 1, removedAt: null };
  const openSpy = vi.spyOn(localClient, "openTerminal")
    .mockResolvedValueOnce({ terminal: homeTerm, reused: false })
    .mockRejectedValueOnce(new ApiError(404, { code: "not_found", text: "missing", raw: "" }));
  vi.spyOn(localClient, "listTerminals").mockResolvedValue({ terminals: [] });

  const { rerender } = render(renderTerminal([]));
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Open terminal" }));
  await sock.ready(homeTerm);

  await user.click(screen.getAllByRole("button", { name: "Hide terminal" })[0]!);
  rerender(renderTerminal([missingFolder]));
  await user.click(screen.getByRole("button", { name: "Open terminal" }));
  await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(2));
  expect(openSpy).toHaveBeenNthCalledWith(2, 1, { kind: "folder", folderId: 7 }, expect.any(String));
  expect(await screen.findByText("Project folder not found")).toBeInTheDocument();
  expect(screen.queryByText("Home directory unavailable")).toBeNull();
  expect(screen.getByText("missing")).toHaveAttribute("title", "/work/missing");
});

it("reconnects losslessly to a running hidden ~ terminal after hot-binding a project folder", async () => {
  const sock = stubSocket();
  const homeTerm = makeSummary({ id: "t-home", folderId: null, folderName: "~", cwd: "/Users/dev" });
  const boundFolder: ProjectFolder = { id: 7, projectId: 2, path: "/work/app", isMain: true, addedAt: 1, removedAt: null };
  const openSpy = vi.spyOn(localClient, "openTerminal").mockResolvedValueOnce({ terminal: homeTerm, reused: false });
  const endSpy = vi.spyOn(localClient, "endTerminal").mockResolvedValue(undefined);
  const listSpy = vi.spyOn(localClient, "listTerminals").mockResolvedValue({ terminals: [] });

  const { rerender } = render(renderTerminal([]));
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Open terminal" }));
  await sock.ready(homeTerm);

  listSpy.mockResolvedValue({ terminals: [homeTerm] });
  await user.click(screen.getAllByRole("button", { name: "Hide terminal" })[0]!);
  rerender(renderTerminal([boundFolder]));
  await user.click(await screen.findByRole("button", { name: "Open terminal (running)" }));
  await sock.ready(homeTerm);
  expect(openSpy).toHaveBeenCalledTimes(1);
  expect(endSpy).not.toHaveBeenCalled();
  expect(screen.getByRole("combobox", { name: "Project folder" })).toHaveTextContent("~");

  listSpy.mockResolvedValue({ terminals: [] });
  await user.click(screen.getAllByRole("button", { name: "Hide terminal" })[0]!);
  const trigger = await screen.findByRole("button", { name: "Open terminal" });
  listSpy.mockResolvedValue({ terminals: [homeTerm] });
  await user.click(trigger);
  await sock.ready(homeTerm);
  expect(openSpy).toHaveBeenCalledTimes(1);
  expect(endSpy).not.toHaveBeenCalled();
  expect(screen.getByRole("combobox", { name: "Project folder" })).toHaveTextContent("~");
});

it("retries on the next valid target when an errored terminal loses its detached folder and old shell", async () => {
  const sock = stubSocket();
  const mainFolder: ProjectFolder = { id: 2, projectId: 3, path: "/project", isMain: true, addedAt: 0, removedAt: null };
  const folderTerm = makeSummary({ id: "first", folderId: 2, folderName: "project", cwd: "/project" });
  const homeTerm = makeSummary({ id: "t-home", folderId: null, folderName: "~", cwd: "/Users/dev" });
  const openSpy = vi.spyOn(localClient, "openTerminal")
    .mockResolvedValueOnce({ terminal: folderTerm, reused: false })
    .mockResolvedValueOnce({ terminal: homeTerm, reused: false });
  const endSpy = vi.spyOn(localClient, "endTerminal").mockResolvedValue(undefined);
  vi.spyOn(localClient, "listTerminals").mockResolvedValue({ terminals: [] });

  const { rerender } = render(renderTerminal([mainFolder]));
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Open terminal" }));
  await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(1));
  await user.keyboard("p");
  await user.paste("wd\n");
  await user.keyboard("{Enter}");
  await sock.ready(folderTerm);
  expect(await screen.findByRole("button", { name: "Retry" })).toBeInTheDocument();

  rerender(renderTerminal([]));
  expect(screen.getByText("project")).toHaveAttribute("title", "/project");
  await user.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(2));
  expect(endSpy).not.toHaveBeenCalled();
  expect(openSpy).toHaveBeenNthCalledWith(2, 1, { kind: "home" }, expect.any(String));
  await sock.ready(homeTerm);
  expect(screen.getByText("~")).toHaveAttribute("title", "/Users/dev");
});

it("keeps a non-blank header and retries on ~ when an initial open error loses its detached folder", async () => {
  const sock = stubSocket();
  const mainFolder: ProjectFolder = { id: 2, projectId: 3, path: "/project", isMain: true, addedAt: 0, removedAt: null };
  const homeTerm = makeSummary({ id: "t-home", folderId: null, folderName: "~", cwd: "/Users/dev" });
  const openSpy = vi.spyOn(localClient, "openTerminal")
    .mockRejectedValueOnce(new ApiError(404, { code: "not_found", text: "missing", raw: "" }))
    .mockResolvedValueOnce({ terminal: homeTerm, reused: false });
  vi.spyOn(localClient, "listTerminals").mockResolvedValue({ terminals: [] });

  const { rerender } = render(renderTerminal([mainFolder]));
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Open terminal" }));
  expect(await screen.findByText("Project folder not found")).toBeInTheDocument();
  expect(screen.getByText("project")).toHaveAttribute("title", "/project");

  rerender(renderTerminal([]));
  expect(screen.getByText("~")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(2));
  expect(openSpy).toHaveBeenNthCalledWith(2, 1, { kind: "home" }, expect.any(String));
  await sock.ready(homeTerm);
  expect(screen.getByText("~")).toHaveAttribute("title", "/Users/dev");
});

it("invalidates the project-terminal query cache on folders.updated and PM archive events", async () => {
  const qc = new QueryClient();
  const api = new FakeApi(makeSnapshot({
    pms: [makePm({ id: 1, name: "Colab" })],
    projects: [makeProject({ id: 10, pmId: 1, conversationId: 1 })],
    folders: [makeFolder({ id: 5, projectId: 10 })],
    conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, title: "Colab" } })],
  }));
  api.install();
  installFakeWebSocket();
  const hub = new DeviceHub("", localClient, () => {}, qc);
  hub.start();
  try {
    await waitFor(() => expect(hub.state.phase).toBe("ready"));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    FakeWebSocket.last.open();
    const key = projectTerminalKey(hub.client.device, 1);
    const gen = queryGenerationOf(qc, projectTerminalGenId(hub.client.device, 1));
    qc.setQueryData(key, { terminals: [] });
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const beforeGen = gen.gen;

    FakeWebSocket.last.push(changeOf(11, "folders.updated", { projectId: 10, folders: [] }));
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: key, exact: true }));
    expect(gen.gen).toBeGreaterThan(beforeGen);

    const afterFoldersGen = gen.gen;
    invalidateSpy.mockClear();
    FakeWebSocket.last.push(changeOf(12, "pm.updated", { pm: makePm({ id: 1, name: "Colab", archivedAt: 1000 }) }));
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: key, exact: true }));
    expect(gen.gen).toBeGreaterThan(afterFoldersGen);
  } finally {
    hub.dispose();
  }
});
