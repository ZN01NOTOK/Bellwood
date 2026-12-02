import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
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
import { memoryAuditViewOf, memoryMeterOf, memoryTreeNodesOf } from "../memory-model.ts";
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
    expect(bar).toHaveAttribute("aria-valuetext", "28 B of 6 KB");
    expect(screen.getByText("28 B of 6 KB")).toHaveClass("text-muted-foreground");

    rerenderEditor({ savedText: nearText, syncKey: "1:1" });
    expect(screen.getByText(/4\.9 KB of 6 KB|5 KB of 6 KB/)).toHaveClass("text-warn-foreground");

    const overText = Array.from({ length: 40 }, (_, i) => `- [rule] Rule ${i}: ${"x".repeat(160)}`).join("\n");
    rerenderEditor({ savedText: overText, syncKey: "1:2" });
    expect(screen.getByText(/of 6 KB/)).toHaveClass("text-danger");
    expect(screen.getByRole("list", { name: "Memory findings" })).toHaveTextContent(/exceeds the 6 KB limit/);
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
    expect(findingsList).toHaveTextContent(/Line 3 is text outside an entry/);

    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText(/1 issue will block agent writes until fixed/)).toBeInTheDocument();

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

  it("renders nested subdirectories with not indexed -> indexed badge transitions when an [index] line is added", async () => {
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
    expect(screen.getByRole("list", { name: "Memory findings" })).toHaveTextContent("File notes/a/b.md is not indexed");

    const box = screen.getByRole("textbox", { name: "Memory" });
    await user.type(box, "\n- [[index] notes/a/b.md: deep notes");

    await waitFor(() => expect(within(filesRegion).getByText("indexed")).toBeInTheDocument());
    expect(within(filesRegion).queryByText("not indexed")).toBeNull();
    expect(screen.queryByRole("list", { name: "Memory findings" })).toBeNull();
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
    expect(memoryMeterOf(4_506).label).toBe("4.4 KB of 6 KB");
  });
});
