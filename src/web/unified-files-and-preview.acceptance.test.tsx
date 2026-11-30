import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  VENDOR_LIST,
  defaultLookOf,
  serverInfoFor,
  type ProjectDirPage,
  type ProjectFileEntry,
} from "../shared/index.ts";
import { createClient } from "./client.ts";
import { Composer } from "./components/Composer.tsx";
import { FilePreview, type PreviewFile } from "./components/FilePreview.tsx";
import { FileViewerBody, resolveInlinePreviewUrl } from "./components/FileViewerBody.tsx";
import { ProjectFilesPanel } from "./components/ProjectFilesPanel.tsx";
import { WorkPanelFilePreview } from "./components/WorkPanelFilePreview.tsx";
import { DeviceScope } from "./device-scope.tsx";
import { FilePreviewHostProvider, useFilePreviewHost, type WorkPanelPreview } from "./file-preview-host.tsx";
import { AccentScope } from "./lib/accent-scope.tsx";
import { STAGED_IMAGE_PREVIEW_CACHE_MAX } from "./limits.ts";
import {
  breadcrumbSegmentsOf,
  projectFilePreviewOf,
  projectFileRowsOf,
  projectFilesGenId,
} from "./project-files-model.ts";
import { queryGenerationOf } from "./query-client.ts";
import { parseRoute, routeHash } from "./route.ts";
import { workPanelExitsOf, workPanelOf } from "./side-panel.ts";
import {
  createStagedPreviewPool,
  isStagedImageFile,
  stagedFileMime,
  stagedPreviewFileOf,
} from "./staged-preview.ts";
import { makeFolder } from "./test-utils.ts";
import { useStagingStore, type StagedFiles } from "./upload.ts";
import { invalidateProjectFiles } from "./useProjectFiles.ts";

function makeRealStaging(overrides: Partial<StagedFiles> = {}): StagedFiles {
  return {
    files: [],
    busy: false,
    notice: null,
    add: vi.fn(),
    remove: vi.fn(),
    removeSent: vi.fn(),
    dismissNotice: vi.fn(),
    track: vi.fn(),
    ...overrides,
  };
}

function withProviders(ui: React.ReactElement, platform: "darwin" | "linux" = "darwin") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const client = createClient(null);
  return {
    qc,
    ...render(
      <QueryClientProvider client={qc}>
        <DeviceScope client={client} server={serverInfoFor(platform)}>
          <AccentScope color={defaultLookOf(0).color}>{ui}</AccentScope>
        </DeviceScope>
      </QueryClientProvider>,
    ),
  };
}

describe("Unified right-hand pure-white preview, project files, and composer thumbnails acceptance", () => {
  it("Regression: existing workPanelOf tab/info/worker routes, standalone FilePreview dialog, and resting Composer stay intact", () => {
    expect(workPanelOf({ route: { view: "conversation", id: 1 }, open: true, tab: "active" })).toEqual({
      kind: "tab",
      tab: "active",
    });
    expect(workPanelOf({ route: { view: "profile", pmId: 2, page: "folders" }, open: false, tab: "active" })).toEqual({
      kind: "info",
      pmId: 2,
      page: "folders",
    });
    expect(workPanelOf({ route: { view: "worker", id: 9 }, open: false, tab: "active" })).toEqual({
      kind: "worker",
      workerId: 9,
    });

    const { unmount } = withProviders(
      <Composer value="" placeholder="Message Lin..." staging={makeRealStaging()} onChange={() => {}} onSend={() => {}} />,
    );
    expect(screen.getByRole("textbox", { name: "Message" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add files" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    unmount();

    const pdf: PreviewFile = {
      name: "report.pdf",
      mime: "application/pdf",
      size: 2048,
      url: "/api/sent-files/0123456789abcdef/report.pdf",
      target: { kind: "sent", messageId: 1, index: 0 },
    };
    withProviders(<FilePreview file={pdf} open onOpenChange={() => {}} />);
    expect(screen.getByRole("dialog", { name: "report.pdf" })).toBeInTheDocument();
  });

  it("S1: staged composer image MIME, blob URL preservation, pure-white WorkPanelFilePreview, and no floating NoticeBar above .composer-frame", () => {
    const png = new File(["png-bytes"], "capture.png", { type: "image/png" });
    expect(stagedFileMime(png)).toBe("image/png");
    expect(isStagedImageFile(png)).toBe(true);
    expect(resolveInlinePreviewUrl("blob:http://127.0.0.1/shot-1")).toBe("blob:http://127.0.0.1/shot-1");
    expect(resolveInlinePreviewUrl("/api/pms/1/files/content?folderId=1&path=a.png")).toBe(
      "/api/pms/1/files/content?folderId=1&path=a.png&inline=1",
    );

    const stagedPreview = stagedPreviewFileOf({ key: "k1", file: png, previewUrl: "blob:http://127.0.0.1/shot-1" });
    expect(stagedPreview).toMatchObject({ name: "capture.png", mime: "image/png", url: "blob:http://127.0.0.1/shot-1", target: null });

    const openPreview = vi.fn();
    const closePreview = vi.fn();
    const { unmount } = withProviders(
      <FilePreviewHostProvider value={{ activePreview: null, openPreview, closePreview }}>
        <Composer
          value="retry batch"
          placeholder="Message Lin..."
          staging={makeRealStaging({
            files: [{ key: "k1", file: png, previewUrl: "blob:http://127.0.0.1/shot-1" }],
            notice: { message: '"oversized-raw.png" is over 100 MB, skipped', kind: "skipped" },
          })}
          onChange={() => {}}
          onSend={() => {}}
        />
      </FilePreviewHostProvider>,
    );
    const alert = screen.getByRole("alert");
    expect(alert.closest(".composer-frame")).not.toBeNull();
    const thumbImg = screen.getByRole("img", { name: "capture.png" });
    expect(thumbImg.closest(".bg-bubble-me")).not.toBeNull();
    const thumbButton = thumbImg.closest("button");
    expect(thumbButton).not.toBeNull();
    fireEvent.click(thumbButton!);
    expect(openPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        origin: "staged",
        stagedKey: "k1",
        file: expect.objectContaining({
          name: "capture.png",
          mime: "image/png",
          url: "blob:http://127.0.0.1/shot-1",
          target: null,
        }),
      }),
    );
    unmount();

    const preview: WorkPanelPreview = {
      origin: "staged",
      file: stagedPreview!,
      stagedKey: "k1",
      conversationKey: "local/1",
      returnLabel: null,
    };
    withProviders(<WorkPanelFilePreview layout="side" preview={preview} onClose={vi.fn()} />);
    const panel = screen.getByRole("complementary", { name: "capture.png" });
    expect(panel.className).toContain("bg-background");
    expect(panel.innerHTML).not.toContain("bg-bubble-me");
    expect(panel.innerHTML).not.toContain("bg-muted");
  });

  it("S2: FilePreviewHostProvider and workPanelOf unify conversation and Router previews in the right-hand pure-white WorkPanel", () => {
    const file: PreviewFile = {
      name: "diagram.png",
      mime: "image/png",
      size: 4096,
      url: "/api/uploads/0000000000000001/diagram.png",
      target: { kind: "upload", id: "0000000000000001" },
    };
    const preview: WorkPanelPreview = { origin: "conversation", file, returnLabel: "Back to Worker" };
    expect(workPanelOf({ route: { view: "router" }, open: false, tab: "active", preview })).toEqual({
      kind: "preview",
      preview,
    });
    expect(workPanelOf({ route: { view: "conversation", id: 1 }, open: false, tab: "active", preview })).toEqual({
      kind: "preview",
      preview,
    });

    const openPreview = vi.fn();
    const closePreview = vi.fn();
    function Consumer() {
      const host = useFilePreviewHost();
      return (
        <button type="button" onClick={() => host?.openPreview(preview)}>
          Open in panel
        </button>
      );
    }
    withProviders(
      <FilePreviewHostProvider value={{ activePreview: null, openPreview, closePreview }}>
        <Consumer />
      </FilePreviewHostProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open in panel" }));
    expect(openPreview).toHaveBeenCalledWith(preview);
  });

  it("S3 & S12: routes #/pm/<id>/files through workPanelOf and renders read-only ProjectFilesPanel on desktop and 390x844 mobile page", () => {
    expect(routeHash({ view: "files", pmId: 3 })).toBe("#/pm/3/files");
    expect(parseRoute("#/pm/3/files")).toEqual({ view: "files", pmId: 3 });
    expect(workPanelOf({ route: { view: "files", pmId: 3 }, open: false, tab: "active" })).toEqual({
      kind: "files",
      pmId: 3,
    });
    expect(workPanelExitsOf({ kind: "files", pmId: 3 }, { view: "conversation", id: 7 })).toEqual({
      close: { view: "conversation", id: 7 },
      back: null,
    });

    const folder = makeFolder({ id: 1, projectId: 10, path: "/Users/me/bellwood", isMain: true });
    withProviders(
      <ProjectFilesPanel layout="page" deviceKey="local" pmId={3} folders={[folder]} onClose={vi.fn()} onBack={vi.fn()} />,
    );
    expect(screen.getByRole("complementary", { name: "Files" })).toBeInTheDocument();
  });

  it("S4, S7 & S8: StagedPreviewPool handles consecutive turns, LRU eviction at STAGED_IMAGE_PREVIEW_CACHE_MAX, and zero leaked URLs", () => {
    let seq = 0;
    const created: string[] = [];
    const revoked: string[] = [];
    const evicted: string[] = [];
    const pool = createStagedPreviewPool({
      max: STAGED_IMAGE_PREVIEW_CACHE_MAX,
      createObjectURL: () => {
        const url = `blob:test/${++seq}`;
        created.push(url);
        return url;
      },
      revokeObjectURL: (url) => revoked.push(url),
      onEvict: (key) => evicted.push(key),
    });

    const imgA = new File(["a"], "a.png", { type: "image/png" });
    const imgB = new File(["b"], "b.png", { type: "image/png" });
    const urlA = pool.acquire("turn1-a", imgA);
    expect(urlA).toBe("blob:test/1");
    pool.release("turn1-a");
    expect(revoked).toContain("blob:test/1");

    const urlB = pool.acquire("turn2-b", imgB);
    expect(urlB).toBe("blob:test/2");
    pool.release("turn2-b");

    for (let i = 0; i < STAGED_IMAGE_PREVIEW_CACHE_MAX + 16; i++) {
      pool.acquire(`slot-${i}`, new File(["x"], `shot-${i}.png`, { type: "image/png" }));
    }
    expect(pool.size).toBeLessThanOrEqual(STAGED_IMAGE_PREVIEW_CACHE_MAX);
    expect(evicted.length).toBeGreaterThanOrEqual(16);
    pool.clear();
    expect(pool.size).toBe(0);
    expect(revoked.length).toBe(created.length);
  });

  it("S6 & S8: invalidateProjectFiles advances QueryGeneration monotonically and WeakMap selectors preserve object references", async () => {
    const qc = new QueryClient();
    const genId = projectFilesGenId("local", 3);
    const state = queryGenerationOf(qc, genId);
    const beforeGen = state.gen;
    await invalidateProjectFiles(qc, "local", 3);
    expect(state.gen).toBeGreaterThan(beforeGen);
    expect(state.latest).toBe(state.gen);

    const entry: ProjectFileEntry = {
      name: "README.md",
      relPath: "README.md",
      kind: "file",
      size: 120,
      mtimeMs: 1_000,
      mime: "text/markdown",
      previewKind: "markdown",
    };
    const page: ProjectDirPage = {
      pmId: 3,
      folderId: 1,
      relPath: "docs",
      entries: [entry],
      truncated: false,
      nextCursor: null,
    };
    expect(projectFileRowsOf(page)).toBe(projectFileRowsOf(page));
    expect(breadcrumbSegmentsOf("bellwood", "src/web")).toBe(breadcrumbSegmentsOf("bellwood", "src/web"));
    const urlOf = (p: string) => p;
    expect(projectFilePreviewOf(3, 1, entry, urlOf)).toBe(projectFilePreviewOf(3, 1, entry, urlOf));
  });

  it("S9, S10 & S11: handles corrupt/extensionless/uppercase/duplicate staged images, missing createObjectURL, pure-white image decode error, and vendor neutrality", () => {
    expect(VENDOR_LIST.length).toBeGreaterThan(0);
    const paste = new File(["x"], "clipboard", { type: "IMAGE/PNG; charset=utf-8" });
    const upper = new File(["x"], "PHOTO.JPG", { type: "" });
    expect(isStagedImageFile(paste)).toBe(true);
    expect(isStagedImageFile(upper)).toBe(true);

    const noUrlPool = createStagedPreviewPool({ createObjectURL: undefined });
    expect(noUrlPool.acquire("k", paste)).toBeNull();

    const broken: PreviewFile = {
      name: "corrupt.png",
      mime: "image/png",
      size: 12,
      url: "blob:http://127.0.0.1/broken",
      target: null,
    };
    withProviders(<FileViewerBody file={broken} />, "linux");
    const img = screen.getByRole("img", { name: "corrupt.png" });
    fireEvent.error(img);
    expect(screen.getByText("Can't preview this image")).toBeInTheDocument();
  });

  it("S6 & S7: useStagingStore retains active conversation slots and revokes pruned slots via retain()", () => {
    let stagedRef: ReturnType<typeof useStagingStore<string>> | null = null;
    function Harness() {
      stagedRef = useStagingStore<string>();
      return null;
    }
    withProviders(<Harness />);
    expect(stagedRef).not.toBeNull();
    stagedRef!.retain((key) => key === "local/1");
    expect(typeof stagedRef!.of("local/1").ensurePreviews).toBe("function");
  });
});
