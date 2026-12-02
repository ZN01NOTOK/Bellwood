import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import {
  MEMORY_MAX_FILES,
  utf8Bytes,
  type MemoryFileDetail,
  type MemoryTreeItem,
  type MemoryTreeResponse,
  type StateSnapshot,
} from "../shared/index.ts";
import { App } from "./App.tsx";
import {
  FakeApi,
  FakeWebSocket,
  installFakeWebSocket,
  makeConvSnapshot,
  makePersonaView,
  makePm,
  makeSession,
  makeSnapshot,
  openFirstConversation,
} from "./test-utils.ts";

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
  openFirstConversation(snapshot);
  api.install();
  installFakeWebSocket();
  render(<App />);
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  act(() => FakeWebSocket.last.open());
  await user.click(await screen.findByRole("button", { name: "View 小林's profile" }));
  const page = await screen.findByRole("complementary", { name: "小林's settings" });
  const nav = await within(page).findByRole("navigation", { name: "Project manager settings pages" });
  return { user, page, nav };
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

    const { user, page, nav } = await openProfile(api, snapshot);

    const memoryRow = within(nav).getByRole("button", { name: /^Memory(?:,|$)/ });
    const historyRow = within(nav).getByRole("button", { name: /^History/ });
    expect(within(nav).queryByRole("button", { name: /^Memory files/ })).toBeNull();
    expect(memoryRow.compareDocumentPosition(historyRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(api.callsTo("GET", /\/api\/memory\/pm:1\/files$/)).toHaveLength(0);

    await user.click(memoryRow);
    const memoryGroup = await within(page).findByRole("region", { name: "Memory files" });
    expect(await within(memoryGroup).findByText("architecture.md")).toBeInTheDocument();
    expect(api.callsTo("GET", /\/api\/memory\/pm:1\/files$/)).toHaveLength(1);
    expect(memoryGroup.textContent).not.toContain("·");
    expect(memoryGroup.textContent).not.toMatch(/\/\s*50|1\s*MB/);

    await user.click(within(memoryGroup).getByRole("button", { name: "Edit architecture.md" }));
    const editor = await within(memoryGroup).findByRole("textbox", { name: "architecture.md content" });
    expect(editor).toHaveValue("# Architecture\nLayered daemon + web");
    expect(api.callsTo("GET", /\/api\/memory\/pm:1\/files\/architecture\.md$/)).toHaveLength(1);

    await user.clear(editor);
    await user.type(editor, "# Updated architecture");
    await user.click(within(memoryGroup).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.callsTo("PUT", /\/api\/memory\/pm:1\/files\/architecture\.md$/)).toHaveLength(1));
    expect(store.get("architecture.md")?.content).toBe("# Updated architecture");

    await user.click(within(memoryGroup).getByRole("button", { name: "New" }));
    const pathInput = within(memoryGroup).getByLabelText("File path");
    await user.type(pathInput, "../escape.md");
    expect(within(memoryGroup).getByRole("alert")).toBeInTheDocument();
    expect(within(memoryGroup).getByRole("button", { name: "Save" })).toBeDisabled();

    await user.clear(pathInput);
    await user.type(pathInput, "MEMORY.md");
    expect(within(memoryGroup).getByRole("alert")).toHaveTextContent(/MEMORY\.md/i);
    expect(within(memoryGroup).getByRole("button", { name: "Save" })).toBeDisabled();

    await user.clear(pathInput);
    await user.type(pathInput, "notes/conventions.md");
    const contentInput = within(memoryGroup).getByRole("textbox", { name: "Content" });
    await user.type(contentInput, "# Conventions\nUse strict TypeScript");
    await user.click(within(memoryGroup).getByRole("button", { name: "Save" }));
    expect(await within(memoryGroup).findByText("conventions.md")).toBeInTheDocument();
    expect(store.get("notes/conventions.md")?.content).toBe("# Conventions\nUse strict TypeScript");

    await user.click(within(memoryGroup).getByRole("button", { name: "Delete architecture.md" }));
    expect(within(memoryGroup).getByText(/Referenced by MEMORY\.md/)).toBeInTheDocument();
    expect(within(memoryGroup).getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    await user.click(within(memoryGroup).getByRole("button", { name: "Delete file" }));
    await waitFor(() => expect(within(memoryGroup).queryByText("architecture.md")).not.toBeInTheDocument());
    expect(store.has("architecture.md")).toBe(false);
  });

  it("prompts before discarding unsaved Memory edits on Back and Close work panel", async () => {
    const snapshot = singlePmSnapshot();
    const api = new FakeApi(snapshot);
    api.getPersona = (pmId) => ({ status: 200, body: makePersonaView({ pmId, text: "- [rule] Keep it clean." }) });
    api.getMemoryTree = () => ({ status: 200, body: { items: [], totalBytes: 0 } });

    const { user, page, nav } = await openProfile(api, snapshot);
    await user.click(within(nav).getByRole("button", { name: /^Memory(?:,|$)/ }));
    const box = await within(page).findByRole("textbox", { name: "Memory" });
    await user.type(box, "\n- [[rule] Unsaved edit");

    await user.click(within(page).getByRole("button", { name: "Back to Info" }));
    const backDialog = await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
    await user.click(within(backDialog).getByRole("button", { name: "Keep editing" }));
    expect(within(page).getByRole("textbox", { name: "Memory" })).toHaveValue("- [rule] Keep it clean.\n- [rule] Unsaved edit");

    await user.click(within(page).getByRole("button", { name: "Close work panel" }));
    const closeDialog = await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
    await user.click(within(closeDialog).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Memory" })).not.toBeInTheDocument());
  });

  it("shows soft cap warning and disables New at 50 memory files", async () => {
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

    const { user, page, nav } = await openProfile(api, snapshot);
    await user.click(within(nav).getByRole("button", { name: /^Memory(?:,|$)/ }));
    const memoryGroup = await within(page).findByRole("region", { name: "Memory files" });
    expect(await within(memoryGroup).findByText("topic-1.md")).toBeInTheDocument();
    const newBtn = within(memoryGroup).getByRole("button", { name: /New/ });
    expect(newBtn).toBeDisabled();
    expect(within(memoryGroup).getByText(`${MEMORY_MAX_FILES} max`)).toBeInTheDocument();
    expect(memoryGroup.textContent).not.toContain("·");
  });
});
