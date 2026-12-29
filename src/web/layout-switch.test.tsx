import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { bundledModelCatalog, emptyRouterSlice, type DeviceInfo, type ProviderStatusItem, type ProvidersStatusResponse, type RouterDecisionItem, type StateSnapshot, type VendorSyncPreviewResponse } from "../shared/index.ts";
import { createAutoReloader, DRAFTS_STORAGE_KEY, resetAutoReloadForTests } from "./auto-reload.ts";
import { App } from "./App.tsx";
import { pointerClick } from "./test-pointer.ts";
import { SETTLE_MS } from "./limits.ts";
import { changeOf, FakeApi, FakeWebSocket, installFakeWebSocket, makeConvSnapshot, makePm, makeProject, makeSnapshot, makeWorkerConversation, makeWorkerLine } from "./test-utils.ts";

beforeAll(async () => { await import("./next/index.tsx"); });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sessionStorage.removeItem(DRAFTS_STORAGE_KEY);
  resetAutoReloadForTests();
});

const DESKTOP_PX = 900;
const ONE_COLUMN_PX = 390;
const ROUND_TRIPS = [ONE_COLUMN_PX, DESKTOP_PX, ONE_COLUMN_PX, DESKTOP_PX];
const LOCAL: DeviceInfo = { id: "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d", name: "Office Mac", platform: "darwin", self: true, online: true, link: "local", fingerprint: null };
const REMOTE: DeviceInfo = { ...LOCAL, id: "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f", name: "Tokyo", self: false, link: "relay" };

function touchWindow(width: number) {
  vi.stubGlobal("innerWidth", width);
  const view = { width, listeners: new Set<() => void>() };
  vi.stubGlobal("ResizeObserver", class extends ResizeObserver {
    private readonly notify: () => void;
    constructor(callback: ResizeObserverCallback) {
      super(callback);
      this.notify = () => callback([], this);
    }
    override observe(target: Element) {
      if (target === document.documentElement) view.listeners.add(this.notify);
      else super.observe(target);
    }
    override disconnect() {
      view.listeners.delete(this.notify);
      super.disconnect();
    }
  });
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      if (query.includes("(pointer: coarse)")) return view.width === ONE_COLUMN_PX;
      const max = /^\(max-width: (\d+)px\)$/.exec(query);
      return max !== null && view.width <= Number(max[1]);
    },
    addEventListener: (_: string, cb: () => void) => view.listeners.add(cb),
    removeEventListener: (_: string, cb: () => void) => view.listeners.delete(cb),
  }));
  return (next: number) =>
    act(() => {
      view.width = next;
      vi.stubGlobal("innerWidth", next);
      window.dispatchEvent(new Event("resize"));
      [...view.listeners].forEach((cb) => cb());
    });
}

async function openConnection() {
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  act(() => FakeWebSocket.last.open());
}

function decision(id: number, question: string): RouterDecisionItem {
  return {
    id,
    kind: "decision",
    status: "pending",
    pmId: 1,
    projectId: 10,
    conversationId: 1,
    question,
    context: "",
    options: ["Yes", "No"],
    askMessageId: null,
    resolution: null,
    createdAt: Date.now() - id * 1_000,
    updatedAt: Date.now() - id * 1_000,
  };
}

function boot(hash: string, over: Partial<StateSnapshot> = {}, setup?: (api: FakeApi) => void, phone = false) {
  history.replaceState(null, "", `/${hash}`);
  const resize = touchWindow(phone ? ONE_COLUMN_PX : DESKTOP_PX);
  const api = new FakeApi(
    makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
      conversations: [makeConvSnapshot([makeWorkerLine({ id: 10 })], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } }), makeConvSnapshot([], { workerId: 3, conversation: makeWorkerConversation() })],
      ...over,
    }),
  );
  api.install();
  setup?.(api);
  installFakeWebSocket();
  const view = render(<App />);
  const shell = () => view.container.querySelector('[data-area="workbench"]') ? "desktop" : view.container.querySelector("[data-shell]")?.getAttribute("data-shell");
  return { api, resize, shell, unmount: view.unmount };
}

it.each(["desktop", "mobile"])("keeps the Router target through two round trips and sends in %s", async (sendIn) => {
  const { api, resize, shell } = boot("#/router", {}, undefined, sendIn === "mobile");
  const user = userEvent.setup();
  const input = await screen.findByPlaceholderText(/^Tell Router/);
  act(() => FakeWebSocket.last.open());
  await user.type(input, "@agent");
  await user.keyboard("{Enter}");
  await user.type(input, "Review draft with a target");
  const target = sendIn === "mobile" ? "Remove target agent-hub" : "Let Router pick the project";
  expect(screen.getByRole("button", { name: target })).toBeInTheDocument();

  for (const width of ROUND_TRIPS) {
    resize(width);
    expect(shell()).toBe(sendIn);
    const current = screen.getByPlaceholderText(/^Tell Router/);
    expect(current).toBe(input);
    expect(current).toHaveValue("Review draft with a target");
    expect(screen.getByRole("button", { name: target })).toBeInTheDocument();
  }
  if (sendIn === "mobile") {
    resize(ONE_COLUMN_PX);
    await user.click(screen.getByRole("button", { name: /^Send$/ }));
  } else {
    await user.type(screen.getByPlaceholderText(/^Tell Router/), "{Enter}");
  }

  const sent = () => api.callsTo("POST", /^\/api\/router\/commands$/);
  await waitFor(() => expect(sent()).toHaveLength(1));
  expect(sent()[0]?.body).toMatchObject({ text: "Review draft with a target", target: { pmId: 1, projectId: 10 } });
  expect(screen.queryByRole("button", { name: target })).toBeNull();
});

it("keeps the selected Router question and its unsent reply across desktop resizes", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const items = [decision(1, "Which release?"), decision(2, "Which channel?")].map(item => ({ ...item, options: [] }));
  const { api, resize } = boot("#/router", { router: { ...emptyRouterSlice(), items } });
  await openConnection();
  const press = async (name: string) => {
    const button = await screen.findByRole("button", { name });
    act(() => { vi.advanceTimersByTime(SETTLE_MS); });
    await pointerClick(button);
  };
  await press("Next question");
  const question = within(screen.getByRole("group", { name: "Waiting for you" })).getByText(/^Which /).textContent;
  await press("Reply in 小林");
  const input = await screen.findByPlaceholderText("Reply to this question");
  await userEvent.type(input, "Wait for CI");
  for (const width of ROUND_TRIPS) {
    resize(width);
    expect(screen.getByRole("group", { name: "Question" })).toHaveTextContent(question!);
    expect(screen.getByPlaceholderText("Reply to this question")).toBe(input);
    expect(input).toHaveValue("Wait for CI");
  }
  expect(api.callsTo("POST", /\/resolve$/)).toHaveLength(0);
});

it("keeps the decision card picked in Router's tray, with its note, across phone resizes", async () => {
  const { resize } = boot("#/router", {
    router: { ...emptyRouterSlice(), items: [decision(1, "Ship the cache today?"), decision(2, "Keep the old flag?")] },
  }, undefined, true);
  const user = userEvent.setup();
  const tray = await screen.findByRole("region", { name: "Needs You" });
  await user.click(within(tray).getByRole("button", { name: /Keep the old flag\?/ }));
  await user.type(within(tray).getByLabelText("Your reply"), "Only for one release");
  const expanded = () => within(screen.getByRole("region", { name: "Needs You" })).getByRole("article");

  const card = expanded();
  for (const width of ROUND_TRIPS) {
    resize(width);
    expect(expanded()).toBe(card);
    expect(within(card).getByText("Keep the old flag?")).toBeInTheDocument();
    expect(within(card).getByLabelText("Your reply")).toHaveValue("Only for one release");
  }
});

it("keeps the project list search across phone resizes, including while the one-column list is out of sight", async () => {
  const { resize } = boot("", {}, undefined, true);
  const user = userEvent.setup();
  const search = await screen.findByRole("searchbox", { name: "Search conversations" });
  await user.type(search, "agent");
  await user.click(within(screen.getByRole("region", { name: "Project managers" })).getByRole("button", { name: /^小林/ }));
  await screen.findByRole("textbox", { name: "Message" });

  for (const width of ROUND_TRIPS) {
    resize(width);
    expect(search).toHaveValue("agent");
  }
  resize(ONE_COLUMN_PX);
  await user.click(await screen.findByRole("button", { name: "Back" }));
  expect(await screen.findByRole("searchbox", { name: "Search conversations" })).toBe(search);
  expect(search).toHaveValue("agent");
});

async function openMemory() {
  const file = await screen.findByRole("button", { name: "MEMORY.md" });
  await waitFor(() => expect(file).not.toHaveAttribute("aria-disabled", "true"));
  await userEvent.click(file);
  return screen.findByRole("textbox", { name: "MEMORY.md" });
}

it("keeps an unsaved memory edit on the PM's settings page across the switch", async () => {
  const { resize } = boot("#/pm/1/persona");
  const user = userEvent.setup();
  const memory = await openMemory();
  await user.clear(memory);
  await user.type(memory, "Answer in short lines");

  for (const width of ROUND_TRIPS) {
    resize(width);
    expect(await screen.findByRole("textbox", { name: "MEMORY.md" })).toBe(memory);
    expect(memory).toHaveValue("Answer in short lines");
    expect(screen.getByRole("button", { name: "Save" })).not.toHaveAttribute("aria-disabled", "true");
  }
});

it("keeps the desktop Settings dialog and Router scope through compact widths", async () => {
  const { resize } = boot("#/c/1");
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Settings" }));
  await user.click(within(await screen.findByRole("dialog", { name: "Settings" })).getByRole("button", { name: "Capabilities" }));
  const selected = await screen.findByRole("combobox", { name: "Applies to" });
  await user.click(selected);
  await user.click(await screen.findByRole("option", { name: "Router" }));
  const routerScope = screen.getByRole("combobox", { name: "Applies to" });
  for (const width of ROUND_TRIPS) {
    resize(width);
    expect(location.hash).toBe("#/settings/capabilities");
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    expect(within(dialog).getByRole("button", { name: "Capabilities" })).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("combobox", { name: "Applies to" })).toBe(routerScope);
    expect(routerScope).toHaveTextContent("Router");
  }
});

// Each scenario crosses the one-column width twice and expects the same DOM element for the input after every switch.
describe("layout switch acceptance", () => {
  it.each(["Close", "Back"])("returns from Settings to the same Memory draft after two round trips via %s", async (exit) => {
    const { resize } = boot("#/pm/1/persona");
    const user = userEvent.setup();
    const memory = await openMemory();
    await user.clear(memory);
    await user.type(memory, "Keep this draft behind Settings");
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Settings" })).getByRole("button", { name: "Capabilities" }));
    for (const width of ROUND_TRIPS) resize(width);
    if (exit === "Back") {
      resize(ONE_COLUMN_PX);
      act(() => history.back());
    } else {
      await user.click(within(await screen.findByRole("dialog", { name: "Settings" })).getByRole("button", { name: "Close" }));
    }
    await waitFor(() => expect(location.hash).toBe("#/pm/1/persona"));
    expect(screen.getByRole("textbox", { name: "MEMORY.md" })).toBe(memory);
    expect(memory).toHaveValue("Keep this draft behind Settings");
    expect(screen.getByRole("button", { name: "Save" })).not.toHaveAttribute("aria-disabled", "true");
  });
  it("keeps an unsent reply on the closed phone card after its decision is resolved elsewhere", async () => {
    const item = decision(1, "Release now?");
    const { resize } = boot("#/router", { router: { ...emptyRouterSlice(), items: [item] } }, undefined, true);
    const reply = await screen.findByLabelText("Your reply");
    await userEvent.setup().type(reply, "Wait for CI");
    act(() => FakeWebSocket.last.open());
    act(() => FakeWebSocket.last.push(changeOf(21, "router.item.updated", { item: { ...item, status: "superseded" } })));
    const closed = await screen.findByText("Unsent reply");
    for (const width of ROUND_TRIPS) {
      resize(width);
      expect(screen.getByText("Unsent reply")).toBe(closed);
      expect(screen.getByText("Wait for CI")).toBeInTheDocument();
    }
  });

  it("keeps the Router timeline container and turn row DOM nodes mounted across window resizes", async () => {
    const { resize } = boot("#/router");
    const user = userEvent.setup();
    const input = await screen.findByPlaceholderText(/^Tell Router/);
    await openConnection();
    await user.type(input, "Keep stream mounted{Enter}");
    const log = await screen.findByRole("log", { name: "Messages" });
    const row = await within(log).findByText("Keep stream mounted");

    for (const width of ROUND_TRIPS) {
      resize(width);
      expect(screen.getByRole("log", { name: "Messages" })).toBe(log);
      expect(screen.getByText("Keep stream mounted")).toBe(row);
    }
  });

  it.each([
    ["worktree", "Setup command", "pnpm prepare"],
    ["capabilities", "Search capabilities", "sample skill"],
  ])("keeps the PM's %s edit and input element", async (section, label, value) => {
    const { resize } = boot(`#/pm/1/${section}`);
    const role = section === "worktree" ? "textbox" : "searchbox";
    const input = await screen.findByRole(role, { name: label });
    fireEvent.change(input, { target: { value } });
    for (const width of ROUND_TRIPS) {
      resize(width);
      expect(await screen.findByRole(role, { name: label })).toBe(input);
      expect(input).toHaveValue(value);
    }
  });

  it("keeps the PM's unsaved provider, model, and effort", async () => {
    const { resize } = boot("#/pm/1/model", {}, withModelOptions);
    await openConnection();
    await screen.findByRole("menu", { name: "Project" });
    await userEvent.keyboard("{Escape}");
    await pointerClick(await screen.findByRole("button", { name: /^Model: / }));
    const choices = [
      ["Provider", "Codex"],
      ["Model", "Example Model"],
      ["Effort", "High"],
    ] as const;
    const controls: HTMLElement[] = [];
    for (const [name, value] of choices) {
      const control = await screen.findByRole("menuitem", { name: new RegExp("^" + name + ":") });
      controls.push(control);
      await pointerClick(control);
      await pointerClick(await screen.findByRole("menuitemradio", { name: value }));
    }
    for (const width of ROUND_TRIPS) {
      resize(width);
      for (const [index, [name, value]] of choices.entries()) {
        const control = screen.getByRole("menuitem", { name: new RegExp("^" + name + ":") });
        expect(control).toBe(controls[index]);
        expect(control).toHaveTextContent(value);
      }
      expect(screen.getByRole("button", { name: "Save" })).not.toHaveAttribute("aria-disabled", "true");
    }
  });

  it.each(["Daily", "Hours"])("keeps the open Triggers form with Repeat set to %s", async (repeat) => {
    const { resize } = boot("#/pm/1/triggers");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "New trigger" }));
    const name = screen.getByRole("textbox", { name: "Name" });
    const prompt = screen.getByRole("textbox", { name: "Task" });
    if (repeat === "Hours") {
      await user.click(screen.getByRole("combobox", { name: "Schedule" }));
      await user.click(await screen.findByRole("option", { name: repeat }));
      fireEvent.change(screen.getByRole("textbox", { name: "Every" }), { target: { value: "3" } });
    } else {
      fireEvent.change(screen.getByLabelText("Daily at"), { target: { value: "10:30" } });
    }
    await user.type(name, "Release digest");
    await user.type(prompt, "Summarize changes");
    for (const width of ROUND_TRIPS) {
      resize(width);
      expect(screen.getByRole("textbox", { name: "Name" })).toBe(name);
      expect(name).toHaveValue("Release digest");
      expect(prompt).toHaveValue("Summarize changes");
      if (repeat === "Hours") expect(screen.getByLabelText("Every")).toHaveValue("3");
      else expect(screen.getByLabelText("Daily at")).toHaveValue("10:30");
    }
  });

  it.each(["new", "existing"])("keeps a %s memory file edit", async (kind) => {
    const { resize } = boot("#/pm/1/memory", {}, (api) => {
      api.getMemoryTree = () => ({
        status: 200,
        body: { items: [{ path: "notes.md", bytes: 0, isDir: false, updatedAt: 1000 }], totalBytes: 0 },
      });
    });
    const user = userEvent.setup();
    const existing = kind === "existing";
    const path = existing ? "notes.md" : "decisions.md";
    const open = await screen.findByRole("button", { name: existing ? path : "New file" });
    await waitFor(() => expect(open).toBeEnabled());
    await user.click(open);
    if (!existing) {
      const name = await screen.findByRole("textbox", { name: "Name" });
      await user.type(name, path);
      for (const width of ROUND_TRIPS) {
        resize(width);
        expect(name).toBeVisible();
        expect(name).toHaveValue(path);
      }
      await user.click(screen.getByRole("button", { name: "Create" }));
    }
    const content = await screen.findByRole("textbox", { name: path });
    await user.type(content, "Remember to review the docs");
    for (const width of ROUND_TRIPS) {
      resize(width);
      expect(screen.getByRole("textbox", { name: path })).toBe(content);
      expect(content).toHaveValue("Remember to review the docs");
    }
  });

  it("keeps the selected project in the Capabilities scope", async () => {
    const { resize } = boot("#/settings/capabilities", { pms: [makePm({ id: 1, name: "First" }), makePm({ id: 2, name: "Second" })] });
    const user = userEvent.setup();
    const scope = await screen.findByRole("combobox", { name: "Applies to" });
    expect(scope).toHaveTextContent("Project defaults");
    await user.click(scope);
    await user.click(await screen.findByRole("option", { name: "Project" }));
    const picker = await screen.findByRole("combobox", { name: "Project" });
    await user.click(picker);
    await user.click(await screen.findByRole("option", { name: "Second" }));
    const selectedProject = screen.getByRole("combobox", { name: "Project" });
    for (const width of ROUND_TRIPS) {
      resize(width);
      expect(scope).toHaveTextContent("Project");
      expect(screen.getByRole("combobox", { name: "Project" })).toBe(selectedProject);
      expect(selectedProject).toHaveTextContent("Second");
    }
  });

  it("keeps the Resources computer selection on the same control", async () => {
    const { resize } = boot("#/settings/resources", {}, withComputers);
    const user = userEvent.setup();
    await openRemote();
    const choice = await screen.findByRole("combobox", { name: "Computer" });
    await user.click(choice);
    await user.click(await screen.findByRole("option", { name: REMOTE.name }));
    const selected = await screen.findByRole("combobox", { name: "Computer" });
    for (const width of ROUND_TRIPS) {
      resize(width);
      expect(await screen.findByRole("combobox", { name: "Computer" })).toBe(selected);
      expect(selected).toHaveTextContent(REMOTE.name);
    }
  });

  it("keeps a custom relay URL in Computers", async () => {
    const { resize } = boot("#/settings/computers", {}, withComputers);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Use my own relay" }));
    const input = screen.getByLabelText("Relay URL");
    await user.type(input, "https://relay.example.test");
    for (const width of ROUND_TRIPS) {
      resize(width);
      expect(await screen.findByLabelText("Relay URL")).toBe(input);
      expect(input).toHaveValue("https://relay.example.test");
    }
  });

  it("preserves a deep link to Notifications when the dialog groups it under General", async () => {
    const { resize } = boot("#/settings/notifications");
    for (const width of ROUND_TRIPS) {
      resize(width);
      expect(await screen.findByRole("button", { name: "General" })).toHaveAttribute("aria-current", "true");
      expect(location.hash).toBe("#/settings/notifications");
    }
  });

  it.each(["#/c/1", "#/w/30"])("keeps the %s composer and staged attachment", async (hash) => {
    const { resize } = boot(hash, {}, withModelOptions);
    const scope = hash.startsWith("#/w") ? within(await screen.findByRole("region", { name: /#3 修 X/ })) : screen;
    const input = await scope.findByRole("textbox", { name: "Message" });
    const form = input.closest(".t-box")!;
    const user = userEvent.setup();
    const isPm = hash.startsWith("#/c");
    if (isPm) {
      await user.type(input, "/hub:worker claude opus hi");
      await pointerClick(await screen.findByRole("option", { name: "High" }));
    }
    await user.type(input, "Draft with attachment");
    const file = new File(["notes"], "draft.txt", { type: "text/plain" });
    const fileInput = scope.getByLabelText("Choose files");
    expect(fileInput).not.toBeNull();
    fireEvent.change(fileInput!, { target: { files: [file] } });
    for (const width of ROUND_TRIPS) {
      resize(width);
      expect(screen.getAllByRole("textbox", { name: "Message" })).toContain(input);
      expect(input).toHaveValue("Draft with attachment");
      expect(within(form as HTMLElement).getByText("draft.txt")).toBeVisible();
      if (isPm) expect(screen.getByRole("button", { name: "Workers: Claude Code Opus High" })).toBeVisible();
    }
  });

  it("saves and restores the Router target and text on automatic reload after two round trips", async () => {
    const { resize, unmount } = boot("#/router");
    const user = userEvent.setup();
    const input = await screen.findByPlaceholderText(/^Tell Router/);
    await user.type(input, "@agent");
    await user.keyboard("{Enter}");
    await user.type(input, "Restore this target");
    for (const width of ROUND_TRIPS) {
      resize(width);
      expect(screen.getByPlaceholderText(/^Tell Router/)).toBe(input);
    }
    const reload = vi.fn();
    const reloader = createAutoReloader({ isStreaming: () => false, reload });
    reloader.observeBoot("before");
    reloader.observeBoot("after");
    expect(reload).toHaveBeenCalledOnce();
    const stored = JSON.parse(sessionStorage.getItem(DRAFTS_STORAGE_KEY) ?? "{}");
    expect(stored.drafts).toContainEqual(expect.objectContaining({ key: "router", text: "Restore this target", target: expect.any(String) }));
    unmount();
    resetAutoReloadForTests();
    boot("#/router");
    expect(await screen.findByPlaceholderText(/^Tell Router/)).toHaveValue("Restore this target");
    expect(screen.getByRole("button", { name: "Let Router pick the project" })).toBeVisible();
  });

  it.each(["", "#/router", "#/c/1", "#/w/30", "#/pm/1/persona"])("keeps the URL and browser Back path with Settings over %s", async (hash) => {
    const { resize } = boot(hash);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Settings" }));
    const before = history.length;
    const state = history.state;
    expect(location.hash).toBe("#/settings/scale");
    const push = vi.spyOn(history, "pushState");
    const replace = vi.spyOn(history, "replaceState");
    for (const width of ROUND_TRIPS) {
      resize(width);
      expect(location.hash).toBe("#/settings/scale");
      expect(history.state).toEqual(state);
      expect(history.length).toBe(before);
    }
    expect(push).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    act(() => history.back());
    await waitFor(() => expect(location.hash).toBe(hash));
    expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull();
  });

  it.each(["API key", "Browser"])("keeps the provider's %s sign-in form, cancelling only on an explicit close", async (method) => {
    vi.spyOn(window, "open").mockImplementation(() => null);
    const { api, resize } = boot("#/settings/providers", {}, (backend) => {
      const start = backend.providerAuthStart;
      const get = backend.providersStatus;
      let active: ProviderStatusItem | undefined;
      backend.providerAuthStart = async (...args) => {
        const response = await start(...args);
        active = response.body as ProviderStatusItem;
        return response;
      };
      backend.providersStatus = async (options) => {
        const response = await get(options);
        const body = response.body as ProvidersStatusResponse;
        return { ...response, body: { ...body, providers: body.providers.map((item) => item.vendor === active?.vendor ? active : item) } };
      };
    });
    const user = userEvent.setup();
    await openConnection();
    await user.click(await screen.findByRole("button", { name: "Claude Code" }));
    await user.click(await screen.findByRole("button", { name: "Switch account" }));
    let input: HTMLElement;
    const value = "draft entered for test";
    if (method === "API key") {
      await user.click(await screen.findByRole("combobox", { name: "Sign in with" }));
      await user.click(await screen.findByRole("option", { name: "API key" }));
      input = await screen.findByLabelText("API key", { selector: "input" });
    } else {
      await user.click(await screen.findByRole("button", { name: "Continue in browser" }));
      input = await screen.findByLabelText("Paste code or redirect URL");
    }
    await user.type(input, value);
    for (const width of [ONE_COLUMN_PX, DESKTOP_PX, 1280, ONE_COLUMN_PX, 1280]) {
      resize(width);
      const sheet = await screen.findByRole("region", { name: "Sign in to Claude Code" });
      expect(within(sheet).getByRole("combobox", { name: "Sign in with" })).toHaveTextContent(method);
      expect(sheet).toContainElement(input);
      expect(input).toHaveValue(value);
    }
    const cancels = () => api.callsTo("POST", /\/api\/providers\/claude\/auth\/cancel$/);
    expect(cancels()).toHaveLength(0);
    await user.click(within(screen.getByRole("region", { name: "Sign in to Claude Code" })).getByRole("button", { name: "Back" }));
    if (method === "Browser") await waitFor(() => expect(cancels()).toHaveLength(1));
  });

  it("keeps the account sign-out confirmation across desktop resizes", async () => {
    const { resize } = boot("#/settings/providers");
    const user = userEvent.setup();
    await openConnection();
    await user.click(await screen.findByRole("button", { name: "Claude Code" }));
    const pane = await screen.findByRole("region", { name: /Claude Code/ });
    await user.click(within(pane).getByRole("button", { name: "Sign out" }));
    const prompt = within(pane).getByText("Sign out of Claude Code?");
    for (const width of ROUND_TRIPS) {
      resize(width);
      expect(screen.getByRole("region", { name: /Claude Code/ })).toBe(pane);
      expect(pane).toContainElement(prompt);
    }
  });

  it("keeps an in-flight OAuth start alive across desktop resizes without cancelling", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    let resolveStart!: (response: { status: number; body: ProviderStatusItem }) => void;
    let startedItem: ProviderStatusItem | undefined;
    const { api, resize } = boot("#/settings/providers", {}, (backend) => {
      const get = backend.providersStatus;
      backend.providerAuthStart = (vendor, body) =>
        new Promise((resolve) => {
          resolveStart = resolve;
          startedItem = {
            vendor,
            label: "Claude Code",
            installed: true,
            version: "2.1.0",
            availability: "signed_out",
            accountSummary: null,
            canInstall: false,
            canUpdate: false,
            canSignOut: false,
            authMethods: [
              { id: "browser", kind: "browser_oauth", label: "Browser", manualInput: "code_or_callback" },
              { id: "api_key", kind: "api_key", label: "API key", placeholder: "sk-ant-..." },
            ],
            job: null,
            authFlow: {
              flowId: "flow-resize-inflight",
              methodId: body.methodId,
              phase: "waiting_browser",
              authorizeUrl: "https://example.test/oauth-after-resize",
              verificationUrl: null,
              userCode: null,
              manualInput: "code_or_callback",
              ownedByOtherClient: false,
              error: null,
              expiresAt: Date.now() + 300_000,
            },
          };
        });
      backend.providersStatus = async (options) => {
        const response = await get(options);
        const body = response.body as ProvidersStatusResponse;
        return {
          ...response,
          body: {
            ...body,
            providers: body.providers.map((item) => (item.vendor === startedItem?.vendor ? startedItem : item)),
          },
        };
      };
    });
    const user = userEvent.setup();
    await openConnection();
    await user.click(await screen.findByRole("button", { name: "Claude Code" }));
    await user.click(await screen.findByRole("button", { name: "Switch account" }));
    await user.click(await screen.findByRole("button", { name: "Continue in browser" }));

    for (const width of [ONE_COLUMN_PX, DESKTOP_PX, ONE_COLUMN_PX]) {
      resize(width);
      expect(await screen.findByRole("region", { name: "Sign in to Claude Code" })).toBeVisible();
    }

    await act(async () => {
      resolveStart({ status: 200, body: startedItem! });
    });
    expect(openSpy).toHaveBeenCalledExactlyOnceWith("https://example.test/oauth-after-resize", "_blank", "noopener,noreferrer");
    expect(await screen.findByLabelText("Paste code or redirect URL")).toBeVisible();
    expect(api.callsTo("POST", /\/api\/providers\/claude\/auth\/cancel$/)).toHaveLength(0);
  });

  it("allows API key selection after resize and Back but blocks writes until the abandoned OAuth start is cleaned up", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    let finishCleanup!: () => void;
    let finishSave!: () => void;
    const cleanup = new Promise<void>(resolve => { finishCleanup = resolve; });
    const saving = new Promise<void>(resolve => { finishSave = resolve; });
    let resolveStart!: (response: { status: number; body: ProviderStatusItem }) => void;
    let startedItem: ProviderStatusItem | undefined;
    const { api, resize } = boot("#/settings/providers", {}, (backend) => {
      const cancel = backend.providerAuthCancel;
      const save = backend.providerAuthApiKey;
      backend.providerAuthCancel = async (...args) => { await cleanup; return cancel(...args); };
      backend.providerAuthApiKey = async (...args) => { await saving; return save(...args); };
      backend.providerAuthStart = (vendor, body) =>
        new Promise((resolve) => {
          resolveStart = resolve;
          startedItem = {
            vendor,
            label: "Claude Code",
            installed: true,
            version: "2.1.0",
            availability: "available",
            accountSummary: "alice@example.com",
            canInstall: false,
            canUpdate: false,
            canSignOut: true,
            authMethods: [
              { id: "browser", kind: "browser_oauth", label: "Browser", manualInput: "code_or_callback" },
              { id: "api_key", kind: "api_key", label: "API key", placeholder: "sk-ant-..." },
            ],
            job: null,
            authFlow: {
              flowId: "flow-resize-reopen-stale",
              methodId: body.methodId,
              phase: "waiting_browser",
              authorizeUrl: "https://example.test/oauth-stale-after-resize-reopen",
              verificationUrl: null,
              userCode: null,
              manualInput: "code_or_callback",
              ownedByOtherClient: false,
              error: null,
              expiresAt: Date.now() + 300_000,
            },
          };
        });
    });
    const user = userEvent.setup();
    await openConnection();
    await user.click(await screen.findByRole("button", { name: "Claude Code" }));
    await user.click(await screen.findByRole("button", { name: "Switch account" }));
    const start = await screen.findByRole("button", { name: "Continue in browser" });
    await user.click(start);
    expect(start).toHaveAttribute("aria-disabled", "true");
    await user.click(start);

    resize(ONE_COLUMN_PX);
    await user.click(await screen.findByRole("button", { name: "Back" }));
    const change = await screen.findByRole("button", { name: "Switch account" });
    expect(screen.queryByRole("combobox", { name: "Sign in with" })).toBeNull();
    expect(screen.getByRole("button", { name: "Sign out" })).toHaveAttribute("aria-disabled", "true");
    expect(change).not.toHaveAttribute("aria-disabled", "true");
    await user.click(change);
    await user.click(await screen.findByRole("combobox", { name: "Sign in with" }));
    await user.click(await screen.findByRole("option", { name: "API key" }));
    const input = await screen.findByLabelText("API key", { selector: "input" });
    const save = screen.getByRole("button", { name: "Save" });
    const posts = () => api.callsTo("POST", /\/providers\/[^/]+\/auth\//);
    const paths = () => posts().map(call => call.path);
    const auth = "/api/providers/claude/auth";
    expect(input).toBeVisible();
    expect(input).toBeDisabled();
    expect(save).toHaveAttribute("aria-disabled", "true");
    await user.type(input, "blocked{Enter}");
    await user.click(save);
    expect(input).toHaveValue("");
    expect(paths()).toEqual([`${auth}/start`]);
    resize(DESKTOP_PX);

    await act(async () => {
      resolveStart({ status: 200, body: startedItem! });
    });
    expect(openSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(paths()).toEqual([`${auth}/start`, `${auth}/cancel`]));
    expect(posts()[1]!.body).toEqual({ flowId: "flow-resize-reopen-stale", onlyIfWaiting: true });
    expect(screen.getByLabelText("API key", { selector: "input" })).toBe(input);
    expect(input).toBeDisabled();
    expect(save).toHaveAttribute("aria-disabled", "true");
    await act(async () => finishCleanup());
    await waitFor(() => expect(input).toBeEnabled());
    await user.type(input, "test-key{Enter}");
    expect(save).toHaveAttribute("aria-disabled", "true");
    await user.click(save);
    await act(async () => finishSave());
    expect(await screen.findByRole("button", { name: "Switch account" })).toBeVisible();
    expect(paths()).toEqual([`${auth}/start`, `${auth}/cancel`, `${auth}/api-key`]);
    expect(posts()[2]!.body).toEqual({ apiKey: "test-key" });
    expect(openSpy).not.toHaveBeenCalled();
  });

  it.each(["capabilities", "vendor-sync"])("keeps the Vendor sync scan and selection from %s until apply", async (section) => {
    const hash = `#/settings/${section}`;
    const fromMobile = section === "vendor-sync";
    const endpoint = fromMobile ? "/api/vendor-sync" : `/d/${REMOTE.id}/api/vendor-sync`;
    const preview: VendorSyncPreviewResponse = {
      scannedAt: 1,
      truncated: false,
      mcpServers: [],
      skills: ["review-helper", "release-notes"].map((name) => ({
        key: `global:${name}`,
        name,
        scope: "global",
        sourcePath: `/skills/${name}`,
        vendors: [
          { vendor: "codex", label: "Codex", status: "native" },
          { vendor: "claude", label: "Claude Code", status: "will_link" },
        ],
      })),
      nonSyncable: [],
    };
    let finishScan = () => {};
    const scan = new Promise<{ status: number; body: VendorSyncPreviewResponse }>((resolve) => {
      finishScan = () => resolve({ status: 200, body: preview });
    });
    const { api, resize } = boot(hash, {}, (backend) => {
      backend.vendorSyncPreview = () => backend.callsTo("POST", /vendor-sync\/apply/).length
        ? { status: 200, body: { ...preview, skills: [] } } : scan;
      if (!fromMobile) withComputers(backend);
    }, fromMobile);
    const user = userEvent.setup();
    if (fromMobile) {
      resize(ONE_COLUMN_PX);
      await user.click(await screen.findByRole("button", { name: "Scan…" }));
    } else {
      await openRemote();
      await user.click(await screen.findByRole("combobox", { name: "Computer" }));
      await user.click(await screen.findByRole("option", { name: REMOTE.name }));
      await user.click(await screen.findByRole("button", { name: /CLI config sync/ }));
    }
    resize(fromMobile ? DESKTOP_PX : ONE_COLUMN_PX);
    finishScan();
    await user.click(await screen.findByRole("switch", { name: "release-notes" }));
    resize(DESKTOP_PX);

    for (const width of ROUND_TRIPS) {
      resize(width);
      expect(location.hash).toBe(hash);
      expect(await screen.findByRole("switch", { name: "release-notes" })).not.toBeChecked();
      expect(screen.getByRole("switch", { name: "review-helper" })).toBeChecked();
    }
    if (!fromMobile) resize(ONE_COLUMN_PX);
    expect(api.callsTo("GET", /\/api\/vendor-sync\/preview$/)).toMatchObject([{ path: `${endpoint}/preview` }]);
    await user.click(screen.getByRole("button", { name: /^Sync$/ }));
    const apply = api.callsTo("POST", /\/api\/vendor-sync\/apply$/);
    expect(apply).toHaveLength(1);
    expect(apply[0]).toMatchObject({ path: `${endpoint}/apply`, body: {
      selectedMcpKeys: [], removeMcpKeys: [], selectedSkillKeys: ["global:review-helper"], removeSkillKeys: [],
    } });
    expect(api.callsTo("GET", /\/api\/vendor-sync\/preview$/).map(call => call.path)).toEqual(Array(fromMobile ? 1 : 2).fill(`${endpoint}/preview`));
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Sync$/ })).toBeNull());
  });

  it("keeps the pending computer rename across desktop widths", async () => {
    const { resize } = boot("#/settings/computers", {}, withComputers);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `More for ${LOCAL.name}` }));
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const input = screen.getByRole("textbox", { name: "Computer name" });
    await user.clear(input);
    await user.type(input, "Test Mac");
    for (const width of ROUND_TRIPS) {
      resize(width);
      expect(await screen.findByRole("textbox", { name: "Computer name" })).toBe(input);
      expect(input).toHaveValue("Test Mac");
    }
  });

  it("preserves Computers rename and Relay drafts across desktop Settings tab switches and clears them on close", async () => {
    boot("#/settings/computers", {}, (api) => {
      withComputers(api);
      api.account = () => ({ status: 200, body: { state: "signed_out", lastError: null } });
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Use my own relay" }));
    await user.type(screen.getByLabelText("Relay URL"), "https://relay.app.test");
    await user.click(await screen.findByRole("button", { name: `More for ${LOCAL.name}` }));
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const input = screen.getByRole("textbox", { name: "Computer name" });
    await user.clear(input);
    await user.type(input, "New office name");

    await user.click(screen.getByRole("button", { name: "Providers" }));
    expect(await screen.findByRole("region", { name: "Providers" })).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Computers" }));
    expect(await screen.findByRole("textbox", { name: "Computer name" })).toHaveValue("New office name");
    expect(screen.getByLabelText("Relay URL")).toHaveValue("https://relay.app.test");

    const computersPanel = screen.getByRole("region", { name: "Computers" });
    await user.click(within(computersPanel).getByRole("button", { name: "Close" }));
    await pointerClick(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());

    await user.click(screen.getByRole("button", { name: "Settings" }));
    await user.click(await screen.findByRole("button", { name: "Computers" }));
    expect(screen.queryByRole("textbox", { name: "Computer name" })).toBeNull();
    expect(screen.queryByLabelText("Relay URL")).toBeNull();
  });
});

/** Nothing is written to the remote computer until its stream has really reached it. */
async function openRemote() {
  const socket = await waitFor(() => {
    const remote = FakeWebSocket.instances.find((ws) => ws.url.includes(REMOTE.id));
    expect(remote).toBeDefined();
    return remote!;
  });
  act(() => socket.open());
}

function withComputers(api: FakeApi) {
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://127.0.0.1");
    if (url.pathname === "/api/devices") return Promise.resolve(Response.json({ devices: [LOCAL, REMOTE] }));
    if (url.pathname === `/d/${REMOTE.id}/api/state`) return api.fetch(new URL("/api/state", url), init);
    return api.fetch(input, init);
  }));
}


function withModelOptions(api: FakeApi) {
  api.models = () => ({ status: 200, body: { catalogs: [
    { ...bundledModelCatalog("claude"), availability: "available", models: [{ id: "opus", label: "Opus", description: "Fixture", efforts: ["low", "high"] }] },
    { ...bundledModelCatalog("codex"), availability: "available", models: [{ id: "example", label: "Example Model", description: "Fixture", efforts: ["low", "high"] }] },
  ] } });
}
