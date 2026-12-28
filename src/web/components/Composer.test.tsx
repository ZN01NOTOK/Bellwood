import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as shared from "../../shared/index.ts";
import { App } from "../App.tsx";
import * as composerSuggest from "../composer-suggest.ts";
import * as selectors from "../selectors.ts";
import {
  FakeApi,
  FakeWebSocket,
  installFakeWebSocket,
  makeConvSnapshot,
  makeMessage,
  makePm,
  makeSession,
  makeSnapshot,
  makeToolMessage,
  makeUserMessage,
  makeWorkerConversation,
  messageChange,
  sessionChange,
} from "../test-utils.ts";
import { NOTICE_AUTO_HIDE_MS, uploadThenSend, type StagedFiles } from "../upload.ts";
import { Composer } from "./Composer.tsx";
import * as messagesModule from "../markdown-files.ts";
import { MessageBubble } from "./Messages.tsx";
import { defaultLookOf } from "../../shared/slimes.ts";
import { localClient } from "../client.ts";
import { ErrorNotice } from "../format.ts";
import { pointerClick } from "../test-pointer.ts";
import { SETTLE_MS } from "../limits.ts";

beforeAll(async () => { await import("../next/index.tsx"); });

const staging = (over: Partial<StagedFiles> = {}): StagedFiles => ({
  owner: "o",
  files: [],
  busy: false,
  notice: null,
  add: vi.fn(),
  remove: vi.fn(),
  removeSent: vi.fn(),
  dismissNotice: vi.fn(),
  track: vi.fn(),
  ...over,
});

const setup = (over: Partial<StagedFiles> = {}) =>
  render(<Composer value="第一行\n第二行" placeholder="发消息" staging={staging(over)} onChange={() => {}} onSend={() => {}} />);

describe("Composer 布局", () => {
  it("keeps + and Send the same 32px size: + is a ghost icon button in the body color with a 16px plus, Send a round button with a thin arrow", () => {
    setup();
    const attach = screen.getByRole("button", { name: "Add files" });
    const send = screen.getByRole("button", { name: "Send" });
    expect(attach).toHaveClass("text-foreground", "hover:bg-hover");
    expect(attach.className).not.toMatch(/(^|\s)bg-/);
    for (const el of [attach, send]) expect(el).toHaveClass("size-8", "rounded-pill");
    expect(attach.querySelector("svg")).toHaveClass("size-4");
    expect(attach.querySelector("svg")).toHaveAttribute("stroke-width", "1.75");
    expect(send).toHaveClass("send-button");
    expect(send.className).not.toMatch(/btn-solid|btn-slot/);
    expect(send.querySelector("svg")).toHaveAttribute("stroke-width", "1.75");
    expect(attach.closest(".composer-frame")).not.toBeNull();
  });

  it("puts the empty draft on the top row across the frame, with + and Send on the row below", () => {
    const { container } = render(<Composer value="" placeholder="发消息" staging={staging()} onChange={() => {}} onSend={() => {}} />);
    const frame = container.firstElementChild as HTMLElement;
    expect(frame).toHaveAttribute("data-multiline", "false");
    const box = screen.getByRole("textbox", { name: "Message" });
    const attach = screen.getByRole("button", { name: "Add files" });
    const send = screen.getByRole("button", { name: "Send" });
    expect(attach.parentElement).toBe(box.parentElement);
    expect(send.parentElement?.parentElement).toBe(box.parentElement);
    expect(box).toHaveClass("col-start-1", "col-end-4", "row-start-1", "h-10");
    expect(attach).toHaveClass("col-start-1", "row-start-2");
    expect(send.parentElement).toHaveClass("col-start-3", "row-start-2", "justify-self-end");
    expect(box.compareDocumentPosition(attach) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(attach.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("有待发文件时按多行布局：文字区占满一行，回形针在左、发送在右落到下一行；文件小条在文字上方", () => {
    const { container } = setup({ files: [{ key: "a", file: new File(["x"], "a.txt") }] });
    expect(container.firstElementChild).toHaveAttribute("data-multiline", "true");
    const box = screen.getByRole("textbox", { name: "Message" });
    const attach = screen.getByRole("button", { name: "Add files" });
    const send = screen.getByRole("button", { name: "Send" });
    expect(box).toHaveClass("w-full", "col-end-4", "col-start-1", "row-start-1");
    expect(attach).toHaveClass("col-start-1", "row-start-2");
    expect(send.parentElement).toHaveClass("col-start-3", "row-start-2", "justify-self-end");
    const list = screen.getByRole("list", { name: "Files to send" });
    expect(list.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("待发的视频（.mov、.mp4）用摄像机图标，别的文件用文件图标", () => {
    setup({ files: [{ key: "a", file: new File(["x"], "录屏.mov") }, { key: "b", file: new File(["x"], "clip.MP4") }, { key: "c", file: new File(["x"], "a.txt") }] });
    const icons = screen.getAllByRole("listitem").map((li) => li.querySelector("svg path")!.getAttribute("d"));
    expect(icons[0]).toBe(icons[1]);
    expect(icons[2]).not.toBe(icons[0]);
  });

  it("keeps a file chip at its own height beside a staged image", () => {
    setup({ files: [
      { key: "image", file: new File(["image"], "shot.png"), previewUrl: "blob:shot" },
      { key: "text", file: new File(["notes"], "notes.md") },
    ] });
    const list = screen.getByRole("list", { name: "Files to send" });
    expect(within(list).getByRole("img", { name: "shot.png" })).toBeVisible();
    expect(within(list).getByText("notes.md")).toBeVisible();
    expect(list).toHaveClass("items-center");
  });

  it("starts the pending files on the draft's text edge (files 20px, text 12px inside an 8px row inset)", () => {
    setup({ files: [{ key: "a", file: new File(["x"], "a.txt") }] });
    expect(screen.getByRole("list", { name: "Files to send" })).toHaveClass("px-5");
    const box = screen.getByRole("textbox", { name: "Message" });
    expect(box).toHaveClass("px-3");
    expect(box.parentElement).toHaveClass("px-2");
  });

  it("keeps the same textarea and its focus when a newline moves the controls down", () => {
    const view = (value: string) => <Composer value={value} placeholder="Message" staging={staging()} onChange={() => {}} onSend={() => {}} />;
    const { container, rerender } = render(view("One line"));
    const box = screen.getByRole("textbox");
    box.focus();
    rerender(view("First line\nSecond line"));
    expect(container.firstElementChild).toHaveAttribute("data-multiline", "true");
    expect(screen.getByRole("textbox")).toBe(box);
    expect(box).toHaveFocus();
    expect(box).toHaveClass("col-start-1", "col-end-4");
    expect(screen.getByRole("button", { name: "Add files" })).toHaveClass("row-start-2");
    rerender(view("One line"));
    expect(container.firstElementChild).toHaveAttribute("data-multiline", "false");
    expect(box).toHaveFocus();
  });

  it("keeps the controls in place until composition ends and keeps the committed text", () => {
    const onChange = vi.fn();
    const onSend = vi.fn();
    const staged = staging();
    const view = (value: string) => <Composer value={value} placeholder="Message" staging={staged} onChange={onChange} onSend={onSend} />;
    const { container, rerender } = render(view("草稿"));
    const box = screen.getByRole("textbox");
    box.focus();
    fireEvent.compositionStart(box);
    fireEvent.input(box, { target: { value: "草稿\n输入法" }, inputType: "insertCompositionText", isComposing: true });
    expect(onChange).toHaveBeenLastCalledWith("草稿\n输入法");
    rerender(view("草稿\n输入法"));
    fireEvent.keyDown(box, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    expect(box).toHaveValue("草稿\n输入法");
    expect(container.firstElementChild).toHaveAttribute("data-multiline", "false");
    fireEvent.compositionEnd(box, { data: "输入法" });
    expect(container.firstElementChild).toHaveAttribute("data-multiline", "true");
    expect(box).toHaveValue("草稿\n输入法");
    expect(box).toHaveFocus();
  });

  it("停止键和发送键在同一个位置、同样大小（单行和多行都在按钮组里）", () => {
    const stop = { busy: true, stopping: false, failed: false, onStop: vi.fn() };
    for (const files of [[], [{ key: "a", file: new File(["x"], "a.txt") }]]) {
      const { unmount } = render(
        <Composer value="" placeholder="发消息" staging={staging({ files: [...files] })} stop={stop as never} onChange={() => {}} onSend={() => {}} />,
      );
      const btn = screen.queryByRole("button", { name: "Stop" });
      if (files.length === 0) {
        expect(btn).toHaveClass("size-8", "rounded-pill", "send-button");
        expect(btn?.parentElement).toHaveClass("col-start-3", "row-start-2");
      } else {
        expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument(); // 有待发文件：不是停止
      }
      unmount();
    }
  });

  it("keeps the message caret and toolbar controls in the native tab order", async () => {
    const user = userEvent.setup();
    render(
      <Composer value="Sample draft" placeholder="Message"
        staging={staging()} onChange={() => {}} onSend={() => {}} />,
    );
    const input = screen.getByRole("textbox", { name: "Message" });
    expect(input).toHaveClass("caret-foreground");
    await user.tab();
    expect(input).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "Add files" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "Send" })).toHaveFocus();
  });

  it("发送键状态：空输入且无附件时不可点（中性灰），有内容时变为强调色且可点，空变有内容时触发轻微回弹动效类", () => {
    const { rerender } = render(<Composer value="" placeholder="发消息" staging={staging()} onChange={() => {}} onSend={() => {}} />);
    const send = screen.getByRole("button", { name: "Send" });
    expect(send).toBeDisabled();
    expect(send.className).not.toContain("composer-send-bounce");

    // 从空变有内容：可点，并带回弹动效类
    rerender(<Composer value="新输入" placeholder="发消息" staging={staging()} onChange={() => {}} onSend={() => {}} />);
    expect(send).toBeEnabled();
    expect(send.className).toContain("composer-send-bounce");

    // 继续打字：可点，保持已触发状态，不重新抖动
    rerender(<Composer value="新输入继续打字" placeholder="发消息" staging={staging()} onChange={() => {}} onSend={() => {}} />);
    expect(send).toBeEnabled();

    // 清空：恢复不可点，移除动效类
    rerender(<Composer value="" placeholder="发消息" staging={staging()} onChange={() => {}} onSend={() => {}} />);
    expect(send).toBeDisabled();
    expect(send.className).not.toContain("composer-send-bounce");

    // 仅添加待发文件也是有内容：发送键可点
    rerender(
      <Composer
        value=""
        placeholder="发消息"
        staging={staging({ files: [{ key: "f1", file: new File(["x"], "f.txt") }] })}
        onChange={() => {}}
        onSend={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  });

  it("发送中：文字框只读，两个按钮都锁住", () => {
    setup({ busy: true });
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveAttribute("readonly");
    expect(screen.getByRole("button", { name: "Add files" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  });

  it("文字框关闭系统自动拼写检查、自动纠错与自动大写（防 macOS AppleSpell 同步扫描卡顿）", () => {
    setup();
    const box = screen.getByRole("textbox", { name: "Message" });
    expect(box).toHaveAttribute("spellcheck", "false");
    expect(box).toHaveAttribute("autocorrect", "off");
    expect(box).toHaveAttribute("autocapitalize", "off");
  });

  it("keeps the chat still while typing and its input still during background Worker updates", async ({ onTestFinished }) => {
    const user = userEvent.setup();
    const snap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      conversations: [
        makeConvSnapshot(
          [
            makeUserMessage({ id: 1, text: "你好", status: "replied", createdAt: 1_000 }),
            makeToolMessage({ id: 2, text: "Read App.tsx", createdAt: 3_000 }),
            makeMessage({ id: 3, text: "**加粗回复** `code`", createdAt: 6_000 }),
          ],
          { conversation: { id: 1, pmId: 1, title: "小林" } },
        ),
        makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 30, pmId: 1 }) }),
      ],
      sessions: [
        makeSession({ sessionId: 1, conversationId: 1, pmId: 1, activity: "idle" }),
        makeSession({ sessionId: 2, conversationId: 30, activity: "working" }),
      ],
    });
    const api = new FakeApi(snap);
    api.install();
    installFakeWebSocket();
    window.location.hash = "#/c/1";
    const parseSpy = vi.spyOn(shared, "linkNodesOf");
    const workedForSpy = vi.spyOn(selectors, "workedForMsOf");
    const displayTextSpy = vi.spyOn(messagesModule, "displayText");
    const attachmentsSpy = vi.spyOn(shared, "attachmentsOf");
    const { unmount } = await act(async () => render(<App />));
    onTestFinished(() => {
      unmount();
      window.location.hash = "";
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    act(() => FakeWebSocket.last.open());
    await screen.findByText("加粗回复");

    for (const spy of [parseSpy, workedForSpy, displayTextSpy, attachmentsSpy]) {
      expect(spy).toHaveBeenCalled();
      spy.mockClear();
    }

    const box = screen.getByRole("textbox", { name: "Message" });
    const suggestSpy = vi.spyOn(composerSuggest, "useComposerSuggest");
    await user.type(box, "正在输入一段长文字测试延迟");
    expect(suggestSpy).toHaveBeenCalled();
    suggestSpy.mockClear();
    expect(parseSpy).not.toHaveBeenCalled();
    expect(workedForSpy).not.toHaveBeenCalled();
    expect(displayTextSpy).not.toHaveBeenCalled();
    expect(attachmentsSpy).not.toHaveBeenCalled();

    act(() => {
      FakeWebSocket.last.push(sessionChange(10, makeSession({ sessionId: 2, conversationId: 30, activity: "working", step: { type: "thinking" } })));
      FakeWebSocket.last.push(messageChange(11, "message.created", makeMessage({ id: 100, conversationId: 30, text: "worker step" })));
    });
    expect(parseSpy).not.toHaveBeenCalled();
    expect(workedForSpy).not.toHaveBeenCalled();
    expect(displayTextSpy).not.toHaveBeenCalled();
    expect(attachmentsSpy).not.toHaveBeenCalled();
    expect(suggestSpy).not.toHaveBeenCalled();
  });
});

describe("Composer 提示条", () => {
  it.each([
    [413, "Request body is too large", "文件太大，单个文件最多 100 MB"],
    [500, "internal_error", "failed to upload"],
    [0, "Failed to fetch", "连不上"],
  ] as const)("shows the localized upload failure in the mobile composer (%i)", async (status, error, expected) => {
    const file = new File(["content"], "a.txt");
    const send = vi.fn();
    vi.stubGlobal("fetch", async () => {
      if (!status) throw new TypeError(error);
      return Response.json({ error }, { status });
    });
    try {
      const failure = await uploadThenSend([file], { client: localClient, held: () => true }, send).catch((reason: unknown) => reason);
      expect(send).not.toHaveBeenCalled();
      expect(failure).toBeInstanceOf(ErrorNotice);
      setup({ files: [{ key: "a", file }], notice: { message: (failure as ErrorNotice).info, kind: "failed" } });
      const alert = screen.getByRole("alert");
      expect(alert).toHaveTextContent(expected);
      expect(alert).not.toHaveTextContent(error);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps the mobile Worker chip before the files with its own remove button", () => {
    render(<Composer value="" placeholder="Message" staging={staging()} workerPick={{ vendor: "claude", model: null, effort: null }} onWorkerPick={vi.fn()} onChange={vi.fn()} onSend={vi.fn()} />);
    const chip = screen.getByRole("button", { name: "Worker model: Claude Code" });
    expect(chip.textContent).toBe("Claude Code");
    expect(chip.getAttribute("title")).toBe("Claude Code");
    expect(chip.querySelector("span[title]")).toHaveAttribute("title", "Claude Code");
    expect(chip.querySelector("span[aria-label]")).toBeNull();
    expect(chip.querySelector("img")).toHaveClass("size-4", "shrink-0");
    const li = chip.closest("li")!;
    // A chip is a flat paper fill with the chip radius: no outline inside the composer's frame.
    expect(li).toHaveClass("rounded-xs", "bg-panel", "py-1", "pr-1", "pl-2", "text-minor");
    expect(li.textContent).toBe("WorkersClaude Code");
    expect(li.className).not.toMatch(/(?:^|\s)border(?:-|\s|$)/);
    expect(li.parentElement).toHaveAccessibleName("Files to send");
    expect(li.parentElement!.firstElementChild).toBe(li);
    const remove = screen.getByRole("button", { name: "Remove" });
    expect(remove).toHaveClass("touch-target", "size-6");
    expect(remove.className).not.toMatch(/size-5|text-base|leading-none/);
    expect(remove.querySelector("svg")).toHaveClass("size-3.5");
  });

  it("加文件被拒（skipped）：输入框底部一行灰字，点 × 或打字立刻关闭，4 秒后自动消失", () => {
    vi.useFakeTimers();
    try {
      const dismissNotice = vi.fn();
      setup({ notice: { message: "「空.txt」是空文件，没有加入", kind: "skipped" }, dismissNotice });
      const alert = screen.getByRole("alert");
      expect(alert).toHaveClass("text-muted-foreground");
      expect(alert.className).not.toMatch(/bg-|rounded/);
      expect(alert.closest(".composer-frame")).not.toBeNull();
      expect(within(alert).getByText("「空.txt」是空文件，没有加入")).toHaveAttribute("title", "「空.txt」是空文件，没有加入");

      screen.getByRole("button", { name: "Dismiss" }).click();
      expect(dismissNotice).toHaveBeenCalledTimes(1);

      fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "新内容" } });
      expect(dismissNotice).toHaveBeenCalledTimes(2);

      act(() => vi.advanceTimersByTime(NOTICE_AUTO_HIDE_MS - 1));
      expect(dismissNotice).toHaveBeenCalledTimes(2);
      act(() => vi.advanceTimersByTime(1));
      expect(dismissNotice).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses a single status slot for a persistent draft limit and a skipped upload", () => {
    const message = "Empty upload";
    const props = { placeholder: "Message", staging: staging({ notice: { message, kind: "skipped" } }), onChange: vi.fn(), onSend: vi.fn() };
    const { rerender } = render(<Composer {...props} value={"a".repeat(shared.MAX_MESSAGE_BYTES + 1)} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Message too long");
    expect(screen.queryByText(message)).toBeNull();
    rerender(<Composer {...props} value="short" />);
    expect(screen.getByRole("alert")).toHaveTextContent(message);
  });

  it("发送失败（failed）：整行 text-danger，4 秒后不自动消失", () => {
    vi.useFakeTimers();
    try {
      const dismissNotice = vi.fn();
      setup({ files: [{ key: "a", file: new File(["x"], "a.txt") }], notice: { message: "上传失败", kind: "failed" }, dismissNotice });
      const alert = screen.getByRole("alert");
      expect(alert).toHaveClass("text-danger", "col-span-3", "row-start-3");
      expect(alert).toHaveTextContent("上传失败");

      act(() => vi.advanceTimersByTime(NOTICE_AUTO_HIDE_MS * 2));
      expect(dismissNotice).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});


/** 换掉 matchMedia：pointer 是 fine（鼠标、触控板）还是 coarse（手指）。 */
const stubPointer = (pointer: "fine" | "coarse") =>
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === `(pointer: ${pointer})`, addEventListener() {}, removeEventListener() {} }));

describe("Composer 聚焦和 Enter（按主指针）", () => {
  afterEach(() => vi.unstubAllGlobals());

  const mount = (over: Partial<React.ComponentProps<typeof Composer>> = {}) => {
    const onSend = vi.fn();
    render(<Composer value="你好" placeholder="发消息" staging={staging()} onChange={() => {}} onSend={onSend} {...over} />);
    return { onSend, box: screen.getByRole("textbox", { name: "Message" }) };
  };

  it("pointer: fine：出现时把焦点放进输入框", () => {
    stubPointer("fine");
    const { box } = mount({ autoFocus: true });
    expect(box).toHaveFocus();
  });

  it("pointer: coarse（手机、iPad）：出现时不聚焦，不弹键盘", () => {
    stubPointer("coarse");
    const { box } = mount({ autoFocus: true });
    expect(box).not.toHaveFocus();
  });

  it("pointer: fine：Enter 发送，Shift+Enter 不发送", () => {
    stubPointer("fine");
    const { onSend, box } = mount();
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("你好", []);
  });

  it("pointer: coarse：Enter 只换行（不拦截、不发送），发送键照常发送", () => {
    stubPointer("coarse");
    const { onSend, box } = mount();
    const prevented = !fireEvent.keyDown(box, { key: "Enter" });
    expect(prevented).toBe(false);
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledWith("你好", []);
  });

  it("输入法选字时的 Enter 不发送（电脑）", () => {
    stubPointer("fine");
    const { onSend, box } = mount();
    fireEvent.keyDown(box, { key: "Enter", keyCode: 229 });
    expect(onSend).not.toHaveBeenCalled();
  });
});

describe("/hub:worker 选择列表（接在 App 里，项目经理对话）", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    window.location.hash = "";
  });

  const catalogs: shared.ModelCatalog[] = [
    {
      ...shared.bundledModelCatalog("claude"),
      label: "Claude Code",
      availability: "available",
      models: [{ id: "opus", label: "Opus", description: "Most capable", efforts: ["low", "high"] }],
      defaultModel: "Opus",
      defaultEfforts: ["low", "high"],
      efforts: ["low", "high"],
    },
    { ...shared.bundledModelCatalog("agy"), label: "Antigravity", availability: "signed_out" },
    { ...shared.bundledModelCatalog("codex"), label: "Codex", availability: "not_installed" },
  ];

  const boot = async (hash = "#/c/1", messages: shared.Message[] = []) => {
    stubPointer("fine");
    window.location.hash = hash;
    const api = new FakeApi(
      makeSnapshot({
        pms: [makePm({ id: 1, name: "小林" }), makePm({ id: 2, name: "小王" })],
        conversations: [
          makeConvSnapshot(messages, { conversation: { id: 1, pmId: 1, title: "小林" } }),
          makeConvSnapshot([], { conversation: { id: 2, pmId: 2, title: "小王" } }),
          makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 31, title: "写文档" }) }),
        ],
        sessions: [
          makeSession({ sessionId: 1, conversationId: 1, pmId: 1 }),
          makeSession({ sessionId: 3, conversationId: 2, pmId: 2 }),
          makeSession({ sessionId: 2, conversationId: 31, status: "running", activity: "working" }),
        ],
      }),
    );
    // 厂商命令接口在假后台里没有（404）：hub 命令照样出现
    api.models = () => ({ status: 200, body: { catalogs } });
    api.install();
    installFakeWebSocket();
    await act(async () => render(<App />));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    act(() => FakeWebSocket.last.open());
    const scope = hash?.startsWith("#/w/") ? await screen.findByRole("region", { name: "写文档" }) : await screen.findByRole("main");
    const box = (await within(scope).findByRole("textbox", { name: "Message" })) as HTMLTextAreaElement;
    return { api, box, user: userEvent.setup() };
  };
  const labels = () => screen.queryAllByRole("option").map((o) => o.firstElementChild?.textContent);
  const posts = (api: FakeApi) => api.callsTo("POST", /\/messages$/);

  it("Enter、Tab 一级一级选（不发送），只列可用厂商且末尾带 Add provider…；未登录与未安装不列；选完命令从文字里拿掉、变成标签", async () => {
    const { api, box, user } = await boot();
    await user.type(box, "/hub");
    expect(await screen.findByRole("option", { name: /\/hub:worker/ })).toBeInTheDocument();
    await user.keyboard("{Enter}");
    expect(box.value).toBe("/hub:worker ");
    await waitFor(() => expect(labels()).toEqual(["Claude Code", "Add provider…"]));
    expect(screen.getByRole("listbox", { name: "Provider" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /Antigravity/ })).toBeNull();
    expect(screen.queryByRole("option", { name: /Codex/ })).toBeNull();

    await user.keyboard("{Tab}");
    expect(box.value).toBe("/hub:worker claude ");
    expect(labels()).toEqual(["Default", "Opus"]);
    expect(screen.getByRole("option", { name: "Default" })).toHaveAttribute("aria-selected", "true");

    await user.keyboard("{ArrowDown}{Enter}");
    expect(box.value).toBe("/hub:worker claude opus ");
    expect(labels()).toEqual(["Default", "Low", "High"]);
    await user.type(box, "hi");
    expect(labels()).toEqual(["High"]);
    await user.keyboard("{Enter}");
    expect(box.value).toBe("");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(tag()).toHaveTextContent("Opus High");
    expect(posts(api)).toHaveLength(0);
  });

  it("在 /hub:worker 厂商列表点 Add provider…：清掉斜杠命令并打开 Settings → Providers", async () => {
    const { box, user } = await boot();
    await user.type(box, "/hub:worker ");
    const addOpt = await screen.findByRole("option", { name: "Add provider…" });
    await pointerClick(addOpt);
    expect(box.value).toBe("");
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    expect(within(dialog).getByRole("button", { name: "Providers" })).toHaveAttribute("aria-current", "true");
  });

  /** 打完整命令，最后一级 Enter 选中。 */
  const pickHigh = async (user: ReturnType<typeof userEvent.setup>, box: HTMLTextAreaElement) => {
    await user.type(box, "/hub:worker claude opus hi");
    await waitFor(() => expect(labels()).toEqual(["High"]));
    await user.keyboard("{Enter}");
  };
  const tag = () => screen.getByRole("button", { name: /^Workers:/ });
  const queryTag = () => screen.queryByRole("button", { name: /^Workers:/ });

  it("标签：带 Workers 前缀与右侧移除按钮；Default 的项不显示", async () => {
    const { box, user } = await boot();
    await user.type(box, "/hub:worker claude ");
    await waitFor(() => expect(labels()).toEqual(["Default", "Opus"]));
    await user.keyboard("{Enter}");
    await waitFor(() => expect(labels()).toEqual(["Default", "Low", "High"]));
    await user.keyboard("{Enter}");
    expect(box.value).toBe("");
    const chip = tag();
    expect(chip).toHaveAccessibleName("Workers: Claude Code");
    expect(chip).toHaveTextContent(/^Workers: Claude Code$/);
    expect(chip.nextElementSibling).toHaveAccessibleName("Remove the Worker model");
    expect(box).toHaveFocus();
  });

  it("选完时原有文字留着、命令拿掉；点 × 去掉标签", async () => {
    const { box, user } = await boot();
    await pickHigh(user, box);
    await user.type(box, "修一下登录");
    expect(box.value).toBe("修一下登录");
    await user.click(screen.getByRole("button", { name: "Remove the Worker model" }));
    expect(queryTag()).toBeNull();
    expect(box.value).toBe("修一下登录");
  });

  it("点标签 = 在开头插入 /hub:worker 重新选，选完替换旧的；原有文字不被当成参数，选完原样留着", async () => {
    const { box, user } = await boot();
    await pickHigh(user, box);
    await user.type(box, "修一下登录");
    await user.click(tag());
    expect(box).toHaveFocus();
    expect(box.value.startsWith("/hub:worker ")).toBe(true);
    await waitFor(() => expect(labels()).toEqual(["Claude Code", "Add provider…"]));
    await user.keyboard("{Enter}");
    await waitFor(() => expect(labels()).toEqual(["Default", "Opus"]));
    await user.keyboard("{Enter}{Enter}"); // Default 模型、Default 档位
    expect(box.value).toBe("修一下登录");
    expect(screen.getAllByRole("button", { name: /^Workers:/ })).toHaveLength(1);
    expect(tag()).toHaveAccessibleName("Workers: Claude Code");
  });

  it("点标签重选到一半或按 Esc 后再点标签：清掉半截参数、重开厂商列表，选完原有文字和光标位置保留", async () => {
    const { box, user } = await boot();
    await pickHigh(user, box);
    await user.type(box, "修一下登录");
    box.setSelectionRange(2, 2);
    await user.click(tag());
    await waitFor(() => expect(labels()).toEqual(["Claude Code", "Add provider…"]));
    await user.keyboard("{Enter}"); // 选到模型级：/hub:worker claude \n修一下登录
    await waitFor(() => expect(labels()).toEqual(["Default", "Opus"]));
    await user.keyboard("{Enter}"); // 选到档位级：/hub:worker claude default \n修一下登录
    await waitFor(() => expect(labels()).toEqual(["Default", "Low", "High"]));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    // 再点标签：清掉 claude default，重新打开厂商列表
    await user.click(tag());
    expect(box.value).toBe("/hub:worker \n修一下登录");
    await waitFor(() => expect(labels()).toEqual(["Claude Code", "Add provider…"]));
    await user.keyboard("{Enter}{Enter}{Enter}");
    expect(box.value).toBe("修一下登录");
    expect(box.selectionStart).toBe(2);
    expect(tag()).toHaveAccessibleName("Workers: Claude Code");
  });

  it("再打一次 /hub:worker 也是替换，一条消息最多一个标签", async () => {
    const { box, user } = await boot();
    await pickHigh(user, box);
    await user.type(box, "/hub:worker claude opus lo");
    await waitFor(() => expect(labels()).toEqual(["Low"]));
    await user.keyboard("{Enter}");
    expect(screen.getAllByRole("button", { name: /^Workers:/ })).toHaveLength(1);
    expect(tag()).toHaveAccessibleName("Workers: Claude Code Opus Low");
    expect(tag()).toHaveTextContent("Workers: Claude Code Opus Low");
  });

  it("标签跟着草稿走：切到别的对话没有，切回来还在", async () => {
    const { box, user } = await boot("#/c/1");
    await pickHigh(user, box);
    act(() => {
      window.location.hash = "#/c/2";
    });
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Message" })).toHaveAttribute("placeholder", "What should 小王 work on first?"));
    expect(queryTag()).toBeNull();
    act(() => {
      window.location.hash = "#/c/1";
    });
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Message" })).toHaveAttribute("placeholder", "What should 小林 work on first?"));
    expect(tag()).toHaveAccessibleName("Workers: Claude Code Opus High");
  });

  it("发送：请求体带 workerPick（Default 是 null），发出去后标签清掉", async () => {
    const { api, box, user } = await boot();
    await pickHigh(user, box);
    await user.type(box, "修一下登录{Enter}");
    await waitFor(() => expect(posts(api)).toHaveLength(1));
    expect(posts(api)[0]!.body).toMatchObject({ text: "修一下登录", workerPick: { vendor: "claude", model: "opus", effort: "high" } });
    expect(queryTag()).toBeNull();
    expect(await within(screen.getByRole("log")).findByText("修一下登录")).toBeInTheDocument();

    // 下一条不带
    await user.type(box, "再来一条{Enter}");
    await waitFor(() => expect(posts(api)).toHaveLength(2));
    expect(posts(api)[1]!.body).not.toHaveProperty("workerPick");
  });

  it("只选厂商：model、effort 都是 null", async () => {
    const { api, box, user } = await boot();
    await user.type(box, "/hub:worker claude default default");
    await waitFor(() => expect(labels()).toEqual(["Default"]));
    await user.keyboard("{Enter}");
    await user.type(box, "做吧{Enter}");
    await waitFor(() => expect(posts(api)).toHaveLength(1));
    expect(posts(api)[0]!.body).toMatchObject({ workerPick: { vendor: "claude", model: null, effort: null } });
  });

  it("Not sent: 点击重发，带同一个 workerPick 和 clientId", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const { api, box, user } = await boot();
    api.postMessage = () => ({ status: 500, body: { error: "boom" } });
    await pickHigh(user, box);
    await user.type(box, "修一下登录{Enter}");
    const retry = await screen.findByRole("button", { name: "Try again" });
    expect(screen.getByRole("alert")).toHaveTextContent(/didn’t answer/);
    api.postMessage = () => ({ status: 200, body: { messageId: 9 } });
    act(() => { vi.advanceTimersByTime(SETTLE_MS); });
    await pointerClick(retry);
    await waitFor(() => expect(posts(api)).toHaveLength(2));
    const [first, second] = posts(api).map((c) => c.body as shared.PostMessageRequest);
    expect(second!.workerPick).toEqual({ vendor: "claude", model: "opus", effort: "high" });
    expect(second!.clientId).toBe(first!.clientId);
  });

  it("请求超时（TimeoutError）后重发：不丢 workerPick 和 clientId", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const { api, box, user } = await boot();
    const baseFetch = api.fetch;
    let timedOut: shared.PostMessageRequest | undefined;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      if (!timedOut && String(input).endsWith("/messages") && init?.method === "POST") {
        timedOut = JSON.parse(String(init.body));
        return Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
      }
      return baseFetch(input, init);
    });
    await pickHigh(user, box);
    await user.type(box, "超时测试{Enter}");
    const retry = await screen.findByRole("button", { name: "Try again" });
    expect(screen.getByRole("alert")).toHaveTextContent(/didn’t answer/);
    expect(timedOut?.clientId).toEqual(expect.any(String));
    act(() => { vi.advanceTimersByTime(SETTLE_MS); });
    await pointerClick(retry);
    await waitFor(() => expect(posts(api)).toHaveLength(1));
    expect(posts(api)[0]!.body).toMatchObject({ clientId: timedOut!.clientId, text: "超时测试", workerPick: { vendor: "claude", model: "opus", effort: "high" } });
  });

  it("发送被拦（/ 开头、400）：文字留着，标签也留着", async () => {
    const { api, box, user } = await boot();
    api.postMessage = () => ({ status: 400, body: { error: "不行", code: "invalid" } });
    await pickHigh(user, box);
    await user.type(box, "/compact{Escape}{Enter}");
    await screen.findByRole("alert");
    expect(posts(api)[0]!.body).toMatchObject({ workerPick: { vendor: "claude", model: "opus", effort: "high" } });
    expect(box.value).toBe("/compact");
    expect(tag()).toBeInTheDocument();
  });

  it("选标签、去掉标签不重画消息列表（标签 store 和文字、消息分开）", async () => {
    const attachmentsSpy = vi.spyOn(shared, "attachmentsOf");
    const displayTextSpy = vi.spyOn(messagesModule, "displayText");
    const { box, user } = await boot("#/c/1", [makeUserMessage({ id: 1, text: "旧消息" }), makeMessage({ id: 2, text: "**加粗回复内容**" })]);
    await screen.findAllByText("加粗回复内容");
    expect(attachmentsSpy).toHaveBeenCalled();
    expect(displayTextSpy).toHaveBeenCalled();
    attachmentsSpy.mockClear();
    displayTextSpy.mockClear();
    await pickHigh(user, box);
    await user.click(screen.getByRole("button", { name: "Remove the Worker model" }));
    expect(attachmentsSpy).not.toHaveBeenCalled();
    expect(displayTextSpy).not.toHaveBeenCalled();
  });

  it("手机消息中服务端的用户消息带 meta.workerPick：气泡上方只读标签（Default 的项不显示）；没带的没有", async () => {
    const messages = [
      makeUserMessage({ id: 1, text: "派人做", meta: { workerPick: { vendor: "claude", model: null, effort: "high" } } }),
      makeUserMessage({ id: 2, text: "普通的" }),
    ];
    const identity = { name: "小林", look: defaultLookOf(1) };
    const actions = { retry: {}, onOpenWorker: vi.fn(), onRetryMessage: vi.fn(), onRevertPersona: vi.fn() };
    render(<>{messages.map(message => <MessageBubble key={message.id} message={message} identity={identity} head actions={actions} />)}</>);
    const chips = await screen.findAllByRole("group", { name: "Worker model" });
    expect(chips).toHaveLength(1);
    expect(chips[0]!.textContent).toBe("Claude CodeHigh");
    expect(chips[0]).toHaveAttribute("title", "Claude Code High");
    expect(chips[0]!.querySelector("span[title]")).toHaveAttribute("title", "Claude Code High");
    expect(chips[0]!.querySelector("span[aria-label]")).toBeNull();
    expect(chips[0]).toHaveClass("rounded-xs", "bg-panel", "text-minor", "gap-2", "mb-1.5");
    expect(chips[0]!.className).not.toMatch(/(?:^|\s)border(?:-|\s|$)/);
    const bubble = screen.getByText("派人做");
    expect(chips[0]!.compareDocumentPosition(bubble) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("Backspace 删到上一级就回上一级的列表", async () => {
    const { box, user } = await boot();
    await user.type(box, "/hub:worker claude ");
    await waitFor(() => expect(labels()).toEqual(["Default", "Opus"]));
    await user.keyboard("{Backspace}");
    expect(labels()).toEqual(["Claude Code", "Add provider…"]);
  });

  it("Esc 关列表，文字不动；不发送", async () => {
    const { api, box, user } = await boot();
    await user.type(box, "/hub:worker cl");
    await waitFor(() => expect(labels()).toEqual(["Claude Code", "Add provider…"]));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(box.value).toBe("/hub:worker cl");
    expect(posts(api)).toHaveLength(0);
  });

  it("未登录与未安装的厂商不出现在 /hub:worker 列表里，搜索未登录厂商只保留 Add provider…", async () => {
    const { box, user } = await boot();
    await user.type(box, "/hub:worker anti");
    await waitFor(() => expect(labels()).toEqual(["Add provider…"]));
    expect(screen.queryByRole("option", { name: /Antigravity/ })).toBeNull();
    expect(box).toHaveFocus();
  });

  it("Worker 对话里没有 /hub:worker", async () => {
    const { box, user } = await boot("#/w/31");
    await user.type(box, "/hub:worker ");
    await act(async () => {});
    expect(screen.queryByRole("option", { name: /hub:worker|Claude Code/ })).toBeNull();
  });
});

it("does not read textarea height when editing or replacing a multiline draft", () => {
  const staged = staging();
  const view = (value: string) => <Composer value={value} placeholder="Message" staging={staged} onChange={() => {}} onSend={() => {}} />;
  const { rerender } = render(view("First line\nSecond line\nThird line"));
  const box = screen.getByRole("textbox") as HTMLTextAreaElement;
  const measure = vi.fn(() => 100);
  Object.defineProperty(box, "scrollHeight", { get: measure });
  rerender(view("First change\nSecond line\nThird line"));
  rerender(view("One short line"));
  expect(measure).not.toHaveBeenCalled();
  expect(box.style.height).toBe("");
});

describe("Composer leading slash command highlight mirror", () => {
  const commandSource = (): composerSuggest.ComposerSource => ({
    commands: vi.fn(async () => [{ name: "compact", description: "Compact context" }]),
    files: vi.fn(async () => ({ entries: [], truncated: false })),
    hubCommands: shared.HUB_COMPOSER_COMMANDS,
  });

  it("highlights exact leading hub and vendor commands in cobalt blue without bold, falls back during IME composition, and syncs scrollTop", async () => {
    const src = commandSource();
    const staged = staging();
    const { container, rerender } = render(
      <Composer value="/hub:worker fix bug" placeholder="Message" staging={staged} source={src} onChange={() => {}} onSend={() => {}} />,
    );
    const box = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
    const mirror = () => container.querySelector<HTMLDivElement>("[data-composer-command-mirror]");

    expect(mirror()).not.toBeNull();
    const cmdSpan = mirror()!.querySelector("span");
    expect(cmdSpan).toHaveTextContent("/hub:worker");
    expect(cmdSpan).toHaveClass("text-control-selected");
    expect(cmdSpan!.className).not.toMatch(/font-(?:medium|semibold|bold)/);
    expect(box).toHaveClass("text-transparent", "caret-foreground");

    // Scroll syncs mirror scrollTop without React re-render.
    box.scrollTop = 42;
    fireEvent.scroll(box);
    expect(mirror()!.scrollTop).toBe(42);

    // IME composition falls back cleanly to the native textarea.
    fireEvent.compositionStart(box);
    expect(mirror()).toBeNull();
    expect(box).not.toHaveClass("text-transparent");
    fireEvent.compositionEnd(box);
    expect(mirror()).not.toBeNull();
    expect(box).toHaveClass("text-transparent");

    // Partial commands and Unix paths stay on native textarea.
    rerender(<Composer value="/hub:wor" placeholder="Message" staging={staged} source={src} onChange={() => {}} onSend={() => {}} />);
    expect(mirror()).toBeNull();
    expect(box).not.toHaveClass("text-transparent");

    rerender(<Composer value="/usr/bin/env" placeholder="Message" staging={staged} source={src} onChange={() => {}} onSend={() => {}} />);
    expect(mirror()).toBeNull();

    // Vendor command lights up once loaded.
    rerender(<Composer value="/compact keep summary" placeholder="Message" staging={staged} source={src} onChange={() => {}} onSend={() => {}} />);
    await waitFor(() => expect(mirror()?.querySelector("span")).toHaveTextContent("/compact"));
    expect(mirror()!.querySelector("span")).toHaveClass("text-control-selected");
  });
});
