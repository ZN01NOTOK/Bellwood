import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { App } from "../../App.tsx";
import { localClient } from "../../client.ts";
import { startDesktop } from "../../desktop-start.ts";
import { resetQueryClient } from "../../query-client.ts";
import { pointerClick } from "../../test-pointer.ts";
import { changeOf, FakeApi, FakeWebSocket, TEST_BOOT_ID, installFakeWebSocket, makeConvSnapshot, makeFolder, makeMessage, makePm, makeProject, makeSnapshot, makeWorkerConversation, type Reply } from "../../test-utils.ts";
import { useRegisterUnsaved } from "../../unsaved-guard.tsx";
import type { DesktopViews } from "../views.tsx";
import { screens } from "./screens.ts";

const slots = vi.hoisted(() => {
  vi.stubEnv("MODE", "desktop-progress");
  return { edit: false, settings: false };
});
vi.mock("../views.tsx", async (load) => {
  const { desktopViews } = await load<typeof import("../views.tsx")>();
  const views: DesktopViews = {
    workbench: (props) => <>{slots.edit && <Edit />}{desktopViews.workbench(props)}</>,
    settings: (props) => slots.settings ? desktopViews.settings(props) : props.open && <div role="dialog" aria-label="Settings"><button onClick={props.onClose}>Close Settings</button></div>,
  };
  return { desktopViews: views };
});

function Edit() {
  useRegisterUnsaved(true);
  return null;
}

let setWidth: (px: number) => void;
// The app loads the new desktop on demand, and the first time can take longer than a query waits.
beforeAll(async () => { await import("../index.tsx"); });
beforeEach(() => {
  slots.edit = false;
  slots.settings = false;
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
async function open(hash = "#/c/1", workerEnded = true, setup?: (api: FakeApi) => void) {
  history.replaceState(null, "", `/${hash}`);
  const api = new FakeApi(makeSnapshot({
    pms: [makePm({ id: 1, name: "Billing" }), makePm({ id: 2, name: "Blog" })],
    projects: [makeProject({ id: 10, name: "Billing", pmId: 1, conversationId: 1 }), makeProject({ id: 20, name: "Blog", pmId: 2, conversationId: 2 })],
    conversations: [
      makeConvSnapshot([makeMessage({ id: 5, text: "Refunds are fixed" })], { conversation: { id: 1, pmId: 1, projectId: 10, title: "Billing" } }),
      makeConvSnapshot([], { conversation: { id: 2, pmId: 2, projectId: 20, title: "Blog" } }),
      makeConvSnapshot([], { workerId: 9, workerEnded, conversation: makeWorkerConversation({ id: 90, pmId: 1, projectId: 10, title: "Fix the double charge" }) }),
    ],
  }));
  setup?.(api);
  api.install();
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
const answer = async (name: string) => pointerClick(await screen.findByRole("button", { name }));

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
  act(() => FakeWebSocket.last.push(changeOf(11, "folders.updated", { projectId: 10, folders: [makeFolder({ projectId: 10 })] })));
  const files = await screen.findByRole("button", { name: "Files" });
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
  ["#/w/90", "#9 Fix the double charge"],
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
  await user.click(within(await screen.findByRole("region", { name: "#9 Fix the double charge" })).getByRole("button", { name: "Back" }));
  expect(side("Work")).toBeInTheDocument();
});

it("closes the whole column with the cross and returns the focus to the Work icon", async () => {
  const user = await open("#/w/90");
  await user.click(within(await screen.findByRole("region", { name: "#9 Fix the double charge" })).getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
  expect(location.hash).toBe("#/c/1");
  expect(work()).toHaveFocus();
});

it("asks before it leaves something unsaved, and stays when the answer is no", async () => {
  slots.edit = true;
  const user = await open("#/w/90");
  const close = within(await screen.findByRole("region", { name: "#9 Fix the double charge" })).getByRole("button", { name: "Close" });
  await user.click(close);
  await answer("Keep editing");
  expect(side("#9 Fix the double charge")).toBeInTheDocument();
  expect(location.hash).toBe("#/w/90");
  await user.click(close);
  await answer("Discard");
  await waitFor(() => expect(side("#9 Fix the double charge")).toBeNull());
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

it.each([1280, 700, 580])("opens Settings from the projects at %i px while a column is open", async (width) => {
  slots.settings = true;
  const user = await open("#/w/90");
  setWidth(width);
  if (!projects()) await user.click(screen.getByRole("button", { name: "Open projects" }));
  await user.click(within(projects()!).getByRole("button", { name: "Settings" }));
  const settings = await screen.findByRole("dialog", { name: "Settings" });
  expect(within(settings).getByRole("switch", { name: "New desktop" })).toBeChecked();
  expect(location.hash).toBe("#/settings/scale");
  await user.click(within(settings).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(side("#9 Fix the double charge")).toBeInTheDocument();
});

it("keeps both columns under Settings", async () => {
  const user = await open();
  await user.click(work());
  const [main, panel] = [chat(), side("Work")];
  await user.click(within(projects()!).getByRole("button", { name: "Settings" }));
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

it("opens Settings from Profile on the capabilities of that project, not of the first one", async () => {
  slots.settings = true;
  const user = await open();
  act(() => { location.hash = "#/pm/2"; window.dispatchEvent(new HashChangeEvent("hashchange")); });
  const column = (await screen.findAllByRole("region", { name: "Blog" })).at(-1)!;
  await user.click(within(await within(column).findByRole("group", { name: "Capabilities" })).getByRole("button"));
  const settings = await screen.findByRole("dialog", { name: "Settings" });
  expect(await within(settings).findByRole("combobox", { name: "Applies to" })).toHaveTextContent("Project");
  expect(within(settings).getByRole("combobox", { name: "Project" })).toHaveTextContent("Blog");
});

it("shows Unpin in Profile for a pin already in the ledger", async () => {
  await open("#/pm/1", true, api => {
    const read = api.state;
    api.state = async () => {
      const snapshot = await read();
      const body = snapshot.body as ReturnType<typeof makeSnapshot>;
      return { ...snapshot, body: { ...body, pms: body.pms.map(pm => pm.id === 1 ? { ...pm, pinnedAt: 1000 } : pm) } };
    };
  });
  expect(await screen.findByRole("button", { name: "Unpin" })).toBeVisible();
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
  const missing = await screen.findByRole("alert");
  expect(missing).toHaveTextContent("Project not available yet");
  expect(missing.closest("[data-window-drag]")).not.toBeNull();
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
  await user.click(within(projects()!).getByRole("button", { name: "Settings" }));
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

const projectButton = (name: string | RegExp) => within(projects()!).getByRole("button", { name });
const showList = () => screen.getByRole("button", { name: "Open projects" });

const headerIcons = (region: HTMLElement) =>
  within(region.querySelector("header")!).getAllByRole("button").map(button => button.getAttribute("aria-label")).filter(Boolean);

it("keeps the header order and only shows Files while an active folder exists", async () => {
  const user = await open();
  expect(headerIcons(chat())).toEqual(["Side chat", "Terminal", "Work"]);
  const folder = makeFolder({ projectId: 10 });
  act(() => FakeWebSocket.last.push(changeOf(11, "folders.updated", { projectId: 10, folders: [folder] })));
  expect(headerIcons(chat())).toEqual(["Side chat", "Terminal", "Files", "Work"]);
  await user.click(work());
  setWidth(700);
  expect(headerIcons(chat())).toEqual(["Open projects", "Side chat", "Terminal", "Files", "Work"]);
  act(() => FakeWebSocket.last.push(changeOf(12, "folders.updated", { projectId: 10, folders: [{ ...folder, removedAt: 1001 }] })));
  expect(headerIcons(chat())).toEqual(["Open projects", "Side chat", "Terminal", "Work"]);
});

it("changes projects and keeps a draft on its own conversation", async () => {
  const user = await open();
  const input = await within(chat()).findByRole("textbox");
  await user.type(input, "For Billing");
  await user.click(projectButton("Blog"));
  expect(location.hash).toBe("#/c/2");
  const blog = await screen.findByRole("region", { name: "Blog" });
  expect(await within(blog).findByRole("textbox")).not.toHaveValue("For Billing");
  await user.click(projectButton("Billing"));
  expect(await within(chat()).findByRole("textbox")).toHaveValue("For Billing");
});

it.each(["title", "menu"] as const)("opens Profile and History through the %s after permission to leave", async entry => {
  slots.edit = true;
  const user = await open();
  const ask = async () => {
    if (entry === "title") return user.click(within(chat()).getByRole("button", { name: "Billing" }));
    await user.click(projectButton("More for Blog"));
    await user.click(await screen.findByRole("menuitem", { name: "Open info" }));
  };
  await ask();
  await answer("Keep editing");
  expect(location.hash).toBe("#/c/1");
  expect(projectButton("Billing")).toHaveAttribute("aria-current", "true");
  await ask();
  await answer("Discard");
  const history = await screen.findByRole("group", { name: "History" });
  const id = entry === "title" ? 1 : 2;
  expect(location.hash).toBe(`#/pm/${id}`);
  await user.click(within(history).getByRole("button"));
  await answer("Discard");
  await waitFor(() => expect(location.hash).toBe(`#/pm/${id}/history`));
});

it("closes the project popup by Escape, an outside press or its trigger, and retires it on widening", async () => {
  const user = await open();
  await user.click(work());
  setWidth(700);
  const trigger = showList();
  for (const close of ["escape", "outside", "trigger"]) {
    await user.click(trigger);
    expect(await screen.findByRole("dialog", { name: "Projects" })).toContainElement(projects());
    if (close === "escape") await user.keyboard("{Escape}");
    else await user.click(close === "trigger" ? trigger : screen.getByText("Refunds are fixed"));
    await waitFor(() => expect(projects()).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());
  }
  await user.click(trigger);
  setWidth(1280);
  expect(screen.queryByRole("dialog", { name: "Projects" })).toBeNull();
  expect(projectButton("Router")).toHaveFocus();
  expect(trigger).not.toBeInTheDocument();
  setWidth(700);
  expect(projects()).toBeNull();
});

it("keeps the current project when a narrow selection is cancelled, and closes on selection", async () => {
  slots.edit = true;
  const user = await open("#/c/1", false);
  setWidth(700);
  for (const decision of ["Keep editing", "Discard"]) {
    await user.click(showList());
    await user.click(projectButton("Blog"));
    await answer(decision);
    expect(location.hash).toBe(decision === "Discard" ? "#/c/2" : "#/c/1");
    expect(screen.queryByRole("dialog", { name: "Projects" })).toBeNull();
    if (decision === "Keep editing") expect(side("Work")).toBeInTheDocument();
  }
});

it("reads retained conversations without an expired countdown and follows the restored project", async () => {
  const user = await open();
  act(() => FakeWebSocket.last.push(changeOf(11, "folders.updated", { projectId: 20, folders: [makeFolder({ projectId: 20 })] })));
  const update = (seq: number, archivedAt: number | null) => act(() => FakeWebSocket.last.push(changeOf(seq, "pm.updated", {
    pm: makePm({ id: 2, name: "Blog", archivedAt }),
  })));
  update(12, Date.now());
  expect(within(projects()!).queryByText("Blog")).toBeNull();
  await user.click(projectButton("Archived"));
  await user.click(projectButton(/^Blog ?7 days left$/));
  const blog = await screen.findByRole("region", { name: "Blog" });
  expect(await within(blog).findByText("Archived, 7 days left")).toBeInTheDocument();
  expect(within(blog).queryByRole("textbox")).toBeNull();
  expect(within(blog).queryByRole("button", { name: "Files" })).toBeNull();
  expect(headerIcons(blog)).toEqual(["Work"]);
  expect(within(blog).getByRole("button", { name: "Restore" })).toBeInTheDocument();
  await user.click(work());
  setWidth(700);
  expect(headerIcons(blog)).toEqual(["Open projects", "Work"]);
  setWidth(1280);
  await user.click(work());
  update(13, 1);
  expect(projectButton("Blog")).toBeInTheDocument();
  expect(within(blog).getByText("Archived")).toBeInTheDocument();
  update(14, null);
  expect(await within(blog).findByRole("textbox")).toBeInTheDocument();
  expect(headerIcons(blog)).toEqual(["Side chat", "Terminal", "Files", "Work"]);
  expect(within(projects()!).queryByText("Archived")).toBeNull();
});

it("blocks a second press on another project at the old pin position", async () => {
  const writes: number[] = [];
  const user = await open("#/c/1", true, api => {
    api.putPmPin = id => {
      writes.push(id);
      return { status: 200, body: { pm: makePm({ id, pinnedAt: 1000 }), bootId: TEST_BOOT_ID, seq: 11 } };
    };
  });
  const pin = projectButton("Pin Billing");
  vi.spyOn(pin, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 32, 32));
  await user.click(pin);
  expect(writes).toEqual([1]);
  await user.click(projectButton("Pin Blog"));
  expect(writes).toEqual([1]);
  fireEvent.scroll(projects()!);
  await user.click(projectButton("Pin Blog"));
  expect(writes).toEqual([1, 2]);
});

it("opens the bundled update in the browser and keeps Usage separate from Settings", async () => {
  const browser = vi.spyOn(window, "open").mockReturnValue(null);
  const releaseUrl = "https://example.org/release";
  const user = await open("#/c/1", true, api => {
    api.update = () => ({ status: 200, body: { status: "update_available", installKind: "bundled", latestVersion: "0.7.0", releaseUrl, installer: null } });
  });
  await user.click(await screen.findByRole("button", { name: "Update to v0.7.0" }));
  expect(browser).toHaveBeenCalledWith(releaseUrl, "_blank", "noopener,noreferrer");
  await user.click(projectButton("Usage"));
  expect(await screen.findByRole("dialog", { name: "Usage" })).toBeInTheDocument();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("guards a side chat over a Worker and returns to that Worker with the original project log", async () => {
  slots.edit = true;
  const user = await open("#/w/90");
  const start = () => screen.getByRole("button", { name: "Side chat" });
  const log = within(chat()).getByRole("log");
  await user.click(start());
  await answer("Keep editing");
  expect(side("#9 Fix the double charge")).toBeInTheDocument();
  await user.click(start());
  await answer("Discard");
  const draft = await screen.findByRole("region", { name: "Side chat" });
  expect(start()).toHaveAttribute("aria-pressed", "true");
  expect(within(draft).getByRole("textbox")).toBeInTheDocument();
  await user.click(within(draft).getByRole("button", { name: "Back" }));
  await answer("Keep editing");
  expect(side("Side chat")).toBe(draft);
  await user.click(within(draft).getByRole("button", { name: "Back" }));
  await answer("Discard");
  expect(await screen.findByRole("region", { name: "#9 Fix the double charge" })).toBeInTheDocument();
  expect(within(chat()).getByRole("log")).toBe(log);
  expect(location.hash).toBe("#/w/90");
});

function publishCreatedProject() {
  act(() => {
    const socket = FakeWebSocket.last;
    socket.push(changeOf(11, "pm.created", { pm: makePm({ id: 50, name: "New store" }) }));
    socket.push(changeOf(12, "conversation.created", {
      conversation: makeConvSnapshot([], { conversation: { id: 50, pmId: 50, title: "New store" } }).conversation,
    }));
  });
}

const addProject = () => within(projects()!).getByRole("button", { name: /^New project manager on / });
const creation = () => screen.findByRole("dialog", { name: "New project manager" });

it("creates on the computer that opened the form and waits for the list before showing the conversation", async () => {
  const user = await open();
  await user.click(addProject());
  const form = await creation();
  const name = within(form).getByRole("textbox", { name: "Name" });
  expect(name).toHaveFocus();
  await user.type(name, "New store{Enter}");
  await waitFor(() => expect(form).not.toBeInTheDocument());
  expect(side("New store")).toBeNull();
  expect(screen.queryByText("Project not available yet")).toBeNull();
  publishCreatedProject();
  expect(await screen.findByRole("region", { name: "New store" })).toBeInTheDocument();
  expect(location.hash).toBe("#/c/50");
  expect(projectButton("New store")).toHaveAttribute("aria-current", "true");
});

it("lets a closed request finish without taking over a later draft or conversation", async () => {
  let finish!: () => void;
  const user = await open("#/c/1", true, api => {
    api.createPm = () => new Promise<Reply>(resolve => { finish = () => resolve({ status: 201, body: { pmId: 50, conversationId: 50 } }); });
  });
  await user.click(addProject());
  const first = await creation();
  await user.type(within(first).getByRole("textbox", { name: "Name" }), "New store{Enter}");
  await waitFor(() => expect(within(first).getByRole("textbox", { name: "Name" })).toBeDisabled());
  await user.click(within(first).getByRole("button", { name: "Close" }));
  await user.click(projectButton("Blog"));
  await user.click(addProject());
  const next = await creation();
  const name = within(next).getByRole("textbox", { name: "Name" });
  expect(name).toHaveValue("");
  await user.type(name, "Another project");
  await act(async () => finish());
  publishCreatedProject();
  expect(name).toHaveValue("Another project");
  await user.keyboard("{Escape}");
  expect(await within(projects()!).findByText("New store")).toBeInTheDocument();
  expect(location.hash).toBe("#/c/2");
  expect(projectButton("Blog")).toHaveAttribute("aria-current", "true");
});

it("returns from a narrow creation dialog to the persistent projects trigger", async () => {
  const user = await open();
  await user.click(work());
  setWidth(700);
  const trigger = showList();
  await user.click(trigger);
  await user.click(addProject());
  const form = await creation();
  expect(projects()).toBeNull();
  expect(within(form).getByRole("textbox", { name: "Name" })).toHaveFocus();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(trigger).toHaveFocus());
  expect(side("Work")).toBeInTheDocument();
});

it("moves the focus into the info that covers everything in the narrowest window, and back to the conversation", async () => {
  const user = await open();
  setWidth(580);
  await user.click(showList());
  await user.click(projectButton("More for Blog"));
  await user.click(await screen.findByRole("menuitem", { name: "Open info" }));
  await waitFor(() => expect(location.hash).toBe("#/pm/2"));
  const info = (await screen.findByRole("group", { name: "History" })).closest<HTMLElement>("section, [role=region]")!;
  await waitFor(() => expect(info).toContainElement(document.activeElement as HTMLElement));
  await user.click(within(info).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(document.body).not.toHaveFocus());
});

it("gives the focus to the list when the window grew while the creation dialog was open, and the other way round", async () => {
  const user = await open();
  setWidth(700);
  await user.click(work());
  await user.click(showList());
  await user.click(addProject());
  await creation();
  setWidth(1280);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(projects()).toContainElement(document.activeElement as HTMLElement));
  await user.click(addProject());
  await creation();
  setWidth(700);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(showList()).toHaveFocus());
});

it("gives the window controls room in the first column, and lets every header move the window", async () => {
  const leading = () => [...document.querySelectorAll<HTMLElement>(".native-leading-pane [data-shell-header]")].map((header) => header.closest("section"));
  const user = await open("#/w/90");
  const worker = side("#9 Fix the double charge")!;
  expect(projects()!.previousElementSibling).toHaveClass("window-controls-space");
  expect(projects()!.previousElementSibling).toHaveAttribute("data-window-drag");
  expect(leading()).toEqual([]);
  for (const region of [chat(), worker]) expect(region.querySelector("header")).toHaveAttribute("data-window-drag");
  setWidth(700);
  expect(leading()).toEqual([chat()]);
  await user.click(showList());
  expect(projects()!.previousElementSibling).toBeNull();
  await user.keyboard("{Escape}");
  setWidth(580);
  expect(leading()).toEqual([worker]);
});
