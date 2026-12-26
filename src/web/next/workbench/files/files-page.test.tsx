import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createStore } from "zustand";
import { MAX_PREVIEW_TEXT_BYTES, previewKindOf, sentFileMime, serverInfoFor, type ProjectFileEntry, type ProjectFolder } from "../../../../shared/index.ts";
import { UI_TARGET } from "../../../../shared/ui-target.ts";
import { ApiError, createClient } from "../../../client.ts";
import type { FilesLocation } from "../../../components/ProjectFilesPanel.tsx";
import { DeviceScope } from "../../../device-scope.tsx";
import { LOCAL_DEVICE } from "../../../devices.ts";
import type { DeviceRead } from "../../../devices.ts";
import type { WorkPanelPreview } from "../../../file-preview-host.tsx";
import { DeviceReadsProvider } from "../../../read-view.ts";
import { readRootRemPx } from "../../../shell-layout.ts";
import { pointerClick } from "../../../test-pointer.ts";
import { makeFolder } from "../../../test-utils.ts";
import { FilesPage } from "./FilesPage.tsx";
import { ReaderPage } from "./ReaderPage.tsx";

const VIEW_PX = 400;
const rowPx = () => UI_TARGET.rhythmRem.row.height * readRootRemPx();
const tops = new WeakMap<Element, number>();
const rowsIn = (el: Element) => el.querySelector<HTMLElement>(":scope > ul");
const isPage = (el: Element) => el.classList.contains("t-panel-body") || el.classList.contains("t-code-page");
const isScroller = (el: Element) => rowsIn(el) !== null || isPage(el);

/** Reports a size soon after it is asked for, as the browser does. */
class Sizes implements ResizeObserver {
  callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) { this.callback = callback; }
  observe(target: Element) {
    queueMicrotask(() => this.callback([{ target, borderBoxSize: [{ blockSize: (target as HTMLElement).offsetHeight, inlineSize: 368 }] } as unknown as ResizeObserverEntry], this));
  }
  unobserve() {}
  disconnect() {}
}

const main = makeFolder({ id: 7, path: "/work/app" });
const docs = makeFolder({ id: 8, path: "/work/docs", isMain: false });
/** Each file with its text, or null when it is there but cannot be read. */
let disk: Record<string, string | null>;
let broken: Set<string>;
let searchLimit: number;
const client = createClient(null);
const refusal = (status: number) => new ApiError(status, { text: "no", code: status === 404 ? "not_found" : "internal", raw: "" });
const link = (status: DeviceRead["status"], writable = status === "online") => new Map<string, DeviceRead>([[LOCAL_DEVICE, { status, lastOnlineAt: 1, writable }]]);
const reads = createStore(() => link("online"));

const fileOf = (relPath: string): ProjectFileEntry => {
  const name = relPath.split("/").at(-1)!;
  const mime = sentFileMime(name);
  return { name, relPath, kind: "file", size: 10, mtimeMs: 1, mime, previewKind: previewKindOf(name, mime) };
};
function listing(folderId: number, relPath: string): ProjectFileEntry[] {
  const prefix = `${folderId}:${relPath === "" ? "" : `${relPath}/`}`;
  const inside = Object.keys(disk).filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
  const dirs = [...new Set(inside.filter((rest) => rest.includes("/")).map((rest) => rest.split("/")[0]!))];
  const own = (name: string) => (relPath === "" ? name : `${relPath}/${name}`);
  return [
    ...dirs.map((name): ProjectFileEntry => ({ name, relPath: own(name), kind: "dir", size: null, mtimeMs: 1, mime: null, previewKind: null })),
    ...inside.filter((rest) => rest !== "" && !rest.includes("/")).map((name) => fileOf(own(name))),
  ];
}
const spyOnReads = () => ({ projectDir: vi.spyOn(client, "projectDir"), search: vi.spyOn(client, "searchProjectFiles") });
let projectDir: ReturnType<typeof spyOnReads>["projectDir"];
let search: ReturnType<typeof spyOnReads>["search"];
const fetching = vi.fn<typeof fetch>();

beforeEach(() => {
  disk = { "7:README.md": "# Read me", "7:src/a.md": "**Alpha**", "7:src/deep/b.md": "Beta", "7:logo.png": "png" };
  broken = new Set();
  searchLimit = 50;
  reads.setState(link("online"), true);
  ({ projectDir, search } = spyOnReads());
  projectDir.mockImplementation(async (pmId, folderId, relPath) => {
    if (broken.has(`${folderId}:${relPath}`)) throw refusal(500);
    return { pmId, folderId, relPath, entries: listing(folderId, relPath), truncated: false, nextCursor: null };
  });
  search.mockImplementation(async (pmId, folderId, query) => {
    if (broken.has("search")) throw refusal(500);
    const found = Object.keys(disk).filter((key) => key.includes(query)).map((key) => ({ folderId: Number(key.split(":")[0]), relPath: key.split(":")[1]! })).filter((hit) => folderId === null || hit.folderId === folderId);
    const hits = found.slice(0, searchLimit).map((hit) => { const { name, size, mtimeMs, mime, previewKind } = fileOf(hit.relPath); return { ...hit, name, size: size!, mtimeMs, mime: mime!, previewKind: previewKind! }; });
    return { pmId, folderId, query, hits, truncated: found.length > searchLimit };
  });
  fetching.mockReset().mockImplementation(async (input) => {
    const url = new URL(String(input), "http://localhost");
    const key = `${url.searchParams.get("folderId")}:${url.searchParams.get("path")}`;
    if (broken.has("link")) throw new TypeError("offline");
    const text = disk[key];
    if (text == null) return Response.json({ error: "no", code: text === null ? "internal" : "not_found" }, { status: text === null ? 500 : 404 });
    return new Response(text);
  });
  vi.stubGlobal("fetch", fetching);
  vi.stubGlobal("ResizeObserver", Sizes);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return isScroller(this) ? VIEW_PX : this.hasAttribute("data-index") ? rowPx() : 0; });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return isScroller(this) ? VIEW_PX : 0; });
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) { return Number.parseFloat(rowsIn(this)?.style.height || "0"); });
  vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(function (this: Element) { return tops.get(this) ?? 0; });
  vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (this: Element, value: number) {
    tops.set(this, isPage(this) ? value : Math.max(0, Math.min(value, this.scrollHeight - VIEW_PX)));
  });
  Element.prototype.scrollTo = function (this: Element, options?: ScrollToOptions | number) {
    if (typeof options === "object" && options.top !== undefined) this.scrollTop = options.top;
  } as Element["scrollTo"];
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (Element.prototype as Partial<Element>).scrollTo;
});

function show({ folders = [main], initial }: { folders?: ProjectFolder[]; initial?: FilesLocation } = {}) {
  const qc = new QueryClient();
  const onClose = vi.fn();
  let last: FilesLocation | undefined;
  const remember = (location: FilesLocation) => { last = location; };
  const page = (list: ProjectFolder[]) => (
    <QueryClientProvider client={qc}>
      <DeviceReadsProvider value={reads}>
        <DeviceScope client={client} server={serverInfoFor("darwin")}>
          <FilesPage deviceKey={LOCAL_DEVICE} files={{ pmId: 1, initial, folders: list }} onLocationChange={remember} onClose={onClose} />
        </DeviceScope>
      </DeviceReadsProvider>
    </QueryClientProvider>
  );
  const view = render(page(folders));
  return { ...view, qc, onClose, location: () => last!, folders: (next: ProjectFolder[]) => view.rerender(page(next)) };
}
const names = () => within(screen.getByRole("list", { name: "Files" })).getAllByRole("listitem").map((row) => row.textContent);
const press = async (name: string | RegExp) => userEvent.click(await screen.findByRole("button", { name }));
const see = (expected: string[]) => waitFor(() => expect(names()).toEqual(expected));
const TOP = ["src", "README.md", "logo.png"];

describe("the tree", () => {
  it("opens a folder in place, reads only that one, and closes it", async () => {
    show();
    await see(TOP);
    await press("src");
    await see(["src", "deep", "a.md", "README.md", "logo.png"]);
    expect(screen.getByRole("button", { name: "src" })).toHaveAttribute("aria-expanded", "true");
    expect(projectDir.mock.calls.map(([, , relPath]) => relPath)).toEqual(["", "src"]);
    await press("src");
    await see(TOP);
  });

  it("gives each of several folders a line, with the main one open", async () => {
    disk["8:guide.md"] = "Guide";
    show({ folders: [docs, main] });
    await see(["app", ...TOP, "docs"]);
    await press("docs");
    await see(["app", ...TOP, "docs", "guide.md"]);
  });

  it("draws only the lines near the view of a long folder", async () => {
    disk = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`7:f${i}.md`, "x"]));
    show();
    await screen.findByRole("button", { name: "f0.md" });
    expect(names().length).toBeLessThan(60);
  });

  it("says that the only folder is empty or that there is none, without a search", async () => {
    disk = {};
    const view = show();
    expect(await screen.findByText("This folder is empty")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).toBeNull();
    view.folders([]);
    expect(screen.getByText("No folders")).toBeInTheDocument();
  });

  it("tries again after the only folder could not be read, and keeps the button while it does", async () => {
    broken.add("7:");
    show();
    const again = await screen.findByRole("button", { name: "Try again" });
    expect(screen.getByRole("alert")).toHaveTextContent("Can’t open app");
    let release = () => {};
    projectDir.mockImplementationOnce((pmId, folderId, relPath) => new Promise((resolve) => { release = () => resolve({ pmId, folderId, relPath, entries: listing(folderId, relPath), truncated: false, nextCursor: null }); }));
    await userEvent.click(again);
    await waitFor(() => expect(screen.getByRole("button", { name: /Try again/ })).toHaveAttribute("aria-busy", "true"));
    act(() => release());
    await see(TOP);
  });

  it("tries one folder again in its own line, and leaves the rest of the tree alone", async () => {
    show();
    await see(TOP);
    await press("src");
    await see(["src", "deep", "a.md", "README.md", "logo.png"]);
    broken.add("7:src/deep");
    await press("deep");
    await see(["src", "deep", "Can’t open deepTry again", "a.md", "README.md", "logo.png"]);
    const read = projectDir.getMockImplementation()!;
    let release = () => {};
    projectDir.mockClear().mockImplementationOnce((...args) => new Promise((resolve) => { release = () => resolve(read(...args)); }));
    broken.clear();
    await press("Try again");
    await waitFor(() => expect(screen.getByRole("button", { name: /Try again/ })).toHaveAttribute("aria-busy", "true"));
    expect(names()).toContain("a.md");
    await act(async () => release());
    await see(["src", "deep", "b.md", "a.md", "README.md", "logo.png"]);
    expect(projectDir.mock.calls.map(([, , relPath]) => relPath)).toEqual(["src/deep"]);
    expect(screen.getByRole("button", { name: "deep" })).toHaveFocus();
    act(() => screen.getByRole("button", { name: "deep" }).blur());
    expect(document.body).toHaveFocus();
  });

  it("says after the last entry how many a large folder shows", async () => {
    projectDir.mockImplementation(async (pmId, folderId, relPath) => ({ pmId, folderId, relPath, entries: listing(folderId, relPath), truncated: true, nextCursor: null }));
    show();
    await see([...TOP, "Only the first 3 are shown"]);
  });

  it("shows new files when the window is used again and when the computer is back", async () => {
    show();
    await see(TOP);
    disk["7:new.md"] = "New";
    act(() => void window.dispatchEvent(new Event("focus")));
    await see([...TOP, "new.md"]);
    act(() => reads.setState(link("offline"), true));
    delete disk["7:new.md"];
    act(() => reads.setState(link("online"), true));
    await see(TOP);
  });
});

describe("search", () => {
  const field = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Search files" });

  it("finds files in every folder by path, and goes back to the tree when it is cleared", async () => {
    disk["8:a.md"] = "Other";
    show({ folders: [main, docs] });
    await see(["app", ...TOP, "docs"]);
    await userEvent.type(field(), "a.md");
    await see(["app/src/a.md", "docs/a.md"]);
    expect(search).toHaveBeenLastCalledWith(1, null, "a.md", expect.any(AbortSignal));
    await press("Clear");
    expect(field()).toHaveValue("");
    expect(field()).toHaveFocus();
    await see(["app", ...TOP, "docs"]);
  });

  it("says that nothing matches, but not when it stopped early", async () => {
    show();
    await see(TOP);
    await userEvent.type(field(), "zzz");
    expect(await screen.findByText("No matches")).toBeInTheDocument();
    searchLimit = 1;
    await userEvent.clear(field());
    await userEvent.type(field(), "md");
    await see(["README.md", "Only the first 1 are shown"]);
  });

  it("tries a failed search again", async () => {
    broken.add("search");
    show();
    await see(TOP);
    await userEvent.type(field(), "a.md");
    expect(await screen.findByRole("alert")).toHaveTextContent("Can’t search files");
    broken.clear();
    await press(/Try again/);
    await see(["src/a.md"]);
  });

  it("does not show an older answer that arrives late", async () => {
    show();
    await see(TOP);
    const answer = search.getMockImplementation()!;
    let late = () => {};
    search.mockImplementationOnce((...args) => new Promise((resolve) => { late = () => resolve(answer(...args)); }));
    await userEvent.type(field(), "README");
    await waitFor(() => expect(search).toHaveBeenCalledOnce());
    await userEvent.clear(field());
    await userEvent.type(field(), "logo");
    await see(["logo.png"]);
    act(() => late());
    await see(["logo.png"]);
  });
});

describe("a file from the tree", () => {
  it("shows Markdown under its name, and gives the keyboard back to its line", async () => {
    show();
    await see(TOP);
    await press("src");
    await press("a.md");
    expect(await screen.findByText("Alpha")).toHaveProperty("tagName", "STRONG");
    expect(screen.getByRole("heading", { name: "a.md" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back to files" })).toHaveFocus();
    await press("Back to files");
    await see(["src", "deep", "a.md", "README.md", "logo.png"]);
    const line = screen.getByRole("button", { name: "a.md" });
    expect(line).toHaveFocus();
    expect(line).toHaveAttribute("aria-current", "true");
  });

  it("reads the tree again on the way back, so a file that went away is not listed", async () => {
    show();
    await see(TOP);
    await press("README.md");
    await screen.findByText("Read me");
    delete disk["7:README.md"];
    await press("Back to files");
    await see(["src", "logo.png"]);
  });

  it("says that a file is gone without offering to try again", async () => {
    show();
    await see(TOP);
    delete disk["7:README.md"];
    await press("README.md");
    expect(await screen.findByRole("alert")).toHaveTextContent("This file was moved or deleted");
    expect(screen.queryByRole("button", { name: /Try again/ })).toBeNull();
  });

  it("tries again on a press and by itself when the computer is back", async () => {
    show();
    await see(TOP);
    broken.add("link");
    await press("README.md");
    await press(/Try again/);
    expect(await screen.findByRole("alert")).toHaveTextContent("Can’t open README.md");
    expect(fetching).toHaveBeenCalledTimes(2);
    act(() => reads.setState(link("offline"), true));
    broken.clear();
    act(() => reads.setState(link("online"), true));
    expect(await screen.findByText("Read me")).toBeInTheDocument();
  });

  it("shows a picture only after its file answered", async () => {
    show();
    await see(TOP);
    await press("logo.png");
    expect(await screen.findByRole("img", { name: "logo.png" })).toHaveAttribute("src", expect.stringContaining("inline=1"));
    expect(new Headers(fetching.mock.calls[0]![1]!.headers).get("range")).toBe("bytes=0-0");
  });

  it("goes back to the tree when its folder leaves the project", async () => {
    disk["8:guide.md"] = "Guide";
    const view = show({ folders: [main, docs] });
    await see(["app", ...TOP, "docs"]);
    await press("docs");
    await press("guide.md");
    await screen.findByText("Guide");
    view.folders([main]);
    await see(TOP);
  });

  it("copies the text as it was written, and says when that failed", async () => {
    show();
    await see(TOP);
    await press("src");
    await press("a.md");
    await screen.findByText("Alpha");
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, "writeText");
    await user.click(screen.getByRole("button", { name: "Copy" }));
    expect(write).toHaveBeenCalledWith("**Alpha**");
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
    write.mockRejectedValueOnce(new Error("denied"));
    Object.defineProperty(document, "execCommand", { configurable: true, value: () => false });
    await user.click(screen.getByRole("button", { name: "Copied" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t copy");
    await pointerClick(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByText("Couldn’t copy")).toBeNull());
    expect(write).toHaveBeenCalledTimes(3);
    expect(write).toHaveBeenLastCalledWith("**Alpha**");
    Reflect.deleteProperty(document, "execCommand");
  });
});

describe("the text of a file", () => {
  const TEXT = "const a = 1;\n\n# not a heading\n";
  const body = () => document.querySelector<HTMLElement>(".t-panel-body")!;
  const page = () => document.querySelector<HTMLElement>(".t-code-page")!;
  const scroll = (el: HTMLElement, top: number) => {
    Object.defineProperty(el, "scrollHeight", { configurable: true, value: 1000 });
    fireEvent.wheel(el);
    el.scrollTop = top;
    fireEvent.scroll(el);
  };

  it.each(["main.ts", "notes.txt"])("shows %s as it is written, without the switch of Markdown", async (name) => {
    disk = { [`7:${name}`]: TEXT };
    show();
    await see([name]);
    await press(name);
    expect((await screen.findByRole("group", { name })).textContent).toBe(TEXT);
    expect(body()).toHaveAttribute("data-mode", "fill");
    expect(screen.queryByRole("button", { name: "Source" })).toBeNull();
    expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
  });

  it("switches Markdown to its source and back, each at its own place", async () => {
    show();
    await see(TOP);
    await press("README.md");
    await screen.findByText("Read me");
    scroll(body(), 120);
    await press("Source");
    expect(screen.getByRole("button", { name: "Source" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Source" })).toHaveFocus();
    expect(page().textContent).toBe("# Read me");
    expect(page().scrollTop).toBe(0);
    scroll(page(), 300);
    body().scrollTop = 0;
    fireEvent.scroll(body());
    await press("Source");
    expect(screen.getByText("Read me")).toBeInTheDocument();
    expect(body().scrollTop).toBe(120);
    await press("Source");
    expect(page().scrollTop).toBe(300);
  });

  it("comes back to the source with both places", async () => {
    const first = show();
    await see(TOP);
    await press("README.md");
    await screen.findByText("Read me");
    scroll(body(), 120);
    await press("Source");
    scroll(page(), 300);
    const kept = first.location();
    first.unmount();
    show({ initial: kept });
    await screen.findByRole("group", { name: "README.md" });
    expect(page().scrollTop).toBe(300);
    await press("Source");
    expect(body().scrollTop).toBe(120);
  });

  it("starts at the top, and as it reads, for a file that is opened anew", async () => {
    show();
    await see(TOP);
    await press("README.md");
    await screen.findByText("Read me");
    await press("Source");
    scroll(page(), 300);
    await press("Back to files");
    await press("README.md");
    expect(await screen.findByText("Read me")).toBeInTheDocument();
    await press("Source");
    expect(page().scrollTop).toBe(0);
  });

  it("does not show a file as text when it is not", async () => {
    disk = { "7:main.ts": "a\0b" };
    show();
    await see(["main.ts"]);
    await press("main.ts");
    expect(await screen.findByText("Can’t preview this file")).toBeInTheDocument();
    expect(page()).toBeNull();
  });
});

describe("coming back to the page", () => {
  it("restores what was open, the search and how far the tree was scrolled", async () => {
    disk = Object.fromEntries([...Array.from({ length: 200 }, (_, i) => [`7:f${i}.md`, "x"]), ["7:src/a.md", "x"]]);
    const first = show();
    await screen.findByRole("button", { name: "src" });
    await press("src");
    await screen.findByRole("button", { name: "a.md" });
    const scroller = screen.getByRole("list", { name: "Files" }).parentElement!;
    fireEvent.wheel(scroller);
    scroller.scrollTop = 50 * rowPx();
    fireEvent.scroll(scroller);
    const kept = first.location();
    expect(kept).toMatchObject({ folderId: 7, relPath: "", query: "", opened: null, expanded: ["7:", "7:src"], treePosition: { top: 50 * rowPx() } });
    first.unmount();

    show({ initial: kept });
    await screen.findByRole("button", { name: "f50.md" });
    await waitFor(() => expect(screen.getByRole("list", { name: "Files" }).parentElement!.scrollTop).toBe(50 * rowPx()));
  });

  it("comes back to the open file and from there to the tree", async () => {
    const first = show();
    await see(TOP);
    await press("README.md");
    await screen.findByText("Read me");
    const kept = first.location();
    first.unmount();
    show({ initial: kept });
    expect(await screen.findByText("Read me")).toBeInTheDocument();
    await press("Back to files");
    await see(TOP);
  });

  it("opens the folder that was asked for", async () => {
    disk["8:guide.md"] = "Guide";
    show({ folders: [main, docs], initial: { folderId: 8, relPath: "", query: "", opened: null } });
    await see(["app", "docs", "guide.md"]);
  });
});

describe("a file from a conversation", () => {
  const url = "/api/pms/1/files/content?folderId=7&path=README.md";
  const preview = (over: Partial<WorkPanelPreview["file"]> = {}): WorkPanelPreview => ({
    origin: "conversation", held: () => true, returnLabel: null, scope: { client, server: serverInfoFor("darwin") },
    file: { name: "README.md", mime: "text/markdown", size: 10, url, target: { kind: "sent", messageId: 1, index: 0 }, ...over },
  });
  const open = (value: WorkPanelPreview, onBack?: () => void) =>
    render(<QueryClientProvider client={new QueryClient()}><DeviceReadsProvider value={reads}><ReaderPage preview={value} onBack={onBack} onClose={() => {}} /></DeviceReadsProvider></QueryClientProvider>);

  it("shows it, with a way back only when there is one", async () => {
    const back = vi.fn();
    const view = open(preview(), back);
    await screen.findByText("Read me");
    await press("Back");
    expect(back).toHaveBeenCalledOnce();
    view.unmount();
    open(preview());
    await screen.findByText("Read me");
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
  });

  it("says that only the first part is shown", async () => {
    fetching.mockResolvedValue(new Response("Start", { status: 206, headers: { "content-range": `bytes 0-${MAX_PREVIEW_TEXT_BYTES - 1}/${MAX_PREVIEW_TEXT_BYTES + 1}` } }));
    open(preview({ size: MAX_PREVIEW_TEXT_BYTES + 1 }));
    await screen.findByText("Start");
    expect(screen.getByText("Only the first 1 MB is shown")).toBeInTheDocument();
    await press("Source");
    expect(screen.getByText("Only the first 1 MB is shown")).toBeInTheDocument();
  });

  it("comes back to its source and place together with the preview", async () => {
    const value = { ...preview(), reading: { position: { top: 0, left: 0 } } };
    const first = open(value);
    await screen.findByText("Read me");
    await press("Source");
    const code = screen.getByRole("group", { name: "README.md" });
    Object.defineProperty(code, "scrollHeight", { configurable: true, value: 1000 });
    fireEvent.wheel(code);
    code.scrollTop = 80;
    fireEvent.scroll(code);
    first.unmount();
    open({ ...value, returnLabel: "Back" });
    expect((await screen.findByRole("group", { name: "README.md" })).scrollTop).toBe(80);
  });

  it("offers a program for what it cannot show, says when that did not work, and tries again", async () => {
    const run = vi.spyOn(client, "postFileAction").mockRejectedValueOnce(refusal(500)).mockResolvedValueOnce({ target: "copy" } as Awaited<ReturnType<typeof client.postFileAction>>);
    open(preview({ name: "plan.docx", mime: "application/octet-stream" }));
    expect(screen.getByText("Can’t preview this file")).toBeInTheDocument();
    await press("Open");
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t open the file");
    await pointerClick(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/The original file is gone/)).toBeInTheDocument();
    expect(screen.queryByText("Couldn’t open the file")).toBeNull();
    expect(run.mock.calls.map(([, action]) => action)).toEqual(["open", "open"]);
  });

  it("offers nothing for a type that would run when opened, and takes binary text for no text", async () => {
    const view = open(preview({ name: "setup.dmg", mime: "application/octet-stream" }));
    expect(screen.getByText("Can’t preview this file")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
    view.unmount();
    fetching.mockResolvedValue(new Response("a\0b"));
    open(preview());
    expect(await screen.findByText("Can’t preview this file")).toBeInTheDocument();
  });

  describe("its menu", () => {
    const rows = async () => {
      await press("More");
      const found = within(await screen.findByRole("menu")).getAllByRole("menuitem").map((row) => row.textContent);
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      return found;
    };
    const pick = async (name: string) => {
      await press("More");
      await userEvent.click(await screen.findByRole("menuitem", { name }));
    };

    it("saves the file, shows it in its folder and opens it", async () => {
      const run = vi.spyOn(client, "postFileAction").mockResolvedValue({ target: "original" } as Awaited<ReturnType<typeof client.postFileAction>>);
      const saved: string[] = [];
      const onSave = (event: MouseEvent) => {
        const link = (event.target as Element).closest("a");
        if (!link) return;
        event.preventDefault();
        saved.push(link.download, link.getAttribute("href")!);
      };
      window.addEventListener("click", onSave);
      onTestFinished(() => window.removeEventListener("click", onSave));
      open(preview());
      await screen.findByText("Read me");
      expect(await rows()).toEqual(["Download", "Show in Finder", "Open with default app"]);
      await pick("Download");
      expect(saved).toEqual(["README.md", url]);
      await pick("Show in Finder");
      await pick("Open with default app");
      expect(run.mock.calls.map(([, action]) => action)).toEqual(["reveal", "open"]);
      expect(screen.getByRole("button", { name: "More" })).toHaveFocus();
    });

    it("leaves out what would run when opened, what this computer cannot do and what has no original", async () => {
      const risky = open(preview({ name: "setup.dmg", mime: "application/octet-stream" }));
      expect(await rows()).toEqual(["Download", "Show in Finder"]);
      risky.unmount();
      const elsewhere = open({ ...preview(), scope: { client, server: serverInfoFor("linux") } });
      await screen.findByText("Read me");
      expect(await rows()).toEqual(["Download"]);
      elsewhere.unmount();
      open(preview({ target: null }));
      await screen.findByText("Read me");
      expect(await rows()).toEqual(["Download"]);
    });

    it("keeps only Download where nothing may be changed, and goes away with the connection or the file", async () => {
      const view = open(preview());
      await screen.findByText("Read me");
      act(() => reads.setState(link("online", false), true));
      expect(await rows()).toEqual(["Download"]);
      act(() => reads.setState(link("offline"), true));
      expect(screen.queryByRole("button", { name: "More" })).toBeNull();
      view.unmount();
      act(() => reads.setState(link("online"), true));
      delete disk["7:README.md"];
      open(preview());
      await screen.findByText("This file was moved or deleted");
      expect(screen.queryByRole("button", { name: "More" })).toBeNull();
    });
  });
});
