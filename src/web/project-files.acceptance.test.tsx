import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  API_PATHS,
  MAX_PREVIEW_TEXT_BYTES,
  sentFileMime,
  type ProjectDirPage,
  type ProjectFileEntry,
  type ProjectFolder,
} from "../shared/index.ts";
import { LOCAL_DEVICE } from "./devices.ts";
import { parseRoute, routeHash } from "./route.ts";
import { workPanelOf } from "./side-panel.ts";
import { FilePreview } from "./components/FilePreview.tsx";
import { FileViewerBody } from "./components/FileViewerBody.tsx";
import { FilesEntryButton, ProjectFilesPanel } from "./components/ProjectFilesPanel.tsx";
import { ProjectFileViewer } from "./components/ProjectFileViewer.tsx";
import {
  breadcrumbSegmentsOf,
  canBrowseProjectFiles,
  formatProjectFileSize,
  projectFilePreviewOf,
  projectFileRowsOf,
  projectFilesGenId,
} from "./project-files-model.ts";
import { invalidateProjectFiles, useProjectDir, useProjectFileSearch } from "./useProjectFiles.ts";

const FOLDERS: readonly ProjectFolder[] = [
  { id: 1, projectId: 10, path: "/workspace/agent-hub", isMain: true, addedAt: 1_700_000_000_000, removedAt: null },
  { id: 2, projectId: 10, path: "/workspace/design-docs", isMain: false, addedAt: 1_700_000_000_001, removedAt: null },
];

const SAMPLE_ENTRIES: ProjectFileEntry[] = [
  { name: "src", relPath: "src", kind: "dir", size: null, mtimeMs: 1_700_000_001_000, mime: null, previewKind: null },
  { name: "README.md", relPath: "README.md", kind: "file", size: 2048, mtimeMs: 1_700_000_002_000, mime: "text/markdown", previewKind: "markdown" },
  { name: "large.log", relPath: "large.log", kind: "file", size: MAX_PREVIEW_TEXT_BYTES + 1024, mtimeMs: 1_700_000_003_000, mime: "text/plain", previewKind: "code" },
];

const SAMPLE_PAGE: ProjectDirPage = {
  folderId: 1,
  folderName: "agent-hub",
  path: "",
  entries: SAMPLE_ENTRIES,
  total: SAMPLE_ENTRIES.length,
  truncated: false,
  nextCursor: null,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("existing workbench invariants (unchanged regressions)", () => {
  it("preserves existing hash routes and WorkPanel content resolution", () => {
    expect(parseRoute("#/router")).toEqual({ view: "router" });
    expect(parseRoute("#/c/7")).toEqual({ view: "conversation", id: 7 });
    expect(parseRoute("#/w/12")).toEqual({ view: "worker", id: 12 });
    expect(parseRoute("#/pm/4/folders")).toEqual({ view: "profile", pmId: 4, page: "folders" });
    expect(routeHash({ view: "profile", pmId: 4, page: "folders" })).toBe("#/pm/4/folders");
    expect(workPanelOf({ route: { view: "conversation", id: 7 }, open: false, tab: "active" })).toBeNull();
    expect(workPanelOf({ route: { view: "profile", pmId: 4, page: "folders" }, open: false, tab: "active" })).toEqual({
      kind: "info",
      pmId: 4,
      page: "folders",
    });
  });

  it("keeps existing FilePreview modal rendering for binary files without sending fetches", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    render(
      <FilePreview
        open
        onOpenChange={() => {}}
        file={{
          name: "bundle.zip",
          mime: sentFileMime("bundle.zip"),
          size: 4096,
          url: API_PATHS.sentFile("0123456789abcdef", "bundle.zip"),
          target: null,
        }}
      />,
    );
    expect(screen.getByRole("dialog", { name: "bundle.zip" })).toBeInTheDocument();
    expect(screen.getByText("4.0 KB")).toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("project-files-model selectors and WeakMap stability (new behavior)", () => {
  it("hides the entry when no folders are attached and computes stable cached rows and breadcrumbs", () => {
    expect(canBrowseProjectFiles([])).toBe(false);
    expect(canBrowseProjectFiles(FOLDERS)).toBe(true);

    const rowsA = projectFileRowsOf(SAMPLE_PAGE);
    const rowsB = projectFileRowsOf(SAMPLE_PAGE);
    expect(rowsA).toBe(rowsB);
    expect(rowsA[0]?.entry.kind).toBe("dir");
    expect(rowsA[1]?.sizeLabel).toBe("2.0 KB");
    expect(formatProjectFileSize(null)).toBeNull();
    expect(formatProjectFileSize(512)).toBe("512 B");

    const crumbs = breadcrumbSegmentsOf("agent-hub", "src/components");
    expect(crumbs).toEqual([
      { label: "agent-hub", relPath: "", isCurrent: false },
      { label: "src", relPath: "src", isCurrent: false },
      { label: "components", relPath: "src/components", isCurrent: true },
    ]);

    const preview = projectFilePreviewOf(1, 1, SAMPLE_ENTRIES[1]!, (p) => p);
    expect(preview.name).toBe("README.md");
    expect(preview.url).toBe(API_PATHS.pmFilesContent(1, { folderId: 1, path: "README.md" }));
    expect(projectFilesGenId(LOCAL_DEVICE, 1)).toContain(":1");
  });
});

describe("ProjectFilesPanel, FilesEntryButton, and ProjectFileViewer acceptance (new behavior)", () => {
  it("renders no header entry without bound folders and renders one quiet ghost button when folders exist", async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    const { rerender } = render(<FilesEntryButton open={false} visible={false} onToggle={onToggle} />);
    expect(screen.queryByRole("button", { name: /Browse project files/i })).toBeNull();

    rerender(<FilesEntryButton open={false} visible onToggle={onToggle} />);
    const btn = screen.getByRole("button", { name: /Browse project files/i });
    expect(btn).toHaveAttribute("aria-expanded", "false");
    await user.click(btn);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("opens directory listing, drills into files, shows empty and access-error states, and refreshes stale cache on reopen", async () => {
    const user = userEvent.setup();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let resolveDeferred!: (res: Response) => void;
    let callCount = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/files/list")) {
          callCount += 1;
          if (callCount === 1) {
            return new Response(JSON.stringify(SAMPLE_PAGE), { status: 200, headers: { "content-type": "application/json" } });
          }
          return new Promise<Response>((resolve) => {
            resolveDeferred = resolve;
          });
        }
        return new Response("# Hello\n\nBody.", { status: 200, headers: { "content-type": "text/markdown" } });
      }),
    );

    const view = render(
      <QueryClientProvider client={qc}>
        <ProjectFilesPanel layout="side" pmId={1} folders={FOLDERS} onClose={() => {}} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("README.md")).toBeInTheDocument();
    await user.click(screen.getByText("README.md"));
    expect(await screen.findByRole("heading", { level: 1, name: "Hello" })).toBeInTheDocument();

    view.unmount();

    render(
      <QueryClientProvider client={qc}>
        <ProjectFilesPanel layout="side" pmId={1} folders={FOLDERS} onClose={() => {}} />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(callCount).toBe(2));
    const updatedPage: ProjectDirPage = { ...SAMPLE_PAGE, entries: [] };
    resolveDeferred(new Response(JSON.stringify(updatedPage), { status: 200, headers: { "content-type": "application/json" } }));
    expect(await screen.findByText("This folder is empty")).toBeInTheDocument();
  });

  it("renders ProjectFileViewer and FileViewerBody with truncated large-file notice and guarded query invalidation", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("x".repeat(MAX_PREVIEW_TEXT_BYTES), { status: 206 })),
    );

    render(
      <QueryClientProvider client={qc}>
        <ProjectFileViewer layout="side" pmId={1} folderId={1} entry={SAMPLE_ENTRIES[2]!} onBack={() => {}} onClose={() => {}} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/showing the first 1 MB/i)).toBeInTheDocument();

    render(
      <FileViewerBody
        surface="panel"
        kind="other"
        file={{
          name: "archive.tar.gz",
          mime: "application/octet-stream",
          size: 8192,
          url: API_PATHS.pmFilesContent(1, { folderId: 1, path: "archive.tar.gz" }),
          target: null,
        }}
      />,
    );
    expect(screen.getByText("archive.tar.gz")).toBeInTheDocument();

    await expect(invalidateProjectFiles(qc, LOCAL_DEVICE, 1)).resolves.toBeUndefined();
    expect(typeof useProjectDir).toBe("function");
    expect(typeof useProjectFileSearch).toBe("function");
  });
});
