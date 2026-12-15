// 文件预览窗：按类型选渲染方式、大文件截断、下载 / 在 Finder 中显示 / 用默认程序打开三个按钮（components/FilePreview.tsx）。
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { API_PATHS, MAX_PREVIEW_CSV_ROWS, MAX_PREVIEW_TEXT_BYTES, sentFileMime, serverInfoFor, type FileActionResponse } from "../shared/index.ts";
import { WorkPanelReader } from "./components/WorkPanelFilePreview.tsx";
import { AttachmentList } from "./components/Attachments.tsx";
import { FilePreview, type PreviewFile } from "./components/FilePreview.tsx";
import { HEADER_ICON } from "./limits.ts";
import { ServerInfoProvider } from "./server-info.tsx";

const highlight = vi.hoisted(() => vi.fn());
vi.mock("./highlight.ts", () => ({ highlightHtml: highlight }));

const ID = "0123456789abcdef";

function file(name: string, over: Partial<PreviewFile> = {}): PreviewFile {
  return { name, mime: sentFileMime(name), size: 100, url: API_PATHS.sentFile(ID, name), target: { kind: "sent", messageId: 5, index: 0 }, ...over };
}

function show(f: PreviewFile) {
  return render(<FilePreview file={f} open onOpenChange={() => {}} />);
}

interface Reply {
  status?: number;
  body?: string | object;
}
let calls: { url: string; method: string; headers: Record<string, string> }[];
let textBody: string;
let actionReply: Reply;

beforeEach(() => {
  calls = [];
  textBody = "";
  actionReply = { body: { target: "original" } satisfies FileActionResponse };
  highlight.mockReset();
  highlight.mockImplementation(async (code: string) => `<pre class="shiki"><code>${code.split("\n").map((l) => `<span class="line">${l}</span>`).join("\n")}</code></pre>`);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ url, method, headers: (init?.headers ?? {}) as Record<string, string> });
      if (method === "POST") {
        const body = typeof actionReply.body === "string" ? actionReply.body : JSON.stringify(actionReply.body ?? {});
        return new Response(body, { status: actionReply.status ?? 200 });
      }
      return new Response(textBody, { status: 200 });
    }),
  );
});

afterEach(() => vi.unstubAllGlobals());

const user = userEvent.setup();

async function openFileActions() {
  await user.click(screen.getByRole("button", { name: "File actions" }));
}

const NEGATIVE_MARGIN = /(?:^|\s)-m[lxy]?-/;

describe("Work panel reader", () => {
  it.each(["side", "page"] as const)("puts the view toggle and Copy in the filename header as icon buttons in %s layout", async layout => {
    render(<WorkPanelReader layout={layout} file={file("README.md")} onClose={vi.fn()} onBack={vi.fn()} />);
    const header = screen.getByRole("heading", { name: "README.md" }).closest("header")!;
    await user.click(await within(header).findByRole("button", { name: "Show source" }));
    const order = within(header).getAllByRole("button").map(b => b.getAttribute("aria-label"));
    const expected = layout === "side" ? ["Back", "Show preview", "Copy", "File actions", "Expand", "Close work panel"] : ["Back", "Show preview", "Copy", "File actions"];
    expect(order).toEqual(expected);
    for (const name of ["Show preview", "Copy"]) {
      const button = within(header).getByRole("button", { name });
      expect(button).toHaveAttribute("title", name);
      expect(button.textContent).toBe("");
      expect(button.querySelector("svg")).toHaveClass(HEADER_ICON.className);
    }
    if (layout === "side") expect(within(header).getByRole("button", { name: "Expand" }).querySelector("svg")).toHaveClass(HEADER_ICON.className);
  });

  it.each([
    { name: "README.md", body: "# Heading\n\nBody" },
    { name: "index.ts", body: "export const ok = 1;\n" },
    { name: "shot.png", body: "" },
  ])("leaves no bar between the header and the content when there is no status ($name)", async ({ name, body }) => {
    textBody = body;
    render(<WorkPanelReader layout="side" file={file(name)} onClose={vi.fn()} />);
    const panel = screen.getByRole("complementary", { name });
    if (!name.endsWith(".png")) await within(panel).findByRole("button", { name: "Copy" });
    expect(panel.querySelector("[data-file-subbar]")).toBeNull();
    expect(panel.querySelector("[data-file-status]")).toBeNull();
    expect(within(panel).getByRole("status")).toHaveClass("sr-only");
    expect(within(panel).getByRole("status")).toBeEmptyDOMElement();
    for (const button of within(panel).getAllByRole("button")) expect(button.className).not.toMatch(NEGATIVE_MARGIN);
  });

  it("centers the Markdown column and fades only text views at the scroll edge", async () => {
    textBody = "# Heading\n\nBody";
    render(<WorkPanelReader layout="side" file={file("README.md")} onClose={vi.fn()} />);
    const column = (await screen.findByRole("heading", { level: 1, name: "Heading" })).closest("[data-preview-markdown]")!;
    expect(column).toHaveClass("mx-auto", "w-full", "max-w-[46rem]");
    expect(column.parentElement).toHaveAttribute("data-file-scroll");
    expect(column.parentElement).toHaveClass("page-fade", "overflow-auto");
    await user.click(screen.getByRole("button", { name: "Show source" }));
    expect(document.querySelector("[data-preview-code]")!.parentElement).toHaveClass("page-fade");
  });

  it("keeps CSV's sticky header in an unmasked scroll box and shows the row count as a status line", async () => {
    textBody = "a,b\n1,2";
    render(<WorkPanelReader layout="side" file={file("t.csv")} onClose={vi.fn()} />);
    const table = await screen.findByRole("table");
    const scroller = table.closest("[data-file-scroll]")!;
    expect(scroller).not.toHaveClass("page-fade");
    expect(table.querySelector("thead th")!.className).toContain("sticky");
    const status = screen.getByRole("status");
    expect(status).toHaveAttribute("data-file-status");
    expect(status).toHaveTextContent("1 row");
    expect(status.nextElementSibling).toBe(scroller);
  });

  it("expands into a dialog whose header carries the same icon controls beside Close", async () => {
    textBody = "# Heading\n\nBody";
    render(<WorkPanelReader layout="side" file={file("README.md")} onClose={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: "Expand" }));
    const dialog = screen.getByRole("dialog", { name: "README.md" });
    await within(dialog).findByRole("heading", { level: 1, name: "Heading" });
    const toolbar = dialog.querySelector("[data-file-toolbar]")!;
    expect(within(toolbar as HTMLElement).getAllByRole("button").map(b => b.getAttribute("aria-label"))).toEqual(["Show source", "Copy", "File actions"]);
    const header = toolbar.closest("header")!;
    expect(header).toHaveClass("flex", "h-11", "border-b");
    expect(header.querySelector("h2")).toHaveAttribute("title", "README.md");
    expect(header.querySelector("h2")).toHaveClass("min-w-0", "flex-1", "truncate");
    expect(within(header).getAllByRole("button").map(b => b.getAttribute("aria-label"))).toEqual(["Show source", "Copy", "File actions", "Close"]);
    expect(dialog.className).toContain("w-[min(90vw,54rem)]");
    expect(dialog.querySelector("[data-file-subbar]")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /^Open$/ })).toBeNull();
  });

  it("presents downloads and local file actions as compact left-aligned menu items", async () => {
    render(<WorkPanelReader layout="side" file={file("shot.png")} onClose={vi.fn()} />);
    await openFileActions();
    for (const action of [
      screen.getByRole("link", { name: "Download" }),
      screen.getByRole("button", { name: "Show in Finder" }),
      screen.getByRole("button", { name: "Open" }),
    ]) {
      expect(action).toHaveClass("justify-start", "h-8");
      expect(action).not.toHaveClass("btn-raised");
    }
  });
});

describe("按类型选渲染方式", () => {
  it("Markdown：渲染成居中的排版列，限制行宽（46rem，与聊天列同宽），可以切到源码再切回来", async () => {
    textBody = "# 标题\n\n正文 **加粗**";
    show(file("说明.md", { mime: "text/markdown" }));
    expect(await screen.findByRole("heading", { level: 1, name: "标题" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1 }).closest("[data-preview-markdown]")).toHaveClass("mx-auto", "max-w-[46rem]");
    await user.click(screen.getByRole("button", { name: "Show source" }));
    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
    await waitFor(() => expect(highlight).toHaveBeenCalledWith(textBody, "markdown", false));
    expect(document.querySelector("[data-preview-code]")).toHaveTextContent("# 标题");
    await user.click(screen.getByRole("button", { name: "Show preview" }));
    expect(await screen.findByRole("heading", { level: 1, name: "标题" })).toBeInTheDocument();
  });

  it("代码：按需加载 Shiki 上色（带语言），每行一个 .line（行号靠 CSS 计数），上色前先显示纯文本", async () => {
    textBody = "const a = 1;\nconst b = 2;";
    let release!: (html: string) => void;
    highlight.mockImplementationOnce(() => new Promise<string>((resolve) => (release = resolve)));
    show(file("a.ts"));
    const code = await waitFor(() => {
      const el = document.querySelector("[data-preview-code]");
      expect(el).toHaveTextContent("const a = 1;");
      return el!;
    });
    expect(code.querySelectorAll(".line")).toHaveLength(2);
    await waitFor(() => expect(highlight).toHaveBeenCalledWith(textBody, "typescript", false));
    release('<pre class="shiki"><code><span class="line">HL1</span>\n<span class="line">HL2</span></code></pre>');
    await waitFor(() => expect(document.querySelector("[data-preview-code]")).toHaveTextContent("HL1"));
  });

  it("纯文本（.txt、.log）：不加载 Shiki，只有行号", async () => {
    textBody = "第一行\n第二行\n第三行";
    show(file("a.txt"));
    await waitFor(() => expect(document.querySelector("[data-preview-code]")).toHaveTextContent("第二行"));
    expect(document.querySelectorAll("[data-preview-code] .line")).toHaveLength(3);
    expect(highlight).not.toHaveBeenCalled();
  });

  it("代码有复制按钮，复制的是显示的文字", async () => {
    textBody = '{"a":1}';
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    show(file("a.json"));
    await user.click(await screen.findByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith('{"a":1}');
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("大文本：超过 1 MB 只取前 1 MB（Range 请求），写明只显示前 1 MB；服务端不理 Range 也只显示前 1 MB", async () => {
    textBody = "a".repeat(MAX_PREVIEW_TEXT_BYTES + 500);
    show(file("big.txt", { size: MAX_PREVIEW_TEXT_BYTES + 500 }));
    await screen.findByText(/showing the first 1 MB/);
    expect(calls[0]!.headers.range).toBe(`bytes=0-${MAX_PREVIEW_TEXT_BYTES - 1}`);
    await waitFor(() => expect(document.querySelector("[data-preview-code] .line")!.textContent!.trimEnd().length).toBe(MAX_PREVIEW_TEXT_BYTES));
  });

  it("不超过 1 MB 的文本：不带 Range，没有截断提示", async () => {
    textBody = "hi";
    show(file("small.txt", { size: 2 }));
    await waitFor(() => expect(document.querySelector("[data-preview-code]")).toHaveTextContent("hi"));
    expect(calls[0]!.headers.range).toBeUndefined();
    expect(screen.queryByText(/只显示前/)).toBeNull();
  });

  it("uses the current range response when a project file grows after listing", async () => {
    const limit = MAX_PREVIEW_TEXT_BYTES;
    vi.stubGlobal("fetch", vi.fn(async () => new Response("a".repeat(limit), {
      status: 206, headers: { "content-range": `bytes 0-${limit - 1}/${limit + 1}` },
    })));
    show(file("run.log", { size: 8, target: { kind: "project", pmId: 1, folderId: 2, relPath: "run.log" } }));
    expect(await screen.findByText(/showing the first 1 MB/)).toBeInTheDocument();
  });

  it("renders an empty project file if it was truncated after listing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 416, headers: { "content-range": "bytes */0" } })));
    show(file("run.log", { size: 8, target: { kind: "project", pmId: 1, folderId: 2, relPath: "run.log" } }));
    await waitFor(() => expect(document.querySelector("[data-preview-code]")).toHaveTextContent(/^$/));
  });

  it("CSV：表格，表头固定，只显示前 1000 行并写明总行数", async () => {
    textBody = ["名字,数", ...Array.from({ length: 2500 }, (_, i) => `n${i},${i}`)].join("\n");
    show(file("数据.csv", { size: textBody.length }));
    const table = await screen.findByRole("table");
    expect(within(table).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["名字", "数"]);
    expect(table.querySelector("thead th")!.className).toContain("sticky");
    // 滚的是外面那个内容框（表格自己不再套一层滚动）：表头才粘得住，预览窗也才能跟着表的大小走
    expect(table.closest("[data-preview-table]")!.className).not.toContain("overflow");
    expect(table.closest("[data-preview-table]")!.parentElement!.className).toContain("overflow-auto");
    expect(screen.getByRole("dialog").className).not.toContain("h-[90vh]");
    expect(within(table).getAllByRole("row")).toHaveLength(MAX_PREVIEW_CSV_ROWS + 1);
    expect(screen.getByText("2500 rows, showing the first 1000")).toBeInTheDocument();
    expect(calls[0]!.headers.range).toBeUndefined();
  });

  it("CSV 行数不多：只写总行数；TSV 按制表符分", async () => {
    textBody = "a\tb\n1\t2";
    show(file("t.tsv"));
    const table = await screen.findByRole("table");
    expect(within(table).getAllByRole("cell").map((c) => c.textContent)).toEqual(["1", "2"]);
    expect(screen.getByText("1 row")).toBeInTheDocument();
  });

  it("PDF：iframe 放浏览器自带的查看器，地址带 ?inline=1，不加 sandbox 属性（加了 Chrome 渲染不出）", () => {
    show(file("报告.pdf"));
    const frame = document.querySelector<HTMLIFrameElement>('iframe[title="报告.pdf"]')!;
    expect(frame).toHaveAttribute("src", `${API_PATHS.sentFile(ID, "报告.pdf")}?inline=1`);
    expect(frame).not.toHaveAttribute("sandbox");
    expect(calls).toEqual([]);
    // 内嵌的查看器自己没有大小：预览窗开到接近全屏
    expect(screen.getByRole("dialog").className).toContain("h-[90vh]");
  });

  it("HTML：iframe sandbox 只有 allow-scripts（没有 allow-same-origin）", () => {
    show(file("页面.html"));
    const frame = document.querySelector<HTMLIFrameElement>('iframe[title="页面.html"]')!;
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame).toHaveAttribute("src", `${API_PATHS.sentFile(ID, "页面.html")}?inline=1`);
  });

  it("视频、音频：原生播放器", () => {
    const { unmount } = show(file("a.mp4"));
    expect(document.querySelector("video")).toHaveAttribute("src", `${API_PATHS.sentFile(ID, "a.mp4")}?inline=1`);
    expect(document.querySelector("video")).toHaveAttribute("controls");
    expect(document.querySelector("video")).toHaveAttribute("preload", "metadata");
    expect(document.querySelector("video")).toHaveAttribute("playsinline");
    unmount();
    show(file("a.mp3"));
    expect(document.querySelector("audio")).toHaveAttribute("src", `${API_PATHS.sentFile(ID, "a.mp3")}?inline=1`);
  });

  it("图片：大图", () => {
    show(file("a.png"));
    const img = screen.getByRole("img", { name: "a.png" });
    expect(img).toHaveAttribute("src", `${API_PATHS.sentFile(ID, "a.png")}?inline=1`);
    expect(img.className).toContain("object-contain");
  });

  it("其他类型：只有文件信息和按钮，不发请求", async () => {
    show(file("a.zip", { size: 2048 }));
    expect(screen.getByText("2.0 KB")).toBeInTheDocument();
    await openFileActions();
    expect(screen.getByRole("button", { name: /Show in Finder/ })).toBeInTheDocument();
    expect(calls).toEqual([]);
  });

  it("读文件失败：写原因", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 404 })));
    show(file("a.txt"));
    expect(await screen.findByText(/Can't read this file/)).toBeInTheDocument();
  });
});

describe("三个按钮", () => {
  it("下载：链接到文件，带 download", async () => {
    show(file("报告.pdf"));
    await openFileActions();
    const link = screen.getByRole("link", { name: /Download/ });
    expect(link).toHaveAttribute("href", API_PATHS.sentFile(ID, "报告.pdf"));
    expect(link).toHaveAttribute("download", "报告.pdf");
  });

  it("在 Finder 中显示、用默认程序打开：POST 对应接口", async () => {
    show(file("报告.pdf"));
    await openFileActions();
    await user.click(screen.getByRole("button", { name: /Show in Finder/ }));
    await user.click(screen.getByRole("button", { name: /^Open$/ }));
    expect(calls.filter((c) => c.method === "POST").map((c) => c.url)).toEqual([API_PATHS.sentFileAction(5, 0, "reveal"), API_PATHS.sentFileAction(5, 0, "open")]);
  });

  it("上传的附件：走附件接口", async () => {
    show(file("a.pdf", { target: { kind: "upload", id: ID } }));
    await openFileActions();
    await user.click(screen.getByRole("button", { name: /^Open$/ }));
    expect(calls.at(-1)!.url).toBe(API_PATHS.attachmentAction(ID, "open"));
  });

  it("不在白名单里的类型（.sh、.py、.terminal、没有扩展名）：“用默认程序打开”点不了，“在 Finder 中显示”可以；白名单里的都能点", async () => {
    for (const name of ["run.sh", "a.py", "a.terminal", "a.fileloc", "noext"]) {
      const { unmount } = show(file(name));
      await openFileActions();
      expect(screen.getByRole("button", { name: /^Open$/ }), name).toBeDisabled();
      unmount();
    }
    for (const name of ["a.pdf", "A.DOCX", "a.txt"]) {
      const { unmount } = show(file(name));
      await openFileActions();
      expect(screen.getByRole("button", { name: /^Open$/ }), name).toBeEnabled();
      unmount();
    }
    show(file("run.sh"));
    await openFileActions();
    await user.click(screen.getByRole("button", { name: /Show in Finder/ }));
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/reveal"))).toBe(true);
  });

  it("服务端拒绝：把原因写出来", async () => {
    actionReply = { status: 403, body: { error: "这个类型打开可能会直接运行，只能在 Finder 中显示" } };
    show(file("tool.pdf"));
    await openFileActions();
    await user.click(screen.getByRole("button", { name: /^Open$/ }));
    expect(await screen.findByText("这个类型打开可能会直接运行，只能在 Finder 中显示")).toBeInTheDocument();
  });

  it("用的是副本时说一声", async () => {
    actionReply = { body: { target: "copy" } };
    show(file("a.pdf"));
    await openFileActions();
    await user.click(screen.getByRole("button", { name: /Show in Finder/ }));
    expect(await screen.findByText("The original file is gone. Showing the copy saved when it was sent")).toBeInTheDocument();
  });

  it("没有 target（找不到对应的消息）：只有下载", async () => {
    show(file("a.pdf", { target: null }));
    await openFileActions();
    expect(screen.getByRole("link", { name: /Download/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Finder/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /默认程序/ })).toBeNull();
  });

  it("服务端不是 macOS（Linux 服务器）：没有“在 Finder 中显示”“用默认程序打开”，只有下载", async () => {
    render(
      <ServerInfoProvider value={serverInfoFor("linux")}>
        <FilePreview file={file("a.pdf")} open onOpenChange={() => {}} />
      </ServerInfoProvider>,
    );
    await openFileActions();
    expect(screen.getByRole("link", { name: /Download/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Finder/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /默认程序/ })).toBeNull();
  });

  it("标题是文件名，关闭按钮在", () => {
    show(file("报告.pdf"));
    expect(screen.getByRole("dialog", { name: "报告.pdf" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  });
});

describe("消息里的视频附件", () => {
  const MB = 1024 * 1024;
  const attachment = (name: string) => ({ id: ID, name, path: `/uploads/${ID}/${name}`, size: 38 * MB, mime: "application/octet-stream" });

  it.each(["录屏.mov", "clip.mp4", "clip.m4v", "clip.webm"])("%s：卡片是视频第一帧（只取元数据、静音），点开用原生播放器", async (name) => {
    render(<AttachmentList attachments={[attachment(name)]} />);
    const card = screen.getByRole("button", { name: new RegExp(name.replace(".", "\\.")) });
    const thumb = card.querySelector("video")!;
    expect(thumb).toHaveAttribute("src", `${API_PATHS.upload(ID, name)}?inline=1#t=0.1`);
    expect(thumb).toHaveAttribute("preload", "metadata");
    expect(thumb.muted).toBe(true);
    expect(thumb).not.toHaveAttribute("controls");
    expect(within(card).getByText("38 MB")).toBeInTheDocument();
    await user.click(card);
    const player = within(screen.getByRole("dialog")).getByLabelText(name, { selector: "video" });
    expect(player).toHaveAttribute("src", `${API_PATHS.upload(ID, name)}?inline=1`);
    expect(player).toHaveAttribute("controls");
    expect(player).toHaveAttribute("preload", "metadata");
  });

  it("图片、别的文件不放 <video>", () => {
    render(<AttachmentList attachments={[attachment("a.png"), attachment("a.pdf")]} />);
    expect(document.querySelector("video")).toBeNull();
  });
});
