import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../../App.tsx";
import { localClient } from "../../client.ts";
import { startDesktop } from "../../desktop-start.ts";
import { resetQueryClient } from "../../query-client.ts";
import { FakeApi, FakeWebSocket, installFakeWebSocket, makeConvSnapshot, makeMessage, makePm, makeProject, makeSnapshot, makeWorkerConversation } from "../../test-utils.ts";
import { useRegisterUnsaved } from "../../unsaved-guard.tsx";
import type { DesktopViews } from "../views.tsx";
import { screens } from "./screens.ts";

const slots = vi.hoisted(() => {
  vi.stubEnv("MODE", "desktop-progress");
  return { edit: false };
});
vi.mock("../views.tsx", async (load) => {
  const { desktopViews } = await load<typeof import("../views.tsx")>();
  const views: DesktopViews = {
    workbench: (props) => <>{slots.edit && <Edit />}{desktopViews.workbench!(props)}</>,
    settings: ({ open, onClose }) => open && <div role="dialog" aria-label="Settings"><button onClick={onClose}>Close Settings</button></div>,
  };
  return { desktopViews: views };
});

function Edit() {
  useRegisterUnsaved(true);
  return null;
}

let setWidth: (px: number) => void;
beforeEach(() => {
  slots.edit = false;
  localStorage.clear();
  sessionStorage.setItem("agent-hub.desktopProgress.v1", "new");
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
  const observers = new Set<() => void>();
  vi.stubGlobal("ResizeObserver", class {
    private readonly notify: () => void;
    constructor(callback: ResizeObserverCallback) { this.notify = () => callback([], this as unknown as ResizeObserver); }
    observe(target: Element) { if (target === document.documentElement) observers.add(this.notify); }
    unobserve() {}
    disconnect() { observers.delete(this.notify); }
  });
  let width = 1280;
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, get: () => width });
  setWidth = (px) => act(() => {
    width = px;
    [...observers].forEach((notify) => notify());
  });
});
afterEach(() => {
  cleanup();
  resetQueryClient();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete document.documentElement.dataset.startShell;
  Reflect.deleteProperty(document.documentElement, "clientWidth");
});

/** A Worker that has not ended opens Work by itself. */
async function open(hash = "#/c/1", workerEnded = true) {
  history.replaceState(null, "", `/${hash}`);
  new FakeApi(makeSnapshot({
    pms: [makePm({ id: 1, name: "Billing" }), makePm({ id: 2, name: "Blog" })],
    projects: [makeProject({ id: 10, name: "Billing", pmId: 1, conversationId: 1 }), makeProject({ id: 20, name: "Blog", pmId: 2, conversationId: 2 })],
    conversations: [
      makeConvSnapshot([makeMessage({ id: 5, text: "Refunds are fixed" })], { conversation: { id: 1, pmId: 1, projectId: 10, title: "Billing" } }),
      makeConvSnapshot([], { conversation: { id: 2, pmId: 2, projectId: 20, title: "Blog" } }),
      makeConvSnapshot([], { workerId: 9, workerEnded, conversation: makeWorkerConversation({ id: 90, pmId: 1, projectId: 10, title: "Fix the double charge" }) }),
    ],
  })).install();
  installFakeWebSocket();
  startDesktop(screens.length);
  await act(async () => render(<App />));
  await waitFor(() => expect(FakeWebSocket.instances).not.toHaveLength(0));
  act(() => FakeWebSocket.last.open());
  await screen.findAllByRole("region", { name: "Billing" });
  return userEvent.setup();
}

const chat = () => screen.getByRole("region", { name: "Billing" });
const work = () => screen.getByRole("button", { name: "Work" });
const side = (name: string) => screen.queryByRole("region", { name });
const projects = () => screen.queryByRole("navigation", { name: "Projects" });

it("opens Work by itself for a Worker that has not ended, until the user closes it", async () => {
  const user = await open("#/c/1", false);
  expect(side("Work")).toBeInTheDocument();
  await user.click(work());
  expect(side("Work")).toBeNull();
  cleanup();
  await open("#/c/1", false);
  expect(side("Work")).toBeNull();
});

it("opens and closes Work from its icon", async () => {
  const user = await open();
  expect(work()).toHaveAttribute("aria-pressed", "false");
  await user.click(work());
  expect(side("Work")).toBeInTheDocument();
  expect(work()).toHaveAttribute("aria-pressed", "true");
  await user.click(work());
  expect(side("Work")).toBeNull();
});

it("opens the files of the project from their icon, without a way back, and closes them again", async () => {
  const user = await open();
  const files = screen.getByRole("button", { name: "Files" });
  expect(files).toHaveAttribute("aria-pressed", "false");
  await user.click(files);
  const page = await screen.findByRole("region", { name: "Files" });
  expect(location.hash).toBe("#/pm/1/files");
  expect(files).toHaveAttribute("aria-pressed", "true");
  expect(page).not.toHaveTextContent("Not ready yet");
  expect(within(page).queryByRole("button", { name: "Back" })).toBeNull();
  await user.click(files);
  expect(side("Files")).toBeNull();
  expect(location.hash).toBe("#/c/1");
});

it.each([
  ["#/w/90", "Fix the double charge"],
  ["#/pm/1/files", "Files"],
])("goes back to Work from %s instead of closing", async (hash, name) => {
  const user = await open(hash);
  expect(await screen.findByRole("region", { name })).toBeInTheDocument();
  await user.click(work());
  expect(side(name)).toBeNull();
  expect(side("Work")).toBeInTheDocument();
  expect(location.hash).toBe("#/c/1");
});

it("goes back to Work from a Worker that was opened by its address", async () => {
  const user = await open("#/w/90");
  await user.click(within(await screen.findByRole("region", { name: "Fix the double charge" })).getByRole("button", { name: "Back" }));
  expect(side("Work")).toBeInTheDocument();
});

it("closes the whole column with the cross and returns the focus to the Work icon", async () => {
  const user = await open("#/w/90");
  await user.click(within(await screen.findByRole("region", { name: "Fix the double charge" })).getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
  expect(location.hash).toBe("#/c/1");
  expect(work()).toHaveFocus();
});

it("asks before it leaves something unsaved, and stays when the answer is no", async () => {
  slots.edit = true;
  const user = await open("#/w/90");
  const close = within(await screen.findByRole("region", { name: "Fix the double charge" })).getByRole("button", { name: "Close" });
  await user.click(close);
  await user.click(await screen.findByRole("button", { name: "Keep editing" }));
  expect(side("Fix the double charge")).toBeInTheDocument();
  expect(location.hash).toBe("#/w/90");
  await user.click(close);
  await user.click(await screen.findByRole("button", { name: "Discard" }));
  await waitFor(() => expect(side("Fix the double charge")).toBeNull());
  expect(location.hash).toBe("#/c/1");
});

it("changes the columns with the width and keeps the conversation and the side page mounted", async () => {
  const user = await open();
  await user.click(work());
  const [main, panel] = [chat(), side("Work")];
  expect(projects()).toBeInTheDocument();
  setWidth(700);
  expect(projects()).toBeNull();
  expect(main.closest("[inert]")).toBeNull();
  setWidth(580);
  expect(main).toBeInTheDocument();
  expect(main.closest("[inert]")).not.toBeNull();
  expect(side("Work")).toBe(panel);
  setWidth(1280);
  expect(chat()).toBe(main);
  expect(main.closest("[inert]")).toBeNull();
  expect(side("Work")).toBe(panel);
  expect(projects()).toBeInTheDocument();
});

it("shows the projects again in a narrow window once the column is closed", async () => {
  const user = await open();
  await user.click(work());
  setWidth(700);
  expect(projects()).toBeNull();
  await user.click(work());
  expect(projects()).toBeInTheDocument();
});

it("moves the focus into the column that covers the conversation, and back when it closes", async () => {
  const user = await open();
  setWidth(580);
  await user.click(work());
  const close = within(side("Work")!).getByRole("button", { name: "Close" });
  expect(close).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(side("Work")).toBeNull();
  expect(work()).toHaveFocus();
});

it("keeps both columns under Settings", async () => {
  const user = await open();
  await user.click(work());
  const [main, panel] = [chat(), side("Work")];
  await user.click(screen.getByRole("button", { name: "Settings" }));
  await user.click(await screen.findByRole("button", { name: "Close Settings" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(chat()).toBe(main);
  expect(side("Work")).toBe(panel);
});

it("keeps the messages mounted while the width changes and the column opens", async () => {
  const user = await open();
  const log = within(chat()).getByRole("log");
  expect(await within(chat()).findByText("Refunds are fixed")).toBeInTheDocument();
  await user.click(work());
  for (const width of [700, 580, 1280]) {
    setWidth(width);
    expect(within(chat()).getByRole("log")).toBe(log);
  }
});

it("shows the Profile of the project, goes into History and back, and closes to the conversation", async () => {
  const user = await open("#/pm/1");
  const column = () => screen.getAllByRole("region", { name: "Billing" }).at(-1)!;
  await user.click(within(await screen.findByRole("group", { name: "History" })).getByRole("button"));
  expect(location.hash).toBe("#/pm/1/history");
  await user.click(within(await screen.findByRole("region", { name: "History" })).getByRole("button", { name: "Back" }));
  expect(location.hash).toBe("#/pm/1");
  await screen.findByRole("group", { name: "History" });
  await user.click(within(column()).getByRole("button", { name: "Close" }));
  expect(location.hash).toBe("#/c/1");
  expect(work()).toHaveFocus();
});

it("leaves Router and a project that is gone without a side column", async () => {
  await open();
  act(() => { location.hash = "#/router"; });
  await waitFor(() => expect(screen.queryByRole("region", { name: "Billing" })).toBeNull());
  expect(screen.queryByRole("button", { name: "Work" })).toBeNull();
  act(() => { location.hash = "#/c/404"; });
  expect(await screen.findByRole("alert")).toHaveTextContent("Project not available yet");
});

it("shares one column between Terminal and Work and keeps the terminal page under Settings", async () => {
  const user = await open();
  const list = vi.spyOn(localClient, "listTerminals").mockRejectedValue({ code: "network" });
  const end = vi.spyOn(localClient, "endTerminal").mockResolvedValue(undefined);
  const terminal = screen.getByRole("button", { name: "Terminal" });
  await user.click(work());
  await user.click(terminal);
  const error = await screen.findByText("Couldn’t open a terminal");
  expect(terminal).toHaveAttribute("aria-pressed", "true");
  expect(side("Work")).toBeNull();
  for (const width of [700, 580, 1280]) {
    setWidth(width);
    expect(error).toBeInTheDocument();
  }
  await user.click(screen.getByRole("button", { name: "Settings" }));
  await user.click(await screen.findByRole("button", { name: "Close Settings" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(error).toBeInTheDocument();
  expect(list).toHaveBeenCalledOnce();
  await user.click(screen.getByRole("button", { name: "Back" }));
  await waitFor(() => expect(side("Work")).toBeInTheDocument());
  await user.keyboard("{Control>}`{/Control}");
  await screen.findByText("Couldn’t open a terminal");
  await user.click(work());
  expect(side("Work")).toBeInTheDocument();
  await user.click(terminal);
  await screen.findByText("Couldn’t open a terminal");
  await user.click(screen.getByRole("button", { name: "Close" }));
  expect(work()).toHaveFocus();
  expect(side("Work")).toBeNull();
  await user.click(work());
  expect(side("Work")).toBeInTheDocument();
  expect(list).toHaveBeenCalledTimes(3);
  expect(end).not.toHaveBeenCalled();
});
