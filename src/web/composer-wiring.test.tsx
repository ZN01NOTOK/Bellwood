import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { API_PATHS } from "../shared/index.ts";
import { App } from "./App.tsx";
import { pointerClick } from "./test-pointer.ts";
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
  sessionChange,
} from "./test-utils.ts";

beforeAll(async () => { await import("./next/index.tsx"); });

let api: FakeApi;

async function boot() {
  const snap = makeSnapshot();
  openFirstConversation(snap);
  api = new FakeApi(snap);
  api.install();
  installFakeWebSocket();
  await act(async () => render(<App />));
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  act(() => FakeWebSocket.last.open());
  await screen.findByRole("textbox", { name: "Message" });
}

const box = () => screen.getByLabelText<HTMLTextAreaElement>("Message", { selector: "textarea" });
const BLOCKED = "/clear 会换掉对话的会话，请在资料页点“开新会话”";

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("手打被拦的命令", () => {
  it("原因显示在输入框顶端，原文还在输入框里，没有留下待发的消息", async () => {
    const user = userEvent.setup();
    await boot();
    api.postMessage = () => ({ status: 400, body: { error: BLOCKED, code: "invalid" } });
    await user.type(box(), "/clear{Enter}");
    const reason = await screen.findByRole("alert");
    expect(reason).toHaveTextContent(BLOCKED);
    expect(box().value).toBe("/clear");
    expect(box().closest(".t-box")).toContainElement(reason);
    expect(reason.compareDocumentPosition(box()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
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
    expect(within(reason).getByText(/要找的东西/)).toHaveAttribute("title", "not_found");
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
    expect(await screen.findByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(box().value).toBe("");
    expect(screen.getByRole("alert")).toHaveTextContent(/didn’t answer/);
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
  const working = makeSession({ sessionId: 2, conversationId: 31, status: "running", activity: "working" });
  const open = async (hash: string, kind: "fine" | "coarse", worker = working) => {
    pointer(kind);
    window.location.hash = hash;
    api = new FakeApi(
      makeSnapshot({
        pms: [makePm({ id: 1, name: "小林" })],
        conversations: [
          makeConvSnapshot([], { conversation: { id: 1, pmId: 1, title: "小林" } }),
          makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 31, title: "写文档" }) }),
        ],
        sessions: [makeSession({ sessionId: 1, conversationId: 1, pmId: 1 }), worker],
      }),
    );
    api.install();
    installFakeWebSocket();
    await act(async () => render(<App />));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    act(() => FakeWebSocket.last.open());
    if (worker.activity === "idle") await screen.findByText("Waiting for 小林");
    else await waitFor(() => expect(targetBox(hash)).toBeInTheDocument());
  };
  const targetBox = (hash: string) => {
    const scope = hash.startsWith("#/w/") ? screen.getByRole("region", { name: "写文档" }) : screen.getByRole("main");
    return within(scope).getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
  };
  afterEach(() => {
    window.location.hash = "";
  });

  it.each([["#/c/1", "项目经理的对话"], ["#/w/31", "Piece 的对话"]])("%s（%s）：鼠标设备焦点在输入框", async (hash) => {
    await open(hash, "fine");
    await waitFor(() => expect(targetBox(hash)).toHaveFocus());
    await userEvent.keyboard("first message{Enter}");
    const destination = hash === "#/w/31" ? 31 : 1;
    await waitFor(() => expect(api.callsTo("POST", /\/messages$/)).toMatchObject([
      { path: `/api/conversations/${destination}/messages`, body: { text: "first message" } },
    ]));
  });

  it("keeps typing in the project when a Worker opens while the project draft has focus", async () => {
    const user = userEvent.setup();
    await open("#/c/1", "fine");
    const project = targetBox("#/c/1");
    await user.type(project, "private");
    window.location.hash = "#/w/31";
    await waitFor(() => expect(targetBox("#/w/31")).toBeInTheDocument());
    await user.keyboard(" draft");
    expect(project).toHaveFocus();
    expect(project).toHaveValue("private draft");
    expect(targetBox("#/w/31")).toHaveValue("");
    expect(api.callsTo("POST", /\/messages$/)).toEqual([]);
  });

  it("does not redirect keys to the project while waiting or take focus out of Settings when the Worker resumes", async () => {
    const user = userEvent.setup();
    await open("#/w/31", "fine", makeSession({ sessionId: 2, conversationId: 31 }));
    await user.keyboard("for worker{Enter}");
    expect(box()).toHaveValue("");
    expect(api.callsTo("POST", /\/messages$/)).toEqual([]);
    const worker = screen.getByRole("region", { name: "写文档" });
    await user.click(screen.getByRole("button", { name: "Settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    act(() => FakeWebSocket.last.push(sessionChange(11, working)));
    expect(await within(worker).findByLabelText("Message", { selector: "textarea" })).toBeInTheDocument();
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it.each([["#/c/1", "项目经理的对话"], ["#/w/31", "Piece 的对话"]])("%s（%s）：触屏设备焦点不在输入框（不弹键盘）", async (hash) => {
    await open(hash, "coarse");
    expect(targetBox(hash)).not.toHaveFocus();
    expect(document.activeElement).not.toBeInstanceOf(HTMLTextAreaElement);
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

  it("不管是不是 / 开头：显示原因，不提供同一条消息的重试", async () => {
    const user = userEvent.setup();
    await boot();
    api.postMessage = () => ({ status: 400, body: { error: REASON, code: "invalid" } });
    await user.type(box(), "你好{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent(`Not sent. ${REASON}`);
    expect(within(screen.getByRole("log")).getByText("你好")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByText("发送失败")).toBeNull();
    expect(api.callsTo("POST", /\/messages$/)).toHaveLength(1);
  });

  it("别的失败（500、断网）照旧：发送失败加“重试”", async () => {
    const user = userEvent.setup();
    await boot();
    api.postMessage = () => ({ status: 500, body: { error: "boom" } });
    await user.type(box(), "你好{Enter}");
    expect(await screen.findByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(/didn’t answer/);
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
    await pointerClick(await screen.findByRole("option", { name: /compact/ }));
    expect(asked).toContain(API_PATHS.commands(1));
    expect(box().value).toBe("/compact ");
  });
});
