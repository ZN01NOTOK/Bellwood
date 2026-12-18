import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { API_PATHS } from "../shared/index.ts";
import { App } from "./App.tsx";
import {
  FakeApi,
  FakeWebSocket,
  installFakeWebSocket,
  makeConvSnapshot,
  makePm,
  makeSession,
  makeSnapshot,
  makeUserMessage,
  makeWorkerConversation,
  messageChange,
  openFirstConversation,
} from "./test-utils.ts";

let api: FakeApi;

async function boot() {
  const snap = makeSnapshot();
  openFirstConversation(snap);
  api = new FakeApi(snap);
  api.install();
  installFakeWebSocket();
  render(<App />);
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  act(() => FakeWebSocket.last.open());
  await screen.findByRole("textbox", { name: "Message" });
}

const box = () => screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
const BLOCKED = "/clear 会换掉对话的会话，请在资料页点“开新会话”";

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("手打被拦的命令", () => {
  it("原因显示在输入框底行，原文还在输入框里，没有留下待发的消息", async () => {
    const user = userEvent.setup();
    await boot();
    api.postMessage = () => ({ status: 400, body: { error: BLOCKED, code: "invalid" } });
    await user.type(box(), "/clear{Enter}");
    const reason = await screen.findByRole("alert");
    expect(reason).toHaveTextContent(BLOCKED);
    expect(box().value).toBe("/clear");
    expect(box().closest(".composer-frame")).toContainElement(reason);
    expect(reason).toHaveClass("row-start-2");
    expect(screen.queryByText("/clear", { selector: "div,p,span" })).toBeNull();
    expect(box()).not.toHaveAttribute("readonly"); // 能接着改
  });

  it("老服务端只回英文码：显示中文 + 怎么办，英文码只在 title 里", async () => {
    const user = userEvent.setup();
    await boot();
    api.postMessage = () => ({ status: 400, body: { error: "not_found" } });
    await user.type(box(), "/clear{Enter}");
    const reason = await screen.findByRole("alert");
    expect(reason).toHaveTextContent("要找的东西不在了，刷新页面再试");
    expect(reason).toHaveAttribute("title", "not_found");
    expect(reason).not.toHaveTextContent("not_found");
  });

  it("发出去了才清空输入框，消息照常显示成排队中", async () => {
    const user = userEvent.setup();
    await boot();
    await user.type(box(), "/compact{Enter}");
    await waitFor(() => expect(box().value).toBe(""));
    expect(api.callsTo("POST", /\/messages$/).map((c) => (c.body as { text: string }).text)).toEqual(["/compact"]);
    expect(await screen.findByText("/compact")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("服务端的推送比接口回应先到：只显示一条，不重复", async () => {
    const user = userEvent.setup();
    await boot();
    api.postMessage = (conversationId, body) => {
      act(() => FakeWebSocket.last.push(messageChange(1, "message.created", makeUserMessage({ id: 50, conversationId, text: body.text, dedupeKey: `client:${conversationId}:${body.clientId}`, status: "queued" }))));
      return { status: 200, body: { messageId: 50 } };
    };
    await user.type(box(), "/compact{Enter}");
    await waitFor(() => expect(box().value).toBe(""));
    expect(await screen.findAllByText("/compact")).toHaveLength(1);
  });

  it("网络或服务出错（不是被拦）：和普通消息一样，变成可重试的待发消息", async () => {
    const user = userEvent.setup();
    await boot();
    api.postMessage = () => ({ status: 500, body: { error: "boom" } });
    await user.type(box(), "/compact{Enter}");
    expect(await screen.findByRole("button", { name: "Not sent. Click to resend" })).toBeInTheDocument();
    expect(box().value).toBe("");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("普通文字还是先清空再发（不等接口）", async () => {
    const user = userEvent.setup();
    await boot();
    let release: () => void = () => {};
    api.postMessage = () => new Promise((resolve) => (release = () => resolve({ status: 200, body: { messageId: 9 } })));
    await user.type(box(), "你好{Enter}");
    expect(box().value).toBe("");
    expect(await screen.findByText("你好")).toBeInTheDocument();
    release();
  });
});

describe("打开对话时聚焦输入框：只在用鼠标的设备（pointer: fine）", () => {
  const pointer = (kind: "fine" | "coarse") =>
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === `(pointer: ${kind})`, addEventListener() {}, removeEventListener() {} }));
  const open = async (hash: string, kind: "fine" | "coarse") => {
    pointer(kind);
    window.location.hash = hash;
    api = new FakeApi(
      makeSnapshot({
        pms: [makePm({ id: 1, name: "小林" })],
        conversations: [
          makeConvSnapshot([], { conversation: { id: 1, pmId: 1, title: "小林" } }),
          makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 31, title: "写文档" }) }),
        ],
        sessions: [makeSession({ sessionId: 1, conversationId: 1, pmId: 1 }), makeSession({ sessionId: 2, conversationId: 31 })],
      }),
    );
    api.install();
    installFakeWebSocket();
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    act(() => FakeWebSocket.last.open());
    await waitFor(() => expect(screen.getAllByRole("textbox", { name: "Message" }).length).toBeGreaterThan(0));
  };
  const targetBox = (hash: string) => {
    const scope = hash.startsWith("#/w/") ? screen.getByRole("complementary", { name: "写文档" }) : screen.getByRole("main");
    return within(scope).getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
  };
  afterEach(() => {
    window.location.hash = "";
  });

  it.each([["#/c/1", "项目经理的对话"], ["#/w/31", "Piece 的对话"]])("%s（%s）：鼠标设备焦点在输入框", async (hash) => {
    await open(hash, "fine");
    expect(targetBox(hash)).toHaveFocus();
  });

  it.each([["#/c/1", "项目经理的对话"], ["#/w/31", "Piece 的对话"]])("%s（%s）：触屏设备焦点不在输入框（不弹键盘）", async (hash) => {
    await open(hash, "coarse");
    expect(targetBox(hash)).not.toHaveFocus();
  });
});

describe("任何接口回 401：直接切到登录界面，不弹报错", () => {
  it("发消息回 401：整页换成登录提示，没有报错提示", async () => {
    const user = userEvent.setup();
    await boot();
    api.postMessage = () => ({ status: 401, body: { error: "unauthorized" } });
    await user.type(box(), "你好{Enter}");
    expect(await screen.findByText(/Not signed in/)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/登录过期了/)).toBeNull();
  });
});

describe("发消息被后台拒绝（400 invalid）", () => {
  const REASON = "消息里有不能发的内容";

  it("不管是不是 / 开头：左边红色感叹号只是标记（不能点，同一条重发也还是会被拦），原因在它的名字和 title 里", async () => {
    const user = userEvent.setup();
    await boot();
    api.postMessage = () => ({ status: 400, body: { error: REASON, code: "invalid" } });
    await user.type(box(), "你好{Enter}");
    expect(await screen.findByRole("img", { name: `Not sent: ${REASON}` })).toHaveAttribute("title", expect.stringContaining(REASON));
    expect(screen.getByText("你好")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Not sent. Click to resend" })).toBeNull();
    expect(screen.queryByText("发送失败")).toBeNull();
    expect(api.callsTo("POST", /\/messages$/)).toHaveLength(1);
  });

  it("别的失败（500、断网）照旧：发送失败加“重试”", async () => {
    const user = userEvent.setup();
    await boot();
    api.postMessage = () => ({ status: 500, body: { error: "boom" } });
    await user.type(box(), "你好{Enter}");
    expect(await screen.findByRole("button", { name: "Not sent. Click to resend" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Not sent. Click to resend" })).toBeInTheDocument();
  });
});

describe("弹出列表走真接口地址", () => {
  it("打 / 请求 API_PATHS.commands；选中后插入 /名字 和空格", async () => {
    const user = userEvent.setup();
    await boot();
    const base = api.fetch;
    const asked: string[] = [];
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      asked.push(url);
      if (url === API_PATHS.commands(1)) return Promise.resolve(Response.json({ commands: [{ name: "compact", description: "压缩上下文" }] }));
      return base(input, init);
    });
    await user.type(box(), "/");
    await user.click(await screen.findByRole("option", { name: /compact/ }));
    expect(asked).toContain(API_PATHS.commands(1));
    expect(box().value).toBe("/compact ");
  });
});

describe("Worker 链接所属 PM 还没确定时，主窗格不挂可发送的输入框", () => {
  afterEach(() => {
    window.location.hash = "";
  });

  it("快照里没有这个 Worker：主窗格只显示加载占位，不落到别的 PM；拉到后主窗格恢复为它的 PM", async () => {
    const worker = makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 31, pmId: 1, title: "写文档" }) });
    let release: () => void = () => {};
    window.location.hash = "#/w/31";
    api = new FakeApi(
      makeSnapshot({
        pms: [makePm({ id: 1, name: "小林" }), makePm({ id: 2, name: "阿青" })],
        conversations: [
          makeConvSnapshot([], { conversation: { id: 2, pmId: 2, title: "阿青" } }),
          makeConvSnapshot([], { conversation: { id: 1, pmId: 1, title: "小林" } }),
        ],
        sessions: [makeSession({ sessionId: 1, conversationId: 1, pmId: 1 }), makeSession({ sessionId: 2, conversationId: 2, pmId: 2 })],
      }),
    );
    api.lookup = (query) => new Promise((resolve) => {
      release = () => resolve({ status: 200, body: { conversations: query.get("ids") === "31" ? [worker] : [], sessions: [] } });
    });
    api.install();
    installFakeWebSocket();
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    act(() => FakeWebSocket.last.open());
    const main = await screen.findByRole("main");
    expect(await within(main).findByText("Loading project…")).toBeInTheDocument();
    expect(within(main).queryByRole("textbox", { name: "Message" })).toBeNull();
    await waitFor(() => expect(api.calls.some((c) => c.path === "/api/conversations/lookup")).toBe(true));
    act(() => release());
    await waitFor(() => expect(within(screen.getByRole("main")).getByRole("textbox", { name: "Message" })).toBeInTheDocument());
    expect(within(screen.getByRole("main")).getByRole("textbox", { name: "Message" })).toHaveAttribute("placeholder", expect.stringContaining("小林"));
  });
});
