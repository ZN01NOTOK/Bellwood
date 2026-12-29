import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  API_PATHS,
  MEMORY_MAX_FILES,
  serverInfoFor,
  utf8Bytes,
  type MemoryFileDetail,
  type MemoryTreeItem,
  type MemoryTreeResponse,
  type StateSnapshot,
} from "../shared/index.ts";
import { App } from "./App.tsx";
import { localClient } from "./client.ts";
import { PmWorkPanel, type ShellContent, type ShellModel } from "./components/WorkPanelShell.tsx";
import { DeviceScope } from "./device-scope.tsx";
import { ModelCatalogProvider } from "./models.tsx";
import { queryClient, resetQueryClient } from "./query-client.ts";
import { QueryClientProvider } from "@tanstack/react-query";
import { DiscardConfirmDialog, UnsavedGuardProvider, useRegisterUnsaved, useUnsavedGuard, type DiscardQuestion } from "./unsaved-guard.tsx";
import {
  FakeApi,
  FakeWebSocket,
  installFakeWebSocket,
  makeConvSnapshot,
  makePersonaView,
  makePm,
  makeProject,
  makeSession,
  makeSnapshot,
  openFirstConversation,
} from "./test-utils.ts";

import { pointerClick } from "./test-pointer.ts";

beforeAll(async () => { await import("./next/index.tsx"); });

afterEach(() => {
  Reflect.deleteProperty(document.documentElement, "clientWidth");
  resetQueryClient();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

function singlePmSnapshot(): StateSnapshot {
  const pm = makePm({ id: 1, name: "小林" });
  return makeSnapshot({
    pms: [pm],
    conversations: [makeConvSnapshot([], { conversation: { id: 1, kind: "pm", pmId: 1, title: "小林" } })],
    sessions: [makeSession({ sessionId: 10, conversationId: 1, pmId: 1 })],
  });
}

async function openProfile(api: FakeApi, snapshot: StateSnapshot) {
  const user = userEvent.setup();
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: 1280 });
  openFirstConversation(snapshot);
  api.install();
  installFakeWebSocket();
  render(<App />);
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  act(() => FakeWebSocket.last.open());
  const chat = await screen.findByRole("log");
  await user.click(within(chat.closest("section")!).getByRole("button", { name: /小林|demo/ }));
  return { user, nav: await screen.findByRole("menu", { name: "Project" }) };
}

async function editMemory() {
  await pointerClick(await screen.findByRole("button", { name: "MEMORY.md" }));
  return screen.findByRole("textbox", { name: "MEMORY.md" });
}

describe("Memory page lazy file loading, CRUD, and caps", () => {
  it("loads /api/memory/pm:1/files only after opening Memory, supports nested paths, and avoids middle dots", async () => {
    const snapshot = singlePmSnapshot();
    const api = new FakeApi(snapshot);
    api.getPersona = (pmId) => ({
      status: 200,
      body: makePersonaView({ pmId, text: "- [rule] Keep replies short.\n- [index] architecture.md: system layout", memoryFileCount: 1 }),
    });
    const store = new Map<string, MemoryFileDetail>([
      [
        "architecture.md",
        {
          path: "architecture.md",
          content: "# Architecture\nLayered daemon + web",
          bytes: utf8Bytes("# Architecture\nLayered daemon + web"),
          updatedAt: 1_000,
        },
      ],
    ]);
    const listTree = (): MemoryTreeResponse => {
      const items: MemoryTreeItem[] = [...store.values()].map(({ path, bytes, updatedAt }) => ({
        path,
        bytes,
        isDir: false,
        updatedAt,
      }));
      return { items, totalBytes: items.reduce((s, f) => s + f.bytes, 0) };
    };
    api.getMemoryTree = () => ({ status: 200, body: listTree() });
    api.getMemoryFile = (_owner, path) => {
      const item = store.get(path);
      return item ? { status: 200, body: item } : { status: 404, body: { code: "not_found", error: "not found" } };
    };
    api.putMemoryFile = (_owner, path, body) => {
      if (body.createOnly && store.has(path)) {
        return { status: 409, body: { code: "conflict", error: `File already exists: ${path}` } };
      }
      const detail: MemoryFileDetail = {
        path,
        content: body.content,
        bytes: utf8Bytes(body.content),
        updatedAt: 2_000,
      };
      store.set(path, detail);
      return { status: 200, body: { file: detail, totalBytes: listTree().totalBytes } };
    };
    api.deleteMemoryFile = (_owner, path) => {
      store.delete(path);
      return { status: 204 };
    };

    const { user, nav } = await openProfile(api, snapshot);

    const memoryRow = within(nav).getByRole("menuitem", { name: /^Memory/ });
    const historyRow = within(nav).getByRole("menuitem", { name: /^History/ });
    expect(within(nav).queryByRole("menuitem", { name: /^Memory files/ })).toBeNull();
    expect(memoryRow.compareDocumentPosition(historyRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(api.callsTo("GET", /\/api\/memory\/pm:1\/files$/)).toHaveLength(0);

    await user.click(memoryRow);
    const memoryGroup = await screen.findByRole("region", { name: "Memory" });
    expect(await within(memoryGroup).findByText("architecture.md")).toBeInTheDocument();
    expect(api.callsTo("GET", /\/api\/memory\/pm:1\/files$/)).toHaveLength(1);
    expect(memoryGroup.textContent).not.toContain("·");
    expect(memoryGroup.textContent).not.toMatch(/\/\s*50|1\s*MB/);

    await user.click(within(memoryGroup).getByRole("button", { name: "architecture.md" }));
    const editor = await screen.findByRole("textbox", { name: "architecture.md" });
    expect(editor).toHaveValue("# Architecture\nLayered daemon + web");
    expect(api.callsTo("GET", /\/api\/memory\/pm:1\/files\/architecture\.md$/)).toHaveLength(1);
    await user.clear(editor);
    await user.type(editor, "# Updated architecture");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.callsTo("PUT", /\/api\/memory\/pm:1\/files\/architecture\.md$/)).toHaveLength(1));
    expect(store.get("architecture.md")?.content).toBe("# Updated architecture");

    await user.click(screen.getByRole("button", { name: "Back" }));
    await user.click(await screen.findByRole("button", { name: "New file" }));
    const form = within(await screen.findByRole("dialog", { name: "New file" }));
    const pathInput = form.getByLabelText("Name");
    for (const path of ["../escape.md", "MEMORY.md"]) {
      await user.clear(pathInput);
      await user.type(pathInput, path);
      expect(form.getByRole("alert")).toBeInTheDocument();
      if (path === "MEMORY.md") expect(form.getByRole("alert")).toHaveTextContent(/MEMORY\.md/i);
      const create = form.getByRole("button", { name: "Create" });
      expect(create).toHaveAttribute("aria-disabled", "true");
      await pointerClick(create);
      expect(store.size).toBe(1);
    }
    await user.clear(pathInput);
    await user.type(pathInput, "notes/conventions.md");
    await user.click(form.getByRole("button", { name: "Create" }));
    const contentInput = await screen.findByRole("textbox", { name: "notes/conventions.md" });
    await user.type(contentInput, "# Conventions\nUse strict TypeScript");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(store.get("notes/conventions.md")?.content).toBe("# Conventions\nUse strict TypeScript"));
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByText("notes/conventions.md")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "architecture.md" }));
    await user.click(await screen.findByRole("button", { name: "Delete" }));
    const dialog = within(await screen.findByRole("alertdialog", { name: "Delete" }));
    expect(dialog.getByText(/MEMORY\.md links to it/)).toBeVisible();
    expect(dialog.getByRole("button", { name: "Cancel" })).toBeEnabled();
    expect(store.has("architecture.md")).toBe(true);
    await pointerClick(dialog.getByRole("button", { name: "Delete" }));
    await screen.findByText("notes/conventions.md");
    expect(store.has("architecture.md")).toBe(false);
    expect(screen.queryByText("architecture.md")).toBeNull();
  });

  it("returns focus to Work after a keyboard discard and closing Memory", async () => {
    const snapshot = singlePmSnapshot();
    const api = new FakeApi(snapshot);
    api.getPersona = (pmId) => ({ status: 200, body: makePersonaView({ pmId }) });
    api.getMemoryTree = () => ({ status: 200, body: { items: [], totalBytes: 0 } });
    const { user, nav } = await openProfile(api, snapshot);
    const memory = { name: /^Memory/ };
    within(nav).getByRole("menuitem", memory).focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("tab", { ...memory, selected: true })).toBeVisible();
    await user.type(await editMemory(), "draft");
    screen.getByRole("button", { name: "Back" }).focus();
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("alertdialog", { name: "Discard" });
    within(dialog).getByRole("button", { name: "Discard" }).focus();
    await user.keyboard("{Enter}");
    const tab = await screen.findByRole("tab", { ...memory, selected: true });
    tab.focus();
    await user.keyboard("{Delete}");
    await waitFor(() => expect(screen.getByRole("tab", { name: "Work" })).toHaveFocus());
  });

  it("prompts before discarding unsaved Memory edits on Back and Close profile", async () => {
    const snapshot = singlePmSnapshot();
    const api = new FakeApi(snapshot);
    api.getPersona = (pmId) => ({ status: 200, body: makePersonaView({ pmId, text: "- [rule] Keep it clean." }) });
    api.getMemoryTree = () => ({ status: 200, body: { items: [], totalBytes: 0 } });

    const { user, nav } = await openProfile(api, snapshot);
    await user.click(within(nav).getByRole("menuitem", { name: /^Memory/ }));
    const box = await editMemory();
    await user.type(box, "\n- [[rule] Unsaved edit");

    const all = screen.getByRole("button", { name: "All tabs" });
    await user.click(all);
    await user.click(screen.getByRole("menuitemradio", { name: "Memory" }));
    await waitFor(() => expect(all).toHaveFocus());
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByRole("textbox", { name: "MEMORY.md" })).toBe(box);
    await user.click(all);
    await user.click(screen.getByRole("menuitemradio", { name: "Work" }));
    const switchDialog = await screen.findByRole("alertdialog", { name: "Discard" });
    await pointerClick(within(switchDialog).getByRole("button", { name: "Keep editing" }));

    await user.click(screen.getByRole("button", { name: "Back" }));
    const backDialog = await screen.findByRole("alertdialog", { name: "Discard" });
    await pointerClick(within(backDialog).getByRole("button", { name: "Keep editing" }));
    expect(screen.getByRole("textbox", { name: "MEMORY.md" })).toHaveValue("- [rule] Keep it clean.\n- [rule] Unsaved edit");

    await user.click(screen.getByRole("button", { name: "Close Memory" }));
    const closeDialog = await screen.findByRole("alertdialog", { name: "Discard" });
    await pointerClick(within(closeDialog).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "MEMORY.md" })).not.toBeInTheDocument());
  });

  it.each(["desktop", "mobile"])("disables New at 50 memory files on %s", async shell => {
    const snapshot = singlePmSnapshot();
    const api = new FakeApi(snapshot);
    api.getPersona = (pmId) => ({ status: 200, body: makePersonaView({ pmId, text: "- [rule] rule 1" }) });
    const fiftyFiles: MemoryTreeItem[] = Array.from({ length: MEMORY_MAX_FILES }, (_, i) => ({
      path: `topic-${i + 1}.md`,
      bytes: 128,
      isDir: false,
      updatedAt: 1_000,
    }));
    api.getMemoryTree = () => ({ status: 200, body: { items: fiftyFiles, totalBytes: fiftyFiles.length * 128 } });

    if (shell === "mobile") {
      vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse"), addEventListener() {}, removeEventListener() {} }));
      window.history.replaceState(null, "", "/#/pm/1/memory");
      api.install();
      installFakeWebSocket();
      render(<App />);
      const group = within(await screen.findByRole("region", { name: "Memory files" }));
      expect(await group.findByText(`${MEMORY_MAX_FILES} max`)).toBeVisible();
      expect(group.getByRole("button", { name: "New" })).toBeDisabled();
      return;
    }

    const { user, nav } = await openProfile(api, snapshot);
    await user.click(within(nav).getByRole("menuitem", { name: /^Memory/ }));
    const memoryGroup = await screen.findByRole("region", { name: "Memory" });
    expect(await within(memoryGroup).findByText("topic-1.md")).toBeInTheDocument();
    const newBtn = within(memoryGroup).getByRole("button", { name: /New/ });
    expect(newBtn).toBeDisabled();
    expect(within(memoryGroup).getAllByRole("button", { name: /^topic-/ })).toHaveLength(MEMORY_MAX_FILES);
    expect(memoryGroup.textContent).not.toContain("·");
  });

  it.each([["its own", undefined], ["a given", (question: DiscardQuestion) => <DiscardConfirmDialog {...question} />]] as const)("does not re-prompt after Discard invokes a nested guard (%s question)", async (_, confirm) => {
    const user = userEvent.setup();
    const committed = vi.fn();

    function NestedGuardedAction() {
      const { guard } = useUnsavedGuard();
      useRegisterUnsaved(true);
      return (
        <button
          type="button"
          onClick={() =>
            guard(() => {
              guard(() => committed());
            })
          }
        >
          Leave
        </button>
      );
    }

    render(
      <UnsavedGuardProvider {...(confirm && { confirm })}>
        <NestedGuardedAction />
      </UnsavedGuardProvider>,
    );

    await user.click(screen.getByRole("button", { name: "Leave" }));
    const dialog = await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
    expect(committed).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: "Discard" }));
    expect(committed).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog", { name: "Discard unsaved changes?" })).toBeNull();
  });

  it.each(["Keep editing", "Discard", "Cancel"])("busy PM keeps main and side drafts separate with %s", async choice => {
    const pm = makePm({ id: 1, name: "小林" });
    const project = makeProject({ id: 10, name: "demo", pmId: 1, conversationId: 1 });
    const snapshot = makeSnapshot({
      pms: [pm],
      projects: [project],
      conversations: [makeConvSnapshot([], { conversation: { id: 1, kind: "pm", pmId: 1, projectId: 10, title: "小林" } })],
      sessions: [makeSession({ sessionId: 10, conversationId: 1, pmId: 1, status: "running", activity: "working" })],
    });
    const api = new FakeApi(snapshot);
    api.getPersona = (pmId) => ({ status: 200, body: makePersonaView({ pmId, text: "- [rule] Keep it clean." }) });
    api.getMemoryTree = () => ({ status: 200, body: { items: [], totalBytes: 0 } });

    const { user } = await openProfile(api, snapshot);
    await user.keyboard("{Escape}");
    const creates = () => api.calls.filter(call => call.method === "POST" && call.path === API_PATHS.pmSideChats(pm.id));
    const chatInput = screen.getByRole("textbox", { name: "Message" });
    await user.type(chatInput, "Main only");
    const image = (name: string) => new File([name], name, { type: "image/png" });
    await user.upload(screen.getByLabelText("Choose files"), image("main.png"));
    await user.click(within(screen.getByRole("region", { name: "小林" })).getByRole("button", { name: "小林" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Memory/ }));
    const memory = await editMemory();
    await user.type(memory, "\n- [[rule] Unsaved edit");
    expect(screen.queryByRole("button", { name: "Move draft to side chat" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Side chat" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Discard" });
    expect(api.uploads).toHaveLength(0);
    expect(creates()).toHaveLength(0);
    await pointerClick(within(dialog).getByRole("button", { name: choice === "Keep editing" ? choice : "Discard" }));
    if (choice === "Keep editing") {
      expect(memory).toHaveValue("- [rule] Keep it clean.\n- [rule] Unsaved edit");
      expect(screen.queryByRole("region", { name: "Side chat" })).toBeNull();
    } else {
      const pane = within(await screen.findByRole("region", { name: "Side chat" }));
      const side = pane.getByRole("textbox");
      expect(side).toHaveValue("");
      await user.type(side, "Side only");
      await user.upload(pane.getByLabelText("Choose files"), image("side.png"));
      expect(side).toHaveValue("Side only");
      expect(pane.getByRole("button", { name: "Remove side.png" })).toBeVisible();
      if (choice === "Discard") {
        await pointerClick(pane.getByRole("button", { name: "Send" }));
        await waitFor(() => expect(creates()).toHaveLength(1));
        expect(api.uploads.map(upload => upload.name)).toEqual(["side.png"]);
        expect(creates()[0]?.body).toEqual({ initialText: "Side only", attachmentIds: ["0000000000000001"], clientId: expect.any(String) });
      } else {
        await pointerClick(screen.getByRole("button", { name: "Close Side chat" }));
      }
    }
    if (choice !== "Discard") {
      expect(api.uploads).toHaveLength(0);
      expect(creates()).toHaveLength(0);
    }
    expect(chatInput).toHaveValue("Main only");
    expect(screen.getByRole("button", { name: "Remove main.png" })).toBeVisible();
  });

  it("guards InfoTab onNavigate in PmWorkPanel when an unsaved editor is active", async () => {
    const user = userEvent.setup();
    const pm = makePm({ id: 1, name: "小林" });
    const snapshot = singlePmSnapshot();
    const api = new FakeApi(snapshot);
    api.getPersona = (pmId) => ({ status: 200, body: makePersonaView({ pmId, text: "- [rule] Keep it clean." }) });
    api.install();
    const openProfileSpy = vi.fn();

    function DirtyPeer() {
      useRegisterUnsaved(true);
      return null;
    }

    const model = {
      state: {
        phase: "ready",
        triggers: [],
        personaRev: {},
        sessions: [],
        conversations: {},
        pending: [],
        pms: [pm],
        projects: [],
        folders: [],
        activeTaskGraphs: [],
        completedWork: {},
        retry: {},
        older: {},
        lookups: {},
        server: serverInfoFor("darwin"),
        router: { commands: [], items: [], settings: {} },
      },
      current: { key: "", status: "online" },
      route: { view: "profile", pmId: 1 },
      navigate: vi.fn(),
      hub: {},
    } as unknown as ShellModel;

    const pins: ShellContent["pins"] = {
      placements: new Map(),
      sidebar: { groups: [], pinned: [], archived: [], sharedNames: new Set() },
      togglePin: vi.fn(), notice: null, dismiss: vi.fn(),
    };
    const content = {
      profile: pm,
      profilePage: null,
      profileEntry: undefined,
      active: null,
      workTab: "active",
      railGraphs: [],
      railWorkers: [],
      railAsks: [],
      keyOf: (id: number) => `local:${id}`,
      openProfile: openProfileSpy,
      openAsk: vi.fn(),
      toggleRail: vi.fn(),
      setWorkTab: vi.fn(),
      openWorkerConversation: vi.fn(),
      ensureWorkers: vi.fn(),
      pins, togglePin: pins.togglePin,
      openManageProviders: vi.fn(),
      openSettingsSection: vi.fn(),
      routerSummary: { onSelect: vi.fn() },
      routerCard: { key: null, open: vi.fn(), shown: vi.fn() },
    } as unknown as ShellContent;

    render(
      <QueryClientProvider client={queryClient}>
        <DeviceScope client={localClient} server={serverInfoFor("darwin")}>
          <ModelCatalogProvider>
            <UnsavedGuardProvider>
              <DirtyPeer />
              <PmWorkPanel
                model={model}
                content={content}
                layout="page"
                onBack={vi.fn()}
                onCloseMobile={vi.fn()}
                onSwitchMobileTab={vi.fn()}
                openFiles={vi.fn()}
              />
            </UnsavedGuardProvider>
          </ModelCatalogProvider>
        </DeviceScope>
      </QueryClientProvider>,
    );

    const memoryRow = await screen.findByRole("button", { name: /^Memory/ });
    await user.click(memoryRow);
    const dialog = await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
    expect(openProfileSpy).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    expect(openProfileSpy).not.toHaveBeenCalled();

    await user.click(memoryRow);
    const dialog2 = await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
    await user.click(within(dialog2).getByRole("button", { name: "Discard" }));
    expect(openProfileSpy).toHaveBeenCalledWith(1, "memory");
  });

  it("guards unsaved Memory edits on mobile Back to Info navigation", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse"), addEventListener() {}, removeEventListener() {} }));
    const snapshot = singlePmSnapshot();
    const api = new FakeApi(snapshot);
    api.getPersona = (pmId) => ({ status: 200, body: makePersonaView({ pmId, text: "- [rule] Mobile rule." }) });
    api.getMemoryTree = () => ({ status: 200, body: { items: [], totalBytes: 0 } });

    window.history.replaceState(null, "", "/#/pm/1/memory");
    api.install();
    installFakeWebSocket();
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    act(() => FakeWebSocket.last.open());

    const memoryBox = await screen.findByRole("textbox", { name: "Memory" });
    const user = userEvent.setup();
    await user.type(memoryBox, "\n- [[rule] Unsaved mobile edit");

    await user.click(screen.getByRole("button", { name: "Back to Info" }));
    const dialog = await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
    expect(window.location.hash).toBe("#/pm/1/memory");
    await user.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    expect(memoryBox).toHaveValue("- [rule] Mobile rule.\n- [rule] Unsaved mobile edit");

    await user.click(screen.getByRole("button", { name: "Back to Info" }));
    const dialog2 = await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
    await user.click(within(dialog2).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(window.location.hash).toBe("#/pm/1"));
  });

  it("guards switching to a newly created PM when Memory has unsaved edits", async () => {
    const snapshot = singlePmSnapshot();
    const api = new FakeApi(snapshot);
    api.getPersona = (pmId) => ({ status: 200, body: makePersonaView({ pmId, text: "- [rule] Keep it clean." }) });
    api.getMemoryTree = () => ({ status: 200, body: { items: [], totalBytes: 0 } });

    const { user, nav } = await openProfile(api, snapshot);
    await user.click(within(nav).getByRole("menuitem", { name: /^Memory/ }));
    const memoryBox = await editMemory();
    await user.type(memoryBox, "\n- [[rule] Unsaved edit");

    await user.click(screen.getByRole("button", { name: /^New project manager on / }));
    const newPmDialog = await screen.findByRole("dialog", { name: "New project manager" });
    await user.type(within(newPmDialog).getByLabelText("Name"), "新项目");
    await user.click(within(newPmDialog).getByRole("button", { name: "Create" }));

    const discardDialog = await screen.findByRole("alertdialog", { name: "Discard" });
    expect(window.location.hash).toBe("#/pm/1/memory");
    await pointerClick(within(discardDialog).getByRole("button", { name: "Keep editing" }));
    expect(window.location.hash).toBe("#/pm/1/memory");
    expect(memoryBox).toHaveValue("- [rule] Keep it clean.\n- [rule] Unsaved edit");
  });
});
