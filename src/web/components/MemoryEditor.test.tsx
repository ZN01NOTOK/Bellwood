import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { StrictMode, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  MAX_PERSONA_BYTES,
  MEMORY_RESIDENT_MAX_BYTES,
  parseLocalDay,
  serverInfoFor,
  type MemoryFileDetail,
  type MemoryOwner,
  type MemoryTreeItem,
} from "../../shared/index.ts";
import { createClient, type HubClient } from "../client.ts";
import { DeviceScope } from "../device-scope.tsx";
import {
  MEMORY_PLACEHOLDER,
  formatWebMemoryFinding,
  memoryAuditViewOf,
  memoryMeterOf,
  memoryTreeNodesOf,
} from "../memory-model.ts";
import { MemoryEditor, type MemoryEditorProps } from "./MemoryEditor.tsx";

const TEST_SERVER = serverInfoFor("darwin");

const TODAY = parseLocalDay("2026-06-15")!;
const PM_OWNER: MemoryOwner = { kind: "pm", pmId: 1 };

function makeEditorClient(overrides: Partial<HubClient> = {}): HubClient {
  return {
    ...createClient(null),
    fetchMemoryTree: vi.fn().mockResolvedValue({ items: [], totalBytes: 0 }),
    fetchMemoryFile: vi.fn().mockResolvedValue({
      path: "notes/a/b.md",
      content: "# Detail",
      bytes: 8,
      updatedAt: 1_000,
    } satisfies MemoryFileDetail),
    putMemoryFile: vi.fn().mockImplementation(async (_owner, path: string, body: { content: string }) => {
      const bytes = new TextEncoder().encode(body.content).length;
      return {
        file: { path, content: body.content, bytes, updatedAt: 2_000 },
        totalBytes: bytes,
      };
    }),
    deleteMemoryFile: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function renderEditor(
  overrides: Partial<MemoryEditorProps> = {},
  clientOverrides: Partial<HubClient> = {},
) {
  const client = makeEditorClient(clientOverrides);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const props: MemoryEditorProps = {
    owner: PM_OWNER,
    savedText: "",
    syncKey: "1:0",
    readOnly: false,
    saving: false,
    onSave: vi.fn(),
    today: TODAY,
    ...overrides,
  };
  const wrap = (next: MemoryEditorProps) => (
    <QueryClientProvider client={qc}>
      <DeviceScope client={client} server={TEST_SERVER}>
        <MemoryEditor {...next} />
      </DeviceScope>
    </QueryClientProvider>
  );
  const rendered = render(wrap(props));
  return {
    client,
    props,
    ...rendered,
    rerenderEditor: (next: Partial<MemoryEditorProps>) => rendered.rerender(wrap({ ...props, ...next })),
  };
}

describe("MemoryEditor", () => {
  it("renders the resident budget meter and transitions tones across normal, >= 80%, and over budget", async () => {
    const nearText = `- [rule] ${"a".repeat(Math.ceil(MEMORY_RESIDENT_MAX_BYTES * 0.82))}`;
    const { rerenderEditor } = renderEditor({ savedText: "- [rule] Keep replies short." });
    const bar = screen.getByRole("progressbar", { name: "Resident memory usage" });
    expect(bar).toHaveAttribute("aria-valuetext", "28 B of 8 KB");
    expect(screen.getByText("28 B of 8 KB")).toHaveClass("text-muted-foreground");

    rerenderEditor({ savedText: nearText, syncKey: "1:1" });
    expect(screen.getByText(/6\.6 KB of 8 KB|6\.7 KB of 8 KB/)).toHaveClass("text-warn-foreground");

    const overText = Array.from({ length: 50 }, (_, i) => `- [rule] Rule ${i}: ${"x".repeat(160)}`).join("\n");
    rerenderEditor({ savedText: overText, syncKey: "1:2" });
    expect(screen.getByText(/of 8 KB/)).toHaveClass("text-danger");
    expect(screen.getByRole("list", { name: "Memory findings" })).toHaveTextContent(/exceeds the 8 KB limit/);
  });

  it("saves compliant edits immediately without asking for confirmation", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    renderEditor({ savedText: "- [rule] Old rule", onSave });

    const box = screen.getByRole("textbox", { name: "Memory" });
    await user.clear(box);
    await user.type(box, "- [[rule] New concise rule");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith("- [rule] New concise rule");
    expect(screen.queryByRole("button", { name: "Save anyway" })).toBeNull();
  });

  it("shows live audit findings and requires one inline confirmation before saving non-compliant text", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    renderEditor({ savedText: "- [rule] Keep it short", onSave });

    const box = screen.getByRole("textbox", { name: "Memory" });
    await user.type(box, "\n\nLoose paragraph outside an entry");

    const findingsList = screen.getByRole("list", { name: "Memory findings" });
    expect(findingsList).toHaveTextContent("Line 3: start with - [rule], - [index], or - [until YYYY-MM-DD]");
    expect(findingsList.textContent).not.toContain("shorten headings");
    expect(findingsList.textContent).not.toContain("--reason");
    expect(findingsList.textContent).not.toContain("legacy mapping");

    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText(/1 blocking issue stops agent writes until fixed/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Save anyway" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Save" }));
    await user.click(screen.getByRole("button", { name: "Save anyway" }));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith("- [rule] Keep it short\n\nLoose paragraph outside an entry");
  });

  it("disables Save above the 32 KB hard ceiling and disables editing when readOnly", () => {
    const overHardCap = "a".repeat(MAX_PERSONA_BYTES + 16);
    const { rerenderEditor } = renderEditor({ savedText: "- [rule] ok" });
    expect(screen.getByRole("textbox", { name: "Memory" })).toBeEnabled();

    rerenderEditor({ savedText: overHardCap, syncKey: "1:1" });
    expect(screen.getByRole("alert")).toHaveTextContent("Memory is too long");

    rerenderEditor({ savedText: "- [rule] archived", syncKey: "1:2", readOnly: true });
    expect(screen.getByRole("textbox", { name: "Memory" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "New" })).toBeNull();
  });

  it("hides redundant indexed chips on clean files, shows not indexed on unindexed files, and clears it once indexed", async () => {
    const user = userEvent.setup();
    const items: MemoryTreeItem[] = [
      { path: "notes", bytes: 0, isDir: true, updatedAt: 1_000 },
      { path: "notes/a", bytes: 0, isDir: true, updatedAt: 1_000 },
      { path: "notes/a/b.md", bytes: 240, isDir: false, updatedAt: 1_000 },
    ];
    renderEditor(
      { savedText: "- [rule] Keep notes organized." },
      { fetchMemoryTree: vi.fn().mockResolvedValue({ items, totalBytes: 240 }) },
    );

    const filesRegion = screen.getByRole("region", { name: "Memory files" });
    expect(await within(filesRegion).findByText("notes")).toBeInTheDocument();
    expect(within(filesRegion).getByText("a")).toBeInTheDocument();
    expect(within(filesRegion).getByText("b.md")).toBeInTheDocument();
    expect(within(filesRegion).getByText("not indexed")).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Memory findings" })).toHaveTextContent("notes/a/b.md is not indexed");

    const box = screen.getByRole("textbox", { name: "Memory" });
    await user.type(box, "\n- [[index] Read notes/a/b.md only when updating nested notes (skip for routine edits).");

    await waitFor(() => expect(within(filesRegion).queryByText("not indexed")).toBeNull());
    expect(within(filesRegion).queryByText("indexed")).toBeNull();
    expect(screen.queryByRole("list", { name: "Memory findings" })).toBeNull();
  });

  it("separates blocking and warning counts, avoids CLI jargon, and jumps to the line when clicking a finding", async () => {
    const user = userEvent.setup();
    const longRule = `- [rule] ${"very long rule detail ".repeat(20)}`;
    const resident = [
      "# Memory",
      "- [rule] Keep replies concise.",
      "- Missing tag line",
      longRule,
    ].join("\n");
    const items: MemoryTreeItem[] = [{ path: "notes/orphan.md", bytes: 120, isDir: false, updatedAt: 1_000 }];
    renderEditor(
      { savedText: resident },
      { fetchMemoryTree: vi.fn().mockResolvedValue({ items, totalBytes: 120 }) },
    );

    expect(await screen.findByText("2 blocking")).toBeInTheDocument();
    expect(screen.getByText("1 warning")).toBeInTheDocument();
    const findingsList = screen.getByRole("list", { name: "Memory findings" });
    expect(findingsList.textContent).not.toContain("--reason");
    expect(findingsList.textContent).not.toContain("legacy mapping");

    const line3Btn = within(findingsList).getByRole("button", { name: /Line 3:/ });
    await user.click(line3Btn);
    const box = screen.getByRole("textbox", { name: "Memory" }) as HTMLTextAreaElement;
    expect(document.activeElement).toBe(box);
    expect(box.value.slice(box.selectionStart, box.selectionEnd)).toBe("- Missing tag line");
  });

  it("supports Discard, inline Saved + Undo feedback, and Cmd/Ctrl+S on resident memory", async () => {
    const user = userEvent.setup();
    let saved = "- [rule] Initial rule";
    const onSave = vi.fn();
    const onUndo = vi.fn();
    const { rerenderEditor } = renderEditor({
      savedText: saved,
      syncKey: "1:0",
      onSave,
      canUndo: true,
      onUndo,
    });

    const box = screen.getByRole("textbox", { name: "Memory" });
    expect(box).toHaveClass("border-border-strong");
    expect(box).not.toHaveClass("info-field");

    await user.type(box, " extra");
    await user.click(screen.getByRole("button", { name: "Discard" }));
    const keepDialog = await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
    await user.click(within(keepDialog).getByRole("button", { name: "Keep editing" }));
    expect(box).toHaveValue("- [rule] Initial rule extra");
    expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Discard" }));
    const discardDialog = await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
    await user.click(within(discardDialog).getByRole("button", { name: "Discard" }));
    expect(box).toHaveValue("- [rule] Initial rule");
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();

    await user.type(box, " v2");
    await user.keyboard("{Control>}s{/Control}");
    expect(onSave).toHaveBeenCalledWith("- [rule] Initial rule v2");

    saved = "- [rule] Initial rule v2";
    rerenderEditor({ savedText: saved, syncKey: "1:1", saving: false, onSave, canUndo: true, onUndo });
    expect(screen.getByRole("status")).toHaveTextContent("Saved");
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(onUndo).toHaveBeenCalledTimes(1);

    rerenderEditor({ savedText: "- [rule] Initial rule", syncKey: "1:2", undoing: false, onSave, canUndo: false, onUndo });
    expect(screen.getByRole("status")).toHaveTextContent("Undone");
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("blocks duplicate New paths with Open file shortcut, sends createOnly: true, enforces single delete confirm, and warns on indexed deletes", async () => {
    const user = userEvent.setup();
    const items: MemoryTreeItem[] = [
      { path: "notes", bytes: 0, isDir: true, updatedAt: 1_000 },
      { path: "notes/guide.md", bytes: 128, isDir: false, updatedAt: 1_000 },
      { path: "notes/orphan.md", bytes: 64, isDir: false, updatedAt: 1_000 },
    ];
    const putMemoryFile = vi.fn().mockResolvedValue({
      file: { path: "notes/fresh.md", content: "# Fresh", bytes: 7, updatedAt: 2_000 },
      totalBytes: 199,
    });
    const fetchMemoryFile = vi.fn().mockImplementation(async (_owner, path: string) => ({
      path,
      content: `# ${path}`,
      bytes: path.length + 2,
      updatedAt: 1_000,
    }));
    renderEditor(
      { savedText: "- [index] notes/guide.md: main guide" },
      {
        fetchMemoryTree: vi.fn().mockResolvedValue({ items, totalBytes: 192 }),
        fetchMemoryFile,
        putMemoryFile,
      },
    );

    const filesRegion = screen.getByRole("region", { name: "Memory files" });
    await within(filesRegion).findByText("guide.md");

    await user.click(within(filesRegion).getByRole("button", { name: "Delete notes/guide.md" }));
    expect(within(filesRegion).getByText("Referenced by Memory. Deleting breaks that [index] link.")).toBeInTheDocument();
    expect(filesRegion.textContent).not.toContain("MEMORY.md");
    expect(within(filesRegion).getAllByRole("button", { name: "Delete file" })).toHaveLength(1);

    await user.click(within(filesRegion).getByRole("button", { name: "Delete notes/orphan.md" }));
    expect(within(filesRegion).queryByText(/Referenced by Memory/)).toBeNull();
    expect(within(filesRegion).getAllByRole("button", { name: "Delete file" })).toHaveLength(1);
    await user.click(within(filesRegion).getByRole("button", { name: "Cancel" }));

    await user.click(within(filesRegion).getByRole("button", { name: "New" }));
    const contentBox = within(filesRegion).getByRole("textbox", { name: "Content" });
    expect(contentBox).toHaveClass("border-border-strong");
    expect(contentBox).not.toHaveClass("info-field");

    const pathInput = within(filesRegion).getByLabelText("File path");
    await user.type(pathInput, "notes/guide.md");
    expect(within(filesRegion).getByRole("alert")).toHaveTextContent("File already exists");
    expect(within(filesRegion).getByRole("button", { name: "Save" })).toBeDisabled();

    await user.click(within(filesRegion).getByRole("button", { name: "Open file" }));
    expect(await within(filesRegion).findByRole("textbox", { name: "notes/guide.md content" })).toHaveValue("# notes/guide.md");

    const guideEditor = within(filesRegion).getByRole("textbox", { name: "notes/guide.md content" });
    await user.type(guideEditor, "\nunsaved line");
    await user.click(within(filesRegion).getByRole("button", { name: "Edit notes/orphan.md" }));
    const dialog = await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
    await user.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    expect(within(filesRegion).getByRole("textbox", { name: "notes/guide.md content" })).toHaveValue("# notes/guide.md\nunsaved line");

    await user.click(within(filesRegion).getByRole("button", { name: "Edit notes/orphan.md" }));
    const dialog2 = await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
    await user.click(within(dialog2).getByRole("button", { name: "Discard" }));
    expect(await within(filesRegion).findByRole("textbox", { name: "notes/orphan.md content" })).toHaveValue("# notes/orphan.md");
    await user.click(within(filesRegion).getByRole("button", { name: "Cancel" }));

    await user.click(within(filesRegion).getByRole("button", { name: "New" }));
    await user.type(within(filesRegion).getByLabelText("File path"), "notes/fresh.md");
    await user.type(within(filesRegion).getByRole("textbox", { name: "Content" }), "# Fresh");
    await user.click(within(filesRegion).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(putMemoryFile).toHaveBeenCalledWith(PM_OWNER, "notes/fresh.md", { content: "# Fresh", createOnly: true }));
    expect(await within(filesRegion).findByRole("status")).toHaveTextContent("Saved notes/fresh.md");
  });

  it("keeps selector references stable across unchanged inputs", () => {
    const items: MemoryTreeItem[] = [
      { path: "notes/a/b.md", bytes: 120, isDir: false, updatedAt: 1_000 },
      { path: "topic.md", bytes: 64, isDir: false, updatedAt: 1_000 },
    ];
    const resident = "- [rule] Keep it tight.\n- [index] topic.md: summary";
    const rowsA = memoryTreeNodesOf(items, resident);
    const rowsB = memoryTreeNodesOf(items, `${resident}\n- [rule] Unrelated edit.`);
    expect(rowsB).toBe(rowsA);

    const auditA = memoryAuditViewOf("pm", resident, items, TODAY);
    const auditB = memoryAuditViewOf("pm", resident, items, TODAY);
    expect(auditB).toBe(auditA);
    expect(memoryMeterOf(4_506).label).toBe("4.4 KB of 8 KB");
  });

  it("stacks inline delete confirmation above right-aligned buttons with anywhere-wrap for long filenames and indexed warnings, and wraps long collision errors", async () => {
    const user = userEvent.setup();
    const longName = "very_long_architecture_migration_checklist_without_spaces_v2.md";
    const longPath = `notes/${longName}`;
    const items: MemoryTreeItem[] = [
      { path: "guides", bytes: 0, isDir: true, updatedAt: 1_000 },
      { path: "guides/release.md", bytes: 48, isDir: false, updatedAt: 1_000 },
      { path: "notes", bytes: 0, isDir: true, updatedAt: 1_000 },
      { path: longPath, bytes: 21, isDir: false, updatedAt: 1_000 },
    ];
    renderEditor(
      { savedText: "- [index] guides/release.md: release checklist" },
      { fetchMemoryTree: vi.fn().mockResolvedValue({ items, totalBytes: 69 }) },
    );

    const filesRegion = screen.getByRole("region", { name: "Memory files" });
    await within(filesRegion).findByText(longName);

    await user.click(within(filesRegion).getByRole("button", { name: `Delete ${longPath}` }));
    const deleteFileBtn = within(filesRegion).getByRole("button", { name: "Delete file" });
    const actionsRow = deleteFileBtn.parentElement!;
    const confirmBox = actionsRow.parentElement!;
    const confirmCopy = confirmBox.firstElementChild!;
    expect(confirmBox).toHaveClass("grid", "grid-cols-1");
    expect(confirmCopy).toHaveClass("break-words", "[overflow-wrap:anywhere]");
    expect(confirmCopy).not.toHaveClass("flex-1");
    expect(confirmCopy).toHaveTextContent(`Delete ${longName}?`);
    expect(actionsRow).toHaveClass("justify-end");

    await user.click(within(filesRegion).getByRole("button", { name: "Delete guides/release.md" }));
    const indexedDeleteBtn = within(filesRegion).getByRole("button", { name: "Delete file" });
    const indexedBox = indexedDeleteBtn.parentElement!.parentElement!;
    const indexedCopy = indexedBox.firstElementChild!;
    expect(indexedBox).toHaveClass("grid", "grid-cols-1");
    expect(indexedCopy).toHaveClass("text-danger", "break-words", "[overflow-wrap:anywhere]");
    expect(indexedCopy).not.toHaveClass("flex-1");
    expect(indexedCopy).toHaveTextContent("Referenced by Memory. Deleting breaks that [index] link.");
    expect(indexedCopy.textContent).not.toContain("MEMORY.md");

    await user.click(within(filesRegion).getByRole("button", { name: "New" }));
    await user.type(within(filesRegion).getByLabelText("File path"), `${longPath}/child.md`);
    const collisionAlert = within(filesRegion).getByRole("alert");
    expect(collisionAlert).toHaveTextContent(`A file already exists at ${longPath}`);
    expect(collisionAlert).toHaveClass("[overflow-wrap:anywhere]");
    expect(collisionAlert.parentElement).toHaveClass("min-w-0", "basis-full");
  });

  it("preserves Saved and Undone feedback under React.StrictMode double-rendering", async () => {
    const user = userEvent.setup();
    const client = makeEditorClient();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onSave = vi.fn();
    const onUndo = vi.fn();
    const baseProps: MemoryEditorProps = {
      owner: PM_OWNER,
      savedText: "- [rule] Original",
      syncKey: "1:0",
      readOnly: false,
      saving: false,
      onSave,
      canUndo: true,
      undoing: false,
      onUndo,
      today: TODAY,
    };
    const wrap = (next: MemoryEditorProps) => (
      <StrictMode>
        <QueryClientProvider client={qc}>
          <DeviceScope client={client} server={TEST_SERVER}>
            <MemoryEditor {...next} />
          </DeviceScope>
        </QueryClientProvider>
      </StrictMode>
    );
    const { rerender } = render(wrap(baseProps));
    const box = screen.getByRole("textbox", { name: "Memory" });
    await user.type(box, " edited");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenCalledWith("- [rule] Original edited");

    rerender(wrap({ ...baseProps, savedText: "- [rule] Original edited", syncKey: "1:1" }));
    expect(screen.getByRole("status")).toHaveTextContent("Saved");

    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(onUndo).toHaveBeenCalledTimes(1);

    rerender(wrap({ ...baseProps, savedText: "- [rule] Original", syncKey: "1:2", canUndo: false }));
    expect(screen.getByRole("status")).toHaveTextContent("Undone");

    await user.type(box, " fail");
    await user.click(screen.getByRole("button", { name: "Save" }));
    rerender(wrap({ ...baseProps, savedText: "- [rule] Original", syncKey: "1:2", saving: true }));
    rerender(wrap({ ...baseProps, savedText: "- [rule] Original", syncKey: "1:2", saving: false, saveError: "Save failed" }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("Save failed");

    rerender(wrap({ ...baseProps, owner: { kind: "pm", pmId: 2 }, savedText: "- [rule] Second PM", syncKey: "2:0", saving: false }));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("splits loose_text findings between over-60-B headings and plain stray text inside the loose_text group", () => {
    const longHeading = `## ${"Very long section heading ".repeat(3).trim()}`;
    const longPlain = "Remember to double-check webhook signing secret after every key rotation.";
    const longRule = `- [rule] ${"very long rule detail ".repeat(20)}`;
    const resident = [
      longHeading,
      longRule,
      "- [until 2026-01-01] Expired rule",
      "",
      longPlain,
      "- [todo] Untagged rule",
    ].join("\n");

    const view = memoryAuditViewOf("pm", resident, null, TODAY);
    expect(view.groups.map((g) => g.kind)).toEqual(["loose_text", "entry_too_long", "entry_untagged", "until_expired"]);
    const looseGroup = view.groups[0]!;
    expect(looseGroup.expandable).toBe(true);
    expect(looseGroup.count).toBe(2);
    expect(looseGroup.items.map((item) => item.line)).toEqual([1, 5]);
    expect(looseGroup.items[0]!.label).toMatch(/^Line 1: heading \d+ B \(limit 60 B\)$/);
    expect(looseGroup.items[1]!.label).toBe("Line 5: text outside an entry");
    expect(formatWebMemoryFinding({ kind: "loose_text", line: 1, bytes: 37 }, "Production database is PostgreSQL 16.")).toBe(
      "Line 1: start with - [rule], - [index], or - [until YYYY-MM-DD]",
    );
  });

  it("folds categories with 2+ findings by default, expands with scrollable details and line jumps, resets on owner switch, and groups initialFindings without flat flash", async () => {
    const user = userEvent.setup();
    const lines = [
      ...Array.from({ length: 120 }, (_, i) => `- untagged entry ${i + 1}`),
      ...Array.from({ length: 40 }, (_, i) => `- [rule] long entry ${i + 1}: ${"detail ".repeat(60)}`),
      "",
      "Loose line one",
      "",
      "Loose line two",
    ];
    const resident = lines.join("\n");
    const treeItems: MemoryTreeItem[] = Array.from({ length: 40 }, (_, i) => ({
      path: `notes/unindexed-${i + 1}.md`,
      bytes: 128,
      isDir: false,
      updatedAt: 1_000,
    }));
    const initialTreeFindings = treeItems.map((item) => ({ kind: "file_not_indexed" as const, path: item.path }));

    let resolveTree!: (res: { items: MemoryTreeItem[]; totalBytes: number }) => void;
    const pendingTree = new Promise<{ items: MemoryTreeItem[]; totalBytes: number }>((resolve) => {
      resolveTree = resolve;
    });

    const { rerenderEditor } = renderEditor(
      { savedText: resident, initialFindings: initialTreeFindings },
      { fetchMemoryTree: vi.fn().mockReturnValue(pendingTree) },
    );

    expect(screen.getByText("163 blocking")).toBeInTheDocument();
    expect(screen.getByText("40 warnings")).toBeInTheDocument();
    const findingsList = screen.getByRole("list", { name: "Memory findings" });
    const triggers = within(findingsList).getAllByRole("button", { expanded: false });
    expect(triggers.map((btn) => btn.textContent)).toEqual([
      "Text outside entries2",
      "Entries over 400 B40",
      "Missing leading tags120",
      "Unindexed memory files40",
    ]);
    expect(within(findingsList).queryByText("notes/unindexed-1.md")).toBeNull();
    expect(within(findingsList).queryByText("Line 1")).toBeNull();

    resolveTree({ items: treeItems, totalBytes: treeItems.length * 128 });
    await waitFor(() => expect(within(screen.getByRole("region", { name: "Memory files" })).getByText("unindexed-1.md")).toBeInTheDocument());

    const untaggedTrigger = within(findingsList).getByRole("button", { name: /Missing leading tags/ });
    expect(untaggedTrigger).toHaveAttribute("aria-expanded", "false");
    await user.click(untaggedTrigger);
    expect(untaggedTrigger).toHaveAttribute("aria-expanded", "true");

    expect(within(findingsList).getByText("Start each entry with [rule], [index], or [until YYYY-MM-DD].")).toBeInTheDocument();
    const detailList = within(findingsList).getByRole("list", { name: "Missing leading tags" });
    expect(detailList).toHaveClass("max-h-48", "overflow-y-auto");
    const line2Btn = within(detailList).getByRole("button", { name: "Line 2" });
    await user.click(line2Btn);
    const box = screen.getByRole("textbox", { name: "Memory" }) as HTMLTextAreaElement;
    expect(document.activeElement).toBe(box);
    expect(box.value.slice(box.selectionStart, box.selectionEnd)).toBe("- untagged entry 2");

    await user.type(box, "\n- extra untagged");
    expect(within(findingsList).getByRole("button", { name: /Missing leading tags/ })).toHaveAttribute("aria-expanded", "true");
    await user.click(within(findingsList).getByRole("button", { name: /Text outside entries/ }));
    expect(within(findingsList).getByRole("button", { name: /Text outside entries/ })).toHaveAttribute("aria-expanded", "true");

    rerenderEditor({
      owner: { kind: "role", roleId: 9 },
      savedText: "- first untagged\n- second untagged",
      syncKey: "role:9:1",
      initialFindings: [],
    });
    const resetTrigger = within(screen.getByRole("list", { name: "Memory findings" })).getByRole("button", {
      name: /Missing leading tags/,
    });
    expect(resetTrigger).toHaveAttribute("aria-expanded", "false");
  });

  it("resets an expanded category when editing or sync clears it to zero while preserving other active expanded categories", async () => {
    const user = userEvent.setup();
    const initial = ["- untagged one", "- untagged two", "", "Loose one", "", "Loose two"].join("\n");
    const { rerenderEditor } = renderEditor({ savedText: initial, syncKey: "1:0" });

    const findingsList = screen.getByRole("list", { name: "Memory findings" });
    await user.click(within(findingsList).getByRole("button", { name: /Missing leading tags/ }));
    await user.click(within(findingsList).getByRole("button", { name: /Text outside entries/ }));
    expect(within(findingsList).getByRole("button", { name: /Missing leading tags/ })).toHaveAttribute("aria-expanded", "true");
    expect(within(findingsList).getByRole("button", { name: /Text outside entries/ })).toHaveAttribute("aria-expanded", "true");

    const box = screen.getByRole("textbox", { name: "Memory" });
    fireEvent.change(box, { target: { value: "Loose one\n\nLoose two" } });
    const afterClearList = screen.getByRole("list", { name: "Memory findings" });
    expect(within(afterClearList).queryByRole("button", { name: /Missing leading tags/ })).toBeNull();
    expect(within(afterClearList).getByRole("button", { name: /Text outside entries/ })).toHaveAttribute("aria-expanded", "true");

    await user.type(box, "\n- untagged again 1\n- untagged again 2");
    const afterReappearList = screen.getByRole("list", { name: "Memory findings" });
    expect(within(afterReappearList).getByRole("button", { name: /Missing leading tags/ })).toHaveAttribute("aria-expanded", "false");
    expect(within(afterReappearList).getByRole("button", { name: /Text outside entries/ })).toHaveAttribute("aria-expanded", "true");

    rerenderEditor({ savedText: "- [rule] Clean after sync", syncKey: "1:1" });
    expect(screen.queryByRole("list", { name: "Memory findings" })).toBeNull();

    rerenderEditor({ savedText: "Loose one\n\nLoose two", syncKey: "1:2" });
    expect(within(screen.getByRole("list", { name: "Memory findings" })).getByRole("button", { name: /Text outside entries/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("resets an expanded category when Discard clears it to zero", async () => {
    const user = userEvent.setup();
    renderEditor({ savedText: "- [rule] Keep replies short.", syncKey: "1:0" });

    const box = screen.getByRole("textbox", { name: "Memory" });
    await user.type(box, "\n- untagged draft 1\n- untagged draft 2");
    const findingsList = screen.getByRole("list", { name: "Memory findings" });
    await user.click(within(findingsList).getByRole("button", { name: /Missing leading tags/ }));
    expect(within(findingsList).getByRole("button", { name: /Missing leading tags/ })).toHaveAttribute("aria-expanded", "true");

    await user.click(screen.getByRole("button", { name: "Discard" }));
    const dialog = await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
    await user.click(within(dialog).getByRole("button", { name: "Discard" }));
    expect(screen.queryByRole("list", { name: "Memory findings" })).toBeNull();

    await user.type(box, "\n- untagged draft 1\n- untagged draft 2");
    expect(within(screen.getByRole("list", { name: "Memory findings" })).getByRole("button", { name: /Missing leading tags/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("keeps expanded tree categories while treeData loads, then resets them once file deletes or index edits clear the category", async () => {
    const user = userEvent.setup();
    const initialItems: MemoryTreeItem[] = [
      { path: "notes/a.md", bytes: 60, isDir: false, updatedAt: 1_000 },
      { path: "notes/b.md", bytes: 60, isDir: false, updatedAt: 1_000 },
    ];
    const reloadedItems: MemoryTreeItem[] = [
      { path: "notes/c.md", bytes: 60, isDir: false, updatedAt: 2_000 },
      { path: "notes/d.md", bytes: 60, isDir: false, updatedAt: 2_000 },
    ];
    let resolveInitialTree!: (res: { items: MemoryTreeItem[]; totalBytes: number }) => void;
    const pendingTree = new Promise<{ items: MemoryTreeItem[]; totalBytes: number }>((resolve) => {
      resolveInitialTree = resolve;
    });
    const fetchMemoryTree = vi
      .fn()
      .mockReturnValueOnce(pendingTree)
      .mockResolvedValue({ items: reloadedItems, totalBytes: 120 });

    const { rerenderEditor } = renderEditor(
      {
        savedText: "- [rule] Keep notes concise.",
        rev: 1,
        initialFindings: [
          { kind: "file_not_indexed", path: "notes/a.md" },
          { kind: "file_not_indexed", path: "notes/b.md" },
        ],
      },
      { fetchMemoryTree },
    );

    const findingsList = screen.getByRole("list", { name: "Memory findings" });
    await user.click(within(findingsList).getByRole("button", { name: /Unindexed memory files/ }));
    expect(within(findingsList).getByRole("button", { name: /Unindexed memory files/ })).toHaveAttribute("aria-expanded", "true");

    const box = screen.getByRole("textbox", { name: "Memory" });
    await user.type(box, "\n- [[rule] Local draft before tree arrives");
    expect(screen.queryByRole("list", { name: "Memory findings" })).toBeNull();

    resolveInitialTree({ items: initialItems, totalBytes: 120 });
    const filesRegion = screen.getByRole("region", { name: "Memory files" });
    await within(filesRegion).findByText("a.md");
    expect(within(screen.getByRole("list", { name: "Memory findings" })).getByRole("button", { name: /Unindexed memory files/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );

    await user.click(within(filesRegion).getByRole("button", { name: "Delete notes/a.md" }));
    await user.click(within(filesRegion).getByRole("button", { name: "Delete file" }));
    await waitFor(() => expect(within(filesRegion).queryByText("a.md")).toBeNull());
    await user.click(within(filesRegion).getByRole("button", { name: "Delete notes/b.md" }));
    await user.click(within(filesRegion).getByRole("button", { name: "Delete file" }));
    await waitFor(() => expect(screen.queryByRole("list", { name: "Memory findings" })).toBeNull());

    rerenderEditor({ savedText: "- [rule] Keep notes concise.", rev: 2, syncKey: "1:1", initialFindings: [] });
    await within(filesRegion).findByText("c.md");
    const afterDeleteTrigger = within(screen.getByRole("list", { name: "Memory findings" })).getByRole("button", {
      name: /Unindexed memory files/,
    });
    expect(afterDeleteTrigger).toHaveAttribute("aria-expanded", "false");

    await user.click(afterDeleteTrigger);
    expect(afterDeleteTrigger).toHaveAttribute("aria-expanded", "true");
    await user.type(
      box,
      "\n- [[index] Read notes/c.md only when updating C.\n- [[index] Read notes/d.md only when updating D.",
    );
    expect(screen.queryByRole("list", { name: "Memory findings" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Discard" }));
    const discardDialog = await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
    await user.click(within(discardDialog).getByRole("button", { name: "Discard" }));
    expect(
      within(screen.getByRole("list", { name: "Memory findings" })).getByRole("button", { name: /Unindexed memory files/ }),
    ).toHaveAttribute("aria-expanded", "false");
  });

  it("prunes empty shell folders from tree rows, collapses inline edit on delete without stacked Cancel buttons, and keeps New touch-sized", async () => {
    const user = userEvent.setup();
    const items: MemoryTreeItem[] = [
      { path: "architecture", bytes: 0, isDir: true, updatedAt: 1_000 },
      { path: "architecture/database", bytes: 0, isDir: true, updatedAt: 1_000 },
      { path: "architecture/payments", bytes: 0, isDir: true, updatedAt: 1_000 },
      { path: "architecture/payments/settlement.md", bytes: 120, isDir: false, updatedAt: 1_000 },
      { path: "notes", bytes: 0, isDir: true, updatedAt: 1_000 },
      { path: "notes/中文名.md", bytes: 42, isDir: false, updatedAt: 1_000 },
      { path: "notes/space name.md", bytes: 42, isDir: false, updatedAt: 1_000 },
      { path: "notes/no-extension", bytes: 42, isDir: false, updatedAt: 1_000 },
    ];
    const fetchMemoryFile = vi.fn().mockImplementation(async (_owner, path: string) => ({
      path,
      content: `# ${path}`,
      bytes: path.length + 2,
      updatedAt: 1_000,
    }));
    renderEditor(
      {
        savedText: [
          "- [index] architecture/payments/settlement.md: settlement",
          "- [index] notes/中文名.md：中文笔记",
          "- [index] notes/space name.md — spaced note",
          "- [index] notes/no-extension — extensionless",
        ].join("\n"),
      },
      { fetchMemoryTree: vi.fn().mockResolvedValue({ items, totalBytes: 246 }), fetchMemoryFile },
    );

    const filesRegion = screen.getByRole("region", { name: "Memory files" });
    await within(filesRegion).findByText("settlement.md");
    expect(within(filesRegion).queryByText("database")).toBeNull();
    expect(within(filesRegion).queryByText("not indexed")).toBeNull();
    expect(within(filesRegion).getByRole("button", { name: "New" })).toHaveClass("pointer-coarse:min-h-11", "pointer-coarse:min-w-11");

    await user.click(within(filesRegion).getByRole("button", { name: "Edit architecture/payments/settlement.md" }));
    const editor = await within(filesRegion).findByRole("textbox", { name: "architecture/payments/settlement.md content" });
    expect(editor).toHaveValue("# architecture/payments/settlement.md");

    await user.click(within(filesRegion).getByRole("button", { name: "Delete architecture/payments/settlement.md" }));
    expect(within(filesRegion).queryByRole("textbox", { name: "architecture/payments/settlement.md content" })).toBeNull();
    expect(within(filesRegion).getAllByRole("button", { name: "Cancel" })).toHaveLength(1);
    await user.click(within(filesRegion).getByRole("button", { name: "Cancel" }));

    await user.click(within(filesRegion).getByRole("button", { name: "Edit architecture/payments/settlement.md" }));
    const dirtyEditor = await within(filesRegion).findByRole("textbox", { name: "architecture/payments/settlement.md content" });
    await user.type(dirtyEditor, "\nunsaved edit");
    await user.click(within(filesRegion).getByRole("button", { name: "Delete architecture/payments/settlement.md" }));
    const guardDialog = await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
    await user.click(within(guardDialog).getByRole("button", { name: "Keep editing" }));
    expect(within(filesRegion).getByRole("textbox", { name: "architecture/payments/settlement.md content" })).toHaveValue(
      "# architecture/payments/settlement.md\nunsaved edit",
    );

    await user.click(within(filesRegion).getByRole("button", { name: "Delete architecture/payments/settlement.md" }));
    const guardDialog2 = await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
    await user.click(within(guardDialog2).getByRole("button", { name: "Discard" }));
    expect(within(filesRegion).queryByRole("textbox", { name: "architecture/payments/settlement.md content" })).toBeNull();
    expect(within(filesRegion).getAllByRole("button", { name: "Cancel" })).toHaveLength(1);
    expect(within(filesRegion).getByRole("button", { name: "Delete file" })).toBeInTheDocument();

    await user.click(within(filesRegion).getByRole("button", { name: "New" }));
    const pathInput = within(filesRegion).getByLabelText("File path");
    for (const invalid of ["notes/bad?.md", "notes/trail."]) {
      await user.clear(pathInput);
      await user.type(pathInput, invalid);
      expect(within(filesRegion).getByRole("alert"), invalid).toBeInTheDocument();
      expect(within(filesRegion).getByRole("button", { name: "Save" }), invalid).toBeDisabled();
    }
  });

  it("shows 3-line example placeholder and inserts a focused [index] skeleton via + Index on unindexed files only", async () => {
    const user = userEvent.setup();
    const items: MemoryTreeItem[] = [
      { path: "notes", bytes: 0, isDir: true, updatedAt: 1_000 },
      { path: "notes/guide.md", bytes: 120, isDir: false, updatedAt: 1_000 },
      { path: "notes/space name.md", bytes: 80, isDir: false, updatedAt: 1_000 },
      { path: "notes/indexed.md", bytes: 60, isDir: false, updatedAt: 1_000 },
    ];
    const { rerenderEditor } = renderEditor(
      { savedText: "" },
      { fetchMemoryTree: vi.fn().mockResolvedValue({ items, totalBytes: 260 }) },
    );

    const box = screen.getByRole("textbox", { name: "Memory" }) as HTMLTextAreaElement;
    expect(box).toHaveAttribute("placeholder", MEMORY_PLACEHOLDER);
    expect(MEMORY_PLACEHOLDER).not.toContain("\u2014");
    expect(MEMORY_PLACEHOLDER).not.toContain("\u00b7");

    const filesRegion = screen.getByRole("region", { name: "Memory files" });
    await within(filesRegion).findByText("guide.md");
    const addGuideBtn = within(filesRegion).getByRole("button", { name: "Add index entry for notes/guide.md" });
    expect(addGuideBtn).toHaveTextContent("+ Index");

    await user.click(addGuideBtn);
    expect(box.value).toBe("- [index] Read notes/guide.md only when <specific task> (skip for routine edits).");
    expect(document.activeElement).toBe(box);
    expect(box.value.slice(box.selectionStart, box.selectionEnd)).toBe("<specific task>");
    expect(within(filesRegion).queryByRole("button", { name: "Add index entry for notes/guide.md" })).toBeNull();

    await user.keyboard("updating billing");
    expect(box.value).toBe("- [index] Read notes/guide.md only when updating billing (skip for routine edits).");

    await user.click(within(filesRegion).getByRole("button", { name: "Add index entry for notes/space name.md" }));
    expect(box.value).toBe(
      "- [index] Read notes/guide.md only when updating billing (skip for routine edits).\n" +
        "- [index] Read `notes/space name.md` only when <specific task> (skip for routine edits).",
    );
    expect(box.value.slice(box.selectionStart, box.selectionEnd)).toBe("<specific task>");
    expect(within(filesRegion).queryByRole("button", { name: "Add index entry for notes/space name.md" })).toBeNull();

    rerenderEditor({
      savedText: "- [index] Read notes/indexed.md only when checking indexed docs.",
      syncKey: "1:1",
      readOnly: true,
    });
    expect(within(filesRegion).queryByRole("button", { name: /Add index entry/ })).toBeNull();
  });

  it("displays index_missing_file, index_multi_file, and index_vague_trigger as non-blocking warnings with line jumps", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    const items: MemoryTreeItem[] = [
      { path: "a.md", bytes: 64, isDir: false, updatedAt: 1_000 },
      { path: "b.md", bytes: 64, isDir: false, updatedAt: 1_000 },
    ];
    const resident = [
      "- [index] Read ghost.md only when preparing releases.",
      "- [index] Read a.md and b.md only when changing billing.",
      "- [index] Read a.md as needed.",
    ].join("\n");
    renderEditor(
      { savedText: resident, onSave },
      { fetchMemoryTree: vi.fn().mockResolvedValue({ items, totalBytes: 128 }) },
    );

    expect(await screen.findByText("3 warnings")).toBeInTheDocument();
    expect(screen.queryByText(/blocking/)).toBeNull();
    const findingsList = screen.getByRole("list", { name: "Memory findings" });
    expect(findingsList).toHaveTextContent("Line 1: ghost.md does not exist in memory files");
    expect(findingsList).toHaveTextContent("Line 2: lists 2 files in one [index] entry");
    expect(findingsList).toHaveTextContent("Line 3: clarify when to read this [index] file");

    const box = screen.getByRole("textbox", { name: "Memory" }) as HTMLTextAreaElement;
    await user.click(within(findingsList).getByRole("button", { name: /Line 2:/ }));
    expect(document.activeElement).toBe(box);
    expect(box.value.slice(box.selectionStart, box.selectionEnd)).toBe(
      "- [index] Read a.md and b.md only when changing billing.",
    );

    await user.type(box, "\n- [[rule] Keep replies concise.");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Save anyway" })).toBeNull();

    const grouped = memoryAuditViewOf(
      "pm",
      [
        "- [index] Read missing-1.md only when checking releases.",
        "- [index] Read missing-2.md only when checking deploys.",
        "- [index] Read a.md and b.md only when checking billing.",
        "- [index] Read a.md and repo:docs/c.md only when checking docs.",
        "- [index] Read a.md as needed.",
        "- [index] Read b.md when relevant.",
      ].join("\n"),
      items,
      TODAY,
    );
    expect(grouped.blockingCount).toBe(0);
    expect(grouped.warningCount).toBe(6);
    expect(grouped.groups.map((g) => ({ kind: g.kind, label: g.label, count: g.count }))).toEqual([
      { kind: "index_missing_file", label: "Broken [index] links", count: 2 },
      { kind: "index_multi_file", label: "[index] entries with multiple files", count: 2 },
      { kind: "index_vague_trigger", label: "Vague [index] triggers", count: 2 },
    ]);
  });

  it("clears a pending + Index textarea selection when owner or syncKey switches before layout commit", async () => {
    const items: MemoryTreeItem[] = [
      { path: "notes/guide.md", bytes: 120, isDir: false, updatedAt: 1_000 },
    ];
    const client = makeEditorClient({
      fetchMemoryTree: vi.fn().mockResolvedValue({ items, totalBytes: 120 }),
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let updateProps!: (next: Partial<MemoryEditorProps>) => void;

    function Harness() {
      const [props, setProps] = useState<MemoryEditorProps>({
        owner: PM_OWNER,
        savedText: "",
        syncKey: "1:0",
        readOnly: false,
        saving: false,
        onSave: vi.fn(),
        today: TODAY,
      });
      updateProps = (next) => setProps((prev) => ({ ...prev, ...next }));
      return (
        <QueryClientProvider client={qc}>
          <DeviceScope client={client} server={TEST_SERVER}>
            <MemoryEditor {...props} />
          </DeviceScope>
        </QueryClientProvider>
      );
    }

    render(<Harness />);
    const filesRegion = screen.getByRole("region", { name: "Memory files" });
    await within(filesRegion).findByText("guide.md");
    const addBtn = within(filesRegion).getByRole("button", { name: "Add index entry for notes/guide.md" });
    const box = screen.getByRole("textbox", { name: "Memory" }) as HTMLTextAreaElement;

    act(() => {
      addBtn.click();
      updateProps({
        savedText: "- [rule] External sync replaced resident memory.",
        syncKey: "1:1",
      });
    });
    expect(box.value).toBe("- [rule] External sync replaced resident memory.");
    expect(document.activeElement).not.toBe(box);

    const addBtn2 = within(filesRegion).getByRole("button", { name: "Add index entry for notes/guide.md" });
    act(() => {
      addBtn2.click();
      updateProps({
        owner: { kind: "pm", pmId: 2 },
        savedText: "- [rule] Second PM resident memory.",
        syncKey: "2:0",
      });
    });
    expect(box.value).toBe("- [rule] Second PM resident memory.");
    expect(document.activeElement).not.toBe(box);
  });

  it("shows PM shared/ role counts, hides not-indexed on role-referenced shared files, warns on delete, and preserves server shared_file_drift", async () => {
    const user = userEvent.setup();
    const items: MemoryTreeItem[] = [
      { path: "shared", bytes: 0, isDir: true, updatedAt: 1_000 },
      { path: "shared/ui-style.md", bytes: 2_048, isDir: false, updatedAt: 1_000 },
      { path: "shared/single.md", bytes: 512, isDir: false, updatedAt: 1_000 },
      { path: "shared/orphan.md", bytes: 256, isDir: false, updatedAt: 1_000 },
    ];
    renderEditor(
      {
        owner: PM_OWNER,
        savedText: "- [rule] Keep PM memory focused.",
        initialFindings: [
          { kind: "shared_file_drift", path: "ui-style.md", reason: "diverged", owners: ["PM", "frontend"], bytes: 2_048 },
          { kind: "shared_file_drift", path: "guide.md", reason: "duplicate", owners: ["builder", "reviewer"], bytes: 6_144 },
        ],
      },
      {
        fetchMemoryTree: vi.fn().mockResolvedValue({
          items,
          totalBytes: 2_816,
          sharedRoleRefCounts: { "shared/ui-style.md": 2, "shared/single.md": 1 },
        }),
      },
    );

    const filesRegion = screen.getByRole("region", { name: "Memory files" });
    await within(filesRegion).findByText("ui-style.md");

    expect(within(filesRegion).getByText("2 roles")).toBeTruthy();
    expect(within(filesRegion).getByText("1 role")).toBeTruthy();
    expect(within(filesRegion).getAllByText("not indexed")).toHaveLength(1);
    expect(within(filesRegion).queryByRole("button", { name: "Add index entry for shared/ui-style.md" })).toBeNull();
    expect(within(filesRegion).getByRole("button", { name: "Add index entry for shared/orphan.md" })).toBeTruthy();

    await user.click(within(filesRegion).getByRole("button", { name: "Delete shared/ui-style.md" }));
    expect(within(filesRegion).getByText("Referenced by 2 roles. Deleting breaks those shared: links.")).toBeTruthy();

    // Server-side shared_file_drift findings stay visible even after treeData loads.
    const findingsList = screen.getByRole("list", { name: "Memory findings" });
    expect(within(findingsList).getByText("Duplicated or drifted files across roles")).toBeTruthy();
    await user.click(within(findingsList).getByRole("button", { name: /Duplicated or drifted files across roles/ }));
    expect(findingsList).toHaveTextContent("ui-style.md (differs: PM, frontend)");
    expect(findingsList).toHaveTextContent("guide.md (6 KB: builder, reviewer)");
  });

  it("renders read-only role Shared files section with valid/missing states, updates live on draft edits, and blocks role New file under shared/", async () => {
    const user = userEvent.setup();
    const roleOwner: MemoryOwner = { kind: "role", roleId: 7 };
    renderEditor(
      {
        owner: roleOwner,
        savedText: [
          "- [index] Read shared:ui-style.md only when editing UI styles (skip for backend).",
          "- [index] Read shared:gone.md only when preparing releases.",
          "- [index] Read checks.md only when running checks.",
        ].join("\n"),
      },
      {
        fetchMemoryTree: vi.fn().mockResolvedValue({
          items: [{ path: "checks.md", bytes: 128, isDir: false, updatedAt: 1_000 }],
          totalBytes: 128,
          sharedFiles: [{ path: "ui-style.md", bytes: 2_048 }],
        }),
      },
    );

    const sharedList = await screen.findByRole("list", { name: "Shared files" });
    await within(sharedList).findByText("valid");
    expect(sharedList).toHaveTextContent("shared:ui-style.md");
    expect(sharedList).toHaveTextContent("2 KB");
    expect(sharedList).toHaveTextContent("shared:gone.md");
    expect(sharedList).toHaveTextContent("missing");
    // Read-only rows have no delete or edit buttons.
    expect(within(sharedList).queryAllByRole("button")).toEqual([]);

    // Broken shared: link appears in role findings.
    const findingsList = screen.getByRole("list", { name: "Memory findings" });
    expect(findingsList).toHaveTextContent("Line 2: shared:gone.md does not exist in shared/ files");

    // Clearing shared: references hides the Shared files section cleanly.
    const box = screen.getByRole("textbox", { name: "Memory" });
    await user.clear(box);
    await user.type(box, "- [index] Read checks.md only when running checks.");
    expect(screen.queryByRole("list", { name: "Shared files" })).toBeNull();

    // New file form on a role rejects shared/... paths inline.
    const filesRegion = screen.getByRole("region", { name: "Memory files" });
    await user.click(within(filesRegion).getByRole("button", { name: "New" }));
    const pathInput = within(filesRegion).getByLabelText("File path");
    await user.type(pathInput, "shared/blocked.md");
    expect(within(filesRegion).getByText("shared/ is reserved for project shared files in PM memory")).toBeTruthy();
    expect(within(filesRegion).getByRole("button", { name: "Save" })).toBeDisabled();
  });
});
